# 追问读仓库 + 检查侧强制复核 —— 任务分解（工程师照此实现）

- 设计：`docs/design-ask-and-findings-agent.md`（下称「设计」，§ 指它）；决策演进见 `docs/design-agent-first-evaluation.md`（**历史记录，最终口径以设计为准**）
- 任务总数 **13**：后端 T01–T08（T08 为后端用例），前端 T09–T10，收尾 T11–T13。**后端先、前端后**。
- 执行顺序：`T01 → T02 → T03 → T04 → T05 → T08 → T09 → T10 → T11 → T12 → T13`（T06/T07 可与 T05 并行；T04 需 T02 定稿后开工）
- **已拍板口径（写死）**：① 复核强制开、无开关、无范围可选；② 顶层只有成立/不成立，`logic_passed` 是**非判定档**单列；③ **证据回路两分支**（agent 判非问题须模型认可；agent 判有问题则模型验证据充足），agent 出判定 ≤2 次 / 模型审 ≤2 次，定级辩论 1 轮（三者分开计数）；④ 无可用 agent → 照常发布 + **整份**标 + **逐条不标**；⑤ 断点续跑且**只持久化跑完整流程的条目**、续跑「接着做」不是「重跑」；⑥ 上限 20 / 同类合并默认关（均可配）；⑦ **「重新检查」默认跳过已有结论 + 显式勾选「全部重判」**。
- **排期**：`T01–T04`（`contract.js` / `verifyRound.js` / `verify.js` / `detector.js`）不碰 `api.js`、`trigger.js`、`server.js`，**可立刻开工**；`T05` 起动 `api.js`，必须等**多实例后端**合并；`T09/T10` 改 `app.js` findings 区段，必须等**多实例前端**合并。
- 每条任务写清「改哪个文件 / 改什么 / 完成判据」。判据可执行或可肉眼核对。
- 优先级：P0 = 缺了功能不成立；P1 = 体验缺口。

---

## 0. PRD P0 覆盖对照表（18 条 P0 / 20 个断言组，验收前逐条核）

> 规矩：每条 P0 必须同时点名「实现任务」与「断言 id」。只写在设计里、任务表没点名的，视为没做。
> 编号由 PM 给定（只增不改）：P0-1…P0-15 沿用，**P0-16 分 a/b，P0-17 分 a/b**，P0-18。

| P0 | 需求摘要 | 实现任务 | 断言 id |
|---|---|---|---|
| P0-1 | MR 追问必须 agent 读仓库 | T05 | `c49.P0-1` |
| P0-2 | 有 agent 但故障 = 失败；组合未含 agent = 合法降级需标注 | T05（后端）+ T10（前端错误态/标注） | `c49.P0-2`、`c48.P0-2` |
| P0-3 | 缺定位必须先进复核前回问，不得直接判不成立 | T02（`locatorOf/hasLocator`）+ T04（预检分支） | `verify_round_test.L1`（P0-3 专属）、`c50.P0-3` |
| P0-4 | 顶层只有成立/不成立；`logic_passed` 非判定档单列 | T01 + T02 | `contract_verify_test`、`c50.P0-4` |
| P0-5 | 缺信息回问，最多两轮 | T02 + T04 | `verify_round_test.L2`、`.L3`（P0-5 专属）、`c50.P0-5` |
| P0-6 | 不成立副文案 **4 类**（复核推翻 / 未定位 / 前提不可证 / 论证不成立），**其中「复核推翻」含 2 个子文案**（仓库中有反证 · 双方均认为不算问题），统计 5 档 | T01 + T02 + T09 | `verify_round_test`（**5 句文案两两不等**、类别仍是 4）、`c50.P0-6`（5 档可分读）、`c48.P0-6` |
| P0-7 | 复核失败是故障、不是判定；两层作用域 | T01 + T04 + T02 | `contract_verify_test`、`verify_forced_test`、`c50.P0-7a`（全部失败→H5+全页无「已复核」）、`c50.P0-7b`（不进成立/不成立/不丢弃） |
| P0-8 | 一律复核无开关；机器级 `no_agent` 整份标注 | T04 + T10 | `c50.P0-8`（发现全在+整份标+无判定字样+**不逐条标**）、T10 设置页无开关 |
| P0-9 | 「已复核」写进页头与 MR 评论 | T02（H1–H10）+ T06（`noteBody`）+ T09（页头） | `verify_round_test`（H1–H10 各一 + `C+Z+W=Y`）、`backlink_verify_test`、`c50.P0-9` |
| P0-10 | 状态文案固定、不许混用 | T01（枚举）+ T02（两张文案表）+ T09（渲染）+ T06（报告复用） | `c50.P0-10`（互换即红）、`c48.P0-10`、禁止词扫描四条 |
| P0-11 | 来源不可伪造 / 不补标 | T01 + T05 + T04 | `contract_verify_test`、`c50.P0-11` |
| P0-12 | agent 发现也须复核（≥2 交叉 / =1 模型审论证 / =0 `no_reviewer`） | T04 + T02 + T09 | `verify_forced_test`、`c50.P0-12.only_one_agent`、`c50.P0-12.no_agent_in_preset`、`c48.P0-12` |
| P0-13 | 结论外发保留核实状态与判定层 | T06 | `backlink_verify_test`、`c50.P0-13` |
| P0-14 | 不成立不删数据、可查可恢复 | T01 + T09 | `contract_verify_test`、`c48.P0-14`、`c50.P0-14` |
| P0-15 | 复核信息持久化往返 | T01 + T09 | `contract_verify_test.P0-15`（8 态 + `roundLog` + `rounds` + `skippedReason` + `noReviewerReason` + `severityAsk` 往返） |
| **P0-16a** | 数据层：结构不足不得判过；同源交叉不得宣称独立 | T01 + T02 + T04 | `c50.P0-16a` |
| **P0-16b** | 渲染层：论证已审不得冒充成立 | T09 | `c48.P0-16b` |
| **P0-17a** | 续跑不改写已判定；**`Y` 两段口径**（同一 diff 严格不变 / diff 变了只允许由新增条目解释） | T07 + T03 | `c50.P0-17a`（同一 diff 跑两次 `Y` 严格相等）、`c50.P0-17c`（推新提交后 `Y` 可增大，但同一 hunk 不得重复计入）、`verify_resume_test` |
| **P0-17b** | `failed` 优先重试（≤2）；`skipped(over_limit)` 纳入本轮 | T07 + T03 | `c50.P0-17b`、`verify_resume_test` |
| **P0-18** | 定级双方裁决：取低、分歧可见 | T02（判定纯逻辑）+ T04（辩论编排）+ T09（展示） | `c48.P0-18`、`verify_round_test.P0-18` |

**缺口自检**：18 条 P0 全部有实现任务与断言 id；多 P0 共用 T 号属正常（一个任务实现多条需求），但**每条 P0 必须有独立判据，不许写「实现以上」**。

---

## T01 数据契约：8 态 + 定级 + 续跑字段（P0）

| 项 | 内容 |
|---|---|
| 依赖 | 无 |
| 修改 | `app/src/core/contract.js`、`app/test/contract_verify_test.js`（新增）、`app/test/run_tests.js`（登记） |

**改什么**

1. `validateFinding().verification`：
   - `status` 8 值 `['confirmed','logic_passed','refuted','unlocated','premise_unverified','logic_gap','failed','skipped']`；**读兼容**旧 `['need_confirm','unverified']`；
   - **不得**新增第 9 个值表示「未尝试」（设计 §3.7）；
   - 新增 `layer`（`fact|logic|''`）、`crossSource`（`independent|same_source|''`）、`evidenceRef`（≤200）、`rounds`（夹紧 0|1|2，**缺省不写**）、`roundLog`（≤3 项，`round` 允许 `0`，`result` 允许 `'skipped_to_ask'`）、`skippedReason`（`over_limit|weak_structure`）、`groupId`；
   - `rule` 枚举新增 **`A-NOT-A-PROBLEM-AGREED`**（agent 判非问题 + 模型认可），旧值全部保留。
2. **新增 `severityAsk`**（设计 §3.3）：`agent/model{level,why}`、`debated`、`rounds`、`resolved`、`rule`（4 值）、`at`。`level` 白名单 4 值；`why≤300`。
3. `suppressed.reason`：**写** 4 值 `['refuted','unlocated','premise_unverified','logic_gap']`；**读**兼容 `unverified`（读到原样保留）；非法值落 `refuted`。
4. **新增 `meta.verifyRun` 归一**（设计 §3.5）：`runId/phase/produced/produceFailed/attempts/stats/interruptedBy` **+ `stage{stage,payload,at}`**（中间态）；`phase` 白名单 3 值、`stage.stage` 白名单 4 值。**与 `meta.verify` 是两个字段，不得合并**。
5. `findingsSummary()` 新增：`suppressedUnlocated/suppressedPremise/suppressedLogicGap/**suppressedNotAProblem**`、`verify.{8 档 + untested}`、`roundsTwo`、`severityDisagreed`。
6. 导出 `VERIFY_STATUS`、`SUPPRESS_REASON`、`VERIFY_REASON_TEXT`、`VERIFY_BADGE_TEXT`（两张文案表，唯一真源）。
7. **用例**：8 态 + `severityAsk` + `verifyRun` 全部往返（写入 → `JSON.parse(JSON.stringify())` → 读回字段全在值不变）；旧值读回原样；`logic_passed` 写入后 `suppressed===undefined`；`rounds` 缺省仍缺失；删任一枚举 → 往返用例变红。

**完成判据**：`node app/test/contract_verify_test.js` 全绿；`grep -n "need_confirm" app/src/core/contract.js` 只在读兼容行命中；两处新增字段（`severityAsk` / `verifyRun`）各有独立往返断言。

---

## T02 判定编排纯逻辑（8 态映射 + 预检 + 结构校验 + 定级 + 页头）（P0）

| 项 | 内容 |
|---|---|
| 依赖 | T01 |
| 新增 | `app/src/engine/verifyRound.js`、`app/test/verify_round_test.js` |
| 设计依据 | §3.3、§3.7、§4.1、§4.2、§4.4、§4.5、§7.2、§10 |

**改什么**（零 IO）

1. `locatorOf/hasLocator`（**P0-3 唯一实现点**，禁止在 detector 另写正则）。
2. `mapVerdictToTerminal`：`confirmed/refuted` 直通；`insufficient(R2)→NEEDS_EVIDENCE(前提未验证)`；`insufficient(R3)→NEEDS_EVIDENCE(证据不足)`；`R0-*` → **`failed`**；**非法出参一律 `failed`，绝不 `refuted`**。
3. `hasEvidenceChain(v)`：`evidenceRef` 非空 或 `commands` 含输出 → 否则 `confirmed/logic_passed/logic_gap` 一律降为 `failed('无证据链')`。
4. `hasArgumentStructure(f)`：`claim` + `evidence[]`(≥1 个 `文件:行`) + `steps[]`(≥1) 缺一 → 返回 false（→ `skipped(weak_structure)`，**P0-16a**）。
5. `buildAskPrompt(finding, gap)`：白名单构造 + `assertClean()`（`FORBIDDEN_ASK_RE` 命中即抛错）；函数签名**不接收 verdict**。
6. `parseAskReply`：全空或与上一轮相似度 ≥0.9 → `{replied:false}`。
7. **定级（P0-18 纯逻辑）**：`pickLower(a,b)`（`blocker>major>minor>info` 取更不严重）、`shouldDebate(a,b)`、`assembleSeverityAsk(...)` 产出 `severityAsk`（`rule` 4 值）；排序/统计按 `resolved`。
8. **证据回路映射（§4.2b）+ 副文案**：A 分支（模型认可 → `refuted(A-NOT-A-PROBLEM-AGREED)`；不认可 → 回 agent）、B 分支（证据充足 → 定级；不充足 → 再补）；`VERIFY_REASON_TEXT` 必须含 **5 句互不相等**的副文案，但**类别是 4 个**（「复核推翻」含 2 子文案）—— 断言要同时校验「5 句互异」与「类别 4 个」。
8b. **`rounds=0` 的渲染语义**：字段缺失 → 1 轮；**显式 0 → 「未发 agent 调用」**（不得渲染成 1 轮）。`roundLog` 的 `round:0` 渲染「复核前回问」。
9. `summarize(entries)`：算 `A/B/C/Z/W/D`；**`C=A+B`（变量名必须 `judged`，注释「不含失败」）**；**`C+Z+W===Y` 在此函数内 assert**。
10. `headerBranchOf(meta)`：**H1–H10 唯一实现点**，返回 `{branch,text,numbers,showAgentHelpLink,cta}`；`no_reviewer` 按 `noReviewerReason` 返回**两套 text + 两套 cta**；H5/H6/H7/H8 的 `numbers===null`。
11. 用例五矩阵：**预检 L1/L2/L3**（L1=P0-3；L2/L3=P0-5）、**状态机**（含 R2 次轮仍 R2→`premise_unverified`、R3→`unlocated`、模型说缺口→`NEEDS_EVIDENCE` 而非 `logic_gap`）、**证据回路两分支**（A：模型认可→`refuted(A-NOT-A-PROBLEM-AGREED)`；A：不认可→回 agent；B：充足→定级；B：不充足→再补；次数用尽→`unlocated`）、**副文案类别**（5 句互异但类别 4 个；①b 文案含「双方均认为不算问题」）、**定级**（一致/不一致取低/单方/fallback，`P0-18`）、**页头 H1–H10**（`C+Z+W=Y`、H5/H6/H7/H8 `numbers===null`、H6 link=true 且 H5 link=false、H7/H8 两套 cta 不同）。

**完成判据**：`node app/test/verify_round_test.js` 全绿；`grep -n "verdict" app/src/engine/verifyRound.js` 在 `buildAskPrompt` 内无命中；`grep -n "self_read" app/src/engine/verify*.js` **必须为空**；把 `mapVerdictToTerminal` 兜底改 `refuted` → 用例红；把 L3 改成仍跑一轮 agent → 用例红；把 H6 的 `showAgentHelpLink` 改 false → 用例红；把 `pickLower` 改成取高 → `P0-18` 用例红。

---

## T03 续跑判定纯逻辑（P0）

| 项 | 内容 |
|---|---|
| 依赖 | T01 |
| 新增 | `app/src/engine/verifyResume.js`、`app/test/verify_resume_test.js` |
| 设计依据 | §3.5、§4.6 |

**改什么**（零 IO）

1. `planResume(store, run)`：返回 `{ todoFiles[], todoFindings[], resumeAt[], retryFirst[], produced[], done }`，严格按设计 §4.6 的 9 种情形（含**半成品接着做**：`stage[k]` 有、finding 无终态 → 按 `stage` 从下一步继续，**不重跑 agent**）。
2. `shouldRetry(finding, attempts)`：`failed` 且 `tries < VERIFY_RETRY_MAX`；`skipped(over_limit)` 纳入；`skipped(weak_structure)` 不纳入。
3. `rebuildFromFindings(store)`：`verifyRun` 丢失时从 findings 重建 `produced/todoFindings`（**保证可重建**；中间态丢失退化为该条重跑，只损失效率）。
3b. `isComplete(finding)`：**只有 `verification` 与 `severityAsk` 同时存在才算「已完成」**（半成品不算，用户硬要求）。
4. `nextRunId()`、`phaseOf(run, jobState)`。
5. 用例：8 情形各一条；`tries` 达上限不再重试；**删掉 `verifyRun` 后 `planResume` 结果与不删一致**；`Y` 由 findings 现算（不读 `stats`）。

**完成判据**：`node app/test/verify_resume_test.js` 全绿；「删缓存可重建」用例存在且通过；`grep -n "stats\." app/src/engine/verifyResume.js` 只出现在「进度条」相关注释里（**统计不得从 stats 读**）。

---

## T04 强制复核编排：分派 + 预检 + 辩论 + 续跑接入（P0，最大的一条）

| 项 | 内容 |
|---|---|
| 依赖 | T01、T02、T03 |
| 修改 | `app/src/engine/detector.js`、`app/test/verify_forced_test.js`（新增）、`app/test/run_tests.js` |

**改什么**

1. **删门**：`detector.js:1024` → `if (!job.error)`；`payload.autoVerify` 不再参与判定。
2. **候选**：删 `lacksEvidence()`；候选 = 模型产出 且 `draft` 且无终态 `verification`（旧 `need_confirm/unverified` 视为历史，跳过不重核）。
3. **接入续跑**：调 `verifyResume.planResume()`，按 `todoFiles`（只重查这些文件）+ `retryFirst`（failed 优先）+ `todoFindings`（按严重度）。
4. **预检**：`hasLocator` 为假 → 先回问（`roundLog:0`），给不出 → `unlocated`（`rounds=0`，**不发 agent**）。
5. **结构校验（P0-16a）**：`hasArgumentStructure` 为假 → `skipped(weak_structure)`，**不送模型审逻辑**。
6. **复核方分派（P0-12）**：`agentCount>=2` → 交叉（A 的发现交 B，`crossSource` 按端点+模型比对）；`===1` 且有模型 → 模型审论证；`===1` 无模型 或 `===0` → 整份 `no_reviewer`（不逐条标）。
6b. **证据回路两分支（§4.2b，用户定稿）**：A 分支 agent 判「非问题」→ **必须交模型审**，模型认可才落 `refuted(A-NOT-A-PROBLEM-AGREED)`，不认可则回 agent 补证据；B 分支 agent 判「是问题」→ 模型验证据是否充足 → 充足进定级、不充足再补。计数：`agentJudgeCount<=2`、`modelReviewCount<=2`，用尽落 `unlocated`。
6c. **单条原子写**：`verification` + `severityAsk` + `f.severity` **在同一次 `mergeSave` 内**写入，且**只在该条走完整流程后**执行；`stage` 中间态写 `verifyRun`，**绝不**提前写终态。
7. **定级辩论编排（P0-18）**：`shouldDebate` → 1 轮（agent 事实 / 模型影响面）→ `assembleSeverityAsk`。
8. **落盘**：终态**立即** `mergeSave`；`meta.verify`（单值 state，按 6 态优先级写入时定序）；`meta.verifyRun`（批量）。
9. 用例：①模型发现全进复核；②agent 产出**不**进候选（`self_read` 已废弃，agent 发现也要复核）；③`adopted` 不核；④超上限 `skipped` 且计数正确；⑤`failed` 不进 A/B；⑥`rounds:2`；⑦取消后无 `verification`；⑧6 个 state 各一次（含 `job_error`/`no_agent` 时**零条目被写标记**）；⑨`failed===candidates` → H5；⑩`C+Z+W=Y`；⑪**续跑：第二次运行已判定条目 `verification` 逐字节不变**；⑫**续跑：`Y` 不翻倍**；⑬`failed` 优先重试且 `tries` 达 2 不再重试；⑭**首轮出现 `logic_gap` 视为缺陷**；⑮**A 分支模型不认可 → 必须回 agent，不得直接落 `refuted`**；⑯**半成品（只有 `stage` 无终态）在续跑时从下一步继续，且 `agentJudgeCount` 不清零**；⑰**同一 diff 续跑 `Y` 严格相等**；⑱**推新提交后 `Y` 可增大但同一 hunk 不重复计入**；⑲**`job_error` 命中时页头与 MR 评论都不得出现「无可用本地 agent」「没有第二方复核能力」「复核失败」任何一种**（排他）。

**完成判据**：`node app/test/verify_forced_test.js` 全绿；`grep -n "lacksEvidence\|payload.autoVerify" app/src/engine/detector.js` 无命中；`grep -c "MAX_ROUNDS = 2" app/src/engine/detector.js` 为 0（只从 verifyRound 引）；`no_agent`/`no_reviewer` 分支里搜不到 `f.verification =` 赋值；既有 `findings_fail_test.js`/`findings_mode_test.js`/`critic_test.js` 全绿。

---

## T05 追问与单条复核：真读仓库 + 故障即失败（P0-1/P0-2/P0-11）

| 项 | 内容 |
|---|---|
| 依赖 | T04（可并行，合并前 rebase） |
| 修改 | `app/src/http/api.js`（`withAgentRepo` 357、`/api/ask` 3800±、`/api/explain`、`/api/sel-explain`、`/api/findings/verify` 3260±）、`app/src/trigger/trigger.js`（`resolveMrRepo` + 导出 `prepareMrRepo` + `snapshot`）、`app/test/ask_readrepo_test.js`（新增） |
| ⚠️ | 动 `api.js`，**必须等多实例后端 T07 合并** |

**改什么**

1. `trigger.js`：`resolveMrRepo` 成功时由调用方写 `store.mr.localRepo` + `lastCommit`；新增导出 `prepareMrRepo(mr)`；`snapshot` 记 `verify:'forced'`。
2. `withAgentRepo`：本地仓库路径**逐字不变**；MR 产物用 `localRepo`（有效）→ 否则 `prepareMrRepo` 重准备并写回 → 再失败 `repo_prepare_failed`。
3. 三处追问接口：**故障 → 错误体**（`ASK_AGENT_UNAVAILABLE` + 原因 + `fixHint`），**不出答案**；组合无 agent → 正常答 + `readRepo:'model'` + 标注；落 `threads[]` 的 `readRepo/readRepoReason/files`；**旧条目不改写**。
4. `/api/findings/verify`：用同一套仓库准备；并发 409；返回 `verification` + `severityAsk`。
5. 用例：①MR 产物拿到 `localRepo`；②`localRepo` 失效 → `prepareMrRepo` 成功并写回；③准备失败 → `repo_prepare_failed`；④`agentEnabled=false` → `bridge_down`（**且不出答案**）；⑤本地仓库行为与改动前一致（回归）；⑥组合无 agent → 有标注的模型答案；⑦三处接口都带 `readRepo`。

**完成判据**：`node app/test/ask_readrepo_test.js` 全绿；`withAgentRepo` 里**不再有** `return fn(null)`（`grep` 确认）；把故障分支改回「模型答 + 标注」→ `c49.P0-2` 必须红。

---

## T06 外发：评论 / 报告 / 归档带核实状态与判定层（P0-9/P0-13）

| 项 | 内容 |
|---|---|
| 依赖 | T04 |
| 修改 | `app/src/gitlab/backlink.js`（`noteBody`）、`app/src/report/report.js`、`app/src/report/archive.js`、`app/test/backlink_verify_test.js`（新增） |

**改什么**

1. `noteBody`：结论区下固定一行——`ran` → `共 Y 条模型发现：已复核 C 条（成立 A / 不成立 B）· 复核失败 Z 条 · 未复核 W 条`；`no_agent`/`no_reviewer`/`job_error`/`canceled` → 各自一句；`no_model_findings` → 不输出。**长度受限时优先保留这一行**。
2. `report.js`：头部统计 + **「论证已审」单列** + 「判定不成立」分四类小节；未复核时头部明写且全文不出现「已复核」。
3. `archive.js`：保留 `meta.verify` / `meta.verifyRun` / `severityAsk`；**复用 report 的渲染，不自行拼串**（设计 §7.1 ⑥）。
4. 只读 `VERIFY_REASON_TEXT` / `VERIFY_BADGE_TEXT`，不硬编码中文状态字面量。
5. 用例：五态渲染各一；`no_agent` 时全文不含「已复核成立」；超长 body 时统计行仍在；报告含「论证已审」独立档。

**完成判据**：`node app/test/backlink_verify_test.js` 全绿；`tests/checks/c38-mr-desc-block.js` 全绿（描述区块行为不变）；`grep -n "待确认\|无法确认\|存疑\|已核实" app/src/gitlab/backlink.js app/src/report/report.js` 无命中（**服务端两处单独扫**）。

---

## T07 续跑接入的接线校验（P0-17）

| 项 | 内容 |
|---|---|
| 依赖 | T03、T04 |
| 修改 | `app/src/engine/detector.js`（仅续跑接线处）、`app/src/http/api.js`（读接口透出 `meta.verifyRun{phase,进度}`）、`app/test/verify_resume_test.js`（补集成用例） |
| 说明 | 与 T04 同一文件，但**只改续跑接线一处**；执行顺序 T04 → T07，避免冲突 |

**改什么**

1. detector 在候选计算前调 `planResume`，把 `todoFiles/retryFirst/todoFindings` 作为本轮输入；每完成一条更新 `produced/attempts`。
2. 终态**立即** `mergeSave`；`verifyRun` 每 N 条或 10s 批量（`updatedAt` 必更）。
3. 读接口透出 `resume:{runId, phase, producedCount, remainingCount, retriedCount}`。
4. 用例（集成）：①运行中断（假 agent 在第 3 条抛错）→ 已判定 2 条保留；②重启续跑 → **只处理剩余条目**，不重查已产出文件；③`failed` 条目本轮优先；④`Y` 与中断前一致（不翻倍）；⑤删 `verifyRun` 后行为一致。

**完成判据**：上述 5 条用例全绿；`c50.P0-17a` / `c50.P0-17b` 通过；手工验证：一次检查中断后续跑，页头显示「本轮补 X / 还差 Y」且 `共 Y 条` 不变。

---

## T08 后端用例与 coverage（P0）

| 项 | 内容 |
|---|---|
| 依赖 | T01–T07 |
| 新增 | `tests/checks/c49-ask-reads-repo.js`、`tests/checks/c50-findings-forced-verify.js` |
| 修改 | `tests/coverage.json`、`tests/run-all.js`（登记 2 个 check + 4 个新单测） |

**改什么**

1. `c49`（真实 HTTP）：`P0-1`（读仓库）/ `P0-2`（故障不出答案 + **输入仍在**；组合无 agent 有标注）。
2. `c50`：`P0-3`（缺定位不出现在结果且不直接判不成立）、`P0-4`（无「无法确认/待确认/存疑」；`logic_passed` 不计成立/不成立）、`P0-5`（「问了两轮」）、`P0-6`（**五类**可分别读出条数）、`P0-6b`（A 分支：模型不认可 → 不得落 `refuted`）、`P0-17c`（新提交后 `Y` 增大但无重复计数）、`P0-7a/b`、`P0-8`（无 agent：发现全在 + 整份标 + 无判定字样 + **不逐条标**）、`P0-9`（页头与评论同一句）、`P0-10`（三者文案互换即红；禁止词扫描四条）、`P0-11`（历史产物无补标）、`P0-12`（两子因 + 三路分派）、`P0-13`、`P0-14`、`P0-15`、`P0-16a`（结构不足必落 `weak_structure`；同源文案）、`P0-17a/b`。
3. `coverage.json`：`ACC-VF-01…ACC-VF-20`（对应 18 条 P0 + 2 个拆分组）。

**完成判据**：`node tests/run-all.js --fast` 全绿；`node tests/guards/g3-silent-catch.js` 不新增违规；`c49/c50` 单跑全绿；断言名带 P0 编号（`grep -c "P0-" tests/checks/c50-*.js` ≥ 18）。

---

## T09 前端：页头 / 8 徽标 / 已过滤四档 / 定级 / 续跑（P0）

| 项 | 内容 |
|---|---|
| 依赖 | T08 |
| 修改 | `app/public/app.js`、`index.html`、`styles.css` |
| ⚠️ | 改 `app.js` findings 区段，**等多实例前端合并** |

**改什么**

1. 页头 `renderVerifySummary`：调 `headerBranchOf` 下发的 `text`（前端不写文案）；H5/H6/H7/H8 不出数字行；`no_reviewer` 两个 CTA 分别指向「加模型」「加 agent」。
2. 8 徽标：`logic_passed` 文案固定 **`论证已审（事实未经第二方核验）`**，**不同色不同图标**、**不与 `confirmed` 相邻混排**、统计单列（**P0-16b**）；**轮次渲染**：缺失按 1 轮、**显式 `rounds=0` 渲染「未发 agent 调用」**。
3. 已过滤四档（反证/未定位/前提不可证/论证不成立）+ 一键恢复（恢复后 `verification`/`severityAsk` 仍在）。
4. **定级分歧**：卡片 `阻塞（双方定级不一致：agent major / 模型 blocker，已按较低级别呈现）` + 可展开双方原话（**P0-18**）。
5. 详情：`roundLog` 三行 + 证据链（`evidenceRef`、命令输出）。
6. **续跑进度**：「本轮补 X / 还差 Y / 上次失败 Z 已重试」。
7. 只读：viewer 不能触发复核（`disabled` + 原因）。

**完成判据**：`c48.P0-4/6/10/12/14/16b/18` 全绿；`no_agent`/`no_reviewer` 态页头出现对应句且**逐条无标记**；`logic_passed` 与 `confirmed` 颜色/图标不同且不相邻；H5 页面查不到「已复核」字样；窄屏 900×700 无横向溢出。

---

## T10 前端：追问错误态 / 删开关 / 进度（P0-2/P0-8）

| 项 | 内容 |
|---|---|
| 依赖 | T09 |
| 修改 | `app/public/app.js`、`index.html`、`styles.css` |

**改什么**

1. **删除**「复核证据不足」开关（`#autoVerify`，`app.js:3958`），换一行说明「检查完成后会用本地 agent 复核（不可关闭）；无可用 agent 时整份标注未复核」。
2. **追问错误态**：故障 → 显示原因 + 修法 + 「重试」按钮，**输入框内容不清空**（`c48.P0-2`）；组合无 agent → 黄条标注 `本次未读仓库，仅基于 diff 回答，可能有误（组合里没有本地 agent）`。
3. 三处追问（`/api/ask`、`/api/explain`、`/api/sel-explain`）用**同一个**渲染函数。
4. 检查确认窗加「本次会强制复核，预计多花约 N 分钟」。
5. 进度：复核阶段独立于「第 N/M 个文件」，含「第 2 轮：等模型补证据」。

**完成判据**：`grep -n "复核证据不足" app/public/app.js app/public/index.html` 无命中；故障后输入框内容仍存在（`c48.P0-2`）；三处追问共用同一渲染函数（`grep -c "askDegradeNote"` 调用点 = 3 或经同一包装）。

---

## T11 合并同类复核（P1-5，默认关）

| 项 | 内容 |
|---|---|
| 依赖 | T04 |
| 修改 | `app/src/engine/verifyRound.js`（`groupFindings`）、`app/src/engine/detector.js`（分组后共享一次取证）、`app/test/verify_round_test.js` |
| 开关 | `config.verify.groupSimilar`，默认 **false** |

**改什么**：同 `文件+符号+标题相似度≥0.9` 聚合 → 一次取证 → 组内各自独立 `verification`（带同一 `groupId`）；**与续跑交互**：组内部分完成时只补未完成的（不能因为一条已判就跳过整组）。

**完成判据**：开关关时行为与 T04 完全一致（回归通过）；开关开时 5 条同因只发起 1 次调用，5 条各有独立 `verification`；组内完成 2 条、中断后续跑只补 3 条。

---

## T12 文档 + 发版件

| 项 | 内容 |
|---|---|
| 依赖 | T09、T10 |
| 修改 | `app/public/docs/05-AI评审发现.md`、`03-AI说明.md`、`11-常见问题排查.md`、`index.json`（只改 desc）、`app/test/docs_check.js`、`VERSION` |

**改什么**

1. 05 五节：强制复核（不可关）/ 两轮与四种不成立 / 8 种状态与固定文案 / 已过滤与恢复 / **续跑与定级**。
2. 03：「怎么看出这次读没读仓库」+ 故障即失败（输入保留）+ 组合无 agent 的标注。
3. 11：5 条排查（桥接没起 / 复核失败 / 两轮未定位 / 历史产物未复核 / **续跑后数字没变**）。
4. `docs_check.js` `FEATURES` 追加：`['强制复核']`、`['两轮复核']`、`['两轮复核仍未定位到具体代码']`、`['两轮复核仍未证实它依赖的前提']`、`['论证不成立']`、`['论证已复核（事实未经第二方核验）']`、`['未复核（复核失败）']`、`['未复核（无可用本地 agent）']`、`['本次未读仓库']`、`['已读仓库（本地 agent）']`、`['已过滤']`、`['断点续跑']`、`['双方定级不一致']`。**禁止**加 `['无法确认']`/`['待确认']`/`['存疑']`。
5. `VERSION` 升位；跑全量 `run-all` 出报告，过 `g4-release-gate`。

**完成判据**：`node app/test/docs_check.js` 全绿；`node tests/run-all.js` 全绿并写出 `latest.json`；`node tests/guards/g4-release-gate.js` 通过。

---

## T13 与多实例 PRD 的交叉回归

| 项 | 内容 |
|---|---|
| 依赖 | T08、T12，以及多实例 T10 |
| 修改 | `tests/checks/c49-ask-reads-repo.js`、`tests/checks/c50-findings-forced-verify.js`（各加 1 节）、`tests/coverage.json` |

**验什么**
1. MR 产物同时带 `instanceId` 与 `localRepo` → 读回两者都在。
2. 多实例下追问：用 A 实例的产物追问 → 用 A 的 client **且**读 A 的本地目录。
3. webhook 自动评审链路：`meta.verify.state==='ran'` + 回写评论含复核统计。
4. **续跑 × 多实例**：A 实例的检查中断后续跑，不会串到 B 实例的产物。

**完成判据**：4 条各有断言名；`node tests/run-all.js --fast` 全绿。

---

## 依赖图

```mermaid
graph TD
    T01[T01 数据契约 8态+定级+续跑字段] --> T02[T02 判定编排纯逻辑+页头]
    T01 --> T03[T03 续跑判定纯逻辑]
    T02 --> T04[T04 强制复核编排(最大)]
    T03 --> T04
    T04 --> T05[T05 追问读仓库+故障即失败]
    T04 --> T06[T06 外发评论/报告/归档]
    T03 --> T07[T07 续跑接线校验]
    T04 --> T07
    T01 --> T08[T08 后端用例+coverage]
    T02 --> T08
    T04 --> T08
    T05 --> T08
    T06 --> T08
    T07 --> T08
    T08 --> T09[T09 前端 页头/8徽标/已过滤/定级/续跑]
    T09 --> T10[T10 前端 追问错误态+删开关]
    T04 --> T11[T11 合并同类复核 P1]
    T09 --> T12[T12 文档+发版件]
    T10 --> T12
    T08 --> T13[T13 多实例交叉回归]
    T12 --> T13
```

## 并行与冲突建议

- **T01–T04 / T07 可立刻开工**（只动 `contract.js` / `verifyRound.js` / `verifyResume.js` / `verify.js` / `detector.js`）。
- **T05 必须等多实例后端 T07 合并**；**T09/T10 必须等多实例前端合并**。
- T04 与 T07 同文件（`detector.js`）：**串行**（T04 先），T07 只改续跑接线一处。
- T02 与 T11 同文件（`verifyRound.js`）：**串行**。
