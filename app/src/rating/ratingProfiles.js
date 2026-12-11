// 已发布正文既供引擎判定，也供旧版报告投影 criteria。两种表示在发布时一起生成并校验。
'use strict';
const { createHash, randomUUID } = require('node:crypto');
const { STANDARD } = require('./ratingPolicy');
const { parseRepoId } = require('../gitlab/identity');

const names = { code: '代码实现', testing: '测试充分度', designDoc: '设计文档', security: '安全性',
  performance: '性能', compatibility: '兼容性', observability: '可观测性' };
const levels = { min: '最低', plus: '增强', best: '优秀' };
const selectorKeys = ['fileGlobs', 'categories', 'fileRoles', 'keywords'];
const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonempty = v => typeof v === 'string' && !!v.trim();
const core = id => id === 'code' || id === 'testing';

function fail(message, status = 400) { throw Object.assign(new Error(message), { status }); }
function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (!plain(v)) return v;
  return Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])]));
}
function hash(v) { return createHash('sha256').update(JSON.stringify(canonical(v))).digest('hex'); }
function fields(obj, allowed, label) {
  if (!plain(obj)) fail(label + ' 必须是对象');
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) fail(label + ' 不支持字段 ' + k);
}
function checkId(id) {
  if (!nonempty(id) || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(id)) fail('profileId 须为 1–80 位字母、数字、下划线或短横线');
  if (id === STANDARD.id) fail('内置模板只读，请使用新的 profileId');
}
function checkSelector(value, label) {
  if (nonempty(value)) return;
  fields(value, selectorKeys, label);
  if (!Object.keys(value).length) fail(label + ' 不能为空，全部适用请填 *');
  for (const [key, values] of Object.entries(value)) {
    if (!Array.isArray(values) || !values.length || !values.every(nonempty)) fail(label + '.' + key + ' 须为非空字符串列表');
  }
}
function draftFields(body) {
  fields(body, ['profileId','name','description','dimensions','gates','changeSummary','reason'], '草稿');
  const { profileId, name, description = '', dimensions, gates = [], changeSummary = '' } = body;
  checkId(profileId);
  if (body.reason !== undefined && typeof body.reason !== 'string') fail('草稿原因须为文本');
  if (!nonempty(name) || typeof description !== 'string' || typeof changeSummary !== 'string') fail('请填写模板名称，描述与修改摘要须为文本');
  if (!Array.isArray(dimensions) || !Array.isArray(gates)) fail('dimensions 和 gates 须为数组');
  for (const d of dimensions) {
    fields(d, ['id','name','clauses'], '维度');
    if (!nonempty(d.id) || (d.name !== undefined && !nonempty(d.name)) || !Array.isArray(d.clauses)) fail('维度须包含 id 和 clauses 数组');
    for (const c of d.clauses) {
      fields(c, ['id','level','description','appliesWhen','evidenceRequired'], d.id + ' 条款');
      if (![c.id,c.description,c.evidenceRequired].every(nonempty) || !Object.hasOwn(levels, c.level)) fail(d.id + ' 条款须包含 ID、档位、描述和所需证据');
      checkSelector(c.appliesWhen, c.id + '.appliesWhen');
    }
  }
  for (const g of gates) {
    fields(g, ['id','condition','threshold','scope','cap','disposition','evidenceRequired'], '闸门');
    const rule = STANDARD.gates.find(r => r.id === g.id);
    for (const k of ['scope','cap','disposition','evidenceRequired']) {
      if (k in g && rule && g[k] !== rule[k]) fail(g.id + ' 的固定字段 ' + k + ' 不可修改');
    }
    if (!nonempty(g.id) || (g.condition !== undefined && !nonempty(g.condition))) fail('闸门须包含 ID，说明须为文本');
  }
  return { profileId, name, description, dimensions, gates, changeSummary };
}

function compileDraft(body) {
  const draft = draftFields(body);
  const seen = new Set(), clauses = new Set();
  for (const d of draft.dimensions) {
    if (!Object.hasOwn(names, d.id) || seen.has(d.id)) fail('未知或重复维度 ' + d.id);
    seen.add(d.id);
    for (const c of d.clauses) {
      if (clauses.has(c.id)) fail('重复条款 ID ' + c.id);
      clauses.add(c.id);
    }
    for (const level of core(d.id) ? Object.keys(levels) : ['min']) {
      if (!d.clauses.some(c => c.level === level)) fail(d.id + ' 缺少' + levels[level] + '条款');
    }
  }
  for (const id of ['code','testing']) if (!seen.has(id)) fail('缺少核心维度 ' + id);
  const overrides = new Map();
  for (const g of draft.gates) {
    if (!STANDARD.gates.some(rule => rule.id === g.id) || overrides.has(g.id)) fail('未知或重复闸门 ' + g.id);
    if ('threshold' in g && (g.id !== 'G07' || !Number.isInteger(g.threshold) || g.threshold < 0 || g.threshold > 100)) {
      fail('仅 G07 可设置有效说明阈值，须为 0–100 整数');
    }
    overrides.set(g.id, g);
  }
  const dimensions = Object.keys(names).filter(id => seen.has(id)).map(id => {
    const d = draft.dimensions.find(d => d.id === id);
    return { ...d, name: d.name || names[id], core: core(id), criteria: d.clauses.map(c => ({
      id: c.id, level: levels[c.level], description: c.description, evidenceRequired: c.evidenceRequired,
      applicability: typeof c.appliesWhen === 'string' ? c.appliesWhen : JSON.stringify(canonical(c.appliesWhen))
    })) };
  });
  return { ...STANDARD, ...draft, dimensions, rubric: { levels, gradeOrder: STANDARD.gradeOrder },
    gates: STANDARD.gates.map(g => ({ ...g, ...overrides.get(g.id) })),
    explanationThreshold: overrides.get('G07')?.threshold ?? STANDARD.explanationThreshold };
}
function buildProfile(draft, version, actor, at) {
  const compiled = compileDraft(draft);
  const id = draft.profileId + '@v' + version;
  const record = { ...compiled, id, version, rubricVersion: id, effectiveAt: at, createdBy: actor, createdAt: at };
  delete record.contentHash;
  return { ...record, contentHash: hash(record) };
}
function validateProfile(p) {
  if (p === STANDARD) return;
  try {
    if (p.id === STANDARD.id && hash(p) === hash(STANDARD)) return;
    if (!Number.isSafeInteger(p.version) || p.version < 1 || !nonempty(p.createdBy) || !Number.isFinite(Date.parse(p.createdAt))) fail('缺少有效版本或发布记录');
    const rebuilt = buildProfile({
      profileId: p.profileId, name: p.name, description: p.description, changeSummary: p.changeSummary,
      dimensions: p.dimensions.map(({id,name,clauses}) => ({id,name,clauses})),
      gates: p.gates.map(({id,condition,threshold}) => ({id,condition,...(threshold !== undefined && {threshold})}))
    }, p.version, p.createdBy, p.createdAt);
    if (hash(rebuilt) !== hash(p)) fail('正文或内容校验值不一致');
  } catch (e) { throw Object.assign(new Error('评级标准绑定无效：' + e.message), { status: 409 }); }
}
function projectKeyOf(store) {
  if (!store) return null;
  const parsed = parseRepoId(store.repo);
  const mr = store.mr || parsed;
  if (!mr) return store.repo ? 'repo:' + store.repo : null;
  const instance = mr.instanceId || parsed?.instanceId, project = mr.projectId || parsed?.projectId;
  return instance && project ? instance + ':' + project : null;
}
function summary(p) {
  return { profileId: p.profileId || p.id, version: p.version, name: p.name || '内置代码走读标准',
    effectiveAt: p.effectiveAt, contentHash: p.contentHash };
}
function bindingId(scope, key) {
  if (scope === 'instance') return 'instance';
  if (scope !== 'project' || !nonempty(key)) fail('项目绑定须提供 projectKey，scope 须为 instance 或 project');
  return 'project:' + key.trim();
}
function createProfiles(meta, now = Date.now) {
  const get = (col, id) => meta?.get(col, id, { strict: true });
  const list = (col) => meta ? meta.list(col, { strict: true }) : [];
  const stamp = () => new Date(now()).toISOString();
  async function readVersion(profileId, version) {
    if (profileId === STANDARD.id && ['v1',1,'1'].includes(version)) return STANDARD;
    if (!nonempty(profileId) || !/^[1-9]\d*$/.test(String(version))) return null;
    const id = profileId + '@v' + version;
    const record = await get('ratingProfiles', id);
    if (record) {
      if (record.id !== id || record.profileId !== profileId) fail('绑定模板标识与正文不一致', 409);
      validateProfile(record);
    }
    return record || null;
  }
  async function resolve(store) {
    const projectKey = projectKeyOf(store);
    // 一个集合快照内选择两个范围，避免混用并发变更前后的项目、实例绑定。
    const rows = await list('ratingBindings');
    const project = projectKey && rows.find(b => b.id === 'project:' + projectKey);
    const binding = project || rows.find(b => b.id === 'instance');
    if (!binding) {
      if (store?.ratingProfile && (store.ratingProfile.id !== STANDARD.id || store.ratingProfile.version !== STANDARD.version)) {
        fail('历史产物的评级标准绑定无效', 409);
      }
      return { profile: STANDARD, bindingSource: 'builtin', projectKey };
    }
    const profile = await readVersion(binding.profileId, binding.version);
    if (!profile) fail('绑定模板版本不存在或绑定无效', 409);
    return { profile, bindingSource: project ? 'project' : 'instance', projectKey };
  }
  async function catalog(admin) {
    const profiles = [STANDARD, ...(await list('ratingProfiles'))].map(summary);
    const bindings = { instance: null, projects: Object.create(null) };
    if (!admin) return { profiles, drafts: [], bindings };
    for (const b of await list('ratingBindings')) {
      if (b.id === 'instance') bindings.instance = b;
      else if (b.id.startsWith('project:')) bindings.projects[b.id.slice(8)] = b;
    }
    return { profiles, drafts: await list('ratingDrafts'), bindings };
  }
  async function change(col, id, before, after, action, actor, reason, previous = before) {
    if (!meta) fail('评级元数据存储不可用', 409);
    const diff = {};
    for (const k of new Set([...Object.keys(previous || {}), ...Object.keys(after || {})])) {
      const a = previous?.[k] ?? null, b = after?.[k] ?? null;
      if (hash(a) !== hash(b)) diff[k] = { before: a, after: b };
    }
    const record = after || before;
    const audit = { id: randomUUID(), at: stamp(), actor, action, profileId: record.profileId, version: record.version ?? null,
      diff, reason, target: id };
    if (meta.ratingChange) await meta.ratingChange(col, id, before, after, audit);
    else {
      // 兼容只实现基础四方法的内存适配器；HTTP 已串行化配置写入。
      await meta.put('ratingAudit', audit);
      try {
        if (after) await meta.put(col, after);
        else await meta.delete(col, id);
      } catch (e) { await meta.delete('ratingAudit', audit.id); throw e; }
    }
    return after;
  }
  async function save(body, actor) {
    const d = draftFields(body);
    const previous = await get('ratingDrafts', d.profileId);
    return change('ratingDrafts', d.profileId, previous, { id: d.profileId, ...d }, 'draft', actor, body.reason || '');
  }
  async function publish(body, actor) {
    fields(body, ['profileId','reason','draftHash'], '发布');
    if (!nonempty(body.reason)) fail('请填写发布原因');
    checkId(body.profileId);
    const draft = await get('ratingDrafts', body.profileId);
    if (!draft) fail('草稿不存在', 404);
    if (body.draftHash !== undefined && body.draftHash !== hash(draft)) fail('预览后的草稿已变化，请重新读取', 409);
    const { id, ...data } = draft;
    const versions = (await list('ratingProfiles')).filter(p => p.profileId === id).sort((a,b) => b.version - a.version);
    const latest = versions[0];
    const p = buildProfile(data, (latest?.version || 0) + 1, actor, stamp());
    return change('ratingProfiles', p.id, null, p, 'publish', actor, body.reason.trim(), latest);
  }
  async function bind(body, actor, remove = false) {
    fields(body, remove ? ['scope','projectKey','reason'] : ['scope','projectKey','profileId','version','reason'], '绑定');
    if (body.reason !== undefined && typeof body.reason !== 'string') fail('绑定原因须为文本');
    const id = bindingId(body.scope, body.projectKey);
    const before = await get('ratingBindings', id);
    if (remove) {
      if (!before) fail('该范围没有绑定', 404);
      return change('ratingBindings', id, before, null, 'unbind', actor, body.reason || '');
    }
    if (!nonempty(body.reason)) fail('请填写绑定原因');
    const p = await readVersion(body.profileId, body.version);
    if (!p) fail('指定的已发布版本不存在', 404);
    const next = { id, profileId: p.profileId || p.id, version: p.version, updatedBy: actor, updatedAt: stamp() };
    const rollback = before?.profileId === next.profileId && Number(before.version) > Number(next.version);
    return change('ratingBindings', id, before, next, rollback ? 'rollback' : 'bind', actor, body.reason.trim());
  }
  async function audit() {
    return (await list('ratingAudit')).sort((a,b) => b.at.localeCompare(a.at)).slice(0,200);
  }
  return { catalog, readVersion, resolve, save, publish, bind, audit };
}
module.exports = { profileHash: hash, createProfiles, validateProfile, projectKeyOf };
