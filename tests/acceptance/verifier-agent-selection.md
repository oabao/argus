# 验收点清单：复核方必须用「组合里勾选的那个 agent」

## 改动点

用户在评审组合里勾了 `csc`（或任意一个非 `main-agent` 的 agent），点发现详情里的「复核」，
**复核方就应该用这个 agent 去仓库取证**，而不是无声无息地变成「模型直连」，更不该在界面上
显示 `verifier-model` 却没有任何解释。

## 为什么会有这条

真实缺陷（2026-12-09 定位，非猜测）：

- 组合里勾了 `csc`（`a_489df21f`）→ **AI 说明 / AI 检查**确实用它（产物进度里能看到 `生成器 a_489df21f: 1/1 处`）。
- 但**复核**走的是 `agent.aiAnswer()`，它内部固定调 `agentConfig()`，而 `agentConfig()`
  只读 `settings.defaultAgentId`；该字段又被服务端硬约束成只能是 `main-agent`（`api.js:1474` 直接 400）。
- 于是 `settings.verify.verifier.agent` 虽然被读进来了，**却只当显示名用**，实际执行者永远是主 agent。
- 最坏的情况：`defaultAgentId` 为空 → `agentConfig()` 返回 `enabled:false` → `aiAnswer` 直接跳过
  agent 分支走模型，**既不报错也不写 warning**。用户在时间线里只看到
  「verifier-model · 模型直连，不可读仓库」，无从得知是「配了但没生效」。

用户原话：「明明配置了 agent，但为什么 review agent 没配置上去」——这条问得对，是代码没做到。

## 形态矩阵

复核不像 UI 那样分常态/放大态/窄屏，它的形态是**配置形态**，按「agent 选择链路」列：

| 形态 | 在哪 | 需要覆盖 |
|---|---|---|
| S1 显式指定 `verify.verifier.agent` = 池里某条 id | `resolveVerifierCfg()` 分支① | 是 |
| S2 显式指定的名称（label）而非 id | 同上 | 是 |
| S3 未指定 `verifier.agent`，池里有可用 agent | 分支②（与说明侧同源） | 是 |
| S4 指定的 id 已删除 / 已被停用 | 回落分支② | 是 |
| S5 池里一条可用 agent 都没有 | 返回 `null`，明确告知 | 是 |
| S6 `verifier.type = 'model'`（用户就要模型） | 完全跳过 agent，行为不变 | 是 |
| S7 不传 `verify` 段（老产物 / 老配置） | 默认 `type:'model'`，行为与改前逐字一致 | 是 |
| S8 agent 运行中途失败（桥接挂 / 超时） | 如实降级 + 写 warning，不假装成功 | 是 |
| S9 旧调用方不传 `cfgOverride` | 仍走 `agentConfig()`，与改前一致 | 是 |
| S10 capability 探测与实际复核用同一条 agent | 探测结论可信 | 是 |

## 验收点

| # | 用户期望（不看代码能判断对错） | 期望结果 |
|---|---|---|
| A1 | 我在组合里勾了 csc，复核就该用 csc | 复核记录里 `verifier.name` 是 csc，`type` 是 `agent` |
| A2 | 我手填了 `verify.verifier.agent = csc`（名称），复核就用 csc | 按名称也能命中，不要求用户记 id |
| A3 | 我没指定具体哪条，但池里有可用的，复核就用它 | 回落第一条可用 agent，不静默走模型 |
| A4 | 我指定的那条被删了/停用了，别静默变成模型直连 | 回落到可用条目，并在结果里说明 |
| A5 | 我一条 agent 都没配，那明确告诉我「没配」 | warnings 里有一句人能看懂的原因，不是空白 |
| A6 | 我选的就是「模型直连」，别偷偷去跑 agent | 不调 agent，`type:'model'`，无多余耗时 |
| A7 | 老配置（没有 verify 段）升级后行为不变 | 默认走模型直连，与改前一致 |
| A8 | agent 真挂了要说清楚，别让我以为它在取证 | 降级 + warning 写明原因，`type:'model'` |
| A9 | 时间线显示的「可读仓库 / 不可读仓库」必须是真的 | `actor` 由实际 trace 判定，不靠配置声明 |
| A10 | 页面上的能力探测结论要和真跑一次的结果一致 | 探测与实际复核解析到同一条 agent |
| A11 | 界面上记录的 agent 名字必须是真的执行者 | `name` 取实际 runner 的 label，不是配置里随手写的串 |

## 反向验证（先提交再撤防线；恢复只能 `cp /tmp/bak`，禁止 `git checkout --`）

| 改回旧行为 | 必须变红的用例 |
|---|---|
| 把 `aiAnswer` 第二参数去掉 / 调用处不传 `vRunner.cfg` | A1 / A3 / A10 —— 复核退回只认 `defaultAgentId` |
| 把 `resolveVerifierCfg()` 整体换成 `return null` | A1 / A2 / A3 / A4 全红（A5 仍绿，属真实行为：它测的就是「没有可用 agent」） |
| 去掉 `vRunner` 的「至少有一条可用」判断 | A5 / A10 变红（会把「没配」误报成可取证） |
| 把 `realToolExecution` 改回只看 `vCfg.type` | A9 变红（无 agent 时被误判成有工具） |

## 明确不覆盖

- **不改 `defaultAgentId` 的硬约束**（仍只允许 `main-agent`）：那是 v2.19 的产品决定，
  放开会连带影响组合兼容性（`main-agent` 这个 id 必须永远指向同一条配置）。本次只是让
  **复核这条链路**能按 `verify.verifier.agent` 选人，不动全局约束。
- **不给 `verify` 段补 UI**：本次只修「选了不生效」，界面上的配置入口是独立需求。
  用户暂时仍需手改 `settings.json` 或用接口写。
- **不动说明 / 检查侧**：它们本来就正确地按组合勾选走（`explainer.js:490`、`detector.js:662`）。
- **不动 `preset` / `env` 的必需性判定**：`agent.js:392` 的「预设才要密钥」逻辑保持原样
  —— 改造版 CLI（自带凭证、`preset` 为空）继续不需要填 env。
- **不改并发闸门**：`gate.agent` 的排队与上限语义不变，本次不碰。
