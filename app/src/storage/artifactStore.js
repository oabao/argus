// storage/artifactStore.js —— ArtifactStore 适配器（6.3 契约）
// v2.0-M0：零依赖本地实现（与 v1 data/ 目录格式完全兼容，v1 产物直接可读）。
// v2.2-M6：S3/MinIO 实现（src/storage/s3store.js，零 npm 依赖 SigV4）——企业模式共享产物存储。
// 契约：本地实现同步返回值，S3 实现返回 Promise；调用方统一 await（对同步值同样成立）。
'use strict';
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

class LocalFsArtifactStore {
  constructor(dataDir) { this.setRoot(dataDir); }

  // v2.5：站点工作目录热切换 —— 重算内部路径并确保目录存在（server.js 的 site.switchTo 调用）
  setRoot(dataDir) {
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
    try { return JSON.parse(fs.readFileSync(contained(this.reviewsDir, path.join(this.reviewsDir, key + '.json')), 'utf8')); }
    catch (e) { return null; }
  }
  saveReview(key, store) {
    store.updatedAt = new Date().toISOString();
    const tmp = contained(this.reviewsDir, path.join(this.reviewsDir, key + '.json.tmp'));
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
    fs.renameSync(tmp, contained(this.reviewsDir, path.join(this.reviewsDir, key + '.json'))); // 原子写：tmp + rename
  }
  deleteReview(key) {
    const p = contained(this.reviewsDir, path.join(this.reviewsDir, key + '.json'));
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }
  listReviews() {
    const out = [];
    for (const f of fs.readdirSync(this.reviewsDir)) {
      if (!f.endsWith('.json')) continue;
      const key = f.slice(0, -5);
      let s = null;
      try { s = JSON.parse(fs.readFileSync(path.join(this.reviewsDir, f), 'utf8')); } catch (e) { continue; }
      if (s && s.base && s.target) out.push({ key, store: s });
    }
    return out;
  }

  // ---- 知识库（按仓库隔离，格式同 v1） ----
  repoHash(repo) { return crypto.createHash('sha1').update(path.resolve(repo)).digest('hex').slice(0, 12); }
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
