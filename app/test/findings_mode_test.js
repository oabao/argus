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

function mkDetector({ agentEnabled, hasAgents }) {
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

  console.log(`\n结果：${pass} 通过，${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常：', e); process.exit(1); });
