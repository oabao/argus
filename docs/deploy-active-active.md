# 双副本部署

AA 模式由挂载的 `deploy/config.aa.yaml` 显式开启。两个 Argus 实例都能接 HTTP 请求、领取 PG 任务、从 S3 读写同一站点的产物。下面的 Compose 示例在一台 Docker 主机上运行。

## 服务与卷

| 服务 | 端口 | 职责与持久化 |
| --- | --- | --- |
| `argus1`、`argus2` | 宿主机回环地址 8788、8789，容器内均为 8788 | 同一镜像、配置和 Cookie 名。各有独立数据卷，另将同一源码卷和设置卷挂在各自的 `/var/lib/argus/repos`、`/var/lib/argus/settings` |
| `postgres` | 内网 5432 | 共享元数据、账号、会话、队列、锁、报告和评测索引。一个数据库 schema 绑定一个 `siteId` |
| `rustfs` | 内网 9000，默认映射到宿主机 127.0.0.1:9000 | 提供 path-style S3 服务，`s3-data` 持久化对象 |
| `redis` | 内网 6379 | 全站模型与 agent 并发闸门，使用独立卷 |
| `rustfs-volume`、`s3-init` | 一次性任务 | 前者给 RustFS 的 UID 10001 设置卷根目录属主。后者通过 SigV4 LIST 等待服务、按需 PUT 建桶，再确认桶可读 |

PG 和 Redis 健康、`s3-init` 成功退出后，Compose 启动两个应用。应用在监听前检查 PG、Redis 和 S3，镜像健康检查请求公开的 `/api/version`。

## 首次启动

从仓库根目录执行。先准备共享密钥并保留文件，升级和重启都使用同一份。以下命令在文件已存在时会停止写入。

```bash
mkdir -p "$HOME/.config/argus"
(
  umask 077
  set -C
  cat > "$HOME/.config/argus/aa.env" <<EOF
ARGUS_SITE_ID=argus-aa
ARGUS_SECRET_KEY=$(openssl rand -hex 32)
POSTGRES_PASSWORD=$(openssl rand -hex 24)
RUSTFS_ACCESS_KEY=arguslocal
RUSTFS_SECRET_KEY=$(openssl rand -hex 32)
ARGUS_S3_BUCKET=argus
EOF
)
```

| 环境变量 | 用途 |
| --- | --- |
| `ARGUS_SECRET_KEY` | **必填**，两个副本共享的 32 字节主密钥，示例使用 64 位十六进制。已有站点使用原密钥 |
| `POSTGRES_PASSWORD` | **必填**，应用和 PG 服务使用相同密码。示例的库名和用户名均为 `argus` |
| `RUSTFS_ACCESS_KEY`、`RUSTFS_SECRET_KEY` | **必填**，Compose 同时作为 `ARGUS_S3_ACCESS_KEY`、`ARGUS_S3_SECRET_KEY` 注入应用和建桶脚本 |
| `ARGUS_SITE_ID`、`ARGUS_S3_BUCKET` | 示例默认分别为 `argus-aa`、`argus`。两个副本使用同一 region、桶及对象前缀，示例以前缀区分站点 |
| `ARGUS_REDIS_URL` | 默认 `redis://redis:6379/0`。可指定带认证的 Redis 地址 |
| `CRV_CONFIG`、`ARGUS_DATA_DIR` | Compose 分别配置为 `/etc/argus/config.yaml` 和 `/var/lib/argus`。显式数据目录会跳过站点目录引导，直接使用挂载卷 |

AA 配置支持把完整的 `${ENV_NAME}` 标量替换成环境变量原值。使用外部 S3 时，在环境中指定 `ARGUS_S3_ENDPOINT`、`ARGUS_S3_REGION`、桶和凭据。Compose 的 `x-s3-env` 会将这些值同时传给应用和建桶脚本。应用需要桶的 ListBucket 权限及站点前缀内对象的 GetObject、PutObject、DeleteObject 权限。创建新桶时，初始化身份还需要 CreateBucket。脚本重复执行会保留已有桶和内容。

```bash
set -a
. "$HOME/.config/argus/aa.env"
set +a
export COMPOSE_FILE=deploy/docker-compose.aa.yml
docker compose build s3-init
docker compose up -d
docker compose ps -a
docker compose logs s3-init argus1 argus2
```

镜像源可用 `NODE_IMAGE`、`POSTGRES_IMAGE`、`RUSTFS_IMAGE`、`REDIS_IMAGE` 替换。`NODE_IMAGE` 使用带有 `node` 用户的 Alpine Node 基础镜像。例如构建前可设 `POSTGRES_IMAGE=docker.m.daocloud.io/library/postgres:16` 并导出。RustFS 默认使用 `rustfs/rustfs:latest`，复现实机验收时可设为已验证的标签或摘要。

如果宿主机已有 Redis，可在上述环境中用下面的命令启动。Redis 需要监听容器能访问的宿主机地址，有密码时在 URL 中提供凭据。

```bash
export ARGUS_REDIS_URL=redis://host.docker.internal:6379/0
docker compose build s3-init
docker compose up -d --wait postgres rustfs
docker compose run --rm --no-deps s3-init
docker compose up -d --no-deps argus1 argus2
```

## 产物去向

下表的对象名都相对于 `storage.s3.prefix`。

| 内容 | AA 存放位置 |
| --- | --- |
| 当前评审、说明、发现、评论、critic、评级、旅程 | `reviews/<key>.json`，基于 ETag 条件写 |
| 历史评审 | `reviews/<key>.v<ts>.json`，重跑时冻结上一版，按 `storage.maxVersions` 对每个 key 移除最老快照，默认保留 10 份 |
| 流程图 | `flowcharts/<key>/<hunkId>.html`，支持单图删除及按评审清理 |
| 报告中心 | `reports/<id>.html`，PG 的 `reports` 集合为可见索引。手动归档和 MR 合入归档都先写正文；合入收据与报告索引同事务提交 |
| 长改动背景 | `intents/<key>.md`。完整原文也随 PG 任务传给执行副本，评审保留 `meta.intent`，agent 临时检出可从原文生成 `.argus/intent.md` |
| 知识库 | `kb/<repoHash>.json` 存文档、Git 来源和分支快照，`kb/<repoHash>/tech/*.md` 存可复用的组件知识。每个副本可自行重建 Git 来源的克隆 |
| 评测台、项目默认工具 | `bench/<runId>/snap-*.json` 与 `judge.json` 存冻结输入和评分。运行记录、标签、项目默认值在 PG 的 `benchRuns`、`benchLabels`、`projectDefaults` 集合 |

从 AA-1b 升级时，给各副本挂回原数据卷，连接原 PG，保留原 S3 前缀。启动时会把本卷 `reports/` 下仍有索引的旧 HTML 补入 S3，保留已有同名对象。已有 S3 评审沿用原对象名。需要保留旧卷上的评测、组件知识或项目默认值时，切换前按上表将它们迁入对应后端。若启用示例的共享设置卷，先把原站点的 `settings.json` 和 `rules.json` 放入卷中。

## 在两个入口核对

1. 分别访问 `http://127.0.0.1:8788/api/version` 和 `http://127.0.0.1:8789/api/version`，两边的 `version` 应等于仓库根 `VERSION`。用 8788 创建首个所有者并登录，再在同一浏览器打开 8789 的 `/api/auth/me`，应看到同一用户。
2. 在 8788 打开有产物的评审，记下评审 key。在一端生成流程图后，用相同的 key 和 hunkId 访问两端的 `GET /api/flowchart?key=…&hunkId=…`。重跑评审后，两端 `GET /api/report/versions?key=…` 应列出相同版本，在同一 URL 加上 `&version=…` 可读冻结内容。原来的 `/api/external/history` 和 `/api/external/review-version` 同样可用。
3. 在一端归档、另一端打开报告中心，核对相同的报告 ID。也可在 shell 中用登录返回的 Bearer token 和评审 key 比较两个响应的字节摘要。

```bash
set -euo pipefail
read -rs -p 'Bearer token: ' ARGUS_TOKEN
echo
read -r -p 'Review key: ' REVIEW_KEY
auth="Authorization: Bearer $ARGUS_TOKEN"
report_id=$(curl -fsS -H "$auth" -H 'Content-Type: application/json' \
  --data "{\"key\":\"$REVIEW_KEY\"}" http://127.0.0.1:8788/api/report/archive | \
  node -pe "JSON.parse(require('fs').readFileSync(0, 'utf8')).report.id")
curl -fsS -H "$auth" http://127.0.0.1:8789/api/reports
for port in 8788 8789; do
  curl -fsS -H "$auth" "http://127.0.0.1:$port/api/report/file?id=$report_id" | sha256sum
done
```

## 故障接管演练

在 macOS 或 Linux 的 Docker 宿主机上，从仓库根目录运行。宿主机需要 Node.js 20+ 和 Docker Compose v2，Git 和 `psql` 分别使用 Argus 和 PostgreSQL 容器内的版本。先用上文的 Compose 启动独立演练项目，等 `argus1`（A）和 `argus2`（B）都显示 `healthy`。自定义 Compose 文件时，沿用示例的服务名、PG 库名和用户名 `argus`，以及应用的共享设置目录 `/var/lib/argus/settings`。

演练期间保持队列空闲，暂停其他任务提交和设置编辑。`docker pause` 作用于整个副本，临时 `main-model` 对全站生效。

```bash
export ARGUS_AA_ENV_FILE="$HOME/.config/argus/aa.env"
node scripts/aa-failover-drill.js
```

首次在空站点运行时，脚本随机补齐缺省的 owner 用户名和密码。输出会提示用户名和本机凭据文件的位置，密码仅保存在权限为 `0600` 的文件里。下次在同一宿主机使用相同项目名和 A 端口时会复用该文件。已有 owner 的站点也可以用下面的 Bash 命令提供凭据。

```bash
(
  read -r -p 'Owner 用户名：' ARGUS_AA_OWNER
  read -rs -p 'Owner 密码：' ARGUS_AA_PASSWORD
  printf '\n'
  export ARGUS_AA_OWNER ARGUS_AA_PASSWORD
  node scripts/aa-failover-drill.js
)
```

| 环境变量 | 默认值及用途 |
| --- | --- |
| `ARGUS_AA_COMPOSE_FILE`、`ARGUS_AA_ENV_FILE` | 仓库内的 `deploy/docker-compose.aa.yml`。env 文件可选，传给 Compose 的 `--env-file`，也可沿用启动时已导出的环境变量 |
| `ARGUS_AA_PROJECT` | `argus-aa`，需与已启动的 Compose 项目一致 |
| `ARGUS_AA_PORT1`、`ARGUS_AA_PORT2` | `8788`、`8789`，对应两个服务已发布到 `127.0.0.1` 的端口 |
| `ARGUS_AA_OWNER`、`ARGUS_AA_PASSWORD` | 同时指定时直接使用。自动生成的凭据存放在 `${XDG_STATE_HOME:-$HOME/.local/state}/argus/aa-drill/<项目名>-<A端口>.json` |
| `ARGUS_AA_REPO` | `/var/lib/argus/repos/aa-drill`，容器内的独立测试目录。父目录须已存在、可写，且按同一绝对路径共享 |
| `ARGUS_AA_MODEL_DELAY_S` | 假模型响应延迟，默认 `60` 秒 |
| `ARGUS_AA_TAKEOVER_TIMEOUT_S`、`ARGUS_AA_DONE_TIMEOUT_S` | 等待 B 接管默认 `180` 秒。从观察到接管起再给 B `模型延迟 + 120` 秒完成任务 |
| `ARGUS_AA_KEEP_ARTIFACTS` | 默认 `0`，清理时移除当前评审。设为 `1` 保留产物，可按输出的 key 再次读取。同一仓库路径和分支重跑会使用相同的 key |

1. 脚本检查两端的 Docker 健康状态和 `/api/version`，在共享卷中创建一份只有 `drill.js` 改动的仓库，`main` 和 `feature` 各有一次提交。也可复用手工准备的测试仓库，它应无远端，只有 `main` 的根提交和 `feature` 的一个直接后继提交。脚本核对两端修订，只向这份测试仓库发起生成请求。清理只删除脚本标记的仓库，手工准备的源码和真实项目均保留。
2. 临时 Node 假模型监听宿主机 `0.0.0.0` 的一个随机端口，容器通过 `host.docker.internal` 访问。脚本在 A 建立 owner 会话，用原 Cookie 在 B 验证身份并注销，再把同一枚旧 Cookie 交回 A 确认已失效。重新登录后，把 `main-model` 临时指向假模型，并创建只选该模型的个人组合。
3. 暂停 B，通过 A 的 `/api/generate` 对 `main` 和 `feature` 生成说明。等 PG 的 `crv_jobs` 显示 A 首次领取、假模型收到请求，再暂停 A、恢复 B。默认租约为 90 秒，从 **A 最后一次取得或续订租约** 起算。等待时仍看到 A 的 `running` 行是正常现象，脚本约每 10 秒输出进度和 `lease_until`。自定义长租约的环境请相应调大接管等待上限。
4. 同一 job 必须由 B 以 `attempt >= 2` 接管并达到 `done`。保持 A 暂停，先从 B 的 `/api/store?key=…` 读取产物，再恢复 A 读取同一 key。两份产物的 `repo/base/target` 都须符合请求，至少一个相同 hunk ID 的完整 `body` 须一致，且带有 B 接管后生成的本轮标记。

一次正常接管的关键输出如下，worker 的主机标识和启动 UUID 随容器变化。

```text
等待 A 领取并请求假模型 1/60s job=<id> status=running worker=A (<主机A>/<UUID>) attempt=1 error=- lease_until=…
等待 B 接管 90/180s job=<id> status=running worker=B (<主机B>/<UUID>) attempt=2 error=- lease_until=…
等待 B 完成 60/180s job=<id> status=done worker=B (<主机B>/<UUID>) attempt=2 error=-
A/B 产物一致 key=<key> repo=/var/lib/argus/repos/aa-drill base=main target=feature hunk=<id>
PASS 双实例故障接管演练完成，当前产物已清除
```

失败会返回非零退出码，输出本轮 job 的 `status/worker/attempt/error`、两端健康状态和各服务最后 20 行日志。退出或按 Ctrl-C 会恢复本轮暂停的实例，关闭假模型，移除本轮标记的仓库和临时组合，并从共享设置卷恢复原模型配置。首个 owner 和 PG 任务记录会保留。若宿主机断电或进程被强杀，先确认演练已停止，恢复暂停的容器并核对任务终态。共享设置卷的 `.aa-failover-drill/settings.json` 是原文件备份，`absent` 标记表示原先没有设置文件。恢复原状后再移除该备份目录并重跑。

## 本机真实 S3 用例

在已有 RustFS 或兼容 S3 上指定四项测试参数即可运行 c73。下面沿用 Compose 的宿主机端口及上文保存的变量。用例需要本机 Git 和 Node，仅在随机前缀读写对象，结束时清理此前缀。

```bash
export ARGUS_TEST_S3_ENDPOINT="http://127.0.0.1:${ARGUS_S3_PORT:-9000}"
export ARGUS_TEST_S3_ACCESS_KEY="$RUSTFS_ACCESS_KEY"
export ARGUS_TEST_S3_SECRET_KEY="$RUSTFS_SECRET_KEY"
export ARGUS_TEST_S3_BUCKET="$ARGUS_S3_BUCKET"
node tests/checks/c73-aa-s3.js
```

任一必填测试参数缺失时，c73 会列出缺项并跳过。可用 `ARGUS_TEST_S3_REGION` 覆盖默认的 `us-east-1`。仅提供 S3 参数时，两个独立数据目录共用临时文件元数据索引。另提供 `ARGUS_TEST_PG_URL`、可创建临时 schema 的账号及现有可选驱动 `pg` 时，c73 使用两个 PG 连接池并核对合入收据。

## 单机镜像

Dockerfile 默认构建 `standalone`，使用 Node 镜像自带的非 root 用户 `node`，包含 Git。工作目录为 `/opt/argus/app`，根版本文件位于 `/opt/argus/VERSION`。Compose 选用 `active-active` 目标，其中包含现有可选 PG 驱动。镜像均以 `node server.js` 启动，`CRV_HOST`、`CRV_PORT` 控制监听地址和端口。

```bash
docker build --build-arg NODE_IMAGE=node:20-alpine -t argus:standalone .
docker run --rm -p 127.0.0.1:8788:8788 -v argus-local:/var/lib/argus argus:standalone
```

直接运行仓库的 `node app/server.js` 且未设置 `ARGUS_DATA_DIR` 时，继续使用原站点引导、`app/data/site.json`、本地 JSON 和 `data/reports/*.html`。

## 运行限制

- 本地仓库的绝对路径和对应 Git 修订须在两个容器都可访问。示例共享 `repos` 卷，接入宿主机已有仓库时须在两处挂载到相同绝对路径。`settings.json` 和 `rules.json` 通过独立设置卷同步管理界面的写入，跨主机部署需提供支持原子重命名的共享目录。
- 运行日志、bridge 日志与本机 agent 会话按 Pod 保留。接管排障时按 `worker_id` 到相应副本查看各次尝试。使用本地 agent 的部署还需给两个副本提供可用的 agent CLI 或配置外部桥接。
- 两个应用依赖同一 PG、S3、Redis。示例中每种后端各有一个实例，跨主机部署需要另外安排后端可用性与持久化。
- PG 与 S3 分别提交。正文写成后、发布索引前中断，可能留下无索引对象；AA 文件接口只提供已发布报告。删除时先撤索引，若删对象失败可用同一报告 ID 重试。
- GitLab 已接收回写但响应丢失时，Argus 仍可能显示 `publication=pending`。先按发布记录的正文摘要 `digest` 核对目标 MR 的 Argus 评论和描述中的 Argus 区块，再决定是否按该摘要补发，避免重复发布。
