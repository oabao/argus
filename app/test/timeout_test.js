// test/timeout_test.js —— v2.9.1 超时可配置：模型（llmTimeoutMs）与本地 agent（agentTimeoutMs）
// 模型：settings.llmTimeoutMs 覆盖模块默认（120s）；agent：options.timeoutMs 覆盖默认（240s，
// v2.9.1 起为覆盖语义——此前是 240s+增量累加）。node test/timeout_test.js
'use strict';
const { resolveTimeoutMs, setLlmTimeoutMs, getLlmTimeoutMs } = require('../src/engine/llm');
const { createAgent } = require('../src/engine/agent');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' —— ' + extra : '')); }
}

console.log('超时配置测试（v2.9.1）');

// ---- 模型超时（resolveTimeoutMs）----
ok('模型：无设置时默认 120s', resolveTimeoutMs({}) === 120000 && resolveTimeoutMs(null) === 120000);
ok('模型：settings.llmTimeoutMs 覆盖', resolveTimeoutMs({ llmTimeoutMs: 30000 }) === 30000);
ok('模型：非法值回落默认（0 / 负数 / NaN / 字符串）',
  resolveTimeoutMs({ llmTimeoutMs: 0 }) === 120000 &&
  resolveTimeoutMs({ llmTimeoutMs: -5 }) === 120000 &&
  resolveTimeoutMs({ llmTimeoutMs: 'abc' }) === 120000);
ok('模型：数字字符串可用（settings.json 手改场景）', resolveTimeoutMs({ llmTimeoutMs: '45000' }) === 45000);

// 模块级注入（测试基建用，setLlmTimeoutMs 后 restore）
const orig = getLlmTimeoutMs();
setLlmTimeoutMs(5000);
ok('模型：模块级 setLlmTimeoutMs 影响默认值', resolveTimeoutMs({}) === 5000 && resolveTimeoutMs({ llmTimeoutMs: 9000 }) === 9000);
setLlmTimeoutMs(orig);
ok('模型：恢复模块默认', getLlmTimeoutMs() === orig);

// ---- agent 超时（resolveAgentTimeoutMs，覆盖语义）----
const agent = createAgent({ llm: { loadSettings: () => ({}) }, config: {}, dataDir: '/tmp' });
const R = agent.resolveAgentTimeoutMs;
ok('agent：无配置默认 240s', R({}) === 240000 && R({ options: {} }) === 240000);
ok('agent：options.timeoutMs 覆盖默认（不是累加）', R({ options: { timeoutMs: 60000 } }) === 60000,
  String(R({ options: { timeoutMs: 60000 } })));
ok('agent：调大同样生效', R({ options: { timeoutMs: 600000 } }) === 600000);
ok('agent：非法值回落默认（0 / 负数 / NaN）',
  R({ options: { timeoutMs: 0 } }) === 240000 &&
  R({ options: { timeoutMs: -1 } }) === 240000 &&
  R({ options: { timeoutMs: 'x' } }) === 240000);
ok('agent：数字字符串可用', R({ options: { timeoutMs: '300000' } }) === 300000);

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
