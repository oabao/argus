// tests/checks/c29-rerun-replace.js —— 重跑 AI 检查时旧发现的去留（RERUN-01）
//
// 背景（用户真实提问）：「重新运行 AI 检查时会删掉之前的重新触发吗，老的会不会残留？
// 因为之前的可能有问题」——问的是重查语义。旧版本产出的那批「上下文缺失」误报，
// 重跑之后到底还在不在，必须先有确定答案，否则用户只能靠肉眼数条数。
//
// 当前语义（本用例钉住，改之前先想清楚）：
//   ① 该文件**检查成功** → 该文件所有 hunk 的旧发现先整体删除，再写本轮结果（重查=替换，不叠加）；
//   ② 该文件**检查失败** → 旧发现原样保留，并在进度里明说「旧发现未被改动，可重试」
//      （不能让「检查失败」变成「问题被清空 = 没问题」）；
//   ③ 本轮 diff 里已消失的锚点（hunkId 不在）→ 其发现一并清掉；
//   ④ 已采纳/已驳回的发现，重跑成功时同样会被替换（采纳时落的评审评论另存 comments，不随发现消失）。
// 另外钉住：suppressed（自动复核过滤）属于发现对象的一部分，替换时不留残影。
'use strict';
const path = require('path');
const H = require('../lib/harness');
const { APP } = H;
const { createDetector } = require(path.join(APP, 'src/engine/detector'));

const R = H.createRunner('重跑检查的旧发现去留（RERUN-01 替换 / 失败保留）');
R.begin();

const DIFF1 = [
  'diff --git a/src/a.js b/src/a.js',
  'index 1111111..2222222 100644',
  '--- a/src/a.js',
  '+++ b/src/a.js',
  '@@ -1,3 +1,4 @@',
  ' function add(a, b) {',
  '-  return a + b;',
  '+  return a + b + 1;',
  ' }',
  '+module.exports = { add };',
  ''
].join('\n');

function memArtifacts(initial) {
  let mem = initial === undefined ? null : initial;
  return {
    current: () => mem,
    loadReview: async () => (mem == null ? null : JSON.parse(JSON.stringify(mem))),
    saveReview: async (k, s) => { mem = JSON.parse(JSON.stringify(s)); }
  };
}

// 一个模型评审器 + 可注入的 chat 行为（抛错 = 该文件检查失败）
// opts.withAgent：再加一个本地 agent 评审器（parallel 模式）——用来验「部分评审器失败」的语义
function mkDetector(art, chat, opts) {
  const o = opts || {};
  let handler = null;
  createDetector({
    artifacts: art,
    llm: {
      loadSettings: () => ({ arbitratorEnabled: false }),
      reviewModelsInUse: () => [{ name: 'm1', provider: 'custom', endpoint: 'http://127.0.0.1:1/v1', model: 'm', apiKey: 'k' }],
      llmChatWith: async () => chat(),
      llmChat: async () => chat()
    },
    kb: { buildBlock: async () => ({ block: '', used: 0 }) },
    queue: { on: (t, h) => { if (t === 'findings') handler = h; } },
    rules: null,
    agent: {
      reviewAgentsInUse: () => [],
      mainRunner: () => (o.withAgent ? { label: '本地 agent（主）', cfg: { bridgeUrl: 'http://127.0.0.1:9', options: {} } } : null),
      agentExplainWith: async () => {
        if (o.agentChat) return { answer: await o.agentChat() };
        throw new Error('没配 agent');
      }
    }
  });
  return handler;
}

const jobOf = (mode) => ({ payload: { repo: null, base: 'b', target: 't', key: 'k1', useKb: false, mode: mode || 'single', diffText: DIFF1 } });
async function runJob(h, mode) {
  const logs = [];
  await h(jobOf(mode), { report: l => logs.push(String(l)), touch: () => {}, isCanceled: () => false });
  return logs;
}
const countOf = (s) => Object.keys(s.findings || {}).reduce((n, id) => n + ((s.findings[id] || []).length), 0);
const storeWith = (hid, list) => ({ repo: null, base: 'b', target: 't', hunks: {}, contexts: {}, threads: {}, md: '', meta: null, findings: { [hid]: list } });
const dirty = (hid) => ([
  { hunkId: hid, severity: 'major', category: 'bug', confidence: 'low', title: '旧问题甲', description: '旧的', evidence: '', suggestion: '', status: 'draft' },
  { hunkId: hid, severity: 'minor', category: 'style', confidence: 'low', title: '旧误报丙', description: '上下文缺失', evidence: '', suggestion: '', status: 'draft',
    suppressed: { by: 'auto-verify', reason: 'unverified', note: '搜不到证据支撑', at: '2026-11-26T00:00:00Z' } }
]);

(async () => {
  // ---------- 0. 先算出真实 hunkId ----------
  // 不能「跑一次探针再读 store」：模型返回的 hunkId 会被引擎按本轮真实锚点过滤，
  // 假 id 根本落不了库（那样后面的替换验证全是空的，看着通过其实没测）。
  const { computeHunkId } = require(path.join(APP, 'src/core/anchor'));
  const realId = computeHunkId('src/a.js', '@@ -1,3 +1,4 @@', [
    '-  return a + b;', '+  return a + b + 1;', '+module.exports = { add };'
  ]);
  R.check('前置：能按 diff 算出真实 hunkId（与引擎同源 anchor.computeHunkId）',
    /^[0-9a-f]{8}$/.test(realId), realId);

  // 再验证一次「这个 id 与引擎实际落库的 id 一致」——否则替换分支命中不了，用例会假通过
  {
    const art = memArtifacts();
    const h = mkDetector(art, () => JSON.stringify({
      findings: [{ hunkId: realId, severity: 'major', category: 'bug', confidence: 'high', title: '锚点校验', evidence: 'src/a.js:3' }]
    }));
    await runJob(h);
    const stored = Object.keys(art.current().findings || {});
    R.check('前置：算出的 hunkId 与引擎落库的 hunkId 一致',
      stored.length === 1 && stored[0] === realId, JSON.stringify(stored) + ' vs ' + realId);
  }

  // ---------- 1. 重跑成功（新 1 条）→ 旧发现整体替换 ----------
  {
    const art = memArtifacts(storeWith(realId, dirty(realId)));
    const h = mkDetector(art, () => JSON.stringify({
      findings: [{ hunkId: realId, severity: 'major', category: 'bug', confidence: 'high', title: '新问题', description: '新', evidence: 'src/a.js:3', suggestion: '' }]
    }));
    await runJob(h);
    const list = (art.current().findings || {})[realId] || [];
    R.check('RERUN-01 重跑成功的文件：旧发现被整体替换（不是追加）',
      list.length === 1 && list[0].title === '新问题', JSON.stringify(list.map(f => f.title)));
    R.check('RERUN-01 旧发现不残留（旧的普通发现已消失）',
      !list.some(f => f.title === '旧问题甲'), JSON.stringify(list.map(f => f.title)));
    R.check('RERUN-01 suppressed 的旧误报也不留残影',
      !list.some(f => f.title === '旧误报丙' || f.suppressed), JSON.stringify(list.map(f => ({ t: f.title, s: !!f.suppressed }))));
  }

  // ---------- 2. 重跑成功但本轮 0 条发现 → 旧的全清（误报清空的典型场景）----------
  {
    const art = memArtifacts(storeWith(realId, dirty(realId)));
    const h = mkDetector(art, () => '{"findings":[]}');
    const logs = await runJob(h);
    const s = art.current();
    R.check('RERUN-01 重跑成功但零发现：旧发现全部清空（「之前的可能有问题」就靠这条清掉）',
      countOf(s) === 0, '剩余 ' + countOf(s) + ' 条：' + JSON.stringify(s.findings));
    R.check('RERUN-01 零发现时进度说「未发现问题」（真的检查成功了才允许这么说）',
      logs.some(l => /未发现问题/.test(l)), JSON.stringify(logs.slice(-4)));
  }

  // ---------- 3. 重跑失败 → 旧发现保留，且明说 ----------
  {
    const art = memArtifacts(storeWith(realId, dirty(realId)));
    const h = mkDetector(art, () => { throw new Error('connect ECONNREFUSED 127.0.0.1:1'); });
    const logs = await runJob(h);
    const s = art.current();
    R.check('RERUN-01 文件检查失败：旧发现原样保留（失败不能等于「问题清空」）',
      countOf(s) === 2, '剩余 ' + countOf(s) + ' 条');
    R.check('RERUN-01 失败时进度明说「旧发现未被改动」（用户能据判断要不要重试）',
      logs.some(l => /旧发现未被改动/.test(l)), JSON.stringify(logs.filter(l => /未检查成功|旧发现/.test(l))));
  }

  // ---------- 4. 已采纳的旧发现：重跑成功会被替换，但采纳时落的评论不丢 ----------
  {
    const adopted = dirty(realId);
    adopted[0].status = 'adopted';
    adopted[0].actedBy = '张三';
    adopted[0].commentId = 'cmt1';
    const st = storeWith(realId, adopted);
    st.comments = { [realId]: [{ id: 'cmt1', hunkId: realId, file: 'src/a.js', type: 'blocking', author: 'ai:m1', via: 'ai', body: '【major】旧问题甲' }] };
    const art = memArtifacts(st);
    const h = mkDetector(art, () => '{"findings":[]}');
    await runJob(h);
    const s = art.current();
    R.check('RERUN-01 已采纳的发现也随文件重查被替换（重查=替换，不按处置状态豁免）',
      countOf(s) === 0, '剩余 ' + countOf(s) + ' 条');
    R.check('RERUN-01 但采纳时落的评审评论仍在（人写下的结论不因重跑丢失）',
      ((s.comments || {})[realId] || []).length === 1, JSON.stringify(s.comments));
  }

  // ---------- 6. 部分评审器失败（模型说 0 条、agent 挂了）→ 旧发现会不会被删 ----------
  // 这是最容易误解的边界：fileFailed 只在「全部评审器失败」时为真，
  // 所以「一个成功 + 一个失败」仍按成功侧结果**整体替换**（旧发现被清）。
  // 本用例把当前语义钉死，改行为时必须同步改这里 + 文档，别悄悄变。
  {
    const art = memArtifacts(storeWith(realId, dirty(realId)));
    const h = mkDetector(art, () => '{"findings":[]}', {
      withAgent: true,
      agentChat: () => { throw new Error('LLM 请求超时（240s）'); }
    });
    const logs = await runJob(h, 'parallel');
    const s = art.current();
    R.check('RERUN-01 部分评审器失败（1 成功说没问题 + 1 失败）时，按成功侧结果替换：旧发现被清',
      countOf(s) === 0, '剩余 ' + countOf(s) + ' 条');
    R.check('RERUN-01 但必须明示「部分评审器失败」，不能让人以为这次检查是完整的',
      logs.some(l => /部分评审器失败/.test(l)), JSON.stringify(logs.filter(l => /评审器失败/.test(l))));
    R.check('RERUN-01 部分失败不算文件失败（不写「未检查成功」），但也不能算「✓ 未发现问题」以外的成功播报',
      !logs.some(l => /未检查成功/.test(l)), JSON.stringify(logs));
  }

  // ---------- 5. 锚点已消失的 hunk：其发现被清掉 ----------
  {
    const art = memArtifacts(storeWith('deadbeef', dirty('deadbeef')));
    const h = mkDetector(art, () => '{"findings":[]}');
    await runJob(h);
    const s = art.current();
    R.check('RERUN-01 本轮 diff 里已不存在的 hunk 的发现被清掉（不会永远挂着）',
      !(s.findings || {}).deadbeef, JSON.stringify(Object.keys(s.findings || {})));
  }

  process.exit(R.done() ? 1 : 0);
})().catch((e) => {
  R.check('用例自身未抛异常', false, (e && e.stack) || String(e));
  process.exit(R.done() ? 1 : 0);
});
