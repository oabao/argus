// test/explainer_parse_test.js —— v2.6.1 说明逐处解析与分批调用测试
// 背景：claude 本地 agent 实际输出 `### 5360409d path @@ …`（ID 不带方括号），
// 旧解析器只认 `### [id]`，导致「返回 0 处说明」；多 hunk 单次调用还会被截断漏处。
'use strict';
const assert = require('assert');
const path = require('path');

const APP = path.join(__dirname, '..');
const { parseHunkSections, splitHunkBatches } = require(path.join(APP, 'src/engine/explainer'));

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

console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
