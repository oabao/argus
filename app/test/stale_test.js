// test/stale_test.js —— 「代码有更新」判定（v2.15.5）
//
// 用户报的现象：正在生成说明时切到别的记录再切回来，被提示「代码有更新，要重新生成说明」，
// 一点就叠出第二个任务。
// 根因：staleInfo 在没有指纹（meta.diffFingerprint）时，拿「缺说明的处数 > 0」当成「代码变了」。
// 而「还没生成完」天然就缺说明 —— 于是生成进行中 / 历史产物无指纹时全是假阳性。
//
// 本用例锁住新语义：changed 只认指纹；缺说明归 missing，仍然如实报，但不再冒充「代码有更新」。
// 运行：node test/stale_test.js
'use strict';
const assert = require('assert');
const { staleInfo, fingerprintOf } = require('../src/core/diffparse');

let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + e.message); }
}

const files = ids => [{ path: 'a.js', hunks: ids.map(id => ({ id, header: '@@ -1 +1 @@', diffText: '+x', lines: ['+x'] })) }];
const IDS = ['aaaaaaaa', 'bbbbbbbb', 'cccccccc'];
const store = (meta, hunks) => ({ hunks: hunks || {}, meta });

console.log('「代码有更新」判定（v2.15.5）');

ok('没有产物（meta 为空）→ 不判「代码有更新」，只报缺说明', () => {
  const s = staleInfo(store(null), files(IDS));
  assert.strictEqual(s.hasMeta, false);
  assert.strictEqual(s.changed, false);
  assert.strictEqual(s.missingCount, 3);
});

ok('有指纹且与当前 diff 一致 → changed=false（代码没变）', () => {
  const s = staleInfo(store({ diffFingerprint: fingerprintOf(IDS) }), files(IDS));
  assert.strictEqual(s.changed, false);
  assert.strictEqual(s.covered, 0, '这处覆盖数是 0，但不该被当成「代码变了」');
});

ok('有指纹但当前 diff 变了 → changed=true（这才叫代码有更新）', () => {
  const s = staleInfo(store({ diffFingerprint: fingerprintOf(['dddddddd']) }), files(IDS));
  assert.strictEqual(s.changed, true);
});

ok('历史产物只有 diffIds 数组（无 diffFingerprint）→ 用数组补算指纹，一致时不误报', () => {
  const legacy = store({ diffIds: [...IDS].reverse() });   // 顺序不同但集合一致
  const s = staleInfo(legacy, files(IDS));
  assert.strictEqual(s.changed, false, '集合相同就不该说代码变了');
});

ok('历史产物只有 diffIds 且确实变了 → changed=true', () => {
  const legacy = store({ diffIds: ['aaaaaaaa'] });
  const s = staleInfo(legacy, files(IDS));
  assert.strictEqual(s.changed, true);
});

ok('有 meta 但既无指纹也无 diffIds（生成进行中/中间态）→ 不判 changed，缺说明照常报', () => {
  const s = staleInfo(store({ model: 'x' }, { aaaaaaaa: { body: '已经生成的一半' } }), files(IDS));
  assert.strictEqual(s.hasMeta, true);
  assert.strictEqual(s.changed, false, '缺 2 处是「还没生成」，不是「代码变了」');
  assert.strictEqual(s.missingCount, 2);
  assert.strictEqual(s.covered, 1);
});

ok('改动消失（orphan）在无指纹时也不冒充「代码有更新」，但仍如实统计', () => {
  const s = staleInfo(store({ model: 'x' }, { zzzzzzzz: { body: 'old' } }), files(IDS));
  assert.strictEqual(s.changed, false);
  assert.strictEqual(s.orphanCount, 1);
});

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
