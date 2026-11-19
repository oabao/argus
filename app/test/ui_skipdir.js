// test/ui_skipdir.js —— 浏览器级验证：排除目录 / 排除文件的「左右联动」（v2.14.3）
//
// 背景（v2.14.3 修的两个真问题）：
//   ① 左边文件树隐藏了排除目录里的文件，右边 diff 照样全渲染 —— 👁 按钮只调了 renderFileList()，
//      renderDiff() 从来没按排除清单过滤，两侧口径不一致。
//   ② 目录选择器只列「变更文件的父目录」，仓库根下的单个文件（例如 CLAUDE.md）根本选不到 ——
//      isExcludedFile 其实支持精确匹配，是 UI 产不出这个值。
//
// 覆盖：
//   · 选择器里出现「文件叶子」（根下的 CLAUDE.md、子目录里的 src/a.js），可勾选
//   · 勾 CLAUDE.md → 左侧文件树与右侧 diff 同时不再出现它（联动）＋ diff 顶部提示条/计数
//   · 👁 显示已排除 → 两侧同时回来，且带「已排除」标记（半透明 / 徽章）
//   · 勾目录 src → 其下文件行变灰禁用（不会被悄悄替换成只排除某个子项）
//   · 全部排掉 → diff 给「全部落在排除目录里」的空状态（不是一片空白）
//   · 服务端同口径：/api/estimate 带上 skipDirs:['CLAUDE.md'] 时 skipNote 如实说跳过了 1 个文件
//
// 用法：NODE_PATH=<node_modules 所在目录> node test/ui_skipdir.js
//   · 自包含：复制 app/ 到 /tmp/sk-ui/app → 现造一个 3 文件改动的 git 仓库 → 起隔离实例
//     （默认 8801，被占自动往后探，并用 /api/version 的 pid 确认是自己的进程）→ 跑断言 → 收尾清理。
//   · 可选环境变量：PORT、SK_WORK、CHROME_PATH、KEEP=1、SHOT=<png>
//   · 不纳入 run_tests（需要浏览器与真实实例），与 test/ui_journey.js / test/ui_history.js 同类。
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

let chromium;
try {
  ({ chromium } = require('playwright-core'));
} catch (e) {
  console.error('缺少 playwright-core（' + e.message + '）\n' +
    '提示：NODE_PATH=<node_modules 所在目录> node test/ui_skipdir.js');
  process.exit(2);
}

const APP_SRC = path.join(__dirname, '..');
const WORK = process.env.SK_WORK || '/tmp/sk-ui';
const APP = path.join(WORK, 'app');
const DATA = path.join(WORK, 'data');
const REPO = path.join(WORK, 'repo');
const WANT_PORT = Number(process.env.PORT || 8801);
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
let page = null;
let serverLog = '';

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
    try { const v = await fn(); if (v) return v; } catch (e) { /* 继续等 */ }
    await sleep(stepMs || 150);
  }
  return null;
}

// ---------- 现造一个「根目录文件 + 子目录文件」都有改动的仓库 ----------
function buildRepo() {
  fs.rmSync(REPO, { recursive: true, force: true });
  fs.mkdirSync(path.join(REPO, 'src'), { recursive: true });
  const w = (p, c) => fs.writeFileSync(path.join(REPO, p), c, 'utf8');
  w('CLAUDE.md', '# 项目约定\n\n- 改动前先读文档\n');
  w('src/a.js', 'export const a = 1;\n');
  w('src/b.js', 'export const b = 1;\n');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: REPO, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  // 第二版：三个文件各改一行（保证各成一个 hunk）
  w('CLAUDE.md', '# 项目约定\n\n- 改动前先读文档\n- v2.14.3 新增：排除清单可以只排一个文件\n');
  w('src/a.js', 'export const a = 2;\n');
  w('src/b.js', 'export const b = 2;\n');
  git('add', '.');
  git('commit', '-q', '-m', 'change');
}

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
  fs.writeFileSync(path.join(APP, 'config.yaml'), 'title: SK UI\nauth:\n  enabled: false\n', 'utf8');
}

async function startServer() {
  let lastLog = '';
  for (let attempt = 0; attempt < 4; attempt++) {
    const port = await pickPort();
    triedPorts.add(port);
    const env = Object.assign({}, process.env, { CRV_CONFIG: path.join(APP, 'config.yaml') });
    serverLog = '';
    server = spawn(process.execPath, ['server.js', String(port)], { cwd: APP, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const child = server;
    const collect = d => {
      if (child !== server) return;
      serverLog += String(d);
      if (serverLog.length > 20000) serverLog = serverLog.slice(-12000);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('exit', code => collect('\n[server exit ' + code + ']'));
    const outcome = await waitFor(async () => {
      if (child.exitCode !== null) return 'exited';
      const r = await fetch(BASE + 'api/version');
      if (!r.ok) return false;
      const j = await r.json();
      return j && j.pid === child.pid ? 'up' : false;
    }, 15000, 200);
    if (outcome === 'up') { PORT = port; return; }
    lastLog = serverLog;
    try { child.kill('SIGKILL'); } catch (e) { /* 忽略 */ }
    await sleep(300);
  }
  throw new Error('实例没起来（试过端口 ' + [...triedPorts].join('/') + '）：\n' + lastLog.slice(-1200));
}

function cleanup() {
  try { if (server && !server.killed) server.kill('SIGKILL'); } catch (e) { /* 忽略 */ }
  if (process.env.KEEP) console.log('（KEEP=1：现场保留在 ' + WORK + '）');
  else { try { fs.rmSync(WORK, { recursive: true, force: true }); } catch (e) { /* 忽略 */ } }
}

// ---------- 页面侧取值 ----------
const treeFiles = () => page.evaluate(() => [...document.querySelectorAll('#fileTree .titem.file')].map(r => r.dataset.path));
const diffFiles = () => page.evaluate(() => [...document.querySelectorAll('#diffView .file-block')].map(b => b.dataset.path));
const pickerRow = p => page.evaluate(pp => {
  const cb = document.querySelector('#treeList input[data-ckf="' + pp + '"]');
  if (!cb) return null;
  const row = cb.closest('.tree-row');
  return {
    exists: true,
    checked: cb.checked,
    disabled: cb.disabled,
    hint: (row && row.querySelector('.tc') ? row.querySelector('.tc').textContent : '')
  };
}, p);
const skipNote = () => page.evaluate(() => {
  const el = document.querySelector('#diffView .diff-skip-note');
  return el ? el.textContent.replace(/\s+/g, ' ').trim() : '';
});

async function openPicker() {
  await page.click('#btnSettings');
  await page.waitForSelector('#settingsMask:not(.hidden)', { timeout: 8000 });
  await page.click('#btnSetTree');
  await page.waitForSelector('#treeMask:not(.hidden)', { timeout: 8000 });
  await waitFor(() => page.evaluate(() => document.querySelectorAll('#treeList .tree-row').length > 0), 8000);
}
async function pickerOk() {
  await page.click('#btnTreeOk');
  await waitFor(() => page.evaluate(() => document.getElementById('treeMask').classList.contains('hidden')), 5000);
  await page.waitForTimeout(500);
}
async function closeSettings(save) {
  await page.click(save ? '#btnSettingsSave' : '#btnSettingsCancel');
  await waitFor(() => page.evaluate(() => document.getElementById('settingsMask').classList.contains('hidden')), 5000);
  await page.waitForTimeout(300);
}
// 选择器是从设置弹窗里打开的：确定之后连设置弹窗一起关掉，否则它会挡住页面上其它按钮
async function pickerDone() {
  await pickerOk();
  await closeSettings(false);
}

(async () => {
  const t0 = Date.now();
  let fatal = null;
  try {
    console.log('排除目录/文件 左右联动（v2.14.3）浏览器级验证');
    console.log('· 准备隔离副本 + 造仓库 + 起实例（首选端口 ' + WANT_PORT + '）…');
    prepareCopy();
    buildRepo();
    await startServer();
    console.log('  · 实例端口：' + PORT + '，仓库：' + REPO);
    await http('POST', '/api/site/init', { dataDir: DATA });

    const d = await http('POST', '/api/diff', { repo: REPO, base: 'HEAD~1', target: 'HEAD' });
    if (!d || !d.key) throw new Error('/api/diff 没返回 key：' + JSON.stringify(d).slice(0, 300));

    // ---------- 服务端口径：skipDirs 里放单个文件也要真过滤 ----------
    console.log('· 服务端：/api/estimate 带 skipDirs=[CLAUDE.md] …');
    const est = await http('POST', '/api/estimate', {
      repo: REPO, base: 'HEAD~1', target: 'HEAD', kind: 'explain', skipDirs: ['CLAUDE.md']
    });
    check('服务端按「文件」过滤生效（skipNote 说跳过 1 个文件）',
      !!(est && est.skipNote && /跳过 1 个文件/.test(est.skipNote)), JSON.stringify(est && est.skipNote));
    const estAll = await http('POST', '/api/estimate', {
      repo: REPO, base: 'HEAD~1', target: 'HEAD', kind: 'explain', skipDirs: []
    });
    check('不过滤时 skipNote 为空（对照，确认上面那条不是恒真）',
      !(estAll && estAll.skipNote), JSON.stringify(estAll && estAll.skipNote));

    // ---------- 浏览器 ----------
    console.log('· 打开页面加载同一份差异 …');
    browser = await chromium.launch({ headless: true, executablePath: EXE });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', e => errs.push('pageerror: ' + e.message));
    page.on('console', m => {
      if (m.type() === 'error' && !/status of 404/.test(m.text())) errs.push('console: ' + m.text());
    });

    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(600);
    await page.evaluate(() => localStorage.clear());     // 上一次的排除记忆不许影响本次断言
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(600);
    await page.fill('#repoPath', REPO);
    await page.click('#btnLoadRepo');
    await page.waitForFunction(() => !document.getElementById('baseBranch').disabled, null, { timeout: 20000 });
    await page.fill('#baseBranch', 'HEAD~1');
    await page.fill('#targetBranch', 'HEAD');
    await page.click('#btnDiff');
    const ready = await waitFor(async () => (await treeFiles()).length === 3, 30000);
    check('初始：左侧 3 个文件、右侧 3 个块（含根目录 CLAUDE.md）',
      !!ready && (await diffFiles()).length === 3, JSON.stringify({ tree: await treeFiles(), diff: await diffFiles() }));

    // a) 左右联动：先不碰选择器（那是问题②），直接往「本仓库排除记忆」里放一个文件，
    //    再用 👁 触发两侧重绘 —— 这样能把「左侧隐藏后右侧跟不跟」单独拎出来验。
    console.log('· 播种「排除清单 = CLAUDE.md」，验证左右联动 …');
    await page.evaluate(k => localStorage.setItem('crv_skipdirs:' + k, 'CLAUDE.md'), REPO);
    await page.click('#btnEyeSkip');                 // 第一次：显示已排除 → 应为 3/3
    await page.waitForTimeout(400);
    check('👁 显示已排除：两侧都是 3 个',
      (await treeFiles()).length === 3 && (await diffFiles()).length === 3,
      JSON.stringify({ tree: await treeFiles(), diff: await diffFiles() }));
    const marks = await page.evaluate(() => {
      const row = [...document.querySelectorAll('#fileTree .titem.file')].find(r => r.dataset.path === 'CLAUDE.md');
      const blk = [...document.querySelectorAll('#diffView .file-block')].find(b => b.dataset.path === 'CLAUDE.md');
      return {
        rowExcluded: !!row && row.classList.contains('excluded'),
        badge: !!row && !!row.querySelector('.excl-badge'),
        blkExcluded: !!blk && blk.classList.contains('is-excluded'),
        blkBadge: !!blk && !!blk.querySelector('.excl-badge')
      };
    });
    check('回来的文件带「已排除」标记（树 + diff 都有徽章，diff 半透明）',
      marks.rowExcluded && marks.badge && marks.blkExcluded && marks.blkBadge, JSON.stringify(marks));

    await page.click('#btnEyeSkip');                 // 第二次：隐藏已排除
    await page.waitForTimeout(400);
    const treeAfter = await treeFiles();
    const diffAfter = await diffFiles();
    check('左侧文件树隐藏了 CLAUDE.md', !treeAfter.includes('CLAUDE.md'), JSON.stringify(treeAfter));
    check('右侧 diff 同步隐藏 CLAUDE.md（v2.14.3 修的就是这条）',
      !diffAfter.includes('CLAUDE.md'), JSON.stringify(diffAfter));
    check('右侧仍保留其余 2 个文件（不是把 diff 清空）',
      diffAfter.includes('src/a.js') && diffAfter.includes('src/b.js'), JSON.stringify(diffAfter));
    const note = await skipNote();
    check('diff 顶部给出「已隐藏 1 个文件」的说明条（少文件有解释）', /隐藏 1 个文件/.test(note), note);
    const stat = await page.textContent('#loadStat');
    check('#loadStat 说明还有文件被排除', /另有 1 个已排除/.test(stat || ''), stat);

    // a2) 排版（v2.14.4：用户截图里状态文案被压成一字一行、按钮盖在文字上）
    //     判据用几何量，不看具体文案：状态行 ≤2 行、不横向溢出、与按钮纵向不重叠、按钮文字不折行。
    const measureTips = () => page.evaluate(() => {
      const tips = document.getElementById('fileTips');
      const statEl = document.getElementById('loadStat');
      const sb = statEl.getBoundingClientRect();
      const lh = parseFloat(getComputedStyle(statEl).lineHeight) || 18;
      const btns = [...tips.querySelectorAll('button')].map(b => b.getBoundingClientRect());
      return {
        statLines: Math.round(sb.height / lh),
        clippedX: tips.scrollWidth > tips.clientWidth + 1,
        overlap: btns.some(b => b.left < sb.right - 1 && b.top < sb.bottom - 1 && b.bottom > sb.top + 1),
        btnTaller: btns.some(b => b.height > sb.height + 8),   // 按钮被挤成多行会明显变高
        statH: Math.round(sb.height)
      };
    });
    const layout = await measureTips();
    check('工具条排版：状态行 ≤2 行、不横向溢出、按钮不压字',
      layout.statLines <= 2 && !layout.clippedX && !layout.overlap && !layout.btnTaller,
      JSON.stringify(layout));

    // 侧栏压到 240px（用户截图里就是窄栏）也得一样干净
    const narrowTag = await page.addStyleTag({ content: '#sidebar{width:240px !important}' });
    await page.waitForTimeout(150);
    const narrow = await measureTips();
    check('侧栏 240px 下状态仍不竖排、按钮仍不压字',
      narrow.statLines <= 2 && !narrow.clippedX && !narrow.overlap && !narrow.btnTaller,
      JSON.stringify(narrow));
    await narrowTag.evaluate(n => n.remove());
    await page.waitForTimeout(100);

    // b) 选择器里必须能勾到「根目录下的单个文件」（问题②：以前列表只有目录）
    console.log('· 清空后从「文件树选…」勾 CLAUDE.md …');
    await page.evaluate(k => localStorage.removeItem('crv_skipdirs:' + k), REPO);
    await page.click('#btnEyeSkip');                 // 显示（此时无排除项）→ 3/3
    await page.waitForTimeout(300);
    await page.click('#btnEyeSkip');                 // 隐藏 → 仍是 3/3
    await page.waitForTimeout(300);
    check('清掉记忆后两侧恢复 3/3（对照，确认上面不是环境残留）',
      (await treeFiles()).length === 3 && (await diffFiles()).length === 3,
      JSON.stringify({ tree: await treeFiles(), diff: await diffFiles() }));

    await openPicker();
    const rowRoot = await pickerRow('CLAUDE.md');
    check('选择器列出根目录文件 CLAUDE.md（以前只有目录，选不到）', !!(rowRoot && rowRoot.exists), JSON.stringify(rowRoot));
    const rowA = await pickerRow('src/a.js');
    check('选择器也列出子目录里的单个文件 src/a.js', !!(rowA && rowA.exists), JSON.stringify(rowA));
    check('目录行 src 仍在（目录级排除没被破坏）',
      await page.evaluate(() => !!document.querySelector('#treeList input[data-ck="src"]')));

    await page.click('#treeList input[data-ckf="CLAUDE.md"]');
    const cnt = await page.textContent('#treeCount');
    check('#treeCount 区分目录/文件计数（1 项：目录 0 / 文件 1）', /目录 0 \/ 文件 1/.test(cnt || ''), cnt);
    await pickerDone();                // 关掉设置弹窗，否则它挡住下面的按钮

    const treePick = await treeFiles();
    const diffPick = await diffFiles();
    check('勾选后点确定：左侧不再有 CLAUDE.md', !treePick.includes('CLAUDE.md'), JSON.stringify(treePick));
    check('勾选后点确定：右侧同步不再渲染（不用等下一次比对）',
      !diffPick.includes('CLAUDE.md'), JSON.stringify(diffPick));

    // c) 勾目录 → 其下文件行禁用（不会被悄悄替换成只排除子项）
    console.log('· 再勾目录 src，检查子树变灰 …');
    await openPicker();
    await page.click('#treeList input[data-ck="src"]');
    const rowA2 = await pickerRow('src/a.js');
    check('勾了 src 之后 src/a.js 行禁用并说明「已被上级目录排除」',
      !!(rowA2 && rowA2.disabled && /已被上级目录排除/.test(rowA2.hint)), JSON.stringify(rowA2));
    const rootRow2 = await pickerRow('CLAUDE.md');
    check('已勾的 CLAUDE.md 保持勾选（不被目录操作连带清掉）', !!(rootRow2 && rootRow2.checked), JSON.stringify(rootRow2));
    await pickerDone();

    const allHidden = await page.evaluate(() => {
      const view = document.getElementById('diffView');
      const empty = view.querySelector('.diff-empty');
      return {
        blocks: view.querySelectorAll('.file-block').length,
        tree: document.querySelectorAll('#fileTree .titem.file').length,
        title: empty ? (empty.querySelector('.de-title') || {}).textContent : ''
      };
    });
    check('全部被排除：diff 给「全部落在排除目录里」空状态（不是一片空白）',
      allHidden.blocks === 0 && allHidden.tree === 0 && /排除目录/.test(allHidden.title || ''),
      JSON.stringify(allHidden));

    // d) 清空恢复
    await openPicker();
    await page.click('#btnTreeClear');
    await pickerDone();
    check('清空排除清单后两侧恢复到 3/3',
      (await treeFiles()).length === 3 && (await diffFiles()).length === 3,
      JSON.stringify({ tree: await treeFiles(), diff: await diffFiles() }));
    check('#diffView 的说明条也随之消失', !(await skipNote()));

    check('无前端脚本错误', errs.length === 0, errs.slice(0, 3).join(' | '));
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT, fullPage: false });
  } catch (e) {
    fatal = e;
    if (serverLog) console.error('· 服务端日志尾部：\n' + serverLog.slice(-900));
  } finally {
    try { if (browser) await browser.close(); } catch (e) { /* 忽略 */ }
    cleanup();
  }

  const fail = results.filter(x => !x).length;
  console.log('\n结果：' + (results.length - fail) + ' 通过，' + fail + ' 失败（' + ((Date.now() - t0) / 1000).toFixed(1) + 's）');
  if (fatal) console.error('异常：', fatal.message);
  process.exit(fail || fatal ? 1 : 0);
})();
