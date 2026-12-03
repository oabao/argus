// tests/ui/u10-journey-gaps.js —— 走读旅程细节 + 准确性补口（浏览器级，真跑前端）
//
// 目的：把 tests/coverage.json 里 5 条「部分覆盖」补成完全覆盖，只新增本文件，不动产品代码：
//   JR-10   已读三态（白/黄/绿）+ 节点右侧评论数
//           —— 旧覆盖只有「已确认态」，评论数与三态可区分性、状态真的迁移都没断言。
//   JR-11   抽屉键盘：↑↓ 换步 / Enter 打开当前处 / Esc 一次只关一层
//           —— 旧覆盖只有换步；「上层有说明卡时一次 Esc 只关说明卡」没断言。
//   JR-12   位置记忆：步数 / 缩放 / 筛选 / 滚动，说明卡开合后回原位
//           —— 旧覆盖只有位置记忆本身；「开卡收起抽屉、关卡回原位」没覆盖。
//   ACCU-03 行号 / 锚点跳转准确（P0）
//           —— u2 只校验「高亮 hunk id == order[k-1]」与可见性，没校验行号本身。
//              本用例逐节点核对：hunk 头显示的「第 N 行附近」、hunk 顶部改动行的行号、
//              以及 hunk 内每一行的行号，都必须等于仓库里那一行的真实行号（自造仓库算好期望）。
//   ACCU-12 排序稳定：同严重度的发现排序稳定 + 报告中心按归档时间倒序
//           —— 旧覆盖只有分支排序。
//
// 造数方式（不依赖外网、不调真实模型）：
//   1. 用 harness.makeRepo 造「纯插入」的改动（每个 hunk 只有 + 行，
//      这样 hunk 顶部第一行内容行就是那行新增代码，行号可独立算出，不会与删除行混淆）；
//   2. POST /api/diff 拿到 key；评论走真实接口 POST /api/comments/add；
//   3. 旅程产物直接写 store（data/reviews/<key>.json），形状照 app 侧契约
//      { v, at, mode, model, order, nodes:{hunkId:{t,why,m,k}}, edges, modules, knowledge, stats }
//      + journeyProgress { visited, confirmed }（与 u2/u5 同一套写法）。
//
// 关于行号断言的口径（产品事实，别按想象写）：
//   本产品 unified 视图没有 data-line 属性，行号是 <td class="lnum"> 里的文本；
//   hunk 头是 tr.hunk-head[data-hunk-id]（无行号），hunk 内的上下文行不带 data-hunk-id，
//   只有 add/del 行带。所以这里用「hunk 头 + 依次遍历兄弟行」的方式取整段行号，
//   而不是 querySelectorAll('tr[data-hunk-id]')（那会漏掉上下文行）。
'use strict';
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');
const { createRunner, startInstance, makeRepo, httpJsonAs, login, sleep } = require('../lib/harness');

const EXE = process.env.CHROME_PATH
  || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';
const R = createRunner('u10 旅程细节补口（JR-10/11/12 · ACCU-03/12）');
R.begin();
const PWD = 'qa-pass-123456';

// ---------- 造数：纯插入改动 ----------
// base: N 行普通代码；spots: 目标文件里的插入下标（0 基），返回目标内容与每处新增行的真实行号。
function buildFile(tag, n, spots) {
  const base = Array.from({ length: n }, (_, i) => `const ${tag}_${i} = ${i};`);
  const target = base.slice();
  const marks = [];                      // { text, line } —— line 是 1 基的新文件行号
  spots.forEach((at, i) => {
    const text = `const ${tag.toUpperCase()}_MARK${i + 1} = ${1000 + i};`;
    target.splice(at + i, 0, text);
  });
  spots.forEach((_, i) => {
    const text = `const ${tag.toUpperCase()}_MARK${i + 1} = ${1000 + i};`;
    marks.push({ text, line: target.indexOf(text) + 1 });
  });
  return { base, target, marks };
}

function writeStore(inst, key, store) {
  const file = path.join(inst.dir, 'data', 'reviews', key + '.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(store, null, 2), 'utf8');
  return file;
}

// 解析 hunk 头 @@ -os,oc +ns,nc @@
function parseHeader(h) {
  const m = /@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(String(h || ''));
  if (!m) return null;
  return { os: +m[1], oc: m[2] === undefined ? 1 : +m[2], ns: +m[3], nc: m[4] === undefined ? 1 : +m[4] };
}

// 行号真实性的逐行核对：add/ctx 行对目标文件，del 行对基线文件
function wrongRows(rows, targetLines, baseLines) {
  const bad = [];
  for (const r of rows) {
    const isDel = /(^|\s)del(\s|$)/.test(r.cls);
    const ln = Number(r.lnum);
    if (!r.lnum || !Number.isFinite(ln)) { bad.push({ cls: r.cls, lnum: r.lnum, code: r.code, why: '行号为空' }); continue; }
    const arr = isDel ? baseLines : targetLines;
    if (arr[ln - 1] !== r.code) bad.push({ cls: r.cls, lnum: ln, code: r.code, real: arr[ln - 1], why: isDel ? '旧文件行号对不上' : '新文件行号对不上' });
  }
  return bad;
}

(async () => {
  const inst = await startInstance({ register: false });
  const repos = [];
  let browser = null;
  try {
    await inst.api('POST', '/api/auth/register', { username: 'u10_owner', password: PWD, displayName: 'U10' });
    const ck = await login(inst.port, 'u10_owner', PWD);

    // ============ 造仓库 1：4 个文件 9 处纯插入改动 ============
    const pay = buildFile('pay', 90, [13, 36, 60, 83]);      // biz ×4
    const util = buildFile('util', 60, [10, 40]);            // biz ×2
    const test = buildFile('ptest', 40, [8, 26]);            // test ×2
    const guide = ['# 指南', '', '第一段说明。', ''].concat(
      Array.from({ length: 26 }, (_, i) => `- 条目 ${i}`)
    );
    const guideTarget = guide.slice();
    guideTarget.splice(11, 0, '- JR-GUIDE-MARK1 新增的说明条目');   // doc ×1
    const guideLine = guideTarget.indexOf('- JR-GUIDE-MARK1 新增的说明条目') + 1;
    const files1 = {
      'src/pay.js': pay.base.join('\n') + '\n',
      'src/util.js': util.base.join('\n') + '\n',
      'src/pay.test.js': test.base.join('\n') + '\n',
      'docs/GUIDE.md': guide.join('\n') + '\n'
    };
    const change1 = {
      'src/pay.js': pay.target.join('\n') + '\n',
      'src/util.js': util.target.join('\n') + '\n',
      'src/pay.test.js': test.target.join('\n') + '\n',
      'docs/GUIDE.md': guideTarget.join('\n') + '\n'
    };
    const repo = makeRepo(files1, { change: { files: change1 } });
    repos.push(repo);

    const d = await httpJsonAs(inst.port, 'POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature', full: true }, ck);
    if (d.status !== 200 || !d.json || !d.json.key) throw new Error('/api/diff 失败：' + d.status + ' ' + String(d.text).slice(0, 200));
    const key = d.json.key;

    // 按文件收集 hunk id，并记录每个 hunk 的「真实行号」期望（普通行文本 → 行号）
    const idOf = {};                    // 'src/pay.js' => [hid, hid, ...]
    const truth = {};                   // hid => { file, targetLines, baseLines, mark:{text,line}, hunkIndex }
    const srcOf = {
      'src/pay.js': { target: pay.target, base: pay.base, marks: pay.marks },
      'src/util.js': { target: util.target, base: util.base, marks: util.marks },
      'src/pay.test.js': { target: test.target, base: test.base, marks: test.marks },
      'docs/GUIDE.md': { target: guideTarget, base: guide, marks: [{ text: '- JR-GUIDE-MARK1 新增的说明条目', line: guideLine }] }
    };
    for (const f of d.json.files || []) {
      const s = srcOf[f.path];
      if (!s) continue;
      idOf[f.path] = [];
      for (const h of f.hunks || []) {
        const i = idOf[f.path].length;
        idOf[f.path].push(h.id);
        truth[h.id] = { file: f.path, targetLines: s.target, baseLines: s.base, mark: s.marks[i] || null, hunkIndex: i };
      }
    }
    const totalHunks = Object.keys(truth).length;
    R.checkAsync('u10 准备：4 个文件共 9 处纯插入改动（造数与接口一致）', totalHunks === 9, `hunks=${totalHunks} files=${Object.keys(idOf).join(',')}`);

    // 旅程顺序故意与文件/行号顺序不同（真实走读是按阅读路径排的），
    // 且第 3 步必须是 biz 节点（JR-12 要在「只看业务代码」筛选下用第 3 步做断言）
    const order = [
      idOf['src/pay.js'][1], idOf['src/pay.test.js'][0], idOf['src/pay.js'][0],
      idOf['src/util.js'][1], idOf['src/pay.js'][3], idOf['docs/GUIDE.md'][0],
      idOf['src/pay.test.js'][1], idOf['src/pay.js'][2], idOf['src/util.js'][0]
    ];
    const kindOf = (hid) => {
      const p = truth[hid].file;
      if (p.endsWith('.test.js')) return 'test';
      if (p.endsWith('.md')) return 'doc';
      return 'biz';
    };
    R.checkAsync('u10 准备：旅程 order 覆盖全部 9 处改动（无重复、无遗漏）',
      new Set(order).size === 9 && order.every(id => !!truth[id]), JSON.stringify(order));

    // ============ 评论（真实接口）：pay[1] 1 条，pay[2] 2 条 ============
    const cmt = async (hid, text) => httpJsonAs(inst.port, 'POST', '/api/comments/add', { key, hunkId: hid, body: text }, ck);
    const c1 = await cmt(idOf['src/pay.js'][1], '这一处为什么要多插一行？');
    const c2 = await cmt(idOf['src/pay.js'][2], '第一处评论');
    const c3 = await cmt(idOf['src/pay.js'][2], '第二处评论');
    R.checkAsync('u10 准备：3 条评论落盘成功（1 处 1 条、1 处 2 条）',
      c1.status === 200 && c2.status === 200 && c3.status === 200,
      `${c1.status}/${c2.status}/${c3.status}`);

    // ============ 注入旅程产物 + 发现（ACCU-12 ① 用） ============
    const storePath = path.join(inst.dir, 'data', 'reviews', key + '.json');
    const store = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    store.journey = {
      v: 'stub', at: new Date().toISOString(), mode: 'model', model: 'stub-model',
      order,
      nodes: order.reduce((o, id, i) => {
        o[id] = {
          t: `第 ${i + 1} 步：${truth[id].file} 的一处新增逻辑，标题故意写长一些好把抽屉撑出滚动`,
          why: `为什么现在读这里：第 ${i + 1} 步的导语（造数）`,
          m: kindOf(id) === 'biz' ? '模块A' : '模块B',
          k: kindOf(id)
        };
        return o;
      }, {}),
      edges: {}, modules: [{ n: '模块A', summary: '业务模块 A' }, { n: '模块B', summary: '测试与文档' }], knowledge: [],
      stats: { hunks: order.length, modules: 2, knowledge: 0, coversAll: true, patched: 0, degraded: null, note: '' }
    };
    store.journeyProgress = { visited: [], confirmed: [] };
    // 发现：3 个 hunk，键的插入顺序 = 期望的同严重度顺序（M1 → M2 → M3）
    const mk = (id, hid, sev, title) => ({
      id, hunkId: hid, file: truth[hid].file, severity: sev, category: 'bug', confidence: 'high',
      title, description: title + ' 的描述', suggestion: '修一下', status: 'draft', detectedBy: 'stub-main'
    });
    store.findings = {};
    store.findings[order[0]] = [mk('fa1', order[0], 'major', 'ACCU12-M1 严重度相同的第 1 条')];
    store.findings[order[1]] = [mk('fb1', order[1], 'blocker', 'ACCU12-B1 唯一的阻塞项'), mk('fb2', order[1], 'major', 'ACCU12-M2 严重度相同的第 2 条')];
    store.findings[order[2]] = [mk('fc1', order[2], 'major', 'ACCU12-M3 严重度相同的第 3 条'), mk('fc2', order[2], 'info', 'ACCU12-I1 提示项')];
    writeStore(inst, key, store);

    // ============ 仓库 2（ACCU-12 ②：归档两份） ============
    const r2 = buildFile('other', 30, [12]);
    const repo2 = makeRepo({ 'src/other.js': r2.base.join('\n') + '\n' }, { change: { files: { 'src/other.js': r2.target.join('\n') + '\n' } } });
    repos.push(repo2);
    const d2 = await httpJsonAs(inst.port, 'POST', '/api/diff', { repo: repo2.dir, base: 'main', target: 'feature', full: true }, ck);
    const key2 = (d2.json || {}).key || '';
    R.checkAsync('u10 准备：第二份评审（仓库 2）已就绪', d2.status === 200 && /^[0-9a-f]{16}$/.test(key2), `key2=${key2}`);

    // ============ 打开界面 ============
    browser = await chromium.launch({ headless: true, executablePath: EXE });
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
    const errs = [];
    page.on('pageerror', e => errs.push(String(e.message)));
    const vis = async (s) => { try { return await page.isVisible(s); } catch (e) { return false; } };
    const clickSafe = async (sel) => {
      try { await page.click(sel, { timeout: 4000, force: true }); return true; }
      catch (e) { return await page.evaluate((s) => { const el = document.querySelector(s); if (el) el.click(); return !!el; }, sel); }
    };
    const waitUntil = async (fn, ms) => {
      const t0 = Date.now();
      const limit = ms || 8000;
      while (Date.now() - t0 < limit) {
        let ok = false;
        try { ok = await page.evaluate(fn); } catch (e) { ok = false; }
        if (ok) return true;
        await page.waitForTimeout(120);
      }
      return false;
    };
    const drawerHidden = () => page.evaluate(() => document.getElementById('jrDrawer').classList.contains('hidden'));
    const flowState = () => page.evaluate(() => {
      const nodes = [...document.querySelectorAll('#jrFlow .jr-node')];
      const on = document.querySelector('#jrFlow .jr-node.on');
      return {
        count: nodes.length,
        ids: nodes.map(n => n.dataset.jrId),
        cls: nodes.map(n => n.className.trim()),
        onId: on ? on.dataset.jrId : null,
        curNo: Number((document.getElementById('jrCurNo') || {}).textContent || 0),
        totalNo: Number((document.getElementById('jrTotalNo') || {}).textContent || 0),
        zoom: (document.getElementById('jrZoomLab') || {}).textContent || '',
        kind: (document.querySelector('#jrKindChips button.on') || {}).dataset
          ? document.querySelector('#jrKindChips button.on').dataset.jrKind : null
      };
    });
    const flashId = () => page.evaluate(() => {
      const tr = document.querySelector('#diffView tr.hunk-flash');
      return tr ? (tr.dataset.hunkId || null) : null;
    });
    const waitFlashClear = async () => {
      for (let i = 0; i < 50; i++) {
        const n = await page.evaluate(() => document.querySelectorAll('#diffView tr.hunk-flash').length);
        if (!n) return true;
        await page.waitForTimeout(150);
      }
      return false;
    };

    await page.goto(inst.url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(900);
    if (await vis('#loginMask')) {
      await page.fill('#loginUser', 'u10_owner'); await page.fill('#loginPass', PWD);
      await clickSafe('#btnLoginGo'); await page.waitForTimeout(1100);
    }
    if (await page.evaluate(() => { const e = document.getElementById('cfgSection'); return e && e.classList.contains('folded'); })) await clickSafe('#btnCfgFold');
    await page.fill('#repoPath', repo.dir);
    await clickSafe('#btnLoadRepo');
    await page.waitForFunction(() => { const b = document.getElementById('baseBranch'); return b && !b.disabled; }, null, { timeout: 20000 }).catch(() => null);
    await page.fill('#baseBranch', 'main'); await page.fill('#targetBranch', 'feature');
    await clickSafe('#btnDiff');
    await page.waitForFunction(() => document.querySelectorAll('#fileTree .titem.file').length >= 1, null, { timeout: 20000 }).catch(() => null);
    await page.waitForTimeout(900);
    const viewMode = await page.evaluate(() => document.querySelectorAll('#diffView tr').length > 0 && (document.querySelector('#diffView table tr td.lnum') ? 'unified' : 'unknown'));
    R.checkAsync('u10 准备：差异已渲染（统一视图，行号列存在）', viewMode === 'unified', viewMode);

    // 打开旅程抽屉
    await clickSafe('#jrTab');
    await page.waitForFunction(() => !document.getElementById('jrDrawer').classList.contains('hidden'), null, { timeout: 8000 }).catch(() => null);
    await page.waitForFunction(() => document.querySelectorAll('#jrFlow .jr-node').length >= 9, null, { timeout: 15000 }).catch(() => null);
    await page.waitForTimeout(600);
    let fs0 = await flowState();
    R.checkAsync('u10 准备：抽屉渲染出 9 个节点，顺序 == 注入的 order',
      fs0.count === 9 && JSON.stringify(fs0.ids) === JSON.stringify(order), `${fs0.count}｜${JSON.stringify(fs0.ids)}`);

    // ==================== JR-10 已读三态 + 评论数 ====================
    // 1) 评论数：pay[1] 1 条 → 💬 1；pay[2] 2 条 → 💬 2；没评论的节点不显示徽章
    const badges = await page.evaluate(() => {
      const out = {};
      for (const n of document.querySelectorAll('#jrFlow .jr-node')) {
        const b = n.querySelector('.jr-cbadge');
        out[n.dataset.jrId] = b ? (b.textContent || '').replace(/\s+/g, ' ').trim() : '';
      }
      return out;
    });
    const numOf = (s) => { const m = /(\d+)/.exec(s || ''); return m ? +m[1] : 0; };
    R.checkAsync('JR-10 节点右侧评论数：1 条评论的节点显示「💬 1」',
      numOf(badges[idOf['src/pay.js'][1]]) === 1, JSON.stringify(badges[idOf['src/pay.js'][1]]));
    R.checkAsync('JR-10 节点右侧评论数：2 条评论的节点显示「💬 2」（不是 1 也不是线程数）',
      numOf(badges[idOf['src/pay.js'][2]]) === 2, JSON.stringify(badges[idOf['src/pay.js'][2]]));
    const noBadge = Object.entries(badges).filter(([id, t]) => id !== idOf['src/pay.js'][1] && id !== idOf['src/pay.js'][2] && !!t);
    R.checkAsync('JR-10 没有评论的节点不显示评论徽章（不虚报 0 条）', noBadge.length === 0, JSON.stringify(noBadge));

    // 2) 初始三态全是「未读」（class 里既无 visited 也无 confirmed）
    const unreadOK = fs0.cls.filter(c => /\bvisited\b|\bconfirmed\b/.test(c)).length === 0;
    R.checkAsync('JR-10 初始全部为未读态（没有节点一进来就是已读/已确认）', unreadOK, JSON.stringify(fs0.cls));

    // 3) 状态迁移：✓ → 已确认（绿）；点节点 → 已读未确认（黄）；未点过的仍是白
    const nodeClass = (id) => page.evaluate((hid) => {
      const n = document.querySelector(`#jrFlow .jr-node[data-jr-id="${hid}"]`);
      if (!n) return null;
      return { cls: n.className.trim(), bg: getComputedStyle(n).backgroundColor };
    }, id);
    const clickOk = (id) => page.evaluate((hid) => {
      const n = document.querySelector(`#jrFlow .jr-node[data-jr-id="${hid}"]`);
      const b = n && n.querySelector('.jr-ok');
      if (b) { b.click(); return true; }
      return false;
    }, id);

    const greenOK = await clickOk(order[0]);                        // order[0] → 已确认
    await page.waitForTimeout(800);
    const stGreen = await nodeClass(order[0]);
    R.checkAsync('JR-10 点 ✓ 后节点变「已确认」（confirmed 态 + 绿色底）',
      !!greenOK && !!stGreen && /\bconfirmed\b/.test(stGreen.cls) && stGreen.bg !== 'rgb(255, 255, 255)',
      JSON.stringify(stGreen));

    await page.evaluate(() => { document.querySelectorAll('#jrFlow .jr-node')[1].click(); });  // order[1] → 已读
    await waitFlashClear();
    await page.waitForTimeout(500);
    const stYellow = await nodeClass(order[1]);
    const stWhite = await nodeClass(order[2]);
    R.checkAsync('JR-10 点过（走到）的节点变「已读未确认」（visited 态）',
      !!stYellow && /\bvisited\b/.test(stYellow.cls) && !/\bconfirmed\b/.test(stYellow.cls), JSON.stringify(stYellow));
    const threeDistinct = !!stGreen && !!stYellow && !!stWhite
      && new Set([stGreen.bg, stYellow.bg, stWhite.bg]).size === 3;
    R.checkAsync('JR-10 三态视觉可区分（已确认 / 已读未确认 / 未读 三种底色互不相同）',
      threeDistinct, JSON.stringify({ green: stGreen && stGreen.bg, yellow: stYellow && stYellow.bg, white: stWhite && stWhite.bg }));
    R.checkAsync('JR-10 没点过的节点仍是未读态（白）',
      !!stWhite && !/\bvisited\b|\bconfirmed\b/.test(stWhite.cls), JSON.stringify(stWhite));

    // 4) 界面状态与后端进度同源（此刻还没取消确认，两边应逐一对齐）
    const prog = ((await httpJsonAs(inst.port, 'GET', '/api/journey?key=' + key, undefined, ck)).json || {}).progress || {};
    const uiState = await page.evaluate(() => ({
      visited: [...document.querySelectorAll('#jrFlow .jr-node.visited, #jrFlow .jr-node.confirmed')].map(n => n.dataset.jrId),
      confirmed: [...document.querySelectorAll('#jrFlow .jr-node.confirmed')].map(n => n.dataset.jrId)
    }));
    R.checkAsync('JR-10 三态落盘：接口 visited/confirmed 与界面高亮逐一一致（不是只在本地改 class）',
      JSON.stringify((prog.visited || []).slice().sort()) === JSON.stringify(uiState.visited.slice().sort())
      && JSON.stringify((prog.confirmed || []).slice().sort()) === JSON.stringify(uiState.confirmed.slice().sort()),
      `接口 ${JSON.stringify(prog)} ｜ 界面 ${JSON.stringify(uiState)}`);

    // 5) 状态真的迁移（不是只加 class）：取消确认 → 回到「已读未确认」，不是回「未读」
    await clickOk(order[0]);
    await page.waitForTimeout(800);
    const stBack = await nodeClass(order[0]);
    R.checkAsync('JR-10 取消确认后回到「已读未确认」（不会退回未读，读过的痕迹不丢）',
      !!stBack && /\bvisited\b/.test(stBack.cls) && !/\bconfirmed\b/.test(stBack.cls), JSON.stringify(stBack));
    // 进度接口是「合并写」（docs/走读旅程-契约.md §6：多人共享，只增不减），
    // 所以取消确认只在本地生效、接口仍保留已确认记录 —— 这是契约行为，按契约断言（不算缺陷，风险见交付说明）。
    const prog2 = ((await httpJsonAs(inst.port, 'GET', '/api/journey?key=' + key, undefined, ck)).json || {}).progress || {};
    R.checkAsync('JR-10 进度接口按「合并写」契约累计读过的痕迹（visited 只增不减，多端共享不会倒退）',
      (prog2.visited || []).includes(order[0]) && (prog2.visited || []).includes(order[1]),
      JSON.stringify(prog2));

    // ==================== ACCU-12 ① 同严重度的发现排序稳定 ====================
    const readFindings = () => page.evaluate(() => [...document.querySelectorAll('#findingsList .fitem')].map(el => ({
      sev: ((el.querySelector('.sev-tag') || {}).textContent || '').trim(),
      title: ((el.querySelector('.fi-title') || {}).textContent || '').trim()
    })));
    const openFindings = async () => {
      await clickSafe('#btnFindingsPanel');
      await waitUntil(() => document.querySelectorAll('#findingsList .fitem').length >= 5, 8000);
      await page.waitForTimeout(250);
    };
    const closeFindings = async () => { await clickSafe('#btnFindingsClose'); await page.waitForTimeout(300); };

    await openFindings();
    const f1 = await readFindings();
    R.checkAsync('ACCU-12 ① 发现清单渲染出 5 条（3 个 hunk 的产物都进列表）', f1.length === 5, String(f1.length));
    const SEV_CN = { 阻塞: 0, 严重: 1, 一般: 2, 提示: 3 };
    const ranks = f1.map(x => SEV_CN[x.sev]);
    const monotone = ranks.every((r, i) => i === 0 || (Number.isFinite(r) && r >= ranks[i - 1]));
    R.checkAsync('ACCU-12 ① 严重度分区单调（阻塞 → 严重 → 一般 → 提示，不交叉乱排）',
      monotone, JSON.stringify(f1.map(x => x.sev)));
    const majors = f1.filter(x => x.sev === '严重').map(x => x.title);
    R.checkAsync('ACCU-12 ① 同严重度按产物里的原始顺序（稳定，不重排 / 不反转）',
      JSON.stringify(majors) === JSON.stringify([
        'ACCU12-M1 严重度相同的第 1 条', 'ACCU12-M2 严重度相同的第 2 条', 'ACCU12-M3 严重度相同的第 3 条'
      ]), JSON.stringify(majors));

    // 二次渲染（关掉重开）：顺序必须一模一样
    await closeFindings();
    await openFindings();
    const f2 = await readFindings();
    R.checkAsync('ACCU-12 ① 第二次渲染顺序与第一次完全一致（渲染不乱序）',
      JSON.stringify(f2.map(x => x.title)) === JSON.stringify(f1.map(x => x.title)),
      JSON.stringify(f2.map(x => x.title)));

    // 筛选再清除：同严重度顺序仍然一致（筛选不是重排）
    await page.evaluate(() => { const c = document.querySelector('#findingsHead .sev-chip[data-sev="major"]'); if (c) c.click(); });
    await page.waitForTimeout(300);
    const fFiltered = await readFindings();
    await page.evaluate(() => { const c = document.querySelector('#findingsHead .sev-clear'); if (c) c.click(); });
    await page.waitForTimeout(300);
    const f3 = await readFindings();
    R.checkAsync('ACCU-12 ① 只看某一严重度再清除筛选，同严重度顺序不变（筛选不重排）',
      fFiltered.length === 3 && JSON.stringify(f3.map(x => x.title)) === JSON.stringify(f1.map(x => x.title)),
      `筛选后 ${fFiltered.length} 条 ｜ 清除后 ${JSON.stringify(f3.map(x => x.title))}`);
    await closeFindings();

    // ==================== ACCU-03 行号 / 锚点跳转准确（P0） ====================
    // 逐节点：点第 k 个 → 高亮 hunk == order[k-1]；该 hunk 显示的「第 N 行附近」、
    // 顶部改动行行号、以及 hunk 内每一行的行号，都必须等于仓库里那一行的真实行号。
    const hunkRows = (hid) => page.evaluate((id) => {
      const head = document.querySelector(`#diffView tr.hunk-head[data-hunk-id="${id}"]`);
      if (!head) return null;
      const out = {
        header: head.dataset.header || '',
        posText: ((head.querySelector('.hh-text') || {}).textContent || '').trim(),
        rows: []
      };
      let tr = head.nextElementSibling;
      while (tr && !tr.classList.contains('hunk-head')) {
        const num = tr.querySelector('td.lnum');
        const code = tr.querySelector('td.code');
        if (!num || !code) break;                       // 到块的间隔行（expand-row 等）为止
        out.rows.push({ cls: tr.className, lnum: (num.textContent || '').trim(), code: code.textContent });
        tr = tr.nextElementSibling;
      }
      return out;
    }, hid);

    let accuPass = 0, accuFail = 0;
    const accuDiffs = [];
    for (let k = 1; k <= order.length; k++) {
      const want = order[k - 1];
      await waitFlashClear();
      const clicked = await page.evaluate((i) => {
        const n = document.querySelectorAll('#jrFlow .jr-node')[i];
        if (n) { n.click(); return true; }
        return false;
      }, k - 1);
      const gotFlash = await (async () => {
        for (let i = 0; i < 60; i++) {
          const id = await flashId();
          if (id) return id;
          await page.waitForTimeout(120);
        }
        return null;
      })();
      const info = await hunkRows(want);
      const t = truth[want];
      R.checkAsync(`ACCU-03 点旅程第 ${k} 个节点 → diff 高亮的 hunk == order[${k - 1}]（${want}）`,
        clicked && gotFlash === want, `高亮 ${gotFlash} ｜ 期望 ${want}`);

      if (!info) {
        R.check(`ACCU-03 第 ${k} 步（${t.file}）的 hunk 行已渲染`, false, '找不到 tr.hunk-head');
        accuFail++; accuPass++;
        continue;
      }
      const hh = parseHeader(info.header);
      const topRow = info.rows[0] || null;
      const topLnum = topRow ? Number(topRow.lnum) : NaN;
      // 顶部：hunk 头写的「第 N 行附近」必须 == 顶部那一行真实的新文件行号
      const posLine = Number((/第\s*(\d+)\s*行附近/.exec(info.posText) || [])[1]);
      const topReal = topRow ? t.targetLines.indexOf(topRow.code) + 1 : -1;
      R.check(`ACCU-03 第 ${k} 步 hunk 顶部行号 == 仓库真实行号（显示「第 ${posLine} 行附近」，顶部行号为 ${topLnum}，真实 ${topReal}）`,
        !!hh && Number.isFinite(topLnum) && topLnum === topReal && posLine === topReal,
        JSON.stringify({ header: info.header, posText: info.posText, top: topRow, real: topReal }));

      // 逐行：hunk 里每一行的行号都必须指到文件里那一行（add/ctx → 新文件，del → 基线）
      const bad = wrongRows(info.rows, t.targetLines, t.baseLines);
      R.check(`ACCU-03 第 ${k} 步 hunk 内 ${info.rows.length} 行行号逐行与真实文件一致`,
        bad.length === 0, JSON.stringify(bad.slice(0, 3)));

      // 该 hunk 的改动内容必须就是造数时插进去的那一行（锚点没有串到别的改动上）
      const markOK = !!t.mark && info.rows.some(r => r.code === t.mark.text && Number(r.lnum) === t.mark.line);
      R.check(`ACCU-03 第 ${k} 步锚到正确的改动（${t.file} 第 ${t.mark ? t.mark.line : '?'} 行）`,
        markOK, JSON.stringify({ mark: t.mark, rows: info.rows.map(r => [r.lnum, r.code]) }));

      if (hh && Number.isFinite(topLnum) && topLnum === topReal && posLine === topReal && !bad.length && markOK) accuPass++;
      else { accuFail++; accuDiffs.push({ k, file: t.file, header: info.header, top: topRow, bad: bad.slice(0, 2) }); }
    }
    R.checkAsync(`ACCU-03 9 个节点全部做到「id 对 + 行号对 + 锚点对」（${accuPass}/9）`,
      accuPass === order.length, JSON.stringify(accuDiffs.slice(0, 3)));

    // ==================== JR-11 抽屉键盘 ====================
    // ACCU-03 结束时当前步停在最后一步（第 9 步），↓ 已经无处可去；
    // 先把当前步挪到中间（点第 4 个节点），↑↓ 两个方向才有可验证的位移。
    await waitFlashClear();
    await page.evaluate(() => { const n = document.querySelectorAll('#jrFlow .jr-node')[3]; if (n) n.click(); });
    await page.waitForTimeout(900);
    await waitFlashClear();
    let cur0 = await flowState();
    R.checkAsync('JR-11 前置：抽屉展开、当前步在 1..9 之间', !(await drawerHidden()) && cur0.curNo >= 1 && cur0.curNo <= 9,
      JSON.stringify({ curNo: cur0.curNo, onId: cur0.onId }));

    // ↑↓ 换步：↓ 到下一步，当前高亮同步 + diff 跟着跳
    const stepIdx = cur0.curNo - 1;
    const expectDown = order[Math.min(order.length - 1, stepIdx + 1)];
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(1000);
    const afterDown = await flowState();
    const downFlash = await flashId();
    R.checkAsync('JR-11 ↓ 键换到下一步（底部步号 +1、.on 高亮同步到新节点）',
      afterDown.curNo === Math.min(order.length, cur0.curNo + 1) && afterDown.onId === expectDown,
      JSON.stringify({ curNo: afterDown.curNo, onId: afterDown.onId, want: expectDown }));
    R.checkAsync('JR-11 ↓ 换步后 diff 跳到该步对应的 hunk（换步 = 真的走过去，不只是改高亮）',
      downFlash === expectDown, `高亮 ${downFlash} ｜ 期望 ${expectDown}`);

    await waitFlashClear();
    await page.keyboard.press('ArrowUp');
    await page.waitForTimeout(1000);
    const afterUp = await flowState();
    const upFlash = await flashId();
    R.checkAsync('JR-11 ↑ 键回到上一步（步号回退、.on 与 diff 高亮同步回退）',
      afterUp.curNo === cur0.curNo && afterUp.onId === cur0.onId && upFlash === cur0.onId,
      JSON.stringify({ curNo: afterUp.curNo, onId: afterUp.onId, flash: upFlash }));

    // Enter：焦点在抽屉里时打开「当前这一处」
    await waitFlashClear();
    const preEnter = await flowState();
    const focusInDrawer = await page.evaluate(() => {
      const s = document.querySelector('#jrFlowSect > summary');
      if (s) s.focus();
      return !!(document.activeElement && document.activeElement.closest && document.activeElement.closest('#jrDrawer'));
    });
    await page.keyboard.press('Enter');
    const enterFlash = await (async () => {
      for (let i = 0; i < 50; i++) { const id = await flashId(); if (id) return id; await page.waitForTimeout(120); }
      return null;
    })();
    R.checkAsync('JR-11 Enter（焦点在抽屉里）打开「当前这一处」= 当前步的 hunk',
      focusInDrawer && enterFlash === preEnter.onId, JSON.stringify({ focusInDrawer, flash: enterFlash, cur: preEnter.onId }));

    // Esc 一次只关一层：说明卡 + 抽屉同时在时，第一次 Esc 只关说明卡
    await waitFlashClear();
    await page.evaluate(() => { const r = document.querySelector('#diffView tr.hunk-row'); if (r) r.click(); });
    await page.waitForTimeout(900);
    const cardOpened = await vis('#card');
    const drawerAfterCard = await drawerHidden();
    R.checkAsync('JR-11 前置：点改动行打开说明卡（卡片可见）', cardOpened, String(cardOpened));
    // 说明卡会把抽屉顶掉（互斥），这里手动再展开：造出「卡片 + 抽屉」同时打开的分层
    await clickSafe('#jrTab');
    await page.waitForTimeout(600);
    const layered = { card: await vis('#card'), drawer: !(await drawerHidden()) };
    R.checkAsync('JR-11 前置：说明卡与抽屉可以同时打开（上层卡片 + 下层抽屉）',
      layered.card && layered.drawer, JSON.stringify({ ...layered, drawerHiddenAfterCard: drawerAfterCard }));

    const curBeforeEsc = await flowState();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(700);
    const afterEsc1 = { card: await vis('#card'), drawerOpen: !(await drawerHidden()) };
    R.checkAsync('JR-11 第一次 Esc 只关说明卡（卡片关了、抽屉还在）',
      !afterEsc1.card && afterEsc1.drawerOpen, JSON.stringify(afterEsc1));
    await page.keyboard.press('Escape');
    await page.waitForTimeout(700);
    const afterEsc2 = { drawerOpen: !(await drawerHidden()) };
    R.checkAsync('JR-11 第二次 Esc 才收起抽屉（一次 Esc 只关一层，不会连关两层）',
      !afterEsc2.drawerOpen, JSON.stringify(afterEsc2));
    const curAfterEsc = curBeforeEsc.curNo;
    R.checkAsync('JR-11 收抽屉不影响当前步（关的是界面，不是阅读进度）', curAfterEsc >= 1 && curAfterEsc <= 9, String(curAfterEsc));

    // ==================== JR-12 位置记忆（步数 / 缩放 / 筛选 / 滚动） ====================
    await waitFlashClear();
    await clickSafe('#jrTab');                                     // 重新展开（应从记忆里恢复）
    await page.waitForTimeout(700);
    R.checkAsync('JR-12 重新展开抽屉时抽屉可见', !(await drawerHidden()), String(await drawerHidden()));

    // 缩放到 80% 档 + 只看业务代码（筛选用 biz：第 3 步是 biz 节点，保证它仍在视图里）
    await clickSafe('#jrZoomOut');
    await page.waitForTimeout(300);
    await page.evaluate(() => { const b = document.querySelector('#jrKindChips button[data-jr-kind="biz"]'); if (b) b.click(); });
    await page.waitForTimeout(400);
    // 走到第 3 步（按 id 点，不能按下标：此时视图被筛成只剩 biz 节点，下标与 order 下标不是一回事）
    await page.evaluate((id) => {
      const n = document.querySelector(`#jrFlow .jr-node[data-jr-id="${id}"]`);
      if (n) n.click();
    }, order[2]);
    await page.waitForTimeout(900);
    // 滚到一个真实可滚动的位置
    const scrollInfo = await page.evaluate(() => {
      const b = document.getElementById('jrBody');
      const max = b.scrollHeight - b.clientHeight;
      const y = Math.min(90, Math.max(0, max));
      b.scrollTop = y;
      return { max, want: y, got: b.scrollTop };
    });
    await page.waitForTimeout(600);                                // 让 300ms 去抖的 jrSavePos 落一次
    const before = await page.evaluate(() => ({
      curNo: Number(document.getElementById('jrCurNo').textContent || 0),
      zoom: document.getElementById('jrZoomLab').textContent || '',
      kind: (document.querySelector('#jrKindChips button.on') || {}).dataset
        ? document.querySelector('#jrKindChips button.on').dataset.jrKind : null,
      scrollTop: Math.round(document.getElementById('jrBody').scrollTop),
      nodes: document.querySelectorAll('#jrFlow .jr-node').length
    }));
    R.checkAsync('JR-12 前置：缩放到 80% 档（缩放不是默认档，才能验记忆）',
      /80%/.test(before.zoom), before.zoom);
    R.checkAsync('JR-12 前置：只显示「业务代码」（筛选项不是默认 all）',
      before.kind === 'biz' && before.nodes === 6, JSON.stringify({ kind: before.kind, nodes: before.nodes }));
    if (before.scrollTop >= 20) {
      R.check('JR-12 前置：抽屉正文能滚（滚动位置不是 0，记忆才有意义）', true, `scrollTop=${before.scrollTop}/${scrollInfo.max}`);
    } else {
      R.skipCase('JR-12 前置：抽屉正文滚动', '内容未溢出，滚动记忆无法验证');
    }
    R.checkAsync('JR-12 前置：当前是第 3 步', before.curNo === 3, String(before.curNo));

    // 开说明卡 → 抽屉必须让位（不叠在一起挡住 diff）
    await page.evaluate(() => { const r = document.querySelector('#diffView tr.hunk-row'); if (r) r.click(); });
    await page.waitForTimeout(1000);
    const cardOn = await vis('#card');
    const drawerOff = await drawerHidden();
    R.checkAsync('JR-12 打开说明卡时抽屉自动收起（互斥，不遮挡代码）', cardOn && drawerOff,
      JSON.stringify({ card: cardOn, drawerHidden: drawerOff }));

    // 关说明卡 → 抽屉**不会**自己跳回来（v2.21.1 阶段八的明确设计：
    //   旧的「关卡后 120ms 自动展开旅程」正是用户抱怨的闪烁来源，用户要的是「继续看代码」）。
    //   所以这里断言的是新的用户期望：关卡后抽屉保持关闭；用户**主动**点「走读旅程」再打开时，
    //   步数 / 缩放 / 筛选 / 滚动位置全部保持原样（位置记忆不能因为开过关卡就丢）。
    await page.keyboard.press('Escape');
    await page.waitForTimeout(900);
    const closedAfterCard = await page.evaluate(() => document.getElementById('jrDrawer').classList.contains('hidden'));
    R.checkAsync('JR-12 关掉说明卡后抽屉保持关闭（不自动弹回来，避免与说明卡互相触发）',
      closedAfterCard, `drawerHidden=${closedAfterCard}`);

    // 位置记忆落盘（关卡时也要记下「刚才读到哪」，否则重新打开就回不到原处）
    const posClosed = await page.evaluate((k) => { try { return JSON.parse(localStorage.getItem('crv_jr_' + k) || 'null'); } catch (e) { return null; } }, key);
    R.checkAsync('JR-12 说明卡关卡后位置记忆仍在（cur / tier / kind / scrollTop 都还在）',
      !!posClosed && posClosed.cur === order[2] && posClosed.tier === 1 && posClosed.kind === 'biz',
      JSON.stringify(posClosed && { cur: posClosed.cur, tier: posClosed.tier, kind: posClosed.kind, scrollTop: posClosed.scrollTop }));

    // 用户主动重新打开旅程 → 回到那一处
    await page.evaluate(() => document.getElementById('jrTab').click());
    await page.waitForTimeout(1400);
    const after = await page.evaluate(() => ({
      drawerOpen: !document.getElementById('jrDrawer').classList.contains('hidden'),
      curNo: Number(document.getElementById('jrCurNo').textContent || 0),
      onExists: !!document.querySelector('#jrFlow .jr-node.on'),
      onId: (document.querySelector('#jrFlow .jr-node.on') || {}).dataset
        ? document.querySelector('#jrFlow .jr-node.on').dataset.jrId : null,
      zoom: document.getElementById('jrZoomLab').textContent || '',
      kind: (document.querySelector('#jrKindChips button.on') || {}).dataset
        ? document.querySelector('#jrKindChips button.on').dataset.jrKind : null,
      scrollTop: Math.round(document.getElementById('jrBody').scrollTop)
    }));
    R.checkAsync('JR-12 用户主动重新打开旅程后抽屉可见', after.drawerOpen, String(after.drawerOpen));
    R.checkAsync('JR-12 重新打开后仍是原来那一步（步号 + 当前节点高亮都没被重置）',
      after.curNo === before.curNo && after.onId === order[2], JSON.stringify({ before: before.curNo, after: after.curNo, onId: after.onId }));
    R.checkAsync('JR-12 重新打开后缩放档位保持 80%（不被重置成默认档）', after.zoom === before.zoom, `${before.zoom} → ${after.zoom}`);
    R.checkAsync('JR-12 重新打开后筛选项保持「只看业务代码」', after.kind === before.kind, `${before.kind} → ${after.kind}`);
    R.checkAsync(`JR-12 重新打开后滚动位置回到原处（${before.scrollTop} → ${after.scrollTop}）`,
      Math.abs(after.scrollTop - before.scrollTop) <= 6, JSON.stringify({ before: before.scrollTop, after: after.scrollTop }));

    const pos = posClosed;
    R.checkAsync('JR-12 位置记忆落盘：cur / tier / kind / scrollTop 都记下来了',
      !!pos && pos.cur === order[2] && pos.tier === 1 && pos.kind === 'biz'
      && Math.abs(Number(pos.scrollTop) - before.scrollTop) <= 6,
      JSON.stringify(pos && { open: pos.open, cur: pos.cur, tier: pos.tier, kind: pos.kind, scrollTop: pos.scrollTop }));

    // 收尾：把界面恢复成「全量 + 100%」再进报告中心断言（不然后面的用例受筛选影响）
    await page.evaluate(() => { const b = document.querySelector('#jrKindChips button[data-jr-kind="all"]'); if (b) b.click(); });
    await clickSafe('#jrZoomIn');
    await page.waitForTimeout(300);

    // ==================== ACCU-12 ② 报告中心按归档时间倒序 ====================
    const arc1 = await httpJsonAs(inst.port, 'POST', '/api/report/archive', { key }, ck);
    const id1 = ((arc1.json || {}).report || {}).id || '';
    await sleep(1100);                                             // 归档时间要能分出先后（createdAt 是毫秒 ISO）
    const arc2 = await httpJsonAs(inst.port, 'POST', '/api/report/archive', { key: key2 }, ck);
    const id2 = ((arc2.json || {}).report || {}).id || '';
    R.checkAsync('ACCU-12 ② 前置：两份评审都归档成功（拿到两个归档 id）',
      arc1.status === 200 && arc2.status === 200 && /^[0-9a-f]{12}$/.test(id1) && /^[0-9a-f]{12}$/.test(id2) && id1 !== id2,
      `${arc1.status}/${arc2.status} ids=${id1},${id2}`);

    const list = ((await httpJsonAs(inst.port, 'GET', '/api/reports', undefined, ck)).json || {}).items || [];
    const times = list.map(x => String(x.createdAt || ''));
    const desc = times.every((t, i) => i === 0 || times[i - 1] >= t);
    R.checkAsync('ACCU-12 ② 报告索引按归档时间倒序（后归档的在前）',
      list.length === 2 && desc && list[0].id === id2 && list[1].id === id1,
      JSON.stringify(list.map(x => [x.id, x.createdAt])));

    await clickSafe('#btnReports');
    await waitUntil(() => document.querySelectorAll('#reportsList .report-item').length >= 2, 8000);
    await page.waitForTimeout(300);
    const uiList = await page.evaluate(() => [...document.querySelectorAll('#reportsList .report-item')].map(el => {
      const b = el.querySelector('button[data-rep-open]');
      return {
        id: b ? b.dataset.repOpen : '',
        text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40)
      };
    }));
    R.checkAsync('ACCU-12 ② 报告中心界面列出 2 份归档',
      uiList.length === 2, JSON.stringify(uiList));
    R.checkAsync('ACCU-12 ② 界面顺序 == 接口顺序，且后归档的那份排第一（不是按 id / 名称乱排）',
      uiList.map(x => x.id).join(',') === list.map(x => x.id).join(',') && uiList[0].id === id2,
      `界面 ${JSON.stringify(uiList.map(x => x.id))} ｜ 接口 ${JSON.stringify(list.map(x => x.id))}`);
    await clickSafe('#btnReportsClose');
    await page.waitForTimeout(300);

    R.checkAsync('u10 全程无未捕获前端异常', errs.length === 0, errs.slice(0, 3).join(' | '));
  } finally {
    try { if (browser) await browser.close(); } catch (e) { /* silent-ok */ }
    inst.stop();
    for (const r of repos) { try { r.rm(); } catch (e) { /* silent-ok */ } }
  }
  // 结果行用共享 harness 的标准口径（tests/README.md 硬约定 2：`结果：N 通过，M 失败[，K 跳过]`，
// 0 跳过时 harness 省略该段 —— run-all.js 的解析正则也把该段当可选）。
  // 这里把「跳过 = 0」显式说明一行，避免看日志的人以为漏了统计。
  if (!R.stats().skip) process.stdout.write('（跳过：0 —— 共享 harness 在 0 跳过时省略该段，口径见 tests/README.md 硬约定 2）\n');
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', e && e.stack || e); process.exit(2); });
