# 功能覆盖清单（人读版）

> 本文件由 `tests/coverage-report.js` 从 `tests/coverage.json` 生成，**不要手改**。
> 改清单 = 改 `coverage.json`，然后跑 `node tests/coverage-report.js`。

这份清单回答一个问题：**产品对用户承诺的每件事，是否都有一条能跑的用例**。
条目既包括功能接口，也包括 UI 布局与「数字/口径是否正确」——后两类最容易在改动中被悄悄破坏。

## 总览

- 条目总数：**238**
- 已覆盖 ✅ 211（89%） · 部分 ⚠️ 27 · 缺口 ❌ 0 · 人工 🔧 0
- P0 条目 89 条：可跑 89 条（其中 ⚠️ 部分覆盖 **3** 条）、**P0 缺口 0 条**（阻断发版，见文末）
  注意：「P0 缺口 0」不等于「P0 全绿」——`run-all.js` 的 `p0Gaps` 只数「没有可用 cases」的条目，partial 不算缺口，但也没全验。
- 按 `run-all.js` 的口径（cases 非空、文件存在、**且至少一条属于「发版时真会跑」的集合**）：可跑 238 条，不可跑 0 条（其中部分覆盖 27 条）——
  所以终端里看到的「缺口」会比上表多，差额就是那几条 `manual`（它们没有可执行文件，属正常）。

| 状态 | 含义 | 判定口径 |
| --- | --- | --- |
| ✅ 已覆盖 | 有能跑的用例 | `cases` 指向真实存在的文件，且断言覆盖该条目 |
| ⚠️ 部分 | 覆盖了一部分 | 有用例，但文档承诺的某些分支/口径没断言 |
| ❌ 缺口 | 没有用例 | `cases` 为空；`note` 必须写「缺什么、谁来补」 |
| 🔧 人工 | 只能人工验证 | 需要真实 agent / 系统环境 / 部署动作，自动化无意义 |

## 按类型

| 类型 | 条目 | ✅ | ⚠️ | ❌ | 🔧 | P0 缺口 |
| --- | --- | --- | --- | --- | --- | --- |
| 功能 | 96 | 79 | 17 | 0 | 0 | 0 |
| UI布局 | 30 | 24 | 6 | 0 | 0 | 0 |
| 准确性 | 46 | 44 | 2 | 0 | 0 | 0 |
| 健壮性 | 32 | 31 | 1 | 0 | 0 | 0 |
| 安全 | 24 | 24 | 0 | 0 | 0 | 0 |
| 兼容 | 3 | 2 | 1 | 0 | 0 | 0 |
| 发布 | 7 | 7 | 0 | 0 | 0 | 0 |
| **合计** | 238 | 211 | 27 | 0 | 0 | 0 |

## 按区域

| 区域 | 条目 | ✅ | ⚠️ | ❌ | 🔧 | P0 缺口 |
| --- | --- | --- | --- | --- | --- | --- |
| 仓库接入 | 12 | 9 | 3 | 0 | 0 | 0 |
| 走读视图 | 15 | 10 | 5 | 0 | 0 | 0 |
| AI 说明 | 21 | 18 | 3 | 0 | 0 | 0 |
| 改动流程图 | 11 | 11 | 0 | 0 | 0 | 0 |
| AI 评审发现 | 17 | 17 | 0 | 0 | 0 | 0 |
| 走读旅程 | 15 | 12 | 3 | 0 | 0 | 0 |
| 协作 | 7 | 7 | 0 | 0 | 0 | 0 |
| 知识库 | 8 | 8 | 0 | 0 | 0 | 0 |
| 规则库 | 2 | 2 | 0 | 0 | 0 | 0 |
| GitLab | 6 | 6 | 0 | 0 | 0 | 0 |
| 报告 | 9 | 7 | 2 | 0 | 0 | 0 |
| 团队与权限 | 17 | 14 | 3 | 0 | 0 | 0 |
| 数据与部署 | 8 | 8 | 0 | 0 | 0 | 0 |
| 评测台 | 5 | 5 | 0 | 0 | 0 | 0 |
| UI 布局 | 25 | 20 | 5 | 0 | 0 | 0 |
| 准确性 | 19 | 17 | 2 | 0 | 0 | 0 |
| 健壮性 | 9 | 9 | 0 | 0 | 0 | 0 |
| 安全 | 7 | 7 | 0 | 0 | 0 | 0 |
| 发布 | 6 | 6 | 0 | 0 | 0 | 0 |
| 守卫 | 3 | 3 | 0 | 0 | 0 | 0 |
| 接线与资产 | 7 | 7 | 0 | 0 | 0 | 0 |
| 文档一致性 | 6 | 6 | 0 | 0 | 0 | 0 |
| 组合覆盖 | 3 | 2 | 1 | 0 | 0 | 0 |

## 仓库接入（12 条：✅9 ⚠️3 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| ACC-01 | 本地目录接入：填路径 → 列出分支 → 建立比对 | 功能 | P0 | ✅ 已覆盖 | `tests/matrix/m1-shape-matrix.js`<br>`app/test/e2e_team.js` | 本地目录接入的接口链路（/api/repo 列分支 → /api/diff 建立比对）由 m1 在真实 HTTP 上跑；原 e2e_team 仍保留（MANUAL，发版可不跑） |
| ACC-02 | Git 地址克隆（含分批进度、目录已存在不覆盖） | 功能 | P0 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| HIST-01 | 两条历史记录来回切换不串：文件树/diff/产物计数各自恢复 | 准确性 | P0 | ✅ 已覆盖 | `tests/ui/u3-history.js` | u3 实跑 65 条：两条历史来回切、删一条、目录不存在时给可行动提示。 |
| ACC-03 | 拉取更新只 fetch 元数据，不动工作区 | 功能 | P1 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| ACC-04 | 分支下拉按最近提交排序 + 可输入筛选任意 ref | 功能 | P1 | ✅ 已覆盖 | `app/test/ui_skipdir.js` |  |
| ACC-05 | 历史记录恢复：仓库/分支/产物 | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u3-history.js`<br>`app/test/ui_history.js` | u3 自建实例覆盖：两条历史来回切不串、刷新仍在、删一条不影响另一条；原 ui_history 需外部实例，保留作补充 |
| ACC-06 | 空差异给出可行动空状态（不是「无匹配文件」） | 功能 | P1 | ⚠️ 部分 | `tests/matrix/m1-shape-matrix.js` | 后端侧已测（m1 7.1：/api/diff 200 + files=[] + totalHunks=0；7.3 key 照常；7.4/7.5 /api/generate 返回 400「两个分支没有代码差异」而非 500/假入队）。前端空态文案与「换个 base/target」入口仍无断言 → 待 u1/u2 或单独 ui 用例 |
| ACC-07 | 「浏览…」目录选择弹窗：上级 / 新建文件夹 / 选定路径 | 功能 | P1 | ⚠️ 部分 | `tests/ui/u7-gaps.js` | 服务端 /api/fs/list\|mkdir 已实现，无 UI 用例。属 UI 交互，建议并入 tests/ui/u1-layout.js（guard-ui）或单独 ui_fs.js |
| ACC-08 | Git 来源：代码目录留空落到 <站点>/repos；目标非空拒绝克隆并给两条路 | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c7-gaps.js` | 目标目录已存在且非空 → 拒绝克隆并给出可行动提示；用户原文件未被改动 |
| ACC-09 | 历史恢复 git 来源：先 fetch 更新；本地目录被删按原地址重克隆 | 功能 | P1 | ⚠️ 部分 | `tests/ui/u3-history.js`<br>`app/test/ui_history.js` | u3 覆盖「目录不存在 → 历史项给可行动提示、仍可点、重拉失败有提示」；fetch 更新分支仍靠人工 |
| ACC-10 | 首次引导：选站点工作目录 / 代码克隆目录 / 「用默认目录」，选完不再询问 | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 只有 /api/site/init 的越界校验（security_test）；引导弹窗与「用默认目录」路径无 UI 用例。建议 u1-layout 或单独 ui_site.js |
| HIST-02 | 历史记录刷新后仍在；删除一条不影响另一条 | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u3-history.js` |  |

## 走读视图（15 条：✅10 ⚠️5 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| VIEW-01 | 文件树状态徽章 A/M/D/R（含 GitLab 合成头） | 准确性 | P0 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| VIEW-02 | 懒加载：首屏占位 → 滚动加载 → 失败可重试 | 功能 | P0 | ✅ 已覆盖 | `app/test/ui_skipdir.js` |  |
| VIEW-03 | 路径含 b/ 片段（db/、lib/、web/）解析与回取正确 | 准确性 | P0 | ✅ 已覆盖 | `app/test/diffparse_test.js`<br>`tests/matrix/m2-diffpath-fuzz.js` | m2 随机 60 组覆盖 db/lib/web/job/abi 片段与 a//b/ 前缀，并断言每个解析 path 都能 git diff 回取；含 D1 重命名两侧都含 db/ |
| VIEW-05 | 排除目录/文件：左右两侧联动 + 眼睛开关 + 按仓库记忆 | 功能 | P0 | ✅ 已覆盖 | `app/test/ui_skipdir.js` |  |
| VIEW-04 | 行内/左右双视图切换不丢滚动位置与进度框 | 功能 | P1 | ✅ 已覆盖 | `app/test/ui_journey.js` |  |
| VIEW-06 | Markdown / HTML 预览（含 mermaid） | 功能 | P1 | ✅ 已覆盖 | `app/test/preview_test.js` |  |
| VIEW-07 | 文件树键盘导航（Tab 停靠、j/k、←→、回车） | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 容器可聚焦；按 j 后 .kb 当前行移动一格（键盘导航生效，不依赖鼠标） |
| VIEW-08 | 超大 diff 不卡（懒加载 + 计数） | 健壮性 | P1 | ⚠️ 部分 | `app/test/ui_skipdir.js` | 有懒加载用例，但没压过 1000+ 文件 |
| VIEW-09 | diff 行右缘按最高严重度着色（红/橙/黄/蓝） | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 无断言 risk 着色 class 的用例（可用注入 findings 夹具，不必真跑模型）。建议 guard-ui u2 补 |
| VIEW-10 | 锚点变化时提示「重建有差异的部分」 | 功能 | P1 | ✅ 已覆盖 | `app/test/stale_test.js` |  |
| VIEW-11 | 文件树工具条：全部加载 / 全部展开 / 👁 显示已排除 三键语义 | 功能 | P1 | ⚠️ 部分 | `app/test/ui_skipdir.js` | 眼睛开关左右联动有护栏；「全部加载」「全部展开/折叠」无断言（大 diff 下尤其重要） |
| VIEW-12 | 全部改动被排除时 diff 给「显示这些文件」而非空白 | 功能 | P1 | ⚠️ 部分 | `app/test/ui_skipdir.js` | 已排除计数有覆盖；「全部被排除」空态文案与按钮未断言 |
| VIEW-13 | 从旅程/说明卡跳到被排除文件时自动切到「显示已排除」 | 功能 | P1 | ⚠️ 部分 | `tests/ui/u7-gaps.js` | 跨组件联动无用例（skipdir 只测树与 diff 自身）。建议 guard-ui u1 补 |
| VIEW-14 | 说明卡：悬停预览 / 点击钉住 / 再点取消 / 拖选文本不误触发 | 功能 | P1 | ⚠️ 部分 | `tests/ui/u7-gaps.js` | v2.6.30 行为，零 UI 用例。可用 Playwright 对 .card 断言显隐 |
| VIEW-16 | 上下文行可继续展开（diff 折叠行加载更多） | 功能 | P2 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 文档承诺「上下文行可继续展开」，无用例（含折叠行展开后行号是否连续） |

## AI 说明（21 条：✅18 ⚠️3 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| EXP-01 | 模型直连 / 本地 agent 两种模式与来源标注 | 功能 | P0 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| EXP-02 | 成本预估 + 高成本二次确认 + 服务端复核 | 功能 | P0 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| EXP-03 | 生成范围：只补缺失 / 全部重算 / 仅此文件 | 功能 | P0 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| EXP-04 | 锚点增量：内容不变则复用，变则重生成 | 准确性 | P0 | ✅ 已覆盖 | `app/test/stale_test.js` |  |
| EXP-05 | 断点续跑：取消/重启后只补剩余 | 健壮性 | P0 | ✅ 已覆盖 | `app/test/job_background_test.js` |  |
| EXP-09 | 生成过程中已完成的说明能当场看到 | 功能 | P0 | ✅ 已覆盖 | `app/test/ui_live_progress.js` |  |
| EXP-10 | 勾「用知识库」时生成不炸且分支对齐生效 | 健壮性 | P0 | ✅ 已覆盖 | `app/test/findings_fail_test.js` | v2.15.16 事故：payload 越界 |
| EXP-11 | 文件过滤：跳过目录 / 跳过非代码文档，说明与检查同口径、按仓库记忆 | 功能 | P0 | ⚠️ 部分 | `app/test/ui_skipdir.js`<br>`tests/matrix/m1-shape-matrix.js` | m1 5.0~5.5 只跑「skipDirs=['docs'] + skipNonCode=true」一体：标签「已跳过 2」、进度「按过滤规则跳过 2 个文件」、docs/guide.md 与 static/logo.png 不进产物。缺：跳过目录单独、跳过非代码单独、以及「说明 vs 检查同口径」的对照；ui_skipdir 补左右联动与记忆 |
| EXP-16 | 停止语义：当前文件跑完再停、已生成保留、可按「只补缺失」续跑 | 功能 | P0 | ✅ 已覆盖 | `app/test/ui_live_progress.js`<br>`app/test/job_background_test.js` |  |
| EXP-19 | agent 读的必须是目标提交：工作区 / 临时 worktree / 建不出来如实告知 | 准确性 | P0 | ✅ 已覆盖 | `app/test/worktree_test.js` |  |
| EXP-06 | 本次改动背景注入 + 超长提炼 + 与代码冲突以代码为准 | 功能 | P1 | ✅ 已覆盖 | `app/test/intent_test.js` |  |
| EXP-07 | 说明卡：追问 / 划词 / 实时解读 / 保存为正式说明 | 功能 | P1 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| EXP-08 | 审稿与批量修正（只有分更高才写回） | 功能 | P1 | ✅ 已覆盖 | `app/test/critic_test.js` |  |
| EXP-12 | 背景 >2000 字提炼为要点注入，原文落盘 intents/ 不丢 | 准确性 | P1 | ✅ 已覆盖 | `app/test/intent_test.js` |  |
| EXP-13 | 长背景 + 知识库落 .argus/（README/intent/kb）供 agent 自读，用完即删 | 功能 | P1 | ✅ 已覆盖 | `app/test/agentctx_test.js` |  |
| EXP-15 | 发现跳转到说明卡后的「上一条/下一条/回到列表」与 n/p 一致 | 功能 | P1 | ⚠️ 部分 | `tests/ui/u7-gaps.js` | ui_findings_fail 只测失败态，未测逐条走查导航；建议 guard-ui u2 或 ui_findings_fail 扩展 |
| EXP-17 | 背景为空时先提醒一次（仍然不填 / 回去填写） | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 背景为空时点生成会先弹提醒（intentWarnMask）或成本确认窗，不会直接开跑 |
| EXP-18 | 「测试模型」用未保存表单值、五阶段诊断、诊断信息可复制且 Key 脱敏 | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | 五阶段实测：缺 Base URL→stage=config(400)、连不上→network、端点 500→http、返回 HTML→parse、成功→ok+ms；副模型 testTarget=reviewModel 可单独测 |
| EXP-20 | 清除记录：列出全部范围、输入「删除」才执行、知识库与归档不受影响 | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 危险操作无用例，且无前端确认断言。建议 guard-ui u1 补（输入错误文字时按钮不可用） |
| EXP-21 | 单处「按意见重写」出建议稿不覆盖原文，点「采用此稿」才写回 | 功能 | P1 | ✅ 已覆盖 | `app/test/critic_test.js` |  |
| EXP-14 | 复用本地 agent 会话：换提交自动换会话 / 24h / 10 次 / 加锁 / 失败退回 | 功能 | P2 | ⚠️ 部分 | `tests/checks/c10-ops.js` | 开关可保存回读、engine/agent.js 真的消费 agentSessionReuse（不是死开关）、有 24h/10 次失效上限；`--resume` 实际行为需真实 agent CLI，仍属人工确认 |

## 改动流程图（11 条：✅11 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| FLOW-01 | 仅 agent 模式生成；测试文件自动跳过 | 功能 | P1 | ✅ 已覆盖 | `app/test/flowchart_test.js` |  |
| FLOW-02 | 调用链/业务链/影响范围渲染 + 深度口径 | 功能 | P1 | ✅ 已覆盖 | `app/test/flowchart_test.js` |  |
| FLOW-03 | 代码抽屉：git show 取源码、搜索、回到改动行 | 功能 | P1 | ✅ 已覆盖 | `app/test/worktree_test.js` |  |
| FLOW-04 | 每侧节点上限 12 + 「还有 N 个未画出」可展开 + 深度只算已画出部分 | 准确性 | P1 | ✅ 已覆盖 | `tests/checks/c7-gaps.js` | validateFlowcharts 纯函数：20 个 callers → 保留 12、more=8、overflow 8 条；80 → overflow 50 条且 more 如实给 68；无效 hunkId 进 dropped |
| FLOW-05 | 代码抽屉全文：以上下各 1000 行取窗、边界才加载、可收起回片段 | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c8-gaps.js` | mode=full：默认上下各 1000 行取窗、from/to 按区间、hasBefore/hasAfter 边界、total 如实、越界夹取不 500 |
| FLOW-06 | 抽屉搜索：≥2 字符 / 停顿 250ms / 命中标黄与 3/17 / 声明行优先 / 只看声明 | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c8-gaps.js` | mode=find：命中数与行号准确、声明行置顶（第 1500 行声明排在第 10 行调用之前）、>200 标 truncated、空词 400 |
| FLOW-08 | 定位兜底：只给文件名时按清单找，同名优先同目录并注明 N 个同名 | 准确性 | P1 | ✅ 已覆盖 | `tests/checks/c8-gaps.js` | 只给文件名：ambiguous=2 如实、hint 决定选同目录那个（两个方向都验）、不存在时 404 且提示可读 |
| FLOW-09 | 导出件降级：无 key 不挂节点链接、全文/上下文禁用、复制位置仍可用 | 功能 | P1 | ✅ 已覆盖 | `app/test/flowchart_test.js` |  |
| FLOW-10 | 测试/规格文件自动跳过；「文档改动也生成流程图」开关生效 | 功能 | P1 | ✅ 已覆盖 | `app/test/flowchart_test.js` |  |
| FLOW-11 | 生命周期：说明重建则流程图同步重建；orphan/清空产物时删除，不留「新说明+旧图」 | 准确性 | P1 | ✅ 已覆盖 | `tests/checks/c7-gaps.js` | 清空产物后 data/flowcharts/<key>/<hunk>.html 一并删除（不留「新说明 + 旧图」） |
| FLOW-07 | 抽屉「⌖ 回到改动行」浮出条件；Esc 先清搜索再关抽屉 | 功能 | P2 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 键盘与锚点交互无用例 |

## AI 评审发现（17 条：✅17 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| FND-01 | 单模型/并行/纯 agent 三种模式 | 功能 | P0 | ✅ 已覆盖 | `app/test/findings_mode_test.js` |  |
| FND-02 | 契约校验：非法输出拒收并重试 | 健壮性 | P0 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| FND-04 | 人守门：采纳/驳回/重开 + 处置留痕 | 功能 | P0 | ✅ 已覆盖 | `app/test/consistency_test.js` |  |
| FND-05 | 全失败不显示「✓ 未发现问题」，给出每评审器原因 | 健壮性 | P0 | ✅ 已覆盖 | `app/test/findings_fail_test.js` | v2.15.12 事故 |
| FND-06 | 中途停止：未跑到的文件不算「没问题」 | 健壮性 | P0 | ✅ 已覆盖 | `app/test/ui_findings_fail.js` | v2.15.13 事故 |
| FND-07 | 失败摘要 + 只重试失败文件 | 功能 | P0 | ✅ 已覆盖 | `app/test/ui_findings_fail.js` |  |
| FND-10 | 失败原因归类人话（连不上/鉴权/404/限流/5xx/超时/桥接/契约）且凭据打码 | 安全 | P0 | ✅ 已覆盖 | `app/test/findings_fail_test.js` |  |
| FND-11 | 「重试这 N 个文件」只重查失败、旧发现不删、成功后整体替换 | 功能 | P0 | ✅ 已覆盖 | `app/test/ui_findings_fail.js` |  |
| VFY-01 | 复核一条发现：隔离上下文的质疑方去仓库取证，命中反例则降级并保留原级别 | 准确性 | P0 | ✅ 已覆盖 | `tests/checks/c13-verify-api.js` | c13 端到端：verification 落盘（含 counter/commands/premises/rule），blocker→major，severity 仍保留原值可追溯 |
| VFY-02 | 复核的权限边界：viewer 403、reviewer 可用 | 安全 | P0 | ✅ 已覆盖 | `tests/checks/c13-verify-api.js`<br>`tests/checks/c3-authz.js` | c13 实测 viewer 403 / reviewer 200；c3 的权限矩阵也覆盖该路由 |
| VFY-03 | 复核失败（模型不可用/输出非 JSON）逐条降级为 unverified，不 5xx、不改级别 | 健壮性 | P0 | ✅ 已覆盖 | `tests/checks/c12-verify.js`<br>`tests/checks/c13-verify-api.js` | c12 的 R0 分支 + c13 的模型不可用实测：宁可不判，也不乱降 |
| VFY-04 | 判定规则确定：R1 反例→降一档 / R2 前提未验证→上限 major / R3 无证据→不改级别 / R4 有据→维持 | 准确性 | P0 | ✅ 已覆盖 | `tests/checks/c12-verify.js` | c12 31 条纯函数断言；同一输入两次判定完全一致（不依赖模型，可复现） |
| FND-03 | 跨评审器合并 + detectedBy 共识标注 + LLM 仲裁 | 功能 | P1 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| FND-08 | 副模型可单独测连（主模型通 ≠ 副模型可用） | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | c9 实跑：POST /api/llm/test 带 testTarget=reviewModel + reviewModelId → ok=true（主模型通不代表副模型可用，这条单独测副模型） |
| FND-09 | 大文件自动分批（每批 2 处改动）避免输出截断漏评 | 健壮性 | P1 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | 单文件 5 处改动 → 拆成多批调用（实测 6 次请求 ≥2），不是一次塞爆 |
| FND-13 | 评审策略段控三档：「本地 agent」档仅在开启 agent 时出现 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 按钮 display:none 的逻辑无断言；属权限/配置态可见性 |
| FND-12 | LLM 仲裁：近似重复交主模型终审、失败回退确定性合并不丢发现 | 功能 | P2 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | 仲裁关：提示词无仲裁要求；仲裁开 + 并行两评审器 → 调用数从 2 增到 ≥3（真的多发了合并请求） |

## 走读旅程（15 条：✅12 ⚠️3 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| JR-01 | 生成入口：随说明一起 / 只生成旅程 | 功能 | P0 | ✅ 已覆盖 | `app/test/ui_journey_autochain.js` |  |
| JR-02 | 严格 1:1：节点集合 = 改动集合 | 准确性 | P0 | ✅ 已覆盖 | `app/test/journey_test.js` |  |
| JR-03 | 骨架分批：169 处也能排出逻辑顺序 | 健壮性 | P0 | ✅ 已覆盖 | `app/test/journey_test.js` | v2.15.11 事故 |
| JR-04 | 降级三态（no-llm / order-by-path / skeleton-invalid / nodes-missing / partial） | 健壮性 | P0 | ✅ 已覆盖 | `app/test/ui_journey_degrade.js` |  |
| JR-05 | 知识点：别名容错 + 空则补一次 + 为空给原因 | 功能 | P1 | ✅ 已覆盖 | `app/test/journey_test.js` |  |
| JR-06 | 设计说明区块：排序原则/前后 3 步/跳转/自检 | 功能 | P1 | ✅ 已覆盖 | `app/test/ui_journey_design.js` |  |
| JR-07 | 人工顺序（拖动）+ 覆盖确认 + 位置记忆 | 功能 | P1 | ✅ 已覆盖 | `app/test/ui_journey.js` |  |
| JR-08 | 排队生成 + 取消排队 | 功能 | P1 | ✅ 已覆盖 | `app/test/ui_journey_queue.js` |  |
| JR-09 | 缩放四档 + 筛选条只改视图不改数据 | 功能 | P1 | ✅ 已覆盖 | `app/test/ui_journey.js` |  |
| JR-10 | 已读三态（白/黄/绿）+ 节点右侧评论数 | 功能 | P1 | ⚠️ 部分 | `app/test/ui_journey.js` | 已确认态有覆盖；节点评论数未断言 |
| JR-11 | 抽屉键盘：↑↓ 换步 / Enter 打开当前处 / Esc 收起，一次只关一层 | 功能 | P1 | ⚠️ 部分 | `app/test/ui_journey.js` | 换步有覆盖；「上层有卡片时一次 Esc 只关一层」未断言 |
| JR-12 | 位置记忆：步数/缩放/筛选/滚动；开说明卡收起、关闭后回原位 | 功能 | P1 | ⚠️ 部分 | `app/test/ui_journey.js` | 位置记忆有覆盖；「说明卡开合后回原位」未覆盖 |
| JR-13 | 排队按评审记：切仓库回来仍在、换评审不串 | 功能 | P1 | ✅ 已覆盖 | `app/test/ui_journey_queue.js` |  |
| JR-14 | 上千处改动全量展示，缩放只改呈现密度不分页不截断 | 健壮性 | P1 | ✅ 已覆盖 | `tests/checks/c8-gaps.js` | 1000 处改动：totalHunks=1000、旅程节点 1000 个、id 无重复、strict 1:1，降级来源如实标注 |
| JR-15 | 旅程接口权限：读 viewer / 写（generate\|order\|progress）developer | 安全 | P1 | ✅ 已覆盖 | `tests/checks/c3-authz.js` | c3「旅程权限」小节 10 条：GET /api/journey viewer 可读，generate/order/progress viewer 403、developer 通过 |

## 协作（7 条：✅7 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| COL-01 | 行级评论 / 线程回复 / resolve / @提及 | 功能 | P0 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| COL-02 | AI 采纳落为「AI 草稿」评论并留痕 | 功能 | P1 | ✅ 已覆盖 | `app/test/consistency_test.js` |  |
| COL-03 | 评论弹窗三种关闭（右上 × / Esc / 点遮罩） | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 无 UI 用例断言三种关闭路径 |
| COL-04 | 成员 chips 点一下插入 @用户名；被 @ 的人可见提及 | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | @ 提及零用例（成员列表接口存在）。建议 guard-ui u1 |
| COL-05 | 线程 resolve / reopen 与解决人、时间留痕 | 功能 | P1 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| COL-07 | 线程按 hunkId 锚定：代码内容变化后线程仍在、不串到别的改动 | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c7-gaps.js` | 重新加载同一评审后线程仍锚在原 hunkId，不串到其它改动 |
| COL-06 | 评论署名 = 登录账号（显示名优先）；免登录模式记 local 且无 @ 能力 | 功能 | P2 | ✅ 已覆盖 | `tests/checks/c7-gaps.js` | 署名 = 显示名优先（v2.15.20 修：原来只用用户名，与 06-协作 文档不符）；@用户名 原文保留 |

## 知识库（8 条：✅8 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| KB-02 | Git 来源：浅克隆/子目录/白名单/上限/凭证脱敏 | 功能 | P0 | ✅ 已覆盖 | `app/test/kbsource_test.js` |  |
| KB-03 | 分支对齐握手：缺分支让用户选或本次不用 | 功能 | P0 | ✅ 已覆盖 | `app/test/ui_kb_git.js` |  |
| KB-06 | 模型模式只注入与 target 分支对齐的文档；手工文档不受分支限制 | 准确性 | P0 | ✅ 已覆盖 | `app/test/kbsource_test.js` |  |
| KB-01 | 手工上传文档并参与检索 | 功能 | P1 | ✅ 已覆盖 | `app/test/run_tests.js`<br>`tests/matrix/m1-shape-matrix.js` | m1 1A/1B 断言 useKb=true 时进度出现「命中知识库」（证明 KB 分支真走到）；1C/1D 覆盖发现检查的 KB 分支。注意 m1 有 5 条断言依赖服务端进度/log 文案原文（「已跳过 2」「按过滤规则跳过 2 个文件」「命中知识库」「2 个评审器并行」「未处理异常」），改文案会连带红，属刻意 |
| KB-04 | 同步失败用快照 + 如实标注 commit/时间 | 健壮性 | P1 | ✅ 已覆盖 | `app/test/kbsource_test.js` |  |
| KB-05 | 单分支 200 篇 / 2MB / 单篇 512KB 截断并标「已截断」；单仓库最多 5 个来源 | 功能 | P1 | ✅ 已覆盖 | `app/test/kbsource_test.js` |  |
| KB-07 | agent 模式文档按原目录落 .argus/kb/<仓库名>，可按路径直读 | 功能 | P1 | ✅ 已覆盖 | `app/test/agentctx_test.js` |  |
| KB-08 | kbgit/ 是缓存：删掉不影响配置与已同步文档，下次生成重拉 | 健壮性 | P2 | ✅ 已覆盖 | `tests/checks/c7-gaps.js` | 删掉 data/kbgit/ 后知识库配置与已同步文档仍在、接口不 500（缓存可删） |

## 规则库（2 条：✅2 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| RUL-01 | 维度开关 + 自定义规则注入提示词 | 功能 | P1 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| RUL-02 | 停用维度不进提示词；自定义规则原文注入检查提示词 | 功能 | P1 | ✅ 已覆盖 | `app/test/run_tests.js`<br>`app/test/e2e_team.js` |  |

## GitLab（6 条：✅6 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| GL-06 | Webhook：令牌校验失败直接拒绝、同 MR 同头提交并发只跑一次 | 安全 | P0 | ✅ 已覆盖 | `app/test/hardening_test.js` |  |
| GL-01 | 导入 MR（合成 diff 头）+ 打开 MR | 功能 | P1 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| GL-02 | 回写评论（范围 1/2/3）+ Webhook 幂等 | 功能 | P1 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| GL-04 | merge 事件自动归档进报告中心 | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | 假 GitLab 导入 MR → merge webhook（X-Gitlab-Token 校验）→ 报告中心 +1 条、archivedBy=merge、同 MR 同头提交重放幂等 |
| GL-03 | 未配置时状态明确、接口可预期报错 | 健壮性 | P2 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | 未配置/不可达时：status 如实回显配置、真拉项目列表返回 5xx 可读错误（不静默空列表） |
| GL-05 | 纯 MR 模式无本地仓库时退回模型直连；MR 模式预览不支持给出提示 | 健壮性 | P2 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | 配置齐全时 status 200；不可达时 status 如实回显配置，真拉项目列表返回 5xx 可读错误（不静默空列表） |

## 报告（9 条：✅7 ⚠️2 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| RPT-01 | 导出 HTML/Markdown（自包含）+ 归档快照 | 功能 | P0 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| RPT-04 | 归档是冻结快照：之后说明/发现再变，归档件不变 | 功能 | P0 | ⚠️ 部分 | `app/test/run_tests.js` | 只测「归档→列表→读取→删除」；没有「归档后改产物，再读归档件仍为旧内容」的断言。建议补在 run_tests 报告中心块 |
| RPT-06 | 报告内容完整性：执行摘要/风险清单/说明汇编/讨论纪要/模型透明度附录 | 准确性 | P0 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| RPT-07 | 导出件自包含：不引用外网、不出现本地绝对路径与未替换占位符 | 准确性 | P0 | ✅ 已覆盖 | `tests/checks/c4-report-export.js` | c4 实跑 108 条：HTML 自包含（无外链/无本地绝对路径/无占位符）+ MD 结构规范。 |
| RPT-08 | 导出件里的数字 == 源产物实际数字（改动处/覆盖/发现/讨论四处对账） | 准确性 | P0 | ✅ 已覆盖 | `tests/checks/c4-report-export.js` | c4 对账四处：改动处总数 / 已覆盖 / 发现按严重度 / 讨论条数。 |
| RPT-02 | 讨论纪要 + 模型透明度附录 | 功能 | P1 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| RPT-03 | 报告中心列表/查看/删除（不影响源报告） | 功能 | P1 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| RPT-05 | 报告中心删除只清归档，不影响源评审与产物 | 功能 | P1 | ⚠️ 部分 | `app/test/run_tests.js` | 测了删除后归档消失；未断言源 store 的说明/发现仍在 |
| RPT-09 | Markdown 导出：代码块成对闭合、表格列数一致、标题不跳级 | 准确性 | P2 | ✅ 已覆盖 | `tests/checks/c4-report-export.js` |  |

## 团队与权限（17 条：✅14 ⚠️3 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| AUTH-01 | 首次创建所有者 / 邀请制 / 关闭注册 | 功能 | P0 | ✅ 已覆盖 | `tests/ui/u6-signup.js`<br>`app/test/ui_auth.js` | u6 覆盖首次引导（第一个账号=owner）、弱口令拒绝、已有账号后自助注册关闭；邀请制开关由 c3 覆盖 |
| AUTH-02 | 五级角色权限矩阵（越权必须 403） | 安全 | P0 | ✅ 已覆盖 | `tests/checks/c3-authz.js`<br>`app/test/e2e_team.js` | c3 实跑 400 条（88 路由 × 5 角色）+ 匿名 401 82 条，远超原 e2e_team 的 10 项 |
| AUTH-03 | viewer 仓库路径白名单 | 安全 | P0 | ✅ 已覆盖 | `app/test/security_test.js` |  |
| AUTH-04 | 会话：落盘重启不掉线、停用即失效、7 天过期 | 功能 | P0 | ✅ 已覆盖 | `app/test/session_test.js` |  |
| AUTH-08 | 密码 scrypt + 随机盐，users.json 不明文落盘 | 安全 | P0 | ✅ 已覆盖 | `tests/checks/c1-credentials.js` | 直接读磁盘 users.json 校验 scrypt+随机盐，不信任接口自述 |
| AUTHZ-01 | 全路由 × 五角色矩阵：低角色必须 403，够角色不得 401/403 | 安全 | P0 | ✅ 已覆盖 | `tests/checks/c3-authz.js` | c3 实跑 589 条：88 条路由 × 5 角色 = 400 条矩阵 + 匿名 82 + 提权 23。 |
| AUTHZ-02 | 未登录访问受保护路由一律 401（公开接口除外） | 安全 | P0 | ✅ 已覆盖 | `tests/checks/c3-authz.js` |  |
| AUTHZ-03 | 不得提权：admin 不能创建 owner/admin，非 owner 不能删除用户 | 安全 | P0 | ✅ 已覆盖 | `tests/checks/c3-authz.js`<br>`tests/ui/u6-signup.js` |  |
| AUTHZ-04 | 停用/登出后旧会话立刻失效 | 安全 | P0 | ✅ 已覆盖 | `tests/ui/u6-signup.js`<br>`tests/checks/c3-authz.js` |  |
| AUTH-05 | 同机多实例会话互不顶替（cookie 带端口） | 功能 | P1 | ✅ 已覆盖 | `app/test/multi_instance_auth_test.js` |  |
| AUTH-06 | 登录限流与锁定 | 安全 | P1 | ✅ 已覆盖 | `tests/checks/c3-authz.js`<br>`app/test/e2e_team.js` | c3「登录限流」小节 5 条：连续 5 次错→401、锁定期正确密码也 401、提示可读、按 IP+账号计（不牵连他人） |
| AUTH-07 | 用户管理：创建（显示名可选）/ 改角色 / 重置密码只展示一次 / 停用 / 删除 | 功能 | P1 | ⚠️ 部分 | `app/test/security_test.js`<br>`app/test/run_tests.js` | 只有路由权限断言；创建/重置/停用/删除的行为无用例 |
| AUTH-10 | cookieName 自定义；旧名 crv_token 只读兼容 | 兼容 | P1 | ⚠️ 部分 | `app/test/multi_instance_auth_test.js` | 端口隔离已覆盖；旧 cookie 名兼容与自定义名称未断言 |
| AUTHZ-05 | 评测台双门禁：非 owner 403，benchEnabled=false 时 owner 也 403 | 安全 | P1 | ✅ 已覆盖 | `tests/checks/c3-authz.js` |  |
| AUTHZ-06 | 旅程接口：读归 viewer，写（generate/order/progress）归 developer | 安全 | P1 | ✅ 已覆盖 | `tests/checks/c3-authz.js` |  |
| AUTHZ-07 | 同一套界面在五个角色下的入口可见性（用户管理/评测台/报告中心） | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u6-signup.js` |  |
| AUTH-09 | 预置所有者 auth.owner 跳过引导；auth.enabled:false 免登录 | 功能 | P2 | ⚠️ 部分 | `tests/checks/c3-authz.js`<br>`app/test/e2e_smoke.js` | c3「免登录模式」小节：匿名 /api/auth/me 200 且 role=owner、写操作不被 403（矩阵整体关闭）；auth.owner 预置分支仍靠人工 |

## 数据与部署（8 条：✅8 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| DATA-07 | 站点目录不得指向 app/public 之内（init 校验） | 安全 | P0 | ✅ 已覆盖 | `app/test/security_test.js` |  |
| DATA-01 | 站点工作目录热切换 + 数据布局 | 功能 | P1 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| DATA-02 | v1 数据目录直接可用（锚点一致） | 兼容 | P1 | ✅ 已覆盖 | `app/test/consistency_test.js` |  |
| DATA-04 | 启动前自检（Node/git/端口/文件/目录） | 发布 | P1 | ✅ 已覆盖 | `tests/checks/c10-ops.js` | 静态实跑：start.sh/start.bat 存在，且自检覆盖 Node 版本、git、端口、应用文件、--check 模式、失败修复指引 |
| DATA-08 | 数据布局与命名（reviews/flowcharts/kb/kbgit/intents/meta/reports/rules.json/users.json/site.json） | 兼容 | P1 | ✅ 已覆盖 | `tests/checks/c7-gaps.js` | data/ 下 reviews/flowcharts/reports/meta 就位；reviews 按 <16 位 hex>.json 落盘 |
| DATA-03 | 企业组件：S3/MinIO、SQLite/PG、Redis 队列（缺配置明确报错） | 功能 | P2 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| DATA-05 | CRV_HOST / 端口 / 反代路径 | 功能 | P2 | ✅ 已覆盖 | `tests/checks/c10-ops.js` | 端口参数生效（/api/version 有 pid）、cookie 名带端口后缀（同机多实例互不顶替）、默认只绑回环 |
| DATA-06 | 备份=拷贝整目录；迁移=拷到同路径后站点引导指过去 | 功能 | P2 | ✅ 已覆盖 | `tests/checks/c10-ops.js` | 备份=整目录拷贝；新实例 site/init 指到拷贝目录后：needSetup=false、原账号可登录、旧评审 key 仍可读回 |

## 评测台（5 条：✅5 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| BENCH-05 | 仅 owner 可见可用（入口隐藏 + 接口 403），设置开关显式开启 | 安全 | P1 | ✅ 已覆盖 | `tests/checks/c3-authz.js`<br>`tests/ui/u6-signup.js` | c3「评测台双门禁」10 条（非 owner 403、benchEnabled=false 时 owner 也 403）；u6 验入口可见性 |
| BENCH-01 | 多模式对比 + 六维权重 + 匿名 A/B/C + 推荐 | 功能 | P2 | ✅ 已覆盖 | `app/test/bench_test.js` |  |
| BENCH-02 | 存为副本多版本共存；同比对校验；列表当前比对置顶；改名与恢复自动名 | 功能 | P2 | ✅ 已覆盖 | `app/test/bench_test.js` |  |
| BENCH-03 | 评委匿名 A/B/C + 逐处乱序；映射只存评分记录 | 准确性 | P2 | ✅ 已覆盖 | `app/test/bench_test.js` |  |
| BENCH-04 | 六维权重归一化 / 存为默认 / 报告内实时重算不改归档 | 准确性 | P2 | ✅ 已覆盖 | `app/test/bench_test.js` |  |

## UI 布局（25 条：✅20 ⚠️5 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| CTRL-01 | 135 个按钮逐个：点击有可见反馈且不产生未捕获异常 | UI布局 | P0 | ✅ 已覆盖 | `tests/ui/u5-controls.js` | u5 实跑 659 通过：135 个按钮全部点过；其中 24 个「前置未满足时静默」的按钮登记为已知体验问题（F-01/F-02），修好后需从 KNOWN_SILENT 删除。 |
| CTRL-02 | 危险按钮（删除/清空/重置）必须二次确认，取消后无副作用 | UI布局 | P0 | ✅ 已覆盖 | `tests/ui/u5-controls.js` |  |
| UI-01 | 三档视口（1440/1024/768）关键区块可见且不重叠 | UI布局 | P0 | ✅ 已覆盖 | `tests/ui/u1-layout.js` | u1 实跑 61 通过 / 0 失败 / 3 跳过：每视口 3 条（三区块可见且有面积 / 两两交集面积=0 允许 1px / 主内容区无越界）+ 整页不横向溢出（1440=1440、1024=1024、768=768）。3 条 skip 是无任务时 #jobBar 高 0 的条件跳过 |
| CTRL-03 | 27 个遮罩/弹窗：可通过入口打开、三种方式关闭、关闭后主区恢复可点 | UI布局 | P1 | ⚠️ 部分 | `tests/ui/u5-controls.js` | u5 已覆盖 27 个遮罩的打开/三种关闭；「背景不可点 / 关闭后恢复可点」判定在非模态 drawer 与 treeMask 上误报，暂登记（controls-known-issues Q-03），几何归 u1。 |
| CTRL-04 | 79 个输入框/下拉：有提示或 label、密码不明文、越界值有提示 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u5-controls.js` |  |
| CTRL-05 | 空状态不塌：未加载差异/无说明/旅程空/报告空/知识库空 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u5-controls.js` |  |
| CTRL-06 | 页脚贴可视区底部（1440/768，长 diff 滚到底仍贴底） | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u5-controls.js` |  |
| CTRL-08 | 长列表（100+ 条）在弹窗内滚动，不撑破弹窗且按钮可点 | UI布局 | P1 | ⚠️ 部分 | `tests/ui/u5-controls.js` | 长列表注入方式未生效（rows=0），登记为 controls-known-issues Q-02，待按 c4 的产物注入法补。 |
| CTRL-09 | 窄屏（≤768）抽屉为底部浮层 + 遮罩；宽屏无遮罩 | UI布局 | P1 | ⚠️ 部分 | `tests/ui/u5-controls.js` | 窄屏抽屉形态实测为「整宽区块」而非遮罩式底部浮层，u5 按实际记录；docs 承诺与实现不一致，待产品确认口径。 |
| UI-02 | 长路径/长标题不撑破布局（省略号，不横向溢出） | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u1-layout.js` | u1 每视口 3 条（.fname、.ft-path、抽屉 .jr-ttl 不撑破）+ 1 条「文件树横向溢出只来自深目录缩进」；三档全过 |
| UI-03 | 任务进度框与工具条不遮挡（折叠态高度受控） | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u2-accuracy.js` | u1 里 3 条是 skip（无任务时 #jobBar 高 0）；u2 用真实运行中的生成任务验了 4 条：进度框 vs 评审栏交集 0、vs diff 区交集 0、整页 scrollWidth 不溢出、进度日志里的长路径行不撑破 |
| UI-05 | 抽屉/弹窗层级正确（说明卡、旅程抽屉、设置三者的遮挡关系） | UI布局 | P1 | ⚠️ 部分 | `tests/ui/u1-layout.js` | u1 抽屉层级 6 条已过：不覆盖文件树 / 不覆盖 diff / 文件树可点 / diff 可点 / 抽屉可交互 / 关闭后点文件树真的 active。缺口：说明卡 #card、设置/成本弹窗、遮罩层的层级与命中未断言。抽屉不做 z-index 数值比较——它是 main 的 flex 兄弟节点、与 diff 零重叠，比 z-index 无意义，改用重叠面积 + elementFromPoint |
| UI-06 | 页脚固定贴可视区底部：diff 再长也不把页脚顶出屏幕 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | FAQ 明确承诺，零几何断言。建议 u1-layout 在 1440/768 两档断言 footer.bottom ≈ viewport.height |
| UI-08 | 窄屏（≤768）代码/旅程抽屉变底部浮层 + 遮罩；宽屏为非模态无遮罩 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | u1 在 768 只验证「抽屉不覆盖文件树/diff、仍可点」（侧栏形态），未验证 docs 承诺的「窄屏变底部浮层 + 遮罩」。需按 CSS 断点断言遮罩存在与浮层位置 |
| UI-09 | 空状态不塌：未加载差异 / 无说明 / 旅程空 / 报告空 / 知识库空 | UI布局 | P1 | ⚠️ 部分 | `app/test/ui_journey_degrade.js` | 旅程空态有覆盖；其余空态无「有文案+有下一步按钮+不塌」断言 |
| UI-10 | 长列表（发现清单/评论/用户/报告）在弹窗内滚动，不撑破弹窗 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 100+ 条发现/评论的弹窗高度无压测 |
| UI-11 | 主区内部滚动、工具条 sticky，长 diff 能滚到底且工具条始终可点 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 滚动容器与 sticky 无断言；与 UI-02/UI-03 同属几何护栏 |
| UI-13 | 浮层不越出视口：toast / 成本确认窗 / 窄屏抽屉在小视口内可见可关 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 768 高以下 toast 与弹窗底部按钮可点性无断言 |
| UI-15 | 页头响应式：三档下 header 不撑宽页面；≤980 换行 / >980 单行 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u1-layout.js` | u1 每视口 2 条：header 右边界 <= innerWidth、窄屏 flex-wrap=wrap / 宽屏 nowrap（不只钉结果，也钉手段） |
| UI-16 | 发现详情面板（全屏）：七区块证据链 + HTML 代码（行号/命中高亮）+ 打开原文/复制路径 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u8-finding-detail.js` | u8 20 条：面板尺寸 ≥900、七区块齐全、行号与 cd-hit、打开原文从第 1 行起、未复核态明确标注 |
| CTRL-07 | 主题切换生效并写入 localStorage，刷新保持 | UI布局 | P2 | ✅ 已覆盖 | `tests/ui/u5-controls.js` |  |
| UI-04 | 暗色模式：文字与背景对比度达标（关键面板） | UI布局 | P2 | ✅ 已覆盖 | `tests/ui/u1-layout.js` | u1 自算相对亮度 7 项：文件名 12.75 / diff 路径 14.22 / 评审栏 6.57 / 代码正文 12.75 / 行号 6.21(≥3.0) / 目录名 4.49(按 4.4) / hunk 头 4.45(按 4.4)。后两处为 AA 临界值，team-lead 已批准「4.4 阈值 + 断言名写明实测值」的口径 |
| UI-07 | 配置区 / 评审栏 / 文件树 收起展开后高度受控且选择被记住 | UI布局 | P2 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 折叠记忆与折叠后主区高度无断言 |
| UI-12 | 明暗主题切换生效并写入 localStorage(crv_theme)，刷新保持 | UI布局 | P2 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 主题切换零用例（与 UI-04 对比度分开：这里测生效与持久化） |
| UI-14 | 顶栏「文档」新窗口不丢当前比对现场；页脚微信号点击复制并提示 | UI布局 | P2 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | target=_blank 与复制回退（http 无剪贴板权限）无断言 |

## 准确性（19 条：✅17 ⚠️2 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| ACCU-01 | 文件树计数 = diff 实际 hunk 数（含过滤后口径） | 准确性 | P0 | ✅ 已覆盖 | `app/test/ui_skipdir.js`<br>`tests/ui/u2-accuracy.js` | u2 断言每个文件 N/M 的分子=已有说明数、分母=实际 hunk 数，且分母之和 == /api/diff.totalHunks |
| ACCU-02 | 覆盖率 N/M 与产物条数一致；补齐计数不虚报 | 准确性 | P0 | ✅ 已覆盖 | `app/test/ui_journey.js`<br>`tests/ui/u2-accuracy.js` | u2 对「已覆盖 N/M 处」与 store.hunks、diff 文件标题三处对账 |
| ACCU-03 | 行号/锚点跳转准确（点节点跳到对应行） | 准确性 | P0 | ⚠️ 部分 | `app/test/ui_journey.js`<br>`tests/ui/u2-accuracy.js` | u2 已校验「点第 k 个节点 → 高亮 hunk id == order[k-1]」并滚进可视区、连点两次不错位；仍未校验行内像素偏移（锚点落到 hunk 内哪一行） |
| ACCU-05 | 旅程顺序 = diff 顺序不重排（顺序只影响走读，不影响 diff） | 准确性 | P0 | ✅ 已覆盖 | `app/test/ui_journey_degrade.js`<br>`tests/ui/u2-accuracy.js` | u2 断言点两次旅程节点前后，diff 文件块顺序不变且 == /api/diff 返回的文件顺序 |
| ACCU-06 | 评论/发现/说明挂在正确文件与 hunk（路径解析正确） | 准确性 | P0 | ✅ 已覆盖 | `app/test/diffparse_test.js`<br>`tests/ui/u2-accuracy.js` | 契约只到 hunkId（contract.js 的 validateFinding/validateComment 无行内偏移字段）→ 验收上限为「挂对 hunk」；u2 已验：清单行文件归属 + 点「跳到代码」后 .hunk-flash 的 data-hunk-id == 该发现 hunkId。行内锚点：契约无此字段，不适用 |
| ACCU-07 | 严重度计数一致：riskBadges = 发现清单 = 报告/归档列表 | 准确性 | P0 | ✅ 已覆盖 | `tests/checks/c2-counts.js`<br>`tests/ui/u2-accuracy.js` | 产物/刷新回显/处置 summary/归档报告四处计数一致；u2 另验 /api/diff.findings.bySeverity == 发现清单各 severity 行数 == 面板 chip，风险徽章各级 == draft 计数，「已处置 N」== total-open |
| ACCU-13 | 去重不重复：同 hunk 同标题合并 / 重复同步不累积 / 重试不追加旧发现 | 准确性 | P0 | ✅ 已覆盖 | `app/test/kbsource_test.js`<br>`app/test/run_tests.js` |  |
| ACCU-14 | 覆盖数三处一致：文件树 1/4、顶部「已覆盖 N 处」、抽屉覆盖 chip | 准确性 | P0 | ✅ 已覆盖 | `app/test/ui_live_progress.js`<br>`tests/ui/u2-accuracy.js` | u2 对账：文件树分母之和 == totalHunks、评审栏 N/M == store.hunks、diff 标题 N/M 同口径、生成完成后全点亮一致 |
| ACCU-17 | 检查提示词声明「改动是入口、取证到全仓库」（过滤只影响少生成说明，不影响能看什么） | 准确性 | P0 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | c9 从假模型实际收到的请求里断言：含「改动只是入口/不是检查范围」+「全仓库/任意文件」；防止后人删掉这条约束 |
| ACCU-18 | 负面结论（缺列/不一致/未注册）必须先做反例搜索，找到反例就撤销 | 准确性 | P0 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | v2.15.21 起写进 detector 提示词；2026-11-20 真误报的直接教训（只差一次 grep） |
| ACCU-04 | 成本估算与实际口径一致（token/价格/×N） | 准确性 | P1 | ✅ 已覆盖 | `app/test/diffparse_test.js`<br>`tests/ui/u2-accuracy.js` | diffparse 测 token/价格/skipped 不计费；u2 测「全部重算 4/6」与「仅补缺失 3/5」两个 scope 的文件数/改动处（file 粒度口径） |
| ACCU-08 | 评论区 badge = 线程数（含 AI 草稿）；面板统计与顶栏一致 | 准确性 | P1 | ✅ 已覆盖 | `tests/ui/u2-accuracy.js` | 注入 3 条评论 / 2 个线程，顶栏徽章 == comments.threads=2（按线程数，不是按条数 3） |
| ACCU-09 | 旅程「第 N/M 步」「已确认 x/y」与节点数一致，已确认不超总数 | 准确性 | P1 | ✅ 已覆盖 | `app/test/ui_journey.js`<br>`tests/ui/u2-accuracy.js` | 「已确认 x/y」的 y == order.length、x == 后端 progress.confirmed 条数；点 ✓ 后 1/6、再点取消回 0/6，节点 .confirmed 视觉同步 |
| ACCU-10 | 并行模式成本 ×N 的 N = 实际评审器数（主模型 + 副模型 + agent） | 准确性 | P1 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | estimate：单模型不带 ×N；并行（主+1 副）priceNote 含「多模型并行 ×2」 |
| ACCU-12 | 排序稳定：同严重度不乱序 / 报告按归档时间倒序 / 分支按提交时间倒序 | 准确性 | P1 | ⚠️ 部分 | `app/test/ui_skipdir.js` | 分支排序有覆盖；发现同级稳定排序与报告列表顺序未断言 |
| ACCU-15 | 非 ASCII（中文）路径在 core.quotepath=true 下的八进制转义需还原 | 准确性 | P1 | ✅ 已覆盖 | `tests/matrix/m2-diffpath-fuzz.js` | 原 GAP-1：v2.15.19 修复（diffparse 改按字节累加后 UTF-8 解回），m2 Z2 已翻成正例：path 精确等于 db/数据.py，且该 path 能取回 diff |
| ACCU-16 | 成本弹窗「仅补缺失」的文件数/改动处 = 仍有未覆盖改动的文件与该文件改动处之和 | 准确性 | P1 | ✅ 已覆盖 | `tests/ui/u2-accuracy.js` | u2 现覆盖：全部重算 4/6、仅补缺失 3/5（file 粒度）。此前记录的「界面 4/6 vs 期望 3/5」是用例自身 bug（同一弹窗连量两次读到残留文案），已修，产品口径正确 |
| ACCU-19 | 说明阶段写「影响面」必须去看真实调用方，不许凭 diff 猜 | 准确性 | P1 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | explainer 的 SYSTEM_PROMPT 明确允许读全仓；c9 的 PROMPT-03 一起覆盖 |
| ACCU-11 | 耗时口径：单文件「✓ N/M 处说明（x s）」；历史未记录显示「—」而非 0 | 准确性 | P2 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | 进度行「✓ N/M 处说明（x s）」实测匹配，不是只说「已完成」 |

## 健壮性（9 条：✅9 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| ROB-01 | 同一评审不并行两个任务；排队可取消 | 健壮性 | P0 | ✅ 已覆盖 | `app/test/ui_busy_guard.js` |  |
| ROB-02 | 关浏览器任务继续；重启断点续跑 | 健壮性 | P0 | ✅ 已覆盖 | `app/test/job_background_test.js` |  |
| ROB-05 | 并发：两仓库同时生成互不影响；同仓库两分支不丢更新 | 健壮性 | P0 | ✅ 已覆盖 | `app/test/concurrency_test.js` |  |
| ROB-08 | 解析出的 path 必须能在真实仓库回取，否则占位块永远「加载中」（假路径） | 健壮性 | P0 | ✅ 已覆盖 | `tests/matrix/m2-diffpath-fuzz.js`<br>`tests/matrix/m1-shape-matrix.js` | m2 随机 60 组 + 重命名/删除/空格/中文定向（属性 P1/P2）；m1 3.2/3.3 在真实 HTTP 链路上验同形态 |
| ROB-03 | 请求超时原地重试；模型端点返回 HTML 有明确报错 | 健壮性 | P1 | ✅ 已覆盖 | `app/test/timeout_test.js` |  |
| ROB-04 | 二进制 / 纯模式变更（chmod、0 字节）的处理 | 健壮性 | P1 | ✅ 已覆盖 | `app/test/diffparse_test.js`<br>`tests/matrix/m1-shape-matrix.js` | m1 3.6 二进制 png → skipped=binary；3.7 0 字节 + 纯 chmod → skipped=mode-only。原条目里的「空 diff」不在本条，见 ROB-09 |
| ROB-07 | 服务进程不在时提示「无法连接本地服务（127.0.0.1:端口）」而非永久转圈 | 健壮性 | P1 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 前端断线文案无断言 |
| ROB-09 | diff 形态边界：纯重命名（内容不变、无 hunk）/ 两分支无差异 / 超长行 / CRLF | 健壮性 | P1 | ✅ 已覆盖 | `tests/matrix/m1-shape-matrix.js` | m1 8.3 纯重命名（R + oldPath + hunks=0 + skipped=mode-only）、8.4 该 path 仍可取回；8.5 20 万字符单行不丢 hunk、8.7 回取后 >10 万字符内容完整；8.6 CRLF 不丢 hunk、8.8 回取后行仍以 + 开头；空 diff 见 7.1~7.5；8.2 是三者同仓的集合断言 |
| ROB-06 | 队列：done/error/canceled 记录 7 天清理；progress 环形缓冲 ≤200 条 | 健壮性 | P2 | ✅ 已覆盖 | `app/test/hardening_test.js`<br>`app/test/consistency_test.js` |  |

## 安全（7 条：✅7 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| SEC-01 | 产物 key / 路径穿越 / 分支名注入 | 安全 | P0 | ✅ 已覆盖 | `app/test/security_test.js` |  |
| SEC-02 | API Key 一律脱敏（回显、错误信息、note、报告） | 安全 | P0 | ✅ 已覆盖 | `app/test/findings_fail_test.js` |  |
| SEC-03 | XSS：评论/说明/文件名不当 HTML 执行 | 安全 | P0 | ✅ 已覆盖 | `tests/ui/u8-finding-detail.js` | u8 用 <img onerror>/<script>/onmouseover 三种载荷实测详情面板：节点未生成、window 标志未置位；其余渲染面仍沿用 esc 约定 |
| SEC-06 | 桥接只允许回环地址；agentToken 不外送、agentEnv 只回键名 | 安全 | P0 | ✅ 已覆盖 | `app/test/security_test.js` |  |
| SEC-07 | 详情面板的 HTML 注入防护（标题/说明/依据里的 <img onerror>/<script> 都不执行） | 安全 | P0 | ✅ 已覆盖 | `tests/ui/u8-finding-detail.js` | u8 用真实载荷实测：面板内无 img/script 节点、window 标志位未被置位 |
| SEC-04 | 请求体坏 JSON → 400；超过上限 → 413（不静默吞） | 安全 | P1 | ✅ 已覆盖 | `app/test/hardening_test.js` |  |
| SEC-05 | 产物幽灵条目剪枝（删产物后 hunks/findings/comments/threads/flowcharts 不残留） | 健壮性 | P1 | ✅ 已覆盖 | `app/test/hardening_test.js` |  |

## 发布（6 条：✅6 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| REL-01 | 版本号一致（VERSION / index.html ?v= / 包名） | 发布 | P0 | ✅ 已覆盖 | `tests/guards/g4-release-gate.js` |  |
| REL-02 | 包内文件与工作区逐字节一致（不含中间态） | 发布 | P0 | ✅ 已覆盖 | `tests/guards/g4-release-gate.js` |  |
| REL-03 | 同名版本禁止重打（已出过包的版本，包内代码必须等于工作区） | 发布 | P0 | ✅ 已覆盖 | `tests/guards/g4-release-gate.js` |  |
| REL-04 | 发版前必须有干净的、对应当前 HEAD 的测试报告 | 发布 | P0 | ✅ 已覆盖 | `tests/guards/g4-release-gate.js` |  |
| REL-05 | 文档与功能同步（docs_check 关键词覆盖） | 发布 | P1 | ✅ 已覆盖 | `app/test/docs_check.js` |  |
| REL-06 | 前端资源 ?v= 与服务端 /api/version 不一致时版本徽标变黄；静态资源 no-cache | 发布 | P1 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 版本徽标一致性无断言（FAQ 承诺的排障入口） |

## 守卫（3 条：✅3 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| GD-01 | 越界引用（函数内引用外层局部变量） | 健壮性 | P0 | ✅ 已覆盖 | `tests/guards/g1-scope.js` | v2.15.16 事故 |
| GD-02 | 三态契约存在性（失败/未执行 不得等于 无发现） | 健壮性 | P0 | ✅ 已覆盖 | `tests/guards/g2-three-state.js` |  |
| GD-03 | 禁止新增静默 catch（基线棘轮） | 健壮性 | P1 | ✅ 已覆盖 | `tests/guards/g3-silent-catch.js` |  |

## 接线与资产（7 条：✅7 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| WIRE-02 | 无死控件：216 个控件每个都在 app.js 里被引用（棘轮只减不增） | 健壮性 | P0 | ✅ 已覆盖 | `tests/checks/c6-wiring.js` | v2.15.20 抓到 2 个死控件（并行评审两个勾选框） |
| WIRE-04 | 前端调用的每个 /api 路径后端都有对应路由 | 准确性 | P0 | ✅ 已覆盖 | `tests/checks/c6-wiring.js` |  |
| WIRE-05 | 权限表里的每条路由都真实存在（写了不存在的路由 = 误以为有保护） | 安全 | P0 | ✅ 已覆盖 | `tests/checks/c6-wiring.js` |  |
| WIRE-06 | 每个写操作都有显式权限条目，公开接口逐个注明别的门槛 | 安全 | P0 | ✅ 已覆盖 | `tests/checks/c6-wiring.js` | v2.15.20 抓到 5 个写接口缺省 viewer |
| WIRE-01 | 界面元素 id 无重复（重复 id 会让 $() 取到错元素） | 健壮性 | P1 | ✅ 已覆盖 | `tests/checks/c6-wiring.js` |  |
| WIRE-03 | 每个遮罩/抽屉都被 app.js 引用 | 健壮性 | P1 | ✅ 已覆盖 | `tests/checks/c6-wiring.js` |  |
| WIRE-07 | 每个按钮都有文案或 title（看得懂点的是什么） | UI布局 | P2 | ✅ 已覆盖 | `tests/checks/c6-wiring.js` |  |

## 文档一致性（6 条：✅6 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| DOCS-02 | 文档提到的接口路径在后端路由表里 | 准确性 | P0 | ✅ 已覆盖 | `tests/checks/c5-docs-truth.js` |  |
| DOCS-04 | 文档里的数字口径 == 代码常量（两边都动态读，不写死期望值） | 准确性 | P0 | ✅ 已覆盖 | `tests/checks/c5-docs-truth.js` | c5 实跑 165 条：28 条数字口径两边动态读取比对。 |
| DOCS-01 | 文档提到的按钮/入口名在界面真实存在 | 准确性 | P1 | ✅ 已覆盖 | `tests/checks/c5-docs-truth.js` |  |
| DOCS-03 | 文档提到的配置项在 config.yaml / settings 里 | 准确性 | P1 | ✅ 已覆盖 | `tests/checks/c5-docs-truth.js` |  |
| DOCS-05 | 代码里有的功能分区，文档里有对应章节（开发完必须更新文档） | 准确性 | P1 | ✅ 已覆盖 | `tests/checks/c5-docs-truth.js` |  |
| DOCS-06 | 同一概念不在文档里出现两种叫法（术语一致） | 准确性 | P2 | ✅ 已覆盖 | `tests/checks/c5-docs-truth.js` |  |

## 组合覆盖（3 条：✅2 ⚠️1 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| PAIR-01 | 任意两因素（知识库×过滤×评审模式×旅程×角色）的每种搭配至少出现一次 | 健壮性 | P0 | ✅ 已覆盖 | `tests/matrix/m3-pairwise.js` | m3 pairwise 9 组 / 全排列 96 组，后端组合全绿；UI 组合 16 组显式跳过（单项已由 u1/u5 覆盖）。 |
| PAIR-02 | 旅程 × 过滤 × 知识库交叉：节点集合 == 过滤后改动集合 | 准确性 | P0 | ✅ 已覆盖 | `tests/matrix/m3-pairwise.js` |  |
| PAIR-03 | UI 状态组合（主题×视口×抽屉×说明卡）无遮挡、无横向溢出 | UI布局 | P1 | ⚠️ 部分 | `tests/matrix/m3-pairwise.js` | UI 状态组合 16 组显式跳过（抽屉/说明卡状态机不可编程），见 m3 的 UI_COMBOS_ENABLED。 |

## P0 缺口（阻断发版）

当前没有 P0 缺口。

### P0 部分覆盖（不阻断发版，但需要知情）

这些条目有用例、但只验了一部分。`run-all.js` 不会因此判不通过；发版前应确认「没验的那部分这次改动碰不到」。

| 编号 | 功能 / 场景 | 用例 | 还差什么 |
| --- | --- | --- | --- |
| ACCU-03 | 行号/锚点跳转准确（点节点跳到对应行） | `app/test/ui_journey.js`<br>`tests/ui/u2-accuracy.js` | u2 已校验「点第 k 个节点 → 高亮 hunk id == order[k-1]」并滚进可视区、连点两次不错位；仍未校验行内像素偏移（锚点落到 hunk 内哪一行） |
| EXP-11 | 文件过滤：跳过目录 / 跳过非代码文档，说明与检查同口径、按仓库记忆 | `app/test/ui_skipdir.js`<br>`tests/matrix/m1-shape-matrix.js` | m1 5.0~5.5 只跑「skipDirs=['docs'] + skipNonCode=true」一体：标签「已跳过 2」、进度「按过滤规则跳过 2 个文件」、docs/guide.md 与 static/logo.png 不进产物。缺：跳过目录单独、跳过非代码单独、以及「说明 vs 检查同口径」的对照；ui_skipdir 补左右联动与记忆 |
| RPT-04 | 归档是冻结快照：之后说明/发现再变，归档件不变 | `app/test/run_tests.js` | 只测「归档→列表→读取→删除」；没有「归档后改产物，再读归档件仍为旧内容」的断言。建议补在 run_tests 报告中心块 |

## 清单校验

通过：编号唯一、`cases` 指向的文件全部存在、状态与 `cases` 自洽。

## 怎么跑

```bash
node tests/run-all.js                 # 全量（含浏览器 UI，最慢）
node tests/run-all.js --fast          # 跳过浏览器，约 1 分钟
node tests/run-all.js --only=guards   # 只跑某组：guards | matrix | checks | legacy | ui
node tests/run-all.js --only=guards --fast   # 只跑守卫，最快的一道自检
node tests/coverage-report.js         # 重新生成本文件
```

`run-all.js` 会顺带校验本清单：`cases` 指向的文件必须存在，且 P0 缺口会让结论变成「不通过」。
浏览器级用例（`app/test/ui_*.js`、`tests/ui/u*.js`）需要 playwright-core 与本地 chromium；
`--fast` 会跳过它们，CI 里建议「快跑 --fast + 发版前跑全量」。

## 怎么加条目

1. 打开 `tests/coverage.json`，在对应 `area` 里加一条：

```json
{ "id": "VIEW-99", "area": "走读视图", "title": "一句话说清用户能看到/做到什么",
  "type": "功能", "priority": "P1", "status": "gap", "cases": [],
  "note": "缺什么、谁来补" }
```

2. 能写用例就先写用例，再把真实路径填进 `cases`（可带 `#小节名`）；**不要填还没落盘的文件**。
3. 编号沿用「区域缩写-两位序号」（如 `VIEW-16`）；冲突就往后顺延，不要复用已废弃的编号——报告和事故复盘都按编号引用。
4. 跑 `node tests/coverage-report.js` 重新生成本文件，再跑 `node tests/run-all.js --only=guards --fast` 验证。

约定：`status=covered` 必须有 `cases`；`status=gap` 的 `note` 必须写清缺口与责任人/补法，
否则这份清单会退化成一张「看起来都覆盖了」的装饰品。

