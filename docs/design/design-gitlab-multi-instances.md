# 多 GitLab 实例与「每实例评审组合」—— 增量系统设计

| 项 | 内容 |
|---|---|
| 需求来源 | `tests/acceptance/gitlab-multi-instances.md`（PRD，唯一需求来源） |
| 形态 | 现有项目增量：Node 零依赖 HTTP 服务 + 原生 JS 单文件前端。**不引入框架、不重构现有页面** |
| 已拍板决策 | Q1 允许同地址多实例 / 不引入「默认实例」；Q2 删实例不级联删、历史只读；Q3 secret 可「显示」复制一次（30s 复原 + 审计）；**实例的组合只允许 team 组合（个人拍板，作废 PRD D1 与 P0-6，见 §6.1-C）** |
| 本文字数口径 | 凡是「用户能看到的行为」都写成可直接断言的句子（QA 照抄成断言），不写「大概/可能」 |

---

## 0. 结论摘要（评审时先看这 13 条）

1. **实例是新的存储实体**：meta 集合 `gitlabInstance`，id 形如 `gli_3f2a91c4`（`gli_` + 8 位小写 hex，服务端生成，客户端不可自填）。
2. **`app/src/gitlab/client.js` 的单例工厂保持不动**，改为「按实例构造」：`createGitlab(cfg)` 仍读 `{gitlab:{baseUrl,token,webhookSecret}}`，新增 `gitlab/gateway.js` 负责「实例 id → client」的解析与缓存。
3. **MR 身份串新增实例段**：`gitlab-mr:<instanceId>:<projectId>!<iid>`。旧串 `gitlab-mr:<projectId>!<iid>` 永久可解析（`legacy` 标记）。解析只有一个真源 `gitlab/identity.js`。
4. **产物 key 因此自动分实例**（`storeKey` 对 repo 串做 sha256），无需改 `artifactStore.storeKey`。
5. **产物的实例归属落在 `store.mr.instanceId`**，这是后端回写评论/描述时「用哪套令牌」的唯一权威来源（`webhookReviewDone` 只拿到 `key`，不能靠请求上下文）。
6. **评论记录 id 分实例**：`<instanceId>:<projectId>!<iid>`；旧 id `<projectId>!<iid>` 在「恰好一个启用实例」时仍可读（一次性兼容，不迁移、不删除）。
7. **webhook URL 加 `gl=<instanceId>`**；`gl` 必须进 `webhookParams.PARAMS` 白名单（否则用户会看到「忽略不认识的参数：gl」），但**绝不能进 `hasAny`**。
8. **老地址**：`gl` 缺失时，启用实例恰好 1 个 → 用它（升级路径零改动）；0 个 → 401；≥2 个 → **400** 且列出实例名称与「去哪里复制」。
9. **secret 比较改恒定时间**（`crypto.timingSafeEqual`，长度不等先返回 false，避免抛异常）。
10. **token / secret 永不出现在任何响应**：实例 JSON 只能由 `gitlabInstanceStore.toDto()` 产出，`toDto` 里没有这两个字段；唯一例外是 `POST /api/gitlab/instances/reveal-secret`（显式、按次、写审计）。
11. **保存即生效**：gateway 按 `id:rev` 缓存 client，任何写操作 `rev+1` → 下一次调用拿到新 client（P0-2/P0-13）。
12. **删除实例不级联**：不删产物、不删评论记录、不删 `webhookSeen`；只是之后没人再更新它们（Q2）。
13. **实例的组合只能是 team 组合（个人拍板，作废 PRD D1 与 P0-6）**：下拉只列 team；后端 `save` 显式 4xx 拒绝 personal（`INSTANCE_PRESET_NOT_TEAM`）；迁移过来的历史 personal 组合保留原值但标 `presetInvalid:'personal'` → 卡片常驻红色 + 自动评审不按该组合跑 + MR 评论写明原因。**取舍**：新选择一律拒绝（不给「先存下来再说」），历史数据一律可见地坏掉（不给「静默降级成默认组合」）。见 §6.1-C 与 §8 F4。

---

## 1. 实现路径与关键难点

| # | 难点 | 判断 | 处理 |
|---|---|---|---|
| D-1 | 现有 GitLab 是**单例闭包**（`createGitlab` 内持有 baseUrl/token/secret），10 处调用点直接 `gitlab.xxx()` | 不能把 `instanceId` 硬加进这 10 个函数的签名（每个函数都要改，且 MCP/trigger 也调） | 加一层 `gateway`：`gateway.forInstance(id)` 返回**形状完全相同**的 client；调用点只多一行取 client |
| D-2 | MR 身份串散落在 6 个模块（template literal 直接拼） | 这是 P0-9 的唯一硬改点，最易漏 | 新建 `identity.js` 作为唯一真源；**已存在的每一处手写 `gitlab-mr:` 模板串全部替换成 `identity.mrRepoId()`**；`mrRepoId()` **不给默认值**（漏传立刻炸，而不是静默串台） |
| D-3 | 旧产物 / 旧评论记录 / 旧幂等记录都没有实例维 | 直接改口径 = 升级用户「历史产物消失、评论变两条」（U5 直接失败） | 三级兼容：产物按 key 找不到时**有条件**回落旧串；评论 id 先新后旧；`webhookSeen` 幂等键升级后允许同一提交重跑一次（已知、可接受） |
| D-4 | 「老地址」不猜实例（Q1） | 猜 = 隐含「默认实例」，用户明确不要 | 只在「恰好一个启用实例」时兜底；多实例 400 并列出全部实例名 |
| D-5 | config.yaml 的 `gitlab:` 段是**唯一现存配置真源**，且解析器把布尔读成字符串 | 迁移必须幂等、不能回写 yaml、不能因为用户删光实例又自动长回来 | 首次 `list()` 前惰性播种一次；播种完成写 `gitlabMeta/config-import` 标记；此后永不读 yaml |
| D-6 | `gitlab.autoReview` 全站一份 → 现在每实例一份 | webhook 段有 12 处读 `config.gitlab.autoReview` | 统一改成 `const ar = instance.autoReview`；`config.gitlab.autoReview` 只在「播种」时被读一次 |
| D-7 | **实例的组合只能是 team 组合**（个人拍板，作废 PRD D1 / P0-6） | 前端藏下拉是不够的：接口、迁移、历史数据三处都必须一致，否则「藏了却能绕过」「迁移过来的 personal 组合静默失效」 | 三道闸：① 下拉只列 team；② 后端 `save` 显式拒绝非 team（4xx 可行动文案）；③ 迁移时保留旧值但标 `presetInvalid:'personal'`，让历史遗留数据**可见地坏掉**，触发时不按该组合跑并在 MR 评论写明原因（§6.1-C） |
| D-8 | 前端 `app.js` 1.25 万行单文件 | 新面板塞进去会继续膨胀 | 新代码集中在文件尾部「GitLab 实例面板」一段；**只抽出 `presetOptionsHtml()` 一个纯函数复用**，不动 `renderPresetPicker` 的既有行为 |
| D-9 | 发版纪律（守卫 3 静默 catch、docs_check 关键词、coverage.json） | 漏了就是发版闸门红 | T10 / T14 专门落文档与用例；新 catch 一律写 `/* silent-ok: 原因 */` 在 catch 体内 |

**架构模式**：沿用既有的「适配器 + 装配层注入」（`server.js` 装配、`api.js` 只做 IO 与编排）。不引入 repository/UoW 之类，实例存储就一个薄 store（与 `presetStore.js` 同构：async 方法、每次 `await`、只做 IO 不做业务）。

---

## 2. 文件清单

### 2.1 新增

| 文件 | 职责 | 大约行数 |
|---|---|---|
| `app/src/gitlab/identity.js` | MR 身份串的唯一真源：生成、解析、匹配；含 legacy 判定 | 120 |
| `app/src/gitlab/secrets.js` | 掩码、secret 生成、恒定时间比较、webhook 地址拼装 | 90 |
| `app/src/storage/gitlabInstanceStore.js` | 实例 CRUD + 校验 + 归一 + `toDto` + 从 config 播种 + 审计记录 | 380 |
| `app/src/gitlab/gateway.js` | 实例 id → GitLab client（按 `id:rev` 缓存）+ webhook 路由解析 + 幂等键 + 回链基址 | 240 |
| `app/test/gitlab_identity_test.js` | 身份串生成/解析/匹配 + storeKey 分实例 + legacy 回落矩阵 | 260 |
| `app/test/gitlab_instance_store_test.js` | CRUD / 掩码 / 播种幂等 / 「留空不改」/ 落盘失败 / dto 无明文 | 320 |
| `app/test/gitlab_webhook_route_test.js` | gl 解析 / 单实例兜底 / 多实例 400 / 恒定时间比较 / 实例关闭开关 | 300 |
| `tests/checks/c47-gitlab-multi-instance.js` | 端到端形态矩阵（真实 HTTP）：两实例同 `pid!iid` 不串台 | 320 |
| `tests/checks/c48-instance-panel-ui.js` | 面板 UI：只读态 / 空态 / 窄屏 / 留空不改 / secret 30s 复原 | 300 |
| `docs/class-diagram-gitlab-multi.mermaid` | 类图（本文 §3/§6 的可视化） | — |
| `docs/sequence-diagram-gitlab-multi.mermaid` | 时序图（新增/保存/webhook/触发） | — |

> `docs/class-diagram.mermaid` 与 `docs/sequence-diagram.mermaid` **保持原样不动**（它们是既有 MR 设计的图，本期另存新文件）。

### 2.2 修改

| 文件 | 改什么 |
|---|---|
| `app/server.js` | 装配 `instances` + `gateway`；启动期 `await instances.warmup()`；`site.switchTo` 里加入 `instances`；`createGitlab(config)` 保留为 gateway 内部构造单实例用 |
| `app/src/http/api.js` | webhook 入口重写（路由/验签/实例 autoReview）；`/api/gitlab/*` 既有 7 个接口实例化；新增 8 个实例管理接口；`mrNoteStore.upsert` 5 处、`syncMRDescription` 5 处、`gitlab.getMRDiff` 4 处、`/api/jobs` 兜底 1 处 |
| `app/src/core/auth.js` | `ROUTE_PERMS` 增 8 条（写 = developer，读 = viewer） |
| `app/src/core/mrstores.js` | `mrRepoId` 委托 identity；`findMrEntry` 支持 legacy 回落 |
| `app/src/trigger/trigger.js` | 5 处手写模板串（行 778 / 827 / 996 / 1043 / 1098）→ identity；`gitlab.getMRDiff/getProject` → `gateway.forInstance(mr.instanceId)`；入队 payload 的 `mr` 带 `instanceId` |
| `app/src/queue/inqueue.js` | `listActiveOfMr` 改用 `identity.mrMatches`（支持 legacy job） |
| `app/src/gitlab/mrnote.js` | id 分实例；`upsert(instanceId, projectId, iid, body)`；按实例解析 client |
| `app/src/gitlab/client.js` | `verifyWebhook` 的 secret 比较改恒定时间；新增 `testConnection()`；错误信息里带实例名 |
| `app/src/gitlab/webhookParams.js` | `PARAMS` 加 `gl`；`parseWebhookParams` 回出 `gl`；**不参与 `hasAny`** |
| `app/src/gitlab/backlink.js` | 新增 `badgeTemplateOf(baseUrl)` 不必须；仅把 `normalizeBase` 复用（小改） |
| `app/public/index.html` | `gitlabMask` 内新增实例面板区块 + MR 工具条新增实例信息位 |
| `app/public/app.js` | 实例面板（约 700 行）：渲染/编辑/保存/删除/测试/secret/组合/复制地址；MR 页 chip |
| `app/public/styles.css` | `.gl-inst*` 一组类 + `≤900px` 单列 |
| `app/public/docs/07-GitLab集成.md` | 新章节「多实例」 |
| `app/public/docs/17-评审组合.md` | 「组合如何被 GitLab 实例使用」 |
| `app/public/docs/11-常见问题排查.md` | 「多实例下老地址被拒」等 4 条排查 |
| `app/public/docs/index.json` | 不新增文档（就地扩写），只改 `desc` |
| `app/test/docs_check.js` | `FEATURES` 加 8 个关键词 |
| `tests/coverage.json` | 新增 ACC 条目（P0-1…P0-13 / P1-1…P1-6 对应） |
| `tests/acceptance/gitlab-multi-instances.md` | QA 阶段在此文件补验收点编号（工程期只读，不改） |

---

## 3. 数据模型

### 3.1 实例对象（落盘形状）

```js
// meta 集合 gitlabInstance，一项一个文件：<data>/meta/gitlabInstance.gli_3f2a91c4.json
{
  id: 'gli_3f2a91c4',        // ^gli_[0-9a-f]{8}$，服务端生成（crypto.randomBytes(4)），冲突重试 5 次
  name: '公司 GitLab',        // 1~40 字，禁控制字符；重名允许（Q1），仅提醒
  baseUrl: 'http://gitlab.corp:8929',  // 必填；^https?:// 且 new URL 可解析；末尾斜杠已去除
  token: 'glpat-...',        // 必填（新增时）；**永不出现在响应里**
  webhookSecret: 'bf38...',  // 服务端生成（48 位 hex），可显式覆盖；**永不出现在响应里**
  publicBaseUrl: '',         // 回链基址；空 = 回落到 config.gitlab.publicBaseUrl，再空 = 请求 origin
  autoReview: {
    preset: 'ps_1a2b3c4d',   // 空串 = 不指定组合，按 mode 跑；非空时**必须是 team 组合**（§6.1-C）
    mode: 'single',          // 'single' | 'parallel'；有 preset 时不生效（与既有口径一致）
    explain: true,
    onActions: ['open', 'update', 'reopen']
  },
  presetInvalid: '',         // ''（正常）| 'personal'（迁移过来的历史 personal 组合）| 'missing'（组合已删）
                             // 由服务端在 save/播种时计算，客户端不可写；非空时该实例不按 preset 跑，见 §8 F4
  enabled: true,             // P1-4「自动评审」开关；false = 该实例的 MR 事件被安静忽略（返回 200 + 原因）
  status: {                  // 由「测试连接」与「自动评审失败」维护；用户可见的状态点
    state: 'untested',       // 'ok' | 'untested' | 'token_invalid' | 'unreachable'
    message: '',
    at: null
  },
  projectOverrides: {},      // P2-1 预留：本期只写空对象、只读回显，任何代码不得解释它
  createdAt: '2026-...',     // ISO 8601
  updatedAt: '2026-...',
  createdBy: 'zhangmingbao',
  rev: 3                     // 每次写 +1；gateway 缓存键用 `${id}:${rev}`
}
```

### 3.2 存储集合与 id

| 集合 | id 形状 | 说明 |
|---|---|---|
| `gitlabInstance` | `gli_[0-9a-f]{8}` | 实例本体 |
| `gitlabMeta` | `config-import` | 播种标记 `{ id:'config-import', done:true, at, instanceId }`。**不是一个实例**，不出现在任何列表里 |
| `gitlabSecretReveal` | `rv_<yyyyMMddHHmmss>_<6hex>` | 「显示 secret」审计：`{ id, instanceId, instanceName, by, at }` |
| `mrNote` | `<instanceId>:<projectId>!<iid>` | 评论记录（旧 id `<projectId>!<iid>` 仍可读，见 §4.4） |
| `webhookSeen` | `mr-<instanceId>-<pid>-<iid>-<sha>` | 幂等占位（旧 `mr-<pid>-<iid>-<sha>` 不回填） |

> 为什么播种标记单独用 `gitlabMeta` 而不用一个布尔字段塞在某个实例上：用户可能把实例全删了，「全删完」必须与「从没配过」区分开 —— 否则删光实例后重启，config.yaml 里的老 token 又会长回来一条实例（用户会以为删不掉）。

### 3.3 从 config.yaml 迁移（P1-6 / U5）

**触发时机**：`gitlabInstanceStore` 首次执行任何读方法（`list()` / `get()` / `idsSync()` 之前）时**惰性播种一次**，每个进程只尝试一次（内存 memo）。不在 `server.js` 顶层 await（顶层是同步装配），而在 `server.listen` 回调里 `await instances.warmup()` 提前把它跑完（失败只打日志，不阻止启动）。

**规则（逐条都是可断言的）**

| # | 规则 |
|---|---|
| M1 | 条件：`gitlabMeta/config-import` 不存在 **且** `gitlabInstance` 集合为空 **且** `config.gitlab.baseUrl` 与 `config.gitlab.token` 都非空。三条同时成立才播种。 |
| M2 | 播种出**一条**实例：`name: '默认'`、`baseUrl/token/webhookSecret/publicBaseUrl` 取 config、`autoReview = { preset: config.autoReview.preset || '', mode: config.autoReview.mode || 'single', explain: onOff(config.autoReview.explain, true), onActions: 数组或默认 }`、`enabled: true`、`status.state: 'untested'`、`createdBy: 'config-import'`。 |
| M2b | **旧配置里的组合若是 personal**：`autoReview.preset` **原样保留**（不悄悄清空、不改指到别的组合），同时写 `presetInvalid: 'personal'`。组合 id 在库里查不到 → `presetInvalid: 'missing'`。只有 `scope === 'team'` 且引用未失效 → `presetInvalid: ''`。判定必须用**不受可见性过滤**的 `presets.get(id)`（迁移发生在启动期，没有登录用户）。 |
| M3 | 播种成功后立刻写 `gitlabMeta/config-import = { done:true, at, instanceId }`。写标记失败 → 本次启动视为未播种（下次再试），**不阻断启动**，日志 warn。 |
| M4 | **不回写 config.yaml**。config.yaml 的 `gitlab` 段此后只在一处被读：`config.gitlab.publicBaseUrl`（作为实例 `publicBaseUrl` 为空时的回落），以及 `gitlab.autoReview` 仅在 M2 时读一次。 |
| M5 | 用户删光全部实例后重启：标记还在 → **不再播种**，界面是空态（「还没有接入 GitLab」）。 |
| M6 | config 里 `gitlab` 段为空（或只有 publicBaseUrl）：不播种，也不写标记（保持「以后配了还能播种」的能力）。 |
| M7 | 已经存在实例（用户先手工建了一条）→ 不播种、不写标记；界面在列表顶部给一条提示：「检测到 config.yaml 里还有一套旧 GitLab 配置，需要并入面板请点「从配置文件导入」」。该按钮走 `POST /api/gitlab/instances/save`（前端读不到 config 的 token，所以这个提示**只提示不带数据**；导入动作留给运维改 config → 删标记 → 重启，不新增接口）。*取舍说明：不做「点一下把 yaml 的 token 搬过来」，因为那要求接口反读 config 并明文回显，与 P0-11 冲突。* |

### 3.4 掩码与明文边界（P0-11）

```js
// gitlab/secrets.js
function mask(v) {                 // 'glpat-jpHTI8Ne5...' → 'glpa***'
  const s = String(v || '');
  if (!s) return '';
  return s.slice(0, 4) + '***';
}
function newSecret() { return crypto.randomBytes(24).toString('hex'); }   // 48 位 hex，与 config 里的样例同长
function sameSecret(a, b) {        // 恒定时间；长度不等直接 false（timingSafeEqual 长度不等会抛）
  const x = Buffer.from(String(a || ''), 'utf8');
  const y = Buffer.from(String(b || ''), 'utf8');
  if (x.length !== y.length || x.length === 0) return false;
  return crypto.timingSafeEqual(x, y);
}
```

| 面 | 明文可能出现在哪 | 规则 |
|---|---|---|
| 实例列表 DTO | — | 只有 `tokenMasked`（前 4 + `***`）、`tokenConfigured: bool`、`secretMasked`、`secretConfigured: bool`、`tokenUpdatedAt` |
| 页面源码 / 前端 state | — | 前端**永不**持有明文；`reveal-secret` 的返回值只能写进一个 30 秒后自清的变量，不写 localStorage、不进 `state` 的持久部分 |
| 复制按钮 | — | 「复制 Webhook 地址」复制的是 URL，不是 secret；「带上令牌」选项默认**关闭**，且地址里的 token 位置是占位文本 `（填你的平台 secret）`，不是真值 |
| 日志 / runlog | — | `toDto` 之外的对象不许进 runlog；审计只记「谁、何时、哪个实例」，不记值 |
| 唯一例外 | `POST /api/gitlab/instances/reveal-secret` | 显式按钮 + 需要 developer + 每次写一条 `gitlabSecretReveal` + `expiresIn: 30` |

---

## 4. 身份 / 去重口径（P0-9 的唯一硬改点）

### 4.1 新身份串与产物 key

```
新：gitlab-mr:<instanceId>:<projectId>!<iid>     例 gitlab-mr:gli_3f2a91c4:18742!203
旧：gitlab-mr:<projectId>!<iid>                  例 gitlab-mr:18742!203      （永久可解析，legacy）
```

- 产物 key = `storeKey(身份串, base, target)`（**不改** `artifactStore.storeKey`）。身份串变了 → sha256 变 → 天然分实例，A 实例的 `!1` 与 B 实例的 `!1` 落在不同 key 上。
- 前缀 `gitlab-mr:` 不变 —— `artifactStore.storeKey` / `repoHash` / `mrstores.findMrEntry` / `trigger.js` 的 `/^gitlab-mr:/` 判定全部继续成立。
- local 仓库（非 MR）的 repo 是路径，与本期无关。

### 4.2 唯一解析真源

```js
// gitlab/identity.js（零 IO，纯函数，可单测）
const PREFIX = 'gitlab-mr:';
const INSTANCE_ID_RE = /^gli_[0-9a-f]{8}$/;

function newInstanceId()                  // → 'gli_3f2a91c4'
function mrRepoId(instanceId, projectId, iid)   // 无默认值：instanceId 不合法直接 throw（漏传要立刻炸）
function mrRepoIdLegacy(projectId, iid)         // 显式读旧产物时用
function parseRepoId(repo)                // → { instanceId, projectId, iid, legacy } 或 null
function isMrRepo(repo)                   // /^gitlab-mr:/ 的单一判定点
function mrIdentityOf(mr)                 // 从 store.mr / job.payload.mr 取身份串；无 instanceId → legacy 串
function mrMatches(identity, mr)          // 队列去重匹配：见 §4.4-④
```

`parseRepoId` 的切分规则（写成实现约束，避免歧义）：先去掉 `gitlab-mr:` 前缀；用 `/^(gli_[0-9a-f]{8}):(.*)$/` 试匹配实例段；剩下部分以**最后一个** `!` 切成 projectId / iid。因为实例 id 形如 `gli_xxx` 且不含 `!`，`projectId` 是数字，所以三种形态（新、旧、坏）都能无歧义区分；匹配不上的返回 `null`（调用方按「不是 MR 产物」处理，不猜）。

### 4.3 改动前后对照表（工程师按这张表逐条改，不得遗漏）

| # | 文件 | 位置（约） | 改动前 | 改动后 |
|---|---|---|---|---|
| 1 | `core/mrstores.js` | `mrRepoId(projectId, iid)` | 模板串直拼 | `identity.mrRepoId(instanceId, projectId, iid)`（签名变三参，**顺序：(instanceId, projectId, iid)**） |
| 2 | `core/mrstores.js` | `findMrEntry(repo, base, target)` | 只按传入 repo 找 | ① 按传入 repo 找；② 未命中且 `isLegacyFallbackAllowed(parsed.instanceId)` → 用 `mrRepoIdLegacy(pid,iid)` 再找一次（含 `listReviews` 过滤分支）；③ 命中旧产物时补写 `store.mr.instanceId = instanceId`（幂等，仅当原值为空） |
| 3 | `trigger/trigger.js` | `mrExpectKey` 内 `const repoId = ...` | `gitlab-mr:${mr.projectId}!${mr.iid}` | 同一逻辑（含 legacy 回落，靠 mrstores 已实现）→ `identity.mrRepoId(mr.instanceId, mr.projectId, mr.iid)`，再 `findMrEntry(repoId, ...)`，兜底 `storeKey(repoId,...)` |
| 4 | `trigger/trigger.js` | `mrIdentity`（2 处：行 778 / 996，`triggerExplain`、`triggerFindings` 前的去重） | 手写模板串 | `identity.mrIdentityOf(mr)` |
| 5 | `trigger/trigger.js` | `storeRepo: mr ? ... : null`（2 处：行 827 / 1043） | 手写模板串 | `identity.mrRepoId(mr.instanceId, mr.projectId, mr.iid)` |
| 6 | `trigger/trigger.js` | MR 拉源码（行 1098 `const repoId = ...`） | 手写模板串 | 同上 |
| 7 | `trigger/trigger.js` | `gitlab.getMRDiff` / `gitlab.getProject`（约 1111/1119） | 单例 client | `const gl = gateway.forInstance(mr.instanceId); gl.getMRDiff(...)`；拿不到实例 → `bad(400, '这个 MR 所属的 GitLab 实例已不存在（可能在面板里被删除了），请重新导入')` |
| 8 | `queue/inqueue.js` | `listActiveOfMr(mrIdentity)` | 模板串相等比较 | `identity.mrMatches(identity, j.payload.mr)`（规则见 §4.4-④） |
| 9 | `http/api.js` | `mrRepoId(mr.projectId, mr.iid)`（3 处：`import`/`webhook merge`/`webhook 主流程`） | 两参 | 三参，`mr.instanceId` 由本次请求解析出的实例写入 |
| 10 | `http/api.js` | `/api/jobs` 兜底（`listActiveOfMr(\`gitlab-mr:${m.projectId}!${m.iid}\`)`） | 手写模板串 | `identity.mrIdentityOf(m)`（`m` 是 `store.mr`，已带 `instanceId`） |
| 11 | `http/api.js` | `gitlab.getMRDiff` ×4、`getMR` ×1、`getProject` ×1、`listProjects`/`listMRs`、`editMRNote`、`updateMRDescription`、`verifyWebhook`、`idempotencyKey` ×2 | 单例 | 全部经 `gateway`：`gateway.forInstance(id)` 或 `gateway.resolveForWebhook(req)` |
| 12 | `gitlab/mrnote.js` | `idOf(projectId,iid)` / `upsert` | 两参 id | `idOf(instanceId, projectId, iid)`；`upsert(instanceId, projectId, iid, body)`；client 由注入的 `resolveClient(instanceId)` 提供 |
| 13 | `gitlab/gateway.js`（新） | `idempotencyKey(ev)` | `mr-<pid>-<iid>-<sha>` | `mr-<instanceId>-<pid>-<iid>-<sha>`（用 `ev.instanceId`） |

> 校验方法（工程师自检）：`grep -rn "gitlab-mr:" app/src/` 的结果里，**除了 `gitlab/identity.js` 与 `artifactStore.js` 的前缀判定**，不应再有第二处硬拼串。

### 4.4 旧数据兼容规则（逐类）

**① 旧产物（`repo` 无实例段）**

| 场景 | 行为 |
|---|---|
| `findMrEntry(新身份)` 中命中旧 key | 返回旧产物；同时若 `store.mr.instanceId` 为空则补写（不搬 key、不改 `store.repo`、不复制文件）。用户看到的是**同一份评审**（不会多出一份空产物）。 |
| 什么时候允许回落 | `legacyFallbackAllowed(instanceId) === true`，定义为：**当前启用实例恰好 1 个，且它的 id 等于 instanceId**。多个实例（或 0 个）→ 不回落。 |
| 多实例下打开旧产物 | 仍是可打开的（`loadStore(key)` 不需要实例），但：评论/描述同步被跳过，接口返回 `{ ok:true, skipped:true, reason:'这份评审创建于旧版本，无法确定它属于哪个 GitLab 实例；请在对应实例里重新导入' }`，前端工具条显示「实例：未知（旧产物）」且「回写 MR 评论」按钮禁用并附该原因。**不猜归属**。 |
| 多实例下再次收到该 MR 的 webhook | 按新身份建**新产物**；旧产物原地保留（报告中心仍可打开，Q2 同口径）。 |

**② 旧评论记录（`mrNote/<pid>!<iid>`）**

- `read(instanceId, pid, iid)`：先读新 id；未命中且 `legacyFallbackAllowed(instanceId)` → 读旧 id。
- 命中旧 id 后：`upsert` 的删旧建新正常执行（用的 noteId 是旧的、client 是该实例的），然后**写新 id 的记录**；**不删除旧 id 记录**（留作审计；它不会导致第二条评论，因为新 id 一定会先命中）。
- 多实例下旧 id 记录永不读取 → 表现为「第一次会新建一条评论」（可接受，且不会覆盖别的实例的评论）。

**③ 幂等占位（`webhookSeen`）**

- 新键含 instanceId；旧键不迁移、不回填。
- 已知后果（写进文档）：**升级后同一 MR 的同一头提交可能被重跑一次**（旧占位匹配不上）。这是有意的取舍：宁可多跑一次，也不做「跨实例猜占位」。

**④ 队列去重（`listActiveOfMr`）**

```
match(identity, mr) =
  identity 解析失败 → false
  mr.projectId/iid 不等 → false
  两边都有 instanceId → 必须相等
  只有一边有 instanceId → true（只可能发生在「升级前入队的老任务」，任务生命周期以分钟计）
  两边都没有 → true
```
理由：老任务不带 `instanceId`，若严格相等，升级瞬间正在跑的 MR 会被判「没在跑」→ 同一 MR 出现两个并行任务（v2.22.7 刚修过的那个 bug 会复活）。**不允许**为了这条宽松规则而给新任务写空 `instanceId`：新任务必须带（`trigger` 入队时 `mr.instanceId` 非空即断言）。

---

## 5. webhook 路由与验签

### 5.1 URL 形态

```
http://<平台地址>/api/webhook/gitlab?gl=gli_3f2a91c4[&project=12][&skipDirs=...][&skipNonCode=1][&autoCritic=1][&flowchart=1][&journey=1][&token=...]
```
`gl` 由前端生成器**只读展示、不可删除**（PRD 6.4「请勿手工删减」）。

### 5.2 `gateway.resolveForWebhook(req)` 的判定顺序（每一格都要有确定行为）

| # | 条件 | 结果 |
|---|---|---|
| W1 | `gl` 有值且 `INSTANCE_ID_RE` 通过，但库里没有这个 id | `404` `{ ok:false, code:'INSTANCE_NOT_FOUND', error:'找不到 Webhook 地址里的 GitLab 实例（gl=xxx）。它可能已被删除，或地址被手工改坏了 —— 请到「GitLab 集成」面板重新复制该实例的 Webhook 地址。', instances:[{id,name}] }`（`instances` 列出当前全部实例，便于用户对照） |
| W2 | `gl` 有值但格式不合法（如 `gl=abc`、`gl=`） | 同 W1（文案一致：用户视角都是「找不到实例」） |
| W3 | `gl` 缺省，启用实例 0 个 | `401` `{ ok:false, code:'NO_INSTANCE', error:'还没有接入任何 GitLab 实例：请登录后在「GitLab 集成」面板新增一个。' }` |
| W4 | `gl` 缺省，启用实例 1 个 | 用这个实例（**老地址兼容，U5 零改动**） |
| W5 | `gl` 缺省，启用实例 ≥2 个 | `400` `{ ok:false, code:'INSTANCE_REQUIRED', error:'当前有多套 GitLab 接入（公司 GitLab、客户现场），这条老地址不带实例标识，无法判断事件属于哪一套。请到「GitLab 集成」面板复制对应实例的地址（形如 …?gl=gli_xxxxxxxx）。', instances:[{id,name,baseUrl}] }`（**不猜、不静默丢弃、不回 200**） |
| W6 | 命中实例但 `enabled === false` | `200` `{ ok:true, ignored:true, code:'INSTANCE_AUTOREVIEW_OFF', reason:'该实例已关闭自动评审（面板里可以打开）' }` |
| W7 | 命中实例但 `webhookSecret` 为空 | `401` `{ ok:false, code:'INSTANCE_SECRET_EMPTY', error:'该实例的平台 secret 为空：请到面板点「重新生成」后再把新地址贴到 GitLab。' }` |
| W8 | secret 不匹配（`?token=` 优先，其次 `X-Gitlab-Token`） | `401` `{ ok:false, code:'WEBHOOK_BAD_SECRET', error:'webhook 令牌不匹配（该地址属于实例「公司 GitLab」）' }` —— 文案带实例名，便于用户发现「地址和 secret 配错实例了」 |
| W9 | 命中 + 验签通过 + `project=` 不匹配 | 既有行为不变：`401` + `'webhook 限定了项目 X，但事件来自项目 Y'`（这是叠在实例校验之后的第二道） |
| W10 | 非 `merge_request` 事件 | 既有行为：`200 {ok:true, ignored:true}`（但**要在验签通过之后**才判，避免无鉴权的信息泄漏） |

**状态码口径**：认证类失败（找不到实例 / secret 不对 / 没实例）用 4xx，让 GitLab 侧显示「失败」，用户能立刻发现地址贴错了（若回 200，GitLab 页面全绿，用户永远不知道）。业务忽略（关自动评审、非 MR 事件、action 不在 onActions）用 200 + `ignored`。

### 5.3 验签改动

```js
// gitlab/client.js 内（单实例 client 的职责不变，只是比较方式变了）
function verifyWebhook(req, body) {
  if (!webhookSecret) return { ok: false, error: '未配置该实例的平台 secret' };
  const url = parseUrlOf(req);
  const p = params.parseWebhookParams(url.search ? url.search.slice(1) : '');
  const got = p.token || String((req.headers && req.headers['x-gitlab-token']) || '');
  if (!secrets.sameSecret(got, webhookSecret)) return { ok: false, error: 'webhook 令牌不匹配' };
  ...
}
```
- 恒定时间比较是**硬要求**（P0-4 的 A secret 打 B 地址 / 也防止计时侧信道）。`sameSecret` 里长度不等直接 `false`，不要为「补齐长度」引入额外分支。
- `p.token` 长度上限 256 已由 `webhookParams` 保证（超长视为没填）。
- `ev` 增加 `instanceId` 字段（由 gateway 注入，不由 body 决定）——**绝不允许用请求体里的 `project.id` 之类反推实例**。

### 5.4 `autoReview` 取值来源

webhook 段的每一处 `(config.gitlab && config.gitlab.autoReview)` 都改成 `instance.autoReview`（且已经过 `backlink.onOff(explain, true)` 归一）。回链基址：`instance.publicBaseUrl || config.gitlab.publicBaseUrl || originOf(req)`。

### 5.5 gateway 必须能当旧 `gitlab` 对象的替身（保证中间提交可启动）

分期改 10 多个调用点时，最怕「改到一半服务起不来 / 老路径静默走错实例」。因此 **gateway 同时实现单实例 client 的全部方法**，语义是「按默认解析规则取一个 client」：

```js
// gateway 上的转发方法（全部等价于 forInstance(resolveForRequest('').instance.id) 再调同名方法）
configured() / baseUrl / listProjects / listMRs / getMR / getMRDiff / getProject
postMRNote / editMRNote / deleteMRNote / updateMRDescription / verifyWebhook / idempotencyKey
// resolveForRequest('') 的规则（与 webhook 同口径，不猜实例）：
//   0 个启用实例 → { ok:false, status:502, code:'NO_INSTANCE' }
//   恰好 1 个    → 用它
//   ≥2 个        → { ok:false, status:400, code:'INSTANCE_REQUIRED' }
// 转发方法在 !ok 时抛错（错误信息即 code 对应文案）—— 所以「没传实例又不只有一个实例」不会被静默落到某个实例上。
```

这样每个任务提交后服务都能启动、老路径行为不变，改完一个调用点就少一个「未实例化」的点，工程师可以按 T05→T09 分批提交。


---

## 6. 接口清单

统一约定：所有响应 `Content-Type: application/json; charset=utf-8`；失败一律 `{ ok:false, code, error }`（`error` 是给人看的完整句子，前端直接显示）；成功一律 `{ ok:true, ... }`。`code` 是机器码（见 §11.2）。

### 6.1 实例管理（新增）

| # | 方法 & 路径 | 角色 | 入参 | 返回 | 错误 |
|---|---|---|---|---|---|
| A1 | `GET /api/gitlab/instances` | viewer | — | `{ ok, instances:[dto], instanceCount, enabledCount, legacyAddressAllowed, defaultPublicBaseUrl }` | 500 `INSTANCE_STORE_FAILED`（读不到存储：`'读取 GitLab 实例失败：<原因>'`） |
| A2 | `POST /api/gitlab/instances/save` | developer | `{ id?, name?, baseUrl?, token?, webhookSecret?, publicBaseUrl?, autoReview?, enabled? }` | `{ ok, instance:dto, warnings:[] }` | 400 `INSTANCE_NAME_REQUIRED` / `INSTANCE_BASEURL_INVALID` / `INSTANCE_TOKEN_REQUIRED`；**400 `INSTANCE_PRESET_NOT_TEAM`** / **404 `INSTANCE_PRESET_NOT_FOUND`**（§6.1-C）；404 `INSTANCE_NOT_FOUND`；500 `INSTANCE_SAVE_FAILED` |
| A3 | `POST /api/gitlab/instances/delete` | developer | `{ id }` | `{ ok, id }` | 404 `INSTANCE_NOT_FOUND`；500 `INSTANCE_SAVE_FAILED` |
| A4 | `POST /api/gitlab/instances/test` | developer | `{ id }` | `{ ok, instance:dto, state, message, identity:{ username, name, version } }` | 404；502 `INSTANCE_UNREACHABLE` / `INSTANCE_TOKEN_INVALID`（也回 `{ok:false}` 并用 `state` 区分） |
| A5 | `POST /api/gitlab/instances/regenerate-secret` | developer | `{ id }` | `{ ok, instance:dto, webhookUrl }` | 404；500 |
| A6 | `POST /api/gitlab/instances/reveal-secret` | developer | `{ id }` | `{ ok, secret, expiresIn:30 }` + 写审计 | 404；500 `INSTANCE_STORE_FAILED`；429（同一实例 10 秒内重复点击 → `'显示太频繁，请 10 秒后再试'`） |
| A7 | `GET /api/gitlab/instances/webhook-url?id=<id>` | viewer | `?id=` | `{ ok, url, instanceId, legacyAllowed, warnings:[] }` | 404 |
| A8 | `GET /api/gitlab/instances/audit?id=<id>&limit=20` | owner | `?id=&limit=` | `{ ok, records:[{at, by, action}] }` | 403（viewer/admin 都不可读，仅 owner） |

**实例 DTO（A1 里 `instances[]` 的每一项，也是 A2/A4/A5 返回的 `instance`）**

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` / `name` / `baseUrl` / `publicBaseUrl` / `enabled` | string/bool | 原样 |
| `tokenMasked` / `secretMasked` | string | `mask()` 结果（前 4 + `***`） |
| `tokenConfigured` / `secretConfigured` | bool | 是否已配置（空串 = false） |
| `tokenUpdatedAt` | string\|null | 用于「最近更新时间」与「留空未改」的反向验证 |
| `autoReview` | object | `{ preset, mode, explain, onActions }` |
| `presetInvalid` | `''` \| `'personal'` \| `'missing'` | 服务端计算，见 §6.1-C / §8 F4 |
| `presetStatus` | object | `{ state, error, missing:[{id,kind,label}] }`；`state` = `ok`\|`missing`\|`personal`\|`empty`（`personal` 只可能来自历史遗留数据） |
| `status` | object | `{ state, message, at }` |
| `webhookUrl` | string | 完整地址，含 `?gl=<id>`（不是密钥，viewer 也可见） |
| `warnings` | string[] | 保存时算出的提醒（A1 里按当前状态重算，通常为空） |
| `rev` / `createdAt` / `updatedAt` / `createdBy` | — | 原样 |
| **不包含** | — | `token`、`webhookSecret`、`projectOverrides` 之外的任何内部字段 |

**A2 的字段语义（这是整份设计里最容易做错的一段，逐字实现）**

| 字段 | 缺省（不传 / `undefined`） | 传空串 `''` | 传值 |
|---|---|---|---|
| `name` | 更新时保留原值；新增时报 `INSTANCE_NAME_REQUIRED` | 同缺省（视为未填） | 覆盖 |
| `baseUrl` | 同上（新增报 `INSTANCE_BASEURL_INVALID`） | 同上 | 校验后覆盖 |
| `token` | **不修改** | **不修改**（≠ 清空！这是 PRD 6.1 的硬要求） | 覆盖，并更新 `tokenUpdatedAt` |
| `webhookSecret` | **不修改** | 不修改 | 覆盖（保留给 API/脚本；界面上只提供「重新生成」） |
| `publicBaseUrl` | 不修改 | **清空**（回落到 config / origin） | 覆盖 |
| `autoReview.preset` | 不修改 | **清空**（改为按 mode 跑，`presetInvalid` 一并置 `''`） | 必须是**存在且 `scope === 'team'`** 的组合，否则 **4xx 拒绝**（见 §6.1-C）；通过后覆盖，并重算 `presetInvalid`（team 且引用有效 → `''`，team 但模型/agent 失效 → `'missing'`） |
| `autoReview.mode` | 不修改 | 视为 `'single'` | `'single'`/`'parallel'` 之外 → 400 `INSTANCE_BAD_MODE` |
| `autoReview.explain` | 不修改 | 视为 `true`（沿用 `asBool` 口径） | `asBool` 归一 |
| `autoReview.onActions` | 不修改 | 视为默认三项 | 只留 open/update/reopen 的交集，空则默认 |
| `enabled` | 不修改 | — | 布尔 |
| `presetInvalid` | 客户端**不可写**（传了也忽略） | 同 | 同 —— 这个字段只由服务端算 |

> **两套语义并存且相反**：`token/webhookSecret` 空串 = 不改；`publicBaseUrl/autoReview.preset` 空串 = 清空。**不要写一个通用 merge 函数**，逐个字段显式判断。

**A2 的 `warnings`（200 也要回，供前端在卡片上显示）**

| 场景 | warning 文案 |
|---|---|
| 地址与另一实例相同 | `已有一个实例用同一个 GitLab 地址「<名称>」：两个实例会各自用不同的令牌与 secret，请确认这就是你要的。`（Q1：**允许保存**） |
| 名称与另一实例相同 | `实例名称「<名称>」已被占用，列表里会出现两个同名卡片（不影响功能）。` |
| 组合已选且 `mode` 也显式传了 | `已指定评审组合，mode 不再生效（与平台既有口径一致）。` |
| 组合属于 team 但引用失效 | 保存**仍成功**（否则用户连名字都改不了），warning：`组合「<名称>」已失效：<缺失的模型/agent 名单>。自动评审会无法按预期执行。`，同时 `presetInvalid='missing'` |

> 「选了 personal 组合」**不再是 warning，而是拒绝**（§6.1-C）。这一行被删除是有意的：留着 warning 就等于「静默接受」。

> **`presetInvalid` 的重算时机**（容易写错）：只有「本次请求显式传了非空的 `autoReview.preset`」时才重算。只改名字/地址/令牌的保存**不得**重算 —— 否则一个带 `presetInvalid:'personal'` 的历史实例会因为「改了名字」而把标记洗掉（用户看到红色消失，以为已修好，实际组合还是 personal）。反之，传空串（清空组合）时必须把它复位成 `''`。

#### 6.1-C 组合只能是 team 组合（个人拍板，作废 PRD D1 / P0-6）

**口径**：GitLab 实例的 `autoReview.preset` 只允许 `scope === 'team'` 的组合。personal 组合**不出现在下拉里**，也**不被接口接受**。

| 面 | 规则（逐条可断言） |
|---|---|
| 前端下拉 | 数据源 = `state.presets.filter(p => p.scope === 'team')`。personal 组合一个都不出现（不是置灰，是**不出现**）。 |
| 后端 `save`（**硬闸门**） | `autoReview.preset` 非空时：<br>① 用 `presets.get(id)`（**不过可见性过滤**，避免「别人的 personal 组合」被当成「不存在」而给出误导文案）取记录；取不到 → **404 `INSTANCE_PRESET_NOT_FOUND`**，文案：`找不到这个评审组合（id=<id>）：它可能已被删除，请重新选择。`<br>② 取到了但 `scope !== 'team'` → **400 `INSTANCE_PRESET_NOT_TEAM`**，文案：`只能用团队组合：组合「<名称>」是个人组合，GitLab 自动评审不会用它。请到「评审组合」里把它改为团队可见，或另选一个团队组合。`<br>③ 通过 → 落盘 + 重算 `presetInvalid`。<br>**不允许**「200 + warning 静默接受」，也不允许把 personal **自动改指**到别的组合或清空（那是替用户做决定）。 |
| `warnings` 里不再有 personal | 见上表 |
| MR 页换组合入口 | 同样只列 team；若该实例当前 `presetInvalid === 'personal'`，chip 显示该异常并可一键跳到修复（选一个 team 组合）。 |
| 空态（一个 team 组合都没有） | 下拉 `disabled` + `<option>还没有团队组合</option>` + 一行链接「去「评审组合」新建一个团队组合」（`openPresetManager({view:'list', create:true})`）。此时 `autoReview.preset` 保持原值不动（**不**因下拉为空而清空），保存时若用户没动组合则不发 `autoReview.preset` 字段 ⇒ 不触发本节的校验。 |
| 无组合是合法状态 | `autoReview.preset === ''` 依然合法，语义 = 按实例的 `mode`（single/parallel）跑。本期**不**强制必须选组合。 |
| 权限 | 不变：owner/admin/developer 可改，viewer 只读（`reveal` 同前）。 |
| P0-6 作废 | 「personal 组合仅自己触发生效」的提示、「自动触发用不到 personal 组合时在 MR 评论里写明原因」的兜底**都不做**——因为选不了。**唯一保留**的是**历史遗留数据**（§8 F4）：迁移过来的 personal 组合必须可见地坏掉，不能静默降级。 |

### 6.2 既有接口的实例化（改，不新增语义）

| 接口 | 改法 |
|---|---|
| `GET /api/gitlab/status` | 保留全部旧字段（老前端不炸），新增 `instances` 摘要 `[{id,name,baseUrl}]`、`instanceCount`、`enabledCount`；`configured` 语义改为「启用实例 ≥1」；`baseUrl` 改为「恰好一个实例时它的地址，否则空串」；`autoReview` 改为「恰好一个实例时它的组合，否则默认值」（只读回显用途） |
| `GET /api/gitlab/projects?search=&instanceId=` | `instanceId` 缺省：0 实例 → 502 `NO_INSTANCE`；1 实例 → 用它；多实例 → 400 `INSTANCE_REQUIRED`（前端总会传） |
| `GET /api/gitlab/mrs?projectId=&instanceId=` | 同上 |
| `POST /api/gitlab/import` | body 加 `instanceId`；缺省按上面同一规则解析；`mr.instanceId` 写入产物；返回体加 `instanceId` |
| `POST /api/gitlab/open` | 不需要新入参：实例从 `store.mr.instanceId` 取（这是权威来源）。实例已被删 → 不报错，照常返回产物与 diff（diff 拉不到就返回空 diff，既有 catch 已覆盖），响应加 `{ instanceMissing:true, instanceName:'（已删除）' }` |
| `POST /api/gitlab/push` | 同上，实例从 `store.mr.instanceId` 取；实例已删 → 502 `INSTANCE_NOT_FOUND` + `'这个 MR 所属的 GitLab 实例已被删除，无法回写评论（历史评审仍可查看）'` |
| `GET /api/gitlab/badge-template?instanceId=` | 缺省按 §6.2 同一规则；`webhookUrl` 带 `?gl=<id>`；`serviceUrl` 用该实例 `baseUrl` |
| `POST /api/webhook/gitlab/review-done` | 未变（只吃 `key`，实例从产物里取） |

### 6.3 角色权限（`ROUTE_PERMS` 新增，缺省是 viewer，必须逐条登记）

```js
'GET /api/gitlab/instances': 'viewer',
'GET /api/gitlab/instances/webhook-url': 'viewer',
'POST /api/gitlab/instances/save': 'developer',
'POST /api/gitlab/instances/delete': 'developer',
'POST /api/gitlab/instances/test': 'developer',
'POST /api/gitlab/instances/regenerate-secret': 'developer',
'POST /api/gitlab/instances/reveal-secret': 'developer',
'GET /api/gitlab/instances/audit': 'owner'
```
越权 → 既有 `authGate` 统一 `403` `'权限不足：该操作至少需要「开发者」角色（当前：只读访客）'`（PRD 6.8 要求「接口侧也拒绝」，这条路径已经满足，不另写）。

---

## 7. 前端结构

### 7.1 区块划分（`index.html`）

```
#gitlabMask > .modal.wide
  h3「GitLab Merge Request」
  ────────── 新增 ↓ ──────────
  #glInstPanel.gl-inst-panel
    .gl-inst-head    「已接入的 GitLab」 + 计数 + [＋ 新增 GitLab]（viewer 时按钮 disabled + title 说明）
    #glInstRoNote    viewer 专用一行：「需要开发者及以上权限才能修改」
    #glInstList      .gl-inst 卡片 × N
    #glInstEmpty     空态：「还没有接入 GitLab」+「新增 GitLab」+「没有 GitLab 也能用个人模式评审」
  ────────── 既有 ↓（原样） ──────────
  #gitlabStatus / #gitlabSearchRow / #glProjects / #glMrsWrap / #glBacklink / .modal-actions
```
MR 工具条（`reviewBar` 第一行）：在 `#mrBadge` 后新增 `<span id="mrInstanceChip" class="chip">`，文案 `实例：公司 GitLab · 组合：严格评审`；点击 → 打开 `#gitlabMask` 并展开对应卡片。

### 7.2 渲染函数（命名建议，全部挂在 `app.js` 尾部独立区段）

| 函数 | 职责 |
|---|---|
| `async function loadInstances(force)` | `GET /api/gitlab/instances` → `state.glInstances`；失败写 `state.glInstancesError`（面板顶部红条，**不能静默**） |
| `function instanceCardHtml(one, opts)` | 单张卡片 HTML（折叠态）。`opts = { readonly, expanded, presets }` |
| `function instanceExpandedHtml(one, presets)` | 展开态（编辑表单） |
| `function bindInstancePanel(root)` | 事件委托：`data-gl-inst-*` 一套（`-expand`/`-save`/`-cancel`/`-delete`/`-test`/`-regen`/`-reveal`/`-copy`/`-preset`） |
| `async function saveInstance(id)` | 收集表单 → `POST .../save`；**token 输入框的 `value` 为空时不放进 body** |
| `function confirmRegenerate(one)` / `async function doRegenerate(one)` | 二次确认（三段文案见 §7.5）→ 成功后把新 `webhookUrl` 高亮 + 提示「旧地址已立即失效」 |
| `async function revealSecretOnce(one)` | `POST .../reveal-secret` → 写入 `state.glSecret = { id, value, until: Date.now()+30000 }` → 30 秒后 `clearSecret()` 并重渲染（显示回掩码） |
| `async function testInstance(one)` | `POST .../test` → 卡片状态点 + 一句结论 |
| `function instanceWebhookUrl(one)` | 前端拼：`one.webhookUrl`（后端已给完整地址，含 `gl`） |
| `function presetOptionsHtml(list, selectedId)` | **从 `renderPresetPicker` 里抽出来的纯函数**（团队在前、我的在后，personal 后缀「仅自己触发生效」——这是「说明/检查」生成确认窗的**既有**行为，`renderPresetPicker` 原样保留，**不要动它**）；实例卡片另用 `presetTeamOptionsHtml(list, selectedId)`（或 `opts.teamOnly`）——实例下拉**只列 team**，见 §6.1-C |
| `function renderMrInstanceChip()` | 按 `state.mr` 渲染工具条信息位 |
| `function presetInvalidBanner(one)` | `presetInvalid` 非空时卡片上的红条：`personal` → `该组合是个人组合，团队模式下不可用，请改选团队组合`；`missing` → 缺失名单 + 去修复 |

**状态缓存放哪**：`state.glInstances`（内存，面板打开时 `loadInstances()` 拉一次）；`state.glInstanceEditing = ''`（展开中的 id）；`state.glSecret = null`（**唯一允许短暂持有明文的位置**，只存内存，不写 localStorage、不进 URL、日志不打）。**不要**把实例列表塞进 `settingsCache`。

### 7.3 复用边界

| 复用 | 不复用 |
|---|---|
| `loadPresets()`（已有 `state.presets` 缓存 + 错误处理） | `renderPresetPicker()` —— 它绑定固定 element id 与 `state.genPresetId/fndPresetId`，实例卡片用会互相踩。⇒ 抽 `presetOptionsHtml()` 共用 |
| `presetIssueCount()/presetIssues()`、`presetSumText()` 之类的既有判断函数 | `openCostModal` / `seedDefaultPreset` —— 与实例无关 |
| `webhookGenHtml/bindWebhookGen`（按仓库参数生成器） | 改造：`webhookGenHtml(t)` 的 `data-base` 改为实例地址；新增一行**只读** `gl` 展示（`<code>gl=gli_xxx</code>` + 灰字「实例标识，请勿删除」），生成器拼 URL 时把 `gl` 作为第一个参数且不可取消勾选 |
| `esc / toast / openModal / closeModal / copyButtons` | — |
| `applyReadonlyGuest()` 口径 | **不改**：只读访客（未登录深链）仍然看不到 GitLab 入口（`btnGitlab` 在 `READONLY_HIDDEN` 里）；viewer 的只读靠 `instanceCardHtml({readonly:true})` 自己控制 `disabled`，**不得**去动 `applyReadonlyGuest` 的「非只读只揭开自己藏过的」逻辑（v2.22.0 踩过） |

### 7.4 形态矩阵落地（对应 PRD 5.4，每条都要能在用例里点到）

| 形态 | 前端必须成立的实现点 |
|---|---|
| 常态（折叠） | 卡片不展开就能看到：名称、状态点、地址（`white-space:normal; word-break:break-all`，不截断）、组合名（失效或 `presetInvalid` 非空则标红 + `title` 带原因）、「自动评审」开关、「复制 Webhook 地址」 |
| 放大态（展开） | 令牌框 `placeholder='留空表示不修改'`、`value=''`；secret 行只有掩码 + 「重新生成」+ 「显示」；组合下拉**只列 team**（无 team 组合 → `disabled` + `去「评审组合」新建一个团队组合`）；地址完整可全选；「取消」丢弃本地改动并回到折叠 |
| 窄屏 ≤900px | `.gl-inst { grid-template-columns: 1fr }`；按钮行 `flex-wrap: wrap`；地址 `word-break: break-all`；**「复制」与「删除」不允许 `display:none`**（只换行） |
| 空态 | `#glInstEmpty` 出现，三件套：标题 + 主按钮 + 「没有 GitLab 也能用个人模式评审」；不出现空白列表、不出现报错 |
| 错误态 | 错误写在**卡片上**：`status.state = token_invalid` → 红点 + 「令牌无效或权限不足：请更新访问令牌」；`unreachable` → 「地址不通：检查 GitLab 地址与网络」；`presetInvalid='missing'` → 组合行红字 + 「点这里去修复」（跳 `openPresetManager`）；`presetInvalid='personal'` → 红字 `该组合是个人组合，团队模式下不可用，请改选团队组合` + 点一下展开该卡片并聚焦组合下拉 |
| 多实例态 | 每张卡片独立地址；面板顶部若 `!legacyAddressAllowed` 显示一行提示：「已接入 N 个 GitLab：Webhook 地址必须带实例标识，老的不带标识的地址会被拒绝（400）」 |
| 只读态（viewer） | 所有 `input/select/button` `disabled` + `title='需要开发者及以上权限才能修改'`；顶部一行说明；**不出现「点了才 403」** |

### 7.5 三处二次确认的文案（前端写死，QA 直接断言关键词）

| 动作 | 文案要点（必须出现的关键词） |
|---|---|
| 重新生成 secret | ①「旧地址立即失效」②「需要去 GitLab 项目 → 设置 → Webhook 换成新地址」③「换之前这段时间的 MR 事件会被拒绝」 |
| 删除实例 | ①「这个 GitLab 上的自动评审会停止」②「该实例的 Webhook 地址立即失效」③「历史评审记录与 MR 上已有的评论**会保留、可继续查看**，但不再更新」 |
| 换组合（MR 页与面板同一份数据） | 「这会改变这个 GitLab 上**所有** MR 的自动评审组合」（D2，不提供「仅本次」）。下拉**只列团队组合**；保存被拒时直接显示接口文案（`只能用团队组合…`），不要前端先弹错 |

---

## 8. 失败与降级（用户可见行为逐条）

| # | 场景 | 用户看到什么 |
|---|---|---|
| F1 | 存储写失败（磁盘只读/无权限/meta 抛错） | 接口 500 `INSTANCE_SAVE_FAILED`，卡片保留用户输入，红字：`保存失败：配置没有写入磁盘（<原因>）。请检查数据目录权限后重试。` **绝不出现「保存成功」**（P0-13） |
| F2 | 读不到实例列表 | 面板顶部红条：`读取 GitLab 实例失败：<原因>（重试）`，不显示空态（否则用户会以为自己的实例没了） |
| F3 | 组合被删除 / 模型或 agent 失效（team 组合） | 卡片组合行红字 + 具体缺失名单（`presetInvalid='missing'`）；自动评审**照常入队但会失败**，MR 评论写明：`本次未按预期评审：评审组合「X」已失效（缺少：glm-4 — 模型已删除）。请在「GitLab 集成」面板把该实例的组合换成可用的团队组合。` |
| **F4** | **选了 / 存了 personal 组合（新增口径，作废 P0-6）** | 分两种情形，行为不同：<br>**① 新选择（保存时）**：**接口直接拒绝**，`400 INSTANCE_PRESET_NOT_TEAM`，实例**不落盘**，卡片红字显示：`只能用团队组合：组合「X」是个人组合，GitLab 自动评审不会用它。请到「评审组合」里把它改为团队可见，或另选一个团队组合。`（不允许 200+warning）<br>**② 历史遗留（迁移自 config.yaml）**：`autoReview.preset` 原值保留 + `presetInvalid='personal'`；卡片红色常驻显示：`该组合是个人组合，团队模式下不可用，请改选团队组合`（可一键跳到组合下拉）；该实例的自动评审**不按该组合跑**（也**不**悄悄改按 mode 跑），MR 评论（`kind:'failed'`）写：`本次未按预期评审：实例配置的组合「X」是个人组合，团队模式下不可用。请在「GitLab 集成」面板把该实例的组合改选为团队组合。`，webhook 返回 `200 {ok:false, code:'INSTANCE_PRESET_NOT_TEAM'}` |
| F5 | 触发时实例的令牌失效（401/403） | ①实例 `status.state='token_invalid'` ②MR 评论：`本次未完成评审：该 GitLab 实例的访问令牌无效或权限不足。请在「GitLab 集成」面板更新访问令牌后重新推送代码。` ③webhook 响应 `502 { code:'INSTANCE_TOKEN_INVALID' }` |
| F6 | 实例被删但任务还在跑 | 任务照常跑完（产物已生成，不依赖实例）；收尾写评论时找不到实例 → 跳过，`runlog` 记 warn `实例 <id> 已被删除，跳过评论回写`；产物保留可查（Q2）；前端打开显示「实例：已删除（只读）」，回写按钮禁用 |
| F7 | 多实例下老地址被拒 | 400 + 列出实例名 + 「去哪里复制」（§5.2 W5）。GitLab 侧 Webhook 页面显示 `400`，用户点「测试」能看到这段中文 |
| F8 | 地址被手工改坏（`gl` 非法） | 404 + 文案同 W1；面板侧「复制地址」永远给出完整正确地址 |
| F9 | 同一 MR 在 A、B 两实例上编号相同 | 各自独立产物 key、独立 `mrNote` id、独立幂等键：**产物内容、评论、任务进度三条都不串**（P0-9） |
| F10 | `enabled=false` 的实例收到事件 | 200 + `ignored:true` + `reason:'该实例已关闭自动评审（面板里可以打开）'`；GitLab 页面显示成功（这是 PRD P1-4 明确要的「安静忽略」） |

---

## 9. 明确不改动的部分（防止顺手重构）

| # | 保持原样 | 原因 |
|---|---|---|
| N-1 | Webhook URL 上按仓库参数的**语义与优先级**：`skipDirs / skipNonCode / autoCritic / flowchart / journey / project / token` | D6。本期只在最前面加 `gl`；`gl` 不参与 `hasAny`、不参与 `summaryOf` |
| N-2 | 「`?token=` 优先于 `X-Gitlab-Token`」 | 既有口径，PRD 未要求改 |
| N-3 | `single/parallel` 的**推导**（`presets.deriveMode`）、组合展开/截断（说明前 3）、仲裁 | 与实例无关 |
| N-4 | 深链 `#/review/<16hex>`、MR 描述区块 `<!-- argus:begin/end -->`、评论「第 N 次更新」与「删旧建新」 | 用户已验收的行为 |
| N-5 | 产物 store 结构（除新增 `mr.instanceId` 一个字段） | 报告中心/归档/评测台/版本快照全依赖它 |
| N-6 | 只读访客（guest）白名单与 `applyReadonlyGuest` 的显隐口径 | v2.22.0 修过，改动风险高 |
| N-7 | 本地仓库（非 MR）整条评审链路 | 与本期无关 |
| N-8 | `mrNoteStore` 内部「删旧建新 → 失败退回编辑」策略 | 只改 id 与 client 来源 |
| N-9 | `webhookClaim` 的 `rich` 接管逻辑 | 只改 `idem` 的串 |
| N-10 | `config.yaml` 的解析器与 `gitlab:` 段结构 | 迁移只读不写（M4） |

---

## 10. 类图（概要，完整版见 `docs/class-diagram-gitlab-multi.mermaid`）

```mermaid
classDiagram
    class GitlabInstanceStore {
        +COLLECTION string
        +warmup() Promise
        +list() Promise~Instance[]~
        +get(id) Promise~Instance|null~
        +listDtos(user, ctx) Promise~Dto[]~
        +save(input, actor) Promise~{instance, warnings}~
        +remove(id) Promise~{removed,id}~
        +regenerateSecret(id) Promise~Instance~
        +revealSecret(id, actor) Promise~{secret}~
        +setStatus(id, state, message) Promise
        +idsSync() string[]
        +legacyFallbackAllowed(instanceId) boolean
        -_ensureSeeded() Promise
        -toDto(record, ctx) Dto
    }
    class Gateway {
        +forInstance(id) Client
        +resolveForWebhook(req) RouteResult
        +resolveForRequest(idOrEmpty) {ok, client, instance}
        +instanceCount() int
        +idempotencyKey(ev) string
        +backlinkBase(instance) string
    }
    class Client {
        +configured() bool
        +baseUrl string
        +verifyWebhook(req, body)
        +testConnection() Promise
        +getMRDiff(projectId, iid)
        +postMRNote / editMRNote / deleteMRNote
        +updateMRDescription(projectId, iid, desc)
    }
    class Identity {
        <<pure>>
        +mrRepoId(instanceId, projectId, iid) string
        +mrRepoIdLegacy(projectId, iid) string
        +parseRepoId(repo) object
        +mrIdentityOf(mr) string
        +mrMatches(identity, mr) bool
    }
    class Secrets {
        <<pure>>
        +mask(v) string
        +newSecret() string
        +sameSecret(a,b) bool
        +webhookUrl(base, instanceId, params) string
    }
    class MrNoteStore {
        +upsert(instanceId, projectId, iid, body)
        +read(instanceId, projectId, iid)
        +idOf(instanceId, projectId, iid) string
    }
    class MrStoreLocator {
        +mrRepoId(instanceId, projectId, iid)
        +findMrEntry(repo, base, target)
        +findMrStore(repo, base, target)
    }
    GitlabInstanceStore --> Secrets : 掩码/生成
    GitlabInstanceStore --> Identity : 生成 id
    Gateway --> GitlabInstanceStore : 读实例
    Gateway --> Client : 构造并缓存 id:rev
    Gateway --> Secrets : 恒定时间比较
    MrNoteStore --> Gateway : resolveClient(instanceId)
    MrStoreLocator --> Identity : 解析/回落
    MrStoreLocator --> GitlabInstanceStore : legacyFallbackAllowed
```

---

## 11. 共享约定（跨文件必须逐字一致）

### 11.1 常量与格式

| 名称 | 值 / 规则 | 定义在哪 |
|---|---|---|
| `INSTANCE_ID_RE` | `/^gli_[0-9a-f]{8}$/` | `gitlab/identity.js`（**只此一处**，其它文件 `require` 它） |
| `INSTANCE_PREFIX` | `'gli_'` | 同上 |
| `MR_PREFIX` | `'gitlab-mr:'`（与既有完全一致） | 同上 |
| `COLLECTION` | `'gitlabInstance'` | `storage/gitlabInstanceStore.js` 导出 |
| `META_COLLECTION` | `'gitlabMeta'`，播种标记 id `'config-import'` | 同上 |
| `AUDIT_COLLECTION` | `'gitlabSecretReveal'` | 同上 |
| `SECRET_REVEAL_MS` | `30000` | `gitlab/secrets.js` 导出，前端 `app.js` 里也有一个同名常量（值必须 30000，用注释互相指认） |
| `NAME_MAX` | `40` | `gitlabInstanceStore.js` |
| `WEBHOOK_PARAM` | `'gl'` | `gitlab/webhookParams.js` 导出，gateway 引用 |
| `PRESET_MODE.DEFAULT` | `'single'` | 沿用 `core/presets` |
| `MAX_NAME_LEN`（实例名）/ 组合名上限 `40` | 一致 | — |

### 11.2 错误码（机器码，前端按 code 决定跳哪里；`error` 另给中文）

| code | HTTP | 文案（`error` 全文，中英标点统一用中文标点） |
|---|---|---|
| `INSTANCE_NOT_FOUND` | 404 | `找不到这个 GitLab 实例：它可能已被删除，请刷新面板。` |
| `INSTANCE_REQUIRED` | 400 | 见 §5.2 W5（Webhook）/ `当前有多套 GitLab 接入，请先选择要操作哪一个实例。`（REST） |
| `NO_INSTANCE` | 502 | `还没有接入任何 GitLab 实例：请先在「GitLab 集成」面板新增一个。` |
| `INSTANCE_AUTOREVIEW_OFF` | 200 | `该实例已关闭自动评审（面板里可以打开）。` |
| `INSTANCE_SECRET_EMPTY` | 401 | `该实例的平台 secret 为空：请到面板点「重新生成」后再把新地址贴到 GitLab。` |
| `WEBHOOK_BAD_SECRET` | 401 | `webhook 令牌不匹配（该地址属于实例「<名称>」）。` |
| `INSTANCE_NAME_REQUIRED` | 400 | `请填写实例名称（1~40 字）。` |
| `INSTANCE_BASEURL_INVALID` | 400 | `GitLab 地址要以 http:// 或 https:// 开头，例如 http://gitlab.example.com:8929。` |
| `INSTANCE_TOKEN_REQUIRED` | 400 | `请填写访问令牌（在 GitLab 的「用户设置 → 访问令牌」里创建，需要 api 权限）。` |
| `INSTANCE_BAD_MODE` | 400 | `mode 只能是 single 或 parallel。` |
| `INSTANCE_SAVE_FAILED` | 500 | `保存失败：配置没有写入磁盘（<原因>）。请检查数据目录权限后重试。` |
| `INSTANCE_STORE_FAILED` | 500 | `读取 GitLab 实例失败：<原因>` |
| `INSTANCE_UNREACHABLE` | 502 | `地址不通：连不上 <baseUrl>（<原因>）。请检查地址与网络。` |
| `INSTANCE_TOKEN_INVALID` | 502 | `令牌无效或权限不足：GitLab 返回 <状态码>。请检查访问令牌是否有 api 权限、是否过期。` |
| `INSTANCE_DELETED` | 200/502 | `这个 MR 所属的 GitLab 实例已被删除，无法回写评论（历史评审仍可查看）。` |
| **`INSTANCE_PRESET_NOT_TEAM`** | **400**（保存）/ **200**（触发，`ok:false`） | 保存：`只能用团队组合：组合「<名称>」是个人组合，GitLab 自动评审不会用它。请到「评审组合」里把它改为团队可见，或另选一个团队组合。`<br>触发（历史遗留）：`本次未按预期评审：实例配置的组合「<名称>」是个人组合，团队模式下不可用。请在「GitLab 集成」面板把该实例的组合改选为团队组合。` |
| **`INSTANCE_PRESET_NOT_FOUND`** | **404** | `找不到这个评审组合（id=<id>）：它可能已被删除，请重新选择。` |
| 既有 `ProjectMismatch` 等 | 401 | 不变 |

### 11.3 文案口径（必须逐字使用的短句）

| 场景 | 短句 |
|---|---|
| 令牌输入框 | `留空表示不修改` |
| 组合下拉数据源 | 只有 team 组合（**personal 一律不出现**；PRD D1 的「仅自己触发生效」后缀已作废，不要再写进代码） |
| 保存被拒（选了 personal） | `只能用团队组合` |
| 历史遗留 personal（卡片红色常驻） | `该组合是个人组合，团队模式下不可用，请改选团队组合` |
| 无 team 组合时下拉旁 | `去「评审组合」新建一个团队组合` |
| 换组合确认 | `这会改变这个 GitLab 上所有 MR 的自动评审组合` |
| secret 重新生成 | `旧地址立即失效` / `不设宽限期` |
| 删除实例 | `历史评审记录与 MR 上已有的评论会保留、可继续查看，但不再更新` |
| 实例标识提示 | `实例标识，请勿删除` |
| 只读态 | `需要开发者及以上权限才能修改` |
| 空态 | `还没有接入 GitLab` / `没有 GitLab 也能用个人模式评审` |

### 11.4 三条工程纪律（写进 PR，评审必看）

1. **`app/src` 里任何新的空 catch 都必须在 catch 体内写 `/* silent-ok: 原因 */`**（守卫 3 会拦；基线棘轮不接受新增）。
2. **`api.js` 里不许出现 `.postMRNote(`**（既有用例守着）；写评论只能走 `mrNoteStore.upsert(...)`。
3. **所有实例响应必须过 `toDto`**；新增接口时如果写了 `json(res, 200, { instance: record })` 就是 P0-11 违规（有专门用例断言 DTO 里没有 `token`/`webhookSecret` 字段）。

---

## 12. 遗留与假设（不是「待确认」，是已按此实现的假设）

| # | 假设 |
|---|---|
| A-1 | 「启用实例」= `enabled !== false`。`enabled=false` 只影响**自动评审**（webhook），不影响面板手动导入 MR / 查看项目（手动操作不受「自动评审开关」限制）。 |
| A-2 | `publicBaseUrl` 是实例级字段（允许每个 GitLab 用不同回链），空则回落 `config.gitlab.publicBaseUrl`，再空则用请求 `origin`。 |
| A-3 | 「测试连接」用 `GET /api/v4/user`（拿 `username/name`）判定连通与令牌有效性；`GET /api/v4/version` 需要 admin 权限，403 时不显示版本、**不判失败**。 |
| A-4 | 实例顺序：`name` 升序（同名前按 `createdAt` 升序）。**不引入排序字段**。 |
| A-5 | 删除实例不做 `enabled=false` 的软删除，直接删记录（Q2 只要求产物与评论保留）。 |
| A-6 | 一个实例可以同时被多个人编辑（无锁）；靠 `rev` 递增 + 每次保存重新读全量再合并，最后写入者覆盖同名字段（与 `presetStore` 同口径，零依赖下没有跨进程锁）。 |
| A-7 | 组合**只允许 team**：校验用 `presets.get(id)`（**不过 `visibleTo`**），这样「别人建的个人组合」会得到 `INSTANCE_PRESET_NOT_TEAM` 而不是 `NOT_FOUND`——文案才不会误导成「组合不存在」。这条与「listDtos 按可见性过滤」不冲突：下拉里本来就看不到，走到 4xx 的一定是手工构造的请求或历史数据。 |
| A-8 | 迁移期的 team 判定同样用 `presets.get(id)`（启动期没有登录用户，用 `visibleTo` 会把所有 personal 判成「不存在」，从而错标成 `missing` 而不是 `personal`）。 |
