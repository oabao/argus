'use strict';
// P0 01–04：纯内存依赖；仅日志脱敏用例在临时目录写合成数据。禁止接触现场凭据。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createApi, safeJson } = require('../src/http/api');
const { routePerm, atLeast } = require('../src/core/auth');
const { createMrStoreLocator } = require('../src/core/mrstores');
const { createGitlabInstanceStore } = require('../src/storage/gitlabInstanceStore');
const { createRunLog } = require('../src/core/runlog');
const { apiLogEntry, sensitivePath } = require('../src/core/logprivacy');
const A = 'gli_aaaaaaaa', B = 'gli_bbbbbbbb', C = 'gli_cccccccc', KEY = '0123456789abcdef';
const copy = x => JSON.parse(JSON.stringify(x));
function memMeta() {
  const rows = new Map();
  return {
    get: (c, id) => copy(rows.get(c + id) || null),
    put(c, v) { rows.set(c + v.id, copy(v)); return v; },
    delete: (c, id) => rows.delete(c + id),
    list: c => [...rows].filter(([k]) => k.startsWith(c)).map(([, v]) => copy(v))
  };
}
function fixture(count = 2, owned = false) {
  const rows = [A, B, C].slice(0, count).map((id, n) => ({ id, name: ['A', 'B', 'C'][n], enabled: true,
    baseUrl: 'http://gitlab.test:' + (8929 + n), rev: 1 }));
  const data = { repo: owned ? `gitlab-mr:${A}:2!1` : 'gitlab-mr:2!1', base: 'main', target: 'topic',
    mr: { projectId: '2', iid: 1, instanceId: owned ? A : '', title: 'same', sourceBranch: 'topic', targetBranch: 'main',
      webUrl: 'http://gitlab.test:8929/team/repo/-/merge_requests/1' },
    hunks: {}, findings: {}, threads: {}, contexts: {}, meta: null };
  const saves = [], external = [], reads = [], logs = [], lookups = [];
  const stores = new Map([[KEY, data]]);
  const artifacts = {
    loadReview: async key => { lookups.push(['artifact', key]); return stores.get(key) || null; },
    saveReview: async (key, value) => {
      saves.push({ key, value: copy(value) });
      stores.set(key, Object.assign(stores.get(key) || {}, copy(value)));
    },
    listReviews: async () => [...stores].map(([key, store]) => ({ key, store })),
    storeKey: (repo, base, target) => require('node:crypto').createHash('sha256')
      .update([repo, base, target].join('|')).digest('hex').slice(0, 16)
  };
  const instances = { list: async () => { lookups.push(['instances']); return rows; },
    get: async id => { lookups.push(['instance', id]); return rows.find(r => r.id === id) || null; }, readIdentity: async id => rows.find(r => r.id === id) || null,
    enabledIdsSync: () => rows.filter(r => r.enabled).map(r => r.id), legacyFallbackAllowed: () => count === 1 };
  const clients = Object.fromEntries(rows.map(r => [r.id, {
    getMR: async () => { reads.push(r.id); return { iid: 1, title: 'same', source_branch: 'topic', target_branch: 'main',
      web_url: r.baseUrl + '/team/repo/-/merge_requests/1', description: '' }; },
    getMRDiff: async () => {
      reads.push(r.id);
      const mr = { ...data.mr, webUrl: r.baseUrl + '/team/repo/-/merge_requests/1' };
      delete mr.instanceId;
      const diffText = 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-old\n+' + r.id + '\n';
      return { mr, diffText };
    },
    postMRNote: async () => { external.push([r.id, 'comment']); return { id: 123 }; },
    editMRNote: async () => { external.push([r.id, 'comment']); return { id: 123 }; },
    updateMRDescription: async () => { external.push([r.id, 'description']); return {}; }
  }]));
  const gitlab = { forInstance: id => clients[id] || null,
    resolveForRequest: async id => rows.some(r => r.id === id) ? { ok: true, instance: rows.find(r => r.id === id), client: clients[id] } : { ok: false, status: 404, body: {} } };
  const api = createApi({ artifacts, instances, gitlab, config: {}, trigger: {}, queue: { listByKey: async () => [] },
    auth: { enabled: true, userOf: () => null }, llm: { loadSettings: () => ({}) }, meta: memMeta(),
    runlog: { write: v => logs.push(v) } });
  async function call(url, body = {}, role = 'developer', gate = true) {
    const req = { method: 'POST', url, headers: {}, _guest: role === 'guest' };
    const res = { writeHead(code) { this.statusCode = code; }, end(text) { this.body = JSON.parse(text); } };
    if (gate && role !== 'guest' && !atLeast(role, routePerm('POST', url))) return { statusCode: 403 };
    if (gate && role === 'guest' && url !== '/api/gitlab/open') return { statusCode: url === '/api/gitlab/instances/adopt' ? 403 : 401 };
    await api.handleApi(req, res, url, body, role === 'guest' ? null : { role, username: role });
    return res;
  }
  return { api, call, rows, data, saves, external, reads, logs, lookups, artifacts, clients };
}

test('P0-04: viewer/匿名读取有归属和旧产物均无远端请求、无 store 写入、无对象变更', async () => {
  for (const count of [0, 1, 2]) for (const owned of [false, true]) for (const role of ['viewer', 'guest']) {
    const f = fixture(count, owned);
    f.data.contexts = { abc: { file: 'same.js', header: '@@ -1 +1 @@', diffText: '-old\n+new' } };
    const before = copy(f.data);
    const r = await f.call('/api/gitlab/open', { key: KEY }, role);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.readOnly, true);
    assert.equal(r.body.files[0].hunks[0].id, 'abc');
    assert.deepEqual(f.saves, []); assert.deepEqual(f.external, []); assert.deepEqual(f.reads, []);
    assert.deepEqual(f.data, before);
  }
});
test('P0-04: owner/developer 保留已归属 MR 的刷新；不自动认领旧产物', async () => {
  for (const role of ['owner', 'developer']) {
    const f = fixture(2, true);
    assert.equal((await f.call('/api/gitlab/open', { key: KEY }, role)).statusCode, 200);
    assert.deepEqual(f.reads, [A]); assert.equal(f.saves.length, 1); assert.deepEqual(f.external, []);
    const legacy = fixture(1);
    await legacy.call('/api/gitlab/open', { key: KEY }, role);
    assert.deepEqual(legacy.saves, []); assert.equal(legacy.data.mr.instanceId, '');
  }
});
test('P0-04: review-done HTTP 仅 admin/owner；内部回调可用，旧产物不回写', async () => {
  assert.equal(routePerm('POST', '/api/webhook/gitlab/review-done'), 'admin');
  for (const role of ['guest', 'viewer', 'developer', 'reviewer']) {
    const f = fixture(2, true);
    assert.equal((await f.call('/api/webhook/gitlab/review-done', { key: KEY }, role, false)).statusCode, 403);
    assert.deepEqual(f.external, []); assert.deepEqual(f.saves, []);
  }
  for (const role of ['owner', 'admin', 'internal']) {
    const f = fixture(2, true);
    if (role === 'internal') assert.equal((await f.api.webhookReviewDone({ key: KEY })).ok, true);
    else assert.equal((await f.call('/api/webhook/gitlab/review-done', { key: KEY }, role)).statusCode, 200);
    assert.deepEqual(f.external, [[A, 'comment'], [A, 'description']]);
  }
  const old = fixture(1);
  await old.api.webhookReviewDone({ key: KEY });
  assert.deepEqual(old.external, []); assert.deepEqual(old.saves, []);
});
test('P0-02: 0/1/2 实例不靠同号推断；认领必须先预览，跨端口/缺 URL 不写', async () => {
  for (const count of [0, 1, 2]) {
    const f = fixture(count);
    await f.call('/api/gitlab/push', { key: KEY }, 'owner');
    assert.deepEqual(f.saves, []); assert.deepEqual(f.external, []);
    const locator = createMrStoreLocator({ artifacts: f.artifacts, legacyFallbackAllowed: () => true });
    assert.equal(await locator.findMrEntry(`gitlab-mr:${A}:2!1`, 'main', 'topic'), null);
    assert.equal((await locator.findMrEntry('gitlab-mr:2!1', 'main', 'topic')).key, KEY);
    assert.deepEqual(f.saves, []);
  }
  const f = fixture();
  let p = await f.call('/api/gitlab/instances/adopt', { key: KEY, instanceId: B, preview: true });
  assert.equal(p.body.preview.canAdopt, false);
  assert.notEqual(p.body.preview.originalUrl, p.body.preview.candidateUrl);
  assert.equal((await f.call('/api/gitlab/instances/adopt', { key: KEY, instanceId: B, force: true })).statusCode, 409);
  assert.equal((await f.call('/api/gitlab/instances/adopt', { key: KEY, instanceId: A })).statusCode, 409);
  p = await f.call('/api/gitlab/instances/adopt', { key: KEY, instanceId: A, preview: true });
  assert.equal(p.body.preview.canAdopt, true); assert.deepEqual(f.saves, []);
  const confirmation = p.body.preview.confirmation;
  f.rows[0].rev++;
  assert.equal((await f.call('/api/gitlab/instances/adopt', { key: KEY, instanceId: A, confirmation })).statusCode, 409);
  f.data.mr.webUrl = '';
  p = await f.call('/api/gitlab/instances/adopt', { key: KEY, instanceId: A, preview: true });
  assert.equal(p.body.preview.canAdopt, false);
  assert.deepEqual(f.saves, []); assert.deepEqual(f.external, []);
});
test('P0-02: 两个实例可对应同一 URL，预览及既有确认均保留未归属', async () => {
  const f = fixture();
  const url = '/api/gitlab/instances/adopt';
  const input = { key: KEY, instanceId: A };
  const first = (await f.call(url, { ...input, preview: true })).body.preview;
  assert.equal(first.canAdopt, true);
  const otherActor = await f.call(url, { ...input, confirmation: first.confirmation }, 'admin');
  assert.equal(otherActor.statusCode, 409); assert.equal(otherActor.body.preview, undefined);
  f.rows[1].baseUrl = f.rows[0].baseUrl;
  for (const id of [A, B]) {
    const preview = (await f.call(url, { ...input, instanceId: id, preview: true })).body.preview;
    assert.equal(preview.originalUrl, preview.candidateUrl);
    assert.equal(preview.canAdopt, false); assert.equal(preview.confirmation, '');
  }
  assert.equal((await f.call(url, { ...input, confirmation: first.confirmation })).statusCode, 409);
  assert.deepEqual(f.saves, []); assert.equal(f.data.mr.instanceId, '');
});

test('P0-01/02: 确认后 store 与评论/描述目标相同；错实例请求与只读认领不写', async () => {
  const f = fixture();
  for (const role of ['guest', 'viewer']) {
    for (const body of [{ key: KEY, instanceId: A, preview: true }, { key: KEY, instanceId: A },
      { key: KEY, instanceId: B, force: true, confirmation: 'stale' }, { key: 'invalid', instanceId: 'missing' }]) {
      assert.equal((await f.call('/api/gitlab/instances/adopt', body, role, false)).statusCode, 403);
    }
  }
  assert.deepEqual(f.lookups, []);
  assert.deepEqual(f.reads, []); assert.deepEqual(f.external, []); assert.deepEqual(f.saves, []);
  const p = await f.call('/api/gitlab/instances/adopt', { key: KEY, instanceId: A, preview: true });
  assert.equal((await f.call('/api/gitlab/instances/adopt', { key: KEY, instanceId: A, confirmation: p.body.preview.confirmation })).statusCode, 200);
  assert.equal(f.saves[0].value.mr.instanceId, A);
  assert.equal((await f.call('/api/gitlab/push', { key: KEY, instanceId: B }, 'owner')).statusCode, 409);
  assert.deepEqual(f.external, []);
  assert.equal((await f.call('/api/gitlab/push', { key: KEY, instanceId: A }, 'owner')).statusCode, 200);
  assert.deepEqual(f.external, [[A, 'comment'], [A, 'description']]);
  f.rows[0].enabled = false;
  assert.equal((await f.call('/api/gitlab/import', { projectId: 2, iid: 1, instanceId: A })).statusCode, 409);
  assert.equal((await f.call('/api/gitlab/push', { key: KEY, instanceId: A }, 'owner')).statusCode, 409);
  assert.equal(f.external.length, 2);
  f.rows.shift(); // 即使客户端缓存里仍有 A，也不能向它回写
  const deleted = await f.call('/api/gitlab/push', { key: KEY, instanceId: A }, 'owner');
  assert.equal(deleted.statusCode, 502); assert.equal(deleted.body.code, 'INSTANCE_DELETED');
  assert.equal((await f.call('/api/gitlab/open', { key: KEY }, 'viewer')).body.instanceMissing, true);
  assert.equal(f.external.length, 2);
});
test('P0-02: 换地址需明确同一服务确认及重填凭据；迁址轮换 secret，新服务分配新 ID', async () => {
  const store = createGitlabInstanceStore({ meta: memMeta(), secretKey: Buffer.alloc(32, 42), config: {} });
  const owner = { role: 'owner', username: 'owner' };
  const first = await store.save({ name: 'A', baseUrl: 'http://gitlab.test:8929', token: 'SYNTHETIC_PAT_A' }, owner);
  const id = first.instance.id, before = await store.get(id);
  const change = { id, baseUrl: 'http://gitlab.test:8930', token: 'SYNTHETIC_PAT_B' };
  await assert.rejects(store.save(change, owner), { code: 'INSTANCE_ADDRESS_CONFIRM_REQUIRED' });
  await assert.rejects(store.save({ ...change, addressChange: { kind: 'new-service', previousBaseUrl: before.baseUrl } }, owner), { code: 'INSTANCE_ADDRESS_CONFIRM_REQUIRED' });
  assert.deepEqual(await store.get(id), before);
  await store.save({ ...change, addressChange: { kind: 'same-service', previousBaseUrl: before.baseUrl } }, owner);
  const moved = await store.get(id);
  assert.equal(moved.id, id); assert.equal(moved.baseUrl, change.baseUrl);
  assert.notEqual(moved.webhookSecret, before.webhookSecret);
  await store.revealSecret(id, owner);
  const audit = JSON.stringify(await store.audit(id));
  assert.equal(audit.includes(moved.webhookSecret), false);
  assert.equal(audit.includes('SYNTHETIC_PAT'), false);
  const other = await store.save({ name: 'B', baseUrl: 'http://gitlab.test:8931', token: 'SYNTHETIC_PAT_C' }, owner);
  assert.notEqual(other.instance.id, id);
  assert.notEqual((await store.get(other.instance.id)).webhookSecret, moved.webhookSecret);
});
test('P0-03: 敏感接口入口只留元数据，通用日志/错误/审计按字段脱敏', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-p0-logs-'));
  try {
    const log = createRunLog({ dataDir: dir, llm: { loadSettings: () => ({ logEnabled: true }) } });
    const values = ['SYNTHETIC_PAT_01', 'SYNTHETIC_PASSWORD_02', 'SYNTHETIC_SECRET_03', 'SYNTHETIC_AUTH_04'];
    const credentials = { token: values[0], api_key: values[0], password: values[1], gitAuth: { secret: values[1] }, webhookSecret: values[2], Authorization: values[3] };
    for (const url of ['/api/gitlab/instances/save', '/api/gitlab/instances/reveal-secret', '/api/auth/login', '/api/users/password', '/api/llm/test', '/api/agent/status']) {
      assert.equal(sensitivePath(url), true);
      const req = new EventEmitter(); req.url = url; req.method = 'POST';
      const api = fixture().api;
      const pending = api.readBody(req); req.emit('data', JSON.stringify({ id: A, ...credentials })); req.emit('end'); await pending;
      assert.equal(req._runlogBody, undefined); assert.equal(req._runlogInstance, A);
      const res = { _runlogSensitive: true, writeHead(code) { this.statusCode = code; }, end() {} };
      safeJson(res, 200, credentials);
      assert.equal(res._runlogRes.body, undefined);
      const entry = apiLogEntry(req, res, url, 12);
      assert.equal(entry.ms, 12); assert.equal(entry.instanceId, A); assert.equal(entry.result, 'ok');
      assert.equal(entry.actor, undefined); assert.equal(entry.req, undefined); assert.equal(entry.res, undefined); log.write(entry);
    }
    for (const kind of ['api', 'audit', 'error']) {
      log.write({ kind, nested: [{ x: credentials }], res: JSON.stringify(credentials),
        authorizationError: 'Basic ' + values[3], headers: 'Authorization: Basic ' + values[3],
        err: 'password=' + values[1] + ' webhookSecret="' + values[2] + '"' });
    }
    const normal = log.write({ kind: 'api', req: { projectId: 2, iid: 1 }, status: 502, ms: 25, action: 'import', instanceId: A });
    assert.equal(normal.req.projectId, 2); assert.equal(normal.status, 502); assert.equal(normal.ms, 25);
    const output = JSON.stringify(log.tail()) + fs.readdirSync(path.join(dir, 'logs')).map(f => fs.readFileSync(path.join(dir, 'logs', f), 'utf8')).join('');
    for (const value of values) assert.equal(output.includes(value), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('P0-04: 实例只读信息不触发播种/解密/审计；过期访客会话不清理落盘', async () => {
  const meta = memMeta();
  let writes = 0, decryptions = 0;
  const put = meta.put;
  meta.put = (...args) => { writes++; return put(...args); };
  const store = createGitlabInstanceStore({ meta, config: {}, crypto: { available: true,
    encrypt() { throw new Error('阅读不应加密'); }, decrypt() { decryptions++; throw new Error('阅读不应解密'); } } });
  assert.equal(await store.readIdentity(A), null);
  assert.equal(writes, 0);
  // 使用模块公开的集合常量，避免测试依赖底层命名。
  put(store.COLLECTION, { id: A, name: 'A', baseUrl: 'http://gitlab.test:8929', enabled: true });
  assert.equal((await store.readIdentity(A)).name, 'A'); assert.equal(writes, 0); assert.equal(decryptions, 0);
  const { Auth } = require('../src/core/auth');
  let drops = 0;
  const auth = Object.create(Auth.prototype);
  Object.defineProperty(auth, 'enabled', { value: true });
  auth.sessions = new Map([['expired', { expiresAt: '2000-01-01T00:00:00.000Z' }]]);
  auth.tokenOf = () => 'expired'; auth._dropSession = () => { drops++; };
  assert.equal(auth.userOf({}, { readOnly: true }), null); assert.equal(drops, 0);
  auth.userOf({}); assert.equal(drops, 1);
  for (const route of ['save', 'delete', 'test', 'test-git', 'reveal-secret', 'regenerate-secret']) {
    assert.equal(routePerm('POST', '/api/gitlab/instances/' + route), 'owner');
  }
});

test('P0-01: 异步实例存储按最新读取的 ID 供同步客户端路由，删除后不复用旧 client', async () => {
  const data = memMeta();
  const meta = { list: async c => data.list(c), get: async (c, id) => data.get(c, id),
    put: async (c, v) => data.put(c, v), delete: async (c, id) => data.delete(c, id) };
  const store = createGitlabInstanceStore({ meta, config: {} });
  for (const [id, port] of [[A, 8929], [B, 8930]]) {
    data.put(store.COLLECTION, { id, name: id, baseUrl: 'http://gitlab.test:' + port, enabled: true });
  }
  await store.list();
  assert.equal(store.getSync(A).id, A); assert.equal(store.getSync(B).id, B);
  data.delete(store.COLLECTION, A);
  assert.equal(await store.get(A), null); assert.equal(store.getSync(A), null);
  assert.equal(store.getSync(B).baseUrl, 'http://gitlab.test:8930');
});

test('P0-02: 重新评审不得按唯一实例解析未归属 MR，也不覆盖未认领的旧 key', async () => {
  const { createTriggerService } = require('../src/trigger/trigger');
  const f = fixture(1);
  let resolutions = 0;
  const trigger = createTriggerService({ artifacts: f.artifacts, instances: {}, config: {},
    queue: {}, llm: { loadSettings: () => ({}) }, agent: {},
    gitlab: { resolveForRequest: async () => { resolutions++; throw new Error('不能猜实例'); } } });
  const result = await trigger.resolveMrRepo({ projectId: 2, iid: 1 });
  assert.equal(result.ok, false); assert.equal(resolutions, 0);
  const key = await trigger.mrExpectKey({ instanceId: A, projectId: 2, iid: 1 }, 'main', 'topic', KEY);
  assert.notEqual(key, KEY); assert.deepEqual(f.saves, []);
});

test('P0-01: 每套同号 MR 导入固定实例；评论和描述均写到该实例', async () => {
  const f = fixture(3);
  const keys = new Map();
  for (const id of [A, B, C]) {
    const row = f.rows.find(r => r.id === id);
    const r = await f.call('/api/gitlab/import', { instanceId: id, instanceBaseUrl: row.baseUrl, projectId: 2, iid: 1 });
    assert.equal(r.statusCode, 200); assert.equal(f.saves.at(-1).value.mr.instanceId, id);
    keys.set(id, r.body.key);
  }
  assert.equal(new Set(keys.values()).size, 3); assert.deepEqual(f.reads, [A, B, C]);
  for (const [id, key] of keys) {
    const reads = f.reads.length;
    assert.equal((await f.call('/api/gitlab/open', { key, instanceId: id === A ? B : A })).statusCode, 409);
    assert.equal(f.reads.length, reads);
    const opened = await f.call('/api/gitlab/open', { key, instanceId: id });
    assert.equal(opened.statusCode, 200); assert.deepEqual(f.reads.slice(reads), [id]);
    assert.equal(opened.body.mr.instanceId, id);
    const files = await f.call('/api/files', { key, repo: opened.body.repo, paths: ['a.js'] }, 'viewer');
    assert.equal(files.statusCode, 200); assert.ok(files.body.files['a.js'].hunks[0].lines.includes('+' + id));
    const wrong = await f.call('/api/files', { key, repo: `gitlab-mr:${id === A ? B : A}:2!1`, paths: ['a.js'] });
    assert.equal(wrong.statusCode, 404); assert.deepEqual(f.reads.slice(reads), [id]);
    const writes = f.external.length;
    assert.equal((await f.call('/api/gitlab/push', { key, instanceId: id }, 'owner')).statusCode, 200);
    assert.deepEqual(f.external.slice(writes), [[id, 'comment'], [id, 'description']]);
    const before = f.saves.length;
    const stale = await f.call('/api/gitlab/import', { instanceId: id, instanceBaseUrl: 'http://old.test:8929', projectId: 2, iid: 1 });
    assert.equal(stale.statusCode, 409); assert.equal(f.saves.length, before);
  }
  assert.equal(f.data.mr.instanceId, '');
});

test('P0-03/04: 实际 HTTP 日志入口跳过只读访问；敏感失败仅记录状态/动作/实例/耗时', async () => {
  const vm = require('node:vm');
  const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const code = server.slice(server.indexOf('async function handle(req, res) {'), server.indexOf('\nconst server = http.createServer('));
  for (const role of ['guest', 'viewer', 'owner']) {
    const entries = [];
    const ctx = vm.createContext({ URL, console, sensitivePath, apiLogEntry,
      authGate: () => role === 'guest' ? { ok: true, guest: true } : { ok: true, user: { role, username: role } },
      runlog: { write: entry => entries.push(entry), redact: text => text },
      api: { json: safeJson, readBody: async () => ({}), handleApi: async (req, res) => safeJson(res, 200, { ok: true }) } });
    vm.runInContext(code, ctx);
    const res = new EventEmitter(); res.writeHead = code => { res.statusCode = code; }; res.end = () => res.emit('finish');
    await ctx.handle({ method: 'POST', url: '/api/gitlab/open' }, res);
    assert.equal(entries.length, role === 'owner' ? 1 : 0);
  }
  for (const headersSent of [false, true]) {
    const entries = [], errors = [];
    const ctx = vm.createContext({ URL, sensitivePath, apiLogEntry, console: { error: msg => errors.push(msg) },
      authGate: () => ({ ok: true, user: { role: 'owner', username: 'owner' } }),
      runlog: { write: entry => entries.push(entry), redact: text => text },
      api: { json: safeJson, readBody: fixture().api.readBody, handleApi: async () => { throw new Error('SYNTHETIC_FAILURE'); } } });
    vm.runInContext(code, ctx);
    const req = new EventEmitter(), res = new EventEmitter();
    req.method = 'POST'; req.url = '/api/gitlab/instances/save?token=SYNTHETIC_QUERY';
    res.headersSent = headersSent; res.statusCode = 200;
    res.writeHead = status => { res.statusCode = status; }; res.end = () => res.emit('finish');
    const pending = ctx.handle(req, res);
    req.emit('data', JSON.stringify({ id: A, token: 'SYNTHETIC_BODY' })); req.emit('end');
    await pending;
    if (headersSent) res.emit('finish');
    assert.equal(errors.length, 1); assert.equal(entries.length, 1);
    assert.equal(entries[0].instanceId, A); assert.equal(entries[0].action, 'save');
    assert.equal(req._runlogBody, undefined);
    assert.doesNotMatch(JSON.stringify({ entries, errors }), /SYNTHETIC/);
  }
  const entry = apiLogEntry({ method: 'POST', _runlogInstance: A, _runlogBody: { token: 'SYNTHETIC_PAT' } },
    { statusCode: 500, _runlogRes: { body: { error: 'SYNTHETIC_PAT' } } }, '/api/gitlab/instances/save', 37);
  assert.equal(entry.result, 'failed'); assert.equal(entry.status, 500); assert.equal(entry.ms, 37); assert.equal(entry.instanceId, A);
  assert.equal(JSON.stringify(entry).includes('SYNTHETIC_PAT'), false);
});
