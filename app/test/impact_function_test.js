// test/impact_function_test.js —— 判定单位是「函数」（docs/增量影响判定规范.md 第一章）
//
// 本用例锁四件事：
//   ① 四处改动先各自归到**函数**，同一函数内的多处改动合并成一个判定对象（1.3 规则 1）；
//   ② 定位方式按 1.4 的四级降级（hunk 头上下文 → 向上扫定义行 → 流程图产物 → 退化为「文件+改动」低置信），
//      **任何情况下都不退回 hunk 粒度**；
//   ③ 函数行为变化即视为影响，哪怕只是「改了个数字」（1.1 的核心场景）；
//   ④ `behaviorChanged`：纯注释 / 纯格式化 / 仅局部变量重命名 → false；函数/类改名 → true（调用方会失效）。
//
// 运行：node test/impact_function_test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const impact = require('../src/engine/impact');

let pass = 0;
let fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); } catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + (e && e.message ? e.message : e)); }
}

// ---- 夹具 ----
function makeRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-fn-'));
  for (const [rel, body] of Object.entries(files || {})) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  return { dir, rm: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ } } };
}

const ORDER_SERVICE = [
  'class OrderService {',
  '  constructor(db) {',
  '    this.db = db;',
  '  }',
  '',
  '  create(req) {',
  '    const retry = req.retry || 0;',
  '    if (retry < 3) {',
  '      return this.db.insert(req);',
  '    }',
  '    return null;',
  '  }',
  '}',
  'module.exports = { OrderService };',
  ''
].join('\n');

console.log('判定单位 = 函数（v1）');

// ===========================================================================
// A. 函数定位（1.4 四级降级）
// ===========================================================================
ok('A1 level 1：hunk 头里带着函数名 → 直接用它（最快最准）', () => {
  const loc = impact.locateFunction({
    file: 'src/order/service.js',
    header: '@@ -10,6 +10,8 @@ create(req) {',
    diffText: '-    if (retry < 3) {\n+    if (retry < 5) {',
    fileText: ORDER_SERVICE
  });
  assert.strictEqual(loc.level, 1);
  assert.strictEqual(loc.method, 'hunk-header');
  assert.ok(/create/.test(loc.name), loc.name);
  assert.strictEqual(loc.lowConfidence, false);
});

ok('A2 level 2：向上扫定义行 → 定位到「类.方法」并带行号（证据可点）', () => {
  const loc = impact.locateFunction({
    file: 'src/order/service.js',
    header: '@@ -7,3 +7,3 @@',
    diffText: '-    if (retry < 3) {\n+    if (retry < 5) {',
    fileText: ORDER_SERVICE
  });
  assert.strictEqual(loc.level, 2);
  assert.strictEqual(loc.method, 'upward-scan');
  assert.strictEqual(loc.name, 'OrderService.create', '要带限定名，否则不同类的同名方法会混成一个');
  assert.strictEqual(loc.startLine, 6, '方法定义在第 6 行');
  assert.ok(loc.evidence.some(e => e.path === 'src/order/service.js' && e.line === 6), JSON.stringify(loc.evidence));
});

ok('A3 level 2 不把改动归到「最近的 if 块」上（控制关键字不算定义行）', () => {
  const loc = impact.locateFunction({
    file: 'src/order/service.js',
    header: '@@ -8,3 +8,3 @@',
    diffText: '-      return this.db.insert(req);\n+      return this.db.insertOne(req);',
    fileText: ORDER_SERVICE
  });
  assert.strictEqual(loc.name, 'OrderService.create', '不能定位成 if/return');
});

ok('A4 level 2b：改动行本身就是定义行（新增/改名函数也能定位）', () => {
  const loc = impact.locateFunction({
    file: 'src/a.js',
    diffText: '-function calcTotal(a){return a;}\n+function calcSum(a){return a;}',
    fileText: 'function calcSum(a){return a;}\n'
  });
  assert.strictEqual(loc.level, 2);
  assert.ok(['changed-line-def', 'upward-scan'].includes(loc.method), loc.method);
  assert.strictEqual(loc.name, 'calcSum');
});

ok('A5 缩进型语言（Python）：靠缩进判定作用域，不会被上一个函数吃掉', () => {
  const py = ['class InvoiceService:', '    def settle(self):', '        return 1', '', '    def refund(self):', '        return 2', ''].join('\n');
  const loc = impact.locateFunction({
    file: 'src/invoice.py',
    header: '@@ -6,1 +6,1 @@',
    diffText: '-        return 2\n+        return 3',
    fileText: py
  });
  assert.strictEqual(loc.name, 'InvoiceService.refund', loc.name);
});

ok('A6 level 3：没有文件内容时用流程图产物（self）定位', () => {
  const loc = impact.locateFunction({
    file: 'src/order/service.js',
    header: '@@ -10,2 +10,2 @@',
    diffText: '-  a();\n+  b();',
    fileText: '',
    flowchart: { codeFlow: { self: 'OrderService.create', callers: [{ name: 'OrderController.post', loc: 'src/order/controller.js:88', depth: 1 }], callees: [] } }
  });
  assert.strictEqual(loc.level, 3);
  assert.strictEqual(loc.method, 'flowchart');
  assert.strictEqual(loc.name, 'OrderService.create');
});

ok('A7 level 4：全都定位不到 → 退化单位标低置信（按受影响处理），但不退回 hunk 粒度判定', () => {
  const loc = impact.locateFunction({ file: 'src/x.js', header: '@@ -3,1 +3,1 @@', diffText: '-  return 1;\n+  return 2;' });
  assert.strictEqual(loc.level, 4);
  assert.strictEqual(loc.lowConfidence, true);
  assert.ok(loc.confidence < 0.6, '置信度必须低到能触发安全阀 7');
});

// ===========================================================================
// B. 同一函数的多处改动 = 一个判定对象
// ===========================================================================
ok('B1 同一函数内两处改动 → 合并成一个 unit（两个 hunkId 都在里面）', () => {
  const repo = makeRepo({ 'src/order/service.js': ORDER_SERVICE, 'src/other.js': 'function other(){ return 1; }\n' });
  try {
    const hunks = [
      { id: 'aaaaaaa1', file: 'src/order/service.js', header: '@@ -7,2 +7,2 @@', diffText: '-    const retry = req.retry || 0;\n+    const retry = req.retry || 1;' },
      { id: 'aaaaaaa2', file: 'src/order/service.js', header: '@@ -8,2 +8,2 @@', diffText: '-    if (retry < 3) {\n+    if (retry < 5) {' },
      { id: 'bbbbbbb3', file: 'src/other.js', header: '@@ -1,1 +1,1 @@', diffText: '-function other(){ return 1; }\n+function other(){ return 2; }' }
    ];
    const r = impact.analyzeImpact({ hunks, changedIds: ['aaaaaaa1', 'aaaaaaa2', 'bbbbbbb3'], repoPath: repo.dir });
    const svc = r.units.find(u => u.function === 'OrderService.create');
    assert.ok(svc, '两个 hunk 应归到同一个函数单元：' + JSON.stringify(r.units.map(u => u.function)));
    assert.deepStrictEqual(svc.hunkIds.sort(), ['aaaaaaa1', 'aaaaaaa2'], '同一函数内的多处改动合并为一个判定对象');
    assert.strictEqual(r.units.length, 2, '另一个文件里的 other() 才是第二个判定对象');
    assert.strictEqual(svc.behaviorChanged, true);
  } finally { repo.rm(); }
});

// ===========================================================================
// C. 「改了个数字」也必须算影响（规范 1.1 的核心场景）
// ===========================================================================
ok('C1 改了个数字：行为已变（literal），并且调用方的改动进检查重跑集', () => {
  const repo = makeRepo({
    'src/order/service.js': ORDER_SERVICE,
    'src/order/controller.js': 'const { OrderService } = require("./service");\nfunction post(req) {\n  return new OrderService(1).create(req);\n}\n',
    'src/unrelated.js': 'function draw(){ return 42; }\n'
  });
  try {
    const hunks = [
      { id: 'aaaaaaa1', file: 'src/order/service.js', header: '@@ -8,1 +8,1 @@', diffText: '-    if (retry < 3) {\n+    if (retry < 5) {' },
      { id: 'bbbbbbb2', file: 'src/order/controller.js', header: '@@ -3,1 +3,1 @@', diffText: '   const x = 1;' },
      { id: 'ccccccc3', file: 'src/unrelated.js', header: '@@ -1,1 +1,1 @@', diffText: '   const y = 2;' }
    ];
    const r = impact.analyzeImpact({ hunks, changedIds: ['aaaaaaa1'], repoPath: repo.dir });
    const unit = r.units[0];
    assert.strictEqual(unit.function, 'OrderService.create');
    assert.strictEqual(unit.behaviorChanged, true, '一个数字也算行为变了');
    assert.ok(unit.kinds.includes('literal'), '要说清是「字面量/阈值」变化：' + JSON.stringify(unit.kinds));
    assert.ok(r.check.includes('bbbbbbb2'), '调用方的改动必须重跑检查：' + JSON.stringify(r.check));
    assert.ok(!r.check.includes('ccccccc3'), '与本次改动无关的不该重跑：' + JSON.stringify(r.check));
    assert.ok(r.explain.includes('aaaaaaa1'));
    assert.ok(!r.explain.includes('bbbbbbb2'), '说明只回答「这处 diff 做了什么」，内容没变不重跑');
  } finally { repo.rm(); }
});

// ===========================================================================
// D. behaviorChanged 的判定边界
// ===========================================================================
ok('D1 只改注释 → false（说明可复用），但内容变了 → 检查仍重建', () => {
  const c = impact.classifyChange({ diffText: '-  // 旧注释\n+  // 新注释' });
  assert.strictEqual(c.behaviorChanged, false);
  assert.strictEqual(c.kind, 'comment');
});

ok('D2 只改格式（空白/换行）→ false（format）', () => {
  const c = impact.classifyChange({ diffText: '-const x=1;\n+const x = 1;' });
  assert.strictEqual(c.behaviorChanged, false);
  assert.strictEqual(c.kind, 'format');
});

ok('D3 仅局部变量重命名 → false（rename），并给出映射', () => {
  const c = impact.classifyChange({
    diffText: '-  const retryTimes = req.retry || 0;\n-  return retryTimes;\n+  const retries = req.retry || 0;\n+  return retries;'
  });
  assert.strictEqual(c.behaviorChanged, false, c.reason);
  assert.strictEqual(c.kind, 'rename');
  assert.ok(c.renamePairs.length >= 1, JSON.stringify(c.renamePairs));
});

ok('D4 函数改名 → true（调用方会全部失效，绝不能当局部重命名放过）', () => {
  const c = impact.classifyChange({ diffText: '-function calcTotal(a){return a;}\n+function calcSum(a){return a;}' });
  assert.strictEqual(c.behaviorChanged, true, '函数名是公共符号，改名不是「局部重命名」');
});

ok('D5 改条件 / 改默认值 → true', () => {
  assert.strictEqual(impact.classifyChange({ diffText: '-  if (a && b) {\n+  if (a || b) {' }).behaviorChanged, true);
  assert.strictEqual(impact.classifyChange({ diffText: '-  const n = 10;\n+  const n = 20;' }).behaviorChanged, true);
});

ok('D6 纯注释改动的 hunk 不进说明重跑集，但进检查重跑集', () => {
  const repo = makeRepo({ 'src/a.js': 'function f(){ return 1; }\n' });
  try {
    const hunks = [
      { id: 'aaaaaaa1', file: 'src/a.js', header: '@@ -1,1 +1,1 @@', diffText: '-// old comment\n+// new comment' },
      { id: 'bbbbbbb2', file: 'src/a.js', header: '@@ -1,1 +1,1 @@', diffText: '  function f(){ return 1; }' }
    ];
    const r = impact.analyzeImpact({ hunks, changedIds: ['aaaaaaa1'], repoPath: repo.dir });
    assert.ok(!r.explain.includes('aaaaaaa1'), '说明可复用：' + JSON.stringify(r.explain));
    assert.ok(r.check.includes('aaaaaaa1'), '内容变了，检查仍要重建');
  } finally { repo.rm(); }
});

// ===========================================================================
// E. 公共契约（触及即无条件全量）
// ===========================================================================
ok('E1 导出函数的签名变化 → 触及公共契约（不是靠「猜」，是导出面变化）', () => {
  const items = impact.detectContracts({
    file: 'src/api.js',
    header: '@@ -1,2 +1,2 @@',
    diffText: '-export function createOrder(req, opts) {\n+export function createOrder(req) {'
  });
  assert.ok(items.some(i => i.kind === 'signature' && i.value === 'createOrder'), JSON.stringify(items));
  assert.ok(items.some(i => i.kind === 'export' && i.value === 'createOrder'), JSON.stringify(items));
});

ok('E2 非导出函数改名 → 不算公共契约（否则每次改动都会无条件全量）', () => {
  const items = impact.detectContracts({
    file: 'src/a.js',
    diffText: '-function calcTotal(a){return a;}\n+function calcSum(a){return a;}'
  });
  assert.deepStrictEqual(items, []);
});

ok('E3 配置键 / API 路径 / 事件名 / 表字段都算公共契约', () => {
  const items = impact.detectContracts({
    file: 'src/conf.js',
    diffText: '+  "invoice_rounding": 2,\n+  fetch("/api/v2/orders"),\n+  bus.emit("order:settled"),\n+  db.query("SELECT * FROM invoice_line")'
  });
  const kinds = items.map(i => i.kind);
  assert.ok(kinds.includes('config'), JSON.stringify(items));
  assert.ok(kinds.includes('api'), JSON.stringify(items));
  assert.ok(kinds.includes('event'), JSON.stringify(items));
  assert.ok(kinds.includes('table'), JSON.stringify(items));
});

ok('E4 触及契约 → 策略强制 full + 记录里写明原因', () => {
  const repo = makeRepo({ 'src/api.js': 'export function createOrder(req) { return req; }\n', 'src/b.js': 'function x(){}\n' });
  try {
    const hunks = [
      { id: 'aaaaaaa1', file: 'src/api.js', header: '@@ -1,1 +1,1 @@', diffText: '-export function createOrder(req, opts) {\n+export function createOrder(req) {' },
      { id: 'bbbbbbb2', file: 'src/b.js', header: '@@ -1,1 +1,1 @@', diffText: '  const q = 1;' }
    ];
    const r = impact.analyzeImpact({ hunks, changedIds: ['aaaaaaa1'], repoPath: repo.dir });
    assert.strictEqual(r.strategy, 'full');
    assert.ok(r.safeValves.some(v => /^1:/.test(v)), JSON.stringify(r.safeValves));
    assert.strictEqual(r.record.contractTouched, true);
    assert.ok(/公共契约/.test(r.record.reasons[Object.keys(r.record.reasons)[0]] ? r.reason : r.reason), r.reason);
  } finally { repo.rm(); }
});

ok('E5 纯新增（只有 +）的公共函数**不算**契约 —— 否则「大 MR 里每加一个导出」都无条件全量', () => {
  // 真实踩到过：新增文件里 `+func Guard() {}`（Go 大写 = 包外可见）被判成「函数签名契约」，
  // 于是「加一个新文件」把整份增量顶成全量 —— 现象是「老改动的说明明明没变却被重跑」。
  // 契约的语义是**既有对外承诺被改**（改名/改参数/删导出），新增不改变任何既有调用方。
  assert.deepStrictEqual(impact.detectContracts({ file: 'guard.go', diffText: '+package zap\n+\n+func Guard() {}' }), []);
  assert.deepStrictEqual(impact.detectContracts({ file: 'src/new.js', diffText: '+export function newThing(a) {' }), []);
  assert.deepStrictEqual(impact.detectContracts({ file: 'src/n.js', diffText: '+module.exports.extra = 1;' }), []);
  // 对照：同一个名字被改动（两侧都在）→ 仍是契约
  assert.ok(impact.detectContracts({ file: 'src/n.js', diffText: '-export function foo(a) {\n+export function foo(a, b) {' })
    .some(i => i.kind === 'signature' && i.value === 'foo'));
});

ok('E6 纯新增公共函数不影响增量：新增文件里的公共函数只重建它自己（端到端口径见 impact_e2e_test）', () => {
  const repo = makeRepo({ 'a.js': 'function keep(){ return 1; }\n' });
  try {
    fs.writeFileSync(path.join(repo.dir, 'guard.go'), 'package zap\n\nfunc Guard() {}\n');
    const hunks = [
      { id: 'aaaaaaa1', file: 'guard.go', header: '@@ -0,0 +1,3 @@', diffText: '+package zap\n+\n+func Guard() {}' },
      { id: 'bbbbbbb2', file: 'a.js', header: '@@ -1,1 +1,1 @@', diffText: ' function keep(){ return 1; }' }
    ];
    const r = impact.analyzeImpact({ hunks, changedIds: ['aaaaaaa1'], repoPath: repo.dir });
    assert.strictEqual(r.record.contractTouched, false, '新增公共函数不是契约：' + r.reason);
    assert.notStrictEqual(r.strategy, 'full', '不该被顶成全量');
    assert.ok(!r.check.includes('bbbbbbb2'), '无关改动不该被牵连：' + JSON.stringify(r.check));
  } finally { repo.rm(); }
});

// ===========================================================================
// F. 结构化描述（第三章）
// ===========================================================================
ok('F1 描述字段齐全且版本化（schemaVersion / function / symbols / callers / callees / contracts / evidence / source）', () => {
  const desc = impact.describeHunk({
    hunkId: 'abc12345',
    file: 'src/order/service.js',
    locate: { name: 'OrderService.create', confidence: 0.85, evidence: [{ kind: 'code', path: 'src/order/service.js', line: 6 }] },
    symbols: ['createOrder'],
    contracts: [{ kind: 'api', value: '/orders' }],
    flowchart: { codeFlow: { self: 'OrderService.create', callers: [{ name: 'OrderController.post', loc: 'src/order/controller.js:88', depth: 1 }], callees: [{ name: 'PayValidator.check', loc: 'src/pay/validator.js:42', depth: 1 }] }, bizChain: [{ step: '创建订单' }] },
    behaviorChanged: true
  });
  assert.strictEqual(desc.schemaVersion, 1);
  assert.strictEqual(desc.function, 'OrderService.create');
  assert.strictEqual(desc.source, 'flowchart', '流程图产物的优先级最高');
  assert.strictEqual(desc.callers[0].name, 'OrderController.post');
  assert.deepStrictEqual(desc.bizChain, ['创建订单']);
  assert.ok(desc.evidence.length >= 2, '流程图节点的 loc 也要变成证据：' + JSON.stringify(desc.evidence));
  assert.strictEqual(desc.reusable, true);
});

ok('F2 无 evidence 的描述不参与安全复用（reusable=false，来源降级）', () => {
  const desc = impact.describeHunk({
    hunkId: 'abc12345', file: 'src/x.js',
    locate: { name: '', confidence: 0.3, evidence: [] },
    provided: { schemaVersion: 1, function: 'x.y', callers: [{ name: 'a.b', loc: '' }], source: 'agent' }
  });
  assert.strictEqual(desc.reusable, false);
  assert.ok(desc.confidence <= 0.4);
});

ok('F3 来源优先级：流程图 → agent → 静态扫描（描述里带 source 以便事后核对）', () => {
  const base = { hunkId: 'h1', file: 'src/a.js', locate: { name: 'f', confidence: 0.85, evidence: [{ kind: 'code', path: 'src/a.js', line: 1 }] } };
  const staticOnly = impact.describeHunk(base);
  const withAgent = impact.describeHunk(Object.assign({}, base, { provided: { schemaVersion: 1, source: 'agent', callers: [{ name: 'g', loc: 'src/b.js:2' }] } }));
  const withFlow = impact.describeHunk(Object.assign({}, base, {
    provided: { schemaVersion: 1, source: 'agent', callers: [{ name: 'g', loc: 'src/b.js:2' }] },
    flowchart: { codeFlow: { self: 'f', callers: [{ name: 'h', loc: 'src/c.js:3', depth: 1 }], callees: [] } }
  }));
  assert.strictEqual(staticOnly.source, 'static');
  assert.strictEqual(withAgent.source, 'agent');
  assert.strictEqual(withFlow.source, 'flowchart');
  assert.strictEqual(withFlow.callers[0].name, 'h', '流程图优先，不被 agent 覆盖');
});

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
