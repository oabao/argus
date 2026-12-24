# 智鉴 Argus 开放 API 与 MCP 说明（v2.16.0）

> 本文档面向**外部调用方**（CI / 脚本 / AI Agent / IDE），详细说明如何通过 REST API 或 MCP 触发「生成 AI 说明」「运行 AI 检查」，并查询任务状态、检查结果（阻塞性问题）、历史记录与配置快照。
>
> 所有能力复用网页版同一套评审引擎：外部触发的任务与网页触发**完全一致**（同一队列、同一产物、同一历史列表），仅通过 `via` 字段（`ui` / `api` / `mcp` / `webhook`）标识触发来源。

---

## 目录

1. [总体约定](#1-总体约定)
2. [鉴权：登录拿 Token](#2-鉴权登录拿-token)
3. [触发接口](#3-触发接口)
4. [查询接口](#4-查询接口)
5. [端到端工作流示例](#5-端到端工作流示例)
6. [MCP 服务](#6-mcp-服务)
7. [关键概念与枚举值](#7-关键概念与枚举值)
8. [错误码总表](#8-错误码总表)

---

## 1. 总体约定

| 项 | 说明 |
|---|---|
| **Base URL** | `http://<host>:<port>`（本机默认 `http://127.0.0.1:8799`） |
| **鉴权** | 登录后携带 `Authorization: Bearer <token>`（见 §2） |
| **内容类型** | 请求体一律 `application/json; charset=utf-8` |
| **评审 key** | 一段 16 位小写十六进制（`storeKey(repo, base, target)` 的 sha256 前 16 位）。**外部不传 key 时由服务端自动计算并在响应里返回**；传了则必须与计算值一致（否则 400） |
| **角色门禁** | 触发说明 `developer`；触发检查 `reviewer`；查询类 `viewer`（登录即可） |
| **仓库形式** | 仅 **git**：`repo` 是本地 git 工作树的绝对路径；git 地址需先克隆到本地 |
| **任务模型** | 触发是**异步**的：接口立即返回 `jobId`，任务入队后台执行，需轮询状态（§4.1） |

### 角色 → 接口权限对照

| 角色 | 能做什么 |
|---|---|
| `viewer` | 查询（status / findings / history / review-version） |
| `developer` | viewer + 触发说明 + 成本预评估 |
| `reviewer` | developer + 触发检查 |

---

## 2. 鉴权：登录拿 Token

外部调用方先登录换取会话 Token（7 天有效），后续请求带 `Authorization: Bearer <token>`。

### `POST /api/auth/login`

**请求**：

```bash
curl -s -X POST http://127.0.0.1:8799/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"<用户名>","password":"<密码>"}'
```

**响应**：

```json
{
  "ok": true,
  "token": "a1b2c3d4e5f60708…（48 位 hex，后续放 Authorization: Bearer）",
  "user": { "username": "alice", "displayName": "张三", "role": "developer" },
  "enabled": true, "needSetup": false, "allowSignup": false
}
```

**说明**：
- 成功后再请求一律带 `-H 'Authorization: Bearer <token>'`。
- 也支持浏览器的会话 cookie（`tokenOf` 同时认 Bearer 与 cookie），但**对脚本/CI 推荐用 Bearer**。
- 账号需由管理员在「用户管理」里创建（自助注册默认关闭）。

---

## 3. 触发接口

### 3.1 触发「生成 AI 说明」— `POST /api/generate`

**权限**：`developer`

**请求体字段**（除 `base`/`target` 外均可选）：

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `repo` | string | 本地模式必填 | 本地 git 工作树绝对路径（`mr` 模式可省略） |
| `base` | string | 必填 | base 分支/ref |
| `target` | string | 必填 | target 分支/ref（评审对象 = `base...target` 三点 diff） |
| `key` | string | 否 | 16 位 hex；传了必须与 `storeKey(repo,base,target)` 一致 |
| `force` | boolean | 否 | 已有产物且未传 paths/hunkIds 时，默认直接 `reused`；`force:true` 强制重跑 |
| `paths` | string[] | 否 | 只评审这些文件（相对仓库根的路径） |
| `hunkIds` | string[] | 否 | 只评审这些 hunk |
| `missingOnly` | boolean | 否 | 确认窗勾选仅补缺失时随本次估算过的 `hunkIds` 提交。全部已完成返回 `noTask`。普通提交的范围变化返回 `scopeChanged` 并要求重新估算，已确认的替换见 `replaceActive` |
| `useKb` | boolean | 否 | 是否检索知识库（默认 false） |
| `confirmCost` | boolean | 否 | 高成本是否已确认（见 §3.3 成本确认） |
| `viaAgent` | boolean | 否 | 旧请求未指定工具时，是否使用默认 Agent 深读 |
| `flowchart` | boolean | 否 | 生成调用链/流程图，使用所选工具中的第一条 Agent。未指定工具的旧请求需设置 `viaAgent:true` |
| `journey` | boolean | 否 | 生成代码走读旅程 |
| `autoCritic` | boolean | 否 | 完成后自动审稿 + 改写 |
| `intent` | string | 否 | 本次改动背景（文本） |
| `intentFile` | string | 否 | 背景文件路径（与 `intent` 二选一，同时给以文件为准） |
| `tools.explain` | string[] | 否 | 指定说明生成器 id 清单（不传走默认） |
| `skipDirs` | string[] | 否 | 跳过的目录（不传回落全局设置） |
| `skipNonCode` | boolean | 否 | 跳过非代码文档（不传回落全局设置） |
| `kbBranchPlan` | object | 否 | git 知识库「来源 → 分支」映射 |
| `mr` | object | 否 | `{projectId, iid}`，MR 模式（见 §3.4） |
| `replaceActive` | boolean | 否 | 取消同类旧任务，等其进入终态再入队。已确认费用且仅补缺失时，只接手确认范围内仍缺的改动，全部补齐返回 `noTask` |
| `idem` | string | 否 | 幂等键（≤128 字符，见 §7.3） |

**响应**（几种形态）：

```jsonc
// ① 成功入队
{ "jobId": "a1b2c3d4e5f60708", "key": "0123456789abcdef" }

// ② 已有产物且未强制（复用，不真跑）
{ "reused": true, "key": "0123456789abcdef" }

// ③ 幂等命中（同 idem 已在跑/已跑过）
{ "deduplicated": true, "jobId": "…", "key": "…" }

// ④ 高成本需确认（不入队）
{ "needConfirm": true, "estimate": { "estCost": 4.2, "totalIn": 260000, "totalOut": 80000, "confirmNeeded": true, "priceNote": "…" } }

// ⑤ 知识库 git 来源缺分支
{ "needKbBranch": true, "missing": ["docs-src"] }

// ⑥ 已有任务在跑（未带 replaceActive）
{ "activeJob": { "id": "…", "type": "generate", "label": "…", "progress": ["…"] } }
```

**示例**：

```bash
curl -s -X POST http://127.0.0.1:8799/api/generate \
  -H 'Authorization: Bearer <token>' -H 'Content-Type: application/json' \
  -d '{
    "repo": "/Users/zmb/study/argusrepo",
    "base": "main",
    "target": "feature/drop-logger",
    "useKb": true,
    "viaAgent": true,
    "flowchart": true,
    "intent": "新增日志采样能力",
    "skipDirs": ["vendor", "*.lock"],
    "confirmCost": true,
    "idem": "ci-merge-1234"
  }'
# → { "jobId": "8e936bdb5b73", "key": "fb0450958ab22191" }
```

---

### 3.2 触发「运行 AI 检查」— `POST /api/findings/generate`

确认窗默认全量检查。「仅检查缺失部分」使用与估算一致的 `hunkIds` 和 `missingOnly: true`。产物的 `findingStates` 保存每处结果，`failed` 表示没有有效结论，`degraded` 表示预期有 Agent 参与、实际只有模型完成。合法的空发现数组同样算完成。说明侧用稀疏的 `explainFailed` 记录本轮失败的锚点，成功后清除。

旅程接口 `POST /api/journey/generate` 接受 `stage: "missing"`，由服务端判断需要的阶段。已有完整结果时返回 `noTask: true` 和可读的 `message`。


**权限**：`reviewer`

**请求体字段**（与说明同构，差异点列出）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `mode` | `single`/`parallel`/`agent` | 评审模式：单模型 / 多评审器并行 / 仅本地 agent（默认 single） |
| `tools.check` | string[] | 指定检查工具（模型/agent）id 清单，勾选就是勾选 |
| `autoVerify` | boolean | 控制本次检查是否自动复核模型发现与证据不足的发现（模型直连发现的全部条目都会进入复核，Agent 发现且证据充分的不重复复核）。直接调用此接口时省略即关闭。GitLab Webhook 自动检查从所属实例的 `autoReview.autoVerify` 取值，默认开启。 |

其余字段（`repo`/`base`/`target`/`useKb`/`intent`/`intentFile`/`skipDirs`/`skipNonCode`/`mr`/`idem`/`replaceActive`/`confirmCost`/`paths`）同 §3.1。

**响应**：同 §3.1（检查链路没有 `reused` 形态）。

**示例**：

```bash
curl -s -X POST http://127.0.0.1:8799/api/findings/generate \
  -H 'Authorization: Bearer <token>' -H 'Content-Type: application/json' \
  -d '{
    "repo": "/Users/zmb/study/argusrepo",
    "base": "main",
    "target": "feature/drop-logger",
    "mode": "parallel",
    "autoVerify": true,
    "intent": "新增日志采样能力",
    "confirmCost": true
  }'
# → { "jobId": "3dea05db4c17", "key": "…" }
```

---

### 3.3 成本二次确认

外部触发**无人在线点确认**，策略如下：

1. 触发接口内部做成本估算，若超过阈值（`confirmNeeded`）且你**没带** `confirmCost:true`，接口返回 `{needConfirm:true, estimate}` **且不入队**；
2. 你看到估算后，二次带上 `confirmCost:true` 重发，才真正入队；
3. 推荐 Agent 场景：先调 `POST /api/external/estimate`（§4.4）拿到准确估算，再决定是否触发。

---

### 3.4 MR 模式（从 GitLab MR 触发）

`repo` 可省略，传 `mr:{projectId, iid}`。触发时**先把 MR 源码拉到本地**，再走与本地仓库完全一致的路径（agent 深读、流程图、走读旅程全都可用，不降级）：

```bash
curl -s -X POST http://127.0.0.1:8799/api/generate \
  -H 'Authorization: Bearer <token>' -H 'Content-Type: application/json' \
  -d '{
    "mr": { "projectId": "12345", "iid": 88 },
    "viaAgent": true,
    "flowchart": true,
    "intent": "…",
    "confirmCost": true
  }'
```

**前置**：需在 `config.yaml` 配好 GitLab 集成（`gitlab.baseUrl` + `token`），且运行机器对 GitLab 项目有 clone 权限（SSH key / deploy key）。

---

## 4. 查询接口

查询接口都以 **repo + base + target**（或直接用 **key**）定位一份评审。`key` 与 `repo/base/target` 二者给一个即可；都给时以 `key` 为准。

### 4.1 查任务状态 — `GET /api/external/status`

**权限**：`viewer`

**Query 参数**：

| 参数 | 说明 |
|---|---|
| `repo` + `base` + `target` | 三个一起给（或直接给 `key`） |
| `key` | 16 位 hex，替代 repo/base/target |

**响应**：

```jsonc
{
  "key": "0123456789abcdef",
  "jobs": [
    { "id": "…", "type": "findings", "label": "…", "status": "done",
      "createdAt": "…", "progress": ["…"], "partial": 3, "failedPaths": ["src/a.js"] }
  ],
  "latest": {
    "id": "…", "status": "done", "done": true,
    "error": null, "canceled": false, "progress": ["…"],
    "partial": null, "failedPaths": null, "failureSummary": null
  }
}
```

- `latest.status` 取值：`pending` / `running` / `done` / `failed` / `canceled`。
- 部分失败时 `partial`（失败文件数）、`failedPaths`（失败文件清单）、`failureSummary` 会给出原因。

**轮询示例**：

```bash
# 触发后循环查状态，直到 latest.done === true
while true; do
  R=$(curl -s "http://127.0.0.1:8799/api/external/status?repo=$(echo /Users/zmb/study/argusrepo | jq -sRr @uri)&base=main&target=feature/drop-logger" \
       -H 'Authorization: Bearer <token>')
  DONE=$(echo "$R" | jq -r '.latest.done')
  [ "$DONE" = "true" ] && break
  sleep 3
done
echo "$R" | jq .
```

---

### 4.2 查检查结果（含阻塞性问题）— `GET /api/external/findings`

**权限**：`viewer`

**Query 参数**：

| 参数 | 说明 |
|---|---|
| `repo` / `base` / `target` | 或 `key` 二选一 |
| `severity` | 只回**该严重度及以上**的发现（`blocker` > `major` > `minor` > `info`） |
| `status` | 只回该处置状态（`draft` / `adopted` / `dismissed`） |
| `limit` | 返回条数上限，默认 100，范围 [1, 500] |

**响应**：

```jsonc
{
  "key": "0123456789abcdef",
  "generatedAt": "2026-11-30T16:00:00.000Z",
  "summary": {
    "total": 12,
    "bySeverity": { "blocker": 2, "major": 5, "minor": 4, "info": 1 },
    "open": 7, "adopted": 3, "dismissed": 2
  },
  "blockers": [                       // 便捷字段：仅 blocker 级别的发现
    {
      "hunkId": "a1b2c3d4", "file": "src/a.js",
      "severity": "blocker", "category": "bug", "status": "draft",
      "title": "…", "description": "…", "suggestion": "…",
      "detectedBy": "glm-4.6"
    }
  ],
  "findings": [ { "…": "同上（含 verification 等完整字段）" } ]
}
```

**「阻塞性问题有哪些」的直接用法**：

```bash
curl -s "http://127.0.0.1:8799/api/external/findings?repo=…&base=main&target=feature/x&severity=blocker" \
  -H 'Authorization: Bearer <token>' | jq '.blockers'
```

---

### 4.3 查历史 + 配置快照 — `GET /api/external/history`

**权限**：`viewer`

**Query**：`repo` + `base` + `target`（或 `key`）。

**响应**：

```jsonc
{
  "key": "0123456789abcdef",
  "latest": {
    "repo": "/Users/zmb/study/argusrepo", "base": "main", "target": "feature/x",
    "generatedAt": "…", "updatedAt": "…",
    "summary": { "total": 12, "bySeverity": { "blocker": 2 }, "open": 7 },
    "runConfig": {                      // 本次运行的配置快照（不含密钥）
      "at": "…", "kind": "explain|findings", "by": "alice",
      "tools": {
        "explain": [ { "id": "m_xxx", "label": "glm-4.6", "kind": "model" } ],
        "check":   [ { "id": "a_yyy", "label": "claude", "kind": "agent" } ]
      },
      "mode": "parallel", "useKb": true,
      "skipDirs": ["vendor"], "skipNonCode": true,
      "flowchart": true, "journey": false, "autoCritic": false,
      "autoVerify": false, "viaAgent": false,
      "kbBranchMap": { "docs-src": "main" },
      "intent": { "has": true, "bytes": 1800, "file": "" }
    }
  },
  "runs": [ { "jobId": "…", "at": "…", "kind": "findings", "runConfig": { "…" } } ],
  "versions": [ { "version": "20261127T103000", "at": "…", "jobId": "…", "kind": "…" } ]
}
```

**说明**：
- `latest.runConfig` 告诉你「这次用了哪些模型/agent、哪些参数」，可回答审计类问题。
- `runs` 是历次运行的配置快照（append-only，最多 20 条）；前端历史列表仍只显示最新一条（同一 repo+分支对 = 一条历史）。
- `versions` 是产物历史版本列表（见 §4.4）。

---

### 4.4 取历史某版本产物 — `GET /api/external/review-version`

**权限**：`viewer`

**Query**：`key`（必填）+ `version`（必填，来自 `history` 返回的 `versions[].version`）。

**响应**：该版本的完整产物（`{ repo, base, target, hunks, findings, contexts, meta, … }`）。

```bash
curl -s "http://127.0.0.1:8799/api/external/review-version?key=0123456789abcdef&version=20261127T103000" \
  -H 'Authorization: Bearer <token>'
```

---

### 4.5 成本预评估 — `POST /api/external/estimate`

**权限**：`developer`

**请求体**：

```json
{
  "repo": "/Users/zmb/study/argusrepo", "base": "main", "target": "feature/x",
  "kind": "explain",          // explain | findings
  "paths": ["src/a.go"],       // 可选
  "useKb": true, "mode": "parallel", "tools": { "check": ["…"] }
}
```

**响应**：估算结果（`{ totalIn, totalOut, estCost, totalHunks, confirmNeeded, priceNote, … }`），与触发时的估算同口径。

---

## 5. 端到端工作流示例

以「对某仓库的 feat 分支跑一次 AI 检查，并拿到阻塞性问题」为例，完整脚本：

```bash
HOST=http://127.0.0.1:8799
REPO=/Users/zmb/study/argusrepo
BASE=main
TARGET=feature/drop-logger

# 1. 登录拿 token
TOKEN=$(curl -s -X POST $HOST/api/auth/login -H 'Content-Type: application/json' \
  -d '{"username":"alice","password":"***"}' | jq -r '.token')

AUTH="Authorization: Bearer $TOKEN"

# 2. （可选）先估算成本
curl -s -X POST $HOST/api/external/estimate -H "$AUTH" -H 'Content-Type: application/json' \
  -d "{\"repo\":\"$REPO\",\"base\":\"$BASE\",\"target\":\"$TARGET\",\"kind\":\"findings\"}" | jq .

# 3. 触发检查（带 confirmCost 直接入队）
JOB=$(curl -s -X POST $HOST/api/findings/generate -H "$AUTH" -H 'Content-Type: application/json' \
  -d "{\"repo\":\"$REPO\",\"base\":\"$BASE\",\"target\":\"$TARGET\",\"mode\":\"parallel\",\"autoVerify\":true,\"confirmCost\":true,\"idem\":\"run-$(date +%s)\"}")
JOB_ID=$(echo "$JOB" | jq -r '.jobId')
KEY=$(echo "$JOB" | jq -r '.key')
echo "jobId=$JOB_ID key=$KEY"

# 4. 轮询任务直到结束
while true; do
  S=$(curl -s "$HOST/api/external/status?key=$KEY" -H "$AUTH")
  echo "$S" | jq -r '.latest.status'
  [ "$(echo "$S" | jq -r '.latest.done')" = "true" ] && break
  sleep 3
done

# 5. 拿阻塞性问题
curl -s "$HOST/api/external/findings?key=$KEY&severity=blocker" -H "$AUTH" | jq '.blockers'

# 6. 查历史 + 配置快照
curl -s "$HOST/api/external/history?key=$KEY" -H "$AUTH" | jq '.latest.runConfig'
```

---

## 6. MCP 服务

MCP 服务挂在独立的 `POST /mcp` 端点，复用同一套账号鉴权（Bearer 或会话 cookie）。手写 JSON-RPC 2.0，零依赖，走 HTTP（需要流式时用 SSE `text/event-stream`）。

### 6.1 建立连接

```bash
curl -s -X POST http://127.0.0.1:8799/mcp \
  -H 'Authorization: Bearer <token>' -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"ci","version":"1.0"}}}'
# → { "result": { "protocolVersion": "…", "capabilities": { "tools": {} }, "serverInfo": { "name": "argus", "version": "2.16.0" } } }
```

### 6.2 工具清单

| Tool | 等价 REST | 权限 |
|---|---|---|
| `review_trigger_explain` | `POST /api/generate` | developer |
| `review_trigger_check` | `POST /api/findings/generate` | reviewer |
| `review_job_status` | `GET /api/external/status` | viewer |
| `review_findings` | `GET /api/external/findings` | viewer |
| `review_history` | `GET /api/external/history` | viewer |
| `review_estimate` | `POST /api/external/estimate` | developer |
| `review_version` | `GET /api/external/review-version` | viewer |

每个 tool 的 `inputSchema` 与对应 REST 接口的参数一一对应（字段/类型/枚举一致）。

### 6.3 调用示例

列出工具：

```json
{ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }
```

触发说明：

```json
{
  "jsonrpc": "2.0", "id": 3, "method": "tools/call",
  "params": {
    "name": "review_trigger_explain",
    "arguments": {
      "repo": "/Users/zmb/study/argusrepo",
      "base": "main", "target": "feature/drop-logger",
      "useKb": true, "flowchart": true, "journey": true,
      "intent": "新增日志采样能力",
      "tools": { "explain": ["m_glm46"] },
      "confirmCost": true, "idem": "ci-merge-1234"
    }
  }
}
// → { "result": { "content": [{ "type": "text", "text": "{\"ok\":true,\"jobId\":\"…\",\"key\":\"…\"}" }] } }
```

查阻塞性问题：

```json
{
  "jsonrpc": "2.0", "id": 4, "method": "tools/call",
  "params": {
    "name": "review_findings",
    "arguments": { "repo": "/Users/zmb/study/argusrepo", "base": "main", "target": "feature/drop-logger", "severity": "blocker" }
  }
}
```

工具不存在或参数非法时返回 `isError: true` 的结果（不会让服务崩溃）。

---

## 7. 关键概念与枚举值

### 7.1 严重度（severity）

`blocker` > `major` > `minor` > `info`（blocker 最高）。`severity=X` 过滤语义是「返回 X 及以上」。

### 7.2 发现处置状态（status）

`draft`（未处置）/ `adopted`（已采纳）/ `dismissed`（已驳回）。

### 7.3 幂等（idem）

- 可选，≤128 字符。同一 `idem` 在进程内 + 落盘两层去重：重复触发返回 `{deduplicated:true, jobId, key}`，不重复执行。
- 用途：CI 里同一 MR 的同一提交触发多次时，只真正跑一次。
- 注意：`idem` 只保证「同一外部事件不重复跑」；`storeKey` 本身仍幂等（同 repo+分支对重复触发会复用/覆盖同一产物）。

### 7.4 产物多版本

- 每次重跑前，把上一版产物归档为 `<key>.v<ts>.json`（`ts` = 触发时间戳）。
- 保留上限 `config.storage.maxVersions`（默认 10），先进先出滚动删除最老版本。
- 通过 `history` 的 `versions[]` 查看，`review-version` 取具体版本。
- 也可用 `GET /api/report/versions?key=…` 列历史，加上 `&version=…` 读指定快照。双副本模式在共享 S3 前缀中读写这些版本。

### 7.5 并发

- `config.queue.concurrency`（默认 2）控制全局同时在跑任务数上限；超出部分排队等待。
- 同一评审（同 key）已有任务在跑时不叠跑（除非带 `replaceActive:true`）。

---

## 8. 错误码总表

| HTTP 状态 | `code`（如返回） | 场景 |
|---|---|---|
| 400 | — | 参数缺失（缺 repo/base/target）、仓库无效、ref 非法、key 不匹配、无代码差异、工具不可用、`intentFile` 越界、`idem` 超长、`mr` 缺字段 |
| 401 | `needLogin` | 未登录 / token 失效 |
| 403 | `FORBIDDEN` | 角色不足 |
| 404 | — | API 不存在、产物不存在、版本不存在 |
| 409 | — | MR 拉源码时本地已有同名非空目录、站点已初始化 |
| 502 | — | GitLab 集成不可用、MR 拉源码失败、知识库预检/同步异常 |

错误响应统一形如 `{ "error": "人话化的原因说明" }`（部分接口带 `code`）。

---

> 本文档与 `docs/API-MCP外部触发设计.md`（设计契约）、`app/public/docs/15-API与MCP外部触发.md`（内置用户手册）配套。字段以 `app/src/mcp/tools.js` 的 `inputSchema` 与 `app/src/trigger/trigger.js` 的实际实现为准。
