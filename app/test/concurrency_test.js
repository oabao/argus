// test/concurrency_test.js —— 「同时给两个仓库生成说明，会不会互相影响」（v2.15.1）
//
// 为什么要有这个测试：进程内队列的 concurrency 是 2（src/queue/inqueue.js:175），
// 也就是说两个仓库的生成任务**是真的并行**。并行就要证明「不串」：产物、进度、临时检出、
// 模型请求都不能互相串味。这里用一个假的 OpenAI 兼容服务当模型，故意每次请求延迟 400ms
// 制造重叠窗口，再检查两边产物与请求归属。
//
// 做法：
//   1) 造两个仓库 A/B，各有一个改动文件，文件里带唯一标记（ALPHA_MARK / BETA_MARK）
//   2) 起一个假模型服务：从请求体里认出「这次请求属于 A 还是 B」+ 要它输出哪些 hunk id，
//      延迟 400ms 后按 explainer 要求的格式（### <8位id> + 四段）回包，
//      并在正文里带上「归属标记 + 请求序号」，便于事后核对
//   3) 起隔离实例（auth 关、模型指向假服务），同时给两个仓库发 POST /api/generate
//   4) 断言：两个任务都 done / 假服务侧确实有重叠（并发>1）/ A 的产物只含 A 的标记与文件、
//      B 只含 B 的 / 两个任务的进度里不出现对方仓库路径
//
// 运行：node test/concurrency_test.js
//   · 自包含、离线（假模型服务在本进程里）；不纳入 run_tests（会起实例、耗时约 10s）
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

const APP_SRC = path.join(__dirname, '..');
// v2.34：MR 缓存目录命名规则从实现里取（**不在测试里手写一遍字符串**）——
// 两处各写一份，规则一改就会出现「实现对了、用例没跟上」的假红/假绿。
const triggerLib = require(path.join(APP_SRC, 'src/trigger/trigger'));
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-conc-'));
const APP = path.join(WORK, 'app');
const DATA = path.join(WORK, 'data');
const repoA = path.join(WORK, 'repoA');
const repoB = path.join(WORK, 'repoB');

const results = [];
const check = (n, c, extra) => { results.push(!!c); console.log((c ? '  ✓ ' : '  ✗ ') + n + (!c && extra ? ' —— ' + extra : '')); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function gitRun(cwd, ...args) {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'pipe' });
}
function buildRepo(dir, fileName, marker) {
  fs.mkdirSync(dir, { recursive: true });
  gitRun(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, fileName), `export const x = 1; // ${marker}\n`);
  gitRun(dir, 'add', '.');
  gitRun(dir, 'commit', '-q', '-m', 'base');
  gitRun(dir, 'checkout', '-q', '-b', 'feature');
  fs.writeFileSync(path.join(dir, fileName), `export const x = 2; // ${marker} changed\n`);
  gitRun(dir, 'commit', '-q', '-am', 'change');
}

// 造一个「远端」仓库：main + 两条 feature 分支（feat-a 改 a.js、feat-b 改 b.js），
// 供假 GitLab 返回同一个 http_url_to_repo，让两个 MR 落到同一个 targetDir 去 clone。
function buildOriginRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  gitRun(dir, 'init', '-q', '-b', 'main');
  gitRun(dir, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(dir, 'a.js'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(dir, 'b.js'), 'export const b = 1;\n');
  gitRun(dir, 'add', '.');
  gitRun(dir, 'commit', '-q', '-m', 'base');
  gitRun(dir, 'checkout', '-q', '-b', 'feat-a');
  fs.writeFileSync(path.join(dir, 'a.js'), 'export const a = 2;\n');
  gitRun(dir, 'commit', '-q', '-am', 'feat a');
  gitRun(dir, 'checkout', '-q', 'main');
  gitRun(dir, 'checkout', '-q', '-b', 'feat-b');
  fs.writeFileSync(path.join(dir, 'b.js'), 'export const b = 2;\n');
  gitRun(dir, 'commit', '-q', '-am', 'feat b');
  gitRun(dir, 'checkout', '-q', 'main');
}

// ---------- 假模型服务 ----------
// 只有一件事要认准：这次请求的 prompt 里带的是哪个仓库的标记、要回哪几个 hunk id。
const seen = [];          // { at, repo, ids, seq }
let inflight = 0, maxInflight = 0, seq = 0;
function startFakeModel() {
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', async () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch (e) { body = {}; }
      const text = (body.messages || []).map(m => m.content || '').join('\n');
      const repo = /ALPHA_MARK/.test(text) ? 'A' : (/BETA_MARK/.test(text) ? 'B' : '?');
      const ids = [...new Set([...text.matchAll(/\[HUNK_ID\]\s*([0-9a-f]{8})/g)].map(m => m[1]))];
      const mySeq = ++seq;
      seen.push({ at: Date.now(), repo, ids, seq: mySeq });
      inflight++;
      maxInflight = Math.max(maxInflight, inflight);
      // 故意慢：让两个仓库的请求真的在时间上重叠，否则「没干扰」可能只是「根本没并发」
      await sleep(400);
      inflight--;
      const parts = ids.map(id => [
        '### ' + id + ' 文件（stub）@@ stub',
        '**改动逻辑**：stub 服务为 ' + repo + ' 生成的第 ' + mySeq + ' 次回答',
        '**为什么这样改**：测试并发隔离，标记 ' + repo + '_ONLY',
        '**影响面**：仅 ' + repo + ' 仓库',
        '**风险点**：无'
      ].join('\n'));
      const content = parts.join('\n\n') || '### 00000000 stub\n**改动逻辑**：无可解析 id';
      const payload = JSON.stringify({
        id: 'chatcmpl-' + mySeq,
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 }
      });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
      res.end(payload);
    });
  });
  return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port })));
}

// ---------- 假 GitLab 服务 ----------
// 只服务本项目（projectId=1）：两个 iid（1/2）各自返回一条 source 分支 + 一段 diff，
// /projects/1 固定返回同一个 http_url_to_repo（本地 origin 路径）与 path_with_namespace，
// 于是两个 MR 会 clone 到同一个本地目录 —— 正是要测的「目录级锁」竞态窗口。
function startFakeGitlab(originPath) {
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = (obj) => {
      const payload = JSON.stringify(obj);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
      res.end(payload);
    };
    const changes = /\/api\/v4\/projects\/1\/merge_requests\/(\d+)\/changes$/.exec(u.pathname);
    if (changes) {
      const iid = Number(changes[1]);
      const src = iid === 1 ? 'feat-a' : 'feat-b';
      const file = iid === 1 ? 'a.js' : 'b.js';
      return send({
        project_id: 1, iid, title: 'MR ' + iid, state: 'opened',
        source_branch: src, target_branch: 'main',
        source_project_id: 1, target_project_id: 1,
        web_url: 'http://gl/1/-/merge_requests/' + iid, sha: 'abc' + iid,
        author: { username: 't' }, description: '',
        changes: [{ new_path: file, old_path: file, new_file: false, deleted_file: false, renamed_file: false, diff: '@@ -1,1 +1,1 @@\n-1\n+2\n' }]
      });
    }
    if (/\/api\/v4\/projects\/1$/.test(u.pathname)) {
      return send({ id: 1, http_url_to_repo: originPath, ssh_url_to_repo: '', default_branch: 'main', path_with_namespace: 'root/concurrent-mr' });
    }
    send({ message: 'not found' });
  });
  return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port })));
}

async function httpJson(port, method, pathname, body) {
  const res = await fetch('http://127.0.0.1:' + port + pathname, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (e) { json = null; }
  return { status: res.status, json, text };
}

(async () => {
  let server = null, fake = null, fakeGitlab = null;
  const t0 = Date.now();
  try {
    console.log('两个仓库同时生成说明 —— 并发隔离验证');
    buildRepo(repoA, 'alpha.js', 'ALPHA_MARK');
    buildRepo(repoB, 'beta.js', 'BETA_MARK');

    fake = await startFakeModel();
    console.log('  · 假模型服务：127.0.0.1:' + fake.port);

    // 场景三用：本地 origin 仓库 + 假 GitLab（返回同一个 clone 地址，制造目录级 clone 竞态）
    const origin = path.join(WORK, 'origin');
    buildOriginRepo(origin);
    fakeGitlab = await startFakeGitlab(origin);
    console.log('  · 假 GitLab 服务：127.0.0.1:' + fakeGitlab.port);

    // 隔离副本 + 免登录 + 模型指向假服务 + GitLab 指向假服务
    fs.mkdirSync(APP, { recursive: true });
    execFileSync('rsync', ['-a', '--exclude', 'data', APP_SRC + '/', APP + '/'], { stdio: 'pipe' });
    fs.writeFileSync(path.join(APP, 'config.yaml'),
      'title: CONC\nauth:\n  enabled: false\ngitlab:\n  baseUrl: http://127.0.0.1:' + fakeGitlab.port + '\n  token: t\n', 'utf8');
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(path.join(DATA, 'settings.json'), JSON.stringify({
      provider: 'custom',
      baseUrl: 'http://127.0.0.1:' + fake.port,
      apiKey: 'stub-key',
      model: 'stub-model',
      reviewModels: [],
      reviewAgents: []
    }, null, 2), 'utf8');

    // 端口：从 8860 起探（用 node 的 fetch，避免沙箱代理把未监听端口也报成「有响应」）
    let port = 0;
    for (let p = 8860; p < 8872; p++) {
      try { await fetch('http://127.0.0.1:' + p + '/api/version'); } catch (e) { port = p; break; }
    }
    if (!port) throw new Error('8860~8871 都被占用，请先释放端口');
    server = spawn(process.execPath, ['server.js', String(port)], {
      cwd: APP, env: Object.assign({}, process.env, { CRV_CONFIG: path.join(APP, 'config.yaml') }),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let log = '';
    server.stdout.on('data', d => { log += String(d); });
    server.stderr.on('data', d => { log += String(d); });
    let up = false;
    for (let i = 0; i < 60; i++) {
      try {
        const r = await httpJson(port, 'GET', '/api/version');
        if (r.json && r.json.pid === server.pid) { up = true; break; }
      } catch (e) { /* 还没起 */ }
      await sleep(200);
    }
    if (!up) throw new Error('实例没起来：\n' + log.slice(-800));
    await httpJson(port, 'POST', '/api/site/init', { dataDir: DATA });

    // 两个仓库各造一份差异，拿到各自的 key
    const diffA = await httpJson(port, 'POST', '/api/diff', { repo: repoA, base: 'main', target: 'feature' });
    const diffB = await httpJson(port, 'POST', '/api/diff', { repo: repoB, base: 'main', target: 'feature' });
    check('两个仓库的差异各自建立（key 不同）',
      !!(diffA.json && diffA.json.key && diffB.json && diffB.json.key && diffA.json.key !== diffB.json.key),
      JSON.stringify({ a: diffA.json && diffA.json.key, b: diffB.json && diffB.json.key }));

    // 同时发起：不 await 第一个，紧接着发第二个
    console.log('· 同时发起两个仓库的生成 …');
    const tStart = Date.now();
    const [genA, genB] = await Promise.all([
      httpJson(port, 'POST', '/api/generate', { repo: repoA, base: 'main', target: 'feature', key: diffA.json.key, confirmCost: true, force: true, useKb: false }),
      httpJson(port, 'POST', '/api/generate', { repo: repoB, base: 'main', target: 'feature', key: diffB.json.key, confirmCost: true, force: true, useKb: false })
    ]);
    check('两个生成任务都入队', !!(genA.json && genA.json.jobId && genB.json && genB.json.jobId),
      JSON.stringify({ a: genA.json, b: genB.json }));

    const jobA = genA.json && genA.json.jobId;
    const jobB = genB.json && genB.json.jobId;
    let lastA = null, lastB = null;
    for (let i = 0; i < 200; i++) {
      lastA = (await httpJson(port, 'GET', '/api/job?id=' + jobA)).json;
      lastB = (await httpJson(port, 'GET', '/api/job?id=' + jobB)).json;
      if (lastA && lastA.done && lastB && lastB.done) break;
      await sleep(150);
    }
    check('两个任务都跑完且都成功', !!(lastA && lastA.done && lastA.status === 'done' && lastB && lastB.done && lastB.status === 'done'),
      JSON.stringify({ a: lastA && lastA.status, b: lastB && lastB.status, errA: lastA && lastA.error, errB: lastB && lastB.error }));

    // 并发真的发生了吗？假服务侧看到的最大同时在飞请求数
    check('假模型服务侧确认两个仓库的请求确实重叠（同时在飞 ≥2，说明真并发）',
      maxInflight >= 2, 'maxInflight=' + maxInflight + '，请求数=' + seen.length);
    check('两个仓库的请求分别归属正确（A 的 prompt 只带 ALPHA_MARK，B 只带 BETA_MARK）',
      seen.some(s => s.repo === 'A') && seen.some(s => s.repo === 'B') && !seen.some(s => s.repo === '?'),
      JSON.stringify(seen.map(s => s.repo)));

    // 产物隔离：各自的评审产物里只能有自己的东西
    const reads = i => httpJson(port, 'GET', '/api/store?key=' + i);
    const storeA = (await reads(diffA.json.key)).json || {};
    const storeB = (await reads(diffB.json.key)).json || {};
    const mdA = JSON.stringify(storeA.md || '') + JSON.stringify(storeA.hunks || {});
    const mdB = JSON.stringify(storeB.md || '') + JSON.stringify(storeB.hunks || {});
    check('A 的产物只含 A 的标记（没有混进 B_ONLY / BETA_MARK）',
      /A_ONLY/.test(mdA) && !/B_ONLY/.test(mdA) && !/BETA_MARK/.test(mdA), mdA.slice(0, 200));
    check('B 的产物只含 B 的标记（没有混进 A_ONLY / ALPHA_MARK）',
      /B_ONLY/.test(mdB) && !/A_ONLY/.test(mdB) && !/ALPHA_MARK/.test(mdB), mdB.slice(0, 200));
    const filesA = Object.keys(storeA.hunks || {});
    const filesB = Object.keys(storeB.hunks || {});
    check('A 只写了自己的 hunk（beta.js 的 id 不出现在 A 的产物里）',
      filesA.length > 0 && !/beta\.js/.test(mdA), JSON.stringify(filesA));
    check('B 只写了自己的 hunk（alpha.js 的 id 不出现在 B 的产物里）',
      filesB.length > 0 && !/alpha\.js/.test(mdB), JSON.stringify(filesB));

    // 进度隔离：进度里不能出现对方仓库路径
    const progA = JSON.stringify((lastA && lastA.progress) || []);
    const progB = JSON.stringify((lastB && lastB.progress) || []);
    check('A 的进度里不出现 B 仓库路径', !progA.includes(repoB) && progA.includes('alpha.js'), progA.slice(0, 160));
    check('B 的进度里不出现 A 仓库路径', !progB.includes(repoA) && progB.includes('beta.js'), progB.slice(0, 160));

    // ---------- 场景二：同一个仓库、两个分支并发（会同时触发知识库快照的读-改-写） ----------
    // 这一条是「同一仓库才可能出事」的部分：git 知识库的文档快照存在同一个 kb json 里，
    // 同步是「读 → git fetch（await，会切走）→ 写」。两个分支同时同步时，后写的会把先写的覆盖掉
    // （lost update）→ 先同步的那个分支在检索时找不到文档。
    console.log('· 场景二：同一仓库两个分支并发（各带一个 git 知识库分支）…');
    const repoC = path.join(WORK, 'repoC');
    const kbRepo = path.join(WORK, 'kbRepoC');
    fs.mkdirSync(repoC, { recursive: true });
    gitRun(repoC, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repoC, 'alpha.js'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(repoC, 'beta.js'), 'export const b = 1;\n');
    gitRun(repoC, 'add', '.');
    gitRun(repoC, 'commit', '-q', '-m', 'base');
    gitRun(repoC, 'checkout', '-q', '-b', 'f1');
    fs.writeFileSync(path.join(repoC, 'alpha.js'), 'export const a = 2;\n');
    gitRun(repoC, 'commit', '-q', '-am', 'f1');
    gitRun(repoC, 'checkout', '-q', 'main');
    gitRun(repoC, 'checkout', '-q', '-b', 'f2');
    fs.writeFileSync(path.join(repoC, 'beta.js'), 'export const b = 2;\n');
    gitRun(repoC, 'commit', '-q', '-am', 'f2');

    fs.mkdirSync(path.join(kbRepo, 'docs'), { recursive: true });
    gitRun(kbRepo, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(kbRepo, 'docs', 'index.md'), '# main\n');
    gitRun(kbRepo, 'add', '.');
    gitRun(kbRepo, 'commit', '-q', '-m', 'kb main');
    gitRun(kbRepo, 'checkout', '-q', '-b', 'f1');
    fs.writeFileSync(path.join(kbRepo, 'docs', 'index.md'), '# F1 文档\n\nALPHA_MARK 专用\n');
    gitRun(kbRepo, 'commit', '-q', '-am', 'kb f1');
    gitRun(kbRepo, 'checkout', '-q', 'main');
    gitRun(kbRepo, 'checkout', '-q', '-b', 'f2');
    fs.writeFileSync(path.join(kbRepo, 'docs', 'index.md'), '# F2 文档\n\nBETA_MARK 专用\n');
    gitRun(kbRepo, 'commit', '-q', '-am', 'kb f2');
    gitRun(kbRepo, 'checkout', '-q', 'main');

    const addSrc = await httpJson(port, 'POST', '/api/kb/source/add', { repo: repoC, url: kbRepo, subdir: 'docs' });
    check('场景二：知识库来源添加成功（默认分支 main）', !!(addSrc.json && addSrc.json.ok), JSON.stringify(addSrc.json));

    const d1 = await httpJson(port, 'POST', '/api/diff', { repo: repoC, base: 'main', target: 'f1' });
    const d2 = await httpJson(port, 'POST', '/api/diff', { repo: repoC, base: 'main', target: 'f2' });
    const [g1, g2] = await Promise.all([
      httpJson(port, 'POST', '/api/generate', { repo: repoC, base: 'main', target: 'f1', key: d1.json.key, confirmCost: true, force: true, useKb: true }),
      httpJson(port, 'POST', '/api/generate', { repo: repoC, base: 'main', target: 'f2', key: d2.json.key, confirmCost: true, force: true, useKb: true })
    ]);
    for (const j of [g1.json && g1.json.jobId, g2.json && g2.json.jobId]) {
      if (!j) continue;
      for (let i = 0; i < 120; i++) {
        const r = (await httpJson(port, 'GET', '/api/job?id=' + j)).json;
        if (r && r.done) break;
        await sleep(150);
      }
    }
    const kbList = (await httpJson(port, 'GET', '/api/kb/list?repo=' + encodeURIComponent(repoC))).json || {};
    const branches = Object.keys(((kbList.sources || [])[0] || {}).branches || {});
    check('场景二：f1 与 f2 两个分支的知识库快照都在（并发同步没有互相覆盖）',
      branches.includes('f1') && branches.includes('f2'), JSON.stringify(branches));

    // ---------- 场景三：同一项目两个 MR 并发首次 clone 同一目录（目录级锁） ----------
    // 两个 MR（iid 不同、source 分支不同）同属一个项目 → 同一 targetDir。若不加目录级锁，
    // 并发冷启动时双方都读到 dirState=='missing' 都去 clone 同一目录，后到者 502。
    console.log('· 场景三：同一项目两个 MR 并发首次 clone 同一目录（目录级锁）…');
    const [mr1, mr2] = await Promise.all([
      httpJson(port, 'POST', '/api/generate', { mr: { projectId: 1, iid: 1 }, confirmCost: true, intent: 'mr1' }),
      httpJson(port, 'POST', '/api/generate', { mr: { projectId: 1, iid: 2 }, confirmCost: true, intent: 'mr2' })
    ]);
    check('场景三：两个 MR 都入队成功（无 502）',
      !!(mr1.json && mr1.json.jobId && mr2.json && mr2.json.jobId),
      JSON.stringify({ a: mr1.status, b: mr2.status, ra: mr1.json, rb: mr2.json }));
    // v2.34：缓存目录改成 `<instanceId>-<projectId>`（防不同实例同名仓库串台），
    // 所以期望路径必须从**实例 id** 现算 —— 原来写死的 repos/root/concurrent-mr 已经不成立了。
    const glList = (await httpJson(port, 'GET', '/api/gitlab/instances')).json || {};
    const seedInstanceId = ((glList.instances || [])[0] || {}).id || '';
    check('场景三：拿到播种实例的 id（否则期望路径无从算起）',
      /^gli_[0-9a-f]{8}$/.test(String(seedInstanceId)), JSON.stringify(glList.instances || []).slice(0, 200));
    const expectedName = triggerLib.mrCacheDirName(seedInstanceId, 1);   // 假 GitLab 返回的项目 id = 1
    const targetDir = path.join(DATA, 'repos', expectedName);
    let valid = false;
    try { execFileSync('git', ['-C', targetDir, 'rev-parse', '--is-inside-work-tree'], { stdio: 'pipe' }); valid = true; } catch (e) { valid = false; }
    check('场景三：最终目录是合法 git 仓库（按「实例+项目」命名：' + expectedName + '）', valid, targetDir);
    let branches3 = '';
    try { branches3 = execFileSync('git', ['-C', targetDir, 'branch', '--format=%(refname:short)'], { stdio: 'pipe' }).toString(); } catch (e) { branches3 = ''; }
    check('场景三：两个 source 分支的本地分支都已补建（feat-a / feat-b）',
      branches3.includes('feat-a') && branches3.includes('feat-b'), JSON.stringify(branches3));
    // 反向断言：旧命名（pathWithNamespace）的目录**不存在**。
    // 没有这条，以后有人把 mrCacheDirName 改回按项目名，上面两条仍然绿 —— 而「不同实例同名仓库串台」
    // 这个漏洞就悄悄回来了。旧目录也绝不能仅仅因为同名就被接管。
    const legacyDir = path.join(DATA, 'repos', 'root', 'concurrent-mr');
    check('场景三：旧命名目录（repos/root/concurrent-mr）不存在 —— 不同实例的同名仓库不共用目录',
      !fs.existsSync(legacyDir), legacyDir);

    // 两个任务并行，总耗时应明显小于串行（每个请求 400ms + 逐 hunk），只做量级提示不作断言
    console.log('  · 两个任务总耗时 ' + ((Date.now() - tStart) / 1000).toFixed(1) + 's（假模型每次请求 400ms）');
  } catch (e) {
    console.error('异常：', e.message);
    results.push(false);
  } finally {
    try { if (server && !server.killed) server.kill('SIGKILL'); } catch (e) { /* 忽略 */ }
    try { if (fake && fake.srv) fake.srv.close(); } catch (e) { /* 忽略 */ }
    try { if (fakeGitlab && fakeGitlab.srv) fakeGitlab.srv.close(); } catch (e) { /* 忽略 */ }
    try { fs.rmSync(WORK, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }
  const fail = results.filter(x => !x).length;
  console.log('\n结果：' + (results.length - fail) + ' 通过，' + fail + ' 失败（' + ((Date.now() - t0) / 1000).toFixed(1) + 's）');
  process.exit(fail ? 1 : 0);
})();
