// queue/inqueue.js —— InProcessQueue：进程内任务队列 + 状态落盘（重启续跑）
// 零依赖实现（6.3 Queue 契约）：enqueue/claim/heartbeat/complete。
// 断点续跑：任务与 progress 持久化到 MetadataRepo；重启时 pending/running 的任务重新入队，
// handler 按 job.payload 里自己维护的「剩余文件列表」继续，已完成部分不重跑（S-5）。
// 企业模式的 BullMQ 实现属于后续里程碑，接口不变。
'use strict';
// MR 身份串的唯一真源（生成/解析/匹配都不在这里手写）
const identity = require('../gitlab/identity');
const crypto = require('crypto');
const { makeRunId } = require('../core/taskstate');

// v2.6.30（P1-6）：progress 环形缓冲上限。此前每次 ctx.report 都重写整个 job（含 progress 全数组），
// 128 文件 × 每文件多行的长任务会把落盘内容无限放大（写放大 + jobs 表膨胀）。
const PROGRESS_CAP = 200;

// 环形缓冲保留第一条关键信息以及最近的 199 条。
function appendProgress(job, line) {
  const p = Array.isArray(job.progress) ? job.progress : (job.progress = []);
  p.push(line);
  if (p.length > PROGRESS_CAP) job.progress = [p[0]].concat(p.slice(-(PROGRESS_CAP - 1)));
}

// v2.6.33（加固 9）：终态任务记录保留时长。done/failed/canceled 的 job 永不清理，
// jobs 表会随时间无限膨胀（webhook 自动评审每个 MR 至少留一条）；重启恢复时顺带剔除
// 超过 7 天的终态记录 —— 只清 jobs 集合里的记录，不影响 reviews 产物与报告归档。
const JOB_TTL_MS = 7 * 24 * 3600 * 1000;
// v2.27（任务状态管理规范 3.1 / 1.4）：abandoned 也是终态 —— 停止超时未退出、
// 已被新一轮取代的任务。它必须能被重启恢复跳过（否则重启后又把过期任务跑一遍），
// 也必须参与 7 天清理（否则永久占着 jobs 表）。
const TERMINAL_STATUSES = ['done', 'failed', 'canceled', 'abandoned'];

// v2.22.6：取消的宽限期。handler 在文件边界检查 isCanceled，给 10 秒让它自己收尾
// （能保住已生成的部分）；超时说明它卡在某次调用里，强制终结并释放并发槽。
const CANCEL_GRACE_MS = 10000;

function leaseExpired(j, now = Date.now()) {
  if (!j || j.status !== 'running') return false;
  if (typeof j.leaseExpired === 'boolean') return j.leaseExpired; // PG 在读取时按数据库时钟判定
  const t = Date.parse(String(j.updatedAt || j.startedAt || j.createdAt || ''));
  if (!Number.isFinite(t)) return false;
  const lease = Number(process.env.CRV_JOB_LEASE_MS) > 0
    ? Number(process.env.CRV_JOB_LEASE_MS)
    : 30 * 60 * 1000;
  return (now - t) > lease;
}

// 派生任务只继承展示轮次与归属，runId 仍由各引擎独立管理。
function enqueueFollowUp(queue, parent, type, payload, label) {
  if (parent.canceled || parent.abandoned) return null;
  const p = parent.payload || {};
  const childPayload = {
    ...payload, parentJobId: parent.id, jobOwner: p.jobOwner, storeRepo: p.storeRepo || identity.mrIdentityOf(p.mr),
    ...(p.webhookEvent ? { webhookEvent: p.webhookEvent } : {}),
    historyRound: p.historyRound || parent.id, historyStartedAt: p.historyStartedAt || parent.createdAt
  };
  if (queue.enqueueFollowUp) return queue.enqueueFollowUp(parent, type, childPayload, label);
  const child = queue.enqueue(type, childPayload, label);
  if (child?.id) queue.setPayload?.(parent.id, { followUpIds: [...(p.followUpIds || []), child.id] });
  return child;
}

class InProcessQueue {
  constructor(metaRepo, { concurrency = 1 } = {}) {
    this.meta = metaRepo;           // MetadataRepo
    this.pendingWrites = new Map();
    this.persistedTerminal = new WeakSet();
    this.handlers = new Map();      // type -> async (job, ctx) => {}
    this.concurrency = Math.max(1, concurrency);
    this.active = 0;
    this.waiting = [];              // 待执行 jobId
    this.known = new Map();         // id -> job（内存镜像）
  }

  on(type, handler) { this.handlers.set(type, handler); }

  _load(job) { this.known.set(job.id, job); }

  _writeJob(job) { return this.meta.put('jobs', job); }

  // Keep synchronous stores synchronous. For async stores, order writes per job so a late
  // heartbeat cannot replace the terminal row after its publication callback.
  _persist(job) {
    const previous = this.pendingWrites.get(job.id);
    try {
      const write = previous ? previous.then(() => this._writeJob(job)) : this._writeJob(job);
      if (!write?.then) return true;
      const result = write.then(() => true, e => { console.error('[queue] 写任务失败：' + e.message); return false; });
      this.pendingWrites.set(job.id, result);
      result.then(() => { if (this.pendingWrites.get(job.id) === result) this.pendingWrites.delete(job.id); });
      return result;
    } catch (e) { console.error('[queue] 写任务失败：' + e.message); return false; }
  }

  terminalIsPersisted(job) {
    const local = this.known.get(job.id);
    return TERMINAL_STATUSES.includes(job.status) && (!local || this.persistedTerminal.has(local));
  }

  async _currentJobs() {
    const rows = new Map((await this.listJobs()).map(job => [job.id, job]));
    // 子任务可能还在等首次写入，旧任务的终态也可能尚未写完。
    for (const [id, job] of this.known) rows.set(id, job);
    return [...rows.values()];
  }

  async reviewJobsByKey(key) {
    return (await this._currentJobs()).filter(job => job.payload?.key === key);
  }

  async _persistTerminal(job) {
    if (!await this._persist(job)) return;
    this.persistedTerminal.add(job);
    if (this.onTerminal) {
      Promise.resolve().then(() => this.onTerminal(job)).catch(e => {
        console.error('[queue] 发布任务结果失败：' + e.message);
      });
    }
  }

  enqueue(type, payload, label) {
    const job = {
      id: crypto.randomBytes(6).toString('hex'),
      type, label: label || type,
      status: 'pending',
      progress: [],
      payload: payload || {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    const p = job.payload;
    const mr = identity.historyIdentity(p.mr, p.storeRepo);
    if (mr && !p.historyRound) {
      // 同版本的互补任务可以加入当前轮。停止/被替换的任务不会接收新成员。
      const known = [...this.known.values()].reverse();
      const previousRounds = new Set(known.filter(j => j.type === type).map(j => j.payload?.historyRound));
      const sibling = known.find(j => {
        const other = j.payload || {};
        if (previousRounds.has(other.historyRound) || j.canceled || this._isStale(j) || !['pending', 'running'].includes(j.status) || !other.historyRound) return false;
        const m = identity.historyIdentity(other.mr, other.storeRepo);
        return m && mr.projectId === m.projectId && mr.iid === m.iid && mr.instanceId === m.instanceId &&
          (mr.instanceId || (p.key && p.key === other.key)) && (p.headSha || '') === (other.headSha || '');
      });
      p.historyRound = sibling?.payload.historyRound || makeRunId('review');
      p.historyStartedAt = sibling?.payload.historyStartedAt || job.createdAt;
    }
    if (p.historyRound && !p.historyStartedAt) p.historyStartedAt = job.createdAt;
    this._load(job);
    this._persist(job);
    if (this._pushWaiting) { const w = this._pushWaiting(job.id); if (w && w.then) w.catch(() => {}); }
    this.waiting.push(job.id);
    this._pump();
    return job;
  }

  async get(id) {
    const j = this.known.get(id);
    if (j) return j;
    try { return await this.meta.get('jobs', id); } catch (e) { return null; }
  }

  async listJobs() { return this.meta?.list ? this.meta.list('jobs') : [...this.known.values()]; }

  // v2.14.2：按评审 key 列任务 —— 前端刷新后凭它把「还在跑的」进度框与停止按钮恢复出来。
  // 只读元数据集合，不改任务状态；activeOnly 时只回 pending/running。
  async listByKey(key, opts) {
    const activeOnly = !!(opts && opts.activeOnly);
    let rows = [];
    try { rows = activeOnly ? await this._currentJobs() : await this.listJobs(); } catch (e) { rows = []; }
    const k = String(key || '');
    return (rows || [])
      .filter(j => j && j.payload && String(j.payload.key || '') === k)
      // v2.22.6：running 但已经点过「停止」的任务（canceled=true）**不算在跑** ——
      // 否则用户会看到「任务记录：已取消」和「已有一个任务在跑」同时成立。
      // 它只是还没走到检查点，不该再挡住新的任务。
      .filter(j => !activeOnly || (['pending', 'running'].includes(j.status) && !j.canceled))
      // v2.28 **租约**（规范 §5.4）：`running` 可能因进程崩溃成为僵尸。
      // 实测事故：任务 4e878cbbe14a 卡在 running（进程已死），
      // 于是 /api/journey/generate 一直回 activeJob 把它挡回去，
      // 而 /api/jobs 因为列表口径不同显示空闲 —— 用户点了按钮什么都没发生。
      // 判据：running 且 updatedAt 超过租约（默认 30 分钟，可用 CRV_JOB_LEASE_MS 覆盖）
      // 视为失效，不再算「在跑」。**不在这里改状态**（列表是只读的），
      // 只让它不再阻挡新任务；真正的回收由下面 reclaimStale 负责。
      .filter(j => !activeOnly || !this._isStale(j))
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  }

  // 僵尸判定：只有 running 才可能过期；pending 是正常排队，不算。
  _isStale(j) {
    return leaseExpired(j);
  }

  // v2.22.7：按 **MR 身份**（gitlab-mr:<pid>!<iid>）列正在跑的任务。
  // 为什么不能只按 key：MR 场景的 storeKey 由「clone 后的实际分支」算出，
  // 两次并发请求都可能在产物落盘前各算一个 key → 按 key 查会互相看不见 → 去重失效
  // （用户实测：同一 MR 点两次，出现两个「AI 说明中…」任务同时跑）。
  // MR 身份是稳定的，用它查才可靠。返回 id 数组（调用方自己拿 job 对象判断类型）。
  //
// v2.23（多实例）：身份串新增实例段，比较**不再用字符串相等**（会漏掉跨实例/老任务的组合），
// 改用 identity.mrMatches —— 它同时支持「新串 / 旧串 / 升级前入队的老任务（不带 instanceId）」。
// 老地址形态 `gitlab-mr:18742!203` 仍必须可用（c46 直接这么调）。
  async listActiveOfMr(mrIdentity) {
    const id = String(mrIdentity || '');
    if (!id) return [];
    let rows = [];
    try { rows = await this._currentJobs(); } catch (e) { return []; }
    return (rows || [])
      .filter(j => {
        if (!j || !j.id) return false;
        const p = j.payload || {};
        const mr = p.mr || identity.parseRepoId(p.storeRepo);
        if (!mr?.projectId || mr.iid == null) return false;
        if (!identity.mrMatches(id, mr)) return false;
        if (!['pending', 'running'].includes(j.status)) return false;
        if (j.canceled) return false;          // 已点停止的不算在跑
        return true;
      })
      .map(j => j.id);
  }

  report(job, line) {
    appendProgress(job, line);
    job.updatedAt = new Date().toISOString();
    this._persist(job);
  }

  // v2.20（T06）：给任务的 payload 补字段并落盘。
  // 用途：入队发生在 trigger 层，而「谁触发的」只有 HTTP 层知道 —— 让 trigger 去关心用户身份是错的
  // （MCP / webhook / 后台触发都没有登录用户）。所以由入口层在拿到 jobId 后补一笔。
  //
  // 【必须原地改，不能 job.payload = Object.assign({}, payload, patch)】：
  // 任务一旦开始跑，解释器/检查器的 runHandler 拿着的是 `const payload = job.payload`（同一个对象）。
  // 换掉 job.payload 会让 handler 手里那个变成孤儿 —— 它后面写的 payload.remaining（断点续跑清单）
  // 再也进不了 _persist，重启后就被当成「一个文件都没做完」从头再来。
  // 这个坑是实测出来的：job_background_test 的「续跑不重跑已完成文件」当场变红。
  setPayload(id, patch) {
    const job = this.known.get(id);
    if (!job || !patch) return false;
    if (!job.payload || typeof job.payload !== 'object') job.payload = {};
    Object.assign(job.payload, patch);
    job.updatedAt = new Date().toISOString();
    this._persist(job);
    return true;
  }

  // v2.20（T06）：队列快照（「任务记录」的「进行中」小节用）。
  // waiting 严格 FIFO（_pump 用 shift()），所以「下标 + 1」就是准确排队位置 —— 不估算、不编数字。
  snapshot() {
    return {
      concurrency: this.concurrency,
      active: this.active,
      waiting: this.waiting.map((id, i) => ({ id, position: i + 1 }))
    };
  }

  cancel(id) {
    const key = String(id || '');
    if (!key) return false;
    const job = this.known.get(key);
    if (!job) return this._cancelOrphan(key);
    if (job.status === 'pending') {
      job.status = 'canceled';
      job.updatedAt = new Date().toISOString();
      this.waiting = this.waiting.filter(x => x !== id);
      this._persistTerminal(job);
      return true;
    }
    if (job.status === 'running') {
      job.canceled = true;   // 先温和：让 handler 在下一个检查点自己退出（保留已生成的部分）
      job.cancelRequestedAt = new Date().toISOString();
      this._persist(job);
      // v2.22.6（用户报障：点了停止，任务十几分钟还是「运行中」，并发槽被永久占住）：
      // handler 只在**文件边界**检查 isCanceled。如果它正卡在一次模型/agent 调用里
      // （网络卡住时 fetch 的 abort 可能不生效），就永远走不到那个检查点 ——
      // 任务永远 running、并发槽永远不释放，用户看到「任务记录显示已取消，但再点生成说还有任务在跑」。
      // 兜底：超过 CANCEL_GRACE_MS 还不退出就**强制终结**（不杀进程里的 promise，但把它从
      // 队列状态机里摘出去，并释放并发槽），保证队列还能继续干活。
      this._armCancelWatchdog(job);
      return true;
    }
    return false;
  }

  /**
   * 停止磁盘上存在、但当前进程内存队列不认识的 running/pending 任务。
   * 典型场景：站点热切换数据目录/重启恢复窗口内，记录来自旧目录或尚未 resume；
   * 它没有本进程执行器可等，不能 404「任务不存在」，直接回收为终态。
   */
  _cancelOrphan(id) {
    let disk = null;
    try {
      disk = this.meta && typeof this.meta.get === 'function' ? this.meta.get('jobs', id) : null;
    } catch (e) { return false; }
    if (!disk || typeof disk.then === 'function') return false;
    if (!['pending', 'running'].includes(disk.status)) return false;
    const wasRunning = disk.status === 'running';
    disk.status = 'canceled';
    disk.done = true;
    disk.canceled = true;
    if (wasRunning) disk.forced = true;
    disk.updatedAt = new Date().toISOString();
    disk.finishedAt = disk.updatedAt;
    if (wasRunning) appendProgress(disk, '已停止：原执行进程已不在，任务记录已回收（已生成的部分保留）');
    this._persistTerminal(disk);
    return true;
  }

  // v2.22.6：取消的兜底看门狗。宽限期给了 handler 自己体面退出的机会（能保住已写好的部分），
  // 超时才强制。强制后：status=canceled、done=true、释放 active 并 _pump 下一个任务。
  _armCancelWatchdog(job) {
    if (this._cancelTimers && this._cancelTimers.has(job.id)) return;
    if (!this._cancelTimers) this._cancelTimers = new Map();
    const ms = Number(this.cancelGraceMs) > 0 ? Number(this.cancelGraceMs) : CANCEL_GRACE_MS;
    const t = setTimeout(() => {
      this._cancelTimers.delete(job.id);
      this._forceFinishCanceled(job);
    }, ms);
    if (t && typeof t.unref === 'function') t.unref();   // 别让看门狗吊住进程
    this._cancelTimers.set(job.id, t);
  }

  _forceFinishCanceled(job) {
    if (!job || job.done || job.status !== 'running') return false;
    job.status = 'canceled';
    job.done = true;
    job.canceled = true;
    job.forced = true;
    job.updatedAt = new Date().toISOString();
    job.finishedAt = job.updatedAt;
    this.report(job, '已强制终止：任务卡在单次调用里没有响应取消，已释放并发槽（已生成的部分保留）');
    this._persistTerminal(job);
    // 那条 promise 可能永远不 resolve，所以这里手工归还槽位，让队列继续干活
    this._runFinished(job.id);
    return true;
  }

  // v2.27（任务状态管理规范 1.4 / 铁律 4、5）：抢占时「等不到旧任务退出」的兜底。
  // 语义与 cancel 的区别（别混用）：
  //   cancel     —— 用户明确要停，等它自己收尾，收尾后用它的产出；
  //   abandon    —— 新任务已经接管，这个任务**不再算数**，它的迟到写入必须被丢弃（5.2 的 runId 隔离兜住）。
  // 必须把状态从 running 摘出去并归还并发槽：否则「旧任务卡住 → 新任务永远起不来」（规范 1.4 末句）。
  // 产物不回滚：已落盘的部分保留（规范 1.2「停止不等于丢弃」）。
  abandon(id, reason) {
    const job = this.known.get(id);
    if (!job) return false;
    if (['done', 'failed', 'canceled', 'abandoned'].includes(job.status)) return false;
    if (job.status === 'pending') {
      job.status = 'abandoned';
      job.abandoned = true;
      job.canceled = false;
      job.updatedAt = new Date().toISOString();
      job.finishedAt = job.updatedAt;
      job.abandonReason = String(reason || '').slice(0, 200);
      this.waiting = this.waiting.filter(x => x !== id);
      this._persistTerminal(job);
      return true;
    }
    job.status = 'abandoned';
    job.abandoned = true;
    job.done = true;
    job.canceled = true;
    job.forced = true;
    job.updatedAt = new Date().toISOString();
    job.finishedAt = job.updatedAt;
    job.abandonReason = String(reason || '').slice(0, 200);
    this.report(job, `已放弃：${job.abandonReason || '停止超时未退出，已由新一轮取代'}（已生成的部分保留）`);
    this._persistTerminal(job);
    this._clearCancelWatchdog(id);
    this._runFinished(id);     // 手工归还槽位：那条 promise 可能永远不 resolve
    return true;
  }

  // 正常结束后清掉看门狗（否则 10 秒后会去处理一个已经结束的任务）
  _clearCancelWatchdog(id) {
    if (!this._cancelTimers) return;
    const t = this._cancelTimers.get(id);
    if (t) { clearTimeout(t); this._cancelTimers.delete(id); }
  }

  // 归还一次「run 占用的槽」——同一个 job 只归还一次（_run 的 finally 里也会调用）
  _runFinished(id) {
    if (!this._released) this._released = new Set();
    if (this._released.has(id)) return false;
    this._released.add(id);
    if (this.active > 0) this.active--;
    this._pump();
    return true;
  }

  _pump() {
    while (this.active < this.concurrency && this.waiting.length) {
      const id = this.waiting.shift();
      const job = this.known.get(id);
      if (!job || job.status !== 'pending') continue;
      job.status = 'running';
      // v2.20（T06）：「任务记录」要显示「运行了多久」，得有个明确的开始时刻
      // （不能拿 updatedAt 顶：进度播报会一直刷新它）
      if (!job.startedAt) job.startedAt = new Date().toISOString();
      job.updatedAt = new Date().toISOString();
      this._persist(job);
      this.active++;
      this._run(job).catch(e => {
        if (job.abandoned || job.forced) return;      // 已被新任务取代：失败与否都不再影响当前版本（铁律 5、10）
        job.error = e.message || String(e);
        job.status = 'failed';
        job.canceled = false;   // v2.22.2：失败不是「用户取消」，别让标记串到下一次运行
        job.updatedAt = new Date().toISOString();
        job.finishedAt = job.updatedAt;   // v2.20（T06）：失败也有结束时刻（任务记录要显示）
        return this._persistTerminal(job);
      }).finally(() => { this._runFinished(job.id); });
    }
  }

  async _run(job) {
    const handler = this.handlers.get(job.type);
    if (!handler) throw new Error('没有注册的任务类型：' + job.type);
    const ctx = {
      report: (line) => this.report(job, line),
      touch: () => { job.updatedAt = new Date().toISOString(); this._persist(job); },
      isCanceled: () => !!job.canceled
    };
    await handler(job, ctx);
    // 被放弃的任务：handler 迟到返回也不得把状态改回 done/canceled ——
    // 否则「abandoned」这条结论会被迟到的那次 return 悄悄抹掉（用户看到的仍是「已完成」）。
    if (job.abandoned || job.forced) return;
    if (job.canceled) job.status = 'canceled';
    else job.status = 'done';
    // v2.22.2：取消标记只属于「这一次运行」。留着它，之后任何重新入队（重启续跑 / 手动重跑）
    // 都会在第一处 isCanceled 检查时被判成「已取消」—— 实测：canceled=true 的任务被续跑后，
    // handler 在第一个文件就退出，任务却显示 done，用户看到「什么都没做就完成了」。
    if (job.status !== 'canceled') job.canceled = false;
    job.updatedAt = new Date().toISOString();
    job.finishedAt = job.updatedAt;   // v2.20（T06）：任务记录显示「何时结束」
    job.done = true;
    this._clearCancelWatchdog(job.id);
    await this._persistTerminal(job);
  }

  /**
   * 站点数据目录热切换：清空属于旧目录的内存队列状态，随后由调用方 resume() 从新目录重新装载。
   * 只在队列空闲时允许（首次站点初始化切换目录发生在建任务之前）；仍有任务在跑时返回 false。
   */
  resetForRoot() {
    if (this.active > 0 || this.waiting.length > 0) return false;
    for (const j of this.known.values()) {
      if (j && ['pending', 'running'].includes(j.status)) return false;
    }
    if (this._cancelTimers) {
      for (const t of this._cancelTimers.values()) clearTimeout(t);
      this._cancelTimers.clear();
    }
    this.known.clear();
    this.pendingWrites.clear();
    this._released = new Set();
    return true;
  }

  // 重启恢复：把磁盘上未完成的任务重新入队（断点续跑）；
  // 顺带清理超过 7 天的终态（done/failed/canceled）记录（加固 9，只清记录不清产物）
  async resume() {
    let resumed = 0;
    let pruned = 0;
    let jobs = [];
    try { jobs = await this.meta.list('jobs'); } catch (e) { jobs = []; }
    const now = Date.now();
    for (const job of jobs) {
      if (TERMINAL_STATUSES.includes(job.status)) {
        const at = Date.parse(job.updatedAt || job.createdAt || '');
        // 时间缺失（at 为 NaN）时年龄未知，保守不动
        if (Number.isFinite(at) && now - at > JOB_TTL_MS) {
          try { await this.meta.delete('jobs', job.id); pruned++; }
          catch (e) { /* 清理失败不影响恢复主流程 */ }
        }
        continue;
      }
      if (job.status !== 'pending' && job.status !== 'running') continue;
      this._load(job);
      job.status = 'pending';
      job.canceled = false;          // v2.22.2：见 _run 里的同一处说明
      this.report(job, '服务重启，任务续跑');
      this.waiting.push(job.id);
      resumed++;
    }
    if (pruned) console.log(`[queue] 已清理 ${pruned} 条超过 7 天的终态任务记录（产物不受影响）`);
    this._pump();
    return resumed;
  }
}

function createQueue(cfg, metaRepo, deployment) {
  // 旧调用只传 config.queue 与 meta，显式 AA 部署才装载 PG Worker。
  const kind = (cfg && (cfg.driver || cfg.queue)) || 'inprocess';
  if (deployment?.mode === 'active-active') {
    if (kind !== 'pg') throw new Error('active-active 需要 queue.driver: pg');
    const { PgQueue } = require('./pgqueue');
    return new PgQueue(metaRepo, { ...cfg.pg, concurrency: Number(cfg.concurrency ?? 2), siteId: deployment.siteId });
  }
  // v2.16.0：单机队列沿用原先的取整和回退规则。
  const concurrency = Number(cfg && cfg.concurrency) >= 1 ? Math.floor(Number(cfg.concurrency)) : 2;
  if (kind === 'pg') throw new Error('queue.driver: pg 需要 deployment.mode: active-active');
  if (kind === 'inprocess') return new InProcessQueue(metaRepo, { concurrency });
  if (kind === 'redis' || kind === 'bullmq') {
    const { RedisQueue } = require('./redisqueue');
    return new RedisQueue((cfg && cfg.redis) || {}, metaRepo, { concurrency });
  }
  throw new Error('未知的队列类型：' + kind);
}

module.exports = { enqueueFollowUp, InProcessQueue, createQueue, leaseExpired, JOB_TTL_MS, TERMINAL_STATUSES,
  appendProgress, PROGRESS_CAP, CANCEL_GRACE_MS };
