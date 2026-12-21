// engine/bench.js —— 评测台（v2.8.1）：「比较器」语义。
// 日常评审用什么组合（单模型 / 任意多模型组合 / 模型+本地 agent 混合）全量生成，产物里就
// 带着组合信息（meta.model / findingsModels / arbitrator / generatedAt…）；用户给报告起名。
// 评测台不做生成：勾选 2~4 份已有报告（同仓库同 base...target）+ 选评委（模型或本地 agent）
// → 发起时把各报告的说明/发现/组合信息**快照**进 bench/<runId>/（之后重跑报告不影响历史对比）
// → AI 评委对每一处改动逐条打分（匿名乱序防偏、举证+幻觉）→ 可归档对比报告。
'use strict';
const { checkJobLease } = require('../queue/execution');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { extractJson } = require('./detector');
const { effectiveSeverity } = require('../core/contract');

const DIMS = ['factual', 'insight', 'completeness', 'actionable', 'clarity', 'grounding'];
const DIM_LABEL = { factual: '事实准确', insight: '业务洞察', completeness: '完整性', actionable: '可操作性', clarity: '表达质量', grounding: '锚定质量' };
const DEFAULT_WEIGHTS = { factual: 30, insight: 20, completeness: 15, actionable: 15, clarity: 10, grounding: 10 };

function normalizeWeights(w) {
  const out = {};
  let sum = 0;
  for (const d of DIMS) {
    const n = Number(w && w[d]);
    out[d] = Number.isFinite(n) && n > 0 ? Math.min(100, Math.round(n)) : 0;
    sum += out[d];
  }
  if (sum <= 0) return Object.assign({}, DEFAULT_WEIGHTS);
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

// 报告的自动名称：组合信息 + 时间，用户可改名覆盖
function autoLabel(store) {
  const meta = (store && store.meta) || {};
  const parts = [];
  const gen = meta.generator === 'local-agent' ? (meta.model || '本地 agent') : (meta.model || meta.generator || '（未记录模型）');
  if (gen) parts.push(gen);
  const fm = Array.isArray(meta.findingsModels) && meta.findingsModels.length
    ? meta.findingsModels.join(' + ') : (meta.findingsModel || '');
  if (fm) parts.push('检查:' + fm + (meta.arbitrator ? '（仲裁）' : ''));
  const t = String(meta.generatedAt || store.updatedAt || '').replace('T', ' ').slice(5, 16);
  if (t) parts.push(t);
  return parts.join(' · ') || '未命名报告';
}

function createBench(deps) {
  const { artifacts, llm, agent, queue, getDataDir, meta: sharedMeta } = deps;

  const benchRoot = () => path.join(getDataDir(), 'bench');
  const runDir = (id) => path.join(benchRoot(), String(id));
  const runPath = (id) => path.join(runDir(id), 'run.json');
  const judgePath = (id) => path.join(runDir(id), 'judge.json');
  const snapPath = (id, vid) => path.join(runDir(id), `snap-${vid}.json`);
  const labelsPath = () => path.join(benchRoot(), 'labels.json');

  function withExistingRun(id, action) {
    return sharedMeta.locks.run('bench', id, async () => {
      if (!await loadRun(id)) throw new Error('评测运行已删除');
      checkJobLease();
      return action();
    });
  }

  function saveRun(run, creating = false) {
    checkJobLease();
    run.updatedAt = new Date().toISOString();
    if (sharedMeta) {
      const put = () => sharedMeta.put('benchRuns', run);
      return creating ? put() : withExistingRun(run.id, put);
    }
    fs.mkdirSync(runDir(run.id), { recursive: true });
    const tmp = runPath(run.id) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(run, null, 2), 'utf8');
    fs.renameSync(tmp, runPath(run.id));
  }
  function loadRun(id) {
    if (sharedMeta) return sharedMeta.get('benchRuns', id);
    try { return JSON.parse(fs.readFileSync(runPath(id), 'utf8')); } catch (e) { return null; }
  }
  function loadJudge(id) {
    if (sharedMeta) return artifacts.loadBenchPart(id, 'judge').then(j => j || { hunks: {} });
    try { return JSON.parse(fs.readFileSync(judgePath(id), 'utf8')); } catch (e) { return { hunks: {} }; }
  }
  function saveJudge(id, j) {
    checkJobLease();
    if (sharedMeta) return withExistingRun(id, () => artifacts.saveBenchPart(id, 'judge', j));
    const tmp = judgePath(id) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(j, null, 2), 'utf8');
    fs.renameSync(tmp, judgePath(id));
  }
  function loadSnap(id, vid) {
    if (sharedMeta) return artifacts.loadBenchPart(id, 'snap-' + vid).then(snap => {
      if (!snap) throw new Error(`评测运行 ${id} 缺少 ${vid} 快照`);
      return snap;
    });
    try { return JSON.parse(fs.readFileSync(snapPath(id, vid), 'utf8')); } catch (e) { return null; }
  }
  function listRuns() {
    const byTime = (a, b) => String(b.createdAt).localeCompare(String(a.createdAt));
    if (sharedMeta) return Promise.resolve(sharedMeta.list('benchRuns')).then(runs => runs.sort(byTime));
    const out = [];
    let ids = [];
    try { ids = fs.readdirSync(benchRoot()); } catch (e) { return []; }
    for (const id of ids) {
      const r = loadRun(id);
      if (r && r.id) out.push(r);
    }
    return out.sort(byTime);
  }

  // ---- 报告命名（labels.json：storeKey → 用户起的名）----
  function loadLabels() {
    if (sharedMeta) return Promise.resolve(sharedMeta.list('benchLabels')).then(rows => Object.fromEntries(rows.map(r => [r.id, r.label])));
    try { return JSON.parse(fs.readFileSync(labelsPath(), 'utf8')); } catch (e) { return {}; }
  }
  function setLabel(storeKey, label) {
    if (sharedMeta) {
      const name = String(label || '').trim().slice(0, 60);
      return name ? sharedMeta.put('benchLabels', { id: storeKey, label: name }) : sharedMeta.delete('benchLabels', storeKey);
    }
    const all = loadLabels();
    if (label && String(label).trim()) all[storeKey] = String(label).trim().slice(0, 60);
    else delete all[storeKey];
    fs.mkdirSync(benchRoot(), { recursive: true });
    fs.writeFileSync(labelsPath(), JSON.stringify(all, null, 2), 'utf8');
  }

  // ---- 可选报告清单（同一份比对的多次生成产物）----
  // curRepo/curBase/curTarget：当前评审现场，命中的报告排最前（用户决策 3）。
  async function listReviews(curRepo, curBase, curTarget) {
    const labels = await loadLabels();
    const out = [];
    for (const { key, store } of await artifacts.listReviews()) {
      if (!store || !store.meta || !store.hunks) continue;
      const explained = Object.keys(store.hunks).length;
      if (!explained) continue; // 没有说明的报告没有可比内容
      const sev = { blocker: 0, major: 0, minor: 0, info: 0 };
      let fTotal = 0;
      for (const list of Object.values(store.findings || {})) {
        for (const f of list || []) {
          const s = effectiveSeverity(f);
          if (sev[s] !== undefined) sev[s]++;
          fTotal++;
        }
      }
      const meta = store.meta;
      const same = !!(curRepo && curBase && curTarget &&
        path.resolve(store.repo || '') === path.resolve(curRepo) &&
        store.base === curBase && store.target === curTarget);
      out.push({
        key, repo: store.repo || '', base: store.base || '', target: store.target || '',
        label: labels[key] || autoLabel(store),
        customNamed: !!labels[key],
        sameAsCurrent: same,
        explainModel: meta.model || '', generator: meta.generator || '',
        findingsModels: Array.isArray(meta.findingsModels) ? meta.findingsModels : (meta.findingsModel ? [meta.findingsModel] : []),
        findingsMode: meta.findingsMode || '', arbitrator: meta.arbitrator || '',
        generatedAt: meta.generatedAt || store.updatedAt || '',
        explainDurationMs: meta.explainDurationMs != null ? meta.explainDurationMs : null,
        findingsDurationMs: meta.findingsDurationMs != null ? meta.findingsDurationMs : null,
        estCost: (meta.estExplainCost != null || meta.estFindingsCost != null) ? +(((meta.estExplainCost || 0) + (meta.estFindingsCost || 0)).toFixed(2)) : null,
        files: meta.files || 0, totalHunks: meta.totalHunks || Object.keys(store.contexts || {}).length || explained,
        explained, findings: Object.assign({ total: fTotal }, sev)
      });
    }
    out.sort((a, b) => (b.sameAsCurrent - a.sameAsCurrent) ||
      String(b.generatedAt).localeCompare(String(a.generatedAt)));
    return out;
  }

  // ---- 报告副本：同一 (repo, base, target) 的评审产物只有一份，重跑会互相覆盖。
  // 用户想保留多个组合的报告用于对比时，在评测台把当前评审现场「存为副本」：
  // 新随机 key 深拷贝一份（repo/base/target 保持原值，同比对校验不受影响），副本可独立改名。
  async function copyReview(sourceKey) {
    const store = await artifacts.loadReview(sourceKey);
    if (!store || !store.meta || !Object.keys(store.hunks || {}).length) {
      throw new Error('当前评审还没有可保存的说明产物（先跑一遍「生成 AI 说明」）');
    }
    let key = '';
    do { key = crypto.randomBytes(8).toString('hex'); } while (await artifacts.loadReview(key));
    const copy = JSON.parse(JSON.stringify(store));
    if (sharedMeta) {
      for (const id of Object.keys(copy.flowcharts || {})) {
        const html = await artifacts.loadFlowchartHtml(sourceKey, id);
        if (html === null) throw new Error('源评审缺少已登记的流程图：' + id);
        await artifacts.saveFlowchartHtml(key, id, html);
      }
    }
    await artifacts.saveReview(key, copy);
    return { key, label: autoLabel(copy) };
  }

  // ---- 创建对比：校验同仓库同比对，逐版本快照（发起时刻冻结，之后重跑报告不影响本对比）----
  async function createRun(opts) {
    const { keys, label, weights, judge, createdBy } = opts;
    const labels = await loadLabels();
    const versions = [];
    let repo = '', base = '', target = '';
    for (let i = 0; i < keys.length; i++) {
      const store = await artifacts.loadReview(keys[i]);
      if (!store || !store.meta || !Object.keys(store.hunks || {}).length) {
        throw new Error('报告不存在或没有说明内容：' + keys[i]);
      }
      if (!i) { repo = store.repo; base = store.base; target = store.target; }
      else if (store.repo !== repo || store.base !== base || store.target !== target) {
        throw new Error('只能对比同一仓库、同一 base...target 的报告');
      }
      versions.push({ id: String.fromCharCode(65 + i), sourceKey: keys[i], store });
    }
    const id = crypto.randomBytes(5).toString('hex');
    const run = {
      id, label: (label || '').slice(0, 80) || `${versions.length} 份报告对比`,
      repo, base, target, createdBy: createdBy || '',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      status: 'pending', error: null, judgedAt: null, judgeError: null,
      weights: normalizeWeights(weights),
      judge: { type: judge && judge.type === 'agent' ? 'agent' : 'model', name: (judge && judge.name) || '' },
      versions: versions.map(v => ({
        id: v.id, sourceKey: v.sourceKey,
        label: (labels[v.sourceKey] || autoLabel(v.store)).slice(0, 60),
        status: 'done', metrics: null
      }))
    };
    if (!sharedMeta) fs.mkdirSync(runDir(id), { recursive: true });
    for (const v of versions) {
      const s = v.store;
      const snap = {
        sourceKey: v.sourceKey,
        meta: s.meta || {},
        hunks: s.hunks || {},
        contexts: s.contexts || {},
        findings: s.findings || {},
        flowchartCount: Object.keys(s.flowcharts || {}).length
      };
      if (sharedMeta) await artifacts.saveBenchPart(id, 'snap-' + v.id, snap);
      else fs.writeFileSync(snapPath(id, v.id), JSON.stringify(snap), 'utf8');
      const meta = snap.meta;
      const sev = { blocker: 0, major: 0, minor: 0, info: 0 };
      let fTotal = 0;
      for (const list of Object.values(snap.findings)) {
        for (const f of list || []) {
          const s = effectiveSeverity(f);
          if (sev[s] !== undefined) sev[s]++;
          fTotal++;
        }
      }
      const explained = Object.keys(snap.hunks).length;
      const totalHunks = meta.totalHunks || Object.keys(snap.contexts).length || explained;
      const run2 = run.versions.find(x => x.id === v.id);
      run2.metrics = {
        explainModel: meta.model || '', generator: meta.generator || '',
        findingsModels: Array.isArray(meta.findingsModels) ? meta.findingsModels : (meta.findingsModel ? [meta.findingsModel] : []),
        arbitrator: meta.arbitrator || '',
        generatedAt: meta.generatedAt || '',
        explainDurationMs: meta.explainDurationMs != null ? meta.explainDurationMs : null,
        findingsDurationMs: meta.findingsDurationMs != null ? meta.findingsDurationMs : null,
        estCost: (meta.estExplainCost != null || meta.estFindingsCost != null) ? +(((meta.estExplainCost || 0) + (meta.estFindingsCost || 0)).toFixed(2)) : null,
        files: meta.files || 0, totalHunks, explained,
        coverage: totalHunks ? Math.round(explained / totalHunks * 100) : 100,
        findings: Object.assign({ total: fTotal }, sev),
        flowcharts: snap.flowchartCount
      };
    }
    await saveRun(run, true);
    return run;
  }

  // ---- 评委调用：模型走 llmChatWith；本地 agent 走桥接（question 带评分指令与匿名说明）----
  async function judgeAsk(run, file, hunkDiffText, order, labels, bodies) {
    const parts = [`文件路径：${file}`, '', '【代码改动】', String(hunkDiffText).slice(0, 9000), ''];
    for (let i = 0; i < order.length; i++) parts.push(`【说明 ${labels[i]}】`, String(bodies[i]).slice(0, 4000), '');
    parts.push(`请对说明 ${labels.join('、')} 逐份打分，只输出 JSON。`);
    if (run.judge.type === 'agent') {
      if (!agent || !agent.agentExplain) throw new Error('本地 agent 不可用（设置里先配置 agent）');
      const r = await agent.agentExplain({
        kind: 'judge', repoPath: run.repo, filePath: file,
        header: '', diffText: String(hunkDiffText).slice(0, 9000),
        question: JUDGE_SYSTEM + '\n\n' + parts.slice(4).join('\n'),
        sessionKey: String(run.repo || '') + '|judge',   // v2.12.0：评委会话复用
        // v2.19（T02）：评测台**一律不复用** —— 复用会把上一轮评分的上下文带进来，污染评分可比性
        // （同一份说明在两轮之间拿到的分数就没法对比了）。这里显式 false，不受组合开关影响。
        sessionReuse: false,
        // v2.32：评委是**纯文本任务** —— 就着给定的几份匿名说明打分，只输出 JSON，
        // 与仓库内容无关。给工具只会让它去翻代码、把评分理由从「说明本身好不好」变成
        // 「代码写得对不对」，既不公平也多花几十秒。所以这一条停用工具。
        noTools: true
      });
      // v2.9.6：桥接带 question 时走「简短追问」模式，不保证输出 JSON ——
      // 解析不了就回落到模型评委，而不是让整处评分失败
      if (extractJson(r.answer)) return r.answer;
      run.judgeFallback = 'agent 输出非 JSON，已回落模型评委';
    }
    const candidates = llm.reviewModelsInUse('parallel');
    const cfg = candidates.find(m => m.name === run.judge.name) || candidates[0];
    if (!cfg) throw new Error('没有可用的评委模型（请先在设置里配置模型）');
    run.judge.name = cfg.name;
    return llm.llmChatWith(cfg, [
      { role: 'system', content: JUDGE_SYSTEM }, { role: 'user', content: parts.join('\n') }
    ]);
  }

  // ---- AI 评委：逐 hunk 对各版本说明匿名打分（断点续跑）----
  async function judgeRun(run, ctx) {
    const j = await loadJudge(run.id);
    const vids = run.versions.map(v => v.id);
    if (vids.length < 2) throw new Error('至少两份报告才能对比');
    const snaps = {};
    for (const v of run.versions) snaps[v.id] = await loadSnap(run.id, v.id) || { hunks: {}, contexts: {} };
    // hunk 全集：各快照 contexts 的并集（保持文件分组顺序）
    const all = [];
    const seen = new Set();
    for (const vid of vids) {
      for (const [id, c] of Object.entries(snaps[vid].contexts || {})) {
        if (seen.has(id)) continue;
        seen.add(id);
        all.push({ id, file: c.file || '', diffText: c.diffText || '' });
      }
    }
    let done = 0, failed = 0;
    for (const { id, file, diffText } of all) {
      if (ctx.isCanceled()) { ctx.report('评委已取消（已完成部分已保存，可重新发起评分续跑）'); break; }
      if (j.hunks[id] && j.hunks[id].results && !j.hunks[id].error) { done++; continue; }
      const present = vids.filter(vid => snaps[vid].hunks && snaps[vid].hunks[id]);
      if (present.length < 1) { j.hunks[id] = { error: '所有版本均无此说明', order: [] }; failed++; continue; }
      const order = shuffledVersionIds(run.id, id, present);
      const labels = order.map((_, i) => String.fromCharCode(65 + i));
      const bodies = order.map(vid => snaps[vid].hunks[id].body || '');
      let parsed = null, lastErr = null;
      for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
        try {
          let text = await judgeAsk(run, file, diffText, order, labels, bodies);
          if (attempt) text = String(text) + ''; // 重试同一输出再次解析无意义，直接走解析
          const p = extractJson(text);
          if (p && labels.every(lb => p[lb] && p[lb].scores)) parsed = p;
          else lastErr = new Error('评委输出缺少必需字段');
        } catch (e) { lastErr = e; }
      }
      if (!parsed) { j.hunks[id] = { error: String(lastErr && lastErr.message || '评委解析失败').slice(0, 200), order: [] }; failed++; }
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
        j.hunks[id] = { order, results, judgedAt: new Date().toISOString() };
        done++;
      }
      if ((done + failed) % 5 === 0) { await saveJudge(run.id, j); await ctx.touch(); ctx.report(`评委进度 ${done + failed}/${all.length}（成功 ${done}）`); }
    }
    await saveJudge(run.id, j);
    run.judgedAt = new Date().toISOString();
    run.judgeError = failed ? `${failed}/${all.length} 处评分失败（详见报告）` : null;
    ctx.report(`评委完成：${done} 处已评分${failed ? `，${failed} 处失败` : ''}（评委：${run.judge.type === 'agent' ? '本地 agent' : run.judge.name}）`);
  }

  // ---- bench 任务主流程：只评分（生成在日常评审已完成）----
  async function handler(job, ctx) {
    const run = await loadRun(job.payload && job.payload.runId);
    if (!run) { ctx.report('运行记录不存在'); job.error = '运行记录不存在'; return; }
    if (job.payload && job.payload.clearJudge) await saveJudge(run.id, { hunks: {} });
    if (run.status === 'done' && run.judgedAt && !(job.payload && job.payload.judgeOnly)) {
      ctx.report('该运行已完成'); return;
    }
    run.status = 'judging'; await saveRun(run);
    ctx.report(`—— AI 评委打分开始（${run.versions.length} 份报告）——`);
    try {
      await judgeRun(run, ctx);
      run.status = ctx.isCanceled() ? 'canceled' : 'done';
    } catch (e) {
      run.judgeError = String(e.message || e).slice(0, 300);
      run.status = 'error';
      ctx.report('⚠ 评委失败：' + run.judgeError);
    }
    await saveRun(run);
    if (run.status === 'done') ctx.report('对比完成，报告随时可在评测台打开。');
  }

  queue.on('bench', handler);

  // ---- 报告数据装配（给 benchReport 渲染）----
  async function buildReportData(runId) {
    const run = await loadRun(runId);
    if (!run) return null;
    const j = await loadJudge(runId);
    const snaps = {};
    for (const v of run.versions) snaps[v.id] = await loadSnap(runId, v.id) || { hunks: {}, contexts: {} };
    // hunk 全集（并集，按首见顺序）
    const all = [];
    const seen = new Set();
    for (const v of run.versions) {
      for (const [id, c] of Object.entries(snaps[v.id].contexts || {})) {
        if (seen.has(id)) continue;
        seen.add(id);
        all.push({ id, file: c.file || '', header: c.header || '' });
      }
    }
    const hunks = all.map(({ id, file, header }) => {
      const rec = { id, file, header, vers: {} };
      for (const v of run.versions) {
        const body = snaps[v.id].hunks && snaps[v.id].hunks[id];
        const jr = j.hunks[id] && j.hunks[id].results && j.hunks[id].results[v.id];
        rec.vers[v.id] = {
          expl: body ? String(body.body || '').slice(0, 6000) : null,
          scores: jr ? jr.scores : null,
          agg: jr ? jr.agg : null,
          hallucinations: jr ? jr.hallucinations : [],
          evidence: jr ? jr.evidence : '',
          comment: jr ? jr.comment : '',
          judgeError: (j.hunks[id] && j.hunks[id].error) || null
        };
      }
      return rec;
    });
    return {
      run: {
        id: run.id, label: run.label, repo: run.repo, base: run.base, target: run.target,
        createdAt: run.createdAt, createdBy: run.createdBy, status: run.status,
        weights: run.weights, judgeType: run.judge.type, judgeName: run.judge.name,
        judgedAt: run.judgedAt, judgeError: run.judgeError,
        ...(sharedMeta ? { artifactStore: 's3' } : {}),
        versions: run.versions.map(v => ({ id: v.id, label: v.label, status: v.status, error: v.error, metrics: v.metrics }))
      },
      dimLabels: DIM_LABEL,
      hunks
    };
  }

  async function deleteRun(id) {
    if (sharedMeta) {
      if (!/^[0-9a-f]{10}$/.test(id)) return false;
      return sharedMeta.locks.run('bench', id, async () => {
        const run = await loadRun(id);
        await sharedMeta.delete('benchRuns', id);
        await artifacts.deleteBenchParts(id);
        return !!run;
      });
    }
    const run = loadRun(id);
    if (!run) return false;
    // 只删 bench 归档（run/judge/snap），源报告产物不动（它们是用户日常评审的数据）
    fs.rmSync(runDir(id), { recursive: true, force: true });
    return true;
  }

  return {
    createRun, loadRun, listRuns, deleteRun, buildReportData, loadJudge, saveRun,
    listReviews, setLabel, autoLabel, copyReview,
    normalizeWeights, weightedAvg, shuffledVersionIds,
    DIMS, DIM_LABEL, DEFAULT_WEIGHTS
  };
}

module.exports = { createBench, normalizeWeights, weightedAvg, DIMS, DIM_LABEL, DEFAULT_WEIGHTS };
