// tests/checks/c55-explain-hunk-isolation.js —— 说明侧「逐处隔离」：一处失败不许连坐整个文件（H1~H12）
//
// 要防的错误（真实事故，v2.33.1 starrocks 说明任务）：
//   be/src/exprs/agg/percentile_cont.h 有 14 处改动、勾了 2 个生成器，产物却是 14 处全部 via=model，
//   进度写着「14 处单侧失败」。看代码才发现不是 14 次失败，而是**一次失败被放大成 14 处**：
//   generateWith 的 agent 分支逐处循环没有 try/catch，第一处抛错就跳出整个函数 ——
//   ① 这一处之前已经成功的 bodies 随抛出一起作废；② 后面 13 处根本没被调用。
//   上层只看到「生成器 main-agent 失败」，择优时每处都只剩模型侧候选 → partial 涨到 14。
//
// 修法：逐处 try/catch —— 失败的处单独记账并继续，只有**一处都没成功**时才向上抛
// （那种才是「这个生成器对本文件整体不可用」，上层照旧播报「生成器 X 失败」）。
//
// 造数方式与 c47 / c54 同构：临时 git 仓库 + 假 agent（按 kind 分流，可在指定第 N 次 hunk 调用上抛错）
//   + 假模型 + 真 artifacts 落盘 + 真 handler。
//
// 每条断言都要能反向验证（见本分支说明）：把 generateWith 的 try/catch 去掉 →
//   H1（只调了 3 次）、H2（其余 6 处不再是 agent）、H4（partial 变成 7）、
//   H6/H7（进度直接说「生成器 main-agent 失败」）必须变红。
//
// 零依赖：只用 node 内置模块 + tests/lib。

'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const H = require('../lib/harness');
const { ROOT, createRunner, makeRepo } = H;
const APP = path.join(ROOT, 'app');

const R = createRunner('说明侧逐处隔离（H1~H12）');

const N_HUNKS = 7;                       // 单文件 7 处改动（≥ SURVEY_MIN_HUNKS=6，顺带覆盖「勘察 + 逐处」共存）
const FAIL_AT = 3;                       // 固定「第 3 次 hunk 调用」失败

// ---------------- 造数：一个文件改 n 处（改动行间隔 8 行 → n 个独立 hunk） ----------------
function baseLines() {
  const out = [];
  for (let i = 0; i < 70; i++) out.push(`const v${i} = ${i};`);
  return out;
}
function fileWith(n) {
  const f = baseLines();
  for (let k = 0; k < n; k++) {
    const at = 2 + k * 8;                       // 改动行落在第 3 / 11 / 19 / …
    f[at] = `const v${at} = ${at} * 2; // changed ${k}`;
  }
  return f.join('\n') + '\n';
}

// ---------------- 假 agent ----------------
// state.failOn：一个数组，命中第 N 次 hunk 调用就抛错（模拟真实的「agent 返回错误」）
const ERR_TEXT = '试过 claude，都失败了：agent 返回错误';

function makeAgent(log, state) {
  const idsOf = (p) => {
    const from = Array.isArray(p.hunks) ? p.hunks.map(x => x && x.id).filter(Boolean) : [];
    if (from.length) return from;
    return (String(p.diffText || '').match(/\[HUNK_ID\]\s*([0-9a-f]{8})/g) || [])
      .map(s => s.replace(/\[HUNK_ID\]\s*/, '').trim());
  };
  // 注意：真实桥接要求 `### <hunkId> 文件路径 @@ 位置`（HUNK_ID 原样替换成值），
  // 不是 `### [HUNK_ID] <id>` —— 后者平台解析不出来（会走整段兜底），测出来的东西就假了。
  const quote = (id) => `### ${id} src/x.js
**一句话结论**：这处改动让缓存命中。
**改动逻辑**：加了缓存判断。
**为什么这样改**：省重复计算。
**影响面**：调用方 callerX（src/other.js:10）。
**风险点**：缓存不失效。`;
  const a = {
    agentToolEntries: () => [{ id: 'main-agent', kind: 'agent', main: true, label: '本地 agent', cfg: { enabled: true } }],
    agentStatus: () => ({ enabled: true }),
    reviewAgentsInUse: () => [],
    mainRunner: () => ({ id: 'main-agent', label: '本地 agent', cfg: { enabled: true } }),
    resolveAgentTimeoutMs: () => 1000,
    agentExplain: async (p) => a.agentExplainWith(null, p),
    agentExplainWith: async (cfg, p) => {
      if (p.kind === 'survey') {
        log.push({ kind: 'survey', file: p.filePath });
        return { answer: JSON.stringify({ fileRole: 'f', keyFunctions: [{ name: 'fn', range: '1-20', role: 'r' }], callers: [], callees: [] }), agent: 'fake', ms: 1 };
      }
      const ids = idsOf(p);
      state.hunkSeq = (state.hunkSeq || 0) + 1;
      log.push({ kind: 'hunk', file: p.filePath, ids, seq: state.hunkSeq });
      if (state.failOn.indexOf(state.hunkSeq) >= 0) throw new Error(ERR_TEXT);
      return { answer: ids.map(quote).join('\n\n'), agent: 'fake', ms: 1 };
    }
  };
  return a;
}

// ---------------- 假模型（择优路径的另一侧） ----------------
function makeLlm() {
  const chat = async (messages) => {
    const text = (messages || []).map(m => m.content || '').join('\n');
    const ids = (text.match(/\[HUNK_ID\]\s*([0-9a-f]{8})/g) || [])
      .map(s => s.replace(/\[HUNK_ID\]\s*/, '').trim());
    if (!ids.length) return '1';       // 择优打分的核查调用（不是合法 JSON → 记 0 分）
    return ids.map(id => `### ${id} src/x.js
**一句话结论**：模型侧。
**改动逻辑**：模型侧说明。
**为什么这样改**：兼容。
**影响面**：调用方。
**风险点**：无。`).join('\n\n');
  };
  return {
    modelToolEntries: () => [{ id: 'main-model', kind: 'model', main: true, name: 'main-model', label: 'main-model', cfg: {} }],
    llmChat: chat,
    llmChatWith: (cfg, msgs) => chat(msgs),
    loadSettings: () => ({}),
    resolveConcurrency: () => ({ model: 1, agent: 1, score: 1 }),
    resolveLLM: () => ({ model: 'fake-model' }),
    reviewModelsInUse: () => [{ id: 'main-model', model: 'fake-model' }]
  };
}

// ---------------- 跑一次说明任务 ----------------
async function runOne(failOn) {
  const { createExplainer } = require(path.join(APP, 'src/engine/explainer.js'));
  const { LocalFsArtifactStore } = require(path.join(APP, 'src/storage/artifactStore.js'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c55-'));
  const artifacts = new LocalFsArtifactStore(dataDir);
  const log = [];
  const state = { failOn: failOn || [] };
  const ex = createExplainer({
    artifacts,
    llm: makeLlm(),
    agent: makeAgent(log, state),
    kb: { buildBlock: async () => ({ block: '', used: 0 }), docsFor: () => [] },
    queue: { enqueue: () => ({ id: 'x' }), on() { }, off() { } }
  });
  const repo = REPO.dir;
  const key = artifacts.storeKey(repo, 'main', 'feature');
  const payload = {
    repo, base: 'main', target: 'feature', key,
    useKb: false, flowchart: false,
    // 顺序有讲究：agent 在前 —— 事实核查方（假模型）对两侧都给 0 分，
    // 同分按「先生成器优先」取先（explainpick.pickBest / rankCandidates 的既定口径），
    // 于是「两侧都产出」的那几处 via 必然是 agent。这样 via 才能真正证明「agent 的产出没被丢掉」。
    tools: { explain: ['main-agent', 'main-model'] }
  };
  const progress = [];
  const job = { id: 'job-c55', payload };
  const c = { report: (t) => progress.push(String(t)), touch() { }, isCanceled: () => false };
  await ex.handler(job, c);
  const store = await artifacts.loadReview(key);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) { /* silent-ok: 临时目录清理失败不影响断言 */ }
  return { store, progress, log, state };
}

let REPO = null;

(async () => {
  R.begin();
  REPO = makeRepo(
    { 'src/big.js': baseLines().join('\n') + '\n' },
    { change: { files: { 'src/big.js': fileWith(N_HUNKS) } } }
  );

  try {
    // ================= 一、单处失败：其余各处照常跑完，只有那一处降级 =================
    {
      const r = await runOne([FAIL_AT]);
      const hunks = (r.store || {}).hunks || {};
      const meta = (r.store || {}).meta || {};
      const hunkCalls = r.log.filter(x => x.kind === 'hunk');
      const badId = (hunkCalls[FAIL_AT - 1] || { ids: [] }).ids[0] || '';
      const viaOf = (id) => (hunks[id] || {}).via || '';
      const goodIds = Object.keys(hunks).filter(id => id !== badId);

      await R.checkAsync('H1 第 3 处失败后仍然把剩下 4 处都调了（共 7 次调用，不是在 3 次处中断）',
        hunkCalls.length === N_HUNKS, '实际 ' + hunkCalls.length + ' 次');

      await R.checkAsync('H2 没失败的那 6 处仍由 agent 产出（没被一处失败连坐）',
        goodIds.length === N_HUNKS - 1 && goodIds.every(id => viaOf(id) === 'agent'),
        JSON.stringify(goodIds.map(id => [id, viaOf(id)])));

      await R.checkAsync('H3 失败的那一处由模型侧补上（via=model，不是留空）',
        !!badId && viaOf(badId) === 'model' && !!(hunks[badId] || {}).body,
        JSON.stringify({ badId, via: viaOf(badId), bodyLen: String((hunks[badId] || {}).body || '').length }));

      await R.checkAsync('H4 meta.explainSingleSide = 1（修前这里会是 7）',
        meta.explainSingleSide === 1, '实际 ' + JSON.stringify(meta.explainSingleSide));

      await R.checkAsync('H5 进度逐处播报「第 3/7 处调用失败」并带上原因（不许静默）',
        r.progress.some(l => /第 3\/7 处调用失败/.test(l) && /agent 返回错误/.test(l)),
        JSON.stringify(r.progress.filter(l => /调用失败/.test(l))));

      await R.checkAsync('H6 进度汇总「有 1/7 处 agent 调用失败…不影响其余 6 处」',
        r.progress.some(l => /有 1\/7 处 agent 调用失败/.test(l) && /不影响其余 6 处/.test(l)),
        JSON.stringify(r.progress.filter(l => /调用失败/.test(l))));

      await R.checkAsync('H7 进度里**不出现**「生成器 main-agent 失败」（那是整侧失败才该说的话）',
        !r.progress.some(l => /生成器 main-agent 失败/.test(l)),
        JSON.stringify(r.progress.filter(l => /main-agent/.test(l))));

      await R.checkAsync('H8 说明一处不少（7 处都有正文）',
        Object.keys(hunks).length === N_HUNKS &&
        Object.keys(hunks).every(id => String((hunks[id] || {}).body || '').trim().length > 0),
        String(Object.keys(hunks).length));

      const scores = meta.explainScores || {};
      await R.checkAsync('H9 「两侧都产出」的 6 处真做了择优（explainScores 里各有 2 个候选）',
        goodIds.every(id => Array.isArray(scores[id]) && scores[id].length === 2) &&
        Array.isArray(scores[badId]) && scores[badId].length === 1,
        JSON.stringify(goodIds.map(id => [id, (scores[id] || []).length])) + ' bad=' + JSON.stringify((scores[badId] || []).length));
    }

    // ================= 二、全部失败：这个生成器对本文件确实不可用 → 如实向上抛 =================
    {
      const all = [];
      for (let i = 1; i <= N_HUNKS; i++) all.push(i);
      const r = await runOne(all);
      const hunks = (r.store || {}).hunks || {};
      const meta = (r.store || {}).meta || {};
      const hunkCalls = r.log.filter(x => x.kind === 'hunk');

      await R.checkAsync('H10 全失败时也把 7 处都试过（不是第一处失败就放弃）',
        hunkCalls.length === N_HUNKS, '实际 ' + hunkCalls.length + ' 次');

      await R.checkAsync('H11 全失败时上层照旧播报「生成器 main-agent 失败」，且说清是「本文件 7 处调用均失败」',
        r.progress.some(l => /生成器 main-agent 失败/.test(l)) &&
        r.progress.some(l => /本文件 7 处调用均失败/.test(l)),
        JSON.stringify(r.progress.filter(l => /main-agent/.test(l))));

      await R.checkAsync('H12 全失败时说明仍然齐全（模型侧兜底 7 处），explainSingleSide = 7（如实记「只有一方」）',
        Object.keys(hunks).length === N_HUNKS &&
        Object.keys(hunks).every(id => (hunks[id] || {}).via === 'model') &&
        meta.explainSingleSide === N_HUNKS,
        JSON.stringify({ n: Object.keys(hunks).length, single: meta.explainSingleSide }));
    }
  } catch (e) {
    await R.checkAsync('用例未抛异常', false, (e && e.stack) || String(e));
  } finally {
    try { REPO.rm(); } catch (e) { /* silent-ok: 临时仓库清理失败不影响断言结果 */ }
  }

  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
