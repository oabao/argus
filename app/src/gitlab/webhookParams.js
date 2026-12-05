// gitlab/webhookParams.js —— Webhook URL 上的「按仓库」配置参数（纯函数，零 IO）
//
// 为什么是 URL 参数，而不是 settings.json / config.yaml：
//   「跳过哪些目录」「要不要跳过文档」「要不要自动审稿」都是**这个仓库该怎么评**，
//   属仓库级而不是全站级。gitlab.autoReview 是全站配置，写在那里等于 A 项目该跳的目录
//   会在 B 项目静默生效（v2.19 起 settings.genSkipDirs 已被强制清空，正是这个原因）。
//   一条 GitLab 项目对应一条 Webhook URL，参数天然按仓库隔离。
//
// 口径（契约，改动前先看这里）：
//   1. 只认 PARAMS 白名单里的键；未知键忽略并在 notes 里说一句（不报错、不拒请求）。
//   2. 布尔只认 1/0/true/false/yes/no/on/off（大小写不敏感）；**其他值一律当没填**。
//      不能宽松成「非空即真」—— 那样 `skipNonCode=no` 会被当成开，而 `skipDirs=??` 会被当成
//      「有个目录叫 ??」，两种都是静默的错。
//   3. skipDirs 逐项清洗：去首尾斜杠、拒绝 `.`/`..` 段、单项 ≤200 字、最多 50 项。
//      超量/超长直接截断并记 note（W11：不能让一条 URL 把服务拖垮）。
//   4. project 只接受纯数字（GitLab 项目 ID）；不匹配由调用方负责拒。
//   5. **不传任何参数 → 返回全空**，调用方保持原行为（W9：老 URL 原样可用）。
//   6. `gl`（实例标识）**必须解析出来**（不然用户会看到「忽略不认识的参数：gl」），
//      但**绝不能进 hasAny** —— hasAny 会喂给 webhookClaim(idem,{rich}) 的 rich 判定，
//      一旦恒为真，每条事件都能接管已完成的记录 → 同一事件被重跑、评论「第 N 次更新」乱跳。
'use strict';

const BOOL_KEYS = ['skipNonCode', 'autoCritic', 'flowchart', 'journey'];
// gl 是实例标识（多 GitLab 接入后每条地址都必须带）：它是「路由参数」，不是「按仓库配置参数」
const PARAMS = ['project', 'token', 'skipDirs', 'gl'].concat(BOOL_KEYS);
const INSTANCE_PARAM = 'gl';

const MAX_DIRS = 50;          // 最多 50 个目录/文件（再多说明是用错了入口，应该用「文件树选…」）
const MAX_DIR_LEN = 200;      // 单项长度上限（与 core/pathfilter.parseSkipDirs 一致）
const MAX_TOKEN_LEN = 256;    // 令牌长度上限（防超长串打日志/比较拖慢）
const MAX_GL_LEN = 40;        // 实例标识长度上限（合法形态是 gli_ + 8 hex = 12 位，留余量）

// 宽松布尔：只认明确的真假写法；不认识 → null（= 没填）
function boolOf(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim().toLowerCase();
  if (!s) return null;
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return null;
}

// 目录项清洗：与 core/pathfilter 同口径（去首尾斜杠、拒绝 . 与 .. 段），额外记「被丢的原因」
function cleanDirs(raw, notes) {
  const parts = Array.isArray(raw) ? raw.join(',') : String(raw == null ? '' : raw);
  const list = parts.split(/[,;\s\n]+/);
  const out = [];
  let dropped = 0;
  let truncated = 0;
  for (const item of list) {
    const raw2 = String(item || '').trim();
    if (!raw2) continue;
    // 先剥前缀：`./docs/` 是常见手写形式，剥完才是 `docs`（不能因为写了 `./` 就整项丢掉）
    const d = raw2.replace(/^(\.\/)+/, '').replace(/^\/+|\/+$/g, '');
    if (!d || d === '.') { dropped++; continue; }
    if (/(^|\/)\.\.(\/|$)/.test(d)) { dropped++; continue; }     // 路径逃逸：绝不接受
    if (d.length > MAX_DIR_LEN) { truncated++; continue; }
    if (out.includes(d)) continue;
    if (out.length >= MAX_DIRS) { truncated++; continue; }
    out.push(d);
  }
  if (dropped) notes.push(`skipDirs：忽略 ${dropped} 项不合法路径（含 . / ..）`);
  if (truncated) notes.push(`skipDirs：超出上限（单项 ${MAX_DIR_LEN} 字 / 共 ${MAX_DIRS} 项），已忽略 ${truncated} 项`);
  return out;
}

/**
 * 解析 Webhook URL 上的参数。
 * @param {object|string} input URLSearchParams / query 对象 / 查询串
 * @returns {{project:string, token:string, skipDirs:string[], gl:string, skipNonCode:boolean|null,
 *            autoCritic:boolean|null, flowchart:boolean|null, journey:boolean|null,
 *            hasAny:boolean, notes:string[], unknown:string[]}}
 */
function parseWebhookParams(input) {
  const notes = [];
  const get = (k) => {
    if (!input) return null;
    if (typeof input === 'string') {
      const s = input.replace(/^\?/, '');
      const m = new RegExp('(?:^|&)' + k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '=([^&]*)').exec(s);
      if (!m) return null;
      try { return decodeURIComponent(m[1].replace(/\+/g, ' ')); } catch (e) { return m[1]; }
    }
    if (typeof input.get === 'function') return input.get(k);
    const v = input[k];
    return v === undefined ? null : String(v);
  };

  const unknown = [];
  // 未知键：只做提示，不影响请求（用户可能手拼错，但不能因此整个 webhook 不工作）
  // 字符串输入时自己拆键（服务端从 req.url 传的就是查询串）
  const keys = (input && typeof input.keys === 'function') ? [...input.keys()]
    : (typeof input === 'string'
      ? input.replace(/^\?/, '').split('&').map(s => (s.split('=')[0] || '').trim()).filter(Boolean)
      : (input && typeof input === 'object' ? Object.keys(input) : []));
  for (const k of keys) {
    if (PARAMS.includes(k)) continue;
    // 平台自身可能带上的键（如 ?repo=）不算用户拼错，静默忽略
    if (['repo', 'v', 'ts'].includes(k)) continue;
    if (!unknown.includes(k)) unknown.push(k);
  }
  if (unknown.length) notes.push(`忽略不认识的参数：${unknown.join('、')}`);

  const rawToken = String(get('token') || '').trim();
  const token = rawToken.length > MAX_TOKEN_LEN ? '' : rawToken;
  if (rawToken && !token) notes.push('token 过长，已忽略（请检查是否复制错）');

  const rawProject = String(get('project') || '').trim();
  let project = '';
  if (rawProject) {
    if (/^\d{1,20}$/.test(rawProject)) project = rawProject;
    else notes.push(`project「${rawProject.slice(0, 20)}」不是数字项目 ID，已忽略`);
  }

  const skipDirs = cleanDirs(get('skipDirs'), notes);
  // 实例标识：只做清洗（trim + 长度上限），**格式合法性由 gateway 判定**（这里不引 identity，
  // 保持本模块零依赖；且「gl 非法」与「gl 找不到」对用户是同一件事，统一在 gateway 出 404）。
  const gl = (() => {
    const raw = String(get(INSTANCE_PARAM) == null ? '' : get(INSTANCE_PARAM)).trim();
    return raw.length > MAX_GL_LEN ? '' : raw;
  })();
  const out = { project, token, skipDirs, gl, notes, unknown };
  for (const k of BOOL_KEYS) {
    const raw = get(k);
    out[k] = boolOf(raw);
    if (raw !== null && raw !== undefined && String(raw).trim() && out[k] === null) {
      notes.push(`${k}「${String(raw).slice(0, 20)}」不是合法开关值，按没填处理`);
    }
  }
  // ⚠ gl 不参与 hasAny（见文件头 §6）：它是路由参数，不是「这条 URL 是否带更完整的按仓库配置」
  out.hasAny = !!(project || token || skipDirs.length ||
    BOOL_KEYS.some(k => out[k] !== null));
  return out;
}

/**
 * 把解析结果压成「给用户看的一句话摘要」（评论/状态接口/日志共用）。
 * 全空时返回 '' —— 老 URL 不该多出一句「本 MR 没有过滤规则」的噪音。
 */
function summaryOf(p) {
  const x = p || {};
  const parts = [];
  if (x.skipDirs && x.skipDirs.length) parts.push(`跳过目录 ${x.skipDirs.length} 项`);
  if (x.skipNonCode === true) parts.push('跳过非代码文档');
  if (x.autoCritic === true) parts.push('自动审稿');
  if (x.flowchart === true) parts.push('生成流程图');
  if (x.journey === true) parts.push('走读旅程');
  return parts.length ? parts.join(' · ') : '';
}

module.exports = {
  PARAMS, BOOL_KEYS, MAX_DIRS, MAX_DIR_LEN, MAX_TOKEN_LEN, MAX_GL_LEN, INSTANCE_PARAM,
  boolOf, cleanDirs, parseWebhookParams, summaryOf
};
