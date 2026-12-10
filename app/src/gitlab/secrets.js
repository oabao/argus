// gitlab/secrets.js —— 密钥相关的纯工具（掩码 / 生成 / 恒定时间比较 / Webhook 地址拼装）
//
// 三条硬约束（都是安全要求，不是风格问题）：
//   1. **明文永不出现在响应里**：实例 JSON 只给掩码（`glpa***`）与「是否已配置」两个事实，
//      唯一例外是 `POST /api/gitlab/instances/reveal-secret`（显式按次 + 30 秒后前端复原 + 写审计）。
//   2. **比较必须恒定时间**：`===` 在 V8 里会提前短路，理论上可被计时侧信道逐字节猜；
//      改用 `crypto.timingSafeEqual`。而它**长度不等会抛异常**（webhook 直接 500），
//      所以长度不等必须先返回 false —— 这一句漏了就是把「安全」变成「可用性事故」。
//   3. Webhook 地址里的 `gl`（实例标识）由本模块统一拼在**第一个参数**，前端不可删。
'use strict';
const crypto = require('crypto');
const identity = require('./identity');

// 「显示 secret」后前端自动复原的时长（毫秒）。前端 app.js 里有同名常量，两处必须一致。
const SECRET_REVEAL_MS = 30000;

/**
 * 令牌掩码：只留前 4 位，便于用户认出「这是哪把令牌」（前缀通常是 glpat / gldt 等）。
 * @param {string} v
 * @returns {string} 空值 → ''（不是 '***'：没配置与配置了要能区分）
 */
function mask(v) {
  const s = String(v == null ? '' : v);
  if (!s) return '';
  return s.slice(0, 4) + '***';
}

/**
 * 生成一个新的平台 secret（48 位 hex，与 config.yaml 里的样例同长）。
 * @returns {string}
 */
function newSecret() {
  return crypto.randomBytes(24).toString('hex');
}

/**
 * 恒定时间比较两个 secret。
 * @param {string} a
 * @param {string} b
 * @returns {boolean} 长度不等 / 任一为空 → false（且不抛异常）
 */
function sameSecret(a, b) {
  const x = Buffer.from(String(a == null ? '' : a), 'utf8');
  const y = Buffer.from(String(b == null ? '' : b), 'utf8');
  // 长度不等必须先返回：timingSafeEqual 对不等长 buffer 直接 throw（会让 webhook 变 500）
  if (x.length !== y.length || x.length === 0) return false;
  return crypto.timingSafeEqual(x, y);
}

/**
 * 拼一条 Webhook 地址（`gl` 永远排第一，其余参数按传入顺序追加）。
 *
 * @param {string} baseOrOrigin 平台地址（实例 publicBaseUrl / config.publicBaseUrl / 请求 origin）
 * @param {string} instanceId 实例 id（非法/缺失时不带 gl —— 宁可少一个参数，也不拼一个坏地址）
 * @param {object} [params] 额外参数（skipDirs / skipNonCode / ...；空值自动跳过）
 * @returns {string} 基址非法时返回 ''（调用方据此显示「暂无地址」，而不是给一个点不开的链接）
 */
function webhookUrl(baseOrOrigin, instanceId, params) {
  const b = String(baseOrOrigin == null ? '' : baseOrOrigin).trim().replace(/\/+$/, '');
  if (!b || !/^https?:\/\//i.test(b)) return '';
  const qs = [];
  const inst = String(instanceId == null ? '' : instanceId).trim();
  if (identity.INSTANCE_ID_RE.test(inst)) qs.push('gl=' + encodeURIComponent(inst));
  const extra = (params && typeof params === 'object') ? params : {};
  for (const k of Object.keys(extra)) {
    if (k === 'token' || k === 'gl') continue;
    const v = extra[k];
    if (v === undefined || v === null || v === '') continue;
    qs.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)));
  }
  return b + '/api/webhook/gitlab' + (qs.length ? '?' + qs.join('&') : '');
}

module.exports = { SECRET_REVEAL_MS, mask, newSecret, sameSecret, webhookUrl };
