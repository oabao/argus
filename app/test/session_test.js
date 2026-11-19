// test/session_test.js —— v2.12.0（P3）：本地 agent 会话复用（存档 / 过期 / 次数上限 / 清理）
// node test/session_test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAgent } = require('../src/engine/agent');

let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + (e.message || e)); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sess-'));
const agent = createAgent({
  llm: { loadSettings: () => ({ agentEnabled: true, agentSessionReuse: true }) },
  config: {}, dataDir: tmp
});

console.log('agent 会话复用测试（v2.12.0）');

ok('记录后可取回同一个会话 ID，并累计复用次数', () => {
  assert.strictEqual(agent.pickSession('k1'), null, '没记录前应为 null');
  agent.recordSession('k1', 'sess-aaa');
  assert.strictEqual(agent.pickSession('k1'), 'sess-aaa');
  const file = path.join(tmp, 'agent-sessions.json');
  assert.ok(fs.existsSync(file), '应落盘存档');
  const all = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(all.k1.id, 'sess-aaa');
  assert.strictEqual(all.k1.uses, 1);
});

ok('不同 key 互不干扰；无 key 不记录', () => {
  agent.recordSession('k2', 'sess-bbb');
  assert.strictEqual(agent.pickSession('k1'), 'sess-aaa');
  assert.strictEqual(agent.pickSession('k2'), 'sess-bbb');
  agent.recordSession('', 'x');       // 空 key 不应写
  assert.strictEqual(agent.pickSession(''), null);
});

ok('复用次数上限：达到 10 次后不再复用', () => {
  for (let i = 0; i < agent.SESSION_MAX_USES - 1; i++) agent.recordSession('k3', 'sess-ccc');
  assert.strictEqual(agent.pickSession('k3'), 'sess-ccc', '第 10 次前仍可复用');
  agent.recordSession('k3', 'sess-ccc');
  assert.strictEqual(agent.pickSession('k3'), null, '达到上限后应要求重建');
});

ok('过期（>24h）不再复用', () => {
  const file = path.join(tmp, 'agent-sessions.json');
  const all = JSON.parse(fs.readFileSync(file, 'utf8'));
  all.k4 = { id: 'sess-old', at: Date.now() - agent.SESSION_TTL_MS - 1000, uses: 1 };
  fs.writeFileSync(file, JSON.stringify(all), 'utf8');
  assert.strictEqual(agent.pickSession('k4'), null);
});

ok('dropSession 清掉单个会话（其它保留）', () => {
  agent.recordSession('k5', 'sess-ddd');
  assert.ok(agent.pickSession('k5'));
  agent.dropSession('k5');
  assert.strictEqual(agent.pickSession('k5'), null);
  assert.strictEqual(agent.pickSession('k2'), 'sess-bbb', '不应影响其它会话');
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
