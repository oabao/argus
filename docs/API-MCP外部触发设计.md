# 智鉴 Argus — API / MCP 外部触发设计

> 版本基线：v2.15.53（`app/VERSION`）
> 适用模块：`app/src/http/api.js`、`app/src/queue/inqueue.js`、`app/src/core/auth.js`、`app/src/storage/*`、`app/server.js`
> 本文档仅输出设计，不写实现代码。所有结论均建立在现有代码事实之上（行号以当前 `api.js` 为准）。

---

## 1. 需求梳理与边界

### 1.1 目标

在不改动人点 UI 的前提下，让外部系统（CI / 脚本 / AI Agent / IDE）通过 **REST** 或 **MCP** 两个入口，复用现有评审引擎：

1. 触发「生成 AI 说明」（等价于 UI 的 `/api/generate`）
2. 触发「运行 AI 检查」（等价于 UI 的 `/api/findings/generate`）
3. 查询任务状态 / 检查结果（如"阻塞性问题有哪些"）/ 历史记录 + 当时配置快照

两个入口共享**同一套核心逻辑**（触发服务层），不允许两处各自复制一遍校验 + 估算 + 入队。

### 1.2 边界：API/MCP 触发 vs 现有 UI 触发

| 维度 | UI 触发（现状，不动） | API/MCP 外部触发（新增） |
|------|----------------------|--------------------------|
| 入口 | `POST /api/generate`、`POST /api/findings/generate`、`/api/journey/generate`、`/api/critic/run` | 复用同一批触发接口 + 新增查询接口；MCP 工具映射到同一服务函数 |
| 参数 | body JSON，字段已定型（见 §3） | **全部透传**，新增 `intentFile`、`idem`、`confirmCost` 策略 |
| 鉴权 | session cookie（`crv_token_<端口>`） | 复用现有账号登录，走 `Authorization: Bearer <token>`（`tokenOf` 已支持） |
| 仓库 | UI 支持 git 仓库 / GitLab MR（findings） | git 仓库 + GitLab MR（说明与检查都支持 `mr` 模式，见 §3.5）；不支持"本地目录"形态 |
| 知识库 | `useKb` + 页面选择 git 来源分支 | `useKb` + `kbBranchPlan` 透传（git 来源 / 文件来源均复用现有） |
| intent | 页面文本框（纯文本） | **文本 或 文件** 两种（新增 `intentFile`） |
| 成本确认 | 前端弹窗二次确认（`confirmCost`） | 无人在线点确认 → 策略定清楚（见 §10.3） |
| 幂等 | 无（webhook 有 `webhookClaim`） | 新增可选 `idem` 幂等键，复用 webhookClaim 模式 |

### 1.3 三个约束的契约澄清（需求明确要求，不是选项）

#### （a）代码仓库：**只能 git**

- `repo` 参数语义 = **本地 git 工作树的路径**（绝对路径，或相对进程 cwd 的相对路径）。
- 服务端用 `validateRepo(repo)` 校验（`core/git.js:58`，内部执行 `git rev-parse --is-inside-work-tree`），非 git 目录直接 400「仓库无效」。
- **不支持**：UI 里"浏览本地目录 / 工作目录建目录"这类形态（`/api/fs/browse`、`/api/fs/mkdir` 不在外部契约内）。
- **不支持**：把 `gitUrl` 直接塞进 `repo`。需要从 URL 拉取时，先走现有 `POST /api/repo/prepare`（`api.js:1332`，`queue.enqueue('clone', ...)`）克隆到站点 `codeDir`，再拿落盘路径触发评审。
- GitLab MR 场景：说明与检查的 `mr:{projectId,iid}` 触发都会**先把 MR 源码拉到本地 git 仓库**，再走与本地仓库完全一致的路径（§3.5），agent 深读（flowchart/journey/critic/viaAgent）全部可用。

#### （b）知识库：**git 来源 或 文件来源，两者都支持（复用现有，不新增实现）**

- `useKb: true` 时引擎走 `engine/kb.js`（文件来源，`/api/kb/add` 上传的文档）+ `engine/kbsource.js`（git 来源，`/api/kb/source/add`，按 `sourceId+branch` 对齐 `target` 分支）。
- 触发服务透传 `kbBranchPlan`（git 来源分支计划）给 `prepareKb({repo, target, body})`（`api.js:482`），与 UI 完全同口径：缺分支 → 回 `needKbBranch`；否则每次生成前强制 `applySync` 实拉。

#### （c）背景说明 intent：**文本 或 文件两种**

- 现状：`intentPreparer.prepare(raw, key)`（`engine/intent.js:28`）只吃字符串，≤2000 字原样注入，>2000 字先落盘再提炼。
- 新增 `intentFile`（服务器本地文件路径）：触发服务读取该文件内容作为 `raw`，再走 `prepare`。
  - **安全**：`intentFile` 必须通过 containment 校验，只允许落在站点 `dataDir` 或 `codeDir` 之内（复用 `artifactStore.contained` 同款断言），禁止读任意文件（如 `/etc/passwd`）。
  - `intent` 与 `intentFile` 二选一；同时给时以 `intentFile` 为准（读文件内容），并在响应/快照中留痕。

---

## 2. 总体架构

### 2.1 架构图

```mermaid
flowchart TB
    subgraph Ext["外部调用方"]
        CI["CI / 脚本 / Agent / IDE"]
    end

    subgraph HTTP["HTTP 入口（复用现有 server.js）"]
        AG["authGate<br/>PUBLIC_APIS + userOf + routePerm"]
        REST["REST 路由<br/>POST /api/generate · /api/findings/generate<br/>GET /api/external/*"]
        MCPHTTP["MCP over HTTP/SSE<br/>POST /mcp"]
    end

    subgraph CORE["触发服务层（新增，单一事实来源）"]
        TS["createTriggerService<br/>triggerExplain / triggerFindings<br/>jobStatus / findingsQuery / historyQuery / estimate"]
        IDEM["idemClaim / idemRelease<br/>（从 webhookClaim 泛化）"]
        SNAP["buildRunConfigSnapshot"]
    end

    subgraph EXIST["现有引擎（不改行为）"]
        VAL["校验：validateRepo / isSafeRef /<br/>repoWhitelisted / storeKey 绑定"]
        PREP["prepareKb / intentPreparer /<br/>diffFilesCached / filterFiles / estimateCached"]
        Q["queue.enqueue<br/>InProcessQueue / RedisQueue"]
        ENG["explainer / detector / journey / critic"]
        STORE["ArtifactStore<br/>reviews/<key>.json · meta.runConfig · meta.runs"]
    end

    CI -->|"Bearer token"| AG
    AG --> REST
    AG --> MCPHTTP
    REST --> TS
    MCPHTTP --> TS
    TS --> VAL --> PREP --> Q --> ENG --> STORE
    TS --> IDEM
    TS --> SNAP
    TS --> STORE
```

### 2.2 组件职责表

| 组件 | 文件 | 职责 | 改动 |
|------|------|------|------|
| 触发服务层 | `app/src/trigger/trigger.js`（新增） | 把 `/api/generate`、`/api/findings/generate` 里的「校验 + 估算 + 幂等 + 快照 + 入队」提炼成可复用函数；同时提供查询函数 | **新增** |
| REST 路由层 | `app/src/http/api.js` | 现有 4 条链路改为调用触发服务；新增 `/api/external/*` 查询路由；login 响应补 `token` | **修改** |
| 鉴权 | `app/src/core/auth.js` | 无逻辑改动（`tokenOf` 已支持 Bearer + cookie） | 不改 |
| MCP 服务 | `app/src/mcp/server.js` + `tools.js`（新增） | 零依赖 JSON-RPC 2.0 分发；tools 一一映射到触发服务；仅 HTTP/SSE 传输 | **新增** |
| 入口装配 | `app/server.js` | 构造触发服务并注入 `createApi` deps；挂载 `/mcp` HTTP 路由；加载 `config.mcp` | **修改** |
| 配置 | `app/config.yaml` | 新增 `mcp:` 段 | **修改** |
| 队列 / 存储 / 引擎 | 现有 | 完全复用，不修改 | 不改 |

### 2.3 关键设计决策

1. **触发服务层是唯一事实来源**：REST 与 MCP 都只做「参数解析 + 鉴权上下文 + 响应格式化」，核心逻辑只在 `trigger.js` 一份。现有 `/api/generate`、`/api/findings/generate` 的 handler 退化为薄壳（逐字平移，行为不变），避免"两处重复实现"。
2. **复用现有鉴权，不新造 Token 体系**：`tokenOf(req)`（`auth.js:326`）已同时认 `Authorization: Bearer` 与 cookie。外部调用方用 `/api/auth/login` 登录拿到 token，后续请求带 `Bearer` 即可。MCP over HTTP 复用同一 `authGate`。
3. **零依赖**：MCP 协议本质是 JSON-RPC 2.0，手写协议层即可，不引入 `@modelcontextprotocol/sdk`。

---

## 3. 核心设计：触发服务层

### 3.1 提炼范围（不破坏现有 4 条链路）

现有 `POST /api/generate`（`api.js:1637-1740`）与 `POST /api/findings/generate`（`api.js:1932-2052`）包含以下可复用步骤，全部平移到触发服务：

```
① intent 预处理            intentPreparer.prepare(intent/intentFile, key)
② 工具选择                toolSelectionOf / pickToolEntries（explain 与 check 两套）
③ repo 白名单             repoWhitelisted(repo, req) → 抽成 ctx.allowRepo(repo)
④ ref 安全校验            isSafeRef(repo, ref) ×2（防 git 选项注入）
⑤ key 绑定校验            storeKey(repo, base, target) 与入参 key 比对
⑥ prepareKb（git 来源）   prepareKb({repo, target, body})，缺分支回 needKbBranch
⑦ diff 解析缓存           diffFilesCached / decorateHunks(parseUnifiedDiff)（MR 分支）
⑧ 目录/非代码过滤         resolveSkip(body) + filterFiles(files, skip)
⑨ 成本估算               estimateCached / estimateFromFiles + 工具口径重算
⑩ 高成本二次确认         est.confirmNeeded && !confirmCost → needConfirm
⑪ activeJobOf 查重        busy 时 replaceActive 取消重跑，否则回 activeJob
⑫ 幂等占位（新增）        idemClaim(idem)
⑬ 配置快照落盘（新增）    buildRunConfigSnapshot → store.meta.runConfig / runs[]
⑭ 入队                   queue.enqueue('generate' | 'findings', payload, label)
```

`/api/journey/generate`（`api.js:1745`）与 `/api/critic/run`（`api.js:1856`）**本次不改动**（需求只要求说明 + 检查两个入口），但 `journey`/`autoCritic` 作为说明任务的收尾链式任务，已在步骤 ⑭ 的 payload 中透传（现状即如此）。

> `triggerExplain`/`triggerFindings` 的 MR 分支（`mr` 提供时）先拉源码到本地仓库，再走与本地 git 仓库完全一致的 ①~⑭ —— 详见 §3.5。

### 3.2 服务类图

```mermaid
classDiagram
    class TriggerService {
        +triggerExplain(input, ctx) TriggerResult
        +triggerFindings(input, ctx) TriggerResult
        +jobStatus(query, ctx) JobStatusResult
        +findingsQuery(query, ctx) FindingsResult
        +historyQuery(query, ctx) HistoryResult
        +estimate(input, ctx) EstimateResult
        -idemClaim(idem) IdemClaim
        -idemRelease(idem) void
        -buildSnapshot(payload) RunConfig
        -appendRun(store, run) void
    }

    class ExplainInput {
        +repo?: string
        +base: string
        +target: string
        +key?: string
        +force?: boolean
        +paths?: string[]
        +hunkIds?: string[]
        +useKb?: boolean
        +confirmCost?: boolean
        +viaAgent?: boolean
        +flowchart?: boolean
        +journey?: boolean
        +autoCritic?: boolean
        +intent?: string
        +intentFile?: string
        +tools?: explain: string[]
        +skipDirs?: string[]
        +skipNonCode?: boolean
        +kbBranchPlan?: object
        +mr?: projectId,iid
        +replaceActive?: boolean
        +idem?: string
    }

    class FindingsInput {
        +repo?: string
        +base: string
        +target: string
        +key?: string
        +paths?: string[]
        +useKb?: boolean
        +confirmCost?: boolean
        +mode?: single|parallel|agent
        +autoVerify?: boolean
        +intent?: string
        +intentFile?: string
        +tools?: check: string[]
        +skipDirs?: string[]
        +skipNonCode?: boolean
        +kbBranchPlan?: object
        +mr?: projectId,iid
        +replaceActive?: boolean
        +idem?: string
    }

    class TriggerResult {
        +ok: boolean
        +code?: 400|401|403|404|409|502
        +error?: string
        +jobId?: string
        +key?: string
        +reused?: boolean
        +deduplicated?: boolean
        +needConfirm?: boolean
        +estimate?: object
        +needKbBranch?: boolean
        +missing?: string[]
        +activeJob?: object
    }

    class AuthContext {
        +user: {id,username,displayName,role}
        +allowRepo(repo): boolean
    }

    class Idempotency {
        +claim(namespace, idem) Claim
        +release(idem) void
        +STALE_MS: 1800000
    }

    TriggerService ..> ExplainInput
    TriggerService ..> FindingsInput
    TriggerService ..> AuthContext
    TriggerService ..> TriggerResult
    TriggerService --> Idempotency
```

### 3.3 函数签名与参数 Schema

```js
// app/src/trigger/trigger.js
function createTriggerService(deps) {
  // deps = { artifacts, queue, llm, kb, agent, config, auth, site, gitlab, runlog }
  return {
    triggerExplain(input, ctx),   // ctx = { user, allowRepo }
    triggerFindings(input, ctx),
    jobStatus(query, ctx),
    findingsQuery(query, ctx),
    historyQuery(query, ctx),
    estimate(input, ctx),
  };
}
```

**`triggerExplain(input, ctx)` 入参 Schema**（与现有 `/api/generate` body 一一对应，新增字段加 `+` 标注）：

```jsonc
{
  "repo": "string?（本地 git 工作树路径；mr 模式可省略，由服务端拉源码后填充）",
  "base": "string（必填；git 模式=本地 ref，mr 模式=MR source 分支名）",
  "target": "string（必填；git 模式=本地 ref，mr 模式=MR target 分支名）",
  "key": "string?（16 位 hex，传了必须与 storeKey(repo,base,target) 一致；mr 模式拉源码后同口径）",
  "force": "boolean?",
  "paths": "string[]?（文件相对路径白名单）",
  "hunkIds": "string[]?（hunk id 白名单）",
  "useKb": "boolean?",
  "confirmCost": "boolean?（高成本显式确认，见 §10.3）",
  "viaAgent": "boolean?（mr 模式拉源码后照常可用）",
  "flowchart": "boolean?（需 viaAgent；mr 模式拉源码后照常可用）",
  "journey": "boolean?（mr 模式拉源码后照常可用）",
  "autoCritic": "boolean?（mr 模式拉源码后照常可用）",
  "intent": "string?",                          // 文本
  "intentFile": "string?",                      // + 新增：服务器文件路径（dataDir/codeDir 内）
  "tools": { "explain": "string[]?" },
  "preset": "string?（v2.18 新增：评审组合的名字或 ID ps_xxxxxxxx；传了即接管 tools/viaAgent/mode/arbitrator）",
  "skipDirs": "string[]?",
  "skipNonCode": "boolean?",
  "kbBranchPlan": "object?（git 知识库来源→分支；mr 模式拉源码后照常预检）",
  "mr": { "projectId": "string", "iid": "number" },  // + 新增：GitLab MR 模式（先拉源码到本地，§3.5）
  "replaceActive": "boolean?",
  "idem": "string?"                             // + 新增：幂等键（≤128 字符）
}
```

**`triggerFindings(input, ctx)` 入参 Schema**（对应 `/api/findings/generate`）：

```jsonc
{
  "repo": "string?（mr 模式可省）",
  "base": "string（必填）",
  "target": "string（必填）",
  "key": "string?",
  "paths": "string[]?",
  "useKb": "boolean?",
  "confirmCost": "boolean?",
  "mode": "'single'|'parallel'|'agent'?",
  "autoVerify": "boolean?",
  "intent": "string?",
  "intentFile": "string?",                      // + 新增
  "tools": { "check": "string[]?" },
  "preset": "string?（v2.18 新增：评审组合的名字或 ID；传了即接管 tools/mode/arbitrator）",
  "skipDirs": "string[]?",
  "skipNonCode": "boolean?",
  "kbBranchPlan": "object?",
  "mr": { "projectId": "string", "iid": "number" },  // GitLab MR（先拉源码到本地，§3.5）
  "replaceActive": "boolean?",
  "idem": "string?"                             // + 新增
}
```

**`TriggerResult` 联合类型**（REST 与 MCP 统一转成响应）：

```jsonc
// 成功入队（warnings / preset 为可选字段，没有就不出现 —— 老客户端无感）
{ "ok": true, "jobId": "string", "key": "string",
  "warnings": ["组合「严格评审」含 5 个工具，本次生成说明只用前 3 个（…）；运行 AI 检查不受影响"],
  "preset": { "id": "ps_1a2b3c4d", "name": "严格评审", "scope": "team" } }
// 说明：产物已存在且未强制（复用）
{ "ok": true, "reused": true, "key": "string" }
// 幂等命中（同 idem 已在跑/已跑过）
{ "ok": true, "deduplicated": true, "jobId": "string", "key": "string" }
// 高成本需确认
{ "ok": true, "needConfirm": true, "estimate": {...} }
// KB git 来源缺分支
{ "ok": true, "needKbBranch": true, "missing": ["string"] }
// 该 key 已有任务在跑
{ "ok": true, "activeJob": { "id","type","label","progress":[] } }
// 失败（reason/field/missing/preset 都属于「可路由」的机器可读信息，respondTrigger 原样透出）
{ "ok": false, "code": 400, "error": "...", "reason": "PRESET_*", "field": "preset", "missing": [{"kind":"model","id":"m_x"}] }
```

**评审组合（v2.18）相关的 reason 一览**：

| reason | HTTP | 场景 |
|---|---|---|
| `PRESET_EMPTY` | 400 | `preset` 传了空串 / 只有空白 |
| `PRESET_NOT_FOUND` | 400 | 名字或 ID 解析不到（**别人的 personal 组合也按不存在处理**，不泄漏存在性） |
| `PRESET_NAME_AMBIGUOUS` | 400 | 同名的可见组合 ≥ 2 个（附 `candidates[]`，请改用组合 ID） |
| `PRESET_STALE` | 400 | 组合引用的工具已失效（附 `missing[]` 与 `preset{id,name,scope}`）；**入队前**返回，不会留下半份产物 |
| `PRESET_CONFLICT` | 400 | 同时传了 `preset` 与 `tools`/`viaAgent`/`mode`/`arbitrator`（不静默忽略） |
| `PRESET_EMPTY_TOOLS` | 400 | 组合里没有任何工具（脏数据兜底） |

### 3.4 与现有 handler 的关系（重构原则）

- 把 `api.js:1637-1740` 与 `1932-2052` 的**函数体逐字平移**进 `triggerExplain` / `triggerFindings`，只把三处改成可注入：
  1. `repoWhitelisted(repo, req)` → `ctx.allowRepo(repo)`（REST 侧绑定 `r => repoWhitelisted(r, req)`）。
  2. `currentUser(req)` → `ctx.user`。
  3. `json(res, ...)` 的直接返回 → `return TriggerResult`（由调用方统一格式化）。
- handler 变为：

```js
if (req.method === 'POST' && pathname === '/api/generate') {
  const r = await trigger.triggerExplain(body, { user: me, allowRepo: r => repoWhitelisted(r, req) });
  return respondTrigger(res, r);   // TriggerResult → HTTP 状态码 + body
}
```

> 这样 UI 走 `/api/generate` 与外部走同一逻辑，回归风险只来自"平移是否逐字"，不来自"改语义"。

### 3.5 MR 模式的源码落地设计（拉源码到本地，再走本地仓库路径）

**结论（已拍板，推翻"降级"旧案）**：MR 模式**不降级** `flowchart/journey/critic/viaAgent`。触发时先把 MR 源码落到本地 git 仓库，之后 `triggerExplain`/`triggerFindings` 走**与本地 git 仓库完全一致**的路径。

**现状缺陷（本次纠正）**：当前 MR 链路（`/api/gitlab/import` api.js:1156、`/api/gitlab/open` api.js:1183、webhook api.js:1250）只调 `gitlab.getMRDiff(projectId, iid)` 拿 diffText，`repo` 用合成 ID `mrRepoId(projectId, iid)`（api.js:408），本地没有任何真实 git 仓库 —— 所以 agent 深读（flowchart/journey/critic/viaAgent）才被迫降级。本设计补齐「拉源码到本地」这一环。

```mermaid
flowchart TB
    A["input.mr 提供"] --> B["gitlab.getMRDiff → mr{sourceBranch,targetBranch,sourceProjectId}"]
    B --> C["gitlab.getProject(sourceProjectId) → http_url_to_repo"]
    C --> D["落点 = codeDir/<projectPath>"]
    D --> E{本地已存在该仓库?}
    E -->|否| F["cloneRepo(gitUrl, targetDir) —— 仅克隆到空目录"]
    E -->|是| G["fetchRepo(repo) —— 只 fetch 不改工作区"]
    F --> H["validateRepo(本地repo)"]
    G --> H
    H -->|失败| ERR["502 + 人话化 git 错误"]
    H -->|成功| I["repo = 本地路径"]
    I --> J["key = storeKey(repo, sourceBranch, targetBranch)"]
    J --> K["base/target 真实分支 + isSafeRef + prepareKb + flowchart/journey/critic/viaAgent 全可用"]
    K --> L["走 triggerExplain/triggerFindings 标准 ①~⑭ 入队"]
```

设计要点：

| 项 | 结论 |
|----|------|
| 拉源码前置 | MR 触发先入「拉源码」前置阶段（复用 `queue.enqueue('clone', ...)`，或 trigger 内 await clone/fetch 完成后再入队 generate/findings） |
| 克隆 URL 来源 | `gitlab.getProject(sourceProjectId).http_url_to_repo`（HTTPS 优先；`ssh_url_to_repo` 可选） |
| 落点 | 站点 codeDir 内（`site.codeDir` 或 `<dataDir>/repos`），目录名 = `path_with_namespace` 或 `repoNameFromUrl` |
| 已存在策略 | fetch 更新（`fetchRepo`，只读语义，不改工作区）；**绝不覆盖非空目录**（沿用 `/api/repo/prepare` 的 409 铁律） |
| 失败处理 | 502 + 人话化 git 错误（复用 `kbsource.js` 的 `humanizeGitError` 思路，不裸抛 git 堆栈） |
| key 口径 | `storeKey(本地repo, sourceBranch, targetBranch)`（**不再是合成 mrRepoId**），与本地仓库同口径 |
| 得到本地 repo 后 | `repo`=本地路径、`base/target`=真实分支出 ref、`prepareKb` 照常（本地已有 target 分支）、`flowchart/journey/critic/viaAgent` 全部保留可用 |

**GitLab 客户端字段核对（client.js）**：
- `getMRDiff` 当前返回的 `mr`（client.js:76-82）只含 `projectId/iid/title/author/state/sourceBranch/targetBranch/webUrl/lastCommit/description`，**不含克隆 URL**。
- 克隆 URL 在 GitLab **项目**对象上：`/api/v4/projects/:id` 返回 `http_url_to_repo`（HTTPS）/ `ssh_url_to_repo`（SSH）；`listProjects(search, page, perPage)` 用 `simple=true`（client.js:60）也已含 `http_url_to_repo`。
- MR 对象含 `source_project_id` / `target_project_id`；分叉（fork）MR 的 sourceBranch 在 **`source_project_id`** 仓库里。
- **需扩展 client.js**：`getMRDiff`/`getMR` 追加返回 `sourceProjectId`（`mr.source_project_id`）；新增 `getProject(projectId)` → `{ httpUrlToRepo, sshUrlToRepo, defaultBranch, pathWithNamespace }`。

**核心价值**：本地有源码是 agent 完整分析的基础，避免「模型只看 diff 误判」—— 与 findings/verify 里「取证到全仓库防误报」的既有理念一致（api.js:2089 注释）。

> **key 口径变更注意**：既有 MR 产物用 `gitlab-mr:<project>!<iid>` 合成 key，本设计改为本地真实路径 key，旧 MR 产物在新 key 下不可见；实现阶段需做一次性迁移（见 §13 待办）。

---

## 4. REST API 契约

### 4.1 鉴权方式

- 复用现有账号体系。调用方先登录拿会话 token：

```bash
curl -s -X POST http://127.0.0.1:8788/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"<user>","password":"<pass>"}'
```

- **当前 `/api/auth/login` 只 `Set-Cookie` 不回 token 到 body**（`api.js:650-658`）。设计改动：让 login 响应体追加 `"token": "<token>"`（与 register 已有 `token` 字段对齐，`api.js:665`）。此改动对现有前端无害（前端只用 cookie）。
- 后续请求带 `Authorization: Bearer <token>`（`auth.tokenOf` 已支持，`auth.js:326`）。
- 角色门禁沿用 `ROUTE_PERMS`（`auth.js:21`）：
  - 触发说明 `POST /api/generate` → **developer**
  - 触发检查 `POST /api/findings/generate` → **reviewer**
  - 查询类 `GET /api/*` → **viewer（登录即可）**

### 4.2 接口清单总览

| # | Method | Path | 说明 | 权限 | 新增/复用 |
|---|--------|------|------|------|-----------|
| 1 | POST | `/api/generate` | 触发 AI 说明 | developer | 复用（行为不变） |
| 2 | POST | `/api/findings/generate` | 触发 AI 检查 | reviewer | 复用（行为不变） |
| 3 | GET | `/api/job?id=` | 查单个任务状态 | viewer | 复用 |
| 4 | GET | `/api/external/status` | 按 repo+base+target 查任务状态 | viewer | **新增** |
| 5 | GET | `/api/external/findings` | 按 repo+base+target 查检查结果 | viewer | **新增** |
| 6 | GET | `/api/external/history` | 按 repo+base+target 查历史 + 配置快照 | viewer | **新增** |
| 7 | POST | `/api/external/estimate` | 触发前成本预评估（可选） | developer | **新增** |
| 8 | GET | `/api/external/review-version` | 取历史某版本产物 | viewer | **新增** |
| 9 | POST | `/api/external/review-restore` | 回退到历史某版本（可选诉求） | reviewer | **新增** |
| 10 | GET | `/api/presets` | 列出**当前账号可见**的评审组合（含 mode/issues/canEdit） | viewer | **新增 v2.18** |
| 11 | POST | `/api/presets/save` | 新建 / 修改组合（team 范围需 admin+） | developer | **新增 v2.18** |
| 12 | POST | `/api/presets/delete` | 删除组合（team 范围需 admin+） | developer | **新增 v2.18** |

> 说明：`/api/job`、`/api/jobs?key=` 已存在且够用（§8 已核对），不重复造；新增的 4/5/6 是"仓库 + 两个对比分支"口径的便捷入口（内部算 `storeKey` 后复用现有存储）。

### 4.3 各接口契约

#### 4.3.1 `POST /api/generate`（触发说明）

请求体：见 §3.3 `ExplainInput`（含 `mr` 模式，见 §3.5）。

响应体（与现状一致 + `idem` 去重）：

```jsonc
// 200 入队
{ "jobId": "a1b2c3d4e5f60708", "key": "0123456789abcdef" }
// 200 复用
{ "reused": true, "key": "0123456789abcdef" }
// 200 幂等命中
{ "deduplicated": true, "jobId": "a1b2c3d4e5f60708", "key": "0123456789abcdef" }
// 200 高成本需确认
{ "needConfirm": true, "estimate": { "estCost": 4.2, "totalIn": 260000, "totalOut": 80000, "confirmNeeded": true, "priceNote": "..." } }
// 200 KB 缺分支
{ "needKbBranch": true, "missing": ["docs-src"] }
// 200 已有任务
{ "activeJob": { "id": "...", "type": "generate", "label": "...", "progress": ["..."] } }
```

错误码：

| 状态 | code | 场景 |
|------|------|------|
| 400 | — | 仓库无效 / ref 非法 / key 不匹配 / 无代码差异 / 工具不可用 / intentFile 越界 |
| 401 | `needLogin` | 未登录（server.js `authGate` 统一处理） |
| 403 | `FORBIDDEN` | 角色不足（routePerm） |
| 502 | — | KB 预检或 git 操作异常 |

#### 4.3.2 `POST /api/findings/generate`（触发检查）

请求体：见 §3.3 `FindingsInput`。

响应体：同上（`reused` 仅说明链路有，检查链路无）。`mode` 三态 + `tools.check` 勾选优先的语义与现状一致。

#### 4.3.2b 评审组合（`GET /api/presets` / `POST /api/presets/save` / `POST /api/presets/delete`）

组合 = 「谁来评审」的具名打包（models / agents / viaAgent / arbitrator）。生成说明与运行检查**只选组合**，
不再逐个勾模型 / agent；`preset` 参数接受**名字或组合 ID**。

```jsonc
// GET /api/presets → 200（只列当前账号可见的：personal 仅本人、team 全员）
{ "presets": [ {
  "id": "ps_1a2b3c4d", "name": "严格评审", "scope": "team", "owner": "zhangsan",
  "models": ["main-model", "m_9f8e7d6c"], "agents": ["main-agent"],
  "viaAgent": true, "arbitrator": true,
  "mode": "parallel",                 // 由参与者推导（供 UI 显示），不落库
  "canEdit": true,                     // personal 本人 / team 且 rank>=admin
  "issues": [],                        // 空 = 可用；非空 = 引用失效（与触发侧同一处判定）
  "createdAt": "…", "updatedAt": "…"
} ] }

// POST /api/presets/save  body: { id?, name, scope, models[], agents[], viaAgent?, arbitrator? }
// 200
{ "ok": true, "preset": { …同上 DTO… }, "normalized": { "arbitrator": false } }  // normalized 仅在服务端改写时出现

// POST /api/presets/delete  body: { id } → { "ok": true, "id": "ps_1a2b3c4d" }
```

错误：`PRESET_NAME_REQUIRED`（空名/超 40 字）、`PRESET_NAME_INVALID`（控制字符）、`PRESET_NAME_TAKEN`（同名，附 `field:"name"` 与 `conflict{id,name,scope}`）、`PRESET_NO_TOOL`（一个工具都没选）、`PRESET_TOO_MANY`（> 6）、`PRESET_STALE`（引用失效，附 `missing[]`）、`PRESET_BAD_SCOPE`（scope 非 personal/team）、`PRESET_FORBIDDEN`（改他人 personal 或非 admin 改 team）、`PRESET_NOT_FOUND`（id 不存在或不可见）。

> 保存口径：工具上限按**检查侧 6**；`arbitrator` 仅在 `models.length >= 2` 时保留（否则归一为 false 并回 `normalized`）；
> 重名判定域 = **保存者可见集合**（个人比「我的 personal + 全部 team」，团队比全部），保证「能存上 ⇒ 之后按名解析一定唯一」。
> 存储走 `meta` 的 `collection='presets'`（一项一个文件，原子写；切 `storage.metadata: postgres` 可跨实例共享团队组合）。

#### 4.3.3 `GET /api/job?id=`（复用）

```jsonc
// 200
{ "id": "...", "status": "done", "done": true, "error": null, "canceled": false, "progress": ["..."] }
// 部分失败时追加
{ "...": "", "partial": 3, "failedPaths": ["src/a.js"], "failureSummary": "..." }
```

#### 4.3.4 `GET /api/external/status`（新增）

请求 query：

```jsonc
{ "repo": "string（必填）", "base": "string（必填）", "target": "string（必填）" }
// 或直接给 key：{ "key": "16位hex" }
```

响应：

```jsonc
{
  "key": "0123456789abcdef",
  "jobs": [
    { "id": "...", "type": "findings", "label": "...", "status": "done",
      "createdAt": "...", "progress": ["..."] }
  ],
  "latest": {
    "id": "...", "status": "done", "done": true,
    "error": null, "canceled": false,
    "progress": ["..."], "partial": null
  }
}
```

实现：`key = storeKey(repo, base, target)` → `queue.listByKey(key)`（`inqueue.js:66`）→ 取最新一条。

#### 4.3.5 `GET /api/external/findings`（新增）

请求 query：

```jsonc
{
  "repo": "string（必填）", "base": "string", "target": "string",
  // 或 key；可选过滤：
  "severity": "blocker|major|minor|info?",   // 只回该严重度及以上
  "status": "draft|adopted|dismissed?",
  "limit": "number?"                          // 默认 100
}
```

响应：

```jsonc
{
  "key": "0123456789abcdef",
  "generatedAt": "ISO",
  "summary": { "total": 12, "bySeverity": { "blocker": 2, "major": 5, "minor": 4, "info": 1 }, "open": 7 },
  "blockers": [                                  // 便捷字段：阻塞性问题
    { "hunkId": "a1b2c3d4", "file": "src/a.js", "title": "...", "severity": "blocker",
      "category": "bug", "status": "draft", "detectedBy": "glm-4.6", "description": "...",
      "suggestion": "..." }
  ],
  "findings": [ { "...": "同上，含 verification/suppressed" } ]
}
```

实现：`loadStore(key)` → `findingsSummary(store)`（`contract.js:183`）+ 按 `store.contexts[hunkId].file` 回填文件路径；`severity` 过滤按 `SEVERITIES` 序取"该严重度及以上"（blocker 最高）。

#### 4.3.6 `GET /api/external/history`（新增）

请求 query：

```jsonc
{ "repo": "string（必填）", "base": "string（必填）", "target": "string（必填）" }
```

响应：

```jsonc
{
  "key": "0123456789abcdef",
  "latest": {
    "repo": "/path/to/repo", "base": "main", "target": "feat-x",
    "generatedAt": "ISO", "updatedAt": "ISO",
    "summary": { "total": 12, "bySeverity": { "...": 0 }, "open": 7 },
    "runConfig": {                    // ← 本次运行的配置快照（新增，§7）
      "at": "ISO", "kind": "findings", "by": "alice",
      "tools": { "check": [ { "id": "m_xxx", "label": "glm-4.6", "kind": "model" } ] },
      "mode": "parallel", "useKb": true, "skipDirs": ["vendor"], "skipNonCode": true,
      "autoVerify": false, "kbBranchMap": { "docs-src": "main" }
    }
  },
  "runs": [                            // ← 运行历史（新增，append-only，cap 20）
    { "jobId": "...", "at": "ISO", "kind": "findings", "runConfig": { "...": "" } }
  ],
  "versions": [                        // ← 产物历史版本（新增，maxVersions，§7.4）
    { "version": "20261127T103000", "at": "ISO", "jobId": "...", "kind": "findings" }
  ]
}
```

实现：`storeKey(repo,base,target)` → `loadStore(key)`；`runs[]` 来自 `store.meta.runs`（§7.3）。

#### 4.3.7 `POST /api/external/estimate`（可选）

请求体：`{ repo, base, target, kind: 'explain'|'findings', paths?, useKb?, mode?, tools?, skipDirs?, skipNonCode? }`。
响应：直接复用 `/api/estimate` 的返回结构（`api.js:1529` 同款）。

---

## 5. MCP 服务契约

### 5.1 服务器形态选型（建议）

| 形态 | 优点 | 缺点 | 结论 |
|------|------|------|------|
| **HTTP/SSE（Streamable HTTP）** | 复用 `server.js` 的 `authGate` + `Bearer` 鉴权；同一端口；远程 MCP client 可连 | 需要常驻 HTTP 服务（本项目本来就有） | **本期唯一形态** |
| stdio | Claude Desktop / 本地 agent 常用；无需端口 | 无自然 Bearer 通道；只能本地进程信任模型 | 后续可选项，不在本期实现 |

**决策（已拍板）**：仅 HTTP/SSE（`POST /mcp`，用现有 HTTP 服务直接承载），stdio 列为后续可选项、本期不实现。

### 5.2 MCP 协议面（零依赖手写）

实现最小 JSON-RPC 2.0 方法集（`app/src/mcp/server.js`）：

| JSON-RPC 方法 | 方向 | 说明 |
|---------------|------|------|
| `initialize` | C→S | 返回 `{protocolVersion, capabilities:{tools:{}}, serverInfo:{name:'argus', version:'2.15.53'}}` |
| `notifications/initialized` | C→S | 无响应 |
| `tools/list` | C→S | 返回工具清单（见 §5.3） |
| `tools/call` | C→S | 入参 `{name, arguments}`，返回 `{content:[{type:'text',text:...}], isError}` |
| `ping` | C→S | `{}` |

- 传输：`POST /mcp` 收 JSON-RPC；需要流式时用 SSE（`text/event-stream`）。鉴权走 `authGate`（`userOf` 读 Bearer）。

### 5.3 MCP tools 清单（与 REST 一一对应）

| Tool 名 | 对应 REST | 参数（inputSchema 要点） | 返回结构 |
|---------|-----------|--------------------------|----------|
| `review_trigger_explain` | `POST /api/generate` | `ExplainInput`（§3.3） | `TriggerResult` JSON |
| `review_trigger_check` | `POST /api/findings/generate` | `FindingsInput`（§3.3） | `TriggerResult` JSON |
| `review_job_status` | `GET /api/external/status` | `{repo?,base?,target?,key?,jobId?}` | `{key, jobs, latest}` |
| `review_findings` | `GET /api/external/findings` | `{repo,base,target,severity?,status?,limit?}` 或 `{key,...}` | `{key, summary, blockers, findings}` |
| `review_history` | `GET /api/external/history` | `{repo,base,target}` | `{key, latest, runs}` |
| `review_estimate` | `POST /api/external/estimate` | `{repo,base,target,kind,preset?,...}` | estimate JSON（超 3 个时带 `warnings[]`） |
| `list_presets` | `GET /api/presets` | `{}` | `{presets:[Dto]}`（含 `mode`/`issues`/`canEdit`） |

> `review_trigger_explain` / `review_trigger_check` / `review_estimate` 的 `inputSchema` 都增了
> `preset: {type:'string', description:'评审组合名或 ID（ps_xxxxxxxx）；可用 list_presets 查询'}`。
> 传了 `preset` 就不要再传 `tools` / `viaAgent` / `mode` / `arbitrator`（会 400 `PRESET_CONFLICT`）。
> MCP 不提供组合的写操作：写组合是管理动作，走 UI / 管理 API 更合适。

`tools/list` 中每个 tool 的 `inputSchema` 用 JSON Schema 描述（与 §3.3 同源，保证 REST/MCP 契约一致）。

**示例 `tools/call`（触发说明）：**

```json
{
  "name": "review_trigger_explain",
  "arguments": {
    "repo": "/srv/repos/myrepo",
    "base": "main",
    "target": "feature/checkout",
    "useKb": true,
    "flowchart": true,
    "journey": true,
    "autoCritic": true,
    "intent": "重构下单流程，抽取风控校验",
    "tools": { "explain": ["m_glm46"] },
    "skipDirs": ["vendor", "*.lock"],
    "confirmCost": true,
    "idem": "ci-1234-merge"
  }
}
// 返回 { "ok": true, "jobId": "...", "key": "..." }
```

---

## 6. 数据流与时序

```mermaid
sequenceDiagram
    participant C as 外部调用方(CI/Agent)
    participant G as authGate
    participant R as REST/MCP 路由
    participant T as TriggerService
    participant V as 校验(validateRepo/isSafeRef/whitelist)
    participant E as 估算+确认+幂等
    participant Q as InProcessQueue
    participant W as explainer/detector
    participant S as ArtifactStore

    C->>C: POST /api/auth/login → 拿 token
    C->>G: POST /api/findings/generate<br/>Authorization: Bearer <token>
    G->>G: userOf(Bearer) → routePerm=reviewer
    alt 未登录/角色不足
        G-->>C: 401 needLogin / 403 FORBIDDEN
    end
    G->>R: body + ctx{user,allowRepo}
    R->>T: triggerFindings(input, ctx)
    T->>V: validateRepo + repoWhitelisted + isSafeRef×2
    T->>T: storeKey(repo,base,target) 与 key 绑定校验
    T->>V: prepareKb（git 来源缺分支→ needKbBranch）
    T->>V: diffFilesCached + filterFiles(skip)
    T->>E: estimateCached/estimateFromFiles
    alt confirmNeeded 且未 confirmCost
        T-->>R: {needConfirm:true, estimate}
        R-->>C: 200 needConfirm（调用方二次带 confirmCost:true）
    end
    T->>T: activeJobOf(key)（busy→ replaceActive 取消）
    T->>T: idemClaim(idem)（进程内互斥 + meta 落盘）
    T->>S: saveStore：store.meta.runConfig + meta.runs[]（快照）
    T->>Q: enqueue('findings', payload, label)
    T-->>R: {jobId, key}
    R-->>C: 200 {jobId, key}
    loop 轮询
        C->>R: GET /api/external/status?repo&base&target
        R->>T: jobStatus → queue.listByKey(key)
        R-->>C: {latest:{status:running|done|failed,...}}
    end
    W->>S: 逐文件 mergeSave（findings/hunks）
    C->>R: GET /api/external/findings?repo&base&target&severity=blocker
    R->>T: findingsQuery → loadStore + findingsSummary
    R-->>C: {summary, blockers:[...]}
```

---

## 7. 历史记录查询设计

### 7.1 现状盘点

| 能力 | 现状 | 是否够用 |
|------|------|----------|
| 产物存储 | `reviews/<key>.json`，`key = sha256(repo\|base\|target)[0:16]`（`artifactStore.js:61`） | 一个 (repo,base,target) 只有**一份最新产物**，重复运行会覆盖 |
| 历史列表 | `GET /api/history`（`api.js:1501`）返回全部 review 摘要（repo/base/target/findings/comments/generatedAt） | 有 repo/base/target，但**无按参数过滤**、**无配置快照**、只取前 60 条 |
| 配置快照 | 无。模型/agent/跳过目录等只存在于**队列 job.payload**（终态 7 天清理，`inqueue.js:16`） | **缺**，须补 |
| 运行历史 | 无。`meta.generatedAt` 每次覆盖 | **缺**，须补 |
| 报告归档 | `POST /api/report/archive` + `/api/reports`（`api.js:2463/2472`）生成快照报告 | 是另一条"历史"通道，可引用但非本次重点 |

### 7.2 结论：store 需要补「配置快照」+「运行历史」+「产物多版本」三层

- 现有 store **不含**配置快照、无产物多版本，需要补。
- "给定 repo+base+target 查历史评审结果 + 当时的配置快照" 拆成三层：
  - **最新评审结果** = `loadStore(key)`（已有，`<key>.json`）。
  - **配置快照历史** = `store.meta.runConfig`（本次）+ `store.meta.runs[]`（历史运行列表，cap 20）。
  - **产物多版本** = `<key>.v<ts>.json`（每次触发前的完整产物快照，`config.storage.maxVersions` 默认 10，FIFO，见 §7.4）。

> **口径（已拍板）**：前端历史列表**仍只显示一条**（storeKey 不变，一个 repo+base+target = 一条历史）；「历史评审结果」的多版本通过产物快照文件承载，历史列表只回最新，版本详情走独立 API（§7.4）。

### 7.3 store 结构扩展方案（只增字段，向后兼容）

在 `store.meta` 下新增两个字段（`ensureStoreShape` 不感知，读取侧容错）：

```jsonc
{
  "repo": "/srv/repos/myrepo",
  "base": "main",
  "target": "feature/checkout",
  "hunks": { "...": "..." },
  "findings": { "...": "..." },
  "meta": {
    "generatedAt": "ISO",
    "baseSha": "abc...", "targetSha": "def...",
    // + 新增：本次运行的配置快照
    "runConfig": {
      "at": "ISO",
      "kind": "explain | findings | journey | critic",
      "by": "alice",                       // actorOf(user)
      "repo": "...", "base": "...", "target": "...",
      "baseSha": "...", "targetSha": "...",
      "useKb": true,
      "kbBranchMap": { "docs-src": "main" },   // git 知识库来源→分支
      "skipDirs": ["vendor"], "skipNonCode": true,
      "tools": {
        "explain": [ { "id": "m_xxx", "label": "glm-4.6", "kind": "model" } ],
        "check":   [ { "id": "a_yyy", "label": "local-agent", "kind": "agent" } ]
      },
      "mode": "single | parallel | agent | null",
      "flowchart": true, "journey": true, "autoCritic": true,
      "autoVerify": false, "viaAgent": false,
      "intent": { "has": true, "bytes": 1800, "file": "" }   // 只落元信息，不落原文
    },
    // + 新增：运行历史（append-only，cap 20）
    "runs": [
      { "jobId": "...", "at": "ISO", "kind": "findings", "runConfig": { "...": "同结构" } }
    ]
  }
}
```

**实现要点**：

1. 在 `triggerExplain` / `triggerFindings` 成功 `enqueue` 后、返回前，执行一次 `saveStore`：
   ```js
   let store = await loadStore(key) || { repo: path.resolve(repo), base, target, hunks:{}, contexts:{}, threads:{}, md:'', meta:null };
   store.meta = { ...(store.meta||{}), runConfig: snapshot };
   store.meta.runs = (store.meta.runs||[]).concat([runEntry]).slice(-20);
   await saveStore(key, store);
   ```
   - 说明链路的 `reused` 短路（`api.js:1668`）**不写快照**（没有真正运行）。
2. `explainer`/`detector` 的 `mergeSave`（`explainer.js:167`）只合并 `hunks`，不会覆盖 `meta.runConfig`/`runs`，安全。
3. **快照不含密钥**：`tools[].label/kind/id` 只取元信息，绝不落 `cfg`（cfg 可能含 baseUrl 等敏感项）；`intent` 只落 `{has,bytes,file}` 不落原文（原文已在 `intentPreparer` 落盘到 `intents/<key>.md`）。
4. `listReviews()` 不需要改动（`GET /api/external/history` 单独按 `storeKey` 精确查找）。

### 7.4 产物多版本存储（maxVersions，FIFO）

**存储布局**（`data/reviews/` 下，向后兼容）：

```
data/reviews/
  <key>.json           # 最新产物（现有格式，读写口径不变）
  <key>.v<ts>.json     # 历史版本快照（ts = 触发时间戳，如 20261127T103000）
  <key>.versions.json  # 版本索引（可选：直接扫描目录亦可，索引便于排序/分页）
```

- `config.storage.maxVersions`（默认 **10**）：超过上限按**先进先出**滚动删除最老版本。
- 保存时机：`triggerExplain`/`triggerFindings` 在 `enqueue` 前，若 `loadStore(key)` 非空，先把当前 `<key>.json` 复制为 `<key>.v<ts>.json`（即"上一次运行"的产物被归档），再让引擎写入最新；`reused` 短路（不真正运行）不归档。
- 版本与 `meta.runs[]` 的关系（**两者分开，不合并**）：
  - `meta.runs[]` 管「每次运行的**配置快照**」（轻量，进最新 store 的 meta，cap 20，回答"当时用了哪些模型/agent"）。
  - `<key>.v<ts>.json` 管「**完整产物**历史」（重，独立文件，cap maxVersions，回答"当时的评审结论是什么"）。
  - 二者通过 `ts`（时间戳）关联，不互相替代。

**读取 / 回退接口**：

| 接口 | 方法/路径 | 说明 |
|------|-----------|------|
| 历史版本列表 | `GET /api/external/history?repo&base&target` | 响应追加 `versions: [{version, at, jobId, kind}]`（扫描 `<key>.v<ts>.json` 或读索引） |
| 取某版本 | `GET /api/external/review-version?key=&version=` | 返回该版本完整产物（`ensureStoreShape` 归一化） |
| 回退（可选诉求） | `POST /api/external/review-restore?key=&version=` | 把该版本复制回 `<key>.json`（产品有回退诉求才做；无诉求则前两个只读接口即可） |

### 7.5 `/api/history` 与 `/api/store` 如何支撑"给定 repo+base+target 查历史"

- **`/api/store?key=`**（已有）：给 key 取最新完整产物（含 hunks/findings/meta）。`/api/external/history` 内部先算 key 再调它。
- **`/api/history`**（已有）：提供全量 review 列表（含 repo/base/target），外部历史查询可先用它"发现有哪些 repo/base/target"，再按 key 精确取。**本接口保持不动**（不加 filter 参数），历史查询统一走新增的 `/api/external/history`。
- **新增 `/api/external/history`**：专门做"repo+base+target → key → latest + runs[]"，是外部场景的主入口。

---

## 8. 并发控制

### 8.1 分层总览

外部触发要「把并发讲清楚」，按三个层次分层（任务级 / 评审器级 / 调用级），互不混淆：

```mermaid
flowchart TB
    subgraph L1["L1 任务级并发（队列）"]
        Q["InProcessQueue / RedisQueue<br/>concurrency = config.queue.concurrency（默认 2）"]
        W1["任务 A"] & W2["任务 B"] --> Q
        Q --> R1["worker 1"] & R2["worker 2"]
    end
    subgraph L2["L2 评审器级并发（单任务内）"]
        MODE["mode=parallel → reviewModelsInUse('parallel') 多模型并行"]
        AG["reviewAgents → 多本地 agent 并行"]
    end
    subgraph L3["L3 调用级并发（引擎内部）"]
        DET["detector/explainer：findings/流程图 2 处一批"]
        AGCALL["agent 说明：逐处调用（串行）"]
    end
    Q --> MODE --> DET
    Q --> AG --> AGCALL
```

### 8.2 L1 任务级并发（`queue.concurrency`，config 可配）

- **决策（已拍板）**：`concurrency` 不再写死在代码里，改为 config 可配置。
  - `config.yaml` 的 `queue:` 段新增 `concurrency` 项，**默认 2**（不写 = 2，兼容现状）。
  - `createQueue(cfg, metaRepo)`（`inqueue.js:172`）读 `cfg.concurrency`（缺省回 2），不再硬编码 `concurrency: 2`（`inqueue.js:175`）。
- 同 key 防叠跑：`activeJobOf(key)`（`api.js:454`）——同一份评审同时只允许一个任务在跑；`replaceActive` 可取消重跑。
- 外部多任务同时提交的语义：**排队等待**（队列语义），超出 `queue.concurrency` 的任务 pending，worker 空出后按序执行；**全局同时在跑的任务数上限 = `queue.concurrency`**。
- 外部触发**不额外加全局 throttle**，复用队列自身并发即可；如需防「单用户刷爆队列」，可加可选 `config.queue.maxPending`（全局 pending 上限，超限回 429，见 §13 待办）。

**L1/L2/L3 各自由谁控制、是否 config 化（结论）**：

| 层次 | 由谁控制 | 是否 config 化 | 结论 |
|------|----------|----------------|------|
| L1 任务级 | `queue.concurrency` | **是**（本次改为 config 可配，默认 2） | 落点 `config.queue.concurrency`，控制全局同时在跑任务数 |
| L2 评审器级 | 设置里的评审模型数 / 本地 agent 数 | 否（已是用户设置，无需再暴露新配置） | 由 `reviewModelsInUse`/`reviewAgents` 决定，不新增 config |
| L3 调用级 | 引擎内部（2 处一批 / 逐处串行） | 否（不为改而改） | 引擎内部固定口径，外部不感知，不暴露配置 |

### 8.3 L2 评审器级并发（单任务内，现状）

- 多模型并行：`mode=parallel` → `llm.reviewModelsInUse('parallel')`（`api.js:1954`），模型数量上限 = 设置里启用的评审模型数。
- 多本地 agent 并行：`agentRunnersForFindings()`（`api.js:492`）= reviewAgents + 主 agent 去重。
- 勾选 `tools.check`/`tools.explain` 时，模型/agent 数 = 勾选数（v2.17「勾选就是勾选」）。
- 上限：模型数 = 设置中启用的评审模型数；agent 数 = 设置中启用的本地 agent 数。均为**现有配置**，外部触发透传 `tools` 即可，不新增并发控制。

### 8.4 L3 调用级并发（引擎内部，现状 + 依据）

- agent 说明：逐处调用（串行，explainer 内）。
- 流程图：2 处一批（explainer 注释口径）。
- findings：2 处一批（detector 注释口径）。
- 依据：分批是「单请求上下文 + 成本/吞吐」的折中，属引擎内部实现细节；外部触发**不感知、不改动**，仅在此声明边界。

### 8.5 外部触发并发结论（给谁看）

| 问题 | 结论 |
|------|------|
| 外部多任务同时提交 | 排队等待（不拒绝），全局同时在跑上限 = `queue.concurrency`（config 可配，默认 2） |
| 同 key 重复提交 | `activeJobOf` 拦一道；`idem` 幂等键拦第二道（同事件不重复执行） |
| 是否新增限流 | L1 不加 throttle（复用队列）；可选 `config.queue.maxPending` 全局 pending 上限（超限 429）作为防刷兜底，列为待办 |
| 哪些现状、哪些 config 化 | 现状：L2/L3 复用不改；config 化：`queue.concurrency`（已拍板，默认 2）；`queue.maxPending`（可选待办） |

---

## 9. 任务可见性（前端/后端触发无区别）

**契约（显式声明）**：前端 UI 触发与 API/MCP 外部触发产生的任务，在 Web 界面上**完全一致、无区别**，统一出现在现有「任务列表 / 历史列表 / 报告中心」。

**为什么天然成立**：
- 触发入口最终都收敛到同一 `trigger.triggerExplain/triggerFindings` → 同一 `queue.enqueue('generate'|'findings', payload)`（`inqueue.js:40`）。
- 同一 review `key`（`storeKey(repo, base, target)`）、同一 `reviews/<key>.json` 产物存储。
- 现有 `GET /api/jobs?key=`（`api.js:2187`）、`GET /api/job?id=`（`api.js:2169`）、`GET /api/history`（`api.js:1501`）、报告中心（`/api/reports`）都是**按 key 读同一份数据**，天然覆盖外部触发的任务。

**触发来源标识（不影响展示）**：
- payload 追加 `via` 字段标识来源（沿用 webhook 先例 `via:'webhook'`，`api.js:1301`）：`via:'api' | 'mcp' | 'webhook' | 'ui'`（缺省视为 `ui`，兼容旧任务）。
- `via` 仅写入 job.payload 与快照 `runConfig.via`，**不参与**任何前端展示逻辑分支——前端照常渲染，需要时据此排查/统计。

> 说明：`GET /api/jobs` 现状"只回 key 任务、不带 payload"（`api.js:2187` 注释），所以 `via` 不会经 jobs 列表泄漏；快照里的 `runConfig.via` 用于历史追溯。

---

## 10. 安全与幂等

### 10.1 鉴权覆盖

| 入口 | 鉴权方式 | 角色门禁 |
|------|----------|----------|
| REST 触发/查询 | `authGate` → `userOf(Bearer/cookie)` → `routePerm` | generate=developer，findings=reviewer，查询=viewer |
| MCP over HTTP/SSE | 复用 `authGate`（Bearer） | 同上 |

- 免登录个人模式（`auth.enabled:false`）下 `userOf` 返回 local owner（`auth.js:339`），与现状一致，行为不变。

### 10.2 repo 白名单在 API 场景的语义

`repoWhitelisted(repo, req)`（`api.js:520`）的语义在外部触发下**保持不变**：

- 团队模式（auth 开启）+ `security.allowOutsideCodeDir != true`：**viewer** 只能评审 `codeDir` 之内仓库；developer 及以上不受限。
- 触发说明/检查本身要求 developer/reviewer，因此**默认已不受白名单限制**；但触发服务仍保留 `ctx.allowRepo` 调用（廉价、幂等、防御未来角色降级），语义与 UI 完全一致。
- 查询类接口（viewer）读产物时，若产物 `store.repo` 指向 codeDir 之外，按现状 `/api/store` 不校验 repo 白名单（只校验 key 格式）；`/api/external/*` 查询同样只按 key 查产物，**不额外扩散**任意文件读取面（`intentFile` 的 containment 见 §1.3(c)）。

### 10.3 成本二次确认在外部触发场景的处理

外部无人点确认，策略如下（**默认 + 可配置**）：

| 策略 | 行为 | 适用 |
|------|------|------|
| **显式确认（默认，同 UI）** | `est.confirmNeeded && !confirmCost` → 回 `{needConfirm:true, estimate}`，不入队；调用方看到后二次带 `confirmCost:true` 重试 | 保守默认，CI/Agent 可编程确认 |
| 预授权 | 调用方首发即带 `confirmCost:true` → 直接入队（调用方已提前知情并授权） | Agent 场景（先 `review_estimate` 评估再触发） |
| 硬上限（可配置，默认关闭） | `config.security.maxAutoCost`：不设时无阈值；显式配置（如 20 元）后，外部触发即使 `confirmCost:true`，超过上限也拒绝并提示改 UI 触发 | 防脚本误烧钱 |

**决策（已拍板）**：`config.security.maxAutoCost` **默认关闭**（不设阈值），外部触发靠 `confirmCost` 显式确认机制控制；团队需要时自行配置开启。

### 10.4 幂等 key

- 新增可选字段 `idem`（≤128 字符）。触发服务在 `activeJobOf` 检查之后、`enqueue` 之前调用 `idemClaim('externalSeen', idem)`：
  - 进程内 `Set` 互斥（首个 `await` 前占坑）；
  - `meta.put('externalSeen', {id: idem, at, state:'running', jobId, key})` 先落盘；
  - 命中（running 且未超 30 分钟）→ 回 `{deduplicated:true, jobId, key}`；
  - 失败/超时 → 删除占位，允许重试。
- 与现有 `webhookClaim`（`api.js:541`）同一模式，但**独立命名空间**（`externalSeen` ≠ `webhookSeen`），避免互相污染。
- `activeJobOf(key)` + `replaceActive`（现状已有）继续作为第二道"同 key 不叠跑"防线。
- **不保证**：`storeKey(repo,base,target)` 本身幂等（同参数重复触发会复用/覆盖同一产物），`idem` 只负责"同一个外部事件不重复执行"，二者语义分开说明。

---

## 11. 文件清单与依赖

### 11.1 新增/修改文件

| 文件（相对 `app/`） | 类型 | 内容 |
|---------------------|------|------|
| `src/trigger/trigger.js` | 新增 | `createTriggerService`：triggerExplain/triggerFindings/jobStatus/findingsQuery/historyQuery/estimate + idemClaim/buildSnapshot/appendRun + MR 拉源码前置 + 产物多版本归档 |
| `src/trigger/idem.js` | 新增 | `claimIdempotency`/`releaseIdempotency`（从 `webhookClaim` 泛化，namespace 参数化） |
| `src/mcp/server.js` | 新增 | MCP JSON-RPC 2.0 分发（initialize/tools/list/tools/call/ping）+ HTTP/SSE 传输 |
| `src/mcp/tools.js` | 新增 | tool 注册表：name/description/inputSchema → 触发服务映射 |
| `src/gitlab/client.js` | 修改 | `getMRDiff`/`getMR` 追加 `sourceProjectId`；新增 `getProject(projectId)`（返回 http_url_to_repo 等），供 MR 拉源码（§3.5） |
| `src/storage/artifactStore.js` | 修改 | 产物多版本：`<key>.v<ts>.json` 快照/列表/删除 + `maxVersions` FIFO（§7.4） |
| `src/http/api.js` | 修改 | ① generate/findings 两个 handler 改为调用 trigger 服务；② 新增 `/api/external/status|findings|history|review-version|review-restore|estimate`；③ login 响应补 `token` |
| `server.js` | 修改 | 构造 `createTriggerService` 并注入 `createApi` deps；挂 `/mcp` HTTP 路由；加载 `config.mcp` / `config.queue` / `config.storage.maxVersions` |
| `config.yaml` | 修改 | 新增 `mcp:` 段；`queue.concurrency`（默认 2）；`storage.maxVersions`（默认 10） |

### 11.2 依赖包

```
无新增 npm 依赖（保持零依赖）
- MCP 协议层：手写 JSON-RPC 2.0（HTTP POST + SSE）
- 幂等：复用现有 metadata 存储（JsonFileRepo/SqliteRepo/PostgresRepo 接口不变）
- 不引入 @modelcontextprotocol/sdk（协议面小，手写更可控且不破坏"零依赖"承诺）
```

### 11.3 实现顺序与依赖关系

```
T01 基础设施（trigger/idem 骨架 + config.mcp + config.queue + server.js 装配）
  └─ T02 触发服务（triggerExplain/triggerFindings 含 MR 拉源码 + api.js 两个 handler 改薄壳 + client.js 扩展）
       ├─ T03 配置快照 + 产物多版本（runConfig/runs + maxVersions + /api/external/history + review-version）
       ├─ T04 查询接口（/api/external/status|findings|estimate）
       └─ T05 MCP 服务（server/tools + HTTP/SSE 挂载）
```

---

## 12. 任务分解（有序）

| Task | 名称 | 涉及文件 | 依赖 | 优先级 |
|------|------|----------|------|--------|
| **T01** | 项目基础设施：trigger/idem 模块骨架、config 增补、server.js 装配、api.js 引入 deps | `src/trigger/trigger.js`、`src/trigger/idem.js`、`config.yaml`、`server.js` | — | P0 |
| **T02** | 触发服务层：提炼 triggerExplain/triggerFindings（含 MR 拉源码前置，§3.5），`/api/generate`、`/api/findings/generate` 改为薄壳；login 补 token；`intentFile` 读取 + containment | `src/trigger/trigger.js`、`src/http/api.js`、`src/gitlab/client.js` | T01 | P0 |
| **T03** | 配置快照 + 产物多版本：`buildRunConfigSnapshot` + `meta.runConfig`/`meta.runs`；`maxVersions` 快照 `<key>.v<ts>.json`；`GET /api/external/history` + `review-version` | `src/trigger/trigger.js`、`src/http/api.js`、`src/storage/artifactStore.js` | T02 | P1 |
| **T04** | 查询接口：`GET /api/external/status|findings`、`POST /api/external/estimate`；findings 按严重度/状态过滤 | `src/trigger/trigger.js`、`src/http/api.js` | T02 | P1 |
| **T05** | MCP 服务：JSON-RPC 分发 + tools 注册 + HTTP/SSE；与 REST 一一映射 | `src/mcp/server.js`、`src/mcp/tools.js`、`server.js` | T02 | P1 |

> T03/T04/T05 均可依赖 T02 独立并行（仅 T02 是硬前置），不形成过长线性链。

---

## 13. 已决策事项（用户/产品已拍板）

| # | 事项 | 决策结论 | 对应章节 |
|---|------|----------|----------|
| 1 | AI 说明/检查的 MR 模式 | **支持，且先拉源码到本地**（复用 cloneRepo/fetchRepo/validateRepo），得到本地 repo 后走与本地 git 仓库完全一致路径；`flowchart/journey/critic/viaAgent` 全部可用、不降级 | §3.5、§3.3、§4.3.1 |
| 2 | 成本硬上限 `maxAutoCost` | **默认关闭**（不设阈值）；外部触发靠 `confirmCost` 显式确认控制，团队需要时自行配置开启 | §10.3 |
| 3 | `intentFile` 授权范围 | **dataDir + codeDir**（containment 同时放行站点数据目录与代码仓库目录，支持仓库内需求文档作背景） | §1.3(c)、§10.2 |
| 4 | 运行历史保留条数 | **默认 20 条**（`meta.runs[]` append-only，cap 20，采纳原案） | §7.3 |
| 5 | MCP stdio 形态 | **仅 HTTP/SSE**；stdio 列为后续可选项、本期不实现 | §5.1、§11.1 |
| 6 | login 响应补 token | **采纳**（`/api/auth/login` 响应体追加 `token`，与 register 对齐） | §4.1 |
| 7 | `/api/history` 是否加 filter | **不动**（不加 filter，历史查询统一走新增 `/api/external/history`） | §7.5 |
| 8 | 产物多版本 | **`config.storage.maxVersions` 默认 10**，FIFO 滚动删除；历史列表仍只显示一条（最新），版本走独立 API | §7.4 |
| 9 | 并发控制 | 三层分层讲清（L1/L2/L3）；`queue.concurrency` 改为 config 可配（默认 2、不写死），L2/L3 引擎内部口径不改 | §8 |
| 10 | 任务可见性 | 前端/API/MCP 触发任务在 Web 完全无区别；payload 加 `via` 标识来源、不影响展示 | §9 |

---

### 附录 A：关键代码事实索引（供实现对照）

| 事实 | 位置 |
|------|------|
| `createApi(deps)` / deps 解构 | `api.js:332-333` |
| `handleApi` 主分发 | `api.js:565` |
| `storeKey`（sha256 repo\|base\|target → 16 hex） | `artifactStore.js:61` |
| `mrRepoId`（`gitlab-mr:<project>!<iid>`） | `api.js:408` |
| `gitlab.getMRDiff`（MR 拉 diff） | `api.js:1536` / `api.js:1971` |
| `gitlab.getProject`（MR 拉源码取 `http_url_to_repo`，需新增） | `client.js`（新增） |
| `cloneRepo` / `fetchRepo` / `validateRepo` | `core/git.js:19/43/58` |
| `validateRepo`（git 工作树校验） | `core/git.js:58` |
| `isSafeRef`（ref 安全 + 防选项注入） | `core/git.js:135` |
| `repoWhitelisted` / `rejectOutsideRepo` | `api.js:520-532` |
| `toolSelectionOf` / `pickToolEntries` | `api.js:425-434` |
| `intentPreparer.prepare`（≤2000 原样 / >2000 提炼落盘） | `engine/intent.js:28` |
| `prepareKb`（git 来源预检 + 实拉） | `api.js:482-489` |
| `diffFilesCached` / `estimateCached` | `api.js:123/139` |
| `activeJobOf` / `cancelAndWait` | `api.js:454/467` |
| `webhookClaim`（幂等范例） | `api.js:541-563` |
| `/api/generate` 全流程 | `api.js:1637-1740` |
| `/api/findings/generate` 全流程 | `api.js:1932-2052` |
| `/api/job` / `/api/jobs` | `api.js:2169/2187` |
| `/api/store` / `/api/store/hunk` | `api.js:2266/2287` |
| `/api/history` | `api.js:1501-1526` |
| `queue.enqueue/listByKey/get/cancel/resume` | `inqueue.js:40/66/58/89/143` |
| `tokenOf`（Bearer + cookie）/ `userOf` | `auth.js:326/338` |
| `ROUTE_PERMS`（generate=developer, findings=reviewer） | `auth.js:30/50` |
| `authGate` / `PUBLIC_APIS` | `server.js:174/180` |
| `ensureStoreShape` / `findingsSummary` | `contract.js:169/183` |
