# 多 GitLab 实例 —— 任务分解（工程师照此实现）

- 设计文档：`docs/design-gitlab-multi-instances.md`（下称「设计」，§ 编号指它）
- 任务总数 **16**：后端 T01–T10 + T15/T16，前端 T11–T14。**后端全部先做**（前端依赖接口形状）。
- **口径变更（优先于 PRD D1 / P0-6）**：GitLab 实例的组合**只允许 team 组合**，personal 一律不出现、也不被接受。落地在 **T15**（保存硬闸门）与 **T16**（历史遗留 personal 组合的可见降级）；T02/T07/T08/T10/T13 里对应的旧口径（「personal 只提示不拦」「触发时评论说明」）已改。
- 执行顺序：`T01 → T02 → T03 → T04 → T15 → T05 → T06 → T07 → T16 → T08 → T09 → T10 → T11 → T12 → T13 → T14`（T15 只依赖 T02；T16 依赖 T07+T15）
- 每条任务都写清「改哪个文件 / 改什么 / 完成判据」。完成判据是**可执行或可肉眼核对**的，不含主观判断。
- 优先级：P0 = 缺了功能不成立；P1 = 体验缺口。

---

## T01 共享约定层：身份串与密钥工具（P0）

| 项 | 内容 |
|---|---|
| 依赖 | 无 |
| 新增 | `app/src/gitlab/identity.js`、`app/src/gitlab/secrets.js`、`app/test/gitlab_identity_test.js` |
| 修改 | `docs/design-gitlab-multi-instances.md` §11 若有字段变动同步（本期视为冻结，不需改） |

**改什么**

1. `identity.js`：`PREFIX` / `INSTANCE_ID_RE` / `newInstanceId()` / `mrRepoId(instanceId, projectId, iid)` / `mrRepoIdLegacy(projectId, iid)` / `parseRepoId(repo)` / `isMrRepo(repo)` / `mrIdentityOf(mr)` / `mrMatches(identity, mr)`。签名与切分规则见设计 §4.2。**零 IO、零依赖**。
2. `secrets.js`：`mask()` / `newSecret()` / `sameSecret()` / `SECRET_REVEAL_MS` / `webhookUrl(baseUrlOrOrigin, instanceId, params)`。见设计 §3.4。
3. `gitlab_identity_test.js` 覆盖矩阵：
   - 生成：`mrRepoId('gli_3f2a91c4','18742','203')` → `gitlab-mr:gli_3f2a91c4:18742!203`；
   - 解析：新串 → `{instanceId:'gli_3f2a91c4',projectId:'18742',iid:'203',legacy:false}`；旧串 `gitlab-mr:7!3` → `{instanceId:'',...,legacy:true}`；`gitlab-mr:bad:1!1`、`gitlab-mr:1`、`abc` → `null`；
   - `mrRepoId('','1','1')` **抛错**（漏传必须有声）；
   - `sameSecret` 长度不等返回 false 且不抛；相等返回 true；空串 vs 空串返回 false；
   - `mask('glpat-jpHTI8Ne5')` → `'glpa***'`；`mask('')` → `''`；
   - `mrMatches` 的 5 行规则（设计 §4.4-④）逐条断言。

**完成判据**：`node app/test/gitlab_identity_test.js` 全绿；`grep -rn "gli_" app/src/` 只在 `identity.js` 命中（其它文件都用 `INSTANCE_PREFIX`）；`grep -rn "gitlab-mr:" app/src/` 只在 `identity.js` 与 `storage/artifactStore.js`（前缀判定）命中。

---

## T02 实例存储（P0）

| 项 | 内容 |
|---|---|
| 依赖 | T01 |
| 新增 | `app/src/storage/gitlabInstanceStore.js`、`app/test/gitlab_instance_store_test.js` |

**改什么**（接口形状见设计 §3、§6.1；与 `presetStore.js` 同构：每个方法 async、每次 `meta` 调用都 await）

1. `createGitlabInstanceStore({ meta, config, presets, now })` → `{ COLLECTION, warmup, list, get, idsSync, legacyFallbackAllowed, listDtos, save, remove, regenerateSecret, revealSecret, setStatus, toDto }`。
2. `save(input, actor)`：逐字段语义表（设计 §6.1「A2 的字段语义」）**逐行实现，不要写通用 merge**；校验顺序：name → baseUrl → token（仅新增）→ autoReview.mode → autoReview.preset → 落盘；`rev+1`；失败抛 `{code:'INSTANCE_SAVE_FAILED'}` 原文案。
   - **`autoReview.preset` 的 team-only 校验由 T15 落地**：本任务先写成「校验组合存在（`presets.get`，不过 `visibleTo`）并重算 `presetInvalid`」的骨架 + 一个 `assertTeamPreset(id)` 钩子（T15 填实现并在钩子里抛 4xx）。若不做 T15 就先跑，personal 组合会被收下 —— 这是本任务**唯一允许的中间态**，且不得进任何 release 分支。
3. `toDto(record, ctx)`：**唯一**产出实例 JSON 的地方，字段清单见设计 §6.1「实例 DTO」表（含 `presetInvalid`）；`ctx = { origin, presets }`（用于算 `webhookUrl` 与 `presetStatus`）。
4. 播种：`_ensureSeeded()` 按设计 §3.3 M1–M7（**含 M2b**：旧 config 的 personal 组合保留原值并标 `presetInvalid:'personal'`，组合查不到标 `'missing'`；判定用 `presets.get` 而非 `visibleTo`）；`warmup()` 暴露给自己与 `server.js`；`idsSync()` 返回缓存（`list()` 时刷新）。
5. `remove(id)` 只删实例记录（**不碰**产物/评论/webhookSeen，Q2）。
6. `revealSecret(id, actor)` 写 `gitlabSecretReveal` + `SECRET_REVEAL_MS`；不透出到日志。
7. 用例：CRUD；「token 传空串不改」；「publicBaseUrl 传空串清空」；「preset 传空串清空且 `presetInvalid` 复位」；播种幂等（连跑两次只有一条实例、标记只写一次）；**播种时 config 指向 personal 组合 → `presetInvalid==='personal'` 且 preset 原值未丢**；删光后再 `warmup()` **不再播种**；`toDto` 结果 `JSON.stringify` 后**不含** `token`/`webhookSecret`/明文 secret（白名单断言）；`meta.put` 抛错时 `save` 抛 `INSTANCE_SAVE_FAILED`。

**完成判据**：`node app/test/gitlab_instance_store_test.js` 全绿；`gitlabInstanceStore.js` 里没有任何 `console.log`；`toDto` 之外没有第二处拼实例响应对象。

---

## T15 组合只能选 team 组合：保存硬闸门（P0，口径变更）

| 项 | 内容 |
|---|---|
| 依赖 | T02 |
| 修改 | `app/src/storage/gitlabInstanceStore.js`（`assertTeamPreset` 钩子 + `save` 校验 + `presetInvalid` 重算）、`app/test/gitlab_instance_store_test.js` |
| 设计依据 | 设计 §6.1-C（判定表）、§11.2（错误码）、§12 A-7 |

**改什么**

1. 在 store 里实现 `assertTeamPreset(presetId)`（**供 `save` 同步调用**，异步则返回 Promise 并被 `save` await）：
   - `presets.get(presetId)`（**不是** `listVisible` / `resolve` —— 那两处带 `visibleTo`，会把「别人的个人组合」和「别人的团队组合」都判成不存在，文案就误导了）；
   - 取不到 → 抛 `{ status:404, code:'INSTANCE_PRESET_NOT_FOUND', error:'找不到这个评审组合（id=<id>）：它可能已被删除，请重新选择。' }`；
   - 取到但 `scope !== 'team'` → 抛 `{ status:400, code:'INSTANCE_PRESET_NOT_TEAM', error:'只能用团队组合：组合「<名称>」是个人组合，GitLab 自动评审不会用它。请到「评审组合」里把它改为团队可见，或另选一个团队组合。' }`；
   - 通过 → 返回记录本身（`save` 顺手用它算 `presetInvalid`）。
2. `save` 里把它插在 `autoReview.preset` 非空的分支上（**只在该字段被显式传入且非空时校验**：不传 = 不改，不校验；传空串 = 清空，不校验）。**校验必须在任何 `meta.put` 之前**——拒绝时实例一个字都不能变（`rev` 不变，有断言）。
3. `presetInvalid` 重算（服务端唯一计算点）：**只在本次请求显式传了非空 `autoReview.preset` 时重算**（只改名字/地址/令牌的保存不得重算，否则历史实例的 `'personal'` 标记会被「改了名字」洗掉）；传空串（清空组合）→ 复位 `''`；重算规则：team 且 `presets.checkRefs` 通过 → `''`；team 但引用失效 → `'missing'`；personal → `'personal'`（`save` 已拦住，这条只服务播种路径）。
4. 用例追加（在 T02 的测试文件里）：
   - team 组合 id → `save` 成功，`presetInvalid === ''`；
   - personal 组合 id（**自己的**）→ 抛 `INSTANCE_PRESET_NOT_TEAM`，且 `get(id).rev` 与保存前一致；
   - personal 组合 id（**别人的**，用两个不同 user 造）→ 同样是 `INSTANCE_PRESET_NOT_TEAM`（**不是** `NOT_FOUND`，证明没用 `visibleTo`）；
   - 不存在 id → `INSTANCE_PRESET_NOT_FOUND`；
   - 不传 `autoReview` / 传 `autoReview: {}` → 不触发校验、原值保留；**且 `presetInvalid` 不被重算**（造一条 `presetInvalid:'personal'` 的实例，只改 name 保存后标记仍在）；
   - 传 `autoReview:{preset:''}` → 清空且 `presetInvalid === ''`。

**完成判据**：`node app/test/gitlab_instance_store_test.js` 全绿；上述 6 条用例每条都有对应断言名；grep 确认 `assertTeamPreset` 里没有 `listVisible`/`resolve`/`visibleTo`；`save` 的校验在 `meta.put` 之前（拒绝路径 `rev` 不变的断言能过）。

---

## T03 客户端网关 + 单实例 client 改造 + `gl` 参数（P0）

| 项 | 内容 |
|---|---|
| 依赖 | T01、T02 |
| 新增 | `app/src/gitlab/gateway.js`、`app/test/gitlab_webhook_route_test.js` |
| 修改 | `app/src/gitlab/client.js`、`app/src/gitlab/webhookParams.js` |

**改什么**
1. `gateway.js`：`createGateway({ config, instances })` → `{ forInstance(id), resolveForWebhook(req), resolveForRequest(idOrEmpty), instanceCount(), idempotencyKey(ev), backlinkBase(instance), invalidate(id) }` **外加 §5.5 的「旧对象替身」转发方法**（`configured/baseUrl/listProjects/listMRs/getMR/getMRDiff/getProject/postMRNote/editMRNote/deleteMRNote/updateMRDescription/verifyWebhook`）。缓存键 `id:rev`；实例不存在返回 `null`（调用方给 404/400，不抛）；`resolveForRequest` 的 0/1/多 规则见设计 §5.5。
2. `client.js`：
   - `verifyWebhook` 的 secret 比较改 `secrets.sameSecret`（设计 §5.3），错误文案带实例名（可由 gateway 组装）；
   - 新增 `async testConnection()`：`GET /api/v4/user` → `{ok:true, identity:{username,name}}`；可选 `GET /api/v4/version`，403 忽略；网络错 → `{ok:false, state:'unreachable', message}`；401/403 → `{ok:false, state:'token_invalid', message}`；
   - `assertConfigured` 的错误文案里地址改为「该实例」措辞（不再提 `config.yaml`）。
3. `webhookParams.js`：`PARAMS` 加 `'gl'`；`parseWebhookParams` 回出 `gl`（清洗为 trim + 长度 ≤ 40）；**`hasAny` 不包含 `gl`**（设计 §11.1 / 任务易错点）。
4. `gitlab_webhook_route_test.js`：构造 0/1/2/3 个实例的 store 假件，断言 W1–W10 的状态码与 `code`；断言 `gl` 不进 `hasAny`；断言 `?gl=` + `?token=` 混排时 token 仍生效。

**完成判据**：用例全绿；`grep -n "hasAny" app/src/gitlab/webhookParams.js` 那一行里没有 `gl`；`client.js` 里不再出现 `got !== webhookSecret`。

---

## T04 装配与权限（P0）

| 项 | 内容 |
|---|---|
| 依赖 | T02、T03 |
| 修改 | `app/server.js`、`app/src/core/auth.js` |

**改什么**

1. `server.js`：
   - `const instances = createGitlabInstanceStore({ meta, config, presets });`（放在 `presets` 之后，因为它依赖 presets）；
   - `const gateway = createGateway({ config, instances });`
   - `createGitlab(config)` 保留，但**只作为 gateway 内部构造单实例的默认实现**：gateway 的 `forInstance` 用 `createGitlab({ gitlab: rec })`，不再直接暴露全局单例给 api/trigger；
   - `createTriggerService({... gitlab: gateway ...})`、`createApi({... gitlab: gateway, instances ...})`；
   - 启动：`server.listen` 回调里 `await instances.warmup()`（放在 `queue.resume()` 之前，失败只 `console.error`，不阻止启动）；
   - `site.switchTo` 的模块循环里加入 `instances`（实现 `setRoot` → 清缓存 + 复位播种 memo）。
2. `auth.js`：`ROUTE_PERMS` 加 8 条（设计 §6.3 原样抄）。
3. **本任务不动 `mrnote.js`**：`gateway` 已实现旧对象替身方法（设计 §5.5），所以 `createMrNoteStore({ meta, gitlab: gateway })` 在这一步仍然可用（它会按「默认解析规则」取 client，0 实例时抛 `NO_INSTANCE`、多实例时抛 `INSTANCE_REQUIRED`，不会静默落到某个实例）。`mrnote.js` 的签名变更由 T06 一次性完成。

**完成判据**：`CRV_NO_LISTEN=1 node -e "require('./app/server.js')"` 不抛错；启动日志出现 `GitLab 实例：N 个（启用 M 个）`；`node tests/run-all.js --fast --only=guards` 不因权限缺登记而失败。

---

## T05 身份贯通：产物 / 队列 / 触发（P0，P0-9 的核心）

| 项 | 内容 |
|---|---|
| 依赖 | T01 |
| 修改 | `app/src/core/mrstores.js`、`app/src/queue/inqueue.js`、`app/src/trigger/trigger.js` |

**改什么**（严格按设计 §4.3 对照表第 1/3/4/5/6/7/8 行改，一处不漏）

1. `mrstores.js`：`mrRepoId(instanceId, projectId, iid)`（三参，委托 identity）；`createMrStoreLocator({ artifacts, gitlab, legacyFallbackAllowed })`；`findMrEntry` 增加 legacy 回落与「补写 `store.mr.instanceId`」（仅原值空时，幂等）。
2. `inqueue.js`：`listActiveOfMr` 用 `identity.mrMatches`。
3. `trigger.js`：5 处模板串（行 778 / 827 / 996 / 1043 / 1098）→ identity；`gitlab.getMRDiff/getProject` → `gateway.forInstance(mr.instanceId)`，实例不存在给 400 可读原因；入队 payload 的 `mr` 必须带 `instanceId`（`mr.instanceId` 为空时**断言失败**，不允许静默）。

**完成判据**：`node app/test/mrstores_test.js`、`node tests/checks/c46-mr-dedupe-identity.js`、`node app/test/preset_trigger_test.js` 全绿（既有用例不许改断言，只允许补 legacy 用例）；`grep -rn 'gitlab-mr:\${' app/src/` 无结果。

---

## T06 评论记录分实例（P0，P0-9 + P0-11 相关）

| 项 | 内容 |
|---|---|
| 依赖 | T02、T03、T05 |
| 修改 | `app/src/gitlab/mrnote.js`、`app/src/http/api.js`（仅 6 个调用点） |

**改什么**

1. `mrnote.js`：`idOf(instanceId, projectId, iid)` → `<instanceId>:<projectId>!<iid>`；`upsert(instanceId, projectId, iid, body)`；`read` 先新后旧（旧 id 仅在注入的 `legacyFallbackAllowed(instanceId)` 为真时读）；client 由 `resolveClient(instanceId)` 提供（每次调用现解析，保证「保存即生效」）；实例不存在 → 返回 `{ok:false, error:'实例已删除'}`（不抛）。
2. `api.js`：`createMrNoteStore({ meta, resolveClient: id => gateway.forInstance(id), log })`；**5 个** `upsert` 调用点（行 1732 `/api/gitlab/push`、1897 / 2029 / 2059 webhook 段、3780 `webhookReviewDone`）全部补 `instanceId`，来源：`store.mr.instanceId`；对应的 5 处 `syncMRDescription` 与 `getMRDiff` 同样改为该实例的 client。

**完成判据**：`node tests/checks/c35-mr-single-note.js` 全绿（同一 MR 仍只一条评论）；`grep -n "\.postMRNote(" app/src/http/api.js` 无结果；两实例同 `pid!iid` 时 `mrNote` 落两个不同 id（T10 的用例覆盖）。

---

## T07 webhook 入口重写（P0-4/8/12、P1-1/3/4；原 P0-6 已作废→见 T16）

| 项 | 内容 |
|---|---|
| 依赖 | T03、T05、T06 |
| 修改 | `app/src/http/api.js`（`pathname === '/api/webhook/gitlab'` 整段，约 1803–2086） |

**改什么**

1. 入口三行：`const route = gateway.resolveForWebhook(req)`；失败按 W1–W8 直接 `json(res, route.status, route.body)`；成功拿到 `{ client, instance, params }`。
2. `ar` 全部改为 `instance.autoReview`（含 `explain` 经 `onOff(…,true)`、`onActions` 缺省三项）。
3. `base`（回链基址）改为 `gateway.backlinkBase(instance)`。
4. `repoId` 用 `identity.mrRepoId(instance.id, mr.projectId, mr.iid)`；产物写 `store.mr.instanceId = instance.id`；`idem` 用 `gateway.idempotencyKey({...ev, instanceId: instance.id})`。
5. 触发前四道守卫，每道都要**明确用户可见结果**：
   - 实例 `status.state === 'token_invalid'` → 先试一次 `getMRDiff`，失败则 `setStatus('token_invalid')` + 评论 `kind:'failed'`（F5 文案）+ 502；
   - `ar.preset` 为空 → 按 `mode`（既有路径不变）；
   - **`instance.presetInvalid === 'personal'`**（只可能来自历史遗留数据，见 T16）→ **不跑**（也不改按 mode 跑），评论 `kind:'failed'` 写 `本次未按预期评审：实例配置的组合「X」是个人组合，团队模式下不可用。请在「GitLab 集成」面板把该实例的组合改选为团队组合。`，返回 `200 {ok:false, code:'INSTANCE_PRESET_NOT_TEAM'}`。**具体实现在 T16**，本任务只需在守卫链上留出这一格（前置判断 + 早退），不要在这里写 personal 的「仅自己触发生效」那套解释性文案（口径已作废）；
   - 组合引用失效（`presetInvalid === 'missing'` 或 `checkRefs` 非空）→ 评论 F3 文案，不跑。
6. merge 归档分支同样实例化（`getMRDiff` 用该实例 client；`repoId` 带实例）。
7. `ingest` 成功后 `setStatus('ok')`。

**完成判据**：`node tests/checks/c44-webhook-empty-pool.js`、`c34-mr-incremental.js`、`c38-mr-desc-block.js`、`c32-mr-mode-fix.js` 全绿（这些用例都打真实 webhook 入口，不许改断言）；`grep -n "config.gitlab && config.gitlab.autoReview" app/src/http/api.js` 只在 `/api/gitlab/status` 与 `badge-template` 的**只读回显**处命中；手工验证：多实例下不带 `gl` → 400 且响应体含实例名。

---

## T16 历史遗留 personal 组合的可见降级（P0，口径变更）

| 项 | 内容 |
|---|---|
| 依赖 | T07、T15 |
| 修改 | `app/src/http/api.js`（webhook 段守卫链里那一格）、`app/src/storage/gitlabInstanceStore.js`（仅当 T02 的 M2b 未落地时补）、`tests/checks/c47-gitlab-multi-instance.js`（与 T10 共担，谁后做谁补） |
| 设计依据 | 设计 §8 F4（情形②）、§3.3 M2b、§6.1-C 最后一行 |

**为什么单独成条**：口径变更里唯一「不可省」的历史数据兜底——**新选择一律拒绝（T15）**，但**已经迁移过来的 personal 组合必须可见地坏掉**，不能因为「反正选不了」就静默降级成按 mode 跑（那样用户会以为评审正常，实际换了组合）。

**改什么**

1. **迁移标记（M2b，若 T02 已做则只做校验）**：`_ensureSeeded()` 里对 `config.autoReview.preset` 做 `presets.get` 判定：personal → `presetInvalid:'personal'` 且**保留 preset 原值**；查不到 → `'missing'`；team 且引用有效 → `''`。**不得**清空、**不得**改指到别的组合。
2. **webhook 守卫**：`instance.presetInvalid === 'personal'` 时
   - **不入队任何任务**（`jobs` 必须为空、不得回落到 `mode`）；
   - 写 MR 评论：`mrNoteStore.upsert(instanceId, pid, iid, backlink.noteBody({ kind:'failed', base, key, mr, reason:'实例配置的组合「<名称>」是个人组合，团队模式下不可用。请在「GitLab 集成」面板把该实例的组合改选为团队组合。' }))`（`kind:'failed'` 保证用户一眼看到「没跑」）；
   - 同样 `syncMRDescription` 一次（与既有失败路径一致，避免评论写了描述没写）；
   - 返回 `200 { ok:false, code:'INSTANCE_PRESET_NOT_TEAM', reason:'实例配置的组合是个人组合' }`；
   - **顺带** `setStatus` 不动（这是组合问题，不是连接问题）；卡片靠 `presetInvalid` 标红。
3. `presetInvalid === 'missing'` 走既有 F3 路径（照常入队、由 trigger 报组合失效）—— 本任务**不改**这条，只确认两条路径不互相遮挡（`personal` 优先判）。
4. 文案里**不要**再出现「仅自己触发生效」「只有你自己触发时生效」（口径作废）；用设计 §11.2 的 `INSTANCE_PRESET_NOT_TEAM` 触发文案。

**完成判据**
- `c47` 第 6 条（构造 `presetInvalid:'personal'` 的实例 → webhook 返回 `200 {ok:false, code:'INSTANCE_PRESET_NOT_TEAM'}`；`upsert` 被调用一次且 body 含「是个人组合，团队模式下不可用」；`queue.enqueue` **零次调用**；`syncMRDescription` 被调用一次）全绿；
- `grep -rn "仅自己触发生效\|只有你自己触发时生效" app/src/ app/public/app.js` **无命中**；
- 播种用例（T02 文件里）断言 `preset` 原值未丢 + `presetInvalid === 'personal'`。

---

## T08 实例管理 REST（P0-1/2/3/4/5/7/11/13、P1-5）

| 项 | 内容 |
|---|---|
| 依赖 | T02、T03、T04 |
| 修改 | `app/src/http/api.js`（新增 8 个 handler）、`app/src/core/auth.js`（T04 已加，此处只需确认） |

**改什么**：按设计 §6.1 A1–A8 逐个实现；要点：

1. 全部返回 `toDto`（A6 例外只多一个 `secret` 字段），DTO 字段表见设计 §6.1「实例 DTO」（必须含 `presetInvalid`）。
2. A2 的 `warnings` 生成规则（设计 §6.1 表）逐条实现；**personal 组合不在 warnings 里**（它是 4xx 拒绝，见 T15）—— 把 `INSTANCE_PRESET_NOT_TEAM` / `INSTANCE_PRESET_NOT_FOUND` 两个错误按 T15 的契约透传给前端（`json(res, 400/404, { ok:false, code, error })`，文案原样用设计 §11.2）。
3. A6 的 10 秒节流（同实例）+ 审计落盘（`gitlabSecretReveal`）+ `runlog.write({kind:'audit'})`。
4. A4 调 `client.testConnection()`，成功/失败都 `setStatus` 并把 `state` 回给前端。
5. A7 拼 `webhookUrl` 用 `secrets.webhookUrl(origin, id, {})`，并回 `legacyAllowed`。

**完成判据**：`curl` 三连（列表 / 新增 / 保存同名地址）返回体符合设计 §6.1；viewer 调 A2 得 403 且文案含「至少需要「开发者」角色」；响应体 `grep -i "glpat"` 无命中；**用 personal 组合 id 调 A2 → 400 `INSTANCE_PRESET_NOT_TEAM` 且实例未被修改（`rev` 不变）**（此判据与 T15 共担，谁后做谁补）。

---

## T09 既有 GitLab 接口实例化（P0）

| 项 | 内容 |
|---|---|
| 依赖 | T03、T08 |
| 修改 | `app/src/http/api.js`（`/api/gitlab/status`、`/projects`、`/mrs`、`/import`、`/open`、`/push`、`/badge-template`） |

**改什么**：按设计 §6.2 表格逐条改；`/api/gitlab/status` 必须**保留全部旧字段**（老前端不炸）。

**完成判据**：`node tests/checks/c33-mr-deeplink.js`、`c37-mr-ctx-display.js` 全绿；`curl /api/gitlab/status` 的 JSON 同时含 `configured/baseUrl/autoReview/webhookUrl` 与 `instances/instanceCount/enabledCount`。

---

## T10 后端用例与发版件（P0）

| 项 | 内容 |
|---|---|
| 依赖 | T05–T09、T15、T16 |
| 新增 | `tests/checks/c47-gitlab-multi-instance.js` |
| 修改 | `tests/coverage.json`、`app/test/docs_check.js` 的 `FEATURES`（T14 一起做）、`tests/run-all.js`（把 `c47` 与 3 个新单测登记进矩阵/legacy 组） |

**改什么**：`c47` 用真实 HTTP（`tests/lib/harness`）跑六条主线：
1. 两实例同 `projectId=7&iid=3` 各发一次 webhook → 两份产物 key 不同、`mrNote` 两条记录不同、互不覆盖（P0-9）；
2. 老地址（无 `gl`）：1 实例 → 200 且跑通；加第 2 个实例后 → 400 + `INSTANCE_REQUIRED` + 文案含两个实例名（P0-12）；
3. A 的 secret 打 B 的地址 → 401 `WEBHOOK_BAD_SECRET`（P0-4）；
4. `enabled:false` 的实例 → 200 `ignored` + `INSTANCE_AUTOREVIEW_OFF`（P1-4）；
5. **team-only 保存闸门**：用一个 personal 组合 id 调 A2 → 400 `INSTANCE_PRESET_NOT_TEAM` + 实例 `rev` 未变 + 文案含「只能用团队组合」；用一个不存在的 id → 404 `INSTANCE_PRESET_NOT_FOUND`；用 team 组合 id → 200 且 `presetInvalid === ''`（T15）；
6. **历史遗留降级**：构造 `presetInvalid:'personal'` 的实例后发 webhook → 200 `{ok:false, code:'INSTANCE_PRESET_NOT_TEAM'}` + MR 评论（用假 client 断言 `upsert` 的 body 含「是个人组合，团队模式下不可用」）+ **没有入队任何任务**（T16）。
另加：`INSTANCE_NOT_FOUND`（`gl=gli_deadbeef`）、`INSTANCE_SECRET_EMPTY`、`NO_INSTANCE`。

`coverage.json` 新增条目：`ACC-GM-01…ACC-GM-13`（对应 P0-1…P0-13）+ `ACC-GM-14…ACC-GM-19`（P1-1…P1-6），**再加 `ACC-GM-20`「实例组合只允许团队组合（保存拒绝 + 历史遗留可见降级）」**，`status` 按实现情况填 `covered`/`gap`；P0 缺口会让 `run-all` 不通过。

**完成判据**：`node tests/run-all.js --fast` 全绿；`node tests/guards/g3-silent-catch.js` 不新增违规；`node tests/checks/c47-gitlab-multi-instance.js` 单跑全绿。

---

## T11 前端实例面板骨架（P0-1/3、P1-1）

| 项 | 内容 |
|---|---|
| 依赖 | T08 |
| 修改 | `app/public/index.html`、`app/public/app.js`、`app/public/styles.css` |

**改什么**

1. `index.html`：`#gitlabMask` 内按设计 §7.1 加区块（**放在项目搜索之上**）；`reviewBar` 加 `#mrInstanceChip`。
2. `app.js`：`state.glInstances = []`、`state.glInstancesLoaded=false`、`state.glInstancesError=null`；`loadInstances()` / `instanceCardHtml()` / `bindInstancePanel()` / `renderInstancePanel()`；`openGitlab()` 里先渲染面板再 `searchProjects`（面板独立于 `glConfigured`）。
3. 顶栏「GitLab MR」按钮（`btnGitlab`）**始终显示**（除 guest 只读态）：把 `initGitlab()` 里 `classList.toggle('hidden', !glConfigured)` 删掉，改为按角色（`applyAuthState` 已负责）。`#gitlabStatus` 的「GitLab 未配置：在 config.yaml 里填写并重启」文案删除，改为面板空态。
4. `styles.css`：`.gl-inst`（grid，`minmax(0,1fr)`）、`.gl-inst-dot`（4 态颜色）、`.gl-inst-field`、`.gl-inst-acts`、`@media (max-width:900px)` 单列 + `flex-wrap`。

**完成判据**：0 实例时打开面板看到空态三件套；1 实例时看到卡片且地址完整不截断；`≤900px`（DevTools）无横向滚动条、复制/删除按钮仍可点。

---

## T12 前端编辑：保存 / 删除 / 测试 / secret（P0-2/3/4/7/13、P1-6）

| 项 | 内容 |
|---|---|
| 依赖 | T11 |
| 修改 | `app/public/app.js`、`app/public/styles.css` |

**改什么**

1. 展开态表单（`instanceExpandedHtml`）：名称 / 地址 / 令牌（`placeholder="留空表示不修改"`、`value=""`）/ 回链基址 / 组合下拉 / 自动评审开关 / 只读 secret 行。
2. `saveInstance(id)`：**token 输入框为空时不要把 `token` 放进 body**（这是 P0 硬要求）；成功 → 收起 + 重拉列表 + `toast('已保存')`；失败 → 按 `code` 定位到字段并红字提示（`INSTANCE_BASEURL_INVALID` → 地址框；`INSTANCE_TOKEN_REQUIRED` → 令牌框…）。
3. 删除：`confirm()` 三段文案（设计 §7.5）→ `POST .../delete` → 重拉。
4. 测试连接：按钮 loading → 结果写卡片（`ok` / `token_invalid` / `unreachable`，并显示 `identity.username`）。
5. 重新生成：三段确认 → 成功后把新 `webhookUrl` 显示在卡片上 + `toast('新的 Webhook 地址已生效，请尽快贴到 GitLab')`。
6. 「显示」secret：`POST .../reveal-secret` → 显示 30 秒（`state.glSecret = {id, value, until}` + `setTimeout(clearSecret, 30000)` 并把剩余秒数写在旁边：「30 秒后自动隐藏」）；`clearSecret()` 后立刻重渲染回掩码；**不写入 localStorage / 不写 URL**。

**完成判据**：刷新页面后配置仍在；令牌输入框留空保存后 `curl` 列表里 `tokenUpdatedAt` **没变**（反向验证①，PRD §9）；secret 显示 30 秒后自动复原且日志里有审计条目。

---

## T13 组合下拉（只列 team）+ MR 页入口 + 只读/窄屏/空态收口（P0-5/10、P1-2；原 P0-6 已作废）

| 项 | 内容 |
|---|---|
| 依赖 | T12、T09 |
| 修改 | `app/public/app.js`、`app/public/styles.css`、`app/public/index.html` |

**改什么**

1. 抽 `presetOptionsHtml(list, selectedId)` 到公共位置；`renderPresetPicker` 改调它（**行为逐字不变**，`c*` 里组合相关断言不许动；personal 后缀「仅自己触发生效」在**生成确认窗**里继续保留，那是既有行为，**别顺手删掉**——口径变更只管 GitLab 实例）。
2. 实例卡片组合下拉：**只列 team 组合**（`list.filter(p => p.scope === 'team')`），personal 一个都不出现（不是置灰）；直接用 `presetOptionsHtml(teamOnlyList, selectedId)` 的 `teamOnly` 变体。无 team 组合 → 下拉 `disabled` + `<option>还没有团队组合</option>` + 一行链接 `去「评审组合」新建一个团队组合`（`openPresetManager({view:'list', create:true})`）；此时**不改** `autoReview.preset`（不因下拉为空而清空）。
3. 保存被拒（`INSTANCE_PRESET_NOT_TEAM` / `INSTANCE_PRESET_NOT_FOUND`）→ 组合行红字直接显示接口 `error` 原文（`只能用团队组合…`），**不要**前端自己先弹一个不同的错。
4. `presetInvalid` 非空 → 卡片红条（`presetInvalidBanner()`）：`personal` → `该组合是个人组合，团队模式下不可用，请改选团队组合`（点一下展开卡片并聚焦组合下拉）；`missing` → 缺失名单 + 「点这里去修复」（`openPresetManager`）。
5. MR 页 `#mrInstanceChip`：`实例：<名称> · 组合：<名称>`；点击 → `openGitlab()` 并展开该卡片；改组合走 `POST .../save {id, autoReview:{preset}}`（同样只列 team），确认框文案 `这会改变这个 GitLab 上所有 MR 的自动评审组合`；换完调 `loadInstances(true)`。
6. 只读态（viewer）：`instanceCardHtml(one,{readonly:true})` 全 `disabled` + 顶部 `需要开发者及以上权限才能修改`。
7. `webhookGenHtml/bindWebhookGen` 改造：`gl` 作为只读第一参数展示 + 「实例标识，请勿删除」；`data-base` 用实例 `webhookUrl`。

**完成判据**：viewer 登录后所有输入/按钮不可点且原因可见（`c48` 断言）；MR 页 chip 文案正确、点开定位到对应卡片；**实例组合下拉里 `option` 数量 === `state.presets` 里 `scope==='team'` 的数量**（personal 一个都不出现，`c48` 断言）；`presetInvalid:'personal'` 的实例卡片上能看到 `该组合是个人组合，团队模式下不可用`。

---

## T14 文档 + 发版件收口（P0）

| 项 | 内容 |
|---|---|
| 依赖 | T10、T13 |
| 修改 | `app/public/docs/07-GitLab集成.md`、`app/public/docs/17-评审组合.md`、`app/public/docs/11-常见问题排查.md`、`app/public/docs/index.json`、`app/test/docs_check.js`、`VERSION` |
| 新增 | `tests/checks/c48-instance-panel-ui.js` |

**改什么**

1. 文档三篇就地扩写（**不新增文档条目**，`index.json` 只改 `desc`）：07 增「多实例」整节（新增/编辑/删除/secret/组合/地址生成器/老地址行为）；17 增「实例如何引用组合——**只能是团队组合**，个人组合不出现也不被接受；历史配置里若指向个人组合会标红并停止按该组合跑」；11 增 4 条排查（多实例老地址 400、秘密不匹配、令牌失效、实例被删后产物只读）。
2. `docs_check.js` 的 `FEATURES` 追加（每个关键词必须真的在文档语料里出现）：
   `['多 GitLab 实例']`、`['实例标识，请勿删除']`、`['gl=gli_']`、`['留空表示不修改']`、`['只能用团队组合']`、`['该组合是个人组合，团队模式下不可用']`、`['这会改变这个 GitLab 上所有 MR 的自动评审组合']`、`['旧地址立即失效']`、`['历史评审记录与 MR 上已有的评论会保留']`。
   **注意**：不要加 `['仅自己触发生效']` / `['只有你自己触发时生效']`（口径已作废，加了会逼工程师把作废文案写回文档）。
3. `c48` UI 用例：空态 / 只读态 / 窄屏（900×700 视口）/ 留空不改 / secret 30 秒复原 / 复制地址含 `gl` / **组合下拉只有 team 项** / **`presetInvalid:'personal'` 红条可见**。
4. `VERSION` 升位；跑 `node tests/run-all.js`（非 `--fast`）产出报告，再 `tests/guards/g4-release-gate.js` 通过。

**完成判据**：`node app/test/docs_check.js` 全绿；`node tests/run-all.js` 全绿并写出 `tests/reports/latest.json`；`node tests/guards/g4-release-gate.js` 通过（不打包，打包由发版流程做）。

---

## 依赖图

```mermaid
graph TD
    T01[T01 身份/密钥共享层] --> T02[T02 实例存储]
    T02 --> T15[T15 team-only 保存闸门]
    T01 --> T05[T05 身份贯通:产物/队列/触发]
    T02 --> T03[T03 客户端网关 + gl 参数]
    T02 --> T04[T04 装配与权限]
    T03 --> T04
    T03 --> T06[T06 评论记录分实例]
    T05 --> T06
    T03 --> T07[T07 webhook 入口重写]
    T05 --> T07
    T06 --> T07
    T07 --> T16[T16 历史遗留 personal 可见降级]
    T15 --> T16
    T03 --> T08[T08 实例管理 REST]
    T04 --> T08
    T15 --> T08
    T03 --> T09[T09 既有接口实例化]
    T08 --> T09
    T05 --> T10[T10 后端用例与发版件]
    T06 --> T10
    T07 --> T10
    T09 --> T10
    T15 --> T10
    T16 --> T10
    T08 --> T11[T11 前端面板骨架]
    T11 --> T12[T12 前端编辑:保存/删除/测试/secret]
    T12 --> T13[T13 组合下拉 + MR 入口 + 只读收口]
    T09 --> T13
    T15 --> T13
    T10 --> T14[T14 文档与发版件收口]
    T13 --> T14
```

## 并行建议

- `T02/T03` 与 `T05` 可由两人并行（前者存储+网关，后者身份贯通），但 `T06` 之后必须串行（都改 `api.js`）。
- `T15` 只依赖 `T02`，可与 `T03/T04` 并行（不同文件：它只动 `gitlabInstanceStore.js` + 它的测试）。
- `T11` 可在 `T08` 完成后立即开工（接口形状已在设计 §6.1 冻结），不必等 `T07/T09`。
- `T16` 必须等 `T15`（要复用 `INSTANCE_PRESET_NOT_TEAM` 的文案与判定）和 `T07`（要改的是重写后的 webhook 守卫链）。
