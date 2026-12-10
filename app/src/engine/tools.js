// engine/tools.js —— 「模型 / Agent 工具」的标识、指纹与可重复性校验（纯函数，零副作用）
//
// 为什么需要它：设置里可以同时配「主模型 + 若干副模型 + 主 agent + 若干副 agent」，
// 用户在每次生成/检查时可以勾选具体用哪几个。前端只传**工具 id**，服务端必须能：
//   ① 给每条配置一个稳定 id（老设置文件里没有 id，得按指纹补算）；
//   ② 在保存设置时判断「这两条其实就是同一个工具」（同 provider/模型/密钥 → 重复）；
//   ③ 在请求里校验「你勾的这个 id 是否真实存在且启用」。
//
// 指纹必须含**密钥摘要**：否则「同一个模型换一把 key 重试」会被判成重复，
// 而那恰恰是用户想配的（例如同模型两个额度不同的账号）。
//
// 目录/依赖约束：本模块不许 require engine/llm.js 或 engine/agent.js（那两个会 require 本模块）。
// 服务商预设默认值由 llm.js 启动时通过 setPresets(PROVIDERS) 注入，避免两处常量漂移。
'use strict';
const crypto = require('crypto');

// 固定 id：主模型/主 agent 在设置界面里是单例，不参与指纹计算（它们的配置字段在 settings 顶层）
const MAIN_MODEL_ID = 'main-model';
const MAIN_AGENT_ID = 'main-agent';

// 每次请求可勾选的工具数量上限。
// v2.19（T05）：取消「说明侧 3 / 检查侧 6」的能力限制 —— 那是「说了算」的上限，
// 但它挡掉的是用户**明确想跑**的组合（多选择优是他自己付钱买的质量）。
// 现在只留一道**防呆**：20 个，防止脚本把池子里所有条目一次性塞进请求（误触/坏客户端）。
// 这个常量是全项目唯一来源（core/presets.js 与本文件的校验都读它），别在别处重写数字。
const SAFETY_MAX_TOOLS = 20;
const TOOL_LIMITS = { explain: SAFETY_MAX_TOOLS, check: SAFETY_MAX_TOOLS };

// 服务商预设（与 engine/llm.js 的 PROVIDERS 同源，由 llm.js 注入；这里只放一份兜底）
let PRESETS = {
  glm: { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4.6' },
  deepseek: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' },
  custom: { baseUrl: '', model: '' }
};

// llm.js 装配时调用一次：把唯一的预设表交过来（同值不会互相漂移）
function setPresets(p) {
  if (p && typeof p === 'object') PRESETS = p;
}

function sha1Hex(s) {
  return crypto.createHash('sha1').update(String(s == null ? '' : s), 'utf8').digest('hex');
}
// 指纹里的短摘要（8 位足够区分，且不会把密钥本身写进任何地方）
function secretDigest(s) {
  return sha1Hex(s).slice(0, 8);
}

// 规范化 Base URL：去尾斜杠、协议与主机小写、去掉默认端口。
// 目的只有一个 —— 「https://API.DeepSeek.com:443/」和「https://api.deepseek.com」必须算同一个工具。
function normalizeBaseUrl(u) {
  const raw = String(u == null ? '' : u).trim();
  if (!raw) return '';
  let parsed = null;
  try { parsed = new URL(raw); } catch (e) { /* silent-ok: 不是合法 URL 时退回词法归一（下面按字符串处理） */ parsed = null; }
  if (!parsed) return raw.replace(/\/+$/, '').toLowerCase();
  const proto = String(parsed.protocol || '').toLowerCase();
  let host = String(parsed.hostname || '').toLowerCase();
  const port = String(parsed.port || '');
  const defaultPort = (proto === 'http:' && port === '80') || (proto === 'https:' && port === '443') ? '' : port;
  // hostname 里方括号是 IPv6 的写法（[::1]），URL 已带，不重复包
  if (host.includes(':') && !host.startsWith('[')) host = '[' + host + ']';
  const pathname = String(parsed.pathname || '').replace(/\/+$/, '');
  return proto + '//' + host + (defaultPort ? ':' + defaultPort : '') + pathname;
}

// 把一条模型配置（主模型或副模型）解析成「实际会用到的」四要素：
// 未填 baseUrl/model 时用服务商预设补齐 —— 否则「glm 默认地址」与「手填 glm 默认地址」会被判成两个工具。
function resolveModelDescriptor(m) {
  const src = m || {};
  const provider = String(src.provider || 'custom');
  const preset = PRESETS[provider] || PRESETS.custom || { baseUrl: '', model: '' };
  return {
    provider,
    baseUrl: normalizeBaseUrl(src.baseUrl || preset.baseUrl || ''),
    model: String(src.model || preset.model || ''),
    apiKey: String(src.apiKey || '')
  };
}

// 模型指纹：model|provider|normalizeBaseUrl|model|sha1(apiKey).slice(0,8)
function modelFingerprint(m) {
  const d = resolveModelDescriptor(m);
  return ['model', d.provider, d.baseUrl, d.model, secretDigest(d.apiKey)].join('|');
}
// 副模型的稳定 id（用户自带 id 时不覆盖，见 ensureModelId）
function modelIdOf(m) { return 'm_' + secretDigest(modelFingerprint(m)); }

// agent 指纹：agent|bridgeUrl|agent|preset|model|sha1(env||token).slice(0,8)
// 密钥摘要优先取 env（很多人把 ANTHROPIC_API_KEY 之类配在环境变量里），没有 env 才取桥接 token。
function agentFingerprint(a) {
  const src = a || {};
  const secret = String(src.env || '').trim() || String(src.token || '');
  return [
    'agent',
    normalizeBaseUrl(src.bridgeUrl || 'http://127.0.0.1:8790'),
    String(src.agent || 'auto'),
    String(src.preset || ''),
    String(src.model || ''),
    secretDigest(secret)
  ].join('|');
}
function agentIdOf(a) { return 'a_' + secretDigest(agentFingerprint(a)); }

// 名称（给人看的）：没有 name 用模型名/agent 名兜底
function modelLabelOf(m, main) {
  if (main) return '主模型' + (m && m.model ? '（' + m.model + '）' : '');
  const src = m || {};
  const d = resolveModelDescriptor(src);
  return String(src.name || d.model || d.provider || '未命名模型');
}
function agentLabelOf(a, main) {
  if (main) return '主 agent';
  const src = a || {};
  return String(src.name || src.agent || '未命名 agent');
}

// 补算 id：已有 id 就保留（老客户端可能自己发过 id，例如 e2e 里的 'rmE2E'）
function ensureModelId(m) {
  const o = Object.assign({}, m || {});
  if (!o.id) o.id = modelIdOf(o);
  return o;
}
function ensureAgentId(a) {
  const o = Object.assign({}, a || {});
  if (!o.id) o.id = agentIdOf(o);
  return o;
}

// 同 kind 内按指纹分组 → 找出重复项。
// 主模型永远参与（它总是可用的）；主 agent 只在「设置里开了主 agent」时参与
// （没开 = 它根本不参与任何评审，跟它指纹相同不构成"两条一样的东西"，否则会给
//  只配了副 agent 的用户平白报错）。
function findDuplicateTools(opts) {
  const o = opts || {};
  const models = Array.isArray(o.models) ? o.models : [];
  const agents = Array.isArray(o.agents) ? o.agents : [];

  const modelGroups = new Map(); // fp -> [{name, isMain}]
  if (o.mainModel) {
    const fp = modelFingerprint(o.mainModel);
    modelGroups.set(fp, [{ name: modelLabelOf(o.mainModel, true), isMain: true }]);
  }
  for (const m of models) {
    const fp = modelFingerprint(m);
    const list = modelGroups.get(fp) || [];
    list.push({ name: modelLabelOf(m, false), isMain: false });
    modelGroups.set(fp, list);
  }
  for (const list of modelGroups.values()) {
    if (list.length < 2) continue;
    const hit = list.some(x => x.isMain) ? list.find(x => x.isMain) : list[0];
    const other = list.find(x => x !== hit) || list[1];
    return dupError('reviewModels', hit.name, other.name);
  }

  const agentGroups = new Map();
  if (o.mainAgent) {
    const fp = agentFingerprint(o.mainAgent);
    agentGroups.set(fp, [{ name: agentLabelOf(o.mainAgent, true), isMain: true }]);
  }
  for (const a of agents) {
    const fp = agentFingerprint(a);
    const list = agentGroups.get(fp) || [];
    list.push({ name: agentLabelOf(a, false), isMain: false });
    agentGroups.set(fp, list);
  }
  for (const list of agentGroups.values()) {
    if (list.length < 2) continue;
    const hit = list.some(x => x.isMain) ? list.find(x => x.isMain) : list[0];
    const other = list.find(x => x !== hit) || list[1];
    return dupError('reviewAgents', hit.name, other.name);
  }

  // id 撞车（客户端自填 id）会让「按 id 勾选」变得不确定，同样拦下
  const dupId = duplicateIdOf(models) || duplicateIdOf(agents);
  if (dupId) {
    return {
      error: `工具标识重复：两条配置用了同一个 id（${dupId}），请重新保存让服务端重新分配`,
      field: duplicateIdOf(models) ? 'reviewModels' : 'reviewAgents',
      conflicts: [{ id: dupId }]
    };
  }
  return null;
}

function duplicateIdOf(list) {
  const seen = new Set();
  for (const x of list || []) {
    const id = x && x.id;
    if (!id) continue;
    if (seen.has(id)) return String(id);
    seen.add(id);
  }
  return null;
}

// 统一的「工具重复」错误体（文案要能直接给人看，前端会把 error 原样显示）
function dupError(field, aName, bName) {
  return {
    error: `工具重复：${aName} 与 ${bName} 的 provider/模型/密钥完全一致，请删掉一条或换一个密钥`,
    field,
    conflicts: [{ kind: field, tools: [aName, bName] }]
  };
}

// ---- 请求里的 tools 字段 ----
// 返回 { ids } 或 { error }。语义：
//   undefined / null / 空数组 → { ids: null }（完全沿用旧默认行为，老客户端不受影响）
//   非数组                    → error（不猜意图，直接 400）
//   超上限                    → error
//   重复 id                   → 去重保留首次出现顺序
function normalizeToolIds(raw, kind) {
  if (raw === undefined || raw === null) return { ids: null };
  if (!Array.isArray(raw)) return { error: `tools.${kind} 必须是数组` };
  const ids = [];
  for (const x of raw) {
    const id = String(x == null ? '' : x).trim();
    if (!id) continue;
    if (!ids.includes(id)) ids.push(id);
  }
  if (!ids.length) return { ids: null };
  const limit = TOOL_LIMITS[kind] || SAFETY_MAX_TOOLS;
  if (ids.length > limit) {
    return { error: `tools.${kind} 最多勾选 ${limit} 个工具（当前 ${ids.length} 个）` };
  }
  return { ids };
}

// 按 id 取出真实工具条目：{ picked, missing }
// entries 形如 [{id, kind, ...}]，重复 id 以第一条为准（保存时已禁止重复 id）
function pickByIds(entries, ids) {
  const idx = new Map();
  for (const e of entries || []) {
    if (!e || !e.id) continue;
    if (!idx.has(e.id)) idx.set(e.id, e);
  }
  const picked = [];
  const missing = [];
  for (const id of ids || []) {
    const e = idx.get(id);
    if (e) picked.push(e); else missing.push(id);
  }
  return { picked, missing };
}

// 按任务保存的 IDs 解析，只允许选中的条目参与。顺序直接来自请求或产物。
function selectedTools(ids, llm, agent) {
  if (!Array.isArray(ids) || !ids.length) return null;
  const models = llm && llm.modelToolEntries ? llm.modelToolEntries() : [];
  const agents = agent && agent.agentToolEntries ? agent.agentToolEntries() : [];
  const { picked, missing } = pickByIds(models.concat(agents), ids);
  if (missing.length) throw Object.assign(new Error('工具不可用：' + missing.join('、')), { status: 400 });
  return picked;
}

// 未指定复核方时按可用目录顺序选择。显式 ID 失效时交由调用方报告。
function verifierRunner(agent, id) {
  const entries = agent && agent.agentToolEntries ? agent.agentToolEntries() : [];
  const runner = entries.find(e => e.kind === 'agent' && e.cfg && e.cfg.enabled !== false && (!id || e.id === id));
  return runner ? Object.assign({}, runner, { matched: id ? 'verifier' : 'first' }) : null;
}

// 拼「工具不可用」错误体（契约：400 {error:'工具不可用：<id>'}）
function unavailable(id) { return { error: '工具不可用：' + id, field: 'tools', missing: [id] }; }

module.exports = {
  MAIN_MODEL_ID, MAIN_AGENT_ID, TOOL_LIMITS, SAFETY_MAX_TOOLS,
  setPresets, normalizeBaseUrl, resolveModelDescriptor,
  modelFingerprint, modelIdOf, agentFingerprint, agentIdOf,
  modelLabelOf, agentLabelOf, ensureModelId, ensureAgentId,
  findDuplicateTools, normalizeToolIds, pickByIds, selectedTools, verifierRunner, unavailable
};
