// test/flowchart_test.js —— v2.6 流程图模块契约测试（零依赖，node test/flowchart_test.js）
// 覆盖：测试文件过滤、契约校验（越界锚点丢弃/字段截断/结构兜底）、HTML 渲染（转义/结构完整/确定性）。
'use strict';
const assert = require('assert');
const path = require('path');

const APP = path.join(__dirname, '..');
const { isTestPath, isDocPath, flowchartSkipInfo, validateFlowcharts, renderFlowchartHtml, parseLoc, parseHeaderRange } = require(path.join(APP, 'src/engine/flowchart'));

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

// ---------- 1c. 没有流程图时的原因说明（走读旅程弹窗不许把「按规则跳过」说成失败） ----------
ok('无流程图说明：测试/规格文件明确写「按规则不生成、不是生成失败」', () => {
  for (const p of ['test/reader_test.js', 'src/__tests__/a.test.ts', 'tests/helper.py']) {
    for (const requested of [true, false, undefined]) {
      const r = flowchartSkipInfo(p, { requested });
      assert.strictEqual(r.reason, 'test', p + ' 应说明是测试/规格文件');
      assert.ok(/不生成流程图/.test(r.message), '要说清按规则不生成：' + r.message);
      assert.ok(/不是生成失败/.test(r.message), '要明确排除生成失败：' + r.message);
      assert.ok(!/可能尚未生成|已被清理/.test(r.message), '不许用像故障的旧文案：' + r.message);
    }
  }
});
ok('无流程图说明：未勾选流程图 / 勾了但未产出 / 旧产物各有准确原因', () => {
  const dis = flowchartSkipInfo('src/main.js', { requested: false });
  assert.strictEqual(dis.reason, 'disabled');
  assert.ok(/没有勾选/.test(dis.message));
  const missing = flowchartSkipInfo('src/main.js', { requested: true });
  assert.strictEqual(missing.reason, 'missing');
  assert.ok(/未产出/.test(missing.message) && /不影响 AI 说明/.test(missing.message));
  const unknown = flowchartSkipInfo('src/main.js', {});
  assert.strictEqual(unknown.reason, 'unknown');
  assert.ok(/不是加载失败/.test(unknown.message));
  const doc = flowchartSkipInfo('README.md', { requested: true });
  assert.strictEqual(doc.reason, 'doc');
  assert.ok(/文档文件/.test(doc.message));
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
  assert.strictEqual(items[0].codeFlow.callers.length, 12);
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
ok('校验：callers/callees 的 depth 归一为 1..5', () => {
  const { items } = validateFlowcharts([{
    hunkId: 'aa11bb22', summary: 's',
    codeFlow: {
      callers: [{ name: 'a', depth: 2 }, { name: 'b', depth: 1 }, { name: 'c' }, { name: 'd', depth: 3 }, { name: 'e', depth: 99 }],
      self: 'x', callees: [{ name: 'f', depth: '2' }, { name: 'g', depth: 0 }]
    },
    bizChain: [], impacts: []
  }], validIds);
  assert.deepStrictEqual(items[0].codeFlow.callers.map(c => c.depth), [2, 1, 1, 3, 5]);
  assert.deepStrictEqual(items[0].codeFlow.callees.map(c => c.depth), [2, 1]);
});

ok('校验：单侧超过上限时记录未画出数量（不静默丢）', () => {
  const many = (p, n) => Array.from({ length: n }, (_, i) => ({ name: p + i, depth: 1 }));
  const { items } = validateFlowcharts([{
    hunkId: 'aa11bb22', summary: 's',
    codeFlow: { callers: many('c', 15), self: 'x', callees: many('d', 14) },
    bizChain: [], impacts: []
  }], validIds);
  assert.strictEqual(items[0].codeFlow.callers.length, 12);
  assert.strictEqual(items[0].codeFlow.callees.length, 12);
  assert.deepStrictEqual(items[0].more, { callers: 3, callees: 2 });
});

ok('渲染：五层上游链路逐层画出来（不再固定 2 层）', () => {
  const deep = {
    ...sample,
    codeFlow: {
      callers: [
        { name: 'WebHandler.route', loc: 'w:1', depth: 5 },
        { name: 'Controller.create', loc: 'c:2', depth: 4 },
        { name: 'Service.validate', loc: 's:3', depth: 3 },
        { name: 'Manager.check', loc: 'm:4', depth: 2 },
        { name: 'Dao.load', loc: 'd:5', depth: 1 }
      ],
      self: 'target()', callees: [{ name: 'util', loc: 'u:6', depth: 1 }]
    }
  };
  const h = renderFlowchartHtml(deep, meta);
  for (const band of ['上游 · 第 5 层', '上游 · 第 4 层', '上游 · 第 3 层', '上游 · 第 2 层', '直接调用方']) {
    assert.ok(h.includes(band), '缺少分层带 ' + band);
  }
  assert.ok(h.includes('调用链深度：上游 5 层'), '应标注实际链路深度');
});

ok('渲染：节点超上限时在图上明确标注未画出数量', () => {
  const many = (p, n) => Array.from({ length: n }, (_, i) => ({ name: p + i, loc: 'x:' + i, depth: 1 }));
  const { items } = validateFlowcharts([{
    hunkId: 'aa11bb22', summary: 's',
    codeFlow: { callers: many('c', 14), self: 'x', callees: many('d', 13) },
    bizChain: [], impacts: []
  }], validIds);
  const h = renderFlowchartHtml(items[0], meta);
  // v2.6.27：文案改成「还有 N 个未画出（M 个调用方、K 个下游）」，并可展开成具体条目
  assert.ok(h.includes('还有 3 个未画出'), '应给出未画出总数');
  assert.ok(h.includes('2 个调用方、1 个下游'), '应给出分侧数量');
  assert.ok(h.includes('fc-of-btn') && h.includes('展开查看'), '应可展开查看具体条目');
});

ok('渲染：多层调用链分段齐全（入口/上游第2层/直接调用方/本改动/直接下游/下游第2层）', () => {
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
  for (const band of ['业务入口', '上游 · 第 2 层', '直接调用方', '本改动', '直接下游', '下游 · 第 2 层']) {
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

// ---------- v2.6.26：节点可点 → 右侧代码抽屉 ----------
ok('定位解析：带行号的具体文件可跳转', () => {
  assert.deepStrictEqual(parseLoc('src/order.js:42'), { path: 'src/order.js', start: 42, end: 42 });
  assert.deepStrictEqual(parseLoc('pkg/A.java:10-20'), { path: 'pkg/A.java', start: 10, end: 20 });
  assert.deepStrictEqual(parseLoc('pkg/A.java:10 ~ 20'), { path: 'pkg/A.java', start: 10, end: 20 });
  assert.deepStrictEqual(parseLoc('lib\\util.py:7'), { path: 'lib/util.py', start: 7, end: 7 });
  assert.deepStrictEqual(parseLoc('Order.java:5'), { path: 'Order.java', start: 5, end: 5 }, '单段但后缀是代码文件');
});
ok('定位解析：定位不到的不硬编成链接（JDK/类名/FQN/无行号）', () => {
  for (const s of ['JDK', 'guava', 'com.foo.Bar', 'com.foo.Bar:12', 'Order#pay:9', 'src/order.js', '', 'a:b', 'x.js:0']) {
    assert.strictEqual(parseLoc(s), null, s + ' 不应可点');
  }
});
// v2.9.3：中文语境下的全角冒号 / 长横线 / 冒号前后空格，此前一律判为不可点
ok('定位解析：全角冒号与长横线也认（v2.9.3）', () => {
  assert.deepStrictEqual(parseLoc('src/order.js：42'), { path: 'src/order.js', start: 42, end: 42 });
  assert.deepStrictEqual(parseLoc('src/order.js: 42'), { path: 'src/order.js', start: 42, end: 42 });
  assert.deepStrictEqual(parseLoc('src/order.js：42—58'), { path: 'src/order.js', start: 42, end: 58 });
  assert.deepStrictEqual(parseLoc('src/order.js:42 – 58'), { path: 'src/order.js', start: 42, end: 58 });
  assert.deepStrictEqual(parseLoc('src/order.js:42～58'), { path: 'src/order.js', start: 42, end: 58 });
});
ok('定位解析：hunk 头取本改动区间', () => {
  assert.deepStrictEqual(parseHeaderRange('@@ -40,6 +40,9 @@'), { start: 40, end: 48 });
  assert.deepStrictEqual(parseHeaderRange('@@ -1 +1 @@'), { start: 1, end: 1 });
  assert.strictEqual(parseHeaderRange(''), null);
  assert.strictEqual(parseHeaderRange('no range'), null);
});
ok('渲染：可点节点带定位属性，位置不可知的节点不可点', () => {
  const h = renderFlowchartHtml({
    ...sample,
    codeFlow: {
      callers: [{ name: 'createOrder', loc: 'src/order.js:42', depth: 1 }, { name: 'JdkTimer', loc: 'JDK', depth: 2 }],
      self: 'applyCoupon()',
      callees: [{ name: 'priceCalc', loc: 'src/price.js:10-12', depth: 1 }]
    }
  }, { ...meta, key: 'abcdef0123456789' });
  assert.ok(h.includes('class="fc-node is-clickable" tabindex="0" role="button"'));
  assert.ok(h.includes('data-path="src/order.js" data-start="42" data-end="42"'));
  assert.ok(h.includes('data-path="src/price.js" data-start="10" data-end="12"'));
  // 本改动节点用 hunk 区间定位（@@ -40,6 +40,9 @@ → 40..48）
  assert.ok(h.includes('data-path="src/order.js" data-start="40" data-end="48"'));
  assert.strictEqual((h.match(/class="fc-node is-clickable"/g) || []).length, 3, '只有 3 个节点能定位（含本改动）');
  assert.ok(h.includes('↗'), '可点节点要有可点提示');
});
ok('渲染：抽屉结构齐全且非模态（不阻断继续看图）', () => {
  const h = renderFlowchartHtml(sample, { ...meta, key: 'abcdef0123456789' });
  for (const s of ['id="fcBackdrop"', 'id="fcDrawer"', 'aria-modal="false"', 'aria-labelledby="fcDrawerTitle"',
    'id="fcDrawerBody"', 'id="fcCopyLoc"', 'id="fcMoreCtx"', 'id="fcDrawerClose"', '复制位置', '更多上下文', 'Esc 关闭']) {
    assert.ok(h.includes(s), '抽屉缺少 ' + s);
  }
  assert.ok(h.includes('data-fc-key="abcdef0123456789"'), 'body 要带上评审 key 供抽屉取代码');
  assert.ok(h.includes("'/api/code?key='"), '抽屉要请求 /api/code');
  assert.ok(h.includes("'fc-line'"), '代码行要高亮渲染');
  assert.ok(h.includes('.fc-line.hit'), '目标行要有高亮样式');
  assert.ok(h.includes('scrollTo('), '打开后要滚到目标行');
});
ok('渲染：导出件（无 key）不发请求，提示回平台看', () => {
  const h = renderFlowchartHtml(sample, meta); // meta 无 key
  assert.ok(h.includes('data-fc-key=""'));
  assert.ok(h.includes('导出件不支持打开代码'), '图例要说明导出件不支持');
  assert.ok(h.includes('这是流程图的导出件'), '抽屉要有降级文案');
});

// ---------- v2.6.27：未画出节点可查 + 抽屉全文/搜索/锚点 ----------
ok('校验：被截断的节点保留具体条目（不只留一个数字）', () => {
  const many = (p, n) => Array.from({ length: n }, (_, i) => ({ name: p + i, loc: 'a/F' + i + '.java:' + (i + 1), depth: 1 }));
  const valid = new Set(['aa11bb22']);
  const { items } = validateFlowcharts([{
    hunkId: 'aa11bb22', summary: 's',
    codeFlow: { callers: many('c', 15), self: 'x', callees: many('d', 13) },
    bizChain: [], impacts: []
  }], valid);
  assert.strictEqual(items[0].codeFlow.callers.length, 12, '图上每侧最多 12 个');
  assert.strictEqual(items[0].overflow.callers.length, 3, '被截掉的 3 个要保留条目');
  assert.strictEqual(items[0].overflow.callees.length, 1);
  assert.strictEqual(items[0].overflow.callers[0].name, 'c12', '保留的是第 13 个起（未画出的那批）');
  assert.strictEqual(items[0].more.callers, 3, '数量仍要保留（文案用）');
});
ok('渲染：未画出列表每行可点（复用同一个代码抽屉）', () => {
  const kept = Array.from({ length: 12 }, (_, i) => ({ name: 'k' + i, loc: 'a/K' + i + '.java:' + (i + 1), depth: 1 }));
  const overflow = [{ name: 'noLoc', loc: 'JDK', depth: 1 }, { name: 'c13', loc: 'a/F13.java:14', depth: 2 }];
  const { items } = validateFlowcharts([{
    hunkId: 'aa11bb22', summary: 's',
    codeFlow: { callers: kept.concat(overflow), self: 'x', callees: [] }, bizChain: [], impacts: []
  }], new Set(['aa11bb22']));
  const h = renderFlowchartHtml(items[0], meta);
  assert.ok(h.includes('class="fc-of-row is-clickable"'), '能定位的行要可点');
  assert.ok(h.includes('data-path="a/F13.java" data-start="14" data-end="14"'), '可点行要带定位信息');
  // 定位不到的（JDK）只展示名字，不给「可点」的假承诺
  assert.ok(h.includes('noLoc'), '定位不到的行也要列出名字');
  assert.ok(!h.includes('data-loc="JDK"') && !/class="fc-of-row is-clickable"[^>]*>\s*<span class="fc-of-tag up">调用方<\/span><span class="fc-of-name">noLoc/.test(h));
  assert.strictEqual((h.match(/class="fc-of-row is-clickable"/g) || []).length, 1, '只有能定位的那 1 行可点');
});
ok('渲染：抽屉有全文/搜索/锚点三件套，且装载状态写在副行', () => {
  const h = renderFlowchartHtml(sample, { ...meta, key: 'abcdef0123456789' });
  for (const s of ['id="fcSearch"', 'id="fcFull"', 'id="fcAnchor"', 'id="fcSearchCount"',
    'id="fcPrev"', 'id="fcNext"', 'id="fcMoreCtx"', 'id="fcDrawerSub"']) {
    assert.ok(h.includes(s), '缺少 ' + s);
  }
  assert.ok(h.includes('搜索函数或关键字'), '搜索框要有明确占位说明');
  assert.ok(h.includes("st.mode === 'full' ? '全文' : '片段'"), '副行要显示片段/全文状态');
  assert.ok(h.includes('data-dir="up"') && h.includes('data-dir="down"'), '边界要有「再加载 1000 行」入口');
  assert.ok(h.includes('mode=full') && h.includes('mode=find'), '全文与搜索要走不同 mode');
});
ok('搜索：函数声明行排在调用前面（语言无关启发式）', () => {
  const { isFuncLine } = require(path.join(APP, 'src/http/api'));
  const yes = [
    ['public int generateInitialCenters(int k) {', 'generateInitialCenters'],
    ['    public float[] centroid(List<float[]> pts) {', 'centroid'],
    ['function centroid(pts) {', 'centroid'],
    ['def centroid(pts):', 'centroid'],
    ['func Centroid(a []float64) float64 {', 'Centroid'],
    ['  async findNearest(q) {', 'findNearest'],
    ['export function buildIndex(list) {', 'buildIndex']
  ];
  const no = [
    ['  float[] c = centroid(pts);', 'centroid'],
    ['  return centroidOf(c, pts.size());', 'centroid'],
    ['// centroid(pts) 的旧实现', 'centroid'],
    ['    for (float[] p : pts) centroid(p);', 'centroid'],
    ['    if (centroid(pts) == null) return;', 'centroid'],
    ['  const x = buildIndex(list);', 'buildIndex']
  ];
  for (const [s, nm] of yes) assert.strictEqual(isFuncLine(s, nm), true, '应判为声明: ' + s);
  for (const [s, nm] of no) assert.strictEqual(isFuncLine(s, nm), false, '应判为调用/注释: ' + s);
});

ok('渲染：截断 + 有深度时，深度口径要写明「只统计已画出的部分」', () => {
  const many = (n) => Array.from({ length: n }, (_, i) => ({ name: 'c' + i, loc: 'a/F' + i + '.java:' + (i + 1), depth: i === 0 ? 3 : 1 }));
  const { items } = validateFlowcharts([{
    hunkId: 'aa11bb22', summary: 's',
    codeFlow: { callers: many(15), self: 'x', callees: [] }, bizChain: [], impacts: []
  }], new Set(['aa11bb22']));
  const h = renderFlowchartHtml(items[0], meta);
  assert.ok(h.includes('调用链深度：上游 3 层'), '应标注深度');
  assert.ok(h.includes('已画出部分的深度'), '有截断时必须说明深度只覆盖已画出的部分');
});

ok('抽屉脚本引用的元素 id 都存在（防拼错 id 让整段 JS 空转）', () => {
  const h = renderFlowchartHtml(sample, { ...meta, key: 'abcdef0123456789' });
  const ids = new Set([...h.matchAll(/id="([^"]+)"/g)].map(m => m[1]));
  const refs = [...h.matchAll(/getElementById\('([^']+)'\)/g)].map(m => m[1]);
  assert.ok(refs.length >= 8, '应能抓到脚本里的 getElementById（否则用例失效）');
  for (const r of refs) assert.ok(ids.has(r), '脚本引用了不存在的 id: ' + r);
});

ok('搜索：「只看声明」开关只在有声明命中时出现，过滤走本地 isFunc', () => {
  const h = renderFlowchartHtml(sample, { ...meta, key: 'abcdef0123456789' });
  assert.ok(h.includes('id="fcFuncOnly"'), '缺少开关');
  assert.ok(h.includes('只看声明'));
  assert.ok(h.includes('aria-pressed="false"'), '开关要有可访问的按下态');
  assert.ok(h.includes('st.all.filter'), '过滤应在本地按 isFunc 做（不再发请求）');
  assert.ok(h.includes('funcBtn.hidden = !st.q || !hasFunc'), '没有声明命中时不该显示一个点了没反应的开关');
});

console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
