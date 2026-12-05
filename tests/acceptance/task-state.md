# 验收清单：任务状态管理（docs/任务状态管理规范.md v1）

> 依据：`docs/任务状态管理规范.md`（唯一依据）+ `docs/AI协作契约.md` 第一章（平台不编译不执行）。
> 实现：`app/src/core/taskstate.js`（纯逻辑）+ `app/src/http/api.js`（webhook 接线）+
> `app/src/trigger/trigger.js`（过滤后为空的返回口径）+ `app/src/engine/explainer.js|detector.js`（来源盖章 / 写入隔离）+
> `app/src/queue/inqueue.js`（`abandoned` 终态）。
> 用例：`app/test/task_state_test.js`（45 条，场景全量）、`tests/checks/c60-task-state.js`（38 条，接线）。
> 真实环境验证：GitLab CE `http://127.0.0.1:8929`（`root/argusrepo`，MR !3 代码 / MR !4 纯文档）。

---

## 一、验收点（对照规范章节，逐条可执行）

| # | 验收点 | 规范位置 | 判据（用户可见结果） | 用例 |
|---|---|---|---|---|
| 1 | 新提交到达时**停止**旧任务，立即以最新 diff 建新任务 | 1.1 / 铁律 1 | 旧任务 `abandoned` 或 `canceled`；新任务 `payload.headSha` = 最新提交 | task_state A3；c60 A3-1/A3-2 |
| 2 | 停止**要等旧任务退出**，超时才兜底 | 1.3 / 1.4 / 铁律 4 | 先 `cancel` 再等（默认 6 秒，`gitlab.autoReview.preemptWaitMs` 可配）；超时标 `abandoned` **且新任务照常启动** | c60 A3-6/A3-7 |
| 3 | 连续推送只保留最新目标版本 | 1.3 / 4.1 A7 | 中间版本任务被停掉，只有最新版本的任务在跑 | task_state A7；c60 A7-1~3 |
| 4 | 人工与 webhook 同时到达只建一个任务 | 4.1 A8 | 同版本同类型已在跑 → 不重复建（`join`） | task_state A8；c60 A8-1/2 |
| 5 | 说明与检查**不互相抢占** | 3.2 | 同版本另一类型的任务不被停（实测事故回归） | task_state A8；c60 A8-1/2 |
| 6 | 先过滤，**用过滤后的集合**判定待处理 | 2.3 / 铁律 6 | 只改文档 → 不建任务 | c60 B6-1；task_state B5/B6 |
| 7 | 过滤后为空**不建任务**、写「无需评审」，不写失败 | 2.3 / 铁律 7 | 状态 `completed_with_skips`，评论含「无需评审」，**不含**「未能完成」 | c60 B6-2/B6-3；task_state B5/B6 |
| 8 | 原始 diff 为空 → `completed_no_changes` | 2.3 / 第六章 | 评论「本次没有可评审的代码改动」 | c60 E1/E2；task_state F1/J7 |
| 9 | 全部落在跳过范围且疑似配置错误 → 点名配置 | 2.3 第四行 | 评论含「请检查跳过目录配置」**且**含「无需评审」 | c60 R4-1~4；task_state F2/F3 |
| 10 | 部分跳过如实列出 | 2.3 第二行 | 评论含「另有 N 个文件因「跳过目录」未处理」 | task_state B7；c60 B6-4 |
| 11 | 「有产物 ≠ 已覆盖」：需重建的即使有产物也算缺失 | 3.3 第 3 条 / 铁律 2、3、11 | 影响集命中 → `missing` 含该锚点 | task_state B8/B10/B11/B12 |
| 12 | 来源可证才能算完成（`sourceHeadSha`） | 5.1 / 3.3 第 7 条 | 来源是旧版本 → 状态 `queued`、评论「正在评审」，不写「已完成」 | task_state J5/A6；c60 T2-4 |
| 13 | 「本次没建任务」不构成完成条件 | 3.3 末句 / 铁律 11 | 收尾结论由状态机算；算不出来写「正在评审」 | c60 T2-1~3；api.js `!jobs.length` 分支 |
| 14 | 八条充分条件可逐条否决 | 3.3 / 第六章 | `judge().conditions` 8 条；任一不成立 → 不判 `completed` | task_state J1~J8 |
| 15 | 结论文案严格照 3.4 表 | 3.4 / 铁律 13 | 11 个状态的文案逐条相等；非完成族不含「已完成」 | task_state S2/S3 |
| 16 | 三态分离（说明/检查/合并） | 3.2 | 一侧 blocked → 整体 blocked；一侧取消 → 不报完成 | task_state S4/J8 |
| 17 | 执行结果与发布结果分离 | 5.3 / 铁律 12 | 评论写失败 → `execution=completed` + `publication=pending` | task_state J6 |
| 18 | 任务快照四件套 | 5.1 / 铁律 9 | `runId` / `inputHeadSha` / `inputHunkIds` / `triggerSource` 齐全，缺后两者直接报错 | task_state W1；c60 S1-1~3 |
| 19 | 写入隔离：旧 run 不得覆盖新 run | 5.2 / 铁律 10 | `mergeSave` 丢弃非当前 run 的写入 | task_state C4③/W2；explainer `_mergeSave` |
| 20 | `abandoned` 是终态且能释放并发槽 | 1.4 / 5.4 | 队列状态 `abandoned`；`active` 归还；handler 迟到返回不改状态 | task_state C4② |

---

## 二、形态矩阵（组合覆盖）

### 2.1 触发时序（4.1）

| 触发 | 上一轮状态 | 期望动作 | 期望状态 | 覆盖 |
|---|---|---|---|---|
| 新建 MR | 无 | 建任务（全量） | `queued → running` | A1 |
| 重新打开 | 已完成 | 只补需重建 | 按实际算 | A2 |
| 更新 | 在跑 | **停旧**、建新（最新 diff） | `preempting → running` | A3 ✔真实 |
| 更新 | 已完成 | 按第二章归类 | `queued → running` | A4 |
| 更新 + 人工 | 在跑 | 人工那次被抢占 | `preempting → running` | A5 / C1 |
| 只改描述 | 已完成 | 不建任务、刷新元信息 | 保持原状态 | A6 |
| 连续 T1/T2/T3 | T1 在跑 | 只留 T3 | `preempting → running` | A7 ✔真实 |
| 人工与 webhook 同时 | 无 | 原子 claim，只建一个 | 不双跑 | A8 |

### 2.2 改动落点 × 两侧（4.2）

| # | 说明侧 | 检查侧 | 覆盖 |
|---|---|---|---|
| B1 全新文件 | 生成 | 生成 | ✔ |
| B2 内容变化 | 重建该处 | 重建该处 | ✔ |
| B3 仅行号移动、依赖未受影响 | 迁移（来源可证） | 迁移 | ✔ |
| B4 改动被删除 | 移除产物、不计待处理 | 同 | ✔ |
| B5 全部在跳过目录 | 不建任务 | 不建任务 | ✔ 真实(MR !4 变体) |
| B6 全部为跳过的文档类 | 不建任务 | 不建任务 | ✔ 真实(MR !4) |
| B7 部分跳过 | 只处理保留部分 + 如实列出 | 同 | ✔ |
| B8 内容已变且生成过 | 重建（不复用） | 重建 | ✔ |
| B9 尚未生成过 | 生成 | 生成 | ✔ |
| B10 内容未变但调用链/契约被触及 | 复核影响面 | **必重建** | ✔ |
| B11 判定不可用（安全阀） | 复核影响面 | **全重建** | ✔ |
| B12 上一轮被抢占中断时已有产物 | 按 B2/B10/B11 重归类 | 同 | ✔ |

### 2.3 组合状态（4.3）

| # | 场景 | 期望 | 覆盖 |
|---|---|---|---|
| C1 | 跑完 + 新提交 + 人工触发 | 新提交为目标，人工并入 | ✔ |
| C2 | 在跑 + 新提交 + 人工触发 | 停旧、按最新建一个 | ✔ |
| C3 | 在跑 + 用户已取消 + 新提交 | 取消≠完成；新提交建新任务 | ✔ |
| C4 | 停止超时 | 标 `abandoned`、新任务照常、迟到写入丢弃 | ✔ 真实 |
| C5 | 在跑 + 跳过配置变更 | 按新配置重算，已跳过的不计 | ✔ |

### 2.4 过滤范围（2.3）

| 原始 diff | 过滤后 | 状态 | 评论要点 | 覆盖 |
|---|---|---|---|---|
| 空 | 空 | `completed_no_changes` | 本次没有可评审的代码改动 | ✔ 真实 |
| 非空 | 空（文档/目录规则） | `completed_with_skips` | 全部位于跳过范围（规则…），无需评审 | ✔ 真实(MR !4) |
| 非空 | 空（跳过目录命中**代码**文件） | `completed_with_skips` | 上述 + 请检查跳过目录配置 | ✔ |
| 非空 | 部分 | 正常评审 | 另有 N 个文件因…未处理 | ✔ |

### 2.5 写入与版本（5.1–5.3）

| 形态 | 期望 | 覆盖 |
|---|---|---|
| 产物带 `sourceHeadSha` = 当前版本 | 可用于证明完成 | ✔ |
| 产物来源是旧版本 | `queued`（来源不明/不匹配） | ✔ |
| 产物无来源标识（老数据） | 视为来源不明；整侧都无来源时才回落到本轮 `meta.headSha` | ✔ |
| 旧 run 迟到写入 | 被 `_mergeSave` 丢弃 | ✔ 真实（abandoned 后仍在跑的 handler 写入被丢弃） |
| 执行完成 + 评论写失败 | `execution=completed` / `publication=pending` | ✔ |
| 说明/检查各自 runId | 互不作废对方写入 | ✔ |

---

## 三、真实 GitLab 验证（过程与结论）

环境：GitLab CE `http://127.0.0.1:8929`，演示仓库 `root/argusrepo`（pid=1），
平台 `node app/server.js 8799` + `CRV_CONFIG=app/data/config.local.yaml`（auth 关闭、实例「默认」）。
项目 webhook：`/api/webhook/gitlab?skipDirs=docs&skipNonCode=1&autoCritic=1&journey=1&token=…`。

> **前置修复（已记录）**：该 webhook 的 `token` 与实例密钥不一致，历史投递全是
> `401 WEBHOOK_BAD_SECRET`（平台侧一条任务都没建过）。本次按实例的真实密钥修正了 hook URL，
> 事件才开始真正进入流程。

### 3.1 场景 A3：MR 任务跑着时推新提交（MR !3，分支 `taskstate-a3`）

过程：连续推 6 个提交（`434eb759 → ae1e93e8 → 1014c9d4 → 875ea5cb → fe545601 → ea02f907`），
每个新提交都在上一轮任务仍在跑时到达。每个提交都创建了「说明 + 检查」两个任务。

结论（平台侧任务时间线，源自 `app/data/meta/jobs.*.json`）：

```
18:56:31 generate abandoned  head=434eb759   ← 收到 C2 时被放弃
18:56:39 findings abandoned  head=434eb759
18:57:48 generate abandoned  head=ae1e93e8   ← 收到 C3
18:57:50 findings abandoned  head=ae1e93e8
18:58:37 generate abandoned  head=1014c9d4   ← 收到 C4
18:58:39 findings abandoned  head=1014c9d4
18:59:01 generate abandoned  head=875ea5cb   ← 收到 C5
18:59:04 findings abandoned  head=875ea5cb
18:59:27 generate abandoned  head=fe545601   ← 收到 docs 提交（该 MR 含代码，故仍要评审）
18:59:29 findings abandoned  head=fe545601
19:00:58 generate running    head=ea02f907   ← 最新提交
19:01:00 findings running    head=ea02f907
```

- 每一次新提交都**只保留最新版本**：旧任务 `abandoned`（`abandonReason=停止超时未退出，已由新一轮提交取代`），新任务 `payload.headSha` 是最新提交。
- 说明与检查**成对**创建、成对停止 —— 没有出现「只跑了一半」。
- MR 评论（note 77，第 7 次更新）如实写着：
  「正在评审（当前版本）」+「另有 1 个文件因「跳过目录」未处理（规则：跳过目录：docs；跳过文档类文件）；
  2 个旧任务未能正常退出（已标记为 abandoned），其迟到写入会被丢弃」。
  **没有**出现「评审未能完成」。

> 过程事故（已修）：第一版抢占按「每种任务各停一次」实现，导致同一请求里后建的检查任务把先建的说明任务
> 当成旧任务取消并 `abandoned`（MR 上只剩检查在跑）。修法见 `taskstate.preemptDecision`：
> **只停「成果对新版本无效」的任务**，同版本的另一类型不参与抢占。回归用例：`task_state_test` A8、`c60` A8-1/A8-2。

### 3.2 场景 B5/B6：只改文档（MR !4，分支 `taskstate-docs`）

过程：从 `main` 拉 `taskstate-docs`，只新增 `docs/only-docs.md`，开 MR !4（hook 参数 `skipDirs=docs&skipNonCode=1`）。

结论：

- **平台没有创建任何任务**（`jobs` 中 MR !4 相关记录 0 条；MR !4 只有一条评论）。
- MR 评论：**【智鉴 Argus】AI 评审完成（部分文件按规则未处理）✅**
  「本次改动共 1 个文件，全部位于跳过范围（规则：跳过目录：docs；跳过文档类文件），无需评审」
- 后续只改标题（update 事件）后再次触发，评论仍为同一句 —— 状态稳定、**不出现「未能完成」**。

> 过程事故（已修）：第一版把「命中跳过目录」一律判为「疑似配置错误」，于是纯文档 MR 的评论多挂了一句
> 「请检查跳过目录配置」。修法：只有被跳过的**全是代码类**文件时才怀疑配置
> （判据复用 `core/pathfilter.isNonCodePath`）。回归用例：`task_state_test` F2/F3。

### 3.3 真实环境暴露的第三个缺陷（已修）

`nothingToExplain` / `nothingToCheck` 原本是 poolEmpty 分支里的 `const`，而收尾的完成判定要在分支外读它们 ——
「没配工具池」的实例走 webhook 会 `ReferenceError: nothingToExplain is not defined`（受影响的回归用例：
`tests/checks/c33-mr-deeplink.js` 的 A13/A13b）。修法：两个变量提到外层声明（同一类问题在 v2.22.5 也踩过一次 ——
`anyActive` 就是这么挪出去的，这次是同一处的第二个受害变量）。

### 3.4 真实环境已知限制（部署注意）

GitLab CE 的 webhook 投递有 **10 秒**接收超时。抢占要等旧任务退出（规范默认 6 秒），
而 webhook 请求里 trigger 还要把 MR 源码 clone 到本地（实测 4 秒左右），两者叠加会超过 10 秒 ——
表现为 GitLab「Webhooks → 最近事件」里该次投递是 `internal error`（空响应），
**但平台侧工作照常完成**（任务已建、评论已写，GitLab 的重试会被幂等键判为 `deduplicated`，不会重复执行）。

处置建议（任选其一）：
1. 把该实例的 `gitlab.autoReview.preemptWaitMs` 调到 2000–3000（实例配置，可配就是为这个场景留的）；
2. 或调大 GitLab 的 webhook 超时（`gitlab.rb` 的 `gitlab_rails['webhook_timeout']`）。

---

## 四、跑法

```bash
# 场景全量（45 条）
cd app && node test/task_state_test.js

# 接线级（38 条，含真实 webhook 时序 + trigger 口径）
node tests/checks/c60-task-state.js

# 随全量验收一起跑（已登记 LEGACY）
node tests/run-all.js --fast
```

覆盖清单条目：`tests/coverage.json` 的 `TS-01`…`TS-05`。

---

## 五、反向验证（把实现改回缺陷，用例必须变红）

用「临时改坏 → 跑用例 → `cp /tmp/bak-*` 还原」的方式确认断言不是摆设（不用 `git checkout --`，那会连带回滚同文件里别人未提交的改动）。

| 反向改动 | 期望变红 | 实测 |
|---|---|---|
| `preemptDecision` 退回「有任务在跑就跳过」（本次要修的第 1 条现状） | c60 A3-1/A3-2 | **6 条红**：A3-1（旧任务未被停）、A3-2（新任务没建）、A3-3、A3-6、A3-7、A7-1 |
| 抢占判定退回「停掉所有在跑的」（本次真实事故：说明任务被检查任务杀掉） | task_state A8 | **1 条红**：A8「同版本的另一类型：直接建，不抢占」实际=preempt |
| 关掉「过滤后为空 → 不建任务」的早退（本次要修的第 3/4 条现状） | c60 R4-4 | **1 条红**：R4-4（configSuspicion 未透出）；同时确认第二道防线生效 —— trigger 侧仍返回 noTask，评论依旧是「无需评审」而不是「未能完成」 |
| 增量判定退回用「过滤前」的集合 | c60 F6-2 | 未变红：这条改动在**用户可见结果**上被 trigger 的二次过滤吸收（说明与检查的 hunkIds 仍只含保留部分）。如实记录：它是卫生性改动 |
| **去掉 trigger 的 `noTask` 层**（保留 api 层 `filesKept`） | c60 B6/F6 | **B6/F6 仍绿** —— 纯文档 MR 在 api 层就地早退，根本没进 trigger。变红的是本轮补的 `TR-1`（trigger 自身那一层）。见下节说明 |
| **去掉 api 层「过滤后为空就地早退」**（保留 trigger `noTask`） | c60 B6-5/R4-4/R4-5 | **3 条红**：`B6-5`/`R4-5`（getProject 被调用 2 次 = 走了 trigger，为一份空范围白拉一次源码）、`R4-4`（api 层独有的 `configSuspicion` 未透出） |

### 5.1 「过滤后为空」到底有几层，谁守谁

查清后的准确口径（此前报告里「守卫在 B5/B6/B7/C5 与 c60 B6/F6」这句话不够准确，已更正）：

```
api 层（webhook）  ── scopeVerdict 就地判定 → 不建任务、直接写状态 + 结论、**不进 trigger**
      │（若被判丢）
trigger 层         ── filterFiles 后为空 → 返回 noTask（webhook）/ 400 可操作提示（人工）
```

两层是**冗余的双保险**，任一层单独都能让用户看到「无需评审」；区别只在代价：
只有 trigger 层时，为一份「本来就没东西可评」的 MR 仍会 `getProject` + `git clone` 一次（真实环境实测约 4 秒）。

用例分工（本次按主理人要求补齐）：
- `B6-5` / `R4-5`：钉 **api 层**——断言 `getProject` 调用次数为 0（= 没进 trigger）。
- `TR-1` / `TR-2` / `TR-3`：钉 **trigger 层**——`trigger.triggerExplain` 直接调用时，webhook 得到 `ok + noTask + scope.kind=all_skipped`、enqueue 0 次；人工调用仍是可操作的 400 提示（界面行为不变）。

