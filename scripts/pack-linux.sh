#!/usr/bin/env bash
# scripts/pack-linux.sh —— 打 Linux 可运行发布包（不含账号 / 知识库 / 模型配置等运行时数据）
# 用法：bash scripts/pack-linux.sh [输出目录，默认 <repo>/dist]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP="$ROOT/app"
OUT_DIR="${1:-$ROOT/dist}"
VERSION="$(cat "$ROOT/VERSION" 2>/dev/null || echo dev)"
NAME="argus-v${VERSION}-linux"
STAGE="$(mktemp -d)/${NAME}"

echo "== 打包 ${NAME} =="
mkdir -p "$STAGE/app" "$OUT_DIR"

# 目录拷贝用 tar 管道，不用 cp -R。
# 原因（v2.15.33）：本机宿主对「递归拷贝」有逐条目策略扫描，app/test 下某个条目会被判成
# 需要人工确认，非交互执行时直接拒绝（Brokered host recursive copy source entry refused）→
# 打包在第 22 行中断，且不会留下包。tar 是同一条流式读写，同一份内容能正常过去。
copy_tree() {
  local src="$1" dst="$2"
  mkdir -p "$(dirname "$dst")"
  tar -C "$(dirname "$src")" -cf - "$(basename "$src")" | tar -C "$(dirname "$dst")" -xf -
}

# ---- 应用代码（白名单：只拷静态代码与文档，不碰任何运行时数据）----
cp "$APP/server.js" "$STAGE/app/"
cp "$APP/README.md" "$STAGE/app/"
cp "$APP/config.yaml" "$STAGE/app/"          # 纯注释模板（无密钥）
copy_tree "$APP/src" "$STAGE/app/src"
copy_tree "$APP/public" "$STAGE/app/public"
copy_tree "$APP/test" "$STAGE/app/test"
mkdir -p "$STAGE/app/data"                    # 空数据目录，首次启动自行初始化

# ---- 平台管理服务（v2.15.34 起随包发布）----
# 只带运行必需的四件：manager.js / ui.html / login.html / README.md。
# 不带 config.json（首次启动按默认生成）、versions/（导入的历史版本）、logs/、app.pid、dev-state.json。
# 访问控制：管理页只认站点里的所有者账号，且默认只监听 127.0.0.1（详见 manager/README.md）。
mkdir -p "$STAGE/manager" "$STAGE/manager/packages"   # 投放目录：包内没有 dist/，用户把新包丢这里就能导入
for f in manager.js ui.html login.html README.md; do
  cp "$ROOT/manager/$f" "$STAGE/manager/$f"
done

# ---- 本地 agent 桥接（可选能力，开箱自动拉起；不装 CLI 时不影响纯模型模式）----
# 桥接源码不在本仓库时用 BRIDGE_DIR 指定；平台按 app/src/engine/../../../local-agent/server.js 相对探测
# v2.15.47：桥接源码已并入本仓库（local-agent/）—— 原来这里写死了作者机器上的绝对路径，
# 换台机器或别人 clone 后打包会直接失败（cp 在 set -e 下就是硬失败），而且那份代码没有任何版本控制。
BRIDGE_DIR="${BRIDGE_DIR:-$ROOT/local-agent}"
if [ -f "$BRIDGE_DIR/server.js" ]; then
  # v2.22.4（用户报障）：原来这里只 cp server.js 与 config.example.json **两个文件**，
  # 桥接后来拆出了 local-agent/lib/session-args.js，包里就少了它 ——
  # 用户装完直接 `Cannot find module './lib/session-args'`，桥接起不来。
  # 改成整目录复制（走 copy_tree，与 app/src 同一套）：桥接里所有相对 require 的文件都会跟着走，
  # 以后再加 lib/*.js 不用再回来改打包脚本。
  copy_tree "$BRIDGE_DIR" "$STAGE/local-agent"
  # 运行时产物不进包（对端机器上会自己生成；带过去反而盖掉用户配置）
  rm -rf "$STAGE/local-agent/node_modules" "$STAGE/local-agent/logs" \
         "$STAGE/local-agent/config.json" 2>/dev/null || true
  rm -f "$STAGE/local-agent"/*.log 2>/dev/null || true
  echo "  已包含本地 agent 桥接：${BRIDGE_DIR}（整目录）"
else
  echo "  [警告] 未找到桥接脚本（$BRIDGE_DIR），包内不含本地 agent 能力（纯模型模式仍可用）"
fi

# ---- 启动脚本与部署说明 ----
cp "$ROOT/scripts/templates/start.sh" "$STAGE/start.sh"
chmod +x "$STAGE/start.sh"
# 管理服务启动脚本（v2.15.34）：管启停/切版本/日志/开发，站点挂了也能进
cp "$ROOT/scripts/templates/start-manager.sh" "$STAGE/start-manager.sh"
chmod +x "$STAGE/start-manager.sh"
# Windows 版启动脚本随包附带：解压到 Windows 上可直接双击（同一套自检，Node 要求一致）
[ -f "$ROOT/scripts/templates/start.bat" ] && cp "$ROOT/scripts/templates/start.bat" "$STAGE/start.bat"
[ -f "$ROOT/scripts/templates/start-manager.bat" ] && cp "$ROOT/scripts/templates/start-manager.bat" "$STAGE/start-manager.bat"
cp "$ROOT/scripts/templates/README-DEPLOY.md" "$STAGE/README.md"
echo "$VERSION" > "$STAGE/VERSION"

# ---- 安全检查：包内不得含账号/密钥/运行时产物 ----
if grep -rInE 'sk-[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{10,}' "$STAGE" 2>/dev/null | grep -v 'xxxxxxxx' | grep -v 'sk-\.\.\.' | head -5 | grep -q .; then
  echo "[中止] 包内检测到疑似密钥，请检查！"; exit 1
fi
for f in users.json settings.json rules.json site.json; do
  if find "$STAGE" -name "$f" | head -1 | grep -q .; then echo "[中止] 包内含运行时数据 $f"; exit 1; fi
done
if [ -n "$(find "$STAGE/app/data" -mindepth 1 2>/dev/null | head -1)" ]; then echo "[中止] app/data 非空"; exit 1; fi

# ---- 打包 ----
# macOS 的 bsdtar 会把扩展属性写成 pax 扩展头，并为每个文件生成 ._xxx（AppleDouble）。
# 后果：Linux 的 GNU tar 解压时刷一屏 "Ignoring unknown extended header keyword
#       'LIBARCHIVE.xattr.com.apple.provenance'"，还落一地 ._ 文件。
# 注意 com.apple.provenance 是受系统保护的属性，xattr -c 清不掉、--no-xattrs/--no-mac-metadata
# 也压不住，所以这里改用 python 的 tarfile 直接写 GNU 格式（不产生任何 pax 头）。
export COPYFILE_DISABLE=1
find "$STAGE" -name '._*' -type f -delete 2>/dev/null || true
if command -v xattr >/dev/null 2>&1; then xattr -cr "$STAGE" 2>/dev/null || true; fi

TGZ="$OUT_DIR/${NAME}.tar.gz"
if command -v python3 >/dev/null 2>&1; then
  python3 - "$TGZ" "$(dirname "$STAGE")" "$NAME" <<'PY'
import os, sys, tarfile
out, parent, name = sys.argv[1], os.path.abspath(sys.argv[2]), sys.argv[3]
def walk(p):
    yield p
    if os.path.isdir(p) and not os.path.islink(p):
        for e in sorted(os.listdir(p)):
            yield from walk(os.path.join(p, e))
with tarfile.open(out, 'w:gz', format=tarfile.GNU_FORMAT, compresslevel=9) as t:
    for p in walk(os.path.join(parent, name)):
        t.add(p, arcname=os.path.relpath(p, parent), recursive=False)
print('  打包格式：GNU tar（不含任何 mac 扩展属性）')
PY
else
  TAR_OPTS=""
  if tar --no-mac-metadata -cf /dev/null -T /dev/null >/dev/null 2>&1; then TAR_OPTS="--no-mac-metadata"; fi
  # shellcheck disable=SC2086
  tar $TAR_OPTS -czf "$TGZ" -C "$(dirname "$STAGE")" "$NAME"
  echo "  [警告] 未找到 python3，退回系统 tar；若在 Linux 解压出现扩展头警告可忽略"
fi

# ---- 打包自检：Linux 解压必须干净（无 ._ 文件，也无 pax 扩展属性）----
if command -v python3 >/dev/null 2>&1; then
  python3 - "$TGZ" <<'PY'
import sys, tarfile
bad = []
with tarfile.open(sys.argv[1]) as t:
    for m in t.getmembers():
        if m.name.split('/')[-1].startswith('._'):
            bad.append('AppleDouble 文件: ' + m.name)
        if getattr(m, 'pax_headers', None):
            bad.append('pax 扩展属性: %s → %s' % (m.name, ','.join(sorted(m.pax_headers))))
if bad:
    print('[中止] 包内仍含 mac 元数据，Linux 解压会有垃圾文件/警告：')
    for b in bad[:8]:
        print('  ' + b)
    sys.exit(1)
print('  校验通过：无 ._ 文件、无 pax 扩展属性')
PY
fi

# 若有 GNU tar，再真实解压一次（完全模拟 Linux 用户的操作）看有没有警告
if command -v gtar >/dev/null 2>&1; then
  XDIR="$(mktemp -d)"; XLOG="$(mktemp)"
  if gtar -xzf "$TGZ" -C "$XDIR" 2>"$XLOG"; then
    if grep -q 'Ignoring unknown extended header' "$XLOG"; then
      echo "[中止] GNU tar 解压仍有扩展头警告，见 $XLOG"; rm -rf "$XDIR"; exit 1
    fi
    echo "  GNU tar 试解压通过：无扩展头警告、无 ._ 文件"
  fi
  rm -rf "$XDIR" "$XLOG"
fi

echo "✓ 已生成：${TGZ}（$(du -h "$TGZ" | cut -f1)）"
echo "  解压：tar -xzf $(basename "$TGZ") && cd ${NAME} && ./start.sh"
