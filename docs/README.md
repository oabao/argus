# docs/ 目录索引

这里放**设计与历史材料**，不是给最终用户看的文档。
面向用户的使用手册在内置文档站：`app/public/docs/`（顶栏「文档」按钮打开）。

---

## design/ —— 设计与规范

**总体设计**
- `产品设计方案-v2.md` —— 产品定位与形态（个人 / 团队 / 企业）
- `system_design.md` —— 系统总体设计
- `system_design-preset.md` —— 评审组合（preset）子系统设计
- `发版步骤.md` —— 发版四步与闸门口径

**协作契约与规范**（改动前必读）
- `AI协作契约.md` —— 平台能力边界（不编译、不执行、不跑测试）
- `任务状态管理规范.md` —— 任务状态机与抢占式调度
- `增量影响判定规范.md` —— 增量重生成的影响面判定
- `说明与检查角色分工规范.md` —— 说明侧与检查侧的职责与质量分层
- `模块关注度评估标准.md` —— 「关注等级」的判据（与行数脱钩）
- `走读旅程-契约.md` —— 旅程数据结构与渲染契约
- `知识库-git来源-契约.md` —— 知识库 git 来源的接入契约

**子系统设计**
- `design-gitlab-multi-instances.md` + `tasks-gitlab-multi-instances.md` —— 多 GitLab 实例
- `design-ask-and-findings-agent.md` + `tasks-ask-and-findings-agent.md` —— 追问与发现详情
- `design-agent-first-evaluation.md` —— agent 优先的评估设计
- `AI说明与AI检查优化设计.md` / `AI评审优化开发计划.md` —— 说明与检查优化
- `API-MCP外部触发设计.md` —— MCP 外部触发
- `交互设计-代码抽屉v2.md` —— 代码抽屉交互
- `代码走读旅程优化设计方案.md` / `代码走读评级设计.md` —— 旅程与评级
- `增量重生成与并行度设计.md` —— 增量与并行度
- `知识库与背景知识优化方案.md` —— 知识库与背景
- `RSI设计.md` —— RSI 基准集

## diagrams/ —— 图

架构图、类图、时序图，`.mermaid` 可直接在支持的编辑器里预览。
`图1-方法流程图.svg` / `图2-系统架构图.svg` / `图3-时序图.svg` 为对外材料用图。

## assets/ —— 截图与示例

- 界面截图（`screenshot-*`、`ui-sample-*`）
- 示例评审报告（`示例评审报告.html`、`bench-report-sample.html`）
- 演示页（`demo-large-diff-journey.html`、`rsi-demo.html`）
- 基准数据与脚本（`bench-incremental.*`）

## archive/ —— 已归档

历史审计清单与已关闭的待办。**不要在这里新增内容**，新问题进 issue 或 design 文档。
