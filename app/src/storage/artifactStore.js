// storage/artifactStore.js —— ArtifactStore 适配器（6.3 契约）
// v2.0-M0：零依赖本地实现（与 v1 data/ 目录格式完全兼容，v1 产物直接可读）。
// v2.2-M6：S3/MinIO 实现（src/storage/s3store.js，零 npm 依赖 SigV4）——企业模式共享产物存储。
// 契约：本地实现同步返回值，S3 实现返回 Promise；调用方统一 await（对同步值同样成立）。
'use strict';
const { preserveCommentConfirmations } = require('../core/contract');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// 安全：路径包含断言（path containment）—— resolve 之后必须仍落在目标目录之内，
// 否则抛错。key 直接拼文件名，若上游校验被绕过（如内部调用、未来新增路由），
// 这里是第二道保险：'../users' 之类的穿越值绝不会变成 reviews/ 之外的读写。
function contained(dir, p) {
  const base = path.resolve(dir);
  const r = path.resolve(p);
  if (r !== base && !r.startsWith(base + path.sep)) throw new Error('产物路径越界（拒绝访问）：' + p);
  return r;
}

function fileRevision(stat) {
  return stat && [stat.dev, stat.ino, stat.ctimeNs, stat.size].join(':');
}

class LocalFsArtifactStore {
  constructor(dataDir) { this.setRoot(dataDir); }

  // v2.5：站点工作目录热切换 —— 重算内部路径并确保目录存在（server.js 的 site.switchTo 调用）
  setRoot(dataDir) {
    this.reviewReads = new WeakMap();
    this.dataDir = dataDir;
    this.reviewsDir = path.join(dataDir, 'reviews');
    this.kbDir = path.join(dataDir, 'kb');
    this.flowDir = path.join(dataDir, 'flowcharts'); // v2.6：流程图 HTML 独立成文件，不进 store JSON（防产物膨胀）
    for (const d of [this.dataDir, this.reviewsDir, this.kbDir, this.flowDir]) fs.mkdirSync(d, { recursive: true });
  }

  // ---- 流程图 HTML（v2.6，按评审 key + hunkId 存取） ----
  _flowPath(key, hunkId) { return contained(this.flowDir, path.join(this.flowDir, String(key), String(hunkId) + '.html')); }
  saveFlowchartHtml(key, hunkId, html) {
    const p = this._flowPath(key, hunkId);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = p + '.tmp';
    fs.writeFileSync(tmp, html, 'utf8');
    fs.renameSync(tmp, p); // 原子写
  }
  loadFlowchartHtml(key, hunkId) {
    try { return fs.readFileSync(this._flowPath(key, hunkId), 'utf8'); } catch (e) { return null; }
  }
  deleteFlowchartHtml(key, hunkId) {
    const p = this._flowPath(key, hunkId);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }
  deleteFlowcharts(key) {
    const dir = contained(this.flowDir, path.join(this.flowDir, String(key)));
    // 递归删除最危险：空 key 解析出来就是 flowDir 本身，绝不许把整棵流程图目录 rm -rf 掉
    if (dir === path.resolve(this.flowDir)) return;
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---- 评审产物（store JSON，格式 = v1 + findings/comments 扩展字段） ----
  // v2.6.33（加固 3）：MR 模式的 repo 是逻辑标识（gitlab-mr:<project>!<iid>），不是文件路径 ——
  // 直接用原串参与哈希，不再经 path.resolve（此前会被拼上 process.cwd()，
  // 换启动目录后同一 MR 的 key 变化、历史产物「消失」）。
  // 注意：这是 key 口径变更，既有 MR 产物在新 key 下不可见；如需保留可把 data/reviews
  // 下旧文件按新 key 改名（本地仓库的 key 不受影响）。
  storeKey(repo, base, target) {
    const repoStr = /^gitlab-mr:/.test(String(repo)) ? String(repo) : path.resolve(repo);
    return crypto.createHash('sha256').update(`${repoStr}|${base}|${target}`, 'utf8').digest('hex').slice(0, 16);
  }
  loadReview(key) {
    try {
      const file = contained(this.reviewsDir, path.join(this.reviewsDir, key + '.json'));
      const fd = fs.openSync(file, 'r');
      try {
        const store = JSON.parse(fs.readFileSync(fd, 'utf8'));
        this.reviewReads.set(store, { revision: fileRevision(fs.fstatSync(fd, { bigint: true })), rated: !!store.rating });
        return store;
      } finally { fs.closeSync(fd); }
    } catch (e) { /* silent-ok: 与旧读取契约一致，不存在或损坏的产物返回 null */ return null; }
  }
  saveReview(key, store, { ratingParent } = {}) {
    const file = contained(this.reviewsDir, path.join(this.reviewsDir, key + '.json'));
    const revision = fileRevision(fs.statSync(file, { bigint: true, throwIfNoEntry: false }));
    const read = this.reviewReads.get(ratingParent || store);
    if (ratingParent && (!read || revision !== read.revision)) {
      throw Object.assign(new Error('产物在评级生成期间已变化'), { status: 409 });
    }
    if (!ratingParent && revision !== undefined && (revision !== read?.revision || read.rated)) {
      // 旧的说明/评论请求可能在评级写入之前就已开始，保留后来追加的历史。
      const latest = this.loadReview(key);
      preserveCommentConfirmations(store, latest);
      if (latest?.rating) {
        store.rating = latest.rating;
        store.ratingHistory = latest.ratingHistory;
      }
    }
    store.updatedAt = new Date().toISOString();
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    this.reviewReads.set(store, { revision: fileRevision(fs.statSync(file, { bigint: true })), rated: !!store.rating });
  }
  deleteReview(key) {
    const p = contained(this.reviewsDir, path.join(this.reviewsDir, key + '.json'));
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }

  // ---- 产物多版本（v2.16.0，config.storage.maxVersions 默认 10，FIFO） ----
  // 布局：data/reviews/<key>.json（最新）+ <key>.v<ts>.json（历史版本快照）。
  // version 只允许字母/数字/下划线/短横线（防止拼文件名穿越），ts 由触发层生成（紧凑时间戳）。
  _versionPath(key, version) {
    return contained(this.reviewsDir, path.join(this.reviewsDir, String(key) + '.v' + String(version) + '.json'));
  }
  saveVersion(key, version, store) {
    // 快照原样落盘，不动 updatedAt（它是「那一时刻」的冻结产物）
    const p = this._versionPath(key, version);
    fs.writeFileSync(p, JSON.stringify(store, null, 2), 'utf8');
  }
  loadVersion(key, version) {
    try { return JSON.parse(fs.readFileSync(this._versionPath(key, version), 'utf8')); }
    catch (e) { return null; }
  }
  deleteVersion(key, version) {
    const p = this._versionPath(key, version);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }
  listVersions(key) {
    const prefix = String(key) + '.v';
    const out = [];
    let names = [];
    try { names = fs.readdirSync(this.reviewsDir); } catch (e) { /* silent-ok: reviews 目录不存在按空处理 */ names = []; }
    for (const f of names) {
      if (!f.startsWith(prefix) || !f.endsWith('.json')) continue;
      const version = f.slice(prefix.length, -5);
      if (!/^[A-Za-z0-9_-]+$/.test(version)) continue;
      let at = '', kind = null;
      try {
        const s = JSON.parse(fs.readFileSync(path.join(this.reviewsDir, f), 'utf8'));
        at = s.updatedAt || (s.meta && s.meta.generatedAt) || '';
        kind = (s.meta && s.meta.runConfig && s.meta.runConfig.kind) || null;
      } catch (e) { /* silent-ok: 单个版本文件损坏时跳过，不影响其余版本列表 */ }
      out.push({ version, at, kind });
    }
    out.sort((a, b) => String(a.version).localeCompare(String(b.version)));
    return out;
  }
  listReviews(options) {
    const out = [];
    for (const f of fs.readdirSync(this.reviewsDir)) {
      if (!f.endsWith('.json')) continue;
      const key = f.slice(0, -5);
      if (options?.currentOnly && !/^[0-9a-f]{16}$/.test(key)) continue;
      let s = null;
      try { s = JSON.parse(fs.readFileSync(path.join(this.reviewsDir, f), 'utf8')); } catch (e) { continue; }
      if (s && ((s.base && s.target) || (options?.includeIncompleteMr && s.mr))) out.push({ key, store: s });
    }
    return out;
  }

  // ---- 知识库（按仓库隔离，格式同 v1） ----
  // MR 评审的 repo 是逻辑标识（gitlab-mr:<pid>!<iid>），不是文件路径 —— 与 storeKey 同口径：
  // 逻辑标识直接参与哈希，不做 path.resolve（否则同一个 MR 在换个启动目录后 hash 就变了，
  // 「这个项目的默认工具」/知识库会凭空换一份）。
  repoHash(repo) {
    const s = String(repo || '');
    const id = /^gitlab-mr:/.test(s) ? s : path.resolve(s);
    return crypto.createHash('sha1').update(id).digest('hex').slice(0, 12);
  }
  loadKb(repo) {
    try { return JSON.parse(fs.readFileSync(path.join(this.kbDir, this.repoHash(repo) + '.json'), 'utf8')); }
    catch (e) { return { docs: [] }; }
  }
  saveKb(repo, kb) {
    const p = path.join(this.kbDir, this.repoHash(repo) + '.json');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(kb, null, 2), 'utf8');
  }
}

function createArtifactStore(cfg, dataDir) {
  const kind = (cfg && cfg.artifacts) || 'local';
  if (kind === 'local') return new LocalFsArtifactStore(dataDir);
  if (kind === 's3' || kind === 'minio') {
    const { S3ArtifactStore } = require('./s3store');
    return new S3ArtifactStore(Object.assign({}, (cfg && cfg.minio) || {}, (cfg && cfg.s3) || {}), dataDir);
  }
  throw new Error('未知的产物存储类型：' + kind);
}

module.exports = { LocalFsArtifactStore, createArtifactStore };
