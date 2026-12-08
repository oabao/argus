// test/ui_journey_design.js —— 「旅程是怎么设计的」区块 + 知识点空态按原因说（v2.15.17）
//
// 用户反馈原话：「现在代码旅程是一条线，人没法评估旅程是否合理，是不是增加一个旅程设计介绍章节」。
// 他要的不是又一段说明文字，而是**能让他自己判断的证据**，所以这个区块给的是：
//   ① 排序原则（静态，说清「凭什么这么排」，并声明这不是编译器级结论）；
//   ② 本次实际怎么排的（前 3 步 / 后 3 步 / 模块 / 跳转 / 来源与批次 / 知识点，全部实时取数）；
//   ③ 三条自检判据 + 本次事实（只给事实，不下结论）。
//
// 顺带修「经常没有基础知识」：空态原来说「本次没有产出基础知识点（没有必须补的组件 / 协议背景）」，
// 这是武断结论（用户无法验证）；改成读 stats.knowledgeWhyEmpty 按原因如实说，
// stats.knowledgePatched > 0 时在计数旁标「（其中 N 条为补生成）」。
//
// 用法：NODE_PATH=<node_modules> node test/ui_journey_design.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

let chromium;
try {
  ({ chromium } = require('playwright-core'));
} catch (e) {
  console.error('缺少 playwright-core（' + e.message + '）\n提示：NODE_PATH=<node_modules 所在目录> node test/ui_journey_design.js');
  process.exit(2);
}

const APP_SRC = path.join(__dirname, '..');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-jrdes-'));
const APP = path.join(WORK, 'app');
const DATA = path.join(WORK, 'data');
const REPO = path.join(WORK, 'repo');            // 4 个文件 4 处改动 → 跨文件跳转可算
const REPO_NOKNOW = path.join(WORK, 'repo_noknow'); // 骨架与补料都不给知识点 → knowledgeWhyEmpty='model-none'
const REPO_PATCH = path.join(WORK, 'repo_patch');   // 骨架不给、补料给了 → knowledgePatched>0
const WANT_PORT = Number(process.env.PORT || 8893);
const EXE = process.env.CHROME_PATH || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';
const FILES = ['a1.js', 'a2.js', 'a3.js', 'a4.js'];

const results = [];
const check = (n, c, extra) => { results.push(!!c); console.log((c ? '  ✓ ' : '  ✗ ') + n + (!c && extra ? ' —— ' + extra : '')); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function buildRepo(dir, files, marker) {
  fs.mkdirSync(dir, { recursive: true });
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, stdio: 'pipe' });
  g('init', '-q', '-b', 'main');
  for (const f of files) fs.writeFileSync(path.join(dir, f), `export const v = 1; // ${marker}\n`);
  g('add', '.'); g('commit', '-q', '-m', 'base');
  g('checkout', '-q', '-b', 'feature');
  for (const f of files) fs.writeFileSync(path.join(dir, f), `export const v = 2; // ${marker}\n`);
  g('commit', '-q', '-am', 'change');
}

// 假模型：skeleton（一次调用，给 order + modules + knowledge）与 meat（给每处节点的 t/why/m + edges）
function startFakeModel() {
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', async () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch (e) { body = {}; }
      const text = (body.messages || []).map(m => m.content || '').join('\n');
      const ids = [...new Set([...text.matchAll(/\[HUNK_ID\]\s*([0-9a-f]{8})/g)].map(m => m[1]))];
      const isMeat = /"nodes":\s*\{/.test(text) && !/"order":\s*\[/.test(text);
      // 补料阶段（只补知识点/模块，不重排顺序）：靠提示词里这句识别
      const isPatch = !isMeat && /请只补「基础知识」/.test(text);
      const MODULES = [
        { n: '改动模块A', summary: '这一批改动都落在入口与数据层，先用这个模块把它们串起来。' },
        { n: '改动模块B', summary: '这一批是输出侧与收尾部分，读的时候可以连着看。' }
      ];
      const KNOW = [{
        lv: '概念', t: '演示概念', short: '仅用于测试的知识点', full: [['定义', '测试用']],
        why: '测试', where: 'a1.js:1'
      }];
      let content;
      if (isPatch) {
        // 补料：PATCH_MARK 的仓库「补到了 1 条」，NOKNOW_MARK 的仓库「补料也没给」
        const got = /PATCH_MARK/.test(text) && !/NOKNOW_MARK/.test(text);
        content = JSON.stringify({ knowledge: got ? KNOW : [], modules: got ? MODULES : [] });
      } else if (!isMeat) {
        // 骨架：顺序照给（保持 git 顺序，便于断言「前 3 步」），2 个模块 + 1 条知识点；
        // NOKOW_MARK / PATCH_MARK 的仓库骨架故意不给知识点（用来验证知识点的空态原因与补料计数）
        const noKnow = /NOKNOW_MARK|PATCH_MARK/.test(text);
        content = JSON.stringify({
          order: ids,
          modules: MODULES,
          knowledge: noKnow ? [] : KNOW
        });
      } else {
        // 填肉：节点文案 + 每条的「跳过说明」（edges 只接受本批 id，服务端会再收口）
        const nodes = {};
        const edges = {};
        ids.forEach((id, i) => {
          nodes[id] = {
            t: '第 ' + (i + 1) + ' 处改动',
            why: 'WHY_MARK：它在调用链的这个位置，先看懂上游再读它',
            m: i % 2 ? '改动模块B' : '改动模块A'
          };
          edges[id] = '从前一处跳过来时中间隔了几行（跨文件），这段没有改动';
        });
        content = JSON.stringify({ nodes, edges });
      }
      await sleep(120);
      const payload = JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content } }] });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
      res.end(payload);
    });
  });
  return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port })));
}

async function httpJson(port, method, pathname, body) {
  const res = await fetch('http://127.0.0.1:' + port + pathname, {
    method, headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (e) { json = null; }
  return { status: res.status, json, text };
}

(async () => {
  let server = null, fake = null, browser = null;
  const t0 = Date.now();
  try {
    console.log('旅程设计说明区块 + 知识点空态按原因说（v2.15.17）');
    buildRepo(REPO, FILES, 'DESIGN_MARK');
    buildRepo(REPO_NOKNOW, ['k1.js', 'k2.js'], 'NOKNOW_MARK');
    buildRepo(REPO_PATCH, ['p1.js', 'p2.js'], 'PATCH_MARK');
    fake = await startFakeModel();
    fs.mkdirSync(APP, { recursive: true });
    execFileSync('rsync', ['-a', '--exclude', 'data', APP_SRC + '/', APP + '/'], { stdio: 'pipe' });
    fs.writeFileSync(path.join(APP, 'config.yaml'), 'title: JRDES\nauth:\n  enabled: false\n', 'utf8');
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(path.join(DATA, 'settings.json'), JSON.stringify({
      provider: 'custom', baseUrl: 'http://127.0.0.1:' + fake.port, apiKey: 'k', model: 'stub',
      reviewModels: [], reviewAgents: []
    }, null, 2), 'utf8');
    let port = 0;
    for (let p = WANT_PORT; p < WANT_PORT + 12; p++) {
      try { await fetch('http://127.0.0.1:' + p + '/api/version'); } catch (e) { port = p; break; }
    }
    server = spawn(process.execPath, ['server.js', String(port)], {
      cwd: APP, env: Object.assign({}, process.env, { CRV_CONFIG: path.join(APP, 'config.yaml') }),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let log = '';
    server.stdout.on('data', d => { log += String(d); });
    server.stderr.on('data', d => { log += String(d); });
    let up = false;
    for (let i = 0; i < 80; i++) {
      try { const r = await httpJson(port, 'GET', '/api/version'); if (r.json && r.json.pid === server.pid) { up = true; break; } } catch (e) { /* 等 */ }
      await sleep(150);
    }
    if (!up) throw new Error('实例没起来：\n' + log.slice(-600));
    await httpJson(port, 'POST', '/api/site/init', { dataDir: DATA });
    const BASE = 'http://127.0.0.1:' + port + '/';
    console.log('  · 实例端口：' + port);

    browser = await chromium.launch({ headless: true, executablePath: EXE });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errs = [];
    page.on('pageerror', e => errs.push('pageerror: ' + e.message));
    page.on('console', m => { if (m.type() === 'error' && !/status of 404/.test(m.text())) errs.push('console: ' + m.text()); });

    // v2.33.1：页面自己的「上次现场」不参与本用例。
    // 应用启动时会按 localStorage dw_state 自动恢复上一次的仓库与比对（restoreState → loadDiff），
    // 而本用例每次都是**显式指定**仓库：这个自动恢复只会来抢，并且它恢复出来的旧仓库树
    // 也能满足「文件个数相等」（末尾两个仓库都是 2 个文件）→ 断言可能读到上一个仓库的状态。
    // 配置区折叠态 / 仓库来源同理（折叠的记忆会让 #repoPath 一开始就不可见）。
    // 在页面脚本跑之前清掉这几项，「当前是哪个仓库」就只由测试决定。
    // 注意：不清 `crv_jr_*`（那是旅程位置记忆，第 6 节要主动构造它）。
    await page.addInitScript(() => {
      try {
        ['dw_state', 'dw_cfg_fold', 'dw_cfg_fold_manual', 'dw_src'].forEach(k => localStorage.removeItem(k));
      } catch (e) { /* 隐私模式忽略 */ }
    });

    // v2.33.1：抽屉「真的打开了」= 状态与 DOM 同时成立（只查 .hidden 会漏掉 #jrRail 还没 open
    // 的中间态，而 #jrTab 正是靠 .jr-rail.open 才被 CSS 藏起来的）。
    const drawerOpen = () => page.evaluate(() => {
      const d = document.getElementById('jrDrawer');
      const r = document.getElementById('jrRail');
      return !!(d && r && !d.classList.contains('hidden') && r.classList.contains('open'));
    });

    // v2.33.1（改动 C）：`loadRepo` 原来只等「`#fileTree .titem.file` 的个数 === n」。
    // 末尾两个仓库都是 2 个文件 → 上一次（页面自动恢复出来的）旧仓库树也能满足条件 →
    // 提前放行，后续断言读到的是旧仓库的状态。现在改成校验**仓库身份**，两个信号都来自服务端：
    //   ① `#rbRepoCtx` 的 title 由 refreshRepoCtx() 写入「当前评审对象：<state.repo>」，
    //      state.repo 来自 /api/repo 的响应 —— 不是测试自己填进 #repoPath 的那个值，糊不过去；
    //   ② 文件树的 data-path 集合与期望完全一致（不只是数量）。
    const loadRepo = async (repo, expectFiles) => {
      const want = (expectFiles || FILES).slice().sort();
      await page.goto(BASE, { waitUntil: 'domcontentloaded' });
      await page.fill('#repoPath', repo);
      await page.click('#btnLoadRepo');
      await page.waitForFunction(() => !document.getElementById('baseBranch').disabled, null, { timeout: 20000 });
      await page.fill('#baseBranch', 'main');
      await page.fill('#targetBranch', 'feature');
      await page.click('#btnDiff');
      try {
        await page.waitForFunction(([r, paths]) => {
          const ctx = document.getElementById('rbRepoCtx');
          if (!ctx || String(ctx.title || '').indexOf('当前评审对象：' + r + '\n') < 0) return false;
          const got = Array.from(document.querySelectorAll('#fileTree .titem.file'))
            .map(el => el.dataset.path).sort();
          return got.length === paths.length && got.join('|') === paths.join('|');
        }, [repo, want], { timeout: 30000 });
      } catch (e) {
        const seen = await page.evaluate(() => ({
          repoCtx: (document.getElementById('rbRepoCtx') || {}).title || '',
          repoPathInput: (document.getElementById('repoPath') || {}).value || '',
          tree: Array.from(document.querySelectorAll('#fileTree .titem.file')).map(el => el.dataset.path)
        }));
        throw new Error('仓库没换过来（期望 ' + repo + ' 的 ' + want.length + ' 个文件：' + want.join(',')
          + '）；当前现场 ' + JSON.stringify(seen));
      }
    };

    // v2.33.1（改动 B）：打开抽屉不再「先查 hidden 再点 #jrTab」。判据是**最终状态**：
    // 抽屉打开就算成功 —— 不管是谁打开的（自动恢复 jrMaybeAutoOpen、上一次操作留下的、还是这次点的）。
    // 等不到才走入口按钮，且点击前先等按钮 visible && enabled；失败时把现场说清楚，
    // 不再用一个固定的 waitForTimeout 去赌。不再点一个 display:none 的元素。
    const openDrawer = async (where) => {
      const who = where || '打开抽屉';
      if (await drawerOpen()) return true;
      // 自动恢复是 jrLoad 完成后异步做的：先给它一个窗口把抽屉打开（一打开就立即返回，不是死等）
      const auto = await page.waitForFunction(() => {
        const d = document.getElementById('jrDrawer');
        const r = document.getElementById('jrRail');
        return !!(d && r && !d.classList.contains('hidden') && r.classList.contains('open'));
      }, null, { timeout: 800 }).catch(() => null);
      if (auto) return true;
      // 抽屉还没开 → 走入口按钮。先等它 visible && enabled：
      // 抽屉打开时它是 display:none，差异没加载时它是 disabled —— 两种都会让点击「点了没反应」。
      const ready = await page.waitForFunction(() => {
        const t = document.getElementById('jrTab');
        if (!t) return false;
        return !t.disabled && getComputedStyle(t).display !== 'none' && t.getClientRects().length > 0;
      }, null, { timeout: 15000 }).catch(() => null);
      if (!ready) {
        const seen = await page.evaluate(() => {
          const t = document.getElementById('jrTab');
          const d = document.getElementById('jrDrawer');
          const r = document.getElementById('jrRail');
          return {
            tab: t ? { disabled: t.disabled, display: getComputedStyle(t).display, title: t.title } : null,
            drawerHidden: d ? d.classList.contains('hidden') : null,
            railOpen: r ? r.classList.contains('open') : null,
            hasKey: !!(document.getElementById('fileTree') || {}).children.length
          };
        });
        throw new Error(who + '：抽屉没打开，且入口 #jrTab 等不到 visible && enabled（点它只会「点了没反应」）。'
          + '现场 ' + JSON.stringify(seen));
      }
      await page.click('#jrTab', { timeout: 10000 });
      try {
        await page.waitForFunction(() => {
          const d = document.getElementById('jrDrawer');
          const r = document.getElementById('jrRail');
          return !!(d && r && !d.classList.contains('hidden') && r.classList.contains('open'));
        }, null, { timeout: 8000 });
      } catch (e) {
        throw new Error(who + '：点了入口 #jrTab，但抽屉 8s 内没有打开（点击没有生效）');
      }
      return true;
    };

    const genJourney = async () => {
      await openDrawer('生成旅程前打开抽屉');
      await page.click('#jrRegen');
      const mask = await page.waitForFunction(() => {
        const el = document.getElementById('jrCostMask');
        return el && !el.classList.contains('hidden');
      }, null, { timeout: 8000 }).catch(() => null);
      if (mask) await page.click('#jrCostYes');
      // v2.29.1：原来是固定轮询 160×250ms≈40s。全量回归时机器负载高，真实模型调用
      // 常常超过 40s 才出节点，于是后续断言拿到 null（看起来像代码 bug）。
      // 改成按条件等 + 180s 上限：正常机器 1~5s 就返回，负载高时也不会假红。
      // 注意：这只是不误报，不代表生成慢就不该管 —— 见 tests/README.md「长耗时用例」。
      let seen = 0;
      try {
        await page.waitForFunction(
          () => document.querySelectorAll('#jrFlow .jr-node').length > 0,
          null, { timeout: 180000, polling: 250 });
        seen = await page.evaluate(() => document.querySelectorAll('#jrFlow .jr-node').length);
      } catch (e) {
        seen = 0;   // 180s 还没出节点 —— 让下游断言如实报红，但把原因说清楚
        console.error('  ⚠ 旅程节点 180s 内没有渲染出来（真实模型调用超时）');
      }
      await page.waitForTimeout(500);
      return seen;
    };
    // 前端呈现桩：直接把契约里的 journey JSON 喂给前端（GET /api/journey?key=），
    // 用于 knowledgeWhyEmpty / knowledgePatched 这两条「后端字段」用例（不依赖后端上线时序）。
    // v2.33.1：顺手记下前端**实际用过**的 key —— 第 6 节要把「抽屉上次是打开的」写进
    // `crv_jr_<key>`（位置记忆的键），用别的 key 写就等于没写。这个值来自应用自己的请求，
    // 比从 /api/history 猜第一个更准。
    let stubHandler = null;
    const stubKeys = [];
    const setJourneyStub = async journey => {
      if (stubHandler) {
        try { await page.unroute(/\/api\/journey\?key=/, stubHandler); } catch (e) { /* 忽略 */ }
        stubHandler = null;
      }
      stubHandler = route => {
        try {
          const m = /[?&]key=([^&]+)/.exec(route.request().url());
          if (m) stubKeys.unshift(decodeURIComponent(m[1]));
        } catch (e) { /* 忽略 */ }
        return route.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({ journey, progress: { visited: [], confirmed: [] } })
        });
      };
      await page.route(/\/api\/journey\?key=/, stubHandler);
    };

    // ---------- 真实路径：假模型生成一份完整旅程 ----------
    await loadRepo(REPO, FILES);
    const nodes = await genJourney();
    check('旅程已生成（4 个节点 = 4 处改动）', nodes === 4, String(nodes));
    let jrApi = null;
    for (let i = 0; i < 20; i++) {
      const list = await httpJson(port, 'GET', '/api/history');
      const first = (list.json && list.json.items && list.json.items[0]) || null;
      if (first && first.key) { jrApi = await httpJson(port, 'GET', '/api/journey?key=' + first.key); break; }
      await sleep(200);
    }
    const jr = jrApi && jrApi.json && jrApi.json.journey;
    if (!jr) throw new Error('读不到旅程产物');
    const order = jr.order.slice();
    const edgeIds = Object.keys(jr.edges || {}).filter(id => order.indexOf(id) > 0);
    const moduleN = Array.isArray(jr.modules) ? jr.modules.length : 0;

    // ---------- 1. 区块存在、默认收起、summary 数字正确 ----------
    const sect = await page.evaluate(() => {
      const el = document.getElementById('jrDesignSect');
      if (!el) return null;
      return {
        exists: true,
        open: el.open,
        hidden: el.classList.contains('hidden'),
        summary: ((el.querySelector('summary') || {}).textContent || '').replace(/\s+/g, ' ').trim(),
        num: ((document.getElementById('jrDesignCount') || {}).textContent || '').replace(/\s+/g, ' ').trim(),
        bodyLen: (document.getElementById('jrDesign').innerHTML || '').length,
        knowSectIdx: [...document.querySelectorAll('#jrBody > details')].map(d => d.id)
      };
    });
    check('设计区块存在且未隐藏', !!(sect && sect.exists && !sect.hidden), JSON.stringify(sect));
    check('设计区块默认收起（details.open === false）', !!(sect && sect.open === false), JSON.stringify(sect && sect.open));
    // v2.28：正文第一节现在是「旅程生成质量评估」（jrDegradedWrap，用户要求放在最上面），
    // 原断言写死「设计区块必须是第一个 details」，会把新结构判成错。
    // 真正要守的是**相对顺序**：设计区块在基础知识点之前。
    check('设计区块排在「基础知识点」之前',
      !!(sect && sect.knowSectIdx
        && sect.knowSectIdx.indexOf('jrDesignSect') >= 0
        && sect.knowSectIdx.indexOf('jrKnowSect') > sect.knowSectIdx.indexOf('jrDesignSect')),
      JSON.stringify(sect && sect.knowSectIdx));
    check(`summary 数字实时算：模块 ${moduleN} 个 / 跳转 ${edgeIds.length} 处（与接口一致）`,
      !!(sect && new RegExp('6 段链路顺序 · ' + moduleN + ' 个模块 · ' + edgeIds.length + ' 处跳转').test(sect.summary)),
      (sect && sect.summary) + ' ｜ 期望 ' + moduleN + '/' + edgeIds.length);
    check('收起时也已渲染好内容（展开不用再等一次请求）', !!(sect && sect.bodyLen > 200), String(sect && sect.bodyLen));

    // 展开
    await page.click('#jrDesignSect > summary');
    await page.waitForTimeout(300);
    const opened = await page.evaluate(() => document.getElementById('jrDesignSect').open);
    check('点 summary 能展开', opened === true, String(opened));

    // ---------- 2. 前 3 步 / 后 3 步 与 order 首尾一致 ----------
    const lists = await page.evaluate(() => {
      const pick = sel => [...document.querySelectorAll(sel)].map(b => ({
        id: b.dataset.jrDesignGo,
        text: (b.textContent || '').replace(/\s+/g, ' ').trim()
      }));
      return {
        head: pick('#jrDesign .jr-design-head [data-jr-design-go]'),
        tail: pick('#jrDesign .jr-design-tail [data-jr-design-go]'),
        jumps: pick('#jrDesign .jr-design-jump'),
        text: (document.getElementById('jrDesign').textContent || '').replace(/\s+/g, ' ').trim()
      };
    });
    check('前 3 步的节点 id 与 journey.order 前三位一致',
      JSON.stringify(lists.head.map(x => x.id)) === JSON.stringify(order.slice(0, 3)),
      JSON.stringify({ ui: lists.head.map(x => x.id), api: order.slice(0, 3) }));
    check('后 3 步的节点 id 与 journey.order 后三位一致',
      JSON.stringify(lists.tail.map(x => x.id)) === JSON.stringify(order.slice(-3)),
      JSON.stringify({ ui: lists.tail.map(x => x.id), api: order.slice(-3) }));
    check('前 3 步每条都写清了「标题（文件:行 · 类型）」（不是空白或只有 id）',
      lists.head.length === 3 && lists.head.every(x => /（.+·\s*(业务代码|测试代码|文档|注释|配置|样式)）/.test(x.text)),
      JSON.stringify(lists.head.map(x => x.text)));
    check('三块标题齐全（①②③）', /① 排序原则/.test(lists.text) && /② 本次实际是怎么排的/.test(lists.text)
      && /③ 怎么判断这条线合不合理/.test(lists.text), lists.text.slice(0, 120));
    check('②里写清了模块数与模块名、跳转处数',
      new RegExp(moduleN + ' 个模块').test(lists.text) && new RegExp(edgeIds.length + ' 处跳过说明').test(lists.text),
      lists.text.slice(0, 400));
    check('③ 三条自检都给了「本次情况」（第 1 步是什么 / 跨文件跳转数 / 末尾非业务代码数）',
      /第 1 步是/.test(lists.text) && /跨文件跳转/.test(lists.text) && /末尾 3 步里有/.test(lists.text),
      lists.text.slice(-260));
    check('末尾给了可行动的一步（拖 ⋮⋮ 改顺序 / 重新生成）',
      /拖 ⋮⋮ 改顺序/.test(lists.text) && /重新生成/.test(lists.text), lists.text.slice(-160));
    // 把实际渲染出来的文案打一份：这份区块的「产品价值」全在文案里，QA/文档核对时用得着
    console.log('  · 设计区块实际文案：\n    ' + lists.text.replace(/(①|②|③)/g, '\n    $1'));

    // ---------- 3. 跳转条目可点击并跳到对应节点 ----------
    check('跳转条目数量与 edges 一致（最多列 3 条）', lists.jumps.length === Math.min(3, edgeIds.length),
      JSON.stringify({ ui: lists.jumps.length, api: edgeIds.length }));
    const before = await page.evaluate(() => {
      const on = document.querySelector('#jrFlow .jr-node.on');
      return on ? on.dataset.jrId : '';
    });
    const jumpTarget = edgeIds[edgeIds.length - 1];   // 取一条不是当前节点的（edges 里不会有第一处）
    let clickErr = '';
    try {
      await page.click(`#jrDesign .jr-design-jump[data-jr-design-go="${jumpTarget}"]`, { timeout: 8000 });
      await page.waitForTimeout(600);
    } catch (e) {
      // 旧版没有这个条目：记成失败继续往下跑（红要红得完整，不要在第一处红就整体抛出去）
      clickErr = String(e.message || e).split('\n')[0];
    }
    const after = await page.evaluate(() => {
      const on = document.querySelector('#jrFlow .jr-node.on');
      return on ? on.dataset.jrId : '';
    });
    check('点跳转条目后，走读顺序区当前节点切到目标节点',
      after === jumpTarget && after !== before, JSON.stringify({ before, after, jumpTarget, clickErr }));

    // ---------- 4. knowledgeWhyEmpty='model-none' 的空态文案 ----------
    const mkStub = stats => ({
      v: 'stub', at: new Date().toISOString(), mode: 'model', model: 'stub',
      order: order.slice(),
      nodes: order.reduce((o, id) => {
        o[id] = { t: '占位改动', why: '占位导语', m: '改动模块A', k: 'biz' };
        return o;
      }, {}),
      edges: {}, modules: [{ n: '改动模块A', summary: '占位模块简介。' }],
      knowledge: [],
      stats: Object.assign({
        hunks: order.length, modules: 1, knowledge: 0, coversAll: true, patched: 0, degraded: null, note: ''
      }, stats || {})
    });
    await setJourneyStub(mkStub({ knowledgeWhyEmpty: 'model-none' }));
    await loadRepo(REPO, FILES);
    await openDrawer();
    const emptyTxt = await page.evaluate(() => (document.getElementById('jrKnows').textContent || '').replace(/\s+/g, ' ').trim());
    check('知识点空态按原因说：model-none 时含「模型这次没有给出」',
      /模型这次没有给出/.test(emptyTxt), emptyTxt.slice(0, 120));
    check('知识点空态不再武断说「没有必须补的组件 / 协议背景」（用户无法验证的结论）',
      !/没有必须补/.test(emptyTxt), emptyTxt.slice(0, 120));

    // 老数据（字段缺失）也不能再说「没有必须补」
    await setJourneyStub(mkStub({}));
    await loadRepo(REPO, FILES);
    await openDrawer();
    const oldTxt = await page.evaluate(() => (document.getElementById('jrKnows').textContent || '').replace(/\s+/g, ' ').trim());
    check('字段缺失（老数据）时说「旧数据未记录原因」，同样不含「没有必须补」',
      /旧数据未记录原因/.test(oldTxt) && !/没有必须补/.test(oldTxt), oldTxt.slice(0, 120));

    // 'degraded' 这个取值覆盖多种降级：其中 nodes-missing（骨架成功、逐处导语全缺）顺序并没有降级，
    // 说「顺序降级生成」会误导 —— 要按 stats.degraded 再细分一层（不用改后端契约，信息已有）
    await setJourneyStub(mkStub({ knowledgeWhyEmpty: 'degraded', degraded: 'nodes-missing' }));
    await loadRepo(REPO, FILES);
    await openDrawer();
    const nmTxt = await page.evaluate(() => (document.getElementById('jrKnows').textContent || '').replace(/\s+/g, ' ').trim());
    check('knowledgeWhyEmpty=degraded 且 degraded=nodes-missing 时，不说「顺序降级」（顺序其实是模型给的）',
      /逐处导语全部缺失/.test(nmTxt) && !/走读顺序降级生成/.test(nmTxt), nmTxt.slice(0, 140));

    await setJourneyStub(mkStub({ knowledgeWhyEmpty: 'degraded', degraded: 'order-by-path' }));
    await loadRepo(REPO, FILES);
    await openDrawer();
    const obpTxt = await page.evaluate(() => (document.getElementById('jrKnows').textContent || '').replace(/\s+/g, ' ').trim());
    check('knowledgeWhyEmpty=degraded 且 degraded=order-by-path 时，说「走读顺序降级生成」',
      /走读顺序降级生成/.test(obpTxt), obpTxt.slice(0, 140));

    // ---------- 5. knowledgePatched > 0 时的计数标记 ----------
    await setJourneyStub(Object.assign(mkStub({ knowledgePatched: 1 }), {
      knowledge: [
        { lv: '概念', t: '概念甲', short: '甲', full: [['定义', '甲']], why: '甲', where: 'a1.js:1' },
        { lv: '组件', t: '组件乙', short: '乙', full: [['定义', '乙']], why: '乙', where: 'a2.js:1' }
      ]
    }));
    await loadRepo(REPO, FILES);
    await openDrawer();
    const knowCount = await page.evaluate(() => (document.getElementById('jrKnowCount').textContent || '').replace(/\s+/g, ' ').trim());
    check('knowledgePatched>0 时知识点计数旁标出「（其中 1 条为补生成）」',
      /2 条/.test(knowCount) && /其中 1 条为补生成/.test(knowCount), knowCount);

    // ---------- 6. 竞态：抽屉已经打开时，「想打开旅程」必须安全成功（v2.33.1） ----------
    // 用户现场（本次要修的真实问题）：上次看走读旅程时抽屉是开着的 → 关掉浏览器 → 下次打开页面、
    // 加载完 diff → 平台自己把抽屉展开（jrMaybeAutoOpen），同时 styles.css 的
    // `.jr-rail.open .jr-tab { display: none }` 把入口按钮藏了起来 → 用户在这个瞬间去点入口，
    // 点了没反应（点的是一个已经 display:none 的元素）。
    // 这一节不看「点的哪个元素」，只看「想打开旅程」这个意图最终有没有达成。
    await loadRepo(REPO, FILES);
    const raceKey = stubKeys[0] || '';
    check('拿到前端实际使用的评审 key（用于写「抽屉上次是打开的」）', !!raceKey, String(raceKey));
    // 位置记忆的键就是 `crv_jr_<state.key>`（app.js 的 jrStoreKey / jrReadPos）
    await page.evaluate(k => {
      localStorage.setItem('crv_jr_' + k, JSON.stringify({
        open: true, cur: '', tier: 0, kind: 'all', scrollTop: 0,
        sections: { des: false, know: false, mod: false, flow: false }
      }));
    }, raceKey);
    // 重新打开页面 = 用户「下次打开页面」。差异加载完成后应当自动展开抽屉。
    await loadRepo(REPO, FILES);
    const autoOpened = await page.waitForFunction(() => {
      const d = document.getElementById('jrDrawer');
      const r = document.getElementById('jrRail');
      return !!(d && r && !d.classList.contains('hidden') && r.classList.contains('open'));
    }, null, { timeout: 15000 }).then(() => true).catch(() => false);
    check('回放用户现场：上次抽屉是开着的 → 加载完 diff 后自动展开（jrMaybeAutoOpen 没被改坏）',
      autoOpened);

    // 此刻入口按钮确实被 CSS 藏起来了 —— 这正是「点了没反应」的成因，先把它固定下来
    const tabState = await page.evaluate(() => {
      const t = document.getElementById('jrTab');
      const cs = t ? getComputedStyle(t) : null;
      return {
        exists: !!t,
        display: cs ? cs.display : '',
        rects: t ? t.getClientRects().length : -1,
        disabled: t ? t.disabled : null,
        title: t ? t.title : ''
      };
    });
    check('复现：抽屉打开后入口 #jrTab 被 CSS 隐藏（display:none，命中区为 0）',
      tabState.exists && tabState.display === 'none' && tabState.rects === 0,
      JSON.stringify(tabState));

    // 点这个「已经消失的入口」必然失败：这就是用户看到的现象，不是用户操作有误
    let blindClickErr = '';
    try {
      await page.click('#jrTab', { timeout: 1500 });
    } catch (e) {
      blindClickErr = String(e.message || e).split('\n')[0];
    }
    check('复现：抽屉打开时去点被隐藏的入口，点击一定失败（= 用户看到「点了没反应」）',
      /[Tt]imeout|not visible|not stable/i.test(blindClickErr), blindClickErr);

    // 修复后：有一个不依赖可见元素的稳定入口，且已打开时是幂等的（不重画、不动滚动 = 不闪）
    const apiRes = await page.evaluate(() => {
      const api = window.ArgusJourney;
      if (!api || typeof api.open !== 'function' || typeof api.isOpen !== 'function') return { hasApi: false };
      const body = document.getElementById('jrBody');
      const htmlBefore = body.innerHTML;
      const scrollBefore = body.scrollTop;
      const r1 = api.open();                    // 已打开 → 幂等成功
      const r2 = api.open({ by: 'user' });      // 再来一次（用户连点）也一样
      return {
        hasApi: true, r1, r2,
        stillOpen: api.isOpen(),
        hidden: document.getElementById('jrDrawer').classList.contains('hidden'),
        sameHtml: body.innerHTML === htmlBefore,
        sameScroll: body.scrollTop === scrollBefore
      };
    });
    check('抽屉已打开时，稳定入口 window.ArgusJourney.open() 幂等成功：不抛异常、不重复打开、不重画（不闪）',
      !!(apiRes.hasApi && apiRes.r1 && apiRes.r1.ok && apiRes.r1.already === true
        && apiRes.r2 && apiRes.r2.ok && apiRes.stillOpen && !apiRes.hidden
        && apiRes.sameHtml && apiRes.sameScroll),
      JSON.stringify(apiRes));

    // 状态与界面不一致时的自愈（历史上真实发生过，见 tests/ui/u5-controls.js 的注释：
    // 状态说开着、界面被藏起来，于是点入口只重画一次内容、抽屉仍然藏着 = 点了没反应）
    const healed = await page.evaluate(() => {
      const d = document.getElementById('jrDrawer');
      d.classList.add('hidden');            // 只藏 DOM，不动应用状态（模拟两者不一致）
      const r = window.ArgusJourney.open();
      return {
        r,
        hidden: d.classList.contains('hidden'),
        railOpen: document.getElementById('jrRail').classList.contains('open'),
        tabVisible: document.getElementById('jrTab').getClientRects().length > 0
      };
    });
    check('状态说已打开、界面却被藏起来时，入口会自愈成「打开且可见」（不再点了没反应）',
      !!(healed.r && healed.r.ok && healed.r.already === false && !healed.hidden && healed.railOpen),
      JSON.stringify(healed));

    // 入口按钮彻底不在 DOM 里，也照样能打开旅程 —— 证明「打开旅程」不再依赖那个会消失的元素
    const noTab = await page.evaluate(() => {
      const api = window.ArgusJourney;
      api.close('test');
      const t = document.getElementById('jrTab');
      const parent = t && t.parentNode;
      if (t) t.remove();
      const r = api.open();
      const out = {
        r,
        open: api.isOpen(),
        hidden: document.getElementById('jrDrawer').classList.contains('hidden')
      };
      if (t && parent) parent.appendChild(t);      // 还原（后面的用例还要用它）
      return out;
    });
    check('入口按钮不在 DOM 里时也能打开旅程（打开动作不再依赖那个会消失的元素）',
      !!(noTab.r && noTab.r.ok && noTab.open && !noTab.hidden), JSON.stringify(noTab));
    // 把抽屉关回去，让后面的真实路径用例从「收起态」开始
    await page.evaluate(() => window.ArgusJourney.close('test'));
    await page.waitForFunction(() => document.getElementById('jrDrawer').classList.contains('hidden'),
      null, { timeout: 5000 }).catch(() => null);

    // ---------- 真实路径：knowledgeWhyEmpty / knowledgePatched 由后端算出来 ----------
    // 上面 4/5 是桩（只考前端怎么呈现），这里再跑两条真实路径，确保字段名与取值没漂。
    await page.unroute(/\/api\/journey\?key=/, stubHandler).catch(() => {});
    stubHandler = null;
    await loadRepo(REPO_NOKNOW, ['k1.js', 'k2.js']);
    await genJourney();
    // v2.29.1：原来是 20×200ms≈4s 轮询取产物。旅程刚生成完到落盘 readable 之间
    // 在负载下可能超过 4s，于是 apiNo 为 null、断言假红。改为最多等 60s。
    const fetchJourney = async (limitMs) => {
      const deadline = Date.now() + (limitMs || 60000);
      while (Date.now() < deadline) {
        const list = await httpJson(port, 'GET', '/api/history');
        const first = (list.json && list.json.items && list.json.items[0]) || null;
        if (first && first.key) {
          const j = await httpJson(port, 'GET', '/api/journey?key=' + first.key);
          if (j && j.json && j.json.journey) return j;
        }
        await sleep(300);
      }
      return null;
    };
    const apiNo = await fetchJourney(60000);
    const jNo = apiNo && apiNo.json && apiNo.json.journey;
    check('真实路径：模型与补料都没给知识点时，后端标 knowledgeWhyEmpty=model-none',
      !!(jNo && jNo.stats && jNo.stats.knowledgeWhyEmpty === 'model-none'),
      JSON.stringify(jNo && jNo.stats));
    await openDrawer();
    const noKnowTxt = await page.evaluate(() => (document.getElementById('jrKnows').textContent || '').replace(/\s+/g, ' ').trim());
    check('真实路径：知识点空态说「模型这次没有给出基础知识」，不再武断说「没有必须补」',
      /模型这次没有给出/.test(noKnowTxt) && !/没有必须补/.test(noKnowTxt), noKnowTxt.slice(0, 120));

    await loadRepo(REPO_PATCH, ['p1.js', 'p2.js']);
    await genJourney();
    const apiPatch = await fetchJourney(60000);
    const jPatch = apiPatch && apiPatch.json && apiPatch.json.journey;
    check('真实路径：骨架没给、补料给到时，后端记 knowledgePatched>0 且 knowledgeWhyEmpty 为空',
      !!(jPatch && jPatch.stats && jPatch.stats.knowledgePatched > 0 && jPatch.stats.knowledgeWhyEmpty === ''),
      JSON.stringify(jPatch && jPatch.stats));
    await openDrawer();
    const patchCount = await page.evaluate(() => (document.getElementById('jrKnowCount').textContent || '').replace(/\s+/g, ' ').trim());
    check('真实路径：补生成的知识点在计数旁如实标出（不把补料冒充模型一次给出）',
      /其中 \d+ 条为补生成/.test(patchCount), patchCount);

    check('无前端脚本错误', errs.length === 0, errs.slice(0, 3).join(' | '));
  } catch (e) {
    console.error('异常：', e.message);
    results.push(false);
  } finally {
    try { if (browser) await browser.close(); } catch (e) { /* 忽略 */ }
    try { if (server && !server.killed) server.kill('SIGKILL'); } catch (e) { /* 忽略 */ }
    try { if (fake && fake.srv) fake.srv.close(); } catch (e) { /* 忽略 */ }
    try { fs.rmSync(WORK, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }
  const fail = results.filter(x => !x).length;
  console.log('\n结果：' + (results.length - fail) + ' 通过，' + fail + ' 失败（' + ((Date.now() - t0) / 1000).toFixed(1) + 's）');
  process.exit(fail ? 1 : 0);
})();
