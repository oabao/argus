# 智鉴 Argus · Linux 部署说明

AI 代码评审平台。零外部依赖（不需要数据库 / Redis / 对象存储），**只需要 Node.js 18+**。
本包**不含任何账号、知识库与模型配置**，首次启动由你自己创建所有者账号并填写模型 API Key。

## 一、快速启动

```bash
tar -xzf argus-v*-linux.tar.gz
cd argus-v*-linux

./start.sh 8799                                   # 前台运行，仅本机访问
CRV_HOST=0.0.0.0 ./start.sh 8799                  # 对局域网开放
CRV_HOST=0.0.0.0 nohup ./start.sh 8799 > argus.log 2>&1 &   # 后台常驻
```

浏览器打开 `http://<服务器IP>:8799`：

1. 首次打开引导**创建所有者账号**（第一个注册的即 owner）；
2. 引导选择**站点工作目录**（数据存放位置，可直接用默认 `app/data`）；
3. 右上角「**设置**」→ 选服务商（GLM / DeepSeek / 自定义 OpenAI 兼容端点）→ 填 API Key；
4. 顶栏「**📖 文档**」有完整产品说明与各功能用法（`/docs.html`）。

## 二、环境要求

| 项 | 要求 |
|---|---|
| Node.js | **>= 18**（推荐 20 LTS）。`node -v` 检查 |
| 操作系统 | Linux x86_64 / arm64（macOS 同样可用） |
| 依赖 | 无。不需要 npm install，不需要数据库 |
| 磁盘 | 视产物规模，百 MB 级起步 |

安装 Node（二选一）：

```bash
# Ubuntu / Debian
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - && sudo apt-get install -y nodejs

# 或 nvm（不需要 root）
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.39.7/install.sh | bash && nvm install 20
```

## 三、目录结构

```
argus-v*-linux/
  start.sh                启动脚本（端口 / CRV_HOST 见上文）
  VERSION                 版本号
  app/
    server.js             服务入口
    config.yaml           配置模板（纯注释，只改需要的项）
    src/ public/ test/    代码与前端（public/docs/ 是内置使用文档）
    data/                 运行时数据（首次启动后生成：账号/产物/知识库/报告）
  local-agent/
    server.js             本地 code agent 桥接（可选能力，平台会自动拉起）
```

**备份 = 拷贝 `app/data/`**；迁移到新机器 = 拷整包 + `app/data/`。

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
| 升级 | 备份 `app/data/` → 解压新包 → 把旧 `app/data/` 覆盖回新包 → 重启 |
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

- **打开是空白 / 连不上**：确认端口未被占用（`lsof -i:8799`），且启动时看到"已启动"日志；对局域网访问需 `CRV_HOST=0.0.0.0`。
- **页面提示未配置模型**：右上角「设置」填 API Key（Key 只在本地保存，接口返回时脱敏）。
- **agent 模式不可用**：说明本机没有装 claude / costrict / opencode / codex 任一 CLI，或桥接未启动；详见页面内「📖 文档 → 常见问题排查」。
- **想免登录单机使用**：`app/config.yaml` 里打开 `auth.enabled: false`（评论作者记为 local，失去 @ 提及）。
