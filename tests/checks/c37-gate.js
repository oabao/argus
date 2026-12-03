// tests/checks/c37-gate.js —— 全局并发闸门（engine/gate.js）+ 与 llm.js 的接线
//
// 为什么单独立一个用例：闸门是「唯一硬边界」，它错了不会报错，只会**悄悄不生效** ——
// 用户配了 gate.llm=8 却发出 80 路请求，网关 429 的时候没人会怀疑到这一层。
// 这里把它的四个承诺逐条钉住：
//   GATE-01 峰值不越界：20 个任务、max=4 → 实测峰值恰好 4（不是 20，也不是 1）
//   GATE-02 max=1 时严格串行：两段时间区间不重叠
//   GATE-03 排队可见：stats().waiting 在排队期间 > 0，且排完后归零
//   GATE-04 等太久明确拒绝：waitMs 到期抛 GATE_BUSY（而不是永远挂着）
//   GATE-05 不丢请求：20 个任务全部拿到自己的返回值（顺序与集合都对）
//   GATE-06 多释放不会把计数弄成负数（漏 release 才会，这里防的是「重复 release」把闸门撑开）
//   GATE-07 与 llm.js 接线：注入 gate 后两条并发 llmChat 在 max=1 下串行
//   GATE-08 未注入闸门时行为不变（老部署 / 单测直调 createLlm）
'use strict';
const path = require('path');
const { createRunner, APP } = require('../lib/harness');
const { createGate } = require(path.join(APP, 'src/engine/gate.js'));

const R = createRunner('c37 全局并发闸门');
R.begin();

const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  // ---------- GATE-01 / 03 / 05：峰值、排队可见、不丢请求 ----------
  {
    const g = createGate(4, 0);
    const order = [];
    const t0 = Date.now();
    const jobs = Array.from({ length: 20 }, (_, i) => g.run(async () => {
      order.push(i);
      await sleep(30);
      return 'v' + i;
    }));
    await sleep(10);                       // 让第一批进槽、其余排队
    const mid = g.stats();
    const results = await Promise.all(jobs);
    const s = g.stats();
    R.check('GATE-01 20 个任务 max=4：实测峰值恰好 4（不越界、也没退化成串行）',
      s.peak === 4, JSON.stringify(s));
    R.check('GATE-01 全部完成后 inflight 归零', s.inflight === 0, JSON.stringify(s));
    R.check('GATE-03 排队期间 stats().waiting > 0（用户能看到「在等」）',
      mid.waiting > 0, JSON.stringify(mid));
    R.check('GATE-03 排完后 waiting 归零', s.waiting === 0, JSON.stringify(s));
    R.check('GATE-05 20 个任务全部拿到自己的返回值（不丢、不串）',
      results.length === 20 && results.every((v, i) => v === 'v' + i) && new Set(order).size === 20,
      JSON.stringify(results.slice(0, 3)) + ' / unique=' + new Set(order).size);
    R.check('GATE-01 stats 里带 max（前端要展示「上限 8」）', s.max === 4, JSON.stringify(s));
    const ms = Date.now() - t0;
    R.check('GATE-01 20 个 30ms 任务在 max=4 下约 5 批完成（<600ms，证明真的并发了）',
      ms < 600, ms + 'ms');
  }

  // ---------- GATE-02：max=1 严格串行 ----------
  {
    const g = createGate(1, 0);
    const spans = [];
    const mk = (i) => g.run(async () => {
      const a = Date.now();
      await sleep(40);
      spans.push([a, Date.now(), i]);
      return i;
    });
    await Promise.all([mk(0), mk(1), mk(2)]);
    spans.sort((x, y) => x[0] - y[0]);
    let overlap = false;
    for (let i = 1; i < spans.length; i++) if (spans[i][0] < spans[i - 1][1]) overlap = true;
    R.check('GATE-02 max=1：三段执行区间互不重叠（严格串行）', !overlap && spans.length === 3, JSON.stringify(spans));
    R.check('GATE-02 max=1 时 peak 也是 1', g.stats().peak === 1, JSON.stringify(g.stats()));
  }

  // ---------- GATE-04：等太久抛 GATE_BUSY ----------
  {
    const g = createGate(1, 120);          // 上限 1，排队只等 120ms
    let busy = null;
    const hold = g.run(() => sleep(400));  // 先占住唯一的槽
    const wait = g.run(() => 'never').catch(e => { busy = e; return null; });
    await Promise.all([hold, wait]);
    R.check('GATE-04 排队超时抛错且 code=GATE_BUSY（不干等到 HTTP 超时）',
      !!busy && busy.code === 'GATE_BUSY', busy ? String(busy.message) : '没有抛错');
    R.check('GATE-04 报错文案说清上限与等待时长（用户能据此重试）',
      !!busy && /全局并发上限/.test(busy.message) && /\d+s/.test(busy.message), busy && busy.message);
    R.check('GATE-04 被拒的请求不会占着槽（排队队列已清空）', g.stats().waiting === 0, JSON.stringify(g.stats()));
  }

  // ---------- GATE-04b：waitMs=0 表示「无限等」（不主动拒绝） ----------
  {
    const g = createGate(1, 0);
    let done = false;
    const hold = g.run(() => sleep(60));
    const wait = g.run(() => { done = true; });
    await Promise.all([hold, wait]);
    R.check('GATE-04b waitMs=0 时不拒绝、照常排队执行', done, 'n/a');
  }

  // ---------- GATE-06：重复 release 不会把计数弄成负数 / 把闸门撑开 ----------
  {
    const g = createGate(1, 0);
    g.release();                            // 没人 acquire 就 release（误用）
    R.check('GATE-06 多释放一次：inflight 夹在 0（不会变成 -1）', g.stats().inflight === 0, JSON.stringify(g.stats()));
    const ok = await g.run(() => 'x');
    R.check('GATE-06 误用之后仍然能正常跑（闸门没被弄坏）', ok === 'x', String(ok));
  }

  // ---------- GATE-07 / 08：与 llm.js 的接线 ----------
  // 用假 fetch 顶掉全局 fetch：只关心「同时在飞的请求数」，不关心请求内容。
  const llmMod = require(path.join(APP, 'src/engine/llm.js'));
  const realFetch = global.fetch;
  let inflight = 0, peak = 0;
  global.fetch = async () => {
    inflight++;
    peak = Math.max(peak, inflight);
    await sleep(60);
    inflight--;
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify({ choices: [{ message: { content: 'pong' } }] })
    };
  };
  try {
    const os = require('os'), fs = require('fs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-llm-'));
    const llm = llmMod.createLlm(dir);
    // 配一个能过 resolveReviewModel 的最小设置（真实 key 无所谓：fetch 被顶掉了）
    llm.saveSettings({
      reviewModels: [{ id: 'main-model', name: 'fake', provider: 'custom', model: 'm', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'sk-x', enabled: true }],
      reviewAgents: [], defaultModelId: 'main-model', defaultAgentId: '', concurrency: { model: 3, agent: 2, score: 4 }
    });
    // GATE-08：没注入闸门 → 两条并发请求同时飞（peak=2）
    peak = 0; inflight = 0;
    await Promise.all([llm.llmChat([{ role: 'user', content: 'a' }]), llm.llmChat([{ role: 'user', content: 'b' }])]);
    R.check('GATE-08 未注入闸门时行为不变（两条请求并行，peak=2）', peak === 2, 'peak=' + peak);

    // GATE-07：注入 max=1 的闸门 → 两条并发请求被串成一条
    const g1 = createGate(1, 0);
    llmMod.setLlmGate(g1);
    peak = 0; inflight = 0;
    await Promise.all([llm.llmChat([{ role: 'user', content: 'a' }]), llm.llmChat([{ role: 'user', content: 'b' }])]);
    R.check('GATE-07 注入 gate.llm=1 后，两条并发 llmChat 串行（端点侧 peak=1）', peak === 1, 'peak=' + peak);
    R.check('GATE-07 闸门统计与实测一致（peak=1、inflight 归零）',
      g1.stats().peak === 1 && g1.stats().inflight === 0, JSON.stringify(g1.stats()));

    // GATE-07b：20 条并发 + max=4 → 端点侧峰值 ≤ 4，且全部成功（重试不额外占槽）
    const g4 = createGate(4, 0);
    llmMod.setLlmGate(g4);
    peak = 0; inflight = 0;
    const outs = await Promise.all(Array.from({ length: 20 }, (_, i) =>
      llm.llmChat([{ role: 'user', content: 'n' + i }])));
    R.check('GATE-07b 20 条并发 llmChat + max=4：端点侧峰值 ≤ 4', peak <= 4, 'peak=' + peak);
    R.check('GATE-07b 20 条全部成功返回（闸门不丢请求）',
      outs.length === 20 && outs.every(o => o === 'pong'), JSON.stringify(outs.slice(0, 3)));
    R.check('GATE-07b 跑完后 inflight 归零', g4.stats().inflight === 0, JSON.stringify(g4.stats()));

    // GATE-07c：**重试不额外占槽** —— 这是「闸门放在重试之外」的全部理由。
    // 让第一个请求的网络层失败一次（触发 llm 的重试），在 gate.llm=1 下如果重试要再抢一个槽，
    // 它会永远排在「自己的第一次尝试」后面 → 死锁。所以这里既断言「能跑通」也断言「端点侧 peak=1」。
    const g1b = createGate(1, 0);
    llmMod.setLlmGate(g1b);
    let failOnce = true;
    const realFetch2 = global.fetch;
    peak = 0; inflight = 0;
    let attempts = 0;
    global.fetch = async () => {
      attempts++;
      const first = failOnce;
      failOnce = false;
      inflight++;
      peak = Math.max(peak, inflight);
      await sleep(40);
      inflight--;
      if (first) {
        const err = new Error('fetch failed');
        err.cause = { code: 'ECONNRESET' };      // isRetryableNetError 认这个
        throw err;
      }
      return {
        ok: true, status: 200, headers: { get: () => 'application/json' },
        text: async () => JSON.stringify({ choices: [{ message: { content: 'pong-after-retry' } }] })
      };
    };
    try {
      const two = await Promise.all([
        llm.llmChat([{ role: 'user', content: 'r1' }]),
        llm.llmChat([{ role: 'user', content: 'r2' }])
      ]);
      R.check('GATE-07c 网络层失败重试 1 次后成功（gate.llm=1 下没有自己把自己卡死）',
        two.every(x => x === 'pong-after-retry') && attempts === 3, JSON.stringify({ two, attempts }));
      R.check('GATE-07c 重试没有额外占槽（端点侧峰值仍是 1）', peak === 1, 'peak=' + peak + ' attempts=' + attempts);
      R.check('GATE-07c 闸门计数归零（重试路径也没漏 release）',
        g1b.stats().inflight === 0 && g1b.stats().peak === 1, JSON.stringify(g1b.stats()));
    } finally {
      global.fetch = realFetch2;
    }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* silent-ok: 临时目录清理失败不影响结论 */ }
  } finally {
    global.fetch = realFetch;
    llmMod.setLlmGate(null);                // 别把闸门留给同进程后续用例
  }

  const fail = R.done();
  process.exit(fail ? 1 : 0);
})();
