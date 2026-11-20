// test/ui_journey_degrade.js —— 旅程「失败要如实说」+「diff 顺序不受旅程影响」（v2.15.8）
//
// 用户报两件事：
//  ① 抽屉里「已补齐 165 处」、知识点 0 条、模块「未归类」，节点悬停没有任何说明；
//  ② 走读旅程看起来就是 diff 顺序，想知道「有旅程之后 diff 是不是按旅程重排了」。
//
// ① 的根因：模型/agent 返回 {"order":[]} 时旧逻辑仍走「成功」分支 → 全部节点靠服务端补齐、
//    mode 还标「本地 agent 深读」。现在改为 degraded='skeleton-invalid'（mode=rule），
//    并且悬停会明确说明「这一处没有导语 + 为什么」。
// ② 结论：**diff 永不重排**（重排等于改代码评审的坐标系，没人能对着 review）。本用例用
//    「模型返回倒序」来证明：旅程顺序倒过来，diff 的 DOM 顺序仍是 git 顺序。
//
// 用法：NODE_PATH=<node_modules> node test/ui_journey_degrade.js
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
  console.error('缺少 playwright-core（' + e.message + '）\n提示：NODE_PATH=<node_modules 所在目录> node test/ui_journey_degrade.js');
  process.exit(2);
}

const APP_SRC = path.join(__dirname, '..');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-jrdeg-'));
const APP = path.join(WORK, 'app');
const DATA = path.join(WORK, 'data');
const REPO_BAD = path.join(WORK, 'repo_bad');     // 场景①：模型给空 order
const REPO_REV = path.join(WORK, 'repo_rev');     // 场景②：模型给倒序
const REPO_NODES = path.join(WORK, 'repo_nodes'); // 场景③：顺序有效、节点文案全缺
const WANT_PORT = Number(process.env.PORT || 8891);
const EXE = process.env.CHROME_PATH || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';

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

// 假模型：按 prompt 里的标记区分场景；skeleton 与 meat 按「输出格式」段里的字段名区分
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
      let content;
      if (!isMeat) {
        // 骨架
        if (/DEGRADE_MARK/.test(text)) {
          content = '{"order":[],"modules":[],"knowledge":[]}';           // ① 模型什么都没给
        } else if (/NODES_MARK/.test(text)) {
          content = JSON.stringify({                                     // ③ 顺序给了、模块给了，但节点文案全缺
            order: ids, modules: [{ n: '占位模块', summary: '顺序由模型给出，但每个节点的文案没给。' }], knowledge: []
          });
        } else {
          content = JSON.stringify({                                     // ② 倒序（与 diff 顺序相反）
            order: [...ids].reverse(),
            modules: [{ n: '反转模块', summary: '为了证明 diff 不会被旅程重排而故意把顺序倒过来。' }],
            knowledge: [{ lv: '概念', t: '演示概念', short: '仅用于测试', full: [['定义', '测试']], why: '测试', where: 'x.js:1' }]
          });
        }
      } else if (/NODES_MARK/.test(text)) {
        content = JSON.stringify({ nodes: {}, edges: {} });              // ③ 填肉阶段什么都不给
      } else {
        // 填肉
        const nodes = {};
        for (const id of ids) nodes[id] = { t: '这一处改动', why: 'WHY_MARK：先读它是因为它在调用链上游', m: '反转模块' };
        content = JSON.stringify({ nodes, edges: {} });
      }
      await sleep(150);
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
    console.log('旅程降级如实说 + diff 不被旅程重排（v2.15.8）');
    buildRepo(REPO_BAD, ['a1.js', 'a2.js'], 'DEGRADE_MARK');
    buildRepo(REPO_REV, ['z1.js', 'z2.js'], 'ORDER_MARK');
    buildRepo(REPO_NODES, ['n1.js', 'n2.js'], 'NODES_MARK');
    fake = await startFakeModel();
    fs.mkdirSync(APP, { recursive: true });
    execFileSync('rsync', ['-a', '--exclude', 'data', APP_SRC + '/', APP + '/'], { stdio: 'pipe' });
    fs.writeFileSync(path.join(APP, 'config.yaml'), 'title: JRDEG\nauth:\n  enabled: false\n', 'utf8');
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

    const loadRepo = async repo => {
      await page.goto(BASE, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(400);
      if (await page.evaluate(() => document.getElementById('cfgSection').classList.contains('folded'))) {
        await page.click('#btnCfgFold');
        await page.waitForTimeout(250);
      }
      await page.fill('#repoPath', repo);
      await page.click('#btnLoadRepo');
      await page.waitForFunction(() => !document.getElementById('baseBranch').disabled, null, { timeout: 20000 });
      await page.waitForTimeout(700);
      await page.fill('#baseBranch', 'main');
      await page.fill('#targetBranch', 'feature');
      await page.click('#btnDiff');
      await page.waitForFunction(() => document.querySelectorAll('#fileTree .titem.file').length === 2, null, { timeout: 30000 });
      await page.waitForTimeout(300);
    };
    // 用「重新生成」入口（内部走 /api/journey/generate），确认窗是 #jrCostMask
    const genJourney = async () => {
      const open = await page.evaluate(() => !document.getElementById('jrDrawer').classList.contains('hidden'));
      if (!open) { await page.click('#jrTab'); await page.waitForTimeout(400); }
      await page.click('#jrRegen');
      const mask = await page.waitForFunction(() => {
        const el = document.getElementById('jrCostMask');
        return el && !el.classList.contains('hidden');
      }, null, { timeout: 8000 }).catch(() => null);
      if (mask) await page.click('#jrCostYes');
      let seen = 0;
      for (let i = 0; i < 160; i++) {
        const n = await page.evaluate(() => document.querySelectorAll('#jrFlow .jr-node').length);
        if (n > 0) { seen = n; break; }
        await page.waitForTimeout(250);
      }
      await page.waitForTimeout(500);
      return seen;
    };

    // ---------- 场景①：模型给空 order ----------
    await loadRepo(REPO_BAD);
    const nodes1 = await genJourney();
    check('场景①：旅程仍然全量渲染（顺序完整，节点数 = 2）', nodes1 === 2, String(nodes1));
    // 从接口确认账目（比翻 DOM 可靠）：取历史记录里最新一条对应的 key
    let jrApi = null;
    for (let i = 0; i < 20; i++) {
      const list = await httpJson(port, 'GET', '/api/history');
      const first = (list.json && list.json.items && list.json.items[0]) || null;
      if (first && first.key) { jrApi = await httpJson(port, 'GET', '/api/journey?key=' + first.key); break; }
      await sleep(200);
    }
    check('场景①：接口里 mode=rule 且 degraded=skeleton-invalid（不再谎称「本地 agent 深读」）',
      !!(jrApi && jrApi.json && jrApi.json.journey && jrApi.json.journey.mode === 'rule'
        && jrApi.json.journey.stats && jrApi.json.journey.stats.degraded === 'skeleton-invalid'),
      JSON.stringify(jrApi && jrApi.json && jrApi.json.journey && { mode: jrApi.json.journey.mode, st: jrApi.json.journey.stats }));
    check('场景①：降级路径不把节点记成「补齐」（服务端生成的，patched=0）',
      !!(jrApi && jrApi.json && jrApi.json.journey && jrApi.json.journey.stats
        && jrApi.json.journey.stats.patched === 0),
      JSON.stringify(jrApi && jrApi.json && jrApi.json.journey && jrApi.json.journey.stats));

    const ui1 = await page.evaluate(() => ({
      deg: (document.getElementById('jrDegraded') || {}).textContent || '',
      degHidden: document.getElementById('jrDegraded').classList.contains('hidden'),
      patch: (document.getElementById('jrPatchChip') || {}).textContent || '',
      patchHidden: document.getElementById('jrPatchChip').classList.contains('hidden'),
      mods: (document.getElementById('jrModules') || {}).textContent || '',
      tip: (document.getElementById('jrFlowTip') || {}).textContent || ''
    }));
    check('场景①：抽屉里出现降级提示（顺序生成失败）', !ui1.degHidden && /顺序生成失败/.test(ui1.deg), JSON.stringify(ui1.deg));
    check('场景①：降级时不显示「已补齐 N 处」chip（那是模型漏给才有的口径）',
      ui1.patchHidden === true && !/补齐/.test(ui1.patch), JSON.stringify({ hidden: ui1.patchHidden, text: ui1.patch }));
    check('场景①：模块区是规则模式的「根目录」并说明按文件与行号排列（不谎称是模型分好的模块）',
      /根目录/.test(ui1.mods) && /按文件与行号|文件与行号顺序/.test(ui1.mods), ui1.mods.slice(0, 100));
    check('场景①：提示行不再承诺「悬停看为什么」（改成说明没有导语）', /没有逐处导语/.test(ui1.tip), ui1.tip.slice(0, 60));

    // 悬停第一个节点 → 浮层必须出现并说明原因（以前是静默不弹）
    await page.hover('#jrFlow .jr-node');
    let tipText = '';
    for (let i = 0; i < 20; i++) {
      tipText = await page.evaluate(() => {
        const t = document.getElementById('jrTip');
        return t && !t.classList.contains('hidden') ? t.textContent : '';
      });
      if (tipText) break;
      await sleep(150);
    }
    check('场景①：悬停有反馈（说明「这一处没有为什么」+ 原因 + 怎么补），而不是什么都不弹',
      /这一处没有「为什么现在读这里」/.test(tipText) && /重新生成/.test(tipText), tipText.slice(0, 100));

    // ---------- 场景③：顺序给了、节点文案全缺（用户截图那种「已补齐 165 处」） ----------
    await loadRepo(REPO_NODES);
    const nodes3 = await genJourney();
    check('场景③：旅程渲染 2 个节点', nodes3 === 2, String(nodes3));
    let jrApi3 = null;
    for (let i = 0; i < 20; i++) {
      const list = await httpJson(port, 'GET', '/api/history');
      const first = (list.json && list.json.items && list.json.items[0]) || null;
      if (first && first.key) { jrApi3 = await httpJson(port, 'GET', '/api/journey?key=' + first.key); break; }
      await sleep(200);
    }
    const jr3 = jrApi3 && jrApi3.json && jrApi3.json.journey;
    check('场景③：如实标 degraded=nodes-missing（顺序是模型的，导语全缺）',
      !!(jr3 && jr3.stats && jr3.stats.degraded === 'nodes-missing'), JSON.stringify(jr3 && jr3.stats));
    check('场景③：patched === 节点数（全部靠补齐）',
      !!(jr3 && jr3.stats.patched === jr3.order.length), JSON.stringify(jr3 && jr3.stats));
    const ui3 = await page.evaluate(() => ({
      deg: (document.getElementById('jrDegraded') || {}).textContent || '',
      degHidden: document.getElementById('jrDegraded').classList.contains('hidden'),
      patch: (document.getElementById('jrPatchChip') || {}).textContent || '',
      mods: (document.getElementById('jrModules') || {}).textContent || ''
    }));
    check('场景③：降级条说明「只拿到了阅读顺序、逐处导语缺失」',
      !ui3.degHidden && /只拿到了阅读顺序/.test(ui3.deg), ui3.deg);
    check('场景③：补齐 chip 说「全部 2 处为补齐」（不把全量补齐伪装成小瑕疵）',
      /全部 2 处为补齐/.test(ui3.patch), ui3.patch);
    check('场景③：模块区说明「本次没有模块划分」，不再显示一个叫「未归类」的模块',
      /没有模块划分/.test(ui3.mods), ui3.mods.slice(0, 100));
    await page.hover('#jrFlow .jr-node');
    let tip3 = '';
    for (let i = 0; i < 20; i++) {
      tip3 = await page.evaluate(() => {
        const t = document.getElementById('jrTip');
        return t && !t.classList.contains('hidden') ? t.textContent : '';
      });
      if (tip3) break;
      await sleep(150);
    }
    check('场景③：悬停说明「没有导语」并指出是模型只给了顺序', /没有「为什么现在读这里」/.test(tip3) && /只拿到了顺序/.test(tip3), tip3.slice(0, 100));

    // ---------- 场景②：模型给倒序 → diff 不能被重排 ----------
    await loadRepo(REPO_REV);
    const nodes2 = await genJourney();
    check('场景②：旅程渲染 2 个节点', nodes2 === 2, String(nodes2));
    let jrApi2 = null;
    for (let i = 0; i < 20; i++) {
      const list = await httpJson(port, 'GET', '/api/history');
      const first = (list.json && list.json.items && list.json.items[0]) || null;
      if (first && first.key) { jrApi2 = await httpJson(port, 'GET', '/api/journey?key=' + first.key); break; }
      await sleep(200);
    }
    const jr2 = jrApi2 && jrApi2.json && jrApi2.json.journey;
    check('场景②：模型顺序生效（mode=model 且没有降级）',
      !!(jr2 && jr2.mode === 'model' && !(jr2.stats && jr2.stats.degraded)),
      JSON.stringify(jr2 && { mode: jr2.mode, st: jr2.stats }));
    check('场景②：节点带上了导语（悬停有内容）',
      !!(jr2 && jr2.nodes && jr2.order.every(id => (jr2.nodes[id] || {}).why)), JSON.stringify(jr2 && jr2.order.map(id => (jr2.nodes[id] || {}).why)));

    // diff DOM 顺序 vs 旅程顺序
    const orderInfo = await page.evaluate(() => {
      const domIds = [];
      const seen = new Set();
      document.querySelectorAll('#diffView tr.hunk-row[data-hunk-id]').forEach(tr => {
        const id = tr.dataset.hunkId;
        if (!seen.has(id)) { seen.add(id); domIds.push(id); }
      });
      const domFirstFile = (document.querySelector('#diffView tr.hunk-row[data-hunk-id]') || {})
        .closest('.file-block') ? document.querySelector('#diffView .file-block').dataset.path : '';
      return { domIds, domFirstFile };
    });
    check('场景②：diff 的 DOM 顺序仍是 git 顺序（第一个 hunk 属于 z1.js）',
      orderInfo.domIds.length === 2 && orderInfo.domFirstFile === 'z1.js', JSON.stringify(orderInfo));
    check('场景②：旅程顺序与 diff 顺序**相反**（证明 diff 没有按旅程重排）',
      !!(jr2 && jr2.order[0] === orderInfo.domIds[1] && jr2.order[1] === orderInfo.domIds[0]),
      JSON.stringify({ journey: jr2 && jr2.order, dom: orderInfo.domIds }));

    // 点旅程第一个节点 → 跳到的是 z2.js（旅程顺序的起点），而 DOM 里它排在后面
    await page.click('#jrFlow .jr-node');
    await page.waitForTimeout(600);
    const jumped = await page.evaluate(() => {
      const on = document.querySelector('#jrFlow .jr-node.on');
      return on ? on.dataset.jrId : '';
    });
    check('场景②：点节点跳的是旅程顺序里的那一处（不是 DOM 第一处）',
      !!jumped && jumped === (jr2 && jr2.order[0]), JSON.stringify({ jumped, first: jr2 && jr2.order[0] }));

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
