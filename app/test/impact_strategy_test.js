// test/impact_strategy_test.js —— 四种策略 + 规模闸门 + 九条安全阀（规范第二 / 四 / 六章）
//
// 本用例锁五件事：
//   ① A 全量 / B 聚类中心 / C 调用链深度 / D 语义关联 四种策略都能按配置生效，且结果可解释；
//   ② 策略 E 是**前置闸门**：变动函数数 / 文件数 / 比例 任一超阈值 → 直接走 A；触及公共契约 → 无条件 A；
//   ③ 第四章九条安全阀，命中任何一条都不得判「无影响」；
//   ④ 仓库级配置（第六章）：同一个 `analyzeImpact` 换仓库键就换策略，`configSource` 如实记录来源；
//   ⑤ 判定记录（6.6）字段齐全 —— 事后核对「为什么这次是全量」的唯一依据。
//
// 运行：node test/impact_strategy_test.js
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
const FILES = {
  'src/order/service.js': [
    'class OrderService {',
    '  create(req) {',
    '    const retry = req.retry || 0;',
    '    if (retry < 3) {',
    '      return req;',
    '    }',
    '    return null;',
    '  }',
    '}',
    'module.exports = { OrderService };',
    ''
  ].join('\n'),
  'src/order/controller.js': 'const { OrderService } = require("./service");\nfunction post(req) {\n  return new OrderService().create(req);\n}\n',
  'src/report/excel.js': 'function exportExcel(rows) {\n  return rows;\n}\n',
  'src/report/pdf.js': 'function exportPdf(rows) {\n  return rows;\n}\n',
  'src/auth/token.js': 'function verifyToken(t) {\n  return !!t;\n}\n'
};

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-st-'));
  for (const [rel, body] of Object.entries(FILES)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  return { dir, rm: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ } } };
}

// 改动：service.js 里改了个数字（行为变了），另有两个无关文件的候选改动
function baseHunks() {
  return [
    { id: 'aaaaaaa1', file: 'src/order/service.js', header: '@@ -4,1 +4,1 @@', diffText: '-    if (retry < 3) {\n+    if (retry < 5) {' },
    { id: 'bbbbbbb2', file: 'src/order/controller.js', header: '@@ -2,1 +2,1 @@', diffText: '   const keep = 1;' },
    { id: 'ccccccc3', file: 'src/auth/token.js', header: '@@ -2,1 +2,1 @@', diffText: '   const keep2 = 2;' }
  ];
}

function mkDesc(hunkId, file, o) {
  const x = o || {};
  return {
    schemaVersion: 1,
    hunkId,
    file,
    function: x.fn || '',
    symbols: x.symbols || [],
    callers: x.callers || [],
    callees: x.callees || [],
    bizChain: x.biz || [],
    contracts: x.contracts || [],
    behaviorChanged: true,
    evidence: x.evidence === undefined ? [{ kind: 'code', path: file, line: 1 }] : x.evidence,
    source: 'agent',
    confidence: 0.9
  };
}

function fc(self, callers, callees, step) {
  return { codeFlow: { self, callers: callers || [], callees: callees || [] }, bizChain: [{ step: step || '步骤' }], impacts: [] };
}

console.log('判定策略 + 规模闸门 + 安全阀（v1）');

// ===========================================================================
// A. 四种策略
// ===========================================================================
ok('A1 策略 full：不判定，全部重建（并说明是全量策略）', () => {
  const repo = makeRepo();
  try {
    const r = impact.analyzeImpact({ hunks: baseHunks(), changedIds: ['aaaaaaa1'], repoPath: repo.dir, config: { global: { strategy: 'full' } } });
    assert.strictEqual(r.strategy, 'full');
    assert.ok(r.check.includes('bbbbbbb2') && r.check.includes('ccccccc3'), JSON.stringify(r.check));
    assert.ok(r.record.rebuilt.check >= 3);
  } finally { repo.rm(); }
});

ok('A2 策略 cluster：命中某簇 → 该簇**全部**重建；未命中 → 只重建它自己', () => {
  const repo = makeRepo();
  try {
    const hunks = baseHunks();
    const sharedBar = [{ name: 'ReportJob.run', loc: 'src/report/job.js:1', depth: 1 }];
    const descriptions = {
      // 改动侧与报表两处共用同一个公共契约 + 同一个调用链节点 + 同一模块 → 同族
      aaaaaaa1: mkDesc('aaaaaaa1', 'src/report/export.js', { fn: 'exportReport', symbols: ['exportReport'], contracts: [{ kind: 'api', value: '/api/v1/report/export' }], callers: sharedBar }),
      ccccccc3: mkDesc('ccccccc3', 'src/auth/token.js', { contracts: [{ kind: 'event', value: 'auth:expired' }] }),
      ddddddd4: mkDesc('ddddddd4', 'src/report/excel.js', { contracts: [{ kind: 'api', value: '/api/v1/report/export' }], callers: sharedBar }),
      eeeeeee5: mkDesc('eeeeeee5', 'src/report/pdf.js', { contracts: [{ kind: 'api', value: '/api/v1/report/export' }], callers: sharedBar })
    };
    const extra = [
      { id: 'ddddddd4', file: 'src/report/excel.js', header: '@@ -2,1 +2,1 @@', diffText: '   const k1 = 1;' },
      { id: 'eeeeeee5', file: 'src/report/pdf.js', header: '@@ -2,1 +2,1 @@', diffText: '   const k2 = 2;' }
    ];
    const allHunks = hunks.concat(extra).map(h => (h.id === 'aaaaaaa1' ? Object.assign({}, h, { file: 'src/report/export.js' }) : h));
    fs.writeFileSync(path.join(repo.dir, 'src/report/export.js'), 'function exportReport(rows) {\n  const limit = 100;\n  return rows.slice(0, limit);\n}\n');
    const r = impact.analyzeImpact({
      hunks: allHunks, changedIds: ['aaaaaaa1'], repoPath: repo.dir,
      descriptions, config: { global: { strategy: 'cluster' } }
    });
    assert.strictEqual(r.strategy, 'cluster');
    assert.ok(r.check.includes('ddddddd4') && r.check.includes('eeeeeee5'), '命中同族簇 → 整簇重建：' + JSON.stringify(r.check));
    assert.ok(!r.check.includes('ccccccc3'), '另一族的改动不该被牵连：' + JSON.stringify(r.check));
    assert.ok(r.notes.some(n => /命中聚类/.test(n)), JSON.stringify(r.notes));
  } finally { repo.rm(); }
});

ok('A3 策略 callchain：3 层内有交集 → 受影响；无交集 → 无影响', () => {
  const repo = makeRepo();
  try {
    const flowcharts = {
      aaaaaaa1: fc('OrderService.create', [{ name: 'OrderController.post', loc: 'src/order/controller.js:3', depth: 1 }], [{ name: 'Validator.check', loc: 'src/order/validator.js:9', depth: 1 }], '创建订单'),
      ddddddd4: fc('exportExcel', [{ name: 'Validator.check', loc: 'src/order/validator.js:9', depth: 2 }], [], '导出报表'),
      ccccccc3: fc('verifyToken', [{ name: 'AuthFilter.check', loc: 'src/auth/filter.js:30', depth: 1 }], [], '校验登录态')
    };
    const hunks = [
      { id: 'aaaaaaa1', file: 'src/order/service.js', header: '@@ -4,1 +4,1 @@', diffText: '-    if (retry < 3) {\n+    if (retry < 5) {' },
      { id: 'ddddddd4', file: 'src/report/excel.js', header: '@@ -2,1 +2,1 @@', diffText: '   const k1 = 1;' },
      { id: 'ccccccc3', file: 'src/auth/token.js', header: '@@ -2,1 +2,1 @@', diffText: '   const keep = 2;' }
    ];
    const r = impact.analyzeImpact({
      hunks, changedIds: ['aaaaaaa1'], repoPath: repo.dir,
      flowcharts, config: { global: { strategy: 'callchain', callchainDepth: 3 } }
    });
    assert.strictEqual(r.strategy, 'callchain');
    assert.ok(r.check.includes('ddddddd4'), '调用链有交集 → 受影响：' + JSON.stringify(r.check));
    assert.ok(!r.check.includes('ccccccc3'), '调用链无交集 → 判定无影响：' + JSON.stringify(r.check));
    assert.ok(r.record.reasons.ddddddd4.some(x => /调用链/.test(x)), JSON.stringify(r.record.reasons));
  } finally { repo.rm(); }
});

ok('A4 策略 callchain：任一侧调用链取不全 → 不得判无影响（安全阀 4）', () => {
  const repo = makeRepo();
  try {
    const flowcharts = {
      aaaaaaa1: fc('OrderService.create', [{ name: 'OrderController.post', loc: 'src/order/controller.js:3', depth: 1 }], [], '创建订单'),
      bbbbbbb2: fc('post', [], [], '创建订单'),
      ccccccc3: fc('verifyToken', [], [], '校验登录态')
    };
    const r = impact.analyzeImpact({
      hunks: baseHunks(), changedIds: ['aaaaaaa1'], repoPath: repo.dir,
      flowcharts, config: { global: { strategy: 'callchain' } }
    });
    assert.ok(r.safeValves.some(v => /^4:/.test(v)), JSON.stringify(r.safeValves));
    assert.ok(r.check.includes('ccccccc3'), '取不到调用链就必须按受影响处理');
  } finally { repo.rm(); }
});

ok('A5 策略 callchain：callchainMinIntersect 可配（要求 2 个节点交集时 1 个交集就不算）', () => {
  const repo = makeRepo();
  try {
    const flowcharts = {
      aaaaaaa1: fc('OrderService.create', [{ name: 'OrderController.post', loc: 'src/order/controller.js:3', depth: 1 }], [], '创建订单'),
      ddddddd4: fc('exportExcel', [{ name: 'OrderController.post', loc: 'src/http/dispatch.js:3', depth: 2 }], [], '导出报表'),
      ccccccc3: fc('verifyToken', [{ name: 'AuthFilter.check', loc: 'src/auth/filter.js:30', depth: 1 }], [], '校验登录态')
    };
    const hunks = [
      { id: 'aaaaaaa1', file: 'src/order/service.js', header: '@@ -4,1 +4,1 @@', diffText: '-    if (retry < 3) {\n+    if (retry < 5) {' },
      { id: 'ddddddd4', file: 'src/report/excel.js', header: '@@ -2,1 +2,1 @@', diffText: '   const k1 = 1;' },
      { id: 'ccccccc3', file: 'src/auth/token.js', header: '@@ -2,1 +2,1 @@', diffText: '   const keep = 2;' }
    ];
    const r = impact.analyzeImpact({
      hunks, changedIds: ['aaaaaaa1'], repoPath: repo.dir,
      flowcharts, config: { global: { strategy: 'callchain', callchainMinIntersect: 2 } }
    });
    assert.ok(!r.check.includes('ddddddd4'), '只有 1 个交集节点，达不到 2 → 判无影响：' + JSON.stringify(r.check));
  } finally { repo.rm(); }
});

ok('A6 策略 semantic：阈值可配（阈值高判无影响，阈值低判受影响）', () => {
  const repo = makeRepo();
  try {
    const chain = [{ name: 'ReportJob.run', loc: 'src/report/job.js:1', depth: 1 }];
    const descriptions = {
      aaaaaaa1: mkDesc('aaaaaaa1', 'src/report/export.js', { fn: 'exportReport', symbols: ['exportReport'], callers: chain, biz: [{ step: '导出报表' }] }),
      ddddddd4: mkDesc('ddddddd4', 'src/report/excel.js', { fn: 'exportReport', symbols: ['exportReport'], callers: chain, biz: [{ step: '导出报表' }] }),
      ccccccc3: mkDesc('ccccccc3', 'src/auth/token.js', { fn: 'verifyToken', symbols: ['verifyToken'], contracts: [{ kind: 'event', value: 'auth:expired' }] })
    };
    const hunks = [
      { id: 'aaaaaaa1', file: 'src/report/export.js', header: '@@ -2,1 +2,1 @@', diffText: '-  const limit = 100;\n+  const limit = 200;' },
      { id: 'ddddddd4', file: 'src/report/excel.js', header: '@@ -2,1 +2,1 @@', diffText: '   const k1 = 1;' },
      { id: 'ccccccc3', file: 'src/auth/token.js', header: '@@ -2,1 +2,1 @@', diffText: '   const keep = 2;' }
    ];
    fs.writeFileSync(path.join(repo.dir, 'src/report/export.js'), 'function exportReport(rows) {\n  const limit = 200;\n  return rows.slice(0, limit);\n}\n');
    const tight = impact.analyzeImpact({
      hunks, changedIds: ['aaaaaaa1'], repoPath: repo.dir,
      descriptions, config: { global: { strategy: 'semantic', semanticThreshold: 0.9 } }
    });
    assert.ok(!tight.check.includes('ddddddd4'), '阈值 0.9 时同为 0.54 的相似度不该命中（阈值是旋钮）：' + JSON.stringify(tight.check));
    const loose = impact.analyzeImpact({
      hunks, changedIds: ['aaaaaaa1'], repoPath: repo.dir,
      descriptions, config: { global: { strategy: 'semantic', semanticThreshold: 0.2 } }
    });
    assert.strictEqual(loose.strategy, 'semantic');
    assert.ok(loose.check.includes('ddddddd4'), '阈值 0.2 时同族应命中：' + JSON.stringify(loose.check));
  } finally { repo.rm(); }
});

// ===========================================================================
// B. 规模闸门（策略 E）
// ===========================================================================
ok('B1 变动函数数超过 maxChangedFunctions → 直接全量（安全阀 8）', () => {
  const repo = makeRepo();
  try {
    const hunks = [
      { id: 'aaaaaaa1', file: 'src/order/service.js', header: '@@ -4,1 +4,1 @@', diffText: '-    if (retry < 3) {\n+    if (retry < 5) {' },
      { id: 'bbbbbbb2', file: 'src/auth/token.js', header: '@@ -2,1 +2,1 @@', diffText: '-  return !!t;\n+  return Boolean(t);' },
      { id: 'ccccccc3', file: 'src/report/excel.js', header: '@@ -2,1 +2,1 @@', diffText: '   const k = 1;' }
    ];
    const r = impact.analyzeImpact({
      hunks, changedIds: ['aaaaaaa1', 'bbbbbbb2'], repoPath: repo.dir,
      config: { global: { maxChangedFunctions: 1 } }
    });
    assert.strictEqual(r.record.changedFunctions, 2);
    assert.strictEqual(r.strategy, 'full');
    assert.ok(r.safeValves.some(v => /^8:/.test(v)), JSON.stringify(r.safeValves));
    assert.ok(r.check.includes('ccccccc3'));
  } finally { repo.rm(); }
});

ok('B2 变动文件数超过 maxChangedFiles → 直接全量', () => {
  const repo = makeRepo();
  try {
    const hunks = [
      { id: 'aaaaaaa1', file: 'src/order/service.js', header: '@@ -4,1 +4,1 @@', diffText: '-    if (retry < 3) {\n+    if (retry < 5) {' },
      { id: 'bbbbbbb2', file: 'src/auth/token.js', header: '@@ -2,1 +2,1 @@', diffText: '-  return !!t;\n+  return Boolean(t);' },
      { id: 'ccccccc3', file: 'src/report/excel.js', header: '@@ -2,1 +2,1 @@', diffText: '   const k = 1;' }
    ];
    const r = impact.analyzeImpact({
      hunks, changedIds: ['aaaaaaa1', 'bbbbbbb2'], repoPath: repo.dir,
      config: { global: { maxChangedFiles: 1 } }
    });
    assert.strictEqual(r.record.changedFiles, 2);
    assert.strictEqual(r.strategy, 'full');
  } finally { repo.rm(); }
});

ok('B3 变动比例超过 maxChangedRatio → 直接全量（分母由调用方给的可信仓库文件数）', () => {
  const repo = makeRepo();
  try {
    const hunks = [
      { id: 'aaaaaaa1', file: 'src/order/service.js', header: '@@ -4,1 +4,1 @@', diffText: '-    if (retry < 3) {\n+    if (retry < 5) {' },
      { id: 'bbbbbbb2', file: 'src/auth/token.js', header: '@@ -2,1 +2,1 @@', diffText: '-  return !!t;\n+  return Boolean(t);' },
      { id: 'ccccccc3', file: 'src/report/excel.js', header: '@@ -2,1 +2,1 @@', diffText: '   const k = 1;' }
    ];
    const r = impact.analyzeImpact({
      hunks, changedIds: ['aaaaaaa1', 'bbbbbbb2'], repoPath: repo.dir,
      repoFileCount: 4, config: { global: { maxChangedRatio: 0.2 } }
    });
    assert.strictEqual(r.record.changedRatio, 0.5, '2 处文件 / 4 个文件 = 0.5');
    assert.strictEqual(r.record.ratioGate.applied, true);
    assert.strictEqual(r.strategy, 'full');
    assert.ok(r.safeValves.some(v => /^8:/.test(v)), JSON.stringify(r.safeValves));
  } finally { repo.rm(); }
});

ok('B5 比例闸门的分母必须可信：MR 检出目录（盘上文件很少）不许把每次增量都算成全量', () => {
  // 回归守卫（真实踩到过）：MR 模式把源码检到本地，工作区是 **base 分支**的样子，
  // 只有两三个文件时「盘上文件数」当分母 → 1/1 = 100% 改动比例 → 每次增量都退化成全量，
  // 现象是「加了新文件，老改动的说明不该重跑却被重跑」。
  const repo = makeRepo({ 'src/a.js': 'function onlyOne(){ return 1; }\n', 'src/b.js': 'function two(){ return 2; }\n' });
  try {
    const hunks = [
      { id: 'aaaaaaa1', file: 'src/a.js', header: '@@ -1,1 +1,1 @@', diffText: '-function onlyOne(){ return 1; }\n+function onlyOne(){ return 3; }' },
      { id: 'bbbbbbb2', file: 'src/b.js', header: '@@ -1,1 +1,1 @@', diffText: '  function two(){ return 2; }' }
    ];
    const r = impact.analyzeImpact({ hunks, changedIds: ['aaaaaaa1'], repoPath: repo.dir });
    assert.strictEqual(r.record.ratioGate.applied, false, '盘上 2 个文件 < 50，比例不能当闸门');
    assert.ok(!r.safeValves.some(v => /^8:/.test(v)), JSON.stringify(r.safeValves));
    assert.strictEqual(r.strategy, 'cluster');
    assert.ok(!r.check.includes('bbbbbbb2'), '无关改动不该因为「比例 100%」被牵连：' + JSON.stringify(r.check));
    assert.ok(r.notes.some(n => /少于 50/.test(n)), JSON.stringify(r.notes));
  } finally { repo.rm(); }
});

ok('B4 阈值以内 → 正常走 B，不误触发全量', () => {
  const repo = makeRepo();
  try {
    const r = impact.analyzeImpact({ hunks: baseHunks(), changedIds: ['aaaaaaa1'], repoPath: repo.dir });
    assert.strictEqual(r.strategy, 'cluster');
    assert.ok(!r.safeValves.some(v => /^8:/.test(v)), JSON.stringify(r.safeValves));
    assert.ok(r.record.changedRatio <= 0.35, '实际比例：' + r.record.changedRatio);
  } finally { repo.rm(); }
});

// ===========================================================================
// C. 九条安全阀
// ===========================================================================
function unrelatedRepo() {
  return makeRepo();
}

ok('C1 安全阀 1：触及公共契约 → 无条件全量（不参与后续判定）', () => {
  const repo = unrelatedRepo();
  try {
    const hunks = [
      { id: 'aaaaaaa1', file: 'src/order/service.js', header: '@@ -1,1 +1,1 @@', diffText: '-export function createOrder(req, opts) {\n+export function createOrder(req) {' },
      { id: 'ccccccc3', file: 'src/auth/token.js', header: '@@ -2,1 +2,1 @@', diffText: '   const k2 = 2;' }
    ];
    const r = impact.analyzeImpact({ hunks, changedIds: ['aaaaaaa1'], repoPath: repo.dir, config: { global: { strategy: 'cluster' } } });
    assert.strictEqual(r.strategy, 'full', '契约优先于任何策略');
    assert.ok(r.safeValves.some(v => /^1:contract/.test(v)), JSON.stringify(r.safeValves));
    assert.strictEqual(r.record.contractTouched, true);
    assert.ok(/公共契约/.test(r.reason), r.reason);
  } finally { repo.rm(); }
});

ok('C2 安全阀 2：无法定位改动所在函数 → 全部按受影响处理', () => {
  const repo = unrelatedRepo();
  try {
    const hunks = [
      { id: 'aaaaaaa1', file: 'src/order/service.js', header: '@@ -900,1 +900,1 @@', diffText: '-  return 1;\n+  return 2;' },
      { id: 'ccccccc3', file: 'src/auth/token.js', header: '@@ -2,1 +2,1 @@', diffText: '   const k2 = 2;' }
    ];
    const r = impact.analyzeImpact({ hunks, changedIds: ['aaaaaaa1'], repoPath: repo.dir });
    assert.ok(r.safeValves.some(v => /^2:/.test(v)), JSON.stringify(r.safeValves));
    assert.ok(r.check.includes('ccccccc3'));
    assert.strictEqual(r.inconclusive, true);
  } finally { repo.rm(); }
});

ok('C3 安全阀 3：既有产物缺 evidence → 不参与安全复用', () => {
  const repo = unrelatedRepo();
  try {
    const descriptions = { ccccccc3: mkDesc('ccccccc3', 'src/auth/token.js', { evidence: [] }) };
    const r = impact.analyzeImpact({ hunks: baseHunks(), changedIds: ['aaaaaaa1'], repoPath: repo.dir, descriptions });
    assert.ok(r.safeValves.some(v => /^3:/.test(v)), JSON.stringify(r.safeValves));
    assert.ok(r.check.includes('ccccccc3'), '缺证据 → 直接重建');
    assert.ok(r.record.reasons.ccccccc3.some(x => /evidence/.test(x)), JSON.stringify(r.record.reasons));
  } finally { repo.rm(); }
});

ok('C4 安全阀 5：仓库扫描被截断 → 全部按受影响处理，并如实报 truncated', () => {
  const hunks = baseHunks();
  const fakeLister = () => ({ files: ['/tmp/none.js'], truncated: true });
  const fakeReader = () => 'OrderService retry';
  const r = impact.analyzeImpact({
    hunks, changedIds: ['aaaaaaa1'], repoPath: os.tmpdir(), lister: fakeLister, reader: fakeReader
  });
  assert.strictEqual(r.scan.truncated, true);
  assert.ok(r.safeValves.some(v => /^5:/.test(v)), JSON.stringify(r.safeValves));
  assert.ok(r.check.includes('ccccccc3'));
});

ok('C5 安全阀 6：agent/模型调用失败 → 全部按受影响处理', () => {
  const repo = unrelatedRepo();
  try {
    const r = impact.analyzeImpact({
      hunks: baseHunks(), changedIds: ['aaaaaaa1'], repoPath: repo.dir, agentError: '返回非法 JSON'
    });
    assert.ok(r.safeValves.some(v => /^6:/.test(v)), JSON.stringify(r.safeValves));
    assert.ok(r.check.includes('ccccccc3'));
    assert.ok(r.record.safeValveTriggered.some(v => /^6:/.test(v)));
  } finally { repo.rm(); }
});

ok('C6 安全阀 7：判定置信度低于阈值 → 不得判无影响', () => {
  const repo = unrelatedRepo();
  try {
    const strict = impact.analyzeImpact({
      hunks: baseHunks(), changedIds: ['aaaaaaa1'], repoPath: repo.dir,
      config: { global: { minJudgmentConfidence: 0.95 } }
    });
    assert.ok(strict.safeValves.some(v => /^7:/.test(v)), JSON.stringify(strict.safeValves));
    assert.ok(strict.check.includes('ccccccc3'));
    const relaxed = impact.analyzeImpact({ hunks: baseHunks(), changedIds: ['aaaaaaa1'], repoPath: repo.dir });
    assert.ok(!relaxed.check.includes('ccccccc3'), '默认阈值下无关改动应判无影响：' + JSON.stringify(relaxed.check));
  } finally { repo.rm(); }
});

ok('C7 安全阀 9：聚类命中但簇内存在证据不足的成员 → 该簇全部重建并记录', () => {
  const repo = unrelatedRepo();
  try {
    const descriptions = {
      aaaaaaa1: mkDesc('aaaaaaa1', 'src/order/service.js', { contracts: [{ kind: 'api', value: '/api/v1/report/export' }] }),
      ddddddd4: mkDesc('ddddddd4', 'src/report/excel.js', { contracts: [{ kind: 'api', value: '/api/v1/report/export' }] }),
      eeeeeee5: mkDesc('eeeeeee5', 'src/report/pdf.js', { contracts: [{ kind: 'api', value: '/api/v1/report/export' }], evidence: [] })
    };
    const extra = [
      { id: 'ddddddd4', file: 'src/report/excel.js', header: '@@ -2,1 +2,1 @@', diffText: '   const k1 = 1;' },
      { id: 'eeeeeee5', file: 'src/report/pdf.js', header: '@@ -2,1 +2,1 @@', diffText: '   const k2 = 2;' }
    ];
    const r = impact.analyzeImpact({
      hunks: baseHunks().filter(h => h.id !== 'bbbbbbb2').concat(extra),
      changedIds: ['aaaaaaa1'], repoPath: repo.dir, descriptions
    });
    assert.ok(r.check.includes('ddddddd4'), JSON.stringify(r.check));
    assert.ok(r.safeValves.some(v => /^9:/.test(v) || /^3:/.test(v)), JSON.stringify(r.safeValves));
  } finally { repo.rm(); }
});

// ===========================================================================
// D. 仓库级配置（第六章）
// ===========================================================================
ok('D1 同一个仓库键换配置就换策略；configSource 记「来自仓库级」', () => {
  const repo = unrelatedRepo();
  try {
    const repos = {};
    repos['local:local:' + repo.dir] = { strategy: 'full' };
    const r = impact.analyzeImpact({
      hunks: baseHunks(), changedIds: ['aaaaaaa1'], repoPath: repo.dir,
      config: { global: { strategy: 'cluster' }, repos }
    });
    assert.strictEqual(r.repoKey, 'local:local:' + repo.dir);
    assert.strictEqual(r.strategy, 'full', '仓库级覆盖生效');
    assert.strictEqual(r.record.configSource.strategy, 'repo');
    assert.strictEqual(r.record.configSource.clusterHitThreshold, 'default');
  } finally { repo.rm(); }
});

ok('D2 同名不同目录的仓库互不影响（team-a/payment 的 full 不会落到 team-b/payment）', () => {
  const a = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-a-'));
  const b = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-b-'));
  try {
    for (const dir of [a, b]) {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'x.js'), FILES['src/order/service.js']);
      fs.writeFileSync(path.join(dir, 'src', 'y.js'), FILES['src/auth/token.js']);
    }
    const repos = {};
    repos['local:local:' + a] = { strategy: 'full' };
    const hunksA = [
      { id: 'aaaaaaa1', file: 'src/x.js', header: '@@ -4,1 +4,1 @@', diffText: '-    if (retry < 3) {\n+    if (retry < 5) {' },
      { id: 'ccccccc3', file: 'src/y.js', header: '@@ -2,1 +2,1 @@', diffText: '   const k2 = 2;' }
    ];
    const ra = impact.analyzeImpact({ hunks: hunksA, changedIds: ['aaaaaaa1'], repoPath: a, config: { global: { strategy: 'cluster', maxChangedRatio: 0.9 }, repos } });
    const rb = impact.analyzeImpact({ hunks: hunksA, changedIds: ['aaaaaaa1'], repoPath: b, config: { global: { strategy: 'cluster', maxChangedRatio: 0.9 }, repos } });
    assert.strictEqual(ra.strategy, 'full');
    assert.strictEqual(rb.strategy, 'cluster', '另一个目录的同名项目必须保持全局默认');
    assert.strictEqual(rb.record.configSource.strategy, 'global');
  } finally {
    for (const dir of [a, b]) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ } }
  }
});

// ===========================================================================
// E. 判定记录（6.6）
// ===========================================================================
ok('E1 判定记录字段齐全：repoKey / configSource / strategy / 规模 / rebuilt / 安全阀 / reasons', () => {
  const repo = unrelatedRepo();
  try {
    const r = impact.analyzeImpact({ hunks: baseHunks(), changedIds: ['aaaaaaa1'], repoPath: repo.dir });
    const rec = r.record;
    for (const k of ['repoKey', 'configSource', 'strategy', 'clusterAlgorithm', 'changedFunctions', 'changedFiles',
      'changedRatio', 'contractTouched', 'rebuilt', 'safeValveTriggered', 'reasons']) {
      assert.ok(Object.prototype.hasOwnProperty.call(rec, k), '判定记录缺字段：' + k);
    }
    assert.strictEqual(typeof rec.rebuilt.explain, 'number');
    assert.strictEqual(typeof rec.rebuilt.check, 'number');
    assert.ok(rec.changedFunctions >= 1);
    assert.ok(rec.configSource.strategy, 'configSource 必须能回答「这个字段来自哪」');
  } finally { repo.rm(); }
});

ok('E2 buildPlan 带出 v2.27 的判定痕迹（units / strategy / record），旧用法不变', () => {
  const plan = impact.buildPlan({
    changed: ['a1'], explain: ['a1'], check: ['a1', 'b1'],
    units: [{ id: 'u001', function: 'OrderService.create', behaviorChanged: true }],
    strategy: 'cluster', repoKey: 'local:local:/r', safeValves: ['1:contract'],
    record: { strategy: 'cluster', rebuilt: { explain: 1, check: 2 } }
  });
  assert.strictEqual(plan.strategy, 'cluster');
  assert.strictEqual(plan.units.length, 1);
  assert.strictEqual(plan.record.rebuilt.check, 2);
  assert.ok(/1 处明确变化/.test(plan.summary), plan.summary);
});

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
