// tests/ui/u9-view-gaps.js —— 把覆盖清单里 7 条「部分覆盖」补成完全覆盖
//
// 补的是「文档承诺了、但只有护栏/只有后端、没有前端断言」的那几条分支：
//
//   ACC-06  空差异 → 可行动空态（有文案 + 有下一步入口），不是「无匹配文件」也不是空白
//   VIEW-11 文件树工具条三键语义：全部加载 / 全部展开·折叠 / 👁 显示已排除（左右联动）
//   VIEW-12 全部改动被排除时 diff 给「显示这些文件」而不是一片空白
//   VIEW-13 从发现清单「跳到代码」跳到被排除文件 → 眼睛开关自动打开且该处真的可见
//   VIEW-14 说明卡：悬停预览 / 点击钉住 / 再点取消 / 卡内拖选与 diff 拖选都不误触发
//   UI-09   空状态不塌：未加载差异 / 无说明 / 旅程空 / 报告空 / 知识库空
//   EXP-15  逐条走查导航：上一条 / 下一条 / 回到列表，且与 n/p 快捷键走到同一处，到首尾有提示
//
// 造数据的方式（不调真实模型、不连外网）：
//   1. 临时 git 仓库用 tests/lib/harness.makeRepo()；
//   2. 先用 /api/diff 拿到 key 与 hunk id，随后**直接写 store JSON** 注入发现/说明
//      （data/reviews/<key>.json，与 tests/checks/c4-report-export.js、tests/ui/u8 同一手法）；
//   3. 排除清单走界面自己的 localStorage 记忆键（crv_skipdirs:<repo 绝对路径>），
//      再用 👁 按钮触发一次重绘 —— 用的是产品自己的联动路径，不是伪造 DOM。
//
// 判据一律落在「用户能感知的东西」上：可见文案、按钮文案、aria-expanded、可见行、toast 文本。
// 说明卡的钉住态没有暴露到 window（app.js 是 IIFE，state 不可见），所以用行为断言：
//   钉住 = 鼠标移到别处 >250ms 后卡还在；取消 = 同样条件下卡收起。
'use strict';
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');
const { createRunner, startInstance, makeRepo } = require('../lib/harness');

const EXE = process.env.CHROME_PATH
  || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';
const R = createRunner('u9 视图缺口补全（ACC-06 / VIEW-11~14 / UI-09 / EXP-15）');
R.begin();

(async () => {
  // ---------------- 1. 造两个临时仓库 ----------------
  // repoA：20 个文件（够撑出「懒加载只加载了一部分」）+ src/app.js 里 3 处改动
  //       + vendor/lib.js（后面当「已排除目录」用）
  const lines = Array.from({ length: 200 }, (_, i) => `const v${i} = ${i};`);
  const changed = lines.slice();
  changed[20] = 'const v20 = 999;';
  changed[90] = 'const v90 = 999;';
  changed[160] = 'const v160 = 999;';
  const vendorBase = Array.from({ length: 40 }, (_, i) => `export const L${i} = ${i};`);
  const vendorNew = vendorBase.map((s, i) => (i === 5 ? 'export const L5 = 999;' : s));

  const filesA = {
    'src/app.js': lines.join('\n') + '\n',
    'vendor/lib.js': vendorBase.join('\n') + '\n'
  };
  const changeA = {
    'src/app.js': changed.join('\n') + '\n',
    'vendor/lib.js': vendorNew.join('\n') + '\n'
  };
  for (let i = 0; i < 18; i++) {
    const b = [], f = [];
    for (let k = 0; k < 60; k++) {
      b.push(`const b${k} = ${k};`);
      f.push(k === 10 ? `const b${k} = 7;` : `const b${k} = ${k};`);
    }
    filesA[`pkg/f${i}.js`] = b.join('\n') + '\n';
    changeA[`pkg/f${i}.js`] = f.join('\n') + '\n';
  }
  const repoA = makeRepo(filesA, { change: { files: changeA } });

  // repoB：base 与 target 内容完全一致（造 ACC-06 的空差异）
  const identical = { 'src/a.js': 'const a = 1;\nconst b = 2;\n' };
  const repoB = makeRepo(identical, { change: { files: identical } });

  const inst = await startInstance({ config: 'auth:\n  enabled: false', register: false });
  let browser = null;
  try {
    // ---------------- 2. 注入产物（发现 + 一处正式说明） ----------------
    const d = await inst.api('POST', '/api/diff', { repo: repoA.dir, base: 'main', target: 'feature' });
    const key = (d.json || {}).key || '';
    const apiFiles = (d.json || {}).files || [];
    const hunksOf = {};
    for (const f of apiFiles) hunksOf[f.path] = (f.hunks || []).map(h => h.id);
    const hA = hunksOf['src/app.js'] || [];
    const hV = hunksOf['vendor/lib.js'] || [];
    const TOTAL = apiFiles.length;
    R.checkAsync('u9 准备：/api/diff 拿到 20 个改动文件（其中 src/app.js 3 处、vendor/lib.js 1 处）',
      d.status === 200 && TOTAL >= 20 && hA.length === 3 && hV.length === 1,
      { status: d.status, files: TOTAL, srcHunks: hA.length, vendorHunks: hV.length });

    const storePath = path.join(inst.dir, 'data', 'reviews', key + '.json');
    const store = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    // 发现顺序 = 逐条走查顺序（allFindings 只按严重度稳定排序，同级保持注入顺序）
    store.findings = {};
    store.findings[hA[0]] = [{ id: 'q1', hunkId: hA[0], file: 'src/app.js', severity: 'major', category: 'bug', confidence: 'high', title: '第一条发现', description: '说明一', status: 'draft' }];
    store.findings[hA[1]] = [{ id: 'q2', hunkId: hA[1], file: 'src/app.js', severity: 'major', category: 'bug', confidence: 'medium', title: '第二条发现', description: '说明二', status: 'draft' }];
    store.findings[hA[2]] = [{ id: 'q3', hunkId: hA[2], file: 'src/app.js', severity: 'major', category: 'perf', confidence: 'low', title: '第三条发现', description: '说明三', status: 'draft' }];
    store.findings[hV[0]] = [{ id: 'q4', hunkId: hV[0], file: 'vendor/lib.js', severity: 'minor', category: 'style', confidence: 'low', title: '被排除文件的发现', description: '说明四', status: 'draft' }];
    // 只给「第二处」一份正式说明：这样第一处能验「无说明」空态，第二处能验「有说明」
    store.hunks = store.hunks || {};
    store.hunks[hA[1]] = { file: 'src/app.js', body: '**改动目的**：测试用说明\n**影响面**：无' };
    fs.writeFileSync(storePath, JSON.stringify(store, null, 2));
    const NAV_TOTAL = 4;   // 4 条发现 → 逐条走查共 4 站

    // ACC-06 的后端前置：内容完全相同的两个分支确实没有差异
    const dEmpty = await inst.api('POST', '/api/diff', { repo: repoB.dir, base: 'main', target: 'feature' });
    R.checkAsync('ACC-06 准备：base 与 target 内容完全相同的仓库，/api/diff 返回 files=[] 且 totalHunks=0',
      dEmpty.status === 200 && (dEmpty.json.files || []).length === 0 && (dEmpty.json.totalHunks || 0) === 0,
      { status: dEmpty.status, files: ((dEmpty.json || {}).files || []).length, totalHunks: (dEmpty.json || {}).totalHunks });

    // ---------------- 3. 开浏览器 ----------------
    browser = await chromium.launch({ headless: true, executablePath: EXE });
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
    const errs = [];
    page.on('pageerror', e => errs.push(String(e.message)));

    const vis = async (s) => { try { return await page.isVisible(s); } catch (e) { return false; } };
    const clickSafe = async (sel) => {
      try { await page.click(sel, { timeout: 4000, force: true }); return true; }
      catch (e) {
        return await page.evaluate((s) => { const el = document.querySelector(s); if (el) el.click(); return !!el; }, sel);
      }
    };
    const forceClick = async (sel) => page.evaluate((s) => {
      const b = document.querySelector(s);
      if (!b) return false;
      b.disabled = false; b.click(); return true;
    }, sel);
    const toastText = async () => page.evaluate(() => {
      const t = document.getElementById('toast');
      return t && !t.classList.contains('hidden') ? (t.textContent || '') : '';
    });
    const clearToast = async () => page.evaluate(() => {
      const t = document.getElementById('toast'); t.textContent = ''; t.classList.add('hidden');
    });
    // 说明卡状态（不看 window.state：app.js 是 IIFE，state 没暴露）
    const cardUI = async () => page.evaluate(() => {
      const card = document.getElementById('card');
      const body = document.getElementById('cardBody');
      const ex = document.getElementById('btnExplain');
      const nav = document.getElementById('cardFindNav');
      return {
        hidden: card.classList.contains('hidden'),
        body: (body && body.textContent || '').trim(),
        file: (document.getElementById('cardFile') || {}).textContent || '',
        pos: (document.getElementById('cardPos') || {}).textContent || '',
        navHidden: nav.classList.contains('hidden'),
        navPos: (document.getElementById('findNavPos') || {}).textContent || '',
        prevDis: document.getElementById('btnFindPrev').disabled,
        nextDis: document.getElementById('btnFindNext').disabled,
        explainShown: !!(ex && ex.offsetParent)
      };
    });
    // 走查状态：nav 文本 + 当前闪标（flashHunk 只标「这次跳到的那一处」）
    const walkUI = async () => page.evaluate(() => ({
      file: (document.getElementById('cardFile') || {}).textContent || '',
      pos: (document.getElementById('cardPos') || {}).textContent || '',
      nav: (document.getElementById('findNavPos') || {}).textContent || '',
      navHidden: document.getElementById('cardFindNav').classList.contains('hidden'),
      prevDis: document.getElementById('btnFindPrev').disabled,
      nextDis: document.getElementById('btnFindNext').disabled,
      flash: [...new Set([...document.querySelectorAll('#diffView tr.hunk-flash')].map(t => t.dataset.hunkId))]
    }));
    const clearFlash = async () => page.evaluate(() => {
      document.querySelectorAll('#diffView tr.hunk-flash').forEach(t => t.classList.remove('hunk-flash'));
    });
    const loadStat = async () => page.evaluate(() => {
      const t = (document.getElementById('loadStat') || {}).textContent || '';
      const m = /已加载 (\d+)\/(\d+)/.exec(t);
      return { text: t, loaded: m ? Number(m[1]) : -1, total: m ? Number(m[2]) : -1, disable: document.getElementById('btnLoadAll').disabled };
    });
    // 改动行的坐标（用 .hunk-row 的代码单元格：行首的 💬 按钮不在这一列，点上去不会被它抢走）
    const rowPoint = async (hid) => page.evaluate((id) => {
      const tr = document.querySelector('tr.hunk-row[data-hunk-id="' + id + '"]');
      if (!tr) return null;
      tr.scrollIntoView({ block: 'center' });
      const r = tr.getBoundingClientRect();
      return { x: Math.round(r.left + 320), y: Math.round(r.top + r.height / 2) };
    }, hid);
    // 改排除清单：写产品自己的 localStorage 记忆键，再用 👁 触发重绘，最后把眼睛留在「关闭」态
    // （每次点 👁 都会走 resyncSkipView → 左树与右 diff 一起按新清单重绘，所以点一次就等于生效）
    const applySkip = async (list) => {
      await page.evaluate((l) => localStorage.setItem('crv_skipdirs:' + window.__u9repo, l), list);
      await page.evaluate(() => document.getElementById('btnEyeSkip').click());
      await page.waitForTimeout(700);
      const on = await page.evaluate(() => document.getElementById('btnEyeSkip').classList.contains('active'));
      if (on) {
        await page.evaluate(() => document.getElementById('btnEyeSkip').click());
        await page.waitForTimeout(700);
      }
    };
    const eyeState = async () => page.evaluate(() => ({
      text: (document.getElementById('btnEyeSkip').textContent || '').trim(),
      active: document.getElementById('btnEyeSkip').classList.contains('active'),
      treeVendor: !!document.querySelector('#fileTree .titem.file[data-path="vendor/lib.js"]'),
      diffVendor: !!document.querySelector('#diffView .file-block[data-path="vendor/lib.js"]'),
      diffNote: (document.querySelector('#diffView .diff-skip-note') || {}).textContent || '',
      treeNote: (document.querySelector('#fileTree .ft-note') || {}).textContent || '',
      empty: (document.querySelector('#diffView .diff-empty') || {}).textContent || '',
      blocks: document.querySelectorAll('#diffView .file-block').length
    }));

    // 页面里记一份 repo 绝对路径（排除清单记忆键要用它拼）
    await page.addInitScript((p) => { window.__u9repo = p; }, repoA.dir);

    // ---------------- 4. UI-09（未加载差异） ----------------
    await page.goto(inst.url, { waitUntil: 'domcontentloaded' });
    const bootEmpty = await page.waitForSelector('#diffView .diff-empty', { timeout: 9000 }).catch(() => null);
    await page.waitForTimeout(400);
    const boot = await page.evaluate(() => {
      const box = document.querySelector('#diffView .diff-empty');
      const r = box ? box.getBoundingClientRect() : null;
      const btn = box ? box.querySelector('button') : null;
      return {
        text: box ? (box.textContent || '').replace(/\s+/g, ' ').trim() : '',
        hasBtn: !!btn,
        btnText: btn ? (btn.textContent || '').trim() : '',
        rect: r ? { w: Math.round(r.width), h: Math.round(r.height) } : null
      };
    });
    R.checkAsync('UI-09 未加载差异：差异区不塌，有文案（非空、不是「加载中」）+ 有下一步按钮 + 容器 rect>0',
      !!bootEmpty && boot.text.length > 12 && !/加载中/.test(boot.text) && boot.hasBtn && boot.rect && boot.rect.w > 0 && boot.rect.h > 0,
      boot);

    // ---------------- 5. 载入 repoA 的差异 ----------------
    if (await page.evaluate(() => { const e = document.getElementById('cfgSection'); return e && e.classList.contains('folded'); })) await clickSafe('#btnCfgFold');
    await page.fill('#repoPath', repoA.dir);
    await clickSafe('#btnLoadRepo');
    await page.waitForFunction(() => { const b = document.getElementById('baseBranch'); return b && !b.disabled; }, null, { timeout: 20000 }).catch(() => null);
    await page.fill('#baseBranch', 'main');
    await page.fill('#targetBranch', 'feature');
    await clickSafe('#btnDiff');
    await page.waitForFunction(() => document.querySelectorAll('#fileTree .titem.file').length >= 1, null, { timeout: 25000 }).catch(() => null);
    await page.waitForTimeout(1500);
    const treeFiles = await page.evaluate(() => document.querySelectorAll('#fileTree .titem.file').length);
    R.checkAsync(`u9 准备：文件树列出 ${TOTAL} 个文件、diff 区 ${TOTAL} 个文件块`, treeFiles === TOTAL,
      { treeFiles, TOTAL });

    // ---------------- 6. VIEW-11：全部加载 ----------------
    const before = await loadStat();
    R.checkAsync('VIEW-11 「全部加载」前：大 diff 只懒加载了一部分文件（已加载 K/N，K<N）',
      before.loaded >= 1 && before.total === TOTAL && before.loaded < before.total && before.disable === false,
      before);
    await clickSafe('#btnLoadAll');
    const settled = await page.waitForFunction(() => {
      const t = (document.getElementById('loadStat') || {}).textContent || '';
      const m = /已加载 (\d+)\/(\d+)/.exec(t);
      return !!m && m[1] === m[2];
    }, null, { timeout: 30000 }).then(() => true).catch(() => false);
    await page.waitForTimeout(600);
    const after = await loadStat();
    const cached = await page.evaluate(() => ({
      ph: document.querySelectorAll('#diffView .file-ph').length,
      blocks: document.querySelectorAll('#diffView .file-block').length
    }));
    R.checkAsync('VIEW-11 「全部加载」把剩余文件一次加载完：计数 K/N → N/N，按钮转 disabled，占位块归零',
      settled && after.loaded === after.total && after.total === TOTAL && after.disable === true && cached.ph === 0,
      { settled, before, after, cached });

    // ---------------- 7. VIEW-11：全部展开 / 折叠 ----------------
    const expandState = async () => page.evaluate(() => ({
      text: (document.getElementById('btnExpandAll').textContent || '').trim(),
      dirs: [...document.querySelectorAll('#fileTree .titem.dir')].map(e => e.getAttribute('aria-expanded')),
      files: document.querySelectorAll('#fileTree .titem.file').length
    }));
    await clickSafe('#btnExpandAll');
    await page.waitForTimeout(400);
    const exp1 = await expandState();
    R.checkAsync('VIEW-11 「全部展开」：目录展开态全变 true、按钮转「折叠全部」',
      exp1.dirs.length >= 2 && exp1.dirs.every(v => v === 'true') && exp1.text === '折叠全部' && exp1.files === TOTAL,
      exp1);
    await clickSafe('#btnExpandAll');
    await page.waitForTimeout(400);
    const exp2 = await expandState();
    R.checkAsync('VIEW-11 「折叠全部」：目录展开态全变 false、文件行全部收起',
      exp2.dirs.length >= 2 && exp2.dirs.every(v => v === 'false') && exp2.text === '全部展开' && exp2.files === 0,
      exp2);
    await clickSafe('#btnExpandAll');
    await page.waitForTimeout(400);
    const exp3 = await expandState();
    R.checkAsync('VIEW-11 再点「全部展开」恢复：文件行回来，展开态与折叠前一致',
      exp3.dirs.every(v => v === 'true') && exp3.text === '折叠全部' && exp3.files === TOTAL,
      exp3);

    // ---------------- 8. VIEW-14 说明卡显隐状态机 + UI-09（无说明空态） ----------------
    const p0 = await rowPoint(hA[0]);
    R.checkAsync('VIEW-14 准备：第一处改动行在视口内可交互', !!p0, p0 || '找不到 hunk-row');
    // 8.1 悬停 → 出现
    await page.mouse.move(p0.x, p0.y);
    await page.waitForTimeout(450);
    const hovered = await cardUI();
    R.checkAsync('VIEW-14 悬停改动行弹出说明卡（预览态，未钉住）',
      hovered.hidden === false && hovered.file === 'src/app.js', hovered);
    // 8.2 移开 → 自动收起
    await page.mouse.move(4, 4);
    await page.waitForTimeout(700);
    const away = await cardUI();
    R.checkAsync('VIEW-14 鼠标移开后悬停预览自动收起（不会赖在屏幕上）', away.hidden === true, away);
    // 8.3 点击 → 钉住（鼠标移开仍显示）
    await page.mouse.move(p0.x, p0.y);
    await page.waitForTimeout(300);
    await page.mouse.click(p0.x, p0.y);
    await page.waitForTimeout(450);
    const clicked = await cardUI();
    await page.mouse.move(4, 4);
    await page.waitForTimeout(700);
    const clickedAway = await cardUI();
    R.checkAsync('VIEW-14 点击改动行把说明卡钉住（鼠标移开 >250ms 后仍然显示）',
      clicked.hidden === false && clickedAway.hidden === false, { clicked, clickedAway });
    // 8.4 再点一次 → 取消钉住
    await page.mouse.move(p0.x, p0.y);
    await page.waitForTimeout(250);
    await page.mouse.click(p0.x, p0.y);
    await page.waitForTimeout(300);
    await page.mouse.move(4, 4);
    await page.waitForTimeout(700);
    const unpinned = await cardUI();
    R.checkAsync('VIEW-14 再点一次取消钉住（同条件下卡又自动收起）', unpinned.hidden === true, unpinned);
    // 8.5 卡内拖选文本 → 卡不关
    await page.mouse.move(p0.x, p0.y);
    await page.waitForTimeout(300);
    await page.mouse.click(p0.x, p0.y);
    await page.waitForTimeout(350);
    const cb = await page.evaluate(() => {
      const r = document.getElementById('cardBody').getBoundingClientRect();
      return { x: Math.round(r.left + 12), y: Math.round(r.top + 10) };
    });
    await page.mouse.move(cb.x, cb.y);
    await page.mouse.down();
    await page.mouse.move(cb.x + 120, cb.y + 12, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(350);
    const cardDrag = await page.evaluate(() => ({
      sel: String(window.getSelection() || ''),
      hidden: document.getElementById('card').classList.contains('hidden')
    }));
    await page.mouse.move(4, 4);
    await page.waitForTimeout(700);
    const cardDragAway = await cardUI();
    R.checkAsync('VIEW-14 在卡内拖选文本不会把卡关掉（选区成立，卡仍可见）',
      cardDrag.sel.trim().length > 0 && cardDrag.hidden === false && cardDragAway.hidden === false,
      { cardDrag, hiddenAfter: cardDragAway.hidden });
    // 收掉卡内选区（否则后面点改动行时 tr 的 click 会以为「刚拖选过」而不响应，测出来是假象）
    await page.evaluate(() => { const s = window.getSelection(); if (s) s.removeAllRanges(); });

    // 8.6 diff 里拖选代码 → 不误钉住（拖选期间卡要让开选区，之后也不能被钉在这一处）
    await page.mouse.move(p0.x, p0.y);
    await page.waitForTimeout(200);
    await page.mouse.click(p0.x, p0.y);   // 先解除钉住
    await page.waitForTimeout(300);
    await page.mouse.move(4, 4);
    await page.waitForTimeout(600);
    const codeSel = 'tr.hunk-row[data-hunk-id="' + hA[0] + '"] td.code';
    const cp = await page.evaluate((s) => {
      const td = document.querySelector(s);
      if (!td) return null;
      td.scrollIntoView({ block: 'center' });
      const r = td.getBoundingClientRect();
      return { x: Math.round(r.left + 6), y: Math.round(r.top + r.height / 2), dy: Math.round(r.height) };
    }, codeSel);
    await page.mouse.move(cp.x, cp.y);
    await page.mouse.down();
    await page.mouse.move(cp.x + 220, cp.y + cp.dy * 2, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(400);
    const diffDrag = await page.evaluate(() => ({
      sel: String(window.getSelection() || ''),
      cardHidden: document.getElementById('card').classList.contains('hidden'),
      selHintShown: !document.getElementById('selHint').classList.contains('hidden')
    }));
    await page.mouse.move(4, 4);
    await page.waitForTimeout(700);
    const diffDragAway = await cardUI();
    // 还没被钉住：此时 hover 第二处，卡应换到第二处的内容（钉住的话会一直停在第一处）
    const p1 = await rowPoint(hA[1]);
    await page.mouse.move(p1.x, p1.y);
    await page.waitForTimeout(500);
    const afterSwitch = await cardUI();
    R.checkAsync('VIEW-14 在 diff 里拖选代码不会误把说明卡钉住（拖选不触发钉住，之后悬停仍能换到别处）',
      diffDrag.sel.trim().length > 0 && diffDrag.cardHidden === true && diffDragAway.hidden === true &&
      afterSwitch.pos && afterSwitch.pos !== hovered.pos,
      { selLen: diffDrag.sel.trim().length, hiddenDuring: diffDrag.cardHidden, hiddenAfter: diffDragAway.hidden, pos1: hovered.pos, pos2: afterSwitch.pos });
    await page.evaluate(() => { const s = window.getSelection(); if (s) s.removeAllRanges(); });

    // 8.7 UI-09（无说明）：第一处没有正式说明 → 卡片给空态文案 + 「AI 实时解读」按钮
    // 注意：8.6 里 scrollIntoView 过，p0 是旧坐标，必须重算，否则悬停落在别的行上（会验错对象）；
    // 且滚动后 leave/enter 的先后不定，先让鼠标离开所有改动行再进目标行，否则刚弹出的卡会被上一行的
    // mouseleave 定时器顺手收掉（这正是第一版假红的原因）。
    const p0b = await rowPoint(hA[0]);
    await page.mouse.move(2, 2);
    await page.waitForTimeout(250);
    await page.mouse.move(p0b.x, p0b.y);
    await page.waitForTimeout(550);
    const noExplain = await page.evaluate(() => {
      const card = document.getElementById('card');
      const body = document.getElementById('cardBody');
      const r = body.getBoundingClientRect();
      return {
        hidden: card.classList.contains('hidden'),
        text: (body.textContent || '').trim(),
        btn: document.getElementById('btnExplain').offsetParent ? (document.getElementById('btnExplain').textContent || '').trim() : '',
        rect: { w: Math.round(r.width), h: Math.round(r.height) }
      };
    });
    R.checkAsync('UI-09 无说明：卡片给「暂无预生成说明」文案 + 「AI 实时解读」按钮 + 容器 rect>0',
      noExplain.hidden === false && noExplain.text.length > 10 && !/加载中/.test(noExplain.text) &&
      noExplain.btn.length > 0 && noExplain.rect.w > 0 && noExplain.rect.h > 0,
      noExplain);
    await page.mouse.move(4, 4);
    await page.waitForTimeout(600);
    await clickSafe('#cardClose');
    await page.waitForTimeout(300);

    // ---------------- 9. VIEW-11 👁 显示已排除（左右联动） ----------------
    await applySkip('vendor');
    const eyeOff = await eyeState();
    R.checkAsync('VIEW-11 👁 关闭时左右同口径：树里与被排除文件同名的行和 diff 里的块同时消失（并各自给出提示）',
      eyeOff.active === false && !eyeOff.treeVendor && !eyeOff.diffVendor &&
      /隐藏 1 个文件/.test(eyeOff.treeNote) && /隐藏 1 个文件/.test(eyeOff.diffNote) && eyeOff.blocks === TOTAL - 1,
      eyeOff);
    await clickSafe('#btnEyeSkip');
    await page.waitForTimeout(800);
    const eyeOn = await eyeState();
    R.checkAsync('VIEW-11 👁 打开时左右联动出现同一文件（树行 + diff 块 + 「已排除」半透明标记）',
      eyeOn.active === true && /隐藏已排除/.test(eyeOn.text) && eyeOn.treeVendor && eyeOn.diffVendor &&
      eyeOn.blocks === TOTAL &&
      await page.evaluate(() => !!document.querySelector('#diffView .file-block.is-excluded')),
      eyeOn);
    R.checkAsync('VIEW-11 👁 按钮上带被排除文件数（打开/关闭两种文案都带 (1)）',
      /\(1\)/.test(eyeOn.text) && /\(1\)/.test(eyeOff.text), { on: eyeOn.text, off: eyeOff.text });

    // ---------------- 10. VIEW-12 全部被排除时的空态与「显示这些文件」 ----------------
    await applySkip('vendor, src, pkg');
    const allEx = await eyeState();
    R.checkAsync('VIEW-12 全部改动都被排除时 diff 不空白，给出「显示这些文件」入口',
      allEx.active === false && allEx.blocks === 0 && /显示这些文件/.test(allEx.empty) &&
      await page.evaluate(() => !!document.getElementById('btnEmptyShowExcl')),
      allEx);
    R.checkAsync('VIEW-12 空态说清为什么没有可看的改动（N 个文件按排除清单被隐藏）',
      new RegExp(TOTAL + ' 个文件').test(allEx.empty) && /排除/.test(allEx.empty), allEx.empty);
    await page.evaluate(() => { const b = document.getElementById('btnEmptyShowExcl'); if (b) b.click(); });
    await page.waitForTimeout(1200);
    const showAll = await eyeState();
    R.checkAsync('VIEW-12 点「显示这些文件」后全部改动真的显示出来（眼睛转为打开，文件块全回来）',
      showAll.active === true && showAll.blocks === TOTAL && !/全部落在/.test(showAll.empty),
      showAll);

    // ---------------- 11. VIEW-13 跳到被排除文件时自动切到「显示已排除」 ----------------
    await applySkip('vendor');
    const vBefore = await eyeState();
    R.checkAsync('VIEW-13 准备：被排除文件在树与 diff 里都不可见（眼睛关闭）',
      vBefore.active === false && !vBefore.treeVendor && !vBefore.diffVendor, vBefore);
    await page.mouse.move(4, 4);
    await clickSafe('#btnFindingsPanel');
    await page.waitForTimeout(900);
    const panel = await page.evaluate(() => ({
      items: document.querySelectorAll('#findingsList .fitem').length,
      titles: [...document.querySelectorAll('#findingsList .fi-title')].map(e => (e.textContent || '').trim()),
      jumps: [...document.querySelectorAll('#findingsList button[data-jump]')].map(b => b.dataset.jump)
    }));
    R.checkAsync('VIEW-13 准备：发现清单列出 4 条（含被排除文件里的那条）', panel.items === 4, panel);
    await page.evaluate(() => {
      const bs = [...document.querySelectorAll('#findingsList button[data-jump]')];
      (bs[bs.length - 1] || { click() {} }).click();       // 最后一条 = vendor/lib.js 里的发现
    });
    await page.waitForTimeout(3500);
    const vAfter = await page.evaluate((vid) => ({
      eyeText: (document.getElementById('btnEyeSkip').textContent || '').trim(),
      eyeActive: document.getElementById('btnEyeSkip').classList.contains('active'),
      diffVendor: !!document.querySelector('#diffView .file-block[data-path="vendor/lib.js"]'),
      rows: document.querySelectorAll('tr[data-hunk-id="' + vid + '"]').length,
      cardHidden: document.getElementById('card').classList.contains('hidden'),
      cardFile: (document.getElementById('cardFile') || {}).textContent || '',
      nav: (document.getElementById('findNavPos') || {}).textContent || '',
      maskClosed: document.getElementById('findingsMask').classList.contains('hidden')
    }), hV[0]);
    R.checkAsync('VIEW-13 从发现清单「跳到代码」跳到被排除文件时，眼睛开关自动打开（不再跳进一片空白）',
      vAfter.eyeActive === true && /隐藏已排除/.test(vAfter.eyeText) && vAfter.diffVendor === true && vAfter.maskClosed === true,
      vAfter);
    R.checkAsync('VIEW-13 跳过去后该处改动真的可见（hunk 行渲染出来 + 说明卡钉住并指向该文件）',
      vAfter.rows > 0 && vAfter.cardHidden === false && vAfter.cardFile === 'vendor/lib.js',
      vAfter);

    // ---------------- 12. EXP-15 逐条走查（按钮 / n·p 一致 + 首尾提示） ----------------
    await clickSafe('#btnFindingsPanel');
    await page.waitForTimeout(900);
    await clearFlash();
    await page.evaluate(() => { const b = document.querySelectorAll('#findingsList button[data-jump]')[0]; if (b) b.click(); });
    await page.waitForTimeout(1800);
    const at1 = await walkUI();
    R.checkAsync(`EXP-15 从发现跳到代码后进入逐条走查：显示「第 1/${NAV_TOTAL} 条」并定位到第一处`,
      at1.navHidden === false && at1.nav === `第 1/${NAV_TOTAL} 条` && at1.flash.length === 1 && at1.flash[0] === hA[0] &&
      at1.prevDis === true && at1.nextDis === false,
      at1);
    await clearFlash();
    await clickSafe('#btnFindNext');
    await page.waitForTimeout(1600);
    const at2 = await walkUI();
    R.checkAsync('EXP-15 点「下一条」走到第 2 条并定位到该处改动',
      at2.nav === `第 2/${NAV_TOTAL} 条` && at2.flash.length === 1 && at2.flash[0] === hA[1] && at2.prevDis === false,
      at2);
    await clearFlash();
    await clickSafe('#btnFindPrev');
    await page.waitForTimeout(1600);
    const back1 = await walkUI();
    R.checkAsync('EXP-15 点「上一条」回到第 1 条并定位回该处改动',
      back1.nav === `第 1/${NAV_TOTAL} 条` && back1.flash.length === 1 && back1.flash[0] === hA[0],
      back1);
    // 与 n / p 一致性：先回到第 2 条，再分别用「下一条」按钮和 n 各走一格，比较落点是否同一处
    await clearFlash(); await clickSafe('#btnFindNext'); await page.waitForTimeout(1500);
    await clearFlash(); await clickSafe('#btnFindNext'); await page.waitForTimeout(1600);
    const byBtn = await walkUI();
    await clearFlash(); await clickSafe('#btnFindPrev'); await page.waitForTimeout(1500);   // 退回第 2 条
    await page.keyboard.press('n');
    await page.waitForTimeout(1600);
    const byKey = await walkUI();
    R.checkAsync('EXP-15 键盘 n 与「下一条」走到同一处（站号、闪标、卡片位置都一致）',
      byKey.nav === byBtn.nav && byKey.flash.join() === byBtn.flash.join() &&
      byKey.pos === byBtn.pos && byKey.file === byBtn.file,
      { byBtn, byKey });
    // p 与「上一条」
    await clearFlash(); await page.keyboard.press('p'); await page.waitForTimeout(1600);
    const byKeyP = await walkUI();
    await clearFlash(); await clickSafe('#btnFindNext'); await page.waitForTimeout(1500);   // 回到第 3 条
    await clearFlash(); await clickSafe('#btnFindPrev'); await page.waitForTimeout(1600);
    const byBtnP = await walkUI();
    R.checkAsync('EXP-15 键盘 p 与「上一条」走到同一处（站号、闪标、卡片位置都一致）',
      byKeyP.nav === byBtnP.nav && byKeyP.flash.join() === byBtnP.flash.join() &&
      byKeyP.pos === byBtnP.pos && byKeyP.file === byBtnP.file,
      { byKeyP, byBtnP });
    // 到首：按钮置灰 + 强行触发给提示（v2.15.23 把静默 return 改成 toast）
    while ((await page.evaluate(() => document.getElementById('btnFindPrev').disabled)) === false) {
      await clickSafe('#btnFindPrev');
      await page.waitForTimeout(1200);
    }
    const first = await walkUI();
    await clearToast();
    await forceClick('#btnFindPrev');
    await page.waitForTimeout(500);
    const firstToast = await toastText();
    R.checkAsync('EXP-15 到第一条时「上一条」置灰，强行触发给提示「已经是第一条了」（不再静默无反应）',
      first.nav === `第 1/${NAV_TOTAL} 条` && first.prevDis === true && /已经是第一条/.test(firstToast),
      { nav: first.nav, prevDis: first.prevDis, toast: firstToast });
    // 到尾
    for (let i = 0; i < NAV_TOTAL + 2 && (await page.evaluate(() => document.getElementById('btnFindNext').disabled)) === false; i++) {
      await clickSafe('#btnFindNext');
      await page.waitForTimeout(1200);
    }
    const last = await walkUI();
    await clearToast();
    await forceClick('#btnFindNext');
    await page.waitForTimeout(500);
    const lastToast = await toastText();
    R.checkAsync(`EXP-15 到最后一条（第 ${NAV_TOTAL} 条）时「下一条」置灰，强行触发给提示「已经是最后一条了」`,
      last.nav === `第 ${NAV_TOTAL}/${NAV_TOTAL} 条` && last.nextDis === true && /已经是最后一条/.test(lastToast),
      { nav: last.nav, nextDis: last.nextDis, toast: lastToast });
    // 回到列表
    await clickSafe('#btnFindBackList');
    await page.waitForTimeout(700);
    R.checkAsync('EXP-15 「回到列表」真的回到发现清单（清单重新打开、筛选保留）',
      await vis('#findingsMask'),
      await page.evaluate(() => ({
        mask: !document.getElementById('findingsMask').classList.contains('hidden'),
        items: document.querySelectorAll('#findingsList .fitem').length
      })));
    // 没有走查上下文时也不许静默（关卡片会清掉走查序列）
    // 注意：必须先把发现清单关掉 —— 它盖在说明卡上面，force click 也会被它接住，卡片其实没被关
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    await page.evaluate(() => { const b = document.getElementById('cardClose'); if (b) b.click(); });
    await page.waitForTimeout(400);
    await clearToast();
    await forceClick('#btnFindNext');
    await page.waitForTimeout(500);
    const noCtx = await toastText();
    R.checkAsync('EXP-15 没有走查上下文时点「下一条」给可执行提示（v2.15.23：不再静默 return）',
      /先从「发现清单」|跳到代码/.test(noCtx), noCtx);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);

    // ---------------- 13. UI-09（旅程空 / 报告空 / 知识库空） ----------------
    await page.mouse.move(4, 4);
    await page.evaluate(() => { const c = document.getElementById('card'); if (c) c.classList.add('hidden'); });
    await clickSafe('#jrTab');
    await page.waitForTimeout(1400);
    const jrEmpty = await page.evaluate(() => {
      const el = document.getElementById('jrEmpty');
      const r = el.getBoundingClientRect();
      const btn = el.querySelector('button');
      return {
        hidden: el.classList.contains('hidden'),
        text: (el.textContent || '').replace(/\s+/g, ' ').trim(),
        btnText: btn ? (btn.textContent || '').trim() : '',
        rect: { w: Math.round(r.width), h: Math.round(r.height) },
        btns: [...el.querySelectorAll('button')].map(b => b.id)
      };
    });
    R.checkAsync('UI-09 旅程空：抽屉给文案（非空、不是「读取中」）+ 有「只生成旅程」按钮 + 容器 rect>0',
      jrEmpty.hidden === false && jrEmpty.text.length > 12 && !/正在读取/.test(jrEmpty.text) &&
      /只生成旅程/.test(jrEmpty.btnText) && jrEmpty.rect.w > 0 && jrEmpty.rect.h > 0,
      jrEmpty);
    await clickSafe('#jrClose');
    await page.waitForTimeout(500);

    await clickSafe('#btnReports');
    await page.waitForTimeout(1400);
    const repEmpty = await page.evaluate(() => {
      const el = document.getElementById('reportsList');
      const r = el.getBoundingClientRect();
      const arch = document.getElementById('btnArchive');
      return {
        text: (el.textContent || '').replace(/\s+/g, ' ').trim(),
        rect: { w: Math.round(r.width), h: Math.round(r.height) },
        archiveEntry: !!arch && !arch.disabled,
        maskOpen: !document.getElementById('reportsMask').classList.contains('hidden')
      };
    });
    R.checkAsync('UI-09 报告空：文案（非空、不是「读取中」）+ 文案指的「归档报告」入口确实存在且可用 + 容器 rect>0',
      repEmpty.maskOpen && repEmpty.text.length > 12 && !/读取中/.test(repEmpty.text) &&
      /归档/.test(repEmpty.text) && repEmpty.archiveEntry && repEmpty.rect.w > 0 && repEmpty.rect.h > 0,
      repEmpty);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);

    await clickSafe('#btnKb');
    await page.waitForTimeout(1400);
    const kbEmpty = await page.evaluate(() => {
      const el = document.getElementById('kbList');
      const r = el.getBoundingClientRect();
      const add = document.getElementById('btnKbAdd');
      return {
        text: (el.textContent || '').replace(/\s+/g, ' ').trim(),
        rect: { w: Math.round(r.width), h: Math.round(r.height) },
        addShown: !!(add && add.offsetParent),
        addText: add ? (add.textContent || '').trim() : '',
        maskOpen: !document.getElementById('kbMask').classList.contains('hidden')
      };
    });
    R.checkAsync('UI-09 知识库空：文案（非空、不是「加载中」）+ 有「添加到知识库」按钮 + 容器 rect>0',
      kbEmpty.maskOpen && kbEmpty.text.length > 12 && !/加载中/.test(kbEmpty.text) &&
      kbEmpty.addShown && kbEmpty.addText.length > 0 && kbEmpty.rect.w > 0 && kbEmpty.rect.h > 0,
      kbEmpty);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);

    // ---------------- 14. ACC-06 空差异 → 可行动空态（repoB：两个分支内容完全一致） ----------------
    // 换仓库到 repoB：这里必须等 /api/repo 真的回来再点「查看差异」——
    // 上一轮已经加载过仓库，base 输入框早就不是 disabled 了，只等 disabled 会立刻返回，
    // 结果点「查看差异」时 state.repo 还是旧仓库（第一版就是这么假红的）。
    if (await page.evaluate(() => { const e = document.getElementById('cfgSection'); return e && e.classList.contains('folded'); })) await clickSafe('#btnCfgFold');
    await page.waitForTimeout(250);
    await page.fill('#repoPath', repoB.dir);
    await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/api/repo') && r.request().method() === 'POST', { timeout: 20000 }).catch(() => null),
      clickSafe('#btnLoadRepo')
    ]);
    await page.waitForTimeout(700);
    await page.fill('#baseBranch', 'main');
    await page.fill('#targetBranch', 'feature');
    await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/api/diff') && r.request().method() === 'POST', { timeout: 25000 }).catch(() => null),
      clickSafe('#btnDiff')
    ]);
    await page.waitForTimeout(1500);
    const emptyState = await page.evaluate(() => {
      const box = document.querySelector('#diffView .diff-empty');
      const r = box ? box.getBoundingClientRect() : null;
      const btn = box ? box.querySelector('button') : null;
      const tree = (document.getElementById('fileTree').textContent || '').replace(/\s+/g, ' ').trim();
      return {
        found: !!box,
        text: box ? (box.textContent || '').replace(/\s+/g, ' ').trim() : '',
        btnText: btn ? (btn.textContent || '').trim() : '',
        rect: r ? { w: Math.round(r.width), h: Math.round(r.height) } : null,
        treeText: tree,
        blocks: document.querySelectorAll('#diffView .file-block').length
      };
    });
    R.checkAsync('ACC-06 空差异：diff 区给「没有差异」的可行动空态（有文案、容器 rect>0、不是一片空白）',
      emptyState.found && emptyState.blocks === 0 && emptyState.text.length > 12 &&
      /没有差异/.test(emptyState.text) && emptyState.rect.w > 0 && emptyState.rect.h > 0,
      emptyState);
    R.checkAsync('ACC-06 空态不是文件树那句「无匹配文件」（两者口径必须分开）',
      !/无匹配文件/.test(emptyState.text) && /本次比对没有差异/.test(emptyState.treeText),
      { diffText: emptyState.text, treeText: emptyState.treeText });
    R.checkAsync('ACC-06 空态带「换个 base / target」入口（下一步按钮在）',
      /换个 base/.test(emptyState.btnText), emptyState.btnText);
    await page.evaluate(() => { const b = document.getElementById('btnEmptySwitch'); if (b) b.click(); });
    await page.waitForTimeout(800);
    const switched = await page.evaluate(() => ({
      folded: document.getElementById('cfgSection').classList.contains('folded'),
      active: document.activeElement ? (document.activeElement.id || document.activeElement.tagName) : ''
    }));
    R.checkAsync('ACC-06 点「换个 base / target」真的展开配置区并聚焦 base 分支（按钮可用，不是死按钮）',
      switched.folded === false && switched.active === 'baseBranch', switched);

    // ---------------- 15. 收尾 ----------------
    R.checkAsync('u9 全程无未捕获前端异常', errs.length === 0, errs.slice(0, 3).join(' | '));
  } catch (e) {
    R.check('u9 用例未抛异常', false, String((e && e.message) || e).split('\n')[0]);
  } finally {
    try { if (browser) await browser.close(); } catch (e) { /* silent-ok */ }
    inst.stop();
    repoA.rm();
    repoB.rm();
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', e && e.stack || e); process.exit(2); });
