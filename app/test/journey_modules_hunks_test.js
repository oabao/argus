// test/journey_modules_hunks_test.js —— 模块必须带 hunks（归属关系）
//
// 背景（starrocks 65 处真实 agent 旅程暴露）：
// journeyPipeline.js 用 `m.hunks` 统计 covered / completeness / hunkCoverage / uncategorized，
// 但 normalizeModules 只产出 {n, summary}，于是**所有覆盖率指标恒为 0、未归类恒为 100%**。
// 用户看到「覆盖率 0%」，会以为旅程什么都没覆盖 —— 实际上 65 个节点全都有模块归属。
'use strict';
const assert = require('assert');
const path = require('path');
const APP = path.join(__dirname, '..');
const J = require(path.join(APP, 'src/engine/journey.js'));

let pass = 0, fail = 0;
const ok = (n, fn) => {
  try { fn(); pass++; console.log('  ✓ ' + n); }
  catch (e) { fail++; console.log('  ✗ ' + n + '\n      ' + (e.message || e)); }
};

console.log('== 模块归属（hunks）==');

ok('M1 normalizeModules 回填每个模块的 hunks', () => {
  const nodes = { a: { m: '模块甲' }, b: { m: '模块甲' }, c: { m: '模块乙' } };
  const mods = J.normalizeModules([{ n: '模块甲', summary: 's' }, { n: '模块乙', summary: 't' }], nodes);
  const a = mods.find(x => x.n === '模块甲');
  assert.ok(a, '缺少模块甲');
  assert.deepStrictEqual((a.hunks || []).sort(), ['a', 'b'], '模块甲应含 a、b');
  const b = mods.find(x => x.n === '模块乙');
  assert.deepStrictEqual((b.hunks || []).sort(), ['c'], '模块乙应含 c');
});

ok('M2 没有节点归属的模块不伪造 hunks', () => {
  const mods = J.normalizeModules([{ n: '空模块', summary: 's' }], { a: { m: '别的' } });
  const m = mods.find(x => x.n === '空模块');
  assert.deepStrictEqual(m.hunks || [], [], '不该凭空塞节点');
});

ok('M3 节点 m 为空/未归类时不计入任何模块', () => {
  const nodes = { a: { m: '' }, b: { m: '未归类' }, c: { m: '真模块' } };
  const mods = J.normalizeModules([{ n: '真模块', summary: 's' }], nodes);
  const m = mods.find(x => x.n === '真模块');
  assert.deepStrictEqual((m.hunks || []).sort(), ['c'], '只应包含真正写了该模块名的节点');
});

ok('M4 覆盖率能算出来（不再恒为 0）', () => {
  // 复刻真实场景：11 个模块 + 65 个节点，每个节点都写了模块名
  const nodes = {}; const mods = [];
  for (let i = 0; i < 11; i++) mods.push({ n: '模块' + i, summary: 's' });
  for (let i = 0; i < 65; i++) nodes['h' + i] = { m: '模块' + (i % 11) };
  const out = J.normalizeModules(mods, nodes);
  const covered = new Set();
  for (const m of out) (m.hunks || []).forEach(id => covered.add(String(id)));
  assert.strictEqual(covered.size, 65, '应全部覆盖，实际 ' + covered.size);
});

ok('M5 normalizeJourney 产出的模块同样带 hunks', () => {
  const nodes = { a: { t: 'x', m: 'M1' }, b: { t: 'y', m: 'M1' } };
  const hunks = [{ id: 'a', file: 'f.js' }, { id: 'b', file: 'f.js' }];
  const j = J.normalizeJourney(
    { order: ['a', 'b'], nodes, modules: [{ n: 'M1', summary: 's' }], knowledge: [] },
    hunks, { mode: 'agent', model: 'x' });
  const m = (j.modules || []).find(x => x.n === 'M1');
  assert.ok(m, '缺少 M1');
  assert.deepStrictEqual((m.hunks || []).sort(), ['a', 'b']);
});


console.log('== 模块覆盖率低要如实降级 ==');

ok('M6 moduleCluster=partial 也算降级（不能只要有模块就报 success）', () => {
  const stages = { moduleCluster: { status: 'partial' } };
  const kinds = J.degradedKindsOf(stages, { order: [], nodes: {}, stats: {} });
  assert.ok(kinds.includes('module-fallback'),
    '模型只给部分节点落模块时必须报 module-fallback，实际 ' + JSON.stringify(kinds));
});

ok('M7 moduleCluster=success 不误报降级', () => {
  const stages = { moduleCluster: { status: 'success' } };
  const kinds = J.degradedKindsOf(stages, { order: [], nodes: {}, stats: {} });
  assert.ok(!kinds.includes('module-fallback'), '不该误报，实际 ' + JSON.stringify(kinds));
});


ok('M8 目录兜底键（fe/be/test）不算模型模块，不参与「空模块」计数', () => {
  // 这条守的是判据口径：fe/be/docs/test 是规则补的，不该被当成模型模块来算空
  const J2 = require('fs').readFileSync(require('path').join(APP, 'src/engine/journey.js'), 'utf8');
  assert.ok(/dirKeyOf\(mn\) === mn/.test(J2), '判据里应有「目录键不算模型模块」的排除');
  assert.ok(/emptyMods/.test(J2), '应有模块侧空模块计数');
  assert.ok(/lowModFill/.test(J2), '应有两个方向的判据');
});

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
