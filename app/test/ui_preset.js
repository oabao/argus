// test/ui_preset.js —— 「评审组合」浏览器级用例（v2.18 / T04）
//
// 覆盖设计 §20 列的 9 条界面断言（组合化之后，生成/检查入口只选组合）：
//   ① 首次进入**自动种默认组合**（名称「默认组合」+ personal + 主模型），管理页不出现两个「新建」
//   ② 编辑页勾选区：已选段按 ids 顺序带 ①②③④ 序号、第 4 颗起「仅检查」、第 3/4 之间分隔线
//   ③ 保存成功 → 回列表 + 该行高亮 + 一条 toast；再打开生成窗：原生 select + optgroup + option 文案
//   ④ 只读摘要「本次使用：」+ 徽章；工具数 > 3 → 两层黄字警示（折叠「为什么」，不禁用按钮）
//   ⑤ 生成后工具条徽章 = 「组合：X · 并行 ×N」；说明/检查选不同组合 → 「说明：A ｜ 检查：B」
//   ⑥ 编辑视图 dirty 时 Esc 不关闭 + 行内提示；第二次 Esc 才放弃
//   ⑦ 行内二次删除态按 scope 分支（个人「确认删除?」）；删掉后刷新**不重生默认组合**
//   ⑧ 窄屏（≤900）弹窗宽 = 视口-32、内边距 16px、工具条不横向溢出
//   ⑨ 全程无 JS 运行时错误（console.error / pageerror）
//
// 用法：NODE_PATH=<node_modules> node test/ui_preset.js
//   · 自包含：复制 app/ 到临时目录、造一个 2 文件的 git 仓库、起隔离实例（auth 关闭）、假模型端点。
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
  console.error('缺少 playwright-core（' + e.message + '）\n提示：NODE_PATH=<node_modules 所在目录> node test/ui_preset.js');
  process.exit(2);
}

const APP_SRC = path.join(__dirname, '..');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-preset-ui-'));
const APP = path.join(WORK, 'app');
const DATA = path.join(WORK, 'data');
const REPO = path.join(WORK, 'repo');
const WANT_PORT = Number(process.env.PORT || 8831);
const EXE = process.env.CHROME_PATH
  || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';

let passed = 0, failed = 0;
const check = (n, c, extra) => {
  if (c) { passed++; console.log('  ✓ ' + n); }
  else { failed++; console.log('  ✗ ' + n + (extra ? ' —— ' + extra : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** 2 个文件的 git 仓库：main → feature */
function buildRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, stdio: 'pipe' });
  g('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'p1.js'), 'export const v = 1;\n');
  fs.writeFileSync(path.join(dir, 'p2.js'), 'export const w = 1;\n');
  g('add', '.'); g('commit', '-q', '-m', 'base');
  g('checkout', '-q', '-b', 'feature');
  fs.writeFileSync(path.join(dir, 'p1.js'), 'export const v = 2;\n');
  fs.writeFileSync(path.join(dir, 'p2.js'), 'export const w = 2;\n');
  g('commit', '-q', '-am', 'change');
}

/** 假模型端点：回「四段正文」形状的说明（本用例只要求任务能跑完） */
function fakeModel(delayMs) {
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', async () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch (e) { body = {}; }
      const text = (body.messages || []).map(m => m.content || '').join('\n');
      const ids = [...new Set([...text.matchAll(/\[HUNK_ID\]\s*([0-9a-f]{8})/g)].map(m => m[1]))];
      await sleep(delayMs || 120);
      const content = ids.map(id => ['### ' + id + ' stub @@ stub', '**改动逻辑**：stub', '**为什么这样改**：用例', '**影响面**：无', '**风险点**：无'].join('\n')).join('\n\n') || 'ok';
      const payload = JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content } }] });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
      res.end(payload);
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ srv, port: srv.address().port })));
}

let PORT = WANT_PORT;
async function httpJson(method, pathname, body) {
  const res = await fetch('http://127.0.0.1:' + PORT + pathname, {
    method, headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch (e) { json = null; }
  return { status: res.status, json, text };
}

(async () => {
  let server = null, fake = null, browser = null;
  const errs = [];
  try {
    console.log('评审组合界面（v2.18）');
    buildRepo(REPO);
    fake = await fakeModel(120);
    fs.mkdirSync(APP, { recursive: true });
    execFileSync('rsync', ['-a', '--exclude', 'data', APP_SRC + '/', APP + '/'], { stdio: 'pipe' });
    fs.writeFileSync(path.join(APP, 'config.yaml'), 'title: PRESET UI\nauth:\n  enabled: false\n', 'utf8');
    fs.mkdirSync(DATA, { recursive: true });
    // 4 个模型（主 + 3 副）：够造出「> 3 个工具」的组合，验证说明侧截断的提示
    fs.writeFileSync(path.join(DATA, 'settings.json'), JSON.stringify({
      provider: 'custom', baseUrl: 'http://127.0.0.1:' + fake.port, apiKey: 'k-main', model: 'stub-main',
      reviewModels: [1, 2, 3].map(i => ({
        name: 'stub-' + i, provider: 'custom',
        baseUrl: 'http://127.0.0.1:' + fake.port, apiKey: 'k-' + i, model: 'stub-' + i, enabled: true
      })),
      reviewAgents: [], agentEnabled: false
    }, null, 2), 'utf8');

    for (let p = WANT_PORT; p < WANT_PORT + 12; p++) {
      try { await fetch('http://127.0.0.1:' + p + '/api/version'); } catch (e) { PORT = p; break; }
    }
    server = spawn(process.execPath, ['server.js', String(PORT)], {
      cwd: APP, env: Object.assign({}, process.env, { CRV_CONFIG: path.join(APP, 'config.yaml') }),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let log = '';
    server.stdout.on('data', d => { log += String(d); });
    server.stderr.on('data', d => { log += String(d); });
    let up = false;
    for (let i = 0; i < 80; i++) {
      try { const r = await httpJson('GET', '/api/version'); if (r.json && r.json.pid === server.pid) { up = true; break; } } catch (e) { /* 等 */ }
      await sleep(150);
    }
    if (!up) throw new Error('实例没起来：\n' + log.slice(-600));
    await httpJson('POST', '/api/site/init', { dataDir: DATA });
    console.log('  · 实例端口：' + PORT + '（假模型端口：' + fake.port + '）');

    browser = await chromium.launch({ headless: true, executablePath: EXE });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    page.on('pageerror', e => errs.push('pageerror: ' + e.message));
    page.on('console', m => { if (m.type() === 'error') errs.push('console: ' + m.text()); });

    await page.goto('http://127.0.0.1:' + PORT + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1200);
    const seededFlag = await page.evaluate(() => localStorage.getItem('argus_preset_seeded'));

    // 加载差异（工具条与主按钮都是「有比对」之后才可用）
    await page.fill('#repoPath', REPO);
    await page.click('#btnLoadRepo');
    await page.waitForFunction(() => !document.getElementById('baseBranch').disabled, null, { timeout: 20000 });
    await page.waitForTimeout(600);
    await page.fill('#baseBranch', 'main');
    await page.fill('#targetBranch', 'feature');
    await page.click('#btnDiff');
    await page.waitForFunction(() => document.querySelectorAll('#fileTree .titem.file').length === 2, null, { timeout: 30000 });
    await page.waitForTimeout(500);

    // ---------- ① 自动种默认组合 ----------
    await page.click('#presetBadge');
    await page.waitForTimeout(500);
    const mgr = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('#presetList [data-preset-row]')];
      return {
        open: !document.getElementById('presetMask').classList.contains('hidden'),
        names: rows.map(r => (r.querySelector('.nm') || {}).textContent || ''),
        scope: rows.map(r => (r.querySelector('.tool-main, .tool-kind') || {}).textContent || ''),
        pid: !!document.querySelector('#presetList .pid'),
        sum: rows.map(r => (r.querySelector('.sum') || {}).textContent || ''),
        newVisible: !document.getElementById('btnPresetNew').classList.contains('hidden')
      };
    });
    check('① 首次进入自动种出「默认组合」（personal，seeded 标记已写）',
      seededFlag === '1' && mgr.names.includes('默认组合') && /个人/.test(mgr.scope.join('')),
      JSON.stringify({ seededFlag, names: mgr.names, scope: mgr.scope }));
    check('① 列表行两行三列位：名称 + scope 徽章 / 摘要 / 等宽 ID',
      mgr.open && mgr.pid && mgr.sum.some(t => /模型/.test(t)), JSON.stringify(mgr));
    check('① 非空态时顶部「新建组合」可见（空态才隐藏，一屏只有一颗 primary）', mgr.newVisible === true);

    // ---------- ② 编辑页两段渲染：序号 / 仅检查 / 分隔线 ----------
    await page.click('#btnPresetNew');
    await page.waitForTimeout(250);
    await page.fill('#presetName', 'UI 五工具');
    for (let i = 0; i < 4; i++) {
      const boxes = await page.$$('#presetModelPicks input[data-preset-pick]');
      if (boxes[i]) await boxes[i].click();
      await page.waitForTimeout(100);
    }
    await page.waitForTimeout(250);
    const seq = await page.evaluate(() => ({
      seqs: [...document.querySelectorAll('#presetEditView .preset-seq')].map(e => e.textContent),
      onlyCheck: [...document.querySelectorAll('#presetEditView .tool-pick')].filter(l => /仅检查/.test(l.textContent)).length,
      splitText: (document.querySelector('#presetEditView .preset-split') || {}).textContent || '',
      count: (document.getElementById('presetModelCount') || {}).textContent || '',
      hint: (document.getElementById('presetToolsHint') || {}).textContent || ''
    }));
    // v2.19（T05）：说明侧不再截断 → 「仅检查」「第 3/4 分隔线」全部删除，勾上的都同时参与说明与检查
    check('② 已选段按勾选顺序带 ①②③④ 序号（顺序 = 执行顺序）',
      seq.seqs.join('') === '①②③④', JSON.stringify(seq.seqs));
    check('② 不再有「仅检查」标记（说明侧不截断了）', seq.onlyCheck === 0, JSON.stringify(seq.onlyCheck));
    check('② 不再有「以下仅用于 AI 检查」的分隔线', seq.splitText === '', seq.splitText);
    // v2.19（T05）：上限从「检查侧 6」变成防呆 20
    check('② 分组计数写成「本组 N · 总计 M / 20」+ 常驻说明（含顺序规则）',
      /本组 4 · 总计 4 \/ 20/.test(seq.count) && /一个组合最多 20 个工具（现在 4 个）/.test(seq.hint) &&
      /顺序 = 模型在前/.test(seq.hint),
      JSON.stringify({ count: seq.count, hint: seq.hint }));

    // ---------- ③ 保存 → 回列表 + toast ----------
    await page.click('#btnPresetSave');
    await page.waitForTimeout(800);
    const saved = await page.evaluate(() => ({
      listVisible: !document.getElementById('presetListView').classList.contains('hidden'),
      names: [...document.querySelectorAll('#presetList [data-preset-row] .nm')].map(e => e.textContent),
      toast: (document.getElementById('toast') || {}).textContent || ''
    }));
    check('③ 保存成功 → 回列表 + 出现新组合 + 一条 toast（单槽不连发）',
      saved.listVisible && saved.names.includes('UI 五工具') && /已保存/.test(saved.toast), JSON.stringify(saved));
    await page.click('#btnPresetClose');
    await page.waitForTimeout(300);

    // ---------- ③ 生成入口：原生下拉 + option 文案 + 摘要 + 超限警示 ----------
    await page.click('#btnGenerate');
    await page.waitForTimeout(900);
    const gen = await page.evaluate(() => {
      const sel = document.getElementById('genPresetSelect');
      const opt = [...sel.querySelectorAll('option')].find(o => /UI 五工具/.test(o.textContent));
      if (opt) { sel.value = opt.value; sel.dispatchEvent(new Event('change', { bubbles: true })); }
      return { tag: sel.tagName, groups: [...sel.querySelectorAll('optgroup')].map(g => g.label), opt: opt ? opt.textContent : '' };
    });
    await page.waitForTimeout(800);
    const gen2 = await page.evaluate(() => ({
      sum: (document.getElementById('genPresetSummary') || {}).textContent || '',
      chips: [...document.querySelectorAll('#genPresetSummary span')].map(s => s.className),
      warn: !document.getElementById('genPresetWarn').classList.contains('hidden'),
      warnTxt: (document.getElementById('genPresetWarn') || {}).textContent || '',
      why: !!document.querySelector('#genPresetWarn details'),
      goDisabled: document.getElementById('btnCostGo').disabled,
      legacy: ['genToolPicks', 'btnGenToolEdit', 'genToolSumText', 'findingsModeSeg', 'fmParallel', 'fndToolPicks']
        .filter(id => document.getElementById(id))
    }));
    check('③ 下拉是原生 <select> + <optgroup>', gen.tag === 'SELECT' && gen.groups.length >= 1, JSON.stringify(gen));
    check('③ option 文案 `[个人] 名称 · 并行 ×4`（不带括号明细、不写「点管理修复」）',
      /^\[个人\] UI 五工具 · 并行 ×4$/.test(gen.opt), gen.opt);
    check('③ 旧的生成器勾选胶囊 / 策略段控 / 评审器快捷按钮已全部移除',
      gen2.legacy.length === 0, JSON.stringify(gen2.legacy));
    check('④ 只读摘要「本次使用：」+ 工具徽章 + 模式徽章',
      /本次使用：/.test(gen2.sum) && gen2.chips.includes('tool-main'), gen2.sum);
    // v2.19（T05）：「只用前 3 个」的警示已废（不再截断）。4 个工具正好在软提示阈值内 → 不提示；
    // 提示只在 >4 时出现（u14 TOOL-E19 用 5 工具组覆盖）。
    check('④ 4 个工具不出现「只用前 3 个」警示（该口径已废），且**不阻断**确认生成',
      gen2.warn === false && !/说明只用前 3 个/.test(gen2.warnTxt) && gen2.goDisabled === false,
      JSON.stringify(gen2));
    // 确认窗必须给出「次数 + 时长」（成本摊开块），否则用户只能看着 token 数猜
    const costBlock = await page.evaluate(() => (document.getElementById('costBody') || {}).textContent || '');
    check('④ 确认窗成本块包含「请求次数」与「预计时长」两行',
      /请求次数：/.test(costBlock) && /预计时长：/.test(costBlock), costBlock.slice(0, 200));

    // ---------- ⑤ 生成一次 → 工具条徽章 ----------
    await page.evaluate(() => {
      const c = document.getElementById('chkAutoCritic'); if (c) c.checked = false;
      const j = document.getElementById('chkJourney'); if (j) j.checked = false;
    });
    await page.click('#btnCostGo');
    await page.waitForTimeout(400);
    if (await page.evaluate(() => !document.getElementById('intentWarnMask').classList.contains('hidden'))) {
      await page.click('#btnIntentWarnGo');
    }
    const started = await page.waitForFunction(() => !!document.querySelector('#jobBar .progress'), null, { timeout: 20000 }).catch(() => null);
    check('⑤ 生成任务已入队（进度框出现）', !!started);
    await page.waitForTimeout(600);
    // 先把检查侧也选成同一个组合（U14 允许两侧不同，同侧相同时徽章应合成一段）
    await page.evaluate(() => { const m = document.getElementById('costMask'); if (m) m.classList.add('hidden'); });
    await page.click('#btnFindings');
    await page.waitForTimeout(900);
    await page.evaluate(() => {
      const sel = document.getElementById('fndPresetSelect');
      const t = [...sel.querySelectorAll('option')].find(o => /UI 五工具/.test(o.textContent));
      if (t) { sel.value = t.value; sel.dispatchEvent(new Event('change', { bubbles: true })); }
    });
    await page.waitForTimeout(700);
    const badge = await page.evaluate(() => {
      const b = document.getElementById('presetBadge');
      return { text: b.textContent, cls: b.className, hidden: b.classList.contains('hidden') };
    });
    check('⑤ 两侧同一组合 → 徽章「组合：UI 五工具 · 并行 ×4」（不是假下拉 ▾）',
      !badge.hidden && /组合：\s*UI 五工具\s*·\s*并行 ×4/.test(badge.text) && !/(^|\s)bad(\s|$)/.test(badge.cls),
      JSON.stringify(badge));

    // ---------- ⑤ 说明/检查选不同组合 → 两段徽章 ----------
    await page.evaluate(() => {
      const sel = document.getElementById('fndPresetSelect');
      const t = [...sel.querySelectorAll('option')].find(o => /默认组合/.test(o.textContent));
      if (t) { sel.value = t.value; sel.dispatchEvent(new Event('change', { bubbles: true })); }
    });
    await page.waitForTimeout(700);
    const dual = await page.evaluate(() => ({
      text: document.getElementById('presetBadge').textContent,
      pnames: document.querySelectorAll('#presetBadge .pname').length,
      sum: (document.getElementById('fndPresetSummary') || {}).textContent || ''
    }));
    check('⑤ 说明/检查不同组合 → 徽章「说明：A ｜ 检查：B」（两个名字各成胶囊，不能只显示一个）',
      /说明：/.test(dual.text) && /检查：/.test(dual.text) && dual.pnames === 2, JSON.stringify(dual));
    check('⑤ 检查侧摘要同样显示「本次使用：」', /本次使用：/.test(dual.sum), dual.sum);
    await page.evaluate(() => { const m = document.getElementById('fndGoMask'); if (m) m.classList.add('hidden'); });

    // ---------- ⑥ dirty 保护 ----------
    await page.click('#presetBadge');
    await page.waitForTimeout(500);
    await page.evaluate(() => {
      const row = [...document.querySelectorAll('#presetList [data-preset-row]')].find(r => /UI 五工具/.test(r.textContent));
      const b = row && [...row.querySelectorAll('button')].find(x => /编辑/.test(x.textContent));
      if (b) b.click();
    });
    await page.waitForTimeout(400);
    await page.fill('#presetName', 'UI 五工具（改名）');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    const dirty = await page.evaluate(() => ({
      open: !document.getElementById('presetMask').classList.contains('hidden'),
      editing: !document.getElementById('presetEditView').classList.contains('hidden'),
      msg: (document.getElementById('presetFormMsg') || {}).textContent || '',
      cls: (document.getElementById('presetFormMsg') || {}).className || ''
    }));
    check('⑥ 编辑视图 dirty 时 Esc 不关闭 + 行内提示（不弹第三层确认框）',
      dirty.open && dirty.editing && /有未保存的修改/.test(dirty.msg) && /msg/.test(dirty.cls), JSON.stringify(dirty));
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    check('⑥ 第二次 Esc 才放弃并关闭', await page.evaluate(() => document.getElementById('presetMask').classList.contains('hidden')));

    // ---------- ⑦ 行内二次删除（个人组合不写团队影响面）+ 刷新不重生 ----------
    await page.click('#presetBadge');
    await page.waitForTimeout(500);
    const del = await page.evaluate(async () => {
      const row = [...document.querySelectorAll('#presetList [data-preset-row]')].find(r => /默认组合/.test(r.textContent));
      if (!row) return { found: false };
      const btn = [...row.querySelectorAll('button')].find(b => /删除/.test(b.textContent));
      btn.click();
      await new Promise(r => setTimeout(r, 200));
      const hint = [...document.querySelectorAll('#presetList .hint')].map(h => h.textContent).join('|');
      const yes = [...document.querySelectorAll('#presetList button')].find(b => b.textContent.trim() === '是');
      if (yes) yes.click();
      await new Promise(r => setTimeout(r, 700));
      return { found: true, hint, names: [...document.querySelectorAll('#presetList [data-preset-row] .nm')].map(e => e.textContent) };
    });
    check('⑦ 行内二次删除态文案「确认删除?」（个人组合不写「团队组合，全员受影响」）',
      /确认删除\?/.test(del.hint || '') && !/团队组合，全员受影响/.test(del.hint || ''), JSON.stringify(del));
    check('⑦ 删除生效（列表里不再有「默认组合」）',
      del.found && !(del.names || []).includes('默认组合'), JSON.stringify(del.names));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1800);
    const after = await page.evaluate(async () => {
      const r = await fetch('/api/presets');
      const j = await r.json();
      return { seeded: localStorage.getItem('argus_preset_seeded'), names: (j.presets || []).map(p => p.name) };
    });
    check('⑦ 刷新后「默认组合」没有重生（持久 seeded 标记：删了/改名后不再种）',
      after.seeded === '1' && !after.names.includes('默认组合'), JSON.stringify(after));

    // ---------- ⑧ 窄屏响应式 ----------
    await page.setViewportSize({ width: 860, height: 900 });
    await page.waitForTimeout(400);
    await page.evaluate(() => {
      const m = document.getElementById('presetMask');
      if (m && m.classList.contains('hidden')) document.getElementById('presetBadge').click();
    });
    await page.waitForTimeout(500);
    const narrow = await page.evaluate(() => {
      const modal = document.querySelector('#presetMask .modal');
      const cs = getComputedStyle(modal);
      const rb = document.getElementById('reviewBar');
      const b = document.getElementById('presetBadge');
      return {
        modalW: Math.round(modal.getBoundingClientRect().width),
        pad: cs.paddingTop + '/' + cs.paddingLeft,
        badgeW: Math.round(b.getBoundingClientRect().width),
        overflow: rb ? rb.scrollWidth - rb.clientWidth : -1
      };
    });
    check('⑧ 窄屏弹窗宽 = 视口-32、内边距 16px（不额外加 760 断点）',
      Math.abs(narrow.modalW - (860 - 32)) <= 2 && narrow.pad === '16px/16px', JSON.stringify(narrow));
    check('⑧ 窄屏工具条不横向溢出，徽章受 max-width 约束', narrow.overflow <= 2 && narrow.badgeW <= 241, JSON.stringify(narrow));

    // ---------- ⑨ 无前端脚本错误 ----------
    check('⑨ 全程无 JS 运行时错误（pageerror / console.error）', errs.length === 0, errs.slice(0, 3).join(' | '));
  } catch (e) {
    check('用例执行未抛异常', false, String((e && e.message) || e).split('\n')[0]);
  } finally {
    try { if (browser) await browser.close(); } catch (e) { /* 忽略 */ }
    try { if (server) server.kill('SIGKILL'); } catch (e) { /* 忽略 */ }
    try { if (fake) fake.srv.close(); } catch (e) { /* 忽略 */ }
    try { fs.rmSync(WORK, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
    console.log(`\n结果：${passed} 通过，${failed} 失败`);
    process.exit(failed ? 1 : 0);
  }
})();
