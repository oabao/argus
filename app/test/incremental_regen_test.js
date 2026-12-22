// test/incremental_regen_test.js —— 增量重生成（v2.26）
//
// 用户口径（拍板原话）：
//   对于明确变化的 diff，全量重新生成说明和检查；
//   对于未变动的 diff，要过一遍当前变动的 diff 对其有没有影响 ——
//   没影响可以不重新生成，有影响就重新生成；**保守逻辑：怀疑有影响就重新生成**；
//   生成的包含说明和检查。
//   补充拍板：不要异步；先识别影响集，把影响集标为**过时**，然后全部重新生成。
//   宁愿用户看不到，也不希望看到错误的。
//
// 因此影响集必须是**确定性**的（提取符号 → 扫仓库找引用），不能交给模型猜
// （模型没仓库，而真正危险的影响恰恰是表面不相似的：配置键、返回值约定、共享状态）。
//
// 本用例锁四件事：
//   ① 位置无关指纹与「搬家识别」：只是行号移动 / hunk 合并 / 拆分 / 文件重命名，用户数据必须跟着走；
//   ② 符号提取与引用扫描的规则（含「判不出来就保守扩大」）；
//   ③ 说明重跑集与检查重跑集**边界不同**（前者只看真实变化，后者走依赖闭包）；
//   ④ 检查侧真的只跑这一批，且别处的旧发现一条都不许删；进度里如实记账。
//
// 运行：node test/incremental_regen_test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { parseUnifiedDiff, decorateHunks, relocateOrphans, hunkContentId, staleInfo } = require('../src/core/diffparse');
const { contentFingerprint } = require('../src/core/anchor');
const impact = require('../src/engine/impact');
const { ensureFinding } = require('../src/core/versions');
const { createDetector } = require('../src/engine/detector');

let pass = 0, fail = 0;
async function ok(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + (e && e.message ? e.message : e)); }
}

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------
const DIFF = [
  'diff --git a/src/a.js b/src/a.js',
  '--- a/src/a.js',
  '+++ b/src/a.js',
  '@@ -1,2 +1,2 @@',
  '-const x = 1;',
  '+const x = 2;',
  ' keep();',
  '@@ -10,2 +10,2 @@',
  '-const p = 1;',
  '+const p = 2;',
  ' keep2();',
  'diff --git a/src/b.js b/src/b.js',
  '--- a/src/b.js',
  '+++ b/src/b.js',
  '@@ -20,2 +20,2 @@',
  '-const q = 1;',
  '+const q = 2;',
  ' keep3();',
  ''
].join('\n');

// 同一份改动，但「文件开头插了 5 行」—— 行号全部后移，内容一个字没变
const DIFF_SHIFTED = DIFF
  .replace('@@ -1,2 +1,2 @@', '@@ -6,2 +6,2 @@')
  .replace('@@ -10,2 +10,2 @@', '@@ -15,2 +15,2 @@')
  .replace('@@ -20,2 +20,2 @@', '@@ -25,2 +25,2 @@');

function filesOf(diff) {
  const files = decorateHunks(parseUnifiedDiff(diff));
  const all = [];
  for (const f of files) for (const h of f.hunks) all.push({ id: h.id, file: f.path, header: h.header, diffText: h.diffText });
  return { files, all };
}
const BASE = filesOf(DIFF);
const SHIFTED = filesOf(DIFF_SHIFTED);

function seedStore(ids) {
  const store = { hunks: {}, contexts: {}, threads: {}, findings: {}, comments: {}, flowcharts: {}, meta: { model: 'm' } };
  for (const it of ids) {
    store.hunks[it.id] = { file: it.file, body: '**改动逻辑**：' + it.id + ' 的说明（用户攒下来的）' };
    store.contexts[it.id] = { file: it.file, header: '@@ -1,1 +1,1 @@', diffText: it.diffText };
    store.threads[it.id] = [{ user: 'alice', text: '这里我追问过一句' }];
    store.findings[it.id] = [{ hunkId: it.id, severity: 'major', title: '老的发现', status: 'adopted' }];
    store.comments[it.id] = [{ user: 'bob', text: '行级评论' }];
    store.flowcharts[it.id] = { at: '2026-01-01T00:00:00Z' };
  }
  return store;
}

// 临时仓库（引用扫描用）
function makeRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-impact-'));
  for (const [rel, text] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  }
  return { dir, rm: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* 忽略 */ } } };
}

// 内存产物（detector 用）
function memArtifacts(initial) {
  let mem = initial ? JSON.parse(JSON.stringify(initial)) : null;
  return {
    current: () => mem,
    loadReview: async () => (mem == null ? null : JSON.parse(JSON.stringify(mem))),
    saveReview: async (k, s) => { mem = JSON.parse(JSON.stringify(s)); }
  };
}
function findIds(text) {
  return [...String(text).matchAll(/\[HUNK_ID\] ([0-9a-f]{8})/g)].map(m => m[1]);
}
function findingsJson(ids) {
  return JSON.stringify({
    findings: ids.map(id => ({
      hunkId: id, severity: 'minor', category: 'bug', confidence: 'high',
      title: '标题 ' + id, description: 'd', suggestion: 's'
    }))
  });
}

function mkDetector(opts) {
  const o = opts || {};
  const artifacts = memArtifacts(o.store);
  let handler = null;
  const det = createDetector({
    artifacts,
    llm: {
      loadSettings: () => ({}),
      reviewModelsInUse: () => [{ name: 'm1', provider: 'custom', endpoint: 'http://x', model: 'm1', apiKey: 'k' }],
      llmChatWith: async (cfg, msgs) => { if (o.llmThrows) throw new Error('端点 500'); return findingsJson(findIds(msgs[msgs.length - 1].content)); },
      llmChat: async (msgs) => { if (o.llmThrows) throw new Error('端点 500'); return findingsJson(findIds(msgs[msgs.length - 1].content)); }
    },
    kb: { buildBlock: async () => ({ block: '', used: 0 }) },
    queue: { on: (t, h) => { if (t === 'findings') handler = h; } },
    rules: null,
    agent: { reviewAgentsInUse: () => [], agentToolEntries: () => [] }
  });
  return { handler, det, artifacts };
}

(async () => {
  console.log('增量重生成（v2.26）');

  // =========================================================================
  // A. 位置无关指纹
  // =========================================================================
  await ok('A1 前面插几行 → 同一批改动的锚点（hunkId）全部改变（这就是以前丢数据的原因）', () => {
    assert.deepStrictEqual(BASE.all.map(x => x.id).filter(id => SHIFTED.all.some(y => y.id === id)), [],
      '行号后移后不应有任何 id 幸存，否则本用例的前提不成立');
  });

  await ok('A2 「文件路径 + 变更行内容」的指纹完全一致（所以认得出是同一处改动）', () => {
    for (let i = 0; i < BASE.all.length; i++) {
      assert.strictEqual(hunkContentId(BASE.all[i].file, BASE.all[i].diffText),
        hunkContentId(SHIFTED.all[i].file, SHIFTED.all[i].diffText), '第 ' + (i + 1) + ' 处内容没变，指纹必须一样');
    }
  });

  await ok('A3 内容真的变了 → 指纹跟着变（不会把「改了内容」误判成「搬了家」）', () => {
    assert.notStrictEqual(contentFingerprint('src/a.js', ['+const x = 2;']), contentFingerprint('src/a.js', ['+const x = 3;']));
  });

  await ok('A4 不同文件里的相同内容 → 指纹不同（文件路径参与计算）', () => {
    assert.notStrictEqual(contentFingerprint('src/a.js', ['+const x = 2;']), contentFingerprint('src/b.js', ['+const x = 2;']));
  });

  // =========================================================================
  // B. 搬家识别：行号移动 / 合并 / 拆分 / 重命名 / 改写
  // =========================================================================
  await ok('B1 行号后移：说明/追问/评论/AI 发现/流程图 全部迁到新锚点，老锚点清空', () => {
    const store = seedStore(BASE.all);
    const r = relocateOrphans(store, SHIFTED.files);
    assert.strictEqual(r.moved.length, 3, '3 处都只是搬家，实际迁移 ' + r.moved.length + '（removed=' + JSON.stringify(r.removed) + '）');
    assert.ok(r.moved.every(x => x.kind === 'moved'));
    assert.deepStrictEqual(r.removed, [], '不该有改动被判成「真消失」');
    for (let i = 0; i < BASE.all.length; i++) {
      const from = BASE.all[i].id, to = SHIFTED.all[i].id;
      assert.strictEqual(store.hunks[from], undefined, '老锚点上的说明应已迁走');
      assert.ok(store.hunks[to] && /的说明（用户攒下来的）/.test(store.hunks[to].body), '新锚点上要有原说明');
      assert.ok(store.threads[to] && store.threads[to].length === 1, '追问线程要跟着走');
      assert.ok(store.findings[to] && store.findings[to].length === 1, 'AI 发现要跟着走');
      assert.ok(store.comments[to] && store.comments[to].length === 1, '行级评论要跟着走');
      assert.ok(store.flowcharts[to], '流程图登记要跟着走');
    }
  });

  // 扩展：新 hunk 包含旧 hunk 的全部变更行，但多出了旧数据里没有的新增行（如 amend 往新文件追加函数）
  // 这不是「合并搬家」：新增代码没有被评审过，必须保持 missing 让增量任务重跑。
  await ok('B2 hunk 扩展（旧行仍在新 hunk 内 + 多出新增行）：不判合并迁移，说明仍需重跑，用户数据对齐新锚点', () => {
    const store = seedStore([]);
    store.hunks.old00001 = { file: 'src/m.js', body: '老说明 A' };
    store.contexts.old00001 = { file: 'src/m.js', header: '@@ -1,2 +1,2 @@', diffText: '-a1();\n+a2();' };
    store.threads.old00001 = [{ user: 'a', text: '追问 A' }];
    store.findings.old00001 = [{ hunkId: 'old00001', title: '老发现 A', status: 'adopted' }];
    store.comments.old00001 = [{ user: 'b', text: '行级评论 A' }];
    const merged = decorateHunks(parseUnifiedDiff([
      'diff --git a/src/m.js b/src/m.js', '--- a/src/m.js', '+++ b/src/m.js',
      '@@ -1,6 +1,6 @@', '-a1();', '+a2();', '-b1();', '+b2();', ' tail();', ''
    ].join('\n')));
    const r = relocateOrphans(store, merged);
    const newId = merged[0].hunks[0].id;
    assert.strictEqual(r.moved.length, 0, '夹带新增行不能判成搬家/合并，实际 ' + JSON.stringify(r));
    assert.strictEqual(r.kept.length, 1, '有重叠但内容已扩展，应保守保留旧数据');
    assert.strictEqual(r.expanded.length, 1, '应记录扩展 hunk（用户数据迁到新锚点，说明不迁移）');
    assert.strictEqual(r.expanded[0].to, newId);
    assert.ok(store.hunks.old00001 && store.hunks.old00001.body === '老说明 A', '旧说明保留为过时，不冒充新内容');
    assert.strictEqual(store.hunks[newId], undefined, '新 hunk 不能继承旧说明');
    assert.ok(store.findings[newId] && store.findings[newId].length === 1 && store.findings[newId][0].hunkId === newId,
      '旧发现要迁到新锚点并更新 hunkId，避免复核缺上下文');
    assert.ok(store.threads[newId] && store.threads[newId].length === 1, '追问要迁到新锚点');
    assert.ok(store.comments[newId] && store.comments[newId].length === 1, '行级评论要迁到新锚点');
    assert.strictEqual(store.findings.old00001, undefined, '老锚点不要留重复发现');
    const st = staleInfo(store, merged);
    assert.ok(st.missing.includes(newId), '新 hunk 必须保持 missing 以便重跑，实际 ' + JSON.stringify(st.missing));
  });

  // 拆分：一个旧 hunk 拆成两个新 hunk（新内容各是老内容的子集）
  await ok('B3 hunk 拆分（一旧 → 两新）：数据迁到最贴近的新锚点，不丢', () => {
    const store = seedStore([]);
    store.hunks.old00002 = { file: 'src/s.js', body: '老说明 B' };
    store.contexts.old00002 = { file: 'src/s.js', header: '@@ -1,8 +1,8 @@', diffText: '-a1();\n+a2();\n-b1();\n+b2();' };
    store.comments.old00002 = [{ user: 'c', text: '评论 B' }];
    const split = decorateHunks(parseUnifiedDiff([
      'diff --git a/src/s.js b/src/s.js', '--- a/src/s.js', '+++ b/src/s.js',
      '@@ -1,3 +1,3 @@', '-a1();', '+a2();', ' x();',
      '@@ -20,3 +20,3 @@', '-b1();', '+b2();', ' y();', ''
    ].join('\n')));
    const r = relocateOrphans(store, split);
    assert.strictEqual(r.moved.length, 1, '应识别为拆分并迁移，实际 ' + JSON.stringify(r));
    assert.strictEqual(r.moved[0].kind, 'split');
    assert.ok(store.comments[r.moved[0].to] && store.comments[r.moved[0].to].length === 1, '评论要跟着走');
  });

  await ok('B4 文件重命名（git diff -M 给了 rename from/to）：说明与评论跟着搬到新路径', () => {
    const store = seedStore([]);
    store.hunks.old00003 = { file: 'src/old_name.js', body: '重命名前写的说明' };
    // 产物里存的是**整段** diffText（含上下文行），指纹按同一来源算才对得上
    store.contexts.old00003 = { file: 'src/old_name.js', header: '@@ -1,2 +1,2 @@', diffText: '-a();\n+b();\n k();' };
    store.comments.old00003 = [{ user: 'd', text: '重命名前的评论' }];
    const renamed = decorateHunks(parseUnifiedDiff([
      'diff --git a/src/old_name.js b/src/new_name.js',
      'similarity index 90%', 'rename from src/old_name.js', 'rename to src/new_name.js',
      '--- a/src/old_name.js', '+++ b/src/new_name.js',
      '@@ -1,2 +1,2 @@', '-a();', '+b();', ' k();', ''
    ].join('\n')));
    assert.strictEqual(renamed[0].status, 'R', '解析器应认出 rename');
    assert.strictEqual(renamed[0].oldPath, 'src/old_name.js');
    const r = relocateOrphans(store, renamed);
    const newId = renamed[0].hunks[0].id;
    assert.strictEqual(r.moved.length, 1, '重命名不该被当成「全删 + 全新增」，实际 ' + JSON.stringify(r));
    assert.ok(store.hunks[newId] && store.hunks[newId].body === '重命名前写的说明');
    assert.ok(store.comments[newId] && store.comments[newId].length === 1, '评论要跟着走');
  });

  await ok('B5 代码被改写（有重叠但对不上）：**保留**旧数据并记 kept，绝不静默删', () => {
    const store = seedStore([]);
    store.hunks.old00004 = { file: 'src/r.js', body: '改写前的说明' };
    store.contexts.old00004 = { file: 'src/r.js', header: '@@ -1,4 +1,4 @@', diffText: '-a1();\n-b1();' };
    store.findings.old00004 = [{ hunkId: 'old00004', title: '改写前的发现', status: 'adopted' }];
    const rewritten = decorateHunks(parseUnifiedDiff([
      'diff --git a/src/r.js b/src/r.js', '--- a/src/r.js', '+++ b/src/r.js',
      '@@ -1,4 +1,4 @@', '-a1();', '+a9();', ' mid();', ''
    ].join('\n')));
    const r = relocateOrphans(store, rewritten);
    assert.strictEqual(r.moved.length, 0, '对不上就不该说搬家');
    assert.strictEqual(r.kept.length, 1, '有重叠应记为 kept，实际 ' + JSON.stringify(r));
    assert.ok(store.hunks.old00004 && store.findings.old00004, '用户数据必须还在（保守：宁可留过时条目）');
  });

  await ok('B6 真的删掉的改动 → 记 removed（调用方按既有口径清理）', () => {
    const store = seedStore([]);
    store.hunks.gone0001 = { file: 'src/gone.js', body: '已删除代码的说明' };
    store.contexts.gone0001 = { file: 'src/gone.js', header: '@@ -1,2 +1,2 @@', diffText: '-x();\n+y();' };
    const r = relocateOrphans(store, BASE.files);
    assert.ok(r.removed.includes('gone0001'), '别的文件里的旧改动应判「真消失」，实际 ' + JSON.stringify(r.removed));
  });

  await ok('B7 新锚点已有数据（用户刚在新位置写过）→ 保留新的、记冲突', () => {
    const store = seedStore(BASE.all);
    const to = SHIFTED.all[0].id;
    store.hunks[to] = { file: 'src/a.js', body: '用户刚在新锚点上写的说明' };
    const r = relocateOrphans(store, SHIFTED.files);
    assert.strictEqual(store.hunks[to].body, '用户刚在新锚点上写的说明', '新数据必须保留');
    assert.ok(r.conflicts.length >= 1, '要记一条冲突（日志可查）');
  });

  // =========================================================================
  // C. 符号提取规则
  // =========================================================================
  const symOf = (diffText, file, id) => impact.extractChangedSymbols([{ id: id || 'h1', file: file || 'src/x.js', diffText }]).symbols;

  await ok('C1 函数改名 → 新旧两个名字都进变化符号集（引用方两侧都要看）', () => {
    const s = symOf('-function calcTotal(a) {\n+function calcSum(a) {');
    assert.deepStrictEqual(s.map(x => x.name).sort(), ['calcSum', 'calcTotal']);
  });

  await ok('C2 类 / 接口 / 类型 / 结构体 / Go 函数 / Python 函数都能提出来', () => {
    const js = symOf('+class OrderService {').map(x => x.name);
    const ts = symOf('+export interface PaymentConfig {').map(x => x.name);
    const go = symOf('+func ReconcileOrders(ctx context.Context) error {').map(x => x.name);
    const py = symOf('+    def settle_invoice(self):').map(x => x.name);
    assert.ok(js.includes('OrderService'), JSON.stringify(js));
    assert.ok(ts.includes('PaymentConfig'), JSON.stringify(ts));
    assert.ok(go.includes('ReconcileOrders'), JSON.stringify(go));
    assert.ok(py.includes('settle_invoice'), JSON.stringify(py));
  });

  await ok('C3 配置键 / 环境变量 / API 路径 / 事件名 / 表名 都能提出来（表面不相似的影响源）', () => {
    const names = symOf('+  "invoice_rounding": 2,\n+  const t = process.env.ARGUS_MAX_WORKERS;\n+  fetch("/api/v2/orders");\n+  bus.emit("order:settled");\n+  db.query("SELECT * FROM invoice_line");')
      .map(x => x.name);
    assert.ok(names.includes('invoice_rounding'), JSON.stringify(names));
    assert.ok(names.includes('ARGUS_MAX_WORKERS'), JSON.stringify(names));
    assert.ok(names.includes('/api/v2/orders'), JSON.stringify(names));
    assert.ok(names.includes('order:settled'), JSON.stringify(names));
    assert.ok(names.includes('invoice_line'), JSON.stringify(names));
  });

  await ok('C4 导入/导出路径变化 → module 类型（所有引用方都要看）', () => {
    const s = symOf("+const x = require('./billing/round');\n+export { settleOrder, refundOrder };");
    assert.ok(s.some(x => x.kind === 'module' && x.name === './billing/round'), JSON.stringify(s));
    assert.ok(s.some(x => x.name === 'settleOrder'), JSON.stringify(s));
    assert.ok(s.some(x => x.name === 'refundOrder'), JSON.stringify(s));
  });

  await ok('C5 太常见的名字不进符号集（否则影响面会糊成「全部」）', () => {
    const s = symOf('+function data() {\n+  const value = 1;').map(x => x.name);
    assert.ok(!s.includes('data'), JSON.stringify(s));
    assert.ok(!s.includes('value'), JSON.stringify(s));
  });

  // =========================================================================
  // D. 影响集：引用扫描与「说明/检查边界不同」
  // =========================================================================
  await ok('D1 改了公共函数 → 引用它的改动进检查影响集；不相干的不进', () => {
    const repo = makeRepo({
      'src/a.js': 'function calcSum(a){return a;}\n',
      'src/b.js': 'const v = calcSum(1);\n',
      'src/c.js': 'const w = 42;\n'
    });
    try {
      const hunks = [
        { id: 'aaaaaaa1', file: 'src/a.js', diffText: '-function calcTotal(a){return a;}\n+function calcSum(a){return a;}' },
        { id: 'bbbbbbb2', file: 'src/b.js', diffText: ' ctx();' },
        { id: 'ccccccc3', file: 'src/c.js', diffText: ' ctx();' }
      ];
      const r = impact.analyzeImpact({ hunks, changedIds: ['aaaaaaa1'], repoPath: repo.dir });
      assert.ok(r.check.includes('bbbbbbb2'), '引用 calcSum 的改动要重跑检查');
      assert.ok(!r.check.includes('ccccccc3'), '完全不相干的改动不该重跑');
      assert.ok(!r.explain.includes('bbbbbbb2'), '说明只回答「这处 diff 做了什么」，内容没变不重跑');
    } finally { repo.rm(); }
  });

  await ok('D2 同文件的其它改动 → 检查侧一律受影响', () => {
    const repo = makeRepo({ 'src/a.js': 'function other(){}\n' });
    try {
      const hunks = [
        { id: 'aaaaaaa1', file: 'src/a.js', diffText: '+function other(){}' },
        { id: 'bbbbbbb2', file: 'src/a.js', diffText: ' ctx();' }
      ];
      const r = impact.analyzeImpact({ hunks, changedIds: ['aaaaaaa1'], repoPath: repo.dir });
      assert.ok(r.check.includes('bbbbbbb2'), '同文件其他改动要重跑检查');
      assert.ok(/同文件/.test((r.reasons.bbbbbbb2 || []).join('|')), JSON.stringify(r.reasons));
    } finally { repo.rm(); }
  });

  await ok('D3 提取不到任何符号（纯字面量/逻辑调整）→ 保守：所有未变动改动都受影响', () => {
    const repo = makeRepo({ 'src/a.js': 'const a = 1;\n' });
    try {
      const hunks = [
        { id: 'aaaaaaa1', file: 'src/a.js', diffText: '+  return 1;' },
        { id: 'bbbbbbb2', file: 'src/b.js', diffText: ' ctx();' }
      ];
      const r = impact.analyzeImpact({ hunks, changedIds: ['aaaaaaa1'], repoPath: repo.dir });
      assert.strictEqual(r.inconclusive, true);
      assert.ok(r.check.includes('bbbbbbb2'), '判不出来时保守重跑');
    } finally { repo.rm(); }
  });

  await ok('D4 全局型符号（配置键/API 路径）搜不到引用 → 保守：全部受影响', () => {
    const repo = makeRepo({ 'src/a.js': 'const a = 1;\n' });
    try {
      const hunks = [
        { id: 'aaaaaaa1', file: 'src/a.js', diffText: '+  "invoice_rounding": 2,' },
        { id: 'bbbbbbb2', file: 'src/b.js', diffText: ' ctx();' }
      ];
      const r = impact.analyzeImpact({ hunks, changedIds: ['aaaaaaa1'], repoPath: repo.dir });
      assert.strictEqual(r.inconclusive, true, '配置键可能被配置驱动，搜不到也不能说无影响');
      assert.ok(r.check.includes('bbbbbbb2'), JSON.stringify(r.check));
      assert.ok(/找不到引用|配置|动态/.test(r.reason), r.reason);
    } finally { repo.rm(); }
  });

  await ok('D5 仓库扫不完（触顶）→ 保守：全部受影响并说原因', () => {
    const hunks = [
      { id: 'aaaaaaa1', file: 'src/a.js', diffText: '-function calcTotal() {}\n+function calcSum() {}' },
      { id: 'bbbbbbb2', file: 'src/b.js', diffText: ' ctx();' }
    ];
    const fakeLister = () => ({ files: ['/tmp/none.js'], truncated: true });
    const fakeReader = () => 'calcSum()';
    const r = impact.analyzeImpact({ hunks, changedIds: ['aaaaaaa1'], repoPath: os.tmpdir(), lister: fakeLister, reader: fakeReader });
    assert.ok(r.check.includes('bbbbbbb2'), JSON.stringify(r.check));
    assert.ok(r.scan.truncated, '要如实报「没扫完」');
  });

  await ok('D6 没有「内容未变」的改动 → 只重跑真实变化，不做无谓扫描', () => {
    const r = impact.analyzeImpact({ hunks: [{ id: 'aaaaaaa1', file: 'src/a.js', diffText: '+function zz(){}' }], changedIds: ['aaaaaaa1'], repoPath: '/nope' });
    assert.deepStrictEqual(r.explain, ['aaaaaaa1']);
    assert.deepStrictEqual(r.check, ['aaaaaaa1']);
    assert.strictEqual(r.symbols.length, 0, '没有候选就不该去扫仓库');
  });

  await ok('D7 仓库不可读 → 保守：全部受影响（不许当成「无影响」）', () => {
    const hunks = [
      { id: 'aaaaaaa1', file: 'src/a.js', diffText: '-function calcTotal() {}\n+function calcSum() {}' },
      { id: 'bbbbbbb2', file: 'src/b.js', diffText: ' ctx();' }
    ];
    const r = impact.analyzeImpact({ hunks, changedIds: ['aaaaaaa1'], repoPath: path.join(os.tmpdir(), 'argus-does-not-exist-xyz') });
    assert.strictEqual(r.inconclusive, true);
    assert.ok(r.check.includes('bbbbbbb2'));
  });

  // =========================================================================
  // E. 记账文案（进度 / stats）
  // =========================================================================
  await ok('E1 真增量：文案说清「几处明确变化 / 几处受影响 / 说明与检查各重跑几处」', () => {
    const plan = impact.buildPlan({ changed: ['a1', 'a2'], explain: ['a1', 'a2'], check: ['a1', 'a2', 'b1', 'b2', 'b3'] });
    assert.ok(/2 处明确变化/.test(plan.summary), plan.summary);
    assert.ok(/3 处受本次改动影响/.test(plan.summary), plan.summary);
    assert.ok(/说明重跑 2 处/.test(plan.summary) && /检查重跑 5 处/.test(plan.summary), plan.summary);
  });

  await ok('Q3 建计划时分别保留显式空范围，缺省才使用 changed', () => {
    for (const side of ['explain', 'check']) {
      const plan = impact.buildPlan({ changed: ['a1'], [side]: [] });
      assert.deepStrictEqual(plan[side], []);
      assert.deepStrictEqual(plan[side === 'explain' ? 'check' : 'explain'], ['a1']);
      assert.ok(plan.summary.includes(side === 'explain' ? '说明重跑 0 处' : '检查重跑 0 处'));
    }
  });

  await ok('E2 只是行号变动：文案说明「已认领、评论与发现没有丢」', () => {
    const plan = impact.buildPlan({ changed: ['a1'], explain: ['a1'], check: ['a1'], migrated: [{ from: 'x', to: 'y' }] });
    assert.ok(/行号变动/.test(plan.summary) && /没有丢/.test(plan.summary), plan.summary);
  });

  await ok('E3 判不出来时文案要写原因（不能假装算清了）', () => {
    const plan = impact.buildPlan({ changed: ['a1'], explain: ['a1'], check: ['a1', 'b1'], inconclusive: true, reason: '本次改动提取不到可用于追踪依赖的符号' });
    assert.ok(/保守口径/.test(plan.summary), plan.summary);
    assert.ok(/提取不到/.test(plan.summary), plan.summary);
  });

  await ok('E4 全量（首次评审）：文案写「全量」，不冒充增量', () => {
    const plan = impact.buildPlan({ mode: 'full', changed: ['a1', 'a2'], explain: ['a1', 'a2'], check: ['a1', 'a2'] });
    assert.ok(/全量/.test(plan.summary), plan.summary);
    assert.ok(!/增量/.test(plan.summary), plan.summary);
  });

  // =========================================================================
  // F. 检查侧：只跑这批 / 别处旧发现不许删 / 进度记账 / 过时标记
  // =========================================================================
  await ok('F1 只给一批 hunkIds → 只检查这批改动（其余改动不入提示词）', () => {
    const only = BASE.all[1].id;
    const { det } = mkDetector();
    const files = det.deriveFiles({ repo: '/nonexistent', base: 'b', target: 't', diffText: DIFF, hunkIds: [only] });
    assert.deepStrictEqual(files.flatMap(f => f.hunks.map(h => h.id)), [only]);
  });

  await ok('F2 增量检查完，别处（本轮没查）的说明/发现一条都不许被删；本轮的标记为「本次重新检查」', async () => {
    const ids = BASE.all.map(x => x.id);
    const seeded = {
      repo: '', base: 'b', target: 't',
      hunks: {}, contexts: {}, threads: {}, comments: {}, flowcharts: {}, findings: {},
      stale: { [ids[1]]: { at: '2026-01-01T00:00:00Z', reason: '正在重新检查' } },
      findingStates: { [ids[1]]: 'pending' },
      meta: { model: 'm', generatedAt: '2026-01-01T00:00:00Z' }
    };
    for (const it of BASE.all) {
      seeded.hunks[it.id] = { file: it.file, body: '老说明 ' + it.id };
      seeded.findings[it.id] = [{ hunkId: it.id, severity: 'major', title: '老发现 ' + it.id, status: 'draft' }];
    }
    const { handler, artifacts } = mkDetector({ store: seeded });
    const plan = impact.buildPlan({ changed: [ids[1]], explain: [ids[1]], check: [ids[1]] });
    const job = { payload: { repo: null, base: 'b', target: 't', key: 'k', useKb: false, mode: 'single', diffText: DIFF, hunkIds: [ids[1]], incremental: plan } };
    const logs = [];
    await handler(job, { report: l => logs.push(l), touch: () => {}, isCanceled: () => false });
    const after = artifacts.current();
    assert.ok(after.findings[ids[0]] && after.findings[ids[0]].length, ids[0] + ' 本轮没查，它的发现必须还在');
    assert.ok(after.findings[ids[2]] && after.findings[ids[2]].length, ids[2] + ' 本轮没查，它的发现必须还在');
    assert.strictEqual((after.stale || {})[ids[1]], undefined, '本轮重新检查过的锚点要摘掉「过时」标记');
    assert.strictEqual((after.findingStates || {})[ids[1]], 'fresh', '要标成「本次重新检查」');
  });

  await ok('F3 检查失败时不摘「过时」标记（旧结论仍然不算数）', async () => {
    const ids = BASE.all.map(x => x.id);
    const seeded = {
      repo: '', base: 'b', target: 't',
      hunks: {}, contexts: {}, threads: {}, comments: {}, flowcharts: {}, findings: {},
      stale: { [ids[0]]: { at: '2026-01-01T00:00:00Z', reason: '正在重新检查' } },
      findingStates: { [ids[0]]: 'pending' },
      meta: { model: 'm', generatedAt: '2026-01-01T00:00:00Z' }
    };
    seeded.hunks[ids[0]] = { file: 'src/a.js', body: '老说明' };
    seeded.findings[ids[0]] = [ensureFinding({ hunkId: ids[0], title: '上轮发现', severity: 'major', status: 'adopted' })];
    const { handler, artifacts } = mkDetector({ store: seeded, llmThrows: true });
    const job = { payload: { repo: null, base: 'b', target: 't', key: 'k', useKb: false, mode: 'single', diffText: DIFF, hunkIds: [ids[0]] } };
    await handler(job, { report: () => {}, touch: () => {}, isCanceled: () => false });
    const after = artifacts.current();
    assert.ok(after.stale && after.stale[ids[0]], '失败时不许摘「过时」标记（否则界面会把旧结论当本轮结论）');
    assert.strictEqual(after.findingStates[ids[0]], 'failed', '检查已返回失败，旧结论仍过时');
    assert.deepStrictEqual(after.findings[ids[0]], seeded.findings[ids[0]], '保留上轮发现和采纳状态');
  });

  await ok('F4 增量任务的进度里要有一句人话（几处明确变化 / 几处受影响 / 各重跑几处）', async () => {
    const ids = BASE.all.map(x => x.id);
    const { handler } = mkDetector();
    const plan = impact.buildPlan({ changed: [ids[0]], explain: [ids[0]], check: [ids[0], ids[1]] });
    const job = { payload: { repo: null, base: 'b', target: 't', key: 'k', useKb: false, mode: 'single', diffText: DIFF, hunkIds: [ids[0], ids[1]], incremental: plan } };
    const logs = [];
    await handler(job, { report: l => logs.push(l), touch: () => {}, isCanceled: () => false });
    const line = logs.find(l => /增量/.test(l)) || '';
    assert.ok(/1 处明确变化/.test(line) && /检查重跑 2 处/.test(line), '进度记账要写全，实际：' + (line || logs.join(' | ')).slice(0, 200));
  });

  console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常：', e); process.exit(1); });
