# MCP 服务与客户端配置

智鉴 Argus 的 MCP 服务让 Claude Code、Codex、IDE 及其他 AI Agent 客户端直接发现并调用评审能力。它与 REST 共用同一套评审引擎、队列、产物、历史、账号与权限。

- REST 接口的完整字段与 curl / Go / Python 示例见 [`开放 API 参考（REST）`](/docs.html#16-开放API参考.md)。
- 鉴权、角色、异步任务、成本确认、幂等和 MR 等公共概念见 [`API 说明：总览、鉴权与接入约定`](/docs.html#15-API说明-总览与鉴权.md)。

## 一、端点与连接约定

| 项 | 说明 |
|---|---|
| 端点 | `POST http://<服务地址>:<端口>/mcp`，本机默认 `http://127.0.0.1:8799/mcp` |
| 方法 | 仅支持 `POST`；`GET /mcp` 返回 HTTP `405` `{"error":"MCP 仅支持 POST"}` |
| 请求头 | `Authorization: Bearer <token>`、`Content-Type: application/json` |
| 鉴权 | 复用账号体系：Bearer token（推荐）或浏览器会话 cookie；未登录返回 HTTP `401` `{"error":"未登录","needLogin":true}` |
| 协议 | JSON-RPC 2.0；支持单条请求与批量数组；手写实现，零外部依赖 |
| 协议版本 | `2024-11-05` |
| 响应形态 | 当前实现返回普通 `application/json`；**不提供 SSE / `text/event-stream` 流式响应，也不维护 `Mcp-Session-Id`** |
| 通知请求 | `notifications/initialized` 单条请求返回 HTTP `202` + `{}`；批量数组中只含通知时返回 HTTP `200` + `[]` |
| 服务信息 | `initialize` 返回 `serverInfo: { name: "argus", version: "<服务端版本>" }`；版本随运行版本变化（本版为 `2.37.4`） |

**支持的 JSON-RPC 方法**：

| 方法 | 作用 |
|---|---|
| `initialize` | 协商协议版本，返回服务端能力与工具能力 |
| `notifications/initialized` | 客户端初始化完成通知（无响应体） |
| `ping` | 连通性检查，返回空结果 `{}` |
| `tools/list` | 列出全部工具及其 `inputSchema` |
| `tools/call` | 调用指定工具 |

> 兼容性说明：服务端实现的是**纯 HTTP JSON 请求/响应**的 MCP 最小集，不使用 SSE 流式传输，也不使用 OAuth。客户端配置必须能设置 `Authorization` 请求头；如果所选客户端强制要求 SSE 或无法为远程 MCP 配置自定义 Header，请改用支持纯 POST JSON 的客户端，或在浏览器/反代层自行处理鉴权（需自行评估安全边界）。

## 二、鉴权与 Token 获取

先按 [`开放 API 参考`](/docs.html#16-开放API参考.md) 调用 `POST /api/auth/login` 拿到 token，再把它放入环境变量（不要把 token 写进提交到仓库的配置文件）：

```bash
export ARGUS_BASE_URL="http://127.0.0.1:8799"
export ARGUS_TOKEN="<登录接口返回的 token>"
```

如果服务端配置为免登录个人模式（`auth.enabled: false`），则无需 `Authorization` 头，服务端会按本地 `owner` 角色处理。

## 三、协议方法示例

### 1. `initialize`

请求：

```bash
curl -sS -X POST "$ARGUS_BASE_URL/mcp" \
  -H "Authorization: Bearer $ARGUS_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {
      "protocolVersion": "2024-11-05",
      "capabilities": {},
      "clientInfo": { "name": "curl", "version": "1.0" }
    }
  }'
```

响应：

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "protocolVersion": "2024-11-05",
    "capabilities": { "tools": {} },
    "serverInfo": { "name": "argus", "version": "2.37.4" }
  }
}
```

### 2. `notifications/initialized`

```bash
curl -sS -X POST "$ARGUS_BASE_URL/mcp" \
  -H "Authorization: Bearer $ARGUS_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'
```

响应为 HTTP `202`、body 为 `{}`（通知没有 `id`，服务端不返回 JSON-RPC 结果）。

### 3. `ping`

```bash
curl -sS -X POST "$ARGUS_BASE_URL/mcp" \
  -H "Authorization: Bearer $ARGUS_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"ping","params":{}}'
```

```json
{ "jsonrpc": "2.0", "id": 2, "result": {} }
```

### 4. `tools/list`

```bash
curl -sS -X POST "$ARGUS_BASE_URL/mcp" \
  -H "Authorization: Bearer $ARGUS_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/list","params":{}}'
```

响应为全部 8 个工具的完整列表（下面是实际响应结构）：

```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "result": {
    "tools": [
      {
        "name": "review_trigger_explain",
        "description": "触发「生成 AI 说明」（等价 POST /api/generate）",
        "inputSchema": {
          "type": "object",
          "properties": {
            "repo": {
              "type": "string",
              "description": "本地 git 工作树路径（mr 模式可省略）"
            },
            "base": {
              "type": "string",
              "description": "base 分支/ref（必填；mr 模式为 MR source 分支名）"
            },
            "target": {
              "type": "string",
              "description": "target 分支/ref（必填；mr 模式为 MR target 分支名）"
            },
            "key": {
              "type": "string",
              "description": "16 位 hex，传了必须与 storeKey(repo,base,target) 一致"
            },
            "force": {
              "type": "boolean"
            },
            "paths": {
              "type": "array",
              "items": {
                "type": "string"
              }
            },
            "hunkIds": {
              "type": "array",
              "items": {
                "type": "string"
              }
            },
            "useKb": {
              "type": "boolean"
            },
            "confirmCost": {
              "type": "boolean"
            },
            "viaAgent": {
              "type": "boolean"
            },
            "flowchart": {
              "type": "boolean"
            },
            "journey": {
              "type": "boolean"
            },
            "autoCritic": {
              "type": "boolean"
            },
            "intent": {
              "type": "string"
            },
            "intentFile": {
              "type": "string",
              "description": "服务器本地文件路径（dataDir/codeDir 内）"
            },
            "tools": {
              "type": "object",
              "properties": {
                "explain": {
                  "type": "array",
                  "items": {
                    "type": "string"
                  }
                }
              }
            },
            "preset": {
              "type": "string",
              "description": "评审组合名或 ID（ps_xxxxxxxx）；可用 list_presets 查询"
            },
            "skipDirs": {
              "type": "array",
              "items": {
                "type": "string"
              }
            },
            "skipNonCode": {
              "type": "boolean"
            },
            "kbBranchPlan": {
              "type": "object"
            },
            "mr": {
              "type": "object",
              "properties": {
                "projectId": {
                  "type": "string"
                },
                "iid": {
                  "type": "number"
                }
              }
            },
            "replaceActive": {
              "type": "boolean"
            },
            "idem": {
              "type": "string",
              "description": "幂等键（≤128 字符）"
            }
          },
          "required": [
            "base",
            "target"
          ]
        }
      },
      {
        "name": "review_trigger_check",
        "description": "触发「运行 AI 检查」（等价 POST /api/findings/generate）",
        "inputSchema": {
          "type": "object",
          "properties": {
            "repo": {
              "type": "string"
            },
            "base": {
              "type": "string"
            },
            "target": {
              "type": "string"
            },
            "key": {
              "type": "string"
            },
            "paths": {
              "type": "array",
              "items": {
                "type": "string"
              }
            },
            "useKb": {
              "type": "boolean"
            },
            "confirmCost": {
              "type": "boolean"
            },
            "mode": {
              "type": "string",
              "enum": [
                "single",
                "parallel",
                "agent"
              ]
            },
            "autoVerify": {
              "type": "boolean"
            },
            "intent": {
              "type": "string"
            },
            "intentFile": {
              "type": "string"
            },
            "tools": {
              "type": "object",
              "properties": {
                "check": {
                  "type": "array",
                  "items": {
                    "type": "string"
                  }
                }
              }
            },
            "preset": {
              "type": "string",
              "description": "评审组合名或 ID（ps_xxxxxxxx）；可用 list_presets 查询"
            },
            "skipDirs": {
              "type": "array",
              "items": {
                "type": "string"
              }
            },
            "skipNonCode": {
              "type": "boolean"
            },
            "kbBranchPlan": {
              "type": "object"
            },
            "mr": {
              "type": "object",
              "properties": {
                "projectId": {
                  "type": "string"
                },
                "iid": {
                  "type": "number"
                }
              }
            },
            "replaceActive": {
              "type": "boolean"
            },
            "idem": {
              "type": "string"
            }
          },
          "required": [
            "base",
            "target"
          ]
        }
      },
      {
        "name": "review_job_status",
        "description": "按 repo+base+target（或 key）查任务状态（等价 GET /api/external/status）",
        "inputSchema": {
          "type": "object",
          "properties": {
            "repo": {
              "type": "string"
            },
            "base": {
              "type": "string"
            },
            "target": {
              "type": "string"
            },
            "key": {
              "type": "string"
            }
          }
        }
      },
      {
        "name": "review_findings",
        "description": "查检查结果与阻塞性问题（等价 GET /api/external/findings）",
        "inputSchema": {
          "type": "object",
          "properties": {
            "repo": {
              "type": "string"
            },
            "base": {
              "type": "string"
            },
            "target": {
              "type": "string"
            },
            "key": {
              "type": "string"
            },
            "severity": {
              "type": "string",
              "enum": [
                "blocker",
                "major",
                "minor",
                "info"
              ]
            },
            "status": {
              "type": "string",
              "enum": [
                "draft",
                "adopted",
                "dismissed"
              ]
            },
            "limit": {
              "type": "number"
            }
          }
        }
      },
      {
        "name": "review_history",
        "description": "查历史 + 当时配置快照（等价 GET /api/external/history）",
        "inputSchema": {
          "type": "object",
          "properties": {
            "repo": {
              "type": "string"
            },
            "base": {
              "type": "string"
            },
            "target": {
              "type": "string"
            },
            "key": {
              "type": "string"
            }
          }
        }
      },
      {
        "name": "review_estimate",
        "description": "触发前成本预评估（等价 POST /api/external/estimate）",
        "inputSchema": {
          "type": "object",
          "properties": {
            "repo": {
              "type": "string"
            },
            "base": {
              "type": "string"
            },
            "target": {
              "type": "string"
            },
            "kind": {
              "type": "string",
              "enum": [
                "explain",
                "findings"
              ]
            },
            "paths": {
              "type": "array",
              "items": {
                "type": "string"
              }
            },
            "useKb": {
              "type": "boolean"
            },
            "mode": {
              "type": "string"
            },
            "hunkIds": {
              "type": "array",
              "items": {
                "type": "string"
              }
            },
            "tools": {
              "type": "object"
            },
            "preset": {
              "type": "string",
              "description": "评审组合名或 ID（ps_xxxxxxxx）；可用 list_presets 查询"
            },
            "skipDirs": {
              "type": "array",
              "items": {
                "type": "string"
              }
            },
            "skipNonCode": {
              "type": "boolean"
            }
          },
          "required": [
            "repo",
            "base",
            "target"
          ]
        }
      },
      {
        "name": "list_presets",
        "description": "列出当前账号可见的评审组合（含 mode / issues / canEdit）；等价 GET /api/presets",
        "inputSchema": {
          "type": "object",
          "properties": {}
        }
      },
      {
        "name": "review_version",
        "description": "取历史某版本产物（等价 GET /api/external/review-version）",
        "inputSchema": {
          "type": "object",
          "properties": {
            "key": {
              "type": "string"
            },
            "version": {
              "type": "string"
            }
          },
          "required": [
            "key",
            "version"
          ]
        }
      }
    ]
  }
}
```

每个工具的 `inputSchema` 与下面「工具参考」的参数表一致。

### 5. `tools/call` 通用格式

请求：

```json
{
  "jsonrpc": "2.0",
  "id": 4,
  "method": "tools/call",
  "params": {
    "name": "<工具名>",
    "arguments": { }
  }
}
```

成功时结果按 MCP 约定放在 `result.content` 的 `text` 中，且 `text` 本身是 **JSON 字符串**（需要再解析一次）：

```json
{
  "jsonrpc": "2.0",
  "id": 4,
  "result": {
    "content": [
      { "type": "text", "text": "{\"ok\":true,\"jobId\":\"f17fcd92996d\",\"key\":\"f5da5a57d6ff0e7a\"}" }
    ]
  }
}
```

批量请求示例：

```json
[
  { "jsonrpc": "2.0", "id": 1, "method": "ping" },
  { "jsonrpc": "2.0", "method": "notifications/initialized" }
]
```

返回数组只包含有 `id` 的响应（通知被丢弃）：

```json
[
  { "jsonrpc": "2.0", "id": 1, "result": {} }
]
```

**错误分层**：

| 情况 | 返回形态 |
|---|---|
| JSON 不是合法 JSON/超出请求体限制 | HTTP `400` / `413`（与普通 REST 一致） |
| 缺少 JSON-RPC 2.0 结构（如缺 `jsonrpc` 字段） | HTTP `200`，JSON-RPC 顶层 `error`，`code: -32600`，如 `Invalid Request：不是 JSON-RPC 2.0` |
| 未知 JSON-RPC 方法 | HTTP `200`，JSON-RPC 顶层 `error`，`code: -32601`，如 `Method not found：xxx` |
| 工具不存在 | HTTP `200`，`result.isError: true`，`content[0].text` 为 `工具不存在：xxx` |
| 工具权限不足 | HTTP `200`，`result.isError: true`，`content[0].text` 如 `权限不足：工具 review_trigger_check 至少需要「reviewer」角色` |
| 工具执行抛异常 | HTTP `200`，`result.isError: true`，`content[0].text` 为异常信息 |
| 工具参数/业务校验失败（如缺 `repo`、`key` 不合法、未配置模型） | HTTP `200`，通常仍是普通 `result`（**不一定有 `isError`**），`content[0].text` 内为业务错误 JSON（如 `{"ok":false,"code":400,"error":"缺少 repo / base / target"}` 或 `{"error":"key 不合法"}`）；客户端需要解析 `text` 判断 `error`/`ok` |

## 四、工具参考（共 8 个）

| 工具 | 等价 REST | 最低角色 | 作用 |
|---|---|---|---|
| `review_trigger_explain` | `POST /api/generate` | `developer` | 触发「生成 AI 说明」 |
| `review_trigger_check` | `POST /api/findings/generate` | `reviewer` | 触发「运行 AI 检查」 |
| `review_job_status` | `GET /api/external/status` | `viewer` | 查任务状态与进度 |
| `review_findings` | `GET /api/external/findings` | `viewer` | 查检查结果与阻塞问题 |
| `review_history` | `GET /api/external/history` | `viewer` | 查历史与配置快照 |
| `review_estimate` | `POST /api/external/estimate` | `developer` | 触发前成本预评估 |
| `list_presets` | `GET /api/presets` | `viewer` | 列出当前账号可见的评审组合 |
| `review_version` | `GET /api/external/review-version` | `viewer` | 读取历史某版本完整产物 |

### 4.1 `review_trigger_explain`

触发说明，返回与 REST `POST /api/generate` 相同的触发结果（工具结果 JSON 带 `ok:true`）。

**参数**：

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `repo` | string | 本地模式必填 | 本地 git 工作树路径；`mr` 模式可省略 |
| `base` | string | schema 必填 | base 分支/ref；MR 模式由服务端覆盖 |
| `target` | string | schema 必填 | target 分支/ref；MR 模式由服务端覆盖 |
| `key` | string | 否 | 16 位 hex；传了必须与服务端计算值一致 |
| `force` / `useKb` / `confirmCost` / `viaAgent` / `flowchart` / `journey` / `autoCritic` / `replaceActive` | boolean | 否 | 语义同 REST 字段 |
| `paths` / `hunkIds` / `skipDirs` | string[] | 否 | 语义同 REST 字段 |
| `skipNonCode` | boolean | 否 | 跳过非代码文档 |
| `intent` / `intentFile` | string | 否 | 改动背景文本或目录内文件路径 |
| `tools` | object | 否 | `{"explain":["main-model","deep-agent"]}` |
| `preset` | string | 否 | 组合名称或 `ps_xxxxxxxx`；与 `tools`/`viaAgent` 互斥（同时传其他选择字段也会被 400 拒绝） |
| `kbBranchPlan` | object | 否 | 知识库分支映射 |
| `mr` | object | 否 | `{"instanceId":"gli_xxxxxxxx","projectId":"12345","iid":88}`；多实例环境需要 `instanceId` |
| `idem` | string | 否 | 幂等键 ≤128 字符 |

**调用示例**：

```json
{
  "jsonrpc": "2.0",
  "id": 10,
  "method": "tools/call",
  "params": {
    "name": "review_trigger_explain",
    "arguments": {
      "repo": "/srv/repos/demo",
      "base": "main",
      "target": "feature",
      "confirmCost": true,
      "intent": "新增日志采样能力"
    }
  }
}
```

响应 `content[0].text` 内：

```json
{ "ok": true, "jobId": "23e630b571a4", "key": "f5da5a57d6ff0e7a" }
```

### 4.2 `review_trigger_check`

触发检查。参数与 `review_trigger_explain` 同构，差异字段：

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `mode` | string | 否 | `single` / `parallel` / `agent` |
| `autoVerify` | boolean | 否 | 是否自动复核；省略为 `false` |
| `tools` | object | 否 | `{"check":["main-model","deep-agent"]}` |
| `preset` | string | 否 | 组合名称或 ID；与 `tools`/`mode` 互斥（同时传其他选择字段也会被 400 拒绝） |

其余 `repo` / `base` / `target` / `key` / `paths` / `useKb` / `confirmCost` / `intent` / `intentFile` / `skipDirs` / `skipNonCode` / `kbBranchPlan` / `mr` / `replaceActive` / `idem` 同 4.1；检查工具 `inputSchema` 不含 `force` / `hunkIds` / `viaAgent` / `flowchart` / `journey` / `autoCritic`。必须已配置至少一个可用模型或本地 Agent，否则返回业务错误。

**调用示例**：

```json
{
  "jsonrpc": "2.0",
  "id": 11,
  "method": "tools/call",
  "params": {
    "name": "review_trigger_check",
    "arguments": {
      "repo": "/srv/repos/demo",
      "base": "main",
      "target": "feature",
      "mode": "single",
      "confirmCost": true
    }
  }
}
```

响应 `content[0].text` 内：

```json
{ "ok": true, "jobId": "230068987b83", "key": "f5da5a57d6ff0e7a" }
```

### 4.3 `review_job_status`

**参数**：`key`（16 位 hex）或 `repo` + `base` + `target` 二选一；均可省略时返回空任务结构。响应与 REST `GET /api/external/status` 一致（`key` / `jobs` / `latest`）。

```json
{
  "jsonrpc": "2.0",
  "id": 12,
  "method": "tools/call",
  "params": {
    "name": "review_job_status",
    "arguments": { "repo": "/srv/repos/demo", "base": "main", "target": "feature" }
  }
}
```

响应 `content[0].text` 内：

```json
{ "key": "f5da5a57d6ff0e7a", "jobs": [], "latest": null }
```

### 4.4 `review_findings`

**参数**：

| 参数 | 类型 | 说明 |
|---|---|---|
| `key` 或 `repo`+`base`+`target` | string | 定位评审 |
| `severity` | string | `blocker` / `major` / `minor` / `info`（返回该级及以上） |
| `status` | string | `draft` / `adopted` / `dismissed` |
| `limit` | number | 返回条数上限，默认 100，范围 1–500 |

响应与 REST `GET /api/external/findings` 一致（`key` / `generatedAt` / `summary` / `blockers` / `findings`）。

```json
{
  "jsonrpc": "2.0",
  "id": 13,
  "method": "tools/call",
  "params": {
    "name": "review_findings",
    "arguments": { "repo": "/srv/repos/demo", "base": "main", "target": "feature", "severity": "major", "limit": 100 }
  }
}
```

响应 `content[0].text` 内为与 REST 相同结构的 JSON；有发现时的完整示例（`blockers` 是从过滤后的 `findings` 中筛出的 `blocker` 项）：

```json
{
  "key": "f5da5a57d6ff0e7a",
  "generatedAt": "2026-12-28T04:00:00.000Z",
  "summary": {
    "total": 2,
    "bySeverity": { "blocker": 1, "major": 1, "minor": 0, "info": 0 },
    "open": 1,
    "adopted": 1,
    "dismissed": 0
  },
  "blockers": [
    {
      "id": "fnd_a1b2c3d4",
      "hunkId": "a1b2c3d4",
      "severity": "blocker",
      "category": "bug",
      "confidence": "high",
      "title": "空指针风险",
      "description": "示例描述",
      "suggestion": "示例建议",
      "evidence": "src/a.js:1 示例依据",
      "status": "draft",
      "detectedBy": "doc-model",
      "foundAt": "2026-12-28T04:00:00.000Z",
      "file": "src/a.js"
    }
  ],
  "findings": [
    {
      "id": "fnd_a1b2c3d4",
      "hunkId": "a1b2c3d4",
      "severity": "blocker",
      "category": "bug",
      "confidence": "high",
      "title": "空指针风险",
      "description": "示例描述",
      "suggestion": "示例建议",
      "evidence": "src/a.js:1 示例依据",
      "status": "draft",
      "detectedBy": "doc-model",
      "foundAt": "2026-12-28T04:00:00.000Z",
      "file": "src/a.js"
    },
    {
      "id": "fnd_a1b2c3d4",
      "hunkId": "a1b2c3d4",
      "severity": "major",
      "category": "bug",
      "confidence": "high",
      "title": "边界处理建议",
      "description": "示例描述",
      "suggestion": "示例建议",
      "evidence": "src/a.js:1 示例依据",
      "status": "adopted",
      "detectedBy": "doc-model",
      "foundAt": "2026-12-28T04:00:00.000Z",
      "file": "src/a.js"
    }
  ]
}
```

无产物时返回：

```json
{ "key": "0123456789abcdef", "generatedAt": null, "summary": { "total": 0, "bySeverity": { "blocker": 0, "major": 0, "minor": 0, "info": 0 }, "open": 0, "adopted": 0, "dismissed": 0 }, "blockers": [], "findings": [] }
```

### 4.5 `review_history`

**参数**：`key` 或 `repo` + `base` + `target`。响应与 REST `GET /api/external/history` 一致（`key` / `latest` / `runs` / `versions`）。

```json
{
  "jsonrpc": "2.0",
  "id": 14,
  "method": "tools/call",
  "params": {
    "name": "review_history",
    "arguments": { "key": "f5da5a57d6ff0e7a" }
  }
}
```

响应 `content[0].text` 内：

```json
{ "key": "f5da5a57d6ff0e7a", "latest": null, "runs": [], "versions": [] }
```

### 4.6 `review_estimate`

**参数**：`repo`、`base`、`target` 必填；可选 `kind`（`explain` / `findings`）、`paths`、`useKb`、`mode`、`hunkIds`、`tools`、`preset`、`skipDirs`、`skipNonCode`。响应为与 REST `POST /api/external/estimate` 相同的估算对象（直接返回、不包 `estimate`）。

```json
{
  "jsonrpc": "2.0",
  "id": 15,
  "method": "tools/call",
  "params": {
    "name": "review_estimate",
    "arguments": { "repo": "/srv/repos/demo", "base": "main", "target": "feature", "kind": "explain" }
  }
}
```

响应 `content[0].text` 内：

```json
{
  "files": [{ "path": "src/a.js", "hunks": 1, "inputTokens": 35 }],
  "fileCount": 1,
  "totalHunks": 1,
  "totalIn": 35,
  "totalOut": 450,
  "estCost": 0,
  "truncated": false,
  "confirmNeeded": false,
  "priceNote": "按约 ¥2/百万输入、¥8/百万输出 token 粗估（量级参考，实际以服务商账单为准）"
}
```

### 4.7 `list_presets`

无必填参数，返回当前账号可见的评审组合 DTO 列表（与 `GET /api/presets` 一致）。

```json
{
  "jsonrpc": "2.0",
  "id": 16,
  "method": "tools/call",
  "params": { "name": "list_presets", "arguments": {} }
}
```

响应 `content[0].text` 内：

```json
{
  "presets": [
    {
      "id": "ps_4ce90770",
      "name": "团队标准审查",
      "scope": "team",
      "owner": "owner1",
      "models": ["main-model"],
      "agents": [],
      "viaAgent": false,
      "arbitrator": false,
      "arbitratorTool": "",
      "sessionReuse": false,
      "mode": "single",
      "canEdit": true,
      "issues": [],
      "createdAt": "2026-12-28T04:08:37.093Z",
      "updatedAt": "2026-12-28T04:08:37.093Z"
    }
  ]
}
```

没有可见组合时返回 `{"presets":[]}`。

### 4.8 `review_version`

**参数**：`key`（必填，16 位 hex）、`version`（必填，来自 `review_history` 的 `versions[].version`）。参数不合法时返回业务错误 JSON（如 `{"error":"key 不合法"}` 或 `{"error":"该版本不存在"}`），注意此时可能是普通 `result` 而不是 `isError`。

```json
{
  "jsonrpc": "2.0",
  "id": 17,
  "method": "tools/call",
  "params": {
    "name": "review_version",
    "arguments": { "key": "825e04a7bc42a502", "version": "20261228T040000" }
  }
}
```

响应 `content[0].text` 内为该版本完整产物 JSON（字段同 `GET /api/external/review-version`，完整响应示例见开放 API 参考第 9 节）。

## 五、MCP 客户端配置示例

> 以下配置都假设 `ARGUS_TOKEN` 已经通过登录接口获得。token 默认 7 天有效；不要把真实 token 提交到 git 仓库。

### 5.1 Claude Code

**命令行添加（推荐，项目/用户级配置由 Claude Code 管理）**：

```bash
export ARGUS_BASE_URL="http://127.0.0.1:8799"
export ARGUS_TOKEN="<登录接口返回的 token>"
claude mcp add --transport http argus "$ARGUS_BASE_URL/mcp" \
  --header "Authorization: Bearer $ARGUS_TOKEN"
```

需要指定作用域时加 `--scope project` / `--scope user` / `--scope local`。验证配置：

```bash
claude mcp list
```

**项目配置文件 `.mcp.json`（与 `claude mcp add --scope project` 生成格式相同）**：

```json
{
  "mcpServers": {
    "argus": {
      "type": "http",
      "url": "http://127.0.0.1:8799/mcp",
      "headers": {
        "Authorization": "Bearer <ARGUS_TOKEN>"
      }
    }
  }
}
```

把 `<ARGUS_TOKEN>` 替换为实际 token；如提交到团队仓库，请结合你所在 Claude Code 版本的密钥/环境变量管理方式，不要把真实 token 写入版本库。

### 5.2 Codex CLI

`codex mcp add` 会写入 `~/.codex/config.toml`（`HOME` 目录下）；推荐使用环境变量读取 Bearer token：

```bash
export ARGUS_BASE_URL="http://127.0.0.1:8799"
export ARGUS_TOKEN="<登录接口返回的 token>"
codex mcp add argus --url "$ARGUS_BASE_URL/mcp" --bearer-token-env-var ARGUS_TOKEN
```

对应的 `~/.codex/config.toml` 配置为：

```toml
[mcp_servers.argus]
url = "http://127.0.0.1:8799/mcp"
bearer_token_env_var = "ARGUS_TOKEN"
```

### 5.3 Cursor

在项目根目录创建 `.cursor/mcp.json`（或写入你的 Cursor MCP 配置位置）。不同 Cursor 版本对 HTTP MCP 的字段支持可能不同；若客户端要求显式指定传输类型，可补充 `"type": "http"`：

```json
{
  "mcpServers": {
    "argus": {
      "url": "http://127.0.0.1:8799/mcp",
      "headers": {
        "Authorization": "Bearer <ARGUS_TOKEN>"
      }
    }
  }
}
```

### 5.4 VS Code

在项目 `.vscode/mcp.json` 中配置（使用 VS Code 的输入变量避免把 token 写进文件）：

```json
{
  "inputs": [
    {
      "type": "promptString",
      "id": "argus-token",
      "description": "Argus 登录 token",
      "password": true
    }
  ],
  "servers": {
    "argus": {
      "type": "http",
      "url": "http://127.0.0.1:8799/mcp",
      "headers": {
        "Authorization": "Bearer ${input:argus-token}"
      }
    }
  }
}
```

### 5.5 其他支持 Streamable HTTP 的 MCP 客户端

通用要求：

- 服务器地址：`http://<host>:<port>/mcp`
- 传输方式：HTTP POST JSON-RPC 2.0（当前服务端不返回 SSE，不要求 `Mcp-Session-Id`）
- 必须能配置自定义请求头 `Authorization: Bearer <token>`（否则只能在服务端关闭登录时使用）
- 客户端配置中的 `type`/`url`/`headers` 字段名以客户端文档为准；可先用本页「协议方法示例」或下面的 Python 脚本验证连通性再填客户端配置。

**Python 原始 JSON-RPC 客户端示例（标准库，可直接运行）**：

```python
import json
import os
import urllib.request

base = os.environ.get("ARGUS_BASE_URL", "http://127.0.0.1:8799")
token = os.environ["ARGUS_TOKEN"]

def rpc(method, params=None, req_id=1):
    payload = {"jsonrpc": "2.0", "id": req_id, "method": method, "params": params or {}}
    req = urllib.request.Request(
        base + "/mcp",
        data=json.dumps(payload).encode("utf-8"),
        method="POST",
        headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req) as resp:
        return json.loads(resp.read())

print(json.dumps(rpc("initialize", {
    "protocolVersion": "2024-11-05",
    "capabilities": {},
    "clientInfo": {"name": "python-doc-example", "version": "1.0"},
}), ensure_ascii=False, indent=2))
print(json.dumps(rpc("tools/list", req_id=2), ensure_ascii=False, indent=2))
print(json.dumps(rpc("tools/call", {
    "name": "review_findings",
    "arguments": {"repo": os.environ.get("ARGUS_REPO", "/srv/repos/demo"),
                  "base": os.environ.get("ARGUS_BASE_REF", "main"),
                  "target": os.environ.get("ARGUS_TARGET_REF", "feature")},
}, req_id=3), ensure_ascii=False, indent=2))
```

## 六、排查配置

| 现象 | 原因 | 处理 |
|---|---|---|
| 客户端提示 401 / 未登录 | 没带 `Authorization` 头、token 写错/过期（默认 7 天）或被服务端清除 | 重新 `POST /api/auth/login` 获取 token，更新客户端 Header/环境变量 |
| 客户端报 405 | 用了 `GET` 请求 `/mcp` | MCP 端点仅支持 `POST` |
| 客户端连不上或一直转圈 | 客户端强制要求 SSE/Streamable HTTP 流式会话，当前服务端只返回 JSON | 改用支持纯 HTTP JSON 的客户端，或先用上面的 curl/Python 示例验证服务可达 |
| 工具列表为空或 `tools/list` 正常但调用失败 | 账号角色不足 | 调触发说明需要 `developer`，触发检查需要 `reviewer`；错误通常在 `result.isError` 或业务 JSON 中 |
| 返回 `result.isError: true` | 工具名不存在、角色不足或执行抛异常 | 查看 `content[0].text` 的具体原因 |
| 返回 HTTP `200` 但 `content[0].text` 里有 `error` | 参数/业务校验失败（如 key 不合法、未配置模型、缺少 repo） | 解析 `content[0].text` JSON 中的 `error` / `ok` 处理；客户端不能只看 HTTP 状态码 |
| `tools/call` 得到的 `text` 需要再解析一次 | MCP 结果按文本包装，`text` 是 JSON 字符串 | 先取 `result.content[0].text`，再 `JSON.parse` |
