#!/usr/bin/env bash
# start.sh —— 智鉴 Argus 启动脚本（Linux / macOS 通用，零运行时依赖，只需 Node.js >= 18）
#
# 用法：
#   ./start.sh                          # 默认端口 8788，仅本机访问
#   ./start.sh 8799                     # 指定端口
#   ./start.sh --check                  # 只做环境自检并打印完整报告（排障先跑这个）
#   CRV_HOST=0.0.0.0 ./start.sh 8799    # 对局域网开放（生产部署常见）
#   CRV_HOST=0.0.0.0 nohup ./start.sh 8799 > argus.log 2>&1 &   # 后台常驻
#
# 启动前自检（目的是「不要在服务起来之后才报错」）：
#   Node.js 是否存在、版本是否 >= 18（config.yaml 用 metadata: sqlite 时要求 >= 22.5）
#   是否具备全局 fetch（Node 18+ 内置，缺失则调模型必失败）
#   git 是否可用（加载仓库改动 / Git 地址克隆必需，缺失只提醒不阻断）
#   端口是否合法、是否已被占用、<1024 是否无权限
#   程序文件是否完整（server.js / 前端资源 / 文档清单 / 配置模板）
#   data 目录能否创建且可写（账号 / 产物 / 报告都写这里）
#   可选能力（agent CLI、桥接、代理变量）仅提示
# 任一硬性项不通过时：不启动，打印对应平台的安装命令、离线安装方式与代理/镜像配置。
#
# 退出码：0 正常启动 / 2 环境不满足 / 3 端口不可用 / 4 目录不可写 / 5 程序文件不完整
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
APP="$DIR/app"

# ---------------- 参数解析 ----------------
PORT="${CRV_PORT:-8788}"
MODE="start"
while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help)                   MODE="help"; shift ;;
    -c|--check|--doctor)         MODE="check"; shift ;;
    -v|--version)                MODE="version"; shift ;;
    [0-9]*)                      PORT="$1"; shift ;;
    *) echo "[错误] 未知参数：$1（用 --help 查看用法）"; exit 2 ;;
  esac
done
HOST="${CRV_HOST:-127.0.0.1}"
NODE_BIN="${NODE_BIN:-node}"
VERSION="$(cat "$DIR/VERSION" 2>/dev/null || echo unknown)"

if [ "$MODE" = "version" ]; then echo "智鉴 Argus v${VERSION}"; exit 0; fi

# ---------------- 颜色（仅终端且未禁用时） ----------------
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  C_OK=$'\033[32m'; C_WARN=$'\033[33m'; C_ERR=$'\033[31m'; C_DIM=$'\033[2m'; C_B=$'\033[1m'; C_0=$'\033[0m'
else
  C_OK=""; C_WARN=""; C_ERR=""; C_DIM=""; C_B=""; C_0=""
fi

# ---------------- 系统识别 ----------------
UNAME_S="$(uname -s 2>/dev/null || echo unknown)"
ARCH="$(uname -m 2>/dev/null || echo unknown)"
OSKIND="unknown"; OS_LABEL="$UNAME_S"
if [ "$UNAME_S" = "Darwin" ]; then
  OSKIND="macos"; OS_LABEL="macOS $(sw_vers -productVersion 2>/dev/null || echo '')"
elif [ "$UNAME_S" = "Linux" ]; then
  OSKIND="linux"; OS_LABEL="Linux"
  if [ -r /etc/os-release ]; then
    . /etc/os-release 2>/dev/null || true
    OS_LABEL="${PRETTY_NAME:-Linux}"
    OSKIND="linux"
    case "${ID:-}${ID_LIKE:-}" in
      *debian*|*ubuntu*)           OSKIND="linux-deb" ;;
      *rhel*|*fedora*|*centos*)    OSKIND="linux-rpm" ;;
      *alpine*)                    OSKIND="linux-alpine" ;;
      *arch*)                      OSKIND="linux-arch" ;;
    esac
  fi
  if [ "$OSKIND" = "linux" ]; then
    if command -v apt-get >/dev/null 2>&1; then OSKIND="linux-deb"
    elif command -v dnf >/dev/null 2>&1 || command -v yum >/dev/null 2>&1; then OSKIND="linux-rpm"
    elif command -v apk >/dev/null 2>&1; then OSKIND="linux-alpine"
    elif command -v pacman >/dev/null 2>&1; then OSKIND="linux-arch"; fi
  fi
elif printf '%s' "$UNAME_S" | grep -qiE 'mingw|msys|cygwin'; then
  OSKIND="windows"; OS_LABEL="Windows（Git Bash / MSYS）"
fi

say()  { printf '%s\n' "$*"; }
line() { say "----------------------------------------------"; }
head1(){ say "=============================================="; }

# 离线安装用的官方包名（按平台架构）
case "$ARCH" in arm64|aarch64) A_="arm64" ;; *) A_="x64" ;; esac
case "$OSKIND" in
  macos)   ARCHTAG="darwin-${A_}"; PKG="node-v20.18.0-${ARCHTAG}.tar.gz" ;;
  windows) ARCHTAG="win-x64";      PKG="node-v20.18.0-${ARCHTAG}.zip" ;;
  *)       ARCHTAG="linux-${A_}";  PKG="node-v20.18.0-${ARCHTAG}.tar.xz" ;;
esac

# ---------------- 检查结果累积 ----------------
FAIL_N=0; WARN_N=0; FAIL_MSGS=""; WARN_MSGS=""
fail() { FAIL_N=$((FAIL_N+1)); FAIL_MSGS="${FAIL_MSGS}
  - $1"; }
warn() { WARN_N=$((WARN_N+1)); WARN_MSGS="${WARN_MSGS}
  - $1"; }
okline()   { say " ${C_OK}✓${C_0} $1${2:+  $2}"; }
warnline() { say " ${C_WARN}!${C_0} $1${2:+  $2}"; }
errline()  { say " ${C_ERR}✗${C_0} $1${2:+  $2}"; }
infoline() { say " ${C_DIM}·${C_0} $1${2:+  $2}"; }

# ---------------- 安装与网络指引 ----------------
print_install_node() {
  say ""
  say "${C_B}【安装 Node.js 18+】${C_0}本机：${OS_LABEL}（${ARCH}）"
  say "  ${C_DIM}本平台零运行时依赖，不需要 npm install，装好 Node 即可运行。${C_0}"
  case "$OSKIND" in
    macos)
      say "  ▸ Homebrew（推荐）        brew install node@20"
      say "  ▸ 官方安装包（最省事）    https://nodejs.org/zh-cn/download   选 LTS 20.x 的 .pkg"
      say "  ▸ nvm（免 sudo）          curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.39.7/install.sh | bash"
      say "                            source ~/.zshrc && nvm install 20"
      say "  ▸ 国内加速（清华镜像，装前先执行）"
      say "      export HOMEBREW_API_DOMAIN=\"https://mirrors.tuna.tsinghua.edu.cn/homebrew-bottles/api\""
      say "      export HOMEBREW_BOTTLE_DOMAIN=\"https://mirrors.tuna.tsinghua.edu.cn/homebrew-bottles\""
      ;;
    linux-deb)
      say "  ▸ NodeSource 官方源（Debian / Ubuntu / 麒麟 / 统信）"
      say "      curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -"
      say "      sudo apt-get install -y nodejs"
      say "  ▸ nvm（免 sudo，内网/无 root 推荐）"
      say "      export NVM_NODEJS_ORG_MIRROR=https://npmmirror.com/mirrors/node/"
      say "      curl -o- https://gitee.com/mirrors/nvm/raw/v0.39.7/install.sh | bash"
      say "      source ~/.bashrc && nvm install 20"
      ;;
    linux-rpm)
      say "  ▸ NodeSource 官方源（RHEL / CentOS / Rocky / Alma / Fedora）"
      say "      curl -fsSL https://rpm.nodesource.com/setup_20.x | sudo bash -"
      say "      sudo dnf install -y nodejs          # CentOS 7 用 sudo yum install -y nodejs"
      say "  ▸ 国内加速（nvm 镜像）"
      say "      export NVM_NODEJS_ORG_MIRROR=https://npmmirror.com/mirrors/node/"
      say "      curl -o- https://gitee.com/mirrors/nvm/raw/v0.39.7/install.sh | bash && nvm install 20"
      ;;
    linux-alpine)
      say "  ▸ Alpine                 apk add --no-cache nodejs npm"
      say "  ▸ 国内加速（换阿里云源）  sed -i 's#dl-cdn.alpinelinux.org#mirrors.aliyun.com#g' /etc/apk/repositories && apk update"
      ;;
    linux-arch)
      say "  ▸ Arch / Manjaro         sudo pacman -S nodejs npm"
      ;;
    windows)
      say "  ▸ winget                 winget install OpenJS.NodeJS.LTS"
      say "  ▸ scoop                  scoop install nodejs-lts"
      say "  ▸ 官方安装包             https://nodejs.org/zh-cn/download   （.msi，勾选 Add to PATH）"
      say "  ▸ 装完重开一个终端，执行 node -v 验证"
      ;;
    *)
      say "  ▸ 通用：下载官方 LTS 二进制包并加入 PATH —— https://nodejs.org/zh-cn/download"
      ;;
  esac
  say ""
  say "  ${C_B}离线 / 内网安装（无需外网）${C_0}"
  say "    在有网机器下载对应架构的二进制包，解压后把 bin 加入 PATH："
  say "      官方  https://nodejs.org/dist/v20.18.0/${PKG}"
  say "      国内  https://npmmirror.com/mirrors/node/v20.18.0/${PKG}"
  say "      tar -xf ${PKG} -C /opt"
  say "      export PATH=/opt/node-v20.18.0-${ARCHTAG}/bin:\$PATH   # 建议写进 ~/.bashrc"
  say "    ${C_DIM}Windows 下载 node-v20.18.0-win-x64.zip 解压后，把目录加进「系统变量 PATH」。${C_0}"
  say ""
  say "  ${C_B}网络与代理${C_0}"
  say "    出网代理（LLM API 与 GitLab 访问都需要，装完 Node 也要配）："
  say "      export HTTPS_PROXY=http://proxy.公司域名:8080"
  say "      export HTTP_PROXY=http://proxy.公司域名:8080"
  say "      export NO_PROXY=127.0.0.1,localhost,.公司域名"
  say "    npm 换国内镜像（本项目零依赖，只有装可选 pg 驱动时才用到）："
  say "      npm config set registry https://registry.npmmirror.com"
  say "      npm config set proxy http://proxy.公司域名:8080"
  say "      npm config set https-proxy http://proxy.公司域名:8080"
  say "    git 走代理：git config --global http.proxy http://proxy.公司域名:8080"
}

print_install_git() {
  say ""
  say "${C_B}【安装 git】${C_0}加载仓库改动、Git 地址克隆、MR 集成都需要"
  case "$OSKIND" in
    macos)        say "  xcode-select --install        # 或 brew install git" ;;
    linux-deb)    say "  sudo apt-get install -y git" ;;
    linux-rpm)    say "  sudo dnf install -y git       # CentOS 7 用 sudo yum install -y git" ;;
    linux-alpine) say "  apk add --no-cache git" ;;
    linux-arch)   say "  sudo pacman -S git" ;;
    windows)      say "  winget install Git.Git        # 或 scoop install git" ;;
    *)            say "  下载：https://git-scm.com/downloads" ;;
  esac
  say "  ${C_DIM}内网可用系统自带 git；Windows 版另有免编译压缩包。${C_0}"
}

print_port_help() {
  say ""
  say "${C_B}【端口 ${PORT} 被占用怎么办】${C_0}"
  say "  1) 换个端口启动：   ./start.sh 8799"
  say "  2) 或先停掉占用它的进程："
  say "       Linux    ss -ltnp | grep :${PORT}      # 老系统用 netstat -ltnp | grep :${PORT}"
  say "                sudo kill -9 \$(ss -ltnp | grep :${PORT} | sed -E 's/.*pid=([0-9]+).*/\\1/' | head -1)"
  say "       macOS    lsof -nP -iTCP:${PORT} -sTCP:LISTEN   →   kill -9 <PID>"
  say "       Windows  netstat -ano | findstr :${PORT}       →   taskkill /PID <PID> /F"
  say "  3) 本机自用保持默认 127.0.0.1 即可，不必换端口。"
}

print_help() {
  head1
  say " 智鉴 Argus · 启动脚本用法"
  head1
  say "  ./start.sh                         默认端口 8788，仅本机可访问"
  say "  ./start.sh 8799                    指定端口"
  say "  ./start.sh --check                 只做环境自检并打印完整报告"
  say "  ./start.sh --version               打印版本"
  say "  CRV_HOST=0.0.0.0 ./start.sh 8799   监听全部网卡（局域网可访问）"
  say "  ./start.sh --help                  本帮助"
  say ""
  say " 环境变量："
  say "  CRV_PORT    默认端口（位置参数优先于它）"
  say "  CRV_HOST    监听地址，默认 127.0.0.1（反向代理后仍建议只绑本机）"
  say "  CRV_CONFIG  配置文件路径，默认 app/config.yaml"
  say "  NODE_BIN    指定 node 可执行文件，如 /opt/node/bin/node"
  say "  NO_COLOR    设为任意值关闭彩色输出（写日志时更清爽）"
  say ""
  say " 环境要求：Node.js >= 18（config.yaml 用 metadata: sqlite 时需 >= 22.5）+ git"
  say " 遇到问题先跑 ./start.sh --check，它会指出缺什么、怎么装。"
  line
}

# ---------------- 自检 ----------------
NODE_RESOLVED=""
pick_node() {
  if [ "$NODE_BIN" != "node" ]; then
    if [ -x "$NODE_BIN" ] && "$NODE_BIN" -v >/dev/null 2>&1; then NODE_RESOLVED="$NODE_BIN"; return 0; fi
    return 1
  fi
  if command -v node >/dev/null 2>&1; then NODE_RESOLVED="$(command -v node)"; return 0; fi
  for c in nodejs /usr/local/bin/node /opt/homebrew/bin/node /usr/bin/node; do
    if [ -x "$c" ] && "$c" -v >/dev/null 2>&1; then NODE_RESOLVED="$c"; return 0; fi
  done
  # nvm / fnm / volta 装了但没进 PATH
  for d in "$HOME"/.nvm/versions/node/*/bin/node "$HOME"/.volta/bin/node \
           "$HOME"/.fnm/node-versions/*/installation/bin/node /opt/node*/bin/node; do
    if [ -x "$d" ]; then NODE_RESOLVED="$d"; return 0; fi
  done
  return 1
}

ACTION_TIMEOUT=""
if [ "$MODE" != "help" ]; then
  head1
  say " 智鉴 Argus · AI 代码评审平台"
  say " 版本   : ${VERSION}"
  say " 系统   : ${OS_LABEL}（${ARCH}）"
  [ "$MODE" = "check" ] && say " 模式   : 仅自检，不启动"
  line

  # --- Node.js ---
  NODE_V=""; MAJ=0; MIN=0
  if pick_node; then
    NODE_V="$("$NODE_RESOLVED" -v 2>/dev/null || echo '?')"
    NUM="${NODE_V#v}"; MAJ="${NUM%%.*}"; REST="${NUM#*.}"; MIN="${REST%%.*}"
    case "$MAJ" in ''|*[!0-9]*) MAJ=0 ;; esac
    case "$MIN" in ''|*[!0-9]*) MIN=0 ;; esac
    if [ "$MAJ" -ge 18 ]; then
      okline "Node.js" "${NODE_V}  ${C_DIM}${NODE_RESOLVED}${C_0}"
    else
      errline "Node.js" "${NODE_V} —— 版本过低，本平台需要 >= 18"
      fail "Node.js 版本过低（当前 ${NODE_V}），需要 >= 18"
    fi
  else
    if [ "$NODE_BIN" != "node" ]; then
      errline "Node.js" "NODE_BIN 指定的路径不可用：${NODE_BIN}"
      fail "NODE_BIN 指定的路径不可执行：${NODE_BIN}"
    else
      errline "Node.js" "未找到 node（PATH 里没有，也没在 nvm/volta 常见目录找到）"
      fail "未找到 Node.js"
    fi
  fi

  # --- Node 能力（决定了启动后会不会才炸） ---
  if [ "$MAJ" -ge 18 ]; then
    if "$NODE_RESOLVED" -e 'process.exit(typeof fetch === "function" ? 0 : 1)' >/dev/null 2>&1; then
      :
    else
      errline "内置 fetch" "当前 Node 没有全局 fetch，调用模型会失败"
      fail "当前 Node 缺少全局 fetch（请装 Node 18+ 正式版，而非精简运行时）"
    fi
    if [ -f "$APP/config.yaml" ] && grep -qE '^[[:space:]]*metadata:[[:space:]]*sqlite' "$APP/config.yaml" 2>/dev/null; then
      if [ "$MAJ" -gt 22 ] || { [ "$MAJ" -eq 22 ] && [ "$MIN" -ge 5 ]; }; then
        okline "元数据存储" "sqlite（node:sqlite 需 >= 22.5，当前满足）"
      else
        errline "元数据存储" "config.yaml 配了 sqlite，但 ${NODE_V} 不支持 node:sqlite（需 >= 22.5）"
        fail "config.yaml 配置 metadata: sqlite，需 Node >= 22.5（当前 ${NODE_V}）；也可改回 json"
      fi
    fi
  fi

  # --- git ---
  if command -v git >/dev/null 2>&1; then
    okline "git" "$(git --version 2>/dev/null | sed 's/git version //')"
  else
    warnline "git" "未找到 —— 仓库走读 / Git 地址克隆 / MR 集成会不可用"
    warn "未找到 git（仓库相关功能不可用；纯模型+本地目录预览仍可跑）"
  fi

  # --- 程序文件完整性 ---
  MISSING=""
  for f in server.js src public/index.html public/app.js public/styles.css \
           public/docs.html public/docs/index.json config.yaml; do
    [ -e "$APP/$f" ] || MISSING="$MISSING $f"
  done
  if [ -z "$MISSING" ]; then
    DOCN=$(find "$APP/public/docs" -maxdepth 1 -name '*.md' 2>/dev/null | wc -l | tr -d ' ')
    if [ "${DOCN:-0}" -gt 0 ] 2>/dev/null; then
      okline "程序文件" "完整（含 ${DOCN} 篇内置文档）"
    else
      okline "程序文件" "完整"
    fi
  else
    errline "程序文件" "缺失：${MISSING# }"
    fail "程序文件不完整，缺少：${MISSING# }（请重新解压发布包）"
  fi

  # --- 端口与监听地址 ---
  PORT_OK=0
  case "$PORT" in
    ''|*[!0-9]*)
      errline "端口" "非法：${PORT}（必须是 1-65535 的数字）"
      fail "端口参数非法：${PORT}"
      ;;
    *)
      if [ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ]; then PORT_OK=1
      else errline "端口" "超出范围：${PORT}"; fail "端口超出范围（1-65535）：${PORT}"; fi
      ;;
  esac
  PORT_BUSY=0
  if [ "$PORT_OK" = "1" ] && [ "$MAJ" -ge 18 ]; then
    PORT_STATE="$("$NODE_RESOLVED" -e '
      const net = require("net");
      const s = net.createServer(); s.unref();
      s.once("error", e => { console.log(e.code === "EADDRINUSE" ? "BUSY" : (e.code || "ERR")); process.exit(0); });
      s.once("listening", () => s.close(() => { console.log("FREE"); process.exit(0); }));
      s.listen(Number(process.argv[1]), process.argv[2]);
    ' "$PORT" "$HOST" 2>/dev/null | tail -1)"
    case "$PORT_STATE" in
      FREE)   okline "监听" "${HOST}:${PORT} 可用" ;;
      BUSY)   errline "监听" "${HOST}:${PORT} 已被占用"; PORT_BUSY=1
              fail "端口 ${PORT} 已被占用（启动会直接报 EADDRINUSE）" ;;
      EACCES) errline "监听" "无权限绑定 ${PORT}（<1024 端口需要 root）"
              fail "端口 ${PORT} 需要特权，建议改用 8788 / 8799 这类 >1024 的端口" ;;
      *)      errline "监听" "无法绑定 ${HOST}:${PORT}（${PORT_STATE}）"
              fail "监听地址 ${HOST}:${PORT} 不可用（${PORT_STATE}）" ;;
    esac
  else
    [ "$PORT_OK" = "1" ] && infoline "监听" "${HOST}:${PORT}（Node 不可用，跳过端口探测）"
  fi

  # --- 数据目录 ---
  DATA_DIR="$APP/data"
  if mkdir -p "$DATA_DIR" 2>/dev/null && ( : > "$DATA_DIR/.write_test" ) 2>/dev/null; then
    rm -f "$DATA_DIR/.write_test" 2>/dev/null
    okline "数据目录" "${DATA_DIR} 可写"
  else
    errline "数据目录" "${DATA_DIR} 不可写（账号 / 产物 / 报告都写这里）"
    fail "数据目录不可写：${DATA_DIR}（sudo chown -R \$(id -un) 该目录）"
  fi

  # --- 已有账号（直接回答「首次运行为什么说用户名已存在」）---
  if [ "$MAJ" -ge 18 ]; then
    ACC_INFO="$("$NODE_RESOLVED" -e '
      const fs = require("fs"), path = require("path");
      const appDir = process.argv[1];
      let dir = path.join(appDir, "data");
      try {
        const s = JSON.parse(fs.readFileSync(path.join(dir, "site.json"), "utf8"));
        if (s && s.dataDir) dir = s.dataDir;
      } catch (e) {}
      let list = null;
      try {
        const u = JSON.parse(fs.readFileSync(path.join(dir, "users.json"), "utf8"));
        list = Array.isArray(u) ? u : (u.users || []);
      } catch (e) {}
      if (list && list.length) {
        const names = list.slice(0, 3).map(x => x.username + "(" + (x.role || "-") + ")").join("、") + (list.length > 3 ? " 等" : "");
        process.stdout.write("EXISTS 已有 " + list.length + " 个：" + names + "（数据目录 " + dir + "）");
      } else {
        process.stdout.write("NONE 尚未创建（数据目录 " + dir + "，首次打开会引导创建所有者）");
      }
    ' "$APP" 2>/dev/null)"
    case "$ACC_INFO" in
      EXISTS*) okline "账号" "${ACC_INFO#EXISTS }" ;;
      NONE*)   infoline "账号" "${ACC_INFO#NONE }" ;;
    esac
  fi

  # --- 可选能力 ---
  if [ -f "$DIR/local-agent/server.js" ]; then
    infoline "agent 桥接" "已内置（装 CLI 后可用，未装自动退回模型直连）"
  else
    infoline "agent 桥接" "未包含（纯模型模式仍可用）"
  fi
  AGENT_HIT=""
  for c in claude costrict cs opencode codex; do
    command -v "$c" >/dev/null 2>&1 && AGENT_HIT="${AGENT_HIT} ${c}"
  done
  if [ -n "$AGENT_HIT" ]; then infoline "agent CLI" "检测到${AGENT_HIT}"; else
    infoline "agent CLI" "未检测到（claude / costrict / opencode / codex，均可选）"
  fi
  PROXY_SEEN="${HTTPS_PROXY:-${https_proxy:-${HTTP_PROXY:-${http_proxy:-}}}}"
  if [ -n "$PROXY_SEEN" ]; then infoline "代理" "已设置 ${PROXY_SEEN}"; else
    infoline "代理" "未设置（公网直连；企业内网需 export HTTPS_PROXY=...）"
  fi
  line
fi

# ---------------- 结果处理 ----------------
print_failures() {
  say ""
  say "${C_ERR}${C_B} 启动中止：环境自检未通过（${FAIL_N} 项）${C_0}${FAIL_MSGS}"
  printf '%s' "$FAIL_MSGS" | grep -q 'Node' && print_install_node
  printf '%s' "$FAIL_MSGS" | grep -q 'fetch' && print_install_node
  printf '%s' "$WARN_MSGS" | grep -q 'git' && print_install_git
  [ "${PORT_BUSY:-0}" = "1" ] && print_port_help
  say ""
  say "${C_DIM} 修好后重跑自检：./start.sh --check${C_0}"
  line
}

if [ "$MODE" = "help" ]; then print_help; exit 0; fi

failure_code() {
  if printf '%s' "$FAIL_MSGS" | grep -q '程序文件'; then echo 5
  elif [ "${PORT_BUSY:-0}" = "1" ]; then echo 3
  elif printf '%s' "$FAIL_MSGS" | grep -q '数据目录'; then echo 4
  else echo 2; fi
}

if [ "$MODE" = "check" ]; then
  say ""
  if [ "$FAIL_N" -gt 0 ]; then
    print_failures
    exit "$(failure_code)"
  fi
  if [ "$WARN_N" -gt 0 ]; then
    say "${C_WARN}${C_B} 自检通过，有 ${WARN_N} 项提醒（不阻断启动）${C_0}${WARN_MSGS}"
    printf '%s' "$WARN_MSGS" | grep -q 'git' && print_install_git
  else
    say "${C_OK}${C_B} 自检全部通过${C_0} —— 可以直接 ./start.sh 启动"
  fi
  say ""
  say "${C_DIM} 启动命令：./start.sh ${PORT}${C_0}"
  line
  exit 0
fi

if [ "$FAIL_N" -gt 0 ]; then
  print_failures
  exit "$(failure_code)"
fi

if [ "$WARN_N" -gt 0 ]; then
  say "${C_WARN} 提醒（不阻断启动）：${C_0}${WARN_MSGS}"
  printf '%s' "$WARN_MSGS" | grep -q 'git' && print_install_git
  line
fi

# ---------------- 启动 ----------------
say ""
say " 端口   : ${PORT}"
say " 监听   : ${HOST}$([ "$HOST" = "0.0.0.0" ] && printf '（局域网可访问）')"
say " 数据   : ${APP}/data"
say " 访问   : http://127.0.0.1:${PORT}   ← 首次打开会引导创建所有者账号"
say " 文档   : http://127.0.0.1:${PORT}/docs.html   （登录后顶栏「📖 文档」也可进入）"
say " 停止   : Ctrl+C"
line

cd "$APP" || { echo "[错误] 无法进入 ${APP}"; exit 5; }
# 关键：HOST 只是脚本局部变量，必须导出成 CRV_HOST 才会被 server.js 读到。
# 没有这行的话，改脚本默认监听地址只改了上面的显示文案，实际仍绑 127.0.0.1。
export CRV_HOST="$HOST"
exec "$NODE_RESOLVED" server.js "$PORT"
