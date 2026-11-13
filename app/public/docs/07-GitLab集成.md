# GitLab MR 集成

> 可选能力。配置后，平台可以直接评审 GitLab 上的 Merge Request，无需本地 git 仓库。

## 配置

在 `app/config.yaml` 中加入：

```yaml
gitlab:
  baseUrl: https://gitlab.example.com
  token: glpat-xxxxxxxxxxxx      # 需要 read_api 权限
  webhookSecret: a-random-secret # 用于 Webhook 校验
  autoReview:
    mode: single                 # single | parallel（自动评审的默认模式）
```

重启服务后顶栏出现「**GitLab MR**」入口。

## 导入 MR 评审

1. 顶栏「GitLab MR」→ 搜索项目 → 列出该项目打开的 MR；
2. 点「**导入评审**」：拉取 MR diff（含新增/修改/删除/重命名状态合成），生成一次比对；
3. 之后流程与本地比对完全一致：生成说明 / 流程图（agent 模式需本地仓库可解析时）/ 评审发现 / 评论 / 报告。

## 回写 MR 评论

评审完成后可「**回写 MR 评论**」：把已采纳 / 待处理 / 全部发现回写为 MR notes。

- 只写评论，**不碰合并状态**（不 approve、不 merge），评审决策权仍在人；
- 回写内容含严重度、类别与建议修法，与平台内发现一致；
- 发起时选择**回写范围**：`1` = 只回写已采纳的发现（默认）、`2` = 回写全部待处置（草稿）发现、`3` = 回写全部发现。AI 发现仅辅助判断，回写后由人在 MR 上继续讨论。

## Webhook 自动评审

把 `http://<host>:<port>/api/webhook/gitlab` 配置到 GitLab 项目的 Webhook（勾选 Merge request events，Secret Token 填 `webhookSecret`）：

- MR 新建/更新时自动触发评审发现（按 `autoReview.mode`）；
- **幂等**：同一 MR 同一头提交只自动评审一次，重复事件不重复跑；
- 令牌校验不通过的事件直接拒绝。

## merge 自动归档

MR 合并（merge 事件）时，平台自动把该 MR 的评审结论归档进**报告中心**——无需人工操作，形成无人值守闭环。

## 说明

- MR 模式的评审发现同样支持并行模式与人守门处置，处置后再回写；
- 本地 agent 相关能力（流程图等）依赖能解析到本地仓库路径；纯 MR 模式下无本地仓库时自动退回模型直连。
