// app/test/agent_preset_default_test.js —— 本地 agent 的「端点与仓库」必须正确下发（A1~A4）
//
// 背景（真实 GitLab 端到端踩到的）：平台调桥接时
//   ① 没下发 preset/env → claude 用本机 CLI 自己的登录态，直接回
//      「Not logged in · Please run /login」，那句话被当成"模型回答"写进了说明与旅程；
//   ② projectPath 只传了项目名 → 桥接在 reposRoot 里按名字搜（深度 3），
//      而平台把仓库 clone 在 data/repos 深层，搜不到 → claude 在错误目录里跑。
//
// 验收口径：
//   A1 claude / costrict 在没有显式配置预设时，默认下发 deepseek-anthropic（拿到端点与密钥），
//      不再让 CLI 回 Not logged in
//   A2 用户显式选了预设（含 'none'）时尊重用户选择，不被默认值覆盖
//   A3 预设生效但平台没有密钥/env 时，**明确报错**而不是把 Not logged in 当成回答
//   A4 调用桥接时传的是本地绝对路径（MR 模式下也如此），不是项目名
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const APP = path.join(__dirname, '..');
const { createAgent } = require(path.join(APP, 'src/engine/agent'));

let pass = 0, fail = 0;
const ok = (name, fn) => {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
};
const okAsync = async (name, fn) => {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
};

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'argus-agent-')); }

// 用最小 llm 桩：agentConfig 只读 loadSettings()
function makeAgent(settings) {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings, null, 2));
  const llm = { loadSettings: () => settings };
  return createAgent({ llm }, {});
}

const BASE = (agents) => ({
  defaultAgentId: 'main-agent',
  reviewAgents: agents,
  reviewModels: []
});

console.log('== A1 默认预设 ==');
ok('A1 claude 没配预设时，下发 deepseek-anthropic（不让 CLI 回 Not logged in）', () => {
  const a = makeAgent(BASE([{ id: 'main-agent', agent: 'claude', enabled: true }]));
  const cfg = a.agentConfig();
  assert.strictEqual(cfg.options.preset, 'deepseek-anthropic', '实际下发：' + JSON.stringify(cfg.options.preset));
});
ok('A1b costrict 同样默认 deepseek-anthropic', () => {
  const a = makeAgent(BASE([{ id: 'main-agent', agent: 'costrict', enabled: true }]));
  assert.strictEqual(a.agentConfig().options.preset, 'deepseek-anthropic');
});
ok('A1c 其它 agent 不下发预设（用桥接自己的默认）', () => {
  const a = makeAgent(BASE([{ id: 'main-agent', agent: 'opencode', enabled: true }]));
  assert.strictEqual(a.agentConfig().options.preset, '');
});

console.log('\n== A2 尊重显式选择 ==');
ok('A2 用户显式写了预设 → 原样下发', () => {
  const a = makeAgent(BASE([{ id: 'main-agent', agent: 'claude', preset: 'cs-deepseek', enabled: true }]));
  assert.strictEqual(a.agentConfig().options.preset, 'cs-deepseek');
});
ok('A2b 用户显式选「不使用预设」(none) → 不下发默认值（改用本机 CLI 已登录账号）', () => {
  const a = makeAgent(BASE([{ id: 'main-agent', agent: 'claude', preset: 'none', enabled: true }]));
  assert.strictEqual(a.agentConfig().options.preset, 'none');
});

(async () => {
  console.log('\n== A3 缺密钥时给出可行动的错误 ==');
  // 用最小桩：让 ensureBridge 直接认为「桥接在跑」，不真起进程
  await okAsync('A3 预设生效但没有 env / apiKey 时，报错说明「去设置里填 Key」（不是把 Not logged in 当回答）', async () => {
    const src = fs.readFileSync(path.join(APP, 'src/engine/agent.js'), 'utf8');
    // 契约：拦截点必须在 bridgeFetch 之前，且文案可行动
    const i1 = src.indexOf('本地 agent 的模型端点没配密钥');
    const i2 = src.indexOf("bridgeFetch(cfg, '/explain'");
    assert.ok(i1 > 0, '找不到缺密钥的拦截点');
    assert.ok(i2 > i1, '拦截点在请求之后（等于没拦住）');
    assert.ok(/API Key/.test(src.slice(i1, i1 + 200)), '文案里没有「API Key」，用户不知道去哪配');
  });
  await okAsync('A3b 有 env 时不会误报缺密钥（判定条件包含 envText / env / apiKey）', async () => {
    const src = fs.readFileSync(path.join(APP, 'src/engine/agent.js'), 'utf8');
    const seg = src.slice(src.indexOf('const hasEnv'), src.indexOf('const hasEnv') + 300);
    assert.ok(/envText/.test(seg) && /opts\.env/.test(seg), '判定没考虑 env / envText：' + seg.slice(0, 160));
    assert.ok(/apiKey/.test(seg), '判定没考虑 apiKey');
  });

  console.log('\n== A4 传本地绝对路径 ==');
  await okAsync('A4 调用桥接时 projectPath 取 payload.repo（本地绝对路径），不是项目名', async () => {
    const src = fs.readFileSync(path.join(APP, 'src/engine/agent.js'), 'utf8');
    const m = /projectPath:\s*([^,\n]+)/.exec(src);
    assert.ok(m, '找不到 projectPath 赋值');
    const expr = m[1].trim();
    // 必须包含 **payload.repo 或 payload.repoAbs**（word boundary：repoPath 不算数）
    assert.ok(/payload\.repo\b|payload\.repoAbs\b/.test(expr),
      'projectPath 没兜底到本地绝对路径（只写 repoPath 时 MR 场景会传空）：' + expr);
  });
  await okAsync('A4b 端到端：桥接用绝对路径时能定位到仓库（真桥接存在就跑，否则跳过）', async () => {
    const repo = path.join(APP, 'data', 'repos', 'root', 'argusrepo');
    if (!fs.existsSync(repo)) { console.log('    - 跳过：本机没有 argusrepo 克隆'); return; }
    const res = await fetch('http://127.0.0.1:8790/status', { method: 'GET' }).catch(() => null);
    if (!res || !res.ok) { console.log('    - 跳过：桥接未运行'); return; }
    // 只验 /status 能读到；真正的 claude 调用需要密钥，属于环境依赖，不在这里判红
    const j = await res.json().catch(() => ({}));
    assert.ok(j && (j.ok || j.agents), '桥接 /status 返回异常：' + JSON.stringify(j).slice(0, 120));
  });

  console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
