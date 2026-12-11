// AA-1a。每个 PG schema 属于一个站点（crv_meta 也在此 schema 内）。
'use strict';

async function transaction(pool, fn) {
  const client = await pool.connect();
  let discard;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    try { await client.query('ROLLBACK'); }
    catch (rollbackError) { discard = rollbackError; console.error('[pg] 回滚失败：' + rollbackError.message); }
    throw e;
  } finally { client.release(discard); }
}

async function initActiveActiveSchema(pool, siteId, metaDdl) {
  await transaction(pool, async client => {
    // 两个进程首次启动时，IF NOT EXISTS 本身不能避免 PG 系统目录唯一键竞争。
    // 只在 DDL 事务内串行初始化；领取和心跳使用各自任务的行锁。
    await client.query("SELECT pg_advisory_xact_lock(hashtext(current_schema()::text), hashtext('argus:aa-schema'))");
    await client.query(`CREATE TABLE IF NOT EXISTS crv_queue_schema (
      singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton), version integer NOT NULL, site_id text NOT NULL
    )`);
    await client.query('INSERT INTO crv_queue_schema (version, site_id) VALUES (1, $1) ON CONFLICT (singleton) DO NOTHING', [siteId]);
    const { rows: [schema] } = await client.query('SELECT version, site_id FROM crv_queue_schema WHERE singleton');
    if (schema.version !== 1) throw new Error('不支持的 crv_queue_schema 版本 ' + schema.version + '（需要 1）');
    if (schema.site_id !== siteId) throw new Error('deployment.siteId 与此 PostgreSQL schema 已绑定的站点不一致');
    await client.query(metaDdl);
    await client.query("CREATE UNIQUE INDEX IF NOT EXISTS crv_users_name ON crv_meta ((data->>'username')) WHERE collection='users'");
    await client.query("CREATE INDEX IF NOT EXISTS crv_sessions_user ON crv_meta ((data->>'userId')) WHERE collection='sessions'");
    await client.query(`CREATE TABLE IF NOT EXISTS crv_jobs (
      id text PRIMARY KEY, type text NOT NULL, label text NOT NULL,
      status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','failed','canceled','abandoned')),
      progress jsonb NOT NULL DEFAULT '[]', payload jsonb NOT NULL DEFAULT '{}', details jsonb NOT NULL DEFAULT '{}', mr_identity text,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      started_at timestamptz, finished_at timestamptz, lease_until timestamptz, worker_id text,
      epoch integer NOT NULL DEFAULT 0, attempt integer NOT NULL DEFAULT 0,
      canceled boolean NOT NULL DEFAULT false, cancel_requested_at timestamptz,
      abandoned boolean NOT NULL DEFAULT false, abandon_reason text, forced boolean NOT NULL DEFAULT false, error text,
      CHECK (status <> 'running' OR (worker_id IS NOT NULL AND lease_until IS NOT NULL))
    )`);
    await client.query('CREATE INDEX IF NOT EXISTS crv_jobs_status_created ON crv_jobs (status, created_at, id)');
    await client.query("CREATE INDEX IF NOT EXISTS crv_jobs_lease ON crv_jobs (lease_until) WHERE status = 'running'");
    await client.query('CREATE INDEX IF NOT EXISTS crv_jobs_worker ON crv_jobs (worker_id)');
    await client.query("CREATE INDEX IF NOT EXISTS crv_jobs_review ON crv_jobs ((payload->>'key'))");
    await client.query('CREATE INDEX IF NOT EXISTS crv_jobs_mr ON crv_jobs (mr_identity, created_at)');
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS crv_jobs_followup ON crv_jobs ((payload->>'parentJobId'), type)
      WHERE payload ? 'parentJobId'`);
  });
}

module.exports = { initActiveActiveSchema, transaction };
