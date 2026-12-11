// PostgreSQL 是任务的唯一事实源。本地只持有正在本进程执行的尝试及尚待刷出的进度。
'use strict';
const crypto = require('node:crypto');
const os = require('node:os');
const { performance } = require('node:perf_hooks');
const { isDeepStrictEqual } = require('node:util');
const { transaction } = require('../storage/pgschema');
const { appendProgress, JOB_TTL_MS, CANCEL_GRACE_MS, PROGRESS_CAP, TERMINAL_STATUSES } = require('./inqueue');
const { withJobLease, currentJobLease } = require('./execution');
const { makeRunId } = require('../core/taskstate');
const identity = require('../gitlab/identity');

const OWNED = `id=$1 AND worker_id=$2 AND epoch=$3 AND status='running' AND lease_until > clock_timestamp()`;
const LIVE = `(status='pending' OR (status='running' AND lease_until > clock_timestamp()))`;
const READ_JOB = '*, lease_until <= clock_timestamp() AS lease_expired';
const CONTROL = `canceled, cancel_requested_at,
  extract(epoch FROM (clock_timestamp() - cancel_requested_at)) * 1000 AS cancel_age_ms`;
const FORCED_MESSAGE = '已强制终止：任务卡在单次调用里没有响应取消，已释放并发槽（已生成的部分保留）';

function duration(value, fallback, name) {
  const ms = Number(value ?? fallback);
  if (!Number.isInteger(ms) || ms < 1 || ms > 2147483647) throw new Error('queue.pg.' + name + ' 必须是正整数毫秒');
  return ms;
}

function toJob(r) {
  if (!r) return null;
  return {
    ...r.details, id: r.id, type: r.type, label: r.label, status: r.status, payload: r.payload, progress: r.progress,
    createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
    startedAt: r.started_at?.toISOString(), finishedAt: r.finished_at?.toISOString(),
    canceled: r.canceled, cancelRequestedAt: r.cancel_requested_at?.toISOString(), abandoned: r.abandoned,
    abandonReason: r.abandon_reason, forced: r.forced, error: r.error, done: TERMINAL_STATUSES.includes(r.status),
    workerId: r.worker_id, epoch: r.epoch, attempt: r.attempt, leaseUntil: r.lease_until?.toISOString(),
    leaseExpired: r.lease_expired === true
  };
}

function detailsOf(job) {
  const { result, partial, failureSummary, failedPaths, concurrency } = job;
  return JSON.stringify({ result, partial, failureSummary, failedPaths, concurrency });
}

// 只合并本 handler 实际改过的字段，避免覆盖另一副本补写的 jobOwner 或已提交的子任务。
function payloadChanges(run) {
  const current = run.job.payload;
  const patch = {};
  const removed = Object.keys(run.savedPayload).filter(k => !Object.hasOwn(current, k));
  for (const k of removed) delete run.savedPayload[k];
  for (const [k, value] of Object.entries(current)) {
    if (isDeepStrictEqual(value, run.savedPayload[k])) continue;
    patch[k] = value;
    run.savedPayload[k] = structuredClone(value);
  }
  return [JSON.stringify(patch), removed];
}

class PgQueue {
  constructor(meta, { siteId, concurrency = 2, leaseMs, heartbeatMs, pollMs, progressFlushMs, cancelGraceMs } = {}) {
    if (!siteId || meta?.siteId !== siteId || !meta.pool) throw new Error('PG 队列需要同一 deployment.siteId 的 PostgresRepo');
    this.pool = meta.pool;
    this.ready = meta.ready;
    this.workerId = (process.env.POD_UID || os.hostname()) + '/' + crypto.randomUUID();
    if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error('queue.concurrency 必须为正整数');
    this.concurrency = concurrency;
    this.leaseMs = duration(leaseMs, 90000, 'leaseMs');
    this.heartbeatMs = duration(heartbeatMs, 15000, 'heartbeatMs');
    if (this.heartbeatMs >= this.leaseMs) throw new Error('queue.pg.heartbeatMs 必须小于 leaseMs');
    this.pollMs = duration(pollMs, 500, 'pollMs');
    this.progressFlushMs = duration(progressFlushMs, 1000, 'progressFlushMs');
    this.cancelGraceMs = duration(cancelGraceMs, CANCEL_GRACE_MS, 'cancelGraceMs');
    this.handlers = new Map();
    this.runs = new Map();
    this.stopped = false;
  }

  on(type, handler) { this.handlers.set(type, handler); }

  async enqueue(type, payload = {}, label, claim) {
    await this.ready;
    payload ||= {};
    const mr = identity.historyIdentity(payload.mr, payload.storeRepo);
    const mrId = mr && identity.mrIdentityOf(mr);
    if (mr && !payload.historyRound) {
      // 同 SHA 的互补任务沿用轮次。停过、租约过期、已包含同类型任务的轮次不接收新成员。
      const { rows: [sibling] } = await this.pool.query(`SELECT payload->>'historyRound' AS round,
          payload->>'historyStartedAt' AS started FROM crv_jobs j WHERE mr_identity=$1
          AND coalesce(payload->>'headSha','')=$2 AND ($3::boolean OR (payload->>'key'=$4 AND $4<>''))
          AND ${LIVE} AND NOT canceled AND payload ? 'historyRound'
          AND NOT EXISTS (SELECT 1 FROM crv_jobs s WHERE s.mr_identity=j.mr_identity AND s.type=$5
            AND s.payload->>'historyRound'=j.payload->>'historyRound')
          ORDER BY created_at DESC, id DESC LIMIT 1`, [mrId, payload.headSha || '', !!mr.instanceId, payload.key || '', type]);
      payload.historyRound = sibling?.round || makeRunId('review');
      if (sibling?.started) payload.historyStartedAt = sibling.started;
    }
    const job = await this._command(async db => {
      const inserted = await this._insert(db, type, payload, label);
      if (claim) await require('../storage/pgClaims').registerJob(db, claim, inserted);
      return inserted;
    }, !!claim);
    // trigger 会用入队时的同一 payload 记录轮次快照。
    if (job.payload.historyStartedAt) payload.historyStartedAt = job.payload.historyStartedAt;
    return job;
  }

  async _insert(db, type, payload, label) {
    const mr = identity.historyIdentity(payload.mr, payload.storeRepo);
    const { rows: [row] } = await db.query(`INSERT INTO crv_jobs (id,type,label,payload,mr_identity)
      SELECT $1,$2,$3,CASE WHEN p ? 'historyRound' AND coalesce(p->>'historyStartedAt','')=''
        THEN p || jsonb_build_object('historyStartedAt',to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
        ELSE p END,$5 FROM (VALUES ($4::jsonb)) AS input(p) RETURNING *`,
    [crypto.randomBytes(6).toString('hex'), type, label || type, JSON.stringify(payload), mr && identity.mrIdentityOf(mr)]);
    return toJob(row);
  }

  async enqueueFollowUp(parent, type, payload, label) {
    const run = this.runs.get(parent.id);
    if (run?.job !== parent || !this._owns(run)) return null;
    const child = await transaction(this.pool, async db => {
      const args = run.token;
      const { rows: [owner] } = await db.query(`SELECT payload FROM crv_jobs WHERE ${OWNED} AND NOT canceled FOR UPDATE`, args);
      if (!owner) return null;
      // 同一父任务接管后可能再次走到派生点，复用已经提交的那一棒。
      const { rows: [old] } = await db.query(`SELECT ${READ_JOB} FROM crv_jobs
        WHERE payload ? 'parentJobId' AND payload->>'parentJobId'=$1 AND type=$2`, [parent.id, type]);
      if (old) return toJob(old);
      const child = await this._insert(db, type, { ...payload, jobOwner: owner.payload.jobOwner }, label);
      const ids = [...(owner.payload.followUpIds || []), child.id];
      const changed = await db.query(`UPDATE crv_jobs SET payload=jsonb_set(payload,'{followUpIds}',$4::jsonb),
        updated_at=clock_timestamp() WHERE ${OWNED} AND NOT canceled`, [...args, JSON.stringify(ids)]);
      if (!changed.rowCount || !this._owns(run)) throw new Error('派生任务提交前父任务租约已失效');
      return child;
    });
    if (child) {
      const ids = [...new Set([...(parent.payload.followUpIds || []), child.id])];
      parent.payload.followUpIds = ids;
      run.savedPayload.followUpIds = ids.slice(); // 父子关系已经在同一事务提交
    }
    return child;
  }

  async setPayload(id, patch) {
    if (!patch) return false;
    const { rows: [r] } = await this._command(db => db.query(`UPDATE crv_jobs SET payload=payload || $2::jsonb,
      updated_at=clock_timestamp() WHERE id=$1 RETURNING worker_id, epoch`, [id, JSON.stringify(patch)]));
    const run = this.runs.get(id);
    if (run && r?.worker_id === this.workerId && r.epoch === run.job.epoch) {
      Object.assign(run.job.payload, patch);
      Object.assign(run.savedPayload, structuredClone(patch));
    }
    return !!r;
  }

  // HTTP 管理操作可在任意副本执行。handler 内发出的同名操作仍须持有原任务的有效世代。
  async _command(action, atomic = false) {
    await this.ready;
    const origin = currentJobLease();
    if (!origin) return atomic ? transaction(this.pool, action) : action(this.pool);
    origin.check(true);
    return transaction(this.pool, async db => {
      const owned = await db.query(`SELECT id FROM crv_jobs WHERE ${OWNED} AND NOT canceled FOR UPDATE`, origin.token);
      if (!owned.rowCount) throw new Error('任务执行租约已失效或已请求取消');
      const result = await action(db);
      origin.check(true);
      return result;
    });
  }

  async get(id) {
    await this.ready;
    const { rows } = await this.pool.query(`SELECT ${READ_JOB} FROM crv_jobs WHERE id=$1`, [id]);
    return toJob(rows[0]);
  }

  async listJobs() {
    await this.ready;
    const r = await this.pool.query(`SELECT ${READ_JOB} FROM crv_jobs ORDER BY created_at, id`);
    return r.rows.map(toJob);
  }

  async listByKey(key, { activeOnly } = {}) {
    await this.ready;
    const filter = activeOnly ? ' AND NOT canceled AND ' + LIVE : '';
    const r = await this.pool.query(`SELECT ${READ_JOB} FROM crv_jobs WHERE payload->>'key'=$1${filter}
      ORDER BY created_at DESC, id DESC`, [key]);
    return r.rows.map(toJob);
  }

  reviewJobsByKey(key) { return this.listByKey(key); }
  terminalIsPersisted(job) { return TERMINAL_STATUSES.includes(job.status); }

  async listActiveOfMr(mrId) {
    if (!mrId) return [];
    await this.ready;
    const { rows } = await this.pool.query(`SELECT id, mr_identity FROM crv_jobs WHERE mr_identity IS NOT NULL AND NOT canceled AND ${LIVE}`);
    return rows.filter(r => identity.mrMatches(mrId, identity.parseRepoId(r.mr_identity))).map(r => r.id);
  }

  async snapshot(jobs) {
    await this.ready;
    // history 传入本次 listJobs 的有序快照，排队位置与历史成员来自同一次读取。
    const rows = jobs || (await this.pool.query(`SELECT id,status FROM crv_jobs WHERE ${LIVE} ORDER BY created_at,id`)).rows;
    return { concurrency: this.concurrency, active: rows.filter(j => j.status === 'running' && !j.leaseExpired).length,
      waiting: rows.filter(j => j.status === 'pending').map((j, i) => ({ id: j.id, position: i + 1 })) };
  }

  _notify(job) {
    // 包括由 checkpoint 定时器触发的看门狗。发布读取已提交终态，独立于刚刚结束的执行上下文。
    if (this.onTerminal) withJobLease(null, () => Promise.resolve().then(() => this.onTerminal(job))
      .catch(e => console.error('[pg-queue] 发布任务结果失败：' + e.message)));
  }

  async cancel(id) {
    // 取消意图不属于某台执行器。与首次领取串行；若已被领取，保留原世代温和收尾。
    const { rows: [r] } = await this._command(db => db.query(`UPDATE crv_jobs SET canceled=true,
      cancel_requested_at=coalesce(cancel_requested_at,clock_timestamp()), updated_at=clock_timestamp(),
      status=CASE WHEN status='pending' THEN 'canceled' ELSE status END,
      finished_at=CASE WHEN status='pending' THEN clock_timestamp() ELSE finished_at END
      WHERE id=$1 AND status IN ('pending','running') RETURNING *, ${CONTROL}`, [id]));
    if (!r) return false;
    if (r.status === 'canceled') this._notify(toJob(r));
    else {
      const run = this.runs.get(id);
      if (run && r.worker_id === this.workerId && run.job.epoch === r.epoch) this._observe(run, r);
    }
    return true;
  }

  async abandon(id, reason) {
    const why = String(reason || '').slice(0, 200);
    const line = '已放弃：' + (why || '停止超时未退出，已由新一轮取代') + '（已生成的部分保留）';
    const { rows: [r] } = await this._command(db => db.query(`UPDATE crv_jobs SET status='abandoned', abandoned=true,
      abandon_reason=$2, canceled=(status='running'), forced=(status='running'), lease_until=NULL,
      updated_at=clock_timestamp(), finished_at=clock_timestamp(),
      progress=CASE WHEN status='pending' THEN progress ELSE
        (CASE WHEN jsonb_array_length(progress)>=$4 THEN progress - 1 ELSE progress END) || jsonb_build_array($3::text) END
      WHERE id=$1 AND status IN ('running','pending') RETURNING *`, [id, why, line, PROGRESS_CAP]));
    if (!r) return false;
    const run = this.runs.get(id);
    if (run && r.worker_id === this.workerId && run.job.epoch === r.epoch) this._release(run, true);
    this._notify(toJob(r));
    return true;
  }

  async resume() {
    if (this.starting) return this.starting;
    this.starting = this._start();
    return this.starting;
  }

  async _start() {
    await this.ready;
    await this.pool.query(`DELETE FROM crv_jobs WHERE status=ANY($1::text[])
      AND updated_at < now() - $2 * interval '1 millisecond'`, [TERMINAL_STATUSES, JOB_TTL_MS]);
    if (this.stopped) return 0;
    // 第一次轮询也只走原子领取。启动失败交给 server，后续短暂断连在下一轮重试。
    const resumed = await this._poll();
    if (!this.stopped) this.timer = setInterval(() => {
      if (!this.polling) this._poll().catch(e => console.error('[pg-queue] 轮询失败：' + e.message));
    }, this.pollMs).unref();
    return resumed;
  }

  _poll() {
    if (!this.polling) this.polling = this._fill().finally(() => { this.polling = null; });
    return this.polling;
  }

  async _fill() {
    const active = [...this.runs.values()];
    if (active.length) {
      const { rows } = await this.pool.query(`SELECT id, epoch, ${CONTROL} FROM crv_jobs
        WHERE id=ANY($1::text[]) AND worker_id=$2 AND status='running' AND lease_until > clock_timestamp()`,
      [active.map(r => r.job.id), this.workerId]);
      const byId = new Map(rows.map(r => [r.id, r]));
      for (const run of active) {
        const row = byId.get(run.job.id);
        if (row?.epoch === run.job.epoch) this._observe(run, row);
        else this._release(run, true);
      }
    }
    let resumed = 0;
    const slots = this.concurrency - this.runs.size;
    for (let i = 0; i < slots && !this.stopped; i++) {
      const since = performance.now();
      // 单条语句 = 一个事务；pool.query 返回时已提交，handler 从不在行锁内执行。
      const { rows: [r] } = await this.pool.query(`WITH candidate AS (
        SELECT id FROM crv_jobs WHERE status='pending' OR (status='running' AND lease_until <= clock_timestamp())
        ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
      ) UPDATE crv_jobs j SET status='running', worker_id=$1, epoch=epoch+1, attempt=attempt+1,
        started_at=coalesce(started_at,clock_timestamp()), updated_at=clock_timestamp(),
        lease_until=clock_timestamp() + $2 * interval '1 millisecond'
        FROM candidate WHERE j.id=candidate.id RETURNING j.*`, [this.workerId, this.leaseMs]);
      if (!r) break;
      if (this.stopped) {
        await this.pool.query(`UPDATE crv_jobs SET lease_until=clock_timestamp() WHERE ${OWNED}`, [r.id, this.workerId, r.epoch]);
        break;
      }
      if (r.attempt > 1) resumed++;
      this._execute(toJob(r), since);
    }
    return resumed;
  }

  _owns(run) {
    if (this.runs.get(run.job.id) !== run) return false;
    if (performance.now() < run.deadline) return true;
    this._release(run, true);
    return false;
  }

  _release(run, lost) {
    if (this.runs.get(run.job.id) !== run) return;
    this.runs.delete(run.job.id);
    if (this.stopped && !this.runs.size) clearInterval(this.timer);
    if (lost) { run.job.canceled = true; run.job.forced = true; run.abort.abort(); }
    clearTimeout(run.expiry);
    clearTimeout(run.heartbeat);
    clearTimeout(run.progressTimer);
    clearTimeout(run.watchdog);
    run.resolve();
  }

  _leaseTimers(run, since) {
    // 用发起 SQL 前的单调时刻计算本地安全期限，避免时钟偏差或慢应答延长本地写权。
    run.deadline = since + this.leaseMs;
    clearTimeout(run.expiry);
    run.expiry = setTimeout(() => this._release(run, true), Math.max(0, run.deadline - performance.now())).unref();
    run.heartbeat = setTimeout(() => this._renew(run).catch(e => {
      this._release(run, true);
      console.error('[pg-queue] 续租失败，停止本次执行：' + e.message);
    }), this.heartbeatMs).unref();
  }

  async _renew(run) {
    if (!this._owns(run)) return;
    const since = performance.now();
    const { rows: [r] } = await this.pool.query(`UPDATE crv_jobs
      SET lease_until=clock_timestamp() + $4 * interval '1 millisecond' WHERE ${OWNED} RETURNING ${CONTROL}`,
    [...run.token, this.leaseMs]);
    if (!r || !this._owns(run)) { this._release(run, true); return; }
    this._leaseTimers(run, since);
    this._observe(run, r);
  }

  _observe(run, r) {
    if (!r.canceled || !this._owns(run)) return;
    run.job.canceled = true;
    run.job.cancelRequestedAt = r.cancel_requested_at.toISOString();
    if (!run.watchdog && !run.finishing) {
      run.watchdog = setTimeout(() => this._finish(run, 'canceled', true),
        Math.max(0, this.cancelGraceMs - Number(r.cancel_age_ms))).unref();
    }
  }

  _execute(job, since) {
    const previous = this.runs.get(job.id);
    if (previous) this._release(previous, true);
    const token = Object.freeze([job.id, this.workerId, job.epoch]);
    const run = { job, token, abort: new AbortController(), savedPayload: structuredClone(job.payload),
      writes: Promise.resolve(), lastFlush: -Infinity };
    run.done = new Promise(resolve => { run.resolve = resolve; });
    this.runs.set(job.id, run);
    this._leaseTimers(run, since);
    if (!this._owns(run)) return;
    if (job.canceled) { this._finish(run, 'canceled', true); return; } // 已取消的崩溃任务不再进入 handler
    const check = startingCall => {
      if (!this._owns(run) || run.finishing) throw new Error('任务执行租约已失效');
      if (startingCall && job.canceled) throw new Error('任务已请求取消');
    };
    const ctx = { report: line => this.report(job, line), touch: () => this._checkpoint(run),
      isCanceled: () => !this._owns(run) || job.canceled, resumed: job.attempt > 1, signal: run.abort.signal };
    withJobLease({ token, check }, async () => {
      if (ctx.resumed) ctx.report('执行租约已过期，任务续跑');
      const handler = this.handlers.get(job.type);
      if (!handler) throw new Error('没有注册的任务类型：' + job.type);
      await handler(job, ctx);
    }).then(() => this._finish(run, 'done'), e => {
      job.error = e.message || String(e);
      return this._finish(run, 'failed');
    }).catch(e => { this._release(run, true); console.error('[pg-queue] 执行失败：' + e.message); });
  }

  // 同一尝试的首条进度、checkpoint 和终态按调用顺序提交；心跳有独立的连接请求和定时器。
  _write(run, assignments, values, returning = CONTROL) {
    run.writes = run.writes.then(async () => {
      if (!this._owns(run)) return null;
      const { rows: [r] } = await this.pool.query(`UPDATE crv_jobs SET updated_at=clock_timestamp(), ${assignments}
        WHERE ${OWNED} RETURNING ${returning}`, [...run.token, ...values]);
      if (!r) this._release(run, true);
      else if (returning === CONTROL) this._observe(run, r);
      return r;
    }).catch(e => { this._release(run, true); console.error('[pg-queue] 持久化失败：' + e.message); return null; });
    return run.writes;
  }

  report(job, line) {
    const run = this.runs.get(job.id);
    if (run?.job !== job || run.finishing || !this._owns(run)) return;
    appendProgress(job, line);
    run.dirtyProgress = true;
    return this._flushProgress(run);
  }

  _flushProgress(run) {
    if (!run.dirtyProgress || run.flushing || run.progressTimer || run.finishing || !this._owns(run)) return;
    const delay = run.lastFlush + this.progressFlushMs - performance.now();
    if (delay > 0) {
      run.progressTimer = setTimeout(() => { run.progressTimer = null; this._flushProgress(run); }, delay).unref();
      return;
    }
    run.flushing = true;
    run.dirtyProgress = false;
    return this._write(run, 'progress=$4::jsonb', [JSON.stringify(run.job.progress)]).then(() => {
      run.lastFlush = performance.now();
      run.flushing = false;
      this._flushProgress(run);
    });
  }

  _checkpoint(run) {
    if (run.finishing || !this._owns(run)) return;
    const [patch, removed] = payloadChanges(run);
    if (patch === '{}' && !removed.length) return this._write(run, 'details=$4::jsonb', [detailsOf(run.job)]);
    return this._write(run, 'payload=(payload - $5::text[]) || $4::jsonb, details=$6::jsonb',
      [patch, removed, detailsOf(run.job)]);
  }

  async _finish(run, status, forced = false) {
    if (run.finishing || !this._owns(run)) return;
    run.finishing = true;
    clearTimeout(run.progressTimer);
    const job = run.job;
    if (forced) appendProgress(job, FORCED_MESSAGE);
    try {
      const r = await this._write(run, `status=CASE WHEN canceled THEN 'canceled' ELSE $4 END, forced=$5,
        progress=$6::jsonb, payload=(payload - $8::text[]) || $7::jsonb, details=$9::jsonb, error=$10,
        finished_at=clock_timestamp(), lease_until=NULL`,
      [status, forced, JSON.stringify(job.progress), ...payloadChanges(run), detailsOf(job), job.error || null], '*');
      if (r) this._notify(toJob(r));
    } catch (e) {
      console.error('[pg-queue] 提交终态失败：' + e.message);
    } finally { this._release(run, forced); }
  }

  stopClaiming() {
    this.stopped = true;
    if (!this.runs.size) clearInterval(this.timer); // 排空期间继续观察跨实例取消/抢占
  }

  async drain() {
    this.stopClaiming();
    await this.polling;
    await Promise.all([...this.runs.values()].map(r => r.done));
  }
}

module.exports = { PgQueue };
