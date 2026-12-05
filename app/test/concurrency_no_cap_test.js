// test/concurrency_no_cap_test.js —— v2.26 并行度不设业务上限（用户拍板）
//
// 背景：原来 CONCURRENCY_RANGE 把并发度锁死在 model[1,10] / agent[1,4] / score[1,10]，
// 前端输入框也有 max 属性。用户要求去掉上限——后续可能做分布式部署，单机"合理上限"是错的约束。
//
// 断言口径（写用户期望，不写实现）：
//   · 用户填 20 就该是 20（而不是被悄悄改成 10）
//   · 填 0/负数仍纠正为 1（0 路并发无意义）
//   · 填非数字回落默认，不抛异常（性能参数不该让评审失败）
'use strict';
const assert = require('assert');
const path = require('path');
const fs = require('fs');

const APP = path.join(__dirname, '..');
const llm = require(path.join(APP, 'src/engine/llm'));

let pass = 0, fail = 0;
const ok = (name, fn) => {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
};

console.log('== v2.26 并行度不设上限 ==');

const C = llm.clampConcurrency;

ok('C1 模型并发填 20 → 就是 20（不会被夹成 10）', () => {
  assert.strictEqual(C({ model: 20 }).model, 20);
});

ok('C2 Agent 并发填 8 → 就是 8（不会被夹成 4）', () => {
  assert.strictEqual(C({ agent: 8 }).agent, 8);
});

ok('C3 打分并发填 30 → 就是 30', () => {
  assert.strictEqual(C({ score: 30 }).score, 30);
});

ok('C4 填 0 / 负数 → 纠正为 1（0 路并发没有意义）', () => {
  assert.strictEqual(C({ model: 0 }).model, 1);
  assert.strictEqual(C({ agent: -5 }).agent, 1);
  assert.strictEqual(C({ score: -1 }).score, 1);
});

ok('C5 填非数字 / 空 → 回落默认值，不抛异常', () => {
  assert.deepStrictEqual(C({ model: 'abc', agent: '', score: null }), { model: 3, agent: 2, score: 4 });
  assert.deepStrictEqual(C({}), { model: 3, agent: 2, score: 4 });
  assert.deepStrictEqual(C(null), { model: 3, agent: 2, score: 4 });
});

ok('C6 溢出兜底：填 1e9 收敛到 1000（仅防进程被撑爆，不是业务上限）', () => {
  assert.strictEqual(C({ model: 1e9 }).model, 1000);
});

ok('C7 分布式场景：32 / 16 / 64 三个值原样保留', () => {
  assert.deepStrictEqual(C({ model: 32, agent: 16, score: 64 }), { model: 32, agent: 16, score: 64 });
});

// ---------- 前端不能留 max 属性（否则用户填不进去） ----------
ok('C8 三个并行度输入框都没有 max 属性（前端不许设隐含上限）', () => {
  const html = fs.readFileSync(path.join(APP, 'public/index.html'), 'utf8');
  for (const id of ['setConcModel', 'setConcAgent', 'setConcScore']) {
    const re = new RegExp('<input[^>]*id="' + id + '"[^>]*>');
    const m = re.exec(html);
    assert.ok(m, '找不到输入框 ' + id);
    assert.ok(!/\bmax=/.test(m[0]), id + ' 仍带 max 属性：' + m[0]);
  }
});

ok('C9 前端读写并行度时不再出现 Math.min(10 / Math.min(4 这类夹取', () => {
  const js = fs.readFileSync(path.join(APP, 'public/app.js'), 'utf8');
  // 只看与三个输入框相关的行
  const lines = js.split('\n').filter(l => /setConc(Model|Agent|Score)/.test(l));
  assert.ok(lines.length > 0, '没找到读写并行度的代码');
  for (const l of lines) {
    assert.ok(!/Math\.min\((10|4)\b/.test(l), '仍有硬夹取：' + l.trim());
  }
});

ok('C10 页面说明不再声称「1~10 / 1~4」这类假上限', () => {
  const html = fs.readFileSync(path.join(APP, 'public/index.html'), 'utf8');
  // 只检查并行度那一块（同时跑几个）
  const i = html.indexOf('同时跑几个');
  assert.ok(i > 0, '找不到并行度设置区');
  const block = html.slice(i, i + 2600);
  assert.ok(!/1~10/.test(block), '仍写着「1~10」');
  assert.ok(!/1~4，默认/.test(block), '仍写着「1~4」');
});

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
