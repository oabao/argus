# 功能覆盖清单（人读版）

> 本文件由 `tests/coverage-report.js` 从 `tests/coverage.json` 生成，**不要手改**。
> 改清单 = 改 `coverage.json`，然后跑 `node tests/coverage-report.js`。

这份清单回答一个问题：**产品对用户承诺的每件事，是否都有一条能跑的用例**。
条目既包括功能接口，也包括 UI 布局与「数字/口径是否正确」——后两类最容易在改动中被悄悄破坏。

## 总览

- 条目总数：**252**
- 已覆盖 ✅ 251（100%） · 部分 ⚠️ 1 · 缺口 ❌ 0 · 人工 🔧 0
- P0 条目 95 条：可跑 95 条（其中 ⚠️ 部分覆盖 **0** 条）、**P0 缺口 0 条**（阻断发版，见文末）
  注意：「P0 缺口 0」不等于「P0 全绿」——`run-all.js` 的 `p0Gaps` 只数「没有可用 cases」的条目，partial 不算缺口，但也没全验。
- 按 `run-all.js` 的口径（cases 非空、文件存在、**且至少一条属于「发版时真会跑」的集合**）：可跑 252 条，不可跑 0 条（其中部分覆盖 1 条）——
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
| 功能 | 103 | 102 | 1 | 0 | 0 | 0 |
| UI布局 | 30 | 30 | 0 | 0 | 0 | 0 |
| 准确性 | 46 | 46 | 0 | 0 | 0 | 0 |
| 健壮性 | 32 | 32 | 0 | 0 | 0 | 0 |
| 安全 | 25 | 25 | 0 | 0 | 0 | 0 |
| 兼容 | 3 | 3 | 0 | 0 | 0 | 0 |
| 发布 | 7 | 7 | 0 | 0 | 0 | 0 |
| **合计** | 252 | 251 | 1 | 0 | 0 | 0 |

## 按区域

| 区域 | 条目 | ✅ | ⚠️ | ❌ | 🔧 | P0 缺口 |
| --- | --- | --- | --- | --- | --- | --- |
| 仓库接入 | 12 | 12 | 0 | 0 | 0 | 0 |
| 走读视图 | 15 | 15 | 0 | 0 | 0 | 0 |
| AI 说明 | 25 | 24 | 1 | 0 | 0 | 0 |
| 改动流程图 | 11 | 11 | 0 | 0 | 0 | 0 |
| AI 评审发现 | 19 | 19 | 0 | 0 | 0 | 0 |
| 走读旅程 | 15 | 15 | 0 | 0 | 0 | 0 |
| 协作 | 7 | 7 | 0 | 0 | 0 | 0 |
| 知识库 | 8 | 8 | 0 | 0 | 0 | 0 |
| 规则库 | 2 | 2 | 0 | 0 | 0 | 0 |
| GitLab | 6 | 6 | 0 | 0 | 0 | 0 |
| 报告 | 9 | 9 | 0 | 0 | 0 | 0 |
| 团队与权限 | 17 | 17 | 0 | 0 | 0 | 0 |
| 数据与部署 | 10 | 10 | 0 | 0 | 0 | 0 |
| 评测台 | 5 | 5 | 0 | 0 | 0 | 0 |
| UI 布局 | 29 | 29 | 0 | 0 | 0 | 0 |
| 准确性 | 19 | 19 | 0 | 0 | 0 | 0 |
| 健壮性 | 9 | 9 | 0 | 0 | 0 | 0 |
| 安全 | 7 | 7 | 0 | 0 | 0 | 0 |
| 发布 | 6 | 6 | 0 | 0 | 0 | 0 |
| 守卫 | 3 | 3 | 0 | 0 | 0 | 0 |
| 接线与资产 | 7 | 7 | 0 | 0 | 0 | 0 |
| 文档一致性 | 6 | 6 | 0 | 0 | 0 | 0 |
| 组合覆盖 | 3 | 3 | 0 | 0 | 0 | 0 |
| 本地 agent 桥接 | 2 | 2 | 0 | 0 | 0 | 0 |

## 仓库接入（12 条：✅12 ⚠️0 ❌0 🔧0）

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
| HIST-02 | 历史记录刷新后仍在；删除一条不影响另一条 | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u3-history.js` |  |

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

## AI 说明（25 条：✅24 ⚠️1 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| AI-PARSE-01 | 从模型/agent 回答里抽 JSON：容忍工具调用轨迹里的花括号、代码围栏、多对象与截断 | 修复 | P0 | ✅ 已覆盖 | `app/test/extractjson_test.js`<br>`app/test/journey_test.js` | 线上事故：原实现取「第一个 { 到最后一个 }」，而 agent 回答会混出 [Claude Code] Bash：find … {} 之类轨迹 → 恒为 null → 走读旅程「填肉每批 0 处」「逐处导语全部缺失」，模型其实答得完整。改为围栏优先 + 括号配对扫描取最大可解析对象；整段是数组时返回 null（契约只认对象）。extractjson_test 10 条含事故原文；journey_test 34 条保持绿；填肉 0 处时进度日志会写出原因（非法 JSON / hunkId 被改写）。 |
| EXP-01 | 模型直连 / 本地 agent 两种模式与来源标注 | 功能 | P0 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| EXP-02 | 成本预估 + 高成本二次确认 + 服务端复核 | 功能 | P0 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| EXP-03 | 生成范围：只补缺失 / 全部重算 / 仅此文件 | 功能 | P0 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| EXP-04 | 锚点增量：内容不变则复用，变则重生成 | 准确性 | P0 | ✅ 已覆盖 | `app/test/stale_test.js` |  |
| EXP-05 | 断点续跑：取消/重启后只补剩余 | 健壮性 | P0 | ✅ 已覆盖 | `app/test/job_background_test.js` |  |
| EXP-09 | 生成过程中已完成的说明能当场看到 | 功能 | P0 | ✅ 已覆盖 | `app/test/ui_live_progress.js` |  |
| EXP-10 | 勾「用知识库」时生成不炸且分支对齐生效 | 健壮性 | P0 | ✅ 已覆盖 | `app/test/findings_fail_test.js` | v2.15.16 事故：payload 越界 |
| EXP-11 | 文件过滤：跳过目录 / 跳过非代码文档，说明与检查同口径、按仓库记忆 | 功能 | P0 | ✅ 已覆盖 | `tests/matrix/m1-shape-matrix.js`<br>`app/test/filter_test.js`<br>`app/test/ui_skipdir.js` | m1 用「过滤矩阵仓库」（docs/ 下 .py+.md、docs 外非代码文件）把四组开关拆开验：不开/只开 skipDirs/只开 skipNonCode/全开，每组三层证据（任务标签、进度播报「按过滤规则跳过 N 个文件（目录过滤 x、非代码文档 y）」、产物 hunk 集合）；N 只算被规则跳过的文件数、两条规则同时命中只算 1 次。同口径：假模型录制入参，说明与检查送进模型的**文件集合与 hunk 集合分别相等**，被过滤文件一次没进模型，两侧播报一字不差。口径备忘：.md 被 pathfilter 归为非代码（与 03-AI说明 一致），per-repo 记忆在浏览器 localStorage，服务端只有全局默认——纯前端回填归 ui_skipdir |
| EXP-16 | 停止语义：当前文件跑完再停、已生成保留、可按「只补缺失」续跑 | 功能 | P0 | ✅ 已覆盖 | `app/test/ui_live_progress.js`<br>`app/test/job_background_test.js` |  |
| EXP-19 | agent 读的必须是目标提交：工作区 / 临时 worktree / 建不出来如实告知 | 准确性 | P0 | ✅ 已覆盖 | `app/test/worktree_test.js` |  |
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
| VER-01 | 说明的多版本：编辑/重新生成/保存为正式说明都追加版本，默认最新、历史只读、可恢复（老产物自动折 v1） | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c18-versions.js` | 只追加不覆盖：note/edit 追加 manual 版本；note/version 只切「当前查看」（历史不动）；note/restore 把老版本复制成新版本（via=restore）；同内容重复保存不刷版本号；/api/hunk/keep 与生成/重新生成走同一套 appendNoteVersion（explainer._mergeSave 已改）。老产物（只有 body）由 contract.ensureStoreShape → core/versions.ensureStoreVersions 在读取路径自动折成 v1，不改写磁盘。c18 断言 16 条（含 version 越界 400、viewer 403）。 |
| ASKHIST-01 | 追问带上多少轮历史可配置（settings.askHistoryMax：默认 6、非法回落 6、上限 20，/api/ask 与 /api/sel-ask 同口径） | 功能 | P2 | ✅ 已覆盖 | `tests/checks/c19-ask-history.js` | TDD 五步产出：先写用例（只动 tests/）→ 人工确认冻结 → 跑红（5/10 失败）→ agent 生成实现（只动 app/src/http/api.js）→ 跑绿（52 组 0 失败）。实现为 askHistoryMaxOf(llm)：Number 解析失败/小于 1 回落 6，上限 20。跑绿时曾被 g3 守卫拦下（静默 catch），回喂后补了 silent-ok 注释。 |
| EXP-14 | 复用本地 agent 会话：换提交自动换会话 / 24h / 10 次 / 加锁 / 失败退回 | 功能 | P2 | ⚠️ 部分 | `tests/checks/c10-ops.js` | c10-ops 已覆盖本仓库内的全部判据：开关可保存回读、engine/agent.js 真的消费 agentSessionReuse（不是死开关）、24h 与 10 次两个失效上限、换提交（sessionKey 变）换会话、sessionLocks 加锁。**剩下的「桥接把 sessionId 落成 CLI 的 --resume」不在本仓库**——那段跑在 local-agent 桥接服务（8790 端口，独立部署，~/.gde-agent/config.json）里，需要真实 agent CLI 才能验，所以保持 P2 部分覆盖：这是仓库边界，不是没写用例。 |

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

## AI 评审发现（19 条：✅19 ⚠️0 ❌0 🔧0）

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
| AI-FIND-02 | 发现「依据」的长度契约：上限 600 字符，超长截断必须留痕（末尾 … + 界面提示），不静默切半句 | 修复 | P1 | ✅ 已覆盖 | `app/test/diffparse_test.js` | 线上反馈：发现详情的「原始依据」停在「…明确写『等」，用户以为界面没渲染完。根因是契约层 evidence 按 200 字符 cleanStr 硬切、不加省略号。修法：新增 cleanText（截断补 …），evidence 上限 600、提示词口径 200→300 字（给模型留超写空间）；description/suggestion/title 同样改为留痕截断；界面在依据以 … 结尾时显示「依据超长，已截断（悬停可看全部）」并加 title。diffparse_test 断言：300 字完整保留、900 字截到 600 且以 … 结尾。 |
| FND-03 | 跨评审器合并 + detectedBy 共识标注 + LLM 仲裁 | 功能 | P1 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| FND-08 | 副模型可单独测连（主模型通 ≠ 副模型可用） | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | c9 实跑：POST /api/llm/test 带 testTarget=reviewModel + reviewModelId → ok=true（主模型通不代表副模型可用，这条单独测副模型） |
| FND-09 | 大文件自动分批（每批 2 处改动）避免输出截断漏评 | 健壮性 | P1 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | 单文件 5 处改动 → 拆成多批调用（实测 6 次请求 ≥2），不是一次塞爆 |
| FND-13 | 评审策略段控三档：「本地 agent」档仅在开启 agent 时出现 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u7-gaps.js` | 按钮 display:none 的逻辑无断言；属权限/配置态可见性 |
| VER-02 | 检查发现的版本：编辑标题/说明/依据追加版本、可切历史只读、可恢复；重查按标题续链 | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c18-versions.js` | finding/edit 只允许改 title/description/evidence/suggestion（严重度/分类属模型结论不动），追加 manual 版本；finding/version、finding/restore 同说明口径；序号越界 400（列表刷新后不会改错条目）。重查时 mergeFindingList 按「标题归一化」把新旧发现对上，同一问题续链、新问题从 v1 起。权限：说明编辑 developer（与追问同），发现编辑 reviewer（与处置同）—— c18 覆盖 developer 可改说明但改发现 403、viewer 改说明 403。 |
| FND-12 | LLM 仲裁：近似重复交主模型终审、失败回退确定性合并不丢发现 | 功能 | P2 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | 仲裁关：提示词无仲裁要求；仲裁开 + 并行两评审器 → 调用数从 2 增到 ≥3（真的多发了合并请求） |

## 走读旅程（15 条：✅15 ⚠️0 ❌0 🔧0）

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
| JR-10 | 已读三态（白/黄/绿）+ 节点右侧评论数 | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u10-journey-gaps.js`<br>`app/test/ui_journey.js` | u10：节点右侧评论数按接口真实条数显示（1 条显示 💬1、2 条显示 💬2、无评论不显示徽章而不是虚报 0）；三态底色实测互不相同（白 rgb(255,255,255) / 黄 rgb(251,243,221) / 绿 rgb(230,252,245)），点 ✓ → confirmed、点节点 → visited、取消 ✓ 回 visited；点完之后 /api/journey 的 visited/confirmed 与界面高亮逐一一致 |
| JR-11 | 抽屉键盘：↑↓ 换步 / Enter 打开当前处 / Esc 收起，一次只关一层 | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u10-journey-gaps.js`<br>`app/test/ui_journey.js` | u10：↑↓ 换步时底部步号 ±1、.on 高亮同步、并且 diff 真的跳到该步 hunk（不只是改高亮）；焦点在抽屉内时 Enter 打开当前这一处；「说明卡（上层）+ 抽屉（下层）」同时打开时，第 1 次 Esc 只关卡片、抽屉仍在，第 2 次 Esc 才收抽屉 |
| JR-12 | 位置记忆：步数/缩放/筛选/滚动；开说明卡收起、关闭后回原位 | 功能 | P1 | ✅ 已覆盖 | `tests/ui/u10-journey-gaps.js`<br>`app/test/ui_journey.js` | u10：缩到 80% + 只看业务代码 + 停在第 3 步 + 正文滚到 90px，点改动行开说明卡 → 抽屉自动收起；Esc 关卡后抽屉自动回来且步号/高亮/缩放/筛选/滚动位置全部保持（90→90，±6）；localStorage crv_jr_<key> 里 open/cur/tier/kind/scrollTop 均落盘 |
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

## 团队与权限（17 条：✅17 ⚠️0 ❌0 🔧0）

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
| AUTH-07 | 用户管理：创建（显示名可选）/ 改角色 / 重置密码只展示一次 / 停用 / 删除 | 功能 | P1 | ✅ 已覆盖 | `tests/checks/c14-auth-behavior.js`<br>`app/test/security_test.js` | c14 逐行为验收（106 条）：创建（显示名可选→回退用户名、重名 400+USERNAME_TAKEN、弱口令/非法名/未知角色 400、admin 不能建 admin）；改角色（提升后目标用户 /api/auth/me 立刻生效，reviewer 专属写接口 403→200，降级后回到 403）；重置密码（响应/列表/users.json 三处均无明文，新口令 200、旧口令 401，前端用 genRandomPassword+prompt 只显示一次，另有 2 条静态契约防回退）；停用/启用（停用后登录 401、旧 cookie 401/403，启用后恢复，不能停用自己）；删除（列表消失、cookie 立即失效、不能删自己/不能删 owner/删不存在 400）；三个写接口 × 五角色矩阵 15 条。越权红线 14 条每条三层判据：必须恰好 403 + code=FORBIDDEN + 文案点明需要所有者，且**核对落盘**（原口令仍能登录、passHash 未改写、role 未被降级）——只判返回码会被「拒绝但已写盘」骗过去 |
| AUTH-10 | cookieName 自定义；旧名 crv_token 只读兼容 | 兼容 | P1 | ✅ 已覆盖 | `tests/checks/c14-auth-behavior.js`<br>`app/test/multi_instance_auth_test.js` | c14：cookieName: my_token → Set-Cookie 名恰为 my_token（不带端口后缀）、同名会话可用、伪造值 401；旧名 crv_token 按实现只读兼容（同 token 放旧名 200，端口后缀名 401，且不会回写旧名 Set-Cookie）；退出登录清的是自定义名；多实例互不串（A 的 token 在 B 上 401；B 配 other_token 时 my_token 请求 401）；未配 cookieName 的实例仍用 crv_token_<port> |
| AUTHZ-05 | 评测台双门禁：非 owner 403，benchEnabled=false 时 owner 也 403 | 安全 | P1 | ✅ 已覆盖 | `tests/checks/c3-authz.js` |  |
| AUTHZ-06 | 旅程接口：读归 viewer，写（generate/order/progress）归 developer | 安全 | P1 | ✅ 已覆盖 | `tests/checks/c3-authz.js` |  |
| AUTHZ-07 | 同一套界面在五个角色下的入口可见性（用户管理/评测台/报告中心） | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u6-signup.js` |  |
| AUTH-09 | 预置所有者 auth.owner 跳过引导；auth.enabled:false 免登录 | 功能 | P2 | ✅ 已覆盖 | `tests/checks/c14-auth-behavior.js`<br>`tests/checks/c3-authz.js`<br>`app/test/e2e_smoke.js` | c14：① 免登录模式 auth.enabled:false —— /api/auth/config 三个标记全 false、匿名 /api/auth/me 200 且 role=owner、admin 级与 reviewer 级写接口都不被 403、/api/users/list 回 enabled:false + 空表、三个用户管理写接口整体关闭（400 + 文案含「免登录模式」，且 users.json 未被创建）；② 预置所有者 auth.owner —— needSetup=false（跳过引导）、启动即写好 users.json（1 个 owner、displayName=所有者）、不走引导直接登录 200 role=owner、owner 权限真实可用（能再建 owner）、第二个注册者被拒、config 不泄漏预置口令 |

## 数据与部署（10 条：✅10 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| DATA-07 | 站点目录不得指向 app/public 之内（init 校验） | 安全 | P0 | ✅ 已覆盖 | `app/test/security_test.js` |  |
| LOG-02 | 后台运行日志的权限与保留：仅 owner 可读/改配置/下载；保留天数默认 1 天且越界被拒 | 安全 | P0 | ✅ 已覆盖 | `tests/checks/c16-runlog.js` | 日志含 prompt 与源码片段 → developer/admin 读、改配置、下载一律 403，未登录 401；retentionDays=0 或 99 返回 400（不静默改值）；5 天前的文件在剪枝后确实消失、当天文件保留；/logs.html 页面与 logs.js 可达。 |
| DATA-01 | 站点工作目录热切换 + 数据布局 | 功能 | P1 | ✅ 已覆盖 | `app/test/run_tests.js` |  |
| DATA-02 | v1 数据目录直接可用（锚点一致） | 兼容 | P1 | ✅ 已覆盖 | `app/test/consistency_test.js` |  |
| DATA-04 | 启动前自检（Node/git/端口/文件/目录） | 发布 | P1 | ✅ 已覆盖 | `tests/checks/c10-ops.js` | 静态实跑：start.sh/start.bat 存在，且自检覆盖 Node 版本、git、端口、应用文件、--check 模式、失败修复指引 |
| DATA-08 | 数据布局与命名（reviews/flowcharts/kb/kbgit/intents/meta/reports/rules.json/users.json/site.json） | 兼容 | P1 | ✅ 已覆盖 | `tests/checks/c7-gaps.js` | data/ 下 reviews/flowcharts/reports/meta 就位；reviews 按 <16 位 hex>.json 落盘 |
| LOG-01 | 后台运行日志：API 请求/响应、模型调用、本地 agent 调用全部落盘；凭据打码、单条限长、增量游标 | 功能 | P1 | ✅ 已覆盖 | `app/test/runlog_test.js`<br>`tests/checks/c16-runlog.js` | 仅所有者可开可看（/api/logs/* 全部 owner）。默认关闭；一天一个 run-YYYY-MM-DD.jsonl，落盘前递归打码（apiKey/token/Bearer/sk-）并截断到 logFieldMax（默认 4000，标注原长）。runlog_test 10 条覆盖写入/游标/过滤/打码/截断/剪枝/开关/模型成功与失败记账；c16 覆盖「默认关闭→打开→真实请求进日志（含请求体打码与响应体）→since 只回新条目→超长截断」。 |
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

## UI 布局（29 条：✅29 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| CTRL-01 | 135 个按钮逐个：点击有可见反馈且不产生未捕获异常 | UI布局 | P0 | ✅ 已覆盖 | `tests/ui/u5-controls.js` | u5 实跑 659 通过：135 个按钮全部点过；其中 24 个「前置未满足时静默」的按钮登记为已知体验问题（F-01/F-02），修好后需从 KNOWN_SILENT 删除。 |
| CTRL-02 | 危险按钮（删除/清空/重置）必须二次确认，取消后无副作用 | UI布局 | P0 | ✅ 已覆盖 | `tests/ui/u5-controls.js` |  |
| UI-01 | 三档视口（1440/1024/768）关键区块可见且不重叠 | UI布局 | P0 | ✅ 已覆盖 | `tests/ui/u1-layout.js` | u1 实跑 61 通过 / 0 失败 / 3 跳过：每视口 3 条（三区块可见且有面积 / 两两交集面积=0 允许 1px / 主内容区无越界）+ 整页不横向溢出（1440=1440、1024=1024、768=768）。3 条 skip 是无任务时 #jobBar 高 0 的条件跳过 |
| UI-18 | 放大态位置锁：说明卡/划词卡放大后永远居中在视口内，不会被内联坐标顶出屏幕（含隐藏重开、缩窗、Esc 回原位） | 修复 | P0 | ✅ 已覆盖 | `tests/ui/u12-card-expand.js` | 线上事故：放大态用 left:50%+translate(-50%,-50%) 居中时，任何一条路径写入内联 left/top 都会让卡片先移到该坐标再被 translate 拉走半个身位 → 整卡跑到视口左上角外，标题栏（含 ✕ / 收回）不可见，且放大态按设计禁止拖动 → 用户拖不回来也关不掉。修法三条腿：① styles.css 用 inset:0+margin:auto 居中并 !important 锁死位置（不再依赖位移变换）；② 隐藏统一走 hideCard()，隐藏前先收回放大态（划词小按钮压卡片 / 钉住取消后鼠标移开 / 点 ✕ / 仅生成此文件 / 清除记录 / 评论此改动 等 8 处调用点）；③ showCard 与 reanchorCard 在放大态下绝不写内联 left/top。EXP-46/47/48 从结果验：强写脏内联仍居中（120,36 1200×828）、隐藏再叫回 inline 为空、✕ 关闭不残留 expanded。 |
| UI-19 | 常态说明卡（420px 浮层）长正文可滚动，不被 overflow:hidden 裁断 | 修复 | P0 | ✅ 已覆盖 | `tests/ui/u12-card-expand.js` | 线上事故：v2.15.24 为放大态加了 .card-split 骨架，但常态把它写成 display:block —— .card-main 高度变成内容高度，.card-body 的 flex:1 1 auto + overflow:auto 全部失效，且 #card 是 overflow:hidden：长说明既没有滚动条又被一裁到底，用户看到「无法滚动」。修法：常态 .card-split 保持 flex column（min-height:0/min-width:0），放大态显式 flex-direction:row，保证 card→split→main→body 的 flex 高度链完整。u12 EXP-49：塞 30 段正文后 scrollHeight>clientHeight 且滚轮能改 scrollTop，卡片自身溢出为 0。 |
| CTRL-03 | 27 个遮罩/弹窗：可通过入口打开、三种方式关闭、关闭后主区恢复可点 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u5-controls.js` | u5 每条遮罩三类断言：① 能通过真实入口打开且可见有面积；② 背景不可点 = 视口中心被 elementFromPoint().closest(".mask") 判定的**这一层或打开它之前的父弹窗**拦下，且在它自己矩形内取点命中非零（父子流程允许、别的遮罩插进来算失败）；③ 三种关闭（右上 × / Esc / 点遮罩空洞）都能关，关掉后主区中心不再落在任何 .mask 内。非模态抽屉（jrDrawer）单列：判「不覆盖文件树/差异区」而不是「有遮罩拦住」。登录/站点目录两个设计上不许关的如实跳过。原 Q-03 的两处误报根因（drawer 非模态、treeMask 中心命中父弹窗行）已修，豁免正则已删 |
| CTRL-04 | 79 个输入框/下拉：有提示或 label、密码不明文、越界值有提示 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u5-controls.js` |  |
| CTRL-05 | 空状态不塌：未加载差异/无说明/旅程空/报告空/知识库空 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u5-controls.js` |  |
| CTRL-06 | 页脚贴可视区底部（1440/768，长 diff 滚到底仍贴底） | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u5-controls.js` |  |
| CTRL-08 | 长列表（100+ 条）在弹窗内滚动，不撑破弹窗且按钮可点 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u5-controls.js`<br>`tests/ui/u9-view-gaps.js` | u5 按 c4 的 writeStore 办法在当前评审 key 上重写 120 条发现（不是「注入 120 条产物」这种无效手法），再打开发现清单：断言列表行数 = 120、弹窗不越出视口（CSS max-height 生效，实测 modal 上下边在视口内）、内部有可滚容器且 scrollHeight-clientHeight>0、滚到底后弹窗骨架上的按钮仍在视口内可点。原 Q-02 的「rows=0 注入未生效」已修，豁免正则已删 |
| CTRL-09 | 窄屏（≤768）抽屉为底部浮层 + 遮罩；宽屏无遮罩 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u5-controls.js`<br>`tests/ui/u11-layering-combos.js` | u5 在 1440/768/720/390 四档实测抽屉形态：任何宽度都无遮罩层、不覆盖文件树与差异区；>900 是右侧 440px 粘性非模态栏（右缘贴视口右缘），≤900（含 768）是 position:static 的整宽区块、跟在 diff 下方随页面滚，只要求首屏露出一截；每档都断言有面积的按钮全部命中自身（390 因滚动裁剪改用「几何中心在抽屉矩形内 + 收起按钮真实点击生效」两条）。断点原为 720（768 落在断点外 → diff 只剩 40px、抽屉越界 12px），v2.15.23 已抬到 900，文档 04/13 同步 |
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
| ACCU-04 | 成本估算与实际口径一致（token/价格/×N） | 准确性 | P1 | ✅ 已覆盖 | `app/test/diffparse_test.js`<br>`tests/ui/u2-accuracy.js` | diffparse 测 token/价格/skipped 不计费；u2 测「全部重算 4/6」与「仅补缺失 3/5」两个 scope 的文件数/改动处（file 粒度口径） |
| ACCU-08 | 评论区 badge = 线程数（含 AI 草稿）；面板统计与顶栏一致 | 准确性 | P1 | ✅ 已覆盖 | `tests/ui/u2-accuracy.js` | 注入 3 条评论 / 2 个线程，顶栏徽章 == comments.threads=2（按线程数，不是按条数 3） |
| ACCU-09 | 旅程「第 N/M 步」「已确认 x/y」与节点数一致，已确认不超总数 | 准确性 | P1 | ✅ 已覆盖 | `app/test/ui_journey.js`<br>`tests/ui/u2-accuracy.js` | 「已确认 x/y」的 y == order.length、x == 后端 progress.confirmed 条数；点 ✓ 后 1/6、再点取消回 0/6，节点 .confirmed 视觉同步 |
| ACCU-10 | 并行模式成本 ×N 的 N = 实际评审器数（主模型 + 副模型 + agent） | 准确性 | P1 | ✅ 已覆盖 | `tests/checks/c9-gaps.js` | estimate：单模型不带 ×N；并行（主+1 副）priceNote 含「多模型并行 ×2」 |
| ACCU-12 | 排序稳定：同严重度不乱序 / 报告按归档时间倒序 / 分支按提交时间倒序 | 准确性 | P1 | ✅ 已覆盖 | `tests/ui/u10-journey-gaps.js` | u10：① 发现清单严重度分区单调（阻塞→严重→一般→提示），同严重度保持产物里的原始顺序（M1→M2→M3，不重排不反转），关掉重开渲染顺序一致，点严重度筛选再清除顺序仍一致；② 报告中心隔 1.1s 归档两份，/api/reports 按 createdAt 倒序且界面 .report-item 顺序 == 接口顺序 |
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

## 组合覆盖（3 条：✅3 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| PAIR-01 | 任意两因素（知识库×过滤×评审模式×旅程×角色）的每种搭配至少出现一次 | 健壮性 | P0 | ✅ 已覆盖 | `tests/matrix/m3-pairwise.js` | m3 pairwise 9 组 / 全排列 96 组，后端组合全绿；UI 组合 16 组显式跳过（单项已由 u1/u5 覆盖）。 |
| PAIR-02 | 旅程 × 过滤 × 知识库交叉：节点集合 == 过滤后改动集合 | 准确性 | P0 | ✅ 已覆盖 | `tests/matrix/m3-pairwise.js` |  |
| PAIR-03 | UI 状态组合（主题×视口×抽屉×说明卡）无遮挡、无横向溢出 | UI布局 | P1 | ✅ 已覆盖 | `tests/ui/u11-layering-combos.js`<br>`tests/matrix/m3-pairwise.js` | u11 跑 16 组（浅/深 × 1440/768 × 抽屉收/展 × 卡关/开）：① 无横向溢出（scrollWidth ≤ innerWidth+1）；② 关键区块不重叠且页脚贴底（≤900 按纵向判「文件树底 ≤ diff 顶」，>900 按横排判「文件树右缘 ≤ diff 左缘」）；③ 抽屉/说明卡不压住文件树（窄屏判「抽屉顶 ≥ 文件树底 + 不越出视口右缘」）；④ 主题生效且 5 个取样点对比度 ≥3:1（实测浅 6.49 / 深 6.57），无白字白底。另加两条产品缺陷回归断言：抽屉展开后 diff ≥300px 且抽屉不越界、缩窗后已打开的说明卡仍在视口内 |

## 本地 agent 桥接（2 条：✅2 ⚠️0 ❌0 🔧0）

| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| AG-01 | 桥接脚本路径解析顺序（设置 > 环境变量 > config.yaml > 自动探测），找不到时报错可自解释并自动拉起成功 | 修复 | P0 | ✅ 已覆盖 | `app/test/agent_bridge_test.js` | 线上问题：桥接脚本放在另一个项目目录时，原探测只认 config.yaml + 两个写死相对路径 → 必然落空 → 每次解读静默退回模型直连，界面只闪一条「没找到本地 agent 桥接脚本」。修法：新增设置项「桥接脚本路径」（settings.agentScript）+ 环境变量 GDE_BRIDGE_SCRIPT，候选列表按「设置 → 环境变量 → config.yaml → 包内 local-agent → 同级 gitlab-diff-explainer → cwd」解析，且每次调用重新读设置（改完立即生效）；找不到时错误文案给出「去哪填」+「已尝试哪些路径」，/api/agent/status 额外回传 script 便于排障。agent_bridge_test 5 条：设置生效并自动拉起（autoStarted=true、/status 读到 agents）、已在跑不重复 spawn、设置路径失效回退 config、全找不到时报错含设置指引与已尝试路径、环境变量可用。 |
| CTX-02 | agent 模式：追问/划词必须回仓库核对（不得只看选中片段），并要求回答给「依据：文件:行」 | 功能 | P0 | ✅ 已覆盖 | `tests/checks/c17-agent-context.js` | 用户拍板：agent 必须读整仓库确认，核心是追问质量。实现：/api/sel-explain、/api/sel-ask、/api/ask 的 agentPayload.question 统一追加 AGENT_READ_DIRECTIVE ——「不要只依据我贴的片段；先 Read/Grep/git log 核对定义、调用方、下层实现与失败传导；回答末尾给依据：文件:行；读不到就说未能确认」。c17 用假桥接抓 /explain 的 payload 断言指令确实下发（含选中文本与用户问题）。 |

## P0 缺口（阻断发版）

当前没有 P0 缺口。

### P0 部分覆盖（不阻断发版，但需要知情）

没有 P0 条目停在 partial。

## 清单校验

- **提示**（不影响发版，但建议核对）：
  - UI-18：type 不在约定集合内（修复）
  - UI-19：type 不在约定集合内（修复）
  - AG-01：type 不在约定集合内（修复）
  - AI-PARSE-01：type 不在约定集合内（修复）
  - AI-FIND-02：type 不在约定集合内（修复）
  - CTX-01：type 不在约定集合内（修复）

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

