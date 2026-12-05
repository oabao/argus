// core/pool.js —— 有界并发池（零依赖，唯一实现）
//
// 为什么单独抽出来：说明侧（explainer）与检查侧（detector）的外层都是「逐文件」循环，
// v2.26 起两侧都要按「任务内并行度」并发跑。并发池写两份必然漂移（一份能及时取消、另一份不能，
// 排查时就只能靠猜），所以只留这一份。
//
// 关键语义（改之前先读）：
//   · limit ≤ 1 时**完全退化成串行**（P1 验收：任务内并行度设为 1，行为与以前逐字一致）；
//   · 结果按下标顺序返回（调用方拿到的 out[i] 与 items[i] 对应），与完成顺序无关；
//   · 单个任务抛异常 → 整个 Promise.all 失败。调用方要「单点失败不拖垮整体」必须自己 try/catch
//     （引擎两侧都这么做了：单文件失败只计一次失败，不中断其它文件）。
'use strict';

/**
 * @param {Array} items 待处理项
 * @param {number} limit 并发上限（≤1 = 串行）
 * @param {(item:any, index:number)=>Promise<any>} fn 处理函数
 * @returns {Promise<Array>} 与 items 同序的结果数组
 */
async function poolMap(items, limit, fn) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return [];
  const cap = Math.max(1, Math.min(Number(limit) || 1, list.length));
  const out = new Array(list.length);
  let next = 0;
  const worker = async () => {
    while (true) {
      const i = next++;
      if (i >= list.length) return;
      out[i] = await fn(list[i], i);
    }
  };
  await Promise.all(Array.from({ length: cap }, worker));
  return out;
}

module.exports = { poolMap };
