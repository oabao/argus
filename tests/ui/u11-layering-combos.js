// tests/ui/u11-layering-combos.js —— 浮层层级（UI-05）+ UI 状态组合（PAIR-03）
//
// 补齐覆盖清单里两条「部分覆盖」：
//   UI-05 抽屉/弹窗层级：说明卡 #card、旅程抽屉 #jrDrawer、设置弹窗 #settingsMask
//         两两同时打开 + 三者同时打开。每个组合验四件事：
//           ① 交叠区中心 elementFromPoint().closest('.mask, #card, #jrDrawer') 必须是「预期在上层」的那个；
//           ② 上层可交互（点它自己的按钮有反应），下层不被误触（点下层位置不改变下层状态）；
//           ③ 层级正确时不许出现「两层都算可见、点哪儿都没反应」的死层（用捕获阶段 trace 证明点击真的落进上层）；
//           ④ 关闭顺序：先关上层，下层仍在且仍可交互（不能一关全没）。
//   PAIR-03 UI 状态组合：主题(浅/深) × 视口(1440×900 / 768×900) × 抽屉(收/展) × 说明卡(关/开) = 16 组，每组验：
//           ① 无横向溢出（documentElement.scrollWidth ≤ innerWidth + 1）；
//           ② 关键区块不重叠（文件树右缘 ≤ diff 左缘；reviewBar 不压 diff 首行）+ 页脚贴底（|bottom - innerHeight| ≤ 2）；
//           ③ 抽屉/说明卡展开时都不盖住文件树左侧 240px（并实测该 240px 仍可命中文件树）；
//           ④ 主题切换后文字与背景对比不塌（读 getComputedStyle 的 color / backgroundColor 算对比度）。
//
// ── 层级依据（先读实现，再按实现写断言，不凭想象）─────────────────────────────
//   app/public/styles.css:431   .card     { position: fixed;  z-index: 1000 }           → 说明卡
//   app/public/styles.css:517   .mask     { position: fixed;  inset: 0; z-index: 2000 }  → 所有弹窗遮罩
//   app/public/app.js:6138      openModal() 把后开的遮罩抬到 2000 + n*10（后开一定在上层）
//   app/public/styles.css:1224  .jr-rail  { position: sticky; z-index: auto }            → 抽屉（main 里的流内元素）
//   ⇒ 预期层级：模态遮罩(2000) > 说明卡(1000) > 抽屉(auto/0)。这正是需求里的顺序，
//     任何一条反过来即为层级回归（例如有人给 .jr-rail 加了 z-index:1500）。
//
// ── 两个实现事实（本用例的写法由它们决定）───────────────────────────────────
//   1. 说明卡与抽屉互斥：app/public/app.js:8019 jrOnCardShown() —— 抽屉开着时打开说明卡，
//      抽屉会主动收起（reason='card'）；app/public/app.js:8030 jrOnCardHidden() 在说明卡关掉后
//      把抽屉放回来（120ms 后）。所以「两层同时可见」只能按「先开卡、再开抽屉」的顺序达成；
//      两条路径都验收（同时可见 + 互斥回退），互斥本身也当一条断言钉住 —— 它正是防「死层」的手段。
//   2. 768 宽 + 抽屉展开会把 diff 区挤到 40px，抽屉右缘还越出视口 12px（文件树 300 + 抽屉 440 > 768）。
//      v2.15.23 起 D1/D2 两条产品缺陷已修（断点 720→900、说明卡绑 resize 重锚），对应断言已从 skipCase 改成真断言。
//
// 用法：
//   NODE_PATH=<node_modules 所在目录> node tests/ui/u11-layering-combos.js
'use strict';
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');
const { createRunner, startInstance, makeRepo } = require('../lib/harness');

const EXE = process.env.CHROME_PATH
  || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';

const R = createRunner('u11 浮层层级（UI-05）+ UI 状态组合（PAIR-03）');
const TREE_SAFE = 240;          // 文件树左侧这段宽度任何浮层都不许盖
const THEMES = ['light', 'dark'];
const VIEWPORTS = [[1440, 900], [768, 900]];

// ================= 1. 夹具 =================
function fileBody(tag, n, changed) {
  const out = [];
  for (let i = 0; i < n; i++) out.push('const ' + tag + i + ' = ' + (changed.indexOf(i) >= 0 ? 900 + i : i) + '; // ' + tag + ' 第 ' + i + ' 行');
  return out.join('\n') + '\n';
}
// 3 个文件、5 处改动：够多点开两处不同的改动行（说明卡要能换锚点重新定位）
const BASE_FILES = {
  'src/a.js': fileBody('a', 14, []),
  'src/b.js': fileBody('b', 14, []),
  'src/c.js': fileBody('c', 14, [])
};
const CHANGE_FILES = {
  'src/a.js': fileBody('a', 14, [2, 8]),
  'src/b.js': fileBody('b', 14, [5]),
  'src/c.js': fileBody('c', 14, [10])
};

// ================= 2. 页面小工具 =================
const visOf = (page, id) => page.evaluate((x) => {
  const el = document.getElementById(x);
  if (!el) return false;
  const cs = getComputedStyle(el);
  const b = el.getBoundingClientRect();
  return cs.display !== 'none' && cs.visibility !== 'hidden' && b.width > 0 && b.height > 0;
}, id);

// 旅程抽屉 / 说明卡 / 遮罩的「可见 + 状态」快照，用来判「下层有没有被误触」
const uiState = (page) => page.evaluate(() => {
  const card = document.getElementById('card');
  const drawer = document.getElementById('jrDrawer');
  const on = document.querySelector('#jrFlow .jr-node.on');
  return {
    card: !card.classList.contains('hidden'),
    drawer: !drawer.classList.contains('hidden'),
    railOpen: document.getElementById('jrRail').classList.contains('open'),
    zoom: (document.getElementById('jrZoomLab') || {}).textContent || '',
    cur: on ? (on.dataset.jrId || '') : '',
    masks: [...document.querySelectorAll('.mask:not(.hidden)')].map(m => m.id)
  };
});

// 交叠点谁在上层：按需求口径 elementFromPoint().closest('.mask, #card, #jrDrawer')
const hitAt = (page, x, y) => page.evaluate((a) => {
  const el = document.elementFromPoint(a.x, a.y);
  if (!el) return { none: true, owner: '' };
  const o = el.closest('.mask, #card, #jrDrawer');
  const mask = el.closest('.mask');
  return {
    owner: o ? (o.id || o.className) : '',
    tag: el.tagName,
    cls: String(el.className || '').slice(0, 40),
    inCard: !!el.closest('#card'),
    inDrawer: !!el.closest('#jrDrawer'),
    maskId: mask ? mask.id : '',
    pe: getComputedStyle(o || el).pointerEvents
  };
}, { x, y });

// 真点击一次，并在捕获阶段记下事件到底落进了哪一层（证明不是「可见但点不动」的死层）
async function clickAndTrace(page, x, y) {
  await page.evaluate(() => {
    if (window.__u11H) document.removeEventListener('click', window.__u11H, true);
    window.__u11T = null;
    window.__u11H = (e) => {
      const t = e.target;
      const o = t && t.closest ? t.closest('.mask, #card, #jrDrawer') : null;
      const m = t && t.closest ? t.closest('.mask') : null;
      window.__u11T = {
        owner: o ? (o.id || String(o.className)) : '',
        tag: t ? t.tagName : '',
        inCard: !!(t && t.closest && t.closest('#card')),
        inDrawer: !!(t && t.closest && t.closest('#jrDrawer')),
        maskId: m ? m.id : ''
      };
    };
    document.addEventListener('click', window.__u11H, true);
  });
  await page.mouse.click(x, y);
  await page.waitForTimeout(260);
  return page.evaluate(() => window.__u11T);
}

// 点一个控件：可见且未被遮挡就用真鼠标点，否则退回派发（并在报告里注明 via）
async function clickEl(page, sel) {
  const g = await page.evaluate((s) => {
    const el = document.querySelector(s);
    if (!el) return null;
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    if (cs.display === 'none' || cs.visibility === 'hidden' || r.width <= 0 || r.height <= 0) return { vis: false, why: '不可见' };
    const x = Math.min(window.innerWidth - 2, Math.max(2, r.left + r.width / 2));
    const y = Math.min(window.innerHeight - 2, Math.max(2, r.top + r.height / 2));
    const hit = document.elementFromPoint(x, y);
    const ok = !!(hit && (hit === el || el.contains(hit) || (hit.closest && hit.closest(s))));
    return { vis: true, x, y, ok };
  }, sel);
  if (!g || !g.vis) {
    await page.evaluate((s) => { const el = document.querySelector(s); if (el) el.click(); }, sel);
    await page.waitForTimeout(320);
    return { via: 'js-hidden' };
  }
  if (!g.ok) {
    await page.evaluate((s) => { const el = document.querySelector(s); if (el) el.click(); }, sel);
    await page.waitForTimeout(320);
    return { via: 'js-covered', x: g.x, y: g.y };
  }
  await page.mouse.click(g.x, g.y);
  await page.waitForTimeout(320);
  return { via: 'mouse', x: g.x, y: g.y };
}

async function ensureTheme(page, want) {
  const cur = await page.evaluate(() => document.documentElement.dataset.theme || '');
  if (cur === want) return cur;
  await page.evaluate(() => document.getElementById('btnTheme').click());
  await page.waitForTimeout(260);
  return page.evaluate(() => document.documentElement.dataset.theme || '');
}

async function closeCard(page) {
  await page.evaluate(() => { const b = document.getElementById('cardClose'); if (b) b.click(); });
  await page.waitForTimeout(420);   // 互斥回退（抽屉自动放回）是 120ms 后触发的，等它落定
}

async function setDrawer(page, want) {
  const open = await page.evaluate(() => !document.getElementById('jrDrawer').classList.contains('hidden'));
  if (open === want) return true;
  await page.evaluate((w) => { const b = document.getElementById(w ? 'jrTab' : 'jrClose'); if (b) b.click(); }, want);
  await page.waitForTimeout(560);
  return (await page.evaluate(() => !document.getElementById('jrDrawer').classList.contains('hidden'))) === want;
}

// 打开说明卡：点一处改动行（真点击 → 卡片被「钉住」，否则 250ms 后自己收起）
async function openCard(page) {
  await closeCard(page);
  const pt = await page.evaluate(() => {
    const tr = document.querySelector('#diffView tr[data-hunk-id]');
    if (!tr) return null;
    tr.scrollIntoView({ block: 'center' });
    const b = tr.getBoundingClientRect();
    // 尽量靠左点：说明卡会贴着右缘落到 diff 上（768 下左缘约 342px），
    // 点太靠右会被「刚弹出来的卡片盖住那个点」，mousedown 落到卡片上就不算点了改动行。
    for (const dx of [8, 16, 26, 40, 64]) {
      const x = b.left + dx;
      const y = b.top + b.height / 2;
      const el = document.elementFromPoint(x, y);
      if (el && !el.closest('button,a,input,textarea') && el.closest('tr[data-hunk-id]')) return { x, y };
    }
    return null;
  });
  if (!pt) return { ok: false, via: 'no-point' };
  await page.mouse.click(pt.x, pt.y);
  await page.waitForTimeout(480);
  await page.mouse.move(1, 1);
  await page.waitForTimeout(420);          // 越过 250ms 自动收起窗口再判「真开着」
  let ok = await visOf(page, 'card');
  let via = 'mouse';
  if (!ok) {
    // 兜底：窄屏下真点击可能落在刚弹出的卡片上，退回对同一改动行派发 click（同一个处理器，同样会钉住）
    await page.evaluate(() => { const tr = document.querySelector('#diffView tr[data-hunk-id]'); if (tr) tr.click(); });
    await page.waitForTimeout(420);
    via = 'js';
    ok = await visOf(page, 'card');
  }
  return { ok, via };
}

async function openSettings(page) {
  await clickEl(page, '#btnSettings');
  for (let i = 0; i < 20; i++) {
    if (await visOf(page, 'settingsMask')) return true;
    await page.waitForTimeout(150);
  }
  return false;
}

async function sceneReset(page) {
  // 只做场景复位（不算断言）：关掉所有遮罩、说明卡，收起抽屉
  await page.evaluate(() => {
    document.querySelectorAll('.mask').forEach(m => m.classList.add('hidden'));
    const c = document.getElementById('card');
    if (c) c.classList.add('hidden');
  });
  await setDrawer(page, false);
  await page.waitForTimeout(220);
  await page.mouse.move(1, 1);
}

// ================= 3. 主流程 =================
(async () => {
  R.begin();
  let inst = null;
  let repo = null;
  let browser = null;
  try {
    inst = await startInstance({ config: 'auth:\n  enabled: false' });
    repo = makeRepo(BASE_FILES, { change: { files: CHANGE_FILES } });

    // 先经 API 拿 key（/api/diff 是唯一能给出 key 的入口），塞一份旅程产物：
    // 抽屉里要有节点，展开才有内容可量、也才有「可交互」的按钮可点。
    const d = await inst.api('POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature', full: true });
    const key = (d.json || {}).key || '';
    const files = (d.json || {}).files || [];
    const order = files.flatMap(f => (f.hunks || []).map(h => h.id));
    if (!key) throw new Error('/api/diff 没返回 key：' + JSON.stringify(d.json).slice(0, 200));
    const store = {
      repo: repo.dir, base: 'main', target: 'feature',
      hunks: {}, contexts: {}, threads: {}, md: '',
      meta: { model: 'u11-stub', generatedAt: new Date().toISOString(), intent: '' },
      journey: {
        v: 'stub', at: new Date().toISOString(), mode: 'model', model: 'u11-stub',
        order,
        nodes: order.reduce((o, id, i) => {
          o[id] = { t: '第 ' + (i + 1) + ' 处改动', why: '为什么现在读这里', m: '模块' + (i % 2 ? 'B' : 'A'), k: 'biz' };
          return o;
        }, {}),
        edges: {},
        modules: [{ n: '模块A', summary: '模块 A 简介' }, { n: '模块B', summary: '模块 B 简介' }],
        knowledge: [{ lv: '概念', t: '幂等键', short: '同一个键只处理一次', where: 'src/a.js', why: '本次改动涉及重试', full: [['定义', '同键重复请求只生效一次']] }],
        stats: { hunks: order.length, modules: 2, knowledge: 1, coversAll: true, patched: 0, degraded: null, note: '' }
      },
      journeyProgress: { visited: [], confirmed: [] }
    };
    fs.mkdirSync(path.join(inst.dir, 'data', 'reviews'), { recursive: true });
    fs.writeFileSync(path.join(inst.dir, 'data', 'reviews', key + '.json'), JSON.stringify(store, null, 2), 'utf8');

    browser = await chromium.launch({ headless: true, executablePath: EXE });
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
    const errs = [];
    page.on('pageerror', e => errs.push(String(e.message)));
    page.on('console', m => { if (m.type() === 'error' && !/status of (4\d\d|5\d\d)|Failed to load resource|net::ERR/i.test(m.text())) errs.push('console: ' + m.text().slice(0, 160)); });

    await page.goto(inst.url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(600);
    await page.evaluate(() => localStorage.clear());     // 折叠/位置/主题记忆会干扰几何与层级测量
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(600);
    if (await page.evaluate(() => document.getElementById('cfgSection').classList.contains('folded'))) {
      await page.click('#btnCfgFold');
      await page.waitForTimeout(200);
    }
    await page.fill('#repoPath', repo.dir);
    await page.click('#btnLoadRepo');
    await page.waitForFunction(() => { const b = document.getElementById('baseBranch'); return b && !b.disabled; }, null, { timeout: 20000 }).catch(() => null);
    await page.fill('#baseBranch', 'main');
    await page.fill('#targetBranch', 'feature');
    await page.click('#btnDiff');
    await page.waitForFunction(() => document.querySelectorAll('#fileTree .titem.file').length >= 1, null, { timeout: 20000 }).catch(() => null);
    await page.waitForTimeout(900);
    await page.mouse.move(1, 1);
    await ensureTheme(page, 'light');

    const rows = await page.evaluate(() => document.querySelectorAll('#diffView tr[data-hunk-id]').length);
    R.check('UI-05 准备：差异已加载且有多处改动行（点得开说明卡）', rows >= 3, '改动行 ' + rows);
    const jrNodes = await page.evaluate(() => document.querySelectorAll('#jrFlow [data-jr-id], #jrFlow .jr-node').length);
    await setDrawer(page, true);
    const jrNodes2 = await page.evaluate(() => document.querySelectorAll('#jrFlow .jr-node').length);
    R.check('PAIR-03 准备：旅程产物已注入（抽屉展开后有序节点，可交互）', jrNodes2 >= 3, '节点 ' + jrNodes2 + '（展开前 ' + jrNodes + '）');
    await setDrawer(page, false);

    // ------------------------------------------------------------------
    // 4. UI-05：说明卡 × 抽屉（先开卡再开抽屉 —— 反过来会被互斥逻辑收起抽屉）
    // ------------------------------------------------------------------
    await sceneReset(page);
    const oc = await openCard(page);
    R.check('UI-05 准备：说明卡能点开并保持（' + oc.via + ' 点击）', oc.ok, JSON.stringify(oc));
    await setDrawer(page, true);
    const two = await page.evaluate(() => {
      const c = document.getElementById('card').getBoundingClientRect();
      const d = document.getElementById('jrDrawer').getBoundingClientRect();
      return {
        card: !document.getElementById('card').classList.contains('hidden'),
        drawer: !document.getElementById('jrDrawer').classList.contains('hidden'),
        ow: Math.round(Math.min(c.right, d.right) - Math.max(c.left, d.left)),
        oh: Math.round(Math.min(c.bottom, d.bottom) - Math.max(c.top, d.top)),
        cx: Math.round((Math.max(c.left, d.left) + Math.min(c.right, d.right)) / 2),
        cy: Math.round((Math.max(c.top, d.top) + Math.min(c.bottom, d.bottom)) / 2)
      };
    });
    R.check('UI-05 说明卡×抽屉 两层可同时可见且几何交叠（交叠 ' + two.ow + '×' + two.oh + '）',
      two.card && two.drawer && two.ow > 20 && two.oh > 20, JSON.stringify(two));

    // ① 谁在上层
    const hitCD = await hitAt(page, two.cx, two.cy);
    R.check('UI-05 说明卡×抽屉 交叠中心命中的是说明卡（依据：.card z-index 1000 > .jr-rail z-index auto）',
      hitCD.owner === 'card' && hitCD.inCard, JSON.stringify(hitCD));

    // ③ 没有死层：真点击必须落进上层
    const beforeA = await uiState(page);
    const traceA = await clickAndTrace(page, two.cx, two.cy);
    R.check('UI-05 说明卡×抽屉 交叠中心点击真的落进说明卡（不存在「两层都可见却点哪儿都没反应」的死层）',
      !!traceA && traceA.inCard === true && traceA.inDrawer === false, JSON.stringify(traceA));
    // ② 下层不被误触
    const afterA = await uiState(page);
    R.check('UI-05 说明卡×抽屉 点上层不改变下层（抽屉仍展开、缩放/当前步不变）',
      afterA.drawer === true && afterA.railOpen === true
      && afterA.zoom === beforeA.zoom && afterA.cur === beforeA.cur,
      JSON.stringify({ before: beforeA, after: afterA }));

    // ④ 关闭顺序：先关上层（说明卡），抽屉仍在且仍可交互
    await clickEl(page, '#cardClose');
    const cardClosedA = !(await visOf(page, 'card'));
    const drawerAliveA = await visOf(page, 'jrDrawer');
    const zoomBeforeA = (await uiState(page)).zoom;
    const zoomClickA = await clickEl(page, '#jrZoomOut');
    const zoomAfterA = (await uiState(page)).zoom;
    await clickEl(page, '#jrZoomIn');
    R.check('UI-05 说明卡×抽屉 先关说明卡后抽屉仍在且可交互（缩放标签 ' + zoomBeforeA + ' → ' + zoomAfterA + '，' + zoomClickA.via + ' 点击）',
      cardClosedA && drawerAliveA && !!zoomAfterA && zoomAfterA !== zoomBeforeA,
      JSON.stringify({ cardClosedA, drawerAliveA, zoomBeforeA, zoomAfterA, via: zoomClickA.via }));

    // ------------------------------------------------------------------
    // 5. UI-05：设置遮罩 × 说明卡（遮罩全覆盖，卡在下面）
    // ------------------------------------------------------------------
    await sceneReset(page);
    await openCard(page);
    const maskOkB = await openSettings(page);
    R.check('UI-05 遮罩×说明卡 设置弹窗能打开（#settingsMask 可见）', maskOkB, maskOkB);
    const cardRectB = await page.evaluate(() => {
      const r = document.getElementById('card').getBoundingClientRect();
      return { cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) };
    });
    const hitB = await hitAt(page, cardRectB.cx, cardRectB.cy);
    R.check('UI-05 遮罩×说明卡 说明卡中心命中的是遮罩（依据：.mask z-index 2000 > .card 1000）',
      hitB.owner === 'settingsMask' && hitB.maskId === 'settingsMask', JSON.stringify(hitB));

    // ② 上层（遮罩）自己的按钮有反应；说明卡不被连带关掉
    const closeX = await clickEl(page, '#settingsMask .mask-x');
    const maskGoneB = !(await visOf(page, 'settingsMask'));
    const cardAliveB = await visOf(page, 'card');
    R.check('UI-05 遮罩×说明卡 点遮罩自己的 ✕ 只关遮罩，说明卡仍在（' + closeX.via + ' 点击）',
      maskGoneB && cardAliveB, JSON.stringify({ maskGoneB, cardAliveB, via: closeX.via }));

    // ② 下层不被误触：点在「说明卡 ✕ 的位置」（此刻被遮罩盖住）只应关遮罩
    const maskOkB2 = await openSettings(page);
    const cardClosePt = await page.evaluate(() => {
      const r = document.getElementById('cardClose').getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    });
    const hitB2 = await hitAt(page, cardClosePt.x, cardClosePt.y);
    const traceB2 = await clickAndTrace(page, cardClosePt.x, cardClosePt.y);
    const maskGoneB2 = !(await visOf(page, 'settingsMask'));
    const cardAliveB2 = await visOf(page, 'card');
    R.check('UI-05 遮罩×说明卡 点被遮罩盖住的「说明卡 ✕」不误触说明卡（卡仍开着、遮罩收到这次点击并关闭）',
      maskOkB2 && hitB2.maskId === 'settingsMask' && maskGoneB2 && cardAliveB2 && !!traceB2 && traceB2.inCard === false,
      JSON.stringify({ hitB2, traceB2, maskGoneB2, cardAliveB2 }));

    // ④ 遮罩关掉后说明卡回到最上层，仍可交互（它自己的 ✕ 现在点得动）
    const hitB3 = await hitAt(page, cardClosePt.x, cardClosePt.y);
    await clickEl(page, '#cardClose');
    const cardGoneB3 = !(await visOf(page, 'card'));
    R.check('UI-05 遮罩×说明卡 遮罩关后说明卡回到最上层且其 ✕ 可点（关掉说明卡）',
      hitB3.owner === 'card' && cardGoneB3, JSON.stringify({ hitB3, cardGoneB3 }));

    // ------------------------------------------------------------------
    // 6. UI-05：设置遮罩 × 抽屉
    // ------------------------------------------------------------------
    await sceneReset(page);
    await setDrawer(page, true);
    const stateC0 = await uiState(page);
    const maskOkC = await openSettings(page);
    const drawerRectC = await page.evaluate(() => {
      const r = document.getElementById('jrDrawer').getBoundingClientRect();
      return { l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) };
    });
    const hitC = await hitAt(page, drawerRectC.cx, drawerRectC.cy);
    R.check('UI-05 遮罩×抽屉 抽屉中心命中的是遮罩（依据：.mask 2000 > .jr-rail auto）',
      maskOkC && hitC.owner === 'settingsMask', JSON.stringify({ drawerRectC, hitC }));

    // ② 点抽屉位置（此刻是遮罩空白）：遮罩收到并关闭，抽屉状态原封不动
    const traceC = await clickAndTrace(page, drawerRectC.cx, drawerRectC.cy);
    const maskGoneC = !(await visOf(page, 'settingsMask'));
    const stateC1 = await uiState(page);
    const hitC2 = await hitAt(page, drawerRectC.cx, drawerRectC.cy);
    R.check('UI-05 遮罩×抽屉 点抽屉位置只关遮罩、抽屉不被误触（展开/缩放/当前步不变），随后该点回到抽屉',
      maskGoneC && !!traceC && traceC.inDrawer === false
      && stateC1.drawer === true && stateC1.railOpen === true
      && stateC1.zoom === stateC0.zoom && stateC1.cur === stateC0.cur
      && hitC2.owner === 'jrDrawer',
      JSON.stringify({ traceC, maskGoneC, stateC0, stateC1, hitC2 }));

    // ④ 抽屉仍可交互
    const zoomC0 = (await uiState(page)).zoom;
    const zoomCClick = await clickEl(page, '#jrZoomOut');
    const zoomC1 = (await uiState(page)).zoom;
    await clickEl(page, '#jrZoomIn');
    R.check('UI-05 遮罩×抽屉 遮罩关掉后抽屉仍可交互（缩放标签 ' + zoomC0 + ' → ' + zoomC1 + '，' + zoomCClick.via + ' 点击）',
      !!zoomC1 && zoomC1 !== zoomC0, JSON.stringify({ zoomC0, zoomC1, via: zoomCClick.via }));

    // ------------------------------------------------------------------
    // 7. UI-05：三者同时（卡 + 抽屉 + 遮罩）
    // ------------------------------------------------------------------
    await sceneReset(page);
    await openCard(page);
    await setDrawer(page, true);
    const maskOkD = await openSettings(page);
    const three = await page.evaluate(() => {
      const c = document.getElementById('card').getBoundingClientRect();
      const d = document.getElementById('jrDrawer').getBoundingClientRect();
      return {
        card: !document.getElementById('card').classList.contains('hidden'),
        drawer: !document.getElementById('jrDrawer').classList.contains('hidden'),
        mask: !document.getElementById('settingsMask').classList.contains('hidden'),
        ow: Math.round(Math.min(c.right, d.right) - Math.max(c.left, d.left)),
        oh: Math.round(Math.min(c.bottom, d.bottom) - Math.max(c.top, d.top)),
        cx: Math.round((Math.max(c.left, d.left) + Math.min(c.right, d.right)) / 2),
        cy: Math.round((Math.max(c.top, d.top) + Math.min(c.bottom, d.bottom)) / 2),
        cardClose: (() => { const r = document.getElementById('cardClose').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()
      };
    });
    R.check('UI-05 三层同时可见（说明卡 + 抽屉 + 遮罩都算可见，交叠 ' + three.ow + '×' + three.oh + '）',
      maskOkD && three.card && three.drawer && three.mask && three.ow > 20 && three.oh > 20, JSON.stringify(three));

    const hitD1 = await hitAt(page, three.cx, three.cy);
    const traceD1 = await clickAndTrace(page, three.cardClose.x, three.cardClose.y);   // 遮罩空白处（不落在 .modal 上）
    const maskGoneD1 = !(await visOf(page, 'settingsMask'));
    const afterD1 = await uiState(page);
    R.check('UI-05 三层 第一层（遮罩 2000）在最上：交叠中心命中遮罩，且点它只关遮罩、卡与抽屉都不动',
      hitD1.owner === 'settingsMask' && maskGoneD1
      && !!traceD1 && traceD1.inCard === false && traceD1.inDrawer === false
      && afterD1.card === true && afterD1.drawer === true,
      JSON.stringify({ hitD1, traceD1, maskGoneD1, afterD1 }));

    const hitD2 = await hitAt(page, three.cx, three.cy);
    R.check('UI-05 三层 遮罩关掉后交叠中心回到说明卡（第二层：.card 1000 > 抽屉 auto）',
      hitD2.owner === 'card' && hitD2.inCard === true, JSON.stringify(hitD2));

    await clickEl(page, '#cardClose');
    const cardGoneD = !(await visOf(page, 'card'));
    const drawerAliveD = await visOf(page, 'jrDrawer');
    const hitD3 = await hitAt(page, three.cx, three.cy);
    R.check('UI-05 三层 再关说明卡：抽屉仍在且该点回到抽屉（逐层退，绝不「一关全没」）',
      cardGoneD && drawerAliveD && hitD3.owner === 'jrDrawer' && hitD3.inDrawer === true,
      JSON.stringify({ cardGoneD, drawerAliveD, hitD3 }));

    const zoomD0 = (await uiState(page)).zoom;
    const zoomDClick = await clickEl(page, '#jrZoomOut');
    const zoomD1 = (await uiState(page)).zoom;
    await clickEl(page, '#jrZoomIn');
    R.check('UI-05 三层 最后一层（抽屉）在只剩自己时可交互（缩放 ' + zoomD0 + ' → ' + zoomD1 + '，' + zoomDClick.via + ' 点击）',
      !!zoomD1 && zoomD1 !== zoomD0, JSON.stringify({ zoomD0, zoomD1, via: zoomDClick.via }));
    await clickEl(page, '#jrClose');
    R.check('UI-05 三层 三层全部关完（遮罩→说明卡→抽屉 依次关闭，每一步只关一层）',
      !(await visOf(page, 'settingsMask')) && !(await visOf(page, 'card')) && !(await visOf(page, 'jrDrawer')),
      JSON.stringify(await uiState(page)));

    // ------------------------------------------------------------------
    // 8. UI-05：互斥（这条是实现里防死层的手段，app.js:8019 / 8030）
    // ------------------------------------------------------------------
    await sceneReset(page);
    await setDrawer(page, true);
    const ptMutex = await page.evaluate(() => {
      const tr = document.querySelector('#diffView tr[data-hunk-id]');
      if (!tr) return null;
      tr.scrollIntoView({ block: 'center' });
      const b = tr.getBoundingClientRect();
      for (const dx of [8, 16, 26, 40]) {
        const x = b.left + dx;
        const y = b.top + b.height / 2;
        const el = document.elementFromPoint(x, y);
        if (el && !el.closest('button,a,input,textarea') && el.closest('tr[data-hunk-id]')) return { x, y };
      }
      return null;
    });
    if (ptMutex) {
      await page.mouse.click(ptMutex.x, ptMutex.y);
      await page.waitForTimeout(900);
      await page.mouse.move(1, 1);
      await page.waitForTimeout(300);
      const mutexOn = await uiState(page);
      R.check('UI-05 互斥：抽屉开着时打开说明卡 → 抽屉主动收起（不留两层都可见却点不动的死层）',
        mutexOn.card === true && mutexOn.drawer === false, JSON.stringify(mutexOn));
      await clickEl(page, '#cardClose');
      await page.waitForTimeout(700);
      const mutexOff = await uiState(page);
      // v2.21.1（阶段八）：关卡后抽屉**不再自动恢复** —— 旧行为让卡与抽屉互相触发（闪烁）。
      // 现在断言新的用户期望：卡关掉就结束这一轮；抽屉要用户主动点「走读旅程」才回来，
      // 回来时位置仍然记得（不是单向丢失 —— 丢失的是「自动展开」，不是「记忆」）。
      R.check('UI-05 互斥可回退：说明卡关掉后抽屉保持关闭（不自动弹回，避免浮层互相触发）',
        mutexOff.card === false && mutexOff.drawer === false, JSON.stringify(mutexOff));
      await clickEl(page, '#jrTab');
      await page.waitForTimeout(900);
      const mutexBack = await uiState(page);
      R.check('UI-05 互斥可回退：用户主动重开旅程后抽屉回来（位置记忆没丢）',
        mutexBack.card === false && mutexBack.drawer === true, JSON.stringify(mutexBack));
    } else {
      R.skipCase('UI-05 互斥：抽屉开着时打开说明卡 → 抽屉主动收起', '抽屉展开后第一处改动行点不到（视口过窄），无法复现该路径');
    }

    // ------------------------------------------------------------------
    // 9. PAIR-03：16 组（主题 × 视口 × 抽屉 × 说明卡）
    // ------------------------------------------------------------------
    const combos = [];
    for (const theme of THEMES) {
      for (const [vw, vh] of VIEWPORTS) {
        for (const drawerOpen of [false, true]) {
          for (const cardOpen of [false, true]) combos.push({ theme, vw, vh, drawerOpen, cardOpen });
        }
      }
    }
    const comboFailures = [];
    for (const c of combos) {
      const label = (c.theme === 'dark' ? '深色' : '浅色') + '×' + c.vw + '×抽屉' + (c.drawerOpen ? '展' : '收') + '×卡' + (c.cardOpen ? '开' : '关');
      // ---- 组合布景（布景不是断言）；顺序固定：先卡后抽屉（反过来会被互斥逻辑收掉抽屉）----
      await ensureTheme(page, c.theme);
      await page.setViewportSize({ width: c.vw, height: c.vh });
      await page.waitForTimeout(320);
      await closeCard(page);
      await setDrawer(page, false);
      let cardOk = true;
      if (c.cardOpen) cardOk = (await openCard(page)).ok;
      if (c.drawerOpen) await setDrawer(page, true);
      await page.evaluate(() => {
        const m = document.querySelector('main');
        if (m) m.scrollTop = 0;
        const t = document.getElementById('fileTree');
        if (t) t.scrollTop = 0;
        window.scrollTo(0, 0);
      });
      await page.mouse.move(1, 1);
      await page.waitForTimeout(320);

      const s = await page.evaluate(() => {
        const g = (el) => {
          if (!el) return null;
          const b = el.getBoundingClientRect();
          return { l: Math.round(b.left), t: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height), r: Math.round(b.right), b: Math.round(b.bottom) };
        };
        const lum = (c) => {
          const m = /rgba?\(([^)]+)\)/.exec(c || '');
          if (!m) return null;
          const p = m[1].split(',');
          const f = (u) => (u <= 0.03928 ? u / 12.92 : Math.pow((u + 0.055) / 1.055, 2.4));
          return 0.2126 * f(parseFloat(p[0]) / 255) + 0.7152 * f(parseFloat(p[1]) / 255) + 0.0722 * f(parseFloat(p[2]) / 255);
        };
        const bgOf = (el) => {
          let n = el;
          while (n) {
            const b = getComputedStyle(n).backgroundColor;
            const m = /rgba?\(([^)]+)\)/.exec(b);
            const a = m ? (m[1].split(',')[3] == null ? 1 : parseFloat(m[1].split(',')[3])) : 0;
            if (b !== 'transparent' && a > 0.1) return { bg: b, alpha: a };
            n = n.parentElement;
          }
          return { bg: '', alpha: 0 };
        };
        const item = (sel) => {
          const el = document.querySelector(sel);
          if (!el) return { sel, missing: true };
          const fg = getComputedStyle(el).color;
          const b = bgOf(el);
          const lf = lum(fg);
          const lb = lum(b.bg);
          const cr = lf == null || lb == null ? null : Math.round(((Math.max(lf, lb) + 0.05) / (Math.min(lf, lb) + 0.05)) * 100) / 100;
          return { sel, fg, bg: b.bg, bgAlpha: Math.round(b.alpha * 100) / 100, cr };
        };
        const tree = document.getElementById('fileTree');
        const tb = tree.getBoundingClientRect();
        const tr = document.querySelector('#diffView tr[data-hunk-id]');
        const drawerEl = document.getElementById('jrDrawer');
        const cardEl = document.getElementById('card');
        const drawerOpen = !drawerEl.classList.contains('hidden');
        const cardOpen = !cardEl.classList.contains('hidden');
        const hitTree = document.elementFromPoint(
          Math.max(1, Math.min(innerWidth - 1, tb.left + Math.min(239, tb.width - 1))),
          Math.max(1, Math.min(innerHeight - 1, tb.top + 60))
        );
        const sels = ['#fileTree .titem.file', '.site-footer', '#reviewBar .rb-status'];
        if (drawerOpen) sels.push('#jrDrawer h3');
        if (cardOpen) sels.push('#card .card-file');
        return {
          iw: innerWidth, ih: innerHeight, sw: document.documentElement.scrollWidth,
          theme: document.documentElement.dataset.theme || '',
          bodyBg: getComputedStyle(document.body).backgroundColor,
          bodyLum: lum(getComputedStyle(document.body).backgroundColor),
          tree: g(tree), diff: g(document.getElementById('diffView')), bar: g(document.getElementById('reviewBar')),
          rowTop: tr ? Math.round(tr.getBoundingClientRect().top) : null,
          foot: g(document.querySelector('footer')),
          drawer: g(drawerEl), card: g(cardEl), rail: g(document.getElementById('jrRail')),
          drawerOpen, cardOpen,
          treeLeftHit: !!(hitTree && hitTree.closest('#fileTree')),
          diffW: Math.round(document.getElementById('diffView').getBoundingClientRect().width),
          items: sels.map(item)
        };
      });

      // ① 无横向溢出
      R.check('PAIR-03 ' + label + ' 无横向溢出（scrollWidth ' + s.sw + ' ≤ innerWidth ' + s.iw + ' + 1）',
        s.sw <= s.iw + 1, JSON.stringify({ sw: s.sw, iw: s.iw }));

      // ② 关键区块不重叠 + 页脚贴底
      // v2.15.23：断点从 720 抬到 900（styles.css 布局块），所以 ≤900（含 768）是**纵向布局**：
      // 文件树全宽在上、diff 在下；>900 才是横排（文件树在左、diff 在右）。
      // 原来一律判「文件树右缘 ≤ diff 左缘」，在 768 上必然假红。
      const narrowLayout = s.iw <= 900;
      const treeRightOk = narrowLayout
        ? (!!s.tree && !!s.diff && s.tree.b <= s.diff.t + 1)     // 纵向：文件树底 ≤ diff 顶
        : (!!s.tree && !!s.diff && s.tree.r <= s.diff.l + 1);    // 横排：文件树右缘 ≤ diff 左缘
      const barRowOk = !!s.bar && s.rowTop != null && s.bar.b <= s.rowTop + 1;
      const footOk = !!s.foot && Math.abs(s.foot.b - s.ih) <= 2;
      R.check('PAIR-03 ' + label + ' 关键区块不重叠且页脚贴底（' + (narrowLayout ? '纵向：文件树底 ' + (s.tree && s.tree.b) + ' ≤ diff 顶 ' + (s.diff && s.diff.t)
        : '横排：文件树右缘 ' + (s.tree && s.tree.r) + ' ≤ diff 左缘 ' + (s.diff && s.diff.l))
        + '；reviewBar 底 ' + (s.bar && s.bar.b) + ' ≤ diff 首行 ' + s.rowTop + '；页脚底 ' + (s.foot && s.foot.b) + ' vs 视口 ' + s.ih + '）',
        treeRightOk && barRowOk && footOk, JSON.stringify({ narrowLayout, treeRightOk, barRowOk, footOk, tree: s.tree, diff: s.diff, bar: s.bar, rowTop: s.rowTop, foot: s.foot }));

      // ③ 浮层不盖文件树：宽屏判「左缘 ≥ 240px」；窄屏是纵向布局，抽屉整宽且排在文件树之后
      //    （文件树底 ≤ 抽屉顶），所以改判「不压住文件树可见区 + 不越出视口右侧」。
      const drawerClear = !s.drawerOpen || (narrowLayout
        ? (!!s.drawer && s.drawer.t >= s.tree.b - 1 && s.drawer.r <= s.iw + 1)
        : (!!s.drawer && s.drawer.l >= TREE_SAFE - 1));
      const cardClear = !s.cardOpen || (narrowLayout
        ? (!!s.card && s.card.l >= -1 && s.card.r <= s.iw + 1)
        : (!!s.card && s.card.l >= TREE_SAFE - 1));
      R.check('PAIR-03 ' + label + ' 抽屉/说明卡不压住文件树（' + (narrowLayout ? '窄屏纵向' : '宽屏横排')
        + '；抽屉 ' + (s.drawerOpen ? '左' + s.drawer.l + '/右' + s.drawer.r + (narrowLayout ? '/顶' + s.drawer.t + ' vs 树底 ' + s.tree.b : '') : '未开')
        + '；卡 ' + (s.cardOpen ? '左' + s.card.l + '/右' + s.card.r : '未开') + '；该段命中文件树 ' + s.treeLeftHit + '）',
        drawerClear && cardClear && s.treeLeftHit,
        JSON.stringify({ narrowLayout, drawerClear, cardClear, treeLeftHit: s.treeLeftHit, drawer: s.drawer, card: s.card }));

      // ④ 主题不塌：主题真的生效 + 文字/背景都非透明且有对比
      const themeOk = s.theme === c.theme
        && (c.theme === 'light' ? (s.bodyLum != null && s.bodyLum > 0.5) : (s.bodyLum != null && s.bodyLum < 0.25));
      const badItems = s.items.filter(i => i.missing || i.cr == null || i.cr < 3 || i.fg === i.bg || !(i.bgAlpha > 0.1));
      R.check('PAIR-03 ' + label + ' 主题生效且文字/背景对比不塌（data-theme=' + s.theme + '，body 底 ' + s.bodyBg
        + '，' + s.items.length + ' 个取样点最小对比 ' + Math.min.apply(null, s.items.filter(i => i.cr != null).map(i => i.cr)) + ':1）',
        themeOk && badItems.length === 0, JSON.stringify({ themeOk, bodyLum: s.bodyLum, badItems }));

      // D1（v2.15.23 已修产品）：原来 768 落在断点之外走横排，抽屉展开后 diff 只剩 40px、
      // 抽屉右缘越出视口 12px。修法是把两处窄屏断点从 720 抬到 900。现在这条是真断言：
      // 抽屉展开后 diff 区必须仍有可用宽度（≥300px），且抽屉右缘不得越出视口。
      if (s.drawerOpen) {
        R.check('PAIR-03 ' + label + ' 抽屉展开后 diff 区仍有可用宽度且抽屉不越出视口（diff ' + s.diffW +
          'px ≥ 300；抽屉右缘 ' + (s.rail && s.rail.r) + ' ≤ 视口 ' + s.iw + '）',
          s.diffW >= 300 && (!s.rail || s.rail.r <= s.iw + 1),
          JSON.stringify({ diffW: s.diffW, rail: s.rail, iw: s.iw }));
      }

      if (!(s.sw <= s.iw + 1 && treeRightOk && barRowOk && footOk && drawerClear && cardClear && s.treeLeftHit && themeOk && badItems.length === 0)) {
        comboFailures.push(label);
      }
      if (c.cardOpen && !cardOk) comboFailures.push(label + '(说明卡没打开)');
    }
    R.check('PAIR-03 16 组组合全部达标（失败组合：' + (comboFailures.length ? comboFailures.join('、') : '无') + '）',
      comboFailures.length === 0, JSON.stringify(comboFailures));

    // ---- 10. 顺带实测（不判红，只留证据）：视口缩小时已打开的说明卡不重锚 ----
    // 为什么放在这里：PAIR-03 要换视口，写用例时才发现「卡不跟着视口走」——
    // 上面每组组合都是「重开一次卡」才量到正确位置，等于绕开了这个缺陷，所以单独量一次记下来。
    await ensureTheme(page, 'light');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(320);
    await closeCard(page);
    await setDrawer(page, false);
    if ((await openCard(page)).ok) {
      const before = await page.evaluate(() => {
        const b = document.getElementById('card').getBoundingClientRect();
        return { iw: innerWidth, l: Math.round(b.left), r: Math.round(b.right) };
      });
      await page.setViewportSize({ width: 768, height: 900 });
      await page.waitForTimeout(520);
      const after = await page.evaluate(() => {
        const c = document.getElementById('card');
        const b = c.getBoundingClientRect();
        return { iw: innerWidth, l: Math.round(b.left), r: Math.round(b.right), visible: !c.classList.contains('hidden') };
      });
      // D2（v2.15.23 已修产品）：原来说明卡只在 showCard/reanchorCard 时算一次位置，
      // 1440 打开再缩到 768 后整卡留在视口外、连 ✕ 都点不到。修法是补 window.resize +
      // visualViewport.resize 监听（120ms 防抖）用 clampFloatPos 夹回视口。现在这条是真断言。
      R.check('PAIR-03 视口 1440→768 缩小时已打开的说明卡跟着回到视口内（1440 下 left ' + before.l +
        ' → 768 下 left ' + after.l + ' / right ' + after.r + '，视口 ' + after.iw + '）',
        after.visible && after.l >= -1 && after.r <= after.iw + 1,
        JSON.stringify({ before, after }));
      await page.setViewportSize({ width: 1440, height: 900 });
      await closeCard(page);
    }

    R.check('UI-05/PAIR-03 全程无未捕获前端异常', errs.length === 0, errs.slice(0, 3).join(' | '));
  } finally {
    try { if (browser) await browser.close(); } catch (e) { /* silent-ok */ }
    if (inst) inst.stop();
    if (repo) repo.rm();
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
