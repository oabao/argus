# 智鉴 Argus · Linux 部署说明

AI 代码评审平台。零外部依赖（不需要数据库 / Redis / 对象存储），**只需要 Node.js 18+**。
本包**不含任何账号、知识库与模型配置**，首次启动由你自己创建所有者账号并填写模型 API Key。

## 一、快速启动

```bash
tar -xzf argus-v*-linux.tar.gz
cd argus-v*-linux

./start.sh --check                                # ① 先自检环境（缺什么、怎么装，一次说清）
./start.sh 8799                                   # ② 前台运行，仅本机访问
CRV_HOST=0.0.0.0 ./start.sh 8799                  # 对局域网开放
CRV_HOST=0.0.0.0 nohup ./start.sh 8799 > argus.log 2>&1 &   # 后台常驻
```

`start.sh` 会在**启动前**把环境过一遍（Node 是否存在 / 版本、git、端口占用、文件完整性、data 目录可写），
任一项不满足就**不启动**，并直接打印对应操作系统的安装命令与代理/镜像配置——避免"服务起来了才报错"。
Windows 用户解压后双击 `start.bat`，做的是同一套自检。

想**默认就监听局域网**（不用每次带环境变量）：把 `start.sh` 里 `HOST="${CRV_HOST:-127.0.0.1}"` 的默认值改成 `0.0.0.0` 即可（v2.6.11 起脚本会把该值导出给服务进程；旧版脚本该改动只影响显示，需用 `CRV_HOST=0.0.0.0 ./start.sh` 的方式）。

浏览器打开 `http://<服务器IP>:8799`：

1. 首次打开引导**创建所有者账号**（第一个注册的即 owner）；
2. 引导选择**站点工作目录**（数据存放位置，可直接用默认 `app/data`）；
3. 右上角「**设置**」→ 选服务商（GLM / DeepSeek / 自定义 OpenAI 兼容端点）→ 填 API Key；
4. 顶栏「**📖 文档**」有完整产品说明与各功能用法（`/docs.html`）。

## 二、环境要求

| 项 | 要求 | 缺失后果 |
|---|---|---|
| Node.js | **>= 18**（推荐 20 LTS）；`config.yaml` 用 `metadata: sqlite` 时需 **>= 22.5** | 无法启动 |
| git | 任意较新版本 | 仓库走读 / Git 地址克隆 / MR 集成不可用 |
| 操作系统 | Linux x86_64 / arm64、macOS（Intel / Apple Silicon）；Windows 用 `start.bat` | — |
| 依赖 | 无。不需要 `npm install`，不需要数据库 / Redis | — |
| 磁盘 | 视产物规模，百 MB 级起步 | — |

### 2.1 安装 Node.js（按操作系统）

```bash
# Ubuntu / Debian / 麒麟 / 统信
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs

# RHEL / CentOS / Rocky / Alma / Fedora
curl -fsSL https://rpm.nodesource.com/setup_20.x | sudo bash -
sudo dnf install -y nodejs            # CentOS 7 用 yum

# Alpine
apk add --no-cache nodejs npm

# macOS
brew install node@20

# 通用（免 root，可多版本共存）
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.39.7/install.sh | bash
nvm install 20
```

Windows：`winget install OpenJS.NodeJS.LTS`、`scoop install nodejs-lts`，或下载官方 `.msi`（勾选 Add to PATH）。

### 2.2 国内网络加速

```bash
# nvm 换 Node 二进制镜像
export NVM_NODEJS_ORG_MIRROR=https://npmmirror.com/mirrors/node/

# Homebrew 换清华镜像（macOS）
export HOMEBREW_API_DOMAIN="https://mirrors.tuna.tsinghua.edu.cn/homebrew-bottles/api"
export HOMEBREW_BOTTLE_DOMAIN="https://mirrors.tuna.tsinghua.edu.cn/homebrew-bottles"

# Alpine 换阿里云源
sed -i 's#dl-cdn.alpinelinux.org#mirrors.aliyun.com#g' /etc/apk/repositories && apk update

# npm（本项目零依赖，只有装可选 pg 驱动时才用到）
npm config set registry https://registry.npmmirror.com
```

### 2.3 离线 / 内网安装

在有网机器下载对应架构的官方二进制包，解压后把 `bin` 加进 `PATH`：

```bash
# 官方：https://nodejs.org/dist/v20.18.0/
# 国内：https://npmmirror.com/mirrors/node/v20.18.0/
tar -xf node-v20.18.0-linux-x64.tar.xz -C /opt
export PATH=/opt/node-v20.18.0-linux-x64/bin:$PATH      # 写进 ~/.bashrc 更省事
node -v
```

macOS 用 `darwin-x64` / `darwin-arm64` 包，Windows 用 `win-x64.zip`（解压后加进系统变量 `PATH`）。

### 2.4 代理

模型 API 与 GitLab 访问走企业代理时，**在启动脚本前导出**（服务继承该环境）：

```bash
export HTTPS_PROXY=http://proxy.example.com:8080
export HTTP_PROXY=http://proxy.example.com:8080
export NO_PROXY=127.0.0.1,localhost,.example.com
./start.sh 8799
```

`./start.sh --check` 会显示当前是否已识别到代理变量。git 走代理：`git config --global http.proxy http://proxy.example.com:8080`。

## 三、目录结构

```
argus-v*-linux/
  start.sh                启动脚本（含启动前自检，--check 只检查不启动）
  start.bat               同一套自检的 Windows 版（解压到 Windows 上可直接双击）
  start-manager.sh        平台管理服务启动脚本（管启停/切版本/日志/开发）
  start-manager.bat       同上，Windows 版
  VERSION                 版本号
  app/
    server.js             服务入口
    config.yaml           配置模板（纯注释，只改需要的项）
    src/ public/ test/    代码与前端（public/docs/ 是内置使用文档）
    data/                 运行时数据（首次启动后生成：账号/产物/知识库/报告）
  manager/
    manager.js            平台管理服务（独立进程，不依赖站点任何模块）
    ui.html login.html    管理页与登录页
  local-agent/
    server.js             本地 code agent 桥接（可选能力，平台会自动拉起）
```

**备份 = 拷贝 `app/data/`**（含 `gitlab-secrets.key`，否则 GitLab 令牌/拉代码密码解不开）；迁移到新机器 = 拷整包 + `app/data/`。

## 三·五、平台管理服务（start-manager.sh）

站点起不来、端口被占、想换版本看日志时用它 —— 它是**独立进程**，站点代码坏了照样能进。

```bash
./start-manager.sh          # 默认 http://127.0.0.1:8795
./start-manager.sh 9000     # 换管理端口
```

**登录用站点里的所有者账号**（读 `app/data/users.json`，本机校验口令，不经过站点进程）。
所以即使站点已经挂了，只要能登录管理页，就能把站点拉起来、或换回上一个版本。

| 项 | 说明 |
|---|---|
| 能进的人 | 只有 `role: owner` 的账号（开发者/管理员口令正确也进不来，403 不区分账号是否存在） |
| 会话 | HttpOnly + SameSite=Strict 的签名 cookie，12 小时过期；换浏览器需重新登录 |
| 首次使用 | 还没有所有者 → 登录页给「启动站点」按钮，去站点里创建所有者后再来登录 |
| 监听 | 默认只绑 `127.0.0.1`。要对局域网开放：管理页「管理服务监听」里把 IP 改成 `0.0.0.0` 并勾选「允许局域网访问」（或在 `manager/config.json` 里配 `managerHost` + `"allowRemote": true`），重启管理服务生效；建议再套一层 HTTPS 反向代理 |
| 开发页 | 需要 git 仓库（靠 `git worktree` 建隔离分支）；包里没有 `.git`，该页会明确显示不可用，启停/切版本/日志不受影响 |

**能启停站点、能合并代码 —— 不要把这个端口暴露到公网。**


管理页的「导入发布包」会找 `<包根>/dist/` 与 `<包根>/manager/packages/` 两个目录（页面底部会列出绝对路径）。
发布包里没有 `dist/`，**把新包丢进 `manager/packages/` 就能导入**；两个目录都没有时页面会说明它找过哪些路径。

**站点和管理页是两个独立开关**（可以在管理页里分别设置，只开一个也行）：

```bash
# 站点对局域网开放（管理页「启动参数 → 监听 IP」填 0.0.0.0 等价于）
CRV_HOST=0.0.0.0 ./start.sh 8799
# 管理页对局域网开放：先在页面上勾「允许局域网访问」，再重启管理服务
./start-manager.sh
```

站点那侧由 manager 启动时把「监听 IP」作为 `CRV_HOST` 传给子进程；管理页那侧需要
`managerHost` 与 `allowRemote` 同时具备，否则保存会被拒绝（400）、启动也会被拒（退出码 2）。

## 四、可选能力

### 1. 本地 code agent（解读质量更高，需自备 CLI）

安装任一 agent CLI，并在页面「设置 → 用本地 code agent 解读」中开启（桥接自动拉起）：

```bash
npm i -g @anthropic-ai/claude-code      # claude
# 或 CoStrict：curl -fsSL https://costrict.ai/install.sh | bash   # cs
```

后端模型与平台一致地用 DeepSeek 时，在设置里选对应"模型端点预设"并填 Key（Key 会随请求传给 agent 进程）。

### 2. GitLab MR 集成

编辑 `app/config.yaml`：

```yaml
gitlab:
  baseUrl: https://gitlab.example.com
  token: glpat-xxxxxxxxxxxx
  webhookSecret: 换成一个随机串
  autoReview:
    mode: single
```

重启后顶栏出现「GitLab MR」；Webhook 地址：`http://<host>:<port>/api/webhook/gitlab`。

### 3. 生产化（可选）

```yaml
# 多实例 / 集中存储（缺配置会明确报错，不会静默降级）
storage:
  artifacts: s3        # 产物存 MinIO / S3
  metadata: sqlite     # 元数据落 SQLite（node:sqlite，零依赖）
queue:
  driver: redis        # 任务状态多实例共享
```

前面挂 Nginx 反代并加 HTTPS 即可对外服务（应用本身只做 HTTP）。

## 五、运维

| 场景 | 做法 |
|---|---|
| 查看日志 | 前台运行直接看；后台运行 `tail -f argus.log` |
| 停止 | `Ctrl+C`；后台运行 `kill $(lsof -t -i:8799)` |
| 升级 | 备份 `app/data/`（含 `gitlab-secrets.key`）→ 解压新包 → 把旧 `app/data/` 覆盖回新包 → 重启 |
| 忘记管理员密码 | 管理员可在「用户管理」重置他人密码；owner 忘记密码时见下方"应急" |

**owner 密码应急重置**（在包根目录执行，会重置为随机强密码并打印；散列参数与程序一致：scrypt / 32 字节）：

```bash
node -e '
const fs=require("fs"),crypto=require("crypto"),p="app/data/users.json";
const u=JSON.parse(fs.readFileSync(p,"utf8"));
const list=Array.isArray(u)?u:u.users;
const pw="Argus@"+crypto.randomBytes(4).toString("hex");
const salt=crypto.randomBytes(16).toString("hex");
const passHash=crypto.scryptSync(pw,salt,32).toString("hex");
const o=list.find(x=>x.role==="owner")||list[0];
o.salt=salt;o.passHash=passHash;delete o.disabled;
fs.writeFileSync(p,JSON.stringify(Array.isArray(u)?list:{users:list},null,2));
console.log("owner:",o.username,"新密码:",pw);'
```

## 六、常见问题

- **解压时刷一屏 `tar: Ignoring unknown extended header keyword 'LIBARCHIVE.xattr.com.apple.provenance'`，目录里还多出 `._app`、`._start.sh` 这类文件**：
  macOS 打的包里带了 mac 扩展属性（pax 头 + AppleDouble 文件），Linux 的 GNU tar 不认识。**v2.6.8 起已修正**（改用 GNU 格式打包，解压零警告、无 `._` 文件）。
  手上是旧包时的处理（`._` 只是元数据，删掉不影响运行）：

  ```bash
  tar -xzf argus-v2.6.7-linux.tar.gz 2>/dev/null   # 警告可忽略
  find argus-v2.6.7-linux -name '._*' -delete
  ```

- **启动脚本直接退出并打印「环境自检未通过」**：按提示处理即可，对照表：
  | 提示 | 含义 | 处理 |
  |---|---|---|
  | 未找到 Node.js | PATH 里没有 node | 按 2.1 安装；离线见 2.3 |
  | Node.js 版本过低 | 低于 18（或 sqlite 场景低于 22.5） | 升级 Node，或把 `metadata` 改回 `json` |
  | 缺少全局 fetch | 用了精简运行时 | 换官方 Node 18+ |
  | 端口已被占用 | 有别的进程占着 | `./start.sh 8799` 换端口，或停掉占用进程（脚本会给出命令） |
  | 数据目录不可写 | 属主/权限不对 | `sudo chown -R $(id -un) app/data` |
  | 程序文件不完整 | 解压缺文件 | 重新解压发布包 |
- **打开是空白 / 连不上**：确认端口未被占用（`lsof -i:8799`），且启动时看到"已启动"日志；对局域网访问需 `CRV_HOST=0.0.0.0`。
- **页面提示未配置模型**：右上角「设置」填 API Key（Key 只在本地保存，接口返回时脱敏）。
- **agent 模式不可用**：说明本机没有装 claude / costrict / opencode / codex 任一 CLI，或桥接未启动；详见页面内「📖 文档 → 常见问题排查」。
- **想免登录单机使用**：`app/config.yaml` 里打开 `auth.enabled: false`（评论作者记为 local，失去 @ 提及）。
