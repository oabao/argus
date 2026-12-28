// tests/ui/u3-history.js —— 历史记录：两条历史来回切、不许串（隔离实例 · 可反复跑）
//
// 为什么要这个文件：`app/test/ui_history.js` 是历史记录唯一的浏览器用例，但它挂在
// tests/run-all.js 的 MANUAL 名单里（要外部已跑好的 BASE + REPO_A/REPO_B 环境变量），
// 发版时从来没跑过 → 「历史记录」这块长期是**假绿**。本文件自建隔离实例 + 自建两个临时
// git 仓库，`node tests/ui/u3-history.js` 一条命令即可反复跑。
//
// 覆盖（对照 tests/coverage.json）：
//   ACC-05 历史记录恢复：仓库 / 分支 / 产物 —— 本轮扩到「两条历史来回切不串」
//   ACC-09 历史恢复 git 来源：目录被删 → 重新拉取（失败时必须给可行动提示，不许静默）
//   UI-09  空状态不塌 —— 本文件补「历史记录空态」这一支
//
// 关键设计（后人不许再按旧口径改）：
//   ① 产物注入走「直接写 data/reviews/<key>.json + 再 POST /api/diff 让服务端重算 stats」，
//      不依赖真实模型 / 外网。注入条目的契约字段是 { file, body, via }（explainer 落盘形状，
//      app.js renderCardBody 直接 body.split('\n')），写成 { t, why } 会让说明卡抛 undefined.split。
//   ② meta 里**故意不放 diffFingerprint / diffIds** —— staleInfo() 只有拿到指纹才判
//      changed=true，否则 loadDiff 后会弹「代码有更新」遮罩把后续点击全挡住（曾整段假红）。
//   ③ 断言一律 `await R.checkAsync(...)`；**禁止 `await R.check(...)`**（同步 check 会把
//      async 断言记成通过 = 假绿）。
//   ④ 8799 是有人在用的常驻实例，绝不 pkill / 重启；这里只用 H.startInstance() 自建实例。
//
// 选择器地图（维护用，对应 app/public/index.html + app/public/app.js）：
//   #btnHistory              顶栏「历史记录」按钮（app.js:828 openHistory）
//   #histMask / #histList    历史弹窗遮罩 / 列表容器（index.html:359-368）
//   #btnHistClose            弹窗「关闭」按钮
//   .hist-item[data-idx]     单条历史；.disabled = 不可恢复（app.js:875）
//   .hist-repo               仓库名（title 是完整路径）；.hist-branch = 「base → target」
//   .hist-time               fmtTime(openedAt) → 「MM-DD HH:MM」
//   .hist-sub 里的 .hist-badge  第一条 = 「covered/hunks 处有说明」；.hist-badge.warn = 目录不存在
//   .src-badge(.git/.local)  来源徽章
//   #repoPath #baseBranch #targetBranch  配置区输入框（恢复后要回填）
//   #fileTree .titem.file[data-path] + .cnt（「已说明/该文件改动数」）
//   #diffView .file-block[data-path] / tr[data-hunk-id]（懒加载：先点 #btnLoadAll）
//   #reviewMeta              评审栏「产物：… · 已覆盖 n/M 处」
//   #cfgMsg                  配置区报错/提示条
//   #card / #cardBody        说明卡（点 tr[data-hunk-id] 打开，正文来自 store.hunks[id].body）
//   #btnLoadAll              一次加载全部差异（hunk 行才会真的渲染出来）
//
// 用法：NODE_PATH=<node_modules 所在目录> node tests/ui/u3-history.js
'use strict';
const fs = require('fs');
const path = require('path');

const H = require('../lib/harness');

let chromium;
try {
  ({ chromium } = require('playwright-core'));
} catch (e) {
  console.error('缺少 playwright-core（' + e.message + '）\n提示：NODE_PATH=<node_modules 所在目录> node tests/ui/u3-history.js');
  process.exit(2);
}

const EXE = process.env.CHROME_PATH ||
  '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';

const R = H.createRunner('u3 历史记录（两条历史来回切不串 · 隔离实例）');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---------- 两个刻意做得不一样的仓库（文件名 / 改动数 / 有说明的条数全不同） ----------
function fileBody(tag, lines, changed) {
  const out = [];
  for (let i = 0; i < lines; i++) out.push('const l' + i + ' = ' + (changed.indexOf(i) >= 0 ? 2 : 1) + '; // ' + tag + ' ' + i);
  return out.join('\n') + '\n';
}
// A：3 个文件 / 5 处改动（a1 三处相隔 16 行 → 三个独立 hunk）
const A_BASE = {
  'a1.js': fileBody('a1', 40, []),
  'a2.js': fileBody('a2', 30, []),
  'a3.js': fileBody('a3', 20, [])
};
const A_CHANGE = {
  'a1.js': fileBody('a1', 40, [3, 19, 35]),
  'a2.js': fileBody('a2', 30, [7]),
  'a3.js': fileBody('a3', 20, [5])
};
// B：2 个文件 / 3 处改动
const B_BASE = {
  'b1.js': fileBody('b1', 40, []),
  'b2.js': fileBody('b2', 20, [])
};
const B_CHANGE = {
  'b1.js': fileBody('b1', 40, [4, 24]),
  'b2.js': fileBody('b2', 20, [9])
};

const MARK = 'U3MARK';           // 注入正文里的可检索标记（证明「打开的是这条记录的产物」）

// ---------- 页面小工具 ----------
async function openHistory(page) {
  await page.evaluate(() => document.getElementById('btnHistory').click());
  await page.waitForFunction(() => {
    const l = document.getElementById('histList');
    if (!l) return false;
    // v2.20（T06）：弹窗改名「任务记录」，空态文案随之改成「还没有任务记录」——两种叫法都接受
    return !!l.querySelector('.hist-item') || /还没有(历史|任务)记录|读取失败/.test(l.textContent || '');
  }, null, { timeout: 15000 });
  await sleep(200);
}

function histItems(page) {
  return page.evaluate(() => [...document.querySelectorAll('#histList .hist-item')].map((el) => {
    const txt = (s) => {
      const n = el.querySelector(s);
      return n ? (n.textContent || '').replace(/\s+/g, ' ').trim() : '';
    };
    const repoEl = el.querySelector('.hist-repo');
    return {
      idx: el.dataset.idx,
      disabled: el.classList.contains('disabled'),
      repo: txt('.hist-repo'),
      repoTitle: repoEl ? (repoEl.getAttribute('title') || '') : '',
      branch: txt('.hist-branch'),
      time: txt('.hist-time'),
      sub: txt('.hist-sub'),
      cover: txt('.hist-badge'),
      warns: [...el.querySelectorAll('.hist-badge.warn')].map(b => (b.textContent || '').trim()),
      src: txt('.src-badge'),
      full: (el.textContent || '').replace(/\s+/g, ' ').trim()
    };
  }));
}

function readScene(page) {
  return page.evaluate(() => {
    const rows = [...document.querySelectorAll('#fileTree .titem.file')];
    const cnts = rows.map(e => (e.querySelector('.cnt') || {}).textContent || '');
    const ids = [...new Set([...document.querySelectorAll('#diffView tr[data-hunk-id]')].map(t => t.dataset.hunkId))];
    return {
      repo: document.getElementById('repoPath').value,
      base: document.getElementById('baseBranch').value,
      target: document.getElementById('targetBranch').value,
      files: rows.map(e => e.dataset.path),
      cnts,
      denSum: cnts.reduce((s, c) => s + Number(String(c).split('/')[1] || 0), 0),
      hitSum: cnts.reduce((s, c) => s + Number(String(c).split('/')[0] || 0), 0),
      blocks: [...document.querySelectorAll('#diffView .file-block')].map(b => b.dataset.path),
      hunkIds: ids,
      hunkN: ids.length,
      meta: (document.getElementById('reviewMeta').textContent || '').replace(/\s+/g, ' ').trim(),
      cfg: (document.getElementById('cfgMsg').textContent || '').replace(/\s+/g, ' ').trim(),
      histOpen: !document.getElementById('histMask').classList.contains('hidden'),
      cardOpen: !document.getElementById('card').classList.contains('hidden'),
      cardBody: (document.getElementById('cardBody').textContent || '').replace(/\s+/g, ' ').trim(),
      saved: (() => {
        try { return JSON.parse(localStorage.getItem('dw_state') || 'null'); } catch (e) { return null; }
      })()
    };
  });
}

// 点历史项（按仓库名定位；用页面内 click，避免 Playwright「先定位再点」撞上 DOM 重建）
function clickHistByRepo(page, repoName) {
  return page.evaluate((name) => {
    const el = [...document.querySelectorAll('#histList .hist-item')]
      .find(x => { const r = x.querySelector('.hist-repo'); return r && r.textContent.trim() === name; });
    if (!el) return false;
    el.click();
    return true;
  }, repoName);
}

// 等恢复完成：仓库路径回填 + 文件树出现「只有这个仓库才有的文件」
// 返回 false（而不是抛异常）—— 让后面的断言逐条变红，比整段「用例未抛异常」一条红更好定位
async function waitScene(page, repoDir, mustHave, timeoutMs) {
  try {
    await page.waitForFunction((a) => {
      if (document.getElementById('repoPath').value !== a.repo) return false;
      const paths = [...document.querySelectorAll('#fileTree .titem.file')].map(e => e.dataset.path);
      return a.must.every(p => paths.indexOf(p) >= 0);
    }, { repo: repoDir, must: mustHave }, { timeout: timeoutMs || 12000 });
    await sleep(400);
    return true;
  } catch (e) {
    return false;
  }
}

// hunk 行是懒加载的：先「全部加载」，否则数出来的 hunk 数恒为 0（假红）
async function loadAllHunks(page, total) {
  for (let attempt = 0; attempt < 3; attempt++) {
    await page.evaluate(() => { const b = document.getElementById('btnLoadAll'); if (b && !b.disabled) b.click(); });
    try {
      await page.waitForFunction((n) => new Set([...document.querySelectorAll('#diffView tr[data-hunk-id]')]
        .map(t => t.dataset.hunkId)).size >= n, total, { timeout: 5000 });
      return true;
    } catch (e) { /* 还没加载完，再点一次 */ }
  }
  return false;
}

const covOf = (meta) => {
  const m = /已覆盖\s*(\d+)\/(\d+)\s*处/.exec(meta || '');
  return m ? { n: Number(m[1]), total: Number(m[2]), raw: m[0] } : null;
};

(async () => {
  R.begin();
  let inst = null, browser = null, repoA = null, repoB = null;
  try {
    inst = await H.startInstance({ config: 'auth:\n  enabled: false' });
    const dataDir = path.join(inst.dir, 'data');
    const reviewsDir = path.join(dataDir, 'reviews');

    browser = await chromium.launch({ headless: true, executablePath: EXE });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(20000);
    const errs = [];
    page.on('pageerror', e => errs.push('pageerror: ' + e.message));
    page.on('console', m => {
      const t = m.text();
      // 404 是「没有产物/没有旅程」这类正常空态探测，不算前端错误
      if (m.type() === 'error' && !/status of 404/.test(t)) errs.push('console: ' + t.slice(0, 160));
    });

    await page.goto(inst.url + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(400);
    await page.evaluate(() => localStorage.clear());
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(700);

    // ================= 0. 空态（UI-09：历史记录空态不许塌） =================
    await openHistory(page);
    const empty = await page.evaluate(() => {
      const list = document.getElementById('histList');
      const modal = document.querySelector('#histMask .modal');
      const r = modal ? modal.getBoundingClientRect() : null;
      return {
        text: (list.textContent || '').replace(/\s+/g, ' ').trim(),
        items: list.querySelectorAll('.hist-item').length,
        hasEmptyClass: !!list.querySelector('.empty'),
        open: !document.getElementById('histMask').classList.contains('hidden'),
        w: r ? Math.round(r.width) : 0,
        h: r ? Math.round(r.height) : 0
      };
    });
    await R.checkAsync('空态：还没有评审时，历史弹窗给出空态文案（不是空白也不是「读取中…」）',
      empty.hasEmptyClass && /还没有(历史|任务)记录/.test(empty.text) && !/读取中/.test(empty.text), JSON.stringify(empty));
    await R.checkAsync('空态：提示里说明「怎么才会出现历史记录」（可行动）',
      /加载仓库|查看差异/.test(empty.text), empty.text);
    await R.checkAsync('空态：弹窗本身没塌（宽 ' + empty.w + ' × 高 ' + empty.h + '）',
      empty.open && empty.w >= 300 && empty.h >= 100, JSON.stringify(empty));
    await page.evaluate(() => document.getElementById('btnHistClose').click());
    await page.waitForTimeout(200);

    // ================= 1. 造两条完全不同的评审（接口层，不依赖模型/外网） =================
    repoA = H.makeRepo(A_BASE, { change: { files: A_CHANGE } });
    repoB = H.makeRepo(B_BASE, { change: { files: B_CHANGE } });
    const nameA = path.basename(repoA.dir);
    const nameB = path.basename(repoB.dir);
    await R.checkAsync('两个临时仓库的目录名不同（历史条目能靠仓库名区分）', nameA !== nameB, nameA + ' / ' + nameB);

    async function openReview(repo, coverFirstN, marker) {
      const d = await inst.api('POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature', full: true });
      if (!d.json || !d.json.key) throw new Error('/api/diff 没返回 key：' + JSON.stringify(d.json).slice(0, 200));
      const ids = d.json.files.flatMap(f => f.hunks.map(h => h.id));
      const fileOf = {};
      for (const f of d.json.files) for (const h of f.hunks) fileOf[h.id] = f.path;
      const covered = ids.slice(0, coverFirstN);
      // 产物注入：直接写 data/reviews/<key>.json（服务端每次读盘，不缓存）
      fs.mkdirSync(reviewsDir, { recursive: true });
      const store = {
        repo: repo.dir, base: 'main', target: 'feature',
        hunks: {}, contexts: {}, threads: {}, md: '',
        // meta 故意不带 diffFingerprint/diffIds：否则 loadDiff 会弹「代码有更新」遮罩挡住后续点击
        meta: { model: 'stub-model', generatedAt: new Date().toISOString(), intent: '' },
        journeyProgress: { visited: [], confirmed: [] }
      };
      for (const id of covered) {
        store.hunks[id] = {
          file: fileOf[id] || '', at: new Date().toISOString(), model: 'stub-model', via: 'model',
          body: '**改动逻辑**：' + marker + ' 常量从 1 改成 2\n**为什么这样改**：历史记录切换用例\n**影响面**：无\n**风险点**：无'
        };
      }
      fs.writeFileSync(path.join(reviewsDir, d.json.key + '.json'), JSON.stringify(store, null, 2), 'utf8');
      // 再打一次 /api/diff：让服务端重算 stats（history 的「N 个文件 / M 处改动」取自这里）
      const d2 = await inst.api('POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature', full: true });
      return {
        key: d.json.key,
        repo: repo.dir,
        name: path.basename(repo.dir),
        files: d2.json.files.map(f => f.path),
        ids: d2.json.files.flatMap(f => f.hunks.map(h => h.id)),
        totalHunks: d2.json.totalHunks,
        covered: covered.length,
        coveredId: covered[0],
        marker: marker
      };
    }
    // 先 A 后 B → B 的 updatedAt 更新 → 历史列表第一条是 B（口径：按最近打开时间倒序）
    const A = await openReview(repoA, 2, MARK + '_A');
    const B = await openReview(repoB, 1, MARK + '_B');
    await sleep(1100);   // updatedAt 是毫秒级 ISO 串，隔开一点避免同毫秒导致顺序不稳定

    const histApi = await inst.api('GET', '/api/history');
    const apiItems = (histApi.json && histApi.json.items) || [];
    await R.checkAsync('接口 /api/history 里正好两条记录', apiItems.length === 2,
      JSON.stringify(apiItems.map(i => ({ repo: i.repo, base: i.base, target: i.target }))));

    // ================= 2. 页面落在 B（HEAD 场景），并读出 B 的现场 =================
    await page.fill('#repoPath', repoB.dir);
    await page.click('#btnLoadRepo');
    await page.waitForFunction(() => !document.getElementById('baseBranch').disabled, null, { timeout: 20000 });
    await page.fill('#baseBranch', 'main');
    await page.fill('#targetBranch', 'feature');
    await page.click('#btnDiff');
    await page.waitForFunction(n => document.querySelectorAll('#fileTree .titem.file').length === n, B.files.length, { timeout: 30000 });
    await page.waitForTimeout(600);
    await loadAllHunks(page, B.totalHunks);
    const sceneB0 = await readScene(page);
    await R.checkAsync('初始现场是 B：文件树 ' + sceneB0.files.length + ' 个文件（== 接口 ' + B.files.length + '）',
      JSON.stringify(sceneB0.files) === JSON.stringify(B.files), JSON.stringify(sceneB0.files));
    await R.checkAsync('初始现场是 B：diff 里 ' + sceneB0.hunkN + ' 处改动（== /api/diff.totalHunks ' + B.totalHunks + '）',
      sceneB0.hunkN === B.totalHunks && sceneB0.denSum === B.totalHunks, JSON.stringify({ hunkN: sceneB0.hunkN, denSum: sceneB0.denSum }));
    await R.checkAsync('初始现场是 B：评审栏「已覆盖 ' + B.covered + '/' + B.totalHunks + ' 处」',
      !!covOf(sceneB0.meta) && covOf(sceneB0.meta).n === B.covered && covOf(sceneB0.meta).total === B.totalHunks,
      sceneB0.meta);

    // ================= 3. 历史弹窗：两条都在，且每条都展示「仓库名 / base→target / 时间 / 产物数」 =================
    await openHistory(page);
    const items1 = await histItems(page);
    await R.checkAsync('历史弹窗里有两条记录', items1.length === 2, JSON.stringify(items1.map(i => i.repo)));
    const itA = items1.find(i => i.repo === nameA);
    const itB = items1.find(i => i.repo === nameB);
    await R.checkAsync('两条记录的仓库名分别等于两个临时仓库目录名（A=' + nameA + '，B=' + nameB + '）',
      !!itA && !!itB, JSON.stringify(items1.map(i => ({ repo: i.repo, title: i.repoTitle }))));
    await R.checkAsync('仓库名带完整路径 title（悬停可看全路径，不至于只看到尾部目录名）',
      !!(itA && itA.repoTitle === repoA.dir) && !!(itB && itB.repoTitle === repoB.dir),
      JSON.stringify(items1.map(i => i.repoTitle)));
    await R.checkAsync('每条都展示「base → target」且格式可读（A 与 B 都是 main → feature）',
      !!(itA && itA.branch === 'main → feature') && !!(itB && itB.branch === 'main → feature'),
      JSON.stringify(items1.map(i => i.branch)));
    const timeRe = /^\d{2}-\d{2} \d{2}:\d{2}$/;
    await R.checkAsync('每条都展示时间，且是「MM-DD HH:MM」而不是裸 ISO/时间戳',
      !!itA && timeRe.test(itA.time) && !!itB && timeRe.test(itB.time),
      JSON.stringify(items1.map(i => i.time)));
    const coverRe = /^(\d+)\/(\d+) 处有说明$/;
    await R.checkAsync('每条都显示产物覆盖率「n/M 处有说明」',
      !!(itA && coverRe.test(itA.cover)) && !!(itB && coverRe.test(itB.cover)),
      JSON.stringify(items1.map(i => i.cover)));
    await R.checkAsync('A 的覆盖率 == 注入的真值 ' + A.covered + '/' + A.totalHunks,
      !!itA && itA.cover === A.covered + '/' + A.totalHunks + ' 处有说明', itA && itA.cover);
    await R.checkAsync('B 的覆盖率 == 注入的真值 ' + B.covered + '/' + B.totalHunks,
      !!itB && itB.cover === B.covered + '/' + B.totalHunks + ' 处有说明', itB && itB.cover);
    await R.checkAsync('每条都显示文件数，且 A == ' + A.files.length + ' 个文件 / B == ' + B.files.length + ' 个文件',
      !!(itA && itA.sub.indexOf(A.files.length + ' 个文件') >= 0) && !!(itB && itB.sub.indexOf(B.files.length + ' 个文件') >= 0),
      JSON.stringify({ A: itA && itA.sub, B: itB && itB.sub }));
    await R.checkAsync('每条都显示「生成于 MM-DD HH:MM」（有产物时不只是「尚未生成说明」）',
      !!(itA && /生成于 \d{2}-\d{2} \d{2}:\d{2}/.test(itA.sub)) && !!(itB && /生成于 \d{2}-\d{2} \d{2}:\d{2}/.test(itB.sub)),
      JSON.stringify([itA && itA.sub, itB && itB.sub]));
    await R.checkAsync('来源徽章显示「本地」（两条都是本地目录接入）',
      !!(itA && itA.src === '本地') && !!(itB && itB.src === '本地'),
      JSON.stringify([itA && itA.src, itB && itB.src]));
    const rawBad = items1.filter(i => /undefined|null|NaN|Invalid Date/.test(i.full));
    await R.checkAsync('弹窗里没有 undefined / null / NaN / Invalid Date 之类的脏字段',
      rawBad.length === 0, JSON.stringify(rawBad.map(i => i.full)));
    await R.checkAsync('两个仓库目录都还在 → 不该出现「目录不存在」警告徽章',
      !!itA && itA.warns.length === 0 && !!itB && itB.warns.length === 0,
      JSON.stringify([itA && itA.warns, itB && itB.warns]));
    await R.checkAsync('按最近打开时间倒序：后打开的 B 排在 A 前面',
      items1.length === 2 && items1[0].repo === nameB && items1[1].repo === nameA,
      JSON.stringify(items1.map(i => i.repo)));
    const aOpenedAt = (apiItems.find(i => i.repo === repoA.dir) || {}).openedAt;
    const bOpenedAt = (apiItems.find(i => i.repo === repoB.dir) || {}).openedAt;
    await R.checkAsync('接口里两条 openedAt 不同（排序有确定依据，不是碰巧）',
      !!aOpenedAt && !!bOpenedAt && aOpenedAt !== bOpenedAt, JSON.stringify({ aOpenedAt, bOpenedAt }));

    // ================= 4. 弹窗是「真模态」：背景不可点 + Esc 能关 =================
    const rowBox = await page.evaluate(() => {
      const row = document.querySelector('#fileTree .titem.file');
      if (!row) return null;
      const r = row.getBoundingClientRect();
      const cx = Math.round(r.left + r.width / 2), cy = Math.round(r.top + r.height / 2);
      const hit = document.elementFromPoint(cx, cy);
      return {
        x: cx, y: cy, w: Math.round(r.width),
        hitInTree: !!(hit && hit.closest && hit.closest('#fileTree')),
        hitInMask: !!(hit && hit.closest && hit.closest('#histMask')),
        hit: hit ? (hit.id || String(hit.className) || hit.tagName) : null
      };
    });
    if (!rowBox || rowBox.w <= 0) {
      R.skipCase('历史弹窗打开时，文件树区域点不动', '文件树当前不可见（宽度 0），无法取点');
    } else {
      await R.checkAsync('历史弹窗打开时，文件树行的位置命中的是遮罩 #histMask（不是树行）',
        rowBox.hitInMask === true && rowBox.hitInTree === false, JSON.stringify(rowBox));
      // 任务记录弹窗默认放大到接近视口后，文件树所在坐标可能正好落在弹窗内部（这是正常的）。
      // 「背景不可点」应取遮罩上、弹窗矩形外的空白点来验；否则会在弹窗里点中一条历史，误判为穿透。
      const maskPoint = await page.evaluate(() => {
        const mask = document.getElementById('histMask');
        const mr = mask.querySelector('.modal').getBoundingClientRect();
        const pts = [
          [Math.max(2, Math.floor(mr.left / 2)), Math.round(window.innerHeight / 2)],
          [Math.min(window.innerWidth - 3, Math.ceil((mr.right + window.innerWidth) / 2)), Math.round(window.innerHeight / 2)],
          [Math.round(window.innerWidth / 2), Math.max(2, Math.floor(mr.top / 2))],
          [Math.round(window.innerWidth / 2), Math.min(window.innerHeight - 3, Math.ceil((mr.bottom + window.innerHeight) / 2))]
        ];
        for (const [x, y] of pts) {
          if (document.elementFromPoint(x, y) === mask) return { x, y };
        }
        return null;
      });
      if (!maskPoint) {
        R.skipCase('历史弹窗打开的遮罩空白点可点', '弹窗已覆盖整个视口，没有弹窗外的遮罩空白点');
      } else {
        const beforeClick = await readScene(page);
        await page.mouse.click(maskPoint.x, maskPoint.y);     // 真的点一下遮罩空白处
        await page.waitForTimeout(400);
        const afterClick = await readScene(page);
        await R.checkAsync('在遮罩空白处点一下，不会穿透去切文件（repo/分支/文件树都没变）',
          afterClick.repo === beforeClick.repo && afterClick.base === beforeClick.base &&
          JSON.stringify(afterClick.files) === JSON.stringify(beforeClick.files) &&
          !afterClick.cardOpen,
          JSON.stringify({ before: beforeClick.files, after: afterClick.files, card: afterClick.cardOpen }));
      }
    }
    // 上面那一下若把遮罩点掉（遮罩空白处会关自己），先重新打开再验 Esc
    if (!(await page.evaluate(() => !document.getElementById('histMask').classList.contains('hidden')))) {
      await openHistory(page);
    }
    await R.checkAsync('Esc 之前历史弹窗确实是打开的', await page.evaluate(() =>
      !document.getElementById('histMask').classList.contains('hidden')));
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.getElementById('histMask').classList.contains('hidden'), null, { timeout: 8000 })
      .catch(() => null);
    await R.checkAsync('按 Esc 能关掉历史弹窗', await page.evaluate(() =>
      document.getElementById('histMask').classList.contains('hidden')));

    // ================= 5. 切回第一条（A）：文件树 / totalHunks / 覆盖率都要回到 A 的值 =================
    await openHistory(page);
    const clickA = await clickHistByRepo(page, nameA);
    await R.checkAsync('历史里能点到 A（' + nameA + '）', clickA === true);
    const reachA = await waitScene(page, repoA.dir, A.files);
    await R.checkAsync('切到 A 后现场真的换成了 A（配置区仓库路径 + 文件树出现 A 独有的 a3.js）', reachA === true);
    await loadAllHunks(page, A.totalHunks);
    const sceneA = await readScene(page);
    await R.checkAsync('切到 A 后弹窗自动关闭', sceneA.histOpen === false);
    await R.checkAsync('切到 A 后仓库路径回填为 A 的目录', sceneA.repo === repoA.dir, sceneA.repo);
    await R.checkAsync('切到 A 后分支是 main → feature', sceneA.base === 'main' && sceneA.target === 'feature',
      sceneA.base + ' → ' + sceneA.target);
    await R.checkAsync('切到 A 后文件树文件数回到 A 的 ' + A.files.length + ' 个（且文件清单完全等于接口）',
      JSON.stringify(sceneA.files) === JSON.stringify(A.files), JSON.stringify(sceneA.files));
    await R.checkAsync('切到 A 后文件树计数分母之和 == A 的 totalHunks（' + A.totalHunks + '）',
      sceneA.denSum === A.totalHunks, JSON.stringify({ cnts: sceneA.cnts, denSum: sceneA.denSum }));
    await R.checkAsync('切到 A 后 diff 里真的渲染了 A 的 ' + A.totalHunks + ' 处改动（hunk id 集合等于接口）',
      sceneA.hunkN === A.totalHunks && JSON.stringify(sceneA.hunkIds.slice().sort()) === JSON.stringify(A.ids.slice().sort()),
      JSON.stringify({ hunkN: sceneA.hunkN, got: sceneA.hunkIds }));
    await R.checkAsync('切到 A 后评审栏覆盖率回到「已覆盖 ' + A.covered + '/' + A.totalHunks + ' 处」',
      !!covOf(sceneA.meta) && covOf(sceneA.meta).n === A.covered && covOf(sceneA.meta).total === A.totalHunks,
      sceneA.meta);
    await R.checkAsync('切到 A 后文件树命中数之和 == A 的有说明条数（' + A.covered + '）',
      sceneA.hitSum === A.covered, JSON.stringify({ cnts: sceneA.cnts, hitSum: sceneA.hitSum }));
    await R.checkAsync('A 与 B 的结果确实不同（文件数 ' + A.files.length + ' vs ' + B.files.length +
      '，改动数 ' + A.totalHunks + ' vs ' + B.totalHunks + '）——否则「不串」断言没有意义',
      sceneA.files.length !== sceneB0.files.length && sceneA.hunkN !== sceneB0.hunkN,
      JSON.stringify({ A: { files: sceneA.files.length, hunks: sceneA.hunkN }, B: { files: sceneB0.files.length, hunks: sceneB0.hunkN } }));

    // ================= 6. 再切第二条（B）：数值必须回到 B，不许残留 A 的任何东西 =================
    await openHistory(page);
    const clickB = await clickHistByRepo(page, nameB);
    await R.checkAsync('历史里能点到 B（' + nameB + '）', clickB === true);
    const reachB = await waitScene(page, repoB.dir, B.files);
    await R.checkAsync('切回 B 后现场真的换成了 B（配置区仓库路径 + 文件树出现 B 独有的 b2.js）', reachB === true);
    await loadAllHunks(page, B.totalHunks);
    const sceneB = await readScene(page);
    await R.checkAsync('切回 B 后弹窗自动关闭', sceneB.histOpen === false);
    await R.checkAsync('切回 B 后仓库路径回填为 B 的目录', sceneB.repo === repoB.dir, sceneB.repo);
    await R.checkAsync('切回 B 后文件树文件数回到 B 的 ' + B.files.length + ' 个（A 的三个文件一个都不剩）',
      JSON.stringify(sceneB.files) === JSON.stringify(B.files) &&
      sceneB.files.every(p => A.files.indexOf(p) < 0), JSON.stringify(sceneB.files));
    await R.checkAsync('切回 B 后文件树计数分母之和 == B 的 totalHunks（' + B.totalHunks + '）',
      sceneB.denSum === B.totalHunks, JSON.stringify({ cnts: sceneB.cnts, denSum: sceneB.denSum }));
    await R.checkAsync('切回 B 后 diff hunk id 集合 == B 的接口数据（没有残留 A 的 hunk）',
      JSON.stringify(sceneB.hunkIds.slice().sort()) === JSON.stringify(B.ids.slice().sort()),
      JSON.stringify({ got: sceneB.hunkIds, want: B.ids }));
    await R.checkAsync('切回 B 后评审栏覆盖率 == 「已覆盖 ' + B.covered + '/' + B.totalHunks + ' 处」（不是 A 的 ' +
      A.covered + '/' + A.totalHunks + '）',
      !!covOf(sceneB.meta) && covOf(sceneB.meta).n === B.covered && covOf(sceneB.meta).total === B.totalHunks,
      sceneB.meta);
    await R.checkAsync('切回 B 后没有报错（配置区提示条为空或只有提示，不含「失败/不存在」）',
      !/失败|不存在|打不开/.test(sceneB.cfg), sceneB.cfg);

    // ================= 7. 刷新页面：历史仍在（持久化），且当前选中的是最后切换的 B =================
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction((a) => {
      if (document.getElementById('repoPath').value !== a.repo) return false;
      return document.querySelectorAll('#fileTree .titem.file').length === a.n;
    }, { repo: repoB.dir, n: B.files.length }, { timeout: 30000 }).catch(() => null);
    await page.waitForTimeout(900);
    const sceneR = await readScene(page);
    await R.checkAsync('刷新后回到最后一次切换的那条（B）：仓库/分支/文件数都对得上',
      sceneR.repo === repoB.dir && sceneR.base === 'main' && sceneR.target === 'feature' &&
      JSON.stringify(sceneR.files) === JSON.stringify(B.files),
      JSON.stringify({ repo: sceneR.repo, base: sceneR.base, target: sceneR.target, files: sceneR.files }));
    await R.checkAsync('刷新后本地状态落盘（dw_state）也是 B 的仓库与分支',
      !!sceneR.saved && sceneR.saved.repo === repoB.dir && sceneR.saved.base === 'main' && sceneR.saved.target === 'feature',
      JSON.stringify(sceneR.saved));
    await openHistory(page);
    const itemsAfterReload = await histItems(page);
    await R.checkAsync('刷新后历史记录还在（持久化到 data/reviews，不是只活在内存/localStorage）',
      itemsAfterReload.length === 2, JSON.stringify(itemsAfterReload.map(i => i.repo)));
    await R.checkAsync('刷新后历史里仍然是 A、B 两条，且顺序（B 在前）不变',
      itemsAfterReload.length === 2 && itemsAfterReload[0].repo === nameB && itemsAfterReload[1].repo === nameA,
      JSON.stringify(itemsAfterReload.map(i => i.repo)));
    const cur = await page.evaluate(() => {
      // 列表本身不标「当前」；用「列表里哪条与当前现场完全一致（仓库名 + base→target）」判定当前选中的是哪条
      const now = {
        repo: document.getElementById('repoPath').value,
        base: document.getElementById('baseBranch').value,
        target: document.getElementById('targetBranch').value
      };
      const nowName = String(now.repo || '').split(/[/\\]/).filter(Boolean).pop() || '';
      const match = [...document.querySelectorAll('#histList .hist-item')]
        .filter(el => {
          const b = (el.querySelector('.hist-branch') || {}).textContent || '';
          const t = (el.querySelector('.hist-repo') || {}).textContent || '';
          return t.trim() === nowName && b.replace(/\s+/g, ' ').trim() === (now.base + ' → ' + now.target);
        })
        .map(el => (el.querySelector('.hist-repo') || {}).textContent.trim());
      return { now, nowName, match };
    });
    await R.checkAsync('当前现场与历史里 B 那条完全一致（说明「选中的是最后一次切换的那条」）',
      cur.match.length === 1 && cur.match[0] === nameB, JSON.stringify(cur));
    await page.evaluate(() => document.getElementById('btnHistClose').click());
    await page.waitForTimeout(250);

    // ================= 8. 删掉一条历史：只剩一条；删掉的那条再点不可用；另一条产物仍能打开 =================
    fs.unlinkSync(path.join(reviewsDir, A.key + '.json'));
    const histApi2 = await inst.api('GET', '/api/history');
    const apiItems2 = (histApi2.json && histApi2.json.items) || [];
    await R.checkAsync('删掉 A 之后接口只剩 1 条历史（且是 B）',
      apiItems2.length === 1 && apiItems2[0].repo === repoB.dir,
      JSON.stringify(apiItems2.map(i => i.repo)));
    await openHistory(page);
    const items2 = await histItems(page);
    await R.checkAsync('删掉 A 之后弹窗里只剩 1 条记录', items2.length === 1, JSON.stringify(items2.map(i => i.repo)));
    await R.checkAsync('被删掉的 A 不再出现在列表里（连点都无处可点 = 不可用）',
      items2.every(i => i.repo !== nameA) && items2[0].repo === nameB,
      JSON.stringify(items2.map(i => i.repo)));
    const staleClick = await page.evaluate(() => {
      const el = document.querySelector('#histList .hist-item[data-idx="1"]');
      if (el) { el.click(); return true; }
      return false;
    });
    const sceneAfterStale = await readScene(page);
    await R.checkAsync('删掉之后「原来那条的位置」已经不存在，点不动、也不会产生恢复动作（现场没被改）',
      staleClick === false && sceneAfterStale.repo === repoB.dir &&
      JSON.stringify(sceneAfterStale.files) === JSON.stringify(sceneR.files),
      JSON.stringify({ clicked: staleClick, repo: sceneAfterStale.repo, files: sceneAfterStale.files }));
    const clickB2 = await clickHistByRepo(page, nameB);
    await R.checkAsync('剩下的那条（B）仍然可以点开', clickB2 === true);
    const reachB2 = await waitScene(page, repoB.dir, B.files);
    await R.checkAsync('恢复 B 后现场仍是 B（配置区仓库路径 + B 的文件都在）', reachB2 === true);
    await loadAllHunks(page, B.totalHunks);
    const sceneB2 = await readScene(page);
    await R.checkAsync('恢复 B 后文件树与 hunk 数仍与接口一致（删别的记录不影响这条）',
      JSON.stringify(sceneB2.files) === JSON.stringify(B.files) && sceneB2.hunkN === B.totalHunks,
      JSON.stringify({ files: sceneB2.files, hunkN: sceneB2.hunkN }));
    // 产物能真的打开：点有说明的那处改动 → 说明卡正文必须是 B 注入的标记
    const opened = await page.evaluate((id) => {
      const tr = document.querySelector('#diffView tr[data-hunk-id="' + id + '"]');
      if (!tr) return false;
      tr.click();
      return true;
    }, B.coveredId);
    await page.waitForTimeout(700);
    const sceneCard = await readScene(page);
    await R.checkAsync('另一条的产物仍可正常打开：说明卡显示注入的正文（含 ' + B.marker + '）',
      opened === true && sceneCard.cardOpen && sceneCard.cardBody.indexOf(B.marker) >= 0,
      JSON.stringify({ opened, cardOpen: sceneCard.cardOpen, body: sceneCard.cardBody.slice(0, 120) }));
    await page.evaluate(() => { const b = document.getElementById('cardClose'); if (b) b.click(); });
    await page.waitForTimeout(300);

    // ================= 9. 历史项与站点目录联动：仓库目录被删 → 必须给可行动提示，不许静默 =================
    // 把 B 改成 git 来源（历史里存了 git 地址），再删掉它的本地目录 —— 这正是 ui_history.js 里
    // 「git 来源目录被删 → 按原地址重新克隆」那条分支。
    const storePathB = path.join(reviewsDir, B.key + '.json');
    const storeB = JSON.parse(fs.readFileSync(storePathB, 'utf8'));
    const asGit = {
      src: 'git',
      gitUrl: 'file:///nonexistent-argus-u3/argus-u3-missing-repo.git',  // 本地文件协议，必然失败，但不会出网
      codeDir: '', repoPath: ''
    };
    // v2.15.53（全量偶发红）：上一节「恢复 B → 加载全部改动」会走 /api/diff 落盘，而它的收尾是
    // 异步的 mergeSave 整份 store —— 可能与这里写 source 撞车，把 git 覆盖回 local。
    // 覆盖后历史项就会被判成「本地来源 + 路径不存在」（全量慢的时候必然踩到，单独跑则侥幸不撞）。
    // 所以写完要确认「接口返回的 source 真的是 git」，被覆盖就重写（最多 5 轮）。
    let gitSourceOk = false;
    for (let i = 0; i < 5 && !gitSourceOk; i++) {
      const cur = JSON.parse(fs.readFileSync(storePathB, 'utf8'));
      cur.source = asGit;
      fs.writeFileSync(storePathB, JSON.stringify(cur, null, 2), 'utf8');
      await sleep(300);                       // 给在途的 mergeSave 一个落盘窗口
      const probed = JSON.parse(fs.readFileSync(storePathB, 'utf8'));
      if (!(probed.source && probed.source.src === 'git')) continue;
      const h = await inst.api('GET', '/api/history');
      const hit = (((h.json || {}).items) || []).find(x => x.key === B.key);
      gitSourceOk = !!(hit && hit.source && hit.source.src === 'git');
    }
    await R.checkAsync('准备：这条历史确实已被改成 git 来源（否则下一节的断言测的不是待评审分支）',
      gitSourceOk === true, String(gitSourceOk));
    repoB.rm();          // 目录没了
    await openHistory(page);
    const items3 = await histItems(page);
    const it3 = items3[0] || {};
    await R.checkAsync('仓库目录不存在时，历史项上给出可行动提示（「仓库目录已不存在，将重新拉取」）',
      items3.length === 1 && it3.warns.some(w => /目录已不存在/.test(w)), JSON.stringify(it3));
    await R.checkAsync('git 来源 + 目录不在 ≠ 死角：这一条仍然可点（不置灰）', it3.disabled === false, JSON.stringify(it3));
    const clickGit = await clickHistByRepo(page, nameB);
    await R.checkAsync('能点到这条 git 来源的历史', clickGit === true);
    let cfgMsg = '';
    for (let i = 0; i < 30; i++) {
      cfgMsg = await page.evaluate(() => (document.getElementById('cfgMsg').textContent || '').replace(/\s+/g, ' ').trim());
      if (cfgMsg) break;
      await sleep(500);
    }
    await R.checkAsync('重新拉取失败时给出可行动提示（配置区出现「拉取失败：…」），不是静默失败',
      /拉取失败|无法|不存在/.test(cfgMsg) && cfgMsg.length > 8, cfgMsg);

    // ================= 10. 全程无前端脚本错误 =================
    await R.checkAsync('全程无前端脚本错误（pageerror / console.error）', errs.length === 0, errs.slice(0, 3).join(' | '));
  } catch (e) {
    const where = String(e && e.stack ? e.stack : '').split('\n').slice(0, 3).join(' ⏎ ');
    await R.checkAsync('用例未抛异常', false,
      (e && e.message ? e.message : String(e)).split('\n')[0] + ' @ ' + where);
  } finally {
    try { if (browser) await browser.close(); } catch (e) { /* 忽略 */ }
    try { if (inst) inst.stop(); } catch (e) { /* 忽略 */ }
    try { if (repoA) repoA.rm(); } catch (e) { /* 忽略 */ }
    try { if (repoB) repoB.rm(); } catch (e) { /* 忽略 */ }
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})();
