# GitLab MR 集成

> 可选能力。配置后，平台可以直接评审 GitLab 上的 Merge Request，无需本地 git 仓库。

## 配置

在 `app/config.yaml` 中加入：

```yaml
gitlab:
  baseUrl: https://gitlab.example.com
  token: glpat-xxxxxxxxxxxx      # 需要 read_api 权限
  webhookSecret: a-random-secret # 用于 Webhook 校验
  publicBaseUrl: http://192.168.1.10:8799   # 回链基址：评论里贴的平台链接用它拼
  autoReview:
    mode: single                 # single | parallel（自动评审的默认模式）
    explain: true                # 自动评审时同时生成 AI 说明
    onActions: [open, reopen]    # 哪些动作触发自动评审
    # preset: ps_1a2b3c4d        # 用某个评审组合跑自动评审
```

重启服务后顶栏出现「**GitLab MR**」入口。

`publicBaseUrl` 要填**同事浏览器能打开的地址**（局域网 IP 或域名）。填 `127.0.0.1` 别人点不开；不填也能自动评审，只是 MR 评论里会写明「暂无回链」。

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

- MR 新建 / 重开时自动触发**AI 说明 + AI 检查**（`autoReview.explain: false` 可只跑检查）；
- 默认**不响应 update**：改描述、加标签也会发 update，每次都重跑既费钱又没新信息。
  真改了代码会带来新的头提交，幂等键随之变化，所以不会漏评审；确实想让 update 也触发就写 `onActions: [open, update, reopen]`；
- 指定 `autoReview.preset` 后按该组合跑（说明与检查都用组合里的工具）；不指定则按 `mode`；
- **幂等**：同一 MR 同一头提交只自动评审一次，重复事件不重复跑；
- 令牌校验不通过的事件直接拒绝。

## 回链：在 GitLab 上点开这个平台

自动评审会在 MR 讨论区留一条评论，点评论里的「**在智鉴 Argus 中查看本次评审**」直接进到这次评审（文件列表、说明、发现都在）。
再配一个项目徽章，就能从项目首页 / MR 页面随时进来：

1. 打开平台的「GitLab MR」面板，展开「在 GitLab 上点开这个平台（回链配置）」；
2. 照着里面的四个字段（名称 / 链接 / 徽章图片 URL），复制到 GitLab 项目的「设置 → 徽章 → 添加徽章」——**需要 Maintainer 以上角色**，只能由人点一次，平台没有权限替你在 GitLab 里建设置；
3. 保存后项目首页与 MR 页面就会出现「智鉴 Argus 评审」入口。

反方向也可用：评审工具条上的「**GitLab MR !N**」徽章可以点，回到 GitLab 的那个 MR。

## merge 自动归档

MR 合并（merge 事件）时，平台自动把该 MR 的评审结论归档进**报告中心**——无需人工操作，形成无人值守闭环。

## 说明

- MR 模式的评审发现同样支持并行模式与人守门处置，处置后再回写；
- 本地 agent 相关能力（流程图等）依赖能解析到本地仓库路径；纯 MR 模式下无本地仓库时自动退回模型直连。
