// test/tool_trace_shape_test.js —— 工具轨迹的形状契约
//
// 背景（这轮踩了 8 层，这里守其中最容易复发的一层）：
// claude CLI 的工具返回**不在顶层 type:'tool_result'** 里，而是包在一条 user 消息里：
//   {"type":"user","message":{"role":"user","content":[
//      {"tool_use_id":"call_xx","type":"tool_result","content":"array.go\nbuffer.go..."}]}}
// 正文在 `content`（不是 `result`）。原实现只认顶层 tool_result，对 claude 永不命中，
// 于是「工具返回」永远为空 —— 而这恰恰是用户复核「到底搜到了什么」的唯一依据。
//
// 另外两个必须守的形状：
//   ① tool_result 那条事件**不能带 name**（上层靠「无 name、只有 result」把它并回上一条）；
//   ② 参数事件（tool_use）在 content_block_start 时 input 常为空，不该发。
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const APP = path.join(__dirname, '..');
const BRIDGE = fs.readFileSync(path.join(APP, '..', 'local-agent/server.js'), 'utf8');
const AGENT = fs.readFileSync(path.join(APP, 'src/engine/agent.js'), 'utf8');
const CONTRACT = fs.readFileSync(path.join(APP, 'src/core/contract.js'), 'utf8');

let pass = 0, fail = 0;
const ok = (n, fn) => {
  try { fn(); pass++; console.log('  ✓ ' + n); }
  catch (e) { fail++; console.log('  ✗ ' + n + '\n      ' + (e.message || e)); }
};

console.log('== 桥接侧：读对 CLI 的返回结构 ==');

ok('T1 认 user 消息里的 tool_result（claude 的真实形态）', () => {
  assert.ok(/o\.type === 'user'/.test(BRIDGE), '桥接没有处理 type:user 的消息');
  assert.ok(/b\.type !== 'tool_result'/.test(BRIDGE), '没有遍历 content 里的 tool_result 块');
});

ok('T2 返回正文取 b.content（不是 b.result）', () => {
  const i = BRIDGE.indexOf("b.type !== 'tool_result'");
  assert.ok(i > 0, '找不到 tool_result 分支');
  const seg = BRIDGE.slice(i, i + 900);
  assert.ok(/b\.content/.test(seg), '必须读 b.content —— claude 的正文在这个字段');
});

ok('T3 content 是分块数组时也能拼出来', () => {
  const i = BRIDGE.indexOf("b.type !== 'tool_result'");
  const seg = BRIDGE.slice(i, i + 900);
  assert.ok(/Array\.isArray\(txt\)/.test(seg), 'content 可能是 [{type:text,text}]，需要合并');
});

console.log('\n== 桥接侧：事件形状 ==');

ok('T4 tool_result 事件不带 name（否则上层无法合并）', () => {
  // ctx.tool 的定义里，name 缺省必须是空串，不能兜成 'tool'
  const i = BRIDGE.indexOf('tool: (t) => onEvent({');
  assert.ok(i > 0, '找不到 ctx.tool 定义');
  const seg = BRIDGE.slice(i, i + 400);
  assert.ok(/t\.name \? String\(t\.name\)/.test(seg), 'name 应「有则截断、无则空串」');
  assert.ok(!/t\.name \|\| 'tool'/.test(seg), "不能再用 t.name || 'tool' 兜底 —— 那会让合并不上");
});

ok('T5 tool_use 的 input 为空时不发（避免重复一条空记录）', () => {
  assert.ok(/Object\.keys\(blockInput\)\.length/.test(BRIDGE),
    'content_block_start 时 input 常为空，需要判空后再发');
});

console.log('\n== 上层侧：合并与落库 ==');

ok('T6 上层按「无 name、只有 result」并回上一条', () => {
  assert.ok(/isResultOnly/.test(AGENT), '缺少 result-only 的合并判定');
  assert.ok(/last\.result = String\(data\.result\)/.test(AGENT), '没有把结果并回上一条');
});

ok('T7 落库白名单放行 timeline / toolTrace / 六态 / 定级理由', () => {
  for (const k of ['timeline', 'counterSearch', 'supportSearch', 'severityDecision', 'degraded']) {
    assert.ok(new RegExp(k + ':').test(CONTRACT), 'contract.js 的 verification 白名单缺少 ' + k);
  }
});

ok('T8 时间线按返回来源判定复核方，只记录实际收到的工具轨迹', () => {
  const V = fs.readFileSync(path.join(APP, 'src/engine/verify.js'), 'utf8');
  assert.match(V, /const via = raw && raw\.via;\s*const actuallyTooled = via === 'agent';/,
    'actuallyTooled 应按复核方返回的 via 判定');
  assert.match(V, /const viaTool = via == null \? keepEvidence : actuallyTooled;/,
    '返回了 via 时应按实际来源决定能否记录工具轨迹');
  assert.match(V, /if\s*\(viaTool && Array\.isArray\(raw && raw\.toolTrace\)\)\s*lastToolTrace = raw\.toolTrace;/,
    '只有允许使用工具证据且收到 toolTrace 数组时才记录该数组');
  assert.match(V, /toolTrace: lastToolTrace\b/, '时间线应写入实际收到的工具轨迹');
});

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
