// queue/redisqueue.js —— M6：Redis 持久化任务队列（零 npm 依赖，内置 net 实现 RESP 协议）
// 语义：任务状态与等待队列持久化到 Redis（多实例部署时状态互相可见），执行仍在服务进程内
// （单实例执行 + 共享状态；BullMQ 式多 worker 分发属后续增强，接口不变）。
// 配置（config.yaml）：
//   queue:
//     driver: redis
//     redis:
//       url: redis://127.0.0.1:6379    # 可选 password= 查询参数
//       prefix: crv                    # 键前缀（多实例共用 Redis 时隔离）
'use strict';
const net = require('net');
const { InProcessQueue, JOB_TTL_MS, TERMINAL_STATUSES } = require('./inqueue');

// ---- 最小 RESP 客户端 ----
class RedisClient {
  constructor({ url = 'redis://127.0.0.1:6379', timeoutMs = 0, legacyQueueUrl = false } = {}) {
    const u = new URL(url);
    this.host = u.hostname.replace(/^\[|\]$/g, '') || '127.0.0.1';
    this.port = Number(u.port) || 6379;
    this.password = u.searchParams.get('password') || (legacyQueueUrl ? '' : decodeURIComponent(u.password));
    this.username = legacyQueueUrl ? '' : decodeURIComponent(u.username);
    this.db = legacyQueueUrl ? '' : u.pathname.slice(1);
    this.timeoutMs = timeoutMs;
    this.sock = null;
    this.pending = [];
    this.buf = Buffer.alloc(0);
    this.connecting = null;
  }
  _connect() {
    if (this.connecting) return this.connecting;
    if (this.sock) return this.sock.destroyed ? Promise.reject(new Error('Redis 连接正在关闭')) : Promise.resolve();
    const sock = net.createConnection({ host: this.host, port: this.port });
    this.sock = sock;
    sock.setNoDelay(true);
    this.buf = Buffer.alloc(0);
    this.connecting = new Promise((resolve, reject) => {
      const timer = this.timeoutMs && setTimeout(() => sock.destroy(new Error('连接 Redis 超时')), this.timeoutMs);
      const fail = e => {
        clearTimeout(timer);
        if (this.sock !== sock) return;
        this.sock = null;
        this.connecting = null;
        const error = new Error('Redis 连接失败：' + e.message);
        for (const entry of this.pending.splice(0)) entry.reject(error);
        reject(error);
      };
      sock.once('error', fail);
      sock.once('close', () => fail(new Error('连接已关闭')));
      sock.on('data', d => {
        if (this.sock !== sock) return;
        this.buf = Buffer.concat([this.buf, d]);
        this._parse();
      });
      sock.once('connect', async () => {
        try {
          if (this.password) await this._raw(this.username ? ['AUTH', this.username, this.password] : ['AUTH', this.password]);
          if (this.db) await this._raw(['SELECT', this.db]);
          clearTimeout(timer);
          this.connecting = null;
          resolve();
        } catch (e) { sock.destroy(); return fail(e); }
      });
    });
    return this.connecting;
  }
  close() { this.sock?.destroy(); }
  // RESP 数组命令编码（每项 bulk string）
  static encode(args) {
    let out = '*' + args.length + '\r\n';
    for (const a of args) {
      const s = String(a);
      out += '$' + Buffer.byteLength(s) + '\r\n' + s + '\r\n';
    }
    return out;
  }
  // 极简应答解析器：支持 + - : $ *
  _parse() {
    // RESP 的长度按字节计。列表或中文日志跨 TCP 分片时，只消费完整应答。
    const read = offset => {
      const end = this.buf.indexOf('\r\n', offset);
      if (end < 0) return null;
      const type = String.fromCharCode(this.buf[offset]);
      const value = this.buf.toString('utf8', offset + 1, end);
      let next = end + 2;
      if (type === '$' && Number(value) >= 0) {
        const stop = next + Number(value);
        if (this.buf.length < stop + 2) return null;
        return { value: this.buf.toString('utf8', next, stop), next: stop + 2 };
      }
      if (type === '*') {
        const items = [];
        for (let i = 0; i < Number(value); i++) {
          const item = read(next);
          if (!item) return null;
          items.push(item.value);
          next = item.next;
        }
        return { value: items, next };
      }
      return { value: type === '$' ? null : type === ':' ? Number(value) : value, error: type === '-', next };
    };
    while (this.pending.length) {
      const reply = read(0);
      if (!reply) break;
      this.buf = this.buf.subarray(reply.next);
      const request = this.pending.shift();
      if (reply.error) request.reject(new Error('Redis：' + reply.value));
      else request.resolve(reply.value);
    }
  }
  async cmd(...args) {
    await this._connect();
    return this._raw(args);
  }
  _raw(args) {
    const sock = this.sock;
    if (!sock || sock.destroyed) return Promise.reject(new Error('Redis 连接已关闭'));
    return new Promise((resolve, reject) => {
      // 超时后整个 socket 作废，迟到的 RESP 回复绝不能被交给下一条命令。
      const timer = this.timeoutMs && setTimeout(() => sock.destroy(new Error('Redis 命令超时')), this.timeoutMs);
      this.pending.push({
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: e => { clearTimeout(timer); reject(e); }
      });
      sock.write(RedisClient.encode(args));
    });
  }
}

class RedisQueue extends InProcessQueue {
  constructor(redisCfg, metaRepo, { concurrency } = {}) {
    super(metaRepo, { concurrency });
    const c = redisCfg || {};
    // 单机队列沿用原 URL 解释（DB 0、password 查询参数），升级后读回原来的任务。
    this.redis = new RedisClient({ url: c.url || 'redis://127.0.0.1:6379', legacyQueueUrl: true });
    this.rprefix = (c.prefix || 'crv') + ':';
    // 启动握手：失败即抛明确错误（不静默降级，契约铁律）
    this.ready = this.redis.cmd('PING').then(r => {
      if (r !== 'PONG') throw new Error('Redis PING 异常应答');
    }).catch(e => {
      throw new Error('Redis 队列连接失败（' + this.redis.host + ':' + this.redis.port + '）：' + e.message);
    });
  }
  _jobKey(id) { return this.rprefix + 'job:' + id; }
  _waitKey() { return this.rprefix + 'jobs:waiting'; }

  async _writeJob(job) {
    await this.ready;
    await this.redis.cmd('SET', this._jobKey(job.id), JSON.stringify(job));
  }
  async _pushWaiting(id) {
    try { await this.ready; await this.redis.cmd('RPUSH', this._waitKey(), id); } catch (e) { /* 忽略 */ }
  }
  async get(id) {
    const j = this.known.get(id);
    if (j) return j;
    try {
      await this.ready;
      const raw = await this.redis.cmd('GET', this._jobKey(id));
      const job = raw ? JSON.parse(raw) : null;
      return job;
    } catch (e) { return null; }
  }
  async listJobs() {
    await this.ready;
    const ids = [...new Set(await this.redis.cmd('LRANGE', this._waitKey(), '0', '-1'))];
    const rows = new Map();
    for (let i = 0; i < ids.length; i += 128) {
      const values = await this.redis.cmd('MGET', ...ids.slice(i, i + 128).map(id => this._jobKey(id)));
      for (const raw of values) {
        if (!raw) continue;
        const job = JSON.parse(raw);
        rows.set(job.id, job);
      }
    }
    // enqueue 同步返回，首次 SET 可能还在路上。
    for (const [id, job] of this.known) rows.set(id, job);
    return [...rows.values()];
  }
  async resume() {
    await this.ready;
    let resumed = 0;
    try {
      for (const job of await this.listJobs()) {
        if (TERMINAL_STATUSES.includes(job.status) && Date.now() - Date.parse(job.updatedAt || job.createdAt) > JOB_TTL_MS) {
          await this.redis.cmd('LREM', this._waitKey(), 0, job.id);
          await this.redis.cmd('DEL', this._jobKey(job.id));
          this.known.delete(job.id);
          continue;
        }
        if (job.status !== 'pending' && job.status !== 'running') continue;
        this._load(job);
        job.status = 'pending';
        job.canceled = false;
        this.report(job, '服务重启，任务续跑');
        this.waiting.push(job.id);
        resumed++;
      }
    } catch (e) { console.error('[redis-queue] 恢复失败：' + e.message); }
    this._pump();
    return resumed;
  }
}

module.exports = { RedisQueue, RedisClient };
