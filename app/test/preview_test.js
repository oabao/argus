// test/preview_test.js —— v2.9.8 Markdown / HTML 预览渲染层
// node test/preview_test.js
'use strict';
const assert = require('assert');
const { previewKind, mdToHtml, mdDoc } = require('../public/preview.js');

let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + (e.message || e)); }
}

console.log('预览渲染测试（v2.9.8）');

ok('文件类型识别：md/html 可预览，其它不行', () => {
  assert.strictEqual(previewKind('docs/a.md'), 'md');
  assert.strictEqual(previewKind('README.MD'), 'md');
  assert.strictEqual(previewKind('x/y.markdown'), 'md');
  assert.strictEqual(previewKind('site/index.html'), 'html');
  assert.strictEqual(previewKind('a.htm'), 'html');
  assert.strictEqual(previewKind('a.js'), '');
  assert.strictEqual(previewKind('a.png'), '');
  assert.strictEqual(previewKind(''), '');
});

ok('Markdown：标题/列表/引用/代码/表格/链接/图片', () => {
  const h = mdToHtml([
    '# 标题',
    '',
    '**粗** 与 *斜* 与 `code`',
    '',
    '- 一',
    '- 二',
    '',
    '1. 甲',
    '',
    '> 引用',
    '',
    '```js',
    'const a = 1 < 2;',
    '```',
    '',
    '| a | b |',
    '|---|---|',
    '| 1 | 2 |',
    '',
    '看 [链接](https://x.y) 与 ![图](p.png)'
  ].join('\n'));
  assert.ok(h.includes('<h1>标题</h1>'));
  assert.ok(h.includes('<strong>粗</strong>') && h.includes('<em>斜</em>') && h.includes('<code>code</code>'));
  assert.ok(h.includes('<ul><li>一</li><li>二</li></ul>'));
  assert.ok(h.includes('<ol><li>甲</li></ol>'));
  assert.ok(h.includes('<blockquote>引用</blockquote>'));
  assert.ok(h.includes('const a = 1 &lt; 2;'), '代码里的 < 必须转义');
  assert.ok(h.includes('<table><thead><tr><th>a</th>'));
  assert.ok(h.includes('<a href="https://x.y"'), '链接应可点');
  assert.ok(h.includes('<img alt="图" src="p.png"'), '图片应渲染');
});

ok('Markdown：mermaid 代码块转成图容器', () => {
  const h = mdToHtml('```mermaid\ngraph TD\n  A-->B\n```');
  assert.ok(h.includes('<pre class="mermaid">graph TD'), '应保留源码交给 mermaid');
  assert.ok(!/graph TD[\s\S]*<\/code>/.test(h), 'mermaid 不应落进普通 code 块');
});

ok('Markdown：HTML 注入被转义（安全）', () => {
  const h = mdToHtml('<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>');
  assert.ok(!h.includes('<script>'), '不应保留未转义 script');
  assert.ok(h.includes('&lt;script&gt;'), '应转义成文本');
});

ok('mdDoc：含样式、mermaid 库与显式 run', () => {
  const doc = mdDoc('<p>x</p>');
  assert.ok(doc.startsWith('<!DOCTYPE html>'));
  assert.ok(doc.includes('<p>x</p>'));
  assert.ok(doc.includes('/vendor/mermaid.min.js'), '应引用内置 mermaid');
  assert.ok(doc.includes('mermaid.initialize') && doc.includes('mermaid.run'), '应显式渲染');
});

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
