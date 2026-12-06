// test/card_scroll_test.js —— 说明卡只有一个滚动区
//
// 用户报（截图）：追问之后有遮盖问题 —— 说明区一个滚动条、追问区又一个，
// 追问一长就把下方「引用AI 说明 / 查看详细流程图 / 评论此改动 / 仅生成此文件」挤出可视区，
// 按钮被切掉一半。
//
// 根因：.card-body 与 .card-thread 各自 overflow:auto（thread 还有 max-height:200px），
// 同一张卡里出现两个滚动区，互相挤压。
//
// 守的是结构契约：card-main → .card-scroll（唯一滚动）→ body + thread（都不滚）；
// 头部与 .card-actions 仍固定（v2.9.4 的原始意图：拖拽手柄与关闭按钮不能被滚走）。
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const APP = path.join(__dirname, '..');
const CSS = fs.readFileSync(path.join(APP, 'public/styles.css'), 'utf8');
const HTML = fs.readFileSync(path.join(APP, 'public/index.html'), 'utf8');

let pass = 0, fail = 0;
const ok = (n, fn) => {
  try { fn(); pass++; console.log('  ✓ ' + n); }
  catch (e) { fail++; console.log('  ✗ ' + n + '\n      ' + (e.message || e)); }
};
// 取包含某选择器的规则块（样式里用了组合选择器，如 "#card .card-scroll, .card-sel .card-scroll {…}"，
// 精确匹配 "sel {" 会找不到 —— 这里按「选择器列表里含该串」来定位）。
const ruleOf = (sel) => {
  const re = new RegExp('(^|\\n)\\s*([^{}]*' + sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[^{}]*)\\{', 'm');
  const m = re.exec(CSS);
  assert.ok(m, '找不到含该选择器的规则：' + sel);
  const start = m.index + m[0].length;
  const j = CSS.indexOf('}', start);
  return CSS.slice(start, j).replace(/\/\*[\s\S]*?\*\//g, '');
};

console.log('== 结构：一个滚动容器 ==');

ok('S1 说明与追问被包进同一个 .card-scroll', () => {
  assert.ok(/<div class="card-scroll">/.test(HTML), '缺少 .card-scroll 容器');
  const i = HTML.indexOf('<div class="card-scroll">');
  const j = HTML.indexOf('class="card-actions"', i);
  const seg = HTML.slice(i, j);
  assert.ok(/id="cardBody"/.test(seg), 'cardBody 应在 card-scroll 内');
  assert.ok(/id="cardThread"/.test(seg), 'cardThread 应在 card-scroll 内');
});

ok('S2 .card-actions 在 card-scroll 之外（按钮不能被滚走）', () => {
  const i = HTML.indexOf('<div class="card-scroll">');
  const closeIdx = HTML.indexOf('</div>\n  <div class="card-actions">', i);
  assert.ok(closeIdx > i, '.card-scroll 应在 .card-actions 之前闭合');
});

console.log('\n== 样式：只有一个 overflow:auto ==');

ok('S3 .card-scroll 是唯一的滚动区', () => {
  const r = ruleOf('#card .card-scroll');
  assert.ok(/overflow:\s*auto/.test(r), '.card-scroll 必须可滚动');
  assert.ok(/min-height:\s*0/.test(r), '.card-scroll 缺 min-height:0');
});

ok('S4 .card-body 不再自己滚', () => {
  const r = ruleOf('#card .card-body');
  assert.ok(/overflow:\s*visible/.test(r), '.card-body 不该再 overflow:auto（会出现第二个滚动条）');
});

ok('S5 .card-thread 不再有 max-height 与独立滚动', () => {
  // 精确取基类规则（.card-thread { … } 独立成行），避免匹配到
  // 「#card .card-scroll .card-thread { … }」这类后代选择器
  const bi = CSS.indexOf('\n.card-thread {');
  assert.ok(bi >= 0, '找不到 .card-thread 基类规则');
  const base = CSS.slice(bi, CSS.indexOf('}', bi) + 1).replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(!/max-height:\s*200px/.test(base), '.card-thread 不该再有 200px 限高');
  assert.ok(!/overflow:\s*auto/.test(base), '.card-thread 不该再自己滚');
  const scoped = ruleOf('#card .card-scroll .card-thread');
  assert.ok(/overflow:\s*visible/.test(scoped), 'scroll 内的 thread 必须 overflow:visible');
  assert.ok(/max-height:\s*none/.test(scoped), 'scroll 内的 thread 必须 max-height:none');
});

ok('S6 放大态同样只有一层滚动', () => {
  const r = ruleOf('#card.expanded .card-scroll');
  assert.ok(/overflow:\s*auto/.test(r), '放大态 .card-scroll 仍应是滚动区');
  const t = ruleOf('#card.expanded .card-thread');
  assert.ok(/overflow:\s*visible/.test(t), '放大态 thread 不该自己滚');
});

ok('S7 头部仍固定（v2.9.4：拖拽手柄与关闭按钮不能被滚走）', () => {
  assert.ok(/#card \{ display: flex; flex-direction: column; overflow: hidden;/.test(CSS),
    '#card 应保持 overflow:hidden 的 flex 列布局');
});

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
