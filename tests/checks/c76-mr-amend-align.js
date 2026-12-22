// tests/checks/c76-mr-amend-align.js —— MR amend + force push：本地缓存分支/ diff / agent 工作区必须同一提交
//
// 现象：amend 后点「生成 AI 说明」提示「这些改动已经不存在了，请刷新差异」。
// 根因：MR 缓存 clone 的本地 source 分支与远端分叉（amend 改写了历史），ensureLocalBranch
// 以前只做 ff-only，拒绝更新本地分支；前端/估算用 GitLab REST 新 diff（新 hunkId），
// 生成时后端却用本地旧分支算 diff（旧 hunkId）→ 新 hunkId 过滤后为空 → 400。
// 断言：amend 后手动生成和 webhook 都能基于新提交建任务，且 agent 工作区读到的也是新提交内容。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const H = require('../lib/harness');
const { ROOT, createRunner } = H;
const APP = path.join(ROOT, 'app');
const { createApi } = require(path.join(APP, 'src/http/api'));
const { createArtifactStore } = require(path.join(APP, 'src/storage/artifactStore'));
const { createLlm } = require(path.join(APP, 'src/engine/llm'));
const { parseUnifiedDiff, decorateHunks, fingerprintOf } = require(path.join(APP, 'src/core/diffparse'));
const worktree = require(path.join(APP, 'src/core/worktree'));

const R = createRunner('MR amend + force push 对齐');
const gitEnv = {
  GIT_AUTHOR_NAME: 'c76', GIT_AUTHOR_EMAIL: 'c76@t', GIT_COMMITTER_NAME: 'c76', GIT_COMMITTER_EMAIL: 'c76@t',
  ...process.env
};
const git = (cwd, ...a) => execFileSync('git', a, { cwd, env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] }).toString();

function mockRes() {
  return {
    status: 0, body: '',
    writeHead(c) { this.status = c; }, setHeader() {}, end(d) { this.body = d == null ? '' : String(d); },
    json() { try { return JSON.parse(this.body); } catch (e) { return null; } }
  };
}

(async () => {
  R.begin();
  const tmp = [];
  try {
    const upstream = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c76-up-'));
    tmp.push(upstream);
    git(upstream, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(upstream, 'main.go'), 'package main\n');
    git(upstream, 'add', '-A'); git(upstream, 'commit', '-qm', 'init');
    git(upstream, 'checkout', '-qb', 'feature');
    fs.writeFileSync(path.join(upstream, 'drop.go'), 'package zap\n\nfunc Drop() {}\n');
    git(upstream, 'add', '-A'); git(upstream, 'commit', '-qm', 'drop');
    git(upstream, 'checkout', '-q', 'main');

    const diffOf = () => git(upstream, 'diff', 'main...feature');
    const headSha = () => git(upstream, 'rev-parse', 'feature').trim();
    const idsOf = (diffText) => decorateHunks(parseUnifiedDiff(diffText)).flatMap(f => f.hunks.map(h => h.id));

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c76-data-'));
    const codeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c76-code-'));
    tmp.push(dataDir, codeDir);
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
      cancel: () => false, setPayload: () => true, listByKey: async () => []
    };
    const meta = {
      _s: new Map(),
      async put(c, o) { if (!this._s.has(c)) this._s.set(c, new Map()); this._s.get(c).set(o.id, o); return o; },
      async get(c, i) { return (this._s.get(c) || new Map()).get(i) || null; },
      async delete(c, i) { (this._s.get(c) || new Map()).delete(i); },
      async list(c) { return [...(this._s.get(c) || new Map()).values()]; }
    };
    const gl = {
      _diff: diffOf(), _commit: headSha(),
      configured: () => true, baseUrl: 'http://mock',
      getMRDiff: async () => ({
        mr: { projectId: '7', iid: '3', title: 'Add drop', sourceBranch: 'feature', targetBranch: 'main',
          sourceProjectId: '7', targetProjectId: '7', lastCommit: gl._commit, webUrl: 'http://mock/mr/3' },
        diffText: gl._diff
      }),
      getProject: async () => ({ id: '7', httpUrlToRepo: upstream, sshUrlToRepo: '', defaultBranch: 'main', pathWithNamespace: 'g/p' }),
      verifyWebhook: () => ({ ok: true, event: { action: 'update', projectId: '7', iid: '3', lastCommit: gl._commit,
        title: 'Add drop', sourceBranch: 'feature', targetBranch: 'main' } }),
      idempotencyKey: (ev) => `mr-${ev.projectId}-${ev.iid}-${ev.lastCommit || 'na'}`,
      postMRNote: async () => ({ id: 1 }), editMRNote: async () => ({ id: 1 })
    };
    const api = createApi({
      artifacts, queue, meta, llm,
      agent: { agentStatus: async () => ({ ok: false }), reviewAgentsInUse: () => [] },
      config: { gitlab: { publicBaseUrl: 'http://h:1', autoReview: { explain: true } } },
      appTitle: 'c76',
      kb: { buildBlock: async () => ({ block: '', used: 0 }), retrieve: async () => [] },
      rules: { load: () => ({}), save: d => d, deleteCustom: () => {} },
      gitlab: gl, archive: { archive: () => ({}), list: async () => [], readHtml: () => null, remove: () => {} },
      auth: { enabled: false, userOf: () => null },
      site: { get: () => ({ codeDir }), configured: true, getDataDir: () => dataDir },
      presets: { async list() { return []; }, async get() { return null; }, catalog: () => [] }
    });
    const call = async (method, url, body) => {
      const u = new URL(url, 'http://x');
      const res = mockRes();
      await api.handleApi({ url, method, headers: {} }, res, u.pathname, body || {}, null);
      return res;
    };

    // 1) 首次生成：建立平台侧 MR clone（本地 feature 分支指向旧提交）
    const oldIds = idsOf(diffOf());
    const r1 = await call('POST', '/api/generate', { mr: { projectId: '7', iid: '3' }, force: true, confirmCost: true, hunkIds: oldIds });
    const job1 = jobs[jobs.length - 1];
    R.check('准备：首次生成按旧提交入队', r1.status === 200 && !!job1 && job1.type === 'generate', r1.body.slice(0, 160));

    // 2) amend + force push：改写 feature 的最新提交（与旧提交分叉），同步 GitLab 返回的新 diff/新 sha
    git(upstream, 'checkout', '-q', 'feature');
    fs.writeFileSync(path.join(upstream, 'drop.go'), 'package zap\n\nfunc Drop() {}\n\nfunc DropAmended() {}\n');
    git(upstream, 'add', '-A');
    git(upstream, 'commit', '-q', '--amend', '-m', 'drop amended');
    git(upstream, 'checkout', '-q', 'main');
    gl._diff = diffOf();
    gl._commit = headSha();
    const newIds = idsOf(gl._diff);
    R.check('准备：amend 后 hunkId 已变化', newIds.length >= 1 && newIds.every(id => !oldIds.includes(id)), JSON.stringify({ oldIds, newIds }));

    // 3) 模拟前端刷新 MR 拿到新 diff 后，带新 hunkId 点「生成 AI 说明」
    const r2 = await call('POST', '/api/generate', { mr: { projectId: '7', iid: '3' }, force: true, confirmCost: true, hunkIds: newIds });
    const job2 = jobs[jobs.length - 1];
    R.check('amend 后带新 hunkId 生成：不再报“已经不存在”、成功入队',
      r2.status === 200 && !!job2 && job2.type === 'generate' && !!(r2.json() || {}).jobId,
      'status=' + r2.status + ' body=' + r2.body.slice(0, 240));
    R.check('入队任务带的是 amend 后的新 hunkId', !!job2 && newIds.every(id => (job2.payload.hunkIds || []).includes(id)),
      JSON.stringify(job2 && job2.payload.hunkIds));

    // 4) 本地缓存分支已对齐新提交；agent 工作区读到的也是 amend 后代码
    const cloneDir = job1.payload.repo;
    const localFeature = git(cloneDir, 'rev-parse', 'feature').trim();
    R.check('MR 缓存 clone 的本地 feature 已对齐远端 amend 提交', localFeature === gl._commit, localFeature + ' vs ' + gl._commit);
    let ws = null;
    try {
      ws = await worktree.prepareAgentWorkspace({ repo: cloneDir, ref: 'feature', key: 'c76-agent-' + Date.now() });
      const wsContent = fs.readFileSync(path.join(ws.dir, 'drop.go'), 'utf8');
      R.check('agent 工作区读到 amend 后的源码（与 diff 同源）',
        wsContent.includes('DropAmended') && git(ws.dir, 'rev-parse', 'HEAD').trim() === gl._commit,
        'dir=' + ws.dir + ' content=' + wsContent.slice(0, 120));
    } finally {
      if (ws) { try { await worktree.releaseAgentWorkspace(ws); } catch (e) { /* ignore */ } }
    }

    // 5) webhook 增量路径：产物还是旧 diff 的指纹，amend 后自动评审也要基于新提交建任务
    const key = artifacts.storeKey('gitlab-mr:7!3', 'main', 'feature');
    // 真实产物一定带 contexts（旧 hunk 的 diffText 是 relocateOrphans 判断内容是否变化的关键依据，
    // 之前这里只 seed 了 hunks 没 seed contexts，导致走了错误的 removed 分支，漏掉了合并误判）
    const oldHunkFiles = decorateHunks(parseUnifiedDiff(gl._diff));
    const oldHunk = oldHunkFiles[0].hunks[0];
    const seeded = {
      repo: 'gitlab-mr:7!3', base: 'main', target: 'feature',
      mr: { projectId: '7', iid: '3', title: 'Add drop' },
      contexts: { [oldHunk.id]: { file: 'drop.go', header: oldHunk.header, diffText: oldHunk.diffText, lines: oldHunk.lines.length } },
      hunks: { [oldHunk.id]: { file: 'drop.go', body: '旧说明' } }, threads: {}, findings: {}, md: '',
      meta: { model: 'm', generatedAt: '2026-01-01T00:00:00Z', diffIds: newIds, diffFingerprint: fingerprintOf(newIds) }
    };
    artifacts.saveReview(key, seeded);
    // 再 amend 一次，制造新的分叉提交与新 diff
    git(upstream, 'checkout', '-q', 'feature');
    fs.writeFileSync(path.join(upstream, 'drop.go'), 'package zap\n\nfunc Drop() {}\n\nfunc DropAmended() {}\n\nfunc Drop3() {}\n');
    git(upstream, 'add', '-A');
    git(upstream, 'commit', '-q', '--amend', '-m', 'drop amended 2');
    git(upstream, 'checkout', '-q', 'main');
    gl._diff = diffOf();
    gl._commit = headSha();
    const currentFiles = decorateHunks(parseUnifiedDiff(gl._diff));
    const currentHunk = currentFiles[0].hunks[0];
    const beforeJobs = jobs.length;
    const wh = await call('POST', '/api/webhook/gitlab', { object_kind: 'merge_request' });
    const whJson = wh.json() || {};
    const whJobs = jobs.slice(beforeJobs);
    const whJobHunkIds = whJobs.flatMap(j => (j.payload && j.payload.hunkIds) || []);
    R.check('amend 后 webhook 自动评审不报“已经不存在”，基于新提交建任务',
      wh.status === 200 && whJobs.length >= 1 && !(whJson.failures || []).some(f => /已经不存在|请刷新差异/.test(f.error || '')),
      'status=' + wh.status + ' jobs=' + JSON.stringify(whJobs.map(j => j.type)) +
      ' failures=' + JSON.stringify(whJson.failures || []).slice(0, 160));
    R.check('amend 往同一文件追加新函数：不能判成“diff 指纹未变”，新 hunk 必须重新评审',
      whJson.unchanged !== true && whJobHunkIds.includes(currentHunk.id) &&
      currentHunk.id !== oldHunk.id,
      'unchanged=' + whJson.unchanged + ' reason=' + whJson.reason + ' old=' + oldHunk.id + ' cur=' + currentHunk.id +
      ' jobHunkIds=' + JSON.stringify(whJobHunkIds));
    const after = artifacts.loadReview(key);
    R.check('扩展 hunk 的旧数据不被静默删除，但旧说明不冒充新 hunk 已覆盖',
      !!(after.hunks && after.hunks[oldHunk.id]) && !(after.hunks && after.hunks[currentHunk.id]) &&
      !!(after.contexts && after.contexts[currentHunk.id]),
      'hunks=' + JSON.stringify(Object.keys((after && after.hunks) || {})) +
      ' contexts=' + JSON.stringify(Object.keys((after && after.contexts) || {})));
  } catch (e) {
    R.check('用例执行未抛异常', false, (e && e.stack || String(e)).slice(0, 600));
  } finally {
    for (const p of tmp) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* ignore */ } }
  }
  process.exit(R.done() ? 1 : 0);
})();
