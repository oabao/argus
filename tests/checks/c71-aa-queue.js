// 只连接 ARGUS_TEST_PG_URL。每次使用随机 schema，子进程和父进程各有独立的应用连接池。
'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { createRequire } = require('node:module');
const { APP, createRunner, sleep } = require('../lib/harness');
const { validateDeployment } = require('../../app/src/core/deployment');
const { createMetadataRepo } = require('../../app/src/storage/metadata');
const { InProcessQueue, createQueue, enqueueFollowUp } = require('../../app/src/queue/inqueue');
const { checkJobLease } = require('../../app/src/queue/execution');
const { createApi } = require('../../app/src/http/api');

const KEY = 'ab'.repeat(8);
const MR = { instanceId: 'gli_aaaaaaaa', projectId: '42', iid: '8' };
const SITE = { mode: 'active-active', siteId: 'c71' };
const QUEUE = { driver: 'pg', concurrency: 2,
  redis: { url: 'redis://127.0.0.1:6379' }, // c71 只验证配置；队列执行仍只连接测试 PG。
  pg: { leaseMs: 2400, heartbeatMs: 240, pollMs: 50, progressFlushMs: 400, cancelGraceMs: 900 } };

function latch() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

async function until(read, accept, why) {
  const end = Date.now() + 12000;
  do {
    const value = await read();
    if (accept(value)) return value;
    await sleep(25);
  } while (Date.now() < end);
  throw new Error('等待超时：' + why);
}

function storage(schema) {
  const url = new URL(process.env.ARGUS_TEST_PG_URL);
  url.searchParams.set('options', [url.searchParams.get('options'), '-csearch_path=' + schema].filter(Boolean).join(' '));
  return { metadata: 'postgres', postgres: { connectionString: url.href } };
}

function fixture(schema) {
  const meta = createMetadataRepo(storage(schema), null, SITE);
  const q = createQueue(QUEUE, meta, SITE);
  const held = new Map();
  const leaseLoss = new Map();
  let executing = 0;
  q.on('generate', async (job, ctx) => {
    const end = latch();
    held.set(job.id, { end, ctx });
    executing++;
    try {
      // 记录真正的 handler 入口。没有唯一约束，重复进入会留下两条证据。
      await meta.pool.query(`INSERT INTO aa_entries (job,worker,epoch,slots,remaining)
        VALUES ($1,$2,$3,$4,$5::jsonb)`, [job.id, q.workerId, job.epoch, executing, JSON.stringify(job.payload.remaining)]);
      await ctx.report('进入 handler ' + job.epoch);
      if (job.payload.checkpoint && job.attempt === 1) {
        job.payload.remaining = ['b.js'];
        await ctx.touch();
      }
      if (job.payload.refuseRenew && job.attempt === 1) {
        if (!ctx.signal.aborted) await once(ctx.signal, 'abort');
        let blocked;
        try { checkJobLease(true); } catch (e) { blocked = e.message; }
        leaseLoss.set(job.id, { canceled: ctx.isCanceled(), blocked });
        ctx.report('失租后的进度');
        return;
      }
      if (job.payload.cooperative) {
        while (!ctx.isCanceled()) { await sleep(30); await ctx.touch(); }
        job.result = { sawCancel: true };
        return;
      }
      const action = await end.promise;
      if (action === 'derive' || action === 'deriveTwice') await enqueueFollowUp(q, job, 'critic', { key: KEY });
      if (action === 'deriveTwice') await enqueueFollowUp(q, job, 'critic', { key: KEY });
      if (action === 'error') throw new Error('测试的迟到异常');
      ctx.report('收尾 ' + job.epoch);
      job.result = { worker: q.workerId };
    } finally { executing--; held.delete(job.id); }
  });
  q.on('critic', async () => {});
  q.onTerminal = j => meta.pool.query('INSERT INTO aa_terminals (job,status) VALUES ($1,$2)', [j.id, j.status]);
  async function command(op, id, arg) {
    await q.ready;
    if (op === 'ready') return q.workerId;
    if (op === 'resume') return q.resume();
    if (op === 'stop') { q.stopClaiming(); return; }
    if (op === 'cancel') return q.cancel(id);
    const h = held.get(id);
    assert(h, '该进程应当正执行任务 ' + id);
    if (op === 'finish') h.end.resolve(arg);
    else if (op === 'burst') { for (let i = 0; i < 240; i++) h.ctx.report('进度 ' + i); }
    else if (op === 'report') return h.ctx.report(arg);
    else throw new Error('未知命令 ' + op);
  }
  return { meta, q, command, leaseLoss };
}

function workerMain() {
  const f = fixture(process.env.ARGUS_TEST_PG_SCHEMA);
  process.on('message', async ({ seq, op, id, arg }) => {
    try { process.send({ seq, value: await f.command(op, id, arg) }); }
    catch (e) { process.send({ seq, error: e.message }); }
  });
  // 建表失败也必须可观测，ready RPC 会把原错返回给父进程。
  f.q.ready.catch(e => console.error('[c71] Worker 初始化失败：' + e.message));
}

function worker(schema) {
  const proc = fork(__filename, ['--worker'], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: { ...process.env, ARGUS_TEST_PG_SCHEMA: schema } });
  const pending = new Map();
  const exited = latch();
  let seq = 0;
  function fail(err) {
    for (const entry of pending.values()) entry.reject(err);
    pending.clear();
    exited.resolve();
  }
  proc.on('exit', (code, sig) => fail(new Error('测试 Worker 退出 ' + (sig || code))));
  proc.on('error', fail);
  proc.on('message', msg => {
    const entry = pending.get(msg.seq);
    if (!entry) return;
    pending.delete(msg.seq);
    if (msg.error) entry.reject(new Error(msg.error)); else entry.resolve(msg.value);
  });
  return {
    command(op, id, arg) {
      return new Promise((resolve, reject) => {
        const n = ++seq;
        const timer = setTimeout(() => { pending.delete(n); reject(new Error('Worker 命令超时 ' + op)); }, 15000);
        const entry = { resolve: v => { clearTimeout(timer); resolve(v); }, reject: e => { clearTimeout(timer); reject(e); } };
        pending.set(n, entry);
        proc.send({ seq: n, op, id, arg }, e => { if (e) { pending.delete(n); entry.reject(e); } });
      });
    },
    async kill() { if (proc.exitCode === null && !proc.signalCode) proc.kill('SIGKILL'); await exited.promise; }
  };
}

function readApi(f) {
  const api = createApi({ queue: f.q, meta: f.meta, artifacts: { listReviews: () => [], loadReview: () => null },
    llm: {}, kb: {}, agent: {}, config: { deployment: SITE }, auth: { enabled: true } });
  return async (method, url, body = {}, username = 'alice') => {
    const res = { writeHead() {}, end() {} };
    await api.handleApi({ method, url, headers: {} }, res, url.split('?')[0], body, { username, role: 'developer' });
    return res._runlogRes;
  };
}

// 延迟已经构造好的旧世代 SQL，放行后仍然发送到真实 PG 并检查 rowCount。
// 这样即使本地心跳已经发现失租，测试也能独立检出遗漏 WHERE epoch/worker_id 的写路径。
function holdWrites(pool, specs) {
  const query = pool.query.bind(pool);
  const gates = specs.map(s => ({ ...s, release: latch() }));
  pool.query = async (sql, args) => {
    const gate = gates.find(g => !g.used && args?.[0] === g.id && g.match.test(sql));
    if (!gate) return query(sql, args);
    gate.used = true;
    await gate.release.promise;
    const r = await query(sql, args);
    gate.affected = r.rowCount;
    return r;
  };
  function restore() { pool.query = query; for (const g of gates) g.release.resolve(); }
  return {
    issued: () => until(() => gates.every(g => g.used), Boolean, '捕获旧世代写入'),
    async verifyRejected() {
      restore();
      const counts = await until(() => gates.map(g => g.affected), values => values.every(Number.isInteger), '旧 SQL 返回行数');
      assert(counts.every(n => n === 0), '所有旧 SQL 应更新零行，实际为 ' + counts);
    },
    restore
  };
}

async function integration(R) {
  const { Pool } = createRequire(path.join(APP, 'server.js'))('pg');
  const schema = 'argus_c71_' + crypto.randomBytes(12).toString('hex');
  const admin = new Pool({ connectionString: process.env.ARGUS_TEST_PG_URL, connectionTimeoutMillis: 5000 });
  const children = [];
  const spawn = () => { const p = worker(schema); children.push(p); return p; };
  let f, db, heldWrites, created = false;
  try {
    await admin.query('CREATE SCHEMA ' + schema);
    created = true;
    db = new Pool({ connectionString: storage(schema).postgres.connectionString });
    await db.query(`CREATE TABLE aa_entries (job text, worker text, epoch int, slots int, remaining jsonb, entered timestamptz DEFAULT clock_timestamp());
      CREATE TABLE aa_terminals (job text, status text);
      CREATE TABLE aa_flushes (job text);
      CREATE FUNCTION aa_flush() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN INSERT INTO aa_flushes VALUES (NEW.id); RETURN NEW; END; $$`);
    const b = spawn();
    f = fixture(schema);
    const [, bId] = await Promise.all([f.q.ready, b.command('ready')]);
    assert.notEqual(f.q.workerId, bId);
    await db.query('CREATE TRIGGER aa_progress AFTER UPDATE OF progress ON crv_jobs FOR EACH ROW EXECUTE FUNCTION aa_flush()');
    await db.query(`CREATE FUNCTION aa_refuse_renew() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RETURN NULL; END; $$;
      CREATE TRIGGER aa_no_heartbeat BEFORE UPDATE OF lease_until ON crv_jobs FOR EACH ROW
      WHEN (OLD.epoch=1 AND NEW.epoch=OLD.epoch AND NEW.lease_until > OLD.lease_until AND NEW.payload ? 'refuseRenew')
      EXECUTE FUNCTION aa_refuse_renew()`);
    const otherSite = createMetadataRepo(storage(schema), null, { ...SITE, siteId: 'another-site' });
    try { await assert.rejects(otherSite.ready, /siteId/); } finally { await otherSite.pool.end(); }
    const api = readApi(f);
    const add = (extra = {}) => f.q.enqueue('generate', { key: KEY, mr: MR, jobOwner: 'alice', ...extra }, '测试任务');
    const row = (j, predicate) => until(() => f.q.get(j.id), predicate, '任务 ' + j.id);
    const entries = async j => (await db.query('SELECT * FROM aa_entries WHERE job=$1 ORDER BY entered', [j.id])).rows;
    const terminals = async j => (await db.query('SELECT status FROM aa_terminals WHERE job=$1', [j.id])).rows;
    const flushes = async j => (await db.query('SELECT job FROM aa_flushes WHERE job=$1', [j.id])).rowCount;
    const live = j => row(j, r => r?.status === 'running' && r.progress.includes('进入 handler ' + r.epoch));

    const healthy = await add(), crash = await add({ checkpoint: true, remaining: ['a.js', 'b.js'] });
    assert.equal((await f.q.snapshot()).waiting[0].id, healthy.id);
    await b.command('resume');
    const first = await live(healthy);
    const beforeKill = await row(crash, r => r?.payload.remaining?.length === 1);
    assert.equal(first.workerId, bId);
    assert.equal(await f.q.resume(), 0);
    // 等待实际续租超过整整一个租期。若只凭短暂延时，断掉心跳也会假绿。
    await row(healthy, r => Date.parse(r.leaseUntil) > Date.parse(first.leaseUntil) + QUEUE.pg.leaseMs);
    assert.deepEqual((await entries(healthy)).map(e => e.worker), [bId]);
    assert.equal((await f.q.get(healthy.id)).epoch, first.epoch);
    assert((await f.q.listActiveOfMr('gitlab-mr:42!8')).includes(healthy.id));
    const count = await flushes(healthy);
    await b.command('burst', healthy.id);
    const visible = await row(healthy, r => r.progress.at(-1) === '进度 239');
    assert.equal(visible.progress.length, 200);
    assert.equal(visible.progress[0], '进入 handler 1');
    assert((await flushes(healthy)) - count <= 2, '240 条突发进度应合并为至多两次普通刷写');
    const detail = await api('GET', '/api/jobs/' + healthy.id);
    assert.equal(detail.status, 200); assert.deepEqual(detail.body.progress, visible.progress);
    assert.equal((await api('GET', '/api/job?id=' + healthy.id)).body.status, 'running');
    assert((await api('GET', '/api/jobs?key=' + KEY)).body.jobs.some(j => j.id === healthy.id && j.progress.includes('进度 239')));
    assert((await api('GET', '/api/history')).body.active.some(r => r.jobIds.includes(healthy.id)));
    assert.equal((await api('GET', '/api/jobs/' + healthy.id, {}, 'bob')).status, 403);
    await b.command('finish', healthy.id);
    const done = await row(healthy, r => r.status === 'done');
    assert.equal(done.progress.at(-1), '收尾 1');
    assert.equal(done.result.worker, bId);
    assert.equal((await entries(healthy)).length, 1);
    R.check('A 提交 B 执行一次，健康租约跨启动续租，跨实例 HTTP 查询、授权、首条/末条进度和节流', true);

    const atDeath = await f.q.get(crash.id);
    assert.equal(atDeath.workerId, bId);
    await b.kill();
    const recovered = await row(crash, r => r.workerId === f.q.workerId && r.progress.includes('进入 handler 2'));
    const attempts = await entries(crash);
    assert.equal(recovered.epoch, beforeKill.epoch + 1);
    assert.equal(recovered.attempt, 2);
    assert.deepEqual(attempts.map(e => e.remaining), [['a.js', 'b.js'], ['b.js']]);
    assert(attempts[1].entered.getTime() >= Date.parse(atDeath.leaseUntil), '接管须晚于最后一次续租的 PG 到期时间');
    assert.equal(recovered.payload.historyRound, beforeKill.payload.historyRound);
    await f.command('finish', crash.id);
    await row(crash, r => r.done);
    R.check('SIGKILL 后保留原 ID、轮次与已提交文件检查点，租约到期后才重新进入 handler', true);

    const refused = await add({ refuseRenew: true });
    const loss = await until(() => f.leaseLoss.get(refused.id), Boolean, 'PG 拒绝续租后立即中止 handler');
    assert(loss.canceled); assert.match(loss.blocked, /租约/);
    const stillLeased = await f.q.get(refused.id);
    assert.equal(stillLeased.leaseExpired, false);
    assert.equal(stillLeased.epoch, 1); assert.equal(stillLeased.status, 'running');
    assert(!stillLeased.progress.includes('失租后的进度'));
    await f.q.cancel(refused.id);
    const canceledOnRecovery = await row(refused, j => j.done);
    assert.equal(canceledOnRecovery.status, 'canceled'); assert.equal(canceledOnRecovery.epoch, 2);
    assert.equal((await entries(refused)).length, 1);
    R.check('心跳被拒即停止新调用，租期内保留原归属，过期后优先兑现取消并跳过 handler', true);

    const sameWorker = await add();
    await live(sameWorker);
    heldWrites = holdWrites(f.meta.pool, [{ id: sameWorker.id, match: /SET updated_at=clock_timestamp\(\), status=CASE/ }]);
    await f.command('finish', sameWorker.id, 'error');
    await heldWrites.issued();
    await db.query("UPDATE crv_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [sameWorker.id]);
    await row(sameWorker, r => r.workerId === f.q.workerId && r.epoch === 2 && r.progress.includes('进入 handler 2'));
    await heldWrites.verifyRejected();
    assert.deepEqual(await terminals(sameWorker), []);
    await f.command('finish', sameWorker.id);
    assert.equal((await row(sameWorker, r => r.done)).status, 'done');
    R.check('同一 workerId 重新领取时，epoch 单独阻止旧终态覆盖', true);

    const staleP = await add(), staleT = await add();
    await Promise.all([live(staleP), live(staleT)]);
    const c = spawn(), cId = await c.command('ready');
    heldWrites = holdWrites(f.meta.pool, [
      { id: staleP.id, match: /SET updated_at=clock_timestamp\(\), progress=/ },
      { id: staleT.id, match: /SET updated_at=clock_timestamp\(\), status=CASE/ }
    ]);
    const lateProgress = f.command('report', staleP.id, '不应提交的旧进度');
    await f.command('finish', staleT.id, 'error');
    await heldWrites.issued();
    f.q.stopClaiming();
    await db.query("UPDATE crv_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=ANY($1::text[])", [[staleP.id, staleT.id]]);
    assert.equal(await c.command('resume'), 2);
    for (const j of [staleP, staleT]) await row(j, r => r.workerId === cId && r.epoch === 2 && r.progress.includes('进入 handler 2'));
    await heldWrites.verifyRejected();
    await lateProgress;
    await f.command('finish', staleP.id, 'derive');
    for (const j of [staleP, staleT]) {
      const shared = await f.q.get(j.id);
      assert.equal(shared.status, 'running'); assert(!shared.error);
      assert(!shared.progress.includes('不应提交的旧进度'));
      assert.deepEqual(await terminals(j), []);
      await c.command('finish', j.id);
      await row(j, r => r.done);
    }
    assert(!(await f.q.listJobs()).some(j => j.payload.parentJobId === staleP.id));
    R.check('另一个进程 resume 领取过期任务，旧 epoch 的进度、失败终态和派生均被拒绝', true);

    const batch = [];
    for (let i = 0; i < 5; i++) batch.push(await add());
    for (const j of batch.slice(0, 2)) assert.equal((await live(j)).workerId, cId);
    assert.equal((await f.q.snapshot()).waiting.length, 3);
    const d = spawn(), dId = await d.command('ready');
    assert.equal(await d.command('resume'), 0);
    for (const j of batch.slice(2, 4)) assert.equal((await live(j)).workerId, dId);
    const snap = await f.q.snapshot();
    assert.equal(snap.active, 4); assert.deepEqual(snap.waiting, [{ id: batch[4].id, position: 1 }]);
    assert.equal(await c.command('cancel', batch[4].id), true);
    assert.equal((await f.q.get(batch[4].id)).status, 'canceled');
    assert.equal((await entries(batch[4])).length, 0);
    for (const [i, j] of batch.slice(0, 4).entries()) {
      await (i < 2 ? c : d).command('finish', j.id);
      await row(j, r => r.done);
      assert.equal((await entries(j)).length, 1);
    }
    // 同时放行两个空闲 Worker 争抢一个新任务，而非仅验证固定分配的两批任务。
    const race = await add(), winner = await live(race);
    await (winner.workerId === cId ? c : d).command('finish', race.id);
    await row(race, r => r.done);
    assert.equal((await entries(race)).length, 1);
    assert.equal((await db.query('SELECT max(slots) AS peak FROM aa_entries')).rows[0].peak, 2);
    R.check('双进程竞争、每进程并发上限、共享 FIFO 位置和 pending 取消', true);

    const coop = await add({ cooperative: true });
    await live(coop);
    const cancel = (j, who) => api('POST', '/api/job/cancel', { id: j.id }, who);
    assert.equal((await cancel(coop, 'bob')).status, 403);
    assert.equal((await cancel(coop)).status, 200);
    const stopped = await row(coop, r => r.done);
    assert.equal(stopped.status, 'canceled'); assert(stopped.result.sawCancel && stopped.cancelRequestedAt && !stopped.forced);
    assert.equal((await cancel(coop)).status, 404);
    const stuck = await add(), superseded = await add();
    const running = await live(stuck), old = await live(superseded);
    assert.equal((await cancel(stuck)).status, 200);
    assert(await f.q.abandon(superseded.id, '新提交取代'));
    const forced = await row(stuck, r => r.done);
    assert.equal(forced.status, 'canceled'); assert(forced.forced && forced.progress.at(-1).includes('强制终止'));
    await (old.workerId === cId ? c : d).command('finish', superseded.id, 'derive');
    await (running.workerId === cId ? c : d).command('finish', stuck.id, 'error');
    const abandoned = await f.q.get(superseded.id);
    assert.equal(abandoned.status, 'abandoned'); assert.equal(abandoned.abandonReason, '新提交取代');
    assert.equal((await f.q.get(stuck.id)).status, 'canceled');
    for (const j of [stuck, superseded]) {
      await until(() => terminals(j), rows => rows.length === 1, '唯一终态回调');
      assert(!(await f.q.listJobs()).some(child => child.payload.parentJobId === j.id));
    }
    R.check('跨实例协作取消、看门狗释放槽、抢占、迟到 handler 不覆盖终态', true);

    const parent = await add(), owner = await live(parent);
    const draining = owner.workerId === cId ? c : d;
    await draining.command('stop');
    assert(await f.q.setPayload(parent.id, { jobOwner: 'carol' }));
    await draining.command('finish', parent.id, 'deriveTwice');
    const family = await row(parent, r => r.done);
    assert.equal(family.payload.jobOwner, 'carol'); assert.equal(family.payload.followUpIds.length, 1);
    const child = await row({ id: family.payload.followUpIds[0] }, r => r.done);
    assert.equal(child.payload.parentJobId, parent.id); assert.equal(child.payload.jobOwner, 'carol');
    assert.equal(child.payload.historyRound, family.payload.historyRound);
    assert.notEqual(child.workerId, owner.workerId);
    R.check('排空时完成在跑任务，唯一派生任务由另一副本领取并继承数据库中的轮次和归属', true);
  } finally {
    heldWrites?.restore();
    f?.q.stopClaiming();
    await Promise.all(children.map(p => p.kill()));
    try { await f?.meta.pool.end(); await db?.end(); }
    finally {
      try { if (created) await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); }
      finally { await admin.end(); }
    }
  }
}

async function main() {
  const R = createRunner('c71 active-active PostgreSQL 队列');
  R.begin();
  const config = { deployment: SITE, storage: { metadata: 'postgres', artifacts: 's3' }, queue: QUEUE };
  const env = { ARGUS_SECRET_KEY: 'ab'.repeat(32) };
  assert.deepEqual(validateDeployment({}), { mode: 'standalone' });
  assert(createQueue({}, {}) instanceof InProcessQueue);
  assert.throws(() => createQueue({ driver: 'pg' }, {}), /active-active/);
  assert.throws(() => createQueue({ ...QUEUE, concurrency: 0 }, { siteId: SITE.siteId, pool: {} }, SITE), /queue.concurrency/);
  assert.deepEqual(validateDeployment(config, env), SITE);
  assert.throws(() => validateDeployment({ ...config, deployment: { mode: 'unknown' } }, env), /deployment.mode/);
  assert.throws(() => validateDeployment({ ...config, deployment: { ...SITE, siteId: ' ' } }, env), /siteId/);
  assert.throws(() => validateDeployment({ ...config, storage: { metadata: 'json' } }, env), /storage.metadata/);
  assert.throws(() => validateDeployment({ ...config, queue: { driver: 'redis' } }, env), /queue.driver/);
  assert.throws(() => validateDeployment({ ...config, storage: { metadata: 'postgres', artifacts: 'local' } }, env), /storage.artifacts/);
  assert.throws(() => validateDeployment(config, {}), /ARGUS_SECRET_KEY/);
  R.check('默认单机队列与 AA 必填项校验', true);
  if (!process.env.ARGUS_TEST_PG_URL) R.skipCase('真实 PostgreSQL 双实例', '未设置 ARGUS_TEST_PG_URL');
  else {
    try { await integration(R); }
    catch (e) { R.check('真实 PostgreSQL 双实例', false, e.stack); }
  }
  process.exitCode = R.done() ? 1 : 0;
}

if (process.argv[2] === '--worker') workerMain();
else main().catch(e => { console.error(e); process.exitCode = 1; });
