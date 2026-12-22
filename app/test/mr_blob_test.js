// test/mr_blob_test.js —— MR 评审 diff 展开上下文（/api/blob）回归测试
//
// 背景：MR 产物 repo 是逻辑标识 gitlab-mr:<instance>:<pid>!<iid>，平台把源码 clone 缓存路径
// 记在 meta.runConfig.repo。/api/blob 以前对逻辑 repo 直接返回 400，diff 的「展开上下文 /
// 展开文件后续内容」永远显示「读取文件内容失败，点击重试」。现改为按产物 key 解析缓存 clone，
// 并优先按产物锚定的 baseSha/targetSha 读取（amend/force push 后仍对应旧评审版本）。
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const APP = path.join(__dirname, '..');
const { createApi } = require(path.join(APP, 'src/http/api'));
const { createArtifactStore } = require(path.join(APP, 'src/storage/artifactStore'));
const { createLlm } = require(path.join(APP, 'src/engine/llm'));
const identity = require(path.join(APP, 'src/gitlab/identity'));

let passed = 0, failed = 0;
async function ok(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
}

function mockRes() {
  return {
    status: 0, body: '',
    writeHead(c) { this.status = c; }, setHeader() {}, end(d) { this.body = d == null ? '' : String(d); },
    json() { try { return JSON.parse(this.body); } catch (e) { return null; } }
  };
}

function buildApi(dataDir, opts) {
  const o = opts || {};
  const artifacts = o.artifacts || createArtifactStore(null, dataDir);
  const api = createApi({
    artifacts,
    queue: { enqueue: () => ({ id: 'j' }), get: async () => null, cancel: () => false, setPayload: () => true, listByKey: async () => [] },
    llm: createLlm(dataDir),
    agent: { agentStatus: async () => ({ ok: false }), reviewAgentsInUse: () => [] },
    config: o.config || {},
    appTitle: 'mr-blob-test',
    kb: { buildBlock: async () => ({ block: '', used: 0 }), retrieve: async () => [] },
    rules: { load: () => ({}), save: d => d, deleteCustom: () => {} },
    gitlab: { configured: () => false, baseUrl: '' },
    archive: { archive: () => ({}), list: async () => [], readHtml: () => null, remove: () => {} },
    auth: o.auth || { enabled: false, userOf: () => null },
    meta: { get: () => null, put: () => {} },
    site: o.site || { get: () => null, configured: false, getDataDir: () => dataDir }
  });
  async function call(method, url) {
    const u = new URL(url, 'http://x');
    const res = mockRes();
    await api.handleApi({ url, method, headers: {} }, res, u.pathname, {}, null);
    return res;
  }
  return { api, call, artifacts };
}

function artifactOf(logicalRepo, mr, targetSha, baseSha, cloneRepo) {
  return {
    repo: logicalRepo, base: 'main', target: 'feature', mr,
    contexts: {}, hunks: {}, threads: {}, findings: {}, comments: {}, flowcharts: {}, md: '',
    meta: {
      runConfig: { repo: cloneRepo, baseSha, targetSha },
      baseSha, targetSha, diffFingerprint: 'test'
    },
    diffSnapshot: { headSha: targetSha, diffBaseSha: baseSha, diffFingerprint: 'test' }
  };
}

(async () => {
  console.log('== MR /api/blob 展开全文回归 ==');
  const tmp = [];
  const mkd = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); tmp.push(d); return d; };
  const dataDir = mkd('argus-mrblob-data-');
  const clone = mkd('argus-mrblob-clone-');
  const git = (...a) => execFileSync('git', ['-C', clone, ...a], { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false' };
  const g = (...a) => execFileSync('git', ['-C', clone, ...a], { env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

  try {
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(clone, 'a.js'), 'const version = "BASE";\n');
    git('add', '-A'); g('commit', '-qm', 'base');
    const baseSha = g('rev-parse', 'HEAD');
    g('checkout', '-q', '-b', 'feature');
    fs.writeFileSync(path.join(clone, 'a.js'), 'const version = "TARGET_V1";\n');
    fs.writeFileSync(path.join(clone, 'fresh.py'), 'print("fresh-v1")\n');
    git('add', '-A'); g('commit', '-qm', 'feat v1');
    const targetSha = g('rev-parse', 'HEAD');
    g('checkout', '-q', 'main');

    const artifacts = createArtifactStore(null, dataDir);
    const INSTANCE = 'gli_3f2a91c4';
    const logicalRepo = identity.mrRepoId(INSTANCE, '7', '3');
    const mr = { instanceId: INSTANCE, projectId: '7', iid: '3', sourceBranch: 'feature', targetBranch: 'main', lastCommit: targetSha };
    const key = artifacts.storeKey(logicalRepo, 'main', 'feature');
    artifacts.saveReview(key, artifactOf(logicalRepo, mr, targetSha, baseSha, clone));

    const env = buildApi(dataDir, { artifacts });
    const q = (extra) => '/api/blob?repo=' + encodeURIComponent(logicalRepo) + '&key=' + key +
      '&base=main&target=feature' + (extra || '');

    await ok('MR 产物带 key 请求 /api/blob：返回 base/target 完整文件', async () => {
      const r = await env.call('GET', q('&path=a.js'));
      assert.strictEqual(r.status, 200, '应 200，实际 ' + r.status + ' ' + r.body);
      const j = r.json();
      assert.ok((j.baseLines || []).join('\n').includes('BASE'), 'baseLines 应为 base 版本：' + JSON.stringify(j.baseLines));
      assert.ok((j.targetLines || []).join('\n').includes('TARGET_V1'), 'targetLines 应为 target 版本：' + JSON.stringify(j.targetLines));
    });

    await ok('新增文件：baseLines 为空、targetLines 返回完整文件', async () => {
      const r = await env.call('GET', q('&path=fresh.py'));
      assert.strictEqual(r.status, 200, r.body);
      const j = r.json();
      assert.strictEqual(j.baseLines, null, '新文件 base 侧应不存在');
      assert.ok((j.targetLines || []).join('\n').includes('fresh-v1'), JSON.stringify(j.targetLines));
    });

    await ok('/api/code 与 /api/blob 共用 MR 缓存解析：按产物锚点读出 targetSha 内容', async () => {
      const r = await env.call('GET', '/api/code?key=' + key + '&path=a.js&mode=full');
      assert.strictEqual(r.status, 200, r.body);
      const j = r.json();
      assert.ok(j.lines.some(x => String(x.text).includes('TARGET_V1')), JSON.stringify(j.lines));
    });

    await ok('路径逃逸：../ 与绝对路径被 400 拒绝', async () => {
      const r1 = await env.call('GET', q('&path=' + encodeURIComponent('../secret')));
      assert.strictEqual(r1.status, 400, r1.body);
      const r2 = await env.call('GET', q('&path=' + encodeURIComponent('/etc/passwd')));
      assert.strictEqual(r2.status, 400, r2.body);
    });

    await ok('缺少 key / key 格式非法一律 400', async () => {
      const r1 = await env.call('GET', '/api/blob?repo=' + encodeURIComponent(logicalRepo) + '&base=main&target=feature&path=a.js');
      assert.strictEqual(r1.status, 400, r1.body);
      assert.ok(/评审 key/.test(r1.json().error || ''), r1.json().error);
      const r2 = await env.call('GET', '/api/blob?repo=' + encodeURIComponent(logicalRepo) + '&key=zzz&base=main&target=feature&path=a.js');
      assert.strictEqual(r2.status, 400, r2.body);
    });

    await ok('key 属于另一个 MR：返回 403，不能串读当前 MR 的缓存', async () => {
      const otherRepo = identity.mrRepoId(INSTANCE, '8', '1');
      const otherMr = { instanceId: INSTANCE, projectId: '8', iid: '1', sourceBranch: 'feature', targetBranch: 'main', lastCommit: targetSha };
      const otherKey = artifacts.storeKey(otherRepo, 'main', 'feature');
      artifacts.saveReview(otherKey, artifactOf(otherRepo, otherMr, targetSha, baseSha, clone));
      const r = await env.call('GET', '/api/blob?repo=' + encodeURIComponent(logicalRepo) + '&key=' + otherKey + '&base=main&target=feature&path=a.js');
      assert.strictEqual(r.status, 403, '应 403，实际 ' + r.status + ' ' + r.body);
      assert.ok(/不匹配/.test(r.json().error || ''), r.json().error);
    });

    await ok('缓存 clone 不可用：返回明确错误，不再谎称只保存差异片段', async () => {
      const missRepo = identity.mrRepoId(INSTANCE, '9', '1');
      const missMr = { instanceId: INSTANCE, projectId: '9', iid: '1', sourceBranch: 'feature', targetBranch: 'main', lastCommit: targetSha };
      const missKey = artifacts.storeKey(missRepo, 'main', 'feature');
      artifacts.saveReview(missKey, artifactOf(missRepo, missMr, targetSha, baseSha, path.join(dataDir, 'no-such-clone')));
      const r = await env.call('GET', '/api/blob?repo=' + encodeURIComponent(missRepo) + '&key=' + missKey + '&base=main&target=feature&path=a.js');
      assert.strictEqual(r.status, 404, '应 404，实际 ' + r.status + ' ' + r.body);
      assert.ok(/本地缓存仓库不可用/.test(r.json().error || ''), r.json().error);
    });

    await ok('amend/force push 后分支前进：仍按产物记录的 targetSha 读旧评审版本', async () => {
      g('checkout', '-q', 'feature');
      fs.writeFileSync(path.join(clone, 'a.js'), 'const version = "TARGET_V2";\n');
      git('add', '-A'); g('commit', '-q', '--amend', '-m', 'amended v2');
      const newSha = g('rev-parse', 'HEAD');
      g('checkout', '-q', 'main');
      assert.notStrictEqual(newSha, targetSha, '前置：amend 后远端口提交已变化');
      const r = await env.call('GET', q('&path=a.js'));
      assert.strictEqual(r.status, 200, r.body);
      const lines = (r.json().targetLines || []).join('\n');
      assert.ok(lines.includes('TARGET_V1') && !lines.includes('TARGET_V2'),
        '必须读取产物锚定的旧提交 TARGET_V1，实际：' + lines.slice(0, 120));
    });

    await ok('团队 viewer：MR 缓存 clone 在 codeDir 之外仍被白名单拒绝', async () => {
      const codeDir = mkd('argus-mrblob-code-');
      const viewer = { id: 'v1', username: 'v1', role: 'viewer' };
      const siteCfg = { get: () => ({ dataDir, codeDir }), configured: true, getDataDir: () => dataDir };
      const vEnv = buildApi(dataDir, {
        artifacts,
        auth: { enabled: true, userOf: () => viewer },
        site: siteCfg
      });
      const r = await vEnv.call('GET', q('&path=a.js'));
      assert.strictEqual(r.status, 400, '应 400，实际 ' + r.status + ' ' + r.body);
      assert.ok(/codeDir|代码克隆目录|当前角色/.test(r.json().error || ''), r.json().error);
    });
  } catch (e) {
    failed++;
    console.error('  ✗ 用例初始化失败：' + (e && e.stack || e));
  } finally {
    for (const d of tmp) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* ignore */ } }
  }
  console.log('\n结果：' + passed + ' 通过，' + failed + ' 失败');
  process.exit(failed ? 1 : 0);
})();
