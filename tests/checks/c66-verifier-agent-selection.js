// 同时走设置、能力探测、手动复核与 findings handler。截获传输边界的真实请求体。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { isDeepStrictEqual } = require('node:util');
const H = require('../lib/harness');
const { createLlm } = require('../../app/src/engine/llm');
const { createAgent } = require('../../app/src/engine/agent');
const { createDetector } = require('../../app/src/engine/detector');
const { createApi } = require('../../app/src/http/api');
const { LocalFsArtifactStore } = require('../../app/src/storage/artifactStore');
const R = H.createRunner('固定复核方、自动补证与降级');
const verdict = JSON.stringify({ status: 'refuted', counter: [{ source: 'x.js:1', text: '检查到保护条件' }] });
const valid = id => ({ hunkId: id, title: '检查返回值', severity: 'major', confidence: 'medium', category: 'bug', status: 'draft' });

(async () => {
  R.begin();
  const repo = H.makeRepo({ 'x.js': 'const a=1;\n', 'y.js': 'const b=1;\n' },
    { change: { files: { 'x.js': 'const a=2;\n', 'y.js': 'const b=3;\n' } } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-verify-'));
  const artifacts = new LocalFsArtifactStore(dir);
  const key = artifacts.storeKey(repo.dir, 'main', 'feature');
  const llm = createLlm(dir);
  const s = llm.loadSettings();
  const row = (id, agent) => ({ id, agent, name: agent, enabled: true, bridgeUrl: 'http://' + agent + '.invalid' });
  s.reviewAgents = [row('main-agent', 'codex'), row('a_first', 'claude'), row('a_second', 'costrict')];
  s.defaultAgentId = '';
  s.verify = { judge: { type: 'rule', model: 'saved' }, scope: 'all', maxPerRun: 8 };
  llm.saveSettings(s);
  llm.reviewModelsInUse = () => [{ name: 'model' }];
  llm.llmChatWith = async (_cfg, messages) => {
    const id = /\[HUNK_ID\]\s*([a-f0-9]{8})/.exec(messages[1].content)[1];
    return JSON.stringify({ findings: [valid(id)] });
  };
  llm.llmChat = async () => verdict;
  const logs = [];
  const agent = createAgent({ llm, dataDir: dir, config: {}, runlog: { agent: entry => logs.push(entry) } });
  const deps = { artifacts, queue: { on() {} }, agent, llm, kb: {}, config: {}, trigger: {} };
  const { handleApi } = createApi(deps);
  const api = async (method, url, body = {}) => {
    const res = { writeHead() {}, end() {} };
    await handleApi({ method, url, headers: {} }, res, url.split('?')[0], body, { role: 'owner' });
    return res._runlogRes;
  };
  const posts = [];
  const nativeFetch = global.fetch;
  let bridgeAuth = false;
  global.fetch = async (url, opts) => {
    if (!opts.body) return Response.json({ ok: true });
    const p = JSON.parse(opts.body);
    const route = new URL(url).pathname;
    const code = p.repoPath && fs.readFileSync(path.join(p.repoPath, p.filePath), 'utf8');
    posts.push({ url, route, p, code });
    if (route === '/status') return Response.json({ ok: true, agent: p.agentOptions.agent });
    if (bridgeAuth) return new Response('token 不匹配', { status: 401 });
    return new Response('event: delta\ndata: ' + JSON.stringify({ text: verdict }) + '\n\n');
  };
  try {
    const verifier = { type: 'agent', agent: 'a_second' };
    const save = v => api('POST', '/api/settings', { verify: { verifier: v } });
    R.check('保存显式 ID', (await save(verifier)).status === 200);
    const get = (await api('GET', '/api/settings')).body;
    R.check('回显稳定 ID，保留 judge/scope/maxPerRun', get.verify.verifier.agent === 'a_second' &&
      get.verify.judge.model === 'saved' && get.verify.scope === 'all' && get.verify.maxPerRun === 8);
    for (const id of ['missing', 'main-agent', 'costrict']) {
      R.check('拒绝不可选 ID ' + id, (await save({ type: 'agent', agent: id })).status === 400);
    }
    const cap = (await api('GET', '/api/findings/verify/capability')).body;
    R.check('默认关闭，探测第二条；仅连通不能证明取证', cap.verifier.id === 'a_second' &&
      posts.at(-1).url === 'http://costrict.invalid/status' && cap.canCollectEvidence === false);
    const handler = createDetector(deps).handler;
    const basePayload = { key, repo: repo.dir, base: 'main', target: 'feature', mode: 'single', autoVerify: true };
    const progress = [];
    const ctx = { report: line => progress.push(line), touch() {}, isCanceled: () => false };
    const run = async (extra) => {
      posts.length = 0;
      progress.length = 0;
      const job = { payload: Object.assign({}, basePayload, extra) };
      await handler(job, ctx);
      if (job.error) throw new Error(job.error);
      return artifacts.loadReview(key);
    };
    let store = await run();
    const ids = Object.keys(store.findings);
    R.check('两条目标各一次 /explain，文件、位置、diff 和目标检出正确', ids.length === 2 && posts.length === 2 &&
      ids.every(id => {
        const c = store.contexts[id];
        return posts.filter(({ url, p, code }) => url === 'http://costrict.invalid/explain' &&
          p.filePath === c.file && p.header === c.header && p.diffText === c.diffText &&
          p.repoPath === p.projectPath && p.repoPath !== repo.dir && c.diffText.includes('+' + code.trim())).length === 1;
      }), { ids, progress });
    R.check('真实 Agent 反证才过滤，记录实际执行方', ids.every(id => {
      const f = store.findings[id][0];
      return f.suppressed && f.verification.verifier.type === 'agent' && f.verification.verifier.name === 'costrict';
    }));
    R.check('复核运行日志与所选工具一致', logs.filter(l => l.ok && l.callKind === 'verify').length === 2 &&
      logs.filter(l => l.ok).every(l => l.toolId === 'a_second'));
    posts.length = 0;
    const verify = await api('POST', '/api/findings/verify', { key, findingIds: [ids[0] + '#0'] });
    const v = artifacts.loadReview(key).findings[ids[0]][0].verification;
    R.check('手动复核与探测为同一个 ID，第二条确实执行', verify.status === 200 && v.verifier.id === cap.verifier.id &&
      posts.length === 1 && posts[0].url === 'http://costrict.invalid/explain');
    store = artifacts.loadReview(key);
    store.repo = 'gitlab-mr:42!7';
    store.mr = { instanceId: 'gitlab-b', projectId: 42, iid: 7 };
    artifacts.saveReview(key, store);
    let requestedMr;
    deps.trigger.resolveMrRepo = async mr => {
      requestedMr = mr;
      return { ok: true, repo: repo.dir, target: 'feature' };
    };
    posts.length = 0;
    const mrResult = await api('POST', '/api/findings/verify', { key, findingIds: [ids[0] + '#0'] });
    R.check('MR 手动复核按产物实例准备目标检出', mrResult.status === 200 &&
      requestedMr?.instanceId === 'gitlab-b' && posts.length === 1 &&
      posts[0].p.repoPath !== repo.dir && store.contexts[ids[0]].diffText.includes('+' + posts[0].code.trim()));
    const untouched = st => Object.keys(st.findings).length === 2 && Object.values(st.findings).every(list => list.length === 1 && !list[0].suppressed && !list[0].verification);
    const fresh = async (extra) => { artifacts.saveReview(key, {}); return run(extra); };
    bridgeAuth = true;
    store = await fresh();
    R.check('桥接认证失败保留原发现，进度指出原因', untouched(store) && posts.length === 2 && progress.some(l => l.includes('桥接口令')));
    const saved = store.findings[ids[0]][0];
    const manual = await api('POST', '/api/findings/verify', { key, findingIds: [ids[0] + '#0'] });
    const after = artifacts.loadReview(key).findings[ids[0]][0];
    R.check('手动认证失败记录模型降级与时间线并保留发现历史', manual.status === 200 &&
      after.verification.verifier.type === 'model' && !after.verification.verifier.id && after.verification.degraded?.why.includes('桥接口令') &&
      after.verification.timeline.some(l => l.phase === 'fallback') &&
      JSON.stringify(after.versions) === JSON.stringify(saved.versions) && !after.suppressed);
    bridgeAuth = false;
    const aiAnswer = agent.aiAnswer;
    for (const [name, answer] of [['模型伪反证', { via: 'model', answer: verdict }], ['Agent 空结果', { via: 'agent', answer: '  ' }]]) {
      let calls = 0;
      agent.aiAnswer = async () => { calls++; return answer; };
      R.check(name + '保留全部发现', untouched(await fresh()) && calls === 2);
    }
    let edited;
    agent.aiAnswer = async (req, cfg) => {
      if (!edited) {
        const latest = artifacts.loadReview(key);
        edited = ids.find(id => latest.contexts[id].file === req.agentPayload.filePath);
        latest.findings[edited][0].status = 'adopted';
        artifacts.saveReview(key, latest);
      }
      return aiAnswer(req, cfg);
    };
    const afterEdit = await fresh();
    R.check('取证期间已被人工处置的发现保留', afterEdit.findings[edited][0].status === 'adopted' &&
      !afterEdit.findings[edited][0].suppressed && !afterEdit.findings[edited][0].verification);
    agent.aiAnswer = aiAnswer;
    await save({ type: 'model', agent: '' });
    R.check('模型直连明确跳过自动补证', untouched(await fresh()) && !posts.length && progress.some(l => l.includes('跳过自动补证')));
    const logic = (await api('GET', '/api/findings/verify/capability')).body;
    R.check('模型直连不访问桥接', logic.capability === 'logic_only' && !posts.length);
    store = artifacts.loadReview(key);
    const outsideFindings = store.findings[ids[1]];
    delete store.contexts[ids[1]];
    artifacts.saveReview(key, store);
    await save({ type: 'agent', agent: '' });
    store = await run({ hunkIds: [ids[0]] });
    R.check('未指定复核方时，只向第一条可用 Agent 发送一次请求，目标为本轮改动',
      posts.length === 1 && posts[0].url === 'http://claude.invalid/explain' &&
      posts[0].p.agentOptions.agent === 'claude' && posts[0].p.filePath === store.contexts[ids[0]].file);
    R.check('自动复核只计本轮产出的发现，范围外缺上下文的旧发现整条保留',
      progress.some(l => l.includes('自动复核 1/1 条')) &&
      outsideFindings.length === 1 && isDeepStrictEqual(store.findings[ids[1]], outsideFindings));
    await save(verifier);
    // 复核时产物缺少该处 diffText（旧产物 / 上下文丢失）：先从当前 diff 按 hunkId 恢复正文再走 agent；
    // 确实恢复不了时明确说「缺少改动上下文」，绝不能报成「质疑方 agent 不可用」。
    {
      store = await run({ autoVerify: false });
      const stRec = artifacts.loadReview(key);
      const recId = Object.keys(stRec.findings).find(id => (stRec.findings[id] || []).length);
      delete stRec.contexts[recId];
      stRec.findings[recId][0].verification = undefined;
      artifacts.saveReview(key, stRec);
      posts.length = 0;
      const recRes = await api('POST', '/api/findings/verify', { key, findingIds: [recId + '#0'] });
      const afterRec = artifacts.loadReview(key);
      const vfRec = afterRec.findings[recId] && afterRec.findings[recId][0] && afterRec.findings[recId][0].verification;
      R.check('缺少改动上下文时先从当前 diff 恢复 diffText，再走 agent 复核',
        recRes.status === 200 && posts.length === 1 && posts[0].p.kind === 'verify' &&
        String(posts[0].p.diffText || '').trim().length > 0 &&
        vfRec && vfRec.verifier.type === 'agent' && vfRec.verifier.id === 'a_second' && !vfRec.degraded &&
        String((afterRec.contexts[recId] || {}).diffText || '').trim().length > 0,
        JSON.stringify({ status: recRes.status, posts: posts.length, vf: vfRec && { t: vfRec.verifier, deg: vfRec.degraded } }).slice(0, 300));

      const stBad = artifacts.loadReview(key);
      const badId = Object.keys(stBad.findings).find(id => (stBad.findings[id] || []).length === 1);
      delete stBad.contexts[badId];
      stBad.base = 'no-such-base';
      stBad.findings[badId][0].verification = undefined;
      artifacts.saveReview(key, stBad);
      posts.length = 0;
      const badRes = await api('POST', '/api/findings/verify', { key, findingIds: [badId + '#0'] });
      const badBody = JSON.stringify(badRes.body || {});
      const vfBad = (artifacts.loadReview(key).findings[badId] || [])[0]?.verification;
      R.check('上下文确实无法恢复时：明确提示缺少改动上下文，不再报成 agent 不可用',
        badRes.status === 200 && posts.length === 0 &&
        /缺少改动上下文/.test(badBody) && !/质疑方 agent 不可用/.test(badBody) &&
        vfBad && vfBad.degraded && /缺少改动上下文/.test(String(vfBad.degraded.why || '')) &&
        (vfBad.timeline || []).some(l => /缺少改动上下文/.test(String(l.action || ''))),
        JSON.stringify({ status: badRes.status, posts: posts.length, body: badBody.slice(0, 240), deg: vfBad && vfBad.degraded }).slice(0, 320));
    }
    const disabled = llm.loadSettings();
    disabled.reviewAgents[2].enabled = false;
    llm.saveSettings(disabled);
    R.check('已指定的 Agent 后来停用，不改绑第一条', untouched(await fresh()) && !posts.length &&
      progress.some(l => l.includes('a_second')));
    R.check('保存时校验停用 ID', (await save(verifier)).status === 400);
    const stale = (await api('GET', '/api/findings/verify/capability')).body;
    R.check('能力探测说明已失效的 ID', !stale.verifier && stale.probe.error.includes('a_second'));
    R.check('无 ID 老池行与空默认指针不会匹配', !createAgent({ llm: { loadSettings: () => ({
      reviewAgents: [{ agent: 'claude' }], defaultAgentId: '' }) } }).agentConfig().enabled);
  } catch (e) { R.check('执行用例', false, e.stack); }
  finally { global.fetch = nativeFetch; fs.rmSync(dir, { recursive: true, force: true }); repo.rm(); }
  process.exitCode = R.done() ? 1 : 0;
})();
