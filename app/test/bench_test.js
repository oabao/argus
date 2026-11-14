// test/bench_test.js —— 评测台（bench）集成测试（v2.8.1 比较器语义）
// 真实 LocalFsArtifactStore + mock 评委（模型/本地 agent 双通道）：
// 验证报告副本（同 triple 多版本共存）、报告清单（当前比对排最前）、命名、同比对校验、
// 快照冻结（源报告重跑不影响历史对比）、评委（匿名映射回真身、分数落位、幻觉归位）、
// 权重（归一化/加权）、重新评分、归档删除不动源报告。node test/bench_test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const { LocalFsArtifactStore } = require('../src/storage/artifactStore');
const { createBench, normalizeWeights, weightedAvg, DEFAULT_WEIGHTS } = require('../src/engine/bench');
const { mergeSave } = require('../src/engine/explainer');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' —— ' + extra : '')); }
}

// ---- 临时数据目录与产物仓 ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-test-'));
const repo = path.join(tmp, 'repo');
fs.mkdirSync(repo);
const dataDir = path.join(tmp, 'data');
const artifacts = new LocalFsArtifactStore(dataDir);

const keyA = artifacts.storeKey(repo, 'main', 'feat');   // 当前评审现场（GLM 单模型，差说明）
const keyC = artifacts.storeKey(repo, 'main', 'other');  // 异比对（触发同比对校验）
const keyEmpty = artifacts.storeKey(repo, 'main', 'empty'); // 无说明（清单过滤）

const DIFF1 = '@@ -1,3 +1,3 @@\n-line2\n+line2 CHANGED';
const DIFF2 = '@@ -1,3 +1,3 @@\n-b2\n+b2 CHANGED';

async function seed(key, target, meta, bodyFn) {
  await mergeSave(artifacts, key, {
    repo, base: 'main', target,
    hunks: {
      h1: { file: 'a.js', body: bodyFn('h1') },
      h2: { file: 'b.js', body: bodyFn('h2') }
    },
    contexts: {
      h1: { file: 'a.js', header: '@@ -1,3 +1,3 @@', diffText: DIFF1 },
      h2: { file: 'b.js', header: '@@ -1,3 +1,3 @@', diffText: DIFF2 }
    },
    findings: {
      h1: [{ title: 't', severity: 'blocker', status: 'draft' }, { title: 'm0', severity: 'minor', status: 'draft' }],
      h2: [{ title: 't', severity: 'blocker', status: 'draft' }, { title: 'm0', severity: 'minor', status: 'draft' }, { title: 'm1', severity: 'minor', status: 'draft' }]
    }
  }, meta);
}

// ---- mock 评委（模型通道与 agent 通道共用同一打分逻辑：含 GOOD 的说明给高分）----
// judgeBias：重新评分时调分用（验证 clearJudge + judgeOnly 重跑）
let judgeBias = 0;
function judgeAnswer(text) {
  const out = {};
  const re = /【说明 ([A-Z])】\n([\s\S]*?)(?=\n【|$)/g;
  let m;
  while ((m = re.exec(text))) {
    const good = m[2].includes('GOOD');
    const s = good ? 5 : 2;
    out[m[1]] = {
      scores: {
        factual: Math.min(5, s + judgeBias), insight: Math.min(5, s + judgeBias),
        completeness: Math.min(5, (good ? 5 : 3) + judgeBias), actionable: Math.min(5, (good ? 4 : 2) + judgeBias),
        clarity: Math.min(5, (good ? 5 : 4) + judgeBias), grounding: Math.min(5, s + judgeBias)
      },
      hallucinations: good ? [] : ['臆造了不存在的重试逻辑'],
      evidence: '举证-' + m[1],
      comment: good ? '洞察到位' : '只复述代码'
    };
  }
  return JSON.stringify(out);
}
const llm = {
  reviewModelsInUse: () => [{ name: 'judge-model', endpoint: 'x', model: 'x', apiKey: 'x' }],
  llmChatWith: async (cfg, msgs) => judgeAnswer(msgs.map(m => m.content).join('\n'))
};
let agentCalls = 0;
const agent = {
  agentExplain: async (opts) => { agentCalls++; return { answer: judgeAnswer(opts.question || '') }; }
};
const queueMock = { on(type, h) { this['h_' + type] = h; } };
const bench = createBench({ artifacts, llm, agent, queue: queueMock, getDataDir: () => dataDir });

(async () => {
  console.log('bench 评测台测试（v2.8.1 比较器语义）');

  // ---- 纯函数 ----
  const w0 = normalizeWeights(null);
  ok('权重缺省回退默认 30/20/15/15/10/10', JSON.stringify(w0) === JSON.stringify(DEFAULT_WEIGHTS));
  const w1 = normalizeWeights({ factual: 60, insight: 20, completeness: 10, actionable: 5, clarity: 3, grounding: 2 });
  ok('权重归一后合计恰为 100', Object.values(w1).reduce((a, b) => a + b, 0) === 100, JSON.stringify(w1));
  ok('权重非数字按 0 处理', normalizeWeights({ factual: 'x' }).factual >= 0);
  const avg = weightedAvg({ factual: 5, insight: 5, completeness: 5, actionable: 5, clarity: 5, grounding: 5 }, DEFAULT_WEIGHTS);
  ok('全 5 分加权 = 5.0', avg === 5);
  const shuf1 = bench.shuffledVersionIds('run1', 'H1', ['A', 'B', 'C']);
  const shuf2 = bench.shuffledVersionIds('run1', 'H1', ['A', 'B', 'C']);
  ok('匿名乱序确定性（同 run+hunk 同序）', JSON.stringify(shuf1) === JSON.stringify(shuf2));
  ok('匿名乱序是全排列', shuf1.slice().sort().join('') === 'ABC');

  // ---- 种子报告：当前评审现场（GLM 单模型，差说明）----
  await seed(keyA, 'feat', {
    model: 'GLM-4.6', generator: 'model', findingsModels: ['GLM-4.6'], arbitrator: '',
    generatedAt: '2026-11-12T10:00:00.000Z',
    explainDurationMs: 1200, findingsDurationMs: 800, estExplainCost: 0.5, estFindingsCost: 0.3,
    files: 2, totalHunks: 2
  }, id => `改了点东西（${id}）`);
  await seed(keyC, 'other', { model: 'GLM-4.6', generator: 'model', generatedAt: '2026-11-12T12:00:00.000Z' }, id => `别的比对（${id}）`);
  await mergeSave(artifacts, keyEmpty, { repo, base: 'main', target: 'empty', hunks: {} }, { model: 'GLM-4.6', generatedAt: '2026-11-12T13:00:00.000Z' });

  // ---- 报告副本：同 triple 多版本共存的唯一途径 ----
  let threw = null;
  try { await bench.copyReview(artifacts.storeKey(repo, 'main', 'nonexist')); } catch (e) { threw = e; }
  ok('副本：无说明产物时抛错', !!threw && /没有可保存/.test(threw.message), threw && threw.message);
  const cp = await bench.copyReview(keyA);
  const keyB = cp.key;
  ok('副本：新随机 16-hex key 且与源不同', /^[0-9a-f]{16}$/.test(keyB) && keyB !== keyA);
  const copyStore = await artifacts.loadReview(keyB);
  ok('副本：内容深拷贝（triple 与说明一致）', copyStore && copyStore.base === 'main' && copyStore.target === 'feat' &&
    copyStore.hunks.h1.body === '改了点东西（h1）');
  // 模拟用户切换组合重跑当前评审：keyA 覆盖为「本地 agent，好说明」，keyB 保留 GLM 版
  // 注意 mergeSave 的 meta 是浅合并，成本字段需显式置 null 覆盖（agent 版无成本估算）
  await seed(keyA, 'feat', {
    model: 'my-agent', generator: 'local-agent', findingsModels: [], arbitrator: '',
    generatedAt: '2026-11-12T11:00:00.000Z', explainDurationMs: 5000,
    findingsDurationMs: null, estExplainCost: null, estFindingsCost: null,
    files: 2, totalHunks: 2
  }, id => `GOOD：讲清为什么这么改（${id}）`);
  ok('副本：源报告重跑后副本内容不变（仍是 GLM 版）',
    (await artifacts.loadReview(keyB)).hunks.h1.body === '改了点东西（h1）');

  // ---- 报告清单与命名 ----
  const list = await bench.listReviews(repo, 'main', 'feat');
  ok('清单：3 份有说明的报告入选，空说明报告被过滤', list.length === 3 && !list.some(r => r.key === keyEmpty), String(list.length));
  ok('清单：当前比对的两份排最前（sameAsCurrent）', list[0].sameAsCurrent && list[1].sameAsCurrent && !list[2].sameAsCurrent);
  ok('清单：当前比对内部按生成时间倒序', list[0].key === keyA && list[1].key === keyB,
    list.map(r => r.key.slice(0, 4)).join(','));
  const itemB = list.find(r => r.key === keyB);
  ok('清单：组合信息装配（说明模型/检查模型/耗时/成本）', itemB.explainModel === 'GLM-4.6' &&
    itemB.findingsModels.join('') === 'GLM-4.6' && itemB.explainDurationMs === 1200 && Math.abs(itemB.estCost - 0.8) < 1e-9);
  ok('清单：发现分级计数（2 blocker / 3 minor / 共 5）', itemB.findings.blocker === 2 && itemB.findings.minor === 3 && itemB.findings.total === 5);
  ok('清单：自动名含组合信息', itemB.label.includes('GLM-4.6') && itemB.customNamed === false, itemB.label);
  bench.setLabel(keyB, '单模型 GLM 基线');
  const list2 = await bench.listReviews(repo, 'main', 'feat');
  ok('命名：自定义名生效且 customNamed=true', list2.find(r => r.key === keyB).label === '单模型 GLM 基线' &&
    list2.find(r => r.key === keyB).customNamed === true);
  bench.setLabel(keyB, '');
  ok('命名：清空恢复自动名', (await bench.listReviews(repo, 'main', 'feat')).find(r => r.key === keyB).customNamed === false);
  bench.setLabel(keyB, '单模型 GLM 基线'); // 供后续 createRun 使用

  // ---- 创建对比（同比对校验）----
  threw = null;
  try { await bench.createRun({ keys: [keyA, '0000000000000000'], judge: { type: 'model', name: 'judge-model' } }); } catch (e) { threw = e; }
  ok('创建：不存在的报告抛错', !!threw && /不存在/.test(threw.message), threw && threw.message);
  threw = null;
  try { await bench.createRun({ keys: [keyA, keyC], judge: { type: 'model', name: 'judge-model' } }); } catch (e) { threw = e; }
  ok('创建：混合 base...target 抛同比对错误', !!threw && /同一仓库、同一 base/.test(threw.message), threw && threw.message);

  const run = await bench.createRun({
    keys: [keyB, keyA], label: '单模型 vs 本地 agent',
    weights: { factual: 50, insight: 10, completeness: 10, actionable: 10, clarity: 10, grounding: 10 },
    judge: { type: 'model', name: 'judge-model' }, createdBy: 'tester'
  });
  ok('创建：版本分配 A/B 且 label 取自命名/自动名', run.versions[0].id === 'A' && run.versions[1].id === 'B' &&
    run.versions[0].label === '单模型 GLM 基线' && run.versions[1].label.includes('my-agent'));
  ok('创建：记录 repo/base/target 与归一化权重', run.repo === repo && run.base === 'main' && run.target === 'feat' &&
    Object.values(run.weights).reduce((a, b) => a + b, 0) === 100);
  ok('创建：快照已落盘（snap-A/snap-B）',
    fs.existsSync(path.join(dataDir, 'bench', run.id, 'snap-A.json')) &&
    fs.existsSync(path.join(dataDir, 'bench', run.id, 'snap-B.json')));
  const mA = run.versions[0].metrics, mB = run.versions[1].metrics;
  ok('创建：指标装配（覆盖率 100%、发现 2/3/5、成本 0.8）', mA.coverage === 100 && mA.findings.total === 5 && Math.abs(mA.estCost - 0.8) < 1e-9);
  ok('创建：agent 版无成本字段记 null、耗时保留', mB.estCost === null && mB.explainDurationMs === 5000);

  // ---- 快照冻结：创建后改源报告，对比报告仍是旧内容 ----
  await mergeSave(artifacts, keyB, { hunks: { h1: { file: 'a.js', body: '重跑后的新说明（不应出现在历史对比）' } } });
  const frozen = await bench.buildReportData(run.id);
  ok('快照冻结：源报告重跑不影响历史对比', frozen.hunks.find(h => h.id === 'h1').vers.A.expl === '改了点东西（h1）');
  ok('快照冻结：源报告产物本身确实已更新', (await artifacts.loadReview(keyB)).hunks.h1.body.includes('重跑后的新说明'));

  // ---- 模型评委（走队列 handler）----
  const reports = [];
  const job = { payload: { runId: run.id }, error: null };
  await queueMock.h_bench(job, { report: l => reports.push(l), touch: () => {}, isCanceled: () => false });
  const after = bench.loadRun(run.id);
  ok('评委：运行完成（done）', after.status === 'done', after.status + ' ' + (after.judgeError || ''));
  ok('评委：judgedAt 落位且无评分失败', !!after.judgedAt && !after.judgeError, after.judgeError || '');
  const judge = bench.loadJudge(run.id);
  const hunkIds = Object.keys(judge.hunks);
  ok('评委：2 处 hunk 都有评分记录', hunkIds.length === 2, hunkIds.join(','));
  const h1 = judge.hunks.h1;
  ok('评委：匿名映射是全排列且可回真身', h1.order.slice().sort().join('') === 'AB' && Object.keys(h1.results).sort().join('') === 'AB');
  ok('评委：好说明（B 版 agent）综合分显著高于差说明（A 版 GLM）', h1.results.B.agg > h1.results.A.agg + 1,
    `A=${h1.results.A.agg} B=${h1.results.B.agg}`);
  ok('评委：幻觉记录保留在差版本上', h1.results.A.hallucinations.length === 1 && h1.results.B.hallucinations.length === 0);
  ok('评委：分数按权重加权（factual=50% 主导）', Math.abs(h1.results.B.agg - weightedAvg(h1.results.B.scores, after.weights)) < 0.001);

  // ---- 重新评分（调分 mock：clearJudge + judgeOnly 全量重跑）----
  judgeBias = 3; // 重跑时所有维度顶到 5 分
  await queueMock.h_bench({ payload: { runId: run.id, judgeOnly: true, clearJudge: true }, error: null },
    { report: () => {}, touch: () => {}, isCanceled: () => false });
  const re = bench.loadJudge(run.id);
  ok('重评：清空后全量重跑且分数变化（A 版 agg 顶到 5）', re.hunks.h1.results.A.agg === 5 && re.hunks.h1.results.B.agg === 5,
    `A=${re.hunks.h1.results.A.agg}`);
  judgeBias = 0;

  // ---- 本地 agent 评委 ----
  const run2 = await bench.createRun({
    keys: [keyB, keyA], label: 'agent 评委场',
    judge: { type: 'agent', name: '' }, createdBy: 'tester'
  });
  await queueMock.h_bench({ payload: { runId: run2.id }, error: null },
    { report: () => {}, touch: () => {}, isCanceled: () => false });
  const after2 = bench.loadRun(run2.id);
  ok('agent 评委：走本地 agent 通道且评分成功', agentCalls >= 2 && after2.status === 'done' && !after2.judgeError,
    `agentCalls=${agentCalls} status=${after2.status} ${after2.judgeError || ''}`);

  // ---- 报告数据装配 ----
  const data = await bench.buildReportData(run.id);
  ok('报告数据：版本与指标齐', data.run.versions.length === 2 && data.run.versions[0].metrics.coverage === 100);
  ok('报告数据：2 处 hunk 均带两版 scores 与说明原文', data.hunks.length === 2 &&
    data.hunks.every(h => h.vers.A.scores && h.vers.B.scores && h.vers.A.expl && h.vers.B.expl));
  ok('报告数据：评委信息（judgeType/judgeName）随报告返回', data.run.judgeType === 'model' && data.run.judgeName === 'judge-model' &&
    (await bench.buildReportData(run2.id)).run.judgeType === 'agent');

  // ---- 归档列表与删除（不动源报告）----
  ok('listRuns 含两次运行且按时间倒序', bench.listRuns().length >= 2 && bench.listRuns()[0].id === run2.id);
  ok('删除运行：归档目录清空', await bench.deleteRun(run.id) && !bench.loadRun(run.id) &&
    !fs.existsSync(path.join(dataDir, 'bench', run.id)));
  ok('删除运行：源报告产物不受影响', !!(await artifacts.loadReview(keyA)) && !!(await artifacts.loadReview(keyB)));
  ok('删除运行：labels.json 保留（报告命名不丢）', (await bench.listReviews(repo, 'main', 'feat')).find(r => r.key === keyB).label === '单模型 GLM 基线');

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n结果：${pass} 通过，${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常：', e); process.exit(1); });
