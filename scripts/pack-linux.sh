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

# ---- 应用代码（白名单：只拷静态代码与文档，不碰任何运行时数据）----
cp "$APP/server.js" "$STAGE/app/"
cp "$APP/README.md" "$STAGE/app/"
cp "$APP/config.yaml" "$STAGE/app/"          # 纯注释模板（无密钥）
cp -R "$APP/src" "$STAGE/app/src"
cp -R "$APP/public" "$STAGE/app/public"
cp -R "$APP/test" "$STAGE/app/test"
mkdir -p "$STAGE/app/data"                    # 空数据目录，首次启动自行初始化

# ---- 本地 agent 桥接（可选能力，开箱自动拉起；不装 CLI 时不影响纯模型模式）----
# 桥接源码不在本仓库时用 BRIDGE_DIR 指定；平台按 app/src/engine/../../../local-agent/server.js 相对探测
BRIDGE_DIR="${BRIDGE_DIR:-/Users/zmb/WorkBuddy/Claw/gitlab-diff-explainer/local-agent}"
if [ -f "$BRIDGE_DIR/server.js" ]; then
  mkdir -p "$STAGE/local-agent"
  cp "$BRIDGE_DIR/server.js" "$STAGE/local-agent/"
  cp "$BRIDGE_DIR/config.example.json" "$STAGE/local-agent/" 2>/dev/null || true
  echo "  已包含本地 agent 桥接：$BRIDGE_DIR/server.js"
else
  echo "  [警告] 未找到桥接脚本（$BRIDGE_DIR），包内不含本地 agent 能力（纯模型模式仍可用）"
fi

# ---- 启动脚本与部署说明 ----
cp "$ROOT/scripts/templates/start.sh" "$STAGE/start.sh"
chmod +x "$STAGE/start.sh"
# Windows 版启动脚本随包附带：解压到 Windows 上可直接双击（同一套自检，Node 要求一致）
[ -f "$ROOT/scripts/templates/start.bat" ] && cp "$ROOT/scripts/templates/start.bat" "$STAGE/start.bat"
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
TGZ="$OUT_DIR/${NAME}.tar.gz"
tar -czf "$TGZ" -C "$(dirname "$STAGE")" "$NAME"
echo "✓ 已生成：${TGZ}（$(du -h "$TGZ" | cut -f1)）"
echo "  解压：tar -xzf $(basename "$TGZ") && cd ${NAME} && ./start.sh"
