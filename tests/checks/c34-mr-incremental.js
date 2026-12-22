// tests/checks/c34-mr-incremental.js —— MR 增量提交自动增量刷新（验收点 C1~C8）
//
// 起因（用户实测 2026-12-03）：往 MR 分支推了新文件后再也不触发。
// 两道拦截：① autoReview.onActions 默认不含 update；② triggerExplain「有产物就 reused」。
// 平台其实早有「代码有没有变」的判定（core/diffparse.staleInfo 的 diffFingerprint / missing / orphan），
// 前端「重建这 N 处」用的就是它 —— 本次让 webhook 走同一套判定，不另造逻辑。
//
// 断言口径：写「用户看到产物怎么变」，不写中间变量。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const H = require('../lib/harness');
const { ROOT, createRunner, makeRepo } = H;
const APP = path.join(ROOT, 'app');
const { createApi } = require(path.join(APP, 'src/http/api'));
const { createArtifactStore } = require(path.join(APP, 'src/storage/artifactStore'));
const { createLlm } = require(path.join(APP, 'src/engine/llm'));
const { parseUnifiedDiff, decorateHunks, staleInfo } = require(path.join(APP, 'src/core/diffparse'));

const R = createRunner('MR 增量提交 → 自动增量刷新（C1~C8）');
let REPO_DIR = '';

function mockRes() {
  return {
    status: 0, body: '', headers: {},
    writeHead(c, h) { this.status = c; Object.assign(this.headers, h || {}); },
    setHeader(k, v) { this.headers[k] = v; },
    end(d) { this.body = d == null ? '' : String(d); },
    json() { try { return JSON.parse(this.body); } catch (e) { return null; } }
  };
}

const DIFF_V1 = 'diff --git a/drop.go b/drop.go\nnew file mode 100644\n--- /dev/null\n+++ b/drop.go\n@@ -0,0 +1,3 @@\n+package zap\n+\n+func Drop() {}\n';
// 增量：多了一个文件
const DIFF_V2 = DIFF_V1 + 'diff --git a/guard.go b/guard.go\nnew file mode 100644\n--- /dev/null\n+++ b/guard.go\n@@ -0,0 +1,4 @@\n+package zap\n+\n+func Guard() {}\n+\n';

function buildEnv(diffText, repoDir) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c34-'));
  const artifacts = createArtifactStore(null, dataDir);
  const llm = createLlm(dataDir);
  const s = llm.loadSettings();
  s.reviewModels = [{ id: 'main-model', name: 'm', provider: 'deepseek', apiKey: 'k', model: 'deepseek-chat', enabled: true }];
  s.defaultModelId = 'main-model';
  llm.saveSettings(s);

  const jobs = [];
  const queue = {
    enqueue: (type, payload, label) => { const j = { id: 'job-' + (jobs.length + 1), type, payload, label }; jobs.push(j); return j; },
    get: async (id) => jobs.find(j => j.id === id) || null,
    cancel: () => false,
    setPayload: (id, patch) => { const j = jobs.find(x => x.id === id); if (j) j.patch = patch; return !!j; },
    listByKey: async () => []
  };
  const meta = {
    _s: new Map(),
    async put(c, o) { if (!this._s.has(c)) this._s.set(c, new Map()); this._s.get(c).set(o.id, o); return o; },
    async get(c, i) { return (this._s.get(c) || new Map()).get(i) || null; },
    async delete(c, i) { (this._s.get(c) || new Map()).delete(i); },
    async list(c) { return [...(this._s.get(c) || new Map()).values()]; }
  };
  const notes = [];
  const gl = {
    _diff: diffText, _commit: 'sha1',
    configured: () => true, baseUrl: 'http://mock',
    getMRDiff: async () => ({
      mr: { projectId: '7', iid: '3', title: 'Add drop', sourceBranch: 'feature', targetBranch: 'main', sourceProjectId: '7', targetProjectId: '7', lastCommit: gl._commit, webUrl: 'http://mock/mr/3' },
      diffText: gl._diff
    }),
    postMRNote: async (p, i, body) => { notes.push({ api: 'post', body }); return { id: 200 + notes.length }; },
    editMRNote: async (p, i, id, body) => { notes.push({ api: 'edit', id, body }); return { id }; },
    getProject: async () => ({ id: '7', httpUrlToRepo: repoDir || '', sshUrlToRepo: '', defaultBranch: 'main', pathWithNamespace: 'g/p' }),
    verifyWebhook: () => ({ ok: true, event: { action: 'update', projectId: '7', iid: '3', lastCommit: gl._commit, title: 'Add drop', sourceBranch: 'feature', targetBranch: 'main' } }),
    idempotencyKey: (ev) => `mr-${ev.projectId}-${ev.iid}-${ev.lastCommit || 'na'}`
  };
  const api = createApi({
    artifacts, queue, meta, llm,
    agent: { agentStatus: async () => ({ ok: false }), reviewAgentsInUse: () => [] },
    config: { gitlab: { publicBaseUrl: 'http://10.0.0.9:8799', autoReview: { explain: true } } },
    appTitle: 'c34',
    kb: { buildBlock: async () => ({ block: '', used: 0 }), retrieve: async () => [] },
    rules: { load: () => ({}), save: d => d, deleteCustom: () => {} },
    gitlab: gl, archive: { archive: () => ({}), list: async () => [], readHtml: () => null, remove: () => {} },
    auth: { enabled: false, userOf: () => null }, site: { get: () => null, configured: false, getDataDir: () => dataDir },
    presets: { async list() { return []; }, async get() { return null; }, catalog: () => [] }
  });
  const call = async (method, url, body) => {
    const u = new URL(url, 'http://x');
    const res = mockRes();
    await api.handleApi({ url, method, headers: { 'x-gitlab-token': 't' } }, res, u.pathname, body || {}, null);
    return res;
  };
  return { api, call, artifacts, jobs, notes, gl, dataDir, queue };
}

// 在产物里伪造「第一次评审已完成」的状态（含指纹），模拟「上次已经生成过」
function seedDone(artifacts, diffText, modelName) {
  const key = artifacts.storeKey('gitlab-mr:7!3', 'main', 'feature');
  const files = decorateHunks(parseUnifiedDiff(diffText));
  const ids = [];
  const hunks = {};
  const contexts = {};
  for (const f of files) for (const h of f.hunks) {
    ids.push(h.id);
    hunks[h.id] = { file: f.path, body: `**改动逻辑**：${h.id} 的旧说明（不该被重跑）`, via: 'model', at: '2026-01-01T00:00:00Z' };
    contexts[h.id] = { file: f.path, header: h.header, diffText: h.diffText, lines: (h.lines || []).length };
  }
  const store = {
    repo: 'gitlab-mr:7!3', base: 'main', target: 'feature',
    mr: { projectId: '7', iid: '3', title: 'Add drop' },
    contexts, hunks, threads: {}, findings: {}, md: '',
    meta: { model: modelName || 'm', generatedAt: '2026-01-01T00:00:00Z', diffIds: ids, diffFingerprint: null }
  };
  // 用平台自己的指纹函数算，保证与生产同口径
  const { fingerprintOf } = require(path.join(APP, 'src/core/diffparse'));
  store.meta.diffFingerprint = fingerprintOf(ids);
  artifacts.saveReview(key, store);
  return { key, ids, hunks };
}

(async () => {
  R.begin();
  // 真实仓库的两个分支要和 mock 的 diff 对得上：trigger 会 clone 它再算 diff，
  // 仓库里没有 guard.go 时，传进去的 missing hunkId 会被判「这些改动已经不存在了」。
  // main：只有 main.go / drop.go；feature：再加 guard.go（对应 DIFF_V2）
  const repo = makeRepo(
    { 'main.go': 'package main\n' },
    { change: { files: { 'drop.go': 'package zap\n\nfunc Drop() {}\n', 'guard.go': 'package zap\n\nfunc Guard() {}\n\n' } } }
  );
  REPO_DIR = repo.dir;
  try {
    // ===================================================================
    // C4：只改描述（头提交没变）→ 不该触发
    // ===================================================================
    {
      const env = buildEnv(DIFF_V1, REPO_DIR);
      seedDone(env.artifacts, DIFF_V1);
      env.gl._commit = 'sha1';                      // 与 seed 时相同
      await env.call('POST', '/api/webhook/gitlab', { object_kind: 'merge_request' });
      await R.checkAsync('C4 只改描述/加标签（头提交未变）不触发任何任务',
        env.jobs.length === 0, '入队=' + JSON.stringify(env.jobs.map(j => j.type)));
    }

    // ===================================================================
    // C1/C2/C3/C7：推了新代码（头提交变了）→ 增量补新、不动旧、清孤儿、检查也跑
    // ===================================================================
    {
      const env = buildEnv(DIFF_V2, REPO_DIR);
      const seeded = seedDone(env.artifacts, DIFF_V1);   // 上次只生成过 drop.go
      const oldBody = seeded.hunks[seeded.ids[0]].body;
      env.gl._commit = 'sha2';                            // 新头提交
      // 让「说明侧」真的产出新 hunk（不打真模型：直接复用 explainer 的 mergeSave 语义不可行，
      // 这里只验证「入队的任务里带的 hunkIds 恰好是缺失的那几处」—— 用户可见的增量语义）
      const r = await env.call('POST', '/api/webhook/gitlab', { object_kind: 'merge_request' });
      const genJob = env.jobs.find(j => j.type === 'generate');
      const fndJob = env.jobs.find(j => j.type === 'findings');

      await R.checkAsync('C1 推送新代码后自动触发（不需要手点）',
        r.status === 200 && !!genJob, '入队=' + JSON.stringify(env.jobs.map(j => j.type)) + ' resp=' + (r.body || '').slice(0, 300));

      const targetIds = (genJob && genJob.payload && genJob.payload.hunkIds) || null;
      const newIds = Object.keys(Object.fromEntries(
        decorateHunks(parseUnifiedDiff(DIFF_V2)).flatMap(f => f.hunks.map(h => [h.id, 1]))
      ));
      const expectedMissing = newIds.filter(id => !seeded.ids.includes(id));
      // v2.26 口径变更（用户拍板）：不再「只补新增」，而是「明确变化的 ∪ 依赖受影响的」，且判定必须**确定性**
      // （符号提取 + 仓库引用扫描）。本场景新增的是 drop.go 之外的独立函数 Guard()，没有任何已存在的改动
      // 引用它、也不和它同文件 —— 所以老改动**不该**被重跑。两个方向都要卡住：
      //   ① 明确变化的必须在清单里；② 没被影响的别被扩大（否则等于每次都全量，增量白做）。
      const planInfo = (genJob && genJob.payload && genJob.payload.incremental) || null;
      // 两侧各看各的：说明只看真实变化，检查要走影响集 —— 合在一起看会漏掉「检查侧偷偷扩成全量」这种退步
      const checkIds = (fndJob && fndJob.payload && fndJob.payload.hunkIds) || null;
      await R.checkAsync('C2 说明只跑真实变化、检查跑影响集（能判出来时不扩大；判不出来才保守）',
        Array.isArray(targetIds) && expectedMissing.every(id => targetIds.includes(id)) &&
        Array.isArray(checkIds) && expectedMissing.every(id => checkIds.includes(id)) &&
        !!planInfo && Array.isArray(planInfo.explain) && Array.isArray(planInfo.check) &&
        planInfo.inconclusive === false &&
        seeded.ids.every(id => !targetIds.includes(id) && !checkIds.includes(id)),
        '说明 hunkIds=' + JSON.stringify(targetIds) + ' 检查 hunkIds=' + JSON.stringify(checkIds) +
        ' 期望含=' + JSON.stringify(expectedMissing) + ' 不该含=' + JSON.stringify(seeded.ids) +
        ' plan=' + JSON.stringify(planInfo && { inconclusive: planInfo.inconclusive, changed: planInfo.changed, check: planInfo.check, symbols: (planInfo.symbols || []).map(x => x.name) }));

      await R.checkAsync('C7 AI 检查也一并触发（不是只跑说明）', !!fndJob,
        '入队=' + JSON.stringify(env.jobs.map(j => j.type)));

      // C2 补充：旧说明确实没被覆盖（任务没跑，但产物不该被动过）
      const after = env.artifacts.loadReview(seeded.key);
      await R.checkAsync('C2b 旧改动的说明原样保留（不覆盖已有内容）',
        after && after.hunks[seeded.ids[0]] && after.hunks[seeded.ids[0]].body === oldBody,
        'body=' + JSON.stringify(after && after.hunks[seeded.ids[0]] && after.hunks[seeded.ids[0]].body).slice(0, 120));
      await R.checkAsync('C2c 只有说明、没有检查记录的未变改动仍待补检查',
        after && seeded.ids.every(id => !after.findingStates?.[id]), JSON.stringify(after?.findingStates));
    }

    // ===================================================================
    // C3：改动消失 → 孤儿说明该被识别出来（staleInfo 同口径）
    // ===================================================================
    {
      const env = buildEnv(DIFF_V1, REPO_DIR);
      const seeded = seedDone(env.artifacts, DIFF_V2);   // 上次有两个文件
      const files = decorateHunks(parseUnifiedDiff(DIFF_V1));
      const store = env.artifacts.loadReview(seeded.key);
      const st = staleInfo(store, files);
      await R.checkAsync('C3 已消失改动的说明被识别为孤儿（可清理），不会当成「还要重建」',
        st.orphanCount >= 1 && st.missingCount === 0,
        'orphan=' + st.orphanCount + ' missing=' + st.missingCount);
    }

    // ===================================================================
    // C5：同头提交重发只跑一次
    // ===================================================================
    {
      const env = buildEnv(DIFF_V2, REPO_DIR);
      seedDone(env.artifacts, DIFF_V1);
      env.gl._commit = 'sha3';
      const r1 = await env.call('POST', '/api/webhook/gitlab', { object_kind: 'merge_request' });
      const n1 = env.jobs.length;
      const r2 = await env.call('POST', '/api/webhook/gitlab', { object_kind: 'merge_request' });
      await R.checkAsync('C5 同一头提交的重发事件不重复跑',
        (r2.json() || {}).deduplicated === true && env.jobs.length === n1,
        '首次=' + n1 + ' 之后=' + env.jobs.length + ' resp=' + JSON.stringify(r2.json() || {}).slice(0, 120));
    }

    // ===================================================================
    // C9：MR 分支推了新提交 → 平台必须看到新代码（本地分支要跟上远端）
    //   实测根因：ensureLocalBranch 见「本地分支已存在」就直接返回 true，从不快进，
    //   于是推了新提交后 trigger 算出来的 diff 还是旧的 —— 传进去的新 hunkId 永远「不存在」。
    // ===================================================================
    {
      const env = buildEnv(DIFF_V2, REPO_DIR);
      seedDone(env.artifacts, DIFF_V1);
      env.gl._commit = 'sha6';
      const r = await env.call('POST', '/api/webhook/gitlab', { object_kind: 'merge_request' });
      const j = r.json() || {};
      const fails = j.failures || [];
      await R.checkAsync('C9 推送新提交后不再报「这些改动已经不存在了」（本地分支跟上了远端）',
        r.status === 200 && !fails.some(f => /已经不存在/.test(f.error || '')),
        'resp=' + JSON.stringify(j).slice(0, 240));
    }

    // ===================================================================
    // C6：增量触发时 MR 评论也要更新（任务跑了但评论不动 = 用户看不到）
    // ===================================================================
    {
      const env = buildEnv(DIFF_V2, REPO_DIR);
      seedDone(env.artifacts, DIFF_V1);
      env.gl._commit = 'sha4';
      const r = await env.call('POST', '/api/webhook/gitlab', { object_kind: 'merge_request' });
      const posted = env.notes.filter(n => n.api === 'post');
      await R.checkAsync('C6 增量触发会在 MR 留一条评论（跑完会更新成结论）',
        r.status === 200 && posted.length === 1 && /#\/review\/[0-9a-f]{16}/.test(posted[0].body),
        '评论=' + posted.length + ' body=' + (posted[0] || {}).body?.slice(0, 160));
    }

    // ===================================================================
    // C8：页面「重建这 N 处」仍然只跑它明确点名的那几处（不被自动增量口径带跑偏）
    //   v2.26 口径变更后，自动路径会额外带上「agent 判定受影响」的老改动；
    //   而用户手动点「重建这 N 处」就是明确指定 —— 必须逐字按用户给的那批跑，多跑等于偷偷花他的钱。
    // ===================================================================
    {
      const env = buildEnv(DIFF_V2, REPO_DIR);
      const seeded = seedDone(env.artifacts, DIFF_V1);
      env.gl._commit = 'sha5';
      await env.call('POST', '/api/webhook/gitlab', { object_kind: 'merge_request' });
      const genJob = env.jobs.find(j => j.type === 'generate');
      const autoIds = ((genJob && genJob.payload && genJob.payload.hunkIds) || []).slice().sort();

      // 手动路径的判定：stale.missing（前端「重建这 N 处」传给 doGenerate 的正是它）
      const store = env.artifacts.loadReview(seeded.key);
      const files = decorateHunks(parseUnifiedDiff(DIFF_V2));
      const manualIds = staleInfo(store, files).missing.slice().sort();

      const trigger = require(path.join(APP, 'src/trigger/trigger'));
      const svc = trigger.createTriggerService({
        artifacts: env.artifacts, queue: env.queue, meta: env.meta, llm: env.llm,
        agent: { agentToolEntries: () => [] }, kb: {}, gitlab: env.gl,
        config: { gitlab: { publicBaseUrl: 'http://10.0.0.9:8799' } },
        auth: { enabled: false, userOf: () => null }, site: { getDataDir: () => env.dataDir }
      });
      const manual = await svc.triggerExplain({
        mr: { projectId: '7', iid: '3', instanceId: 'gli_3f2a91c4' },
        force: true, confirmCost: true, hunkIds: manualIds
      }, { user: null, via: 'ui', allowRepo: () => true });
      const manualJob = manual && manual.jobId ? env.jobs.find(j => j.id === manual.jobId) : null;

      await R.checkAsync('C8 手动「重建这 N 处」仍只跑点名的那几处（不被自动增量口径扩成更多）',
        !!manualJob && JSON.stringify((manualJob.payload.hunkIds || []).slice().sort()) === JSON.stringify(manualIds) &&
        autoIds.length >= manualIds.length,
        'auto=' + JSON.stringify(autoIds) + ' manualIds=' + JSON.stringify(manualIds) +
        ' 手动任务=' + JSON.stringify(manualJob && manualJob.payload.hunkIds) + ' 入队=' + JSON.stringify(env.jobs.map(j => j.type)));
    }

    // ===================================================================
    // C11：影响集必须标「过时」（§1.4：不许把旧结论冒充成本轮结论）
    //   在重新检查跑完之前，界面要显示「重新检查中」，那几处的旧检查结论不算数。
    // ===================================================================
    {
      const env = buildEnv(DIFF_V2, REPO_DIR);
      const seeded = seedDone(env.artifacts, DIFF_V1);
      // 本场景上一轮也完成了检查，零发现同样是有效结论。只有旧说明不足以复用检查。
      const previous = env.artifacts.loadReview(seeded.key);
      previous.findingStates = Object.fromEntries(seeded.ids.map(id => [id, 'fresh']));
      env.artifacts.saveReview(seeded.key, previous);
      env.gl._commit = 'sha8';
      await env.call('POST', '/api/webhook/gitlab', { object_kind: 'merge_request' });
      const affected = env.jobs.find(j => j.type === 'findings')?.payload.hunkIds || [];
      const after = env.artifacts.loadReview(seeded.key);
      const stale = after.stale || {};
      const states = after.findingStates || {};
      const marked = affected.length > 0 && Object.keys(stale).length === affected.length && affected.every(id => !!stale[id]);
      const pending = affected.every(id => states[id] === 'pending');
      const reused = seeded.ids.length > 0 && seeded.ids.every(id => !stale[id] && states[id] === 'reused-unchanged');
      await R.checkAsync('C11 影响集里的改动被标「过时」（重新检查中）+ 四态可查，没受影响的标「内容未变复用」',
        marked && pending && reused,
        'affected=' + JSON.stringify(affected) + ' stale=' + JSON.stringify(Object.keys(stale)) +
        ' states=' + JSON.stringify(states));
    }

    {
      const env = buildEnv(DIFF_V2, REPO_DIR);
      const { key, ids: [id] } = seedDone(env.artifacts, DIFF_V1);
      const previous = env.artifacts.loadReview(key);
      previous.findingStates = { [id]: 'failed' };
      previous.stale = { [id]: { reason: '上轮重新检查失败' } };
      env.artifacts.saveReview(key, previous);
      env.gl._commit = 'sha8b';
      const result = await env.call('POST', '/api/webhook/gitlab', { object_kind: 'merge_request' });
      const after = env.artifacts.loadReview(key);
      const affected = env.jobs.find(j => j.type === 'findings')?.payload.hunkIds || [];
      await R.checkAsync('C11b 上轮重查失败的改动本轮未受影响，仍保留过时标记',
        result.status === 200 && affected.length > 0 && !affected.includes(id) &&
        after.findingStates[id] === 'failed' && after.stale[id]?.reason === previous.stale[id].reason);
    }

    // ===================================================================
    // C10：只是行号移动（内容没变）→ 说明/评论/发现要跟着搬，绝不当「改动消失」删掉
    //   根因：hunkId 含 hunk 头行号，文件开头插几行 → 同一文件的改动全部换 id，
    //   旧 id 变 orphan，清理逻辑把它们连评论与发现一起删光（用户数据）。
    // ===================================================================
    {
      const env = buildEnv(DIFF_V1, REPO_DIR);
      // 造一份「上一次的 id」：内容与 DIFF_V1 完全相同，只是 hunk 头行号不同（= 前面插了几行）
      const shiftedDiff = DIFF_V1.replace('@@ -0,0 +1,3 @@', '@@ -0,0 +6,3 @@');
      const oldHunkIds = decorateHunks(parseUnifiedDiff(shiftedDiff)).flatMap(f => f.hunks.map(h => h.id));
      const curIds = decorateHunks(parseUnifiedDiff(DIFF_V1)).flatMap(f => f.hunks.map(h => h.id));
      const key = env.artifacts.storeKey('gitlab-mr:7!3', 'main', 'feature');
      const store = {
        repo: 'gitlab-mr:7!3', base: 'main', target: 'feature',
        mr: { projectId: '7', iid: '3', title: 'Add drop' },
        hunks: {}, contexts: {}, threads: {}, findings: {}, comments: {}, flowcharts: {}, md: '',
        meta: { model: 'm', generatedAt: '2026-01-01T00:00:00Z', diffIds: oldHunkIds, diffFingerprint: null }
      };
      for (const old of oldHunkIds) {
        store.hunks[old] = { file: 'drop.go', body: '**改动逻辑**：用户攒下来的说明' };
        store.contexts[old] = { file: 'drop.go', header: '@@ -0,0 +6,3 @@', diffText: decorateHunks(parseUnifiedDiff(shiftedDiff))[0].hunks[0].diffText };
        store.threads[old] = [{ user: 'alice', text: '我追问过' }];
        store.findings[old] = [{ hunkId: old, severity: 'major', title: '老发现', status: 'adopted' }];
        store.comments[old] = [{ user: 'bob', text: '行级评论' }];
      }
      store.meta.diffFingerprint = require(path.join(APP, 'src/core/diffparse')).fingerprintOf(oldHunkIds);
      env.artifacts.saveReview(key, store);

      env.gl._commit = 'sha7';
      await env.call('POST', '/api/webhook/gitlab', { object_kind: 'merge_request' });
      const after = env.artifacts.loadReview(key);
      await R.checkAsync('C10 行号移动（内容没变）→ 说明/追问/评论/发现迁到新锚点，一处都没丢',
        curIds.every(id => after.hunks[id] && /用户攒下来的说明/.test(after.hunks[id].body)) &&
        curIds.every(id => after.threads[id] && after.threads[id].length === 1 &&
          after.findings[id] && after.findings[id].length === 1 &&
          after.comments[id] && after.comments[id].length === 1) &&
        oldHunkIds.every(id => !after.hunks[id]),
        'cur=' + JSON.stringify(curIds) + ' old=' + JSON.stringify(oldHunkIds) +
        ' 迁移后 hunks=' + JSON.stringify(Object.keys(after.hunks || {})) +
        ' findings=' + JSON.stringify(Object.keys(after.findings || {})));
    }
    // ===================================================================
    // C12：同一文件追加新代码（旧 hunk 行完全包含于新 hunk，且带新增行）→ 必须重新评审
    // 真实场景：MR 新增文件，amend 后往该文件里再追加一个函数；hunkId 变了但旧行仍在新 hunk 中，
    // 不能当成「hunk 合并/搬家」直接覆盖；否则 webhook 会误判 diff 指纹未变、不建任务。
    // ===================================================================
    {
      const DIFF_EXPANDED = 'diff --git a/drop.go b/drop.go\nnew file mode 100644\n--- /dev/null\n+++ b/drop.go\n@@ -0,0 +1,5 @@\n+package zap\n+\n+func Drop() {}\n+\n+func Extra() {}\n';
      const repoExpand = makeRepo(
        { 'main.go': 'package main\n' },
        { change: { files: { 'drop.go': 'package zap\n\nfunc Drop() {}\n\nfunc Extra() {}\n' } } }
      );
      try {
        const env = buildEnv(DIFF_EXPANDED, repoExpand.dir);
        const seeded = seedDone(env.artifacts, DIFF_V1);
        const oldId = seeded.ids[0];
        const curId = decorateHunks(parseUnifiedDiff(DIFF_EXPANDED)).flatMap(f => f.hunks.map(h => h.id))[0];
        env.gl._commit = 'shaExpand';
        const r = await env.call('POST', '/api/webhook/gitlab', { object_kind: 'merge_request' });
        const out = r.json() || {};
        const genJob = env.jobs.find(j => j.type === 'generate');
        const fndJob = env.jobs.find(j => j.type === 'findings');
        const genIds = (genJob && genJob.payload && genJob.payload.hunkIds) || [];
        const fndIds = (fndJob && fndJob.payload && fndJob.payload.hunkIds) || [];
        const after = env.artifacts.loadReview(seeded.key);
        await R.checkAsync('C12 同文件追加新行（旧 hunk 被新 hunk 包含）→ 不判指纹未变，新 hunk 重新生成说明与检查',
          r.status === 200 && out.unchanged !== true &&
          curId !== oldId && genIds.includes(curId) && fndIds.includes(curId) &&
          after.hunks && after.hunks[oldId] && !after.hunks[curId] &&
          !!(after.contexts && after.contexts[curId]),
          'status=' + r.status + ' unchanged=' + out.unchanged + ' reason=' + out.reason +
          ' old=' + oldId + ' cur=' + curId + ' gen=' + JSON.stringify(genIds) + ' fnd=' + JSON.stringify(fndIds) +
          ' hunks=' + JSON.stringify(Object.keys((after && after.hunks) || {})));
      } finally {
        repoExpand.rm();
      }
    }
  } finally {
    repo.rm();
    R.done();
  }
})().then(f => process.exit(f ? 1 : 0)).catch(e => { console.error(e); process.exit(1); });
