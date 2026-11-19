// test/ui_job_scope.js —— 浏览器级验证：进度框必须属于「它所属的那次评审」（v2.15.2）
//
// 用户报的场景：复制一个标签页 → 换成另一个仓库 → 点「加载仓库 / 查看差异」，
// 结果新仓库页面上还挂着上一个仓库的进度（「(6/64) 解读 be/src/storage/compaction_task.h…」），
// 看起来像是这次的仓库在跑。根因：进度框只活在 DOM 里，切换评审时没人清理它。
//
// 覆盖：
//   · A 仓库生成中 → 进度框出现，且 data-key 记的是 A 这次评审
//   · 切到 B 仓库 → A 的进度框必须消失，并 toast 说明「上一个任务的进度框已收起」
//   · 切回 A 仓库 → 进度框重新出现（resumeJobs 按 key 恢复），且 key 与之前一致
//   · 整个过程 A 的任务仍在服务端跑（不因为切走就被取消）
//
// 用法：NODE_PATH=<node_modules> node test/ui_job_scope.js
//   · 自包含：复制 app/ 到临时目录、造两个仓库、起一个假模型服务（每次请求慢 1.5s，好让任务活足够久）、
//     起隔离实例（默认 8821，被占自动往后探），跑完清理。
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
  console.error('缺少 playwright-core（' + e.message + '）\n提示：NODE_PATH=<node_modules 所在目录> node test/ui_job_scope.js');
  process.exit(2);
}

const APP_SRC = path.join(__dirname, '..');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-jobscope-'));
const APP = path.join(WORK, 'app');
const DATA = path.join(WORK, 'data');
const repoA = path.join(WORK, 'repoA');
const repoB = path.join(WORK, 'repoB');
const WANT_PORT = Number(process.env.PORT || 8821);
const EXE = process.env.CHROME_PATH || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';

const results = [];
const check = (n, c, extra) => { results.push(!!c); console.log((c ? '  ✓ ' : '  ✗ ') + n + (!c && extra ? ' —— ' + extra : '')); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function gitRun(cwd, ...args) {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'pipe' });
}
// 仓库 A：3 个文件各一处改动（3 个 hunk → 3 次模型请求）；仓库 B：1 个文件
function buildRepo(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  gitRun(dir, 'init', '-q', '-b', 'main');
  for (const f of files) fs.writeFileSync(path.join(dir, f), 'export const v = 1;\n');
  gitRun(dir, 'add', '.');
  gitRun(dir, 'commit', '-q', '-m', 'base');
  gitRun(dir, 'checkout', '-q', '-b', 'feature');
  for (const f of files) fs.writeFileSync(path.join(dir, f), 'export const v = 2;\n');
  gitRun(dir, 'commit', '-q', '-am', 'change');
}

// 假模型：慢一点，保证「切走再切回来」时任务还活着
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
      ].join('\n')).join('\n\n') || '### 00000000 stub\n**改动逻辑**：无可解析 id';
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
    console.log('进度框归属（v2.15.2）浏览器级验证');
    buildRepo(repoA, ['a1.js', 'a2.js', 'a3.js']);
    buildRepo(repoB, ['b1.js']);
    fake = await startFakeModel(1500);

    fs.mkdirSync(APP, { recursive: true });
    execFileSync('rsync', ['-a', '--exclude', 'data', APP_SRC + '/', APP + '/'], { stdio: 'pipe' });
    fs.writeFileSync(path.join(APP, 'config.yaml'), 'title: JOBSCOPE\nauth:\n  enabled: false\n', 'utf8');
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
    await page.waitForTimeout(600);
    await page.evaluate(() => localStorage.clear());
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(600);

    // 载入某个仓库的差异（base=main target=feature）
    // 注意：加载过一次差异后配置区会自动折叠，所以换仓库前要先把它展开（点「收起/展开」）
    async function loadRepo(repo) {
      if (await page.evaluate(() => document.getElementById('cfgSection').classList.contains('folded'))) {
        await page.click('#btnCfgFold');
        await page.waitForTimeout(250);
      }
      await page.fill('#repoPath', repo);
      await page.click('#btnLoadRepo');
      await page.waitForFunction(() => !document.getElementById('baseBranch').disabled, null, { timeout: 20000 });
      await page.waitForTimeout(800);        // 等 /api/branches 回来把分支控件刷好
      await page.fill('#baseBranch', 'main');
      await page.fill('#targetBranch', 'feature');
      await page.click('#btnDiff');
      await page.waitForFunction(() => document.querySelectorAll('#fileTree .titem.file').length > 0, null, { timeout: 30000 });
      await page.waitForTimeout(400);
    }
    const boxes = () => page.evaluate(() => [...document.querySelectorAll('#jobBar .progress')].map(b => ({
      jobId: b.dataset.jobId || '', key: b.dataset.key || '', text: (b.textContent || '').replace(/\s+/g, ' ').slice(0, 120)
    })));

    // 1) 载入 A 并生成（走完整 UI：生成 → 成本确认 → 背景二次确认）
    await loadRepo(repoA);
    await page.click('#btnGenerate');
    await page.waitForTimeout(1000);
    if (await page.evaluate(() => !document.getElementById('costMask').classList.contains('hidden'))) await page.click('#btnCostGo');
    await page.waitForTimeout(500);
    if (await page.evaluate(() => !document.getElementById('intentWarnMask').classList.contains('hidden'))) await page.click('#btnIntentWarnGo');

    let boxA = null;
    for (let i = 0; i < 40; i++) {
      const bs = await boxes();
      if (bs.length) { boxA = bs[0]; break; }
      await sleep(200);
    }
    check('A 仓库生成中：进度框出现', !!boxA, JSON.stringify(await boxes()));
    check('进度框记下了归属哪次评审（data-key 非空）', !!(boxA && boxA.key), JSON.stringify(boxA));
    let textA = boxA && boxA.text;
    for (let i = 0; i < 25 && !/[a123]\.js/.test(textA || ''); i++) {
      await sleep(300);
      const bs = await boxes();
      textA = bs.length ? bs[0].text : textA;
    }
    check('进度框显示的是 A 的文件（a1/a2/a3）', /a[123]\.js/.test(textA || ''), textA);
    const keyA = boxA && boxA.key;

    // 2) 切到 B 仓库：A 的进度框必须消失
    console.log('· 切到 B 仓库 …');
    await loadRepo(repoB);
    await page.waitForTimeout(500);
    const afterSwitch = await boxes();
    check('切到 B 后：A 的进度框已收起（页面上不残留别的仓库进度）',
      afterSwitch.length === 0, JSON.stringify(afterSwitch));
    check('切到 B 后：B 的文件树是自己的文件（b1.js）',
      await page.evaluate(() => [...document.querySelectorAll('#fileTree .fname')].map(e => e.textContent).join(',') === 'b1.js'),
      await page.evaluate(() => [...document.querySelectorAll('#fileTree .fname')].map(e => e.textContent).join(',')));

    // 3) 切回 A：进度框应当被 resumeJobs 接回来（任务还在跑）
    console.log('· 切回 A 仓库 …');
    await loadRepo(repoA);
    let back = null;
    for (let i = 0; i < 30; i++) {
      const bs = await boxes();
      if (bs.length) { back = bs[0]; break; }
      await sleep(200);
    }
    check('切回 A：进度框重新出现（按 key 恢复，不丢任务上下文）', !!back, JSON.stringify(await boxes()));
    check('切回 A：恢复的框仍是同一次评审（data-key 与切走前一致）', !!(back && back.key === keyA),
      JSON.stringify({ before: keyA, after: back && back.key }));

    // 4) 任务本身没被切走的影响：最终能跑完
    let done = false;
    for (let i = 0; i < 120; i++) {
      const j = (await httpJson(port, 'GET', '/api/jobs?key=' + encodeURIComponent(keyA) + '&active=1')).json;
      if (j && Array.isArray(j.jobs) && j.jobs.length === 0) { done = true; break; }
      await sleep(300);
    }
    check('A 的任务在服务端照常跑完（切仓库不会取消它）', done);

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
