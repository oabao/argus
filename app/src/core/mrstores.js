// core/mrstores.js —— MR 评审产物定位（http/api.js 与 trigger/trigger.js 共用）
//
// 为什么要有这个模块：
// MR 评审的产物挂在「MR 逻辑标识」下：repo = gitlab-mr:<projectId>!<iid>，key 由
// storeKey(该标识, base, target) 算出。但历史数据里同一个 MR 的 base/target 方向并不统一
// （早期产物是 base=source、target=target_branch，v2.16.1 之后统一成 base=target_branch、
//  target=source_branch），于是「这份 MR 现在对应哪个 key」不能用一条公式硬算 ——
// 前端 /api/files 要按它找回文件正文，后端 /api/generate 要按它把生成结果写回**用户眼前那份**产物，
// 两边口径必须一致，所以抽成同一份实现，避免各写一套再慢慢漂移。
//
// 查找是三级递降的（与 /api/files 的既有行为完全一致，未改语义）：
//   ① 传入 base/target 方向精确命中 → ② 反方向命中 → ③ 按 repo 反查全部产物后消歧（见 pickMrStore）。
// 任何情况下都不把 `.v<ts>` 归档版本当成「当前产物」。
//
// v2.23（多 GitLab 实例）：身份串新增实例段（gitlab-mr:<instanceId>:<pid>!<iid>），生成与解析
// 全部委托 gitlab/identity.js（唯一真源）。旧串（无实例段）永久可解析，但**只有在
// 「当前启用实例恰好 1 个且 id 相同」时才允许回落到旧产物**（legacyFallbackAllowed，设计 §4.4-①）：
//   · 写宽了 → 多实例下把别人的历史评审当成自己的（P0-9 不过）
//   · 写严了 → 升级后同一 MR 的评论会变两条（用户看到重复结论）
// 命中旧产物后的动作只有一件：**幂等补写 store.mr.instanceId**（原值为空才写），
// 不搬 key、不改 store.repo、不复制文件 —— 用户看到的是同一份评审。
'use strict';
const identity = require('../gitlab/identity');

/**
 * 创建 MR 产物定位器。
 * @param {object} deps 依赖
 * @param {object} deps.artifacts 产物存储（需实现 loadReview / listReviews / storeKey）
 * @param {object} [deps.gitlab] GitLab 客户端（仅消歧时用 getMR 取「MR 当前分支」，可缺省）
 * @param {Function} [deps.legacyFallbackAllowed] (instanceId) => boolean
 *   旧产物回落判定（实例存储的 legacyFallbackAllowed；缺省 = 永不回落，安全方向）
 * @returns {{mrRepoId: Function, mrBranchesOf: Function, findMrEntry: Function, findMrStore: Function, pickMrStore: Function}}
 */
function createMrStoreLocator(deps) {
  const artifacts = (deps && deps.artifacts) || {};
  const gitlab = (deps && deps.gitlab) || null;
  const allowsLegacy = typeof (deps && deps.legacyFallbackAllowed) === 'function'
    ? deps.legacyFallbackAllowed
    : () => false;
  const storeKey = (repo, base, target) => artifacts.storeKey(repo, base, target);
  const loadStore = (key) => artifacts.loadReview(key);

  // MR 评审产物 key 命名空间里 repo 的形态（与本地仓库路径同一命名空间，用前缀区分）。
  // 三参：委托 identity（漏传 instanceId 会立刻抛错 —— 这是故意的）
  const mrRepoId = (instanceId, projectId, iid) => identity.mrRepoId(instanceId, projectId, iid);

  // 产物自带的「基准 / 目标」分支（MR 元信息是权威，缺了才退回 store 字段）
  function mrBranchesOf(store) {
    const mr = (store && store.mr) || {};
    return {
      base: String(mr.targetBranch || (store && store.base) || ''),
      target: String(mr.sourceBranch || (store && store.target) || '')
    };
  }
  function mrStoreUpdatedAt(store) {
    return String((store && (store.updatedAt || (store.stats && store.stats.at))) || '');
  }
  function newestMrCandidate(list) {
    return list.slice().sort((x, y) => mrStoreUpdatedAt(y.store).localeCompare(mrStoreUpdatedAt(x.store)))[0];
  }

  /**
   * 从候选产物里挑「当前这一份」。
   * 同一 MR 可能留下多份产物（重新导入、换了源/目标分支 → key 变），盲取第一个会把别的分支对的
   * 正文返回给前端（hunk id 也会与 state.store.hunks 锚点错位）。消歧顺序：
   *  · 有 base/target 提示 → 用产物自带的 mr.targetBranch/sourceBranch（权威）正/反向精确匹配；
   *  · 没有提示（前端 MR 态的真实请求：/api/gitlab/open 不返回 base/target）→ 拿 GitLab 上 MR 的
   *    当前分支当裁判；拿不到再取最新的一份（重新导入只会产生更新的产物）。
   */
  async function pickMrStore(cand, b, t) {
    const current = cand.filter(c => !/\.v\d/.test(String(c.key || '')));   // 归档版本不是当前产物
    const pool = current.length ? current : cand;
    if (b && t) {
      const direct = pool.find(({ store: s }) => { const x = mrBranchesOf(s); return x.base === b && x.target === t; });
      if (direct) return direct;
      const reversed = pool.find(({ store: s }) => { const x = mrBranchesOf(s); return x.base === t && x.target === b; });
      if (reversed) return reversed;
      return newestMrCandidate(pool);
    }
    // 没有分支提示：只有「多份且分支对不一致」才值得问一次 GitLab，避免正常单份产物多跑一次网络请求
    if (pool.length > 1) {
      const pairs = new Set(pool.map(({ store: s }) => { const x = mrBranchesOf(s); return x.base + '|' + x.target; }));
      if (pairs.size > 1) {
        const anyMr = pool[0].store.mr || {};
        try {
          if (gitlab && typeof gitlab.getMR === 'function') {
            const live = await gitlab.getMR(anyMr.projectId, anyMr.iid);
            const liveBase = String((live && live.target_branch) || '');
            const liveTarget = String((live && live.source_branch) || '');
            const hit = pool.find(({ store: s }) => {
              const x = mrBranchesOf(s);
              return liveBase && liveTarget && x.base === liveBase && x.target === liveTarget;
            });
            if (hit) return hit;
          }
        } catch (e) {
          // silent-ok: GitLab 不可达时退化为「取最新产物」，调用方仍能得到可得结果，不因此报错
        }
      }
    }
    return newestMrCandidate(pool);
  }

  /**
   * 按 repo（gitlab-mr:<projectId>!<iid>）定位产物，返回 `{ key, store }`（含 key，便于写回同一份）。
   * @param {string} repo MR 逻辑标识
   * @param {string} [base] 期望的基准分支（可空；空则退化为「MR 当前分支 / 最新」）
   * @param {string} [target] 期望的目标分支
   * @returns {Promise<{key: string, store: object}|null>} null = 该 MR 产物不存在
   */
  async function findMrEntry(repo, base, target) {
    const repoId = String(repo || '');
    const parsed = identity.parseRepoId(repoId);
    if (!parsed) return null;
    const hit = await findExact(repoId, base, target);
    if (hit) return hit;
    // 旧串本身没有实例段 → 没有「更旧的一层」，到此为止
    if (parsed.legacy) return null;
    if (!(await allowsLegacy(parsed.instanceId))) return null;
    const legacyRepo = identity.mrRepoIdLegacy(parsed.projectId, parsed.iid);
    const old = await findExact(legacyRepo, base, target);
    if (!old) return null;
    // 命中旧产物：幂等补写实例归属（唯一权威来源 store.mr.instanceId，回写评论靠它选令牌）
    backfillInstance(old, parsed.instanceId);
    return old;
  }

  /**
   * 命中旧产物后补写 store.mr.instanceId（幂等：原值为空才写）。
   * 只改这一个字段：不搬 key、不改 store.repo、不复制文件 —— 用户看到的还是同一份评审。
   */
  function backfillInstance(hit, instanceId) {
    try {
      const store = hit && hit.store;
      if (!store || !store.mr || !hit.key) return;
      if (String(store.mr.instanceId || '')) return;
      store.mr = Object.assign({}, store.mr, { instanceId: String(instanceId) });
      if (artifacts && typeof artifacts.saveReview === 'function') artifacts.saveReview(hit.key, store);
    } catch (e) { /* silent-ok: 补写失败不影响本次读取（下次命中还会再试一次） */ }
  }

  /** 按给定 repo 串做三级查找（原 findMrEntry 的实体，抽出来给「新串 + 旧串」各调一次）。 */
  async function findExact(repoId, base, target) {
    const b = String(base || ''), t = String(target || '');
    if (b && t) {
      const sameKey = storeKey(repoId, b, t);
      const same = await loadStore(sameKey);
      if (same && same.mr) return { key: sameKey, store: same };
      const revKey = storeKey(repoId, t, b);
      const reversed = await loadStore(revKey);
      if (reversed && reversed.mr) return { key: revKey, store: reversed };
    }
    // 必须 await：本地 JSON store 的 listReviews 是同步的，但 S3/MinIO 实现是 async（s3store.js:149），
    // 漏 await 会在 S3 下拿到 Promise → all.filter is not a function（本地形态测不出来）
    const all = await artifacts.listReviews();
    const cand = (Array.isArray(all) ? all : []).filter(({ store: s }) => s && s.mr && String(s.repo) === repoId);
    if (!cand.length) return null;
    return (await pickMrStore(cand, b, t)) || null;
  }

  /** 同 findMrEntry，但只返回产物本体（/api/files 等只关心内容的调用方用）。 */
  async function findMrStore(repo, base, target) {
    const hit = await findMrEntry(repo, base, target);
    return hit ? hit.store : null;
  }

  return { mrRepoId, mrBranchesOf, findMrEntry, findMrStore, pickMrStore };
}

module.exports = { createMrStoreLocator };
