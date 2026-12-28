# 功能覆盖清单（人读版）

> 本文件由 `tests/coverage-report.js` 从 `tests/coverage.json` 生成，**不要手改**。
> 改清单 = 改 `coverage.json`，然后跑 `node tests/coverage-report.js`。

这份清单回答一个问题：**产品对用户承诺的每件事，是否都有一条能跑的用例**。
条目既包括功能接口，也包括 UI 布局与「数字/口径是否正确」——后两类最容易在改动中被悄悄破坏。

## 总览

- 条目总数：**430**
- 已覆盖 ✅ 430（100%） · 部分 ⚠️ 0 · 缺口 ❌ 0 · 人工 🔧 0
- P0 条目 207 条：可跑 207 条（其中 ⚠️ 部分覆盖 **0** 条）、**P0 缺口 0 条**（阻断发版，见文末）
  注意：「P0 缺口 0」不等于「P0 全绿」——`run-all.js` 的 `p0Gaps` 只数「没有可用 cases」的条目，partial 不算缺口，但也没全验。
- 按 `run-all.js` 的口径（cases 非空、文件存在、**且至少一条属于「发版时真会跑」的集合**）：可跑 430 条，不可跑 0 条（其中部分覆盖 0 条）——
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
| 功能 | 222 | 222 | 0 | 0 | 0 | 0 |
| UI布局 | 32 | 32 | 0 | 0 | 0 | 0 |
| 准确性 | 70 | 70 | 0 | 0 | 0 | 0 |
| 健壮性 | 36 | 36 | 0 | 0 | 0 | 0 |
| 安全 | 27 | 27 | 0 | 0 | 0 | 0 |
| 兼容 | 5 | 5 | 0 | 0 | 0 | 0 |
| 发布 | 7 | 7 | 0 | 0 | 0 | 0 |
| **合计** | 430 | 430 | 0 | 0 | 0 | 0 |

## 按区域

| 区域 | 条目 | ✅ | ⚠️ | ❌ | 🔧 | P0 缺口 |
| --- | --- | --- | --- | --- | --- | --- |
| 仓库接入 | 14 | 14 | 0 | 0 | 0 | 0 |
| 走读视图 | 15 | 15 | 0 | 0 | 0 | 0 |
| AI 说明 | 41 | 41 | 0 | 0 | 0 | 0 |
| 改动流程图 | 11 | 11 | 0 | 0 | 0 | 0 |
| AI 评审发现 | 23 | 23 | 0 | 0 | 0 | 0 |
| 走读旅程 | 34 | 34 | 0 | 0 | 0 | 0 |
| AI说明 | 2 | 2 | 0 | 0 | 0 | 0 |
| 协作 | 7 | 7 | 0 | 0 | 0 | 0 |
| 知识库 | 8 | 8 | 0 | 0 | 0 | 0 |
| 规则库 | 2 | 2 | 0 | 0 | 0 | 0 |
| GitLab | 17 | 17 | 0 | 0 | 0 | 0 |
| 报告 | 9 | 9 | 0 | 0 | 0 | 0 |
| 团队与权限 | 18 | 18 | 0 | 0 | 0 | 0 |
| 数据与部署 | 11 | 11 | 0 | 0 | 0 | 0 |
| 评测台 | 5 | 5 | 0 | 0 | 0 | 0 |
| UI 布局 | 32 | 32 | 0 | 0 | 0 | 0 |
| 准确性 | 19 | 19 | 0 | 0 | 0 | 0 |
| 健壮性 | 11 | 11 | 0 | 0 | 0 | 0 |
| 安全 | 7 | 7 | 0 | 0 | 0 | 0 |
| 发布 | 6 | 6 | 0 | 0 | 0 | 0 |
| 守卫 | 3 | 3 | 0 | 0 | 0 | 0 |
| 接线与资产 | 7 | 7 | 0 | 0 | 0 | 0 |
| 文档一致性 | 6 | 6 | 0 | 0 | 0 | 0 |
| 组合覆盖 | 3 | 3 | 0 | 0 | 0 | 0 |
| 本地 agent 桥接 | 5 | 5 | 0 | 0 | 0 | 0 |
| AI 说明 / AI 检查 | 1 | 1 | 0 | 0 | 0 | 0 |
| 平台管理服务 | 4 | 4 | 0 | 0 | 0 | 0 |
| API/MCP 外部触发 | 10 | 10 | 0 | 0 | 0 | 0 |
| 评审组合 | 6 | 6 | 0 | 0 | 0 | 0 |
| GitLab 集成 | 17 | 17 | 0 | 0 | 0 | 0 |
| 任务队列 | 5 | 5 | 0 | 0 | 0 | 0 |
| 本地 Agent | 1 | 1 | 0 | 0 | 0 | 0 |
| 发布打包 | 1 | 1 | 0 | 0 | 0 | 0 |
| 多 GitLab 实例 | 23 | 23 | 0 | 0 | 0 | 0 |
| 并发与任务控制 | 1 | 1 | 0 | 0 | 0 | 0 |
| 任务状态管理 | 5 | 5 | 0 | 0 | 0 | 0 |
| 任务状态 | 4 | 4 | 0 | 0 | 0 | 0 |
| 复核与举证 | 5 | 5 | 0 | 0 | 0 | 0 |
| 说明卡 | 1 | 1 | 0 | 0 | 0 | 0 |
| 增量影响判定 | 5 | 5 | 0 | 0 | 0 | 0 |
| 增量判定 | 1 | 1 | 0 | 0 | 0 | 0 |
| 模块关注度 | 9 | 9 | 0 | 0 | 0 | 0 |
| 工具设置 | 2 | 2 | 0 | 0 | 0 | 0 |
| AI 评审与走读 | 8 | 8 | 0 | 0 | 0 | 0 |
| 代码走读评级 | 5 | 5 | 0 | 0 | 0 | 0 |

## 仓库接入（14 条：✅14 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| ACC-01 | 本地目录接入：填路径 → 列出分支 → 建立比对 | 功能 | P0 | ✅ 已覆盖 | `tests/matrix/m1-shape-matrix.js`<br>`app/test/e2e_team.js` | 本地目录接入的接口链路（/api/repo 列分支 → /api/diff 建立比对）由 m1 在真实 HTTP 上跑；原 e2e_team 仍保留（MANUAL，发版可不跑） |
| ACC-02 | Git 地址克隆（含分批进度、目录已存在不覆盖） | 功能 | P0 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| HIST-01 | 两条历史记录来回切换不串：文件树/diff/产物计数各自恢复 | 准确性 | P0 | ✅ 已覆盖 | `tests/ui/u3-history.js` | u3 实跑 65 条：两条历史来回切、删一条、目录不存在时给可行动提示。 |
| ACC-03 | 拉取更新只 fetch 元数据，不动工作区 | 功能 | P1 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| ACC-04 | 分支下拉按最近提交排序 + 可输入筛选任意 ref | 功能 | P1 | ✅ 已覆盖 | `app/test/ui_skipdir.js` |  |
| ACC-05 | 历史记录恢复：仓库/分支/产物 | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u3-history.js`<br>`app/test/ui_history.js` | u3 自建实例覆盖：两条历史来回切不串、刷新仍在、删一条不影响另一条；原 ui_history 需外部实例，保留作补充 |
| ACC-06 | 空差异给出可行动空状态（不是「无匹配文件」） | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u9-view-gaps.js`<br>`tests/matrix/m1-shape-matrix.js` | 前端侧由 u9 补：base 与 target 内容完全相同时，界面显示的是可行动空态（有文案 + 有换 base/target 的入口），不是「无匹配文件」也不是空白；后端侧 m1 7.x 已断言 200 + files=[] + totalHunks=0 + key 照常 + /api/generate 返回 400 而不是 500/假入队 |
| ACC-07 | 「浏览…」目录选择弹窗：上级 / 新建文件夹 / 选定路径 | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | u7 实测：点 #btnPickRepo 打开 fsMask（标题「选择本地仓库目录」）、内部三件套齐全、Esc 可关。原先登记为「点了没反应」是用例 bug——「浏览…」有三个，配置区折叠时按文案挑会挑到隐藏的 #btnPickWorkspace。 |
| ACC-08 | Git 来源：代码目录留空落到 <站点>/repos；目标非空拒绝克隆并给两条路 | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c7-gaps.js` | 目标目录已存在且非空 → 拒绝克隆并给出可行动提示；用户原文件未被改动 |
| ACC-09 | 历史恢复 git 来源：先 fetch 更新；本地目录被删按原地址重克隆 | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c15-history-git.js`<br>`tests/ui/u3-history.js` | c15 用本地 bare 仓库当远端、走产品自己的 /api/repo/prepare 真克隆造两条 git 来源历史：① 目录还在的恢复路径 —— fetch 前看不到 origin/hotfix，POST /api/repo/fetch 后 job done 且进度含「* [new branch] hotfix -> origin/hotfix」，证明真连了远端而不是空转回 ok；fetch 不动本地工作区；fetch 后按历史 base/target 重看差异 key 与历史项一致。② 目录被删 —— repoExists=false 但 gitUrl 仍在，prepare{gitUrl, workspace: source.codeDir} 200 且目标路径等于原 repo 路径，重克隆后仓库可用、历史 repoExists 恢复 true、同一 base/target 的 key 与历史项完全一致、/api/store 产物仍可读。另有边界（已存在 409 EXISTS、缺 gitUrl 400 NO_GITURL、删后 fetch 400、地址不可达 job failed）与 4 条前端契约静态断言（restoreFromHistory 真的按 repoExists 分派 fetch/prepare） |
| ACC-10 | 首次引导：选站点工作目录 / 代码克隆目录 / 「用默认目录」，选完不再询问 | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 只有 /api/site/init 的越界校验（security_test）；引导弹窗与「用默认目录」路径无 UI 用例。建议 u1-layout 或单独 ui_site.js |
| BASE-DEFAULT | base 默认选仓库主分支（origin/HEAD → main/master → 当前分支），target 仍是当前分支 | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u19-base-default.js` | 用户要求：仓库分支的 base 默认选择仓库的主分支。原实现把默认值写死成 'main'（applyRepo → fillBranches(...,'main')）：主分支叫 master/develop 时取不到 main → 退化成 sorted[0] = 当前分支（listBranches 把 current 置顶），而当前分支往往正是要评的 feature → base 与 target 撞车却不自知。修法：core/git.js 新增 detectDefaultBranch(repo,current,names)，按 ①git 记录的 refs/remotes/origin/HEAD（正常 clone 就有）→ ②其它 remote 的 HEAD → ③ 常见命名 main/master → ④ 当前分支 的顺序推断，只读不写；/api/repo 返回 defaultBranch；前端 applyRepo 用它做 base 默认值（回落 'main' 兼容旧服务端）。target 逻辑不动。u19 按 tests/acceptance/base-default-branch.md 写，8 条全绿：A1 main、A2 master（feature 提交更新也不能选它）、A3 origin/HEAD→develop、C1 无 remote 且无 main/master→当前分支、C2 target 不受影响、C3 单分支、B1/B2 刷新后仍是上次看的那一对（不被默认值覆盖）。注意用例刻意让仓库停在 feature 分支：若切回主分支，「当前分支」恰好等于主分支，未修的实现也会绿（假通过）。 |
| HIST-02 | 历史记录刷新后仍在；删除一条不影响另一条 | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u3-history.js` |  |
| HISTORY-DEL | 历史记录支持单条删除：二次确认、真删产物与流程图、不影响其它历史 | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u18-history-delete.js` | 用户实测：历史里堆了很多试过的分支组合，没有任何删除入口。后端本来就有 /api/store/clear（deleteReview + deleteFlowcharts，权限 reviewer），缺的是前端入口与参数校验。做法：①每条历史加「删除」按钮（含仓库路径失效的条目），点击先 confirm 并写清会删掉说明/发现/评论/流程图且无法恢复；②ev.stopPropagation 防止顺带触发整行的「恢复」；③删成功后从列表移除并 toast，删空显示空态；④后端 /api/store/clear 补两道闸：key 必须是 16 位 hex（否则 400，避免 storage 层 contained 抛错变 500）、loadStore 取不到就 404（此前静默 200 会让人以为删掉了）。u18 按 tests/acceptance/history-delete.md 写，19 条 0 跳过：A1 每行有入口、A2 确认文案说清删什么、A3 消失且服务端文件真删/重开不再出现、A4 取消不删、B1 产物文件删除、B2 流程图目录连带清理且不误删别的、B3 另一条不受影响、C1 点删除不触发恢复、C2 删后同一对分支是全新产物、C3 非法 key 400 与不存在 404。修复前 7 条红（无入口 + 静默 200），去掉 stopPropagation 的反向验证让 C1 与另外 3 条转红。 |

## 走读视图（15 条：✅15 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| VIEW-01 | 文件树状态徽章 A/M/D/R（含 GitLab 合成头） | 准确性 | P0 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| VIEW-02 | 懒加载：首屏占位 → 滚动加载 → 失败可重试 | 功能 | P0 | ✅ 已覆盖 | `app/test/ui_skipdir.js` |  |
| VIEW-03 | 路径含 b/ 片段（db/、lib/、web/）解析与回取正确 | 准确性 | P0 | ✅ 已覆盖 | `app/test/diffparse_test.js`<br>`tests/matrix/m2-diffpath-fuzz.js` | m2 随机 60 组覆盖 db/lib/web/job/abi 片段与 a//b/ 前缀，并断言每个解析 path 都能 git diff 回取；含 D1 重命名两侧都含 db/ |
| VIEW-05 | 排除目录/文件：左右两侧联动 + 眼睛开关 + 按仓库记忆 | 功能 | P0 | ✅ 已覆盖 | `app/test/ui_skipdir.js` |  |
| VIEW-04 | 行内/左右双视图切换不丢滚动位置与进度框 | 功能 | P1 | ✅ 已覆盖 | `app/test/ui_journey.js` |  |
| VIEW-06 | Markdown / HTML 预览（含 mermaid） | 功能 | P1 | ✅ 已覆盖 | `app/test/preview_test.js` |  |
| VIEW-07 | 文件树键盘导航（Tab 停靠、j/k、←→、回车） | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 容器可聚焦；按 j 后 .kb 当前行移动一格（键盘导航生效，不依赖鼠标） |
| VIEW-08 | 超大 diff 不卡（懒加载 + 计数） | 健壮性 | P1 | ✅ 已覆盖 | `tests/matrix/m1-shape-matrix.js`<br>`app/test/ui_skipdir.js` | m1 用 git fast-import 造 1200 文件仓库实测：首屏 /api/diff?full=false 249ms/231KB、light=true、1200 条目 + totalHunks/stats 三处一致、每 hunk 无 lines/diffText；全量 ≈200ms/488KB 与首屏计数一致；单文件 /api/files 66ms/264B 只回该文件；一次要 41 个文件被 400 拒绝（上限 40）。口径备忘：首屏省的是正文（liteFile）不是文件条目，条目数无上限也无 truncated 标记——1 万文件时首屏载荷线性增长，属已知规模边界 |
| VIEW-09 | diff 行右缘按最高严重度着色（红/橙/黄/蓝） | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 无断言 risk 着色 class 的用例（可用注入 findings 夹具，不必真跑模型）。建议 guard-ui u2 补 |
| VIEW-10 | 锚点变化时提示「重建有差异的部分」 | 功能 | P1 | ✅ 已覆盖 | `app/test/stale_test.js` |  |
| VIEW-11 | 文件树工具条：全部加载 / 全部展开 / 👁 显示已排除 三键语义 | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u9-view-gaps.js`<br>`app/test/ui_skipdir.js` | u9 逐键验文件树工具条三键语义：「全部加载」把懒加载剩余文件一次加载完（文件树条目计数从首屏数涨到全量数）、「全部展开/折叠」让树里所有目录的展开态整体翻转且可逆、眼睛开关让树里已排除文件与 diff 里被排除文件同显同隐（左右联动） |
| VIEW-12 | 全部改动被排除时 diff 给「显示这些文件」而非空白 | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u9-view-gaps.js`<br>`app/test/ui_skipdir.js` | u9 把全部改动都加入排除清单后断言 diff 区给出「这些文件都被排除了」+ 一键显示入口（不是空白也不是「无匹配文件」），点该入口后改动重新可见，且排除计数与实际排除文件数一致 |
| VIEW-13 | 从旅程/说明卡跳到被排除文件时自动切到「显示已排除」 | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u9-view-gaps.js` | u9 先排除某文件，再从发现清单「跳到代码」/旅程节点跳到该文件的改动，断言眼睛开关自动切到「显示已排除」且该处改动真的可见、可高亮（跨组件联动，skipdir 只测树与 diff 自身） |
| VIEW-14 | 说明卡：悬停预览 / 点击钉住 / 再点取消 / 拖选文本不误触发 | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u9-view-gaps.js` | u9 对 #card 断言说明卡显隐状态机：悬停预览出现、点击钉住后移开鼠标不消失、再点取消钉住后移出即收；卡内 mouse down-move-up 拖选文本不会误收起卡片 |
| VIEW-16 | 上下文行可继续展开（diff 折叠行加载更多） | 功能 | P2 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 文档承诺「上下文行可继续展开」，无用例（含折叠行展开后行号是否连续） |

## AI 说明（41 条：✅41 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| AI-EXPLAIN-TRACE | 说明正文不得混入 agent 工具轨迹（DSML / invoke / cd /repo 探查命令） | 正确性 | P0 | ✅ 已覆盖 | `app/test/explain_clean_trace_test.js` | 验收点 B1~B6：DSML 标记行与探查命令行被剔除；代码块/行内代码里的命令保留；只剩轨迹时正文为空（不写脏正文，任务按「未产出」报可重试）；同一份 body 在说明卡/抽屉/导出三处共用同一份清洗结果 |
| AI-PARSE-01 | 从模型/agent 回答里抽 JSON：容忍工具调用轨迹里的花括号、代码围栏、多对象与截断 | 修复 | P0 | ✅ 已覆盖 | `app/test/extractjson_test.js`<br>`app/test/journey_test.js` | 线上事故：原实现取「第一个 { 到最后一个 }」，而 agent 回答会混出 [Claude Code] Bash：find … {} 之类轨迹 → 恒为 null → 走读旅程「填肉每批 0 处」「逐处导语全部缺失」，模型其实答得完整。改为围栏优先 + 括号配对扫描取最大可解析对象；整段是数组时返回 null（契约只认对象）。extractjson_test 10 条含事故原文；journey_test 34 条保持绿；填肉 0 处时进度日志会写出原因（非法 JSON / hunkId 被改写）。 |
| AQA-01 | 生成说明后自动审稿，判「建议改进」自动按意见改写（可在生成前关闭） | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c25-auto-critic.js` | 用户口径：人看到的第一版就该准确，不该「先生成→手动点审稿→手动点修正」。实现为队列串行 generate → critic(autoFix) → criticfix(rounds=1)，开关在成本确认窗「质量」里，默认开。两道护栏由 c25 钉住：① autoCritic=false 时绝不偷偷入队审稿（不白花调用费）；② 改写只在分数严格提高时写回（越改越差保留原稿，fixHandler 原有逻辑）。 |
| CRIT-07 | 审稿意见默认折叠成「查看审查意见（N 分）」按钮：5 分/4 分都折叠，未审稿不出现按钮 | 功能 | P0 | ✅ 已覆盖 | `tests/ui/u21-critic-collapse.js`<br>`tests/checks/c24-card-layout.js` | v2.22.3 用户反馈：审稿意见常驻展开遮住说明 |
| EXP-01 | 模型直连 / 本地 agent 两种模式与来源标注 | 功能 | P0 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| EXP-02 | 成本预估 + 高成本二次确认 + 服务端复核 | 功能 | P0 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| EXP-03 | 生成范围：仅生成缺失部分 / 全部重算 / 仅此文件 | 功能 | P0 | ✅ 已覆盖 | `app/test/run_tests.js`<br>`app/test/preset_trigger_test.js`<br>`tests/ui/u2-accuracy.js` | 按 hunk 断言空正文、失败与来源降级。估算、请求和队列范围一致。 |
| EXP-04 | 锚点增量：内容不变则复用，变则重生成 | 准确性 | P0 | ✅ 已覆盖 | `app/test/stale_test.js` |  |
| EXP-05 | 断点续跑：取消/重启后只补剩余 | 健壮性 | P0 | ✅ 已覆盖 | `app/test/job_background_test.js` |  |
| EXP-09 | 生成过程中已完成的说明能当场看到 | 功能 | P0 | ✅ 已覆盖 | `app/test/ui_live_progress.js` |  |
| EXP-10 | 勾「用知识库」时生成不炸且分支对齐生效 | 健壮性 | P0 | ✅ 已覆盖 | `app/test/findings_fail_test.js` | v2.15.16 事故：payload 越界 |
| EXP-11 | 文件过滤：跳过目录 / 跳过非代码文档，说明与检查同口径、按仓库记忆 | 功能 | P0 | ✅ 已覆盖 | `tests/matrix/m1-shape-matrix.js`<br>`app/test/filter_test.js`<br>`app/test/ui_skipdir.js` | m1 用「过滤矩阵仓库」（docs/ 下 .py+.md、docs 外非代码文件）把四组开关拆开验：不开/只开 skipDirs/只开 skipNonCode/全开，每组三层证据（任务标签、进度播报「按过滤规则跳过 N 个文件（目录过滤 x、非代码文档 y）」、产物 hunk 集合）；N 只算被规则跳过的文件数、两条规则同时命中只算 1 次。同口径：假模型录制入参，说明与检查送进模型的**文件集合与 hunk 集合分别相等**，被过滤文件一次没进模型，两侧播报一字不差。口径备忘：.md 被 pathfilter 归为非代码（与 03-AI说明 一致），per-repo 记忆在浏览器 localStorage，服务端只有全局默认——纯前端回填归 ui_skipdir |
| EXP-16 | 停止语义：当前文件跑完再停、已生成保留、可按「只补缺失」续跑 | 功能 | P0 | ✅ 已覆盖 | `app/test/ui_live_progress.js`<br>`app/test/job_background_test.js` |  |
| EXP-19 | agent 读的必须是目标提交：工作区 / 临时 worktree / 建不出来如实告知 | 准确性 | P0 | ✅ 已覆盖 | `app/test/worktree_test.js` |  |
| EXP-22 | 增量重生成：明确变化的全量重跑；未变动的由确定性影响集判定（保守：怀疑就算受影响）；影响集标为过时 | 准确性 | P0 | ✅ 已覆盖 | `app/test/incremental_regen_test.js`<br>`tests/checks/c34-mr-incremental.js` | v2.26 用户口径（拍板）：明确变化的 diff 全量重新生成说明和检查；未变动的 diff 过一遍本次改动对其有没有影响，有影响就重跑，采用保守逻辑；不要异步，先把影响集标为过时再全部重跑（宁愿看不到，也不要看到错的）。实现：① 位置无关指纹迁移（contentFingerprint + relocateOrphans）消灭假变化，覆盖行号移动/合并/拆分/重命名，改写则保留数据不删；② 零 LLM 静态分析（engine/impact）：从 diff 提取符号（函数/类/字段/配置键/环境变量/API 路径/表名/事件名/模块）→ 扫仓库找引用 → 命中进影响集；③ 说明重跑集 = 真实变化，检查重跑集 = 真实变化 + 依赖受影响 + 同文件其他（两侧边界不同，绝不合成一个）；④ 影响集写 store.stale 标过时、findingStates 区分来源四态与 failed、degraded，得到有效结果才摘标记。判不出来（提不到符号 / 全局型符号搜不到引用 / 仓库扫不完 / 仓库不可读）一律保守扩大并写原因。验收点见 tests/acceptance/incremental-regen.md |
| EXP-23 | 说明产物必须带结构化证据块（certainty / source / evidence），且五段式（新增「一句话结论」） | 准确性 | P0 | ✅ 已覆盖 | `app/test/explain_certainty_test.js`<br>`app/test/explainer_parse_test.js` | v2.27《说明与检查角色分工规范》2.2/2.3 + 契约第二章：说明原来只有四段散文，平台无法判断「这句断言有没有依据」，择优只能退回比字数。现在五段式 + 一个 ```json 证据块：certainty = confirmed（有 path:line 的代码证据）/ inferred（只从 diff 推断）/ unknown（无法确定）。硬约束：模型直连没有工具，物理上不可能 confirmed —— 自报 confirmed 一律由平台降级为 inferred 并记录违规；只降不升（inferred/unknown 永不因证据多而被抬高）。解析保留向后兼容：老四段产物（无 headline、无证据块）照旧能解析，新入口 parseHunkSectionsFull 额外返回证据；证据块从正文里剥掉（说明卡不能出现裸 JSON）；坏 JSON 不抛异常、不吞掉整节。验收点见 tests/acceptance/evidence-quality.md |
| EXP-24 | 平台确定性校验（第②关）：证据路径/行号必须真实，能力越界判伪证据并降级 certainty | 准确性 | P0 | ✅ 已覆盖 | `app/test/evidence_check_test.js` | v2.27 规范第六章第②关 + 契约第四章（§4.1 证据块格式 / §4.2 能力越界 / §4.3 状态一致性）。engine/evidenceCheck.js 纯 Node 零依赖，不经模型：① evidence[].path 必须是仓库内真实存在的文件（越出根目录判 E_PATH_ESCAPE）；② line 必须在文件实际行数内、startLine ≤ endLine；③ certainty=confirmed 必须 ≥1 条带 path:line 的 kind=code 证据；④ 命令执行痕迹（go test/npm test/make/pytest/cargo test/exitCode 等）判伪证据，certainty 强制降为 unknown 并记结构化日志；⑤ source=model 却标 confirmed 降级为 inferred；附加：自述来源与平台记录不一致（E_SOURCE_LIE）、revision 与目标版本不符、quote 在文件里找不到（仅提示）。平台不编译不执行 —— 这一层就是用来拦「声称编译/测试通过」的伪证据。验收清单 tests/acceptance/evidence-quality.md（含形态矩阵） |
| EXP-25 | 检查侧结论来源四态：本轮重新检查 / 内容未变复用 / 未发现依赖变化暂复用 / 尚未重新验证 | 准确性 | P0 | ✅ 已覆盖 | `app/test/finding_states_test.js` | 四种来源状态分别标明本轮检查、两种复用及待验证。失败写 failed 并保留过时标记、旧发现和处置记录。Agent 降级写 degraded 并采用本轮模型结果。补检查同时覆盖失败与降级。 |
| EXP-26 | 流程图的前置条件是「组合里有本地 agent」，不再被 viaAgent 卡住；来源标注按真实产出 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c47-flowchart-preset-agent.js` | 用户报障（2026-12-04 真实 MR）：webhook URL 写了 flowchart=1 却一张流程图都没有。根因是三处判据各说各话：前端/webhook 入口判「组合有 agent 且 viaAgent」，引擎判「payload.viaAgent」——而组合勾了 ≥2 个生成器时说明走「逐处择优」，viaAgent 已不代表「有没有 agent 参与」，于是静默不画；同一字段还让收尾的来源标注把 agent 深读的说明标成「模型直连」（INV-7 失真）。修法：三处统一为「勾选里有本地 agent 即可」，来源标注改看真实产出（agentFiles）。c47 真跑说明任务（临时 git 仓库 + 假 agent/假模型 + 真落盘）断言产物里到底有没有流程图，F1~F7：择优路径生成 / 整窗深读生成 / 没勾就不生成 / 没 agent 不冒充 / 三处判据同源 / 来源标注真实 / 测试与文档排除口径不变。 |
| EXP-28 | 择优路径逐处隔离：一处 agent 调用失败只降级该处，不许连坐整个文件 | 准确性 | P0 | ✅ 已覆盖 | `tests/checks/c55-explain-hunk-isolation.js` | 真实事故（v2.33.1，starrocks 说明任务，be/src/exprs/agg/percentile_cont.h 14 处）：产物 14 处全部 via=model，进度写「14 处单侧失败」。实际不是 14 次失败，而是**一次失败被放大成 14 处**：generateWith 的 agent 分支逐处循环没有 try/catch，第一处抛错就跳出整个函数 —— ① 该处之前已成功的 bodies 随抛出一起作废；② 后面 13 处根本没被调用；上层只看到「生成器 main-agent 失败」，择优时每处都只剩模型侧候选，out.partial 涨到 14（meta.explainSingleSide）。修法：逐处 try/catch —— 失败的处单独记账 + 逐处播报（`第 i/N 处调用失败（原因），该处改用其他生成器`）并继续跑剩余的，全部跑完再汇总一句（`有 k/N 处 agent 调用失败…不影响其余 N-k 处`）；只有**一处都没成功**时才向上抛 （那才是「这个生成器对本文件整体不可用」，上层照旧播「生成器 X 失败」并附「本文件 N 处调用均失败」以区分偶发与整体故障）。来源标注按实际产出的逐处 via 汇总。c55 用真 handler + 假 agent（固定第 3 处抛错/全抛错）+ 假模型 + 真落盘断言：调用次数不再中断、其余处仍 via=agent、失败处由模型补上、explainSingleSide=1（修前 7）、进度两句播报、全失败场景仍如实向上抛。 |
| EXP-30 | 手动「生成 AI 说明」与 MR 触发一致：默认组合来自该 MR 所属 GitLab 实例的当前配置 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c64-manual-mr-parity.js`<br>`tests/acceptance/manual-mr-parity.md` | 用户原话：「通过MR创建的任务用户点击生成AI说明时默认使用MR创建的那个任务的配置……确保用户手动点生成AI说明和MR触发的效果一致」。配置同源口径（研究复核后收敛）：MR 态打开成本确认窗时 #genPresetSelect 默认选中「该 MR 所属 GitLab 实例的 autoReview.preset」（读实例**当前**配置，不冻结 MR 创建时的历史快照——webhook 下次触发同样读当前配置，两边才同源）；实例已删 / 无 preset → 回落产物最早的 webhook 运行记录：取 meta.runs[] 里 runConfig.via==='webhook' 且 at 时间最早一条（创建该 MR 那次自动评审）的 runConfig.preset.id，取出的组合同样校验 team/存在/无 issues；runs[] 无 webhook 条目 → 回退现有 pickPresetFallback()（现有 UI 默认）。真实结构：每条历史是 { jobId, at, kind, runConfig }，via 在 runConfig.via（trigger.js:466），runConfig.preset={ id,name,scope }（:496-502）；meta.runs[] cap 20（:515-517）。**作废口径**：不得读 state.store.meta.runConfig.preset，它每次入队都被覆盖、是最后一次 run（:514），不是创建那次自动评审。用户手动改下拉以用户为准。形态矩阵：常态 / 多实例（3 套 GitLab、两套不同 preset 不串台）/ 单实例（含老地址升级）/ 无提炼背景（poolEmpty 有描述原文、缺 background 与 runConfig）/ 实例已删除 + 多次 run / 用户改组合 / 背景框追加·清空·完全改写 / 非 MR 态 / 预填优先级链四分支。明确只对齐 preset 与最终 intent；via、headSha/runId、paths/hunkIds、confirmCost、autoCritic/flowchart/journey/skipDirs/skipNonCode、explain/onActions、mode 逐条写明不对齐理由。c64 的 A1~A9b（A9/A9b 为「实例已删不误用最后一次 run」反向断言，夹具按 trigger.js 真实形状造：meta.runConfig 是最后一次手动 run、runs[0] 是最早 webhook、via 在 runConfig.via）、E1/E2/E6/E8 覆盖配置来源与反向验证；E2 额外守住「只出现 runConfig.preset.id 而无 runs/meta.runs 不算回落接线」。 |
| EXP-31 | 手动「生成 AI 说明」与 MR 触发一致：MR 描述/提炼背景默认填进本次改动背景且最终 intent 不重复注入 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c64-manual-mr-parity.js`<br>`tests/acceptance/manual-mr-parity.md` | 背景同源口径：MR 态 #genIntent 按 resolveDefaultIntent() 优先级链只取一份——① state.mr.background（webhook 提炼后落盘）→ ② state.mr.description（MR 描述原文，poolEmpty 产物也有）→ ③ meta.intent → ④ localStorage 草稿；webhook 轮把提炼背景写进 meta.intent，故 ①③ 同源时只取一次。界面注明「这段来自 MR 描述，自动评审也会带上」。poolEmpty 兜底：产物缺的只是配置快照 meta.runConfig（最后一次 run 的快照，不是创建那次的配置）与提炼背景 background，MR 描述原文仍在；此时仍能预填描述原文 + 预选实例 autoReview.preset，且不得凭空造出提炼结果。不重复注入：手动轮原样预填再合并会重复，最终 payload.intent 里背景只能出现一次；用户未改 / 后面追加 / 完全改写三种输入各有断言，断言均写用户期望（不把去重守卫的内部条件当判据）。MR 态手动轮复用 store.mr.background 不重新调 LLM，webhook 轮仍按最新 MR 描述重新提炼。c64 的 C4-1~C4-5（剥前缀五分支）、C6/C7/C8 + C1-1~C1-4（重复注入反向验证：三种输入背景只出现一次）、B8~B12（优先级链四分支 + 同源只取一次，从 app.js 抠出真函数就地求值）、B13/B14（poolEmpty 兜底 / 不伪装成有）、C5-1~C5-3（多实例背景不串台）、C2-1/C2-2、C3-1/C3-2、B1~B3/A8/B7/D-1 回归，以及 E3/E4/E5/E7/E7b 反向验证（去掉去重守卫背景确实出现 2 次 / 去重写粗暴会删掉用户完全改写的内容 / 旧行为确实会调模型 / 去掉剥前缀接线判据变假）逐条覆盖。 |
| EXP-32 | 所选生成器决定说明、流程图、追问与派生旅程的执行者 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c47-flowchart-preset-agent.js`<br>`tests/checks/c33-mr-deeplink.js`<br>`app/test/preset_trigger_test.js`<br>`tests/checks/c54-explain-survey.js` | 两个不同 runner 验证单 Agent、流程图重试、派生旅程及追问。webhook 与触发接口断言显式选择和旧默认路径。 |
| INTENT-SCOPE | 「本次改动背景」草稿按 (仓库+对比基线+待评审分支) 隔离：切分支不串、切回来还在 | 修复 | P0 | ✅ 已覆盖 | `tests/ui/u17-intent-scope.js` | 用户实测（截图）：切了分支，成本确认窗里的「本次改动背景」还是上一个分支填的内容 → 把错误背景送进模型上下文，拿 A 分支的目标去评 B 分支的改动，必然出「偏离需求」类误报。根因：浏览器端草稿记忆只按仓库存（localStorage 键 crv_intent:<repo>），切分支照样命中。修法：键扩成 crv_intent:<repo>::<base>::<target>，读写 5 处调用点全部带分支（生成窗 / 检查窗 / currentIntent 兜底 / 两处写入）；旧键不再读取并顺手清掉（分不清所属分支，宁可空着让用户重填）。服务端 meta.intent 本来按 key(repo,base,target) 隔离，不受影响。u17 按 tests/acceptance/intent-scope.md 写（10 通过 1 跳过）：A1 切分支为空、C1 不填直接生成时发给服务端的 intent 为空（并旁证系统确实提醒过「没填背景」）、A2 切回恢复、D1 同分支不清空、B1/B2 检查侧与生成侧一致且共用一份。修复前 A1/C1/B1 三条红，即为反向验证。A3（只换 base）因测试仓库只有一个 base 无法构造，已在用例里显式 skip 并注明由键含 base 字段保证。 |
| CRIT-08 | 折叠态的「按意见重写」只在展开面板里；5 分零意见不提供重写 | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u21-critic-collapse.js` | v2.22.3 用户反馈：审稿意见常驻展开遮住说明 |
| CTX-01 | 追问/划词的上下文完整性：划词追问带该处改动上下文、截断如实标注、选区超限有提示 | 修复 | P1 | ✅ 已覆盖 | `tests/checks/c17-agent-context.js` | 用户实测疑问：划词追问传给后端的只有选中几行，上下文可能不全。核实：sel 产物原来只存 {file,lines,hunkHeader,code}，hunkContext 首次分析后即丢；客户端 hunkContextOf 固定取 hunk 头 120 行再截 1600 字符，提示词却写「完整改动」；说明卡追问的大 hunk（>120 行）不标注截断；选区超 80 行/6000 字符静默无反应。修法：sel 存 hunkContext；sel-ask 的模型消息带【该处改动的上下文】；上下文围绕选区取（200 行/6000 字符）并回报 total/shown，prompt 写「共 N 行、仅前 M 行」；/api/ask 同样标注 ctx.truncated；超限改为 toast 提示。c17 用假模型端点抓请求体断言。 |
| EXP-06 | 本次改动背景注入 + 超长提炼 + 与代码冲突以代码为准 | 功能 | P1 | ✅ 已覆盖 | `app/test/intent_test.js` |  |
| EXP-07 | 说明卡：追问 / 划词 / 实时解读 / 保存为正式说明 | 功能 | P1 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| EXP-08 | 审稿与批量修正（只有分更高才写回） | 功能 | P1 | ✅ 已覆盖 | `app/test/critic_test.js` |  |
| EXP-12 | 背景 >2000 字提炼为要点注入，原文落盘 intents/ 不丢 | 准确性 | P1 | ✅ 已覆盖 | `app/test/intent_test.js` |  |
| EXP-13 | 长背景 + 知识库落 .argus/（README/intent/kb）供 agent 自读，用完即删 | 功能 | P1 | ✅ 已覆盖 | `app/test/agentctx_test.js` |  |
| EXP-15 | 发现跳转到说明卡后的「上一条/下一条/回到列表」与 n/p 一致 | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u9-view-gaps.js`<br>`app/test/ui_findings_fail.js` | u9 从发现清单跳到代码后逐条走查：上一条/下一条按钮与 n/p 快捷键落到同一处（比对 hunk id + 第 n/N 条计数），回到列表能退出导航；到首/到尾给出提示（v2.15.23 起是 toast：已是第一条/最后一条，不再是静默 return） |
| EXP-17 | 背景为空时先提醒一次（仍然不填 / 回去填写） | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 背景为空时点生成会先弹提醒（intentWarnMask）或成本确认窗，不会直接开跑 |
| EXP-18 | 「测试模型」用未保存表单值、五阶段诊断、诊断信息可复制且 Key 脱敏 | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | 五阶段实测：缺 Base URL→stage=config(400)、连不上→network、端点 500→http、返回 HTML→parse、成功→ok+ms；副模型 testTarget=reviewModel 可单独测 |
| EXP-20 | 清除记录：列出全部范围、输入「删除」才执行、知识库与归档不受影响 | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 危险操作无用例，且无前端确认断言。建议 guard-ui u1 补（输入错误文字时按钮不可用） |
| EXP-21 | 单处「按意见重写」出建议稿不覆盖原文，点「采用此稿」才写回 | 功能 | P1 | ✅ 已覆盖 | `app/test/critic_test.js` |  |
| EXP-27 | 同文件多处改动只做一次「链路勘察」，且勘察结论只当线索、逐处校验覆盖才允许少探索 | 准确性 | P1 | ✅ 已覆盖 | `tests/checks/c54-explain-survey.js` | 真实日志（starrocks MR，32 文件 / 65 处）：说明侧单次本地 agent 调用 16~28 个 step、31~92 秒，同一批数据模型直连只要 5.4 秒。根因不是参数/认证/权限，而是提示词要求「每处改动至少做三件事」（读完整函数 + rg 搜调用方 + git log -5），而 generateWith 写死 splitHunkBatches(hunks, 1) —— 同一文件 N 处改动，同一套探索重复做 N 遍。修法两半：① 每个文件先勘察一次（kind:'survey'，输出严格 JSON 的线索），产出复用给该文件每一处；② **逐处校验材料覆盖**，只有本处改动行落在勘察给出的函数行号内 / 被 hunkIds 显式绑定 / 改动行出现线索符号时，才改用「少探索」提示词，其余必须退回原来的「至少做三件事」。codex 评审结论是本版唯一依据：「保留探索复用、逐处输出，撤掉共享结论可以直接采信」——勘察是线索不是事实，提示词里写清「可能有误，须自行核实、正文引用的行号要抽查核实、不足就继续自己查」。配套：删减必须显式标记（truncated / droppedCount 并渲染进提示词）；callers/callees 带 from/to/where/hunkIds 才能表达「谁调用了哪个被改函数」；勘察输入改用 hunkId+位置+前几行变更的摘要（14 处也能全塞进去，真塞不下就明说「只给前 N 处」）并用上作者填的改动意图；勘察失败/非 JSON 时该文件各处退回独立探索（说明一处不少、进度如实播报）；门槛 SURVEY_MIN_HUNKS=6 按 q×ΣΔ≥1.2×S 推导（只有 14 处与 6 处的文件会触发）。同时删掉老提示词里那两个从未被强制执行的硬限制（工具调用次数上限 + 总时长上限），换成证据导向的收束语，与用户口径「不要限制轮次，准确最重要」对齐。 v2.33.2 追加：实测该批「不设上限」的措辞被模型执行成穷尽式考古（单次 29~93 次工具调用），单次调用成本被推到 CLI 的 --max-budget-usd 之上，反而整侧失败。现改为「够用即收尾」——保留证据导向判据，另列三条「够用」标志（看清所在函数/知道主要调用方/知道最近一次相关提交），并明写「不需要穷尽所有调用链、不需要读完整个文件、不需要追溯全部历史」；仍不给任何数字上限。 |
| EXP-29 | 进度播报里的组合名必须可读：preset 是对象时取 name/label/id，取不到兜「所选组合」，永不输出 [object Object] | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c54-explain-survey.js` | 真实事故（用户截图，v2.33.1）：进度区出现 `组合「[object Object]」展开为 2 个生成器（main-model、main-agent）`。根因：组合（preset）路径下 `payload.preset` 是对象 `{id, name, scope}`，老代码直接 `${payload.preset}` 插值。这段是**给用户看的进度**（不是内部日志），必须永远可读，也绝不能把对象/JSON 吐出去。修法：explainer 新增并导出 presetLabelOf(preset)，取值优先级 name → label → id（字符串直接用），一个都没有（含空对象/布尔/null）返回空串，由调用方兜成「所选组合」。c54 S45~S47 用真 handler 断言三种输入的播报原文：对象带 name → `组合「默认组合」…`；字符串 → `组合「p1」…`；对象只有 id → `组合「p1」…`；并断言播报里不含 [object Object]。 |
| VER-01 | 说明的多版本：编辑/重新生成/保存为正式说明都追加版本，默认最新、历史只读、可恢复（老产物自动折 v1） | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c18-versions.js` | 只追加不覆盖：note/edit 追加 manual 版本；note/version 只切「当前查看」（历史不动）；note/restore 把老版本复制成新版本（via=restore）；同内容重复保存不刷版本号；/api/hunk/keep 与生成/重新生成走同一套 appendNoteVersion（explainer._mergeSave 已改）。老产物（只有 body）由 contract.ensureStoreShape → core/versions.ensureStoreVersions 在读取路径自动折成 v1，不改写磁盘。c18 断言 16 条（含 version 越界 400、viewer 403）。 |
| ASKHIST-01 | 追问带上多少轮历史可配置（settings.askHistoryMax：默认 6、非法回落 6、上限 20，/api/ask 与 /api/sel-ask 同口径） | 功能 | P2 | ✅ 已覆盖 | `tests/checks/c19-ask-history.js` | TDD 五步产出：先写用例（只动 tests/）→ 人工确认冻结 → 跑红（5/10 失败）→ agent 生成实现（只动 app/src/http/api.js）→ 跑绿（52 组 0 失败）。实现为 askHistoryMaxOf(llm)：Number 解析失败/小于 1 回落 6，上限 20。跑绿时曾被 g3 守卫拦下（静默 catch），回喂后补了 silent-ok 注释。 |
| EXP-14 | 复用本地 agent 会话：换提交自动换会话 / 24h / 10 次 / 加锁 / 失败退回 | 功能 | P2 | ✅ 已覆盖 | `tests/checks/c10-ops.js`<br>`tests/checks/c33-bridge-session.js` | c10-ops 已覆盖本仓库内的全部判据：开关可保存回读、engine/agent.js 真的消费 agentSessionReuse（不是死开关）、24h 与 10 次两个失效上限、换提交（sessionKey 变）换会话、sessionLocks 加锁。sessionArgs 纯函数单测（tests/checks/c33-bridge-session.js）覆盖 sessionId→CLI 参数映射（claude/costrict 的 csc 与 cs 两形态/opencode/dsh + 空 sessionId），端到端会话恢复效果属 CLI 集成、非单测范畴。 |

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

## AI 评审发现（23 条：✅23 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| AQA-02 | 检查完自动让 Agent 复核模型发现与证据不足的发现：无证据/有反证的不作为问题呈现，但过滤必须可查 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c26-suppressed.js`<br>`tests/checks/c82-model-finding-agent-review.js` | 用户口径：上下文缺失的不要作为问题呈现（不是降级、不是标待核对）；模型拿不到仓库上下文，证据看起来再足也需要 Agent 核实。实现：检查收尾在配置复核 Agent 且开启 autoVerify 时，对所有模型发现（detectedBy 含非当前 Agent 来源）以及证据不足（confidence<high / evidence 摘不出文件:行号）的 draft 发现逐条 verifyOne（只用本地 Agent，不用模型自证；Agent 不可用整轮跳过并说明），R1 反证→refuted、R2 无证据→unverified，两者都打 suppressed 标记（不删数据）；解析失败（unverified 技术故障）不 suppress。契约层把 suppressed 加进 validateFinding 白名单，findingsSummary 的 total/bySeverity/open 排除它、单列 suppressed 与 suppressedAll，前端发现清单底部给「已自动复核过滤 N 条」折叠区并可点开看证据链。 |
| FND-01 | 单模型/并行/纯 agent 三种模式 | 功能 | P0 | ✅ 已覆盖 | `app/test/findings_mode_test.js` |  |
| FND-02 | 契约校验：非法输出拒收并重试 | 健壮性 | P0 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| FND-04 | 人守门：采纳/驳回/重开 + 处置留痕 | 功能 | P0 | ✅ 已覆盖 | `app/test/consistency_test.js` |  |
| FND-05 | 全失败不显示「✓ 未发现问题」，给出每评审器原因 | 健壮性 | P0 | ✅ 已覆盖 | `app/test/findings_fail_test.js` | v2.15.12 事故 |
| FND-06 | 中途停止：未跑到的文件不算「没问题」 | 健壮性 | P0 | ✅ 已覆盖 | `app/test/ui_findings_fail.js` | v2.15.13 事故 |
| FND-07 | 失败文件重试与仅检查缺失部分 | 功能 | P0 | ✅ 已覆盖 | `app/test/ui_findings_fail.js`<br>`app/test/findings_fail_test.js`<br>`app/test/preset_trigger_test.js`<br>`tests/ui/u2-accuracy.js` | 正常零发现在缺失范围之外。按批记录成功、失败与仅模型完成的 Agent 降级。 |
| FND-10 | 失败原因归类人话（连不上/鉴权/404/限流/5xx/超时/桥接/契约）且凭据打码 | 安全 | P0 | ✅ 已覆盖 | `app/test/findings_fail_test.js` |  |
| FND-11 | 「重试这 N 个文件」只重查失败、旧发现不删、成功后整体替换 | 功能 | P0 | ✅ 已覆盖 | `app/test/ui_findings_fail.js` |  |
| FND-14 | 检查提示词按执行者分版：agent 必须读仓库核实，模型直连上下文缺失一律不报 | 修复 | P0 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | 2026-11-26 用户反馈：一条「严重」发现的依据写着「未在本次 diff 中给出」，追问为何说扫全库。根因是提示词对模型直连也写着「你有权读取仓库/必须结合全库代码」，而模型没有读取能力。现按执行者分版：agent 版保留全库取证与反例搜索；模型版如实声明材料范围，且上下文缺失的条目**一律不报**（不是降级 minor）；落库前再兜一道 ctxGap 过滤。c9 的 PROMPT-01~06 钉住两版差异，并抓真实请求体防 via 传错 |
| VFY-01 | 复核一条发现：隔离上下文的质疑方去仓库取证；反例可判非问题或按复核结论重新定级，保留原级别可追溯 | 准确性 | P0 | ✅ 已覆盖 | `tests/checks/c13-verify-api.js` | c13 端到端：verification 落盘（含 counter/commands/premises/rule），refuted 直接驳回（dismissed），blocker→major，severity 仍保留原值可追溯 |
| VFY-02 | 复核的权限边界：viewer 403、reviewer 可用 | 安全 | P0 | ✅ 已覆盖 | `tests/checks/c13-verify-api.js`<br>`tests/checks/c3-authz.js` | c13 实测 viewer 403 / reviewer 200；c3 的权限矩阵也覆盖该路由 |
| VFY-03 | 复核失败（模型不可用/输出非 JSON）逐条降级为 unverified，不 5xx、不改级别 | 健壮性 | P0 | ✅ 已覆盖 | `tests/checks/c12-verify.js`<br>`tests/checks/c13-verify-api.js` | c12 的 R0 分支 + c13 的模型不可用实测：宁可不判，也不乱降 |
| VFY-04 | 判定规则确定：R1 反例→非问题/重新定级（可从当前有效等级继续降级） / R2 前提未验证→上限 major / R3 无证据→不改级别 / R4 有据→维持 | 准确性 | P0 | ✅ 已覆盖 | `tests/checks/c12-verify.js`<br>`tests/checks/c81-verify-regrade.js` | c12 纯函数断言（含累计降级/建议等级只降不升）+ c81 端到端（blocker→major→minor→info、一次重定级、refuted 直接驳回）；同一输入两次判定完全一致（不依赖模型，可复现） |
| AI-FIND-02 | 发现「依据」的长度契约：上限 600 字符，超长截断必须留痕（末尾 … + 界面提示），不静默切半句 | 修复 | P1 | ✅ 已覆盖 | `app/test/diffparse_test.js` | 线上反馈：发现详情的「原始依据」停在「…明确写『等」，用户以为界面没渲染完。根因是契约层 evidence 按 200 字符 cleanStr 硬切、不加省略号。修法：新增 cleanText（截断补 …），evidence 上限 600、提示词口径 200→300 字（给模型留超写空间）；description/suggestion/title 同样改为留痕截断；界面在依据以 … 结尾时显示「依据超长，已截断（悬停可看全部）」并加 title。diffparse_test 断言：300 字完整保留、900 字截到 600 且以 … 结尾。 |
| FIND-ACT | 说明卡里的发现条目：整条可进详情、一键引用走引用条（不塞满输入框、不冲掉草稿） | 修复 | P1 | ✅ 已覆盖 | `tests/ui/u16-card-find-actions.js` | 用户实测两处：①放大态左栏点「详情 ›」没反应；②点「引用到追问」把整条发现（标题/位置/问题/依据/建议/指令）一股脑塞进输入框，用户还要补自己的问题，前面压一大坨，还会冲掉已打的字。根因：①bindCardFindings 只选 .card-finding（常态说明卡），放大态左栏条目 class 是 .exp-find → 整条与「详情 ›」都没绑事件；②quoteFinding 直接 input.value = 整段。做法：绑定扩到 .card-finding,.exp-find（两种形态 data-find-hid/li 一致）；引用改为 setCardRef({kind:'finding', text:完整内容, label:'【严重度·类别】标题 · 文件'})，引用条只显示一行摘要、全文挂 title，输入框留空或保留用户草稿；发送时按类型拼装（新增 buildAskQuestion）。顺带修掉两个既有问题：原来「AI 说明」也被套 ``` 代码围栏发给模型；withCardRef 是从未被调用的死代码，与 doAsk 内联拼装是两份口径，现已收敛成 buildAskQuestion 一份。u16 15 条（详情可开、输入框留空、摘要一行、title 有全文、草稿不被冲、/api/ask 请求体含完整内容且只有一段材料、发送后清空）。 v2.15.49 复盘后改成**事件委托**（治本）：病根是「同一语义两份渲染，各自按自己的 class 重新绑定」——v2.15.46 只改了常态 .card-finding，放大态 .exp-find 漏绑；而 u8 只覆盖常态，测试也拦不住。现在在 #card 上委托一次、按属性（data-find-hid + data-find-li）找条目，任何新增形态只要带这两个属性就自动可用，不再依赖「某个 render 记得调用绑定」（幂等，重复调用不重复绑）。u16 新增一条断言直接验这个机制：现插一个「假想的新形态」节点，点击应能打开详情。 v2.15.50：用户要求「不准跟着实现写」。补 tests/acceptance/{README,card-find-actions}.md（模板 + 24 条用户视角验收点 + 形态矩阵），u16 按清单重写为 31 条（断言名带编号，定位改用 data-find-hid 属性 + 按钮文案，不认实现里的 class）。清单首跑即抓出 E1：常态卡显示已驳回的发现、放大态不显示（两处过滤口径不一致），已统一为「驳回的与自动过滤的都不算本处发现」。三处反向验证（改回漏绑 → A4/A7 红；改回塞满输入框 → A6/C1/C3/C4/C5 红；改回旧过滤 → E1 红），证明断言抓得住问题而非给实现背书。 |
| FND-03 | 跨评审器合并 + detectedBy 共识标注 + LLM 仲裁 | 功能 | P1 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| FND-08 | 副模型可单独测连（主模型通 ≠ 副模型可用） | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | c9 实跑：POST /api/llm/test 带 testTarget=reviewModel + reviewModelId → ok=true（主模型通不代表副模型可用，这条单独测副模型） |
| FND-09 | 大文件自动分批（每批 2 处改动）避免输出截断漏评 | 健壮性 | P1 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | 单文件 5 处改动 → 拆成多批调用（实测 6 次请求 ≥2），不是一次塞爆 |
| FND-13 | 评审策略段控三档：「本地 agent」档仅在开启 agent 时出现 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 按钮 display:none 的逻辑无断言；属权限/配置态可见性 |
| RERUN-01 | 重跑检查时旧发现的去留：成功文件整体替换（不残留）、失败文件保留并明说、消失锚点清掉 | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c29-rerun-replace.js` | 用户提问：「重新运行 AI 检查时会删掉之前的重新触发吗，老的会不会残留？因为之前的可能有问题」。语义（c29 12 条钉住）：①该文件检查成功 → 先 delete 该文件所有 hunk 的旧发现，再写本轮结果（重查=替换，不叠加），新结果 0 条时旧的全清；②检查失败（超时/连不上/鉴权）→ 旧发现原样保留，进度明说「这些文件的旧发现未被改动，可重试」——不允许「检查失败=问题清空」；③本轮 diff 里已消失的 hunk → 发现清掉；④已采纳/驳回的发现同样被替换（重查不按处置状态豁免），但采纳时落的评审评论存于 store.comments，不随发现消失；⑤suppressed（自动复核过滤）属于发现对象，替换时不留残影。替换粒度是**文件**，所以「重跑后还有旧发现」只会发生在检查没成功的文件上。用例里 hunkId 用 anchor.computeHunkId 算，并额外断言「算出的 id 与引擎落库的 id 一致」——否则替换分支命中不了，用例会假通过。 ⑥边界：fileFailed 只在「全部评审器失败/全部批次失败」时为真，所以「部分评审器失败」（1 个说 0 条 + 1 个挂了）仍按成功侧结果整体替换 —— 旧发现被清，进度里必须出现「⚠ 部分评审器失败」。用户问的「上一轮报问题、这一轮没发现」正是这一路径：只要该文件这次检查成功（含部分失败），旧问题就被删除，界面显示「✓ 未发现问题」。用例 15 条。 |
| VER-02 | 检查发现的版本：编辑标题/说明/依据追加版本、可切历史只读、可恢复；重查按标题续链 | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c18-versions.js` | finding/edit 只允许改 title/description/evidence/suggestion（严重度/分类属模型结论不动），追加 manual 版本；finding/version、finding/restore 同说明口径；序号越界 400（列表刷新后不会改错条目）。重查时 mergeFindingList 按「标题归一化」把新旧发现对上，同一问题续链、新问题从 v1 起。权限：说明编辑 developer（与追问同），发现编辑 reviewer（与处置同）—— c18 覆盖 developer 可改说明但改发现 403、viewer 改说明 403。 |
| FND-12 | LLM 仲裁：近似重复交主模型终审、失败回退确定性合并不丢发现 | 功能 | P2 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | 仲裁关：提示词无仲裁要求；仲裁开 + 并行两评审器 → 调用数从 2 增到 ≥3（真的多发了合并请求） |

## 走读旅程（34 条：✅34 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| JR-01 | 生成入口：随说明一起 / 只生成旅程 | 功能 | P0 | ✅ 已覆盖 | `app/test/ui_journey_autochain.js` |  |
| JR-02 | 严格 1:1：节点集合 = 改动集合 | 准确性 | P0 | ✅ 已覆盖 | `app/test/journey_test.js` |  |
| JR-03 | 骨架分批：169 处也能排出逻辑顺序 | 健壮性 | P0 | ✅ 已覆盖 | `app/test/journey_test.js` | v2.15.11 事故 |
| JR-04 | 降级三态（no-llm / order-by-path / skeleton-invalid / nodes-missing / partial） | 健壮性 | P0 | ✅ 已覆盖 | `app/test/ui_journey_degrade.js` | nodes-missing 的降级条说明顺序已生成且导语全缺，悬停说明本节点缺导语及模型/agent 未产出逐处导语。 |
| JR-22 | 独立总览页：GET /api/journey/view（空态 200、非法 key 400、只读访客可读、页面真的调接口） | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c40-journey-overview.js` | 旅程优化 P1（§7.5.1 独立大画布） |
| JR-25 | MR 评审也能生成走读旅程，且 agent 读的是该 MR 源码版本、结果落回眼前这份 MR 产物 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c52-journey-mr.js`<br>`app/test/journey_mr_test.js` | v2.25 用户报障：MR 里「只生成旅程」按钮是灰的。根因＝/api/journey/generate 没有 mr 分支，拿 gitlab-mr:<pid>!<iid> 当仓库路径校验必 400「仓库无效」，前端只好禁用三个入口。修法：带 mr 时先把该 MR 源码拉到本地检出（clone/fetch/补分支，不动用户工作区），再用检出当 repo、以 base=MR 目标分支/target=MR 源分支走原流程；key 仍用 MR 产物 key（不落到本地检出路径的命名空间）。另修：MR 任务的 agent 必须读源分支提交的临时检出（此前读检出目录的默认分支）。验收点见 tests/acceptance/journey-mr.md |
| JR-26 | 旅程失败恢复、分类重试和仅生成缺失部分 | 功能 | P0 | ✅ 已覆盖 | `app/test/journey_recovery_test.js`<br>`tests/checks/c51-journey-recovery.js`<br>`app/test/journey_test.js`<br>`tests/ui/u2-accuracy.js` | 一次补齐所需阶段，保留人工顺序、正常导语和已成功批次。完整旅程不入队。 |
| JR-27 | 人工调整：恢复 AI 顺序 + 恢复上一次人工顺序（设计 §8.4） | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c51-journey-recovery.js`<br>`app/test/journey_recovery_test.js` | §8.4 要求「支持恢复 AI 顺序和恢复上一次人工顺序」，此前只有「拖」没有「退」——拖乱了只能重新生成整份，还可能写好文案一起被重写。修法：生成时记 journey.aiOrder；覆盖旧 manual 时推进 manualHistory（上限 5）；新增 POST /api/journey/order-restore，to ∈ ai\|prev-manual。恢复 AI 顺序 = 删除 manual（当前 manual 先入 history，可反悔）；恢复上一次 = 从 history 取最近一条。两者都**只改 manual/order，绝不重建 nodes**（J10 逐字断言）。没有可恢复内容时 400 并说清缺什么（不静默当成某种默认）。 |
| JR-28 | 大型项目可读性：模块标注（风险/主链路/测试/优先级）+ 逻辑步骤层级（设计 §6.1/§6.3） | 功能 | P0 | ✅ 已覆盖 | `app/test/journey_recovery_test.js`<br>`app/test/journey_view_test.js` | 设计 §6.1 要求模块卡默认展示改动数量/风险/是否有主链路/是否有测试/推荐优先级，点开模块后展开 3~10 个逻辑步骤（每步对应多个文件或 hunk），最后才是 Diff；§6.3 明确禁止「用一条几百步的线性列表替代模块聚合」。此前模块详情把全部 hunk 平铺，上千处改动就是一屏长列表。修法：buildSteps 按「文件 + 行号相邻」切段、超过 10 段时合并最小相邻段、保证步骤覆盖全部 hunk 一个不丢；模块卡补 hasTest/hasMainChain/priority 三个标注。**风险等级沿用既有的 riskOfModule（角色+改动量，带 riskWhy 可解释）**，曾另写过一版按文件类型的判定，被 buildView 覆盖导致两套口径打架（实测配置+业务同改判出 low），已删。 |
| JR-30 | 结构校验与事实边界：知识点 where 必须引用本次 diff 里的真实文件（设计 §9.1/§9.2） | 准确性 | P0 | ✅ 已覆盖 | `app/test/journey_test.js` | v2.24：模型幻觉的路径会让「在代码里」指向仓库里不存在的文件。口径＝只认 diff 里的文件（忽略行号/相对路径/仅文件名），对不上摘掉 where 但保留知识点；无 diff 上下文时不校验（宁保留不误删） |
| JR-31 | 总览页举证必须渲染出来：节点带文件路径，模块与逻辑步骤的「N 个文件」不为 0 | 准确性 | P0 | ✅ 已覆盖 | `app/test/journey_view_test.js` | v2.25 用户报障：总览页「关联文件（0 个 / 2 处）」自相矛盾、证据栏显示「该模块的节点没有文件位置信息」、步骤头「N 处 · 0 个文件」、每条 hunk 路径行空白。根因：normalizeJourney 构造 nodes 时只写 t/why/m/k，从不写 f，而 buildModule/buildSteps 都按 nd.f 取。修法：节点补 f（文件路径）与 at（起始行）。用例走真实 normalizeJourney（原来所有用例手工塞 f，把 bug 掩盖了）。 |
| JR-32 | 旅程的本地 agent 读的是本次对比的 target 提交（本地仓库评审同样保证，工作区 exact 时不建临时检出） | 准确性 | P0 | ✅ 已覆盖 | `tests/checks/c53-journey-workspace-ref.js` | 用户报障追问「工作区版本不对，不该保证版本正确吗」。根因：runHandler 的门槛写成 `!payload.mr` → 只有 MR 评审才 prepareAgentWorkspace，本地仓库评审时 payload.agentRepo 永不设置，agentRepoOf 回落到用户当前工作区，agent 在错误分支上 Grep。历史上的两次处置都是绕：v2.15.37 加 NO_EXPLORE_NOTE（禁止读代码）、v2.31.3 加 noTools:true（禁止用工具）——后者把绕法真正执行，旅程从 13~31 轮/180s 变成 1 轮/5s，但 why/evidence 这些本该有代码依据的字段只能拿 diff 片段编，质量下降是静默的。本次修根因：门槛改成「有真实本地仓库 + 有 agent」，与说明侧/检查侧同源；NO_EXPLORE_NOTE 改成「可以读、引用要给 文件:行号」；撤掉旅程的 noTools。同时保留两类纯文本任务的 noTools（bench 评委、critic 审稿），并明确 critic 重写说明与 flowchart 必须读仓库、不许带 noTools。c53 造两分支临时仓库（工作区停 main、改动在 feature），断言 agent 目录 HEAD == feature 提交、文件内容确是 feature 版本、用户工作区未被切分支、exact 场景零开销、提示词不禁止读代码也不删空约束、以及 W6/W7 的静态断言。 |
| JR-05 | 知识点：别名容错 + 空则补一次 + 为空给原因 | 功能 | P1 | ✅ 已覆盖 | `app/test/journey_test.js` |  |
| JR-06 | 设计说明区块：排序原则/前后 3 步/跳转/自检 | 功能 | P1 | ✅ 已覆盖 | `app/test/ui_journey_design.js` |  |
| JR-07 | 人工顺序（拖动）+ 覆盖确认 + 位置记忆 | 功能 | P1 | ✅ 已覆盖 | `app/test/ui_journey.js` |  |
| JR-08 | 排队生成 + 取消排队 | 功能 | P1 | ✅ 已覆盖 | `app/test/ui_journey_queue.js` |  |
| JR-09 | 缩放四档 + 筛选条只改视图不改数据 | 功能 | P1 | ✅ 已覆盖 | `app/test/ui_journey.js` |  |
| JR-10 | 已读三态（白/黄/绿）+ 节点右侧评论数 | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u10-journey-gaps.js`<br>`app/test/ui_journey.js` | u10：节点右侧评论数按接口真实条数显示（1 条显示 💬1、2 条显示 💬2、无评论不显示徽章而不是虚报 0）；三态底色实测互不相同（白 rgb(255,255,255) / 黄 rgb(251,243,221) / 绿 rgb(230,252,245)），点 ✓ → confirmed、点节点 → visited、取消 ✓ 回 visited；点完之后 /api/journey 的 visited/confirmed 与界面高亮逐一一致 |
| JR-11 | 抽屉键盘：↑↓ 换步 / Enter 打开当前处 / Esc 收起，一次只关一层 | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u10-journey-gaps.js`<br>`app/test/ui_journey.js` | u10：↑↓ 换步时底部步号 ±1、.on 高亮同步、并且 diff 真的跳到该步 hunk（不只是改高亮）；焦点在抽屉内时 Enter 打开当前这一处；「说明卡（上层）+ 抽屉（下层）」同时打开时，第 1 次 Esc 只关卡片、抽屉仍在，第 2 次 Esc 才收抽屉 |
| JR-12 | 位置记忆：步数/缩放/筛选/滚动；开说明卡收起、关闭后回原位 | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u10-journey-gaps.js`<br>`app/test/ui_journey.js` | u10：缩到 80% + 只看业务代码 + 停在第 3 步 + 正文滚到 90px，点改动行开说明卡 → 抽屉自动收起；Esc 关卡后抽屉自动回来且步号/高亮/缩放/筛选/滚动位置全部保持（90→90，±6）；localStorage crv_jr_<key> 里 open/cur/tier/kind/scrollTop 均落盘 |
| JR-13 | 排队按评审记：切仓库回来仍在、换评审不串 | 功能 | P1 | ✅ 已覆盖 | `app/test/ui_journey_queue.js` |  |
| JR-14 | 上千处改动全量展示，缩放只改呈现密度不分页不截断 | 健壮性 | P1 | ✅ 已覆盖 | `tests/checks/c8-gaps.js` | 1000 处改动：totalHunks=1000、旅程节点 1000 个、id 无重复、strict 1:1，降级来源如实标注 |
| JR-15 | 旅程接口权限：读 viewer / 写（generate\|order\|progress）developer | 安全 | P1 | ✅ 已覆盖 | `tests/checks/c3-authz.js` | c3「旅程权限」小节 10 条：GET /api/journey viewer 可读，generate/order/progress viewer 403、developer 通过 |
| JR-16 | 模型/agent 输出容错：骨架回答被截断时救回顺序、填肉节点键名被改写仍能对上 | 功能 | P1 | ✅ 已覆盖 | `app/test/journey_test.js` | 真实故障（33 处改动的评审）：① 骨架回答被 max_tokens 截断 → JSON 不完整 → 整条链路降级 order-by-path，33 个节点标题全退回改动摘要，可 order 明明就在那段文本里；② 填肉两批都 0/12，因为模型把 hunkId 写成 "5cc0c136（src/app.js:12）"，旧代码只认严格相等的键。修法：salvageOrder() 用 pickIds() 按出现顺序捡出「属于本次的」id（只照抄、不推断），救回后标 partial-order 而非 order-by-path，进度里写「已从文本里救回 N/M 步」；normalizeNodesPayload() 依次尝试严格键→去空白引号→值里的 id/hunkId/hunk→键内 8 位 id（大小写不敏感），nodes 为数组/序数键也能对齐，全批对不上时把模型实际用的键名带进进度。journey_test 38 条（新增 4 组）。 |
| JR-17 | 真实 agent 下的质量：禁止 agent 读工作区（版本不一致）、批内上限压到 6/20、节点模块名归一到骨架模块 | 功能 | P1 | ✅ 已覆盖 | `app/test/journey_test.js` | 用户反馈「走读旅程效果一直不好」，用真实 agent(claude)+真实模型(deepseek-flash) 在 /Users/zmb/study/starrocks 上（base origin/3.5.12_hotfix_20260210 → target ..._20260211，32 文件/65 处改动）复现并定位三件事：① agent 工作区是 4.0.11，diff 来自 3.5.12 hotfix，它 Grep 后得出「当前 HEAD 搜不到这些符号」并回解释而非 JSON（每次 14~20 步工具调用、30~117 秒）；② 填肉一批 12 处只写 4~7 处，60% 节点退回 header 摘要（patched 27/65）；③ 骨架给 6 个中文模块名、填肉写路径名 → 模块全被 normalizeModules 丢掉（0 个），36 个节点落「未归类」。修法：提示词加 NO_EXPLORE_NOTE（只用给定片段、不用工具）+ why 必填；BATCH_SIZE 12→6、SKELETON_BATCH 60→20；批内骨架失败重试一次；normalizeModules 不再丢弃未被引用的模块；alignModules/dirKeyOf 把节点模块名归一到骨架模块（完全一致→互相包含→路径包含→所在目录）。实测对比：骨架失败批 1→0、patched 27→10、模块 0→17（归一后收敛）、单次调用 30~117s→4~22s。 |
| JR-18 | 填肉按「处数+字符预算」组批：19KB 的大批会让 agent 超时，patched 归零 | 功能 | P1 | ✅ 已覆盖 | `app/test/journey_test.js` | 用户指出「10/65 还是有 10 个失败」（其实是 10 个节点退回摘要）。查真实日志：第 9 批 diffText=19476 字符 → agent 超时 240s（6 处全丢），第 7 批 14542 字符 → 只写回 2/6，合计正好 10。根因是按「处数」组批不保证输入规模。修法：planMeatBatches(list, maxCount=6, maxChars=6000) 按字符预算切批（单个超 4000 字符的 hunk 独占一批并截断标注），MEAT_BATCH_CHARS 可被 CRG_MEAT_CHARS 覆盖。实测同一 diff：15 批全部 100%（6/6、3/3、2/2…），patched 0/65、模块 9 个（5 骨架名 + fe/be/docs/test）、未归类 0、耗时 226s。另：alignModules 的目录兜底加收敛——目录分组 >8 时退化为一级目录，避免 26 个碎片模块。 |
| JR-19 | 独立总览页：四段叙事（问题→办法→牵连→结果）+ 复述句；主链路三问；卡片主文案=改了什么 | 功能 | P1 | ✅ 已覆盖 | `app/test/journey_view_test.js`<br>`tests/ui/u20-journey-overview.js` | 旅程优化 P1（§7.5.1 独立大画布） |
| JR-20 | 独立总览页：质量状态区（覆盖率/有标题/有导语/排序来源/规则兜底/降级/模块数，数字带单位） | 功能 | P1 | ✅ 已覆盖 | `app/test/journey_view_test.js`<br>`tests/ui/u20-journey-overview.js` | 旅程优化 P1（§7.5.1 独立大画布） |
| JR-21 | 独立总览页：三种阅读模式（快速⊂标准⊆穷尽）+ 缩放式模块地图 + 模块收敛≤30 且不丢改动 | 功能 | P1 | ✅ 已覆盖 | `app/test/journey_view_test.js`<br>`tests/ui/u20-journey-overview.js` | 旅程优化 P1（§7.5.1 独立大画布） |
| JR-23 | 独立总览页：事实边界（推断要标注、规则兜底要说明来源、不把推测写成调用图） | 功能 | P1 | ✅ 已覆盖 | `app/test/journey_view_test.js`<br>`tests/checks/c40-journey-overview.js` | 旅程优化 P1（§7.5.1 独立大画布） |
| JR-24 | 说明卡关卡后抽屉保持关闭；用户主动重开时步数/缩放/筛选/滚动不丢 | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u10-journey-gaps.js`<br>`tests/ui/u11-layering-combos.js` | v2.22.0 全量回归暴露并修复的既有缺陷（详见 tests/acceptance/journey-overview.md） |
| JR-29 | 质量校验闭环：§9.3 十三个质量指标（覆盖率/各阶段成功率/重试成功率/人工重排等） | 功能 | P1 | ✅ 已覆盖 | `app/test/journey_recovery_test.js`<br>`app/test/journey_view_test.js` | 设计 §9.3 要求记录 13 个指标，并强调「重点不是只看任务成功，而是判断用户是否得到一份可信、可继续使用的旅程」。此前 qualityStats 只算覆盖率与来源分布（且未被主流程调用）。修法：扩展到 13 个指标并接进生成流程（stats.quality 一次算好，前端不重算）；不适用时返回 null 而不是 100（retrySuccess 在没重试时不能假装「全成功」，findingLink 在没有发现时不能算 100%）—— 这条是「指标不许说谎」的关键。 |
| UI-JR-01 | 旅程抽屉头部不许把正文挤没（降级列表撑高时） | 形态 | P1 | ✅ 已覆盖 | `app/test/jr_head_layout_test.js` | 用户报（截图）：降级提示列出多类退化步骤后，下边内容被遮住、滚动只能看一行。根因：.jr-head 设 flex-shrink:0，而 .jr-drawer 是固定高的 flex column —— 头部只能挤占正文，把可滚动的 .jr-body 压到剩一行（滚动条还在，但滚的是那个一行高的区域）。修：.jr-head 改 flex:0 1 auto + max-height:45vh + overflow-y:auto。实测正文区从一行恢复到 290px 且可滚动（内容 505px > 可见 290px）。 |
| UI-JR-02 | 模块归属显式化：覆盖率/未归类等质量指标不再恒为 0 | 准确性 | P1 | ✅ 已覆盖 | `app/test/journey_modules_hunks_test.js` | starrocks 65 处真实 agent 旅程暴露：journeyPipeline 用 m.hunks 统计 covered/completeness/hunkCoverage/uncategorized，但 normalizeModules 只产出 {n,summary}，于是所有覆盖率指标恒为 0、未归类恒为 100%，质量面板全线失真（用户看到「覆盖率 0%」会以为旅程什么都没覆盖，实际 65 个节点都有模块归属）。修：normalizeModules 末尾按节点自身的 m 反查归属，回填每个模块的 hunks（不重新聚类、不伪造）。实测覆盖率 0% → 100%，11 个模块正确统计（如「BE 聚合函数实现」11 处）。 |

## AI说明（2 条：✅2 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| EX-01 | 多生成器择优走硬门槛：被推翻的候选不得当选，全部不合格时如实标注 | 准确性 | P0 | ✅ 已覆盖 | `app/test/explainpick_gate_test.js` | v2.25（契约 §3.4）：旧算法 score=support-counter 直接比分数，导致「写得越具体越容易被扣分、只说不知道反而安全」。新口径：硬门槛优先（格式/无 refuted/有证据），全部不合格时取错误最少的并标 gatePassed=false。同时锁定 PICK_SYSTEM 不得声称能读仓库（防模型编造命令输出——真实事故里它输出了假的 go test 结果）。 |
| EX-02 | 并行度配置不设业务上限（分布式部署要能调上去），空串回落默认 | 易用性 | P1 | ✅ 已覆盖 | `app/test/concurrency_no_cap_test.js` | v2.26 用户拍板：原来 CONCURRENCY_RANGE 把并发锁死在 model[1,10]/agent[1,4]/score[1,10]，前端输入框也有 max；分布式部署时单机上限是错的约束，已全部去掉，只保下限 1 + 防 1e9 的兜底 1000。顺带修了一个真缺陷：clampInt 原来直接把空串 Number('') 当 0 → 夹成并发 1，于是 yaml 里 `model:` 留空会让整份评审慢到没法用且看不出原因，现在空串回落默认值。 |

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

## GitLab（17 条：✅17 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| GL-06 | Webhook：令牌校验失败直接拒绝、同 MR 同头提交并发只跑一次 | 安全 | P0 | ✅ 已覆盖 | `app/test/hardening_test.js` |  |
| GL-07 | MR 回链：自动评审在 MR 留一条可点进平台的评论，跑完编辑成结论 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c33-mr-deeplink.js` | 验收点 A2/A3/A6：先 post 一条「已开始」带深链 <publicBaseUrl>/#/review/<key>，跑完 edit 同一条为结论（不新增评论）；未配 publicBaseUrl 时评审照跑、评论写明原因、不贴 127.0.0.1 假链接 |
| GL-08 | webhook 自动评审 = AI 说明 + AI 检查（可配 explain / onActions / preset） | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c33-mr-deeplink.js` | 验收点 A9/A9b/A10/A11/A12：explain 默认开且尊重 false；onActions 默认 open/reopen（update 需显式开启）；preset 指定后说明与检查都按组合展开；同 MR 同头提交只评审一次 |
| GL-11 | MR 增量提交 → 自动增量刷新（只补新改动，改描述不重跑） | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c34-mr-incremental.js` | 验收点 C1~C8：update 也触发但由 diff 指纹/missing 把关——推新代码只补 missing 的 hunkIds（与页面「重建这 N 处」同一套 staleInfo 判定）、孤儿说明被清、改描述零成本跳过、同头提交幂等、评论照常更新、检查同步触发 |
| GL-12 | 一个 MR 只留一条智鉴评论（有则更新、无则新建，重启后仍复用） | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c35-mr-single-note.js` | 验收点 N1~N7：webhook 触发多次只 post 一次；noteId 落盘重启仍复用；评论被删自动重建；GitLab 不可写不阻断；正文带「第 N 次 · 时间」且不叠加尾注；N8/N8b 接线审计（api.js 不许再直接 postMRNote）；N9 收尾必然把「已开始」改写为「结论」 |
| GL-13 | 深链未登录只读：只能看手上这一份，写接口一律 401 | 安全 | P0 | ✅ 已覆盖 | `tests/checks/c36-deeplink-readonly.js` | 验收点 R1~R5：访客放行 getlab/open、store、comments 等只读接口但拿不到 history/repos/settings/gitlab-projects；写接口 401；登录后恢复 |
| GL-14 | 平台处置/重新生成后自动同步回 GitLab 那一条评论 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c35-mr-single-note.js` | 验收点 S1/S3：findings/act 后自动 upsert，连续处置只 edit 不新增；GitLab 故障不影响平台操作 |
| GL-16 | 评审结论写进 MR 描述顶部固定区块（不被提交记录刷走） | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c38-mr-desc-block.js` | 验收点 M1~M8：不动用户正文、幂等单区块、删除后可恢复、挪位置原位替换、更新失败不影响评审、评论区保留为时间流水。背景：GitLab MR 讨论区是时间正序且 CE 无置顶，评论一定会沉 |
| GL-17 | 推新提交后只重跑该重跑的：确定性影响集 + 行号移动不删评论/发现 + 检查与说明分集 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c34-mr-incremental.js`<br>`app/test/incremental_regen_test.js` | v2.26：webhook 增量路径接上计划书（planIncremental）。此前 ① 说明侧只按 hunkId 判增量（内容没变只是行号变了被当成新改动重跑，真被影响的老改动从不重跑）；② 检查侧连 hunkIds 入参都没有，永远全量；③ orphan 清理连带删 threads/findings/comments（用户实测：文件开头插 5 行 → 同一文件 0/2 处说明幸存）。现在：指纹迁移先认领搬家（配不上才删、有重叠则保留）、静态分析算影响集（零 LLM）、说明与检查各跑各的重跑集。c34 的 C2/C8 锁重跑清单口径与手动入口不被扩，C10 端到端锁「行号移动不丢数据」 |
| GL-01 | 导入 MR（合成 diff 头）+ 打开 MR | 功能 | P1 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| GL-02 | 回写评论（范围 1/2/3）+ Webhook 幂等 | 功能 | P1 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| GL-04 | merge 事件自动归档进报告中心 | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | 假 GitLab 导入 MR → merge webhook（X-Gitlab-Token 校验）→ 报告中心 +1 条、archivedBy=merge、同 MR 同头提交重放幂等 |
| GL-09 | 配置口径：行内数组解析 + 开关布尔容错（explain:false / onActions 曾静默失效） | 健壮性 | P1 | ✅ 已覆盖 | `app/test/config_parse_test.js` | C1~C15：onActions: [open, reopen] 必须解析成数组；explain 无论布尔还是字符串都读对；回链拼装对非法 key / 未配基址 / 尾斜杠的处理 |
| GL-15 | MR 模式工具条显示项目路径与分支（不是 gitlab-mr:1!1 · ? → ?） | 正确性 | P1 | ✅ 已覆盖 | `tests/checks/c37-mr-ctx-display.js` | 验收点 D1~D6：open 返回 base/target（老产物用 MR 分支兜底）；projectPath 从 references.full 取 `!` 前段、从 webUrl 兜底；前端不再按路径切分逻辑标识 |
| GL-03 | 未配置时状态明确、接口可预期报错 | 健壮性 | P2 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | 未配置/不可达时：status 如实回显配置、真拉项目列表返回 5xx 可读错误（不静默空列表） |
| GL-05 | 纯 MR 模式无本地仓库时退回模型直连；MR 模式预览不支持给出提示 | 健壮性 | P2 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | 配置齐全时 status 200；不可达时 status 如实回显配置，真拉项目列表返回 5xx 可读错误（不静默空列表） |
| GL-10 | GitLab 徽章模板：一键复制回链地址（用户去 GitLab 点一次添加徽章） | 功能 | P2 | ✅ 已覆盖 | `tests/checks/c33-mr-deeplink.js` | 验收点 A1/A1b：/api/gitlab/badge-template 返回可粘贴的链接/图片字段（含 %{project_path}），尾斜杠归一 |

## 报告（9 条：✅9 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| RPT-01 | 导出 HTML/Markdown（自包含）+ 归档快照 | 功能 | P0 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| RPT-04 | 归档是冻结快照：之后说明/发现再变，归档件不变 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c4-report-export.js`<br>`app/test/run_tests.js` | c4「RPT-05 归档 = 冻结快照」段落：归档后改源产物（发现 5→6、说明改写），再读归档件——仍是 5 条、不含新发现、不含改写文字、两次读取逐字节一致且等于索引 size；同时对同一 key 的即时导出是 6 条形成对照 |
| RPT-06 | 报告内容完整性：执行摘要/风险清单/说明汇编/讨论纪要/模型透明度附录 | 准确性 | P0 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| RPT-07 | 导出件自包含：不引用外网、不出现本地绝对路径与未替换占位符 | 准确性 | P0 | ✅ 已覆盖 | `tests/checks/c4-report-export.js` | c4 实跑 108 条：HTML 自包含（无外链/无本地绝对路径/无占位符）+ MD 结构规范。 |
| RPT-08 | 导出件里的数字 == 源产物实际数字（改动处/覆盖/发现/讨论四处对账） | 准确性 | P0 | ✅ 已覆盖 | `tests/checks/c4-report-export.js` | c4 对账四处：改动处总数 / 已覆盖 / 发现按严重度 / 讨论条数。 |
| RPT-02 | 讨论纪要 + 模型透明度附录 | 功能 | P1 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| RPT-03 | 报告中心列表/查看/删除（不影响源报告） | 功能 | P1 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| RPT-05 | 报告中心删除只清归档，不影响源评审与产物 | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c4-report-export.js`<br>`app/test/run_tests.js` | c4「RPT-06 删除归档不影响源产物」段落：删归档后索引无该条、文件 404；源 store 说明 3 处 / 发现 6 条 / 评论 3 条都在，说明文字仍是被改写版本；还能重新导出（6 条、口径 3/4 处 75%）并重新归档拿到新 id |
| RPT-09 | Markdown 导出：代码块成对闭合、表格列数一致、标题不跳级 | 准确性 | P2 | ✅ 已覆盖 | `tests/checks/c4-report-export.js` |  |

## 团队与权限（18 条：✅18 ⚠️0 ❌0 🔧0）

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
| AUTHZ-08 | 登录后顶栏入口不被探测期/只读态误判（用户管理·退出·评测台按身份下发，1024 宽不撑出横向滚动） | 功能 | P0 | ✅ 已覆盖 | `tests/ui/u6-signup.js`<br>`tests/ui/u1-layout.js` | v2.22.0：探测期 authEnabled=false + applyReadonlyGuest 揭开 READONLY_HIDDEN 导致非 owner 也看到管理员入口 |
| AUTH-05 | 同机多实例会话互不顶替（cookie 带端口） | 功能 | P1 | ✅ 已覆盖 | `app/test/multi_instance_auth_test.js` |  |
| AUTH-06 | 登录限流与锁定 | 安全 | P1 | ✅ 已覆盖 | `tests/checks/c3-authz.js`<br>`app/test/e2e_team.js` | c3「登录限流」小节 5 条：连续 5 次错→401、锁定期正确密码也 401、提示可读、按 IP+账号计（不牵连他人） |
| AUTH-07 | 用户管理：创建（显示名可选）/ 改角色 / 重置密码只展示一次 / 停用 / 删除 | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c14-auth-behavior.js`<br>`app/test/security_test.js` | c14 逐行为验收（106 条）：创建（显示名可选→回退用户名、重名 400+USERNAME_TAKEN、弱口令/非法名/未知角色 400、admin 不能建 admin）；改角色（提升后目标用户 /api/auth/me 立刻生效，reviewer 专属写接口 403→200，降级后回到 403）；重置密码（响应/列表/users.json 三处均无明文，新口令 200、旧口令 401，前端用 genRandomPassword+prompt 只显示一次，另有 2 条静态契约防回退）；停用/启用（停用后登录 401、旧 cookie 401/403，启用后恢复，不能停用自己）；删除（列表消失、cookie 立即失效、不能删自己/不能删 owner/删不存在 400）；三个写接口 × 五角色矩阵 15 条。越权红线 14 条每条三层判据：必须恰好 403 + code=FORBIDDEN + 文案点明需要所有者，且**核对落盘**（原口令仍能登录、passHash 未改写、role 未被降级）——只判返回码会被「拒绝但已写盘」骗过去 |
| AUTH-10 | cookieName 自定义；旧名 crv_token 只读兼容 | 兼容 | P1 | ✅ 已覆盖 | `tests/checks/c14-auth-behavior.js`<br>`app/test/multi_instance_auth_test.js` | c14：cookieName: my_token → Set-Cookie 名恰为 my_token（不带端口后缀）、同名会话可用、伪造值 401；旧名 crv_token 按实现只读兼容（同 token 放旧名 200，端口后缀名 401，且不会回写旧名 Set-Cookie）；退出登录清的是自定义名；多实例互不串（A 的 token 在 B 上 401；B 配 other_token 时 my_token 请求 401）；未配 cookieName 的实例仍用 crv_token_<port> |
| AUTHZ-05 | 评测台双门禁：非 owner 403，benchEnabled=false 时 owner 也 403 | 安全 | P1 | ✅ 已覆盖 | `tests/checks/c3-authz.js` |  |
| AUTHZ-06 | 旅程接口：读归 viewer，写（generate/order/progress）归 developer | 安全 | P1 | ✅ 已覆盖 | `tests/checks/c3-authz.js` |  |
| AUTHZ-07 | 同一套界面在五个角色下的入口可见性（用户管理/评测台/报告中心） | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u6-signup.js` |  |
| AUTH-09 | 预置所有者 auth.owner 跳过引导；auth.enabled:false 免登录 | 功能 | P2 | ✅ 已覆盖 | `tests/checks/c14-auth-behavior.js`<br>`tests/checks/c3-authz.js`<br>`app/test/e2e_smoke.js` | c14：① 免登录模式 auth.enabled:false —— /api/auth/config 三个标记全 false、匿名 /api/auth/me 200 且 role=owner、admin 级与 reviewer 级写接口都不被 403、/api/users/list 回 enabled:false + 空表、三个用户管理写接口整体关闭（400 + 文案含「免登录模式」，且 users.json 未被创建）；② 预置所有者 auth.owner —— needSetup=false（跳过引导）、启动即写好 users.json（1 个 owner、displayName=所有者）、不走引导直接登录 200 role=owner、owner 权限真实可用（能再建 owner）、第二个注册者被拒、config 不泄漏预置口令 |

## 数据与部署（11 条：✅11 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| AA-1C1-S3 | 双副本 S3 产物、版本 FIFO、归档正文与共享索引 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c73-aa-s3.js` | 用例已编写，待本机执行。真实 S3 四项参数缺一则跳过。覆盖幂等建桶、流程图、重跑快照、KB、评测、拒签、坏 JSON、旧报告补传与删除重试。另给 PG URL 时核对合入收据事务。[本机验证步骤](../docs/deploy-active-active.md#本机真实-s3-用例) |
| DATA-07 | 站点目录不得指向 app/public 之内（init 校验） | 安全 | P0 | ✅ 已覆盖 | `app/test/security_test.js` |  |
| LOG-02 | 后台运行日志的权限与保留：仅 owner 可读/改配置/下载；保留天数默认 1 天且越界被拒 | 安全 | P0 | ✅ 已覆盖 | `tests/checks/c16-runlog.js` | 日志含 prompt 与源码片段 → developer/admin 读、改配置、下载一律 403，未登录 401；retentionDays=0 或 99 返回 400（不静默改值）；5 天前的文件在剪枝后确实消失、当天文件保留；/logs.html 页面与 logs.js 可达。 |
| DATA-01 | 站点工作目录热切换 + 数据布局 | 功能 | P1 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| DATA-02 | v1 数据目录直接可用（锚点一致） | 兼容 | P1 | ✅ 已覆盖 | `app/test/consistency_test.js` |  |
| DATA-04 | 启动前自检（Node/git/端口/文件/目录） | 发布 | P1 | ✅ 已覆盖 | `tests/checks/c10-ops.js` | 静态实跑：start.sh/start.bat 存在，且自检覆盖 Node 版本、git、端口、应用文件、--check 模式、失败修复指引 |
| DATA-08 | 数据布局与命名（reviews/flowcharts/kb/kbgit/intents/meta/reports/rules.json/users.json/site.json） | 兼容 | P1 | ✅ 已覆盖 | `tests/checks/c7-gaps.js` | data/ 下 reviews/flowcharts/reports/meta 就位；reviews 按 <16 位 hex>.json 落盘 |
| LOG-01 | 后台运行日志：API 请求/响应、模型调用、本地 agent 调用全部落盘；凭据打码、单条限长、增量游标 | 功能 | P1 | ✅ 已覆盖 | `app/test/runlog_test.js`<br>`tests/checks/c16-runlog.js` | 仅所有者可开可看（/api/logs/* 全部 owner）。默认关闭；一天一个 run-YYYY-MM-DD.jsonl，落盘前递归打码（apiKey/token/Bearer/sk-）并截断到 logFieldMax（默认 4000，标注原长）。runlog_test 10 条覆盖写入/游标/过滤/打码/截断/剪枝/开关/模型成功与失败记账；c16 覆盖「默认关闭→打开→真实请求进日志（含请求体打码与响应体）→since 只回新条目→超长截断」。 |
| DATA-03 | 企业组件：S3/MinIO、SQLite/PG、Redis 队列（缺配置明确报错） | 功能 | P2 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| DATA-05 | CRV_HOST / 端口 / 反代路径 | 功能 | P2 | ✅ 已覆盖 | `tests/checks/c10-ops.js` | 端口参数生效（/api/version 有 pid）、cookie 名带端口后缀（同机多实例互不顶替）、默认只绑回环 |
| DATA-06 | 备份=拷贝整目录；迁移=拷到同路径后站点引导指过去 | 功能 | P2 | ✅ 已覆盖 | `tests/checks/c10-ops.js`<br>`tests/checks/c83-site-switch-crypto.js` | 备份=整目录拷贝；新实例 site/init 指到拷贝目录后：needSetup=false、原账号可登录、旧评审 key 仍可读回。c83：新包默认目录换了临时密钥后指到旧数据目录，GitLab 密文令牌仍能解密且测试连接成功；迁移到空目录会带上 gitlab-secrets.key；密文真解不开时 DTO 标 tokenUnreadable 且测试连接提示主密钥问题 |

## 评测台（5 条：✅5 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| BENCH-05 | 仅 owner 可见可用（入口隐藏 + 接口 403），设置开关显式开启 | 安全 | P1 | ✅ 已覆盖 | `tests/checks/c3-authz.js`<br>`tests/ui/u6-signup.js` | c3「评测台双门禁」10 条（非 owner 403、benchEnabled=false 时 owner 也 403）；u6 验入口可见性 |
| BENCH-01 | 多模式对比 + 六维权重 + 匿名 A/B/C + 推荐 | 功能 | P2 | ✅ 已覆盖 | `app/test/bench_test.js` |  |
| BENCH-02 | 存为副本多版本共存；同比对校验；列表当前比对置顶；改名与恢复自动名 | 功能 | P2 | ✅ 已覆盖 | `app/test/bench_test.js` |  |
| BENCH-03 | 评委匿名 A/B/C + 逐处乱序；映射只存评分记录 | 准确性 | P2 | ✅ 已覆盖 | `app/test/bench_test.js` |  |
| BENCH-04 | 六维权重归一化 / 存为默认 / 报告内实时重算不改归档 | 准确性 | P2 | ✅ 已覆盖 | `app/test/bench_test.js` |  |

## UI 布局（32 条：✅32 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| CTRL-01 | 135 个按钮逐个：点击有可见反馈且不产生未捕获异常 | UI布局 | P0 | ✅ 已覆盖 | `tests/ui/u5-controls.js` | u5 实跑 659 通过：135 个按钮全部点过；其中 24 个「前置未满足时静默」的按钮登记为已知体验问题（F-01/F-02），修好后需从 KNOWN_SILENT 删除。 |
| CTRL-02 | 危险按钮（删除/清空/重置）必须二次确认，取消后无副作用 | UI布局 | P0 | ✅ 已覆盖 | `tests/ui/u5-controls.js` |  |
| UI-01 | 三档视口（1440/1024/768）关键区块可见且不重叠 | UI布局 | P0 | ✅ 已覆盖 | `tests/ui/u1-layout.js` | u1 实跑 61 通过 / 0 失败 / 3 跳过：每视口 3 条（三区块可见且有面积 / 两两交集面积=0 允许 1px / 主内容区无越界）+ 整页不横向溢出（1440=1440、1024=1024、768=768）。3 条 skip 是无任务时 #jobBar 高 0 的条件跳过 |
| UI-18 | 放大态位置锁：说明卡/划词卡放大后永远居中在视口内，不会被内联坐标顶出屏幕（含隐藏重开、缩窗、Esc 回原位） | 修复 | P0 | ✅ 已覆盖 | `tests/ui/u12-card-expand.js` | 线上事故：放大态用 left:50%+translate(-50%,-50%) 居中时，任何一条路径写入内联 left/top 都会让卡片先移到该坐标再被 translate 拉走半个身位 → 整卡跑到视口左上角外，标题栏（含 ✕ / 收回）不可见，且放大态按设计禁止拖动 → 用户拖不回来也关不掉。修法三条腿：① styles.css 用 inset:0+margin:auto 居中并 !important 锁死位置（不再依赖位移变换）；② 隐藏统一走 hideCard()，隐藏前先收回放大态（划词小按钮压卡片 / 钉住取消后鼠标移开 / 点 ✕ / 仅生成此文件 / 清除记录 / 评论此改动 等 8 处调用点）；③ showCard 与 reanchorCard 在放大态下绝不写内联 left/top。EXP-46/47/48 从结果验：强写脏内联仍居中（120,36 1200×828）、隐藏再叫回 inline 为空、✕ 关闭不残留 expanded。 |
| UI-19 | 常态说明卡（420px 浮层）长正文可滚动，不被 overflow:hidden 裁断 | 修复 | P0 | ✅ 已覆盖 | `tests/ui/u12-card-expand.js` | 线上事故：v2.15.24 为放大态加了 .card-split 骨架，但常态把它写成 display:block —— .card-main 高度变成内容高度，.card-body 的 flex:1 1 auto + overflow:auto 全部失效，且 #card 是 overflow:hidden：长说明既没有滚动条又被一裁到底，用户看到「无法滚动」。修法：常态 .card-split 保持 flex column（min-height:0/min-width:0），放大态显式 flex-direction:row，保证 card→split→main→body 的 flex 高度链完整。u12 EXP-49：塞 30 段正文后 scrollHeight>clientHeight 且滚轮能改 scrollTop，卡片自身溢出为 0。 |
| CARD-01 | 说明卡：审稿意见很长时不得把说明挤掉，两块各自可滚 | 修复 | P1 | ✅ 已覆盖 | `tests/checks/c24-card-layout.js` | 2026-11-26 用户报「审稿之后说明看不到了、也不能滑动」。根因：审稿块没有 flex 限高，作为 .card-main 的 flex item 时 min-height:auto 不肯收缩，把 #cardBody 压到 48px 以下；#card 又是 overflow:hidden，说明滚不动（高度不够）、审稿也滚不动（visible）→ 整卡卡死。c24 把真实 styles.css 套在还原的 DOM 上，用无头浏览器量高度，并含「放大态不得出现嵌套滚动」的反向断言 |
| CTRL-03 | 27 个遮罩/弹窗：可通过入口打开、三种方式关闭、关闭后主区恢复可点 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u5-controls.js` | u5 每条遮罩三类断言：① 能通过真实入口打开且可见有面积；② 背景不可点 = 视口中心被 elementFromPoint().closest(".mask") 判定的**这一层或打开它之前的父弹窗**拦下，且在它自己矩形内取点命中非零（父子流程允许、别的遮罩插进来算失败）；③ 三种关闭（右上 × / Esc / 点遮罩空洞）都能关，关掉后主区中心不再落在任何 .mask 内。非模态抽屉（jrDrawer）单列：判「不覆盖文件树/差异区」而不是「有遮罩拦住」。登录/站点目录两个设计上不许关的如实跳过。原 Q-03 的两处误报根因（drawer 非模态、treeMask 中心命中父弹窗行）已修，豁免正则已删 |
| CTRL-04 | 79 个输入框/下拉：有提示或 label、密码不明文、越界值有提示 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u5-controls.js` |  |
| CTRL-05 | 空状态不塌：未加载差异/无说明/旅程空/报告空/知识库空 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u5-controls.js` |  |
| CTRL-06 | 页脚贴可视区底部（1440/768，长 diff 滚到底仍贴底） | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u5-controls.js` |  |
| CTRL-08 | 长列表（100+ 条）在弹窗内滚动，不撑破弹窗且按钮可点 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u5-controls.js`<br>`tests/ui/u9-view-gaps.js` | u5 按 c4 的 writeStore 办法在当前评审 key 上重写 120 条发现（不是「注入 120 条产物」这种无效手法），再打开发现清单：断言列表行数 = 120、弹窗不越出视口（CSS max-height 生效，实测 modal 上下边在视口内）、内部有可滚容器且 scrollHeight-clientHeight>0、滚到底后弹窗骨架上的按钮仍在视口内可点。原 Q-02 的「rows=0 注入未生效」已修，豁免正则已删 |
| CTRL-09 | 窄屏（≤768）抽屉为底部浮层 + 遮罩；宽屏无遮罩 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u5-controls.js`<br>`tests/ui/u11-layering-combos.js` | u5 在 1440/768/720/390 四档实测抽屉形态：任何宽度都无遮罩层、不覆盖文件树与差异区；>900 是右侧 440px 粘性非模态栏（右缘贴视口右缘），≤900（含 768）是 position:static 的整宽区块、跟在 diff 下方随页面滚，只要求首屏露出一截；每档都断言有面积的按钮全部命中自身（390 因滚动裁剪改用「几何中心在抽屉矩形内 + 收起按钮真实点击生效」两条）。断点原为 720（768 落在断点外 → diff 只剩 40px、抽屉越界 12px），v2.15.23 已抬到 900，文档 04/13 同步 |
| CTRL-10 | 目录选择器「↑ 上级」在磁盘最上层给提示（不是点了没反应的死控件） | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u5-controls.js` | v2.22.0 u5 A2 棘轮抓到 |
| UI-02 | 长路径/长标题不撑破布局（省略号，不横向溢出） | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u1-layout.js` | u1 每视口 3 条（.fname、.ft-path、抽屉 .jr-ttl 不撑破）+ 1 条「文件树横向溢出只来自深目录缩进」；三档全过 |
| UI-03 | 任务进度框与工具条不遮挡（折叠态高度受控） | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u2-accuracy.js` | u1 里 3 条是 skip（无任务时 #jobBar 高 0）；u2 用真实运行中的生成任务验了 4 条：进度框 vs 评审栏交集 0、vs diff 区交集 0、整页 scrollWidth 不溢出、进度日志里的长路径行不撑破 |
| UI-05 | 抽屉/弹窗层级正确（说明卡、旅程抽屉、设置三者的遮挡关系） | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u11-layering-combos.js`<br>`tests/ui/u1-layout.js` | u11 四个层级场景（卡×抽屉、遮罩×卡、遮罩×抽屉、三者同时）：交叠中心 elementFromPoint().closest(".mask,#card,#jrDrawer") 命中预期层（依据 styles.css 的 .mask z-index:2000 > .card z-index:1000 > .jr-rail sticky），捕获阶段 trace 证明点击真的落进上层（不存在「两层都可见却点哪儿都没反应」的死层），点上层不改下层状态，关闭顺序只关一层且下层仍可交互。另把「说明卡与抽屉互斥」（打开卡时抽屉收起、关卡后自动恢复）钉成两条断言 |
| UI-06 | 页脚固定贴可视区底部：diff 再长也不把页脚顶出屏幕 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | FAQ 明确承诺，零几何断言。建议 u1-layout 在 1440/768 两档断言 footer.bottom ≈ viewport.height |
| UI-08 | 窄屏（≤768）代码/旅程抽屉变底部浮层 + 遮罩；宽屏为非模态无遮罩 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | u1 在 768 只验证「抽屉不覆盖文件树/diff、仍可点」（侧栏形态），未验证 docs 承诺的「窄屏变底部浮层 + 遮罩」。需按 CSS 断点断言遮罩存在与浮层位置 |
| UI-09 | 空状态不塌：未加载差异 / 无说明 / 旅程空 / 报告空 / 知识库空 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u9-view-gaps.js`<br>`tests/ui/u5-controls.js` | u9 逐处断言五类空态（未加载差异/无说明/旅程空/报告空/知识库空）都满足「有文案（非空且不是加载中）+ 有下一步按钮 + 容器 rect>0 不塌」 |
| UI-10 | 长列表（发现清单/评论/用户/报告）在弹窗内滚动，不撑破弹窗 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 100+ 条发现/评论的弹窗高度无压测 |
| UI-11 | 主区内部滚动、工具条 sticky，长 diff 能滚到底且工具条始终可点 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 滚动容器与 sticky 无断言；与 UI-02/UI-03 同属几何护栏 |
| UI-13 | 浮层不越出视口：toast / 成本确认窗 / 窄屏抽屉在小视口内可见可关 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 768 高以下 toast 与弹窗底部按钮可点性无断言 |
| UI-15 | 页头响应式：三档下 header 不撑宽页面；≤980 换行 / >980 单行 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u1-layout.js` | u1 每视口 2 条：header 右边界 <= innerWidth、窄屏 flex-wrap=wrap / 宽屏 nowrap（不只钉结果，也钉手段） |
| UI-16 | 发现详情面板（全屏）：七区块证据链 + HTML 代码（行号/命中高亮）+ 打开原文/复制路径 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u8-finding-detail.js` | u8 20 条：面板尺寸 ≥900、七区块齐全、行号与 cd-hit、打开原文从第 1 行起、未复核态明确标注 |
| UI-17 | 说明卡放大：左栏材料（代码 / AI 说明 / 检查发现）+ 右栏对话；隐藏原文、字号、分栏拖拽、选中即引用 | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u12-card-expand.js`<br>`tests/ui/u5-controls.js` | u12（41 条）：放大态尺寸与居中、双栏比例、左栏三段齐全（代码带行号与命中高亮且自动定位改动行、说明搬进左栏、检查发现带严重度与依据）、右栏只剩对话且追问区不再是 200px 上限、放大态操作按钮齐全可点（有预生成说明时 btnExplain 按设计隐藏）、打开原文换成第 1 行起、放大态不可拖、Esc 先收回并回原位再关闭、768 上下堆叠、划词卡同款。v2.15.24 追加：隐藏原文后对话占满整宽 + 偏好落 localStorage + 拖拽条消失；字号 12/14/16/18 循环并记忆；选中即引用（代码 / AI 说明 / 检查发现三种来源，请求体里确实拼进 question，发送后引用清空、记录留小标记）；分栏拖拽改宽、双击复位、宽度记忆、窄屏隐藏。u5 由全控件巡检保证 ⤢ / 隐藏原文 / Aa 三个新控件点击有反馈；v2.15.25（线上事故回归）：放大态位置由 CSS 独占（inset:0+margin:auto+!important），即使被写入脏内联 left/top 也仍居中且标题栏可见（EXP-46）；「被隐藏再叫回」不留内联坐标（EXP-47）；点 ✕ 关闭不残留 expanded、再打开是常态浮层（EXP-48） |
| UI-20 | 任务记录弹窗默认接近大屏，支持拖拽右下角缩放、记住尺寸、双击/键盘复位与窄屏适配 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u24-hist-resize.js`<br>`tests/acceptance/task-history-resize.md` | 用户反馈任务记录弹窗 560px 太挤。改法：仅对 #histMask 的 .hist-modal 生效 —— 默认宽度 min(1440px, 100vw-96px)、高度 min(900px, 100vh-96px)，上限贴视口 8px；弹窗改纵向 flex，列表 flex:1/min-height:0 独立滚动，标题与底部按钮固定；增加右下角 #histResize 手柄（pointer 拖拽，居中弹窗按 2×位移换算宽高保证跟手；限制最小 720×420、最大视口内；localStorage 记忆；双击或 Home 复位；方向键 ±24、Shift ±96）；≤900px 时贴视口 16px、隐藏手柄。行高与内边距加宽，主行字号提一档。u24 按 acceptance 写 13 条：默认 1344×804、列表 622px 可滚、拖拽放大/上限/居中、重开保留、双击复位、键盘调整、768×900 贴视口。 |
| VER-03 | 说明卡的版本交互：编辑态/历史只读态/恢复的浏览器级验收（含「保存后正文不更新」字段对齐回归） | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u13-versions.js` | u13 7 条：老产物打开即 v1 且头部出现下拉+✎；点 ✎ 正文变 textarea 并出现保存/取消；保存后版本 +1、来源「人工」、正文立刻更新（本轮实测踩到服务端返回 cur、前端读 bodyV 导致「保存成功但正文还是旧的」，已对齐字段）；切历史 → 黄条出现、正文回旧、✎ 禁用；恢复 → 再 +1 且来源「恢复」；全程无前端异常。 |
| CTRL-07 | 主题切换生效并写入 localStorage，刷新保持 | UI布局 | P2 | ✅ 已覆盖 | `tests/ui/u5-controls.js` |  |
| UI-04 | 暗色模式：文字与背景对比度达标（关键面板） | UI布局 | P2 | ✅ 已覆盖 | `tests/ui/u1-layout.js` | u1 自算相对亮度 7 项：文件名 12.75 / diff 路径 14.22 / 评审栏 6.57 / 代码正文 12.75 / 行号 6.21(≥3.0) / 目录名 4.49(按 4.4) / hunk 头 4.45(按 4.4)。后两处为 AA 临界值，team-lead 已批准「4.4 阈值 + 断言名写明实测值」的口径 |
| UI-07 | 配置区 / 评审栏 / 文件树 收起展开后高度受控且选择被记住 | UI布局 | P2 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 折叠记忆与折叠后主区高度无断言 |
| UI-12 | 明暗主题切换生效并写入 localStorage(crv_theme)，刷新保持 | UI布局 | P2 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 主题切换零用例（与 UI-04 对比度分开：这里测生效与持久化） |
| UI-14 | 顶栏「文档」新窗口不丢当前比对现场；页脚微信号点击复制并提示 | UI布局 | P2 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | target=_blank 与复制回退（http 无剪贴板权限）无断言 |

## 准确性（19 条：✅19 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| ACCU-01 | 文件树计数 = diff 实际 hunk 数（含过滤后口径） | 准确性 | P0 | ✅ 已覆盖 | `app/test/ui_skipdir.js`<br>`tests/ui/u2-accuracy.js` | u2 断言每个文件 N/M 的分子=已有说明数、分母=实际 hunk 数，且分母之和 == /api/diff.totalHunks |
| ACCU-02 | 覆盖率 N/M 与产物条数一致；补齐计数不虚报 | 准确性 | P0 | ✅ 已覆盖 | `app/test/ui_journey.js`<br>`tests/ui/u2-accuracy.js` | u2 对「已覆盖 N/M 处」与 store.hunks、diff 文件标题三处对账 |
| ACCU-03 | 行号/锚点跳转准确（点节点跳到对应行） | 准确性 | P0 | ✅ 已覆盖 | `tests/ui/u10-journey-gaps.js`<br>`tests/ui/u2-accuracy.js` | u10 把行号级准确性钉死：9 个节点逐个点，.hunk-flash 的 data-hunk-id == order[k-1]（9/9）；hunk 头「第 N 行附近」的 N == 该 hunk 顶部行的真实新文件行号；hunk 内每一行 td.lnum 逐行等于文件里的真实行号（add/ctx 对目标文件、del 对基线文件），并与 header 的 +ns,nc 交叉一致；锚点行内容 == 造数时插入的 marker、行号 == 独立算出的期望值 |
| ACCU-05 | 旅程顺序 = diff 顺序不重排（顺序只影响走读，不影响 diff） | 准确性 | P0 | ✅ 已覆盖 | `app/test/ui_journey_degrade.js`<br>`tests/ui/u2-accuracy.js` | u2 断言点两次旅程节点前后，diff 文件块顺序不变且 == /api/diff 返回的文件顺序 |
| ACCU-06 | 评论/发现/说明挂在正确文件与 hunk（路径解析正确） | 准确性 | P0 | ✅ 已覆盖 | `app/test/diffparse_test.js`<br>`tests/ui/u2-accuracy.js` | 契约只到 hunkId（contract.js 的 validateFinding/validateComment 无行内偏移字段）→ 验收上限为「挂对 hunk」；u2 已验：清单行文件归属 + 点「跳到代码」后 .hunk-flash 的 data-hunk-id == 该发现 hunkId。行内锚点：契约无此字段，不适用 |
| ACCU-07 | 严重度计数一致：riskBadges = 发现清单 = 报告/归档列表 | 准确性 | P0 | ✅ 已覆盖 | `tests/checks/c2-counts.js`<br>`tests/ui/u2-accuracy.js` | 产物/刷新回显/处置 summary/归档报告四处计数一致；u2 另验 /api/diff.findings.bySeverity == 发现清单各 severity 行数 == 面板 chip，风险徽章各级 == draft 计数，「已处置 N」== total-open |
| ACCU-13 | 去重不重复：同 hunk 同标题合并 / 重复同步不累积 / 重试不追加旧发现 | 准确性 | P0 | ✅ 已覆盖 | `app/test/kbsource_test.js`<br>`app/test/run_tests.js` |  |
| ACCU-14 | 覆盖数三处一致：文件树 1/4、顶部「已覆盖 N 处」、抽屉覆盖 chip | 准确性 | P0 | ✅ 已覆盖 | `app/test/ui_live_progress.js`<br>`tests/ui/u2-accuracy.js` | u2 对账：文件树分母之和 == totalHunks、评审栏 N/M == store.hunks、diff 标题 N/M 同口径、生成完成后全点亮一致 |
| ACCU-17 | 检查提示词声明「改动是入口、取证到全仓库」（过滤只影响少生成说明，不影响能看什么） | 准确性 | P0 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | c9 从假模型实际收到的请求里断言：含「改动只是入口/不是检查范围」+「全仓库/任意文件」；防止后人删掉这条约束 |
| ACCU-18 | 负面结论（缺列/不一致/未注册）必须先做反例搜索，找到反例就撤销 | 准确性 | P0 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | v2.15.21 起写进 detector 提示词；2026-11-20 真误报的直接教训（只差一次 grep） |
| ACCU-04 | 成本估算与实际口径一致（token/价格/×N） | 准确性 | P1 | ✅ 已覆盖 | `app/test/diffparse_test.js`<br>`tests/ui/u2-accuracy.js` | u2 核对全部 4 个文件 / 6 处及缺失 3 个文件 / 4 处，diffparse 覆盖 token、价格及过滤。 |
| ACCU-08 | 评论区 badge = 线程数（含 AI 草稿）；面板统计与顶栏一致 | 准确性 | P1 | ✅ 已覆盖 | `tests/ui/u2-accuracy.js` | 注入 3 条评论 / 2 个线程，顶栏徽章 == comments.threads=2（按线程数，不是按条数 3） |
| ACCU-09 | 旅程「第 N/M 步」「已确认 x/y」与节点数一致，已确认不超总数 | 准确性 | P1 | ✅ 已覆盖 | `app/test/ui_journey.js`<br>`tests/ui/u2-accuracy.js` | 「已确认 x/y」的 y == order.length、x == 后端 progress.confirmed 条数；点 ✓ 后 1/6、再点取消回 0/6，节点 .confirmed 视觉同步 |
| ACCU-10 | 并行模式成本 ×N 的 N = 实际评审器数（主模型 + 副模型 + agent） | 准确性 | P1 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | estimate：单模型不带 ×N；并行（主+1 副）priceNote 含「多模型并行 ×2」 |
| ACCU-12 | 排序稳定：同严重度不乱序 / 报告按归档时间倒序 / 分支按提交时间倒序 | 准确性 | P1 | ✅ 已覆盖 | `tests/ui/u10-journey-gaps.js` | u10：① 发现清单严重度分区单调（阻塞→严重→一般→提示），同严重度保持产物里的原始顺序（M1→M2→M3，不重排不反转），关掉重开渲染顺序一致，点严重度筛选再清除顺序仍一致；② 报告中心隔 1.1s 归档两份，/api/reports 按 createdAt 倒序且界面 .report-item 顺序 == 接口顺序 |
| ACCU-15 | 非 ASCII（中文）路径在 core.quotepath=true 下的八进制转义需还原 | 准确性 | P1 | ✅ 已覆盖 | `tests/matrix/m2-diffpath-fuzz.js` | 原 GAP-1：v2.15.19 修复（diffparse 改按字节累加后 UTF-8 解回），m2 Z2 已翻成正例：path 精确等于 db/数据.py，且该 path 能取回 diff |
| ACCU-16 | 成本弹窗按实际缺失 hunk 统计文件数与改动处数 | 准确性 | P1 | ✅ 已覆盖 | `tests/ui/u2-accuracy.js` | u2 核对同文件的正常部分未进入缺失估算与生成请求。 |
| ACCU-19 | 说明阶段写「影响面」必须去看真实调用方，不许凭 diff 猜 | 准确性 | P1 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | explainer 的 SYSTEM_PROMPT 明确允许读全仓；c9 的 PROMPT-03 一起覆盖 |
| ACCU-11 | 耗时口径：单文件「✓ N/M 处说明（x s）」；历史未记录显示「—」而非 0 | 准确性 | P2 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | 进度行「✓ N/M 处说明（x s）」实测匹配，不是只说「已完成」 |

## 健壮性（11 条：✅11 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| ROB-01 | 同一评审不并行两个任务；排队可取消 | 健壮性 | P0 | ✅ 已覆盖 | `app/test/ui_busy_guard.js` | 成本确认后等待旧说明进入终态，再以新任务号接手剩余改动。对照活动任务、页面进度框及切回评审后的 stale.running。 |
| ROB-02 | 关浏览器任务继续；重启断点续跑 | 健壮性 | P0 | ✅ 已覆盖 | `app/test/job_background_test.js`<br>`tests/checks/c84-switch-resume-cancel.js` | job_background_test：关浏览器任务继续、杀进程重启自动续跑且不重跑已完成文件。c84：新包先以空默认目录启动再 /api/site/init 指到旧目录时，旧目录 running/pending 任务会重新 resume（不再进度失联），停止受理；磁盘上当前进程内存队列不认识的孤儿任务也能停止并回收为 canceled |
| ROB-05 | 并发：两仓库同时生成互不影响；同仓库两分支不丢更新 | 健壮性 | P0 | ✅ 已覆盖 | `app/test/concurrency_test.js` |  |
| ROB-08 | 解析出的 path 必须能在真实仓库回取，否则占位块永远「加载中」（假路径） | 健壮性 | P0 | ✅ 已覆盖 | `tests/matrix/m2-diffpath-fuzz.js`<br>`tests/matrix/m1-shape-matrix.js` | m2 随机 60 组 + 重命名/删除/空格/中文定向（属性 P1/P2）；m1 3.2/3.3 在真实 HTTP 链路上验同形态 |
| ROB-10 | 一个请求失败不会让整个平台退出：静态资源读盘失败后服务继续可用，响应头已发出时不重复写响应 | 健壮性 | P0 | ✅ 已覆盖 | `tests/checks/c65-http-error-guard.js`<br>`tests/acceptance/http-error-guard.md` | 用户原话：「一个请求失败不能让整个平台退出」。事故链路（两路独立只读研究交叉证实，错误文本 execution attempt 不存在或已关闭 由宿主沙箱 brokered-fs 产生、不是本仓库产生）：app/server.js 的 serveStatic 先 res.writeHead(200,…) 再 res.end(fs.readFileSync(file))，头已发读盘才抛错 → 冒到顶层 catch → app/src/http/api.js 的 json() 只有 writeHead+end 无状态判断 → 二次 writeHead 抛 ERR_HTTP_HEADERS_SENT，且异常在 async handler 的 catch 块内部抛出 → 全仓无 uncaughtException/unhandledRejection 监听 → 未处理拒绝 → Node 22 退出进程（最小复现实证 exit 1）。另一路研究反向排除「客户端提前断连」：socket destroy 后再 writeHead 不抛。三层修复，只改两个源码文件：① 抽出顶层无闭包依赖的 safeJson(res,code,obj,headers)，写头前判 headersSent/writableEnded/destroyed/(socket&&socket.destroyed)，命中则 console.error('[api] 响应已发出，跳过重复写响应：status=…') 后 return，正常路径 JSON.stringify→挂 res._runlogRes→writeHead→end 逐字不变（那段 try/catch 补 silent-ok 标注避免 g3 基线漂移）；createApi() 内 const json = safeJson 委托，353 处调用点与 return {…, json, …} 不改，module.exports 增导出 safeJson 供真源码求值；② serveStatic 先算 const buf = fs.readFileSync(file) 再 writeHead(200) 再 res.end(buf)，/api/report 的 md/html 分支同样先把 buildReportMd(store)/buildReportHtml(store,{appTitle}) 求值到变量再发头；③ 顶层 catch 在 e.status 与 500 分支之前先判响应状态，已发出则只 console.error 并 return，http.createServer(async…) 抽成具名 async function handle + 外层 handle(req,res).catch(…)，.catch 内未发出则写 500、已发出只记日志，绝不注册全局异常监听。形态矩阵 S1~S10 逐项：正常成功（静态/API/报告 md/html 内容状态码 Content-Type 逐字不变）、读盘抛错且头未发、读盘抛错且头已发、报告 md 构造失败、报告 html 构造失败、客户端提前断连、重复写响应四形态、带 status 的客户端错误（坏 JSON 400 / 超限 413）、并发下单个请求失败其余存活、async handler 在 catch 之外抛异常（畸形 URL）。c65 用例逐条：A1/A1b 正常 JSON 响应与附加头原样、A2a~A2d headersSent 四判据、A3/A4/A5 writableEnded/destroyed/socket.destroyed、A6 无全局监听且 .catch 收敛、A7 catch 内与收敛内写 500 前先判状态；B1 serveStatic 源码顺序（去注释后按函数区间求值，不用 ±N 字窗口粗判）、B5 报告 md/html 分支源码执行顺序（去注释后按分支区间位置求值）、B2/B3 报告 md/html 构造抛错时 200 头未发（createApi+handleApi 真源码求值，毒化 store 让 buildReportMd/Html 抛错）、B4 正常报告 md/html 200 且正文完整；C1 读盘失败后下一个请求仍 200（平台没退出，集成级真实实例、chmod 000 造存在但读会失败的文件，环境不支持则 skipCase 不硬绿）、C2 失败请求本身收到明确 500、C3/C3b 日志无 ERR_HTTP_HEADERS_SENT/Cannot write headers after they are sent 且不落到放弃兜底、C4 并发 8 请求其一失败其余全 200、C5a/C5b 400/413 后平台存活、C6 提前断连后仍 200、C7 畸形 URL catch 之外抛异常平台仍存活；D1~D3 /api/version、/、/index.html、/styles.css、/app.js 状态码与 Content-Type 回归、D4 管理端与本地 agent 独立 json 未被卷入。反向验证（提交之后单独做，恢复只 cp /tmp/bak，绝对禁止 git checkout --，以下为实测结果）：删掉 safeJson 四状态守卫 → A2a/A2c/A2d/A3/A4/A5 共 6 红（A2b 仍绿：旧实现在 writeHead 抛 ERR_HTTP_HEADERS_SENT 时走不到 end，不是漏判；用例在假 res 上记「尝试次数」而非只记成功调用，保证守卫被删时 A2a 也有牙）；serveStatic 改回先发头再读盘 → B1/C2/C3b 共 3 红（C1 仍绿，见防护分层）；报告 md/html 分支改回先发头 → B5/B2/B3 共 3 红；四层防护一起撤（safeJson 无守卫 + serveStatic 先发头 + 顶层 catch 不判状态 + async 回调无收敛，完整复现事故）→ A2*/A6/A7/B1/C1/C2/C3/C4/C5a/C5b/C6/C7 共 18 红，日志重现 ERR_HTTP_HEADERS_SENT 堆栈且进程退出，C1 确实拿不到 200；恢复后 git diff --quiet HEAD -- <file> 与 shasum 逐字节一致并再跑一次全绿（30 通过 0 失败）。三层防护彼此独立，只撤任一层平台仍不退出（C1 保持绿），只是该层负责的响应完整性/日志痕迹断言变红。明确不覆盖：不修宿主沙箱 brokered-fs、不改 manager/manager.js 与 local-agent/server.js 的独立 json()、不改变任何正常响应内容与状态码、不引入全局 uncaughtException/unhandledRejection 监听、不新增 clientError 兜底、不改 readBody 的 400/413 口径与 MIME/Cache-Control 取值、不碰 dist/ 已发出的 2.34.2 包、不重写历史产物、不做读盘失败自动重试或缓存兜底。 |
| ROB-11 | 报告导出与异常兜底的响应生命周期：构造失败先求值后发头、异步请求处理拒绝被收敛且失败有日志痕迹 | 健壮性 | P0 | ✅ 已覆盖 | `tests/checks/c65-http-error-guard.js`<br>`tests/acceptance/http-error-guard.md` | 与 ROB-10 同一事故的第二条战线，覆盖「响应头已发出之后再求值」这类同结构风险与「catch 之外再抛异常」的进程级后果。事故复盘：app/src/http/api.js 的 /api/report?format=md 分支原为 res.writeHead(200,…) 后 return res.end(buildReportMd(store))，html 分支同理为 buildReportHtml(store,{appTitle})；这两处与 serveStatic 是同一结构——头先发、表达式后求值，构造报告抛错时头已发出，兜底再写会二次写头。其余 writeHead 站点都是先算好再发头，安全，本轮一律不动。修复：md/html 分支先把报告正文求值到局部变量再 writeHead 再 res.end(变量)，正常路径的 Content-Type（text/markdown; charset=utf-8 与 text/html; charset=utf-8）、Content-Disposition 下载文件名 REVIEW_REPORT_<repoBase>.md/html 与正文逐字不变。进程级兜底：http.createServer(async (req,res)=>{…}) 的 async 回调在 catch 块内再次抛异常会变成 unhandledRejection，Node 22 默认退出；改用具名 async function handle(req,res) + http.createServer((req,res)=>{ handle(req,res).catch(e=>{…}) })，.catch 内若响应尚未发出则尝试写 500、已发出只记日志，两个分支都必须 console.error（禁止静默），作用域最小只收敛本请求；顶层 catch 在 e.status（坏 JSON 400 / 超限 413）与兜底 500 之前先判 res.headersSent/writableEnded/destroyed/(socket&&socket.destroyed)，命中只记日志并 return，不二次写响应、不抛。明确禁止新增全局 process.on('unhandledRejection'/'uncaughtException') 与 clientError 兜底——会掩盖缺陷且与项目「禁止静默失败」守卫冲突。形态矩阵 S1（正常静态/API/报告 md/html）、S3（头已发后业务抛错）、S4（报告 md 构造失败）、S5（报告 html 构造失败）、S7（重复写响应四形态）、S8（400/413 带 status 的客户端错误）、S9（并发下单个失败其余存活）、S10（async handler catch 之外抛异常）逐项覆盖。c65 用例：B2/B3（毒化 store 的 meta getter 抛错，真 createApi().handleApi 求值证明构造失败时 writeHead 0 次、headersSent=false、错误可上抛给顶层兜底）、B5（去注释后按 /api/report 分支区间位置求值，md/html 都是先构造正文再发 200 头）、B4（良性 store 下 md 正文以 # 评审报告 开头、html 正文 >100 字、两者都是 200 且 Content-Type 正确）、A6/A7（无全局监听、catch 与 .catch 内写 500 前先判状态）、C5a/C5b（400/413 明确提示后平台存活，413 的既有 req.destroy 断连行为不变，用例用 eventuallyAlive 吸收瞬时连接重置）、C7（畸形 URL //[bad 让 new URL 在 try 之外抛错，平台仍返回 500 且后续 /api/version 仍 200）、C3/C3b（日志无二次写头错误且不落到放弃兜底）、C4 并发、C6 提前断连。反向验证：报告 md/html 分支改回「先 writeHead 再构造」→ B5/B2/B3 实测 3 红；进程级收敛一并去掉（去掉 .catch 收敛改回 async 回调 + 去掉顶层 catch 状态判断），与 serveStatic/safeJson 旧行为叠加成完整事故形态 → A6/A7/C7 与 C1/C3 实测全部变红（共 18 红），日志重现 ERR_HTTP_HEADERS_SENT 堆栈且进程退出；恢复只用 cp /tmp/bak 并以 git diff --quiet HEAD -- <file> 与 shasum 校验逐字节一致，再跑 c65 全绿。明确不覆盖：不修宿主沙箱 brokered-fs、不改 manager/local-agent 的独立 json()、不改 presetExpansion、不改任何正常响应内容与状态码、不引入全局异常监听、不新增 clientError 兜底、不改 readBody 400/413 口径、不碰 dist/ 2.34.2 包。 |
| ROB-03 | 请求超时原地重试；模型端点返回 HTML 有明确报错 | 健壮性 | P1 | ✅ 已覆盖 | `app/test/timeout_test.js`<br>`app/test/api_timeout_test.js` |  |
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

## 组合覆盖（3 条：✅3 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| PAIR-01 | 任意两因素（知识库×过滤×评审模式×旅程×角色）的每种搭配至少出现一次 | 健壮性 | P0 | ✅ 已覆盖 | `tests/matrix/m3-pairwise.js` | m3 pairwise 9 组 / 全排列 96 组，后端组合全绿；UI 组合 16 组显式跳过（单项已由 u1/u5 覆盖）。 |
| PAIR-02 | 旅程 × 过滤 × 知识库交叉：节点集合 == 过滤后改动集合 | 准确性 | P0 | ✅ 已覆盖 | `tests/matrix/m3-pairwise.js` |  |
| PAIR-03 | UI 状态组合（主题×视口×抽屉×说明卡）无遮挡、无横向溢出 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u11-layering-combos.js`<br>`tests/matrix/m3-pairwise.js` | u11 跑 16 组（浅/深 × 1440/768 × 抽屉收/展 × 卡关/开）：① 无横向溢出（scrollWidth ≤ innerWidth+1）；② 关键区块不重叠且页脚贴底（≤900 按纵向判「文件树底 ≤ diff 顶」，>900 按横排判「文件树右缘 ≤ diff 左缘」）；③ 抽屉/说明卡不压住文件树（窄屏判「抽屉顶 ≥ 文件树底 + 不越出视口右缘」）；④ 主题生效且 5 个取样点对比度 ≥3:1（实测浅 6.49 / 深 6.57），无白字白底。另加两条产品缺陷回归断言：抽屉展开后 diff ≥300px 且抽屉不越界、缩窗后已打开的说明卡仍在视口内 |

## 本地 agent 桥接（5 条：✅5 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| AG-01 | 桥接脚本路径解析顺序（设置 > 环境变量 > config.yaml > 自动探测），找不到时报错可自解释并自动拉起成功 | 修复 | P0 | ✅ 已覆盖 | `app/test/agent_bridge_test.js` | 线上问题：桥接脚本放在另一个项目目录时，原探测只认 config.yaml + 两个写死相对路径 → 必然落空 → 每次解读静默退回模型直连，界面只闪一条「没找到本地 agent 桥接脚本」。修法：新增设置项「桥接脚本路径」（settings.agentScript）+ 环境变量 GDE_BRIDGE_SCRIPT，候选列表按「设置 → 环境变量 → config.yaml → 包内 local-agent → 同级 gitlab-diff-explainer → cwd」解析，且每次调用重新读设置（改完立即生效）；找不到时错误文案给出「去哪填」+「已尝试哪些路径」，/api/agent/status 额外回传 script 便于排障。agent_bridge_test 7 条：设置生效并自动拉起（autoStarted=true、/status 读到 agents）、已在跑不重复 spawn、设置路径失效回退 config、全找不到时报错含设置指引与已尝试路径、环境变量可用、（v2.15.46 桥接并入仓库后新增）默认自动探测命中仓库自带 local-agent/server.js、GDE_BRIDGE_AUTODETECT=0 时显式路径照常生效且候选不再含猜测项。用例端口改为运行时取空闲端口（固定端口会被上一轮泄漏的桥接进程占住，让「应该失败」的用例假装成功）。 |
| AG-03 | 接入 dsh（DeepSeek Harness）：headless --json 事件流解析、只读权限、exit 0 的失败必须判失败 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c27-dsh.js`<br>`app/test/bridge_compat.js` | dsh = DeepSeek 官方开源 agent harness。桥接按 `dsh --profile headless --json --permission-mode read-only --approval-policy never <prompt>` 调用；会话复用走 --session-id。解析 NDJSON 七类事件（session/status/thinking/text/tool_call/tool_result/final），dsh 分支必须排在「{text} 当正文」的兜底之前，否则 thinking 会被当答案吐出去；opencode 的 {type:'text',part:{text}} 不能被同一条分支吞掉（要求顶层 o.text 是字符串）。两个坑：①失败也 exit 0，错因只在 reason.kind=error —— 靠 ctx.fail 判死，否则 chars:0 假成功；②final.text 就是最后一条 assistant 文本、已随 text 事件流过 —— 只在没流式过时兜底，避免正文重复。权限压到 read-only + never（非交互下 approval=ask 会卡住等人批）。模型不能由平台指定（headless 无 --model），cli 降级 4 级（完整 → 去权限 → 去 --json → headless 位置参数）。用例 4 条：正常解析（思考不进正文、正文只出现一次）、老版本不认权限参数降 1 级、只发 final 时靠 final.text 兜底、缺凭证（exit 0 + reason.error）必须报错。 v2.15.47 补充：dsh 的模型可指定 —— headless 没有 --model，桥接写一个 patch 文件覆盖 agent-default-model 再经 --patch 传入（实测生效：填错模型名会报 supported API model names）。两个坑：①--patch 是 launcher 参数，必须排在 --json 之前，否则被当成 headless 的未知选项（实测 unknown option '--patch'），模型静默回退；②YAML 标量一律加双引号，否则 [1m] 这类标记会被当流式序列。c27 加 3 条断言（--patch 出现 / 顺序 / patch 内容），假 dsh 夹具也要认识 --patch —— 夹具不认识新参数会让桥接一路降级到第 4 级，看着「成功」其实参数全丢了。 |
| AG-04 | 按选中的 agent 渲染环境变量字段（claude 要 ANTHROPIC_*、dsh 只认 DEEPSEEK_API_KEY），规格单一真源 | 功能 | P0 | ✅ 已覆盖 | `tests/ui/u15-agent-env-fields.js`<br>`tests/checks/c28-agent-env-specs.js` | 问题：不同 CLI 认的凭证完全不同，而界面只有一个把 ANTHROPIC_* 写死在占位符里的空文本框 —— 选 dsh 的人照着填必然 MISSING_CREDENTIAL，「填了却没用」最难自查。做法：规格放 app/public/agent-env-specs.json（唯一真源，界面 fetch 它渲染、桥接读它并在 /status 的 envSpecs 透出，不写第二份）；按 agent 渲染字段（必填标 *、Key 用密码框、placeholder 给真实示例、dsh 的模型名提示原生名而非 [1m]）；三个位模型留空可「按主模型补齐」；切换 agent 时把上一个 agent 用不到但仍留在文本框里的变量提示出来但不删。关键设计：textarea 仍是唯一真源，字段只是它的结构化编辑器，改字段即时写回对应 KEY=VALUE 行 —— 不引入第二套状态，保存/回显/校验全走原逻辑。u15 15 条（dsh 只出 DEEPSEEK_* / claude 出全套 / 即时写回 / 不删已填 / 补齐 / 副 Agent 同套），c28 16 条（规格结构、followKey 合法、字段名不被 sanitizeEnv 拒、/status 与文件一致、前端无硬编码）。 |
| CTX-02 | agent 模式：追问/划词必须回仓库核对（不得只看选中片段），并要求回答给「依据：文件:行」 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c17-agent-context.js` | 用户拍板：agent 必须读整仓库确认，核心是追问质量。实现：/api/sel-explain、/api/sel-ask、/api/ask 的 agentPayload.question 统一追加 AGENT_READ_DIRECTIVE ——「不要只依据我贴的片段；先 Read/Grep/git log 核对定义、调用方、下层实现与失败传导；回答末尾给依据：文件:行；读不到就说未能确认」。c17 用假桥接抓 /explain 的 payload 断言指令确实下发（含选中文本与用户问题）。 |
| AG-02 | 桥接已随包分发后「自动探测」可显式关闭（GDE_BRIDGE_AUTODETECT=0），找不到脚本时仍自解释并列出未尝试位置 | 修复 | P1 | ✅ 已覆盖 | `app/test/agent_bridge_test.js` | local-agent/ 并入仓库后，四个相对位置候选通常必然存在 → 用户显式填的路径不生效很难察觉（猜到的脚本总能顶上）。加 GDE_BRIDGE_AUTODETECT=0/false/off/no：只认设置/环境变量/config，不再猜；报错文案把「未尝试的位置」一并列出，避免「我明明有 local-agent/ 啊」的困惑。用例第 4 条据此隔离自动探测，另加第 6 条（默认能命中仓库自带 local-agent/server.js）、第 7 条（关探测不影响显式路径）；端口由固定 1887x 改为运行时取空闲端口，避免上一轮泄漏的桥接进程占住端口让「应该失败」的用例假成功。 |

## AI 说明 / AI 检查（1 条：✅1 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| TOOL-01 | 模型与 Agent 集中配置：每条带稳定 id、保存禁止重复、每次调用可勾选工具、按项目保存默认、说明侧多生成器择优 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c16-tools.js` | 指纹含密钥摘要（同 provider/模型/密钥才算重复，换 key 即另一条）；保存时同 kind 内指纹唯一、副模型不得与主模型同指纹、副 agent 不得与主 agent 同指纹，冲突 400 {error:'工具重复：A 与 B …', field:'reviewModels'\|'reviewAgents'}。GET /api/settings 回传 id 并脱敏（副 agent 的 token 整段掩成 ***、env 只回显键名）。请求 tools:{explain:[1~3],check:[1~6]} 的元素是工具 id，不存在/停用 → 400「工具不可用：<id>」；不传/空数组完全沿用旧默认（生成按 viaAgent、检查按 mode）。检查侧「勾选就是勾选」——只勾 agent 时模型 0 次调用；估算与执行同口径。说明侧 explain ≥2 时逐处各写一份，用事实核查（verify.js 的 support−counter）择优，meta 记 explainGenerators/explainChosen/explainScores（前 40 处明细，其余计数）；单侧失败与全部失败都如实降级，不让 job 失败。按项目默认落 <dataDir>/projects/<repoHash>.json（repoHash 服务端重算 + [0-9a-f]{12} 校验 + 原子写），未保存返回 {tools:null} 而非 404；GET viewer / POST developer。 |

## 平台管理服务（4 条：✅4 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| MGR-01 | 管理服务的 TDD 两道路径闸门、补丁抽取与开发任务进度采集（--selftest 17 项纳入发版编排） | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c20-manager.js` | manager 不 require 站点模块，长期只有人工跑 --selftest，c20 把它纳入 run-all：跑 --selftest 断言 17 项全绿（并检查自检里「用例补丁动 app/ → 拒绝」「实现补丁动 tests/ → 拒绝」两条样本仍在，防止改成永远放行也能自检通过）+ 静态契约。v2.15.33 进度：dev.prog{startedAt,steps,chars,lastAt,lines,label,done,ms} 由 askBridge 的 step/delta/meta 事件累积（progReduce 纯函数，delta 每跨 400 字才记一行、日志上限 80 行），/api/state 暴露，ui.html renderProg 渲染（进行中/已完成徽标、已走 N 步、收到 N 字、最近动静；>30 秒无动静提示可能卡住）。失败时 catch 里 progDone + 记一行，避免面板永远「进行中」；新建/丢弃工作区重置进度。 |
| MGR-02 | 管理平台鉴权：只认站点所有者、默认拒绝、会话签名/过期/登出、非回环监听需显式开关；manager 随发布包分发 | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c21-manager-auth.js` | v2.15.34 前管理服务完全没有鉴权，边界只有「监听 127.0.0.1」。现口径：读 <dataDir>/users.json，用站点同一套 scrypt 本地校验（不依赖站点进程，站点挂了也能进），只认 role=owner 且未停用；developer/admin 口令正确也 401 且不区分「账号不存在/不是所有者」。会话为 HMAC-SHA256 签名 cookie argus_mgr（HttpOnly+SameSite=Strict，12h，密钥 manager/session.key 0600），登出用内存吊销表。除 /login 与 /api/mgr/{status,login,boot} 外所有路径默认要求会话。无所有者时登录返回 409 NEED_SETUP，仅开放「拉起站点」一个动作（10 秒节流）。非回环监听且未设 allowRemote → 退出码 2。打包：manager 四件随包，附 start-manager.sh/.bat，包里无 .git 时开发页显式禁用（env.git=false）。c21 真起实例覆盖 23 条 HTTP 断言（含首次启动落盘 config.json）；--selftest 30 项含会话/口令/限流/回环判定。 |
| MGR-03 | 监听地址：站点与管理页各自开放到局域网（CRV_HOST=0.0.0.0 / managerHost + allowRemote） | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c22-lan-exposure.js` | 两个独立开关：站点侧 manager 启动时把 appHost 作为 CRV_HOST 传给子进程（server.js 读 CRV_HOST，默认 127.0.0.1）；管理页侧 managerHost + allowRemote。c22 用 lsof 判断「真的绑到哪张网卡」——站点默认只见 127.0.0.1:port，CRV_HOST=0.0.0.0 时见 *:port；管理页 allowRemote=true 启动后同样 *:port，且回环仍可访问。保存链路：非法地址 400（不再静默改成 127.0.0.1）、填 0.0.0.0 不勾 allowRemote 400、非法端口 400 且不动内存配置（先校验副本再提交）、勾选后 200 + needRestart + 落盘、取消勾选自动回落 127.0.0.1。展示地址 0.0.0.0 换成具体网卡 IP（内网优先、最多 3 个），因为浏览器打不开 http://0.0.0.0。UI：启动页新增「管理服务监听」卡片（IP/端口/允许局域网访问/保存）与「当前实际监听 + 需重启」提示。--selftest 34 项含 listenUrls/回环判定。 |
| MGR-04 | 导入发布包的投放目录：dist/ 与 manager/packages/ 双目录扫描，空态显示实际绝对路径 | 功能 | P2 | ✅ 已覆盖 | `tests/checks/c20-manager.js` | 用户问「这里的 dist 是哪个目录」——页面空态只写「（dist/ 里没有 tar.gz）」，从发布包跑管理服务的人不知道往哪放（包里没有 dist/）。现在 packageDirs() 扫两个目录：<仓库根>/dist（源码仓库 pack-all 产物）与 <仓库根>/manager/packages（包里已预建，给用户丢包用）；同名以 dist 优先。state 增 pkgDirs（path/label/exists/count），页面把绝对路径与各自包数量直接列出来，都没有时写「把 argus-vX.Y.Z-linux.tar.gz 放到上面任一目录」。/api/import 用 packagePathOf(file) 在两个目录里找回实际路径，找不到时报错带上「找过哪些目录」。manager/packages/ 已加 .gitignore（运行时投放目录）。 |

## API/MCP 外部触发（10 条：✅10 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| EXT-01 | 触发说明：REST /api/generate + MCP review_trigger_explain，key 一律用服务端重算口径 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c30-external-trigger.js` | 验收点 A1~A14：入队、仓库/ref 校验、key 绑定、高成本二次确认、intent 文本、intentFile containment、idem 幂等去重。关键修正是「外部调用方不传 key 时也必须回 16 位 hex key 且任务可按 key 查到」 |
| EXT-02 | 触发检查：REST /api/findings/generate + MCP review_trigger_check，mode/勾选/无评审器报错 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c30-external-trigger.js` | 验收点 B 组：触发检查与说明共用同一触发服务层；未配置任何可用模型/agent 时 400 明确提示。真模型/真 agent 执行留集成环境桩 |
| EXT-03 | MR 拉源码到本地：cloneRepo/fetchRepo/validateRepo，key=storeKey(本地repo,source,target) | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c30-external-trigger.js`<br>`tests/checks/c32-mr-mode-fix.js` | 验收点 A15/B5/C1~C6：MR 模式先落本地 git 仓库再走本地仓库完整路径，不降级 flowchart/journey/critic/viaAgent；失败 502 + 人话化 git 错误。c32 用本地 clone + mock gitlab 确定性覆盖 clone→ensureLocalBranch→diff 全链路（A~F 12 条），另有真机 Docker GitLab 验证过全流程。EXT-03 转 covered。 |
| EXT-04 | 背景说明 intent 文本/文件二选一，intentFile 仅限 dataDir/codeDir 之内 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c30-external-trigger.js` | 验收点 A9~A12：文件优先于文本，越界 400 拒绝；快照只落 intent 元信息（has/bytes/file）不落原文 |
| EXT-05 | 幂等 idem 键：externalSeen 命名空间（与 webhookSeen 隔离），同事件不重复执行 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c30-external-trigger.js` | 验收点 A13/A14：进程内 in-flight 互斥 + meta 落盘 running/done，命中回 deduplicated:true + jobId + key |
| EXT-06 | 查询任务状态：GET /api/external/status + MCP review_job_status（repo+base+target 或 key） | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c30-external-trigger.js` | 验收点 D1~D3：返回 {key, jobs, latest}；无任务回空 jobs:[] + latest:null 不报错 |
| EXT-07 | 查询检查结果：GET /api/external/findings + MCP review_findings（severity/status 过滤 + blockers + file 回填） | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c30-external-trigger.js` | 验收点 E1~E6：summary total/bySeverity/open、blockers 便捷字段、按严重度及以上/处置状态过滤、每条发现带 file |
| EXT-08 | 查历史 + 配置快照：GET /api/external/history + MCP review_history（runConfig/runs/versions） | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c30-external-trigger.js` | 验收点 F1~F6：runConfig 只含工具 id/label/kind（不含密钥），intent 只落元信息，runs cap 20，versions 列表 |
| EXT-10 | MCP 服务（JSON-RPC 2.0 over HTTP/SSE）：initialize/tools/list/tools/call/ping + queue.concurrency 可配 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c30-external-trigger.js` | 验收点 I/J/K：initialize 返回 protocolVersion/serverInfo.name=argus，6+ tool 及 inputSchema，tools/call 与 REST 同结果，非法/不存在工具 isError 不崩溃；API/MCP 触发任务可见且带 via 标识；queue.concurrency 默认 2 可配 |
| EXT-09 | 产物多版本：<key>.v<ts>.json + maxVersions FIFO + GET /api/external/review-version | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c30-external-trigger.js` | 验收点 G 组：重复触发归档上一版、reused 不归档、超上限 FIFO 滚动删除、取某版本归一化产物；不覆盖 <key>.json 最新读写口径 |

## 评审组合（6 条：✅6 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| PRESET-01 | 组合 CRUD：保存 / 按 id 读取 / 列表 / 删除，id 由服务端生成（ps_ + 8 位 hex） | 功能 | P0 | ✅ 已覆盖 | `app/test/preset_store_test.js`<br>`tests/checks/c28-preset.js`<br>`app/test/ui_preset.js` | 数据层：save→get 往返字段不丢、update 保留 createdAt 而 updatedAt 前进、客户端自填 id 一律忽略、remove 幂等（第二次 removed:false 供 API 判 404）、并发保存 8 个不互丢（同步 meta / 异步 meta / 真实磁盘三后端同跑）；REST 三路由与 403 分支由 T02/T05 的 c28-preset.js 补｜T05：已挂 c28（真 REST+payload）/ui_preset（界面） |
| PRESET-02 | 名字与 ID 双解析：可见集合内解析，ID 不可见按「不存在」处理，名字 0 条/多条各有明确错误 | 功能 | P0 | ✅ 已覆盖 | `app/test/preset_store_test.js`<br>`app/test/preset_trigger_test.js`<br>`tests/checks/c28-preset.js` | 空 ref → PRESET_EMPTY；ps_xxx 直查后**再过可见性**（猜别人的 personal id 返回 PRESET_NOT_FOUND 且不泄漏 owner）；名字 trim 后精确匹配、大小写敏感；0 条 NOT_FOUND、≥2 条 NAME_AMBIGUOUS 并在文案里给出可复制的组合 ID；跨用户同名 personal 不造成歧义｜T05：已挂 c28（真 REST+payload） |
| PRESET-03 | 保存时挡住重名：名字唯一域 = 保存者可见集合（personal 比「我的 personal + 全部 team」，team 比全部） | 功能 | P0 | ✅ 已覆盖 | `app/test/preset_store_test.js`<br>`tests/checks/c28-preset.js` | personal 撞自己的 personal / 撞 team 都报 PRESET_NAME_TAKEN；跨用户 personal 允许同名（彼此不可见）；team 保存与全部组合比（保证存完一定能按名解析）；update 用 excludeId 排除自身但不会漏掉别人的同名 team；错误体带 field=name 与占用方的 scope｜T05：已挂 c28（真 REST：重名 400 / update 排除自身 / 跨用户 personal 可同名） |
| PRESET-04 | 引用失效硬失败：id 不在（modelToolEntries ∪ agentToolEntries）里 → PRESET_STALE + missing[]，不静默跳过 | 功能 | P0 | ✅ 已覆盖 | `app/test/preset_store_test.js`<br>`app/test/preset_trigger_test.js`<br>`tests/checks/c28-preset.js` | 数据层：模型被删/停用、agent 不可用、工具池为空三种情况都判失效；文案点名组合与工具并给下一步动作；DTO.issues 与 validateRefs.missing 同一处产出（列表标红与触发拦截不会打架）；保存时与入队前两处调用同一函数，触发链路的 400 由 T03/T05 补｜T05：已挂 c28（真 REST+payload） |
| PRESET-05 | 仲裁按组合生效：arbitrator 只在 models>=2 时保留，mode 由 deriveMode 推导且与 detector 的 effectiveMode 同源 | 功能 | P0 | ✅ 已覆盖 | `app/test/preset_store_test.js`<br>`app/test/preset_trigger_test.js`<br>`tests/checks/c28-preset.js` | 归档：单模型即使传 arbitrator=true 也存成 false 且回 normalized:{arbitrator:false}；deriveMode 四象限（双模型+agent=parallel / 单模型=single / 只有 agent=agent / 空=agent）；viaAgent 不参与 mode 推导；源码级断言 presets.deriveMode 与 detector.js 的 effectiveMode 公式同构（防两处漂移）；detector 三态判定与 5 行兼容矩阵由 T03 补｜T05：已挂 c28（真 REST+payload） |
| PRESET-06 | 说明侧超 3 个只警示不阻断：取前 3（models 在前、agents 在后）+ truncated 明细 + warnings 文案 | 功能 | P0 | ✅ 已覆盖 | `app/test/preset_store_test.js`<br>`app/test/preset_trigger_test.js`<br>`tests/checks/c28-preset.js`<br>`app/test/ui_preset.js` | presetToolIds('explain') 超 TOOL_LIMITS.explain 时**不返回 error**，按用户勾选顺序取前 3，truncated={total,used,dropped:[{id,label,kind}]}；dropped 含 agent 时警示文案追加「本地 agent 不在前 3 个…（流程图不可用）」；检查侧返回全量不截断；触发响应 warnings[] 与 runConfig.presetTruncated 由 T03 补｜T05：已挂 c28（真 REST+payload）/ui_preset（界面） |

## GitLab 集成（17 条：✅17 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| GL-P0-01 | 项目与 MR 行绑定实例、切换清空、逆序响应丢弃、确认实例与写入目标一致 | 安全与行为 | P0 | ✅ 已覆盖 | `app/test/gitlab_p0_ui_test.js`<br>`app/test/gitlab_p0_safety_test.js`<br>`tests/checks/c47-gitlab-multi-instance.js` | UI 等待行监听器完成，覆盖切换、逆序响应及导入确认。接口核对三套同号 MR 的各自产物 key、差异正文、评论和描述，以及实例删除后的 502 INSTANCE_DELETED。本轮未执行。 |
| GL-P0-02 | 旧产物按 URL 证据预览确认；0/1/2 实例不自动认领；迁址确认并轮换 secret | 安全与行为 | P0 | ✅ 已覆盖 | `app/test/gitlab_p0_safety_test.js`<br>`tests/checks/c47-gitlab-multi-instance.js`<br>`app/test/git_auth_test.js`<br>`app/test/gitlab_p0_ui_test.js`<br>`tests/checks/c63-mr-instance-payload.js`<br>`tests/checks/c67-mr-task-history.js` | 覆盖同地址多候选、缺失 URL、过期或跨用户预览、迁址轮换及新服务身份。c63 比对三个拒绝请求前后的队列记录，c67 A08 核对未归属历史。本轮未执行。 |
| GL-P0-03 | 敏感接口日志入口不保留正文；嵌套字段/串化 JSON/错误/审计合成凭据脱敏 | 安全与行为 | P0 | ✅ 已覆盖 | `app/test/gitlab_p0_safety_test.js`<br>`tests/checks/c16-runlog.js` | 以合成 PAT、密码、secret 和 Authorization 核对敏感接口元数据、普通日志字段脱敏、内存和日志文件。本轮未执行。 |
| GL-P0-04 | viewer/匿名 MR 缓存阅读无副作用；review-done 仅 admin、owner 或内部钩子；认领不越权 | 安全与行为 | P0 | ✅ 已覆盖 | `app/test/gitlab_p0_safety_test.js`<br>`tests/checks/c3-authz.js`<br>`tests/checks/c36-deeplink-readonly.js` | 真实 HTTP 权限矩阵和直调覆盖匿名与 viewer 认领 403、只读打开、管理员收尾及 owner 专有操作。本轮未执行。 |
| WH-01 | Webhook 按仓库配置：skipDirs/skipNonCode/autoCritic/flowchart/journey 写在 URL 上并真正影响评审 | 功能 | P0 | ✅ 已覆盖 | `app/test/webhook_params_test.js`<br>`tests/checks/c41-webhook-params.js` | v2.22.1：仓库级配置不进 settings/config.yaml |
| WH-02 | Webhook 鉴权双通道（URL token / Secret Token 头）与 ?project= 项目限定 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c41-webhook-params.js` | v2.22.1：仓库级配置不进 settings/config.yaml |
| WH-07 | Webhook 处理 MR 时不许因变量作用域抛 ReferenceError（clone 失败也要如实报错，不能 502） | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c44-webhook-empty-pool.js` | v2.22.5 用户报障：真实 MR 返回 502 {"error":"anyActive is not defined"}；anyActive 声明在 else 块内、块外使用 |
| GL-P1-05 | 实例草稿保存、保存并测试、取消及回链字段定位 | 功能与行为 | P1 | ✅ 已覆盖 | `app/test/gitlab_p1_ui_test.js`<br>`tests/checks/c48-instance-panel-ui.js` | 已编写回归用例，待本机执行。 |
| GL-P1-06 | Webhook Secret Token 优先级、缺失提示及轮换 | 功能与行为 | P1 | ✅ 已覆盖 | `app/test/gitlab_p1_test.js`<br>`app/test/gitlab_webhook_route_test.js`<br>`app/test/gitlab_instance_store_test.js` | 已编写回归用例，待本机执行。 |
| GL-P1-07 | API / git 分阶段诊断与项目及 IID 可见性 | 功能与行为 | P1 | ✅ 已覆盖 | `app/test/gitlab_p1_test.js` | 已编写回归用例，待本机执行。 |
| GL-P1-08 | 评论与描述独立发布、局部重试和真实计数 | 功能与行为 | P1 | ✅ 已覆盖 | `app/test/gitlab_p1_test.js`<br>`app/test/gitlab_p1_ui_test.js`<br>`tests/checks/c35-mr-single-note.js`<br>`tests/checks/c38-mr-desc-block.js` | 已编写回归用例，待本机执行。 |
| GL-P1-09 | 实例回链与本轮任务终态落盘后的结果发布 | 功能与行为 | P1 | ✅ 已覆盖 | `app/test/gitlab_p1_test.js` | 已编写回归用例，待本机执行。 |
| GL-P1-10 | 团队组合失效与修复后原事件重投 | 功能与行为 | P1 | ✅ 已覆盖 | `app/test/gitlab_p1_test.js`<br>`app/test/gitlab_p1_ui_test.js` | 已编写回归用例，待本机执行。 |
| GL-P1-11 | 同号 MR 的实例、端口、本轮组合与配置读取失败 | 功能与行为 | P1 | ✅ 已覆盖 | `app/test/gitlab_p1_test.js`<br>`app/test/gitlab_p1_ui_test.js` | 已编写回归用例，待本机执行。 |
| WH-03 | Webhook 参数非法值按没填处理 + 上限截断 + 未知参数只提示 | 功能 | P1 | ✅ 已覆盖 | `app/test/webhook_params_test.js` | v2.22.1：仓库级配置不进 settings/config.yaml |
| WH-04 | GitLab 面板「Webhook 地址生成器」（实时 URL / 复制 / token 安全提示） | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c41-webhook-params.js`<br>`tests/ui/u6-signup.js` | v2.22.1：仓库级配置不进 settings/config.yaml |
| WH-05 | 同一项目多条 webhook 并存时，带参数的接管且不重复评审 | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c42-webhook-dedupe.js` | v2.22.2 端到端验证暴露并修复 |

## 任务队列（5 条：✅5 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| Q-04 | 同一 MR 的同类任务不许并行（按 MR 身份去重，key 漂移也要拦住）；重复触发取消旧的跑新的 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c46-mr-dedupe-identity.js` | v2.22.7 用户报障：同 MR 点两次出现两个说明任务；深链看不到进度 |
| QUE-01 | 任务取消后重新入队必须真正执行（取消标记只属于那一次运行） | 功能 | P0 | ✅ 已覆盖 | `app/test/queue_cancel_resume_test.js` | v2.22.2 端到端验证暴露并修复 |
| QUE-02 | 重启续跑清除历史取消标记；失败任务不留取消标记 | 功能 | P0 | ✅ 已覆盖 | `app/test/queue_cancel_resume_test.js` | v2.22.2 端到端验证暴露并修复 |
| QUE-03 | 点「停止」必须真的停：卡在调用里的任务超宽限期强制终结、并发槽归还、已取消不再算在跑 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c45-cancel-watchdog.js`<br>`tests/checks/c84-switch-resume-cancel.js` | v2.22.6 用户报障：停止后仍显示运行中/并发槽占死；组合来源文案误导。c84：站点目录切换后旧任务续跑并及时受理停止，磁盘孤儿 running/pending 记录不再返回 404 未受理，而是直接回收为 canceled 终态 |
| Q-05 | 深链打开页面时能恢复正在跑的任务进度（key 对不上时按 MR 身份兜底查） | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c46-mr-dedupe-identity.js` | v2.22.7 用户报障：同 MR 点两次出现两个说明任务；深链看不到进度 |

## 本地 Agent（1 条：✅1 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| AGT-01 | MR 模式下本地 agent 拿到正确的仓库绝对路径与模型端点（不再 Not logged in） | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c41-webhook-params.js`<br>`app/test/agent_bridge_test.js` | v2.22.2 端到端验证暴露并修复 |

## 发布打包（1 条：✅1 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| PACK-01 | 安装包里的本地 agent 桥接必须整目录带走（含 lib/），闸门递归比对 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c43-pack-bridge-tree.js` | v2.22.4 用户报障：装完 Cannot find module ./lib/session-args；打包脚本写死只 cp 两个文件 |

## 多 GitLab 实例（23 条：✅23 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| ACC-GM-01 | 新增 GitLab 实例（不改文件、不重启、刷新仍在） | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c47-gitlab-multi-instance.js`<br>`app/test/gitlab_instance_store_test.js`<br>`tests/checks/c48-instance-panel-ui.js` | c47 走真实 HTTP 建两个实例并断言刷新后仍在；store 单测覆盖落盘与 rev |
| ACC-GM-02 | 编辑实例，保存即生效 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c47-gitlab-multi-instance.js`<br>`app/test/gitlab_webhook_route_test.js`<br>`tests/checks/c48-instance-panel-ui.js` | c47 验证「令牌留空不改」与改名；gateway 单测用 id:rev 缓存证明「保存即生效」 |
| ACC-GM-03 | 删除实例（其它实例不受影响、历史保留） | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c47-gitlab-multi-instance.js`<br>`app/test/gitlab_instance_store_test.js`<br>`tests/checks/c48-instance-panel-ui.js` | c47 删除后产物仍可打开（instanceMissing）；store 单测断言不级联删 mrNote/webhookSeen |
| ACC-GM-04 | 每实例独立 secret，可重新生成；A 的 secret 打 B 地址被拒 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c47-gitlab-multi-instance.js`<br>`app/test/gitlab_webhook_route_test.js` | c47 断言 401 WEBHOOK_BAD_SECRET 且文案带 B 的实例名；route 单测覆盖 W7/W8 |
| ACC-GM-05 | 每实例独立评审组合 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c47-gitlab-multi-instance.js`<br>`app/test/gitlab_instance_store_test.js`<br>`tests/checks/c48-instance-panel-ui.js` | store 单测覆盖「preset 空串=清空 / 传值必须是团队组合」；c47 覆盖 personal 被拒 |
| ACC-GM-06 | personal 组合的生效边界（不许静默按默认组合跑） | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c47-gitlab-multi-instance.js`<br>`app/test/gitlab_instance_store_test.js`<br>`tests/checks/c48-instance-panel-ui.js` | 后端在保存时拒绝 personal 组合（口径变更），升级兜底标 presetInvalid=personal 且 webhook 不按它跑并写评论原因 |
| ACC-GM-07 | 测试连接三选一结论 | 功能 | P0 | ✅ 已覆盖 | `app/test/gitlab_instance_store_test.js`<br>`app/test/gitlab_webhook_route_test.js` | client.testConnection 的 token_invalid / unreachable 分类在 route 单测中用到；状态点由 store.setStatus 落盘 |
| ACC-GM-08 | 多实例 webhook 路由（每条地址带实例标识） | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c47-gitlab-multi-instance.js`<br>`app/test/gitlab_webhook_route_test.js` | c47 断言 gl 精确路由；route 单测覆盖 W1–W10 全矩阵 |
| ACC-GM-09 | 产物与评论不跨实例串（同 pid!iid） | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c47-gitlab-multi-instance.js`<br>`app/test/gitlab_identity_test.js` | c47 同 projectId=7&iid=3 两实例：不同产物 key、不同 mrNote 记录、不同幂等键 |
| ACC-GM-10 | 权限：viewer 只读、owner 可改、越权 403 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c47-gitlab-multi-instance.js`<br>`tests/checks/c48-instance-panel-ui.js` | ROUTE_PERMS 登记 + c6-wiring 的「写操作必须有显式权限」；403 文案沿用统一 authGate。v2.34 起 save/delete/test/test-git/regenerate-secret/reveal-secret 提到 owner —— 这些接口能改服务地址与凭据，等于决定令牌被发往哪台服务器（developer 若能改地址就是提权） |
| ACC-GM-11 | token / secret 永不回显明文 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c47-gitlab-multi-instance.js`<br>`app/test/gitlab_instance_store_test.js`<br>`tests/checks/c48-instance-panel-ui.js` | c47 断言保存响应里没有明文令牌；store 单测对 DTO 做白名单断言；唯一明文出口是 reveal-secret（写审计 + 10s 节流） |
| ACC-GM-12 | 老地址继续可用 + 多实例时 400 引导 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c47-gitlab-multi-instance.js`<br>`app/test/gitlab_webhook_route_test.js` | c47 断言 1 实例老地址 200、2 实例老地址 400 且列出两个实例名 |
| ACC-GM-13 | 配置持久化与生效时机（写失败必须报错） | 功能 | P0 | ✅ 已覆盖 | `app/test/gitlab_instance_store_test.js`<br>`tests/checks/c47-gitlab-multi-instance.js` | store 单测：meta.put 抛错 → INSTANCE_SAVE_FAILED；c47 删除实例后读列表仍是一致状态 |
| ACC-GM-20 | 实例的组合只能选团队组合（保存硬闸门 + 历史遗留 personal 的可见降级） | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c47-gitlab-multi-instance.js`<br>`app/test/gitlab_instance_store_test.js` | T15：保存时 assertTeamPreset 用 presets.get（不过可见性），组合不存在→404 INSTANCE_PRESET_NOT_FOUND、存在但非团队→400 INSTANCE_PRESET_NOT_TEAM，且被拒时 rev 不变；presetInvalid 只在显式传 preset 时重算。T16：历史遗留 personal 不入队、不回落 mode，写 MR 评论 + 描述并返回 200 INSTANCE_PRESET_NOT_TEAM |
| ACC-GM-21 | 后台拉代码凭据：默认复用访问令牌；该实例不允许时填账号密码；清空后不回退到令牌 | 功能 | P0 | ✅ 已覆盖 | `app/test/git_auth_test.js` | 用户需求原话：「当前配置的 gitlab 地址拉代码需要在后台登录，能不能在增加 gitlab 时填入 gitlab 的账号密码」。三种 mode：apiToken（默认，用户什么都不用填）/ password（账号密码，只写不读，界面只显示「已配置」）/ none（不发凭据，也不借用宿主机凭据）。git_auth_test 的 C1–C10 断言：secret 空串=保留原值、clearGitCredential 才清除、清除后 mode 落到 none（不回退到更高权限的令牌）、password 模式缺 username/secret 一律 400、落盘为密文且 DTO 只给 ******。 |
| ACC-GM-22 | 凭据不外送：不进 argv/URL/.git/config/日志；目标必须同源；换服务地址必须重填凭据 | 安全 | P0 | ✅ 已覆盖 | `app/test/git_auth_test.js` | 这段是本次的安全核心，用例（git_auth_test D1–D18 + A1–A7）对着真实 git over HTTP Basic 验证：① 凭据只经 spawn 的 env 进了 credential helper，argv 里没有明文/base64/URL userinfo（D13、D14 用假 git 落盘真实 argv）；② 认证模式下 stderr 不进 onLog（D10/D16），但内部分类仍读到原始 stderr；③ 宿主与仓库级 credential.helper 一次都不被调用（D4）；跨源在 spawn 前就拒（D5）、重定向被 git 挡住且目标零请求（D6）；④ 换 baseUrl 而未同次重填凭据 → 400 INSTANCE_CREDENTIAL_REBIND_REQUIRED（C6），且密文 AAD 绑定 instanceId+字段+地址，改库也解不开（C7）；地址算不出主机时失败关闭、不注入凭据（D17）；地址不合法在入口拒且不启动 git（D18）；⑤ 令牌与密码 AES-256-GCM 加密落盘、明文老数据启动时自动迁移（C3、C8），主密钥独立文件 0600 且日志不打密钥本体（A5–A7）。 |
| ACC-GM-14 | 实例状态一眼可见 | 功能 | P1 | ✅ 已覆盖 | `app/test/gitlab_instance_store_test.js`<br>`app/test/gitlab_webhook_route_test.js` | 状态点四态（ok/untested/token_invalid/unreachable）由 setStatus 落盘，DTO 回 status.state |
| ACC-GM-15 | 从 MR 页直达本实例配置 | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c47-gitlab-multi-instance.js` | MR 页入口由前端 T13 实现；后端提供 open 响应的 instanceId/instanceName 与实例级组合保存接口 |
| ACC-GM-16 | 组合被删/失效时的处置 | 功能 | P1 | ✅ 已覆盖 | `app/test/gitlab_instance_store_test.js`<br>`app/test/gitlab_webhook_route_test.js` | toDto.presetStatus 给出 missing/stale 与缺失名单；webhook 守卫在失效时写评论且不跑 |
| ACC-GM-17 | 关闭单个实例的自动评审 | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c47-gitlab-multi-instance.js`<br>`app/test/gitlab_webhook_route_test.js` | c47 断言 200 + ignored + INSTANCE_AUTOREVIEW_OFF；route 单测覆盖 W6 |
| ACC-GM-18 | 实例名称与地址的辨识度 | 功能 | P1 | ✅ 已覆盖 | `app/test/gitlab_instance_store_test.js` | 同名/同地址都允许保存（Q1），但保存响应带 warnings |
| ACC-GM-19 | 首次升级的平滑引导（config.yaml 自动呈现为「默认」实例） | 功能 | P1 | ✅ 已覆盖 | `app/test/gitlab_instance_store_test.js`<br>`tests/checks/c47-gitlab-multi-instance.js` | store 单测覆盖 M1–M7：播种幂等、删光不再长回、已有实例不播种 |
| ACC-GM-23 | 实例独立配置 Webhook 检查的自动补证 | 功能 | P1 | ✅ 已覆盖 | `app/test/gitlab_instance_store_test.js`<br>`tests/checks/c67-mr-task-history.js`<br>`tests/checks/c48-instance-panel-ui.js`<br>`tests/checks/c66-verifier-agent-selection.js` | 覆盖默认开启、YAML 播种与旧记录、局部保存及读回、同号 MR 在普通入队及空池入队时的 findings 参数、共用团队组合的相反开关、草稿与编辑的保存和取消、viewer 只读，以及无可用复核方时的跳过原因。本轮未执行。 |

## 并发与任务控制（1 条：✅1 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| CTRL-11 | 任务内并行度：全局是天花板、不设业务上限、只有一处配置；并发下不串、单点失败不拖垮、取消能及时生效 | 功能 | P0 | ✅ 已覆盖 | `app/test/intra_concurrency_test.js`<br>`app/test/concurrency_test.js` | v2.26 用户口径：所有 diff 的所有任务原来都是串行的，需要任务内部并行且可配；在不超过全局并行度的基础上尽量跑满；并行度是**全局默认参数**，不按仓库/任务覆盖；不设配置上限（后续可能分布式部署），只保下限 1。实现：settings.concurrency.intra（model/agent/score）→ 生效值 = min(任务内, 全局)，文件级 = min(生效 model, 生效 agent)；explainer/detector 外层逐文件循环改有界并发池（core/pool，唯一实现），入口读一次；runConfig 记 {global,intra,effective,fileLimit}；intra=1 时完全退化为串行。验收点见 tests/acceptance/intra-concurrency.md |

## 任务状态管理（5 条：✅5 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| TS-01 | 抢占式调度：新提交到达即停止旧任务，以最新 diff 建新任务（1.1–1.4 / 铁律 1–5） | 功能 | P0 | ✅ 已覆盖 | `app/test/task_state_test.js`<br>`tests/checks/c60-task-state.js` | 规范第一章。旧实现是「同 key 有任务在跑就跳过不入队」—— 正是铁律 1 明令禁止的做法；现在改为发取消 → 等其退出（默认 6 秒，config.gitlab.autoReview.preemptWaitMs 可配）→ 以最新 diff 建新任务；等待超时则把旧任务标 abandoned 并照常启动新任务（铁律 4），旧 run 的迟到写入由 runId 隔离丢弃（铁律 10）。同一目标版本同类型已在跑时只推进目标版本、不重复建（A8）。决策全部由 core/taskstate.preemptDecision 给出（纯函数），路由层只负责执行。 |
| TS-02 | 完成判定：8 个充分条件 + 第六章流程（3.3 / 铁律 11、12、13） | 准确性 | P0 | ✅ 已覆盖 | `app/test/task_state_test.js`<br>`tests/checks/c60-task-state.js` | 规范 3.3/第六章。删掉「本次没建任务就写已完成」的老逻辑：完成必须由「过滤后每一处产物都适用于当前版本」证明。「有产物 ≠ 已覆盖」—— 本次归类判为需重建的锚点即使产物还在也算缺失；产物无 sourceHeadSha 且内容指纹不可迁移时一律算来源不明（5.1），不得用来证明完成。执行结果与发布结果分开（5.3）：评论没写出去是 publication=pending，不重跑 agent。结论文案严格按 3.4 表，不确定时只写「正在评审 / 状态未知」。 |
| TS-03 | 过滤顺序：先过滤再用过滤后的集合判定；过滤后为空不建任务、写「无需评审」（2.3 / 铁律 6、7） | 功能 | P0 | ✅ 已覆盖 | `app/test/task_state_test.js`<br>`tests/checks/c60-task-state.js` | 规范 2.3。webhook 侧 staleInfo 改用过滤后的 files 计算；过滤后为空 → 不建任务、状态 completed_with_skips、评论「本次改动共 N 个文件，全部位于跳过范围（规则：…），无需评审」；原始 diff 为空 → completed_no_changes；跳过目录命中全部代码文件时额外点名「请检查跳过目录配置」。trigger 侧过滤后为空不再返回 400（那会让 webhook 记 failures 并把评论改成「评审未能完成」），webhook 调用时返回结构化 noTask 结论，人工触发仍给可操作提示。两层是冗余双保险：api 层就地早退（不 clone）与 trigger 层 noTask 各自有用例钉住（c60 B6-5/R4-5 钉前者，TR-1~3 钉后者）。 |
| TS-04 | 状态机与一致性：说明/检查/合并三态分离、来源标识、写入隔离（3.2 / 5.1 / 5.2 / 5.3） | 功能 | P0 | ✅ 已覆盖 | `app/test/task_state_test.js`<br>`tests/checks/c60-task-state.js` | 规范 3.2：explanationState / inspectionState 两侧各自算（重建集合不共用），overallState 按 blocked > preempting > running > queued > partially_failed > 完成族合并，任一侧 canceled/abandoned 时不得报完成。5.1：产物（说明与检查）统一在 explainer._mergeSave 盖 sourceHeadSha；任务携带 runId / inputHeadSha / inputHunkIds / triggerSource 快照（缺 runId/triggerSource 直接失败）。5.2：_mergeSave 按 meta.currentRuns[kind] 判写入是否仍有效，旧 run 的迟到写入丢弃。 |
| TS-05 | 验收：A1–A8 / B1–B12 / C1–C5 全场景用例 + 真实 GitLab 时序验证 | 功能 | P0 | ✅ 已覆盖 | `app/test/task_state_test.js`<br>`tests/checks/c60-task-state.js` | 规范第四章 30 个场景逐条钉成断言（app/test/task_state_test.js），并在隔离实例上跑真实 webhook 时序（tests/checks/c60-task-state.js 38 条：抢占/停止超时/A7 连续推送/只改文档/部分跳过/跳过配置命中全部/完成判定/快照/A6）。另在真实 GitLab（127.0.0.1:8929 / root/argusrepo）上按 A3 与 B5/B6 各验一次，过程与结论见 tests/acceptance/task-state.md。 |

## 任务状态（4 条：✅4 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| TS-06 | 临时检出的释放不能拖住任务终态（释放加超时，超时放行） | 可靠性 | P0 | ✅ 已覆盖 | `app/test/ws_release_timeout_test.js` | 实测事故：说明已跑完（进度已打「完成：共 N 处说明，已保存」），但 handler finally 里 releaseAgentWorkspace 卡住（git 在临时检出上挂起）→ 任务永久 running、队列槽被占、MR 评论停在「进行中」两小时，且同一份评审再也起不了新任务。修：释放包 Promise.race + 15s 超时（unref）+ 失败捕获；actx.cleanup 同样包 try/catch。 |
| TS-07 | 僵尸任务租约：卡死的 running 不再永久阻挡新任务 | 准确性 | P0 | ✅ 已覆盖 | `app/test/job_lease_test.js` | 规范 §5.4 要求「running 可能因进程崩溃成为僵尸，队列需提供心跳与租约」。实测：inqueue.js 注释里写着 heartbeat/claim/complete 契约，但**实现和调用都不存在**，updatedAt 只在任务开始时写一次 → 进程死掉后任务永远停在 running。事故：任务 4e878cbbe14a 卡死，/api/journey/generate 一直回 activeJob 把新请求挡回去（用户点按钮「没反应」），而 /api/jobs 因口径不同显示空闲 —— 两接口自相矛盾。修：新增 _isStale（running 且 updatedAt/startedAt 超过租约 30 分钟即失效，可用 CRV_JOB_LEASE_MS 覆盖），listByKey(activeOnly) 过滤掉失效任务；pending 与已完成态不误判，时间戳缺失时保守不判死。 |
| TS-08 | 按实例、项目和 IID 汇总可见任务，按本轮结果互斥分段 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c67-mr-task-history.js`<br>`tests/acceptance/mr-task-history.md` | A01–A14、A17 的接口与队列用例已编写。Redis 重启及 C1–C5 真机验收待执行。 |
| TS-09 | 打开进行中的 MR、恢复逐任务进度与按可见成员停止 | UI布局 | P0 | ✅ 已覆盖 | `tests/ui/u22-active-history.js`<br>`tests/acceptance/mr-task-history.md` | A15–A20 的隔离实例浏览器用例已编写，执行结果待本机记录。 |

## 复核与举证（5 条：✅5 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| VF-01 | 复核结果不可伪装：空结果六态 + 命令来源 + 审查时间线 | 准确性 | P0 | ✅ 已覆盖 | `app/test/verify_state_test.js`<br>`app/test/finding_panel_render_test.js` | 用户报：详情面板 ③反例搜索/④复现证据 只写「(无)」，不知道是报错还是没查。更严重的是 agent 失败会静默降级为模型直连，模型自述的 cmd/output 被前端标成「实际执行的命令」——而平台从不执行命令（verify.js 无 execFile/spawn），这是伪证据。修：① 六态(searched_none/not_attempted/not_applicable/blocked/tool_error/found)，空搜索不算搜索、不说明理由不许用 not_applicable/blocked；② realToolExecution=false 时模型命令一律不收；verifierType 记实际执行者；③ 新增⑧审查时间线（只追加、按时间、报错原文可见）；④ severityDecision 记录定级依据（不做评分矩阵，避免伪精确）。 |
| VF-02 | 复核能力预检显示桥接、客户端与仓库路径的探测结果 | 准确性 | P0 | ✅ 已覆盖 | `app/test/verify_capability_test.js` | 详情徽标分别显示桥接连通、降级、仅逻辑审阅或未探测。模型直连跳过桥接，连通和找到 CLI 均不代表已经登录或完成取证。 |
| VF-03 | 真实工具轨迹可落库可复核（agent 执行了什么、返回了什么） | 准确性 | P0 | ✅ 已覆盖 | `app/test/tool_trace_shape_test.js`<br>`app/test/agent_bridge_test.js` | 这轮端到端实跑挖出 8 层断链，任何一层断都让用户看不到过程：①agent.ask 方法不存在（复核从未走过 agent）②桥接跑旧代码 0.4.2③MR 传逻辑标识被桥接 400④不检查返回内容（Not logged in 伪装成 JSON 解析失败）⑤verifier/realToolExecution 在调用前求值（时序 bug）⑥contract.js 落库白名单把 timeline/toolTrace/六态/定级理由全丢⑦tool_result 事件硬编码 name 致参数与返回分家⑧claude 的 tool_result 包在 type:user 消息的 content 字段里（原实现只认顶层 type:tool_result，永不命中）。全链路实测通过：verifier=agent/claude，时间线 3 步，工具调用 4 次且返回有内容（Bash 90 字、Grep 969 字）。 |
| VRF-01 | 按固定复核方解析手动复核、自动补证与能力探测 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c66-verifier-agent-selection.js`<br>`app/test/verify_capability_test.js`<br>`tests/acceptance/verifier-agent-selection.md` | 通过真实设置与复核 handler 校验 ID、字段合并与关闭默认的场景。桥接连通不能证明取证。 |
| VRF-02 | 自动补证逐条携带目标提交的改动，只按真实 Agent 结论过滤 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c66-verifier-agent-selection.js`<br>`app/test/verify_state_test.js` | 断言 /explain 携带目标检出的改动，自动补证只计本轮候选，范围外缺上下文的旧发现零请求且原样保留。另覆盖空结果、认证失败和模型降级。 |

## 说明卡（1 条：✅1 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| UI-CARD-01 | 说明卡只有一个滚动区（追问不挤掉底部按钮） | 形态 | P1 | ✅ 已覆盖 | `app/test/card_scroll_test.js` | 用户报（截图）：追问之后有遮盖 —— 说明区一个滚动条、追问区又一个（.card-thread 有 max-height:200px + overflow:auto），追问一长就把下方「引用AI 说明/查看详细流程图/评论此改动/仅生成此文件」挤出可视区，按钮被切一半。修：把 cardBody 与 cardThread 包进 .card-scroll（唯一滚动区），.card-body 与 .card-thread 改 overflow:visible、thread 去掉 max-height；放大态同步。头部与 .card-actions 仍固定（保留 v2.9.4 意图：拖拽手柄与关闭按钮不能被滚走）。实测：threadOverflowY=visible、threadMaxHeight=none、actionsInsideCard=true、scrollable=true。 |

## 增量影响判定（5 条：✅5 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| IJ-01 | 判定单位是「函数」：1.4 四级定位降级 + 同一函数内多处改动合并 + 「改了个数字」也算影响 | 准确性 | P0 | ✅ 已覆盖 | `app/test/impact_function_test.js`<br>`app/test/impact_e2e_test.js` | docs/增量影响判定规范.md 第一章。v2.26 的判定单位是 diff hunk，于是 `- if (retry < 3) {` → `+ if (retry < 5) {` 这类改动「没引入新符号」，被判成什么都没影响。现在：① engine/impact.locateFunction 按 1.4 四级降级定位（hunk 头上下文 → 向上扫定义行（缩进/花括号配平 + 定义行正则，带类名限定）→ 流程图产物 codeFlow.self → 退化为「文件+改动」标低置信，任何情况下都不退回 hunk 粒度）；② 同一函数的多个 hunk 合并成一个判定对象；③ 函数行为变化即视为影响，并把定位到的函数名/所属类名补进关联符号集（否则「改了个数字」的改动仍然关联不到调用方）；④ behaviorChanged：纯注释/纯格式化/仅局部变量重命名 → false（说明可复用，检查仍重建），函数改名 → true（调用方会失效）。用例含 hunk 头/向上扫/Python 缩进/单行函数/流程图/退化 六种定位形态。 端到端证明见 app/test/impact_e2e_test.js（真实 git 仓库：改一个数字 → 定位函数 → 引用方进检查集、无关文件不进）。 |
| IJ-03 | 聚类中心（策略 B）：5 种算法可选、结果必须可复现、clusterMax 与饱和策略、B-4 加权相似度 | 功能 | P0 | ✅ 已覆盖 | `app/test/impact_cluster_test.js` | 规范第二章 B-1～B-4。engine/impactCluster.js 零依赖纯 JS：kmeans / kmeans++（默认，farthest-first 播种）/ hierarchical（平均连接 + 距离阈值切割）/ dbscan（eps=1-阈值，噪声点单独成簇）/ graph-community（带权标签传播，零依赖下用相似度图 + 稳定顺序传播实现「同族社区」）/ none。**确定性**是硬约束：所有集合先排序、输入按稳定 key 排序后再聚类、并列一律取小下标、随机数只用固定种子 LCG —— 用例锁「同输入两次逐字节一致」与「输入顺序打乱结果不变」。clusterMax 上限 + merge/full/strict 三种饱和策略；相似度按 B-4 加权（契约 4 > 符号 = 调用链 3 > 同模块 1.5 > 业务标签 1 > 文本 0.5），分母取**全权重和**，因此「同一模块」最多 0.12、「仅文本」最多 0.04，永远到不了默认阈值 0.6。 |
| IJ-04 | 四种策略 + 规模闸门 E + 九条安全阀（安全阀优先于任何策略判定） | 功能 | P0 | ✅ 已覆盖 | `app/test/impact_strategy_test.js` | 规范第二 / 四章。strategy 可配 full / cluster / callchain / semantic；策略 E 是前置闸门（变动函数数 80 / 文件数 30 / 比例 0.35，触及公共契约无条件全量）。安全阀 9 条逐条有断言：契约、函数无法定位、描述缺证据、调用链取不全、仓库扫描截断、agent/模型失败、判定置信度低于阈值、规模超阈值、聚类命中但簇内有缺证据成员 —— 命中任一条都不得判「无影响」，判定记录里的 safeValveTriggered 逐条落账。另锁「判定记录」字段完整（repoKey / configSource / strategy / changedFunctions / changedFiles / changedRatio / contractTouched / rebuilt / safeValveTriggered / reasons），供事后核对与阈值校准。 另含回归守卫 B5：MR 检出目录可见文件很少时「变动比例」不得当闸门（否则每次增量都退化成全量）。 |
| IJ-05 | 仓库复合标识 + 仓库级配置逐字段覆盖（同名仓库不许串台） | 功能 | P0 | ✅ 已覆盖 | `app/test/repo_key_test.js` | 规范第六章。新增 core/repoKey.js：`<来源>:<实例>:<全路径>`（gitlab 用 path_with_namespace 或从 web_url 解析；local 用绝对路径并在**存配置时**归一化：展开 ~ / 去尾斜杠 / 折叠重复分隔符）。于是 `team-a/payment` 与 `team-b/payment`、两个本地同名目录都是不同键 —— 用例直接锁「team-a/payment 配的 full 不会落到 team-b/payment」。配置两级逐字段合并（不是整份替换），configSource 逐字段记 'repo'/'global'/'default'；校验按 6.5：未知字段忽略并记日志、越界静默夹取、策略名非法回落、clusterMax<clusterTarget 以 clusterMax 为准、仓库键无法解析则不匹配任何仓库。 |
| IJ-02 | 结构化描述（第三章）：版本化 JSON + evidence，来源优先级流程图 → agent → 静态扫描 → 模型推断 | 准确性 | P1 | ✅ 已覆盖 | `app/test/impact_function_test.js` | 规范第三章。engine/impact.describeHunk 产出 schemaVersion=1 的完整描述（function/symbols/modules/callers/callees/bizChain/contracts/behaviorChanged/evidence/source/confidence），来源按 3.2 优先级合并（流程图产物最可信，其节点 loc 也转成代码证据）。3.3：无 evidence 的描述不参与「安全复用」—— reusable=false，来源降级为 infer、置信度压到 ≤0.4，判定时由安全阀 3 直接纳入重建。主键仍是 function/symbols/callers/callees/contracts，bizChain 只作辅助标签。 |

## 增量判定（1 条：✅1 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| IJ-06 | 流程图结构化载荷随产物落盘并回读（增量聚类的信号来源） | 准确性 | P1 | ✅ 已覆盖 | `app/test/impact_fc_structure_test.js` | v2.27：explainer 此前把校验后的 codeFlow.callers/callees、bizChain、impacts 只用于渲染 HTML，渲染完就丢，导致判定侧 flowcharts 入参恒为 null、聚类命中率恒为 0（实测静态描述命中率 0%、复用 69%、重建 34%），『增量』实际退化为『符号引用闭包+同文件』。现在 structure 随 flowcharts[id] 落盘，trigger 侧从 store 读回。用例钉住产出→落盘→回读整条链路。 |

## 模块关注度（9 条：✅9 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| ATT-01 | 改动量只数正式代码行（空行 / 纯注释不计） | 功能 | P0 | ✅ 已覆盖 | `app/test/module_attention_test.js` | 标准 §2.1。diff 里的 + / - 行先剔除空行与纯注释（//、/*、*、<!--、-- 等），剩下的才是「正式代码行数」。用例锁住：一段含 6 行注释 + 3 行空行 + 4 行代码的 diff，codeLines 必须是 4 而不是 13。意义：注释多的文件不该被算成「改动量大」。 |
| ATT-02 | 影响面：全局默认值三路信号（名字 / 注解 / 注册调用） | 功能 | P0 | ✅ 已覆盖 | `app/test/module_attention_test.js` | 标准 §2.2。识别「改了全局默认值」不只靠 default_ 前缀：真实项目里配置项常叫 jdbc_connection_timeout_ms，靠 @ConfField 注解才能识别。三路信号任一命中即判 iGlobal=3：① 变量名 default_/DEFAULT_/global + 同 hunk 赋值；② @ConfField/@Config/@Value 等配置注解；③ Config.add/registerConf/define 注册调用。用例还锁住 lockTimeout/threadName 这类字段名不得误报（标准 §2.2 降误报规则）。 |
| ATT-03 | 等级合成：与行数脱钩（9 行改配置判高 / 多行纯测试判低） | 功能 | P0 | ✅ 已覆盖 | `app/test/module_attention_test.js` | 标准 §3 + §6 反例边界。这是整套标准最核心的诉求：① 命中全局默认值即使只有 1 个 hunk、1 个文件、<10 行也要判「高关注」；② 纯测试/文档/构建改动且 I=0、C=0 时，不管行数多少都判「低关注」（降档规则）。用例用 starrocks 真实 MR 场景验算：9 行的 FE 配置改动 → 高，226 行的测试与构建 → 低。 |
| ATT-05 | 评估结果必须随旅程产物落盘并透传到视图与界面 | 功能 | P0 | ✅ 已覆盖 | `app/test/module_attention_test.js` | 评估必须在**生成阶段**做，因为 diff 原文（diffText）只在那时存在于内存里，落盘产物不含；查看阶段调 /api/diff 拿不到 diffText（实测 0/65）。链路上有两个易丢点：① journey.normalizeJourney 写入 m.attention；② journeyView 的 buildModule 重建对象时要带上 attention（曾因只挑 id/name/summary/hunks/nodes 而丢失）。用例锁住「视图层 modules[].attention 必须存在且含 volume/impact/complexity 三段」。 |
| ATT-07 | 总览页点走读步骤：原地弹窗看「改动/说明/流程图」，不再跳回 Diff | 功能 | P0 | ✅ 已覆盖 | `tests/ui/u20-journey-overview.js` | 用户原话：「点了界面跳到 diff，然后想回总览得重新点一遍」。原来点一下 location.href 把**总览页自己**导航成主界面，用户想继续下一步得重新点「完整总览」、重新找模块，而且每点一次多一个标签页。现在三块内容都在弹窗里给全，看源码也在弹窗内展开。数据来自 GET /api/store/hunk（一次拉齐 hunk/context/flowchart）。用例锁住：URL 仍在总览页、弹窗打开的是被点那一步、三个页签都有内容、Esc 关闭后仍能接着看下一步。 |
| ATT-09 | 弹窗「AI 说明」页签复用说明卡能力（正文/追问/继续追问），追问与 Diff 视图同源 | 功能 | P0 | ✅ 已覆盖 | `tests/ui/u20-journey-overview.js` | 用户原话：「说明卡的追问能力也要有，并且需要和 diff 视图里的内容要同步，不同地方的追问都要在两边展示」。做法不是复制说明卡 DOM，而是复用同一份数据：追问记录来自产物 store.threads[hunkId]——主界面追问（POST /api/ask）也写这里，所以两边天然是同一份，任一边新增另一边重开就看到。实测：某处已有 9 条追问，弹窗打开后全部展示。顺带修一处真实不一致：/api/store/hunk 不在访客只读白名单里，未登录（GitLab 深链只读预览）时总览页能看但弹窗全白；已按「与 GET /api/store 同级别的只读接口」加入白名单。 |
| ATT-04 | 复杂度：模板特化 / 并发锁 / 递归 / 单处 ≥200 行 | 功能 | P1 | ✅ 已覆盖 | `app/test/module_attention_test.js` | 标准 §2.3。C=3：template<、std::mutex/lock_guard/unique_lock、std::atomic、condition_variable、std::thread、compare_exchange，或单个 hunk 正式代码 ≥200 行；C=2：template/mutex/atomic/spinlock/volatile 等弱信号；C=1：单处 ≥50 行。测试/文档/构建类文件默认 C=0。 |
| ATT-06 | 界面必须给得出「凭什么」（命中的原始代码行）与评级标准（问号浮层） | 功能 | P1 | ✅ 已覆盖 | `app/test/module_attention_test.js` | 标准 §5「必须附证据」。用户看到「影响面：改了全局默认值」时，必须能核对到 Config.java:308 那行原文，否则又是一句空话。界面三处一致性要求：① 中央区详情给三段依据 + 命中的原始代码行；② 右侧证据栏给精简版（同一份数字）；③ 问号浮层给完整判定规则，hover 与键盘聚焦都要能打开，且浮层必须完整留在视口内（曾实测证据栏 340px 浮层被右侧裁掉）。全站措辞统一为「关注等级」——平台不编译不执行，不能暗示「代码有缺陷」。 |
| ATT-08 | 弹窗 diff 默认展示改动所在的完整函数，可上下展开，焦点定位到改动行 | 功能 | P1 | ✅ 已覆盖 | `app/test/journey_func_range_test.js` | 用户原话：「diff 代码要多展示一点，默认一个函数吧……可以展开上下更多代码，打开焦点默认在改动的位置」。实现在前端识别函数边界（hdFuncRange）：C++ 带空行/注释/模板头的声明、Python 缩进式都能认；认不出时给有限窗口（±20 行），**绝不把整份文件铺出来**（实测一开始铺了 458 行）。上下展开走 /api/code 的 mode=full + from/to + hasBefore/hasAfter。 |

## 工具设置（2 条：✅2 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| CLI-01 | 只选客户端即可试跑，CLI 明确认证失败时丢弃部分正文 | 功能 | P0 | ✅ 已覆盖 | `app/test/agent_preset_default_test.js` | 随包桥接实际启动模拟 CLI，检查其端点与 cwd，覆盖整条诊断、正常引用、部分失败、桥接口令和旧主条目的迁移。 |
| CLI-02 | 显式配置默认客户端、取消、回显与独立复核方 | 功能 | P0 | ✅ 已覆盖 | `tests/ui/u15-agent-env-fields.js` | u15 点击空池配置、普通添加、编辑、取消及保存，检查请求、回显、默认关闭与复核选择。 |

## AI 评审与走读（8 条：✅8 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| OPT-Q1 | CLI 检查与仲裁提示词、空发现及普通追问 | 准确性 | P1 | ✅ 已覆盖 | `app/test/agent_preset_default_test.js` | 已编写回归用例，待本机执行。 |
| OPT-Q2 | 有无勘察的五段说明、证据校验与择优 | 准确性 | P1 | ✅ 已覆盖 | `tests/checks/c54-explain-survey.js`<br>`app/test/explainer_parse_test.js` | 已编写回归用例，待本机执行。 |
| OPT-Q3 | webhook 规划失败和单侧空计划的实际范围 | 健壮性 | P1 | ✅ 已覆盖 | `app/test/gitlab_p1_test.js`<br>`app/test/incremental_regen_test.js` | 已编写回归用例，待本机执行。 |
| OPT-Q4 | 新候选字段与历史处置、复核记录 | 兼容 | P1 | ✅ 已覆盖 | `app/test/findings_fail_test.js`<br>`app/test/agent_preset_default_test.js` | 已编写回归用例，待本机执行。 |
| OPT-Q5 | 按有效导语统计阶段进度及缺失重跑 | 准确性 | P1 | ✅ 已覆盖 | `app/test/journey_test.js`<br>`app/test/ui_journey_degrade.js` | 已编写回归用例，待本机执行。 |
| OPT-Q6 | 自动复核只使用本轮新发现 | 功能 | P1 | ✅ 已覆盖 | `app/test/findings_fail_test.js` | 已编写回归用例，待本机执行。 |
| OPT-Q7 | 知识库分支和开关控制提示、索引与落盘 | 准确性 | P1 | ✅ 已覆盖 | `app/test/findings_fail_test.js` | 已编写回归用例，待本机执行。 |
| OPT-Q8 | 完整覆盖、分类保留及人工顺序恢复 | 兼容 | P1 | ✅ 已覆盖 | `app/test/journey_test.js` | 已编写回归用例，待本机执行。 |

## 代码走读评级（5 条：✅5 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| RATING-M3 | 九条款、两维取低、十闸门、证据完整性、归档、只读标准、权限、报告及脱敏邮件预览 | 准确性与兼容 | P0 | ✅ 已覆盖 | `tests/checks/c68-rating.js` | 已编写；待本机执行。checks 组自动发现。 |
| RATING-M4 | 评级标准、抽屉生成与查看、快照评级卡、邮件预览与归档报告入口 | 功能 | P0 | ✅ 已覆盖 | `app/test/ui_rating.js`<br>`tests/ui/u5-controls.js` | 隔离 MR 产物与 viewer/developer 会话。覆盖条款与证据、major 封顶、不可评级、历史切换、邮件复制、归档章节及错误重试。已编写，待本机执行。 |
| RATING-P1A | 多模板不可变发布、项目与实例绑定、独立领域条款、评论确认撤销和审计 | 功能与兼容 | P1 | ✅ 已覆盖 | `tests/checks/c68-rating.js`<br>`app/test/ui_rating.js`<br>`tests/checks/c6-wiring.js` | 已编写，待本机执行。覆盖无效模板、失效绑定、旧快照、G01/G05、真实角色与评论证据去重。 |
| RATING-P1B-CAL | 人工标注校准与已知变异自检 | 准确性 | P1 | ✅ 已覆盖 | `tests/checks/c70-rating-calibration.js` | 18 个案例和单个已知变异自检已编写。完整六变异试点单独手动运行，结果待验证。 |
| RATING-P1B-MAIL | 冻结邮件投递、设置与权限、部分失败和幂等重试 | 安全与功能 | P1 | ✅ 已覆盖 | `tests/checks/c69-rating-mail.js`<br>`app/test/ui_rating.js`<br>`tests/ui/u5-controls.js` | 已编写，待本机执行。涵盖隐式 TLS、STARTTLS、认证与证书、回执未知、历史版本、审计与运行日志脱敏。 |

## P0 缺口（阻断发版）

当前没有 P0 缺口。

### P0 部分覆盖（不阻断发版，但需要知情）

没有 P0 条目停在 partial。

## 清单校验

- **提示**（不影响发版，但建议核对）：
  - EX-02：type 不在约定集合内（易用性）
  - UI-18：type 不在约定集合内（修复）
  - UI-19：type 不在约定集合内（修复）
  - AG-01：type 不在约定集合内（修复）
  - AI-PARSE-01：type 不在约定集合内（修复）
  - AI-FIND-02：type 不在约定集合内（修复）
  - CTX-01：type 不在约定集合内（修复）
  - CARD-01：type 不在约定集合内（修复）
  - FND-14：type 不在约定集合内（修复）
  - AG-02：type 不在约定集合内（修复）
  - FIND-ACT：type 不在约定集合内（修复）
  - INTENT-SCOPE：type 不在约定集合内（修复）
  - AI-EXPLAIN-TRACE：type 不在约定集合内（正确性）
  - GL-15：type 不在约定集合内（正确性）
  - TS-06：type 不在约定集合内（可靠性）
  - UI-JR-01：type 不在约定集合内（形态）
  - UI-CARD-01：type 不在约定集合内（形态）
  - GL-P0-01：type 不在约定集合内（安全与行为）
  - GL-P0-02：type 不在约定集合内（安全与行为）
  - GL-P0-03：type 不在约定集合内（安全与行为）
  - GL-P0-04：type 不在约定集合内（安全与行为）
  - GL-P1-05：type 不在约定集合内（功能与行为）
  - GL-P1-06：type 不在约定集合内（功能与行为）
  - GL-P1-07：type 不在约定集合内（功能与行为）
  - GL-P1-08：type 不在约定集合内（功能与行为）
  - GL-P1-09：type 不在约定集合内（功能与行为）
  - GL-P1-10：type 不在约定集合内（功能与行为）
  - GL-P1-11：type 不在约定集合内（功能与行为）
  - RATING-M3：type 不在约定集合内（准确性与兼容）
  - RATING-P1A：type 不在约定集合内（功能与兼容）
  - RATING-P1B-MAIL：type 不在约定集合内（安全与功能）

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


### GitLab 评审 P0 01–04（2026-12-10）

- GL-P0-01 由 P0 UI 与安全用例核对行绑定、迟到响应、确认目标和按 key 打开的 diff。c47 验证删除后的历史仍可读，回写返回 502。
- GL-P0-02 覆盖预览、候选 URL 歧义、迁址与新服务。c63 核对拒绝请求后的队列记录，c67 A08 核对仅启用一个实例时的历史归属。
- GL-P0-03 由 P0 安全用例和 c16 使用合成凭据检查敏感操作元数据、普通日志字段、运行日志文件及审计。
- GL-P0-04 由 P0 安全用例、c3 和 c36 核对只读深链、认领权限和收尾权限。HTTP 收尾要求 admin 或 owner，内部任务通过函数回调收尾。

以上用例仅已编写，**本轮未执行**。现场仍需验证三套同号 MR、浏览器切换/停用/删除、匿名深链数据目录不变，以及配置迁址后的 webhook Secret Token 更新。

### GitLab 评审 P1 05–11

GL-P1-05 至 GL-P1-11 的用例分别登记在 `coverage.json`。服务端用例覆盖认证、诊断、局部补发、父子任务终态写入顺序、同一事件重投及三套实例的同号 MR。界面用例覆盖草稿输入、字段定位、组合修复入口、读取失败重试及历史快照。两份用例已接入 `run-all.js`，本轮未执行。

### AI 评审与走读快赢 Q1–Q8

下表用例已登记在 `coverage.json`，本轮未执行。页首汇总沿用上次生成的快照。

| 编号 | 验收内容 | 本机用例 |
| --- | --- | --- |
| Q1 | CLI 检查与仲裁提示词、空发现及普通追问 | `app/test/agent_preset_default_test.js` |
| Q2 | 有无勘察的五段说明、证据校验与择优 | `tests/checks/c54-explain-survey.js`、`app/test/explainer_parse_test.js` |
| Q3 | webhook 规划失败和单侧空计划的实际范围 | `app/test/gitlab_p1_test.js`、`app/test/incremental_regen_test.js` |
| Q4 | 新候选字段与历史处置、复核记录 | `app/test/findings_fail_test.js`、`app/test/agent_preset_default_test.js` |
| Q5 | 按有效导语统计阶段进度及缺失重跑 | `app/test/journey_test.js`、`app/test/ui_journey_degrade.js` |
| Q6 | 自动复核只使用本轮新发现 | `app/test/findings_fail_test.js` |
| Q7 | 知识库分支和开关控制提示、索引与落盘 | `app/test/findings_fail_test.js` |
| Q8 | 完整覆盖、分类保留及人工顺序恢复 | `app/test/journey_test.js` |

### 代码走读评级 P0（M3）

| 编号 | 核验内容 | 本机用例 |
| --- | --- | --- |
| RATING-M3 | 两核心维度 4×4、逐级条款、G01–G10、正式问题与候选、独立设计文档、可信度及零分母、输入指纹、五份历史、角色与产物可见性、并发写入、Markdown / HTML 和脱敏邮件预览 | `tests/checks/c68-rating.js` |

专项用例已编写，待本机执行。`tests/run-all.js` 的 checks 组自动发现该文件。

### 代码走读评级 P0（M4 前端）

| 编号 | 浏览器核验内容 | 本机用例 |
| --- | --- | --- |
| RATING-M4 | viewer 只读标准与查看权限、developer 生成与重试、major 封顶的条款和证据、不可评级时保留风险、历史快照与标准版本、邮件预览和复制、报告中心归档 HTML 顶部评级章节 | `app/test/ui_rating.js`、`tests/ui/u5-controls.js` |

用例已编写，待本机执行。`tests/run-all.js` 的 UI 组自动发现该文件。

### 代码走读评级 P1-A

| 标识 | 验收范围 | 用例 |
| --- | --- | --- |
| RATING-P1A | 草稿校验、不可变发布、项目及实例绑定与回退、失效绑定拒绝生成、旧快照、领域证据缺口、G01/G05、评论确认的权限、证据去重和撤销审计 | `tests/checks/c68-rating.js` |
| RATING-P1A 界面 | 管理员编辑、预览、发布、绑定与审计；查看者切版与绑定来源、快照锁定和领域卡；评论确认、原文报错与撤销 | `app/test/ui_rating.js` |
| RATING-P1A 接线 | 八个独立精确路由与角色映射，沿用设置、标准页和评论区遮罩 | `tests/checks/c6-wiring.js`、`tests/ui/u5-controls.js` |

本轮用例仅编写，待本机执行。模板编辑、版本选择和线程操作的动态控件由上述浏览器用例实际操作。

### 代码走读评级 P1-B

| ID | 范围 | 用例 |
| --- | --- | --- |
| RATING-P1B-MAIL | SMTP 命令、TLS 证书、认证、超时、历史快照正文、部分拒收、重复重试、未知回执、权限与脱敏 | `tests/checks/c69-rating-mail.js`、`app/test/ui_rating.js`、`tests/ui/u5-controls.js` |
| RATING-P1B-CAL | 18 个标注案例，逐维、总体、闸门、可信度、版本；已知取高变异自检 | `tests/checks/c70-rating-calibration.js` |

以上用例已编写，执行结果待本机验证。六项完整变异仅供手动试点，见 [案例与运行说明](rating-calibration/README.md)。
