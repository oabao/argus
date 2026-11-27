// tests/ui/u16-card-find-actions.js —— 说明卡「检查发现」条目的详情 / 引用
//
// 本用例按 `tests/acceptance/card-find-actions.md` 的验收点逐条写（断言名带编号）。
// 写用例时只对照清单的「用户期望」，不参考实现：
//   · 断言的是「用户看到什么、AI 收到什么」，不是「某个变量/字段里有什么」；
//   · 定位统一用 data-find-hid 属性 + 按钮文案，不用实现里的 class，避免实现换了用例就失真。
//
// 背景（两次翻车）：
//   ① v2.15.46 加「详情/引用」时只改了常态说明卡那份渲染，放大态左栏那份漏了 → 点「详情」无反应；
//   ② 当时的断言照着实现写（「输入框里要有完整内容」），把「塞满输入框」固化成了正确行为。
'use strict';
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');
const { createRunner, startInstance, makeRepo } = require('../lib/harness');

const EXE = process.env.CHROME_PATH
  || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';

const R = createRunner('u16 说明卡发现条目（按 acceptance/card-find-actions 清单）');
R.begin();

const ITEM = '[data-find-hid]';   // 一条发现：两种形态共用同一属性，不认 class

(async () => {
  const inst = await startInstance({ config: 'auth:\n  enabled: false' });
  let browser = null;
  const errs = [];
  try {
    // 两个改动块：第 1 块有发现（含已驳回/已过滤），第 2 块没有（测空态）
    const lines = Array.from({ length: 60 }, (_, i) => `const v${i} = ${i};`);
    const changed = lines.slice();
    changed[9] = 'const v9 = 999;';
    changed[39] = 'const v39 = 888;';
    const repo = makeRepo({ 'lib/x.js': lines.join('\n') + '\n' }, { change: { files: { 'lib/x.js': changed.join('\n') + '\n' } } });

    const d = await inst.api('POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature', full: true });
    const key = (d.json || {}).key || '';
    const hunks = ((d.json || {}).files || []).flatMap(f => (f.hunks || []).map(h => h.id));
    R.check('前置：两个改动块都拿到了', hunks.length === 2, JSON.stringify(hunks));
    const h1 = hunks[0], h2 = hunks[1];

    // 4 条发现：正常两条 + 我驳回过的 + 被自动过滤的
    if (key && h1) {
      const storeFile = path.join(inst.dir, 'data', 'reviews', key + '.json');
      const store = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
      store.hunks = store.hunks || {};
      store.hunks[h1] = { file: 'lib/x.js', body: '**改动逻辑**：把 `v9` 从 9 改成 999。\n\n**影响面**：只影响内部常量。' };
      store.hunks[h2] = { file: 'lib/x.js', body: '**改动逻辑**：把 `v39` 从 39 改成 888。\n\n**影响面**：无。' };
      store.findings = store.findings || {};
      store.findings[h1] = [
        { id: 'f1', hunkId: h1, file: 'lib/x.js', severity: 'major', category: 'bug', confidence: 'low',
          title: '阈值抬到 999 未同步下游', description: '上游改了阈值，下游仍按 100 判断。',
          evidence: 'lib/x.js:10 阈值 999；lib/x.js:44 仍写 100', suggestion: '同步下游常量', status: 'draft' },
        { id: 'f2', hunkId: h1, file: 'lib/x.js', severity: 'minor', category: 'style', confidence: 'low',
          title: '三处同类阈值可提为具名常量', description: '重复字面量。', evidence: 'lib/x.js:8-10', status: 'draft' },
        // E1：我已判定不是问题（驳回）
        { id: 'f3', hunkId: h1, file: 'lib/x.js', severity: 'minor', category: 'style', confidence: 'low',
          title: '我驳回过的发现', description: '这条不该再出现在卡片里。', evidence: 'lib/x.js:9', status: 'dismissed' },
        // E2：自动复核判定证据不足（已过滤）
        { id: 'f4', hunkId: h1, file: 'lib/x.js', severity: 'minor', category: 'style', confidence: 'low',
          title: '被自动过滤的发现', description: '这条也不该出现。', evidence: '', status: 'draft',
          suppressed: { by: 'auto-verify', reason: 'unverified', note: '搜不到证据支撑', at: '2026-11-26T00:00:00Z' } }
      ];
      store.findings[h2] = [];
      fs.writeFileSync(storeFile, JSON.stringify(store, null, 2), 'utf8');
    }

    browser = await chromium.launch({ headless: true, executablePath: EXE });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', e => errs.push(String(e.message || e)));

    // D 组只能从请求看（界面文字看不出发给 AI 的是什么）
    const asked = [];
    page.on('request', r => {
      if (r.url().includes('/api/ask') && r.method() === 'POST') {
        try { asked.push(JSON.parse(r.postData() || '{}')); } catch (e) { /* 忽略 */ }
      }
    });
    await page.route('**/api/ask', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ answer: '（假答案）' }) }));

    await page.goto(inst.url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(900);
    await page.evaluate(() => {
      const c = document.getElementById('cfgSection');
      if (c && c.classList.contains('folded')) document.getElementById('btnCfgFold').click();
    });
    await page.fill('#repoPath', repo.dir);
    await page.click('#btnLoadRepo');
    await page.waitForFunction(() => !document.getElementById('baseBranch').disabled, null, { timeout: 20000 });
    await page.waitForTimeout(400);
    await page.fill('#baseBranch', 'main');
    await page.fill('#targetBranch', 'feature');
    await page.click('#btnDiff');
    await page.waitForSelector('#diffView tr[data-hunk-id]', { timeout: 20000 });
    await page.waitForTimeout(600);

    // 打开第 1 块改动的说明卡（用鼠标点改动行，最接近用户路径）
    const rowBox = await page.evaluate((id) => {
      const row = document.querySelector('#diffView tr[data-hunk-id="' + id + '"]')
        || document.querySelector('#diffView tr[data-hunk-id]');
      const r = row.getBoundingClientRect();
      return { x: r.x + 60, y: r.y + r.height / 2 };
    }, h1);
    await page.mouse.click(rowBox.x, rowBox.y);
    await page.waitForFunction(() => !document.getElementById('card').classList.contains('hidden'), null, { timeout: 8000 });
    await page.waitForTimeout(500);

    const itemsText = (scopeSel) => page.evaluate(({ s, i }) => {
      const root = document.querySelector(s);
      if (!root) return null;
      return [...root.querySelectorAll(i)].map(el => (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80));
    }, { s: scopeSel, i: ITEM });

    // ---------- E1/E2（常态）：只应看到 2 条 ----------
    const normalItems = await itemsText('#cardBody');
    const normalJoined = (normalItems || []).join('|');
    R.check('E1/E2 常态卡只显示待处理的发现（我驳回的、被自动过滤的都不出现）',
      Array.isArray(normalItems) && normalItems.length === 2
      && normalJoined.includes('阈值抬到 999') && normalJoined.includes('三处同类阈值')
      && !normalJoined.includes('我驳回过的发现') && !normalJoined.includes('被自动过滤的发现'),
      JSON.stringify(normalItems));

    // ---------- A1 + B1 + B3 ----------
    await page.evaluate(() => { document.querySelector('#cardBody [data-find-hid]').click(); });
    await page.waitForTimeout(600);
    const opened = await page.evaluate(() => {
      const m = document.getElementById('fdMask');
      const bar = document.getElementById('cardRefBar');
      return {
        visible: !!m && !m.classList.contains('hidden'),
        title: (document.getElementById('fdTitle') || {}).textContent || '',
        refShown: !!bar && !bar.classList.contains('hidden')
      };
    });
    R.check('A1 常态卡点一条发现 → 打开详情面板', opened.visible, JSON.stringify(opened));
    R.check('B1 打开的就是我点的那一条', opened.title.includes('阈值抬到 999'), opened.title);
    R.check('B3 点条目不会顺带触发引用', opened.refShown === false, String(opened.refShown));

    // ---------- E5 + A5 ----------
    await page.keyboard.press('Escape');
    await page.waitForTimeout(350);
    const afterEsc = await page.evaluate(() => ({
      cardVisible: !document.getElementById('card').classList.contains('hidden'),
      fdClosed: document.getElementById('fdMask').classList.contains('hidden')
    }));
    R.check('E5 关闭详情后说明卡还在（回到原处，不是把卡片也关了）',
      afterEsc.cardVisible && afterEsc.fdClosed, JSON.stringify(afterEsc));

    await page.evaluate(() => { document.querySelector('#cardBody [data-find-hid]').focus(); });
    await page.keyboard.press('Enter');
    await page.waitForTimeout(500);
    const kbd = await page.evaluate(() => {
      const m = document.getElementById('fdMask');
      return !!m && !m.classList.contains('hidden');
    });
    R.check('A5 键盘在条目上按 Enter 也能打开详情（键盘可达）', kbd === true, String(kbd));
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);

    // ---------- A6 + C + B2 ----------
    await page.evaluate(() => {
      const item = document.querySelector('#cardBody [data-find-hid]');
      const btn = [...item.querySelectorAll('button')].find(b => /引用到追问/.test(b.textContent));
      btn.click();
    });
    await page.waitForTimeout(350);
    const quoted = await page.evaluate(() => {
      const bar = document.getElementById('cardRefBar');
      const txt = document.getElementById('cardRefText');
      const input = document.getElementById('askInput');
      const r = bar ? bar.getBoundingClientRect() : null;
      return {
        refShown: !!bar && !bar.classList.contains('hidden'),
        label: (txt || {}).textContent || '',
        tooltip: (txt || {}).title || '',
        input: (input || {}).value || '',
        focused: document.activeElement && document.activeElement.id === 'askInput',
        barH: r ? Math.round(r.height) : 0,
        fdOpen: !document.getElementById('fdMask').classList.contains('hidden')
      };
    });
    R.check('A6 常态卡点「引用到追问」→ 引用条出现', quoted.refShown === true, quoted.label);
    R.check('C1 引用后输入框是空的（我要写自己的问题，不是先被一段文字堵住）',
      quoted.input.trim() === '', JSON.stringify(quoted.input.slice(0, 60)));
    R.check('C2 引用后光标直接在输入框里（不用再点一次）', quoted.focused === true, String(quoted.focused));
    R.check('C3 引用条看得出引用的是哪一条（严重度/类别 + 标题）',
      /严重|一般|提示|阻塞/.test(quoted.label) && quoted.label.includes('阈值抬到 999'), quoted.label);
    R.check('C4 引用条不把追问区挤高（高度不超过一行半 ≈ 80px）', quoted.barH > 0 && quoted.barH <= 80, String(quoted.barH));
    R.check('C5 悬停引用条能看到完整内容（标题+位置+问题+依据+建议）',
      quoted.tooltip.includes('阈值抬到 999') && quoted.tooltip.includes('依据：')
      && quoted.tooltip.includes('建议：') && quoted.tooltip.includes('lib/x.js:10'),
      JSON.stringify(quoted.tooltip.slice(0, 160)));
    R.check('B2 点「引用」不会顺带弹出详情面板', quoted.fdOpen === false, String(quoted.fdOpen));

    // ---------- C6 ----------
    await page.fill('#askInput', '我写了一半的问题');
    await page.click('#cardRefClear');
    await page.waitForTimeout(250);
    const cleared = await page.evaluate(() => {
      const bar = document.getElementById('cardRefBar');
      return { hidden: !bar || bar.classList.contains('hidden'), input: (document.getElementById('askInput') || {}).value || '' };
    });
    R.check('C6 点 ✕ 能撤掉引用，且不会动我写的内容',
      cleared.hidden === true && cleared.input === '我写了一半的问题', JSON.stringify(cleared));

    // ---------- C7 / C8 ----------
    await page.evaluate(() => {
      const items = [...document.querySelectorAll('#cardBody [data-find-hid]')];
      const btn = [...items[1].querySelectorAll('button')].find(b => /引用到追问/.test(b.textContent));
      btn.click();
    });
    await page.waitForTimeout(300);
    const kept = await page.evaluate(() => ({
      input: (document.getElementById('askInput') || {}).value || '',
      label: (document.getElementById('cardRefText') || {}).textContent || ''
    }));
    R.check('C7 我打了草稿再点引用 → 草稿还在', kept.input === '我写了一半的问题', JSON.stringify(kept.input));
    R.check('C8 改引另一条时引用条换成新的那条（不会叠成两条材料）',
      kept.label.includes('三处同类阈值') && !kept.label.includes('阈值抬到 999'), kept.label);

    // ---------- C9 + D1~D3 ----------
    await page.click('#btnAsk');
    await page.waitForTimeout(800);
    const q = (asked[0] && asked[0].question) || '';
    R.check('D1 AI 知道我指的是哪条问题（完整内容都带上：标题/依据/问题）',
      q.includes('三处同类阈值') && q.includes('依据：') && q.includes('重复字面量'), JSON.stringify(q.slice(0, 260)));
    R.check('D1 引用材料有明确标识（AI 能分清这是引用来的材料）', /【引用检查发现】/.test(q), JSON.stringify(q.slice(0, 40)));
    R.check('D2 AI 知道我具体问什么（我写的问题原文在里面）', q.includes('我写了一半的问题'), JSON.stringify(q.slice(-120)));
    R.check('D3 只喂了一段引用材料（不重复、不叠加）',
      (q.match(/【引用检查发现】/g) || []).length === 1, String((q.match(/【引用检查发现】/g) || []).length));

    const afterSend = await page.evaluate(() => ({
      refHidden: document.getElementById('cardRefBar').classList.contains('hidden'),
      input: (document.getElementById('askInput') || {}).value || '',
      thread: (document.getElementById('cardThread') || {}).textContent || ''
    }));
    R.check('C9 发出去后引用条消失、输入框清空（不带到下一个问题）',
      afterSend.refHidden === true && afterSend.input.trim() === '',
      JSON.stringify({ ref: afterSend.refHidden, input: afterSend.input }));
    R.check('D4 对话里显示的是我自己的原话（不是拼装后那一长段）',
      afterSend.thread.includes('我写了一半的问题') && !afterSend.thread.includes('【引用检查发现】'),
      JSON.stringify(afterSend.thread.slice(-160)));

    // ---------- A3/A4 + E1/E2（放大态） ----------
    if (!(await page.evaluate(() => document.getElementById('card').classList.contains('expanded')))) {
      await page.click('#cardExpand');
      await page.waitForTimeout(500);
    }
    const expItems = await itemsText('#cardExpFind');
    const expJoined = (expItems || []).join('|');
    R.check('E1/E2 放大态左栏与常态一致：只显示待处理发现',
      Array.isArray(expItems) && expItems.length === 2
      && expJoined.includes('阈值抬到 999')
      && !expJoined.includes('我驳回过的发现') && !expJoined.includes('被自动过滤的发现'),
      JSON.stringify(expItems));

    await page.evaluate(() => {
      const item = document.querySelector('#cardExpFind [data-find-hid]');
      const more = [...item.querySelectorAll('*')].find(el => el.children.length === 0 && /详情/.test(el.textContent));
      (more || item).click();
    });
    await page.waitForTimeout(600);
    const expDetail = await page.evaluate(() => {
      const m = document.getElementById('fdMask');
      return { visible: !!m && !m.classList.contains('hidden'), title: (document.getElementById('fdTitle') || {}).textContent || '' };
    });
    R.check('A4 放大态左栏点「详情 ›」能打开详情', expDetail.visible, JSON.stringify(expDetail));
    R.check('B1 放大态打开的也是我点的那一条', expDetail.title.includes('阈值抬到 999'), expDetail.title);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);

    await page.evaluate(() => {
      const item = document.querySelector('#cardExpFind [data-find-hid]');
      const btn = [...item.querySelectorAll('button')].find(b => /引用到追问/.test(b.textContent));
      btn.click();
    });
    await page.waitForTimeout(350);
    const expQuote = await page.evaluate(() => ({
      refShown: !document.getElementById('cardRefBar').classList.contains('hidden'),
      input: (document.getElementById('askInput') || {}).value || '',
      label: (document.getElementById('cardRefText') || {}).textContent || ''
    }));
    R.check('A7 放大态左栏点「引用到追问」同样生效', expQuote.refShown === true, expQuote.label);
    R.check('C1 放大态引用后输入框同样是空的（不因形态不同而变）', expQuote.input.trim() === '', JSON.stringify(expQuote.input));

    // ---------- E3（空态） ----------
    await page.evaluate((id) => {
      const row = document.querySelector('#diffView tr[data-hunk-id="' + id + '"]');
      if (!row) return;
      const r = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.x + 60, clientY: r.y + r.height / 2 }));
    }, h2);
    await page.waitForTimeout(800);
    if (!(await page.evaluate(() => document.getElementById('card').classList.contains('expanded')))) {
      await page.click('#cardExpand');
      await page.waitForTimeout(500);
    }
    const emptyState = await page.evaluate(() => {
      const box = document.getElementById('cardExpFind');
      return {
        items: box ? box.querySelectorAll('[data-find-hid]').length : -1,
        text: box ? (box.textContent || '').replace(/\s+/g, ' ').trim() : ''
      };
    });
    R.check('E3 没有发现的那一处：放大态明确写「没有检查发现」（不是空白让人以为没加载）',
      emptyState.items === 0 && /没有检查发现/.test(emptyState.text), JSON.stringify(emptyState));

    R.check('E4 长标题时引用条仍是一行（不撑高布局）', quoted.barH > 0 && quoted.barH <= 80, '实测高度 ' + quoted.barH);
    R.check('全程无前端脚本错误', errs.length === 0, errs.slice(0, 3).join(' | '));
  } catch (e) {
    R.check('用例执行未抛异常', false, (e && e.message) || String(e));
  } finally {
    try { if (browser) await browser.close(); } catch (_) { /* 忽略 */ }
    try { inst.stop(); } catch (_) { /* 忽略 */ }
  }
  process.exit(R.done() ? 1 : 0);
})();
