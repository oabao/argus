# API 与 MCP 外部触发（v2.16.0）

> 让外部系统（CI / 脚本 / AI Agent / IDE）通过 **REST** 或 **MCP** 复用智鉴 Argus 的评审引擎：触发「生成 AI 说明」「运行 AI 检查」，并查询任务状态、检查结果（阻塞性问题）、历史记录与当时的配置快照。网页上的原有入口与产物不受影响，外部触发的任务与网页触发完全一致。

## 一、登录拿 Token

外部调用方先登录换取会话 Token，后续请求带 `Authorization: Bearer <token>`：

```bash
curl -s -X POST http://127.0.0.1:8788/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"<用户>","password":"<密码>"}'
# 响应体里会回 token 字段，例如：
# { "ok": true, "token": "…", "user": {…} }
```

角色门禁与网页一致：触发说明需 `developer`，触发检查需 `reviewer`，查询接口登录即可（`viewer`）。

## 二、REST 触发与查询

### 触发说明 / 触发检查

复用网页同款接口，参数透传（新增 `intentFile`、`idem`、`mr` 等字段）：

```bash
curl -s -X POST http://127.0.0.1:8788/api/generate \
  -H 'Authorization: Bearer <token>' -H 'Content-Type: application/json' \
  -d '{
    "repo": "/srv/repos/myrepo",
    "base": "main",
    "target": "feature/checkout",
    "useKb": true,
    "intent": "重构下单流程，抽取风控校验",
    "confirmCost": true,
    "idem": "ci-merge-1234"
  }'
# → { "jobId": "…", "key": "16位hex" }
```

`/api/findings/generate` 同构，额外支持 `mode`（single/parallel/agent）、`tools.check`、`autoVerify`。触发后的任务与网页触发无区别，可在「任务列表 / 历史列表」看到，且产物带 `via` 来源标识（api / mcp / ui / webhook）。

### 查询接口

| 接口 | 说明 |
|------|------|
| `GET /api/external/status?repo=&base=&target=`（或 `?key=`） | 查任务状态，返回 `{key, jobs, latest}` |
| `GET /api/external/findings?repo=&base=&target=&severity=&status=&limit=` | 查检查结果，返回 `{key, summary, blockers, findings}`；`severity` 表示只返回该严重度及以上级别的发现（blocker 最高，往下是 major / minor / info） |
| `GET /api/external/history?repo=&base=&target=` | 查历史 + 配置快照，返回 `{key, latest, runs, versions}` |
| `GET /api/external/review-version?key=&version=` | 取历史某版本的完整产物 |
| `POST /api/external/estimate` | 触发前成本预评估（body 同 `/api/estimate`） |

## 三、MCP 服务

MCP over HTTP/SSE 挂在 `POST /mcp`，复用同一套账号鉴权（Bearer 或会话 cookie）。手写 JSON-RPC 2.0，零依赖。工具清单与 REST 一一对应：

| Tool | 对应 REST | 权限 |
|------|-----------|------|
| `review_trigger_explain` | `POST /api/generate` | developer |
| `review_trigger_check` | `POST /api/findings/generate` | reviewer |
| `review_job_status` | `GET /api/external/status` | viewer |
| `review_findings` | `GET /api/external/findings` | viewer |
| `review_history` | `GET /api/external/history` | viewer |
| `review_estimate` | `POST /api/external/estimate` | developer |
| `review_version` | `GET /api/external/review-version` | viewer |

```json
{ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} }
// → { "result": { "tools": [ { "name": "review_trigger_explain", "inputSchema": {…} }, … ] } }
```

## 四、新增能力说明

- **背景说明 intent**：`intent`（文本）或 `intentFile`（服务器本地文件路径，只允许站点数据目录或代码目录之内）二选一；同时给以 `intentFile` 为准。
- **幂等 idem**：可选幂等键（≤128 字符）。同一 `idem` 重复触发不会重复执行，返回 `{deduplicated:true, jobId, key}`。
- **MR 拉源码**：`mr:{projectId,iid}` 触发时先把 MR 源码拉到本地 git 仓库，再走与本地仓库完全一致的路径（agent 深读可用，不降级）。
- **配置快照与产物多版本**：每次运行落 `runConfig`（只含工具 id/label/kind，不含密钥；intent 只落元信息）与运行历史；产物历史版本 `<key>.v<ts>.json`，`config.storage.maxVersions`（默认 10）FIFO 滚动保留。
- **并发可配**：`config.queue.concurrency`（默认 2）控制全局同时在跑任务数，超出排队等待。
