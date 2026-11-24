// tests/checks/c17-agent-context.js —— 追问/划词的「上下文是否完整」（CTX-01 / CTX-02）
//
// 背景（用户原话）：「划词追问时这里其实是一些比较简洁的内容，追问信息传递给后端 agent 或者模型
// 的时候会不会上下文不全？」——实测：
//   · 划词追问（/api/sel-ask）原来**只发选中那几行**，首次分析用的 hunkContext 根本没落盘；
//   · 划词分析（/api/sel-explain）客户端只带该 hunk 前 120 行（再截到 1600 字符），
//     提示词却写「该 hunk 的完整改动」；
//   · 说明卡追问（/api/ask）大 hunk 只发前 120 行，且不告诉模型被截断了。
// 本轮要求（用户拍板）：**agent 模式必须自己去仓库核对**，不能只看选中内容；模型直连至少要把
// 该处改动的上下文带全，并如实标注截断。
//
// 本文件用一个「假模型端点」和一个「假桥接」把两边的入参抓下来断言 —— 不联网、不调真模型。
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');

const H = require('../lib/harness');
const { createRunner, startInstance, httpJson, httpJsonAs, makeRepo } = H;

const R = createRunner('追问/划词的上下文完整性（CTX-01 模型侧 / CTX-02 agent 侧）');

// ---- 假模型端点：记录收到的请求体，回一个合法的 OpenAI 形状 ----
function startFakeModel() {
  return new Promise((resolve) => {
    const calls = [];
    const srv = http.createServer((req, res) => {
      let buf = '';
      req.on('data', c => { buf += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(buf); } catch (e) { /* 忽略 */ }
        calls.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: '（假模型回答）这段的语义是……' } }] }));
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, calls }));
  });
}

// ---- 假桥接：/status 回 ok，/explain 记录 payload 并回 SSE ----
function startFakeBridge() {
  return new Promise((resolve) => {
    const calls = [];
    const srv = http.createServer((req, res) => {
      let buf = '';
      req.on('data', c => { buf += c; });
      req.on('end', () => {
        if (req.url.startsWith('/status')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, agent: 'fake-agent', agents: ['fake-agent'] }));
        }
        if (req.url.startsWith('/explain')) {
          let body = {};
          try { body = JSON.parse(buf); } catch (e) { /* 忽略 */ }
          calls.push(body);
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          const send = (event, data) => res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
          send('meta', { ok: true, agent: 'fake-agent', model: 'fake', repo: '/tmp' });
          send('delta', { text: '我已 Read/Grep 核对仓库：' });
          send('delta', { text: '这段在 foo.js:12 被调用，失败会传导到上层（依据：foo.js:12）' });
          send('done', {});
          return res.end();
        }
        res.writeHead(404);
        res.end('{}');
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, calls }));
  });
}

const mkBody = (n, hit) => Array.from({ length: n }, (_, i) =>
  (i === hit ? 'const v' + i + ' = 999;   // 这行是本次改动' : 'const v' + i + ' = ' + i + ';')).join('\n') + '\n';

(async () => {
  const inst = await startInstance({ config: 'auth:\n  enabled: false' });
  const fakeModel = await startFakeModel();
  const fakeBridge = await startFakeBridge();
  let repo = null;
  try {
    repo = makeRepo({ 'lib/x.js': mkBody(300, -1) }, { change: { files: { 'lib/x.js': mkBody(300, 150) } } });
    const d = await inst.api('POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature', full: true });
    const key = (d.json || {}).key || '';
    const hunkId = ((d.json || {}).files || []).flatMap(f => (f.hunks || []).map(h => h.id))[0] || '';
    R.checkAsync('CTX-01 准备：/api/diff 拿到 key 与 1 处改动', d.status === 200 && !!key && !!hunkId,
      'key=' + key + ' hunk=' + hunkId);

    // 让 hunk 的上下文带上 truncated（模拟大改动：共 300 行、只给 120 行）
    const storeFile = path.join(inst.dir, 'data', 'reviews', key + '.json');
    const store = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
    const ctx = store.contexts[hunkId] || {};
    store.contexts[hunkId] = Object.assign({}, ctx, { truncated: 300, lines: 120 });
    fs.writeFileSync(storeFile, JSON.stringify(store), 'utf8');

    // 模型直连：指向假端点
    await httpJson(inst.port, 'POST', '/api/settings', {
      provider: 'custom', baseUrl: 'http://127.0.0.1:' + fakeModel.port, apiKey: 'sk-fake-123456', model: 'fake-model',
      agentEnabled: false
    });

    // ---------- 划词首次分析：上下文 + 截断标注 ----------
    const selExpl = await httpJson(inst.port, 'POST', '/api/sel-explain', {
      key, selId: 'sel:qa1', file: 'lib/x.js', lines: '第 151-152 行', hunkHeader: '@@ -148,6 +148,8 @@',
      code: '  151 + if (!parse(x)) { return InternalError; }\n  152 + LOG(WARNING) << "partial";',
      hunkContext: '@@ -148,6 +148,8 @@\n  148  ctx a\n  149  ctx b\n  150  ctx c',
      hunkTruncated: 300, hunkShown: 120
    });
    const p1 = String(((fakeModel.calls[fakeModel.calls.length - 1] || {}).messages || [{}])[1].content || '');
    await R.checkAsync('CTX-01 划词分析：模型拿到选中代码 + 该处改动上下文', selExpl.status === 200 &&
      /【选中的代码/.test(p1) && /【该处改动的上下文/.test(p1) && /ctx c/.test(p1), p1.slice(0, 400));
    await R.checkAsync('CTX-01 划词分析：如实标注「共 300 行，只给了前 120 行」（不再谎称完整）', 
      /共 300 行/.test(p1) && /前 120 行/.test(p1) && !/完整改动/.test(p1), p1.slice(0, 400));

    // ---------- 划词追问：必须带上该处改动上下文（本次核心修复） ----------
    const selAsk = await httpJson(inst.port, 'POST', '/api/sel-ask', {
      key, selId: 'sel:qa1', question: '这里返回错误码会不会让上层当成空结果？'
    });
    const p2 = String(((fakeModel.calls[fakeModel.calls.length - 1] || {}).messages || [{}])[1].content || '');
    await R.checkAsync('CTX-01 划词追问：模型拿到该处改动的上下文（修复前只有选中几行）',
      selAsk.status === 200 && /【该处改动的上下文/.test(p2) && /ctx c/.test(p2), p2.slice(0, 400));
    await R.checkAsync('CTX-01 划词追问：选中代码与问题都在，且指令改为「可引用上下文，不要臆造」',
      /【选中的代码】/.test(p2) && /返回错误码会不会/.test(p2) && /不要臆造/.test(p2), p2.slice(0, 400));

    // 产物里要能看到 hunkContext 落盘（否则刷新/重开就丢）
    const saved = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
    await R.checkAsync('CTX-01 选区上下文已落盘（sels[selId].hunkContext 非空）',
      !!(saved.sels && saved.sels['sel:qa1'] && String(saved.sels['sel:qa1'].hunkContext || '').includes('ctx c')),
      JSON.stringify(saved.sels && saved.sels['sel:qa1'] || {}).slice(0, 200));

    // ---------- 说明卡追问：大 hunk 要标注截断 ----------
    const ask = await httpJson(inst.port, 'POST', '/api/ask', { key, hunkId, question: '这段改动有风险吗？' });
    const p3 = String(((fakeModel.calls[fakeModel.calls.length - 1] || {}).messages || [{}])[1].content || '');
    await R.checkAsync('CTX-01 说明卡追问：带 diff，并标注「共 300 行 / 前 120 行」截断',
      ask.status === 200 && /【diff】/.test(p3) && /共 300 行/.test(p3) && /前 120 行/.test(p3), p3.slice(0, 400));

    // ---------- agent 模式：必须去仓库核对 ----------
    await httpJson(inst.port, 'POST', '/api/settings', {
      agentEnabled: true, agentBridgeUrl: 'http://127.0.0.1:' + fakeBridge.port, agentScript: '', agentName: 'auto'
    });
    const before = fakeBridge.calls.length;
    const agentAsk = await httpJson(inst.port, 'POST', '/api/sel-ask', {
      key, selId: 'sel:qa1', question: '这里失败会传到哪一层？'
    });
    const sent = fakeBridge.calls[fakeBridge.calls.length - 1] || {};
    await R.checkAsync('CTX-02 agent 模式：桥接确实收到了调用（via=agent）',
      agentAsk.status === 200 && fakeBridge.calls.length > before, JSON.stringify(agentAsk.json || {}).slice(0, 200));
    await R.checkAsync('CTX-02 agent 模式：提示词硬性要求「不要只依据片段、先 Read/Grep 仓库核对」',
      /不要只依据我贴给你的片段/.test(String(sent.question || '')) &&
      /Read \/ Grep \/ git log/.test(String(sent.question || '')), String(sent.question || '').slice(0, 300));
    await R.checkAsync('CTX-02 agent 模式：要求回答里给出「依据：文件:行」',
      /依据：文件:行/.test(String(sent.question || '')), String(sent.question || '').slice(0, 300));
    await R.checkAsync('CTX-02 agent 模式：用户问题与选中代码都传给了桥接',
      /失败会传到哪一层/.test(String(sent.question || '')) && String(sent.selectionText || '').length > 0,
      JSON.stringify({ q: String(sent.question || '').slice(0, 120), sel: String(sent.selectionText || '').slice(0, 80) }));
  } catch (e) {
    const where = String((e && e.stack) || '').split('\n').slice(0, 3).join(' ⏎ ');
    await R.checkAsync('用例未抛异常', false, ((e && e.message) || String(e)) + ' @ ' + where);
  } finally {
    try { fakeModel.srv.close(); } catch (e) { /* 忽略 */ }
    try { fakeBridge.srv.close(); } catch (e) { /* 忽略 */ }
    try { if (repo) repo.rm(); } catch (e) { /* 忽略 */ }
    try { if (inst) inst.stop(); } catch (e) { /* 忽略 */ }
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
