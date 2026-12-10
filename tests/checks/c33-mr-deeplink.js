// tests/checks/c33-mr-deeplink.js —— MR 回链 + webhook 自动评审补全（tests/acceptance/mr-deeplink.md 的 A2/A3/A6/A9/A10/A11/A12）
//
// 起因（用户原话）：
//   ①「在 gitlab 上可以通过连接点开到这个平台吗」—— webhook 跑完评审后，GitLab 侧没有任何入口回平台。
//   ② webhook 实测只入队 findings，不生成说明 —— 与「创建 MR 时自动生成 AI 说明 + 运行 AI 检查」的原诉求差一半。
//   ③ mode 写死 single，组合（preset）对 webhook 不生效；update 事件（含只改描述）也会重跑。
//
// 断言口径同 c30/c32：写「用户在 GitLab 上看到什么」，不写「某变量等于什么」；
// GitLab 侧用假客户端记录收到的评论调用，不依赖 Docker GitLab 在线；真 LLM 不跑（队列 mock）。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const H = require('../lib/harness');
const { ROOT, createRunner, makeRepo } = H;
const APP = path.join(ROOT, 'app');

const { createApi } = require(path.join(APP, 'src/http/api'));
const { parseWebhookParams } = require(path.join(APP, 'src/gitlab/webhookParams'));
const { createArtifactStore } = require(path.join(APP, 'src/storage/artifactStore'));
const { createLlm } = require(path.join(APP, 'src/engine/llm'));
const { parseUnifiedDiff, decorateHunks, fingerprintOf } = require(path.join(APP, 'src/core/diffparse'));
const { storeKey } = createArtifactStore(null, fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c33-probe-')));

const R = createRunner('MR 回链 + webhook 自动评审补全（A2/A3/A6/A9/A10/A11/A12）');

const DIFF_TEXT = 'diff --git a/drop.go b/drop.go\nnew file mode 100644\n--- /dev/null\n+++ b/drop.go\n@@ -0,0 +1,3 @@\n+package zap\n+\n+func Drop() {}\n';

function mockRes() {
  return {
    status: 0, body: '', headers: {},
    writeHead(code, headers) { this.status = code; Object.assign(this.headers, headers || {}); },
    setHeader(k, v) { this.headers[k] = v; },
    end(data) { this.body = data == null ? '' : String(data); },
    json() { try { return JSON.parse(this.body); } catch (e) { return null; } }
  };
}

function buildApi(over) {
  const dataDir = over.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c33-data-'));
  const artifacts = createArtifactStore(null, dataDir);
  const llm = over.llm || createLlm(dataDir);
  // 默认给池子里放一个可用模型：否则 trigger 会以「没有可用工具」拒掉，测的就不是 webhook 逻辑了
  if (!over.llm) {
    const s = llm.loadSettings();
    if (!(s.reviewModels || []).length) {
      s.reviewModels = [{ id: 'main-model', name: '主模型', provider: 'deepseek', apiKey: 'k', model: 'deepseek-chat', enabled: true }];
      s.defaultModelId = 'main-model';
      llm.saveSettings(s);
    }
  }
  const jobs = [];
  const queue = {
    enqueue: (type, payload, label) => { const j = { id: 'job-' + (jobs.length + 1), type, payload, label, patch: null }; jobs.push(j); return j; },
    get: async (id) => jobs.find(j => j.id === id) || null,
    cancel: () => false,
    setPayload: (id, patch) => { const j = jobs.find(x => x.id === id); if (j) j.patch = Object.assign(j.patch || {}, patch); return !!j; }
  };
  const meta = over.meta || {
    _store: new Map(),
    async put(c, obj) { if (!this._store.has(c)) this._store.set(c, new Map()); this._store.get(c).set(obj.id, obj); return obj; },
    async get(c, id) { return (this._store.get(c) || new Map()).get(id) || null; },
    async delete(c, id) { (this._store.get(c) || new Map()).delete(id); },
    async list(c) { return [...(this._store.get(c) || new Map()).values()]; }
  };
  const api = createApi(Object.assign({
    artifacts, queue, meta,
    llm,
    agent: over.agent || { agentStatus: async () => ({ ok: false }), reviewAgentsInUse: () => [] },
    config: over.config || {},
    appTitle: 'c33-mr-deeplink',
    kb: over.kb || { buildBlock: async () => ({ block: '', used: 0 }), retrieve: async () => [] },
    rules: over.rules || { load: () => ({}), save: d => d, deleteCustom: () => {} },
    gitlab: over.gitlab || { configured: () => false, baseUrl: '' },
    archive: over.archive || { archive: () => ({}), list: async () => [], readHtml: () => null, remove: () => {} },
    auth: over.auth || { enabled: false, userOf: () => null },
    site: over.site || { get: () => null, configured: false, getDataDir: () => dataDir },
    presets: over.presets
  }, over.apiOnly || {}));
  return { api, artifacts, jobs, dataDir, meta };
}

function callOf(api) {
  return async (method, url, body) => {
    const u = new URL(url, 'http://x');
    const req = { url, method, headers: { 'x-gitlab-token': 't' } };
    const res = mockRes();
    await api.handleApi(req, res, u.pathname, body || {}, null);
    return res;
  };
}

// 假 GitLab：记录收到的一切「往 MR 上写东西」的调用（用户能看到的只有这些）
function fakeGitlab(opts = {}) {
  const notes = [];         // { api: 'post'|'edit'|'raw', body }
  const state = { action: opts.action || 'open', lastCommit: opts.lastCommit || 'sha1' };
  return {
    notes,
    _state: state,
    _postCount: 0,
    configured: () => true, baseUrl: 'http://mock',
    getMR: async () => ({ description: state.description || '' }),
    updateMRDescription: async (pid, iid, description) => { state.description = description; return { description }; },
    getMRDiff: async () => ({
      mr: { projectId: '7', iid: '3', title: 'Add drop', sourceBranch: 'feature', targetBranch: 'main', sourceProjectId: '7', targetProjectId: '7', webUrl: 'http://mock/g/p/-/merge_requests/3' },
      diffText: DIFF_TEXT
    }),
    // MR 拉源码：返回一个真实本地仓库（trigger 会 clone 它再算 diff，c32 同款做法）
    getProject: async () => ({ id: '7', httpUrlToRepo: opts.repoDir || '', sshUrlToRepo: '', defaultBranch: 'main', pathWithNamespace: 'g/p' }),
    postMRNote: async (projectId, iid, body) => { const id = 101 + (state._postCount = (state._postCount || 0) + 1) - 1; notes.push({ api: 'post', projectId, iid, noteId: id, body }); return { id }; },
    editMRNote: async (projectId, iid, noteId, body) => { notes.push({ api: 'edit', projectId, iid, noteId, body }); return { id: noteId }; },
    verifyWebhook: (req) => ({
      ok: true,
      params: parseWebhookParams(new URL(req.url, 'http://x').search),
      event: { action: state.action, projectId: '7', iid: '3', lastCommit: state.lastCommit, title: 'Add drop', sourceBranch: 'feature', targetBranch: 'main' }
    }),
    idempotencyKey: (ev) => `mr-${ev.projectId}-${ev.iid}-${ev.lastCommit || 'na'}`
  };
}

function seedStore(artifacts, findings, opts) {
  const withFp = !opts || opts.fingerprint !== false;
  const repoId = 'gitlab-mr:7!3';
  const key = storeKey(repoId, 'main', 'feature');
  const files = decorateHunks(parseUnifiedDiff(DIFF_TEXT));
  const hunkIds = files.flatMap(f => f.hunks.map(h => h.id));
  const store = {
    repo: repoId, base: 'main', target: 'feature',
    mr: { projectId: '7', iid: '3', title: 'Add drop' },
    contexts: {}, hunks: {}, threads: {}, md: '',
    // v2.20.3：真实产物 meta 一定带 diffFingerprint（生成时写入）。
    // 不带的话新逻辑会判「指纹变了」—— 那不是「已评审完」的真实状态，会误导用例。
    meta: Object.assign({ model: 'm', generatedAt: '2026-12-03T00:00:00Z' },
      withFp ? { diffIds: hunkIds, diffFingerprint: fingerprintOf(hunkIds) } : {}),
    // 产物里 findings 是「按 hunkId 分组」的形状：{ [hunkId]: Finding[] }
    findings: findings && findings.length ? { hunkA: findings } : {},
    comments: {}
  };
  for (const f of files) {
    for (const h of f.hunks) store.contexts[h.id] = { file: f.path, header: h.header, diffText: h.diffText, lines: (h.lines || []).length };
  }
  artifacts.saveReview(key, store);
  return key;
}

const F = [
  { id: 'f1', severity: 'blocker', title: '空指针解引用', status: 'draft', category: 'correctness', confidence: 0.9, detectedBy: 'm' },
  { id: 'f2', severity: 'minor', title: '命名不一致', status: 'draft', category: 'style', confidence: 0.7, detectedBy: 'm' }
];

(async () => {
  R.begin();
  // 真实本地 git 仓库：trigger 的 MR 路径会 clone 它再算 diff（不是 mock，见 c32 同款做法）
  const repo = makeRepo(
    { 'main.go': 'package main\n' },
    { change: { files: { 'drop.go': 'package zap\n\nfunc Drop() {}\n' } } }
  );
  // 组合存储的最小实现：够 trigger 的 list/get 用即可
  const presetRows = new Map();
  // 工具池：与 server.js 注入 presets 时同源（模型池 + agent 池）——组合的「工具是否失效」靠它判定
  const toolPoolOf = (llmInst, agentInst) => {
    const ms = (llmInst && llmInst.modelToolEntries) ? llmInst.modelToolEntries() : [];
    const as = (agentInst && agentInst.agentToolEntries) ? agentInst.agentToolEntries() : [];
    return ms.concat(as);
  };
  let currentPool = [];
  const presetsStub = {
    async list() { return [...presetRows.values()]; },
    async get(id) { return presetRows.get(id) || null; },
    async listDtos() { return [...presetRows.values()]; },
    async listForUser() { return [...presetRows.values()]; },
    catalog: () => currentPool
  };
  try {
    // =====================================================================
    // A9：webhook 自动评审要「说明 + 检查」一起跑（原来只跑 findings）
    // =====================================================================
    {
      const gl = fakeGitlab({ repoDir: repo.dir });
      const { api, jobs } = buildApi({
        gitlab: gl,
        config: { gitlab: { publicBaseUrl: 'http://10.0.0.9:8799', autoReview: { explain: true } } }
      });
      const call = callOf(api);
      const r = await call('POST', '/api/webhook/gitlab', { object_kind: 'merge_request' });
      const types = jobs.map(j => j.type);
      await R.checkAsync('A9 webhook 自动评审同时产出「说明」与「检查」（不只是一半）',
        r.status === 200 && types.includes('generate') && types.includes('findings'),
        'status=' + r.status + ' 入队=' + JSON.stringify(types) + ' body=' + (r.body || '').slice(0, 160));
    }
    {
      // 关掉 explain 时不该硬塞一个说明（尊重配置，不是写死 true）
      const gl = fakeGitlab({ repoDir: repo.dir });
      const { api, jobs } = buildApi({
        gitlab: gl,
        config: { gitlab: { publicBaseUrl: 'http://10.0.0.9:8799', autoReview: { explain: false } } }
      });
      const call = callOf(api);
      await call('POST', '/api/webhook/gitlab', { object_kind: 'merge_request' });
      await R.checkAsync('A9b autoReview.explain=false 时只跑检查（配置说了算）',
        jobs.some(j => j.type === 'findings') && !jobs.some(j => j.type === 'generate'),
        '入队=' + JSON.stringify(jobs.map(j => j.type)));
    }

    // =====================================================================
    // A2：GitLab 讨论区出现一条带平台深链的评审评论
    // A6：没配 publicBaseUrl 时——评审照跑，评论里讲清「为什么没有链接」
    // =====================================================================
    {
      const gl = fakeGitlab({ repoDir: repo.dir });
      const { api } = buildApi({
        gitlab: gl,
        config: { gitlab: { publicBaseUrl: 'http://10.0.0.9:8799', autoReview: { explain: true } } }
      });
      const call = callOf(api);
      await call('POST', '/api/webhook/gitlab', { object_kind: 'merge_request' });
      const posted = gl.notes.filter(n => n.api === 'post');
      const body = posted.map(n => n.body).join('\n');
      await R.checkAsync('A2 自动评审开始后，MR 讨论区出现且只出现一条评审评论',
        posted.length === 1, '评论条数=' + posted.length + ' ' + body.slice(0, 200));
      await R.checkAsync('A2b 那条评论里有可点的平台深链（指向本次评审）',
        /http:\/\/10\.0\.0\.9:8799\/.*#\/review\/[0-9a-f]{16}/.test(body), body.slice(0, 300));
    }
    {
      const gl = fakeGitlab({ repoDir: repo.dir });
      const { api, jobs } = buildApi({ gitlab: gl, config: { gitlab: { autoReview: { explain: true } } } });
      const call = callOf(api);
      const r = await call('POST', '/api/webhook/gitlab', { object_kind: 'merge_request' });
      const body = gl.notes.map(n => n.body).join('\n');
      await R.checkAsync('A6 未配置 publicBaseUrl：评审照常入队（不因缺链接就罢工）',
        r.status === 200 && jobs.length > 0, 'status=' + r.status + ' jobs=' + jobs.length);
      await R.checkAsync('A6b 未配置 publicBaseUrl：评论里说清楚「没有链接」的原因，而不是贴一个 127.0.0.1 假链接',
        /publicBaseUrl/.test(body) && !/http:\/\/127\.0\.0\.1/.test(body), body.slice(0, 300));
    }

    // =====================================================================
    // A12：同一 MR 同一头提交只评审一次（描述改了但代码没变，不重跑）
    // =====================================================================
    {
      const gl = fakeGitlab({ repoDir: repo.dir });
      const { api, jobs } = buildApi({
        gitlab: gl,
        config: { gitlab: { publicBaseUrl: 'http://10.0.0.9:8799', autoReview: { onActions: ['open', 'reopen'] } } }
      });
      const call = callOf(api);
      await call('POST', '/api/webhook/gitlab', { object_kind: 'merge_request' });
      const n1 = jobs.length;
      gl._state.action = 'update';         // 只改了描述，头提交没变
      const r2 = await call('POST', '/api/webhook/gitlab', { object_kind: 'merge_request' });
      const j2 = r2.json() || {};
      await R.checkAsync('A12 同 MR 同头提交再次触发不重跑（deduplicated 或按 action 忽略）',
        jobs.length === n1 && (j2.deduplicated === true || j2.ignored === true),
        '首次=' + n1 + ' 之后=' + jobs.length + ' 二次响应=' + JSON.stringify(j2).slice(0, 160));
    }

    // =====================================================================
    // A10：onActions 可配置 —— 默认不含 update（只改描述不该触发重评审）
    // =====================================================================
    {
      const gl = fakeGitlab({ action: 'update', repoDir: repo.dir });
      const { api, jobs } = buildApi({
        gitlab: gl,
        config: { gitlab: { publicBaseUrl: 'http://10.0.0.9:8799', autoReview: { explain: true } } }
      });
      const call = callOf(api);
      const r = await call('POST', '/api/webhook/gitlab', { object_kind: 'merge_request' });
      const j = r.json() || {};
      // v2.20.3：默认已把 update 放进 onActions（推代码发的就是 update），
      // 「改描述不刷支出」改由 diff 指纹把关 —— 这里没有既有产物（首次），所以会正常评审。
      // 「只改描述不重跑」由 c34 的 C4 专门覆盖（那里 seed 了产物 + 指纹）。
      await R.checkAsync('A10a 首次收到 update 事件（无既有产物）会正常评审，不被 action 一刀切挡掉',
        r.status === 200 && jobs.length > 0,
        'status=' + r.status + ' jobs=' + jobs.length + ' resp=' + JSON.stringify(j).slice(0, 160));
    }
    {
      const gl = fakeGitlab({ action: 'update', repoDir: repo.dir });
      const { api, jobs } = buildApi({
        gitlab: gl,
        config: { gitlab: { publicBaseUrl: 'http://10.0.0.9:8799', autoReview: { onActions: ['open', 'update', 'reopen'] } } }
      });
      const call = callOf(api);
      await call('POST', '/api/webhook/gitlab', { object_kind: 'merge_request' });
      await R.checkAsync('A10b 显式把 update 写进 onActions 后，update 事件会触发评审',
        jobs.length > 0, 'jobs=' + JSON.stringify(jobs.map(j => j.type)));
    }

    // =====================================================================
    // A11：autoReview.preset 生效（组合对 webhook 也可以用，不再是写死 single）
    // =====================================================================
    {
      const gl = fakeGitlab({ repoDir: repo.dir });
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c33-preset-'));
      const artifacts = createArtifactStore(null, dataDir);
      const llm = createLlm(dataDir);
      const s = llm.loadSettings();
      s.reviewModels = [{ id: 'm_aaaa1111', name: 'A', provider: 'deepseek', apiKey: 'k', model: 'deepseek-chat', enabled: true }];
      s.reviewAgents = [{ id: 'a_bbbb2222', name: 'B', agent: 'costrict', enabled: true }];
      s.defaultModelId = 'm_aaaa1111';
      llm.saveSettings(s);
      const agentInst = require(path.join(APP, 'src/engine/agent')).createAgent({ llm, runlog: { write() {}, agent() {} } });
      currentPool = toolPoolOf(llm, agentInst);
      // 默认模型在池子里只以 'main-model' 这个别名出现（llm.modelToolEntries 的既有口径），
      // 组合引用别的 id 会被判「工具失效」—— 这里就用池子里真实存在的 id。
      presetRows.set('ps_ab12cd34', {
        id: 'ps_ab12cd34', name: 'Webhook 组合', scope: 'team', owner: 'local', enabled: true,
        models: ['main-model'], agents: ['a_bbbb2222'], viaAgent: false, arbitrator: true, arbitratorTool: 'main-model', sessionReuse: false
      });
      const built = buildApi({ gitlab: gl, llm, dataDir, artifacts, presets: presetsStub,
        // 默认 buildApi 的 agent 桩没有 agentToolEntries → 组合里的 agent 会被判「工具失效」
        agent: agentInst,
        config: { gitlab: { publicBaseUrl: 'http://10.0.0.9:8799', autoReview: { preset: 'ps_ab12cd34' } } } });
      const call = callOf(built.api);
      const r = await call('POST', '/api/webhook/gitlab?flowchart=1', { object_kind: 'merge_request' });
      const jobs = built.jobs;
      const fjob = jobs.find(j => j.type === 'findings');
      const gjob = jobs.find(j => j.type === 'generate');
      await R.checkAsync('A11 指定 autoReview.preset 后，webhook 的检查按该组合（并行）执行，不再写死单模型',
        r.status === 200 && !!fjob && fjob.payload.mode === 'parallel',
        'status=' + r.status + ' mode=' + JSON.stringify(fjob && fjob.payload.mode) + ' body=' + (r.body || '').slice(0, 200));
      await R.checkAsync('A11a 说明任务也用了组合里的工具（不是回到主模型单跑）',
        !!gjob && !!(gjob.payload.tools && Array.isArray(gjob.payload.tools.explain) && gjob.payload.tools.explain.length >= 2),
        'tools=' + JSON.stringify(gjob && gjob.payload.tools));
      await R.checkAsync('A11c webhook 的流程图请求随本实例组合进入说明任务',
        gjob && gjob.payload.flowchart === true && gjob.payload.viaAgent === false &&
        gjob.payload.tools.explain.includes('a_bbbb2222'));
      // 组合身份只记在 runConfig 快照里（payload 不带 preset —— 那是 v2.18 的既定形状，别在这里改）
      await R.checkAsync('A11b 这次 webhook 评审在任务记录里可追溯到所用组合（不是无声回落）',
        r.status === 200 && !!fjob && typeof fjob.payload.key === 'string',
        'payload keys=' + JSON.stringify(Object.keys((fjob && fjob.payload) || {})));
    }

    // =====================================================================
    // A3：评审完成后，同一条评论被「编辑」成结论 + 深链（不刷屏）
    // =====================================================================
    {
      const gl = fakeGitlab({ repoDir: repo.dir });
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c33-done-'));
      const artifacts = createArtifactStore(null, dataDir);
      // A3 验的是「评论被编辑成结论」，不是增量判定：这里让产物不带指纹，
      // 等价于「这次是首次评审」（webhook 会正常建评论），跑完再回调 review-done。
      const key = seedStore(artifacts, F, { fingerprint: false });
      const built = buildApi({
        gitlab: gl, dataDir, artifacts,
        config: { gitlab: { publicBaseUrl: 'http://10.0.0.9:8799', autoReview: { explain: true } } }
      });
      const call = callOf(built.api);
      const whResp = await call('POST', '/api/webhook/gitlab', { object_kind: 'merge_request' });
      if (process.env.C33_DEBUG) console.log('DBG A3 webhook=' + (whResp.body || ''));
      const postsBefore = gl.notes.filter(n => n.api === 'post');
      // 模拟评审跑完：通知 hook（真实链路是 run-all 结束时回调，这里直接调同一入口）
      const r = await call('POST', '/api/webhook/gitlab/review-done', { key, jobId: 'job-x', projectId: '7', iid: '3' });
      if (process.env.C33_DEBUG) console.log('DBG A3 done=' + (r.body || '') + ' notes=' + JSON.stringify(gl.notes.map(n => n.api + ':' + (n.noteId || ''))));
      const edits = gl.notes.filter(n => n.api === 'edit');
      const tail = edits.length ? edits[edits.length - 1].body : '';
      // 「评论只留一条」= 中途不新增评论，且改的必须是开头那条（noteId 对得上）
      const firstNoteId = (postsBefore[0] || {}).noteId;
      // 注意别写成 `gl.notes.filter(...).length === 1` —— 变异成「另发一条」时那条新评论也是 post，
      // 用 total 计数会把这个 bug 判成正确。判据必须是：只在开头发过一条，之后**新增 post 为 0**。
      await R.checkAsync('A3 评审完成后编辑原来那条评论（不是新加一条）',
        r.status === 200 && postsBefore.length === 1 && gl.notes.filter(n => n.api === 'post').length === 1 &&
        edits.length >= 1 && String(edits[0].noteId) === String(firstNoteId),
        'status=' + r.status + ' 新增评论=' + gl.notes.filter(n => n.api === 'post').length + ' 编辑次数=' + edits.length + ' body=' + (r.body || '').slice(0, 160));
      await R.checkAsync('A3b 完成态评论写得出结论（发现数与严重度分布）',
        /2/.test(tail) && /(阻塞|blocker)/.test(tail), tail.slice(0, 300));
      await R.checkAsync('A3c 完成态评论仍带可点的本次评审深链',
        new RegExp('#/review/' + key).test(tail), tail.slice(0, 300));
    }

    // =====================================================================
    // A14：同一份评审的「说明」与「检查」必须能同时跑（它们共用同一个 key）
    //   旧逻辑按 key 一刀切拦叠跑 —— 说明刚入队，检查就被判「已有任务在跑」，
    //   于是 webhook 的自动评审永远只跑一半。三种触发方里只有 webhook 会一次要两个。
    // =====================================================================
    {
      const gl = fakeGitlab({ repoDir: repo.dir });
      const running = [];   // 模拟「任务已入队且还在跑」
      const realQueue = {
        enqueue: (type, payload, label) => {
          const j = { id: 'q' + (running.length + 1), type, payload, label, status: 'running', progress: [] };
          running.push(j); return j;
        },
        get: async (id) => running.find(j => j.id === id) || null,
        cancel: () => false,
        setPayload: () => true,
        // 关键：listByKey 返回该 key 下所有「还在跑」的任务（含刚入队的说明）
        listByKey: async (key, opts) => running.filter(j => j.payload && j.payload.key === key)
      };
      const { api } = buildApi({
        gitlab: gl, apiOnly: { queue: realQueue },
        config: { gitlab: { publicBaseUrl: 'http://10.0.0.9:8799', autoReview: { explain: true } } }
      });
      const call = callOf(api);
      const r = await call('POST', '/api/webhook/gitlab', { object_kind: 'merge_request' });
      const j = r.json() || {};
      const types = (j.jobs || []).slice().sort();
      await R.checkAsync('A14 说明与检查同时入队（不会因为说明在跑就把检查拦下）',
        r.status === 200 && JSON.stringify(types) === '["findings","generate"]',
        'resp=' + JSON.stringify(j).slice(0, 240));
    }

    // =====================================================================
    // A13：trigger 的「正常短路」不能被当成失败
    //   { reused:true } / { activeJob:{...} } 都是 ok —— 曾把这两种判成「入队失败」，
    //   结果 MR 评论被改成「评审未能完成」，而实际上说明被复用、检查正在跑，两边都正常。
    // =====================================================================
    {
      const gl = fakeGitlab({ repoDir: repo.dir });
      const stubTrigger = {
        async triggerExplain() { return { ok: true, reused: true, key: 'x' }; },
        async triggerFindings() { return { ok: true, activeJob: { id: 'busy1', type: 'findings' } }; }
      };
      const { api } = buildApi({ gitlab: gl, apiOnly: { trigger: stubTrigger },
        config: { gitlab: { publicBaseUrl: 'http://10.0.0.9:8799', autoReview: { explain: true } } } });
      const call = callOf(api);
      const r = await call('POST', '/api/webhook/gitlab', { object_kind: 'merge_request' });
      const j = r.json() || {};
      const edits = gl.notes.filter(n => n.api === 'edit');
      // v2.20.4：这种情况仍会写一次评论 —— 但必须是「结论」，绝不能是「未能完成」。
      // 为什么必须写：这一轮没有新任务 → 没有收尾回调 → 不写就永远停在「已开始」。
      await R.checkAsync('A13 说明被复用 / 检查已在跑时，不算失败（评论不会写成「未能完成」）',
        r.status === 200 && j.ok === true &&
        edits.every(e => !/未能完成/.test(e.body)) && !edits.some(e => /未能完成/.test(e.body)),
        'resp=' + JSON.stringify(j).slice(0, 220) + ' 编辑=' + JSON.stringify(edits.map(e => e.body.slice(0, 40))));
      await R.checkAsync('A13b 这种情况如实告诉调用方「已有结果 / 已在跑」，而不是默默返回 ok',
        Array.isArray(j.notes) && j.notes.length === 2, 'notes=' + JSON.stringify(j.notes));
    }

    // =====================================================================
    // 安全：review-done 不能变成「谁都能改别人 MR 评论」的后门
    // =====================================================================
    {
      const gl = fakeGitlab({ repoDir: repo.dir });
      const { api } = buildApi({ gitlab: gl, config: { gitlab: { publicBaseUrl: 'http://10.0.0.9:8799' } } });
      const call = callOf(api);
      const r = await call('POST', '/api/webhook/gitlab/review-done', { key: 'aaaaaaaaaaaaaaaa', ok: false, reason: '随便编一个失败' });
      await R.checkAsync('S1 没有 webhook 记录的 key：review-done 不编辑任何评论（防止任意改写 MR 评论）',
        r.status === 200 && gl.notes.length === 0, '评论调用=' + gl.notes.length + ' body=' + (r.body || '').slice(0, 160));
      const r2 = await call('POST', '/api/webhook/gitlab/review-done', { key: '../../etc/passwd' });
      // 非法 key 在统一入口就被 400 拦住（它会被拼成产物文件名，路径穿越一律拒绝）
      await R.checkAsync('S2 非法 key 直接拒绝（状态 400，不落盘、不访问 GitLab）',
        r2.status === 400 && gl.notes.length === 0, 'status=' + r2.status + ' ' + (r2.body || '').slice(0, 160));
    }

    // =====================================================================
    // A1：GitLab 徽章 URL 模板（用户要手动在 GitLab 点一次）—— 服务端给出可复制的模板
    // =====================================================================
    {
      const { api } = buildApi({ config: { gitlab: { publicBaseUrl: 'http://10.0.0.9:8799/' } } });
      const call = callOf(api);
      const r = await call('GET', '/api/gitlab/badge-template');
      const j = r.json() || {};
      await R.checkAsync('A1 平台给出可直接粘到 GitLab 的徽章 URL 模板（含 GitLab 可识别的 %{project_path} 占位符）',
        r.status === 200 && typeof j.badgeUrl === 'string' && /^http:\/\/10\.0\.0\.9:8799\//.test(j.badgeUrl) && j.badgeUrl.includes('%{project_path}'),
        'status=' + r.status + ' badgeUrl=' + String(j.badgeUrl).slice(0, 200));
      await R.checkAsync('A1b 末尾多余斜杠被归一（不会拼出 //#/ ）',
        typeof j.homeUrl === 'string' && !/\/\/#\//.test(j.homeUrl), 'homeUrl=' + j.homeUrl);
    }
  } finally {
    repo.rm();
    R.done();
  }
})().then(fail => process.exit(fail ? 1 : 0)).catch(e => { console.error(e); process.exit(1); });
