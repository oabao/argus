// test/explainpick_gate_test.js —— v2.25 说明择优的硬门槛（契约 §3.4）
//
// 为什么要有这组用例：
// 2026-12-05 的真实事故里，agent 版说明有 5 条断言被证实、1 条被推翻（refuted），
// 旧算法 score = support - counter = 4 分；而「什么都没查、只说不知道」的模型版
// 是 need_confirm、0 支持 0 反例 = 0 分。旧 pickBest 直接比分数，结果……两者都按分数，
// 但因为 refuted 的候选在某些数据下拿不到高分，导致"写得越具体越吃亏"。
// 本用例锁定新口径：
//   ① refuted 不是"0 分"，是**硬门槛不通过**（不能当最终说明）；
//   ② 全部候选都被推翻时，取错误最少的一份，并且 **gatePassed=false**（如实标注）；
//   ③ 有候选过硬门槛时，**永远优先于**不过门槛的候选，哪怕后者 support 更多。
'use strict';
const assert = require('assert');
const path = require('path');

const APP = path.join(__dirname, '..');
const E = require(path.join(APP, 'src/engine/explainpick'));

let passed = 0, failed = 0;
function ok(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
}

console.log('== v2.25 说明择优硬门槛（契约 §3.4）==');

// ---------- gateOf：单份候选是否合格 ----------
ok('G1 输出不是合法 JSON → 不过门槛（不能猜分数）', () => {
  const g = E.gateOf({ ok: false, score: 0 });
  assert.strictEqual(g.pass, false);
  assert.ok(/JSON/.test(g.why), '原因里应提到 JSON：' + g.why);
});

ok('G2 status=refuted → 不过门槛，且原因写明"存在被推翻的断言"', () => {
  const g = E.gateOf({ ok: true, status: 'refuted', support: 5, counter: 1, score: 4 });
  assert.strictEqual(g.pass, false);
  assert.strictEqual(g.why, E.HARD_GATE_WHY.refuted);
});

ok('G3 confirmed 且有支持证据 → 过门槛', () => {
  const g = E.gateOf({ ok: true, status: 'confirmed', support: 3, counter: 0, score: 3 });
  assert.strictEqual(g.pass, true);
  assert.strictEqual(g.why, '');
});

ok('G4 need_confirm（审查方也不确定）→ 不淘汰，但不算"有问题"', () => {
  const g = E.gateOf({ ok: true, status: 'need_confirm', support: 0, counter: 0, score: 0 });
  assert.strictEqual(g.pass, true);
});

ok('G5 一条证据都没有、也没被判 need_confirm → 空转，不过门槛', () => {
  const g = E.gateOf({ ok: true, status: 'confirmed', support: 0, counter: 0, score: 0 });
  assert.strictEqual(g.pass, false);
  assert.strictEqual(g.why, E.HARD_GATE_WHY.nocountercheck);
});

// ---------- rankCandidates：排序口径 ----------
ok('G6 过硬门槛的候选永远排在不过门槛的前面（即使后者 support 更多）', () => {
  const ranked = E.rankCandidates([
    { id: 'weak', ok: true, status: 'refuted', support: 9, counter: 1, score: 8 },
    { id: 'clean', ok: true, status: 'confirmed', support: 1, counter: 0, score: 1 }
  ]);
  assert.strictEqual(ranked[0].id, 'clean', '过硬门槛的应排第一');
  assert.strictEqual(ranked[1].id, 'weak');
});

ok('G7 都过硬门槛时，证据覆盖率高的优先', () => {
  const ranked = E.rankCandidates([
    { id: 'few', ok: true, status: 'confirmed', support: 1, counter: 0, score: 1 },
    { id: 'many', ok: true, status: 'confirmed', support: 5, counter: 0, score: 5 }
  ]);
  assert.strictEqual(ranked[0].id, 'many');
});

ok('G8 支持数相同，被推翻少的优先', () => {
  const ranked = E.rankCandidates([
    { id: 'dirty', ok: true, status: 'confirmed', support: 3, counter: 2, score: 1 },
    { id: 'clean', ok: true, status: 'confirmed', support: 3, counter: 0, score: 3 }
  ]);
  assert.strictEqual(ranked[0].id, 'clean');
});

ok('G9 完全同分时按生成器顺序取先（不因排序打乱确定性）', () => {
  const ranked = E.rankCandidates([
    { id: 'first', ok: true, status: 'confirmed', support: 2, counter: 0, score: 2 },
    { id: 'second', ok: true, status: 'confirmed', support: 2, counter: 0, score: 2 }
  ]);
  assert.strictEqual(ranked[0].id, 'first');
});

ok('G10 rankCandidates 不修改入参数组', () => {
  const input = [
    { id: 'a', ok: true, status: 'refuted', support: 1, counter: 1, score: 0 },
    { id: 'b', ok: true, status: 'confirmed', support: 1, counter: 0, score: 1 }
  ];
  const snapshot = JSON.parse(JSON.stringify(input));
  E.rankCandidates(input);
  assert.deepStrictEqual(input, snapshot, '入参不应被就地修改');
});

// ---------- pickByGate：最终引用哪一份 ----------
ok('G11 有候选过硬门槛 → 采用它，并如实给出淘汰原因', () => {
  const r = E.pickByGate([
    { id: 'main-model', ok: true, status: 'need_confirm', support: 0, counter: 0, score: 0 },
    { id: 'main-agent', ok: true, status: 'refuted', support: 5, counter: 1, score: 4 }
  ]);
  assert.strictEqual(r.id, 'main-model', '应选过硬门槛的那份');
  assert.strictEqual(r.gatePassed, true);
  assert.strictEqual(r.rejected.length, 1);
  assert.strictEqual(r.rejected[0].id, 'main-agent');
  assert.strictEqual(r.rejected[0].why, E.HARD_GATE_WHY.refuted);
});

ok('G12 全部候选都被推翻 → 取错误最少的，且 gatePassed=false（不许装作没问题）', () => {
  const r = E.pickByGate([
    { id: 'bad', ok: true, status: 'refuted', support: 1, counter: 3, score: -2 },
    { id: 'lessbad', ok: true, status: 'refuted', support: 4, counter: 1, score: 3 }
  ]);
  assert.strictEqual(r.gatePassed, false, '全部不合格时必须如实标 false');
  assert.strictEqual(r.id, 'lessbad', '应取错误最少（support 最多/counter 最少）的一份');
});

ok('G13 空输入返回 null（不抛异常）', () => {
  assert.strictEqual(E.pickByGate([]), null);
  assert.strictEqual(E.pickByGate(null), null);
});

ok('G14 单候选也走同一套判定（不因只有一个就免检）', () => {
  const bad = E.pickByGate([{ id: 'only', ok: true, status: 'refuted', support: 2, counter: 1, score: 1 }]);
  assert.strictEqual(bad.gatePassed, false, '唯一候选被推翻也不能算合格');
  const good = E.pickByGate([{ id: 'only', ok: true, status: 'confirmed', support: 2, counter: 0, score: 2 }]);
  assert.strictEqual(good.gatePassed, true);
});

// ---------- PICK_SYSTEM：能力边界（防伪证据） ----------
ok('S1 PICK_SYSTEM 不得声称能读仓库（否则模型会编造命令输出）', () => {
  const s = E.PICK_SYSTEM;
  assert.ok(!/你可以读取仓库/.test(s), '不得出现"你可以读取仓库"这类授权');
  assert.ok(/没有读取仓库的能力|看不到任何文件/.test(s), '必须明确告知它没有工具');
});

ok('S2 PICK_SYSTEM 必须显式禁止编造命令/输出', () => {
  const s = E.PICK_SYSTEM;
  assert.ok(/禁止生成任何命令/.test(s), '必须禁止生成命令');
  assert.ok(/命令输出/.test(s), '必须点明不能生成命令输出');
});

ok('S3 PICK_SYSTEM 要求它只引用"说明正文里已有的内容"', () => {
  assert.ok(/说明正文里已经出现的内容|说明正文里的哪句话|说明正文里的出处/.test(E.PICK_SYSTEM));
});

ok('S4 PICK_SYSTEM 的输出示例必须是合法 JSON（示例本身不能坏）', () => {
  // 从示例里抽出 JSON 骨架（把 ... 占位替换成字符串）再解析
  const m = /\{"status":"confirmed\|need_confirm\|refuted"[\s\S]*\}$/.exec(E.PICK_SYSTEM);
  assert.ok(m, '应有输出格式示例');
  // 示例里有 ... 占位符，只校验引号成对（不成对说明示例自己就是坏 JSON）
  const quotes = (m[0].match(/"/g) || []).length;
  assert.strictEqual(quotes % 2, 0, '示例里的双引号必须成对，否则模型会照抄出坏 JSON');
});

// ---------- 入参字段完整性（曾经踩过的坑） ----------
// 真实事故：explainer 一开始只往 scores 里塞 `{id, score}`，丢了 ok/status/support/counter，
// 于是 gateOf 拿不到 status，一律判"不是合法 JSON" —— 把本该胜出的 confirmed 候选也淘汰了，
// 表现为 c16-tools / u14 的「得分为 -2 的被推翻候选反而被选中」。
// 这里锁定：门槛判定所需的字段缺一不可；缺字段时宁可判"无法判断"也不要误判为合格。
ok('G15 缺 status/support/counter 的入参（老形态 {id,score}）→ 不过门槛，不冒充合格', () => {
  const g = E.gateOf({ id: 'x', ok: true, score: 5 });   // 没有 status/support/counter
  // status 为空 → 不是 refuted；support/counter 都是 0 且 status 不是 need_confirm → 判空转
  assert.strictEqual(g.pass, false, '缺字段时不能默认算合格');
});

ok('G16 得分为负（被反例打折）但未 refuted 的候选，仍可与正值候选正常比较', () => {
  // confirmed 但 counter 多导致 score 为负 —— 门槛看的是 status，不是分数符号
  const g = E.gateOf({ ok: true, status: 'confirmed', support: 1, counter: 3, score: -2 });
  assert.strictEqual(g.pass, true, 'confirmed 就是过门槛，不因分数为负而淘汰');
});

ok('G17 完整字段下：confirmed 正分 vs refuted 负分 → 选正分那份（复现 c16 的期望）', () => {
  const r = E.pickByGate([
    { id: 'second-but-refuted', ok: true, status: 'refuted', support: 0, counter: 2, score: -2 },
    { id: 'first-but-confirmed', ok: true, status: 'confirmed', support: 3, counter: 0, score: 3 }
  ]);
  assert.strictEqual(r.id, 'first-but-confirmed');
  assert.strictEqual(r.gatePassed, true);
  assert.strictEqual(r.rejected[0].why, E.HARD_GATE_WHY.refuted);
});

console.log('\n结果：' + passed + ' 通过，' + failed + ' 失败');
process.exit(failed ? 1 : 0);
