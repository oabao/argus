// storage/s3store.js —— M6：S3 / MinIO 产物存储适配器（零 npm 依赖）
// 用 Node 内置 crypto/http(s) 实现 AWS SigV4 签名与最小对象操作（PUT/GET/DELETE/LIST）。
// 接口与 LocalFsArtifactStore 一致（loadReview/saveReview/deleteReview/listReviews/loadKb/saveKb），
// 方法返回 Promise（调用方统一 await，本地实现返回同步值也兼容）。
// 配置（config.yaml）：
//   storage:
//     artifacts: s3
//     s3:
//       endpoint: http://127.0.0.1:9000     # MinIO 或任意 S3 兼容端点（path-style）
//       region: us-east-1
//       bucket: argus
//       accessKey: minioadmin
//       secretKey: minioadmin
//       prefix: ""                           # 可选对象前缀（多实例共用 bucket 时用）
'use strict';
const { checkJobLease } = require('../queue/execution');
const { preserveCommentConfirmations } = require('../core/contract');
const https = require('https');
const http = require('http');
const crypto = require('crypto');
const path = require('path');

function hmac(key, data) { return crypto.createHmac('sha256', key).update(data, 'utf8').digest(); }
function sha256Hex(data) { return crypto.createHash('sha256').update(data, 'utf8').digest('hex'); }

// RFC3986 URI 编码（保留 '/')
function uriEncode(s) {
  return String(s).split('/').map(seg =>
    encodeURIComponent(seg).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
  ).join('/');
}

class S3Client {
  constructor({ endpoint, region = 'us-east-1', bucket, accessKey, secretKey }) {
    if (!endpoint || !bucket || !accessKey || !secretKey) {
      throw new Error('S3 配置不完整：需要 endpoint / bucket / accessKey / secretKey（config.yaml → storage.s3）');
    }
    this.endpoint = String(endpoint).replace(/\/+$/, '');
    this.region = region;
    this.bucket = bucket;
    this.accessKey = accessKey;
    this.secretKey = secretKey;
    const u = new URL(this.endpoint);
    this.proto = u.protocol === 'https:' ? https : http;
    this.host = u.host;
    this.port = u.port;
  }

  // SigV4 签名请求；key 形如 'reviews/abc.json'（不含 bucket）
  async request(method, key, { body, query, condition = {} } = {}) {
    checkJobLease();
    const bodyBuf = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
    const payloadHash = sha256Hex(bodyBuf || '');
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, ''); // YYYYMMDDTHHMMSSZ
    const dateStamp = amzDate.slice(0, 8);
    const canonicalUri = '/' + uriEncode(this.bucket) + (key ? '/' + uriEncode(key) : '');
    const qp = Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => [uriEncode(k), uriEncode(String(v))]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
    const canonicalQuery = qp.map(([k, v]) => k + '=' + v).join('&');
    const canonicalHeaders =
      'host:' + this.host + '\n' +
      'x-amz-content-sha256:' + payloadHash + '\n' +
      'x-amz-date:' + amzDate + '\n';
    const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
    const canonicalRequest = [method, canonicalUri, canonicalQuery, canonicalHeaders + '\n', signedHeaders, payloadHash].join('\n');
    const scope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
    const kSigning = hmac(hmac(hmac(hmac('AWS4' + this.secretKey, dateStamp), this.region), 's3'), 'aws4_request');
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');
    const authorization =
      `AWS4-HMAC-SHA256 Credential=${this.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    return new Promise((resolve, reject) => {
      const req = this.proto.request({
        host: this.host, port: this.port || undefined, method,
        path: canonicalUri + (canonicalQuery ? '?' + canonicalQuery : ''),
        headers: {
          ...condition,
          Host: this.host,
          Authorization: authorization,
          'x-amz-content-sha256': payloadHash,
          'x-amz-date': amzDate,
          ...(bodyBuf ? { 'Content-Length': bodyBuf.length } : {})
        }
      }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          if (res.statusCode >= 300) {
            reject(Object.assign(new Error(`S3 ${method} ${key} HTTP ${res.statusCode}：` + buf.toString('utf8').slice(0, 200)), { upstreamStatus: res.statusCode }));
          } else resolve({ status: res.statusCode, body: buf, etag: res.headers.etag });
        });
      });
      req.on('error', reject);
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  }

  async put(key, content, condition) { return this.request('PUT', key, { body: content, condition }); }
  async get(key) { return this.request('GET', key); }
  async del(key) {
    try { return await this.request('DELETE', key); } catch (e) { /* 404 视为已删除 */ return { status: 404 }; }
  }
  // list-type=2 拿对象 key 列表（XML 用正则轻解析，零依赖够用）
  async listKeys(prefix) {
    const keys = [];
    let token = '';
    do {
      const q = { 'list-type': '2', 'max-keys': '1000', prefix: prefix || '' };
      if (token) q['continuation-token'] = token;
      const { body } = await this.request('GET', '', { query: q });
      const xml = body.toString('utf8');
      for (const m of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) keys.push(m[1]);
      const t = /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml);
      token = t ? t[1] : '';
    } while (token);
    return keys;
  }
}

class S3ArtifactStore {
  constructor(cfg, dataDir) {
    this.reviewReads = new WeakMap();
    this.client = new S3Client(cfg || {});
    this.prefix = (cfg && cfg.prefix ? String(cfg.prefix).replace(/^\/+|\/+$/g, '') + '/' : '');
    this.dataDir = dataDir; // 兼容字段（kb hash 之外不再落盘）
  }

  _k(p) { return this.prefix + p; }

  // ---- 评审产物（store JSON，格式与本地实现完全同构） ----
  storeKey(repo, base, target) {
    // 与 artifactStore 同口径：gitlab-mr: 伪路径不能 path.resolve（会拼上 process.cwd()，
    // 换启动目录后同 MR 的 key 就变了，历史产物「消失」）
    const repoStr = /^gitlab-mr:/.test(String(repo)) ? String(repo) : path.resolve(repo);
    return crypto.createHash('sha256').update(`${repoStr}|${base}|${target}`, 'utf8').digest('hex').slice(0, 16);
  }
  async loadReview(key) {
    try {
      return await this.readReviewObject(key);
    } catch (e) { /* silent-ok: loadReview 的历史契约以 null 表示无法读取 */ return null; }
  }
  async readReviewObject(key) {
    const { body, etag } = await this.client.get(this._k('reviews/' + key + '.json'));
    const store = JSON.parse(body.toString('utf8'));
    this.reviewReads.set(store, { etag, rated: !!store.rating });
    return store;
  }
  async saveReview(key, store, { ratingParent } = {}) {
    const objectKey = this._k('reviews/' + key + '.json');
    const read = this.reviewReads.get(ratingParent || store);
    let etag = !ratingParent && read?.rated ? null : read?.etag;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (!etag) {
        if (ratingParent) throw Object.assign(new Error('无法确认评级输入的存储修订'), { status: 409 });
        try {
          const latest = await this.readReviewObject(key);
          etag = this.reviewReads.get(latest).etag;
          if (!etag) throw new Error('对象存储没有返回 ETag');
          preserveCommentConfirmations(store, latest);
          if (latest.rating) {
            store.rating = latest.rating;
            store.ratingHistory = latest.ratingHistory;
          }
        } catch (e) {
          if (e.upstreamStatus !== 404) throw e;
        }
      }
      store.updatedAt = new Date().toISOString();
      try {
        const saved = await this.client.put(objectKey, JSON.stringify(store, null, 2),
          etag ? { 'If-Match': etag } : { 'If-None-Match': '*' });
        this.reviewReads.set(store, { etag: saved.etag, rated: !!store.rating });
        return;
      } catch (e) {
        if (![409, 412].includes(e.upstreamStatus)) throw e;
        if (ratingParent) break;
        etag = null;
      }
    }
    throw Object.assign(new Error('产物已被其他请求更新，请重新读取'), { status: 409 });
  }
  async deleteReview(key) {
    await this.client.del(this._k('reviews/' + key + '.json'));
  }
  async listReviews(options) {
    const out = [];
    const prefix = this._k('reviews/');
    for (const k of await this.client.listKeys(prefix)) {
      const key = k.slice(prefix.length).replace(/\.json$/, '');
      if (options?.currentOnly && !/^[0-9a-f]{16}$/.test(key)) continue;
      try {
        const { body } = await this.client.get(k);
        const s = JSON.parse(body.toString('utf8'));
        if (s && ((s.base && s.target) || (options?.includeIncompleteMr && s.mr))) out.push({ key, store: s });
      } catch (e) { /* 跳过坏对象 */ }
    }
    return out;
  }

  // ---- 知识库（按仓库隔离，键名与本地实现一致） ----
  repoHash(repo) { return crypto.createHash('sha1').update(path.resolve(repo)).digest('hex').slice(0, 12); }
  async loadKb(repo) {
    try {
      const { body } = await this.client.get(this._k('kb/' + this.repoHash(repo) + '.json'));
      return JSON.parse(body.toString('utf8'));
    } catch (e) { return { docs: [] }; }
  }
  async saveKb(repo, kb) {
    await this.client.put(this._k('kb/' + this.repoHash(repo) + '.json'), JSON.stringify(kb, null, 2));
  }
}

module.exports = { S3ArtifactStore, S3Client, uriEncode };
