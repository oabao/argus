// test/findings_mode_test.js —— v2.9.3：AI 检查的评审器模式（single / parallel / agent）
// 关键回归：设置里只开了「用本地 code agent 解读」的普通用户，此前 AI 检查永远是纯模型；
// 现在 mode='agent' 只用本地 agent，parallel 也会把主 agent 一并纳入。
// node test/findings_mode_test.js
'use strict';
const assert = require('assert');
const { createDetector } = require('../src/engine/detector');

let pass = 0, fail = 0;
async function ok(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + (e.message || e)); }
}

const DIFF = [
  'diff --git a/src/a.js b/src/a.js',
  '--- a/src/a.js',
  '+++ b/src/a.js',
  '@@ -1,2 +1,2 @@',
  '-const x = 1;',
  '+const x = 2;',
  ' keep();',
  ''
].join('\n');

// v2.17（QA TOOL-C11）：同一文件 3 处改动 → 检查侧按 ≤2 处一批切成 2 批。
// 用来复现「多批文件全批失败时原因被吞」的线上缺陷。
const DIFF_MULTI = [
  'diff --git a/src/b.js b/src/b.js',
  '--- a/src/b.js',
  '+++ b/src/b.js',
  '@@ -1,2 +1,2 @@',
  '-const p = 1;',
  '+const p = 2;',
  ' keep();',
  '@@ -10,2 +10,2 @@',
  '-const q = 1;',
  '+const q = 2;',
  ' keep2();',
  '@@ -20,2 +20,2 @@',
  '-const r = 1;',
  '+const r = 2;',
  ' keep3();',
  ''
].join('\n');

function memArtifacts() {
  let mem = null;
  return {
    current: () => mem,
    loadReview: async () => (mem == null ? null : JSON.parse(JSON.stringify(mem))),
    saveReview: async (k, s) => { mem = JSON.parse(JSON.stringify(s)); }
  };
}

// 从提示词里抓 [HUNK_ID] 并回一条合法 findings JSON
function findIds(text) {
  return [...String(text).matchAll(/\[HUNK_ID\] ([0-9a-f]{8})/g)].map(m => m[1]);
}
function findingsJson(ids) {
  return JSON.stringify({ findings: ids.map(id => ({ hunkId: id, severity: 'major', category: 'bug', confidence: 'high', title: 'x', description: 'd', suggestion: 's' })) });
}

function mkDetector({ agentEnabled, hasAgents, agentThrows }) {
  const calls = { model: 0, agent: 0 };
  let handler = null;
  createDetector({
    artifacts: memArtifacts(),
    llm: {
      loadSettings: () => ({ agentEnabled }),
      reviewModelsInUse: () => [{ name: 'm1', provider: 'custom', endpoint: 'http://x', model: 'm1', apiKey: 'k' }],
      llmChatWith: async (cfg, msgs) => {
        calls.model++;
        return findingsJson(findIds(msgs[msgs.length - 1].content));
      },
      llmChat: async (msgs) => { calls.model++; return findingsJson(findIds(msgs[msgs.length - 1].content)); }
    },
    kb: { buildBlock: async () => ({ block: '', used: 0 }) },
    queue: { on: (t, h) => { if (t === 'findings') handler = h; } },
    rules: null,
    agent: {
      reviewAgentsInUse: () => (hasAgents ? [{ label: 'review-agent', cfg: {} }] : []),
      mainRunner: () => (agentEnabled ? { label: '本地 agent（主）', cfg: {} } : null),
      agentExplainWith: async (cfg, payload) => {
        calls.agent++;
        // agentThrows：模拟桥接不可达（线上最常见的「检查全失败」原因）。
        // 文案刻意用 "桥接请求失败：fetch failed" —— 归类会命中「连不上端点」，
        // 但进度里必须仍能看到「桥接」这个真正线索（这就是本次要防的退步）。
        if (agentThrows) throw new Error('桥接请求失败：fetch failed');
        return { answer: findingsJson(findIds(payload.question || payload.diffText || '')) };
      }
    }
  });
  return { handler, calls };
}

(async () => {
  console.log('AI 检查评审器模式测试（v2.9.3）');

  await ok('mode=agent：只用本地 agent，不调用模型', async () => {
    const { handler, calls } = mkDetector({ agentEnabled: true, hasAgents: false });
    const job = { payload: { repo: null, base: 'b', target: 't', key: 'k', useKb: false, mode: 'agent', diffText: DIFF } };
    const logs = [];
    await handler(job, { report: l => logs.push(l), touch: () => {}, isCanceled: () => false });
    assert.strictEqual(calls.model, 0, 'agent 模式不应调用模型，实际 ' + calls.model);
    assert.ok(calls.agent >= 1, '应调用本地 agent');
    assert.ok(!job.error, '不应失败：' + job.error);
    assert.ok(logs.some(l => /本地 agent 检查/.test(l)), '进度里应注明 agent 检查');
  });

  await ok('mode=single：只用主模型，不调用 agent', async () => {
    const { handler, calls } = mkDetector({ agentEnabled: true, hasAgents: true });
    const job = { payload: { repo: null, base: 'b', target: 't', key: 'k', useKb: false, mode: 'single', diffText: DIFF } };
    await handler(job, { report: () => {}, touch: () => {}, isCanceled: () => false });
    assert.strictEqual(calls.agent, 0, 'single 模式不应调用 agent，实际 ' + calls.agent);
    assert.ok(calls.model >= 1, '应调用主模型');
  });

  await ok('mode=parallel：模型 + 主 agent + reviewAgents 都参与', async () => {
    const { handler, calls } = mkDetector({ agentEnabled: true, hasAgents: true });
    const job = { payload: { repo: null, base: 'b', target: 't', key: 'k', useKb: false, mode: 'parallel', diffText: DIFF } };
    await handler(job, { report: () => {}, touch: () => {}, isCanceled: () => false });
    assert.ok(calls.model >= 1, '应调用模型');
    assert.ok(calls.agent >= 2, '主 agent + reviewAgent 都应参与，实际 ' + calls.agent);
  });

  await ok('mode=agent 但 agent 未开启：明确报错，不静默跑模型', async () => {
    const { handler, calls } = mkDetector({ agentEnabled: false, hasAgents: false });
    const job = { payload: { repo: null, base: 'b', target: 't', key: 'k', useKb: false, mode: 'agent', diffText: DIFF } };
    const logs = [];
    await handler(job, { report: l => logs.push(l), touch: () => {}, isCanceled: () => false });
    assert.ok(job.error, '应设置 job.error');
    assert.strictEqual(calls.model, 0, '不应退回模型');
    assert.ok(logs.some(l => /本地 agent 未开启/.test(l)), '进度里应说明原因');
  });

  // ---- v2.17（QA TOOL-C11）：多批文件全批失败时，真实原因不许被吞 ----
  // 线上缺陷：文件 >2 处改动会被切成多批，批次循环 catch 里只 `batchFails++`，
  // 于是界面只能说「该文件 2 批全部失败」，说不出「桥接不可用 / 连不上端点」。
  await ok('多批文件全批失败：进度带上首条真实原因（不是只写「N 批全部失败」）', async () => {
    const { handler, calls } = mkDetector({ agentEnabled: true, hasAgents: false, agentThrows: true });
    const job = { payload: { repo: null, base: 'b', target: 't', key: 'k', useKb: false, mode: 'agent', diffText: DIFF_MULTI } };
    const logs = [];
    await handler(job, { report: l => logs.push(l), touch: () => {}, isCanceled: () => false });
    const failLine = logs.find(l => /未检查成功|批全部失败/.test(l)) || '';
    assert.ok(failLine, '应有文件级失败行，实际：' + logs.join(' | '));
    assert.ok(/桥接/.test(failLine), '失败行要能定位到真正原因（桥接不可用），实际：' + failLine);
    assert.ok(/2 批全部失败/.test(failLine), '3 处改动按 ≤2 处一批 → 2 批，且要写明批数，实际：' + failLine);
    assert.ok(failLine.length <= 180, '原因不能把进度行撑爆，实际长度 ' + failLine.length);
    assert.ok(calls.agent >= 2, '两批都该真的调过 agent，实际 ' + calls.agent);
    assert.ok(calls.model === 0, '纯 agent 模式不该调用模型，实际 ' + calls.model);
    // job.error / 落盘汇总走的是既有「按原因归类」口径（连不上端点 + 失败的评审器名），
    // 这里只要求它「说得出一个可定位的原因」，不许退回「批全部失败」这种无信息量的说法。
    assert.ok(job.error && /连不上端点|桥接|超时|鉴权|端点 5xx/.test(job.error), 'job.error 也要带得出原因，实际：' + job.error);
    assert.ok(!/批全部失败/.test(job.error), 'job.error 不该只有「批全部失败」，实际：' + job.error);
  });

  await ok('单批文件失败：原因照旧完整（对照组，防止修复把单批路径弄坏）', async () => {
    const { handler } = mkDetector({ agentEnabled: true, hasAgents: false, agentThrows: true });
    const job = { payload: { repo: null, base: 'b', target: 't', key: 'k', useKb: false, mode: 'agent', diffText: DIFF } };
    const logs = [];
    await handler(job, { report: l => logs.push(l), touch: () => {}, isCanceled: () => false });
    const failLine = logs.find(l => /检查失败|未检查成功/.test(l)) || '';
    assert.ok(failLine, '应有失败行，实际：' + logs.join(' | '));
    assert.ok(/桥接|连不上/.test(failLine), '单批路径的原因不许退化，实际：' + failLine);
    assert.ok(!/批全部失败/.test(failLine), '单批文件不该出现「N 批全部失败」（那是多批路径的文案）');
  });

  console.log(`\n结果：${pass} 通过，${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常：', e); process.exit(1); });
