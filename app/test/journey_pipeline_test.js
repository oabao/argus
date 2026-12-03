// app/test/journey_pipeline_test.js —— 旅程优化 P0：确定性分层与解析恢复（D1~D8）
//
// 依据 docs/代码走读旅程优化设计方案.md §4.2/§4.3/§4.4/§5.1/§9.1
// 核心诉求：**模型失败时不能整份空白，要退化成按语义层次排列的确定性旅程**。
'use strict';
const assert = require('assert');
const path = require('path');

const APP = path.join(__dirname, '..');
const P = require(path.join(APP, 'src/engine/journeyPipeline'));

let pass = 0, fail = 0;
const ok = (name, fn) => {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
};

const H = (file, id, at) => ({ id, file, at: at || 1, lines: ['+x'], header: '@@ -0,0 +1,1 @@' });

console.log('== P0 确定性分层（D1）==');

ok('D1 分层顺序按语义层次，不是路径字典序', () => {
  const hunks = [
    H('z/docs/readme.md', 'a1'),
    H('z/tests/foo_test.cpp', 'a2'),
    H('z/src/storage/column_reader.cpp', 'a3'),
    H('z/src/api/handler.cpp', 'a4'),
    H('z/src/domain/logic.cpp', 'a5'),
    H('z/conf/app.yaml', 'a6')
  ];
  const out = P.deterministicOrder(hunks);
  const order = out.map(h => h.id);
  // 期望：api 在 storage 前，storage 在 config 前，config 在 test 前，test 在 docs 前
  const pos = (id) => order.indexOf(id);
  assert.ok(pos('a4') < pos('a3'), 'api 应排在 storage 前，实际 ' + JSON.stringify(order));
  assert.ok(pos('a3') < pos('a6'), 'storage 应排在 config 前');
  assert.ok(pos('a6') < pos('a2'), 'config 应排在 test 前');
  assert.ok(pos('a2') < pos('a1'), 'test 应排在 docs 前');
});

ok('D1b 目录字典序 ≠ 分层序（证明没退化成按路径排）', () => {
  const hunks = [H('a/test/x_test.js', 't1'), H('b/app/main.js', 'm1')];
  const lex = hunks.slice().sort((a, b) => a.file < b.file ? -1 : 1).map(h => h.id);
  const layered = P.deterministicOrder(hunks).map(h => h.id);
  assert.notDeepStrictEqual(layered, lex, '分层序与字典序相同，说明没实现分层');
  assert.deepStrictEqual(layered, ['m1', 't1'], '入口应排在测试前，实际 ' + JSON.stringify(layered));
});

ok('D1c 同层内保持稳定（同文件按行号，不同文件按路径）', () => {
  const hunks = [H('src/domain/b.cpp', 'b2', 10), H('src/domain/a.cpp', 'a1', 5), H('src/domain/b.cpp', 'b1', 3)];
  const out = P.deterministicOrder(hunks).map(h => h.id);
  assert.deepStrictEqual(out, ['a1', 'b1', 'b2'], '实际 ' + JSON.stringify(out));
});

console.log('\n== 7 级解析恢复（D2/D3/D4）==');

ok('D2-1 严格 JSON', () => {
  const r = P.recoverFiles('{"files":["a.js","b.js"]}', ['a.js', 'b.js', 'c.js']);
  assert.deepStrictEqual(r.order, ['a.js', 'b.js']);
  assert.strictEqual(r.level, 1);
});

ok('D2-2 裸字符串数组', () => {
  const r = P.recoverFiles('["a.js","b.js"]', ['a.js', 'b.js']);
  assert.deepStrictEqual(r.order, ['a.js', 'b.js']);
});

ok('D2-3 对象数组 [{"file":"..."}]', () => {
  const r = P.recoverFiles('[{"file":"a.js"},{"path":"b.js"}]', ['a.js', 'b.js']);
  assert.deepStrictEqual(r.order, ['a.js', 'b.js']);
});

ok('D2-4 代码围栏 + 前后废话能剥掉', () => {
  const raw = '好的，这是排序结果：\n```json\n{"files":["b.js","a.js"]}\n```\n以上。';
  const r = P.recoverFiles(raw, ['a.js', 'b.js']);
  assert.deepStrictEqual(r.order, ['b.js', 'a.js']);
});

ok('D2-5 截断的 JSON 能扫出已完成部分', () => {
  const raw = '{"files":["b.js","a.js","c.j';
  const r = P.recoverFiles(raw, ['a.js', 'b.js', 'c.js']);
  assert.deepStrictEqual(r.order, ['b.js', 'a.js']);
});

ok('D4 非法/不存在的路径被丢弃（白名单）', () => {
  const r = P.recoverFiles('{"files":["a.js","hack.sh","b.js"]}', ['a.js', 'b.js']);
  assert.deepStrictEqual(r.order, ['a.js', 'b.js']);
  assert.ok(!r.order.includes('hack.sh'));
});

ok('D3 模型给了部分顺序 → 保留其相对顺序，漏的按确定性顺序补到末尾', () => {
  const whitelist = ['z/domain/x.cpp', 'a/api/y.cpp', 'm/storage/z.cpp'];
  const r = P.recoverFiles('{"files":["m/storage/z.cpp","z/domain/x.cpp"]}', whitelist);
  assert.deepStrictEqual(r.order, ['m/storage/z.cpp', 'z/domain/x.cpp'], '模型顺序未保留');
  assert.deepStrictEqual(r.appended, ['a/api/y.cpp'], '漏项未按需求补入');
});

ok('D2-7 完全无法解析 → 返回空 order（交给确定性兜底）', () => {
  const r = P.recoverFiles('模型超时，没有任何输出', ['a.js']);
  assert.deepStrictEqual(r.order, []);
  assert.ok(r.level >= 6);
});

console.log('\n== 模块聚类与覆盖率（D5/D6）==');

ok('D5 没有模块时按目录自动分组，且不丢任何 hunk', () => {
  const hunks = [
    H('src/api/a.cpp', 'h1'), H('src/api/b.cpp', 'h2'),
    H('src/storage/c.cpp', 'h3'), H('tests/d_test.cpp', 'h4')
  ];
  const mods = P.autoCluster(hunks);
  const covered = new Set();
  for (const m of mods) for (const id of m.hunks) covered.add(id);
  assert.strictEqual(covered.size, hunks.length, '有 hunk 没被归入任何模块：' +
    hunks.filter(h => !covered.has(h.id)).map(h => h.file).join(','));
});

ok('D5b 模块数量有上限（不生成几百个模块）', () => {
  const hunks = [];
  for (let i = 0; i < 400; i++) hunks.push(H('src/d' + i + '/f.cpp', 'h' + i));
  const mods = P.autoCluster(hunks, { max: 30 });
  assert.ok(mods.length <= 30, '模块数 ' + mods.length + ' 超过上限 30');
});

ok('D6 未归类的改动必须显式存在（不能静默丢弃）', () => {
  const hunks = [H('src/api/a.cpp', 'h1')];
  // 模型给了个引用不存在 hunk 的模块
  const mods = P.validateModules(
    [{ id: 'm1', name: '假模块', hunks: ['nope'] }],
    hunks
  );
  const covered = new Set();
  for (const m of mods) for (const id of m.hunks) covered.add(id);
  assert.ok(covered.has('h1'), '真实 hunk h1 消失了');
  const un = mods.find(m => m.name && m.name.indexOf('未归类') >= 0);
  assert.ok(un, '缺少「未归类」组：' + JSON.stringify(mods.map(m => m.name)));
});

ok('D6b 模块引用的 hunk 必须真实存在（§9.1 结构校验）', () => {
  const hunks = [H('src/api/a.cpp', 'h1')];
  const mods = P.validateModules([{ id: 'm1', name: 'X', hunks: ['h1', 'hack'] }], hunks);
  const all = mods.flatMap(m => m.hunks);
  assert.ok(!all.includes('hack'), '非法 hunk 被保留');
});

console.log('\n== 阶段状态（D7/D8）==');

ok('D7 阶段状态含 status/attempts/source/reason', () => {
  const st = P.stageState({ status: 'fallback', attempts: 2, source: 'rule', reason: 'invalid-json' });
  assert.strictEqual(st.status, 'fallback');
  assert.strictEqual(st.attempts, 2);
  assert.strictEqual(st.source, 'rule');
  assert.strictEqual(st.reason, 'invalid-json');
  assert.ok(st.updatedAt, '缺少 updatedAt');
});

ok('D7b 非法 status 归一化到 pending（不产生未知状态）', () => {
  assert.strictEqual(P.stageState({ status: 'weird' }).status, 'pending');
});

ok('D8 创建流水线时每个阶段都有初始状态', () => {
  const p = P.createPipeline();
  const names = Object.keys(p.stages);
  assert.deepStrictEqual(names, ['parse', 'fileOrder', 'moduleCluster', 'knowledge',
    'mainChain', 'hunkOrder', 'nodeText', 'riskPath', 'coverage'], '阶段名不符：' + names.join(','));
  for (const n of names) assert.strictEqual(p.stages[n].status, 'pending');
});

ok('D8b 某阶段失败不改变其他阶段状态', () => {
  const p = P.createPipeline();
  p.markStage('knowledge', { status: 'failed', reason: 'timeout' });
  assert.strictEqual(p.stages.knowledge.status, 'failed');
  assert.strictEqual(p.stages.fileOrder.status, 'pending');
});

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
