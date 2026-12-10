// test/finding_states_test.js —— 检查侧「这条结论是怎么来的」四态（规范 §3.5 + 第四章）
//
// 要防的错误只有一个：**把「复用了上次的结论」显示成「本轮检查过，没问题」**。
// 四态必须分开说，缺一不可（`docs/任务状态管理规范.md` §1.4）：
//   本轮重新检查（fresh） / 内容未变复用（reused-unchanged） /
//   未发现依赖变化暂复用（reused-no-dependency） / 尚未重新验证（pending）
//
// failed 和 degraded 记录实际的检查结果。失败后的旧发现仍可查看，补缺失时两种状态都要重试。
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const APP = path.join(__dirname, '..');
const ROOT = path.join(APP, '..');
const read = (p) => fs.readFileSync(path.join(APP, p), 'utf8');

let passed = 0, failed = 0;
function ok(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
}

const UI = read('public/app.js');
const API = read('src/http/api.js');
const DET = read('src/engine/detector.js');
const EXPL = read('src/engine/explainer.js');

// 四种来源和两种扩展结果共用前端文案表。
const STATES = ['fresh', 'reused-unchanged', 'reused-no-dependency', 'pending', 'failed', 'degraded'];

console.log('== 检查侧结论来源四态（不许合并成一个布尔）==');

ok('S1 前端分别显示四种来源和失败、降级结果', () => {
  const m = /const FSTATE_LABEL = \{([\s\S]*?)\}/.exec(UI);
  assert.ok(m, 'app.js 里应有 FSTATE_LABEL 文案表');
  const table = m[1];
  const want = {
    fresh: '本次重新检查',
    'reused-unchanged': '内容未变复用',
    'reused-no-dependency': '未发现依赖变化暂复用',
    pending: '尚未重新验证',
    failed: '检查失败',
    degraded: '已降级为模型直连'
  };
  for (const [k, label] of Object.entries(want)) {
    const re = new RegExp(`'?${k}'?\\s*:\\s*'([^']+)'`);
    const hit = re.exec(table);
    assert.ok(hit, `文案表缺 ${k}`);
    assert.strictEqual(hit[1], label, `${k} 的文案必须与规范一致（现在写的是「${hit[1]}」）`);
  }
});

ok('S2 每种状态都有悬停说明', () => {
  const m = /const FSTATE_TIP = \{([\s\S]*?)\}/.exec(UI);
  assert.ok(m, 'app.js 里应有 FSTATE_TIP 提示表');
  for (const k of STATES) {
    assert.ok(new RegExp(`'?${k}'?\\s*:`).test(m[1]), `提示表缺 ${k}`);
  }
});

ok('S3 检查成功跑完的锚点才写 fresh（失败不许冒充本轮结论）', () => {
  assert.ok(/for \(const id of checkedIds\) findingStates\[id\].*'fresh'/.test(DET),
    '只有返回有效结论的批次才能写 fresh');
  assert.ok(/clearStale: checkedIds/.test(DET), '失败批次保留过时标记');
  assert.ok(/fileFindings\s*\?\s*null|fileFindings = null|let fileFindings = null/.test(DET),
    '文件级失败必须能把结果置空 —— 否则失败也会被标成本轮检查过');
});

ok('S4 复用旧结论时必须标「复用」，且区分「内容没变」与「引用扫描没发现依赖变化」', () => {
  assert.ok(API.includes("'reused-unchanged'"), 'api.js 要能写 reused-unchanged');
  assert.ok(API.includes("'reused-no-dependency'"), 'api.js 要能写 reused-no-dependency');
  // 两者的判据不能是同一个变量，否则等于合并成一态
  assert.ok(/inconclusive/.test(API), '「未发现依赖变化暂复用」要能表达「判不出来」的场景（inconclusive）');
});

ok('S5 尚未重新验证（pending）必须写出来，不能默认当成没问题', () => {
  assert.ok(API.includes("'pending'"), 'api.js 要能写 pending');
});

ok('S6 四态落在 store.findingStates 上并被接口带出（前端才拿得到）', () => {
  assert.ok(/findingStates/.test(EXPL), '产物契约要接受 findingStates（mergeSave）');
  const hits = (API.match(/findingStates:\s*store\.findingStates/g) || []).length;
  assert.ok(hits >= 1, '接口要如实把 findingStates 带给前端（否则前端只能猜）');
});

ok('S7 补缺失只重试 pending、failed、degraded 和没有检查记录的锚点', () => {
  const { retryHunkIds } = require('../public/retry-scope');
  const files = [{ path: 'a.js', hunks: [...STATES, 'unknown'].map(id => ({ id })) }];
  const store = { findingStates: Object.fromEntries(STATES.map(s => [s, s])) };
  assert.deepStrictEqual(retryHunkIds(files, store, 'findings'), ['pending', 'failed', 'degraded', 'unknown']);
  assert.ok(/FSTATE_LABEL\[/.test(UI), '前端要按状态取值取文案：FSTATE_LABEL[...]');
});

ok('S8 四态文案与设计文档一一对应（文档与代码不许悄悄漂移）', () => {
  // 四态的出处是《增量重生成与并行度设计》§1.4（规范 §3.5 引用它作为验收口径）；
  // 规范本身只定义复核三态（refuted / need_confirm / confirmed），两者语义不得混用。
  const design = fs.readFileSync(path.join(ROOT, 'docs/design/增量重生成与并行度设计.md'), 'utf8');
  for (const t of ['本轮重新检查', '内容未变复用', '未发现依赖变化暂复用', '尚未重新验证']) {
    assert.ok(design.includes(t), '设计文档里缺来源四态文案：' + t);
  }
  const spec = fs.readFileSync(path.join(ROOT, 'docs/design/说明与检查角色分工规范.md'), 'utf8');
  // 规范 §3.5 的复核三态与说明侧 certainty 三值必须同时存在且不共用字段名（契约 §4.4）
  for (const t of ['refuted', 'need_confirm', 'confirmed']) {
    assert.ok(spec.includes(t), '规范 §3.5 复核三态缺 ' + t);
  }
  assert.ok(/certainty/.test(spec) && /findingStatus|confirmed \| needs_confirmation/.test(fs.readFileSync(
    path.join(ROOT, 'docs/design/AI协作契约.md'), 'utf8')), '说明的 certainty 与检查的 findingStatus 不得复用同名字段');
});

console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
