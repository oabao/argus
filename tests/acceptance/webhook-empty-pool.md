# Webhook 在「没配评审组合 / 工具池为空」时也必须能跑

## 背景（用户真报障）

真环境（内网 GitLab `http://200.200.24.5`）上点 Webhook 的 **Test → Merge request events**，返回：

```json
{"error":"anyActive is not defined"}
```

HTTP **502**。而 Push Events 返回 200 正常。

## 根因

`app/src/http/api.js` 的 webhook 分支里有两套入队路径：

```js
if (poolEmpty) {
  queue.enqueue('findings', {...});            // 分支 A：没配模型/组合，最朴素的入队
} else {
  let anyActive = false;                        // ← 声明在这里
  const take = ...;
  ...
}
if (failures.length && !jobs.length && !anyActive) { ... }   // ← 在分支外用
```

只要用户**没装配评审组合**（`presets` 为空 / `autoReview.preset` 写了一个不存在的 id），
就会走分支 A，`anyActive` 从未声明 → `ReferenceError` → 外层 catch → 502。

这不是「某个配置没配好」的问题：**平台明确支持「不配组合也能跑」**（分支 A 就是为这个写的，
注释原话「不让『没配组合』演变成『webhook 完全不工作』」）。结果是这条兜底路径自己崩了。

## 形态矩阵

| 形态 | 场景 | 需要覆盖 |
|---|---|---|
| 工具池为空 | 没配模型条目 / 没配组合 / preset 指向不存在的 id | 是（本次 bug 的形态） |
| 工具池非空 | 配了模型或组合，走 trigger 入队 | 是（不能为了修 A 弄坏 B） |
| 复用 / 已在跑 | 说明已有结果、检查任务在跑，返回 0 个新任务 | 是（`anyActive` 原本就是为区分这两种） |
| 增量无新增 | 只改了描述、没有新 hunk | 是（说明侧跳过，检查仍要跑） |

## 验收点

| # | 用户期望（不看代码能判断对错） | 期望结果 |
|---|---|---|
| P1 | 没配评审组合时，GitLab 的 Test 按钮不应报错 | HTTP 200，不是 502 |
| P2 | 响应里不能出现 `is not defined` 这类程序错误 | 响应体无 `ReferenceError` / `is not defined` |
| P3 | 没配组合时也应该**真的开始检查**（不是静默什么都不做） | 受理结果里出现 findings 任务 |
| P4 | 配了组合时行为不变（不能为了修兜底路径而弄坏主路径） | 仍能正常入队 |
| P5 | 「已有结果复用」不会被误判为失败 | 不走「评审未能完成」分支 |
| P6 | 同一个事件重复投递仍然幂等 | 第二次返回 deduplicated |
