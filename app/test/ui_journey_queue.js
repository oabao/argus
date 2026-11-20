// test/ui_journey_queue.js —— 「说明正在生成时点重新生成旅程」不该把说明停掉（v2.15.9）
//
// 用户问：运行 AI 生成说明时点「重新生成旅程」会不会冲突？
// v2.15.4 起服务端会拦住（同评审不并行跑两个任务），但当时弹窗的主按钮是「停掉它」——
// 等于为了生成旅程把正在跑的说明任务杀掉。现在改成默认「排队」：
//   · 弹窗多一个主按钮「等它跑完，再自动生成旅程」，「停掉它」降级为次要
//   · 选排队 → 说明任务继续跑完（产物完整）→ 整条链空闲后自动生成旅程
//
// 用法：NODE_PATH=<node_modules> node test/ui_journey_queue.js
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
  console.error('缺少 playwright-core（' + e.message + '）\n提示：NODE_PATH=<node_modules 所在目录> node test/ui_journey_queue.js');
  process.exit(2);
}

const APP_SRC = path.join(__dirname, '..');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-jrq-'));
const APP = path.join(WORK, 'app');
const DATA = path.join(WORK, 'data');
const REPO = path.join(WORK, 'repo');
const REPO2 = path.join(WORK, 'repo2');
const WANT_PORT = Number(process.env.PORT || 8901);
const EXE = process.env.CHROME_PATH || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';

const results = [];
const check = (n, c, extra) => { results.push(!!c); console.log((c ? '  ✓ ' : '  ✗ ') + n + (!c && extra ? ' —— ' + extra : '')); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function buildRepo(dir, files) {
  const list = files || ['c1.js', 'c2.js', 'c3.js'];
  fs.mkdirSync(dir, { recursive: true });
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, stdio: 'pipe' });
  g('init', '-q', '-b', 'main');
  for (const f of list) fs.writeFileSync(path.join(dir, f), 'export const v = 1;\n');
  g('add', '.'); g('commit', '-q', '-m', 'base');
  g('checkout', '-q', '-b', 'feature');
  for (const f of list) fs.writeFileSync(path.join(dir, f), 'export const v = 2;\n');
  g('commit', '-q', '-am', 'change');
}

// 假模型：说明 1.2s/文件；旅程骨架/填肉按输出格式段区分
function startFakeModel() {
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', async () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch (e) { body = {}; }
      const text = (body.messages || []).map(m => m.content || '').join('\n');
      const ids = [...new Set([...text.matchAll(/\[HUNK_ID\]\s*([0-9a-f]{8})/g)].map(m => m[1]))];
      const isMeat = /"nodes":\s*\{/.test(text) && !/"order":\s*\[/.test(text);
      let content;
      if (!isMeat && /"order":\s*\[/.test(text)) {
        content = JSON.stringify({
          order: ids,
          modules: [{ n: '队列模块', summary: '验证「排队生成旅程」是否生效。' }],
          knowledge: [{ lv: '概念', t: '排队', short: '等服务空闲后再跑', full: [['定义', '测试']], why: '测试', where: 'c1.js:1' }]
        });
      } else if (isMeat) {
        const nodes = {};
        for (const id of ids) nodes[id] = { t: '这一处改动', why: 'QUEUE_MARK：说明已经跑完，才可能排到旅程', m: '队列模块' };
        content = JSON.stringify({ nodes, edges: {} });
      } else {
        content = ids.map(id => [
          '### ' + id + ' stub @@ stub', '**改动逻辑**：stub', '**为什么这样改**：测试', '**影响面**：无', '**风险点**：无'
        ].join('\n')).join('\n\n') || '### 00000000 stub\n**改动逻辑**：无';
      }
      await sleep(1200);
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
    console.log('说明生成中点「重新生成旅程」：默认排队，不杀说明（v2.15.9）');
    buildRepo(REPO);
    buildRepo(REPO2, ['d1.js', 'd2.js', 'd3.js']);
    fake = await startFakeModel();
    fs.mkdirSync(APP, { recursive: true });
    execFileSync('rsync', ['-a', '--exclude', 'data', APP_SRC + '/', APP + '/'], { stdio: 'pipe' });
    fs.writeFileSync(path.join(APP, 'config.yaml'), 'title: JRQ\nauth:\n  enabled: false\n', 'utf8');
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(path.join(DATA, 'settings.json'), JSON.stringify({
      provider: 'custom', baseUrl: 'http://127.0.0.1:' + fake.port, apiKey: 'k', model: 'stub',
      reviewModels: [], reviewAgents: []
    }, null, 2), 'utf8');
    let port = 0;
    for (let p = WANT_PORT; p < WANT_PORT + 12; p++) {
      try { await fetch('http://127.0.0.1:' + p + '/api/version'); } catch (e) { port = p; break; }
    }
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
    await page.waitForFunction(() => document.querySelectorAll('#fileTree .titem.file').length === 3, null, { timeout: 30000 });
    await page.waitForTimeout(300);

    // 起一次「只生成说明」（关掉同时生成旅程，保证场景干净）
    await page.click('#btnGenerate');
    await page.waitForTimeout(600);
    await page.evaluate(() => { const c = document.getElementById('chkJourney'); if (c) c.checked = false; });
    await page.click('#btnCostGo');
    await page.waitForTimeout(400);
    if (await page.evaluate(() => !document.getElementById('intentWarnMask').classList.contains('hidden'))) await page.click('#btnIntentWarnGo');
    await page.waitForFunction(() => !!document.querySelector('#jobBar .progress'), null, { timeout: 15000 });
    await page.waitForTimeout(600);
    const key = await page.evaluate(() => {
      const b = document.querySelector('#jobBar .progress[data-key]');
      return b ? b.dataset.key : '';
    });
    const jobsNow = async () => (await httpJson(port, 'GET', '/api/jobs?key=' + encodeURIComponent(key))).json.jobs || [];
    const before = await jobsNow();
    const genJob = (before.find(j => j.type === 'generate') || {}).id;
    check('说明任务正在跑', !!genJob && before.some(j => j.id === genJob && j.status === 'running'), JSON.stringify(before.map(j => j.type + ':' + j.status)));

    // 点「重新生成旅程」
    // `#jrTab` 是开/关切换，所以只在抽屉真的关着时才点（否则会把抽屉关掉，`#jrRegen` 不可见）
    await page.evaluate(() => {
      const dr = document.getElementById('jrDrawer');
      if (dr && dr.classList.contains('hidden')) document.getElementById('jrTab').click();
    });
    await page.waitForFunction(() => {
      const b = document.getElementById('jrRegen');
      return !!b && b.offsetParent !== null;
    }, null, { timeout: 8000 });
    await page.click('#jrRegen');
    const busy = await page.waitForFunction(() => {
      const el = document.getElementById('busyMask');
      return el && !el.classList.contains('hidden');
    }, null, { timeout: 8000 }).catch(() => null);
    check('弹出「已有一个任务在跑」窗（服务端拦住，不会并行）', !!busy);
    const modal = await page.evaluate(() => ({
      what: (document.getElementById('busyWhat') || {}).textContent || '',
      queueShown: !document.getElementById('btnBusyQueue').classList.contains('hidden'),
      queueText: (document.getElementById('btnBusyQueue') || {}).textContent || '',
      replacePrimary: document.getElementById('btnBusyReplace').classList.contains('primary')
    }));
    check('弹窗提供「等它跑完，再自动生成旅程」按钮', modal.queueShown && /自动生成旅程/.test(modal.queueText), JSON.stringify(modal));
    check('「停掉它」降级为次要按钮（不把「杀说明」摆成主选项）', modal.replacePrimary === false, String(modal.replacePrimary));
    check('弹窗说明跑完后会自动接着生成旅程', /自动接着生成走读旅程/.test(modal.what), modal.what);

    // 选排队
    await page.click('#btnBusyQueue');
    await page.waitForTimeout(600);
    check('选排队后弹窗关闭', await page.evaluate(() => document.getElementById('busyMask').classList.contains('hidden')));
    const afterQueue = await jobsNow();
    check('说明任务没有被取消（仍在跑或已正常结束，status 不是 canceled）',
      afterQueue.some(j => j.id === genJob && j.status !== 'canceled'), JSON.stringify(afterQueue.map(j => j.type + ':' + j.status)));

    // 等说明跑完 + 自动生成旅程
    let genDone = false, jrDone = false;
    for (let i = 0; i < 200; i++) {
      const jobs = await jobsNow();
      const g = jobs.find(j => j.type === 'generate');
      const r = jobs.find(j => j.type === 'journey');
      if (g && g.status === 'done') genDone = true;
      if (r && r.status === 'done') { jrDone = true; break; }
      await sleep(300);
    }
    check('说明任务跑完了（没有被排队操作打断）', genDone);
    check('说明跑完后自动生成了旅程（排队承诺兑现）', jrDone);

    const store = await httpJson(port, 'GET', '/api/store?key=' + encodeURIComponent(key));
    check('说明产物完整（3 处说明都在）',
      !!(store.json && store.json.hunks && Object.keys(store.json.hunks).length === 3),
      JSON.stringify(store.json && Object.keys(store.json.hunks || {}).length));
    const jr = await httpJson(port, 'GET', '/api/journey?key=' + encodeURIComponent(key));
    check('旅程产物有节点（order 非空）',
      !!(jr.json && jr.json.journey && jr.json.journey.order && jr.json.journey.order.length === 3),
      JSON.stringify(jr.json && jr.json.journey && jr.json.journey.order));
    // 客户端轮询有 1.2s 间隔：等它把产物刷进抽屉（最多等 8s），不是立刻数 DOM
    let jrNodes = 0;
    for (let i = 0; i < 40; i++) {
      jrNodes = await page.evaluate(() => {
        const t = document.getElementById('jrTab');
        if (t && !t.classList.contains('open')) t.click();
        return document.querySelectorAll('#jrFlow .jr-node').length;
      });
      if (jrNodes === 3) break;
      await sleep(200);
    }
    check('界面上旅程也自动出现了（无需手动刷新/再点生成）', jrNodes === 3, String(jrNodes));

    // ---------- 场景 B：误点排队 → 必须能取消，取消后真的不再自动生成 ----------
    console.log('· 场景 B：排队后取消（误点要能撤回）…');
    // 换一个仓库，拿到新的 key（排队是按 key 记的）
    await page.evaluate(() => {
      const cfg = document.getElementById('cfgSection');
      if (cfg.classList.contains('folded')) document.getElementById('btnCfgFold').click();
    });
    await page.waitForTimeout(250);
    await page.fill('#repoPath', REPO2);
    await page.click('#btnLoadRepo');
    await page.waitForTimeout(900);
    await page.fill('#baseBranch', 'main');
    await page.fill('#targetBranch', 'feature');
    await page.click('#btnDiff');
    await page.waitForFunction(() => {
      const names = [...document.querySelectorAll('#fileTree .fname')].map(e => e.textContent);
      return names.includes('d1.js');
    }, null, { timeout: 30000 });
    await page.waitForTimeout(300);

    // 起说明
    await page.click('#btnGenerate');
    await page.waitForTimeout(600);
    await page.evaluate(() => { const c = document.getElementById('chkJourney'); if (c) c.checked = false; });
    await page.click('#btnCostGo');
    await page.waitForTimeout(400);
    if (await page.evaluate(() => !document.getElementById('intentWarnMask').classList.contains('hidden'))) await page.click('#btnIntentWarnGo');
    await page.waitForFunction(() => !!document.querySelector('#jobBar .progress'), null, { timeout: 15000 });
    const key2 = await page.evaluate(() => {
      const b = document.querySelector('#jobBar .progress[data-key]');
      return b ? b.dataset.key : '';
    });
    const jobs2 = async () => (await httpJson(port, 'GET', '/api/jobs?key=' + encodeURIComponent(key2))).json.jobs || [];

    // 点重新生成旅程 → 排队
    // 注意：`#jrTab` 是开/关切换，抽屉的开合状态会从场景 A 带过来（说明跑完自动 `jrOpen`、
    // 但换仓库/看说明卡都可能把它关掉），直接 click 有可能反而把抽屉关了 → `#jrRegen` 不可见
    // → Playwright 点它要等到超时才报错。所以这里先看真实开合状态，只在关着时才点开。
    await page.evaluate(() => {
      const dr = document.getElementById('jrDrawer');
      if (dr && dr.classList.contains('hidden')) document.getElementById('jrTab').click();
    });
    await page.waitForFunction(() => {
      const b = document.getElementById('jrRegen');
      return !!b && b.offsetParent !== null;      // 真的可见（不是 display:none / 抽屉关着）
    }, null, { timeout: 8000 });
    await page.click('#jrRegen');
    await page.waitForFunction(() => {
      const el = document.getElementById('busyMask');
      return el && !el.classList.contains('hidden');
    }, null, { timeout: 8000 });
    await page.click('#btnBusyQueue');
    await page.waitForTimeout(500);

    const barOn = await page.evaluate(() => {
      const bar = document.getElementById('jrQueueBar');
      return { hidden: bar.classList.contains('hidden'), text: (bar.textContent || '').replace(/\s+/g, ' ').trim() };
    });
    check('排队后抽屉里有可见的「已排队」状态条', barOn.hidden === false && /已排队/.test(barOn.text), JSON.stringify(barOn));
    check('状态条上带「取消排队」按钮',
      await page.evaluate(() => !!document.getElementById('jrQueueCancel') && !document.getElementById('jrQueueCancel').disabled));

    // 取消排队
    await page.click('#jrQueueCancel');
    await page.waitForTimeout(400);
    const barOff = await page.evaluate(() => document.getElementById('jrQueueBar').classList.contains('hidden'));
    check('点「取消排队」后状态条消失', barOff === true);

    // 等说明跑完，再等一会儿：不应该冒出 journey 任务
    let gen2Done = false;
    for (let i = 0; i < 200; i++) {
      const jobs = await jobs2();
      const g = jobs.find(j => j.type === 'generate');
      if (g && g.status === 'done') { gen2Done = true; break; }
      await sleep(300);
    }
    check('场景 B：说明任务正常跑完', gen2Done);
    await sleep(2500);                     // 给「排队触发」留足时间窗口（正常会在空闲后立刻触发）
    const jobs2After = await jobs2();
    check('取消排队后**没有**再自动生成旅程', !jobs2After.some(j => j.type === 'journey'),
      JSON.stringify(jobs2After.map(j => j.type + ':' + j.status)));
    const jr2 = await httpJson(port, 'GET', '/api/journey?key=' + encodeURIComponent(key2));
    check('取消排队后该评审的旅程仍为空', !(jr2.json && jr2.json.journey),
      JSON.stringify(jr2.json && jr2.json.journey && jr2.json.journey.order));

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
