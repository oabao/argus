// tests/checks/c77-mr-fullfile-context.js —— MR 评审 diff 展开全文上下文回归
//
// 用户报障：MR 评审 diff 里点「展开上下文 / 展开文件后续内容」一直显示
// 「读取文件内容失败，点击重试」。根因：MR 产物的 repo 是 gitlab-mr:... 逻辑标识，
// /api/blob 以前直接 400；前端又把真实错误吞成通用重试文案。
// 本用例锁：MR 逻辑 repo + key 能读取缓存 clone 的完整文件；前端带 key、保留真实错误。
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
const identity = require(path.join(APP, 'src/gitlab/identity'));

const R = createRunner('MR 评审展开全文上下文');
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'c77', GIT_AUTHOR_EMAIL: 'c77@t', GIT_COMMITTER_NAME: 'c77', GIT_COMMITTER_EMAIL: 'c77@t' };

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
  const mkd = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); tmp.push(d); return d; };
  try {
    const dataDir = mkd('argus-c77-data-');
    const clone = mkd('argus-c77-clone-');
    const git = (...a) => execFileSync('git', ['-C', clone, ...a], { env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(clone, 'a.js'), 'const v = "BASE";\n');
    git('add', '-A'); git('commit', '-qm', 'base');
    const baseSha = git('rev-parse', 'HEAD');
    git('checkout', '-q', '-b', 'feature');
    fs.writeFileSync(path.join(clone, 'a.js'), 'const v = "FEATURE_FULL_FILE_CONTENT";\n');
    git('add', '-A'); git('commit', '-qm', 'feat');
    const targetSha = git('rev-parse', 'HEAD');
    git('checkout', '-q', 'main');

    const artifacts = createArtifactStore(null, dataDir);
    const instanceId = 'gli_3f2a91c4';
    const logicalRepo = identity.mrRepoId(instanceId, '2', '1');
    const key = artifacts.storeKey(logicalRepo, 'main', 'feature');
    artifacts.saveReview(key, {
      repo: logicalRepo, base: 'main', target: 'feature',
      mr: { instanceId, projectId: '2', iid: '1', sourceBranch: 'feature', targetBranch: 'main', lastCommit: targetSha },
      contexts: {}, hunks: {}, threads: {}, findings: {}, comments: {}, flowcharts: {}, md: '',
      meta: { runConfig: { repo: clone, baseSha, targetSha }, baseSha, targetSha },
      diffSnapshot: { headSha: targetSha, diffBaseSha: baseSha }
    });

    const api = createApi({
      artifacts,
      queue: { enqueue: () => ({ id: 'j' }), get: async () => null, cancel: () => false, setPayload: () => true, listByKey: async () => [] },
      llm: createLlm(dataDir),
      agent: { agentStatus: async () => ({ ok: false }), reviewAgentsInUse: () => [] },
      config: {}, appTitle: 'c77',
      kb: { buildBlock: async () => ({ block: '', used: 0 }), retrieve: async () => [] },
      rules: { load: () => ({}), save: d => d, deleteCustom: () => {} },
      gitlab: { configured: () => false, baseUrl: '' },
      archive: { archive: () => ({}), list: async () => [], readHtml: () => null, remove: () => {} },
      auth: { enabled: false, userOf: () => null },
      meta: { get: () => null, put: () => {} },
      site: { get: () => null, configured: false, getDataDir: () => dataDir },
      presets: { async list() { return []; }, async get() { return null; }, catalog: () => [] }
    });
    const call = async (method, url) => {
      const u = new URL(url, 'http://x');
      const res = mockRes();
      await api.handleApi({ url, method, headers: {} }, res, u.pathname, {}, null);
      return res;
    };

    const blobUrl = '/api/blob?repo=' + encodeURIComponent(logicalRepo) + '&key=' + key +
      '&base=main&target=feature&path=' + encodeURIComponent('a.js');

    const r = await call('GET', blobUrl);
    const j = r.json() || {};
    R.check('MR 逻辑 repo 带 key 调 /api/blob 能读到完整文件内容',
      r.status === 200 &&
      (j.baseLines || []).join('\n').includes('BASE') &&
      (j.targetLines || []).join('\n').includes('FEATURE_FULL_FILE_CONTENT'),
      'status=' + r.status + ' body=' + (r.body || '').slice(0, 200));

    const rNoKey = await call('GET', '/api/blob?repo=' + encodeURIComponent(logicalRepo) + '&base=main&target=feature&path=a.js');
    const noKeyJ = rNoKey.json() || {};
    R.check('MR 模式缺 key 返回明确 400 并说明原因（前端可展示）',
      rNoKey.status === 400 && /评审 key/.test(noKeyJ.error || ''),
      'status=' + rNoKey.status + ' body=' + (rNoKey.body || '').slice(0, 200));

    // 静态断言前端接线：MR blob 请求必须带 key；错误信息必须保留给 errorRow，不能只显示通用重试。
    const appJs = fs.readFileSync(path.join(APP, 'public/app.js'), 'utf8');
    const ensureBlock = /async function ensureBlob[\s\S]*?\n  \}/.exec(appJs)?.[0] || '';
    const errBlock = /function errorRow[\s\S]*?\n  \}/.exec(appJs)?.[0] || '';
    R.check('前端 ensureBlob 会把评审 key 传给 /api/blob',
      /\/api\/blob\?/.test(ensureBlock) && /state\.key/.test(ensureBlock) && /key=/.test(ensureBlock),
      'ensureBlob 未带 state.key');
    R.check('前端 errorRow 展示后端真实错误原因并保留重试入口',
      /errorMessage/.test(ensureBlock) && /errorMessage/.test(errBlock) && /读取文件内容失败/.test(errBlock),
      'errorRow 仍只显示通用文案');
  } catch (e) {
    R.check('用例执行未抛异常', false, (e && e.stack || String(e)).slice(0, 600));
  } finally {
    for (const d of tmp) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* ignore */ } }
  }
  process.exit(R.done() ? 1 : 0);
})();
