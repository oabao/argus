# 验收点：MR 模式 source 分支拉取修复 + base/target 方向一致性（v2.16.1 补充）

> 起因：MR 触发路径 `resolveMrRepo` 之前 clone 只留默认分支，source 分支（feature）只存在于 `refs/remotes/origin/*`，导致 `git diff base...target` / `rev-parse` 报 `unknown revision`；且 base/target 赋值方向曾反（base=source、target=target），产出的 diff 是反向的（feature 文件变删除行、空 diff）。
>
> 用户核心关注：① MR 模式下 agent 深读必须读到 **feature 提交的完整仓库**（不是 main、也不只是 diff）；② 同一处改动的锚点 hash 在「MR 触发」与「手动选 main→feature」两条路下必须一致，评论/发现/历史 diffIds 指纹不能错位。
>
> 纪律：断言写「用户期望」不写实现产物；同一语义（方向对 / 方向反）分别一条；形态矩阵列全。

## 改动点

用户用 GitLab MR（projectId+iid）触发评审时，平台应先把源码拉到本地（source 分支也能解析），再按「base=基准=target_branch、target=目标=source_branch」产出**正向 diff**（feature 相对 main 的增量），并让 agent 读到 feature 提交的完整代码。

## 形态矩阵

| 形态 | 在哪 | 需要覆盖 |
|---|---|---|
| 触发说明（explain）带 mr | `trigger.triggerExplain` → `resolveMrRepo` | 是 |
| 触发检查（findings）带 mr | `trigger.triggerFindings` → `resolveMrRepo`（共用前置） | 是 |
| MR 导入（旧 M2b，`/api/gitlab/import`） | `http/api.js` → `getMRDiff` diffText | 是（方向一致性） |
| Webhook 自动评审（`/api/webhook/gitlab`） | `http/api.js` → `getMRDiff` diffText | 是（方向一致性） |
| 参数态：mr 缺 projectId/iid | `resolveMrRepo` 前置校验 | 是 |
| 分支态：source==target | `resolveMrRepo` → diff 为空 | 是 |
| 分支态：远端引用缺失 | `ensureLocalBranch` 补建失败 | 是 |
| agent 深读态 | `prepareAgentWorkspace(ref=target)` | 是 |

## 验收点

### A. base/target 方向（核心协议）

| # | 用户期望 | 期望结果 |
|---|---|---|
| A1 | MR 触发（explain/findings）后，评审对象是 feature 相对 main 的增量 | `base = target_branch（main）`、`target = source_branch（feature/drop-logger）` |
| A2 | 缺 projectId 或 iid | 400「mr 需要 projectId 与 iid」（不被当作普通 repo/base/target 入队） |

### B. source/target 两侧本地可解析（无 unknown revision）

| # | 用户期望 | 期望结果 |
|---|---|---|
| B1 | clone 后 source 分支（feature）虽非默认分支，也能被本地解析 | `rev-parse feature^{commit}` 成功，不报 `unknown revision` |
| B2 | target 分支（main）同样可解析 | `rev-parse main^{commit}` 成功 |
| B3 | 远端引用也缺失（拉不到的分支名） | 502，文案含「拉取源码后找不到分支：<分支>」 |

### C. diff 方向正确（不是反向 diff）

| # | 用户期望 | 期望结果 |
|---|---|---|
| C1 | feature 新增的文件，在 diff 里是「新增行」 | drop.go 是 `A`（added），hunk 行以 `+` 开头 |
| C2 | 不是「删除行」 | 同一改动不会以 `-`/`deleted` 出现 |
| C3 | source==target（无差异） | 400「两个分支没有代码差异」（不产出反向/空 diff 入队） |

### D. 锚点 hash 一致性（方向正确则锚点一致）

| # | 用户期望 | 期望结果 |
|---|---|---|
| D1 | MR 触发产出的 diff 方向 == 手动选 main→feature 的 diff 方向 | 两路产出的 hunk header 相同（`@@ -0,0 +N @@` 而非 `@@ -N,0 @@`） |
| D2 | 同一改动的锚点 hash 一致 | `computeHunkId` 结果两路相同，不因「走了 MR 还是手动」而变化 |
| D3 | 方向颠倒时锚点应不同（反向验证） | 正向 header 与反向 header 的 `computeHunkId` 不同（锚点算法方向敏感） |

### E. agent 深读读到 feature 完整代码（不是 main、不是仅 diff）

| # | 用户期望 | 期望结果 |
|---|---|---|
| E1 | agent 深读的仓库是 feature 提交的完整树 | `prepareAgentWorkspace(ref=target)` 检出的 commit == `rev-parse feature` |
| E2 | diff 只是入口，agent 能读未改动文件 | worktree 检出的是完整提交（含 main 里没有的 drop.go 之外的现有文件） |

### F. 两个入口（MR 导入 vs MR 触发）base/target 方向一致

| # | 用户期望 | 期望结果 |
|---|---|---|
| F1 | `/api/gitlab/import` 导入的产物，base/target 语义与触发路径一致 | `store.base = target_branch（main）`、`store.target = source_branch（feature）` |
| F2 | webhook 自动评审同口径 | payload/产物 `base = target_branch`、`target = source_branch` |

## 明确不覆盖

- **真实 GitLab 远端网络**：clone/真实 diff 用**本地 git 仓库 + mock gitlab.getProject 返回本地克隆地址**即可确定性覆盖，不依赖 Docker GitLab 在线（真机回归另行用 `127.0.0.1:8929` 手动跑）。
- **fork MR（source_project_id != target_project_id）**：`resolveMrRepo` 只 clone source 项目，fork 的 target 分支可能陈旧导致 merge-base 偏老 —— 属已知局限，不在本次修复范围（记录风险，见报告）。
- **agent 真实 LLM 调用**：E 只验证「检出到哪个 commit」（纯 git 层面），不跑真 agent（集成环境）。
