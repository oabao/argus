// engine/bench.js —— 评测台（v2.8.0）：同一 diff 按「模式矩阵」全量生成多版产物，
// AI 评委逐处打分，输出可归档的模式对比报告。
// 设计要点：
//  - 产物隔离：每个版本一个独立评审 key（storeKey(repo, base, target + '#bench:runId:vid')），
//    与正常评审产物互不污染；删除评测运行时连同版本产物一起清。
//  - 执行复用：直接 await explainer / detector 的 handler（同进程、同队列语义），
//    进度行加 [版本] 前缀汇入 bench 任务；取消经 ctx.isCanceled 透传到引擎文件间检查点。
//  - 评委：rubric 六维 1-5 分 + 幻觉举证；产物匿名成 A/B/C 并逐 hunk 乱序（防先验偏好）；
//    评委模型由用户在已配置的模型里任选（reviewModelsInUse('parallel') 候选）。
//  - 归档：dataDir/bench/<runId>/{run.json, judge.json}，报告接口随时可渲染。
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseUnifiedDiff, decorateHunks } = require('../core/diffparse');
const { runGit } = require('../core/git');
const { estimateFromFiles } = require('./cost');
const { extractJson } = require('./detector');
const { hunkBlock } = require('./explainer');

const DIMS = ['factual', 'insight', 'completeness', 'actionable', 'clarity', 'grounding'];
const DIM_LABEL = { factual: '事实准确', insight: '业务洞察', completeness: '完整性', actionable: '可操作性', clarity: '表达质量', grounding: '锚定质量' };
const DEFAULT_WEIGHTS = { factual: 30, insight: 20, completeness: 15, actionable: 15, clarity: 10, grounding: 10 };

// 版本预设：三种模式形态。label 可被用户覆盖；explainVia/flowchart/findingsMode 是执行语义。
const VERSION_PRESETS = {
  single:   { label: '单模型直连',   explainVia: 'model', flowchart: false, findingsMode: 'single' },
  agent:    { label: '本地 agent 深读', explainVia: 'agent', flowchart: true,  findingsMode: 'single' },
  parallel: { label: '多模型交叉',   explainVia: 'model', flowchart: false, findingsMode: 'parallel' }
};

function normalizeWeights(w) {
  const out = {};
  let sum = 0;
  for (const d of DIMS) {
    const n = Number(w && w[d]);
    out[d] = Number.isFinite(n) && n > 0 ? Math.min(100, Math.round(n)) : 0;
    sum += out[d];
  }
  if (sum <= 0) return Object.assign({}, DEFAULT_WEIGHTS);
  // 归一到 100（按比例缩放后修尾差，保证合计恰好 100）
  const scaled = {};
  let acc = 0;
  for (let i = 0; i < DIMS.length; i++) {
    const d = DIMS[i];
    scaled[d] = Math.round(out[d] / sum * 100);
    acc += scaled[d];
  }
  scaled[DIMS[0]] += 100 - acc;
  return scaled;
}

function weightedAvg(scores, weights) {
  const w = normalizeWeights(weights);
  let sum = 0;
  for (const d of DIMS) sum += (Number(scores[d]) || 0) * (w[d] / 100);
  return Math.round(sum * 100) / 100;
}

// 逐 hunk 确定性乱序（匿名 A/B/C 与版本的真实对应关系只存在 judge.json 的 order 里）
function shuffledVersionIds(runId, hunkId, vids) {
  const seed = crypto.createHash('sha1').update(runId + '|' + hunkId).digest();
  const arr = vids.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = seed[i % seed.length] % (i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

const JUDGE_SYSTEM = [
  '你是代码评审说明的独立评委。给你一处代码改动（diff）和若干份匿名 AI 说明，按 rubric 逐份打分。',
  '六个维度（1-5 整数或半分）：',
  '1. factual 事实准确：说明中的每个技术论断都能在 diff 中找到依据；臆造一处扣 1 分。',
  '2. insight 业务洞察：5=讲清为什么这么改及业务影响；3=正确但只复述做了什么；1=与代码同义反复。',
  '3. completeness 完整性：意图/实现/影响/风险四段齐全且关键点无遗漏。',
  '4. actionable 可操作性：风险具体、建议可直接执行。',
  '5. clarity 表达质量：简洁、结构清晰、无废话。',
  '6. grounding 锚定质量：引用的文件/行号/evidence 真实可定位。',
  '要求：先引用 diff 原文举证，再给分；发现幻觉必须在 hallucinations 里逐条列出（没有给空数组）。',
  '只输出一个 JSON 对象，格式：{"A":{"scores":{"factual":4,"insight":3,"completeness":4,"actionable":3,"clarity":4,"grounding":4},"hallucinations":[],"evidence":"…","comment":"…"},"B":{…}}。',
  '不要输出 JSON 以外的任何文字。'
].join('\n');

function createBench(deps) {
  const { artifacts, llm, queue, explainer, detector, getDataDir } = deps;

  const benchRoot = () => path.join(getDataDir(), 'bench');
  const runDir = (id) => path.join(benchRoot(), String(id));
  const runPath = (id) => path.join(runDir(id), 'run.json');
  const judgePath = (id) => path.join(runDir(id), 'judge.json');

  function saveRun(run) {
    run.updatedAt = new Date().toISOString();
    fs.mkdirSync(runDir(run.id), { recursive: true });
    const tmp = runPath(run.id) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(run, null, 2), 'utf8');
    fs.renameSync(tmp, runPath(run.id));
  }
  function loadRun(id) {
    try { return JSON.parse(fs.readFileSync(runPath(id), 'utf8')); } catch (e) { return null; }
  }
  function loadJudge(id) {
    try { return JSON.parse(fs.readFileSync(judgePath(id), 'utf8')); } catch (e) { return { hunks: {} }; }
  }
  function saveJudge(id, j) {
    const tmp = judgePath(id) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(j, null, 2), 'utf8');
    fs.renameSync(tmp, judgePath(id));
  }
  function listRuns() {
    const out = [];
    let ids = [];
    try { ids = fs.readdirSync(benchRoot()); } catch (e) { return []; }
    for (const id of ids) {
      const r = loadRun(id);
      if (r && r.id) out.push(r);
    }
    return out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  // 版本产物 key：在正常 storeKey 的 target 上加命名空间后缀（16 位 hex，过 key 格式校验）
  function versionKey(run, vid) {
    return artifacts.storeKey(run.repo, run.base, run.target + '#bench:' + run.id + ':' + vid);
  }

  function diffFiles(repo, base, target) {
    return decorateHunks(parseUnifiedDiff(runGit(repo, ['diff', `${base}...${target}`])));
  }

  // ---- 创建一次评测运行 ----
  function createRun(opts) {
    const { repo, base, target, label, kinds, weights, judgeName, createdBy } = opts;
    const id = crypto.randomBytes(5).toString('hex');
    const run = {
      id, label: label || `对比 ${base}...${target}`,
      repo, base, target, createdBy: createdBy || '',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      status: 'pending', error: null, judgedAt: null, judgeError: null,
      weights: normalizeWeights(weights),
      judge: { name: judgeName || '' },
      versions: (kinds || []).map((k, i) => {
        const preset = VERSION_PRESETS[k.kind] || VERSION_PRESETS.single;
        const vid = String.fromCharCode(65 + i); // A/B/C…
        return {
          id: vid, kind: k.kind in VERSION_PRESETS ? k.kind : 'single',
          label: (k.label || preset.label).slice(0, 40),
          explainVia: preset.explainVia, flowchart: preset.flowchart, findingsMode: preset.findingsMode,
          status: 'pending', error: null, metrics: null
        };
      })
    };
    for (const v of run.versions) v.key = versionKey(run, v.id);
    saveRun(run);
    return run;
  }

  // ---- 执行一个版本：全量说明 + AI 检查（直接复用引擎 handler，产物进版本 key）----
  async function execVersion(run, v, files, ctx) {
    const t0 = Date.now();
    const subCtx = {
      report: (line) => ctx.report(`[${v.id}] ${line}`),
      touch: () => ctx.touch(),
      isCanceled: () => ctx.isCanceled()
    };
    const common = { repo: run.repo, base: run.base, target: run.target, key: v.key, paths: null, useKb: true, remaining: null };
    // 说明（模型直连 / agent 深读±流程图）
    const j1 = { payload: Object.assign({}, common, { hunkIds: null, viaAgent: v.explainVia === 'agent', flowchart: !!(v.flowchart && v.explainVia === 'agent') }) };
    await explainer.handler(j1, subCtx);
    if (j1.error) throw new Error('说明生成失败：' + j1.error);
    if (ctx.isCanceled()) return false;
    // 评审发现（single / parallel）
    const j2 = { payload: Object.assign({}, common, { mode: v.findingsMode, diffText: null, mr: null }) };
    await detector.handler(j2, subCtx);
    if (j2.error) throw new Error('AI 检查失败：' + j2.error);
    // 指标
    const store = await artifacts.loadReview(v.key);
    const hunks = (store && store.hunks) || {};
    const findings = (store && store.findings) || {};
    const sev = { blocker: 0, major: 0, minor: 0, info: 0 };
    let fTotal = 0;
    for (const list of Object.values(findings)) {
      for (const f of list || []) { if (sev[f.severity] !== undefined) sev[f.severity]++; fTotal++; }
    }
    const totalHunks = files.reduce((s, f) => s + f.hunks.length, 0);
    const explained = Object.keys(hunks).length;
    const estE = estimateFromFiles(files, 'explain');
    let estF = estimateFromFiles(files, 'findings');
    if (v.findingsMode === 'parallel') {
      const n = Math.max(1, llm.reviewModelsInUse('parallel').length);
      estF = Object.assign({}, estF, { totalIn: estF.totalIn * n, totalOut: estF.totalOut * n, estCost: +(estF.estCost * n).toFixed(2) });
    }
    v.metrics = {
      durationMs: Date.now() - t0,
      files: files.length, totalHunks, explained,
      coverage: totalHunks ? Math.round(explained / totalHunks * 100) : 100,
      findings: Object.assign({ total: fTotal }, sev),
      estCost: v.explainVia === 'agent' ? null : +(estE.estCost + estF.estCost).toFixed(2),
      estTokens: v.explainVia === 'agent' ? null : estE.totalIn + estE.totalOut + estF.totalIn + estF.totalOut,
      costNote: v.explainVia === 'agent' ? '本机 agent 额度（按本机 CLI 计费）' : ''
    };
    return true;
  }

  // ---- AI 评委：逐 hunk 对所有版本的说明匿名打分 ----
  async function judgeRun(run, ctx) {
    const candidates = llm.reviewModelsInUse('parallel');
    const cfg = candidates.find(m => m.name === run.judge.name) || candidates[0];
    if (!cfg) throw new Error('没有可用的评委模型（请先在设置里配置模型，并在评测台选择评委）');
    run.judge.name = cfg.name;
    const files = diffFiles(run.repo, run.base, run.target);
    const j = loadJudge(run.id);
    const vids = run.versions.filter(v => v.status === 'done').map(v => v.id);
    if (vids.length < 2) throw new Error('至少两个版本成功产出才能评分对比');
    const stores = {};
    for (const v of run.versions) stores[v.id] = await artifacts.loadReview(v.key);
    const all = [];
    for (const f of files) for (const h of f.hunks) all.push({ file: f.path, h });
    let done = 0, failed = 0;
    for (const { file, h } of all) {
      if (ctx.isCanceled()) { ctx.report('评委已取消（已完成部分已保存，可重新发起评分续跑）'); break; }
      if (j.hunks[h.id] && j.hunks[h.id].results && !j.hunks[h.id].error) { done++; continue; } // 断点续跑
      // 收集各版本说明（没有的标记缺失）
      const present = vids.filter(vid => stores[vid] && stores[vid].hunks && stores[vid].hunks[h.id]);
      if (!present.length) { j.hunks[h.id] = { error: '所有版本均无此说明', order: [] }; failed++; continue; }
      const order = shuffledVersionIds(run.id, h.id, present);
      const labels = order.map((_, i) => String.fromCharCode(65 + i));
      const parts = [`文件路径：${file}`, '', '【代码改动】', hunkBlock([h]).slice(0, 9000), ''];
      for (let i = 0; i < order.length; i++) {
        const body = stores[order[i]].hunks[h.id].body || '';
        parts.push(`【说明 ${labels[i]}】`, String(body).slice(0, 4000), '');
      }
      parts.push(`请对说明 ${labels.join('、')} 逐份打分，只输出 JSON。`);
      let parsed = null, lastErr = null;
      for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
        try {
          const msgs = [{ role: 'system', content: JUDGE_SYSTEM }, { role: 'user', content: parts.join('\n') }];
          if (attempt) msgs.push({ role: 'user', content: '上次输出不是合法 JSON。只输出一个 JSON 对象，键为 ' + labels.join('、') + '，不要输出其他文字。' });
          const text = await llm.llmChatWith(cfg, msgs);
          const p = extractJson(text);
          if (p && labels.every(lb => p[lb] && p[lb].scores)) parsed = p;
          else lastErr = new Error('评委输出缺少必需字段');
        } catch (e) { lastErr = e; }
      }
      if (!parsed) { j.hunks[h.id] = { error: String(lastErr && lastErr.message || '评委解析失败').slice(0, 200), order: [] }; failed++; }
      else {
        const results = {};
        for (let i = 0; i < order.length; i++) {
          const r = parsed[labels[i]] || {};
          const scores = {};
          for (const d of DIMS) {
            const n = Number(r.scores[d]);
            scores[d] = Number.isFinite(n) ? Math.max(1, Math.min(5, Math.round(n * 10) / 10)) : 3;
          }
          results[order[i]] = {
            scores,
            agg: weightedAvg(scores, run.weights),
            hallucinations: Array.isArray(r.hallucinations) ? r.hallucinations.slice(0, 5).map(x => String(x).slice(0, 200)) : [],
            evidence: String(r.evidence || '').slice(0, 500),
            comment: String(r.comment || '').slice(0, 500)
          };
        }
        j.hunks[h.id] = { order, results, judgedAt: new Date().toISOString() };
        done++;
      }
      if ((done + failed) % 5 === 0) { saveJudge(run.id, j); ctx.touch(); ctx.report(`评委进度 ${done + failed}/${all.length}（成功 ${done}）`); }
    }
    saveJudge(run.id, j);
    run.judgedAt = new Date().toISOString();
    run.judgeError = failed ? `${failed}/${all.length} 处评分失败（详见报告）` : null;
    ctx.report(`评委完成：${done} 处已评分${failed ? `，${failed} 处失败` : ''}（评委：${cfg.name}）`);
  }

  // ---- bench 任务主流程 ----
  async function handler(job, ctx) {
    const run = loadRun(job.payload && job.payload.runId);
    if (!run) { ctx.report('运行记录不存在'); job.error = '运行记录不存在'; return; }
    // 只重评分（换评委/换权重后）：跳过版本执行，直接进评委环节
    if (job.payload && job.payload.judgeOnly) {
      if (job.payload.clearJudge) saveJudge(run.id, { hunks: {} });
      run.status = 'judging'; saveRun(run);
      ctx.report('—— AI 评委重新打分 ——');
      try { await judgeRun(run, ctx); run.status = 'done'; }
      catch (e) { run.judgeError = String(e.message || e).slice(0, 300); run.status = 'done'; ctx.report('⚠ 评委失败：' + run.judgeError); }
      saveRun(run);
      return;
    }
    if (run.status === 'done') { ctx.report('该运行已完成'); return; }
    run.status = 'running'; run.error = null; saveRun(run);
    let files = [];
    try {
      files = diffFiles(run.repo, run.base, run.target).filter(f => (f.hunks || []).length);
      if (!files.length) throw new Error('两个分支没有代码差异');
    } catch (e) { run.status = 'error'; run.error = e.message; saveRun(run); throw e; }
    const totalHunks = files.reduce((s, f) => s + f.hunks.length, 0);
    ctx.report(`开始评测：${files.length} 个文件 / ${totalHunks} 处改动 × ${run.versions.length} 个版本`);
    for (const v of run.versions) {
      if (ctx.isCanceled()) break;
      if (v.status === 'done') continue; // 断点续跑
      v.status = 'running'; saveRun(run);
      ctx.report(`—— 版本 ${v.id} · ${v.label} 开始 ——`);
      try {
        const ok = await execVersion(run, v, files, ctx);
        v.status = ok ? 'done' : 'canceled';
      } catch (e) {
        v.status = 'error'; v.error = String(e.message || e).slice(0, 300);
        ctx.report(`[${v.id}] ✗ 失败：${v.error}（继续下一版本）`);
      }
      saveRun(run);
    }
    const doneV = run.versions.filter(v => v.status === 'done');
    if (!doneV.length) { run.status = 'error'; run.error = '所有版本均失败'; saveRun(run); job.error = run.error; return; }
    if (!ctx.isCanceled() && doneV.length >= 2) {
      run.status = 'judging'; saveRun(run);
      ctx.report('—— AI 评委打分开始 ——');
      try { await judgeRun(run, ctx); }
      catch (e) { run.judgeError = String(e.message || e).slice(0, 300); ctx.report('⚠ 评委失败：' + run.judgeError); }
    }
    run.status = ctx.isCanceled() ? 'canceled' : 'done';
    saveRun(run);
    ctx.report(`评测结束：${doneV.length}/${run.versions.length} 个版本成功${run.judgedAt ? '，评分完成' : ''}。报告随时可在评测台打开。`);
  }

  queue.on('bench', handler);

  // ---- 报告数据装配（给 benchReport 渲染）----
  async function buildReportData(runId) {
    const run = loadRun(runId);
    if (!run) return null;
    const j = loadJudge(runId);
    const files = diffFiles(run.repo, run.base, run.target);
    const stores = {};
    for (const v of run.versions) stores[v.id] = await artifacts.loadReview(v.key);
    const hunks = [];
    for (const f of files) {
      for (const h of f.hunks) {
        const rec = { id: h.id, file: f.path, header: h.header || '', vers: {} };
        for (const v of run.versions) {
          const body = stores[v.id] && stores[v.id].hunks && stores[v.id].hunks[h.id];
          const jr = j.hunks[h.id] && j.hunks[h.id].results && j.hunks[h.id].results[v.id];
          rec.vers[v.id] = {
            expl: body ? String(body.body || '').slice(0, 6000) : null,
            scores: jr ? jr.scores : null,
            agg: jr ? jr.agg : null,
            hallucinations: jr ? jr.hallucinations : [],
            evidence: jr ? jr.evidence : '',
            comment: jr ? jr.comment : '',
            judgeError: (j.hunks[h.id] && j.hunks[h.id].error) || null
          };
        }
        hunks.push(rec);
      }
    }
    return {
      run: {
        id: run.id, label: run.label, repo: run.repo, base: run.base, target: run.target,
        createdAt: run.createdAt, createdBy: run.createdBy, status: run.status,
        weights: run.weights, judgeName: run.judge.name, judgedAt: run.judgedAt, judgeError: run.judgeError,
        versions: run.versions.map(v => ({
          id: v.id, label: v.label, kind: v.kind, status: v.status, error: v.error, metrics: v.metrics
        }))
      },
      dimLabels: DIM_LABEL,
      hunks
    };
  }

  async function deleteRun(id) {
    const run = loadRun(id);
    if (!run) return false;
    for (const v of run.versions) {
      if (!v.key) continue;
      try { await artifacts.deleteReview(v.key); } catch (e) { /* 忽略 */ }
      try { await artifacts.deleteFlowcharts(v.key); } catch (e) { /* 忽略 */ }
    }
    fs.rmSync(runDir(id), { recursive: true, force: true });
    return true;
  }

  return {
    createRun, loadRun, listRuns, deleteRun, buildReportData, loadJudge,
    versionKey, normalizeWeights, weightedAvg, shuffledVersionIds, saveRun,
    DIMS, DIM_LABEL, DEFAULT_WEIGHTS, VERSION_PRESETS
  };
}

module.exports = { createBench, normalizeWeights, weightedAvg, DIMS, DIM_LABEL, DEFAULT_WEIGHTS, VERSION_PRESETS };
