// test/hardening_test.js —— v2.6.33 后端加固回归测试（零依赖，node test/hardening_test.js）
//
// 覆盖审计第二波 10+2 条：
//   1.  /api/diff 剪枝幽灵条目（hunks/findings/comments/threads/flowcharts + HTML 文件）
//   2.  webhook 幂等并发（两个并发调用只入队一次；失败清占位可重试）
//   3.  storeKey 的 gitlab-mr: 前缀不再拼 process.cwd()（换启动目录 key 不变）
//   4.  diff 缓存：同 sha 命中 / 分支前进后自动失效
//   5.  readBody：坏 JSON → 400「请求体不是合法 JSON」；超上限 → 413「请求体过大」
//   6.  登录限流：同 IP+用户名连错 5 次后第 6 次即锁 10 分钟
//   7.  allowSignup 新默认：已有账号 → 默认关闭；显式 true 开放；空表（首个账号）永远允许
//   8.  repo 白名单：团队模式 viewer 拒绝 codeDir 之外；developer+ 不受限；个人模式放行；allowOutsideCodeDir 放宽
//   9.  sha 锚定：/api/diff 把 baseSha/targetSha 写进 store.meta；/api/code 优先按 sha 读
//   10. /api/job 透出 job.partial（无则省略）
//   11. inqueue 启动清理：done/error/canceled 超 7 天剔除（只清记录）
//   12. worktree 子模块提示：未初始化子模块 → warning 提示（不阻断）
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { execFileSync } = require('child_process');

const APP = path.join(__dirname, '..');
const { createApi, diffFilesCached, _diffCache } = require(path.join(APP, 'src/http/api'));
const { createArtifactStore } = require(path.join(APP, 'src/storage/artifactStore'));
const { createLlm } = require(path.join(APP, 'src/engine/llm'));
const { Auth, LOGIN_LOCK_MSG } = require(path.join(APP, 'src/core/auth'));
const { InProcessQueue } = require(path.join(APP, 'src/queue/inqueue'));
const worktree = require(path.join(APP, 'src/core/worktree'));

let passed = 0, failed = 0;
async function ok(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
}

function mockRes() {
  return {
    status: 0, body: '', headers: {},
    writeHead(code, headers) { this.status = code; Object.assign(this.headers, headers || {}); },
    setHeader(k, v) { this.headers[k] = v; },
    end(data) { this.body = data == null ? '' : String(data); },
    json() { try { return JSON.parse(this.body); } catch (e) { return null; } }
  };
}

function gitOf(repo) {
  return (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
}

// 造一个 main → feature 的两提交仓库（a.js 有差异）
function makeRepo(prefix) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const git = gitOf(repo);
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t'); git('config', 'user.name', 't'); git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(repo, 'a.js'), 'function add(a, b) {\n  return a + b;\n}\n');
  git('add', '-A'); git('commit', '-qm', 'init');
  git('checkout', '-q', '-b', 'feature');
  fs.writeFileSync(path.join(repo, 'a.js'), 'function add(a, b) {\n  if (typeof a !== "number") throw new Error("bad a");\n  return a + b;\n}\n');
  git('add', '-A'); git('commit', '-qm', 'feat');
  git('checkout', '-q', 'main');
  return repo;
}

const DIFF_TEXT = 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1,3 +1,4 @@\n function add(a, b) {\n+  const s = a + b;\n  return s;\n }\n';

// 元数据 mock：异步实现（put/get 带 10ms 延迟，放大并发窗口，专测幂等竞态）
function asyncMeta() {
  const store = new Map();
  const col = (c) => { if (!store.has(c)) store.set(c, new Map()); return store.get(c); };
  const delay = () => new Promise(r => setTimeout(r, 10));
  return {
    _store: store,
    async put(c, obj) { await delay(); col(c).set(obj.id, obj); return obj; },
    async get(c, id) { await delay(); return col(c).get(id) || null; },
    async delete(c, id) { await delay(); col(c).delete(id); },
    async list(c) { await delay(); return [...col(c).values()]; }
  };
}

function buildApi(over = {}) {
  const dataDir = over.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'argus-hdn-data-'));
  const artifacts = createArtifactStore(null, dataDir);
  const jobs = [];
  const queue = {
    enqueue: (type, payload, label) => { const j = { id: 'job-' + (jobs.length + 1), type, payload }; jobs.push(j); return j; },
    get: async (id) => jobs.find(j => j.id === id) || null,
    cancel: () => false
  };
  const meta = over.meta || asyncMeta();
  const api = createApi(Object.assign({
    artifacts, queue, meta,
    llm: createLlm(dataDir),
    agent: { agentStatus: async () => ({ ok: false }), reviewAgentsInUse: () => [] },
    config: over.config || {},
    appTitle: 'hardening-test',
    kb: { buildBlock: async () => ({ block: '', used: 0 }), retrieve: async () => [] },
    rules: { load: () => ({}), save: d => d, deleteCustom: () => {} },
    gitlab: over.gitlab || { configured: () => false, baseUrl: '' },
    archive: { archive: () => ({}), list: async () => [], readHtml: () => null, remove: () => {} },
    auth: over.auth !== undefined ? over.auth : { enabled: false, userOf: () => null },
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
  console.log('== v2.6.33 后端加固回归测试 ==');

  // ---------- 3. storeKey：gitlab-mr 不再含 cwd ----------
  await ok('storeKey：gitlab-mr 逻辑标识不拼 cwd（换启动目录 key 不变）', async () => {
    const { artifacts } = buildApi();
    const expected = crypto.createHash('sha256').update('gitlab-mr:12!34|src|tgt', 'utf8').digest('hex').slice(0, 16);
    const orig = process.cwd();
    try {
      process.chdir(os.tmpdir());
      const k2 = artifacts.storeKey('gitlab-mr:12!34', 'src', 'tgt');
      assert.strictEqual(k2, expected, 'MR key 应等于原串哈希，实际 ' + k2);
    } finally { process.chdir(orig); }
    assert.strictEqual(artifacts.storeKey('gitlab-mr:12!34', 'src', 'tgt'), expected);
  });
  await ok('storeKey：本地仓库 key 仍按绝对路径口径（相对/绝对输入等价）', async () => {
    const { artifacts } = buildApi();
    const repo = makeRepo('argus-hdn-key-');
    const rel = path.relative(process.cwd(), repo);
    assert.strictEqual(artifacts.storeKey(rel, 'a', 'b'), artifacts.storeKey(path.resolve(repo), 'a', 'b'));
    fs.rmSync(repo, { recursive: true, force: true });
  });

  // ---------- 4. diff 缓存 ----------
  await ok('diff 缓存：同 sha 两次调用返回同一份解析结果（不再重跑 git diff）', async () => {
    const repo = makeRepo('argus-hdn-cache-');
    _diffCache.clear();
    const f1 = diffFilesCached(repo, 'main', 'feature');
    const f2 = diffFilesCached(repo, 'main', 'feature');
    assert.strictEqual(f1, f2, '命中缓存应返回同一对象引用');
    assert.strictEqual(_diffCache.size, 1, '缓存里应只有一条记录');
    fs.rmSync(repo, { recursive: true, force: true });
  });
  await ok('diff 缓存：分支前进（sha 变化）后自动失效，读到新内容', async () => {
    const repo = makeRepo('argus-hdn-cache2-');
    _diffCache.clear();
    const f1 = diffFilesCached(repo, 'main', 'feature');
    const git = gitOf(repo);
    git('checkout', '-q', 'feature');
    fs.writeFileSync(path.join(repo, 'a.js'), 'function add(a, b) {\n  // CACHE-INVALIDATE-7q\n  return a + b;\n}\n');
    git('add', '-A'); git('commit', '-qm', 'feat2');
    git('checkout', '-q', 'main');
    const f2 = diffFilesCached(repo, 'main', 'feature');
    assert.notStrictEqual(f2, f1, '分支前进后必须是新解析结果');
    const allText = f2.map(f => f.hunks.map(h => h.diffText).join('\n')).join('\n');
    assert.ok(allText.includes('CACHE-INVALIDATE-7q'), '新解析结果应包含新提交内容');
    fs.rmSync(repo, { recursive: true, force: true });
  });

  // ---------- 5. readBody：错误分型 ----------
  await ok('readBody：坏 JSON 拒绝且错误带 400 状态码与固定文案', async () => {
    const { api } = buildApi();
    const req = new EventEmitter();
    const p = api.readBody(req).then(
      () => { throw new Error('坏 JSON 不应 resolve'); },
      e => {
        assert.strictEqual(e.status, 400, '应有 status=400');
        assert.strictEqual(e.message, '请求体不是合法 JSON');
      });
    req.emit('data', '这不是 JSON{');
    req.emit('end');
    await p;
  });
  await ok('readBody：超过 32MB 上限拒绝且错误带 413 状态码', async () => {
    const { api } = buildApi();
    const req = new EventEmitter();
    req.destroy = () => {};
    const p = api.readBody(req).then(
      () => { throw new Error('超限 body 不应 resolve'); },
      e => {
        assert.strictEqual(e.status, 413, '应有 status=413');
        assert.strictEqual(e.message, '请求体过大');
      });
    req.emit('data', 'x'.repeat(17e6));
    req.emit('data', 'x'.repeat(17e6));
    await p;
  });
  await ok('readBody：正常 JSON / 空 body 语义不变', async () => {
    const { api } = buildApi();
    const r1 = new EventEmitter();
    const p1 = api.readBody(r1);
    r1.emit('data', '{"a":1}'); r1.emit('end');
    assert.deepStrictEqual(await p1, { a: 1 });
    const r2 = new EventEmitter();
    const p2 = api.readBody(r2);
    r2.emit('end');
    assert.deepStrictEqual(await p2, {});
  });

  // ---------- 2. webhook 幂等并发 ----------
  await ok('webhook 幂等：两个并发同事件只入队一次（双倍花费修复）', async () => {
    const gl = {
      configured: () => true, baseUrl: 'http://gl',
      verifyWebhook: (req, body) => ({ ok: true, event: body.ev }),
      idempotencyKey: ev => 'evt-' + ev.iid,
      getMRDiff: async () => ({
        mr: { projectId: 12, iid: 34, sourceBranch: 'src', targetBranch: 'tgt', title: 'mr', webUrl: 'u' },
        diffText: DIFF_TEXT
      })
    };
    const { api, jobs } = buildApi({ gitlab: gl });
    const call = callOf(api);
    const ev = { action: 'open', projectId: 12, iid: 34 };
    const [r1, r2] = await Promise.all([
      call('POST', '/api/webhook/gitlab', { ev }),
      call('POST', '/api/webhook/gitlab', { ev })
    ]);
    const rs = [r1, r2].sort((a, b) => a.status - b.status);
    assert.strictEqual(rs[0].status, 200);
    assert.strictEqual(rs[1].status, 200);
    assert.strictEqual(jobs.length, 1, '并发同事件只应入队一次，实际 ' + jobs.length);
    assert.ok(rs[0].json().jobId || rs[1].json().jobId, '其中一个响应应带 jobId');
    const dedup = [r1, r2].some(r => r.json().deduplicated === true);
    assert.ok(dedup, '其中一个响应应标记 deduplicated');
  });
  await ok('webhook 幂等：完成后同一事件重发 → deduplicated，不再入队', async () => {
    const writes = [];
    const gl = {
      configured: () => true, baseUrl: 'http://gl',
      verifyWebhook: (req, body) => ({ ok: true, event: body.ev }),
      idempotencyKey: ev => 'evt-' + ev.iid,
      // 评论可能已经创建，只是响应缺了 ID。重投事件不能再写一次。
      postMRNote: async () => { writes.push('note'); return {}; },
      getMR: async () => ({ description: '' }),
      updateMRDescription: async () => { writes.push('description'); throw Error('描述暂不可写'); },
      getMRDiff: async () => ({ mr: { projectId: 12, iid: 35, sourceBranch: 'src', targetBranch: 'tgt' }, diffText: DIFF_TEXT })
    };
    const meta = asyncMeta();
    const { api, jobs } = buildApi({ gitlab: gl, meta });
    const call = callOf(api);
    const ev = { action: 'open', projectId: 12, iid: 35 };
    const r1 = await call('POST', '/api/webhook/gitlab', { ev });
    assert.strictEqual(r1.status, 200);
    assert.strictEqual(jobs.length, 1);
    assert.strictEqual(r1.json().publication, 'pending');
    assert.match(r1.json().comment.error, /未返回新评论 ID/);
    assert.deepStrictEqual(writes, ['note', 'description']);
    const accepted = structuredClone(await meta.get('webhookSeen', 'evt-35'));
    assert.strictEqual(accepted.jobId, jobs[0].id);
    assert.strictEqual(accepted.digest, r1.json().digest);
    const r2 = await call('POST', '/api/webhook/gitlab', { ev });
    assert.strictEqual(r2.status, 200);
    assert.strictEqual(r2.json().deduplicated, true, '重发应去重');
    assert.strictEqual(jobs.length, 1, '去重后不再入队');
    assert.deepStrictEqual(writes, ['note', 'description'], '重投不能再次回写 GitLab');
    const rec = meta._store.get('webhookSeen').get('evt-35');
    assert.deepStrictEqual(rec, accepted, '重投应保留原任务和待发布记录');
    assert.strictEqual(rec.state, 'done', '幂等记录应为 done 态');
  });
  await ok('webhook 幂等：执行失败清占位，同一事件重发可重试', async () => {
    let fail = true;
    const gl = {
      configured: () => true, baseUrl: 'http://gl',
      verifyWebhook: (req, body) => ({ ok: true, event: body.ev }),
      idempotencyKey: ev => 'evt-' + ev.iid,
      getMRDiff: async () => { if (fail) throw new Error('GitLab 挂了'); return { mr: { projectId: 12, iid: 36, sourceBranch: 'src', targetBranch: 'tgt' }, diffText: DIFF_TEXT }; }
    };
    const meta = asyncMeta();
    const { api, jobs } = buildApi({ gitlab: gl, meta });
    const call = callOf(api);
    const ev = { action: 'open', projectId: 12, iid: 36 };
    const r1 = await call('POST', '/api/webhook/gitlab', { ev });
    assert.strictEqual(r1.status, 502, '失败应 502，实际 ' + r1.status);
    assert.strictEqual(jobs.length, 0);
    assert.strictEqual(meta._store.get('webhookSeen').get('evt-36'), undefined, '失败后占位应被清除');
    fail = false;
    const r2 = await call('POST', '/api/webhook/gitlab', { ev });
    assert.strictEqual(r2.status, 200, '重发应可重试，实际 ' + r2.status + ' ' + r2.body);
    assert.strictEqual(jobs.length, 1, '重试成功应入队一次');
  });

  // ---------- 2.6 MR base/target 方向（import/webhook 与 trigger 同口径：base=targetBranch, target=sourceBranch） ----------
  await ok('MR 导入：落盘 store.base=targetBranch、store.target=sourceBranch', async () => {
    const gl = {
      configured: () => true, baseUrl: 'http://gl',
      getMRDiff: async () => ({ mr: { projectId: 1, iid: 81, sourceBranch: 'feat/x', targetBranch: 'main', title: 't', webUrl: 'u' }, diffText: DIFF_TEXT })
    };
    const { api, artifacts } = buildApi({ gitlab: gl });
    const call = callOf(api);
    const r = await call('POST', '/api/gitlab/import', { projectId: 1, iid: 81 });
    assert.strictEqual(r.status, 200, 'import 应 200，实际 ' + r.status + ' ' + r.body);
    const store = await artifacts.loadReview(r.json().key);
    assert.ok(store, 'import 应落盘产物');
    assert.strictEqual(store.base, 'main', 'base 应为 targetBranch（main）');
    assert.strictEqual(store.target, 'feat/x', 'target 应为 sourceBranch（feat/x）');
  });
  await ok('webhook 自动评审：落盘 store.base=targetBranch、store.target=sourceBranch', async () => {
    const gl = {
      configured: () => true, baseUrl: 'http://gl',
      verifyWebhook: (req, body) => ({ ok: true, event: body.ev }),
      idempotencyKey: ev => 'evt-' + ev.iid,
      getMRDiff: async () => ({ mr: { projectId: 12, iid: 82, sourceBranch: 'feat/y', targetBranch: 'main' }, diffText: DIFF_TEXT })
    };
    const { api, artifacts } = buildApi({ gitlab: gl });
    const call = callOf(api);
    const ev = { action: 'open', projectId: 12, iid: 82 };
    const r = await call('POST', '/api/webhook/gitlab', { ev });
    assert.strictEqual(r.status, 200, 'webhook 应 200，实际 ' + r.status + ' ' + r.body);
    const store = await artifacts.loadReview(r.json().key);
    assert.ok(store, 'webhook 应落盘产物');
    assert.strictEqual(store.base, 'main', 'base 应为 targetBranch（main）');
    assert.strictEqual(store.target, 'feat/y', 'target 应为 sourceBranch（feat/y）');
  });

  // ---------- 1. /api/diff 剪枝幽灵条目 ----------
  await ok('/api/diff：已消失改动的 hunks/findings/comments/threads/流程图一并剪掉', async () => {
    const { api, artifacts } = buildApi();
    const call = callOf(api);
    const repo = makeRepo('argus-hdn-ghost-');
    const r0 = await call('POST', '/api/diff', { repo, base: 'main', target: 'feature' });
    assert.strictEqual(r0.status, 200, '首次 /api/diff 应 200，实际 ' + r0.status + ' ' + r0.body);
    const key = r0.json().key;
    // 手工注入「幽灵条目」：hunkId 不在本轮 diff 里（模拟改动已消失）
    const store = await artifacts.loadReview(key);
    store.hunks['deadbe01'] = { file: 'a.js', body: '旧说明' };
    store.findings = Object.assign({}, store.findings, { deadbe01: [{ severity: 'major', title: '幽灵发现', status: 'draft' }] });
    store.comments = Object.assign({}, store.comments, { deadbe01: [{ id: 'c1', type: 'note', author: 'x', body: '幽灵评论', status: 'published' }] });
    store.threads = Object.assign({}, store.threads, { deadbe01: [{ q: 'q', a: 'a', at: new Date().toISOString() }] });
    store.flowcharts = Object.assign({}, store.flowcharts, { deadbe01: { file: 'a.js', at: new Date().toISOString() } });
    artifacts.saveReview(key, store);
    artifacts.saveFlowchartHtml(key, 'deadbe01', '<html>幽灵流程图</html>');
    assert.ok(await artifacts.loadFlowchartHtml(key, 'deadbe01'), '前置：流程图文件已存在');

    const r1 = await call('POST', '/api/diff', { repo, base: 'main', target: 'feature' });
    assert.strictEqual(r1.status, 200);
    assert.strictEqual(r1.json().findings.total, 0, '幽灵发现不应再计入统计，实际 ' + r1.json().findings.total);
    const s2 = await artifacts.loadReview(key);
    assert.strictEqual(s2.hunks['deadbe01'], undefined, '幽灵说明应被剪掉');
    assert.strictEqual(s2.findings['deadbe01'], undefined, '幽灵发现应被剪掉');
    assert.strictEqual(s2.comments['deadbe01'], undefined, '幽灵评论应被剪掉');
    assert.strictEqual(s2.threads['deadbe01'], undefined, '幽灵问答应被剪掉');
    assert.strictEqual(s2.flowcharts['deadbe01'], undefined, '幽灵流程图登记应被剪掉');
    assert.strictEqual(await artifacts.loadFlowchartHtml(key, 'deadbe01'), null, '幽灵流程图 HTML 文件应被删除');
    // 本轮真实 hunk 的 contexts 必须保留（不误剪）
    assert.ok(Object.keys(s2.contexts).length > 0, '本轮 contexts 应保留');
    fs.rmSync(repo, { recursive: true, force: true });
  });

  // ---------- 9. sha 锚定 ----------
  await ok('sha 锚定：/api/diff 把 baseSha/targetSha 写进已有 store.meta', async () => {
    const { api, artifacts } = buildApi();
    const call = callOf(api);
    const repo = makeRepo('argus-hdn-anchor-');
    const git = gitOf(repo);
    const r0 = await call('POST', '/api/diff', { repo, base: 'main', target: 'feature' });
    const key = r0.json().key;
    // 新 store 无 meta（=尚未生成）：不应凭空创建 meta（staleInfo 的 hasMeta 语义不能被污染）
    let s = await artifacts.loadReview(key);
    assert.strictEqual(s.meta, null, '未生成的 store 不应被写入 meta');
    // 模拟「已生成」：写入 meta 后再 /api/diff，应合并进 baseSha/targetSha
    s.meta = { generatedAt: new Date().toISOString(), model: 'test' };
    artifacts.saveReview(key, s);
    await call('POST', '/api/diff', { repo, base: 'main', target: 'feature' });
    s = await artifacts.loadReview(key);
    assert.strictEqual(s.meta.baseSha, git('rev-parse', 'main'), 'baseSha 应等于 main 的 rev-parse');
    assert.strictEqual(s.meta.targetSha, git('rev-parse', 'feature'), 'targetSha 应等于 feature 的 rev-parse');
    assert.ok(s.meta.generatedAt, '已有 meta 字段不被清掉');
    fs.rmSync(repo, { recursive: true, force: true });
  });
  await ok('sha 锚定：分支前进后 /api/code 仍读评审时的那份代码', async () => {
    const { api, artifacts } = buildApi();
    const call = callOf(api);
    const repo = makeRepo('argus-hdn-anchor2-');
    const git = gitOf(repo);
    const r0 = await call('POST', '/api/diff', { repo, base: 'main', target: 'feature' });
    const key = r0.json().key;
    const s = await artifacts.loadReview(key);
    s.meta = { generatedAt: new Date().toISOString() };
    artifacts.saveReview(key, s);
    await call('POST', '/api/diff', { repo, base: 'main', target: 'feature' }); // 写入 targetSha
    // 分支前进：feature 上新提交改了 a.js
    git('checkout', '-q', 'feature');
    fs.writeFileSync(path.join(repo, 'a.js'), 'function add(a, b) {\n  return a + b + 1; // ANCHOR-NEW-8w\n}\n');
    git('add', '-A'); git('commit', '-qm', 'feat2');
    git('checkout', '-q', 'main');
    const r = await call('GET', '/api/code?key=' + key + '&path=a.js&start=1&end=5&ctx=0');
    assert.strictEqual(r.status, 200, '应 200，实际 ' + r.status + ' ' + r.body);
    const body = r.body || '';
    assert.ok(!body.includes('ANCHOR-NEW-8w'), '应读评审时（旧 sha）的代码，不含新提交内容');
    // 兜底：无 meta.targetSha 的 store 仍按分支名读（读到新内容）
    const s2 = await artifacts.loadReview(key);
    delete s2.meta.targetSha;
    artifacts.saveReview(key, s2);
    const r2 = await call('GET', '/api/code?key=' + key + '&path=a.js&start=1&end=5&ctx=0');
    assert.ok((r2.body || '').includes('ANCHOR-NEW-8w'), '无锚点 sha 时按分支兜底应读到新内容');
    fs.rmSync(repo, { recursive: true, force: true });
  });

  // ---------- 10. /api/job partial ----------
  await ok('/api/job：job.partial 透出，没有该字段时省略', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-hdn-job-'));
    const jobs = [
      { id: 'j1', status: 'done', progress: [], partial: { failed: 2, total: 10 } },
      { id: 'j2', status: 'done', progress: [] }
    ];
    const api = createApi({
      artifacts: createArtifactStore(null, dataDir),
      queue: { get: async id => jobs.find(j => j.id === id) || null, enqueue: () => ({}), cancel: () => false },
      llm: createLlm(dataDir),
      agent: {}, config: {}, appTitle: 't',
      kb: {}, rules: {}, gitlab: { configured: () => false }, archive: {},
      auth: { enabled: false, userOf: () => null }, meta: { get: () => null, put: () => {} }, site: { get: () => null }
    });
    const call = callOf(api);
    const r1 = await call('GET', '/api/job?id=j1');
    assert.strictEqual(r1.status, 200);
    assert.deepStrictEqual(r1.json().partial, { failed: 2, total: 10 }, 'partial 应原样透出');
    const r2 = await call('GET', '/api/job?id=j2');
    assert.strictEqual(r2.status, 200);
    assert.ok(!('partial' in r2.json()), '无 partial 的 job 不应带该字段');
    assert.ok(!('partial' in JSON.parse(r2.body)), '响应体不应含 partial 键');
  });

  // ---------- 8. repo 白名单（团队模式 viewer 受限 / developer+ 不受限 / 个人模式放行） ----------
  await ok('repo 白名单：团队模式 viewer 拒绝 codeDir 之外的仓库，developer 不受限', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-hdn-wl-'));
    const codeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-hdn-code-'));
    const outside = makeRepo('argus-hdn-out-');          // codeDir 之外的仓库
    const inside = path.join(codeDir, 'inner-repo');     // codeDir 之内的仓库（复制过去）
    fs.cpSync(outside, inside, { recursive: true });
    const viewer = { id: 'v1', username: 'v1', role: 'viewer' };
    const dev = { id: 'd1', username: 'd1', role: 'developer' };
    const siteCfg = { get: () => ({ dataDir, codeDir }), configured: true, getDataDir: () => dataDir };
    const { api: apiViewer } = buildApi({ auth: { enabled: true, userOf: () => viewer }, site: siteCfg });
    const { api: apiDev } = buildApi({ auth: { enabled: true, userOf: () => dev }, site: siteCfg });
    const callV = callOf(apiViewer);
    const callD = callOf(apiDev);
    const r1 = await callV('POST', '/api/repo', { repo: outside });
    assert.strictEqual(r1.status, 400, 'viewer 访问 codeDir 之外应 400，实际 ' + r1.status);
    assert.strictEqual(r1.json().error, '当前角色（viewer）只能评审代码克隆目录之内的仓库');
    const r2 = await callV('POST', '/api/repo', { repo: inside });
    assert.strictEqual(r2.status, 200, 'viewer 访问 codeDir 之内应放行，实际 ' + r2.status + ' ' + r2.body);
    const r3 = await callV('GET', '/api/blob?repo=' + encodeURIComponent(outside) + '&path=a.js&base=main&target=feature');
    assert.strictEqual(r3.status, 400, '/api/blob 同样受白名单约束');
    const r4 = await callD('POST', '/api/repo', { repo: outside });
    assert.strictEqual(r4.status, 200, 'developer 不受白名单约束，实际 ' + r4.status + ' ' + r4.body);
    fs.rmSync(outside, { recursive: true, force: true });
    fs.rmSync(codeDir, { recursive: true, force: true });
  });
  await ok('repo 白名单：个人模式（auth 关闭）完全放行（行为不变）', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-hdn-wl2-'));
    const codeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-hdn-code2-'));
    const outside = makeRepo('argus-hdn-out2-');
    const { api } = buildApi({
      auth: { enabled: false, userOf: () => null },
      site: { get: () => ({ dataDir, codeDir }), configured: true, getDataDir: () => dataDir }
    });
    const call = callOf(api);
    const r1 = await call('POST', '/api/repo', { repo: outside });
    assert.strictEqual(r1.status, 200, '个人模式不限制，实际 ' + r1.status + ' ' + r1.body);
    const r2 = await call('POST', '/api/diff', { repo: outside, base: 'main', target: 'feature' });
    assert.strictEqual(r2.status, 200, '个人模式 /api/diff 不受影响');
    fs.rmSync(outside, { recursive: true, force: true });
    fs.rmSync(codeDir, { recursive: true, force: true });
  });
  await ok('repo 白名单：security.allowOutsideCodeDir: true 显式放宽（viewer 也放行）', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-hdn-wl3-'));
    const codeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-hdn-code3-'));
    const outside = makeRepo('argus-hdn-out3-');
    const { api } = buildApi({
      auth: { enabled: true, userOf: () => ({ id: 'v1', username: 'v1', role: 'viewer' }) },
      config: { security: { allowOutsideCodeDir: 'true' } }, // 模拟 config.yaml 的字符串标量
      site: { get: () => ({ dataDir, codeDir }), configured: true, getDataDir: () => dataDir }
    });
    const call = callOf(api);
    const r = await call('POST', '/api/repo', { repo: outside });
    assert.strictEqual(r.status, 200, '显式放宽后 viewer 也应放行，实际 ' + r.status + ' ' + r.body);
    fs.rmSync(outside, { recursive: true, force: true });
    fs.rmSync(codeDir, { recursive: true, force: true });
  });

  await ok('repo 白名单：codeDir 内的符号链接指向外部仓库 → viewer 仍被拒绝（防软链逃逸）', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-hdn-wl4-'));
    const codeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-hdn-code4-'));
    const outside = makeRepo('argus-hdn-out4-');
    // 软链在 codeDir 之内，但指向 codeDir 之外的仓库
    fs.symlinkSync(outside, path.join(codeDir, 'escape-link'));
    const { api } = buildApi({
      auth: { enabled: true, userOf: () => ({ id: 'v1', username: 'v1', role: 'viewer' }) },
      site: { get: () => ({ dataDir, codeDir }), configured: true, getDataDir: () => dataDir }
    });
    const call = callOf(api);
    const r = await call('POST', '/api/repo', { repo: path.join(codeDir, 'escape-link') });
    assert.strictEqual(r.status, 400, '软链逃逸应被拒绝，实际 ' + r.status);
    assert.strictEqual(r.json().error, '当前角色（viewer）只能评审代码克隆目录之内的仓库');
    fs.rmSync(outside, { recursive: true, force: true });
    fs.rmSync(codeDir, { recursive: true, force: true });
  });
  await ok('repo 白名单：仓库路径与 codeDir 前缀口径不一致（符号链接场景）不误拒', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-hdn-wl5-'));
    const codeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-hdn-code5-'));
    const srcRepo = makeRepo('argus-hdn-in5-');
    const inside = path.join(codeDir, 'inner');       // 物理放在 codeDir 之内
    fs.cpSync(srcRepo, inside, { recursive: true });
    const { api } = buildApi({
      auth: { enabled: true, userOf: () => null },
      site: { get: () => ({ dataDir, codeDir }), configured: true, getDataDir: () => dataDir }
    });
    const call = callOf(api);
    // 通过指向 codeDir 的符号链接访问同一仓库（词法前缀不同、真实路径相同）
    const alias = path.join(os.tmpdir(), 'argus-hdn-alias-' + Date.now());
    fs.symlinkSync(codeDir, alias);
    try {
      const r = await call('POST', '/api/repo', { repo: path.join(alias, 'inner') });
      assert.strictEqual(r.status, 200, '真实路径在 codeDir 内的仓库不应被误拒，实际 ' + r.status + ' ' + r.body);
    } finally {
      fs.rmSync(alias, { force: true });
    }
    fs.rmSync(srcRepo, { recursive: true, force: true });
    fs.rmSync(codeDir, { recursive: true, force: true });
  });

  // ---------- 6. 登录限流 ----------
  await ok('登录限流：同 IP+用户名连错 5 次后第 6 次即锁（正确口令也拒）', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-hdn-auth-'));
    const auth = new Auth(dataDir, { auth: {} }, { list: () => [], put: () => {}, delete: () => {}, get: () => null });
    const reg = auth.register({ username: 'alice', password: 'right-pass-9' });
    assert.strictEqual(reg.ok, true, '首个账号注册应成功');
    for (let i = 0; i < 5; i++) {
      const r = auth.login('alice', 'wrong-pass-' + i, '1.2.3.4');
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.error, '用户名或密码错误', '前 5 次失败应为普通文案');
    }
    const locked = auth.login('alice', 'right-pass-9', '1.2.3.4');
    assert.strictEqual(locked.ok, false, '第 6 次应被锁');
    assert.strictEqual(locked.error, LOGIN_LOCK_MSG, '锁文案应为「尝试次数过多，请 10 分钟后再试」');
    // 不同 IP 不受影响（限流键 = IP+用户名）
    const other = auth.login('alice', 'right-pass-9', '5.6.7.8');
    assert.strictEqual(other.ok, true, '不同 IP 应可正常登录');
    // 内存级：新实例（模拟重启）计数清零
    const auth2 = new Auth(dataDir, { auth: {} }, { list: () => [], put: () => {}, delete: () => {}, get: () => null });
    const after = auth2.login('alice', 'right-pass-9', '1.2.3.4');
    assert.strictEqual(after.ok, true, '重启后锁应失效（内存级限流）');
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // ---------- 7. allowSignup 新默认 ----------
  await ok('allowSignup：未配置时站点已有账号 → 默认关闭（第二个注册被拒）', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-hdn-su1-'));
    const meta = { list: () => [], put: () => {}, delete: () => {}, get: () => null };
    const auth = new Auth(dataDir, {}, meta);
    assert.strictEqual(auth.register({ username: 'owner1', password: 'pass-123456' }).ok, true, '空表首个注册永远允许');
    assert.strictEqual(auth.allowSignup, false, '已有账号后默认关闭');
    const r = auth.register({ username: 'intruder', password: 'pass-123456' });
    assert.strictEqual(r.ok, false, '默认关闭下第二个注册应被拒');
    assert.ok(/注册已关闭/.test(r.error), '文案应为注册已关闭：' + r.error);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  await ok('allowSignup：显式 true 强制开放；显式 false 且空表时首个注册仍允许', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-hdn-su2-'));
    const meta = { list: () => [], put: () => {}, delete: () => {}, get: () => null };
    const authOpen = new Auth(dataDir, { auth: { allowSignup: 'true' } }, meta);
    assert.strictEqual(authOpen.register({ username: 'a1', password: 'pass-123456' }).ok, true);
    assert.strictEqual(authOpen.allowSignup, true);
    assert.strictEqual(authOpen.register({ username: 'a2', password: 'pass-123456' }).ok, true, '显式 true 下第二个注册放行');
    const dataDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-hdn-su3-'));
    const authClosed = new Auth(dataDir2, { auth: { allowSignup: 'false' } }, meta);
    assert.strictEqual(authClosed.register({ username: 'b1', password: 'pass-123456' }).ok, true, '显式 false + 空表：首个所有者仍可注册');
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(dataDir2, { recursive: true, force: true });
  });

  // ---------- 11. inqueue 启动清理 ----------
  await ok('inqueue：启动恢复时剔除超 7 天的终态记录（只清记录，pending 不误删）', async () => {
    const day = 86400 * 1000;
    const iso = (d) => new Date(Date.now() - d * day).toISOString();
    const deleted = [];
    const meta = {
      list: async () => [
        { id: 'old-done', status: 'done', updatedAt: iso(8), type: 'noop' },
        { id: 'old-failed', status: 'failed', updatedAt: iso(9), type: 'noop' },
        { id: 'old-canceled', status: 'canceled', updatedAt: iso(10), type: 'noop' },
        { id: 'new-done', status: 'done', updatedAt: iso(1), type: 'noop' },
        { id: 'old-pending', status: 'pending', updatedAt: iso(8), type: 'noop' },
        { id: 'no-time', status: 'done', type: 'noop' }
      ],
      put() {}, delete: (c, id) => { deleted.push(id); }, get: async () => null
    };
    const q = new InProcessQueue(meta, { concurrency: 1 });
    q.on('noop', async () => {});
    const resumed = await q.resume();
    assert.deepStrictEqual(deleted.sort(), ['old-canceled', 'old-done', 'old-failed'], '只删超 7 天的终态记录');
    assert.strictEqual(resumed, 1, 'pending 任务（含超期的）仍应恢复续跑');
    assert.ok(!deleted.includes('old-pending'), '未完成任务绝不能被当垃圾清掉');
    assert.ok(!deleted.includes('new-done'), '7 天内的终态记录保留');
    assert.ok(!deleted.includes('no-time'), '时间缺失的记录保守不动');
  });

  // ---------- 12. worktree 子模块提示 ----------
  await ok('子模块提示：临时检出含未初始化子模块 → warning 提示且不阻断', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-hdn-sub-'));
    const git = gitOf(repo);
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@t'); git('config', 'user.name', 't'); git('config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(repo, 'top.js'), 'const x = 1;\n');
    git('add', '-A'); git('commit', '-qm', 'init');
    git('checkout', '-q', '-b', 'feature');
    // 子模块：内嵌一个 git 仓库 + .gitmodules（父仓库 add 后成为 gitlink，且从未初始化）
    fs.mkdirSync(path.join(repo, 'libs', 'sub'), { recursive: true });
    const sub = path.join(repo, 'libs', 'sub');
    execFileSync('git', ['-C', sub, 'init', '-q', '-b', 'main'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const gitSub = gitOf(sub);
    gitSub('config', 'user.email', 't@t'); gitSub('config', 'user.name', 't'); gitSub('config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(sub, 'lib.js'), 'module.exports = 1;\n');
    gitSub('add', '-A'); gitSub('commit', '-qm', 'sub init');
    fs.writeFileSync(path.join(repo, '.gitmodules'), '[submodule "libs/sub"]\n\tpath = libs/sub\n\turl = https://example.com/sub.git\n');
    git('add', '.gitmodules', 'libs/sub');
    git('commit', '-qm', 'add submodule');
    git('checkout', '-q', 'main');
    // HEAD=main、ref=feature → 漂移 → 走临时检出（worktree 模式）
    const ws = await worktree.prepareAgentWorkspace({ repo, ref: 'feature', key: 'hdn-submod-1' });
    try {
      assert.strictEqual(ws.mode, 'worktree', '漂移场景应走临时检出，实际 ' + ws.mode + ' ' + (ws.warning || ''));
      assert.ok(ws.warning.includes('该仓库含未初始化的子模块'), 'warning 应含子模块提示，实际：' + ws.warning);
      assert.ok(fs.existsSync(ws.dir), '提示不阻断：工作目录照常可用');
    } finally {
      await worktree.releaseAgentWorkspace(ws);
    }
    fs.rmSync(repo, { recursive: true, force: true });
  });
  await ok('子模块提示：没有 .gitmodules / 无未初始化条目时不提示', async () => {
    const repo = makeRepo('argus-hdn-sub2-');
    const ws = await worktree.prepareAgentWorkspace({ repo, ref: 'feature', key: 'hdn-submod-2' });
    try {
      assert.strictEqual(ws.mode, 'worktree');
      assert.strictEqual(ws.warning, '', '无子模块仓库不应有提示，实际：' + ws.warning);
    } finally {
      await worktree.releaseAgentWorkspace(ws);
    }
    fs.rmSync(repo, { recursive: true, force: true });
  });

  // ---------- 收尾 ----------
  _diffCache.clear();
  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
