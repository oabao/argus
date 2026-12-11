// 长时间的收尾/发布使用专门的连接池。等待同一 key 时归还连接，业务查询和队列心跳使用原池。
'use strict';
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');

const SLOTS = 4;
const LOCK_KEY = "hashtext(current_schema()::text), hashtext('argus:' || $1)";
const BUSY = Symbol('busy');

class PgLocks {
  constructor(Pool, config) {
    this.Pool = Pool;
    this.config = config;
    this.groups = new Map();
  }

  groupFor(namespace) {
    // 收尾内部会进入 publication。内外层分池，两个并发收尾都能继续发布。
    const name = namespace === 'publication' ? 'publication' : 'work';
    if (!this.groups.has(name)) {
      const pool = new this.Pool({ ...this.config, max: SLOTS, connectionTimeoutMillis: 2000, query_timeout: 2000 });
      pool.on('error', e => console.error('[pg-lock] 空闲连接断开：' + e.message));
      this.groups.set(name, { pool, inUse: 0 });
    }
    return this.groups.get(name);
  }

  async tryRun(pool, key, until, action) {
    const client = await pool.connect();
    let discard, mayHold = false;
    const lost = e => { discard = e; console.error('[pg-lock] 持锁连接断开：' + e.message); };
    client.on('error', lost);
    try {
      const remaining = Math.ceil(until - performance.now());
      if (remaining <= 0) return BUSY;
      mayHold = true;
      let lock;
      try {
        lock = await client.query({ text: 'SELECT pg_try_advisory_lock(' + LOCK_KEY + ') AS held',
          values: [key], query_timeout: Math.min(2000, remaining) });
      } catch (e) {
        if (performance.now() >= until) return BUSY; // 超时连接在 finally 销毁。
        throw e;
      }
      mayHold = lock.rows[0].held;
      if (!mayHold) return BUSY;
      try {
        if (performance.now() >= until) return BUSY;
        const value = await action();
        if (discard) throw discard;
        return value;
      } finally {
        const unlock = await client.query('SELECT pg_advisory_unlock(' + LOCK_KEY + ') AS ok', [key]);
        if (!unlock.rows[0].ok) throw new Error('评审锁归属丢失：' + key);
        mayHold = false;
      }
    } finally {
      client.removeListener('error', lost);
      client.release(discard || mayHold); // SQL 状态未知时销毁物理连接，业务异常正常解锁后可复用。
    }
  }

  async run(namespace, key, action, waitMs = 30000) {
    const group = this.groupFor(namespace);
    const until = performance.now() + waitMs;
    do {
      // 在第一个 await 前预留本地名额，等待者既不占连接，也不进入 pg.Pool 的等待队列。
      if (group.inUse < SLOTS) {
        group.inUse++;
        try {
          const result = await this.tryRun(group.pool, namespace + ':' + key, until, action);
          if (result !== BUSY) return result;
        } finally { group.inUse--; }
      }
      await delay(Math.min(40, Math.max(0, until - performance.now())));
    } while (performance.now() < until);
    throw Object.assign(new Error('等待 PostgreSQL 锁超时：' + namespace + '/' + key), { status: 503 });
  }

  close() { return Promise.all([...this.groups.values()].map(g => g.pool.end())); }
}

module.exports = { PgLocks };
