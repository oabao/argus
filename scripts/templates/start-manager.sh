#!/usr/bin/env bash
# start-manager.sh —— 智鉴 Argus 平台管理服务启动脚本（Linux / macOS）
#
# 它管的是「站点进程」：启动 / 停止 / 重启、切版本、看日志、TDD 开发。
# 站点起不来、端口被占、代码改坏的时候，用它照样能进（它不 require 站点任何模块）。
#
# 用法：
#   ./start-manager.sh                  # 默认 http://127.0.0.1:8795
#   ./start-manager.sh 9000             # 换管理端口
#
# 访问控制（v2.15.34 起）：
#   · 管理页只允许**站点里的所有者账号**登录（读 app/data/users.json，本地校验口令）；
#   · 默认只监听 127.0.0.1。确实要对局域网开放，编辑 manager/config.json 加 "allowRemote": true，
#     并自己加一层反向代理鉴权 —— 它能启停站点、能合并代码，不能裸奔在公网。
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
MGR="$DIR/manager/manager.js"
NODE_BIN="${NODE_BIN:-node}"

if ! command -v "$NODE_BIN" >/dev/null 2>&1; then
  echo "[错误] 找不到 node。本平台零运行时依赖，但需要 Node.js >= 18。"
  echo "       macOS: brew install node@20      Linux: 见 README 的离线安装说明"
  exit 2
fi
if [ ! -f "$MGR" ]; then
  echo "[错误] 缺少 $MGR —— 发布包不完整，请重新解压。"
  exit 5
fi

VERSION="$(cat "$DIR/VERSION" 2>/dev/null || echo unknown)"
echo "=============================================="
echo " 智鉴 Argus · 平台管理服务  v${VERSION}"
echo "=============================================="
echo " 站点程序 : ${DIR}/app"
echo " 管理配置 : ${DIR}/manager/config.json（首次启动自动生成）"
echo " 打开页面 : http://127.0.0.1:${1:-8795}   ← 用站点所有者账号登录"
echo " 停止     : Ctrl+C"
echo "----------------------------------------------"

exec "$NODE_BIN" "$MGR" "$@"
