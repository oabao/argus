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
// 三个前端文件全局读一次：多处断言都要用，分散在文件中部会导致「用例插在前面时变量未定义」
const APP_SRC = fs.readFileSync(path.join(APP, 'public/app.js'), 'utf8');
const HTML_SRC = fs.readFileSync(path.join(APP, 'public/index.html'), 'utf8');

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

ok('L1 .jr-head 不再参与「腾空间」的博弈（内容已移出，不需要收缩）', () => {
  // v2.28 最终口径：退化提示移进正文后，头部只放标题与按钮，固定高度即可。
  // 旧的「允许收缩」是给「头部塞了长长降级列表」时期写的补丁，前提已不存在。
  const r = ruleOf('.jr-head');
  assert.ok(/flex:\s*none/.test(r), '.jr-head 应 flex: none（不参与收缩）');
});

ok('L2 .jr-head 不该再有滚动能力（否则就是第二个滚动区）', () => {
  const r = ruleOf('.jr-head');
  assert.ok(!/overflow-y:\s*auto/.test(r), '.jr-head 不许再自带滚动');
  assert.ok(/overflow:\s*visible/.test(r), '.jr-head 应 overflow: visible');
});

ok('L3 头部不再依赖 max-height 兜底（内容已移出，不该再有溢出）', () => {
  const r = ruleOf('.jr-head');
  assert.ok(!/max-height:/.test(r), '头部已无长内容，不该再靠 max-height 打补丁');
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


ok('L8 退化信息就是「旅程生成质量评估」这一节（details），不是另起一行摘要', () => {
  assert.ok(/<details class="jr-sect jr-deg-wrap hidden" id="jrDegradedWrap">/.test(HTML_SRC),
    '退化块应是 details.jr-sect（与其它小节同形态）');
  assert.ok(/<summary><span class="jr-tw">▾<\/span>旅程生成质量评估/.test(HTML_SRC),
    'summary 应直接就是「旅程生成质量评估」这一行');
});

ok('L9 不许再出现「⚠ 退化 N 步 · 展开详情」这种多余摘要行', () => {
  assert.ok(!/jr-deg-sum/.test(APP_SRC), '代码里不该再有 jr-deg-sum');
  assert.ok(!/jr-deg-toggle/.test(APP_SRC), '代码里不该再有展开/折叠详情切换');
  assert.ok(!/展开详情|折叠详情/.test(APP_SRC), '不该再有「展开详情/折叠详情」按钮文案');
  assert.ok(!/jr-deg-sum/.test(HTML_SRC) && !/jr-deg-sum/.test(CSS), '样式与页面也不该残留');
});

ok('L10 退化步数填在标题行右侧的数字位（与其它小节一致）', () => {
  assert.ok(/id="jrDegCount" class="jr-num"/.test(HTML_SRC), '缺少 jrDegCount 数字位');
  assert.ok(/\$\('jrDegCount'\)\.textContent = `退化 \$\{list\.length\} 步`/.test(APP_SRC),
    '应把「退化 N 步」写进标题行');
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




console.log('\n== 单滚动区（用户口径：不要两个滑动区域） ==');


ok('L16 退化提示在正文里（不是在头部），且排在「旅程是怎么设计的」之前', () => {
  const bodyIdx = HTML_SRC.indexOf('id="jrBody"');
  const degIdx = HTML_SRC.indexOf('id="jrDegradedWrap"');
  const designIdx = HTML_SRC.indexOf('id="jrDesignSect"');
  assert.ok(bodyIdx > 0 && degIdx > bodyIdx, '退化块必须在 jrBody 内（现在还在头部）');
  assert.ok(degIdx < designIdx, '退化块应排在「旅程是怎么设计的」之前');
  // 头部里不能再有它
  const headStart = HTML_SRC.indexOf('class="jr-head"');
  assert.ok(headStart > 0 && (degIdx > HTML_SRC.indexOf('id="jrBody"')), '头部里不该再有退化块');
});


ok('L18 .jr-head 不再自己滚动（结构上只允许一个滚动区）', () => {
  const r = ruleOf('.jr-head');
  assert.ok(/overflow:\s*visible/.test(r), '.jr-head 应 overflow: visible，不该是第二个滚动区');
  assert.ok(!/overflow-y:\s*auto/.test(r), '.jr-head 不许再 overflow-y:auto');
  assert.ok(/flex:\s*none/.test(r), '.jr-head 应不收缩（内容已移出头部，不需要靠收缩腾空间）');
});

ok('L19 正文仍是唯一的滚动区', () => {
  const r = ruleOf('.jr-body');
  assert.ok(/overflow:\s*auto/.test(r), '.jr-body 必须可滚动');
  assert.ok(/min-height:\s*0/.test(r), '.jr-body 缺 min-height:0');
});

console.log('\n== 降级区块自身的可读性 ==');

ok('L6 展开后的各条退化之间有间距（不许糊成一团）', () => {
  // v2.28：退化内容现在挂在「旅程生成质量评估」这一节下（.jr-deg-body-only），
  // 不再是独立的 details 容器。
  const r = ruleOf('.jr-deg-body-only');
  assert.ok(/gap:/.test(r), '缺 gap，多类降级会粘在一起');
  assert.ok(/flex-direction:\s*column/.test(r), '应纵向排列');
});

ok('L7 每类退化的「只重试这一步」按钮不随文字压缩变形', () => {
  const r = ruleOf('.jr-deg-row .mini');
  assert.ok(/flex:\s*none/.test(r), '按钮不许被 flex 压缩');
});

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
