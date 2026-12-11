// test/ui_journey_degrade.js —— 旅程「失败要如实说」+「diff 顺序不受旅程影响」（v2.15.8）
//
// 用户报两件事：
//  ① 抽屉里「已补齐 165 处」、知识点 0 条、模块「未归类」，节点悬停没有任何说明；
//  ② 走读旅程看起来就是 diff 顺序，想知道「有旅程之后 diff 是不是按旅程重排了」。
//
// ① 的根因：模型/agent 返回 {"order":[]} 时旧逻辑仍走「成功」分支 → 全部节点靠服务端补齐、
//    mode 还标「本地 agent 深读」。现在标为 degraded='skeleton-invalid'，mode 保留实际参与生成的模型或 agent，
//    并且悬停会明确说明「这一处没有导语 + 为什么」。
// ② 结论：**diff 永不重排**（重排等于改代码评审的坐标系，没人能对着 review）。本用例用
//    「模型返回倒序」来证明：旅程顺序倒过来，diff 的 DOM 顺序仍是 git 顺序。
//
// 用法：NODE_PATH=<node_modules> node test/ui_journey_degrade.js
'use strict';
const assert = require('node:assert/strict');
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
const REPO_JSON = path.join(WORK, 'repo_badjson'); // 场景⑦：配了模型，但模型输出不是合法 JSON（用户截图那种）
const REPO_PART = path.join(WORK, 'repo_part');   // 场景⑧：骨架分批，其中一批失败（partial-order 真实路径）
const WANT_PORT = Number(process.env.PORT || 8891);
const EXE = process.env.CHROME_PATH || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';

const results = [];
const check = (n, c, extra) => { results.push(!!c); console.log((c ? '  ✓ ' : '  ✗ ') + n + (!c && extra ? ' —— ' + extra : '')); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// files 里的条目可以写成 'name.js|MARKER'，给这个文件单独一个标记（场景⑧要「只有一批失败」）
function buildRepo(dir, files, marker) {
  fs.mkdirSync(dir, { recursive: true });
  const nameOf = f => { const i = String(f).indexOf('|'); return i < 0 ? String(f) : String(f).slice(0, i); };
  const markOf = f => { const i = String(f).indexOf('|'); return i < 0 ? marker : String(f).slice(i + 1); };
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, stdio: 'pipe' });
  g('init', '-q', '-b', 'main');
  for (const f of files) fs.writeFileSync(path.join(dir, nameOf(f)), `export const v = 1; // ${markOf(f)}\n`);
  g('add', '.'); g('commit', '-q', '-m', 'base');
  g('checkout', '-q', '-b', 'feature');
  for (const f of files) fs.writeFileSync(path.join(dir, nameOf(f)), `export const v = 2; // ${markOf(f)}\n`);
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
      // v2.16.0 骨架分批（改动数 > CRG_SKELETON_BATCH）分两段调用：
      //   阶段一只排文件（输出格式里有 "files"），阶段二只排批内（正文写着「只排本批内部的阅读顺序」）
      const isFileStage = /"files":\s*\[/.test(text);
      const isInnerStage = !isMeat && !isFileStage && /只排本批内部的阅读顺序/.test(text);
      let content;
      if (isFileStage) {
        // ⑧ 阶段一：按 prompt 里给的文件逐个回（顺序照抄），并给出模块简介
        const files = [...new Set([...text.matchAll(/\[FILE\]\s+([^\s]+)/g)].map(m => m[1]))];
        content = JSON.stringify({
          files,
          modules: [{ n: '部分降级模块', summary: '一个文件排好了、另一个文件那批失败了，用来验证部分降级。' }],
          knowledge: []
        });
      } else if (isInnerStage) {
        // ⑧ 阶段二：带 PARTFAIL_MARK 的那一批故意回非 JSON（模拟该批被截断），其余批正常给顺序
        content = /PARTFAIL_MARK/.test(text)
          ? '抱歉，这一批我排不出来：{"order":["p2'
          : JSON.stringify({ order: ids });
      } else if (!isMeat) {
        // 骨架
        if (/BADJSON_MARK/.test(text)) {
          // ⑦ 配了模型但产出不是 JSON（输出被截断 / 夹了解释文字）→ 真实路径应降级为 order-by-path
          content = '抱歉，这次输出被截断了：{"order":["j1';
        } else if (/DEGRADE_MARK/.test(text)) {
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
    buildRepo(REPO_JSON, ['j1.js', 'j2.js'], 'BADJSON_MARK');
    buildRepo(REPO_PART, ['p1.js|OK_MARK', 'p2.js|PARTFAIL_MARK'], 'X');
    fake = await startFakeModel();
    fs.mkdirSync(APP, { recursive: true });
    execFileSync('rsync', ['-a', '--exclude', 'data', APP_SRC + '/', APP + '/'], { stdio: 'pipe' });
    fs.writeFileSync(path.join(APP, 'config.yaml'), 'title: JRDEG\nauth:\n  enabled: false\n', 'utf8');
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(path.join(DATA, 'settings.json'), JSON.stringify({
      provider: 'custom', baseUrl: 'http://127.0.0.1:' + fake.port, apiKey: 'k', model: 'stub',
      reviewModels: [], reviewAgents: []
    }, null, 2), 'utf8');
    // 起实例（可带额外环境变量）：场景⑧要重启一次、把骨架分批阈值压到 1
    let port = 0;
    const bootServer = async (extraEnv) => {
      // v2.28：端口探测必须带**超时**。
      // 实测偶发：机器负载高时，上一个实例 SIGKILL 后端口还没完全释放，
      // 此时 fetch 不是快速失败而是挂住（SYN 被吞），整个用例卡到 141s 才继续，
      // 场景⑧ 于是在错的时机读到 degraded=skeleton-invalid（看起来像功能坏了）。
      // 给每个探测加 800ms 超时，超时即视为「该端口不可用」，继续试下一个。
      for (let p = WANT_PORT; p < WANT_PORT + 12; p++) {
        let alive = false;
        try {
          const ctl = new AbortController();
          const timer = setTimeout(() => ctl.abort(), 800);
          try { await fetch('http://127.0.0.1:' + p + '/api/version', { signal: ctl.signal }); alive = true; }
          finally { clearTimeout(timer); }
        } catch (e) { alive = false; }
        if (!alive) { port = p; break; }
      }
      const proc = spawn(process.execPath, ['server.js', String(port)], {
        cwd: APP,
        env: Object.assign({}, process.env, { CRV_CONFIG: path.join(APP, 'config.yaml') }, extraEnv || {}),
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let log = '';
      let up = false;
      proc.stdout.on('data', d => { log += String(d); });
      proc.stderr.on('data', d => { log += String(d); });
      for (let i = 0; i < 80; i++) {
        try { const r = await httpJson(port, 'GET', '/api/version'); if (r.json && r.json.pid === proc.pid) { up = true; break; } } catch (e) { /* 等 */ }
        await sleep(150);
      }
      if (!up) throw new Error('实例没起来：\n' + log.slice(-600));
      return proc;
    };
    server = await bootServer();
    await httpJson(port, 'POST', '/api/site/init', { dataDir: DATA });
    console.log('  · 实例端口：' + port);

    browser = await chromium.launch({ headless: true, executablePath: EXE });
    let page, review, lastJourneyAt;
    const errs = [];
    const nodes = '#jrFlow .jr-node';
    const waitForOrder = (order, timeout) => page.waitForFunction(({ selector, order }) => {
      const ids = Array.from(document.querySelectorAll(selector), el => el.dataset.jrId);
      return ids.length > 0 && ids.length === order.length && ids.every((id, i) => id === order[i]);
    }, { selector: nodes, order }, { timeout });
    const openDrawer = async () => {
      const opened = await page.evaluate(() => window.ArgusJourney.open());
      assert.ok(opened.ok, opened.reason);
    };

    // 每个场景只恢复指定的仓库和分支。等页面自己读到比对与旅程，再核对两者属于同一个 key。
    const loadRepo = async (repo, stub) => {
      if (page) await page.close();
      const origin = 'http://127.0.0.1:' + port;
      const saved = { repo, base: 'main', target: 'feature', src: 'local' };
      page = await browser.newPage({
        viewport: { width: 1440, height: 900 },
        storageState: { cookies: [], origins: [{ origin, localStorage: [{ name: 'dw_state', value: JSON.stringify(saved) }] }] }
      });
      page.on('pageerror', e => errs.push('pageerror: ' + e.message));
      page.on('console', m => { if (m.type() === 'error' && !/status of 404/.test(m.text())) errs.push('console: ' + m.text()); });
      if (stub) {
        await page.route(origin + '/api/journey?key=' + stub.key, route => route.fulfill({
          json: { journey: stub.journey, progress: { visited: [], confirmed: [] } }
        }));
      }
      const [diff, read] = await Promise.all([
        page.waitForResponse(r => r.url() === origin + '/api/diff' && r.request().method() === 'POST'),
        page.waitForResponse(r => new URL(r.url()).pathname === '/api/journey' && r.request().method() === 'GET'),
        page.goto(origin, { waitUntil: 'domcontentloaded' })
      ]);
      review = await diff.json();
      assert.equal(review.repo, repo);
      assert.equal(review.base, 'main');
      assert.equal(review.target, 'feature');
      assert.equal(read.url(), origin + '/api/journey?key=' + review.key);
      assert.ok(read.ok(), '读取旅程失败：HTTP ' + read.status());
      const { journey } = await read.json();
      lastJourneyAt = journey?.at;
      if (stub) {
        assert.equal(review.key, stub.key);
        assert.deepEqual(journey, stub.journey, '页面应读到当前场景的桩');
        await waitForOrder(stub.journey.order, 90000);
      }
      await page.waitForFunction(() => document.querySelectorAll('#fileTree .titem.file').length === 2, null, { timeout: 30000 });
    };

    const submitJourney = async button => {
      const [response] = await Promise.all([
        page.waitForResponse(r => new URL(r.url()).pathname === '/api/journey/generate' && r.request().method() === 'POST'),
        page.click(button)
      ]);
      const result = await response.json();
      assert.ok(response.ok(), result.error);
      return result;
    };
    const genJourney = async () => {
      await openDrawer();
      const deadline = Date.now() + 90000;
      const url = 'http://127.0.0.1:' + port + '/api/journey?key=' + review.key;
      try {
        const [read] = await Promise.all([
          page.waitForResponse(async r => {
            if (r.url() !== url || !r.ok()) return false;
            const { journey } = await r.json();
            return !!journey?.at && journey.at !== lastJourneyAt;
          }, { timeout: 90000 }),
          (async () => {
            let result = await submitJourney('#jrRegen');
            if (result.needConfirm) result = await submitJourney('#jrCostYes');
            assert.ok(result.jobId, '旅程未入队：' + JSON.stringify(result));
            assert.equal(result.key, review.key);
          })()
        ]);
        const { journey } = await read.json();
        await waitForOrder(journey.order, Math.max(1, deadline - Date.now()));
        lastJourneyAt = journey.at;
        return { journey, count: await page.locator(nodes).count() };
      } catch (e) {
        const hint = await page.locator('#jrSub, #jrEmpty, .ph-what').allTextContents();
        throw new Error('当前旅程 ' + review.key + ' 未完成生成或渲染：' + e.message + '。页面提示：' + hint.join(' '));
      }
    };

    // nodes 故意不带 why —— 用户截图里就是「悬停任何节点都没有说明」
    const mkStubJourney = (ids, stats) => ({
      v: 'stub', at: new Date().toISOString(), mode: 'model', model: 'deepseek-chat',
      order: ids.slice(),
      nodes: ids.reduce((o, id) => { o[id] = { t: '这一处改动', m: '未归类', k: 'biz' }; return o; }, {}),
      edges: {},
      modules: [{ n: '未归类', summary: '测试桩提供的模块简介，只为验证降级信息怎么呈现。' }],
      knowledge: [],
      stats: Object.assign({
        hunks: ids.length, modules: 1, knowledge: 0, coversAll: true, patched: 0, degraded: null, note: ''
      }, stats || {})
    });
    const uiHead = () => page.evaluate(() => ({
      sub: ((document.getElementById('jrSub') || {}).textContent || '').replace(/\s+/g, ' ').trim(),
      deg: ((document.getElementById('jrDegraded') || {}).textContent || '').replace(/\s+/g, ' ').trim(),
      degHidden: document.getElementById('jrDegraded').classList.contains('hidden'),
      nodes: document.querySelectorAll('#jrFlow .jr-node').length
    }));
    const hoverTip = async () => {
      // 先移出节点并隐藏旧浮层，确保读到本次 mouseover 触发的文案。
      await page.mouse.move(0, 0);
      await page.evaluate(() => document.getElementById('jrTip')?.classList.add('hidden'));
      await page.locator('#jrFlow .jr-node[data-jr-id]').first().hover();
      let t = '';
      for (let i = 0; i < 20; i++) {
        t = await page.evaluate(() => {
          const el = document.getElementById('jrTip');
          return el && !el.classList.contains('hidden') ? (el.textContent || '').replace(/\s+/g, ' ').trim() : '';
        });
        if (t) break;
        await sleep(150);
      }
      return t;
    };

    // ---------- 场景①：模型给空 order ----------
    await loadRepo(REPO_BAD);
    const badKey = review.key;
    const badIds = review.files.flatMap(file => file.hunks.map(hunk => hunk.id));
    assert.equal(badIds.length, 2);
    assert.equal(new Set(badIds).size, 2, '桩应使用本次比对的两个不同 hunk ID');
    const { journey: jr1, count: nodes1 } = await genJourney();
    check('场景①：旅程仍然全量渲染（顺序完整，节点数 = 2）', nodes1 === 2, String(nodes1));
    // v2.16.0 契约变更：配了模型但模型调用失败时，mode **不再**是 'rule'（那是「压根没有模型」的口径），
    // 而是 'model' —— 因为有模型参与了这次生成，只是产出不可用。来源如实说的判据因此变成
    // 「mode 与 degraded 一起看」：mode=model + degraded=skeleton-invalid + note 有原因。
    check('场景①：接口如实反映「配了模型但模型产出不可用」（mode=model + degraded=skeleton-invalid + note 有人话原因），不再谎称「本地 agent 深读」',
      !!(jr1 && jr1.mode === 'model'
        && jr1.stats && jr1.stats.degraded === 'skeleton-invalid'
        && String(jr1.stats.note || '').length > 0),
      JSON.stringify(jr1 && { mode: jr1.mode, st: jr1.stats }));
    check('场景①：降级路径不把节点记成「补齐」（服务端生成的，patched=0）',
      !!(jr1 && jr1.stats
        && jr1.stats.patched === 0),
      JSON.stringify(jr1 && jr1.stats));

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

    // ---------- 场景①-真实路径：来源不能说谎 + 降级要给原因（用户截图那三处错） ----------
    // 这一组走的是**真实后端**（假模型 → 骨架不可用 → degrade），不是桩：
    // 用户看到的是「169 处改动 + 副标题『本地规则（无模型）』」，但这次其实配了 deepseek。
    const ui1h = await page.evaluate(() => ({
      sub: ((document.getElementById('jrSub') || {}).textContent || '').replace(/\s+/g, ' ').trim(),
      deg: ((document.getElementById('jrDegraded') || {}).textContent || '').replace(/\s+/g, ' ').trim()
    }));
    check('场景①-真实：配了模型但失败时，副标题不含「无模型」（改为「模型直连（降级…）」）',
      !/无模型/.test(ui1h.sub) && /模型直连（降级/.test(ui1h.sub), ui1h.sub);
    check('场景①-真实：降级条带「原因：」且来自后端 stats.note（不是只说一句「失败」）',
      /原因：/.test(ui1h.deg) && ui1h.deg.indexOf(String((jr1.stats || {}).note || 'xx')) >= 0,
      ui1h.deg);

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

    // ---------- 场景①b：同一份评审连续两次生成都降级 ----------
    // 用户反馈「点重新生成重试都没用」：连续降级说明再点一次大概率还是失败，
    // 降级条必须从「再试一次」升级成「先查配置」——否则用户只会无限重试。
    const { count: nodes1b } = await genJourney();
    check('场景①b：第二次生成仍然全量渲染（2 个节点，降级不影响完整性）', nodes1b === 2, String(nodes1b));
    await page.locator('#jrDegraded').getByText(/已经连续 2 次降级/).waitFor({ state: 'attached' });
    const degStreak = await page.evaluate(() => (document.getElementById('jrDegraded') || {}).textContent || '');
    check('场景①b：连续两次降级后，降级条追加「已经连续 2 次降级」并指向设置里的「测试模型」/本地 agent',
      /已经连续 2 次降级/.test(degStreak) && /测试模型/.test(degStreak) && /本地 agent/.test(degStreak),
      degStreak.slice(-140));

    // ---------- 场景③：顺序给了、节点文案全缺（用户截图那种「已补齐 165 处」） ----------
    await loadRepo(REPO_NODES);
    const { journey: jr3, count: nodes3 } = await genJourney();
    check('场景③：旅程渲染 2 个节点', nodes3 === 2, String(nodes3));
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
    check('场景③：降级条说明顺序已生成、逐处导语全部缺失',
      !ui3.degHidden && ui3.deg.includes('阅读顺序已生成，逐处导语全部缺失'), ui3.deg);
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
    check('场景③：悬停说明本节点缺少导语，归因于模型/agent 未产出逐处导语',
      tip3.includes('这一处没有「为什么现在读这里」') && tip3.includes('本次模型/agent 没有产出逐处导语') &&
      !tip3.includes('只拿到了顺序'), tip3);

    // ---------- 场景②：模型给倒序 → diff 不能被重排 ----------
    await loadRepo(REPO_REV);
    const { journey: jr2, count: nodes2 } = await genJourney();
    check('场景②：旅程渲染 2 个节点', nodes2 === 2, String(nodes2));
    check('场景②：模型顺序生效（mode=model 且没有降级）',
      !!(jr2 && jr2.mode === 'model' && !(jr2.stats && jr2.stats.degraded)),
      JSON.stringify(jr2 && { mode: jr2.mode, st: jr2.stats }));
    check('场景②：节点带上了导语（悬停有内容）',
      !!(jr2 && jr2.nodes && jr2.order.every(id => (jr2.nodes[id] || {}).why)), JSON.stringify(jr2 && jr2.order.map(id => (jr2.nodes[id] || {}).why)));

    // 这个断言要读真实的 diff DOM，等两个懒加载的文件都出现改动行。
    await page.waitForFunction(() => {
      const rows = document.querySelectorAll('#diffView tr.hunk-row[data-hunk-id]');
      return new Set(Array.from(rows, row => row.dataset.hunkId)).size === 2;
    }, null, { timeout: 30000 });
    const orderInfo = await page.evaluate(() => {
      const domIds = [];
      const seen = new Set();
      document.querySelectorAll('#diffView tr.hunk-row[data-hunk-id]').forEach(tr => {
        const id = tr.dataset.hunkId;
        if (!seen.has(id)) { seen.add(id); domIds.push(id); }
      });
      const firstRow = document.querySelector('#diffView tr.hunk-row[data-hunk-id]');
      const domFirstFile = firstRow?.closest('.file-block')?.dataset.path;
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

    // ============================================================
    // 场景⑦：真实路径 —— 配了模型，但模型输出不是合法 JSON（用户截图那种 169 处改动的现场）
    // 这一条走真实后端 + 假模型（不桩），断言用户看得见的三处：副标题来源、降级条原因、悬停归因。
    // ============================================================
    console.log('· 场景⑦：真实路径（模型输出不是合法 JSON → order-by-path）…');
    await loadRepo(REPO_JSON);
    const { journey: jr7, count: nodes7 } = await genJourney();
    check('场景⑦：旅程仍全量渲染（2 个节点，降级不影响完整性）', nodes7 === 2, String(nodes7));
    check('场景⑦：后端如实标 mode=model + degraded=order-by-path（不是 rule/无模型）',
      !!(jr7 && jr7.mode === 'model' && jr7.stats && jr7.stats.degraded === 'order-by-path'),
      JSON.stringify(jr7 && { mode: jr7.mode, st: jr7.stats }));
    check('场景⑦：后端给了人话原因 stats.note（说清是「不是合法 JSON」而不是只说「失败」）',
      !!(jr7 && jr7.stats && /不是合法 JSON|截断/.test(String(jr7.stats.note || ''))),
      JSON.stringify(jr7 && jr7.stats && jr7.stats.note));
    const ui7 = await uiHead();
    check('场景⑦：副标题不写「无模型」，而是「模型直连（降级，顺序按代码）」',
      !/无模型/.test(ui7.sub) && /模型直连（降级/.test(ui7.sub), ui7.sub);
    check('场景⑦：降级条出现「原因：<后端 note>」',
      /原因：/.test(ui7.deg) && ui7.deg.indexOf(String((jr7 && jr7.stats && jr7.stats.note) || '@@')) >= 0,
      ui7.deg);
    const tip7 = await hoverTip();
    check('场景⑦：悬停浮层不再说「模型漏给了它」（order-by-path 下没有这个说法），改为说明按代码顺序降级 + 原因 + 换模型/开 agent',
      !/模型漏给了它/.test(tip7) && /按代码顺序降级/.test(tip7) && /原因：/.test(tip7) && /本地 agent/.test(tip7),
      tip7);

    // ============================================================
    // 场景④⑤：来源不能说谎 + 降级要给原因 + 悬停不能错归因（v2.16.0）
    // 用户原话：「走读旅程点『重新生成』重试都没用，鼠标悬停还是没有『为什么先看这里』的说明」
    // 截图里三处错：副标题「本地规则（无模型）」但其实配了 deepseek；降级条只说失败不说为什么；
    // 悬停说「这个节点是服务端补齐的（模型漏给了它）」—— 按代码顺序降级时根本不存在「模型漏给」。
    // ============================================================
    console.log('· 场景④⑤：用契约 JSON 桩验证「来源 / 原因 / 悬停归因」三处呈现 …');
    const NOTE_ORDER = '模型输出不是合法 JSON（开头：{"order":…）';
    const showStub = async stats => {
      await loadRepo(REPO_BAD, { key: badKey, journey: mkStubJourney(badIds, stats) });
      await openDrawer();
    };
    await showStub({ degraded: 'order-by-path', note: NOTE_ORDER });
    const uiOrder = await uiHead();
    check('场景④：桩生效（前端确实用了这份 journey：2 个节点、降级条可见）',
      uiOrder.nodes === 2 && !uiOrder.degHidden, JSON.stringify(uiOrder));
    check('场景④：配了模型但调用失败时，副标题不再谎称「本地规则（无模型）」，而是「模型直连（降级…）」',
      /模型直连（降级/.test(uiOrder.sub) && !/无模型/.test(uiOrder.sub), uiOrder.sub);
    check('场景④：降级条给出「原因：」且内容来自后端 stats.note（不是前端编的）',
      /原因：/.test(uiOrder.deg) && uiOrder.deg.includes(NOTE_ORDER), uiOrder.deg);
    const tipOrder = await hoverTip();
    check('场景④：悬停浮层不再错归因（不含「模型漏给了它」），而是说「按代码顺序降级生成」',
      !/模型漏给了它/.test(tipOrder) && /按代码顺序降级/.test(tipOrder), tipOrder);
    check('场景④：悬停浮层带上后端原因 + 可行动建议（截断→换输出更长的模型 / 开本地 agent）',
      tipOrder.includes(NOTE_ORDER) && /截断/.test(tipOrder) && /本地 agent/.test(tipOrder),
      tipOrder);

    // ---------- 场景⑤：partial-order（骨架分批，部分批失败） ----------
    // 与 order-by-path 必须说不同的话：整份「按代码顺序」会把「其余仍是逻辑顺序」这件事抹掉
    await showStub({
      degraded: 'partial-order',
      note: '骨架分批：4 批里 2 批失败，这些批按代码顺序',
      batches: { total: 4, ok: 2, failed: 2 }
    });
    const uiPart = await uiHead();
    check('场景⑤：降级条提到「部分」（部分批次排列失败，其余仍是逻辑顺序）',
      /部分/.test(uiPart.deg) && uiPart.deg !== uiOrder.deg, uiPart.deg);
    check('场景⑤：partial-order 与 order-by-path 的降级文案不同（不能共用一句「整份按代码顺序」）',
      uiPart.deg.indexOf('逻辑顺序生成失败') < 0, uiPart.deg);
    check('场景⑤：partial-order 也带后端原因（骨架分批：4 批里 2 批失败）',
      /原因：/.test(uiPart.deg) && uiPart.deg.indexOf('4 批里 2 批失败') >= 0, uiPart.deg);
    const tipPart = await hoverTip();
    check('场景⑤：悬停说明「部分批次排列失败」而不是「模型漏给了它」',
      !/模型漏给了它/.test(tipPart) && /部分批次排列失败|按代码顺序降级/.test(tipPart), tipPart);

    // ---------- 场景⑥：无降级但某节点确实没导语 → 保持「服务端补齐」口径（不要误改） ----------
    await showStub({ degraded: null, note: '' });
    const uiClean = await uiHead();
    check('场景⑥：没有降级时降级条隐藏（不影响正常路径）', uiClean.degHidden === true, JSON.stringify(uiClean));
    check('场景⑥：没有降级时副标题仍是「模型直连（模型名）」，不出现「降级」字样',
      /模型直连（deepseek-chat）/.test(uiClean.sub) && !/降级/.test(uiClean.sub), uiClean.sub);
    const tipClean = await hoverTip();
    check('场景⑥：无降级而节点没导语时，仍然如实说「服务端补齐的（模型漏给了它）」',
      /服务端补齐的（模型漏给了它）/.test(tipClean), tipClean);

    // ============================================================
    // 场景⑧：partial-order 的**真实路径** —— 骨架分批，其中一批失败
    // 这是用户那 169 处改动的真实情形（改动数 > SKELETON_BATCH=60 才会分批），
    // 所以不能只靠桩：重启一次实例，把阈值压到 1（CRG_SKELETON_BATCH=1），
    // 2 处改动就分成 2 批，其中带 PARTFAIL_MARK 的那批回非 JSON → 部分批按代码顺序。
    // ============================================================
    console.log('· 场景⑧：真实路径（骨架分批，一批失败 → partial-order）…');
    await page.goto('about:blank');                    // 先离开页面，避免重启实例时页面轮询刷出网络错误
    try { if (server && !server.killed) server.kill('SIGKILL'); } catch (e) { /* 忽略 */ }
    // v2.28：等端口**真的**释放（最多 8s），不再固定 900ms ——
    // 负载高时 900ms 不够，新实例会 EADDRINUSE 或连到旧 socket。
    for (let i = 0; i < 40; i++) {
      let still = false;
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 300);
        try { await fetch('http://127.0.0.1:' + port + '/api/version', { signal: ctl.signal }); still = true; }
        finally { clearTimeout(timer); }
      } catch (e) { still = false; }
      if (!still) break;
      await sleep(200);
    }
    server = await bootServer({ CRG_SKELETON_BATCH: '1' });
    await httpJson(port, 'POST', '/api/site/init', { dataDir: DATA });
    await loadRepo(REPO_PART);
    const { journey: jr8, count: nodes8 } = await genJourney();
    check('场景⑧：旅程仍全量渲染（2 个节点）', nodes8 === 2, String(nodes8));
    check('场景⑧：后端如实标 degraded=partial-order（不是整份 order-by-path）',
      !!(jr8 && jr8.stats && jr8.stats.degraded === 'partial-order'), JSON.stringify(jr8 && jr8.stats));
    check('场景⑧：stats.note 以「骨架分批：」开头并说清几批里几批失败',
      !!(jr8 && jr8.stats && /^骨架分批：/.test(String(jr8.stats.note || '')) && /批里|批失败/.test(String(jr8.stats.note || ''))),
      JSON.stringify(jr8 && jr8.stats && jr8.stats.note));
    check('场景⑧：stats.batches 是 {total, ok, failed} 且 failed ≥ 1',
      !!(jr8 && jr8.stats && jr8.stats.batches && jr8.stats.batches.failed >= 1
        && jr8.stats.batches.total > jr8.stats.batches.failed),
      JSON.stringify(jr8 && jr8.stats && jr8.stats.batches));
    const ui8 = await uiHead();
    check('场景⑧：真实 partial-order 时降级条提到「部分」，且不是 order-by-path 那句「逻辑顺序生成失败…按代码顺序排列」',
      /部分/.test(ui8.deg) && ui8.deg.indexOf('逻辑顺序生成失败') < 0, ui8.deg);
    check('场景⑧：真实 partial-order 时降级条带「原因：<后端 note>」',
      /原因：/.test(ui8.deg) && ui8.deg.indexOf(String((jr8 && jr8.stats && jr8.stats.note) || '@@')) >= 0,
      ui8.deg);
    check('场景⑧：真实 partial-order 时副标题仍是「模型直连（降级…）」，不写「无模型」',
      !/无模型/.test(ui8.sub) && /模型直连（降级/.test(ui8.sub), ui8.sub);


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
