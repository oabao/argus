# 测试报告 · v2.15.18

- 结论：**通过（可以发布）**
- 提交：`15cf835`（⚠️ 工作区有未提交改动）
- 时间：2026-11-20T07:22:26.724Z · 耗时 63.1s
- 覆盖率：120/191 已覆盖，24 部分，47 缺口

## 结果总览

| 组 | 类型 | 结果 | 通过 | 失败 | 跳过 |
| --- | --- | --- | --- | --- | --- |
| tests/guards/g1-scope.js | guards | ✅ | 2 | 0 | 0 |
| tests/guards/g2-three-state.js | guards | ✅ | 14 | 0 | 0 |
| tests/guards/g3-silent-catch.js | guards | ✅ | 3 | 0 | 0 |
| tests/matrix/m1-shape-matrix.js | matrix | ✅ | 81 | 0 | 0 |
| tests/matrix/m2-diffpath-fuzz.js | matrix | ✅ | 140 | 0 | 0 |
| tests/checks/c1-credentials.js | checks | ✅ | 13 | 0 | 0 |
| tests/checks/c2-counts.js | checks | ✅ | 20 | 0 | 0 |
| app/test/run_tests.js | legacy | ✅ | 48 | 0 | 0 |
| app/test/consistency_test.js | legacy | ✅ | 8 | 0 | 0 |
| app/test/diffparse_test.js | legacy | ✅ | 22 | 0 | 0 |
| app/test/security_test.js | legacy | ✅ | 17 | 0 | 0 |
| app/test/hardening_test.js | legacy | ✅ | 25 | 0 | 0 |
| app/test/timeout_test.js | legacy | ✅ | 11 | 0 | 0 |
| app/test/critic_test.js | legacy | ✅ | 10 | 0 | 0 |
| app/test/findings_mode_test.js | legacy | ✅ | 4 | 0 | 0 |
| app/test/findings_fail_test.js | legacy | ✅ | 10 | 0 | 0 |
| app/test/explainer_parse_test.js | legacy | ✅ | 13 | 0 | 0 |
| app/test/preview_test.js | legacy | ✅ | 5 | 0 | 0 |
| app/test/worktree_test.js | legacy | ✅ | 18 | 0 | 0 |
| app/test/filter_test.js | legacy | ✅ | 23 | 0 | 0 |
| app/test/intent_test.js | legacy | ✅ | 6 | 0 | 0 |
| app/test/flowchart_test.js | legacy | ✅ | 35 | 0 | 0 |
| app/test/stale_test.js | legacy | ✅ | 7 | 0 | 0 |
| app/test/agentctx_test.js | legacy | ✅ | 3 | 0 | 0 |
| app/test/bench_test.js | legacy | ✅ | 43 | 0 | 0 |
| app/test/concurrency_test.js | legacy | ✅ | 13 | 0 | 0 |
| app/test/session_test.js | legacy | ✅ | 5 | 0 | 0 |
| app/test/multi_instance_auth_test.js | legacy | ✅ | 10 | 0 | 0 |
| app/test/job_background_test.js | legacy | ✅ | 12 | 0 | 0 |
| app/test/journey_test.js | legacy | ✅ | 34 | 0 | 0 |
| app/test/kbsource_test.js | legacy | ✅ | 35 | 0 | 0 |
| app/test/docs_check.js | legacy | ✅ | 242 | 0 | 0 |
| app/test/e2e_team.js | legacy | ✅ | 15 | 0 | 0 |

## 覆盖缺口

| 编号 | 功能 | 类型 | 优先级 | 说明 |
| --- | --- | --- | --- | --- |
| ACC-06 | 空差异给出可行动空状态（不是「无匹配文件」） | 功能 | P1 | 后端侧已测（m1 7.1：/api/diff 200 + files=[] + totalHunks=0；7.3 key |
| VIEW-08 | 超大 diff 不卡（懒加载 + 计数） | 健壮性 | P1 | 有懒加载用例，但没压过 1000+ 文件 |
| FND-08 | 副模型可单独测连（主模型通 ≠ 副模型可用） | 功能 | P1 | 有接口与按钮，缺自动化用例 |
| DATA-04 | 启动前自检（Node/git/端口/文件/目录） | 发布 | P1 | 需要真实包与系统环境，发布时人工跑 ./start.sh --check |
| DATA-05 | CRV_HOST / 端口 / 反代路径 | 功能 | P2 | 需真实部署环境：改 CRV_HOST=0.0.0.0、换端口、反代前缀后各访问一次（含 cookie 路径）；自动化只能 |
| UI-03 | 任务进度框与工具条不遮挡（折叠态高度受控） | UI布局 | P1 | ui_skipdir 有几何护栏，未覆盖进度框遮挡 |
| UI-04 | 暗色模式：文字与背景对比度达标（关键面板） | UI布局 | P2 | u1 自算相对亮度：文件树 12.75 / diff 正文 12.75 / 评审栏 6.57 / 行号 6.21 达标； |
| UI-05 | 抽屉/弹窗层级正确（说明卡、旅程抽屉、设置三者的遮挡关系） | UI布局 | P1 | u1 全绿：抽屉展开不覆盖文件树、diff 区仍可 elementFromPoint 命中、关闭后文件树恢复可点、抽屉内 |
| ACCU-03 | 行号/锚点跳转准确（点节点跳到对应行） | 准确性 | P0 | u2 已校验「点第 k 个节点 → 高亮 hunk id == order[k-1]」并滚进可视区、连点两次不错位；仍未 |
| SEC-03 | XSS：评论/说明/文件名不当 HTML 执行 | 安全 | P0 | 有 esc 约定，缺针对性用例 |
| ACC-07 | 「浏览…」目录选择弹窗：上级 / 新建文件夹 / 选定路径 | 功能 | P1 | 服务端 /api/fs/list|mkdir 已实现，无 UI 用例。属 UI 交互，建议并入 tests/ui/u1- |
| ACC-08 | Git 来源：代码目录留空落到 <站点>/repos；目标非空拒绝克隆并给两条路 | 功能 | P1 | clone 任务（queue 'clone'）无自动化用例，「绝不覆盖」只有代码约束。需 e2e/节点用例：预置非空目录 |
| ACC-09 | 历史恢复 git 来源：先 fetch 更新；本地目录被删按原地址重克隆 | 功能 | P1 | 覆盖恢复仓库/分支/产物；「目录被删后重克隆」分支无用例 |
| ACC-10 | 首次引导：选站点工作目录 / 代码克隆目录 / 「用默认目录」，选完不再询问 | 功能 | P1 | 只有 /api/site/init 的越界校验（security_test）；引导弹窗与「用默认目录」路径无 UI 用例 |
| VIEW-16 | 上下文行可继续展开（diff 折叠行加载更多） | 功能 | P2 | 文档承诺「上下文行可继续展开」，无用例（含折叠行展开后行号是否连续） |
| VIEW-09 | diff 行右缘按最高严重度着色（红/橙/黄/蓝） | 功能 | P1 | 无断言 risk 着色 class 的用例（可用注入 findings 夹具，不必真跑模型）。建议 guard-ui u |
| VIEW-11 | 文件树工具条：全部加载 / 全部展开 / 👁 显示已排除 三键语义 | 功能 | P1 | 眼睛开关左右联动有护栏；「全部加载」「全部展开/折叠」无断言（大 diff 下尤其重要） |
| VIEW-12 | 全部改动被排除时 diff 给「显示这些文件」而非空白 | 功能 | P1 | 已排除计数有覆盖；「全部被排除」空态文案与按钮未断言 |
| VIEW-13 | 从旅程/说明卡跳到被排除文件时自动切到「显示已排除」 | 功能 | P1 | 跨组件联动无用例（skipdir 只测树与 diff 自身）。建议 guard-ui u1 补 |
| VIEW-14 | 说明卡：悬停预览 / 点击钉住 / 再点取消 / 拖选文本不误触发 | 功能 | P1 | v2.6.30 行为，零 UI 用例。可用 Playwright 对 .card 断言显隐 |
| EXP-11 | 文件过滤：跳过目录 / 跳过非代码文档，说明与检查同口径、按仓库记忆 | 功能 | P0 | m1 5.0~5.5 只跑「skipDirs=['docs'] + skipNonCode=true」一体：标签「已跳过 |
| EXP-14 | 复用本地 agent 会话：换提交自动换会话 / 24h / 10 次 / 加锁 / 失败退回 | 功能 | P2 | 实验开关，需真实 agent CLI 才有意义；当前无自动化用例。验收时人工开开关观察 bridge.log 的 --r |
| EXP-15 | 发现跳转到说明卡后的「上一条/下一条/回到列表」与 n/p 一致 | 功能 | P1 | ui_findings_fail 只测失败态，未测逐条走查导航；建议 guard-ui u2 或 ui_findings |
| EXP-18 | 「测试模型」用未保存表单值、五阶段诊断、诊断信息可复制且 Key 脱敏 | 功能 | P1 | FAQ 承诺 config/network/http/parse/shape 五阶段，无 /api/llm/test 用 |
| EXP-20 | 清除记录：列出全部范围、输入「删除」才执行、知识库与归档不受影响 | 功能 | P1 | 危险操作无用例，且无前端确认断言。建议 guard-ui u1 补（输入错误文字时按钮不可用） |
| FLOW-04 | 每侧节点上限 12 + 「还有 N 个未画出」可展开 + 深度只算已画出部分 | 准确性 | P1 | flowchart_test 未覆盖截断口径。可用渲染夹具断言「未画出」标签与深度文案 |
| FLOW-05 | 代码抽屉全文：以上下各 1000 行取窗、边界才加载、可收起回片段 | 功能 | P1 | 抽屉全文分页零用例；worktree_test 只测临时检出，不测抽屉取数 |
| FLOW-06 | 抽屉搜索：≥2 字符 / 停顿 250ms / 命中标黄与 3/17 / 声明行优先 / 只看声明 | 功能 | P1 | 搜索行为全未测（含「命中在窗口外时重开窗口」） |
| FLOW-07 | 抽屉「⌖ 回到改动行」浮出条件；Esc 先清搜索再关抽屉 | 功能 | P2 | 键盘与锚点交互无用例 |
| FLOW-08 | 定位兜底：只给文件名时按清单找，同名优先同目录并注明 N 个同名 | 准确性 | P1 | 同名兜底无断言；docs 明确承诺「宁可不点也不跳错」，属准确性 P0 邻域，建议优先补 |
| FLOW-11 | 生命周期：说明重建则流程图同步重建；orphan/清空产物时删除，不留「新说明+旧图」 | 准确性 | P1 | flowchart_test 无清理/重建断言；这正是文档点名的错位风险，建议优先补（可直接对 artifactStor |
| FND-09 | 大文件自动分批（每批 2 处改动）避免输出截断漏评 | 健壮性 | P1 | 分批口径无用例；需断言请求批次数与每批 hunk 数 |
| FND-12 | LLM 仲裁：近似重复交主模型终审、失败回退确定性合并不丢发现 | 功能 | P2 | 仲裁开关无用例（findings_mode 只测三档策略） |
| FND-13 | 评审策略段控三档：「本地 agent」档仅在开启 agent 时出现 | UI布局 | P1 | 按钮 display:none 的逻辑无断言；属权限/配置态可见性 |
| JR-10 | 已读三态（白/黄/绿）+ 节点右侧评论数 | 功能 | P1 | 已确认态有覆盖；节点评论数未断言 |
| JR-11 | 抽屉键盘：↑↓ 换步 / Enter 打开当前处 / Esc 收起，一次只关一层 | 功能 | P1 | 换步有覆盖；「上层有卡片时一次 Esc 只关一层」未断言 |
| JR-12 | 位置记忆：步数/缩放/筛选/滚动；开说明卡收起、关闭后回原位 | 功能 | P1 | 位置记忆有覆盖；「说明卡开合后回原位」未覆盖 |
| JR-14 | 上千处改动全量展示，缩放只改呈现密度不分页不截断 | 健壮性 | P1 | 只压过 169 处；上千处的 DOM 体量与全量节点未压测。建议 guard-matrix 造大数据夹具 |
| JR-15 | 旅程接口权限：读 viewer / 写（generate|order|progress）developer | 安全 | P1 | 路由权限表已配（auth.js:33-37），但无 403 断言；security_test 的权限矩阵未含 journ |
| COL-03 | 评论弹窗三种关闭（右上 × / Esc / 点遮罩） | UI布局 | P1 | 无 UI 用例断言三种关闭路径 |
| COL-04 | 成员 chips 点一下插入 @用户名；被 @ 的人可见提及 | 功能 | P1 | @ 提及零用例（成员列表接口存在）。建议 guard-ui u1 |
| COL-06 | 评论署名 = 登录账号（显示名优先）；免登录模式记 local 且无 @ 能力 | 功能 | P2 | 署名规则无断言；e2e_smoke 属 manual 不纳入自动跑 |
| COL-07 | 线程按 hunkId 锚定：代码内容变化后线程仍在、不串到别的改动 | 功能 | P1 | run_tests 只测线程聚合与 resolve；「换 diff 后线程归属不变」未断言 |
| KB-08 | kbgit/ 是缓存：删掉不影响配置与已同步文档，下次生成重拉 | 健壮性 | P2 | 缓存可删语义无用例 |
| GL-04 | merge 事件自动归档进报告中心 | 功能 | P1 | merge 归档零用例；webhook 只测幂等与令牌（hardening） |
| GL-05 | 纯 MR 模式无本地仓库时退回模型直连；MR 模式预览不支持给出提示 | 健壮性 | P2 | 降级路径无用例 |
| RPT-04 | 归档是冻结快照：之后说明/发现再变，归档件不变 | 功能 | P0 | 只测「归档→列表→读取→删除」；没有「归档后改产物，再读归档件仍为旧内容」的断言。建议补在 run_tests 报告中心 |
| RPT-05 | 报告中心删除只清归档，不影响源评审与产物 | 功能 | P1 | 测了删除后归档消失；未断言源 store 的说明/发现仍在 |
| AUTH-07 | 用户管理：创建（显示名可选）/ 改角色 / 重置密码只展示一次 / 停用 / 删除 | 功能 | P1 | 只有路由权限断言；创建/重置/停用/删除的行为无用例 |
| AUTH-09 | 预置所有者 auth.owner 跳过引导；auth.enabled:false 免登录 | 功能 | P2 | 仅 e2e_smoke（manual，不纳入自动跑）触及；auth.owner 分支无用例 |
| AUTH-10 | cookieName 自定义；旧名 crv_token 只读兼容 | 兼容 | P1 | 端口隔离已覆盖；旧 cookie 名兼容与自定义名称未断言 |
| DATA-06 | 备份=拷贝整目录；迁移=拷到同路径后站点引导指过去 | 功能 | P2 | 属部署动作，需真实两套目录人工验证；无自动化价值 |
| DATA-08 | 数据布局与命名（reviews/flowcharts/kb/kbgit/intents/meta/reports/rules.json/users.json/site.json） | 兼容 | P1 | 产物 v1 读取有覆盖；目录清单未逐项断言（漏一个目录不会报错） |
| BENCH-05 | 仅 owner 可见可用（入口隐藏 + 接口 403），设置开关显式开启 | 安全 | P1 | 路由权限表存在，但没有测非 owner 调 bench 接口 403 的用例 |
| UI-06 | 页脚固定贴可视区底部：diff 再长也不把页脚顶出屏幕 | UI布局 | P1 | FAQ 明确承诺，零几何断言。建议 u1-layout 在 1440/768 两档断言 footer.bottom ≈  |
| UI-07 | 配置区 / 评审栏 / 文件树 收起展开后高度受控且选择被记住 | UI布局 | P2 | 折叠记忆与折叠后主区高度无断言 |
| UI-08 | 窄屏（≤768）代码/旅程抽屉变底部浮层 + 遮罩；宽屏为非模态无遮罩 | UI布局 | P1 | u1 在 768 只验证「抽屉不覆盖文件树/diff、仍可点」（侧栏形态），未验证 docs 承诺的「窄屏变底部浮层 + |
| UI-09 | 空状态不塌：未加载差异 / 无说明 / 旅程空 / 报告空 / 知识库空 | UI布局 | P1 | 旅程空态有覆盖；其余空态无「有文案+有下一步按钮+不塌」断言 |
| UI-10 | 长列表（发现清单/评论/用户/报告）在弹窗内滚动，不撑破弹窗 | UI布局 | P1 | 100+ 条发现/评论的弹窗高度无压测 |
| UI-11 | 主区内部滚动、工具条 sticky，长 diff 能滚到底且工具条始终可点 | UI布局 | P1 | 滚动容器与 sticky 无断言；与 UI-02/UI-03 同属几何护栏 |

---

复现：`node tests/run-all.js`（全量）/ `node tests/run-all.js --fast`（跳过浏览器）/ `--only=guards|matrix|ui|legacy`
