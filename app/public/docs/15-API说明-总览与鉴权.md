# API 说明：总览、鉴权与接入约定

本文是「API 说明」栏目的入口，面向把智鉴 Argus 接到 CI、脚本、AI Agent 或 IDE 的外部调用方。

- **REST 接口**：完整的字段表、curl / Go / Python 示例与响应示例见 [`开放 API 参考（REST）`](/docs.html#16-开放API参考.md)。
- **MCP 接入**：协议行为、全部工具、客户端配置示例见 [`MCP 服务与客户端配置`](/docs.html#21-MCP服务与客户端配置.md)。

外部触发与网页触发使用同一套评审引擎、同一队列、同一产物和同一历史；任务记录里通过 `via` 字段区分来源（`ui` / `api` / `mcp` / `webhook`）。

## 一、REST 还是 MCP

| 场景 | 推荐方式 | 原因 |
|---|---|---|
| CI 脚本、定时任务、自定义程序 | REST | 直接 HTTP JSON，接口与响应最好控制 |
| Claude Code / IDE / Agent | MCP | 客户端可直接发现工具并调用，无需自己拼 HTTP |
| 需要精细查询与读取历史版本 | 两者均可 | MCP 的 8 个工具与 REST 一一对应 |
| 需要 curl 快速冒烟 | REST + MCP 的 `POST /mcp` | MCP 也可以直接用 JSON-RPC 2.0 调用 |

## 二、调用约定

| 项 | 说明 |
|---|---|
| **Base URL** | `http://<服务地址>:<端口>`，本机默认 `http://127.0.0.1:8799` |
| **内容类型** | 请求与响应均为 JSON；请求带 `Content-Type: application/json` |
| **鉴权** | 先调用 `POST /api/auth/login` 获取 token，再带 `Authorization: Bearer <token>` |
| **REST 触发** | 异步：接口立即返回 `jobId` 与 `key`，需要轮询任务状态 |
| **MCP 端点** | `POST /mcp`，复用同一套账号鉴权和角色校验 |
| **角色门禁** | 查询 `viewer`；触发说明/旅程/估算 `developer`；触发检查 `reviewer` |
| **仓库形式** | 本地模式要求服务器上已存在的 git 工作树绝对路径；MR 模式走 GitLab 实例 |

本栏目所有示例默认读取下面这些环境变量；可以先统一导出，再复制对应示例：

```bash
export ARGUS_BASE_URL="http://127.0.0.1:8799"
export ARGUS_USERNAME="alice"
export ARGUS_PASSWORD="change-me"
export ARGUS_TOKEN="<登录接口返回的 token>"
export ARGUS_REPO="/srv/repos/demo"
export ARGUS_BASE_REF="main"
export ARGUS_TARGET_REF="feature"
export ARGUS_KEY="0123456789abcdef"
export ARGUS_VERSION="20261228T040000"
```

> Go / Python 示例读取相同的环境变量；`ARGUS_BASE_URL` 未设置时默认使用 `http://127.0.0.1:8799`。

## 三、登录与 Token

外部调用方先登录换取会话 token。token 为 48 位十六进制字符串，默认有效期 7 天；后续请求放在请求头：

```http
Authorization: Bearer <token>
```

登录接口的最小示例（完整字段与三种语言请求见 [`开放 API 参考`](/docs.html#16-开放API参考.md)）：

```bash
curl -sS -X POST "$ARGUS_BASE_URL/api/auth/login" \
  -H 'Content-Type: application/json' \
  -d "{\"username\":\"$ARGUS_USERNAME\",\"password\":\"$ARGUS_PASSWORD\"}"
```

```json
{
  "ok": true,
  "token": "d2abe0864d2b527111021bcd85845334a80b607e65b21a2b",
  "user": {
    "id": "1b25f9066ef2",
    "username": "alice",
    "displayName": "Alice",
    "role": "developer",
    "createdAt": "2026-12-28T04:07:26.529Z"
  },
  "enabled": true,
  "needSetup": false,
  "allowSignup": false
}
```

说明：

- 登录成功响应里的 `user.role` 就是本次会话的角色；角色由管理员在「用户管理」中分配。
- 账号由管理员创建（默认关闭自助注册）；免登录个人模式（`auth.enabled: false`）下无需 token，请求会按本地 `owner` 处理。
- 浏览器会话使用 HttpOnly cookie；脚本、CI 和 MCP 客户端推荐使用 `Authorization: Bearer <token>`。
- 服务端默认只监听 `127.0.0.1`；跨机器调用时请按部署文档开放监听或经反向代理访问。

## 四、角色与接口权限

| 接口 / MCP 工具 | 最低角色 |
|---|---|
| `GET /api/external/status`、`GET /api/external/findings`、`GET /api/external/history`、`GET /api/external/review-version` | `viewer` |
| `GET /api/presets`、MCP `list_presets`、`review_job_status`、`review_findings`、`review_history`、`review_version` | `viewer` |
| `POST /api/generate`、`POST /api/journey/generate`、`POST /api/external/estimate` | `developer` |
| `POST /api/findings/generate` | `reviewer` |
| MCP `review_trigger_explain`、`review_estimate` | `developer` |
| MCP `review_trigger_check` | `reviewer` |

补充规则：

- 角色是递增关系：`viewer < developer < reviewer < admin < owner`。
- 团队模式（登录开启）下，`viewer` 只能对**代码克隆目录**（站点代码目录）之内的本地 git 仓库触发或估算；`developer` 及以上不受此限制。可由配置 `security.allowOutsideCodeDir: true` 显式放宽（个人模式不限制）。
- 角色不足返回 HTTP `403`，响应形如 `{"error":"权限不足：该操作至少需要「评审员」角色（当前：开发者）","needLogin":false}`；未登录返回 HTTP `401` `{"error":"未登录","needLogin":true}`。
- MCP 的工具级权限不足由工具结果返回，HTTP 仍是 `200`，见 [`MCP 服务与客户端配置`](/docs.html#21-MCP服务与客户端配置.md)。

## 五、异步任务模型

触发接口不会等模型或 Agent 跑完，而是立即入队并返回 `jobId` 与 `key`。完整流程如下：

1. `POST /api/auth/login` 拿 token。
2. （可选）`POST /api/external/estimate` 估算成本；若返回 `confirmNeeded: true`，在实际触发时带 `confirmCost: true`。
3. `POST /api/generate`、`POST /api/findings/generate` 或 `POST /api/journey/generate` 入队。
4. 用 `GET /api/external/status?key=<key>` 轮询，直到 `latest.done === true`。
5. 用 `GET /api/external/findings?key=<key>` 读取发现/阻塞问题；用 `GET /api/external/history?key=<key>` 读取历史与配置快照；用 `GET /api/external/review-version?key=<key>&version=<version>` 读取指定历史版本。

**评审 key**：

- 本地仓库：`key = sha256(path.resolve(repo) + "|" + base + "|" + target)` 的前 16 位十六进制。
- 调用方可以不传 `key`，由服务端自动计算并在响应里返回；如果传了 `key`，必须与服务端计算值一致，否则返回 `400`。
- MR 模式：`key` 由服务端根据 MR 产物确定并在响应中返回；不要自己按本地仓库公式计算。

**触发响应可能是下面几种形态之一**（REST 触发成功响应不包含 `ok` 字段；MCP 的触发工具把同一份结果放在 `content[0].text` 中，解析后带 `ok:true`。查询类 MCP 工具的结果不带 `ok`）：

| 形态 | 关键响应字段 | 含义 |
|---|---|---|
| 成功入队 | `jobId`、`key` | 任务已进入队列，可继续轮询 |
| 复用已有产物 | `reused: true`、`key` | `POST /api/generate` 已有说明产物且未强制重跑 |
| 幂等命中 | `deduplicated: true`、`jobId`、`key` | 相同 `idem` 已经触发过，不重复执行 |
| 需要成本确认 | `needConfirm: true`、`estimate` | 未带 `confirmCost:true`，尚未入队；`estimate` 字段见开放 API 参考第 5 节 |
| 知识库缺分支 | `needKbBranch` | 数组；请补 `kbBranchPlan` 后重试 |
| 已有同类任务在跑 | `activeJob` | 含 `id` / `type` / `label` / `progress`；同 key/同类型已有活跃任务，未叠跑（除非 `replaceActive:true`） |
| 无需执行 | `noTask: true`、`message` | 如 `missingOnly` 已没有待补改动，或旅程已完整 |
| 旅程覆盖确认 | `needOverwriteConfirm: true` | 旅程存在人工顺序，完整重排需传 `overwriteManual:true` |

完整响应示例（含每个字段的实际值）见 [`开放 API 参考（REST）`](/docs.html#16-开放API参考.md)。

## 六、常用参数语义

### 成本确认 `confirmCost`

- 触发接口内部会估算成本；估算结果 `confirmNeeded` 为真且请求未带 `confirmCost: true` 时，返回 `{needConfirm:true, estimate}`，**不入队**。
- 调用方确认后，带 `confirmCost: true` 重新提交同一请求才会入队。
- `POST /api/external/estimate` 可在触发前单独估算；其响应直接返回估算字段（`totalIn`、`totalOut`、`estCost`、`totalHunks`、`confirmNeeded`、`priceNote` 等），不是包在 `estimate` 里。

### 幂等键 `idem`

- 可选字符串，长度不超过 128 字符。
- 同一 `idem` 重复触发不重复执行，返回 `{deduplicated:true, jobId, key}`。
- 幂等与评审 key 是两回事：`idem` 用于「同一外部事件不重复跑」；同一个仓库/分支对重复触发仍对应同一个产物 key。

### 改动背景 `intent` / `intentFile`

- `intent`：本次改动背景文本。超过 2000 字会先落盘原文并提炼要点，再注入评审提示词。
- `intentFile`：服务器本地文件路径，只允许位于站点数据目录或代码目录之内；同时传 `intent` 与 `intentFile` 时以 `intentFile` 为准。
- 历史快照只记录 `intent` 的元信息（`has` / `bytes` / `file`），不把原文写进配置快照。

### 评审组合 `preset`

- `preset` 可以传组合名称或组合 ID（`ps_xxxxxxxx`）；可先调用 `GET /api/presets` 或 MCP `list_presets` 获取当前账号可见的组合。
- `preset` 与 `tools`、`viaAgent`、`mode`、`arbitrator`、`arbitratorTool`、`sessionReuse` 互斥：同时传会返回 `400`（`PRESET_CONFLICT`），不会静默忽略。
- 组合引用的工具已失效或不存在时返回 `400`（`PRESET_STALE`），并带 `missing` 列表（每项含 `kind` / `id` / `label`）；不会自动跳过。
- 一个组合最多保存 20 个工具；自 v2.19 起展开时不再截断，组合里勾选几个就按顺序全部执行。`warnings` / `presetTruncated` 仅为兼容字段，正常不出现。

### MR 模式 `mr`

- `mr` 形如 `{ "instanceId": "gli_xxxxxxxx", "projectId": "12345", "iid": 88 }`。
- 生产环境（装配了 GitLab 实例存储）需要明确 `instanceId`；缺失会返回 `400`「MR 尚未确认实例归属，请预览认领或在明确实例下重新导入」。
- 需要先在「GitLab 集成」面板配置实例（地址 + 访问令牌，必要时配置拉代码凭据）。触发时服务端先拉取该 MR 的源码到本地检出，再走与本地仓库相同的完整流程。
- 本地已有同名非空缓存目录等拉取失败会返回 `409` / `502`；`mr` 的 `projectId` 按字符串传，`iid` 为数字。

### 产物多版本 `maxVersions`

- 每次真正重跑前，把当前产物归档为 `<key>.v<ts>.json`；保留上限由配置 `storage.maxVersions` 控制（默认 `10`，先进先出删除最老版本）。
- `GET /api/external/history` 返回 `versions[]`；`GET /api/external/review-version` 读取指定版本完整产物。
- 兼容别名：`GET /api/report/versions?key=<16 位 key>` 等价于 `history`，带 `&version=<版本文本>` 等价于 `review-version`。

### 并发 `concurrency`

- `config.queue.concurrency` 控制全局同时执行的任务数（默认 `2`）；超出部分在队列中排队，不会被拒绝。
- 同一评审（同 `key`）同类型已有活跃任务时默认不叠跑，返回 `activeJob`；传 `replaceActive: true` 会取消旧任务后再入队（等待旧任务退出超时返回 `409`）。

## 七、统一错误格式

大部分业务错误返回 HTTP 4xx/5xx 与 JSON：

```json
{ "error": "人话化的原因说明" }
```

部分错误会附带 `code`、`reason`、`missing`、`preset`、`field` 等结构化字段：

| HTTP | 常见场景 |
|---|---|
| 400 | 参数缺失、仓库无效、分支/ref 非法、key 不匹配、无代码差异、`intentFile` 越界、`idem` 过长、`mr` 缺字段或归属、组合冲突/失效 |
| 401 | 未登录或 token 失效；响应带 `needLogin: true` |
| 403 | 角色不足；响应带 `needLogin: false` |
| 404 | 产物/版本/组合不存在，或接口不存在 |
| 409 | MR 拉源码时本地已有同名非空目录，或替换旧任务等待超时 |
| 413 | 请求体过大 |
| 500 | 服务端内部错误（不回显内部路径/堆栈） |
| 502 | GitLab 集成不可用、MR 拉源码失败、知识库预检/同步异常 |

每个接口的具体错误分支见 [`开放 API 参考（REST）`](/docs.html#16-开放API参考.md) 与 [`MCP 服务与客户端配置`](/docs.html#21-MCP服务与客户端配置.md)。
