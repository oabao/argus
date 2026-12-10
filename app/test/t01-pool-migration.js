// test/t01-pool-migration.js —— 设置重构 T01：统一工具池 + 迁移（数据层，零依赖）
//
// 钉住四件「一改就全炸」的事：
//   ① 迁移幂等：连跑两次 loadSettings，池里 main-model / main-agent 各只能有一条；
//   ② 老组合可用：迁移种出来的 id 字符串必须仍是 'main-model' / 'main-agent'（v2.17.0 已发版组合按它引用）；
//   ③ 工具 id 不变：改 timeoutMs / name / enabled 不得让 modelFingerprint / agentFingerprint 变化，
//      否则所有 m_xxx / a_xxx 会重算，老组合全部失效；
//   ④ 并发度 clamp：非法值静默纠正（99 → 10、-1 → 1、'x' → 默认值）。
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createLlm, SCHEMA_VERSION } = require('../src/engine/llm');
const engineTools = require('../src/engine/tools');
const { createAgent } = require('../src/engine/agent');

let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + (e && e.message || e)); }
}

function tmpDir(tag) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 't01-' + tag + '-'));
  return d;
}
function writeSettings(dir, obj) {
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(obj, null, 2), 'utf8');
}
function readSettings(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
}

// v2.17 时代的设置文件（迁移前形态：主模型/主 agent 在顶层，池子里只有副项）
const LEGACY_SETTINGS = {
  provider: 'custom',
  baseUrl: 'http://127.0.0.1:9/v1',
  model: 'legacy-model',
  apiKey: 'sk-legacy-000111',
  llmTimeoutMs: 45000,
  agentEnabled: true,
  agentName: 'claude',
  agentBridgeUrl: 'http://127.0.0.1:8790',
  agentPreset: 'p1',
  agentModel: 'opus',
  agentEnv: 'ANTHROPIC_API_KEY=sk-env-abc',
  agentToken: 'bridge-token-1',
  agentTimeoutMs: 300000,
  genSkipDirs: 'dist/,node_modules/',
  genSkipNonCode: true,
  reviewModels: [
    { id: 'm_aaaaaaaa', name: '副甲', provider: 'custom', baseUrl: 'http://127.0.0.1:8/v1', apiKey: 'sk-sub-111', model: 'sub-1', enabled: true }
  ],
  reviewAgents: [
    { id: 'a_bbbbbbbb', name: '副乙', agent: 'codex', bridgeUrl: 'http://127.0.0.1:8791', env: 'OPENAI_API_KEY=sk-oai-222', enabled: true }
  ]
};

console.log('T01 统一工具池 + 迁移');

// ---------- ① 迁移幂等 ----------
{
  const dir = tmpDir('idem');
  writeSettings(dir, JSON.parse(JSON.stringify(LEGACY_SETTINGS)));
  const llm = createLlm(dir);
  const s1 = llm.loadSettings();
  const s2 = llm.loadSettings();     // 第二次：应当完全不重复种条目
  const s3 = llm.loadSettings();     // 第三次：同上（双保险）
  const count = (arr, id) => (arr || []).filter(x => x && x.id === id).length;
  ok('迁移把顶层主模型种进 reviewModels（id 固定 main-model）', () => {
    assert.strictEqual(count(s1.reviewModels, 'main-model'), 1);
    assert.strictEqual(s1.reviewModels[0].id, 'main-model', '应在最前面（老语义：主模型优先）');
  });
  ok('迁移把顶层主 agent 种进 reviewAgents（id 固定 main-agent）', () => {
    assert.strictEqual(count(s1.reviewAgents, 'main-agent'), 1);
    assert.strictEqual(s1.reviewAgents[0].id, 'main-agent');
  });
  ok('迁移幂等：连读三次，main-model / main-agent 仍然各只有一条', () => {
    [s2, s3].forEach((s, i) => {
      assert.strictEqual(count(s.reviewModels, 'main-model'), 1, '第 ' + (i + 2) + ' 次读到重复的 main-model');
      assert.strictEqual(count(s.reviewAgents, 'main-agent'), 1, '第 ' + (i + 2) + ' 次读到重复的 main-agent');
    });
    // 落盘的那份也不能重复
    const onDisk = readSettings(dir);
    assert.strictEqual(count(onDisk.reviewModels, 'main-model'), 1, 'settings.json 里有重复 main-model');
    assert.strictEqual(onDisk.schemaVersion, SCHEMA_VERSION);
  });
  ok('迁移保留原有副项（顺序与条数不丢）', () => {
    const sub = s1.reviewModels.find(m => m.id === 'm_aaaaaaaa');
    assert.ok(sub && sub.name === '副甲', '副模型丢了');
    const subA = s1.reviewAgents.find(a => a.id === 'a_bbbbbbbb');
    assert.ok(subA && subA.name === '副乙', '副 agent 丢了');
  });
  ok('迁移清空「隐形生效」的全局默认过滤（genSkipDirs / genSkipNonCode）', () => {
    assert.strictEqual(s1.genSkipDirs, '');
    assert.strictEqual(s1.genSkipNonCode, false);
    const onDisk = readSettings(dir);
    assert.strictEqual(onDisk.genSkipDirs, '');
    assert.strictEqual(onDisk.genSkipNonCode, false);
  });
  ok('迁移保留顶层老字段（回滚安全：不删 provider/model/apiKey/agent*）', () => {
    const onDisk = readSettings(dir);
    assert.strictEqual(onDisk.apiKey, 'sk-legacy-000111');
    assert.strictEqual(onDisk.provider, 'custom');
    assert.strictEqual(onDisk.agentToken, 'bridge-token-1');
    assert.strictEqual(onDisk.agentName, 'claude');
  });
  ok('defaultModelId / defaultAgentId 指向迁移出来的两条', () => {
    assert.strictEqual(s1.defaultModelId, 'main-model');
    assert.strictEqual(s1.defaultAgentId, 'main-agent');
  });
}

// ---------- ② 老组合可用：id 字符串与解析结果 ----------
{
  const dir = tmpDir('combo');
  writeSettings(dir, JSON.parse(JSON.stringify(LEGACY_SETTINGS)));
  const llm = createLlm(dir);
  llm.loadSettings();
  ok('v2.17 已发版组合引用的 main-model 仍能解析到（地址/模型/密钥都还是原来那份）', () => {
    const r = llm.resolveLLM();
    assert.strictEqual(r.endpoint, 'http://127.0.0.1:9/v1/chat/completions');
    assert.strictEqual(r.model, 'legacy-model');
    assert.strictEqual(r.apiKey, 'sk-legacy-000111');
  });
  ok('main-model / main-agent 出现在可勾选工具清单里（id 字符串没变）', () => {
    const ids = llm.modelToolEntries().map(e => e.id);
    assert.ok(ids.includes('main-model'), 'id 列表：' + ids.join(','));
    const agent = createAgent({ llm, config: {}, dataDir: dir });
    const aids = agent.agentToolEntries().map(e => e.id);
    assert.ok(aids.includes('main-agent'), 'id 列表：' + aids.join(','));
  });
  ok('resolveLLM 仍返回 {endpoint, model, apiKey}（老调用点零改动）', () => {
    const r = llm.resolveLLM();
    assert.deepStrictEqual(Object.keys(r).slice(0, 3).sort(), ['apiKey', 'endpoint', 'model']);
  });
  ok('逐项超时生效：reviewModels[].timeoutMs 优先于全局 llmTimeoutMs', () => {
    const s = llm.loadSettings();
    const main = s.reviewModels.find(m => m.id === 'main-model');
    assert.strictEqual(main.timeoutMs, 45000, '主模型条目应继承 llmTimeoutMs');
    const e = llm.modelToolEntries().find(x => x.id === 'main-model');
    assert.strictEqual(e.cfg.timeoutMs, 45000);
  });
  ok('默认 Agent 由 defaultAgentId 解析（enabled + bridgeUrl + options 齐备）', () => {
    const agent = createAgent({ llm, config: {}, dataDir: dir });
    const cfg = agent.agentConfig();
    assert.strictEqual(cfg.enabled, true);
    assert.strictEqual(cfg.bridgeUrl, 'http://127.0.0.1:8790');
    assert.strictEqual(cfg.token, 'bridge-token-1');
    assert.strictEqual(cfg.options.agent, 'claude');
    assert.strictEqual(cfg.options.envText, 'ANTHROPIC_API_KEY=sk-env-abc');
    assert.strictEqual(cfg.options.timeoutMs, 300000);
  });
  ok('派生 agentEnabled：defaultAgentId 有值 → true；清空 → false', () => {
    const s = llm.loadSettings();
    assert.strictEqual(s.agentEnabled, true);
    s.defaultAgentId = '';
    llm.saveSettings(s);
    assert.strictEqual(llm.loadSettings().agentEnabled, false);
  });
  ok('默认 Agent 不会同时出现在 reviewAgentsInUse 里（并行检查不会把同一个 agent 跑两遍）', () => {
    const dir2 = tmpDir('dup-runner');
    writeSettings(dir2, JSON.parse(JSON.stringify(LEGACY_SETTINGS)));
    const llm2 = createLlm(dir2);
    const agent2 = createAgent({ llm: llm2, config: {}, dataDir: dir2 });
    const runners = agent2.reviewAgentsInUse();
    assert.ok(runners.every(r => r.id !== 'main-agent'), 'reviewAgentsInUse 里出现了 main-agent：' + JSON.stringify(runners.map(r => r.id)));
    assert.strictEqual(runners.length, 1, '应只剩副 agent 一条，实际 ' + runners.length);
    const entries = agent2.agentToolEntries();
    const ids = entries.map(e => e.id);
    assert.strictEqual(new Set(ids).size, ids.length, 'agentToolEntries 里 id 重复：' + ids.join(','));
    assert.ok(ids.includes('main-agent') && ids.includes('a_bbbbbbbb'), 'id 列表：' + ids.join(','));
  });
  // v2.19 修复：mainRunner 的 id 必须跟随「实际解析到的那一条」，
  // 否则「组合引用 main-agent」会命中一条不存在的配置，评审者与报告标注对不上。
  ok('迁移态：mainRunner().id 仍是 main-agent（v2.17.0 组合照旧命中）', () => {
    const dir3 = tmpDir('runner-id');
    writeSettings(dir3, JSON.parse(JSON.stringify(LEGACY_SETTINGS)));
    const llm3 = createLlm(dir3);
    const agent3 = createAgent({ llm: llm3, config: {}, dataDir: dir3 });
    const r = agent3.mainRunner();
    assert.ok(r, '迁移态（agentEnabled=true）应给出主 runner');
    assert.strictEqual(r.id, 'main-agent');
    assert.strictEqual(agent3.agentConfig().id, 'main-agent', 'agentConfig 也要带出 id');
  });
  ok('defaultAgentId 指向 a_xxx 时 mainRunner().id === a_xxx（不再写死 main-agent）', () => {
    const dir4 = tmpDir('runner-id2');
    const s = JSON.parse(JSON.stringify(LEGACY_SETTINGS));
    s.defaultAgentId = 'a_bbbbbbbb';     // 绕过 API 直接改盘：模拟「将来放开了选默认」
    writeSettings(dir4, s);
    const llm4 = createLlm(dir4);
    const agent4 = createAgent({ llm: llm4, config: {}, dataDir: dir4 });
    const cfg = agent4.agentConfig();
    assert.strictEqual(cfg.enabled, true);
    assert.strictEqual(cfg.id, 'a_bbbbbbbb', 'cfg.id 必须是实际生效的那条');
    const r = agent4.mainRunner();
    assert.strictEqual(r.id, 'a_bbbbbbbb', 'mainRunner 的 id 写死了：' + r.id);
    // 同一条不能在 agentToolEntries 里出现两次（一个按 a_xxx，一个按 main-agent）
    const ids = agent4.agentToolEntries().map(e => e.id);
    assert.strictEqual(ids.filter(x => x === 'a_bbbbbbbb' || x === 'main-agent').length, 1,
      '同一份配置出现了两个工具 id：' + ids.join(','));
  });
  ok('未启用 Agent 时 agentConfig().id 为空串（不伪造 id）', () => {
    const dir5 = tmpDir('runner-off');
    const s = JSON.parse(JSON.stringify(LEGACY_SETTINGS));
    s.agentEnabled = false;
    writeSettings(dir5, s);
    const llm5 = createLlm(dir5);
    const agent5 = createAgent({ llm: llm5, config: {}, dataDir: dir5 });
    assert.strictEqual(agent5.agentConfig().enabled, false);
    assert.strictEqual(agent5.agentConfig().id, '');
    assert.strictEqual(agent5.mainRunner(), null);
  });
}

// ---------- ③ 工具 id 不变（最关键的一条）----------
{
  const base = { name: '甲', provider: 'custom', baseUrl: 'http://127.0.0.1:8/v1', apiKey: 'sk-sub-111', model: 'sub-1', enabled: true };
  ok('模型指纹不含 timeoutMs：改超时 / 改名 / 改启用状态，m_xxx 都不变', () => {
    const a = Object.assign({ id: 'm_aaaaaaaa' }, base);
    const b = Object.assign({}, base, { timeoutMs: 600000 });
    const c = Object.assign({}, base, { timeoutMs: 1, name: '改了个名字' });
    const d = Object.assign({}, base, { enabled: false, timeoutMs: 12345 });
    assert.strictEqual(engineTools.modelFingerprint(b), engineTools.modelFingerprint(a), 'timeoutMs 混进了模型指纹');
    assert.strictEqual(engineTools.modelFingerprint(c), engineTools.modelFingerprint(a), 'name 混进了模型指纹');
    assert.strictEqual(engineTools.modelFingerprint(d), engineTools.modelFingerprint(a), 'enabled 混进了模型指纹');
    assert.strictEqual(engineTools.modelIdOf(b), 'm_' + require('crypto').createHash('sha1')
      .update(engineTools.modelFingerprint(base), 'utf8').digest('hex').slice(0, 8));
  });
  ok('agent 指纹不含 timeoutMs：改超时 / 改名 / 改启用状态，a_xxx 都不变', () => {
    const seed = { name: '乙', agent: 'codex', bridgeUrl: 'http://127.0.0.1:8791', env: 'OPENAI_API_KEY=sk-oai-222', enabled: true };
    const a = Object.assign({ id: 'a_bbbbbbbb' }, seed);
    const b = Object.assign({}, seed, { timeoutMs: 300000 });
    const c = Object.assign({}, seed, { name: '另一台机器', enabled: false });
    assert.strictEqual(engineTools.agentFingerprint(b), engineTools.agentFingerprint(a), 'timeoutMs 混进了 agent 指纹');
    assert.strictEqual(engineTools.agentFingerprint(c), engineTools.agentFingerprint(a), 'name/enabled 混进了 agent 指纹');
  });
  ok('迁移前后同一个模型算出的工具 id 完全一致（老组合按 id 勾选仍命中）', () => {
    const before = engineTools.modelFingerprint({ provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', model: 'legacy-model', apiKey: 'sk-legacy-000111' });
    const dir = tmpDir('fp');
    writeSettings(dir, JSON.parse(JSON.stringify(LEGACY_SETTINGS)));
    const llm = createLlm(dir);
    const entry = llm.modelToolEntries().find(e => e.id === 'main-model');
    const after = engineTools.modelFingerprint({
      provider: entry.cfg.provider, baseUrl: 'http://127.0.0.1:9/v1',
      model: entry.cfg.model, apiKey: entry.cfg.apiKey
    });
    assert.strictEqual(after, before, '迁移改变了指纹：' + before + ' → ' + after);
  });
}

// ---------- ④ 并发度 clamp ----------
{
  const dir = tmpDir('conc');
  writeSettings(dir, { provider: 'custom', baseUrl: '', model: '', apiKey: '', reviewModels: [], reviewAgents: [] });
  const llm = createLlm(dir);
  ok('默认并发度 = {model:3, agent:2, score:4}', () => {
    assert.deepStrictEqual(llm.resolveConcurrency(), { model: 3, agent: 2, score: 4 });
  });
  // v2.26（用户拍板）：并发度**不再设业务上限**（后续可能分布式部署，单机上限是错的约束），
  // 只保下限 1；非法值仍然静默回落默认值。这里的期望值随之改成「原样保留」。
  ok('非法值静默纠正：负数夹到下限 1，非数字回落默认（正常值不再被削顶）', () => {
    assert.deepStrictEqual(llm.resolveConcurrency({ concurrency: { model: 99, agent: -1, score: 'x' } }),
      { model: 99, agent: 1, score: 4 });
  });
  ok('小数 / 数字字符串按整数处理（2.9 → 2，\'5\' → 5；0 夹到 1）', () => {
    assert.deepStrictEqual(llm.resolveConcurrency({ concurrency: { model: 2.9, agent: '5', score: 0 } }),
      { model: 2, agent: 5, score: 1 });
  });
}

// ---------- ⑤ P2：停用默认模型 = 失效，绝不静默改绑 ----------
{
  // 池：[main-model 停用, sub 可用]；defaultModelId 仍指向 main-model
  const mkDisabledDefault = (dir, patch) => {
    const s = JSON.parse(JSON.stringify(LEGACY_SETTINGS));
    s.reviewModels = [
      { id: 'main-model', name: '甲', provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k-main', model: 'MAIN-MODEL-NAME', enabled: false },
      { id: 'm_bbbbbbbb', name: '乙', provider: 'custom', baseUrl: 'http://127.0.0.1:8/v1', apiKey: 'k-sub', model: 'SUB-MODEL-NAME', enabled: true }
    ];
    s.defaultModelId = 'main-model';
    s.schemaVersion = 2;           // 已经迁移过，直接考察运行时解析
    Object.assign(s, patch || {});
    writeSettings(dir, s);
    return createLlm(dir);
  };

  ok('P2 默认模型被停用 → defaultModelEntry 返回 null（不再回落到池里第一条）', () => {
    const llm = mkDisabledDefault(tmpDir('p2-a'));
    assert.strictEqual(llm.defaultModelEntry(llm.loadSettings()), null);
  });
  ok('P2 默认模型被停用 → pickDefaultModel 抛错且文案指向「停用或不存在」（不是「还没配置」）', () => {
    const llm = mkDisabledDefault(tmpDir('p2-b'));
    assert.throws(() => llm.pickDefaultModel(), /默认模型已停用或不存在/);
  });
  ok('P2 默认模型被停用 → modelToolEntries 里没有 main-model（组合引用它会判 PRESET_STALE）', () => {
    const llm = mkDisabledDefault(tmpDir('p2-c'));
    const ids = llm.modelToolEntries().map(e => e.id);
    assert.ok(!ids.includes('main-model'), '停用了却还进候选：' + ids.join(','));
    assert.ok(ids.includes('m_bbbbbbbb'), '其它启用的模型应该还在：' + ids.join(','));
  });
  ok('P2 默认模型被停用 → reviewModelsInUse 不会把别的模型标成 main-model（防静默改绑）', () => {
    const llm = mkDisabledDefault(tmpDir('p2-d'));
    const single = llm.reviewModelsInUse('single');
    assert.deepStrictEqual(single, [], 'single 只跑默认模型，默认停用就该是空的：' + JSON.stringify(single));
    const par = llm.reviewModelsInUse('parallel');
    assert.ok(!par.some(m => m.id === 'main-model'), 'parallel 里出现了 main-model：' + JSON.stringify(par.map(m => m.id)));
    assert.ok(par.every(m => m.model !== 'SUB-MODEL-NAME' || m.id !== 'main-model'), '改绑了');
    assert.ok(par.some(m => m.id === 'm_bbbbbbbb'), 'parallel 仍应跑池里其它启用项：' + JSON.stringify(par.map(m => m.id)));
  });
  ok('P2 defaultModelId 为空（全新安装）→ 仍取第一条可用（兜底分支不许改坏）', () => {
    const llm = mkDisabledDefault(tmpDir('p2-e'), { defaultModelId: '' });
    const hit = llm.defaultModelEntry(llm.loadSettings());
    assert.ok(hit && hit.model === 'SUB-MODEL-NAME', '指针为空时应取第一条可用：' + JSON.stringify(hit));
    assert.strictEqual(llm.pickDefaultModel().model, 'SUB-MODEL-NAME');
  });
  ok('P2 指针指向一个已被删除的 id（池里还有别的模型）→ 同样是失效，不换一个', () => {
    const llm = mkDisabledDefault(tmpDir('p2-f'), { defaultModelId: 'main-gone' });
    assert.strictEqual(llm.defaultModelEntry(llm.loadSettings()), null);
    assert.throws(() => llm.pickDefaultModel(), /默认模型已停用或不存在/);
  });
}

// ---------- ⑥ 全新安装 ----------
{
  const dir = tmpDir('fresh');
  const llm = createLlm(dir);
  ok('全新安装：没有 settings.json 时 loadSettings 不抛错、不悄悄写盘', () => {
    const s = llm.loadSettings();
    assert.ok(s && Array.isArray(s.reviewModels));
    assert.strictEqual(s.schemaVersion, SCHEMA_VERSION);
    assert.strictEqual(fs.existsSync(path.join(dir, 'settings.json')), false, '读设置不该创建文件');
  });
  ok('全新安装且没配模型 → pickDefaultModel 给出可行动的报错', () => {
    assert.throws(() => llm.pickDefaultModel(), /还没有配置模型/);
  });
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
