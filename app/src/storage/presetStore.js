// storage/presetStore.js —— 「评审组合」的存储适配层（薄，只做 IO）
//
// 为什么复用 MetadataRepo 而不是自己写一份：组合是**小体积平台元数据**，与产物体量不是一个量级；
// metadata 已有 json（默认）/ sqlite / postgres 三种实现，且
//   · JsonFileRepo 是「一项一个文件 + tmp+rename」原子写 —— 两个并发的组合保存写不同文件，天然不互相覆盖
//     （这就是不选「data/presets.json 整表读改写」的唯一理由：零依赖下没有可用的进程/跨进程锁）；
//   · 切 `storage.metadata: postgres` 即可跨实例共享团队组合。
//
// 硬约束（共享知识 2，项目刚踩过 S3 异步漏 await 的坑）：
//   1. **每个方法都是 async，且内部每一次 meta 调用都 await** —— postgres 实现返回 Promise，
//      本地 JSON 实现返回同步值，`await` 对两者同样成立；
//   2. list* 拿到的一定是数组（拿到 Promise 就说明漏了 await，调用方会立刻炸在 `.filter`）；
//   3. 文件名只用 id（meta 内部做 safeId），名字绝不参与路径。
//
// 工具池通过**注入的函数**拿到（`toolCatalog: () => entries`），不在这里 require engine/llm 或 engine/agent
// —— 那两个模块 require engine/tools，presetStore → llm 会带来不必要的耦合与循环风险。
'use strict';
const presets = require('../core/presets');

const COLLECTION = presets.PRESET_COLLECTION;

/**
 * 把落盘的任意对象收敛成组合实体的形状（缺字段给默认值，多余字段丢弃）。
 * 只做形状收敛，不做业务归一（校验与归一在 core/presets.normalizePreset，避免两处规则漂移）。
 * @param {object} raw
 * @returns {object}
 */
function shapeRecord(raw) {
  const one = (raw && typeof raw === 'object') ? raw : {};
  const scope = one.scope === 'team' ? 'team' : 'personal';
  return {
    id: String(one.id === null || one.id === undefined ? '' : one.id),
    name: String(one.name === null || one.name === undefined ? '' : one.name),
    scope,
    owner: String(one.owner === null || one.owner === undefined ? '' : one.owner),
    models: presets.asIdList(one.models),
    agents: presets.asIdList(one.agents),
    viaAgent: !!one.viaAgent,
    arbitrator: !!one.arbitrator,
    // v2.19（T02）：组合自己的可执行属性。**必须在这里显式白名单**，
    // 否则 normalize 算出来的值会在落盘/读回时被抹掉（仲裁者变空串、复用恒 false）。
    arbitratorTool: String(one.arbitratorTool === null || one.arbitratorTool === undefined ? '' : one.arbitratorTool),
    sessionReuse: !!one.sessionReuse,
    createdAt: one.createdAt || null,
    updatedAt: one.updatedAt || null
  };
}

/**
 * 创建组合存储。
 * @param {{
 *   meta: object,                                  // MetadataRepo（put/get/delete/list）
 *   toolCatalog?: (()=>Array<object>)|Array<object>, // 当前工具池（函数优先，避免装配时的时序耦合）
 *   now?: () => string                             // 时钟（测试注入，默认 ISO 字符串）
 * }} deps
 * @returns {object} 全部方法都是 async 的组合存储
 */
function createPresetStore(deps) {
  const d = deps || {};
  const meta = d.meta;
  if (!meta) throw new Error('createPresetStore 需要 meta（MetadataRepo 实例）');
  const catalogOf = typeof d.toolCatalog === 'function'
    ? d.toolCatalog
    : (Array.isArray(d.toolCatalog) ? () => d.toolCatalog : () => []);
  const clock = typeof d.now === 'function' ? d.now : () => new Date().toISOString();

  /** 当前工具池（[{id,label,kind}]）。取不到就返回空数组 —— 空池意味着「全都失效」，比崩了好。 */
  function catalog() {
    const list = catalogOf();
    return Array.isArray(list) ? list : [];
  }

  /**
   * 按 id 直查（不过可见性 —— 可见性由调用方判定，store 只管存）。
   * @param {string} id
   * @returns {Promise<object|null>}
   */
  async function get(id) {
    const key = String(id === null || id === undefined ? '' : id).trim();
    if (!key) return null;
    const raw = await meta.get(COLLECTION, key);
    if (!raw || typeof raw !== 'object') return null;
    return shapeRecord(raw);
  }

  /**
   * 全量列出（未按可见性过滤）。排序稳定：updatedAt 倒序、同刻按 id 升序。
   * @returns {Promise<object[]>}
   */
  async function list() {
    const raw = await meta.list(COLLECTION);
    // 防御：同步实现要 await 才成立；万一拿到 Promise 说明实现违约，这里兜住并当作空表
    const rows = Array.isArray(raw) ? raw : [];
    const out = [];
    for (const one of rows) {
      if (!one || typeof one !== 'object') continue;
      const rec = shapeRecord(one);
      if (!presets.PRESET_ID_RE.test(rec.id)) continue;   // 坏文件/别的集合残留：跳过，不让它进界面
      out.push(rec);
    }
    out.sort((a, b) => {
      const au = String(a.updatedAt || '');
      const bu = String(b.updatedAt || '');
      if (au !== bu) return au < bu ? 1 : -1;
      return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
    });
    return out;
  }

  /**
   * 生成一个当前池子里没被占用的 id（冲突重试 <= ID_RETRY 次）。
   * @returns {Promise<string>}
   */
  async function freshId() {
    for (let i = 0; i < presets.ID_RETRY; i++) {
      const id = presets.newPresetId();
      const hit = await get(id);
      if (!hit) return id;
    }
    throw new Error('组合 ID 生成失败（连续冲突 ' + presets.ID_RETRY + ' 次）');
  }

  /**
   * 保存（新建或覆盖）。id 由服务端决定：
   *   · 传入合法 id → 视为 update（保留 createdAt）；
   *   · 未传 / 传了不合法 id → 生成新 id（客户端自填的 id 一律忽略）。
   * @param {object} input 已通过 core/presets.normalizePreset 的字段 + owner/id
   * @returns {Promise<object>} 落盘后的实体
   */
  async function save(input) {
    const src = (input && typeof input === 'object') ? input : {};
    let id = String(src.id === null || src.id === undefined ? '' : src.id).trim();
    if (!presets.PRESET_ID_RE.test(id)) id = await freshId();
    const prev = await get(id);
    const now = clock();
    const record = shapeRecord({
      id,
      name: src.name,
      scope: src.scope,
      owner: src.owner,
      models: src.models,
      agents: src.agents,
      viaAgent: src.viaAgent,
      arbitrator: src.arbitrator,
      // v2.19（T02）：组合的可执行属性必须显式搬进来 —— 漏一个就等于「保存后被静默丢弃」
      arbitratorTool: src.arbitratorTool,
      sessionReuse: src.sessionReuse,
      createdAt: (prev && prev.createdAt) || src.createdAt || now,
      updatedAt: now
    });
    await meta.put(COLLECTION, record);
    return record;
  }

  /**
   * 删除。返回是否真的删掉了一条（供 API 决定 200 还是 404）。
   * @param {string} id
   * @returns {Promise<{removed:boolean, id:string}>}
   */
  async function remove(id) {
    const key = String(id === null || id === undefined ? '' : id).trim();
    if (!presets.PRESET_ID_RE.test(key)) return { removed: false, id: key };
    const prev = await get(key);
    if (!prev) return { removed: false, id: key };
    await meta.delete(COLLECTION, key);
    return { removed: true, id: key };
  }

  /**
   * 当前用户可见的全部组合（已按可见性过滤，未转 DTO）。
   * @param {object} user
   * @returns {Promise<object[]>}
   */
  async function listVisible(user) {
    const all = await list();
    return all.filter((one) => presets.visibleTo(one, user));
  }

  /**
   * 列表 DTO（含 mode / canEdit / issues）—— API 与 MCP 共用同一份形状。
   * @param {object} user
   * @returns {Promise<object[]>}
   */
  async function listDtos(user) {
    const pool = catalog();
    const all = await listVisible(user);
    return all.map((one) => presets.toDto(one, { catalog: pool, user }));
  }

  /**
   * 解析组合引用（名字或 ID）成实体。
   * ID 形态走一次直查（不过滤可见性会把别人的 personal 组合泄漏出去），因此必须再过 visibleTo；
   * 不可见与不存在返回**同一份**错误体，不泄漏存在性。
   * @param {string} ref 组合名或组合 ID
   * @param {object} user 调用者
   * @returns {Promise<{preset?:object, error?:string, reason?:string, field?:string, candidates?:string[]}>}
   */
  async function resolve(ref, user) {
    const key = String(ref === null || ref === undefined ? '' : ref).trim();
    if (!key) return presets.presetEmpty();
    if (!presets.PRESET_ID_RE.test(key)) {
      const all = await list();
      return presets.resolvePreset(key, all, user);
    }
    const one = await get(key);
    if (!one || !presets.visibleTo(one, user)) return presets.presetNotFound(key);
    return { preset: one };
  }

  /**
   * 组合的引用失效判定（保存时与入队前都必须调）。
   * @param {object} preset
   * @returns {{ok:boolean, missing:Array<object>, error?:string, reason?:string, field?:string}}
   */
  function checkRefs(preset) {
    return presets.validateRefs(preset, catalog());
  }

  return {
    collection: COLLECTION,
    catalog,
    get,
    list,
    listVisible,
    listDtos,
    save,
    remove,
    resolve,
    checkRefs
  };
}

module.exports = { createPresetStore, COLLECTION };
