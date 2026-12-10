# 流程图的前置条件：组合里有本地 agent 就够，不再与「深读」开关绑定

## 背景与现场

2026-12-04 用户报障：GitLab webhook 地址上明确写了 `flowchart=1`，MR 自动评审跑完却**一张流程图都没有**，
进度里也看不到任何跟流程图有关的行。

现场数据（用户配置）：

- webhook URL：`/api/webhook/gitlab?skipDirs=docs%2Ctests&skipNonCode=1&flowchart=1&journey=1`
- 评审组合 `默认组合`：`models=[main-model]`、`agents=[main-agent]`、`viaAgent=true`
- 进度：`组合「[object Object]」展开为 2 个生成器（main-model、a5cfdc7d9）`

## 根因（三处判据各说各话）

流程图能不能画，历史上被三个地方分别判定，口径互不相同：

| 位置 | 旧判据 | 后果 |
|---|---|---|
| 前端「含流程图」勾选框 | 组合有 agent **且** `viaAgent` | 默认组合能勾（`viaAgent=true`） |
| webhook 入口 `presetHasAgentDeepRead` | 组合有 agent **且** `viaAgent` | 能通过，`flowchart` 被下发 |
| 引擎 `explainer.js` 的 `wantFc` | `payload.flowchart && payload.viaAgent` | **卡在这里** |

而 `viaAgent` 在引擎里已经不是「有没有 agent 参与」的意思了：说明侧一旦勾了 ≥2 个生成器
（默认组合就是 main-model + main-agent），走的是「逐处择优」（`multiExplainFile`），
`payload.viaAgent=true` 在择优路径下会被忽略（`if (!done && viaAgent)` 永远进不去），
于是画流程图的开关被一个「本次其实没生效」的字段否掉了 —— 静默失败，用户无从得知。

同一个根因还带出第二个问题：收尾的来源标注 `allAgent/mixed` 也只看 `viaAgent`，
择优路径下一份 agent 深读出来的说明会被标成「模型直连」（来源不真实，违反 INV-7）。

## 验收点

| # | 用户期望（不看代码能判断对错） | 期望结果 |
|---|---|---|
| F1 | 组合里同时有模型和 agent（`viaAgent=true`）时勾了「含流程图」，说明跑完必须有流程图 | 每个非测试改动 hunk 一份 HTML |
| F2 | 同一个组合把 `viaAgent` 改成 false（只走择优）时，流程图**仍然**要生成 | 与 F1 一致 |
| F3 | webhook URL 写 `flowchart=1` + 组合里有 agent，任务真的带上了 flowchart | 队列 payload `flowchart === true` |
| F4 | webhook URL 写 `flowchart=1` + 组合里**没有** agent，不假装生成，要写明原因 | 返回 `webhookNotes` 含「流程图未生成」 |
| F5 | 组合里没有 agent 时，界面的「含流程图」勾选框不可用，并说明原因 | 置灰 + `aria-disabled=true` + 原因文案 |
| F6 | 说明确实由本地 agent 深读产出时，来源标注不能写「模型直连」 | `meta.generator` = `local-agent` 或 `mixed` |
| F7 | 测试/规格文件、按设置跳过的文档文件仍不出流程图（原有口径不变） | 照旧跳过 |

## 形态矩阵

| 形态 | 场景 | 覆盖 |
|---|---|---|
| 常态 | 组合 = 模型 + agent，`flowchart=1` | F1 / F3 |
| 变体 | 组合 = 模型 + agent 但 `viaAgent=false`（择优） | F2 |
| 前置缺失 | 组合里没有 agent | F4 / F5 |
| 来源标注 | agent 产出 / 部分文件 agent 失败 | F6 |
| 排除 | 测试文件 / 文档（按设置跳过） | F7 |

## 明确不做

- 不恢复「整窗深读」才能画流程图的旧口径 —— 择优路径下 agent 同样逐处深读仓库，条件已满足。
- 不在 `viaAgent=false` 且组合里没有 agent 时「用模型猜调用链」—— 模型看不到仓库全貌，画出来是编的。
- 保留组合原有 `viaAgent` 值。显式工具选择决定执行者，只有未提供选择的旧请求走原默认路径。
