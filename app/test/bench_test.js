// test/bench_test.js —— 评测台（bench）集成测试
// 真实临时 git 仓库 + 真实 LocalFsArtifactStore + mock 引擎/评委：
// 验证编排（产物 key 隔离、指标采集）、评委（匿名映射回真身、分数落位、断点续跑）、
// 权重（归一化/加权）、归档（创建/列表/删除）。node test/bench_test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { LocalFsArtifactStore } = require('../src/storage/artifactStore');
const { createBench, normalizeWeights, weightedAvg, DEFAULT_WEIGHTS } = require('../src/engine/bench');
const { mergeSave } = require('../src/engine/explainer');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' —— ' + extra : '')); }
}

function sh(args, cwd) { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }

// ---- 造一个带 2 个提交、跨 2 文件 3 处改动的临时仓库 ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-test-'));
const repo = path.join(tmp, 'repo');
fs.mkdirSync(repo);
sh(['init', '-q', '-b', 'main'], repo);
sh(['config', 'user.email', 't@t'], repo); sh(['config', 'user.name', 't'], repo);
fs.writeFileSync(path.join(repo, 'a.js'), 'line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\n');
fs.writeFileSync(path.join(repo, 'b.js'), 'b1\nb2\nb3\nb4\nb5\nb6\nb7\nb8\nb9\n');
sh(['add', '.'], repo); sh(['commit', '-qm', 'init'], repo);
sh(['checkout', '-qb', 'feat'], repo);
fs.writeFileSync(path.join(repo, 'a.js'), 'line1\nline2 CHANGED\nline3\nline4\nline5\nline6\nline7\nline8\nline9 CHANGED2\n');
fs.writeFileSync(path.join(repo, 'b.js'), 'b1\nb2 CHANGED\nb3\nb4\nb5\nb6\nb7\nb8\nb9\n');
sh(['add', '.'], repo); sh(['commit', '-qm', 'change'], repo);

const dataDir = path.join(tmp, 'data');
const artifacts = new LocalFsArtifactStore(dataDir);

// ---- mock 引擎：agent 版写「好说明」，模型版写「差说明」（真实场景版本差异来自执行方式） ----
function mockExplainer() {
  return {
    handler: async (job, ctx) => {
      const { key, repo: r, base, target, viaAgent } = job.payload;
      const { parseUnifiedDiff, decorateHunks } = require('../src/core/diffparse');
      const { runGit } = require('../src/core/git');
      const files = decorateHunks(parseUnifiedDiff(runGit(r, ['diff', `${base}...${target}`])));
      const hunks = {}, contexts = {};
      for (const f of files) for (const h of f.hunks) {
        hunks[h.id] = { file: f.path, body: viaAgent ? `GOOD：讲清为什么这么改（${h.id}）` : `改了点东西（${h.id}）` };
        contexts[h.id] = { file: f.path };
      }
      await mergeSave(artifacts, key, { repo: r, base, target, hunks, contexts });
      ctx.report('mock 说明完成');
    }
  };
}
function mockDetector(nBlocker) {
  return {
    handler: async (job, ctx) => {
      const { key, repo: r, base, target } = job.payload;
      const store = await artifacts.loadReview(key);
      const findings = {};
      for (const id of Object.keys((store && store.hunks) || {})) {
        findings[id] = [{ title: 't', severity: 'blocker', status: 'draft' }];
        for (let i = 0; i < nBlocker; i++) findings[id].push({ title: 'm' + i, severity: 'minor', status: 'draft' });
      }
      await mergeSave(artifacts, key, { repo: r, base, target, findings });
      ctx.report('mock 检查完成');
    }
  };
}

// ---- mock 评委：提示词里含 GOOD 的标签给 5 分，否则 2 分 ----
const llm = {
  reviewModelsInUse: () => [{ name: 'judge-model', endpoint: 'x', model: 'x', apiKey: 'x' }],
  llmChatWith: async (cfg, msgs) => {
    const text = msgs.map(m => m.content).join('\n');
    const out = {};
    const re = /【说明 ([A-Z])】\n([\s\S]*?)(?=\n【|$)/g;
    let m;
    while ((m = re.exec(text))) {
      const good = m[2].includes('GOOD');
      out[m[1]] = {
        scores: { factual: good ? 5 : 2, insight: good ? 5 : 2, completeness: good ? 5 : 3, actionable: good ? 4 : 2, clarity: good ? 5 : 4, grounding: good ? 5 : 2 },
        hallucinations: good ? [] : ['臆造了不存在的重试逻辑'],
        evidence: '举证-' + m[1],
        comment: good ? '洞察到位' : '只复述代码'
      };
    }
    return JSON.stringify(out);
  }
};
const queueMock = { on(type, h) { this['h_' + type] = h; } };
const explainer = mockExplainer();
const bench = createBench({
  artifacts, llm, queue: queueMock,
  explainer, detector: mockDetector(2),
  getDataDir: () => dataDir
});

(async () => {
  console.log('bench 评测台测试');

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

  // ---- 创建运行 ----
  const run = bench.createRun({
    repo, base: 'main', target: 'feat', label: '两模式对比',
    kinds: [{ kind: 'single' }, { kind: 'agent' }],
    weights: { factual: 50, insight: 10, completeness: 10, actionable: 10, clarity: 10, grounding: 10 },
    judgeName: 'judge-model', createdBy: 'tester'
  });
  ok('版本分配 A/B 且预设语义正确', run.versions[0].id === 'A' && run.versions[1].id === 'B' &&
    run.versions[0].explainVia === 'model' && run.versions[1].explainVia === 'agent' && run.versions[1].flowchart === true);
  ok('版本 key 是 16 位小写 hex', run.versions.every(v => /^[0-9a-f]{16}$/.test(v.key)));
  const normalKey = artifacts.storeKey(repo, 'main', 'feat');
  ok('版本 key 与正常评审 key 隔离', run.versions.every(v => v.key !== normalKey) && run.versions[0].key !== run.versions[1].key);
  ok('创建即归档（loadRun 可读）', !!bench.loadRun(run.id));

  // ---- 执行（走真实 handler 编排）----
  const reports = [];
  const job = { payload: { runId: run.id }, error: null };
  await queueMock.h_bench(job, { report: l => reports.push(l), touch: () => {}, isCanceled: () => false });
  const after = bench.loadRun(run.id);
  ok('运行完成（done）', after.status === 'done', after.status + ' ' + (after.error || ''));
  ok('两版本均 done', after.versions.every(v => v.status === 'done'));
  const normalStore = await artifacts.loadReview(normalKey);
  ok('正常评审产物零污染', !normalStore || !Object.keys(normalStore.hunks || {}).length);
  const mA = after.versions[0].metrics, mB = after.versions[1].metrics;
  ok('指标：A 版 2 处说明 / 覆盖率 100%', mA.totalHunks === 2 && mA.explained === 2 && mA.coverage === 100, JSON.stringify(mA));
  ok('指标：A 版发现计数（每处 1 blocker + 2 minor）', mA.findings.blocker === 2 && mA.findings.minor === 4 && mA.findings.total === 6);
  ok('指标：模型版有成本估算、agent 版成本为 null', typeof mA.estCost === 'number' && mB.estCost === null);
  ok('指标：耗时已记录', mA.durationMs >= 0 && mB.durationMs >= 0);

  // ---- 评委 ----
  ok('评委已跑（judgedAt 落位）', !!after.judgedAt, after.judgeError || '');
  const judge = bench.loadJudge(run.id);
  const hunkIds = Object.keys(judge.hunks);
  ok('2 处 hunk 都有评分记录', hunkIds.length === 2, hunkIds.join(','));
  const h1 = judge.hunks[hunkIds[0]];
  ok('匿名映射是全排列且可回真身', h1.order.slice().sort().join('') === 'AB' && Object.keys(h1.results).sort().join('') === 'AB');
  ok('好说明（B 版）综合分显著高于差说明（A 版）', h1.results.B.agg > h1.results.A.agg + 1,
    `A=${h1.results.A.agg} B=${h1.results.B.agg}`);
  ok('幻觉记录保留在差版本上', h1.results.A.hallucinations.length === 1 && h1.results.B.hallucinations.length === 0);
  ok('分数按权重加权（factual=50% 主导）', Math.abs(h1.results.B.agg - weightedAvg(h1.results.B.scores, after.weights)) < 0.001);

  // ---- 报告数据装配 ----
  const data = await bench.buildReportData(run.id);
  ok('报告数据：版本与指标齐', data.run.versions.length === 2 && data.run.versions[0].metrics.coverage === 100);
  ok('报告数据：2 处 hunk 均带两版 scores 与说明原文', data.hunks.length === 2 &&
    data.hunks.every(h => h.vers.A.scores && h.vers.B.scores && h.vers.A.expl && h.vers.B.expl));

  // ---- 归档列表与删除 ----
  ok('listRuns 含本次运行', bench.listRuns().some(r => r.id === run.id));
  ok('删除运行清产物与归档', await bench.deleteRun(run.id) &&
    !(await artifacts.loadReview(after.versions[0].key)) && !bench.loadRun(run.id));

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n结果：${pass} 通过，${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常：', e); process.exit(1); });
