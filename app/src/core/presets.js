// core/presets.js —— 「评审组合（Review Preset）」的纯逻辑层
//
// 定位：组合 = 一组「谁来做评审」参数的具名打包（models / agents / viaAgent / arbitrator）。
// 本模块只做**纯计算**：id 生成、字段校验与归一、名字冲突判定、可见性、按名/ID 解析、
// 引用失效判定、mode 推导、说明侧「前 3」截断。**零 IO、零副作用**（工具池由调用方注入），
// 因此可以被单测完全覆盖，也可以被 http / trigger / mcp 三方共用同一套判定。
//
// 依赖约束：
//   · engine/tools 的 TOOL_LIMITS —— 上限只有一份，不许在别处重写 3 / 6（共享知识 6）；
//   · core/auth 的 atLeast —— 团队组合「需 admin 才能改」的角色序只有一份（共享知识 3）。
//   这两个模块都是纯函数模块，不会反向依赖本模块，无循环依赖。
'use strict';
const crypto = require('crypto');
const { TOOL_LIMITS } = require('../engine/tools');
const { atLeast } = require('./auth');

// 组合 id：系统生成，绝不接受客户端自填（客户端传的 id 只在 update 时用于定位）
const PRESET_ID_RE = /^ps_[0-9a-f]{8}$/;
// 元数据集合名（storage/metadata 的 collection —— 一项一个文件 <data>/meta/presets.ps_xxx.json）
const PRESET_COLLECTION = 'presets';
// 组合范围：personal（个人，仅本人可见）/ team（团队，全员可见）
const SCOPES = Object.freeze(['personal', 'team']);
// 名称长度上限（trim 之后计算；允许中文与 emoji，只禁控制字符）
const NAME_MAX = 40;
// 控制字符（含换行/制表）：组合名会直接进界面与日志，绝不允许
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
// id 生成冲突重试次数（32 位随机，实际不可能失败，兜底防死循环）
const ID_RETRY = 5;

// 机器可读错误码（前端按 reason 决定跳哪一页；文案另给，保证「能直接给人看」）
const REASON = Object.freeze({
  NAME_REQUIRED: 'PRESET_NAME_REQUIRED',
  NAME_INVALID: 'PRESET_NAME_INVALID',
  NAME_TAKEN: 'PRESET_NAME_TAKEN',
  NAME_AMBIGUOUS: 'PRESET_NAME_AMBIGUOUS',
  BAD_SCOPE: 'PRESET_BAD_SCOPE',
  NO_TOOL: 'PRESET_NO_TOOL',
  TOO_MANY: 'PRESET_TOO_MANY',
  BAD_TOOL: 'PRESET_BAD_TOOL',
  NOT_FOUND: 'PRESET_NOT_FOUND',
  FORBIDDEN: 'PRESET_FORBIDDEN',
  EMPTY: 'PRESET_EMPTY',
  STALE: 'PRESET_STALE',
  CONFLICT: 'PRESET_CONFLICT',
  EMPTY_TOOLS: 'PRESET_EMPTY_TOOLS',
  // v2.19（T02）：仲裁工具必须来自组合自身的 models ∪ agents
  ARBITRATOR_NOT_IN_PRESET: 'PRESET_ARBITRATOR_NOT_IN_PRESET'
});

// ---------------- 基础小工具 ----------------

/** 统一的失败返回体：{ error, reason, field? }（field 供前端高亮对应输入）。 */
function fail(reason, error, field) {
  return field ? { error, reason, field } : { error, reason };
}

/**
 * 把任意输入归一成「去空、去重、保序」的 id 数组。
 * 非数组一律视为空（不猜意图：形状不对是调用方的 bug，不该被悄悄当成"勾了一个"）。
 * @param {*} raw
 * @returns {string[]}
 */
function asIdList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const one of raw) {
    const id = String(one === null || one === undefined ? '' : one).trim();
    if (!id) continue;
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * 生成一个组合 id：ps_ + 8 位小写 hex。
 * @returns {string}
 */
function newPresetId() {
  return 'ps_' + crypto.randomBytes(4).toString('hex');
}

/**
 * 建立「工具 id → 可读名字」查表函数；查不到时退回 id 本身（绝不返回 undefined 让界面显示空白）。
 * @param {Array<{id?:string,label?:string,name?:string}>} catalog
 * @returns {(id:string)=>string}
 */
function labelLookup(catalog) {
  const map = new Map();
  for (const one of Array.isArray(catalog) ? catalog : []) {
    if (!one || !one.id) continue;
    if (!map.has(one.id)) {
      const label = one.label || one.name || one.id;
      map.set(one.id, String(label));
    }
  }
  return (id) => map.get(String(id)) || String(id);
}

// ---------------- 保存前的校验与归一 ----------------

/**
 * 校验并归一「用户提交的组合表单」。
 * 成功：`{ value, normalized? }`，value 是可直接落库的字段（不含 id / owner / 时间戳）；
 *       当 arbitrator 被服务端改写时附 `normalized: { arbitrator: false }`，让前端能提示而不是静默改写。
 * 失败：`{ error, reason, field }`。
 * @param {object} input 用户提交的表单
 * @returns {{value?:object, normalized?:object, error?:string, reason?:string, field?:string}}
 */
function normalizePreset(input) {
  const src = (input && typeof input === 'object') ? input : {};

  const name = String(src.name === null || src.name === undefined ? '' : src.name).trim();
  if (!name) return fail(REASON.NAME_REQUIRED, `组合名称必填（1~${NAME_MAX} 字）`, 'name');
  if (CONTROL_CHAR_RE.test(name)) return fail(REASON.NAME_INVALID, '组合名称不能包含换行等控制字符', 'name');
  if (name.length > NAME_MAX) {
    return fail(REASON.NAME_REQUIRED, `组合名称最多 ${NAME_MAX} 个字（当前 ${name.length} 个）`, 'name');
  }

  const rawScope = (src.scope === null || src.scope === undefined) ? '' : String(src.scope).trim();
  const scope = rawScope || 'personal';
  if (!SCOPES.includes(scope)) {
    return fail(REASON.BAD_SCOPE, '组合范围只能是 personal（个人）或 team（团队）', 'scope');
  }

  // 顺序即语义：models 在前、agents 在后 —— 展开成工具列表时按这个顺序（说明/检查同一条，共享知识 16）
  // 跨两段去重：同一个 id 出现两次会让检查侧把同一个工具跑两遍
  const seen = new Set();
  const models = [];
  for (const id of asIdList(src.models)) {
    if (seen.has(id)) continue;
    seen.add(id);
    models.push(id);
  }
  const agents = [];
  for (const id of asIdList(src.agents)) {
    if (seen.has(id)) continue;
    seen.add(id);
    agents.push(id);
  }

  const total = models.length + agents.length;
  if (!total) return fail(REASON.NO_TOOL, '至少要选一个模型或本地 agent', 'models');
  if (total > TOOL_LIMITS.check) {
    return fail(REASON.TOO_MANY, `一个组合最多 ${TOOL_LIMITS.check} 个评审工具（当前 ${total} 个）`, 'models');
  }

  const viaAgent = !!src.viaAgent;
  // v2.19（T02）：仲裁门槛从「模型数 ≥2」改成「**工具数 ≥2**」。
  //   为什么不能只数模型：1 模型 + 1 Agent 会对同一问题给出措辞不同的发现，mergeFindings 用 detectedBy
  //   的 + 连接正是为跨评审器重复准备的，同样需要合并；而「2 模型 + 0 agent」在旧口径下被判 single，
  //   仲裁永不触发，界面却显示「并行 ×2」—— 两个真相。
  //   安全性没问题：arbitrate() 开头还有 merged.length < 2 与 detectors.size < 1 两道早退，不会空烧钱。
  const wantArbitrator = !!src.arbitrator;
  const arbitrator = total >= 2 && wantArbitrator;
  // 仲裁用哪个工具：必须在组合内（models ∪ agents），否则 400 —— 不然「终审」会用到一个用户
  // 根本没选进这份组合的模型，报告里也没法解释它从哪来。
  const rawArbiterTool = String(src.arbitratorTool === null || src.arbitratorTool === undefined ? '' : src.arbitratorTool).trim();
  let arbitratorTool = '';
  if (rawArbiterTool && !models.includes(rawArbiterTool) && !agents.includes(rawArbiterTool)) {
    return fail(REASON.ARBITRATOR_NOT_IN_PRESET,
      `仲裁工具必须来自本组合内的模型或 Agent（${rawArbiterTool} 不在组合里）`, 'arbitratorTool');
  }
  if (arbitrator) {
    // 缺省：组合里第一个模型；一个模型都没选（纯 agent 组合）就用第一个 agent
    arbitratorTool = rawArbiterTool || models[0] || agents[0] || '';
  } else {
    // 仲裁关着时保留用户已选的那个（下次打开不用重选），但绝不做缺省填充
    arbitratorTool = rawArbiterTool;
  }
  // v2.19（T02）：会话复用改成组合级属性（缺字段 = false，天然兼容老组合）。
  // 全局 settings.agentSessionReuse 降级为「新建组合时的预填值」，不再影响已存在的组合。
  const sessionReuse = !!src.sessionReuse;
  const normalized = (wantArbitrator && !arbitrator) ? { arbitrator: false } : null;

  const value = { name, scope, models, agents, viaAgent, arbitrator, arbitratorTool, sessionReuse };
  return normalized ? { value, normalized } : { value };
}

// ---------------- 名字冲突（保存时挡住，而不是解析时猜） ----------------

/**
 * 取出「保存者可见集合里会参与重名判定的那一部分」。
 * personal → 我的全部 personal + 全部 team；team → 全部组合。
 * 跨用户的 personal 彼此不可见，因此允许同名（不影响任何人解析）。
 * @param {Array<object>} list 全量组合
 * @param {string} scope 待保存的 scope
 * @param {string} owner 待保存的 owner
 * @param {string} excludeId update 时排除自身
 * @returns {Array<object>}
 */
function nameConflictPool(list, scope, owner, excludeId) {
  const all = Array.isArray(list) ? list : [];
  const selfId = String(excludeId || '');
  const me = String(owner || '');
  const out = [];
  for (const one of all) {
    if (!one) continue;
    if (selfId && String(one.id || '') === selfId) continue;
    if (scope === 'team') { out.push(one); continue; }
    const isTeam = one.scope === 'team';
    const isMine = !isTeam && String(one.owner || '') === me;
    if (isTeam || isMine) out.push(one);
  }
  return out;
}

/**
 * 找出会与待保存组合重名的既有组合（不区分大小写之外的任何模糊：只做 trim 后精确比较）。
 * @param {{name?:string, scope?:string, owner?:string, id?:string}} preset 待保存的组合
 * @param {Array<object>} list 全量组合
 * @param {{excludeId?:string}} [opts]
 * @returns {object|null} 命中的既有组合，或 null
 */
function findNameConflict(preset, list, opts) {
  const p = preset || {};
  const o = opts || {};
  const name = String(p.name === null || p.name === undefined ? '' : p.name).trim();
  if (!name) return null;
  const scope = p.scope === 'team' ? 'team' : 'personal';
  const excludeId = o.excludeId || p.id || '';
  const pool = nameConflictPool(list, scope, p.owner, excludeId);
  for (const one of pool) {
    const other = String(one.name === null || one.name === undefined ? '' : one.name).trim();
    if (other === name) return one;
  }
  return null;
}

/**
 * 把重名命中结果转成可直接回给前端的错误体。
 * @param {object} hit findNameConflict 的返回值
 * @returns {{error:string, reason:string, field:string, conflict:object}}
 */
function nameConflictError(hit) {
  const h = hit || {};
  const scope = h.scope === 'team' ? 'team' : 'personal';
  const label = scope === 'team' ? '团队' : '个人';
  return {
    error: `已存在同名组合「${String(h.name || '')}」（${label}），请换一个名字`,
    reason: REASON.NAME_TAKEN,
    field: 'name',
    conflict: { id: String(h.id || ''), name: String(h.name || ''), scope }
  };
}

// ---------------- mode 推导（与引擎同源） ----------------

/**
 * 由「实际参与者」推导评审形态。
 *
 * 公式必须与 engine/detector.js 的 effectiveMode（勾选工具分支）**逐字同源**：
 *   models.length && agentRunners.length ? 'parallel' : (models.length ? 'single' : 'agent')
 * 否则会出现「组合说并行、detector 说单模型」两个真相（共享知识 8）。
 *
 * 注意：viaAgent **不参与**本推导 —— 它只管「说明侧是否走 agent 深读」；
 * 检查侧看的是 agents[] 是否非空（设计 §1.4 展开规则表）。
 *
 * @param {string[]|object} models 模型 id 数组，或直接传整个 preset（设计 §1.4 的 deriveMode(preset) 写法）
 * @param {string[]} [agents] agent id 数组
 * @returns {'parallel'|'single'|'agent'}
 */
function deriveMode(models, agents) {
  let modelList = models;
  let agentList = agents;
  if (modelList && typeof modelList === 'object' && !Array.isArray(modelList)) {
    agentList = modelList.agents;
    modelList = modelList.models;
  }
  const mList = Array.isArray(modelList) ? modelList : [];
  const aList = Array.isArray(agentList) ? agentList : [];
  return mList.length && aList.length ? 'parallel' : (mList.length ? 'single' : 'agent');
}

// ---------------- 组合 → 触发参数展开 ----------------

/**
 * 把组合展开成「本次实际要跑的工具 id」。
 *
 * v2.19（T05）：**两个 kind 完全一样 —— 全量，不再截断**。
 *   旧行为是「说明侧最多取前 3 个」：用户勾了 5 个，说明却只用 3 个，还只在响应里塞一句
 *   warnings —— 用户付钱买的多选择优被悄悄砍掉，属于「隐形地少做事」，必须废掉。
 *   上限只剩 engine/tools.js 的 SAFETY_MAX_TOOLS（20，防呆），保存时校验，展开时不再拦。
 *
 * 顺序规则（可解释性）：先 models 后 agents，各自按数组顺序 —— 与用户勾选先后一致。
 *
 * @param {object} preset 组合实体
 * @param {'explain'|'check'} kind 用途（保留参数：调用方按用途传，行为已一致）
 * @param {Array<{id:string,label?:string,kind?:string}>} [catalog] 工具池（保留参数：截断已不存在，用不到）
 * @returns {{ids?:string[], error?:string, reason?:string, field?:string}}
 */
function presetToolIds(preset, kind, catalog) {
  const p = preset || {};
  const models = asIdList(p.models);
  const agents = asIdList(p.agents);
  const all = models.concat(agents);
  const name = String(p.name === null || p.name === undefined ? '' : p.name).trim();

  if (!all.length) {
    return fail(REASON.EMPTY_TOOLS, `组合${name ? '「' + name + '」' : ''}没有可用工具，请修复该组合`, 'preset');
  }
  // 两个 kind 同一条路径：勾了几个就跑几个（上限在保存时由 TOOL_LIMITS 拦）
  return { ids: all.slice() };
}

/**
 * 把 truncated 明细翻成一句「能直接给人看」的警示（触发响应 warnings[] 的正文）。
 *
 * @deprecated v2.19（T05）：说明侧已取消截断，本函数**不再有生产调用点**（展开不再产生 truncated）。
 *   保留原因：外部触发 / MCP 的响应契约里有 warnings[] 字段，删掉这个函数就可能有人顺手删字段，
 *   让第三方解析器直接报错。下个大版本连同字段一起清。
 *
 * @param {object} preset 组合实体
 * @param {{total:number,used:number,dropped:Array<object>}} truncated
 * @param {Array<object>} [catalog] 工具池
 * @returns {string} 无截断时返回空串（调用方据此决定是否放进 warnings）
 */
function truncateWarning(preset, truncated, catalog) {
  const t = truncated || {};
  if (!t.total || !t.used) return '';
  const p = preset || {};
  const labelOf = labelLookup(catalog);
  const name = String(p.name === null || p.name === undefined ? '' : p.name).trim();
  const usedIds = asIdList(p.models).concat(asIdList(p.agents)).slice(0, t.used);
  const names = usedIds.map((id) => labelOf(id)).join('、');
  let msg = `组合${name ? '「' + name + '」' : ''}含 ${t.total} 个工具，本次生成说明只用前 ${t.used} 个`
    + `（${names}）；运行 AI 检查不受影响`;
  const agentDropped = (Array.isArray(t.dropped) ? t.dropped : []).some((d) => d && d.kind === 'agent');
  // v2.22.8：不再说「流程图不可用」—— 流程图只看「勾选里有没有 agent」（择优路径下 agent 同样逐处深读）。
  if (agentDropped) msg += `；本地 agent 不在前 ${t.used} 个，本次说明不会用 agent 深读`;
  return msg;
}

// ---------------- 可见性 / 可写性 ----------------

/**
 * 是否本地模式（未开启登录）。此时只有一个隐式 owner（auth.js: `{id:'local', role:'owner'}`），
 * 所有组合都可见可写 —— 否则本地用户会被自己的组合挡在门外。
 * @param {object|null|undefined} user
 * @returns {boolean}
 */
function isLocalUser(user) {
  if (!user) return true;
  if (user.local === true) return true;
  return String(user.id === null || user.id === undefined ? '' : user.id) === 'local';
}

/**
 * 组合对某个用户是否可见。
 * personal → 仅 owner 本人；team → 全员（含 viewer）；本地模式 → 全部可见。
 * @param {object} preset
 * @param {{id?:string,username?:string,role?:string,local?:boolean}} user
 * @returns {boolean}
 */
function visibleTo(preset, user) {
  if (!preset) return false;
  if (preset.scope === 'team') return true;
  if (isLocalUser(user)) return true;
  const me = String(user && user.username ? user.username : '');
  if (!me) return false;
  return String(preset.owner === null || preset.owner === undefined ? '' : preset.owner) === me;
}

/**
 * 组合对该用户是否可改。
 * personal → owner 本人；team → 角色 >= admin（本地模式视为唯一 owner，天然可改）。
 * @param {object} preset
 * @param {{id?:string,username?:string,role?:string,local?:boolean}} user
 * @returns {boolean}
 */
function canEditPreset(preset, user) {
  if (!preset) return false;
  if (!visibleTo(preset, user)) return false;
  if (isLocalUser(user)) return true;
  if (preset.scope === 'team') return atLeast(user && user.role, 'admin');
  return String(preset.owner === null || preset.owner === undefined ? '' : preset.owner)
    === String(user && user.username ? user.username : '');
}

// ---------------- 解析（名字 / ID） ----------------

/** 统一的「组合不存在」错误体（ID 不可见与真的不存在返回同一份，不泄漏存在性）。 */
function presetNotFound(ref) {
  return fail(REASON.NOT_FOUND, `组合不存在：${String(ref)}`, 'preset');
}

/** 统一的「没选组合」错误体。 */
function presetEmpty() {
  return fail(REASON.EMPTY, '请先选择一个评审组合', 'preset');
}

/**
 * 在「调用者可见集合」内解析组合引用（只读，不发 IO —— 全量列表由调用方给）。
 *
 * 顺序：空 → EMPTY；ID 形态 → 在可见集合内按 id 直查（不可见等同不存在）；否则按名字精确匹配
 * （不模糊、不忽略大小写）→ 0 条 NOT_FOUND / ≥2 条 NAME_AMBIGUOUS（要求改用 ID）。
 *
 * @param {string} nameOrId 组合名或组合 ID
 * @param {Array<object>} list 全量组合（本函数内部按可见性过滤）
 * @param {object} user 调用者
 * @returns {{preset?:object, error?:string, reason?:string, field?:string, candidates?:string[]}}
 */
function resolvePreset(nameOrId, list, user) {
  const ref = String(nameOrId === null || nameOrId === undefined ? '' : nameOrId).trim();
  if (!ref) return presetEmpty();

  const visible = (Array.isArray(list) ? list : []).filter((one) => visibleTo(one, user));

  if (PRESET_ID_RE.test(ref)) {
    const hit = visible.find((one) => String(one.id || '') === ref);
    if (!hit) return presetNotFound(ref);
    return { preset: hit };
  }

  const byName = visible.filter((one) => String(one.name === null || one.name === undefined ? '' : one.name).trim() === ref);
  if (!byName.length) return presetNotFound(ref);
  if (byName.length > 1) {
    const ids = byName.map((one) => String(one.id || ''));
    return {
      error: `有 ${byName.length} 个组合都叫「${ref}」，请改用组合 ID（${ids.join(' / ')}）`,
      reason: REASON.NAME_AMBIGUOUS,
      field: 'preset',
      candidates: ids
    };
  }
  return { preset: byName[0] };
}

// ---------------- 引用失效（硬失败，不静默跳过） ----------------

/**
 * 判定组合引用的工具是否都还在池子里。
 *
 * 「失效」= id 取不到。池子的取法由调用方负责（`[...llm.modelToolEntries(), ...agent.agentToolEntries()]`），
 * 这两个函数已经覆盖了「被删除 / 被停用 / 配置不完整」三种不可用情况，因此这里不需要新判定逻辑。
 *
 * @param {object} preset 组合实体
 * @param {Array<{id:string,label?:string,kind?:string}>} catalog 当前可用工具池
 * @returns {{ok:boolean, missing:Array<{kind:string,id:string,label:string}>, error?:string, reason?:string, field?:string}}
 */
function validateRefs(preset, catalog) {
  const p = preset || {};
  const labelOf = labelLookup(catalog);
  const known = new Set();
  for (const one of Array.isArray(catalog) ? catalog : []) {
    if (one && one.id) known.add(String(one.id));
  }
  const missing = [];
  for (const id of asIdList(p.models)) {
    if (!known.has(id)) missing.push({ kind: 'model', id, label: labelOf(id) });
  }
  for (const id of asIdList(p.agents)) {
    if (!known.has(id)) missing.push({ kind: 'agent', id, label: labelOf(id) });
  }
  if (!missing.length) return { ok: true, missing: [] };

  const name = String(p.name === null || p.name === undefined ? '' : p.name).trim();
  const ids = missing.map((m) => m.id).join('、');
  return {
    ok: false,
    missing,
    reason: REASON.STALE,
    field: 'preset',
    error: `组合${name ? '「' + name + '」' : ''}引用的工具已失效：${ids}`
      + '（可能已在「设置 → 其它工具」里删除或停用）。'
      + '请打开「评审组合」修复该组合后再生成（不会自动跳过，避免评审质量悄悄下降）。'
  };
}

// ---------------- 列表 DTO ----------------

/**
 * 把落盘实体转成列表 DTO（列表与预览共用同一份判定，保证「看到的」与「跑起来的」一致）。
 * @param {object} preset 落盘实体
 * @param {{catalog?:Array<object>, user?:object}} [opts]
 * @returns {object} DTO
 */
function toDto(preset, opts) {
  const p = preset || {};
  const o = opts || {};
  const refs = validateRefs(p, o.catalog);
  return {
    id: String(p.id === null || p.id === undefined ? '' : p.id),
    name: String(p.name === null || p.name === undefined ? '' : p.name),
    scope: p.scope === 'team' ? 'team' : 'personal',
    owner: String(p.owner === null || p.owner === undefined ? '' : p.owner),
    models: asIdList(p.models),
    agents: asIdList(p.agents),
    viaAgent: !!p.viaAgent,
    arbitrator: !!p.arbitrator,
    // v2.19（T02）：组合自己的可执行属性（老组合缺字段 → 空串 / false，行为与以前一致）
    arbitratorTool: String(p.arbitratorTool === null || p.arbitratorTool === undefined ? '' : p.arbitratorTool),
    sessionReuse: !!p.sessionReuse,
    mode: deriveMode(p),
    canEdit: canEditPreset(p, o.user),
    issues: refs.missing,
    createdAt: p.createdAt || null,
    updatedAt: p.updatedAt || null
  };
}

module.exports = {
  PRESET_ID_RE, PRESET_COLLECTION, SCOPES, NAME_MAX, ID_RETRY, REASON,
  newPresetId, asIdList, labelLookup,
  normalizePreset,
  nameConflictPool, findNameConflict, nameConflictError,
  deriveMode,
  presetToolIds, truncateWarning,
  isLocalUser, visibleTo, canEditPreset,
  presetNotFound, presetEmpty, resolvePreset,
  validateRefs, toDto
};
