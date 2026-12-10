# Webhook 参数：按仓库配置自动评审的过滤与附加项

## 背景与口径

「跳过哪些目录」「要不要跳过文档」「要不要自动审稿」都是**这个仓库该怎么评**，不是全站偏好。
所以它们不进平台设置（`settings.json`）、不进 `config.yaml` 的全局段，而是**跟着 GitLab 项目的那条 Webhook 走**：

```
http://<平台地址>/api/webhook/gitlab?project=<项目ID>&token=<webhookSecret>&skipDirs=docs,vendor&skipNonCode=1
```

一个项目一条 URL，天然按仓库隔离；换仓库不会互相污染。（v2.19 起 `settings.genSkipDirs/genSkipNonCode`
已被强制清空，正是为了避免 A 项目该跳的目录在 B 项目静默生效。）

## 参数表

| 参数 | 取值 | 不填 |
|---|---|---|
| `skipDirs` | 逗号/空格分隔的仓库根相对路径前缀；可写多级（`vendor/lib`），也可写完整文件路径精确排单个文件（`CLAUDE.md`、`src/legacy.js`） | 不过滤 |
| `skipNonCode` | `1/true/yes/on` → 跳过 .md/.txt/.rst/.pdf/图片/音视频/压缩包/字体/jar/so/dll 等 | 不跳过 |
| `autoCritic` | `1/true/yes/on` → 说明跑完自动审稿，判「建议改进」的按意见重写 | 不审稿 |
| `flowchart` | `1/true/yes/on` → 生成 HTML 流程图（**要求组合选中可用的本地 Agent；流程图由选中的第一条 Agent 生成**） | 不生成 |
| `journey` | `1/true/yes/on` → 说明跑完自动接「代码走读旅程」 | 不生成 |
| `project` | GitLab 项目 ID（数字） | 不限定（与现行为一致） |
| `token` | 与 `gitlab.webhookSecret` 相同的值 | 回落 `x-gitlab-token` 头 |

## 用户能感知的期望

| # | 期望（不看代码能判断） | 验收点 |
|---|---|---|
| W1 | 在 URL 上写 `skipDirs=docs,vendor`，MR 自动评审就不给 docs/vendor 下的文件生成说明 | 队列 payload 里的 skipDirs 含这两项 |
| W2 | 写 `skipNonCode=1` 时，只有 .md 改动的 MR 不会被送去生成说明/检查 | 过滤后无文件 → 不建任务 |
| W3 | 写 `autoCritic=1`，说明任务跑完自动接审稿 | generate payload 的 autoCritic 为真 |
| W4 | 写 `journey=1`，说明任务跑完自动接走读旅程 | generate payload 的 journey 为真 |
| W5 | 写 `flowchart=1` 但组合没开 agent 深读时，**不能假装生成了**，要写明原因 | 返回/评论里有「未生成流程图」+ 原因 |
| W6 | 参数拼错（如 `skipNonCode=yesplease`、`skipDirs=../etc`）时按**没填**处理，不能变成「跳过一切」或路径逃逸 | 非法项被丢弃 |
| W7 | 使用 Secret Token 头；无此头时兼容旧 URL token | 正确的头优先，缺凭据返回 401 |
| W8 | 带了 `project=123` 时，其他项目的 MR 事件被拒 | 不匹配 → 拒绝，不跑任务 |
| W9 | 不写任何参数时，行为与现在**完全一致** | 老 URL 原样可用 |
| W10 | 平台设置里**没有**新增这些全局开关（不能出现「设置里改了影响所有仓库」） | settings 接口无这些字段 |
| W11 | 参数过于夸张（500 个目录、单目录 5000 字）时被截断而不是拖垮服务 | 上限生效且返回说明 |
| W12 | 面板里能直接生成带参数的 URL，并指引填写 Secret Token | URL 无 secret 或占位 token |

## 形态矩阵

| 形态 | 场景 | 覆盖 |
|---|---|---|
| 常态 | URL 带合法参数 | W1~W5 |
| 空态 | URL 不带参数 | W9 |
| 非法 | 拼错 / 越界 / 超长 / 超量 | W6 / W11 |
| 鉴权 | URL token / header token / 都不带 / 带错 | W7 |
| 跨项目 | project 不匹配 | W8 |
| 前置缺失 | flowchart 但组合未开深读 | W5 |

## 明确不做

- 不做全局默认（不进 settings / config.yaml）
- 不做「规则名 → 规则表」的间接层（一个仓库一条 URL 足够）
- 不做在 URL 里传评审组合（组合仍由 `autoReview.preset` 决定，属全站配置，不是仓库相关）
