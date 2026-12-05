// test/explainer_parse_test.js —— v2.6.1 说明逐处解析与分批调用测试
// 背景：claude 本地 agent 实际输出 `### 5360409d path @@ …`（ID 不带方括号），
// 旧解析器只认 `### [id]`，导致「返回 0 处说明」；多 hunk 单次调用还会被截断漏处。
'use strict';
const assert = require('assert');
const path = require('path');

const APP = path.join(__dirname, '..');
const { parseHunkSections, parseHunkSectionsFull, splitHunkBatches } = require(path.join(APP, 'src/engine/explainer'));

let passed = 0, failed = 0;
function ok(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
}

console.log('== v2.6.1 说明解析测试 ==');

ok('解析：旧格式 ### [id] 依然可用（向后兼容）', () => {
  const got = parseHunkSections('### [aa11bb22] src/a.js @@ foo\n**改动逻辑**：x\n');
  assert.deepStrictEqual(Object.keys(got), ['aa11bb22']);
});
ok('解析：claude 实际格式 ### id 无方括号（本次故障根因）', () => {
  const got = parseHunkSections('I will start by examining the file.### git log shows the fix.\n### 5360409d be/src/x.cpp @@ fn\n**改动逻辑**：真实说明\n');
  assert.deepStrictEqual(Object.keys(got), ['5360409d']);
  assert.ok(got['5360409d'].includes('真实说明'));
});
ok('解析：## 二级标题 / 加粗 / 反引号包裹', () => {
  const got = parseHunkSections('## `aa11bb22` src/a.js\n说明A\n### **[cc33dd44]** src/c.js\n说明C\n');
  assert.deepStrictEqual(Object.keys(got).sort(), ['aa11bb22', 'cc33dd44']);
});
ok('解析：HUNK_ID: 标签形式', () => {
  const got = parseHunkSections('HUNK_ID: aa11bb22\n说明A\n');
  assert.deepStrictEqual(Object.keys(got), ['aa11bb22']);
});
ok('解析：正文里的 8 位十六进制不被误判为标题', () => {
  const got = parseHunkSections('### [aa11bb22] src/a.js\n提交 5360409d 修复了该问题，见 commit deadbeef。\n');
  assert.deepStrictEqual(Object.keys(got), ['aa11bb22']);
});
ok('解析：section 内容不串到下一节', () => {
  const got = parseHunkSections('### [aa11bb22] a\nA 的内容\n### [cc33dd44] c\nC 的内容\n');
  assert.ok(got['aa11bb22'].includes('A 的内容'));
  assert.ok(!got['aa11bb22'].includes('C 的内容'));
  assert.ok(got['cc33dd44'].includes('C 的内容'));
});
ok('解析：空/无标题输入返回空对象而不抛错', () => {
  for (const x of ['', null, undefined, '没有标题的一段散文\n第二行']) {
    assert.deepStrictEqual(Object.keys(parseHunkSections(x)), []);
  }
});

// ---------- 分批 ----------
const mk = (n, chars) => Array.from({ length: n }, (_, i) => ({
  id: i.toString(16).padStart(8, '0'), header: '@@ -1,1 +1,1 @@', diffText: 'x'.repeat(chars)
}));
ok('分批：每批不超过 3 处', () => {
  const b = splitHunkBatches(mk(7, 100));
  assert.deepStrictEqual(b.map(x => x.length), [3, 3, 1]);
});
ok('分批：按字符预算切（大 hunk 单独成批）', () => {
  const b = splitHunkBatches(mk(3, 4000));
  assert.deepStrictEqual(b.map(x => x.length), [1, 1, 1]);
});
ok('分批：顺序与内容不丢失', () => {
  const hs = mk(5, 100);
  const flat = splitHunkBatches(hs).flat();
  assert.strictEqual(flat.length, 5);
  assert.deepStrictEqual(flat.map(h => h.id), hs.map(h => h.id));
});
ok('分批：空数组 → 空批', () => {
  assert.deepStrictEqual(splitHunkBatches([]), []);
});
ok('分批：maxHunks=1 时逐处成批（说明生成用，实测最稳）', () => {
  const b = splitHunkBatches(mk(4, 100), 1);
  assert.deepStrictEqual(b.map(x => x.length), [1, 1, 1, 1]);
});
ok('分批：maxHunks=2（流程图用）', () => {
  assert.deepStrictEqual(splitHunkBatches(mk(5, 100), 2).map(x => x.length), [2, 2, 1]);
});

// ---------- v2.27（规范 §2.2/§2.3）：五段式 + 结构化证据块 ----------
// 背景：说明从四段扩为五段（新增「一句话结论」在最前），并要在五段之后输出证据块。
// 解析器有两条硬要求：① 五段式要能完整解析；② 老四段产物（无 headline、无证据块）不能崩。
console.log('\n== v2.27 五段式与证据块解析 ==');

const FIVE = (id, extra) => '### [' + id + '] src/a.js @@ -1,3 +1,3 @@\n' +
  '**一句话结论**：把返回值抽成可配置项。\n' +
  '**改动逻辑**：add 的返回值由配置决定。\n' +
  '**为什么这样改**：为多算法切换留出口。\n' +
  '**影响面**：本文件内的调用方。\n' +
  '**风险点**：默认值需与旧行为一致。\n' + (extra || '');

ok('五段：parseHunkSections 仍返回字符串（老调用方契约不变）且含全文五段', () => {
  const got = parseHunkSections(FIVE('aa11bb22'));
  assert.strictEqual(typeof got['aa11bb22'], 'string');
  for (const seg of ['**一句话结论**', '**改动逻辑**', '**为什么这样改**', '**影响面**', '**风险点**']) {
    assert.ok(got['aa11bb22'].includes(seg), '缺 ' + seg);
  }
});

ok('五段：一段都不许丢（含 headline 在最前）', () => {
  const body = parseHunkSections(FIVE('aa11bb22'))['aa11bb22'];
  const order = ['**一句话结论**', '**改动逻辑**', '**为什么这样改**', '**影响面**', '**风险点**']
    .map(k => body.indexOf(k));
  assert.ok(order.every(i => i >= 0), '五段必须齐全：' + order);
  assert.deepStrictEqual(order.slice().sort((a, b) => a - b), order, '五段顺序必须是 结论 → 逻辑 → 原因 → 影响 → 风险');
});

ok('五段：多 hunk 时每节各自独立（不串段）', () => {
  const text = FIVE('aa11bb22') + '\n' + FIVE('cc33dd44');
  const got = parseHunkSections(text);
  assert.deepStrictEqual(Object.keys(got).sort(), ['aa11bb22', 'cc33dd44']);
  assert.ok(got['aa11bb22'].includes('**一句话结论**'));
  assert.ok(!got['aa11bb22'].includes('**一句话结论**：把返回值抽成可配置项。\n**一句话结论**'));
});

ok('五段：正文里的证据块被剥掉（说明卡里不能出现裸 JSON）', () => {
  const ev = '\n```json\n{"certainty":"inferred","source":"model","evidence":[]}\n```\n';
  const got = parseHunkSections(FIVE('aa11bb22', ev));
  assert.ok(!/certainty/.test(got['aa11bb22']), '证据块残留进正文：\n' + got['aa11bb22']);
  assert.ok(got['aa11bb22'].includes('**风险点**'), '剥证据块不能把正文也削掉');
});

ok('向后兼容：老四段产物（无 headline / 无证据块）解析结果与 v2.26 一致', () => {
  const old = '### [aa11bb22] src/a.js @@ -1,3 +1,3 @@\n**改动逻辑**：x\n**为什么这样改**：y\n**影响面**：z\n**风险点**：w\n';
  const got = parseHunkSections(old);
  assert.ok(got['aa11bb22'].includes('**改动逻辑**：x'));
  assert.ok(!got['aa11bb22'].includes('一句话结论'));
  // 老产物没有证据块 → Full 版本也必须如实标 hasEvidenceBlock=false（不能凭空造证据）
  const full = parseHunkSectionsFull(old);
  assert.strictEqual(full['aa11bb22'].hasEvidenceBlock, false);
  assert.deepStrictEqual(full['aa11bb22'].evidence, []);
});

ok('向后兼容：证据块 JSON 坏掉（截断）→ 不当正文、不抛异常、证据为空', () => {
  const broken = FIVE('aa11bb22', '\n```json\n{"certainty":"confirmed","evide\n```\n');
  const full = parseHunkSectionsFull(broken);
  assert.ok(full['aa11bb22'], '解析不能因为坏 JSON 整节消失');
  assert.strictEqual(full['aa11bb22'].hasEvidenceBlock, false);
  assert.strictEqual(full['aa11bb22'].certainty, '');
});

ok('向后兼容：```diff 里的 JSON 不被当成证据块', () => {
  const text = FIVE('aa11bb22', '\n```diff\n+{"certainty":"confirmed"}\n```\n');
  const full = parseHunkSectionsFull(text);
  assert.strictEqual(full['aa11bb22'].hasEvidenceBlock, false);
  assert.ok(full['aa11bb22'].body.includes('certainty'), 'diff 内容是代码，必须原样留在正文');
});

ok('兜底：单处无标题时从「一句话结论」起截（老四段也认「改动逻辑」）', () => {
  const a = require(path.join(APP, 'src/engine/explainer')).fallbackBody;
  assert.ok(a('前言\n**一句话结论**：x\n**改动逻辑**：y').startsWith('**一句话结论**'));
  assert.ok(a('前言\n**改动逻辑**：y').startsWith('**改动逻辑**'));
  assert.strictEqual(a(''), '');
});

console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
