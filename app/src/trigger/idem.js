// trigger/idem.js —— 外部触发的幂等占位（从 webhookClaim 泛化而来）
//
// 背景：webhook 已有「同一 MR 同一头提交只自动评审一次」的幂等（api.js 的 webhookClaim），
// 外部触发（CI / 脚本 / Agent）也需要「同一个外部事件不重复执行」的能力，但二者语义不同：
//   - webhookSeen 命名空间：GitLab 事件（idempotencyKey = projectId+iid+lastCommit）
//   - externalSeen 命名空间：外部调用方自带的 idem 键（≤128 字符，如 ci-1234-merge）
// 所以这里把「进程内 in-flight 互斥 + 落盘 running/done 状态」提炼成参数化命名空间的原语，
// 不做任何业务判断（什么算同一个事件由调用方给 idem 决定）。
//
// 三层防护（与 webhookClaim 同口径）：
//   ① 进程内 Set 互斥 —— 占坑必须在第一个 await 之前完成，否则两个并发请求会同时通过哈希检查；
//   ② 先 await 占位写（state:'running'）再执行，完成后 state:'done'；
//   ③ 执行失败删除占位，同一事件后续重发可重试；崩溃残留的 running 超过 30 分钟视为过期接管。
'use strict';

const STALE_MS = 30 * 60 * 1000;

// metaRepo：MetadataRepo（json / sqlite / postgres 契约一致，put/get/delete 同步或异步皆可）
function createIdempotency(metaRepo) {
  const inFlight = new Set();

  function nsKey(namespace, idem) { return String(namespace) + '|' + String(idem); }

  // 声明占位。返回：
  //   { claimed: true }          —— 本次是首次（或已过期接管），调用方应继续执行
  //   { dup: true, seen }        —— 命中未过期的既有记录，调用方应返回 deduplicated
  // 未提供 idem 时直接放行（不幂等），返回 { claimed: true, idem: null }。
  async function claim(namespace, idem) {
    if (idem == null || idem === '') return { claimed: true, idem: null };
    const key = nsKey(namespace, idem);
    if (inFlight.has(key)) return { dup: true };
    inFlight.add(key);
    let seen = null;
    try { seen = await metaRepo.get(namespace, idem); }
    catch (e) { /* silent-ok: 读不到历史记录按「首次」处理，占位写会兜底 */ seen = null; }
    if (seen) {
      const at = Date.parse(seen.at || '') || 0;
      const stale = seen.state === 'running' && at > 0 && (Date.now() - at >= STALE_MS);
      if (!stale) {
        inFlight.delete(key);
        return { dup: true, seen };
      }
    }
    try {
      // 占位写必须真正落盘成功才放行：失败要让调用方把请求判为 502，而不是静默失去幂等性
      await metaRepo.put(namespace, { id: String(idem), at: new Date().toISOString(), state: 'running' });
    } catch (e) {
      inFlight.delete(key);
      throw e;
    }
    return { claimed: true, idem: String(idem) };
  }

  // 标记完成（jobId/key 等补充信息一并落盘，供命中方回 deduplicated 时原样带回）。
  // 同时清掉进程内 in-flight 占位：本次事件已处理完，后续（非并发）请求应改走 meta 判重，
  // 否则同进程里该 idem 会永远命中 in-flight 短路、拿不到 jobId/key。
  async function markDone(namespace, idem, extra) {
    if (idem == null || idem === '') return;
    try {
      await metaRepo.put(namespace, Object.assign(
        { id: String(idem), at: new Date().toISOString(), state: 'done' }, extra || {}));
    } catch (e) { /* silent-ok: 完成态写失败不影响任务本身，下次命中会退回 running 判重 */ }
    inFlight.delete(nsKey(namespace, idem));
  }

  // 释放占位：执行失败时删除占位（含落盘记录），允许重试；成功路径用 markDone 而不是 release。
  async function release(namespace, idem) {
    if (idem == null || idem === '') return;
    inFlight.delete(nsKey(namespace, idem));
    try {
      if (metaRepo && typeof metaRepo.delete === 'function') await metaRepo.delete(namespace, String(idem));
    } catch (e) { /* silent-ok: 清理失败不影响主流程（残留 running 会在 30 分钟后过期接管） */ }
  }

  return { claim, markDone, release, STALE_MS };
}

module.exports = { createIdempotency, STALE_MS };
