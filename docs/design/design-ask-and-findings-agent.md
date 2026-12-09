# 追问读仓库 + 检查侧强制复核（含 agent 产事实 / 模型审表达 / 断点续跑 / 定级双方裁决）—— 系统设计

| 项 | 内容 |
|---|---|
| 需求来源 | `tests/acceptance/ask-and-findings-agent.md`（PRD，**P0 18 条 / 20 个断言组**） |
| 决策演进 | `docs/design-agent-first-evaluation.md` 为**历史决策记录**（含四轮修订 §7–§10）；**最终口径以本文为准** |
| 形态 | 现有「智鉴 Argus」增量：Node 零依赖 HTTP 服务 + 原生 JS 单文件前端 |
| 同期另一个 PRD | `gitlab-multi-instances.md`（见 `docs/design-gitlab-multi-instances.md`），交叉点见 §12 |
| 口径 | 用户可见行为写成可直接断言的句子；不写「大概/可能」；假设集中在 §13 |

---

## 0. 结论摘要（17 条）

1. **agent 产事实、模型审表达**：说明/检查/旅程只要有 agent 就让 agent 产；模型只产「表达意见」或「审论证」，**不产正文、不判事实**。
2. **复核方按 agent 数分派**：≥2 agent → 交叉复核（A 的发现给 B 核）＋ 模型汇总；=1 agent → 模型审论证（**只能判论证、不能判事实**）；=0 agent → 整份 `no_reviewer`。
3. **8 个 `verification.status`**：`confirmed` / `logic_passed` / `refuted` / `unlocated` / `premise_unverified` / `logic_gap` / `failed` / `skipped`。**「字段缺失」= 未尝试**，不是第 9 个枚举值。
4. **顶层只有「成立 / 不成立」两种判定**；`logic_passed` 是**非判定档**（论证已审、事实未经第二方核验），不进成立/不成立/失败，页头单列。
5. **`logic_gap` 首轮不得落**：流程是「模型说有漏洞 → agent 查证据 → 证据不成立则 `refuted`／证据成立但模型复判不能支撑 → 才 `logic_gap`」。中间态 `NEEDS_EVIDENCE` 只存内存。
6. **整份 state 6 个且是单值**：`job_error → no_agent → no_reviewer → no_model_findings → canceled → ran`，**写入时定序**，前端不许再排序。
7. **`no_agent`（机器级）与 `no_reviewer`（组合级）不合并**：前者「去开启 agent」，后者「去改组合」，CTA 不同。
8. **断点续跑**：产出层按文件续、复核层按条目续、`failed` 优先重试（≤2 次）、`skipped(over_limit)` 纳入本轮、**已判定条目一个字不改写**、`Y` 不因续跑变大。
9. **真相只有一个**：结论在 `finding.verification`、定级在 `finding.severityAsk`；`meta.verifyRun` 只是**可重建的索引缓存**（删掉后行为应一致）。
10. **证据链随结论持久化**：终态必须带 ≥1 个可核对位置（`文件:行` 或命令输出），否则**不得落 `confirmed`/`logic_passed`/`logic_gap`**，只能落 `failed`（「无证据链」）。
11. **定级双方裁决**：agent 与模型各提级别 + 理由；不一致辩 1 轮（只给依据不给级别）；辩不拢**取低**；**分歧必须可见**。
12. **追问：有 agent 但故障 = 失败不产出**（不是降级标注）；**组合本来没 agent = 合法降级 + 标注**；两者不得共用一句。追问失败时**问题原文留在输入框可重试**，且失败只限这一次追问。
13. **文案只有两张真源表**：`VERIFY_REASON_TEXT` / `VERIFY_BADGE_TEXT`，**六处消费点**（页头/徽标/已过滤/MR 评论/报告/归档）全部从它们取值。
14. **历史产物不补标**：旧 `need_confirm`/`unverified` 一律渲染「未复核（旧版本复核未得结论）」，不重跑、不改写。
15. **证据回路两分支（防 agent 误杀/漏杀）**：agent 判「**非问题**」→ **必须模型认可**才算 `refuted`（模型不认可则回 agent 补证据）；agent 判「**是问题**」→ 模型验证据是否充足 → 充足进入定级协商、不充足再让 agent 补（上限见 §4.7）。
16. **单条落盘原子性**：`verification` + `severityAsk` + `f.severity` **只在该条走完整流程（含定级协商）后一次性写入**；半成品只存在于 `verifyRun.stage`（**可丢、永不视为已完成**）；续跑要「**接着做**」而不是「重跑」。
17. **「重新检查」= 默认跳过已有结论 + 显式勾选「全部重判」**（勾选需二次确认；本期一并交付，无需再问用户）。

---

## 1. 现状核对（工程师先看这张表）

| # | 能力 | 现状事实 | 本期动作 |
|---|---|---|---|
| C1 | 复核编排 | `detector.js:1078 autoVerifyFindings`：agent 搜证据 → `verify.js` 规则判定 → 过滤标 `suppressed` | **在它旁边扩**（不加第二套循环/上限） |
| C2 | 复核入口 | `detector.js:1024` `if (payload.autoVerify && !job.error)`；webhook 从不传 → 自动链从不复核 | 删门（一律复核） |
| C3 | 复核范围 | `detector.js:1071 lacksEvidence()` 只核"证据不足"的 | 删门槛；改为「所有模型发现」+ **定位预检**（P0-3） |
| C4 | 判定规则 | `verify.js:105 judgeByRule`：R1→refuted / R2→need_confirm / R3→unverified / R4→confirmed | **规则语义不动**，只改出参名（→`insufficient`）与终态映射 |
| C5 | 复核失败 | `detector.js:1114` catch 后 `continue`，**发现上不留标记** | 写 `status='failed'`（与"未尝试"严格区分） |
| C6 | 过滤记录 | `suppressed.reason` 白名单 `['refuted','unverified']` | 改 4 值，**读兼容旧 `unverified`** |
| C7 | 追问读仓库 | `api.js:357 withAgentRepo` 对 `gitlab-mr:` 直接 `fn(null)` | MR 产物用 `store.mr.localRepo`（§5.1） |
| C8 | 追问降级 | 现为「模型答 + 内部 warning」 | 改「故障 = 失败不产出」(§5.2) + 「组合无 agent = 合法标注」(§5.3) |
| C9 | 说明链路 | `explainer.js` 多生成器**逐处择优**（模型当裁判） | 改「agent 写 → 模型出意见 → agent 重写」(P1) |
| C10 | 审稿 | `critic.js:144 useAgent = agentEnabled` | 反向：模型审可读性 + `factDoubt` 触发 agent 核 claim (P2) |
| C11 | 外发 | `backlink.noteBody` / `report.js` / `archive.js` | 增复核统计 + 判定层 + 「论证已审」单列 |
| C12 | 续跑 | 说明侧有 `payload.remaining`；**检查侧没有** | 新增 `meta.verifyRun` + 续跑判定表（§4.6） |

---

## 2. 文件清单

### 2.1 新增

| 文件 | 职责 | 约行数 |
|---|---|---|
| `app/src/engine/verifyRound.js` | 出参→终态映射、定位预检、结构校验、**定级取低与辩论判定**、页头 H1–H10、统计汇总；零 IO | 340 |
| `app/src/engine/verifyResume.js` | **续跑判定**：起点计算、优先级排序（failed 优先）、`attempts` 记账、`produceFailed`；零 IO | 180 |
| `app/src/engine/polisher.js` | 说明链路「意见 → 重写」：模型出意见、agent 重写、**事实项不低于重写前**校验（P1） | 200 |
| `app/test/verify_round_test.js` | 预检 L1/L2/L3 + 状态机 + 定级 + 页头 H1–H10 | 380 |
| `app/test/verify_resume_test.js` | 续跑 8 情形 + `attempts` 上限 + 删缓存可重建 | 240 |
| `app/test/ask_readrepo_test.js` | MR 分支 + 故障=失败 + 组合无 agent 合法 | 240 |
| `tests/checks/c49-ask-reads-repo.js` | 端到端：读仓库 / 故障 / 合法降级 | 280 |
| `tests/checks/c50-findings-forced-verify.js` | 端到端：强制复核 / 8 态 / 页头 / 续跑 / 定级 | 340 |

### 2.2 修改

| 文件 | 改什么 |
|---|---|
| `app/src/core/contract.js` | `verification` 8 态 + `roundLog/rounds/skippedReason/groupId/layer/crossSource/evidenceRef`；**新增 `severityAsk`**；**新增 `meta.verifyRun` 归一**；`suppressed.reason` 4 值；`findingsSummary` 新计数；导出 `VERIFY_REASON_TEXT`/`VERIFY_BADGE_TEXT` |
| `app/src/engine/detector.js` | 删 `payload.autoVerify` 门与 `lacksEvidence`；候选=模型发现+预检；复核方分派；定级辩论编排；**续跑接入**；落 `meta.verify` + `meta.verifyRun` |
| `app/src/engine/verify.js` | 输出枚举 `need_confirm`→`insufficient`；兜底改 `insufficient`+`badShape`；`buildChallengePrompt` 支持 `locator`；**新增「只审论证」提示词** |
| `app/src/http/api.js` | `withAgentRepo` MR 分支；三处追问改「故障=失败」；`/api/findings/verify`；`act` 不触碰 `verification/severityAsk`；读接口透出新统计与续跑态 |
| `app/src/trigger/trigger.js` | MR 克隆目录落 `store.mr.localRepo` + `lastCommit`；导出 `prepareMrRepo`；`snapshot` 记 `verify:'forced'` |
| `app/src/gitlab/backlink.js` | `noteBody` 增复核统计行 + 判定层；只读两张文案表 |
| `app/src/report/report.js`、`archive.js` | 头部统计 + 「论证已审」单列 + 「判定不成立」分四类；归档保留三个新字段 |
| `app/src/engine/explainer.js`、`explainpick.js`、`critic.js` | **P1/P2**：择优→意见-重写；审稿反向 + `factDoubt` |
| `app/public/app.js`、`index.html`、`styles.css` | 页头 H1–H10、8 徽标、已过滤四档+恢复、`no_reviewer` 双 CTA、定级分歧、续跑进度、追问错误态、删复核开关 |
| `app/public/docs/05-AI评审发现.md`、`03-AI说明.md`、`11-常见问题排查.md`、`index.json`、`app/test/docs_check.js`、`VERSION` | 文档与发版件 |

---

## 3. 数据模型

### 3.1 `finding.verification`（唯一判定承载处，8 态）

```js
verification = {
  status: 'confirmed'|'logic_passed'|'refuted'|'unlocated'|'premise_unverified'|'logic_gap'|'failed'|'skipped',
  layer:  'fact'|'logic'|'',            // 判定层
  rule:   'R1-COUNTER-HIT'|'R2-PREMISE-UNVERIFIED'|'R3-NO-EVIDENCE'|'R4'
        | 'R0-PARSE-FAIL'|'R0-FINDER-ERROR'|'L1-SUPPORTED'|'L2-UNSUPPORTED'
        | 'A-NOT-A-PROBLEM-AGREED'   // agent 判非问题 + 模型认可（防 agent 误杀）
  note, rounds: 0|1|2, roundLog: [ { round:0|1|2, gap, askedFor, replied, result } ],  // ≤3
  originalSeverity, finalSeverity,
  verifier: { type:'agent'|'model', name },
  crossSource: 'independent'|'same_source'|'',
  judgedBy, facts, premises, counter, support, commands,
  evidenceRef: 'src/api/user.js:42 · grep 判空',
  error, skippedReason: 'over_limit'|'weak_structure', groupId, verifiedAt, ms
}
```

| status | 判定层 | 谁能判 | 用户文案（固定） | 进 `suppressed` | 呈现 |
|---|---|---|---|---|---|
| `confirmed` | 事实+论证 | 交叉 agent（仓库）+ 模型汇总无异议 | `已复核成立（另一 agent 读仓库核实）`（同源：`（同源 agent 交叉核对，非独立核验）`） | 否 | 列表 |
| `logic_passed` | **仅论证** | 模型（单 agent） | `论证已审（事实未经第二方核验）` | 否 | **列表，独立视觉** |
| `refuted`（`rule='A-NOT-A-PROBLEM-AGREED'`） | 判定共识 | agent 判「非问题」**且模型认可** | `判定不成立：复核判定为非问题（agent 判定非问题，模型已认可）` | **是** | 已过滤 |
| `refuted`（其它 rule 如 `R1-COUNTER-HIT`） | 事实 | 交叉 agent 找到反例证据 | `判定不成立：仓库中有反证：<文件:行>` | **是** | 已过滤 |
| `unlocated` | 事实 | 两轮无证据 | `判定不成立：两轮复核仍未定位到具体代码` | **是** | 已过滤 |
| `premise_unverified` | 事实 | 定位到但前提不可证 | `判定不成立：两轮复核仍未证实它依赖的前提：<前提>` | **是** | 已过滤 |
| `logic_gap` | 论证 | 模型，**补证据后复判仍不支撑** | `判定不成立：论证不成立（<缺口>）` | **是** | 已过滤 |
| `failed` | — | 技术 | `未复核（复核失败）：<原因>` | 否 | 列表 |
| `skipped` | — | 预算/结构 | `未复核（超出单次上限）` / `未复核（论证结构不足）` | 否 | 列表 |
| 字段缺失 | — | — | 整份级说明（§3.7） | 否 | 列表 |

**「判定不成立」的 4 类副文案（P0-6，类别数稳定为 4；**① 含两个子文案**）**

| # | 类别 | 子文案（互不替代） | status + rule | 层 |
|---|---|---|---|---|
| ① | **复核推翻** | ①a `仓库中有反证：<文件:行>` | `refuted` + `R1-COUNTER-HIT` | 事实 |
| ① | 复核推翻 | ①b `双方均认为不算问题（agent 判定非问题，模型已认可）` | `refuted` + `A-NOT-A-PROBLEM-AGREED` | 判定共识 |
| ② | 未定位 | `两轮复核仍未定位到具体代码` | `unlocated` | 事实 |
| ③ | 前提不可证 | `两轮复核仍未证实它依赖的前提：<前提>` | `premise_unverified` | 事实 |
| ④ | 论证不成立 | `论证不成立（<缺口>）` | `logic_gap` | 论证 |

> **类别 ① 的名字必须是「复核推翻」，不能叫「仓库中有反证」** —— ①b 的情形里仓库可能根本没有反证（是 agent 判定 + 模型认可"不算问题"）。若把 ①b 塞进一个叫"仓库中有反证"的类别里，就重演了我们已否掉的「论证不成立塞进反证」那类语义错配。
>
> **统计五档**（类别 4 个、统计 5 档，两者不矛盾）：`suppressedRefuted`(①a) / **`suppressedNotAProblem`(①b)** / `suppressedUnlocated`(②) / `suppressedPremise`(③) / `suppressedLogicGap`(④)。类别数给 QA 数文案用，统计档给"模型爱夸大还是爱编依据"的分析用。

**硬规则**
1. `logic_passed` 是**非判定档**：不进 A（成立）、不进 B（不成立）、不进 Z（失败）。
2. **证据链校验**：落 `confirmed`/`logic_passed`/`logic_gap` 前必须 ≥1 个可核对位置（`evidenceRef` 非空或 `commands` 含输出），否则落 `failed`（`error:'无证据链'`）。
3. **`logic_gap` 首轮不得落**：必须走完「模型提缺口 → agent 补证据 → 模型复判仍不支撑」。
4. **`rounds` 的「0」有两种含义，不得压成一个**：
   - **字段缺失** → 按 **1 轮**渲染（历史产物与只跑一轮的正常条目都没有该字段）；
   - **显式 `rounds=0`** → 渲染为 **`未发 agent 调用`**（L3 预检没过、`skipped`、`failed`）。
   > 若把显式 0 也渲染成"1 轮"，用户会以为 agent 查过一轮才判死 —— 这正是 P0-3 要挡的错觉。

### 3.2 `finding.suppressed`（呈现层，不是判定）

```js
suppressed = { by:'auto-verify', reason:'refuted'|'unlocated'|'premise_unverified'|'logic_gap', rule, note, at }
```
只由上述四种判定产生；`failed`/`skipped`/缺失**永不**写；读兼容历史 `'unverified'`（渲染 `未locating…（旧版本）`），**禁止**新写。

### 3.3 `finding.severityAsk`（定级双方裁决）

```js
severityAsk = {
  agent: { level:'blocker'|'major'|'minor'|'info', why:'≤300' },
  model: { level, why },
  debated: true, rounds: 1,
  resolved: 'major',
  rule: 'both_agree'|'lower_wins'|'single_source'|'single_source_fallback',
  at
}
```
- `f.severity` 仍是最终展示值（= `resolved`；人工覆盖取人工值）→ **既有代码零改动**。
- **取低**：`blocker > major > minor > info`，取更不严重的（不一致时夸大 = 误伤）。
- **分歧必须可见**；**「定级不一致」不是复核状态**，不得新增第 9 个 status。
- **排序与统计按 `resolved`（取低后）**；`summary.severityDisagreed` 单独统计「定级不一致」条数。

### 3.4 `store.meta.verify`（整份展示态，**单值**）

```js
meta.verify = {
  state: 'ran'|'no_agent'|'no_reviewer'|'no_model_findings'|'canceled'|'job_error',
  noReviewerReason: 'only_one_agent'|'no_agent_in_preset'|'',
  at, limit, participants:{models:[],agents:[]},
  candidates, attempted, confirmed, refuted, unlocated, premiseUnverified,
  logicPassed, logicGap, failed, skippedOverLimit, roundTwo,
  notAttemptedReason, jobError, elapsedMs
}
```

**state 优先级（写入时定序，落盘只有一个值，前端不得再排序）**

| 序 | state | 何时 | 页头 | CTA |
|---|---|---|---|---|
| 1 | `job_error` | 检查本身整体出错 | `本次检查未成功，未做复核（<原因>）` | 无（改什么都没用，要先修检查） |
| 2 | `no_agent` | **机器级**无可用 agent | `未复核（无可用本地 agent）` | 开启 agent |
| 3 | `no_reviewer` | 组合缺第二方（两子因） | §7.2 H7/H8 两套 | 加模型 / 加 agent |
| 4 | `no_model_findings` | 模型 0 条发现 | `无模型发现，无需复核` | 无 |
| 5 | `canceled` | 用户取消 | `复核被取消（已完成 C 条）` | 无 |
| 6 | `ran` | 其余 | 三数并列主句（§7.2 H1） | 无 |

> **`job_error` 命中时，页头与 MR 评论都不得出现「无可用本地 agent」「没有第二方复核能力」「复核失败」任何一种** —— 它排第一，且三者的 CTA 是"去改配置/改组合/等重试"，而 `job_error` 的 CTA 是"先看检查为什么失败"。混着显示会让用户去改错的地方。

### 3.5 `store.meta.verifyRun`（续跑索引，**可重建缓存**）

```js
meta.verifyRun = {
  runId:'vr_<ts>_<6hex>', phase:'running'|'paused'|'done',
  startedAt, updatedAt,
  plan:{files:[],totalFiles}, produced:['a.js'], produceFailed:[{file,reason}],
  attempts:{'<hid>#<idx>':{tries,lastError,lastAt}},
  stage:{ '<hid>#<idx>':{ stage:'produced'|'agent_checked'|'model_reviewed'|'severity_done',
                          payload:{ agentSays:'not_a_problem'|'is_problem', evidence, gap, severityDraft },
                          at } },
  stats:{ /* 与 meta.verify 同构，仅进度条用 */ },
  interruptedBy:''|'canceled'|'agent_down'|'process_restart'
}
```
**硬约束（5 条）**
1. 真相在 findings；`verifyRun` 删掉后行为必须一致（只是要重做中间态，不影响正确性）。
2. `phase` 与 `meta.verify.state` 不同字段不同语义，**禁止合并**。
3. **只有走完整流程（含定级协商结束）的条目才算「已完成」**；**半成品只存在于 `stage`，绝不写终态、绝不计入已完成**（用户硬要求）。
4. **单条终态一次性原子写**：`verification` + `severityAsk` + `f.severity` 在同一次 `mergeSave` 内落盘；**不允许**先写 `verification` 再补 `severityAsk`（否则崩溃会留下「有结论没定级」的半成品）。
5. `produced / stage / attempts / stats` 可每 N 条或 10s 批量写（丢了只需重做中间态）。

### 3.6 `findingsSummary()` 新增计数

```js
{
  total, bySeverity, open, adopted, dismissed, all, suppressed, suppressedAll,   // 既有
  suppressedRefuted, suppressedUnlocated, suppressedPremise, suppressedLogicGap, // 新
  verify:{ confirmed, logicPassed, refuted, unlocated, premiseUnverified,
           logicGap, failed, skipped, untested },                                // 新
  roundsTwo, severityDisagreed                                                    // 新
}
```
suppressed 条目**不计入** `total/bySeverity`（既有口径），但**计入** `verify.*`；`untested` 仅诊断。

### 3.7 枚举 → 文案映射（唯一一份）+ 历史渲染

| # | 来源 | 文案 | 何时产生 |
|---|---|---|---|
| 1 | `confirmed` | `已复核成立（另一 agent 读仓库核实）` | ≥2 agent 交叉通过 |
| 2 | `logic_passed` | `论证已审（事实未经第二方核验）` | 单 agent 模型审论证通过 |
| 3 | `refuted` | `判定不成立：仓库中有反证：<文件:行>` | 交叉 agent 找到反例 |
| 4 | `unlocated` | `判定不成立：两轮复核仍未定位到具体代码` | 两轮仍无证据 |
| 5 | `premise_unverified` | `判定不成立：两轮复核仍未证实它依赖的前提：<前提>` | 定位到但前提不可证 |
| 6 | `logic_gap` | `判定不成立：论证不成立（<缺口>）` | 补证据后复判仍不支撑 |
| 7 | `failed` | `未复核（复核失败）：<原因>` | R0/异常/超时 |
| 8 | `skipped(over_limit)` | `未复核（超出单次上限）` | 候选 > 上限 |
| 9 | `skipped(weak_structure)` | `未复核（论证结构不足）` | 缺 `claim/evidence[]/steps[]` |
| 10 | **字段缺失** | 整份级说明、逐条不标 | `no_agent`/`no_reviewer`/`job_error`/取消未完成/历史产物 |

> **禁止**把「未尝试」做成第 9 个枚举值 —— 那等于给历史产物补标（P0-11）。**「没有字段」才是「当初没有这个机制」的唯一忠实表达。**
> **反向指认**：看到「论证结构不足」不要去找 `no_reviewer`，它在 `skipped(weak_structure)` 里。

**历史数据（P0-11，不许例外）**：`need_confirm`/`unverified` → `未复核（旧版本复核未得结论）`；`suppressed.reason='unverified'` → `已过滤：搜不到证据支撑（旧版本判定）`；无 `meta.verify` + 无 `verification` → 整份「旧版本复核未得结论」；任何历史值不出现「待确认/无法确认/存疑/已核实」。

---

## 4. 判定编排

### 4.1 状态机

```mermaid
stateDiagram-v2
    [*] --> 候选
    候选 --> 不适用: detectedBy 非本轮模型 / 已有终态 verification
    候选 --> 超上限: 候选数 > VERIFY_LIMIT
    候选 --> 预检
    预检 --> NEEDS_EVIDENCE: L2/L3 无定位（先回问；L3 给不出 → 不跑 agent）
    预检 --> AGENT_CHECK: L1 有定位（直接第 1 轮）
    NEEDS_EVIDENCE --> unlocated: 模型给不出定位
    NEEDS_EVIDENCE --> AGENT_CHECK: 模型补出定位
    AGENT_CHECK --> NOT_A_PROBLEM: agent 判「非问题」+ 理由
    AGENT_CHECK --> IS_A_PROBLEM: agent 判「是问题」+ 证据
    NOT_A_PROBLEM --> MODEL_REVIEW_A: 交模型审这个判定
    MODEL_REVIEW_A --> refuted: 模型认可（rule=A-NOT-A-PROBLEM-AGREED）
    MODEL_REVIEW_A --> AGENT_CHECK: 模型不认可 → 回 agent 补证据
    IS_A_PROBLEM --> MODEL_REVIEW_B: 模型验证据是否充足
    MODEL_REVIEW_B --> SEVERITY: 充足
    MODEL_REVIEW_B --> AGENT_CHECK: 不充足 → 再补证据（上限内）
    AGENT_CHECK --> unlocated: 补证据次数用尽仍不明确
    AGENT_CHECK --> refuted: agent 找到反例证据（rule=R1-COUNTER-HIT）
    AGENT_CHECK --> premise_unverified: 定位到但前提不可证
    AGENT_CHECK --> failed: R0 / 异常 / 超时
    SEVERITY --> confirmed: 定级完成（≥2 agent，事实已交叉核过）
    SEVERITY --> logic_passed: 定级完成（单 agent，事实未经第二方核验）
    SEVERITY --> logic_gap: 模型复判论证仍不支撑
    confirmed --> [*]
    logic_passed --> [*]
    refuted --> [*]
    unlocated --> [*]
    premise_unverified --> [*]
    logic_gap --> [*]
    failed --> [*]
```

### 4.2 定位预检（P0-3，不占轮次）

| # | 条件 | 动作 | `roundLog` | `rounds` |
|---|---|---|---|---|
| L1 | 有「文件 + (行号或符号)」且 title/description 非空 | 直接第 1 轮 | 从 `round:1` | 1~2 |
| L2 | 无定位，模型补出 | 跳过"无定位的第 1 轮"，带 locator 跑第 1 轮 | `round:0`+`round:1` | 1 |
| L3 | 无定位，模型给不出（或重复自述） | `unlocated`，**一次 agent 都不发** | `round:0` only | **0** |

> **「缺定位 → 直接判不成立」是缺陷**：它省掉的是整个回问机制（P0-5 白设计），不只是省一次调用。

### 4.2b 证据回路的两个分支与轮次上限（用户定稿）

| 分支 | 流程 | 上限 | 用尽后 |
|---|---|---|---|
| **A：agent 判「非问题」** | agent 出判定+理由 → **模型审这个判定** → 认可 → `refuted(A-NOT-A-PROBLEM-AGREED)`；不认可 → 转 B 分支补证据 | **A 分支只走 1 次**（禁止「非问题→不认可→再判非问题」循环） | 转 B 分支 |
| **B：agent 判「是问题」+ 证据** | 模型验证据 → 充足 → 进定级协商；不充足 → 让 agent 再补 | **agent 出判定合计 ≤2 次**（含首轮）；**模型审合计 ≤2 次** | 落 `unlocated`（理由「补证据两轮仍不足」） |
| 定级协商 | 双方各出级别 → 不一致辩 1 轮 → 取低 | `SEVERITY_DEBATE_MAX = 1` | 取低 |

**为什么 A 分支必须让模型认可**：agent 单方面说「这不是问题」就把用户的发现丢掉，是**误杀**。模型虽无仓库，但能审「这个非问题判定有没有逻辑漏洞」；只有模型也认可才允许 `refuted`。

**两种 `refuted` 必须分开计数与措辞**：`仓库中有反证`（agent 找到反例，事实层）vs `复核判定为非问题（agent 判定 + 模型认可）`（判定共识）—— 前者「模型说错了」，后者「这条根本不该报」，用户据此改进行为不同。

### 4.3 复核方分派（按 agent 数）

| 组合 | 复核方式 | 判事实 | 判论证 | 可产生的终态 |
|---|---|---|---|---|
| ≥2 agent | 交叉：A 的发现给 B 核 → 模型汇总 | ✅ | ✅ | `confirmed`/`refuted`/`unlocated`/`premise_unverified`/`logic_gap`/`failed` |
| =1 agent(+模型) | agent 产 → 模型审论证 | ❌ | ✅ | `logic_passed`/`logic_gap`/`failed`（**不产生 confirmed/refuted**） |
| =1 agent(无模型) | 无第二方 | — | — | 整份 `no_reviewer(only_one_agent)` |
| =0 agent | 无复核方 | — | — | 整份 `no_reviewer(no_agent_in_preset)` |

**同源检测**：比对两 agent 的**端点 + 模型标识**；同源 → `crossSource:'same_source'` + 文案 `（同源 agent 交叉核对，非独立核验）`。

### 4.4 补证据 / 回问的硬边界（D8）

**白名单**：① 发现自身原始字段；② 上一轮「缺什么」的**枚举值**（`缺文件定位|缺符号定位|缺调用链|前提未验证|证据不足|论证缺口`），**不是 agent 原文**；③ 固定问法模板。

**禁止（代码级断言）**：不得拼入 `counter/support/facts/commands/note`；不得拼入 agent 原始回答；不得命中 `FORBIDDEN_ASK_RE`；不得拼入仓库内容/目录/grep 结果。模型输出**只用于生成更精确的检索请求**，不参与判定。

### 4.5 定级裁决（P0-18）

```
双方各出 level+why
  → 相同 → both_agree（0 额外调用）
  → 不同 → 辩 1 轮（agent 给事实依据 / 模型给影响面，各 1 次）
      → 各自重给 level → 仍不同 → lower_wins（取低）
      → 一方不可用 → single_source_fallback（取在场方）
  → 无第二方（纯 agent / 纯模型）→ single_source
```
轮次上限 1，**与复核两轮分开计数**；平均 +0.4 次/条。

### 4.6 断点续跑判定表（P0-17，**唯一规则**）

| 条目状态 | 判定依据 | 续跑动作 |
|---|---|---|
| 文件未产出 | `produced` 不含该文件 | **只重查该文件** |
| 文件产出失败 | `produceFailed` 含该文件 | 只重试该文件 |
| 已产发现、未复核 | finding 无 `verification` | 进复核 |
| **已复核（终态）** | `status` ∈ 6 个终态 | **跳过，一个字不改写** |
| **`failed`** | `status='failed'` 且 `tries < VERIFY_RETRY_MAX` | **优先重试** |
| `skipped(over_limit)` | 同上 | **纳入本轮** |
| `skipped(weak_structure)` | 同上 | **不自动重试**；可手动复核 |
| **半成品（`stage` 有、无终态）** | `verifyRun.stage[k]` 存在但 finding 无 `verification` | **接着做，不重跑**：按 `stage` 从下一步继续（见 §4.9 粒度矩阵） |
| 历史产物 | 无 `verifyRun` | 只补未复核，**不重跑已判定** |
| 用户点「重新检查」 | — | **新 `runId`，但默认跳过已有终态**；「全部重判」本期不做 |

### 4.7 轮次与预算（唯一定义点）

| 项 | 值 |
|---|---|
| agent 出判定上限 | `AGENT_JUDGE_MAX = 2`（A+B 合计，含首轮） |
| 模型审上限 | `MODEL_REVIEW_MAX = 2`（审非问题判定 + 验证据合计） |
| 复核轮次上限 | `VERIFY_MAX_ROUNDS = 2`（`verifyRound.js`） |
| 定级辩论轮次 | `SEVERITY_DEBATE_MAX = 1`（分开计数） |
| 单次候选上限 | `VERIFY_LIMIT = 20`（`config.verify.limit`，1..50） |
| 失败重试上限 | `VERIFY_RETRY_MAX = 2`（`config.verify.retry`） |
| 同类合并（P1） | `config.verify.groupSimilar`，默认 **false** |
| 失败比例提示 | `VERIFY_FAIL_RATIO_ALERT = 0.5` |

### 4.8 取消 / 超限 / 全部失败

| 场景 | 行为 |
|---|---|
| 取消 | 已写终态保留；**正在跑的不落盘**；`state='canceled'`；`phase='paused'` |
| 超上限 | 按严重度取前 N 条，其余 `skipped(over_limit)`；页头带原因 |
| 部分失败 | 三数并列 + `；失败 Z 条未复核` |
| **全部失败** | 页头降级 H5（只一句、无数字行）；**逐条仍标 `failed`**（每条原因可能不同） |

### 4.9 阶段持久化粒度矩阵（用户硬要求：只持久化「跑完完整流程」的）

| 阶段 | 落什么 | 落哪 | 崩溃后续跑从哪开始 |
|---|---|---|---|
| 产发现 | `store.findings[hid]`（发现本体） | **产物（立即）** | 发现已在 → 直接进「agent 查证据」 |
| agent 查证据（A/B 分支判定） | `stage[k].stage='agent_checked'` + `payload`（`agentSays`/`evidence`/`gap`） | `verifyRun`（可批量） | 从「模型审」继续，**不重跑 agent** |
| 模型审（A：审非问题判定 / B：验证据） | `stage[k].stage='model_reviewed'` + 模型意见 | `verifyRun`（可批量） | 从「定级协商」继续 |
| 定级协商 | `stage[k].stage='severity_done'` + `severityDraft` | `verifyRun`（可批量） | 从「终态写入」继续 |
| **终态写入** | `verification` + `severityAsk` + `f.severity` **一次原子写** | **产物（`mergeSave`）** | 只有这一步完成，该条才算「已完成」 |

**两条不变量**
1. **半成品永不写终态**：`stage` 只存在于 `verifyRun`（可丢弃）；`verification` 一旦存在，就代表该条已走完整流程。
2. **续跑「接着做」而非「重跑」**：`stage[k].stage` 决定入口；`verifyRun` 丢失时才退化为该条重跑（可接受，只损失效率）。

---

## 5. 追问链路

### 5.1 MR 产物读仓库（P0-1）

| 环节 | 改法 |
|---|---|
| 仓库从哪来 | `trigger.resolveMrRepo` 已返回本地克隆目录 → 落 `store.mr.localRepo` + `lastCommit` |
| `withAgentRepo` | MR 产物：`localRepo` 有效直接用；失效则 `trigger.prepareMrRepo(store.mr)` 重准备并写回；再失败 → 原因 `repo_prepare_failed` |
| ref | MR 用 `lastCommit`（缺则 `store.target`）；本地仓库仍用 `store.target`（逐字不变） |

### 5.2 有 agent 但故障 = **失败不产出**（P0-2 ①）

- 三层作用域：**前置不可用 → 不启动/报错/不产出**；**运行期单条失败 → `failed` + 其余照常 + 下次优先重试**；**组合无 agent → 合法降级**。
- 追问侧：**不出答案**；报错写「哪种原因 + 去哪改」；**问题原文留在输入框可重试**；**失败只限这一次追问**（不连累整份评审）。
- 三分类只进**失败文案**：`bridge_down` / `no_credential` / `repo_prepare_failed`（含拿到错误目录）。

### 5.3 组合未含 agent = 合法降级（P0-2 ②）

追问仍作答（模型答），**必须标注** `本次未读仓库，仅基于 diff 回答，可能有误（组合里没有本地 agent）`；与 5.2 **不得共用一句**。

### 5.4 可见标注与落盘

`store.threads[hunkId][]` 增 `readRepo:'agent'|'model'|'none'`、`readRepoReason`、`files[]`；**旧条目不改写**（无字段 → 「来源未知（旧版本）」）；同一 hunk 多次追问独立，后一次**不覆盖**前一次记录。

---

## 6. 接口清单（只列改动的）

| 接口 | 变更 | 返回 |
|---|---|---|
| `POST /api/ask`、`/api/explain`、`/api/sel-explain` | 故障 → 错误体（不出答案）；组合无 agent → 正常答 + 标注；落 `readRepo*` | 成功 `{answer, via, agent, readRepo, readRepoReason, files}`；失败 `{error, code, fixHint}` |
| `POST /api/findings/verify` | 单条复核（MR 同样读仓库）；并发 409 | `{ok, verification, severityAsk}` |
| `GET /api/store` 等读接口 | 透出新统计与续跑态 | `summary.verify`、`summary.suppressedLogicGap`、`summary.severityDisagreed`、`meta.verify`、`meta.verifyRun{phase,进度}` |
| `POST /api/findings/generate` | 不再接受 `autoVerify` 作为门 | `{..., verify:{state,...}, resume:{runId, phase}}` |
| `POST /api/findings/act` | **不改**，且**不得触碰** `verification/severityAsk/suppressed` | — |
| `POST /api/finding/restore` | 恢复时**保留** `verification` 与 `severityAsk` | — |

> 「复核不可关」：**没有**任何参数能关；`payload.autoVerify` 只写进 `runConfig` 快照供回溯。

---

## 7. 前端

### 7.1 文案面：**六处消费点，只读两张表**

| # | 面 | 文件 | 表 |
|---|---|---|---|
| ① | 结果页头 | `app.js renderVerifySummary` + `verifyRound.headerBranchOf` | 两张 |
| ② | 条目徽标 | `app.js findingVerifyBadge` | `VERIFY_BADGE_TEXT` |
| ③ | 已过滤四档 | `app.js suppressedWhy` | `VERIFY_REASON_TEXT` |
| ④ | **MR 评论（服务端）** | `gitlab/backlink.js noteBody` | 两张 |
| ⑤ | **导出报告（服务端）** | `report/report.js` | 两张 |
| ⑥ | 归档快照 | `report/archive.js`（复用 ⑤，不得自行拼串） | 复用 |

**断言**：① 两张表序列化后不含禁止词；② 六处模板无硬编码中文状态字面量；③ 反向塞词**两次**（徽标表塞「已核实」、副文案表塞「未找到依据」）；④ ④⑤ **单独 grep**（不在前端代码里）。

### 7.2 页头穷举（H1–H10，`headerBranchOf` 唯一实现点）

主句（`ran`）：`共 Y 条模型发现：已复核 C 条（成立 A / 不成立 B）· 复核失败 Z 条 · 未复核 W 条`
**`C = A + B`（不含失败）**、**`W = Y - C - Z`**、**`C+Z+W === Y` 在 `summarize()` 内 assert**；变量名必须叫 **`judged`**（不得叫 `verified`）；括号明细 **必须与主句同处可见**（不得藏 tooltip）。

| # | 情形 | 页头 |
|---|---|---|
| H1 | 正常全核完 | 主句 + `（M 模型 + K agent）` |
| H2 | 有 `logic_passed` | 主句 + `；另有论证已审 L 条（事实未经第二方核验）` |
| H3 | 部分失败 <50% | 主句 + `；失败 Z 条未复核` |
| H4 | 部分失败 ≥50% 非全部 | 主句 + `；失败比例较高（Z/Y），结论可能不完整` |
| H5 | **全部失败** | `复核未完成（全部失败）：<原因>`（**只此一句、无数字行、无「开启 agent」链接**） |
| H6 | **机器级无 agent** | `未复核（无可用本地 agent）` + **显示**「如何开启 agent」 |
| H7 | **1 agent 无模型** | `未复核（无第二方复核能力：组合里只有 1 个 agent、没有可用模型）` + 「去组合里加一个**模型**」 |
| H8 | **组合没勾 agent** | `未复核（组合里没有本地 agent，无法复核）` + 「去组合里加一个 **agent**」 |
| H9 | 全部超上限 | `本轮未复核（超出单次上限）：共 Y 条模型发现全部跳过，可在设置里提高上限` |
| H10 | 历史/取消/检查出错 | `未复核（旧版本复核未得结论）` / `复核被取消（已完成 C 条）` / `本次检查未成功，未做复核（<原因>）` |

**四条横切约束**
1. `C+Z+W=Y` 自洽，`L`/`W` 不混入 `A/B`。
2. H5–H8/H10 是降级页头，不出数字行。
3. **H5 与 H6/H7/H8 的文案与链接可见性都不得互换**（CTA 不同 = 用户要做的事不同）。
4. **`Y` 的两段口径**（防假红）：**同一份 diff** 下续跑 → `Y` 严格不变；**diff 变了**（新提交）→ `Y` 允许变大，但只能由**新增条目**解释（`Y_after - Y_before === 新增条目数`），**旧条目不得被重复计入**（同一 `hunkId` 不得在「已复核 X」里出现两次）。

### 7.3 其余前端改动

| 位置 | 要点 |
|---|---|
| 8 徽标 | `logic_passed` **不同色不同图标**、**不与 `confirmed` 相邻混排**、统计单列（P0-16b） |
| 已过滤 | 四档文案 + 一键恢复（恢复后 `verification`/`severityAsk` 仍在） |
| 发现卡 | 定级分歧可见（`阻塞（双方定级不一致：agent major / 模型 blocker，已按较低级别呈现）`）+ 可展开双方原话 |
| 详情 | `roundLog` 三行 + 证据链（`evidenceRef`、命令输出） |
| 进度 | 复核阶段独立于「第 N/M 个文件」；含「第 2 轮：等模型审 / 定级协商中」；**续跑**显示「本轮补 X / 还差 Y / 上次失败 Z 已重试 / 接着做 W 条」 |
| **轮次渲染约定** | **真跑过 2 轮** → 「问了两轮」；**只做预检就判死**（`rounds=0`）→ **「未发 agent 调用」**（不得渲染成"1 轮"）；`roundLog` 的 `round:0` 渲染成「复核前：模型未给出可定位信息 → 已回问」 |
| 追问 | 成功 → `已读仓库（本地 agent）`；合法降级 → 黄条；**故障 → 错误态 + 输入不清空 + 重试按钮** |
| 设置 | **删除**「复核证据不足」开关，换说明「检查完成后会用本地 agent 复核（不可关闭）」 |
| 只读 | viewer 不能触发复核（`disabled` + 原因） |

---

## 8. 失败与降级（F1–F14）

| # | 场景 | 用户看到什么 |
|---|---|---|
| F1 | 机器级无 agent（H6） | 一句 + 开启链接；发现照常全在；**无判定字样、逐条不标** |
| F2 | 1 agent 无模型（H7） | 一句 + 「加模型」CTA；逐条不标 |
| F3 | 组合没勾 agent（H8） | 一句 + 「加 agent」CTA；逐条不标 |
| F4 | 部分失败（H3/H4） | 主句 + 失败说明；失败条目**逐条标** `未复核（复核失败）` |
| F5 | 全部失败（H5） | 只一句；**逐条标 `failed`**；不出现「已复核」 |
| F6 | 检查整体出错（H10） | `本次检查未成功，未做复核（<原因>）`（≠ 复核失败、≠ 没有 agent） |
| F7 | 取消 | 已完成保留、未完成无半条；可续跑 |
| F8 | 超上限（H9） | 一句带原因；超限条目 `未复核（超出单次上限）` |
| F9 | 论证结构不足 | `未复核（论证结构不足）`；**不得** `logic_passed` |
| F10 | 四类不成立 | 四句互不替代；均进已过滤可恢复 |
| F11 | 定级不一致 | 取低 + 双方原话可展开；不得只显示最终级别 |
| F12 | 续跑 | 已判定原样；`Y` 不翻倍；显示补充/剩余/重试 |
| F13 | 追问故障 | 不出答案 + 报错 + 输入仍在；只影响这一次 |
| F14 | 历史产物 | 整份「旧版本复核未得结论」；不补标、不重跑 |
| F15 | **agent 判「非问题」被模型否决** | 用户**看不到**这条被丢弃（因为还没结论）；进度显示「模型不认可非问题判定，已回 agent 补证据」，最终要么成立、要么按四类之一落不成立 |
| F16 | **半成品中断后续跑** | 显示「接着做 W 条」；该条**不会**先出现在「已复核」里（半成品不写终态），续跑从上次停下的阶段继续 |
| F17 | **「全部重判」被勾选** | 二次确认写明「会重新取证，已有结论将被替换」；执行时 `verification` 先不删（新结论出来后原子替换），失败则保留旧结论 |

---

## 9. 明确不改动

| # | 保持原样 | 原因 |
|---|---|---|
| N-1 | `verify.js` 判定规则（R1–R4 与降档） | D5；新方向下更是事实层唯一非 agent 支点 |
| N-2 | 规则优先、judge 只能维持或降级 | 既有约定 |
| N-3 | `f.status` 与人工处置链路 | 6.4.2 |
| N-4 | `mergeSave` 整列替换语义 | 逐 hunk 写回靠它 |
| N-5 | `/api/ask` 会话复用、知识库逻辑 | 与本期无关 |
| N-6 | 历史 `detectedBy` 与其它 `verification` 子字段 | P0-11 |
| N-7 | 多实例的 `store.mr.instanceId` 与实例解析 | 交叉但互不改写 |
| N-8 | 说明/旅程「agent 优先」既有判断（只改产出后的意见-重写） | P1 阶段再动 |

---

## 10. 共享约定

### 10.1 常量（唯一定义点）

见 §4.7 表。另：`VERIFY_STATUS`（8 态）、`SUPPRESS_REASON`（4 值，读兼容 `unverified`）、`VERIFY_REASON_TEXT`、`VERIFY_BADGE_TEXT` 均由 `contract.js` 导出；`READ_REPO_REASON` 由 `api.js` 导出；`FORBIDDEN_ASK_RE` 由 `verifyRound.js` 导出。

### 10.2 文案口径（逐字）

| 场景 | 文案 |
|---|---|
| 追问成功 | `已读仓库（本地 agent）` |
| 追问合法降级 | `本次未读仓库，仅基于 diff 回答，可能有误（组合里没有本地 agent）` |
| 追问故障 | `<原因>；已停止本次追问（问题已保留，可直接重试）` |
| 成立 | `已复核成立（另一 agent 读仓库核实）` / `（同源 agent 交叉核对，非独立核验）` |
| 论证已审 | `论证已审（事实未经第二方核验）` |
| 不成立四类 | 见 §3.1（四句互不替代） |
| 复核失败 | `未复核（复核失败）：<原因>` |
| 无 agent | `未复核（无可用本地 agent）` |
| 无第二方 | §7.2 H7 / H8 两套 |
| 全部失败 | `复核未完成（全部失败）：<原因>` |
| 定级分歧 | `双方定级不一致（agent <a> / 模型 <m>），已按较低级别呈现` |
| **禁止** | `无法确认` / `待确认` / `存疑` / `已核实` / `未找到依据` |

### 10.3 五条工程纪律

1. 新字段/新枚举**必须同改 `contract.js`**（P0-15 往返断言守着）。
2. 新空 catch 必须写 `/* silent-ok: 原因 */`（守卫 3）。
3. `api.js` 不许出现 `.postMRNote(`。
4. 回问/补证据 prompt **只允许**由 `verifyRound.buildAskPrompt()` 构造。
5. 页头/评论/报告/徽标**只从 `meta.verify` + 两张文案表读**，禁止各自遍历 findings 重算。

---

## 11. 错误码

| code | HTTP | 文案 |
|---|---|---|
| `ASK_AGENT_UNAVAILABLE` | 502 | `<原因>；已停止本次追问（问题已保留，可直接重试）` |
| `VERIFY_NO_AGENT` | 200（状态） | `未复核（无可用本地 agent）` |
| `VERIFY_NO_REVIEWER` | 200（状态） | §7.2 H7/H8 |
| `VERIFY_JOB_ERROR` | 200（状态） | `本次检查未成功，未做复核（<原因>）` |
| `FINDING_VERIFY_BUSY` | 409 | `这条发现正在复核中，请稍后` |

---

## 12. 与多实例 PRD 的交叉

| 交叉点 | 处理 |
|---|---|
| `store.mr` 字段 | 多实例加 `instanceId`；本期加 `localRepo`/`lastCommit`。各加各的，互不覆盖 |
| MR 仓库准备 | 本期只消费 `trigger.resolveMrRepo()` 返回值并落盘 |
| `api.js` | 多实例改 webhook 段（1800–2090）；本期改 `withAgentRepo`(357)、`/api/ask`(3800±)、`/api/findings/verify`(3260±) |
| `contract.js` | 本期独占 |
| `app.js` | 区段不重叠，建议串行（多实例前端先合） |

---

## 13. 假设（已定，非待确认）

| # | 假设 |
|---|---|
| A-1 | 无可用 agent：照常发布 + 整份标「未复核（无可用本地 agent）」+ 逐条不标（用户已拍板 D9） |
| A-2 | 上限 20 条/次、同类合并默认关（均可配） |
| A-3 | 已处置（adopted/dismissed）的发现不参与自动复核 |
| A-4 | 历史 `need_confirm`/`unverified` 渲染「旧版本复核未得结论」，不补标 |
| A-5 | 「两轮」= 2 次复核；中间补证据/回问不计入 `rounds` |
| A-6 | `rounds` 缺失按 1 轮渲染 |
| A-7 | 页头 `C=A+B`、`W=Y-C-Z`、`C+Z+W=Y`；变量名 `judged` |
| A-8 | 「重新检查」= 新 runId + **默认跳过已有结论**；另提供**显式勾选「全部重判」**（需二次确认，文案写明「会重新取证，已有结论将被替换」）。**两端都做，不需要再问用户** —— 默认保护证据链，例外交给显式勾选 |
| A-9 | 定级取低、辩论 1 轮、人工可覆盖 `f.severity` |
| A-10 | 说明链路耗时（≈55s→≈70–102s）属 P1，不在本文验收范围 |

---

## 14. 三阶段落地

| 阶段 | 内容 | 前置 |
|---|---|---|
| **P3（本文主体）** | 追问读仓库 + 检查强制复核 + 8 态 + 续跑 + 定级 | 无 |
| **P1** | 说明：agent 写 → 模型出意见 → agent 重写（`polisher.js`） | 可复用 `verifyRound` |
| **P2** | 审稿反向：模型审可读性 + `factDoubt` 触发 agent 核 claim | 复用 P1 `polisher` |

> 顺序理由：状态机与文案表在「模型产发现」与「agent 产发现」两种分工下**只换复核对象、不换状态机**，所以先落地跑通，P1/P2 只改产出侧。
