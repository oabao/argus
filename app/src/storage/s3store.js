// storage/s3store.js —— M6：S3 / MinIO 产物存储适配器（零 npm 依赖）
// 用 Node 内置 crypto/http(s) 实现 AWS SigV4 签名与最小对象操作（PUT/GET/DELETE/LIST）。
// 评审、版本、流程图、知识库和归档 HTML 共用一个带前缀的对象空间。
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

function encodePart(s) {
  return encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

// 只有路径保留 '/'；query 的 prefix 和不透明的续页令牌须逐个参数编码。
function uriEncode(s) {
  return String(s).split('/').map(encodePart).join('/');
}

function xmlText(s) {
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  return s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);/g, (_, name) =>
    name[0] === '#' ? String.fromCodePoint(name[1] === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1))) : entities[name]);
}

function missingObject(e) {
  return e.upstreamStatus === 404 && (e.s3Code === 'NoSuchKey' || e.s3Code === 'NotFound');
}

function listResult(body) {
  const xml = body.toString('utf8');
  if (!/<ListBucketResult[\s>]/.test(xml) || !/<\/ListBucketResult>/.test(xml)) throw new Error('S3 LIST 响应无效');
  return xml;
}

function parseObject(body) {
  const value = JSON.parse(body.toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('S3 JSON 产物格式无效');
  return value;
}

// 单段业务标识，尤其不能让空 key 或 '/' 扩大按前缀删除的范围。
function segment(value) {
  if (typeof value !== 'string' || !value || /[/\\]/.test(value) || value === '.' || value === '..') {
    throw new Error('S3 产物标识不合法');
  }
  return value;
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
    if (!['http:', 'https:'].includes(u.protocol) || u.search || u.hash || u.username || u.password) {
      throw new Error('S3 endpoint 需要 HTTP(S) 服务地址');
    }
    this.proto = u.protocol === 'https:' ? https : http;
    this.host = u.host;
    this.hostname = u.hostname.replace(/^\[|\]$/g, '');
    this.port = u.port;
    this.basePath = u.pathname.replace(/\/+$/, '');
  }

  // SigV4 签名请求；key 形如 'reviews/abc.json'（不含 bucket）
  async request(method, key, { body, query, condition = {} } = {}) {
    checkJobLease();
    const bodyBuf = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
    const payloadHash = sha256Hex(bodyBuf || '');
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, ''); // YYYYMMDDTHHMMSSZ
    const dateStamp = amzDate.slice(0, 8);
    const canonicalUri = this.basePath + '/' + encodePart(this.bucket) + (key ? '/' + uriEncode(key) : '');
    const qp = Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => [encodePart(k), encodePart(String(v))]).sort();
    const canonicalQuery = qp.map(([k, v]) => k + '=' + v).join('&');
    const canonicalHeaders =
      'host:' + this.host + '\n' +
      'x-amz-content-sha256:' + payloadHash + '\n' +
      'x-amz-date:' + amzDate + '\n';
    const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
    const canonicalRequest = [method, canonicalUri, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n');
    const scope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
    const kSigning = hmac(hmac(hmac(hmac('AWS4' + this.secretKey, dateStamp), this.region), 's3'), 'aws4_request');
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');
    const authorization =
      `AWS4-HMAC-SHA256 Credential=${this.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    return new Promise((resolve, reject) => {
      const req = this.proto.request({
        hostname: this.hostname, port: this.port || undefined, method,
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
        res.on('error', reject);
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          if (res.statusCode < 200 || res.statusCode >= 300) {
            const code = res.headers['x-amz-error-code'] || /<Code>([^<]+)<\/Code>/.exec(buf.toString('utf8'))?.[1];
            reject(Object.assign(new Error(`S3 ${method} ${key || this.bucket} HTTP ${res.statusCode} ${code || ''}`.trim()),
              { upstreamStatus: res.statusCode, s3Code: code }));
          } else resolve({ status: res.statusCode, body: buf, etag: res.headers.etag });
        });
      });
      req.on('error', reject);
      req.setTimeout(30000, () => req.destroy(Object.assign(new Error('S3 请求超时'), { code: 'ETIMEDOUT' })));
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  }

  async put(key, content, condition) { return this.request('PUT', key, { body: content, condition }); }
  async get(key) { return this.request('GET', key); }
  async checkBucket(prefix) {
    const { body } = await this.request('GET', '', { query: { 'list-type': '2', 'max-keys': '1', prefix } });
    listResult(body);
  }
  async del(key) {
    try { return await this.request('DELETE', key); }
    catch (e) {
      if (!missingObject(e)) throw e;
      return { status: 404 };
    }
  }
  // list-type=2 拿对象 key 列表（XML 用正则轻解析，零依赖够用）
  async listKeys(prefix) {
    const keys = [];
    let token = '';
    do {
      const q = { 'list-type': '2', 'max-keys': '1000', prefix: prefix || '' };
      if (token) q['continuation-token'] = token;
      const { body } = await this.request('GET', '', { query: q });
      const xml = listResult(body);
      for (const m of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) keys.push(xmlText(m[1]));
      const next = xmlText(/<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml)?.[1] || '');
      if (/<IsTruncated>true<\/IsTruncated>/.test(xml) && (!next || next === token)) throw new Error('S3 LIST 缺少有效续页令牌');
      token = next;
    } while (token);
    return keys;
  }
}

class S3ArtifactStore {
  constructor(cfg, dataDir) {
    this.reviewReads = new WeakMap();
    this.client = new S3Client(cfg || {});
    const prefix = String(cfg?.prefix || '').replace(/^\/+|\/+$/g, '');
    this.prefix = prefix ? prefix + '/' : '';
    this.dataDir = dataDir; // 保留适配器契约，S3 对象地址独立于 Pod 数据目录。
  }

  _k(p) { return this.prefix + p; }

  // 只有对象不存在才能走空值分支。缺桶、拒绝访问、坏 JSON 和传输失败均交给调用方。
  async readText(p) {
    try { return (await this.client.get(this._k(p))).body.toString('utf8'); }
    catch (e) { if (missingObject(e)) return null; throw e; }
  }
  async readJson(p) {
    const text = await this.readText(p);
    return text === null ? null : parseObject(text);
  }
  async putIfAbsent(p, body) {
    for (let attempt = 1; ; attempt++) {
      try { await this.client.put(this._k(p), body, { 'If-None-Match': '*' }); return true; }
      catch (e) {
        if (e.upstreamStatus === 412) return false;
        if (attempt >= 4 || e.upstreamStatus !== 409) throw e;
        // S3 条件写竞争可返回 409，再读写仍受同一前置条件保护。
      }
    }
  }
  async deletePrefix(p) {
    const prefix = this._k(p);
    for (const k of await this.client.listKeys(prefix)) {
      if (!k.startsWith(prefix)) throw new Error('S3 LIST 返回了前缀以外的对象');
      await this.client.del(k);
    }
  }

  saveFlowchartHtml(key, hunkId, html) {
    return this.client.put(this._k(`flowcharts/${segment(key)}/${segment(hunkId)}.html`), html);
  }
  loadFlowchartHtml(key, hunkId) { return this.readText(`flowcharts/${segment(key)}/${segment(hunkId)}.html`); }
  deleteFlowchartHtml(key, hunkId) { return this.client.del(this._k(`flowcharts/${segment(key)}/${segment(hunkId)}.html`)); }
  async deleteFlowcharts(key) {
    if (key !== '') await this.deletePrefix('flowcharts/' + segment(key) + '/');
  }

  saveReportHtml(id, html) {
    return this.client.put(this._k('reports/' + segment(id) + '.html'), html, { 'If-None-Match': '*' });
  }
  importReportHtml(id, html) { return this.putIfAbsent('reports/' + segment(id) + '.html', html); }
  loadReportHtml(id) { return this.readText('reports/' + segment(id) + '.html'); }
  deleteReportHtml(id) { return this.client.del(this._k('reports/' + segment(id) + '.html')); }
  async listReportIds() {
    const prefix = this._k('reports/');
    const ids = new Set();
    for (const key of await this.client.listKeys(prefix)) {
      if (key.startsWith(prefix) && /^[a-f0-9]{12}\.html$/.test(key.slice(prefix.length))) {
        ids.add(key.slice(prefix.length, -5));
      }
    }
    return ids;
  }

  saveBenchPart(id, part, data) {
    return this.client.put(this._k(`bench/${segment(id)}/${segment(part)}.json`), JSON.stringify(data));
  }
  loadBenchPart(id, part) { return this.readJson(`bench/${segment(id)}/${segment(part)}.json`); }
  deleteBenchParts(id) { return this.deletePrefix('bench/' + segment(id) + '/'); }

  saveIntent(key, text) { return this.client.put(this._k('intents/' + segment(key) + '.md'), text); }
  loadIntent(key) { return this.readText('intents/' + segment(key) + '.md'); }

  async listTechNotes(slot) {
    const dir = 'kb/' + segment(slot) + '/tech/';
    const prefix = this._k(dir);
    const keys = (await this.client.listKeys(prefix)).filter(k => k.startsWith(prefix) && k.endsWith('.md'));
    const notes = [];
    for (const key of keys.slice(0, 20)) {
      const file = segment(key.slice(prefix.length));
      const text = await this.readText(dir + file);
      if (text !== null) notes.push({ file, text });
    }
    return notes;
  }
  addTechNote(slot, slug, text) {
    return this.putIfAbsent(`kb/${segment(slot)}/tech/${segment(slug)}.md`, text);
  }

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
    } catch (e) { if (missingObject(e)) return null; throw e; }
  }
  async readReviewObject(key) {
    const { body, etag } = await this.client.get(this._k('reviews/' + key + '.json'));
    const store = parseObject(body);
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
          if (!missingObject(e)) throw e;
          /* silent-ok: 首次保存使用后面的 If-None-Match 创建对象。 */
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
  versionPath(key, version) {
    if (!/^[A-Za-z0-9_-]+$/.test(version)) throw new Error('version 不合法');
    return 'reviews/' + segment(key) + '.v' + segment(version) + '.json';
  }
  saveVersion(key, version, store) {
    return this.client.put(this._k(this.versionPath(key, version)), JSON.stringify(store), { 'If-None-Match': '*' });
  }
  loadVersion(key, version) { return this.readJson(this.versionPath(key, version)); }
  deleteVersion(key, version) { return this.client.del(this._k(this.versionPath(key, version))); }
  async versionIds(key) {
    const prefix = this._k('reviews/' + segment(key) + '.v');
    return (await this.client.listKeys(prefix)).filter(k => k.startsWith(prefix) && k.endsWith('.json'))
      .map(k => k.slice(prefix.length, -5)).filter(v => /^[A-Za-z0-9_-]+$/.test(v)).sort();
  }
  async listVersions(key) {
    const out = [];
    for (const version of await this.versionIds(key)) {
      const s = await this.loadVersion(key, version);
      if (s) out.push({ version, at: s.updatedAt || s.meta?.generatedAt || '', kind: s.meta?.runConfig?.kind || null });
    }
    return out;
  }
  async archiveReviewVersion(key, store, maxVersions) {
    // UTC 毫秒排序。同毫秒的竞争者用更晚的时间戳重试，条件 PUT 保护已冻结的正文。
    let stamp = Date.now();
    for (let attempt = 1; ; attempt++) {
      const version = new Date(stamp).toISOString().replace(/[-:.Z]/g, '');
      try { await this.saveVersion(key, version, store); break; }
      catch (e) {
        if (attempt >= 8 || ![409, 412].includes(e.upstreamStatus)) throw e;
        stamp = Math.max(stamp + 1, Date.now());
      }
    }
    const ids = await this.versionIds(key);
    for (const version of ids.slice(0, Math.max(0, ids.length - maxVersions))) await this.deleteVersion(key, version);
  }
  async listReviews(options) {
    const out = [];
    const prefix = this._k('reviews/');
    for (const k of await this.client.listKeys(prefix)) {
      if (!k.endsWith('.json') || /\.v[A-Za-z0-9_-]+\.json$/.test(k)) continue;
      const key = k.slice(prefix.length, -5);
      if (options?.currentOnly && !/^[0-9a-f]{16}$/.test(key)) continue;
      const s = await this.loadReview(key);
      if (s && ((s.base && s.target) || (options?.includeIncompleteMr && s.mr))) out.push({ key, store: s });
    }
    return out;
  }

  // ---- 知识库（按仓库隔离，键名与本地实现一致） ----
  repoHash(repo) {
    const id = /^gitlab-mr:/.test(repo) ? String(repo) : path.resolve(repo || '');
    return crypto.createHash('sha1').update(id).digest('hex').slice(0, 12);
  }
  async loadKb(repo) {
    let kb = await this.readJson('kb/' + this.repoHash(repo) + '.json');
    // 旧 S3 键曾对 MR 逻辑标识也做 path.resolve。升级时仍可读，下一次编辑写规范键。
    if (!kb && /^gitlab-mr:/.test(repo)) kb = await this.readJson('kb/' + this.repoHash(path.resolve(repo)) + '.json');
    return kb || { docs: [] };
  }
  async saveKb(repo, kb) {
    await this.client.put(this._k('kb/' + this.repoHash(repo) + '.json'), JSON.stringify(kb, null, 2));
  }
}

module.exports = { S3ArtifactStore, S3Client, uriEncode };
