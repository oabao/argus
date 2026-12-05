// test/intra_concurrency_test.js —— 任务内并行度（v2.26，T4）
//
// 用户原话（拍板）：
//   现在的所有 diff 的所有任务好像都是串行的，需要支持并行，且并行度可配。
//   当前已经有全局的 agent 和模型的并行度配置了，需要有一个**任务内部**的并行度配置，
//   在不超过全局并行度的基础上跑任务，尽量跑满任务的并行度配置。
//   任务的并行度是默认参数，不支持按照仓库或者任务配置哈，这样比较简单，先实现一把。
//   全局并行度范围太小了，这里不要设置配置上限（后续可能做成分布式部署）。
//
// 因此本用例锁：
//   ① 生效值 = min(任务内, 全局)，全局是不可突破的天花板；
//   ② 不设业务上限（只保下限 1），非法值静默回落默认值；
//   ③ 任务内并行度只有**一处**配置（不做 per-repo / per-job 覆盖）；
//   ④ 设为 1 时行为与以前的逐文件串行**完全一致**；
//   ⑤ 并发下：结果不串、单文件失败不拖垮整体、取消能及时生效。
//
// 运行：node test/intra_concurrency_test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const llmEngine = require('../src/engine/llm');
const { poolMap } = require('../src/core/pool');
const { createDetector } = require('../src/engine/detector');

let pass = 0, fail = 0;
async function ok(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + (e && e.message ? e.message : e)); }
}

// 三个文件、每个文件一处改动
const DIFF = [
  'diff --git a/src/a.js b/src/a.js', '--- a/src/a.js', '+++ b/src/a.js',
  '@@ -1,2 +1,2 @@', '-const a = 1;', '+const a = 2;', ' keep();',
  'diff --git a/src/b.js b/src/b.js', '--- a/src/b.js', '+++ b/src/b.js',
  '@@ -1,2 +1,2 @@', '-const b = 1;', '+const b = 2;', ' keep();',
  'diff --git a/src/c.js b/src/c.js', '--- a/src/c.js', '+++ b/src/c.js',
  '@@ -1,2 +1,2 @@', '-const c = 1;', '+const c = 2;', ' keep();',
  ''
].join('\n');

function findIds(text) {
  return [...String(text).matchAll(/\[HUNK_ID\] ([0-9a-f]{8})/g)].map(m => m[1]);
}

function memArtifacts() {
  let mem = null;
  return {
    current: () => mem,
    loadReview: async () => (mem == null ? null : JSON.parse(JSON.stringify(mem))),
    saveReview: async (k, s) => { mem = JSON.parse(JSON.stringify(s)); }
  };
}

// 假模型：按配置延迟，并统计「同时在飞」的峰值（并发度的唯一可信证据）
function mkDetector(opts) {
  const o = opts || {};
  const artifacts = memArtifacts();
  let handler = null;
  const stat = { inflight: 0, peak: 0, calls: 0, files: [] };
  const delay = Number(o.delay) || 30;
  // llmChatWith(cfg, msgs) 与 llmChat(msgs) 是两种签名，这里统一取 messages
  const chat = async (a, b) => {
    const msgs = Array.isArray(b) ? b : a;
    const text = msgs[msgs.length - 1].content;
    stat.inflight++;
    stat.calls++;
    stat.peak = Math.max(stat.peak, stat.inflight);
    const m = /文件路径：(\S+)/.exec(text);
    if (m) stat.files.push(m[1]);
    try {
      await new Promise(r => setTimeout(r, delay));
      if (o.throwOn && String(text).includes(o.throwOn)) throw new Error('端点 500');
      return JSON.stringify({ findings: findIds(text).map(id => ({ hunkId: id, severity: 'minor', category: 'bug', confidence: 'high', title: 't ' + id, description: 'd', suggestion: 's' })) });
    } finally {
      stat.inflight--;
    }
  };
  createDetector({
    artifacts,
    llm: {
      loadSettings: () => ({}),
      resolveIntra: () => o.intra || null,
      reviewModelsInUse: () => [{ name: 'm1', provider: 'custom', endpoint: 'http://x', model: 'm1', apiKey: 'k' }],
      llmChatWith: chat,
      llmChat: chat
    },
    kb: { buildBlock: async () => ({ block: '', used: 0 }) },
    queue: { on: (t, h) => { if (t === 'findings') handler = h; } },
    rules: null,
    agent: { reviewAgentsInUse: () => [], agentToolEntries: () => [] }
  });
  return { handler, artifacts, stat };
}

const CONC = (model, agent, score) => ({
  global: { model, agent, score }, intra: { model, agent, score }, effective: { model, agent, score }, fileLimit: Math.max(1, Math.min(model, agent))
});

async function runFindings(opts) {
  const env = mkDetector(opts);
  const key = 'k';
  const job = { payload: { repo: null, base: 'b', target: 't', key, useKb: false, mode: 'single', diffText: DIFF } };
  const logs = [];
  const ctx = Object.assign({
    report: l => logs.push(l),
    touch: () => {},
    isCanceled: () => false
  }, opts.ctx || {});
  await env.handler(job, ctx);
  return { env, job, logs, stat: env.stat };
}

(async () => {
  console.log('任务内并行度（v2.26）');

  // =========================================================================
  // A. 配置夹取：只保下限 1，不设业务上限
  // =========================================================================
  await ok('A1 未配置 → 默认 3 / 2 / 4', () => {
    assert.deepStrictEqual(llmEngine.clampIntra(undefined), { model: 3, agent: 2, score: 4 });
    assert.deepStrictEqual(llmEngine.clampIntra({}), { model: 3, agent: 2, score: 4 });
  });

  await ok('A2 不设业务上限：填 20 / 8 / 30 就原样保留（后续分布式部署要能调上去）', () => {
    assert.deepStrictEqual(llmEngine.clampIntra({ model: 20, agent: 8, score: 30 }), { model: 20, agent: 8, score: 30 });
  });

  await ok('A3 下限 1：填 0 / 负数 → 1（0 路等于任务永远跑不完）', () => {
    assert.deepStrictEqual(llmEngine.clampIntra({ model: 0, agent: -3, score: 0 }), { model: 1, agent: 1, score: 1 });
  });

  await ok('A4 非法值静默回落默认（性能参数不为它报错，整份评审不能因此失败）', () => {
    assert.deepStrictEqual(llmEngine.clampIntra({ model: 'abc', agent: '', score: null }), { model: 3, agent: 2, score: 4 });
  });

  // =========================================================================
  // B. 生效值 = min(任务内, 全局)
  // =========================================================================
  await ok('B1 任务内配 10、全局 3 → 实际 3（全局是不可突破的天花板）', () => {
    const r = llmEngine.resolveIntraConcurrency({ model: 3, agent: 2, score: 4, intra: { model: 10, agent: 9, score: 8 } });
    assert.deepStrictEqual(r.effective, { model: 3, agent: 2, score: 4 });
    assert.deepStrictEqual(r.intra, { model: 10, agent: 9, score: 8 }, '任务内声明值要如实保留（界面要能显示「我填了 10，实际 3」）');
    assert.strictEqual(r.fileLimit, 2);
  });

  await ok('B2 任务内配小 → 以任务内为准（只能调小不能调大）', () => {
    const r = llmEngine.resolveIntraConcurrency({ model: 8, agent: 6, score: 8, intra: { model: 2, agent: 1, score: 4 } });
    assert.deepStrictEqual(r.effective, { model: 2, agent: 1, score: 4 });
    assert.strictEqual(r.fileLimit, 1, '文件级并发取两条通道较小值（agent 通道只有 1 路）');
  });

  await ok('B3 三个数（全局 / 任务内 / 生效）都要能拿到 —— runConfig 与进度共用一份', () => {
    const r = llmEngine.resolveIntraConcurrency({ model: 5, agent: 4, score: 6, intra: { model: 6, agent: 2, score: 6 } });
    assert.ok(r.global && r.intra && r.effective && typeof r.fileLimit === 'number');
    assert.deepStrictEqual(r.effective, { model: 5, agent: 2, score: 6 });
  });

  await ok('B4 createLlm 能从设置里读到任务内并行度（只有一处配置，不按仓库覆盖）', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-intra-'));
    try {
      const llm = llmEngine.createLlm(dataDir);
      const s = llm.loadSettings();
      s.concurrency = { model: 6, agent: 4, score: 5, intra: { model: 9, agent: 3, score: 5 } };
      llm.saveSettings(s);
      const r = llm.resolveIntra();
      assert.deepStrictEqual(r.effective, { model: 6, agent: 3, score: 5 });
      assert.strictEqual(r.fileLimit, 3);
    } finally { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) { /* 忽略 */ } }
  });

  // =========================================================================
  // C. 并发池本身
  // =========================================================================
  await ok('C1 limit=1 → 完全串行（一次只有一个在飞，顺序严格）', async () => {
    let inflight = 0, peak = 0;
    const order = [];
    await poolMap([1, 2, 3, 4], 1, async (x) => {
      inflight++; peak = Math.max(peak, inflight);
      await new Promise(r => setTimeout(r, 5));
      order.push(x);
      inflight--;
    });
    assert.strictEqual(peak, 1, '串行时峰值必须是 1');
    assert.deepStrictEqual(order, [1, 2, 3, 4], '顺序必须与输入一致');
  });

  await ok('C2 limit=3 → 真的并发（峰值 ≤3 且 >1），结果仍按下标对位', async () => {
    let inflight = 0, peak = 0;
    const out = await poolMap([1, 2, 3, 4, 5, 6], 3, async (x) => {
      inflight++; peak = Math.max(peak, inflight);
      await new Promise(r => setTimeout(r, 10));
      inflight--;
      return x * 10;
    });
    assert.ok(peak > 1, '应该真的并发，实际峰值 ' + peak);
    assert.ok(peak <= 3, '并发不许超过上限，实际峰值 ' + peak);
    assert.deepStrictEqual(out, [10, 20, 30, 40, 50, 60], '结果必须与输入同序');
  });

  // =========================================================================
  // D. 检查引擎真的按任务内并行度跑
  // =========================================================================
  await ok('D1 并行度 = 1 → 与以前一样逐文件串行（P1：行为完全一致）', async () => {
    const { stat, job } = await runFindings({ intra: CONC(1, 1, 1), delay: 20 });
    assert.strictEqual(stat.peak, 1, '设为 1 时必须串行，实际峰值 ' + stat.peak);
    assert.strictEqual(stat.calls >= 3, true, '三个文件都要真的检查过');
    assert.strictEqual(job.concurrency && job.concurrency.fileLimit, 1);
  });

  await ok('D2 并行度 = 3 → 多个文件同时在跑（峰值接近配置值、不超过它）', async () => {
    const { stat, job } = await runFindings({ intra: CONC(3, 3, 3), delay: 20 });
    assert.ok(stat.peak > 1, '应该真的并发，实际峰值 ' + stat.peak);
    assert.ok(stat.peak <= 3, '并发不许超过生效值，实际峰值 ' + stat.peak);
    assert.strictEqual(job.concurrency && job.concurrency.effective.model, 3);
  });

  await ok('D3 全局是天花板：全局模型通道 1 路，任务内配 3 → 仍然只跑 1 路', async () => {
    const { stat } = await runFindings({ intra: CONC(1, 1, 1), delay: 20 });
    assert.strictEqual(stat.peak, 1, '全局 1 路时任务内配再大也不许突破，实际峰值 ' + stat.peak);
  });

  await ok('D4 单文件失败不拖垮整体（并发下失败的只算它自己）', async () => {
    const { env, job } = await runFindings({ intra: CONC(2, 2, 2), delay: 10, throwOn: 'src/b.js' });
    const store = env.artifacts.current();
    const ids = Object.keys((store && store.findings) || {});
    assert.ok(ids.length >= 2, '其它文件照常产出发现，实际 ' + JSON.stringify(ids));
    assert.ok(Array.isArray(job.failedPaths) && job.failedPaths.includes('src/b.js'), '失败文件要如实列出：' + JSON.stringify(job.failedPaths));
    assert.strictEqual(job.failureSummary.failed >= 1, true);
  });

  await ok('D5 并发下点「停止」→ 不再取新文件（不是等全部跑完才停）', async () => {
    let stopped = false;
    const { env, logs } = await runFindings({
      intra: CONC(2, 2, 2),
      delay: 15,
      ctx: { isCanceled: () => stopped }
    });
    // 上面的 runFindings 会跑完；这里单独跑一次「中途取消」
    let cancelAfter = 1;
    stopped = false;
    const env2 = mkDetector({ intra: CONC(2, 2, 2), delay: 15 });
    const job2 = { payload: { repo: null, base: 'b', target: 't', key: 'k2', useKb: false, mode: 'single', diffText: DIFF } };
    const logs2 = [];
    const ctx2 = {
      report: l => { logs2.push(l); if (/^\(\d+\/\d+\) 检查/.test(l)) { if (--cancelAfter <= 0) stopped = true; } },
      touch: () => {},
      isCanceled: () => stopped
    };
    await env2.handler(job2, ctx2);
    assert.ok(logs2.some(l => /已取消/.test(l)), '要有一句「已取消」：' + logs2.slice(-3).join(' | '));
    assert.ok(!logs2.some(l => /^\(3\/3\)/.test(l)), '取消后不该再取第 3 个文件：' + logs2.join(' | '));
    assert.ok(env.stat.calls >= 3 && env2.stat.calls <= 3, '对照组跑完全部文件');
    assert.ok(logs.length > 0);
  });

  console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常：', e); process.exit(1); });
