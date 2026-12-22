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
// 多实例身份由 gitlab/identity.js 解析。定位器只读，未归属旧产物只能按旧身份读取；
// 显式认领后可按 store.mr.instanceId 找到原 key，绝不按启用实例数量猜归属或补写。
'use strict';
const identity = require('../gitlab/identity');

/**
 * 创建 MR 产物定位器。
 * @param {object} deps 依赖
 * @param {object} deps.artifacts 产物存储（需实现 loadReview / listReviews / storeKey）
 * @param {object} [deps.gitlab] GitLab 客户端（仅消歧时用 getMR 取「MR 当前分支」，可缺省）
 * @returns {{mrRepoId: Function, mrBranchesOf: Function, findMrEntry: Function, findMrStore: Function, pickMrStore: Function}}
 */
function createMrStoreLocator(deps) {
  const artifacts = (deps && deps.artifacts) || {};
  const gitlab = (deps && deps.gitlab) || null;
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
   * 同一 MR 可能留下多份产物（重新导入、换了 MR 源/目标分支 → key 变），盲取第一个会把别的分支对的
   * 正文返回给前端（hunk id 也会与 state.store.hunks 锚点错位）。消歧顺序：
   *  · 有 base/target 提示 → 用产物自带的 mr.targetBranch/sourceBranch（权威）正/反向精确匹配；
   *  · 没有提示（前端 MR 态的真实请求：/api/gitlab/open 不返回 base/target）→ 拿 GitLab 上 MR 的
   *    当前分支当裁判；拿不到再取最新的一份（重新导入只会产生更新的产物）。
   */
  async function pickMrStore(cand, b, t) {
    const pool = cand.filter(c => !/\.v\d/.test(String(c.key || '')));
    if (!pool.length) return null;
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
          const client = anyMr.instanceId && gitlab?.forInstance ? gitlab.forInstance(anyMr.instanceId) : null;
          if (client && typeof client.getMR === 'function') {
            const live = await client.getMR(anyMr.projectId, anyMr.iid);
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
   * @param {string} [base] 期望的对比基线（可空；空则退化为「MR 当前分支 / 最新」）
   * @param {string} [target] 期望的待评审分支
   * @returns {Promise<{key: string, store: object}|null>} null = 该 MR 产物不存在
   */
  async function findMrEntry(repo, base, target) {
    const repoId = String(repo || '');
    const requested = identity.parseRepoId(repoId);
    if (!requested) return null;
    const b = String(base || ''), t = String(target || '');
    const matches = store => identity.artifactMatches(requested, store);
    if (b && t) {
      const sameKey = storeKey(repoId, b, t);
      const same = await loadStore(sameKey);
      if (matches(same)) return { key: sameKey, store: same };
      const revKey = storeKey(repoId, t, b);
      const reversed = await loadStore(revKey);
      if (matches(reversed)) return { key: revKey, store: reversed };
    }
    // 必须 await：本地 JSON store 的 listReviews 是同步的，但 S3/MinIO 实现是 async（s3store.js:149），
    // 漏 await 会在 S3 下拿到 Promise → all.filter is not a function（本地形态测不出来）
    const all = await artifacts.listReviews();
    const cand = (Array.isArray(all) ? all : []).filter(({ store }) => matches(store));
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
