# RSI（递归自我改进）设计

> 配套可交互演示：`docs/rsi-demo.html`（构造数据，用于检查界面能不能把话说清楚；双击即可打开，无需服务）。
>
> 演示页顶部是**迭代控制台**：本轮内部六段流转（提案 → 剪枝/去重 → 物化 → 影子评估 → 盲评比较 → 结论）以流动线条呈现，剪枝轮会停在第二段；下面是两条曲线——实线是「在任策略」（只随采纳前移，故单调改善），虚线是「本轮候选实测」（驳回那轮会翘起来，例如 r4 的 34%）。两条线分开画是有意的：把它们合成一条「稳步上涨」的评分线，正好违背第 3 章的防自欺口径。用 `#r1`…`#r6` 可直达某一轮，`#r4-stale` 可直达「考卷被改、结论作废」态。

## 1 背景与问题

### 1.1 四类产物的质量，取决于三个说不清的东西

平台交付给用户的是四类产物：逐处说明、评审发现（findings）、改动流程图、走读旅程。它们的质量不取决于某段代码写得漂不漂亮，而取决于三处「配置」：

| 决定因素 | 具体是什么 | 现在谁在调 |
|---|---|---|
| 提示词 | 每类产物各自的角色设定、约束条目、输出契约、示例 | 研发手改；改完等下一次真实评审 |
| 上下文拼装 | 给模型哪些材料（diff 原文、同文件其余 hunk 的概要、知识库、规则库、本次改动背景）、按什么顺序、截断到多少 | 同上，散落在各 engine 模块里 |
| 执行者组合 | 哪个模型、温度、单模型还是并行 ×N、要不要本地 code agent 深读 | 用户在设置里手选，选完不知道哪个更好 |

结果是：**平台的能力上限被人肉调参卡住了**。改一句提示词，要等下一次真实评审、听两三个人说「好像准了点」，才敢判断有没有用；判断完也没有记录，下一个人接着凭感觉再调一遍。

### 1.2 需要的零件平台自己已经有

RSI 之所以现在可做，不是因为模型变强了，而是因为下面这些能力都已经在跑：

| 已具备的能力 | 现在怎么用 | RSI 里承担什么 |
|---|---|---|
| 本地 code agent 桥接（claude / codex 等，只读白名单） | 深读仓库、生成说明与发现 | 作为「提出改动」和「落地改动」的执行者，不需要人写代码 |
| TDD loop（隔离 worktree → 补用例 → 冻结用例 → 跑红 → 生成实现 → 跑绿 → 合并/丢弃清理） | 管理平台「开发」页签 | 平台自身代码改动的**唯一**落地通道 |
| 发版闸门（55 组测试、覆盖清单 259 项、4 道守卫、报告与版本一致性校验） | 发版前 | 判断「有没有把平台改坏」的硬判据 |
| 评测台（多份产物、AI 评委、匿名乱序、六个维度、可归档对比报告） | 人工发起两两比较 | 判断「有没有变好」的测量仪 |
| 审稿人 Critic（机械复述 / 空话 / 歧义 / 遗漏 / 无依据五类问题 + 1~5 分） | 说明质量自查 | 说明「可读性」与「幻觉」的信号源 |
| 对抗复核 Verify（质疑 → 双向举证 → 前提清单 → 判定） | 单条发现的自证 | 发现的置信度信号，减少误报 |
| findings 的采纳 / 驳回（驳回即标记误报，计数保留在报告里） | 人逐条处置 | 唯一真实的人工质量信号，指标的地基 |

结论：平台已经能「起 agent、跑测试、跑评分、留记录」，缺的只是把这几件事**串成一个有节奏的循环**，并给每轮产出**可比较的结论**。

### 1.3 四个卡点

| 编号 | 现象 | 代价 | 为什么现在绕不过 |
|---|---|---|---|
| P-1 | 反馈周期长：改一处提示词，要等一次全量评审（几十个 diff、上千处改动）才能看出效果 | 一天最多试两轮；试完已经忘了上一版长什么样 | 没有固定的评估集，每次跑的都是新 diff |
| P-2 | 没有可比基线：这次说「感觉好点」，其实是换了个仓库、换了个模型版本 | 决策靠印象；两个人都说自己那版好，无法裁决 | 绝对分数跨 diff 不可比，人也记不住样本 |
| P-3 | 结论不沉淀：改了什么、为什么改、后来为什么回滚，全在脑子里 | 重复踩坑；新人不知道某个看似奇怪的提示词是踩过坑才加的 | 变更没有载体，只有一次性的代码 diff |
| P-4 | 指标错位：容易拿「代码行数、用例数量、跑得快」当改进证据 | 优化了不重要的东西，用户关心的准确率没动 | 没有从用户价值倒推的目标函数 |

P-4 值得单独说：用户对平台的评价只有两句话——**说明准不准、能不能看懂**；**检查该提的提没提、误报多不多**。RSI 的目标函数只能从这两句话来，不能是「改了多少行代码」。

### 1.4 为什么现在做

- 测量基础设施已具备（评测台 + 采纳/驳回计数），先做「影子评估」不需要改动任何生产路径；
- 改动落地有硬保护（TDD loop 冻结用例 + 发版闸门），试错成本可控；
- **假设**：单轮评估的模型成本在现有预算内（以 30 个基准 diff、386 处改动、双评委计，约等于 1~2 次全量评审的开销）。若实测超预算，优先砍基准集规模，不砍评委数量。

## 2 价值、目标与非目标

### 2.1 对用户的价值

| 价值 | 落到哪个指标 | 用户能感知到什么 |
|---|---|---|
| 说明更少胡编、更好读 | 事实准确率、无依据断言率、可读性均分 | 不用逐句回代码核对；看完能直接讲给人听 |
| 检查更少误报、该提的提得出来 | 加权误报率、召回率、可操作性 | 发现清单不用先砍一半噪音；blocker 级误报接近零 |
| 每次变化有据可查、可回退 | 每轮记录完整率、回退耗时 | 不满意点一下退回上一版；换人接手能看懂历史 |

### 2.2 对平台自身的价值

| 价值 | 说明 |
|---|---|
| 参数从硬编码变成可迭代资产 | 提示词、上下文拼装、执行者组合都成为有版本、有评分记录的「策略包」，而不是散落在代码里的常量 |
| 回归有对照物 | 任何一次改动都能回答「比上一版好在哪」，不再靠「感觉没变差」 |
| 质量债可见 | 长期不升的指标（例如旅程的 why 覆盖率）会自己暴露出来，不用等人抱怨 |

### 2.3 可量化收益（目标值，非现状承诺）

| 指标 | 口径 | 现状（基线待 M0 测量） | 目标 |
|---|---|---|---|
| 加权误报率 | 见 3.3.2 | 待测（**假设** 30%~40%） | 6 个月内下降 40% 相对值 |
| 事实准确率 | 见 3.3.1 | 待测（**假设** 3.6/5） | ≥ 4.2/5 且无依据断言率 ≤ 3% |
| blocker/major 级误报 | 按严重度计数 | 待测 | blocker 级连续 4 周为 0 |
| 一轮评估的墙钟时间 | 从发起到结论卡产出 | — | ≤ 90 分钟（无人值守） |
| 试一轮的成本 | token + 费用 | — | ≤ 1.5 次全量评审 |

### 2.4 目标

| 编号 | 目标 | 可验证的判据 |
|---|---|---|
| G-1 | 每轮迭代的效果可比较 | 同一轮内 A/B 两两比较有胜率与评委同向率；跨轮只比同一基准集 |
| G-2 | 每轮迭代可回退 | 任一被采纳的策略包/代码变更，能在 5 分钟内退回上一版，且回退动作有记录 |
| G-3 | 变异空间不设类型约束 | 平台只规定「载体格式」，不规定「只允许改哪几类」；新增一类变异不需要改平台代码 |
| G-4 | 编码落地必须过 TDD loop 与闸门 | 平台代码类改动 100% 经「补用例→冻结→跑红→实现→跑绿」，闸门不全绿不得进主线 |
| G-5 | 过程随时可见 | 迭代进行中即可看到当前轮次、步骤、已产生的对比样例，不依赖最终报告 |

### 2.5 非目标

- **不做无人值守的自动上线**：任何进入主线的变更必须有人点头（见 4.3）。
- **不追求通用 AGI 式自改进**：只管「生成说明/发现/旅程的策略与实现」，不碰权限、计费、部署拓扑等业务边界之外的系统。
- **不让模型改测试来变绿**：用例冻结后只读；基准集、金标清单、评委提示词的修改必须人工操作并留痕。这是指标可信的前提，不是流程洁癖。
- **不以代码行数、用例数量、生成速度作为改进证据**：它们只能作为成本项或约束项出现在报告里。
- **不做跨仓库的绝对分数排行榜**：不同仓库的 diff 难度不可比，只做同基准集内的相对比较。
- **不在本轮消除「评委模型自身漂移」**：只做隔离与记录（评委固定版本、留模型标识）。

## 3 变异载体、角色场景与指标口径

### 3.1 变异空间：不限定类型，只要求可表达

平台不预设「只能改代码」或「只允许某几类改动」。任何能通过下面这张表表达的改动，都是合法变异。判据只有三条：**可表达**（写成文件而不是改代码里的常量）、**可回放**（同样的载体能复现同样的产物）、**可回滚**（有上一版）。

| 变异载体 | 覆盖哪些改动 | 形态 | 风险档 |
|---|---|---|---|
| 提示词包 | 角色设定、约束条目、示例、输出契约容错策略 | 每类产物一份 md/文本，带版本 | 低 |
| 上下文配方 | 给模型哪些材料、顺序、裁剪上限、是否带知识库/规则/intent、同文件其余 hunk 的概要长度 | 声明式 JSON（材料清单 + 顺序 + 预算） | 低 |
| 执行者配置 | 模型、温度、单模型/并行 ×N/本地 agent、超时与重试、评委组合 | JSON | 低 |
| 评审粒度 | 按文件 / 按 hunk / 按逻辑块；发现的严重度阈值与类别开关 | JSON | 低 |
| 评分与裁决规则 | 评委 rubric 权重、同向率门槛、样本量门槛（**仅可收紧，不可放宽**） | JSON | 中（必须人工确认） |
| 平台代码 | 解析容错、降级策略、缓存与增量逻辑、UI 呈现 | git 分支 + 补丁 | 高（必须 TDD + 人工合并） |

前四类数据驱动、不改代码；后两类会改平台本身。这个分界不限制发散，只是让「谁有权自动改」有明确答案（见 4.3）。

### 3.2 角色与场景

| 角色 | 关心什么 | 能做什么 |
|---|---|---|
| 平台所有者（owner） | 这套东西会不会把平台改坏、花了多少钱 | 发起轮次、批准进主线、回退、改预算与阈值 |
| 评审负责人（tech lead） | 说明准不准、发现有没有用 | 发起轮次、标定基准集与关键改动清单、抽检打分、驳回提案 |
| 开发者 | 自己那处改动能不能看懂 | 只读迭代记录，不参与决策 |

开一轮的四个典型场景：

1. **刚接入新仓库**：用当前策略跑一遍基准集，得到这个仓库上的基线卡，同时暴露「这个仓库的说明覆盖率只有 70%」这类问题。
2. **reviewer 抱怨误报多**：直接以「加权误报率」为目标函数开一轮，允许模型往上下文配方、粒度、严重度阈值方向发散。
3. **想试试换 agent**：只改执行者配置（单点变异），看说明质量与发现召回是否变化，成本是否可接受。
4. **例行体检**：每月一次，不管有没有抱怨，跑一轮影子评估，确认指标没有静默退化（模型侧更新、依赖变化都会造成退化）。

### 3.3 指标口径

指标分三层，**结论只看主指标**，其余只做解释与排障。

| 层 | 指标 | 用途 |
|---|---|---|
| 主指标（用于判定采纳） | 加权误报率、召回率、事实准确率 | 决定这一轮算不算赢 |
| 解释指标（用于说明为什么） | 无依据断言率、可读性、覆盖度、可操作性、旅程 why 覆盖率、严重度分布 | 解释主指标为何变化 |
| 约束指标（用于一票否决） | 闸门是否全绿、成本增幅、耗时增幅、退化项计数 | 任一超阈值即不采纳 |

#### 3.3.1 说明质量

| 指标 | 定义 | 计算方式 |
|---|---|---|
| 事实准确率 | 说明里每条技术论断都能在 diff 或仓库中找到依据的比例 | 评测台 `factual` 维度均分，归一化 `(均分-1)/4`；同时报 `grounding`（锚定质量）分，二者分开报，不平均 |
| 无依据断言率（幻觉率） | 含具体函数名、文件、行为断言的句子里，找不到依据的比例 | 抽样 N 条说明 → 按句切分 → Critic 标 `unsupported` → `标 unsupported 的句子数 / 被判定句总数`；分母只算「有断言内容的句子」，纯过渡句不计 |
| 可读性 | 读完能否复述「改了什么、为什么、影响谁」 | 评测台 `clarity` 维度均分（1~5）+ Critic 五类问题（机械复述/空话/歧义/遗漏/无依据）的条数分布 |
| 覆盖度 | 被说明覆盖的改动比例 | `body 非空且非降级占位 的 hunk 数 / 过滤后 hunk 总数`；降级占位（只有 header 摘要）算未覆盖 |
| 关键覆盖度 | 人工标为「关键改动」的 hunk 被讲到的比例 | `被覆盖的关键 hunk 数 / 关键 hunk 总数`。**假设**：关键改动清单由评审负责人在 M0 每个基准仓库一次性标 10~20 处，长期复用 |

#### 3.3.2 检查质量

这一层最容易自欺，口径写死：

| 指标 | 定义 | 计算方式 |
|---|---|---|
| 准确率（precision） | 报出来的问题里，人认可的比例 | `采纳数 / (采纳数 + 驳回数)`。分母**只含人已处置的**；未处置既不算对也不算错，单独报「待处置数」 |
| 加权误报率 | 误报按严重度加权，防止用 info 级噪音刷数量 | `Σ(驳回的发现 × 权重) / Σ(已处置的发现 × 权重)`，权重 blocker 3 / major 2 / minor 1 / info 1 |
| 召回率（recall） | 该提的提出来了多少 | 需金标：每个基准仓库准备 30~50 条「应有发现」清单（从历史评审评论里挖，注明 hunk 锚点与类别）。`命中数 / 清单条数`；命中判定 = hunk 相同或相邻且类别兼容（人工确认一次） |
| 可操作性 | 建议修法能不能直接照着改 | 抽样条数中「给得出具体改法」的比例；反指标：被采纳但最终没改就关闭的比例 |
| 严重度校准 | 有没有把小事说成上线必炸 | blocker/major 级发现中被人驳回的比例；blocker 级误报单列，作为一票否决项 |

#### 3.3.3 旅程质量

直接复用已有契约字段，不新造口径：

| 指标 | 计算方式 |
|---|---|
| 全覆盖率 | `stats.coversAll === true` 的产物比例 |
| why 覆盖率 | `why 非空的节点数 / 节点总数`（契约允许为空，所以空就是真实信号） |
| 退回头部摘要比例 | `t 等于该 hunk header 摘要 的节点数 / 节点总数`，越高说明填肉阶段降级越多 |
| 顺序稳定性 | 人工拖动次数 / 节点数；或与人工 `manual.order` 的秩相关。越高说明模型排的逻辑顺序越不合人直觉 |

#### 3.3.4 成本与时效

`总 token`、`调用次数`、`端到端墙钟时间`、`单 hunk 平均 token`、`评委成本（单列，不计入产线成本）`、`失败重试次数`。成本不是主指标，但是约束指标：增幅超过 30% 需要额外理由。

#### 3.3.5 防自欺：六条硬规则

这一节是本设计的核心。前面所有指标都能被「聪明地」刷，下面六条是防刷的机制，写进平台而不是写进规范文档：

1. **只比同一批 diff**：每轮固定用同一基准集（**假设** 5~8 个仓库、30~50 个 diff），跨轮只在这个集合内比。换基准集就等于换考卷，结论作废。
2. **只认相对，不认绝对分**：判定用 A/B 两两比较的胜率（沿用评测台已有的匿名乱序机制），不用「4.2 分比 4.0 分好」这种绝对分跨轮对比——评委打分尺度会漂。
3. **评委与生成器不同源**：评委模型 ≠ 被优化的生成模型；评委只看产物，不看策略包内容（不知道改了什么，避免被文案说服）；评委提示词进版本控制，一轮之内不许改。
4. **长度与格式要控**：两两比较时记录字数；若 A/B 字数差超过 40%，该条不计入胜率（评委天然偏好更长、更像样的文本）。
5. **样本量门槛**：可用 hunk < 30 或人工抽检 < 10 条时，结论只能写「方向性观察（未达样本门槛）」，**禁止出现百分比涨跌**。
6. **人工抽检 + 反向复现**：每轮抽 10%（至少 5 条说明、5 条发现）由人盲评（不看 A/B 归属）；任何「提升」必须在**未参与调参的留存集**上复现一次，否则降级为「待复现」。

配套的三档结论措辞，避免用词放水：

| 措辞 | 允许使用的前提 |
|---|---|
| 「提升 / 下降 X%」 | 过样本门槛 + 评委同向率 ≥ 70% + 留存集复现过一次 |
| 「方向性观察」 | 过样本门槛但未复现，或同向率 55%~70% |
| 「无结论（样本不足）」 | 未过门槛。此时只能写现象，不给建议 |

## 4 迭代体验与治理

### 4.1 「效果提示」：一轮结束给用户看的几行字

每轮结束必须产出一张结论卡，固定五行结构：**改了什么 / 哪几项升了降了 / 证据是什么 / 采纳与否 / 怎么退**。不允许只给一张报表让用户自己找。

文案示例（数值为示意）：

```
第 3 轮 · 2026-11-25 14:02 · 策略包 p-2026-11-25-a（对比 第 2 轮）
改了什么（2 处）：
  ① 检查阶段的上下文：单 hunk → 单 hunk + 同文件其余 hunk 的概要（≤400 字）
  ② 发现阶段温度 0.3 → 0，模型不变
证据：32 个基准 diff / 386 处改动；评委 glm-4.6（与生成器不同模型）；盲评 2 轮；
      评委同向率 81%；人工抽检 40 条（说明 20 / 发现 20）
哪几项变了：
  加权误报率 41% → 29%（降 12pt）← 主指标，过门槛、已复现
  blocker 级误报 2 → 0
  召回率 54% → 53%（噪声范围内，不算退化）
  事实准确率 3.8 → 4.0；可读性 4.1 → 4.2
  旅程 why 覆盖 92% → 92%（无变化）
成本：单 diff token +18%，耗时 +11%，在预算内
结论：采纳。理由：加权误报下降且 blocker 级归零，召回未退化，成本可接受。
验证：TDD 五步绿（用例 3 条新增，冻结后未改）；发版闸门 55 组全绿。
回退：p-2026-11-24-c 保留，点「回退到此轮」5 分钟内生效。
```

不采纳时同样要给理由，且必须是可核对的理由（哪项没达标、差多少），不允许写「效果不明显」：

```
结论：不采纳。原因：召回率 54% → 47%（-7pt，超噪声），误报的下降是用「少报」换来的。
保留为候选，下一轮只在这一项上继续。
```

### 4.2 可视化：用户在看迭代时要确认的五件事

不规定实现，只规定「必须看得到」。页面在轮次进行中就要更新，报告只是副产品。

| 用户的问题 | 界面必须给出 |
|---|---|
| 这轮到底改了什么 | 策略包的人话摘要（2~3 行）+ 逐字段 diff（旧值/新值/影响面）；代码类改动给补丁与改动文件清单 |
| 比上一轮好在哪、证据是什么 | 主指标卡（当前值/上轮值/差值/是否过门槛/同向率）+ 胜负平各 2 条可点开的样例（并排看两份产物原文） |
| 会不会把平台改坏 | TDD 五步状态条（①用例草稿 ②冻结 ③跑红 ④实现 ⑤跑绿）+ 红绿输出摘要 + 闸门四项结论 + 未通过用例清单（点开看断言） |
| 花了多少 | 本轮与累计 token / 费用 / 耗时；预算剩余；超阈值时红字 |
| 不满意能不能退 | 每轮一个「回退到此轮」；历史里能查到每轮改了什么、谁批的、为什么退 |

另有两条硬要求：进度实时可见（第几轮、第几步、哪个基准 diff、X/Y），**不允许「跑完给你一份报告」的黑盒**；任何失败当场说明卡在哪一步、下一步能做什么。

### 4.3 人机闸门与安全边界

三档，按「改的东西会不会影响平台正确性」划分：

| 档 | 范围 | 谁能触发 | 标注要求 |
|---|---|---|---|
| A 自动跑、必须标注 | 提示词包、上下文配方、执行者配置、评审粒度的候选变更；只在候选区/影子模式生效，不进主线 | 平台自动 | 界面上标「候选 · 未生效」，并注明未过人审 |
| B 必须人工点头 | 任何进主线的策略包变更；平台代码改动的两个节点（确认用例、合并主线）；成本上限与默认开关的修改；评分与裁决规则的任何改动 | owner 或评审负责人 | 记录批准人与时间，附结论卡链接 |
| C 禁止自动 | 鉴权与权限、数据目录与凭据处理、发版与打包脚本、**测试用例本身、基准集、金标清单、评委提示词** | 只能人工手改 | 改动必须单独提交并说明理由 |

C 档里的「测试、基准集、金标、评委提示词」是重点：它们是考卷和阅卷标准。让被考的人改考卷，指标立刻失去意义。

回退策略：

- 策略包：每轮存档上一版，一键回退，回退后自动跑一次闸门确认没坏；
- 代码类：TDD loop 的 worktree 分支保留到该轮结论落定；跑绿不自动合并，合并需人点；合并后出问题走 `git revert` 并记一条「回退记录」（哪轮、谁、原因）；
- 回退本身要产生一条效果提示（退回哪一版、当前指标回到什么水平），不能让用户不确定「到底退成功没有」。

### 4.4 里程碑建议

| 里程碑 | 范围 | 验收标准 |
|---|---|---|
| **M0 影子评估**（只评估，不改任何东西） | 建基准集与金标清单；对当前策略跑基线；出结论卡；把指标口径与防自欺规则落成代码 | ① 同一策略连续跑两次，主指标差异 ≤ 3pt（说明测量本身稳定）；② 评委同向率 ≥ 70%；③ 金标清单可用（每个仓库 30~50 条应有发现、10~20 处关键改动）；④ 能产出基线卡并被人工抽检复核通过 |
| **M1 单轮完整链路**（单点变异） | 一次只改一个载体字段；串起「提议 → 改 → 跑红 → 跑绿 → 评估 → 采纳/拒绝」；结论卡与实时进度上线 | ① 完整跑通一次全流程，机械部分 ≤ 1 天无人值守；② 被拒绝的提案同样留档且理由可核对；③ 回退演练成功一次（5 分钟内生效）；④ 闸门对代码类改动的拦截有一次真实记录（即确实拦下过不合格改动） |
| **M2 多轮 + 组合变异** | 支持同时改多个字段、连续 N 轮、留存集复现；代码类变异开放（仍走 TDD） | ① 连续 5 轮中至少 2 轮「提升」在留存集复现成功；② 不出现「主指标升但人工抽检更差」的记录（若出现，先修指标口径，不加轮次）；③ 每轮成本与耗时在预算内，累计曲线可见 |

M1 到 M2 的闸门条件值得单独写清楚：**只要出现过一次「指标变好、人觉得更差」，就停下来修指标，不允许继续加轮次**。这是防止整个 RSI 变成「优化评委而不是优化产物」的唯一有效刹车。

---

## 5 总体架构与边界

本章把第 1~4 章的口径落成工程边界：谁跑什么、放在哪个进程、复用哪些已有函数。**所有命名沿用第 3~4 章**（策略包、轮次、结论卡、主/解释/约束指标、影子评估），不另立一套。

### 5.1 组件划分与职责

| 组件 | 职责 | 放在哪 | 落到哪个文件（新增） |
|---|---|---|---|
| **变异提案器** proposer | 读指标现状 + 仓库实现，产出 1~N 个候选载体（只发散，不写盘） | 管理进程 | `manager/rsi/proposer.js` |
| **载体物化** materializer | 把提案写成带版本的策略包目录 + 回填 hash + 校验；代码类写 worktree 与补丁 | 管理进程 | `manager/rsi/materialize.js` |
| **评估器** evaluator | 组织基准集执行、调评委、算指标、算同向率、判三档结论、生成结论卡 | 管理进程（计算）+ 站点（执行） | `manager/rsi/evaluator.js`、`app/src/rsi/metrics.js` |
| **编排器** orchestrator | 一轮的状态机、预算、并发、幂等、断点续跑；**`run.json` 的唯一写者** | 管理进程 | `manager/rsi/orchestrator.js`、`manager/rsi/store.js` |
| **看板** dashboard | 第 4 个页签「自进化」：时间轴 / 变更卡 / 指标对比 / 逐条证据 / 谱系回滚 / 审计条 | 管理平台页面 | `manager/ui.html`（追加 `tab-evo`）+ `manager/rsi/view.js`（服务端视图聚合） |
| **载体校验器** | 六类 kind 的 schema 校验 + 三条边界强制 | 站点侧（受信代码目录） | `app/src/rsi/kinds/*.js` |

组件关系（实线=调用，虚线=读写磁盘）：

```mermaid
flowchart TB
  subgraph MGR["管理进程 127.0.0.1:8795 · 只认 owner 会话"]
    UI["看板 tab-evo（ui.html）"]
    MAPI["/api/rsi/* 路由"]
    ORC["编排器（run.json 唯一写者）"]
    PROP["提案器"]
    EVAL["评估器（指标/同质性/结论）"]
    VIEW["视图聚合 view.js"]
  end
  subgraph APP["站点进程 127.0.0.1:8799 · RBAC"]
    Q["queue（job: rsi-shadow / bench）"]
    ENG["explainer / detector / journey"]
    BENCH["bench（六维评分 + 匿名乱序）"]
    ART["artifactStore（reviews/）"]
  end
  BR["本地 agent 桥接 127.0.0.1:8790"]
  subgraph DISK["data/rsi/**（两边都读，只有一边写）"]
    STRAT["strategies/"]
    RUNS["runs/&lt;id&gt;/run.json"]
    EVALS["evaluations/"]
    DS["datasets/ dev+holdout"]
    FRZ["frozen.json"]
  end
  UI --> MAPI --> ORC
  ORC --> PROP
  ORC --> EVAL
  ORC --> VIEW
  ORC -->|"HTTP + 内部令牌：入队 / 查 job"| Q
  Q --> ENG --> ART
  ENG --> BR
  Q --> BENCH
  ORC -.->|写| RUNS
  EVAL -.->|写| EVALS
  PROP -.->|读| DS
  ORC -.->|校验| FRZ
  STRAT -.-> ORC
```

### 5.2 关键决策：RSI 控制器放管理进程（8795），重活留给站点（8799）

**结论：编排器、提案器、评估器的「判定逻辑」全部放管理进程；产生产物与打分的「重活」全部通过 HTTP 交给站点进程的队列。**

理由（按重要性）：

1. **控制器不能被自己评审的东西弄死。** 代码类变异要生效必须重启站点（`manager.js` 的 `startApp` 就是这么干的）。控制器若在站点里，重启即自杀，轮次永远停在半路。管理进程的设计初衷正是「站点改坏了它照样能用」（见 `manager/manager.js` 头注释 1~6 行），RSI 沿用这个性质。
2. **UI 必须在管理平台，而管理平台只认 owner。** 管理页会话是自己签的 HMAC（`signSession`/`verifySession`，且 `verifySession` 里硬编码 `if (p.r !== 'owner') return null`）；站点会话是站点内存里的、重启即失效。若控制器放站点，管理页要么跨域拿站点 cookie（站点一挂就进不去），要么复制一套 RBAC，都是新的坑。
3. **权限口径唯一。** 站点侧权限表 `ROUTE_PERMS` 里 `POST /api/bench/*` 已全部是 `owner`。RSI 复用 bench，天然要求 owner。控制器放站点就得在站点里再造一套「谁可以开轮」的判断。
4. **谁写谁负责。** `run.json` 只有一个写者（管理进程），站点侧只做**追加式**写入（job 记录、`reviews/<key>.json`、`bench/<runId>/`）。这样并发写冲突从「分布式一致性问题」降级成「单进程内的问题」。

**被否方案与它的问题：**

| 方案 | 为什么不选 |
|---|---|
| A. 控制器放站点（8799） | 站点重启打断轮次；候选代码改坏站点后无法自救（改成回滚要靠人手动重启）；与「管理页只认 owner」的权限模型冲突；把评委/评测的负载压在被评审的同一进程上，测得慢还可能互相干扰计时 |
| B. 独立第三个进程（8797） | 多一个要部署、要守护、要在发布包里多一个入口的东西；当前项目是「管理进程 + 站点进程」两个入口的零依赖形态，加第三个不划算。**留作 M3 的可选项**（当需要多候选并行且互不干扰时再拆） |

**进程、端口、调用方向：**

| 调用方向 | 方式 | 身份 | 说明 |
|---|---|---|---|
| 浏览器 → 8795 | HTTP + `argus_mgr` cookie | owner 会话（12h） | 看板、闸门、回退全部走这条 |
| 8795 → 8799 | HTTP，仅 127.0.0.1 | **内部令牌** `X-Argus-Internal` | 只允许 4 类动作：入队 rsi 任务、查 job、读 bench run 摘要、读 review 摘要 |
| 8799 → 8790 | HTTP SSE | 站点自己的 agent 配置 | 站点已有（`engine/agent.js`） |
| 8795 → 8790 | HTTP SSE | 管理进程自己的 `cfg.bridgeUrl` | 已有（`askBridge`），提案器复用它做「读仓库 + 发散」 |
| 8795 / 8799 → `data/rsi/**` | 文件 | 进程用户 | 见 5.2.2 写权限表 |

#### 5.2.1 内部令牌（新增，最保守做法）

站点当前的鉴权只有「用户会话」一种。管理进程没有站点口令，所以需要一条最小的内部通道：

- 令牌文件：`<dataDir>/rsi/internal.token`（0600，首次由站点生成，32 字节 hex）。管理进程读同一个 `cfg.dataDir` 下的同一份文件。
- 站点在 `routePerm` 判定**之前**识别：`req.headers['x-argus-internal'] === token` 且 `req.socket.remoteAddress` 属于回环 → 视为 `{ role:'owner', username:'rsi-controller', internal:true }`，但**只对白名单路径生效**。
- 白名单：`POST /api/rsi/internal/enqueue`、`GET /api/rsi/internal/job`、`GET /api/rsi/internal/bench`、`GET /api/rsi/internal/review`。其余路径即使带对令牌也按普通请求走 RBAC。
- 泄漏后果与兜底：令牌泄露 ≈ 拿到「入队 RSI 任务 + 读产物摘要」的能力，不等于拿到用户管理/设置/发版权限。轮换：删掉令牌文件后重启站点即重建（写进运维步骤）。

> **假设**：管理进程与站点用同一个 `dataDir`（当前 `manager.js` 的 `cfg.dataDir` 默认就是 `app/data`，且源码工作区模式下 `startApp` 强制二者一致）。若未来两边数据目录分离，内部令牌改为显式配置项。

#### 5.2.2 写权限表（防并发写冲突的第一道）

| 路径 | 写者 | 读者 |
|---|---|---|
| `data/rsi/runs/<id>/run.json` | 仅管理进程 | 两边 |
| `data/rsi/strategies/**` | 仅管理进程 | 两边（站点读 active pack） |
| `data/rsi/evaluations/**` | 仅管理进程 | 两边 |
| `data/rsi/frozen.json` | 仅管理进程（owner 触发） | 两边 |
| `data/rsi/datasets/**` | **只有人**（owner 手工/导入），管理进程只读 | 两边 |
| `data/rsi/logs/**.jsonl` | 仅管理进程追加 | 两边 |
| `data/meta/jobs.*.json` | 仅站点（`InProcessQueue._persist`） | 两边 |
| `data/reviews/*.json` | 仅站点（`mergeSave` 合并写） | 两边 |
| `data/bench/<runId>/` | 仅站点（`bench.saveRun/saveJudge`） | 两边 |

#### 5.2.3 失败降级

| 故障 | RSI 能否继续 | 行为 |
|---|---|---|
| 管理进程挂了 | 站点正常跑评审，RSI 停 | `run.json` 的 `stage` 已落盘；重启管理进程后 `orchestrator.resume()` 从最后完成的 stage 续跑（幂等键见 7.5）。**不重跑已完成阶段。** |
| 站点挂了 | 部分继续 | 已入队的 job 由 `queue.resume()` 在站点重启后接着跑（现有机制）；编排器每次 `GET /api/rsi/internal/job` 失败 3 次 → `stage=blocked`（不是 failed），看板显示「站点未运行，点这里启动」并给一个「启动站点」按钮（复用 `/api/start`）。站点起来后自动回到原 stage。 |
| 桥接（8790）挂了 | 数据类变异可以继续 | 提案器不可用 → 只允许「人工写 pack」路径（看板提供 JSON 编辑器）；评估阶段不需要桥接（走站点直连模型或已有 agent 配置）。若本次变异选的是 `agent` 执行者，则该变异 `failed(AGENT_UNAVAILABLE)`，不影响其他候选。 |
| 磁盘满 / 写盘失败 | 不能 | `stage=failed(RSI_IO)`，保留内存态与已写部分，看板给「清理旧轮次」入口（`bench` 目录 TTL 见 11.2 风险 6）。 |

### 5.3 与已有能力的复用清单（不另造一套）

| 能力 | 复用哪个函数/路由 | 怎么用 | 需要改吗 |
|---|---|---|---|
| 队列入队与续跑 | `queue.enqueue(type,payload,label)` / `queue.get(id)` / `queue.resume()`（`app/src/queue/inqueue.js`） | 新增 job 类型 `rsi-shadow`，用 `queue.on('rsi-shadow', handler)` 注册（与 `bench.js` 的 `queue.on('bench', handler)` 同法） | 否 |
| 进度回传 | `job.progress` + `ctx.report()/ctx.touch()/ctx.isCanceled()` | 编排器轮询 `/api/job?id=` 拿 progress（环形 200 条已有上限） | 否 |
| 产物落盘 | `artifacts.storeKey/repoHash/loadReview/saveReview/listReviews`（`app/src/storage/artifactStore.js`） | A/B 两份产物各存成一份 `reviews/<随机key>.json`（同 `bench.copyReview` 的手法：随机 key 深拷贝） | 否 |
| 评测台（评委+六维+乱序） | `bench.createRun(...)` → 入队 `type:'bench', payload:{runId, judgeOnly:true}` → `bench.buildReportData(runId)`；`bench.shuffledVersionIds/weightedAvg/DIMS/DEFAULT_WEIGHTS` | **RSI 不写评委**：A/B 两份产物凑成 bench 的一个 run（两份版本），剩下的匿名乱序、六维打分、逐 hunk 续跑、报告装配全部白拿 | 否 |
| 运行日志 | `runlog.write/api/model/agent/error`（`app/src/core/runlog.js`） | RSI 阶段事件用 `kind:'rsi'` 写进同一份 `data/logs/run-*.jsonl`；**自动获得打码 + 截断 + 保留天数** | 否（新增一个 `rsi()` 快捷方法，1 行） |
| 隔离 worktree | `core/worktree.prepareAgentWorkspace/releaseAgentWorkspace/gc` | 影子评估让 agent 读「目标提交」而非用户工作区；引用计数已处理并发 | 否 |
| TDD 五步 | `POST /api/dev/{open,tests,confirm,red,impl,green}`（`manager.js`）+ `guardPaths/extractPatch/applyPatchText` + `TEST_PATH_RE/IMPL_PATH_RE` | 代码类变异的**唯一**落地通道，RSI 只做「触发 + 读结果」 | 否（只需支持 `goal` 里注入策略包说明） |
| 发版闸门 | `node tests/run-all.js --fast` + `tests/guards/g4-release-gate.js` | 约束指标「闸门是否全绿」的判据；合并前跑一次 | 否 |
| 模型调用 | `llm.llmChatWith(cfg, messages)` / `llm.reviewModelsInUse(mode)` | 提案器与评估器调模型 | **是**：`llmChatInner` 里 `temperature: 0.3` 是硬编码，需参数化（默认 0.3 保持等价） |
| 成本预估 | `cost.estimateGeneration/estimateFromFiles`（含 `PRICE`、`OUT_PER_HUNK`） | 开轮前估预算、超阈值要求确认（与站点 `/api/estimate` 同口径） | 否 |
| 说明质量信号 | `engine/critic.js`（五类问题 + unsupported 标注） | 解释指标「无依据断言率」 | 否 |
| 发现置信度 | `engine/verify.js` | 解释指标「可操作性 / 高置信占比」 | 否 |
| 管理页样式与轮询 | `manager/ui.html` 的 `.card/.chip/.kv/pre/logbox`、`nav button[data-tab]`、`setInterval(refresh,2000)`、`renderProg` 的空转提示 | 第 4 个页签零框架追加 | 是（追加，不改既有） |
| 管理页鉴权 | `signSession/verifySession/checkLogin` | 全部 `/api/rsi/*` 默认已被「默认拒绝」拦截（非 PUBLIC 即要求会话） | 否 |

**一句话**：RSI 的新增代码只有「提案 + 物化 + 编排 + 指标判定 + 看板」五块，其余全是接线。

### 5.4 一条必须写清的通用约束：策略包怎么被产线读到

产线（站点日常评审）现在用的是**代码里的常量**：`explainer.js` 的 `SYSTEM_PROMPT`、`detector.js` 的 `FINDINGS_SYSTEM`、`flowchart.js` 的 `FLOWCHART_PROMPT`、`bench.js` 的 `JUDGE_SYSTEM`（评委）。

为了让「改提示词」变成可版本化、可 diff 的载体，M1 必须做一件事：**把前三个常量物化成内置策略包 `strategies/builtin/v1/pack.json`，内容与常量逐字节等价**，产线读取顺序为：

```
payload.packRef（影子评估显式指定）
  → data/rsi/active.json 指向的 active pack
  → 内置包 strategies/builtin/v1
```

好处有三个，都很实在：

1. 任何一轮都能 diff 出「相对当前代码改了什么」（内置包是基线，不是「凭记忆」）；
2. 影子评估只需在 payload 里带 `packRef`，不改代码就能让同一套 explainer 跑两个策略；
3. 回退 = 把 `active.json` 指回上一版（`frozen.json` 不参与，无需重启）。

`JUDGE_SYSTEM`（评委提示词）**不进策略包**，它属第 4 章 C 档，只在冻结清单里以 hash 形式出现——这是第 6.5 节三条边界之一。

### 5.5 对第 3 章假设的工程影响（详见 11.4）

第 3 章有几处假设会直接改变工程规模（基准集 5~8 仓库/30~50 diff、关键改动清单一次性标注、M2 才开放代码类变异）。我的处理是：**按她的数字设计，但把所有「规模」都做成配置项 + 预检**——基准集条数、样本门槛、预算上限都在 `datasets/manifest.json` 与 `run.budget` 里，不写死在代码里；规模不够时按第 3 章口径降级为「方向性观察」，而不是报错。具体修正建议集中在 11.4，不在正文里回改她的原文。

---

## 6 变异载体规范（「不设限」怎么工程化）

### 6.1 目录布局与清单文件

```
data/rsi/
  strategies/
    builtin/v1/{pack.json, payload.json}            # 内置包 = 现有常量物化（只读）
    p-2026-11-24-c/v2/{pack.json, payload.json, fewshots.md}
    p-2026-11-25-a/v3/{pack.json, payload.json}
    p-code-2026-12-01/v1/{pack.json, payload.json, tests.patch, impl.patch}
  active.json                                        # {"packRef":"strategies/p-2026-11-24-c/v2","by":"owner:x","at":"…"}
  kinds.json                                         # 声明启用了哪些 kind（只有声明，无代码）
  frozen.json                                        # 冻结 hash（见 8.3）
  datasets/{manifest.json, dev/*.json, holdout/*.json}
  runs/<runId>/{run.json, pack-diff.json, stages/*.json}
  evaluations/<evalId>/{summary.json, judge.json, hunks.jsonl}
  logs/run-<runId>.jsonl
```

`pack.json` 字段（**必填项加粗**）：

| 字段 | 类型 | 说明 |
|---|---|---|
| **id** | string | `p-<日期>-<字母>` 或 `builtin` |
| **version** | int | 同 id 下递增；一个版本一份目录，不可原地改 |
| **kind** | enum | `prompt` / `context` / `executor` / `granularity` / `rubric` / `code` |
| **appliesTo** | string[] | ⊆ `explain` / `findings` / `journey` / `flowchart` / `judge-weights` |
| **payloadRef** | string | 相对本目录的文件名（`payload.json` / `impl.patch` …） |
| **hash** | string | `sha256:<payloadRef 内容的 hash>`，物化时回填；**不含 pack.json 自身**（避免自引用） |
| **author** | string | `human:<用户名>` 或 `model:<模型名>` |
| **createdAt** | string | ISO 8601 UTC |
| riskTier | enum | `low` / `medium` / `high`（缺省按 kind 推导：prompt/context/executor/granularity=low，rubric=medium，code=high） |
| **touches** | object[] | 影响面声明，见下 |
| dependsOn | string[] | 需要先生效的 packRef |
| rollbackTo | string | 上一版 packRef（内置包填 `builtin/v1`） |
| parents | string[] | 谱系（提案来自哪几轮） |
| provenance | object | `{run, objective, metricSnapshot}` |
| status | enum | `candidate` / `active` / `archived` / `rejected` |

`touches[]` 每项：`{ "path": "<kind 命名空间内的路径>", "op": "add|replace|remove", "humanDesc": "<一句人话>" }`。
`path` 必须在 kind 的 `allowedTouchPaths` 内（见 6.4），`humanDesc` 直接用于看板的「本轮变更卡」——**不允许界面自己翻译 diff，人话由提案者写、由校验器限长**（≤120 字）。

示例（第 4.1 节那张结论卡对应的策略包）：

```json
{
  "id": "p-2026-11-25-a", "version": 3, "kind": "context",
  "appliesTo": ["findings"], "payloadRef": "payload.json",
  "hash": "sha256:9f2c…", "author": "model:glm-4.6",
  "createdAt": "2026-11-25T06:02:11Z", "riskTier": "low",
  "touches": [
    { "path": "findings.materials.siblingHunks", "op": "add",
      "humanDesc": "检查阶段上下文：单 hunk → 单 hunk + 同文件其余 hunk 概要（≤400 字）" },
    { "path": "findings.executor.temperature", "op": "replace",
      "humanDesc": "发现阶段温度 0.3 → 0，模型不变" }
  ],
  "dependsOn": [], "rollbackTo": "strategies/p-2026-11-24-c/v2",
  "parents": ["p-2026-11-24-c"],
  "provenance": { "run": "r-2026-11-25-01", "objective": "weighted-false-positive" },
  "status": "candidate"
}
```

> 一个候选**只能有一个 kind**（第 4 章 M1 是「单点变异」）。同时改多个载体 = 多个候选，组合变异属 M2（见 7.1 的 `candidates[]`）。

### 6.2 六类载体的 payload schema

#### ① `prompt`（提示词包）

```json
{
  "$schema": "rsi/prompt@1",
  "target": "explain",
  "system": "你是资深代码评审助手。会给你同一文件内的若干处代码变更……",
  "fewShots": [
    { "input": "[HUNK_ID] 3f2a1b9c\n```diff\n@@ -1,3 +1,4 @@\n+if (!x) return;\n```",
      "output": "### [3f2a1b9c] a.js @@ -1,3 +1,4 @@\n**改动逻辑**：…" }
  ],
  "outputContract": { "mustContain": ["HUNK_ID"], "tolerance": "lenient" },
  "lang": "zh"
}
```

校验器限制：`system` ≤ 8000 字；`fewShots` ≤ 3 条、每条 ≤ 2000 字；`tolerance` ∈ `{strict, lenient}`。`fewShots` 是提示注入的天然入口——**校验器不做语义审查**（做不到也不该假装做到），风险由第 4 章 B 档人工闸门兜住，这一点在 11.2 风险表里单列。

#### ② `context`（上下文配方）

```json
{
  "$schema": "rsi/context@1",
  "target": "findings",
  "materials": [
    { "ref": "intent.md",                     "order": 5,  "budgetChars": 2000 },
    { "ref": "hunk.diffText",                 "order": 10, "budgetChars": 9000, "required": true },
    { "ref": "rules.block",                   "order": 15, "budgetChars": 1500 },
    { "ref": "file.siblingHunks.summary",     "order": 20, "budgetChars": 400 },
    { "ref": "kb.retrieve",                   "order": 30, "topK": 3, "budgetChars": 2400 },
    { "ref": "agentCtx.dir",                  "order": 40, "note": ".argus/ 索引" }
  ],
  "orderMode": "byOrder",
  "truncate": "drop-optional"
}
```

`ref` **是闭集**（枚举在 `app/src/rsi/kinds/context.js` 里），这是「不设限」的真实边界：你可以任意组合平台已经能提供的材料、任意排序、任意裁剪预算；但要求一种平台还没采集的数据 = 改代码，必须走 `code` 类。`agentCtx.dir` 复用现有的 `agentctx.materializeAgentCtx`（已实现 `.argus/intent.md` + `.argus/kb/` 落盘）。

#### ③ `executor`（执行者配置）

```json
{
  "$schema": "rsi/executor@1",
  "target": "findings",
  "mode": "parallel",
  "models": [
    { "ref": "main",              "temperature": 0 },
    { "ref": "deepseek-chat",     "temperature": 0.2 }
  ],
  "agents": [{ "ref": "claude", "enabled": true }],
  "timeoutMs": 120000, "retries": 1,
  "arbitrator": { "enabled": true, "ref": "main" }
}
```

`models[].ref` ∈ `{"main"} ∪ settings.reviewModels[].name`；`agents[].ref` ∈ `settings.reviewAgents[].name`。**payload 里不允许出现 `apiKey` / `baseUrl` / `token`**（凭据只能来自站点设置，见 6.5）。`temperature` 需要 5.3 里那条 `llm.js` 参数化改动才能生效。

#### ④ `granularity`（评审粒度）

```json
{
  "$schema": "rsi/granularity@1",
  "explain":  { "unit": "hunk", "batch": 1 },
  "findings": {
    "unit": "hunk",
    "minSeverity": "minor",
    "categories": { "bug": true, "security": true, "performance": true,
                    "concurrency": true, "design": true, "test-missing": true, "style": false }
  },
  "severityWeight": { "blocker": 3, "major": 2, "minor": 1, "info": 1 }
}
```

`severityWeight` 就是第 3.3.2 节加权误报率的权重。它属「评分规则」，**只能收紧**：校验器强制 `新权重[d] ≥ 基线权重[d]`（放宽"info"的权重等于允许刷噪音，直接拒），`minSeverity` 不得低于基线。

#### ⑤ `rubric`（评分与裁决规则）

```json
{
  "$schema": "rsi/rubric@1",
  "weights": { "factual": 30, "insight": 20, "completeness": 15,
               "actionable": 15, "clarity": 10, "grounding": 10 },
  "agreementThreshold": 0.70,
  "minSamples": { "hunks": 30, "humanAudit": 10 },
  "significance": { "method": "bootstrap", "iterations": 2000, "alpha": 0.05 },
  "wordDiffExcludeRatio": 0.40
}
```

校验器：`weights` 归一化到 100（复用 `bench.normalizeWeights`）；`agreementThreshold ≥ 0.70`、`minSamples.* ≥ 基线`、`alpha ≤ 0.05`、`wordDiffExcludeRatio ≤ 0.40`——**四道都是"只能更严"**。`system`（评委提示词）在这里连字段都不存在，写了就拒（未知字段白名单）。

#### ⑥ `code`（平台代码）

```json
{
  "$schema": "rsi/code@1",
  "branch": "rsi/r-2026-12-01-01",
  "baseCommit": "3f2a1b9",
  "worktree": ".devwt/rsi-r-2026-12-01-01",
  "testsPatchRef": "tests.patch",
  "implPatchRef": "impl.patch",
  "files": ["app/src/engine/explainer.js"],
  "tdd": {
    "testsConfirmedAt": null, "testsConfirmedBy": null,
    "red":  { "code": null, "at": null },
    "green": { "code": null, "at": null }
  },
  "gate": { "testsAllGreen": null, "coverageOk": null, "guards": null, "versionMatch": null }
}
```

`code` 类**不接受内联脚本**：只接受两个 patch 文件引用，由 `guardPaths` 校验路径（沿用 `TEST_PATH_RE` / `IMPL_PATH_RE` 并追加负向黑名单），由 `git apply --check` 校验可应用性。

### 6.3 扩展机制：新增一类载体不改平台代码

**做法**：kind 是注册表驱动，不是 switch-case。

```
app/src/rsi/kinds/
  index.js          # 扫描目录 + 注册表 + 统一入口 validate(kind, payload)
  prompt.js
  context.js
  executor.js
  granularity.js
  rubric.js
  code.js
  <新 kind>.js      # 新增一个文件 = 新增一类载体
```

每个 `<kind>.js` 导出纯对象，**没有框架钩子、没有生命周期**：

```js
module.exports = {
  schema: 'rsi/xxx@1',
  appliesTo: ['explain', 'findings'],
  allowedTouchPaths: ['xxx.materials', 'xxx.order'],
  baseline: () => require('../../../data/…') || {},   // 用于「只能收紧」比较，可选
  validate(payload) { return { ok: true, errors: [] }; }   // 纯函数
};
```

`data/rsi/kinds.json` 只放声明（`{ "enabled": ["prompt","context","executor","granularity","rubric","code"] }`）。

> **安全要点（必须写死）**：`data/` 是可被上传/写入的数据目录，**绝不能从 `data/rsi/` `require()` 任何文件**——那等于把「新增一类载体」变成「在平台进程里执行任意代码」，与第 4 章 C 档直接冲突。校验器只能来自受信的代码目录 `app/src/rsi/kinds/`。`kinds.json` 只决定「启用哪几个」，不决定「加载哪段代码」。

**校验器最少要检查什么**（每条都是 fail-closed，任一不过即拒绝开轮）：

| # | 检查 | 实现要点 | 失败文案 |
|---|---|---|---|
| 1 | 字段白名单 | 未知字段直接拒（防夹带 `apiKey`、`command` 之类） | `未知字段：payload.apiKey` |
| 2 | 类型与长度上限 | 每个字符串 `maxChars`、数组 `maxItems`；超限即拒 | `fewShots 超过 3 条` |
| 3 | 不可执行任意代码 | 禁止 `command/exec/spawn/shell/eval/require/import/script` 等键名；`code` 类只接受 `*PatchRef` | `payload 含可执行字段：script` |
| 4 | 不含密钥 | 正则 `sk-[A-Za-z0-9_\-]{6,}`、`Bearer\s+`、`(api[_-]?key\|token\|password\|secret)\s*[:=]` | `payload 疑似含凭据` |
| 5 | 引用闭集 | `materials[].ref`、`models[].ref`、`agents[].ref` 必须在枚举内 | `未知材料引用：repo.graph` |
| 6 | 只能收紧 | `rubric`/`granularity` 与基线逐项比较，放宽即拒 | `agreementThreshold 0.6 < 基线 0.70（不允许放宽）` |
| 7 | 影响面一致 | `touches[].path ∈ allowedTouchPaths`，`appliesTo ⊆ kind.appliesTo` | `touches 越界：/etc/passwd` |

第 1、3、4 三条**同时**是「不可触碰凭据」的强制手段之一（另两条见 6.4）。

### 6.4 「发散不设限」的三条边界，以及它们在代码里怎么被强制

第 2 章 G-3 要求「只规定载体格式，不规定只允许改哪几类」。第 4 章 C 档又划了三条不可动的红线。二者不矛盾——**红线不靠提示词、不靠规范文档，靠三处 fail-closed 判据**：

| 红线 | 代码机制 | 落在哪 | 错误码 / 返回 |
|---|---|---|---|
| **① 不可改考卷**（测试 / 基准集 / 金标） | (a) 冻结 hash：`tests/**` **既有**文件、`data/rsi/datasets/**`、`app/src/rsi/metrics.js` 的 sha256 存 `frozen.json`，每轮开始与每次结论前校验；(b) 代码类实现补丁的路径守卫追加负向断言：`tests/`、`app/test/`、`data/rsi/datasets/` 一律拒绝（现有 `IMPL_PATH_RE` 已拦 tests/，需补 datasets/） | `manager/rsi/freeze.js`、`manager.js` 的 `IMPL_PATH_RE` | `RSI_FROZEN_MISMATCH`（409，带 `{field, expect, actual}`）、`RSI_PATCH_TOUCHES_EXAM`（400） |
| **② 不可改评委提示词** | `JUDGE_SYSTEM` 的 sha256 进冻结清单；`bench.js` 增导出 `judgePromptHash()`（1 行，`crypto.createHash('sha256').update(JUDGE_SYSTEM)`）；`rubric` payload 校验器**没有** `system` 这个字段 | `freeze.js` + `kinds/rubric.js` | `RSI_FROZEN_MISMATCH`、`未知字段：system` |
| **③ 不可触碰凭据与网络出口** | (a) 6.3 表第 3/4 条（禁可执行字段 + 禁凭据正则）；(b) 代码类补丁黑名单：`app/config.yaml`、`app/src/core/auth.js`、`data/settings.json`、`data/users.json`、`*.env`、`app/src/engine/llm.js` 的 `resolveLLM/resolveReviewModel` 段；(c) agent 侧沿用桥接的只读白名单，RSI 不开写权限 | `kinds/*.js` + `rsiGuard.js`（独立于 manager 的 `guardPaths`，避免污染 TDD 口径） | `RSI_PAYLOAD_SECRET`、`RSI_PATCH_FORBIDDEN_PATH` |

**为什么不能只写规范**：三条红线里的每一条都能被「模型的善意」绕过（它不知道那是红线，或者它觉得自己在帮忙）。所以判据必须在**写盘之前**、在**跑测试之前**、在**调评委之前**各有一道。三道都过不了，就不存在「先跑一卷看看」。

**冻结清单与 TDD 的冲突及解法**（这是个真问题，必须写清）：TDD 第 1 步会**新增** `tests/checks/x.js`，若把 `tests/` 整目录 hash 冻结，TDD 永远过不了预检。解法：冻结的是「**既有文件的 hash 集合**」——新增文件放行，修改或删除既有文件即视为改考卷。校验逻辑只需比对 `frozen.testsExisting` 里列出的每个 path 是否存在且 hash 一致。

---

## 7 一轮迭代的编排：状态机、时序、预算

### 7.1 状态机

`stage` 是 `run.json` 里唯一的进度真相（单一写者，见 5.2）。

| 状态 | 进入条件 | 退出条件 | 失败处理 |
|---|---|---|---|
| `proposed` | `POST /api/rsi/run/open` 通过三道预检：冻结 hash 一致、预算未超累计上限、目标策略存在 | 提案产出 ≥1 个候选 → `materialized`；0 个候选 → `canceled(NO_CANDIDATE)` | 预检失败 → `failed`，**0 次重试**（要人改配置）；提案器超时/桥接不可用 → 走「人工写 pack」路径，仍无候选则 `canceled` |
| `materialized` | 候选目录写盘 + hash 回填 + 6.3 七条校验全过 | → `shadow-evaluating` | 校验失败 → `failed(RSI_PAYLOAD_*)`，**不重试**（人改 payload）；写盘失败 → `failed(RSI_IO)`。**幂等**：同 `packRef`+同 hash 已存在则直接复用，不重写 |
| `shadow-evaluating` | 基准集 `dev` split 载入、可用 hunk ≥ 1 | 全部 diff 产出 A/B 产物 → `comparing`（非 code）；code 类 → `tdd-loop` | 单 diff 失败重试 3 次（2s/8s/30s 退避）后标记 `excluded`；`excluded / total > 20%` → `failed(RSI_TOO_MANY_EXCLUDED)`；站点不可达 → `blocked`（可自动恢复，不算失败） |
| `tdd-loop`（仅 `kind=code`） | 收到人工闸门 ①（`/gate/confirm-tests`） | ⑤ 跑绿通过 → `comparing`；跑红/跑绿失败 → `rejected(TDD_RED)` | 跑绿失败允许回喂重生成实现**一次**（复用 `dev.greenOut` 回喂机制）；两次仍红 → `rejected`，worktree 保留、不合并。**绝不回退到上一状态重跑用例**（用例已冻结） |
| `comparing` | 评委可用、冻结 hash 二次校验通过 | 三档结论 + 结论卡生成 → `decided` | 单 hunk 评委解析失败重试 2 次（复用 `bench.judgeRun` 的既有重试），仍失败 `excluded`；可用样本 < 30 → `decided(inconclusive)`（不是 failed） |
| `decided` | `verdict ∈ {adopted, rejected, inconclusive}` + 约束指标一票否决已判 | 人点「采纳/驳回」→ `recorded` | 结论卡生成失败 → `failed(CONCLUSION_BUILD)`，但 metrics 已落盘可手工核对 |
| `recorded` | 写终态 + 谱系 + 回退点 + 审计条 | 终态 | — |
| `blocked` | 站点/桥接不可达（可恢复） | 依赖恢复后**回到中断时的 stage** | 不消耗重试次数，但超过 `budget.maxWallClockMs` 仍转 `failed(TIMEOUT)` |
| `canceled` | 任一非终态收到 `POST /api/rsi/run/{pause,cancel}` | 可 `resume` 续跑（`decided` 之后不可） | 保留半成品 |
| `failed` | 不可自愈的错误 | 只能人处理后再开新轮 | `error: {code, message, at, stage}` |
| `rolled-back` | `recorded` 之后执行回退 | 终态（**新建**一条 run 记录，`rollbackOf` 指向原 run，不覆盖原记录） | 回退后自动跑一次闸门；闸门不全绿 → `failed(ROLLBACK_GATE_RED)` 并提示人工介入 |

状态流转：

```mermaid
stateDiagram-v2
  [*] --> proposed
  proposed --> materialized: 提案至少 1 个
  proposed --> canceled: 无候选
  proposed --> failed: 预检不过
  materialized --> shadow_evaluating
  materialized --> failed: 校验或写盘失败
  shadow_evaluating --> tdd_loop: kind 为 code
  shadow_evaluating --> comparing: 数据类载体
  shadow_evaluating --> blocked: 站点不可达
  shadow_evaluating --> failed: excluded 超 20%
  tdd_loop --> comparing: 跑绿通过
  tdd_loop --> decided: 跑红或跑绿失败即 rejected
  comparing --> decided
  comparing --> failed: 结论卡生成失败
  decided --> recorded: 人点采纳或驳回
  recorded --> rolled_back: 回退
  blocked --> shadow_evaluating: 站点恢复后续跑
  decided --> canceled: 取消
  shadow_evaluating --> canceled: 取消
```

`decided` 之后必须有人的动作才进 `recorded`——这就是第 4 章 B 档在状态机上的落点：**没有人工闸门 ②，轮次永远停在 `decided`**，不会自己进主线。

### 7.2 一轮的时序（标出两个人工闸门）

```mermaid
sequenceDiagram
  autonumber
  actor O as owner-人
  participant UI as 看板-8795
  participant ORC as 编排器-8795
  participant PROP as 提案器-8795
  participant APP as 站点-8799-队列
  participant BR as agent桥接-8790
  participant BEN as bench评委-8799
  participant EV as 评估器-8795

  O->>UI: 开一轮（策略 id / 目标指标 / 预算 / split=dev）
  UI->>ORC: POST /api/rsi/run/open
  ORC->>ORC: 预检①冻结hash ②预算 ③策略存在
  ORC->>PROP: propose({objective, baselinePack, metricsNow})
  PROP->>BR: /explain（kind=dev，只读仓库 + 现状指标）
  BR-->>PROP: 候选载体清单（JSON）
  PROP-->>ORC: candidates[1..N]
  ORC->>ORC: materialize → strategies/<id>/v<n>/（stage=materialized）
  loop dev 集每个 diff（≤2 并发）
    ORC->>APP: enqueue rsi-shadow{packRef:A(基线), diffId}
    ORC->>APP: enqueue rsi-shadow{packRef:B(候选), diffId}
    APP-->>ORC: {jobId}
  end
  loop 轮询
    ORC->>APP: GET /api/rsi/internal/job?id=
    APP-->>ORC: {status, progress[]}
  end
  Note over APP: 站点内 explainer/detector 按 packRef 生成<br/>产物写 reviews/<key>.json，A/B 各一份
  alt kind=code（M2）
    ORC->>UI: 需要人工闸门 ①（确认用例）
    O->>UI: 阅读用例补丁 → 确认冻结
    UI->>ORC: POST /api/rsi/run/gate/confirm-tests
    ORC->>APP: 站点侧 TDD 五步（tests→confirm→red→impl→green）
    APP-->>ORC: {red, green, gate}
  end
  ORC->>BEN: 入队 type=bench{runId, judgeOnly}（A/B 匿名乱序 + 双次评分）
  BEN-->>ORC: bench/<runId>/judge.json（逐 hunk 六维 + 幻觉清单）
  ORC->>EV: compute(run, judge, humanAudit)
  EV-->>ORC: 三档结论 + 五字段结论卡 + 约束指标判定
  ORC->>ORC: stage=decided（写 run.json）
  Note over O,UI: ★ 人工闸门 ②（采纳 / 驳回 / 回退）
  O->>UI: 看指标卡 + 抽检 10% → 点「采纳」
  UI->>ORC: POST /api/rsi/run/decide {verdict, reason}
  ORC->>ORC: stage=recorded（写谱系 + 回退点 + 审计条）
  ORC-->>UI: 结论卡 + 回退按钮
```

**两个人工闸门**：
- **闸门 ①「确认用例」**：只在 `kind=code` 出现。它是 TDD 第 2 步（`POST /api/dev/confirm`）的 RSI 包装。**不加这道闸门，代码类变异就等于让模型自己出题自己答。**
- **闸门 ②「采纳/驳回」**：所有轮次都要过。它是第 4 章 B 档的唯一入口，也是 `decided → recorded` 的唯一路径。

### 7.3 与 TDD loop 的接口

代码类变异**不新写一套 TDD**，而是把 `manager.js` 的五步按 RSI 的顺序编排一遍：

| TDD 步骤 | RSI 里谁触发 | 失败怎么办 |
|---|---|---|
| 补用例（`/api/dev/tests`） | 编排器自动（`goal` 里注入策略包说明 + 「先失败」要求） | 补丁没抽出来 → 自动再要一次纯补丁（现有机制）；仍失败 → `failed(TDD_TESTS)`，候选丢弃。**不重试第三次**（省预算） |
| 冻结（`/api/dev/confirm`） | **人工闸门 ①**（owner 点确认） | 人拒绝 → `canceled(TDD_GATE_REJECTED)`，worktree 清理 |
| 跑红（`/api/dev/red`） | 编排器自动 | 退出码 0（全部通过）= 新用例可能没断到新行为 → `failed(TDD_RED_SUSPECT)`，要求人看，不自动往下走 |
| 实现（`/api/dev/impl`） | 编排器自动 | 补丁越界（动了 tests/）→ `failed(TDD_PATCH_GUARD)`（现在是 `guardPaths` 直接抛错，RSI 只需抓错） |
| 跑绿（`/api/dev/green`） | 编排器自动 | 失败 → 回喂一次重生成实现（现有 `retryNote` 机制）；两次仍红 → `rejected(TDD_RED)`，**worktree 保留到本轮结论落定**（第 4 章 4.3 要求） |
| 闸门（发版闸门 / 合并） | 编排器跑 `tests/run-all.js --fast`；**合并由人工闸门 ②** | 闸门不全绿 → 约束指标一票否决，`decided(rejected)`，即使指标变好也不采纳 |

**「跑绿通过但指标没升」怎么办**：这是最常见也最容易搞错的分支。规则：
- 代码类变异的评价顺序是「先闸门，后指标」——闸门不全绿直接 `rejected`，不看指标；
- 闸门全绿但主指标无提升 → `decided(rejected)`，**但 worktree 不立即删除**，标记 `archived-candidate`，理由写成「闸门绿、主指标未升（+0.3pt，噪声内）」；
- 只有当「指标下降且闸门绿」时，才允许把它作为**下一轮的父候选**（`links.parentRuns`），因为「改法对了但还没到位」是合法中间态。

### 7.4 预算与并发

**硬上限（写在 `run.budget`，开轮时冻结，中途不可改）**：

| 项 | 缺省 | 计在哪一层拦 |
|---|---|---|
| `maxCalls` | 400 | 评估器每次调模型/agent 前累加计数（本地计数，不依赖服务商回执） |
| `maxTokens` | 3,000,000 | 用 `cost.js` 口径**逐次累加估算**（`estimateFromFiles` 的 in/out 公式）；**不依赖 provider 返回 usage**（`llm.js` 现在不解析 usage，改成解析是 M2 的事） |
| `maxJudgeCost` | ¥20（**单列，不计入产线成本**） | 评委调用按 `OUT_PER_HUNK` 口径估算累加 |
| `maxWallClockMs` | 90 分钟（第 2.3 节目标） | 编排器每次 stage 切换前检查 `Date.now() - run.startedAt`；`blocked` 状态也算墙钟 |
| `maxExcludedRatio` | 0.20 | `excluded / total` |

**超预算的处置**：`failed(BUDGET_EXCEEDED)`，**保留半成品**：已生成的 A/B 产物留在 `reviews/`，已评分的 hunk 留在 `evaluations/<id>/judge.json`，`run.json` 记 `budget.used` 与 `exceededAt`。看板给两个按钮：「提高预算续跑」（owner，写进 `run.budgetHistory`）与「就此收敛出无结论卡」。

**并发**：
- 同一轮内，同一 diff 的 A/B 两个 job 可以并行（`queue` concurrency=2，`createQueue` 里写死 2）。
- **多个候选不并行**（M1）。M2 允许最多 2 个候选并行，隔离手段：不同 `packRef`（策略包互不影响）+ 不同 `worktree`（`.devwt/rsi-<runId>-<candId>`）+ 同一站点进程（影子评估不需要重启站点，所以端口无冲突）。
- **代码类候选的影子 A/B 在 M1 不做**（要起第二个站点实例，`manager.js` 目前是单实例 `st.child`）。M2 才做实例池：临时端口 = `appPort + 100 + slot`，独立 `dataDir` 指针（复用 `ensureSitePointer`），结束即停。这条写进 11.3「本期不做」。

### 7.5 幂等与可重入（省钱的关键）

三把缓存键，全部落在 `evaluations/cache/` 与 `bench/` 的既有目录里：

| 缓存对象 | key | 命中条件 | 复用方式 |
|---|---|---|---|
| **A 侧（基线）产物** | `sha256(diffHash + baselinePackHash + executorHash)` | 同一 diff + 同一基线策略 + 同一执行者配置 | 直接读 `reviews/<key>.json`（key 由 `artifacts.storeKey` 派生，稳定） |
| **B 侧（候选）产物** | `sha256(diffHash + candidatePackHash + executorHash)` | 候选同一天重复跑 / 上一轮 `canceled` 后续跑 | 同上 |
| **评委打分** | `sha256(diffHash + aHash + bHash + judgeModel + rubricHash + judgePromptHash)` | 同一对产物 + 同一评委 + 同一 rubric | 读 `evaluations/cache/<key>.json` |

设计要点：
- **评委提示词 hash 进 key**，所以有人偷偷改了 `JUDGE_SYSTEM` 会让缓存全失效——这本身就是一种警报（正常情况下每轮缓存命中率应 ≥ 80%，跌破就说明冻结清单被动了）。
- **A 侧缓存命中率应接近 100%**。若某轮 A 侧大量 miss，说明「基线策略变了」或「diff 内容变了（基准集被改）」，两者都是严重信号，看板用红字提示。
- **不做时间维度的失效**（不设 TTL）：策略包与 diff 都是内容寻址的，内容没变就不该重跑。只有 `judgePromptHash`/`rubricHash` 变化才让评委缓存失效。
- **续跑不重跑**：`run.json` 的 `stages[]` 记录每个 stage 的 `attempts/startedAt/endedAt`；`resume()` 从「最后一个 `endedAt` 非空」的 stage 之后开始，且该 stage 内的 `excluded` diff 不再重试（避免一次失败永远拖着重试）。

---

## 8 评估器：怎么让「效果」可信

第 3.3.5 节的六条硬规则是本章的验收清单。**逐条对应到代码位置**，这是本章唯一的工作方式。

### 8.1 基准集与留存集的组织

```
data/rsi/datasets/
  manifest.json
  dev/d-0001.json … dev/d-0024.json       # 70%
  holdout/d-0025.json … d-0036.json       # 30%
```

`manifest.json`：

```json
{
  "schema": "rsi/dataset@1",
  "version": 3,
  "createdAt": "2026-11-20T09:00:00Z",
  "approvedBy": "owner:zhang",
  "splitRule": "by-repo-stratified",
  "counts": { "dev": 24, "holdout": 12, "repos": 6 },
  "split": {
    "dev":     ["d-0001", "d-0002"],
    "holdout": ["d-0025", "d-0026"]
  },
  "lock": { "hash": "sha256:…", "lockedAt": "2026-11-20T09:00:00Z" }
}
```

条目（`dev/d-0001.json` / `holdout/d-0025.json` 同构）：

```json
{
  "id": "d-0001",
  "schema": "rsi/datasetItem@1",
  "repo": "/Users/zmb/repos/order-service",
  "repoAlias": "order-service",
  "base": "main",
  "target": "feature/tx-boundary",
  "diffHash": "sha256:6b1e…",
  "files": 12,
  "hunks": 41,
  "keyHunkCount": 9,
  "keyChanges": [
    { "file": "src/order/tx.js", "hunkId": "3f2a1b9c", "why": "改了事务边界" }
  ],
  "goldFindings": [
    { "file": "src/order/tx.js", "hunkId": "3f2a1b9c", "category": "bug",
      "severity": "major", "note": "同一事务里混用了两个数据源", "source": "MR!314 评审评论" }
  ],
  "goldNote": "从 2026-10 的历史评审评论中挖出（MR!314、MR!320）",
  "approvedBy": "owner:zhang@2026-11-20",
  "splitLocked": true
}
```

**防调参污染的机制（不靠自觉）**：

| 规则 | 实现 |
|---|---|
| 换考卷即结论作废 | `manifest.lock.hash` 变了 → 所有历史 run 的 `decision` 自动追加 `stale: true`（**不删**，看板灰显并标注「基准集已更换，结论需重跑」） |
| 同一仓库不得跨 split | 载入时校验 `repoAlias` 是否同时出现在 dev 与 holdout → 出现即拒绝开轮（`RSI_SPLIT_LEAK`） |
| holdout 内容对提案器不可见 | 提案器只能拿到 `dev` 的 diff 文本；`holdout` 条目在 API 层只回 `{id, diffHash, hunks, keyHunkCount}`，**不回 diff 文本、不回 goldFindings** |
| holdout 只在结论后跑一次 | 只有 `POST /api/rsi/run/replicate`（owner）能触发，且响应只回聚合（胜率、同向率、样本数），**不回逐条产物文本**；同一 run 只能复现一次（`run.replication.ran` 置位后拒绝二次） |
| 谁能改 | 只有 owner，且 `POST /api/rsi/datasets/import` 与 `POST /api/rsi/frozen/refresh` 都要求填 `reason`（≥10 字），记入审计条 |

> **假设**：第 3.3.1 节的「关键改动清单」（每仓库 10~20 处）与第 3.3.2 节的「金标 30~50 条」由 owner/tech-lead 在 M0 一次性标注。工程上我只做「承载 + 校验 + 计数」，不做标注界面（M2 再说），M0 用 JSON 文件手工维护。

### 8.1.1 参考标准从哪来、怎么给、怎么腐坏

上一节定义了产物格式，但没回答「这些参考标准谁给」。答案是把 3.3 节的指标按**参考标准的来源**重新分一次类——只有两项真的需要人预先掏时间：

| 指标 | 参考标准（ground truth） | 谁产出 | 人的成本 |
|---|---|---|---|
| 加权误报率、准确率、blocker 级误报 | 人在评审里点的「驳回」 | **平台已有数据，自动转成标签** | 0 |
| 覆盖度、why 覆盖率、退回摘要比例、顺序稳定性 | 程序计算 | 程序 | 0 |
| 可读性、事实准确率 | 评委打分 + 锚定校验（`grounding`） | 评委 | 0（M0 抽检一次复核） |
| **召回率** | **金标：每仓 30~50 条「应有发现」** | **owner / tech-lead 挖** | 唯一硬成本 |
| 关键覆盖度 | 关键改动清单：每仓 10~20 处 | 同上 | 半天/仓 |

**准确率不需要预先给标准**：评审时「驳回」这个动作本身就是误报标签（3.3.2 把它称作「唯一真实的人工质量信号」）。所以冷启动最省力的一步是**把历史处置记录回灌成基线标签**，误报率基线当天可得。

**只有召回率绕不过人工**：沉默无法被观测——一条 bug 评审员根本没提，处置记录里就什么都没有。所以「该提的没提」只能预先写下来。

#### 标注方式：人写看得见的东西，机器算 id

金标要锚到具体 hunk，锚点是 `hunkId = sha256(路径 + 规范化 @@ 头 + 变更行) 前 8 位`（`core/anchor.js`）。人抄不出来、抄了也无法核对。所以定死分工：

- **人只写**：仓库 alias、diffId、两个分支、文件名、`@@ -120,7 +120,9 @@`；
- **机器负责**：调平台同一份 `computeHunkId` 算出 id（INV-1 禁止第二份实现），并把原始 `@@` 头一并存进条目（字段 `hunkHeader`），腐坏时靠它复查。

#### 题目从哪来：不要让一个 release diff 当一条

前面只说「30~50 个 diff」，没说这些 diff 怎么来。这里有实测教训：把 starrocks 两个版本间的**整包 diff** 当一条基准，是 **352 文件 / 755 hunk**；而一次典型评审是 1~10 文件 / 1~10 hunk，差 60 倍。评估成本与单条结论的方差都会失控——这也是为什么 M0 一旦拿错语料，后面所有指标都不可信。

正确来源是**提交历史**，按规模筛：

```
--scan <alias> --limit 40 --max-files 10    # 列出候选：文件数 / hunk 数 / +− / 目录 / 说明
--scan <alias> --emit                       # 写成 gold.csv 骨架（kind 留空；已有金标时拒绝覆盖）
--list-hunks                                # 列出每条目的 @@ 头 + 变更行，补答案时直接复制
```

筛题标准：跨模块、规模均匀、**含少量文档与测试改动**（3.3.3 的文档形态指标要靠它）。`--emit` 覆盖前会检查已有金标行数，非零即拒绝——这是丢考卷答案级别的错误，不允许顺手覆盖。

落地工具：`scripts/rsi-dataset-import.js`（零依赖，模板与填法见 `scripts/templates/rsi-dataset/README.md`）。

```
node scripts/rsi-dataset-import.js --check     # 只校验
node scripts/rsi-dataset-import.js             # 校验 + 写 data/rsi/datasets/
```

输入 `data/rsi/datasets/_src/{repos.csv, gold.csv}`，输出 `manifest.json` + `dev/<id>.json` + `holdout/<id>.json`。注意路径基准：`data/rsi/` 相对**管理进程根（仓库根）**，与站点工作目录 `app/data/` 不是同一处——5.3 的权限表里两者并列，容易误读成一处。

工具承担的四类校验（都对不上就一个文件都不写，半成品数据集比没有数据集更危险）：

1. **锚点能解析**：`@@` 头在该文件的 hunk 里找不到 → 报错并列出候选，绝不猜一个 id；
2. **枚举与引用**：`severity ∈ {blocker,major,minor,info}`、`category` 闭集、alias 必须先在 `repos.csv` 里；
3. **split 不跨仓**：同一 alias 出现在两个 split 直接拒；
4. **仓库必须可达**：金标没有 `diffHash` 等于没有锚点，取不到 diff 就拒绝生成。

`@@` 头自带逗号（`@@ -1,2 +1,5 @@`），CSV 会把它拆成三列——工具只在能唯一判定时把它并回去（并附一条 warning 建议加引号），判定不了就报错。

#### 门槛：差多少会被降级

校验通过但数量不够时，只给 warning，但结论级别被限制（对应 3.3.5 第 5 条）：

| 条件 | 后果 |
|---|---|
| `dev` < 20 个 diff | 可用 hunk 很可能 < 30 → 只能写「方向性观察」，**禁止出现百分比涨跌** |
| 某仓金标 < 30 条 | 召回率分母太小，一条变化就能带偏 3pt 以上 |
| 无 holdout | 任何「提升」都无法复现，结论最高到「方向性观察」 |
| 未填 `--owner` | `approvedBy` 记为未签署，按 4.3 B 档属于未生效，不能当迭代基线 |

#### 金标会腐坏，护栏只有一半

代码一往前走，`@@` 头与变更行就变了 → `hunkId` 算出来是**另一个值**，金标锚空。表现为「召回率无缘无故下滑」，容易被误读成模型退化。

现有护栏：`manifest.lock.hash` 覆盖每条目的 `diffHash` 与金标内容，**基准集一换，历史 run 自动标 `stale`**——这挡住「整份 diff 被换」。**挡不住**「仓库继续往前走、金标文件没动、锚点已经指偏」。

M0 必须补的一条（已列入 8.1 的载入校验）：**载入时逐条校验 `goldFindings[].hunkId` 能否在当前 diff 里解析到；解析不到的降级为「待复核」并单独计数，不许静默当成「未命中」**。否则半年后的召回率数字全是假的。改金标属 C 档，只能人工改并 `POST /api/rsi/frozen/refresh` + 填 `reason`。


### 8.2 双盲执行细节

**① 产物匿名化**（去策略痕迹）：A/B 两份产物落盘时，快照只保留 `hunks / contexts / findings`（与 `bench.createRun` 里 `snap-<vid>.json` 完全同构），**剔除 `meta.model / meta.generator / meta.generatedAt / meta.arbitrator`**。这是复用而非新写：bench 的快照本来就只取这四个字段。

**② 随机 A/B 顺序**：复用 `bench.shuffledVersionIds(runId, hunkId, vids)` —— 按 `sha1(runId|hunkId)` 确定性扰乱。确定性很重要：断点续跑时同一 hunk 的匿名顺序必须一致，否则「A」在两次跑里指的不是同一份。

**③ 字数差控制**（第 3.3.5 节第 4 条）：每条算 `charDiffRatio = |len(a) - len(b)| / max(len(a), len(b), 1)`；`> 0.40` 的 hunk 标 `wordDiffExcluded: true`，**不计入胜率与同向率**，但在证据列表里仍可查看（灰色，标注原因）。理由要写清：评委天然偏好更长更像样的文本，这是已知偏差，只能排除不能校正。

**④ 评委并发与温度**：**串行**（复用 `bench.judgeRun` 的 for 循环，逐 hunk 落盘、每 5 条 save 一次）。理由：并发会让同一次 run 的打分分布不可比（前后 hunk 的上下文温度不同），而且现有 bench 已经是串行+断点续跑，改并发等于重写。温度：评委应为 `0`（`llm.js` 参数化后生效，见 5.3）。

**⑤ 双次评分与同向率**：每个 hunk 跑两次独立评分，第二次用**反向顺序**（A/B 标签互换），用来破位置偏好。

> **假设（重要）**：第 4 章第 3.3.5 节第 6 条与 M0 验收里的「评委同向率 ≥ 70%」**在第 3 章没有给出精确定义**。M0 阶段只有「基线 vs 基线」，不存在「与主指标方向是否一致」这个参照，所以同向率在 M0 语境下只能是**评委自一致性**。我采用这一定义并全程沿用：
> **同向率 = 同一 hunk 两次独立评分（第二次顺序反向）给出的胜负判定相同的比例**。它衡量的是「测量本身稳不稳」，而不是「评委和人对不对得上」——后者由人工抽检（每轮 10%）单独承担。若 PM 另有定义，只需改 `metrics.js` 一个函数。

**⑥ 判分记录落盘**（`data/rsi/evaluations/<evalId>/judge.json`）：

```json
{
  "schema": "rsi/judge@1",
  "evalId": "e-2026-11-25-01",
  "benchRunId": "9a3f0c1d2e",
  "judge": { "type": "model", "name": "glm-4.6", "temperature": 0, "promptHash": "sha256:7d1a…" },
  "counts": { "total": 386, "judged": 382, "excluded": { "wordDiff": 11, "parse": 3 }, "usable": 371 },
  "hunks": {
    "3f2a1b9c": {
      "file": "src/order/tx.js",
      "anon": { "pass1": { "A": "V2", "B": "V1" }, "pass2": { "A": "V1", "B": "V2" } },
      "pass1": { "scores": { "V1": { "factual": 4, "…": 0 }, "V2": { "factual": 3 } },
                 "winner": "V1", "evidence": "…", "hallucinations": [] },
      "pass2": { "winner": "V1" },
      "agree": true,
      "wordDiffExcluded": false,
      "charRatio": 0.12
    }
  }
}
```

### 8.3 指标冻结

`data/rsi/frozen.json`：

```json
{
  "schema": "rsi/frozen@1",
  "updatedAt": "2026-11-20T09:00:00Z",
  "updatedBy": "owner:zhang",
  "reason": "M0 建立基线：冻结测试、基准集、评委提示词、指标脚本",
  "testsExisting": {
    "tests/run-all.js": "sha256:…",
    "tests/guards/g1-scope.js": "sha256:…",
    "tests/checks/c3-authz.js": "sha256:…",
    "app/test/bench_test.js": "sha256:…"
  },
  "datasets": { "manifest": "sha256:…", "items": "sha256:…" },
  "judgePrompt": "sha256:7d1a…",
  "metricsScript": "sha256:2f8e…",
  "builtinPack": "sha256:1c9d…"
}
```

**为什么要冻结这五项**：它们分别对应第 3.3.5 节的「考卷（测试 + 基准集）」「阅卷标准（评委提示词）」「尺子（指标脚本）」和「基线（内置包）」。任何一项变了，跨轮比较就不成立。

**四个校验点（全部 fail-closed）**：

| 校验点 | 校验哪些 | 时机 | 失败 |
|---|---|---|---|
| C1 开轮前 | 全部五项 | `POST /api/rsi/run/open` | 409 `RSI_FROZEN_MISMATCH` `{field, expect, actual}` |
| C2 每个 diff 生成前 | 只校验 `judgePrompt` + `builtinPack`（轻量，避免长轮次中途被改） | `rsi-shadow` handler 入口 | 该 diff 标 `excluded=RSI_FROZEN_MISMATCH` 并中止整轮（不是单个 diff 的问题） |
| C3 评委开始前 | `judgePrompt` + `datasets` + `rubricHash`（来自候选包） | `comparing` 进入时 | 409，`stage=failed` |
| C4 结论生成前 | `metricsScript` + `datasets` | `decided` 写入前 | `stage=failed`，**拒绝出结论卡**（宁可没结论，也不出错结论） |

**改冻结清单的唯一入口**：`POST /api/rsi/frozen/refresh`（owner）。必须带 `reason`，且写一条审计记录（谁、何时、改了哪几项的 hash、理由）。**没有「静默刷新」**——这正是第 4 章「C 档禁止自动」的代码化。

### 8.4 显著性门槛与结论生成

**判定算法**（`app/src/rsi/metrics.js`，纯函数，便于单测）：

```js
// 输入：judge（逐 hunk 双次评分）、humanVotes（人工抽检）、metrics（主/解释/约束）、rubric
function decide(run, evalData, rubric) {
  const usable = hunkList.filter(h =>
    h.pass1 && h.pass2 && !h.wordDiffExcluded && !h.parseError);

  // ① 样本门槛（第 3.3.5 节第 5 条）
  if (usable.length < rubric.minSamples.hunks ||
      humanVotes.count   < rubric.minSamples.humanAudit) {
    return { verdict: 'inconclusive', tier: 'no-conclusion',
             reason: 'SAMPLE_BELOW_THRESHOLD',
             detail: { usable: usable.length, human: humanVotes.count } };
  }

  // ② 约束指标一票否决（第 3.3 节：任一超阈值即不采纳）
  if (!metrics.constraints.gateAllGreen)  return veto('GATE_RED');
  if (metrics.constraints.costDeltaPct  > 0.30) return veto('COST_OVER_30PCT');
  if (metrics.constraints.latencyDeltaPct > 0.30) return veto('LATENCY_OVER_30PCT');
  if (metrics.constraints.regressions.length)  return veto('REGRESSION');

  // ③ 主指标：方向 + 置信区间（bootstrap，2000 次）
  const prim = ['weightedFalsePositive', 'recall', 'factualAccuracy'].map(k => ({
    k, ...deltaWithCI(metrics.primary[k], rubric.significance)
  }));
  const better = prim.filter(p => p.significant && p.favorable);
  const worse  = prim.filter(p => p.significant && !p.favorable);
  if (worse.length) return { verdict: 'rejected', reason: 'PRIMARY_METRIC_DEGRADED',
                             detail: worse };

  // ④ 同向率（测量稳定性）
  const agree = agreeRate(usable);            // 双次判定一致的比例
  const enough = agree >= rubric.agreementThreshold;   // ≥0.70

  // ⑤ 留存集复现（第 3.3.5 节第 6 条）
  const rep = run.replication || { ran: false };

  if (better.length && enough && rep.ran && rep.reproduced) {
    return { verdict: 'adopted', tier: 'improved' };           // 「提升 X%」
  }
  if (better.length && (enough || agree >= 0.55) ) {
    return { verdict: 'adopted-pending', tier: 'directional' }; // 「方向性观察」
  }
  return { verdict: 'inconclusive', tier: 'no-conclusion', reason: 'AGREEMENT_LOW' };
}
```

三档与第 3.3.5 节措辞表的映射：

| `tier` | 界面用法 | 允许出现的数字 |
|---|---|---|
| `improved` | 「加权误报率下降 12pt」 | 百分比 / 百分点 + 置信区间 + 样本量 |
| `directional` | 「方向性观察（未达复现要求）」 | **只给方向与样本量，不给百分比** |
| `no-conclusion` | 「无结论（样本不足）」 | 只给现象（可用 hunk 数、抽检数），不给建议 |

**结论卡五个字段全自动生成**（第 4.1 节固定五行，`generatedBy: 'rsi.conclusion@1'`）：

| 行 | 数据来源（run.json 字段） | 生成规则 |
|---|---|---|
| 改了什么 | `candidate.touches[]` | 逐条 `humanDesc` 加序号；`touches` 为空则这条 = 「无载体变更」 |
| 哪几项变了 | `metrics.primary/explanatory/constraints` | 每项一行 `<名称> <a> → <b>（<delta>）`；`tier !== improved` 时 delta 位置渲染为 `（样本不足，不给结论）` |
| 证据 | `dataset.hunks` / `agreement.rate` / `humanAudit` / `judge.model` | 模板拼接，全部取数，无人工文本 |
| 结论 | `decision.verdict` + `decision.reasons[]` | `reasons` 由 `decide()` 产出（如 `PRIMARY_METRIC_DEGRADED`），映射成中文句子；**不允许人工写**（`decision.reason` 字段只有 `decide` 能写，API 不接受这个字段） |
| 回退 | `rollback.target` + `tdd`（代码类附闸门结论） | 模板拼接 |

**硬约束（防止有人手改结论卡）**：`run.json` 里 `conclusionCard` 由服务端生成并带 `hash`；`GET /api/rsi/run` 原样返回；**没有任何写接口接受 `conclusionCard`**。要改结论只能重跑（或在 `decision.reason` 里补人工意见——但那是单独字段，会显示为「人工补充」，与自动结论视觉分离）。

### 8.5 成本核算与配额

**两组分开计，永不合并**（第 3.3.4 节明确要求评委成本单列）：

| 组 | 计入什么 | 口径 |
|---|---|---|
| **产线成本** `cost.pipeline` | 影子评估的 A/B 产物生成（站点模型/agent 调用） | `cost.estimateFromFiles` 的 in/out 公式逐次累加；`calls` 计数 |
| **评委成本** `cost.judge` | 评委打分（含双次评分） | 按 `OUT_PER_HUNK` 口径 + 评委模型单价；`calls` 计数 |

- 展示：看板「成本」卡两行，**产线**与**评委**分开，再给一行「本轮合计」与「占全量评审的倍数」（第 2.3 节目标 ≤1.5 次全量评审）。
- 超预算判定：任一组超 `maxCalls`/`maxTokens`/`maxJudgeCost` → `failed(BUDGET_EXCEEDED)`（见 7.4）。
- 累计配额：`data/rsi/runs/index.json` 记每个 run 的 `cost`，看板「累计」= 当月求和；**月度上限在 `owner` 的设置里**，达上限后 `POST /run/open` 直接 429（`RSI_MONTHLY_BUDGET`），避免「夜里自动跑一百轮」。

---

## 9 数据结构与接口

### 9.1 落盘布局

```
data/rsi/
  active.json                          # 当前生效策略包指针
  frozen.json                          # 冻结清单（8.3）
  kinds.json                           # 启用的 kind 声明（6.3）
  strategies/<id>/<version>/…
  datasets/{manifest.json, dev/, holdout/}
  runs/
    index.json                         # 轮次索引（列表页只读它，不扫目录）
    <runId>/
      run.json                         # 一轮的唯一真相（本文件由管理进程独占写）
      pack-diff.json                   # 变更卡数据（物化时算一次，之后不变）
      stages/<seq>-<stage>.json        # 每个 stage 的起止、耗时、重试、excluded 清单
      conclusion.md                    # 结论卡渲染（只读产物，给导出用）
  evaluations/
    <evalId>/{summary.json, judge.json, hunks.jsonl}
    cache/<key>.json                   # 评委缓存（7.5）
  logs/run-<runId>.jsonl               # 事件流（9.3）
```

**为什么 `runs/index.json` 单独存在**：轮次列表页需要「最近 200 轮」的摘要；若每次都扫 `runs/*/run.json`（每份几十 KB，含 metrics 与 evidence 引用），翻页会越来越慢。索引只在 `recorded` 时追加一行，属于 O(1) 写。

### 9.2 `run.json` 完整 schema

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `id` | string | ✓ | `r-<YYYY-MM-DD>-<序号>` |
| `schema` | string | ✓ | 固定 `rsi/run@1`（**版本号必须存在**，否则将来改结构无法兼容） |
| `createdAt` / `createdBy` | string | ✓ | ISO 8601 UTC / `owner:<用户名>` |
| `objective` | object | ✓ | `{metric, direction, note}` |
| `dataset` | object | ✓ | `{manifestVersion, split, ids[], hunks, diffHashAgg}` |
| `baseline` | object | ✓ | `{packRef, packKind, packHash}` |
| `candidates` | object[] | ✓ | 单点变异时长度 1；`{candId, packRef, packKind, packHash, touches[], riskTier}` |
| `stage` | enum | ✓ | 见 7.1 |
| `stages` | object[] | ✓ | `[{name, startedAt, endedAt, ms, attempts, excluded[], error}]` |
| `budget` | object | ✓ | 上限 + `used` + `history[]` |
| `metrics` | object | 结论阶段必填 | `{primary, explanatory, constraints}`，每项 `{a, b, delta, unit, ci, samples, gatePassed}` |
| `agreement` | object | 结论阶段必填 | `{rate, samples, method:'double-pass'}` |
| `humanAudit` | object | 结论阶段必填 | `{explain, findings, by, at}` |
| `decision` | object | `decided` 之后必填 | `{verdict, tier, reasons[], by, at}` |
| `replication` | object | 可选 | `{ran, split, metric, reproduced, at}` |
| `evidence` | object | 结论阶段必填 | `{evaluationIds[], judgeRunId, excludedHunks, excludedReasons[]}` |
| `conclusionCard` | object | 结论阶段必填 | `{generatedBy, hash, lines[5]}` |
| `rollback` | object | `recorded` 后必填 | `{target, verifiedAt, gateResult}` |
| `tdd` | object\|null | `kind=code` 必填 | `{worktree, branch, testsConfirmedBy, red, green, gate}` |
| `links` | object | ✓ | `{parentRuns[], childRuns[], prunedCandidates[]}` |
| `cost` | object | ✓ | `{pipeline:{tokens,calls,estCost}, judge:{tokens,calls,estCost}}` |
| `error` | object\|null | ✓ | `{code, message, at, stage}` |
| `stale` | bool | 可选 | 基准集/冻结项变更后被置 true（8.1） |

完整示例（`decided` 阶段的真实形状）：

```json
{
  "id": "r-2026-11-25-01",
  "schema": "rsi/run@1",
  "createdAt": "2026-11-25T06:02:11Z",
  "createdBy": "owner:zhang",
  "objective": { "metric": "weighted-false-positive", "direction": "down", "note": "reviewer 抱怨误报多" },
  "dataset": { "manifestVersion": 3, "split": "dev",
               "ids": ["d-0001", "d-0002", "d-0003"], "hunks": 386,
               "diffHashAgg": "sha256:aa31…" },
  "baseline":   { "packRef": "strategies/p-2026-11-24-c/v2", "packKind": "context", "packHash": "sha256:11aa…" },
  "candidates": [{
    "candId": "c-01", "packRef": "strategies/p-2026-11-25-a/v3", "packKind": "context",
    "packHash": "sha256:9f2c…", "riskTier": "low",
    "touches": [
      { "path": "findings.materials.siblingHunks", "op": "add",
        "humanDesc": "检查阶段上下文：单 hunk → 单 hunk + 同文件其余 hunk 概要（≤400 字）" },
      { "path": "findings.executor.temperature", "op": "replace",
        "humanDesc": "发现阶段温度 0.3 → 0，模型不变" }
    ]
  }],
  "stage": "decided",
  "stages": [
    { "name": "proposed",          "startedAt": "2026-11-25T06:02:11Z", "endedAt": "2026-11-25T06:09:40Z", "ms": 449000, "attempts": 1 },
    { "name": "materialized",      "startedAt": "2026-11-25T06:09:40Z", "endedAt": "2026-11-25T06:09:41Z", "ms": 1000,   "attempts": 1 },
    { "name": "shadow-evaluating", "startedAt": "2026-11-25T06:09:41Z", "endedAt": "2026-11-25T07:21:03Z", "ms": 4282000,"attempts": 1,
      "excluded": ["d-0004:ALL_MODELS_FAILED"] },
    { "name": "comparing",         "startedAt": "2026-11-25T07:21:03Z", "endedAt": "2026-11-25T07:44:12Z", "ms": 1389000,"attempts": 1 }
  ],
  "budget": { "maxCalls": 400, "maxTokens": 3000000, "maxJudgeCost": 20, "maxWallClockMs": 5400000,
              "used": { "calls": 214, "tokens": 1612000, "judgeCost": 6.4, "wallClockMs": 6121000 },
              "history": [] },
  "metrics": {
    "primary": {
      "weightedFalsePositive": { "a": 0.41, "b": 0.29, "delta": -0.12, "unit": "pt", "ci": [-0.19, -0.05], "samples": 371, "gatePassed": true },
      "recall":                { "a": 0.54, "b": 0.53, "delta": -0.01, "unit": "pt", "ci": [-0.04, 0.02],  "samples": 371, "gatePassed": true },
      "factualAccuracy":       { "a": 0.70, "b": 0.75, "delta":  0.05, "unit": "pt", "ci": [ 0.01, 0.09],  "samples": 371, "gatePassed": true }
    },
    "explanatory": {
      "unsupportedRate": { "a": 0.041, "b": 0.028, "delta": -0.013, "unit": "ratio", "samples": 371 },
      "clarity":         { "a": 4.1,   "b": 4.2,   "delta":  0.1,   "unit": "score", "samples": 371 },
      "coverage":        { "a": 0.98,  "b": 0.98,  "delta":  0,     "unit": "ratio", "samples": 386 },
      "journeyWhy":      { "a": 0.92,  "b": 0.92,  "delta":  0,     "unit": "ratio", "samples": 214 }
    },
    "constraints": { "gateAllGreen": true, "costDeltaPct": 0.18, "latencyDeltaPct": 0.11, "regressions": [] }
  },
  "agreement": { "rate": 0.81, "samples": 371, "method": "double-pass" },
  "humanAudit": { "explain": 20, "findings": 20, "by": "reviewer:li", "at": "2026-11-25T07:40:00Z" },
  "replication": { "ran": true, "split": "holdout", "metric": 0.31, "reproduced": true, "at": "2026-11-25T08:05:00Z" },
  "evidence": { "evaluationIds": ["e-2026-11-25-01"], "judgeRunId": "9a3f0c1d2e",
                "excludedHunks": 11, "excludedReasons": ["word-diff>40%: 11"] },
  "decision": { "verdict": "adopted", "tier": "improved",
                "reasons": ["PRIMARY_IMPROVED:weightedFalsePositive", "RECALL_NOT_DEGRADED", "COST_WITHIN_BUDGET"],
                "by": "owner:zhang", "at": "2026-11-25T08:12:00Z" },
  "conclusionCard": { "generatedBy": "rsi.conclusion@1", "hash": "sha256:33f1…",
                      "lines": ["改了什么（2 处）：…", "哪几项变了：…", "证据：…", "结论：采纳。…", "回退：p-2026-11-24-c（5 分钟内生效）"] },
  "rollback": { "target": "strategies/p-2026-11-24-c/v2", "verifiedAt": null, "gateResult": null },
  "tdd": null,
  "links": { "parentRuns": ["r-2026-11-24-c"], "childRuns": [], "prunedCandidates": [] },
  "cost": { "pipeline": { "tokens": 1612000, "calls": 214, "estCost": 12.8 },
            "judge":    { "tokens": 960000,  "calls": 96,  "estCost": 6.4 } },
  "error": null,
  "stale": false
}
```

### 9.3 API 设计

**挂在哪**：全部挂在**管理进程（8795）**。理由同 5.2——看板在管理平台，且这些路由要写 `data/rsi/**`，写者必须唯一。

**路由风格**：沿用 `manager.js` 现有的平铺 `if (p === '…')` 分支 + **query 参数**（例如 `/api/logs/app?limit=`）。**不引入路径参数路由**（`/api/rsi/run/:id`），因为那需要把 100 多行的平铺路由改成路由器，改动面与收益不成比例。所有 `runId` 走 `?id=`。

**权限口径**：管理进程的「默认拒绝 + 只认 owner」已经覆盖全部新路由（`verifySession` 里 `p.r !== 'owner'` 直接拒绝），所以**所有 `/api/rsi/*` 事实上都是 owner-only**，不需要新增权限表。唯一的例外是 5.2.1 的内部通道 `/api/rsi/internal/*`（回环 + 令牌），它挂在站点侧。

| # | 方法 | 路径 | 权限 | 用途 | 关键入参 / 出参 |
|---|---|---|---|---|---|
| 1 | POST | `/api/rsi/run/open` | owner | 开启一轮 | 入：`{objective:{metric,direction,note}, strategyId, split:'dev', budget, autoPropose:true}`；出：`{ok, runId, stage:'proposed', estimatedCost}` |
| 2 | POST | `/api/rsi/run/propose` | owner | 只发散不跑（预览候选，不落盘） | 入：`{objective}`；出：`{candidates:[{kind, payload, touches, humanDesc}]}`（看板给「人工改写再开轮」用） |
| 3 | POST | `/api/rsi/run/pause` | owner | 暂停 | 入：`{id}`；出：`{ok, stage}`（当前 stage 跑完才停） |
| 4 | POST | `/api/rsi/run/resume` | owner | 续跑（含重启后续跑） | 入：`{id}`；出：`{ok, stage}` |
| 5 | POST | `/api/rsi/run/cancel` | owner | 取消（保留半成品） | 入：`{id, reason}`；出：`{ok, stage:'canceled'}` |
| 6 | GET | `/api/rsi/runs` | owner | 轮次列表（时间轴数据源） | 入：`?limit=50&onlyUnadopted=1&stale=0`；出：`{runs:[{id,createdAt,objective,candidateSummary,verdict,tier,metricsDelta,adopted,ms,cost}]}` |
| 7 | GET | `/api/rsi/run` | owner | 轮次详情（run.json 原样 + 派生摘要） | 入：`?id=`；出：`{run, derived:{stagesView, budgetView}}` |
| 8 | GET | `/api/rsi/run/view` | owner | **看板聚合视图**（一次请求喂满九成界面） | 入：`?id=`；出：见 10.3 的 view model |
| 9 | GET | `/api/rsi/run/evidence` | owner | 逐条证据（分页，避免大 payload） | 入：`?id=&offset=0&limit=20&filter=win\|lose\|halluc`；出：`{total, items:[{hunkId,file,header,a:{body,anonLabel},b:{…},judge,human}]}` |
| 10 | GET | `/api/rsi/run/pack-diff` | owner | 变更卡（策略包 diff） | 入：`?id=`；出：`{touches:[{path,op,before,after,humanDesc,payloadBefore,payloadAfter}], patchRef}` |
| 11 | POST | `/api/rsi/run/gate/confirm-tests` | owner | **人工闸门 ①**：确认用例冻结 | 入：`{id, candId, accept:true\|false, note}`；出：`{ok, tdd:{testsConfirmedAt}}` |
| 12 | POST | `/api/rsi/run/decide` | owner | **人工闸门 ②**：采纳/驳回 | 入：`{id, verdict:'adopted'\|'rejected', reason}`（**不接受 `conclusionCard` 字段**）；出：`{ok, stage:'recorded', rollback}` |
| 13 | POST | `/api/rsi/run/rollback` | owner | 回退到某版 | 入：`{id, targetPackRef, reason}`；出：`{ok, newRunId, gateResult, ms}` |
| 14 | POST | `/api/rsi/run/replicate` | owner | 留存集复现（每轮一次） | 入：`{id}`；出：`{ok, aggregate:{winRate, agreement, samples}}`（**不含逐条产物**） |
| 15 | GET | `/api/rsi/audit` | owner | 防作弊审计条 | 入：`?id=`；出：`{frozen:{tests,datasets,judgePrompt,metrics,ok}, judge:{model,generatorDifferent}, gates:[{gate,by,at}]}` |
| 16 | GET | `/api/rsi/run/report` | owner | 导出报告（Markdown） | 入：`?id=&format=md`；出：`text/markdown` 附件 |
| 17 | POST | `/api/rsi/frozen/refresh` | owner | 重建冻结清单（**必须填 reason**） | 入：`{reason}`；出：`{ok, changed:[…], frozen}` |
| 18 | GET | `/api/rsi/state` | owner | 预算/累计/开关（给页头 chip 用） | 出：`{enabled, monthUsed, monthLimit, activePackRef, running:runId\|null}` |

**站点侧内部路由**（5.2.1，回环 + 令牌）：

| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/api/rsi/internal/enqueue` | `{type:'rsi-shadow', payload:{packRef, diff:{repo,base,target,ids}, side}}` → `{jobId}` |
| GET | `/api/rsi/internal/job` | `?id=` → `{status, progress[], partial, error}` |
| GET | `/api/rsi/internal/bench` | `?runId=` → `{run, counts}`（判分摘要，不含逐 hunk 正文） |
| GET | `/api/rsi/internal/review` | `?key=` → `{meta, hunkCount, findingsCount}` |

**请求/响应示例（#8 `run/view`，看板的主数据源）**：

```json
{
  "run": { "id": "r-2026-11-25-01", "stage": "comparing", "createdAt": "…", "createdBy": "owner:zhang" },
  "header": { "objective": "加权误报率 ↓", "candidateKind": "context", "riskTier": "low",
              "elapsedMs": 6121000, "lastActivityMs": 3200, "budgetUsedPct": 0.62 },
  "timeline": [{ "stage": "proposed", "ms": 449000, "state": "done" },
               { "stage": "comparing", "state": "running", "progress": { "done": 142, "total": 386 } }],
  "changes": [{ "path": "findings.materials.siblingHunks", "op": "add",
                "humanDesc": "检查阶段上下文：单 hunk → 单 hunk + 同文件其余 hunk 概要（≤400 字）" }],
  "metrics": { "primary": [ … ], "explanatory": [ … ], "constraints": [ … ] },
  "gatePassed": true, "tier": "improved", "agreement": { "rate": 0.81, "ready": true },
  "audit": { "frozenOk": true, "judgeDifferent": true, "gates": [{ "gate": "decide", "by": null, "at": null }] },
  "actions": { "canPause": true, "canCancel": true, "canDecide": false, "canRollback": false,
               "blockedReason": "评委未完成（142/386）" }
}
```

`actions` 由服务端算（不在前端判断），理由：**按钮可不可点必须是唯一真相**，前端各处 `disabled` 逻辑散开必然出现「界面能点、后端 500」。

### 9.4 事件流

**结论：不复用 SSE，不新增 SSE。页面轮询快照；事件流只落盘给「续跑 + 排障 + 报告附录」用。**

理由（写清楚，避免以后重复讨论）：
1. 现有 SSE 只存在于**桥接（8790）↔ 调用方**（`askBridge` 解析 `step/delta/meta/error`）。`app/src/http/api.js` 里**没有任何 `text/event-stream`**——站点与管理页之间从来都是轮询（`setInterval(refresh, 2000)`、`/api/logs/child?since=`、`/api/job?id=`）。
2. 引入 SSE 要额外处理断线重连、事件序号、多标签页、代理缓冲；对一个「几分钟一轮、每轮几百条事件」的场景，2 秒轮询的代价远低于这些复杂度。
3. 看板要的是**快照**（当前指标、当前进度、当前 actions），不是事件流水。事件流水天生会诱导前端做增量拼装，拼错了就是脏界面。

**事件落盘 schema**（`data/rsi/logs/run-<runId>.jsonl`，一行一条）：

```json
{ "seq": 128, "ts": "2026-11-25T07:21:03.412Z", "run": "r-2026-11-25-01",
  "stage": "comparing", "type": "progress",
  "msg": "评委 142/386", "data": { "done": 142, "total": 386, "failed": 1 } }
```

| `type` | 何时写 | 是否节流 |
|---|---|---|
| `stage` | 每次 stage 进入/退出 | 不节流（一轮 ≤ 20 条） |
| `step` | 每个可观察动作（一个 diff 开始/结束、一个 hunk 评分完成） | 不节流，但**合并同 hunk 多次重试**（只留最后一次） |
| `progress` | 每 5 条 hunk 或每 2 秒 | **节流：2 秒内只写最后一条** |
| `gate` | 人工闸门 ①/② 的动作 | 不节流（必须留痕） |
| `error` | 任何失败 | 不节流 |
| `budget` | 每次计数超过上一条的 10% 时 | 节流（10% 阈值） |

写入方式：直接复用 `runlog` 的「追加 + 环形保留」思路，但**独立文件**（不混进 `data/logs/run-*.jsonl`，因为那份只保留 1 天）。单轮上限 5000 条，超了只保留 `stage`/`gate`/`error` 三类 + 最近 500 条 `progress`。

**节流实现位置**：编排器的 `emit()`（唯一出口），而不是各调用点——一个出口才好保证「不管谁发事件都不会把前端/磁盘刷爆」。

---

## 10 管理平台集成与可视化设计

### 10.1 第 4 个页签「自进化」的信息架构

在 `manager/ui.html` 的 `<nav>` 末尾追加一个按钮，`<main>` 末尾追加一个 `<section class="tab" id="tab-evo">`：

```html
<nav>
  <button data-tab="boot" class="on">启动</button>
  <button data-tab="logs">日志</button>
  <button data-tab="dev">开发</button>
  <button data-tab="evo">自进化</button>
</nav>
```

**布局（左中右三栏，窄屏塌成单栏）**：

| 区域 | 宽度 | 内容 | 滚动 |
|---|---|---|---|
| 左：轮次时间轴 | 260px（窄屏折叠成顶部横向 chip 条） | 轮次列表（含未采纳）+ 顶部「开一轮」按钮 + 筛选 | 自身滚动 |
| 中：主面板 | 自适应 | 变更卡 / 指标对比 / 逐条证据（三个可折叠卡片，按「先结论后证据」排序） | 页面滚动 |
| 右：状态与守卫 | 300px | 当前阶段 + 进度 + 预算 + **防作弊审计条** + 操作按钮（暂停/取消/采纳/回退） | sticky |

沿用现有 `main{max-width:1240px}`——三栏在 1240 下是 `260 / 自适应 / 300`，主面板约 640px，并排看两份产物（每份 300px）刚好。

**默认落地页**：无 `?id=` 时打开「**最近一轮**」；一轮都没有 → 空态。

**四种状态各显示什么**：

| 状态 | 判定 | 界面 |
|---|---|---|
| **空态（没开过轮）** | `runs.length === 0` | 一张 `.card` 说明三件事：这是什么（一句话）、为什么值得跑（第 2 章价值表的两行）、第一步做什么（「开一轮」按钮 + 「先看基准集是否就绪」检查清单：基准集条数、冻结清单是否建立、评委是否配置）。**检查项不全时按钮 disabled，并在下面写清缺哪一项、去哪补。** |
| **运行中** | `stage ∈ {proposed, materialized, shadow-evaluating, tdd-loop, comparing, blocked}` | 顶部「轮次 chip」显示阶段中文名 + 已耗时；中部是**当前阶段详情**（影子评估：`X/Y` diff 进度条 + 当前 diff 路径；评委：`X/Y` hunk）；右侧按钮 暂停/取消；指标卡**灰显**（还没有数，不要给一半的数）；超过 30 秒无新动静 → 显示「已经 N 秒没有新动静 —— 可能在读大文件或等模型」（复用 dev 页 `renderProg` 的文案范式） |
| **已完成** | `stage ∈ {recorded, rolled-back}` | 结论卡五行（**原样渲染，不重新组织**）+ 指标三组 + 逐条证据 + 采纳/回退记录 + 审计条全绿 |
| **失败 / 取消** | `stage ∈ {failed, canceled}` | 红框写 `error.code` 的中文解释 + 「卡在哪一步」+ 「下一步能做什么」（两个按钮：原地续跑 / 开新轮）。**不允许只显示一句「失败」**（第 4.2 节硬要求） |

### 10.2 六个视图（字段 / 数据来源 / 交互）

#### 视图 1：轮次时间轴（含未采纳的）

| 项 | 内容 |
|---|---|
| 展示字段 | `id`（截断显示 `r-1125-01`）、`createdAt`（`11-25 14:02`）、目标指标（`加权误报率 ↓`）、变更摘要（`touches[0].humanDesc` 截 24 字 + `+N`）、主指标 delta（按 `tier` 决定显不显数字）、`decision.verdict` 徽章、`cost` 合计、`ms` |
| 数据来源 | `GET /api/rsi/runs` → `runs[]`（**不读 `run.json` 全文**） |
| 交互 | 点击切换中栏；顶部三个筛选项：`只看未采纳` / `隐藏已过期(stale)` / `按指标分组`；右键/长按 → 「与当前轮对比」（并排两列的指标表） |
| 细节 | 未采纳的轮次**照样显示**且用灰色左边框；`stale: true` 的加一个 `chip warn`「基准集已更换」 |

#### 视图 2：本轮变更卡（策略包 diff）

| 项 | 内容 |
|---|---|
| 展示字段 | 每处一行：`op` 徽章（新增/替换/删除）+ `humanDesc`（一句人话）+ `path`（等宽小字，可折叠）；展开后：`payloadBefore` / `payloadAfter` 并排 `<pre>`；代码类追加：分支名、改动文件清单、`tests.patch` / `impl.patch` 折叠块 |
| 数据来源 | `GET /api/rsi/run/pack-diff?id=` → `touches[]`（`humanDesc` 来自 `pack.json`，**由提案者写、校验器限长，界面不翻译 diff**） |
| 交互 | 每处可单独折叠；顶部「全部展开摘要 / 全部折叠原文」；代码类给「复制补丁」；hover `humanDesc` 显示完整（>120 字时） |

#### 视图 3：指标前后对比（三组）

| 项 | 内容 |
|---|---|
| 展示字段 | 每组一张小表：指标名 / 基线 `a` / 候选 `b` / `delta` / 单位 / 置信区间 / 样本量 / 门槛状态 |
| 数据来源 | `run.metrics.primary \| explanatory \| constraints`（每项已是 `{a,b,delta,ci,samples,gatePassed}`） |
| 交互 | 「显示/隐藏解释指标」（默认折叠，避免噪音）；点任一指标名 → 跳到视图 4 并带上 `filter` |
| **硬规则（必须实现）** | `decision.tier !== 'improved'` 时：**delta 列渲染为 `—`，并给 `chip warn`「样本不足」或「未复现」**，绝不给百分比（第 3.3.5 节第 5 条 + 4.2 节）；约束指标里任一红 → 该行红字并在主指标卡上方挂一条「已被一票否决」横条 |

#### 视图 4：逐条证据浏览（A/B 并排）

| 项 | 内容 |
|---|---|
| 展示字段 | 每条：`file` + `header` + `hunkId`（前 8 位）；A 列 / B 列并排显示产物原文（`a.body` / `b.body`）；每列上方 `anonLabel`（**显示的是匿名标签 A/B，不是策略名**）；下方评委记录：六维分数、`winner`、`evidence`、`hallucinations[]`；人工抽检投票（若有） |
| 数据来源 | `GET /api/rsi/run/evidence?id=&offset=&limit=20&filter=`（**分页，不整轮下发**）+ `run.evidence.judgeRunId` |
| 交互 | 分页（上一页/下一页/跳到第 N 条）；筛选 `赢了/输了/字数差超限/有幻觉`；点击「在站点打开」→ 新标签打开 `http://<appHost>:<appPort>/?key=<storeKey>#hunk-<hunkId>`（**复用站点已有的锚点跳转，不新做定位**）；两份产物可折叠成「只看差异行」 |
| 细节 | `wordDiffExcluded` 的条目灰色 + `chip`「字数差 42%，未计入胜率」；`judgeError` 的条目显示错误原因而不是空表 |

#### 视图 5：谱系与回滚

| 项 | 内容 |
|---|---|
| 展示字段 | 谱系树（`links.parentRuns` 向上、`childRuns` 向下，最多 5 层）；每节点：轮次 id + 结论徽章；`prunedCandidates[]` 用虚线节点画出来（第 4.2 节要求「哪支被剪掉」可见）；回滚目标下拉 = 该链上所有 `recorded` 轮次的 `packRef` |
| 数据来源 | `GET /api/rsi/run?id=` → `links` + `rollback`；回滚目标列表由 `GET /api/rsi/runs` 里同链的轮次拼 |
| 交互 | 「回退到此轮」→ 二次确认（必须填 `reason`，≥10 字）→ `POST /api/rsi/run/rollback`；回退后显示「新轮次 id + 闸门结果」；失败显示 `ROLLBACK_GATE_RED` 与「需人工介入」 |
| 细节 | 回退本身**产生一条新 run**（`rolled-back`），原 run 不动（第 9.2 节 `rollbackOf`）；回退完成后自动跑一次闸门，结果写进 `rollback.gateResult` |

#### 视图 6：防作弊审计条

| 项 | 内容 |
|---|---|
| 展示字段 | 三盏灯：**考卷 hash 未变**（`frozen.tests` + `frozen.datasets`）、**评委未变**（`frozen.judgePrompt` + `judge.model` ≠ 生成模型）、**人工闸门已记录**（`gates[]` 每项 `{gate, by, at}`）；任一红灯 → 该轮结论整体标 `stale` |
| 数据来源 | `GET /api/rsi/audit?id=` |
| 交互 | 点灯展开明细：哪一项 hash、期望值、实际值（**只显示 hash 前 12 位 + 差在哪几项**，不显示原文）；「人工闸门」展开成时间线（谁在几点批了什么） |
| 细节 | 这盏灯**不可关闭、不可隐藏**（第 4 章 C 档的对立面：能被看见才有约束力）；红灯时在页面顶部另挂一条横幅 |

### 10.3 实时性：怎么刷新

| 场景 | 方式 | 频率 |
|---|---|---|
| 页头状态（运行中/预算/当前 pack） | 轮询 `GET /api/rsi/state` | 5 秒（与 `refresh()` 的 2 秒分开，减少无谓请求） |
| 运行中主面板 | 轮询 `GET /api/rsi/run/view?id=` | **2 秒**（沿用 `setInterval(refresh, 2000)` 的既有节奏，与 dev 页一致） |
| 空闲/已完成 | 同一端点，降频 | 15 秒（或切页签时拉一次） |
| 逐条证据 | 只在用户翻页/点开时拉 | 按需 |
| 日志（若要） | 不复用 RSI 事件流；用现有 `/api/logs/child` 看站点输出 | 1.5 秒（已有） |

**「没有新动静」提示**：`view.header.lastActivityMs` 由服务端算（= `now - 最后一条事件 ts`）。前端：
- `≤ 2s` → 「刚刚」
- `> 30s` → 「已经 N 秒没有新动静 —— 可能在读大文件或等模型；超过 X 分钟会自动中止」
- 超过 `budget.maxWallClockMs` 的 80% → 追加「本轮预算将满」

这一段是**照抄 dev 页 `renderProg` 的文案范式**（`manager/ui.html` 第 487~491 行），不新造一套措辞。

**不引入 SSE 的理由**见 9.4。**不引入新框架**：页面是零依赖的单文件 HTML，所有渲染用 `innerHTML` + `esc()`（已有）。

### 10.4 与现有页签的一致性

| 项 | 要求 |
|---|---|
| 结构 | 只用 `.card` / `.card h2` / `.row` / `.kv` / `.chip` / `pre` / `.logbox` / `.grid2` / `.toast`，**不新增 CSS 类**（确需新增时只加 `#tab-evo` 作用域内的 3~5 行） |
| 按钮 | 主操作 `class="primary"`（开一轮、采纳、回退），危险操作 `class="danger"`（取消、驳回、强制续跑） |
| 徽章 | `.chip on`（绿：已采纳/通过）、`.chip warn`（黄：进行中/样本不足）、`.chip err`（红：失败/否决）、`.chip off`（灰：未运行/已过期） |
| 文案 | 与现有页一致：短句、说明「下一步能做什么」、不用「Oops/出错了」这类词；空态必须说清「找的是哪个目录/缺哪一项」（参考 `pkgDirs` 那段空态的写法） |
| 错误 | 一律走 `toast()`（短错）或卡片内红字（长错 + 处置建议）；`401 needLogin` 统一 `location.replace('/login')`（现有 `api()` 已处理，新代码直接复用） |
| 轮询 | 用 `setInterval`，切走页签时降频/暂停（参考现有 `lgAuto` 的做法） |

---

## 11 工程任务分解与风险

### 11.1 任务分解（M0 / M1 / M2，按依赖排序）

**M0：影子评估（只测量，不改任何东西）**

| ID | 任务 | 改/新增文件 | 依赖 | 验收标准 | 规模 |
|---|---|---|---|---|---|
| M0-1 | 内置策略包物化：把 `SYSTEM_PROMPT`/`FINDINGS_SYSTEM`/`FLOWCHART_PROMPT` 落成 `builtin/v1`，产线改为「packRef → active → builtin」三级读取 | 新增 `app/src/rsi/packLoader.js`、`data/rsi/strategies/builtin/v1/*`、`data/rsi/active.json`；改 `app/src/engine/explainer.js`、`detector.js`、`flowchart.js`（各 3~5 行） | — | 无 active pack 时行为与改造前**逐字节等价**（现有 55 组测试全绿 + 产出文本 diff 为空） | M |
| M0-2 | `llm.temperature` 参数化 + runlog 增 `rsi()` | `app/src/engine/llm.js`（`llmChatWith(cfg, msgs, {temperature})`，默认 0.3）、`app/src/core/runlog.js`（+1 行） | — | 不传 temperature 时与现在完全一致；评委可置 0 | S |
| M0-3 | 基准集与金标清单落地 + 校验 | 新增 `data/rsi/datasets/**`、`app/src/rsi/dataset.js`（载入/校验/split 防泄漏/计数） | — | 每个仓库 ≥30 条 gold、≥10 处 keyChanges；`repoAlias` 跨 split 即报 `RSI_SPLIT_LEAK` | M |
| M0-4 | 冻结清单与四道校验点 | 新增 `manager/rsi/freeze.js`；`bench.js` 增导出 `judgePromptHash()` | M0-1 | 手改任一冻结文件后 `run/open` 返回 409 且带 `{field,expect,actual}` | S |
| M0-5 | 指标计算脚本（纯函数）+ 单测 | 新增 `app/src/rsi/metrics.js`、`app/test/rsi_metrics_test.js` | M0-3 | `decide()` 三档分支全覆盖；样本不足时**不产出百分比**；约束指标一票否决有效 | M |
| M0-6 | 影子评估执行器（站点侧 job）+ 基线卡 | 新增 `app/src/engine/rsiShadow.js`（`queue.on('rsi-shadow')`）、`POST /api/rsi/internal/{enqueue,job}` 路由（`app/src/http/api.js` + `core/auth.js` 白名单） | M0-1,M0-2,M0-4 | 同一策略连跑两次，主指标差异 ≤ 3pt；评委同向率 ≥ 70%；产出基线卡 | L |
| M0-7 | 管理侧编排器骨架（只跑 M0 流程）+ 视图聚合 | 新增 `manager/rsi/{orchestrator,store,view}.js`、`manager/rsi/proposer.js`（只做人工写 pack，不做自动发散） | M0-6 | 能开一轮、能看进度、能出结论卡；中途杀进程重启能从断点续跑 | L |

**M1：单轮完整链路（单点变异）**

| ID | 任务 | 改/新增文件 | 依赖 | 验收标准 | 规模 |
|---|---|---|---|---|---|
| M1-1 | 六类载体校验器 + 注册表 + 三条边界强制 | 新增 `app/src/rsi/kinds/{index,prompt,context,executor,granularity,rubric,code}.js`、`app/src/rsi/rsiGuard.js`；`data/rsi/kinds.json` | M0-4 | 6.3 七条检查各有 1 条负向用例；凭据正则、放宽 rubric、越界 touches 全部拦住 | L |
| M1-2 | 物化器（写策略包目录 + pack-diff + hash 回填） | 新增 `manager/rsi/materialize.js` | M1-1 | 同 packRef+hash 重跑不重写；`pack-diff.json` 能支撑变更卡全部字段 | M |
| M1-3 | 提案器（自动发散，走桥接） | `manager/rsi/proposer.js`（补全，复用 `askBridge`） | M1-2 | 给定目标指标能产出 ≥1 个合法候选；产出不合法的候选被校验器拒并给出理由 | M |
| M1-4 | 评委接线（复用 bench）+ 双次评分 + 同向率 | 改 `app/src/engine/bench.js`（导出 `judgePass`/`judgePromptHash`，支持 `pass2` 反向顺序）；新增 `manager/rsi/evaluator.js` | M0-6 | 每 hunk 两次评分落盘；同向率计算与人工核对一致；A 侧缓存命中率 ≥ 95% | L |
| M1-5 | TDD 接线 + 人工闸门 ①（代码类） | `manager/rsi/orchestrator.js` 调用 `/api/dev/*`；`manager.js` 增 `IMPL_PATH_RE` 负向黑名单与 `rsiGuard` 接入 | M1-2 | 跑绿通过后 worktree 保留；跑红退出码 0 时判 `TDD_RED_SUSPECT`；实现补丁动 tests/ 被拒 | M |
| M1-6 | 看板：第 4 个页签 + 六视图 + 四种状态 | `manager/ui.html`（追加 `tab-evo`，约 400 行 JS + 30 行 HTML/CSS）、`manager/rsi/view.js` | M0-7,M1-4 | 六视图字段齐全；样本不足时不给百分比；运行中 2 秒刷新且有「没有新动静」提示 | L |
| M1-7 | 采纳/驳回/回退 + 审计条 + 报告导出 | `manager/rsi/orchestrator.js`（decide/rollback）、`GET /api/rsi/audit`、`/run/report` | M1-4,M1-6 | 回退 5 分钟内生效且产生新 run；回退后自动跑闸门；导出 md 与原 `conclusion.md` 一致 | M |
| M1-8 | 回归与发版 | `tests/checks/c23-rsi.js`（新增）、`tests/COVERAGE.md`、`VERSION` | 全部 | `node tests/run-all.js` 全绿（含 4 道守卫）；发版闸门通过；文档清单同步 | M |

**M2：多轮 + 组合变异**

| ID | 任务 | 改/新增文件 | 依赖 | 验收标准 | 规模 |
|---|---|---|---|---|---|
| M2-1 | 组合变异（多 kind 同轮）+ 候选并行 ≤2 | `manager/rsi/{orchestrator,materialize}.js`、`app/src/rsi/kinds/index.js` | M1-7 | 2 个候选并行互不污染（不同 worktree / 不同 packRef）；组合包的 `touches` 合并去重 | L |
| M2-2 | 代码类变异影子 A/B（实例池） | `manager/manager.js`（`st.child` → 实例池，临时端口 `appPort+100+slot`）、`manager/rsi/orchestrator.js` | M2-1 | 候选版本实例能跑基准集、能被停掉；端口冲突时明确报错而不是静默失败 | L |
| M2-3 | 留存集复现流程 + `stale` 联动 | `manager/rsi/evaluator.js`、`app/src/rsi/dataset.js` | M1-7 | 复现只跑一次、只回聚合；改基准集后历史结论自动 `stale` | M |
| M2-4 | 累计配额与月度上限 | `GET /api/rsi/state`、`manager/rsi/store.js` | M1-7 | 达上限后 `run/open` 返回 429；看板显示剩余额度 | S |
| M2-5 | 连续 N 轮调度（手动触发 + 间隔） | `manager/rsi/orchestrator.js` | M2-1,M2-4 | 连跑 5 轮不内存泄漏；每轮独立预算；任一 bug 可单轮取消 | M |

### 11.2 风险清单

| # | 风险 | 触发信号 | 缓解措施 | 兜底 |
|---|---|---|---|---|
| 1 | **目标函数被刷**（优化评委而非产物） | 主指标持续升但人工抽检通过率下降；`agreement` 高而 `humanAudit` 低 | 六条硬规则全落代码（8.1~8.4）；同向率 + 留存集复现双门；评委与生成器不同源且 hash 冻结 | 第 4.4 节 M1→M2 的刹车：**出现一次「指标变好、人觉得更差」就停轮修指标**（写进看板：该状态自动禁用「开一轮」按钮，需 owner 手动解锁） |
| 2 | **成本失控** | `budget.used / max` > 80%；单轮成本 > 1.5 次全量评审；月度累计逼近上限 | 7.4 五道上限在评估器内逐次累加拦截；`cost.js` 开轮前预估 + 超 ¥2 需确认（同站点 `/api/estimate` 口径） | `failed(BUDGET_EXCEEDED)` 保留半成品可续跑；月度上限 429；看板红字 |
| 3 | **站点被自己的候选改坏** | 站点健康检查连续失败；闸门红；`dev/green` 非 0 | 代码类只走 TDD（用例先冻结）+ 发版闸门 + 合并需人工；影子实例独立端口与 worktree | worktree 保留到结论落定 → `git revert` / 丢弃 worktree；回退后自动跑闸门；最坏情况管理器仍可启停与切回上一版 |
| 4 | **评委漂移**（模型侧静默升级） | 同策略连跑两次主指标差 > 3pt；缓存命中率异常（`judgePromptHash` 未变却大量 miss） | 评委模型名与其 hash 记入 `run.judge`；`judgePromptHash` 进冻结清单；每轮记录评委 `model` | 结论降级为 `directional`；M0 基线定期重跑（「例行体检」场景，第 3.2 节场景 4） |
| 5 | **并发写冲突** | `reviews/*.json` 出现半份内容；`run.json` 被两份内容交替覆盖 | 5.2.2 写权限表（每类文件单一写者）；`run.json` 只由管理进程写；产物走 `mergeSave` 合并写（现有机制）；`job.progress` 环形上限 200 | 所有落盘走 `tmp + rename` 原子写（现有 `artifactStore`/`bench` 均如此）；冲突时以 `updatedAt` 较新者为准并记 `run.warnings[]` |
| 6 | **数据膨胀** | `data/rsi/` 超过 2GB；`evaluations/` 单个目录 > 50MB；轮次 > 200 | `evaluations/<id>/hunks.jsonl` 一行一条（流式读，不全载）；`runs/index.json` 只存摘要；`holdout` 产物不落原文 | 「清理旧轮次」入口（owner）：保留 `recorded` + 最近 20 轮，其余只留 `run.json` 摘要；`bench/<runId>` 复用现有 `deleteRun` |
| 7 | **权限误用** | 内部令牌出现在日志/截图；管理页对局域网开放；`/api/rsi/*` 被非 owner 访问返回 200 | 内部令牌只在 4 条白名单路径生效、只认回环、不写日志（`runlog.redact` 已有 `token` 打码）；管理页仍受 `allowRemote` 开关与 owner 会话双重约束 | 删令牌文件重启即轮换；`verifySession` 里 `p.r !== 'owner'` 是硬约束（不在 RSI 里放宽）；审计记录所有闸门动作 |
| 8 | **冻结清单与 TDD 打架** | TDD 第 1 步后 `run/open` 或 C2 校验报 `RSI_FROZEN_MISMATCH` | 冻结「既有文件 hash 集合」而非目录 hash（6.4 末段）；新增测试文件放行 | 若真发生，`/frozen/refresh` 由 owner 重建并填 reason（留痕），**不允许自动刷新** |
| 9 | **回退不彻底** | 回退后指标仍是候选水平；`active.json` 已改但站点仍用候选 | 回退 = 改 `active.json` + 校验 hash + 跑一次闸门 + 记新 run；不做缓存 TTL（内容寻址天然失效） | 回退后 `rollback.verifiedAt` 为空即在看板红字提示「回退未验证」，并给「再跑一次闸门」按钮 |
| 10 | **留存集被污染** | `holdout` 的 diff 文本出现在提案器日志/产物；同一候选多次复现 | 8.1 的 API 隔离（只回 hash 与计数）；`replicate` 每轮一次 + 只回聚合 | 一旦发现泄漏：该轮 `stale`，`holdout` 全部重标（owner），并把泄漏记入 `frozen.reason` 历史 |

### 11.3 本期不做（与第 2.5 节非目标对齐）

| 不做 | 为什么 | 什么时候可能做 |
|---|---|---|
| 无人值守自动上线 | 第 2.5 节明确非目标；`decided → recorded` 必须有人点 | 不做（产品原则） |
| 跨仓库绝对分数排行榜 | 不同仓库 diff 难度不可比（第 2.5 节） | 不做 |
| 自动换 `holdout`（轮换考卷） | 换考卷即结论作废，自动轮换会让历史全部失效 | M3+，且必须 owner 手动 |
| 代码类变异的影子 A/B（同轮对比两版代码） | 要起第二站点实例（`manager.js` 现为单实例），架构改动大 | M2-2 |
| SSE 事件流推送 | 见 9.4（复杂度 >> 收益） | 只在 2 秒轮询实测撑不住时重新评估 |
| provider 精确 token 计费 | `llm.js` 现在不解析 `usage`；改成解析是独立的事 | M2+（会提升预算准确度） |
| tech-lead 独立登录管理页 | `verifySession` 硬编码只认 owner（5.2 理由 2） | M2+，需给管理页加「只读角色」（见 11.4 第 3 条） |
| 标注界面（标 keyChanges / goldFindings 的 UI） | M0 用 JSON 手工维护足够；做 UI 会挤掉评估器的工期 | M2+ |
| 多候选并行 > 2 | 队列 concurrency 写死 2；再多要改队列与资源隔离 | M2+ |

### 11.4 对第 3 章假设的工程修正建议（不回改原文）

以下五条是我在落地时发现的、**会实际影响工期或结论有效性**的地方。正文按她的口径实现，但建议在 M1 前确认：

1. **「5~8 仓库 / 30~50 diff」偏紧，且与「hunk ≥ 30 可用样本」的门槛会互相打脸。** 30~50 diff 若每个只有 8~10 处改动，总 hunk 约 250~500；扣掉字数差超限（经验值 5~10%）与评委解析失败（2~5%），可用样本约 220~450，能过门槛。但**如果某些仓库的 diff 很小**（比如只改一行），样本会迅速跌破 30，此时按第 3.3.5 节只能出「无结论」，一轮等于白跑。**建议**：在 `manifest.json` 里加一个硬约束「每个 split 的 `hunks` 总数 ≥ 150」，M0 建集时就卡住，不要等到评估阶段才发现样本不够。这条已写进 M0-3 的验收。

2. **第 4.4 节 M1 的验收「串起提议→改→跑红→跑绿→评估」把两类变异混在一轮里了。** 数据类载体（prompt/context/executor/granularity）**不需要跑红跑绿**——它们不改代码，TDD 五步在这里是空转；而代码类变异的 A/B 影子评估在 M1 又做不了（要实例池，见 11.3）。**建议**：M1 拆成两个交付物——
   - **M1a**：数据类单点变异的完整闭环（提议 → 物化 → 影子评估 → 评委 → 结论 → 采纳/回退），机械部分 ≤ 1 天无人值守；
   - **M1b**：代码类变异的「TDD + 闸门拦截」验证（**只验证闸门能拦住不合格改动，不做 A/B 评估**，即她验收里的「闸门拦截有一次真实记录」）。
   
   这样 M1 的两个验收（无人值守跑通 + 拦截记录）各归其位，不会互相阻塞。我按这个拆法写了 11.1（M1-5 只做接线与拦截，M2-2 才做代码类影子 A/B）。

3. **「评审负责人（tech lead）」在现有权限模型里没有对应角色，而管理页只认 owner。** 站点 `core/auth.js` 的 `ROLES` 是 `viewer < developer < reviewer < admin < owner`；PM 说的 tech lead 最接近 `reviewer`（能处置发现、能发起评审）。但 `manager.js` 的 `verifySession` 硬编码 `if (p.r !== 'owner') return null` —— tech lead 连管理页都打不开。**建议**：M1 阶段明确「开轮/批轮只归 owner」，把 tech lead 的场景降级为「由 owner 代操作 + 结论卡分享给 tech lead 看」；M2 再给管理页加只读角色（需要改 `verifySession` 的 `p.r !== 'owner'` 判定 + 给 `/api/state` 做字段裁剪，属于独立任务，不要塞进 RSI）。

4. **「每轮 ≤ 90 分钟」与「评委双次评分 + 2 秒轮询串行」有冲突风险。** 386 处 × 2 次评分 = 772 次评委调用。评委串行、单次 3~8 秒，乐观估计 40~100 分钟，**已经吃掉 90 分钟预算的一半以上**，还没算影子评估的产物生成。**建议**：把「一轮 90 分钟」拆成两个预算——**产物生成 ≤ 40 分钟、评委 ≤ 45 分钟**，并允许「评委只跑一遍 + 对争议 hunk 跑第二遍」的降级模式（同向率样本从全量降到争议子集，`agreement.samples` 会变小，必须在结论卡里写明）。这条不影响第 3 章口径，只是把目标拆细。M1-4 的验收里加一条「772 次评委调用的实测耗时」。

5. **第 3.3.5 节第 6 条的「评委同向率 ≥ 70%」缺定义，M0 语境下只能是「评委自一致性」。** 详见 8.2 的**假设**框。**建议**：在 M0 报告里明确写成「同向率 = 双次评分（第二次顺序反向）判定一致率」，并把「评委与人工抽检的一致率」单列一个指标（暂名 `humanAgreement`），两者不要混用一个词。若 PM 原意是后者，M0 的验收门槛需要重定（人工抽检只有 10~40 条，样本不足以支撑 70% 的门槛）。

**其它两条小的工程口径（不影响她的结论，只是落地约定）**：
- **策略包版本号只增不改**：同 id 同 version 的目录一旦写盘即只读；要改就是新 version。这样回退点永远是「一个目录」，不需要 git 也能回。
- **`builtin` 包永不进 `active.json`**：`active.json` 缺失 = 用 builtin（隐式）。这样「回退到出厂」只需删 `active.json`，是最不可能出错的兜底。
