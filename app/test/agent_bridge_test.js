// test/agent_bridge_test.js —— 桥接脚本解析与自动拉起（v2.15.27）
//
// 为什么要单开一组：线上出现过「本地 agent 失败，已退回模型直连：没找到本地 agent 桥接脚本」——
// 桥接脚本放在另一个项目目录时，原来的探测只认 config.yaml + 两个写死相对路径，必然落空，
// 于是每次解读都静默退回模型直连。这里把「解析顺序」和「找不到时的报错可自解释」都钉死。
//
// 用一个假桥接脚本（只实现 GET /status）代替真桥接：本测试只关心「有没有被正确拉起」，
// 不关心 agent 怎么跑（那是桥接进程自己的测试）。
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAgent } = require('../src/engine/agent');

let pass = 0, fail = 0;
async function ok(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + (e.message || e)); }
}

const FAKE_BRIDGE = `'use strict';
const http = require('http');
const port = Number(process.env.GDE_PORT || 8790);
http.createServer((req, res) => {
  if (req.url.indexOf('/status') === 0) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, agents: ['fake-agent'], note: 'fake bridge' }));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end('{}');
}).listen(port, '127.0.0.1');
`;

function makeSettingsFile(dir, obj) {
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(obj, null, 2), 'utf8');
}
function mkAgent(dir, config) {
  const cache = { s: JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')) };
  const llm = {
    loadSettings: () => JSON.parse(JSON.stringify(cache.s)),
    saveSettings: (s) => { cache.s = s; },
    llmChat: async () => 'model-answer'
  };
  return { agent: createAgent({ llm, config: config || {}, dataDir: dir }), cache };
}

(async () => {
  console.log('桥接脚本解析与自动拉起（v2.15.27）');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-'));
  const bridgeDir = path.join(root, 'bridge');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(bridgeDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const fakeScript = path.join(bridgeDir, 'server.js');
  fs.writeFileSync(fakeScript, FAKE_BRIDGE, 'utf8');

  const base = { provider: 'custom', apiKey: 'k', baseUrl: 'http://127.0.0.1:9', model: 'm', agentEnabled: true };

  // 1) 设置界面填的 agentScript 优先级最高 → 自动拉起成功，/status 能拿到 agents
  {
    const dir1 = path.join(root, 'd1'); fs.mkdirSync(dir1);
    makeSettingsFile(dir1, Object.assign({}, base, { agentScript: fakeScript }));
    const { agent } = mkAgent(dir1);
    const r = await agent.agentStatus('', { bridgeUrl: 'http://127.0.0.1:18871' });
    await ok('1 设置里的 agentScript 生效并被自动拉起（autoStarted=true，script 指向它）', () => {
      assert.strictEqual(r.ok, true, 'agentStatus 应成功：' + JSON.stringify(r));
      assert.strictEqual(r.autoStarted, true, '首次应是自己拉起的');
      assert.strictEqual(r.script, fakeScript, 'script 应指向设置里的路径');
      assert.deepStrictEqual(r.agents, ['fake-agent'], '应读到假桥接的 /status 内容');
    });
    const r2 = await agent.agentStatus('', { bridgeUrl: 'http://127.0.0.1:18871' });
    await ok('2 桥接已在跑时不再重复拉起（autoStarted=false）', () => {
      assert.strictEqual(r2.ok, true);
      assert.strictEqual(r2.autoStarted, false, '第二次不应再 spawn');
    });
    agent.stopBridgeChild();
    await new Promise(r => setTimeout(r, 300));
  }

  // 2) 设置里的路径不存在 → 回退到 config.agent.bridgeScript
  {
    const dir2 = path.join(root, 'd2'); fs.mkdirSync(dir2);
    makeSettingsFile(dir2, Object.assign({}, base, { agentScript: path.join(root, 'nope', 'server.js') }));
    const { agent } = mkAgent(dir2, { agent: { bridgeScript: fakeScript } });
    const r = await agent.agentStatus('', { bridgeUrl: 'http://127.0.0.1:18872' });
    await ok('3 设置里的路径失效时回退到 config.agent.bridgeScript', () => {
      assert.strictEqual(r.ok, true, '应回退成功：' + JSON.stringify(r));
      assert.strictEqual(r.script, fakeScript, 'script 应回退到 config 里的路径');
    });
    agent.stopBridgeChild();
    await new Promise(r => setTimeout(r, 300));
  }

  // 3) 哪儿都找不到 → 报错必须能自解释（说明去哪填 + 试过哪些路径）
  {
    const dir3 = path.join(root, 'd3'); fs.mkdirSync(dir3);
    makeSettingsFile(dir3, Object.assign({}, base, { agentScript: '' }));
    const prevEnv = process.env.GDE_BRIDGE_SCRIPT;
    delete process.env.GDE_BRIDGE_SCRIPT;
    const { agent } = mkAgent(dir3, {});
    const r = await agent.agentStatus('', { bridgeUrl: 'http://127.0.0.1:18873' });
    await ok('4 找不到桥接脚本时报错指明「设置 → 桥接脚本路径」并列出已尝试的路径', () => {
      assert.strictEqual(r.ok, false);
      assert.ok(/没找到本地 agent 桥接脚本/.test(r.error), '错误文案应包含「没找到本地 agent 桥接脚本」');
      assert.ok(/桥接脚本路径/.test(r.error), '应指引到设置界面的「桥接脚本路径」');
      assert.ok(/已尝试/.test(r.error), '应列出尝试过的路径');
      assert.ok(/local-agent[\\/]server\.js/.test(r.error), '列出的路径里应有 local-agent/server.js');
    });
    if (prevEnv !== undefined) process.env.GDE_BRIDGE_SCRIPT = prevEnv;
  }

  // 4) 环境变量 GDE_BRIDGE_SCRIPT 也认
  {
    const dir4 = path.join(root, 'd4'); fs.mkdirSync(dir4);
    makeSettingsFile(dir4, Object.assign({}, base, { agentScript: '' }));
    const prevEnv = process.env.GDE_BRIDGE_SCRIPT;
    process.env.GDE_BRIDGE_SCRIPT = fakeScript;
    const { agent } = mkAgent(dir4, {});
    const r = await agent.agentStatus('', { bridgeUrl: 'http://127.0.0.1:18874' });
    await ok('5 环境变量 GDE_BRIDGE_SCRIPT 可作为脚本来源', () => {
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.strictEqual(r.script, fakeScript);
    });
    agent.stopBridgeChild();
    if (prevEnv === undefined) delete process.env.GDE_BRIDGE_SCRIPT; else process.env.GDE_BRIDGE_SCRIPT = prevEnv;
    await new Promise(r => setTimeout(r, 300));
  }

  try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }

  console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
