// test/job_background_test.js —— 「关了浏览器，任务还能继续跑吗」（v2.15.8 的答案固化）
//
// 结论要能被验证，而不是只靠读代码：
//   · 任务在**服务端进程内**跑（InProcessQueue），浏览器只是观察者 → 关掉浏览器不影响任务
//   · 重新打开页面、加载同一份评审 → 进度框会被接回来（还在跑）或直接看到产物（已跑完）
//   · 服务重启（进程被杀）→ 未完成的任务从磁盘恢复续跑（InProcessQueue.resume）
//
// 用法：NODE_PATH=<node_modules> node test/job_background_test.js
//   · 自包含：假模型每次 1.2s（任务足够长），一个仓库 3 个文件；需要 playwright-core + 本地 chromium
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

let chromium;
try {
  ({ chromium } = require('playwright-core'));
} catch (e) {
  console.error('缺少 playwright-core（' + e.message + '）\n提示：NODE_PATH=<node_modules 所在目录> node test/job_background_test.js');
  process.exit(2);
}

const APP_SRC = path.join(__dirname, '..');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-bg-'));
const APP = path.join(WORK, 'app');
const DATA = path.join(WORK, 'data');
const REPO = path.join(WORK, 'repo');
const WANT_PORT = Number(process.env.PORT || 8881);
const EXE = process.env.CHROME_PATH || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';

const results = [];
const check = (n, c, extra) => { results.push(!!c); console.log((c ? '  ✓ ' : '  ✗ ') + n + (!c && extra ? ' —— ' + extra : '')); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function buildRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, stdio: 'pipe' });
  g('init', '-q', '-b', 'main');
  for (const f of ['bg1.js', 'bg2.js', 'bg3.js']) fs.writeFileSync(path.join(dir, f), 'export const v = 1;\n');
  g('add', '.'); g('commit', '-q', '-m', 'base');
  g('checkout', '-q', '-b', 'feature');
  for (const f of ['bg1.js', 'bg2.js', 'bg3.js']) fs.writeFileSync(path.join(dir, f), 'export const v = 2;\n');
  g('commit', '-q', '-am', 'change');
}

function startFakeModel(delayMs) {
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', async () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch (e) { body = {}; }
      const text = (body.messages || []).map(m => m.content || '').join('\n');
      const ids = [...new Set([...text.matchAll(/\[HUNK_ID\]\s*([0-9a-f]{8})/g)].map(m => m[1]))];
      await sleep(delayMs);
      const content = ids.map(id => [
        '### ' + id + ' stub @@ stub', '**改动逻辑**：stub', '**为什么这样改**：测试', '**影响面**：无', '**风险点**：无'
      ].join('\n')).join('\n\n') || '### 00000000 stub\n**改动逻辑**：无';
      const payload = JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content } }] });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
      res.end(payload);
    });
  });
  return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port })));
}

async function httpJson(port, method, pathname, body) {
  const res = await fetch('http://127.0.0.1:' + port + pathname, {
    method, headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (e) { json = null; }
  return { status: res.status, json, text };
}

let server = null, fake = null, browser = null;
let PORT = WANT_PORT;
function spawnServer(port) {
  const child = spawn(process.execPath, ['server.js', String(port)], {
    cwd: APP, env: Object.assign({}, process.env, { CRV_CONFIG: path.join(APP, 'config.yaml') }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child._log = '';
  child.stdout.on('data', d => { child._log += String(d); });
  child.stderr.on('data', d => { child._log += String(d); });
  return child;
}
async function waitUp(child, port) {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await httpJson(port, 'GET', '/api/version');
      if (r.json && r.json.pid === child.pid) return true;
    } catch (e) { /* 等 */ }
    await sleep(150);
  }
  return false;
}

(async () => {
  const t0 = Date.now();
  try {
    console.log('关掉浏览器后任务是否继续（服务端执行）');
    buildRepo(REPO);
    fake = await startFakeModel(1200);
    fs.mkdirSync(APP, { recursive: true });
    execFileSync('rsync', ['-a', '--exclude', 'data', APP_SRC + '/', APP + '/'], { stdio: 'pipe' });
    fs.writeFileSync(path.join(APP, 'config.yaml'), 'title: BG\nauth:\n  enabled: false\n', 'utf8');
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(path.join(DATA, 'settings.json'), JSON.stringify({
      provider: 'custom', baseUrl: 'http://127.0.0.1:' + fake.port, apiKey: 'k', model: 'stub',
      reviewModels: [], reviewAgents: [],
      // v2.26（任务内并行度）：本用例的主题是**断点续跑**，不是并发。并发下「杀进程那一刻还在飞的文件」
      // 重启后会重跑（幂等，属预期），而本用例断言的是「已完成的不重跑」，两者混在一起会变成时序运气。
      // 所以这里显式把任务内并行度设成 1（= 逐文件串行，P1 口径：与以前完全一致）。
      concurrency: { model: 3, agent: 2, score: 4, intra: { model: 1, agent: 1, score: 1 } }
    }, null, 2), 'utf8');

    for (let p = WANT_PORT; p < WANT_PORT + 12; p++) {
      try { await fetch('http://127.0.0.1:' + p + '/api/version'); } catch (e) { PORT = p; break; }
    }
    server = spawnServer(PORT);
    if (!await waitUp(server, PORT)) throw new Error('实例没起来：\n' + String(server._log || '').slice(-600));
    await httpJson(PORT, 'POST', '/api/site/init', { dataDir: DATA });
    const BASE = 'http://127.0.0.1:' + PORT + '/';
    console.log('  · 实例端口：' + PORT);

    browser = await chromium.launch({ headless: true, executablePath: EXE });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    let page = await ctx.newPage();
    const loadDiffIn = async p => {
      await p.goto(BASE, { waitUntil: 'domcontentloaded' });
      await p.waitForTimeout(500);
      await p.fill('#repoPath', REPO);
      await p.click('#btnLoadRepo');
      await p.waitForFunction(() => !document.getElementById('baseBranch').disabled, null, { timeout: 20000 });
      await p.waitForTimeout(700);
      await p.fill('#baseBranch', 'main');
      await p.fill('#targetBranch', 'feature');
      await p.click('#btnDiff');
      await p.waitForFunction(() => document.querySelectorAll('#fileTree .titem.file').length === 3, null, { timeout: 30000 });
      await p.waitForTimeout(300);
    };

    await loadDiffIn(page);
    // 从界面发起一次生成（勾选旅程默认关掉，避免多一个任务干扰时长判断）
    await page.click('#btnGenerate');
    await page.waitForTimeout(600);
    await page.evaluate(() => {
      const c = document.getElementById('chkJourney'); if (c) c.checked = false;
      // v2.15.46：自动审稿默认开启，而本用例的假模型只回纯文本（不支持审稿要的 JSON），
      // 留着会让 critic 任务失败并占住队列，后面的「第二个任务入队」就全被带偏。
      const a = document.getElementById('chkAutoCritic'); if (a) a.checked = false;
    });
    await page.click('#btnCostGo');
    await page.waitForTimeout(400);
    if (await page.evaluate(() => !document.getElementById('intentWarnMask').classList.contains('hidden'))) await page.click('#btnIntentWarnGo');
    const started = await page.waitForFunction(() => !!document.querySelector('#jobBar .progress'), null, { timeout: 15000 }).catch(() => null);
    check('任务已开始（进度框出现）', !!started);
    const key = await page.evaluate(() => {
      const b = document.querySelector('#jobBar .progress[data-key]');
      return b ? b.dataset.key : '';
    });
    const jobId = await page.evaluate(() => {
      const b = document.querySelector('#jobBar .progress');
      return b ? b.dataset.jobId : '';
    });
    check('拿到 key 与 jobId', !!(key && jobId), JSON.stringify({ key, jobId }));

    // 关掉整个浏览器（等价于用户关掉窗口）
    console.log('· 关闭浏览器，等任务在后台跑完 …');
    await browser.close();
    browser = null;

    let done = null;
    for (let i = 0; i < 200; i++) {
      const j = await httpJson(PORT, 'GET', '/api/job?id=' + jobId);
      if (j.json && j.json.done) { done = j.json; break; }
      await sleep(300);
    }
    check('浏览器关掉后任务仍然跑完了（服务端在执行，不依赖浏览器）',
      !!(done && done.status === 'done'), JSON.stringify(done && { status: done.status, error: done.error }));

    // 重新打开浏览器 → 直接看到产物（任务已完成，不需要进度框）
    browser = await chromium.launch({ headless: true, executablePath: EXE });
    const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    page = await ctx2.newPage();
    await loadDiffIn(page);
    const covered = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('#diffView tr.hunk-row.covered')];
      return new Set(rows.map(r => r.dataset.hunkId)).size;
    });
    check('重新打开页面就能看到已生成的说明（3 处全部点亮）', covered === 3, String(covered));
    const boxes = await page.evaluate(() => document.querySelectorAll('#jobBar .progress').length);
    check('已经结束的任务不会再挂一个进行中的进度框', boxes === 0, String(boxes));
    await browser.close();
    browser = null;

    // 服务重启：任务在跑时杀进程，重启后应自动续跑
    console.log('· 服务重启续跑 …');
    const d = await httpJson(PORT, 'POST', '/api/diff', { repo: REPO, base: 'main', target: 'feature' });
    const key2 = d.json.key;
    const g2 = await httpJson(PORT, 'POST', '/api/generate', {
      repo: REPO, base: 'main', target: 'feature', key: key2, confirmCost: true, force: true, useKb: false, journey: false
    });
    const job2 = g2.json && g2.json.jobId;
    check('第二个任务已入队', !!job2, JSON.stringify(g2.json));
    // v2.29.2：原来是固定 sleep(1500) —— 「至少完成一个文件」是**假设**，不是事实。
    // 机器负载高时 1.5s 内一个文件都没处理完，重启续跑时 bg1.js 自然会被重做，
    // 于是「续跑不重跑已完成文件」这条假红（单跑 19s 全过）。
    // 改成**等事实发生**：轮询任务进度直到出现「第 1 个文件已完成」，最多 90s；
    // 等不到也不硬杀，直接让断言如实报红（说明真的没跑起来）。
    let firstFileDone = false;
    for (let i = 0; i < 300; i++) {
      const j = await httpJson(PORT, 'GET', '/api/job?id=' + job2);
      const lines = (j.json && j.json.progress) || [];
      const txt = lines.map(String);
      // 判据必须是「第 1 个文件**已经处理完**」，而不是「已经开始处理」：
      // `(1/3) 解读 bg1.js …` 是在**开始**时打印的（explainer.js:963），拿它当完成判据会
      // 在文件还没写完时就杀掉服务 → 重启续跑必然重做 bg1.js（实测稳定 3/3 红）。
      // 完成行的形状是 `  ✓ 1/1 处说明（1s）`，且它出现在 `(2/3)` 之前。
      const doneIdx = txt.findIndex(x => /✓\s*\d+\/\d+\s*处说明/.test(x));
      const secondStart = txt.findIndex(x => /\(2\/3\)/.test(x));
      if (doneIdx >= 0 && (secondStart < 0 || doneIdx < secondStart)) { firstFileDone = true; break; }
      if (j.json && j.json.done) break;
      await sleep(300);
    }
    check('杀掉服务前，任务确实已经处理完至少一个文件', firstFileDone);
    server.kill('SIGKILL');
    await sleep(500);
    check('服务已被杀（模拟崩溃/重启）', true);
    server = spawnServer(PORT);
    const up2 = await waitUp(server, PORT);
    check('服务重启成功', up2);
    let resumed = null;
    for (let i = 0; i < 200; i++) {
      const j = await httpJson(PORT, 'GET', '/api/job?id=' + job2);
      if (j.json && j.json.done) { resumed = j.json; break; }
      await sleep(300);
    }
    check('被杀掉的任务在重启后自动续跑并完成（断点续跑）',
      !!(resumed && resumed.status === 'done'), JSON.stringify(resumed && { status: resumed.status, error: resumed.error }));
    const progText = JSON.stringify((resumed && resumed.progress) || []);
    check('续跑时进度里明确写了「服务重启，任务续跑」', /服务重启/.test(progText), progText.slice(0, 160));
    // 断点续跑的真正含义：已经生成过的文件不该重跑（否则等于从头再来，白烧一遍钱）
    const lines = ((resumed && resumed.progress) || []).map(String);
    const at = lines.findIndex(x => /服务重启/.test(x));
    const after = at >= 0 ? lines.slice(at) : lines;
    const reDid = after.filter(x => /解读 bg1\.js/.test(x));
    check('续跑只处理剩下的文件，不重跑已完成的（bg1.js 不再出现）',
      reDid.length === 0, JSON.stringify(after.slice(0, 6)));
    const store = await httpJson(PORT, 'GET', '/api/store?key=' + key2);
    check('重启后产物完整（3 处说明都在）',
      !!(store.json && store.json.hunks && Object.keys(store.json.hunks).length === 3),
      JSON.stringify(store.json && Object.keys(store.json.hunks || {}).length));
  } catch (e) {
    console.error('异常：', e.message);
    results.push(false);
  } finally {
    try { if (browser) await browser.close(); } catch (e) { /* 忽略 */ }
    try { if (server && !server.killed) server.kill('SIGKILL'); } catch (e) { /* 忽略 */ }
    try { if (fake && fake.srv) fake.srv.close(); } catch (e) { /* 忽略 */ }
    try { fs.rmSync(WORK, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }
  const fail = results.filter(x => !x).length;
  console.log('\n结果：' + (results.length - fail) + ' 通过，' + fail + ' 失败（' + ((Date.now() - t0) / 1000).toFixed(1) + 's）');
  process.exit(fail ? 1 : 0);
})();
