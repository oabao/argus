// tests/matrix/m1-shape-matrix.js —— 开关 × 数据形态矩阵（给 agent 执行）
//
// 为什么要有这个文件：历史上 4 个线上 bug（v2.15.16「勾了知识库就 32/32 全失败」、
// v2.15.18「路径带 db/ 就加载差异永远转圈」…）都是「测试只覆盖默认值」漏掉的。
// 所以这里不写「一个仓库跑一遍」，而是把**开关**（知识库 / 评审模式 / 过滤 / 取消）
// 和**数据形态**（增删改重命名 / db·lib·web 目录 / 空格路径 / 二进制 / 空文件 / 纯权限变更）
// 组成矩阵，每条用例的名字里写清组合。
//
// 每个用例都断言不出现这些「假成功」信号：
//   500 错误、未检查成功、payload is not defined、空 hunk、路径不存在的文件。
//
// 依赖：tests/lib/harness.js（隔离实例 / 临时仓库 / 断言汇总）。假模型是本地 http 服务，
// 按提示词形态回对应 JSON，所以全程不出网、不花钱。
// 运行：node tests/matrix/m1-shape-matrix.js    结尾输出「结果：N 通过，M 失败」
//
// 【v2.19 变更】用例 5d（EXP-11.6a / 11.6c）的口径改了（设置重构 T01）：
//   跳过目录改为「本次比对 + 按仓库记忆」（确认窗里选、localStorage 按 repo 分键），
//   settings.genSkipDirs / genSkipNonCode 已从设置里移除（POST 忽略、回读恒为空）。
//   为什么改：全局默认保留下来 = 隐形地少做检查，而用户永远发现不了这类漏检；
//   而「按仓库记忆」那条路径本来就跟设置无关（readSkipMem + localStorage），所以 Web 端零影响。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createRunner, startInstance, makeRepo, run, sleep } = require('../lib/harness');

// 关掉 HTTP keep-alive：node 19+ 默认复用长连接，而服务端 keepAliveTimeout 是 5s。
// 用例之间只要有一次超过 5s 的本地耗时（造 1200 文件的仓库就是这样），复用到的那条连接
// 已经被服务端关掉 → 客户端读响应时 read ECONNRESET。那是测试脚手架与空闲超时的竞态，
// 不是被测产品的行为，所以这里直接不复用连接（每请求一条，代价可忽略）。
http.globalAgent.keepAlive = false;

const R = createRunner('m1 开关 × 数据形态矩阵');

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'qa', GIT_AUTHOR_EMAIL: 'qa@t',
  GIT_COMMITTER_NAME: 'qa', GIT_COMMITTER_EMAIL: 'qa@t'
};

// 1x1 透明 PNG（67 字节）：足够让 git 判定为二进制
const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

// 形状仓库里全部改动（顺序无关；用作集合比对）
const EXPECT = [
  'a b.py',                 // 文件名含空格
  'db/og_batches.py',       // db/（v2.15.18：路径自带 b/）
  'docs/guide.md',          // 目录过滤 / 非代码文档
  'job/queue.py',           // job/（同样自带 b/）
  'lib/db/new_name.py',     // 重命名后的新路径（两侧都含 db/）
  'lib/util.py',            // lib/
  'script.sh',              // 只有权限变化（100644 → 100755）
  'src/added.py',           // 新增
  'src/deleted.py',         // 删除
  'src/empty.py',           // 空文件（0 字节）
  'static/logo.png',        // 二进制
  'web/app.js'              // web/
];

// 每类失败都要看得见的禁词（出现在进度/错误里就说明是「假成功」）
const FORBIDDEN_COMMON = ['payload is not defined', 'ReferenceError', 'TypeError', '服务器内部错误'];

function snip(r, n) {
  const s = (r && (r.text || (r.json && JSON.stringify(r.json)))) || '';
  // 折成单行：失败摘要里一条断言就是一行，别让多行响应把列表撑散
  return String(s).slice(0, n || 300).replace(/\s*\n\s*/g, ' ⏎ ');
}
function textOf(job) {
  return [(job && job.progress) || [], (job && job.error) || '', JSON.stringify((job && job.failureSummary) || {})]
    .flat().join('\n');
}
function hits(txt, words) { return words.filter(w => String(txt).includes(w)); }
const sameSet = (a, b) => a.length === b.length && JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

// ---------- 假模型（OpenAI 兼容） ----------
// 按提示词形态分派：发现=findings / 走读骨架=order|files / 填肉=nodes / 补料=knowledge / 说明=四段文本
function replyFor(text) {
  const ids = [...new Set([...String(text).matchAll(/\[HUNK_ID\]\s*([0-9a-f]{8})/g)].map(m => m[1]))];
  if (/"findings"\s*:/.test(text)) return JSON.stringify({ findings: [] });
  if (/"files"\s*:/.test(text)) {
    const files = [...String(text).matchAll(/^\[FILE\] (.+?)\s{2,}\d+ 处改动/gm)].map(m => m[1]);
    return JSON.stringify({ files, modules: [], knowledge: [] });
  }
  if (/"order"\s*:/.test(text)) return JSON.stringify({ order: ids, modules: [], knowledge: [] });
  if (/"nodes"\s*:/.test(text)) {
    const nodes = {};
    for (const id of ids) nodes[id] = { t: '改了一处逻辑', why: '按调用链顺序读到这里', m: '核心' };
    return JSON.stringify({ nodes });
  }
  if (/"knowledge"\s*:/.test(text)) return JSON.stringify({ knowledge: [], modules: [] });
  // 说明生成：按 explainer 的解析格式回四段
  return ids.map(id => `### [${id}] stub\n**改动逻辑**：把返回值改成可配置。\n` +
    '**为什么这样改**：为下一次迭代留出口。\n**影响面**：仅本文件调用方。\n**风险点**：默认值需与旧行为一致。').join('\n\n');
}

function startStubModel() {
  // seen：每次调用**把哪些文件的哪些 hunk 送进了模型**（EXP-11「说明 vs 检查同口径」的唯一硬证据）。
  // 为什么记这个而不是只比产物：产物会被后续任务覆盖，进度有环形缓冲，只有模型入参是「那一次到底送了什么」。
  const state = { delay: 0, calls: 0, seen: [] };
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', async () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch (e) { body = {}; }
      const text = (body.messages || []).map(m => String(m.content || '')).join('\n');
      state.calls++;
      const sentIds = [...new Set([...String(text).matchAll(/\[HUNK_ID\]\s*([0-9a-f]{8})/g)].map(m => m[1]))];
      const sentFiles = [...new Set([...String(text).matchAll(/文件路径：([^\n]+)/g)].map(m => m[1].trim()))];
      state.seen.push({ files: sentFiles, ids: sentIds });
      const reply = replyFor(text);
      if (state.delay) await sleep(state.delay);
      const payload = JSON.stringify({
        id: 'stub', object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }
      });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
      res.end(payload);
    });
  });
  return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve({
    port: srv.address().port, state,
    close: () => new Promise(r => {
      try { srv.closeAllConnections(); } catch (e) { /* 老 node 没有该 API */ }
      srv.close(() => r());
    })
  })));
}

// ---------- 形状仓库：一个仓库里同时放齐所有数据形态 ----------
function buildShapeRepo() {
  const base = {
    'db/og_batches.py': 'def batches():\n    return 1\n    # keep\n',
    'lib/util.py': 'def util():\n    return 1\n    # keep\n',
    'web/app.js': 'export function app() {\n  return 1;\n}\n',
    'job/queue.py': 'def queue():\n    return 1\n    # keep\n',
    'a b.py': 'def spaced():\n    return 1\n    # keep\n',
    'docs/guide.md': '# guide\n\n初始版本。\n',
    'src/deleted.py': 'def gone():\n    return 1\n    # keep\n',
    // 8 行、feature 只改 1 行 → 相似度 90%，git 才会按「重命名」输出
    'src/db/old_name.py': 'def old():\n    a = 1\n    b = 2\n    c = 3\n    d = 4\n    e = 5\n    f = 6\n    g = 7\n    return a + b + c\n',
    'script.sh': '#!/bin/sh\necho hi\n'
  };
  const repo = makeRepo(base);
  const g = (args) => {
    const r = run('git', args, { cwd: repo.dir, env: GIT_ENV });
    if (r.code !== 0) throw new Error('git ' + args.join(' ') + ' 失败：' + String(r.out).slice(0, 200));
    return r.out;
  };
  const w = (rel, content) => {
    const p = path.join(repo.dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };
  // 模式变化要能被 git 看见（否则 skipped='mode-only' 这条形态就消失了）
  g(['config', 'core.filemode', 'true']);
  g(['checkout', '-q', '-b', 'feature']);
  w('db/og_batches.py', 'def batches():\n    return 2\n    # keep\n');
  w('lib/util.py', 'def util():\n    return 2\n    # keep\n');
  w('web/app.js', 'export function app() {\n  return 2;\n}\n');
  w('job/queue.py', 'def queue():\n    return 2\n    # keep\n');
  w('a b.py', 'def spaced():\n    return 2\n    # keep\n');
  w('docs/guide.md', '# guide\n\n第二版。\n');
  w('src/added.py', 'def added():\n    return 1\n');
  w('src/empty.py', '');                                    // 空文件（0 字节）
  fs.mkdirSync(path.join(repo.dir, 'static'), { recursive: true });
  fs.writeFileSync(path.join(repo.dir, 'static/logo.png'), Buffer.from(PNG_1PX, 'base64'));
  // 重命名 + 改 1 行（两侧都含 db/）
  fs.mkdirSync(path.join(repo.dir, 'lib/db'), { recursive: true });
  g(['mv', 'src/db/old_name.py', 'lib/db/new_name.py']);
  w('lib/db/new_name.py', 'def old():\n    a = 100\n    b = 2\n    c = 3\n    d = 4\n    e = 5\n    f = 6\n    g = 7\n    return a + b + c\n');
  g(['rm', '-q', 'src/deleted.py']);
  fs.chmodSync(path.join(repo.dir, 'script.sh'), 0o755);     // 纯权限变化
  g(['add', '-A']);
  g(['commit', '-q', '-m', 'feature']);
  g(['checkout', '-q', 'main']);
  return repo;
}

// ---------- 过滤矩阵仓库（EXP-11）----------
// 为什么单独造一个仓库：形状仓库里 docs/guide.md 既是「目录命中」又是 .md（非代码命中），
// 两个开关的效果永远拆不开，只能看到「一起开跳过 2」。这里让两类命中集合**故意不重合**：
//   docs/ 下放进一个代码文件（docs/api.py，只受目录规则影响）和一个 md（docs/guide.md，两条规则都命中，
//   用于验证「同一条文件被两条规则命中只算 1 次」）；
//   非代码文件放在 docs 之外（assets/notes.txt、static/logo.png），于是「只开非代码」的效果是可见的。
// 结果：6 个文件 / 5 处改动（logo.png 是二进制，无 hunk）。
function buildFilterRepo() {
  const base = {
    'src/app.py': 'def app():\n    return 1\n    # keep\n',
    'src/util.py': 'def util():\n    return 1\n    # keep\n',
    'docs/api.py': 'def api():\n    return 1\n    # keep\n',
    'docs/guide.md': '# guide\n\n第一版。\n',
    'assets/notes.txt': 'note one\n'
  };
  const repo = makeRepo(base);
  const g = (args) => {
    const r = run('git', args, { cwd: repo.dir, env: GIT_ENV });
    if (r.code !== 0) throw new Error('git ' + args.join(' ') + ' 失败：' + String(r.out).slice(0, 200));
    return r.out;
  };
  const w = (rel, content) => {
    const p = path.join(repo.dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };
  g(['checkout', '-q', '-b', 'feature']);
  w('src/app.py', 'def app():\n    return 2\n    # keep\n');
  w('src/util.py', 'def util():\n    return 2\n    # keep\n');
  w('docs/api.py', 'def api():\n    return 2\n    # keep\n');
  w('docs/guide.md', '# guide\n\n第二版。\n');
  w('assets/notes.txt', 'note two\n');
  fs.mkdirSync(path.join(repo.dir, 'static'), { recursive: true });
  fs.writeFileSync(path.join(repo.dir, 'static/logo.png'), Buffer.from(PNG_1PX, 'base64'));
  g(['add', '-A']);
  g(['commit', '-q', '-m', 'filter']);
  g(['checkout', '-q', 'main']);
  return repo;
}

// ---------- 超大 diff 仓库（VIEW-08）：1200 个文件各改 1 行 ----------
// 造数口径：**一次** fast-import 生成两个提交（基线与改动各一套 blob），不要 1000 次 commit。
// 为什么不用 makeRepo 逐个 writeFileSync + git add：实测 1200 个文件同步落盘在本机要 12~24s
// （git 本身只要 0.2s，慢在逐个建文件），光造数就把这个用例拖成 20s+，还会让客户端的长连接
// 因为空闲过久被服务端 keep-alive 超时掐断（表现为 read ECONNRESET，与产品无关）。
// fast-import 只写对象库不写工作区（74ms）：/api/diff 与 /api/files 都只读 ref，不读工作区，
// 所以被测链路与「有工作区的仓库」完全一致。
const { execFileSync } = require('child_process');

function bigFileBody(i, ret) {
  // 12 行 / 文件：让 full=true 的正文有实际体量，又不至于把 diff 造得过大
  return 'def f' + i + '():\n    a = 1\n    b = 2\n    c = 3\n' +
    '    return ' + ret + '\n    # 尾巴 1\n    # 尾巴 2\n    # 尾巴 3\n' +
    '    # 尾巴 4\n    # 尾巴 5\n    # 尾巴 6\n    # 尾巴 7';
}
function bigFilePath(i) {
  const mod = 'mod' + String(Math.floor(i / 100)).padStart(2, '0');
  return 'src/' + mod + '/f' + String(i).padStart(4, '0') + '.py';
}
function buildBigRepo(n) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-big-'));
  const r0 = run('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  if (r0.code !== 0) throw new Error('git init 失败：' + String(r0.out).slice(0, 160));
  // marks：1..n = 基线 blob，n+1..2n = 改动后 blob，2n+1 / 2n+2 = 两个提交
  const L = [];
  for (let i = 0; i < n; i++) {
    const base = bigFileBody(i, 1), feat = bigFileBody(i, 2);
    L.push('blob', 'mark :' + (i + 1), 'data ' + Buffer.byteLength(base), base);
    L.push('blob', 'mark :' + (n + i + 1), 'data ' + Buffer.byteLength(feat), feat);
  }
  // 注意：fast-import 的 commit 里 `from` 必须写在 message（data）之后，写前面会报
  // "Expected committer but didn't get one"
  L.push('commit refs/heads/main', 'mark :' + (2 * n + 1),
    'committer qa <qa@t> 1700000000 +0800', 'data 4', 'init');
  for (let i = 0; i < n; i++) L.push('M 100644 :' + (i + 1) + ' ' + bigFilePath(i));
  L.push('commit refs/heads/feature', 'mark :' + (2 * n + 2),
    'committer qa <qa@t> 1700000001 +0800', 'data 7', 'feature', 'from :' + (2 * n + 1));
  for (let i = 0; i < n; i++) L.push('M 100644 :' + (n + i + 1) + ' ' + bigFilePath(i));
  L.push('');
  execFileSync('git', ['-C', dir, 'fast-import', '--quiet'], {
    input: L.join('\n'), maxBuffer: 64 * 1024 * 1024
  });
  return { dir, rm: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* 忽略 */ } } };
}

// ---------- 任务轮询 ----------
async function waitJob(inst, id, ms) {
  const deadline = Date.now() + (ms || 60000);
  let last = null;
  while (Date.now() < deadline) {
    const r = await inst.api('GET', '/api/job?id=' + encodeURIComponent(id));
    if (r.status !== 200) throw new Error('查询任务失败：HTTP ' + r.status + ' ' + snip(r, 200));
    last = r.json;
    if (last && last.done) return last;
    await sleep(120);
  }
  throw new Error('任务超时未结束：' + JSON.stringify((last && last.progress || []).slice(-3)));
}
async function waitUntil(inst, id, pred, ms) {
  const deadline = Date.now() + (ms || 20000);
  let last = null;
  while (Date.now() < deadline) {
    const r = await inst.api('GET', '/api/job?id=' + encodeURIComponent(id));
    if (r.status === 200) { last = r.json; if (pred(last) || (last && last.done)) return last; }
    await sleep(100);
  }
  return last;
}
async function labelOf(inst, key) {
  const r = await inst.api('GET', '/api/jobs?key=' + key);
  const jobs = (r.json && r.json.jobs) || [];
  return jobs.length ? jobs[0].label : '';
}
// 进度数组 → 纯文本（断言「播报了什么」用）
function progressText(job) { return ((job && job.progress) || []).join('\n'); }
const uniq = (arr) => [...new Set((arr || []).filter(Boolean))];
const KB = (n) => (n / 1024).toFixed(0) + 'KB';


// ---------- 主流程 ----------
(async () => {
  R.begin();
  let stub = null, repo = null, inst = null;
  let frepo = null, brepo = null, big = null;   // EXP-11 过滤矩阵仓库 / 仓库记忆第二个仓库；VIEW-08 超大 diff 仓库
  const state = { key: '', totalHunks: 0, lightFiles: [], hunkPaths: [] };

  async function step(name, fn) {
    try { await fn(); }
    catch (e) { R.check(name + '（用例异常）', false, String((e && e.message) || e).slice(0, 240)); }
  }

  // 起任务并断言「真的入队了」（needConfirm / activeJob / reused 都算没跑起来）
  async function startJob(p, body) {
    const r = await inst.api('POST', p, body);
    if (r.status !== 200) throw new Error('入队失败：HTTP ' + r.status + ' ' + snip(r, 300));
    const j = r.json || {};
    const blocked = ['needConfirm', 'activeJob', 'needKbBranch', 'needOverwriteConfirm'].filter(k => j[k]);
    if (blocked.length) throw new Error('没有真正入队（返回了 ' + blocked.join('/') + '）：' + snip(r, 300));
    if (!j.jobId) throw new Error('响应里没有 jobId：' + snip(r, 300));
    return j;
  }

  // 产物里「哪些文件的哪些 hunk 真的产出了说明」——过滤是否生效的最终证据（比只看进度文案强）
  async function storeCoverage(key) {
    const st = await inst.api('GET', '/api/store?key=' + encodeURIComponent(key));
    const hunks = (st.json && st.json.hunks) || {};
    return {
      status: st.status,
      files: uniq(Object.values(hunks).map(h => (h && h.file) || '')).sort(),
      ids: Object.keys(hunks).sort()
    };
  }

  try {
    stub = await startStubModel();
    repo = buildShapeRepo();
    inst = await startInstance();
    if (!inst) throw new Error('实例没起来');

    // ---- 0) 装配：模型指向假端点 + 加一篇知识库文档（让 useKb=true 真的检索到东西）----
    await step('0 装配', async () => {
      const baseUrl = 'http://127.0.0.1:' + stub.port;
      const s = await inst.api('POST', '/api/settings', {
        provider: 'custom', baseUrl, apiKey: 'qa-key', model: 'stub-main',
        reviewModels: [{ name: 'stub-sub', provider: 'custom', baseUrl, apiKey: 'qa-sub', model: 'stub-sub', enabled: true }],
        reviewAgents: [], agentEnabled: false, arbitratorEnabled: false
      });
      R.check('0.1 设置保存成功（主模型 + 1 个副模型都指向假端点）', s.status === 200, snip(s));
      const got = await inst.api('GET', '/api/settings');
      R.check('0.2 设置回读：主模型与副模型都在', got.status === 200 &&
        !!(got.json && got.json.model === 'stub-main') &&
        !!(got.json && (got.json.reviewModels || []).length === 1), snip(got));
      const kb = await inst.api('POST', '/api/kb/add', {
        repo: repo.dir, name: 'db 术语表',
        content: '# db/og_batches 术语\n\nog_batches 是离线批次调度表，return 表示返回批次号。\n'
      });
      R.check('0.3 知识库文档写入成功', kb.status === 200 && !!(kb.json && kb.json.ok), snip(kb));
    });

    // ======================================================================
    // 用例 3（最重要）：数据形态矩阵 —— /api/diff 的 path 必须是真的
    //   同时覆盖 v2.15.18：db/ lib/ web/ job/ 自带 b/、空格文件名、重命名、删除、二进制、空文件
    // ======================================================================
    await step('3 数据形态', async () => {
      const r = await inst.api('POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature' });
      R.check('3.0 /api/diff 不是 5xx', r.status < 500, snip(r));
      if (r.status !== 200) { R.check('3.1 /api/diff 200', false, snip(r)); return; }
      const j = r.json || {};
      state.lightFiles = j.files || [];
      state.key = j.key;
      state.totalHunks = j.totalHunks;
      const paths = state.lightFiles.map(f => f.path);

      R.check(`3.1 改动文件集合与真实仓库一致（${EXPECT.length} 个：增/删/改/重命名/二进制/空文件/权限）`,
        sameSet(paths, EXPECT), sameSet(paths, EXPECT) ? '' : { 期望: EXPECT, 实际: paths });

      const badPrefix = paths.filter(p => /^b\//.test(p));
      const badQuote = paths.filter(p => /["\\]/.test(p));
      const badSpace = paths.filter(p => /\s/.test(p) && !EXPECT.includes(p));
      R.check('3.2 路径不带 b/ 前缀、不带引号转义、不带意外空格（v2.15.18 判据）',
        !badPrefix.length && !badQuote.length && !badSpace.length, { badPrefix, badQuote, badSpace });

      const miss = paths.filter(p => run('git', ['diff', 'main...feature', '--', p], { cwd: repo.dir, env: GIT_ENV }).out.length === 0);
      R.check('3.3 每个 path 都能用 git diff -- <path> 取回内容（= 前端「加载差异」按钮的行为）',
        paths.length > 0 && miss.length === 0, { 取不回: miss });

      const emptyHunk = state.lightFiles.filter(f => (f.hunks || []).some(h => !h.id || !h.header || !(h.count > 0)));
      R.check('3.4 没有空 hunk（每个 hunk 都有 id / header / count>0）',
        emptyHunk.length === 0, emptyHunk.map(f => f.path));

      const badge = (p) => (state.lightFiles.find(f => f.path === p) || {});
      R.check('3.5 状态徽章：新增=A、删除=D、重命名=R（且 oldPath 保留）',
        badge('src/added.py').status === 'A' && badge('src/deleted.py').status === 'D' &&
        badge('lib/db/new_name.py').status === 'R' && badge('lib/db/new_name.py').oldPath === 'src/db/old_name.py',
        { added: badge('src/added.py').status, deleted: badge('src/deleted.py').status, renamed: badge('lib/db/new_name.py') });

      R.check('3.6 二进制文件标 skipped=binary（不是静默丢失）',
        badge('static/logo.png').skipped === 'binary', badge('static/logo.png'));
      R.check('3.7 空文件 / 纯权限变更标 skipped=mode-only（script.sh、src/empty.py）',
        badge('script.sh').skipped === 'mode-only' && badge('src/empty.py').skipped === 'mode-only',
        { script: badge('script.sh').skipped, empty: badge('src/empty.py').skipped });

      state.hunkPaths = state.lightFiles.filter(f => (f.hunks || []).length).map(f => f.path);
      R.check(`3.8 有 ${state.hunkPaths.length} 个文件带 hunk（含 db/lib/web/job/a b.py/重命名）`,
        state.hunkPaths.length >= 8 && state.hunkPaths.includes('a b.py') &&
        state.hunkPaths.includes('lib/db/new_name.py'), state.hunkPaths);
    });

    // ======================================================================
    // 用例 3b：/api/files 用 /api/diff 给的 path 回取 hunks（占位块不能停在「加载中…」）
    // ======================================================================
    await step('3b /api/files 回取', async () => {
      const paths = state.hunkPaths.slice(0, 40);
      R.check('3b.0 有一批 path 待回取', paths.length > 0, paths);
      const r = await inst.api('POST', '/api/files', { repo: repo.dir, base: 'main', target: 'feature', paths });
      R.check('3b.1 /api/files 不是 5xx', r.status < 500, snip(r));
      const got = (r.json && r.json.files) || {};
      const missing = paths.filter(p => !got[p] || !(got[p].hunks || []).length);
      R.check(`3b.2 ${paths.length} 个文件全部回取到 hunks（否则占位块永远「加载中…」）`,
        missing.length === 0, { 取不到: missing, 响应片段: snip(r, 200) });
      const blank = paths.filter(p => got[p] && got[p].hunks.some(h => !Array.isArray(h.lines) || h.lines.length === 0));
      R.check('3b.3 回取的 hunk 都带非空 lines（不是空 hunk 占位）', blank.length === 0, blank);
    });

    // ======================================================================
    // 用例 5：过滤（skipDirs=['docs'] + skipNonCode=true）
    //   放在前面跑：此时产物还是空的，能干净地断言 store 里没有 docs/
    // ======================================================================
    await step('5 过滤', async () => {
      const j = await startJob('/api/generate', {
        repo: repo.dir, base: 'main', target: 'feature', key: state.key,
        force: true, useKb: false, skipDirs: ['docs'], skipNonCode: true
      });
      const job = await waitJob(inst, j.jobId);
      R.check('5.0 过滤组合下说明任务正常结束（done）', job.status === 'done' && !job.error,
        { status: job.status, error: job.error, 片段: snip({ text: textOf(job) }, 300) });
      const label = await labelOf(inst, state.key);
      R.check('5.1 任务标签如实写「已跳过 2」（docs/guide.md + static/logo.png）',
        /已跳过 2/.test(label), label);
      R.check('5.2 进度里写明「按过滤规则跳过 2 个文件」',
        /按过滤规则跳过 2 个文件/.test(textOf(job)), snip({ text: textOf(job) }, 300));
      const st = await inst.api('GET', '/api/store?key=' + state.key);
      const files = Object.values((st.json && st.json.hunks) || {}).map(h => h.file);
      R.check('5.3 产物里没有 docs/guide.md（被过滤掉的文件不进入结果）',
        !files.some(f => String(f).startsWith('docs/')), [...new Set(files)]);
      R.check('5.4 产物里没有 static/logo.png（非代码文档不进入结果）',
        !files.includes('static/logo.png'), [...new Set(files)]);
      const kept = [...new Set(files)];
      R.check('5.5 未被过滤的文件照常产出说明（db/ lib/ web/ a b.py）',
        ['db/og_batches.py', 'lib/util.py', 'web/app.js', 'a b.py'].every(p => kept.includes(p)), kept);
    });

    // ======================================================================
    // 用例 1：知识库开关 useKb=false / useKb=true（v2.15.16 事故组合）
    // ======================================================================
    async function runExplain(useKb, tag) {
      const j = await startJob('/api/generate', {
        repo: repo.dir, base: 'main', target: 'feature', key: state.key,
        force: true, useKb
      });
      const job = await waitJob(inst, j.jobId);
      const txt = textOf(job);
      R.check(`1${tag}.1 说明生成 useKb=${useKb}：done 且无 error`,
        job.status === 'done' && !job.error, { status: job.status, error: job.error, 片段: snip({ text: txt }) });
      R.check(`1${tag}.2 说明生成 useKb=${useKb}：不出现假成功信号（未检查成功 / payload is not defined / TypeError）`,
        hits(txt, FORBIDDEN_COMMON).length === 0, hits(txt, FORBIDDEN_COMMON));
      R.check(`1${tag}.3 说明生成 useKb=${useKb}：没有文件级失败（生成失败 / 未产出任何说明）`,
        !/生成失败/.test(txt) && !/未产出任何说明/.test(txt), snip({ text: txt }));
      const st = await inst.api('GET', '/api/store?key=' + state.key);
      const covered = Object.keys((st.json && st.json.hunks) || {}).length;
      R.check(`1${tag}.4 说明生成 useKb=${useKb}：${state.totalHunks} 处改动全部有说明（不是部分成功）`,
        covered === state.totalHunks, { covered, total: state.totalHunks });
      if (useKb) {
        R.check('1B.5 useKb=true 时知识库真的被用到（进度出现「命中知识库」，说明 buildPrompt 走到了）',
          /命中知识库/.test(txt), snip({ text: txt }));
      }
      return job;
    }
    await step('1A 说明 useKb=false', () => runExplain(false, 'A'));
    await step('1B 说明 useKb=true', () => runExplain(true, 'B'));

    // ======================================================================
    // 用例 1c/1d + 2：发现检查 —— 知识库开关 × 评审模式
    // ======================================================================
    async function runFindings(body, tag) {
      const j = await startJob('/api/findings/generate', Object.assign({
        repo: repo.dir, base: 'main', target: 'feature', key: state.key, confirmCost: true
      }, body));
      const job = await waitJob(inst, j.jobId);
      const txt = textOf(job);
      const fs2 = job.failureSummary || {};
      R.check(`${tag}.1 检查任务 done 且无 error`, job.status === 'done' && !job.error,
        { status: job.status, error: job.error, 片段: snip({ text: txt }) });
      R.check(`${tag}.2 不出现「未检查成功」（v2.15.16 就是 32/32 全失败被显示成没问题）`,
        !/未检查成功/.test(txt), snip({ text: txt }));
      R.check(`${tag}.3 不出现 payload is not defined（v2.15.16 根因）`,
        !/payload is not defined/.test(txt), snip({ text: txt }));
      R.check(`${tag}.4 失败账目为 0（failureSummary.failed=0, unchecked=0）`,
        Number(fs2.failed) === 0 && Number(fs2.unchecked) === 0, fs2);
      R.check(`${tag}.5 每个文件都真的被检查过（进度里有一条「✓ 未发现问题」/文件）`,
        (txt.match(/✓ 未发现问题/g) || []).length >= state.hunkPaths.length,
        (txt.match(/✓ 未发现问题/g) || []).length + ' 条');
      return job;
    }
    await step('1C 检查 useKb=false', () => runFindings({ mode: 'single', useKb: false }, '1C'));
    await step('1D 检查 useKb=true', () => runFindings({ mode: 'single', useKb: true }, '1D'));
    await step('2A 检查 mode=single', () => runFindings({ mode: 'single' }, '2A'));
    await step('2B 检查 mode=parallel（主模型 + 1 个副模型）', async () => {
      await runFindings({ mode: 'parallel' }, '2B');
      const label = await labelOf(inst, state.key);
      R.check('2B.6 并行评审真的跑了 2 个评审器（标签写明「2 个评审器并行」）',
        /2 个评审器并行/.test(label), label);
    });

    // mode=agent 且本地 agent 未开启：必须是**明确报错**，不能静默成功
    await step('2C 检查 mode=agent', async () => {
      const r = await inst.api('POST', '/api/findings/generate', {
        repo: repo.dir, base: 'main', target: 'feature', key: state.key, mode: 'agent'
      });
      R.check('2C.1 mode=agent 且本地 agent 未开启：返回 400（不是 200 假成功）', r.status === 400, snip(r));
      R.check('2C.2 错误文案明确指向「本地 agent 未开启/不可用」，并给出该去哪儿开',
        !!(r.json && /本地 ?agent ?未开启|不可用/.test(r.json.error || '')) && /设置/.test((r.json || {}).error || ''),
        snip(r, 200));
      R.check('2C.3 这条路径没有入队任何任务（没有 jobId）', !(r.json && r.json.jobId), snip(r, 160));
    });

    // ======================================================================
    // 用例 4：取消 —— 慢模型 + /api/job/cancel
    // ======================================================================
    await step('4 取消', async () => {
      stub.state.delay = 900;                       // 每个文件 0.9s，才来得及点「停止」
      try {
        const j = await startJob('/api/findings/generate', {
          repo: repo.dir, base: 'main', target: 'feature', key: state.key, mode: 'single', confirmCost: true
        });
        // 等到第一个文件真的检查完（这样 failureSummary 一定已经建好，取消账目可查）
        const mid = await waitUntil(inst, j.jobId,
          (job) => (job.progress || []).some(l => /✓ 未发现问题|✗ 未检查成功/.test(String(l))), 30000);
        R.check('4.1 慢任务已经跑起来（进度里出现了第一个文件的结论）',
          !!(mid && (mid.progress || []).some(l => /✓ 未发现问题|✗ 未检查成功/.test(String(l)))),
          snip({ text: textOf(mid) }, 300));
        const c = await inst.api('POST', '/api/job/cancel', { id: j.jobId });
        R.check('4.2 /api/job/cancel 返回 200', c.status === 200 && !!(c.json && c.json.ok), snip(c));
        const job = await waitJob(inst, j.jobId, 30000);
        R.check('4.3 任务以 canceled 收尾（job.canceled=true）', job.canceled === true, { status: job.status, canceled: job.canceled });
        const fsum = job.failureSummary;
        R.check('4.4 取消时字段齐全：failureSummary 有 total / failed / unchecked 且都 ≥ 0',
          !!fsum && Number(fsum.total) >= 0 && Number(fsum.failed) >= 0 && Number(fsum.unchecked) >= 0, fsum);
        R.check('4.5 取消不能是「unchecked=0 且 failed=0」的假象（那等于宣称全部检查完了）',
          !!fsum && !(Number(fsum.unchecked) === 0 && Number(fsum.failed) === 0), fsum);
        R.check('4.6 进度里说清了「已取消 + 还剩几个文件」',
          /已取消/.test(textOf(job)) && /剩余|没检查到|未检查/.test(textOf(job)), snip({ text: textOf(job) }, 300));
      } finally {
        stub.state.delay = 0;
      }
    });

    // ======================================================================
    // 用例 6：走读旅程（最小链路收尾）—— 顺序必须覆盖全部改动，不能空
    // ======================================================================
    await step('6 走读旅程', async () => {
      const j = await startJob('/api/journey/generate', {
        repo: repo.dir, base: 'main', target: 'feature', key: state.key, confirmCost: true
      });
      const job = await waitJob(inst, j.jobId, 60000);
      const txt = textOf(job);
      R.check('6.1 旅程任务 done 且无 error', job.status === 'done' && !job.error,
        { status: job.status, error: job.error, 片段: snip({ text: txt }) });
      R.check('6.2 旅程不出现假成功/模型越界（骨架生成失败 / payload is not defined）',
        !/骨架生成失败/.test(txt) && !/payload is not defined/.test(txt), snip({ text: txt }));
      const jr = await inst.api('GET', '/api/journey?key=' + state.key);
      const order = (jr.json && jr.json.journey && jr.json.journey.order) || [];
      R.check(`6.3 旅程节点数 = 改动数（${state.totalHunks}），没有漏节点`,
        order.length === state.totalHunks, { order: order.length, total: state.totalHunks, 进度: snip({ text: txt }, 400) });
      R.check('6.4 旅程每个节点都有文案（t / why 非空）',
        // v2.24：加 order.length > 0 —— 原来是空数组 every() 恒真，
        // 6.3 报「一个节点都没有」时 6.4 照样绿，属于假绿（实测踩过）
        !!jr.json && order.length > 0 && order.every(id => {
          const n = (jr.json.journey.nodes || {})[id];
          return n && String(n.t || '').trim() && String(n.why || '').trim();
        }), order.slice(0, 3));
    });

    // ======================================================================
    // 用例 7：空 diff（两个分支完全无差异）—— 这是「合法状态」，不是错误
    //   /api/diff 必须 200 + 空列表；/api/generate 必须**明确报错**而不是静默成功或 500
    // ======================================================================
    await step('7 空 diff', async () => {
      const empty = makeRepo({ 'a.txt': 'x\n' });
      try {
        const r0 = run('git', ['branch', 'feature'], { cwd: empty.dir, env: GIT_ENV });
        R.check('7.0 造出「两分支同提交」的仓库', r0.code === 0, String(r0.out).slice(0, 120));
        const r = await inst.api('POST', '/api/diff', { repo: empty.dir, base: 'main', target: 'feature' });
        R.check('7.1 空 diff：/api/diff 返回 200（空差异是合法状态，不是 4xx/5xx）', r.status === 200, snip(r));
        const j = r.json || {};
        R.check('7.2 空 diff：files 为空数组、totalHunks=0、stats.files=0',
          Array.isArray(j.files) && j.files.length === 0 && j.totalHunks === 0 &&
          !!(j.stats && j.stats.files === 0), { files: j.files, totalHunks: j.totalHunks, stats: j.stats });
        R.check('7.3 空 diff：key 照常返回（前端能建立这次比对的上下文）',
          /^[0-9a-f]{16}$/.test(String(j.key || '')), j.key);
        const g = await inst.api('POST', '/api/generate', {
          repo: empty.dir, base: 'main', target: 'feature', key: j.key, force: true
        });
        R.check('7.4 空 diff：/api/generate 明确报错（不是 500、也不是假成功入队）',
          g.status === 400 && !(g.json && g.json.jobId), snip(g));
        R.check('7.5 空 diff：错误文案说清「两个分支没有代码差异」',
          !!(g.json && /没有代码差异/.test(g.json.error || '')), snip(g, 200));
      } finally {
        empty.rm();
      }
    });

    // ======================================================================
    // 用例 8：三种「边角形态」共处一仓 —— 纯重命名（无内容改动）/ 超长单行 / CRLF
    //   纯重命名没有 hunk（只有 rename from/to），最容易被解析器丢掉 path；
    //   超长单行与 CRLF 是 diff 文本层面的边界，不能因解析而丢 hunk 或污染 path。
    // ======================================================================
    await step('8 重命名/超长行/CRLF', async () => {
      const LONG = 'A'.repeat(200000);                 // 单行 200k 字符
      const edge = makeRepo({
        'src/web/old_name.js': 'export const a = 1;\nexport const b = 2;\n',
        'lib/long_line.py': 'x = 1\n',
        'web/crlf.js': 'const a = 1;\nconst b = 2;\n'
      });
      try {
        const g = (args) => {
          const r = run('git', args, { cwd: edge.dir, env: GIT_ENV });
          if (r.code !== 0) throw new Error('git ' + args.join(' ') + '：' + String(r.out).slice(0, 160));
          return r.out;
        };
        const w = (rel, content) => {
          const p = path.join(edge.dir, rel);
          fs.mkdirSync(path.dirname(p), { recursive: true });
          fs.writeFileSync(p, content);
        };
        g(['checkout', '-q', '-b', 'feature']);
        // 1) 纯重命名：内容一字不改 → git 只给 similarity 100% + rename from/to，没有任何 hunk
        fs.mkdirSync(path.join(edge.dir, 'lib/web'), { recursive: true });
        g(['mv', 'src/web/old_name.js', 'lib/web/new_name.js']);
        // 2) 超长单行（改一行）
        w('lib/long_line.py', 'x = 2\ny = "' + LONG + '"\n');
        // 3) CRLF 换行
        w('web/crlf.js', 'const a = 1;\r\nconst b = 2;\r\nconst c = 3;\r\n');
        g(['add', '-A']);
        g(['commit', '-q', '-m', 'edge']);
        g(['checkout', '-q', 'main']);

        const WANT = ['lib/web/new_name.js', 'lib/long_line.py', 'web/crlf.js'];
        const r = await inst.api('POST', '/api/diff', { repo: edge.dir, base: 'main', target: 'feature' });
        R.check('8.1 边角形态：/api/diff 不是 5xx', r.status < 500, snip(r));
        const files = (r.json && r.json.files) || [];
        const paths = files.map(f => f.path);
        R.check('8.2 边角形态：三条路径都解析成真实路径（纯重命名不丢 path）',
          sameSet(paths, WANT), { 期望: WANT, 实际: paths });

        const byPath = {};
        for (const f of files) byPath[f.path] = f;
        const ren = byPath['lib/web/new_name.js'] || {};
        R.check('8.3 纯重命名（内容未改）：status=R、oldPath 保留、且无 hunk → skipped=mode-only',
          ren.status === 'R' && ren.oldPath === 'src/web/old_name.js' &&
          (ren.hunks || []).length === 0 && ren.skipped === 'mode-only',
          { status: ren.status, oldPath: ren.oldPath, hunks: (ren.hunks || []).length, skipped: ren.skipped });

        const miss = WANT.filter(p => run('git', ['diff', 'main...feature', '--', p], { cwd: edge.dir, env: GIT_ENV }).out.length === 0);
        R.check('8.4 边角形态：三条路径都能 git diff -- <path> 取回（纯重命名也算有 diff）',
          miss.length === 0, miss);

        const longF = byPath['lib/long_line.py'] || {};
        const crlfF = byPath['web/crlf.js'] || {};
        R.check('8.5 超长单行（200k 字符）：hunk 没被丢掉',
          (longF.hunks || []).length >= 1, { hunks: (longF.hunks || []).length });
        R.check('8.6 CRLF 文件：hunk 没被丢掉',
          (crlfF.hunks || []).length >= 1, { hunks: (crlfF.hunks || []).length });

        const back = await inst.api('POST', '/api/files', {
          repo: edge.dir, base: 'main', target: 'feature', paths: ['lib/long_line.py', 'web/crlf.js']
        });
        const got = (back.json && back.json.files) || {};
        const longOk = !!(got['lib/long_line.py'] && (got['lib/long_line.py'].hunks || []).length &&
          got['lib/long_line.py'].hunks.some(h => (h.lines || []).some(l => l.length > 100000)));
        const crlfOk = !!(got['web/crlf.js'] && (got['web/crlf.js'].hunks || []).length &&
          got['web/crlf.js'].hunks.some(h => (h.lines || []).some(l => l.startsWith('+'))));
        R.check('8.7 超长单行回取到 /api/files 时内容完整（>100k 字符的行还在）', longOk, snip(back, 200));
        R.check('8.8 CRLF 文件回取到 /api/files 时仍是合法 hunk（行以 + 开头）', crlfOk, snip(back, 200));
      } finally {
        edge.rm();
      }
    });

    // ======================================================================
    // 用例 5b（EXP-11，P0）：文件过滤对照矩阵 —— 两个开关**各自单独开** / 一起开
    //   现状只有「skipDirs=['docs'] + skipNonCode=true 一起开」一条，单开关失效时看不出来
    //   （比如 skipNonCode 根本没接上，一起开时也会因为目录规则跳过 docs/ 而看起来正常）。
    //   每个场景都断言到具体证据：任务标签（api 层口径）、进度播报（引擎层口径）、产物覆盖（最终结果）。
    // ======================================================================
    const FILTER_TOTAL_FILES = 6;   // src/app.py src/util.py docs/api.py docs/guide.md assets/notes.txt static/logo.png
    const FILTER_TOTAL_HUNKS = 5;   // logo.png 是二进制，没有 hunk
    const ALL_HUNK_FILES = ['assets/notes.txt', 'docs/api.py', 'docs/guide.md', 'src/app.py', 'src/util.py'];
    const FILTER_CASES = [
      {
        tag: '1', name: '都不开（skipDirs=[] + skipNonCode=false）',
        body: { skipDirs: [], skipNonCode: false },
        labelFiles: FILTER_TOTAL_FILES, skipped: 0, note: '', binaryNote: true,
        kept: ALL_HUNK_FILES
      },
      {
        tag: '2', name: "只开 skipDirs=['docs']",
        body: { skipDirs: ['docs'], skipNonCode: false },
        labelFiles: 4, skipped: 2,
        note: '按过滤规则跳过 2 个文件（目录过滤 2 个）', binaryNote: true,
        kept: ['assets/notes.txt', 'src/app.py', 'src/util.py']
      },
      {
        tag: '3', name: '只开 skipNonCode=true',
        body: { skipDirs: [], skipNonCode: true },
        labelFiles: 3, skipped: 3,
        note: '按过滤规则跳过 3 个文件（非代码文档 3 个）', binaryNote: false,
        kept: ['docs/api.py', 'src/app.py', 'src/util.py']
      },
      {
        tag: '4', name: '两个都开（skipDirs=[docs] + skipNonCode=true）',
        body: { skipDirs: ['docs'], skipNonCode: true },
        labelFiles: 2, skipped: 4,
        note: '按过滤规则跳过 4 个文件（目录过滤 2 个、非代码文档 2 个）', binaryNote: false,
        kept: ['src/app.py', 'src/util.py']
      }
    ];

    await step('5b EXP-11 过滤矩阵', async () => {
      frepo = buildFilterRepo();
      const r = await inst.api('POST', '/api/diff', { repo: frepo.dir, base: 'main', target: 'feature' });
      R.check('EXP-11.0 过滤矩阵仓库建立比对：6 个改动文件 / 5 处改动（docs/api.py、docs/guide.md 两种规则各命中一个）',
        r.status === 200 && ((r.json || {}).files || []).length === FILTER_TOTAL_FILES &&
        (r.json || {}).totalHunks === FILTER_TOTAL_HUNKS,
        { status: r.status, files: ((r.json || {}).files || []).length, totalHunks: (r.json || {}).totalHunks });
      frepo.key = (r.json || {}).key;
      if (r.status !== 200) throw new Error('过滤矩阵仓库建立比对失败：HTTP ' + r.status + ' ' + snip(r, 200));

      for (const c of FILTER_CASES) {
        await step('5b.' + c.tag + ' 过滤：' + c.name, async () => {
          // 每个场景前清空产物：否则上一场景的说明会留在 store 里，产物集合断言就成了假绿
          await inst.api('POST', '/api/store/clear', { key: frepo.key });
          const j = await startJob('/api/generate', Object.assign({
            repo: frepo.dir, base: 'main', target: 'feature', key: frepo.key, force: true, useKb: false
          }, c.body));
          const job = await waitJob(inst, j.jobId);
          const txt = progressText(job);
          const label = await labelOf(inst, frepo.key);
          const cov = await storeCoverage(frepo.key);

          R.check(`EXP-11.${c.tag}a 过滤[${c.name}]：说明任务 done、无 error、无假成功信号`,
            job.status === 'done' && !job.error && hits(txt, FORBIDDEN_COMMON).length === 0,
            { status: job.status, error: job.error, 片段: snip({ text: txt }, 300) });

          // api 层口径（估算/标签用的文件集）：过滤后的文件数 + 跳过数
          const wantLabel = 'AI 说明：' + c.labelFiles + ' 个文件';
          R.check(`EXP-11.${c.tag}b 过滤[${c.name}]：任务标签「${wantLabel}」+「${c.skipped ? '已跳过 ' + c.skipped : '无已跳过'}」`,
            label.includes(wantLabel) && (c.skipped ? label.includes('已跳过 ' + c.skipped + '）') : !/已跳过/.test(label)),
            label);

          // 引擎层口径：进度里的跳过播报。N 必须是「被规则跳过的文件数」，不是总文件数
          R.check(`EXP-11.${c.tag}c 过滤[${c.name}]：进度播报「${c.note || '（不该有按过滤规则跳过）'}」`,
            c.note ? txt.includes(c.note) : !/按过滤规则跳过/.test(txt), snip({ text: txt }, 400));

          // 二进制兜底播报：logo.png 被目录规则留下时才算「二进制跳过」；被非代码规则吃掉时不能重复计一次
          R.check(`EXP-11.${c.tag}d 过滤[${c.name}]：二进制兜底播报${c.binaryNote ? '出现 1 次（logo.png 未被过滤规则吃掉）' : '不出现（logo.png 已计入非代码跳过，不重复计数）'}`,
            c.binaryNote
              ? /跳过 1 个二进制\/纯模式变更文件/.test(txt)
              : !/二进制\/纯模式变更文件/.test(txt),
            snip({ text: txt }, 400));

          // 最终结果：产物覆盖的文件集合必须与过滤结果**完全相等**（不是数量相等）
          R.check(`EXP-11.${c.tag}e 过滤[${c.name}]：产物文件集合与过滤结果完全一致`,
            sameSet(cov.files, c.kept), { 期望: c.kept, 实际: cov.files });

          R.check(`EXP-11.${c.tag}f 过滤[${c.name}]：产物覆盖 ${c.kept.length} 处改动（每处都有说明，不漏不多）`,
            cov.ids.length === c.kept.length, { covered: cov.ids.length, 期望: c.kept.length });
        });
      }

      // 单开关对照的关键判据：另一个开关确实**没生效**
      await step('5b.5 单开关互不干扰', async () => {
        const onlyDirs = FILTER_CASES[1], onlyNc = FILTER_CASES[2];
        R.check('EXP-11.2g 只开 skipDirs 时非代码规则确实没开：docs 之外的 assets/notes.txt 仍在产物里',
          onlyDirs.kept.includes('assets/notes.txt'), onlyDirs.kept);
        R.check('EXP-11.3g 只开 skipNonCode 时目录规则确实没开：docs/ 下的**代码**文件 docs/api.py 仍在产物里',
          onlyNc.kept.includes('docs/api.py'), onlyNc.kept);
        R.check('EXP-11.3h 只开 skipNonCode 时 .md 也算非代码（NON_CODE_RE 含 md）：docs/guide.md 被跳过',
          !onlyNc.kept.includes('docs/guide.md') && onlyNc.note.includes('非代码文档 3 个'), onlyNc.note);
        R.check('EXP-11.4g 两条规则同时命中同一文件（docs/guide.md）只算 1 次：N=4（目录 2 + 非代码 2），不是 5',
          FILTER_CASES[3].skipped === 4 && FILTER_CASES[3].note.includes('目录过滤 2 个、非代码文档 2 个'),
          FILTER_CASES[3].note);
        R.check('EXP-11.4h 并集口径：只开目录 2 + 只开非代码 3 - 重叠 1 = 两个都开 4（三种组合互相不矛盾）',
          FILTER_CASES[1].skipped + FILTER_CASES[2].skipped - 1 === FILTER_CASES[3].skipped,
          { 只目录: FILTER_CASES[1].skipped, 只非代码: FILTER_CASES[2].skipped, 都开: FILTER_CASES[3].skipped });
      });
    });

    // ======================================================================
    // 用例 5c（EXP-11 后半）：**同口径** —— 同一次比对里「AI 说明」与「运行 AI 检查」
    //   必须用同一份过滤结果。断言方式：把两侧真正送进模型的 hunk 集合拿出来逐一比对
    //   （只比数量会漏掉「数量相同但内容不同」这种最坏的串口径），再比跳过播报与失败账目。
    // ======================================================================
    await step('5c EXP-11 说明与检查同口径', async () => {
      const skipBody = { skipDirs: ['docs'], skipNonCode: true };
      const SHARED = { repo: frepo.dir, base: 'main', target: 'feature', key: frepo.key };

      await inst.api('POST', '/api/store/clear', { key: frepo.key });
      const mark1 = stub.state.seen.length;
      const j1 = await startJob('/api/generate', Object.assign({ force: true, useKb: false }, SHARED, skipBody));
      const job1 = await waitJob(inst, j1.jobId);
      const seen1 = stub.state.seen.slice(mark1);
      const label1 = await labelOf(inst, frepo.key);
      const cov1 = await storeCoverage(frepo.key);
      const txt1 = progressText(job1);

      const mark2 = stub.state.seen.length;
      const j2 = await startJob('/api/findings/generate', Object.assign({ mode: 'single', confirmCost: true }, SHARED, skipBody));
      const job2 = await waitJob(inst, j2.jobId);
      const seen2 = stub.state.seen.slice(mark2);
      const label2 = await labelOf(inst, frepo.key);
      const txt2 = progressText(job2);

      const files1 = uniq(seen1.flatMap(s => s.files)).sort();
      const files2 = uniq(seen2.flatMap(s => s.files)).sort();
      const ids1 = uniq(seen1.flatMap(s => s.ids)).sort();
      const ids2 = uniq(seen2.flatMap(s => s.ids)).sort();
      const fs2 = job2.failureSummary || {};

      R.check('EXP-11.5a 同口径：说明侧与检查侧送进模型的**文件集合完全相等**（不是数量相等）',
        files1.length > 0 && sameSet(files1, files2), { 说明侧: files1, 检查侧: files2 });
      R.check('EXP-11.5b 同口径：说明侧与检查侧送进模型的 **hunk 集合完全相等**',
        ids1.length > 0 && sameSet(ids1, ids2), { 说明侧: ids1.length + ' 处 ' + JSON.stringify(ids1), 检查侧: ids2.length + ' 处 ' + JSON.stringify(ids2) });
      R.check('EXP-11.5c 同口径：送进模型的 hunk 集合 = 说明产物覆盖的 hunk 集合（说明侧没有偷偷多生成）',
        sameSet(ids1, cov1.ids), { 模型入参: ids1.length, 产物: cov1.ids.length });
      R.check('EXP-11.5d 同口径：被过滤的文件一次都没送进模型（docs/ 与 assets/notes.txt 都不在模型入参里）',
        !files1.some(p => p.startsWith('docs/') || p === 'assets/notes.txt') &&
        !files2.some(p => p.startsWith('docs/') || p === 'assets/notes.txt'),
        { 说明侧: files1, 检查侧: files2 });

      // 跳过播报：两侧必须一字不差（同一份过滤结果 → 同一句播报）
      const noteRe = /按过滤规则跳过\s*\d+\s*个文件（[^）]*）/;
      const note1 = (txt1.match(noteRe) || [''])[0];
      const note2 = (txt2.match(noteRe) || [''])[0];
      R.check('EXP-11.5e 同口径：两侧「按过滤规则跳过 N 个文件（…）」播报一字不差',
        !!note1 && note1 === note2, { 说明侧: note1, 检查侧: note2 });
      R.check('EXP-11.5f 同口径：两侧任务标签里的「已跳过 N」一致',
        /已跳过 4/.test(label1) && /已跳过 4/.test(label2), { 说明侧: label1, 检查侧: label2 });
      R.check('EXP-11.5g 同口径：检查侧的失败账目与过滤后的文件数对齐（total=2 / failed=0 / unchecked=0）',
        Number(fs2.total) === files2.length && Number(fs2.failed) === 0 && Number(fs2.unchecked) === 0, fs2);
      R.check('EXP-11.5h 同口径：检查侧每个文件都真的检查过（✓ 未发现问题 条数 = 过滤后文件数）',
        (txt2.match(/✓ 未发现问题/g) || []).length === files2.length,
        { 打勾条数: (txt2.match(/✓ 未发现问题/g) || []).length, 文件数: files2.length });
    });

    // ======================================================================
    // 用例 5d（EXP-11 后半）：过滤按**仓库记忆** —— A 仓库的过滤不能串到 B 仓库。
    //   口径说明：per-repo 记忆在浏览器侧（localStorage 'crv_skipdirs:<repo>'，见 app/public/app.js），
    //   服务端只有「设置 → 其他」里的全局默认（genSkipDirs / genSkipNonCode）。
    //   所以这里测三件事：① 一次性过滤不回写全局默认；② B 仓库的产物不受 A 的选择影响；
    //   ③ 切回 A 时过滤仍然生效（可重复）；再用静态断言守住「记忆键必须按仓库分」。
    // ======================================================================
    await step('5d EXP-11 过滤按仓库记忆', async () => {
      const setDef = await inst.api('POST', '/api/settings', { genSkipDirs: 'docs', genSkipNonCode: false });
      const readDef = await inst.api('GET', '/api/settings');
      // v2.19（T01 设置重构）：全局默认过滤已从设置里删除（口径改为「本次比对」+ 按仓库记忆），
      // POST 这两个字段必须被忽略 —— 保留它的失败模式是「隐形地少做事」，用户永远发现不了。
      R.check('EXP-11.6a 全局默认过滤已从设置移除：POST genSkipDirs 被忽略，回读恒为空',
        setDef.status === 200 && (readDef.json || {}).genSkipDirs === '' &&
        (readDef.json || {}).genSkipNonCode === false,
        { status: setDef.status, genSkipDirs: (readDef.json || {}).genSkipDirs, genSkipNonCode: (readDef.json || {}).genSkipNonCode });

      // A 仓库：本次显式选「跳过 assets 目录 + 跳过非代码」——显式值必须压过设置默认（docs）
      const A_BODY = { skipDirs: ['assets'], skipNonCode: true };
      await inst.api('POST', '/api/store/clear', { key: frepo.key });
      const ja = await startJob('/api/generate', Object.assign({
        repo: frepo.dir, base: 'main', target: 'feature', key: frepo.key, force: true, useKb: false
      }, A_BODY));
      const jobA = await waitJob(inst, ja.jobId);
      const labelA = await labelOf(inst, frepo.key);
      const covA = await storeCoverage(frepo.key);
      const txtA = progressText(jobA);

      R.check('EXP-11.6b A 仓库显式过滤生效且压过设置默认：跳过 3 个（assets 目录 1 + 非代码 2），docs/api.py 仍被处理',
        labelA.includes('AI 说明：3 个文件') && labelA.includes('已跳过 3') &&
        txtA.includes('按过滤规则跳过 3 个文件（目录过滤 1 个、非代码文档 2 个）') &&
        covA.files.includes('docs/api.py'),
        { label: labelA, 片段: snip({ text: txtA }, 240), 产物: covA.files });

      const afterA = await inst.api('GET', '/api/settings');
      R.check('EXP-11.6c A 仓库的一次性过滤没有回写设置（全局默认过滤已删除，恒为空）',
        (afterA.json || {}).genSkipDirs === '' && (afterA.json || {}).genSkipNonCode === false,
        { genSkipDirs: (afterA.json || {}).genSkipDirs, genSkipNonCode: (afterA.json || {}).genSkipNonCode });

      // B 仓库（同形状、不同目录 = 另一条评审）：显式不过滤 → 一个文件都不能被 A 的选择带走
      brepo = buildFilterRepo();
      const bd = await inst.api('POST', '/api/diff', { repo: brepo.dir, base: 'main', target: 'feature' });
      const bkey = (bd.json || {}).key;
      R.check('EXP-11.6d B 仓库建立比对成功（换仓库后 key 不同 = 独立评审）',
        bd.status === 200 && !!bkey && bkey !== frepo.key, { status: bd.status, bkey, akey: frepo.key });
      const jb = await startJob('/api/generate', {
        repo: brepo.dir, base: 'main', target: 'feature', key: bkey, force: true, useKb: false,
        skipDirs: [], skipNonCode: false
      });
      const jobB = await waitJob(inst, jb.jobId);
      const labelB = await labelOf(inst, bkey);
      const covB = await storeCoverage(bkey);
      const txtB = progressText(jobB);
      R.check('EXP-11.6e B 仓库的过滤设置没被 A 串：显式不过滤 → 标签无「已跳过」、进度无「按过滤规则跳过」',
        labelB.includes('AI 说明：6 个文件') && !/已跳过/.test(labelB) && !/按过滤规则跳过/.test(txtB),
        { label: labelB, 片段: snip({ text: txtB }, 240) });
      R.check('EXP-11.6f B 仓库产物包含全部 5 处改动（docs/guide.md、assets/notes.txt 都在，A 的过滤没带过来）',
        sameSet(covB.files, ALL_HUNK_FILES), { 期望: ALL_HUNK_FILES, 实际: covB.files });

      // 切回 A：同一份显式过滤仍然生效，且结果与第一次完全一致（记忆不会被 B 覆盖）
      await inst.api('POST', '/api/store/clear', { key: frepo.key });
      const ja2 = await startJob('/api/generate', Object.assign({
        repo: frepo.dir, base: 'main', target: 'feature', key: frepo.key, force: true, useKb: false
      }, A_BODY));
      const jobA2 = await waitJob(inst, ja2.jobId);
      const labelA2 = await labelOf(inst, frepo.key);
      const covA2 = await storeCoverage(frepo.key);
      R.check('EXP-11.6g 切回 A 仍然生效：标签与跳过播报和第一次完全一致',
        labelA2 === labelA && progressText(jobA2).includes('按过滤规则跳过 3 个文件（目录过滤 1 个、非代码文档 2 个）'),
        { 第一次: labelA, 第二次: labelA2 });
      R.check('EXP-11.6h 切回 A 的产物与第一次逐文件一致（A 的过滤没被 B 的不过滤覆盖）',
        sameSet(covA2.files, covA.files) && sameSet(covA2.ids, covA.ids),
        { 第一次: covA.files, 第二次: covA2.files });

      // 静态守卫：浏览器侧的「仓库记忆」必须按 repo 分键；改成全局单键就会真的「串仓库」
      let uiSrc = '';
      try { uiSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'app/public/app.js'), 'utf8'); } catch (e) { uiSrc = ''; }
      R.check("EXP-11.6i 仓库记忆按仓库分键（app/public/app.js: 'crv_skipdirs:' + repo），不是全局单键",
        /function skipMemKey\(repo\)\s*\{\s*return 'crv_skipdirs:'\s*\+\s*String\(repo/.test(uiSrc) &&
        /readSkipMem\(state\.repo\)/.test(uiSrc),
        uiSrc ? snip(uiSrc.match(/function skipMemKey[\s\S]{0,120}/) || ['']) : '读不到 app/public/app.js');

      // 复位：别让默认过滤值影响后面的用例
      const reset = await inst.api('POST', '/api/settings', { genSkipDirs: '', genSkipNonCode: false });
      const afterReset = await inst.api('GET', '/api/settings');
      R.check('EXP-11.6j 复位默认过滤值（genSkipDirs 清空）成功',
        reset.status === 200 && (afterReset.json || {}).genSkipDirs === '',
        { genSkipDirs: (afterReset.json || {}).genSkipDirs });
    });

    // ======================================================================
    // 用例 8b（VIEW-08，P1）：超大 diff 不卡 —— 1200 个文件的改动
    //   三条链路都要压：①首屏（full=false，只回锚点+计数）；②全量（full=true，内容齐全）；
    //   ③单文件懒加载（/api/files 只回该文件）。计数必须两处一致，不能首屏说 1200、全量说别的。
    // ======================================================================
    await step('8b VIEW-08 超大 diff', async () => {
      const N = 1200;
      const tBuild = Date.now();
      big = buildBigRepo(N);
      const msBuild = Date.now() - tBuild;

      const t0 = Date.now();
      const lite = await inst.api('POST', '/api/diff', { repo: big.dir, base: 'main', target: 'feature' });
      const msLite = Date.now() - t0;
      const bytesLite = Buffer.byteLength(lite.text || '');
      const lj = lite.json || {};
      const liteFiles = lj.files || [];

      R.check(`VIEW-08.0 造出 ${N} 个文件的改动仓库（一次 fast-import 两个提交，耗时 ${msBuild}ms）`,
        lite.status === 200 && liteFiles.length === N, { status: lite.status, files: liteFiles.length });

      R.check(`VIEW-08.1a 首屏 /api/diff?full=false 是「锚点 + 计数」形态：light=true、不回 diff 正文`,
        lj.light === true && !/"diffText"/.test(lite.text || '') && !/"lines"/.test(lite.text || ''),
        { light: lj.light, 含diffText: /"diffText"/.test(lite.text || ''), 含lines: /"lines"/.test(lite.text || '') });

      R.check(`VIEW-08.1b 首屏计数正确：totalHunks=${N} / stats.files=${N} / stats.hunks=${N}`,
        lj.totalHunks === N && (lj.stats || {}).files === N && (lj.stats || {}).hunks === N,
        { totalHunks: lj.totalHunks, stats: lj.stats });

      R.check(`VIEW-08.1c 首屏仍回全部 ${N} 个文件条目（前端要渲染完整文件树，省掉的是正文不是条目）`,
        liteFiles.length === N, liteFiles.length);

      R.check(`VIEW-08.1d 首屏每个 hunk 只有 id/header/count（${liteFiles[0] && (liteFiles[0].hunks || []).length} 处/文件），没有空 hunk`,
        liteFiles.every(f => (f.hunks || []).length > 0 &&
          f.hunks.every(h => h.id && h.header && h.count > 0 && h.lines === undefined && h.diffText === undefined)),
        (liteFiles[0] || {}).hunks);

      R.check(`VIEW-08.1e 首屏响应体 ${KB(bytesLite)} < 2048KB（实测，宽松上限）`,
        bytesLite < 2048 * 1024, KB(bytesLite));

      R.check(`VIEW-08.1f 首屏耗时 ${msLite}ms < 3000ms（${N} 个文件，含 git diff + 解析 + 落盘）`,
        msLite < 3000, msLite + 'ms');

      // ② 全量：内容齐全，且计数与首屏不打架
      const t1 = Date.now();
      const full = await inst.api('POST', '/api/diff', { repo: big.dir, base: 'main', target: 'feature', full: true });
      const msFull = Date.now() - t1;
      const bytesFull = Buffer.byteLength(full.text || '');
      const fj = full.json || {};
      const fullFiles = fj.files || [];

      R.check(`VIEW-08.2a /api/diff?full=true 拿到全部 ${N} 个文件（不是首屏那份轻量视图）`,
        full.status === 200 && fj.light === false && fullFiles.length === N,
        { status: full.status, light: fj.light, files: fullFiles.length });

      R.check('VIEW-08.2b 全量与首屏的计数一致（totalHunks / stats.files / stats.hunks 三处都不打架）',
        fj.totalHunks === lj.totalHunks && (fj.stats || {}).files === (lj.stats || {}).files &&
        (fj.stats || {}).hunks === (lj.stats || {}).hunks,
        { 首屏: { totalHunks: lj.totalHunks, stats: lj.stats }, 全量: { totalHunks: fj.totalHunks, stats: fj.stats } });

      R.check(`VIEW-08.2c 全量真的带正文（含 diffText / lines），响应体 ${KB(bytesFull)} > 首屏 ${KB(bytesLite)}`,
        /"diffText"/.test(full.text || '') && /"lines"/.test(full.text || '') && bytesFull > bytesLite,
        { full: KB(bytesFull), lite: KB(bytesLite) });

      R.check(`VIEW-08.2d 全量 ${N} 个文件每一处都有 hunk（没有因超大而丢文件/丢 hunk）`,
        fullFiles.length === N && fullFiles.every(f => (f.hunks || []).length === 1) &&
        fullFiles.reduce((s, f) => s + (f.hunks || []).length, 0) === N,
        { files: fullFiles.length, hunks: fullFiles.reduce((s, f) => s + (f.hunks || []).length, 0) });

      // ③ 单文件懒加载：1000+ 文件时也必须只回这一个文件
      const target = 'src/mod03/f0345.py';
      R.check('VIEW-08.3a 懒加载目标就是首屏给的路径（首屏 path 可直接用于 /api/files，无 b/ 前缀/转义）',
        liteFiles.some(f => f.path === target), { 首屏前三条: liteFiles.slice(0, 3).map(f => f.path) });

      const t2 = Date.now();
      const one = await inst.api('POST', '/api/files', {
        repo: big.dir, base: 'main', target: 'feature', paths: [target]
      });
      const msOne = Date.now() - t2;
      const bytesOne = Buffer.byteLength(one.text || '');
      const oneFiles = (one.json && one.json.files) || {};
      const keys = Object.keys(oneFiles);

      R.check(`VIEW-08.3b 懒加载单文件：200 且只回这一个文件（keys=${keys.length}）`,
        one.status === 200 && keys.length === 1 && keys[0] === target, { status: one.status, keys });

      R.check('VIEW-08.3c 懒加载回的是**该文件**的内容（hunk 有非空 lines，且是本文件改的那一行）',
        !!oneFiles[target] && (oneFiles[target].hunks || []).length === 1 &&
        (oneFiles[target].hunks[0].lines || []).some(l => l === '+    return 2'),
        snip(one, 300));

      const seenPaths = uniq((one.text || '').match(/src\/mod\d\d\/f\d{4}\.py/g) || []);
      R.check(`VIEW-08.3d 懒加载响应体 ${KB(bytesOne)} 只含该文件（响应里出现过的仓库路径只有 1 个），远小于全量 ${KB(bytesFull)} 与首屏 ${KB(bytesLite)}`,
        seenPaths.length === 1 && seenPaths[0] === target && bytesOne < bytesFull / 10 && bytesOne < 32 * 1024,
        { 出现过的路径: seenPaths, one: bytesOne, full: bytesFull, lite: bytesLite });

      R.check(`VIEW-08.3e 懒加载耗时 ${msOne}ms < 1000ms（单文件不该为 1000+ 文件付代价）`,
        msOne < 1000, msOne + 'ms');

      // 一次要 1000+ 个文件 = 把「懒加载」变回「全量加载」，接口必须挡在前面对（400 而不是硬扛）
      const over = await inst.api('POST', '/api/files', {
        repo: big.dir, base: 'main', target: 'feature', paths: liteFiles.slice(0, 41).map(f => f.path)
      });
      R.check('VIEW-08.3f 一次请求 41 个文件被明确拒绝（400「一次最多加载 40 个文件」），不会悄悄扛下 1000+ 文件',
        over.status === 400 && /最多加载\s*40/.test(((over.json || {}).error) || ''),
        { status: over.status, error: (over.json || {}).error });
    });

    // ======================================================================
    // 收尾：全程不该出现 5xx / 模型侧被静默吞掉的异常
    // ======================================================================
    await step('9 收尾', async () => {
      const log = inst.log();
      R.check('9.1 服务端日志里没有未处理异常（[api] 未处理异常）',
        !/未处理异常/.test(log), log.split('\n').filter(l => /未处理异常/.test(l)).slice(0, 3));
      R.check('9.2 假模型确实被调用过（不是「没配模型也绿」）', stub.state.calls > 0, stub.state.calls);
    });
  } finally {
    if (inst) inst.stop();
    if (repo) repo.rm();
    if (frepo) frepo.rm();
    if (brepo) brepo.rm();
    if (big) big.rm();
    if (stub) await stub.close();
  }

  process.exit(R.done() ? 1 : 0);
})().catch(e => {
  console.error('矩阵执行失败：', e && e.stack || e);
  process.exit(1);
});
