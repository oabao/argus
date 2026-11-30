# 验收点补充：外部触发 API 的参数/边界/知识库生效（v2.16.0 补充）

> 起因：用户指出「并发提交、查询结果、参数缺失默认值、知识库、背景说明、任务并发」等场景的测试覆盖不全。逐项对照后，确认 c30 覆盖了并发、查询、背景说明，但**漏了「参数缺失/默认值」「知识库实际生效」「查询参数边界」**三组。本清单补全这三组（含举一反三出的关联边界），作为 c30 的增量验收点。
>
> 纪律：断言写「用户期望」不写实现产物；同一语义（参数给了 vs 没给）分别一条；形态矩阵列全。

## 改动点

外部调用方通过 REST/MCP 触发/查询时，**参数缺失或给默认值、知识库开关、查询过滤参数**都应有一致、可预期的行为。

## 形态矩阵（补）

| 形态 | 在哪 | 需要覆盖 |
|---|---|---|
| 参数态：必填缺失 | repo/base/target 少一个 | 是 |
| 参数态：可选缺失回落默认 | useKb/mode/paths/skipDirs | 是 |
| 参数态：非法值 | idem 超长 / severity / status / limit | 是 |
| 知识库态：关 | useKb 默认 false | 是 |
| 知识库态：开但缺分支 | git 来源 needKbBranch | 是 |
| 知识库态：开且命中 | 文档真的进任务 | 是 |

## 验收点

### L. 必填参数缺失

| # | 用户期望 | 期望结果 |
|---|---|---|
| L1 | 触发说明缺 repo | 400，明确「缺少 repo / base / target」 |
| L2 | 触发说明缺 base | 400 同上 |
| L3 | 触发说明缺 target | 400 同上 |
| L4 | 触发检查缺 repo/base/target 任一 | 400 同上 |
| L5 | 空 body（{}）触发 | 400，不是 500、不是 NPE |

### M. 可选参数缺失回落默认

| # | 用户期望 | 期望结果 |
|---|---|---|
| M1 | 触发说明不传 useKb | 等同于 useKb:false（不检索知识库） |
| M2 | 触发检查不传 mode | 默认 single（用主模型单跑） |
| M3 | 触发不传 paths/hunkIds | 全量 diff（不过滤） |
| M4 | 触发不传 skipDirs/skipNonCode | 回落到全局设置里的跳过目录/非代码开关 |
| M5 | 高成本且不传 confirmCost | 回 needConfirm（不直接入队）—— 已有 A5，这里补「说明链路也一致」 |

### N. 非法参数值

| # | 用户期望 | 期望结果 |
|---|---|---|
| N1 | idem 超 128 字符 | 400「幂等键过长」 |
| N2 | 触发说明（explain）带 mr 缺 projectId 或 iid | 400「mr 需要 projectId 与 iid」（不被当作普通 repo/base/target 入队） |
| N6 | 触发检查（findings）带 mr 缺 projectId 或 iid，且不传 repo/base/target | 400「mr 需要 projectId 与 iid」（repo 可省、mr 分支可达，不报「缺少 repo/base/target」） |
| N3 | findings 查询 severity 给非法值（如 bogus） | 不报错，按「不过滤」返回全部（或明确忽略） |
| N4 | findings 查询 limit 给越界值（0 / 999999） | 钳制到 [1,500] 范围内 |
| N5 | findings 查询 status 给非法值 | 不报错，忽略过滤 |

### O. 知识库实际生效（不只字段透传）

| # | 用户期望 | 期望结果 |
|---|---|---|
| O1 | useKb:true 且知识库有命中文档 | 任务 payload 里带了知识库检索块（kbUsed>0 或 payload 有检索结果） |
| O2 | useKb 默认 false | 任务 payload 无知识库检索块（kbUsed=0） |
| O3 | 知识库文件来源（/api/kb/add 上传） | 触发时能检索到、注入 |
| O4 | git 知识库来源缺分支（未对齐 target） | 返回 needKbBranch（含 missing 列表），不入队 |

## 明确不覆盖（补充）

- **真实 GitLab MR 克隆**：仍属集成环境（需真实 GitLab 远端），O4 的 git 来源分支缺省场景用**夹具 mock kbsource.precheck** 验证 needKbBranch 返回路径即可，不真连 GitLab。
- **知识库检索质量（召回准确率）**：只测「检索被调用、结果进了任务」，不测「检索内容对不对」——后者是引擎算法问题，非本功能。
- **skipDirs 全局设置回落的跨请求一致性**：测「缺省时读取 settings.genSkipDirs」这一行为即可，不测 settings 变更的实时刷新。
