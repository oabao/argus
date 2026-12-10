// tests/checks/c47-flowchart-preset-agent.js —— 流程图前置 = 组合里有本地 agent（F1~F7）
//
// 依据 tests/acceptance/flowchart-preset-agent.md
//
// 用户真报障（2026-12-04，内网 GitLab 真实 MR）：
//   webhook 地址写了 flowchart=1，组合「默认组合」= main-model + main-agent（viaAgent=true），
//   跑完却一张流程图都没有，进度里连一行跟流程图有关的字都没有。
//
// 根因：三处判据各说各话。前端/webhook 入口判「组合有 agent 且 viaAgent」→ 通过；
//   引擎判「payload.flowchart && payload.viaAgent」→ 因为组合勾了 2 个生成器走「逐处择优」，
//   择优路径不再走整窗深读，viaAgent 在引擎里已不代表「有没有 agent 参与」，于是静默不画。
//   同一个字段还让来源标注把 agent 深读的说明标成「模型直连」。
//
// 造数方式：**真跑一次说明任务**（临时 git 仓库 + 假 agent / 假模型 + 真 artifacts 落盘），
// 断言看的是「产物里到底有没有流程图」，而不是源码里有没有某个字符串 ——
// 后者会把「改了一行注释」当成修好了。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const H = require('../lib/harness');
const { ROOT, createRunner } = H;

const R = createRunner('流程图前置 = 组合里有本地 agent（F1~F7）');
const APP = path.join(ROOT, 'app');

function tmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'argus-fc-' + tag + '-'));
}

// 造一个两分支的临时仓库：一个正常代码文件（2 处改动）+ 一个测试文件 + 一个 md
function makeRepo() {
  const dir = tmpDir('repo');
  const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'function a() {\n  return 1;\n}\nmodule.exports = a;\n');
  fs.writeFileSync(path.join(dir, 'test', 'a.test.js'), 'test("a", () => {});\n');
  fs.writeFileSync(path.join(dir, 'README.md'), '# t\n');
  git('add', '-A');
  git('commit', '-qm', 'init');
  git('checkout', '-q', '-b', 'feature');
  fs.writeFileSync(path.join(dir, 'src', 'a.js'),
    'function a() {\n  if (!a.cache) a.cache = new Map();\n  return a.cache.get(1) || 1;\n}\nmodule.exports = a;\n');
  fs.writeFileSync(path.join(dir, 'test', 'a.test.js'), 'test("a", () => { expect(1).toBe(1); });\n');
  fs.writeFileSync(path.join(dir, 'README.md'), '# t\n\n补一段说明。\n');
  git('add', '-A');
  git('commit', '-qm', 'feat');
  return dir;
}

// 假 agent：/explain 按 payload.kind 分流。hunk → 返回带 HUNK_ID 的说明；
// flowchart → 返回严格 JSON（每个 hunkId 一条），这样才走得到 renderFlowchartHtml。
function fakeAgent(calls, records) {
  return {
    agentConfig: () => ({ enabled: false }),
    agentToolEntries: () => ['main-agent', 'a_second'].map(id => ({ id, kind: 'agent', label: id, cfg: { id, enabled: true } })),
    agentExplain: async (p, cfg) => {
      records.push({ kind: p.kind, id: cfg && cfg.id, dir: p.repoPath });
      if (p.kind === 'flowchart' && cfg && cfg.id === 'a_second' && !p.question.includes('上一次输出')) {
        return { answer: '{}', agent: cfg.id };
      }
      if (p.kind === 'journey') return { answer: '{}', agent: cfg.id };
      calls.push(p.kind);
      if (p.kind === 'flowchart') {
        const ids = (String(p.diffText || '').match(/\[HUNK_ID\]\s*(\S+)/g) || [])
          .map(s => s.replace(/\[HUNK_ID\]\s*/, '').trim())
          .filter((v, i, arr) => arr.indexOf(v) === i);
        const flowcharts = ids.map(id => ({
          hunkId: id,
          summary: '说明 ' + id,
          codeFlow: [{ from: 'a()', to: 'Map.get', note: '命中缓存' }],
          bizChain: [{ step: '读取缓存', detail: '避免重复计算' }],
          impacts: ['a 的调用方']
        }));
        return { answer: JSON.stringify({ flowcharts }), agent: 'fake-agent', ms: 5 };
      }
      const ids = (String(p.diffText || '').match(/\[HUNK_ID\]\s*(\S+)/g) || [])
        .map(s => s.replace(/\[HUNK_ID\]\s*/, '').trim())
        .filter((v, i, arr) => arr.indexOf(v) === i);
      const body = ids.map(id => `**${id}**\n**改动逻辑**：加了缓存。\n**为什么这样改**：省重复计算。\n**影响面**：a 的调用方。\n**风险点**：缓存不失效。`).join('\n\n');
      return { answer: body, agent: 'fake-agent', ms: 5 };
    },
    agentExplainWith: async (cfg, p) => fakeAgent(calls, records).agentExplain(p, cfg),
    agentStatus: () => ({ enabled: true }),
    reviewAgentsInUse: () => [],
    mainRunner: () => ({ id: 'main-agent', label: '本地 agent（主）', cfg: { enabled: true } }),
    resolveAgentTimeoutMs: () => 1000
  };
}

// 假模型：整文件一次调用，返回带 HUNK_ID 的说明（用于择优里的模型侧）
function fakeLlm(calls) {
  const entries = [
    { id: 'main-model', kind: 'model', main: true, name: 'main-model', label: 'main-model', cfg: {} }
  ];
  const chat = async (messages) => {
    calls.push('model');
    const text = (messages || []).map(m => m.content || '').join('\n');
    const ids = (text.match(/\[HUNK_ID\]\s*(\S+)/g) || []).map(s => s.replace(/\[HUNK_ID\]\s*/, '').trim())
      .filter((v, i, arr) => arr.indexOf(v) === i);
    // 事实核查（择优打分）也要走这里：它不是说明请求，直接给个高分形态
    if (/核查|支持|score/i.test(text) && !ids.length) return '1';
    return ids.map(id => `**${id}**\n**改动逻辑**：模型侧说明。\n**为什么这样改**：兼容。\n**影响面**：调用方。\n**风险点**：无。`).join('\n\n');
  };
  return {
    modelToolEntries: () => entries,
    llmChat: chat,
    llmChatWith: (cfg, msgs) => chat(msgs),
    loadSettings: () => ({}),
    resolveConcurrency: () => ({ model: 1, agent: 1, score: 1 }),
    resolveLLM: () => ({ model: 'fake-model' }),
    reviewModelsInUse: () => [{ id: 'main-model', model: 'fake-model' }]
  };
}

(async () => {
  R.begin();
  const repo = makeRepo();
  const tempDirs = [repo];
  const repoGit = (...args) => execFileSync('git', args, { cwd: repo });
  const { createExplainer } = require(path.join(APP, 'src/engine/explainer.js'));
  const { LocalFsArtifactStore } = require(path.join(APP, 'src/storage/artifactStore.js'));

  try {
    // 一次说明任务：payload 形态与 trigger 产出的完全一致
    async function runOne(tag, payloadExtra, failAgent = false) {
      const dataDir = tmpDir('data');
      tempDirs.push(dataDir);
      const artifacts = new LocalFsArtifactStore(dataDir);
      const acalls = [];
      const lcalls = [];
      const records = [], queued = [];
      const deps = {
        artifacts,
        llm: fakeLlm(lcalls),
        agent: fakeAgent(acalls, records),
        kb: { buildBlock: async () => ({ block: '', used: 0 }), docsFor: () => [] },
        queue: { enqueue: (kind, payload) => { queued.push({ kind, payload }); return { id: 'derived' }; }, on() {}, off() {} }
      };
      if (failAgent) deps.agent.agentExplainWith = async (cfg, p) => {
        records.push({ kind: p.kind, id: cfg.id });
        throw new Error('CLI 认证失败');
      };
      const ex = createExplainer(deps);
      const key = artifacts.storeKey(repo, 'main', 'feature');
      const job = {
        id: 'job-' + tag,
        payload: Object.assign({
          repo, base: 'main', target: 'feature', key,
          useKb: false, viaAgent: false, flowchart: false,
          tools: { explain: ['main-model', 'main-agent'] }   // 组合展开后就是这两条
        }, payloadExtra || {})
      };
      const progress = [];
      const ctx = { report: (t) => progress.push(String(t)), touch() { }, isCanceled: () => false };
      await ex.handler(job, ctx);
      const store = await artifacts.loadReview(key);
      const fcFiles = (() => {
        try { return fs.readdirSync(path.join(dataDir, 'flowcharts', key)); } catch (e) { return []; }
      })();
      return { store, fcFiles, progress, job, artifacts, key, dataDir, acalls, lcalls, deps, records, queued, ctx };
    }

    // ---------- F1：组合 = 模型 + agent（viaAgent=true）+ flowchart=1 → 必须有流程图 ----------
    {
      const r = await runOne('f1', { viaAgent: false, flowchart: true });
      await R.checkAsync('F1 前置：说明真的产出了（不是空跑）',
        !!(r.store && Object.keys(r.store.hunks || {}).length > 0),
        JSON.stringify({ hunks: Object.keys((r.store || {}).hunks || {}).length }));
      await R.checkAsync('F1 组合里同时有模型和 agent 时，勾了流程图就必须生成（用户报障点）',
        r.fcFiles.length > 0, JSON.stringify({ fcFiles: r.fcFiles, progress: r.progress.slice(-6) }));
      await R.checkAsync('F1 流程图登记进了产物（界面据此出「流程图」页签）',
        !!(r.store && Object.keys(r.store.flowcharts || {}).length > 0),
        JSON.stringify(Object.keys((r.store || {}).flowcharts || {})));
      await R.checkAsync('F1 agent 侧真的被调用过（流程图画的是真实调用链，不是模型编的）',
        r.acalls.includes('flowchart'), JSON.stringify(r.acalls.slice(-6)));
      await R.checkAsync('F1 测试文件不出流程图（原有排除口径不变）',
        !r.fcFiles.some(f => /a\.test/.test(String((r.store.flowcharts || {})[f.replace(/\.html$/, '')] || {}) + f)),
        JSON.stringify(r.fcFiles));
    }

    // ---------- F2：全部走 agent 深读（viaAgent=true、只勾 agent）→ 也必须生成 ----------
    {
      const r = await runOne('f2', { viaAgent: true, flowchart: true, tools: { explain: ['main-agent'] } });
      await R.checkAsync('F2 只勾本地 agent 走整窗深读时同样生成流程图',
        r.fcFiles.length > 0, JSON.stringify({ fcFiles: r.fcFiles, progress: r.progress.slice(-5) }));
    }

    // ---------- F3：没开流程图就绝不生成（不许多做事） ----------
    {
      const r = await runOne('f3', { viaAgent: false, flowchart: false });
      await R.checkAsync('F3 没勾流程图时一份都不生成（不会自作主张）',
        r.fcFiles.length === 0 && !Object.keys((r.store || {}).flowcharts || {}).length,
        JSON.stringify(r.fcFiles));
    }

    // ---------- F4：组合里没有 agent → 不生成，且进度里要说明为什么 ----------
    {
      const r = await runOne('f4', { viaAgent: false, flowchart: true, tools: { explain: ['main-model'] } });
      await R.checkAsync('F4 勾选里没有本地 agent 时不冒充流程图（画不出真实调用链就不画）',
        r.fcFiles.length === 0, JSON.stringify(r.fcFiles));
      await R.checkAsync('F4 不生成时进度里不给假承诺（不出现「已勾选流程图」的字样）',
        !r.progress.some(l => /已勾选流程图/.test(l)),
        JSON.stringify(r.progress.slice(0, 4)));
    }

    // ---------- F6：来源标注必须真实（agent 深读的说明不能标成模型直连） ----------
    {
      const r = await runOne('f6', { viaAgent: false, flowchart: false, tools: { explain: ['main-agent'] } });
      const meta = (r.store && r.store.meta) || {};
      await R.checkAsync('F6 agent 产出的说明，generator 必须是 local-agent（不能标成 model）',
        meta.generator === 'local-agent' && r.acalls.includes('hunk') && r.lcalls.length === 0 &&
        Object.values(r.store.hunks).every(h => h.via === 'agent'), JSON.stringify({ generator: meta.generator, model: meta.model }));
    }

    // ---------- 选定工具贯穿派生链路，兼容旧请求 ----------
    {
      const ex = fs.readFileSync(path.join(APP, 'src/engine/explainer.js'), 'utf8');
      const r = await runOne('selected', { viaAgent: false, flowchart: true, journey: true, tools: { explain: ['a_second'] } });
      R.check('仅选第二条，说明、流程图首调与重试都收到第二个 cfg', r.fcFiles.length > 0 &&
        r.records.filter(c => c.kind === 'flowchart').length >= 2 && r.records.some(c => c.kind === 'hunk') &&
        r.records.every(c => c.id === 'a_second'));
      const derived = r.queued.find(j => j.kind === 'journey');
      R.check('旅程仅携带来源 ID', derived && derived.payload.sourceToolId === 'a_second' && !derived.payload.agentCfg);
      repoGit('checkout', '-q', 'main');
      await require('../../app/src/engine/journey').createJourney(r.deps).handler(derived, r.ctx);
      const jc = r.records.filter(c => c.kind === 'journey');
      R.check('默认关闭时派生旅程仍准备目标检出，实际调用第二条 Agent', jc.length > 0 &&
        jc.every(c => c.id === 'a_second' && c.dir && c.dir !== repo));
      const store = r.artifacts.loadReview(r.key);
      store.meta.runConfig = { kind: 'findings', tools: { check: [{ id: 'main-agent' }] } };
      r.artifacts.saveReview(r.key, store);
      const seen = [];
      r.deps.agent.aiAnswer = async (request, cfg) => {
        seen.push(cfg && cfg.id);
        return { via: 'agent', answer: '回答' };
      };
      const hunkId = Object.keys(store.hunks)[0];
      const handler = require('../../app/src/http/api').createApi(r.deps).handleApi;
      const call = async (url, body) => {
        const res = { writeHead() {}, end() {} };
        await handler({ method: 'POST', url, headers: {} }, res, url, { key: r.key, hunkId, ...body }, { role: 'owner' });
        if (res._runlogRes.status !== 200) throw new Error(JSON.stringify(res._runlogRes));
        return res._runlogRes.body;
      };
      const ask = (body = {}) => call('/api/ask', { question: '为什么', ...body });
      await ask();
      R.check('说明后再跑检查，追问仍由说明选择的第二条回答', seen.at(-1) === 'a_second');
      store.findings[hunkId] = [{ findingsGenerators: ['main-agent'] }];
      r.artifacts.saveReview(r.key, store);
      await ask({ sourceKind: 'findings' });
      R.check('同一处同时有说明与发现，引用发现采用检查侧选择', seen.at(-1) === 'main-agent');
      await call('/api/sel-explain', { selId: 'selection', code: 'return a;', file: 'src/a.js' });
      const withSelection = r.artifacts.loadReview(r.key);
      withSelection.hunks[hunkId].explainGenerators = ['main-agent'];
      r.artifacts.saveReview(r.key, withSelection);
      await call('/api/sel-ask', { selId: 'selection', question: '谁调用？' });
      R.check('划词后的追问保持原选区执行者', seen.slice(-2).every(id => id === 'a_second'));
      const onlyFinding = structuredClone(store);
      delete onlyFinding.hunks[hunkId];
      onlyFinding.meta.generatedAt = '2026-01-01';
      r.artifacts.saveReview(r.key, onlyFinding);
      await ask();
      R.check('目标只有发现，即使别处有说明也按检查侧选择', seen.at(-1) === 'main-agent');
      delete store.meta.explainGenerators;
      delete store.hunks[hunkId].explainGenerators;
      r.artifacts.saveReview(r.key, store);
      await ask();
      R.check('旧说明无选择记录，追问使用旧默认', !seen.at(-1));
      store.meta.explainGenerators = ['a_expired'];
      r.artifacts.saveReview(r.key, store);
      let why = '';
      const before = seen.length;
      try { await ask(); } catch (e) { why = e.message; }
      R.check('追问显式 ID 失效时明确失败并且不改绑', why.includes('a_expired') && seen.length === before);
      const fallback = await runOne('agent-failure', { tools: { explain: ['a_second'] }, viaAgent: false }, true);
      const notes = Object.values(fallback.store.hunks);
      R.check('单 Agent 失败退回模型，执行记录、报告和每处说明来源一致',
        fallback.records.some(c => c.id === 'a_second' && c.kind === 'hunk') &&
        fallback.lcalls.length > 0 && notes.length > 0 && notes.every(n => n.via === 'model') &&
        fallback.store.meta.generator === 'model' && fallback.progress.some(s => s.includes('退回模型直连')));
      const oldEntries = r.deps.agent.agentToolEntries;
      r.deps.agent.agentToolEntries = () => oldEntries().filter(t => t.id !== 'a_second');
      const beforeJourney = r.records.length;
      let staleJourney = '';
      try {
        await require('../../app/src/engine/journey').createJourney(r.deps).handler(derived, r.ctx);
      } catch (e) { staleJourney = e.message; }
      R.check('派生旅程的来源被停用，报告其 ID 且不调用池里的另一条', staleJourney.includes('a_second') &&
        r.records.length === beforeJourney);
      r.deps.agent.agentToolEntries = oldEntries;
      const legacy = await runOne('legacy', { tools: null, viaAgent: true, flowchart: true });
      R.check('未选择工具的旧请求仍走旧默认', legacy.acalls.includes('hunk') && legacy.fcFiles.length > 0 &&
        legacy.records.every(c => !c.id));
      const modelOnly = await runOne('model-only', { tools: { explain: ['main-model'] }, viaAgent: true, flowchart: true });
      R.check('仅选模型，旧 viaAgent 标志不触发流程图或 Agent 说明', !modelOnly.acalls.length &&
        modelOnly.store.meta.generator === 'model' && !modelOnly.fcFiles.length);
      const page = fs.readFileSync(path.join(APP, 'public/app.js'), 'utf8');
      await R.checkAsync('F5 界面「含流程图」勾选框的可用判据同样只认 agent（三处同源）',
        /return !!\(p && presetAgents\(p\)\.length\);/.test(page),
        '界面仍在要求 viaAgent');
      await R.checkAsync('F5 界面的禁用原因里不再出现「没开深读」这种已不成立的说法',
        !/所选组合没开「用本地 agent 深读」/.test(page), '仍留着旧口径');
      await R.checkAsync('F7 文档文件与测试文件的排除口径仍在（流程图不是无差别无限生成）',
        /isTestPath\(f\.path\)/.test(ex) && /isDocPath\(f\.path\)/.test(ex), '排除口径被删了');
    }
  } catch (e) {
    await R.checkAsync('用例未抛异常', false, (e && e.stack) || String(e));
  }
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
