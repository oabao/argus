// 站点内每种调用一把信号量。Redis 时间决定排队截止、续租和崩溃回收。
'use strict';
const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const { gateBusy } = require('./gate');

const STEP = `
if redis.replicate_commands then redis.replicate_commands() end
local holders, queue, deadlines, meta = unpack(KEYS)
local op, token = ARGV[1], ARGV[2]
local max, wait, lease = tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5])
local t = redis.call('TIME')
local now = tonumber(t[1])*1000 + math.floor(tonumber(t[2])/1000)
redis.call('ZREMRANGEBYSCORE', holders, '-inf', now)
for _,id in ipairs(redis.call('ZRANGEBYSCORE', deadlines, '-inf', now)) do
  redis.call('ZREM', queue, id)
end
redis.call('ZREMRANGEBYSCORE', deadlines, '-inf', now)
local active, waiting = redis.call('ZCARD', holders), redis.call('ZCARD', queue)
local peak = tonumber(redis.call('HGET', meta, 'peak')) or 0
if op == 'stats' then return {active, active+waiting > 0 and tonumber(redis.call('HGET',meta,'max')) or max, waiting, peak} end
if op == 'release' then return redis.call('ZREM', holders, token) end
if op == 'renew' then
  if not redis.call('ZSCORE', holders, token) then return 0 end
  redis.call('ZADD', holders, now+lease, token)
  return 1
end
if op == 'join' then
  if active+waiting == 0 then
    redis.call('HSET', meta, 'max', max, 'seq', 0)
  elseif tonumber(redis.call('HGET',meta,'max')) ~= max then
    return redis.error_reply('gate max differs between replicas')
  end
  redis.call('ZADD', queue, redis.call('HINCRBY', meta, 'seq', 1), token)
  redis.call('ZADD', deadlines, now+(wait > 0 and wait or lease), token)
elseif not redis.call('ZSCORE', queue, token) then
  return -1
elseif wait == 0 then
  redis.call('ZADD', deadlines, now+lease, token)
end
if active < max and redis.call('ZRANGE',queue,0,0)[1] == token then
  redis.call('ZREM', queue, token)
  redis.call('ZREM', deadlines, token)
  redis.call('ZADD', holders, now+lease, token)
  if active+1 > peak then redis.call('HSET', meta, 'peak', active+1) end
  return 1
end
return 0`;

function createRedisGate({ redis, prefix = 'crv', siteId, name, limit, waitMs = 0, leaseMs = 30000 }) {
  const max = Number(limit ?? 8), wait = Number(waitMs), lease = Number(leaseMs);
  if (!siteId || !redis) throw new Error('Redis 闸门需要 siteId 和 Redis 连接');
  if (!Number.isSafeInteger(max) || max < 1) throw new Error('gate.' + name + ' 必须为正整数');
  if (!Number.isSafeInteger(wait) || wait < 0) throw new Error('gate.waitMs 必须为非负整数');
  if (!Number.isSafeInteger(lease) || lease < 300 || lease > 2147483647) throw new Error('gate.leaseMs 必须在 300 至 2147483647 毫秒之间');
  const base = encodeURIComponent(prefix) + ':gate:{' + encodeURIComponent(siteId) + ':' + name + '}:';
  const keys = ['holders', 'queue', 'deadlines', 'meta'].map(s => base + s);
  const owner = randomUUID();
  const held = new Map();
  const unavailable = reason => Object.assign(new Error('Redis 全局闸门 ' + name + ' 不可用：' + reason), { code: 'GATE_UNAVAILABLE', status: 503 });
  async function step(op, token = '') {
    try { return await redis.cmd('EVAL', STEP, keys.length, ...keys, op, token, max, wait, lease); }
    catch (e) { throw unavailable(e.message); }
  }

  // 以发出 EVAL 的本机单调时间为保守起点。即使续租应答丢失，也在旧租期内中止实际调用。
  function keep(token, sent, manual) {
    const ctrl = new AbortController();
    let heartbeat, expiry, stopped = false;
    function stop() { stopped = true; clearTimeout(heartbeat); clearTimeout(expiry); }
    function lose(error) {
      if (stopped) return;
      stop();
      held.delete(token);
      ctrl.abort(error);
      console.error('[redis-gate] ' + error.message);
    }
    function arm(start) {
      const left = start + lease - performance.now();
      if (left <= 0) { lose(unavailable('令牌已经到期')); return; }
      clearTimeout(expiry);
      expiry = setTimeout(() => lose(unavailable('令牌续租超时')), left);
      heartbeat = setTimeout(async () => {
        const at = performance.now();
        try {
          const ok = await step('renew', token);
          if (!ok) lose(unavailable('令牌已回收'));
          else if (!stopped) arm(at);
        } catch (e) { return lose(e); }
      }, Math.min(lease / 3, left / 2));
      heartbeat.unref();
      expiry.unref();
    }
    held.set(token, { ctrl, stop, manual });
    arm(sent);
    ctrl.signal.throwIfAborted();
  }

  async function reserve(manual) {
    const token = owner + '/' + randomUUID();
    let op = 'join';
    for (;;) {
      const sent = performance.now();
      const state = await step(op, token);
      if (state === 1) { keep(token, sent, manual); return token; }
      if (state === -1) throw gateBusy(max, wait);
      op = 'poll';
      await delay(Math.min(50, wait || 50, lease / 4));
    }
  }

  const acquire = () => reserve(true);
  async function release(token) {
    // 兼容 acquire()/release() 配对；无参释放不能提前归还同进程 run() 的令牌。
    if (token === undefined) {
      for (const [id, entry] of held) if (entry.manual) { token = id; break; }
    }
    const entry = held.get(token);
    if (!entry) return;
    entry.stop();
    held.delete(token);
    await step('release', token);
  }

  async function run(fn) {
    const token = await reserve(false);
    const signal = held.get(token).ctrl.signal;
    try {
      const result = await fn(signal);
      signal.throwIfAborted();
      return result;
    } finally { await release(token); }
  }

  async function stats() {
    const [inflight, limit, waiting, peak] = await step('stats');
    return { inflight, max: limit, waiting, peak };
  }

  return { acquire, release, run, stats };
}

module.exports = { createRedisGate };
