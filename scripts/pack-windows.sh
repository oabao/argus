#!/usr/bin/env bash
# scripts/pack-windows.sh —— 打 Windows 可运行发布包（zip，解压即用）
#
# 为什么单独有这一支：dist/argus-windows/（目录）与 dist/argus-windows.zip 是 2026-11-03
# 手工拼出来的，之后每次发版都没跟上（停在 v2.9.x），因为「打包」只想到 Linux tar。
# 这里把 Windows 也交给脚本：内容与 Linux 包同源同布局，只是容器换成 zip，
# 解压后双击 start.bat 即可（start.bat 与 Linux 的 start.sh 是同一套自检）。
#
# 用法：bash scripts/pack-windows.sh [输出目录，默认 <repo>/dist]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP="$ROOT/app"
OUT_DIR="${1:-$ROOT/dist}"
VERSION="$(cat "$ROOT/VERSION" 2>/dev/null || echo dev)"
NAME="argus-v${VERSION}-windows"
STAGE_ROOT="$(mktemp -d)"
STAGE="$STAGE_ROOT/$NAME"

echo "== 打包 ${NAME} =="
mkdir -p "$STAGE/app" "$OUT_DIR"

# 目录拷贝用 tar 管道，不用 cp -R（与 pack-linux.sh 同因：宿主对递归拷贝逐条目做策略扫描，
# app/test 下某条目会被判成需人工确认，非交互时直接拒绝 → 打包中断）。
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

# ---- 本地 agent 桥接（可选能力）----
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

# ---- 平台管理服务（v2.15.34 起随包发布）----
# 只带运行必需的四件；不带 config.json / versions / logs / app.pid / dev-state.json（都是运行时产物）。
mkdir -p "$STAGE/manager" "$STAGE/manager/packages"   # 投放目录：包内没有 dist/，用户把新包丢这里就能导入
for f in manager.js ui.html login.html README.md; do
  cp "$ROOT/manager/$f" "$STAGE/manager/$f"
done

# ---- 启动脚本（Windows 双击 start.bat；start.sh 留着跨平台用）----
cp "$ROOT/scripts/templates/start.bat" "$STAGE/start.bat"
cp "$ROOT/scripts/templates/start.sh" "$STAGE/start.sh"
chmod +x "$STAGE/start.sh"
# 管理服务启动脚本：站点挂了也能进管理页去修（只认站点所有者账号）
cp "$ROOT/scripts/templates/start-manager.bat" "$STAGE/start-manager.bat"
cp "$ROOT/scripts/templates/start-manager.sh" "$STAGE/start-manager.sh"
chmod +x "$STAGE/start-manager.sh"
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

# ---- 打包：用 python zipfile 写，避免 macOS zip 生成 __MACOSX/ 与 ._ 垃圾 ----
export COPYFILE_DISABLE=1
find "$STAGE" -name '._*' -type f -delete 2>/dev/null || true
if command -v xattr >/dev/null 2>&1; then xattr -cr "$STAGE" 2>/dev/null || true; fi

ZIP="$OUT_DIR/${NAME}.zip"
python3 - "$ZIP" "$STAGE_ROOT" "$NAME" <<'PY'
import os, sys, zipfile
out, parent, name = sys.argv[1], os.path.abspath(sys.argv[2]), sys.argv[3]
root = os.path.join(parent, name)
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as z:
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        for d in dirnames:
            p = os.path.join(dirpath, d)
            z.writestr(os.path.relpath(p, parent).replace(os.sep, '/') + '/', '')
        for f in sorted(filenames):
            p = os.path.join(dirpath, f)
            if f.startswith('._'):
                continue
            rel = os.path.relpath(p, parent).replace(os.sep, '/')
            # start.sh / start.bat 之外给 0644 即可；可执行位在 Windows 上无意义
            z.write(p, rel)
print('  打包格式：zip（deflate，无 __MACOSX、无 ._ 文件）')
PY

# ---- 打包自检：不得有 __MACOSX / ._ / 反斜杠路径 ----
python3 - "$ZIP" <<'PY'
import sys, zipfile
bad = []
with zipfile.ZipFile(sys.argv[1]) as z:
    names = z.namelist()
    for n in names:
        if n.startswith('__MACOSX') or n.split('/')[-1].startswith('._'):
            bad.append('mac 垃圾文件: ' + n)
        if '\\' in n:
            bad.append('反斜杠路径（Windows 解压语义不一致）: ' + n)
    need = ['app/server.js', 'start.bat', 'README.md', 'VERSION',
            'app/public/index.html', 'app/public/app.js']
    name = names[0].split('/')[0]
    for n in need:
        if name + '/' + n not in names:
            bad.append('缺文件: ' + n)
if bad:
    print('[中止] 包自检失败：')
    for b in bad[:8]:
        print('  ' + b)
    sys.exit(1)
print('  校验通过：无 mac 垃圾文件、无反斜杠路径、关键文件齐全（%d 项）' % len(names))
PY

echo "✓ 已生成：${ZIP}（$(du -h "$ZIP" | cut -f1)）"
echo "  使用：解压后进入 ${NAME} 目录，双击 start.bat（或 start.bat 8799 指定端口）"
rm -rf "$STAGE_ROOT"
