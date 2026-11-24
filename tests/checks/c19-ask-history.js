// tests/checks/c19-ask-history.js —— 追问历史轮数可配置（settings.askHistoryMax）
//
// 需求：把 /api/ask 与 /api/sel-ask 里写死的「最近 6 轮问答」改为读 settings.askHistoryMax。
//   · 未配置 / 非法 / <1 → 回落 6；
//   · 上限 20（配置超过 20 时按 20 取）；
//   · 两条链路口径一致（不能只改一条）；
//   · prompt 结构不变：仍是【之前的问答】块，只改其中条数。
//
// 怎么验：不联网、不调真模型。假模型端点收下 /api/ask 与 /api/sel-ask 实际发出的 messages，
// 数【之前的问答】里带了几条种子问答（答-SEED-NN），据此判断「实际取了几轮历史」。
// 当前实现仍写死 6，所以「按配置取」的断言会先红；实现落地后整份转绿。
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');

const H = require('../lib/harness');
const { createRunner, startInstance, httpJson, makeRepo } = H;

const R = createRunner('追问历史轮数可配置（settings.askHistoryMax）');

// ---- 假模型端点：记录每次请求的 messages，并回一个合法的 OpenAI 形状 ----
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
        res.end(JSON.stringify({ choices: [{ message: { content: '（假模型回答）' } }] }));
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, calls }));
  });
}

// 本需求明确「先用 settings.json 配、不加 UI」，所以直接写盘，不经过 /api/settings 的字段白名单。
function settingsPath(inst) { return path.join(inst.dir, 'data', 'settings.json'); }
function setSettings(inst, patch) {
  const f = settingsPath(inst);
  let s = {};
  try { s = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { /* 首次为空 */ }
  Object.assign(s, patch);
  fs.writeFileSync(f, JSON.stringify(s, null, 2), 'utf8');
}

// 往产物里塞 n 条历史：/api/ask 读 threads[hunkId]，/api/sel-ask 读 sels[selId].thread
function seedStore(inst, key, hunkId, selId, n) {
  const f = path.join(inst.dir, 'data', 'reviews', key + '.json');
  const store = JSON.parse(fs.readFileSync(f, 'utf8'));
  const thread = Array.from({ length: n }, (_, i) => {
    const no = String(i + 1).padStart(2, '0');
    return { q: '追问-SEED-' + no, a: '答-SEED-' + no, via: 'model', at: '2026-01-01T00:00:00Z' };
  });
  store.threads = Object.assign({}, store.threads, { [hunkId]: thread });
  store.sels = Object.assign({}, store.sels, {
    [selId]: { file: 'lib/x.js', lines: '第 11 行', hunkHeader: '@@ -10,1 +10,1 @@', code: 'const v = 1;', hunkContext: '', thread }
  });
  fs.writeFileSync(f, JSON.stringify(store), 'utf8');
}

// 最近一次模型请求里的 user prompt
function lastPrompt(fake) {
  const call = fake.calls[fake.calls.length - 1] || {};
  const msgs = Array.isArray(call.messages) ? call.messages : [];
  const user = msgs.find(m => m && m.role === 'user') || {};
  return String(user.content || '');
}

// prompt 里实际带上来的历史轮次（按种子的「答-SEED-NN」标记收集）
function historyRounds(prompt) {
  const out = [];
  const re = /答-SEED-(\d+)/g;
  let m;
  while ((m = re.exec(prompt))) out.push(Number(m[1]));
  return Array.from(new Set(out)).sort((a, b) => a - b);
}

const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const body = (n) => 'const v' + n + ' = ' + n + ';\n';

(async () => {
  let inst = null, fake = null, repo = null;
  try {
    inst = await startInstance({ config: 'auth:\n  enabled: false' });
    fake = await startFakeModel();
    repo = makeRepo(
      { 'lib/x.js': Array.from({ length: 20 }, (_, i) => body(i)).join('') },
      { change: { files: { 'lib/x.js': Array.from({ length: 20 }, (_, i) => body(i === 10 ? 999 : i)).join('') } } }
    );

    const d = await httpJson(inst.port, 'POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature', full: true });
    const key = (d.json || {}).key || '';
    const hunkId = ((d.json || {}).files || []).flatMap(f => (f.hunks || []).map(h => h.id))[0] || '';
    await R.checkAsync('FEAT-00 准备：/api/diff 拿到 key 与 1 处改动（后续历史条数都在这条产物上验）',
      d.status === 200 && !!key && !!hunkId, 'key=' + key + ' hunk=' + hunkId);

    // 两条链路都走「模型直连」（agentEnabled=false），让假模型端点能抓到 prompt
    setSettings(inst, {
      provider: 'custom', baseUrl: 'http://127.0.0.1:' + fake.port,
      apiKey: 'sk-fake-123456', model: 'fake-model', agentEnabled: false
    });

    const SEL = 'sel:ask-history';
    const clearMax = () => {
      const f = settingsPath(inst);
      const s = JSON.parse(fs.readFileSync(f, 'utf8'));
      delete s.askHistoryMax;
      fs.writeFileSync(f, JSON.stringify(s, null, 2), 'utf8');
    };
    const askOnce = async (setting, n) => {
      seedStore(inst, key, hunkId, SEL, n);
      if (setting === undefined) clearMax(); else setSettings(inst, { askHistoryMax: setting });
      const r = await httpJson(inst.port, 'POST', '/api/ask', { key, hunkId, question: '这次改动有风险吗？' });
      return { r, prompt: lastPrompt(fake) };
    };
    const selAskOnce = async (setting, n) => {
      seedStore(inst, key, hunkId, SEL, n);
      if (setting === undefined) clearMax(); else setSettings(inst, { askHistoryMax: setting });
      const r = await httpJson(inst.port, 'POST', '/api/sel-ask', { key, selId: SEL, question: '这里失败会传到哪一层？' });
      return { r, prompt: lastPrompt(fake) };
    };
    const detail = (x) => 'status=' + x.r.status + ' rounds=' + JSON.stringify(historyRounds(x.prompt));

    // FEAT-01 未配置 → 6（现状行为，守住默认口径）
    let x = await askOnce(undefined, 8);
    await R.checkAsync('FEAT-01 未配置 askHistoryMax：/api/ask 回落 6 轮（8 条历史只带最近 6 条）',
      x.r.status === 200 && same(historyRounds(x.prompt), range(3, 8)), detail(x));

    // FEAT-02 配置 3 → 3（核心改动：不再写死 6）
    x = await askOnce(3, 10);
    await R.checkAsync('FEAT-02 askHistoryMax=3：/api/ask 只带最近 3 轮（写死的 6 不再生效）',
      x.r.status === 200 && same(historyRounds(x.prompt), range(8, 10)), detail(x));

    // FEAT-03 划词追问同一口径
    x = await selAskOnce(3, 10);
    await R.checkAsync('FEAT-03 askHistoryMax=3：/api/sel-ask 同样只带最近 3 轮（两条链路口径一致）',
      x.r.status === 200 && same(historyRounds(x.prompt), range(8, 10)), detail(x));

    // FEAT-04 上限 20
    x = await askOnce(50, 25);
    await R.checkAsync('FEAT-04 askHistoryMax=50：超过上限按 20 截断（25 条历史只带最近 20 条）',
      x.r.status === 200 && same(historyRounds(x.prompt), range(6, 25)), detail(x));

    // FEAT-05 边界值 20 原样生效
    x = await askOnce(20, 25);
    await R.checkAsync('FEAT-05 askHistoryMax=20：边界值按 20 生效（不被误判成非法而回落 6）',
      x.r.status === 200 && same(historyRounds(x.prompt), range(6, 25)), detail(x));

    // FEAT-06 <1 回落 6
    x = await askOnce(0, 8);
    await R.checkAsync('FEAT-06 askHistoryMax=0：小于 1 视为非法，回落 6 轮',
      x.r.status === 200 && same(historyRounds(x.prompt), range(3, 8)), detail(x));

    // FEAT-07 负数回落 6
    x = await askOnce(-3, 8);
    await R.checkAsync('FEAT-07 askHistoryMax=-3：负数视为非法，回落 6 轮',
      x.r.status === 200 && same(historyRounds(x.prompt), range(3, 8)), detail(x));

    // FEAT-08 非法类型回落 6
    x = await askOnce('abc', 8);
    await R.checkAsync('FEAT-08 askHistoryMax="abc"：非数字视为非法，回落 6 轮（不能把 prompt 拼坏）',
      x.r.status === 200 && same(historyRounds(x.prompt), range(3, 8)), detail(x));

    // FEAT-09 只改条数，prompt 结构不变；且本轮问题仍在
    x = await askOnce(2, 4);
    const p = x.prompt;
    await R.checkAsync('FEAT-09 结构调整：配置生效后【之前的问答】标题与本轮【用户问题】仍在（只改历史条数）',
      x.r.status === 200 && /【之前的问答】/.test(p) && /【用户问题】这次改动有风险吗？/.test(p) &&
      same(historyRounds(p), range(3, 4)), p.slice(0, 300));
  } catch (e) {
    const where = String((e && e.stack) || '').split('\n').slice(0, 3).join(' ⏎ ');
    await R.checkAsync('FEAT-00 用例未抛异常', false, ((e && e.message) || String(e)) + ' @ ' + where);
  } finally {
    try { fake && fake.srv.close(); } catch (e) { /* 忽略 */ }
    try { repo && repo.rm(); } catch (e) { /* 忽略 */ }
    try { inst && inst.stop(); } catch (e) { /* 忽略 */ }
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
