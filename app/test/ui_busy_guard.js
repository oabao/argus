// test/ui_busy_guard.js —— 浏览器级验证：同一份评审不叠着跑两个任务（v2.15.4）
//
// 用户截图里出现了两个进度框同时在跑（64 文件的老任务 + 55 文件的新任务），因为改了设置又点了一次「生成」，
// 而前后端都没拦：队列 concurrency=2，于是两个任务真并行 —— 成本翻倍、两个进度框，
// 且两个任务都「读最新产物再整份写回」，并发写会互相覆盖。
//
// 覆盖：
//   · 已有一个生成任务在跑时再点「生成」→ 弹「这份评审已有一个任务在跑」窗（带它最近几行进度）
//   · 选「等它跑完」→ 不入队，服务端活动任务数仍是 1，jobId 不变
//   · 选「停掉它，按当前设置重新生成」→ 旧任务被取消，新任务入队，页面上最终只剩 1 个进度框
//   · 服务端直接调接口同样被拦（不看前端脸色）：第二次 POST 返回 activeJob
//
// 用法：NODE_PATH=<node_modules> node test/ui_busy_guard.js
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
  console.error('缺少 playwright-core（' + e.message + '）\n提示：NODE_PATH=<node_modules 所在目录> node test/ui_busy_guard.js');
  process.exit(2);
}

const APP_SRC = path.join(__dirname, '..');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-busy-'));
const APP = path.join(WORK, 'app');
const DATA = path.join(WORK, 'data');
const REPO = path.join(WORK, 'repo');
const WANT_PORT = Number(process.env.PORT || 8841);
const EXE = process.env.CHROME_PATH || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';

const results = [];
const check = (n, c, extra) => { results.push(!!c); console.log((c ? '  ✓ ' : '  ✗ ') + n + (!c && extra ? ' —— ' + extra : '')); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function buildRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, stdio: 'pipe' });
  g('init', '-q', '-b', 'main');
  for (const f of ['q1.js', 'q2.js', 'q3.js']) fs.writeFileSync(path.join(dir, f), 'export const v = 1;\n');
  g('add', '.');
  g('commit', '-q', '-m', 'base');
  g('checkout', '-q', '-b', 'feature');
  for (const f of ['q1.js', 'q2.js', 'q3.js']) fs.writeFileSync(path.join(dir, f), 'export const v = 2;\n');
  g('commit', '-q', '-am', 'change');
}

// 慢模型：每个文件 1.6s，保证「第一个任务还在跑」时有足够窗口去点第二次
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
        '### ' + id + ' stub @@ stub',
        '**改动逻辑**：stub 说明',
        '**为什么这样改**：测试用',
        '**影响面**：无',
        '**风险点**：无'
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

(async () => {
  let server = null, fake = null, browser = null;
  const t0 = Date.now();
  try {
    console.log('同一份评审不叠着跑（v2.15.4）浏览器级验证');
    buildRepo(REPO);
    fake = await startFakeModel(1600);

    fs.mkdirSync(APP, { recursive: true });
    execFileSync('rsync', ['-a', '--exclude', 'data', APP_SRC + '/', APP + '/'], { stdio: 'pipe' });
    fs.writeFileSync(path.join(APP, 'config.yaml'), 'title: BUSY\nauth:\n  enabled: false\n', 'utf8');
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(path.join(DATA, 'settings.json'), JSON.stringify({
      provider: 'custom', baseUrl: 'http://127.0.0.1:' + fake.port, apiKey: 'k', model: 'stub',
      reviewModels: [], reviewAgents: []
    }, null, 2), 'utf8');

    let port = 0;
    for (let p = WANT_PORT; p < WANT_PORT + 12; p++) {
      try { await fetch('http://127.0.0.1:' + p + '/api/version'); } catch (e) { port = p; break; }
    }
    if (!port) throw new Error(WANT_PORT + '~' + (WANT_PORT + 11) + ' 都被占用，请用 PORT=<空闲端口> 运行');
    server = spawn(process.execPath, ['server.js', String(port)], {
      cwd: APP, env: Object.assign({}, process.env, { CRV_CONFIG: path.join(APP, 'config.yaml') }),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let log = '';
    server.stdout.on('data', d => { log += String(d); });
    server.stderr.on('data', d => { log += String(d); });
    let up = false;
    for (let i = 0; i < 60; i++) {
      try { const r = await httpJson(port, 'GET', '/api/version'); if (r.json && r.json.pid === server.pid) { up = true; break; } } catch (e) { /* 等 */ }
      await sleep(200);
    }
    if (!up) throw new Error('实例没起来：\n' + log.slice(-800));
    await httpJson(port, 'POST', '/api/site/init', { dataDir: DATA });
    const BASE = 'http://127.0.0.1:' + port + '/';
    console.log('  · 实例端口：' + port);

    browser = await chromium.launch({ headless: true, executablePath: EXE });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errs = [];
    page.on('pageerror', e => errs.push('pageerror: ' + e.message));
    page.on('console', m => { if (m.type() === 'error' && !/status of 404/.test(m.text())) errs.push('console: ' + m.text()); });

    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(500);
    await page.evaluate(() => localStorage.clear());
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(500);

    await page.fill('#repoPath', REPO);
    await page.click('#btnLoadRepo');
    await page.waitForFunction(() => !document.getElementById('baseBranch').disabled, null, { timeout: 20000 });
    await page.waitForTimeout(700);
    await page.fill('#baseBranch', 'main');
    await page.fill('#targetBranch', 'feature');
    await page.click('#btnDiff');
    await page.waitForFunction(() => document.querySelectorAll('#fileTree .titem.file').length === 3, null, { timeout: 30000 });
    await page.waitForTimeout(300);

    const waitMask = async (id, ms) => !!(await page.waitForFunction(sel => {
      const el = document.querySelector(sel);
      return !!el && !el.classList.contains('hidden');
    }, '#' + id, { timeout: ms || 8000 }).catch(() => null));
    const boxes = () => page.evaluate(() => [...document.querySelectorAll('#jobBar .progress')].map(b => ({
      jobId: b.dataset.jobId || '', finished: b.dataset.finished === '1',
      text: (b.textContent || '').replace(/\s+/g, ' ').slice(0, 80)
    })));
    const activeJobs = async () => {
      const key = await page.evaluate(() => (document.querySelector('#jobBar .progress[data-key]') || {}).dataset
        ? document.querySelector('#jobBar .progress[data-key]').dataset.key : '');
      if (!key) return { key: '', jobs: [] };
      const r = await httpJson(port, 'GET', '/api/jobs?key=' + encodeURIComponent(key) + '&active=1');
      return { key, jobs: (r.json && r.json.jobs) || [] };
    };
    // 点「生成 → 成本确认 → 背景二次确认」，把一次生成发起完
    async function clickGenerate() {
      await page.click('#btnGenerate');
      await waitMask('costMask', 8000);
      await page.click('#btnCostGo');
      if (await waitMask('intentWarnMask', 3000)) await page.click('#btnIntentWarnGo');
    }

    // 1) 起第一个任务
    await clickGenerate();
    const started = await page.waitForFunction(() => !!document.querySelector('#jobBar .progress'), null, { timeout: 15000 }).catch(() => null);
    check('第一个生成任务已开始', !!started);
    const firstId = (await boxes())[0] && (await boxes())[0].jobId;
    check('页面上只有 1 个进度框', (await boxes()).length === 1, JSON.stringify(await boxes()));

    // 2) 任务还在跑时再点一次生成 → 弹「已有任务在跑」
    await clickGenerate();
    check('再次生成 → 弹出「这份评审已有一个任务在跑」', await waitMask('busyMask', 8000));
    const busyText = await page.evaluate(() => ({
      what: (document.getElementById('busyWhat') || {}).textContent || '',
      lines: (document.getElementById('busyLines') || {}).textContent || ''
    }));
    check('弹窗说明了是哪个任务在跑（含任务名与文件数）', /AI 说明/.test(busyText.what) && /3 个文件/.test(busyText.what), JSON.stringify(busyText.what));
    check('弹窗列出了该任务最近的进度行', /解读 q1\.js|解读/.test(busyText.lines), busyText.lines.slice(0, 80));
    const stateBusy = await activeJobs();
    check('服务端：活动任务仍是 1 个（没有叠着跑）', stateBusy.jobs.length === 1, JSON.stringify(stateBusy.jobs.map(j => j.id)));

    // 3) 选「等它跑完」→ 不入队、jobId 不变
    await page.click('#btnBusyWait');
    await page.waitForTimeout(600);
    check('选「等它跑完」后弹窗关闭', await page.evaluate(() => document.getElementById('busyMask').classList.contains('hidden')));
    const afterWait = await activeJobs();
    check('选「等它跑完」后服务端仍是原来那 1 个任务',
      afterWait.jobs.length === 1 && afterWait.jobs[0].id === firstId, JSON.stringify({ now: afterWait.jobs.map(j => j.id), firstId }));

    // 4) 再点一次，这次选「停掉它，按当前设置重新生成」
    await clickGenerate();
    check('（第三次）仍然弹「已有任务在跑」', await waitMask('busyMask', 8000));
    await page.click('#btnBusyReplace');
    // 旧任务被取消 + 新任务入队：等到出现一个与 firstId 不同的活动任务
    let replaced = null;
    for (let i = 0; i < 100; i++) {
      const st = await activeJobs();
      if (st.jobs.length === 1 && st.jobs[0].id !== firstId) { replaced = st; break; }
      if (st.jobs.length === 0) { await sleep(200); continue; }
      await sleep(200);
    }
    check('选「停掉它并重新生成」→ 旧任务退场、新任务接手（活动任务仍只有 1 个，且是新 id）',
      !!(replaced && replaced.jobs.length === 1 && replaced.jobs[0].id !== firstId),
      JSON.stringify(replaced && replaced.jobs.map(j => j.id)));

    // 页面上最终只应剩 1 个「未结束」的进度框
    let liveBoxes = null;
    for (let i = 0; i < 60; i++) {
      const bs = (await boxes()).filter(b => !b.finished);
      liveBoxes = bs;
      if (bs.length === 1 && bs[0].jobId !== firstId) break;
      await sleep(250);
    }
    check('页面上最终只有 1 个在跑的进度框，且是新任务',
      !!(liveBoxes && liveBoxes.length === 1 && liveBoxes[0].jobId !== firstId),
      JSON.stringify(liveBoxes));

    // 5) 服务端直连同样被拦（不看前端脸色）
    const key = (await activeJobs()).key;
    const direct = await httpJson(port, 'POST', '/api/generate', {
      repo: REPO, base: 'main', target: 'feature', key, confirmCost: true, force: true
    });
    check('绕过前端直接调接口：同样返回 activeJob 而不是再开一个任务',
      !!(direct.json && direct.json.activeJob && direct.json.activeJob.id), JSON.stringify(direct.json).slice(0, 200));
    const afterDirect = await activeJobs();
    check('直连接口被拦后，活动任务数没有变成 2', afterDirect.jobs.length === 1, JSON.stringify(afterDirect.jobs.map(j => j.id)));

    check('无前端脚本错误', errs.length === 0, errs.slice(0, 3).join(' | '));
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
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
