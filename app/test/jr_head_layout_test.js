// test/jr_head_layout_test.js —— 走读旅程抽屉：头部不许把正文挤没
//
// 用户报（截图）：
//   「这一块不会滑动，下边内容遮住了，滑动只能看大一行」
//
// 根因：.jr-head 设了 flex-shrink:0，而 .jr-drawer 是固定高的 flex column。
// 降级提示列出多个「退化步骤」后头部撑到 400+px，把真正可滚动的 .jr-body 挤到只剩一行 ——
// 滚动条还在，但滚的是那个只剩一行的区域，所以用户感觉「滑不动」。
//
// 这组用例守两件事：
//   ① CSS 上：.jr-head 必须可收缩 + 有高度上限 + 自己能滚动；
//   ② 语义上：正文区（.jr-body）必须始终保有实质高度。
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const APP = path.join(__dirname, '..');
const CSS = fs.readFileSync(path.join(APP, 'public/styles.css'), 'utf8');

let pass = 0, fail = 0;
const ok = (n, fn) => {
  try { fn(); pass++; console.log('  ✓ ' + n); }
  catch (e) { fail++; console.log('  ✗ ' + n + '\n      ' + (e.message || e)); }
};

// 取某个选择器的规则块，并**去掉 /* */ 注释** ——
// 否则注释里提到的「原来 flex-shrink:0」会被断言当成真实声明（这是坑，不是功能）。
function ruleOf(sel) {
  const i = CSS.indexOf(sel + ' {');
  assert.ok(i >= 0, '找不到规则：' + sel);
  const j = CSS.indexOf('}', i);
  return CSS.slice(i, j + 1).replace(/\/\*[\s\S]*?\*\//g, '');
}

console.log('== 走读旅程抽屉的布局约束 ==');

ok('L1 .jr-head 允许收缩（flex-shrink 不能是 0，否则只会挤别人）', () => {
  const r = ruleOf('.jr-head');
  assert.ok(/flex:\s*0\s+1\s+auto/.test(r) || /flex-shrink:\s*1/.test(r),
    '.jr-head 必须允许收缩，实际规则：' + r.replace(/\s+/g, ' ').slice(0, 120));
  assert.ok(!/flex-shrink:\s*0/.test(r), '.jr-head 不许再锁死 flex-shrink: 0（那正是压扁正文的原因）');
});

ok('L2 .jr-head 有高度上限（不能让降级列表无限撑高）', () => {
  const r = ruleOf('.jr-head');
  assert.ok(/max-height:\s*\d+(?:\.\d+)?(?:vh|px|rem)/.test(r),
    '.jr-head 缺 max-height，内容一多就会挤爆正文');
});

ok('L3 .jr-head 自己可滚动（内容超上限时在内部滚，而不是被裁掉）', () => {
  const r = ruleOf('.jr-head');
  assert.ok(/overflow-y:\s*auto/.test(r), '.jr-head 缺 overflow-y: auto');
});

ok('L4 .jr-body 仍是正文滚动区（flex:1 + overflow:auto + min-height:0）', () => {
  const r = ruleOf('.jr-body');
  assert.ok(/overflow:\s*auto/.test(r), '.jr-body 必须可滚动');
  assert.ok(/min-height:\s*0/.test(r), '.jr-body 缺 min-height:0，flex 子项不会正确收缩');
});

ok('L5 上限不能太贪心（超过 60vh 等于没修）', () => {
  const r = ruleOf('.jr-head');
  const m = /max-height:\s*(\d+(?:\.\d+)?)vh/.exec(r);
  if (m) assert.ok(Number(m[1]) <= 60, '头部上限 ' + m[1] + 'vh 过大，正文会被挤得很少');
});

console.log('\n== 降级区块自身的可读性 ==');

ok('L6 退化步骤列表各条之间有间距（不许糊成一团）', () => {
  const r = ruleOf('.jr-deg-kinds');
  assert.ok(/gap:/.test(r), '缺 gap，多类降级会粘在一起');
  assert.ok(/flex-direction:\s*column/.test(r), '应纵向排列');
});

ok('L7 每类退化的「只重试这一步」按钮不随文字压缩变形', () => {
  const r = ruleOf('.jr-deg-row .mini');
  assert.ok(/flex:\s*none/.test(r), '按钮不许被 flex 压缩');
});

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
