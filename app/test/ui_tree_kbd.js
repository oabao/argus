// test/ui_tree_kbd.js —— 浏览器级验证：文件树键盘导航（v2.13.0）
// 覆盖：整棵树一个 Tab 停靠点 / 树内 j·k·↑·↓ 选文件（不误跳改动处）/ 回车打开 / ←→ 收起展开
//       筛选框里打字不触发导航 / 点目录后焦点留在树上 / 树外 j/k 仍跳改动处 / aria-activedescendant
// 用法：BASE=http://127.0.0.1:8798 REPO=/path/to/repo node test/ui_tree_kbd.js
//       需一个免登录个人模式实例（与 test/ui_intent_warn.js 同一套环境）。
'use strict';
const { chromium } = require('playwright-core');

const BASE = process.env.BASE || 'http://127.0.0.1:8798/';
const REPO = process.env.REPO || process.env.PWD;
const EXE = process.env.CHROME_PATH || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';

const results = [];
const check = (n, c, extra) => { results.push(!!c); console.log((c ? '  ✓ ' : '  ✗ ') + n + (!c && extra ? ' —— ' + extra : '')); };

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: EXE });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errs = [];
  page.on('pageerror', e => errs.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !/status of 404/.test(m.text())) errs.push('console: ' + m.text()); });
  await page.route('**/api/generate', r => r.fulfill({ status: 200, contentType: 'application/json', body: '{"jobId":"stub"}' }));
  await page.route('**/api/job?id=stub', r => r.fulfill({ status: 200, contentType: 'application/json', body: '{"done":true,"progress":[]}' }));

  const kbIndex = () => page.evaluate(() => {
    const rows = [...document.querySelectorAll('#fileTree .titem')];
    return rows.findIndex(r => r.classList.contains('kb'));
  });
  const rowCount = () => page.evaluate(() => document.querySelectorAll('#fileTree .titem').length);

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(700);

  // 载入真实 diff（含目录层级）
  await page.fill('#repoPath', REPO);
  await page.click('#btnLoadRepo');
  await page.waitForFunction(() => !document.getElementById('baseBranch').disabled, null, { timeout: 20000 });
  await page.fill('#baseBranch', 'HEAD~1');
  await page.fill('#targetBranch', 'HEAD');
  await page.click('#btnDiff');
  await page.waitForFunction(() => document.querySelectorAll('#fileTree .titem').length > 0, null, { timeout: 30000 });
  check('文件树已渲染（含目录与文件行）', await page.evaluate(() =>
    !!document.querySelector('#fileTree .titem.dir') && !!document.querySelector('#fileTree .titem.file')));

  // 1) 结构：一棵树、一个 Tab 停靠点
  const treeMeta = await page.evaluate(() => {
    const el = document.getElementById('fileTree');
    return {
      tabindex: el.getAttribute('tabindex'), role: el.getAttribute('role'),
      labelled: !!el.getAttribute('aria-label'),
      rowsAreTreeitems: [...el.querySelectorAll('.titem')].every(r => r.getAttribute('role') === 'treeitem'),
      fileHasLevel: !!el.querySelector('.titem.file').getAttribute('aria-level')
    };
  });
  check('#fileTree 可聚焦（tabindex=0）', treeMeta.tabindex === '0');
  check('#fileTree 语义为 role=tree 且有 aria-label', treeMeta.role === 'tree' && treeMeta.labelled);
  check('每行都是 role=treeitem 且带 aria-level', treeMeta.rowsAreTreeitems && treeMeta.fileHasLevel);

  // 2) Tab 进树 → 自动定位焦点行（优先当前打开的文件）
  await page.focus('#fileTree');
  await page.waitForTimeout(120);
  const first = await kbIndex();
  check('聚焦后恰好一行处于键盘焦点', first >= 0 && await page.evaluate(() => document.querySelectorAll('#fileTree .titem.kb').length === 1));
  check('aria-activedescendant 指向焦点行', await page.evaluate(() => {
    const el = document.getElementById('fileTree');
    const k = el.querySelector('.titem.kb');
    return !!k && el.getAttribute('aria-activedescendant') === k.id;
  }));

  // 3) 树内 j / k：只移动焦点行，不跳改动处（不闪 hunk、不弹说明卡）
  await page.keyboard.press('j');
  await page.waitForTimeout(120);
  const afterJ = await kbIndex();
  check('树内 j → 焦点行下移一行', afterJ === first + 1, `${first} → ${afterJ}`);
  check('树内 j 不会误跳改动处（无 hunk 闪烁）', await page.evaluate(() => document.querySelectorAll('tr.hunk-flash').length === 0));
  await page.keyboard.press('k');
  await page.waitForTimeout(120);
  check('树内 k → 焦点行回上一行', (await kbIndex()) === first);
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(120);
  check('树内 ↓ 与 j 等价', (await kbIndex()) === first + 1);
  await page.keyboard.press('End');
  await page.waitForTimeout(120);
  check('End → 最后一行', (await kbIndex()) === (await rowCount()) - 1);
  await page.keyboard.press('Home');
  await page.waitForTimeout(120);
  check('Home → 第一行', (await kbIndex()) === 0);

  // 4) 回车打开文件：该行变成「当前打开」（active），并真的切到对应差异块
  const fileIdx = await page.evaluate(() => [...document.querySelectorAll('#fileTree .titem')].findIndex(r => r.classList.contains('file')));
  await page.focus('#fileTree');
  await page.evaluate(i => {
    const rows = [...document.querySelectorAll('#fileTree .titem')];
    rows.forEach(r => r.classList.remove('kb'));
    rows[i].classList.add('kb');
  }, fileIdx);
  const wantPath = await page.evaluate(i => [...document.querySelectorAll('#fileTree .titem')][i].dataset.path, fileIdx);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(600);
  const opened = await page.evaluate(() => {
    const a = document.querySelector('#fileTree .titem.active');
    return a ? { path: a.dataset.path, current: a.getAttribute('aria-current') } : null;
  });
  check('回车打开该文件（active + aria-current）', !!opened && opened.path === wantPath && opened.current === 'true', JSON.stringify(opened));
  check('打开后焦点仍在树上', await page.evaluate(() => document.activeElement && document.activeElement.id === 'fileTree'));

  // 5) ← → 收起/展开目录
  const dirIdx = await page.evaluate(() => [...document.querySelectorAll('#fileTree .titem')].findIndex(r => r.classList.contains('dir') && r.getAttribute('aria-expanded') === 'true'));
  check('存在默认展开的目录行可用于验证', dirIdx >= 0);
  await page.evaluate(i => {
    const rows = [...document.querySelectorAll('#fileTree .titem')];
    rows.forEach(r => r.classList.remove('kb'));
    rows[i].classList.add('kb');
  }, dirIdx);
  const before = await rowCount();
  await page.keyboard.press('ArrowLeft');
  await page.waitForTimeout(200);
  const collapsed = await page.evaluate(() => {
    const k = document.querySelector('#fileTree .titem.kb');
    return { expanded: k && k.getAttribute('aria-expanded'), rows: document.querySelectorAll('#fileTree .titem').length };
  });
  check('← 收起目录（aria-expanded=false 且行数减少）', collapsed.expanded === 'false' && collapsed.rows < before, JSON.stringify(collapsed));
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(200);
  check('→ 再展开（行数恢复）', (await rowCount()) === before);

  // 6) 筛选框里打 j 不触发导航
  const beforeFilter = await kbIndex();
  await page.click('#fileFilter');
  await page.keyboard.type('j');
  await page.waitForTimeout(300);
  check('筛选框输入 j 不移动文件树焦点', (await page.evaluate(() => document.getElementById('fileFilter').value)) === 'j' && (await kbIndex()) === beforeFilter);
  await page.fill('#fileFilter', '');
  await page.waitForTimeout(200);

  // 7) 点目录/文件后焦点交回树上（键盘可接着用）
  await page.evaluate(() => {
    const rows = [...document.querySelectorAll('#fileTree .titem')];
    const f = rows.find(r => r.classList.contains('file'));
    f.click();
  });
  await page.waitForTimeout(300);
  check('点文件后焦点留在树上', await page.evaluate(() => document.activeElement && document.activeElement.id === 'fileTree'));
  const tkeys = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('#fileTree .titem')];
    const a = rows.find(r => r.classList.contains('active'));
    const k = rows.find(r => r.classList.contains('kb'));
    return { active: a && a.dataset.tkey, kb: k && k.dataset.tkey, n: rows.length };
  });
  check('点文件后焦点行=被点的行', tkeys.active === tkeys.kb, JSON.stringify(tkeys));

  // 8) 树外 j 仍然跳改动处
  await page.evaluate(() => document.activeElement && document.activeElement.blur());
  await page.click('#diffView', { position: { x: 5, y: 5 } }).catch(() => {});
  await page.keyboard.press('j');
  await page.waitForTimeout(400);
  check('树外 j 仍跳改动处（hunk 闪烁）', await page.evaluate(() => document.querySelectorAll('tr.hunk-flash').length > 0));

  check('无前端脚本错误', errs.length === 0, errs.slice(0, 3).join(' | '));
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  await browser.close();
  const fail = results.filter(x => !x).length;
  console.log('\n结果：' + (results.length - fail) + ' 通过，' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('验证脚本异常：', e); process.exit(2); });
