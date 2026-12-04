// test/preset_store_test.js —— 「评审组合」数据层单测（T01）
// 零依赖、零框架：node app/test/preset_store_test.js
//
// 覆盖（全部离线，不联网、不碰 app/data）：
//   ① id 生成：ps_ + 8 位小写 hex、批量不重复
//   ② normalizePreset：空名 / 超长 / 控制字符 / 非法 scope / 无工具 / 超 6 个 / 去重 / 仲裁归一
//   ③ 重名交叉：personal 与「我的 personal + 全部 team」比；team 与「全部组合」比；
//      update 排除自身；跨用户的 personal 允许同名
//   ④ deriveMode：四象限 + **与 engine/detector.js 的 effectiveMode 逐字同源**（源码级比对）
//   ⑤ presetToolIds：说明侧截前 3（models 在前、agents 在后）、truncated 结构、检查侧全量
//   ⑥ visibleTo / resolvePreset：ID 不可见按不存在、名字 0 条 / ≥2 条
//   ⑦ 引用失效：id 不在工具池里 → STALE，保存预览（DTO.issues）与一处判定同源
//   ⑧ 存储层三后端同跑（同步 meta / 异步 meta / 真实磁盘 JsonFileRepo）：
//      CRUD、update 保留 createdAt、并发保存不互丢、list 一定是数组（防 await 漏写）
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const APP = path.join(__dirname, '..');
const core = require(path.join(APP, 'src/core/presets'));
const { createPresetStore } = require(path.join(APP, 'src/storage/presetStore'));
const { JsonFileRepo } = require(path.join(APP, 'src/storage/metadata'));
const { TOOL_LIMITS } = require(path.join(APP, 'src/engine/tools'));

let passed = 0;
let failed = 0;
function ok(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (e) {
    failed++;
    console.error('  ✗ ' + name + '\n    ' + (e.message || e));
  }
}
async function okAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (e) {
    failed++;
    console.error('  ✗ ' + name + '\n    ' + (e.message || e));
  }
}

// ---- 测试夹具：工具池与用户 ----
const MAIN_MODEL = 'main-model';
const SUB_MODEL_A = 'm_11112222';
const SUB_MODEL_B = 'm_33334444';
const MAIN_AGENT = 'main-agent';
const SUB_AGENT = 'a_55556666';

// 与 engine/llm.modelToolEntries() + engine/agent.agentToolEntries() 同形状
const CATALOG = [
  { id: MAIN_MODEL, kind: 'model', label: '主模型' },
  { id: SUB_MODEL_A, kind: 'model', label: 'deepseek-v3' },
  { id: SUB_MODEL_B, kind: 'model', label: 'glm-4.6' },
  { id: MAIN_AGENT, kind: 'agent', label: '主 agent' },
  { id: SUB_AGENT, kind: 'agent', label: '本地 agent' }
];

const ALICE = { id: 'u-alice', username: 'alice', role: 'developer' };
const BOB = { id: 'u-bob', username: 'bob', role: 'developer' };
const ROOT = { id: 'u-root', username: 'root', role: 'admin' };
const VERA = { id: 'u-vera', username: 'vera', role: 'viewer' };
const LOCAL = { id: 'local', username: 'local', displayName: '本地模式', role: 'owner' };

/** 造一条组合实体（默认合法、可用） */
function preset(over) {
  return Object.assign({
    id: core.newPresetId(),
    name: '严格评审',
    scope: 'personal',
    owner: ALICE.username,
    models: [MAIN_MODEL, SUB_MODEL_A],
    agents: [SUB_AGENT],
    viaAgent: true,
    arbitrator: true,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z'
  }, over || {});
}

/** 内存版 MetadataRepo：async=true 时每个方法都返回 Promise（模拟 postgres），false 时同步（模拟 JSON） */
function memoryMeta(opts) {
  const o = opts || {};
  const data = new Map();
  const keyOf = (collection, id) => String(collection) + '|' + String(id);
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const base = {
    put(collection, obj) {
      if (!obj || !obj.id) throw new Error('metadata 对象缺少 id');
      data.set(keyOf(collection, obj.id), clone(obj));
      return obj;
    },
    get(collection, id) {
      const hit = data.get(keyOf(collection, id));
      return hit ? clone(hit) : null;
    },
    delete(collection, id) { data.delete(keyOf(collection, id)); },
    list(collection) {
      const out = [];
      for (const [k, v] of data) {
        if (k.startsWith(String(collection) + '|')) out.push(clone(v));
      }
      return out;
    }
  };
  if (o.async === false) return base;
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const wrap = (fn) => async (...args) => { await tick(); return fn(...args); };
  return { put: wrap(base.put), get: wrap(base.get), delete: wrap(base.delete), list: wrap(base.list) };
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'argus-preset-'));
}

// =====================================================================
(async () => {
  console.log('评审组合数据层测试（presets 纯逻辑 + presetStore）');

  // ---------------- ① id 生成 ----------------
  console.log('\n-- id 生成 --');
  ok('id 形如 ps_ + 8 位小写 hex（与 PRD、文件名口径一致）', () => {
    for (let i = 0; i < 50; i++) {
      const id = core.newPresetId();
      assert.ok(core.PRESET_ID_RE.test(id), `id 不合规：${id}`);
      assert.strictEqual(id.length, 11);
      assert.strictEqual(id, id.toLowerCase(), '必须是全小写 hex（大小写会让同一 id 变成两个文件）');
    }
  });
  ok('批量生成的 id 互不重复（300 个）', () => {
    const seen = new Set();
    for (let i = 0; i < 300; i++) seen.add(core.newPresetId());
    assert.strictEqual(seen.size, 300);
  });
  ok('PRESET_ID_RE 不接受伪造 id（防止拿名字当 id 用）', () => {
    for (const bad of ['ps_1234567', 'ps_1234567g', 'PS_12345678', 'ps_123456789', '严格评审', '']) {
      assert.ok(!core.PRESET_ID_RE.test(bad), `不该通过：${bad}`);
    }
  });

  // ---------------- ② normalizePreset ----------------
  console.log('\n-- normalizePreset：校验与归一 --');
  ok('合法输入：默认 scope=personal、viaAgent=false、模型 >=2 才保留仲裁', () => {
    const r = core.normalizePreset({ name: '  严格评审  ', models: [MAIN_MODEL, SUB_MODEL_A], agents: [SUB_AGENT] });
    assert.ok(r.value, JSON.stringify(r));
    assert.strictEqual(r.value.name, '严格评审', 'name 必须去首尾空白');
    assert.strictEqual(r.value.scope, 'personal');
    assert.strictEqual(r.value.viaAgent, false, '未传 viaAgent 就是不走深读');
    assert.strictEqual(r.value.arbitrator, false, '未传 arbitrator 就不开仲裁');
    assert.strictEqual(r.normalized, undefined, '用户没要求开仲裁时不该回 normalized');
  });

  ok('中文与 emoji 名称允许（只禁控制字符）', () => {
    const r = core.normalizePreset({ name: '严格评审🔥（双模型+仲裁）✅', models: [MAIN_MODEL] });
    assert.ok(r.value, JSON.stringify(r));
    assert.strictEqual(r.value.name, '严格评审🔥（双模型+仲裁）✅');
  });

  ok('空名 / 纯空格 → PRESET_NAME_REQUIRED（field=name，供前端高亮）', () => {
    for (const name of ['', '   ', null, undefined]) {
      const r = core.normalizePreset({ name, models: [MAIN_MODEL] });
      assert.strictEqual(r.reason, core.REASON.NAME_REQUIRED, `name=${JSON.stringify(name)}`);
      assert.strictEqual(r.field, 'name');
      assert.ok(r.error.includes('组合名称必填'), r.error);
    }
  });

  ok('名称超 40 字 → 报错并告知当前字数', () => {
    const r = core.normalizePreset({ name: '名'.repeat(41), models: [MAIN_MODEL] });
    assert.strictEqual(r.reason, core.REASON.NAME_REQUIRED);
    assert.ok(r.error.includes('41'), r.error);
    const okRange = core.normalizePreset({ name: '名'.repeat(40), models: [MAIN_MODEL] });
    assert.ok(okRange.value, '正好 40 字应当通过');
  });

  ok('名称含控制字符（换行/制表）→ PRESET_NAME_INVALID，不允许「两行名字」', () => {
    for (const name of ['严格\n评审', '严格\t评审', '严\u0007格']) {
      const r = core.normalizePreset({ name, models: [MAIN_MODEL] });
      assert.strictEqual(r.reason, core.REASON.NAME_INVALID, JSON.stringify(name));
      assert.strictEqual(r.field, 'name');
    }
  });

  ok('scope 只能是 personal / team（其余一律拒绝，不默认吞掉）', () => {
    for (const scope of ['global', 'PERSONAL', 'shared', 'everyone']) {
      const r = core.normalizePreset({ name: 'x', scope, models: [MAIN_MODEL] });
      assert.strictEqual(r.reason, core.REASON.BAD_SCOPE, `scope=${scope}`);
      assert.strictEqual(r.field, 'scope');
      assert.ok(r.error.includes('personal'), r.error);
    }
    for (const scope of ['personal', 'team', ' personal ']) {
      const r = core.normalizePreset({ name: 'x', scope, models: [MAIN_MODEL] });
      assert.strictEqual(r.value.scope, scope.trim(), '首尾空白归一，不因多一个空格就拒绝');
    }
  });

  ok('一个工具都没选 → PRESET_NO_TOOL', () => {
    for (const input of [{ name: 'x' }, { name: 'x', models: [], agents: [] }, { name: 'x', models: ['  '], agents: null }]) {
      const r = core.normalizePreset(input);
      assert.strictEqual(r.reason, core.REASON.NO_TOOL, JSON.stringify(input));
      assert.ok(r.error.includes('至少要选一个'), r.error);
    }
  });

  // 【v2.19 变更（T05）】上限从「说明 3 / 检查 6」统一成 SAFETY_MAX_TOOLS=20（只防呆，不是能力限制）。
  //   为什么保留一道上限：脚本/坏客户端可能把整池塞进一次请求，20 是「明显不正常」的界线；
  //   为什么是 20 而不是 3/6：多选几个是用户自己付钱买的质量，产品不该替他砍。
  ok(`工具总数上限 = SAFETY_MAX_TOOLS ${TOOL_LIMITS.check} 个（超一个都不行，正好 20 个通过）`, () => {
    const ids = (n) => Array.from({ length: n }, (_, i) => 'm_' + String(i).padStart(8, '0'));
    const over = core.normalizePreset({ name: 'x', models: ids(21) });
    assert.strictEqual(over.reason, core.REASON.TOO_MANY);
    assert.ok(over.error.includes('21'), over.error);
    assert.ok(over.error.includes('20'), '文案要写清上限是多少：' + over.error);
    const full = core.normalizePreset({ name: 'x', models: ids(19), agents: ['main-agent'] });
    assert.ok(full.value, JSON.stringify(full));
    assert.strictEqual(full.value.models.length + full.value.agents.length, 20);
  });

  ok('数组去重且保序（同一 id 勾两次不会跑两遍）', () => {
    const r = core.normalizePreset({
      name: 'x',
      models: [SUB_MODEL_A, MAIN_MODEL, SUB_MODEL_A],
      agents: [SUB_AGENT, SUB_AGENT]
    });
    assert.deepStrictEqual(r.value.models, [SUB_MODEL_A, MAIN_MODEL], '保留用户勾选顺序、重复只留首次');
    assert.deepStrictEqual(r.value.agents, [SUB_AGENT]);
  });

  ok('同一个 id 同时出现在 models 与 agents → 只保留在 models 里（不许重复跑）', () => {
    const r = core.normalizePreset({ name: 'x', models: [MAIN_MODEL], agents: [MAIN_MODEL, SUB_AGENT] });
    assert.deepStrictEqual(r.value.models, [MAIN_MODEL]);
    assert.deepStrictEqual(r.value.agents, [SUB_AGENT]);
  });

  // 【v2.19 变更（T02）】仲裁门槛从「模型数 ≥2」改成「**工具数 ≥2**」。
  //   为什么改：1 模型 + 1 Agent 会对同一问题给出措辞不同的发现（mergeFindings 的 detectedBy 的 +
  //   就是为跨评审器重复准备的），同样需要终审合并；而旧口径下「2 模型 + 0 agent」被判 single，
  //   仲裁永不触发，界面却显示「并行 ×2」—— 两个真相。改动点：core/presets.js + engine/detector.js 两处。
  ok('arbitrator + 1 模型 1 Agent（2 个工具）→ 保留 true（门槛按工具数，不按模型数）', () => {
    const r = core.normalizePreset({ name: 'x', models: [MAIN_MODEL], agents: [SUB_AGENT], arbitrator: true });
    assert.strictEqual(r.value.arbitrator, true, '2 个评审器就有可合并的对象，不该被强制关掉');
    assert.strictEqual(r.normalized, undefined);
  });

  ok('arbitrator 但只有 1 个工具 → 归一为 false 并回 normalized（不静默改写）', () => {
    const r = core.normalizePreset({ name: 'x', models: [MAIN_MODEL], agents: [], arbitrator: true });
    assert.strictEqual(r.value.arbitrator, false, '只有一个评审器时仲裁无意义，服务端必须强制关掉');
    assert.deepStrictEqual(r.normalized, { arbitrator: false }, '必须告知前端「被改写了」');
  });

  ok('arbitrator + 2 个模型 → 保留 true', () => {
    const r = core.normalizePreset({ name: 'x', models: [MAIN_MODEL, SUB_MODEL_A], arbitrator: true });
    assert.strictEqual(r.value.arbitrator, true);
    assert.strictEqual(r.normalized, undefined);
  });

  ok('arbitrator + 2 个 Agent（无模型）→ 保留 true（终审交给第一个 agent）', () => {
    const r = core.normalizePreset({ name: 'x', models: [], agents: [MAIN_AGENT, SUB_AGENT], arbitrator: true });
    assert.strictEqual(r.value.arbitrator, true);
    assert.strictEqual(r.value.arbitratorTool, MAIN_AGENT, '无模型时默认仲裁者是第一个 agent');
  });

  // ---- v2.19（T02）：arbitratorTool / sessionReuse 的归一 ----
  ok('arbitratorTool 缺省：取组合里第一个模型', () => {
    const r = core.normalizePreset({ name: 'x', models: [MAIN_MODEL, SUB_MODEL_A], arbitrator: true });
    assert.strictEqual(r.value.arbitratorTool, MAIN_MODEL);
  });
  ok('arbitratorTool 显式指定组合内的 agent → 保留', () => {
    const r = core.normalizePreset({ name: 'x', models: [MAIN_MODEL], agents: [SUB_AGENT], arbitrator: true, arbitratorTool: SUB_AGENT });
    assert.strictEqual(r.value.arbitratorTool, SUB_AGENT);
  });
  ok('arbitratorTool 不在 models ∪ agents 内 → 400 ARBITRATOR_NOT_IN_PRESET（不猜）', () => {
    const r = core.normalizePreset({ name: 'x', models: [MAIN_MODEL, SUB_MODEL_A], arbitrator: true, arbitratorTool: 'm_deadbeef' });
    assert.strictEqual(r.reason, 'PRESET_ARBITRATOR_NOT_IN_PRESET');
    assert.strictEqual(r.field, 'arbitratorTool');
    assert.ok(/不在组合里/.test(r.error), r.error);
  });
  ok('sessionReuse 缺字段 = false（天然兼容老组合）', () => {
    assert.strictEqual(core.normalizePreset({ name: 'x', models: [MAIN_MODEL] }).value.sessionReuse, false);
  });
  ok('sessionReuse: true 原样保留；非布尔一律归一成布尔', () => {
    assert.strictEqual(core.normalizePreset({ name: 'x', models: [MAIN_MODEL], sessionReuse: true }).value.sessionReuse, true);
    assert.strictEqual(core.normalizePreset({ name: 'x', models: [MAIN_MODEL], sessionReuse: 'yes' }).value.sessionReuse, true);
    assert.strictEqual(core.normalizePreset({ name: 'x', models: [MAIN_MODEL], sessionReuse: 0 }).value.sessionReuse, false);
  });

  ok('只有本地 agent、没有模型：viaAgent 可为 true，只有 1 个工具时仲裁 false', () => {
    const r = core.normalizePreset({ name: 'x', models: [], agents: [MAIN_AGENT], viaAgent: true, arbitrator: true });
    assert.strictEqual(r.value.viaAgent, true);
    assert.strictEqual(r.value.arbitrator, false);
  });

  // ---------------- ③ 重名交叉 ----------------
  console.log('\n-- 重名判定：名字唯一域 = 保存者可见集合 --');
  const MY_PERSONAL = preset({ id: 'ps_00000001', name: '严格评审', scope: 'personal', owner: ALICE.username });
  const OTHER_PERSONAL = preset({ id: 'ps_00000002', name: '严格评审', scope: 'personal', owner: BOB.username });
  const TEAM_ONE = preset({ id: 'ps_00000003', name: '团队标配', scope: 'team', owner: BOB.username });
  const ALL = [MY_PERSONAL, OTHER_PERSONAL, TEAM_ONE];

  ok('我存 personal：撞上自己的 personal → 报重名', () => {
    const hit = core.findNameConflict({ name: '严格评审', scope: 'personal', owner: ALICE.username }, ALL);
    assert.strictEqual(hit && hit.id, MY_PERSONAL.id);
  });
  ok('我存 personal：撞上 **team** 组合 → 也报重名（team 对我可见，同名会造成解析歧义）', () => {
    const hit = core.findNameConflict({ name: '团队标配', scope: 'personal', owner: ALICE.username }, ALL);
    assert.strictEqual(hit && hit.id, TEAM_ONE.id);
  });
  ok('我存 personal：撞上**别人的 personal** → 允许同名（彼此不可见，互不影响）', () => {
    const onlyOther = [OTHER_PERSONAL];
    assert.strictEqual(core.findNameConflict({ name: '严格评审', scope: 'personal', owner: ALICE.username }, onlyOther), null);
  });
  ok('我存 team：撞上**别人的 personal** → 也报重名（team 名必须全局唯一，否则我保存后自己解析会歧义）', () => {
    const hit = core.findNameConflict({ name: '严格评审', scope: 'team', owner: ALICE.username }, ALL);
    assert.strictEqual(hit && hit.id, MY_PERSONAL.id, '取第一个命中即可（都是重名）');
    const onlyOther = core.findNameConflict({ name: '严格评审', scope: 'team', owner: ALICE.username }, [OTHER_PERSONAL]);
    assert.strictEqual(onlyOther && onlyOther.id, OTHER_PERSONAL.id);
  });
  ok('我存 team：撞上 team → 报重名', () => {
    const hit = core.findNameConflict({ name: '团队标配', scope: 'team', owner: ALICE.username }, ALL);
    assert.strictEqual(hit && hit.id, TEAM_ONE.id);
  });
  ok('update 时排除自身（改自己的名字不该跟自己撞）', () => {
    const hit = core.findNameConflict(
      { id: MY_PERSONAL.id, name: '严格评审', scope: 'personal', owner: ALICE.username },
      ALL
    );
    assert.strictEqual(hit, null, '排除自身后没有别的同名组合');
    const hit2 = core.findNameConflict(
      { id: MY_PERSONAL.id, name: '严格评审', scope: 'personal', owner: ALICE.username },
      ALL, { excludeId: MY_PERSONAL.id }
    );
    assert.strictEqual(hit2, null);
  });
  ok('update 排除自身后仍能发现**别人**的同名 team 组合', () => {
    const otherTeam = preset({ id: 'ps_00000004', name: '严格评审', scope: 'team', owner: BOB.username });
    const hit = core.findNameConflict(
      { id: MY_PERSONAL.id, name: '严格评审', scope: 'personal', owner: ALICE.username },
      [MY_PERSONAL, otherTeam]
    );
    assert.strictEqual(hit && hit.id, otherTeam.id);
  });
  ok('名字比较：trim 后精确匹配，大小写敏感（不做模糊、不做忽略大小写）', () => {
    assert.ok(core.findNameConflict({ name: ' 严格评审 ', scope: 'personal', owner: ALICE.username }, ALL), 'trim 后应命中');
    assert.strictEqual(core.findNameConflict({ name: '严格评', scope: 'personal', owner: ALICE.username }, ALL), null, '前缀不命中');
    const mixed = [preset({ id: 'ps_00000005', name: 'Review', scope: 'team' })];
    assert.strictEqual(core.findNameConflict({ name: 'review', scope: 'team', owner: ALICE.username }, mixed), null);
  });
  ok('重名错误体：交代「哪个 scope 占用了」且 field=name', () => {
    const hit = core.findNameConflict({ name: '团队标配', scope: 'personal', owner: ALICE.username }, ALL);
    const err = core.nameConflictError(hit);
    assert.strictEqual(err.reason, core.REASON.NAME_TAKEN);
    assert.strictEqual(err.field, 'name');
    assert.ok(err.error.includes('团队标配') && err.error.includes('团队'), err.error);
    assert.strictEqual(err.conflict.scope, 'team');
  });

  // ---------------- ④ deriveMode（与引擎同源） ----------------
  console.log('\n-- deriveMode：与 detector 的 effectiveMode 同源 --');
  ok('四象限：双模型+agent=并行 / 单模型=单模型 / 只有 agent=agent / 空=agent', () => {
    assert.strictEqual(core.deriveMode([MAIN_MODEL, SUB_MODEL_A], [SUB_AGENT]), 'parallel');
    assert.strictEqual(core.deriveMode([MAIN_MODEL], []), 'single');
    assert.strictEqual(core.deriveMode([], [SUB_AGENT]), 'agent');
    assert.strictEqual(core.deriveMode([], []), 'agent');
    assert.strictEqual(core.deriveMode(['m1', 'm2'], ['a1']), 'parallel', '两个模型+一个 agent 仍是并行');
  });
  ok('也接受整个 preset（设计 §1.4 的 deriveMode(preset) 写法）', () => {
    assert.strictEqual(core.deriveMode({ models: [MAIN_MODEL, SUB_MODEL_A], agents: [SUB_AGENT] }), 'parallel');
    assert.strictEqual(core.deriveMode({ models: [MAIN_MODEL], agents: [] }), 'single');
  });
  ok('viaAgent 不参与 mode 推导（它只管说明侧深读，检查侧看 agents[] 是否非空）', () => {
    // 同样是「1 模型 + 1 agent」，viaAgent 开或关都必须是 parallel
    assert.strictEqual(core.deriveMode({ models: [MAIN_MODEL], agents: [SUB_AGENT], viaAgent: false }), 'parallel');
    assert.strictEqual(core.deriveMode({ models: [MAIN_MODEL], agents: [SUB_AGENT], viaAgent: true }), 'parallel');
  });
  ok('公式与 engine/detector.js 的 effectiveMode **逐字同源**（源码级比对，防两处漂移）', () => {
    // 结构：A.length && B.length ? 'parallel' : (A.length ? 'single' : 'agent')
    const re = /([A-Za-z_$][\w$]*)\.length\s*&&\s*([A-Za-z_$][\w$]*)\.length\s*\?\s*'parallel'\s*:\s*\(\s*\1\.length\s*\?\s*'single'\s*:\s*'agent'\s*\)/;
    const detSrc = fs.readFileSync(path.join(APP, 'src/engine/detector.js'), 'utf8');
    const preSrc = fs.readFileSync(path.join(APP, 'src/core/presets.js'), 'utf8');
    const detHit = re.exec(detSrc);
    const preHit = re.exec(preSrc);
    assert.ok(detHit, 'detector.js 里找不到 effectiveMode 的三态公式 —— 若是有意改动，请同步 core/presets.deriveMode');
    assert.ok(preHit, 'presets.js 里找不到 deriveMode 的三态公式');
    const canon = (s) => s.replace(/\s+/g, '').replace(/[A-Za-z_$][\w$]*\.length/g, 'N.length');
    assert.strictEqual(canon(preHit[0]), canon(detHit[0]), '两处公式必须完全同构');
  });

  // ---------------- ⑤ presetToolIds ----------------
  console.log('\n-- presetToolIds：说明侧截前 3、检查侧全量 --');
  const FIVE = preset({
    name: '五工具组合',
    models: [MAIN_AGENT === '' ? '' : SUB_MODEL_A, MAIN_MODEL, SUB_MODEL_B],
    agents: [MAIN_AGENT, SUB_AGENT],
    arbitrator: true
  });
  // 【v2.19 变更（T05）】说明侧不再截断：勾了几个就跑几个（上限只剩保存时的 SAFETY_MAX_TOOLS=20）。
  //   旧行为「说明只取前 3 个 + warnings 提示」是隐形地少做事 —— 用户付钱买的多选择优被悄悄砍掉。
  ok('检查侧 = 全量（models 在前、agents 在后，顺序即用户勾选顺序）', () => {
    const r = core.presetToolIds(FIVE, 'check');
    assert.deepStrictEqual(r.ids, [SUB_MODEL_A, MAIN_MODEL, SUB_MODEL_B, MAIN_AGENT, SUB_AGENT]);
    assert.strictEqual(r.truncated, undefined, '检查侧从来不截断');
  });
  ok('说明侧同样是**全量**（5 个工具 → 5 个 id，不再取前 3，也不再产生 truncated）', () => {
    const r = core.presetToolIds(FIVE, 'explain', CATALOG);
    assert.strictEqual(r.error, undefined);
    assert.deepStrictEqual(r.ids, [SUB_MODEL_A, MAIN_MODEL, SUB_MODEL_B, MAIN_AGENT, SUB_AGENT],
      '顺序与勾选一致，一个都不能少');
    assert.strictEqual(r.truncated, undefined, '说明侧不再有截断明细');
  });
  ok('说明侧与检查侧展开结果逐字相同（两个 kind 不再有行为差）', () => {
    assert.deepStrictEqual(core.presetToolIds(FIVE, 'explain', CATALOG).ids, core.presetToolIds(FIVE, 'check', CATALOG).ids);
  });
  ok('组合没有工具（历史脏数据）→ PRESET_EMPTY_TOOLS 硬报错', () => {
    const r = core.presetToolIds(preset({ models: [], agents: [] }), 'explain', CATALOG);
    assert.strictEqual(r.reason, core.REASON.EMPTY_TOOLS);
    assert.ok(r.error.includes('请修复该组合'), r.error);
  });
  // truncateWarning 保留但已无生产调用点（外部触发/MCP 的响应契约里 warnings 字段还在，
  // 删函数会让第三方解析报错）。这里直接喂一份手工 truncated，钉住它仍然可用。
  ok('truncateWarning 仍可用（保留契约）：喂手工 truncated 能生成可读文案', () => {
    const fake = { total: 5, used: 3, dropped: [{ id: MAIN_AGENT, kind: 'agent' }, { id: SUB_AGENT, kind: 'agent' }] };
    const msg = core.truncateWarning(FIVE, fake, CATALOG);
    assert.ok(msg.includes('5 个工具'), msg);
    assert.ok(msg.includes('只用前 3 个'), msg);
    assert.ok(msg.includes('deepseek-v3') && msg.includes('glm-4.6'), '要能点名到底用了哪几个：' + msg);
    // v2.22.8：流程图只看「勾选里有没有 agent」，不再与「深读」绑定，所以文案不再说「流程图不可用」。
    assert.ok(/不会用 agent 深读/.test(msg), 'agent 被截掉必须说清后果：' + msg);
    assert.ok(!/流程图不可用/.test(msg), '流程图已不与深读绑定，不该再吓唬用户：' + msg);
    assert.strictEqual(core.truncateWarning(FIVE, null, CATALOG), '', '没截断就没有警示');
  });
  ok('truncateWarning：只截掉模型时不该吓唬用户说流程图不可用', () => {
    const p = preset({ models: [MAIN_MODEL, SUB_MODEL_A, SUB_MODEL_B, 'm_extra'], agents: [] });
    const fake = { total: 4, used: 3, dropped: [{ id: 'm_extra', kind: 'model', label: 'm_extra' }] };
    const msg = core.truncateWarning(p, fake, CATALOG);
    assert.ok(!msg.includes('流程图不可用'), msg);
    assert.ok(msg.includes('4 个工具') && msg.includes('只用前 3 个'), msg);
  });

  // ---------------- ⑥ visibleTo / canEditPreset / resolvePreset ----------------
  console.log('\n-- 可见性 / 可写性 / 解析 --');
  ok('personal：仅 owner 本人可见', () => {
    assert.strictEqual(core.visibleTo(MY_PERSONAL, ALICE), true);
    assert.strictEqual(core.visibleTo(MY_PERSONAL, BOB), false);
    assert.strictEqual(core.visibleTo(MY_PERSONAL, ROOT), false, 'admin 也看不到别人的 personal（不越权窥探）');
  });
  ok('team：全员可见（含 viewer，可用 ≠ 可写）', () => {
    assert.strictEqual(core.visibleTo(TEAM_ONE, VERA), true);
    assert.strictEqual(core.visibleTo(TEAM_ONE, BOB), true);
  });
  ok('本地模式（无 auth / user.id=local）→ 全部可见', () => {
    assert.strictEqual(core.visibleTo(MY_PERSONAL, LOCAL), true);
    assert.strictEqual(core.visibleTo(OTHER_PERSONAL, LOCAL), true);
    assert.strictEqual(core.visibleTo(MY_PERSONAL, null), true);
  });
  ok('可写：personal 本人可改（本地模式全可改）', () => {
    assert.strictEqual(core.canEditPreset(MY_PERSONAL, ALICE), true);
    assert.strictEqual(core.canEditPreset(MY_PERSONAL, BOB), false);
    assert.strictEqual(core.canEditPreset(MY_PERSONAL, LOCAL), true);
  });
  ok('可写：team 需要 admin+（developer 能看不能改）', () => {
    assert.strictEqual(core.canEditPreset(TEAM_ONE, ROOT), true);
    assert.strictEqual(core.canEditPreset(TEAM_ONE, ALICE), false);
    assert.strictEqual(core.canEditPreset(TEAM_ONE, VERA), false, 'viewer 连改的念头都不该有');
  });

  ok('解析：ID 命中（ps_xxx 直查）', () => {
    const r = core.resolvePreset(MY_PERSONAL.id, ALL, ALICE);
    assert.strictEqual(r.preset && r.preset.id, MY_PERSONAL.id);
  });
  ok('解析：ID 指向**别人的 personal** → 按「不存在」处理（不泄漏存在性）', () => {
    const r = core.resolvePreset(OTHER_PERSONAL.id, ALL, ALICE);
    assert.strictEqual(r.reason, core.REASON.NOT_FOUND);
    assert.ok(!r.candidates);
    assert.ok(!JSON.stringify(r).includes('bob'), '错误体不许透露 owner 是谁');
  });
  ok('解析：名字 0 条 → PRESET_NOT_FOUND，文案带名字', () => {
    const r = core.resolvePreset('不存在的组合', ALL, ALICE);
    assert.strictEqual(r.reason, core.REASON.NOT_FOUND);
    assert.ok(r.error.includes('不存在的组合'), r.error);
  });
  ok('解析：名字 >=2 条（我的 personal + 同名 team）→ PRESET_NAME_AMBIGUOUS 并给出可用 ID', () => {
    const dupTeam = preset({ id: 'ps_00000006', name: '严格评审', scope: 'team', owner: BOB.username });
    const r = core.resolvePreset('严格评审', [MY_PERSONAL, dupTeam], ALICE);
    assert.strictEqual(r.reason, core.REASON.NAME_AMBIGUOUS);
    assert.ok(r.error.includes('严格评审') && r.error.includes('组合 ID'), r.error);
    assert.deepStrictEqual(r.candidates, [MY_PERSONAL.id, dupTeam.id]);
    assert.ok(r.error.includes(MY_PERSONAL.id), '文案里要直接给出可复制的 ID');
  });
  ok('解析：名字命中 1 条 → 直接用（trim 后精确匹配）', () => {
    const r = core.resolvePreset('  严格评审  ', ALL, ALICE);
    assert.strictEqual(r.preset && r.preset.id, MY_PERSONAL.id);
  });
  ok('解析：不可见的 personal 不参与名字匹配（0 条 → NOT_FOUND，而不是歧义）', () => {
    const r = core.resolvePreset('严格评审', [OTHER_PERSONAL], ALICE);
    assert.strictEqual(r.reason, core.REASON.NOT_FOUND);
  });
  ok('解析：空 ref → PRESET_EMPTY「请先选择一个评审组合」', () => {
    for (const ref of ['', '   ', null, undefined]) {
      const r = core.resolvePreset(ref, ALL, ALICE);
      assert.strictEqual(r.reason, core.REASON.EMPTY);
      assert.ok(r.error.includes('请先选择'), r.error);
    }
  });
  ok('解析：名字大小写敏感（不猜用户想选哪个）', () => {
    const upper = [preset({ id: 'ps_00000007', name: 'Review', scope: 'team' })];
    assert.strictEqual(core.resolvePreset('review', upper, ALICE).reason, core.REASON.NOT_FOUND);
    assert.strictEqual(core.resolvePreset('Review', upper, ALICE).preset.id, 'ps_00000007');
  });

  // ---------------- ⑦ 引用失效 ----------------
  console.log('\n-- 引用失效：硬失败判定 --');
  ok('全部工具都在池子里 → ok:true、missing 为空', () => {
    const r = core.validateRefs(preset({ models: [MAIN_MODEL, SUB_MODEL_A], agents: [SUB_AGENT] }), CATALOG);
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(r.missing, []);
  });
  ok('模型被删/停用（不在 modelToolEntries 里）→ STALE + missing[model]', () => {
    const p = preset({ name: '严格评审', models: [MAIN_MODEL, 'm_deleted'], agents: [SUB_AGENT] });
    const r = core.validateRefs(p, CATALOG);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, core.REASON.STALE);
    assert.deepStrictEqual(r.missing.map((m) => m.kind + ':' + m.id), ['model:m_deleted']);
  });
  ok('agent 不可用 → missing[kind=agent]（判定与模型同源，池子是 models ∪ agents）', () => {
    const p = preset({ models: [MAIN_MODEL], agents: ['a_gone'] });
    const r = core.validateRefs(p, CATALOG);
    assert.strictEqual(r.ok, false);
    assert.deepStrictEqual(r.missing.map((m) => m.kind + ':' + m.id), ['agent:a_gone']);
  });
  ok('失效文案要能直接给人看：点名组合、点名工具、给下一步动作、说明不会自动跳过', () => {
    const p = preset({ name: '严格评审', models: ['m_deleted'], agents: ['a_gone'] });
    const r = core.validateRefs(p, CATALOG);
    assert.ok(r.error.includes('严格评审'), r.error);
    assert.ok(r.error.includes('m_deleted') && r.error.includes('a_gone'), r.error);
    assert.ok(r.error.includes('已失效'), r.error);
    assert.ok(r.error.includes('评审组合'), '要指出去哪儿修：' + r.error);
    assert.ok(r.error.includes('不会自动跳过'), '要解释为什么不降级：' + r.error);
  });
  ok('工具池为空（一个都没配）→ 所有引用都算失效（不会静默跑空）', () => {
    const r = core.validateRefs(preset({ models: [MAIN_MODEL], agents: [] }), []);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.missing.length, 1);
  });
  ok('DTO.issues 与 validateRefs.missing 同源（列表标红与实际拦截不会打架）', () => {
    const p = preset({ models: [MAIN_MODEL, 'm_deleted'], agents: [] });
    const dto = core.toDto(p, { catalog: CATALOG, user: ALICE });
    const refs = core.validateRefs(p, CATALOG);
    assert.deepStrictEqual(dto.issues, refs.missing);
    assert.strictEqual(dto.mode, 'single');
    assert.strictEqual(dto.canEdit, true);
  });

  // ---------------- ⑧ 存储层：三后端同跑 ----------------
  console.log('\n-- presetStore：三后端同跑（同步 / 异步 / 真实磁盘） --');
  const ROUNDS = [
    {
      label: '同步 meta（JsonFileRepo 语义）',
      make: () => memoryMeta({ async: false })
    },
    {
      label: '异步 meta（postgres 语义，全部返回 Promise）',
      make: () => memoryMeta()
    },
    {
      label: '真实磁盘 JsonFileRepo（tmp+rename 原子写）',
      make: () => new JsonFileRepo(tmpDir()),
      disk: true
    }
  ];

  async function storageSuite(round) {
    const meta = round.make();
    const store = createPresetStore({ meta, toolCatalog: () => CATALOG });
    const tag = '[' + round.label + '] ';

    await okAsync(tag + 'save → get 往返：字段一个不丢', async () => {
      const rec = await store.save({
        name: '严格评审', scope: 'personal', owner: ALICE.username,
        models: [MAIN_MODEL, SUB_MODEL_A], agents: [SUB_AGENT], viaAgent: true, arbitrator: true
      });
      assert.ok(core.PRESET_ID_RE.test(rec.id), 'id 必须由服务端生成：' + rec.id);
      assert.ok(rec.createdAt && rec.updatedAt, '时间戳必须落库');
      const back = await store.get(rec.id);
      assert.ok(back, '存完必须能按 id 取回');
      assert.strictEqual(back.name, '严格评审');
      assert.strictEqual(back.scope, 'personal');
      assert.strictEqual(back.owner, ALICE.username);
      assert.deepStrictEqual(back.models, [MAIN_MODEL, SUB_MODEL_A]);
      assert.deepStrictEqual(back.agents, [SUB_AGENT]);
      assert.strictEqual(back.viaAgent, true);
      assert.strictEqual(back.arbitrator, true);
      assert.strictEqual(back.createdAt, rec.createdAt);
    });

    await okAsync(tag + 'list() 一定是数组（异步 meta 下漏写 await 会立刻炸在这一步）', async () => {
      const all = await store.list();
      assert.ok(Array.isArray(all), '拿到的不是数组，说明 store 里漏了 await');
      assert.ok(all.length >= 1);
      assert.ok(all.every((one) => core.PRESET_ID_RE.test(one.id)));
    });

    await okAsync(tag + 'update：同 id 覆盖、createdAt 保留、updatedAt 前进', async () => {
      let tick = 0;
      const clocked = createPresetStore({
        meta,
        toolCatalog: () => CATALOG,
        now: () => '2026-12-0' + (++tick) + 'T00:00:00.000Z'
      });
      const first = await clocked.save({ name: '晨会组合', models: [MAIN_MODEL], owner: ALICE.username });
      const created = first.createdAt;
      const second = await clocked.save({
        id: first.id, name: '晨会组合（改名）', models: [MAIN_MODEL], owner: ALICE.username
      });
      assert.strictEqual(second.id, first.id, 'update 必须复用同一个 id');
      assert.strictEqual(second.createdAt, created, 'createdAt 不能被改写');
      assert.notStrictEqual(second.updatedAt, created, 'updatedAt 必须前进');
      assert.strictEqual(second.name, '晨会组合（改名）');
      const all = await store.list();
      assert.strictEqual(all.filter((one) => one.id === first.id).length, 1, 'update 不能变成两条');
      await store.remove(first.id);
    });

    await okAsync(tag + '客户端自填的非法 id 被忽略（一律由服务端生成）', async () => {
      const rec = await store.save({ id: 'my-own-id', name: '随便', models: [MAIN_MODEL], owner: ALICE.username });
      assert.ok(core.PRESET_ID_RE.test(rec.id), '不允许客户端决定文件名：' + rec.id);
      await store.remove(rec.id);
    });

    await okAsync(tag + '并发保存 8 个不同组合 → 8 个都在（这正是复用 MetadataRepo 的理由）', async () => {
      const before = (await store.list()).length;
      const jobs = [];
      for (let i = 0; i < 8; i++) {
        jobs.push(store.save({
          name: '并发组合 ' + i, models: [MAIN_MODEL], agents: [], owner: ALICE.username, scope: 'personal'
        }));
      }
      const saved = await Promise.all(jobs);
      const ids = new Set(saved.map((one) => one.id));
      assert.strictEqual(ids.size, 8, '8 次并发保存必须得到 8 个不同 id');
      const all = await store.list();
      assert.strictEqual(all.length, before + 8, '并发写不许互相覆盖/丢项');
      for (const rec of saved) {
        const back = await store.get(rec.id);
        assert.ok(back, '丢了一条：' + rec.id);
      }
      for (const rec of saved) await store.remove(rec.id);
      assert.strictEqual((await store.list()).length, before, '清理后应回到原数量');
    });

    await okAsync(tag + '两个 store 实例共享同一份 meta 并发写 → 不互相覆盖', async () => {
      const a = createPresetStore({ meta, toolCatalog: () => CATALOG });
      const b = createPresetStore({ meta, toolCatalog: () => CATALOG });
      const [x, y] = await Promise.all([
        a.save({ name: '实例A 的组合', models: [MAIN_MODEL], owner: ALICE.username }),
        b.save({ name: '实例B 的组合', models: [SUB_MODEL_A], owner: BOB.username })
      ]);
      assert.ok(await a.get(x.id));
      assert.ok(await a.get(y.id));
      await a.remove(x.id);
      await a.remove(y.id);
    });

    await okAsync(tag + 'listVisible：personal 只出本人的、team 全员可见', async () => {
      const mine = await store.save({ name: '我的组合', scope: 'personal', models: [MAIN_MODEL], owner: ALICE.username });
      const others = await store.save({ name: '别人的组合', scope: 'personal', models: [MAIN_MODEL], owner: BOB.username });
      const team = await store.save({ name: '团队组合', scope: 'team', models: [MAIN_MODEL], owner: BOB.username });
      const forAlice = (await store.listVisible(ALICE)).map((one) => one.id);
      assert.ok(forAlice.includes(mine.id), '自己的必须能看到');
      assert.ok(!forAlice.includes(others.id), '别人的 personal 不该出现');
      assert.ok(forAlice.includes(team.id), 'team 组合全员可见');
      const forViewer = (await store.listVisible(VERA)).map((one) => one.id);
      assert.ok(forViewer.includes(team.id), 'viewer 也能看到 team 组合');
      assert.ok(!forViewer.includes(mine.id));
      await store.remove(mine.id);
      await store.remove(others.id);
      await store.remove(team.id);
    });

    await okAsync(tag + 'resolve：名字 / ID 双解析，且 ID 不可见按不存在', async () => {
      const mine = await store.save({ name: '解析用组合', scope: 'personal', models: [MAIN_MODEL], owner: ALICE.username });
      const others = await store.save({ name: '解析用组合', scope: 'personal', models: [MAIN_MODEL], owner: BOB.username });
      const byId = await store.resolve(mine.id, ALICE);
      assert.strictEqual(byId.preset && byId.preset.id, mine.id);
      const byName = await store.resolve('解析用组合', ALICE);
      assert.strictEqual(byName.preset && byName.preset.id, mine.id, '跨用户同名 personal 不该造成歧义');
      const leak = await store.resolve(others.id, ALICE);
      assert.strictEqual(leak.reason, core.REASON.NOT_FOUND, '猜 ID 也看不到别人的 personal');
      const empty = await store.resolve('   ', ALICE);
      assert.strictEqual(empty.reason, core.REASON.EMPTY);
      const missing = await store.resolve('ps_ffffffff', ALICE);
      assert.strictEqual(missing.reason, core.REASON.NOT_FOUND);
      await store.remove(mine.id);
      await store.remove(others.id);
    });

    await okAsync(tag + 'remove：删掉后取不到；重复删返回 removed:false（供 API 判 404）', async () => {
      const rec = await store.save({ name: '待删组合', models: [MAIN_MODEL], owner: ALICE.username });
      const first = await store.remove(rec.id);
      assert.deepStrictEqual(first, { removed: true, id: rec.id });
      assert.strictEqual(await store.get(rec.id), null);
      const second = await store.remove(rec.id);
      assert.strictEqual(second.removed, false);
      const bogus = await store.remove('不是id');
      assert.strictEqual(bogus.removed, false);
    });

    await okAsync(tag + 'listDtos：mode/canEdit/issues 由服务端算好，前端不用自己比对工具池', async () => {
      const good = await store.save({
        name: '可用组合', scope: 'personal', models: [MAIN_MODEL, SUB_MODEL_A], agents: [SUB_AGENT],
        owner: ALICE.username, viaAgent: true, arbitrator: true
      });
      const stale = await store.save({
        name: '失效组合', scope: 'personal', models: [MAIN_MODEL, 'm_gone'], owner: ALICE.username
      });
      const team = await store.save({ name: '团队组合DTO', scope: 'team', models: [MAIN_MODEL], owner: BOB.username });
      const dtos = await store.listDtos(ALICE);
      const byId = new Map(dtos.map((one) => [one.id, one]));
      const d = byId.get(good.id);
      assert.strictEqual(d.mode, 'parallel', '两个模型 + 一个 agent 推导为并行');
      assert.strictEqual(d.canEdit, true);
      assert.deepStrictEqual(d.issues, []);
      const s = byId.get(stale.id);
      assert.strictEqual(s.mode, 'single');
      assert.deepStrictEqual(s.issues.map((m) => m.id), ['m_gone']);
      const t = byId.get(team.id);
      assert.strictEqual(t.canEdit, false, 'developer 不能改团队组合（canEdit 由服务端给，前端不自算）');
      assert.strictEqual((await store.checkRefs({ models: ['m_gone'], agents: [] })).ok, false);
      await store.remove(good.id);
      await store.remove(stale.id);
      await store.remove(team.id);
    });

    await okAsync(tag + 'store.save 不做业务归一（校验只在 core，避免两处规则漂移）', async () => {
      // 违规数据能落库，但 checkRefs/validateRefs 会立刻报失效 —— API 层必须在保存前调 normalizePreset
      const rec = await store.save({ name: '脏数据', models: ['m_nobody'], owner: ALICE.username });
      const back = await store.get(rec.id);
      assert.deepStrictEqual(back.models, ['m_nobody']);
      assert.strictEqual(store.checkRefs(back).ok, false);
      await store.remove(rec.id);
    });

    if (round.disk && meta.root) {
      await okAsync(tag + '落盘布局：<dataDir>/meta/presets.<id>.json（一项一个文件，名字不参与路径）', async () => {
        const rec = await store.save({ name: '路径检查/../有斜杠', models: [MAIN_MODEL], owner: ALICE.username });
        const file = path.join(meta.root, 'presets.' + rec.id + '.json');
        assert.ok(fs.existsSync(file), '应按 id 落成单文件：' + file);
        const files = fs.readdirSync(meta.root).filter((f) => f.startsWith('presets.'));
        assert.ok(files.length >= 1);
        // 关键断言：所有落盘文件名都必须只是 presets.<合法 id>.json —— 组合名绝不参与路径
        for (const f of files) {
          assert.ok(/^presets\.ps_[0-9a-f]{8}\.json$/.test(f), '出现了非 id 命名的文件：' + f);
        }
        await store.remove(rec.id);
        assert.ok(!fs.existsSync(file), '删除要真的删掉文件');
      });
    }
  }

  for (const round of ROUNDS) await storageSuite(round);

  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('测试异常：', e);
  process.exit(1);
});
