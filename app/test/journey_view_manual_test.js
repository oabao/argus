// app/test/journey_view_manual_test.js —— 总览页必须读「人工顺序」，与抽屉一致（M1~M11）
//
// 用户报障（真实一致性 bug）：把抽屉里的走读顺序拖过之后，
//   抽屉按 journey.manual.order 排，总览页却只读 journey.order（AI 顺序），
//   同一个 MR 在总览与抽屉里显示**两条不同的走读路径**。
//
// 契约（与 app/public/app.js 的 jrApply 同一份口径）：
//   journey.manual.order 是 journey.order 的**合法排列**时 → 总览优先用它；
//   不合法（长度不符 / 有重复 / 掺了别的 id）→ **整体**回退 AI 顺序，不做「半用半不用」；
//   journey.manualHistory 是「恢复上一次」的历史栈，展示时永远不读。
//
// 断言口径：只写「用户能看到什么」（哪个模块排第几、从哪里开始读、界面会不会被告知
// 顺序是你调过的），不写实现细节。
'use strict';
const assert = require('assert');
const path = require('path');

const APP = path.join(__dirname, '..');
const V = require(path.join(APP, 'src/engine/journeyView'));

let pass = 0;
let fail = 0;
const ok = (name, fn) => {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
};

/* ---------- 造数：与 journey_view_test.js 同形状的真实产物 ---------- */
function node(id, file, m) {
  return { t: '第 ' + id + ' 处改动', why: '先看这里，因为后面依赖它', m, k: 'biz', f: file, at: '12' };
}

// AI 顺序：入口(e1) → 列读取扩展(d1,d2) → 列读取入口(e2) → 存储(s1,s2) → 配置(c1) → 测试(t1,t2) → 文档(x1)
const AI_ORDER = ['e1', 'd1', 'e2', 'd2', 's1', 's2', 'c1', 't1', 't2', 'x1'];

function baseJourney() {
  return {
    v: 1, at: '2026-12-03T10:00:00.000Z', mode: 'model', model: 'demo',
    order: AI_ORDER.slice(),
    nodes: {
      e1: node('e1', 'src/main.js', '读取入口'),
      e2: node('e2', 'src/cli.js', '读取入口'),
      d1: node('d1', 'src/domain/reader.js', '列读取扩展'),
      d2: node('d2', 'src/domain/reader.js', '列读取扩展'),
      s1: node('s1', 'src/storage/segment.cpp', '存储适配'),
      s2: node('s2', 'src/storage/segment.cpp', '存储适配'),
      c1: node('c1', 'conf/app.yaml', '配置项'),
      t1: node('t1', 'test/reader_test.js', '测试'),
      t2: node('t2', 'test/reader_test.js', '测试'),
      x1: node('x1', 'docs/README.md', '文档')
    },
    edges: {},
    modules: [
      { n: '读取入口', summary: '新增按段读取参数透传，保持旧调用方行为不变。' },
      { n: '列读取扩展', summary: '把整列读取改成按段读取，减少无效 IO。' },
      { n: '存储适配', summary: '把按段读取落到实际 IO 缓冲。' },
      { n: '配置项', summary: '新增段大小配置。' },
      { n: '测试', summary: '补测试覆盖读取边界。' },
      { n: '文档', summary: '补充走读说明。' }
    ],
    knowledge: [{ lv: '组件', t: 'ColumnReader', short: '列读取入口' }],
    stats: { hunks: 10, modules: 6, knowledge: 1, coversAll: true, patched: 0, degraded: null, note: '' }
  };
}

// 把「存储适配」的两处改动拖到最前（用户最常见的动作：先看底层 IO 怎么改的）
const MANUAL_STORAGE_FIRST = ['s1', 's2', ...AI_ORDER.filter(id => id !== 's1' && id !== 's2')];

const withManual = (order, extra) => Object.assign(baseJourney(), {
  manual: Object.assign({ order: order.slice(), at: '2026-12-03T11:30:00.000Z' }, extra || {})
});

// 阅读顺序里模块名 → 第几位
const readNoOf = (v, name) => {
  const m = v.reading.find(x => x.name === name);
  return m ? m.readNo : null;
};
const readNames = v => v.reading.map(m => m.name);

/* ============================================================ */
console.log('== M1 没有人工顺序时，用的是 AI 顺序 ==');
ok('M1 没有 manual 时 order 与产物一致，orderSource 告诉用户这是 AI 排的', () => {
  const v = V.buildView(baseJourney());
  assert.deepStrictEqual(v.order, AI_ORDER, '没有 manual 时 order 不应被改动');
  assert.strictEqual(v.orderSource, 'ai', '没有 manual 时 orderSource 应为 ai，实际：' + v.orderSource);
  assert.ok(/AI/.test(v.orderSourceText), '没有 manual 时界面文案应说明是 AI 顺序：' + v.orderSourceText);
});

ok('M1b 没有 manual 时不会凭空说「你调整过」（不能骗用户）', () => {
  const v = V.buildView(baseJourney());
  assert.ok(!/调整/.test(v.orderSourceText), '没有 manual 却提示用户调整过：' + v.orderSourceText);
});

/* ============================================================ */
console.log('\n== M2 有合法人工顺序时，总览用人工顺序（与抽屉一致）==');
ok('M2 拖过顺序后，总览的 order 就是用户拖出来的顺序', () => {
  const v = V.buildView(withManual(MANUAL_STORAGE_FIRST));
  assert.deepStrictEqual(v.order, MANUAL_STORAGE_FIRST,
    '总览没有采用人工顺序 —— 抽屉与总览会显示两条不同的走读路径');
  assert.strictEqual(v.orderSource, 'manual', 'orderSource 应为 manual，实际：' + v.orderSource);
  assert.strictEqual(v.orderSourceText, V.ORDER_SOURCE_TEXT.manual, '界面文案不对：' + v.orderSourceText);
});

ok('M2b 顺序来源要能说明时间（哪一次调整的），而不是只说「人工」', () => {
  const v = V.buildView(withManual(MANUAL_STORAGE_FIRST));
  assert.ok(v.manualAt && /2026-12-03/.test(v.manualAt), '缺少人工顺序的时间：' + v.manualAt);
});

ok('M2c 用户把存储拖到最前 → 「按顺序读这些模块」第一屏就是存储适配', () => {
  const v = V.buildView(withManual(MANUAL_STORAGE_FIRST));
  assert.strictEqual(readNames(v)[0], '存储适配',
    '人工顺序里存储的改动排在最前，总览却先读别的模块：' + readNames(v).join(' → '));
  assert.strictEqual(readNoOf(v, '存储适配'), 1, '存储适配的阅读序号不是 1：' + readNoOf(v, '存储适配'));
});

ok('M2d 推荐起点（「开始走读」按钮）跟着人工顺序走', () => {
  const ai = V.buildView(baseJourney());
  const manual = V.buildView(withManual(MANUAL_STORAGE_FIRST));
  assert.notStrictEqual(manual.start, ai.start, '人工顺序生效后起点没变（用户会从 AI 的第一处开始读）');
  const first = manual.reading[0];
  assert.strictEqual(manual.start, first.id, '「开始走读」的起点不是阅读顺序的第 1 位');
  assert.strictEqual(first.name, '存储适配', '人工顺序的第一处改动属于存储适配，起点却是：' + first.name);
  assert.strictEqual(first.readNo, 1, '起点不是第 1 位，界面会自相矛盾');
  assert.ok(manual.modules.some(m => m.id === manual.start), '起点在模块卡片列表里找不到（按钮点不动）');
});

ok('M2e 阅读序号连续（1..N），人工顺序下也不跳号、不重号', () => {
  const v = V.buildView(withManual(MANUAL_STORAGE_FIRST));
  const nos = v.reading.map(m => m.readNo);
  assert.deepStrictEqual(nos, nos.map((_, i) => i + 1), '阅读序号不连续：' + nos.join(','));
  assert.strictEqual(new Set(nos).size, nos.length, '阅读序号有重复：' + nos.join(','));
});

ok('M2f 顺序换了，但一个模块、一处改动都不能丢（内容不因排序而缺失）', () => {
  const ai = V.buildView(baseJourney());
  const manual = V.buildView(withManual(MANUAL_STORAGE_FIRST));
  assert.strictEqual(manual.total, ai.total, '人工顺序后总处数变了：' + manual.total);
  assert.strictEqual(manual.modules.length, ai.modules.length, '人工顺序后模块数变了');
  assert.deepStrictEqual(readNames(manual).slice().sort(), readNames(ai).slice().sort(),
    '人工顺序后模块集合变了（排序不能变成筛选）');
  assert.deepStrictEqual(manual.order.slice().sort(), ai.order.slice().sort(), '人工顺序后节点集合变了');
});

ok('M2g 界面拿到的 orderOf 与阅读序号是同一份（导航与卡片不会各说一套）', () => {
  const v = V.buildView(withManual(MANUAL_STORAGE_FIRST));
  for (const m of v.reading) {
    assert.strictEqual(v.orderOf[m.id], m.readNo,
      '模块「' + m.name + '」导航序号 ' + v.orderOf[m.id] + ' 与卡片序号 ' + m.readNo + ' 不一致');
  }
});

/* ============================================================ */
console.log('\n== M3 不合法的自定义顺序：整体回退，不半用半不用 ==');
ok('M3 长度少了（用户只拖了一部分，产物被截断）→ 回退 AI 顺序', () => {
  const v = V.buildView(withManual(MANUAL_STORAGE_FIRST.slice(0, -1)));
  assert.deepStrictEqual(v.order, AI_ORDER, '长度不符时却采用了人工顺序（会丢一处改动）');
  assert.strictEqual(v.orderSource, 'ai', '长度不符时 orderSource 应为 ai');
});

ok('M3b 长度多了（掺了不属于本旅程的 id）→ 回退 AI 顺序', () => {
  const v = V.buildView(withManual(MANUAL_STORAGE_FIRST.concat(['ghost'])));
  assert.deepStrictEqual(v.order, AI_ORDER, '掺了外部 id 却采用了人工顺序');
  assert.strictEqual(v.orderSource, 'ai', '掺了外部 id 时 orderSource 应为 ai');
});

ok('M3c 同一长度但换成了另一批 id → 回退 AI 顺序（长度相同不等于同一批节点）', () => {
  // 10 个 id、无重复、长度与 AI 顺序一致，但全部是别的节点 —— 只看长度的实现会照单全收
  const alien = AI_ORDER.map((_, i) => 'z' + i);
  const v = V.buildView(withManual(alien));
  assert.deepStrictEqual(v.order, AI_ORDER, '把另一批 id 的顺序当成本旅程的顺序了（节点会渲染成空）');
  assert.strictEqual(v.orderSource, 'ai', '集合不同时 orderSource 应为 ai');
});

ok('M3d 有重复 id → 回退 AI 顺序（重复=某个节点被挤掉了）', () => {
  const dup = MANUAL_STORAGE_FIRST.slice();
  dup[1] = dup[0];                                  // s2 被 s1 顶掉
  const v = V.buildView(withManual(dup));
  assert.deepStrictEqual(v.order, AI_ORDER, '有重复 id 却采用了人工顺序');
  assert.strictEqual(v.orderSource, 'ai', '有重复 id 时 orderSource 应为 ai');
});

ok('M3e manual 结构损坏（order 不是数组 / manual 是 null）→ 回退 AI 顺序，不抛异常', () => {
  for (const bad of [{ order: 's1,s2' }, { order: [] }, { order: null }, null, {}]) {
    const j = baseJourney();
    j.manual = bad;
    const v = V.buildView(j);
    assert.strictEqual(v.ok, true, '坏 manual 让整页失败了：' + JSON.stringify(bad));
    assert.deepStrictEqual(v.order, AI_ORDER, '坏 manual 被误用了：' + JSON.stringify(bad));
    assert.strictEqual(v.orderSource, 'ai', '坏 manual 时 orderSource 应为 ai：' + JSON.stringify(bad));
  }
});

/* ============================================================ */
console.log('\n== M4 合法排列的各种形态都要能吃 ==');
ok('M4 同一批 id 的任意排列都采用（含完全倒序、只交换两项）', () => {
  const reversed = AI_ORDER.slice().reverse();
  const swapped = AI_ORDER.slice();
  [swapped[0], swapped[9]] = [swapped[9], swapped[0]];
  for (const cand of [reversed, swapped]) {
    const v = V.buildView(withManual(cand));
    assert.deepStrictEqual(v.order, cand, '合法排列没有被采用：' + cand.join(','));
    assert.strictEqual(v.orderSource, 'manual', '合法排列却标成 ai 顺序');
  }
});

ok('M4b 「手工顺序与 AI 顺序恰好一样」也算合法（不是没生效，而是用户拖回了原样）', () => {
  const v = V.buildView(withManual(AI_ORDER.slice()));
  assert.deepStrictEqual(v.order, AI_ORDER);
  assert.strictEqual(v.orderSource, 'manual', '用户已保存过人工顺序，界面应仍说「你调整过的顺序」');
});

ok('M4c 数字 id（产物里 id 可能是数字）也能比较，不被类型差异判成不合法', () => {
  const nodes = { 1: node('1', 'src/a.js', '甲模块'), 2: node('2', 'src/b.js', '乙模块') };
  const j = {
    order: [1, 2], nodes,
    modules: [{ n: '甲模块', summary: '甲的改动。' }, { n: '乙模块', summary: '乙的改动。' }],
    stats: { hunks: 2 }
  };
  j.manual = { order: [2, 1], at: '2026-12-03T12:00:00.000Z' };
  const v = V.buildView(j);
  assert.deepStrictEqual(v.order, ['2', '1'], '数字 id 的人工顺序没被采用：' + JSON.stringify(v.order));
  assert.strictEqual(v.orderSource, 'manual', '数字 id 被误判成不合法');
});

/* ============================================================ */
console.log('\n== M5 manualHistory 只用于「恢复上一次」，展示时绝不使用 ==');
ok('M5 没有 manual、只有 manualHistory 时，不得用历史栈里的顺序渲染', () => {
  const j = baseJourney();
  j.manualHistory = [{ order: MANUAL_STORAGE_FIRST.slice(), at: '2026-12-03T11:00:00.000Z' }];
  const v = V.buildView(j);
  assert.deepStrictEqual(v.order, AI_ORDER, '把「历史里的上一次顺序」当成当前顺序了（用户点恢复会看到鬼影）');
  assert.strictEqual(v.orderSource, 'ai', '没有 manual 时 orderSource 应为 ai');
});

ok('M5b 有 manual 又有 manualHistory 时，只认 manual（当前生效的那一份）', () => {
  const other = AI_ORDER.slice().reverse();
  const j = withManual(MANUAL_STORAGE_FIRST);
  j.manualHistory = [{ order: other, at: '2026-12-03T10:30:00.000Z' }];
  const v = V.buildView(j);
  assert.deepStrictEqual(v.order, MANUAL_STORAGE_FIRST, '用的不是当前 manual，而是历史里的顺序');
});

/* ============================================================ */
console.log('\n== M6 与既有口径不冲突（抽屉同款判据 + 未归类垫底）==');
ok('M6 未归类即使在人工顺序里被拖到最前，阅读顺序里仍然垫底（它不是业务模块）', () => {
  const j = withManual(['x1', 'z1', ...AI_ORDER.filter(id => id !== 'x1')]);
  j.order = AI_ORDER.concat(['z1']);                 // 未归类节点必须在 order 里才合法
  j.nodes.z1 = { t: '', m: '未归类', k: 'biz', f: '' };
  j.manual.order = ['z1', 'x1', ...AI_ORDER.filter(id => id !== 'x1')];
  const v = V.buildView(j);
  assert.strictEqual(v.orderSource, 'manual');
  const last = v.reading[v.reading.length - 1];
  assert.strictEqual(last.name, '未归类', '未归类被排到了中间：' + readNames(v).join(' → '));
});

ok('M6b 人工顺序不改变「依赖推断」主链路的口径（拖顺序 ≠ 改依赖关系）', () => {
  const ai = V.buildView(baseJourney());
  const manual = V.buildView(withManual(MANUAL_STORAGE_FIRST));
  assert.deepStrictEqual(manual.chain.core.map(x => x.name), ai.chain.core.map(x => x.name),
    '主链路顺序被人工顺序改写了 —— 链路表达的是「谁是谁的输入」，不是阅读偏好');
  assert.ok(manual.chain.core.every(c => c.inferred === true), '主链路丢了「推断」标注');
});

/* ============================================================ */
console.log('\n== M7 空态也要带顺序来源字段（前端不用写两套读法）==');
ok('M7 没有旅程时 orderSource 存在且为 ai，不抛异常', () => {
  for (const j of [null, {}, { order: [] }]) {
    const v = V.buildView(j);
    assert.strictEqual(v.empty, true);
    assert.deepStrictEqual(v.order, []);
    assert.strictEqual(v.orderSource, 'ai', '空态 orderSource 应为 ai');
    assert.ok(v.orderSourceText && v.orderSourceText.length >= 2, '空态缺少顺序文案');
  }
});

/* ============================================================ */
console.log('\n== M8 判据本身（纯函数直测：抽屉同款契约）==');
ok('M8 validManualOrder 只接受「同一批 id 的排列」', () => {
  const base = AI_ORDER.slice();
  assert.deepStrictEqual(V.validManualOrder({ manual: { order: MANUAL_STORAGE_FIRST } }, base), MANUAL_STORAGE_FIRST);
  assert.strictEqual(V.validManualOrder({ manual: { order: MANUAL_STORAGE_FIRST.slice(1) } }, base), null);
  assert.strictEqual(V.validManualOrder({ manual: { order: base.concat(['x']) } }, base), null);
  assert.strictEqual(V.validManualOrder({}, base), null);
  assert.strictEqual(V.validManualOrder({ manual: { order: base } }, []), null);
});

// v2.30.3：模块的「来源」必须透传 —— 按目录归集的兜底模块不能标成「模型划分」。
// 这是 buildModule 重建对象时挑字段挑漏的老毛病（v2.29 的 attention 也是这么丢的）。
ok('M9 兜底模块的 source/auto 透传到 view（不能谎称「模型划分」）', () => {
  const j = {
    order: ['a', 'b'],
    nodes: { a: { t: 'x', m: 'fe', f: 'fe/src/A.java' }, b: { t: 'y', m: 'fe', f: 'fe/src/B.java' } },
    modules: [
      { n: 'fe', source: 'rule', auto: true, hunks: ['a', 'b'], summary: 'fe：按目录归集的 2 处改动。' },
      { n: '语义模块', source: 'model', hunks: [], summary: '模型给的。' }
    ],
    edges: {}, knowledge: [], stats: {}
  };
  const v = V.buildView(j, {}, {});
  const fe = (v.modules || []).find(m => m.name === 'fe');
  assert.ok(fe, '兜底模块 fe 应该在 view.modules 里');
  assert.strictEqual(fe.source, 'rule', '兜底模块的来源必须是 rule（界面才会显示「按目录聚合」）');
  assert.strictEqual(fe.auto, true, '兜底模块必须带 auto 标记');
});

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
