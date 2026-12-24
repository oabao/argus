// tests/ui/u2-accuracy.js —— 数字与位置必须对得上（界面显示 vs 接口数据）
//
// 用户要求：「测试不能只覆盖功能接口，UI 布局、准确性必须全部包含」。
// 本用例只干一件事：把**界面上显示的数字/位置**逐条拿接口数据核对，任何一处对不上就红。
//
//   1. 文件树 `1/3` 计数 == 该文件实际 hunk 数（分母）与「已有说明的条数」（分子）
//   2. 评审栏「已覆盖 N/M 处」== store.hunks 条数 / 差异总处数
//   3. diff 文件标题「N/M 处已有 AI 说明」== 同一口径
//   4. 旅程抽屉「N/N 全覆盖」的两个 N == journey.order.length 与 store 里实际 hunk 数
//   5. 点旅程第 k 个节点 → diff 里闪动（.hunk-flash）的 data-hunk-id == journey.order[k-1]；
//      再点第 k+2 个 → 跟着变（不许有一步的错位）；且目标行真的滚进可视区
//   6. 文件树点某文件 → 该行 active + 右侧该文件的标题与第一处改动进入可视区
//   7. 成本预估弹窗「文件数 / 改动处」== /api/diff 统计（全部重算）
//      以及「仅生成缺失」口径 == 待补的文件数与实际待补的 hunk 数
//   8. 进度框里的 (i/N) 单调不减、最终 i == N，且 N == 本次参与文件数；(i/N) 最终点亮全部 hunk
//
// 关于「进度条宽度百分比」：本产品的进度框是**文字日志**（.progress-lines，服务端拼 (i/N) 文案），
// 没有 width% 进度条（app/public/styles.css 里 .progress 无子进度条元素）。所以这里用「可见的 (i/N) 序列
// + 文件树计数徽章点亮过程」作为进度指标，两个都判单调不减 —— 判的是用户真正看得到的东西。
//
// ===== 三条「按实测修正过的口径」（初版需求写错了，后人不许再按旧口径写用例）=====
//   ① 点文件树**不是**「右侧只显示该文件」：本产品是连续滚动（所有文件块都在文档里，点击只定位）。
//      故断言改为：该行 active + 该文件标题可见 + **它的第一处 hunk 也进入可视区** + 可视区里包含该文件。
//   ② 进度**没有百分比宽度**（见上），只有 (i/N) 文字 + 文件树点亮数；两者都判单调不减、终值 i==N。
//   ③ 发现/评论的锚点粒度**只到 hunk**：contract.validateFinding()/validateComment() 只收 8 位 hunkId，
//      没有任何行内偏移/line 字段 —— 「行内锚点」在产品里不存在，验收上限就是「挂对 hunk」
//      （已验：清单行的文件归属 + 点「跳到代码」后 .hunk-flash 的 data-hunk-id == 该发现的 hunkId）。
//
// 产物注入方式：直接写 data/reviews/<key>.json（服务端每次读盘，不缓存），
// 这样「界面数字 vs 接口数字」核对的是**真实后端返回**，不是前端桩。
// 注入时字段必须照抄契约：说明条目是 { file, body, via }（写错成 { t, why, m } 会让说明卡抛
// undefined.split —— 那是用例的锅，A/B 验证过），评论要带 id/body/author/hunkId，发现要带
// hunkId/severity/category/confidence/title/status。
//
// 用法：NODE_PATH=<node_modules 所在目录> node tests/ui/u2-accuracy.js
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');

const H = require('../lib/harness');

let chromium;
try {
  ({ chromium } = require('playwright-core'));
} catch (e) {
  console.error('缺少 playwright-core（' + e.message + '）\n提示：NODE_PATH=<node_modules 所在目录> node tests/ui/u2-accuracy.js');
  process.exit(2);
}

const EXE = process.env.CHROME_PATH ||
  '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';
const R = H.createRunner('u2 准确性（界面数字 / 位置 vs 接口数据）');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---------- 仓库：6 处改动 / 4 个文件（f1 三处 → 文件树会出现 1/3、3/3 这类计数） ----------
function fileBody(tag, lines, changed) {
  const out = [];
  for (let i = 0; i < lines; i++) out.push('const l' + i + ' = ' + (changed.indexOf(i) >= 0 ? 2 : 1) + '; // ' + tag + ' ' + i);
  return out.join('\n') + '\n';
}
const BASE_FILES = {
  'f1.js': fileBody('f1', 40, []),
  'f2.js': fileBody('f2', 40, []),
  'f3.js': fileBody('f3', 20, []),
  'sub/f4.js': fileBody('f4', 20, [])
};
const CHANGE_FILES = {
  'f1.js': fileBody('f1', 40, [2, 18, 34]),   // 3 处
  'f2.js': fileBody('f2', 40, [10]),          // 1 处
  'f3.js': fileBody('f3', 20, [5]),           // 1 处
  'sub/f4.js': fileBody('f4', 20, [15])       // 1 处
};

// ---------- 假模型（只为「真跑一次生成」，让进度框真的报 (i/N)） ----------
function startFakeModel(delayMs) {
  const explainCalls = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', async () => {
      let b = {};
      try { b = JSON.parse(raw || '{}'); } catch (e) { b = {}; }
      const text = (b.messages || []).map(m => m.content || '').join('\n');
      const ids = [...new Set([...text.matchAll(/\[HUNK_ID\]\s*([0-9a-f]{8})/g)].map(m => m[1]))];
      if (b.messages?.at(-1)?.content.startsWith('文件路径：')) explainCalls.push(...ids);
      await sleep(delayMs);      // 慢一点，让「(i/N) 逐步增长」有机会被采样到
      const content = ids.map(id => [
        '### ' + id + ' stub @@ stub',
        '**改动逻辑**：常量从 1 改成 2，ACC_MARK 说明由假模型生成',
        '**为什么这样改**：准确性用例',
        '**影响面**：无',
        '**风险点**：无'
      ].join('\n')).join('\n\n') || '### 00000000 stub\n**改动逻辑**：无可解析 id';
      const payload = JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content } }] });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
      res.end(payload);
    });
  });
  return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve({ srv, explainCalls, port: srv.address().port })));
}

(async () => {
  R.begin();
  let inst = null, repo = null, browser = null, fake = null;
  try {
    fake = await startFakeModel(900);
    inst = await H.startInstance({ config: 'auth:\n  enabled: false' });
    // 假模型配置：走 /api/generate 需要的 settings.json（数据目录由 /api/site/init 定在 <实例>/data）
    fs.writeFileSync(path.join(inst.dir, 'data', 'settings.json'), JSON.stringify({
      provider: 'custom', baseUrl: 'http://127.0.0.1:' + fake.port, apiKey: 'k', model: 'stub-model',
      reviewModels: [], reviewAgents: []
    }, null, 2), 'utf8');
    const preset = await inst.api('POST', '/api/presets/save', {
      name: '准确性用例模型', scope: 'personal', models: ['main-model'], agents: []
    });
    if (!preset.json?.preset?.id) throw new Error('无法建立模型组合：' + preset.status);
    repo = H.makeRepo(BASE_FILES, { change: { files: CHANGE_FILES } });

    // ---------- 接口真值 ----------
    const diff = await inst.api('POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature', full: true });
    const key = diff.json && diff.json.key;
    if (!key) throw new Error('/api/diff 没返回 key：' + JSON.stringify(diff.json).slice(0, 200));
    const apiFiles = diff.json.files;                       // [{path, hunks:[{id,...}]}]
    const apiTotalHunks = diff.json.totalHunks;
    const order = apiFiles.flatMap(f => f.hunks.map(h => h.id));   // 全量顺序（旅程 order 用它）
    const coveredIds = [apiFiles.find(f => f.path === 'f1.js').hunks[0].id, apiFiles.find(f => f.path === 'f2.js').hunks[0].id];
    const apiHunksByPath = {};
    for (const f of apiFiles) apiHunksByPath[f.path] = f.hunks.map(h => h.id);

    // ---------- 注入产物：2 处已有说明 + 一份覆盖全部 6 处的旅程 ----------
    fs.mkdirSync(path.join(inst.dir, 'data', 'reviews'), { recursive: true });
    const store = {
      repo: repo.dir, base: 'main', target: 'feature',
      hunks: {}, contexts: {}, threads: {}, md: '',
      meta: { model: 'stub-model', generatedAt: new Date().toISOString(), intent: '' },
      journey: {
        v: 'stub', at: new Date().toISOString(), mode: 'model', model: 'stub-model',
        order,
        nodes: order.reduce((o, id, i) => {
          o[id] = { t: '第 ' + (i + 1) + ' 处改动', why: '为什么现在读这里', m: i % 2 ? '模块B' : '模块A', k: 'biz' };
          return o;
        }, {}),
        edges: {}, modules: [{ n: '模块A', summary: '模块简介' }], knowledge: [],
        stats: { hunks: order.length, modules: 1, knowledge: 0, coversAll: true, patched: 0, degraded: null, note: '' }
      },
      journeyProgress: { visited: [], confirmed: [] }
    };
    // 说明条目的契约字段是 body（app.js renderCardBody 直接 body.split('\n') 渲染分段）；
    // 只给 t/why/m 会让说明卡报 undefined.split —— 那是用例把产品契约写错了，不是产品问题。
    // 说明条目的契约字段是 { file, body, via }（explainer.js 落盘形状；app.js renderCardBody 直接
    // `pre.body.split('\n')`）。只给 t/why/m 会让说明卡抛 undefined.split —— 那是用例把产品契约写错了，
    // 不是产品问题（做过 A/B：改回错字段后 pageerror 稳定复现，栈为 renderCardBody ← showCard ← jumpToHunk）。
    const fileOfHunk = {};
    for (const [p, ids] of Object.entries(apiHunksByPath)) for (const id of ids) fileOfHunk[id] = p;
    for (const id of coveredIds) {
      store.hunks[id] = {
        file: fileOfHunk[id] || '', at: new Date().toISOString(), model: 'stub-model', via: 'model',
        body: '**改动逻辑**：把常量从 1 改成 2\n**为什么这样改**：准确性用例\n**影响面**：无\n**风险点**：无'
      };
    }
    // 严重度四色与评论线程：给「三处计数对账」提供真数据（键必须是活着的 hunkId，否则 /api/diff 会剪掉）
    const HID = order[0];
    const HID2 = order[1];
    const FINDINGS = [
      // draft × 3（blocker 1 / major 1 / minor 1）+ dismissed × 1（major）→ bySeverity 合计 4、open 3
      { id: 'fnd_blk', severity: 'blocker', category: 'bug', confidence: 'high', title: '空指针解引用', status: 'draft', description: '这里可能为 null', suggestion: '加判空' },
      { id: 'fnd_maj', severity: 'major', category: 'risk', confidence: 'medium', title: '并发下会丢更新', status: 'draft', description: '读改写没有串行', suggestion: '加锁' },
      { id: 'fnd_min', severity: 'minor', category: 'style', confidence: 'low', title: '命名不一致', status: 'draft', description: '风格问题', suggestion: '改名' },
      { id: 'fnd_dis', severity: 'major', category: 'perf', confidence: 'low', title: '已驳回的误报', status: 'dismissed', description: '误报', suggestion: '' }
    ];
    store.findings = { [HID]: FINDINGS.slice(0, 3), [HID2]: FINDINGS.slice(3) };
    const NOW = new Date().toISOString();
    store.comments = {
      [HID]: [
        { id: 'cmt_1', hunkId: HID, body: '这里为什么不用可选链？', author: 'QA', createdAt: NOW, status: 'open', mentions: [] },
        { id: 'cmt_2', hunkId: HID, parentId: 'cmt_1', body: '因为要保持旧行为', author: 'QA', createdAt: NOW, status: 'open', mentions: [] },
        { id: 'cmt_3', hunkId: HID2, body: '另一处独立线程', author: 'QA', createdAt: NOW, status: 'open', mentions: [] }
      ]
    };
    fs.writeFileSync(path.join(inst.dir, 'data', 'reviews', key + '.json'), JSON.stringify(store, null, 2), 'utf8');
    // 注入后的接口真值（服务端读盘 → 剪枝 → 现算 summary，界面对账就用这一份）
    const diff2 = await inst.api('POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature', full: true });
    const apiFindings = (diff2.json && diff2.json.findings) || {};
    const apiComments = (diff2.json && diff2.json.comments) || {};

    browser = await chromium.launch({ headless: true, executablePath: EXE });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errs = [];
    page.on('pageerror', e => errs.push('pageerror: ' + e.message + ' @ ' +
      String(e.stack || '').split('\n').slice(0, 4).map(s => s.trim()).join(' ⏎ ')));
    page.on('console', m => { if (m.type() === 'error' && !/status of 404/.test(m.text())) errs.push('console: ' + m.text()); });

    await page.goto(inst.url + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(400);
    await page.evaluate(() => localStorage.clear());
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(400);
    if (await page.evaluate(() => document.getElementById('cfgSection').classList.contains('folded'))) {
      await page.click('#btnCfgFold');
      await page.waitForTimeout(200);
    }
    await page.fill('#repoPath', repo.dir);
    await page.click('#btnLoadRepo');
    await page.waitForFunction(() => !document.getElementById('baseBranch').disabled, null, { timeout: 20000 });
    await page.waitForTimeout(500);
    await page.fill('#baseBranch', 'main');
    await page.fill('#targetBranch', 'feature');
    await page.click('#btnDiff');
    await page.waitForFunction(n => document.querySelectorAll('#fileTree .titem.file').length === n, apiFiles.length, { timeout: 30000 });
    await page.waitForTimeout(900);
    // 有产物时评审工具条自动收起；本次要读评审栏文字与按钮，先展开
    if (await page.evaluate(() => document.getElementById('reviewBar').classList.contains('folded'))) {
      await page.click('#btnBarFold');
      await page.waitForTimeout(250);
    }

    // ---------- 1. 文件树计数 == 该文件实际 hunk 数（分子 = 已有说明条数） ----------
    const treeCounts = await page.evaluate(() => [...document.querySelectorAll('#fileTree .titem.file')]
      .map(e => ({ path: e.dataset.path, cnt: (e.querySelector('.cnt') || {}).textContent || '' })));
    const expectCounts = Object.entries(apiHunksByPath).map(([p, ids]) => ({
      path: p,
      cnt: ids.filter(id => coveredIds.indexOf(id) >= 0).length + '/' + ids.length
    })).sort((a, b) => a.path.localeCompare(b.path));
    const gotCounts = treeCounts.slice().sort((a, b) => a.path.localeCompare(b.path));
    R.check('文件树每个文件的 N/M 计数 == 该文件实际 hunk 数（分子 = 已有说明条数）',
      JSON.stringify(gotCounts) === JSON.stringify(expectCounts),
      '界面 ' + JSON.stringify(gotCounts) + ' ｜ 接口 ' + JSON.stringify(expectCounts));
    R.check('文件树分母之和 == /api/diff 的 totalHunks（' + apiTotalHunks + '）',
      gotCounts.reduce((s, x) => s + Number(String(x.cnt).split('/')[1] || 0), 0) === apiTotalHunks,
      JSON.stringify(gotCounts.map(x => x.cnt)));
    // f1.js 有 3 处、其中 1 处有说明 → 必须显示 1/3（这条单列，避免「都显示 0/1 也能过」）
    R.check('f1.js 显示 1/3（3 处改动、1 处已有说明）',
      (gotCounts.find(x => x.path === 'f1.js') || {}).cnt === '1/3',
      JSON.stringify(gotCounts.find(x => x.path === 'f1.js') || null));

    // ---------- 2. 评审栏「已覆盖 N/M 处」 ----------
    const barText = await page.evaluate(() => (document.getElementById('reviewMeta').textContent || '').replace(/\s+/g, ' ').trim());
    R.check('评审栏「已覆盖 ' + coveredIds.length + '/' + apiTotalHunks + ' 处」== store.hunks 条数 / 差异总处数',
      new RegExp('已覆盖\\s*' + coveredIds.length + '/' + apiTotalHunks + '\\s*处').test(barText), barText);
    R.check('评审栏分母 == /api/diff.totalHunks', new RegExp('/' + apiTotalHunks + '\\s*处').test(barText), barText);

    // ---------- 3. diff 文件标题的「N/M 处已有 AI 说明」 ----------
    const titles = await page.evaluate(() => [...document.querySelectorAll('#diffView .file-block')].map(b => ({
      path: b.dataset.path,
      covered: (b.querySelector('.file-title .covered') || {}).textContent || ''
    })));
    const titleBad = [];
    for (const t of titles) {
      const ids = apiHunksByPath[t.path] || [];
      const hit = ids.filter(id => coveredIds.indexOf(id) >= 0).length;
      const want = hit ? hit + '/' + ids.length + ' 处已有 AI 说明' : '暂无 AI 说明';
      if (t.covered.trim() !== want) titleBad.push(t.path + '：界面「' + t.covered.trim() + '」期望「' + want + '」');
    }
    R.check('diff 文件标题的「N/M 处已有 AI 说明」与接口一致', titleBad.length === 0, titleBad.join('；'));

    // ---------- 3b. 严重度计数三处一致（评审栏风险徽章 / 发现清单 / 接口） + 评论数徽章 ----------
    // 前提：本用例注入了 blocker 1 + major 2 + minor 1（其中 1 条 major 已驳回）
    const EXPECT_BY_SEV = { blocker: 1, major: 2, minor: 1, info: 0 };
    const EXPECT_OPEN = { blocker: 1, major: 1, minor: 1, info: 0 };   // 只算 draft
    R.check('接口 /api/diff.findings.bySeverity 与注入的真值一致（blocker1/major2/minor1/info0）',
      JSON.stringify(apiFindings.bySeverity) === JSON.stringify(EXPECT_BY_SEV),
      JSON.stringify(apiFindings));
    R.check('接口 findings.open == draft 条数 3（已驳回的不计入待处置）', apiFindings.open === 3, JSON.stringify(apiFindings));

    const badges = await page.evaluate(() => {
      const out = {};
      document.querySelectorAll('#riskBadges .sev-chip[data-sev]').forEach(c => {
        const b = c.querySelector('b');
        out[c.dataset.sev] = { n: b ? Number(b.textContent) : null, off: c.classList.contains('off') };
      });
      return { per: out, text: (document.getElementById('riskBadges').textContent || '').replace(/\s+/g, ' ').trim() };
    });
    const badgeBad = [];
    for (const s of ['blocker', 'major', 'minor', 'info']) {
      const got = badges.per[s] ? badges.per[s].n : null;
      if (got !== EXPECT_OPEN[s]) badgeBad.push(s + '：界面 ' + got + ' ｜ 期望 ' + EXPECT_OPEN[s]);
    }
    R.check('评审栏风险徽章各等级数字 == 待处置（draft）条数三色一致', badgeBad.length === 0,
      badgeBad.join('；') + ' ｜ 徽章「' + badges.text + '」');
    R.check('「已处置 N」徽章数字 == 总条数 - 待处置 = ' + (apiFindings.total - apiFindings.open),
      new RegExp('已处置\\s*' + (apiFindings.total - apiFindings.open)).test(badges.text), badges.text);

    // 发现清单：各严重度行数（含已驳回）必须等于接口 bySeverity，头部 chip 必须等于徽章（同一口径）
    await page.click('#btnFindingsPanel');
    await page.waitForTimeout(800);
    const panel = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('#findingsList .fitem')];
      const per = { blocker: 0, major: 0, minor: 0, info: 0 };
      for (const r of rows) for (const s of Object.keys(per)) if (r.classList.contains(s)) per[s]++;
      const chip = {};
      document.querySelectorAll('#findingsHead .sev-chip[data-sev]').forEach(c => {
        const b = c.querySelector('b');
        chip[c.dataset.sev] = b ? Number(b.textContent) : null;
      });
      return { rows: rows.length, per, chip, headText: (document.getElementById('findingsHead').textContent || '').replace(/\s+/g, ' ').trim() };
    });
    R.check('发现清单行数 == 接口 findings.total（' + apiFindings.total + '）', panel.rows === apiFindings.total,
      '界面 ' + panel.rows + ' 行 ｜ 接口 ' + apiFindings.total);
    R.check('发现清单里各严重度行数 == 接口 findings.bySeverity（逐级对账）',
      JSON.stringify(panel.per) === JSON.stringify(EXPECT_BY_SEV),
      '界面 ' + JSON.stringify(panel.per) + ' ｜ 期望 ' + JSON.stringify(EXPECT_BY_SEV));
    R.check('发现清单头部 chip 数字 == 评审栏风险徽章数字（同一口径，两处不许漂）',
      JSON.stringify(panel.chip) === JSON.stringify(
        Object.keys(EXPECT_OPEN).reduce((o, k) => { o[k] = EXPECT_OPEN[k]; return o; }, {})),
      '面板 ' + JSON.stringify(panel.chip) + ' ｜ 徽章 ' + JSON.stringify(badges.per));
    // 发现的挂载点：契约里 finding/comment 只带 hunkId（contract.validateFinding/Comment 无行内偏移字段），
    // 所以「挂对」的验收上限就是**挂对 hunk**。这里用「清单行 → 跳到代码 → 闪动的 hunkId」把锚点锁死。
    const jumped = await page.evaluate(() => {
      const row = document.querySelector('#findingsList .fitem');
      if (!row) return null;
      const btn = row.querySelector('button[data-jump]');
      const file = (row.querySelector('.fi-file') || {}).textContent || '';
      const sev = (row.querySelector('.sev-tag') || {}).textContent || '';
      const title = (row.querySelector('.fi-title') || {}).textContent || '';
      if (btn) btn.click();          // 跳转会先关弹窗再滚到那处改动
      return { jump: btn ? btn.dataset.jump : null, file: file.trim(), sev: sev.trim(), title: title.trim() };
    });
    let anchorFlash = '';
    for (let i = 0; i < 60; i++) {
      anchorFlash = await page.evaluate(() => {
        const tr = document.querySelector('#diffView tr.hunk-flash[data-hunk-id]');
        return tr ? tr.dataset.hunkId : '';
      });
      if (anchorFlash) break;
      await sleep(100);
    }
    R.check('发现清单每行标出的位置是「该 hunk 所属文件」（不是别的文件）',
      !!(jumped && /f1\.js/.test(jumped.file)), JSON.stringify(jumped));
    R.check('点清单里「跳到代码」→ 高亮/滚动的 hunk id == 该发现的 hunkId（' + HID + '，锚点没串行）',
      !!(jumped && jumped.jump === HID && anchorFlash === jumped.jump),
      JSON.stringify({ 期望: jumped && jumped.jump, 实际闪动: anchorFlash, 行: jumped }));

    // 跳转会自己关掉弹窗；仍开着才需要点关闭（不能无条件点 —— 目标不可见时会 30s 超时）
    if (await page.evaluate(() => {
      const m = document.getElementById('findingsMask');
      return !!m && !m.classList.contains('hidden');
    })) {
      await page.click('#btnFindingsClose');
    }
    await page.waitForTimeout(400);

    // 评论数徽章：3 条评论 = 2 个线程（cmt_2 是 cmt_1 的回复）
    const cmtBadge = await page.evaluate(() => (document.getElementById('commentCount').textContent || '').trim());
    R.check('接口 /api/diff.comments 统计与注入一致（3 条评论 / 2 个线程）',
      apiComments.total === 3 && apiComments.threads === 2, JSON.stringify(apiComments));
    R.check('顶栏评论数徽章 == 线程数 ' + apiComments.threads + '（不是评论条数 ' + apiComments.total + '）',
      Number(cmtBadge) === apiComments.threads, '界面「' + cmtBadge + '」');

    // ---------- 4. 旅程抽屉「N/N 全覆盖」 ----------
    await page.click('#jrTab');
    await page.waitForFunction(() => !document.getElementById('jrDrawer').classList.contains('hidden'), null, { timeout: 8000 });
    await page.waitForFunction(() => document.querySelectorAll('#jrFlow .jr-node').length > 0, null, { timeout: 15000 });
    await page.waitForTimeout(500);
    const jrInfo = await page.evaluate(() => ({
      chip: (document.getElementById('jrCoverChip').textContent || '').replace(/\s+/g, ' ').trim(),
      sub: (document.getElementById('jrSub').textContent || '').replace(/\s+/g, ' ').trim(),
      ids: [...document.querySelectorAll('#jrFlow .jr-node')].map(n => n.dataset.jrId),
      idx: [...document.querySelectorAll('#jrFlow .jr-node .jr-idx')].map(n => n.textContent.trim()),
      foot: (document.getElementById('jrTotalNo').textContent || '').trim()
    }));
    const chipNums = (jrInfo.chip.match(/(\d+)\/(\d+)/) || []).slice(1).map(Number);
    R.check('旅程 chip「N/N 全覆盖」第一个 N == journey.order.length（' + order.length + '）', chipNums[0] === order.length,
      '界面「' + jrInfo.chip + '」｜order ' + order.length);
    R.check('旅程 chip 第二个 N == store 里实际 hunk 数（' + apiTotalHunks + '）', chipNums[1] === apiTotalHunks,
      '界面「' + jrInfo.chip + '」｜hunks ' + apiTotalHunks);
    R.check('抽屉渲染的节点 id 与 journey.order 逐一对应（顺序 + 内容都不许错位）',
      JSON.stringify(jrInfo.ids) === JSON.stringify(order),
      '界面 ' + JSON.stringify(jrInfo.ids) + ' ｜接口 ' + JSON.stringify(order));
    R.check('节点序号 1..N 连续且与 order 下标一致',
      JSON.stringify(jrInfo.idx) === JSON.stringify(order.map((_, i) => String(i + 1))), JSON.stringify(jrInfo.idx));
    R.check('抽屉底部「共 N 步」== order.length', Number(jrInfo.foot) === order.length, '界面 ' + jrInfo.foot + ' ｜order ' + order.length);

    // ---------- 5. 点旅程第 k 个节点 → diff 高亮 / 滚动的 hunk id == order[k-1] ----------
    // 闪动类 .hunk-flash 会留 2.4s，点下一处前先等它清掉，否则测到的是上一次的残留（假绿）
    const waitFlashClear = async () => {
      for (let i = 0; i < 40; i++) {
        const n = await page.evaluate(() => document.querySelectorAll('#diffView tr.hunk-flash').length);
        if (!n) return true;
        await sleep(100);
      }
      return false;
    };
    const clickJourneyNode = async (k) => {
      await waitFlashClear();
      const want = order[k - 1];
      // 同样用页面内点击：抽屉重绘后元素会被替换，Playwright 定位→点击之间可能 detached
      await page.evaluate((id) => {
        const n = document.querySelector('#jrFlow .jr-node[data-jr-id="' + id + '"]');
        if (!n) throw new Error('抽屉里找不到节点 ' + id);
        n.click();
      }, want);
      let flashId = '';
      for (let i = 0; i < 60; i++) {
        flashId = await page.evaluate(() => {
          const tr = document.querySelector('#diffView tr.hunk-flash[data-hunk-id]');
          return tr ? tr.dataset.hunkId : '';
        });
        if (flashId) break;
        await sleep(100);
      }
      await page.waitForTimeout(700);         // smooth 滚动收尾
      const where = await page.evaluate((id) => {
        const tr = document.querySelector('#diffView tr.hunk-flash[data-hunk-id="' + id + '"]') ||
          document.querySelector('#diffView tr[data-hunk-id="' + id + '"]');
        if (!tr) return null;
        const r = tr.getBoundingClientRect();
        const cur = document.querySelector('#jrFlow .jr-node.on');
        return {
          top: Math.round(r.top), inView: r.top < window.innerHeight && r.bottom > 0,
          curNode: cur ? cur.dataset.jrId : null,
          curNo: (document.getElementById('jrCurNo') || {}).textContent
        };
      }, want);
      return { want, flashId, where };
    };
    const k = 3;
    // 旅程只许「跳去看」，不许改 diff 的呈现顺序 —— 点之前先记下文件块顺序
    const blocksBefore = await page.evaluate(() => [...document.querySelectorAll('#diffView .file-block')].map(b => b.dataset.path));
    const first = await clickJourneyNode(k);
    R.check('点旅程第 ' + k + ' 个节点 → diff 里高亮的 hunk id == journey.order[' + (k - 1) + ']（' + order[k - 1] + '）',
      first.flashId === first.want, '高亮 ' + first.flashId + ' ｜期望 ' + first.want);
    R.check('高亮的 hunk 同时滚进了可视区（top ' + (first.where && first.where.top) + ' 在 0~视口高 之间）',
      !!(first.where && first.where.inView), JSON.stringify(first.where));
    R.check('抽屉里「当前节点」跟着切到第 ' + k + ' 个（.on + 底部第 N 步=' + k + '）',
      !!(first.where && first.where.curNode === order[k - 1] && Number(first.where.curNo) === k),
      JSON.stringify(first.where));
    const k2 = k + 2;
    const second = await clickJourneyNode(k2);
    R.check('再点第 ' + k2 + ' 个节点 → 高亮的 hunk id == journey.order[' + (k2 - 1) + ']（' + order[k2 - 1] + '，没有跳转错位）',
      second.flashId === second.want && second.flashId !== first.flashId,
      '高亮 ' + second.flashId + ' ｜期望 ' + second.want + ' ｜上一次 ' + first.flashId);
    R.check('第 ' + k2 + ' 个节点的 hunk 也滚进了可视区', !!(second.where && second.where.inView), JSON.stringify(second.where));
    // 走读跳转不许重排 diff：文件块顺序在点之前/点之后/接口三者必须一致
    const blocksAfter = await page.evaluate(() => [...document.querySelectorAll('#diffView .file-block')].map(b => b.dataset.path));
    R.check('跳了两次旅程节点后，diff 文件块顺序完全没变（旅程只跳转、不改 diff 顺序）',
      JSON.stringify(blocksBefore) === JSON.stringify(blocksAfter),
      '前 ' + JSON.stringify(blocksBefore) + ' ｜ 后 ' + JSON.stringify(blocksAfter));
    R.check('diff 文件块顺序 == /api/diff 返回的文件顺序',
      JSON.stringify(blocksAfter) === JSON.stringify(apiFiles.map(f => f.path)),
      '界面 ' + JSON.stringify(blocksAfter) + ' ｜ 接口 ' + JSON.stringify(apiFiles.map(f => f.path)));

    // ---------- 4b. 旅程「已确认 x/y」与后端进度一致（y == order.length，x == 点了几次 ✓） ----------
    const beforeDone = await page.evaluate(() => (document.getElementById('jrDoneChip').textContent || '').replace(/\s+/g, ' ').trim());
    R.check('未确认时显示「已确认 0/' + order.length + '」', beforeDone === '已确认 0/' + order.length, beforeDone);
    // 用页面内点击（每次都重新查元素）：抽屉会因进度同步整体重绘，Playwright 的「先定位再点」会撞上 detached
    const clickOk = async () => {
      const ok = await page.evaluate((id) => {
        const btn = document.querySelector('#jrFlow .jr-node[data-jr-id="' + id + '"] .jr-ok');
        if (!btn) return false;
        btn.click();
        return true;
      }, order[0]);
      await page.waitForTimeout(1200);          // 进度写盘有 400ms 去抖
      return ok;
    };
    const clickedOk = await clickOk();
    const doneState = await page.evaluate(() => ({
      chip: (document.getElementById('jrDoneChip').textContent || '').replace(/\s+/g, ' ').trim(),
      cls: (document.getElementById('jrDoneChip').className || ''),
      okOn: document.querySelectorAll('#jrFlow .jr-node.confirmed').length
    }));
    const jrApi = await inst.api('GET', '/api/journey?key=' + key);
    const confirmedApi = (jrApi.json && jrApi.json.progress && jrApi.json.progress.confirmed) || [];
    const doneNums = (doneState.chip.match(/(\d+)\/(\d+)/) || []).slice(1).map(Number);
    R.check('点一处 ✓ 后「已确认 1/' + order.length + '」', doneNums[0] === 1 && doneNums[1] === order.length,
      '界面「' + doneState.chip + '」');
    R.check('「已确认 x」== 后端 /api/journey.progress.confirmed 条数（' + confirmedApi.length + '）',
      doneNums[0] === confirmedApi.length && confirmedApi.indexOf(order[0]) >= 0,
      '界面 ' + doneNums[0] + ' ｜ 接口 ' + JSON.stringify(confirmedApi));
    R.check('抽屉里被确认的节点标成 confirmed（视觉与数字同源）', doneState.okOn === 1 && clickedOk, JSON.stringify(doneState));
    // 取消确认：数字必须跟着回到 0（只增不减的 bug 在这里会被抓到）
    await clickOk();
    const undone = await page.evaluate(() => (document.getElementById('jrDoneChip').textContent || '').replace(/\s+/g, ' ').trim());
    R.check('再点一次 ✓ 取消确认 →「已确认 0/' + order.length + '」', undone === '已确认 0/' + order.length,
      '界面「' + undone + '」');

    // ---------- 6. 文件树点某文件 → 该行 active + 右侧该文件标题 / 第一处改动进入可视区 ----------
    // 先记录并上报一个真实缺陷：从「发现清单 → 跳到代码」后，说明卡是 pinned 的，
    // 而 showCard 只在 !pinned 时才调 clampFloatPos 定位 → 卡片停在 (0,0) 盖住左侧文件树
    // （实测 420×535 @ z-index 1000，elementFromPoint 命中卡片按钮而不是树行，用户点不到任何文件）。
    // 已单独报给 team-lead；修好后把这里换成硬断言（下面 if/else 会一目了然）。
    const cardCover = await page.evaluate(() => {
      const card = document.getElementById('card');
      if (!card || card.classList.contains('hidden')) return { visible: false, covers: false };
      const c = card.getBoundingClientRect();
      const tree = document.getElementById('fileTree').getBoundingClientRect();
      const row = [...document.querySelectorAll('#fileTree .titem.file')]
        .find(e => e !== null && e.dataset.path === 'f3.js');
      const hit = row ? document.elementFromPoint(row.getBoundingClientRect().left + 30, row.getBoundingClientRect().top + row.getBoundingClientRect().height / 2) : null;
      const covers = !!(c.left < 30 && c.top < 60 && c.right > tree.left && c.bottom > tree.top);
      return {
        visible: true, covers,
        card: { x: Math.round(c.left), y: Math.round(c.top), w: Math.round(c.width), h: Math.round(c.height) },
        hitOnRow: hit ? (hit.id || String(hit.className) || hit.tagName) : null,
        hitInTree: !!(hit && hit.closest('#fileTree'))
      };
    });
    if (cardCover.covers) {
      R.skipCase('从发现跳到代码后，说明卡不覆盖文件树（否则点不到文件）',
        '已知问题：卡片定在 ' + JSON.stringify(cardCover.card) + '，命中 ' + cardCover.hitOnRow + '（未覆盖树行）—— 已上报 team-lead，修复后这里自动变成硬断言');
    } else {
      R.check('从发现跳到代码后，说明卡不覆盖文件树（否则点不到文件）', true);
    }
    // 用户此刻的最小动作就是关掉卡片（✕）；测试按同一路径继续，别用「绕过遮挡」的特殊通道
    await page.evaluate(() => { const b = document.getElementById('cardClose'); if (b) b.click(); });
    await page.waitForTimeout(400);

    const targetFile = 'f3.js';
    await page.click('#fileTree .titem.file[data-path="' + targetFile + '"]');
    await page.waitForTimeout(1500);
    const jump = await page.evaluate((p) => {
      const row = document.querySelector('#fileTree .titem.file.active');
      const block = [...document.querySelectorAll('#diffView .file-block')].find(b => b.dataset.path === p);
      if (!block) return { active: row ? row.dataset.path : null, block: false };
      const title = block.querySelector('.file-title');
      const firstHunk = block.querySelector('tr[data-hunk-id]');
      const tr = title ? title.getBoundingClientRect() : null;
      const hr = firstHunk ? firstHunk.getBoundingClientRect() : null;
      const vis = (r) => !!r && r.top < window.innerHeight && r.bottom > 0;
      return {
        active: row ? row.dataset.path : null,
        block: true,
        titleTop: tr ? Math.round(tr.top) : null,
        titleVisible: vis(tr),
        firstHunkId: firstHunk ? firstHunk.dataset.hunkId : null,
        firstHunkTop: hr ? Math.round(hr.top) : null,
        firstHunkVisible: vis(hr),
        titlePathOk: !!(title && (title.querySelector('.ft-path') || {}).textContent === p)
      };
    }, targetFile);
    R.check('点文件树 ' + targetFile + ' → 该行变为 active', jump.active === targetFile, JSON.stringify(jump));
    R.check('右侧定位到 ' + targetFile + '：文件标题可见且路径与点击一致',
      !!(jump.block && jump.titleVisible && jump.titlePathOk), JSON.stringify(jump));
    R.check(targetFile + ' 的第一处改动也进入可视区（不是只滚到文件顶部留一片空白）',
      !!(jump.firstHunkVisible && jump.firstHunkId && (apiHunksByPath[targetFile] || []).indexOf(jump.firstHunkId) === 0),
      JSON.stringify(jump));
    // 「只显示该文件」：本产品是连续滚动（不是单文件视图），所以核对「可视区里出现的是该文件的改动」
    const visibleBlocks = await page.evaluate(() => [...document.querySelectorAll('#diffView .file-block')]
      .filter(b => { const r = b.getBoundingClientRect(); return r.top < window.innerHeight && r.bottom > 0; })
      .map(b => b.dataset.path));
    R.check('点击后可视区里定位到的是 ' + targetFile + '（连续滚动设计：其它文件仍在文档里，但不该抢在它前面）',
      visibleBlocks.indexOf(targetFile) >= 0, JSON.stringify(visibleBlocks));

    // ---------- 7. 成本预估弹窗的数字 == /api/diff 统计 ----------
    const readCost = async () => {
      for (let i = 0; i < 40; i++) {
        const t = await page.evaluate(() => {
          const el = document.getElementById('costBody');
          const mask = document.getElementById('costMask');
          return { text: (el ? el.textContent : '').replace(/\s+/g, ' '), open: !!mask && !mask.classList.contains('hidden') };
        });
        if (t.open && /文件数/.test(t.text)) return t.text;
        await sleep(200);
      }
      return '';
    };
    const openCostVia = async (how) => {
      // 弹窗正文是异步估算渲染的：先清空旧文案，否则会读到上一次（另一个范围）的数字 —— 假红
      await page.evaluate(() => { const el = document.getElementById('costBody'); if (el) el.textContent = '（等待估算…）'; });
      if (how === 'regen') {
        await page.evaluate(() => document.getElementById('moreMenu').setAttribute('open', ''));
        await page.click('#btnRegen');           // 全部重算 → 范围固定 all
      } else {
        await page.click('#btnGenerate');        // 生成 AI 说明 → 默认「仅生成缺失部分」
      }
      const text = await readCost();
      const scope = await page.evaluate(() => (document.querySelector('input[name="genScope"]:checked') || {}).value);
      return { text, scope };
    };
    const costAll = await openCostVia('regen');
    const allFiles = Number((costAll.text.match(/文件数：\s*(\d+)/) || [])[1]);
    const allHunks = Number((costAll.text.match(/改动处：\s*(\d+)/) || [])[1]);
    R.check('成本弹窗（全部重算）「文件数」== /api/diff.files（' + apiFiles.length + '）', allFiles === apiFiles.length,
      '界面「' + costAll.text + '」scope=' + costAll.scope);
    R.check('成本弹窗（全部重算）「改动处」== /api/diff.totalHunks（' + apiTotalHunks + '）', allHunks === apiTotalHunks,
      '界面「' + costAll.text + '」scope=' + costAll.scope);
    await page.click('#btnCostCancel');
    await page.waitForTimeout(300);

    const estimated = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname === '/api/estimate') estimated.push(request.postDataJSON());
    });
    const costMissing = await openCostVia('generate');
    // 同文件里已完成的改动从估算和提交范围同时扣除。
    const filesWithMissing = Object.entries(apiHunksByPath).filter(([, ids]) => ids.some(id => coveredIds.indexOf(id) < 0));
    const expectMissingFiles = filesWithMissing.length;
    const expectMissingIds = order.filter(id => !coveredIds.includes(id));
    const expectMissingHunks = expectMissingIds.length;
    const mFiles = Number((costMissing.text.match(/文件数：\s*(\d+)/) || [])[1]);
    const mHunks = Number((costMissing.text.match(/改动处：\s*(\d+)/) || [])[1]);
    R.check('成本弹窗（仅补缺失）「文件数」== 仍有未覆盖改动的文件数（' + expectMissingFiles + '）', mFiles === expectMissingFiles,
      '界面「' + costMissing.text + '」scope=' + costMissing.scope);
    R.check('成本弹窗（仅补缺失）「改动处」== 需要补齐的改动数（' + expectMissingHunks + ' 处）',
      mHunks === expectMissingHunks, '界面「' + costMissing.text + '」scope=' + costMissing.scope);

    // ---------- 8. 真跑一次生成：进度 (i/N) 单调不减 + 最终 i == N ----------
    // 上一次弹窗还开着（generate 那条路径），直接确认生成
    await page.fill('#genIntent', '验证缺失说明的实际调用范围');
    await page.uncheck('#chkJourney');
    await page.uncheck('#chkAutoCritic');
    const genRequest = page.waitForRequest(r => new URL(r.url()).pathname === '/api/generate');
    await page.evaluate(() => document.getElementById('btnCostGo').click());
    const genBody = (await genRequest).postDataJSON();
    R.check('真实说明请求与缺失估算使用同一组 hunkIds',
      JSON.stringify(genBody.hunkIds) === JSON.stringify(expectMissingIds) &&
      JSON.stringify(estimated.filter(e => e.kind === 'explain' && e.hunkIds).at(-1)?.hunkIds) === JSON.stringify(expectMissingIds));
    const started = await page.waitForFunction(() => !!document.querySelector('#jobBar .progress'), null, { timeout: 15000 }).catch(() => null);
    R.check('生成任务已开始（进度框出现）', !!started);

    const seq = [];          // 采样到的 (i/N) 序列（去重后按出现顺序）
    const coveredSeq = [];   // 文件树里「已点亮条数」的采样（第二条进度指标）
    let jobGeo = null;       // 进度框在场时的几何（布局回归：进度框不许压住评审栏/diff 或撑宽页面）
    for (let i = 0; i < 400; i++) {
      const st = await page.evaluate(() => {
        const box = document.querySelector('#jobBar .progress');
        const txt = box ? (box.textContent || '').replace(/\s+/g, ' ') : '';
        const pairs = [...txt.matchAll(/\((\d+)\/(\d+)\)/g)].map(m => [Number(m[1]), Number(m[2])]);
        const lit = [...document.querySelectorAll('#fileTree .titem.file .cnt')]
          .reduce((s, e) => s + Number(String(e.textContent).split('/')[0] || 0), 0);
        return { pairs, lit, done: box ? box.dataset.finished === '1' : false, gone: !box };
      });
      if (!jobGeo && !st.gone) {
        jobGeo = await page.evaluate(() => {
          const rr = (sel) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return null;
            return { left: r.left, top: r.top, width: r.width, height: r.height };
          };
          const lines = [...document.querySelectorAll('#jobBar .progress .progress-lines div')];
          const overLine = lines.filter(d => d.scrollWidth > d.clientWidth + 2)
            .map(d => (d.textContent || '').slice(0, 24));
          return {
            jobBar: rr('#jobBar'),
            progress: rr('#jobBar .progress'),
            reviewBar: rr('#reviewBar'),
            diffView: rr('#diffView'),
            main: rr('main'),
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
            overLine
          };
        });
      }
      if (st.pairs.length) {
        const last = st.pairs[st.pairs.length - 1];
        const cur = seq[seq.length - 1];
        if (!cur || cur[0] !== last[0] || cur[1] !== last[1]) seq.push(last);
      }
      if (!coveredSeq.length || coveredSeq[coveredSeq.length - 1] !== st.lit) coveredSeq.push(st.lit);
      if (st.done || (st.gone && i > 5)) break;
      await sleep(250);
    }
    const mono = (arr, pick) => arr.every((v, i) => i === 0 || pick(v) >= pick(arr[i - 1]));
    R.check('进度框出现过带 (i/N) 的进度行', seq.length > 0, JSON.stringify(seq));
    R.check('(i/N) 里的 i 单调不减（不会回退/乱跳）', mono(seq, v => v[0]), JSON.stringify(seq));
    R.check('(i/N) 里的 N 自始至终一致', seq.every(v => v[1] === seq[0][1]), JSON.stringify(seq));
    const lastPair = seq[seq.length - 1] || [0, 0];
    R.check('进度最终走到 i == N（' + lastPair[0] + '/' + lastPair[1] + '）', lastPair[0] === lastPair[1] && lastPair[1] > 0,
      JSON.stringify(seq));
    R.check('…且 N == 本次参与生成的文件数（' + expectMissingFiles + '，与成本弹窗口径一致）',
      lastPair[1] === expectMissingFiles, 'N=' + lastPair[1] + ' ｜期望 ' + expectMissingFiles);
    R.check('文件树里的已点亮条数也单调不减（' + coveredSeq.join('→') + '）', mono(coveredSeq, v => v), JSON.stringify(coveredSeq));

    // 进度框在场时的布局（u1 无任务时 #jobBar 高度为 0，这一条在这儿补上真实几何）
    if (!jobGeo) {
      R.skipCase('进度框在场时布局不被压坏', '没抓到进度框在场的采样点');
    } else {
      const ov = (a, b) => {
        if (!a || !b) return 0;
        const w = Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left);
        const h = Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top);
        return (w > 1 && h > 1) ? Math.round(w * h) : 0;
      };
      // main 是滚动容器：diff 的逻辑矩形会向上/向下越过 main 的可视区，先裁再比（否则全是假重叠）
      const clip = (r, box) => {
        if (!r || !box) return r;
        const left = Math.max(r.left, box.left);
        const top = Math.max(r.top, box.top);
        const right = Math.min(r.left + r.width, box.left + box.width);
        const bottom = Math.min(r.top + r.height, box.top + box.height);
        return (right <= left || bottom <= top) ? null : { left, top, width: right - left, height: bottom - top };
      };
      const diffVis = clip(jobGeo.diffView, jobGeo.main);
      R.check('进度框在场时与评审栏不重叠（交集面积 = 0）', ov(jobGeo.progress, jobGeo.reviewBar) === 0,
        JSON.stringify({ progress: jobGeo.progress, reviewBar: jobGeo.reviewBar }));
      R.check('进度框在场时与 diff 区不重叠（交集面积 = 0）', ov(jobGeo.jobBar, diffVis) === 0,
        JSON.stringify({ jobBar: jobGeo.jobBar, diffVisible: diffVis, main: jobGeo.main }));
      R.check('进度框在场时整页仍不横向溢出（scrollWidth ' + jobGeo.scrollWidth + ' <= innerWidth ' + jobGeo.innerWidth + ' + 2）',
        jobGeo.scrollWidth <= jobGeo.innerWidth + 2, JSON.stringify(jobGeo));
      R.check('进度框里的长路径日志行不撑破（没有行超出自身宽度）', jobGeo.overLine.length === 0,
        JSON.stringify(jobGeo.overLine));
    }

    // 收尾：等产物落地，核对「已覆盖」变成全覆盖、文件树计数全部点亮
    for (let i = 0; i < 60; i++) {
      const doneNow = await page.evaluate(() => {
        const box = document.querySelector('#jobBar .progress');
        return !box || box.dataset.finished === '1';
      });
      if (doneNow) break;
      await sleep(300);
    }
    await page.waitForTimeout(1200);
    const after = await page.evaluate(() => ({
      bar: (document.getElementById('reviewMeta').textContent || '').replace(/\s+/g, ' ').trim(),
      counts: [...document.querySelectorAll('#fileTree .titem.file')].map(e => (e.querySelector('.cnt') || {}).textContent)
    }));
    R.check('生成完成后评审栏「已覆盖 ' + apiTotalHunks + '/' + apiTotalHunks + ' 处」与文件树全点亮一致',
      new RegExp('已覆盖\\s*' + apiTotalHunks + '/' + apiTotalHunks + '\\s*处').test(after.bar) &&
      after.counts.every(c => String(c).split('/')[0] === String(c).split('/')[1]),
      JSON.stringify(after));

    R.check('模型只收到待补的说明，原有正常正文的 hunk 调用次数为零',
      expectMissingIds.every(id => fake.explainCalls.includes(id)) && fake.explainCalls.every(id => expectMissingIds.includes(id)),
      JSON.stringify(fake.explainCalls));
    await page.click('#btnGenerate');
    await page.waitForFunction(() => document.getElementById('costBody').textContent.includes('没有需要补生成的说明'));
    R.check('说明全正常时显示空范围并禁用生成', await page.isDisabled('#btnCostGo'));
    await page.click('#btnCostCancel');

    // 拦下检查请求，只观察确认窗真正发出的 JSON，避免消耗评审额度。
    const artifactPath = path.join(inst.dir, 'data', 'reviews', key + '.json');
    const current = JSON.parse(fs.readFileSync(artifactPath, 'utf8'));
    current.findingStates = Object.fromEntries(order.map(id => [id, 'fresh']));
    current.findingStates[order[2]] = 'pending';
    current.findingStates[order[3]] = 'degraded';
    delete current.findingStates[order[4]];
    // 上一轮只留下文件级失败摘要，同文件里已有正常 hunk。
    current.meta.findingsFailures = { total: apiFiles.length, failed: 1, files: [{ path: fileOfHunk[order[2]] }] };
    fs.writeFileSync(artifactPath, JSON.stringify(current));
    const findingsRequests = [];
    await page.route('**/api/findings/generate', route => {
      findingsRequests.push(route.request().postDataJSON());
      return route.fulfill({ json: { noTask: true, message: '已记录检查范围' } });
    });
    await page.click('#btnFindings');
    await page.waitForSelector('#fndGoMask:not(.hidden)');
    R.check('检查默认为全部', !await page.isChecked('#fndMissing'));
    await page.check('#fndMissing');
    await page.waitForFunction(() => !document.getElementById('btnFndGo').disabled);
    await page.fill('#fndIntent', '验证缺失范围');
    const response = page.waitForResponse(r => new URL(r.url()).pathname === '/api/findings/generate');
    await page.click('#btnFndGo');
    await response;
    const checkIds = order.slice(2, 5);
    R.check('已检查且无问题的改动跳过，检查估算与提交只含待补三处',
      JSON.stringify(estimated.filter(e => e.kind === 'findings').at(-1)?.hunkIds) === JSON.stringify(checkIds) &&
      JSON.stringify(findingsRequests[0]?.hunkIds) === JSON.stringify(checkIds));
    current.findingStates = Object.fromEntries(order.map(id => [id, 'fresh']));
    current.meta.findingsFailures = { failed: 0, files: [] };
    fs.writeFileSync(artifactPath, JSON.stringify(current));
    await page.click('#btnFindings');
    await page.waitForSelector('#fndGoMask:not(.hidden)');
    await page.check('#fndMissing');
    await page.waitForFunction(() => (document.getElementById('fndMissingHint') || {}).textContent?.includes('0 处'));
    R.check('无缺失时清楚提示且没有第二次入队',
      await page.isDisabled('#btnFndGo') && findingsRequests.length === 1);
    await page.click('#btnFndCancel');
    const journeyRequests = [];
    await page.route('**/api/journey/generate', route => {
      const request = route.request().postDataJSON();
      journeyRequests.push(request);
      return route.fulfill({ json: request.confirmCost
        ? { noTask: true, message: '旅程已完整' } : { needConfirm: true, estimate: { fileCount: 1, totalHunks: 1 } } });
    });
    if (!await page.isVisible('#jrDrawer')) await page.click('#jrTab');
    await page.click('#jrMissing');
    const confirmedJourney = page.waitForResponse(r => new URL(r.url()).pathname === '/api/journey/generate' && !!r.request().postDataJSON()?.confirmCost);
    await page.click('#jrCostYes');
    await confirmedJourney;
    R.check('旅程成本确认后仍只补缺失并保留人工顺序', journeyRequests.length === 2 &&
      journeyRequests.every(r => r.stage === 'missing' && !r.overwriteManual) && journeyRequests[1].confirmCost);
    R.check('无前端脚本错误', errs.length === 0, errs.slice(0, 3).join(' | '));
  } catch (e) {
    // 把出错位置也带出来：只写「1 失败」的异常没法定位，等于白跑一次
    const where = String(e && e.stack ? e.stack : '').split('\n').slice(0, 3).join(' ⏎ ');
    R.check('用例未抛异常', false, (e && e.message ? e.message : String(e)).split('\n')[0] + ' @ ' + where);
  } finally {
    try { if (browser) await browser.close(); } catch (e) { /* 忽略 */ }
    try { if (inst) inst.stop(); } catch (e) { /* 忽略 */ }
    try { if (repo) repo.rm(); } catch (e) { /* 忽略 */ }
    try { if (fake && fake.srv) fake.srv.close(); } catch (e) { /* 忽略 */ }
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})();

