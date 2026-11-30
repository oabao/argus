# 验收点：API / MCP 外部触发（v2.16.0）

> 需求来源：`docs/API-MCP外部触发设计.md`（已冻结，10 条决策）。让外部系统（CI / 脚本 / AI Agent / IDE）通过 REST 或 MCP 复用现有评审引擎：触发「生成 AI 说明」「运行 AI 检查」，并查询任务状态 / 检查结果（阻塞性问题）/ 历史记录 + 配置快照。
>
> 用户视角 = **外部调用方**（不是网页点击者）。验收点写的是「外部调用 API/MCP 后应该发生什么」。

## 改动点

在不改变人点 UI 的前提下，把现有人工触发的「校验 + 估算 + 入队」提炼成触发服务层，REST 与 MCP 两个入口复用同一套核心逻辑。新增：`intentFile`（背景文件）、`idem`（幂等键）、MR 拉源码到本地、产物多版本、配置快照、并发可配、任务可见性。

## 形态矩阵

本功能无传统 UI 形态（窄屏/放大态不适用），但有对应的「接口行为形态」。同一语义需在每处都覆盖：

| 形态 | 在哪 | 需要覆盖 |
|---|---|---|
| 鉴权态：已登录（Bearer） | REST 触发/查询接口 | 是 |
| 鉴权态：未登录 | REST 触发/查询接口 | 是（401 needLogin） |
| 判定分支：成功入队 | triggerExplain / triggerFindings | 是 |
| 判定分支：幂等命中 / 复用 / 需确认 / KB 缺分支 / 已有任务 | triggerExplain / triggerFindings 的返回值 | 是（每分支一条） |
| 参数形态：repo+base+target | 触发接口 | 是 |
| 参数形态：mr（GitLab MR） | 触发接口 | 是（先拉源码） |
| 参数形态：key（16 位 hex，代替 repo+base+target） | 查询接口 | 是 |
| 空态：无产物 / 无任务 | 查询接口 | 是 |
| 等价性：REST 与 MCP 同一工具相同入参 → 相同结果 | 触发服务层 | 是 |

## 验收点

### A. 触发说明（triggerExplain / POST /api/generate / MCP review_trigger_explain）

| # | 用户期望 | 期望结果 |
|---|---|---|
| A1 | 传 repo+base+target 触发说明，repo 是合法 git 仓库 | 返回 `{jobId, key}` 并真正入队 generate 任务 |
| A2 | repo 不是 git 仓库（普通目录或不存在） | 400，明确「仓库无效」，不入队 |
| A3 | base/target 是非法 ref（如以 `-` 开头、或不存在） | 400，不入队，不执行 git 命令 |
| A4 | 传了 key 但与 (repo,base,target) 算出的 key 不一致 | 400，「key 与本次比对不匹配」 |
| A5 | 高成本（confirmNeeded）且未带 confirmCost | 返回 `{needConfirm:true, estimate}`，不入队 |
| A6 | 高成本但带了 `confirmCost:true` | 直接入队，返回 jobId |
| A7 | 同一 key 已有任务在跑，未带 replaceActive | 返回 `{activeJob}`，不叠跑 |
| A8 | 带 `replaceActive:true` 且已有任务 | 取消旧任务后重新入队 |
| A9 | 带 `intent`（≤2000 字文本） | 作为背景注入，正常入队 |
| A10 | 带 `intentFile`（dataDir/codeDir 内的合法文件路径） | 读取文件内容作为背景，正常入队 |
| A11 | 带 `intentFile`（dataDir/codeDir **之外**的路径，如 `/etc/passwd`） | 400，越界拒绝，不读文件 |
| A12 | `intent` 与 `intentFile` 同时给 | 以 intentFile 为准，并在快照留痕 |
| A13 | 带 `idem` 幂等键，首次触发 | 正常入队，记录该 idem |
| A14 | 同一 `idem` 再次触发（前次未结束或已完成未超期） | 返回 `{deduplicated:true, jobId, key}`，不重复执行 |
| A15 | 带 `mr:{projectId,iid}` 触发 | **先拉源码到本地**，再按本地仓库路径走完整流程（含 flowchart/journey/critic/viaAgent 可用） |

### B. 触发检查（triggerFindings / POST /api/findings/generate / MCP review_trigger_check）

| # | 用户期望 | 期望结果 |
|---|---|---|
| B1 | 传 repo+base+target 触发检查 | 返回 `{jobId, key}` 并入队 findings 任务 |
| B2 | 勾选 `tools.check`（指定模型/agent） | 按勾选的评审器执行（勾选就是勾选） |
| B3 | 带 `mode:single/parallel/agent` | 按对应模式选评审器 |
| B4 | 未配置任何可用模型或 agent | 400，明确提示 |
| B5 | 带 `mr:{projectId,iid}` 触发检查 | 先拉源码到本地，再走本地路径 |
| B6 | 带 `autoVerify` | 检查完自动复核证据不足的发现 |

### C. MR 拉源码（triggerExplain/triggerFindings 的 mr 模式共用前置）

| # | 用户期望 | 期望结果 |
|---|---|---|
| C1 | MR 项目源码本地尚不存在 | 用 `cloneRepo` 克隆到 codeDir 下（仅克隆空目录） |
| C2 | MR 项目源码本地已存在 | 用 `fetchRepo` 只拉更新，不改工作区 |
| C3 | 落点目录已存在且非空（非 git 仓库） | 409，绝不覆盖非空目录 |
| C4 | 克隆/拉取失败（网络/权限/分支不存在） | 502 + 人话化 git 错误（不裸抛堆栈、不泄露凭证） |
| C5 | 拉源码成功后 | `repo`=本地路径，`key=storeKey(本地repo, source, target)`（**不是**合成 mrRepoId） |
| C6 | 拉源码成功后 | flowchart/journey/critic/viaAgent **可用**（本地有源码） |

### D. 查询任务状态（GET /api/external/status / MCP review_job_status）

| # | 用户期望 | 期望结果 |
|---|---|---|
| D1 | 传 repo+base+target 查任务 | 算出 key，返回该 key 的任务列表 + 最新一条 `{status,done,error,progress}` |
| D2 | 传 16 位 hex key 查任务 | 同上（等价） |
| D3 | 该 key 无任何任务 | 返回空 `jobs:[]`、`latest:null`（不报错） |
| D4 | 任务有部分失败 | `latest` 带 `partial` / `failedPaths` / `failureSummary` |

### E. 查询检查结果（GET /api/external/findings / MCP review_findings）

| # | 用户期望 | 期望结果 |
|---|---|---|
| E1 | 查检查结果 | 返回 `{key, summary, blockers, findings}`，summary 含 total/bySeverity/open |
| E2 | 带 `severity=blocker` | 只回 blocker 及以上；`blockers` 便捷字段列出阻塞问题 |
| E3 | 带 `severity=major` | 只回 major 及以上（含 blocker） |
| E4 | 带 `status=draft/adopted/dismissed` | 按发现处置状态过滤 |
| E5 | 产物不存在（还没跑过检查） | 返回空（summary 全 0），不报错 |
| E6 | 每条发现带 `file`（从 contexts 回填文件路径） | findings 里的条目能定位到具体文件 |

### F. 查历史 + 配置快照（GET /api/external/history / MCP review_history）

| # | 用户期望 | 期望结果 |
|---|---|---|
| F1 | 查历史 | 返回 `{key, latest:{...runConfig...}, runs:[...]}` |
| F2 | `runConfig` 含本次用了哪些模型/agent（label/kind/id） | 能回答「当时用了哪些模型/agent」 |
| F3 | `runConfig` **不含密钥**（cfg 里的 baseUrl/token 等不落盘） | 快照里没有敏感字段 |
| F4 | `intent` 只落元信息（has/bytes/file），不落原文 | 快照里看不到背景原文 |
| F5 | 多次触发同一 repo+base+target | `runs[]` append 多条，cap 20；前端历史列表仍只显示一条（key 不变） |
| F6 | 历史列表（`/api/external/history`）带 `versions[]` | 能看到历史产物版本列表 |

### G. 产物多版本（maxVersions，FIFO）

| # | 用户期望 | 期望结果 |
|---|---|---|
| G1 | 重复触发（上次已有产物） | 触发前把当前 `<key>.json` 归档为 `<key>.v<ts>.json` |
| G2 | `reused` 短路（未真正运行） | 不归档新版本 |
| G3 | 版本数超过 `config.storage.maxVersions`（默认 10） | 先进先出删最老版本，滚动保留最近 N 个 |
| G4 | `GET /api/external/review-version?key=&version=` | 返回该版本完整产物（归一化） |
| G5 | 版本快照不覆盖最新产物读写口径 | `<key>.json` 仍是最新，现有 `/api/store` 等接口不受影响 |

### H. 鉴权与登录（复用现有账号）

| # | 用户期望 | 期望结果 |
|---|---|---|
| H1 | `POST /api/auth/login` 成功 | 响应体**追加 `token` 字段**（不只是 Set-Cookie） |
| H2 | 后续请求带 `Authorization: Bearer <token>` | 能通过鉴权（tokenOf 认 Bearer） |
| H3 | 未登录调触发接口 | 401 needLogin |
| H4 | 角色不足（如 developer 调 findings/generate） | 403 FORBIDDEN |
| H5 | 查询类接口（viewer） | 登录即可，无需更高角色 |

### I. 并发控制（L1 可配，L2/L3 现状）

| # | 用户期望 | 期望结果 |
|---|---|---|
| I1 | 不配 `queue.concurrency` | 默认 2（兼容现状） |
| I2 | 配 `config.queue.concurrency: N` | 全局同时在跑任务数上限 = N |
| I3 | 外部同时提交多个不同 key 任务 | 超出 concurrency 的排队等待（pending），不拒绝 |
| I4 | 同一 key 重复提交 | `activeJobOf` 防叠跑（不并跑） |

### J. MCP 服务（HTTP/SSE，与 REST 一一对应）

| # | 用户期望 | 期望结果 |
|---|---|---|
| J1 | MCP 响应对 `initialize` | 返回 `{protocolVersion, capabilities:{tools:{}}, serverInfo:{name:'argus',...}}` |
| J2 | MCP 响应对 `tools/list` | 列出 6+ 个 tool 及 inputSchema |
| J3 | `tools/call` 调 `review_trigger_explain` 传入与 REST 相同入参 | 得到与 REST 相同的 TriggerResult |
| J4 | `tools/call` 调 `review_findings` / `review_history` 等 | 得到与对应 REST 接口相同结果 |
| J5 | MCP 传参非法 / 工具不存在 | 返回 isError 结果，不崩溃 |

### K. 任务可见性（API 触发 vs 前端触发无区别）

| # | 用户期望 | 期望结果 |
|---|---|---|
| K1 | API/MCP 触发的任务 | 出现在现有任务列表 / 历史列表里，与前端触发无区别 |
| K2 | 触发来源可追溯 | 任务/产物带 `via` 标识（webhook 已有 `via:'webhook'` 先例），仅标识、不影响展示 |

## 明确不覆盖

- **走读旅程 / 审稿的独立外部触发入口**：本次只做「说明」「检查」两个触发入口；journey/critic 作为说明任务的收尾链式任务已透传，不单独提供 `trigger_journey`/`trigger_critic` 工具（需求只要求说明 + 检查）。
- **MCP stdio 传输**：已拍板「仅 HTTP/SSE」，stdio 列为后续可选项，不在本期实现。
- **`/api/history` 加过滤参数**：已拍板「不动旧接口」，历史查询统一走新增 `/api/external/history`。
- **全局 pending 上限 `queue.maxPending`（防刷 429）**：设计列为可选待办，非本期硬需求。
- **旧 MR 产物的 key 迁移**：设计 §13 列「一次性迁移」待办，属独立数据迁移任务，不在本次功能验收内（但实现时需记下此风险）。
- **回退接口 `review-restore` 的 UI 入口**：接口留了，前端「回退到历史版本」的按钮不在本次范围（设计标注「可选诉求」）。
- **团队模式 viewer 仓库白名单越界的具体断言**：单用户环境无法构造 viewer 被拒场景，权限由既有路由表保证，不重复测（与 history-delete 同口径）。
