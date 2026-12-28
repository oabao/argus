// tests/ui/u12-card-expand.js —— 说明卡 / 划词卡的「放大态」（v2.15.24）
//
// 为什么要单开一组：放大态不是换个尺寸那么简单，它同时改了
//   ① 布局（单列 → 左原文 / 右对话）、② 追问区高度上限（200px → 随内容伸缩）、
//   ③ 定位策略（浮层 left/top → CSS 居中 translate）、④ Esc 的层级语义（先收回再关闭）。
// u5 只能断言「点 ⤢ 有反馈」，u1 只断言「浮层在视口内」，都不管这些语义 —— 所以单独测。
//
// 覆盖 UI-15：
//   1. 常态仍是 420px 浮层，左栏不显示；
//   2. 点 ⤢ 后：居中、尺寸 ≤ 视口 94%/92%、左栏出现且代码行数 > 0、行号连续、命中行有高亮；
//   3. 追问区不再被 200px 截断（填 6 轮后高度应显著大于 200）；
//   4. 放大态下所有操作按钮仍在（实时解读 / 评论 / 仅生成此文件 / 提问框），且可点；
//   5. 「打开原文」把左栏换成从第 1 行起的整文件；
//   6. 放大态不能拖动（居中布局，拖动会破位）；
//   7. Esc 一次只退一层：先收回放大并**回到展开前的位置**，再按才关闭；
//   8. ≤900 视口下改成上下堆叠（左代码在上、右对话在下）；
//   9. 划词卡同样是「左选中代码 / 右分析」，Esc 只收回不关闭；
//  10. 左栏是**材料区**：代码 + AI 说明 + 检查发现（说明与发现都可能被选中追问）；
//  11. 「隐藏原文」后对话区占满整宽，且偏好被记住（localStorage）；
//  12. 字号可切 12/14/16/18 并记住；
//  13. 选中即引用：代码 / AI 说明 / 检查发现三种来源，引用条文案与发给模型的问题都要对；
//  14. 左右分栏可拖：拖动改宽、双击复位、宽度被记住、窄屏（≤900）自动隐藏拖拽条。
'use strict';
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');
const { createRunner, startInstance, makeRepo } = require('../lib/harness');

const EXE = process.env.CHROME_PATH
  || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';

const R = createRunner('u12 说明卡/划词卡放大');
R.begin();

const mkBody = (n, hitLines) => {
  const hitSet = new Set(Array.isArray(hitLines) ? hitLines : [hitLines]);
  return Array.from({ length: n }, (_, i) =>
    (hitSet.has(i) ? 'const v' + i + ' = 999;   // 这行是本次改动' : 'const v' + i + ' = ' + i + ';')).join('\n') + '\n';
};

(async () => {
  const inst = await startInstance({ config: 'auth:\n  enabled: false' });
  let repo = null;
  let browser = null;
  const errs = [];
  try {
    // 80 行文件、连续改第 21–23 行：验证多行改动全部高亮（旧实现只标 hunk 起始行）
    repo = makeRepo(
      { 'lib/x.js': mkBody(80, -1) },
      { change: { files: { 'lib/x.js': mkBody(80, [20, 21, 22]) } } }
    );
    const d = await inst.api('POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature', full: true });
    const key = (d.json || {}).key || '';
    const hunkId = ((d.json || {}).files || []).flatMap(f => (f.hunks || []).map(h => h.id))[0] || '';
    R.checkAsync('EXP-01 准备：/api/diff 拿到 key 与 1 处改动', d.status === 200 && !!key && !!hunkId, `key=${key} hunk=${hunkId}`);
    // 注入产物：说明 + 2 条检查发现 + 1 轮追问（放大态要把三类材料都摆出来）
    const store = {
      repo: repo.dir, base: 'main', target: 'feature',
      hunks: { [hunkId]: { file: 'lib/x.js', body: '**改动逻辑**：把 `v20` 从 20 改成 999。\n\n**影响面**：只影响内部常量，对外接口不变。' } },
      contexts: {}, findings: { [hunkId]: [
        { id: 'f1', severity: 'blocker', category: 'concurrency', title: '阈值抬到 999ms，串行重试可能超过前端超时', status: 'draft', evidence: 'lib/x.js:20 阈值 999；lib/x.js:44 重试 3 次 → 最坏 2.997s' },
        { id: 'f2', severity: 'minor', category: 'style', title: '三处同类阈值可提为具名常量', status: 'draft', evidence: 'lib/x.js:18-20 三行分别硬编码' }
      ] },
      threads: { [hunkId]: [{ q: '会不会让前端超时？', a: '不会，但要盯 P99：单次 999ms 有余量，连续重试才是风险。' }] },
      md: '', meta: { model: 'stub', generatedAt: new Date().toISOString(), intent: '压住重试风暴' }
    };
    const storeFile = path.join(inst.dir, 'data', 'reviews', key + '.json');
    fs.mkdirSync(path.dirname(storeFile), { recursive: true });
    fs.writeFileSync(storeFile, JSON.stringify(store), 'utf8');

    browser = await chromium.launch({ headless: true, executablePath: EXE });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', e => errs.push(String(e.message || e)));
    // 抓 /api/ask 的请求体：引用到底有没有拼进 question，只能从发出去的请求看（不能靠界面文字猜）
    const asked = [];
    page.on('request', r => {
      if (r.url().includes('/api/ask') && r.method() === 'POST') {
        try { asked.push(JSON.parse(r.postData() || '{}')); } catch (e) { /* 忽略 */ }
      }
    });

    await page.goto(inst.url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1100);
    // 加载仓库 → 看差异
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
    await page.waitForTimeout(700);

    // 用真实鼠标点改动行打开说明卡（最接近用户路径）
    const row = await page.$('#diffView tr[data-hunk-id]');
    const rb = await row.boundingBox();
    await page.mouse.click(rb.x + 60, rb.y + rb.height / 2);
    await page.waitForFunction(() => !document.getElementById('card').classList.contains('hidden'), null, { timeout: 8000 });
    await page.waitForTimeout(500);

    const geo = () => page.evaluate(() => {
      const c = document.getElementById('card');
      const r = c.getBoundingClientRect();
      const exp = document.getElementById('cardExpPane');
      const code = document.getElementById('cardExpCode');
      const main = document.getElementById('cardMain');
      const th = document.getElementById('cardThread');
      const sp = c.querySelector('.card-split');
      const rows = [...code.querySelectorAll('.cd-row')];
      const row0 = rows[0] || null;
      const n0 = row0 ? row0.querySelector('.cd-n') : null;
      const t0 = row0 ? row0.querySelector('.cd-t') : null;
      const csRow = row0 ? getComputedStyle(row0) : null;
      const csN = n0 ? getComputedStyle(n0) : null;
      const csT = t0 ? getComputedStyle(t0) : null;
      const rn = n0 ? n0.getBoundingClientRect() : null;
      const rt = t0 ? t0.getBoundingClientRect() : null;
      return {
        expanded: c.classList.contains('expanded'),
        rect: { l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
        iw: window.innerWidth, ih: window.innerHeight,
        expShown: getComputedStyle(exp).display !== 'none',
        splitDir: sp ? getComputedStyle(sp).flexDirection : '',
        codeRows: rows.length,
        codeNums: rows.slice(0, 3).map(x => Number((x.querySelector('.cd-n') || {}).textContent)),
        hitRows: code.querySelectorAll('.cd-row.cd-hit').length,
        hitLines: [...code.querySelectorAll('.cd-row.cd-hit .cd-n')].map(x => Number(x.textContent)),
        codeView: code.classList.contains('code-view'),
        codeRow: row0 ? {
          display: csRow.display, fontFamily: csRow.fontFamily, lineHeight: parseFloat(csRow.lineHeight) || 0,
          nW: rn ? Math.round(rn.width) : 0, nRight: rn ? Math.round(rn.right) : 0, tLeft: rt ? Math.round(rt.left) : 0,
          nText: n0 ? (n0.textContent || '').trim() : '', tText: t0 ? (t0.textContent || '') : '',
          nColor: csN ? csN.color : '', nUserSelect: csN ? csN.userSelect : '',
          tWhite: csT ? csT.whiteSpace : '', rowColor: csRow ? csRow.color : ''
        } : null,
        threadH: Math.round(th.getBoundingClientRect().height),
        // v2.28：追问区自己是否还带滚动（应交给外层 .card-scroll）
        threadNoScroll: !th || !/auto|scroll/.test(getComputedStyle(th).overflowY),
        title: (document.getElementById('cardExpTitle') || {}).textContent || '',
        meta: (code.querySelector('.card-exp-meta') || {}).textContent || '',
        mainRightOfExp: !!(main && exp) ? main.getBoundingClientRect().left >= exp.getBoundingClientRect().right - 2 : false,
        mainBelowExp: !!(main && exp) ? main.getBoundingClientRect().top >= exp.getBoundingClientRect().bottom - 2 : false,
        inlineLeft: c.style.left, inlineTop: c.style.top
      };
    });

    // ---------- 1. 常态 ----------
    const normal = await geo();
    await R.checkAsync('EXP-02 常态是 420px 单列浮层（左栏不显示、无 expanded 类）',
      !normal.expanded && normal.rect.w === 420 && !normal.expShown, JSON.stringify(normal));

    // ---------- 2. 放大 ----------
    await page.click('#cardExpand');
    await page.waitForTimeout(900);
    const big = await geo();
    await R.checkAsync('EXP-03 点 ⤢ 进入放大态（有 expanded 类）', big.expanded, JSON.stringify(big));
    await R.checkAsync('EXP-04 放大后尺寸在视口 94% / 92% 以内且明显变大（' + big.rect.w + '×' + big.rect.h +
      ' vs 视口 ' + big.iw + '×' + big.ih + '）',
      big.rect.w >= 900 && big.rect.w <= Math.round(big.iw * 0.94) + 2 &&
      big.rect.h >= 500 && big.rect.h <= Math.round(big.ih * 0.92) + 2, JSON.stringify(big.rect));
    await R.checkAsync('EXP-05 放大后居中（左右边距差 ≤ 4px，上下边距差 ≤ 4px）',
      Math.abs(big.rect.l - (big.iw - big.rect.w - big.rect.l)) <= 4 &&
      Math.abs(big.rect.t - (big.ih - big.rect.h - big.rect.t)) <= 4, JSON.stringify({ rect: big.rect, iw: big.iw, ih: big.ih }));
    await R.checkAsync('EXP-06 放大后变双栏：左栏代码在左、右栏对话在右（' + big.splitDir + '，右栏在左栏右侧=' + big.mainRightOfExp + '）',
      big.expShown && big.splitDir === 'row' && big.mainRightOfExp, JSON.stringify(big));
    await R.checkAsync('EXP-07 左栏真的读到本处原文（' + big.codeRows + ' 行，前 3 行号 ' + JSON.stringify(big.codeNums) + '）',
      big.codeRows >= 20 && big.codeNums.every(n => Number.isFinite(n) && n > 0), JSON.stringify({ rows: big.codeRows, nums: big.codeNums }));
    await R.checkAsync('EXP-08 左栏全部 3 个改动行都高亮（不是只标 hunk 起始行；命中行 ' + JSON.stringify(big.hitLines) + '）',
      big.hitRows === 3 && JSON.stringify(big.hitLines) === JSON.stringify([21, 22, 23]),
      JSON.stringify({ hitRows: big.hitRows, hitLines: big.hitLines }));
    await R.checkAsync('EXP-09 左栏标题写明「看的是哪一段」，元信息行写明文件与行段（' + big.title + ' / ' + big.meta + '）',
      /本处改动（第 21–23 行）/.test(big.title) && /lib\/x\.js/.test(big.meta) &&
      /第 \d+[–-]\d+ 行 \/ 共 80 行/.test(big.meta), JSON.stringify({ title: big.title, meta: big.meta }));
    const crow = big.codeRow || {};
    await R.checkAsync('EXP-50 放大态源码恢复代码格式：行号独立列 + 等宽字体 + 保留缩进空白（行号 ' +
      crow.nW + 'px，行号右边 ' + crow.nRight + ' ≤ 代码左边 ' + crow.tLeft + '）',
      !!big.codeView && crow.display === 'flex' &&
      /mono|Menlo|Consolas|SFMono/i.test(crow.fontFamily || '') &&
      crow.tWhite === 'pre' && crow.lineHeight >= 18 &&
      crow.nW >= 50 && crow.nW <= 70 && crow.nRight <= crow.tLeft + 1 &&
      crow.nUserSelect === 'none' && crow.nText === '1' && /^const v0 = 0;/.test(crow.tText),
      JSON.stringify(crow));

    // ---------- 3. 追问区不再被 200px 截断 ----------
    // v2.28：常态的 200px 上限已经取消（说明与追问合并成一个滚动区，见 card_scroll_test）。
    // 这条原来靠「放大后 > 常态上限 200」来证明不被截断；前提消失后改成更直接的判据：
    // **追问区不再自带滚动**（它的滚动交给外层 .card-scroll），高度由内容决定。
    await R.checkAsync('EXP-10 追问区不再被 200px 限高（高度 ' + big.threadH + 'px，且不自带滚动）',
      big.threadH > 0 && big.threadNoScroll !== false, JSON.stringify({ h: big.threadH, noScroll: big.threadNoScroll }));
    await page.evaluate(() => {
      const t = document.getElementById('cardThread');
      t.innerHTML = Array.from({ length: 6 }, (_, i) =>
        '<div class="m"><div class="q">第 ' + i + ' 问</div><div class="a">第 ' + i +
        ' 答：这段回答故意写长一些，用来确认放大态的追问区会随内容长高，而不是停在 200px 里滚。</div></div>').join('');
    });
    await page.waitForTimeout(250);
    const filled = await page.evaluate(() => {
      const t = document.getElementById('cardThread');
      return { h: Math.round(t.getBoundingClientRect().height), scrollH: t.scrollHeight, clientH: t.clientHeight };
    });
    // 判据说明：放大态追问区是「占满右栏剩余高度」，所以塞内容不会继续长高（内部滚动），
    // 真正要证明的是「上限不再是 200px」——容器 > 300px，且 6 轮问答的实际内容高 > 500px
    //（若是 200px 上限，这些内容必然被裁到 200 以内）。
    await R.checkAsync('EXP-11 追问区不再是 200px 上限（容器 ' + filled.h + 'px / 6 轮问答内容 ' + filled.scrollH +
      'px，可完整容纳或内部滚动）',
      filled.h > 300 && filled.scrollH > 500, JSON.stringify(filled));

    // ---------- 4. 放大态操作全在 ----------
    const btns = await page.evaluate(() => {
      const ids = ['btnExplain', 'btnCardComment', 'btnGenFile', 'askInput', 'btnAsk', 'cardClose', 'cardExpand'];
      const out = {};
      ids.forEach(id => {
        const el = document.getElementById(id);
        if (!el) { out[id] = null; return; }
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        const hit = document.elementFromPoint(Math.min(window.innerWidth - 1, r.left + r.width / 2), Math.min(window.innerHeight - 1, r.top + r.height / 2));
        out[id] = {
          vis: cs.display !== 'none' && r.width > 0 && r.height > 0,
          inView: r.left >= -1 && r.right <= window.innerWidth + 1 && r.top >= -1 && r.bottom <= window.innerHeight + 1,
          hit: !!(hit && (hit === el || el.contains(hit)))
        };
      });
      return out;
    });
    // btnExplain 只在「该处没有预生成说明」时出现；本用例注入了说明正文，所以它隐藏是**对的**，
    // 不能算缺失。其余按钮必须可见可点。
    const optional = ['btnExplain'];
    const missing = Object.keys(btns).filter(k => {
      if (!btns[k]) return !optional.includes(k);
      if (optional.includes(k) && !btns[k].vis) return false;
      return !btns[k].vis || !btns[k].inView || !btns[k].hit;
    });
    await R.checkAsync('EXP-12 放大态下操作按钮与提问框都在视口内且可点（缺：' + (missing.join(',') || '无') + '）',
      missing.length === 0, JSON.stringify(btns));

    // ---------- 5. 打开原文 ----------
    await page.click('#cardExpOpen');
    await page.waitForTimeout(900);
    const whole = await geo();
    await R.checkAsync('EXP-13 「打开原文」换成从第 1 行起的整文件（标题「' + whole.title + '」，前 3 行号 ' + JSON.stringify(whole.codeNums) + '）',
      /第 1 行起/.test(whole.title) && whole.codeNums[0] === 1 && whole.codeNums[1] === 2, JSON.stringify(whole));
    await R.checkAsync('EXP-14 整文件模式覆盖到文件末尾（行数 ' + whole.codeRows + ' ≥ 80）', whole.codeRows >= 80, String(whole.codeRows));

    // ---------- 6. 放大态不可拖 ----------
    const dragBefore = await geo();
    await page.mouse.move(dragBefore.rect.l + 120, dragBefore.rect.t + 18);
    await page.mouse.down();
    await page.mouse.move(dragBefore.rect.l + 320, dragBefore.rect.t + 160, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(250);
    const dragAfter = await geo();
    await R.checkAsync('EXP-15 放大态拖动无效（居中布局不被破坏：位置 ' + JSON.stringify(dragBefore.rect) + ' → ' + JSON.stringify(dragAfter.rect) + '）',
      dragBefore.rect.l === dragAfter.rect.l && dragBefore.rect.t === dragAfter.rect.t, JSON.stringify({ dragBefore: dragBefore.rect, dragAfter: dragAfter.rect }));

    // ---------- 7. Esc 先收回、再关闭 ----------
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);
    const back = await geo();
    await R.checkAsync('EXP-16 Esc 第一次只收回放大（不再 expanded、卡片仍可见）',
      !back.expanded && back.expShown === false, JSON.stringify(back));
    await R.checkAsync('EXP-17 收回后回到放大前的位置（' + JSON.stringify(normal.rect) + ' → ' + JSON.stringify(back.rect) + '）',
      Math.abs(back.rect.l - normal.rect.l) <= 2 && Math.abs(back.rect.t - normal.rect.t) <= 2,
      JSON.stringify({ before: normal.rect, after: back.rect }));
    const stillOpen = await page.evaluate(() => !document.getElementById('card').classList.contains('hidden'));
    await R.checkAsync('EXP-18 收回后卡片仍然打开（Esc 一次只退一层）', stillOpen);

    // ---------- 7b. 左栏材料 / 隐藏原文 / 字号 ----------
    await page.click('#cardExpand');
    await page.waitForTimeout(800);
    const mats = await page.evaluate(() => {
      const q = s => document.querySelector(s);
      const body = q('#cardBody');
      const inlineFinds = body ? body.querySelector('.card-findings') : null;
      return {
        codeRows: document.querySelectorAll('#cardExpCode .cd-row').length,
        bodyInLeft: !!(q('#cardExpBody') && q('#cardExpBody').contains(body)),
        findCount: document.querySelectorAll('#cardExpFind .exp-find').length,
        findChip: (q('#cardExpFindCount') || {}).textContent || '',
        rightHasBody: !!(q('#cardMain') && q('#cardMain').contains(body)),
        threadH: Math.round(q('#cardThread').getBoundingClientRect().height),
        inlineFindsHidden: inlineFinds ? getComputedStyle(inlineFinds).display === 'none' : true
      };
    });
    await R.checkAsync('EXP-30 左栏是材料区：代码 ' + mats.codeRows + ' 行 + AI 说明在左栏=' + mats.bodyInLeft +
      ' + 检查发现 ' + mats.findCount + ' 条（' + mats.findChip + '）',
      mats.codeRows > 0 && mats.bodyInLeft && mats.findCount >= 2, JSON.stringify(mats));
    await R.checkAsync('EXP-31 右栏只剩对话（说明不在右栏=' + (!mats.rightHasBody) + '，追问区高 ' + mats.threadH + 'px）',
      !mats.rightHasBody && mats.threadH > 200, JSON.stringify(mats));
    await R.checkAsync('EXP-32 说明里内嵌的紧凑发现列表在放大态隐藏（避免同一批问题出现两遍）', mats.inlineFindsHidden);

    // 隐藏原文 → 对话占满
    const beforeHide = await page.evaluate(() => ({
      main: Math.round(document.getElementById('cardMain').getBoundingClientRect().width),
      card: Math.round(document.getElementById('card').getBoundingClientRect().width),
      grip: getComputedStyle(document.getElementById('cardSplitGrip')).display !== 'none'
    }));
    await page.click('#cardHideCode');
    await page.waitForTimeout(450);
    const hiddenState = await page.evaluate(() => ({
      noCode: document.getElementById('card').classList.contains('no-code'),
      expShown: getComputedStyle(document.getElementById('cardExpPane')).display !== 'none',
      main: Math.round(document.getElementById('cardMain').getBoundingClientRect().width),
      card: Math.round(document.getElementById('card').getBoundingClientRect().width),
      grip: getComputedStyle(document.getElementById('cardSplitGrip')).display !== 'none',
      btn: (document.getElementById('cardHideCode') || {}).textContent.trim(),
      ls: localStorage.getItem('crv_card_code_hidden')
    }));
    await R.checkAsync('EXP-33 隐藏原文后对话区占满（右栏 ' + beforeHide.main + ' → ' + hiddenState.main +
      ' / 卡片内宽 ' + hiddenState.card + '，左栏 display=' + hiddenState.expShown + '）',
      hiddenState.noCode && !hiddenState.expShown && hiddenState.main >= hiddenState.card - 6, JSON.stringify(hiddenState));
    await R.checkAsync('EXP-34 隐藏原文时拖拽条自动消失（没有左右可分）+ 按钮变「显示原文」+ 偏好落 localStorage',
      !hiddenState.grip && /显示原文/.test(hiddenState.btn) && hiddenState.ls === '1', JSON.stringify(hiddenState));
    await page.click('#cardHideCode');
    await page.waitForTimeout(450);
    const restored = await page.evaluate(() => ({
      main: Math.round(document.getElementById('cardMain').getBoundingClientRect().width),
      grip: getComputedStyle(document.getElementById('cardSplitGrip')).display !== 'none',
      btn: (document.getElementById('cardHideCode') || {}).textContent.trim()
    }));
    await R.checkAsync('EXP-35 再点恢复原文（右栏回到 ' + restored.main + '，拖拽条回来=' + restored.grip + '）',
      Math.abs(restored.main - beforeHide.main) <= 40 && restored.grip && /隐藏原文/.test(restored.btn), JSON.stringify(restored));

    // 字号：12/14/16/18 循环，只影响阅读面
    const fsSteps = [];
    for (let i = 0; i < 4; i++) {
      await page.click('#cardFont');
      await page.waitForTimeout(150);
      fsSteps.push(await page.evaluate(() => ({
        body: getComputedStyle(document.getElementById('cardBody')).fontSize,
        thread: getComputedStyle(document.querySelector('#cardThread .a') || document.getElementById('cardThread')).fontSize,
        btn: (document.getElementById('cardFont') || {}).textContent.trim(),
        ls: localStorage.getItem('crv_card_fs')
      })));
    }
    const validFs = fsSteps.filter(x => /^1[2468]px$/.test(x.body)).length;
    await R.checkAsync('EXP-36 字号可在 12/14/16/18 之间循环（实测 ' + fsSteps.map(x => x.body).join(' → ') + '）', validFs === 4,
      JSON.stringify(fsSteps));
    await R.checkAsync('EXP-37 字号同时作用于追问正文且写入偏好（按钮 ' + fsSteps[3].btn + ' / localStorage ' + fsSteps[3].ls + '）',
      fsSteps[3].ls === String(parseInt(fsSteps[3].body, 10)) && /Aa \d+/.test(fsSteps[3].btn), JSON.stringify(fsSteps[3]));

    // ---------- 7c. 选中即引用（代码 / AI 说明 / 检查发现） ----------
    const pickAndRef = async (selExpr) => {
      const txt = await page.evaluate((expr) => {
        const el = eval(expr);
        if (!el) return null;
        const r = document.createRange();
        r.selectNodeContents(el);
        const s = window.getSelection();
        s.removeAllRanges();
        s.addRange(r);
        document.getElementById('cardExpPane').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        return String(s).slice(0, 40);
      }, selExpr);
      await page.waitForTimeout(300);
      const bar = await page.evaluate(() => ({
        shown: !document.getElementById('cardRefBar').classList.contains('hidden'),
        text: document.getElementById('cardRefText').textContent
      }));
      return { txt, bar };
    };
    const refCode = await pickAndRef("document.querySelector('#cardExpCode .cd-row')");
    await R.checkAsync('EXP-38 选中代码 → 引用条标明「第 N 行」（' + JSON.stringify(refCode.bar.text).slice(0, 60) + '）',
      refCode.bar.shown && /^第 \d+/.test(refCode.bar.text), JSON.stringify(refCode.bar));
    const refNote = await pickAndRef("document.querySelector('#cardBody .card-sec') || document.querySelector('#cardBody')");
    await R.checkAsync('EXP-39 选中 AI 说明 → 引用条标明来源「AI 说明」', /^AI 说明/.test(refNote.bar.text), JSON.stringify(refNote.bar));
    const refFind = await pickAndRef("document.querySelector('#cardExpFind .exp-find')");
    await R.checkAsync('EXP-40 选中检查发现 → 引用条标明来源「检查发现」', /^检查发现/.test(refFind.bar.text), JSON.stringify(refFind.bar));

    // 发出去的问题里必须带上这段材料（只能从请求体验证）
    await page.fill('#askInput', '这条发现会不会导致线上超时？');
    await page.click('#btnAsk');
    await page.waitForTimeout(1200);
    const qBody = String((asked[asked.length - 1] || {}).question || '');
    await R.checkAsync('EXP-41 提问时把「引用检查发现」拼进发给模型的问题（' + qBody.slice(0, 50).replace(/\n/g, ' ') + '…）',
      /【引用检查发现】/.test(qBody) && /这条发现会不会导致线上超时/.test(qBody), qBody.slice(0, 200));
    const afterAsk = await page.evaluate(() => ({
      barGone: document.getElementById('cardRefBar').classList.contains('hidden'),
      tag: (document.querySelector('#cardThread .q-ref') || {}).textContent || '',
      // 取最后一条：第一条是注入的历史问答，新提问追加在末尾
      q: (() => { const all = document.querySelectorAll('#cardThread .q'); return all.length ? all[all.length - 1].textContent : ''; })()
    }));
    await R.checkAsync('EXP-42 发送后引用条清空、追问记录里只留一个小标记（' + afterAsk.tag + '）',
      afterAsk.barGone && /引用检查发现/.test(afterAsk.tag) && /这条发现/.test(afterAsk.q), JSON.stringify(afterAsk));

    // ---------- 7d. 左右分栏可拖 ----------
    await page.evaluate(() => localStorage.removeItem('crv_card_split'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(900);
    await page.evaluate(() => {
      const c = document.getElementById('cfgSection');
      if (c && c.classList.contains('folded')) document.getElementById('btnCfgFold').click();
    });
    await page.fill('#repoPath', repo.dir);
    await page.click('#btnLoadRepo');
    await page.waitForFunction(() => !document.getElementById('baseBranch').disabled, null, { timeout: 20000 });
    await page.waitForTimeout(300);
    await page.fill('#baseBranch', 'main');
    await page.fill('#targetBranch', 'feature');
    await page.click('#btnDiff');
    await page.waitForSelector('#diffView tr[data-hunk-id]', { timeout: 20000 });
    await page.waitForTimeout(600);
    const row2 = await page.$('#diffView tr[data-hunk-id]');
    const rb2 = await row2.boundingBox();
    await page.mouse.click(rb2.x + 60, rb2.y + rb2.height / 2);
    await page.waitForTimeout(600);
    await page.click('#cardExpand');
    await page.waitForTimeout(800);
    const split0 = await page.evaluate(() => {
      const g = document.getElementById('cardSplitGrip').getBoundingClientRect();
      return { main: Math.round(document.getElementById('cardMain').getBoundingClientRect().width),
        x: Math.round(g.left + g.width / 2), y: Math.round(g.top + g.height / 2),
        vis: getComputedStyle(document.getElementById('cardSplitGrip')).display !== 'none' };
    });
    await R.checkAsync('EXP-43 放大态有可拖的分割线（右栏起始 ' + split0.main + 'px）', split0.vis && split0.main > 300, JSON.stringify(split0));
    await page.mouse.move(split0.x, split0.y);
    await page.mouse.down();
    await page.mouse.move(split0.x - 140, split0.y, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(350);
    const split1 = await page.evaluate(() => ({
      main: Math.round(document.getElementById('cardMain').getBoundingClientRect().width),
      ls: localStorage.getItem('crv_card_split')
    }));
    await R.checkAsync('EXP-44 往左拖让对话变宽（' + split0.main + ' → ' + split1.main + 'px，且写入偏好 ' + split1.ls + '）',
      split1.main > split0.main + 80 && Number(split1.ls) === split1.main, JSON.stringify(split1));
    await page.mouse.dblclick(split1.ls ? (split0.x - 140) : split0.x, split0.y);
    await page.waitForTimeout(400);
    const split2 = await page.evaluate(() => ({
      main: Math.round(document.getElementById('cardMain').getBoundingClientRect().width),
      ls: localStorage.getItem('crv_card_split')
    }));
    await R.checkAsync('EXP-45 双击分割线复位到默认宽度（' + split1.main + ' → ' + split2.main + 'px，偏好清空=' + (split2.ls === '') + '）',
      Math.abs(split2.main - split0.main) <= 6 && split2.ls === '', JSON.stringify(split2));

    // ---------- 8. ≤900 上下堆叠 ----------
    // 7d 结束时卡片已经是放大态，这里只在「没展开」时才点（否则会把放大态收回去，后面全乱）
    if (!(await page.evaluate(() => document.getElementById('card').classList.contains('expanded')))) {
      await page.click('#cardExpand');
      await page.waitForTimeout(500);
    }
    await page.setViewportSize({ width: 768, height: 900 });
    await page.waitForTimeout(600);
    const stacked = await geo();
    await R.checkAsync('EXP-19 768 下放大态改为上下堆叠（' + stacked.splitDir + '，左栏底 ≤ 右栏顶=' + stacked.mainBelowExp + '）',
      stacked.splitDir === 'column' && stacked.mainBelowExp, JSON.stringify(stacked));
    await R.checkAsync('EXP-20 768 下放大态仍不越出视口（' + stacked.rect.w + '×' + stacked.rect.h + ' vs 视口 ' + stacked.iw + '×' + stacked.ih + '）',
      stacked.rect.l >= -1 && stacked.rect.w <= stacked.iw + 1 &&
      stacked.rect.t >= -1 && stacked.rect.h <= stacked.ih + 1, JSON.stringify({ rect: stacked.rect, iw: stacked.iw, ih: stacked.ih }));
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(400);
    await page.keyboard.press('Escape');   // 关掉说明卡
    await page.waitForTimeout(400);

    // ---------- 9. 划词卡 ----------
    await page.evaluate(() => {
      const td = document.querySelector('#diffView td.code');
      const range = document.createRange();
      range.selectNodeContents(td);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    await page.waitForTimeout(700);
    const hintOn = await page.evaluate(() => !document.getElementById('selHint').classList.contains('hidden'));
    await R.checkAsync('EXP-21 选中代码后出现「分析选中代码」入口', hintOn);
    if (hintOn) {
      await page.evaluate(() => document.getElementById('selHint').click());
      await page.waitForTimeout(800);
      const selOpen = await page.evaluate(() => !document.getElementById('selCard').classList.contains('hidden'));
      await R.checkAsync('EXP-22 划词卡打开', selOpen);
      if (selOpen) {
        await page.click('#selExpand');
        await page.waitForTimeout(600);
        const selGeo = await page.evaluate(() => {
          const c = document.getElementById('selCard');
          const r = c.getBoundingClientRect();
          const exp = document.getElementById('selExpPane');
          const main = document.getElementById('selMain');
          return {
            expanded: c.classList.contains('expanded'),
            w: Math.round(r.width), h: Math.round(r.height),
            expShown: getComputedStyle(exp).display !== 'none',
            chars: (document.getElementById('selExpCode').textContent || '').length,
            rightLayout: main.getBoundingClientRect().left >= exp.getBoundingClientRect().right - 2,
            threadH: Math.round(document.getElementById('selThread').getBoundingClientRect().height)
          };
        });
        await R.checkAsync('EXP-23 划词卡放大：双栏 + 左栏是选中代码（' + selGeo.w + '×' + selGeo.h + '，代码 ' + selGeo.chars + ' 字符）',
          selGeo.expanded && selGeo.expShown && selGeo.rightLayout && selGeo.chars > 0, JSON.stringify(selGeo));
        await page.keyboard.press('Escape');
        await page.waitForTimeout(400);
        const selAfter = await page.evaluate(() => ({
          expanded: document.getElementById('selCard').classList.contains('expanded'),
          visible: !document.getElementById('selCard').classList.contains('hidden')
        }));
        await R.checkAsync('EXP-24 划词卡 Esc 只收回放大、不关闭卡片（' +
          JSON.stringify(selAfter) + '）', !selAfter.expanded && selAfter.visible);
      }
    }

    // ---------- v2.15.25：放大态位置锁（线上事故回归） ----------
    // 事故现场：切了个界面后说明卡整个跑到视口左上角外，标题栏（含 ✕ / 收回）看不见，
    // 而放大态按设计禁止拖动 → 用户既拖不回来也关不掉，只能 Esc。
    // 根因：放大态曾用 left:50% + translate(-50%,-50%) 居中，只要有任何一条路径给它写了
    // 内联 left/top（隐藏后 pinned 被清 → showCard 按锚点行写位置），内联压过 CSS，
    // 卡片先被挪到锚点坐标、再被 translate 拉走半个身位，直接出屏。
    // 修法：① CSS 用 inset:0 + margin:auto 居中并 !important 锁死位置；② 隐藏统一走 hideCard()，
    // 隐藏前先收回放大态；③ showCard / reanchorCard 在放大态下绝不写内联位置。
    // 这里从「结果」验：无论怎么把内联位置写脏，卡片都必须在视口内、居中、标题栏可见。
    await page.evaluate(() => {
      const sc = document.getElementById('selCard');
      if (!sc.classList.contains('hidden')) document.getElementById('selClose').click();
    });
    await page.waitForTimeout(300);
    // 用真实鼠标点改动行把说明卡叫回来（和应用内打开路径一致；programmatic .click() 不会触发锚点逻辑）
    let rowNow = await page.$('#diffView tr[data-hunk-id]');
    let rbNow = await rowNow.boundingBox();
    await page.mouse.click(rbNow.x + 60, rbNow.y + rbNow.height / 2);
    await page.waitForTimeout(700);
    const reopened = await page.evaluate(() => !document.getElementById('card').classList.contains('hidden'));
    if (!reopened) {
      rowNow = await page.$('#diffView tr[data-hunk-id]');
      rbNow = await rowNow.boundingBox();
      await page.mouse.click(rbNow.x + 60, rbNow.y + rbNow.height / 2);
      await page.waitForTimeout(700);
    }
    await page.evaluate(() => {
      const c = document.getElementById('card');
      if (!c.classList.contains('expanded')) document.getElementById('cardExpand').click();
    });
    await page.waitForTimeout(700);

    const inViewport = () => page.evaluate(() => {
      const c = document.getElementById('card');
      const r = c.getBoundingClientRect();
      const head = c.querySelector('.card-head').getBoundingClientRect();
      return {
        expanded: c.classList.contains('expanded'),
        l: Math.round(r.left), t: Math.round(r.top), rr: Math.round(r.right), b: Math.round(r.bottom),
        w: Math.round(r.width), h: Math.round(r.height), iw: window.innerWidth, ih: window.innerHeight,
        headVisible: head.top >= 0 && head.bottom <= window.innerHeight && head.left >= 0 && head.right <= window.innerWidth,
        inline: (c.style.left || '') + '|' + (c.style.top || '')
      };
    });
    const fits = (g) => g.l >= -1 && g.t >= -1 && g.rr <= g.iw + 1 && g.b <= g.ih + 1;
    const centered = (g) => Math.abs(g.l - (g.iw - g.w - g.l)) <= 4 && Math.abs(g.t - (g.ih - g.h - g.t)) <= 4;

    // EXP-46：强行把内联位置写成事故里的坐标，卡片必须仍居中、标题栏可见（CSS 位置锁）
    await page.evaluate(() => {
      const c = document.getElementById('card');
      c.style.left = '1012px'; c.style.top = '222px';
    });
    await page.waitForTimeout(250);
    const locked = await inViewport();
    await R.checkAsync('EXP-46 放大态被写入脏内联 left/top 后仍居中且在视口内（' +
      locked.l + ',' + locked.t + ' ' + locked.w + '×' + locked.h + ' 视口 ' + locked.iw + '×' + locked.ih +
      '；标题栏可见=' + locked.headVisible + '）',
      locked.expanded && fits(locked) && centered(locked) && locked.headVisible, JSON.stringify(locked));

    // EXP-47：放大态被外部隐藏（=划词小按钮压住卡片那条路径）后再叫回来，卡上不许留内联位置
    await page.evaluate(() => {
      const c = document.getElementById('card');
      c.style.left = ''; c.style.top = '';    // 清掉 EXP-46 故意写脏的内联，验证「叫回来之后仍然是干净的」
      c.classList.add('hidden');
    });
    await page.waitForTimeout(200);
    const another = await page.$$('#diffView tr[data-hunk-id]');
    if (another[1]) {
      const ab = await another[1].boundingBox();
      if (ab) await page.mouse.click(ab.x + 60, ab.y + ab.height / 2);
    }
    await page.waitForTimeout(700);
    const afterReshow = await inViewport();
    await R.checkAsync('EXP-47 放大态「被隐藏再叫回」后没有内联坐标、仍在视口内（inline=' +
      afterReshow.inline + '）',
      afterReshow.expanded && fits(afterReshow) && centered(afterReshow) && afterReshow.inline === '|',
      JSON.stringify(afterReshow));

    // EXP-48：放大态点 ✕ 关闭 → 不残留 expanded（下次打开就是常态浮层，不会带着放大态回来）
    await page.evaluate(() => { const c = document.getElementById('card'); if (!c.classList.contains('expanded')) document.getElementById('cardExpand').click(); });
    await page.waitForTimeout(500);
    // 鼠标先离开改动行：行上有 hover 打开逻辑，指针停在行上时点 ✕ 关掉会立刻被 hover 重新打开
    await page.mouse.move(6, 6);
    await page.waitForTimeout(200);
    await page.evaluate(() => document.getElementById('cardClose').click());
    await page.waitForTimeout(600);
    const closed = await page.evaluate(() => {
      const c = document.getElementById('card');
      return { hidden: c.classList.contains('hidden'), expanded: c.classList.contains('expanded'), inline: (c.style.left || '') + '|' + (c.style.top || '') };
    });
    const row3 = await page.$$('#diffView tr[data-hunk-id]');
    if (row3[0]) {
      const b3 = await row3[0].boundingBox();
      if (b3) await page.mouse.click(b3.x + 60, b3.y + b3.height / 2);
    }
    await page.waitForTimeout(700);
    const normalAgain = await inViewport();
    await R.checkAsync('EXP-48 放大态点 ✕ 关闭后不残留 expanded，再打开是常态 420px 浮层（' +
      JSON.stringify(closed) + ' → ' + normalAgain.w + 'px）',
      closed.hidden && !closed.expanded && !normalAgain.expanded && normalAgain.w === 420 && fits(normalAgain),
      JSON.stringify({ closed, normalAgain }));

    // EXP-49：常态 420px 浮层里，长说明必须能滚（v2.15.26 修正）
    // 事故：.card-split 一度写成 display:block，height 链断掉 —— .card-main 高度变成「内容高度」，
    // .card-body 的 flex:1 1 auto + overflow:auto 全部失效，既没有滚动条，又被 #card 的
    // overflow:hidden 一裁到底：用户看到「无法滚动」，正文停在半截。
    await page.mouse.move(6, 6);
    await page.waitForTimeout(150);
    const longBody = await page.evaluate(() => {
      const c = document.getElementById('card');
      if (c.classList.contains('hidden')) return { skip: true };
      if (c.classList.contains('expanded')) document.getElementById('cardExpand').click();
      const b = document.getElementById('cardBody');
      b.innerHTML = Array.from({ length: 30 }, (_, i) =>
        '<div class="card-sec">第 ' + (i + 1) + ' 段：一段足够长、会把正文撑出可视高度的说明文字，用来验证常态浮层能不能滚动。</div>').join('');
      return { skip: false };
    });
    await page.waitForTimeout(400);
    if (!longBody.skip) {
      // v2.28：说明与追问已合并进 .card-scroll（唯一滚动区），
      // 所以「能不能滚」要看 .card-scroll，而不是 cardBody 自己
      // （cardBody 现在 overflow:visible，它的 scrollHeight 恒等于 clientHeight）。
      const before = await page.evaluate(() => {
        const c = document.getElementById('card');
        const sc = c.querySelector('.card-scroll') || c;
        const rb = sc.getBoundingClientRect();
        return {
          scrollH: sc.scrollHeight, clientH: sc.clientHeight, scrollTop: sc.scrollTop,
          cardOverflow: c.scrollHeight - c.clientHeight,
          x: Math.round(rb.left + rb.width / 2), y: Math.round(rb.top + Math.min(60, rb.height / 2))
        };
      });
      await page.mouse.move(before.x, before.y);
      await page.mouse.wheel(0, 500);
      await page.waitForTimeout(400);
      const scrolled = await page.evaluate(() => {
        const c = document.getElementById('card');
        const sc = c.querySelector('.card-scroll') || c;
        return sc.scrollTop;
      });
      await R.checkAsync('EXP-49 常态浮层里长说明可滚（正文 ' + before.scrollH + 'px / 可视 ' + before.clientH +
        'px，滚轮后 scrollTop=' + scrolled + '，卡片自身溢出 ' + before.cardOverflow + 'px）',
        before.scrollH > before.clientH + 20 && scrolled > 50 && before.cardOverflow <= 1,
        JSON.stringify(Object.assign({}, before, { scrolled })));
    }

    await R.checkAsync('EXP-25 全程无未捕获前端异常（' + errs.length + ' 条）', errs.length === 0, errs.slice(0, 3).join(' | '));
  } catch (e) {
    const where = String((e && e.stack) || '').split('\n').slice(0, 3).join(' ⏎ ');
    await R.checkAsync('用例未抛异常', false, ((e && e.message) || String(e)).split('\n')[0] + ' @ ' + where);
  } finally {
    try { if (browser) await browser.close(); } catch (e) { /* 忽略 */ }
    try { if (inst) inst.stop(); } catch (e) { /* 忽略 */ }
    try { if (repo) repo.rm(); } catch (e) { /* 忽略 */ }
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
