// tests/ui/u14-tools-picker.js —— 「模型与 Agent 集中配置 + 本次工具勾选 + 保存禁止重复 + 按项目默认」验收（TOOL-*）
//
// 立场：这份用例是**独立验收**，不参考实现方 test/checks/c16-tools.js 的断言。它只回答一个
// 问题：一个没用过这功能的人，按界面上写的去操作，能不能达到产品承诺的效果。
//
// 怎么做到「不花钱、又能真跑一遍」：
//   · 本机起一个**假模型端点**（OpenAI 兼容 /chat/completions），按请求内容返回三种东西：
//     ① 说明正文（带 GEN=<模型名> 标记，用来判断「这份文案是谁写的」）
//     ② 复核判定 JSON（按候选正文里的标记决定 support/counter 条数 → 决定择优分数）
//     ③ 评审发现 JSON（hunkId 从 prompt 的 [HUNK_ID] 里取，保证过契约校验）
//   · 断网端点用 http://127.0.0.1:9/v1（连接立刻被拒，llm.js 重试 1 次后失败，很快）
//   · 隔离实例：rsync 一份 app 到临时目录（不含 data）、端口 8870，绝不碰 8799 预览实例
//
// 怎么跑（**不进 run-all.js**：自包含但要 5~6 分钟，塞进发版闸门会让每次发版翻倍，故独立跑）：
//   NODE_PATH=/Users/zmb/.workbuddy/binaries/node/workspace/node_modules \
//   /Users/zmb/.workbuddy/binaries/node/versions/22.22.2-6/bin/node tests/ui/u14-tools-picker.js
//
//   同机多人并行跑时用 env 把三个端口整体挪开（默认 8870/8871/8873）：
//   U12_APP_PORT=8880 U12_FAKE_PORT=8881 U12_AUTH_PORT=8883 …（同上命令）
//   输出末行固定 `结果：N 通过，M 失败[，K 跳过]`，退出码 = 失败数（0 = 全绿）。
//   依赖：playwright-core（NODE_PATH）+ chromium（默认路径见下方 EXE，可用 CHROME_PATH 覆盖）。
//   结尾会自己停实例、删临时仓库与假端点，不残留进程/端口。
//
// 覆盖（编号与任务书 A~E 对齐）：
//   A 配置与去重（主模型/主 Agent 不可删、重复保存 400、换 Key 可存、脱敏、主 Agent 关闭时边界）
//   B 说明侧多选与择优（上限 3、请求体、单侧失败不失败任务、chosen 属勾选集合、只勾副模型不回落主模型）
//   C 检查侧数量一致性（0 个禁用、界面/估算/实跑三数一致、只勾 agent 时模型 0 调用、四个快捷动作）
//   D 按项目默认（保存能读回、重开预填、换仓库不串、未登录 401、伪造 repo 不 500）
//   E 回归（不带 tools 走老路径、控制台无报错、无 agent 时流程图置灰）
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const { chromium } = require('playwright-core');
const { createRunner, startInstance, makeRepo, sleep, httpJsonAs } = require('../lib/harness');

const EXE = process.env.CHROME_PATH
  || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';

// 端口：8870 隔离实例 / 8871 假模型 / 8873 第二个（开了登录的）实例做权限校验
// 同机多人同时跑这份用例会互撞（startInstance 遇到端口被占会直接报错退出），
// 所以允许用环境变量整体挪开，例如：
//   U12_APP_PORT=8880 U12_FAKE_PORT=8881 U12_AUTH_PORT=8883 node tests/ui/u14-tools-picker.js
// 默认值保持原样，断言与行为不随端口变化。
const APP_PORT = Number(process.env.U12_APP_PORT) || 8870;
const FAKE_PORT = Number(process.env.U12_FAKE_PORT) || 8871;
const AUTH_PORT = Number(process.env.U12_AUTH_PORT) || 8873;
// 断网端点：9 端口通常无人监听 → ECONNREFUSED，llm 重试一次即失败
const DEAD_BASE = 'http://127.0.0.1:9/v1';

const R = createRunner('u14 工具勾选（模型/Agent 集中配置 · 每次勾选 · 项目默认）');
R.begin();

// ======================= 假模型端点 =======================
// 只实现 POST /v1/chat/completions。所有请求都记进 calls[]，用例靠它证明「到底调了谁、调了几次」。
function createFakeLlm(port) {
  const calls = [];
  const srv = http.createServer((req, res) => {
    if (!/\/chat\/completions$/.test(req.url || '')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end('{"error":"not found"}');
    }
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(raw); } catch (e) { body = null; }
      const msgs = (body && body.messages) || [];
      const sys = msgs.filter(m => m && m.role === 'system').map(m => String(m.content || '')).join('\n');
      const user = msgs.filter(m => m && m.role === 'user').map(m => String(m.content || '')).join('\n');
      const model = String((body && body.model) || '');
      const hunkIds = [...user.matchAll(/\[HUNK_ID\]\s*([0-9a-f]{8})/g)].map(m => m[1]);
      let kind = 'explain';
      let content = '';
      if (sys.includes('资深代码评审员')) {
        // 检查（Detector）：两处 hunk 会被分成一批（≤2/批），这里逐个回
        kind = 'findings';
        content = JSON.stringify({
          findings: hunkIds.map(id => ({
            hunkId: id, severity: 'minor', category: 'bug', confidence: 'low',
            title: '假发现：边界未校验', description: '（假模型）缺少入参边界校验',
            evidence: 'lib/a.js:2', suggestion: '补一个 >= 0 判断'
          }))
        });
      } else if (user.includes('【被检验的说明】')) {
        // 说明择优的事实核查：按候选正文里的 GEN= 标记给不同证据量 → 分数不同
        kind = 'verdict';
        const bad = /GEN=gen-alpha/.test(user);
        content = bad
          ? JSON.stringify({
            status: 'need_confirm', note: '（假模型）有反例', facts: [], premises: [],
            counter: [{ text: '反例：别处已校验', source: 'lib/a.js:9', cmd: 'grep -n ">= 0" lib/a.js', output: 'lib/a.js:9' }],
            support: [], commands: []
          })
          : JSON.stringify({
            status: 'confirmed', note: '（假模型）两条支持证据', facts: [], premises: [], counter: [],
            support: [{ text: '支持一', source: 'lib/a.js:2' }, { text: '支持二', source: 'lib/a.js:3' }],
            commands: []
          });
      } else {
        kind = 'explain';
        content = hunkIds.map(id =>
          `### [${id}]\n**改动逻辑**：GEN=${model} 把 f() 从无参改成接收 x 并返回 x + 1。\n` +
          '**为什么这样改**：假模型演示用。\n**影响面**：仅本文件。\n**风险点**：x 非数字时会拼字符串。'
        ).join('\n\n');
      }
      calls.push({ kind, model, hunkIds, at: Date.now() });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'fake', choices: [{ index: 0, message: { role: 'assistant', content } }] }));
    });
  });
  return new Promise(resolve => srv.listen(port, '127.0.0.1', () => resolve({
    url: 'http://127.0.0.1:' + port + '/v1',
    calls,
    reset: () => { calls.length = 0; },
    count: (kind) => calls.filter(c => !kind || c.kind === kind).length,
    models: () => [...new Set(calls.map(c => c.model))],
    close: () => { try { srv.close(); } catch (e) { /* 忽略 */ } }
  })));
}

// ======================= 仓库 fixture =======================
// 90 行文件 + 3 处相隔很远的改动 ⇒ git 会切成 3 个 hunk（每次改动间隔 > 6 行上下文）
function bodyWith(lineCount, hitIdx) {
  return Array.from({ length: lineCount }, (_, i) => {
    const v = hitIdx.includes(i) ? 'v' + i + ' + 1' : 'v' + i;
    return 'exports.k' + i + ' = ' + v + ';';
  }).join('\n') + '\n';
}
const HITS = [10, 40, 70];
function makeMultiRepo() {
  const files = {};
  const change = {};
  for (const n of ['a', 'b', 'c']) {
    files['lib/' + n + '.js'] = bodyWith(90, []);
    change['lib/' + n + '.js'] = bodyWith(90, HITS);
  }
  return makeRepo(files, { change: { files: change } });
}

// ======================= 主流程 =======================
let inst = null, authInst = null, fake = null;
const repos = [];
const errs = [];          // 浏览器未捕获异常（E18）
const consoleErrs = [];   // console.error / 页面 JS 报错

(async () => {
  try {
    fake = await createFakeLlm(FAKE_PORT);
    inst = await startInstance({ port: APP_PORT, config: 'auth:\n  enabled: false' });
    const repoA = makeMultiRepo(); repos.push(repoA);
    const repoB = makeRepo({ 'src/only.js': bodyWith(40, []) }, { change: { files: { 'src/only.js': bodyWith(40, [5]) } } });
    repos.push(repoB);

    const api = (m, p, b) => inst.api(m, p, b);

    // ---- 基线设置：主模型 = 假端点；三个副模型（alpha/beta 可达，ghost 不可达）----
    const FAKE = fake.url;
    // modelName 单独给：重复判定的指纹含 model 字段，所以「同名不同 model」并不算重复
    const SUB = (name, key, base, modelName) => ({
      name, provider: 'custom', baseUrl: base || FAKE, model: modelName || name, apiKey: key
    });
    const CANONICAL_MODELS = () => [
      SUB('gen-alpha', 'sk-sub-SECRET-alpha'),
      SUB('gen-beta', 'sk-sub-SECRET-beta'),
      SUB('ghost', 'sk-sub-SECRET-ghost', DEAD_BASE)
    ];
    const ID = { main: 'main-model', agent: 'main-agent', alpha: '', beta: '', ghost: '' };
    const refreshIds = async () => {
      const c = (await api('GET', '/api/settings')).json || {};
      const byName = (n) => ((c.reviewModels || []).find(m => m.name === n) || {}).id || '';
      ID.alpha = byName('gen-alpha'); ID.beta = byName('gen-beta'); ID.ghost = byName('ghost');
      return c;
    };
    let r = await api('POST', '/api/settings', {
      provider: 'custom', baseUrl: FAKE, apiKey: 'sk-main-SECRET-000', model: 'glm-fake',
      agentEnabled: false, reviewAgents: [], reviewModels: [],
      genSkipNonCode: false, genSkipDirs: ''
    });
    R.check('TOOL-00 基线设置可保存（主模型指向假端点）', r.status === 200 && r.json && r.json.ok, JSON.stringify(r.json));
    r = await api('POST', '/api/settings', { reviewModels: CANONICAL_MODELS() });
    R.check('TOOL-00 三个副模型可保存（ghost 指向断网端点）', r.status === 200, JSON.stringify(r.json));

    let cfg = await refreshIds();
    R.check('TOOL-00 副模型 id 形如 m_<8hex>（三条都真实回传）',
      [ID.alpha, ID.beta, ID.ghost].every(x => /^m_[0-9a-f]{8}$/.test(x)), JSON.stringify(ID));

    // 检查侧跑两次需要「两个都可达」的评审器；alpha/beta 就是
    const dA = await api('POST', '/api/diff', { repo: repoA.dir, base: 'main', target: 'feature', full: true });
    const keyA = (dA.json || {}).key || '';
    const repoAHunks = ((dA.json || {}).files || []).reduce((s, f) => s + (f.hunks || []).length, 0);
    R.check('TOOL-00 仓库 A 的 diff 就绪（9 处改动，供检查侧计数用）',
      dA.status === 200 && !!keyA && repoAHunks === 9, 'key=' + keyA + ' hunks=' + repoAHunks);
    // 仓库 B 只有 1 处改动 —— 后面用它的「单批」对照，看失败原因是不是会因批数而丢
    const dB = await api('POST', '/api/diff', { repo: repoB.dir, base: 'main', target: 'feature', full: true });
    const keyB = (dB.json || {}).key || '';
    R.check('TOOL-00 仓库 B 的 diff 就绪（1 处改动，单批对照用）',
      dB.status === 200 && !!keyB, 'key=' + keyB);

    // =====================================================================
    // A. 配置与去重
    // =====================================================================
    // A1-a：后端 400（同一份配置两条 → 拦下，并点名是 reviewModels）
    // 注意：显示名不同、但 provider/model/baseUrl/apiKey 完全一致 —— 这才是「同一个工具存了两条」
    const dupModels = [SUB('dup-A', 'sk-dup-same', FAKE, 'dup-same-model'), SUB('dup-B', 'sk-dup-same', FAKE, 'dup-same-model')];
    r = await api('POST', '/api/settings', { reviewModels: dupModels, agentEnabled: false, reviewAgents: [] });
    const dupBody = r.json || {};
    R.check('TOOL-A1 后端拦「两条完全相同的副模型」：400 + 文案含「工具重复」+ 指向 reviewModels',
      r.status === 400 && /工具重复/.test(String(dupBody.error)) && dupBody.field === 'reviewModels',
      r.status + ' ' + JSON.stringify(dupBody).slice(0, 200));
    R.check('TOOL-A1 400 响应点名了冲突的两条（conflicts[0].tools 有 2 个名字）',
      Array.isArray((dupBody.conflicts || [])[0] && dupBody.conflicts[0].tools) && dupBody.conflicts[0].tools.length === 2,
      JSON.stringify(dupBody.conflicts));

    // A1-b：把其中一条的 Key 换成别的值 → 能存；两条 id 不同且都是 m_ 前缀
    r = await api('POST', '/api/settings', {
      reviewModels: [SUB('dup-A', 'sk-dup-same', FAKE, 'dup-same-model'), SUB('dup-B', 'sk-dup-other', FAKE, 'dup-same-model')],
      agentEnabled: false, reviewAgents: []
    });
    R.check('TOOL-A2 只改其中一条的 Key → 保存通过（200 ok）', r.status === 200 && r.json && r.json.ok, r.status + ' ' + JSON.stringify(r.json));
    cfg = (await api('GET', '/api/settings')).json || {};
    const dupIds = (cfg.reviewModels || []).map(m => m.id);
    R.check('TOOL-A2 两条 id 不同、且形如 m_ 前缀（服务端分配，不撞车）',
      dupIds.length === 2 && dupIds[0] !== dupIds[1] && dupIds.every(x => /^m_[0-9a-f]{8}$/.test(x)), JSON.stringify(dupIds));

    // A1-c：前端在保存前就标红、且弹窗不关闭（浏览器里做，见下面的 UI 段）
    // A5：主 Agent 关闭时，配一条与主 Agent 同配置的副 Agent → 不应被误判重复
    const SAME_AS_MAIN_AGENT = {
      name: 'sub-like-main', agent: 'auto', bridgeUrl: 'http://127.0.0.1:8790',
      preset: '', model: '', env: '', token: '', enabled: true
    };
    r = await api('POST', '/api/settings', {
      agentEnabled: false, agentBridgeUrl: 'http://127.0.0.1:8790', agentName: 'auto', agentPreset: '', agentModel: '', agentEnv: '',
      reviewAgents: [SAME_AS_MAIN_AGENT]
    });
    R.check('TOOL-A5 主 Agent 关闭时，与主 Agent 同配置的副 Agent 不被误判重复（200）',
      r.status === 200 && r.json && r.json.ok, r.status + ' ' + JSON.stringify(r.json).slice(0, 160));
    // 反向对照：把主 Agent 打开 → 同样配置就该被拦（证明上一条不是「查重压根没生效」）
    r = await api('POST', '/api/settings', { agentEnabled: true });
    R.check('TOOL-A5 对照：主 Agent 打开后，同配置副 Agent 被拦（400 工具重复）',
      r.status === 400 && /工具重复/.test(String((r.json || {}).error)), r.status + ' ' + JSON.stringify(r.json).slice(0, 160));
    // 复原：关掉主 Agent、清空副 Agent 清单
    await api('POST', '/api/settings', { agentEnabled: false, reviewAgents: [] });

    // A4：安全回归 —— 明文密钥一律不得出现在 GET /api/settings
    const AG_TOKEN = 'agent-token-SECRET-777';
    const AG_ENV = 'ANTHROPIC_AUTH_TOKEN=sk-env-SECRET-888\nANTHROPIC_BASE_URL=https://example.invalid';
    r = await api('POST', '/api/settings', {
      agentEnabled: false,
      agentToken: AG_TOKEN, agentEnv: AG_ENV,
      // 副 Agent 自己也带 token / env（这是历史上最容易裸奔的一处）
      reviewAgents: [{
        name: 'sub-agent-secret', agent: 'auto', bridgeUrl: 'http://agent.invalid:8790',
        preset: '', model: '', token: AG_TOKEN, env: AG_ENV, enabled: true
      }]
    });
    R.check('TOOL-A4 前置：带 token / env 的设置能保存', r.status === 200, r.status + ' ' + JSON.stringify(r.json).slice(0, 160));
    const raw = await api('GET', '/api/settings');
    const rawText = raw.text || '';
    const leaked = ['sk-main-SECRET-000', 'sk-sub-SECRET-alpha', 'sk-sub-SECRET-beta',
      AG_TOKEN, 'sk-env-SECRET-888', 'https://example.invalid'].filter(s => rawText.includes(s));
    R.check('TOOL-A4 GET /api/settings 明文不泄漏（主/副 Key、agent token、env 值都不出现）',
      leaked.length === 0, '泄漏项：' + JSON.stringify(leaked));
    const sa = ((raw.json || {}).reviewAgents || [])[0] || {};
    R.check('TOOL-A4 reviewAgents[].token 整段掩成 ***（不给前 6 位）', sa.token === '***', JSON.stringify(sa.token));
    R.check('TOOL-A4 reviewAgents[].env 只回键名（值一律 ***）',
      /ANTHROPIC_AUTH_TOKEN=\*{3}/.test(String(sa.env)) && /ANTHROPIC_BASE_URL=\*{3}/.test(String(sa.env)),
      JSON.stringify(sa.env));
    R.check('TOOL-A4 主 agentEnv 也只回键名', /ANTHROPIC_AUTH_TOKEN=\*{3}/.test(String((raw.json || {}).agentEnv)),
      JSON.stringify((raw.json || {}).agentEnv));
    R.check('TOOL-A4 副模型 Key 已掩码（不是明文，也不是空）',
      ((raw.json || {}).reviewModels || []).every(m => /\*{3}/.test(String(m.apiKey))),
      JSON.stringify(((raw.json || {}).reviewModels || []).map(m => m.apiKey)));
    // 清理：把副 Agent 与 token/env 撤掉，避免影响后续勾选（勾选窗会多出 agent 行）
    await api('POST', '/api/settings', { agentToken: '', agentEnv: '', reviewAgents: [] });
    // 前面的重复用例把副模型清单换成了 dup-A/dup-B —— 恢复成基线三件套，并重新取 id
    // （id 由「provider/模型/baseUrl/密钥摘要」决定，所以恢复后 id 与最初一致，但它必须重新读一次）
    r = await api('POST', '/api/settings', { reviewModels: CANONICAL_MODELS() });
    cfg = await refreshIds();
    R.check('TOOL-A2 复原：基线三件套回填成功、id 仍形如 m_<8hex>',
      r.status === 200 && /^m_[0-9a-f]{8}$/.test(ID.alpha) && /^m_[0-9a-f]{8}$/.test(ID.beta) && /^m_[0-9a-f]{8}$/.test(ID.ghost),
      JSON.stringify(ID));

    // =====================================================================
    // B. 说明侧多选与择优（接口层）
    // =====================================================================
    // B6-a：上限只剩防呆 20（v2.19/T05：取消「说明 3 / 检查 6」的能力限制）。
    // 4 个现在必须**能过**；21 个才被拦（防呆，不是能力限制）。
    // 用 /api/estimate 验数量闸门：等价于 generate 的同一套校验，但**不入队**（不会干扰后面的用例）
    r = await api('POST', '/api/estimate', {
      repo: repoA.dir, base: 'main', target: 'feature', kind: 'explain',
      tools: { explain: [ID.main, ID.alpha, ID.beta, ID.ghost] }
    });
    R.check('TOOL-B5 4 个生成器不再被拦（说明侧不再限 3 个）',
      !/最多勾选/.test(String((r.json || {}).error)) && r.status !== 400,
      r.status + ' ' + JSON.stringify(r.json).slice(0, 160));
    const many = Array.from({ length: 21 }, (_, i) => 'm_' + String(i).padStart(8, '0'));
    r = await api('POST', '/api/estimate', {
      repo: repoA.dir, base: 'main', target: 'feature', kind: 'explain', tools: { explain: many }
    });
    R.check('TOOL-B5 超过防呆上限 21 个 → 400 + 文案说明上限 20',
      r.status === 400 && /最多.*20/.test(String((r.json || {}).error)), r.status + ' ' + JSON.stringify(r.json).slice(0, 160));
    // 不存在的 id → 400 工具不可用
    r = await api('POST', '/api/generate', {
      repo: repoA.dir, base: 'main', target: 'feature', key: keyA, tools: { explain: ['m_deadbeef'] }
    });
    R.check('TOOL-B5 勾了不存在的工具 id → 400「工具不可用：<id>」',
      r.status === 400 && /工具不可用/.test(String((r.json || {}).error)), r.status + ' ' + JSON.stringify(r.json).slice(0, 160));

    // B5-b：说明侧「生成器数」参与估价（勾 2 个 → totalIn 翻倍 + generatorCount=2）
    const estE1 = (await api('POST', '/api/estimate', {
      repo: repoA.dir, base: 'main', target: 'feature', kind: 'explain', paths: ['lib/a.js'], tools: { explain: [ID.alpha] }
    })).json || {};
    const estE2 = (await api('POST', '/api/estimate', {
      repo: repoA.dir, base: 'main', target: 'feature', kind: 'explain', paths: ['lib/a.js'], tools: { explain: [ID.alpha, ID.beta] }
    })).json || {};
    R.check('TOOL-B5 说明侧估价：勾 1 个 generatorCount=1、勾 2 个 generatorCount=2',
      Number(estE1.generatorCount) === 1 && Number(estE2.generatorCount) === 2,
      JSON.stringify({ g1: estE1.generatorCount, g2: estE2.generatorCount }));
    R.check('TOOL-B5 说明侧估价：勾 2 个生成器时 totalIn 翻倍，且多算了事实核查开销（estCost 比两倍还高）',
      Number(estE2.totalIn) === 2 * Number(estE1.totalIn) && Number(estE2.estCost) >= 2 * Number(estE1.estCost),
      JSON.stringify({ in1: estE1.totalIn, in2: estE2.totalIn, c1: estE1.estCost, c2: estE2.estCost }));

    // B7：两个生成器，其中一个指向断网端点 → 任务必须完成（不能整体失败），单侧失败要写进进度
    let gen = await api('POST', '/api/generate', {
      repo: repoA.dir, base: 'main', target: 'feature', key: keyA, force: true, confirmCost: true, intent: '演示单侧失败',
      paths: ['lib/a.js'], tools: { explain: [ID.main, ID.ghost] }
    });
    R.check('TOOL-B7 生成任务受理（tools.explain=[主模型, 断网副模型]）', gen.status === 200 && !!gen.json.jobId, JSON.stringify(gen.json).slice(0, 160));
    let job = await waitJob(api, keyA, gen.json && gen.json.jobId, 90000);
    const prog7 = (job && job.progress) || [];
    R.check('TOOL-B7 一个生成器断网时任务仍然完成（status=done，不是 failed）',
      !!job && job.status === 'done', 'job=' + JSON.stringify(job && { status: job.status, error: job.error }).slice(0, 200));
    R.check('TOOL-B7 进度里明确写出「哪个生成器失败 + 失败原因」',
      prog7.some(l => new RegExp('生成器 ' + ID.ghost + ' 失败').test(l)), JSON.stringify(prog7.filter(l => /⚠/.test(l))));
    R.check('TOOL-B7 进度里明确写出「单侧失败」的处数',
      prog7.some(l => /单侧失败/.test(l)), JSON.stringify(prog7.filter(l => /择优/.test(l))));
    let store = (await api('GET', '/api/store?key=' + keyA)).json || {};
    const meta7 = store.meta || {};
    const hunkIdA = Object.keys(store.hunks || {})[0] || '';
    R.check('TOOL-B7 产物里该 hunk 有 explainScores（不是只有正文）',
      !!(meta7.explainScores && meta7.explainScores[hunkIdA]), JSON.stringify(meta7.explainScores));
    R.check('TOOL-B7 chosen 属于勾选集合（main-model / ghost）',
      ['main-model', ID.ghost].includes(String((meta7.explainChosen || {})[hunkIdA])),
      String((meta7.explainChosen || {})[hunkIdA]));
    R.check('TOOL-B7 explainSingleSide 记录了单侧失败的处数（lib/a.js 共 3 处，三方都应记 3）',
      Number(meta7.explainSingleSide) === 3, String(meta7.explainSingleSide));

    // B7-b：两个都可达 → 择优按事实核查分数（不是按顺序取第一个）；chosen 必须是分数高的那个
    fake.reset();
    gen = await api('POST', '/api/generate', {
      repo: repoA.dir, base: 'main', target: 'feature', key: keyA, force: true, confirmCost: true, intent: '演示择优',
      paths: ['lib/a.js'], tools: { explain: [ID.alpha, ID.beta] }
    });
    job = await waitJob(api, keyA, gen.json && gen.json.jobId, 90000);
    store = (await api('GET', '/api/store?key=' + keyA)).json || {};
    const meta7b = store.meta || {};
    const h7 = Object.keys(meta7b.explainScores || {})[0] || '';
    const sc7 = (meta7b.explainScores || {})[h7] || [];
    R.check('TOOL-B7 两个可达生成器：explainScores 里两方各有一个分数',
      sc7.length === 2 && sc7.every(x => x && x.id && Number.isFinite(Number(x.score))), JSON.stringify(sc7));
    R.check('TOOL-B7 择优结果 = 分数更高的那一方（alpha 被反例打折，应选 beta）',
      String((meta7b.explainChosen || {})[h7]) === ID.beta,
      'chosen=' + String((meta7b.explainChosen || {})[h7]) + ' scores=' + JSON.stringify(sc7));
    R.check('TOOL-B7 chosen 属于本次勾选集合（alpha/beta）',
      [ID.alpha, ID.beta].includes(String((meta7b.explainChosen || {})[h7])), String((meta7b.explainChosen || {})[h7]));
    R.check('TOOL-B7 落盘正文来自被选中的生成器（GEN=gen-beta）',
      /GEN=gen-beta/.test(String(((store.hunks || {})[h7] || {}).body || '')),
      String((((store.hunks || {})[h7] || {}).body || '')).slice(0, 40));

    // B8：只勾一个副模型（主模型此时仍可达）→ 必须真的走副模型，不能偷偷回落到主模型
    fake.reset();
    gen = await api('POST', '/api/generate', {
      repo: repoA.dir, base: 'main', target: 'feature', key: keyA, force: true, confirmCost: true, intent: '只勾副模型',
      paths: ['lib/a.js'], tools: { explain: [ID.alpha] }
    });
    job = await waitJob(api, keyA, gen.json && gen.json.jobId, 90000);
    store = (await api('GET', '/api/store?key=' + keyA)).json || {};
    const body8 = String((Object.values(store.hunks || {})[0] || {}).body || '');
    R.check('TOOL-B8 只勾副模型：实际调用的是 gen-alpha（假端点收到 model=gen-alpha）',
      fake.models().includes('gen-alpha') && !fake.models().includes('glm-fake'), JSON.stringify(fake.models()));
    R.check('TOOL-B8 只勾副模型：产物正文来自 gen-alpha（没有回落主模型 glm-fake）',
      /GEN=gen-alpha/.test(body8) && !/GEN=glm-fake/.test(body8), body8.slice(0, 60));

    // =====================================================================
    // C. 检查侧数量一致性（接口层）
    // =====================================================================
    // 上限 6 / 不存在 id
    r = await api('POST', '/api/findings/generate', {
      repo: repoA.dir, base: 'main', target: 'feature', key: keyA, confirmCost: true,
      tools: { check: [ID.main, ID.alpha, ID.beta, ID.ghost, 'main-agent', 'a_deadbeef', 'm_deadbeef'] }
    });
    // v2.19（T05）：检查侧同样只剩防呆 20 —— 7 个不再被拦（上面这批里有失效 id，会走「工具不可用」）
    R.check('TOOL-C10 7 个评审器不再被「数量上限」拦（v2.19 起上限为 20）',
      !/最多勾选\s*6/.test(String((r.json || {}).error)), r.status + ' ' + JSON.stringify(r.json).slice(0, 160));

    const estOf = async (picks) => (await api('POST', '/api/estimate', {
      repo: repoA.dir, base: 'main', target: 'feature', kind: 'findings', tools: { check: picks }
    })).json || {};
    const est1 = await estOf([ID.alpha]);
    const est2 = await estOf([ID.alpha, ID.beta]);
    R.check('TOOL-C10 估算：勾 1 个时 modelCount=1', Number(est1.modelCount) === 1, JSON.stringify(est1.modelCount));
    R.check('TOOL-C10 估算：勾 2 个时 modelCount=2、totalIn 恰好翻倍',
      Number(est2.modelCount) === 2 && Number(est2.totalIn) === 2 * Number(est1.totalIn),
      JSON.stringify({ in1: est1.totalIn, in2: est2.totalIn, m1: est1.modelCount, m2: est2.modelCount }));
    R.check('TOOL-C10 估算：勾 2 个时 estCost 也翻倍（考虑 2 位小数四舍五入，容差 0.011）',
      Math.abs(Number(est2.estCost) - 2 * Number(est1.estCost)) <= 0.011,
      JSON.stringify({ c1: est1.estCost, c2: est2.estCost }));

    // 勾 1 个 → 实跑 detectedBy 集合大小应为 1
    fake.reset();
    let fd = await api('POST', '/api/findings/generate', {
      repo: repoA.dir, base: 'main', target: 'feature', key: keyA, confirmCost: true, paths: ['lib/a.js'],
      tools: { check: [ID.alpha] }
    });
    let fjob = await waitJob(api, keyA, fd.json && fd.json.jobId, 90000);
    let det1 = await detectedBySet(api, keyA);
    R.check('TOOL-C10 勾 1 个评审器：实跑 detectedBy 集合大小 = 1',
      det1.size === 1 && fjob && fjob.status === 'done', 'set=' + JSON.stringify([...det1]));
    const calls1 = fake.models();
    // 勾 2 个 → 估算按 2 算，实跑 detectedBy 集合大小 = 2（两个都真跑到了）
    fake.reset();
    fd = await api('POST', '/api/findings/generate', {
      repo: repoA.dir, base: 'main', target: 'feature', key: keyA, confirmCost: true, paths: ['lib/a.js'],
      tools: { check: [ID.alpha, ID.beta] }
    });
    fjob = await waitJob(api, keyA, fd.json && fd.json.jobId, 90000);
    const det2 = await detectedBySet(api, keyA);
    const calls2 = fake.models();
    const metaF = ((await api('GET', '/api/store?key=' + keyA)).json || {}).meta || {};
    R.check('TOOL-C10 勾 2 个评审器：两个模型都真被调到（假端点收到 gen-alpha 与 gen-beta）',
      calls2.includes('gen-alpha') && calls2.includes('gen-beta'), JSON.stringify(calls2));
    R.check('TOOL-C10 勾 2 个评审器：detectedBy 集合大小 = 2（估算的 2 与实跑的 2 对得上）',
      det2.size === 2, 'set=' + JSON.stringify([...det2]));
    R.check('TOOL-C10 产物 meta.findingsModels 也记了 2 个评审器',
      Array.isArray(metaF.findingsModels) && metaF.findingsModels.length === 2, JSON.stringify(metaF.findingsModels));
    R.check('TOOL-C10 「估算的 1 份」也真的只调了 1 个模型（勾 1 时模型调用 = 1，不是 2）',
      calls1.length === 1, JSON.stringify(calls1));

    // C11：只勾 agent（取消主模型）→ 模型调用 0 次
    await api('POST', '/api/settings', { agentEnabled: true, agentBridgeUrl: 'http://agent.invalid:8790', agentName: 'auto' });
    const estA = await estOf(['main-agent']);
    fake.reset();
    fd = await api('POST', '/api/findings/generate', {
      repo: repoA.dir, base: 'main', target: 'feature', key: keyA, confirmCost: true, paths: ['lib/a.js'],
      tools: { check: ['main-agent'] }
    });
    fjob = await waitJob(api, keyA, fd.json && fd.json.jobId, 120000);
    R.check('TOOL-C11 只勾 agent：估算 modelCount=0 且 estCost=0（模型费用为 0）',
      Number(estA.modelCount) === 0 && Number(estA.estCost) === 0 && Number(estA.agentCount) === 1,
      JSON.stringify({ m: estA.modelCount, c: estA.estCost, a: estA.agentCount }));
    R.check('TOOL-C11 只勾 agent：整轮模型调用次数 = 0（假端点一次都没被打到）',
      fake.count() === 0, '假端点收到 ' + fake.count() + ' 次');
    const progA1 = ((fjob || {}).progress || []);
    R.check('TOOL-C11 只勾 agent：失败原因要能定位到真正原因（agent 桥接不可用）',
      progA1.some(l => /桥接/.test(l)) && !!(fjob && fjob.status === 'done'),
      JSON.stringify(progA1.filter(l => /✗/.test(l))));
    // 结构化那一份，两条路都要验（tools-backend 更正过端点归属）：
    //   · 当场：GET /api/job?id=<jobId> 才下发 failedPaths / failureSummary（列表接口 /api/jobs 只回 progress）；
    //   · 刷新后：/api/store 的 meta.findingsFailures（前端失败面板刷新后靠它水合）。
    // 两处 reasons 是同一份数组（runHandler 结尾把 reasonsNow() 同时写进 job 与 meta），口径必然一致。
    // 判据只认 code（固定集合 net/auth/notfound/ratelimit/server/timeout/agent/contract/other），
    // **不认 text**：text 是归类后的固定文案（换 fixture 时同一失败会从「本地 agent 桥接不可用」
    // 变成「连不上端点」，按文案判就会误伤）。
    const jobOne = (await api('GET', '/api/job?id=' + encodeURIComponent(String(fd.json && fd.json.jobId)))).json || {};
    const fsum = jobOne.failureSummary || {};
    R.check('TOOL-C11 当场（/api/job）：failureSummary 记了 failed=1/total=1 且 failedPaths 指向该文件',
      Number(fsum.failed) === 1 && Number(fsum.total) === 1 &&
      (jobOne.failedPaths || []).includes('lib/a.js'),
      JSON.stringify({ failed: fsum.failed, total: fsum.total, failedPaths: jobOne.failedPaths }));
    const storeA1 = (await api('GET', '/api/store?key=' + keyA)).json || {};
    const ff = ((storeA1.meta || {}).findingsFailures) || {};
    const ffReasons = Array.isArray(ff.reasons) ? ff.reasons : [];
    R.check('TOOL-C11 结构化：meta.findingsFailures 记了 failed=1/total=1 与该文件',
      Number(ff.failed) === 1 && Number(ff.total) === 1 &&
      (Array.isArray(ff.files) ? ff.files : []).some(f => f && f.path === 'lib/a.js'),
      JSON.stringify({ failed: ff.failed, total: ff.total, files: (ff.files || []).map(f => f.path) }));
    R.check('TOOL-C11 结构化：reasons 里有 code=agent（按归类码判，不看 text）',
      ffReasons.some(r => r && r.code === 'agent'),
      JSON.stringify(ffReasons));
    R.check('TOOL-C11 结构化：该原因归因到了具体评审器（runners 里有 agent，不是泛称「评审器」）',
      ffReasons.some(r => r && r.code === 'agent' && (r.runners || []).some(x => /agent/i.test(String(x)))),
      JSON.stringify(ffReasons.map(r => ({ code: r.code, runners: r.runners }))));
    // 两个端点必须是同一份口径（job 当场面板 vs 刷新后水合），否则用户「刷新一下就换了个原因」
    const fsumReasons = Array.isArray(fsum.reasons) ? fsum.reasons : [];
    R.check('TOOL-C11 口径一致：/api/job 的 failureSummary.reasons 与 meta.findingsFailures.reasons 的 code/count 完全相同',
      fsumReasons.length > 0 &&
      JSON.stringify(fsumReasons.map(x => [x.code, x.count])) === JSON.stringify(ffReasons.map(x => [x.code, x.count])),
      JSON.stringify({
        job: fsumReasons.map(x => [x.code, x.count]),
        meta: ffReasons.map(x => [x.code, x.count])
      }));
    // C11-b 对照：同一个失败，在「单批文件」（只有 1 处改动）上原因是否还在？
    // 用来定位上一条到底是「消息没做」还是「只在该文件多批（>2 处改动）时丢」
    fake.reset();
    fd = await api('POST', '/api/findings/generate', {
      repo: repoB.dir, base: 'main', target: 'feature', key: keyB, confirmCost: true, paths: ['src/only.js'],
      tools: { check: ['main-agent'] }
    });
    const fjobB = await waitJob(api, keyB, fd.json && fd.json.jobId, 120000);
    const progAB = ((fjobB || {}).progress || []);
    R.check('TOOL-C11 只勾 agent（单批文件对照）：失败原因同样要写明桥接不可用',
      progAB.some(l => /桥接/.test(l)), JSON.stringify(progAB.filter(l => /✗/.test(l))));
    await api('POST', '/api/settings', { agentEnabled: false });

    // =====================================================================
    // D. 按项目默认（接口层）
    // =====================================================================
    r = await api('POST', '/api/project-defaults', { repo: repoA.dir, tools: { explain: [ID.alpha, ID.beta], check: [ID.alpha] } });
    R.check('TOOL-D13 POST /api/project-defaults 保存成功（回完整对象）',
      r.status === 200 && r.json && r.json.tools && r.json.repoHash, r.status + ' ' + JSON.stringify(r.json).slice(0, 200));
    r = await api('GET', '/api/project-defaults?repo=' + encodeURIComponent(repoA.dir));
    R.check('TOOL-D13 GET 能读回同一组 id（explain 两个、check 一个）',
      r.status === 200 && JSON.stringify((r.json || {}).tools) === JSON.stringify({ explain: [ID.alpha, ID.beta], check: [ID.alpha] }),
      JSON.stringify((r.json || {}).tools));
    r = await api('GET', '/api/project-defaults?repo=' + encodeURIComponent(repoB.dir));
    R.check('TOOL-D15 另一个仓库没有默认 → tools 为 null（不串项目）',
      r.status === 200 && (r.json || {}).tools === null, JSON.stringify(r.json).slice(0, 160));
    // 保存时 id 必须真实存在
    r = await api('POST', '/api/project-defaults', { repo: repoA.dir, tools: { explain: ['m_deadbeef'], check: [] } });
    R.check('TOOL-D13 POST 传不存在的工具 id → 400（不写脏默认值）',
      r.status === 400 && /工具不可用/.test(String((r.json || {}).error)), r.status + ' ' + JSON.stringify(r.json).slice(0, 160));
    // 非仓库路径 / 伪造路径：不 500、不泄漏
    let fakeResp = null;
    try { fakeResp = await api('GET', '/api/project-defaults?repo=' + encodeURIComponent('/etc/passwd')); } catch (e) { fakeResp = { status: -1, text: String(e.message) }; }
    R.check('TOOL-D16 GET 传非仓库路径 → 400（不 500、不回文件内容）',
      fakeResp.status === 400, fakeResp.status + ' ' + String(fakeResp.text || '').slice(0, 120));
    const traversal = await api('GET', '/api/project-defaults?repo=' + encodeURIComponent(repoA.dir + '/../../../../etc'));
    R.check('TOOL-D16 GET 传「仓库路径 + ../..」→ 400（路径归一后不是仓库）',
      traversal.status === 400 && !/root:/.test(String(traversal.text || '')), traversal.status + ' ' + String(traversal.text || '').slice(0, 120));

    // =====================================================================
    // E17. 老客户端回归：不带 tools 仍按老路径跑通
    // =====================================================================
    fake.reset();
    gen = await api('POST', '/api/generate', {
      repo: repoB.dir, base: 'main', target: 'feature', key: keyB, force: true, confirmCost: true, intent: '老客户端'
    });
    if (gen.status === 200 && gen.json && gen.json.needConfirm) {
      gen = await api('POST', '/api/generate', {
        repo: repoB.dir, base: 'main', target: 'feature', key: keyB, force: true, confirmCost: true, intent: '老客户端'
      });
    }
    job = await waitJob(api, keyB, gen.json && gen.json.jobId, 90000);
    const storeB0 = (await api('GET', '/api/store?key=' + keyB)).json || {};
    R.check('TOOL-E17 不带 tools 的 /api/generate 仍能跑通（老客户端不坏）',
      gen.status === 200 && !!job && job.status === 'done' && Object.keys(storeB0.hunks || {}).length === 1,
      'job=' + JSON.stringify(job && job.status) + ' hunks=' + Object.keys(storeB0.hunks || {}).length);
    R.check('TOOL-E17 老路径不写 explainGenerators（沿用旧默认，不伪造勾选信息）',
      !('explainGenerators' in (storeB0.meta || {})), JSON.stringify(Object.keys(storeB0.meta || {})));

    // =====================================================================
    // 浏览器段（A1 前端标红 / B5 上限 / B6 请求体 / C9 C10 C12 / D14 / E18 E19）
    // =====================================================================
    const browser = await chromium.launch({ headless: true, executablePath: EXE });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
      page.on('pageerror', e => errs.push(String((e && e.message) || e)));
      page.on('console', m => { if (m.type() === 'error') consoleErrs.push(m.text()); });
      const genReqs = [];
      page.on('request', req => {
        if (/\/api\/generate$/.test(new URL(req.url()).pathname)) {
          try { genReqs.push(req.postDataJSON()); } catch (e) { genReqs.push(null); }
        }
      });
      await page.goto(inst.url, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(1200);
      // 配置区默认可能是折叠的
      await page.evaluate(() => {
        const c = document.getElementById('cfgSection');
        if (c && c.classList.contains('folded') && document.getElementById('btnCfgFold')) document.getElementById('btnCfgFold').click();
      });
      // 评审工具条在「这份评审已有 AI 产物」时会被自动收起（app.js autoFoldConfig，属既有设计），
      // 收起后 .rb-actions display:none —— 主按钮不可点。这里按用户会做的动作手动展开，
      // 并让「手动」标记生效（之后换仓库也不会再被自动收起）。
      const expandBar = async () => {
        const folded = await page.evaluate(() => document.getElementById('reviewBar').classList.contains('folded'));
        if (folded) { await page.click('#btnBarFold'); await page.waitForTimeout(250); }
        return !(await page.evaluate(() => document.getElementById('reviewBar').classList.contains('folded')));
      };
      // 配置区在「差异加载成功后」会被自动收起（app.js autoFoldConfig：选完仓库分支就没用了），
      // 收起后 #cfgBody display:none → 仓库路径输入框不可填。换仓库前先像用户那样点「展开」。
      const expandCfg = async () => {
        const folded = await page.evaluate(() => document.getElementById('cfgSection').classList.contains('folded'));
        if (folded) { await page.click('#btnCfgFold'); await page.waitForTimeout(250); }
      };
      const loadRepo = async (dir) => {
        await expandCfg();
        await page.fill('#repoPath', dir);
        await page.click('#btnLoadRepo');
        await page.waitForFunction(() => !document.getElementById('baseBranch').disabled, null, { timeout: 25000 });
        await page.waitForTimeout(300);
        await page.fill('#baseBranch', 'main');
        await page.fill('#targetBranch', 'feature');
        await page.click('#btnDiff');
        // v2.22.4（排障）：等不到差异行时把页面当时的状态打出来，否则只有一句 Timeout 无从判断
        try {
          await page.waitForSelector('#diffView tr[data-hunk-id]', { timeout: 30000 });
        } catch (e) {
          const diag = await page.evaluate(() => ({
            cfgMsg: (document.getElementById('cfgMsg') || {}).textContent || '',
            repo: (document.getElementById('repoPath') || {}).value || '',
            base: (document.getElementById('baseBranch') || {}).value || '',
            target: (document.getElementById('targetBranch') || {}).value || '',
            btnDiff: (document.getElementById('btnDiff') || {}).textContent || '',
            btnDiffDisabled: !!(document.getElementById('btnDiff') || {}).disabled,
            files: document.querySelectorAll('#fileTree .titem').length,
            rows: document.querySelectorAll('#diffView tr').length,
            hudRows: document.querySelectorAll('#diffView tr[data-hunk-id]').length,
            emptyText: ((document.querySelector('#diffView') || {}).innerText || '').slice(0, 160),
            jobBoxes: document.querySelectorAll('#jobBar .progress').length
          }));
          throw new Error('切到仓库 ' + dir + ' 后等不到差异行：' + JSON.stringify(diag));
        }
        await page.waitForTimeout(600);
        await expandBar();
      };
      await loadRepo(repoA.dir);

      // ---------- A1（前端）：主模型/主 Agent 不可删除 + 添加两条相同副模型保存被拦、弹窗不关 ----------
      await page.click('#btnSettings');
      await page.waitForSelector('#settingsMask:not(.hidden) #toolsList .tool-row', { timeout: 15000 });
      await page.waitForTimeout(400);
      // v2.19（T03b）契约变更：设置里不再有「主 / 副」——池里每一项都是完整独立配置，
      // 默认那条只是带一个「默认」小标：**能编辑、能停用，但不能删除**（老组合按 id 引用它）。
      const rows = await page.$$eval('#toolsList .tool-row', els => els.map(e => ({
        key: e.dataset.toolKey,
        main: !!e.querySelector('.tool-main'),
        mainTxt: (e.querySelector('.tool-main') || {}).textContent || '',
        del: !!e.querySelector('[data-tool-del]'),
        edit: !!e.querySelector('[data-tool-edit]'),
        en: !!e.querySelector('input[data-tool-en]'),
        text: e.textContent.replace(/\s+/g, ' ').slice(0, 60)
      })));
      // 行 key 用「类型:草稿下标」（查重标红按它对齐），主/默认语义看 .tool-main 与小标文案
      R.check('TOOL-A1 工具池第一行是默认模型（.tool-main 标「默认」，无删除按钮）',
        rows.length >= 1 && /^model:\d+$/.test(rows[0].key) && rows[0].main && !rows[0].del,
        JSON.stringify(rows.slice(0, 2)));
      R.check('TOOL-A1 默认项也能编辑、也有启用开关（不再有「始终参与」只读态）',
        rows[0].edit === true && rows[0].en === true && /默认/.test(rows[0].mainTxt),
        JSON.stringify({ edit: rows[0].edit, en: rows[0].en, mainTxt: rows[0].mainTxt }));

      const addSubModel = async (name, model, base, key) => {
        // v2.19（T03b）：添加表单改成「就地编辑卡」，默认收起 —— 先点「+ 添加模型」再填
        await page.click('#btnAddModel');
        await page.waitForSelector('#toolEditCard:not(.hidden) #toolFormModel:not(.hidden)', { timeout: 5000 });
        await page.selectOption('#toolProvider', 'custom');
        await page.fill('#toolName', name);
        await page.fill('#toolModel', model);
        await page.fill('#toolBaseUrl', base);
        await page.fill('#toolApiKey', key);
        await page.click('#btnToolAdd');
        await page.waitForTimeout(200);
      };
      await addSubModel('dupUI-A', 'dup-ui-model', FAKE, 'sk-dupui-same');
      await addSubModel('dupUI-B', 'dup-ui-model', FAKE, 'sk-dupui-same');
      const dupRows = await page.$$eval('#toolsList .tool-row.dup', els => els.map(e => e.dataset.toolKey));
      R.check('TOOL-A1 前端当场标红两条重复项（.tool-row.dup 出现 2 行）',
        dupRows.length === 2, JSON.stringify(dupRows));
      await page.click('#btnSettingsSave');
      await page.waitForTimeout(500);
      const savedOpen = await page.isVisible('#settingsMask');
      const dupMsg = await page.$eval('#toolsDupMsg', el => el.textContent.trim());
      R.check('TOOL-A1 重复时点保存：弹窗不关闭 + 出现「工具重复」提示',
        savedOpen && /工具重复/.test(dupMsg), JSON.stringify({ open: savedOpen, msg: dupMsg }));
      // 后端也用同一份数据兜底：直接 POST 应 400（前端是在拦「还没发出去的」）
      const dupApi = await api('POST', '/api/settings', {
        reviewModels: [{ name: 'dupUI-A', provider: 'custom', model: 'dup-ui-model', baseUrl: FAKE, apiKey: 'sk-dupui-same' },
          { name: 'dupUI-B', provider: 'custom', model: 'dup-ui-model', baseUrl: FAKE, apiKey: 'sk-dupui-same' }]
      });
      R.check('TOOL-A1 同一份数据直接打后端 → 400（不靠前端自觉）',
        dupApi.status === 400 && /工具重复/.test(String((dupApi.json || {}).error)), dupApi.status);
      // 把两条「重复的」草稿删掉（只删这两条：按行文字定位，别删到 alpha/beta/ghost），再保存一次让它正常关闭
      for (const nameOfDup of ['dupUI-A', 'dupUI-B']) {
        const okDel = await page.evaluate((name) => {
          const row = [...document.querySelectorAll('#toolsList .tool-row')]
            .find(r => (r.querySelector('b') || {}).textContent === name);
          const btn = row && row.querySelector('[data-tool-del]');
          if (!btn) return false;
          btn.click();
          return true;
        }, nameOfDup);
        if (!okDel) R.check('TOOL-A1 能删掉重复草稿行 ' + nameOfDup, false, '没找到删除按钮');
        await page.waitForTimeout(200);
      }
      await page.click('#btnSettingsSave');
      await page.waitForTimeout(900);
      R.check('TOOL-A1 删掉重复行后保存成功（弹窗关闭）', !(await page.isVisible('#settingsMask')));

      // ---------- A1-c：与「主模型」完全同配置的副模型 ----------
      // 主模型的 Key 在界面上是打码的（sk-mai***），前端因此比不出重复 —— 必须由服务端拦下，
      // 并且要像前端拦下时那样把行标红 + 弹窗保持打开（否则用户只看到一句报错，找不到是哪行）。
      await page.click('#btnSettings');
      await page.waitForSelector('#settingsMask:not(.hidden) #toolsList .tool-row', { timeout: 15000 });
      await page.waitForTimeout(400);
      await addSubModel('same-as-main', 'glm-fake', FAKE, 'sk-main-SECRET-000');
      await page.click('#btnSettingsSave');
      await page.waitForTimeout(1200);
      const stillOpen = await page.isVisible('#settingsMask');
      const setMsgTxt = await page.$eval('#setMsg', el => el.textContent.trim());
      const dupRowCount = await page.$$eval('#toolsList .tool-row.dup', els => els.length);
      R.check('TOOL-A1 与主模型同配置的副模型：保存被拦、弹窗不关、提示含「工具重复」',
        stillOpen && /工具重复/.test(setMsgTxt), JSON.stringify({ open: stillOpen, msg: setMsgTxt, dupRows: dupRowCount }));
      R.check('TOOL-A1 与主模型同配置的副模型：冲突行被标红（用户能一眼找到）', dupRowCount >= 1,
        'dup rows=' + dupRowCount);
      // 收尾：删掉这一行并保存，保持设置干净
      await page.evaluate(() => {
        const row = [...document.querySelectorAll('#toolsList .tool-row')]
          .find(r => (r.querySelector('b') || {}).textContent === 'same-as-main');
        const btn = row && row.querySelector('[data-tool-del]');
        if (btn) btn.click();
      });
      await page.waitForTimeout(250);
      await page.click('#btnSettingsSave');
      await page.waitForTimeout(900);
      R.check('TOOL-A1 收尾：删掉冲突行后可以正常保存（弹窗关闭）', !(await page.isVisible('#settingsMask')));

      // =====================================================================
      // v2.18 契约变更：生成 / 检查入口**只选组合**，不再逐个勾模型 / agent。
      // 原 E19 / B5 / B6 / D13 / D14 / D15 / C9 / C10 / C12 这批「勾选胶囊」用例随控件一起重写：
      // 内部用 /api/presets/save 造组合（服务端仍接受 tools，上面那批 API 级用例继续覆盖老契约），
      // 界面侧验证「选组合 → 只读摘要 → 请求体带 preset → 失效时按钮置灰且原因可见」。
      // =====================================================================
      // 先把主 Agent 打开（远端桥接：不会真的拉起本机桥接进程），否则造不出「4 个工具」的组合
      const agentOn0 = await api('POST', '/api/settings', {
        agentEnabled: true, agentBridgeUrl: 'http://agent.invalid:8790', agentName: 'auto'
      });
      R.check('TOOL-E19 前置：主 Agent 可开启（远端桥接，避免用例把桥接进程拉起来）', agentOn0.status === 200, agentOn0.status + '');

      const presetApi = async (name, models, agents) => {
        const r = await api('POST', '/api/presets/save', {
          name, scope: 'personal', models, agents,
          viaAgent: !!(agents && agents.length), arbitrator: models.length >= 2
        });
        return (r.json || {}).preset || null;
      };
      const pOne = await presetApi('UI-单模型组', [ID.main], []);
      const pTwo = await presetApi('UI-双模型组', [ID.main, ID.alpha], []);
      const pFour = await presetApi('UI-四工具组', [ID.main, ID.alpha, ID.beta], [ID.agent]);
      // v2.19（T05）：再建一个 **5 工具** 组合（ghost 指向断网端点，但它是池里的可用项）
      const pFive = await presetApi('UI-五工具组', [ID.main, ID.alpha, ID.beta, ID.ghost], [ID.agent]);
      R.check('TOOL-E19 前置：能通过 API 建出四个组合（1 / 2 / 4 / 5 个工具）',
        !!pOne && !!pTwo && !!pFour && !!pFive,
        JSON.stringify([pOne && pOne.id, pTwo && pTwo.id, pFour && pFour.id, pFive && pFive.id]));
      // 组合列表是页面 bootstrap 时拉一次的（和设置一样）：由外部 API 新建的组合，刷新一次页面才可见
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(1400);
      await loadRepo(repoA.dir);

      // ---------- 生成确认窗：原生下拉 + 只读摘要 + 超限警示 ----------
      await page.click('#btnGenerate');
      await page.waitForSelector('#costMask:not(.hidden)', { timeout: 15000 });
      await page.waitForTimeout(1200);
      const genUi = await page.evaluate(() => {
        const sel = document.getElementById('genPresetSelect');
        return {
          tag: sel ? sel.tagName : '',
          groups: sel ? [...sel.querySelectorAll('optgroup')].map(g => g.label) : [],
          options: sel ? [...sel.querySelectorAll('option')].map(o => o.textContent) : [],
          legacy: ['genToolPicks', 'btnGenToolEdit', 'genToolSumText', 'findingsModeSeg', 'fmParallel', 'fndToolPicks', 'btnFndPickAll']
            .filter(id => document.getElementById(id))
        };
      });
      R.check('TOOL-B5 下拉是原生 <select> + <optgroup>，option 文案 `[个人] 名称 · 形态`',
        genUi.tag === 'SELECT' && genUi.groups.length >= 1 && genUi.options.some(t => /^\[(个人|团队)\] .+ · /.test(t)),
        JSON.stringify(genUi));
      R.check('TOOL-B5 旧的生成器勾选胶囊 / 策略段控 / 评审器快捷按钮已全部移除',
        genUi.legacy.length === 0, JSON.stringify(genUi.legacy));

      const pickGen = async (id) => {
        await page.selectOption('#genPresetSelect', id);
        await page.waitForTimeout(800);
        return page.evaluate(() => ({
          sum: (document.getElementById('genPresetSummary') || {}).textContent || '',
          warn: !document.getElementById('genPresetWarn').classList.contains('hidden'),
          warnTxt: (document.getElementById('genPresetWarn') || {}).textContent || '',
          fcDisabled: document.getElementById('chkFlowchart').disabled,
          fcTitle: document.getElementById('lblGenFc').title,
          goDisabled: document.getElementById('btnCostGo').disabled,
          chipWarn: !!document.querySelector('#genPresetWarn details')
        }));
      };
      const one = await pickGen(pOne.id);
      R.check('TOOL-E19 单模型组合：「同时生成流程图」置灰且给原因（组合不含 agent 深读）',
        one.fcDisabled && /本地 Agent/.test(one.fcTitle), JSON.stringify(one));
      R.check('TOOL-B5 只读摘要显示「本次使用：」（替代原来的勾选摘要）', /本次使用：/.test(one.sum), one.sum);
      const four = await pickGen(pFour.id);
      // v2.19（T05）：「说明只用前 3 个」的警示**整条删除**（不再截断，没话要说）。
      // 4 个工具时不该出现任何超限警示；>4 才出「成本提醒」（下面用 5 工具组验证）。
      R.check('TOOL-E19 4 个工具不再出现「只用前 3 个」警示（该口径已废）',
        four.warn === false && !/说明只用前 3 个/.test(four.warnTxt) && four.goDisabled === false,
        JSON.stringify(four));
      const five = await pickGen(pFive.id);
      R.check('TOOL-E19 5 个工具 → 琥珀色成本提醒（给调用量与时长），且**不阻断**确认生成',
        five.warn && /个工具参与本次生成/.test(five.warnTxt) && /次调用/.test(five.warnTxt) &&
        five.chipWarn && five.goDisabled === false,
        JSON.stringify(five));
      const two = await pickGen(pTwo.id);
      R.check('TOOL-B5 只有 2 个工具 → 不出现超限警示（也不禁用按钮）', two.warn === false, JSON.stringify(two));

      // ---------- B6：请求体带 preset，不再出现 tools / viaAgent ----------
      await page.fill('#genIntent', '浏览器用例：验证 preset 请求体');
      genReqs.length = 0;
      const [genResp] = await Promise.all([
        page.waitForResponse(r => /\/api\/generate$/.test(new URL(r.url()).pathname), { timeout: 30000 }),
        page.click('#btnCostGo')
      ]);
      const genRespJson = await genResp.json().catch(() => null);
      await page.waitForTimeout(400);
      const body6 = genReqs[0] || null;
      R.check('TOOL-B6 点「确认生成」后请求体带 preset（= 选中的那个组合）',
        !!body6 && body6.preset === pTwo.id, JSON.stringify(body6 && body6.preset));
      R.check('TOOL-B6 请求体里不再出现 tools / viaAgent / mode / arbitrator（组合接管；冲突会被 400 拒）',
        !!body6 && body6.tools === undefined && body6.viaAgent === undefined &&
        body6.mode === undefined && body6.arbitrator === undefined,
        JSON.stringify({ tools: body6 && body6.tools, viaAgent: body6 && body6.viaAgent }));
      const job6 = await waitJob(api, keyA, genRespJson && genRespJson.jobId, 120000);
      R.check('TOOL-B6 浏览器发起的那次生成跑完了（jobId 来自响应，不是猜的）',
        !!job6 && job6.status === 'done', 'job=' + JSON.stringify(job6 && job6.status));

      // ---------- D13/D14：记住这次选的组合 → 重开确认窗预填它 ----------
      await page.waitForTimeout(600);
      await page.click('#btnGenerate');
      await page.waitForSelector('#costMask:not(.hidden)', { timeout: 15000 });
      await page.waitForTimeout(1200);
      const reopen = await page.evaluate(() => ({
        val: (document.getElementById('genPresetSelect') || {}).value || '',
        chip: !document.getElementById('genDefaultChip').classList.contains('hidden'),
        chipTxt: (document.getElementById('genDefaultChip') || {}).textContent || ''
      }));
      R.check('TOOL-D13 记住这次选的组合：重开生成窗仍选中上次那个',
        reopen.val === pTwo.id, JSON.stringify({ val: reopen.val, want: pTwo.id }));
      R.check('TOOL-D14 重开生成窗：出现「上次用的组合」标记',
        reopen.chip && /上次用的组合/.test(reopen.chipTxt), JSON.stringify(reopen));
      await page.click('#btnCostCancel');
      await page.waitForTimeout(300);

      // ---------- D15：换仓库不串（组合是账号级资产，不按项目存） ----------
      await loadRepo(repoB.dir);
      await page.click('#btnGenerate');
      await page.waitForSelector('#costMask:not(.hidden)', { timeout: 15000 });
      await page.waitForTimeout(1200);
      const repoBsel = await page.evaluate(() => (document.getElementById('genPresetSelect') || {}).value || '');
      R.check('TOOL-D15 换仓库后仍用同一个组合（组合是账号级，不按项目存）',
        repoBsel === pTwo.id, JSON.stringify({ repoBsel, want: pTwo.id }));
      await page.click('#btnCostCancel');
      await page.waitForTimeout(300);
      await loadRepo(repoA.dir);

      // ---------- C10：检查侧选组合 → 摘要 + 可提交 ----------
      await page.click('#btnFindings');
      await page.waitForSelector('#fndGoMask:not(.hidden)', { timeout: 15000 });
      await page.waitForTimeout(1200);
      await page.selectOption('#fndPresetSelect', pTwo.id);
      await page.waitForTimeout(1100);
      const fndUi = await page.evaluate(() => ({
        sum: (document.getElementById('fndPresetSummary') || {}).textContent || '',
        goDisabled: document.getElementById('btnFndGo').disabled,
        legacy: ['fndToolPicks', 'fndToolHint', 'btnFndPickModels', 'btnFndPickDefault', 'btnFndPickAll'].filter(id => document.getElementById(id))
      }));
      R.check('TOOL-C10 检查侧选组合：摘要显示「本次使用：」+ 旧勾选控件已移除',
        /本次使用：/.test(fndUi.sum) && fndUi.legacy.length === 0, JSON.stringify(fndUi));
      R.check('TOOL-C10 检查侧选组合后「开始检查」可用（估算已出、不是空白）',
        fndUi.goDisabled === false, JSON.stringify(fndUi));
      await page.click('#btnFndCancel');
      await page.waitForTimeout(300);

      // ---------- C9：组合引用失效 → 按钮置灰 + 原因可见（按钮旁边 + 弹窗内） ----------
      const dis = await api('POST', '/api/settings', {
        reviewModels: CANONICAL_MODELS().map(m => Object.assign({}, m, { enabled: String(m.name) === 'gen-alpha' ? false : m.enabled }))
      });
      R.check('TOOL-C9 前置：可以停用一个副模型（制造组合引用失效）', dis.status === 200, dis.status + '');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(1500);
      await loadRepo(repoA.dir);
      // 选中的组合失效 → 两个主按钮都要置灰（原因就在旁边的徽章上）
      const staleBtns = await page.evaluate(() => {
        const b = document.getElementById('presetBadge');
        const g = document.getElementById('btnGenerate');
        const f = document.getElementById('btnFindings');
        return {
          badgeTxt: b ? b.textContent : '',
          badgeBad: b ? /(^|\s)bad(\s|$)/.test(b.className) : false,
          gen: !!g && g.disabled, genTitle: g ? g.title : '',
          fnd: !!f && f.disabled, fndTitle: f ? f.title : ''
        };
      });
      R.check('TOOL-C9 组合引用失效 → 生成/检查两个主按钮都置灰', staleBtns.gen && staleBtns.fnd, JSON.stringify(staleBtns));
      R.check('TOOL-C9 置灰原因写在按钮旁边的徽章上（组合失效 · 点此修复）',
        /组合失效/.test(staleBtns.badgeTxt) && staleBtns.badgeBad === true, JSON.stringify(staleBtns));
      R.check('TOOL-C9 按钮 title 也指得出「组合失效」（双保险，仍以徽章为主出口）',
        /组合失效|失效/.test(staleBtns.genTitle) && /组合失效|失效/.test(staleBtns.fndTitle),
        JSON.stringify({ g: staleBtns.genTitle, f: staleBtns.fndTitle }));
      // 点徽章 → 直达该组合的**编辑视图**（少一次点击），并指出缺了哪个工具
      await page.click('#presetBadge');
      await page.waitForTimeout(700);
      const staleEditor = await page.evaluate(() => {
        const box = document.getElementById('presetEditView');
        const list = document.getElementById('presetListView');
        return {
          editVisible: !!box && !box.classList.contains('hidden'),
          listHidden: !!list && list.classList.contains('hidden'),
          name: (document.getElementById('presetName') || {}).value || '',
          toolsMsg: (document.getElementById('presetToolsMsg') || {}).textContent || ''
        };
      });
      R.check('TOOL-C9 点徽章直达**编辑视图**（不是列表），并打开那个失效的组合',
        staleEditor.editVisible && staleEditor.listHidden && /UI-/.test(staleEditor.name), JSON.stringify(staleEditor));
      // 返回列表看「引用失效 N」徽章与「缺失：」明细（这才是用户能一眼认出来的地方）
      await page.click('#btnPresetBack');
      await page.waitForTimeout(400);
      const staleList = await page.evaluate(() => {
        const rows = [...document.querySelectorAll('#presetList [data-preset-row]')];
        const bad = rows.filter(r => /(^|\s)bad(\s|$)/.test(r.className));
        return {
          badCount: bad.length,
          text: bad.map(r => (r.textContent || '').replace(/\s+/g, ' ').trim()).join(' || ')
        };
      });
      R.check('TOOL-C9 列表里失效组合整行标红 + 「引用失效 N」+「缺失：…」明细（不靠颜色也能认）',
        staleList.badCount >= 1 && /引用失效\s*\d/.test(staleList.text) && /缺失：/.test(staleList.text),
        JSON.stringify(staleList));
      await page.click('#btnPresetClose');
      await page.waitForTimeout(300);
      // 收尾：恢复副模型启用，别影响后面（D16 另起实例，不受影响，但保持设置干净）
      const ren = await api('POST', '/api/settings', {
        reviewModels: CANONICAL_MODELS().map(m => Object.assign({}, m, { enabled: true }))
      });
      R.check('TOOL-C9 收尾：把副模型恢复启用', ren.status === 200, ren.status + '');

      // =====================================================================
      // v2.19（T05）：>4 个工具的「就地确认条」——第一次点保存只出确认，再点才真存
      // =====================================================================
      // 先刷新页面：C9 收尾是通过 API 恢复的，页面手里的 presets 仍是「失效」快照（按钮会置灰）
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(1400);
      await loadRepo(repoA.dir);
      // 走「生成确认窗 → 管理」(这条入口在本用例里已经验证过可达)
      await page.click('#btnGenerate');
      await page.waitForSelector('#costMask:not(.hidden)', { timeout: 15000 });
      await page.waitForTimeout(400);
      await page.click('#btnGenPresetManage');
      await page.waitForSelector('#presetMask:not(.hidden)', { timeout: 15000 });
      await page.waitForTimeout(400);
      await page.click('#btnPresetNew');
      await page.waitForSelector('#presetEditView:not(.hidden)', { timeout: 10000 });
      await page.waitForTimeout(300);
      await page.fill('#presetName', 'UI-五工具确认');
      // 勾满 5 个（池里就这 5 个：4 模型 + 1 agent）。
      // 注意：每勾一个都会整段重渲染，所以必须**每次重新查 DOM**（静态 NodeList 会失效）
      for (let i = 0; i < 5; i++) {
        const boxes = await page.$$('#presetEditView input[data-preset-pick]');
        let clicked = false;
        for (const b of boxes) {
          if (!(await b.isChecked()) && (await b.isEnabled())) { await b.click(); clicked = true; break; }
        }
        if (!clicked) break;
        await page.waitForTimeout(120);
      }
      await page.waitForTimeout(200);
      const picked5 = await page.evaluate(() => document.querySelectorAll('#presetEditView input[data-preset-pick]:checked').length);
      await page.click('#btnPresetSave');
      await page.waitForTimeout(400);
      const bulkBar = await page.evaluate(() => ({
        visible: !document.getElementById('presetBulkConfirm').classList.contains('hidden'),
        text: (document.getElementById('presetBulkConfirm') || {}).textContent || '',
        btn: (document.getElementById('btnPresetSave') || {}).textContent || '',
        stillEdit: !document.getElementById('presetEditView').classList.contains('hidden')
      }));
      R.check('TOOL-E20 5 个工具点保存：**就地**出确认条（不弹新窗、不离开编辑页）',
        picked5 === 5 && bulkBar.visible && bulkBar.stillEdit && /再点一次/.test(bulkBar.text),
        JSON.stringify({ picked5, ...bulkBar }));
      R.check('TOOL-E20 主按钮变「确认保存（5 个）」，且确认条给出调用量',
        /确认保存（5 个）/.test(bulkBar.btn) && /次调用/.test(bulkBar.text), JSON.stringify(bulkBar));
      await page.click('#btnPresetSave');
      await page.waitForTimeout(900);
      const bulkSaved = await page.evaluate(() => ({
        listVisible: !document.getElementById('presetListView').classList.contains('hidden'),
        names: [...document.querySelectorAll('#presetList [data-preset-row] .nm')].map(e => e.textContent)
      }));
      R.check('TOOL-E20 再点一次（确认）→ 真的保存成功并回到列表',
        bulkSaved.listVisible && bulkSaved.names.includes('UI-五工具确认'), JSON.stringify(bulkSaved));
      await page.click('#btnPresetClose');
      await page.waitForTimeout(300);

      R.check('TOOL-E18 全程无未捕获的前端异常（pageerror）', errs.length === 0, errs.slice(0, 3).join(' | '));
      // console.error 里排除网络层的失败请求（那是用例故意打的断网端点）
      const realConsoleErrs = consoleErrs.filter(t => !/Failed to load resource|net::ERR|the server responded with a status of (400|401|403)/i.test(t));
      R.check('TOOL-E18 全程无 JS 控制台错误（排除预期的 4xx 请求日志）',
        realConsoleErrs.length === 0, realConsoleErrs.slice(0, 3).join(' | '));
    } finally {
      try { await browser.close(); } catch (e) { /* 忽略 */ }
    }

    // =====================================================================
    // D16：未登录 / 越权（另起一个「开了登录」的实例，避免污染主实例的免登录形态）
    // =====================================================================
    authInst = await startInstance({ port: AUTH_PORT });
    const anon = await httpJsonAs(AUTH_PORT, 'POST', '/api/project-defaults', { repo: '/tmp', tools: { explain: [], check: [] } }, '');
    R.check('TOOL-D16 未登录 POST /api/project-defaults → 401（needLogin）',
      anon.status === 401 && !!(anon.json || {}).needLogin, anon.status + ' ' + String(anon.text).slice(0, 120));
    const anonGet = await httpJsonAs(AUTH_PORT, 'GET', '/api/project-defaults?repo=' + encodeURIComponent('/tmp'), null, '');
    R.check('TOOL-D16 未登录 GET /api/project-defaults → 401', anonGet.status === 401, anonGet.status);
    // 令牌型注入：伪造 repoHash 也没用（服务端重算 hash，且 GET 只能按 repo 查）
    const owner = await httpJsonAs(AUTH_PORT, 'POST', '/api/auth/login', { username: 'argus_qa', password: 'qa-pass-123456' }, '');
    R.check('TOOL-D16 前置：登录者拿到会话（后续越权对照用）', !!owner.cookie, owner.status + '');
  } catch (e) {
    const where = String((e && e.stack) || '').split('\n').slice(0, 4).join(' ⏎ ');
    R.check('用例执行未抛异常', false, ((e && e.message) || String(e)) + ' @ ' + where);
  } finally {
    try { if (inst) inst.stop(); } catch (e) { /* 忽略 */ }
    try { if (authInst) authInst.stop(); } catch (e) { /* 忽略 */ }
    try { if (fake) fake.close(); } catch (e) { /* 忽略 */ }
    for (const rp of repos) { try { rp.rm(); } catch (e) { /* 忽略 */ } }
    process.exitCode = R.done() ? 1 : 0;
  }
})();

// ---------------- 工具函数 ----------------
// 勾选清单快照：id / 是否勾上 / 是否禁用 / 灰掉的 title 原因 / 类型
async function pickState(page, sel) {
  return page.$$eval(sel + ' .tool-pick', els => els.map(e => {
    const i = e.querySelector('input[data-tool-pick]');
    return {
      id: i ? i.dataset.toolPick : '',
      on: !!(i && i.checked),
      off: !!(i && i.disabled),
      title: e.title || '',
      kind: (e.querySelector('.tool-kind') || {}).textContent === 'Agent' ? 'agent' : 'model'
    };
  }));
}
// 在某个容器里找一条**可见**的提示文案（display/visibility/尺寸都算在内），返回文本或 ''
// 为什么必须判可见：lead 明确要求「不能只靠悬停」，所以藏在 title 里、或 display:none 的节点不算数。
async function visibleHint(page, containerSel, re) {
  return page.evaluate(([sel, src]) => {
    const rx = new RegExp(src);
    const box = document.querySelector(sel);
    if (!box) return '';
    const nodes = box.querySelectorAll('.hint, .msg, span, small, p, div');
    for (const el of nodes) {
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text || !rx.test(text)) continue;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) continue;
      if (el.offsetParent === null) continue;      // 祖先被隐藏
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;   // 零尺寸
      return text;
    }
    return '';
  }, [containerSel, re.source]);
}
async function waitJob(api, key, id, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < (timeoutMs || 60000)) {
    const r = await api('GET', '/api/jobs?key=' + key);
    const j = ((r.json || {}).jobs || []).find(x => x.id === id);
    if (j && ['done', 'failed', 'canceled'].includes(j.status)) return j;
    await sleep(300);
  }
  return null;
}
// 等到「该 key 下最新一个某类型任务」结束（浏览器发起的任务拿不到 jobId，只能这样等）
async function waitAnyJob(api, key, type, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < (timeoutMs || 60000)) {
    const r = await api('GET', '/api/jobs?key=' + key);
    const js = ((r.json || {}).jobs || []).filter(j => j.type === type);
    const j = js[0];
    if (j && ['done', 'failed', 'canceled'].includes(j.status)) return j;
    await sleep(400);
  }
  return null;
}
// 产物里所有 discovered 来源的集合（detectedBy 形如 "A+B"）
async function detectedBySet(api, key) {
  const st = (await api('GET', '/api/store?key=' + key)).json || {};
  const set = new Set();
  for (const list of Object.values(st.findings || {})) {
    for (const f of list || []) {
      for (const who of String(f.detectedBy || '').split('+')) if (who) set.add(who);
    }
  }
  return set;
}
