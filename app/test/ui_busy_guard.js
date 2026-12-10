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
const REPO2 = path.join(WORK, 'repo2');
const WANT_PORT = Number(process.env.PORT || 8841);
const EXE = process.env.CHROME_PATH || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';

const results = [];
const check = (n, c, extra) => { results.push(!!c); console.log((c ? '  ✓ ' : '  ✗ ') + n + (!c && extra ? ' —— ' + extra : '')); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function buildRepo(dir, files) {
  const list = files || ['q1.js', 'q2.js', 'q3.js'];
  fs.mkdirSync(dir, { recursive: true });
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, stdio: 'pipe' });
  g('init', '-q', '-b', 'main');
  for (const f of list) fs.writeFileSync(path.join(dir, f), 'export const v = 1;\n');
  g('add', '.');
  g('commit', '-q', '-m', 'base');
  g('checkout', '-q', '-b', 'feature');
  for (const f of list) fs.writeFileSync(path.join(dir, f), 'export const v = 2;\n');
  g('commit', '-q', '-am', 'change');
}

// 第一处等测试确认收到停止请求才返回，其余处留给接手任务，直至完成切换评审的断言。
function startFakeModel() {
  let finishFirst, finishRest, firstId;
  const first = new Promise(resolve => { finishFirst = resolve; });
  const rest = new Promise(resolve => { finishRest = resolve; });
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', async () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch (e) { body = {}; }
      const text = (body.messages || []).filter(m => m.role === 'user').map(m => m.content || '').join('\n');
      const ids = [...new Set([...text.matchAll(/\[HUNK_ID\]\s*([0-9a-f]{8})/g)].map(m => m[1]))];
      if (ids.length) {
        firstId ||= ids[0];
        await (ids[0] === firstId ? first : rest);
      }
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
  return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, finishFirst, finishRest })));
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
    buildRepo(REPO2, ['w1.js']);      // 第二个仓库：用来「切走再切回来」
    fake = await startFakeModel();

    fs.mkdirSync(APP, { recursive: true });
    execFileSync('rsync', ['-a', '--exclude', 'data', APP_SRC + '/', APP + '/'], { stdio: 'pipe' });
    fs.writeFileSync(path.join(APP, 'config.yaml'), 'title: BUSY\nauth:\n  enabled: false\n', 'utf8');
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(path.join(DATA, 'settings.json'), JSON.stringify({
      provider: 'custom', baseUrl: 'http://127.0.0.1:' + fake.port, apiKey: 'k', model: 'stub',
      reviewModels: [], reviewAgents: [], concurrency: { intra: { model: 1, agent: 1 } }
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
    const diffResponse = page.waitForResponse(r => new URL(r.url()).pathname === '/api/diff' && r.request().method() === 'POST');
    await page.click('#btnDiff');
    const reviewKey = (await (await diffResponse).json()).key;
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
      const r = await httpJson(port, 'GET', '/api/jobs?key=' + encodeURIComponent(reviewKey) + '&active=1');
      if (r.status !== 200) throw Error('查询活动任务失败：' + r.text);
      return { key: reviewKey, jobs: r.json.jobs };
    };
    // 载入某个仓库的差异（换仓库前先把自动折叠的配置区展开）
    async function loadRepo(repo, wantFile) {
      if (await page.evaluate(() => document.getElementById('cfgSection').classList.contains('folded'))) {
        await page.click('#btnCfgFold');
        await page.waitForTimeout(250);
      }
      await page.fill('#repoPath', repo);
      await page.click('#btnLoadRepo');
      await page.waitForTimeout(800);
      await page.fill('#baseBranch', 'main');
      await page.fill('#targetBranch', 'feature');
      await page.click('#btnDiff');
      await page.waitForFunction(name => {
        const names = [...document.querySelectorAll('#fileTree .fname')].map(e => e.textContent);
        return names.includes(name);
      }, wantFile, { timeout: 30000 });
      await page.waitForTimeout(300);
    }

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
    const replacementResponse = page.waitForResponse(r => new URL(r.url()).pathname === '/api/generate' &&
      r.request().postDataJSON()?.replaceActive === true);
    await page.click('#btnBusyReplace');
    const readFirst = async () => (await httpJson(port, 'GET', '/api/job?id=' + firstId)).json;
    let old = await readFirst();
    for (let i = 0; i < 60 && !old.canceled; i++) { await sleep(50); old = await readFirst(); }
    check('旧任务收到停止请求时尚未退出，新说明尚未入队',
      old.canceled && !old.done && !(await activeJobs()).jobs.some(j => j.type === 'generate' && j.id !== firstId));
    fake.finishFirst();
    const replacement = await (await replacementResponse).json();
    const retired = await readFirst();
    check('旧任务进入取消终态后替换请求返回新任务号',
      retired.status === 'canceled' && !!replacement.jobId && replacement.jobId !== firstId, JSON.stringify(replacement));
    check('替换请求结束后成本窗和占用提示均已关闭',
      await page.isHidden('#costMask') && await page.isHidden('#busyMask'));
    // 第二个模型请求仍在等待，只有替换成功才可能看到这个 ID。
    const replaced = await activeJobs();
    check('选「停掉它并重新生成」→ 唯一活动任务接手剩下的两个文件',
      replaced.jobs.length === 1 && replaced.jobs[0].id === replacement.jobId &&
      replaced.jobs[0].type === 'generate' && /2 个文件/.test(replaced.jobs[0].label), JSON.stringify(replaced.jobs));
    check('旧任务终态时间不晚于新任务入队时间',
      Date.parse(retired.updatedAt) <= Date.parse(replaced.jobs[0]?.createdAt),
      JSON.stringify({ retired: retired.updatedAt, enqueued: replaced.jobs[0]?.createdAt }));

    const onlyReplacement = id => {
      const live = document.querySelectorAll('#jobBar .progress:not([data-finished="1"])');
      return live.length === 1 && live[0].dataset.jobId === id;
    };
    check('页面上最终只有 1 个在跑的进度框，且是新任务',
      !!replacement.jobId && !!await page.waitForFunction(onlyReplacement, replacement.jobId, { timeout: 8000 }).catch(() => null),
      JSON.stringify(await boxes()));

    // 4.5) 用户报的真实路径：任务在跑 → 切走 → 切回来 → 不该弹「代码有更新」
    // 为了让这条断言有鉴别力，故意把产物里的指纹改成一个对不上的值（等价于「代码真的变了」）：
    // 旧代码此时必然判 changed=true 并弹窗；新代码因为「任务进行中」必须压住。
    console.log('· 任务进行中切走再切回来 …');
    const storeFile = path.join(DATA, 'reviews', reviewKey + '.json');
    {
      const st = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
      st.hunks = st.hunks || {};
      st.contexts = st.contexts || {};
      st.meta = Object.assign({}, st.meta || {}, {
        model: 'inflight-test', generatedAt: '2026-11-01T00:00:00.000Z',
        diffFingerprint: 'deadbeefdeadbeef'      // 故意对不上
      });
      fs.writeFileSync(storeFile, JSON.stringify(st, null, 2), 'utf8');
    }
    // 直接打接口确认：任务进行中即使指纹对不上，也不许判「代码有更新」
    const diffNow = await httpJson(port, 'POST', '/api/diff', { repo: REPO, base: 'main', target: 'feature' });
    check('进行中 + 指纹对不上 → 接口返回 stale.running=true 且 changed=false',
      !!(diffNow.json && diffNow.json.stale && diffNow.json.stale.running === true && diffNow.json.stale.changed === false),
      JSON.stringify(diffNow.json && diffNow.json.stale));
    await loadRepo(REPO2, 'w1.js');
    check('切到另一个仓库正常加载（w1.js）',
      await page.evaluate(() => [...document.querySelectorAll('#fileTree .fname')].map(e => e.textContent).join(',') === 'w1.js'),
      await page.evaluate(() => [...document.querySelectorAll('#fileTree .fname')].map(e => e.textContent).join(',')));
    await loadRepo(REPO, 'q1.js');
    const backState = await page.evaluate(() => ({
      staleMask: !document.getElementById('staleMask').classList.contains('hidden'),
      cfgMsg: (document.getElementById('cfgMsg') || {}).textContent || '',
      boxes: document.querySelectorAll('#jobBar .progress').length
    }));
    check('切回原来那份评审：没有弹「代码有更新」（进行中缺说明不算代码变了）',
      backState.staleMask === false, JSON.stringify(backState));
    const afterBack = await activeJobs();
    check('切回后同一份评审仍只有原来的接手任务',
      afterBack.jobs.length === 1 && afterBack.jobs[0].id === replacement.jobId &&
      await page.waitForFunction(onlyReplacement, replacement.jobId, { timeout: 8000 }).then(() => true, () => false),
      JSON.stringify(afterBack.jobs));

    // 5) 从 API 重复提交，仍应返回同一个活动任务。
    const direct = await httpJson(port, 'POST', '/api/generate', {
      repo: REPO, base: 'main', target: 'feature', key: reviewKey, confirmCost: true, force: true
    });
    check('绕过前端直接调接口：返回正在接手的说明任务', direct.json?.activeJob?.id === replacement.jobId &&
      !!replacement.jobId, JSON.stringify(direct.json));
    const afterDirect = await activeJobs();
    check('直连接口被拦后，说明任务仍只有一个',
      afterDirect.jobs.length === 1 && afterDirect.jobs[0].id === replacement.jobId, JSON.stringify(afterDirect.jobs));

    check('无前端脚本错误', errs.length === 0, errs.slice(0, 3).join(' | '));
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  } catch (e) {
    console.error('异常：', e.message);
    results.push(false);
  } finally {
    try { if (browser) await browser.close(); } catch (e) { /* 忽略 */ }
    try { if (server && !server.killed) server.kill('SIGKILL'); } catch (e) { /* 忽略 */ }
    if (fake) { fake.finishFirst(); fake.finishRest(); fake.srv.close(); }
    try { fs.rmSync(WORK, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }
  const fail = results.filter(x => !x).length;
  console.log('\n结果：' + (results.length - fail) + ' 通过，' + fail + ' 失败（' + ((Date.now() - t0) / 1000).toFixed(1) + 's）');
  process.exit(fail ? 1 : 0);
})();
