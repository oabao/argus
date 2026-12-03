// test/t02-preset-exec.js —— 组合的「可执行属性」（T02）单测：仲裁者分派 + 会话复用口径
// 零依赖：node app/test/t02-preset-exec.js
//
// 钉住三件容易回退的事：
//   ① 仲裁门槛 = **工具数 ≥2**（不是模型数）——「2 模型 + 0 agent」必须能开仲裁，
//      否则界面显示「并行 ×2」而仲裁永不触发（两个真相）；
//   ② 仲裁者按 payload.arbitratorTool **分派到模型或 agent**，播报要念实际工具名；
//   ③ 会话复用是**组合级**属性：payload.sessionReuse 优先，缺省才回落全局设置；
//      评测台永远 false（复用会污染评分可比性）。
'use strict';
const assert = require('assert');
const path = require('path');

const APP = path.join(__dirname, '..');
const { createDetector } = require(path.join(APP, 'src/engine/detector'));
const { createAgent } = require(path.join(APP, 'src/engine/agent'));

let passed = 0, failed = 0;
function ok(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
}
async function okAsync(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
}

// ---------- 夹具：两个模型 + 一个 agent 的工具池 ----------
const MODEL_MAIN = { id: 'main-model', kind: 'model', name: '主模型', label: '主模型', main: true, cfg: { id: 'main-model', name: '主模型', provider: 'custom', endpoint: 'http://x/main', model: 'm-main', apiKey: 'k1' } };
const MODEL_SUB = { id: 'm_11112222', kind: 'model', name: 'deepseek', label: 'deepseek', main: false, cfg: { id: 'm_11112222', name: 'deepseek', provider: 'custom', endpoint: 'http://x/sub', model: 'deepseek-chat', apiKey: 'k2' } };
const AGENT_MAIN = { id: 'main-agent', kind: 'agent', label: '本地 agent（主）', main: true, cfg: { id: 'main-agent', name: '本地 agent', enabled: true, bridgeUrl: 'http://127.0.0.1:8790', options: { agent: 'claude' } } };

const DIFF = [
  'diff --git a/a.js b/a.js',
  '--- a/a.js',
  '+++ b/a.js',
  '@@ -1,2 +1,2 @@',
  '-const x = 1;',
  '+const x = 2;',
  ' keep();',
  ''
].join('\n');

function findingsJson(text) {
  const ids = [...String(text || '').matchAll(/\[HUNK_ID\] ([0-9a-f]{8})/g)].map(m => m[1]);
  return JSON.stringify({
    findings: ids.map(id => ({ hunkId: id, severity: 'major', category: 'bug', confidence: 'high', title: 'x', description: 'd', suggestion: 's' }))
  });
}

/**
 * 跑一轮 detector（内存 artifacts），返回 { logs, calls }。
 * calls 记录仲裁/评审各自走了哪条通道，便于断言「分派对了」。
 */
async function runDetector(payload, settings, opts) {
  const o = opts || {};
  const calls = [];
  let mem = null;
  let handler = null;
  createDetector({
    artifacts: {
      loadReview: async () => (mem == null ? null : JSON.parse(JSON.stringify(mem))),
      saveReview: async (k, s) => { mem = JSON.parse(JSON.stringify(s)); }
    },
    llm: {
      loadSettings: () => settings || {},
      reviewModelsInUse: () => o.twoModelsOnly
        ? [MODEL_MAIN.cfg, MODEL_SUB.cfg]     // 2 模型 + 0 agent（旧口径被判 single）
        : [MODEL_MAIN.cfg],
      modelToolEntries: () => [MODEL_MAIN, MODEL_SUB],
      llmChatWith: async (cfg, msgs) => { calls.push({ via: 'llmChatWith', id: cfg && cfg.id }); return findingsJson(msgs[msgs.length - 1].content); },
      llmChat: async (msgs) => { calls.push({ via: 'llmChat' }); return findingsJson(msgs[msgs.length - 1].content); }
    },
    kb: { buildBlock: async () => ({ block: '', used: 0 }) },
    queue: { on: (t, h) => { if (t === 'findings') handler = h; } },
    rules: null,
    agent: {
      reviewAgentsInUse: () => (o.agentOn ? [{ label: 'review-agent', id: 'a_55556666', cfg: {} }] : []),
      mainRunner: () => (o.agentOn ? { label: '本地 agent（主）', id: 'main-agent', cfg: AGENT_MAIN.cfg } : null),
      agentExplainWith: async (cfg, p) => {
        calls.push({ via: 'agentExplainWith', id: (cfg && cfg.id) || '', sessionReuse: p && p.sessionReuse });
        return { answer: findingsJson(p && (p.question || p.diffText) || '') };
      }
    }
  });
  const logs = [];
  const job = { payload: Object.assign({ repo: null, base: 'b', target: 't', key: 'k', useKb: false, diffText: DIFF }, payload) };
  await handler(job, { report: l => logs.push(String(l)), touch: () => {}, isCanceled: () => false });
  return { logs, calls, job, store: mem };
}

// ---------- ② resolveArbiter：三件事——选中/缺省/无工具 ----------
(async () => {
  console.log('组合可执行属性（T02：仲裁门槛 / 仲裁者分派 / 会话复用）');

  let det = null;
  det = createDetector({
    artifacts: { loadReview: async () => null, saveReview: async () => {} },
    llm: { loadSettings: () => ({}), reviewModelsInUse: () => [], llmChat: async () => '{}', llmChatWith: async () => '{}' },
    kb: { buildBlock: async () => ({ block: '', used: 0 }) },
    queue: { on: () => {} }, rules: null,
    agent: { reviewAgentsInUse: () => [], mainRunner: () => null, agentExplainWith: async () => ({ answer: '{}' }) }
  });

  ok('resolveArbiter：payload.arbitratorTool 命中模型 → 用它', () => {
    const r = det.resolveArbiter({ arbitratorTool: 'm_11112222' }, [
      { kind: 'model', cfg: MODEL_MAIN.cfg, id: 'main-model' },
      { kind: 'model', cfg: MODEL_SUB.cfg, id: 'm_11112222' }
    ]);
    assert.strictEqual(r.id, 'm_11112222');
    assert.strictEqual(r.kind, 'model');
    assert.strictEqual(r.label, 'deepseek');
  });
  ok('resolveArbiter：命中 agent → 分派到 agent（带 kind=agent）', () => {
    const r = det.resolveArbiter({ arbitratorTool: 'main-agent' }, [
      { kind: 'model', cfg: MODEL_MAIN.cfg, id: 'main-model' },
      { kind: 'agent', cfg: AGENT_MAIN.cfg, label: '本地 agent（主）', id: 'main-agent' }
    ]);
    assert.strictEqual(r.id, 'main-agent');
    assert.strictEqual(r.kind, 'agent');
  });
  ok('resolveArbiter：未指定 / 指到不存在的 id → 缺省第一个模型（不是「主模型」写死）', () => {
    const runners = [
      { kind: 'agent', cfg: AGENT_MAIN.cfg, label: '本地 agent（主）', id: 'main-agent' },
      { kind: 'model', cfg: MODEL_SUB.cfg, id: 'm_11112222' }
    ];
    assert.strictEqual(det.resolveArbiter({}, runners).id, 'm_11112222');
    assert.strictEqual(det.resolveArbiter({ arbitratorTool: 'a_deadbeef' }, runners).id, 'm_11112222');
  });
  ok('resolveArbiter：一个模型都没有 → 缺省第一个 agent；一个工具都没有 → null（老行为）', () => {
    assert.strictEqual(det.resolveArbiter({}, [{ kind: 'agent', cfg: AGENT_MAIN.cfg, label: 'A', id: 'a_1' }]).id, 'a_1');
    assert.strictEqual(det.resolveArbiter({}, []), null);
  });

  // ---------- ③ arbitrate 分派：模型走 llmChatWith / agent 走 agentExplainWith / 都没有走 llmChat ----------
  const MERGED = [
    { hunkId: 'aaaaaaaa', severity: 'major', category: 'bug', confidence: 'high', title: 't1', description: 'd1', detectedBy: 'A' },
    { hunkId: 'aaaaaaaa', severity: 'major', category: 'bug', confidence: 'high', title: 't2', description: 'd2', detectedBy: 'B' }
  ];
  await okAsync('arbitrate(模型)：走 llmChatWith（用这条工具的配置），不走全局 llmChat', async () => {
    const seen = [];
    const d = createDetector({
      artifacts: { loadReview: async () => null, saveReview: async () => {} },
      llm: {
        loadSettings: () => ({}), reviewModelsInUse: () => [],
        llmChat: async () => { seen.push('llmChat'); return JSON.stringify({ findings: MERGED }); },
        llmChatWith: async (cfg) => { seen.push('llmChatWith:' + (cfg && cfg.id)); return JSON.stringify({ findings: MERGED }); }
      },
      kb: { buildBlock: async () => ({ block: '', used: 0 }) }, queue: { on: () => {} }, rules: null,
      agent: { reviewAgentsInUse: () => [], mainRunner: () => null, agentExplainWith: async () => ({ answer: '{}' }) }
    });
    const r = await d.arbitrate(MERGED, { path: 'a.js' }, new Set(['aaaaaaaa']), { kind: 'model', cfg: MODEL_SUB.cfg, label: 'deepseek' });
    assert.strictEqual(r.used, true);
    assert.deepStrictEqual(seen, ['llmChatWith:m_11112222'], '模型仲裁必须用指定那条工具的配置');
  });
  await okAsync('arbitrate(agent)：走 agentExplainWith，并把 sessionReuse 透传下去', async () => {
    const seen = [];
    const d = createDetector({
      artifacts: { loadReview: async () => null, saveReview: async () => {} },
      llm: { loadSettings: () => ({}), reviewModelsInUse: () => [], llmChat: async () => '{}', llmChatWith: async () => '{}' },
      kb: { buildBlock: async () => ({ block: '', used: 0 }) }, queue: { on: () => {} }, rules: null,
      agent: {
        reviewAgentsInUse: () => [], mainRunner: () => null,
        agentExplainWith: async (cfg, p) => { seen.push({ id: cfg && cfg.id, kind: p && p.kind, reuse: p && p.sessionReuse }); return { answer: JSON.stringify({ findings: MERGED }) }; }
      }
    });
    const r = await d.arbitrate(MERGED, { path: 'a.js', sessionKey: 'r|t', sessionReuse: true }, new Set(['aaaaaaaa']),
      { kind: 'agent', cfg: AGENT_MAIN.cfg, label: '本地 agent（主）' });
    assert.strictEqual(r.used, true);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].kind, 'arbitrate', 'agent 仲裁要用 kind=arbitrate 走追问模式');
    assert.strictEqual(seen[0].reuse, true, 'sessionReuse 必须跟着组合透传');
  });
  await okAsync('arbitrate(无 arbiter)：回落全局 llmChat（老调用点行为逐字不变）', async () => {
    const seen = [];
    const d = createDetector({
      artifacts: { loadReview: async () => null, saveReview: async () => {} },
      llm: {
        loadSettings: () => ({}), reviewModelsInUse: () => [],
        llmChat: async () => { seen.push('llmChat'); return JSON.stringify({ findings: MERGED }); },
        llmChatWith: async () => { seen.push('llmChatWith'); return '{}'; }
      },
      kb: { buildBlock: async () => ({ block: '', used: 0 }) }, queue: { on: () => {} }, rules: null,
      agent: { reviewAgentsInUse: () => [], mainRunner: () => null, agentExplainWith: async () => ({ answer: '{}' }) }
    });
    await d.arbitrate(MERGED, { path: 'a.js' }, new Set(['aaaaaaaa']));
    assert.deepStrictEqual(seen, ['llmChat']);
  });

  // ---------- ① 门槛：2 模型 + 0 agent（旧口径 single）现在也能开 ----------
  await okAsync('门槛：2 模型 + 0 agent（旧 deriveMode 判 single）→ 仲裁照开，且播报念实际工具名', async () => {
    const { logs } = await runDetector(
      { mode: 'single', arbitrator: true },
      { arbitratorEnabled: false },
      { twoModelsOnly: true });
    const hit = logs.filter(l => /LLM 仲裁去重/.test(l));
    assert.strictEqual(hit.length, 1, '应开启仲裁，实际播报：' + JSON.stringify(logs.slice(0, 6)));
    assert.ok(/「主模型」/.test(hit[0]), '播报必须念实际工具名（不是写死「主模型终审」这种模糊话）：' + hit[0]);
  });
  await okAsync('门槛：只有 1 个工具 → 仲裁不开（哪怕组合写着 true）', async () => {
    const { logs } = await runDetector({ mode: 'single', arbitrator: true }, { arbitratorEnabled: false }, {});
    assert.strictEqual(logs.filter(l => /LLM 仲裁去重/.test(l)).length, 0, JSON.stringify(logs.slice(0, 6)));
  });
  await okAsync('门槛：1 模型 + 1 Agent → 开（跨评审器的措辞差异同样要合并）', async () => {
    const { logs } = await runDetector({ mode: 'parallel', arbitrator: true }, { arbitratorEnabled: false }, { agentOn: true });
    assert.strictEqual(logs.filter(l => /LLM 仲裁去重/.test(l)).length, 1, JSON.stringify(logs.slice(0, 8)));
  });
  await okAsync('门槛：payload.arbitratorTool 指定 agent → 仲裁播报念 agent 名字，实际也走 agent 通道', async () => {
    const { logs, calls } = await runDetector(
      { mode: 'parallel', arbitrator: true, arbitratorTool: 'main-agent' },
      { arbitratorEnabled: false },
      { agentOn: true });
    const hit = logs.filter(l => /LLM 仲裁去重/.test(l));
    assert.strictEqual(hit.length, 1, JSON.stringify(logs.slice(0, 8)));
    assert.ok(/本地 agent（主）/.test(hit[0]), hit[0]);
    assert.ok(calls.some(c => c.via === 'agentExplainWith' && c.id === 'main-agent'), JSON.stringify(calls.slice(0, 6)));
  });

  // ---------- ④ sessionReuseOf：组合优先，缺省回落全局 ----------
  const memLlm = {
    loadSettings: () => ({ agentSessionReuse: true }),
    llmChat: async () => 'x'
  };
  const ag = createAgent({ llm: memLlm, config: {}, dataDir: require('os').tmpdir() });
  ok('sessionReuseOf：payload.sessionReuse=true 优先于全局 false', () => {
    const a2 = createAgent({ llm: { loadSettings: () => ({ agentSessionReuse: false }) }, config: {}, dataDir: require('os').tmpdir() });
    assert.strictEqual(a2.sessionReuseOf({ sessionReuse: true }), true);
  });
  ok('sessionReuseOf：payload.sessionReuse=false 必须压过全局 true（组合关掉就真的关掉）', () => {
    assert.strictEqual(ag.sessionReuseOf({ sessionReuse: false }), false);
  });
  // 【v2.19 修正（P3）】payload 没带 sessionReuse → **不复用**（以前会回落全局 settings.agentSessionReuse）。
  // 为什么改：走读（journey）与内部直调都不传这个字段，回落到全局会让「用户没在任何组合里开复用，
  // 走读却复用了上一个会话」—— 结论可信度被悄悄影响，且与「复用是组合级属性」自相矛盾。
  ok('sessionReuseOf：payload 没带这个字段 → 不复用（全局开关不再是运行时开关）', () => {
    assert.strictEqual(ag.sessionReuseOf({}), false);
    assert.strictEqual(ag.sessionReuseOf(undefined), false);
    assert.strictEqual(ag.sessionReuseOf(null), false);
  });
  ok('sessionReuseOf：只有显式 true 才复用（"yes"/1 之类不算，绝不猜）', () => {
    assert.strictEqual(ag.sessionReuseOf({ sessionReuse: 'yes' }), false);
    assert.strictEqual(ag.sessionReuseOf({ sessionReuse: 1 }), false);
    assert.strictEqual(ag.sessionReuseOf({ sessionReuse: true }), true);
  });
  ok('评测台强制不复用（bench.js 的评委调用写死 sessionReuse:false，不受组合影响）', () => {
    const src = require('fs').readFileSync(path.join(APP, 'src/engine/bench.js'), 'utf8');
    assert.ok(/sessionReuse:\s*false/.test(src), 'bench.js 里找不到 sessionReuse:false —— 评分可比性会被复用污染');
  });

  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
