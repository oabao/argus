# 智鉴 Argus · 评审组合（Review Preset）— 系统设计与任务分解

> 架构师：高见远（Bob）｜ 关联 PRD：评审组合（Review Preset）
> 项目根：`/Users/zmb/WorkBuddy/2026-11-02-11-49-57/diff-review-v2`
> 后端 `app/src/`（Node.js ≥18，零 npm 依赖，原生 http）｜ 前端 `app/public/`（原生 JS + MUI-less CSS）
> 配套图：`docs/preset-class-diagram.mermaid`、`docs/preset-sequence-diagram.mermaid`
>
> 文档结构：**Part A** 系统设计（实现方案 / 文件 / 数据结构 / 流程 / 假设）· **Part B** 任务分解（依赖 / 任务 / 共享知识 / 依赖图）· **Part C** 界面方案（线框级，供 UI/UX 专项评估逐条核对）

---

## Part A · 系统设计

### 1. 实现方案

#### 1.1 问题本质（一句话）

「谁来做评审」目前是**每次请求临时拼出来的参数**（`tools.check` / `tools.explain` 数组 + `viaAgent` + 全局 `settings.arbitratorEnabled`）。评审组合要做的事只有一件：**把这组参数升级为一个具名、可保存、可被 API/界面/MCP 统一引用的平台实体**，请求侧从「传参数」变成「传一个 `preset`」。

因此本次改动的性质是**参数来源替换**，不是引擎改造：
- 引擎（detector/explainer）的入参形状**不变**，仍然吃 `payload.tools.check / tools.explain / payload.viaAgent / payload.mode`；
- 唯一新增的引擎入参是 `payload.arbitrator`（把仲裁开关从「全局 settings」提升为「按组合传入」）；
- 组合 = 一个**参数打包器 + 引用校验器**，在 `trigger.js` 这一层展开成现有形状。

这条路径的最大价值：`triggerExplain/triggerFindings` 已是 REST 与 MCP 的**单一事实来源**，只要在这里做展开，REST、MCP、Webhook、UI 四条入口自动一致，不需要各改一遍。

#### 1.2 存储选型：放哪里？（关键权衡）

三个候选：

| 方案 | 并发写 | 本地/S3 | 多实例 | 新增代码 |
|------|--------|---------|--------|----------|
| A. `data/presets.json` 单文件 | ❌ 整表读改写，两个并发保存必丢一个（组合数量小但不代表不会并发：管理员 + 个人同时改名） | 需自写 S3 分支 | ❌ 多实例互相覆盖 | 少 |
| B. `data/presets/<id>.json`（仿 artifacts） | ✅ 每项原子写 | 需新写 storage adapter + S3 实现 + `list*` 异步（本次刚踩过 `listReviews` 忘 await 的坑） | 依赖 S3 list | **多**（一整套适配器 + 两种实现） |
| **C. 复用已存在的 `MetadataRepo`，`collection='presets'`** | ✅ 每项一个文件，`tmp + rename` 原子写 | 本地 JSON / SQLite / Postgres **三实现现成** | ✅ 切 `storage.metadata: postgres` 即可跨实例 | **零**（只是调用方） |

**决策：方案 C。** 理由三条：

1. **并发问题直接消失**。`JsonFileRepo.put()` 是「一项一个文件 + tmp+rename」，两个并发的组合保存写的是不同文件，天然不互相覆盖；方案 A 的整表读改写在本项目里没有任何锁可用（零依赖，无 flock），必须自己写进程内互斥 —— 而进程内互斥在多实例下依然无效。
2. **不需要新写 S3 实现**。`meta` 与 `artifacts` 是两条独立适配链：`storage.metadata` 已有 `json`（默认）/`sqlite`/`postgres`。组合是**小体积平台元数据**，与产物体量完全不是一个量级，塞进 `meta` 是它的本职（幂等键 `webhookSeen`/`externalSeen` 已经在里面）。方案 B 要为此新增一套 adapter，是纯负担。
3. **落地路径最短**。`meta` 已注入 `createApi` 与 `createTriggerService`，无需改 `server.js` 的装配顺序（只需把 `presets` 再注入一次）。

落盘布局：
```
<dataDir>/meta/presets.ps_1a2b3c4d.json     ← JsonFileRepo（默认）
或 meta-sqlite/meta.db: crv_meta(collection='presets')
或 postgres:  crv_meta(collection='presets')
```
> 多实例 / 团队部署提示：`storage.artifacts: s3` 但 `storage.metadata: json` 时，组合仍是**本实例独有**的（与幂等记录同一致的既有约束）。团队共享组合需 `storage.metadata: postgres`。这一点写进共享知识与文档，不做额外适配。

**代价与已知取舍**：`list('presets')` 在 json 实现下是全目录扫描（按前缀过滤），N 很小（几十个量级）可接受；名字唯一性校验依赖 `list()`，因此**保存是 O(N) 读** —— 组合保存是低频操作，接受。

#### 1.3 preset 解析：名字 / ID / 重名 / scope

解析域统一为**「调用者可见集合」**，两侧（list、resolve）共用同一函数，避免「列表里能看到但生成时解析不到」这类错位。

```
visibleTo(preset, user):
  personal → preset.owner === user.username        // 个人组合只有本人可见
  team     → 任意已登录用户可见（含 viewer）        // 可用 ≠ 可写
  未开启登录（本地模式，user.role='owner'）→ 全部可见
```

解析顺序（`PresetStore.resolve(ref, user)`）：

1. `ref` 去空；空 → `400 / PRESET_EMPTY`「请先选择一个评审组合」。
2. 命中 `/^ps_[0-9a-f]{8}$/` → 按 ID 直查 `meta.get('presets', id)`。
   - 不存在 → `400 / PRESET_NOT_FOUND`「组合不存在：ps_xxx」
   - 存在则**再过一次 `visibleTo`**（防止猜 ID 越权读到别人的 personal 组合）→ 不可见按「不存在」处理，不泄漏存在性。
3. 否则按名字：`list()` → `visibleTo` 过滤 → `name === ref` 精确匹配（**不模糊、不忽略大小写**）。
   - 0 条 → `400 / PRESET_NOT_FOUND`「组合不存在：<name>」
   - >1 条 → `400 / PRESET_NAME_AMBIGUOUS`「有 2 个组合都叫「严格评审」，请改用组合 ID（ps_xxx / ps_yyy）」
   - 1 条 → 使用
4. 命中后 **不做失效跳过**：执行 `validateRefs(preset, catalog)`，有任何 missing → `400 / PRESET_STALE`（详见 1.5）。

**重名策略（用户决策 4）——「保存时挡住，而不是解析时猜」**：

| 保存的 scope | 冲突判定集合 |
|---|---|
| `personal`（owner=我自己） | 我的全部 personal 组合 **+ 全部 team 组合**（因为 team 对我可见，同名会造成解析歧义） |
| `team` | **全部组合**（任何 personal 都不可被我覆盖，但同名仍会让别人歧义吗？不会 —— 别人的 personal 对他自己可见，对我不可见；为保证「我保存后我自己一定能按名解析」，仍要求 team 名全局唯一） |

即：**保存者可见集合内名字唯一**。跨用户的 personal 可以同名（彼此不可见，互不影响）。这保证「能保存成功 ⇒ 之后按名解析一定唯一」，用户不会掉进「存好了却解析歧义」的坑。

更新（`body.id` 存在）时排除自身 `excludeId` 再判重。

**ID 生成**：`ps_` + `crypto.randomBytes(4).toString('hex')`（8 位小写 hex，与 PRD 一致）。生成后查一次是否已存在，冲突重试（≤5 次，实际上不可能失败）。客户端传入的 `id` 一律忽略（仅在 update 时用于定位）。

#### 1.4 组合 → 触发参数的展开（最小改动）

组合里存的是**工具 id**（`main-model` / `m_xxxxxxxx` / `main-agent` / `a_xxxxxxxx`），与 `engine/tools.js` 的 `pickByIds` 体系完全对齐，**不新建池、不复制密钥**。这是关键：池里换了 key，组合自动跟着走，绝不会出现「组合里存着一把旧 key」的僵尸配置。

展开规则表：

| preset 字段 | 生成说明 `triggerExplain` | 运行检查 `triggerFindings` |
|---|---|---|
| `models[] + agents[]` | `payload.tools.explain = [...models, ...agents].slice(0, 3)`（超过 `TOOL_LIMITS.explain`=3 时**取前 3 个并回传警示**，不报错，见 1.4.1） | `payload.tools.check = [...models, ...agents]`（≤ `TOOL_LIMITS.check`=6，保存时已校验） |
| `viaAgent` | `payload.viaAgent = preset.viaAgent`（同时决定 `flowchart` 是否生效、是否走 agent 深读） | 不参与（检查侧靠 `agents[]` 是否非空） |
| `models.length / agents.length` | 不推导 mode（说明侧无 mode 概念） | `payload.mode = deriveMode(preset)` |
| `arbitrator` | 不传（说明侧无仲裁） | `payload.arbitrator = preset.arbitrator` |
| `flowchart/journey/autoCritic/useKb/skipDirs` | **不进组合**，仍由本次请求传（决策：固定语义参数保持现状） | 同左 |

`deriveMode(preset)`（不落库，纯推导）：
```js
models.length && agents.length ? 'parallel' : (models.length ? 'single' : 'agent')
```
与 `detector.js:623` 现有的 effectiveMode 推导**逐字同源**，保证「组合推导出的 mode」与「detector 按工具数推导的 effectiveMode」永不打架。

**代码落点（trigger.js 内最小 diff）**：

```js
// 1) 解析一次（放在 toolSelectionOf 之前）
const presetRes = await resolvePresetOf(body, ctx);   // 空 ref → {none:true}
if (presetRes.error) return bad(400, presetRes.error, presetRes.extra);

// 2) 组合存在 ⇒ 组合覆盖客户端的 tools/viaAgent/mode/arbitrator
let explainSel = toolSelectionOf(body, 'explain');
let presetWarnings = [];
if (presetRes.preset) {
  const exp = presetToolIds(presetRes.preset, 'explain');   // 超 3 个时截断并给出 truncated 明细
  if (exp.error) return bad(400, exp.error, { reason: exp.reason });   // 只有「组合为空/工具全失效」这类才会 error
  explainSel = { ids: exp.ids };
  if (exp.truncated) presetWarnings.push(explainTruncateNote(exp.truncated));   // 见 1.4.1
}

// 3) 冲突参数一律拒绝（不静默忽略）
if (presetRes.preset && (body.viaAgent !== undefined || body.tools)) {
  return bad(400, '组合已包含评审者与方式，请不要同时传 viaAgent / tools');
}
```

`payload` 侧只有三处变化：
```js
useKb: !!useKb, viaAgent: !!viaAgentEff, flowchart: !!(flowchart && viaAgentEff),
tools: explainIds ? { explain: explainIds } : null,
// findings 额外：mode 用组合推导值；arbitrator 只在有组合时出现（保持老 payload 形状）
```

**为什么「冲突就报错」而不是「组合优先、忽略其它参数」**：用户原则 2 是「硬失败、不静默降级」。外部脚本若同时传了 `preset` 与 `tools`，静默取其一会让调用方以为自己的参数生效了 —— 必须让它看见错误。

#### 1.4.1 说明侧 3 个上限：提示 + 允许继续（用户已拍板，替换原「硬失败」）

组合**保存**仍按检查侧上限 6（一个组合可以服务两个用途）；但**说明侧**的并行择优上限是 `TOOL_LIMITS.explain = 3`。超过 3 个时的口径是「**明确告知 + 不拦截**」：

| 环节 | 行为 |
|---|---|
| 组合保存 | 按 6 校验（不变）。保存页在勾选区给一行常驻提示：「一个组合最多 6 个工具；用于 AI 说明时只取前 3 个」 |
| 选择组合时（前端） | 若该组合工具数 > 3，在**只读摘要区**下方出一行**黄字警示**（不弹窗、不拦按钮）：`该组合含 5 个工具，用于 AI 说明时只会用前 3 个（说明并行上限 3）；运行 AI 检查不受影响` |
| 触发（后端） | **不报错**。`presetToolIds(preset,'explain')` 返回 `{ ids: 前3, truncated: { total, used, dropped:[{id,label,kind}] } }`；`triggerExplain` 把 `truncated` 转成 `warnings[]` 回给调用方，并写进 `runConfig.presetTruncated = { total, used }`（历史可查，不用于复现） |
| 运行（引擎） | 按 `ids`（=3 个）执行，与用户已被告知的一致；不做二次截断 |

**截断顺序必须确定且可解释**：按组合里勾选的顺序取前 3 —— 即 `models[]` 顺序在前、`agents[]` 在后。这样「保留哪 3 个」由用户在组合里勾选的先后决定，不是服务端随机。

**agent 被截掉时的额外提示（易漏且后果明确）**：若 `dropped` 里含 `kind==='agent'`，警示要追加一句「本地 agent 不在前 3 个，本次说明不会用 agent 深读（流程图不可用）」，并且前端同时禁用「含流程图」勾选。否则用户会以为开了深读、实际没开。

**为什么不在触发时报错（与 1.5 引用失效的处理不同）**：
- 引用**失效**是"配置坏了"——组合声明的工具已经不存在，继续跑等于跑了个残缺的评审，必须拦住；
- 数量**超限**是"配置合法但超出某个用途的上限"——组合本身是好的，检查侧完全能用。此时拦住会让一个合法组合在说明侧彻底不可用，代价过大。**替代方案是"让用户在选择时就知道被截了"**：提示前置到选择时（而不是点生成时弹错），既满足「不静默截断」，又不打断主流程。

#### 1.5 引用失效 → 硬失败（判定口径）

「失效」= 组合里的某个 id 在**当前工具池**里取不到（`pickByIds` 的 `missing`）。池的取法与 `api.js` / `trigger.js` 现有 `pickToolEntries` 完全一致：

```js
const catalog = [...llm.modelToolEntries(), ...agent.agentToolEntries()];
```
注意 `modelToolEntries()` / `agentToolEntries()` 的既有语义已经覆盖了三种"不可用"：**被删除**（不在数组里）、**被停用**（`enabled === false`）、**配置不完整**（`resolveReviewModel` 抛错时该条压根不进候选）。所以「失效」不需要新判定逻辑，直接复用 `missing`。

失败文案（要能直接给人看，含修复指引）：
```
组合「严格评审」引用的工具已失效：m_1a2b3c4d、a_5e6f7a8b（可能已在「设置 → 其它工具」里删除或停用）。
请打开「评审组合」修复该组合后再生成（不会自动跳过，避免评审质量悄悄下降）。
```
机器可读部分（供前端直跳修复页、供 MCP 调用方判断）：
```json
{ "error": "…", "reason": "PRESET_STALE", "preset": { "id": "ps_1a2b3c4d", "name": "严格评审" },
  "missing": [{ "kind": "model", "id": "m_1a2b3c4d" }] }
```

**兜底边界（必须写清）**：组合校验发生在**入队之前**。如果任务已入队、用户随后在设置里删了模型，`detector.js` 现有的「⚠ 有 N 个工具已不可用，本次只用剩下的」软降级仍会生效 —— 因为任务已发起、无法回滚，此时报错只会留下半份产物。这个「入队前硬失败 / 入队后软兜底」的分界要在文档里说明，不是遗漏。

**保存时也校验引用**（不是只在触发时）：`POST /api/presets/save` 里同样跑 `validateRefs`，失效直接 400 —— 否则用户能存下一个「从出生就坏」的组合，体验更差。

#### 1.6 arbitrator 从全局 settings 改为按组合传入

现状（`detector.js:675`）：
```js
const arbitratorOn = effectiveMode === 'parallel' && !!settings.arbitratorEnabled;
```
改为（**保留无组合时的老行为**）：
```js
// payload.arbitrator 存在（= 本次由组合驱动）→ 组合说了算；不存在（老客户端/webhook）→ 沿用全局设置
const presetArb = (payload.arbitrator === undefined || payload.arbitrator === null) ? null : !!payload.arbitrator;
const arbitratorOn = effectiveMode === 'parallel' && (presetArb === null ? !!settings.arbitratorEnabled : presetArb);
```

兼容矩阵（三条都必须成立，作为测试断言）：

| payload.arbitrator | settings.arbitratorEnabled | effectiveMode | 仲裁 |
|---|---|---|---|
| 未传 | true | parallel | ✅ 开（老行为不变） |
| 未传 | false | parallel | ❌ 关（老行为不变） |
| `true` | false | parallel | ✅ **开**（组合优先于全局） |
| `false` | true | parallel | ❌ **关**（组合明确关掉，不能被全局偷偷打开） |
| 任意 | 任意 | single / agent | ❌ 关（仲裁只对并行多评审器有意义） |

保存侧归一：`arbitrator = (models.length >= 2) && !!input.arbitrator` —— 用户决策「勾 ≥2 个模型才出现仲裁选项」在**服务端也强制**（前端交互不能是唯一防线）。模型不足 2 个时即使传了 `true` 也存成 `false`，并在响应里带上 `normalized: { arbitrator: false }` 让前端能提示，而不是静默改写。
> 为什么是「≥2 个模型」而不是「≥2 个工具」：仲裁的作用是**对多个模型的近似重复发现做终审合并**（`detector.js` 的 M6 Arbitrator），本地 agent 的发现不走这条路径。所以判定基数是模型数。

#### 1.7 前端改造策略（生成入口严格只选组合）

原则：**入口收敛，配置页放开**。
- 生成/检查的入口：**只能选组合**，取消零散勾选（`genToolPicks` / `fndToolPicks` 在两个入口不再渲染）。
- 组合的编辑：在「组合管理」页里勾模型/agent —— 这是唯一勾选工具的地方。

落点（**视觉与交互细则见 Part C**；此处只列结构）：
1. `index.html` `#costMask` 内：原「生成器勾选」区（`#genToolGroup`）替换为 `#genPresetGroup`（`#genPresetSelect` 下拉 + 「管理」`#btnGenPresetManage` + 只读摘要 `#genPresetSummary` + 状态提示 `#genPresetHint`）。
2. `index.html` `#fndGoMask`（检查确认窗）同理替换为 `#fndPresetGroup`（`#fndPresetSelect` / `#btnFndPresetManage` / `#fndPresetSummary` / `#fndPresetHint`）。
3. 新增 `#presetMask` 弹窗（列表视图 + 编辑视图），三处入口：工具条只读徽章 `#presetBadge`（点开管理）、两个确认窗里的「管理」按钮、设置弹窗「其它工具」区下方一行链接（工具栏是主路径；设置里是"我以为在这里"的第二路径）。
4. **删除**工具条 `#findingsModeSeg`（可点的 `单模型/并行/本地 agent` 策略切换）—— 组合化后策略由组合推导，保留它会出现「工具栏说并行、组合说单模型」两个真相；模式改由 `#presetBadge` + `barSummaryText()` 承载。
5. `app.js`：`state.presets` 缓存 + `loadPresets()` / `renderPresetPicker(kind)` / `openPresetManager()` / `savePresetForm()` / `deletePreset()`；`doGenerate` / `doFindings` 的 body 改为 `{ preset: state.genPresetId }`，删除 `tools` / `viaAgent` / `arbitrator` 键。
   - **复用既有 `toolCatalog()`**（`app.js:5915`，已从 `settingsCache` 构建出 `{id, kind, name, usable}` 的完整工具池）来渲染组合表单的勾选清单 —— 不要为组合另建一份工具清单，否则两处 id/可用性口径会漂移；`GET /api/presets` 因此**不需要**返回工具池。
6. **自动种默认组合（U5 已改口径，替换原「空态置灰让用户自己建」）**：`loadPresets()` 返回空且工具池非空时，前端自动创建 `{name:'默认组合', models:['main-model'], agents:['main-agent'](仅 agentEnabled 时), viaAgent:跟随当前设置, scope:'personal'}`，并在管理页该行上方给中性 `.hint`「已按你当前的模型配置自动建好，可改名或另建」。
   - **持久幂等（复核 M2）**：`localStorage['argus_preset_seeded']`（或服务端 user 级 `seededAt`）只在从未标记时种一次，**删除/改名后不清标记也不再种**；必须等 `settingsCache` 就绪拿到主模型 id 后再发。
   - **工具池为空时跳过种子**，空态改为「还没配可用模型」+ `button.mini`「打开设置」。
   - **种子也失败时**才落入空态（`.empty` + 居中唯一 primary「按当前配置创建组合」，顶部「新建组合」隐藏）。
7. 按钮可用性（`syncActionAvailability`）两条规则：
   - 无任何可见组合（种子失败） → `btnGenerate`/`btnFindings` 置灰；**原因写在工具条徽章 E1 上**（`.preset-badge.bad` `未配置组合 · 点此新建`），点击直接进新建视图。
   - 选中组合含 `issues` → 置灰；E1 变 `.preset-badge.bad` `组合失效 · 点此修复`，点击**直达该组合的编辑视图**（不是列表）。
   - `#genPresetHint`/`#fndPresetHint` 保留作为弹窗内详述，**不再是唯一出口**（disabled 按钮不触发 click，`title` 在触屏不可见 —— 原因必须出现在按钮旁边）。
8. 「记住上次选择」不复用 `/api/project-defaults`（那是"按 repo 记住工具 id"的旧语义，已在入口失效），改为 `localStorage['argus_preset_'+kind]` 记组合 id（说明/检查**各自记忆**，见 U14）。旧接口**保留不删**（老客户端 / 外部脚本可能在用），只是生成入口不再读写它。
9. **两个当前组合必须同时可见（U14）**：`presetBadgeText()` 生成 E1 文案 —— 两侧 id 相同 → `组合：严格评审 · 并行 ×3`；不同 → `说明：严格评审 ｜ 检查：最快评审`（两个名字各成一枚 `.tool-kind` 胶囊，外层仍是紫 pill）。**不允许只显示其中一个**，否则用户会以为两边用的是同一个组合。
10. **"前 3"必须在编辑页可见（B3）**：组合编辑页的勾选区不复用 `renderToolPicks()` 的 catalog 顺序，改两段渲染 —— 已选段按 `models` 后接 `agents` 的顺序（与后端截断同源）+ ①②③ 序号徽章，第 4 颗起加「仅检查」标，第 3/4 之间插分隔线并注明含义；未选段仍按 catalog 顺序（详见 Part C §12.4）。

`flowchart` 与组合的关系：`flowchart` 仍是**本次生成参数**（不进组合）；当所选组合 `viaAgent === false` **或本地 agent 被"前 3"截掉**时，前端禁用「含流程图」勾选并提示「本次说明不会用本地 agent 深读，无法生成流程图」。判断依据来自 `GET /api/presets` 返回的 `viaAgent` + 前端按顺位算出的截断结果。

#### 1.8 架构模式

沿用项目既有的**分层薄壳 + 服务层单一事实来源**：
- `http/api.js`：路由 + 鉴权上下文 + 响应格式化（薄）
- `trigger/trigger.js`：参数解析 / 解析组合 / 展开 / 估算 / 幂等 / 入队（厚，唯一一份）
- `core/presets.js`：纯函数（校验/解析/推导/可见性），零 IO，可单测
- `storage/presetStore.js`：IO 适配（包 `MetadataRepo`）
- `engine/*`：只认 `payload`

新增代码严格遵守 project 既有硬约束：**零外部依赖**、`list*` 一律 `await`、原子写、路径 containment（`meta` 内部已做 `safeId` 处理）。

---

### 2. 文件列表（相对仓库根）

#### 新增

| # | 文件 | 内容 |
|---|------|------|
| N1 | `app/src/core/presets.js` | 纯函数：id 生成、`normalizePresetInput`、`validateRefs`、`presetToolIds`、`deriveMode`、`visibleTo`、`findNameConflict`、`toDto`、`REASON` 常量。零 IO、零 require（除 `crypto` 与 `engine/tools` 的常量） |
| N2 | `app/src/storage/presetStore.js` | `createPresetStore({ meta, toolCatalog })` → `list/get/save/remove/resolve/expand`，全部 async |
| N3 | `app/test/preset_store_test.js` | 数据层单测（json + 假 meta 异步实现双跑；覆盖重名/失效/权限/scope/ID 解析/并发写不互相覆盖） |
| N4 | `app/test/preset_trigger_test.js` | 触发链路单测（展开、mode 推导、arbitrator 兼容矩阵、explain 3 上限、preset+tools 冲突报错、runConfig.preset） |
| N5 | `tests/checks/c28-preset.js` | 真 HTTP 用例：起隔离实例 → 建组合 → 生成/检查 → 404/400/403 各分支（走 `tests/lib/harness`） |
| N6 | `app/public/docs/17-评审组合.md` | 用户文档（>500 字，含 docs_check 关键词） |
| N7 | `app/test/ui_preset.js` | 浏览器级 UI 用例：空态置灰与引导、建组合后恢复、失效态红提示、下拉选项文案 4 形态、**工具数 >3 时的黄字警示（含"谁没用上"）且按钮仍可用**、管理页行高亮（写法照 `app/test/ui_skipdir.js`） |
| N8 | `docs/ui-sample-preset.html` | **界面静态样张（评审物，不随包分发、不进 `app/public/`）**：按 Part C 规范画的可直接打开的单文件 HTML，覆盖列表/编辑/空态/生成入口/检查入口/失效/无权限/超限警示，支持明暗主题切换。用于 T04 完成前的 UI/UX 走查与 T04 的验收比对 |

#### 修改

> 编号说明：本节 `M1…M16` 是**文件编号**；UI 复核意见里的 M1/M2/M3 在正文一律写作「复核 Mn」，避免与文件编号混淆。

| # | 文件 | 改什么 |
|---|------|--------|
| M1 | `app/server.js` | 装配 `presets = createPresetStore({ meta, toolCatalog })`；注入 `createApi({…presets})` 与 `createTriggerService({…presets})`；`site.switchTo` 的 `setRoot` 列表里 `meta` 已在，无需加 `presets`（它不缓存路径） |
| M2 | `app/src/http/api.js` | ① 新增 `GET /api/presets`、`POST /api/presets/save`、`POST /api/presets/delete`；② `/api/estimate` 支持 `preset`（展开后走同一算价分支）；③ `respondTrigger` 透传 `reason/preset/missing`（否则前端拿不到可路由的错误） |
| M3 | `app/src/core/auth.js` | `ROUTE_PERMS` 增 `'POST /api/presets/save': 'developer'`、`'POST /api/presets/delete': 'developer'`（team scope 的 admin 门槛在 handler 内二次判定）；`GET /api/presets` 走缺省 viewer |
| M4 | `app/src/trigger/trigger.js` | 解析/展开/硬失败；`payload.arbitrator`；`buildRunConfigSnapshot` 增 `preset:{id,name,scope}`；`estimate(input, ctx)` 支持 preset；新增 `listPresets(ctx)`；`bad()` 支持第三个 `extra` 参数 |
| M5 | `app/src/engine/detector.js` | `:675` arbitrator 三态判定（见 1.6） |
| M6 | `app/src/mcp/tools.js` | 新增 `list_presets`（minRole viewer）；`EXPLAIN_SCHEMA`/`CHECK_SCHEMA`/`review_estimate` 增 `preset`；`review_estimate` 调用改传 `ctx` |
| M7 | `app/src/mcp/server.js` | 无需改逻辑（`list_presets` 复用现有 `minRole` 门禁）；仅在 `serverInfo.version` 之外的注释里登记新工具（可选） |
| M8 | `app/public/index.html` | `#presetMask` 管理页（列表视图 + 编辑视图）；`#costMask` 的 `#genToolGroup` 与 `#fndGoMask` 的 `#fndToolGroup` 换成组合下拉 + 只读摘要 + 提示条；工具条加只读徽章 `#presetBadge`、移除 `#findingsModeSeg`；设置弹窗「其它工具」区下加一行入口链接（详见 Part C） |
| M9 | `app/public/app.js` | `state.presets` + 组合 CRUD + 选择器渲染 + `syncActionAvailability` 两条新规则 + `doGenerate`/`doFindings` body 改造 + 失效引用跳修复 |
| M10 | `app/public/styles.css` | 组合列表/表单/失效徽章样式 |
| M11 | `app/public/docs/index.json` | 注册 `17-评审组合.md` |
| M12 | `app/test/docs_check.js` | `FEATURES` 增本次关键词（`评审组合`、`引用失效`、`组合 ID`、`仲裁`） |
| M13 | `tests/coverage.json` | 新增条目 `PRESET-01..05`（P0），`cases` 指向 N3/N4/N5 |
| M14 | `docs/API-MCP外部触发设计.md` | §3.3 schema 与 §4 触发参数补 `preset`、新增 `list_presets` 章节（外部契约文档必须与实际一致） |
| M15 | `tests/ui/u7-gaps.js` | `FND-13` 两条断言随控件改造重写（旧契约「三档 + 多选必须同时在」已失效，见 §20） |
| M16 | `app/test/ui_findings_fail.js` | 用例里点 `#fmParallel` 改为在 `#fndPresetSelect` 选并行组合（见 §20） |

---

### 3. 数据结构与接口

#### 3.1 Preset schema（落盘实体）

```jsonc
{
  "id": "ps_1a2b3c4d",              // 系统生成，^ps_[0-9a-f]{8}$
  "name": "严格评审（双模型+仲裁）",  // 必填，trim 后 1..40 字符
  "scope": "team",                  // "personal" | "team"，默认 personal
  "owner": "zhangsan",              // personal 归属；team 也记录创建者（仅展示）
  "models": ["main-model", "m_9f8e7d6c"],   // 引用 settings.reviewModels 池的工具 id
  "agents": ["a_5e4d3c2b"],                 // 引用 settings.reviewAgents 池的工具 id
  "viaAgent": true,                 // 说明侧是否走本地 agent 深读（含流程图前置）
  "arbitrator": true,               // models.length>=2 才有意义，保存时归一
  "createdAt": "2026-12-01T10:00:00.000Z",
  "updatedAt": "2026-12-01T10:00:00.000Z"
}
```
**不落库**：`mode`（由 `deriveMode` 推导）、`flowchart/useKb/journey/autoCritic/skipDirs`（保持请求参数）、`useCount`（不记录）。

列表 DTO（`GET /api/presets` 的单项，`toDto` 产出）：
```jsonc
{
  "id": "ps_1a2b3c4d", "name": "严格评审", "scope": "team", "owner": "zhangsan",
  "models": ["main-model","m_9f8e7d6c"], "agents": ["a_5e4d3c2b"],
  "viaAgent": true, "arbitrator": true,
  "mode": "parallel",                 // 推导值，供 UI 显示「并行 · 2 模型 1 agent」
  "canEdit": true,                     // personal 本人 / team 且 rank>=admin
  "issues": [                          // 空数组 = 可用；非空 = 抽屉里标红 + 入口置灰
    { "kind": "model", "id": "m_9f8e7d6c", "label": "deepseek-v3", "reason": "missing" }
  ],
  "createdAt": "…", "updatedAt": "…"
}
```
> `issues` 由服务端算好（前端不需要自己比对工具池），与「引用失效 → 硬失败」同源，保证预览与执行的判定一致。

#### 3.2 REST 接口

| 方法 | 路径 | 权限 | 请求 | 成功响应 |
|---|---|---|---|---|
| GET | `/api/presets` | viewer | – | `{ presets: [Dto] }`（按 `visibleTo` 过滤，`personal` 只出本人的） |
| POST | `/api/presets/save` | developer（team → admin+） | `{ id?, name, scope, models[], agents[], viaAgent?, arbitrator? }` | `{ ok:true, preset: Dto, normalized?: {arbitrator} }` |
| POST | `/api/presets/delete` | developer（team → admin+） | `{ id }` | `{ ok:true, id }` |

错误（统一 `{ error, reason?, field? }`，前端直接显示 `error`）：

| HTTP | reason | 场景 | 文案 |
|---|---|---|---|
| 400 | `PRESET_NAME_REQUIRED` | name 为空/超长 | 「组合名称必填（1~40 字）」 |
| 400 | `PRESET_NAME_TAKEN` | 可见集合内重名 | 「已存在同名组合「X」（team/personal），请换一个名字」 |
| 400 | `PRESET_NO_TOOL` | models+agents 全空 | 「至少要选一个模型或本地 agent」 |
| 400 | `PRESET_TOO_MANY` | > `TOOL_LIMITS.check`(6) | 「一个组合最多 6 个评审工具（当前 N 个）」 |
| 400 | `PRESET_BAD_TOOL` | id 不在池里 | 「工具不可用：<id>」 |
| 404 | `PRESET_NOT_FOUND` | update/delete 的 id 不存在 | 「组合不存在：<id>」 |
| 403 | `PRESET_FORBIDDEN` | 改他人 personal / 非 admin 改 team | 「团队组合仅管理员可修改」/「只能修改自己的个人组合」 |
| 400 | `PRESET_EMPTY` | 触发时 preset 为空 | 「请先选择一个评审组合」 |
| 400 | `PRESET_STALE` | 引用失效（触发或保存） | 见 1.5 文案，附 `missing[]` |
| 400 | `PRESET_NAME_AMBIGUOUS` | 名字命中多条 | 「有 N 个组合都叫「X」，请改用组合 ID」 |
| 400 | `PRESET_CONFLICT` | 同时传 `preset` 与 `tools`/`viaAgent`/`mode` | 「组合已包含评审者与方式，请只传 preset」 |
| 400 | `PRESET_EMPTY_TOOLS` | 组合的工具在展开时全部不可用（理论上被 STALE 先拦，兜底） | 「组合「X」没有可用工具，请修复该组合」 |

> 说明：原先的 `PRESET_LIMIT_EXPLAIN`（说明侧超 3 个即 400）**已按用户口径移除** —— 改为「截断 + 警示」，见 1.4.1。触发响应新增 `warnings: string[]`（可选字段，无警示时不出现，保持老响应形状）。

#### 3.3 触发接口的 `preset` 参数

`POST /api/generate`、`POST /api/findings/generate`、`POST /api/estimate`、`POST /api/external/estimate`：

| 字段 | 类型 | 说明 |
|---|---|---|
| `preset` | string | 组合**名字或 ID**。传了即接管 `tools`/`viaAgent`/`mode`/`arbitrator`；同时传其它选择参数 → `PRESET_CONFLICT` |

响应附加（可选，无则不出现，老客户端无感）：
```jsonc
{
  "jobId": "…", "key": "…",
  "warnings": ["组合「严格评审」含 5 个工具，本次生成说明只用前 3 个（主模型、deepseek-v3、glm-4.6）；运行 AI 检查不受影响"]
}
```
`/api/estimate` 同样返回 `warnings`，让确认窗在算价阶段就能显示同一句提示（与 1.4.1 的"选择时提示"同源，避免两处文案不一致）。

**移除**：`models`（本来 REST 也没有，只有 `tools`）、`viaAgent`、`arbitrator` 由前端不再发送。
**保留兼容**：完全不传 `preset` 的老客户端行为**逐字不变**（`tools`/`viaAgent`/`mode` 继续生效、`arbitrator` 继续读全局 settings）。这是硬要求 —— webhook、外部脚本、旧页面都不该因为这次改动变脸。

`buildRunConfigSnapshot` 增字段（决策 1：只存 id/name，不存展开快照用于复现）：
```jsonc
"preset": { "id": "ps_1a2b3c4d", "name": "严格评审", "scope": "team" }
```
> `runConfig.tools` 的既有快照**保留**：它记录的是「本次实际跑了哪些工具」，用于历史页展示与排障；但它**不作为复现依据**（组合改了/删了，历史仍按 `preset.name` 展示，缺失时显示「组合「X」（已删除）」）。这与用户决策 1 不冲突，且避免拆掉现有的历史展示链路。

#### 3.4 MCP 工具

| 工具 | minRole | 变更 |
|---|---|---|
| `list_presets` | viewer | **新增**。无参 → `{ presets: [Dto] }`（含 `mode`/`issues`/`canEdit`） |
| `review_trigger_explain` | developer | schema 增 `preset: {type:'string', description:'组合名或 ID（ps_xxxxxxxx）'}` |
| `review_trigger_check` | reviewer | schema 增 `preset` |
| `review_estimate` | developer | schema 增 `preset`；`run` 改 `trigger.estimate(args, ctx)` |

MCP 不做单独的组合 CRUD（写组合是管理动作，走 UI/管理 API 更合适）；调用方用 `list_presets` 拿到可用组合名/ID 再传 `preset`。

#### 3.5 引擎侧唯一改动点

`detector.js` 仅一行语义（见 1.6）。`explainer.js` **不需要改** —— 它已经吃 `payload.tools.explain`（v2.15.40 起的多生成器择优路径）。

---

### 4. 程序调用流程

见 `docs/preset-sequence-diagram.mermaid`（四阶段：创建组合 → 生成入口只选组合 → 触发/展开（引用失效硬失败、说明侧超限只警示）→ 检查侧并行+仲裁）。

关键不变量（时序图中已体现，测试须断言）：
1. **保存前查重、解析时不再猜** —— 名字歧义只可能出现在"跨用户同名 personal"，此时报 `PRESET_NAME_AMBIGUOUS`。
2. **`await` 一切** —— `meta.list/get/put/delete` 在 postgres 实现下是 Promise；本地 JSON 下 `await` 同步值同样成立（项目既定契约）。这是本次刚修过 `listReviews` 的教训，`presetStore` 的每个方法都必须 `async` + 内部 `await`。
3. **触发时先校验后入队** —— 任何 `PRESET_STALE` 都在 `queue.enqueue` 之前返回，不产生空任务/半份产物。

---

### 5. Anything UNCLEAR（假设与待确认）

| # | 事项 | 本期处理（假设） |
|---|---|---|
| U1 | 组合能否「复制 / 导入导出」 | 不做。PRD 未要求，且增加一层序列化契约 |
| U2 | 团队组合的写权限精确到 `admin` 还是 `owner` | ✅ **已确认：admin+**（与 `POST /api/settings` 同门槛，owner 天然包含） |
| U3 | personal 组合是否允许 `viewer` 创建 | **不允许**（developer+）。viewer 不能触发评审，建了也无意义，且避免脏数据 |
| U4 | 说明侧 3 个生成器上限 vs 检查侧 6 个 | ✅ **已确认（口径变更）：提示 + 允许继续，不再硬失败**。保存按 6；选择组合时若 >3 → 只读区黄字警示（不弹窗），可强制继续；后端截断为前 3 并把 `warnings[]` 回给调用方（详见 1.4.1） |
| U5 | 是否需要「默认组合」概念 | ✅ **已改口径：首次自动种一个默认组合**（`默认组合` / 主模型 + 主 Agent 若启用 / `viaAgent` 跟随当前设置 / `personal`），并在管理页给「已自动建好」提示；种子失败才落空态（空态保留「按当前配置创建」兜底）。理由：原「空态置灰 + 引导」是死路（用户要去猜"组合是什么"），自动种一个可用的默认组合能立刻开始工作，误建成本为零（personal、可改名可删） |
| U6 | 组合删除后历史任务如何展示 | `runConfig.preset.name` 仍在 → 显示「严格评审（已删除）」。**不还原**具体模型（决策 1） |
| U7 | `project-defaults`（按 repo 记住工具）接口的去留 | 接口保留、UI 入口停用。避免破坏外部调用方；后续可专门清理 |
| U8 | 本地模式（`auth.enabled=false`）下的 team scope | 视为「唯一 owner 的团队」，全部可读写（`user.role='owner'`，rank 达标） |
| U9 | 组合名是否允许 emoji / 特殊字符 | 允许（只做 trim + 长度限制 + 禁用控制字符）；不作为路径/文件名，无注入风险（文件名只用 id） |
| U10 | 是否需要组合「使用次数 / 最近使用」 | 不做（用户决策 5） |
| U11 | 工具栏是否放一个「全局当前组合」下拉 | **不放**（方案 A，见 §11）：只放只读徽章 `#presetBadge` + 进管理页，避免「改它两个动作一起变」的隐藏耦合。若 UI 评审倾向 B（全局单选 + 窗内可改），需额外设计「本次已临时改为 X」的差异提示 |
| U12 | 管理页是否需要搜索/筛选/排序控件 | 不做。N 很小（几十个量级）；团队在上、个人在下按 `updatedAt` 倒序已够用 |
| U13 | 组合行内「删除」是否需要输入确认 | 不做输入确认，改为行内二次态（`确认删除? 是/否`，3s 回退）。组合可重建、且不承载历史数据（历史只记 id/name） |
| U14 | 生成/检查两侧的组合是否允许不同 | ✅ **已确认：允许且各自记忆**（`argus_preset_explain` / `argus_preset_check`）。用户可以「说明用轻组合、检查用严组合」，这是刻意保留的灵活性。**但工具条徽章必须同时展示两者**（`说明：A ｜ 检查：B`），不能只显示其中一个 —— 见 §11 与 Part C §18 第 16 条 |

---

## Part B · 任务分解

### 6. 需要新增的依赖

**无。** 全部用 Node 内置模块（`crypto` 生成 id）与项目既有模块（`engine/tools` 常量、`storage/metadata`、`http`）。前端无新库（原生 DOM + 既有 CSS）。

---

### 7. 任务列表（按依赖排序）

#### T01 · 组合数据层与纯逻辑（基础设施）
- **Source Files**：`app/src/core/presets.js`(N1)、`app/src/storage/presetStore.js`(N2)、`app/test/preset_store_test.js`(N3)、`tests/coverage.json`(M13，先加条目占位)
- **Dependencies**：无
- **Priority**：P0
- **要点**：
  - `core/presets.js` 零 IO、零引擎依赖（工具条目由调用方传入，便于单测）
  - `presetStore` 全 async；`toolCatalog` 用**注入的函数**而非直接 require llm（避免循环依赖：`llm → tools`，`presetStore → llm` 会引入不必要的耦合）
  - 单测必须覆盖：id 格式、重名（personal×team 交叉）、失效引用、`deriveMode` 四象限、`visibleTo`、**并发保存两个组合不互相丢**（这正是不选单文件 JSON 的理由，用测试钉住）
  - 异步 meta（模拟 postgres 返回 Promise）与同步 meta（JSON）两套跑同一批断言 —— 防 `await` 漏写

#### T02 · 组合管理 REST 接口 + 接线
- **Source Files**：`app/src/http/api.js`(M2)、`app/src/core/auth.js`(M3)、`app/server.js`(M1)
- **Dependencies**：T01
- **Priority**：P0
- **要点**：
  - 三个路由 + `respondTrigger` 透传 `reason/missing/preset`
  - `/api/estimate` 支持 `preset`（展开后复用同一算价分支，**不允许**出现第二套计价公式）
  - `server.js` 一次性把 `presets` 注入 `api` 与 `trigger`（trigger 侧签名先接住，T03 才用到）
  - `ROUTE_PERMS` 两条显式条目（否则 `tests/checks/c6-wiring.js` 的「写操作必须有显式权限」会红）
  - handler 内二次权限：team → `rank>=admin`；personal → `owner===me.username`

#### T03 · 触发链路展开 + 引擎仲裁 + MCP
- **Source Files**：`app/src/trigger/trigger.js`(M4)、`app/src/engine/detector.js`(M5)、`app/src/mcp/tools.js`(M6)、`app/test/preset_trigger_test.js`(N4)
- **Dependencies**：T01
- **Priority**：P0
- **要点**：
  - `triggerExplain` / `triggerFindings` / `estimate` 三处解析组合；`preset` 与 `tools|viaAgent|mode` 互斥
  - `payload.arbitrator` 只在有组合时出现；`buildRunConfigSnapshot` 增 `preset`
  - `listPresets(ctx)` 供 MCP 使用（`ctx.user` 决定可见集合）
  - detector 三态判定 + 5 行兼容矩阵单测（含 `settings.arbitratorEnabled=true` 且组合 `false` 必须关）
  - 说明侧超 3 个：**不报错**，按顺序截前 3 + 响应 `warnings[]` + `runConfig.presetTruncated={total,used}`；单测断言「5 个工具的组合同样能成功入队，且 payload.tools.explain.length===3」「被截掉的是 agent 时 warning 含流程图不可用」
  - 老路径回归：不传 `preset` 时 `payload` 形状逐字不变（用快照断言）

#### T04 · 前端：组合管理页 + 生成入口只选组合
- **Source Files**：`app/public/index.html`(M8)、`app/public/app.js`(M9)、`app/public/styles.css`(M10)、`tests/ui/u7-gaps.js`(M15)、`app/test/ui_findings_fail.js`(M16)、`app/test/ui_preset.js`(N7)
- **Dependencies**：T02、T03
- **Priority**：P0
- **要点**（视觉与交互细则见 **Part C**，此处只列硬要求）：
  - 每个新控件都要被 `app.js` 引用（`c6-wiring` 的死控件检查）；每个前端 `fetch` 的 `/api` 路径后端必须存在
  - **U5**：首次 `loadPresets()` 空 + 工具池非空 → `seedDefaultPreset()` 自动建「默认组合」（personal），幂等、失败静默落空态（空态只有一颗 primary）
  - **U14**：`presetBadgeText()` 让说明/检查两个当前组合同时可见（同 → `组合：X · 并行 ×N`；异 → `说明：A ｜ 检查：B`）
  - **B3（阻塞）**：编辑页勾选区必须两段渲染（已选段按 `models`→`agents` 顺序 + ①②③ + 第 4 颗「仅检查」+ 第 3/4 分隔线），**不得复用 `renderToolPicks` 的排序**
  - **B4（阻塞）**：置灰原因挂在 `#presetBadge`（`.bad` 红样式 + 点击直达修复/新建），弹窗内 hint 只作详述
  - 组合表单：勾 ≥2 模型才显示「LLM 仲裁」；取消到 <2 时自动收起并清位（与服务端归一一致）
  - 保存失败（重名/失效/超限）按 `field` 高亮对应输入并显示 `error` 原文；编辑视图 **dirty 时禁止 Esc/✕/遮罩关闭**（行内提示，空表单不算 dirty）
  - `doGenerate`/`doFindings` body 里**不再出现** `tools`/`viaAgent`/`arbitrator`（grep 断言可加）
  - **删除**工具栏 `#findingsModeSeg`（可点策略切换）与两个入口的勾选区，并清掉对应死代码（§14.3）
  - 同步改写 `tests/ui/u7-gaps.js` 的 `FND-13` 与 `ui_findings_fail.js` 的点击目标（§20），否则 CI 必红
  - 只复用既有设计语言：不新增色板/字体/组件族；新 class 仅作布局容器（§10）；**两处对比度修正必须照做**（`.preset-warn` 正文用 `--text`、暗色 `.preset-row.bad .sum` 回 `--text`）
  - **验收比对基线**：实现逐屏对照 `docs/ui-sample-preset.html`（同一份 token、同一批 class、同样的文案与三级色阶）；样张只是外观基线，交互以 Part C §16 为准

#### T05 · 文档 + 覆盖率清单 + 端到端用例
- **Source Files**：`app/public/docs/17-评审组合.md`(N6)、`app/public/docs/index.json`(M11)、`app/test/docs_check.js`(M12)、`tests/coverage.json`(M13)、`tests/checks/c28-preset.js`(N5)、`docs/API-MCP外部触发设计.md`(M14)
- **Dependencies**：T01–T04
- **Priority**：P1
- **要点**：
  - 文档 >500 字 + 一级标题（`docs_check` 硬校验）；写清「引用失效为什么硬失败」「为什么必须用 ID 解决重名」「无组合时的引导」
  - `coverage.json` 新增 `PRESET-01..06`（P0）：CRUD / 名字与 ID 双解析 / 重名报错 / 引用失效硬失败 / 仲裁按组合生效 / **说明侧超 3 个只警示不阻断（截前 3 + warnings）**
  - `c28-preset.js` 用 `tests/lib/harness` 起隔离实例跑真 HTTP（含 403 非 admin 改 team、400 重名、400 STALE）

---

### 8. 共享知识（跨文件约定，工程师必须遵守）

1. **preset id**：`^ps_[0-9a-f]{8}$`，服务端生成，客户端传的 `id` 除 update 定位外一律忽略；文件名只用 id（`meta` 内部做 `safeId`），名字**绝不**参与路径。
2. **存储**：`meta` 的 `collection = 'presets'`，一项一个文件（`data/meta/presets.<id>.json`）。**`list/get/put/delete` 一律 `await`**（postgres 异步）。禁止另写 `presets.json` 整表文件。
3. **scope 判定**：`personal` 仅 `owner === user.username` 可见可写；`team` 全员可见（含 viewer），写需 `rank >= admin`（`atLeast(user.role,'admin')`）。本地模式（`auth.enabled=false`）按 `role='owner'` 处理。
4. **名字唯一域 = 保存者可见集合**：personal 与「我的全部 personal + 全部 team」比；team 与「全部组合」比；update 时 `excludeId`。解析在同一可见集合内精确匹配（不模糊、不忽略大小写），命中多条 → `PRESET_NAME_AMBIGUOUS` 要求用 ID。
5. **失效判定**：`id ∉ (llm.modelToolEntries() ∪ agent.agentToolEntries())` 即失效（删除 / 停用 / 配置不完整三种情况已被这两个函数覆盖，无需新逻辑）。**保存时**与**入队前**两处都必须校验；入队后的池变化由 detector 现有软兜底（不新增逻辑）。
6. **工具上限**：复用 `engine/tools.js` 的 `TOOL_LIMITS`（`explain=3`、`check=6`）。组合**保存按 6 校验**（检查侧上限）；**说明侧不报错**，按组合顺序取前 3 个并在响应里回 `warnings[]` + 记 `runConfig.presetTruncated`（见 1.4.1）。前端在**选择组合时**就要显示黄字警示，不允许只在点生成时才说。
7. **arbitrator 优先级**：`payload.arbitrator` 存在 → 组合说了算（`false` 也必须能压过全局 `true`）；不存在 → 读 `settings.arbitratorEnabled`（老行为不变）。保存归一 `models.length>=2 && !!input.arbitrator`。
8. **mode 不落库**：一律 `deriveMode()` 推导，公式必须与 `detector.js` 的 `effectiveMode` 同源。
9. **错误体约定**：触发链路失败返回 `{ ok:false, code:<HTTP数字>, error:<文案>, reason:<PRESET_*> , field?, missing?, preset? }`；`respondTrigger` 必须把这些附加字段原样透出（只剥 `ok`）。文案要能直接给人看（含下一步动作）。
10. **零依赖 + 原子写**：不引入 npm 包；写盘走 `meta`（内部已是 `tmp+rename`）；不做「读整表 → 改 → 写整表」。
11. **前端硬约束（`tests/checks/c6-wiring.js` 会红）**：新增控件必须在 `app.js` 被引用；新增 `POST` 路由必须在 `ROUTE_PERMS` 有显式条目；前端 `fetch` 的每个 `/api` 路径后端必须有路由。
12. **历史展示**：`runConfig.preset = {id,name,scope}`；不存展开快照用于复现。组合被删时显示「组合「X」（已删除）」，不尝试还原。
13. **文档约束**：新文档必须进 `index.json`、>500 字、含 `docs_check.js` 的 `FEATURES` 关键词，否则 `docs_check` 与 `run-all` 失败。
14. **UI 一致性**：新增界面**只允许**用既有 CSS 变量与既有按钮层级（`.primary` 主操作 / `.secondary` 次主操作 / `.mini` 轻动作 / `.ghost` 中性 / `.danger` 危险）。新增 class 只能是布局容器（flex/gap/padding），不得引入新色值、新字号、新圆角。状态色语义固定：红=`--sev-blocker`（失效/错误）、紫=`--ai`（当前组合徽章，与「AI 参与」同源）、蓝=`--primary`（选中/主操作）。
15. **测试契约变更（有意，不是回归）**：移除 `#findingsModeSeg` / `#fndToolPicks` / `#genToolPicks` 后，`tests/ui/u7-gaps.js` 的 `FND-13` 与 `app/test/ui_findings_fail.js` 的点击目标必须同步改（§20 给了逐行改法）。旧断言体现的是「模式开关 + 工具多选必须同时在」的旧契约，本次契约变为「组合是唯一入口」。
16. **"可解释的顺序"必须可见**：`preset.models` 后接 `preset.agents` 的顺序决定说明侧的前 3 名。前端任何展示评审器的地方（编辑页已选段、只读摘要、下拉）**必须保持这个顺序**，不得重排（尤其不得按 catalog 顺序渲染）。编辑页必须给 ①②③ 序号 + 第 4 颗起「仅检查」标 + 第 3/4 分隔线。
17. **默认组合只种一次（复核 M2，硬要求）**：`seedDefaultPreset()` 必须有**持久**的 seeded 标记（`localStorage['argus_preset_seeded']` 或服务端 user 级 `seededAt`），且**用户删除/改名后不清标记**。只靠 `state.seeded`（内存）会造出"我删了它又回来了"和"改名后冒出两个默认"。种子前必须 `await loadSettings()` 拿到主模型 id；工具池为空时**不种**，改引导去「设置 → 其它工具」。
18. **原因必须出现在按钮旁边**：任何导致 `btnGenerate`/`btnFindings` 置灰的状态（无组合 / 引用失效），都必须在工具条 `#presetBadge` 上有对应文案与红样式，且点击直达修复/新建；弹窗内的 `#genPresetHint` 只是详述补充。
19. **编辑页 dirty 保护**：编辑视图有有效修改时（空表单不算），`Esc` / `.mask-x` / 点遮罩都不关闭，改为行内提示；不允许因此弹第三层确认框。

---

### 9. 任务依赖图

```mermaid
graph TD
    T01["T01 组合数据层与纯逻辑<br/>core/presets.js · storage/presetStore.js · 单测"]
    T02["T02 组合管理 REST + 接线<br/>api.js · auth.js · server.js"]
    T03["T03 触发展开 + 引擎仲裁 + MCP<br/>trigger.js · detector.js · mcp/tools.js · 单测"]
    T04["T04 前端组合管理页 + 入口收敛<br/>index.html · app.js · styles.css"]
    T05["T05 文档 + 覆盖率 + e2e 用例<br/>docs/17 · index.json · docs_check · c28 · coverage.json"]

    T01 --> T02
    T01 --> T03
    T02 --> T04
    T03 --> T04
    T02 --> T05
    T03 --> T05
    T04 --> T05
```

**可并行**：T02 与 T03 在 T01 完成后可并行（两者只共享 `server.js`，约定由 T02 一次性把 `presets` 注入 `api` 与 `trigger` 两处，T03 直接使用 `deps.presets`，不改装配代码）。

---

# Part C · 界面方案（UI/UX 专项评估输入）

> 本节按「能直接照着画」的粒度写：线框、每个区块的 class/尺寸/取色变量、交互规则、六种状态、以及**必须同步改的测试断言**。
>
> **v2 修订摘要（按 UI/UX 评估报告：4 阻塞 + 12 重要 + 8 次要）**
> | 来源 | 问题 | 落点 |
> |---|---|---|
> | B1 阻塞 | 空态死路（让用户自己猜"组合是什么"） | **U5 改口径**：自动种默认组合（§12.3）；空态只作种子失败的兜底 |
> | B2 阻塞 | 工具条一个徽章 vs 两个当前组合 | `presetBadgeText()` 双组合展示（§11、§15） |
> | B3 阻塞 | 「前 3 截断」在编辑页不可见、顺序无法表达 | 编辑页勾选区两段渲染 + ①②③ + 「仅检查」+ 分隔线（§12.4） |
> | B4 阻塞 | 按钮灰了原因藏在没打开的弹窗里 | 原因上工具条徽章 `.preset-badge.bad`，点击直达修复/新建（§11、§15） |
> | 5/6 | option 无 scope 前缀、文案过长（弹窗实为 460px） | `[团队] 名称 · 形态`，去括号明细、去「点管理修复」（§13.2） |
> | 7/8 | `index.html:533` 旧文案变假话；E3 位置与形态 | 改写文案 + `button.mini` 紧跟其后（§11） |
> | 9/10 | 团队组合影响面不可见；选中组合消失无回落 | 团队徽章/toast/删除文案；三级回落规则（§12.4、§13.5、§16） |
> | 11 | dirty 时 Esc 直接丢失修改 | 行内提示替代关闭（§12.4、§16） |
> | 12/13 | 「并行」不带 N；空态两颗 primary | 三处统一 `并行 ×N`；空态隐藏顶部新建（§12.2、§12.3） |
> | 14 | 自造 760 断点与既有 900 冲突 | 删除，只补 `padding`（§10.2、§17） |
> | 15 | 超限提示一次灌满三行 | 拆两层：短句 + 折叠「为什么」（§13.3） |
> | 16 | `select` 与「管理」不齐基线 | `.preset-pick > select { margin-top:0 }`（§10.2） |
> | 17/18 | 两处对比度不达 AA（2.95:1 / 3.78:1） | `.preset-warn` 正文 `--text`；暗色 `.preset-row.bad .sum` 回 `--text`（§10.2、§17） |
> | 19–24 | 徽章前缀/ID 压暗/sticky/toast 单槽 等 | 分散落在 §11、§12.2、§12.4、§16 |
>
> 对应的可视化对照见 `docs/ui-sample-preset.html`（已同步到 v2）。
> 前提事实（已核实）：`.modal` 460px / `.modal.wide` 560px；`.mask` 全屏遮罩；`openModal()` 自动注入 `.mask-x` 吸顶关闭按钮、维护 `modalStack` 的 z-index 递增与焦点归还、`Esc` 走 `closeTopLayer()` 只关最上层；`Tab` 焦点循环限定在最上层弹窗内。

## 10. 设计基线：只复用，不造新体系

**硬约束**：不新增色板、字体、圆角、阴影、组件族。新界面里出现的每一个颜色必须来自 `:root` / `[data-theme="dark"]` 的既有变量；每个可点元素必须是 `button.primary / .secondary / .ghost / .mini / .mini.danger` 之一。

### 10.1 直接复用的既有构件

| 用途 | 复用 | 出处 |
|---|---|---|
| 遮罩 + 居中弹窗 | `.mask` + `.modal.wide`（560px）+ 自动注入 `.mask-x` | `styles.css:735-744`、`app.js:7985` |
| 弹窗底部操作区 | `.modal-actions`（flex, gap 10, margin-top 16） | `styles.css:751` |
| 分组标题 | `.sec-title`（12px / muted / 上虚线感边框） | `styles.css:1410` |
| 分组容器（弹窗内） | `.scope-row`（label.hint 作标题 + 内容，组间虚线分隔） | `styles.css:895` |
| 列表行 | `.kb-doc`（flex + 1px border + 6px radius + 行间距） | `styles.css:900+` |
| 多选勾选胶囊 | `.tool-picks`（wrap, gap 6）+ `.kb-toggle.tool-pick`（含 `.on/.off`） | `styles.css:1911-1914` |
| 类型徽章（中性） | `.tool-kind`（11px / panel-2 / muted / 1px border / 4px radius） | `styles.css:1890` |
| 强调徽章（主色） | `.tool-main`（primary-soft + primary 边） | `styles.css:1893` |
| 状态胶囊 | `.tool-chip`（999px 圆角 / primary-soft） | `styles.css:1924` |
| 工具条上的只读徽章 | `.mr-badge`（ai-soft 紫底 + ai 字，AI 语义色） | `styles.css:1114` |
| 开关行（长文案） | `.agent-switch`（checkbox + 加粗主词，`.b` 用 `--ai`） | `styles.css:859` |
| 校验红字 | `.msg`（`--sev-blocker`，`min-height:18px` 防跳动） | `styles.css:66` |
| 空态文字 | `.empty`（faint，居中，padding 14/10） | `styles.css:67` |
| 危险操作按钮 | `button.ghost.danger` / `button.mini.danger` | `styles.css:26,36` |
| 编辑/返回这类轻动作 | `button.mini` | `styles.css:35` |

### 10.2 新增的 class（只是布局容器，不含新视觉）

> **v2 修订（按 UI 评估）**：① `--sev-minor` 作正文色的对比度只有 **2.95:1**（不达 AA），改为「正文用 `--text`、黄色只给图标与左侧竖条」（与 `.skipped-note` 的 `inset` 竖条同款手法）；② 暗色下 `.preset-row.bad .sum` 的 `--sev-blocker` 只有 **3.78:1**，加暗色覆盖让红只留在边框/前缀/徽章；③ 删掉原先自己加的 `@media (max-width:760px)` —— `styles.css:1464` 在 **≤900px** 已统一 `.modal/.modal.wide { width: calc(100vw - 32px) }`，再加 760 会窄 8px 且与 costMask 不一致，只补 padding；④ `.preset-pick > select` 必须 `margin-top:0`，否则 `.modal select` 的 4px 会让下拉与「管理」按钮不在一根基线上。

```css
/* 组合行：纵向两行（标题行 + 摘要行），沿用 .kb-doc 的边/圆角/间距 */
.preset-row { display:flex; flex-direction:column; gap:4px; padding:8px 10px;
              border:1px solid var(--border); border-radius:8px; margin-bottom:6px; }
.preset-row .hd { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.preset-row .nm { font-weight:600; }
.preset-row .sum { font-size:12px; color:var(--muted); }
.preset-row .acts { margin-left:auto; display:inline-flex; gap:6px; }
/* ID 是"重名时指认用"的次要信息：默认压暗，hover 提亮，仍可双击全选复制 */
.preset-row .pid { font-size:11.5px; color:var(--faint); font-family:Menlo,monospace;
                   user-select:all; opacity:.55; transition:opacity .12s; }
.preset-row:hover .pid { opacity:1; }
/* 失效：整行标红（与 .tool-row.dup / .file-ph.failed 同一套语义） */
.preset-row.bad { border-color:var(--sev-blocker); background:var(--sev-blocker-soft); }
.preset-row.bad .sum { color:var(--sev-blocker); }
/* 暗色下 --sev-blocker 当正文只有 3.78:1 → 正文回到 --text，红只留边框/徽章 */
[data-theme="dark"] .preset-row.bad .sum { color:var(--text); }
/* 但「缺失：」这个前缀必须保住强调（否则暗色下两行同色，看不出哪行是原因） */
.preset-row.bad .sum b { color:var(--sev-blocker); }
/* 从入口「修复」跳进来时高亮那一行（一次性，不常驻） */
.preset-row.sel { border-color:var(--primary); background:var(--primary-soft); }
/* 下拉 + 管理按钮一行（select 的 margin-top 必须清掉，否则两者不齐基线）
   ★ 按钮必须 flex:0 0 auto + nowrap：否则会被 select 挤到只剩一个字宽，
     「管理」竖排成「管/理」，按钮高度反超 select 把整行撑高（复核 M1 已在样张上复现） */
.preset-pick { display:flex; align-items:center; gap:8px; }
.preset-pick > select { flex:1 1 auto; min-width:0; margin-top:0; }
.preset-pick > button { flex:0 0 auto; white-space:nowrap; }
/* 只读摘要：这一组是「当前用什么在评审」 */
.preset-sum { display:flex; align-items:center; gap:6px; flex-wrap:wrap; font-size:12px; }
.preset-sum.bad { color:var(--sev-blocker); }
/* 失效行里"坏掉的东西"才用红：模式徽章降到中性，避免蓝红混杂 */
.preset-sum.bad .tool-main { background:var(--panel-2); color:var(--muted); border-color:var(--border-2); }
/* 非阻断警示（说明侧只取前 3 个 / agent 被截掉）
   正文用 --text 保证 AA；黄色只给 ⚠ 图标与左侧竖条（inset box-shadow，与 .skipped-note 同款） */
.preset-warn { display:flex; align-items:flex-start; gap:6px; font-size:12px; color:var(--text);
               background:var(--sev-minor-soft); border-radius:6px; padding:5px 8px 5px 11px;
               margin-top:4px; box-shadow:inset 3px 0 0 var(--sev-minor); }
.preset-warn .ico { color:var(--sev-minor); flex:0 0 auto; }
/* 警示的第二层「为什么」：折叠明细，默认收起（避免三级信息一次全灌给用户） */
.preset-warn details > summary { cursor:pointer; list-style:none; color:var(--primary); }
.preset-warn details > summary::-webkit-details-marker { display:none; }
.preset-warn details > summary::after { content:' ▾'; }
.preset-warn details[open] > summary::after { content:' ▴'; }
/* 编辑页勾选区的「前 3 / 仅检查」分段：序号徽章 + 分隔线 */
.preset-seq { flex:0 0 auto; font-size:11px; line-height:18px; padding:0 5px; border-radius:999px;
              background:var(--primary); color:var(--on-primary); }
.preset-split { display:flex; align-items:center; gap:8px; margin:6px 0 2px;
                border-top:1px dashed var(--border-2); padding-top:6px; }
/* 窄屏：≤900 已由既有规则统一收宽度（styles.css:1464），这里只补内边距 */
@media (max-width:900px){ #presetMask .modal { padding:16px; } }
/* 工具条只读徽章（紫 = AI 语义；异常态转红）
   ★ 尾部用 ›（"可进入"）而不是 ▾（"可展开选择"）：U11 明确不放全局下拉，
     ▾ 是假下拉信号，点开没得选正好踩用户雷区 */
.preset-badge { display:inline-flex; align-items:center; gap:5px; background:var(--ai-soft); color:var(--ai);
                border:1px solid transparent; border-radius:999px; font-size:12px; padding:2px 10px;
                max-width:240px; overflow:hidden; white-space:nowrap; cursor:pointer; }
.preset-badge::after { content:' ›'; opacity:.6; }
.preset-badge > .nm { overflow:hidden; text-overflow:ellipsis; }
/* 双组合时每个名字各自截断，否则长名会从字中间被硬切 */
.preset-badge > .pname { max-width:76px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
                         background:var(--panel); border-radius:4px; padding:0 5px; }
.preset-badge.bad { background:var(--sev-blocker-soft); color:var(--sev-blocker);
                    border-color:var(--sev-blocker); font-weight:500; }
```

## 11. 信息架构：三处入口，各司其职

| # | 入口 | 位置 | 行为 |
|---|---|---|---|
| E1 | `#presetBadge`（只读徽章） | 工具条第一行，`#reviewMeta` 之后、`#riskBadges` 之前 | 显示**两个当前组合**（说明 / 检查，见下）；正常态点击进管理页列表，**异常态点击直达修复/新建** |
| E2 | `#genPresetSelect` / `#fndPresetSelect`（下拉） | 生成确认窗、检查确认窗**内部**（替代原「生成器 / 评审器」勾选区） | 本次用哪个组合 |
| E3 | `button.mini`「管理评审组合」 | `#settingsMask` 内，**紧跟「其它工具」那句说明文字之后**（不是 `.tools-list` 滚动区之后） | 打开组合管理页 |

**E1 文案必须区分"两个当前组合"（B2 阻塞的解法）**，由 `presetBadgeText()` 生成：

| 场景 | 徽章内容 | 实现 |
|---|---|---|
| 说明/检查用同一个组合 | `组合：严格评审 · 并行 ×3` | 单段文本，`:text` = 组合名 + 模式 |
| 两者不同（U14 允许各自记忆） | `说明：` `严格评审` `｜` `检查：` `最快评审` | 两个名字各用 `.tool-kind` 小胶囊，外层仍是紫 pill（`.preset-badge`）；**必须一眼能分辨**，不能只显示其中一个 |
| 说明侧未选/失效 | `组合失效 · 点此修复` | `.preset-badge.bad`（红描边 + 红底，见 10.2） |
| 两侧都没配置 | `未配置组合 · 点此新建` | `.preset-badge.bad` |

- `.preset-badge` **`max-width:240px`**（原先 320 太宽，挤压 `#reviewMeta`），超长省略；`title` 给全量（含两个组合的模式与工具数）。双组合时每个名字用 `.pname`（`max-width:76px`）各自省略 —— **不能让长名从字中间被硬切**，也不能让其中一个名字挤掉另一个。
- **尾部符号是 `›` 不是 `▾`**（评估建议 2）：`▾` 是"可展开选择"的信号，而 U11 已明确工具条不放全局下拉 —— 点了没得选会正好踩在用户的预期上。`›` 表示"进入"。
- 文案前缀 `组合：` 是刻意的（评估建议 19）：单说「严格评审 · 并行×3」会被读成"这次评审的策略"，加上「组合：」才明确指出它是一个**命名实体**。

**异常态徽章是唯一"按钮外可见的原因"（B4 阻塞的解法）**：`#genPresetHint` 在弹窗里，而置灰的按钮在工具条上 —— 触屏/不 hover 的用户拿不到原因。所以：
- 失效 → 徽章 `组合失效 · 点此修复`，点击 `openPresetManager({ focusId, view:'edit' })` **直接进编辑视图**（不是列表；少一次点击）；
- 未配置 → 徽章 `未配置组合 · 点此新建`，点击 `openPresetManager({ create:true })`；
- `#genPresetHint` / `#fndPresetHint` **保留**作为弹窗内的详述（谁失效了、怎么修），但不再是唯一出口。

**不做「在工具条上放一个全局组合下拉」**（U11 已确认方案 A）：组合同时决定「说明的生成器」与「检查的评审器」，而这两个是不同的用户动作（可能一次只想换检查侧）。工具条放全局单选会造成**隐藏耦合**——改了它两个动作一起变，且与 PRD「生成入口只选组合」的双入口模型冲突。E1 只做**展示 + 进管理页**，不做切换。已评估并**不采纳**备选方案 B（全局单选 + 窗内改 + 差异提示）：把"改一个地方两个动作一起变"的隐藏耦合放进主界面，风险大于便利。

**E3 的位置与形态（评估建议 7/8）**：
- `index.html:533` 那句「…生成说明与运行检查时可以逐个勾选本次用哪些。」在组合化之后**会变成假话**，必须改写为：
  「要指定"谁来评审"，请到「评审组合」里把它们打包成一个组合 —— 之后生成说明与运行检查都只选组合。」
- 紧接着放 `button.mini`「管理评审组合」（**不用裸 `<a>`**：项目没有全局 `a` 样式，会掉成浏览器默认蓝链；与 `#genKbLink` 同款范式）。
- 位置放在**这句说明之后**，而不是 `.tools-list` 滚动区之后 —— 说明与动作要相邻，否则用户滚完清单才看到入口，会以为"这里只能配模型、不能配组合"。

## 12. 组合管理页 `#presetMask`

### 12.1 视图结构：一个弹窗、两个视图，不做第三层

```html
<div id="presetMask" class="mask hidden">
  <div class="modal wide">
    <h3 id="presetTitle">评审组合</h3>
    <!-- 视图 A：列表 -->
    <div id="presetListView">
      <p class="hint">组合 = 「谁来评审」。生成说明与运行检查都只选组合，不再逐个勾模型 / agent。</p>
      <div class="modal-actions" style="margin-top:0">
        <button id="btnPresetNew" class="primary">新建组合</button>
        <span class="spacer"></span>
        <button id="btnPresetClose" class="ghost">关闭</button>
      </div>
      <div id="presetList"></div>
    </div>
    <!-- 视图 B：编辑 -->
    <div id="presetEditView" class="hidden"> …见 12.4… </div>
  </div>
</div>
```
**为什么不做「列表弹窗 → 再叠一个编辑弹窗」**：`modalStack` 支持三层，但 560px 宽下三层会把内容压到 400px 以内；且 Esc/焦点归还的语义会变成"退一层再退一层"，用户容易迷路。同弹窗内切视图 + `#presetTitle` 改文案（「评审组合」→「新建组合」/「编辑组合」）+ `← 返回列表`（`.mini`），Esc 仍然只有一层含义（关整个管理页）。

**为什么顶部同时有吸顶 ✕ 和底部「关闭」**：两者职责不同 —— ✕ 由 `openModal()` 自动注入且随滚动吸顶（长列表滚到底也能关），底部「关闭」在拇指区、且是列表视图唯一与「新建组合」配平的对称动作。这不是重复，是项目里 `#settingsMask` 已有的同款处理。

### 12.2 列表视图线框（560px，内容宽约 512px）

```
┌─ 评审组合 ────────────────────────────────────────── ✕ ┐
│ 组合 = 「谁来评审」。生成说明与运行检查都只选组合，            │  .hint
│ 不再逐个勾模型 / agent。                                  │
│ [ 新建组合 ]                                  [ 关闭 ]   │  .modal-actions
│                                                          │
│ 团队组合（2）                                             │  .sec-title
│ ┌──────────────────────────────────────────────────────┐ │
│ │ 严格评审   [团队]                    [编辑] [删除]     │ │  .preset-row .hd
│ │ 2 模型 · 1 agent · 并行 ×3 · 仲裁                       │ │  .sum（必须带 N）
│ │ ps_1a2b3c4d                                          │ │  .pid（默认 .55 透明度）
│ └──────────────────────────────────────────────────────┘ │
│ ┌──────────────────────────────────────────────────────┐ │  .preset-row.bad
│ │ 最快评审  [团队] [引用失效 1]         [编辑] [删除]     │ │
│ │ 1 模型 · 单模型                                        │ │
│ │ 缺失：deepseek-v3（模型 · 已删除）                       │ │  .sum（亮色红／暗色 --text）
│ └──────────────────────────────────────────────────────┘ │
│                                                          │
│ 我的组合（1）                                             │  .sec-title
│ ┌──────────────────────────────────────────────────────┐ │
│ │ 只读快查  [个人]                     [编辑] [删除]      │ │
│ │ 1 agent · 本地 agent                                   │ │
│ │ ps_77aa00bb                                          │ │
│ └──────────────────────────────────────────────────────┘ │
└──────────────────────────────────────────────────────────┘
```

**列规格（视觉上两行三列位，不用 table —— 项目里没有 table 组件族）**

| 位 | 元素 | 内容 | 规格 |
|---|---|---|---|
| 1 | `.nm` | 组合名 | 600 字重，超长 `text-overflow:ellipsis`，`title` 给全名 |
| 1 | scope 徽章 | `团队` / `个人` | 团队用 `.tool-main`（主色，公共资产）；个人用 `.tool-kind`（中性） |
| 1 | 失效徽章 | `引用失效 N` | `.tool-kind.bad`（红系），**仅 `issues.length>0` 时出现** |
| 1 | `.acts` | `编辑`（`.mini`）、`删除`（`.mini.danger`） | 右对齐（`margin-left:auto`）；`canEdit=false` 时**不渲染**，改为 `.tool-kind` 「只读」+ `title`「团队组合仅管理员可修改」 |
| 2 | `.sum` | `2 模型 · 1 agent · 并行 ×3 · 仲裁` | 12px muted；**三种模式统一为 `单模型` / `并行 ×N` / `本地 agent ×N`**（评估建议 12：列表行也必须带 N，否则"并行"到底是几个只有打开才知道）；无 agent 时省略 `· N agent`；无仲裁时省略 `· 仲裁` |
| 2 | 缺失明细 | `缺失：deepseek-v3（模型 · 已删除）` | 只在失效时出现在第三行；亮色红字，暗色整行回 `--text` 但**「缺失：」这个前缀用 `<b>` 单独保留 `--sev-blocker`**（评估建议 9：否则暗色下两行同色，看不出哪行是原因） |
| 3 | `.pid` | `ps_1a2b3c4d` | 11.5px 等宽，`user-select:all`；**默认 `opacity:.55`，hover 提亮到 1**（评估建议 5：ID 是次要信息，常亮会与组合名抢注意力，但重名时又必须能被指认） |

**排序与分组**：团队组合在上、我的组合在下，组内按 `updatedAt` 倒序；分组标题用 `.sec-title` 且带数量（`团队组合（2）`）。无"全部/我的"筛选器（N 很小，加筛选器是负担）。

**团队组合为 0 时**（评估建议 23）：不渲染空的 `团队组合（0）` 标题，改为一行 `.hint` 占位：
`还没有团队组合。团队组合对所有人可用，仅管理员可修改。` —— 让非管理员知道"这个分类存在、只是还没有"，而不是以为产品只有个人组合。

**删除的二次文案必须按 `scope` 分支（复核 M3，v2 样张里用错了行）**：

| 行 scope | 二次态文案 |
|---|---|
| `personal` | `确认删除?`（只影响自己，不必解释影响面） |
| `team` | `确认删除? 团队组合，全员受影响` |

> 反例（v2 样张的错误）：某行标的是 `[个人]`，二次态却写「团队组合，全员受影响」—— 徽章与文案自相矛盾，工程师照抄就会做出同样的错。样张 v3 已修（个人行写「确认删除?」，团队行保留影响面说明）。

### 12.3 空态（列表）与「自动种默认组合」（U5 已改口径）

**口径变更**：不再"空态置灰让用户自己建"。`loadPresets()` 返回空且**工具池非空**时，前端**自动创建**一个默认组合：

| 字段 | 值 |
|---|---|
| `name` | `默认组合` |
| `models` | `['main-model']`（主模型） |
| `agents` | `['main-agent']`（**仅当 `settings.agentEnabled` 为真**） |
| `viaAgent` | 跟随当前全局 `settings.viaAgent` 语义（即"用本地 agent 深读"的现有默认），无则 `false` |
| `scope` | `personal`（不替别人做决定） |

- **为什么 personal**：自动创建是"替用户省一步"，不是"替团队定标准"；personal 只影响自己，误建成本为零。
- **幂等保护（复核 M2 修正 —— 光靠 `state.seeded` 会造出"删了又回来"）**：
  - **必须加持久标记** `localStorage['argus_preset_seeded'] = '1'`（跨会话）；或服务端 user 级 `seededAt`（多设备场景更彻底）。
  - 规则：**只在从未标记时种一次**；种成功后立即写标记；**用户删除/改名后绝不清标记、也不再种第二次**。
  - 反例（必须避免）：用户主动删掉「默认组合」→ 下次打开发现没有同名项 → 再种一个 → 用户看到"我删了它又回来了"；改名后同理，管理页会冒出两个「默认」。
  - 其它幂等细节：`state.seeded` 仍保留（防同会话重复触发）；`POST /api/presets/save` 返回重名 400 视为"已存在"，写标记并静默跳过；网络失败**不写标记、不重试、不打扰**，落空态兜底（下次打开还有机会种）。
- **必须等工具池就绪再种（复核 M2 另一半）**：种子依赖主模型 id（`main-model` 是否存在、`agentEnabled` 是否为真），因此必须 `await loadSettings()` / `settingsCache` 填充完成后再发；否则可能种出一个**只有名字没有工具**的空组合（保存会被 `PRESET_NO_TOOL` 拒掉，或更糟——存下一个不可用的组合）。
- **工具池为空时不是"种"，是"去配"（B1 最后一环，评估建议 7）**：若 `toolCatalog()` 里没有任何 `usable` 工具，种子分支直接跳过，空态文案换成配置指引，动作换成打开设置：
  ```
  还没有可用的模型 —— 评审组合要引用模型/agent，先去「设置 → 其它工具」加一个。
  [ 打开设置 ]   ← button.mini；modalStack 支持叠加第二层，不需要先关掉本弹窗
  ```
  这是唯一"用户自己解决不了"的死路，必须给直达动作，不能只让他猜。
- 创建成功后，管理页该行上方给一行 `.hint`（中性灰，不是警示）：
  `已按你当前的模型配置自动建好（主模型 + 主 Agent），可改名或另建。`
  —— 必须让用户知道"这个东西不是我建的"，否则会疑惑"谁给我加了个组合"。
- **种子也失败时的空态**（兜底，极少见）：仍是 `.empty` + **中央一颗 primary**「按当前配置创建组合」；此时**隐藏顶部 `#btnPresetNew`**（评估建议 13）——一屏只能有一个 primary，两颗"新建"会让人犹豫点哪个。

```
┌─ 评审组合 ────────────────────────────────────────── ✕ ┐
│ 组合 = 「谁来评审」。…                                    │
│                                            [ 关闭 ]      │  ← 顶部不再有「新建组合」
│                                                          │
│             还没有评审组合                                │  .empty
│   评审组合决定「谁来评审」。建一个之后才能生成说明 / 检查。    │  .hint
│           [ 按当前配置创建组合 ]                          │  button.primary（唯一）
└──────────────────────────────────────────────────────────┘
```
- 文案里必须出现「才能生成说明 / 检查」——让用户明白**这不是可选项而是前置条件**。
- 工具池为空时的空态（评估建议 7）：
```
│   还没有可用的模型 —— 评审组合要引用模型/agent，先去「设置 → 其它工具」加一个。 │
│                        [ 打开设置 ]  button.mini（不是 primary，本视图仍无 primary）│
```

### 12.4 编辑视图线框 + 字段规格

> **v2 修订（B3 阻塞的解法）**：勾选区**不复用 `renderToolPicks()` 的 catalog 顺序**。
> 现状问题：`renderToolPicks()`（`app.js:6192`）按 `toolCatalog()` 的顺序渲染，`ids` 的**勾选顺序完全不体现** → 用户看不出谁是"前 3"，也无法调整顺序（取消再勾会被推到队尾，副作用不可预期）。
> 改法：组合编辑页的勾选区改为**两段渲染** —— 已选段按 `ids` 顺序（与 `presetToolIds` 截断顺序同源），未选段按 catalog 顺序。**把"可解释的顺序"变成"可见的顺序"**，也让 U4 的"前 3"提示出现在正确的时间点（编辑时，而不是点生成时）。

```
┌─ 新建组合 ────────────────────────────────────────── ✕ ┐
│ [← 返回列表]                                            │  button.mini
│                                                         │
│ 名称                                                     │  .modal label
│ [ 例：严格评审（双模型 + 仲裁）                      ]    │  #presetName
│ 已存在同名组合「严格评审」（团队），请换一个名字             │  #presetNameMsg .msg
│                                                         │
│ 可见范围                                                 │  .modal label
│ [ 团队（全员可用，仅管理员可修改）               ▾ ]      │  #presetScope
│ [团队 · 保存后全员生效]                                   │  .tool-main（选团队时出现，见下）
│                                                         │
│ ── 评审模型 ────────────────  已选 4 / 6                 │  .sec-title（右侧＝组内数）
│ ①[✓主模型 deepseek-chat  主模型] ②[✓deepseek-v3  模型]    │  已选段：按 ids 顺序 + 序号徽章
│ ─────────── ↑ 以上会用于 AI 说明（上限 3）；以下仅用于 AI 检查 │  .preset-split 分隔线 + hint
│ ③[✓glm-4.6  模型] ④[✓qwen-max  模型][仅检查]              │  第 4 颗起带「仅检查」小标
│ ── 未选 ──────────────────────────────                   │
│ [  claude-深读  模型(不可用) 灰] [  gpt-4o  模型]         │  未选段：catalog 顺序
│ 一个组合最多 6 个工具（现在 5 个）：前 3 个用于 AI 说明，     │  .hint ← 只有这一条常驻说明
│ 其余仅用于 AI 检查。                                      │   （评估建议 11：两行并成一行）
│                                                         │
│ ── 本地 Agent ──────────────  已选 1 / 6                 │  .sec-title（右侧＝组内数）
│ ⑤[✓CoStrict(deepseek)  agent] [  主 Agent  agent]        │  与模型混排时序号连续（见下）
│                                                         │
│ ── 说明侧行为（不影响 AI 检查）──────────────             │  .sec-title（原「评审方式」拆分）
│ [✓] 用本地 agent 深读（可同时出流程图）                    │  .agent-switch
│                                                         │
│ ── 检查侧行为（仅并行多模型时生效）──────────             │  .sec-title
│ [ ] LLM 仲裁去重（多模型的近似重复由主模型终审合并）        │  .agent-switch（仅 ≥2 模型时出现）
│     勾选 2 个及以上模型后可启用仲裁                        │  .hint（<2 模型时替代上一行）
│                                                         │
│ #presetFormMsg（dirty 时的行内提示位）                    │  .hint / .msg
├─────────────────────────────────────────────────────────┤  sticky bottom
│ [ 保存 ]  [ 取消 ]                        [ 删除组合 ]    │  .modal-actions
└─────────────────────────────────────────────────────────┘
```

**两段渲染的 6 条硬规则（照做，别"优化"）**：

1. **已选段顺序 = `preset.models` 后接 `preset.agents` 的顺序**，与 `presetToolIds(preset,'explain')` 的 `slice(0,3)` 完全同源 —— 界面显示的前 3 名，必须就是实际跑的那 3 个。
2. **序号徽章 `.preset-seq`**：`①②③…`（用 `①②③④⑤⑥` 字符，不引入图标）。**只给已选段**；跨模型/agent 连续编号（模型 3 个 + agent 1 个 → ①②③ 在模型、④ 在 agent），因为"前 3"是按合并后的顺序算的。
3. **第 4 颗起加 `.tool-kind`「仅检查」**；第 1~3 颗不加任何标（避免满屏徽章）。
4. **分隔线插在第 3 与第 4 颗之间**（`.preset-split`，上虚线 + 右侧 `.hint`「↑ 以上会用于 AI 说明（上限 3）；以下仅用于 AI 检查」），**不插**在模型/agent 分组之间 —— 分组边界与"前 3"边界是两条不同的线，不要混。
5. **取消勾选 → 从已选段移除；重新勾选 → 追加到已选段末尾**（即"推到队尾"）。这个副作用是**真实的**（后端就按这个顺序截断），所以必须让它可见、可预期：每次变更后把那条常驻说明的「现在 N 个」刷新一次即可，**不要额外加第二行 transient hint**（评估建议 11：编辑页已经有 5 个 `.sec-title` + 进度 + 一行说明，再多一行会明显抬高扫读成本）。
6. **顺序不可拖拽**（本期不做 DnD）：要调整顺序 = 取消再勾。这是已知限制，写进用户文档。

| 字段 | 控件 | 规则 | 校验失败落点 |
|---|---|---|---|
| 名称 | `input#presetName`，`placeholder="例：严格评审（双模型 + 仲裁）"` | trim 后 1~40 字；**失焦即校验**（不只等保存） | `#presetNameMsg`（`.msg` 红）+ 输入框 `.bad` 边框 + `focus()` 回该框 |
| 可见范围 | `select#presetScope`：`个人（仅自己可见）` / `团队（全员可用，仅管理员可修改）` | 默认 `个人`；非 admin 时「团队」选项 `disabled` + `title`「需要管理员权限」。选中「团队」时在其下方出现 `.tool-main` 徽章 **`团队 · 保存后全员生效`**（评估建议 9） | 无需校验（禁用即拦住） |
| 评审模型 + Agent | 两段式勾选区（见上 6 条），数据源 = 既有 `toolCatalog()` | 合计 1~6；`usable=false` 的项 `.off` + 禁用 + `title` 给原因。**分组标题右侧写「组内数 / 总上限」**：模型组 `已选 4 / 6`、agent 组 `已选 1 / 6`（分母恒为**总上限 6**，不是各组上限）—— 评估建议 4：口径必须定死，别一组写 4/6 另一组写 1/2 | `#presetToolsMsg`（放在勾选区之下、说明侧行为之上） |
| 深读开关 | `#chkViaAgent`（`.agent-switch`） | 归入「说明侧行为（不影响 AI 检查）」；勾了 agent 未开时给 `.hint` 提示「含本地 agent 但未开启深读：生成说明时流程图不可用」（**提示不阻断**） | — |
| 仲裁 | `#chkArbitrator`（`.agent-switch`） | 归入「检查侧行为（仅并行多模型时生效）」；**仅当已勾选模型数 ≥2 时渲染**；掉到 <2 时自动 `checked=false` 并隐藏，改为 `.hint`「勾选 2 个及以上模型后可启用仲裁」（评估建议 21：把"说明侧"与"检查侧"拆成两个小标题，用户才知道这个开关影响哪一半） | 服务端同样归一并返回 `normalized.arbitrator`；前端若收到改写，在 `#presetFormMsg` 提示 `已自动关闭仲裁（模型不足 2 个）` |
| 上限说明（**只此一条**） | 一行常驻 `.hint`，紧跟勾选区 | `一个组合最多 6 个工具（现在 5 个）：前 3 个用于 AI 说明（上限），其余仅用于 AI 检查。` —— 把"6 个上限""前 3 个""当前数量"三件事压进一行（评估建议 11）。**不要再有第二条同义 hint** | — |

**勾选上限的即时反馈**：达到 6 个时，未选段全部 `.off`（`styles.css:1912` 已有半透明 + `not-allowed`），`.sec-title` 右侧变 `已选 6 / 6（已达上限）`（primary 色）。

**底部操作区 sticky（评估建议 22）**：`.modal-actions` 在编辑视图加 `position:sticky; bottom:0; background:var(--panel); padding-top:10px; box-shadow:0 -1px 0 var(--border)` —— 编辑视图比列表长，保存按钮不能滚出视野。

**未保存保护（评估建议 11）**：编辑视图存在**有效修改**时（`dirty` = 任一字段与打开时快照不同；**空表单不算 dirty**），`Esc` / `.mask-x` / 点遮罩空白**都不关闭**，改为在 `#presetFormMsg` 显示行内提示：
`有未保存的修改：点「保存」，或「← 返回列表」放弃。`
只有 `保存` 成功、或点 `← 返回列表`（并在二次确认里选「放弃」）才允许离开。**不弹第三个确认框**（弹窗层级已满，且这是低级确认）。

### 12.5 校验提示位置规范（统一，别各写各的）

| 层级 | 位置 | 样式 |
|---|---|---|
| 字段级 | 该字段控件**正下方** | `.msg`（红）；成功/中性说明用 `.hint` |
| 分组级 | 该分组内容**正下方** | `.msg`，例：`至少选一个模型或本地 agent` |
| 全局级（保存失败但无字段归属，如网络/500） | `.modal-actions` **上方** | `.msg`，带 `重试` `.mini` |
| 成功 | `toast()`（项目既有），不改弹窗状态；保存成功后**回到列表视图并高亮新建/编辑的那一行**（`.preset-row.sel`，2 秒后移除） | — |

后端 `field` → 前端控件的映射（必须严格按此实现，避免"红字出现在错的地方"）：
`name → #presetName`、`scope → #presetScope`、`models/agents → 对应分组 + #presetToolsMsg`、`arbitrator → #chkArbitrator`、无 field → 全局级。

## 13. 生成入口改造（`#costMask`）

### 13.1 替换前后对照

```html
<!-- 删除：v2.15.42 的生成器勾选区 -->
<div class="scope-row" id="genToolGroup"> … #genToolSumText / #btnGenToolEdit / #genToolPicks / #genToolHint … </div>

<!-- 新增 -->
<div class="scope-row" id="genPresetGroup">
  <label class="hint" for="genPresetSelect">评审组合</label>
  <div class="preset-pick">
    <select id="genPresetSelect"></select>
    <button id="btnGenPresetManage" class="mini" type="button" title="新建 / 编辑评审组合">管理</button>
  </div>
  <div id="genPresetSummary" class="preset-sum"></div>
  <div id="genPresetWarn" class="preset-warn hidden"></div>   <!-- >3 个工具时的黄字警示（非阻断） -->
  <div id="genPresetHint" class="hint"></div>
</div>
```

### 13.2 下拉框规格

- **位置**：位于「生成范围」之后、「附加产物」之前 —— 与它替代的「生成器」同位置，用户肌肉记忆不变。
- **宽度（已按实测修正）**：`#costMask` / `#fndGoMask` 用的是**默认 `.modal` = 460px**（不是 560），内容宽 412px；`.preset-pick` 减去「管理」按钮（约 44px）与 8px 间隙后，**select 实际约 360px**。因此 option 文案必须按 360px 设计，**明细信息交给摘要徽章**，不要在 option 里塞括号。
  **不要**给 `#costMask` / `#fndGoMask` 加 `.wide`（评估建议 6）：这两个弹窗的其它区块（成本、范围、过滤）都是按 460px 排的，加宽会打乱既有版式。
- **选项文案格式**（`<option>` 文本；`title` 放全量摘要供悬停查看）：

| 组合形态 | option 文本（`[scope] 名称 · 形态`） |
|---|---|
| 单模型 | `[团队] 严格评审 · 单模型` |
| 多模型无 agent | `[个人] 快速自查 · 并行 ×2` |
| 模型 + agent | `[团队] 严格评审 · 并行 ×3` |
| 纯 agent | `[个人] 深读快查 · 本地 agent ×1` |
| 引用失效 | `[团队] 最快评审 · 引用失效 1` |
| 工具数 > 3 | `[团队] 全量严审 · 并行 ×5`（**不在 option 里塞警示**，留给摘要区黄字，见 13.3） |

  三条理由（评估建议 5/6）：
  1. **`[scope]` 前置**：同名组合（团队一个、个人一个）光看名字分不清，scope 是**最需要先知道的那一位**；
  2. **去掉括号明细**（`（模型 ×2、agent ×1）`）：360px 下会被省略成 `…、agent ×1）`，反而丢信息；明细在摘要徽章里完整可见；
  3. **去掉「（点管理修复）」**：option 里不能点，写了也没用；失效的处置出口是 13.3 的行内「修复组合」按钮与工具条徽章。
- **排序**：团队组合在前、我的组合在后，组内 `updatedAt` 倒序，与列表页一致。
- **分组用原生 `<optgroup>`**（评估建议 3）：`<optgroup label="团队组合">…</optgroup><optgroup label="我的组合">…</optgroup>`。**禁止自己画一个自定义下拉**（div 列表 + 绝对定位）—— 那会同时违反 §10「不引入新组件族」、破坏键盘操作、还要自己处理 iOS 的原生 picker 行为。
- **不要把"失效"的唯一信号放在 option 的红字上**：`<option>` 的颜色在 Safari（含 iOS）上**不可靠**，会被系统样式覆盖。`· 引用失效 1` 这句文案本身必须可辨识（这也是它保留在 option 文本里的唯一理由）。
- **默认选中**：`localStorage['argus_preset_explain']` 命中且组合仍存在 → 选它；否则选第一条**无 issues** 的组合；若全部失效 → 选第一条并进入失效态（按钮置灰）。
- **没有组合时**：下拉整体禁用（`disabled`），只显示一项 `还没有评审组合`；**右侧「管理」按钮隐藏**（见下条），不要把它改成「新建」。
  **但空态时右侧按钮要隐藏而不是变成「新建」**（评估建议 5）：下拉本身已 disabled 说明"没有"，同区域再放一个"新建"就与该窗内的「新建组合」重复了两次。空态只保留弹窗内那颗带完整文案的动作（`#genPresetHint` 里的 `.mini`）；按钮只在**有组合但未选**时才出现。

### 13.3 只读摘要区（回答「当前到底谁在评审」）

`#genPresetSummary` 一行 flex wrap，用既有徽章拼出"人话"：

```
本次使用： [主模型 deepseek-chat] [deepseek-v3] [agent:CoStrict] [并行 ×3] [仲裁]
            ↑ .tool-kind            ↑ .tool-kind    ↑ .tool-kind   ↑ .tool-main  ↑ .tool-chip
```
- 前缀用 **「本次使用：」**（评估建议 6）：原稿「评审器：」是**废弃旧词**（旧入口叫"评审器多选"），与新的"评审组合"直接打架 —— 同一个弹窗里既有"评审组合"又有"评审器"，用户会以为这是两个东西。
- 模型徽章：`.tool-kind`（中性），主模型前缀 `主模型`。
- agent 徽章：`.tool-kind`，文本 `agent:CoStrict(deepseek)`（前缀 `agent:` 让"本地 CLI"与"API 模型"一眼可分，沿用 `api.js` 里 `agent:` 前缀的既有习惯）。
- 模式徽章：`.tool-main`（主色），文案 `单模型` / `并行 ×3` / `本地 agent ×1`。
- 仲裁徽章：`.tool-chip`，仅在 `arbitrator===true` 时出现。
- 失效时：整行加 `.preset-sum.bad`（红字），缺失项徽章换成红系，并在行尾追加 `缺失 2 项`。

**超 3 个工具时的黄字警示 —— 拆两层（评估建议 15，v2 修订）**：一级信息只给一句短话 + 一个「为什么」，明细默认收起。避免一上来把 5 个名字全灌给用户。

```
┌──────────────────────────────────────────────────────────────┐
│ ⚠  说明只用前 3 个工具（并行上限）；检查不受影响   [为什么 ▾]   │  ← 默认折叠
└──────────────────────────────────────────────────────────────┘
    展开「为什么」后：
┌──────────────────────────────────────────────────────────────┐
│ ⚠  说明只用前 3 个工具（并行上限）；检查不受影响   [为什么 ▴]   │
│    用于说明：主模型、deepseek-v3、glm-4.6                      │
│    未使用：qwen-max、CoStrict(deepseek)                        │
│    本地 agent 不在前 3 个 → 本次不会用 agent 深读，流程图不可用   │
└──────────────────────────────────────────────────────────────┘
```

- 结构：`.preset-warn` 容器 + `<details><summary>为什么</summary>…</details>`（`styles.css` 里 `.tool-env` 已有同款折叠范式，不新造）。
- **摘要照样展示全部 N 个徽章**（不能只显示前 3 个，否则用户以为组合里就 3 个）。
- 配色：正文 `--text`（保证 AA 对比度）；黄色只给 `⚠` 图标与左侧 `inset` 竖条（见 10.2）；**不用红色、不弹窗、不禁用按钮**。
- 若被截掉的是 agent，第三行是**必须**的（否则用户以为开了深读、实际没开）。

**价值**：用户选完组合不必再展开任何东西就知道"这次是谁在评审"，也是"取消零散勾选"后避免"黑盒感"的唯一补偿手段 —— 评审时请重点看这一点是否够。

### 13.4 与主按钮的相对位置

**不变**：工具栏 `#btnGenerate`（`.primary`）仍是唯一主入口；确认窗内 `#btnCostGo`（`.primary`）仍是唯一提交按钮。组合下拉只是确认窗里的一个 `.scope-row`，**不新增主按钮**。
体量关系：确认窗现在少了一整排勾选胶囊（原来 `#genToolPicks` 展开后会撑高弹窗），改成下拉后确认窗更短，`确认生成` 在 86vh 内更容易看到。

### 13.5 联动规则

| 联动点 | 规则 |
|---|---|
| 流程图 `#chkFlowchart` | 所选组合 `viaAgent=false` **或 agent 被前 3 截掉** → `disabled` + `#fcNote` 文案「本次说明不会用本地 agent 深读，无法生成流程图」；`viaAgent=true` 且 agent 在前 3 内 → 恢复原逻辑（`hasAgentPick()` 改为"组合含 agent 且未被截掉"） |
| `#chkGenRemember` | 文案改为「记住这次选的组合」；勾上则写 `localStorage['argus_preset_explain']`。原有 `.tool-remember` / `.tool-chip` 样式原样复用，`#genDefaultChip` 文本改为「上次用的组合」 |
| 估算 | 下拉 `change` 时**必须**重新 `/api/estimate`（带 `preset`，不带 `tools`）—— 否则确认窗的价与实跑不一致（这是 v2.17 已经踩过一次的坑）。响应里的 `warnings[]` 若已由前端本地算出，就不要再重复显示两份（以本地为准，服务端只兜底） |
| 打开时 | 若 `state.presets` 未加载，先 `await loadPresets()` 再渲染（避免空下拉闪一下） |
| **选中组合消失后的回落（评估建议 10）** | 保存/删除后重新计算选中项：① 原选中的 id 仍存在 → 不动；② 不存在 → 读 `localStorage` 记住的那个 → 仍不存在 → 取第一条 `issues=[]` 的组合；③ 一个都没有 → 空态（不自动再种一次，避免"删了又回来"）。**发生切换时给中性 `.hint`**（灰字，不用红）：`原组合已删除，已切到「快速自查」。` |

## 14. 检查入口改造（`#fndGoMask`）与工具栏段控处置

### 14.1 检查确认窗

```html
<!-- 删除：#fndToolGroup 整块（#fndToolPicks、全选/仅模型/仅 Agent/恢复默认、#fndToolHint、#chkFndRemember 中的工具语义） -->
<!-- 新增：与生成侧同构 -->
<div class="scope-row" id="fndPresetGroup">
  <label class="hint" for="fndPresetSelect">评审组合</label>
  <div class="preset-pick">
    <select id="fndPresetSelect"></select>
    <button id="btnFndPresetManage" class="mini" type="button">管理</button>
  </div>
  <div id="fndPresetSummary" class="preset-sum"></div>
  <div id="fndPresetHint" class="hint"></div>
</div>
```
**两侧同构是刻意的**：生成与检查的组合选择器文字、位置、option 文案、徽章完全一样，用户只需学一次。差别只有两处：
1. 检查侧摘要可能多一个 `仲裁` 徽章，说明侧永远没有；
2. **检查侧没有黄字警示**（工具数上限 6，保存时已校验；说明侧的 3 个上限不影响检查）。

`#fndGoMask` 同样是 **460px 默认弹窗**（不加 `.wide`），select 可用宽约 360px，option 文案与 13.2 同格式 `[团队] 严格评审 · 并行 ×3`。

### 14.2 工具栏 `#findingsModeSeg` 必须移除（重要）

现状：段控 `单模型 / 并行 ×N / 本地 agent ×N` 是**可点的策略切换**。组合化之后，策略由组合推导 —— 如果保留它，就会出现「工具栏说并行、组合说单模型」两个真相，用户点它还会得到一个「点了没生效」的假反馈。

处置：
- 删除 `#findingsModeSeg` 及 `fmSingle/fmParallel/fmAgent` 三个按钮与三处 click 监听；删除 `state.findingsMode` 与 `localStorage['crv_fmode']` 的读取。
- 模式改由 **E1 `#presetBadge`** 承载（文本含模式词），并同步改写 `barSummaryText()`：
  ```
  严格评审 · 并行 ×3 · 行内      // 收起态/摘要行
  ```
  这样「折叠工具条后仍能一眼看出用什么在评审」这个既有诉求继续被满足。
- **连带影响（必须同步改，否则 CI 红）**：`app/test/ui_findings_fail.js:275` 点了 `#fmParallel`；`tests/ui/u7-gaps.js` 的 `FND-13` 断言 `#findingsModeSeg` 同时含「单模型」与「并行」、并要求 `#fndToolPicks/#btnFndPickAll/.../#chkFndRemember` 存在 —— 这些断言随控件一起改（见 §20）。

### 14.3 残留代码清理（避免"假控件"）

`app.js` 里以下函数/状态在入口收敛后成为死代码，T04 一并删除：`presetToolIds(mode)`（前端那个"三档快捷预设"映射，**注意它与后端 `core/presets.js` 的 `presetToolIds(preset,kind)` 同名但语义完全不同，别混**）、`pickKindCounts()`、`modeFromToolIds()`、`refreshPickStates()/redrawToolPicks()/handleToolPickChange()`、`syncFndToolHint()/syncGenToolSummary()`、`loadProjectDefaults()/saveProjectDefaults()/filterToolIds()`（如无其它调用点）。
> `/api/project-defaults` **后端接口保留**（老客户端/脚本），只是前端不再调用。

## 15. 六种状态规范

| 状态 | 触发条件 | 列表页 | 下拉（入口） | 工具条徽章 E1 | 主按钮 | 文案基调 |
|---|---|---|---|---|---|---|
| **正常** | `presets.length>0` 且所选组合 `issues=[]` 且工具数 ≤3 | 正常行 | `[团队] 严格评审 · 并行 ×3` | `组合：严格评审 · 并行 ×3` | 可用 | 说明型 |
| **超限（非阻断）** | 所选组合工具数 > 3（说明侧只取前 3） | 正常行（摘要写全部 N 个） | 正常选项（不在 option 里塞警示） | 同上（不额外警示） | **可用**（不拦） | `#genPresetWarn` 两级：短句 + 折叠「为什么」 |
| **空** | `presets.length===0`（**仅当自动种默认组合也失败时**） | `.empty` + 居中唯一 primary；**顶部新建按钮隐藏** | 禁用 + `还没有评审组合`，**右侧按钮隐藏** | `.preset-badge.bad` `未配置组合 · 点此新建` | `btnGenerate`/`btnFindings` **置灰** | 引导：按当前配置创建 |
| **工具池为空** | `toolCatalog()` 无可用工具（种子跳过） | `.empty` + **无 primary**，改 `button.mini`「打开设置」 | 禁用 + `还没有评审组合` | `.preset-badge.bad` `未配置组合 · 点此新建` | 置灰 | 去配置：「还没配可用模型 —— 先去设置 → 其它工具加一个」 |
| **失效** | 所选组合 `issues.length>0` | `.preset-row.bad` + 缺失明细 | `[团队] 最快评审 · 引用失效 1` | `.preset-badge.bad` `组合失效 · 点此修复`（点击**直达编辑视图**） | 置灰 | 修复指引：明确指出缺哪个、去哪修 |
| **无权限** | `canEdit=false`（团队组合 + 非 admin） | 不渲染 `编辑/删除`，显示「只读」徽章 | 下拉里**照常可选可用**（只读≠不能用） | 正常显示 | 不受影响 | 中性说明 |

**三档视觉必须能一眼分开**（这是本次唯一"三级同屏"的地方，评审重点）：

| 级别 | 取色 | 形态 | 是否阻断 |
|---|---|---|---|
| 提示（超限） | 底 `--sev-minor-soft`；**正文 `--text`**；黄只给 `⚠` + 左竖条 | 一行 `.preset-warn` + 折叠「为什么」 | ❌ 不阻断 |
| 错误（引用失效） | 红 `--sev-blocker` / `--sev-blocker-soft` | 行标红 + `.preset-sum.bad` + `.preset-badge.bad` + 按钮置灰 | ✅ 阻断（点生成也 400） |
| 空态（无组合） | 灰 `--faint` / `--muted` | `.empty` 居中说明 + 唯一 primary | ✅ 阻断（按钮置灰） |

**原因必须出现在"按钮旁边"，不能只在弹窗里（B4 阻塞）**：`disabled` 按钮不触发 click、`title` 在触屏上不可见 —— 所以原因的主出口是**同排的工具条徽章** E1（红描边 + `组合失效 · 点此修复`），点击**直接进编辑视图**；`#genPresetHint` / `#fndPresetHint` 保留作弹窗内详述（谁失效了、怎么修），**不再是唯一出口**。
```
工具条（始终可见）：
  …  [组合失效 · 点此修复]   ← 点击 openPresetManager({focusId, view:'edit'})
弹窗内（打开后补充细节）：
  组合「最快评审」引用的 deepseek-v3 已失效（可能已在设置里删除或停用）。  [ 修复组合 ]
```
> 注意与「超限」的区别：超限态**不改** E1、**不改** `#genPresetHint`、**不动按钮**，只在 `#genPresetWarn` 出可折叠提示。三档不要混用同一个容器，否则会出现「黄字旁边跟着一个'去修复'按钮」的错位语义。

## 16. 反馈与微交互（复用既有机制，不新造）

| 场景 | 行为 | 依据 |
|---|---|---|
| 打开任意弹窗 | `openModal()` 自动注入吸顶 ✕、z-index 递增、聚焦首个 `.primary` | `app.js:7927` |
| 从确认窗点「管理」 | 直接 `openModal($('presetMask'))`，层级自动在上；关闭后**焦点回到「管理」按钮**，且确认窗下拉被刷新（保存了新组合时自动选中它） | `closeModal()` 已有焦点归还 |
| Esc | 只关最上层（先关管理页，回到确认窗）；**但编辑视图 dirty 时不关**（见下） | `closeTopLayer()` |
| **编辑视图 dirty 时** | `Esc` / `.mask-x` / 点遮罩空白**都不关闭**，改在 `#presetFormMsg` 行内提示「有未保存的修改：点「保存」，或「← 返回列表」放弃。」；**空表单不算 dirty**（新建后什么都没填就 Esc，应当直接关） | 评估建议 11 |
| 删除组合 | 行内二次态（点「删除」→ 该行右侧变 `确认删除?` + `是` `.mini.danger` / `否` `.mini`，3 秒无操作回退），**不弹第三个弹窗**。**文案按 `scope` 分支**（§12.2 表）：个人 `确认删除?`；团队 `确认删除? 团队组合，全员受影响` | 与 `#btnClear` 的「输入删除确认」相比更轻；组合可重建 |
| 保存成功 | `toast(...)` + 回列表 + 该行 `.sel` 高亮 2s。文案分 scope：个人 `已保存「X」`；团队 `已保存，团队全员生效` | 评估建议 9 |
| 保存失败 | 按 §12.5 定位红字；若 `reason=PRESET_STALE` 额外把失效项徽章标红 | — |
| **toast 单槽** | 项目 `toast()` 是单槽（后一条覆盖前一条），**禁止连发**：保存成功后只发 1 条；需要附带"原组合已删除，已切到 X"这类信息时，用**行内 `.hint`**（§13.5），不再叠一条 toast | 评估建议 24 |
| 触发时后端返回 `PRESET_STALE` | `toast(error)` + 关闭确认窗 + 打开管理页并高亮该组合（服务端兜底路径也要给出口，不能只弹一句红字） | — |

## 17. 响应式与主题

- **暗色**：不写任何硬编码色值；`.preset-row.bad` 用 `--sev-blocker-soft`（暗色下已是 `#3A2325`），`.preset-badge` 用 `--ai-soft`（暗色下 `#302A47`）——两者都已在暗色下有定义。
  唯一需要额外覆盖的是**文字对比度**：`[data-theme="dark"] .preset-row.bad .sum { color: var(--text) }`（暗色下 `--sev-blocker` 作正文只有 3.78:1）。
- **≤980px**：`#reviewBar` 已允许换行；`.preset-badge` 加 `max-width:240px; overflow:hidden; text-overflow:ellipsis`（与 `.mr-badge` 的既有写法一致）。
- **≤900px**：**不要再写 760px 断点**（评估建议 14）。`styles.css:1464` 的 `@media (max-width:900px)` 已统一 `.modal, .modal.wide { width: calc(100vw - 32px) }`；额外加 760 规则会让 `#presetMask` 比同屏其它弹窗窄 8px。只补内边距：`@media (max-width:900px){ #presetMask .modal { padding:16px } }`。`.preset-row .acts` 允许换行到摘要行下方（`flex-wrap:wrap` 已给）。
- **窄屏下的下拉**：`select` 与 `管理` 仍同一行（`min-width:0` 保证 select 可压缩）；不做「窄屏改成弹全屏选择器」——那是新交互模型。
- **触屏（无 hover）**：`.pid` 的 hover 提亮在触屏上不生效，因此它**不是唯一的信息出口** —— `.pid` 的 `title` 与「管理页说明文案」都提到 ID 的作用（重名时用 ID 指认）。

## 18. 一致性自检清单（请 UI 评审逐条打勾）

1. 新界面没有出现任何非变量色值（`grep -E "#[0-9a-fA-F]{3,6}" app/public/styles.css` 的新增行必须为 0）。
2. 每个主操作只有 1 个 `.primary`：管理页列表 = `新建组合`（**空态时隐藏它**，只留空态中央那颗）；编辑页 = `保存`；确认窗 = `确认生成/开始检查`（组合下拉不抢）。
3. 轻动作一律 `.mini`（编辑、删除、管理、返回、重试、管理评审组合），不使用 `.primary`。
4. 危险动作一律 `danger` 变体（`删除组合` = `.ghost.danger` / 行内 `.mini.danger`）。
5. 状态色语义一致：红=`--sev-blocker`（失效/错误，**阻断**）、黄=`--sev-minor`（超限提示，**不阻断**，且只用于图标与竖条）、紫=`--ai`（当前组合徽章，与「AI 参与」同源）、蓝=`--primary`（当前选中/主操作）。
6. 所有 disabled 控件都有**可见**原因，且**原因不能只存在于未打开的弹窗里**（工具条徽章必须能表达）。
7. 所有徽章文本都短于 24 字，长文本进 `title`；`.preset-row .nm` 与 `.preset-badge` 都有省略号。
8. 空态不是一片空白：至少一句解释 + 一个明确动作。
9. 没有新增弹窗层级超过 2 层（最坏：确认窗 → 管理页）。
10. 键盘可达：Tab 顺序 = 名称 → 范围 → 已选段（按顺位）→ 未选段 → 深读 → 仲裁 → 保存；`Esc` 逐层退出（dirty 时不退）；焦点打开时落在 `.primary`。
11. 文案全部中文、无技术黑话：不出现 `models[]` / `tools.check` / `ps_` 之类（ID 只在 `.pid` 位置作为技术标识出现，且带说明）。
12. 新增控件 id 全部被 `app.js` 引用（`c6-wiring` 会查，死控件当场红）。
13. **超限提示是"告知"不是"报错"**：提示条不得与红色失效提示共用容器、不得禁用「确认生成」、不得弹窗、不得要求点确认；用户读完可以直接点生成。
14. **超限提示分两层**：折叠态只有一句「说明只用前 3 个工具（并行上限）；检查不受影响」+ `[为什么]`；展开才给「用了谁 / 谁没用上」。三级信息不能一次全灌。
15. **"前 3"在编辑页可见**：已选段必须有 ①②③ 序号、第 4 颗起有「仅检查」标、第 3/4 之间有一条分隔线并注明含义。只靠生成前的黄字提示不合格（那是事后告知）。
16. **说明/检查组合不同时，工具条必须能分辨二者**（`说明：A ｜ 检查：B`，两个名字各自成胶囊），不能只显示其中一个。
17. **空态只有一颗 primary**（顶部「新建组合」隐藏）。
18. 团队组合的每个写操作都要能看出影响面：编辑页徽章「团队 · 保存后全员生效」、保存 toast「已保存，团队全员生效」、删除二次态「确认删除? 团队组合，全员受影响」；**个人组合不套这套文案**（按 `scope` 分支）。
19. **`.preset-pick` 的按钮不得被拉伸**：`select` 用 `flex:1 1 auto; min-width:0`，按钮必须 `flex:0 0 auto; white-space:nowrap` —— 否则「管理」会竖排成两行、按钮高度反超 select（复核 M1 已在样张复现）。
20. **默认组合不会被"种回来"**：删除或改名后，再次打开仍为空态/或只剩用户自己建的组合（持久 seeded 标记生效）。
21. **下拉是原生 `<select>` / `<optgroup>`**：不得自绘下拉；不得把"失效"的唯一信号放在 option 颜色上。
22. **空态不出现两个"新建"**：下拉已 disabled 时隐藏右侧「管理/新建」按钮，只留弹窗内那颗带完整文案的动作。
23. **工具池为空时给的是"去配置"而不是"去新建"**：文案指向「设置 → 其它工具」，动作是 `button.mini`「打开设置」。

## 19. 界面方案涉及的实现落点（与任务列表对齐）

| 落点 | 文件 | 任务 |
|---|---|---|
| `#presetMask` 两个视图的 HTML 骨架 + 生成/检查窗的替换块 + 工具条 `#presetBadge` + 删除 `#findingsModeSeg` | `app/public/index.html` | T04 |
| `openPresetManager(view, opts) / renderPresetList / renderPresetForm / savePresetForm / deletePresetInRow / renderPresetPicker / renderPresetSummary / renderPresetWarn / syncPresetAvailability` | `app/public/app.js` | T04 |
| **新增 4 个**：`presetBadgeText()`（两个当前组合 → 徽章文案）、`renderPresetPicksOrdered(kind)`（两段渲染 + 序号 + 「仅检查」标 + 分隔线，**替代 `renderToolPicks` 在组合编辑页的调用**）、`seedDefaultPreset()`（U5 自动种默认组合，幂等）、`isPresetFormDirty()`（dirty 判断，空表单返回 false） | `app/public/app.js` | T04 |
| `.preset-row* / .preset-pick / .preset-sum / .preset-warn / .preset-seq / .preset-split / .preset-badge(.bad)` + ≤900px 内边距 | `app/public/styles.css` | T04 |
| 段控移除 + `barSummaryText()` 改写 + 上述死代码清理（§14.3） | `app/public/app.js` | T04 |
| `index.html:533` 旧文案改写 + E3 `button.mini`「管理评审组合」 | `app/public/index.html` | T04 |
| 断言同步（`FND-13`、`ui_findings_fail`）+ 新增界面断言 | `tests/ui/u7-gaps.js`、`app/test/ui_findings_fail.js`、新增 `app/test/ui_preset.js` | T04 |

## 20. 必须同步修改的测试断言（否则 CI 必红）

| 文件 | 位置 | 现状 | 改法 |
|---|---|---|---|
| `tests/ui/u7-gaps.js` | `FND-13` 第 1 段（约 293 行） | 断言 `#reviewBar` 文本同时含「单模型」与「并行」 | 改为断言 `#presetBadge` 存在、文本含模式词（`/单模型|并行|本地 agent/`），并断言 `#findingsModeSeg` **已不存在**（防止有人加回来） |
| `tests/ui/u7-gaps.js` | `FND-13` 第 2 段（约 297-310 行） | 要求 `#findingsModeSeg`、`#fndToolPicks`、`#fndToolHint`、`#btnFndPickAll/Models/Agents/Default`、`#chkFndRemember` 全部存在 | 改为要求 `#fndPresetSelect`、`#btnFndPresetManage`、`#fndPresetSummary` 存在；旧的 6 个一并断言不存在 |
| `app/test/ui_findings_fail.js` | 约 275 行 | `await page.click('#fmParallel')` | 改为 `selectOption('#fndPresetSelect', <并行组合 id>)`（用例里先通过 `/api/presets/save` 建一个 2 模型组合） |
| `app/test/ui_skipdir.js` 等其它 UI 用例 | — | 未引用旧控件 | 无需改（已核查：只有上面两处引用 `fm*` / `fndToolPicks`） |
| 新增 `app/test/ui_preset.js` | 新文件 | — | 覆盖：① 首次打开**自动种默认组合**（名称「默认组合」+ personal + 主模型）且管理页出现「已自动建好」hint；② 种子失败的空态只有一颗 primary（顶部新建按钮不可见）；③ 选失效组合 → 两按钮置灰 + 工具条徽章变红「组合失效 · 点此修复」；④ 点徽章直达**编辑视图**（不是列表）；⑤ 下拉 option 文案 5 形态（含 `[团队]` 前缀、无括号明细）；⑥ 编辑页序号徽章 ①②③ 与第 4 颗「仅检查」标、分隔线文案；⑦ 说明/检查不同组合时徽章出现 `说明：… ｜ 检查：…`；⑧ dirty 时 Esc 不关闭 + 行内提示；⑨ 保存后选中组合消失 → 回落 + 中性 hint |

> 说明：删除 `#findingsModeSeg` 与 `#fndToolPicks` 是 PRD「生成入口严格只选组合」的**直接后果**，不是顺手删。旧断言体现的是旧契约（"三档 + 多选必须同时在"），契约变了断言就要变 —— 这一点请在 UI 评审时确认口径一致。
