// test/ui_journey_autochain.js —— 「勾了同时生成旅程，说明跑完后旅程要自动出现」（v2.15.7）
//
// 用户报：勾了「同时生成代码走读旅程」，实际没生成。
// 猜想：旅程任务确实被自动入队并跑完了，但前端只轮询「自己发起的那一个」任务 ——
// 自动串联的 journey 任务没有进度框、也没有任何人在它结束时刷新产物，
// 于是抽屉一直显示「还没有旅程」，看起来像没生成（刷新页面就出来了）。
//
// 覆盖：
//   · 勾着旅程跑一次说明（默认就是勾上的）→ 说明任务结束后，**不刷新页面**也要能看到旅程
//   · 抽屉里的节点数与说明覆盖数一致（分母口径一致）
//
// 用法：NODE_PATH=<node_modules> node test/ui_journey_autochain.js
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
  console.error('缺少 playwright-core（' + e.message + '）\n提示：NODE_PATH=<node_modules 所在目录> node test/ui_journey_autochain.js');
  process.exit(2);
}

const APP_SRC = path.join(__dirname, '..');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-jrauto-'));
const APP = path.join(WORK, 'app');
const DATA = path.join(WORK, 'data');
const REPO = path.join(WORK, 'repo');
const WANT_PORT = Number(process.env.PORT || 8871);
const EXE = process.env.CHROME_PATH || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';

const results = [];
const check = (n, c, extra) => { results.push(!!c); console.log((c ? '  ✓ ' : '  ✗ ') + n + (!c && extra ? ' —— ' + extra : '')); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function buildRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, stdio: 'pipe' });
  g('init', '-q', '-b', 'main');
  for (const f of ['t1.js', 't2.js']) fs.writeFileSync(path.join(dir, f), 'export const v = 1;\n');
  g('add', '.'); g('commit', '-q', '-m', 'base');
  g('checkout', '-q', '-b', 'feature');
  for (const f of ['t1.js', 't2.js']) fs.writeFileSync(path.join(dir, f), 'export const v = 2;\n');
  g('commit', '-q', '-am', 'change');
}

// 假模型：说明阶段每次 400ms（让旅程一定在说明之后才开始），旅程的骨架/填肉也走这里
function startFakeModel() {
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', async () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch (e) { body = {}; }
      const text = (body.messages || []).map(m => m.content || '').join('\n');
      const ids = [...new Set([...text.matchAll(/\[HUNK_ID\]\s*([0-9a-f]{8})/g)].map(m => m[1]))];
      await sleep(400);
      // 旅程每次都会要求 JSON；说明要的是 ### 小节。同时给出两种形状，哪个能解析就用哪个
      const content = ids.length
        ? ids.map(id => ['### ' + id + ' stub @@ stub', '**改动逻辑**：stub', '**为什么这样改**：测试', '**影响面**：无', '**风险点**：无'].join('\n')).join('\n\n')
        : '{"order":[],"modules":[],"knowledge":[],"nodes":{}}';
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
    console.log('勾选旅程 → 说明跑完后旅程要自动出现（v2.15.7）');
    buildRepo(REPO);
    fake = await startFakeModel();
    fs.mkdirSync(APP, { recursive: true });
    execFileSync('rsync', ['-a', '--exclude', 'data', APP_SRC + '/', APP + '/'], { stdio: 'pipe' });
    fs.writeFileSync(path.join(APP, 'config.yaml'), 'title: JRAUTO\nauth:\n  enabled: false\n', 'utf8');
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(path.join(DATA, 'settings.json'), JSON.stringify({
      provider: 'custom', baseUrl: 'http://127.0.0.1:' + fake.port, apiKey: 'k', model: 'stub',
      reviewModels: [], reviewAgents: []
    }, null, 2), 'utf8');

    let port = 0;
    for (let p = WANT_PORT; p < WANT_PORT + 12; p++) {
      try { await fetch('http://127.0.0.1:' + p + '/api/version'); } catch (e) { port = p; break; }
    }
    if (!port) throw new Error(WANT_PORT + '~' + (WANT_PORT + 11) + ' 都被占用');
    server = spawn(process.execPath, ['server.js', String(port)], {
      cwd: APP, env: Object.assign({}, process.env, { CRV_CONFIG: path.join(APP, 'config.yaml') }),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let log = '';
    server.stdout.on('data', d => { log += String(d); });
    server.stderr.on('data', d => { log += String(d); });
    let up = false;
    for (let i = 0; i < 80; i++) {
      try { const r = await httpJson(port, 'GET', '/api/version'); if (r.json && r.json.pid === server.pid) { up = true; break; } } catch (e) { /* 等 */ }
      await sleep(150);
    }
    if (!up) throw new Error('实例没起来：\n' + log.slice(-600));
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
    await page.waitForFunction(() => document.querySelectorAll('#fileTree .titem.file').length === 2, null, { timeout: 30000 });
    await page.waitForTimeout(300);

    // 勾选状态：默认就是勾上的，这里显式确认一遍（用户的说法是「我已经选择了」）
    await page.click('#btnGenerate');
    await page.waitForTimeout(500);
    const chk = await page.evaluate(() => {
      const el = document.getElementById('chkJourney');
      return el ? !!el.checked : null;
    });
    check('「同时生成代码走读旅程」默认是勾上的（用户确实选了）', chk === true, String(chk));

    const waitMask = async id => !!(await page.waitForFunction(sel => {
      const el = document.querySelector(sel);
      return !!el && !el.classList.contains('hidden');
    }, '#' + id, { timeout: 8000 }).catch(() => null));
    await waitMask('costMask');
    await page.click('#btnCostGo');
    if (await waitMask('intentWarnMask')) await page.click('#btnIntentWarnGo');

    // 等服务端：这个 key 下的任务全部结束（说明 + 自动串联的旅程）
    const keyOf = async () => page.evaluate(() => {
      const b = document.querySelector('#jobBar .progress[data-key]');
      return b ? b.dataset.key : '';
    });
    let key = '';
    for (let i = 0; i < 40 && !key; i++) { key = await keyOf(); if (!key) await sleep(200); }
    check('拿到本次评审的 key', !!key, key);

    let jobsSeen = [];
    for (let i = 0; i < 200; i++) {
      const r = await httpJson(port, 'GET', '/api/jobs?key=' + encodeURIComponent(key));
      jobsSeen = (r.json && r.json.jobs) || [];
      const types = jobsSeen.map(j => j.type + ':' + j.status);
      if (types.some(t => t.startsWith('journey:')) && jobsSeen.every(j => ['done', 'failed', 'canceled'].includes(j.status))) break;
      await sleep(300);
    }
    check('服务端确实跑了一个 journey 任务', jobsSeen.some(j => j.type === 'journey'), JSON.stringify(jobsSeen.map(j => j.type + ':' + j.status)));
    const jr = await httpJson(port, 'GET', '/api/journey?key=' + encodeURIComponent(key));
    check('服务端产物里已经有旅程（order 不为空）',
      !!(jr.json && jr.json.journey && jr.json.journey.order && jr.json.journey.order.length),
      JSON.stringify(jr.json && jr.json.journey && jr.json.journey.order));

    // 关键断言：**不刷新页面**，抽屉里就应该能看到旅程
    let drawer = { nodes: 0, cover: '', empty: '' };
    for (let i = 0; i < 40; i++) {
      drawer = await page.evaluate(() => {
        const tab = document.getElementById('jrTab');
        if (tab && !tab.classList.contains('open')) tab.click();
        const nodes = document.querySelectorAll('#jrFlow .jr-node').length;
        return {
          nodes,
          cover: (document.getElementById('jrCoverChip') || {}).textContent || '',
          empty: (document.querySelector('#jrFlow .jr-empty, #jrDrawer .empty') || {}).textContent || ''
        };
      });
      if (drawer.nodes > 0) break;
      await sleep(250);
    }
    check('说明跑完后，抽屉里自动出现旅程节点（不需要手动刷新页面）',
      drawer.nodes > 0, JSON.stringify(drawer));
    check('覆盖 chip 与说明覆盖面一致（2/2）', /2\/2/.test(drawer.cover || ''), drawer.cover);

    // 再验证一次手动刷新是能看到的（说明产物本身没问题，问题在前端要不要刷新）
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(600);
    await page.evaluate(() => { const t = document.getElementById('jrTab'); if (t && !t.classList.contains('open')) t.click(); });
    const afterReload = await page.evaluate(() => document.querySelectorAll('#jrFlow .jr-node').length);
    check('刷新页面后能看到旅程（对照：产物在，只是没自动刷新）', afterReload > 0, String(afterReload));

    check('无前端脚本错误', errs.length === 0, errs.slice(0, 3).join(' | '));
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
