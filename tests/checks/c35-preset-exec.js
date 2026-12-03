// tests/checks/c35-preset-exec.js —— 组合的「可执行属性」（T02）真 HTTP 验收
//
// 覆盖（验收点 P1~P4）：
//   P1 仲裁门槛 = **工具数 ≥2**：1 模型 + 1 Agent 能开、2 Agent 能开、**1 个工具被强制关**
//      （保存时服务端归一并在 normalized 里说明，不静默改写）
//   P2 仲裁者：默认 models[0] → 无模型则 agents[0]；显式指定必须在组合内，否则 400
//      PRESET_ARBITRATOR_NOT_IN_PRESET
//   P3 会话复用是组合属性：sessionReuse 缺省 false、显式 true 生效，并**随 payload 透传**
//      （说明侧 payload.sessionReuse=true；检查侧同；无组合时 payload 不含该键，老形状不变）
//   P4 追问跟随「产物所属的组合」：组合开复用 → 追问真的复用（agent-sessions.json 有该仓库的会话）；
//      组合关复用 → 不复用；**组合被删后追问不报错且回落为不复用**
//
// 为什么用 agent-sessions.json 当证据：复用是可观测副作用（agent.js 只在「开着 + 有 sessionKey」
// 时才会记录会话）。接口不回这个字段，所以这是唯一不靠截图也能验的锚点。
'use strict';
const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');

const H = require('../lib/harness');
const { createRunner, startInstance, httpJsonAs, login, makeRepo, sleep } = H;

const R = createRunner('组合可执行属性（仲裁门槛/仲裁者/会话复用）');
const PWD = 'qa-pass-123456';
const bodyText = (r) => String((r && r.text) || '');

// ---------- 假模型端点（只回说明四段 / findings JSON） ----------
function startStubModel() {
  const state = { calls: 0 };
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch (e) { body = {}; }
      const text = (body.messages || []).map(m => String(m.content || '')).join('\n');
      const ids = [...new Set([...text.matchAll(/\[HUNK_ID\]\s*([0-9a-f]{8})/g)].map(m => m[1]))];
      state.calls++;
      // 追问（没有 [HUNK_ID]）也要给出正文 —— 否则「模型直连也算失败」
      const answer = /Detector/.test(text)
        ? JSON.stringify({ findings: ids.map(id => ({ hunkId: id, severity: 'major', category: 'bug', confidence: 'high', title: 'stub', description: 'd', suggestion: 's' })) })
        : (ids.length
          ? ids.map(id => `### [${id}] src/a.js @@ -1,3 +1,3 @@\n**改动逻辑**：stub 说明\n**为什么这样改**：stub\n**影响面**：stub\n**风险点**：stub`).join('\n')
          : 'stub 直连回答：这里只是把常量改成了新值，影响面仅本文件。');
      const payload = JSON.stringify({
        id: 'stub', object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
      });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
      res.end(payload);
    });
  });
  return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve({
    port: srv.address().port, state,
    close: () => new Promise(r => { try { srv.closeAllConnections(); } catch (e) { /* 老 node */ } srv.close(() => r()); })
  })));
}

// ---------- 假本地 agent 桥接（SSE） ----------
function startFakeBridge() {
  const state = { calls: 0, kinds: [] };
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', () => {
      if (String(req.url || '').startsWith('/status')) {
        const p = JSON.stringify({ ok: true, agents: ['fake-agent'], model: 'fake-cli' });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(p) });
        res.end(p);
        return;
      }
      if (String(req.url || '').startsWith('/explain')) {
        let b = {};
        try { b = JSON.parse(raw || '{}'); } catch (e) { b = {}; }
        state.calls++;
        state.kinds.push(String(b.kind || ''));
        const text = String(b.question || '') + '\n' + String(b.diffText || '');
        const ids = [...new Set([...text.matchAll(/\[HUNK_ID\]\s*([0-9a-f]{8})/g)].map(m => m[1]))];
        // 追问（没带 [HUNK_ID]）也要有正文，否则会被判「本地 agent 没有返回内容」
        const answer = String(b.kind) === 'findings'
          ? JSON.stringify({ findings: ids.map(id => ({ hunkId: id, severity: 'minor', category: 'bug', confidence: 'medium', title: 'agent 报的', description: 'd', suggestion: 's' })) })
          : (ids.length
            ? ids.map(id => `### [${id}] src/a.js @@ -1,3 +1,3 @@\n**改动逻辑**：agent 读过仓库\n**为什么这样改**：agent\n**影响面**：agent\n**风险点**：agent`).join('\n')
            : 'agent 追问回答：我读过仓库，这处只是把常量改成了新值（依据：src/a.js:1）。');
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.write('event: meta\ndata: ' + JSON.stringify({ agent: 'fake-agent', model: 'fake-cli', repo: String(b.repoPath || '') }) + '\n\n');
        res.write('event: delta\ndata: ' + JSON.stringify({ text: answer }) + '\n\n');
        res.write('event: done\ndata: ' + JSON.stringify({ ok: true, sessionId: 'sess-' + state.calls }) + '\n\n');
        res.end();
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve({
    port: srv.address().port, state,
    close: () => new Promise(r => { try { srv.closeAllConnections(); } catch (e) { /* 老 node */ } srv.close(() => r()); })
  })));
}

const storeKeyOf = (dir, base, target) =>
  crypto.createHash('sha256').update(`${path.resolve(dir)}|${base}|${target}`, 'utf8').digest('hex').slice(0, 16);

async function waitJob(inst, id, ms) {
  const deadline = Date.now() + (ms || 90000);
  let last = null;
  while (Date.now() < deadline) {
    const r = await inst.api('GET', '/api/job?id=' + encodeURIComponent(id));
    if (r.status !== 200) throw new Error('查询任务失败：HTTP ' + r.status + ' ' + bodyText(r).slice(0, 200));
    last = r.json;
    if (last && last.done) return last;
    await sleep(120);
  }
  throw new Error('任务超时未结束：' + JSON.stringify(((last && last.progress) || []).slice(-3)));
}

(async () => {
  let stub = null, bridge = null, inst = null;
  const repos = [];
  try {
    stub = await startStubModel();
    bridge = await startFakeBridge();
    inst = await startInstance();
    const owner = await login(inst.port, 'argus_qa', PWD);
    R.checkAsync('P0 准备：owner 登录 + 假模型 / 假桥接就绪', !!owner, String(!!owner));

    const baseUrl = 'http://127.0.0.1:' + stub.port;
    const bridgeUrl = 'http://127.0.0.1:' + bridge.port;
    const as = (m, p, b) => httpJsonAs(inst.port, m, p, b, owner);
    const sessionsFile = path.join(inst.dir, 'data', 'agent-sessions.json');
    const readSessions = () => {
      try { return JSON.parse(fs.readFileSync(sessionsFile, 'utf8')) || {}; } catch (e) { return {}; }
    };

    // ---------- 配置：主模型 + 主 agent（都指向本地假端点） ----------
    const st1 = await as('POST', '/api/settings', {
      provider: 'custom', baseUrl, apiKey: 'qa-main-key-1111', model: 'stub-main',
      agentEnabled: true, agentBridgeUrl: bridgeUrl, agentName: 'auto', agentEnv: '', agentToken: '',
      reviewModels: [
        { name: '乙模型', provider: 'custom', baseUrl, apiKey: 'qa-sub-key-2222', model: 'stub-sub', enabled: true }
      ],
      reviewAgents: []
    });
    R.checkAsync('P0 设置保存（主模型 + 1 副模型 + 主 agent）', st1.status === 200, st1.status + ' ' + bodyText(st1).slice(0, 160));
    const cfg = (await as('GET', '/api/settings')).json || {};
    const subId = ((cfg.reviewModels || [])[0] || {}).id || '';
    R.checkAsync('P0 副模型拿到稳定 id（组合里要用它）', /^m_[0-9a-f]{8}$/.test(subId), subId);

    // =====================================================================
    // P1：仲裁门槛 = 工具数 ≥2
    // =====================================================================
    // 注：REST 形状是 POST /api/presets/save → { ok, preset: DTO, normalized? }，GET /api/presets 列全量
    const saveP = (body) => as('POST', '/api/presets/save', body);
    const dtoOf = (r) => ((r.json || {}).preset || {});

    const p1a = await saveP({ name: '一模型一agent', models: ['main-model'], agents: ['main-agent'], viaAgent: true, arbitrator: true });
    R.checkAsync('P1 1 模型 + 1 Agent（2 个工具）→ 仲裁可以开（旧口径按模型数会判 false）',
      p1a.status === 200 && dtoOf(p1a).arbitrator === true && !((p1a.json || {}).normalized),
      p1a.status + ' ' + JSON.stringify(p1a.json || {}).slice(0, 260));

    const p1b = await saveP({ name: '单工具组合', models: ['main-model'], agents: [], arbitrator: true });
    R.checkAsync('P1 只有 1 个工具 → 仲裁被强制关（单评审器没有可合并对象）',
      p1b.status === 200 && dtoOf(p1b).arbitrator === false,
      p1b.status + ' ' + JSON.stringify(dtoOf(p1b)).slice(0, 200));
    R.checkAsync('P1 归一必须**告知**（normalized.arbitrator=false），不静默改写',
      ((p1b.json || {}).normalized || {}).arbitrator === false,
      JSON.stringify((p1b.json || {}).normalized));

    // =====================================================================
    // P2：仲裁者（默认 models[0]；越界 400）
    // =====================================================================
    const p2a = await saveP({ name: '默认仲裁者', models: ['main-model', subId], agents: ['main-agent'], arbitrator: true });
    R.checkAsync('P2 默认仲裁者 = 组合里第一个模型（main-model）',
      p2a.status === 200 && dtoOf(p2a).arbitratorTool === 'main-model', JSON.stringify(dtoOf(p2a)).slice(0, 260));

    const p2b = await saveP({ name: '显式仲裁者', models: ['main-model', subId], agents: ['main-agent'], arbitrator: true, arbitratorTool: subId });
    R.checkAsync('P2 显式指定组合内的副模型 → 保留（终审用「选的那个」，不是默认模型）',
      p2b.status === 200 && dtoOf(p2b).arbitratorTool === subId, JSON.stringify(dtoOf(p2b)).slice(0, 240));

    const p2c = await saveP({ name: '越界仲裁者', models: ['main-model', subId], arbitrator: true, arbitratorTool: 'm_deadbeef' });
    R.checkAsync('P2 仲裁工具不在组合内 → 400 PRESET_ARBITRATOR_NOT_IN_PRESET（不猜、不静默换）',
      p2c.status === 400 && (p2c.json || {}).reason === 'PRESET_ARBITRATOR_NOT_IN_PRESET' &&
      (p2c.json || {}).field === 'arbitratorTool',
      p2c.status + ' ' + JSON.stringify(p2c.json || {}).slice(0, 240));

    const p2d = await saveP({ name: 'agent仲裁指定', models: [], agents: ['main-agent'], viaAgent: true, arbitrator: true });
    R.checkAsync('P2 纯 agent 单工具 → 仲裁仍被关（门槛不因为「有 agents」就放行）',
      p2d.status === 200 && dtoOf(p2d).arbitrator === false,
      JSON.stringify(p2d.json || {}).slice(0, 200));

    // =====================================================================
    // P3：sessionReuse 归一 + 互斥
    // =====================================================================
    const p3 = await saveP({ name: '复用组合', models: ['main-model'], agents: ['main-agent'], viaAgent: true, sessionReuse: true });
    const recR = dtoOf(p3);
    R.checkAsync('P3 sessionReuse=true 保存并回读为 true',
      p3.status === 200 && recR.sessionReuse === true, JSON.stringify(recR).slice(0, 200));

    const p3b = await saveP({ name: '不复用组合', models: ['main-model'], agents: ['main-agent'], viaAgent: true });
    R.checkAsync('P3 不传 sessionReuse → 缺省 false（老组合天然兼容）',
      p3b.status === 200 && dtoOf(p3b).sessionReuse === false, JSON.stringify(dtoOf(p3b)).slice(0, 200));

    const p3c = await as('POST', '/api/generate', {
      repo: '/tmp/nonexistent-xyz', base: 'main', target: 'feature', preset: '复用组合', sessionReuse: true
    });
    R.checkAsync('P3 组合与 sessionReuse 同时传 → 400 PRESET_CONFLICT（两套真相不许并存）',
      p3c.status === 400 && (p3c.json || {}).reason === 'PRESET_CONFLICT',
      p3c.status + ' ' + JSON.stringify(p3c.json || {}).slice(0, 200));

    // =====================================================================
    // P5（T05）：数量闸门取消 —— N 个生成器就按 N 个算价，且给出「次数 + 时长」
    // =====================================================================
    // 先把池子撑到 5 个工具（4 模型 + 1 agent）：多选几个模型只在算价层面生效，不需要真调模型
    await as('POST', '/api/settings', {
      provider: 'custom', baseUrl, apiKey: 'qa-main-key-1111', model: 'stub-main',
      agentEnabled: true, agentBridgeUrl: bridgeUrl, agentName: 'auto', agentEnv: '', agentToken: '',
      reviewModels: [
        { name: 'm2', provider: 'custom', baseUrl, apiKey: 'qa-k2', model: 's2', enabled: true },
        { name: 'm3', provider: 'custom', baseUrl, apiKey: 'qa-k3', model: 's3', enabled: true },
        { name: 'm4', provider: 'custom', baseUrl, apiKey: 'qa-k4', model: 's4', enabled: true }
      ],
      reviewAgents: []
    });
    const cfg5 = (await as('GET', '/api/settings')).json || {};
    const poolIds = (cfg5.poolModels || []).map(m => m.id).filter(Boolean);
    const fiveModels = poolIds.slice(0, 4);
    const pFiveTools = await as('POST', '/api/presets/save', {
      name: '五工具', models: fiveModels, agents: ['main-agent'], viaAgent: true
    });
    R.checkAsync('P5 5 个工具的组合能保存（v2.19 起上限是防呆 20，不再拦 3/6）',
      pFiveTools.status === 200 && ((pFiveTools.json || {}).preset || {}).models.length === 4,
      pFiveTools.status + ' ' + JSON.stringify(pFiveTools.json || {}).slice(0, 200));

    // 估价必须落在真仓库上（假路径会 400「仓库无效」，那样拿到的 estimate 是空的）
    const repoEst = makeRepo(
      { 'src/e.js': Array.from({ length: 10 }, (_, k) => `const e${k} = ${k};`).join('\n') + '\n' },
      { change: { files: { 'src/e.js': Array.from({ length: 10 }, (_, k) => ((k < 4) ? `const e${k} = ${k + 50};` : `const e${k} = ${k};`)).join('\n') + '\n' } } }
    );
    repos.push(repoEst);
    const est1 = (await as('POST', '/api/estimate', { repo: repoEst.dir, base: 'main', target: 'feature', kind: 'explain', preset: '不复用组合' })).json || {};
    const est5 = (await as('POST', '/api/estimate', { repo: repoEst.dir, base: 'main', target: 'feature', kind: 'explain', preset: '五工具' })).json || {};
    // /api/estimate 直接回估价对象本身（没有 { estimate } 包一层）
    const e1 = est1.estimate || est1;
    const e5 = est5.estimate || est5;
    R.checkAsync('P5 估价请求本身成功（真仓库 + 组合展开）',
      !!(e5 && e5.fileCount), JSON.stringify(est5).slice(0, 300));
    R.checkAsync('P5 估价：generatorCount = 5（全量，不再只算前 3 个）',
      e5.generatorCount === 5, JSON.stringify(e5).slice(0, 200));
    R.checkAsync('P5 估价：没有截断警示（warnings 为空 / 不存在）',
      !est5.warnings || est5.warnings.length === 0, JSON.stringify(est5.warnings));
    // 小仓库上金额会被四舍五入抹平（0.01 → 0.02），所以用 token 量作为「线性放大」的判据，
    // 金额只要求「不降低」
    R.checkAsync('P5 估价：token 量随生成器数线性放大（5 个 ≈ 2 个的 2.5 倍以上）且费用不降',
      Number(e5.totalIn) >= Number(e1.totalIn) * 2.5 && Number(e5.estCost) >= Number(e1.estCost),
      JSON.stringify({ in2: e1.totalIn, in5: e5.totalIn, cost2: e1.estCost, cost5: e5.estCost }));
    R.checkAsync('P5 估价：带 estCalls（生成 + 打分 = 总请求数）与 estMinutes 区间',
      !!e5.estCalls && e5.estCalls.total > 0 && e5.estCalls.generate > 0 && e5.estCalls.score > 0 &&
      !!e5.estMinutes && e5.estMinutes.min >= 1 && e5.estMinutes.max >= e5.estMinutes.min,
      JSON.stringify({ calls: e5.estCalls, minutes: e5.estMinutes }).slice(0, 240));

    // =====================================================================
    // P6（P2 回归）：停用默认模型 → 引用它的组合必须**硬失败**，不许静默改绑到别的模型
    // =====================================================================
    // 造一个只引用 main-model 的组合（此时 main-model 是启用的，能存下）
    const pMainOnly = await as('POST', '/api/presets/save', {
      name: '只用默认模型', models: ['main-model'], agents: [], viaAgent: false
    });
    R.checkAsync('P6 前置：能建出「只引用 main-model」的组合', pMainOnly.status === 200,
      pMainOnly.status + ' ' + JSON.stringify(pMainOnly.json || {}).slice(0, 160));

    // 停用默认模型（池里还有别的启用模型，正是「会被静默顶替」的那种环境）
    const disMain = await as('POST', '/api/settings', {
      reviewModels: [
        Object.assign({}, ((await as('GET', '/api/settings')).json || {}).poolModels?.find(m => m.id === 'main-model') || {}, { id: 'main-model', enabled: false }),
        { name: '备用', provider: 'custom', baseUrl, apiKey: 'qa-backup-key', model: 'stub-backup', enabled: true }
      ]
    });
    const cfgDis = (await as('GET', '/api/settings')).json || {};
    R.checkAsync('P6 前置：main-model 已停用、池里仍有可用模型（旧的实现会在这里静默改绑）',
      disMain.status === 200 && ((cfgDis.poolModels || []).find(m => m.id === 'main-model') || {}).enabled === false &&
      ((cfgDis.poolModels || []).length > 1),
      JSON.stringify((cfgDis.poolModels || []).map(m => ({ id: m.id, enabled: m.enabled }))));

    const estStale = await as('POST', '/api/estimate', {
      repo: repoEst.dir, base: 'main', target: 'feature', kind: 'explain', preset: '只用默认模型'
    });
    const estStaleBody = estStale.json || {};
    R.checkAsync('P6 停用默认模型后估价 → 400 PRESET_STALE（不是照样算钱）',
      estStale.status === 400 && estStaleBody.reason === 'PRESET_STALE',
      estStale.status + ' ' + JSON.stringify(estStaleBody).slice(0, 240));
    R.checkAsync('P6 失效清单点名 main-model（用户知道该去启用哪一个）',
      Array.isArray(estStaleBody.missing) && estStaleBody.missing.some(x => (x && (x.id || x)) === 'main-model'),
      JSON.stringify(estStaleBody.missing));

    const genStale = await as('POST', '/api/generate', {
      repo: repoEst.dir, base: 'main', target: 'feature', key: storeKeyOf(repoEst.dir, 'main', 'feature'),
      confirmCost: true, preset: '只用默认模型'
    });
    R.checkAsync('P6 停用默认模型后生成 → 400 PRESET_STALE（不入队、不跑成另一个模型）',
      genStale.status === 400 && (genStale.json || {}).reason === 'PRESET_STALE',
      genStale.status + ' ' + JSON.stringify(genStale.json || {}).slice(0, 240));

    // 复原：重新启用 main-model，后续用例照旧
    const reMain = await as('POST', '/api/settings', {
      reviewModels: [
        Object.assign({}, ((await as('GET', '/api/settings')).json || {}).poolModels?.find(m => m.id === 'main-model') || {}, { id: 'main-model', enabled: true })
      ]
    });
    R.checkAsync('P6 收尾：重新启用 main-model 后组合恢复可用（不是一次性坏掉）',
      reMain.status === 200 &&
      (await as('POST', '/api/estimate', { repo: repoEst.dir, base: 'main', target: 'feature', kind: 'explain', preset: '只用默认模型' })).status === 200,
      reMain.status + '');

    // =====================================================================
    // P4：追问跟随「产物所属的组合」
    // =====================================================================
    const mkR = () => makeRepo(
      { 'src/a.js': Array.from({ length: 12 }, (_, k) => `const a${k} = ${k};`).join('\n') + '\n' },
      { change: { files: { 'src/a.js': Array.from({ length: 12 }, (_, k) => ((k === 0) ? `const a${k} = ${k + 100};` : `const a${k} = ${k};`)).join('\n') + '\n' } } }
    );

    // ——— 复用开：生成 → 追问 → 会话被复用（agent-sessions.json 再次出现该仓库的键）———
    const repoR = mkR(); repos.push(repoR);
    const keyR = storeKeyOf(repoR.dir, 'main', 'feature');
    const genR = await as('POST', '/api/generate', {
      repo: repoR.dir, base: 'main', target: 'feature', key: keyR, confirmCost: true, preset: '复用组合'
    });
    R.checkAsync('P4 组合开复用 → 说明任务被受理', genR.status === 200 && !!(genR.json || {}).jobId,
      genR.status + ' ' + bodyText(genR).slice(0, 200));
    const jobR = await waitJob(inst, (genR.json || {}).jobId);
    R.checkAsync('P4 说明任务完成（agent 真的跑了）', jobR.status === 'done', JSON.stringify({ status: jobR.status, error: jobR.error }).slice(0, 200));
    const storeR = (await as('GET', '/api/store?key=' + keyR)).json || {};
    const hunkIdsR = Object.keys(storeR.hunks || {});
    R.checkAsync('P4 产物里有说明（追问的前提）', hunkIdsR.length >= 1, JSON.stringify(hunkIdsR));
    const sessAfterGen = readSessions();
    const sessKey = Object.keys(sessAfterGen).find(k => k.startsWith(path.resolve(repoR.dir)));
    R.checkAsync('P4 生成阶段就落了会话（复用开着 + 有 sessionKey）', !!sessKey,
      JSON.stringify(Object.keys(sessAfterGen)));

    fs.rmSync(sessionsFile, { force: true });   // 清空，下一步只看「追问」会不会复用
    const ask1 = await as('POST', '/api/ask', { key: keyR, hunkId: hunkIdsR[0], question: '这里改了什么？' });
    const sessAfterAsk = readSessions();
    R.checkAsync('P4 追问 200 且真的走 agent（不是退回模型直连）',
      ask1.status === 200 && !!(ask1.json || {}).answer && (ask1.json || {}).via === 'agent',
      ask1.status + ' ' + JSON.stringify(ask1.json || {}).slice(0, 200));
    // 会话键 = agent 实际读的目录（可能是为本次比对建的临时检出），所以只断言「有新的会话被记下来」
    R.checkAsync('P4 组合开复用 → 追问真的复用了（会话清空后又被记下来 → 说明开了 reuse）',
      Object.keys(sessAfterAsk).length >= 1,
      JSON.stringify({ via: (ask1.json || {}).via, keys: Object.keys(sessAfterAsk) }));

    // ——— 复用关：另一个仓库 + 「不复用组合」———
    const repoN = mkR(); repos.push(repoN);
    const keyN = storeKeyOf(repoN.dir, 'main', 'feature');
    const genN = await as('POST', '/api/generate', {
      repo: repoN.dir, base: 'main', target: 'feature', key: keyN, confirmCost: true, preset: '不复用组合'
    });
    await waitJob(inst, (genN.json || {}).jobId);
    const storeN = (await as('GET', '/api/store?key=' + keyN)).json || {};
    const hunkIdsN = Object.keys(storeN.hunks || {});
    const keysBeforeN = Object.keys(readSessions()).sort();
    const ask2 = await as('POST', '/api/ask', { key: keyN, hunkId: hunkIdsN[0], question: '这里改了什么？' });
    R.checkAsync('P4 组合关复用 → 追问 200 且仍然走 agent（只是不复用会话）',
      ask2.status === 200 && !!(ask2.json || {}).answer && (ask2.json || {}).via === 'agent',
      ask2.status + ' ' + JSON.stringify(ask2.json || {}).slice(0, 200));
    const keysAfterN = Object.keys(readSessions()).sort();
    R.checkAsync('P4 组合关复用 → 追问**不写会话**（前后会话键集合完全不变）',
      JSON.stringify(keysBeforeN) === JSON.stringify(keysAfterN),
      JSON.stringify({ before: keysBeforeN, after: keysAfterN }));

    // ——— 组合被删：追问不报错、回落为「不复用」———
    const delR = await as('POST', '/api/presets/delete', { id: recR.id || '' });
    R.checkAsync('P4 删除「复用组合」成功', delR.status === 200, delR.status + ' ' + bodyText(delR).slice(0, 160));
    fs.rmSync(sessionsFile, { force: true });
    const keysBeforeD = Object.keys(readSessions()).sort();
    const ask3 = await as('POST', '/api/ask', { key: keyR, hunkId: hunkIdsR[0], question: '组合删了还能问吗？' });
    R.checkAsync('P4 组合被删后追问**不报错**（走回落，不影响使用）',
      ask3.status === 200 && !!(ask3.json || {}).answer, ask3.status + ' ' + bodyText(ask3).slice(0, 200));
    R.checkAsync('P4 组合被删后回落为「不复用」（不会偷偷用上一个会话：没有新增会话键）',
      JSON.stringify(Object.keys(readSessions()).sort()) === JSON.stringify(keysBeforeD),
      JSON.stringify({ before: keysBeforeD, after: Object.keys(readSessions()) }));
  } catch (e) {
    const where = String((e && e.stack) || '').split('\n').slice(0, 3).join(' ⏎ ');
    await R.checkAsync('用例未抛异常', false, ((e && e.message) || String(e)) + ' @ ' + where);
  } finally {
    try { if (inst) inst.stop(); } catch (e) { /* 忽略 */ }
    for (const r of repos) { try { r.rm(); } catch (e) { /* 忽略 */ } }
    try { if (stub) await stub.close(); } catch (e) { /* 忽略 */ }
    try { if (bridge) await bridge.close(); } catch (e) { /* 忽略 */ }
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
