// tests/checks/c82-model-finding-agent-review.js —— 模型发现默认由复核 Agent 核实
//
// 新增规则：配置了复核 Agent 时，模型直连发现的条目即使 confidence=high、依据里写了
// 可核对的“文件:行号”，也要进入自动复核候选——模型拿不到仓库上下文，证据看起来再足
// 也可能是猜的；Agent 发现的条目仍只在“证据不足”时自动补证。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const H = require('../lib/harness');
const { createLlm } = require('../../app/src/engine/llm');
const { createAgent } = require('../../app/src/engine/agent');
const { createDetector } = require('../../app/src/engine/detector');
const { LocalFsArtifactStore } = require('../../app/src/storage/artifactStore');

const R = H.createRunner('c82 模型发现默认由复核 Agent 核实');
R.begin();

const highF = (id, title) => ({
  hunkId: id, severity: 'major', category: 'bug', confidence: 'high',
  title, description: '模型给出看起来很完整的依据', evidence: 'src/x.js:1 明确看到缺少校验', suggestion: '补充校验'
});
const agentVerdict = JSON.stringify({
  status: 'confirmed', finalSeverity: 'major', note: 'Agent 到仓库核实后成立',
  facts: [{ text: '核实依据', source: 'src/x.js:1' }], premises: [],
  counter: [], support: [{ text: '确认问题存在', source: 'src/x.js:1' }],
  counterSearch: { state: 'searched_none', queries: [{ pattern: 'x', scope: 'src' }] },
  supportSearch: { state: 'found', queries: [{ pattern: 'x', scope: 'src' }] }
});

(async () => {
  const repo = H.makeRepo({ 'src/x.js': 'const a = 1;\n' }, { change: { files: { 'src/x.js': 'const a = 2;\n' } } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c82-'));
  const artifacts = new LocalFsArtifactStore(dir);
  const key = artifacts.storeKey(repo.dir, 'main', 'feature');
  const llm = createLlm(dir);
  const settings = llm.loadSettings();
  settings.reviewAgents = [{ id: 'a_review', agent: 'claude', name: 'review-agent', enabled: true, bridgeUrl: 'http://127.0.0.1:1' }];
  settings.defaultAgentId = '';
  settings.verify = { verifier: { type: 'agent', agent: 'a_review' }, scope: 'all', maxPerRun: 10 };
  llm.saveSettings(settings);
  llm.reviewModelsInUse = () => [{ id: 'm1', name: 'model-a' }];
  llm.llmChatWith = async (_cfg, messages) => {
    const m = /\[HUNK_ID\]\s*([a-f0-9]{8})/.exec(messages[1].content);
    return JSON.stringify({ findings: [highF(m ? m[1] : '', '模型发现-证据看起来很足')] });
  };
  llm.llmChat = async () => agentVerdict;

  const agent = createAgent({ llm, dataDir: dir, config: {}, runlog: { agent() {} } });
  let aiCalls = [];
  agent.aiAnswer = async (req, cfg) => {
    aiCalls.push({ req, cfg });
    return { via: 'agent', answer: agentVerdict };
  };
  typeAgentExplain(agent, 'review-agent');

  const deps = { artifacts, queue: { on() {} }, agent, llm, kb: {}, config: {}, trigger: {} };
  const det = createDetector(deps);
  const { handler } = det;
  const progress = [];
  const ctx = { report: l => progress.push(String(l)), touch() {}, isCanceled: () => false };
  const run = async (extra) => {
    aiCalls = [];
    progress.length = 0;
    const job = { payload: Object.assign({ key, repo: repo.dir, base: 'main', target: 'feature', mode: 'single', autoVerify: true, useKb: false }, extra || {}) };
    await handler(job, ctx);
    if (job.error) throw new Error(job.error);
    return artifacts.loadReview(key);
  };

  try {
    // ---------- 1. 纯函数来源判别 ----------
    const isM = det.isModelFinding;
    R.check('c82 detectedBy=model → 模型发现', isM({ detectedBy: 'model' }, ['claude']) === true);
    R.check('c82 detectedBy=claude 且 claude 是 Agent → 不是模型发现', isM({ detectedBy: 'claude' }, ['claude']) === false);
    R.check('c82 模型+Agent 合并来源 → 含模型，需复核', isM({ detectedBy: 'deepseek-flash+claude' }, ['claude']) === true);
    R.check('c82 纯 Agent 共识（多 Agent）→ 不是模型发现', isM({ detectedBy: 'claude+codex' }, ['claude', 'codex']) === false);
    R.check('c82 detectedBy 为空按模型发现处理（保守）', isM({ detectedBy: '' }, ['claude']) === true);

    // ---------- 2. 模型发现：证据充分仍自动调用复核 Agent ----------
    let store = await run();
    let list = Object.values(store.findings)[0] || [];
    let f = list[0] || {};
    R.check('c82 模型发现（high + 文件:行号）仍自动请求复核 Agent',
      aiCalls.length === 1 && aiCalls[0].req.agentPayload.kind === 'verify' && aiCalls[0].cfg.id === 'a_review',
      JSON.stringify(aiCalls.map(x => ({ kind: x.req.agentPayload && x.req.agentPayload.kind, id: x.cfg && x.cfg.id }))));
    R.check('c82 模型发现的复核结果落盘（verification.verifier 是 Agent）',
      f.detectedBy === 'model-a' && f.confidence === 'high' && f.verification &&
      f.verification.verifier.type === 'agent' && f.verification.status === 'confirmed' && f.verification.finalSeverity === 'major',
      JSON.stringify({ by: f.detectedBy, conf: f.confidence, v: f.verification && { t: f.verification.verifier, s: f.verification.status } }));
    R.check('c82 进度文案说明模型发现默认复核', progress.some(l => /自动复核 1\/1 条/.test(l)), progress.join(' | '));

    // ---------- 3. 复核方是模型直连时仍跳过自动复核 ----------
    settings.verify = { verifier: { type: 'model', agent: '' }, scope: 'all' };
    llm.saveSettings(settings);
    artifacts.saveReview(key, {});
    store = await run();
    f = (Object.values(store.findings)[0] || [])[0] || {};
    R.check('c82 复核方未配置 Agent（模型直连）→ 跳过自动复核',
      aiCalls.length === 0 && !f.verification && progress.some(l => l.includes('跳过自动补证')),
      JSON.stringify({ calls: aiCalls.length, hasV: !!f.verification, progress }));

    // ---------- 4. Agent 发现且证据充分：不重复自动补证 ----------
    settings.verify = { verifier: { type: 'agent', agent: 'a_review' }, scope: 'all' };
    llm.saveSettings(settings);
    artifacts.saveReview(key, {});
    const agentExplain = agent.agentExplainWith;
    agent.agentExplainWith = async (cfg, payload) => {
      const m = /\[HUNK_ID\]\s*([a-f0-9]{8})/.exec(String(payload.question || ''));
      return { via: 'agent', answer: JSON.stringify({ findings: [highF(m ? m[1] : '', 'Agent 自己发现的问题')] }) };
    };
    store = await run({ mode: 'agent' });
    agent.agentExplainWith = agentExplain;
    f = (Object.values(store.findings)[0] || [])[0] || {};
    R.check('c82 Agent 自己发现且高置信有位置证据 → 不再自动复核',
      f.detectedBy === 'review-agent' && f.verification === undefined && aiCalls.length === 0,
      JSON.stringify({ by: f.detectedBy, hasV: !!f.verification, calls: aiCalls.length }));
    R.check('c82 Agent 发现跳过时进度明确说没有需要复核的发现',
      progress.some(l => /没有需要 Agent 复核的发现/.test(l)), progress.join(' | '));
  } catch (e) {
    R.check('c82 用例未抛异常', false, (e && e.stack) || String(e));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    repo.rm();
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})();

function typeAgentExplain(agent, label) {
  agent.agentExplainWith = async () => ({ via: 'agent', answer: JSON.stringify({ findings: [] }), agent: label });
}
