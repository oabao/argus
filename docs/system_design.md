# 智鉴 Argus · MR 元数据展示 + Description 背景提炼 — 系统设计与任务分解

> 架构师：高见远（Bob）｜ 关联 PRD：MR 元数据展示 + MR description 作为默认背景知识
> 项目根：`/Users/zmb/WorkBuddy/2026-11-02-11-49-57/diff-review-v2`（后端 `app/src/` Node.js，前端 `app/public/`）

---

## Part A · 系统设计

### 1. 实现方案

#### 1.1 问题本质（一句话）

三件事（历史记录展示 title/author、打开 MR、description 提炼背景）本质是同一件事：**把 MR 触发路径拿到的 `mr` 元数据（title/author/webUrl/description）落进 `store` 的 durable 字段，historyQuery / `/api/history` 返回，前端渲染。** 其中「打开 MR」直接复用已经采集到的 `webUrl` 作为链接 href。

#### 1.2 现状关键分叉（已核实，避免重复调研）

| 路径 | 是否落 `store.mr` | key 口径 |
|------|------|------|
| MR 导入 `/api/gitlab/import`（api.js:1188） | ✅ 已 `store.mr = mr`（完整对象） | `storeKey(mrRepoId(projectId,iid), target, source)` |
| webhook 自动评审（api.js:1305） | ✅ 已 `store.mr = mr` | 同上 |
| **MR 触发 `resolveMrRepo`（trigger.js:702→triggerExplain/triggerFindings）** | ❌ **未落**，`mr` 只是局部变量（拿 source/target） | `storeKey(本地 clone 路径, targetBranch, sourceBranch)` |

**结论**：缺口只在「MR 触发路径」。修复 = 在 trigger 服务里把 `mr` 写进 store。

#### 1.3 store 字段设计：统一 `store.mr`（不拆平铺）

**决策：沿用并统一 `store.mr = { title, author, webUrl, description, ... }` 对象，不新增 `mrTitle/mrAuthor` 平铺字段。**

理由：
1. 导入路径与 webhook 路径**已经**用 `store.mr = mr`，再拆平铺会出现两套 schema、两处维护。
2. `store.mr` 已天然承载 `webUrl`（打开 MR）与 `description`（AI 提炼），平铺字段会把这些散落出去。
3. `store.mr` 是回写 MR 评论、`/api/gitlab/open` 等既有能力的依赖（api.js:1199/1230），改动面最小。

`mr` 对象字段（来源 `getMRDiff`，client.js:76-85 已采集齐全）：

```js
store.mr = {
  projectId: String,          // '123'
  iid: Number|String,         // MR 编号
  title: String,              // MR 标题（名称）
  author: String,             // 仅 author.username，不取 assignee
  webUrl: String,             // 打开 MR 链接 href
  description: String,        // 原始描述（提炼输入）
  state: String,
  sourceBranch: String, targetBranch: String,
  sourceProjectId: String, targetProjectId: String,
  lastCommit: String,
  background: String          // 【新增】AI 提炼的项目背景知识，'' = 无/失败
}
```

> `background` 是唯一新增字段，仅用于落库/审计/前端可追溯，不参与 prompt 注入（prompt 注入走 `payload.intent` 合并串，见下）。

#### 1.4 description 提炼：调用点、时机、降级

**调用点**：新建独立模块 `app/src/engine/mrbackground.js`（镜像 `engine/intent.js` 的 `createIntentPreparer` 结构），在 `trigger.js` 的 `triggerExplain` / `triggerFindings` 两处调用。

**时机（同步 / 不阻断，失败降级）**：

- 提炼是**触发时同步执行的一次轻量 LLM 调用**（`await`），复用现有「说明模型」即 `llm.llmChat`（`resolveLLM` 主模型，不新增模型配置，成本计入该次评审）。理由与团队 leader 倾向一致：字段少、prompt 短、输出受限，单次调用快；同步可让「说明/检查」在入队前就把合并背景带进 `payload`，引擎零改动。
- **精确定位**：放在所有提前返回短路（`reused` / `needConfirm`）之后、构造 `payload` 之前。这样：
  - 空 description / 提炼失败 → `background=''`，**绝不阻断**，降级为仅 intent；
  - 不会为「复用 / 待确认」的触发浪费一次 LLM 调用（成本真正计入该次评审）；
  - MR 元数据（title/author/webUrl/description）的落库则在 `appendRun` 内随 runConfig 一并写入（`reused`/`needConfirm` 短路时本就没有新任务，不需要回填）。

**提炼 prompt 设计**（`MRBG_SYS`）：

```
你是代码评审助手，负责从 MR 描述里提炼「项目背景知识」。
只保留：这个项目/模块是做什么的、本次改动的动机、相关业务背景与领域概念。
必须过滤：改了哪些文件、函数与实现细节、测试步骤、如何复现、验收 checklist、如何 review。
用一段连贯的中文输出，不超过 500 字；描述里没有可用背景信息时只输出「无」。
```

输出上限 `MRBG_OUT_MAX = 500`；输入截断 `MRBG_RAW_MAX = 20000`。返回 `{ background, used }`；`used=false` 表示空输入或提炼失败。

#### 1.5 背景与 intent 合并（最终背景块组装）

复用引擎对 `payload.intent` 的既有消费路径（explainer.js:471-487、detector.js:574-687 都读 `payload.intent` 作为「改动背景」），**把合并结果写进 `payload.intent`，引擎零改动**。`payload.intentRaw` / `payload.intentFile` 保持「用户原文/落盘路径」不变，不污染落库展示。

合并函数（纯函数，`engine/mrbackground.js` 导出，可单测）：

```js
// 背景在前、intent 在后；总长按引擎 2000 上限预算，优先保住 intent 完整
function assembleBackground(mrBg, intent) {
  const a = String(mrBg || '').trim();
  const b = String(intent || '').trim();
  if (!a) return b;
  if (!b) return a;
  const budget = Math.max(0, BACKGROUND_JOINED_CAP - b.length - 2); // 2000
  if (budget <= 0) return b;                                        // intent 已占满 → 舍弃背景
  const aTrim = a.length > budget ? a.slice(0, budget) + '…' : a;
  return aTrim + '\n\n' + b;
}
```

> 引擎对 `payload.intent` 有 `slice(0, 2000)` 硬上限（explainer.js:473 / detector.js:575）。合并时**预算裁剪背景、保证 intent 完整**，避免「背景占满导致作者 intent 尾部被切」。intent 已被 `intentPreparer` 治理（≤2000，超长提炼到 ≤600），因此典型合并长度 ≤ 500+600，远低于 2000。

最终注入效果（引擎现有包裹头不变，内容为两段）：

```
【本次改动背景（作者提供，仅用于…以代码为准）】
<MR description 提炼的项目背景知识>
（空行）
<用户显式 intent 原文或提炼稿>
```

#### 1.6 historyQuery / /api/history 新增字段

- `historyQuery`（trigger.js:822，`/api/external/history`）的 `latest` 新增：
  ```js
  latest.mr = store.mr ? { title, author, webUrl } : null;
  ```
- `/api/history`（api.js:1513，**前端历史列表实际使用的接口**）items 里的 `mr` 摘要当前是 `{iid,title,webUrl}`，**补 `author`**：
  ```js
  mr: s.mr ? { iid: s.mr.iid, title: s.mr.title, author: s.mr.author, webUrl: s.mr.webUrl } : null
  ```

> 注意：前端历史弹窗（`openHistory`，app.js:879）读的是 `/api/history`，不是 `historyQuery`。两个端点都要补，避免「外部 API 有、前端列表没有」或反之。

#### 1.7 前端历史列表渲染

在 `openHistory`（app.js:890-919）中，当 `it.mr` 存在时：
1. 标题位显示 `it.mr.title`（无 title 时回退 `MR !iid`）。
2. 作者徽章显示 `@it.mr.author`（仅 author）。
3. 当 `it.mr.webUrl` 存在时，渲染 `<a target="_blank" rel="noopener noreferrer">打开 MR ↗</a>`，点击 `ev.stopPropagation()` 以免触发整行「恢复」逻辑。
4. 非 MR 项保持现状。

### 2. 文件列表

| 相对路径 | 类型 | 改动内容 |
|----------|------|----------|
| `app/src/engine/mrbackground.js` | 新增 | `createMrBackgroundPreparer({llm})`：`prepare(description)` 提炼；纯函数 `assembleBackground(mrBg, intent)`；常量 `MRBG_SYS/MRBG_OUT_MAX/MRBG_RAW_MAX/BACKGROUND_JOINED_CAP` |
| `app/src/trigger/trigger.js` | 修改 | ① 顶部 `require` 新模块并 `createMrBackgroundPreparer({llm})`；② `triggerExplain`/`triggerFindings` 在短路后构造 payload 前调用 `prepare(mr.description)` 并 `assembleBackground`；③ `payload.intent` 改为合并串、新增 `payload.mrBackground`；④ `appendRun` 支持 `run.mr`（含 `background`）写入 `store.mr`；⑤ `buildRunConfigSnapshot` 增加 `mr` 摘要 + `backgroundFromDescription`；⑥ `historyQuery` 的 `latest` 增加 `mr` 摘要 |
| `app/src/http/api.js` | 修改 | `/api/history` items 的 `mr` 摘要补 `author`（title/webUrl 已有） |
| `app/public/app.js` | 修改 | `openHistory` 历史列表：渲染 MR title/author + 「打开 MR」链接（新窗口、stopPropagation） |
| `app/public/styles.css` | 修改 | `.hist-mr-title` / `.hist-mr-author` / `.mr-open` 样式 |
| `app/test/mrbackground_test.js` | 新增 | 提炼成功/空描述/模型异常/「无」、`assembleBackground` 合并与预算裁剪的单测（镜像 `intent_test.js` 风格） |

### 3. 数据结构与接口

```mermaid
classDiagram
    class MRMeta {
        +string projectId
        +string|number iid
        +string title
        +string author
        +string webUrl
        +string description
        +string state
        +string sourceBranch
        +string targetBranch
        +string sourceProjectId
        +string targetProjectId
        +string lastCommit
        +string background
    }

    class Store {
        +string repo
        +string base
        +string target
        +MRMeta mr
        +object meta
        +object hunks
        +object findings
        +object comments
    }

    class MrBackgroundPreparer {
        <<engine/mrbackground.js>>
        +prepare(description) Promise~object~
        +assembleBackground(mrBg, intent) string
    }

    class TriggerService {
        <<trigger/trigger.js>>
        +triggerExplain(input, ctx)
        +triggerFindings(input, ctx)
        +resolveMrRepo(mrInput)
        +buildRunConfigSnapshot(payload, opts)
        +appendRun(key, run)
        +historyQuery(query)
    }

    class HistoryLatest {
        +string repo
        +string base
        +string target
        +string generatedAt
        +object summary
        +object runConfig
        +MRSummary mr
    }

    class MRSummary {
        +string title
        +string author
        +string webUrl
    }

    Store --> MRMeta : "0..1 mr"
    TriggerService --> MrBackgroundPreparer : uses
    TriggerService ..> Store : loadStore/saveStore
    HistoryLatest --> MRSummary : "0..1 mr"
```

**接口签名（关键新增/变更）**

```js
// engine/mrbackground.js
createMrBackgroundPreparer({ llm })  // deps.llm 有 llmChat(messages)
  → { prepare, assembleBackground, MRBG_SYS, MRBG_OUT_MAX, MRBG_RAW_MAX }
  prepare(description: string) → Promise<{ background: string, used: boolean }>
assembleBackground(mrBg: string, intent: string) → string   // 纯函数，可独立测试

// trigger/trigger.js（内部）
appendRun(key, run)   // run 扩展为 { jobId, runConfig, mr? }，mr 含 background
buildRunConfigSnapshot(payload, opts)  // opts 扩展 { mr?, mrBackground? }，产物加：
  //   runConfig.mr = { iid, title, author } | null
  //   runConfig.backgroundFromDescription = boolean
historyQuery(query).latest  // 新增 latest.mr = { title, author, webUrl } | null

// http/api.js  /api/history  items[i]
items[i].mr = { iid, title, author, webUrl } | null   // 原为 { iid, title, webUrl }
```

### 4. 程序调用流程

```mermaid
sequenceDiagram
    participant C as 客户端(MCP/REST)
    participant T as TriggerService
    participant G as GitLab client
    participant P as MrBackgroundPreparer
    participant LLM as llm(说明模型)
    participant Q as Queue
    participant S as Store(artifactStore)
    participant E as Explainer/Detector
    participant H as historyQuery/API

    C->>T: triggerExplain/triggerFindings({mr:{projectId,iid}})
    T->>G: getMRDiff(projectId, iid)
    G-->>T: {mr:{title,author,webUrl,description,...}, diffText}
    T->>T: resolveMrRepo：clone/fetch 源码 + 补 source/target 分支
    T->>T: expectKey = storeKey(localRepo, base, target)
    T->>T: intentPrep = prepare(userIntent)（长度治理不变）

    alt reused / needConfirm
        T-->>C: 提前返回（无新任务，不落库、不提炼）
    else 正式触发
        T->>P: prepare(mr.description)
        P->>LLM: llmChat(MRBG_SYS, description)
        LLM-->>P: 背景文本（失败/空→''）
        P-->>T: {background, used}
        T->>T: payload.intent = assembleBackground(background, intent)
        T->>Q: enqueue('generate'|'findings', payload)
        T->>S: appendRun：store.mr=mr(含background)+runConfig
        Q->>E: handler(job)
        E->>E: 读 payload.intent 作为「改动背景」注入提示词
    end

    H->>S: loadStore(key)
    S-->>H: store（含 store.mr）
    H-->>C: latest.mr = {title, author, webUrl}
```

### 5. 待明确事项（Anything UNCLEAR）

1. **`store.mr.background` 是否要在前端展示**：本设计仅落库留痕、不注入 UI（避免历史列表变重）。若产品希望「查看这次评审用了什么背景」，需前端再加一个入口展示 `store.mr.background`（当前 `/api/history` 不返回该字段，按最小改动不返回）。默认：不展示。
2. **MR 触发路径与导入路径 key 不一致**：触发路径 key 基于本地 clone 目录、导入路径基于 `mrRepoId(projectId,iid)`，两者是**不同的历史条目**。本设计不合并两条历史（超出范围），仅保证各自都有 `store.mr` 可展示。若后续要「同 MR 合并为一条历史」需单独立项。
3. **`needConfirm` 窗口内 MR 元数据暂不落库**：确认后正式触发才写入 `store.mr`。这符合「仅新任务生效」；如要求「估算确认弹窗阶段就能在历史看到 MR」，需把落库提前到 `resolveMrRepo` 之后（会带来失败触发也留下空 store 的副作用，需权衡）。
4. **提炼 prompt 输出长度 500 字**为经验值，若线上发现背景信息被过度压缩，可上调 `MRBG_OUT_MAX`（受合并 2000 预算约束）。

---

## Part B · 任务分解

### 6. Required Packages

```
无新增 npm 依赖。
复用现有说明模型调用链：llm.llmChat → resolveLLM(settings) → 主模型。
成本计入该次评审，不新增模型配置。
```

### 7. 任务列表（按实现顺序）

> 说明：本任务是**既有运行系统的定向增强**，无新增配置文件/入口文件/依赖声明，故把「基础设施」角色折叠为 T01 的「后端数据契约 + 背景提炼地基」，其余任务都依赖它。

**T01 — 后端：MR 背景提炼模块 + trigger 落库/合并（数据契约地基）**
- **Source Files**：
  - `app/src/engine/mrbackground.js`（新增）
  - `app/src/trigger/trigger.js`（修改）
  - `app/test/mrbackground_test.js`（新增）
- **Dependencies**：无
- **Priority**：P0
- **内容**：新增 `mrbackground` 模块（`prepare` 提炼 + `assembleBackground` 合并 + 常量）；trigger.js 接线（`createMrBackgroundPreparer`、短路后提炼、`payload.intent` 合并、`payload.mrBackground`、`appendRun` 写 `store.mr`、`buildRunConfigSnapshot` 加 `mr`/`backgroundFromDescription`、`historyQuery.latest.mr`）；单测覆盖提炼成功/降级/合并预算裁剪。

**T02 — HTTP 历史字段 + 前端历史列表展示 title/author + 打开 MR**
- **Source Files**：
  - `app/src/http/api.js`（修改）
  - `app/public/app.js`（修改）
  - `app/public/styles.css`（修改）
- **Dependencies**：T01（端到端正确性依赖 `store.mr` 在触发路径落库；api.js/app.js 的字段渲染改动本身只读 `store.mr`）
- **Priority**：P0
- **内容**：`/api/history` items 的 `mr` 摘要补 `author`；前端 `openHistory` 渲染 MR title + `@author` + 「打开 MR」新窗口链接（`stopPropagation`）；补充相应 CSS。

### 8. Shared Knowledge（跨文件约定）

```
- store.mr 为唯一 MR 元数据容器（对象），不新增平铺 mrTitle/mrAuthor。
- author 一律取 mr.author（username），绝不用 assignee。
- 「打开 MR」的 href 一律用 store.mr.webUrl；无 webUrl 时不渲染链接。
- description 提炼：空/失败/输出「无」→ background=''，used=false，绝不阻断触发，降级为仅 intent。
- 背景合并方向固定：提炼背景在前、intent 在后；预算裁剪只裁背景、保证 intent 完整。
- payload.intent = 合并后的「改动背景」（引擎消费它，零改动）；payload.intentRaw/intentFile 保持用户原文不变（落库/agent ctx 不污染）。
- payload.mrBackground = 提炼原文（仅落库/审计用，不注入）。
- runConfig 标记 key：runConfig.mr = {iid,title,author}|null；runConfig.backgroundFromDescription = boolean。
- historyQuery.latest.mr 与 /api/history items[i].mr 都返回 {title,author,webUrl}（/api/history 额外保留 iid）。
- 仅新任务生效，不回填旧历史；engine 对 payload.intent 的 2000 硬上限不变。
- 测试运行方式：node app/test/mrbackground_test.js（镜像 intent_test.js 的 memArtifacts 模式）。
```

### 9. 任务依赖图

```mermaid
graph TD
    T01[T01 后端：mrbackground 模块 + trigger 落库/合并] --> T02[T02 HTTP 字段 + 前端历史展示]
```
