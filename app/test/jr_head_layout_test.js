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

console.log('\n== 降级提示默认折叠（用户口径：只露关键信息） ==');

const APP_SRC = fs.readFileSync(path.join(APP, 'public/app.js'), 'utf8');

ok('L8 退化步骤用 <details> 默认折叠（不是把内容全铺开）', () => {
  assert.ok(/<details class="jr-deg-kinds"/.test(APP_SRC), '退化步骤没有用 details 折叠');
  assert.ok(!/\$\(opts\.degOpen === true \? ' open' : ''\)/.test(APP_SRC) ||
    /opts\.degOpen === true \? ' open' : ''/.test(APP_SRC), '默认不应带 open');
});

ok('L9 折叠态只显示「退化几步」（用户口径：摘要只显示退化几步即可）', () => {
  assert.ok(/退化 \$\{list\.length\} 步/.test(APP_SRC), '折叠行必须显示退化步数');
  // 类别名不再放摘要（窄栏会被省略号截断），只放 title 与展开后的行
  assert.ok(!/class="jr-deg-names"/.test(APP_SRC), '类别名不应再占摘要位置');
  assert.ok(/title="展开可查看每一处退化的原因[^"]*类别：/.test(APP_SRC),
    '类别名应移到 title 里，悬停仍可看到');
});

ok('L9b 有影响比例数据时才显示比例（不编造百分比）', () => {
  assert.ok(/影响 \$\{patched\}\/\$\{totalH\} 处/.test(APP_SRC), '缺影响比例展示');
  assert.ok(/if \(totalH > 0 && patched > 0\)/.test(APP_SRC),
    '必须两个数都有且 patched>0 才算有影响，否则不显示');
});

ok('L10 降级原因默认折叠，不占常驻行', () => {
  // 原因文本必须包在 details 里，而不是直接铺在 <span> 里
  assert.ok(/<details class="jr-deg-why"><summary>/.test(APP_SRC),
    '降级原因没有收进折叠区');
});

ok('L11 常驻只用短句（长句只放折叠区）', () => {
  assert.ok(/JR_DEGRADED_SHORT/.test(APP_SRC), '缺短句表，长句会折成多行');
  const m = /const JR_DEGRADED_SHORT = \{([\s\S]*?)\};/.exec(APP_SRC);
  assert.ok(m, '找不到短句表');
  const lines = m[1].split('\n').filter(x => x.includes(':'));
  for (const l of lines) {
    const txt = (l.match(/'([^']*)'\s*$/) || [])[1] || '';
    assert.ok(txt.length <= 24, '短句过长（' + txt.length + ' 字），窄栏会折行：' + txt);
  }
});

ok('L12 折叠文案要短且随状态变，避免在窄栏折断', () => {
  // v2.28：先是「为什么 / 怎么补救」在窄栏折成两行残字 → 改「详情」
  //       用户又指出「详情」不带状态 → 改「查看降级原因 / 收起降级原因」
  assert.ok(!/<summary>为什么 \/ 怎么补救<\/summary>/.test(APP_SRC),
    '「为什么 / 怎么补救」在窄栏会折成两行');
  assert.ok(!/<summary>详情<\/summary>/.test(APP_SRC), '不应再使用不体现状态的无状态「详情」');
  assert.ok(/查看降级原因/.test(APP_SRC) && /收起降级原因/.test(APP_SRC),
    '应使用体现状态的措辞');
});

ok('L13 折叠提示必须随状态变化（展开后不能还写「展开详情」）', () => {
  assert.ok(/jr-deg-when-closed">展开详情</.test(APP_SRC), '缺折叠态文案「展开详情」');
  assert.ok(/jr-deg-when-open">折叠详情</.test(APP_SRC), '缺展开态文案「折叠详情」');
  const css = CSS.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(/\.jr-deg-kinds\[open\][^{]*\.jr-deg-when-closed\s*\{\s*display:\s*none/.test(css),
    '展开时必须隐藏「展开详情」');
  assert.ok(/\.jr-deg-kinds\[open\][^{]*\.jr-deg-when-open\s*\{\s*display:\s*inline/.test(css),
    '展开时必须显示「折叠详情」');
});

ok('L14 措辞要专业（不许用「点开」这种口语）', () => {
  assert.ok(!/>点开</.test(APP_SRC), '折叠提示里仍出现口语「点开」');
  assert.ok(/展开详情|折叠详情/.test(APP_SRC), '应使用「展开详情 / 折叠详情」');
});

ok('L15 次级折叠（降级原因）同样随状态变化', () => {
  assert.ok(/jr-deg-when-closed">查看降级原因</.test(APP_SRC), '缺「查看降级原因」');
  assert.ok(/jr-deg-when-open">收起降级原因</.test(APP_SRC), '缺「收起降级原因」');
  const css = CSS.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(/\.jr-deg-why\[open\][^{]*\.jr-deg-when-open\s*\{\s*display:\s*inline/.test(css),
    '降级原因展开时未切换文案');
});

console.log('\n== 降级区块自身的可读性 ==');

ok('L6 展开后的各条退化之间有间距（不许糊成一团）', () => {
  // v2.28：.jr-deg-kinds 现在是 <details>（折叠容器），纵向排列与间距由内部的 .jr-deg-body 负责。
  const r = ruleOf('.jr-deg-body');
  assert.ok(/gap:/.test(r), '缺 gap，多类降级会粘在一起');
  assert.ok(/flex-direction:\s*column/.test(r), '应纵向排列');
});

ok('L7 每类退化的「只重试这一步」按钮不随文字压缩变形', () => {
  const r = ruleOf('.jr-deg-row .mini');
  assert.ok(/flex:\s*none/.test(r), '按钮不许被 flex 压缩');
});

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
