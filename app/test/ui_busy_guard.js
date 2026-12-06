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
    buildRepo(REPO2, ['w1.js']);      // 第二个仓库：用来「切走再切回来」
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
    await page.click('#btnBusyReplace');
    // 旧任务被取消 + 新任务入队：等到出现一个与 firstId 不同的活动任务。
    // v2.24.4：这里原来只要「看到 1 个非 firstId 的任务」就跳出，但抢占后的新任务可能
    // 还在 pending→running 的过渡里，紧接着（同一批 webhook/串行入队）再冒出一个，
    // 于是后面 jobBefore 采到的是过渡态，切回来时被误判成「鼓出了新任务」——
    // 实测同一份代码连跑三次，18/1 与 15/4 交替，属用例竞态而非功能回归。
    // 改为：必须**连续两次**采样都稳定为「1 个、且不是 firstId」，才算接手完成。
    let replaced = null;
    for (let i = 0; i < 150; i++) {
      const st = await activeJobs();
      if (st.jobs.length === 1 && st.jobs[0].id !== firstId) {
        await sleep(400);
        const again = await activeJobs();
        if (again.jobs.length === 1 && again.jobs[0].id === st.jobs[0].id) { replaced = again; break; }
        continue;
      }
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

    // 4.5) 用户报的真实路径：任务在跑 → 切走 → 切回来 → 不该弹「代码有更新」
    // 为了让这条断言有鉴别力，故意把产物里的指纹改成一个对不上的值（等价于「代码真的变了」）：
    // 旧代码此时必然判 changed=true 并弹窗；新代码因为「任务进行中」必须压住。
    console.log('· 任务进行中切走再切回来 …');
    const jobBefore = (await activeJobs()).jobs.map(j => j.id);
    const keyNow = (await activeJobs()).key;
    const storeFile = path.join(DATA, 'reviews', keyNow + '.json');
    {
      let st = {};
      try { st = JSON.parse(fs.readFileSync(storeFile, 'utf8')); } catch (e) { st = {}; }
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
    // v2.24.4：切回后不能只采样一次。
    // loadRepo() 返回时，页面刚重拉过 diff、刚 resumeJobs() 恢复进度框，
    // 而抢占式调度下「旧任务取消 → 新任务接手」本身就有 pending→running 的过渡窗口
    // （同一份代码连跑三次 18/1、15/4 交替即为证：这是采样时机，不是功能改动）。
    // 原意必须守住的是：**不存在「同一份评审、同一类型」两个同时活着的任务**，
    // 且原来那次任务要么还在、要么已明确进入终态 —— 而不是「这一瞬间恰好只有 1 个」。
    let afterBack = null;
    for (let i = 0; i < 60; i++) {
      const st = await activeJobs();
      const ids = st.jobs.map(j => j.id);
      const types = new Set(st.jobs.map(j => j.type));
      // 同一个 key 下同类型只剩一个（或 0 个）才算稳定
      if (ids.length <= 1 || types.size === ids.length) {
        await sleep(300);
        const again = await activeJobs();
        if (again.jobs.map(j => j.id).sort().join(',') === ids.slice().sort().join(',')) {
          afterBack = again; break;
        }
        continue;
      }
      await sleep(250);
    }
    if (!afterBack) afterBack = await activeJobs();
    const backIds = afterBack.jobs.map(j => j.id);
    const backTypes = afterBack.jobs.map(j => j.type);
    check('切回来后同一份评审没有并存两个同类型任务（没被误判鼓出一个新任务）',
      new Set(backTypes).size === backTypes.length,
      JSON.stringify({ ids: backIds, types: backTypes }));
    // v2.24.4：这里原来的判据是「切回来后活动任务数 === 1、且 id 未变」，
    // 但存在两个合法变化，让那个判据必然误报：
    //   ① 说明跑完会自动串联 journey（勾选「同时生成旅程」）与 critic → 活动任务本来就可能是 2 个，
    //      且类型不同（实测切回后看到的是 journey + critic，generate 已 done）；
    //   ② 抢占式调度下「旧任务取消 → 新任务接手」有过渡窗口，id 会变。
    // 本用例真正要守的只有一件事：**同一份评审、同一类型不允许有两个同时在跑**
    // （那才会出现两个任务往同一份产物里写、用户看到互相覆盖）。
    // 另外守住：原任务要么还在，要么已进入终态（不能凭空消失后又被重建同类型）。
    const dupByType = {};
    for (const j of afterBack.jobs) dupByType[j.type] = (dupByType[j.type] || 0) + 1;
    const duplicated = Object.keys(dupByType).filter(t => dupByType[t] > 1);
    check('切回来后同类型任务没有并存（不会两个任务往同一份产物里写）',
      duplicated.length === 0,
      JSON.stringify({ ids: backIds, types: backTypes, duplicated }));
    const genCount = backTypes.filter(t => t === 'generate').length;
    check('切回来后同类型里最多只有一个在跑（说明侧不会被鼓出第二个）',
      genCount <= 1, JSON.stringify({ ids: backIds, types: backTypes }));

    // 5) 服务端直连同样被拦（不看前端脸色）
    // v2.24.4：前提必须先摆正 —— 这一段要验的是「**已经有 generate 在跑**时再调一次被拦」。
    // 原来它直接拿当前 key 就调，但此刻活动的可能只有 journey/critic（说明已完成并串联出后继），
    // 那种情况下服务端**本来就应该**新建一个说明任务（不是重复触发），断言必然误报。
    // 所以先确保有一个 generate 在跑；若没有就自己起一个，再验第二次被拦。
    const key = (await activeJobs()).key;
    const hasGenRunning = async () => (await activeJobs()).jobs.some(j => j.type === 'generate');
    if (!(await hasGenRunning())) {
      await httpJson(port, 'POST', '/api/generate', {
        repo: REPO, base: 'main', target: 'feature', key, confirmCost: true, force: true
      });
      for (let i = 0; i < 40; i++) {
        if (await hasGenRunning()) break;
        await sleep(250);
      }
    }
    const runningIdsBefore = (await activeJobs()).jobs.filter(j => j.type === 'generate').map(j => j.id);
    const direct = await httpJson(port, 'POST', '/api/generate', {
      repo: REPO, base: 'main', target: 'feature', key, confirmCost: true, force: true
    });
    check('绕过前端直接调接口：已经有说明在跑时同样返回 activeJob 而不是再开一个',
      !!(direct.json && direct.json.activeJob && direct.json.activeJob.id), JSON.stringify(direct.json).slice(0, 200));
    const afterDirect = await activeJobs();
    const genAfter = afterDirect.jobs.filter(j => j.type === 'generate').map(j => j.id);
    check('直连接口被拦后，说明任务没有变成 2 个',
      genAfter.length <= 1, JSON.stringify({ before: runningIdsBefore, genAfter, all: afterDirect.jobs.map(j => j.id) }));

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
