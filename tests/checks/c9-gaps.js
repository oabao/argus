// tests/checks/c9-gaps.js —— 清掉后端剩下的 7 条缺口（需要假模型 / 假 GitLab）
//
//   EXP-18  测试模型五阶段：config / network / http / parse / 成功（shape）各给可读结论
//   FND-09  大文件自动分批：5 处改动 → 至少 2 批（每批不超过上限），不会一次塞爆导致漏评
//   FND-12  LLM 仲裁开关：开启后提示词里带仲裁指示，关闭时不带
//   ACCU-10 并行成本 ×N 的 N = 实际评审器数（主模型 + 启用的副模型）
//   ACCU-11 耗时口径：进度行「✓ N/M 处说明（x s）」，不是空口说「已完成」
//   GL-04   merge 事件自动归档进报告中心（archivedBy = merge）
//   GL-05   纯 MR 模式：未配置 GitLab 时明确报错；配置后能走通（无本地仓库）
'use strict';
const fs = require('fs');
const http = require('http');
const path = require('path');
const { createRunner, startInstance, makeRepo, httpJsonAs, login, sleep } = require('../lib/harness');
const { APP } = require('../lib/harness');

const R = createRunner('c9 覆盖缺口（后端：五阶段 / 分批 / 仲裁 / ×N / merge / MR）');
R.begin();
const PWD = 'qa-pass-123456';

// httpJsonAs 的第 5 个参数是 cookie，塞不了自定义头；webhook 要 X-Gitlab-Token，这里单写一个
function postHeaders(port, p, body, headers) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body || {});
    const req = http.request({
      host: '127.0.0.1', port, path: p, method: 'POST', timeout: 15000,
      headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, headers || {})
    }, res => {
      let raw = '';
      res.on('data', d => { raw += d; });
      res.on('end', () => {
        let json = null; try { json = JSON.parse(raw); } catch (e) { json = null; }
        resolve({ status: res.statusCode, json, text: raw });
      });
    });
    req.on('error', e => resolve({ status: 0, json: null, text: String(e.message || e) }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, json: null, text: 'timeout' }); });
    req.write(data); req.end();
  });
}

// ---------------- 假模型 + 假 GitLab（一个 server，按路径分流） ----------------
function startStub() {
  const state = { llmCalls: [], mrDiffAsks: 0, failMode: '' };
  const mdReply = (ids) => ids.map(id => `### [${id}] stub\n**改动逻辑**：把返回值改成可配置。\n**为什么这样改**：为下一次迭代留出口。\n**影响面**：仅本文件调用方。\n**风险点**：默认值需与旧行为一致。`).join('\n\n');
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', () => {
      const url = req.url || '';
      // ---- 假 GitLab ----
      if (url.includes('/merge_requests/') && url.includes('/changes')) {
        state.mrDiffAsks++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          changes: [{
            old_path: 'src/mr.js', new_path: 'src/mr.js',
            diff: '@@ -1,3 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 22;\n const c = 3;\n'
          }]
        }));
      }
      if (url.includes('/merge_requests/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          iid: 7, title: 'MR c9', source_branch: 'feature', target_branch: 'main',
          sha: 'abc1234def', web_url: 'http://stub/mr/7', project_id: 42
        }));
      }
      if (url.includes('/projects')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify([{ id: 42, name: 'c9proj', path_with_namespace: 'qa/c9proj' }]));
      }
      // ---- 假模型 ----
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch (e) { body = {}; }
      const text = (body.messages || []).map(m => String(m.content || '')).join('\n');
      state.llmCalls.push(text);
      if (state.failMode === 'http') { res.writeHead(500, { 'Content-Type': 'text/plain' }); return res.end('boom'); }
      if (state.failMode === 'parse') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<html>not json</html>'); }
      let content;
      if (/"findings"\s*:/.test(text)) {
        // 发现：给一条 blocker，并要求带 hunkId 以便契约通过
        const m = /hunkId["'\s:]+([0-9a-f]{8})/.exec(text);
        const id = m ? m[1] : 'deadbeef';
        content = JSON.stringify({
          findings: [{
            hunkId: id, severity: 'blocker', category: 'bug', confidence: 'high',
            // 标题带调用序号：让并行模式下两个评审器给出「不同」发现，才可能真的触发仲裁
            title: '空值未判断 #' + (state.llmCalls.length % 7), detail: '这里直接取属性，入参为空会抛异常',
            evidence: 'const x = a.b', suggestion: '先判空再用', line: 2
          }]
        });
      } else if (/"knowledge"\s*:/.test(text)) {
        content = JSON.stringify({ knowledge: [], modules: [] });
      } else {
        const ids = (text.match(/\b[0-9a-f]{8}\b/g) || []).filter((v, i, a) => a.indexOf(v) === i);
        // llm/test 的探针 prompt 里没有 hunk id，mdReply 会返回空串 → shape 阶段判「缺 content」，这里兜底
        content = ids.length ? mdReply(ids.slice(0, 8)) : 'pong（stub 连通性探测的固定回复）';
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'stub', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10 } }));
    });
  });
  return new Promise(res => srv.listen(0, '127.0.0.1', () => res({ srv, port: srv.address().port, state })));
}

(async () => {
  const stub = await startStub();
  // GitLab 的连接参数只从 config.yaml 读（不是 settings），所以起实例时注入
  const inst = await startInstance({
    register: false,
    // 假令牌：故意不带 `glpat-` 前缀（本文件随包分发，带真实前缀会被打包的密钥闸门拦下）
    config: 'gitlab:\n  baseUrl: ' + 'http://127.0.0.1:' + stub.port + '\n  token: fake-token-qa-000000\n  webhookSecret: wh-secret-c9\n  projectId: 42'
  });
  let repo = null;
  try {
    await inst.api('POST', '/api/auth/register', { username: 'c9_owner', password: PWD, displayName: 'C9' });
    const ck = await login(inst.port, 'c9_owner', PWD);
    const base = 'http://127.0.0.1:' + stub.port;

    // 配好主模型 + 1 个副模型 + 假 GitLab（webhookSecret 用于 merge）
    const cfg = await httpJsonAs(inst.port, 'POST', '/api/settings', {
      provider: 'custom', baseUrl: base, apiKey: 'qa-key', model: 'stub-main',
      reviewModels: [{ name: 'stub-sub', provider: 'custom', baseUrl: base, apiKey: 'qa-sub', model: 'stub-sub', enabled: true }],
      reviewAgents: [], agentEnabled: false, arbitratorEnabled: false,
    }, ck);
    R.checkAsync('c9 准备：设置保存成功（主模型 + 1 副模型 + GitLab 指向假端点）', cfg.status === 200,
      cfg.status + ' ' + JSON.stringify(cfg.json).slice(0, 160));

    // ---------- 1. EXP-18：测试模型五阶段 ----------
    const t1 = await httpJsonAs(inst.port, 'POST', '/api/llm/test', { provider: 'custom', baseUrl: '', apiKey: '' }, ck);
    R.checkAsync('EXP-18 阶段 config：缺 Base URL 时明确指出是配置问题（stage=config）',
      t1.status === 400 && (t1.json || {}).stage === 'config', t1.status + ' ' + JSON.stringify(t1.json).slice(0, 160));
    const t2 = await httpJsonAs(inst.port, 'POST', '/api/llm/test', { provider: 'custom', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm' }, ck);
    R.checkAsync('EXP-18 阶段 network：连不上时 stage=network 且不 500（可读）',
      t2.status === 200 && (t2.json || {}).stage === 'network', t2.status + ' ' + JSON.stringify(t2.json).slice(0, 160));
    stub.state.failMode = 'http';
    const t3 = await httpJsonAs(inst.port, 'POST', '/api/llm/test', { provider: 'custom', baseUrl: base, apiKey: 'k', model: 'm' }, ck);
    R.checkAsync('EXP-18 阶段 http：端点 500 时 stage=http 并带状态码',
      t3.status === 200 && (t3.json || {}).stage === 'http' && /500/.test(JSON.stringify(t3.json)), t3.status + ' ' + JSON.stringify(t3.json).slice(0, 160));
    stub.state.failMode = 'parse';
    const t4 = await httpJsonAs(inst.port, 'POST', '/api/llm/test', { provider: 'custom', baseUrl: base, apiKey: 'k', model: 'm' }, ck);
    R.checkAsync('EXP-18 阶段 parse：返回 HTML 时指出「不是 JSON」（多半 Base URL 指到了网页）',
      t4.status === 200 && (t4.json || {}).stage === 'parse', t4.status + ' ' + JSON.stringify(t4.json).slice(0, 160));
    stub.state.failMode = '';
    const t5 = await httpJsonAs(inst.port, 'POST', '/api/llm/test', { provider: 'custom', baseUrl: base, apiKey: 'k', model: 'stub-main' }, ck);
    R.checkAsync('EXP-18 成功路径：ok=true 且带耗时 ms（不是只说「通了」）',
      (t5.json || {}).ok === true && typeof (t5.json || {}).ms === 'number', JSON.stringify(t5.json).slice(0, 160));
    const t6 = await httpJsonAs(inst.port, 'POST', '/api/llm/test', { provider: 'custom', baseUrl: base, apiKey: 'k', model: 'stub-main', testTarget: 'reviewModel', reviewModelId: 'stub-sub' }, ck);
    R.checkAsync('EXP-18 副模型可单独测连（testTarget=reviewModel）', (t6.json || {}).ok === true, JSON.stringify(t6.json).slice(0, 160));

    // ---------- 2. ACCU-10：并行成本 ×N ----------
    const files = {}, change = {};
    files['src/one.js'] = Array.from({ length: 30 }, (_, k) => `const a${k} = ${k};`).join('\n') + '\n';
    change['src/one.js'] = Array.from({ length: 30 }, (_, k) => (k % 6 === 0 ? `const a${k} = ${k + 100};` : `const a${k} = ${k};`)).join('\n') + '\n';
    repo = makeRepo(files, { change: { files: change } });
    const est1 = await httpJsonAs(inst.port, 'POST', '/api/estimate', { repo: repo.dir, base: 'main', target: 'feature', kind: 'findings', mode: 'single' }, ck);
    R.checkAsync('ACCU-10 单模型估算不带「×N」字样（N=1 不该说并行）',
      est1.status === 200 && !/×\s*\d/.test(String((est1.json || {}).priceNote || '')), JSON.stringify((est1.json || {}).priceNote || '').slice(0, 120));
    const est2 = await httpJsonAs(inst.port, 'POST', '/api/estimate', { repo: repo.dir, base: 'main', target: 'feature', kind: 'findings', mode: 'parallel' }, ck);
    const note2 = String((est2.json || {}).priceNote || '');
    R.checkAsync('ACCU-10 并行估算的 ×N 等于实际评审器数（主模型 + 1 个启用的副模型 = 2）',
      /×\s*2/.test(note2), note2.slice(0, 160));

    // ---------- 3. ACCU-11 / FND-09：耗时口径 + 分批 ----------
    const g1 = await httpJsonAs(inst.port, 'POST', '/api/generate', {
      repo: repo.dir, base: 'main', target: 'feature', scope: 'missing', confirmCost: true, useKb: false
    }, ck);
    R.checkAsync('ACCU-11 生成任务被受理', g1.status === 200 && !!(g1.json || {}).jobId, g1.status + ' ' + JSON.stringify(g1.json).slice(0, 160));
    const jobId = (g1.json || {}).jobId || '';
    let log = '';
    for (let i = 0; i < 120; i++) {
      const jb = await httpJsonAs(inst.port, 'GET', '/api/job?id=' + encodeURIComponent(jobId), undefined, ck);
      const job = (jb.json || {}).job || jb.json || {};
      log = (job.progress || []).map(x => (typeof x === 'string' ? x : x && x.text) || '').join('\n');
      if (job.status === 'done' || job.status === 'error') break;
      await sleep(400);
    }
    R.checkAsync('ACCU-11 进度行给出「✓ N/M 处说明（x s）」的耗时口径（不是只说「已完成」）',
      /✓\s*\d+\/\d+\s*处说明（\d+s）/.test(log), log.split('\n').filter(l => /处说明/.test(l)).slice(0, 2).join(' | ') || '(无)');

    // 分批：5 处改动的文件，应至少 2 批（上限 FINDINGS_MAX_HUNKS_PER_CALL）
    const files2 = {}, change2 = {};
    const n = 5;
    const mkLines = (mod) => { const out = []; for (let i = 0; i < n * 12; i++) out.push(i % 12 === 5 ? `const h${i} = ${mod ? i + 900 : i};` : `const h${i} = ${i};`); return out.join('\n') + '\n'; };
    files2['src/many.js'] = mkLines(false);
    change2['src/many.js'] = mkLines(true);
    const repo2 = makeRepo(files2, { change: { files: change2 } });
    const d2 = await httpJsonAs(inst.port, 'POST', '/api/diff', { repo: repo2.dir, base: 'main', target: 'feature' }, ck);
    const key2 = (d2.json || {}).key || '';
    R.checkAsync(`FND-09 准备：单文件 ${n} 处改动`, (d2.json || {}).totalHunks === n, (d2.json || {}).totalHunks);
    const before = stub.state.llmCalls.length;
    const f1 = await httpJsonAs(inst.port, 'POST', '/api/findings/generate', { repo: repo2.dir, base: 'main', target: 'feature', key: key2, mode: 'single', confirmCost: true }, ck);
    R.checkAsync('FND-09 检查任务被受理', f1.status === 200 && !!(f1.json || {}).jobId, f1.status + ' ' + JSON.stringify(f1.json).slice(0, 160));
    let fjob = null;
    for (let i = 0; i < 120; i++) {
      const jb = await httpJsonAs(inst.port, 'GET', '/api/job?id=' + encodeURIComponent((f1.json || {}).jobId || ''), undefined, ck);
      fjob = (jb.json || {}).job || jb.json || {};
      if (fjob.status === 'done' || fjob.status === 'error') break;
      await sleep(400);
    }
    const callsForFile = stub.state.llmCalls.slice(before).filter(t => /h[0-9]+/.test(t) || /findings/.test(t)).length;
    R.checkAsync(`FND-09 5 处改动被拆成多批调用（实测请求 ${callsForFile} 次 ≥ 2），不是一次塞爆`,
      callsForFile >= 2, callsForFile);
    const flog = (fjob && (fjob.progress || []).map(x => (typeof x === 'string' ? x : x && x.text) || '').join('\n')) || '';
    R.checkAsync('FND-09 检查完成且不是「空 = 没问题」（有结论或明确的失败原因）',
      fjob && (fjob.status === 'done' || /失败|未发现|发现/.test(flog)), (fjob || {}).status + ' ' + flog.slice(0, 120));
    repo2.rm();

    // ---------- 4. FND-12：LLM 仲裁开关 ----------
    const offBefore = stub.state.llmCalls.length;
    await httpJsonAs(inst.port, 'POST', '/api/settings', { arbitratorEnabled: false }, ck);
    const fa = await httpJsonAs(inst.port, 'POST', '/api/findings/generate', { repo: repo.dir, base: 'main', target: 'feature', key: (await httpJsonAs(inst.port, 'POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature' }, ck)).json.key, mode: 'single', confirmCost: true }, ck);
    for (let i = 0; i < 60; i++) {
      const jb = await httpJsonAs(inst.port, 'GET', '/api/job?id=' + encodeURIComponent((fa.json || {}).jobId || ''), undefined, ck);
      const st = ((jb.json || {}).job || jb.json || {}).status;
      if (st === 'done' || st === 'error') break;
      await sleep(400);
    }
    const promptsOff = stub.state.llmCalls.slice(offBefore).join('\n');
    R.checkAsync('FND-12 仲裁关闭时提示词里不出现仲裁要求', !/仲裁|arbitrat/i.test(promptsOff), promptsOff.slice(0, 120));
    const onBefore = stub.state.llmCalls.length;
    await httpJsonAs(inst.port, 'POST', '/api/settings', { arbitratorEnabled: true }, ck);
    const fb = await httpJsonAs(inst.port, 'POST', '/api/findings/generate', { repo: repo.dir, base: 'main', target: 'feature', key: (await httpJsonAs(inst.port, 'POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature' }, ck)).json.key, mode: 'parallel', confirmCost: true }, ck);
    for (let i = 0; i < 60; i++) {
      const jb = await httpJsonAs(inst.port, 'GET', '/api/job?id=' + encodeURIComponent((fb.json || {}).jobId || ''), undefined, ck);
      const st = ((jb.json || {}).job || jb.json || {}).status;
      if (st === 'done' || st === 'error') break;
      await sleep(400);
    }
    const promptsOn = stub.state.llmCalls.slice(onBefore).join('\n');
    const nOff = promptsOff.split('Detector 角色').length - 1;
    const nOn = promptsOn.split('Detector 角色').length - 1;
    R.checkAsync('FND-12 仲裁开启后确实多发了合并/仲裁请求（并行 2 个评审器 + 仲裁 ≥ 3 次调用）',
      nOn > nOff && nOn >= 3, { off: nOff, on: nOn });
    await httpJsonAs(inst.port, 'POST', '/api/settings', { arbitratorEnabled: false }, ck);

    // ---------- 5. GL-05：纯 MR 模式（无本地仓库） ----------
    // 可达：status 是 GET，且 GitLab 参数在 config.yaml 里
    const glOk = await httpJsonAs(inst.port, 'GET', '/api/gitlab/status', undefined, ck);
    R.checkAsync('GL-05 配置齐全时 status 正常返回（GET，200）', glOk.status === 200,
      glOk.status + ' ' + JSON.stringify(glOk.json || {}).slice(0, 160));
    // 不可达：另起一个实例，config.yaml 指向不可达端点
    const inst2 = await startInstance({
      register: false,
      config: 'gitlab:\n  baseUrl: http://127.0.0.1:1/v1\n  token: t\n  webhookSecret: wh-secret-c9'
    });
    try {
      await inst2.api('POST', '/api/auth/register', { username: 'c9_2', password: PWD });
      const ck2 = await login(inst2.port, 'c9_2', PWD);
      const glBad = await httpJsonAs(inst2.port, 'GET', '/api/gitlab/status', undefined, ck2);
      // status 只回显「配置了什么」，不做连通性探测（它没有 configured=false 的假象，也没谎称已连通）
      R.checkAsync('GL-05 不可达时 status 仍如实回显配置，不谎称已连通',
        glBad.status === 200 && (glBad.json || {}).configured === true && !!(glBad.json || {}).baseUrl,
        JSON.stringify(glBad.json || {}).slice(0, 160));
      // 真正的「可预期报错」发生在真去调用 GitLab 时
      const glCall = await httpJsonAs(inst2.port, 'GET', '/api/gitlab/projects', undefined, ck2);
      R.checkAsync('GL-05 真去拉项目列表时给出可读错误（502/500，不是静默空列表）',
        glCall.status >= 500 && /error|不可|失败|ECONN/i.test(JSON.stringify(glCall.json || {})),
        glCall.status + ' ' + JSON.stringify(glCall.json || {}).slice(0, 160));
    } finally { inst2.stop(); }

    // ---------- 6. GL-04：merge 事件自动归档 ----------
    // 先用 MR 模式建一份评审产物（key = gitlab-mr:<pid>!<iid> 的哈希）
    const imp = await httpJsonAs(inst.port, 'POST', '/api/gitlab/import', { projectId: 42, iid: 7 }, ck);
    R.checkAsync('GL-04 准备：导入 MR 建立评审', imp.status === 200, imp.status + ' ' + JSON.stringify(imp.json || {}).slice(0, 200));
    const mrKey = (imp.json || {}).key || '';
    if (mrKey) {
      const beforeList = await httpJsonAs(inst.port, 'GET', '/api/reports', undefined, ck);
      const n0 = ((beforeList.json || {}).items || []).length;
      const wh = await postHeaders(inst.port, '/api/webhook/gitlab', {
        object_kind: 'merge_request', project: { id: 42 },
        object_attributes: { iid: 7, action: 'merge', title: 'MR c9', source_branch: 'feature', target_branch: 'main', last_commit: { id: 'abc1234def' }, sha: 'abc1234def' }
      }, { 'X-Gitlab-Token': 'wh-secret-c9' });
      R.checkAsync('GL-04 merge 事件被接受（200）', wh.status === 200, wh.status + ' ' + JSON.stringify(wh.json || {}).slice(0, 160));
      await sleep(300);
      const afterList = await httpJsonAs(inst.port, 'GET', '/api/reports', undefined, ck);
      const items = (afterList.json || {}).items || [];
      R.checkAsync('GL-04 merge 后报告中心多了一条归档（不用人手动点归档）', items.length === n0 + 1,
        { before: n0, after: items.length });
      const merged = items.find(x => x && (x.archivedBy === 'merge' || x.createdBy === 'gitlab-webhook'));
      R.checkAsync('GL-04 归档条目标明来源是 merge / gitlab-webhook（可追溯）', !!merged,
        JSON.stringify(items.slice(0, 2)).slice(0, 240));
      const wh2 = await postHeaders(inst.port, '/api/webhook/gitlab', {
        object_kind: 'merge_request', project: { id: 42 },
        object_attributes: { iid: 7, action: 'merge', last_commit: { id: 'abc1234def' } }
      }, { 'X-Gitlab-Token': 'wh-secret-c9' });
      R.checkAsync('GL-04 同一 MR 同一头提交重放不重复归档（幂等）',
        /deduplicated/.test(JSON.stringify(wh2.json || {})), JSON.stringify(wh2.json || {}).slice(0, 120));
    } else {
      R.check('GL-04 导入 MR 未返回 key（后续归档断言无从验证）', false, JSON.stringify(imp.json || {}).slice(0, 200));
    }
    // ---------- 7. PROMPT：取证范围与反例搜索（防回退） ----------
    // 背景：2026-11-20 一条真误报——只读了 ORM 与调用方，没扫同批迁移，把「本迁移缺列」推成「上线必炸」。
    // 所以「改动是入口、取证到全仓库」「负面结论必须先搜反例」必须写进每一次请求，且不许被后人删掉。
    // 2026-11-26 改判据：提示词按**执行者**分两版，所以不能再笼统断言「所有请求都要求全仓库取证」。
    //   · agent 有读取能力 → 必须要求「改动是入口、取证到全仓库、负面结论先搜反例」（防回退）；
    //   · 模型直连没有读取能力 → 必须要求「看不到就不猜、上下文缺失一律不报」，且不得声称能读仓库。
    //     用户口径：上下文缺失的不要标记为问题（不是降级 minor，是不报）。
    const allPrompts = stub.state.llmCalls.join('\n');
    const { FINDINGS_SYSTEM, FINDINGS_SYSTEM_MODEL } = require(path.join(APP, 'src/engine/detector'));
    R.check('PROMPT-01 agent 版提示词声明「改动只是入口、取证到全仓库/任意文件」（防回退）',
      /改动(?:只是)?(?:检查)?入口|不是(?:你的)?检查范围/.test(FINDINGS_SYSTEM) && /全仓库|任意文件/.test(FINDINGS_SYSTEM),
      'agent 版找不到「改动是入口 + 全仓库取证」的表述');
    R.check('PROMPT-02 agent 版要求「负面结论先搜反例」（缺列/不一致/未注册类必须先确认别处有没有）',
      /找到反例就撤销|别处是否已有处理|先搜索仓库确认/.test(FINDINGS_SYSTEM),
      'agent 版找不到「反例搜索」要求');
    R.check('PROMPT-03 agent 版明确过滤不限制取证（跳过目录只影响少生成说明，不影响能看什么）',
      /过滤只(?:用于|影响)|不影响你能看什么|跳过目录/.test(FINDINGS_SYSTEM),
      'agent 版没有说明「过滤不影响取证范围」');
    R.check('PROMPT-04 模型直连版：如实声明看不到仓库（不得被要求全库取证）',
      /只能看到我给出的材料|没有读取仓库/.test(FINDINGS_SYSTEM_MODEL) &&
      !/你有权读取仓库/.test(FINDINGS_SYSTEM_MODEL),
      '模型版仍在假装能读仓库，或没说明材料范围');
    R.check('PROMPT-05 模型直连版：上下文缺失一律不报（不是降级成 minor/待核对）',
      /不要报/.test(FINDINGS_SYSTEM_MODEL) && /来凑一条|看不到就不猜/.test(FINDINGS_SYSTEM_MODEL),
      '模型版没有写「上下文不足就不报」的门槛');
    R.check('PROMPT-06 实际发给模型直连的请求里确实用的是模型版（不是 agent 版）',
      /只能看到我给出的材料|没有读取仓库/.test(allPrompts) && !/你有权读取仓库里的任意文件/.test(allPrompts),
      '模型请求里出现了「你有权读取仓库」——说明 via 没传对，提示词仍在越权授权');
  } finally {
    inst.stop();
    if (repo) repo.rm();
    stub.srv.close();
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', e && e.stack || e); process.exit(2); });
