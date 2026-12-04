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
function fakeAgent(calls) {
  return {
    agentToolEntries: () => [{ id: 'main-agent', kind: 'agent', main: true, label: '本地 agent（主）', cfg: { enabled: true } }],
    agentExplain: async (p) => {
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
    agentExplainWith: async (cfg, p) => fakeAgent(calls).agentExplain(p),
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
    llmChatWith: () => chat(),
    loadSettings: () => ({}),
    resolveConcurrency: () => ({ model: 1, agent: 1, score: 1 }),
    resolveLLM: () => ({ model: 'fake-model' }),
    reviewModelsInUse: () => [{ id: 'main-model', model: 'fake-model' }]
  };
}

(async () => {
  R.begin();
  const repo = makeRepo();
  const { createExplainer } = require(path.join(APP, 'src/engine/explainer.js'));
  const { LocalFsArtifactStore } = require(path.join(APP, 'src/storage/artifactStore.js'));

  try {
    // 一次说明任务：payload 形态与 trigger 产出的完全一致
    async function runOne(tag, payloadExtra) {
      const dataDir = tmpDir('data');
      const artifacts = new LocalFsArtifactStore(dataDir);
      const acalls = [];
      const lcalls = [];
      const ex = createExplainer({
        artifacts,
        llm: fakeLlm(lcalls),
        agent: fakeAgent(acalls),
        kb: { buildBlock: async () => ({ block: '', used: 0 }), docsFor: () => [] },
        queue: { enqueue: () => ({ id: 'derived' }), on() { }, off() { } }
      });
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
      return { store, fcFiles, progress, job, artifacts, key, dataDir, acalls, lcalls };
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
        meta.generator === 'local-agent', JSON.stringify({ generator: meta.generator, model: meta.model }));
    }

    // ---------- F5/F7：静态断言（判据三处必须同源，且都不再被 viaAgent 卡住） ----------
    {
      const ex = fs.readFileSync(path.join(APP, 'src/engine/explainer.js'), 'utf8');
      await R.checkAsync('F5 引擎画流程图的判据不再要求 payload.viaAgent',
        /const fcAllowed = !!\(agentInGens \|\| viaAgent\)/.test(ex) && /payload\.flowchart && fcAllowed/.test(ex),
        '引擎仍在用 payload.viaAgent 单独决定流程图');
      const api = fs.readFileSync(path.join(APP, 'src/http/api.js'), 'utf8');
      const fnBody = api.slice(api.indexOf('function presetHasAgentDeepRead'), api.indexOf('function presetHasAgentDeepRead') + 700);
      await R.checkAsync('F5 webhook 入口的「能画流程图」判据不再要求 viaAgent',
        /hit\.agents\.length/.test(fnBody) && !/hit\.viaAgent/.test(fnBody), fnBody.slice(0, 240));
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
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
