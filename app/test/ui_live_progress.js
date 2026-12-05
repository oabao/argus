// test/ui_live_progress.js —— 浏览器级验证：生成进行中就能看到已完成的说明（v2.15.3）
//
// 用户报：进度条说「某个文件生成了」，鼠标放到那处改动上却没有说明，必须等停止或全部生成完才能看到。
// 根因：说明是逐文件落盘的（explainer.mergeSave），但前端只在任务结束时 refreshStore，
// 中途 state.store 还是旧的 → 覆盖标记与说明卡都当「没有说明」。
//
// 覆盖：
//   · 生成进行中（任务未结束）：进度条出现「1/3 处说明」→ 左侧计数与行底色点亮
//   · 悬停那一处：说明卡正文出现（不是「生成说明」按钮），且没有报错
//   · 任务结束后：所有处都点亮，正文完整（回归正常路径）
//
// 用法：NODE_PATH=<node_modules> node test/ui_live_progress.js
//   · 自包含：复制 app/、造一个 3 文件仓库、假模型每请求慢 1.4s（保证有机会在中途悬停）、起隔离实例。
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
  console.error('缺少 playwright-core（' + e.message + '）\n提示：NODE_PATH=<node_modules 所在目录> node test/ui_live_progress.js');
  process.exit(2);
}

const APP_SRC = path.join(__dirname, '..');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-live-'));
const APP = path.join(WORK, 'app');
const DATA = path.join(WORK, 'data');
const REPO = path.join(WORK, 'repo');
const WANT_PORT = Number(process.env.PORT || 8831);
const EXE = process.env.CHROME_PATH || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';

const results = [];
const check = (n, c, extra) => { results.push(!!c); console.log((c ? '  ✓ ' : '  ✗ ') + n + (!c && extra ? ' —— ' + extra : '')); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function buildRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, stdio: 'pipe' });
  g('init', '-q', '-b', 'main');
  for (const f of ['f1.js', 'f2.js', 'f3.js']) fs.writeFileSync(path.join(dir, f), 'export const v = 1;\n');
  g('add', '.');
  g('commit', '-q', '-m', 'base');
  g('checkout', '-q', '-b', 'feature');
  for (const f of ['f1.js', 'f2.js', 'f3.js']) fs.writeFileSync(path.join(dir, f), 'export const v = 2;\n');
  g('commit', '-q', '-am', 'change');
}

// 假模型：每次请求慢 1.4s，保证有足够时间在「第一个文件已完成、任务还没结束」时悬停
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
        '**改动逻辑**：把常量从 1 改成 2，LIVE_MARK 说明已生成',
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
    console.log('生成进行中就能看到说明（v2.15.3）浏览器级验证');
    buildRepo(REPO);
    fake = await startFakeModel(1400);

    fs.mkdirSync(APP, { recursive: true });
    execFileSync('rsync', ['-a', '--exclude', 'data', APP_SRC + '/', APP + '/'], { stdio: 'pipe' });
    fs.writeFileSync(path.join(APP, 'config.yaml'), 'title: LIVE\nauth:\n  enabled: false\n', 'utf8');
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

    // 开始生成：每一步都要等弹窗真的出现（估算是异步的，不能只 sleep 一下就看）
    const waitMask = async (id, ms) => {
      const ok = await page.waitForFunction(sel => {
        const el = document.querySelector(sel);
        return !!el && !el.classList.contains('hidden');
      }, '#' + id, { timeout: ms || 8000 }).catch(() => null);
      return !!ok;
    };
    await page.click('#btnGenerate');
    check('成本确认窗弹出', await waitMask('costMask', 8000));
    // 本用例验证的是「**说明**生成过程中就能看到已完成的那处」。
    // 成本窗里的「同时生成代码走读旅程」默认是勾上的（index.html#chkJourney checked），
    // 而旅程是一份独立任务，它会在说明之后入队并把进度框的内容换掉 ——
    // 那样这里抓到的就是旅程进度，不是说明进度（历史失败即此）。
    // 所以显式取消勾选：只跑说明，才能稳定复现「部分落盘」的窗口。
    await page.evaluate(() => {
      const cb = document.querySelector('#chkJourney');
      if (cb && cb.checked) cb.click();     // 触发 change，让页面状态与勾选一致
    });
    {
      const stillChecked = await page.evaluate(() => {
        const cb = document.querySelector('#chkJourney');
        return !!(cb && cb.checked);
      });
      check('已取消「同时生成走读旅程」（否则进度框会被旅程任务接管）', !stillChecked);
    }
    await page.click('#btnCostGo');
    const warn = await waitMask('intentWarnMask', 4000);
    if (warn) await page.click('#btnIntentWarnGo');
    const started = await page.waitForFunction(() => !!document.querySelector('#jobBar .progress'), null, { timeout: 15000 }).catch(() => null);
    check('生成任务已开始（进度框出现）', !!started);

    // 等「第一处已完成、任务还没结束」的那个窗口
    const midState = async () => page.evaluate(() => {
      const box = document.querySelector('#jobBar .progress');
      const lines = box ? (box.textContent || '').replace(/\s+/g, ' ') : '';
      // 一个 hunk 在 diff 里有多行，按行数会翻倍 —— 这里按 hunkId 去重
      const covered = new Set([...document.querySelectorAll('tr.hunk-row.covered')].map(e => e.dataset.hunkId)).size;
      const totals = [...document.querySelectorAll('#fileTree .cnt')].map(e => e.textContent);
      return {
        lines,
        covered,
        totals,
        finished: !box || box.dataset.finished === '1',
        // 第一处改动的 id（用来悬停）
        firstId: (document.querySelector('#diffView tr.hunk-row[data-hunk-id]') || {}).dataset
          ? document.querySelector('#diffView tr.hunk-row[data-hunk-id]').dataset.hunkId : ''
      };
    });

    // 等「第一处已完成、任务还没结束」的那个窗口。
    //
    // v2.27：任务内并行度生效后（默认 model 3 路），3 个文件几乎同时完成，
    // 「部分落盘」的中间态只有几十毫秒 —— 150ms 轮询根本抓不到（实测连续 90 次都错过）。
    // 这**不是功能退化**：中间态确实存在（进度框会逐个出现 ✓ N/N 处说明），
    // 只是变短了。所以改用浏览器内 MutationObserver 精确捕捉第一次跨过 `covered>=1 且未完成` 的那一刻，
    // 而不是靠外部轮询碰运气。
    await page.evaluate(() => {
      window.__liveMid = null;
      const grab = () => {
        if (window.__liveMid) return;
        const box = document.querySelector('#jobBar .progress');
        if (!box) return;
        const finished = box.dataset.finished === '1';
        const covered = new Set([...document.querySelectorAll('tr.hunk-row.covered')].map(e => e.dataset.hunkId)).size;
        if (finished || covered < 1) return;
        const row = document.querySelector('#diffView tr.hunk-row[data-hunk-id]');
        window.__liveMid = {
          lines: (box.textContent || '').replace(/\s+/g, ' '),
          covered,
          totals: [...document.querySelectorAll('#fileTree .cnt')].map(e => e.textContent),
          finished: false,
          firstId: row && row.dataset ? row.dataset.hunkId : ''
        };
      };
      window.__liveMidObs = new MutationObserver(grab);
      window.__liveMidObs.observe(document.body, {
        subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'data-finished']
      });
      grab();   // 也许此刻已经在窗口里
    });

    let mid = null;
    for (let i = 0; i < 200; i++) {
      mid = await page.evaluate(() => window.__liveMid || null);
      if (mid) break;
      const fin = await page.evaluate(() => {
        const box = document.querySelector('#jobBar .progress');
        return !box || box.dataset.finished === '1';
      });
      if (fin) break;
      await sleep(50);
    }
    await page.evaluate(() => { if (window.__liveMidObs) window.__liveMidObs.disconnect(); });
    if (!mid) {
      console.log('  · 调试：', JSON.stringify(await page.evaluate(() => {
        const box = document.querySelector('#jobBar .progress');
        return {
          boxText: (box ? box.textContent : '').replace(/\s+/g, ' ').slice(0, 400),
          finished: box ? box.dataset.finished : 'no-box',
          rows: document.querySelectorAll('#diffView tr.hunk-row').length,
          coveredRows: document.querySelectorAll('#diffView tr.hunk-row.covered').length,
          treeCounts: [...document.querySelectorAll('#fileTree .cnt')].map(e => e.textContent),
          storeHunks: window.__dbgStore ? 'set' : 'n/a'
        };
      })));
    }
    check('抓到了「生成进行中、已有部分落盘」的窗口（1 ≤ 已点亮 < 3）',
      !!(mid && mid.covered >= 1 && mid.covered < 3), JSON.stringify(mid && { covered: mid.covered, lines: mid.lines.slice(0, 100) }));
    check('进度条此时确实在报「已完成某处」（(n/3) + ✓ x/y 处说明，且任务未结束）',
      !!(mid && /\d\/3\)/.test(mid.lines) && /✓ \d+\/\d+ 处说明/.test(mid.lines) && !mid.finished),
      mid && mid.lines.slice(0, 140));
    check('左侧文件树里已完成的文件计数跟着点亮（出现 1/1）',
      !!(mid && mid.totals.some(t => t === '1/1')), mid && JSON.stringify(mid.totals));

    // 悬停已点亮的那一处 → 卡片里应当有正文
    const firstCoveredId = await page.evaluate(() => {
      const tr = document.querySelector('#diffView tr.hunk-row.covered[data-hunk-id]');
      return tr ? tr.dataset.hunkId : '';
    });
    check('存在已点亮的改动行可供悬停', !!firstCoveredId, firstCoveredId);

    // 只有在「任务还没结束」时才悬停 —— 否则这条断言会变成「任务结束后能看到」，
    // 那是另一件事，也测不出本次修的东西（旧代码的对照就靠这条区分）
    let cardText = '';
    if (mid && firstCoveredId) {
      await page.hover('#diffView tr.hunk-row[data-hunk-id="' + firstCoveredId + '"]');
      for (let i = 0; i < 20; i++) {
        cardText = await page.evaluate(() => {
          const card = document.getElementById('card');
          if (!card || card.classList.contains('hidden')) return '';
          return (document.getElementById('cardBody').textContent || '');
        });
        if (/LIVE_MARK/.test(cardText)) break;
        await sleep(200);
      }
      check('任务还没结束，悬停就能看到这一处的说明正文（不是「生成说明」按钮）',
        /LIVE_MARK/.test(cardText) && !mid.finished, cardText.slice(0, 120));
      check('卡片显式没有落到「还没有说明」的空态',
        !/还没有|点「生成说明」/.test(cardText), cardText.slice(0, 120));
    } else {
      check('任务还没结束，悬停就能看到这一处的说明正文（不是「生成说明」按钮）', false,
        '没抓到「生成中已点亮」的窗口：说明生成过程中根本没有点亮任何一处');
      check('卡片显式没有落到「还没有说明」的空态', false, '同上（未进入任务进行中的窗口）');
    }

    // 等任务结束，全部点亮
    let final = null;
    for (let i = 0; i < 120; i++) {
      final = await midState();
      if (final.finished) break;
      await sleep(300);
    }
    check('任务结束后三处全部点亮', !!(final && final.covered === 3), JSON.stringify(final && final.covered));
    check('任务结束后左侧三个文件计数都是 1/1',
      !!(final && final.totals.filter(t => t === '1/1').length === 3), final && JSON.stringify(final.totals));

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
