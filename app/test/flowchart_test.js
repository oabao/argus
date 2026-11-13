// test/flowchart_test.js —— v2.6 流程图模块契约测试（零依赖，node test/flowchart_test.js）
// 覆盖：测试文件过滤、契约校验（越界锚点丢弃/字段截断/结构兜底）、HTML 渲染（转义/结构完整/确定性）。
'use strict';
const assert = require('assert');
const path = require('path');

const APP = path.join(__dirname, '..');
const { isTestPath, isDocPath, validateFlowcharts, renderFlowchartHtml } = require(path.join(APP, 'src/engine/flowchart'));

let passed = 0, failed = 0;
function ok(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
}

console.log('== v2.6 流程图契约测试 ==');

// ---------- 1. 测试文件过滤（口径：与前端 app.js FC_TEST_RE 一致） ----------
ok('测试文件过滤：识别常见测试路径', () => {
  for (const p of [
    'src/__tests__/user.test.js', 'test/helper.js', 'tests/foo.py',
    'app/user.spec.ts', 'pkg/test_main.go', 'lib/main_test.go',
    'src/fixtures/demo.js', 'mocks/api.js', 'a/b/test_x.js', 'a/b/x_spec.rb'
  ]) assert.strictEqual(isTestPath(p), true, p + ' 应判为测试文件');
});
ok('测试文件过滤：业务代码不误伤', () => {
  for (const p of [
    'src/main.js', 'app/contest/winner.ts', 'lib/latest/news.py',
    'src/attest.js', 'pkg/testing_util/prod.go'.replace('testing_util', 'testingutil')
  ]) assert.strictEqual(isTestPath(p), false, p + ' 不应判为测试文件');
});

// ---------- 1b. 纯文档文件识别（v2.6.2：flowchartForDocs 开关的判定口径） ----------
ok('文档文件识别：常见纯文档后缀', () => {
  for (const p of [
    'docs/en/admin/FE_configuration.md', 'docs/cover_pages/bi_tools.mdx',
    'README.markdown', 'docs/spec.mkd', 'notes.rst', 'manual.adoc',
    'design/flow.asciidoc', 'docs/legacy.txt'
  ]) assert.strictEqual(isDocPath(p), true, p + ' 应判为文档文件');
});
ok('文档文件识别：代码/配置不误伤', () => {
  for (const p of [
    'src/main.js', 'src/md.js', 'src/format/mdx.ts', 'docs/config.json',
    'app/modk.go', 'lib/rest.go'
  ]) assert.strictEqual(isDocPath(p), false, p + ' 不应判为文档文件');
});

// ---------- 2. 契约校验 ----------
const validIds = new Set(['aa11bb22', 'cc33dd44']);
ok('校验：合法条目通过并保留结构', () => {
  const { items, dropped } = validateFlowcharts([{
    hunkId: 'aa11bb22',
    summary: '在下单链路中新增优惠券抵扣',
    codeFlow: {
      callers: [{ name: 'createOrder', loc: 'src/order.js:42' }],
      self: 'applyCoupon()',
      callees: [{ name: 'priceCalc', loc: 'src/price.js:10' }, { name: 'saveOrder', loc: 'src/order.js:88' }]
    },
    bizChain: [{ step: '用户提交订单', desc: 'HTTP POST /orders' }, { step: '计算应付金额', desc: '本改动' }],
    impacts: [{ target: '订单结算链路', why: '抵扣逻辑改变应付金额' }]
  }], validIds);
  assert.strictEqual(dropped.length, 0);
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].hunkId, 'aa11bb22');
  assert.strictEqual(items[0].codeFlow.callers.length, 1);
  assert.strictEqual(items[0].bizChain.length, 2);
});
ok('校验：越界锚点（幻觉 ID）整条丢弃', () => {
  const { items, dropped } = validateFlowcharts([
    { hunkId: 'deadbeef', summary: '编造的', codeFlow: { callers: [], self: '', callees: [] }, bizChain: [], impacts: [] },
    { hunkId: 'cc33dd44', summary: '真的', codeFlow: { callers: [], self: '', callees: [] }, bizChain: [], impacts: [] }
  ], validIds);
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].hunkId, 'cc33dd44');
  assert.deepStrictEqual(dropped, ['deadbeef']);
});
ok('校验：数量与长度截断（防超长注入）', () => {
  const big = { hunkId: 'aa11bb22', summary: 'x'.repeat(500), codeFlow: {
    callers: Array.from({ length: 20 }, (_, i) => ({ name: 'c' + i, loc: 'l' })),
    self: 's', callees: []
  }, bizChain: Array.from({ length: 30 }, (_, i) => ({ step: 's' + i })), impacts: [] };
  const { items } = validateFlowcharts([big], validIds);
  assert.strictEqual(items[0].summary.length, 200);
  assert.strictEqual(items[0].codeFlow.callers.length, 6);
  assert.strictEqual(items[0].bizChain.length, 10);
});
ok('校验：坏输入不抛异常（空/非数组/缺字段）', () => {
  for (const bad of [null, undefined, 'x', 42, [{}], [{ hunkId: 'aa11bb22' }]]) {
    const { items } = validateFlowcharts(bad, validIds);
    assert.ok(Array.isArray(items));
  }
});

// ---------- 3. HTML 渲染 ----------
const sample = {
  hunkId: 'aa11bb22', summary: '新增抵扣',
  codeFlow: {
    callers: [{ name: 'createOrder', loc: 'src/order.js:42' }],
    self: 'applyCoupon()', callees: [{ name: 'priceCalc', loc: 'src/price.js:10' }]
  },
  bizChain: [{ step: '提交订单', desc: '入口' }, { step: '算价', desc: '本改动' }],
  impacts: [{ target: '结算链路', why: '金额变化' }]
};
const meta = { file: 'src/order.js', header: '@@ -40,6 +40,9 @@', diffText: '+const x = 1;\n-const x = 0;\n ctx', agent: 'claude', at: '2026-11-11T00:00:00Z' };
const html = renderFlowchartHtml(sample, meta);

ok('渲染：独立 HTML 且关键板块齐全', () => {
  assert.ok(html.startsWith('<!DOCTYPE html>'));
  for (const s of ['代码调用链', '业务链路', '影响范围', '本处改动原文', '<svg', 'applyCoupon()', 'createOrder', '提交订单', '结算链路']) {
    assert.ok(html.includes(s), '缺少 ' + s);
  }
});
ok('渲染：XSS 转义（脚本不进入输出）', () => {
  const evil = { ...sample, summary: '<script>alert(1)</script>' };
  const h = renderFlowchartHtml(evil, { ...meta, file: '<img onerror=alert(2)>' });
  assert.ok(!h.includes('<script>alert(1)</script>'));
  assert.ok(!h.includes('<img onerror'));
  assert.ok(h.includes('&lt;script&gt;'));
});
ok('渲染：确定性（同输入同输出，可归档）', () => {
  assert.strictEqual(renderFlowchartHtml(sample, meta), html);
});
ok('渲染：无上下游时给空态而不是坏图', () => {
  const empty = { ...sample, codeFlow: { callers: [], self: '', callees: [] } };
  const h = renderFlowchartHtml(empty, meta);
  assert.ok(h.includes('未在仓库中定位到明确的上下游调用'));
});
ok('渲染：无业务链路与无影响时给空态', () => {
  const h = renderFlowchartHtml({ ...sample, bizChain: [], impacts: [] }, meta);
  assert.ok(h.includes('未能还原业务入口链路'));
  assert.ok(h.includes('未识别到实质受影响的下游链路'));
});

// ---------- 4. v2.6.24：分层调用链 + 关联强弱配色 ----------
ok('校验：callers/callees 的 depth 归一为 1|2', () => {
  const { items } = validateFlowcharts([{
    hunkId: 'aa11bb22', summary: 's',
    codeFlow: {
      callers: [{ name: 'a', depth: 2 }, { name: 'b', depth: 1 }, { name: 'c' }, { name: 'd', depth: 3 }],
      self: 'x', callees: [{ name: 'e', depth: '2' }, { name: 'f', depth: 0 }]
    },
    bizChain: [], impacts: []
  }], validIds);
  assert.deepStrictEqual(items[0].codeFlow.callers.map(c => c.depth), [2, 1, 1, 2]);
  assert.deepStrictEqual(items[0].codeFlow.callees.map(c => c.depth), [2, 1]);
});

ok('渲染：多层调用链分段齐全（入口/上游·间接/直接调用方/本改动/直接下游/下游·间接）', () => {
  const layered = {
    ...sample,
    codeFlow: {
      callers: [
        { name: 'ApiController.query', loc: 'Api.java:20', depth: 2 },
        { name: 'IndexService.build', loc: 'Index.java:120', depth: 1 }
      ],
      self: 'VectorSpatialSharding.generateInitialCenters()',
      callees: [
        { name: 'nextDouble', loc: 'V.java:62', depth: 1 },
        { name: 'checkArgument', loc: 'V.java:99', depth: 2 }
      ]
    }
  };
  const h = renderFlowchartHtml(layered, meta);
  for (const band of ['业务入口', '上游 · 间接', '直接调用方', '本改动', '直接下游', '下游 · 间接']) {
    assert.ok(h.includes(band), '缺少分层带 ' + band);
  }
});

ok('渲染：关联强弱三档都有（强实线/中虚线/弱点线）+ 图例', () => {
  const h = renderFlowchartHtml({
    ...sample,
    codeFlow: {
      callers: [{ name: 'outer', loc: 'a:1', depth: 2 }, { name: 'direct', loc: 'a:2', depth: 1 }],
      self: 'self()',
      callees: [{ name: 'd1', loc: 'b:1', depth: 1 }, { name: 'd2', loc: 'b:2', depth: 2 }]
    }
  }, meta);
  assert.ok(h.includes('marker-end="url(#fc-strong)"'), '缺少强关联连线');
  assert.ok(h.includes('marker-end="url(#fc-medium)"'), '缺少中关联连线');
  assert.ok(h.includes('marker-end="url(#fc-weak)"'), '缺少弱关联连线');
  assert.ok(h.includes('强 · 直接调用') && h.includes('中 · 隔层调用') && h.includes('弱 · 业务触发'));
});

ok('渲染：节点多也不越界、不重叠（6 上游 + 6 下游回归）', () => {
  const big = {
    ...sample,
    codeFlow: {
      callers: Array.from({ length: 6 }, (_, i) => ({ name: 'caller' + i + '_with_a_long_name', loc: 'pkg/File' + i + '.java:' + (i + 1), depth: i < 2 ? 2 : 1 })),
      self: 'VectorSpatialSharding.generateInitialCenters(61)、findNearestCenter(98)',
      callees: Array.from({ length: 6 }, (_, i) => ({ name: 'callee' + i + '_with_a_long_name', loc: 'pkg/Down' + i + '.java:' + (i + 10), depth: i < 2 ? 2 : 1 }))
    }
  };
  const h = renderFlowchartHtml(big, meta);
  const rects = [...h.matchAll(/<rect x="([\d.]+)" y="([\d.]+)" width="(\d+)" height="50"/g)]
    .map(m => ({ x: +m[1], y: +m[2], w: +m[3] }));
  assert.strictEqual(rects.length, 14, '应有 14 个节点矩形（1 入口 + 6 上游 + 1 自身 + 6 下游）');
  for (const r of rects) {
    assert.ok(r.x >= 0 && r.x + r.w <= 920, `节点越界：x=${r.x} w=${r.w}`);
  }
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i], b = rects[j];
      const hit = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + 50 && b.y < a.y + 50;
      assert.ok(!hit, `节点重叠：(${a.x},${a.y}) 与 (${b.x},${b.y})`);
    }
  }
});

ok('渲染：没有业务链路首步时不虚构「业务入口」层', () => {
  const h = renderFlowchartHtml({ ...sample, bizChain: [] }, meta);
  // 卡片标题里本来就有「业务入口」字样，这里只断言分层带标签没被渲染出来
  assert.ok(!/>\s*业务入口\s*</.test(h), '不应出现业务入口分层带');
});

console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
