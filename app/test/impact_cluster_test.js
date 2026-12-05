// test/impact_cluster_test.js —— 聚类中心（docs/增量影响判定规范.md 第二章 B-1～B-4）
//
// 本用例锁五件事：
//   ① 5 种算法（kmeans / kmeans++ / hierarchical / dbscan / graph-community）都能跑，且都不丢成员；
//   ② **确定性**：同一输入两次结果逐字节一致；输入顺序打乱也不改结果（否则判定不可复现、无法审计）；
//   ③ 聚类数上限 `clusterMax` + 饱和策略 merge/full/strict；
//   ④ 相似度口径 B-4：契约 > 符号/调用链 > 同模块 > 业务标签 > 文本；「同模块」单独绝不可能到阈值，
//      「文本相似度」单独也绝不可能到阈值（规范明确禁止）；
//   ⑤ 命中阈值的方向：阈值越低 → 越容易命中 → 重建范围越大。
//
// 运行：node test/impact_cluster_test.js
'use strict';
const assert = require('assert');

const cl = require('../src/engine/impactCluster');

let pass = 0;
let fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); } catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + (e && e.message ? e.message : e)); }
}

// ---- 夹具：构造结构化描述 ----
function desc(o) {
  const x = o || {};
  return {
    schemaVersion: 1,
    hunkId: x.hunkId || 'h1',
    file: x.file || 'src/a.js',
    function: x.fn || '',
    symbols: x.symbols || [],
    modules: x.modules || [],
    callers: x.callers || [],
    callees: x.callees || [],
    bizChain: x.biz || [],
    contracts: x.contracts || [],
    behaviorChanged: true,
    evidence: x.evidence || [{ kind: 'code', path: x.file || 'src/a.js', line: 1 }],
    source: 'agent',
    confidence: 0.9,
    reusable: true
  };
}

// 两个「同族」改动（共用契约 + 同一符号 + 同一调用链）
const FAMILY = [
  desc({ hunkId: 'a1', file: 'src/order/service.js', fn: 'OrderService.create', symbols: ['OrderService.create'], contracts: [{ kind: 'api', value: '/orders' }], callers: [{ name: 'OrderController.post', loc: 'src/order/controller.js:88', depth: 1 }], biz: [{ step: '创建订单' }] }),
  desc({ hunkId: 'a2', file: 'src/order/controller.js', fn: 'OrderController.post', symbols: ['OrderController.post'], contracts: [{ kind: 'api', value: '/orders' }], callees: [{ name: 'OrderService.create', loc: 'src/order/service.js:42', depth: 1 }], biz: [{ step: '创建订单' }] })
];
// 三个互不相干的改动（不同目录、不同契约、不同链路）
const OTHERS = [
  desc({ hunkId: 'b1', file: 'src/report/excel.js', fn: 'exportExcel', symbols: ['exportExcel'], contracts: [{ kind: 'config', value: 'excel_max_rows' }], callers: [{ name: 'ReportController.download', loc: 'src/report/controller.js:12', depth: 1 }], biz: [{ step: '导出报表' }] }),
  desc({ hunkId: 'b2', file: 'src/auth/token.js', fn: 'verifyToken', symbols: ['verifyToken'], contracts: [{ kind: 'event', value: 'auth:expired' }], callers: [{ name: 'AuthFilter.check', loc: 'src/auth/filter.js:30', depth: 1 }], biz: [{ step: '校验登录态' }] }),
  desc({ hunkId: 'b3', file: 'src/notify/mail.js', fn: 'sendMail', symbols: ['sendMail'], contracts: [{ kind: 'table', value: 'mail_queue' }], callers: [{ name: 'Notifier.flush', loc: 'src/notify/flush.js:7', depth: 1 }], biz: [{ step: '发送通知' }] })
];
const ALL = FAMILY.concat(OTHERS);

console.log('聚类中心（v1）');

// ===========================================================================
// A. 5 种算法都能跑，且不丢成员
// ===========================================================================
ok('A1 5 种算法都能跑通，成员并集 = 全部输入（一个都不许丢）', () => {
  for (const algorithm of ['kmeans', 'kmeans++', 'hierarchical', 'dbscan', 'graph-community', 'none']) {
    const r = cl.clusterItems(ALL, { algorithm, clusterTarget: 3, clusterMax: 40, hitThreshold: 0.4 });
    assert.strictEqual(r.ok, true, algorithm);
    const members = r.clusters.flatMap(c => c.members).sort((a, b) => a - b);
    assert.deepStrictEqual(members, ALL.map((_, i) => i), algorithm + ' 丢了成员：' + JSON.stringify(r.clusters));
  }
});

ok('A2 graph-community：同族（有边）聚成一簇，跨族不会串（边权够才传得过去）', () => {
  const r = cl.clusterItems(ALL, { algorithm: 'graph-community', hitThreshold: 0.4, clusterMax: 40 });
  const famCluster = r.clusters.find(c => c.members.includes(0));
  assert.ok(famCluster, '应有簇包含第 0 个改动');
  assert.ok(famCluster.members.includes(1), '同族的两个改动应在同一簇：' + JSON.stringify(r.clusters.map(c => c.members)));
  assert.ok(!famCluster.members.includes(2), '跨族不能串进来');
});

ok('A3 dbscan：孤立点单独成簇并标 noise（存在大量孤立改动时的适用性）', () => {
  const r = cl.clusterItems(ALL, { algorithm: 'dbscan', hitThreshold: 0.4, clusterMax: 40 });
  const singles = r.clusters.filter(c => c.size === 1);
  assert.ok(singles.length >= 3, '三个互不相干的改动各自成簇：' + JSON.stringify(r.clusters.map(c => c.members)));
  assert.ok(singles.some(c => c.noise), '孤立点要标 noise');
});

ok('A4 hierarchical：不需要预先指定 k，按距离阈值切割', () => {
  const r = cl.clusterItems(ALL, { algorithm: 'hierarchical', clusterTarget: 40, hitThreshold: 0.4, clusterMax: 40 });
  assert.ok(r.clusters.length >= 4, '五个互不相同的改动不该合成一个大簇：' + JSON.stringify(r.clusters.map(c => c.members)));
});

ok('A5 none：不聚类，退化为逐条结构对齐（每条自己一簇）', () => {
  const r = cl.clusterItems(ALL, { algorithm: 'none' });
  assert.strictEqual(r.clusters.length, ALL.length);
  assert.ok(r.clusters.every(c => c.size === 1));
});

// ===========================================================================
// B. 确定性（规范 B-1 末段：否则结果不可复现、无法审计）
// ===========================================================================
ok('B1 同一输入两次 → 结果逐字节一致（所有算法）', () => {
  for (const algorithm of ['kmeans', 'kmeans++', 'hierarchical', 'dbscan', 'graph-community', 'none']) {
    const runs = [0, 1].map(() => JSON.stringify(cl.clusterItems(ALL, { algorithm, clusterTarget: 3, clusterMax: 40, hitThreshold: 0.4, seed: 7 })));
    assert.strictEqual(runs[0], runs[1], algorithm + ' 两次结果不同（不可复现）');
  }
});

ok('B2 输入顺序打乱 → 结果不变（聚类按稳定 key 排序后再算）', () => {
  const shuffled = [ALL[3], ALL[0], ALL[4], ALL[2], ALL[1]];
  for (const algorithm of ['kmeans', 'kmeans++', 'hierarchical', 'graph-community']) {
    const a = cl.clusterItems(ALL, { algorithm, clusterTarget: 3, clusterMax: 40, hitThreshold: 0.4, seed: 7 });
    const b = cl.clusterItems(shuffled, { algorithm, clusterTarget: 3, clusterMax: 40, hitThreshold: 0.4, seed: 7 });
    // 把 b 的成员下标映射回 ALL 的下标再比
    const back = b.clusters.map(c => c.members.map(m => ALL.indexOf(shuffled[m])).sort((x, y) => x - y).join(',')).sort();
    const base = a.clusters.map(c => c.members.join(',')).sort();
    assert.deepStrictEqual(back, base, algorithm + ' 对输入顺序敏感：' + JSON.stringify({ back, base }));
  }
});

ok('B3 种子固定 → 结果确定；换种子只影响并列取舍，不改变「成员不丢」', () => {
  const a = cl.clusterItems(ALL, { algorithm: 'kmeans++', clusterTarget: 3, seed: 1 });
  const b = cl.clusterItems(ALL, { algorithm: 'kmeans++', clusterTarget: 3, seed: 1 });
  assert.strictEqual(JSON.stringify(a), JSON.stringify(b));
  const c = cl.clusterItems(ALL, { algorithm: 'kmeans++', clusterTarget: 3, seed: 999 });
  assert.deepStrictEqual(c.clusters.flatMap(x => x.members).sort((x, y) => x - y), ALL.map((_, i) => i));
});

// ===========================================================================
// C. 相似度口径（B-4）
// ===========================================================================
ok('C1 同一公共契约 → 相似度最高（契约命中即同族）', () => {
  const a = desc({ file: 'src/a.js', fn: 'f', contracts: [{ kind: 'api', value: '/orders' }], symbols: ['f'] });
  const b = desc({ file: 'src/b/b.js', fn: 'g', contracts: [{ kind: 'api', value: '/orders' }], symbols: ['g'] });
  const r = cl.similarity(a, b);
  assert.ok(r.score > 0.3, '契约命中应显著抬高相似度：' + r.score);
  assert.strictEqual(r.strong, true, '契约是「强信号」');
  assert.ok(r.detail.contract.inter === 1);
});

ok('C2 只有「同一模块」→ 相似度远低于阈值 0.6（否则簇会退化成一个装全部）', () => {
  const a = desc({ file: 'src/order/a.js', fn: 'f', symbols: ['alphaOne'] });
  const b = desc({ file: 'src/order/b.js', fn: 'g', symbols: ['betaTwo'] });
  const r = cl.similarity(a, b);
  assert.ok(r.score < 0.6, '同模块单独不许命中：' + r.score);
  assert.strictEqual(r.strong, false);
  // 更容易被写错的一种：两边都还没定位到函数（没有任何强信号），只剩 module
  const bareA = desc({ file: 'src/order/x.js', fn: '', symbols: [] });
  const bareB = desc({ file: 'src/order/y.js', fn: '', symbols: [] });
  const bare = cl.similarity(bareA, bareB);
  assert.ok(bare.score < 0.6, '只剩「同一模块」时绝不许到 1.0：' + bare.score);
});

ok('C3 文本相似度单独绝不可能命中（规范：不得单独作为命中依据）', () => {
  const a = desc({ file: 'src/a/orderPay.js', fn: 'orderPayCreate', symbols: ['orderPayCreate'] });
  const b = desc({ file: 'src/b/orderPay.js', fn: 'orderPayCreate', symbols: ['orderPayCreate'] });
  const detail = cl.similarity(a, b).detail;
  // 这两条其实符号相同（强信号），所以单看 text 的权重上限
  assert.ok(detail.text.weight <= 0.5, '文本权重必须是最低的');
  const textOnly = cl.DEFAULT_WEIGHTS.text / Object.values(cl.DEFAULT_WEIGHTS).reduce((s, v) => s + v, 0);
  assert.ok(textOnly < 0.1, '仅文本命中的理论上限：' + textOnly.toFixed(3));
});

ok('C4 权重顺序：契约 > 相同符号 = 调用链交集 > 同模块 > 业务标签 > 文本', () => {
  const w = cl.DEFAULT_WEIGHTS;
  assert.ok(w.contract > w.symbol);
  assert.ok(w.symbol === w.callchain);
  assert.ok(w.callchain > w.module);
  assert.ok(w.module > w.biz);
  assert.ok(w.biz > w.text);
});

ok('C5 完全无交集 → 相似度 0（规范：所有字段均无交集时相似度为 0）', () => {
  const a = desc({ file: 'src/x/a.js', fn: 'alpha', symbols: ['alpha'] });
  const b = desc({ file: 'lib/y/b.js', fn: 'beta', symbols: ['beta'] });
  assert.strictEqual(cl.similarity(a, b).score, 0);
});

ok('C6 阈值方向：越低越容易命中（保守 vs 省钱的旋钮）', () => {
  const changed = FAMILY[0];
  const low = cl.clusterItems(FAMILY, { hitThreshold: 0.2, algorithm: 'graph-community' });
  const high = cl.clusterItems(FAMILY, { hitThreshold: 0.95, algorithm: 'graph-community' });
  assert.ok(low.clusters.length <= high.clusters.length, '阈值低时更容易合并（簇更少）');
  void changed;
});

// ===========================================================================
// D. 聚类数上限 + 饱和策略（B-2）
// ===========================================================================
function manyItems(n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push(desc({
      hunkId: 'h' + i,
      file: 'src/m' + i + '/f' + i + '.js',
      fn: 'fn' + i,
      symbols: ['sym' + i],
      contracts: [{ kind: 'api', value: '/api/v' + i }],
      callers: [{ name: 'caller' + i, loc: 'src/m' + i + '/c' + i + '.js:1', depth: 1 }]
    }));
  }
  return out;
}

ok('D1 clusterMax 上限生效（merge 默认策略：合并最近的簇，标记已饱和）', () => {
  const items = manyItems(12);
  const r = cl.clusterItems(items, { algorithm: 'none', clusterMax: 5, policy: 'merge' });
  assert.ok(r.clusters.length <= 5, '簇数必须 ≤ clusterMax：' + r.clusters.length);
  assert.strictEqual(r.saturated, true);
  assert.deepStrictEqual(r.clusters.flatMap(c => c.members).sort((a, b) => a - b), items.map((_, i) => i), '合并不许丢成员');
  assert.ok(r.notes.some(n => /饱和/.test(n)), JSON.stringify(r.notes));
});

ok('D2 饱和策略 full → action=full（调用方必须直接全量）', () => {
  const r = cl.clusterItems(manyItems(12), { algorithm: 'none', clusterMax: 3, policy: 'full' });
  assert.strictEqual(r.action, 'full');
  assert.strictEqual(r.saturated, true);
});

ok('D3 饱和策略 strict → 溢出的成员单独成簇并标 overflow（新增改动不会命中已有簇）', () => {
  const r = cl.clusterItems(manyItems(12), { algorithm: 'none', clusterMax: 4, policy: 'strict' });
  assert.ok(r.clusters.length > 4, 'strict 允许超过上限（溢出者各自成簇）');
  const overflow = r.clusters.filter(c => c.overflow);
  assert.ok(overflow.length >= 1);
  assert.ok(overflow.every(c => c.size === 1), '溢出成员必须单独成簇');
});

ok('D4 clusterTarget > clusterMax → 以 clusterMax 为准（不报错，静默夹取）', () => {
  const r = cl.clusterItems(manyItems(8), { algorithm: 'kmeans', clusterTarget: 99, clusterMax: 3 });
  assert.ok(r.clusters.length <= 3, '实际簇数：' + r.clusters.length);
});

ok('D5 簇内任一成员缺证据 → evidenceOk=false（安全阀 9 的依据）', () => {
  const items = FAMILY.concat([desc({ hunkId: 'z1', file: 'src/order/z.js', fn: 'OrderService.create', symbols: ['OrderService.create'], contracts: [{ kind: 'api', value: '/orders' }], evidence: [] })]);
  const r = cl.clusterItems(items, { algorithm: 'graph-community', hitThreshold: 0.3 });
  const hit = r.clusters.find(c => c.members.includes(0));
  assert.ok(hit, '应能聚成一簇');
  assert.strictEqual(hit.evidenceOk, false, '簇内有缺证据成员 → 不可安全复用');
});

// ===========================================================================
// E. 对外工具
// ===========================================================================
ok('E1 similarityToCluster 用中位样本比较，稳定且不依赖成员顺序', () => {
  const r = cl.clusterItems(FAMILY, { algorithm: 'none' });
  const target = desc({ file: 'src/order/service.js', fn: 'OrderService.create', symbols: ['OrderService.create'], contracts: [{ kind: 'api', value: '/orders' }] });
  const scores = r.clusters.map(c => cl.similarityToCluster(target, FAMILY, c).score);
  assert.strictEqual(scores.length, 2);
  assert.ok(Math.max(...scores) > Math.min(...scores), '与同族成员应更相似：' + JSON.stringify(scores));
});

ok('E2 空输入不炸（返回空簇集）', () => {
  const r = cl.clusterItems([], { algorithm: 'kmeans++' });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.clusters, []);
});

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
