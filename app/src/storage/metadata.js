// storage/metadata.js —— MetadataRepo 适配器（6.3 契约）
// v2.0-M0：JsonFileRepo（零依赖，原子写 + 目录分集合）
// v2.2-M6：SqliteRepo（node:sqlite 内置模块，零依赖、同步接口，D10）
//          PostgresRepo（可选外部组件：npm install pg，接口同构但异步；未安装时明确报错）
// 契约：put/get/delete/list（collection + id）。Json/Sqlite 同步返回值，Postgres 返回 Promise，
// 调用方一律 await（对同步实现同样成立）。
'use strict';
const fs = require('fs');
const path = require('path');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

const ratingCollections = new Set(['ratingProfiles','ratingDrafts','ratingBindings','ratingAudit']);

function checkRatingRevision(current, expected) {
  if (!isDeepStrictEqual(current ?? null, expected ?? null)) {
    throw Object.assign(new Error('评级配置已被其他请求更新，请刷新后重试'), { status: 409 });
  }
}

// 同一快照的尝试号只可占用一次。并发请求重新读取审计后才能再决定目标。
function mailAttemptConflict() {
  throw Object.assign(new Error('评级邮件已在其他请求中处理，请刷新发送记录'), { status: 409 });
}

class JsonFileRepo {
  constructor(dataDir) { this.setRoot(dataDir); }

  // v2.5：站点工作目录热切换 —— 重算 root 并确保目录存在
  setRoot(dataDir) {
    this.root = path.join(dataDir, 'meta');
    fs.mkdirSync(this.root, { recursive: true });
  }
  fileOf(collection, id) {
    // projectKey 可含冒号、斜杠和中文，不可用下划线替换后作为绑定主键。
    if (collection === 'ratingBindings') return path.join(this.root, collection + '.' +
      createHash('sha256').update(String(id)).digest('hex') + '.json');
    const safeId = String(id).replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeCol = String(collection).replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(this.root, safeCol + '.' + safeId + '.json');
  }
  // JSON 适配器的同步写入在本地服务内串行。先持久化重做记录，读接口投影已提交的记录，下次写入前补齐两份文件。
  recoverRatingChange() {
    const pending = this.get('ratingTransaction', 'pending', { strict: true });
    if (!pending) return;
    const { collection, key, after, audit } = pending;
    if (after) this.put(collection, after);
    else this.delete(collection, key);
    this.put('ratingAudit', audit);
    this.delete('ratingTransaction', 'pending');
  }
  ratingChange(collection, id, expected, after, audit) {
    this.recoverRatingChange();
    checkRatingRevision(this.get(collection, id, { strict: true }), expected);
    this.put('ratingTransaction', { id: 'pending', collection, key: id, after, audit });
    this.recoverRatingChange();
  }
  reserveRatingMail(row) {
    // JSON 为单实例适配器，检查和原子写之间不让出事件循环。
    if (this.list('ratingMailLog', { strict: true }).some(r =>
      r.key === row.key && r.ratingId === row.ratingId && r.attempt === row.attempt)) mailAttemptConflict();
    this.put('ratingMailLog', row);
  }
  put(collection, obj) {
    if (!obj || !obj.id) throw new Error('metadata 对象缺少 id');
    const p = this.fileOf(collection, obj.id);
    const tmp = p + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
    fs.renameSync(tmp, p);
    return obj;
  }
  get(collection, id, { strict = false } = {}) {
    if (ratingCollections.has(collection)) {
      const pending = this.get('ratingTransaction', 'pending', { strict: true });
      if (pending?.collection === collection && pending.key === id) return pending.after;
      if (collection === 'ratingAudit' && pending?.audit.id === id) return pending.audit;
    }
    try { return JSON.parse(fs.readFileSync(this.fileOf(collection, id), 'utf8')); }
    catch (e) {
      if (strict && e.code !== 'ENOENT') {
        if (e instanceof SyntaxError && ratingCollections.has(collection)) throw Object.assign(new Error('评级元数据格式无效'), { status: 409 });
        throw new Error('元数据读取失败，请检查存储后重试');
      }
      /* silent-ok: 记录不存在，或调用者要求兼容旧版的容错读取。 */
      return null;
    }
  }
  delete(collection, id) {
    const p = this.fileOf(collection, id);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }
  list(collection, { strict = false } = {}) {
    const pending = ratingCollections.has(collection) && this.get('ratingTransaction', 'pending', { strict: true });
    const prefix = String(collection).replace(/[^a-zA-Z0-9_-]/g, '_') + '.';
    const out = [];
    if (!strict && !fs.existsSync(this.root)) return out;
    for (const f of fs.readdirSync(this.root)) {
      if (!f.startsWith(prefix) || !f.endsWith('.json')) continue;
      try { out.push(JSON.parse(fs.readFileSync(path.join(this.root, f), 'utf8'))); } catch (e) {
        if (strict) {
          if (e instanceof SyntaxError && ratingCollections.has(collection)) throw Object.assign(new Error('评级元数据格式无效'), { status: 409 });
          throw new Error('元数据列表读取失败，请检查存储后重试');
        }
        /* silent-ok: 容错列表允许跳过无法读取的记录。 */
      }
    }
    if (pending && (pending.collection === collection || collection === 'ratingAudit')) {
      const row = collection === 'ratingAudit' ? pending.audit : pending.after;
      const id = row?.id || pending.key;
      return [...out.filter(r => r.id !== id), ...(row ? [row] : [])];
    }
    return out;
  }
}

// node:sqlite（Node >= 22.5 内置，同步 API，单文件零服务 —— D10 推荐项）
class SqliteRepo {
  constructor(dataDir) {
    let DatabaseSync;
    try { ({ DatabaseSync } = require('node:sqlite')); }
    catch (e) { throw new Error('当前 Node 不支持 node:sqlite（需 Node >= 22.5）：' + e.message); }
    fs.mkdirSync(path.join(dataDir, 'meta-sqlite'), { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, 'meta-sqlite', 'meta.db'));
    this.db.exec('CREATE TABLE IF NOT EXISTS crv_meta (collection TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (collection, id))');
    this.putStmt = this.db.prepare('INSERT INTO crv_meta (collection, id, data) VALUES (?, ?, ?) ON CONFLICT (collection, id) DO UPDATE SET data = excluded.data');
    this.getStmt = this.db.prepare('SELECT data FROM crv_meta WHERE collection = ? AND id = ?');
    this.delStmt = this.db.prepare('DELETE FROM crv_meta WHERE collection = ? AND id = ?');
    this.listStmt = this.db.prepare('SELECT data FROM crv_meta WHERE collection = ?');
  }
  ratingChange(collection, id, expected, after, audit) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      checkRatingRevision(this.get(collection, id, { strict: true }), expected);
      if (after) this.put(collection, after);
      else this.delete(collection, id);
      this.put('ratingAudit', audit);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  reserveRatingMail(row) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const found = this.db.prepare(`SELECT 1 FROM crv_meta WHERE collection='ratingMailLog'
        AND json_extract(data,'$.key')=? AND json_extract(data,'$.ratingId')=? AND json_extract(data,'$.attempt')=?`)
        .get(row.key, row.ratingId, row.attempt);
      if (found) mailAttemptConflict();
      this.put('ratingMailLog', row);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  put(collection, obj) {
    if (!obj || !obj.id) throw new Error('metadata 对象缺少 id');
    this.putStmt.run(String(collection), String(obj.id), JSON.stringify(obj));
    return obj;
  }
  get(collection, id, { strict = false } = {}) {
    const row = this.getStmt.get(String(collection), String(id));
    try { return row ? JSON.parse(row.data) : null; }
    catch (e) {
      if (strict) throw Object.assign(e, ratingCollections.has(collection) ? { status: 409 } : {});
      /* silent-ok: 兼容旧调用方，非严格读取遇到坏行返回 null。 */
      return null;
    }
  }
  delete(collection, id) { this.delStmt.run(String(collection), String(id)); }
  list(collection, { strict = false } = {}) {
    const out = [];
    for (const row of this.listStmt.all(String(collection))) {
      try { out.push(JSON.parse(row.data)); } catch (e) {
        if (strict) throw Object.assign(e, ratingCollections.has(collection) ? { status: 409 } : {});
        /* silent-ok: 非严格列表保留旧版跳过坏行的契约。 */
      }
    }
    return out;
  }
}

// PostgreSQL（可选外部组件：企业模式多实例共享元数据）
class PostgresRepo {
  constructor(cfg, deployment) {
    let PG;
    try { PG = require('pg'); }
    catch (e) {
      throw new Error('metadata: postgres 需要可选依赖 pg —— 请先 `npm install pg`（仅企业模式需要；个人模式用默认 json/sqlite 即可）');
    }
    const c = cfg || {};
    const poolOptions = c.connectionString ? { connectionString: c.connectionString, max: 4 } : {
      host: c.host || '127.0.0.1', port: Number(c.port) || 5432,
      database: c.database || 'argus', user: c.user || 'argus', password: c.password || '',
      max: 4
    };
    this.pool = new PG.Pool(poolOptions);
    const ddl = 'CREATE TABLE IF NOT EXISTS crv_meta (collection TEXT NOT NULL, id TEXT NOT NULL, data JSONB NOT NULL, PRIMARY KEY (collection, id))';
    this.siteId = deployment?.mode === 'active-active' ? deployment.siteId : null;
    if (this.siteId) {
      this.pool.on('error', e => console.error('[pg] 空闲连接断开：' + e.message));
      this.locks = new (require('./pgLocks').PgLocks)(PG.Pool, poolOptions);
    }
    const init = this.siteId ? require('./pgschema').initActiveActiveSchema(this.pool, this.siteId, ddl) : this.pool.query(ddl);
    this.ready = init.catch(e => { throw new Error('Postgres 连接失败：' + e.message); });
  }
  async ratingChange(collection, id, expected, after, audit) {
    await this.ready;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // 包括目标行尚不存在的并发首次发布。
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [collection, id]);
      const old = await client.query('SELECT data FROM crv_meta WHERE collection=$1 AND id=$2', [collection,id]);
      checkRatingRevision(old.rows[0]?.data, expected);
      if (after) await client.query('INSERT INTO crv_meta VALUES ($1,$2,$3::jsonb) ON CONFLICT (collection,id) DO UPDATE SET data=excluded.data',
        [collection,id,JSON.stringify(after)]);
      else await client.query('DELETE FROM crv_meta WHERE collection=$1 AND id=$2', [collection,id]);
      await client.query('INSERT INTO crv_meta VALUES ($1,$2,$3::jsonb)', ['ratingAudit',audit.id,JSON.stringify(audit)]);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; }
    finally { client.release(); }
  }
  async reserveRatingMail(row) {
    await this.ready;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [row.key, row.ratingId]);
      const found = await client.query(`SELECT 1 FROM crv_meta WHERE collection='ratingMailLog'
        AND data->>'key'=$1 AND data->>'ratingId'=$2 AND data->>'attempt'=$3`, [row.key, row.ratingId, String(row.attempt)]);
      if (found.rowCount) mailAttemptConflict();
      await client.query('INSERT INTO crv_meta VALUES ($1,$2,$3::jsonb)', ['ratingMailLog', row.id, JSON.stringify(row)]);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; }
    finally { client.release(); }
  }
  async put(collection, obj) {
    if (!obj || !obj.id) throw new Error('metadata 对象缺少 id');
    await this.ready;
    await this.pool.query(
      'INSERT INTO crv_meta (collection, id, data) VALUES ($1, $2, $3::jsonb) ON CONFLICT (collection, id) DO UPDATE SET data = excluded.data',
      [String(collection), String(obj.id), JSON.stringify(obj)]
    );
    return obj;
  }
  async get(collection, id) {
    await this.ready;
    const r = await this.pool.query('SELECT data FROM crv_meta WHERE collection = $1 AND id = $2', [String(collection), String(id)]);
    return r.rows.length ? r.rows[0].data : null;
  }
  async delete(collection, id) {
    await this.ready;
    await this.pool.query('DELETE FROM crv_meta WHERE collection = $1 AND id = $2', [String(collection), String(id)]);
  }
  async list(collection) {
    await this.ready;
    const r = await this.pool.query('SELECT data FROM crv_meta WHERE collection = $1', [String(collection)]);
    return r.rows.map(x => x.data);
  }
}

function createMetadataRepo(cfg, dataDir, deployment) {
  const kind = (cfg && cfg.metadata) || 'json';
  if (kind === 'json') return new JsonFileRepo(dataDir);
  if (kind === 'sqlite') return new SqliteRepo(dataDir);
  if (kind === 'postgres') return new PostgresRepo((cfg && cfg.postgres) || {}, deployment);
  throw new Error('未知的元数据存储类型：' + kind);
}

module.exports = { JsonFileRepo, SqliteRepo, PostgresRepo, createMetadataRepo };
