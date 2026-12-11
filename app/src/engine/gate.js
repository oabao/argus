// engine/gate.js —— 全局并发闸门（第 3 层，唯一硬边界）
//
// 为什么需要它：并发有两层「用户可调」的量 —— queue.concurrency（任务级，默认 2）×
// settings.concurrency（任务内，model 3 / agent 2 / score 4）。两层相乘会失控：
// 10 个任务 × 10 个模型 = 100 路同时在飞，网关必然 429，本机也先被内存拖死。
// 这一层**不受前两层影响**：它是全进程的硬上限，任何调用路径（REST / MCP / 后台触发）
// 都要先过它，所以无论上面怎么配，在飞请求数都不可能超过 max。
//
// 设计取舍：
//   · 零依赖、纯计数，不给热路径加 measurable 开销（llmChat 每处调用都会过它）；
//   · 排队有上限（waitMs）：等太久就明确回「系统正忙」（GATE_BUSY），
//     让用户看到一句人话，而不是干等到 HTTP 超时才弹出「请求超时 120 秒」；
//   · release 时**同步**把槽交给队首（不经过 setTimeout），避免排队请求白白多等一个 tick；
//   · peak 是最有价值的一列数据：它是回答「max 该设多大」的唯一依据。
'use strict';

function gateBusy(max, wait) {
  return Object.assign(new Error(`系统正忙：全局并发上限 ${max}，排队已等 ${Math.round(wait / 1000)}s。请稍后重试`), { code: 'GATE_BUSY' });
}

// 一个信号只属于一次 gate.run。把租约丢失传到实际 fetch，包括响应头返回后的 SSE 读流。
function requestController(signal) {
  const ctrl = new AbortController();
  if (signal) {
    signal.throwIfAborted();
    signal.addEventListener('abort', () => ctrl.abort(signal.reason), { once: true });
  }
  return ctrl;
}

function createGate(limit, waitMs) {
  const max = Math.max(1, Number(limit) || 8);
  const wait = Math.max(0, Number(waitMs) || 0);
  let inflight = 0;
  let peak = 0;
  const queue = [];

  // inflight / max / waiting / peak —— /api/version 与「任务记录」页头直接展示这份数字
  const stats = () => ({ inflight, max, waiting: queue.length, peak });

  function release() {
    inflight = Math.max(0, inflight - 1);
    const next = queue.shift();
    if (!next) return;
    // 出队即取消它的超时计时器，否则那一枪稍后会打到「已经拿到槽」的请求上
    if (next.timer) clearTimeout(next.timer);
    inflight++;
    peak = Math.max(peak, inflight);
    next.resolve();
  }

  function acquire() {
    if (inflight < max) {
      inflight++;
      peak = Math.max(peak, inflight);
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const slot = { resolve, reject, timer: null };
      if (wait > 0) {
        slot.timer = setTimeout(() => {
          const i = queue.indexOf(slot);
          if (i >= 0) queue.splice(i, 1);
          // 只在「等太久」时拒绝：用户能据此决定是重试还是去看别的
          reject(gateBusy(max, wait));
        }, wait);
      }
      queue.push(slot);
    });
  }

  async function run(fn) {
    await acquire();
    try { return await fn(); }
    finally { release(); }
  }

  return { acquire, release, run, stats };
}

module.exports = { createGate, gateBusy, requestController };
