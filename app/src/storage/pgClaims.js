// 每一份占位就是对应的 crv_meta 业务记录。owner 隔离接管前的迟到完成、清理和入队。
'use strict';
const { randomUUID } = require('node:crypto');
const { transaction } = require('./pgschema');
const { STALE_MS } = require('../trigger/idem');

function claimError(reason) {
  return Object.assign(new Error('共享幂等记录失败：' + reason), { status: 502 });
}
async function checked(action) {
  try { return await action(); }
  catch (e) { throw e.status === 502 ? e : claimError(e.message); }
}

function hasJobs(row) { return !!(row.jobId || row.jobs?.length); }

async function claim(meta, namespace, id, { rich = false, summary = '' } = {}) {
  const ticket = { namespace, id: String(id), owner: randomUUID() };
  return checked(async () => {
    await meta.ready;
    return transaction(meta.pool, async db => {
      const row = { id: ticket.id, state: 'running', claimOwner: ticket.owner };
      const withTime = "$3::jsonb || jsonb_build_object('at',clock_timestamp())";
      if (namespace === 'webhookSeen') Object.assign(row, { rich, paramsSummary: String(summary).slice(0, 200) });
      // 竞争者在主键上仲裁。若另一事务恰在 DELETE，重新尝试 INSERT。
      for (;;) {
        const inserted = await db.query(`INSERT INTO crv_meta VALUES ($1,$2,${withTime}) ON CONFLICT (collection,id) DO NOTHING`,
          [namespace, ticket.id, row]);
        if (inserted.rowCount) return { claimed: true, ticket };
        const { rows: [old] } = await db.query('SELECT data,clock_timestamp() AS now FROM crv_meta WHERE collection=$1 AND id=$2 FOR UPDATE', [namespace, ticket.id]);
        if (!old) continue;
        const seen = old.data;
        const stale = seen.state === 'running' && old.now - Date.parse(seen.at) >= STALE_MS;
        if (hasJobs(seen) || seen.publication === 'pending' || (!stale && !(rich && !seen.rich))) return { dup: true, seen };
        if (namespace === 'externalSeen' && !seen.claimOwner) {
          // AA-1a 没有把外部 idem 放入任务 payload，无法区分「未入队」和「已入队但未写回 jobId」。
          throw claimError('旧 externalSeen 记录 ' + ticket.id + ' 缺少 jobId，请先核对原任务后再恢复投递');
        }
        // AA-1a 崩溃可能只留下 running，任务却已经提交。升级后从持久化成员恢复收据。
        if (namespace === 'webhookSeen' && seen.state === 'running' && !seen.claimOwner) {
          const prior = await db.query(`SELECT id,type,payload FROM crv_jobs WHERE payload->>'webhookEvent'=$1
            AND NOT (payload ? 'parentJobId') ORDER BY created_at,id`, [ticket.id]);
          if (prior.rowCount) {
            const job = prior.rows.at(-1);
            Object.assign(seen, membership(job), interrupted(seen), {
              jobs: prior.rows.map(j => ({ id: j.id, type: j.type, key: j.payload.key })) });
            await db.query('UPDATE crv_meta SET data=$3 WHERE collection=$1 AND id=$2', [namespace, ticket.id, seen]);
            return { dup: true, seen };
          }
        }
        await db.query(`UPDATE crv_meta SET data=${withTime} WHERE collection=$1 AND id=$2`, [namespace, ticket.id, row]);
        return { claimed: true, ticket };
      }
    });
  });
}

function membership(job) {
  const p = job.payload;
  return { jobId: job.id, key: p.key, round: p.historyRound, headSha: p.headSha, instanceId: p.mr?.instanceId,
    projectId: p.mr?.projectId, iid: p.mr?.iid };
}

function interrupted(event) {
  const failure = { type: 'submission', error: '提交中断，未能确认本轮计划的全部成员' };
  return { state: 'done', failures: [...(event.failures || []), failure] };
}

async function previousExternal(meta, id) {
  const seen = await checked(() => meta.get('externalSeen', String(id)));
  return seen?.jobId && seen.state !== 'running' ? seen : null;
}

// 脚本/REST/MCP 的 done 和 webhook 的当前成员，均与 crv_jobs INSERT 同事务提交。
async function registerJob(db, ticket, job) {
  const { namespace, id, owner } = ticket, p = job.payload;
  const part = { type: job.type, id: job.id, key: p.key };
  const external = namespace === 'externalSeen';
  const patch = external ? { state: 'done', jobId: job.id, key: p.key } : membership(job);
  const changed = await checked(() => db.query(`UPDATE crv_meta SET data=(CASE WHEN $5::boolean THEN data - 'claimOwner'
    ELSE jsonb_set(data, '{jobs}', coalesce(data->'jobs','[]'::jsonb) || $6::jsonb) END) || $4::jsonb ||
    jsonb_build_object('at',clock_timestamp())
    WHERE collection=$1 AND id=$2 AND data->>'claimOwner'=$3`, [namespace, id, owner, patch, external, JSON.stringify([part])]));
  if (!changed.rowCount) throw claimError('占位已被接管，任务未入队');
}

async function complete(meta, ticket, data) {
  const { namespace, id, owner } = ticket;
  const r = await checked(() => meta.pool.query(`UPDATE crv_meta SET data=(data - 'claimOwner') || $4::jsonb
    WHERE collection=$1 AND id=$2 AND data->>'claimOwner'=$3`, [namespace, id, owner, data]));
  if (!r.rowCount) throw claimError('占位已被接管，无法提交旧结果');
}

// merge 事件的报告索引与收据同事务可见。事务失败时仍能重投，报告正文沿用既有归档位置。
async function archive(meta, ticket, prepareEntry) {
  return checked(() => transaction(meta.pool, async db => {
    const args = [ticket.namespace, ticket.id, ticket.owner];
    const r = await db.query("SELECT id FROM crv_meta WHERE collection=$1 AND id=$2 AND data->>'claimOwner'=$3 FOR UPDATE", args);
    if (!r.rowCount) throw claimError('占位已被接管，无法归档旧结果');
    const entry = await prepareEntry();
    await db.query("INSERT INTO crv_meta VALUES ('reports',$1,$2)", [entry.id, entry]);
    await db.query(`UPDATE crv_meta SET data=(data - 'claimOwner') || $3::jsonb || jsonb_build_object('at',clock_timestamp())
      WHERE collection=$1 AND id=$2`, [ticket.namespace, ticket.id, { state: 'done', archivedReport: entry.id, key: entry.key }]);
    return entry;
  }));
}

// 在发布锁内、首个远端写入之前，一起冻结占位并保存可补发的正文和摘要。
async function publishing(meta, ticket, pending) {
  const { key, digest, instanceId, projectId, iid } = pending;
  return checked(() => transaction(meta.pool, async db => {
    const r = await db.query(`UPDATE crv_meta SET data=data || $4::jsonb
      WHERE collection=$1 AND id=$2 AND data->>'claimOwner'=$3`, [ticket.namespace, ticket.id, ticket.owner,
      { publication: 'pending', key, digest, instanceId, projectId, iid }]);
    if (!r.rowCount) throw claimError('占位已被接管，无法发布旧结果');
    await db.query(`INSERT INTO crv_meta VALUES ('mrPublication',$1,$2)
      ON CONFLICT (collection,id) DO UPDATE SET data=excluded.data`, [pending.id, pending]);
  }));
}

async function release(meta, ticket, diagnosticPublished = false) {
  const args = [ticket.namespace, ticket.id, ticket.owner];
  // 失败时只能撤销自己的空占位。已有任务的轮次交给收尾回调，发布结果不确定时保留去重记录。
  return checked(() => transaction(meta.pool, async db => {
    const { rows: [r] } = await db.query(`SELECT data FROM crv_meta WHERE collection=$1 AND id=$2 AND data->>'claimOwner'=$3 FOR UPDATE`, args);
    if (!r) return;
    if (hasJobs(r.data) || (!diagnosticPublished && r.data.publication === 'pending')) {
      await db.query(`UPDATE crv_meta SET data=(data - 'claimOwner') || $3::jsonb
        WHERE collection=$1 AND id=$2`, [ticket.namespace, ticket.id, hasJobs(r.data) ? interrupted(r.data) : { state: 'done' }]);
      return r.data.jobId;
    } else await db.query('DELETE FROM crv_meta WHERE collection=$1 AND id=$2', args.slice(0, 2));
  }));
}

// 已建任务但处理进程没来得及封定成员：等待最后一次入队的期限，然后封定已有成员。
async function recoverRegistration(meta, id) {
  return checked(() => transaction(meta.pool, async db => {
    const { rows: [r] } = await db.query(`SELECT data,clock_timestamp() AS now FROM crv_meta
      WHERE collection='webhookSeen' AND id=$1 FOR UPDATE`, [id]);
    if (!r || r.data.state !== 'running' || !hasJobs(r.data)) return { event: r?.data };
    const wait = Date.parse(r.data.at) + STALE_MS - r.now.getTime();
    if (wait > 0) return { wait };
    const { rows: [sealed] } = await db.query(`UPDATE crv_meta SET data=(data - 'claimOwner') || $2::jsonb
      WHERE collection='webhookSeen' AND id=$1 RETURNING data`, [id, interrupted(r.data)]);
    return { event: sealed.data };
  }));
}

module.exports = { claim, registerJob, complete, archive, publishing, release, recoverRegistration, previousExternal };
