// storage/gitlabInstanceStore.js —— 「GitLab 实例」存储适配层（薄，只做 IO + 形状收敛 + 校验）
//
// 与 presetStore.js 同构（硬约束同样适用于本文件）：
//   1. **每个对外方法都是 async，且内部每一次 meta 调用都 await**（postgres 实现返回 Promise，
//      本地 JSON 实现返回同步值，await 对两者同样成立）；
//   2. list* 拿到的一定是数组；
//   3. 文件名只用 id（meta 内部做 safeId），实例名绝不参与路径。
//
// 另外三条本文件特有的纪律：
//   · `toDto()` 是**唯一**产出实例 JSON 的地方（P0-11）：token / webhookSecret 永不出现在响应里，
//     只给掩码与「是否已配置」。任何新增接口都不许自己拼实例对象。
//   · `save()` 的字段语义**逐个字段显式判断**，绝不写通用 merge（设计 §6.1）：
//       token / webhookSecret 传空串 = **不修改**（写错会把用户令牌清空）；
//       publicBaseUrl / autoReview.preset 传空串 = **清空**。两套语义方向相反，合并函数必错。
//   · 从 config.yaml 的迁移（播种）只做一次、只读不写 yaml、用户删光实例后不再长回来（§3.3 M1–M7）。
'use strict';
const crypto = require('crypto');
const identity = require('../gitlab/identity');
const secrets = require('../gitlab/secrets');
const backlink = require('../gitlab/backlink');

const COLLECTION = 'gitlabInstance';
const META_COLLECTION = 'gitlabMeta';
const CONFIG_IMPORT_ID = 'config-import';
const AUDIT_COLLECTION = 'gitlabSecretReveal';
const PRESET_COLLECTION = 'presets';

const NAME_MAX = 40;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
// 「显示 secret」节流：同一实例 10 秒内重复点击 → 429（按钮点两下不该刷出两条审计）
const REVEAL_THROTTLE_MS = 10000;
const ID_RETRY = 5;

const STATUS_STATES = Object.freeze(['ok', 'untested', 'token_invalid', 'unreachable']);
const MODES = Object.freeze(['single', 'parallel']);
const ON_ACTIONS = Object.freeze(['open', 'update', 'reopen']);

// ---------- 错误：一律带 code / status / 中文整句（前端直接显示 error） ----------
function fail(code, status, error) {
  const e = new Error(error);
  e.code = code;
  e.status = status;
  return e;
}
const ERR = {
  notFound: () => fail('INSTANCE_NOT_FOUND', 404, '找不到这个 GitLab 实例：它可能已被删除，请刷新面板。'),
  nameRequired: () => fail('INSTANCE_NAME_REQUIRED', 400, '请填写实例名称（1~40 字）。'),
  baseUrlInvalid: () => fail('INSTANCE_BASEURL_INVALID', 400, 'GitLab 地址要以 http:// 或 https:// 开头，例如 http://gitlab.example.com:8929。'),
  tokenRequired: () => fail('INSTANCE_TOKEN_REQUIRED', 400, '请填写访问令牌（在 GitLab 的「用户设置 → 访问令牌」里创建，需要 api 权限）。'),
  badMode: () => fail('INSTANCE_BAD_MODE', 400, 'mode 只能是 single 或 parallel。'),
  // 口径变更（用户拍板，比 PRD 新）：实例的组合**只能用团队组合**，personal 一律不允许。
  // 两个错误码必须分开（T15）：
  //   · 组合不存在 → 404「可能已被删除，请重新选择」；
  //   · 组合存在但不是团队 → 400「只能用团队组合…」。
  // 合成一个码的后果（实测过）：判定用 resolve/visibleTo 时，**别人建的个人组合**会被判成「不存在」，
  // 于是用户看到「可能已被删除，请重新选择」，转头去重选一个其实存在、只是别人私有的组合 —— 越走越远。
  presetNotFound: (ref) => fail('INSTANCE_PRESET_NOT_FOUND', 404,
    `组合不存在（${String(ref || '').slice(0, 40)}）：可能已被删除，请重新选择一个团队组合`),
  presetNotTeam: () => fail('INSTANCE_PRESET_NOT_TEAM', 400,
    '只能用团队组合：请到「评审组合」里把该组合改为团队可见，或另选一个团队组合'),
  revealTooFast: () => fail('INSTANCE_REVEAL_TOO_FREQUENT', 429, '显示太频繁，请 10 秒后再试'),
  saveFailed: (reason) => fail('INSTANCE_SAVE_FAILED', 500,
    `保存失败：配置没有写入磁盘（${reason}）。请检查数据目录权限后重试。`),
  storeFailed: (reason) => fail('INSTANCE_STORE_FAILED', 500, `读取 GitLab 实例失败：${reason}`)
};

function str(v) { return String(v == null ? '' : v).trim(); }

/** 名称归一：去控制字符、压空白、截到上限。返回值可能是空串（= 没填）。 */
function cleanName(v) {
  const s = String(v == null ? '' : v).replace(CONTROL_CHAR_RE, ' ').replace(/\s+/g, ' ').trim();
  return s.slice(0, NAME_MAX);
}

/** GitLab 地址归一：校验协议 + 可解析，去掉尾部斜杠。不合法返回 ''。 */
function cleanBaseUrl(v) {
  const s = str(v).replace(/\/+$/, '');
  if (!s || !/^https?:\/\//i.test(s)) return '';
  try { new URL(s); } catch (e) { return ''; }   // 只有在真的能解析时才接受
  return s;
}

/** 回链基址归一：空 = 未配置（合法的「清空」）；非空必须是 http(s)。 */
function cleanPublicBaseUrl(v) {
  const s = str(v);
  if (!s) return '';
  return backlink.normalizeBase(s);   // 非 http(s) → ''，由调用方判定是不是「填错了」
}

/** 组合里的 onActions：只留 open/update/reopen 的交集，空则默认三项。 */
function cleanOnActions(raw) {
  let arr = [];
  if (Array.isArray(raw)) arr = raw;
  else if (typeof raw === 'string') arr = raw.replace(/^\[|\]$/g, '').split(/[,;\s]+/);
  const keep = [];
  for (const one of arr) {
    const a = str(one);
    if (ON_ACTIONS.includes(a) && !keep.includes(a)) keep.push(a);
  }
  return keep.length ? keep : ON_ACTIONS.slice();
}

/** 审计记录 id：rv_<yyyyMMddHHmmss>_<6hex>。 */
function auditId(date) {
  const d = date || new Date();
  const p = (x) => String(x).padStart(2, '0');
  const ts = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `rv_${ts}_${crypto.randomBytes(3).toString('hex')}`;
}

/**
 * 把落盘的任意对象收敛成实例实体的形状（缺字段给默认值，多余字段丢弃）。
 * 老文件 / 手改文件 / 未来字段都能读，读不炸比读得全更重要。
 */
function shapeRecord(raw) {
  const one = (raw && typeof raw === 'object') ? raw : {};
  const ar = (one.autoReview && typeof one.autoReview === 'object') ? one.autoReview : {};
  const st = (one.status && typeof one.status === 'object') ? one.status : {};
  const state = STATUS_STATES.includes(str(st.state)) ? str(st.state) : 'untested';
  return {
    id: str(one.id),
    name: cleanName(one.name),
    baseUrl: str(one.baseUrl).replace(/\/+$/, ''),
    token: str(one.token),
    webhookSecret: str(one.webhookSecret),
    tokenUpdatedAt: one.tokenUpdatedAt || null,
    publicBaseUrl: str(one.publicBaseUrl),
    autoReview: {
      preset: str(ar.preset),
      mode: MODES.includes(str(ar.mode)) ? str(ar.mode) : 'single',
      explain: backlink.onOff(ar.explain, true),
      onActions: cleanOnActions(ar.onActions)
    },
    // 组合不可用的**落盘标记**（T15/T16）：'' | 'personal' | 'missing'。
    // 为什么落盘而不是每次从组合表现算：组合表读不到（存储抖动 / 迁移中途）时，
    // 现算会把「这实例的组合坏了」这条事实抹成「没问题」，用户以为修好了、实际还是坏组合。
    presetInvalid: ['personal', 'missing'].includes(str(one.presetInvalid)) ? str(one.presetInvalid) : '',
    enabled: one.enabled !== false,
    status: {
      state,
      message: String(st.message == null ? '' : st.message),
      at: st.at || null,
      // 上次「测试连接」认到的身份/版本（P0-7：用户要能确认「这把令牌是谁的」）。
      // 落盘而不是只在响应里带一次 —— 面板再次打开也要能看到上次的结论。
      identity: (st.identity && typeof st.identity === 'object')
        ? {
          username: str(st.identity.username),
          name: str(st.identity.name),
          version: str(st.identity.version)
        }
        : null
    },
    // P2-1 预留：本期只写空对象、只读回显，任何代码不得解释它
    projectOverrides: (one.projectOverrides && typeof one.projectOverrides === 'object' && !Array.isArray(one.projectOverrides))
      ? one.projectOverrides : {},
    createdAt: one.createdAt || null,
    updatedAt: one.updatedAt || null,
    createdBy: str(one.createdBy) || '',
    rev: Number.isFinite(Number(one.rev)) ? Number(one.rev) : 0
  };
}

/**
 * 创建实例存储。
 * @param {object} deps
 *   meta     —— MetadataRepo（put/get/delete/list 都可能返回 Promise）
 *   config   —— 全站配置（只读；gitlab 段仅用于「首次播种」与 publicBaseUrl 回落）
 *   presets  —— 组合存储（presetStore；缺省时退回直接读 presets 集合）
 *   now      —— 时钟（测试注入）
 *   log      —— (level, msg) => void（可选；本文件不直接 console）
 */
function createGitlabInstanceStore(deps) {
  const d = deps || {};
  const meta = d.meta;
  if (!meta) throw new Error('createGitlabInstanceStore 需要 meta（MetadataRepo 实例）');
  const config = d.config || {};
  const presets = d.presets || null;
  const clock = typeof d.now === 'function' ? d.now : () => new Date().toISOString();
  const log = typeof d.log === 'function' ? d.log : () => {};

  // 进程内缓存：只用于「同步读」路径（legacyFallbackAllowed / gateway.forInstance / idsSync）。
  // 本地 json/sqlite 实现的 meta 是同步的，所以同步路径每次都能读到最新值；
  // postgres 实现只能读这份缓存（list()/warmup() 时刷新）—— 已在文档里写明取舍。
  const cache = { records: [], byId: new Map(), warmed: false };
  // 播种只在每个进程尝试一次（内存 memo）；标记写失败时置回 false 以便下次重试
  const seed = { tried: false, pendingMarker: false };
  const revealGuard = new Map();   // instanceId -> 上次 reveal 的时间戳

  // ---------- 底层读 ----------
  async function rawList() {
    const rows = await meta.list(COLLECTION);
    return Array.isArray(rows) ? rows : [];
  }
  function refreshCache(rows) {
    const list = (Array.isArray(rows) ? rows : [])
      .map(shapeRecord)
      .filter(rec => identity.isValidInstanceId(rec.id));
    // A-4：name 升序；同名时按 createdAt 升序（不引入排序字段）
    list.sort((a, b) => {
      const an = a.name || '', bn = b.name || '';
      if (an !== bn) return an < bn ? -1 : 1;
      const ac = String(a.createdAt || ''), bc = String(b.createdAt || '');
      if (ac !== bc) return ac < bc ? -1 : 1;
      return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
    });
    cache.records = list;
    cache.byId = new Map(list.map(rec => [rec.id, rec]));
    cache.warmed = true;
    return list;
  }
  /** 同步快照：能用同步 meta 就现读（永远最新），异步实现退回缓存。 */
  function recordsSync() {
    try {
      const rows = meta.list(COLLECTION);
      if (Array.isArray(rows)) return refreshCache(rows);
    } catch (e) { /* silent-ok: 同步读失败退回上次缓存（面板/回退判定不该因此崩溃） */ }
    return cache.records;
  }

  // ---------- 播种（从 config.yaml 迁移，设计 §3.3） ----------
  async function ensureSeeded() {
    if (seed.tried) return;
    seed.tried = true;
    try {
      let marker = null;
      try { marker = await meta.get(META_COLLECTION, CONFIG_IMPORT_ID); }
      catch (e) { /* silent-ok: 读不到标记按「没有标记」处理，下面还有行数兜底 */ }
      if (marker && marker.done) return;

      const rows = await rawList();
      const existing = rows.map(shapeRecord).filter(rec => identity.isValidInstanceId(rec.id));

      // M3 补写：上次播种成功但标记没写进去 → 这次先补标记，绝不重复播种（M5/M7 都依赖标记）
      if (existing.length && seed.pendingMarker) {
        await writeMarker(existing[0].id).catch(() => null);
        return;
      }
      // M7：已有实例（用户先手工建了一条 / 上次播过）→ 不播种、不写标记
      if (existing.length) return;

      const cfgGl = (config && config.gitlab) || {};
      const baseUrl = cleanBaseUrl(cfgGl.baseUrl);
      const token = str(cfgGl.token);
      // M1 + M6：地址与令牌都有才播种；config 里没有 gitlab 段（或只有 publicBaseUrl）→ 保持「以后配了还能播种」
      if (!baseUrl || !token) return;

      const cfgAr = (cfgGl.autoReview && typeof cfgGl.autoReview === 'object') ? cfgGl.autoReview : {};
      const at = clock();
      // M2b（T16）：老配置里的组合可能根本不能用于自动评审。
      // 保留原值（用户的配置不能被我们偷偷改掉），但把「它不可用」这件事落成标记 ——
      // 之后 webhook 侧据此**不跑**并写明原因，而不是静默按默认组合跑（那等于骗人）。
      const seededPreset = str(cfgAr.preset);
      let seededInvalid = '';
      if (seededPreset) {
        const found = await findPresetRaw(seededPreset);
        if (!found) seededInvalid = 'missing';
        else if (found.scope !== 'team') seededInvalid = 'personal';
      }
      const record = shapeRecord({
        id: await freshId(existing),
        name: '默认',
        baseUrl,
        token,
        // 老配置没写 secret 时给一个（升级后用户去面板复制地址即可），有就沿用
        webhookSecret: str(cfgGl.webhookSecret) || secrets.newSecret(),
        tokenUpdatedAt: at,
        publicBaseUrl: cleanPublicBaseUrl(cfgGl.publicBaseUrl),
        autoReview: {
          // ⚠ 这里**故意不抛错也不清空**：config 里可能是 personal / 已被删除的组合，
          // 保留原值 + 标 presetInvalid（M2b），由 webhook 侧拒绝执行并写清原因。
          preset: seededPreset,
          mode: str(cfgAr.mode) || 'single',
          explain: backlink.onOff(cfgAr.explain, true),
          onActions: cleanOnActions(cfgAr.onActions)
        },
        presetInvalid: seededInvalid,
        enabled: true,
        status: { state: 'untested', message: '', at: null },
        projectOverrides: {},
        createdAt: at,
        updatedAt: at,
        createdBy: 'config-import',
        rev: 1
      });
      await meta.put(COLLECTION, record);
      try {
        await writeMarker(record.id);
      } catch (e) {
        // M3：标记写失败 → 本次视为未播种（下次再试），不阻断启动
        seed.tried = false;
        seed.pendingMarker = true;
        log('warn', 'GitLab 实例播种完成，但写入迁移标记失败（下次启动会重试）：' + (e && e.message));
      }
    } catch (e) {
      // 播种失败绝不影响启动：面板会显示「读取失败」，用户还能手工新增
      seed.tried = false;
      log('warn', '从 config.yaml 播种 GitLab 实例失败：' + (e && e.message));
    }
  }
  async function writeMarker(instanceId) {
    seed.pendingMarker = false;
    return meta.put(META_COLLECTION, {
      id: CONFIG_IMPORT_ID, done: true, at: clock(), instanceId: String(instanceId || '')
    });
  }
  async function freshId(existing) {
    const used = new Set((existing || []).map(r => r.id));
    for (let i = 0; i < ID_RETRY; i++) {
      const id = identity.newInstanceId();
      if (!used.has(id)) return id;
    }
    throw new Error('实例 ID 生成失败（连续冲突 ' + ID_RETRY + ' 次）');
  }

  // ---------- 读 ----------
  /** 预热：播种 + 刷新缓存。server.js 在 listen 回调里 await 一次；重复调用零成本。 */
  async function warmup() {
    await ensureSeeded();
    try { return refreshCache(await rawList()); }
    catch (e) { log('warn', '读取 GitLab 实例失败：' + (e && e.message)); return cache.records; }
  }

  /** 全量列表（含已关闭自动评审的实例；顺序见 refreshCache）。 */
  async function list() {
    await ensureSeeded();
    return refreshCache(await rawList());
  }

  /**
   * 同步列表（gateway 的「旧对象替身」与 0/1/多 判定用）。
   * 本地 json/sqlite 实现读的是磁盘现值；postgres 实现返回最近一次 list()/warmup() 的缓存。
   */
  function listSync() {
    return recordsSync();
  }

  /** 按 id 取实例实体（含 token / webhookSecret 明文 —— **只能内部用**，绝不直接进响应）。 */
  async function get(id) {
    const key = str(id);
    if (!identity.isValidInstanceId(key)) return null;
    await ensureSeeded();
    const raw = await meta.get(COLLECTION, key);
    if (!raw || typeof raw !== 'object') return null;
    const rec = shapeRecord(raw);
    return identity.isValidInstanceId(rec.id) ? rec : null;
  }

  /** 同步取实例（gateway / 旧产物回落判定用）。异步实现退回缓存。 */
  function getSync(id) {
    const key = str(id);
    if (!identity.isValidInstanceId(key)) return null;
    try {
      const raw = meta.get(COLLECTION, key);
      if (raw && typeof raw === 'object') return shapeRecord(raw);
      if (raw === null) return cache.byId.get(key) || null;   // 同步实现返回 null = 真的没有
    } catch (e) { /* silent-ok: 同步读失败退回缓存，宁可用旧值也不要让判定抛错 */ }
    return cache.byId.get(key) || null;
  }

  /** 启用中的实例 id（同步；`enabled !== false`）。 */
  function enabledIdsSync() {
    return recordsSync().filter(rec => rec.enabled).map(rec => rec.id);
  }
  /** 实例 id 列表（同步缓存，list() 时刷新）。 */
  function idsSync() {
    return recordsSync().map(rec => rec.id);
  }

  /**
   * 旧产物 / 旧评论记录的回落判定（设计 §4.4-①）：
   * **当前启用实例恰好 1 个，且它的 id 等于 instanceId** 才允许回落到旧串。
   * 写宽了会串台（多实例下把别人的历史评审当成自己的）；写严了升级后评论会变两条。
   * @param {string} instanceId
   * @returns {boolean}
   */
  function legacyFallbackAllowed(instanceId) {
    const id = str(instanceId);
    if (!identity.isValidInstanceId(id)) return false;
    const enabled = enabledIdsSync();
    return enabled.length === 1 && enabled[0] === id;
  }

  /**
   * 面板 DTO 上下文：一次读全组合表，供一批 DTO 共用（避免每条实例各查一次）。
   * @param {{origin?:string}} [ctxIn]
   */
  async function dtoCtx(ctxIn) {
    const x = ctxIn || {};
    let index = x.presetsById instanceof Map ? x.presetsById : null;
    if (!index) {
      index = new Map();
      try {
        const all = presets && typeof presets.list === 'function'
          ? await presets.list()
          : await meta.list(PRESET_COLLECTION);
        for (const one of (Array.isArray(all) ? all : [])) {
          if (one && one.id) index.set(String(one.id), one);
        }
      } catch (e) { /* silent-ok: 组合读不到时 DTO 的 presetStatus 标 unknown，不影响实例列表 */ }
    }
    return {
      origin: str(x.origin),
      presetsById: index,
      cfgPublicBaseUrl: cleanPublicBaseUrl(config.gitlab && config.gitlab.publicBaseUrl)
    };
  }

  /**
   * 实例 DTO（**唯一**产出实例 JSON 的地方，P0-11）。
   * 明确不含的字段：token / webhookSecret（只给掩码与 configured 布尔）。
   * @param {object} record 落盘实体
   * @param {object} ctx `{ origin, presetsById, cfgPublicBaseUrl }`（见 dtoCtx）
   */
  function toDto(record, ctx) {
    const rec = shapeRecord(record);
    const c = ctx || {};
    const index = c.presetsById instanceof Map ? c.presetsById : new Map();
    const presetId = rec.autoReview.preset;
    let presetStatus = { state: 'none', ok: true, name: '', scope: '', issues: [], error: '' };
    if (presetId) {
      const p = index.get(presetId);
      if (!p) {
        // 引用失效：值保留（不偷偷清空），但状态要说清 —— 自动评审会因此不按预期执行
        presetStatus = {
          state: 'missing', ok: false, name: '', scope: '',
          issues: [], error: '组合已不存在（可能已被删除）：自动评审会无法按预期执行'
        };
      } else {
        const scope = p.scope === 'team' ? 'team' : 'personal';
        const issues = Array.isArray(p.issues) ? p.issues : (Array.isArray(p.missing) ? p.missing : []);
        const missingTools = issues.map(it => (it && (it.label || it.id)) || '').filter(Boolean);
        let state = 'ok';
        let error = '';
        if (scope !== 'team') {
          state = 'personal';
          error = '这是个人组合：只有你自己在平台上触发时才生效，GitLab 自动评审无法使用它';
        } else if (missingTools.length) {
          state = 'stale';
          error = `组合引用的工具已失效（缺少：${missingTools.join('、')}）`;
        } else if (presets && typeof presets.checkRefs === 'function') {
          // presetStore.list() 出来的实体不带 issues（issues 是 DTO 字段），需要时现算一次
          try {
            const r = presets.checkRefs(p);
            if (r && r.ok === false) {
              state = 'stale';
              error = `组合引用的工具已失效（缺少：${((r.missing || []).map(m => m.label || m.id)).join('、')}）`;
            }
          } catch (e) { /* silent-ok: 校验函数缺失/异常时不阻断 DTO 产出 */ }
        }
        presetStatus = {
          state,
          ok: state === 'ok',
          name: String(p.name || ''),
          scope,
          issues: issues,
          error
        };
      }
    }
    const base = rec.publicBaseUrl || c.cfgPublicBaseUrl || c.origin || '';
    return {
      id: rec.id,
      name: rec.name,
      baseUrl: rec.baseUrl,
      // 令牌：只给「掩码 + 是否配置 + 何时更新」，明文永不出现在这里
      tokenMasked: secrets.mask(rec.token),
      tokenConfigured: !!rec.token,
      tokenUpdatedAt: rec.tokenUpdatedAt || null,
      secretMasked: secrets.mask(rec.webhookSecret),
      secretConfigured: !!rec.webhookSecret,
      publicBaseUrl: rec.publicBaseUrl,
      autoReview: {
        preset: rec.autoReview.preset,
        mode: rec.autoReview.mode,
        explain: rec.autoReview.explain,
        onActions: rec.autoReview.onActions.slice()
      },
      presetStatus,
      // 组合不可用标记（T15）：组合表现在说「可用」→ 清掉（用户已经把组合改成团队组合了）；
      // 否则**优先用落盘标记**（组合表读不到时它才是唯一可信的那条信息）。
      presetInvalid: presetStatus.state === 'ok'
        ? ''
        : (rec.presetInvalid
          || (presetStatus.state === 'personal' ? 'personal' : (presetStatus.state === 'missing' ? 'missing' : ''))),
      enabled: rec.enabled,
      status: {
        state: rec.status.state, message: rec.status.message, at: rec.status.at,
        identity: rec.status.identity ? Object.assign({}, rec.status.identity) : null
      },
      projectOverrides: {},
      webhookUrl: secrets.webhookUrl(base, rec.id, {}),
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      createdBy: rec.createdBy,
      rev: rec.rev
    };
  }

  /** 一批实例的 DTO（调用方给 user/ctx，此处不按可见性过滤 —— 实例是团队资产）。 */
  async function listDtos(user, ctx) {
    const rows = await list();
    const c = await dtoCtx(ctx);
    return rows.map(rec => toDto(rec, c));
  }

  /** 单条 DTO（保存/测试/重新生成 secret 之后回给前端用）。 */
  async function getDto(id, ctx) {
    const rec = await get(id);
    if (!rec) return null;
    return toDto(rec, await dtoCtx(ctx));
  }

  // ---------- 组合校验（保存路径） ----------
  /**
   * 保存时校验组合：必须存在、对调用者可见、且是**团队**组合。
   * 不可见与不存在返回同一份错误（不泄漏存在性），文案统一为「只能用团队组合」。
   * @returns {Promise<{preset:object}>}
   * @throws {Error} presetNotTeam
   */
  async function findPresetRaw(presetId) {
    const key = str(presetId);
    if (!key) return null;
    // ★ 必须用 get（按 id 直查，**不过可见性**），不能用 resolve / listVisible / visibleTo：
    //   自动评审没有「当前用户」，用可见性判定会把「别人的个人组合」误判成「不存在」。
    if (presets && typeof presets.get === 'function') {
      try {
        const one = await presets.get(key);
        if (one) return one;
      } catch (e) { /* silent-ok: 组合表抖动时退回直接读集合，不把「读不到」当成「不存在」 */ }
    }
    try {
      const raw = await meta.get(PRESET_COLLECTION, key);
      return (raw && typeof raw === 'object') ? raw : null;
    } catch (e) { /* silent-ok: 读不到就按不存在处理（下面会明确报 NOT_FOUND） */ }
    return null;
  }

  /**
   * 保存时校验组合：必须存在且是团队组合。
   * @returns {Promise<{preset:object|null, presetInvalid:string}>}
   * @throws {Error} INSTANCE_PRESET_NOT_FOUND(404) / INSTANCE_PRESET_NOT_TEAM(400)
   */
  async function assertTeamPreset(presetId) {
    const key = str(presetId);
    if (!key) return { preset: null, presetInvalid: '' };
    const hit = await findPresetRaw(key);
    if (!hit) throw ERR.presetNotFound(key);
    if (hit.scope !== 'team') throw ERR.presetNotTeam();
    return { preset: hit, presetInvalid: '' };
  }

  // ---------- 写 ----------
  /**
   * 保存（新建或更新）。字段语义见设计 §6.1「A2 的字段语义」——**逐字段显式判断**。
   * @param {object} input `{ id?, name?, baseUrl?, token?, webhookSecret?, publicBaseUrl?, autoReview?, enabled? }`
   * @param {object} actor `{ username, role }`（写 createdBy / 组合可见性判定）
   * @param {object} [ctx] `{ origin }`（算 DTO 的 webhookUrl）
   * @returns {Promise<{instance:object, warnings:string[]}>}
   */
  async function save(input, actor, ctx) {
    const src = (input && typeof input === 'object') ? input : {};
    const at = clock();
    const who = str(actor && (actor.displayName || actor.username)) || 'local';
    await ensureSeeded();

    const idIn = str(src.id);
    let prev = null;
    if (idIn) {
      prev = await get(idIn);
      if (!prev) throw ERR.notFound();
    }
    const isNew = !prev;
    const warnings = [];

    // ① name：缺省/空串 = 保留原值（新增视为未填 → 报错）
    let name = prev ? prev.name : '';
    if (src.name !== undefined && src.name !== null) {
      const n = cleanName(src.name);
      if (n) name = n;
      else if (isNew) throw ERR.nameRequired();
    }
    if (!name) throw ERR.nameRequired();

    // ② baseUrl：缺省/空串 = 保留原值（新增视为未填 → 报错）；传值要过协议校验
    let baseUrl = prev ? prev.baseUrl : '';
    if (src.baseUrl !== undefined && src.baseUrl !== null && str(src.baseUrl)) {
      const b = cleanBaseUrl(src.baseUrl);
      if (!b) throw ERR.baseUrlInvalid();
      baseUrl = b;
    }
    if (!baseUrl) throw ERR.baseUrlInvalid();

    // ③ token：缺省 **和空串都是「不修改」**（PRD 6.1 硬要求；写错会把用户令牌清空）
    let token = prev ? prev.token : '';
    let tokenUpdatedAt = prev ? prev.tokenUpdatedAt : null;
    if (src.token !== undefined && src.token !== null && str(src.token)) {
      token = str(src.token);
      tokenUpdatedAt = at;
    }
    if (!token) throw ERR.tokenRequired();

    // ④ webhookSecret：同 token —— 空串不修改；新增时服务端生成
    let webhookSecret = prev ? prev.webhookSecret : '';
    if (src.webhookSecret !== undefined && src.webhookSecret !== null && str(src.webhookSecret)) {
      webhookSecret = str(src.webhookSecret);
    }
    if (!webhookSecret) webhookSecret = secrets.newSecret();

    // ⑤ publicBaseUrl：缺省 = 不修改；**空串 = 清空**（回落到 config / 请求 origin）
    let publicBaseUrl = prev ? prev.publicBaseUrl : '';
    if (src.publicBaseUrl !== undefined && src.publicBaseUrl !== null) {
      const raw = str(src.publicBaseUrl);
      if (!raw) publicBaseUrl = '';
      else {
        const cleaned = cleanPublicBaseUrl(raw);
        // 非空但拼不出合法基址 = 用户填错了，明确拒绝（静默清空会让人以为保存成功）
        if (!cleaned) throw fail('INSTANCE_BASEURL_INVALID', 400,
          '回链基址要以 http:// 或 https:// 开头，例如 http://192.168.1.10:8799（留空则用请求地址）。');
        publicBaseUrl = cleaned;
      }
    }

    const arIn = (src.autoReview && typeof src.autoReview === 'object') ? src.autoReview : null;
    const arPrev = prev ? prev.autoReview : { preset: '', mode: 'single', explain: true, onActions: ON_ACTIONS.slice() };

    // ⑥ autoReview.preset：缺省 = 不修改；**空串 = 清空**；传值必须是可见的团队组合
    let presetId = arPrev.preset;
    let presetChanged = false;
    // 组合不可用标记：**只在显式传了 preset 时重算**（T15）。
    // 只改名字/地址/令牌的保存必须原样带走旧标记 —— 否则用户「改了个名字」就把
    // presetInvalid:'personal' 洗掉了，界面上看着修好了、实际自动评审还是跑不了。
    let presetInvalid = prev ? prev.presetInvalid : '';
    if (arIn && Object.prototype.hasOwnProperty.call(arIn, 'preset')) {
      presetId = str(arIn.preset);
      presetChanged = true;
      if (!presetId) {
        presetInvalid = '';            // 传空串 = 清空组合 → 标记必须复位
      } else {
        const r = await assertTeamPreset(presetId);   // 校验在 meta.put 之前：拒绝时不落盘、rev 不变
        presetId = r.preset ? str(r.preset.id) : presetId;
        presetInvalid = r.presetInvalid;
      }
    }

    // ⑦ autoReview.mode：缺省 = 不修改；空串视为 single；只认 single/parallel
    let mode = arPrev.mode;
    if (arIn && Object.prototype.hasOwnProperty.call(arIn, 'mode')) {
      const v = str(arIn.mode) || 'single';
      if (!MODES.includes(v)) throw ERR.badMode();
      mode = v;
    }

    // ⑧ autoReview.explain：缺省 = 不修改；空串 = true（沿用 asBool 口径）
    let explain = arPrev.explain;
    if (arIn && Object.prototype.hasOwnProperty.call(arIn, 'explain')) {
      explain = backlink.onOff(arIn.explain, true);
    }

    // ⑨ autoReview.onActions：缺省 = 不修改；空串 = 默认三项
    let onActions = arPrev.onActions.slice();
    if (arIn && Object.prototype.hasOwnProperty.call(arIn, 'onActions')) {
      onActions = cleanOnActions(arIn.onActions);
    }

    // ⑩ enabled：缺省 = 不修改
    let enabled = prev ? prev.enabled : true;
    if (src.enabled !== undefined && src.enabled !== null) enabled = backlink.onOff(src.enabled, true);

    const record = shapeRecord({
      id: isNew ? await freshId(await rawList()) : prev.id,
      name, baseUrl, token, webhookSecret, tokenUpdatedAt, publicBaseUrl,
      autoReview: { preset: presetId, mode, explain, onActions },
      presetInvalid,
      enabled,
      // 用户手工「测试连接」后状态由 A4 刷新；保存不改状态（换了地址/令牌旧状态就不可信）
      status: (!isNew && (prev.baseUrl === baseUrl) && (prev.token === token))
        ? prev.status : { state: 'untested', message: '', at: null },
      projectOverrides: prev ? prev.projectOverrides : {},
      createdAt: (prev && prev.createdAt) || at,
      updatedAt: at,
      createdBy: (prev && prev.createdBy) || who,
      rev: (prev ? prev.rev : 0) + 1
    });

    // ---- warnings（200 也回，前端在卡片上显示；不拦保存）----
    const others = (await rawList()).map(shapeRecord).filter(rec => rec.id && rec.id !== record.id);
    const sameAddr = others.find(rec => rec.baseUrl === record.baseUrl);
    if (sameAddr) {
      warnings.push(`已有一个实例用同一个 GitLab 地址「${sameAddr.name}」：两个实例会各自用不同的令牌与 secret，请确认这就是你要的。`);
    }
    const sameName = others.find(rec => rec.name === record.name);
    if (sameName) {
      warnings.push(`实例名称「${record.name}」已被占用，列表里会出现两个同名卡片（不影响功能）。`);
    }
    if (presetChanged && presetId && mode !== 'single') {
      warnings.push('已指定评审组合，mode 不再生效（与平台既有口径一致）。');
    }
    if (!warnings.some(w => /组合/.test(w)) && presetId) {
      // 组合引用失效只警示不拦截（避免用户改不了别的字段）
      try {
        const idx = await dtoCtx(ctx);
        const st = toDto(record, idx).presetStatus;
        if (st.state === 'stale') {
          warnings.push(`组合「${st.name || presetId}」已失效：${st.error}。自动评审会无法按预期执行。`);
        } else if (st.state === 'missing') {
          warnings.push(`组合「${presetId}」已失效：组合不存在。自动评审会无法按预期执行。`);
        }
      } catch (e) { /* silent-ok: 组合状态算不出来就不给这条 warning，保存本身已经成功 */ }
    }

    try {
      await meta.put(COLLECTION, record);
    } catch (e) {
      // F1：绝不出现「保存成功」（P0-13）
      throw ERR.saveFailed((e && e.message) || '未知原因');
    }
    // 写成功才刷缓存：缓存里出现一条没落盘的实例会让面板「看到但重启就没」
    try { refreshCache(await rawList()); } catch (e) { /* silent-ok: 缓存刷新失败下次读会重建 */ }

    return { instance: toDto(record, await dtoCtx(ctx)), warnings };
  }

  /** 删除（只删实例记录；不删产物 / 评论记录 / webhookSeen —— Q2）。 */
  async function remove(id) {
    const key = str(id);
    const prev = await get(key);
    if (!prev) throw ERR.notFound();
    try { await meta.delete(COLLECTION, key); }
    catch (e) { throw ERR.saveFailed((e && e.message) || '未知原因'); }
    try { refreshCache(await rawList()); } catch (e) { /* silent-ok: 缓存刷新失败下次读会重建 */ }
    cache.byId.delete(key);
    revealGuard.delete(key);
    return { removed: true, id: key };
  }

  /** 重新生成平台 secret（旧地址立即失效，不设宽限期）。 */
  async function regenerateSecret(id) {
    const prev = await get(id);
    if (!prev) throw ERR.notFound();
    const record = Object.assign({}, prev, {
      webhookSecret: secrets.newSecret(), updatedAt: clock(), rev: prev.rev + 1
    });
    try { await meta.put(COLLECTION, record); }
    catch (e) { throw ERR.saveFailed((e && e.message) || '未知原因'); }
    try { refreshCache(await rawList()); } catch (e) { /* silent-ok: 缓存刷新失败下次读会重建 */ }
    return shapeRecord(record);
  }

  /**
   * 「显示 secret」：显式、按次、写审计（A6）。返回值里只有这一个明文，前端 30 秒后自动复原。
   * @returns {Promise<{secret:string, expiresIn:number}>}
   */
  async function revealSecret(id, actor) {
    const rec = await get(id);
    if (!rec) throw ERR.notFound();
    const last = revealGuard.get(rec.id) || 0;
    if (last && Date.now() - last < REVEAL_THROTTLE_MS) throw ERR.revealTooFast();
    revealGuard.set(rec.id, Date.now());
    const who = str(actor && (actor.displayName || actor.username)) || 'local';
    try {
      await meta.put(AUDIT_COLLECTION, {
        id: auditId(), instanceId: rec.id, instanceName: rec.name, by: who, at: clock(), action: 'reveal-secret'
      });
    } catch (e) {
      // 审计写不进去就不给明文（宁可显示失败，也不能「显示了但没留痕」）
      throw ERR.storeFailed((e && e.message) || '审计记录写入失败');
    }
    return { secret: rec.webhookSecret, expiresIn: Math.round(secrets.SECRET_REVEAL_MS / 1000) };
  }

  /** 某实例的审计记录（A8，仅 owner 可读；只记「谁、何时、哪个实例」，不记值）。 */
  async function audit(id, limit) {
    const key = str(id);
    const n = Math.max(1, Math.min(100, Number(limit) || 20));
    let rows = [];
    try { rows = await meta.list(AUDIT_COLLECTION); }
    catch (e) { /* silent-ok: 审计表读不到时返回空列表（面板只少一段历史，不该整页失败） */ rows = []; }
    return (Array.isArray(rows) ? rows : [])
      .filter(one => one && (!key || String(one.instanceId) === key))
      .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))
      .slice(0, n)
      .map(one => ({ at: one.at || null, by: one.by || '', action: one.action || 'reveal-secret', instanceName: one.instanceName || '' }));
  }

  /** 写实例状态（「测试连接」与「自动评审失败」维护；失败只记日志，绝不抛给业务）。 */
  async function setStatus(id, state, message, extra) {
    const key = str(id);
    const rec = await get(key);
    if (!rec) return null;
    const st = STATUS_STATES.includes(str(state)) ? str(state) : 'untested';
    const x = (extra && typeof extra === 'object') ? extra : {};
    const idt = (x.identity && typeof x.identity === 'object')
      ? { username: str(x.identity.username), name: str(x.identity.name), version: str(x.identity.version) }
      : null;
    const record = Object.assign({}, rec, {
      status: { state: st, message: String(message == null ? '' : message).slice(0, 300), at: clock(), identity: idt },
      updatedAt: clock(), rev: rec.rev + 1
    });
    try {
      await meta.put(COLLECTION, record);
      refreshCache(await rawList());
    } catch (e) {
      log('warn', `实例 ${key} 状态写入失败：` + (e && e.message));
      return null;
    }
    return shapeRecord(record);
  }

  /** 站点工作目录热切换：清缓存 + 复位播种 memo（新目录可能还没有迁移标记）。 */
  function setRoot() {
    cache.records = [];
    cache.byId = new Map();
    cache.warmed = false;
    seed.tried = false;
    seed.pendingMarker = false;
    revealGuard.clear();
  }

  /** 计数（面板顶部与启动日志用）。 */
  function counts() {
    const rows = recordsSync();
    return { total: rows.length, enabled: rows.filter(r => r.enabled).length };
  }

  return {
    COLLECTION, META_COLLECTION, AUDIT_COLLECTION, CONFIG_IMPORT_ID, NAME_MAX,
    warmup, list, listSync, get, getSync, idsSync, enabledIdsSync, legacyFallbackAllowed, counts,
    listDtos, getDto, toDto, dtoCtx,
    save, remove, regenerateSecret, revealSecret, audit, setStatus,
    setRoot
  };
}

module.exports = {
  createGitlabInstanceStore,
  COLLECTION, META_COLLECTION, CONFIG_IMPORT_ID, AUDIT_COLLECTION,
  NAME_MAX, ON_ACTIONS, MODES, STATUS_STATES,
  shapeRecord, cleanName, cleanBaseUrl, cleanOnActions
};
