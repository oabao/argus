// core/repoKey.js —— 仓库级配置的「复合标识」与「两级配置合并」（零依赖 / 纯函数 / 可单测）
//
// 为什么需要它（docs/增量影响判定规范.md 第六章）：
//   仓库名不唯一 —— `payment` 在 team-a 与 team-b 下都存在，本地两个不同目录下的同名项目更是常见。
//   只按名字配策略，某一天就会「串台」：给 team-a/payment 配的 full（要求绝对安全）落到 team-b 上，
//   或者反之，把该绝对安全的仓库配成了省钱的 cluster —— 这类错配不会报错，只会静默降级。
//
// 所以配置键必须是复合标识：
//   <来源类型>:<实例标识>:<仓库全路径>
//     gitlab:gl-a:team-a/backend/payment     ← 实例 id + path_with_namespace（含 group 层级）
//     local:local:/Users/zmb/repos/argus     ← 本地绝对路径（存配置时归一化）
//
// 配置读取是**逐字段合并**：仓库只声明自己要改的那几个字段，其余沿用全局默认。
// 校验规则（6.5）全部在这里落地：未知字段忽略并记日志、越界静默夹取、策略名非法回落默认。
'use strict';

const os = require('os');
const path = require('path');

// ============================================================================
// §1 仓库标识
// ============================================================================
const SOURCE_GITLAB = 'gitlab';
const SOURCE_LOCAL = 'local';
const LOCAL_INSTANCE = 'local'; // 本地来源的实例段固定为 `local`（没有多实例概念，但段位不能少）

function str(v) { return String(v == null ? '' : v).trim(); }

/**
 * 本地仓库路径归一化：展开 `~`、转绝对路径、去尾斜杠、折叠重复分隔符。
 *
 * 为什么必须在**存配置时**归一化：同一目录的两种写法（`/a/b/` 与 `/a/b`）会算成两个键，
 * 仓库级配置就会静默失效 —— 用户配了却没生效，最难查的一类问题。
 * @param {string} p 原始路径（可含 ~ / 相对路径 / 反斜杠 / 尾斜杠）
 * @returns {string} 归一化后的绝对路径（posix 分隔符）；无法归一化时返回空串
 */
function normalizeLocalPath(p) {
  let s = str(p);
  if (!s) return '';
  if (s === '~') s = os.homedir();
  else if (s.startsWith('~/') || s.startsWith('~\\')) s = path.join(os.homedir(), s.slice(2));
  s = s.replace(/\\/g, '/');
  s = s.replace(/\/{2,}/g, '/');
  if (!s.startsWith('/')) {
    // 相对路径按当前工作目录展开：配错相对路径比「静默不匹配」更容易被发现
    s = path.resolve(s).replace(/\\/g, '/');
  }
  s = path.posix.normalize(s);
  if (s.length > 1) s = s.replace(/\/+$/, '');
  return s;
}

/**
 * 从 GitLab 的 web_url 里取 `path_with_namespace`。
 *
 * 与 `gitlab/client.js` 的解析口径保持一致（同一类信息的第二个实现只允许出现在这里，
 * 否则两处口径漂移会让「配置键」和「产物归属」指向不同仓库）。
 * @param {string} webUrl 形如 https://gitlab.example.com/team-a/backend/payment/-/merge_requests/12
 * @returns {string} `team-a/backend/payment`；取不到返回空串
 */
function gitlabPathFromWebUrl(webUrl) {
  const u = str(webUrl);
  if (!u) return '';
  const m = /^https?:\/\/[^/]+\/(.+?)\/-\/merge_requests\/\d+/.exec(u);
  if (m) return normRepoPath(m[1]);
  // 非 MR 链接：去掉协议与主机，剩下的就是全路径
  const m2 = /^https?:\/\/[^/]+\/(.+)$/.exec(u);
  return m2 ? normRepoPath(m2[1]) : '';
}

/** 仓库全路径归一化：去首尾斜杠、去 `.git` 后缀、折叠重复斜杠 */
function normRepoPath(p) {
  let s = str(p).replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  s = s.replace(/^\/+/, '').replace(/\/+$/, '');
  s = s.replace(/\.git$/i, '');
  return s;
}

/** 实例段是否合法：GitLab 侧形如 `gli_3f2a91c4`，但配置里也允许人起的短名（如示例 `gl-a`） */
function isValidInstanceSeg(seg) {
  const s = str(seg);
  return !!s && !/[\s:]/.test(s) && s.length <= 64;
}

/**
 * GitLab 仓库标识。
 * @param {{instanceId?:string, pathWithNamespace?:string, webUrl?:string}} input
 * @returns {string} `gitlab:<实例>:<全路径>`；取不到全路径时返回空串（不猜）
 */
function gitlabRepoKey(input) {
  const x = input || {};
  const inst = str(x.instanceId);
  const pwn = normRepoPath(x.pathWithNamespace) || gitlabPathFromWebUrl(x.webUrl);
  if (!isValidInstanceSeg(inst) || !pwn) return '';
  return SOURCE_GITLAB + ':' + inst + ':' + pwn;
}

/**
 * 本地仓库标识。
 * @param {string} root 仓库目录（任意写法，函数内归一化）
 * @returns {string} `local:local:<绝对路径>`；空路径返回空串
 */
function localRepoKey(root) {
  const abs = normalizeLocalPath(root);
  if (!abs) return '';
  return SOURCE_LOCAL + ':' + LOCAL_INSTANCE + ':' + abs;
}

/**
 * 按来源分派生成仓库标识（调用方只需说清「这是什么来源」）。
 * @param {{source?:string, kind?:string, instanceId?:string, pathWithNamespace?:string,
 *          webUrl?:string, root?:string, localPath?:string}} input
 * @returns {string} 复合标识；参数不足返回空串
 */
function makeRepoKey(input) {
  const x = input || {};
  const src = str(x.source || x.kind || '').toLowerCase();
  if (src === SOURCE_GITLAB) return gitlabRepoKey(x);
  if (src === SOURCE_LOCAL) return localRepoKey(x.root != null ? x.root : x.localPath);
  // 没说来源：能拼出 GitLab 键就用它（MR 场景），否则按本地目录
  return gitlabRepoKey(x) || localRepoKey(x.root != null ? x.root : x.localPath);
}

/**
 * 解析复合标识。
 *
 * 切分为什么无歧义：前两段（来源类型 / 实例）都不含 `:` 与空白，剩下的整段是路径，
 * 所以「先切两刀，其余全给路径」对本地路径里出现的怪字符也是安全的。
 * @param {string} key
 * @returns {{ok:boolean, sourceType:string, instanceId:string, path:string, key:string, error:string}}
 */
function parseRepoKey(key) {
  const raw = str(key);
  const res = { ok: false, sourceType: '', instanceId: '', path: '', key: raw, error: '' };
  if (!raw) { res.error = '仓库键为空'; return res; }
  const m = /^([a-z][a-z0-9-]*):([^:\s]+):([\s\S]+)$/.exec(raw);
  if (!m) { res.error = '仓库键格式应为 <来源>:<实例>:<全路径>'; return res; }
  const src = m[1];
  if (src !== SOURCE_GITLAB && src !== SOURCE_LOCAL) { res.error = '未知的来源类型「' + src + '」'; return res; }
  const inst = m[2];
  if (!isValidInstanceSeg(inst)) { res.error = '实例标识非法'; return res; }
  const p = src === SOURCE_LOCAL ? normalizeLocalPath(m[3]) : normRepoPath(m[3]);
  if (!p) { res.error = '仓库路径为空'; return res; }
  res.ok = true;
  res.sourceType = src;
  res.instanceId = inst;
  res.path = p;
  res.key = src + ':' + inst + ':' + p;
  return res;
}

/**
 * 把任意写法的仓库键归一化成标准形态（匹配前必须先归一化，否则同一仓库两种写法各配一份）。
 * @param {string} key
 * @returns {string} 归一化后的键；无法解析时原样返回（保证「不匹配任何仓库」而不是乱匹配）
 */
function normalizeRepoKey(key) {
  const p = parseRepoKey(key);
  return p.ok ? p.key : str(key);
}

/** 两个键是否指向同一仓库（同名不同命名空间必须为 false） */
function sameRepoKey(a, b) {
  const ka = normalizeRepoKey(a);
  const kb = normalizeRepoKey(b);
  return !!ka && ka === kb;
}

// ============================================================================
// §2 配置项定义（默认值 / 合法区间 / 校验口径）
// ============================================================================
// 每一项都可被仓库级覆盖（规范 6.3 末句）。
const CONFIG_SPEC = {
  strategy: { type: 'enum', values: ['full', 'cluster', 'callchain', 'semantic'], def: 'cluster' },
  callchainDepth: { type: 'int', min: 1, max: 10, def: 3 },
  callchainMinIntersect: { type: 'int', min: 1, max: 200, def: 1 },
  maxChangedFunctions: { type: 'int', min: 1, max: 100000, def: 80 },
  maxChangedFiles: { type: 'int', min: 1, max: 100000, def: 30 },
  maxChangedRatio: { type: 'float', min: 0.001, max: 1, def: 0.35 },
  clusterAlgorithm: {
    type: 'enum',
    values: ['kmeans', 'kmeans++', 'hierarchical', 'dbscan', 'graph-community', 'none'],
    def: 'kmeans++'
  },
  clusterMax: { type: 'int', min: 1, max: 1000, def: 40 },
  clusterTarget: { type: 'int', min: 1, max: 1000, def: 20 },
  clusterMaxSaturatedPolicy: { type: 'enum', values: ['merge', 'full', 'strict'], def: 'merge' },
  clusterHitThreshold: { type: 'float', min: 0, max: 1, def: 0.6 },
  clusterSimilarityMetric: { type: 'enum', values: ['weighted-jaccard', 'jaccard'], def: 'weighted-jaccard' },
  clusterSeed: { type: 'int', min: 0, max: 2147483647, def: 20261206 },
  semanticThreshold: { type: 'float', min: 0, max: 1, def: 0.6 },
  // 安全阀 7 的阈值：判定置信度低于它就不得判「无影响」
  minJudgmentConfidence: { type: 'float', min: 0, max: 1, def: 0.6 }
};

const CONFIG_FIELDS = Object.keys(CONFIG_SPEC);

/** 全局默认配置（每次返回新对象，调用方改了也不会污染默认值） */
function defaultConfig() {
  const out = {};
  for (const f of CONFIG_FIELDS) out[f] = CONFIG_SPEC[f].def;
  return out;
}

/**
 * 校验单个字段。越界静默夹取（沿用并发度的处理口径：配置错误不许把整次评审打挂）。
 * @param {string} field
 * @param {*} raw
 * @returns {{ok:boolean, value:*, warning:string}}
 */
function validateField(field, raw) {
  const spec = CONFIG_SPEC[field];
  if (!spec) return { ok: false, value: undefined, warning: '未知配置项「' + field + '」，已忽略' };
  if (spec.type === 'enum') {
    const v = str(raw);
    if (!spec.values.includes(v)) {
      return { ok: false, value: undefined, warning: '配置「' + field + '」取值「' + v + '」非法（可选：' + spec.values.join(' / ') + '），已忽略此项' };
    }
    return { ok: true, value: v, warning: '' };
  }
  if (spec.type === 'int') {
    const n = Number(raw);
    if (!Number.isFinite(n)) return { ok: false, value: undefined, warning: '配置「' + field + '」不是数字，已忽略' };
    const i = Math.round(n);
    const clamped = Math.min(spec.max, Math.max(spec.min, i));
    return { ok: true, value: clamped, warning: clamped !== i ? '配置「' + field + '」=' + i + ' 越界，已夹到 ' + clamped : '' };
  }
  // float
  const n = Number(raw);
  if (!Number.isFinite(n)) return { ok: false, value: undefined, warning: '配置「' + field + '」不是数字，已忽略' };
  const clamped = Math.min(spec.max, Math.max(spec.min, n));
  return { ok: true, value: clamped, warning: clamped !== n ? '配置「' + field + '」=' + n + ' 越界，已夹到 ' + clamped : '' };
}

/**
 * 校验一整份配置（逐字段，未知字段忽略并记日志）。
 * @param {object} raw 用户写的配置（可能带未知字段 / 越界值）
 * @param {object} [base] 落回的基础值（默认全局默认）
 * @returns {{values:object, warnings:string[], unknown:string[], declared:string[]}}
 */
function validateConfig(raw, base) {
  const out = { values: Object.assign({}, base || defaultConfig()), warnings: [], unknown: [], declared: [] };
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  for (const k of Object.keys(src)) {
    if (!CONFIG_SPEC[k]) { out.unknown.push(k); out.warnings.push('未知配置项「' + k + '」，已忽略'); continue; }
    const r = validateField(k, src[k]);
    if (r.warning) out.warnings.push(r.warning);
    if (!r.ok) continue;
    out.values[k] = r.value;
    out.declared.push(k);
  }
  return out;
}

/**
 * 两级配置合并（逐字段，不是整份替换）。
 *
 * @param {{global?:object, repos?:Object<string,object>, repoKey?:string, log?:Function}} input
 *        global = 全局默认段；repos = 仓库级覆盖（键为复合标识）；repoKey = 本次判定的仓库
 * @returns {{
 *   effective:object, configSource:Object<string,string>, matched:boolean,
 *   repoKey:string, warnings:string[], unknownFields:string[]
 * }}
 *   configSource[字段] ∈ 'default' | 'global' | 'repo' —— 事后核对「为什么这次是全量」的唯一依据
 */
function resolveConfig(input) {
  const x = input || {};
  const log = typeof x.log === 'function' ? x.log : () => {};
  const warnings = [];
  const unknownFields = [];
  const configSource = {};
  const effective = defaultConfig();
  for (const f of CONFIG_FIELDS) configSource[f] = 'default';

  // ① 全局段
  const g = validateConfig(x.global, effective);
  warnings.push(...g.warnings);
  unknownFields.push(...g.unknown);
  for (const f of g.declared) { effective[f] = g.values[f]; configSource[f] = 'global'; }

  // ② 仓库级段（逐字段覆盖）
  const key = normalizeRepoKey(x.repoKey);
  const repos = x.repos && typeof x.repos === 'object' && !Array.isArray(x.repos) ? x.repos : {};
  let matched = false;
  let repoRaw = null;
  for (const rawKey of Object.keys(repos)) {
    const parsed = parseRepoKey(rawKey);
    if (!parsed.ok) {
      // 6.5：仓库键无法解析 → 不匹配任何仓库，记日志
      warnings.push('仓库级配置键「' + rawKey + '」无法解析（' + parsed.error + '），已忽略');
      unknownFields.push(rawKey);
      continue;
    }
    if (!key || parsed.key !== key) continue;
    matched = true;
    repoRaw = repos[rawKey];
    break;
  }
  if (repoRaw) {
    const r = validateConfig(repoRaw, effective);
    warnings.push(...r.warnings);
    unknownFields.push(...r.unknown);
    for (const f of r.declared) { effective[f] = r.values[f]; configSource[f] = 'repo'; }
  } else if (key) {
    log('[impact] 仓库「' + key + '」没有仓库级配置，全部使用全局默认');
  }

  // ③ 跨字段约束：clusterMax < clusterTarget 时以 clusterMax 为准（6.5）
  if (effective.clusterTarget > effective.clusterMax) {
    warnings.push('clusterTarget=' + effective.clusterTarget + ' 大于 clusterMax=' + effective.clusterMax
      + '，以 clusterMax 为准（期望聚类数夹到 ' + effective.clusterMax + '）');
    effective.clusterTarget = effective.clusterMax;
    configSource.clusterTarget = configSource.clusterMax === 'default' ? 'default' : configSource.clusterMax;
  }

  for (const w of warnings) log('[impact][config] ' + w);
  return { effective, configSource, matched, repoKey: key, warnings, unknownFields };
}

module.exports = {
  SOURCE_GITLAB, SOURCE_LOCAL, LOCAL_INSTANCE,
  normalizeLocalPath, normRepoPath, gitlabPathFromWebUrl,
  gitlabRepoKey, localRepoKey, makeRepoKey,
  parseRepoKey, normalizeRepoKey, sameRepoKey,
  CONFIG_SPEC, CONFIG_FIELDS, defaultConfig, validateField, validateConfig, resolveConfig
};
