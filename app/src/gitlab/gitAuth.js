// gitlab/gitAuth.js —— 「实例 → 拉代码凭据」的解析与目标校验（纯逻辑，零 IO）
//
// 这个模块只回答两个问题，且必须一起回答（少答一个就是安全事故）：
//   ① **用什么身份拉**：由实例的 `gitAuth` 决定（复用 API 令牌 / 用户填的账号密码 / 不用凭据）；
//   ② **能不能往这个地址发**：仓库地址必须属于这个实例（同 scheme 或升级、同 host:port、同路径前缀），
//      否则一律拒绝 —— 否则「实例 A 的凭据 + 攻击者控制的地址」= 凭据被送到别人服务器。
//
// 三条口径（对应设计评审的硬要求）：
//   · `mode: 'apiToken'` —— 复用该实例已有的 API 访问令牌（用户什么都不用填）。这是**默认值**：
//     绝大多数 GitLab 允许用 personal access token 拉代码，用户提需求只是为了「某个实例不行」时能填密码。
//   · `mode: 'password'` —— 用户填的 username + password（早于 token 的老实例 / 只开了 LDAP 口令的实例）。
//   · `mode: 'none'`     —— 不发凭据，**也不许**借用宿主机的凭据（git 侧会清空 credential.helper）。
//     清除密码后绝不能「自动回退到 API 令牌」—— 那是更高权限的凭据，必须由用户显式选择。
'use strict';

const GIT_AUTH_MODES = Object.freeze(['apiToken', 'password', 'none']);
const DEFAULT_GIT_AUTH_MODE = 'apiToken';
const API_TOKEN_USERNAME = 'oauth2';   // GitLab 官方文档里 token 拉代码用的用户名

function str(v) { return String(v == null ? '' : v).trim(); }

/**
 * 归一化 mode：认不出的值按**保守**方向处理（→ 'none'，不发凭据，而不是猜 apiToken）。
 * @param {*} v
 * @param {string} [def] 未设置时的默认值
 * @returns {string}
 */
function normalizeMode(v, def) {
  const s = str(v);
  if (!s) return GIT_AUTH_MODES.includes(def) ? def : DEFAULT_GIT_AUTH_MODE;
  return GIT_AUTH_MODES.includes(s) ? s : 'none';
}

/** 带 code 的整句错误（gitFriendly 让上层直接把它给用户，不再套 humanize） */
function gitAuthIssue(code, message, status) {
  const e = new Error(message);
  e.name = 'GitAuthIssue';
  e.code = code;
  e.status = Number(status) || 502;
  e.gitFriendly = true;
  return e;
}

/**
 * 校验仓库地址是否属于该实例。
 * 规则（任何一条不满足都拒绝，不给「先发了再说」的余地）：
 *   ① 必须是 http(s)；② 地址里不能自带用户名/密码（那会进 .git/config，且绕过我们的凭据管理）；
 *   ③ host:port 必须与实例地址一致（不同端口视为不同服务）；
 *   ④ 实例是 https 时，仓库地址不能降级成 http（会把 Basic 头明文送到网线上）；
 *   ⑤ 实例地址带路径前缀（如 http://h/gitlab）时，仓库地址必须在该前缀之下。
 * @param {string} gitUrl 来自 GitLab API 的 httpUrlToRepo（或用户指定的项目解析结果）
 * @param {string} baseUrl 实例的 GitLab 地址
 * @returns {{ok:true, url:string, host:string} | {ok:false, code:string, message:string}}
 */
function allowGitTarget(gitUrl, baseUrl) {
  const raw = str(gitUrl);
  const base = str(baseUrl);
  if (!raw) return { ok: false, code: 'INSTANCE_GIT_URL_MISSING', message: '取不到该项目的克隆地址：请确认项目存在且令牌有 api 权限' };
  if (!base) return { ok: false, code: 'INSTANCE_GIT_URL_MISSING', message: '该实例还没有配置 GitLab 地址' };
  let g, b;
  try { g = new URL(raw); } catch (e) { return { ok: false, code: 'INSTANCE_GIT_URL_INVALID', message: '克隆地址不合法，已拒绝发送凭据' }; }
  try { b = new URL(base); } catch (e) { return { ok: false, code: 'INSTANCE_GIT_URL_INVALID', message: '实例地址不合法，已拒绝发送凭据' }; }
  if (!/^https?:$/.test(g.protocol)) {
    return { ok: false, code: 'INSTANCE_GIT_URL_PROTOCOL', message: '克隆地址不是 http(s)，已拒绝发送凭据' };
  }
  if (g.username || g.password) {
    return { ok: false, code: 'INSTANCE_GIT_URL_HAS_CREDENTIALS', message: '克隆地址里带了账号密码，已拒绝（凭据不能放在地址里）' };
  }
  if (g.host.toLowerCase() !== b.host.toLowerCase()) {
    return { ok: false, code: 'INSTANCE_GIT_TARGET_MISMATCH', message: '仓库地址不属于该实例，已拒绝发送凭据' };
  }
  if (b.protocol === 'https:' && g.protocol === 'http:') {
    return { ok: false, code: 'INSTANCE_GIT_TARGET_DOWNGRADE', message: '实例是 https 而仓库地址是 http，已拒绝发送凭据（会明文外泄）' };
  }
  const bp = b.pathname.replace(/\/+$/, '');
  if (bp) {
    const gp = g.pathname || '';
    if (gp !== bp && !gp.startsWith(bp + '/')) {
      return { ok: false, code: 'INSTANCE_GIT_TARGET_PATH', message: '仓库地址不在该实例的路径前缀内，已拒绝发送凭据' };
    }
  }
  return { ok: true, url: g.toString().replace(/\/+$/, ''), host: g.host.toLowerCase() };
}

/**
 * 解析「这个实例该用什么身份拉代码」。
 * @param {object} record 实例实体（来自 gitlabInstanceStore.get —— 令牌/密码已解密）
 * @returns {{mode:string, username:string, secret:string, host:string}}
 * @throws {Error} 需要凭据但拿不到（含明文不可解密）时**明确失败**，绝不静默降级成「无凭据再试一次」
 */
function authForInstance(record) {
  const rec = record || {};
  const ga = (rec.gitAuth && typeof rec.gitAuth === 'object') ? rec.gitAuth : {};
  const mode = normalizeMode(ga.mode, DEFAULT_GIT_AUTH_MODE);

  if (mode === 'none') return { mode: 'none', username: '', secret: '', host: '' };

  if (mode === 'password') {
    const username = str(ga.username);
    const secret = String(ga.secret == null ? '' : ga.secret);
    if (ga.secretUnreadable) {
      throw gitAuthIssue('INSTANCE_GIT_SECRET_UNREADABLE',
        '拉代码密码无法解密（主密钥可能已更换）：请到「GitLab 集成」面板重新填写密码');
    }
    if (!username || !secret) {
      throw gitAuthIssue('INSTANCE_GIT_AUTH_MISSING',
        '拉代码凭据不完整：请到「GitLab 集成」面板补上 GitLab 账号与密码，或把凭据方式改成「复用访问令牌」');
    }
    return { mode: 'password', username, secret, host: '' };
  }

  const token = String(rec.token == null ? '' : rec.token);
  if (rec.tokenUnreadable) {
    throw gitAuthIssue('INSTANCE_TOKEN_UNREADABLE',
      '该实例的访问令牌无法解密（主密钥可能已更换）：请到「GitLab 集成」面板重新填写令牌');
  }
  if (!token) {
    throw gitAuthIssue('INSTANCE_TOKEN_MISSING',
      '该实例没有访问令牌，无法用令牌拉代码：请补上令牌，或改成「账号密码」');
  }
  return { mode: 'apiToken', username: API_TOKEN_USERNAME, secret: token, host: '' };
}

/**
 * 给仓库地址补上 host（给 helper 做目的校验用）。
 * @param {{mode:string, username:string, secret:string}} auth
 * @param {string} host
 * @returns {object} 新的 auth 对象（不改原对象）
 */
function withHost(auth, host) {
  return Object.assign({}, auth || {}, { host: str(host).toLowerCase() });
}

module.exports = {
  GIT_AUTH_MODES, DEFAULT_GIT_AUTH_MODE, API_TOKEN_USERNAME,
  normalizeMode, allowGitTarget, authForInstance, withHost, gitAuthIssue
};
