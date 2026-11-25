// tests/checks/c16-tools.js —— 工具集中配置 + 每次调用可勾选 + 保存禁止重复 + 按项目默认（TOOL-01）
//
// 为什么单开一组：这一批功能的价值全在「用户勾了什么、服务端就真的只跑什么」，
// 而「勾了没生效」在界面上是看不出来的（进度照样滚、结果照样有）——只能用假模型/假桥接
// 数调用次数来证明。断言覆盖：
//   ① 保存时禁止重复：同 provider/模型/密钥的两条副模型 → 400，文案里两条名称都能看到；
//      换一把 key 就能存（同模型两个额度不同的账号是合法配置）；
//   ② GET /api/settings 不回 token / env 明文（副 agent 的 token 此前完全裸奔）；
//   ③ tools.check 只勾一个 agent → 模型 0 次调用，agent 真的跑了（等于旧 mode=agent 的效果）；
//   ④ tools.check 勾两个（主模型 + agent）→ 两者都跑；
//   ⑤ 不存在/已停用的 id → 400「工具不可用：<id>」；
//   ⑥ 按项目默认：未保存时 tools:null（不是 404）→ POST → GET 往返一致；未登录 401；
//      伪造 repoHash 不生效（服务端一律重算）；
//   ⑦ 说明侧 explain 勾两个生成器 → 每处 hunk 有 meta.explainScores，且 chosen 是按
//      事实核查分数选出来的（故意让排在第二的生成器得分更高，证明不是"取第一个"）。
//
// 零依赖：只用 node 内置模块 + tests/lib。实例一律 startInstance 自建（绝不碰 8799 常驻实例）。
'use strict';
const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');

const H = require('../lib/harness');
const { createRunner, startInstance, httpJsonAs, login, makeRepo, sleep } = H;

const R = createRunner('工具选择（TOOL-01 配置/勾选/去重/按项目默认/多生成器择优）');
const PWD = 'qa-pass-123456';
const bodyText = (r) => String((r && r.text) || '');

// ---------- 假模型端点 ----------
// 一个端点同时扮演三种角色，靠请求内容区分（模型名 + prompt 特征）：
//   · 说明生成：按 [HUNK_ID] 逐节输出四段（生成器 A / B 用不同标记，便于核对谁胜出）
//   · 事实核查（择优打分用）：按候选里的标记返回不同数量的 support / counter
//   · AI 检查：输出合法 findings JSON
function startStubModel() {
  const state = { calls: 0, seen: [] };
  // mark：按**请求用的密钥**区分生成器（请求体里没有 apiKey，只有 Authorization 头）。
  // 甲模型（qa-dup-key）写 GEN-B，主模型（qa-main-key）写 GEN-A —— 这样即使两条副模型是同一个
  // model 名，也能核对"到底是哪个生成器的文案胜出"。
  const reply = (mark, text) => {
    const ids = [...new Set([...String(text).matchAll(/\[HUNK_ID\]\s*([0-9a-f]{8})/g)].map(m => m[1]))];
    // 事实核查：GEN-B 被"推翻"（counter 2 条），GEN-A 被"证实"（support 3 条）
    if (/【被检验的说明】/.test(text)) {
      const verdict = /GEN-B/.test(text)
        ? { status: 'refuted', note: 'B 的说法与代码不符', facts: [], premises: [], support: [], counter: [{ text: '该函数并不存在', source: 'src/a.js:1', cmd: 'grep -n "B" src/a.js', output: '' }, { text: '调用方只有一处', source: 'src/a.js:2', cmd: 'grep -rn "a0" src/', output: '' }], commands: [] }
        : { status: 'confirmed', note: 'A 的说法与代码一致', facts: [{ text: '常量被赋值', source: 'src/a.js:1' }], premises: [{ text: '该文件被加载', verified: true, how: 'grep' }], support: [{ text: '赋值语句确实改了', source: 'src/a.js:1', cmd: 'grep -n a0 src/a.js', output: '+const a0 = 100;' }, { text: '没有别处定义', source: 'src/a.js:2', cmd: 'grep -rn "const a0" src/', output: 'src/a.js' }, { text: '调用方仍然有效', source: 'src/a.js:3', cmd: 'grep -rn "a0" src/', output: 'src/a.js' }], counter: [], commands: [] };
      return JSON.stringify(verdict);
    }
    // AI 检查
    if (/Detector/.test(text)) {
      return JSON.stringify({ findings: ids.map(id => ({ hunkId: id, severity: 'major', category: 'bug', confidence: 'high', title: '空值未校验', description: 'd', suggestion: 's' })) });
    }
    // 说明生成：甲模型（qa-dup-key）写 GEN-B，主模型写 GEN-A
    return ids.map(id => `### [${id}] src/a.js @@ -1,3 +1,3 @@\n**改动逻辑**：${mark} 把常量改成了新值\n**为什么这样改**：${mark} 为了对接新口径\n**影响面**：${mark} 只有本文件\n**风险点**：${mark} 无明显风险`).join('\n');
  };
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch (e) { body = {}; }
      const text = (body.messages || []).map(m => String(m.content || '')).join('\n');
      const auth = String(req.headers.authorization || '');
      // 同一个 model 名可能被两把密钥复用，所以按密钥区分生成器代号
      const mark = /qa-dup-key/.test(auth) ? 'GEN-B' : 'GEN-A';
      state.calls++;
      state.seen.push({ model: body.model || '', pick: /【被检验的说明】/.test(text) });
      const payload = JSON.stringify({
        id: 'stub', object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: reply(mark, text) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }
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
// /status 回 200（ensureBridge 据此认为已就绪，不会去 spawn 真 CLI）；
// /explain 按 payload.kind 回 findings JSON 或四段说明。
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
        const answer = String(b.kind) === 'findings'
          ? JSON.stringify({ findings: ids.map(id => ({ hunkId: id, severity: 'minor', category: 'bug', confidence: 'medium', title: 'agent 报的问题', description: 'd', suggestion: 's' })) })
          : ids.map(id => `### [${id}] src/a.js @@ -1,3 +1,3 @@\n**改动逻辑**：agent 读过仓库\n**为什么这样改**：agent 推测\n**影响面**：agent 看到的调用方\n**风险点**：agent 认为无`).join('\n');
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.write('event: meta\ndata: ' + JSON.stringify({ agent: 'fake-agent', model: 'fake-cli', repo: String(b.repoPath || '') }) + '\n\n');
        res.write('event: delta\ndata: ' + JSON.stringify({ text: answer }) + '\n\n');
        res.write('event: done\ndata: ' + JSON.stringify({ ok: true }) + '\n\n');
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
const progressText = (job) => ((job && job.progress) || []).map(x => String(x)).join('\n');

(async () => {
  let stub = null, bridge = null, inst = null, repo = null;
  try {
    stub = await startStubModel();
    bridge = await startFakeBridge();
    repo = makeRepo(
      { 'src/a.js': Array.from({ length: 30 }, (_, k) => `const a${k} = ${k};`).join('\n') + '\n' },
      { change: { files: { 'src/a.js': Array.from({ length: 30 }, (_, k) => ((k === 0 || k === 20) ? `const a${k} = ${k + 100};` : `const a${k} = ${k};`)).join('\n') + '\n' } } }
    );
    inst = await startInstance();
    const owner = await login(inst.port, 'argus_qa', PWD);
    await R.checkAsync('TOOL-01 准备：owner 拿到会话（团队模式默认开启登录）', !!owner);

    const baseUrl = 'http://127.0.0.1:' + stub.port;
    const bridgeUrl = 'http://127.0.0.1:' + bridge.port;
    const key = storeKeyOf(repo.dir, 'main', 'feature');

    // ---------- 1. 保存时禁止重复 ----------
    const dupBody = {
      provider: 'custom', baseUrl, apiKey: 'qa-main-key-1111', model: 'stub-main',
      agentEnabled: true, agentBridgeUrl: bridgeUrl, agentName: 'auto', agentEnv: '', agentToken: '',
      reviewAgents: [],
      reviewModels: [
        { name: '甲模型', provider: 'custom', baseUrl, apiKey: 'qa-dup-key-3333', model: 'stub-dup', enabled: true },
        { name: '乙模型', provider: 'custom', baseUrl, apiKey: 'qa-dup-key-3333', model: 'stub-dup', enabled: true }
      ]
    };
    const dup = await httpJsonAs(inst.port, 'POST', '/api/settings', dupBody, owner);
    const dupErr = String((dup.json || {}).error || '');
    await R.checkAsync('TOOL-01 同一 provider/模型/密钥的两条副模型 → 400（保存时禁止重复）',
      dup.status === 400, dup.status + ' ' + bodyText(dup).slice(0, 200));
    await R.checkAsync('TOOL-01 冲突文案直接可读：含「工具重复」且两条名称都在（甲模型 / 乙模型）',
      /工具重复/.test(dupErr) && /甲模型/.test(dupErr) && /乙模型/.test(dupErr), dupErr.slice(0, 240));
    await R.checkAsync('TOOL-01 冲突体带 field=reviewModels（前端据此定位到那段表单）',
      (dup.json || {}).field === 'reviewModels', JSON.stringify(dup.json || {}).slice(0, 200));

    // 副模型与主模型同指纹 → 也必须拦下
    const dupMain = await httpJsonAs(inst.port, 'POST', '/api/settings', Object.assign({}, dupBody, {
      reviewModels: [{ name: '主模型的影子', provider: 'custom', baseUrl, apiKey: 'qa-main-key-1111', model: 'stub-main', enabled: true }]
    }), owner);
    await R.checkAsync('TOOL-01 副模型与主模型同指纹 → 400，文案点名「主模型」与那条副模型',
      dupMain.status === 400 && /主模型/.test(String((dupMain.json || {}).error || '')) &&
      /主模型的影子/.test(String((dupMain.json || {}).error || '')),
      dupMain.status + ' ' + bodyText(dupMain).slice(0, 240));

    // 换一把 key → 能存（同模型两个额度不同的账号是合法配置）
    const okBody = {
      provider: 'custom', baseUrl, apiKey: 'qa-main-key-1111', model: 'stub-main',
      agentEnabled: true, agentBridgeUrl: bridgeUrl, agentName: 'auto', agentEnv: '', agentToken: '',
      reviewAgents: [{
        name: '副 agent', agent: 'auto', bridgeUrl, preset: '', model: '',
        env: 'AGENT_SECRET=verysecretvalue', token: 'sk-agent-token-99998888', enabled: true
      }],
      reviewModels: [
        { name: '甲模型', provider: 'custom', baseUrl, apiKey: 'qa-dup-key-3333', model: 'stub-dup', enabled: true },
        { name: '乙模型', provider: 'custom', baseUrl, apiKey: 'qa-other-key-4444', model: 'stub-dup', enabled: true }
      ]
    };
    const okRes = await httpJsonAs(inst.port, 'POST', '/api/settings', okBody, owner);
    await R.checkAsync('TOOL-01 换一把 key 就能存（同模型不同密钥不算重复）',
      okRes.status === 200 && (okRes.json || {}).ok === true, okRes.status + ' ' + bodyText(okRes).slice(0, 200));

    // ---------- 2. GET /api/settings 不回明文 ----------
    const got = await httpJsonAs(inst.port, 'GET', '/api/settings', null, owner);
    const gotText = bodyText(got);
    const agent0 = ((got.json || {}).reviewAgents || [])[0] || {};
    await R.checkAsync('TOOL-01 GET /api/settings 不回副 agent 的 token 明文（sk-agent-… 不出现）',
      got.status === 200 && gotText.indexOf('sk-agent-token-99998888') < 0 && gotText.indexOf('sk-agent') < 0,
      String(agent0.token || '').slice(0, 40));
    await R.checkAsync('TOOL-01 GET /api/settings 不回副 agent 的 env 明文（只回显键名，值掩成 ***）',
      gotText.indexOf('verysecretvalue') < 0 && /AGENT_SECRET=\*\*\*/.test(String(agent0.env || '')),
      String(agent0.env || '').slice(0, 60));
    await R.checkAsync('TOOL-01 每条模型/agent 都带稳定 id（缺失时服务端按指纹补算）',
      ((got.json || {}).reviewModels || []).every(m => /^m_[0-9a-f]{8}$/.test(String(m.id || ''))) &&
      /^a_[0-9a-f]{8}$/.test(String(agent0.id || '')),
      JSON.stringify((((got.json || {}).reviewModels) || []).map(m => m.id)) + ' / ' + agent0.id);
    const got2 = await httpJsonAs(inst.port, 'GET', '/api/settings', null, owner);
    await R.checkAsync('TOOL-01 id 是稳定的（连读两次完全一致，前端按 id 勾选不会错位）',
      JSON.stringify(((got.json || {}).reviewModels || []).map(m => m.id)) ===
      JSON.stringify(((got2.json || {}).reviewModels || []).map(m => m.id)));

    const subIds = (((got.json || {}).reviewModels) || []).map(m => String(m.id));
    const agentId = String(agent0.id);

    // ---------- 3. tools.check 只勾一个 agent → 只跑 agent ----------
    const modelCallsBefore = stub.state.calls;
    const bridgeCallsBefore = bridge.state.calls;
    const j1r = await httpJsonAs(inst.port, 'POST', '/api/findings/generate', {
      repo: repo.dir, base: 'main', target: 'feature', key, confirmCost: true,
      tools: { check: [agentId] }
    }, owner);
    await R.checkAsync('TOOL-01 只勾 agent 的检查任务被受理', j1r.status === 200 && !!(j1r.json || {}).jobId,
      j1r.status + ' ' + bodyText(j1r).slice(0, 200));
    const j1 = await waitJob(inst, (j1r.json || {}).jobId);
    const modelDelta1 = stub.state.calls - modelCallsBefore;
    const bridgeDelta1 = bridge.state.calls - bridgeCallsBefore;
    await R.checkAsync('TOOL-01 只勾 agent → 模型 0 次调用（勾选就是勾选，不再「主模型永远参与」）',
      modelDelta1 === 0, '模型调用 ' + modelDelta1 + ' 次');
    await R.checkAsync('TOOL-01 只勾 agent → 本地 agent 真的跑了（≥1 次 /explain）',
      bridgeDelta1 >= 1, 'agent 调用 ' + bridgeDelta1 + ' 次');
    await R.checkAsync('TOOL-01 只勾 agent 的检查任务 done 且无 error',
      j1.status === 'done' && !j1.error, JSON.stringify({ status: j1.status, error: j1.error }).slice(0, 240));

    // ---------- 4. tools.check 勾两个（主模型 + agent）→ 两者都跑 ----------
    const mBefore = stub.state.calls;
    const bBefore = bridge.state.calls;
    const j2r = await httpJsonAs(inst.port, 'POST', '/api/findings/generate', {
      repo: repo.dir, base: 'main', target: 'feature', key, confirmCost: true,
      tools: { check: ['main-model', agentId] }
    }, owner);
    await R.checkAsync('TOOL-01 勾两个工具的检查任务被受理', j2r.status === 200 && !!(j2r.json || {}).jobId,
      j2r.status + ' ' + bodyText(j2r).slice(0, 200));
    const j2 = await waitJob(inst, (j2r.json || {}).jobId);
    await R.checkAsync('TOOL-01 勾「主模型 + agent」→ 两者都跑（模型 ≥1 且 agent ≥1）',
      stub.state.calls - mBefore >= 1 && bridge.state.calls - bBefore >= 1,
      JSON.stringify({ 模型: stub.state.calls - mBefore, agent: bridge.state.calls - bBefore }));
    await R.checkAsync('TOOL-01 勾两个工具的检查任务 done 且无 error',
      j2.status === 'done' && !j2.error, JSON.stringify({ status: j2.status, error: j2.error }).slice(0, 240));

    // ---------- 5. 不存在的 id → 400「工具不可用」 ----------
    const bad = await httpJsonAs(inst.port, 'POST', '/api/findings/generate', {
      repo: repo.dir, base: 'main', target: 'feature', key, confirmCost: true,
      tools: { check: ['m_deadbeef'] }
    }, owner);
    await R.checkAsync('TOOL-01 勾了不存在的工具 id → 400 且文案为「工具不可用：<id>」',
      bad.status === 400 && String((bad.json || {}).error || '') === '工具不可用：m_deadbeef',
      bad.status + ' ' + bodyText(bad).slice(0, 200));
    const badExplain = await httpJsonAs(inst.port, 'POST', '/api/generate', {
      repo: repo.dir, base: 'main', target: 'feature', key, confirmCost: true,
      tools: { explain: ['a_deadbeef'] }
    }, owner);
    await R.checkAsync('TOOL-01 说明侧同样校验：不存在的 agent id → 400「工具不可用」',
      badExplain.status === 400 && /工具不可用/.test(String((badExplain.json || {}).error || '')),
      badExplain.status + ' ' + bodyText(badExplain).slice(0, 200));

    // ---------- 6. 按项目默认 ----------
    const pd0 = await httpJsonAs(inst.port, 'GET', '/api/project-defaults?repo=' + encodeURIComponent(repo.dir), null, owner);
    await R.checkAsync('TOOL-01 没有保存过默认值时返回 {tools:null}（不是 404）',
      pd0.status === 200 && ((pd0.json || {}).tools === null), pd0.status + ' ' + bodyText(pd0).slice(0, 200));

    const wantTools = { explain: ['main-model', subIds[0]], check: ['main-model', agentId] };
    const pdPost = await httpJsonAs(inst.port, 'POST', '/api/project-defaults',
      { repo: repo.dir, tools: wantTools, repoHash: 'deadbeef0000' }, owner);
    await R.checkAsync('TOOL-01 POST /api/project-defaults 保存成功（repoHash 由服务端重算，客户端传的被忽略）',
      pdPost.status === 200 && (pdPost.json || {}).repoHash !== 'deadbeef0000' && /^[0-9a-f]{12}$/.test(String((pdPost.json || {}).repoHash || '')),
      pdPost.status + ' ' + bodyText(pdPost).slice(0, 240));
    await R.checkAsync('TOOL-01 伪造的 repoHash 没有落盘（projects/deadbeef0000.json 不存在）',
      !fs.existsSync(path.join(inst.dir, 'data', 'projects', 'deadbeef0000.json')));
    const pd1 = await httpJsonAs(inst.port, 'GET', '/api/project-defaults?repo=' + encodeURIComponent(repo.dir), null, owner);
    await R.checkAsync('TOOL-01 GET/POST 往返一致（explain 与 check 都原样读回）',
      JSON.stringify(((pd1.json || {}).tools) || {}) === JSON.stringify(wantTools),
      JSON.stringify((pd1.json || {}).tools));

    const anon = await httpJsonAs(inst.port, 'POST', '/api/project-defaults', { repo: repo.dir, tools: wantTools }, '');
    await R.checkAsync('TOOL-01 未登录 POST /api/project-defaults → 401（不能给匿名用户改默认行为）',
      anon.status === 401, String(anon.status));
    const badRepo = await httpJsonAs(inst.port, 'POST', '/api/project-defaults', { repo: '/tmp/not-a-repo-xyz', tools: {} }, owner);
    await R.checkAsync('TOOL-01 仓库不合法 → 400（不写盘、不猜路径）', badRepo.status === 400, String(badRepo.status));

    // ---------- 7. 说明侧 explain：两个生成器 → 逐处择优 ----------
    const genR = await httpJsonAs(inst.port, 'POST', '/api/generate', {
      repo: repo.dir, base: 'main', target: 'feature', key, force: true, confirmCost: true,
      // 故意把副模型排在第一位：如果实现是「取第一个」，chosen 就会是副模型
      tools: { explain: [subIds[0], 'main-model'] }
    }, owner);
    await R.checkAsync('TOOL-01 两个生成器的说明任务被受理', genR.status === 200 && !!(genR.json || {}).jobId,
      genR.status + ' ' + bodyText(genR).slice(0, 200));
    const jg = await waitJob(inst, (genR.json || {}).jobId);
    await R.checkAsync('TOOL-01 多生成器说明任务 done 且无 error',
      jg.status === 'done' && !jg.error, JSON.stringify({ status: jg.status, error: jg.error }).slice(0, 300));
    const st = await httpJsonAs(inst.port, 'GET', '/api/store?key=' + key, null, owner);
    const meta = (st.json || {}).meta || {};
    const scores = meta.explainScores || {};
    const chosen = meta.explainChosen || {};
    const hunks = Object.keys((st.json || {}).hunks || {});
    await R.checkAsync('TOOL-01 产物里每处 hunk 都有说明（择优不会让说明变少）', hunks.length >= 2, hunks.join(','));
    await R.checkAsync('TOOL-01 meta.explainGenerators 如实记录两个生成器 id',
      JSON.stringify(meta.explainGenerators) === JSON.stringify([subIds[0], 'main-model']),
      JSON.stringify(meta.explainGenerators));
    await R.checkAsync('TOOL-01 每处 hunk 都有 meta.explainScores（每个生成器一个分数）',
      hunks.length > 0 && hunks.every(id => Array.isArray(scores[id]) && scores[id].length === 2),
      JSON.stringify(scores).slice(0, 300));
    await R.checkAsync('TOOL-01 chosen 属于勾选的两个生成器之一',
      hunks.every(id => chosen[id] === subIds[0] || chosen[id] === 'main-model'),
      JSON.stringify(chosen).slice(0, 300));
    await R.checkAsync('TOOL-01 择优按事实核查分数选（排在第二位但得分更高的主模型胜出，不是「取第一个」）',
      hunks.length > 0 && hunks.every(id => chosen[id] === 'main-model'),
      JSON.stringify({ chosen, scores }).slice(0, 400));
    await R.checkAsync('TOOL-01 进度里交代「逐处择优」的口径（几处 × 几个生成器）',
      /逐处择优/.test(progressText(jg)) && /个生成器/.test(progressText(jg)), progressText(jg).slice(-400));

    // ---------- 8. /api/estimate 必须吃同一份 tools（回归：曾把 findings 当字段名去读 body.tools，导致整支走空） ----------
    const estBase = await httpJsonAs(inst.port, 'POST', '/api/estimate',
      { repo: repo.dir, base: 'main', target: 'feature', kind: 'findings' }, owner);
    const estOne = await httpJsonAs(inst.port, 'POST', '/api/estimate',
      { repo: repo.dir, base: 'main', target: 'feature', kind: 'findings', tools: { check: ['main-model'] } }, owner);
    const estTwo = await httpJsonAs(inst.port, 'POST', '/api/estimate',
      { repo: repo.dir, base: 'main', target: 'feature', kind: 'findings', tools: { check: ['main-model', subIds[0]] } }, owner);
    const e0 = estBase.json || {}, e1 = estOne.json || {}, e2 = estTwo.json || {};
    await R.checkAsync('TOOL-01 检查侧估算吃 tools.check：勾 1 个模型 → modelCount=1 且带「按勾选的 … 个工具计价」',
      estOne.status === 200 && e1.modelCount === 1 && /按勾选的 1 个工具计价/.test(String(e1.priceNote || '')),
      JSON.stringify({ modelCount: e1.modelCount, note: String(e1.priceNote || '').slice(-80) }).slice(0, 240));
    await R.checkAsync('TOOL-01 勾 2 个模型 → modelCount=2、token 翻倍（勾几个就按几个算，不再固定 1）',
      estTwo.status === 200 && e2.modelCount === 2 && Number(e2.totalIn) === Number(e1.totalIn) * 2 &&
      Number(e1.totalIn) > 0,
      JSON.stringify({ baseIn: e0.totalIn, oneIn: e1.totalIn, twoIn: e2.totalIn }).slice(0, 240));
    await R.checkAsync('TOOL-01 勾选确实改变了估价（不带 tools ≠ 带 tools，否则说明完全没生效）',
      Number(e2.totalIn) !== Number(e0.totalIn) || String(e2.priceNote) !== String(e0.priceNote),
      JSON.stringify({ base: [e0.totalIn, e0.priceNote], two: [e2.totalIn, e2.priceNote] }).slice(0, 300));
    const estAgent = await httpJsonAs(inst.port, 'POST', '/api/estimate',
      { repo: repo.dir, base: 'main', target: 'feature', kind: 'findings', tools: { check: [agentId] } }, owner);
    await R.checkAsync('TOOL-01 只勾 agent 的估算：模型费用 0、agentCount=1（按本机 CLI 计费）',
      estAgent.status === 200 && Number((estAgent.json || {}).estCost) === 0 &&
      (estAgent.json || {}).modelCount === 0 && (estAgent.json || {}).agentCount === 1,
      JSON.stringify({ estCost: (estAgent.json || {}).estCost, modelCount: (estAgent.json || {}).modelCount, agentCount: (estAgent.json || {}).agentCount }));
    const estBadTool = await httpJsonAs(inst.port, 'POST', '/api/estimate',
      { repo: repo.dir, base: 'main', target: 'feature', kind: 'findings', tools: { check: ['m_deadbeef'] } }, owner);
    await R.checkAsync('TOOL-01 估算也校验工具 id：不存在的 id → 400「工具不可用：<id>」（不是静默 200）',
      estBadTool.status === 400 && /工具不可用：m_deadbeef/.test(String((estBadTool.json || {}).error || '')),
      estBadTool.status + ' ' + bodyText(estBadTool).slice(0, 200));
    const estExplain = await httpJsonAs(inst.port, 'POST', '/api/estimate',
      { repo: repo.dir, base: 'main', target: 'feature', kind: 'explain', tools: { explain: [subIds[0], 'main-model'] } }, owner);
    await R.checkAsync('TOOL-01 说明侧估算：多生成器 → generatorCount=2 且 priceNote 写明择优 + 核查开销',
      estExplain.status === 200 && (estExplain.json || {}).generatorCount === 2 &&
      /多生成器择优/.test(String((estExplain.json || {}).priceNote || '')) &&
      /事实核查/.test(String((estExplain.json || {}).priceNote || '')),
      String((estExplain.json || {}).priceNote || '').slice(-140));
  } catch (e) {
    const where = String((e && e.stack) || '').split('\n').slice(0, 3).join(' ⏎ ');
    await R.checkAsync('用例未抛异常', false, ((e && e.message) || String(e)) + ' @ ' + where);
  } finally {
    try { if (inst) inst.stop(); } catch (e) { /* 忽略 */ }
    try { if (repo) repo.rm(); } catch (e) { /* 忽略 */ }
    try { if (stub) await stub.close(); } catch (e) { /* 忽略 */ }
    try { if (bridge) await bridge.close(); } catch (e) { /* 忽略 */ }
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
