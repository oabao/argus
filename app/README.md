# 智鉴 Argus · AI 代码评审平台 v2.4

> 零依赖可用的团队级 AI 代码评审平台（v2，基于 diff-walkthrough / gitlab-diff-explainer v1 资产演进而来）。
> 一条命令即是功能完整的个人版：一台小笔记本 + 一个本地代码库，不装 PostgreSQL / Redis / MinIO 中的任何一样也能完成 AI 评审。
> 同一程序改配置即可升级为团队模式（登录鉴权 + RBAC）与 GitLab MR 集成，仍然零外部组件。
> 企业组件（S3/MinIO、SQLite/PostgreSQL、Redis）在 v2.2 起全部可选接入（M6）——同一程序三种形态：个人 / 团队 / 企业。

## 内置使用文档（v2.6.3）

顶栏「**📖 文档**」按钮在新窗口打开内置文档站（`/docs.html`）：产品概述、快速上手全局流程、各功能使用指南、团队权限、数据布局与常见问题排查。
内容存放在 `app/public/docs/*.md`（清单 `index.json`），**代码变更涉及用户可见行为时，需同步更新对应文档**。

## 启动（个人模式，零依赖）

```bash
cd app
node server.js            # 默认 http://127.0.0.1:8788（Node >= 18）
```

**发布包启动前自检（v2.6.6）**：`start.sh` 会在启动前检查 Node 是否存在/版本（sqlite 场景需 >= 22.5）、是否具备全局 `fetch`、git、端口占用、程序文件完整性、`app/data` 是否可写；任一项不满足就**不启动**，并打印对应操作系统的安装命令、国内镜像与代理配置。`./start.sh --check` 只检查不启动；Windows 用同目录 `start.bat`（同一套判定）。

**首次打开页面会要求「创建所有者账号」**（本实例还没有任何账号，第一个注册的账号就是所有者），创建后自动登录；
之后每次打开是登录页。登录不引入任何外部组件——用户表仍是 `data/users.json`（scrypt 散列 + 会话落盘，重启不掉线）。

登录后：评论会署你的名（显示名优先，没有就用用户名），评论框上方是**成员 chips**，点一下即在光标处插入 `@用户名`，
被 @ 的人在评论面板里能看到提及。**只有这样才能知道评论是谁留的、该 @ 谁。**

想回到 v2.2 之前「打开就用、不登录」的旧个人模式（评论作者统一记为 `local`）：

```yaml
auth:
  enabled: false
```

右上角「设置」配置模型（GLM / DeepSeek / 自定义 OpenAI 兼容端点）。
**v1 用户无缝升级**：把 v1 的 `data/` 目录拷到 `app/data/` 即可——产物、知识库、设置直接复用（锚点算法不变，INV-1）。

## 本地 agent 可靠性（v2.6.1：修复「漏一处/返回 0 处」）

实测（starrocks 3.5.12 hotfix 分支，32 文件 / 65 处改动）暴露两类问题并已修复：

- **解析兼容**：claude 实际输出为 `### 5360409d path @@ …`（ID 不带方括号），旧正则只认 `### [id]` → 整篇判为「0 处说明」。现兼容 `### id` / `### [id]` / `## \`id\`` / `### **[id]**` / `HUNK_ID: id`，且不会把正文里的 8 位十六进制误判为标题。
- **输出截断**：单次调用塞多个 hunk 时模型输出写不完（3 处一批必截断）。现说明生成**逐处调用**；流程图 **2 处一批**；Findings **2 处一批**（大文件不再后段漏评）。
- **兜底链**：单处调用若无标题但正文合格 → 整段采纳（截掉过程叙述）；仍缺的极少数用模型直连补齐并如实标注来源；批量里任一调用抛错不阻断其他处。
- 实测结果：4 个代表文件（1 / 14 / 6 / 3 处，含测试文件）说明 **24/24** 成功、无空条，流程图 **21/21**，测试文件自动跳过；14 处改动的评审输出 **14 条**发现（分批生效）。

## 改动流程图（v2.6：代码调用链 + 业务链路，仅本地 agent）

让评审人看清「这块改动在整个业务中是怎么被调用的、影响哪些链路」：

- 生成说明选「本地 agent」时，成本弹窗出现「**同时生成流程图**」勾选，并实时显示额度预估（非测试文件数 / 改动处数 / 预计 agent 调用次数与耗时，按本机 CLI 计费）。
- 勾选后，每处**非测试**改动由 agent 深读仓库产出一份独立 HTML：**改动概述 · 代码调用链（谁调用它 → 本改动 → 它调用谁）· 业务链路（从业务入口到本改动）· 影响范围 · 改动原文**。
- 说明卡片（AI 说明弹窗）出现「🗺 查看详细流程图」按钮，点击新窗口打开对应 HTML。
- **说明重新生成时流程图同步重新生成**；改动消失（锚点 orphan）或清空产物时流程图文件一并清理。
- agent 输出走 JSON 契约校验（锚点越界=幻觉整条丢弃、字段截断、失败重试一次），失败不影响说明本身。
- 存储：`data/flowcharts/<评审 key>/<锚点>.html` 独立文件，不进 store JSON；接口：`GET /api/flowchart?key=…&hunkId=…`（需登录）。
- 测试/规格文件自动跳过（`__tests__|test|spec|fixtures|mocks` 等路径）。
- **纯文档文件（`.md/.mdx/.rst/.adoc/.txt` 等，v2.6.2）**：流程图描述的是「该文档指向/依赖的真实代码链路」——agent 深读仓库，把文档条目（配置参数、排障提示等）还原成它在代码里生效的调用链与业务链路，评审人可据此核对「文档更新了但代码没改」的错位。默认开启；可在「设置 → 本地 agent」区勾选/关闭「文档改动也生成流程图」，关闭后文档文件跳过、额度预估同步剔除。

## 站点工作目录（v2.5：启动时选一次，之后不再问）

**站点工作目录**专用于存放产物（说明/发现/评论）、知识库、报告、账号与队列——它和「代码仓库路径」是两件事，互不干扰。

- 首次打开页面会弹出引导，让你选一个目录（也可点「用默认目录」沿用 `app/data`）；选完即热切换生效，**不用重启**，之后不再询问。
- 换目录时，旧目录里的产物/知识库/账号会被**拷贝**过去（绝不删除原目录）。
- 设置面板里可随时查看当前「站点工作目录 · 代码目录」。
- 接口：`GET /api/site/config`（免登录可读）· `POST /api/site/init`（已配置再调返回 409 `ALREADY`）。

## 选择仓库（本地目录 / Git 地址，互不干扰）

仓库来源二选一，**与当前来源无关的控件会自动隐藏**（选本地目录时不出现代码存放目录和 git 输入框，选 git 时不出现本地仓库路径）：

- **本地目录**：填（或「浏览…」选择）本机已有的仓库路径，就地打开，选 base/target 分支即可。
- **Git 地址**：填 `https://…/repo.git` 或 `git@host:group/repo.git`（可选填分支），点「加载仓库」才把代码克隆下来并渲染分支列表，进度实时可见。
  - **代码存放目录可留空**：不填就落到站点工作目录下（默认 `<站点工作目录>/repos/<仓库名>`），不用来回选目录。
- **绝不覆盖**：目标目录已有内容（是仓库或非空）时只提示「本地已有，无需从 git 重新拉取」，并提供「直接打开本地已有的」/「更换工作目录」两条路；空目录才允许克隆。队列执行前还会二次校验，双重保险。
- 仓库加载后可用「**拉取更新**」刷新远端分支（只 fetch 元数据，不改动你的工作区文件）。
- **历史记录会记住来源**（本地 / Git 地址 / 代码目录）；从历史恢复时，git 来源的仓库会**先拉远端更新**（本地目录被删了就按原地址重新克隆），再回到原来的 base/target 差异。
- 接口：`GET /api/fs/browse` · `POST /api/fs/mkdir` · `POST /api/repo/prepare`（409 `EXISTS` / 400 `NO_GITURL`）· `POST /api/repo/fetch` · `POST /api/diff`（可带 `source` 持久化来源）。

## 登录、注册与权限（个人/团队同一套，默认开启）

config.yaml（全部可选，不写就是注释里的默认值）：

```yaml
auth:
  enabled: true          # 默认 true；显式 false = 免登录旧个人模式
  allowSignup: true      # 默认 true：自助注册；false = 邀请制（新账号只能由管理员在「用户管理」里创建）
  owner:                 # 可选：脚本化预置所有者（配了它就跳过「创建所有者账号」引导）
    username: admin
    password: change-me-now
```

- 用户表为空 = 未初始化：`GET /api/auth/config` 返回 `needSetup: true`，前端显示「创建所有者账号」；首个注册者即 owner 并自动登录。
- 之后自助注册的账号默认 **developer**（可提问/生成说明/发评论；跑不了 AI 评审发现等需要 reviewer 的操作）。
- 邀请制（`allowSignup: false`）下注册接口明确报错「注册已关闭，请联系管理员创建账号」，登录不受影响。

五级角色：viewer（只读）< developer（提问/生成说明/发评论）< reviewer（评审发现/评论处置/归档报告）< admin（设置/规则库/管用户）< owner（全权）。
管理员只能授予 reviewer 及以下角色；所有者会话重启不掉线（令牌落盘）。

## 启动（GitLab MR 集成，可选）

```yaml
gitlab:
  baseUrl: https://gitlab.example.com
  token: glpat-xxxxxxxxxxxx
  webhookSecret: a-random-secret
  autoReview:
    mode: single        # single | parallel
```

- 顶栏出现「GitLab MR」入口：搜项目 → 列 MR → **导入评审**（拉 MR diff，不依赖本地 git）
- 评审完成后「**回写 MR 评论**」：把已采纳/待处理/全部发现回写为 MR notes（只写评论，不碰合并状态）
- Webhook：`http://<host>:<port>/api/webhook/gitlab` 配到 GitLab 项目（Merge request events），同一 MR 同一头提交只自动评审一次（幂等）

## 启动（企业组件，全部可选，M6）

config.yaml 里逐项替换，未配置的外部组件会**明确报错**，不会静默降级：

```yaml
storage:
  artifacts: s3          # local（默认）| s3 / minio —— 零 npm 依赖 SigV4 签名
  metadata: sqlite       # json（默认）| sqlite（node:sqlite，零依赖）| postgres（需 npm install pg）
  s3:                    # 仅 artifacts: s3 时需要
    endpoint: http://127.0.0.1:9000
    bucket: argus
    accessKey: minioadmin
    secretKey: minioadmin
queue:
  driver: redis          # inprocess（默认）| redis —— 零 npm 依赖 RESP 客户端，任务状态多实例共享
  redis:
    url: redis://127.0.0.1:6379
```

MR merge 的 webhook 事件会自动把该 MR 的评审结论归档进报告中心（无人值守闭环）。

## v2 相对 v1 的新能力

### 代码走读旅程（v2.14.0）
- 把「按什么顺序读这次改动」变成产物：基础知识点（概念/协议/组件，可展开看定义与架构）+ 改动简介（每个模块一句完整的话）+ 走读节点（每处改动 1:1 一个节点，按逻辑顺序排），支持拖拽改顺序、已读/已确认三态、按类型筛选与概览点阵缩放；说明见 `public/docs/13-走读旅程.md`。

### AI 评审发现（Findings，Detector 引擎）
- 评审栏「**AI 评审发现**」：AI 按评审维度（bug / 安全 / 并发 / 性能 / 设计 / 缺测试）逐文件检查，输出**结构化发现**：严重度（blocker/major/minor/info）+ 类别 + 置信度 + 依据 + 建议修法
- 输出必须过 JSON Schema 契约校验（`src/core/contract.js`），非法输出一律拒收并针对性重试一次
- **人守门**：发现默认为草稿，「评审发现」面板里采纳（落为评审评论）/ 驳回（标记误报）/ 重新打开；处置人留痕
- diff 行右缘按最高严重度着色（风险即颜色）；悬停说明卡展示本处发现；评审栏四色风险徽章

### 多模型并行评审（M3b）
- 设置里可添加多个**副模型**（GLM / DeepSeek / 自定义端点），主模型始终参与
- 评审栏「**单模型 / 并行评审 ×N**」切换：并行模式每个文件由全部模型同时独立检查
- **相同问题跨模型自动合并**（同 hunkId + 归一化标题）：`detectedBy = "glm-4.6+deepseek-chat"`（共识来源），严重度/置信度取高、依据取更充分者；单模型失败不阻断其他模型
- 成本估算按模型数线性放大并明示（`×N`）

### 多本地 Agent 并行评审（v2.2）
- 设置「**多本地 Agent 并行评审**」：可添加多个本地 code agent（各自 bridgeUrl / agent / preset / model / env），存 settings.json，无需改 config
- parallel 模式下评审矩阵 = **模型 × 本地 agent** 全组合并行；每个 agent 失败不阻断其他评审器
- 共识合并同样适用：`detectedBy = "glm-4.6+claude-agent"`，来源越多样置信度越高

### LLM 仲裁去重（M6 Arbitrator，可开关）
- 设置里开关；开启后并行模式下同文件发现先做确定性合并，疑似近似重复的再交主模型**终审合并**（提示词仲裁），被仲裁合并的发现带 `arbitrated` 标记
- 关闭即纯确定性合并（零额外成本）——默认关闭

### 文件状态标识（v2.2）
- 解析层直接从 diff 头（含 GitLab MR 合成头）捕获 **新增/修改/删除/重命名** 状态
- 目录树与文件块标题显示彩色徽章：`A` 绿 / `M` 蓝 / `D` 红 / `R` 橙

### 在线评审评论（M2a）
- 顶栏「**评论**」面板：行级评论线程（锚定 hunk 锚点）、回复、**@提及自动抽取**、resolve/reopen（解决留痕：谁在何时解决）
- 采纳的 AI 发现自动落为带 `AI 草稿` 标记的评论（紫标 = AI 参与）
- 评论作者即登录账号（有显示名显示显示名，否则用户名）；仅 `auth.enabled: false` 的免登录模式才记为 local
- 评论框上方是**成员 chips**（头像色块 + 显示名）：点一下在光标处插入 `@用户名`，被 @ 的人在线程里能看到提及
- **v2.2 评论体验**：hunk 头一键评论按钮（自动绑定文件 + hunkId，不再需要手动选 hunk）、行内评论浮层、弹窗右上角关闭钮 / ESC / 点遮罩三种关闭方式

### 评审规则库（M4）
- 顶栏「**评审规则**」：启用/停用内置检查维度（如团队不关心风格 → 停用 style）
- **自定义规则**：沉淀团队约定（如「时间获取必须走 timeService.now()」），原文注入 Detector 提示词

### 报告中心（M5b）
- 评审栏「**归档报告**」：把当前评审结论存为**快照**（不随后续产物变化而变）
- 顶栏「**报告中心**」：查看（新标签页，可打印 PDF）/ 删除；列表含结论徽章、严重度计数、模型、归档人
- 报告内容新增：**讨论纪要**（全部评论线程）与**模型透明度附录**（参与模型、各自报告数与被驳回数）

### 用户与权限（M1）
- 见上文团队模式；用户管理界面（创建/角色/重置密码/停用/删除），scrypt 口令散列，会话 7 天

### 任务队列（断点续跑）
- 生成 / 检查任务经 InProcessQueue：任务与进度**落盘**（`data/meta/jobs/`），服务重启自动续跑，只处理剩余文件（S-5）；任务可取消

### v2 主题系统
- 深靛蓝主色 `#3B5BDB` + AI 紫 `#7048E8`（全站「看见紫 = AI 参与」）+ 严重度四色全站同义；**明暗双主题**（跟随系统 + 手动切换）

### 其他
- API Key 接口脱敏（`sk-5ac***`），掩码回传不覆盖真实 Key（主模型与副模型一致处理）
- 产物原子写（tmp + rename）；设置部分字段提交改为浅合并不清配置
- 历史记录含发现与评论统计

## 继承自 v1 的全部能力

本地仓库双分支差异、lite 懒加载（大 diff 首屏不卡）、行内/左右双视图、上下文展开、hunk 锚点说明（增量/复用/重建）、悬停卡与追问、划词分析、知识库检索增强、成本预估与高成本二次确认、本地 code agent（桥接自动拉起 + 失败回退直连）。

## 架构（渐进式部署）

```
app/
  server.js              入口：config.yaml（任意层级嵌套）装配适配器 + 鉴权中间件，零依赖默认值
  config.yaml            只写要改的项（storage / queue / auth / gitlab / agent / title）
  src/
    core/anchor.js       hunk 锚点（与 v1 三端一致，INV-1）
    core/diffparse.js    diff 解析 / lite 视图 / 指纹与增量检测
    core/git.js          git 只读操作
    core/contract.js     Finding/Comment 契约与校验 + 评论线程化/汇总
    core/auth.js         用户/会话/RBAC/路由权限矩阵（M1）
    storage/artifactStore.js  ArtifactStore：LocalFs（默认，JSON 兼容 v1）/ S3·MinIO（零依赖 SigV4）
    storage/metadata.js       MetadataRepo：JsonFile（默认）/ sqlite（node:sqlite）/ postgres（需 pg）
    storage/s3store.js        S3 兼容存储（SigV4 签名，零 npm 依赖）
    queue/inqueue.js     InProcessQueue：落盘 + 断点续跑 + 取消
    queue/redisqueue.js  RedisQueue：零依赖 RESP 客户端，任务状态多实例共享（M6）
    engine/llm.js        模型接入（主模型 + reviewModels 副模型 + reviewAgents 本地 agent 清单）
    engine/kb.js         知识库检索
    engine/agent.js      本地 agent 桥接（自动拉起/回退）+ agentExplainWith 自定义配置执行
    engine/explainer.js  「AI 说明」生成（队列 handler）
    engine/detector.js   「AI 评审发现」（模型×agent 并行 + 确定性合并 + 可选 LLM 仲裁）
    engine/rules.js      评审规则库（维度开关 + 自定义规则 → 提示词注入）
    engine/cost.js       成本评估（本地 git / MR 文件列表双口径）
    gitlab/client.js     GitLab 适配器（MR 拉取含 A/M/D/R 状态合成 / notes 回写 / webhook 校验与幂等 / merge 归档）
    report/report.js     报告（HTML 自包含 / MD / v1 兼容 AI_REVIEW.md；讨论纪要 + 模型透明度附录）
    report/archive.js    报告中心（归档快照 + 索引 + webhook merge 自动归档）
    http/api.js          路由（v1 全接口 + auth/users/comments/rules/gitlab/webhook/reports）
  test/run_tests.js      契约与模块测试（48 项，含注册/引导/邀请制/走读旅程不变量）
  test/journey_test.js   走读旅程单测（16 项：类型判定/完整性补齐/边注 gap/降级/人工顺序）
  test/e2e_smoke.js      端到端冒烟（11 项，对运行中的服务；默认登录模式会先注册/登录取会话）
  test/e2e_team.js       团队模式 RBAC 端到端（10 项，隔离副本自包含）
  data/                  产物（reviews/*.json，兼容 v1）/ 知识库 / 设置 / 任务 / 用户 / 报告归档
```

**适配器铁律**：每个接口必须先有零依赖实现，才允许出现依赖外部服务的实现。企业组件（S3/MinIO、SQLite/PG、Redis）在 v2.2 均已实现可选接入；选中外部实现但缺配置/连不上时**明确报错**而不是静默降级。

## 测试

```bash
cd app
node server.js 8799 &            # e2e 需要服务在跑
node test/run_tests.js            # 48 项：锚点/契约/存储(含 S3 SigV4)/队列(含 Redis RESP)/RBAC/注册与引导/评论/规则/多模型与多 agent 合并/仲裁/文件状态/SQLite 元数据/GitLab mock/归档/会话复用/走读旅程不变量
node test/journey_test.js         # 16 项：走读旅程 —— 类型判定 / 节点补齐与丢弃 / gap 边注 / 无模型降级 / 人工顺序保护 / 知识缓存隔离
node test/e2e_smoke.js            # 16 项：登录取会话 → 成员列表 → 评论全链路（规则/多模型设置/报告归档/代码取用）
node test/e2e_team.js             # 15 项：团队模式（401/403/角色矩阵/会话/登出/注册开关/并发同名/登录限流/停用账号），自包含隔离

# 可选：浏览器级 UI 验证（需 playwright-core + 本地 chromium；BASE 指向已初始化的隔离实例）
BASE=http://127.0.0.1:8798 REPO=/path/to/repo node test/ui_intent_warn.js   # 未填背景的二次确认（个人模式实例）
BASE=http://127.0.0.1:8820 node test/ui_auth.js                            # 登录/注册全流程（登录开启且尚无账号的实例）
BASE=http://127.0.0.1:8798 REPO=/path/to/repo node test/ui_tree_kbd.js     # 文件树键盘导航（个人模式实例）
node test/ui_journey.js                                              # 走读旅程抽屉 47 项（自包含：自带隔离实例 + 造差异与旅程，走无模型降级路径）
```

## 新增 API

认证：`POST /api/auth/login|logout|register` · `GET /api/auth/me|config`（config 返回 `{enabled, needSetup, allowSignup}`）· `POST /api/users/create|update|delete` · `GET /api/users/list`（登录即可读，供评论 @ 提及；不含 salt/passHash）
工作目录与拉取（v2.4）：`GET /api/fs/browse`（只列子目录，Windows 列盘符）· `POST /api/fs/mkdir`（多级创建，不覆盖）· `POST /api/repo/prepare`（409 `EXISTS` 绝不覆盖 / 400 `NO_GITURL`）· `POST /api/repo/fetch`
站点工作目录（v2.5）：`GET /api/site/config` · `POST /api/site/init`（409 `ALREADY`；热切换不重启）
评论：`GET /api/comments?key=` · `POST /api/comments/add|act`（resolve/reopen/dismiss）
规则：`GET /api/rules` · `POST /api/rules/save|delete`
GitLab：`GET /api/gitlab/status|projects|mrs` · `POST /api/gitlab/import|open|push` · `POST /api/webhook/gitlab`（令牌校验 + 幂等）
报告：`POST /api/report/archive` · `GET /api/reports` · `GET /api/report/file?id=` · `POST /api/reports/delete`
评审：`POST /api/findings/generate` 支持 `{mode: 'single'|'parallel', mr: {projectId, iid}}` · `POST /api/findings/act`（人守门）
——其余接口与 v1 完全兼容。
