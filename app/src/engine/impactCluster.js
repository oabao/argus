// engine/impactCluster.js —— 结构化描述的聚类中心（策略 B 的实现，零依赖 / 确定性 / 可单测）
//
// 为什么聚类有用（docs/增量影响判定规范.md 第二章策略 B）：
//   每处已有产物都有一份结构化描述（函数 / 符号 / 调用方 / 被调方 / 契约 / 业务标签）。
//   新 diff 到来时如果逐个比对，比较次数是 N×M；先聚类再比，降成 N×K（K = 聚类数）。
//   并且「同族改动」本来就是一锅：命中其中一族，整族都得重建。
//
// ⚠ 唯一的硬约束：**确定性**。同一个输入两次聚类必须得到同一份结果 ——
//   否则判定结果不可复现、事后无法审计（规范 B-1 末尾）。
//   因此本模块：所有集合先排序、所有并列按「下标小者优先」、随机数只用固定种子的 LCG，
//   并且输入先按稳定 key 排序再聚类（顺带做到「输入顺序不影响结果」）。
//
// 相似度口径见规范 B-4：公共契约 > 相同符号 / 调用链交集 > 同模块 > 业务标签 > 文本相似度（最低）。
// 默认加权 Jaccard（各实体集合的交并比加权求和），全部字段无交集时相似度为 0。
'use strict';

// ---- 相似度权重（B-4 表格的顺序与量级）----
// 权重是**相对**比值，绝对值不重要；这里选 4/3/3/1.5/1/0.5 让「同一契约」压过其余全部信号之和的一半，
// 「文本相似度」单独永远到不了默认阈值 0.6（规范要求：文本不得单独作为命中依据）。
const DEFAULT_WEIGHTS = {
  contract: 4,
  symbol: 3,
  callchain: 3,
  module: 1.5,
  biz: 1,
  text: 0.5
};
const SIGNALS = ['contract', 'symbol', 'callchain', 'module', 'biz', 'text'];
const ALGORITHMS = ['kmeans', 'kmeans++', 'hierarchical', 'dbscan', 'graph-community', 'none'];
const METRICS = ['weighted-jaccard', 'jaccard'];

const DEFAULT_OPTS = {
  algorithm: 'kmeans++',
  clusterMax: 40,
  clusterTarget: 20,
  policy: 'merge',
  hitThreshold: 0.6,
  metric: 'weighted-jaccard',
  seed: 20261206,
  dbscanMinPts: 2
};

function str(v) { return String(v == null ? '' : v).trim(); }
function lower(v) { return str(v).toLowerCase(); }

// ============================================================================
// §1 特征抽取
// ============================================================================
/**
 * 取节点标识：调用链节点既认名字也认文件（`name` 与 `loc` 的路径段），
 * 因为不同模块里常有同名函数（`init` / `run`），只按名字会把两条无关链判成有交集。
 */
function nodeKeys(list) {
  const out = new Set();
  for (const it of Array.isArray(list) ? list : []) {
    if (!it) continue;
    const name = lower(it.name);
    if (name) out.add('n:' + name);
    const loc = str(it.loc);
    if (loc) {
      const file = loc.split(':')[0].replace(/\\/g, '/');
      if (file) out.add('f:' + lower(file));
    }
  }
  return out;
}

/** 模块标签：目录全路径 + 各段（`src/order/service.js` → src/order、order、src） */
function moduleKeys(filepath) {
  const out = new Set();
  const p = str(filepath).replace(/\\/g, '/');
  if (!p) return out;
  const segs = p.split('/').filter(Boolean);
  segs.pop(); // 去掉文件名
  if (!segs.length) return out;
  out.add(lower(segs.join('/')));
  for (const s of segs) out.add(lower(s));
  return out;
}

/** 文本 token：函数名 / 文件基名 / 符号名按非字母数字切开（最低权重，仅作微弱补充） */
function textKeys(item) {
  const out = new Set();
  const push = (s) => {
    for (const t of lower(s).split(/[^a-z0-9_\u4e00-\u9fff]+/)) {
      if (t && t.length >= 3) out.add(t);
    }
  };
  push(item && item.function);
  const p = str(item && item.file).replace(/\\/g, '/');
  if (p) {
    const base = p.split('/').pop() || '';
    push(base.replace(/\.[a-z0-9]+$/i, ''));
  }
  for (const s of Array.isArray(item && item.symbols) ? item.symbols : []) push(typeof s === 'string' ? s : s && s.name);
  return out;
}

function setOf(list, mapper) {
  const out = new Set();
  for (const it of Array.isArray(list) ? list : []) {
    const v = mapper(it);
    if (v) out.add(v);
  }
  return out;
}

/**
 * 结构化描述 → 特征集合（一次算好，后续全部复用）。
 * 兼容第三章 schema v1 的描述，也兼容 `{callers, callees, bizChain, contracts}` 这类局部形状。
 * @param {object} item 结构化描述
 * @returns {{contract:Set<string>, symbol:Set<string>, callchain:Set<string>,
 *            module:Set<string>, biz:Set<string>, text:Set<string>}}
 */
function featuresOf(item) {
  const it = item || {};
  const contracts = setOf(it.contracts, (c) => {
    if (!c) return '';
    if (typeof c === 'string') return lower(c);
    const kind = lower(c.kind || c.type);
    const value = lower(c.value || c.name || c.key);
    if (!value) return '';
    return (kind ? kind + ':' : '') + value;
  });
  const symbols = setOf(it.symbols, (s) => {
    const v = typeof s === 'string' ? s : s && (s.name || s.value);
    return v ? lower(v) : '';
  });
  // function 本身就是一个符号（描述里 function 与 symbols 可能不同步，两边都收）
  if (str(it.function)) symbols.add(lower(it.function));
  const callchain = new Set([...nodeKeys(it.callers), ...nodeKeys(it.callees)]);
  const modules = moduleKeys(it.file);
  for (const m of Array.isArray(it.modules) ? it.modules : []) {
    const v = lower(m);
    if (v) modules.add(v);
  }
  const biz = setOf(it.bizChain, (b) => lower(typeof b === 'string' ? b : b && (b.step || b.name)));
  return { contract: contracts, symbol: symbols, callchain, module: modules, biz, text: textKeys(it) };
}

// ============================================================================
// §2 相似度（加权 Jaccard）
// ============================================================================
function jaccardOf(a, b) {
  if (!a || !b || !a.size || !b.size) return { j: 0, inter: 0, union: 0 };
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  let inter = 0;
  for (const v of small) if (big.has(v)) inter++;
  const union = a.size + b.size - inter;
  return { j: union ? inter / union : 0, inter, union };
}

/**
 * 两个结构化描述的相似度。
 *
 * 归一化口径：分母是**全部信号的权重和**（不是「有交集的那几个信号」的权重和）。
 * 这一条很关键 —— 若按「active 信号」归一，两个改动只因为同在 `src/` 下（module 相同）
 * 就会得到 1.00 的相似度，聚类立刻退化成「一个簇装全部」，命中即全量重建。
 * 按全权重归一后，单靠「同一模块」最多 1.5/13 ≈ 0.12，永远到不了默认阈值 0.6 ——
 * 与规范 B-4「文本相似度不得单独作为命中依据」「契约命中即同族」的量级一致。
 *
 * @param {object} a 结构化描述或已抽好的特征
 * @param {object} b 同上
 * @param {string} [metric] `weighted-jaccard`（默认）/ `jaccard`
 * @param {object} [weights] 覆盖默认权重（便于单测与仓库级调参）
 * @returns {{score:number, strong:boolean, detail:Object<string,{jaccard:number, weight:number, inter:number, union:number}>}}
 *   strong = 契约/符号/调用链至少有一项命中（这三项才是「同族」的实质证据）
 */
function similarity(a, b, metric, weights) {
  const fa = isFeatures(a) ? a : featuresOf(a);
  const fb = isFeatures(b) ? b : featuresOf(b);
  const m = METRICS.includes(str(metric)) ? str(metric) : 'weighted-jaccard';
  const W = Object.assign({}, DEFAULT_WEIGHTS, weights || {});
  const detail = {};
  let weighted = 0;
  let totalWeight = 0;
  // 全集合口径（metric=jaccard 时用）
  const allA = new Set();
  const allB = new Set();
  let strong = false;
  for (const sig of SIGNALS) {
    const r = jaccardOf(fa[sig], fb[sig]);
    detail[sig] = { jaccard: r.j, weight: W[sig], inter: r.inter, union: r.union };
    totalWeight += W[sig];
    weighted += W[sig] * r.j;
    if (r.inter > 0 && (sig === 'contract' || sig === 'symbol' || sig === 'callchain')) strong = true;
    if (r.union > 0) {
      for (const v of fa[sig]) allA.add(sig + '\u0001' + v);
      for (const v of fb[sig]) allB.add(sig + '\u0001' + v);
    }
  }
  let score = 0;
  if (m === 'jaccard') {
    score = jaccardOf(allA, allB).j;
  } else {
    score = totalWeight > 0 ? weighted / totalWeight : 0;
  }
  // 四舍五入到 4 位：避免浮点尾差让「同一输入两次结果」在序列化后不等
  return { score: Math.round(score * 10000) / 10000, strong, detail };
}

function isFeatures(f) {
  return !!f && typeof f === 'object' && SIGNALS.every(s => f[s] instanceof Set);
}

// ============================================================================
// §3 确定性工具
// ============================================================================
/** 稳定排序 key：文件 → 函数 → hunkId → 原始下标（最后一级保证全序） */
function itemKey(item, i) {
  const it = item || {};
  return [
    lower(it.file), lower(it.function), str(it.hunkId), String(i).padStart(8, '0')
  ].join('\u0001');
}

/** mulberry32：固定种子的 LCG，只用于「完全并列」时的取舍（不给随机性留空间） */
function mulberry32(seed) {
  let a = (Number(seed) >>> 0) || 1;
  return function next() {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 簇的中位样本（medoid）：到本簇其余成员相似度之和最大的那个成员（并列取下标最小） */
function medoidOf(members, simAt) {
  if (!members.length) return -1;
  if (members.length === 1) return members[0];
  let best = members[0];
  let bestSum = -1;
  for (const m of members) {
    let sum = 0;
    for (const o of members) if (o !== m) sum += simAt(m, o);
    if (sum > bestSum + 1e-12) { bestSum = sum; best = m; }
  }
  return best;
}

function normOpts(opts) {
  const x = opts || {};
  const o = Object.assign({}, DEFAULT_OPTS);
  if (ALGORITHMS.includes(str(x.algorithm))) o.algorithm = str(x.algorithm);
  if (METRICS.includes(str(x.metric))) o.metric = str(x.metric);
  if (['merge', 'full', 'strict'].includes(str(x.policy))) o.policy = str(x.policy);
  const int = (v, d, min, max) => {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n)) return d;
    return Math.min(max, Math.max(min, n));
  };
  o.clusterMax = int(x.clusterMax, DEFAULT_OPTS.clusterMax, 1, 1000);
  o.clusterTarget = Math.min(o.clusterMax, int(x.clusterTarget, DEFAULT_OPTS.clusterTarget, 1, 1000));
  const thr = Number(x.hitThreshold);
  o.hitThreshold = Number.isFinite(thr) ? Math.min(1, Math.max(0, thr)) : DEFAULT_OPTS.hitThreshold;
  o.seed = int(x.seed, DEFAULT_OPTS.seed, 0, 2147483647);
  o.dbscanMinPts = int(x.dbscanMinPts, DEFAULT_OPTS.dbscanMinPts, 2, 100);
  o.weights = x.weights && typeof x.weights === 'object' ? x.weights : null;
  return o;
}

// ============================================================================
// §4 五种聚类算法（全部以「相似度矩阵 + 稳定顺序」为输入）
// ============================================================================
// 内部一律用「规范顺序位置」(0..n-1)，最后再映射回调用方的下标。

function runKmeans(n, simAt, k, seed, usePlusPlus) {
  const centers = [];
  if (n === 0) return [];
  centers.push(0);
  const rnd = mulberry32(seed);
  while (centers.length < k) {
    let best = -1;
    let bestScore = -1;
    let bestTie = 1;
    for (let i = 0; i < n; i++) {
      if (centers.includes(i)) continue;
      // 到最近中心的距离（1 - 相似度）
      let near = -Infinity;
      for (const c of centers) near = Math.max(near, simAt(i, c));
      const dist = 1 - near;
      if (usePlusPlus) {
        // kmeans++：按距离平方加权（确定性口径：用固定种子做加权抽样，种子不变则结果不变）
        const score = dist * dist;
        const tie = rnd();
        if (score > bestScore + 1e-12 || (Math.abs(score - bestScore) <= 1e-12 && tie < bestTie)) {
          bestScore = score; bestTie = tie; best = i;
        }
      } else if (dist > bestScore + 1e-12) {
        bestScore = dist; best = i;
      }
    }
    if (best < 0) break; // 已经没有可选的点
    centers.push(best);
  }
  let assign = new Array(n).fill(-1);
  for (let iter = 0; iter < 20; iter++) {
    let changed = false;
    const next = new Array(n).fill(-1);
    for (let i = 0; i < n; i++) {
      let bestC = 0;
      let bestS = -1;
      for (let c = 0; c < centers.length; c++) {
        const s = simAt(i, centers[c]);
        if (s > bestS + 1e-12) { bestS = s; bestC = c; }
      }
      next[i] = bestC;
      if (next[i] !== assign[i]) changed = true;
    }
    assign = next;
    // 中心 = 各自簇的中位样本
    for (let c = 0; c < centers.length; c++) {
      const members = [];
      for (let i = 0; i < n; i++) if (assign[i] === c) members.push(i);
      if (members.length) centers[c] = medoidOf(members, simAt);
    }
    if (!changed) break;
  }
  const groups = [];
  for (let c = 0; c < centers.length; c++) {
    const members = [];
    for (let i = 0; i < n; i++) if (assign[i] === c) members.push(i);
    if (members.length) groups.push(members);
  }
  return groups;
}

function runHierarchical(n, simAt, target, cutThreshold) {
  let groups = [];
  for (let i = 0; i < n; i++) groups.push([i]);
  const avgSim = (g1, g2) => {
    let sum = 0;
    let cnt = 0;
    for (const a of g1) for (const b of g2) { sum += simAt(a, b); cnt++; }
    return cnt ? sum / cnt : 0;
  };
  let guard = 0;
  while (groups.length > 1 && groups.length > target && guard++ < 10000) {
    let bi = -1;
    let bj = -1;
    let bs = -1;
    for (let i = 0; i < groups.length; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        const s = avgSim(groups[i], groups[j]);
        if (s > bs + 1e-12) { bs = s; bi = i; bj = j; }
      }
    }
    if (bi < 0) break;
    // 相似度低于切割阈值 → 剩下的都是「不同族」，继续合并没有意义
    if (bs < cutThreshold - 1e-12) break;
    const merged = groups[bi].concat(groups[bj]);
    groups = groups.filter((_, idx) => idx !== bi && idx !== bj);
    groups.push(merged);
  }
  return groups.sort((a, b) => Math.min(...a) - Math.min(...b));
}

function runDbscan(n, simAt, threshold, minPts) {
  const visited = new Array(n).fill(false);
  const groups = [];
  const noise = [];
  for (let i = 0; i < n; i++) {
    if (visited[i]) continue;
    visited[i] = true;
    const neighbors = [];
    for (let j = 0; j < n; j++) if (j !== i && simAt(i, j) + 1e-12 >= threshold) neighbors.push(j);
    if (neighbors.length + 1 < minPts) { noise.push([i]); continue; }
    const group = [i];
    for (const nb of neighbors) {
      if (!visited[nb]) {
        visited[nb] = true;
        const nb2 = [];
        for (let j = 0; j < n; j++) if (j !== nb && simAt(nb, j) + 1e-12 >= threshold) nb2.push(j);
        if (nb2.length + 1 >= minPts) {
          for (const k of nb2) if (!neighbors.includes(k)) neighbors.push(k);
        }
      }
      if (!group.includes(nb)) group.push(nb);
    }
    groups.push(group.sort((a, b) => a - b));
  }
  return groups.concat(noise);
}

/**
 * 图社区发现：零依赖下的做法 —— **带权标签传播（label propagation）**。
 *
 * 图怎么来：两个结构化描述的相似度 ≥ 阈值就连一条边，边权就是相似度（调用链/契约重合度越高边越粗）。
 * 传播怎么做：按**稳定顺序**逐点更新，把自己的标签改成「邻居边权之和最大」的那个标签；
 *   并列时取标签号小的（这一步是确定性的关键，不能用随机顺序 —— 否则同一份数据两次结果不同）。
 * 什么时候停：一轮下来没有任何标签变化，或到 20 轮上限。
 * 为什么它最贴合「同族改动」：同族 = 图里的连通社区；跨族的点因为边权达不到阈值，传不过去。
 */
function runGraphCommunity(n, simAt, threshold) {
  if (n === 0) return [];
  const adj = [];
  for (let i = 0; i < n; i++) adj.push([]);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const s = simAt(i, j);
      if (s + 1e-12 >= threshold && s > 0) { adj[i].push([j, s]); adj[j].push([i, s]); }
    }
  }
  const label = new Array(n);
  for (let i = 0; i < n; i++) label[i] = i;
  // 注意：这里**不消费随机数**。标签传播的确定性来自「稳定遍历顺序 + 并列取小标签」，
  // 用随机顺序反而会让同一份数据两次结果不同（规范 B-1 明令禁止）。
  for (let iter = 0; iter < 20; iter++) {
    let changed = false;
    for (let i = 0; i < n; i++) {
      if (!adj[i].length) continue;
      const weight = new Map();
      for (const [j, w] of adj[i]) weight.set(label[j], (weight.get(label[j]) || 0) + w);
      let bestLabel = label[i];
      let bestWeight = weight.get(label[i]) || 0;
      for (const [lb, w] of weight) {
        if (w > bestWeight + 1e-12 || (Math.abs(w - bestWeight) <= 1e-12 && lb < bestLabel)) {
          bestWeight = w; bestLabel = lb;
        }
      }
      if (bestLabel !== label[i]) { label[i] = bestLabel; changed = true; }
    }
    if (!changed) break;
  }
  const byLabel = new Map();
  for (let i = 0; i < n; i++) {
    const lb = label[i];
    if (!byLabel.has(lb)) byLabel.set(lb, []);
    byLabel.get(lb).push(i);
  }
  return [...byLabel.keys()].sort((a, b) => a - b).map(lb => byLabel.get(lb));
}

// ============================================================================
// §5 对外入口
// ============================================================================
/**
 * 聚类的唯一入口。
 *
 * @param {Array<object>} items 结构化描述数组（顺序不影响结果）
 * @param {object} [opts] {algorithm, clusterMax, clusterTarget, policy, hitThreshold, metric, seed}
 * @returns {{
 *   ok:boolean, algorithm:string, metric:string, seed:number, hitThreshold:number,
 *   clusters:Array<{id:string, members:number[], medoid:number, size:number,
 *                   overflow:boolean, noise:boolean, evidenceOk:boolean}>,
 *   saturated:boolean, action:string, notes:string[]
 * }}
 *   members 是**原始下标**；action='full' 表示饱和策略要求直接全量（调用方必须照做）
 */
function clusterItems(items, opts) {
  const list = Array.isArray(items) ? items : [];
  const o = normOpts(opts);
  const notes = [];
  const n = list.length;
  if (!n) {
    return {
      ok: true, algorithm: o.algorithm, metric: o.metric, seed: o.seed,
      hitThreshold: o.hitThreshold, clusters: [], saturated: false, action: 'none', notes
    };
  }
  // ① 稳定排序：确定性 + 输入顺序无关
  const keys = list.map((it, i) => itemKey(it, i));
  const order = list.map((_, i) => i).sort((a, b) => (keys[a] < keys[b] ? -1 : keys[a] > keys[b] ? 1 : a - b));
  const F = order.map(i => featuresOf(list[i]));
  const simCache = new Map();
  const simAt = (a, b) => {
    if (a === b) return 1;
    const k = a < b ? a + ':' + b : b + ':' + a;
    if (simCache.has(k)) return simCache.get(k);
    const s = similarity(F[a], F[b], o.metric, o.weights).score;
    simCache.set(k, s);
    return s;
  };

  // ② 跑算法
  let groups;
  switch (o.algorithm) {
    case 'kmeans': groups = runKmeans(n, simAt, o.clusterTarget, o.seed, false); break;
    case 'kmeans++': groups = runKmeans(n, simAt, o.clusterTarget, o.seed, true); break;
    case 'hierarchical': groups = runHierarchical(n, simAt, o.clusterTarget, o.hitThreshold); break;
    case 'dbscan': groups = runDbscan(n, simAt, o.hitThreshold, o.dbscanMinPts); break;
    case 'graph-community': groups = runGraphCommunity(n, simAt, o.hitThreshold); break;
    case 'none': groups = list.map((_, i) => [i]); break;
    default: groups = runKmeans(n, simAt, o.clusterTarget, o.seed, true); break;
  }
  groups = groups.filter(g => g && g.length).map(g => g.slice().sort((a, b) => a - b));
  groups.sort((a, b) => a[0] - b[0]);

  // ②b 「同族合并」后处理：k 均值族必须指定 k，k 猜大一点就会把同族拆成两簇
  //   （k = clusterTarget 而产物数只有寥寥几处时尤其明显）。这里把**中心相似度 ≥ 命中阈值**的簇并掉，
  //   语义上正是「同族就算同一个簇」；确定性由「每轮取全局最优 + 并列取小下标」保证。
  if (o.algorithm !== 'none' && groups.length > 1) {
    let guard = 0;
    while (groups.length > 1 && guard++ < 10000) {
      let bi = -1;
      let bj = -1;
      let bs = -1;
      for (let i = 0; i < groups.length; i++) {
        const si = medoidOf(groups[i], simAt);
        for (let j = i + 1; j < groups.length; j++) {
          const s = simAt(si, medoidOf(groups[j], simAt));
          if (s > bs + 1e-12) { bs = s; bi = i; bj = j; }
        }
      }
      if (bi < 0 || bs + 1e-12 < o.hitThreshold) break;
      const merged = groups[bi].concat(groups[bj]).sort((a, b) => a - b);
      groups = groups.filter((_, idx) => idx !== bi && idx !== bj);
      groups.push(merged);
    }
    groups.sort((a, b) => a[0] - b[0]);
  }

  // ③ 聚类数上限 + 饱和策略（B-2）
  let saturated = false;
  let action = 'none';
  let overflow = new Set();
  let noisePos = new Set();
  if (o.algorithm === 'dbscan') {
    // dbscan 把噪声点单独成簇，这里记下来（不参与「同族」判断）
    for (const g of groups) if (g.length === 1 && simAt(g[0], g[0]) === 1) {
      let lonely = true;
      for (let j = 0; j < n; j++) if (j !== g[0] && simAt(g[0], j) + 1e-12 >= o.hitThreshold) lonely = false;
      if (lonely) noisePos.add(g[0]);
    }
  }
  if (groups.length > o.clusterMax) {
    saturated = true;
    if (o.policy === 'full') {
      action = 'full';
      notes.push('聚类数 ' + groups.length + ' 超过上限 ' + o.clusterMax + '，饱和策略=full → 直接全量');
    } else if (o.policy === 'strict') {
      // 保留前 clusterMax 个簇（稳定顺序），溢出的成员各自单独成簇并标记 overflow：
      // 「新增改动单独成簇」= 它永远不会命中已有簇，等于只重建它自己。
      const keep = groups.slice(0, o.clusterMax);
      const spill = [];
      for (const g of groups.slice(o.clusterMax)) for (const p of g) { spill.push([p]); overflow.add(p); }
      groups = keep.concat(spill).sort((a, b) => a[0] - b[0]);
      notes.push('聚类数超过上限 ' + o.clusterMax + '，饱和策略=strict → 溢出的 ' + overflow.size + ' 个成员单独成簇');
    } else {
      // merge（默认）：反复合并「中心最相似」的两个簇，直到等于上限
      const state = groups.map(g => g.slice());
      while (state.length > o.clusterMax) {
        let bi = -1;
        let bj = -1;
        let bs = -1;
        for (let i = 0; i < state.length; i++) {
          for (let j = i + 1; j < state.length; j++) {
            const si = medoidOf(state[i], simAt);
            const sj = medoidOf(state[j], simAt);
            const s = simAt(si, sj);
            if (s > bs + 1e-12) { bs = s; bi = i; bj = j; }
          }
        }
        if (bi < 0) break;
        const merged = state[bi].concat(state[bj]).sort((a, b) => a - b);
        state.splice(bj, 1);
        state.splice(bi, 1, merged);
      }
      groups = state.sort((a, b) => a[0] - b[0]);
      notes.push('聚类数超过上限 ' + o.clusterMax + '，饱和策略=merge → 合并最近的簇至 ' + groups.length + ' 个（已饱和）');
    }
  }

  // ④ 输出（members 映射回原始下标）
  const clusters = groups.map((g, i) => {
    const members = g.map(p => order[p]).sort((a, b) => a - b);
    const medPos = medoidOf(g, simAt);
    return {
      id: 'c' + String(i + 1).padStart(2, '0'),
      members,
      medoid: medPos >= 0 ? order[medPos] : -1,
      size: members.length,
      overflow: g.some(p => overflow.has(p)),
      noise: g.some(p => noisePos.has(p)),
      // 证据完整性：簇内任一成员缺证据 → 该簇整体不可「安全复用」（安全阀 9）
      evidenceOk: members.every(m => {
        const ev = list[m] && list[m].evidence;
        return Array.isArray(ev) ? ev.length > 0 : !!ev;
      })
    };
  });
  if (saturated) notes.push('聚类已饱和（clusterMax=' + o.clusterMax + '）：建议调大上限或换算法（规范 6.7）');
  return {
    ok: true, algorithm: o.algorithm, metric: o.metric, seed: o.seed,
    hitThreshold: o.hitThreshold, clusters, saturated, action, notes
  };
}

/**
 * 新描述与簇的相似度（簇中心 = 中位样本，稳定且不依赖成员顺序）。
 * @param {object} desc 新改动的结构化描述
 * @param {Array<object>} items 参与聚类的既有描述
 * @param {{members:number[], medoid:number}} cluster clusterItems 产出的簇
 * @param {object} [opts] {metric, weights}
 * @returns {{score:number, strong:boolean, medoid:number, detail:object}}
 */
function similarityToCluster(desc, items, cluster, opts) {
  const o = opts || {};
  const c = cluster || {};
  const members = Array.isArray(c.members) ? c.members : [];
  if (!members.length) return { score: 0, medoid: -1, detail: {} };
  const med = Number.isInteger(c.medoid) && c.medoid >= 0 ? c.medoid : members[0];
  const r = similarity(desc, items[med], o.metric || DEFAULT_OPTS.metric, o.weights);
  return { score: r.score, strong: r.strong, medoid: med, detail: r.detail };
}

module.exports = {
  DEFAULT_WEIGHTS, SIGNALS, ALGORITHMS, METRICS, DEFAULT_OPTS,
  featuresOf, similarity, similarityToCluster, clusterItems,
  medoidOf, mulberry32, itemKey, nodeKeys, moduleKeys, jaccardOf
};
