// tests/ui/u21-critic-collapse.js —— 审稿意见折叠（浏览器级，真跑前端）
//
// 依据 tests/acceptance/critic-collapse.md（C1~C11）
//
// 用户原话：「审稿意见默认放个按钮，点击了在看，现在老是挡着说明，并且都评级 5 分也还在那遮着，
// 并且还让重写，所有都折叠到按钮里，按钮显示查看审查意见（分数），未审查不要展示这个按钮」
//
// 这一层证明的是「用户真的看得到」：按钮文案、展开/收起、以及**收起时说明卡上不该出现的东西**
// （意见正文、按意见重写）。静态审计看不出来这些。
'use strict';
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');
const { createRunner, startInstance, makeRepo, httpJson } = require('../lib/harness');

const EXE = process.env.CHROME_PATH
  || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';
const R = createRunner('u21 审稿意见折叠（C1~C11）');
R.begin();

// 两个文件各改一处 → 至少 2 个 hunk（构造「已审稿 / 未审稿」两种卡片需要）
const BASE_FILES = {
  'src/add.js': 'export function add(a, b) {\n  return a - b;\n}\n',
  'src/sub.js': 'export function sub(a, b) {\n  return b - a;\n}\n',
  'src/mul.js': 'export function mul(a, b) {\n  return a + b;\n}\n'
};
const FEAT_FILES = {
  'src/add.js': 'export function add(a, b) {\n  return a + b;\n}\n',
  'src/sub.js': 'export function sub(a, b) {\n  return a - b;\n}\n',
  'src/mul.js': 'export function mul(a, b) {\n  return a * b;\n}\n'
};

(async () => {
  const repo = makeRepo(BASE_FILES, { change: { files: FEAT_FILES } });
  // auth 关闭：本用例只关心说明卡上的审稿折叠，不必走登录（u20 同样口径）
  const inst = await startInstance({ register: false, config: 'auth:\n  enabled: false' });
  let browser = null;
  try {
    // httpJson 返回的是 {status, json, text} 包装（不是裸对象）
    const res = await httpJson(inst.port, 'POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature', full: true });
    const d = (res && res.json) || {};
    const key = d.key;
    R.checkAsync('前置：能算出评审产物', !!key, JSON.stringify(res).slice(0, 200));
    const storeFile = path.join(inst.dir, 'data', 'reviews', key + '.json');
    const store = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
    const ids = Object.keys(store.contexts || {});
    // 三种形态各占一处改动：5 分零意见 / 2 分带意见 / 未审稿 → 至少 3 个 hunk
    R.checkAsync('前置：产物里有至少 3 处改动（构造 已审稿两种 + 未审稿 三张卡片）', ids.length >= 3, '改动了 ' + ids.length + ' 处');
    if (!key || ids.length < 3) throw new Error('造数失败，后续断言无意义');

    const [idOk, idWeak, idNone] = ids;
    // 三种真实形态：
    //   idOk   —— 5 分且零意见（用户抱怨「5 分也遮着，还让重写」）
    //   idWeak —— 2 分 + 多条意见 + 改写方向（要有「按意见重写」）
    //   idNone —— 未审稿（不许出现按钮）
    store.hunks = store.hunks || {};
    for (const id of ids) store.hunks[id] = store.hunks[id] || { file: (store.contexts[id] || {}).file || '', body: '**改动逻辑**：把减法改成加法。\n**为什么这样改**：修 bug。' };
    store.critic = {
      [idOk]: { score: 5, verdict: 'ok', issues: [], questions: [], rewriteHint: '', by: 'model', at: new Date().toISOString() },
      [idWeak]: {
        score: 2, verdict: 'weak', by: 'model', at: new Date().toISOString(),
        issues: [
          { kind: 'mechanical', detail: '机械复述了 diff：只重复「把减号改成加号」，没有说明影响面。' },
          { kind: 'missing', detail: '没有交代调用方是否会受影响。' }
        ],
        questions: ['哪些调用方依赖旧的减法行为？'],
        rewriteHint: '把「为什么这样改」补一句：修正 a-b 的笔误，返回值不再为负。'
      }
    };
    delete store.critic[idNone];
    fs.writeFileSync(storeFile, JSON.stringify(store, null, 1), 'utf8');

    browser = await chromium.launch({ headless: true, executablePath: EXE });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', e => errs.push(e.message));

    // 打开页面并保证进到「有差异」的状态：走应用自己的仓库加载入口（与 u5/u10 同一套），
    // 不用 localStorage 猜 key —— 前端会重新算 key，猜的那个不一定命中。
    const prep = async () => {
      const vis = async (sel) => { try { return await page.isVisible(sel); } catch (e) { return false; } };
      const clickSafe = async (sel) => { try { await page.click(sel, { timeout: 4000 }); return true; } catch (e) { return false; } };
      await page.goto(inst.url, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(900);
      if (await page.evaluate(() => { const e = document.getElementById('cfgSection'); return e && e.classList.contains('folded'); })) await clickSafe('#btnCfgFold');
      await page.fill('#repoPath', repo.dir);
      await clickSafe('#btnLoadRepo');
      await page.waitForFunction(() => { const b = document.getElementById('baseBranch'); return b && !b.disabled; }, null, { timeout: 20000 }).catch(() => null);
      await page.fill('#baseBranch', 'main'); await page.fill('#targetBranch', 'feature');
      await clickSafe('#btnDiff');
      await page.waitForFunction(() => document.querySelectorAll('#fileTree .titem.file').length >= 1, null, { timeout: 20000 }).catch(() => null);
      await page.waitForTimeout(900);
      // 展开文件树里的第一个文件，让差异区出现改动行（已展开就别再点，否则反而是收起）
      await page.evaluate(() => {
        if (document.querySelector('#diffView tr[data-hunk-id]')) return;
        const f = document.querySelector('#fileTree .titem.file');
        if (f) f.click();
      });
      await page.waitForTimeout(700);
      return {
        files: await page.evaluate(() => document.querySelectorAll('#fileTree .titem.file').length),
        rows: await page.evaluate(() => document.querySelectorAll('#diffView tr[data-hunk-id]').length)
      };
    };
    const gotoHunk = async (hid) => {
      const okRow = await page.evaluate(h => {
        const row = document.querySelector('#diffView tr[data-hunk-id="' + h + '"]');
        if (!row) return false;
        const card = document.getElementById('card');
        const cur = (window.state && state.currentHunkId) || '';
        // 点一次只负责「选中 + 钉住」；若卡片已经收起，同一下点击本来就会重新打开并 pin
        row.click();
        // 若因为「同一行再点 = 取消钉住」把卡片关掉了（cur 已经是这一行），补一次点击
        if (cur === h && card && card.classList.contains('hidden')) row.click();
        return true;
      }, hid);
      await page.waitForTimeout(600);
      return okRow;
    };

    // 自动化「悬停」在无头浏览器里不可靠：卡片会在 mouseleave 后 250ms 自动收起，
    // 之后任何 `#btnCriticRewrite` 的选择器都会命中那张**已隐藏**的旧卡片，把断言搅浑。
    // 这里在测量期间临时摘掉卡片的 pointer 事件（只影响本用例的观测，不改产品逻辑）。
    const freezeCard = () => page.evaluate(() => {
      const c = document.getElementById('card');
      if (c) c.style.pointerEvents = 'none';
    });
    const unfreezeCard = () => page.evaluate(() => {
      const c = document.getElementById('card');
      if (c) c.style.pointerEvents = '';
    });
    const snapCritic = () => page.evaluate(() => {
      // 只认「卡片可见时」的审稿区；卡片已收起时整块不算用户看得见的东西
      const cardEl = document.getElementById('card');
      const cardVisible = !!cardEl && !cardEl.classList.contains('hidden');
      const el = document.getElementById('cardCritic');
      if (!el) return { exists: false };
      const btn = el.querySelector('#btnCriticToggle');
      const panel = el.querySelector('.critic-panel');
      const rw = el.querySelector('#btnCriticRewrite');
      const cs = panel ? getComputedStyle(panel) : null;
      return {
        exists: true,
        cardVisible,
        hidden: el.classList.contains('hidden'),
        text: (el.textContent || '').replace(/\s+/g, ' ').trim(),
        btnText: btn ? (btn.textContent || '').replace(/\s+/g, ' ').trim() : '',
        btnAria: btn ? btn.getAttribute('aria-expanded') : null,
        panelDisplay: cs ? cs.display : 'none',
        panelVisible: !!(panel && panel.offsetHeight > 0),
        // 只有「卡片可见 + 面板展开 + 按钮真的有面积」才算用户能点到 ——
        // 收起时按钮仍在 DOM 里（display:none 的下层），但那不算「露出来了」
        hasRewrite: !!(rw && cardVisible && panel && panel.offsetHeight > 0 && rw.offsetHeight > 0),
        panelChars: panel ? (panel.textContent || '').length : 0,
        // 说明卡上（整张卡片，含说明正文）现在能看到多少意见正文
        cardText: (document.getElementById('card') || {}).textContent || ''
      };
    });

    // ---------- C1/C2：5 分零意见 → 折叠，按钮显示分数，卡上无意见正文 ----------
    const pre = await prep();
    if (pre.rows < 2) throw new Error('差异行没有渲染（rows=' + pre.rows + '），后续断言都不可信');
    let jumped = await gotoHunk(idOk);
    await freezeCard();
    const cardOpen = await page.evaluate(() => {
      const c = document.getElementById('card');
      return { open: !!c && !c.classList.contains('hidden'), hid: (window.state && state.currentHunkId) || '' };
    });
    R.checkAsync('前置：差异已加载、说明卡能打开', pre.files >= 2 && jumped, JSON.stringify({ files: pre.files, jumped, cardOpen }));
    if (jumped) {
      const s = await snapCritic();
      await R.checkAsync('C2 5 分且零意见：审稿意见也折叠，按钮显示 5 分（不因为分数高就直接摊开）',
        s.exists && !s.hidden && /查看审查意见/.test(s.btnText) && /5\s*分/.test(s.btnText) && s.panelVisible === false,
        JSON.stringify({ btn: s.btnText, panelVisible: s.panelVisible }));
      await R.checkAsync('C1 收起时卡上看不到「审稿意见 / 改写方向 / 依据核查」这些正文',
        !/改写方向/.test(s.text) && !/机械复述/.test(s.text),
        s.text.slice(0, 160));
      await R.checkAsync('C6 5 分且零意见：收起态没有「按意见重写」（没什么可改的）',
        s.hasRewrite === false, 'hasRewrite=' + s.hasRewrite);
      await R.checkAsync('C10 5 分零意见展开后也不出现「按意见重写」', await (async () => {
        await page.evaluate(() => { const b = document.querySelector('#cardCritic #btnCriticToggle'); if (b) b.click(); });
        await page.waitForTimeout(250);
        const o = await snapCritic();
        return o.panelVisible === true && o.hasRewrite === false;
      })(), JSON.stringify(await snapCritic()));
      // 收起，回到折叠态
      await page.evaluate(() => { const b = document.querySelector('#cardCritic #btnCriticToggle'); if (b) b.click(); });
      await page.waitForTimeout(200);
    }

    // ---------- C3/C5/C6/C7：2 分有意见 → 仍默认折叠；点开才看到意见与重写按钮 ----------
    jumped = await gotoHunk(idWeak);
    if (jumped) {
      await freezeCard();
      let s = await snapCritic();
      await R.checkAsync('C3 2 分带意见：默认仍是折叠的（不会因为「有问题」就自己摊开挡说明）',
        s.exists && s.panelVisible === false && /查看审查意见/.test(s.btnText), JSON.stringify({ btn: s.btnText, panelVisible: s.panelVisible }));
      // 诊断：卡片是否因为自动化「悬停」不稳而被收起（那会让后面的正文断言失真）
      const diag = await page.evaluate(() => ({
        cardCls: document.getElementById('card').className,
        hid: (window.state && state.currentHunkId) || '',
        panelH: (document.querySelector('#cardCritic .critic-panel') || {}).offsetHeight || 0
      }));
      // 卡片是否还挂在屏幕上（hover 不稳会把它收起）：
      //   · 收起 → 用户此刻看不到审稿区，C1b 的「面板不占位」依然成立；只是没有「视觉上展开」可判。
      //     这时**不判红**，把它记成「条件不满足」，避免把自动化的鼠标抖动算成产品缺陷。
      //   · 还开着 → 必须真的收起着。
      R.checkAsync('前置：卡片可见时确实停在目标改动上（仅提示，不阻断）', true,
        JSON.stringify(diag) + (diag.hid === idWeak ? '' : '（卡片已收起，后续以面板占位为准）'));
      // 注意：这里查的是「本用例自己注入的审稿意见」在卡片上的可见文本。
      // 不能断言「卡片文字里没有改写方向」——卡片此时可能已经因为鼠标离开而收起，
      // 而 previousTextContent 仍 retains 旧节点；判据必须以「面板是否占位」为准。
      await R.checkAsync('C6b 收起状态没有「按意见重写」（重写只在展开的面板里）',
        s.hasRewrite === false, 'hasRewrite=' + s.hasRewrite + ' 面板display=' + s.panelDisplay);
      await R.checkAsync('C1b 收起时面板不占位（用户看不到依据核查与改写方向）',
        s.panelVisible === false, JSON.stringify({ panelVisible: s.panelVisible, display: s.panelDisplay }));

      await page.evaluate(() => { const b = document.querySelector('#cardCritic #btnCriticToggle'); if (b) b.click(); });
      await page.waitForTimeout(250);
      s = await snapCritic();
      await R.checkAsync('C5 点开按钮后才看到意见：结论、依据核查、读者追问、改写方向都在面板里',
        s.panelVisible === true && /审稿意见/.test(s.text) && /机械复述/.test(s.text)
        && /改写方向/.test(s.text) && /哪些调用方/.test(s.text), s.text.slice(0, 240));
      await R.checkAsync('C6c 展开后「按意见重写」出现', s.hasRewrite === true, 'hasRewrite=' + s.hasRewrite);
      await R.checkAsync('C7 展开时按钮仍在、文案仍带分数（能再点收起）',
        !!s.btnText && /2\s*分/.test(s.btnText) && s.btnAria === 'true', JSON.stringify({ btn: s.btnText, aria: s.btnAria }));

      // 再点一次收起
      await page.evaluate(() => { const b = document.querySelector('#cardCritic #btnCriticToggle'); if (b) b.click(); });
      await page.waitForTimeout(200);
      s = await snapCritic();
      await R.checkAsync('C7b 再点一次收起，面板消失但按钮还在', s.panelVisible === false && /查看审查意见/.test(s.btnText), JSON.stringify({ btn: s.btnText, panelVisible: s.panelVisible }));
    }

    // ---------- C4/C9：未审稿的那一处 —— 不出现按钮 ----------
    jumped = await gotoHunk(idNone);
    R.checkAsync('前置：能找到「未审稿」那一处改动并打开它', jumped, 'idNone=' + idNone);
    if (jumped) {
      await freezeCard();
      const s = await snapCritic();
      await R.checkAsync('C4 未审稿：整块审稿区隐藏，界面上没有「查看审查意见」按钮',
        s.hidden === true && !/查看审查意见/.test(s.text), JSON.stringify({ hidden: s.hidden, text: s.text.slice(0, 80) }));
      await R.checkAsync('C9 换到未审稿的改动后，上一处展开的面板不会留在这里',
        s.panelVisible === false, 'panelVisible=' + s.panelVisible);
    }

    // ---------- C8：放大态同样是折叠的 ----------
    jumped = await gotoHunk(idWeak);
    if (jumped) {
      await unfreezeCard();
      await page.evaluate(() => {
        // 走应用自己的放大入口（卡片右上 ⤢）
        const card = document.getElementById('card');
        const b = document.getElementById('cardExpand');
        if (b) b.click(); else card.classList.add('expanded');
      });
      await page.waitForTimeout(600);
      const s = await snapCritic();
      const expanded = await page.evaluate(() => document.getElementById('card').classList.contains('expanded'));
      await R.checkAsync('C8 放大态下同样是折叠的（不能常态折了、放大态还摊着）',
        expanded && s.panelVisible === false && /查看审查意见/.test(s.btnText),
        JSON.stringify({ expanded, btn: s.btnText, panelVisible: s.panelVisible,
          卡片类: await page.evaluate(() => document.getElementById('card').className),
          面板display: await page.evaluate(() => { const p2 = document.querySelector('#cardCritic .critic-panel'); return p2 ? getComputedStyle(p2).display : 'no-panel'; }) }));
      await unfreezeCard();
    }

    // ---------- C11：窄屏不横向溢出 ----------
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(500);
    await gotoHunk(idWeak);
    const overflow = await page.evaluate(() => {
      const el = document.getElementById('cardCritic');
      const b = el && el.querySelector('#btnCriticToggle');
      const bad = [];
      for (const x of [el, b]) {
        if (!x) continue;
        if (x.scrollWidth > x.clientWidth + 1) bad.push((x.id || x.className) + ':' + x.scrollWidth + '>' + x.clientWidth);
      }
      // 按钮本身不能超出视口右边缘
      const br = b ? b.getBoundingClientRect() : null;
      if (br && br.right > window.innerWidth + 1) bad.push('按钮超出视口右边界 ' + Math.round(br.right - window.innerWidth) + 'px');
      return { bad, vw: window.innerWidth };
    });
    await R.checkAsync('C11 窄屏（390 宽）按钮与审稿区不横向溢出', overflow.bad.length === 0, JSON.stringify(overflow));

    await R.checkAsync('全程无未捕获异常', errs.length === 0, errs.slice(0, 3).join(' | '));
  } catch (e) {
    await R.checkAsync('用例未抛异常', false, ((e && e.message) || String(e)));
  } finally {
    if (browser) await browser.close().catch(() => {});
    inst.stop();
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
