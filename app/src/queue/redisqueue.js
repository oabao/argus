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
const { InProcessQueue } = require('./inqueue');

// ---- 最小 RESP 客户端 ----
class RedisClient {
  constructor({ url = 'redis://127.0.0.1:6379' } = {}) {
    const u = new URL(url);
    this.host = u.hostname || '127.0.0.1';
    this.port = Number(u.port) || 6379;
    this.password = u.searchParams.get('password') || '';
    this.sock = null;
    this.queue = [];        // 待发命令
    this.pending = [];      // {resolve, reject}
    this.buf = '';
    this.connecting = null;
  }
  _connect() {
    if (this.sock && !this.sock.destroyed) return Promise.resolve();
    if (this.connecting) return this.connecting;
    this.connecting = new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port });
      sock.setNoDelay(true);
      let failed = false;
      const onErr = e => {
        failed = true;
        this.sock = null; this.connecting = null;
        for (const p of this.pending) p.reject(new Error('Redis 连接失败：' + e.message));
        this.pending = [];
        sock.destroy();
        reject(new Error('Redis 连接失败：' + e.message));
      };
      sock.once('error', onErr);
      sock.once('connect', () => {
        this.sock = sock;
        this.buf = '';
        sock.on('data', d => { this.buf += d.toString('utf8'); this._parse(); });
        sock.once('close', () => { this.sock = null; this.connecting = null; });
        this.connecting = null;
        resolve();
      });
      sock.on('error', () => { /* 后续错误：下次调用重连 */ });
    });
    return this.connecting;
  }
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
    while (true) {
      const idx = this.buf.indexOf('\r\n');
      if (idx < 0) return;
      const line = this.buf.slice(0, idx);
      const type = line[0];
      const val = line.slice(1);
      if (type === '+' || type === '-') {
        this.buf = this.buf.slice(idx + 2);
        const p = this.pending.shift();
        if (!p) continue;
        type === '+' ? p.resolve(val) : p.reject(new Error('Redis：' + val));
      } else if (type === ':') {
        this.buf = this.buf.slice(idx + 2);
        const p = this.pending.shift();
        if (p) p.resolve(Number(val));
      } else if (type === '$') {
        const len = Number(val);
        if (len < 0) {
          this.buf = this.buf.slice(idx + 2);
          const p = this.pending.shift();
          if (p) p.resolve(null);
          continue;
        }
        if (this.buf.length < idx + 4 + len) return; // 数据未到齐
        const data = this.buf.slice(idx + 2, idx + 2 + len);
        this.buf = this.buf.slice(idx + 4 + len);
        const p = this.pending.shift();
        if (p) p.resolve(data);
      } else if (type === '*') {
        // 只用于 SCAN/LRANGE 之外的场景不出现；本实现不依赖数组应答（LRANGE 用 *，见下）
        const n = Number(val);
        if (n <= 0) {
          this.buf = this.buf.slice(idx + 2);
          const p = this.pending.shift();
          if (p) p.resolve([]);
          continue;
        }
        if (!this._arrayJobs) this._arrayJobs = [];
        if (!this._arrayCur) this._arrayCur = { n, items: [], p: this.pending.shift() };
        // 逐元素复用 $/解析逻辑太绕，这里单独处理：把剩余行交给通用循环
        this.buf = this.buf.slice(idx + 2);
        const job = this._arrayCur;
        while (job.items.length < job.n) {
          const i2 = this.buf.indexOf('\r\n');
          if (i2 < 0) { this._arrayCur = job; return; }
          const l2 = this.buf.slice(0, i2);
          if (l2[0] === '$') {
            const l = Number(l2.slice(1));
            if (l < 0) { job.items.push(null); this.buf = this.buf.slice(i2 + 2); continue; }
            if (this.buf.length < i2 + 4 + l) { this._arrayCur = job; return; }
            job.items.push(this.buf.slice(i2 + 2, i2 + 2 + l));
            this.buf = this.buf.slice(i2 + 4 + l);
          } else { // 数值 / 简单串（防御）
            job.items.push(l2.slice(1));
            this.buf = this.buf.slice(i2 + 2);
          }
        }
        this._arrayCur = null;
        if (job.p) job.p.resolve(job.items);
      } else {
        this.buf = this.buf.slice(idx + 2); // 未知行跳过
      }
    }
  }
  async cmd(...args) {
    await this._connect();
    if (this.password && !this._authed) {
      await this._raw(['AUTH', this.password]);
      this._authed = true;
    }
    return this._raw(args);
  }
  _raw(args) {
    return new Promise((resolve, reject) => {
      try {
        this.pending.push({ resolve, reject });
        this.sock.write(RedisClient.encode(args));
      } catch (e) { this.pending.pop(); reject(e); }
    });
  }
}

class RedisQueue extends InProcessQueue {
  constructor(redisCfg, metaRepo, { concurrency } = {}) {
    super(metaRepo, { concurrency });
    const c = redisCfg || {};
    this.redis = new RedisClient({ url: c.url || 'redis://127.0.0.1:6379' });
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

  async _persist(job) {
    try {
      await this.ready;
      await this.redis.cmd('SET', this._jobKey(job.id), JSON.stringify(job));
    } catch (e) { /* 持久化失败不阻断任务本身，日志见 stderr */ 
      console.error('[redis-queue] 持久化失败：' + e.message); }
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
      if (job) this.known.set(id, job);
      return job;
    } catch (e) { return null; }
  }
  async resume() {
    await this.ready;
    let resumed = 0;
    try {
      const ids = await this.redis.cmd('LRANGE', this._waitKey(), '0', '-1') || [];
      for (const id of ids) {
        const raw = await this.redis.cmd('GET', this._jobKey(id));
        if (!raw) continue;
        const job = JSON.parse(raw);
        if (job.status !== 'pending' && job.status !== 'running') continue;
        this._load(job);
        job.status = 'pending';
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
