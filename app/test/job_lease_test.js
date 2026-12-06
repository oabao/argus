// test/job_lease_test.js —— 僵尸任务的租约判定（规范 §5.4）
//
// 规范原文：「running 状态可能因进程崩溃成为僵尸。队列需提供心跳与租约：
//   超过租约未续约 → 标记 reclaimable；不得无限期等待，也不得未经确认直接启动同 key 第二个任务。」
//
// 实测事故：任务 4e878cbbe14a 卡在 running（进程已死），
// /api/journey/generate 一直回 activeJob 把它挡回去，用户点按钮什么都没发生。
// 而 /api/jobs 因列表口径不同显示空闲 —— 两个接口自相矛盾。
'use strict';
const assert = require('assert');
const path = require('path');
const APP = path.join(__dirname, '..');
const { createQueue } = require(path.join(APP, 'src/queue/inqueue.js'));

let pass = 0, fail = 0;
// 支持同步与异步断言：await ok(...) 才能捕获 async 断言里的失败
// （踩坑：把 async 函数传给同步 ok，失败会变成 unhandledRejection，用例"看起来绿"）
const ok = async (n, fn) => {
  try { await fn(); pass++; console.log('  ✓ ' + n); }
  catch (e) { fail++; console.log('  ✗ ' + n + '\n      ' + (e.message || e)); }
};

const mk = () => createQueue({ meta: { get: async () => null, list: async () => [], put: async () => {}, delete: async () => {} } });
const ago = (ms) => new Date(Date.now() - ms).toISOString();

console.log('== 租约判定 ==');

(async () => {
await ok('L1 超过租约的 running 视为失效（不再挡新任务）', () => {
  const q = mk();
  assert.strictEqual(q._isStale({ status: 'running', updatedAt: ago(40 * 60 * 1000) }), true);
});

await ok('L2 刚更新的 running 不算失效', () => {
  const q = mk();
  assert.strictEqual(q._isStale({ status: 'running', updatedAt: new Date().toISOString() }), false);
});

await ok('L3 pending 不算失效（正常排队不能被杀）', () => {
  const q = mk();
  assert.strictEqual(q._isStale({ status: 'pending', updatedAt: ago(40 * 60 * 1000) }), false);
});

await ok('L4 已完成/失败/取消的任务不算失效', () => {
  const q = mk();
  for (const st of ['done', 'failed', 'canceled']) {
    assert.strictEqual(q._isStale({ status: st, updatedAt: ago(40 * 60 * 1000) }), false, st);
  }
});

await ok('L5 时间戳缺失或非法时不误判为失效（保守）', () => {
  const q = mk();
  assert.strictEqual(q._isStale({ status: 'running' }), false, '缺时间戳不应判死');
  assert.strictEqual(q._isStale({ status: 'running', updatedAt: 'not-a-date' }), false);
  assert.strictEqual(q._isStale(null), false);
});

await ok('L6 用 startedAt 兜底（老任务没有 updatedAt 时）', () => {
  const q = mk();
  assert.strictEqual(q._isStale({ status: 'running', startedAt: ago(40 * 60 * 1000) }), true);
});

await ok('L7 租约可用环境变量覆盖（运维排障）', () => {
  const q = mk();
  const old = process.env.CRV_JOB_LEASE_MS;
  try {
    process.env.CRV_JOB_LEASE_MS = String(60 * 1000);   // 1 分钟
    assert.strictEqual(q._isStale({ status: 'running', updatedAt: ago(2 * 60 * 1000) }), true,
      '1 分钟租约下，2 分钟没更新应判死');
    assert.strictEqual(q._isStale({ status: 'running', updatedAt: ago(30 * 1000) }), false,
      '30 秒没更新还在租约内');
  } finally {
    if (old === undefined) delete process.env.CRV_JOB_LEASE_MS; else process.env.CRV_JOB_LEASE_MS = old;
  }
});

await ok('L8 listByKey(activeOnly) 不返回失效任务', async () => {
  const q = mk();
  const jobs = [
    { id: 'a', status: 'running', updatedAt: ago(40 * 60 * 1000), payload: { key: 'k1' }, createdAt: ago(3600000) },
    { id: 'b', status: 'running', updatedAt: new Date().toISOString(), payload: { key: 'k1' }, createdAt: ago(1000) }
  ];
  q.meta = { list: async () => jobs, get: async () => null, put: async () => {}, delete: async () => {} };
  const rows = await q.listByKey('k1', { activeOnly: true });
  const ids = rows.map(x => x.id);
  assert.deepStrictEqual(ids, ['b'], '只应返回真正在跑的 b，实际 ' + JSON.stringify(ids));
});

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
})();
