// trigger/trigger.js —— 触发服务层（单一事实来源）
//
// REST 与 MCP 两个入口都只做「参数解析 + 鉴权上下文 + 响应格式化」，核心逻辑只在这里一份：
//   triggerExplain  / triggerFindings   —— 把 /api/generate、/api/findings/generate 里的
//      「校验 + 估算 + 幂等 + 快照 + 入队」提炼成可复用函数；
//   jobStatus / findingsQuery / historyQuery / estimate —— 外部查询函数。
//
// 与现有 handler 的关系（重构原则）：把 api.js 里两个触发 handler 的函数体逐字平移进来，
// 只把三处改成可注入（repo 白名单 → ctx.allowRepo、currentUser → ctx.user、json 直接返回 → TriggerResult），
// 并顺手修掉既有 key 口径 bug（原先算了 expectKey 却仍用 body.key 入队/读写/响应）。
//
// 重要口径（v2.16.0）：
//   - key = storeKey(repo, base, target) 一律用**服务端重算**的 expectKey，绝不用用户传入的 body.key；
//   - intent 支持文本 / 文件两种（intentFile 必须落在站点 dataDir 或 codeDir 之内，containment 断言）；
//   - idem 幂等键走独立命名空间 externalSeen（与 webhookSeen 隔离）；
//   - MR 模式先把源码拉到本地 git 仓库，再走与本地仓库完全一致的路径（不降级 agent 深读）。
'use strict';
const { TERMINAL_STATUSES } = require('../queue/inqueue');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const { validateRepo, isSafeRef, cloneRepo, fetchRepo, ensureLocalBranch } = require('../core/git');
const { parseUnifiedDiff, decorateHunks } = require('../core/diffparse');
const { normalizeHeader } = require('../core/anchor');
const { createMrStoreLocator } = require('../core/mrstores');   // MR 产物定位（与 http/api.js 共用）
const identity = require('../gitlab/identity');                // MR 身份串的唯一真源（P0-9）
const gitAuthLib = require('../gitlab/gitAuth');               // v2.34：拉代码凭据解析 + 目标同源校验
const { estimateFromFiles, PRICE } = require('../engine/cost');
const { parseSkipDirs, filterFiles, skipNote } = require('../core/pathfilter');
const { createIntentPreparer } = require('../engine/intent');
const { createMrBackgroundPreparer, assembleBackground, stripLeadingBackground } = require('../engine/mrbackground');
const { createKbSource, humanizeGitError } = require('../engine/kbsource');
const { ensureStoreShape, findingsSummary, SEVERITIES, severityRank, effectiveSeverity } = require('../core/contract');
const { asBool, rank } = require('../core/auth');
const { defaultDataDir } = require('../core/site');
const { dirState } = require('../core/fs');
const engineTools = require('../engine/tools');
const explainpick = require('../engine/explainpick');
// v2.26（增量重生成）：零 LLM 的确定性影响集（符号提取 + 仓库引用扫描）
const { analyzeImpact, buildPlan, summarize } = require('../engine/impact');
// v2.27（增量影响判定 T8）：仓库键生成（`<来源>:<实例>:<全路径>`）—— 仓库级配置的匹配键
const repoKeyLib = require('../core/repoKey');
// v2.18：评审组合（纯逻辑层：解析 / 校验 / 推导 / 展开，零 IO）
const presetCore = require('../core/presets');
const { createIdempotency } = require('./idem');
// v2.27：任务状态管理（抢占 / 范围判定 / 状态与结论）的确定性实现
const ts = require('../core/taskstate');

// ---- v2.6.33（加固 4）同款：diff 结果缓存（同一 repo|baseSha|targetSha 只算一次，LRU 8 条）----
const DIFF_CACHE_MAX = 8;
const diffCache = new Map();

// ============================================================================
// v2.19（T05）：成本提示里的「调用量 / 预计时长」
//
// 为什么单独抽出来（而不是散在 estimate 里）：确认窗与组合编辑页的「就地确认条」
// **必须用同一套算式**，否则两处数字对不上 —— 用户看到「40 分钟」到确认窗变「12 分钟」，
// 就不再相信任何估算。所以口径只在这里写一遍。
//
// 调用量口径（与引擎真实行为对齐，别按直觉改）：
//   生成 = Agent数 × 处数  +  模型数 × 文件数
//        · 本地 Agent 是**每处改动一次 CLI 调用**（逐处调用最稳，多 hunk 批量会被输出预算截断）
//        · 模型直连是**每文件一次整文件调用**（一次写完该文件所有 hunk）
//        —— 两者粒度不同，"工具数 × 文件数" 会高估 agent、"工具数 × 处数" 会高估模型
//   打分 = 成功生成器数 × 处数   （多生成器择优要逐处做事实核查，每个候选一次）
//
// 时长口径：按三条通道各自的并发度折算（默认 agent 2 / model 3 / score 4，见
// settings.concurrency），再乘单次耗时经验值。**只给区间不给单值**：
// 单次 agent 调用 5s~3min 都正常（取决于 CLI、模型、仓库大小），给单值就是骗人。
const EST_T_AGENT = 45;   // 秒/次：本地 agent 深读仓库后写一处说明
const EST_T_MODEL = 3;    // 秒/次：模型直连写一个文件
const EST_T_SCORE = 2;    // 秒/次：逐处择优的事实核查
const EST_CONC = { agent: 2, model: 3, score: 4 };

/**
 * 调用量：{ generate, score, total }
 * @param {{agentN?:number, modelN?:number, scoreN?:number, hunks?:number, files?:number}} o
 * @returns {{generate:number, score:number, total:number}}
 */
function estimateCalls(o) {
  const x = o || {};
  const agentN = Math.max(0, Math.floor(Number(x.agentN) || 0));
  const modelN = Math.max(0, Math.floor(Number(x.modelN) || 0));
  const scoreN = Math.max(0, Math.floor(Number(x.scoreN) || 0));
  const hunks = Math.max(0, Math.floor(Number(x.hunks) || 0));
  const files = Math.max(1, Math.floor(Number(x.files) || 1));
  const generate = agentN * hunks + modelN * files;
  const score = scoreN * hunks;
  return { generate, score, total: generate + score };
}

/**
 * 预计时长：{ min, max }（分钟，已向上取整到整数分钟；至少 1 分钟）
 * @param {{agentN?:number, modelN?:number, scoreN?:number, hunks?:number, files?:number}} o
 * @returns {{min:number, max:number}}
 */
function estimateMinutes(o) {
  const x = o || {};
  const agentN = Math.max(0, Math.floor(Number(x.agentN) || 0));
  const modelN = Math.max(0, Math.floor(Number(x.modelN) || 0));
  const scoreN = Math.max(0, Math.floor(Number(x.scoreN) || 0));
  const hunks = Math.max(0, Math.floor(Number(x.hunks) || 0));
  const files = Math.max(1, Math.floor(Number(x.files) || 1));
  const perFileHunks = hunks / files;
  const perFileSec =
    Math.ceil(agentN / EST_CONC.agent) * perFileHunks * EST_T_AGENT +
    Math.ceil(modelN / EST_CONC.model) * EST_T_MODEL +
    Math.ceil(scoreN / EST_CONC.score) * perFileHunks * EST_T_SCORE;
  const sec = perFileSec * files;
  const min = Math.max(1, Math.round((sec / 60) * 0.7));
  const max = Math.max(min, Math.round((sec / 60) * 1.8));
  return { min, max };
}

function lruGet(map, k, max) {
  if (!map.has(k)) return undefined;
  const v = map.get(k);
  map.delete(k); map.set(k, v);
  return v;
}
function lruSet(map, k, v, max) {
  if (map.has(k)) map.delete(k);
  map.set(k, v);
  while (map.size > max) map.delete(map.keys().next().value);
}

// ---- MR 拉源码的目录级串行化（进程内 promise 链式锁，复用 kbsource.withRepoLock 的思路）----
// 为什么必须锁：两个 MR 同属一个项目时 targetDir 相同（按项目定位，不是按 MR），
// 并发冷启动时双方都读到 dirState=='missing' 就都去 clone 同一目录，后到者报 502。
// 锁的 key = path.resolve(targetDir)：同一目录的后到者排队等先到者完成后，重新 dirState
// 判断（此时已是 repo，走 fetch），不再二次 clone。
const dirLocks = new Map();
function withKeyLock(locks, key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  locks.set(key, tail);
  tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
  return run;
}

function revResolve(repo, ref) {
  try {
    const { runGit } = require('../core/git');
    return runGit(repo, ['rev-parse', String(ref) + '^{commit}']).trim();
  } catch (e) { return null; }
}

function diffFilesCached(repo, base, target) {
  const { runGit } = require('../core/git');
  const bs = revResolve(repo, base);
  const ts = revResolve(repo, target);
  const k = path.resolve(repo) + '|' + bs + '|' + ts;
  if (bs && ts) {
    const hit = lruGet(diffCache, k, DIFF_CACHE_MAX);
    if (hit) return hit.files;
  }
  const files = decorateHunks(parseUnifiedDiff(runGit(repo, ['diff', `${base}...${target}`])));
  if (bs && ts) lruSet(diffCache, k, { files }, DIFF_CACHE_MAX);
  return files;
}

// files 已按确认窗提交的 hunkIds 和跳过规则裁剪。替换时只允许在这个范围内扣掉已完成项。
function retryScope(body, files, store, kind, expectsAgent, allowShrink) {
  const { filterRetryFiles } = require('../../public/retry-scope');
  const remaining = filterRetryFiles(files, store, kind, expectsAgent, {
    paths: body.failedPaths, hunkIds: body.failedHunkIds, at: body.failureAt
  });
  const ids = remaining.flatMap(f => f.hunks.map(h => h.id));
  if (!ids.length) return { response: { ok: true, noTask: true, message: '当前范围已全部完成，无需重试。' } };
  const requested = new Set(body.hunkIds);
  if (ids.some(id => !requested.has(id)) || (!allowShrink && ids.length !== requested.size)) {
    return { response: { ok: true, scopeChanged: true, message: '待补的改动已变化，请确认更新后的估算。' } };
  }
  return { files: remaining, hunkIds: ids.length === requested.size ? body.hunkIds : ids };
}

async function estimateCached(repo, base, target, opts) {
  const o = opts || {};
  let files = diffFilesCached(repo, base, target);
  if (o.paths && o.paths.length) files = files.filter(f => o.paths.includes(f.path));
  if (o.hunkIds && o.hunkIds.length) {
    const want = new Set(o.hunkIds);
    files = files.map(f => Object.assign({}, f, { hunks: f.hunks.filter(h => want.has(h.id)) }))
      .filter(f => f.hunks.length);
  }
  const est = estimateFromFiles(files, o.kind || 'explain');
  if (!o.useKb || !o.kb) return est;
  for (const pf of est.files) {
    const f = files.find(x => x.path === pf.path);
    if (!f || !(f.hunks || []).length) continue;
    const refs = await o.kb.retrieve(repo, f.path + '\n' + f.hunks.map(h => h.diffText).join('\n'), 3, { branchMap: o.kbBranchMap });
    const kbChars = refs.reduce((s, r) => s + r.chunk.length, 0) + 200;
    pf.inputTokens += Math.ceil(kbChars / 3);
    est.totalIn += Math.ceil(kbChars / 3);
  }
  est.estCost = +(est.totalIn / 1e6 * PRICE.inPerM + est.totalOut / 1e6 * PRICE.outPerM).toFixed(2);
  est.confirmNeeded = est.estCost > 2 || est.totalIn > 120000;
  return est;
}

// 紧凑版本时间戳（产物多版本文件名 <key>.v<ts>.json 用）
function versionStamp(d) {
  const dt = d || new Date();
  const p = n => String(n).padStart(2, '0');
  return `${dt.getFullYear()}${p(dt.getMonth() + 1)}${p(dt.getDate())}T` +
    `${p(dt.getHours())}${p(dt.getMinutes())}${p(dt.getSeconds())}`;
}

// path containment（resolve 后必须落在 dir 之内；符号链接按真实路径比较，失败退回词法）
function pathUnderDir(p, dir) {
  const r = path.resolve(String(p || ''));
  const c = path.resolve(String(dir || ''));
  let rReal = null, cReal = null;
  try { rReal = fs.realpathSync(r); } catch (e) { /* silent-ok: 路径不存在/不可解析时退回词法比较 */ }
  try { cReal = fs.realpathSync(c); } catch (e) { /* silent-ok: 同上，退回词法比较 */ }
  if (rReal && cReal) return rReal === cReal || rReal.startsWith(cReal + path.sep);
  return r === c || r.startsWith(c + path.sep);
}

// MR 元数据 → store.mr（author 只取 username；background 来自 description 提炼，空=''）。
// client.js 的 getMRDiff 已把 author 归一为 username 字符串；这里做一层防御：若未来 author
// 变回对象，也能取到 username，不影响既有产物。
function mrStoreMeta(mr, background) {
  if (!mr) return null;
  const rawAuthor = mr.author;
  const author = rawAuthor == null
    ? ''
    : (typeof rawAuthor === 'object' ? String(rawAuthor.username || '') : String(rawAuthor));
  return {
    projectId: mr.projectId,
    iid: mr.iid,
    // v2.23：产物所属实例（唯一权威来源；回写评论/描述时只认它，不看请求上下文）
    instanceId: String(mr.instanceId || ''),
    instanceName: mr.instanceName || '', instanceHost: mr.instanceHost || '',
    title: mr.title,
    author,
    webUrl: mr.webUrl,
    description: mr.description,
    state: mr.state,
    sourceBranch: mr.sourceBranch,
    targetBranch: mr.targetBranch,
    sourceProjectId: mr.sourceProjectId,
    targetProjectId: mr.targetProjectId,
    lastCommit: mr.lastCommit,
    ...(mr.diffBaseSha ? { diffBaseSha: mr.diffBaseSha } : {}),
    background: background || ''
  };
}

/**
 * MR 缓存目录名：`<instanceId>-<projectId>`（v2.34）。
 * 以前用 pathWithNamespace（如 `demo/x`）：两个实例上的同名仓库会落到**同一个目录** ——
 * 后到者直接复用前者的工作区、remote 与对象库，评审会把 A 实例的代码当成 B 实例的代码。
 * 旧命名的目录一律不自动接管（名字不同 → 各用各的），宁可重下一份也不猜。
 *
 * 放在模块级并导出：这条命名规则是「测试与实现必须同源」的典型 ——
 * 用例里若手写一遍字符串，规则一改就又出现「实现对了、用例没跟上」（v2.34 全量回归就是这么红的）。
 * @param {string} instanceId 实例 id（`gli_xxxxxxxx`）；不合法 → `noinst`
 * @param {string|number} projectId
 * @returns {string}
 */
function mrCacheDirName(instanceId, projectId) {
  const inst = /^gli_[0-9a-f]{8}$/.test(String(instanceId || '')) ? String(instanceId) : 'noinst';
  const pid = String(projectId == null ? '' : projectId).replace(/[^0-9A-Za-z_-]/g, '_').slice(0, 40) || '0';
  return inst + '-' + pid;
}

function createTriggerService(deps) {
  // 同一身份同一类型串行完成查重、停止和入队；其他类型仍可并行。
  const submissionLocks = new Map();
  const artifacts = deps.artifacts;
  const queue = deps.queue;
  const llm = deps.llm;
  const kb = deps.kb;
  const agent = deps.agent;
  const config = deps.config || {};
  const auth = deps.auth;
  const site = deps.site;
  const gitlab = deps.gitlab;
  const meta = deps.meta || { get: () => null, put: () => {}, delete: () => {} };
  // v2.18：评审组合存储（server.js 注入）。缺省 null = 未装配，此时传 preset 会明确报错而不是静默忽略。
  const presets = deps.presets || null;
  // 生产装配有实例存储，MR 任务必须指定实例。
  const instances = deps.instances || null;

  const storeKey = (repo, base, target) => artifacts.storeKey(repo, base, target);
  const loadStore = (key) => artifacts.loadReview(key);
  const saveStore = (key, store) => artifacts.saveReview(key, store);
  // MR 产物定位器（与 http/api.js 同一实现：按 repo 反查、正反方向都比）
  const mrStoreLocator = createMrStoreLocator({ artifacts, gitlab });
  const activeActive = config.deployment?.mode === 'active-active';
  const idem = activeActive ? null : createIdempotency(meta);
  const claims = activeActive && require('../storage/pgClaims');
  const duplicate = (seen, key) => ({ ok: true, deduplicated: true, jobId: seen.jobId || '', key: seen.key || key });
  async function submit(key, body, ctx, expectKey, action) {
    if (!activeActive) return withKeyLock(submissionLocks, key, () => action());
    return meta.locks.run('submission', key, async () => {
      if (body.idem == null || body.idem === '') return action(ctx?.webhookClaim);
      const claim = await claims.claim(meta, 'externalSeen', body.idem);
      if (claim.dup) return duplicate(claim.seen, expectKey);
      try { return await action(claim.ticket); }
      finally {
        // 建任务的事务已将占位提交为 done；确认/校验短路或异常时只撤销未建任务的占位。
        await claims.release(meta, claim.ticket);
      }
    });
  }

  const getDataDir = () =>
    (site && typeof site.getDataDir === 'function' ? site.getDataDir() : os.tmpdir());

  const intentPreparer = createIntentPreparer({ llm, getDataDir, sharedArtifacts: activeActive && artifacts });
  const mrBgPreparer = createMrBackgroundPreparer({ llm });

  const kbsource = createKbSource({
    artifacts,
    locks: activeActive && meta.locks,
    dataDir: getDataDir,
    onSaved: () => { try { if (kb && typeof kb.bust === 'function') kb.bust(); } catch (e) { /* silent-ok: 清检索缓存失败不影响生成 */ } }
  });

  // ---- v2.9.0：生成/检查的文件过滤（跳过目录 / 跳过非代码文档，与 api.js 同口径）----
  function resolveSkip(body) {
    const s = (llm && typeof llm.loadSettings === 'function') ? llm.loadSettings() : {};
    const hasDirs = Object.prototype.hasOwnProperty.call(body || {}, 'skipDirs');
    const hasNc = Object.prototype.hasOwnProperty.call(body || {}, 'skipNonCode');
    const skipDirs = hasDirs ? parseSkipDirs(body.skipDirs) : parseSkipDirs(s.genSkipDirs || '');
    const skipNonCode = hasNc ? !!body.skipNonCode : !!s.genSkipNonCode;
    // v2.22.1（排查）：过滤是「有就生效、没有就全放过」的静默行为 —— 出了「文档没被跳过」
    // 这种问题时，光看代码猜不出来是「没传」还是「传了但被丢」。这条日志把三个输入都记下来。
    try {
      const line = `[skip] dirs=${JSON.stringify(skipDirs)} nonCode=${skipNonCode} ` +
        `(body.hasDirs=${hasDirs} body.hasNonCode=${hasNc} body.dirs=${JSON.stringify((body && body.skipDirs) || null)})`;
      if (deps.runlog && typeof deps.runlog.write === 'function') {
        deps.runlog.write({ kind: 'api', level: 'info', path: 'trigger.resolveSkip', status: 200, actor: 'system', res: line });
      }
      // 测试/排障时看 stdout 最直接（不写入数据目录，不污染运行日志的保留策略）
      if (process.env.CRV_DEBUG_SKIP === '1') process.stdout.write(line + '\n');
    } catch (e) { /* silent-ok: 日志失败不影响评审 */ }
    return { skipDirs, skipNonCode };
  }
  function skipActive(skip) { return !!(skip.skipNonCode || skip.skipDirs.length); }

  // ---- v2.17：工具选择 ----
  function toolSelectionOf(body, kind) {
    const raw = (body && body.tools && typeof body.tools === 'object') ? body.tools[kind] : undefined;
    return engineTools.normalizeToolIds(raw, kind);
  }
  function pickToolEntries(ids) {
    const models = (llm && typeof llm.modelToolEntries === 'function') ? llm.modelToolEntries() : [];
    const agents = (agent && typeof agent.agentToolEntries === 'function') ? agent.agentToolEntries() : [];
    return engineTools.pickByIds(models.concat(agents), ids || []);
  }

  // v2.9.3：AI 检查的本地 agent 评审器
  function agentRunnersForFindings() {
    if (!agent) return [];
    let list = agent.reviewAgentsInUse ? agent.reviewAgentsInUse() : [];
    if (typeof agent.mainRunner === 'function') {
      const main = agent.mainRunner();
      if (main && !list.some(r => r.label === main.label)) list = [main, ...list];
    }
    return list;
  }

  // 预检 + 实拉（git 知识库来源）：缺分支且用户没选 → 交回 needKbBranch
  async function prepareKb({ repo, target, body }) {
    const plan = (body && body.kbBranchPlan && typeof body.kbBranchPlan === 'object') ? body.kbBranchPlan : null;
    let pc;
    try { pc = await kbsource.precheck({ repo, target, plan }); }
    catch (e) {
      if (activeActive) throw e;
      return { branchMap: {}, warnings: [{ level: 'warn', text: '⚠ 知识库预检失败：' + e.message }] };
    }
    if (pc.missing.length && !plan) return { need: pc.missing };
    return await kbsource.applySync({ repo, branchMap: pc.branchMap });
  }

  // 同一份评审同时只允许一个任务在跑
  // v2.20（回链）：「同 key 不叠跑」只拦**同一类**任务（说明 vs 检查）。
  // 起因（实测）：webhook 一次要入队「说明 + 检查」，两者共用同一个评审 key，
  // 旧逻辑按 key 一刀切 —— 说明刚入队，检查就被判「已有任务在跑」，于是每次自动评审
  // 都只跑了一半，三种触发方（页面按钮 / MCP / webhook）里只有 webhook 会撞上。
  // 不同类型同时跑是安全的：说明写 hunks，检查写 findings，产物里不是同一块。
  // v2.22.7（用户报障：同一 MR 点两次，出现两个「AI 说明中…」任务同时在跑）：
  // 去重不能再只看 payload.key —— MR 场景的 key 会漂移：
  //   mrExpectKey 有三条路径（前端传的 key / 找已有产物 / 兜底 storeKey(repoId, base, target)），
  //   而 base/target 来自 clone 后的实际分支。两次请求几乎同时到达时，都可能在产物落盘前
  //   走兜底分支，算出不同 key → listByKey 互相看不见 → 去重失效。
  // 稳定身份是「MR 身份」：gitlab-mr:<projectId>!<iid>。用户确认的口径：
  //   · 同一 MR：说明 1 个 + 检查 1 个可并行（按类型隔离，v2.20 的结论不变）
  //   · 同类型重复触发：取消旧的、跑新的
  async function activeJobOf(key, type, mrIdentity) {
    try {
      let ids = [];
      if (mrIdentity && typeof queue.listActiveOfMr === 'function') {
        ids = await queue.listActiveOfMr(mrIdentity);
      } else if (key && typeof queue.listByKey === 'function') {
        ids = (await queue.listByKey(key, { activeOnly: true })).map(j => j.id);
      }
      const rows = [];
      for (const id of ids) {
        let j = null;
        // 单条任务读不到（已被清理/存储抖动）不该让「有没有在跑」整个判断失败，
        // 这一条当作不存在即可；真正读不到全部任务时下面的 rows 为空 → 返回 null（放行新任务）。
        try { j = await queue.get(id); } catch (e) {
          if (activeActive) throw e;
          j = null; /* silent-ok: 单机沿用跳过已清理记录的行为。 */
        }
        if (!j || j.done || !['pending', 'running'].includes(j.status)) continue;
        if (j.canceled) continue;              // 已点停止的不再算「在跑」
        rows.push(j);
      }
      const j = (type ? rows.filter(x => x && x.type === type) : rows)[0];
      if (!j) return null;
      return {
        id: j.id, type: j.type, label: j.label || '', key: (j.payload && j.payload.key) || key,
        progress: (j.progress || []).slice(-3).map(x => String(x))
      };
    } catch (e) { if (activeActive) throw e; return null; }
  }
  async function cancelAndWait(id, ms) {
    try { await queue.cancel(id); } catch (e) { return false; }
    const deadline = Date.now() + (ms || 6000);
    while (Date.now() < deadline) {
      try {
        const j = await queue.get(id);
        if (j && (j.done || TERMINAL_STATUSES.includes(j.status))) return true;
      } catch (e) { /* silent-ok: 读取失败时继续等待可确认的终态，不把一次读失败当成任务结束 */ }
      await new Promise(r => setTimeout(r, 150));
    }
    return false;
  }

  async function prepareReviewRun(body, busy, mr, key, files, est, kind, expectsAgent) {
    const replace = busy && (body.replaceActive || (mr && !body.missingOnly));
    const confirmedReplacement = body.replaceActive && body.confirmCost;
    let scope = { files, hunkIds: body.hunkIds };
    if (body.missingOnly && !confirmedReplacement) {
      scope = retryScope(body, files, await loadStore(key), kind, expectsAgent, false);
      if (scope.response) return scope;
    }
    if (est.confirmNeeded && !body.confirmCost) return { response: { ok: true, needConfirm: true, estimate: est } };
    if (busy && !replace) return { response: { ok: true, activeJob: busy } };
    if (replace && !await cancelAndWait(busy.id, 12000)) {
      return { response: bad(409, '旧任务尚未确认退出，请稍后重试') };
    }
    // 即使旧任务在用户选择替换时刚好退出，也要以收尾后的产物计算剩余范围。
    if (body.missingOnly && (replace || confirmedReplacement)) {
      return retryScope(body, files, await loadStore(key), kind, expectsAgent, confirmedReplacement);
    }
    return scope;
  }

  // ---- 鉴权上下文里的仓库白名单（viewer 只能评审 codeDir 之内）----
  function codeDirOf() {
    const siteCfg = (site && site.get && site.get()) || null;
    return (siteCfg && siteCfg.codeDir) ||
      path.join(getDataDir(), 'repos');
  }
  function repoAllowed(repo, user) {
    if (!(auth && auth.enabled)) return true;
    const sec = (config && config.security) || {};
    if (asBool(sec.allowOutsideCodeDir, false)) return true;
    if (rank(user && user.role) >= rank('developer')) return true;
    return pathUnderDir(repo, codeDirOf());
  }

  // 评论/处置署名（登录模式显示名优先；免登录 local）
  function actorOf(who) {
    if (!(auth && auth.enabled)) return 'local';
    const name = (who && (who.displayName || who.username)) || '';
    return name && name !== 'local' ? name : 'local';
  }

  // ---- intent 文本/文件二选一（文件必须落在 dataDir 或 codeDir 之内）----
  function intentFileAllowed(p) {
    const resolved = path.resolve(p);
    return pathUnderDir(resolved, getDataDir()) || pathUnderDir(resolved, codeDirOf());
  }
  function resolveIntentInput(body) {
    const intentFile = body && body.intentFile != null ? String(body.intentFile).trim() : '';
    const intent = body && body.intent != null ? String(body.intent) : '';
    if (intentFile) {
      if (!intentFileAllowed(intentFile)) {
        return { error: 'intentFile 路径越界（只允许站点数据目录或代码目录之内的文件）' };
      }
      try {
        const raw = fs.readFileSync(path.resolve(intentFile), 'utf8');
        return { raw, file: path.resolve(intentFile) };
      } catch (e) {
        return { error: '读取 intentFile 失败：' + e.message };
      }
    }
    return { raw: intent, file: '' };
  }

  // ---- 配置快照（不含密钥；intent 只落元信息）----
  function toolSnapshot(entries) {
    return (entries || []).map(e => ({
      id: String(e.id || ''),
      label: String(e.label || e.name || e.id || ''),
      kind: e.kind === 'agent' ? 'agent' : 'model'
    }));
  }
  function buildRunConfigSnapshot(payload, opts) {
    const o = opts || {};
    const tools = {};
    if (o.kind === 'explain' && o.pickedExplain) tools.explain = toolSnapshot(o.pickedExplain);
    if (o.kind === 'findings') {
      if (o.pickedCheck) {
        tools.check = toolSnapshot(o.pickedCheck);
      } else {
        tools.check = toolSnapshot((o.models || []).map(m => ({ id: m.id, label: m.name, kind: 'model' })))
          .concat(toolSnapshot((o.agentRunners || []).map(a => ({ id: a.id, label: a.label, kind: 'agent' }))));
      }
    }
    const snap = {
      at: new Date().toISOString(),
      kind: o.kind, ...(payload.historyRound ? { historyRound: payload.historyRound } : {}),
      by: o.by || '',
      via: o.via || 'ui',
      repo: payload.repo || '',
      base: payload.base || '',
      target: payload.target || '',
      baseSha: payload.baseSha || '',
      targetSha: payload.targetSha || '',
      useKb: !!payload.useKb,
      kbBranchMap: o.kbBranchMap || {},
      skipDirs: payload.skipDirs || [],
      skipNonCode: !!payload.skipNonCode,
      mode: payload.mode || null,
      flowchart: !!payload.flowchart,
      journey: !!payload.journey,
      autoCritic: !!payload.autoCritic,
      autoVerify: !!payload.autoVerify,
      viaAgent: !!payload.viaAgent,
      intent: {
        has: !!(o.intentInput && o.intentInput.raw),
        bytes: (o.intentInput && o.intentInput.raw ? o.intentInput.raw.length : 0),
        file: (o.intentInput && o.intentInput.file) || ''
      },
      mr: o.mr ? { iid: o.mr.iid, title: o.mr.title, author: o.mr.author } : null,
      backgroundFromDescription: !!o.backgroundFromDescription,
      tools
    };
    // v2.26（T4）：任务内并行度的三个数（全局 / 任务内 / 实际生效）如实记进快照 ——
    // 事后排查「这次为什么只跑了 2 路」时，不需要再去猜当时的设置。
    if (o.concurrency) snap.concurrency = o.concurrency;
    // v2.18：组合身份只在**有组合**时出现 —— 无 preset 的老快照字段逐字不变（老客户端/历史页无感）。
    // 只记 id/name/scope，不存展开快照用于复现（用户决策 1）；组合被删时历史按 name 显示「X（已删除）」。
    if (o.preset) {
      snap.preset = {
        id: String(o.preset.id || ''),
        name: String(o.preset.name || ''),
        scope: o.preset.scope === 'team' ? 'team' : 'personal'
      };
    }
    // 说明侧「前 3」截断的审计记录（total = 组合里有几个，used = 本次实际用了几个）
    if (o.presetTruncated) {
      snap.presetTruncated = { total: o.presetTruncated.total, used: o.presetTruncated.used };
    }
    return snap;
  }

  // ---- 运行历史（meta.runs[]，cap 20）+ 本次快照落盘 ----
  async function appendRun(key, run) {
    let store = await loadStore(key) || { repo: '', base: '', target: '', hunks: {}, contexts: {}, threads: {}, md: '', meta: null };
    if (run.mr) {
      store.mr = run.mr;
      store.repo ||= mrRepoIdOf(run.mr);
      store.base ||= run.runConfig.base;
      store.target ||= run.runConfig.target;
      store.historyStartedAt = run.historyStartedAt || run.runConfig.at;
    }
    store.meta = Object.assign({}, store.meta || {}, { runConfig: run.runConfig });
    store.meta.runs = (store.meta.runs || []).concat([
      { jobId: run.jobId, at: run.runConfig.at, kind: run.runConfig.kind, runConfig: run.runConfig }
    ]).slice(-20);
    // v2.27（任务状态管理规范 5.1/5.2）：把这次任务的**不可变快照**记进产物 meta。
    // 三件事各有用途，缺一样事后就说不清「现在这份产物属于哪个版本」：
    //   · currentRuns[kind] —— 写入隔离：旧 run 的迟到写入按它判定并丢弃（铁律 10）；
    //   · headSha          —— 来源比对基准：产物是否仍适用于当前 diff（铁律 9、11）；
    //   · inputHunkIds     —— 这次任务到底被要求处理哪几处（抢占后复用判定的输入）。
    if (run.snapshot) {
      const kind = run.runConfig && run.runConfig.kind === 'findings' ? 'findings' : 'generate';
      store.meta.currentRuns = Object.assign({}, store.meta.currentRuns || {}, { [kind]: run.snapshot.runId });
      if (run.snapshot.inputHeadSha) store.meta.headSha = run.snapshot.inputHeadSha;
      store.meta.runSnapshot = Object.assign({}, run.snapshot, { kind, jobId: run.jobId });
    }
    await saveStore(key, store);
  }

  // ---- 产物多版本：<key>.v<ts>.json（FIFO，config.storage.maxVersions 默认 10）----
  function maxVersionsOf() {
    const n = Number((config.storage && config.storage.maxVersions) || 10);
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 10;
  }
  async function archiveCurrentVersion(key) {
    const store = await loadStore(key);
    if (!store) return;
    if (artifacts.archiveReviewVersion) return artifacts.archiveReviewVersion(key, store, maxVersionsOf());
    const ts = versionStamp();
    if (typeof artifacts.saveVersion === 'function') await artifacts.saveVersion(key, ts, store);
    await pruneVersions(key);
  }
  async function pruneVersions(key) {
    if (typeof artifacts.listVersions !== 'function' || typeof artifacts.deleteVersion !== 'function') return;
    let list = [];
    try { list = await artifacts.listVersions(key); } catch (e) { /* silent-ok: 版本列表读取失败按空处理，不阻断归档 */ list = []; }
    list = (list || []).slice().sort((a, b) => String(a.version).localeCompare(String(b.version)));
    const max = maxVersionsOf();
    const overflow = list.slice(0, Math.max(0, list.length - max));
    for (const v of overflow) {
      try { await artifacts.deleteVersion(key, v.version); } catch (e) { /* silent-ok: 删除单个旧版本失败不影响其余滚动清理 */ }
    }
  }
  async function listVersionsOf(key) {
    if (!key || typeof artifacts.listVersions !== 'function') return [];
    return artifacts.listVersions(key);
  }

  // ---- 查询的 key 口径：repo+base+target 或 16 位 hex key ----
  function resolveQueryKey(query) {
    const q = query || {};
    const key = String(q.key || '').trim();
    if (key) return key;
    const repo = String(q.repo || '').trim();
    const base = String(q.base || '').trim();
    const target = String(q.target || '').trim();
    if (!repo || !base || !target) return '';
    return storeKey(repo, base, target);
  }

  const bad = (code, error, extra) => Object.assign({ ok: false, code, error }, extra || {});

  // =========================================================================
  // v2.18：评审组合（preset）—— 解析 / 互斥 / 失效 / 展开
  // =========================================================================
  // 为什么要在这里做（而不是 api.js）：triggerExplain / triggerFindings / estimate 是 REST 与 MCP 的
  // **单一事实来源** —— 在这一层展开，REST、MCP、Webhook、UI 四条入口自动一致，不需要各改一遍。
  //
  // 口径（设计 §1.3 / §1.4 / §1.5）：
  //   1. 没传 preset（undefined/null/空串）→ 返回 { none:true }，老路径逐字不变；
  //   2. 传了 preset 又与 tools / viaAgent / mode / arbitrator 同时出现 → 400 硬失败（不静默忽略：
  //      静默取其一会让调用方以为自己的参数生效了）；
  //   3. 解析（名字或 ID）在同一份「调用者可见集合」内做，看不到的按不存在处理；
  //   4. 命中后立刻校验引用：任何一个 id 不在当前工具池里 → 400 PRESET_STALE 并带 missing[]，
  //      绝不自动跳过（跳过等于悄悄跑了个残缺的评审）；
  //   5. 展开成 tools/viaAgent/mode/arbitrator：说明侧超 3 个**不报错**，取前 3 + 回 warnings。
  const LOCAL_USER = { username: 'local', displayName: '本地模式', role: 'owner', id: 'local' };

  /** 当前工具池（模型 + agent），与 api.js 的 pickToolEntries 完全同源 */
  function toolCatalog() {
    if (!presets) return [];
    return presets.catalog();
  }

  /**
   * 解析并展开一个组合。
   * @param {object} body 请求体
   * @param {object} ctx { user }
   * @param {'explain'|'check'} kind 展开用途（决定上限：explain=3 截断，check=全量）
   * @returns {Promise<object>} { none:true } | { error, reason, field, missing?, preset?, candidates? }
   *                            | { preset, ids, truncated, warnings, viaAgent, arbitrator, mode }
   */
  async function presetExpansion(body, ctx, kind) {
    const src = body || {};
    const user = (ctx && ctx.user) || LOCAL_USER;
    const rawRef = src.preset;
    const ref = String(rawRef === null || rawRef === undefined ? '' : rawRef).trim();
    if (!ref) return { none: true, warnings: [] };

    // 互斥：组合已包含「谁来做评审」与「用什么方式」，再传零散参数就是两套真相。
    // v2.19（T02）：仲裁工具与会话复用也是组合的属性，同样不许与 preset 同时出现
    // （尤其 sessionReuse：静默取其一会让调用方以为自己的选择生效了）。
    const conflicts = [];
    if (src.tools !== undefined && src.tools !== null) conflicts.push('tools');
    if (src.viaAgent !== undefined) conflicts.push('viaAgent');
    if (src.mode !== undefined) conflicts.push('mode');
    if (src.arbitrator !== undefined) conflicts.push('arbitrator');
    if (src.arbitratorTool !== undefined) conflicts.push('arbitratorTool');
    if (src.sessionReuse !== undefined) conflicts.push('sessionReuse');
    if (conflicts.length) {
      return {
        code: 400,
        reason: presetCore.REASON.CONFLICT,
        field: 'preset',
        error: `组合已包含评审者与方式，请不要同时传 ${conflicts.join(' / ')}`
      };
    }

    if (!presets) {
      return { code: 500, reason: presetCore.REASON.NOT_FOUND, error: '评审组合功能未启用（服务端未装配 presets）' };
    }

    const all = await presets.list();
    const parsed = presetCore.resolvePreset(ref, all, user);
    if (!parsed.preset) {
      // 空 ref 已在上面短路，这里只剩 NOT_FOUND / NAME_AMBIGUOUS，统一 400（文案自带下一步动作）
      return {
        code: 400,
        reason: parsed.reason,
        field: parsed.field || 'preset',
        error: parsed.error,
        candidates: parsed.candidates
      };
    }
    const one = parsed.preset;
    if (ctx?.via === 'webhook' && one.scope !== 'team') {
      return { code: 409, field: 'preset', error: '此组合是个人组合。请在实例中选择团队组合，或清空后按模式跑。' };
    }
    const meta = { id: one.id, name: one.name, scope: one.scope };

    // 引用失效 → 硬失败（入队之前拦住，不产生空任务/半份产物）
    const refs = presetCore.validateRefs(one, toolCatalog());
    if (!refs.ok) {
      return {
        code: 400, reason: refs.reason, field: 'preset', error: refs.error,
        missing: refs.missing, preset: meta
      };
    }

    const exp = presetCore.presetToolIds(one, kind === 'check' ? 'check' : 'explain', toolCatalog());
    if (exp.error) {
      return { code: 400, reason: exp.reason, field: exp.field || 'preset', error: exp.error, preset: meta };
    }
    const warnings = [];
    if (exp.truncated) {
      const note = presetCore.truncateWarning(one, exp.truncated, toolCatalog());
      if (note) warnings.push(note);
    }
    return {
      preset: meta,
      presetRecord: one,
      ids: exp.ids,
      truncated: exp.truncated || null,
      warnings,
      viaAgent: !!one.viaAgent,
      arbitrator: !!one.arbitrator,
      // v2.19（T02）：仲裁者与「会话复用」都随组合展开 —— 两条触发链路各自透传进 payload
      arbitratorTool: String(one.arbitratorTool || ''),
      sessionReuse: !!one.sessionReuse,
      mode: presetCore.deriveMode(one)
    };
  }

  /** 当前用户可见的组合（MCP list_presets / 未来 REST 复用） */
  async function listPresets(ctx) {
    const user = (ctx && ctx.user) || LOCAL_USER;
    if (!presets) return { presets: [] };
    return { presets: await presets.listDtos(user) };
  }

  // =========================================================================
  // v2.26：增量重跑规划 —— 「明确变化的」+「依赖受影响的」（确定性，零 LLM）
  // =========================================================================
  // 为什么放在 trigger：hunkIds 是**两侧共用**的输入，而它要靠本地仓库的真实 diff 才能算出来。
  // 放在这里，webhook / UI / MCP 谁调用都只有一份实现；让 api.js 自己算一套必然与引擎口径漂移。
  //
  // 口径（设计文档 §1.3）：说明与检查的边界**不同**。
  //   · 说明只回答「这处 diff 做了什么」→ 内容没变通常仍成立 → explain = 真实变化
  //   · 检查回答「在当前仓库状态下有没有问题」→ 依赖整个仓库语义
  //     → check = 真实变化 + 依赖受影响 + 同文件其他 hunk
  // 所以这里返回两个集合，绝不合成一个。
  //
  // 判不出来时（提取不到符号 / 仓库扫不完 / 全局型符号找不到引用）一律**保守扩大**，
  // 并在 plan.reason 里写清原因 —— 用户要知道「为什么这次多跑了几处」。
  /**
   * @param {{repo?:string, base?:string, target?:string, mr?:object, hunkIds?:string[], moved?:Array}} input
   *        hunkIds = 明确变化的改动；其余当前 hunk 视为「内容未变」的候选
   *        moved   = 只是行号变化、已按内容认领的处数（只用于进度与记账）
   * @returns {Promise<{ok:boolean, plan?:object, error?:string}>}
   */
  async function planIncremental(input) {
    const body = input || {};
    const changedIn = Array.isArray(body.hunkIds) ? body.hunkIds.map(String) : [];
    let localRepo = body.repo, localBase = body.base, localTarget = body.target;
    let mrResolved = null;   // v2.27（T8）：只用于推导仓库键，不参与任何既有判定
    if (body.mr) {
      const resolved = await resolveMrRepo(body.mr);
      if (!resolved.ok) return { ok: false, error: resolved.error || '拉取 MR 源码失败' };
      mrResolved = resolved;
      localRepo = resolved.repo;
      localBase = resolved.base;
      localTarget = resolved.target;
    }
    if (!localRepo || !localBase || !localTarget) return { ok: false, error: '缺少 repo / base / target' };

    let files = [];
    try {
      files = diffFilesCached(localRepo, localBase, localTarget);
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
    const allHunks = [];
    for (const f of files) {
      for (const h of f.hunks || []) {
        allHunks.push({ id: h.id, file: f.path, header: normalizeHeader(h.header), diffText: String(h.diffText || '') });
      }
    }
    const known = new Set(allHunks.map(x => x.id));
    const changed = changedIn.filter(id => known.has(id));
    // ---- v2.27（T8）增量影响判定的三个可选入参（缺省 = 模块内默认，行为与 v2.26 完全一致）----
    //  ① body.impactConfig：全局默认段 + 仓库级覆盖（形状见 core/repoKey.CONFIG_SPEC，逐字段合并）。
    //     **上游尚未提供**：settings 里还没有 incremental 段，api.js 也还没往这里透传。
    //     接上时把 settings.incremental（含 repos）原样传进来即可，不传不影响正确性，只影响「能省多少」。
    //  ② repoKey：`<来源>:<实例>:<全路径>`。MR 场景从**已解析的 mr** 推导（实例 id 由 resolveMrRepo
    //     注入，全路径取 pathWithNamespace，缺失时由 client 侧从 web_url 解析后填好）；
    //     本地仓库不用传 —— impact 内部会按 repoPath 归一成 `local:local:<绝对路径>`。
    //  ③ flowcharts：流程图结构化产物（callers/callees/bizChain/impacts）。
    //     v2.27 起 explainer 会把校验后的 structure 随流程图一起落盘（explainer.js 的 flowcharts[id].structure），
    //     这里优先用调用方显式传入的，否则从产物 store 里取 —— 有它聚类才拿得到调用链这个强信号。
    const fcFromStore = await (async () => {
      // 优先用调用方显式传入的；否则从**已有产物**里取（explainer v2.27 起把校验后的
      // structure 随流程图落盘）。有它聚类才拿得到调用链这个强信号；
      // 没有就退化为静态扫描 —— 更保守，不会产生错误结论，只是省得少。
      if (body.flowcharts && typeof body.flowcharts === 'object') return body.flowcharts;
      const k0 = String(body.key || '');
      if (!k0) return null;
      try {
        const st = await loadStore(k0);
        const mp = (st && st.flowcharts) || null;
        if (!mp) return null;
        const out = {};
        let n = 0;
        for (const [id, v] of Object.entries(mp)) {
          if (v && v.structure) { out[id] = v.structure; n++; }
        }
        return n ? out : null;
      } catch (e) {
        // 取不到不影响判定正确性（只影响能省多少），但必须留痕：
        // 否则后期排查「为什么聚类一直不命中」时只能靠猜。
        console.error('[argus][impact-fc] 读取流程图结构化载荷失败：' + String((e && e.message) || e).slice(0, 160));
        return null;
      }
    })();
    const impactRepoKey = String(body.repoKey || (mrResolved && mrResolved.mr
      ? repoKeyLib.makeRepoKey({
        source: 'gitlab',
        instanceId: mrResolved.mr.instanceId,
        pathWithNamespace: mrResolved.mr.projectPath,
        webUrl: mrResolved.mr.webUrl
      })
      : ''));
    const analysis = analyzeImpact({
      hunks: allHunks, changedIds: changed, repoPath: localRepo,
      config: body.impactConfig || null, repoKey: impactRepoKey,
      flowcharts: body.flowcharts || fcFromStore
    });
    const plan = buildPlan({
      changed,
      explain: analysis.explain,
      check: analysis.check,
      migrated: body.moved || [],
      symbols: analysis.symbols,
      reasons: analysis.reasons,
      inconclusive: analysis.inconclusive,
      reason: analysis.reason,
      scan: analysis.scan
    });
    return { ok: true, plan };
  }

  // =========================================================================
  // 触发说明（等价于 POST /api/generate）
  // =========================================================================
  async function triggerExplain(input, ctx) {
    const body = input || {};
    if (body.missingOnly && (!Array.isArray(body.hunkIds) || !body.hunkIds.length)) {
      return { ok: true, noTask: true, message: '当前范围没有待补的改动。' };
    }
    const user = (ctx && ctx.user) || { username: 'local', displayName: '本地模式', role: 'owner' };
    const allowRepo = (ctx && typeof ctx.allowRepo === 'function') ? ctx.allowRepo : () => true;
    const via = (ctx && ctx.via) || 'ui';
    const { repo, base, target, key, force, paths, useKb, viaAgent, flowchart, journey, autoCritic } = body;
    let hunkIds = body.hunkIds;

    // v2.18：组合优先 —— 解析 + 互斥 + 失效校验（全部在入队之前，任何失败都不产生空任务）
    const px = await presetExpansion(body, ctx, 'explain');
    if (px.error) return bad(px.code || 400, px.error, px);
    let explainSel = toolSelectionOf(body, 'explain');
    if (explainSel.error) return bad(400, explainSel.error);
    // 组合存在时：说明与流程图按组合内的工具选择，保留组合的 viaAgent 供旧客户端查看。
    let viaAgentEff = viaAgent;
    let presetMeta = null;
    let presetWarnings = [];
    let presetTruncated = null;
    let presetSessionReuse = null;
    if (px.preset) {
      explainSel = { ids: px.ids };
      viaAgentEff = px.viaAgent;
      presetMeta = px.preset;
      presetWarnings = px.warnings;
      presetSessionReuse = px.sessionReuse;
      if (px.truncated) presetTruncated = { total: px.truncated.total, used: px.truncated.used };
    }

    // MR 模式：先拉源码到本地，再走与本地仓库完全一致的路径（对齐 triggerFindings 的 mr 分支）。
    // repo/base/target 在 mr 模式下可省略，由 resolveMrRepo 填充本地 repo 与真实 source/target 分支。
    let mr = null;
    let kbBranchMap = {};
    let kbWarnings = [];
    let localRepo = repo, localBase = base, localTarget = target;
    if (body.mr) {
      const resolved = await resolveMrRepo(body.mr);
      if (!resolved.ok) return resolved;
      localRepo = resolved.repo;
      localBase = resolved.base;
      localTarget = resolved.target;
      mr = resolved.mr;
    } else {
      if (!repo || !base || !target) return bad(400, '缺少 repo / base / target');
      if (!validateRepo(repo)) return bad(400, '仓库无效');
      if (!allowRepo(repo)) return bad(400, '当前角色（viewer）只能评审代码克隆目录之内的仓库');
      for (const ref of [base, target]) {
        if (!isSafeRef(repo, ref)) return bad(400, `分支不存在或 ref 不合法：${ref}`);
      }
    }

    // MR 模式：key 用 MR 产物的 key（不是本地 clone 路径的 key，见 mrExpectKey 注释）
    let expectKey = storeKey(localRepo, localBase, localTarget);
    if (mr) expectKey = await mrExpectKey(mr, localBase, localTarget, key);
    if (!expectKey || (key && key !== expectKey && !(mr && await keyIsOtherInstance(key, mr)))) {
      return bad(400, mr ? 'key 与本次比对的 MR 不匹配' : 'key 与本次比对的仓库/分支不匹配');
    }
    if (body.idem != null && String(body.idem).length > 128) return bad(400, '幂等键过长（≤128 字符）');
    if (activeActive && body.idem != null && body.idem !== '') {
      // 已完成的请求在产物复用/估算的短路之前返回原 jobId，新请求仍须在提交时原子占位。
      const prior = await claims.previousExternal(meta, body.idem);
      if (prior) return duplicate(prior, expectKey);
    }

    // 背景说明：文本或文件（文件优先）
    const intentInput = resolveIntentInput(body);
    if (intentInput.error) return bad(400, intentInput.error);
    // v2.34.2：MR 态的 intent 提炼推迟到「MR 背景算出来之后」—— stripLeadingBackground
    // 必须先拿到 mrBackground，才能剥掉手动开窗时被预填、会被二次注入的同一段背景。
    // 非 MR 态保持原位置、原调用不变（行为一字不变）。
    let intentPrep = null;
    if (!mr) intentPrep = await intentPreparer.prepare(intentInput.raw, expectKey);

    // git 知识库来源：预检分支 + 实拉（mr 模式本地已有真实分支，跳过 prepareKb，与 triggerFindings 同口径）
    if (!body.mr) {
      const kbPrep = await prepareKb({ repo, target, body });
      if (kbPrep.need) return { ok: true, needKbBranch: kbPrep.need };
      kbBranchMap = kbPrep.branchMap;
      kbWarnings = kbPrep.warnings || [];
    }

    // sha 锚定
    const baseSha = revResolve(localRepo, localBase);
    const targetSha = revResolve(localRepo, localTarget);
    let store = await loadStore(expectKey);
    if (store && store.meta && (baseSha || targetSha)) {
      const m = Object.assign({}, store.meta);
      if (baseSha) m.baseSha = baseSha;
      if (targetSha) m.targetSha = targetSha;
      store.meta = m;
      await saveStore(expectKey, store);
    }
    const hasHunks = store && store.meta && Object.keys(store.hunks || {}).length;
    if (!force && !paths && !(hunkIds && hunkIds.length) && hasHunks) {
      return { ok: true, reused: true, key: expectKey };
    }

    let files = diffFilesCached(localRepo, localBase, localTarget);
    if (paths && paths.length) {
      files = files.filter(f => paths.includes(f.path));
      if (!files.length) return bad(400, '所选文件没有代码差异');
    }
    if (hunkIds && hunkIds.length) {
      const want = new Set(hunkIds);
      files = files.map(f => Object.assign({}, f, { hunks: f.hunks.filter(h => want.has(h.id)) }))
        .filter(f => f.hunks.length);
      if (!files.length) return bad(400, '这些改动已经不存在了，请刷新差异');
    }
    const skip = resolveSkip(body);
    const rawDiffFiles = files;                       // 过滤前的集合（范围判定要用它区分「没改动」和「全被跳过」）
    const fr = filterFiles(files, skip);
    files = fr.files;
    if (!files.length) {
      // v2.27（任务状态管理规范 2.3 / 铁律 6、7）：判定必须用**过滤后**的集合，且过滤后为空
      // **不是失败** —— 不建任务、返回结构化结论，由调用方按 completed_with_skips /
      // completed_no_changes 写「无需评审」。此前这里 400，webhook 记失败 → 评论变成
      // 「评审未能完成」，把「按规则跳过」说成了故障（用户实测踩到）。
      // 人工点击仍返回原来的错误文案（界面上是一句可操作的提示，不是故障话术）。
      const scope = ts.scopeVerdict({
        rawFiles: rawDiffFiles, keptFiles: [], skipped: fr.skipped,
        skipDirs: skip.skipDirs, skipNonCode: skip.skipNonCode
      });
      if (via !== 'webhook') {
        return bad(400, (!fr.skipped.length ? '两个分支没有代码差异' : skipNote(fr.skipped) + '，没有需要生成的文件'));
      }
      return {
        ok: true, noTask: true, key: expectKey, scope,
        allSkipped: scope.kind === 'all_skipped', noChanges: scope.kind === 'no_changes',
        skipped: fr.skipped, skipNote: skipNote(fr.skipped), kind: 'explain'
      };
    }

    // 高成本二次确认
    let est = await estimateCached(localRepo, localBase, localTarget, {
      paths: files.map(f => f.path), hunkIds: hunkIds || null, useKb: !!useKb, kind: 'explain', kb,
      kbBranchMap
    });
    let explainIds = null;
    let pickedExplain = null;
    if (explainSel.ids && explainSel.ids.length) {
      const picked = pickToolEntries(explainSel.ids);
      if (picked.missing.length) return bad(400, engineTools.unavailable(picked.missing[0]).error);
      explainIds = picked.picked.map(e => e.id);
      pickedExplain = picked.picked;
      const n = Math.max(1, explainIds.length);
      const verifyCost = explainpick.estimateVerifyCost(est, n);
      est = Object.assign({}, est, { totalIn: est.totalIn * n, totalOut: est.totalOut * n });
      est.estCost = +((est.estCost * n) + verifyCost).toFixed(2);
      est.confirmNeeded = est.estCost > 2 || est.totalIn > 120000;
      est.generatorCount = explainIds.length;
      // v2.19（T05）：调用量与预计时长（确认窗展示；与组合编辑页的就地确认条同一套算式）
      const agentGen1 = picked.picked.filter(e => e.kind === 'agent').length;
      const modelGen1 = picked.picked.length - agentGen1;
      const shape1 = { agentN: agentGen1, modelN: modelGen1, scoreN: picked.picked.length, hunks: est.totalHunks || 0, files: est.fileCount || (files && files.length) || 1 };
      est.estCalls = estimateCalls(shape1);
      est.estMinutes = estimateMinutes(shape1);
      est.priceNote += n >= 2
        ? `；多生成器择优 ×${n}（${picked.picked.map(e => e.label || e.name).join('、')}）+ 事实核查（每份候选一次核查）`
        : `；按勾选的生成器（${picked.picked.map(e => e.label || e.name).join('、')}）计价`;
    }
    const expectsAgent = pickedExplain ? pickedExplain.some(e => e.kind === 'agent') : !!viaAgentEff;
    const mrIdentity = mr ? identity.mrIdentityOf(mr) : '';
    return submit('generate:' + (mrIdentity || expectKey), body, ctx, expectKey, async claimTicket => {
      const busyG = await activeJobOf(expectKey, 'generate', mrIdentity);
      const run = await prepareReviewRun(body, busyG, mr, expectKey, files, est, 'explain', expectsAgent);
      if (run.response) return run.response;
      files = run.files;
      hunkIds = run.hunkIds;

      // 幂等键
      const idemKey = !activeActive && body.idem != null && body.idem !== '' ? String(body.idem) : '';
      if (idemKey) {
        const claim = await idem.claim('externalSeen', idemKey);
        if (claim.dup) {
          return {
            ok: true, deduplicated: true,
            jobId: (claim.seen && claim.seen.jobId) || '',
            key: (claim.seen && claim.seen.key) || expectKey
          };
        }
      }

      // 归档上一版产物（reused 已在上方短路，不会走到这里）
      await archiveCurrentVersion(expectKey);

      // MR description 提炼「项目背景知识」+ 与 intent 合并（放在 reused/needConfirm/deduplicated
      // 短路之后、构造 payload 之前：避免为待确认/复用/幂等命中白花一次 LLM 调用；
      // 提炼失败/空 → background=''，降级为仅 intent）。
      //
      // v2.34.2「手动点生成 AI 说明 == webhook 触发」口径（只对齐 preset 与最终 intent 两个字段）：
      //   · webhook 轮读「该 MR 所属实例当前的 autoReview.preset」并把 MR 描述提炼背景合进 intent；
      //     手动轮由前端按同一实例预选组合、把同一段背景预填进 textarea，后端在此复用已落盘背景
      //     并 strip 去重，两条链路最终 intent 一致。**不冻结历史快照**：实例配置以当前为准，
      //     因为 webhook 下次触发也是读当前配置，同源才一致（产物不新增 autoReviewSnapshot 字段）。
      //   · 「默认」不是「强制」：前端只预选（用户改下拉以用户为准），后端 preset 解析一字不改
      //     （保留「不指定」的权利与 presetExpansion 里的互斥约束）。
      //   · 不对齐字段：via / headSha / runId / paths / hunkIds / confirmCost / autoCritic /
      //     flowchart / journey / skipDirs / skipNonCode / explain / onActions / mode ——
      //     这些分别是「来源标记」「本次开关」「触发门槛」，本就应随触发方式不同而不同，
      //     强行对齐会抹掉来源语义、剥夺用户本次的选择。
      let mrBackground = '';
      let backgroundFromDescription = false;
      if (mr) {
        // 非 webhook 轮（手动 /api/generate 的 via='api' 与重跑）复用 webhook 轮已落盘的
        // store.mr.background：既省一次 LLM，又保证两轮用的是同一段提炼背景；
        // webhook 轮仍重新 prepare（MR 描述可能已更新，由它负责刷新）。
        // 找不到产物 / 读取失败 / 背景为空 → 静默回落到 prepare(mr.description)，绝不阻断。
        let reusedBg = '';
        if (via !== 'webhook') {
          try {
            const prevStore = await loadStore(expectKey);
            reusedBg = (prevStore && prevStore.mr) ? String(prevStore.mr.background || '').trim() : '';
          } catch (e) { reusedBg = ''; /* silent-ok: 取产物失败静默回落到重新提炼 */ }
        }
        if (reusedBg) {
          mrBackground = reusedBg;
          backgroundFromDescription = true;
        } else {
          const mrBg = await mrBgPreparer.prepare(mr.description);
          mrBackground = mrBg.background;
          backgroundFromDescription = mrBg.used;
        }
        // 去重接线：strip 必须作用在 intentPreparer.prepare **之前** —— prepare 会把原文提炼成
        // 要点，前缀不再等于背景原文，之后再比对必然失配。最终仍由下方 payload 里的
        // assembleBackground(mrBackground, intentPrep.intent) 合并一次。
        intentPrep = await intentPreparer.prepare(
          stripLeadingBackground(intentInput.raw, mrBackground), expectKey
        );
      }
      // 入队 payload 里的 mr 必须带实例标识：漏了会让产物算到旧 key 上（串台），
      // 而这是**静默**的 —— 所以这里硬失败，绝不悄悄退化成旧串。
      // 例外仅限「根本没装配实例存储」的内嵌/单测形态（此时不存在多实例，也就不存在串台）。
      if (mr && !String(mr.instanceId || '') && instances) {
        return bad(400, '这个 MR 没有所属的 GitLab 实例标识（instanceId），无法确定用哪套令牌，请重新导入后再试');
      }
      const storeMr = mrStoreMeta(mr, mrBackground);

      // v2.27（规范 5.1）：任务不可变快照。headSha 是「来源版本」，runId 是「这次运行的身份」——
      // 两者都进 payload：引擎落盘时盖章（sourceHeadSha）、写入时校验（runId 是否仍是当前有效 run）。
      // 没给 headSha（本地仓库场景没有 MR 提交号）时用 target 的 sha 兜底，仍在平台可证范围内。
      const headSha = String(body.headSha || (mr && mr.lastCommit) || targetSha || '');
      const runId = String(body.runId || ts.makeRunId(via === 'webhook' ? 'wh' : 'ui'));
      const wantFlowchart = !!flowchart && expectsAgent;
      const payload = {
        repo: localRepo, base: localBase, target: localTarget, key: expectKey, paths: paths || null, hunkIds: hunkIds || null,
        ...(ctx?.historyRound || busyG ? { historyRound: ctx?.historyRound || ts.makeRunId('review') } : {}),
        ...(ctx?.webhookEvent ? { webhookEvent: ctx.webhookEvent } : {}),
        ...(config.deployment?.mode === 'active-active' ? { jobOwner: via === 'webhook' ? 'gitlab-webhook' : user.username || 'local' } : {}),
        runId, headSha, inputHunkIds: (hunkIds || []).slice(), triggerSource: via,
        useKb: !!useKb, viaAgent: !!viaAgentEff, flowchart: wantFlowchart,
        tools: explainIds ? { explain: explainIds } : null,
        kbBranchMap, kbWarnings,
        autoCritic: !!autoCritic,
        ...(body.missingOnly ? { missingOnly: true, expectedAgent: expectsAgent } : {}),
        journey: !!journey,
        skipDirs: skip.skipDirs, skipNonCode: skip.skipNonCode,
        intent: assembleBackground(mrBackground, intentPrep.intent),
        intentRaw: intentPrep.intentRaw, intentFile: intentPrep.intentFile,
        mrBackground,
        baseSha, targetSha, mr,
        // 产物身份 repo：MR 产物必须挂 gitlab-mr:<pid>!<iid>（运行期 repo 是本地 clone 路径，
        // 引擎落盘时用这个字段，新建产物才不会把本地路径写成身份）。非 MR = null，口径不变。
        storeRepo: mr ? mrRepoIdOf(mr) : null,
        remaining: null,
        via
      };
      // v2.19（T02）：会话复用只在**有组合时**才进 payload（老 payload 形状逐字不变）。
      // 说明侧会把它透传给 agent（逐处调用与 genFlowchartsForFile 都读 payload.sessionReuse）。
      if (presetSessionReuse !== null) payload.sessionReuse = presetSessionReuse;
      // v2.26（增量重生成 T4）：增量规划随 payload 下发，引擎要在进度与产物里如实记账。
      // 只在真带规划时写，老 payload 形状一个字都不变。
      if (body.incremental) payload.incremental = body.incremental;
      // v2.22.6：把「这批生成器是从哪个组合展开的」记进 payload —— 进度文案要如实说明来源，
      // 否则用户选了组合、日志却说「已勾选 N 个生成器」，看起来像平台自作主张加了主模型。
      // 只在真有组合时写，老 payload 形状不变。
      if (px.preset) payload.preset = px.preset;
      const label = `AI 说明：${files.length} 个文件${fr.skipped.length ? `（已跳过 ${fr.skipped.length}）` : ''}` +
        `${explainIds && explainIds.length >= 2 ? `（${explainIds.length} 个生成器择优）` : ''}` +
        `${wantFlowchart ? '（含流程图）' : ''}${journey ? '（含走读旅程）' : ''}${autoCritic ? '（含审稿+改写）' : ''}`;
      const job = await queue.enqueue('generate', payload, label, claimTicket);

      const runConfig = buildRunConfigSnapshot(payload, {
        kind: 'explain', by: actorOf(user), via, pickedExplain, intentInput, kbBranchMap,
        mr: storeMr, backgroundFromDescription,
        // v2.26（T4）：任务内并行度的三个数（全局/任务内/生效）——
        // 读不到（老装配 / 单测注入的 llm 没这个方法）就不记，老快照字段逐字不变。
        concurrency: (llm && typeof llm.resolveIntra === 'function') ? llm.resolveIntra() : null,
        // v2.18：只记组合身份（id/name/scope），不存展开快照用于复现（用户决策 1）；
        // 说明侧被截断时额外记 {total,used}，历史里能查到「当时只用了前 3 个」
        preset: presetMeta, presetTruncated
      });
      await appendRun(expectKey, {
        jobId: job.id, runConfig, mr: storeMr, historyStartedAt: payload.historyStartedAt,
        snapshot: ts.runSnapshot({ runId, inputHeadSha: headSha, inputHunkIds: hunkIds || [], triggerSource: via })
      });

      if (idemKey) await idem.markDone('externalSeen', idemKey, { jobId: job.id, key: expectKey });

      // v2.18：warnings / preset 是可选字段 —— 无警示时不出现，老客户端无感
      const out = { ok: true, jobId: job.id, key: expectKey };
      if (presetWarnings.length) out.warnings = presetWarnings;
      if (presetMeta) out.preset = presetMeta;
      return out;
    });
  }

  // =========================================================================
  // 触发检查（等价于 POST /api/findings/generate）
  // =========================================================================
  async function triggerFindings(input, ctx) {
    const body = input || {};
    if (body.missingOnly && (!Array.isArray(body.hunkIds) || !body.hunkIds.length)) {
      return { ok: true, noTask: true, message: '当前范围没有待补的改动。' };
    }
    const user = (ctx && ctx.user) || { username: 'local', displayName: '本地模式', role: 'owner' };
    const allowRepo = (ctx && typeof ctx.allowRepo === 'function') ? ctx.allowRepo : () => true;
    const via = (ctx && ctx.via) || 'ui';
    const { repo, base, target, key, paths, useKb, mode, autoVerify } = body;
    let hunkIds = body.hunkIds;

    // v2.18：组合优先 —— 解析 + 互斥 + 失效校验（入队之前；PRESET_STALE 不产生空任务）
    const px = await presetExpansion(body, ctx, 'check');
    if (px.error) return bad(px.code || 400, px.error, px);
    let modeEff = mode;
    let presetMeta = null;
    let presetArbitrator = null;
    let presetArbitratorTool = null;
    let presetSessionReuse = null;
    if (px.preset) {
      modeEff = px.mode;                 // 与 detector 的 effectiveMode 同源推导（deriveMode）
      presetArbitrator = px.arbitrator;  // 组合说了算：false 必须能压过全局 settings.arbitratorEnabled=true
      presetArbitratorTool = px.arbitratorTool;
      presetSessionReuse = px.sessionReuse;
      presetMeta = px.preset;
    }

    // MR 模式：先拉源码到本地，再走与本地仓库完全一致的路径（对称 triggerExplain）。
    // repo/base/target 在 mr 模式下可省略，由 resolveMrRepo 填充本地 repo 与真实 source/target 分支。
    let mr = null;
    let kbBranchMap = {}, kbWarnings = [];
    let localRepo = repo, localBase = base, localTarget = target;
    if (body.mr) {
      const resolved = await resolveMrRepo(body.mr);
      if (!resolved.ok) return resolved;
      localRepo = resolved.repo;
      localBase = resolved.base;
      localTarget = resolved.target;
      mr = resolved.mr;
    } else {
      if (!repo || !base || !target) return bad(400, '缺少 repo / base / target');
      if (!validateRepo(repo)) return bad(400, '仓库无效');
      if (!allowRepo(repo)) return bad(400, '当前角色（viewer）只能评审代码克隆目录之内的仓库');
      for (const ref of [base, target]) {
        if (!isSafeRef(repo, ref)) return bad(400, `分支不存在或 ref 不合法：${ref}`);
      }
    }

    // MR 模式：key 用 MR 产物的 key（与 triggerExplain 同口径，见 mrExpectKey 注释）
    let expectKey = storeKey(localRepo, localBase, localTarget);
    if (mr) expectKey = await mrExpectKey(mr, localBase, localTarget, key);
    if (!expectKey || (key && key !== expectKey && !(mr && await keyIsOtherInstance(key, mr)))) {
      return bad(400, mr ? 'key 与本次比对的 MR 不匹配' : 'key 与本次比对的仓库/分支不匹配');
    }
    if (body.idem != null && String(body.idem).length > 128) return bad(400, '幂等键过长（≤128 字符）');
    if (activeActive && body.idem != null && body.idem !== '') {
      // 已完成的请求在产物复用/估算的短路之前返回原 jobId，新请求仍须在提交时原子占位。
      const prior = await claims.previousExternal(meta, body.idem);
      if (prior) return duplicate(prior, expectKey);
    }

    const intentInput = resolveIntentInput(body);
    if (intentInput.error) return bad(400, intentInput.error);
    // v2.34.2：同 triggerExplain —— MR 态的 intent 提炼推迟到「MR 背景算出来之后」再 strip；
    // 非 MR 态保持原位置、原调用不变（行为一字不变）。
    let intentPrep = null;
    if (!mr) intentPrep = await intentPreparer.prepare(intentInput.raw, expectKey);

    const agentOnly = modeEff === 'agent';
    const parallel = modeEff === 'parallel';
    const wantAgents = parallel || agentOnly;
    let checkSel = toolSelectionOf(body, 'check');
    if (checkSel.error) return bad(400, checkSel.error);
    if (px.preset) checkSel = { ids: px.ids };   // 检查侧全量（保存时已按上限 6 校验）

    let models = [];
    let agentRunners = [];
    let checkIds = null;
    let pickedCheck = null;
    if (checkSel.ids && checkSel.ids.length) {
      const picked = pickToolEntries(checkSel.ids);
      if (picked.missing.length) return bad(400, engineTools.unavailable(picked.missing[0]).error);
      checkIds = picked.picked.map(e => e.id);
      pickedCheck = picked.picked;
      models = picked.picked.filter(e => e.kind !== 'agent').map(e => Object.assign({ id: e.id }, e.cfg));
      agentRunners = picked.picked.filter(e => e.kind === 'agent').map(e => ({ label: e.label, cfg: e.cfg, id: e.id }));
    } else {
      models = agentOnly ? [] : llm.reviewModelsInUse(parallel ? 'parallel' : 'single');
      agentRunners = wantAgents ? agentRunnersForFindings() : [];
    }
    if (!models.length && !agentRunners.length) {
      return bad(400, checkIds
        ? '勾选的工具都不可用（可能已被停用或删除），请重新勾选'
        : (agentOnly
          ? '本地 agent 未开启或不可用（设置 → 本地 Agent 开启「用本地 code agent 解读」）'
          : '未配置任何可用模型或本地 agent（右上角「设置」）'));
    }

    let files = null, diffText = null;
    if (body.mr) {
      files = diffFilesCached(localRepo, localBase, localTarget);
    } else {
      const kbPrep = await prepareKb({ repo, target, body });
      if (kbPrep.need) return { ok: true, needKbBranch: kbPrep.need };
      kbBranchMap = kbPrep.branchMap;
      files = diffFilesCached(repo, base, target);
    }

    if (paths && paths.length) {
      files = files.filter(f => paths.includes(f.path));
      if (!files.length) return bad(400, '所选文件没有代码差异');
    }
    // v2.26（T2）：检查侧也要能只跑一批改动 —— 与 triggerExplain 同一套过滤逻辑，
    // 增量的 hunkIds 由调用方（webhook / UI）给，检查与说明跑**同一批**（用户口径：两侧一致）。
    if (hunkIds && hunkIds.length) {
      const want = new Set(hunkIds);
      files = files.map(f => Object.assign({}, f, { hunks: f.hunks.filter(h => want.has(h.id)) }))
        .filter(f => f.hunks.length);
      if (!files.length) return bad(400, '这些改动已经不存在了，请刷新差异');
    }
    const skip = resolveSkip(body);
    const rawDiffFiles = files;
    const fr = filterFiles(files, skip);
    files = fr.files;
    if (!files.length) {
      // 与 triggerExplain 同口径（规范 2.3 / 铁律 6、7）：过滤后为空不建任务、不报失败
      const scope = ts.scopeVerdict({
        rawFiles: rawDiffFiles, keptFiles: [], skipped: fr.skipped,
        skipDirs: skip.skipDirs, skipNonCode: skip.skipNonCode
      });
      if (via !== 'webhook') {
        return bad(400, (!fr.skipped.length ? '两个分支没有代码差异' : skipNote(fr.skipped) + '，没有需要检查的文件'));
      }
      return {
        ok: true, noTask: true, key: expectKey, scope,
        allSkipped: scope.kind === 'all_skipped', noChanges: scope.kind === 'no_changes',
        skipped: fr.skipped, skipNote: skipNote(fr.skipped), kind: 'findings'
      };
    }

    let est = estimateFromFiles(files, 'findings');
    if (checkIds) {
      const n = models.length;
      if (n > 0) {
        est.totalIn *= n; est.totalOut *= n;
        est.estCost = +(est.estCost * n).toFixed(2);
      } else {
        est.estCost = 0;
      }
      est.modelCount = n;
    } else if (parallel) {
      const n = Math.max(1, models.length);
      est.totalIn *= n; est.totalOut *= n;
      est.estCost = +(est.estCost * n).toFixed(2);
      est.modelCount = n;
    }
    if ((checkIds || wantAgents) && agentRunners.length) {
      est.agentCount = agentRunners.length;
      est.priceNote += `；本地 agent ×${agentRunners.length}（${agentRunners.map(r => r.label).join('、')}，按本机 CLI 计费，不计入上方估算）`;
    }
    if (checkIds) {
      est.priceNote += `；按勾选的 ${checkIds.length} 个工具计价（模型 ×${models.length}${agentRunners.length ? '、本地 agent ×' + agentRunners.length : ''}）`;
    }
    const mrIdentityF = mr ? identity.mrIdentityOf(mr) : '';
    return submit('findings:' + (mrIdentityF || expectKey), body, ctx, expectKey, async claimTicket => {
      const busyF = await activeJobOf(expectKey, 'findings', mrIdentityF);
      const run = await prepareReviewRun(body, busyF, mr, expectKey, files, est, 'findings');
      if (run.response) return run.response;
      files = run.files;
      hunkIds = run.hunkIds;

      const idemKey = !activeActive && body.idem != null && body.idem !== '' ? String(body.idem) : '';
      if (idemKey) {
        const claim = await idem.claim('externalSeen', idemKey);
        if (claim.dup) {
          return {
            ok: true, deduplicated: true,
            jobId: (claim.seen && claim.seen.jobId) || '',
            key: (claim.seen && claim.seen.key) || expectKey
          };
        }
      }

      await archiveCurrentVersion(expectKey);

      const baseSha = revResolve(localRepo, localBase);
      const targetSha = revResolve(localRepo, localTarget);

      // MR description 提炼「项目背景知识」+ 与 intent 合并（同 triggerExplain：短路后、payload 前）。
      // 口径与说明侧完全一致（只对齐 preset 与最终 intent；不对齐 via/headSha/runId/paths/
      // hunkIds/confirmCost/autoCritic/flowchart/journey/skipDirs/skipNonCode/explain/onActions/mode
      // 这些「来源标记 / 本次开关 / 触发门槛」），完整注释见上方 triggerExplain 的背景块。
      let mrBackground = '';
      let backgroundFromDescription = false;
      if (mr) {
        // 非 webhook 轮复用 webhook 轮已落盘的 store.mr.background（省一次 LLM、两轮同源）；
        // webhook 轮重新 prepare 以刷新 MR 描述变更。读不到/为空/异常 → 静默回落，绝不阻断。
        let reusedBg = '';
        if (via !== 'webhook') {
          try {
            const prevStore = await loadStore(expectKey);
            reusedBg = (prevStore && prevStore.mr) ? String(prevStore.mr.background || '').trim() : '';
          } catch (e) { reusedBg = ''; /* silent-ok: 取产物失败静默回落到重新提炼 */ }
        }
        if (reusedBg) {
          mrBackground = reusedBg;
          backgroundFromDescription = true;
        } else {
          const mrBg = await mrBgPreparer.prepare(mr.description);
          mrBackground = mrBg.background;
          backgroundFromDescription = mrBg.used;
        }
        // strip 在 prepare 之前（prepare 会把原文提炼成要点，之后再比对必然失配）；
        // 最终由下方 payload 的 assembleBackground(mrBackground, intentPrep.intent) 合并一次。
        intentPrep = await intentPreparer.prepare(
          stripLeadingBackground(intentInput.raw, mrBackground), expectKey
        );
      }
      if (mr && !String(mr.instanceId || '') && instances) {
        return bad(400, '这个 MR 没有所属的 GitLab 实例标识（instanceId），无法确定用哪套令牌，请重新导入后再试');
      }
      const storeMr = mrStoreMeta(mr, mrBackground);

      // v2.27（规范 5.1）：同说明侧的任务快照（检查侧单独一个 runId，互不作废写入）
      const headSha = String(body.headSha || (mr && mr.lastCommit) || targetSha || '');
      const runId = String(body.runId || ts.makeRunId(via === 'webhook' ? 'whf' : 'uif'));
      const payload = {
        repo: localRepo || null, base: localBase, target: localTarget, key: expectKey,
        ...(ctx?.historyRound || busyF ? { historyRound: ctx?.historyRound || ts.makeRunId('review') } : {}),
        ...(ctx?.webhookEvent ? { webhookEvent: ctx.webhookEvent } : {}),
        ...(config.deployment?.mode === 'active-active' ? { jobOwner: via === 'webhook' ? 'gitlab-webhook' : user.username || 'local' } : {}),
        runId, headSha, inputHunkIds: (hunkIds || []).slice(), triggerSource: via,
        paths: paths || null, useKb: !!useKb,
        mode: agentOnly ? 'agent' : (parallel ? 'parallel' : 'single'), diffText, mr,
        ...(agentRunners.length ? { expectedAgent: true } : {}),
        tools: checkIds ? { check: checkIds } : null,
        autoVerify: !!autoVerify,
        kbBranchMap, kbWarnings,
        skipDirs: skip.skipDirs, skipNonCode: skip.skipNonCode,
        intent: assembleBackground(mrBackground, intentPrep.intent),
        intentRaw: intentPrep.intentRaw, intentFile: intentPrep.intentFile,
        mrBackground,
        baseSha, targetSha,
        // 产物身份 repo（与 triggerExplain 同口径，见那里的注释）
        storeRepo: mr ? mrRepoIdOf(mr) : null,
        remaining: null,
        via
      };
      // v2.18：仲裁开关只在**有组合时**才进 payload（保持老 payload 形状逐字不变）。
      // detector 的判定：payload.arbitrator 存在 → 组合说了算；不存在 → 读全局 settings（老行为）。
      if (px.preset) { payload.sourcePresetId = px.preset.id; payload.preset = presetMeta; }
      if (presetArbitrator !== null) payload.arbitrator = presetArbitrator;
      // v2.26（T2）：增量时只检查这一批改动；不传就是全量（老 payload 形状因此逐字不变）
      if (hunkIds && hunkIds.length) payload.hunkIds = hunkIds;
      if (body.missingOnly) {
        payload.missingOnly = true;
        if (body.failedPaths?.length) payload.jobFailure = { paths: body.failedPaths, hunkIds: body.failedHunkIds, at: body.failureAt };
      }
      // v2.19（T02）：仲裁者（工具 id）与会话复用同样是组合属性，一起透传。
      if (presetArbitratorTool !== null) payload.arbitratorTool = presetArbitratorTool;
      if (presetSessionReuse !== null) payload.sessionReuse = presetSessionReuse;
      // v2.26（增量重生成 T4）：与说明侧同一份增量规划（谁重跑、为什么）
      if (body.incremental) payload.incremental = body.incremental;
      const label = `AI 评审发现：${files.length} 个文件${fr.skipped.length ? `（已跳过 ${fr.skipped.length}）` : ''}` +
        (checkIds
          ? ` · 勾选 ${checkIds.length} 个工具（模型 ×${models.length}${agentRunners.length ? '、agent ×' + agentRunners.length : ''}）`
          : (agentOnly ? ` · 本地 agent ×${agentRunners.length}` : (parallel ? ` · ${models.length + agentRunners.length} 个评审器并行` : '')));
      const job = await queue.enqueue('findings', payload, label, claimTicket);

      const runConfig = buildRunConfigSnapshot(payload, {
        kind: 'findings', by: actorOf(user), via,
        pickedCheck, models: checkIds ? null : models, agentRunners: checkIds ? null : agentRunners,
        intentInput, kbBranchMap,
        mr: storeMr, backgroundFromDescription,
        concurrency: (llm && typeof llm.resolveIntra === 'function') ? llm.resolveIntra() : null,
        preset: presetMeta
      });
      await appendRun(expectKey, {
        jobId: job.id, runConfig, mr: storeMr, historyStartedAt: payload.historyStartedAt,
        snapshot: ts.runSnapshot({ runId, inputHeadSha: headSha, inputHunkIds: hunkIds || [], triggerSource: via })
      });

      if (idemKey) await idem.markDone('externalSeen', idemKey, { jobId: job.id, key: expectKey });

      // v2.18：可选字段，无组合/无警示时不出现（老客户端无感）
      const out = { ok: true, jobId: job.id, key: expectKey };
      if (presetMeta) out.preset = presetMeta;
      return out;
    });
  }

  /**
   * MR 身份串：有实例 → 新串；没实例 → 旧串。
   * 生产装配（server.js 注入 instances）下 resolveMrRepo 一定会填上 instanceId，
   * 这里退化成旧串只可能发生在「未装配实例存储」的内嵌/单测形态。
   */
  function mrRepoIdOf(mr) {
    const inst = String((mr && mr.instanceId) || '').trim();
    if (inst) return identity.mrRepoId(inst, mr.projectId, mr.iid);
    return identity.mrRepoIdLegacy(mr.projectId, mr.iid);
  }

  // =========================================================================
  // MR 模式的产物 key（BugFix：MR 生成写回哪一份产物）
  // =========================================================================
  // MR 评审的产物挂在「MR 逻辑标识」下：repo = gitlab-mr:<projectId>!<iid>，
  // 而 resolveMrRepo 解析出来的 repo 是本地 clone 路径 —— 两者算出来的 storeKey 必然不同。
  // 若直接用本地路径的 key，生成/检查结果会写进**另一份**产物，用户眼前这份 MR 产物永远是空的
  // （现象：产物 hunks=0 / md=''，看起来像「生成没触发」，实际任务跑完写到了别处）。
  //
  // 三级口径（与 http/api.js 的 /api/files 完全一致，共用 core/mrstores.js）：
  //  · 前端带来的 key 属于同一个 MR → 直接沿用（UI 路径，写回用户当前打开的这份产物）；
  //  · 没带 key（外部 API / MCP 触发）→ 按 repo 反查已有产物，**正反两个方向都比**
  //    （历史产物有 base=source / target=target_branch 的反向形态，硬算一条公式会算到另一个 key 上，
  //     例如用户眼前那份是 storeKey('gitlab-mr:1!1','feature/drop-logger','main')，
  //     按 localBase/localTarget 硬算却得到 'main'/'feature/drop-logger' 的 key，方向相反）；
  //  · 确实没有已有产物 → 才按 MR 标识 + 真实分支新建。
  async function keyIsOtherInstance(key, mr) {
    if (!/^[0-9a-f]{16}$/.test(String(key))) return false;
    const store = await loadStore(key);
    const origin = identity.historyIdentity(store?.mr, store?.repo);
    const target = identity.historyIdentity(mr);
    return !!(origin?.instanceId && target?.instanceId && origin.instanceId !== target.instanceId);
  }
  async function mrExpectKey(mr, localBase, localTarget, frontKey) {
    const want = String(frontKey || '').trim();
    if (/^[0-9a-f]{16}$/.test(want)) {
      const st = await loadStore(want);
      const sm = (st && st.mr) || null;
      const owner = identity.historyIdentity(sm, st?.repo);
      const requested = identity.historyIdentity(mr);
      if (sm && owner && requested && owner.projectId === requested.projectId && owner.iid === requested.iid &&
          (instances ? !!owner.instanceId && owner.instanceId === requested.instanceId
            : (!owner.instanceId || !requested.instanceId || owner.instanceId === requested.instanceId))) return want;
    }
    const repoId = mrRepoIdOf(mr);
    const found = await mrStoreLocator.findMrEntry(repoId, localBase, localTarget);
    if (found && found.key) return found.key;
    const fallback = storeKey(repoId, localBase, localTarget);
    return await keyIsOtherInstance(fallback, mr) ? null : fallback;
  }

  // =========================================================================
  // MR 拉源码到本地（triggerExplain / triggerFindings 的 mr 模式共用前置）
  // =========================================================================

  /**
   * 拉代码凭据解析（v2.34）。
   * @param {object|null} inst 实例实体（已解密，含 token / gitAuth.secret）
   * @param {string} gitUrl 从 GitLab API 拿到的克隆地址
   * @returns {object|null} 认证描述；null = 没有实例信息 → 走老的无认证路径
   * @throws {Error} 目标不属于该实例 / 凭据缺失或解不开（gitFriendly=true，文案直接给用户）
   */
  function resolvePullAuth(inst, gitUrl) {
    if (!inst) return null;
    // SSH / scp 形态的地址（`git@host:group/repo.git`）**不走 http 凭据**：
    // 那种形态下「账号密码」根本没有能用的地方（走的是 SSH key），而且它是 v2.33 以前的
    // 既有形态（有些内网实例只给 SSH 地址）。一律回到老路径 —— 本次改动不能把这类部署弄挂，
    // 也不会把凭据发给任何人（ssh 地址上我们一个环境变量都不注入）。
    if (!/^https?:\/\//i.test(String(gitUrl || '').trim())) return null;
    const target = gitAuthLib.allowGitTarget(gitUrl, inst.baseUrl);
    if (!target.ok) throw gitAuthLib.gitAuthIssue(target.code, target.message, 502);
    const auth = gitAuthLib.authForInstance(inst);
    // host 交给 helper 做「目的校验」：git 若因任何原因去连别的 host，helper 不会吐出凭据
    return gitAuthLib.withHost(auth, target.host);
  }

  /**
   * 认证模式下拉取用的显式代理（`config.gitlab.pullProxy`）。
   * 为什么要这个配置项：认证模式下屏蔽了用户级 gitconfig，只在 `~/.gitconfig` 里配了
   * `http.proxy` 的部署会失去代理，而报错只会说「网络不可达」。这里给一个显式入口。
   * 环境变量那条路保持原样（git 自己读，NO_PROXY 也由 git 处理），不重复抄进来。
   * @returns {string} 空串 = 不下发
   */
  function gitPullProxy() {
    return String((config && config.gitlab && config.gitlab.pullProxy) || '').trim();
  }

  /**
   * 认证模式下的拉取总超时（毫秒）。
   * 配置项：`config.gitlab.pullTimeoutSec`（秒）。没配就用 git.js 的默认 120 秒。
   * 为什么要可配：内网大仓首次 clone 可能要几分钟，而 120 秒对「网络不通」来说是刚好合适。
   * @returns {number|undefined} undefined = 用默认值
   */
  function gitPullTimeoutMs() {
    const sec = Number((config && config.gitlab && config.gitlab.pullTimeoutSec) || 0);
    if (!(sec > 0)) return undefined;
    return Math.min(Math.floor(sec), 3600) * 1000;
  }

  async function resolveMrRepo(mrInput) {
    const projectId = mrInput && mrInput.projectId;
    const iid = mrInput && mrInput.iid;
    if (!projectId || iid == null) return bad(400, 'mr 需要 projectId 与 iid');
    if (!gitlab) return bad(502, 'GitLab 集成不可用');
    // v2.23：先解析「这个 MR 属于哪个 GitLab 实例」，再拿**那个实例**的 client。
    // 任务只接受明确归属；未归属产物留待预览认领或重新导入。
    let gl = gitlab;
    let instanceId = String((mrInput && mrInput.instanceId) || '').trim();
    if (instances && !instanceId) return bad(400, 'MR 尚未确认实例归属，请预览认领或在明确实例下重新导入');
    let instanceRec = null;
    if (typeof gitlab.resolveForRequest === 'function') {
      const resolved = await gitlab.resolveForRequest(instanceId);
      if (!resolved || !resolved.ok) {
        const body = (resolved && resolved.body) || {};
        return bad((resolved && resolved.status) || 400, body.error || 'GitLab 实例不可用');
      }
      gl = resolved.client;
      instanceRec = resolved.instance || null;
      instanceId = String((resolved.instance && resolved.instance.id) || instanceId);
    }
    if (!gl || typeof gl.getMRDiff !== 'function') return bad(502, 'GitLab 集成不可用');
    try {
      const { mr } = await gl.getMRDiff(projectId, iid);
      // 实例身份由「解析结果」注入，绝不从请求体/事件体反推
      if (instanceId) mr.instanceId = instanceId;
      if (instanceRec) Object.assign(mr, identity.displayInstance(instanceRec));
      const sourceProjectId = mr.sourceProjectId || mr.projectId;
      let gitUrl = '';
      if (typeof gl.getProject === 'function') {
        try {
          const proj = await gl.getProject(sourceProjectId);
          gitUrl = proj.httpUrlToRepo || proj.sshUrlToRepo || '';
        } catch (e) { /* silent-ok: getProject 失败交给下方统一的人话化 git 错误 */ }
      }
      if (!gitUrl) {
        throw new Error('无法从 GitLab 取到该项目的克隆地址（http_url_to_repo）');
      }
      // v2.34：拉代码凭据 + 目标校验（两件事必须一起做，见 gitlab/gitAuth.js）。
      //  · 没有实例记录（内嵌/单测形态）→ auth=null → 走老的无认证路径，行为不变；
      //  · 有实例 → 先校验「这个仓库地址属于这个实例」，再把凭据交给 credential helper。
      const auth = resolvePullAuth(instanceRec, gitUrl);
      const proxy = gitPullProxy();
      // v2.34：缓存目录按「实例 + 项目」隔离（原先只按项目名，两个实例的同名仓库会共用
      // 目录与 remote —— 那是串代码，不只是串目录）。老命名方式的目录不会被自动接管。
      const targetDir = path.join(codeDirOf(), mrCacheDirName(instanceId, sourceProjectId));
      // 同一项目（同一 targetDir）的并发 MR 冷启动会同时读到 dirState=='missing' 并都去 clone，
      // 后到者 502。整段「判断 → clone/fetch → 补分支」放进目录级锁里：后到者排队等先到者完成，
      // 再重新 dirState 判断（此时已是 repo，走 fetch）。
      return await withKeyLock(dirLocks, path.resolve(targetDir), async () => {
        const st = dirState(targetDir);
        if (st === 'file' || st === 'nonempty') {
          return bad(409, `本地已有同名非空目录（${targetDir}），不会覆盖；请清理或改用它`);
        }
        if (st === 'missing' || st === 'empty') {
          await cloneRepo(gitUrl, targetDir, {
            auth: auth || undefined, proxy, timeoutMs: gitPullTimeoutMs()
          });
        } else if (st === 'repo') {
          if (auth) {
            await fetchRepo(targetDir, null, { auth, gitUrl, proxy, timeoutMs: gitPullTimeoutMs() });
          } else {
            await fetchRepo(targetDir);
          }
        }
        if (!validateRepo(targetDir)) {
          return bad(502, '拉取源码后无法作为 git 仓库使用：' + targetDir);
        }
        // clone 只 checkout 默认分支，非默认分支仅留 refs/remotes/origin/*；而 `git diff base...target`
        // 需要两侧都能被本地解析 —— 这里补建本地跟踪分支，避免 isSafeRef / rev-parse 报 unknown revision。
        // force：这是平台管理的 MR 缓存 clone，amend / force push 后本地分支与远端分叉时也要对齐到
        // origin/*；否则 git diff 和后面的 agent 检出都停在旧提交，新 hunkId 会被判「已经不存在」。
        for (const b of [mr.sourceBranch, mr.targetBranch]) {
          if (b && !ensureLocalBranch(targetDir, b, { force: true })) {
            return bad(502, `拉取源码后找不到分支：${b}（本地与远端引用均缺失）`);
          }
        }
        // 对齐平台「base=基准 / target=目标」的语义：MR 的基准是 target_branch（main，比较的底），
        // 评审对象是 source_branch（feature，本次改动）。这样 git diff base...target 产出的是
        // source 相对 base 的增量（即 MR 的实际改动），而不是空 diff。
        return { ok: true, repo: targetDir, base: mr.targetBranch, target: mr.sourceBranch, mr };
      });
    } catch (e) {
      // v2.34：认证路径的错误已经是给人看的整句（分类 + 固定文案，不含 git 原始输出），
      // 不能再套一层 humanizeGitError —— 那层是给原始 stderr 用的，会把整句再包一遍。
      if (e && e.gitFriendly && e.message) return bad(e.status || 502, e.message);
      return bad(502, humanizeGitError(e, '克隆/拉取源码'));
    }
  }

  // =========================================================================
  // 查询接口
  // =========================================================================

  async function jobStatus(query) {
    const key = resolveQueryKey(query);
    let rows = [];
    if (key && typeof queue.listByKey === 'function') {
      try { rows = await queue.listByKey(key); } catch (e) { /* silent-ok: 列任务失败按空处理，不影响查询返回 */ rows = []; }
    }
    const jobs = (rows || []).map(j => {
      const out = {
        id: j.id, type: j.type, label: j.label || '', status: j.status,
        createdAt: j.createdAt, progress: (j.progress || []).slice(-20)
      };
      if (j.partial !== undefined && j.partial !== null) out.partial = j.partial;
      if (Array.isArray(j.failedPaths) && j.failedPaths.length) out.failedPaths = j.failedPaths;
      if (j.failureSummary) out.failureSummary = j.failureSummary;
      return out;
    });
    let latest = null;
    if (rows && rows.length) {
      const j = rows[0];
      latest = {
        id: j.id, status: j.status, done: ['done', 'failed', 'canceled'].includes(j.status),
        error: j.error || null, canceled: !!j.canceled,
        progress: (j.progress || []).slice(-20),
        partial: j.partial !== undefined ? j.partial : null,
        failedPaths: Array.isArray(j.failedPaths) ? j.failedPaths : null,
        failureSummary: j.failureSummary || null
      };
    }
    return { key, jobs, latest };
  }

  async function findingsQuery(query) {
    const key = resolveQueryKey(query);
    const severity = String((query && query.severity) || '').trim().toLowerCase();
    const status = String((query && query.status) || '').trim().toLowerCase();
    const limit = Math.max(1, Math.min(500, Number((query && query.limit) || 100) || 100));
    const store = await loadStore(key);
    const emptySummary = () => ({ total: 0, bySeverity: { blocker: 0, major: 0, minor: 0, info: 0 }, open: 0, adopted: 0, dismissed: 0 });
    if (!store) {
      return { key, generatedAt: null, summary: emptySummary(), blockers: [], findings: [] };
    }
    const sum = findingsSummary(store);
    let all = sum.all.slice();
    if (severity && SEVERITIES.includes(severity)) {
      const minRank = severityRank(severity);
      all = all.filter(f => severityRank(effectiveSeverity(f)) <= minRank);
    }
    if (status) all = all.filter(f => f.status === status);
    const findings = all.slice(0, limit).map(f => {
      const ctx = store.contexts && store.contexts[f.hunkId];
      return Object.assign({}, f, { severity: effectiveSeverity(f), file: (ctx && ctx.file) || f.file || '' });
    });
    const blockers = findings.filter(f => f.severity === 'blocker');
    return {
      key,
      generatedAt: (store.meta && store.meta.generatedAt) || null,
      summary: { total: sum.total, bySeverity: sum.bySeverity, open: sum.open, adopted: sum.adopted, dismissed: sum.dismissed },
      blockers,
      findings
    };
  }

  async function historyQuery(query) {
    const key = resolveQueryKey(query);
    const store = await loadStore(key);
    const versions = (await listVersionsOf(key)).map(v => ({ version: v.version, at: v.at || null, jobId: v.jobId || null, kind: v.kind || null }));
    if (!store) return { key, latest: null, runs: [], versions };
    const fsum = findingsSummary(store);
    const latest = {
      repo: store.repo || '',
      base: store.base, target: store.target,
      generatedAt: (store.meta && store.meta.generatedAt) || null,
      updatedAt: store.updatedAt || (store.meta && store.meta.generatedAt) || null,
      summary: { total: fsum.total, bySeverity: fsum.bySeverity, open: fsum.open },
      runConfig: (store.meta && store.meta.runConfig) || null,
      mr: (store.mr && { title: store.mr.title, author: store.mr.author, webUrl: store.mr.webUrl }) || null
    };
    const runs = (store.meta && store.meta.runs) || [];
    return { key, latest, runs, versions };
  }

  async function reviewVersion(query) {
    const key = String((query && query.key) || '').trim();
    const version = String((query && query.version) || '').trim();
    if (!/^[0-9a-f]{16}$/.test(key)) return bad(400, 'key 不合法');
    if (!/^[A-Za-z0-9_-]+$/.test(version)) return bad(400, 'version 不合法');
    if (typeof artifacts.loadVersion !== 'function') return bad(404, '当前存储不支持产物多版本');
    const store = await artifacts.loadVersion(key, version);
    if (!store) return bad(404, '该版本不存在');
    return { ok: true, store: ensureStoreShape(store) };
  }

  async function estimate(input, ctx) {
    const body = input || {};
    const { repo, base, target, paths, useKb, hunkIds, kind, mode } = body;
    // v2.18：组合先展开成与 tools 完全相同的形状，再走下面**同一套**算价分支
    // （明确要求：不允许出现第二套计价公式 —— 确认窗的价必须与实际执行一致）
    const px = await presetExpansion(body, ctx, kind === 'explain' ? 'explain' : 'check');
    if (px.error) return bad(px.code || 400, px.error, px);
    if (!repo || !base || !target) return bad(400, '缺少 repo / base / target');
    // repo 是 MR 逻辑标识（gitlab-mr:<pid>!<iid>）却没带 mr：给出可操作的说法，
    // 不要回一句「仓库无效」（validateRepo 现在对逻辑标识直接判否，也不会再去 spawn git）
    if (/^gitlab-mr:/.test(String(repo))) {
      return bad(400, 'MR 评审的估算请带上 mr:{projectId,iid}（repo 是逻辑标识，本机没有这个仓库）');
    }
    if (!validateRepo(repo)) return bad(400, '仓库无效');
    for (const ref of [base, target]) {
      if (!isSafeRef(repo, ref)) return bad(400, `分支不存在或 ref 不合法：${ref}`);
    }
    const skip = resolveSkip(body);
    let est;
    if (skipActive(skip)) {
      let files = diffFilesCached(repo, base, target);
      if (paths && paths.length) files = files.filter(f => paths.includes(f.path));
      const fr = filterFiles(files, skip);
      const fpaths = fr.files.map(f => f.path);
      est = fpaths.length
        ? await estimateCached(repo, base, target, { paths: fpaths, hunkIds: hunkIds || null, useKb: !!useKb, kind: kind || 'explain', kb })
        : estimateFromFiles([], kind || 'explain');
      if (fr.skipped.length) est.skipNote = skipNote(fr.skipped);
    } else {
      est = await estimateCached(repo, base, target, { paths, hunkIds: hunkIds || null, useKb: !!useKb, kind: kind || 'explain', kb });
    }
    const baseEst = { totalIn: est.totalIn, totalOut: est.totalOut, estCost: est.estCost, totalHunks: est.totalHunks };
    const basePriceNote = est.priceNote;
    if (mode === 'agent') {
      const runners = agentRunnersForFindings();
      est.modelCount = 0;
      est.estCost = 0;
      est.agentCount = runners.length;
      est.priceNote = `本地 agent ×${runners.length}（${runners.map(r => r.label).join('、')}；按本机 CLI 计费，不计入模型费用）`;
    } else if (mode === 'parallel') {
      const n = Math.max(1, llm.reviewModelsInUse('parallel').length);
      est.totalIn *= n; est.totalOut *= n;
      est.estCost = +(est.estCost * n).toFixed(2);
      est.modelCount = n;
      est.priceNote += `；多模型并行 ×${n}`;
      const agentRunners = agentRunnersForFindings();
      if (agentRunners.length) {
        est.agentCount = agentRunners.length;
        est.priceNote += `；本地 agent ×${agentRunners.length}（${agentRunners.map(r => r.label).join('、')}，按本机 CLI 计费，不计入估算）`;
      }
    }
    // 勾选工具时按勾选数重算（与 /api/estimate 同口径）
    const estKind = kind === 'explain' ? 'explain' : 'findings';
    // v2.18：有组合时，tools 就是组合展开的结果 —— 与用户手勾 tools 走同一套算式
    const toolsIn = px.preset
      ? { [kind === 'explain' ? 'explain' : 'check']: px.ids }
      : ((body && body.tools && typeof body.tools === 'object') ? body.tools : null);
    let selKind = estKind;
    if (toolsIn && !toolsIn[estKind === 'explain' ? 'explain' : 'check']) {
      if (toolsIn.explain) selKind = 'explain';
      else if (toolsIn.check) selKind = 'findings';
    }
    const selTool = px.preset
      ? { ids: px.ids }
      : toolSelectionOf(body, selKind === 'explain' ? 'explain' : 'check');
    if (selTool.error) return bad(400, selTool.error);
    if (selTool.ids && selTool.ids.length) {
      const picked = pickToolEntries(selTool.ids);
      if (picked.missing.length) return bad(400, engineTools.unavailable(picked.missing[0]).error);
      const modelN = picked.picked.filter(e => e.kind !== 'agent').length;
      const agentN = picked.picked.filter(e => e.kind === 'agent').length;
      const labels = picked.picked.map(e => (e.kind === 'agent' ? 'agent:' : '') + (e.label || e.name || e.id));
      if (selKind === 'explain') {
        const n = Math.max(1, picked.picked.length);
        const verifyCost = explainpick.estimateVerifyCost(baseEst, n);
        est.totalIn = baseEst.totalIn * n;
        est.totalOut = baseEst.totalOut * n;
        est.estCost = +(baseEst.estCost * n + verifyCost).toFixed(2);
        est.generatorCount = picked.picked.length;
        // v2.19（T05）：同上 —— 调用量 + 时长区间（前端成本块直接用，不再自己算一遍）
        const shape2 = {
          agentN: agentN, modelN, scoreN: picked.picked.length,
          hunks: baseEst.totalHunks || 0, files: est.fileCount || 1
        };
        est.estCalls = estimateCalls(shape2);
        est.estMinutes = estimateMinutes(shape2);
        est.priceNote = basePriceNote + (n >= 2
          ? `；多生成器择优 ×${n}（${labels.join('、')}）+ 事实核查（每份候选一次核查，按 ¥${verifyCost} 量级估算）`
          : `；按勾选的生成器（${labels.join('、')}）计价`);
      } else {
        est.modelCount = modelN;
        est.agentCount = agentN;
        est.totalIn = baseEst.totalIn * Math.max(1, modelN);
        est.totalOut = baseEst.totalOut * Math.max(1, modelN);
        est.estCost = modelN > 0 ? +(baseEst.estCost * modelN).toFixed(2) : 0;
        est.priceNote = basePriceNote + `；按勾选的 ${picked.picked.length} 个工具计价（模型 ×${modelN}` +
          (agentN ? `、本地 agent ×${agentN}（按本机 CLI 计费，不计入估算）` : '') + '）';
      }
      est.confirmNeeded = est.estCost > 2 || est.totalIn > 120000;
    }
    const outEst = { ok: true, estimate: est };
    // v2.18：说明侧超 3 个时，算价阶段就把同一句警示回给调用方（确认窗与生成的文案同源）
    if (px.preset && px.warnings && px.warnings.length) outEst.warnings = px.warnings;
    if (px.preset) outEst.preset = px.preset;
    return outEst;
  }

  return {
    triggerExplain, triggerFindings,
    jobStatus, findingsQuery, historyQuery, reviewVersion, estimate,
    presetExpansion, listPresets,
    // v2.26（增量重生成 T1）：算出「本次要重跑哪几处」—— 说明与检查共用同一份 hunkIds，
    // agent 不可用时按保守口径全部视为受影响（结果里如实带 degraded/reason）
    planIncremental,
    repoAllowed, storeKey, versionStamp,
    // v2.25：MR 模式的三个实体对外暴露 —— 「只生成走读旅程」也要按同一口径
    // ① 把 gitlab-mr:<pid>!<iid> 解析成本地检出路径（clone / fetch / 补分支，绝不动用户工作区）；
    // ② 算出「用户眼前那份 MR 产物」的 key（不用本地检出路径的 key）；
    // ③ MR 身份串（生成口径，唯一真源在 gitlab/identity.js）。
    // 暴露而不是在 http/api.js 再写一套：两条链路各写一份必然漂移，
    // 一旦漂移就是「旅程写进另一份产物」（现象：任务显示完成，抽屉里还是空的）。
    resolveMrRepo, mrExpectKey, keyIsOtherInstance, mrRepoIdOf
  };
}

module.exports = {
  createTriggerService, diffFilesCached, _diffCache: diffCache,
  // v2.34：MR 缓存目录命名规则（测试与实现同源，避免两处各写一份）
  mrCacheDirName,
  // v2.19（T05）：成本提示的两把尺子（前端就地确认条与后端确认窗必须同源）
  estimateCalls, estimateMinutes
};
