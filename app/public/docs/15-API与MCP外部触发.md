# API 与 MCP 外部触发（v2.16.0）

> 让外部系统（CI / 脚本 / AI Agent / IDE）通过 **REST** 或 **MCP** 复用智鉴 Argus 的评审引擎：触发「生成 AI 说明」「运行 AI 检查」，并查询任务状态、检查结果（阻塞性问题）、历史记录与当时的配置快照。网页上的原有入口与产物不受影响，外部触发的任务与网页触发完全一致（仅 `via` 字段区分来源）。
>
> **完整字段级说明、全部 curl 示例、错误码总表见 [`开放 API 参考（完整字段与示例）`](/docs.html#16-开放API参考.md)。** 本文是速查版。

## 一、登录拿 Token

外部调用方先登录换取会话 Token（7 天有效），后续请求带 `Authorization: Bearer <token>`。

```bash
curl -s -X POST http://127.0.0.1:8799/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"<用户>","password":"<密码>"}'
# → { "ok": true, "token": "…", "user": { "username":"…", "role":"developer" } }
```

角色门禁与网页一致：触发说明需 `developer`，触发检查需 `reviewer`，查询接口登录即可（`viewer`）。

## 二、REST 触发

### 触发说明 / 触发检查

`POST /api/generate`（说明，developer）与 `POST /api/findings/generate`（检查，reviewer），参数完全透传（`base`/`target` 必填，其余可选）。

```bash
# 触发 AI 说明（claude agent 深读 + 流程图 + 知识库 + 幂等）
curl -s -X POST http://127.0.0.1:8799/api/generate \
  -H 'Authorization: Bearer <token>' -H 'Content-Type: application/json' \
  -d '{
    "repo": "/Users/zmb/study/argusrepo",
    "base": "main", "target": "feature/drop-logger",
    "useKb": true, "viaAgent": true, "flowchart": true,
    "intent": "新增日志采样能力，降低高流量落盘压力",
    "skipDirs": ["vendor"], "confirmCost": true, "idem": "ci-merge-1234"
  }'
# → { "jobId": "…", "key": "16位hex" }
```

```bash
# 触发 AI 检查（多评审器并行 + 自动复核）
curl -s -X POST http://127.0.0.1:8799/api/findings/generate \
  -H 'Authorization: Bearer <token>' -H 'Content-Type: application/json' \
  -d '{"repo":"/Users/zmb/study/argusrepo","base":"main","target":"feature/drop-logger",
       "mode":"parallel","autoVerify":true,"confirmCost":true}'
# → { "jobId": "…", "key": "…" }
```

**响应形态**（按情况返回其一）：`{jobId,key}` 入队 / `{reused:true}` 复用 / `{deduplicated:true}` 幂等命中 / `{needConfirm:true, estimate}` 高成本待确认 / `{needKbBranch:true, missing:[…]}` 知识库缺分支 / `{activeJob:{…}}` 已有任务在跑。

**成本确认**：高成本（`confirmNeeded`）且没带 `confirmCost:true` 时，接口回 `{needConfirm:true, estimate}` 且不入队；二次带 `confirmCost:true` 才真正入队。Agent 场景可先调 `POST /api/external/estimate` 拿准确估算。

**MR 模式**：`repo` 可省，传 `mr:{projectId,iid}`，触发时先把 MR 源码拉到本地再走完整流程（agent 深读/流程图/旅程全可用，不降级）。

## 三、REST 查询

查询都以 `repo`+`base`+`target`（或直接给 `key`）定位一份评审。

| 接口 | 说明 |
|------|------|
| `GET /api/external/status?repo=&base=&target=`（或 `?key=`） | 查任务状态，返回 `{key, jobs, latest}`；`latest.status` ∈ pending/running/done/failed/canceled，部分失败带 `partial`/`failedPaths` |
| `GET /api/external/findings?repo=&base=&target=&severity=&status=&limit=` | 查检查结果，返回 `{key, summary, blockers, findings}`；`severity` 表示只回该严重度及以上（blocker > major > minor > info），`blockers` 便捷列出阻塞问题 |
| `GET /api/external/history?repo=&base=&target=` | 查历史 + **配置快照**（`latest.runConfig`：用了哪些模型/agent、跳过目录、mode 等，不含密钥），返回 `{key, latest, runs, versions}` |
| `GET /api/external/review-version?key=&version=` | 取历史某版本完整产物 |
| `POST /api/external/estimate` | 触发前成本预评估 |

**查阻塞性问题**：

```bash
curl -s "http://127.0.0.1:8799/api/external/findings?repo=…&base=main&target=feature/x&severity=blocker" \
  -H 'Authorization: Bearer <token>' | jq '.blockers'
```

## 四、MCP 服务

MCP over HTTP 挂在 `POST /mcp`，复用同一套账号鉴权（Bearer 或 cookie）。手写 JSON-RPC 2.0，零依赖。

```json
{ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"ci","version":"1.0"}} }
// → { "result": { "serverInfo": { "name": "argus", "version": "2.16.0" }, "capabilities": { "tools": {} } } }
```

工具清单（与 REST 一一对应）：

| Tool | 等价 REST | 权限 |
|------|-----------|------|
| `review_trigger_explain` | `POST /api/generate` | developer |
| `review_trigger_check` | `POST /api/findings/generate` | reviewer |
| `review_job_status` | `GET /api/external/status` | viewer |
| `review_findings` | `GET /api/external/findings` | viewer |
| `review_history` | `GET /api/external/history` | viewer |
| `review_estimate` | `POST /api/external/estimate` | developer |
| `review_version` | `GET /api/external/review-version` | viewer |

```json
{ "jsonrpc": "2.0", "id": 3, "method": "tools/call",
  "params": { "name": "review_trigger_explain",
    "arguments": { "repo": "/srv/repos/myrepo", "base": "main", "target": "feature/x",
      "useKb": true, "flowchart": true, "confirmCost": true, "idem": "ci-123" } } }
// → { "result": { "content": [{ "type": "text", "text": "{\"jobId\":\"…\",\"key\":\"…\"}" }] } }
```

## 五、新增能力要点

- **背景 intent**：`intent`（文本）或 `intentFile`（服务器本地文件路径，只允许站点数据/代码目录内）二选一，同时给以文件为准。
- **幂等 idem**：可选（≤128 字符），同一 `idem` 重复触发不重复执行，返回 `{deduplicated:true}`。
- **MR 拉源码**：`mr:{projectId,iid}` 先拉源码到本地，再走完整路径（不降级）。
- **配置快照 + 产物多版本**：每次运行落 `runConfig`（工具只留 id/label/kind 不含密钥、intent 只落元信息）+ 运行历史 `runs[]`（cap 20）；产物历史版本 `<key>.v<ts>.json`，`config.storage.maxVersions`（默认 10）FIFO 滚动。
- **并发可配**：`config.queue.concurrency`（默认 2）控制全局同时在跑任务数，超出排队。
- **任务可见性**：外部触发的任务与网页触发无区别，出现在同一任务列表/历史列表，`via` 标识来源。

## 六、错误码速查

| 状态 | 场景 |
|------|------|
| 400 | 参数缺失 / 仓库无效 / ref 非法 / key 不匹配 / 无差异 / intentFile 越界 / idem 超长 / mr 缺字段 |
| 401 | 未登录（`needLogin`） |
| 403 | 角色不足（`FORBIDDEN`） |
| 404 | API 不存在 / 产物不存在 |
| 409 | MR 拉源码本地已有同名非空目录 |
| 502 | GitLab 不可用 / MR 拉源码失败 / 知识库异常 |

---

> 完整说明见 [`开放 API 参考（完整字段与示例）`](/docs.html#16-开放API参考.md)（含全部字段类型/默认值、逐个接口的 curl 示例与响应 JSON、端到端脚本、MCP 完整示例）。
