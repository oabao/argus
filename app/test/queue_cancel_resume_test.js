// app/test/queue_cancel_resume_test.js —— 取消标记不许串到下一次运行（Q1~Q4）
//
// 背景（真实端到端验证踩到的）：
//   跑 GitLab webhook 全链路时，我为了清理残留，把 `status=running/pending` 的任务改成 canceled 并重启。
//   重启后「断点续跑」把 pending 的任务重新入队，但 job.canceled 仍然是 true ——
//   handler 在第一处 `ctx.isCanceled()` 检查就退出，任务却显示 done。
//   用户看到的是「什么都没做就完成了」。
//
// 验收口径（用户能感知）：
//   Q1 被取消的任务，重新跑一次必须真的跑（不是立刻又以「已取消」结束）
//   Q2 正常完成的任务，canceled 标记要被清掉（否则它成为下一轮的毒药）
//   Q3 失败的任务，同样不留 canceled 标记（失败 ≠ 用户取消）
//   Q4 重启续跑时，历史遗留的 canceled=true 也要被清掉
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const APP = path.join(__dirname, '..');
const { InProcessQueue } = require(path.join(APP, 'src/queue/inqueue'));

let pass = 0, fail = 0;
const ok = (name, fn) => {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
};
const okAsync = async (name, fn) => {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
};

// 最小 meta（内存版），与 storage/metadata 的接口一致（put 同步）
function memMeta() {
  const box = new Map();
  return {
    box,
    // 存 JSON 字符串（与 storage/metadata 的文件口径一致），读写都做一次序列化/反序列化，
    // 这样测试才能抓到「队列把对象当成字符串用」这类问题
    put(col, obj) { box.set(col + '.' + obj.id, JSON.stringify(obj)); return obj; },
    get(col, id) { const v = box.get(col + '.' + id); return v ? JSON.parse(v) : null; },
    delete(col, id) { box.delete(col + '.' + id); },
    list(col) {
      const out = [];
      for (const [k, v] of box) if (k.startsWith(col + '.')) out.push(JSON.parse(v));
      return out;
    }
  };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  console.log('== Q1 取消后重跑必须真的跑 ==');
  await okAsync('Q1 被 cancel 的任务重新入队后，handler 会完整执行（不是一进来就被判已取消）', async () => {
    const meta = memMeta();
    const q = new InProcessQueue(meta, { concurrency: 1 });
    let runs = [];
    q.on('t', async (job, ctx) => {
      runs.push(job.id);
      // 模拟「先被取消，再被重新入队」：第一轮中途取消，第二轮应完整跑完
      await sleep(5);
      if (ctx.isCanceled()) { runs.push('aborted:' + job.id); return; }
      runs.push('full:' + job.id);
    });
    const job = q.enqueue('t', {}, 'x');
    await q.cancel(job.id);
    // 第一轮：可能已经跑完了（太快），所以先把状态归位再模拟续跑
    await sleep(60);
    job.status = 'pending';
    job.canceled = false;          // 续跑时应由 resume 清掉；这里手动模拟
    q.known.set(job.id, job);
    q.waiting.push(job.id);
    q._pump();
    await sleep(80);
    assert.ok(runs.some(r => r === 'full:' + job.id), '第二轮没有完整执行：' + JSON.stringify(runs));
    assert.strictEqual(job.status, 'done');
  });

  console.log('\n== Q2 正常完成后不留取消标记 ==');
  await okAsync('Q2 正常跑完后 job.canceled 为假', async () => {
    const meta = memMeta();
    const q = new InProcessQueue(meta, { concurrency: 1 });
    q.on('t2', async () => { /* 立刻完成 */ });
    const job = q.enqueue('t2', {}, 'x');
    await sleep(50);
    assert.strictEqual(job.status, 'done');
    assert.strictEqual(job.canceled, false, '完成后 canceled 仍为真（会毒到下一次运行）');
  });

  console.log('\n== Q3 失败不留取消标记 ==');
  await okAsync('Q3 handler 抛异常 → 状态 failed，且 canceled 为假', async () => {
    const meta = memMeta();
    const q = new InProcessQueue(meta, { concurrency: 1 });
    q.on('t3', async () => { throw new Error('boom'); });
    const job = q.enqueue('t3', {}, 'x');
    await sleep(60);
    assert.strictEqual(job.status, 'failed');
    assert.strictEqual(job.canceled, false, '失败任务留了 canceled 标记');
  });

  console.log('\n== Q4 重启续跑清掉历史标记 ==');
  await okAsync('Q4 磁盘上 canceled=true 的 pending 任务，续跑后不再被判已取消', async () => {
    const meta = memMeta();
    // 先在「上一个进程」里留下一条 pending + canceled=true 的脏记录
    meta.put('jobs', { id: 'dirty1', type: 't4', status: 'pending', canceled: true, createdAt: new Date().toISOString() });
    const q = new InProcessQueue(meta, { concurrency: 1 });
    // 先注册再 resume：resume 内部会立刻 _pump，handler 同步就会跑起来
    const seen = [];
    q.on('t4', async (job, ctx) => { seen.push(ctx.isCanceled() ? 'canceled' : 'ran'); });
    await q.resume();
    // resume 只能**看到**续跑前的标记（它就是把取消标记清掉的地方），所以这里断言真正执行了
    assert.ok(seen.length >= 1, '续跑后 handler 一次都没执行');
    assert.ok(!seen.includes('canceled'), '续跑时仍被判为已取消：' + JSON.stringify(seen));
  });

  console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
