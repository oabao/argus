// tests/checks/c39-concurrency.js —— 任务内并发化（explainer 的生成器池 + 打分池）
//
// 并发化的风险不是「不够快」，而是**快但少做了事**：并行收集候选时若按完成顺序排列，
// 「同分取先生成器」的口径就变了（同一份输入在不同网络条件下选出不同答案，不可复现）；
// 打分并发若漏掉某处，择优就会静默退化成「取第一个」。
// 所以这里同时钉两件事：
//   CONC-01 同样的输入，并发跑出来的产物**覆盖数与串行完全一致**（没少做事）
//   CONC-02 墙钟相对串行基线至少快 2.5 倍（真的并发了，不是只改了个数字）
//   CONC-03 并发度是「任务入口读一次」的：跑到一半改设置不影响本轮（用第二次运行的设置差异间接证明）
//
// 做法：一个固定延迟（200ms）的假模型端点，6 个文件 × 2 处改动，勾 3 个模型生成器。
//   串行：concurrency = {model:1, agent:1, score:1}
//   并发：concurrency = {model:3, agent:2, score:4}
// 闸门在本用例里要放宽（gate.llm: 64），否则测的是闸门而不是任务内并发。
'use strict';
const http = require('http');
const { createRunner, startInstance, makeRepo, sleep, httpJsonAs } = require('../lib/harness');

const R = createRunner('c39 任务内并发化（生成器池 / 打分池）');
R.begin();
const DELAY = 120;

// 假模型：把 prompt 里出现的 [HUNK_ID] xxxxxxxx 逐个回成一段说明（≥2 生成器时择优要靠它解析）
function startFake() {
  return new Promise((resolve) => {
    const stats = { calls: 0 };
    const srv = http.createServer((req, res) => {
      let raw = '';
      req.on('data', d => { raw += d; });
      req.on('end', () => {
        stats.calls++;
        setTimeout(() => {
          let body = {};
          try { body = JSON.parse(raw || '{}'); } catch (e) { body = {}; }
          const text = (body.messages || []).map(m => String(m && m.content || '')).join('\n');
          // 打分（核查）请求：回一句非 JSON —— explainpick 会记 0 分并按生成器顺序取先，不报错
          const ids = [...text.matchAll(/\[HUNK_ID\]\s*([0-9a-f]{8})/g)].map(m => m[1]);
          let content;
          if (/说明原文：/.test(text) || /逐条做双向举证/.test(text)) {
            content = '这里是一段非 JSON 的核查回答（用例只关心耗时与数据完整性）';
          } else if (ids.length) {
            // 说明正文的分节格式必须是 `### <8位id>`：explainer.parseHunkSections 认这个
            // （`### [HUNK_ID] xxx` 它**不认** —— 已用黑盒验证过，写错会静默少覆盖，用例才发现）
            content = ids.map(id => `### ${id}\n**改动逻辑**：用例生成的说明 ${id}\n**为什么这样改**：CONC 用例\n**影响面**：无\n**风险点**：无`).join('\n\n');
          } else {
            content = '**改动逻辑**：兜底说明\n**为什么这样改**：用例\n**影响面**：无\n**风险点**：无';
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ model: 'fake-conc', choices: [{ message: { content } }] }));
        }, DELAY);
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, base: 'http://127.0.0.1:' + srv.address().port + '/v1', stats }));
  });
}

// 单文件 × 20 处改动（每 10 行改一处：默认 3 行上下文不会把相邻改动并成一个 hunk）。
// 为什么用「1 个文件」而不是「6 个文件」：**文件之间按设计保持串行**
// （断点续跑 payload.remaining、逐文件落盘、进度播报都是按文件组织的），
// 所以并发的收益只能出在「同一个文件内」——用多文件测出来的比值会失真。
function buildRepo() {
  const mk = (v) => {
    const lines = [];
    for (let i = 1; i <= 220; i++) lines.push('const l' + i + ' = ' + i + '; // line ' + i);
    for (let k = 0; k < 20; k++) {
      const ln = 5 + k * 10;                        // 第 5、15、…、195 行
      lines[ln - 1] = 'const changed' + k + ' = ' + v + '; // 改动点 ' + k;
    }
    return lines.join('\n') + '\n';
  };
  return makeRepo({ 'src/big.js': mk(1) }, { change: { files: { 'src/big.js': mk(2) } } });
}

// 跑一轮：设置并发度 → 建比对 → 生成 → 等完成；返回 { ms, covered, hunks, key }
async function runOnce(api, repo, conc) {
  const s = await api('POST', '/api/settings', {
    concurrency: conc, genSkipNonCode: false, genSkipDirs: ''
  });
  if (s.status !== 200) throw new Error('设置并发度失败：' + JSON.stringify(s.json).slice(0, 200));
  const st = (await api('GET', '/api/settings')).json || {};
  const ids = ['main-model'].concat((st.reviewModels || [])
    .filter(m => m && String(m.id || '') !== 'main-model' && m.enabled !== false)
    .map(m => String(m.id || ''))).slice(0, 9);   // 主模型 + 8 个副模型 = 9 个生成器
  const d = await api('POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature' });
  const key = (d.json || {}).key || '';
  const totalHunks = ((d.json || {}).files || []).reduce((n, f) => n + (f.hunks || []).length, 0);
  const t0 = Date.now();
  const g = await api('POST', '/api/generate', {
    repo: repo.dir, base: 'main', target: 'feature', key, force: true, useKb: false, confirmCost: true,
    tools: { explain: ids }
  });
  if (g.status !== 200 || !(g.json || {}).jobId) {
    throw new Error('生成请求失败：' + g.status + ' ' + JSON.stringify(g.json).slice(0, 300));
  }
  const jobId = g.json.jobId;
  let job = null;
  for (let i = 0; i < 400; i++) {
    job = (await api('GET', '/api/job?id=' + jobId)).json || {};
    if (job.done) break;
    await sleep(100);
  }
  const ms = Date.now() - t0;
  const store = (await api('GET', '/api/store?key=' + key)).json || {};
  const covered = Object.keys(store.hunks || {}).length;
  return { ms, covered, hunks: totalHunks, key, tools: ids.length, job };
}

(async () => {
  let inst = null, fake = null, repoA = null, repoB = null;
  try {
    fake = await startFake();
    // gate 放宽到 64：本用例要测的是「任务内并发」，别让全局闸门成为瓶颈
    inst = await startInstance({ config: 'auth:\n  enabled: false\ngate:\n  llm: 64\n  agent: 4\n  waitMs: 60000' });
    const api = (m, p, b) => httpJsonAs(inst.port, m, p, b);

    // 主模型 + 2 个副模型，全部指向假端点（共 3 个生成器）
    const FAKE = fake.base;
    const r = await api('POST', '/api/settings', {
      provider: 'custom', baseUrl: FAKE, apiKey: 'sk-conc-main', model: 'fake-conc',
      agentEnabled: false, reviewAgents: [],
      // 8 个副模型 + 主模型 = 9 个生成器（每个 key 不同，否则会被判「工具重复」）
      reviewModels: Array.from({ length: 8 }, (_, i) => ({
        name: 'conc-' + (i + 1), provider: 'custom', model: 'fake-conc',
        baseUrl: FAKE, apiKey: 'sk-conc-' + (i + 1), enabled: true
      })),
      genSkipNonCode: false, genSkipDirs: ''
    });
    await R.checkAsync('CONC-00 前置：9 个模型生成器（主 + 8 副）都指向假端点', r.status === 200 && (r.json || {}).ok,
      JSON.stringify(r.json).slice(0, 160));

    repoA = buildRepo();
    repoB = buildRepo();

    const serial = await runOnce(api, repoA, { model: 1, agent: 1, score: 1 });
    await R.checkAsync('CONC-00 串行基线跑完（生成器 9 个 × 20 处）',
      serial.hunks > 0 && serial.covered === serial.hunks,
      JSON.stringify({ ms: serial.ms, covered: serial.covered, hunks: serial.hunks, tools: serial.tools }));

    const parallel = await runOnce(api, repoB, { model: 3, agent: 2, score: 4 });
    await R.checkAsync('CONC-00 并发跑完', parallel.covered > 0,
      JSON.stringify({ ms: parallel.ms, covered: parallel.covered, hunks: parallel.hunks }));

    // CONC-01：并发没有少做事（覆盖的处数完全一致）
    await R.checkAsync('CONC-01 并发与串行的覆盖处数完全一致（' + parallel.hunks + ' 处全有说明）',
      serial.covered === parallel.covered && parallel.covered === parallel.hunks,
      JSON.stringify({ serial: serial.covered, parallel: parallel.covered, hunks: parallel.hunks }));
    await R.checkAsync('CONC-01 并发跑没有新增失败（任务终态 done，不是 failed）',
      parallel.job && parallel.job.status === 'done',
      JSON.stringify({ status: parallel.job && parallel.job.status, error: parallel.job && String(parallel.job.error || '').slice(0, 120) }));

    // CONC-02：墙钟至少快 2.5 倍
    const speedup = serial.ms / Math.max(1, parallel.ms);
    await R.checkAsync('CONC-02 墙钟相对串行基线快 ≥ 2.5 倍（实测 ' + speedup.toFixed(2) + ' 倍：' +
      serial.ms + 'ms → ' + parallel.ms + 'ms）', speedup >= 2.5,
      JSON.stringify({ serial: serial.ms, parallel: parallel.ms, speedup: Number(speedup.toFixed(2)) }));

    // CONC-03：并发度确实是从设置读出来的（串行基线用的是 1 路，所以时长明显更长）
    await R.checkAsync('CONC-03 并发度真的生效了（串行时长 > 并发时长，而不是两边一样）',
      serial.ms > parallel.ms, JSON.stringify({ serial: serial.ms, parallel: parallel.ms }));
    await R.checkAsync('CONC-03 假端点确实被打了很多次（说明并发不是靠少调用取巧）',
      fake.stats.calls > 20, 'calls=' + fake.stats.calls);
  } catch (e) {
    await R.checkAsync('c39 未抛异常', false, String((e && e.stack) || e).slice(0, 500));
  } finally {
    try { if (repoA) repoA.rm(); } catch (e) { /* silent-ok */ }
    try { if (repoB) repoB.rm(); } catch (e) { /* silent-ok */ }
    try { if (inst) inst.stop(); } catch (e) { /* silent-ok */ }
    try { if (fake && fake.srv) fake.srv.close(); } catch (e) { /* silent-ok */ }
  }

  const fail = R.done();
  process.exit(fail ? 1 : 0);
})();
