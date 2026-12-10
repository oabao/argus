// gitlab/identity.js —— MR「身份串」的唯一真源（零 IO、零依赖、纯函数，可单测）
//
// 为什么单独一个模块（设计 D-2）：
//   接多实例之前，`gitlab-mr:<projectId>!<iid>` 这个模板串散落在 6 个模块里手拼。
//   一旦身份串要加实例段，任何一处漏改都会「串台」——A 实例的 !1 与 B 实例的 !1 落到同一份
//   产物 / 同一条评论记录 / 同一个幂等键上（P0-9 直接不过，且是静默的：没人报错，数据自己混了）。
//   所以：**生成与解析只在这里写一遍**，其它模块一律 `require` 本模块的函数，
//   连前缀判定（`/^gitlab-mr:/`）都收敛到 `isMrRepo()`。
//
// 身份串两种形态（旧串永久可解析）：
//   新：gitlab-mr:<instanceId>:<projectId>!<iid>   例 gitlab-mr:gli_3f2a91c4:18742!203
//   旧：gitlab-mr:<projectId>!<iid>               例 gitlab-mr:18742!203        （legacy=true）
//
// 切分为什么无歧义：实例 id 形如 `gli_<8 hex>`（不含 `:` 与 `!`），projectId 是纯数字（不含 `!`），
// 所以「先试实例段 → 剩下的按**最后一个** `!` 切」三种形态（新 / 旧 / 坏）都能确定区分；
// 匹配不上的返回 null，调用方按「不是 MR 产物」处理，**绝不猜**。
'use strict';
const crypto = require('crypto');

const MR_PREFIX = 'gitlab-mr:';
const INSTANCE_PREFIX = 'gli_';
// 实例 id 的唯一形态定义（其它文件请 require 本常量，不要各自写正则）
const INSTANCE_ID_RE = /^gli_[0-9a-f]{8}$/;
const INSTANCE_TAIL_RE = /^(gli_[0-9a-f]{8}):([\s\S]*)$/;
const PROJECT_ID_RE = /^\d{1,20}$/;

/**
 * 生成一个新的实例 id（`gli_` + 8 位小写 hex）。
 * 服务端生成、客户端不可自填：id 会进产物 key 与评论记录 id，可猜就等于能让别人串台。
 * @returns {string} 形如 `gli_3f2a91c4`
 */
function newInstanceId() {
  return INSTANCE_PREFIX + crypto.randomBytes(4).toString('hex');
}

/**
 * 是否合法的实例 id。
 * @param {string} id
 * @returns {boolean}
 */
function isValidInstanceId(id) {
  return INSTANCE_ID_RE.test(String(id == null ? '' : id));
}

function str(v) { return String(v == null ? '' : v).trim(); }

/**
 * 新身份串：`gitlab-mr:<instanceId>:<projectId>!<iid>`。
 *
 * **故意不给 instanceId 默认值**：漏传时要立刻炸（调用栈直接指到漏改的那一处），
 * 而不是静默退化成旧串 —— 旧串在多个实例下会让两份不同实例的评审撞到同一份产物上。
 *
 * @param {string} instanceId 实例 id（`gli_xxxxxxxx`）
 * @param {string|number} projectId GitLab 项目 id
 * @param {string|number} iid MR 序号
 * @returns {string}
 * @throws {Error} instanceId 缺失/格式不对，或 projectId / iid 为空
 */
function mrRepoId(instanceId, projectId, iid) {
  const inst = str(instanceId);
  if (!INSTANCE_ID_RE.test(inst)) {
    throw new Error('mrRepoId 需要合法的实例 id（形如 gli_3f2a91c4），收到：' + (inst || '（空）'));
  }
  const pid = str(projectId);
  const iidStr = str(iid);
  if (!pid || !iidStr) throw new Error('mrRepoId 需要 projectId 与 iid');
  return `${MR_PREFIX}${inst}:${pid}!${iidStr}`;
}

/**
 * 旧身份串：`gitlab-mr:<projectId>!<iid>`。
 * 只在「显式读旧产物 / 显式写旧身份」时用；新代码一律走 `mrRepoId()`。
 * @param {string|number} projectId
 * @param {string|number} iid
 * @returns {string}
 */
function mrRepoIdLegacy(projectId, iid) {
  const pid = str(projectId);
  const iidStr = str(iid);
  if (!pid || !iidStr) throw new Error('mrRepoIdLegacy 需要 projectId 与 iid');
  return `${MR_PREFIX}${pid}!${iidStr}`;
}

/**
 * 解析身份串。
 * @param {string} repo 形如 `gitlab-mr:gli_3f2a91c4:18742!203` / `gitlab-mr:18742!203`
 * @returns {{instanceId:string, projectId:string, iid:string, legacy:boolean}|null}
 *   null = 不是 MR 身份串（调用方按「非 MR 产物」处理，不猜）
 */
function parseRepoId(repo) {
  const raw = String(repo == null ? '' : repo);
  if (!raw.startsWith(MR_PREFIX)) return null;
  let rest = raw.slice(MR_PREFIX.length);
  if (!rest) return null;

  let instanceId = '';
  let legacy = true;
  const byInstance = INSTANCE_TAIL_RE.exec(rest);
  if (byInstance) {
    instanceId = byInstance[1];
    rest = byInstance[2];
    legacy = false;
    if (!rest) return null;
  }

  const at = rest.lastIndexOf('!');
  if (at <= 0) return null;
  const projectId = rest.slice(0, at);
  const iid = rest.slice(at + 1);
  if (!PROJECT_ID_RE.test(projectId)) return null;
  if (!/^\d{1,20}$/.test(iid)) return null;
  // 带实例段却没带对形态（例如 `gitlab-mr:gli_3f2a91c4x:1!1`）会走到 legacy 分支，
  // 这里再兜一道：projectId 里出现 `:` 说明是坏串，不猜。
  if (instanceId && projectId.includes(':')) return null;
  return { instanceId, projectId, iid, legacy };
}

/**
 * 是不是 MR 身份串（`/^gitlab-mr:/` 的单一判定点）。
 * @param {string} repo
 * @returns {boolean}
 */
function isMrRepo(repo) {
  return String(repo == null ? '' : repo).startsWith(MR_PREFIX);
}

/**
 * 从 `store.mr` / `job.payload.mr` 取身份串。
 * 有合法 instanceId → 新串；没有 → 旧串（老数据 / 升级前入队的任务）。
 * 缺 projectId 或 iid → 返回 ''（调用方按「不是 MR」处理）。
 * @param {object} mr
 * @returns {string}
 */
function mrIdentityOf(mr) {
  const x = mr || {};
  const pid = str(x.projectId);
  const iid = str(x.iid);
  if (!pid || !iid) return '';
  const inst = str(x.instanceId);
  if (INSTANCE_ID_RE.test(inst)) return mrRepoId(inst, pid, iid);
  return mrRepoIdLegacy(pid, iid);
}

/**
 * 队列去重匹配（设计 §4.4-④）。规则逐条：
 *   ① identity 解析失败 → false
 *   ② projectId / iid 不等 → false
 *   ③ 两边都有 instanceId → 必须相等
 *   ④ 只有一边有 → true（只可能是升级前入队的老任务；任务生命周期以分钟计）
 *   ⑤ 两边都没有 → true
 *
 * ④ 为什么必须宽松：老任务不带 instanceId，若严格相等，升级瞬间正在跑的 MR 会被判
 * 「没在跑」→ 同一 MR 出现两个并行任务（v2.22.7 刚修过的 bug 会复活）。
 * 注意：宽松只对「读」生效，**新任务入队必须带 instanceId**（写侧不允许借此偷懒）。
 *
 * @param {string} identity MR 身份串（可能来自前端/老 job 的旧串）
 * @param {{projectId?:string, iid?:string, instanceId?:string}} mr
 * @returns {boolean}
 */
function mrMatches(identity, mr) {
  const parsed = parseRepoId(identity);
  if (!parsed) return false;
  const x = mr || {};
  if (str(x.projectId) !== parsed.projectId) return false;
  if (str(x.iid) !== parsed.iid) return false;
  const a = str(parsed.instanceId);
  const b = str(x.instanceId);
  if (a && b) return a === b;
  return true;
}

// 展示与批量操作需要确切身份。缺实例时只允许在确切 key 内关联。
function historyIdentity(mr, repo) {
  const parsed = parseRepoId(repo);
  const clean = n => /^\d{1,20}$/.test(str(n)) ? str(n).replace(/^0+(?=\d)/, '') : '';
  const pid = clean(mr?.projectId), number = clean(mr?.iid);
  const repoPid = clean(parsed?.projectId), repoIid = clean(parsed?.iid);
  const sameRepo = !!parsed && (!pid || pid === repoPid) && (!number || number === repoIid);
  const projectId = pid || (sameRepo && repoPid), iid = number || (sameRepo && repoIid);
  if (!projectId || !iid) return null;
  return { projectId, iid, instanceId: str(mr?.instanceId) || (sameRepo && parsed.instanceId) || '' };
}

// 已指定实例的产物读取不能使用队列去重的宽松规则。旧身份只匹配原来的旧 repo。
function artifactMatches(requested, store) {
  if (!requested || !store?.mr) return false;
  const owner = historyIdentity(store.mr, store.repo);
  if (!owner || owner.projectId !== requested.projectId || owner.iid !== requested.iid) return false;
  return requested.instanceId ? owner.instanceId === requested.instanceId
    : store.repo === mrRepoIdLegacy(requested.projectId, requested.iid);
}

// Presentation only. Never resolve a client or a write target from these fields.
function displayInstance(instance) {
  let instanceHost = '';
  try {
    const u = new URL(instance?.baseUrl);
    instanceHost = u.hostname + ':' + (u.port || (u.protocol === 'https:' ? '443' : '80'));
  } catch (e) { /* silent-ok: 旧记录缺少合法地址时留空，仅用于展示。 */ }
  return { instanceName: String(instance?.name || ''), instanceHost };
}

module.exports = { displayInstance,
  artifactMatches, historyIdentity, MR_PREFIX, INSTANCE_PREFIX, INSTANCE_ID_RE,
  newInstanceId, isValidInstanceId,
  mrRepoId, mrRepoIdLegacy, parseRepoId, isMrRepo, mrIdentityOf, mrMatches
};
