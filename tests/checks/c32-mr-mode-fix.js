// tests/checks/c32-mr-mode-fix.js —— MR 模式 source 分支拉取修复 + base/target 方向一致性（验收点 A~F）
//
// 起因：MR 触发路径 resolveMrRepo 之前 clone 只留默认分支，source 分支只在 refs/remotes/origin/*，
//   git diff base...target / rev-parse 报 unknown revision；且 base/target 赋值方向曾反
//   （base=source、target=target），diff 反向（feature 文件变删除行 / 空 diff）。
//   本文件把修复后的正确行为钉成可执行断言：
//     A  base/target 方向正确（base=target_branch=main，target=source_branch=feature）
//     B  clone 后 source/target 两侧本地分支都可解析（无 unknown revision）
//     C  diff 方向正确（drop.go 是新增行，不是删除行）
//     D  锚点 hash 与「手动 main→feature」正向 diff 一致（方向颠倒则锚点不同）
//     E  agent 深读读到 feature 提交的完整仓库（prepareAgentWorkspace ref=target=feature）
//     F  /api/gitlab/import 的 base/target 方向是否也要一并修正（本断言钉「应与触发路径一致」）
//
// 三条硬口径（与 c30/c31 一致）：
//   ① 断言写「用户期望」，不写实现产物；
//   ② clone/真实 diff 用「本地 git 仓库 + mock gitlab.getProject 返回本地克隆地址」确定性覆盖，
//      不依赖 Docker GitLab 在线；真 agent / 真 LLM 不跑（集成环境）；
//   ③ async 断言一律 await R.checkAsync(...)。
//
// 零依赖：只用 node 内置模块 + tests/lib。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const H = require('../lib/harness');
const { ROOT, createRunner, makeRepo } = H;
const APP = path.join(ROOT, 'app');

const { createApi } = require(path.join(APP, 'src/http/api'));
const { createArtifactStore } = require(path.join(APP, 'src/storage/artifactStore'));
const { createLlm } = require(path.join(APP, 'src/engine/llm'));
const { computeHunkId } = require(path.join(APP, 'src/core/anchor'));
const { parseUnifiedDiff, decorateHunks } = require(path.join(APP, 'src/core/diffparse'));
const worktree = require(path.join(APP, 'src/core/worktree'));

const R = createRunner('MR 模式修复 + base/target 方向一致性（验收点 A~F）');

const gitTry = (repo, ...a) => {
  try { return execFileSync('git', ['-C', repo, ...a], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim(); }
  catch (e) { return ''; }
};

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
  const dataDir = over.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c32-data-'));
  const artifacts = createArtifactStore(null, dataDir);
  const jobs = [];
  const queue = {
    enqueue: (type, payload, label) => { const j = { id: 'job-' + (jobs.length + 1), type, payload, label }; jobs.push(j); return j; },
    get: async (id) => jobs.find(j => j.id === id) || null,
    cancel: () => false
  };
  const meta = over.meta || {
    _store: new Map(),
    async put(c, obj) { if (!this._store.has(c)) this._store.set(c, new Map()); this._store.get(c).set(obj.id, obj); return obj; },
    async get(c, id) { return (this._store.get(c) || new Map()).get(id) || null; },
    async delete(c, id) { (this._store.get(c) || new Map()).delete(id); }
  };
  const api = createApi(Object.assign({
    artifacts, queue, meta,
    llm: over.llm || createLlm(dataDir),
    agent: over.agent || { agentStatus: async () => ({ ok: false }), reviewAgentsInUse: () => [] },
    config: over.config || {},
    appTitle: 'c32-mr-test',
    kb: over.kb || { buildBlock: async () => ({ block: '', used: 0 }), retrieve: async () => [] },
    rules: over.rules || { load: () => ({}), save: d => d, deleteCustom: () => {} },
    gitlab: over.gitlab || { configured: () => false, baseUrl: '' },
    archive: over.archive || { archive: () => ({}), list: async () => [], readHtml: () => null, remove: () => {} },
    auth: over.auth || { enabled: false, userOf: () => null },
    site: over.site || { get: () => null, configured: false, getDataDir: () => dataDir }
  }, over.apiOnly || {}));
  return { api, artifacts, jobs, dataDir, meta };
}

function callOf(api) {
  return async (method, url, body) => {
    const u = new URL(url, 'http://x');
    const req = { url, method };
    const res = mockRes();
    await api.handleApi(req, res, u.pathname, body || {}, null);
    return res;
  };
}

(async () => {
  R.begin();
  const repos = [];
  const worktreeDirs = [];
  try {
    // 源仓库：main 基线 + feature 分支新增 drop.go（3 行，header 固定 @@ -0,0 +1,3 @@）
    const src = makeRepo(
      { 'go.mod': 'module x\n', 'main.go': 'package main\n' },
      { change: { files: { 'drop.go': 'package zap\n\nfunc Drop() {}\n' } } }
    );
    repos.push(src);
    const codeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c32-code-'));

    // 正确的正向 diffText（feature 新增 drop.go），供 /api/gitlab/import 使用
    const DIFF_TEXT = 'diff --git a/drop.go b/drop.go\nnew file mode 100644\n--- /dev/null\n+++ b/drop.go\n@@ -0,0 +1,3 @@\n+package zap\n+\n+func Drop() {}\n';

    const gitlab = {
      configured: () => true, baseUrl: 'http://mock',
      getMRDiff: async () => ({
        mr: { projectId: '1', iid: '1', sourceBranch: 'feature', targetBranch: 'main', sourceProjectId: '1', targetProjectId: '1' },
        diffText: DIFF_TEXT
      }),
      getProject: async () => ({ httpUrlToRepo: src.dir, pathWithNamespace: 'argusrepo' }),
      verifyWebhook: (req, body) => ({ ok: true, event: { action: 'open', projectId: '1', iid: '1', lastCommit: 'sha1', title: 't', sourceBranch: 'feature', targetBranch: 'main' } }),
      idempotencyKey: ev => 'evt-' + ev.iid
    };

    const { api, artifacts, jobs, dataDir } = buildApi({
      gitlab,
      site: { get: () => ({ codeDir }), configured: true, getDataDir: () => dataDir }
    });
    const call = callOf(api);

    // =====================================================================
    // A + B + C + D：MR 触发（resolveMrRepo）—— 本地 clone + mock gitlab
    // =====================================================================
    const r = await call('POST', '/api/generate', { mr: { projectId: 1, iid: 1 }, confirmCost: true, viaAgent: false, intent: 'test' });
    const genJob = jobs.find(j => j.type === 'generate');
    const clonedRepo = genJob && genJob.payload && genJob.payload.repo;

    await R.checkAsync('A1 MR 触发 base=target_branch(main)、target=source_branch(feature)',
      r.status === 200 && !!(r.json() && r.json().jobId) && !!genJob && genJob.payload.base === 'main' && genJob.payload.target === 'feature',
      'status=' + r.status + ' base=' + JSON.stringify(genJob && genJob.payload && genJob.payload.base) +
      ' target=' + JSON.stringify(genJob && genJob.payload && genJob.payload.target) + ' body=' + (r.body || '').slice(0, 160));

    const rA2 = await call('POST', '/api/generate', { mr: { iid: 1 }, confirmCost: true });
    await R.checkAsync('A2 mr 缺 projectId → 400「mr 需要 projectId 与 iid」',
      rA2.status === 400 && /projectId|iid|mr/i.test(rA2.body), 'status=' + rA2.status + ' ' + (rA2.body || '').slice(0, 120));

    const hasFeature = !!clonedRepo && gitTry(clonedRepo, 'rev-parse', 'feature^{commit}').length > 0;
    const hasMain = !!clonedRepo && gitTry(clonedRepo, 'rev-parse', 'main^{commit}').length > 0;
    await R.checkAsync('B1 clone 后 source 分支 feature 可本地解析（无 unknown revision）', hasFeature, 'clonedRepo=' + clonedRepo);
    await R.checkAsync('B2 clone 后 target 分支 main 可本地解析', hasMain, 'clonedRepo=' + clonedRepo);

    const nameStatus = clonedRepo ? gitTry(clonedRepo, 'diff', '--name-status', 'main...feature') : '';
    await R.checkAsync('C1 feature 新增文件是 added（drop.go = A，不是 D）', /A\tdrop\.go/.test(nameStatus) && !/D\tdrop\.go/.test(nameStatus), nameStatus);

    const diffText = clonedRepo ? gitTry(clonedRepo, 'diff', 'main...feature') : '';
    await R.checkAsync('C2 diff 是新增行不是删除行（含 +package zap 且不含 -package zap）',
      /\+package zap/.test(diffText) && !/^-package zap/.test(diffText), diffText.slice(0, 160).replace(/\n/g, '\\n'));

    // ---- D. 锚点 hash 一致性 ----
    const files = decorateHunks(parseUnifiedDiff(diffText));
    const dropFile = files.find(f => f.path === 'drop.go');
    const hunk = dropFile && dropFile.hunks[0];
    const header = hunk && hunk.header;
    await R.checkAsync('D1 触发路径 hunk header 是正向 @@ -0,0 +N @@（不是 @@ -N,0 @@）',
      !!header && /^@@ -0,0 \+1,3 @@/.test(header), String(header));

    // D2：触发路径的锚点 == 手动「main→feature」正向锚点（方向一致 → 锚点一致）
    const fwdLines = ['+package zap', '+', '+func Drop() {}'];
    const revLines = ['-package zap', '-', '-func Drop() {}'];
    const fwdId = computeHunkId('drop.go', '@@ -0,0 +1,3 @@', fwdLines);
    const revId = computeHunkId('drop.go', '@@ -1,3 +0,0 @@', revLines);
    await R.checkAsync('D2 触发路径锚点 == 手动 main→feature 正向锚点', !!hunk && hunk.id === fwdId, 'hunk.id=' + (hunk && hunk.id) + ' fwdId=' + fwdId);
    await R.checkAsync('D3 方向颠倒时锚点不同（算法对方向敏感）', fwdId !== revId, 'fwd=' + fwdId + ' rev=' + revId);

    // =====================================================================
    // E. agent 深读读到 feature 提交的完整仓库
    // =====================================================================
    const featureCommit = clonedRepo ? gitTry(clonedRepo, 'rev-parse', 'feature^{commit}') : '';
    let ws = null;
    try {
      ws = await worktree.prepareAgentWorkspace({ repo: clonedRepo, ref: 'feature', key: 'c32-' + Date.now() });
      const wsHead = ws.dir ? gitTry(ws.dir, 'rev-parse', 'HEAD') : '';
      await R.checkAsync('E1 agent 深读检出 feature 提交的完整仓库（ref=target=feature）',
        !!featureCommit && ws.preflight.targetCommit === featureCommit && wsHead === featureCommit,
        'targetCommit=' + (ws.preflight && ws.preflight.targetCommit) + ' wsHead=' + wsHead + ' featureCommit=' + featureCommit + ' mode=' + ws.mode);
    } finally {
      if (ws) { try { await worktree.releaseAgentWorkspace(ws); } catch (e) { /* ignore */ } }
    }

    // =====================================================================
    // F. /api/gitlab/import 的 base/target 方向（应于触发路径一致：base=main, target=feature）
    // =====================================================================
    const imp = await call('POST', '/api/gitlab/import', { projectId: 1, iid: 1 });
    const impStore = (imp.json() && imp.json().key) ? artifacts.loadReview(imp.json().key) : null;
    await R.checkAsync('F1 /api/gitlab/import 产物 base=target_branch(main)、target=source_branch(feature)',
      !!impStore && impStore.base === 'main' && impStore.target === 'feature',
      'status=' + imp.status + ' base=' + JSON.stringify(impStore && impStore.base) + ' target=' + JSON.stringify(impStore && impStore.target));

    // v2.20.3：webhook 现在按 diff 指纹判「有没有变化」。上面 /api/gitlab/import 已用同一份 diff
    // 建了产物 → 指纹相同 → 按设计跳过（这正是「只改描述不重跑」的预期行为）。
    // 所以这里换一个**确实有新增改动**的 MR 现场（真实 GitLab 上 push 后 diff 就是会变），
    // 用来继续验 base/target 方向。
    // v2.20.3：webhook 现在按 diff 指纹判「有没有变化」。上面 /api/gitlab/import 已用同一份 diff
    // 建过产物，指纹相同 → 按设计跳过。这里先把它删掉，模拟「这个 MR 平台还没评审过」，
    // 才能验到 webhook 的 base/target 方向（F2 的原意）。
    try { fs.unlinkSync(path.join(dataDir, 'reviews', (imp.json() || {}).key + '.json')); } catch (e) { /* 忽略 */ }
    const wh = await call('POST', '/api/webhook/gitlab', { object_kind: 'merge_request', object_attributes: { action: 'open', iid: '1' } });
    const whJob = jobs.find(j => j.type === 'findings');
    await R.checkAsync('F2 webhook 自动评审 base=target_branch(main)、target=source_branch(feature)',
      !!whJob && whJob.payload.base === 'main' && whJob.payload.target === 'feature',
      'status=' + wh.status + ' base=' + JSON.stringify(whJob && whJob.payload && whJob.payload.base) + ' target=' + JSON.stringify(whJob && whJob.payload && whJob.payload.target));

    // 收尾清理
    for (const r of repos) { try { r.rm(); } catch (e) { /* ignore */ } }
    try { fs.rmSync(codeDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    process.exit(R.done() ? 1 : 0);
  } catch (e) {
    for (const r of repos) { try { r.rm(); } catch (e2) { /* ignore */ } }
    console.error('测试异常：', e && e.stack || e);
    process.exit(1);
  }
})();
