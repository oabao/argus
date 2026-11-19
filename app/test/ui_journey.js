// test/ui_journey.js —— 浏览器级验证：代码走读旅程抽屉（v2.14.0）
// 覆盖：入口可用性 / 抽屉默认收起与展开 / 头部三 chip（覆盖·补齐·人工顺序）与来源+降级文案
//       diff 区零注入 / 点节点跳改动处且不弹说明卡 / 三态（confirmed·visited·无）与互斥 / 服务端进度落盘
//       拖拽人工排序 + 落盘 / 刷新后位置与状态记忆 / 概览点阵 / 类型筛选只改视图不改数据 / 空白处与 Esc 收起
//
// 用法：NODE_PATH=<node_modules 所在目录> node test/ui_journey.js
//   · 自包含（一条命令可复现）：把 app/ 复制到 /tmp/jr-ui/app → 写一份免登录 config.yaml →
//     起隔离实例（默认 8795，避开 8798/8799；端口被占时自动往后探一个空闲的，并用 /api/version 的 pid
//     确认连的是自己起的进程）→ 用 test/fixtures/demo-repo（main→feature，3 处改动）
//     经 HTTP 造出「差异 + 走读旅程」→ 跑浏览器断言 → 收尾杀实例、删 /tmp/jr-ui（失败也清理）。
//   · 前置：本机可用的 chromium（playwright-core）与 git。没有任何模型配置 → 旅程走 rule 降级，
//     本测试正是断言这条「无模型也能用」的路径（来源必须如实说「本地规则」）。
//   · 可选环境变量：PORT（首选端口，默认 8795）、JR_WORK（工作目录，默认 /tmp/jr-ui）、
//     CHROME_PATH（chromium 可执行文件）、KEEP=1（失败时保留现场）、SHOT=<png 路径>（截一张图）、
//     JR_BIG=1（额外跑「2000 处改动的全量渲染 + 概览点阵」慢用例；默认跳过，日常 6～8s）。
//   · 不纳入 run_tests（需要浏览器与真实实例），与 test/ui_tree_kbd.js / test/ui_auth.js 同类。
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

let chromium;
try {
  ({ chromium } = require('playwright-core'));
} catch (e) {
  console.error('缺少 playwright-core（' + e.message + '）\n' +
    '提示：NODE_PATH=<node_modules 所在目录> node test/ui_journey.js');
  process.exit(2);
}

const APP_SRC = path.join(__dirname, '..');                       // app/
const WORK = process.env.JR_WORK || '/tmp/jr-ui';
const APP = path.join(WORK, 'app');                               // 隔离副本（实例在这里跑）
const DATA = path.join(WORK, 'data');                             // 隔离站点工作目录
const REPO = path.join(APP, 'test', 'fixtures', 'demo-repo');     // 夹具仓库（main → feature）
const WANT_PORT = Number(process.env.PORT || 8795);               // 首选端口（被占用时自动往后找）
const EXE = process.env.CHROME_PATH || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';

let PORT = WANT_PORT;
let BASE = 'http://127.0.0.1:' + PORT + '/';

const results = [];
const check = (n, c, extra) => {
  results.push(!!c);
  console.log((c ? '  ✓ ' : '  ✗ ') + n + (!c && extra ? ' —— ' + extra : ''));
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

let server = null;
let browser = null;
let serverLog = '';

// ---------- 小工具 ----------
async function http(method, pathname, body) {
  const opt = { method, headers: {} };
  if (body !== undefined) {
    opt.headers['Content-Type'] = 'application/json';
    opt.body = JSON.stringify(body);
  }
  const res = await fetch(BASE + pathname.replace(/^\//, ''), opt);
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (e) { json = null; }
  if (!res.ok) throw new Error(method + ' ' + pathname + ' → HTTP ' + res.status + '：' + text.slice(0, 300));
  return json;
}

async function waitFor(fn, timeoutMs, stepMs) {
  const deadline = Date.now() + (timeoutMs || 5000);
  while (Date.now() < deadline) {
    try { const v = await fn(); if (v) return v; } catch (e) { /* 还没到，继续等 */ }
    await sleep(stepMs || 150);
  }
  return null;
}

async function waitJob(id, timeoutMs) {
  let last = null;
  const done = await waitFor(async () => {
    last = await http('GET', '/api/job?id=' + encodeURIComponent(id));
    return last && last.done ? last : null;
  }, timeoutMs || 90000, 300);
  if (!done) throw new Error('任务未在超时内结束：' + JSON.stringify(last));
  return done;
}

// ---------- 隔离副本 + 实例 ----------
// 端口可能被别的实例占着（团队并行开发时很常见）：逐个往后探一个空闲的，绝不连到别人的实例上；
// 起来之后再用 /api/version 的 pid 核对「响应的确实是我启的进程」。探到的端口也可能在 spawn 之前
// 被别的进程抢走（并发跑测试时真会撞上）→ 绑定失败就换下一个端口重试，最多 4 轮。
const triedPorts = new Set();

async function pickPort() {
  for (let i = 0; i < 12; i++) {
    const p = WANT_PORT + i;
    if (triedPorts.has(p)) continue;
    let busy = false;
    try { await fetch('http://127.0.0.1:' + p + '/api/version'); busy = true; } catch (e) { busy = false; }
    if (busy) continue;
    PORT = p;
    BASE = 'http://127.0.0.1:' + p + '/';
    return p;
  }
  throw new Error('端口 ' + WANT_PORT + '~' + (WANT_PORT + 11) + ' 都被占用，请用 PORT=<空闲端口> 运行');
}

function prepareCopy() {
  fs.rmSync(WORK, { recursive: true, force: true });
  fs.mkdirSync(APP, { recursive: true });
  execFileSync('rsync', ['-a', '--exclude', 'data', APP_SRC + '/', APP + '/'], { stdio: 'pipe' });
  // 免登录 + 独立标题（标题同时用来确认页面真的连的是这个实例）
  fs.writeFileSync(path.join(APP, 'config.yaml'), 'title: JR UI\nauth:\n  enabled: false\n', 'utf8');
}

async function startServer() {
  let lastLog = '';
  for (let attempt = 0; attempt < 4; attempt++) {
    const port = await pickPort();
    triedPorts.add(port);
    const env = Object.assign({}, process.env, { CRV_CONFIG: path.join(APP, 'config.yaml') });
    serverLog = '';
    server = spawn(process.execPath, ['server.js', String(port)], {
      cwd: APP, env, stdio: ['ignore', 'pipe', 'pipe']
    });
    const child = server;
    const collect = d => {
      if (child !== server) return;                      // 已经被换掉的旧进程，日志不再混进来
      serverLog += String(d);
      if (serverLog.length > 20000) serverLog = serverLog.slice(-12000);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('exit', code => collect('\n[server exit ' + code + ']'));
    // 就绪判定：必须是我这个 pid 在回答；进程提前退出（典型：端口刚被别人抢走）→ 立刻换端口重试
    const outcome = await waitFor(async () => {
      if (child.exitCode !== null) return 'exited';
      const r = await fetch(BASE + 'api/version');
      if (!r.ok) return false;
      const j = await r.json();
      return j && j.pid === child.pid ? 'up' : false;
    }, 15000, 200);
    if (outcome === 'up') {
      PORT = port;
      return;
    }
    lastLog = serverLog;
    try { child.kill('SIGKILL'); } catch (e) { /* 忽略 */ }
    await sleep(300);
  }
  throw new Error('实例没起来（试过端口 ' + [...triedPorts].join('/') + '）：\n' + lastLog.slice(-1200));
}

function cleanup() {
  try { if (server && !server.killed) server.kill('SIGKILL'); } catch (e) { /* 忽略 */ }
  if (process.env.KEEP) {
    console.log('（KEEP=1：现场保留在 ' + WORK + '）');
  } else {
    try { fs.rmSync(WORK, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }
}

// ---------- 浏览器侧小工具（都作用于 page） ----------
const nodeIds = () => page.evaluate(() => [...document.querySelectorAll('#jrFlow .jr-node')].map(n => n.dataset.jrId));
const drawerClosed = () => page.evaluate(() => document.getElementById('jrDrawer').classList.contains('hidden'));
const textOf = sel => page.textContent(sel).then(t => (t || '').trim());
const hasClass = (sel, cls) => page.evaluate(([s, c]) => {
  const el = document.querySelector(s);
  return !!el && el.classList.contains(c);
}, [sel, cls]);
const nodeState = id => page.evaluate(i => {
  const n = document.querySelector('#jrFlow .jr-node[data-jr-id="' + i + '"]');
  if (!n) return null;
  return {
    confirmed: n.classList.contains('confirmed'),
    visited: n.classList.contains('visited'),
    on: n.classList.contains('on'),
    selected: n.getAttribute('aria-selected')
  };
}, id);

// 在容器里找一块「空白」（elementFromPoint 命中的就是容器本身）——点它才算点留白
async function blankPoint(sel) {
  return page.evaluate(s => {
    const host = document.querySelector(s);
    if (!host) return null;
    const r = host.getBoundingClientRect();
    const vw = window.innerWidth, vh = window.innerHeight;
    for (let fy = 0.98; fy >= 0.05; fy -= 0.06) {
      for (const fx of [0.5, 0.3, 0.7, 0.1, 0.9]) {
        const x = r.left + r.width * fx, y = r.top + r.height * fy;
        if (x < 1 || y < 1 || x > vw - 2 || y > vh - 2) continue;
        if (document.elementFromPoint(x, y) === host) return { x, y };
      }
    }
    return null;
  }, sel);
}

// ---------- JR_BIG 慢用例的数据注入（默认不跑） ----------
// 造 2000 个 hunk 的 git 仓库太慢也太脆，这里直接往产物文件里注入一份「规模等价」的 store：
// 保留真实 hunks/contexts（页面照常渲染差异），只替换 journey。假 hunkId 用 8 位十六进制
// （normalizeJourney 与前端都按这个格式认），但它们没有对应的差异锚点 —— 所以这条用例
// **只断言渲染与缩放，不点节点跳转**（跳不到会 toast，属预期行为）。
const BIG_N = 2000;

function bigJourney() {
  const order = [];
  const nodes = {};
  for (let i = 0; i < BIG_N; i++) {
    const id = (0x10000000 + i).toString(16);          // 10000000…100007cf，恰好 8 位
    order.push(id);
    nodes[id] = {
      t: '批量改动 ' + (i + 1),
      why: '',
      m: '批量模块',
      f: 'src/bulk/f' + (i % 40) + '.js',
      at: i + 1,
      k: i % 5 === 0 ? 'test' : 'biz',                 // 顺带让类型筛选计数跑一遍 2000 个节点
      c: 0
    };
  }
  return {
    v: 1,
    mode: 'rule',
    order,
    nodes,
    edges: {},
    modules: [{ n: '批量模块', summary: '注入的 ' + BIG_N + ' 处改动，只用于验证规模渲染与缩放。' }],
    knowledge: [
      { lv: '概念', t: '全量渲染', short: '筛选只改视图、缩放只改密度，永不截断或分页。', where: 'public/app.js' },
      { lv: '组件', t: '概览点阵', short: '每处改动一个点，描边色 = 类型，填充色 = 状态。', where: 'public/app.js' }
    ],
    stats: { hunks: BIG_N, coversAll: true, patched: 0, degraded: 'no-llm' },
    at: new Date().toISOString()
  };
}

function injectBigStore(key) {
  const file = path.join(DATA, 'reviews', key + '.json');
  const store = JSON.parse(fs.readFileSync(file, 'utf8'));
  store.journey = bigJourney();
  fs.writeFileSync(file, JSON.stringify(store, null, 2) + '\n', 'utf8');
  return file;
}

let page = null;

(async () => {
  const t0 = Date.now();
  let fatal = null;
  try {
    console.log('代码走读旅程（v2.14.0）浏览器级验证');
    console.log('· 准备隔离副本 + 起实例（首选端口 ' + WANT_PORT + '）…');
    prepareCopy();
    await startServer();
    console.log('  · 实例端口：' + PORT);
    await http('POST', '/api/site/init', { dataDir: DATA });

    // ---------- HTTP 造数据：差异 → 旅程（无模型 → rule 降级，预期路径） ----------
    console.log('· 用夹具仓库造差异与走读旅程 …');
    const d = await http('POST', '/api/diff', { repo: REPO, base: 'main', target: 'feature' });
    const key = d && d.key;
    if (!key) throw new Error('/api/diff 没返回 key：' + JSON.stringify(d).slice(0, 300));
    const gen = await http('POST', '/api/journey/generate', {
      repo: REPO, base: 'main', target: 'feature', key, confirmCost: true
    });
    if (!gen || !gen.jobId) throw new Error('生成任务没拿到 jobId：' + JSON.stringify(gen).slice(0, 300));
    const job = await waitJob(gen.jobId);
    if (job.status !== 'done') throw new Error('生成任务失败：' + JSON.stringify(job).slice(0, 500));

    const j1 = await http('GET', '/api/journey?key=' + key);
    check('旅程已落盘：3 个节点（与 3 处改动严格 1:1）',
      !!(j1 && j1.journey && Array.isArray(j1.journey.order) && j1.journey.order.length === 3),
      JSON.stringify(j1 && j1.journey && j1.journey.order));
    check('无模型路径来源 = rule 且标记了降级（stats.degraded）',
      !!(j1.journey && j1.journey.mode === 'rule' && j1.journey.stats && j1.journey.stats.degraded),
      'mode=' + (j1.journey && j1.journey.mode) + ' stats=' + JSON.stringify(j1.journey && j1.journey.stats));
    check('stats.patched === 0（#jrPatchChip 应保持隐藏的前提）',
      !!(j1.journey.stats && j1.journey.stats.patched === 0), JSON.stringify(j1.journey.stats));
    check('stats.coversAll !== false（头部应显示全覆盖）',
      !!(j1.journey.stats && j1.journey.stats.coversAll !== false), JSON.stringify(j1.journey.stats));

    // ---------- 浏览器阶段 ----------
    console.log('· 打开页面加载同一份差异 …');
    browser = await chromium.launch({ headless: true, executablePath: EXE });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', e => errs.push('pageerror: ' + e.message));
    page.on('console', m => {
      // 404（favicon 等）不算脚本错误；其余 error 一律记录
      if (m.type() === 'error' && !/status of 404/.test(m.text())) errs.push('console: ' + m.text());
    });

    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(600);
    await page.fill('#repoPath', REPO);
    await page.click('#btnLoadRepo');
    await page.waitForFunction(() => !document.getElementById('baseBranch').disabled, null, { timeout: 20000 });
    await page.fill('#baseBranch', 'main');
    await page.fill('#targetBranch', 'feature');
    await page.click('#btnDiff');
    const loaded = await waitFor(() => page.evaluate(() => !document.getElementById('jrTab').disabled), 30000);
    check('差异加载完成（#jrTab 变为可点）', !!loaded);

    // a) 默认收起 + 入口可点
    check('加载差异后抽屉默认收起（#jrDrawer.hidden）', await drawerClosed());

    // b) 展开 + 节点数 + 覆盖 chip
    await page.click('#jrTab');
    const opened = await waitFor(
      () => page.evaluate(() => document.querySelectorAll('#jrFlow .jr-node').length === 3), 15000);
    check('点 #jrTab → 抽屉展开（#jrDrawer 不 hidden 且 #jrRail.open）', !!opened && await page.evaluate(() =>
      !document.getElementById('jrDrawer').classList.contains('hidden') &&
      document.getElementById('jrRail').classList.contains('open')));
    const ids0 = await nodeIds();
    check('节点数 === 3（全量渲染，不截断）', ids0.length === 3, JSON.stringify(ids0));
    check('#jrCoverChip 含 3/3 全覆盖', /3\/3/.test(await textOf('#jrCoverChip')), await textOf('#jrCoverChip'));

    // c) 来源与降级文案 + 补齐 chip 隐藏
    //    注意：#jrSub 里固定有「按逻辑顺序串起来」这句话，不能拿 /逻辑顺序/ 当降级证据（会假绿）；
    //    降级是独立提示条 #jrDegraded（来源 mode 与降级原因分开说，绝不合并成一句）。
    const sub = await textOf('#jrSub');
    check('#jrSub 如实标出「本地规则」来源（mode=rule，不谎称模型生成）',
      /本地规则/.test(sub) && !/模型直连|agent 深读/.test(sub), sub);
    const deg = await page.evaluate(() => {
      const el = document.getElementById('jrDegraded');
      return el ? {
        hidden: el.classList.contains('hidden'),
        text: (el.textContent || '').replace(/\s+/g, ' ').trim(),
        title: el.title || ''
      } : null;
    });
    check('#jrDegraded 降级提示条可见，且说清降级原因（未配置模型 / 按代码顺序）',
      !!(deg && !deg.hidden && /未配置模型|代码顺序/.test(deg.text)), JSON.stringify(deg));
    check('#jrDegraded 的 title 标出 stats.degraded 取值（便于排错）',
      !!(deg && /no-llm/.test(deg.title)), deg && deg.title);
    check('#jrPatchChip 隐藏（patched=0，没有补齐节点）', await hasClass('#jrPatchChip', 'hidden'));
    check('#jrManualChip 初始隐藏（还没拖过顺序）', await hasClass('#jrManualChip', 'hidden'));

    // d) diff 区零注入
    const injected = await page.evaluate(() => {
      const bad = [];
      document.querySelectorAll('#diffView *').forEach(el => {
        for (const c of el.classList) if (c.indexOf('jr-') === 0) bad.push(el.tagName + '.' + c);
      });
      return bad;
    });
    check('#diffView 内零 jr- 类注入（看板零新增）', injected.length === 0, injected.slice(0, 5).join(', '));

    // e) 点第 2 个节点 → 跳改动处、不弹说明卡
    const second = ids0[1];
    await page.click('#jrFlow .jr-node[data-jr-id="' + second + '"]');
    // 差异块是懒渲染的：跳转会给目标文件排一次加载，行到齐后才闪 2.4s —— 所以这里必须轮询，
    // 且空数组要当「还没闪」处理（[] 是真值，直接返回会让等待形同虚设）。
    const flashed = await waitFor(() => page.evaluate(() => {
      const ids = [...document.querySelectorAll('tr.hunk-flash')].map(r => r.dataset.hunkId);
      return ids.length ? ids : null;
    }), 8000, 100);
    check('点第 2 个节点 → 跳到了对应改动（tr.hunk-flash）',
      !!(flashed && flashed.length) && flashed.indexOf(second) >= 0,
      'flashed=' + JSON.stringify(flashed) + ' want=' + second);
    check('#jrCurNo === 2（步数跟着走）', (await textOf('#jrCurNo')) === '2', await textOf('#jrCurNo'));
    check('从旅程跳转不弹说明卡（#card 仍 hidden）', await hasClass('#card', 'hidden'));
    const st2 = await nodeState(second);
    check('当前节点带 on 且 aria-selected=true', !!(st2 && st2.on && st2.selected === 'true'), JSON.stringify(st2));

    // f) 确认：confirmed 与 visited 互斥
    await page.click('#jrFlow .jr-node[data-jr-id="' + second + '"] .jr-ok');
    await page.waitForTimeout(250);
    const st2b = await nodeState(second);
    check('点 .jr-ok → 该节点 confirmed 且不再带 visited（状态互斥）',
      !!(st2b && st2b.confirmed && !st2b.visited), JSON.stringify(st2b));
    check('#jrDoneChip 同步为「已确认 1/3」', /已确认 1\/3/.test(await textOf('#jrDoneChip')), await textOf('#jrDoneChip'));
    const third = ids0[2];
    await page.click('#jrFlow .jr-node[data-jr-id="' + third + '"]');
    await page.waitForTimeout(300);
    const st3 = await nodeState(third);
    check('走过的未确认节点为 visited（不与 confirmed 混用）',
      !!(st3 && st3.visited && !st3.confirmed && st3.on), JSON.stringify(st3));

    // g) 服务端进度落盘（前端 400ms 去抖 + 写盘）
    const jg = await waitFor(async () => {
      const r = await http('GET', '/api/journey?key=' + key);
      return r.progress && r.progress.confirmed.indexOf(second) >= 0 ? r : null;
    }, 8000);
    check('GET /api/journey 的 progress.confirmed 含该 hunkId（服务端已落盘）',
      !!jg, 'confirmed=' + JSON.stringify(jg && jg.progress && jg.progress.confirmed));
    check('progress.visited 也记下了走过的节点（含刚点的第 3 个）',
      !!(jg && jg.progress.visited.indexOf(third) >= 0), JSON.stringify(jg && jg.progress.visited));

    // h) 拖拽人工排序
    const beforeOrder = await nodeIds();
    const drag = await page.evaluate(() => {
      const nodes = [...document.querySelectorAll('#jrFlow .jr-node')];
      if (nodes.length < 3) return { ok: false, why: 'nodes=' + nodes.length };
      const from = nodes[nodes.length - 1];   // 最后一个拖到第一个
      const to = nodes[0];
      const dt = new DataTransfer();
      const fire = (el, type) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
      fire(from, 'dragstart');
      fire(to, 'dragover');
      fire(to, 'drop');
      fire(from, 'dragend');
      return { ok: true, from: from.dataset.jrId, to: to.dataset.jrId };
    });
    check('拖拽手势已生效（dragstart → dragover → drop 被接住）', drag.ok, drag.why);
    await page.waitForTimeout(400);
    const afterOrder = await nodeIds();
    check('拖拽后 DOM 顺序变化，且被拖的节点落到第一位',
      afterOrder.join(',') !== beforeOrder.join(',') && afterOrder[0] === drag.from,
      beforeOrder.join(',') + ' → ' + afterOrder.join(','));
    check('拖拽后 #jrManualChip 可见（顺序已手动调整）', !(await hasClass('#jrManualChip', 'hidden')));
    const jm = await waitFor(async () => {
      const r = await http('GET', '/api/journey?key=' + key);
      const mo = r.journey && r.journey.manual && r.journey.manual.order;
      return mo && mo.join(',') === afterOrder.join(',') ? r : null;
    }, 8000);
    check('服务端 journey.manual.order 与新顺序完全一致',
      !!jm, 'manual=' + JSON.stringify(jm && jm.journey && jm.journey.manual));

    // 缩放一档（为刷新后的档位记忆做准备）
    await page.click('#jrZoomOut');
    await page.waitForTimeout(200);
    check('点 #jrZoomOut → 档位降到「80% 紧凑」', (await textOf('#jrZoomLab')) === '80% 紧凑', await textOf('#jrZoomLab'));

    // i) 刷新后位置记忆
    const curNoBefore = await textOf('#jrCurNo');
    const doneBefore = await textOf('#jrDoneChip');
    await page.reload({ waitUntil: 'domcontentloaded' });
    const restored = await waitFor(() => page.evaluate(() => {
      const dr = document.getElementById('jrDrawer');
      return !!dr && !dr.classList.contains('hidden') &&
        document.querySelectorAll('#jrFlow .jr-node').length === 3;
    }), 30000);
    check('刷新后抽屉仍展开（位置记忆 open=true 自动回来）', !!restored);
    check('刷新后顺序仍是人工顺序', (await nodeIds()).join(',') === afterOrder.join(','),
      (await nodeIds()).join(','));
    check('刷新后 #jrCurNo 与刷新前一致', (await textOf('#jrCurNo')) === curNoBefore,
      curNoBefore + ' → ' + (await textOf('#jrCurNo')));
    check('刷新后已确认数量不变（confirmed 从服务端/记忆两处都对得上）',
      (await textOf('#jrDoneChip')) === doneBefore, doneBefore + ' → ' + (await textOf('#jrDoneChip')));
    check('刷新后缩放档位不变（80% 紧凑）', (await textOf('#jrZoomLab')) === '80% 紧凑', await textOf('#jrZoomLab'));
    const mem = await page.evaluate(k => {
      try { return JSON.parse(localStorage.getItem('crv_jr_' + k) || 'null'); } catch (e) { return null; }
    }, key);
    check('localStorage 记忆形状为 {open,cur,tier,kind,scrollTop,sections}',
      !!(mem && mem.open === true && mem.tier === 1 && typeof mem.kind === 'string' &&
        typeof mem.scrollTop === 'number' && mem.sections && typeof mem.sections === 'object'),
      JSON.stringify(mem));

    // j) 概览点阵
    await page.click('#jrZoomFit');
    const dots = await waitFor(() => page.evaluate(() => document.querySelectorAll('#jrFlow .jr-hdot').length), 5000);
    check('点 #jrZoomFit → 概览点阵 3 个点（每点 = 一处改动）', dots === 3, 'dots=' + dots);
    check('#jrZoomLab 显示「概览（点阵）」', (await textOf('#jrZoomLab')) === '概览（点阵）', await textOf('#jrZoomLab'));
    check('点阵按模块分组（.jr-dgroup）',
      await page.evaluate(() => document.querySelectorAll('#jrFlow .jr-dgroup').length >= 1));

    // k) 筛选只改视图不改数据
    for (let i = 0; i < 3; i++) { await page.click('#jrZoomIn'); await page.waitForTimeout(120); }
    check('放大三档回到「100% 标准」', (await textOf('#jrZoomLab')) === '100% 标准', await textOf('#jrZoomLab'));
    await page.click('#jrKindChips button[data-jr-kind="doc"]');
    await page.waitForTimeout(250);
    const docView = await nodeIds();
    check('筛选「文档」→ 视图节点数 1（< 3）', docView.length === 1, JSON.stringify(docView));
    check('筛选只改视图：#jrCoverChip 仍 3/3', /3\/3/.test(await textOf('#jrCoverChip')), await textOf('#jrCoverChip'));
    check('#jrZoomStat 说明「视图 1/3 · 数据仍全量」', /1\/3/.test(await textOf('#jrZoomStat')), await textOf('#jrZoomStat'));
    await page.click('#jrKindChips button[data-jr-kind="all"]');
    await page.waitForTimeout(250);
    check('切回「全部」→ 3 个节点全量渲染回来', (await nodeIds()).length === 3);

    // l) 点 diff 空白收起 / 再打开 / Esc 收起
    const blank = await blankPoint('#diffView');
    if (blank) await page.mouse.click(blank.x, blank.y);
    else await page.evaluate(() => document.getElementById('diffView').click());
    const closedByDiff = await waitFor(() => page.evaluate(() =>
      document.getElementById('jrDrawer').classList.contains('hidden')), 3000);
    check('点 diff 空白处 → 抽屉收起' + (blank ? '' : '（降级为容器 click）'), !!closedByDiff);
    await page.click('#jrTab');
    const reopened = await waitFor(() => page.evaluate(() =>
      !document.getElementById('jrDrawer').classList.contains('hidden')), 3000);
    check('再点 #jrTab → 重新展开', !!reopened);
    await page.keyboard.press('Escape');
    const closedByEsc = await waitFor(() => page.evaluate(() =>
      document.getElementById('jrDrawer').classList.contains('hidden')), 3000);
    check('按 Escape → 收起', !!closedByEsc);

    // ========== JR_BIG 慢用例（默认跳过；JR_BIG=1 才跑） ==========
    // 关注的是「2000 处改动的全量渲染与缩放」会不会卡死，而不是功能正确性（功能已由上面 47 条钉住）。
    if (!process.env.JR_BIG) {
      console.log('\n  · 跳过 JR_BIG（设 JR_BIG=1 跑 2000 节点慢用例）');
    } else {
      console.log('\n· JR_BIG：注入 ' + BIG_N + ' 节点 store，验渲染与缩放 …');
      const errsBefore = errs.length;
      const storeFile = injectBigStore(key);
      console.log('  · 已注入 journey：' + storeFile.replace(WORK, '<work>'));
      await page.reload({ waitUntil: 'domcontentloaded' });
      const tabReady = await waitFor(() => page.evaluate(() => !document.getElementById('jrTab').disabled), 40000);
      check('JR_BIG 注入后页面正常加载（#jrTab 可点）', !!tabReady);

      // 100% 标准档：2000 个完整节点卡
      const t1 = Date.now();
      await page.click('#jrTab');
      const many = await waitFor(() => page.evaluate(() => document.querySelectorAll('#jrFlow .jr-node').length), 90000, 200);
      const nodeMs = Date.now() - t1;
      check('JR_BIG 100% 档渲染 ' + BIG_N + ' 个节点（全量、不截断）', many === BIG_N, 'nodes=' + many);
      check('JR_BIG #jrTotalNo === 2000', (await textOf('#jrTotalNo')) === String(BIG_N), await textOf('#jrTotalNo'));
      check('JR_BIG #jrCoverChip 仍 2000/2000 全覆盖',
        /2000\/2000/.test(await textOf('#jrCoverChip')), await textOf('#jrCoverChip'));
      check('JR_BIG 类型筛选计数跑完整 2000（全部 2000 / 业务 1600 / 测试 400）', await page.evaluate(() => {
        const btns = [...document.querySelectorAll('#jrKindChips button')];
        const get = k => {
          const b = btns.find(x => x.dataset.jrKind === k);
          return b ? Number((b.textContent || '').replace(/[^\d]/g, '')) : -1;
        };
        return get('all') === 2000 && get('biz') === 1600 && get('test') === 400;
      }), await textOf('#jrKindChips'));

      // 概览点阵档：2000 个点
      const t2 = Date.now();
      await page.click('#jrZoomFit');
      const dots = await waitFor(() => page.evaluate(() => document.querySelectorAll('#jrFlow .jr-hdot').length), 90000, 200);
      const dotMs = Date.now() - t2;
      check('JR_BIG 概览点阵 ' + BIG_N + ' 个点', dots === BIG_N, 'dots=' + dots);
      check('JR_BIG 点阵按模块分组（.jr-dgroup ≥ 1）',
        await page.evaluate(() => document.querySelectorAll('#jrFlow .jr-dgroup').length) >= 1);
      check('JR_BIG #jrZoomLab 显示「概览（点阵）」', (await textOf('#jrZoomLab')) === '概览（点阵）');

      const total = nodeMs + dotMs;
      console.log('  · JR_BIG 耗时：节点档 ' + nodeMs + 'ms · 点阵档 ' + dotMs + 'ms · 合计 ' + total + 'ms' +
        (nodeMs > 5000 || dotMs > 5000 ? '（⚠ 单档超过 5s）' : '（单档均低于 5s）'));
      check('JR_BIG 规模档未产生新的 console error', errs.length === errsBefore, errs.slice(errsBefore, errsBefore + 2).join(' | '));
    }

    // m) 全程无脚本错误
    check('全程 pageerror 与 console error 均为 0', errs.length === 0, errs.slice(0, 3).join(' | '));
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  } catch (e) {
    fatal = e;
    console.error('\n验证脚本异常：', (e && e.stack) || e);
    if (serverLog) console.error('\n实例日志（尾部）：\n' + serverLog.slice(-1200));
  } finally {
    try { if (browser) await browser.close(); } catch (e) { /* 忽略 */ }
    try { if (server && !server.killed) server.kill('SIGKILL'); } catch (e) { /* 忽略 */ }
    await sleep(150);
    cleanup();
  }

  const fail = results.filter(x => !x).length;
  console.log('\n结果：' + (results.length - fail) + ' 通过，' + fail + ' 失败 · 耗时 ' +
    Math.round((Date.now() - t0) / 1000) + 's');
  process.exit(fatal ? 2 : (fail ? 1 : 0));
})();
