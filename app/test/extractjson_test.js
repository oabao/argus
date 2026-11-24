// test/extractjson_test.js —— 从模型/agent 回答里抽 JSON（v2.15.28 重写）
//
// 背景（线上事故）：原来是「第一个 { 到最后一个 }」整段 parse。本地 agent（claude）的回答会把
// 工具调用轨迹一起流出来，里面常有 `find … -exec grep {} \;`、`awk '{print}'` 这类花括号，
// 于是第一个 { 落在命令里、最后一个 } 落在真 JSON 末尾，中间不是合法 JSON → 恒为 null。
// 表现是「填肉每批 0 处」「逐处导语全部缺失」，而模型其实答得很完整。
//
// 本文件把「脏文本里怎么找到真 JSON」钉死，防止有人再退回 indexOf/lastIndexOf 的写法。
'use strict';
const assert = require('assert');
const { extractJson } = require('../src/engine/detector');

let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + (e.message || e)); }
}

console.log('JSON 抽取（v2.15.28）');

ok('1 纯 JSON 直接解析', () => {
  assert.deepStrictEqual(extractJson('{"a":1}'), { a: 1 });
});

ok('2 代码围栏内的 JSON 优先（围栏外还有杂话）', () => {
  const t = '好的，结果如下：\n```json\n{"findings":[{"title":"x"}]}\n```\n以上。';
  assert.deepStrictEqual(extractJson(t), { findings: [{ title: 'x' }] });
});

ok('3 前后有中文说明 / 冒号逗号等杂话也能抽出来', () => {
  const t = '注意：{这不是 JSON} 下面是结果 {"nodes":{"h1":{"t":"x"}}} 完毕';
  const r = extractJson(t);
  assert.ok(r && r.nodes && r.nodes.h1);
});

ok('4 【事故场景】工具轨迹里含 find … {} 仍能抽到真 JSON', () => {
  const t = '[Claude Code] Bash：find be/src -name "*.cpp" -exec grep -l foo {} \\; | head -5; echo "=== ' +
    '{"nodes":{"3f2a91c0d4":{"t":"解析失败即返回错误","why":"无","m":"scanner"}},"edges":{}}';
  const r = extractJson(t);
  assert.ok(r && r.nodes && r.nodes['3f2a91c0d4'], '必须抽到真 JSON，实际：' + JSON.stringify(r));
  assert.deepStrictEqual(r.edges, {});
});

ok('5 多个可解析对象时取最大的那个（杂话里的 {} 不能赢）', () => {
  const t = '{} 中间 {"a":1} 最后 {"nodes":{"h1":{"t":"x"},"h2":{"t":"y"},"h3":{"t":"z"}}}';
  const r = extractJson(t);
  assert.ok(r && r.nodes && Object.keys(r.nodes).length === 3);
});

ok('6 JSON 字符串值里带花括号与转义引号不会截断', () => {
  const r = extractJson('{"t":"函数 {x} 的用法","why":"他说 \\"用 a}b\\" 即可"}');
  assert.strictEqual(r.t, '函数 {x} 的用法');
  assert.strictEqual(r.why, '他说 "用 a}b" 即可');
});

ok('7 数组形态不会被当成结果（服务端契约只认对象；返回 null 比返回半成品安全）', () => {
  assert.strictEqual(extractJson('[{"a":1}]'), null);
});

ok('8 完全没有 JSON → null（不抛异常）', () => {
  assert.strictEqual(extractJson('模型这次只回了一段话，没有结构化输出。'), null);
  assert.strictEqual(extractJson(''), null);
  assert.strictEqual(extractJson(null), null);
});

ok('9 截断的 JSON（写到一半断了）→ null，不会误判成功', () => {
  assert.strictEqual(extractJson('{"nodes":{"h1":{"t":"x"'), null);
});

ok('10 深层嵌套 + 大量裸 { 的脏文本仍能在合理时间内返回', () => {
  const noise = 'echo {a} ; awk \'{print $1}\' ; '.repeat(80);
  const t = noise + '=== ' + JSON.stringify({ nodes: { h1: { t: 'x', why: 'y', m: 'z' }, h2: { t: 'x2' } } });
  const t0 = Date.now();
  const r = extractJson(t);
  assert.ok(r && r.nodes && Object.keys(r.nodes).length === 2);
  assert.ok(Date.now() - t0 < 500, '解析不应卡住（' + (Date.now() - t0) + 'ms）');
});

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
