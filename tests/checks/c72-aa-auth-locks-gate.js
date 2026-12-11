// 可选真实后端检查。只有两个 URL 都显式设置才会连接，两个副本各有自己的目录、PG 池和 RESP 连接。
'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { fork } = require('node:child_process');
const { createRequire } = require('node:module');
const { APP, createRunner, makeRepo, sleep } = require('../lib/harness');
const { Auth, hashPassword, atLeast, routePerm, ROLE_LABEL } = require('../../app/src/core/auth');
const { validateDeployment } = require('../../app/src/core/deployment');
const { createMetadataRepo } = require('../../app/src/storage/metadata');
const claims = require('../../app/src/storage/pgClaims');
const { createQueue } = require('../../app/src/queue/inqueue');
const { RedisClient } = require('../../app/src/queue/redisqueue');
const { createRedisGate } = require('../../app/src/engine/redisGate');
const { createApi } = require('../../app/src/http/api');
const { createArchive } = require('../../app/src/report/archive');
const { createTriggerService } = require('../../app/src/trigger/trigger');
const { createMcpServer } = require('../../app/src/mcp/server');

const KEY = 'ce'.repeat(8);
const MR = { instanceId: 'gli_aaaaaaaa', projectId: '42', iid: 8, sourceBranch: 'feature', targetBranch: 'main' };
const LEASE = 1500;
const PG = process.env.ARGUS_TEST_PG_URL, REDIS = process.env.ARGUS_TEST_REDIS_URL;

function storage(schema) {
  const url = new URL(PG);
  url.searchParams.set('options', [url.searchParams.get('options'), '-csearch_path=' + schema].filter(Boolean).join(' '));
  return { metadata: 'postgres', postgres: { connectionString: url.href } };
}

async function until(read, accept, label) {
  const deadline = Date.now() + 10000;
  do {
    const result = await read();
    if (accept(result)) return result;
    await sleep(25);
  } while (Date.now() < deadline);
  throw new Error('等待超时：' + label);
}

function fixture(schema, dir) {
  const deployment = { mode: 'active-active', siteId: schema };
  const config = { deployment, auth: { allowSignup: true, cookieName: 'crv_token_8799' } };
  const meta = createMetadataRepo(storage(schema), dir, deployment);
  const auth = new Auth(dir, config, meta);
  const queue = createQueue({ driver: 'pg' }, meta, deployment); // 只提交任务，由测试控制何时完成。
  const redis = new RedisClient({ url: REDIS, timeoutMs: 1000 });
  const gate = (name, limit, waitMs) => createRedisGate({ redis, prefix: schema, siteId: schema, name, limit, waitMs, leaseMs: LEASE });
  const gates = { llm: gate('llm', 2, 1800), agent: gate('agent', 1, 5000) };
  const trace = (group, actor, delta) => meta.pool.query('INSERT INTO aa_trace (grp,actor,delta) VALUES ($1,$2,$3)', [group, actor, delta]);
  const artifacts = { storeKey: () => KEY, listReviews: () => [], loadKb: () => null, loadReview: key => meta.get('testReviews', key),
    saveReview: (key, store) => meta.put('testReviews', { ...store, id: key }) };
  const gitlab = {
    idempotencyKey: ev => 'mr-' + MR.instanceId + '-42-8-' + ev.lastCommit,
    forInstance: () => ({
      async postMRNote() {
        const { rows: [event] } = await meta.pool.query(`SELECT e.id FROM crv_meta e JOIN crv_meta p
          ON p.collection='mrPublication' AND p.data->>'digest'=e.data->>'digest'
          WHERE e.collection='webhookSeen' AND e.data->>'state'='running' AND e.data->>'publication'='pending'
          AND p.data->>'publication'='pending' AND length(p.data->>'pendingBody')>0`);
        assert(event, '外部写入之前已有可补发的正文和对应的事件占位');
        await trace('note', event.id, 1);
        return { id: 1 };
      },
      getMR: async () => ({ description: '' }), updateMRDescription: async () => ({ ok: true })
    }),
    resolveForWebhook: async (req, body) => ({ ok: true, instance: { id: MR.instanceId, autoReview: {} }, event: body,
      client: { async getMRDiff() {
        await trace('webhook', body.lastCommit, 1);
        return { mr: { ...MR }, diffText: '' };
      } } })
  };
  const deps = { config, meta, queue, artifacts, auth, gates, gitlab, archive: createArchive(dir, meta, () => '<p>c72</p>'),
    llm: { loadSettings: () => ({}) }, agent: {}, kb: {},
    site: { getDataDir: () => dir } };
  const trigger = createTriggerService(deps);
  const api = createApi({ ...deps, trigger });
  const mcp = createMcpServer({ trigger });
  const barriers = new Map();
  // 与 gitlab_p0_safety_test 同样借用生产请求入口，只替换 HTTP 传输，避免启动站点和队列 worker。
  const server = fs.readFileSync(path.join(APP, 'server.js'), 'utf8');
  const start = server.indexOf('const PUBLIC_APIS = '), end = server.indexOf('// ---------- HTTP 服务');
  assert(start >= 0 && end > start, 'server.js 的请求鉴权入口');
  const { authGate, mcpGate } = vm.runInNewContext(server.slice(start, end) + '\n({authGate, mcpGate})',
    { auth, site: deps.site, activeActive: true, atLeast, routePerm, ROLE_LABEL });

  async function http(handler, method, url, body = {}, cookie = '') {
    const req = { method, url, headers: { cookie }, socket: { remoteAddress: '127.0.0.1' } };
    const res = { setHeader(k, v) { if (k === 'Set-Cookie') this.cookie = v.split(';')[0]; }, writeHead() {}, end() {} };
    const pathname = url.split('?')[0];
    const access = await authGate(req, pathname);
    if (!access.ok) return { status: access.code, body: { error: access.error, needLogin: access.needLogin } };
    if (access.guest) req._guest = true;
    await handler.handleApi(req, res, pathname, body, access.user);
    return { ...res._runlogRes, cookie: res.cookie };
  }

  async function review({ tag, fail, hold, rating, cookie }) {
    await trace('review-attempt', tag, 0);
    async function enter() {
      const barrier = hold && new Promise(resolve => barriers.set(tag, resolve));
      await trace('review', tag, 1);
      if (barrier) await barrier;
      await trace('review', tag, -1);
      if (fail) throw new Error('收尾动作测试异常');
    }
    // 评级在获得 withReviewLock 后才读产物；收尾在同一锁内才读任务成员。
    const routes = createApi({ ...deps, trigger, artifacts: { ...artifacts, async loadReview() { await enter(); return null; } },
      queue: { async reviewJobsByKey() { await enter(); return []; } } });
    if (rating) return http(routes, 'POST', '/api/rating/generate', { key: KEY }, cookie);
    return routes.settleReviewRound({ payload: { key: KEY, mr: MR } });
  }

  return async function command(op, x = {}) {
    await auth.ready;
    switch (op) {
      case 'ready': return gates.llm.stats();
      case 'reload': return new Auth(dir, config, meta).ready;
      case 'http': return http(api, x.method, x.url, x.body, x.cookie);
      case 'mcp': {
        const access = await mcpGate({ headers: { authorization: 'Bearer ' + x.token } });
        if (!access.ok) return { status: access.code, error: access.error };
        const r = await mcp.handle({ id: 1, jsonrpc: '2.0', method: 'tools/call',
          params: { name: 'review_trigger_explain', arguments: x.body } }, { user: access.user, via: 'mcp' });
        assert(!r.result.isError, r.result.content[0].text);
        return JSON.parse(r.result.content[0].text);
      }
      case 'claim': return claims.claim(meta, x.namespace || 'webhookSeen', x.id, { rich: !!x.rich });
      case 'complete': return claims.complete(meta, x.ticket, { id: x.ticket.id, state: 'done' });
      case 'releaseClaim': return claims.release(meta, x.ticket);
      case 'enqueue': return queue.enqueue('findings', { key: KEY, mr: MR, historyRound: 'c72-round', webhookEvent: x.ticket.id }, 'c72', x.ticket);
      case 'review': return review(x);
      case 'unlockBarrier': barriers.get(x.tag)(); barriers.delete(x.tag); return;
      case 'lockTimeout': return meta.locks.run('review', KEY, () => 'entered', 180);
      case 'stats': return gates[x.gate].stats();
      case 'acquire': return gates[x.gate].acquire();
      case 'release': return gates[x.gate].release(x.token);
      case 'run': return gates.llm.run(async () => {
        await trace('gate', x.tag, 1);
        await sleep(80);
        await trace('gate', x.tag, -1);
      });
      case 'close': redis.close(); await meta.locks.close(); await meta.pool.end(); return;
      default: throw new Error('未知命令 ' + op);
    }
  };
}

function replica(schema, dir) {
  const proc = fork(__filename, ['--worker', schema, dir], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const calls = new Map();
  let seq = 0;
  const exit = new Promise(resolve => proc.once('exit', resolve));
  const fail = e => { for (const c of calls.values()) c.reject(e); calls.clear(); };
  proc.on('error', fail);
  proc.on('exit', () => fail(new Error('测试副本已退出')));
  proc.on('message', m => {
    const c = calls.get(m.seq);
    if (!c) return;
    calls.delete(m.seq);
    if (m.error) c.reject(Object.assign(new Error(m.error), { code: m.code })); else c.resolve(m.value);
  });
  return {
    call(op, x) {
      return new Promise((resolve, reject) => {
        const n = ++seq;
        const timer = setTimeout(() => { calls.delete(n); reject(new Error('测试命令超时 ' + op)); }, 20000);
        const c = { resolve: v => { clearTimeout(timer); resolve(v); }, reject: e => { clearTimeout(timer); reject(e); } };
        calls.set(n, c);
        proc.send({ seq: n, op, x }, e => { if (e) { calls.delete(n); c.reject(e); } });
      });
    },
    async kill() { if (proc.exitCode === null && !proc.signalCode) proc.kill('SIGKILL'); await exit; }
  };
}

const http = (p, method, url, body, cookie) => p.call('http', { method, url, body, cookie });

async function identityChecks(a, b, db, dirs, legacy) {
  const login = (p, username, password) => http(p, 'POST', '/api/auth/login', { username, password });
  const me = async (p, cookie) => (await http(p, 'GET', '/api/auth/me', {}, cookie)).body.user;
  const original = fs.readFileSync(path.join(dirs[0], 'users.json'), 'utf8');
  const owner = await login(a, 'owner', 'owner-pass');
  assert.equal(owner.status, 200);
  assert.match(owner.cookie, /^crv_token_8799=[a-f0-9]{48}$/);
  assert.deepEqual((await db.query("SELECT data FROM crv_meta WHERE collection='users'")).rows.map(r => r.data), [legacy]);
  assert.equal((await db.query("SELECT data->>'source' AS src FROM crv_meta WHERE collection='migrations' AND id='users.json'")).rows[0].src, 'users.json');
  fs.writeFileSync(path.join(dirs[1], 'users.json'), 'stale file after migration');
  await b.call('reload');
  assert.equal((await me(b, owner.cookie)).id, legacy.id);
  assert.equal((await http(b, 'GET', '/api/users/list', {}, owner.cookie)).status, 200);
  const session = (await db.query("SELECT id,data FROM crv_meta WHERE collection='sessions'")).rows[0];
  assert(!JSON.stringify(session).includes(owner.body.token));
  assert.equal((await http(b, 'POST', '/api/auth/logout', {}, owner.cookie)).status, 200);
  assert.equal(await me(a, owner.cookie), null);
  assert.equal((await http(a, 'GET', '/api/users/list', {}, owner.cookie)).status, 401);
  assert.equal((await a.call('mcp', { token: owner.body.token })).status, 401);

  const admin = await login(b, 'owner', 'owner-pass');
  const created = await http(b, 'POST', '/api/users/create', { username: 'reader', password: 'reader-pass', role: 'viewer' }, admin.cookie);
  assert.equal(created.status, 200);
  const id = created.body.user.id;
  const update = async patch => assert.equal((await http(b, 'POST', '/api/users/update', { ...patch, id }, admin.cookie)).status, 200);
  const first = await login(a, 'reader', 'reader-pass');
  assert.equal((await me(b, first.cookie)).role, 'viewer');
  await update({ role: 'reviewer' });
  assert.equal((await me(a, first.cookie)).role, 'reviewer');
  await update({ disabled: true });
  assert.equal(await me(a, first.cookie), null);
  assert.equal((await http(a, 'GET', '/api/users/list', {}, first.cookie)).status, 401);
  await update({ disabled: false });
  assert.equal(await me(a, first.cookie), null);
  const second = await login(a, 'reader', 'reader-pass');
  await update({ password: 'changed-pass' });
  assert.equal(await me(a, second.cookie), null);
  const wrong = await Promise.all([a,b,a,b,a].map(p => login(p, 'reader', 'wrong')));
  assert(wrong.every(r => r.status === 401 && /用户名或密码错误/.test(r.body.error)));
  for (const p of [a,b]) assert.match((await login(p, 'reader', 'changed-pass')).body.error, /10 分钟/);
  await db.query("UPDATE crv_meta SET data=jsonb_set(data,'{until}',to_jsonb(clock_timestamp()-interval '1 second')) WHERE collection='loginFails'");
  const afterLock = await login(a, 'reader', 'changed-pass');
  assert.equal(afterLock.status, 200);
  assert.equal((await http(b, 'POST', '/api/users/delete', { id }, admin.cookie)).status, 200);
  assert.equal(await me(a, afterLock.cookie), null);
  assert.equal(fs.readFileSync(path.join(dirs[0], 'users.json'), 'utf8'), original);
  assert.equal(fs.readFileSync(path.join(dirs[1], 'users.json'), 'utf8'), 'stale file after migration');
  const signups = await Promise.all([a,b].map(p => http(p, 'POST', '/api/auth/register', { username: 'same-name', password: 'secret1' })));
  const signed = signups.find(r => r.status === 200);
  assert.equal(signups.filter(r => r.status === 400 && r.body.code === 'USERNAME_TAKEN').length, 1);
  assert.equal((await me(b, signed.cookie)).role, 'developer');
  return admin;
}

async function receiptChecks(a, b, db) {
  const claim = (p, id, rich) => p.call('claim', { id, rich });
  const both = await Promise.all([claim(a, 'race'), claim(b, 'race')]);
  assert.equal(both.filter(r => r.claimed).length, 1);
  const plain = both.find(r => r.claimed).ticket;
  const rich = (await claim(b, 'race', true)).ticket;
  assert(rich && rich.owner !== plain.owner);
  await assert.rejects(a.call('enqueue', { ticket: plain }), /已被接管/);
  await assert.rejects(a.call('complete', { ticket: plain }), /已被接管/);
  await a.call('releaseClaim', { ticket: plain });
  assert((await claim(a, 'race', true)).dup);
  assert.equal((await db.query('SELECT id FROM crv_jobs')).rowCount, 0);

  const stale = (await claim(a, 'stale')).ticket;
  const age = id => db.query("UPDATE crv_meta SET data=jsonb_set(data,'{at}',to_jsonb(clock_timestamp()-interval '31 minutes')) WHERE collection='webhookSeen' AND id=$1", [id]);
  await age('stale');
  const takeover = (await claim(b, 'stale')).ticket;
  assert(takeover && takeover.owner !== stale.owner);
  const job = await b.call('enqueue', { ticket: takeover });
  await age('stale');
  const seen = await claim(a, 'stale', true);
  assert(seen.dup && seen.seen.jobId === job.id && seen.seen.jobs[0].id === job.id);
  await b.call('complete', { ticket: takeover });
  await db.query("INSERT INTO crv_meta VALUES ('webhookSeen','pending',$1)", [{ id: 'pending', state: 'running', publication: 'pending' }]);
  await age('pending');
  assert((await claim(a, 'pending', true)).dup);
  const empty = (await claim(a, 'empty')).ticket;
  await a.call('complete', { ticket: empty });
  assert((await claim(b, 'empty', true)).claimed);

  const hook = (p, lastCommit) => http(p, 'POST', '/api/webhook/gitlab', { ...MR, action: 'merge', lastCommit });
  const openHook = p => http(p, 'POST', '/api/webhook/gitlab', { ...MR, action: 'open', lastCommit: 'publish' });
  const hits = await Promise.all([hook(a, 'normal'), hook(b, 'normal')]);
  assert(hits.every(r => r.status === 200));
  assert.equal(hits.filter(r => r.body.deduplicated).length, 1);
  assert.equal((await db.query("SELECT n FROM aa_trace WHERE grp='webhook' AND actor='normal'")).rowCount, 1);
  await db.query("INSERT INTO crv_meta VALUES ('testReviews',$1,$2)", [KEY, { id: KEY, repo: 'c72' }]);
  await db.query(`CREATE FUNCTION refuse_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'c72 refusal'; END; $$;
    CREATE TRIGGER refuse_receipt BEFORE INSERT OR UPDATE ON crv_meta FOR EACH ROW
    WHEN ((NEW.collection='webhookSeen' AND (NEW.id LIKE '%fail-insert' OR (NEW.id LIKE '%fail-done' AND NEW.data->>'state'='done')))
      OR (NEW.collection='mrPublication' AND NEW.data->>'publication'='pending'))
    EXECUTE FUNCTION refuse_receipt()`);
  for (const id of ['fail-insert','fail-done']) {
    const r = await hook(a, id);
    assert.equal(r.status, 502); assert.match(r.body.error, /c72 refusal/);
  }
  assert.equal((await db.query("SELECT n FROM aa_trace WHERE actor='fail-insert'")).rowCount, 0);
  assert.equal((await db.query("SELECT id FROM crv_meta WHERE collection='reports'")).rowCount, 0, '完成态失败时归档索引一起回滚');
  assert.equal((await openHook(a)).status, 502);
  assert.equal((await db.query("SELECT id FROM crv_meta WHERE collection='webhookSeen' AND id LIKE '%-publish'")).rowCount, 0);
  assert.equal((await db.query("SELECT n FROM aa_trace WHERE grp='note'")).rowCount, 0);
  await db.query('DROP TRIGGER refuse_receipt ON crv_meta');
  assert.equal((await openHook(b)).body.publication, 'done');
  assert.equal((await openHook(a)).body.deduplicated, true);
  assert.equal((await db.query("SELECT n FROM aa_trace WHERE grp='note'")).rowCount, 1);
  const archived = await hook(b, 'fail-done');
  assert.equal(archived.status, 200); assert(archived.body.archivedReport);
  assert.equal((await hook(a, 'fail-done')).body.deduplicated, true);
  assert.equal((await db.query("SELECT id FROM crv_meta WHERE collection='reports'")).rows[0].id, archived.body.archivedReport);
}

async function submissionCheck(a, b, db, admin, repo) {
  const body = { repo, base: 'main', target: 'feature', idem: 'ci-build', force: true, confirmCost: true };
  const external = id => ({ namespace: 'externalSeen', id });
  const abandoned = await a.call('claim', external('interrupted-ci'));
  await db.query("UPDATE crv_meta SET data=jsonb_set(data,'{at}',to_jsonb(clock_timestamp()-interval '31 minutes')) WHERE collection='externalSeen' AND id='interrupted-ci'");
  assert.notEqual((await b.call('claim', external('interrupted-ci'))).ticket.owner, abandoned.ticket.owner);
  await db.query(`INSERT INTO crv_meta VALUES ('externalSeen','old-ci',
    jsonb_build_object('id','old-ci','state','running','at',clock_timestamp()-interval '31 minutes'))`);
  await assert.rejects(b.call('claim', external('old-ci')), /核对原任务/);
  const [rest, tool] = await Promise.all([http(a, 'POST', '/api/generate', body, admin.cookie),
    b.call('mcp', { token: admin.body.token, body })]);
  assert.equal(rest.status, 200);
  assert.equal([rest.body, tool].filter(r => r.deduplicated).length, 1);
  assert(rest.body.jobId); assert.equal(rest.body.jobId, tool.jobId);
  const saved = (await db.query("SELECT data FROM crv_meta WHERE collection='externalSeen' AND id='ci-build'")).rows[0].data;
  assert.equal(saved.state, 'done'); assert.equal(saved.jobId, tool.jobId);
  assert.equal((await db.query("SELECT id FROM crv_jobs WHERE type='generate'")).rowCount, 1);
  await db.query("UPDATE crv_meta SET data=jsonb_set(data,'{hunks}','{\"h1\":{}}') WHERE collection='testReviews'");
  const replay = await http(a, 'POST', '/api/generate', { ...body, force: false }, admin.cookie);
  assert(replay.body.deduplicated); assert.equal(replay.body.jobId, tool.jobId);
}

async function lockCheck(a, b, db, cookie) {
  const entered = tag => db.query("SELECT n FROM aa_trace WHERE grp='review' AND actor=$1 AND delta=1", [tag]);
  const failing = assert.rejects(a.call('review', { tag: 'settle', hold: true, fail: true }), /收尾动作测试异常/);
  await until(() => entered('settle'), r => r.rowCount === 1, '收尾进入锁');
  const rating = b.call('review', { tag: 'rating', rating: true, cookie });
  await until(() => db.query("SELECT n FROM aa_trace WHERE grp='review-attempt' AND actor='rating'"), r => r.rowCount, '评级请求并发到达');
  await assert.rejects(b.call('lockTimeout'), /锁超时/);
  assert.equal((await entered('rating')).rowCount, 0);
  await a.call('unlockBarrier', { tag: 'settle' });
  await failing;
  assert.equal((await rating).status, 404); // 已进入评级动作，夹具返回空产物。
  assert.deepEqual((await db.query("SELECT actor,delta FROM aa_trace WHERE grp='review' ORDER BY n")).rows,
    [{ actor: 'settle', delta: 1 }, { actor: 'settle', delta: -1 }, { actor: 'rating', delta: 1 }, { actor: 'rating', delta: -1 }]);
}

async function gateChecks(a, b, db, redis, prefix) {
  const stats = (p, gate = 'llm') => p.call('stats', { gate });
  const acquire = (p, gate = 'llm') => p.call('acquire', { gate });
  const release = (p, token, gate = 'llm') => p.call('release', { gate, token });
  const [one, two] = await Promise.all([acquire(a), acquire(b)]);
  await release(b, one);
  assert.deepEqual(await stats(b), { inflight: 2, max: 2, waiting: 0, peak: 2 });
  assert.deepEqual((await http(b, 'GET', '/api/version')).body.gate.llm, { inflight: 2, max: 2, waiting: 0, peak: 2 });
  await assert.rejects(acquire(b), e => e.code === 'GATE_BUSY' && /系统正忙：全局并发上限 2/.test(e.message));
  assert.equal((await stats(a)).inflight, 2, '等待时间超过整次租期，健康持有者已续租');
  const fifo = [];
  const w1 = acquire(b).then(t => { fifo.push(1); return t; });
  await until(() => stats(a), s => s.waiting === 1, '第一张票');
  const w2 = acquire(a).then(t => { fifo.push(2); return t; });
  await until(() => stats(b), s => s.waiting === 2, '第二张票');
  await release(a, one);
  const next = await w1;
  assert.deepEqual(fifo, [1]);
  await release(b, two);
  await release(a, await w2);
  await release(b, next);
  await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).call('run', { tag: String(i) })));
  const trace = (await db.query("SELECT delta FROM aa_trace WHERE grp='gate' ORDER BY n")).rows;
  let active = 0, peak = 0;
  for (const { delta } of trace) { active += delta; peak = Math.max(peak, active); }
  assert.equal(trace.length, 20); assert.equal(peak, 2); assert.equal(active, 0);
  assert.equal((await stats(a)).inflight, 0);
  const crashed = await acquire(a, 'agent');
  await a.kill();
  const holders = prefix + ':gate:{' + prefix + ':agent}:holders';
  const untilMs = Number(await redis.cmd('ZSCORE', holders, crashed));
  assert(untilMs > 0, '异常退出遗留一张有期限的令牌');
  const recovered = await acquire(b, 'agent');
  const [sec, usec] = await redis.cmd('TIME');
  assert(Number(sec) * 1000 + Math.floor(Number(usec) / 1000) >= untilMs);
  assert.equal(await redis.cmd('ZSCORE', holders, crashed), null);
  await release(b, recovered, 'agent');
}

// 只切断本用例自己的 TCP 代理，真实 Redis 保持可供其它测试/用户使用。
async function disconnectCheck(prefix) {
  const remote = new URL(REDIS), sockets = new Set();
  const proxy = net.createServer(client => {
    const upstream = net.connect(Number(remote.port) || 6379, remote.hostname.replace(/^\[|\]$/g, ''));
    for (const s of [client, upstream]) {
      sockets.add(s);
      s.on('error', () => s.destroy());
      s.on('close', () => { sockets.delete(s); client.destroy(); upstream.destroy(); });
    }
    client.pipe(upstream).pipe(client);
  });
  await new Promise((resolve, reject) => { proxy.once('error', reject); proxy.listen(0, '127.0.0.1', resolve); });
  const forwarded = new URL(REDIS);
  forwarded.hostname = '127.0.0.1'; forwarded.port = String(proxy.address().port);
  const redis = new RedisClient({ url: forwarded.href, timeoutMs: 800 });
  let closed;
  try {
    const g = createRedisGate({ redis, prefix, siteId: prefix, name: 'outage', limit: 1, leaseMs: LEASE });
    await g.run(() => 'online');
    closed = new Promise(resolve => proxy.close(resolve));
    for (const s of sockets) s.destroy();
    await closed;
    await assert.rejects(g.acquire(), e => e.code === 'GATE_UNAVAILABLE' && /Redis 全局闸门/.test(e.message));
  } finally {
    redis.close();
    for (const s of sockets) s.destroy();
    if (!closed) await new Promise(resolve => proxy.close(resolve));
  }
}

async function integration(R) {
  const { Pool } = createRequire(path.join(APP, 'server.js'))('pg');
  const schema = 'argus_c72_' + crypto.randomBytes(12).toString('hex');
  const admin = new Pool({ connectionString: PG, connectionTimeoutMillis: 5000 });
  const redis = new RedisClient({ url: REDIS, timeoutMs: 2000 });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c72-'));
  const children = [];
  let db, repo, created = false;
  try {
    await admin.query('CREATE SCHEMA ' + schema);
    created = true;
    db = new Pool({ connectionString: storage(schema).postgres.connectionString });
    await db.query('CREATE TABLE aa_trace (n bigserial PRIMARY KEY, grp text, actor text, delta int)');
    const dirs = ['a','b'].map(letter => path.join(tmp, letter));
    dirs.forEach(d => fs.mkdirSync(d));
    const salt = crypto.randomBytes(12).toString('hex');
    const legacy = { id: 'c72-owner', username: 'owner', displayName: '站点所有者', role: 'owner',
      salt, passHash: hashPassword('owner-pass', salt), disabled: false, createdAt: '2025-01-01T00:00:00.000Z' };
    fs.writeFileSync(path.join(dirs[0], 'users.json'), JSON.stringify({ users: [legacy] }));
    for (const dir of dirs) children.push(replica(schema, dir));
    const [a,b] = children;
    await Promise.all(children.map(p => p.call('ready')));
    const owner = await identityChecks(a, b, db, dirs, legacy);
    R.check('一次迁移、跨进程 Cookie、注销/改密/停用/删除立即撤销、角色刷新与五次锁定', true);
    await receiptChecks(a, b, db);
    R.check('唯一占位、陈旧和 rich 接管、旧 owner 入队回滚、pending 去重、PG 失败返回 502', true);
    repo = makeRepo({ 'x.js': 'const x = 1;\n' }, { change: { files: { 'x.js': 'const x = 2;\n' } } });
    await submissionCheck(a, b, db, owner, repo.dir);
    R.check('REST 与 MCP 并发提交同一 idem 只建一个任务且返回同一 jobId', true);
    await lockCheck(a, b, db, owner.cookie);
    R.check('收尾与评级共用跨进程锁、等待有上限、动作抛错后释放', true);
    await gateChecks(a, b, db, redis, schema);
    await disconnectCheck(schema);
    await b.call('close');
    R.check('全局并发实测、FIFO、超时、续租、按 owner 释放、SIGKILL 回收和 Redis 断线拒绝', true);
  } finally {
    await Promise.all(children.map(p => p.kill()));
    try {
      let cursor = '0';
      const keys = [];
      do {
        const result = await redis.cmd('SCAN', cursor, 'MATCH', schema + ':gate:*');
        cursor = result[0]; keys.push(...result[1]);
      } while (cursor !== '0');
      if (keys.length) await redis.cmd('DEL', ...keys);
    } finally {
      redis.close();
      repo?.rm(); fs.rmSync(tmp, { recursive: true, force: true });
      try { await db?.end(); if (created) await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); }
      finally { await admin.end(); }
    }
  }
}

async function main() {
  const R = createRunner('c72 AA 身份、幂等、互斥和全局闸门');
  R.begin();
  const cfg = { deployment: { mode: 'active-active', siteId: 'c72' }, queue: { driver: 'pg' }, storage: { metadata: 'postgres', artifacts: 's3' } };
  assert.throws(() => validateDeployment(cfg, { ARGUS_SECRET_KEY: 'ab'.repeat(32) }), /queue.redis.url/);
  assert.throws(() => validateDeployment({ ...cfg, queue: { driver: 'pg', redis: { url: 'redis://localhost:6379' } } },
    { ARGUS_SECRET_KEY: 'too-short' }), /ARGUS_SECRET_KEY/);
  assert.deepEqual(validateDeployment({}), { mode: 'standalone' });
  R.check('AA 校验专用 Redis 地址，默认配置仍为 standalone', true);
  const missing = ['ARGUS_TEST_PG_URL','ARGUS_TEST_REDIS_URL'].filter(k => !process.env[k]);
  if (missing.length) R.skipCase('真实 PG + Redis 双进程', '未设置 ' + missing.join('、'));
  else {
    try { await integration(R); }
    catch (e) { R.check('真实 PG + Redis 双进程', false, e.stack); }
  }
  process.exitCode = R.done() ? 1 : 0;
}

if (process.argv[2] === '--worker') {
  const rpc = fixture(process.argv[3], process.argv[4]);
  process.on('message', async ({ seq, op, x }) => {
    try { process.send({ seq, value: await rpc(op, x) }); }
    catch (e) { process.send({ seq, error: e.message, code: e.code }); }
  });
} else main().catch(e => { console.error(e); process.exitCode = 1; });
