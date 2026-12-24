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
const secretCryptoLib = require('../gitlab/secretCrypto');
const gitAuth = require('../gitlab/gitAuth');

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
  // v2.34：拉代码凭据（gitAuth）相关 —— 每条都写明「下一步做什么」
  badGitAuthMode: () => fail('INSTANCE_BAD_GIT_AUTH_MODE', 400,
    '拉代码凭据方式只能是「复用访问令牌」「账号密码」或「不使用凭据」。'),
  gitUsernameRequired: () => fail('INSTANCE_GIT_USERNAME_REQUIRED', 400,
    '选择「账号密码」时必须填 GitLab 账号（用户名），例如 root。'),
  gitSecretRequired: () => fail('INSTANCE_GIT_SECRET_REQUIRED', 400,
    '选择「账号密码」时必须填一次密码（保存后只显示「已配置」，不会再显示内容）。' +
    '如果主密钥换过导致原密码无法解密，同样需要在这里重填。'),
  gitSecretNeedsPasswordMode: () => fail('INSTANCE_GIT_SECRET_MODE', 400,
    '要填密码请先把「拉代码凭据」改成「账号密码」：否则这个密码不会被使用。'),
  gitCredentialRebind: () => fail('INSTANCE_CREDENTIAL_REBIND_REQUIRED', 400,
    '更换 GitLab 地址后必须重新提供凭据：请在同一次保存里填上访问令牌（使用了密码的还要重填密码，' +
    '或显式清除拉代码凭据）。原凭据不会被发送到新地址。'),
  cryptoUnavailable: () => fail('INSTANCE_CRYPTO_UNAVAILABLE', 500,
    '保存失败：服务端没有可用的主密钥，无法安全保存拉代码密码。' +
    '请检查数据目录是否可写（会自动生成 gitlab-secrets.key），或配置环境变量 ARGUS_SECRET_KEY 后重试。'),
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

const GIT_USERNAME_MAX = 120;
/**
 * GitLab 账号归一：**去掉**控制字符（不能变成空格 —— 账号中间不该有空白）、截到上限。
 * 这个值会被写进 git credential 协议的 `username=` 行，含换行就等于协议注入。
 * @param {*} v
 * @returns {string}
 */
function cleanGitUsername(v) {
  return String(v == null ? '' : v).replace(CONTROL_CHAR_RE, '').trim().slice(0, GIT_USERNAME_MAX);
}

/** GitLab 地址归一：校验协议 + 可解析，去掉尾部斜杠。不合法返回 ''。 */
function cleanBaseUrl(v) {
  const s = str(v).replace(/\/+$/, '');
  if (!s || !/^https?:\/\//i.test(s)) return '';
  try {
    const url = new URL(s);
    if (url.username || url.password || url.search || url.hash) return '';
  } catch (e) { /* silent-ok: 由保存接口返回对应地址字段的校验提示。 */ return ''; }
  return s;
}

/** 回链基址归一：空 = 未配置（合法的「清空」）；非空必须是 http(s)。 */
function cleanPublicBaseUrl(v) {
  const s = str(v);
  if (!s) return '';
  return cleanBaseUrl(s) && backlink.normalizeBase(s);   // 非 http(s) → ''，由调用方判定是不是「填错了」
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
 *
 * v2.34：凭据字段有两套形态并存 ——
 *   · `token` / `gitAuth.secret`：**明文**（老数据；以及没有主密钥时的降级形态）；
 *   · `tokenEnc` / `gitAuth.secretEnc`：**加密信封**（新数据，见 gitlab/secretCrypto.js）。
 * 本函数只做「形状收敛」，不解密（纯函数，测试可以直接调）；解密在 store 内部的 hydrate() 里做。
 */
function shapeRecord(raw) {
  const one = (raw && typeof raw === 'object') ? raw : {};
  const ar = (one.autoReview && typeof one.autoReview === 'object') ? one.autoReview : {};
  const st = (one.status && typeof one.status === 'object') ? one.status : {};
  const ga = (one.gitAuth && typeof one.gitAuth === 'object') ? one.gitAuth : {};
  const state = STATUS_STATES.includes(str(st.state)) ? str(st.state) : 'untested';
  return {
    id: str(one.id),
    name: cleanName(one.name),
    baseUrl: str(one.baseUrl).replace(/\/+$/, ''),
    token: str(one.token),
    tokenEnc: (one.tokenEnc && typeof one.tokenEnc === 'object') ? one.tokenEnc : null,
    webhookSecret: str(one.webhookSecret),
    tokenUpdatedAt: one.tokenUpdatedAt || null,
    // v2.34：拉代码凭据（见 gitlab/gitAuth.js 的三种 mode）
    gitAuth: {
      mode: gitAuth.normalizeMode(ga.mode, gitAuth.DEFAULT_GIT_AUTH_MODE),
      username: cleanGitUsername(ga.username),
      secret: String(ga.secret == null ? '' : ga.secret),
      secretEnc: (ga.secretEnc && typeof ga.secretEnc === 'object') ? ga.secretEnc : null,
      secretUpdatedAt: ga.secretUpdatedAt || null
    },
    publicBaseUrl: str(one.publicBaseUrl),
    autoReview: {
      preset: str(ar.preset),
      mode: MODES.includes(str(ar.mode)) ? str(ar.mode) : 'single',
      explain: backlink.onOff(ar.explain, true),
      autoVerify: backlink.onOff(ar.autoVerify, true),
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
 * 组装「凭据加密器」。
 * 装配方（server.js）会注入一个带主密钥的实例；单测/内嵌形态可以只注入 key 或什么都不给。
 * 拿不到主密钥时 `available=false`：此时**新密码一律拒绝保存**（见 seal()），
 * 而历史遗留的明文 token 继续可读（否则升级即挂），启动日志会给一次告警。
 * @param {object} deps
 * @param {Function} log
 * @returns {object} secretCrypto 的实例（available 可能为 false）
 */
function makeCryptoBox(deps, log) {
  const d = deps || {};
  if (d.crypto && typeof d.crypto.encrypt === 'function' && typeof d.crypto.decrypt === 'function') return d.crypto;
  const material = d.keyMaterial || null;
  const key = material ? material.key : d.secretKey;
  return secretCryptoLib.createSecretCrypto({ key, log });
}

/**
 * 创建实例存储。
 * @param {object} deps
 *   meta     —— MetadataRepo（put/get/delete/list 都可能返回 Promise）
 *   config   —— 全站配置（只读；gitlab 段仅用于「首次播种」与 publicBaseUrl 回落）
 *   presets  —— 组合存储（presetStore；缺省时退回直接读 presets 集合）
 *   crypto   —— 凭据加密器（secretCrypto.createSecretCrypto 的实例；缺省则按 secretKey 现建）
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
  let asyncMetadata = false;
  const cache = { records: [], byId: new Map(), warmed: false };
  // 播种只在每个进程尝试一次（内存 memo）；标记写失败时置回 false 以便下次重试
  const seed = { tried: false, pendingMarker: false };
  const revealGuard = new Map();   // instanceId -> 上次 reveal 的时间戳

  // ---------- v2.34：凭据的落盘加密（信封加密，见 gitlab/secretCrypto.js） ----------
  let cryptoBox = makeCryptoBox(d, log);
  const aadOf = (instanceId, field, baseUrl) => ({ instanceId: str(instanceId), field: str(field), baseUrl: str(baseUrl) });

  /** 站点数据目录切换后换上重新加载的主密钥加密器（缓存由 setRoot 清理）。 */
  function setCrypto(next) {
    cryptoBox = next && typeof next.encrypt === 'function' && typeof next.decrypt === 'function'
      ? next
      : makeCryptoBox({}, log);
  }

  /**
   * 解密一个字段。失败**只返回失败**，绝不返回可用值：
   * 解不开就是解不开（主密钥换了 / 地址改了 / 密文被挪过），上层据此要求用户重填。
   * @returns {{ok:boolean, value:string, code:string}}
   */
  function openSealed(envelope, field, rec) {
    if (!envelope) return { ok: false, value: '', code: 'MISSING' };
    if (!cryptoBox.available) return { ok: false, value: '', code: 'KEY_MISSING' };
    try {
      return { ok: true, value: cryptoBox.decrypt(envelope, aadOf(rec.id, field, rec.baseUrl)), code: '' };
    } catch (e) {
      log('warn', `实例 ${rec.id} 的 ${field} 解密失败（${(e && e.code) || 'AUTH_FAILED'}）：` + ((e && e.message) || ''));
      return { ok: false, value: '', code: (e && e.code) || 'AUTH_FAILED' };
    }
  }

  /** 落盘对象 → 内存实体（解密凭据；解不开就标 unreadable，不留半真半假的值） */
  function hydrate(raw) {
    const rec = shapeRecord(raw);
    if (rec.tokenEnc) {
      const r = openSealed(rec.tokenEnc, 'token', rec);
      rec.token = r.value;
      if (!r.ok) rec.tokenUnreadable = true;
    }
    if (rec.gitAuth.secretEnc) {
      const r = openSealed(rec.gitAuth.secretEnc, 'gitAuth.secret', rec);
      rec.gitAuth.secret = r.value;
      if (!r.ok) rec.gitAuth.secretUnreadable = true;
    }
    return rec;
  }

  /**
   * 内存实体 → 落盘对象（加密凭据，**明文不落盘**）。
   *
   * 两条刻意的保守行为：
   *   ① 加密后立刻解密自检：解不开就抛错，**不删明文、不写盘** —— 否则会留下一条谁也读不出来的凭据。
   *   ② 没有主密钥时：历史遗留的 token 明文继续按老样子落盘（升级不能挂），
   *      但 `gitAuth.secret`（用户口令）**拒绝落盘** —— 新功能绝不退回明文。
   * @param {object} record
   * @returns {object} 可直接 meta.put 的对象
   * @throws {Error} INSTANCE_CRYPTO_UNAVAILABLE（要存密码但没有主密钥）
   */
  function seal(record) {
    const out = shapeRecord(record);
    // ① API 令牌
    if (out.token) {
      if (cryptoBox.available) {
        const enc = cryptoBox.encrypt(out.token, aadOf(out.id, 'token', out.baseUrl));
        cryptoBox.decrypt(enc, aadOf(out.id, 'token', out.baseUrl));   // 自检
        out.tokenEnc = enc;
        out.token = '';
      } else {
        out.tokenEnc = null;   // 无主密钥：保持 v2.33 的老行为（明文），启动时已告警
      }
    }
    // ② 拉代码密码（新增字段：绝不接受明文落盘）
    const ga = out.gitAuth;
    if (ga.secret) {
      if (!cryptoBox.available) throw ERR.cryptoUnavailable();
      const enc = cryptoBox.encrypt(ga.secret, aadOf(out.id, 'gitAuth.secret', out.baseUrl));
      cryptoBox.decrypt(enc, aadOf(out.id, 'gitAuth.secret', out.baseUrl));   // 自检
      ga.secretEnc = enc;
      ga.secret = '';
    }
    return out;
  }

  // ---------- 底层读 ----------
  async function rawList() {
    const result = meta.list(COLLECTION, { strict: true });
    asyncMetadata = typeof result?.then === 'function';
    const rows = await result;
    if (!Array.isArray(rows)) throw new Error('实例列表读取失败：响应格式不完整');
    return rows;
  }
  function refreshCache(rows) {
    const list = (Array.isArray(rows) ? rows : [])
      .map(hydrate)                       // v2.34：读的时候把凭据解密（解不开标 unreadable，不猜）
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
    if (asyncMetadata) return cache.records;
    try {
      const rows = meta.list(COLLECTION, { strict: true });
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
          autoVerify: cfgAr.autoVerify,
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
      await meta.put(COLLECTION, seal(record));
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
  /**
   * v2.34：把历史遗留的**明文**凭据迁移成密文（一次性、逐个实例、先验证后删明文）。
   *
   * 为什么必须在启动时做而不是「下次保存时顺手做」：自动评审是后台跑起来的，
   * 用户可能几个月不打开面板 —— 明文就这么一直躺在磁盘上。
   * 失败只跳过这一条（不能让一个坏记录卡住整个启动），下次启动还会再试。
   * @returns {Promise<{migrated:number, pending:number}>}
   */
  async function migrateAtRest() {
    if (!cryptoBox.available) {
      const rows = await rawList().catch(() => []);
      const pending = (Array.isArray(rows) ? rows : []).filter(r => r && (r.token || (r.gitAuth && r.gitAuth.secret))).length;
      if (pending) {
        log('warn', `有 ${pending} 个 GitLab 实例的凭据仍是明文（没有可用的主密钥）：请检查数据目录可写性，或配置 ARGUS_SECRET_KEY`);
      }
      return { migrated: 0, pending };
    }
    let migrated = 0;
    let pending = 0;
    let rows = [];
    try { rows = await rawList(); } catch (e) { return { migrated: 0, pending: 0 }; }
    for (const raw of (Array.isArray(rows) ? rows : [])) {
      if (!raw || typeof raw !== 'object') continue;
      const hasPlainToken = !!str(raw.token) && !raw.tokenEnc;
      const hasPlainSecret = !!(raw.gitAuth && str(raw.gitAuth.secret)) && !(raw.gitAuth && raw.gitAuth.secretEnc);
      if (!hasPlainToken && !hasPlainSecret) continue;
      pending++;
      try {
        const rec = hydrate(raw);                 // 先解出内存实体（含明文）
        const sealed = seal(rec);                 // 加密 + 自检（解不开会抛，绝不写一条坏密文）
        if (str(sealed.token) || (sealed.gitAuth && str(sealed.gitAuth.secret))) throw new Error('加密后仍留有明文字段');
        await meta.put(COLLECTION, sealed);       // 只有上面全部成功，明文才离开磁盘
        migrated++;
        pending--;
      } catch (e) {
        log('warn', `实例 ${raw.id || '（无 id）'} 的凭据明文迁移失败（保持原样，下次启动重试）：` + (e && e.message));
      }
    }
    if (migrated) log('info', `已把 ${migrated} 个 GitLab 实例的凭据从明文迁移为密文`);
    return { migrated, pending };
  }

  /** 预热：播种 + 明文凭据迁移 + 刷新缓存。server.js 在 listen 回调里 await 一次；重复调用零成本。 */
  async function warmup() {
    await ensureSeeded();
    try { await migrateAtRest(); } catch (e) { log('warn', '凭据明文迁移失败（不影响启动）：' + (e && e.message)); }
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
    const result = meta.get(COLLECTION, key, { strict: true });
    asyncMetadata = typeof result?.then === 'function';
    const raw = await result;
    if (!raw || raw.id !== key) {
      cache.byId.delete(key);
      return null;
    }
    const rec = hydrate(raw);
    if (asyncMetadata) cache.byId.set(key, rec);
    return rec;
  }

  // 产物阅读专用：不播种、不解密凭据、不触发解密错误日志。
  async function readIdentity(id) {
    if (!identity.isValidInstanceId(str(id))) return null;
    const raw = await meta.get(COLLECTION, str(id), { strict: true });
    return raw?.id === id ? { id: raw.id, name: raw.name, baseUrl: raw.baseUrl, enabled: raw.enabled !== false,
      currentDefault: raw.autoReview?.preset || '按模式跑（未指定组合）' } : null;
  }

  /** 同步取实例（gateway / 旧产物回落判定用）。异步实现退回缓存。 */
  function getSync(id) {
    const key = str(id);
    if (!identity.isValidInstanceId(key)) return null;
    if (asyncMetadata) return cache.byId.get(key) || null;
    const raw = meta.get(COLLECTION, key, { strict: true });
    return raw?.id === key ? hydrate(raw) : null;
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
    // shapeRecord 只保留落盘字段，会丢掉 hydrate() 留下的瞬态 unreadable 标记；
    // DTO 必须显式继承，否则「密文解不开」会被伪装成「未配置」。
    const hydrated = (record && typeof record === 'object') ? record : {};
    const tokenUnreadable = !!hydrated.tokenUnreadable;
    const secretUnreadable = !!(hydrated.gitAuth && hydrated.gitAuth.secretUnreadable);
    const rec = shapeRecord(hydrated);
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
      // v2.34：密文解不开（主密钥换了 / 库被拷到别的机器）时如实说，而不是显示「未配置」
      // 让用户以为「我没配过」。值本身依然不出现。
      tokenUnreadable,
      // v2.34：拉代码凭据 —— 只给 mode / 账号 / 「已配置」+ 固定掩码。
      // **永不回显**密码：面板只显示「已配置」与更新时间（用户自己也不该能把它复制走）。
      gitAuth: {
        mode: rec.gitAuth.mode,
        username: rec.gitAuth.username,
        secretConfigured: !!rec.gitAuth.secret,
        secretMasked: rec.gitAuth.secret ? '******' : '',
        secretUpdatedAt: rec.gitAuth.secretUpdatedAt || null,
        secretUnreadable
      },
      secretMasked: secrets.mask(rec.webhookSecret),
      secretConfigured: !!rec.webhookSecret,
      publicBaseUrl: rec.publicBaseUrl,
      autoReview: {
        preset: rec.autoReview.preset,
        mode: rec.autoReview.mode,
        explain: rec.autoReview.explain,
        autoVerify: rec.autoReview.autoVerify,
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

    // ③b v2.34：拉代码凭据（gitAuth）
    //     语义与 token 一致：**缺省 / 空串 = 不修改**（改个名字不能把密码洗掉）。
    //     清除必须显式 `clearGitCredential: true` —— 只有用户明确要求才销毁凭据。
    //     三种 mode 见 gitlab/gitAuth.js：apiToken（复用令牌，默认）/ password（账号密码）/ none。
    const gaIn = (src.gitAuth && typeof src.gitAuth === 'object') ? src.gitAuth : null;
    const gaPrev = prev ? prev.gitAuth : {
      mode: gitAuth.DEFAULT_GIT_AUTH_MODE, username: '', secret: '', secretEnc: null, secretUpdatedAt: null
    };
    const gaHas = (k) => !!(gaIn && Object.prototype.hasOwnProperty.call(gaIn, k));
    const clearCred = src.clearGitCredential === true || str(src.clearGitCredential) === 'true';

    let gaMode = gaPrev.mode;
    if (gaHas('mode')) {
      const m = str(gaIn.mode);
      if (!gitAuth.GIT_AUTH_MODES.includes(m)) throw ERR.badGitAuthMode();
      gaMode = m;
    }
    let gaUsername = gaPrev.username;
    if (gaHas('username')) gaUsername = cleanGitUsername(gaIn.username);
    let gaSecret = gaPrev.secret;              // 明文只在内存里流转，落盘前由 seal() 加密
    let gaSecretUpdatedAt = gaPrev.secretUpdatedAt;
    const newSecret = gaHas('secret') ? String(gaIn.secret == null ? '' : gaIn.secret) : '';

    if (clearCred) {
      gaSecret = '';
      gaSecretUpdatedAt = null;
      // ★ 清除后**不许**自动回退到 API 令牌：那是更高权限的凭据。
      //   除非用户在同一次请求里显式指定了 mode，否则落到 none（什么都不发）。
      if (!gaHas('mode')) gaMode = 'none';
    } else if (newSecret) {
      // 填了密码却选了「复用令牌」= 这个密码根本不会被使用，明确拒绝而不是静默存下来
      if (gaMode !== 'password') throw ERR.gitSecretNeedsPasswordMode();
      gaSecret = newSecret;
      gaSecretUpdatedAt = at;
    }
    if (gaMode === 'password') {
      if (!gaUsername) throw ERR.gitUsernameRequired();
      // 新增时必须给一次密码；修改时「留空 = 用原来那个」
      if (!gaSecret) throw ERR.gitSecretRequired();
    } else if (gaMode === 'apiToken') {
      // 令牌拉代码的固定用户名（GitLab 官方口径）。这里写死，避免用户填一个不生效的值
      gaUsername = gitAuth.API_TOKEN_USERNAME;
    } else {
      gaUsername = '';
    }
    // 旧密码解不开（主密钥换过）时 secret 为空，但信封要原样带走 —— 否则一次「改名字」
    // 就把这条再也解不开的密文删了，用户彻底失去「换回旧主密钥还能用」的可能。
    const keepSecretEnc = (!clearCred && !gaSecret && prev && prev.gitAuth) ? prev.gitAuth.secretEnc : null;

    // ③c v2.34：**换地址 = 换服务器，原凭据一律不能继续用**。
    // 这是用户拍板要修的漏洞：开发者改一下 baseUrl 就能把实例原来的令牌
    // 发到自己的服务器上（令牌是原样保留的）。
    // 两层防护：
    //   ① 密文的 AAD 绑定了规范化地址 → 地址一变，旧密文根本解不开（底层兜底）；
    //   ② 这里再做显式拦截，给出一句「你要做什么」的话，而不是让用户看到「令牌未配置」发懵。
    // 为什么选「拒绝并要求同次重填」而不是「默默清空凭据」：清空会让实例在用户不知情时
    // 失去自动评审能力（后台静默失败）；拒绝则一定会被看见。
    const urlChanged = !isNew && prev.baseUrl !== baseUrl;
    if (urlChanged) {
      const change = src.addressChange || {};
      if (change.kind !== 'same-service' || change.previousBaseUrl !== prev.baseUrl) {
        throw fail('INSTANCE_ADDRESS_CONFIRM_REQUIRED', 409,
          '修改地址必须确认是同一 GitLab 服务迁址；接入另一套服务请新增实例，历史归属不能迁往另一套服务。');
      }
      const tokenRetyped = !!(src.token !== undefined && src.token !== null && str(src.token));
      // 连「解不开的旧密文」也算「有凭据」：地址一变它同样不可用，必须让用户显式处理，
      // 而不是留一条谁也读不出来的信封跟着换地址走。
      const hadSecret = !!(prev && prev.gitAuth && (prev.gitAuth.secret || prev.gitAuth.secretEnc));
      const secretResolved = !hadSecret || !!newSecret || clearCred;
      if (!tokenRetyped || !secretResolved) throw ERR.gitCredentialRebind();
    }

    // ④ webhookSecret：同 token —— 空串不修改；新增时服务端生成
    let webhookSecret = prev ? prev.webhookSecret : '';
    if (src.webhookSecret !== undefined && src.webhookSecret !== null && str(src.webhookSecret)) {
      webhookSecret = str(src.webhookSecret);
    }
    // 迁址后旧 webhook 验签值作废；不得将旧 secret 带到新地址。
    if (urlChanged || !webhookSecret) webhookSecret = secrets.newSecret();
    if (urlChanged) warnings.push('已确认同一服务迁址；webhook secret 已轮换，请更新 GitLab 的 Secret Token。');

    // ⑤ publicBaseUrl：缺省 = 不修改；**空串 = 清空**（回落到 config / 请求 origin）
    let publicBaseUrl = prev ? prev.publicBaseUrl : '';
    if (src.publicBaseUrl !== undefined && src.publicBaseUrl !== null) {
      const raw = str(src.publicBaseUrl);
      if (!raw) publicBaseUrl = '';
      else {
        const cleaned = cleanPublicBaseUrl(raw);
        // 非空但拼不出合法基址 = 用户填错了，明确拒绝（静默清空会让人以为保存成功）
        if (!cleaned) throw Object.assign(fail('INSTANCE_BASEURL_INVALID', 400,
          '回链基址要以 http:// 或 https:// 开头，例如 http://192.168.1.10:8799（留空则用请求地址）。'), { field: 'publicBaseUrl' });
        publicBaseUrl = cleaned;
      }
    }

    const arIn = (src.autoReview && typeof src.autoReview === 'object') ? src.autoReview : null;
    const arPrev = prev ? prev.autoReview : { preset: '', mode: 'single', explain: true, autoVerify: true, onActions: ON_ACTIONS.slice() };
    const autoVerify = backlink.onOff(arIn?.autoVerify, arPrev.autoVerify);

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
      gitAuth: {
        mode: gaMode,
        username: gaUsername,
        secret: gaSecret,
        secretEnc: keepSecretEnc,
        secretUpdatedAt: gaSecretUpdatedAt
      },
      autoReview: { preset: presetId, mode, explain, autoVerify, onActions },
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
      await meta.put(COLLECTION, seal(record));
    } catch (e) {
      if (e && e.status && e.code) throw e;      // 已是给人看的整句（例如没有主密钥）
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

  /** 重新生成平台 secret（旧 Secret Token 立即失效，不设宽限期）。 */
  async function regenerateSecret(id) {
    const prev = await get(id);
    if (!prev) throw ERR.notFound();
    const record = Object.assign({}, prev, {
      webhookSecret: secrets.newSecret(), updatedAt: clock(), rev: prev.rev + 1
    });
    try { await meta.put(COLLECTION, seal(record)); }
    catch (e) {
      if (e && e.status && e.code) throw e;
      throw ERR.saveFailed((e && e.message) || '未知原因');
    }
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
      await meta.put(COLLECTION, seal(record));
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
    warmup, list, listSync, get, getSync, readIdentity, idsSync, enabledIdsSync, legacyFallbackAllowed, counts,
    listDtos, getDto, toDto, dtoCtx,
    save, remove, regenerateSecret, revealSecret, audit, setStatus,
    setRoot, setCrypto
  };
}

module.exports = {
  createGitlabInstanceStore,
  COLLECTION, META_COLLECTION, CONFIG_IMPORT_ID, AUDIT_COLLECTION,
  NAME_MAX, ON_ACTIONS, MODES, STATUS_STATES,
  shapeRecord, cleanName, cleanBaseUrl, cleanOnActions, cleanGitUsername
};
