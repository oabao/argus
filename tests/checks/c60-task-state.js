// tests/checks/c60-task-state.js —— 任务状态管理规范（MR 评审的调度 / 范围 / 结论）集成级验收
//
// 依据：docs/任务状态管理规范.md（v1，2026-12-06）。
// 与 app/test/task_state_test.js 的分工：
//   · 那边测**纯逻辑**（core/taskstate 的每个函数、每个场景）；
//   · 这边测**接线**：真的走 /api/webhook/gitlab，断言「用户在看得到的地方」发生了什么 ——
//     建了几个任务、任务的 payload 里是什么版本、MR 评论写了哪句结论。
//   为什么要两层：规范里的缺陷全部只在接线上暴露（状态算对了但评论还按老逻辑写 = 用户照样被骗）。
//
// 覆盖（与规范 4.x 一一对应）：
//   ① A3  MR 任务跑着时推新提交 → 旧任务被停止、新任务基于最新 diff（不是「跳过」）
//   ② A7  连续推送：只有最新版本被执行，中间版本不建任务
//   ③ B5/B6  只改 docs/ → 不建任务、评论写「无需评审」（**不是**「评审未能完成」）
//   ④ 2.3 第四行  跳过目录命中全部代码文件 → 评论必须点名「请检查跳过目录配置」
//   ⑤ 3.3/铁律 11  产物都适用于当前版本才写「已完成」；来源是旧版本时写「正在评审」
//   ⑥ 5.1  任务携带 runId / inputHeadSha / inputHunkIds / triggerSource 快照
//
// 运行：node tests/checks/c60-task-state.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const H = require('../lib/harness');
const { ROOT, makeRepo } = H;
const APP = path.join(ROOT, 'app');
const { createApi } = require(path.join(APP, 'src/http/api'));
const { createArtifactStore } = require(path.join(APP, 'src/storage/artifactStore'));
const { createLlm } = require(path.join(APP, 'src/engine/llm'));
const { parseUnifiedDiff, decorateHunks } = require(path.join(APP, 'src/core/diffparse'));

const R = H.createRunner('任务状态管理：调度 / 范围 / 结论（A3 / A7 / B5 / B6 / 3.3 / 5.1）');

function mockRes() {
  return {
    status: 0, body: '', headers: {},
    writeHead(c, h) { this.status = c; Object.assign(this.headers, h || {}); },
    setHeader(k, v) { this.headers[k] = v; },
    end(d) { this.body = d == null ? '' : String(d); },
    json() { try { return JSON.parse(this.body); } catch (e) { return null; } }
  };
}

// 仓库与 diff 必须一一对应：webhook 用的是 mock 的 diffText，而 trigger 会把 MR 源码
// 真的 clone 到本地再自己算一遍 diff —— 两边锚点不一致的话，用例测的就不是真实链路了。
const REPO_V1 = makeRepo({ 'README.md': '# demo\n' }, { change: { files: { 'src/a.go': 'package main\n\nfunc A() {}\n' } } });
const REPO_V2 = makeRepo({ 'README.md': '# demo\n' }, { change: { files: { 'src/a.go': 'package main\n\nfunc A() {}\n', 'src/b.go': 'package main\n\nfunc B() {}\n' } } });
const REPO_DOCS = makeRepo({ 'README.md': '# demo\n' }, { change: { files: { 'docs/guide.md': '# 指南\n' } } });
// 混合：一处代码 + 一处文档（用来验证「过滤后的集合」才参与待处理判定）
const REPO_MIXED = makeRepo({ 'README.md': '# demo\n' }, { change: { files: { 'src/a.go': 'package main\n\nfunc A() {}\n', 'docs/guide.md': '# 指南\n' } } });
// 混合 v2：代码文件内容变了 + 又加了一处文档（增量路径的关键夹具）
const REPO_MIXED2 = makeRepo({ 'README.md': '# demo\n' }, { change: { files: { 'src/a.go': 'package main\n\nfunc A() string { return "v2" }\n', 'docs/guide.md': '# 指南 v2\n' } } });

// 用平台自己的解析器生成 diff 文本，保证与真实链路同源
function diffOf(repo) {
  const out = H.run('git', ['diff', 'main...feature'], { cwd: repo.dir }).out || '';
  return out;
}
const DIFF_CODE = diffOf(REPO_V1);
const DIFF_CODE2 = diffOf(REPO_V2);
const DIFF_DOCS = diffOf(REPO_DOCS);
const IDS_CODE = decorateHunks(parseUnifiedDiff(DIFF_CODE)).reduce((a, f) => a.concat(f.hunks.map(h => h.id)), []);
// 手写两个缓存版取 diff（用例里多处要用，避免重复跑 git）
const MIXED_V1 = (() => { let v = null; return () => (v = v || diffOf(REPO_MIXED)); })();
const MIXED_V2 = (() => { let v = null; return () => (v = v || diffOf(REPO_MIXED2)); })();
function mixedDiffV1() { return MIXED_V1(); }
function mixedDiffV2() { return MIXED_V2(); }

// 造一个隔离实例：diff / 提交号 / 队列行为全可编排
function buildEnv(opts) {
  const o = opts || {};
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c60-'));
  const artifacts = createArtifactStore(null, dataDir);
  const llm = createLlm(dataDir);
  const s = llm.loadSettings();
  s.reviewModels = [{ id: 'main-model', name: 'm', provider: 'deepseek', apiKey: 'k', model: 'deepseek-chat', enabled: true }];
  s.defaultModelId = 'main-model';
  llm.saveSettings(s);

  // 队列：默认行为 = 「永远停不下来」（用来验证 abandoned 兜底）；可按用例改成会停
  const jobs = [];
  const queue = {
    jobs,
    // 预置一条「正在跑」的任务（模拟上一轮）
    seed(job) { jobs.push(Object.assign({ status: 'running', progress: [], payload: {}, label: 'seed' }, job)); return jobs[jobs.length - 1]; },
    enqueue(type, payload, label) {
      const j = { id: 'job-' + (jobs.length + 1), type, payload, label, status: 'pending', progress: [] };
      jobs.push(j);
      return j;
    },
    get: async (id) => jobs.find(j => j.id === id) || null,
    setPayload: (id, patch) => { const j = jobs.find(x => x.id === id); if (j) Object.assign(j.payload, patch); return !!j; },
    listByKey: async (key, o2) => {
      const k = String(key || '');
      const rows = jobs.filter(j => String((j.payload && j.payload.key) || '') === k);
      if (o2 && o2.activeOnly) return rows.filter(j => ['pending', 'running'].includes(j.status) && !j.canceled);
      return rows;
    },
    listActiveOfMr: async (mrId) => jobs
      .filter(j => ['pending', 'running'].includes(j.status) && !j.canceled)
      .filter(j => {
        const mr = (j.payload && j.payload.mr) || {};
        if (!mr.projectId || mr.iid == null) return false;
        return mrId.endsWith(String(mr.projectId) + '!' + String(mr.iid));
      })
      .map(j => j.id),
    cancel: async (id) => {
      const j = jobs.find(x => x.id === id);
      if (!j) return false;
      if (o.stuckRuns) { j.canceled = true; return true; }   // 咬住不退出（验证 1.4 兜底）
      j.canceled = true;
      j.status = 'canceled';
      j.done = true;
      return true;
    },
    abandon: (id, reason) => {
      const j = jobs.find(x => x.id === id);
      if (!j) return false;
      j.status = 'abandoned'; j.abandoned = true; j.done = true; j.abandonReason = reason;
      return true;
    }
  };
  const meta = {
    _s: new Map(),
    async put(c, x) { if (!this._s.has(c)) this._s.set(c, new Map()); this._s.get(c).set(x.id, x); return x; },
    async get(c, i) { return (this._s.get(c) || new Map()).get(i) || null; },
    async delete(c, i) { (this._s.get(c) || new Map()).delete(i); },
    async list(c) { return [...(this._s.get(c) || new Map()).values()]; }
  };
  const notes = [];
  const gl = {
    calls: { getMRDiff: 0, getProject: 0 },
    _diff: o.diff === undefined ? DIFF_CODE : o.diff, _commit: o.commit || 'sha1',
    _repo: o.repoDir || REPO_V1.dir,
    _params: o.params || require(path.join(APP, 'src/gitlab/webhookParams')).parseWebhookParams(''),
    configured: () => true, baseUrl: 'http://mock',
    getMRDiff: async () => (gl.calls.getMRDiff++, {
      mr: {
        projectId: '7', iid: '3', title: 'Add A', sourceBranch: 'feature', targetBranch: 'main',
        sourceProjectId: '7', targetProjectId: '7', lastCommit: gl._commit, webUrl: 'http://mock/mr/3'
      },
      diffText: gl._diff
    }),
    postMRNote: async (p, i, body) => { notes.push({ api: 'post', body }); return { id: 200 + notes.length }; },
    editMRNote: async (p, i, id, body) => { notes.push({ api: 'edit', id, body }); return { id }; },
    getProject: async () => (gl.calls.getProject++, { id: '7', httpUrlToRepo: gl._repo, sshUrlToRepo: '', defaultBranch: 'main', pathWithNamespace: 'g/p' }),
    // params 就是「注册在 GitLab 里的那条 webhook URL 上的参数」—— 跳过规则从那里来
    verifyWebhook: () => ({ ok: true, params: gl._params, event: { action: 'update', projectId: '7', iid: '3', lastCommit: gl._commit, title: 'Add A', sourceBranch: 'feature', targetBranch: 'main' } }),
    idempotencyKey: (ev) => `mr-${ev.projectId}-${ev.iid}-${ev.lastCommit || 'na'}`
  };
  const api = createApi({
    artifacts, queue, meta, llm,
    agent: { agentStatus: async () => ({ ok: false }), reviewAgentsInUse: () => [] },
    config: {
      gitlab: {
        publicBaseUrl: 'http://10.0.0.9:8799',
        // preemptWaitMs 压到 120ms：验证「等不到就 abandoned」不必真等 6 秒
        autoReview: { explain: true, preemptWaitMs: 120 }
      }
    },
    appTitle: 'c60',
    kb: { buildBlock: async () => ({ block: '', used: 0 }), retrieve: async () => [] },
    rules: { load: () => ({}), save: d => d, deleteCustom: () => {} },
    gitlab: gl, archive: { archive: () => ({}), list: async () => [], readHtml: () => null, remove: () => {} },
    auth: { enabled: false, userOf: () => null },
    site: { get: () => null, configured: false, getDataDir: () => dataDir },
    presets: { async list() { return []; }, async get() { return null; }, catalog: () => [] }
  });
  const call = async (url, body) => {
    const u = new URL(url, 'http://x');
    const res = mockRes();
    await api.handleApi({ url, method: 'POST', headers: { 'x-gitlab-token': 't' } }, res, u.pathname, body || {}, null);
    return res;
  };
  return { api, call, artifacts, jobs, notes, gl, dataDir, queue, key: artifacts.storeKey('gitlab-mr:7!3', 'main', 'feature') };
}

/** 在产物里伪造「上一轮已完成」：说明 + 检查都带 sourceHeadSha */
function seedDone(env, diffText, head) {
  const key = env.key;
  const files = decorateHunks(parseUnifiedDiff(diffText));
  const hunks = {}, contexts = {}, findings = {}, findingStates = {}, ids = [];
  for (const f of files) for (const h of f.hunks) {
    ids.push(h.id);
    hunks[h.id] = { file: f.path, body: '旧说明', via: 'model', sourceHeadSha: head };
    contexts[h.id] = { file: f.path, header: h.header, diffText: h.diffText };
    findings[h.id] = [{ title: '旧发现', severity: 'minor', sourceHeadSha: head }];
    findingStates[h.id] = 'fresh';
  }
  const store = {
    repo: 'gitlab-mr:7!3', base: 'main', target: 'feature',
    mr: { projectId: '7', iid: '3', title: 'Add A' },
    contexts, hunks, threads: {}, findings, findingStates, md: '',
    meta: { model: 'm', generatedAt: '2026-01-01T00:00:00Z', headSha: head, findingsHeadSha: head, diffIds: ids }
  };
  env.artifacts.saveReview(key, store);
  return { ids, hunks };
}

/** 最后一条 MR 评论正文（用户实际看到的那句） */
function lastNote(env) {
  const posts = env.notes.filter(n => n.api === 'post' || n.api === 'edit');
  return posts.length ? String(posts[posts.length - 1].body || '') : '';
}

(async () => {
  console.log('\n-- A3：MR 任务跑着时推新提交 --');
  {
    const env = buildEnv({ diff: DIFF_CODE2, commit: 'shaB', repoDir: REPO_V2.dir });
    // 上一轮任务：基于 shaA，正在跑
    const old = env.queue.seed({ id: 'job-old', type: 'generate', label: 'AI 说明', payload: { key: env.key, headSha: 'shaA', mr: { projectId: '7', iid: '3', instanceId: '' } } });
    const res = await env.call('/api/webhook/gitlab', { object_kind: 'merge_request' });
    const out = res.json() || {};
    await R.checkAsync('A3-1 新提交到达时**停止**旧任务（不是跳过、不是排队）',
      old.canceled === true || old.status === 'canceled' || old.status === 'abandoned',
      'old=' + JSON.stringify({ status: old.status, canceled: old.canceled }));
    await R.checkAsync('A3-2 以最新 diff 建新任务（确实建了任务，且不是旧任务）',
      Array.isArray(out.jobs) && out.jobs.length >= 1 && env.jobs.some(j => j.id !== 'job-old' && j.payload && j.payload.headSha === 'shaB'),
      'jobs=' + JSON.stringify(out.jobs) + ' enqueued=' + JSON.stringify(env.jobs.filter(j => j.id !== 'job-old').map(j => ({ t: j.type, head: j.payload && j.payload.headSha }))));
    const gen = env.jobs.find(j => j.id !== 'job-old' && j.type === 'generate');
    const newIds = decorateHunks(parseUnifiedDiff(DIFF_CODE2)).reduce((a, f) => a.concat(f.hunks.map(h => h.id)), []);
    await R.checkAsync('A3-3 新任务的处理范围只用最新 diff 的锚点（不夹带旧 diff 的锚点）',
      !!gen && (gen.payload.hunkIds == null || gen.payload.hunkIds.every(id => newIds.includes(id))),
      'genPayload=' + JSON.stringify(gen && { headSha: gen.payload.headSha, hunkIds: gen.payload.hunkIds }) + ' 新diff锚点=' + JSON.stringify(newIds));
    await R.checkAsync('A3-4 回应里如实报 preempting（检测到新提交，正在切换）',
      out.taskState === 'preempting' || out.taskState === 'running',
      'taskState=' + out.taskState + ' preempted=' + JSON.stringify(out.preempted));
    await R.checkAsync('A3-5 评论不写「未能完成」（抢占不是失败）',
      !lastNote(env).includes('未能完成'),
      'note=' + lastNote(env).slice(0, 120));
  }

  console.log('\n-- A3 兜底：旧任务停不下来（超时） --');
  {
    const env = buildEnv({ diff: DIFF_CODE2, commit: 'shaB', repoDir: REPO_V2.dir });
    env.queue.seed({ id: 'job-stuck', type: 'generate', label: 'AI 说明', payload: { key: env.key, headSha: 'shaA' } });
    // 把 cancel 改成「咬住不退出」：只有 running 状态才算没退出
    const origCancel = env.queue.cancel;
    env.queue.cancel = async (id) => { const j = env.jobs.find(x => x.id === id); if (j) j.canceled = true; return true; };
    const res = await env.call('/api/webhook/gitlab', { object_kind: 'merge_request' });
    const out = res.json() || {};
    const stuck = env.jobs.find(j => j.id === 'job-stuck');
    await R.checkAsync('A3-6 停止超时 → 旧任务标 abandoned',
      stuck.status === 'abandoned' && stuck.abandoned === true,
      'stuck=' + JSON.stringify({ status: stuck.status, abandoned: stuck.abandoned, reason: stuck.abandonReason }));
    await R.checkAsync('A3-7 旧任务停不下来，新任务照常启动（不许被卡住）',
      Array.isArray(out.abandoned) && out.abandoned.includes('job-stuck') && Array.isArray(out.jobs) && out.jobs.length >= 1,
      'out=' + JSON.stringify({ abandoned: out.abandoned, jobs: out.jobs, error: out.error }));
    env.queue.cancel = origCancel;
  }

  console.log('\n-- A7：连续推送只保留最新 --');
  {
    const env = buildEnv({ diff: DIFF_CODE, commit: 'sha1', repoDir: REPO_V1.dir });
    // T1 已在跑
    const t1 = env.queue.seed({ id: 'job-t1', type: 'generate', payload: { key: env.key, headSha: 'sha1' } });
    // T2 到达
    env.gl._commit = 'sha2';
    env.gl._diff = DIFF_CODE2;
    env.gl._repo = REPO_V2.dir;
    await env.call('/api/webhook/gitlab', { object_kind: 'merge_request' });
    // T3 到达（T2 那个任务还在跑）
    env.gl._commit = 'sha3';
    await env.call('/api/webhook/gitlab', { object_kind: 'merge_request' });
    const created = env.jobs.filter(j => !['job-t1'].includes(j.id));
    const latest = created.filter(j => j.payload && j.payload.headSha === 'sha3');
    const middle = created.filter(j => j.payload && j.payload.headSha === 'sha2');
    await R.checkAsync('A7-1 最新提交（sha3）成为执行目标',
      latest.length >= 1, 'created=' + JSON.stringify(created.map(j => ({ t: j.type, head: j.payload && j.payload.headSha }))));
    await R.checkAsync('A7-2 中间版本（sha2）的任务已被停掉/取代，不会继续跑',
      middle.every(j => j.status === 'canceled' || j.status === 'abandoned' || j.canceled === true),
      'middle=' + JSON.stringify(middle.map(j => ({ id: j.id, status: j.status, canceled: j.canceled }))));
    await R.checkAsync('A7-3 T1（最老）也已停止', t1.canceled === true || ['canceled', 'abandoned'].includes(t1.status),
      't1=' + JSON.stringify({ status: t1.status, canceled: t1.canceled }));
  }

  console.log('\n-- B5/B6：只改文档 → 不建任务、写「无需评审」 --');
  {
    const env = buildEnv({
      diff: DIFF_DOCS, commit: 'shaDoc', repoDir: REPO_DOCS.dir,
      params: require(path.join(APP, 'src/gitlab/webhookParams')).parseWebhookParams('skipNonCode=1')
    });
    const res = await env.call('/api/webhook/gitlab', { object_kind: 'merge_request' });
    const out = res.json() || {};
    const note = lastNote(env);
    await R.checkAsync('B6-1 不建任何任务', Array.isArray(out.jobs) && out.jobs.length === 0 && env.jobs.length === 0,
      'jobs=' + JSON.stringify(out.jobs) + ' enqueued=' + env.jobs.length);
    await R.checkAsync('B6-2 状态是 completed_with_skips（不是 failed）', out.taskState === 'completed_with_skips', 'taskState=' + out.taskState + ' out=' + JSON.stringify(out).slice(0, 200));
    await R.checkAsync('B6-3 评论写「无需评审」，不写「未能完成」', note.includes('无需评审') && !note.includes('未能完成'), 'note=' + note.slice(0, 200));
    await R.checkAsync('B6-4 评论说清是按哪条规则跳过的（跳过文档类）', note.includes('跳过文档') || note.includes('文档'), 'note=' + note.slice(0, 200));
    // 钉住「api 层就地早退」这一层：纯文档 MR 不该进 trigger（那会为了拉源码额外调 getProject + git clone，
    // 既慢又白花一次检出）。只靠 trigger 的 noTask 兜底时，用户看到的结果一样，但代价不一样。
    await R.checkAsync('B6-5 没有进 trigger（不解析 clone 地址、不拉源码）',
      env.gl.calls.getProject === 0,
      'getProject 调用次数=' + env.gl.calls.getProject + '（>0 说明走了 trigger）');
  }

  console.log('\n-- 2.3 第四行：跳过目录命中全部代码文件 → 点名配置 --');
  {
    const env = buildEnv({
      diff: DIFF_CODE, commit: 'sha1', repoDir: REPO_V1.dir,
      params: require(path.join(APP, 'src/gitlab/webhookParams')).parseWebhookParams('skipDirs=src')
    });
    const res = await env.call('/api/webhook/gitlab', { object_kind: 'merge_request' });
    const out = res.json() || {};
    const note = lastNote(env);
    await R.checkAsync('R4-1 不建任务', (out.jobs || []).length === 0 && env.jobs.length === 0, 'jobs=' + JSON.stringify(out.jobs));
    await R.checkAsync('R4-2 评论点名「请检查跳过目录配置」', note.includes('请检查跳过目录配置'), 'note=' + note.slice(0, 200));
    await R.checkAsync('R4-3 同时说明「无需评审」（别让用户以为评审失败了）', note.includes('无需评审'), 'note=' + note.slice(0, 200));
    await R.checkAsync('R4-4 configSuspicion 标记透出给调用方', out.configSuspicion === true, 'out=' + JSON.stringify(out).slice(0, 160));
    await R.checkAsync('R4-5 同样不进 trigger（命中全部时不该为一份空范围去 clone）',
      env.gl.calls.getProject === 0, 'getProject 调用次数=' + env.gl.calls.getProject);
  }

  console.log('\n-- 3.3：完成判定（产物都适用于当前版本才能写「已完成」） --');
  {
    const env = buildEnv({ diff: DIFF_CODE, commit: 'sha1', repoDir: REPO_V1.dir });
    seedDone(env, DIFF_CODE, 'sha1');
    // 同版本、指纹未变 → 不建任务，且状态是 completed
    const res = await env.call('/api/webhook/gitlab', { object_kind: 'merge_request' });
    const out = res.json() || {};
    await R.checkAsync('T2-1 产物齐全且来源=当前版本 → 不建任务', (out.jobs || []).length === 0, 'jobs=' + JSON.stringify(out.jobs));
    await R.checkAsync('T2-2 状态 completed（真的适用于当前版本）', out.taskState === 'completed', 'taskState=' + out.taskState + ' out=' + JSON.stringify(out).slice(0, 200));
    await R.checkAsync('T2-3 评论写「已完成」', lastNote(env).includes('已完成'), 'note=' + lastNote(env).slice(0, 160));
  }
  {
    // A6：只改描述/标签 —— 提交号变了但**评审范围内的 diff 一字未变**。
    // 规范 2.1 ⑤：内容指纹一致即可迁移 → 仍可判完成，不能因为「产物是上一次提交生成的」就误报「正在评审」。
    const env = buildEnv({ diff: DIFF_CODE, commit: 'sha1', repoDir: REPO_V1.dir });
    seedDone(env, DIFF_CODE, 'shaOLD');
    const res = await env.call('/api/webhook/gitlab', { object_kind: 'merge_request' });
    const out = res.json() || {};
    await R.checkAsync('T2-4 diff 指纹未变（提交号变了）→ 不建任务且判 completed（A6 保持原状态）',
      (out.jobs || []).length === 0 && out.taskState === 'completed',
      'jobs=' + JSON.stringify(out.jobs) + ' taskState=' + out.taskState + ' note=' + lastNote(env).slice(0, 160));
  }
  {
    // 代码真的变了（锚点换新）+ 旧产物只覆盖旧锚点 → 必须重跑，且不许写「已完成」
    const env = buildEnv({ diff: DIFF_CODE, commit: 'sha2', repoDir: REPO_V1.dir });
    seedDone(env, DIFF_CODE, 'sha1');
    env.gl._diff = mixedDiffV2();
    env.gl._repo = REPO_MIXED2.dir;
    env.gl._commit = 'shaMix2';
    const res = await env.call('/api/webhook/gitlab', { object_kind: 'merge_request' });
    const out = res.json() || {};
    const note = lastNote(env);
    await R.checkAsync('T2-5 代码变了（旧产物覆盖不到新锚点）→ 建任务重跑，评论不写「已完成」',
      (out.jobs || []).length >= 1 && !note.includes('已完成'),
      'jobs=' + JSON.stringify(out.jobs) + ' taskState=' + out.taskState + ' note=' + note.slice(0, 160));
  }

  console.log('\n-- 铁律 6：过滤后的集合才参与待处理判定（部分跳过） --');
  {
    const mixedDiff = mixedDiffV1();
    const codeIds = decorateHunks(parseUnifiedDiff(mixedDiff))
      .filter(f => !String(f.path).startsWith('docs/'))
      .reduce((a, f) => a.concat(f.hunks.map(h => h.id)), []);
    const docIds = decorateHunks(parseUnifiedDiff(mixedDiff))
      .filter(f => String(f.path).startsWith('docs/'))
      .reduce((a, f) => a.concat(f.hunks.map(h => h.id)), []);
    const env = buildEnv({
      diff: mixedDiff, commit: 'shaMix', repoDir: REPO_MIXED.dir,
      params: require(path.join(APP, 'src/gitlab/webhookParams')).parseWebhookParams('skipDirs=docs')
    });
    // 先让它是一份「已有产物」的评审（增量路径），否则首次全量本来就由 trigger 内部过滤，
    // 掩盖了「用哪份集合算待处理」这件事。
    seedDone(env, DIFF_CODE, 'sha1');
    // 再把「代码改了 + 又加了一处文档」的 diff 推上来（代码锚点因此换新，文档锚点必须被跳过）
    const mixed2 = mixedDiffV2();
    env.gl._diff = mixed2;
    env.gl._repo = REPO_MIXED2.dir;
    env.gl._commit = 'shaMix2';
    const codeIds2 = decorateHunks(parseUnifiedDiff(mixed2))
      .filter(f => !String(f.path).startsWith('docs/'))
      .reduce((a, f) => a.concat(f.hunks.map(h => h.id)), []);
    const docIds2 = decorateHunks(parseUnifiedDiff(mixed2))
      .filter(f => String(f.path).startsWith('docs/'))
      .reduce((a, f) => a.concat(f.hunks.map(h => h.id)), []);
    const res = await env.call('/api/webhook/gitlab', { object_kind: 'merge_request' });
    const out = res.json() || {};
    const gen = env.jobs.find(j => j.type === 'generate');
    const ids = (gen && gen.payload && gen.payload.inputHunkIds) || [];
    await R.checkAsync('F6-1 仍然评审保留部分（建了任务）', !!gen && (out.jobs || []).length >= 1,
      'jobs=' + JSON.stringify(out.jobs) + ' out=' + JSON.stringify(out).slice(0, 160));
    await R.checkAsync('F6-2 待处理清单只含保留部分的锚点（不含被跳过的 docs 锚点）',
      ids.length > 0 && ids.every(id => codeIds2.includes(id)) && !docIds2.some(id => ids.includes(id)),
      'inputHunkIds=' + JSON.stringify(ids) + ' 代码锚点=' + JSON.stringify(codeIds2) + ' 文档锚点=' + JSON.stringify(docIds2));
    await R.checkAsync('F6-3 评论如实列出「另有 N 个文件因跳过目录未处理」',
      lastNote(env).includes('另有 1 个文件') && lastNote(env).includes('跳过目录'),
      'note=' + lastNote(env).slice(0, 200));
  }

  console.log('\n-- trigger 自身那一层：过滤后为空的返回口径（webhook vs 人工） --');
  {
    const crypto = require('crypto');
    const { createTriggerService } = require(path.join(APP, 'src/trigger/trigger'));
    const { createPresetStore } = require(path.join(APP, 'src/storage/presetStore'));
    const memMeta = () => {
      const m = new Map();
      return {
        async put(c, x) { if (!m.has(c)) m.set(c, new Map()); m.get(c).set(x.id, x); return x; },
        async get(c, i) { return (m.get(c) || new Map()).get(i) || null; },
        async list(c) { return [...(m.get(c) || new Map()).values()]; },
        async delete(c, i) { (m.get(c) || new Map()).delete(i); }
      };
    };
    const saved = new Map();
    const enqueued = [];
    const artifacts = {
      storeKey: (repo, base, target) => crypto.createHash('sha256').update(`${repo}|${base}|${target}`, 'utf8').digest('hex').slice(0, 16),
      loadReview: async (k) => (saved.has(k) ? JSON.parse(JSON.stringify(saved.get(k))) : null),
      saveReview: async (k, v) => { saved.set(k, JSON.parse(JSON.stringify(v))); },
      loadKb: async () => ({ docs: [], sources: [] }),
      saveVersion: async () => {}, listVersions: async () => [], deleteVersion: async () => {}
    };
    const queue = {
      on: () => {}, listByKey: async () => [],
      enqueue: (type, payload, label) => { const j = { id: 'jb' + (enqueued.length + 1), type, payload, label }; enqueued.push(j); return j; }
    };
    const llm = {
      loadSettings: () => ({ arbitratorEnabled: false }),
      modelToolEntries: () => [{ id: 'main-model', kind: 'model', name: '主模型' }],
      agentToolEntries: () => [],
      reviewModelsInUse: () => [{ id: 'main-model', name: '主模型', model: 'fake' }],
      resolveLLM: () => ({ model: 'fake' }),
      llmChat: async () => '{}'
    };
    const trigger = createTriggerService({
      artifacts, queue, llm,
      agent: { agentToolEntries: () => [], reviewAgentsInUse: () => [], mainRunner: () => null },
      kb: { buildBlock: async () => ({ block: '', used: 0 }), retrieve: async () => [] },
      config: {}, auth: null, gitlab: null, meta: memMeta(),
      site: { get: () => null, getDataDir: () => os.tmpdir() },
      presets: createPresetStore({ meta: memMeta(), toolCatalog: () => [] })
    });
    // 纯文档 diff + 跳过文档：过滤后为空（ref 用真实分支名，不用 HEAD~1/HEAD —— 那会先被 isSafeRef 挡掉）
    const repo = makeRepo({ 'README.md': '# demo\n' }, { change: { files: { 'docs/g.md': '# 指南\n' } } });
    const base = { repo: repo.dir, base: 'main', target: 'feature', skipNonCode: true, skipDirs: ['docs'] };
    const webhookOut = await trigger.triggerExplain(Object.assign({}, base, { force: true }), { via: 'webhook', user: { username: 'w', role: 'owner' } });
    await R.checkAsync('TR-1 webhook 调用：过滤后为空 → ok + noTask + 范围结论（不是 400）',
      !!webhookOut && webhookOut.ok === true && webhookOut.noTask === true &&
      !!webhookOut.scope && webhookOut.scope.kind === 'all_skipped' && webhookOut.scope.state === 'completed_with_skips',
      'out=' + JSON.stringify(webhookOut).slice(0, 220));
    await R.checkAsync('TR-2 webhook 调用不建任务（enqueue 次数 0）', enqueued.length === 0, 'enqueued=' + enqueued.length);
    const manualOut = await trigger.triggerExplain(Object.assign({}, base, { force: true }), { via: 'ui', user: { username: 'u', role: 'owner' } });
    await R.checkAsync('TR-3 人工调用：仍返回可操作的 400 提示（界面行为不变）',
      !!manualOut && manualOut.ok === false && manualOut.code === 400 && /跳过|代码差异/.test(String(manualOut.error || '')),
      'out=' + JSON.stringify(manualOut).slice(0, 200));
  }

  console.log('\n-- A8：同一请求里说明与检查不许互相抢占（实测事故回归） --');
  {
    const env = buildEnv({ diff: DIFF_CODE, commit: 'sha1', repoDir: REPO_V1.dir });
    await env.call('/api/webhook/gitlab', { object_kind: 'merge_request' });
    const gen = env.jobs.find(j => j.type === 'generate');
    const chk = env.jobs.find(j => j.type === 'findings');
    await R.checkAsync('A8-1 说明与检查都建了', !!gen && !!chk,
      'jobs=' + JSON.stringify(env.jobs.map(j => j.type)));
    await R.checkAsync('A8-2 后建的检查任务没有把先建的说明任务停掉',
      !!gen && !gen.canceled && !['canceled', 'abandoned'].includes(gen.status),
      'gen=' + JSON.stringify(gen && { status: gen.status, canceled: gen.canceled, abandoned: gen.abandoned }));
  }

  console.log('\n-- 5.1：任务快照四件套 --');
  {
    const env = buildEnv({ diff: DIFF_CODE, commit: 'sha1', repoDir: REPO_V1.dir });
    await env.call('/api/webhook/gitlab', { object_kind: 'merge_request' });
    const created = env.jobs.filter(j => j.payload && j.payload.runId);
    const gen = created.find(j => j.type === 'generate');
    const chk = created.find(j => j.type === 'findings');
    await R.checkAsync('S1-1 说明与检查任务都带 runId', !!gen && !!chk && gen.payload.runId !== chk.payload.runId,
      'gen=' + (gen && gen.payload.runId) + ' chk=' + (chk && chk.payload.runId));
    await R.checkAsync('S1-2 都带 inputHeadSha = 本次目标版本',
      !!gen && gen.payload.headSha === 'sha1' && !!chk && chk.payload.headSha === 'sha1',
      'gen=' + (gen && gen.payload.headSha) + ' chk=' + (chk && chk.payload.headSha));
    await R.checkAsync('S1-3 都带 triggerSource=webhook 与 inputHunkIds',
      !!gen && gen.payload.triggerSource === 'webhook' && Array.isArray(gen.payload.inputHunkIds),
      'gen=' + JSON.stringify(gen && { src: gen.payload.triggerSource, ids: (gen.payload.inputHunkIds || []).length }));
  }

  console.log('\n-- 原始 diff 为空：completed_no_changes --');
  {
    const env = buildEnv({ diff: '', commit: 'sha1', repoDir: REPO_V1.dir });
    const res = await env.call('/api/webhook/gitlab', { object_kind: 'merge_request' });
    const out = res.json() || {};
    await R.checkAsync('E1 空 diff → 不建任务 + completed_no_changes',
      out.taskState === 'completed_no_changes' && (out.jobs || []).length === 0,
      'out=' + JSON.stringify(out).slice(0, 200));
    await R.checkAsync('E2 评论写「本次没有可评审的代码改动」', lastNote(env).includes('本次没有可评审的代码改动'), 'note=' + lastNote(env).slice(0, 160));
  }

  R.done();
})().catch(e => { console.error('用例异常：', e); process.exit(1); });
