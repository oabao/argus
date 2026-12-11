// AA 的身份事务。users 的所有管理操作和首次迁移共用同一个短事务锁。
'use strict';
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { transaction } = require('../storage/pgschema');
const { LOGIN_MAX_FAILS, LOGIN_LOCK_MS, LOGIN_LOCK_MSG } = require('./auth');

const digest = value => createHash('sha256').update(value).digest('hex');
const USERS_LOCK = "SELECT pg_advisory_xact_lock(hashtext(current_schema()::text), hashtext('argus:users'))";
const EXISTS = "SELECT 1 FROM crv_meta WHERE collection='users' LIMIT 1";

async function insertSession(db, session) {
  await db.query(`INSERT INTO crv_meta VALUES ('sessions',$1,jsonb_build_object('id',$1::text,
    'userId',$2::text,'createdAt',now(),'expiresAt',now() + interval '168 hours'))`,
  ['sha256:' + digest(session.token), session.userId]);
}

class PgAuthStore {
  constructor(meta, siteId) {
    if (!siteId || meta?.siteId !== siteId || !meta.pool) throw new Error('共享身份需要同站点的 PostgreSQL 元数据');
    this.meta = meta;
    this.pool = meta.pool;
  }

  async initialize(usersFile, configuredOwner) {
    await this.meta.ready;
    await transaction(this.pool, async db => {
      await db.query(USERS_LOCK);
      await db.query("DELETE FROM crv_meta WHERE collection='sessions' AND (data->>'expiresAt')::timestamptz <= now()");
      if ((await db.query("SELECT 1 FROM crv_meta WHERE collection='migrations' AND id='users.json'")).rowCount) return;
      let users = [], source = 'postgres';
      if (!(await db.query(EXISTS)).rowCount) {
        try {
          users = JSON.parse(fs.readFileSync(usersFile, 'utf8')).users;
          if (!Array.isArray(users)) throw new Error('users 字段必须是数组');
          source = 'users.json';
        } catch (e) {
          if (e.code !== 'ENOENT') throw new Error('AA 用户迁移失败，无法读取 users.json：' + e.message);
          const seed = configuredOwner();
          if (!seed) return; // 空副本不能抢先消耗另一个副本的迁移机会。
          users = [seed];
          source = 'auth.owner';
        }
        for (const u of users) {
          if (!u?.id || !u.username || !u.salt || !u.passHash || !u.role) throw new Error('users.json 中的账号缺少身份或口令字段');
          await db.query("INSERT INTO crv_meta VALUES ('users',$1,$2)", [u.id, u]);
        }
      }
      await db.query("INSERT INTO crv_meta VALUES ('migrations','users.json',$1)",
        [{ id: 'users.json', source, count: users.length, at: new Date().toISOString() }]);
    });
  }

  async hasUsers() { return !!(await this.pool.query(EXISTS)).rowCount; }

  edit(plan) {
    return transaction(this.pool, async db => {
      await db.query(USERS_LOCK);
      const { rows } = await db.query("SELECT data FROM crv_meta WHERE collection='users'");
      const { user, session, remove, revoke, result } = plan(rows.map(r => r.data));
      if (!user) return result;
      if (remove) await db.query("DELETE FROM crv_meta WHERE collection='users' AND id=$1", [user.id]);
      else await db.query("INSERT INTO crv_meta VALUES ('users',$1,$2) ON CONFLICT (collection,id) DO UPDATE SET data=excluded.data",
        [user.id, user]);
      if (revoke) await db.query("DELETE FROM crv_meta WHERE collection='sessions' AND data->>'userId'=$1", [user.id]);
      if (session) await insertSession(db, session);
      return result;
    });
  }

  login(username, failKey, valid, issue) {
    const key = digest(failKey);
    return transaction(this.pool, async db => {
      await db.query('SELECT pg_advisory_xact_lock(hashtext(current_schema()::text), hashtext($1))', ['argus:login:' + key]);
      const { rows: [rec] } = await db.query(`SELECT data, (data->>'until')::timestamptz > clock_timestamp() AS locked
        FROM crv_meta WHERE collection='loginFails' AND id=$1`, [key]);
      if (rec?.locked) return { ok: false, error: LOGIN_LOCK_MSG };
      // SHARE 防止改密/禁用事务在验密和签发之间穿过。
      const { rows: [row] } = await db.query("SELECT data FROM crv_meta WHERE collection='users' AND data->>'username'=$1 FOR SHARE", [username]);
      if (!valid(row?.data)) {
        const count = (rec?.data.until ? 0 : rec?.data.count || 0) + 1;
        await db.query(`INSERT INTO crv_meta VALUES ('loginFails',$1,jsonb_build_object('id',$1::text,'count',$2::int,
          'until',CASE WHEN $2 >= $3::int THEN clock_timestamp() + $4 * interval '1 millisecond' END))
          ON CONFLICT (collection,id) DO UPDATE SET data=excluded.data`, [key, count, LOGIN_MAX_FAILS, LOGIN_LOCK_MS]);
        return { ok: false, error: '用户名或密码错误' };
      }
      if (rec) await db.query("DELETE FROM crv_meta WHERE collection='loginFails' AND id=$1", [key]);
      const { user, session } = issue(row.data);
      await insertSession(db, session);
      return { ok: true, user, token: session.token };
    });
  }

  // 兼容 AA-1a 的明文 token 主键。新会话只存摘要，摘要本身不能当 Bearer 凭据使用。
  async resolve(token) {
    const { rows } = await this.pool.query(`SELECT u.data FROM crv_meta s JOIN crv_meta u
      ON u.collection='users' AND u.id=s.data->>'userId'
      WHERE s.collection='sessions' AND (s.id=$1 OR (s.id=$2 AND s.data->>'token'=$2))
      AND (s.data->>'expiresAt')::timestamptz > clock_timestamp() AND NOT coalesce((u.data->>'disabled')::boolean,false)`,
    ['sha256:' + digest(token), token]);
    return rows[0]?.data || null;
  }

  logout(token) {
    return this.pool.query("DELETE FROM crv_meta WHERE collection='sessions' AND (id=$1 OR (id=$2 AND data->>'token'=$2))",
      ['sha256:' + digest(token), token]);
  }
}

module.exports = { PgAuthStore };
