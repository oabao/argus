// tests/checks/c45-cancel-watchdog.js —— 「停止」必须真的停（QUE-03）+ 组合来源文案（EXP-05）
//
// 用户真报障（2026-12-05，内网 GitLab 真实 MR）：
//   ① 点「停止」后任务卡片显示「已取消：剩余 4 个文件未处理」，
//      但再点「生成 AI 说明」时弹窗说「这份评审已有一个任务在跑」——
//      两个界面互相矛盾，而且那个任务十几分钟都停在「运行中 20%」。
//   ② 明明只选了「评审组合 default」，进度却写「已勾选 2 个生成器（main-model、a5cfdc7d9）」，
//      看起来像平台自作主张加了主模型。
//
// 根因 ①（实测）：`cancel()` 对 running 任务只做 `job.canceled = true`，**status 仍是 running**；
//   要等 handler 在**文件边界**检查 isCanceled 才退出。用户那个任务卡在一次模型调用里
//   （网络卡住时 fetch 的 abort 可能不生效），永远走不到文件边界 →
//   任务永远 running + 并发槽永不释放 + activeOnly 仍把它算作「在跑」。
// 根因 ②：payload 里没有 preset 字段，进度文案只能写「已勾选 N 个生成器」。
'use strict';
const fs = require('fs');
const path = require('path');
const H = require('../lib/harness');
const { ROOT } = H;
const R = H.createRunner('取消兜底 + 组合来源文案（QUE-03 / EXP-05）');

// 内存版 MetadataRepo（与 storage/metadata 的文件口径一致：存 JSON 字符串）
function memMeta() {
  const box = new Map();
  return {
    put(col, obj) { box.set(col + '.' + obj.id, JSON.stringify(obj)); return obj; },
    get(col, id) { const v = box.get(col + '.' + id); return v ? JSON.parse(v) : null; },
    delete(col, id) { box.delete(col + '.' + id); },
    list(col) {
      return [...box].filter(([k]) => k.startsWith(col + '.')).map(([, v]) => JSON.parse(v));
    }
  };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  R.begin();
  const { InProcessQueue } = require(path.join(ROOT, 'app/src/queue/inqueue.js'));

  try {
    // ==================== QUE-03：卡住的 running 任务必须能被强制终结 ====================
    // 造一个「永远不返回」的 handler —— 等价于卡死在一次模型调用里，
    // 它永远不会执行到 isCanceled() 检查点。
    {
      const meta = memMeta();
      const q = new InProcessQueue(meta, { concurrency: 1 });
      q.cancelGraceMs = 200;   // 测试里把宽限期调小（生产是 10s）
      let started = 0;
      q.on('stuck', async () => { started++; await new Promise(() => {}); });   // 永不 resolve
      q.enqueue('stuck', { key: 'k-stuck' }, '卡住的任务');
      await sleep(120);
      const [job] = await q.listByKey('k-stuck');
      await R.checkAsync('QUE-03 前置：任务确实进入 running（模拟卡在一次调用里）',
        !!job && job.status === 'running' && started === 1, JSON.stringify({ status: job && job.status, started }));

      q.cancel(job.id);
      const right = await q.get(job.id);
      await R.checkAsync('QUE-03 点停止后立刻标记为「已请求取消」（界面能马上给出反馈）',
        !!right && right.canceled === true, JSON.stringify({ canceled: right && right.canceled }));

      // 关键：宽限期过后必须被强制终结，不能让用户等十几分钟
      await sleep(400);
      const after = await q.get(job.id);
      await R.checkAsync('QUE-03 卡住的任务在宽限期后被强制终结（status 变成 canceled，不是永远 running）',
        !!after && after.status === 'canceled' && after.done === true,
        JSON.stringify({ status: after && after.status, done: after && after.done }));
      await R.checkAsync('QUE-03 强制终结时在进度里如实说明（用户知道发生了什么）',
        !!(after && (after.progress || []).some(l => /强制终止/.test(String(l)))),
        JSON.stringify((after && after.progress || []).slice(-2)));

      // 并发槽必须归还 —— 否则后面所有任务都不再执行
      await R.checkAsync('QUE-03 强制终结后并发槽已归还（active 回到 0）',
        q.active === 0, 'active=' + q.active);

      // 队列还能继续干活：新任务必须能跑起来
      let ran = false;
      q.on('ok', async () => { ran = true; });
      q.enqueue('ok', { key: 'k-ok' }, '后续任务');
      await sleep(150);
      await R.checkAsync('QUE-03 强制终结后队列还能继续跑新任务（不会就此瘫痪）',
        ran === true, 'ran=' + ran);
    }

    // ==================== QUE-03b：已点停止的任务不算「还有任务在跑」 ====================
    {
      const meta = memMeta();
      const q = new InProcessQueue(meta, { concurrency: 2 });
      q.cancelGraceMs = 5000;   // 故意设很长：验证「还没强制终结前就已不再算在跑」
      q.on('stuck2', async () => { await new Promise(() => {}); });
      q.enqueue('stuck2', { key: 'k-dup' }, '卡住的任务');
      await sleep(120);
      const [job] = await q.listByKey('k-dup');
      q.cancel(job.id);
      await sleep(60);
      const active = await q.listByKey('k-dup', { activeOnly: true });
      await R.checkAsync('QUE-03b 已点「停止」的任务不再算「在跑」（不再挡新任务，界面也不会自相矛盾）',
        active.filter(j => j.id === job.id).length === 0,
        JSON.stringify(active.map(j => ({ id: j.id, status: j.status, canceled: j.canceled }))));
    }

    // ==================== EXP-05：组合来源文案 ====================
    {
      const ex = fs.readFileSync(path.join(ROOT, 'app/src/engine/explainer.js'), 'utf8');
      await R.checkAsync('EXP-05 选了组合时，进度说明「组合展开为 N 个生成器」（不是「已勾选」）',
        /组合「.*」展开为/.test(ex), '找不到「组合「…」展开为」文案');
      await R.checkAsync('EXP-05 手动勾选时仍说「已勾选」（两种来源要能区分）',
        /已勾选 \$\{gens\.length\} 个生成器/.test(ex), '找不到「已勾选」文案');
      const trg = fs.readFileSync(path.join(ROOT, 'app/src/trigger/trigger.js'), 'utf8');
      await R.checkAsync('EXP-05 payload 里带上组合 id（否则说明侧无从判断来源）',
        /payload\.preset = px\.preset/.test(trg), '找不到 payload.preset 赋值');
    }
  } catch (e) {
    await R.checkAsync('用例未抛异常', false, (e && e.message) || String(e));
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
