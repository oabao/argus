#!/usr/bin/env bash
# start.sh —— 智鉴 Argus 启动脚本（Linux / macOS 通用，零依赖，只需 Node >= 18）
#
# 用法：
#   ./start.sh                # 默认端口 8788，仅本机访问
#   ./start.sh 8799           # 指定端口
#   CRV_HOST=0.0.0.0 ./start.sh 8799   # 对局域网开放（生产部署常见）
#   CRV_HOST=0.0.0.0 nohup ./start.sh 8799 > argus.log 2>&1 &   # 后台常驻
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT="${1:-${CRV_PORT:-8788}}"
NODE_BIN="${NODE_BIN:-node}"

echo "=============================================="
echo " 智鉴 Argus · AI 代码评审平台"
echo " 版本   : $(cat "$DIR/VERSION" 2>/dev/null || echo unknown)"
echo "=============================================="

# ---- 运行环境检查 ----
if ! command -v "$NODE_BIN" >/dev/null 2>&1; then
  echo "[错误] 未找到 Node.js。请先安装 Node.js 18+："
  echo "        Ubuntu/Debian: curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - && sudo apt-get install -y nodejs"
  echo "        或使用 nvm:    curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.39.7/install.sh | bash && nvm install 20"
  exit 1
fi
NODE_MAJOR="$("$NODE_BIN" -p "process.versions.node.split('.')[0]")"
if [ "$NODE_MAJOR" -lt 18 ]; then
  echo "[错误] Node.js 版本过低（当前 $("$NODE_BIN" -v)），需要 >= 18"
  exit 1
fi

# ---- 数据目录（账号 / 产物 / 知识库 / 报告都放这里，备份即拷此目录）----
DATA_DIR="$DIR/app/data"
mkdir -p "$DATA_DIR"

if [ ! -f "$DIR/app/config.yaml" ]; then
  echo "[警告] 缺少 app/config.yaml（配置模板），将按零依赖默认值运行"
fi

echo " Node   : $("$NODE_BIN" -v)（${NODE_BIN}）"
echo " 端口   : $PORT"
echo " 监听   : ${CRV_HOST:-127.0.0.1}${CRV_HOST:+/（局域网可访问）}"
echo " 数据   : $DATA_DIR"
echo " 访问   : http://127.0.0.1:$PORT   ← 首次打开会引导创建所有者账号"
echo " 文档   : http://127.0.0.1:$PORT/docs.html   （登录后顶栏「📖 文档」也可进入）"
echo " 停止   : Ctrl+C"
echo "----------------------------------------------"

cd "$DIR/app"
exec "$NODE_BIN" server.js "$PORT"
