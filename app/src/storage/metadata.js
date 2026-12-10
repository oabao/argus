// storage/metadata.js —— MetadataRepo 适配器（6.3 契约）
// v2.0-M0：JsonFileRepo（零依赖，原子写 + 目录分集合）
// v2.2-M6：SqliteRepo（node:sqlite 内置模块，零依赖、同步接口，D10）
//          PostgresRepo（可选外部组件：npm install pg，接口同构但异步；未安装时明确报错）
// 契约：put/get/delete/list（collection + id）。Json/Sqlite 同步返回值，Postgres 返回 Promise，
// 调用方一律 await（对同步实现同样成立）。
'use strict';
const fs = require('fs');
const path = require('path');

class JsonFileRepo {
  constructor(dataDir) { this.setRoot(dataDir); }

  // v2.5：站点工作目录热切换 —— 重算 root 并确保目录存在
  setRoot(dataDir) {
    this.root = path.join(dataDir, 'meta');
    fs.mkdirSync(this.root, { recursive: true });
  }
  fileOf(collection, id) {
    const safeId = String(id).replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeCol = String(collection).replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(this.root, safeCol + '.' + safeId + '.json');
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
    try { return JSON.parse(fs.readFileSync(this.fileOf(collection, id), 'utf8')); }
    catch (e) {
      if (strict && e.code !== 'ENOENT') throw new Error('元数据读取失败，请检查存储后重试');
      /* silent-ok: 记录不存在，或调用者要求兼容旧版的容错读取。 */
      return null;
    }
  }
  delete(collection, id) {
    const p = this.fileOf(collection, id);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }
  list(collection, { strict = false } = {}) {
    const prefix = String(collection).replace(/[^a-zA-Z0-9_-]/g, '_') + '.';
    const out = [];
    if (!strict && !fs.existsSync(this.root)) return out;
    for (const f of fs.readdirSync(this.root)) {
      if (!f.startsWith(prefix) || !f.endsWith('.json')) continue;
      try { out.push(JSON.parse(fs.readFileSync(path.join(this.root, f), 'utf8'))); } catch (e) {
        if (strict) throw new Error('元数据列表读取失败，请检查存储后重试');
        /* silent-ok: 容错列表允许跳过无法读取的记录。 */
      }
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
  put(collection, obj) {
    if (!obj || !obj.id) throw new Error('metadata 对象缺少 id');
    this.putStmt.run(String(collection), String(obj.id), JSON.stringify(obj));
    return obj;
  }
  get(collection, id) {
    const row = this.getStmt.get(String(collection), String(id));
    try { return row ? JSON.parse(row.data) : null; } catch (e) { return null; }
  }
  delete(collection, id) { this.delStmt.run(String(collection), String(id)); }
  list(collection) {
    const out = [];
    for (const row of this.listStmt.all(String(collection))) {
      try { out.push(JSON.parse(row.data)); } catch (e) { /* 跳过坏行 */ }
    }
    return out;
  }
}

// PostgreSQL（可选外部组件：企业模式多实例共享元数据）
class PostgresRepo {
  constructor(cfg) {
    let PG;
    try { PG = require('pg'); }
    catch (e) {
      throw new Error('metadata: postgres 需要可选依赖 pg —— 请先 `npm install pg`（仅企业模式需要；个人模式用默认 json/sqlite 即可）');
    }
    const c = cfg || {};
    this.pool = new PG.Pool({
      host: c.host || '127.0.0.1', port: Number(c.port) || 5432,
      database: c.database || 'argus', user: c.user || 'argus', password: c.password || '',
      max: 4
    });
    this.ready = this.pool.query(
      'CREATE TABLE IF NOT EXISTS crv_meta (collection TEXT NOT NULL, id TEXT NOT NULL, data JSONB NOT NULL, PRIMARY KEY (collection, id))'
    ).catch(e => { throw new Error('Postgres 连接失败：' + e.message); });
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

function createMetadataRepo(cfg, dataDir) {
  const kind = (cfg && cfg.metadata) || 'json';
  if (kind === 'json') return new JsonFileRepo(dataDir);
  if (kind === 'sqlite') return new SqliteRepo(dataDir);
  if (kind === 'postgres') return new PostgresRepo((cfg && cfg.postgres) || {});
  throw new Error('未知的元数据存储类型：' + kind);
}

module.exports = { JsonFileRepo, SqliteRepo, PostgresRepo, createMetadataRepo };
