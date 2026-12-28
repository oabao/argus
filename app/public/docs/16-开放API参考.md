# 开放 API 参考（REST）

本文档是「API 说明」栏目的完整 REST 参考：列出每个对外接口的字段、成功响应、常见分支与错误，并为每个接口提供**完整可运行的 curl、Go、Python 示例**。

- 鉴权、角色、异步任务、成本确认、幂等、评审组合、MR 模式等公共约定见 [`API 说明：总览、鉴权与接入约定`](/docs.html#15-API说明-总览与鉴权.md)。
- MCP 协议、全部工具和客户端配置见 [`MCP 服务与客户端配置`](/docs.html#21-MCP服务与客户端配置.md)。

> 示例中的响应值来自当前实现的实际调用结果；示例 token、jobId、时间戳、仓库路径是示意值，实际调用以返回为准。
>
> 所有 curl / Go / Python 示例都读取 [`API 说明：总览与鉴权`](/docs.html#15-API说明-总览与鉴权.md) 第二节列出的环境变量（`ARGUS_BASE_URL`、`ARGUS_TOKEN`、`ARGUS_REPO`、`ARGUS_BASE_REF`、`ARGUS_TARGET_REF`、`ARGUS_KEY`、`ARGUS_VERSION` 等）。

## 接口总览

| 接口 | 方法 | 最低角色 | 用途 |
|---|---|---|---|
| `/api/auth/login` | POST | 公开 | 登录换取 Bearer token |
| `/api/generate` | POST | developer | 触发「生成 AI 说明」 |
| `/api/findings/generate` | POST | reviewer | 触发「运行 AI 检查」 |
| `/api/journey/generate` | POST | developer | 触发生成/重试「代码走读旅程」 |
| `/api/external/estimate` | POST | developer | 触发前成本预评估 |
| `/api/external/status` | GET | viewer | 查询任务状态与进度 |
| `/api/external/findings` | GET | viewer | 查询检查结果与阻塞问题 |
| `/api/external/history` | GET | viewer | 查询历史、配置快照与版本列表 |
| `/api/external/review-version` | GET | viewer | 读取指定历史版本完整产物 |
| `/api/presets` | GET | viewer | 列出当前账号可见的评审组合 |

---

## 1. 登录 — `POST /api/auth/login`

**权限**：公开（无需 token）。

**请求体字段**：

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `username` | string | 是 | 用户名 |
| `password` | string | 是 | 密码 |

**成功响应字段**：

| 字段 | 类型 | 说明 |
|---|---|---|
| `ok` | boolean | 恒为 `true` |
| `token` | string | 48 位十六进制会话 token，后续放在 `Authorization: Bearer <token>` |
| `user` | object | `id` / `username` / `displayName` / `role` / `createdAt` |
| `enabled` | boolean | 是否开启登录；`false` 时不返回 token |
| `needSetup` | boolean | 是否还没有任何账号 |
| `allowSignup` | boolean | 是否开放自助注册 |

**响应示例**：

```json
{
  "ok": true,
  "token": "d2abe0864d2b527111021bcd85845334a80b607e65b21a2b",
  "user": {
    "id": "1b25f9066ef2",
    "username": "owner1",
    "displayName": "Owner",
    "role": "owner",
    "createdAt": "2026-12-28T04:07:36.471Z"
  },
  "enabled": true,
  "needSetup": false,
  "allowSignup": false
}
```

**curl**：

```bash
curl -sS -X POST "$ARGUS_BASE_URL/api/auth/login" \
  -H 'Content-Type: application/json' \
  -d "{\"username\":\"$ARGUS_USERNAME\",\"password\":\"$ARGUS_PASSWORD\"}"
```

**Go**：

```go
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
)

func main() {
	base := os.Getenv("ARGUS_BASE_URL")
	if base == "" {
		base = "http://127.0.0.1:8799"
	}
	username := os.Getenv("ARGUS_USERNAME")
	password := os.Getenv("ARGUS_PASSWORD")
	body, _ := json.Marshal(map[string]interface{}{
		"username": username,
		"password": password,
	})
	req, err := http.NewRequest(http.MethodPost, base+"/api/auth/login", bytes.NewReader(body))
	if err != nil {
		panic(err)
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		panic(err)
	}
	defer res.Body.Close()
	out, _ := io.ReadAll(res.Body)
	fmt.Printf("HTTP %d\n%s\n", res.StatusCode, out)
}
```

**Python**：

```python
import json
import os
import urllib.request

base = os.environ.get("ARGUS_BASE_URL", "http://127.0.0.1:8799")
payload = {
    "username": os.environ.get("ARGUS_USERNAME", "alice"),
    "password": os.environ.get("ARGUS_PASSWORD", "change-me"),
}
req = urllib.request.Request(
    base + "/api/auth/login",
    data=json.dumps(payload).encode("utf-8"),
    method="POST",
    headers={"Content-Type": "application/json"},
)
with urllib.request.urlopen(req) as resp:
    print(resp.status)
    print(json.dumps(json.loads(resp.read()), ensure_ascii=False, indent=2))
```

**常见错误**：

| HTTP | 响应示例 | 场景 |
|---|---|---|
| 401 | `{"error":"用户名或密码错误"}` | 账号或密码错误；同一 IP + 用户名连续失败 5 次会被锁定 10 分钟 |

---

## 2. 触发「生成 AI 说明」— `POST /api/generate`

**权限**：`developer`。

**请求体字段**：

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `repo` | string | 本地模式必填 | 本地 git 工作树绝对路径；`mr` 模式可省略 |
| `base` | string | 本地模式必填 | 对比基线（分支或 ref）；`mr` 模式由服务端覆盖 |
| `target` | string | 本地模式必填 | 待评审分支/ref（评审对象）；`mr` 模式由服务端覆盖 |
| `key` | string | 否 | 16 位十六进制；传了必须与服务端计算的 key 一致 |
| `force` | boolean | 否 | 已有说明产物且未传 `paths`/`hunkIds` 时默认直接 `reused`；`true` 强制重跑 |
| `paths` | string[] | 否 | 只处理这些文件（相对仓库根的路径） |
| `hunkIds` | string[] | 否 | 只处理这些 hunk |
| `missingOnly` | boolean | 否 | 配合 `hunkIds` 只补缺失；没有待补改动时返回 `noTask` |
| `useKb` | boolean | 否 | 是否检索知识库，默认 `false` |
| `confirmCost` | boolean | 否 | 已确认高成本，允许入队（见公共约定） |
| `viaAgent` | boolean | 否 | 未指定工具/组合时是否采用默认 Agent 深读；配合 `flowchart` 使用 |
| `flowchart` | boolean | 否 | 同时生成改动流程图（需要所选工具包含 Agent） |
| `journey` | boolean | 否 | 完成后继续生成代码走读旅程 |
| `autoCritic` | boolean | 否 | 完成后自动审稿并按意见改写 |
| `intent` | string | 否 | 本次改动背景文本 |
| `intentFile` | string | 否 | 背景文件路径（只允许站点数据/代码目录内；与 `intent` 同给时文件优先） |
| `tools` | object | 否 | `{"explain":["main-model","deep-agent"]}` 指定说明生成器；与 `preset` 互斥 |
| `preset` | string | 否 | 评审组合名称或 ID；与 `tools`/`viaAgent`/`mode`/`arbitrator`/`arbitratorTool`/`sessionReuse` 互斥 |
| `skipDirs` | string[] | 否 | 跳过目录（不传回落全局设置） |
| `skipNonCode` | boolean | 否 | 跳过非代码文档（不传回落全局设置） |
| `kbBranchPlan` | object | 否 | 知识库来源分支映射 `{ "来源 id": "分支名" 或 null }` |
| `mr` | object | 否 | `{ "instanceId":"gli_xxxxxxxx", "projectId":"12345", "iid":88 }` |
| `replaceActive` | boolean | 否 | 同类型旧任务活跃时，先取消旧任务再入队 |
| `idem` | string | 否 | 幂等键，≤128 字符 |

**成功入队响应**：

| 字段 | 类型 | 说明 |
|---|---|---|
| `jobId` | string | 任务 ID（12 位十六进制） |
| `key` | string | 本次评审产物 key（16 位十六进制） |
| `preset` | object | 使用组合时可选返回组合元信息 `{id,name,scope}` |
| `warnings` | string[] | 兼容提示字段；当前版本不再截断组合工具，通常不出现 |

**成功响应示例**：

```json
{
  "jobId": "f17fcd92996d",
  "key": "f5da5a57d6ff0e7a"
}
```

**其他响应分支**：

```jsonc
// 已有产物且未强制重跑
{ "reused": true, "key": "f5da5a57d6ff0e7a" }

// 同一 idem 命中
{ "deduplicated": true, "jobId": "f17fcd92996d", "key": "f5da5a57d6ff0e7a" }

// 高成本未确认（不入队）
{
  "needConfirm": true,
  "estimate": {
    "files": [{ "path": "src/large.js", "hunks": 12, "inputTokens": 130000 }],
    "fileCount": 1,
    "totalHunks": 12,
    "totalIn": 130000,
    "totalOut": 5400,
    "estCost": 0.3,
    "truncated": false,
    "confirmNeeded": true,
    "priceNote": "按约 ¥2/百万输入、¥8/百万输出 token 粗估（量级参考，实际以服务商账单为准）"
  }
}

// 知识库分支缺失
{ "needKbBranch": [{ "id": "kb_abc123", "url": "https://git.example.com/team/docs.git", "subdir": "docs", "wanted": "feature", "branches": ["main"] }] }

// 同 key 已有任务在跑（未传 replaceActive）
{ "activeJob": { "id": "4a630f55c288", "type": "generate", "label": "AI 说明：1 个文件", "progress": ["任务内并行度 2 路（任务内 3/2 · 全局 3/2 → 生效 3/2）"] } }

// missingOnly 且没有待补改动
{ "noTask": true, "message": "当前范围没有待补的改动。" }
```

**curl**：

```bash
curl -sS -X POST "$ARGUS_BASE_URL/api/generate" \
  -H "Authorization: Bearer $ARGUS_TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{
    \"repo\": \"$ARGUS_REPO\",
    \"base\": \"$ARGUS_BASE_REF\",
    \"target\": \"$ARGUS_TARGET_REF\",
    \"force\": true,
    \"confirmCost\": true,
    \"useKb\": false,
    \"intent\": \"新增日志采样能力，降低高流量落盘压力\",
    \"skipDirs\": [\"vendor\"]
  }"
```

**Go**：

```go
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
)

func main() {
	base := os.Getenv("ARGUS_BASE_URL")
	if base == "" {
		base = "http://127.0.0.1:8799"
	}
	token := os.Getenv("ARGUS_TOKEN")
	repo := os.Getenv("ARGUS_REPO")
	if repo == "" {
		repo = "/srv/repos/demo"
	}
	baseRef := os.Getenv("ARGUS_BASE_REF")
	if baseRef == "" {
		baseRef = "main"
	}
	targetRef := os.Getenv("ARGUS_TARGET_REF")
	if targetRef == "" {
		targetRef = "feature"
	}
	body, _ := json.Marshal(map[string]interface{}{
		"repo":         repo,
		"base":         baseRef,
		"target":       targetRef,
		"force":        true,
		"confirmCost":  true,
		"useKb":        false,
		"intent":       "新增日志采样能力，降低高流量落盘压力",
		"skipDirs":     []string{"vendor"},
	})
	req, err := http.NewRequest(http.MethodPost, base+"/api/generate", bytes.NewReader(body))
	if err != nil {
		panic(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		panic(err)
	}
	defer res.Body.Close()
	out, _ := io.ReadAll(res.Body)
	fmt.Printf("HTTP %d\n%s\n", res.StatusCode, out)
}
```

**Python**：

```python
import json
import os
import urllib.request

base = os.environ.get("ARGUS_BASE_URL", "http://127.0.0.1:8799")
token = os.environ["ARGUS_TOKEN"]
payload = {
    "repo": os.environ.get("ARGUS_REPO", "/srv/repos/demo"),
    "base": os.environ.get("ARGUS_BASE_REF", "main"),
    "target": os.environ.get("ARGUS_TARGET_REF", "feature"),
    "force": True,
    "confirmCost": True,
    "useKb": False,
    "intent": "新增日志采样能力，降低高流量落盘压力",
    "skipDirs": ["vendor"],
}
req = urllib.request.Request(
    base + "/api/generate",
    data=json.dumps(payload).encode("utf-8"),
    method="POST",
    headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"},
)
with urllib.request.urlopen(req) as resp:
    print(resp.status)
    print(json.dumps(json.loads(resp.read()), ensure_ascii=False, indent=2))
```

**常见错误**：

| HTTP | 响应示例 | 场景 |
|---|---|---|
| 400 | `{"error":"缺少 repo / base / target"}` | 本地模式缺少必填字段 |
| 400 | `{"error":"仓库无效"}` | `repo` 不存在或不是 git 仓库 |
| 400 | `{"error":"分支不存在或 ref 不合法：main"}` | base/target 不存在或 ref 不合法 |
| 400 | `{"error":"key 与本次比对的仓库/分支不匹配"}` | 传了错误的 `key` |
| 400 | `{"error":"intentFile 路径越界（只允许站点数据目录或代码目录之内的文件）"}` | `intentFile` 不在允许目录内 |
| 400 | `{"error":"幂等键过长（≤128 字符）"}` | `idem` 超长 |
| 401 | `{"error":"未登录","needLogin":true}` | 未带 token / token 失效 |
| 403 | `{"error":"权限不足：该操作至少需要「开发者」角色（当前：只读访客）","needLogin":false}` | 角色不足 |
| 409 | `{"error":"旧任务尚未确认退出，请稍后重试"}` | `replaceActive` 等待旧任务退出超时 |

---

## 3. 触发「运行 AI 检查」— `POST /api/findings/generate`

**权限**：`reviewer`。触发前必须已在「设置」中配置至少一个可用的审查模型或本地 Agent，否则直接返回 `400`。

**请求体字段**（与说明接口同构的部分见上一节，本节列出差异与完整清单）：

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `repo` | string | 本地模式必填 | 本地 git 工作树绝对路径；`mr` 模式可省略 |
| `base` | string | 本地模式必填 | 对比基线（分支或 ref） |
| `target` | string | 本地模式必填 | 待评审分支/ref |
| `key` | string | 否 | 16 位十六进制，校验规则同说明接口 |
| `paths` | string[] | 否 | 只检查这些文件 |
| `hunkIds` | string[] | 否 | 只检查这些改动 |
| `missingOnly` | boolean | 否 | 仅补缺失部分；没有待补改动时返回 `noTask` |
| `useKb` | boolean | 否 | 是否检索知识库，默认 `false` |
| `mode` | string | 否 | `single`（单模型）/ `parallel`（多评审器并行）/ `agent`（仅本地 agent），默认 `single` |
| `autoVerify` | boolean | 否 | 是否自动复核；直接调用 REST 时省略即关闭（`false`）。GitLab Webhook 自动评审使用所属实例的 `autoReview.autoVerify`，默认开启 |
| `intent` | string | 否 | 本次改动背景文本 |
| `intentFile` | string | 否 | 背景文件路径（目录内；与 `intent` 同给时文件优先） |
| `tools` | object | 否 | `{"check":["main-model","deep-agent"]}` 指定检查工具；与 `preset` 互斥 |
| `preset` | string | 否 | 评审组合名称或 ID；与 `tools`/`viaAgent`/`mode`/`arbitrator`/`arbitratorTool`/`sessionReuse` 互斥 |
| `skipDirs` | string[] | 否 | 跳过目录 |
| `skipNonCode` | boolean | 否 | 跳过非代码文档 |
| `kbBranchPlan` | object | 否 | 知识库来源分支映射 |
| `mr` | object | 否 | `{ "instanceId":"gli_xxxxxxxx", "projectId":"12345", "iid":88 }` |
| `replaceActive` | boolean | 否 | 取消同类旧任务后再入队 |
| `confirmCost` | boolean | 否 | 已确认高成本 |
| `idem` | string | 否 | 幂等键，≤128 字符 |

**成功响应**：

```json
{
  "jobId": "230068987b83",
  "key": "f5da5a57d6ff0e7a"
}
```

使用评审组合时额外返回组合元信息，例如：

```json
{
  "jobId": "230068987b83",
  "key": "f5da5a57d6ff0e7a",
  "preset": { "id": "ps_4ce90770", "name": "团队标准审查", "scope": "team" }
}
```

**其他响应分支**：`needConfirm`、`needKbBranch`、`activeJob`、`missingOnly` 下 `noTask`、`idem` 命中 `deduplicated` 与 `POST /api/generate` 同形（检查链路没有 `reused` 形态）。

**curl**：

```bash
curl -sS -X POST "$ARGUS_BASE_URL/api/findings/generate" \
  -H "Authorization: Bearer $ARGUS_TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{
    \"repo\": \"$ARGUS_REPO\",
    \"base\": \"$ARGUS_BASE_REF\",
    \"target\": \"$ARGUS_TARGET_REF\",
    \"mode\": \"single\",
    \"autoVerify\": false,
    \"confirmCost\": true,
    \"intent\": \"新增日志采样能力，降低高流量落盘压力\"
  }"
```

**Go**：

```go
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
)

func main() {
	base := os.Getenv("ARGUS_BASE_URL")
	if base == "" {
		base = "http://127.0.0.1:8799"
	}
	token := os.Getenv("ARGUS_TOKEN")
	repo := os.Getenv("ARGUS_REPO")
	if repo == "" {
		repo = "/srv/repos/demo"
	}
	baseRef := os.Getenv("ARGUS_BASE_REF")
	if baseRef == "" {
		baseRef = "main"
	}
	targetRef := os.Getenv("ARGUS_TARGET_REF")
	if targetRef == "" {
		targetRef = "feature"
	}
	body, _ := json.Marshal(map[string]interface{}{
		"repo":        repo,
		"base":        baseRef,
		"target":      targetRef,
		"mode":        "single",
		"autoVerify":  false,
		"confirmCost": true,
		"intent":      "新增日志采样能力，降低高流量落盘压力",
	})
	req, err := http.NewRequest(http.MethodPost, base+"/api/findings/generate", bytes.NewReader(body))
	if err != nil {
		panic(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		panic(err)
	}
	defer res.Body.Close()
	out, _ := io.ReadAll(res.Body)
	fmt.Printf("HTTP %d\n%s\n", res.StatusCode, out)
}
```

**Python**：

```python
import json
import os
import urllib.request

base = os.environ.get("ARGUS_BASE_URL", "http://127.0.0.1:8799")
token = os.environ["ARGUS_TOKEN"]
payload = {
    "repo": os.environ.get("ARGUS_REPO", "/srv/repos/demo"),
    "base": os.environ.get("ARGUS_BASE_REF", "main"),
    "target": os.environ.get("ARGUS_TARGET_REF", "feature"),
    "mode": "single",
    "autoVerify": False,
    "confirmCost": True,
    "intent": "新增日志采样能力，降低高流量落盘压力",
}
req = urllib.request.Request(
    base + "/api/findings/generate",
    data=json.dumps(payload).encode("utf-8"),
    method="POST",
    headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"},
)
with urllib.request.urlopen(req) as resp:
    print(resp.status)
    print(json.dumps(json.loads(resp.read()), ensure_ascii=False, indent=2))
```

**常见错误**：

| HTTP | 响应示例 | 场景 |
|---|---|---|
| 400 | `{"error":"未配置任何可用模型或本地 agent（右上角「设置」）"}` | 没有可用的审查模型/Agent |
| 400 | `{"error":"本地 agent 未开启或不可用（设置 → 本地 Agent 开启「用本地 code agent 解读」）"}` | `mode:"agent"` 但没有可用 Agent |
| 403 | `{"error":"权限不足：该操作至少需要「评审员」角色（当前：开发者）","needLogin":false}` | `developer` 调用检查接口 |

---

## 4. 触发「代码走读旅程」— `POST /api/journey/generate`

**权限**：`developer`。

**请求体字段**：

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `repo` | string | 本地模式必填 | 本地 git 工作树绝对路径 |
| `base` | string | 本地模式必填 | 对比基线（分支或 ref） |
| `target` | string | 本地模式必填 | 待评审分支/ref |
| `key` | string | 否 | 16 位十六进制；必须与服务端计算值一致 |
| `mr` | object | 否 | MR 模式；`{ "instanceId":"gli_xxxxxxxx", "projectId":"12345", "iid":88 }` |
| `paths` | string[] | 否 | 只处理这些文件 |
| `hunkIds` | string[] | 否 | 只处理这些改动 |
| `stage` | string | 否 | 重试范围：`missing` / `file-order` / `module` / `batch` / `node-text` / `full` / `text-only`；省略为完整生成 |
| `force` | boolean | 否 | 强制重新生成 |
| `overwriteManual` | boolean | 否 | 存在人工顺序时，完整重排是否确认覆盖（未传时返回 `needOverwriteConfirm`） |
| `confirmCost` | boolean | 否 | 已确认高成本 |
| `replaceActive` | boolean | 否 | 已有同类任务在跑时先取消旧任务 |
| `intent` | string | 否 | 本次改动背景（最多截取前 2000 字进入任务 payload） |
| `skipDirs` | string[] | 否 | 跳过目录 |
| `skipNonCode` | boolean | 否 | 跳过非代码文档 |
| `kbBranchPlan` | object | 否 | 知识库来源分支映射 |

**成功响应**：

```json
{
  "jobId": "dcf3d7955f43",
  "key": "f5da5a57d6ff0e7a"
}
```

MR 模式成功时额外带 `"mr": true`：

```json
{ "jobId": "dcf3d7955f43", "key": "f5da5a57d6ff0e7a", "mr": true }
```

**其他响应分支**：

```jsonc
// 高成本未确认（未入队）
{
  "needConfirm": true,
  "estimate": {
    "files": [{ "path": "src/large.js", "hunks": 2000, "inputTokens": 122000 }],
    "fileCount": 1,
    "totalHunks": 2000,
    "totalIn": 122000,
    "totalOut": 400000,
    "estCost": 3.44,
    "truncated": false,
    "confirmNeeded": true,
    "priceNote": "走读旅程：骨架约 2000 输入（改动 2000 处超过 60 处，排顺序会拆成「先排文件 + 分批排批内」多次调用，输入略高于此估值） + 每处改动约 60 输入、200 输出；按约 ¥2/百万输入、¥8/百万输出 token 粗估（量级参考，实际以服务商账单为准）"
  }
}

// 存在人工顺序，完整重排需要确认
{ "needOverwriteConfirm": true }

// 同类任务正在跑
{ "activeJob": { "id": "4a630f55c288", "type": "journey", "label": "走读旅程：1 步", "progress": ["任务内并行度 2 路（任务内 3/2 · 全局 3/2 → 生效 3/2）"] } }

// stage=missing 且旅程已完整 / 没有待补内容
{ "noTask": true, "message": "当前范围的走读旅程已完整，无需生成。" }

// 知识库分支缺失
{ "needKbBranch": [{ "id": "kb_abc123", "url": "https://git.example.com/team/docs.git", "subdir": "docs", "wanted": "feature", "branches": ["main"] }] }
```

**curl**：

```bash
curl -sS -X POST "$ARGUS_BASE_URL/api/journey/generate" \
  -H "Authorization: Bearer $ARGUS_TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{
    \"repo\": \"$ARGUS_REPO\",
    \"base\": \"$ARGUS_BASE_REF\",
    \"target\": \"$ARGUS_TARGET_REF\",
    \"confirmCost\": true
  }"
```

**Go**：

```go
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
)

func main() {
	base := os.Getenv("ARGUS_BASE_URL")
	if base == "" {
		base = "http://127.0.0.1:8799"
	}
	token := os.Getenv("ARGUS_TOKEN")
	repo := os.Getenv("ARGUS_REPO")
	if repo == "" {
		repo = "/srv/repos/demo"
	}
	baseRef := os.Getenv("ARGUS_BASE_REF")
	if baseRef == "" {
		baseRef = "main"
	}
	targetRef := os.Getenv("ARGUS_TARGET_REF")
	if targetRef == "" {
		targetRef = "feature"
	}
	body, _ := json.Marshal(map[string]interface{}{
		"repo":        repo,
		"base":        baseRef,
		"target":      targetRef,
		"confirmCost": true,
	})
	req, err := http.NewRequest(http.MethodPost, base+"/api/journey/generate", bytes.NewReader(body))
	if err != nil {
		panic(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		panic(err)
	}
	defer res.Body.Close()
	out, _ := io.ReadAll(res.Body)
	fmt.Printf("HTTP %d\n%s\n", res.StatusCode, out)
}
```

**Python**：

```python
import json
import os
import urllib.request

base = os.environ.get("ARGUS_BASE_URL", "http://127.0.0.1:8799")
token = os.environ["ARGUS_TOKEN"]
payload = {
    "repo": os.environ.get("ARGUS_REPO", "/srv/repos/demo"),
    "base": os.environ.get("ARGUS_BASE_REF", "main"),
    "target": os.environ.get("ARGUS_TARGET_REF", "feature"),
    "confirmCost": True,
}
req = urllib.request.Request(
    base + "/api/journey/generate",
    data=json.dumps(payload).encode("utf-8"),
    method="POST",
    headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"},
)
with urllib.request.urlopen(req) as resp:
    print(resp.status)
    print(json.dumps(json.loads(resp.read()), ensure_ascii=False, indent=2))
```

**常见错误**：

| HTTP | 响应示例 | 场景 |
|---|---|---|
| 400 | `{"error":"未知的重试范围：bogus。可选：missing / file-order / module / batch / node-text / full / text-only"}` | `stage` 非法 |
| 400 | `{"error":"仓库无效"}` | `repo` 无效 |
| 400 | `{"error":"key 与本次比对的仓库/分支不匹配"}` | key 与仓库/分支不一致 |

---

## 5. 成本预评估 — `POST /api/external/estimate`

**权限**：`developer`。

**请求体字段**：

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `repo` | string | 是 | 本地 git 工作树绝对路径 |
| `base` | string | 是 | 对比基线（分支或 ref） |
| `target` | string | 是 | 待评审分支/ref |
| `kind` | string | 否 | `explain` 或 `findings`（缺省按 `findings` 估算） |
| `paths` | string[] | 否 | 只估算这些文件 |
| `hunkIds` | string[] | 否 | 只估算这些改动 |
| `useKb` | boolean | 否 | 是否把知识库检索计入估算 |
| `mode` | string | 否 | `agent` / `parallel` 等估算模式；不传为默认单模型 |
| `tools` | object | 否 | `{"explain":["main-model"]}` 或 `{"check":["main-model"]}`；与 `preset` 互斥 |
| `preset` | string | 否 | 评审组合名称或 ID；与 `tools`/`viaAgent`/`mode`/`arbitrator`/`arbitratorTool`/`sessionReuse` 互斥 |
| `skipDirs` | string[] | 否 | 跳过目录 |
| `skipNonCode` | boolean | 否 | 跳过非代码文档 |

**响应字段**（直接返回估算对象，不包 `estimate`）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `files` | array | 每个文件的估算：`path` / `hunks` / `inputTokens` |
| `fileCount` | number | 文件数 |
| `totalHunks` | number | 改动处数 |
| `totalIn` | number | 预计输入 token |
| `totalOut` | number | 预计输出 token |
| `estCost` | number | 估算费用（元，量级参考） |
| `truncated` | boolean | 是否因超大改动被截断 |
| `confirmNeeded` | boolean | 是否超过高成本确认阈值 |
| `priceNote` | string | 计价口径说明 |
| `skipNote` | string | 有文件被跳过时可选出现 |
| `modelCount` / `agentCount` / `generatorCount` | number | 对应模式下的工具数量（可选） |
| `estCalls` / `estMinutes` | object | 选工具/组合时可选返回的调用量与耗时区间 |
| `warnings` | string[] | 兼容提示字段；当前版本不再截断组合工具，通常不出现 |
| `preset` | object | 使用组合时可选返回组合元信息 `{id,name,scope}` |

**响应示例**：

```json
{
  "files": [
    {
      "path": "src/a.js",
      "hunks": 1,
      "inputTokens": 35
    }
  ],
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

**curl**：

```bash
curl -sS -X POST "$ARGUS_BASE_URL/api/external/estimate" \
  -H "Authorization: Bearer $ARGUS_TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{
    \"repo\": \"$ARGUS_REPO\",
    \"base\": \"$ARGUS_BASE_REF\",
    \"target\": \"$ARGUS_TARGET_REF\",
    \"kind\": \"explain\"
  }"
```

**Go**：

```go
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
)

func main() {
	base := os.Getenv("ARGUS_BASE_URL")
	if base == "" {
		base = "http://127.0.0.1:8799"
	}
	token := os.Getenv("ARGUS_TOKEN")
	repo := os.Getenv("ARGUS_REPO")
	if repo == "" {
		repo = "/srv/repos/demo"
	}
	baseRef := os.Getenv("ARGUS_BASE_REF")
	if baseRef == "" {
		baseRef = "main"
	}
	targetRef := os.Getenv("ARGUS_TARGET_REF")
	if targetRef == "" {
		targetRef = "feature"
	}
	body, _ := json.Marshal(map[string]interface{}{
		"repo":   repo,
		"base":   baseRef,
		"target": targetRef,
		"kind":   "explain",
	})
	req, err := http.NewRequest(http.MethodPost, base+"/api/external/estimate", bytes.NewReader(body))
	if err != nil {
		panic(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		panic(err)
	}
	defer res.Body.Close()
	out, _ := io.ReadAll(res.Body)
	fmt.Printf("HTTP %d\n%s\n", res.StatusCode, out)
}
```

**Python**：

```python
import json
import os
import urllib.request

base = os.environ.get("ARGUS_BASE_URL", "http://127.0.0.1:8799")
token = os.environ["ARGUS_TOKEN"]
payload = {
    "repo": os.environ.get("ARGUS_REPO", "/srv/repos/demo"),
    "base": os.environ.get("ARGUS_BASE_REF", "main"),
    "target": os.environ.get("ARGUS_TARGET_REF", "feature"),
    "kind": "explain",
}
req = urllib.request.Request(
    base + "/api/external/estimate",
    data=json.dumps(payload).encode("utf-8"),
    method="POST",
    headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"},
)
with urllib.request.urlopen(req) as resp:
    print(resp.status)
    print(json.dumps(json.loads(resp.read()), ensure_ascii=False, indent=2))
```

**常见错误**：

| HTTP | 响应示例 | 场景 |
|---|---|---|
| 400 | `{"error":"缺少 repo / base / target"}` | 缺少必填字段 |
| 400 | `{"error":"仓库无效"}` | `repo` 无效 |
| 400 | `{"error":"分支不存在或 ref 不合法：main"}` | 分支不存在或非法 |
| 403 | 权限不足 | 调用方低于 `developer` |

---

## 6. 查询任务状态 — `GET /api/external/status`

**权限**：`viewer`。

**Query 参数**：

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `key` | string | 与 repo/base/target 二选一 | 16 位十六进制产物 key；传了非 16 位 hex 会返回 400 `key 不合法` |
| `repo` | string | 与 key 二选一 | 本地仓库绝对路径 |
| `base` | string | 与 repo 配套 | 对比基线（分支或 ref） |
| `target` | string | 与 repo 配套 | 待评审分支/ref |

传入 `key` 时优先按 key 查；未传 key 时由 `repo + base + target` 计算 key。没有任何任务时返回 `jobs: []` 与 `latest: null`（200，不报错）。

**响应字段**：

| 字段 | 类型 | 说明 |
|---|---|---|
| `key` | string | 产物 key；未提供可定位参数时为空串 |
| `jobs` | array | 该 key 的任务列表（最新在前）；每项含 `id` / `type` / `label` / `status` / `createdAt` / `progress`，部分失败时带 `partial` / `failedPaths` / `failureSummary` |
| `latest` | object \| null | 最近一条任务的摘要：`id` / `status` / `done` / `error` / `canceled` / `progress` / `partial` / `failedPaths` / `failureSummary` |

`latest.status` 常见取值：`pending` / `running` / `done` / `failed` / `canceled`；`done` 为 `true` 表示处于 `done`、`failed` 或 `canceled` 之一。`canceled` 表示是否请求过停止；`partial` / `failedPaths` / `failureSummary` 用于部分失败说明。

**响应示例**：

```json
{
  "key": "f5da5a57d6ff0e7a",
  "jobs": [
    {
      "id": "4a630f55c288",
      "type": "generate",
      "label": "AI 说明：1 个文件",
      "status": "done",
      "createdAt": "2026-12-28T04:07:37.174Z",
      "progress": [
        "任务内并行度 2 路（任务内 3/2 · 全局 3/2 → 生效 3/2）",
        "(1/1) 解读 src/a.js …",
        "完成：共 1 处说明；已保存，可在评审页复用"
      ]
    }
  ],
  "latest": {
    "id": "4a630f55c288",
    "status": "done",
    "done": true,
    "error": null,
    "canceled": false,
    "progress": [
      "任务内并行度 2 路（任务内 3/2 · 全局 3/2 → 生效 3/2）",
      "(1/1) 解读 src/a.js …",
      "完成：共 1 处说明；已保存，可在评审页复用"
    ],
    "partial": null,
    "failedPaths": null,
    "failureSummary": null
  }
}
```

**curl**：

```bash
curl -sS -G "$ARGUS_BASE_URL/api/external/status" \
  -H "Authorization: Bearer $ARGUS_TOKEN" \
  --data-urlencode "key=$ARGUS_KEY"
```

不传 `key`，用仓库与分支定位：

```bash
curl -sS -G "$ARGUS_BASE_URL/api/external/status" \
  -H "Authorization: Bearer $ARGUS_TOKEN" \
  --data-urlencode "repo=$ARGUS_REPO" \
  --data-urlencode "base=$ARGUS_BASE_REF" \
  --data-urlencode "target=$ARGUS_TARGET_REF"
```

**Go**：

```go
package main

import (
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
)

func main() {
	base := os.Getenv("ARGUS_BASE_URL")
	if base == "" {
		base = "http://127.0.0.1:8799"
	}
	token := os.Getenv("ARGUS_TOKEN")
	key := os.Getenv("ARGUS_KEY")
	if key == "" {
		key = "0123456789abcdef"
	}
	q := url.Values{}
	q.Set("key", key)
	req, err := http.NewRequest(http.MethodGet, base+"/api/external/status?"+q.Encode(), nil)
	if err != nil {
		panic(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		panic(err)
	}
	defer res.Body.Close()
	out, _ := io.ReadAll(res.Body)
	fmt.Printf("HTTP %d\n%s\n", res.StatusCode, out)
}
```

**Python**：

```python
import json
import os
import urllib.parse
import urllib.request

base = os.environ.get("ARGUS_BASE_URL", "http://127.0.0.1:8799")
token = os.environ["ARGUS_TOKEN"]
key = os.environ.get("ARGUS_KEY", "0123456789abcdef")
url = base + "/api/external/status?" + urllib.parse.urlencode({"key": key})
req = urllib.request.Request(url, headers={"Authorization": "Bearer " + token})
with urllib.request.urlopen(req) as resp:
    print(resp.status)
    print(json.dumps(json.loads(resp.read()), ensure_ascii=False, indent=2))
```

**常见错误**：

| HTTP | 响应示例 | 场景 |
|---|---|---|
| 400 | `{"error":"key 不合法"}` | `key` 不是 16 位十六进制 |
| 401 | `{"error":"未登录","needLogin":true}` | 未登录 |
| 403 | 权限不足 | 角色低于 `viewer` |

---

## 7. 查询检查结果 — `GET /api/external/findings`

**权限**：`viewer`。

**Query 参数**：

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `key` | string | 与 repo/base/target 二选一 | 16 位十六进制产物 key |
| `repo` | string | 与 key 二选一 | 本地仓库绝对路径 |
| `base` | string | 与 repo 配套 | 对比基线（分支或 ref） |
| `target` | string | 与 repo 配套 | 待评审分支/ref |
| `severity` | string | 否 | 只返回该严重度及以上：`blocker` > `major` > `minor` > `info` |
| `status` | string | 否 | 只返回指定处置状态：`draft` / `adopted` / `dismissed` |
| `limit` | number | 否 | 返回发现条数上限，默认 `100`，范围 `[1, 500]` |

**响应字段**：

| 字段 | 类型 | 说明 |
|---|---|---|
| `key` | string | 产物 key |
| `generatedAt` | string \| null | 产物生成时间 |
| `summary` | object | `total` / `bySeverity`（`blocker`/`major`/`minor`/`info`）/ `open` / `adopted` / `dismissed`；自动过滤掉的发现不计入 |
| `blockers` | array | 阻塞问题便捷列表：从本次过滤后的 `findings` 中筛出 `severity === "blocker"` 的条目 |
| `findings` | array | 发现列表；每条在原始发现字段基础上带 `file`，`severity` 为复核后的有效严重度 |

**无产物时**返回 200 与空结果：

```json
{
  "key": "0123456789abcdef",
  "generatedAt": null,
  "summary": {
    "total": 0,
    "bySeverity": { "blocker": 0, "major": 0, "minor": 0, "info": 0 },
    "open": 0,
    "adopted": 0,
    "dismissed": 0
  },
  "blockers": [],
  "findings": []
}
```

**有发现时响应示例**：

```json
{
  "key": "825e04a7bc42a502",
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

**curl**：

```bash
curl -sS -G "$ARGUS_BASE_URL/api/external/findings" \
  -H "Authorization: Bearer $ARGUS_TOKEN" \
  --data-urlencode "key=$ARGUS_KEY" \
  --data-urlencode "severity=major" \
  --data-urlencode "limit=100"
```

**Go**：

```go
package main

import (
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
)

func main() {
	base := os.Getenv("ARGUS_BASE_URL")
	if base == "" {
		base = "http://127.0.0.1:8799"
	}
	token := os.Getenv("ARGUS_TOKEN")
	key := os.Getenv("ARGUS_KEY")
	if key == "" {
		key = "0123456789abcdef"
	}
	q := url.Values{}
	q.Set("key", key)
	q.Set("severity", "major")
	q.Set("limit", "100")
	req, err := http.NewRequest(http.MethodGet, base+"/api/external/findings?"+q.Encode(), nil)
	if err != nil {
		panic(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		panic(err)
	}
	defer res.Body.Close()
	out, _ := io.ReadAll(res.Body)
	fmt.Printf("HTTP %d\n%s\n", res.StatusCode, out)
}
```

**Python**：

```python
import json
import os
import urllib.parse
import urllib.request

base = os.environ.get("ARGUS_BASE_URL", "http://127.0.0.1:8799")
token = os.environ["ARGUS_TOKEN"]
key = os.environ.get("ARGUS_KEY", "0123456789abcdef")
query = urllib.parse.urlencode({"key": key, "severity": "major", "limit": "100"})
req = urllib.request.Request(base + "/api/external/findings?" + query,
                             headers={"Authorization": "Bearer " + token})
with urllib.request.urlopen(req) as resp:
    print(resp.status)
    print(json.dumps(json.loads(resp.read()), ensure_ascii=False, indent=2))
```

**说明**：`severity` 过滤按复核后的有效严重度计算；被自动复核标记为 `suppressed` 的发现不会出现在 `summary` 与 `findings` 中。`blockers` 是基于本次过滤并截取 `limit` 之后的 `findings` 再筛出 `blocker` 的便捷字段。

**常见错误**：

| HTTP | 响应示例 | 场景 |
|---|---|---|
| 400 | `{"error":"key 不合法"}` | `key` 不是 16 位十六进制 |
| 401 | `{"error":"未登录","needLogin":true}` | 未登录 |

---

## 8. 查询历史与配置快照 — `GET /api/external/history`

**权限**：`viewer`。

**Query 参数**：`key`，或 `repo` + `base` + `target`（规则同前）。

**响应字段**：

| 字段 | 类型 | 说明 |
|---|---|---|
| `key` | string | 产物 key |
| `latest` | object \| null | 最新产物摘要：`repo` / `base` / `target` / `generatedAt` / `updatedAt` / `summary` / `runConfig` / `mr`；无产物时为 `null` |
| `latest.summary` | object | `total` / `bySeverity` / `open` |
| `latest.runConfig` | object \| null | 最近一次运行的配置快照：时间、来源、工具（只含 `id`/`label`/`kind`，不含密钥）、`mode`、`useKb`、`skipDirs`、`skipNonCode`、`intent` 元信息（`has`/`bytes`/`file`）、`autoVerify`、`viaAgent`、组合信息等 |
| `latest.mr` | object \| null | MR 场景的 `title` / `author` / `webUrl`；本地产物为 `null` |
| `runs` | array | 运行历史，每项 `{ jobId, at, kind, runConfig }`，最多保留 20 条 |
| `versions` | array | 产物历史版本列表，每项 `{ version, at, jobId, kind }` |

**响应示例**：

```json
{
  "key": "825e04a7bc42a502",
  "latest": {
    "repo": "/srv/repos/demo",
    "base": "main",
    "target": "feature",
    "generatedAt": "2026-12-28T04:00:00.000Z",
    "updatedAt": "2026-12-28T04:08:18.023Z",
    "summary": {
      "total": 2,
      "bySeverity": { "blocker": 1, "major": 1, "minor": 0, "info": 0 },
      "open": 1
    },
    "runConfig": {
      "at": "2026-12-28T04:00:00.000Z",
      "kind": "findings",
      "by": "reviewer1",
      "via": "api",
      "repo": "/srv/repos/demo",
      "base": "main",
      "target": "feature",
      "mode": "single",
      "useKb": false,
      "skipDirs": [],
      "skipNonCode": false,
      "autoVerify": false,
      "viaAgent": false,
      "tools": {
        "check": [
          { "id": "main-model", "label": "doc-model", "kind": "model" }
        ]
      },
      "intent": { "has": false, "bytes": 0, "file": "" }
    },
    "mr": null
  },
  "runs": [
    {
      "jobId": "230068987b83",
      "at": "2026-12-28T04:00:00.000Z",
      "kind": "findings",
      "runConfig": {
        "at": "2026-12-28T04:00:00.000Z",
        "kind": "findings",
        "by": "reviewer1",
        "via": "api",
        "repo": "/srv/repos/demo",
        "base": "main",
        "target": "feature",
        "mode": "single",
        "tools": {
          "check": [
            { "id": "main-model", "label": "doc-model", "kind": "model" }
          ]
        }
      }
    }
  ],
  "versions": [
    {
      "version": "20261228T040000",
      "at": "2026-12-28T04:08:18.023Z",
      "jobId": null,
      "kind": "findings"
    }
  ]
}
```

**curl**：

```bash
curl -sS -G "$ARGUS_BASE_URL/api/external/history" \
  -H "Authorization: Bearer $ARGUS_TOKEN" \
  --data-urlencode "key=$ARGUS_KEY"
```

**Go**：

```go
package main

import (
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
)

func main() {
	base := os.Getenv("ARGUS_BASE_URL")
	if base == "" {
		base = "http://127.0.0.1:8799"
	}
	token := os.Getenv("ARGUS_TOKEN")
	key := os.Getenv("ARGUS_KEY")
	if key == "" {
		key = "0123456789abcdef"
	}
	q := url.Values{}
	q.Set("key", key)
	req, err := http.NewRequest(http.MethodGet, base+"/api/external/history?"+q.Encode(), nil)
	if err != nil {
		panic(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		panic(err)
	}
	defer res.Body.Close()
	out, _ := io.ReadAll(res.Body)
	fmt.Printf("HTTP %d\n%s\n", res.StatusCode, out)
}
```

**Python**：

```python
import json
import os
import urllib.parse
import urllib.request

base = os.environ.get("ARGUS_BASE_URL", "http://127.0.0.1:8799")
token = os.environ["ARGUS_TOKEN"]
key = os.environ.get("ARGUS_KEY", "0123456789abcdef")
query = urllib.parse.urlencode({"key": key})
req = urllib.request.Request(base + "/api/external/history?" + query,
                             headers={"Authorization": "Bearer " + token})
with urllib.request.urlopen(req) as resp:
    print(resp.status)
    print(json.dumps(json.loads(resp.read()), ensure_ascii=False, indent=2))
```

**常见错误**：

| HTTP | 响应示例 | 场景 |
|---|---|---|
| 400 | `{"error":"key 不合法"}` | `key` 不是 16 位十六进制 |
| 401 | `{"error":"未登录","needLogin":true}` | 未登录 |

---

## 9. 读取历史版本产物 — `GET /api/external/review-version`

**权限**：`viewer`。

**Query 参数**：

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `key` | string | 是 | 16 位十六进制产物 key |
| `version` | string | 是 | 版本文本（来自 `history` 返回的 `versions[].version`，只允许字母、数字、下划线、短横线） |

**响应**：返回该版本的完整产物 JSON（字段结构与评审产物 store 相同：`repo` / `base` / `target` / `hunks` / `contexts` / `threads` / `comments` / `md` / `findings` / `meta` 等）。如果当前账号对评级证据无权限，返回内容会按只读权限裁剪评级相关字段。

**响应示例（示例展示 1 处改动与 1 条发现；实际返回包含该版本的全部改动与发现）**：

```json
{
  "repo": "/srv/repos/demo",
  "base": "main",
  "target": "feature",
  "hunks": {
    "a1b2c3d4": {
      "file": "src/a.js",
      "body": "说明",
      "via": "model",
      "versions": [
        { "v": 1, "at": "2026-12-28T04:08:18.027Z", "via": "legacy", "author": "", "body": "说明" }
      ],
      "bodyV": 1
    }
  },
  "contexts": {
    "a1b2c3d4": {
      "file": "src/a.js",
      "header": "@@ -1,1 +1,1 @@",
      "diffText": "-const a = 1;\n+const a = 2;",
      "lines": ["-const a = 1;", "+const a = 2;"]
    }
  },
  "threads": {},
  "comments": {},
  "md": "# 说明",
  "findings": {
    "a1b2c3d4": [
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
        "versions": [
          {
            "v": 1,
            "at": "2026-12-28T04:08:18.027Z",
            "via": "model",
            "author": "",
            "title": "空指针风险",
            "description": "示例描述",
            "evidence": "src/a.js:1 示例依据",
            "suggestion": "示例建议",
            "severity": "blocker",
            "category": "bug",
            "confidence": "high"
          }
        ],
        "fv": 1
      }
    ]
  },
  "meta": {
    "generatedAt": "2026-12-28T04:00:00.000Z",
    "model": "doc-model",
    "runConfig": {
      "at": "2026-12-28T04:00:00.000Z",
      "kind": "findings",
      "by": "reviewer1",
      "via": "api",
      "repo": "/srv/repos/demo",
      "base": "main",
      "target": "feature",
      "mode": "single",
      "tools": {
        "check": [
          { "id": "main-model", "label": "doc-model", "kind": "model" }
        ]
      }
    }
  }
}
```

**curl**：

```bash
curl -sS -G "$ARGUS_BASE_URL/api/external/review-version" \
  -H "Authorization: Bearer $ARGUS_TOKEN" \
  --data-urlencode "key=$ARGUS_KEY" \
  --data-urlencode "version=$ARGUS_VERSION"
```

**Go**：

```go
package main

import (
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
)

func main() {
	base := os.Getenv("ARGUS_BASE_URL")
	if base == "" {
		base = "http://127.0.0.1:8799"
	}
	token := os.Getenv("ARGUS_TOKEN")
	key := os.Getenv("ARGUS_KEY")
	if key == "" {
		key = "0123456789abcdef"
	}
	version := os.Getenv("ARGUS_VERSION")
	if version == "" {
		version = "20261228T040000"
	}
	q := url.Values{}
	q.Set("key", key)
	q.Set("version", version)
	req, err := http.NewRequest(http.MethodGet, base+"/api/external/review-version?"+q.Encode(), nil)
	if err != nil {
		panic(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		panic(err)
	}
	defer res.Body.Close()
	out, _ := io.ReadAll(res.Body)
	fmt.Printf("HTTP %d\n%s\n", res.StatusCode, out)
}
```

**Python**：

```python
import json
import os
import urllib.parse
import urllib.request

base = os.environ.get("ARGUS_BASE_URL", "http://127.0.0.1:8799")
token = os.environ["ARGUS_TOKEN"]
key = os.environ.get("ARGUS_KEY", "0123456789abcdef")
version = os.environ.get("ARGUS_VERSION", "20261228T040000")
query = urllib.parse.urlencode({"key": key, "version": version})
req = urllib.request.Request(base + "/api/external/review-version?" + query,
                             headers={"Authorization": "Bearer " + token})
with urllib.request.urlopen(req) as resp:
    print(resp.status)
    print(json.dumps(json.loads(resp.read()), ensure_ascii=False, indent=2))
```

**常见错误**：

| HTTP | 响应示例 | 场景 |
|---|---|---|
| 400 | `{"error":"key 不合法"}` | key 格式不对 |
| 400 | `{"error":"version 不合法"}` | version 含非法字符或为空 |
| 404 | `{"error":"该版本不存在"}` | 该 key 没有这个历史版本 |
| 404 | `{"error":"当前存储不支持产物多版本"}` | 当前产物存储实现不支持多版本 |

---

## 10. 列出评审组合 — `GET /api/presets`

**权限**：`viewer`。返回当前账号可见的组合：团队组合 + 自己的个人组合。

**响应字段**：

| 字段 | 类型 | 说明 |
|---|---|---|
| `presets` | array | 组合 DTO 列表 |
| `presets[].id` | string | 组合 ID（`ps_xxxxxxxx`） |
| `presets[].name` | string | 组合名称 |
| `presets[].scope` | string | `team` 或 `personal` |
| `presets[].owner` | string | 创建者用户名 |
| `presets[].models` / `agents` | string[] | 引用的模型 / Agent 工具 ID |
| `presets[].viaAgent` / `arbitrator` / `sessionReuse` | boolean | 组合属性 |
| `presets[].arbitratorTool` | string | 仲裁工具 ID（空串表示未指定） |
| `presets[].mode` | string | 由组合推导的模式：`single` / `parallel` / `agent` |
| `presets[].canEdit` | boolean | 当前账号是否可编辑 |
| `presets[].issues` | array | 引用失效的工具列表（为空表示可用） |
| `presets[].createdAt` / `updatedAt` | string \| null | 创建/更新时间 |

**响应示例**：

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

**curl**：

```bash
curl -sS "$ARGUS_BASE_URL/api/presets" \
  -H "Authorization: Bearer $ARGUS_TOKEN"
```

**Go**：

```go
package main

import (
	"fmt"
	"io"
	"net/http"
	"os"
)

func main() {
	base := os.Getenv("ARGUS_BASE_URL")
	if base == "" {
		base = "http://127.0.0.1:8799"
	}
	token := os.Getenv("ARGUS_TOKEN")
	req, err := http.NewRequest(http.MethodGet, base+"/api/presets", nil)
	if err != nil {
		panic(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		panic(err)
	}
	defer res.Body.Close()
	out, _ := io.ReadAll(res.Body)
	fmt.Printf("HTTP %d\n%s\n", res.StatusCode, out)
}
```

**Python**：

```python
import json
import os
import urllib.request

base = os.environ.get("ARGUS_BASE_URL", "http://127.0.0.1:8799")
token = os.environ["ARGUS_TOKEN"]
req = urllib.request.Request(base + "/api/presets",
                             headers={"Authorization": "Bearer " + token})
with urllib.request.urlopen(req) as resp:
    print(resp.status)
    print(json.dumps(json.loads(resp.read()), ensure_ascii=False, indent=2))
```

**常见错误**：

| HTTP | 响应示例 | 场景 |
|---|---|---|
| 401 | `{"error":"未登录","needLogin":true}` | 未登录 |
| 500 | `{"error":"评审组合功能未启用（服务端未装配 presets）"}` | 内嵌形态未装配组合存储 |

---

## 附录 A：兼容别名 `GET /api/report/versions`

为兼容旧文档保留的只读入口：

- `GET /api/report/versions?key=<16 位 key>`：等价于 `GET /api/external/history?key=<16 位 key>`。
- `GET /api/report/versions?key=<16 位 key>&version=<版本文本>`：等价于 `GET /api/external/review-version?key=<16 位 key>&version=<版本文本>`。

```bash
curl -sS -G "$ARGUS_BASE_URL/api/report/versions" \
  -H "Authorization: Bearer $ARGUS_TOKEN" \
  --data-urlencode "key=$ARGUS_KEY"
```

## 附录 B：错误码总表

| HTTP | `code` / `reason` | 典型响应 / 场景 |
|---|---|---|
| 400 | `PRESET_CONFLICT` | `{"error":"组合已包含评审者与方式，请不要同时传 tools","reason":"PRESET_CONFLICT","field":"preset"}`：`preset` 与 `tools`/`viaAgent`/`mode`/`arbitrator`/`arbitratorTool`/`sessionReuse` 同传 |
| 400 | `PRESET_STALE` | `{"error":"组合「团队标准审查」引用的工具已失效：main-model（可能已在「设置 → 其它工具」里删除或停用）。请打开「评审组合」修复该组合后再生成（不会自动跳过，避免评审质量悄悄下降）。","reason":"PRESET_STALE","field":"preset","missing":[{"kind":"model","id":"main-model","label":"main-model"}],"preset":{"id":"ps_1a2b3c4d","name":"团队标准审查","scope":"team"}}` |
| 400 | — | 参数缺失/仓库无效/ref 非法/key 不匹配/无代码差异/`intentFile` 越界/`idem` 过长/`mr` 缺字段/无可用模型 |
| 401 | `needLogin` | `{"error":"未登录","needLogin":true}` |
| 403 | — | `{"error":"权限不足：该操作至少需要「开发者」角色（当前：只读访客）","needLogin":false}`（角色不足；按所需角色与当前角色替换文案） |
| 404 | — | 接口不存在、产物不存在、版本不存在 |
| 409 | — | MR 拉源码遇到同名非空目录；`replaceActive` 旧任务未退出 |
| 413 | — | 请求体过大 |
| 500 | — | 服务器内部错误（`{"error":"服务器内部错误"}`，不回显堆栈） |
| 502 | — | GitLab 不可用 / MR 拉源码失败 / 知识库预检或同步异常 |

---

> 本文档的字段与示例按当前实现整理；修改接口后请同步更新本文档，并重新执行所有 curl / Go / Python 示例以及 MCP 工具调用，确保文档与实现一致。
