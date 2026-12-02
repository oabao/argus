// test/ui_kb_git.js —— 浏览器级验证：知识库 git 来源（v2.15.0）
//
// 覆盖（契约 docs/知识库-git来源-契约.md §6）：
//   · 知识库弹窗的「Git 来源」区可用：填地址 + 目录 → 添加 → 列表出现「分支 @commit · 文件数」
//   · git 文档不混进「手工文档」列表，改为一行「另有 N 篇来自上面的 git 来源」
//   · 生成时知识库仓库没有 target 分支 → 弹「选分支 / 本次不用」窗（HTTP 200 + needKbBranch）
//   · 「使用所选分支并继续」→ 用带 kbBranchPlan 的请求**重发同一次生成**（且不会重复弹窗）
//   · 「本次不使用 git 知识库」→ plan 里该来源为 null
//
// 用法：NODE_PATH=<node_modules> node test/ui_kb_git.js
//   · 自包含：复制 app/ 到 /tmp/kbg-ui/app，现造「代码仓库(main/feature)」与「知识库仓库(main/release/1.0)」，
//     起隔离实例（默认 8811，被占自动往后探），跑断言，收尾清理。
//   · 不纳入 run_tests（需要浏览器与真实实例），与 test/ui_skipdir.js 同类。
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

let chromium;
try {
  ({ chromium } = require('playwright-core'));
} catch (e) {
  console.error('缺少 playwright-core（' + e.message + '）\n提示：NODE_PATH=<node_modules 所在目录> node test/ui_kb_git.js');
  process.exit(2);
}

const APP_SRC = path.join(__dirname, '..');
const WORK = process.env.KBG_WORK || '/tmp/kbg-ui';
const APP = path.join(WORK, 'app');
const DATA = path.join(WORK, 'data');
const CODE = path.join(WORK, 'code');
const KBREPO = path.join(WORK, 'kbrepo');
const WANT_PORT = Number(process.env.PORT || 8811);
const EXE = process.env.CHROME_PATH || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';

let PORT = WANT_PORT;
let BASE = 'http://127.0.0.1:' + PORT + '/';
const results = [];
const check = (n, c, extra) => { results.push(!!c); console.log((c ? '  ✓ ' : '  ✗ ') + n + (!c && extra ? ' —— ' + extra : '')); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

let server = null, browser = null, page = null, serverLog = '';

async function waitFor(fn, timeoutMs, stepMs) {
  const deadline = Date.now() + (timeoutMs || 5000);
  while (Date.now() < deadline) {
    try { const v = await fn(); if (v) return v; } catch (e) { /* 继续等 */ }
    await sleep(stepMs || 150);
  }
  return null;
}

function gitRun(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'pipe' }).toString('utf8');
}

// ---- 两个仓库：代码仓库有 main/feature；知识库仓库有 main/release/1.0（**故意没有 feature**）----
function buildRepos() {
  fs.rmSync(CODE, { recursive: true, force: true });
  fs.mkdirSync(CODE, { recursive: true });
  gitRun(CODE, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(CODE, 'a.js'), 'export const a = 1;\n');
  gitRun(CODE, 'add', '.');
  gitRun(CODE, 'commit', '-q', '-m', 'base');
  gitRun(CODE, 'checkout', '-q', '-b', 'feature');
  fs.writeFileSync(path.join(CODE, 'a.js'), 'export const a = 2;\n');
  gitRun(CODE, 'commit', '-q', '-am', 'change');

  fs.rmSync(KBREPO, { recursive: true, force: true });
  fs.mkdirSync(path.join(KBREPO, 'docs', 'arch'), { recursive: true });
  gitRun(KBREPO, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(KBREPO, 'docs', 'index.md'), '# 索引\n\nMAIN 分支：StarRocks 负责 OLAP，事务与 MVCC 见 arch/db.md。\n');
  fs.writeFileSync(path.join(KBREPO, 'docs', 'arch', 'db.md'), '# 存储\n\nMVCC 通过多版本快照实现，读不阻塞写。\n');
  gitRun(KBREPO, 'add', '.');
  gitRun(KBREPO, 'commit', '-q', '-m', 'kb main');
  gitRun(KBREPO, 'checkout', '-q', '-b', 'release/1.0');
  fs.writeFileSync(path.join(KBREPO, 'docs', 'index.md'), '# 索引\n\nRELEASE 分支：已冻结的文档版本。\n');
  gitRun(KBREPO, 'commit', '-q', '-am', 'kb release');
  gitRun(KBREPO, 'checkout', '-q', 'main');
}

const triedPorts = new Set();
async function pickPort() {
  for (let i = 0; i < 12; i++) {
    const p = WANT_PORT + i;
    if (triedPorts.has(p)) continue;
    let busy = false;
    try { await fetch('http://127.0.0.1:' + p + '/api/version'); busy = true; } catch (e) { busy = false; }
    if (busy) continue;
    PORT = p; BASE = 'http://127.0.0.1:' + p + '/';
    return p;
  }
  throw new Error('端口 ' + WANT_PORT + '~' + (WANT_PORT + 11) + ' 都被占用，请用 PORT=<空闲端口> 运行');
}

function prepareCopy() {
  fs.rmSync(APP, { recursive: true, force: true });
  fs.mkdirSync(APP, { recursive: true });
  execFileSync('rsync', ['-a', '--exclude', 'data', APP_SRC + '/', APP + '/'], { stdio: 'pipe' });
  fs.writeFileSync(path.join(APP, 'config.yaml'), 'title: KBG UI\nauth:\n  enabled: false\n', 'utf8');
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
    const collect = d => { if (child !== server) return; serverLog += String(d); if (serverLog.length > 20000) serverLog = serverLog.slice(-12000); };
    child.stdout.on('data', collect); child.stderr.on('data', collect);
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

(async () => {
  const t0 = Date.now();
  let fatal = null;
  try {
    console.log('知识库 git 来源（v2.15.0）浏览器级验证');
    console.log('· 准备隔离副本 + 造两个仓库 + 起实例（首选端口 ' + WANT_PORT + '）…');
    fs.mkdirSync(WORK, { recursive: true });
    prepareCopy();
    buildRepos();
    await startServer();
    console.log('  · 实例端口：' + PORT);
    const init = await fetch(BASE + 'api/site/init', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dataDir: DATA })
    }).then(r => r.json());
    check('站点工作目录已初始化', !!(init && init.ok), JSON.stringify(init));

    // v2.18：生成/检查只选「评审组合」，而组合要引用可用工具 —— 不配模型时工具池为空，
    // 首屏不会自动种组合，主按钮会按设计置灰（本用例要走到确认窗/分支弹窗，必须有一个组合）。
    // 这里给一个**指向不可达端点**的模型：本用例验的是知识库分支握手，请求在入队前就返回 needKbBranch，
    // 根本不会真的调用模型。
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(path.join(DATA, 'settings.json'), JSON.stringify({
      provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k-kbg', model: 'kbg-stub',
      reviewModels: [], reviewAgents: [], agentEnabled: false
    }, null, 2), 'utf8');

    browser = await chromium.launch({ headless: true, executablePath: EXE });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', e => errs.push('pageerror: ' + e.message));
    page.on('console', m => { if (m.type() === 'error' && !/status of 404/.test(m.text())) errs.push('console: ' + m.text()); });

    // 只观测、不放水：带 kbBranchPlan 的重发要真的打到服务端 —— 服务端确实会按用户所选分支
    // 实拉同步（后面几条断言就是查 activeBranch 与分支快照），伪造响应会让这些断言失去意义。
    const sent = [];
    await page.route('**/api/generate', async route => {
      let body = {};
      try { body = JSON.parse(route.request().postData() || '{}'); } catch (e) { body = {}; }
      if (body && body.kbBranchPlan) sent.push(body);
      return route.continue();
    });

    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(600);
    await page.evaluate(() => localStorage.clear());
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(600);

    // 1) 加载差异（main → feature）
    await page.fill('#repoPath', CODE);
    await page.click('#btnLoadRepo');
    await page.waitForFunction(() => !document.getElementById('baseBranch').disabled, null, { timeout: 20000 });
    await page.fill('#baseBranch', 'main');
    await page.fill('#targetBranch', 'feature');
    await page.click('#btnDiff');
    const loaded = await waitFor(() => page.evaluate(() => document.querySelectorAll('#fileTree .titem.file').length > 0), 30000);
    check('差异加载完成（main → feature）', !!loaded);

    // 2) 知识库弹窗里添加 git 来源
    await page.click('#btnKb');
    await page.waitForSelector('#kbMask:not(.hidden)', { timeout: 8000 });
    check('知识库弹窗里有「Git 来源」区', await page.evaluate(() => !!document.getElementById('kbGitSec')));
    await page.fill('#kbGitUrl', KBREPO);
    await page.fill('#kbGitSubdir', 'docs');
    await page.click('#btnKbGitAdd');
    const rowOk = await waitFor(() => page.evaluate(() => document.querySelectorAll('#kbGitList .kb-git-row').length === 1), 40000);
    check('添加来源成功：列表出现 1 行', !!rowOk);
    const row = await page.evaluate(() => {
      const r = document.querySelector('#kbGitList .kb-git-row');
      if (!r) return null;
      return {
        name: (r.querySelector('.kb-git-name') || {}).textContent || '',
        meta: (r.querySelector('.kb-git-meta') || {}).textContent || '',
        hasSync: !!r.querySelector('[data-kbgit-sync]'),
        hasDel: !!r.querySelector('[data-kbgit-del]')
      };
    });
    check('行内显示 仓库名 / 分支 / commit / 文件数', !!(row && /kbrepo/.test(row.name) && /分支 main/.test(row.meta) && /@[0-9a-f]{7}/.test(row.meta)), JSON.stringify(row));
    check('行内显示 2 个文件（docs 下只有 index.md 与 arch/db.md）', !!(row && /2 文件/.test(row.meta)), row && row.meta);
    check('行内有「同步」「删除」按钮', !!(row && row.hasSync && row.hasDel));

    // 3) git 文档不混进手工文档列表
    const manualView = await page.evaluate(() => ({
      docs: document.querySelectorAll('#kbList .kb-doc').length,
      note: (document.querySelector('#kbList .kb-git-note') || {}).textContent || ''
    }));
    check('手工文档列表里没有把 git 文档铺出来，改为一行说明', manualView.docs === 0 && /另有 2 篇来自上面的 git 来源/.test(manualView.note), JSON.stringify(manualView));

    await page.click('#btnKbClose');
    await page.waitForTimeout(300);

    // 点「确认生成」后还会有一道「没填改动背景」的二次确认（v2.12.1），要先过掉它
    async function goGenerate() {
      await page.click('#btnGenerate');
      await page.waitForTimeout(1200);
      if (await page.evaluate(() => !document.getElementById('costMask').classList.contains('hidden'))) {
        await page.click('#btnCostGo');
        await page.waitForTimeout(600);
      }
      if (await page.evaluate(() => !document.getElementById('intentWarnMask').classList.contains('hidden'))) {
        await page.click('#btnIntentWarnGo');
      }
    }

    // 4) 生成：知识库仓库没有 feature 分支 → 弹窗
    await page.click('#btnGenerate');
    await page.waitForTimeout(1200);
    // 成本确认窗里应当有「本次会先把 git 知识库同步到 feature 分支」的提示
    check('成本确认窗里提示了「本次会先把 git 知识库同步到 feature 分支」',
      await page.evaluate(() => {
        const el = document.getElementById('kbGitHint');
        return !!el && !el.classList.contains('hidden') && /同步到 feature 分支/.test(el.textContent || '');
      }), await page.evaluate(() => (document.getElementById('kbGitHint') || {}).textContent));
    await page.click('#btnCostGo');
    await page.waitForTimeout(600);
    if (await page.evaluate(() => !document.getElementById('intentWarnMask').classList.contains('hidden'))) {
      await page.click('#btnIntentWarnGo');
    }
    const dlg = await waitFor(() => page.evaluate(() => !document.getElementById('kbBrMask').classList.contains('hidden')), 20000);
    check('知识库仓库缺 feature 分支 → 弹出「选分支 / 本次不用」窗', !!dlg);
    const dlgInfo = await page.evaluate(() => ({
      target: (document.getElementById('kbBrTarget') || {}).textContent || '',
      opts: [...document.querySelectorAll('#kbBrList select[data-br-id] option')].map(o => o.value),
      lead: (document.querySelector('#kbBrList .kb-br-lead') || {}).textContent || '',
      useDisabled: document.getElementById('btnKbBrUse').disabled
    }));
    check('弹窗说明了「知识库 kbrepo（docs）里没有 feature 分支」',
      /kbrepo/.test(dlgInfo.lead) && /没有/.test(dlgInfo.lead) && /feature/.test(dlgInfo.lead), dlgInfo.lead);
    check('下拉里列出知识库仓库的真实分支（main / release/1.0）',
      dlgInfo.opts.length === 2 && dlgInfo.opts.includes('main') && dlgInfo.opts.includes('release/1.0'), JSON.stringify(dlgInfo.opts));
    check('「使用所选分支」可用（有分支可选）', dlgInfo.useDisabled === false);

    // 5) 选择分支 → 带 kbBranchPlan 重发一次
    await page.selectOption('#kbBrList select[data-br-id]', 'release/1.0');
    await page.click('#btnKbBrUse');
    const resent = await waitFor(() => (sent.length ? sent : null), 15000);
    check('点「使用所选分支并继续」→ 立刻重发了同一次生成', !!resent);
    const plan = resent && resent[0] && resent[0].kbBranchPlan;
    check('重发请求带上 kbBranchPlan = { 来源: release/1.0 }',
      !!(plan && Object.keys(plan).length === 1 && Object.values(plan)[0] === 'release/1.0'), JSON.stringify(plan));
    check('重发只发了一次（没有重复入队）', sent.length === 1, '次数：' + sent.length);
    await page.waitForTimeout(500);
    check('选完之后弹窗关闭', await page.evaluate(() => document.getElementById('kbBrMask').classList.contains('hidden')));

    // 6) 再走一次：选「本次不使用」
    sent.length = 0;
    await goGenerate();
    const dlg2 = await waitFor(() => page.evaluate(() => !document.getElementById('kbBrMask').classList.contains('hidden')), 20000);
    check('第二次生成仍然会问（不会偷偷沿用上次的分支）', !!dlg2);
    await page.click('#btnKbBrSkip');
    const resent2 = await waitFor(() => (sent.length ? sent : null), 15000);
    const plan2 = resent2 && resent2[0] && resent2[0].kbBranchPlan;
    check('「本次不使用 git 知识库」→ kbBranchPlan 里该来源为 null',
      !!(plan2 && Object.keys(plan2).length === 1 && Object.values(plan2)[0] === null), JSON.stringify(plan2));

    // 7) 服务端确认：来源已切到 release/1.0，且两个分支的快照都在
    const kbState = await fetch(BASE + 'api/kb/list?repo=' + encodeURIComponent(CODE)).then(r => r.json());
    const src = (kbState.sources || [])[0] || {};
    check('服务端：来源已同步到 release/1.0（activeBranch）', src.activeBranch === 'release/1.0', JSON.stringify(src.activeBranch));
    check('服务端：main 与 release/1.0 两个分支的快照都在（分支隔离）',
      !!(src.branches && src.branches.main && src.branches['release/1.0']), JSON.stringify(Object.keys(src.branches || {})));
    const relDoc = (kbState.docs || []).find(d => d.branch === 'release/1.0' && /index\.md/.test(d.name));
    check('服务端：release/1.0 的文档来自 release 分支（内容与 main 不同源）', !!relDoc, JSON.stringify(relDoc && relDoc.name));

    check('无前端脚本错误', errs.length === 0, errs.slice(0, 3).join(' | '));
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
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
