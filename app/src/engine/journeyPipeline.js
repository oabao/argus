// engine/journeyPipeline.js —— 旅程生成的阶段化流水线与确定性兜底
//
// 依据 docs/代码走读旅程优化设计方案.md：
//   §4.1 阶段化流水线（9 阶段，每阶段独立状态、失败互不影响）
//   §4.2 确定性分层（模型失败时的兜底顺序，**明确要求不能退化成路径字典序**）
//   §4.3 文件级排序的 7 级恢复
//   §4.4 模块聚类（每模块至少 1 个 hunk、上限 30、未归类必须显式展示）
//   §5.1 阶段状态模型
//   §9.1 结构校验（白名单、重复、遗漏、非法引用）
//
// 为什么单独一个模块：这些全是**纯函数 + 无 IO**，与 journey.js 的编排逻辑分开，
// 好处是「模型怎么失败都影响不到这里」—— 兜底路径必须永远可用（设计 §4.2 的原话：
// 「模型调用之前先完成确定性处理」）。
'use strict';

/* ============================================================
   §4.2 确定性分层
   ============================================================ */

// 设计给的默认层级顺序（从「离用户最近」到「离用户最远」）：
//   入口/路由 → API/控制层 → 领域逻辑 → 数据模型/存储 → 外部依赖/基础设施
//   → 输出/UI → 异常/兼容 → 配置/迁移 → 测试 → 文档
// 数值越小越先读 —— 这是「按人理解改动的顺序」，不是按目录名字母序。
const LAYERS = [
  { lv: 0, key: 'entry', name: '入口 / 路由', re: /(^|\/)(main|index|app|server|router|routes?|cmd|cli|entry|bootstrap)\b/i },
  { lv: 1, key: 'api', name: 'API / 控制层', re: /(^|\/)(api|apis|controller|controllers|handler|handlers|http|rest|graphql|endpoint|middleware)\//i },
  { lv: 2, key: 'domain', name: '领域逻辑 / 服务层', re: /(^|\/)(domain|service|services|usecase|core|logic|biz|business|engine|feature)\//i },
  { lv: 3, key: 'storage', name: '数据模型 / 存储层', re: /(^|\/)(model|models|repo|repository|dao|db|database|storage|store|orm|migration|schema|segment|column|index)\//i },
  { lv: 4, key: 'infra', name: '外部依赖 / 基础设施', re: /(^|\/)(infra|infrastructure|lib|libs|vendor|third[_-]?party|client|clients|adapter|adapters|io|net|rpc)\//i },
  { lv: 5, key: 'ui', name: '输出 / UI', re: /(^|\/)(ui|view|views|page|pages|component|components|public|static|assets|style|styles|css|render|template|templates)\//i },
  { lv: 6, key: 'compat', name: '异常 / 兼容', re: /(^|\/)(compat|legacy|deprecated|migration_?old|backup|fallback|error|errors|exception|exceptions)\//i },
  { lv: 7, key: 'config', name: '配置 / 迁移', re: /(^|\/)(config|configs|conf|settings|env|deploy|ci|\.github|\.gitlab|docker|k8s|chart|charts|migrate|script|scripts|tool|tools)\//i },
  { lv: 8, key: 'test', name: '测试', re: /(^|\/)(test|tests|spec|specs|__tests__|e2e|fixture|fixtures|mock|mocks)\//i },
  { lv: 9, key: 'doc', name: '文档', re: /(^|\/)(doc|docs|readme|changelog|changelogs|guide|guides|wiki|manual)\//i }
];

// 根目录下的文件名（没有目录前缀时用扩展名/名字判断）
const ROOT_FILE_HINTS = [
  { lv: 8, re: /(^|\/)[^/]*\.(test|spec)\.[a-z]+$/i },
  { lv: 8, re: /(^|\/)[^/]*_test\.[a-z]+$/i },
  { lv: 9, re: /(^|\/)(readme|changelog|contributing|license)(\.[a-z]+)?$/i },
  { lv: 7, re: /(^|\/)[^/]*\.(ya?ml|toml|ini|conf|env)$/i },
  { lv: 7, re: /(^|\/)(dockerfile|makefile|\.gitlab-ci\.yml)$/i }
];

function layerOf(filePath) {
  const p = String(filePath || '').replace(/\\/g, '/');
  const withDir = p.indexOf('/') >= 0 ? p : './' + p;   // 根目录文件补个前缀，让正则的 (^|/) 生效
  for (const h of ROOT_FILE_HINTS) if (h.re.test(withDir)) return h.lv;
  for (const L of LAYERS) if (L.re.test(withDir)) return L.lv;
  // 未命中任何规则：当成领域代码（最中性的一层）—— 而不是扔到最末尾，
  // 否则「没写在这张表里的目录」会全部排到文档后面，明显不合理。
  return 2;
}

function layerName(lv) {
  const L = LAYERS.find(x => x.lv === lv);
  return L ? L.name : '其他';
}

/**
 * 确定性顺序（§4.2）：按层级 → 文件路径 → 行号。
 * 注意：**不能**退化成纯路径字典序（设计明确要求）。
 */
function deterministicOrder(hunks) {
  const list = Array.isArray(hunks) ? hunks.filter(Boolean) : [];
  return list.slice().sort((a, b) => {
    const la = layerOf(a.file), lb = layerOf(b.file);
    if (la !== lb) return la - lb;
    const af = String(a.file || ''), bf = String(b.file || '');
    if (af !== bf) return af < bf ? -1 : 1;
    const aa = Number(a.at) || 0, ba = Number(b.at) || 0;
    if (aa !== ba) return aa - ba;
    return String(a.id) < String(b.id) ? -1 : (String(a.id) > String(b.id) ? 1 : 0);
  });
}

/* ============================================================
   §4.3 文件级排序的 7 级恢复
   ============================================================ */

// 从文本里扫出「看起来像路径」的片段（第 4 级恢复用）
function scanPaths(text, whitelistSet) {
  const s = String(text || '');
  const found = [];
  // 白名单已经知道全部合法路径：直接按「出现位置」找它们最省事也最准，
  // 比写一个通用路径正则可靠得多（通用正则会误抓 URL、注释里的示例）。
  const hits = [];
  for (const p of whitelistSet) {
    let idx = s.indexOf(p);
    while (idx >= 0) { hits.push({ p, idx }); idx = s.indexOf(p, idx + 1); }
  }
  hits.sort((a, b) => a.idx - b.idx);
  const seen = new Set();
  for (const h of hits) {
    if (seen.has(h.p)) continue;
    seen.add(h.p); found.push(h.p);
  }
  return found;
}

// 去掉 markdown 代码围栏（模型很爱加 ```json）
function stripFence(s) {
  return String(s || '').replace(/```[a-zA-Z]*\n?/g, '').replace(/```/g, '');
}

// 在文本里找出第一个 { 或 [ 到最后一个 } 或 ] 的片段（尽量抠出 JSON）
function sliceJsonish(s) {
  const t = String(s || '');
  const starts = [t.indexOf('{'), t.indexOf('[')].filter(i => i >= 0);
  if (!starts.length) return '';
  const i = Math.min.apply(null, starts);
  const ends = [t.lastIndexOf('}'), t.lastIndexOf(']')].filter(x => x >= 0);
  const j = ends.length ? Math.max.apply(null, ends) : -1;
  return j > i ? t.slice(i, j + 1) : t.slice(i);
}

/**
 * 把任意模型输出恢复成「白名单内的文件路径序列」。
 * @param {string} raw 模型原始输出
 * @param {string[]} whitelist 合法文件路径
 * @returns {{order:string[], appended:string[], level:number, note:string}}
 *   order   —— 模型给出的、经过白名单校验的相对顺序
 *   appended—— 模型漏掉的（按确定性顺序补在末尾，由调用方拼）
 *   level   —— 命中的恢复级别（1 最理想，7 表示完全失败）
 */
function recoverFiles(raw, whitelist) {
  const wl = (Array.isArray(whitelist) ? whitelist : []).map(String);
  const wlSet = new Set(wl);
  const text = String(raw == null ? '' : raw);
  if (!text.trim()) return { order: [], appended: wl.slice(), level: 7, note: '模型无输出' };

  const takeUnique = (arr) => {
    const out = []; const seen = new Set();
    for (const x of arr) {
      const p = String(x);
      if (!wlSet.has(p) || seen.has(p)) continue;   // §9.1 白名单校验
      seen.add(p); out.push(p);
    }
    return out;
  };
  const finish = (arr, level, note) => {
    const order = takeUnique(arr);
    const got = new Set(order);
    const appended = wl.filter(p => !got.has(p));
    return { order, appended, level, note };
  };

  // ---- 1. 严格 JSON ----
  const jsonish = sliceJsonish(stripFence(text));
  if (jsonish) {
    try {
      const obj = JSON.parse(jsonish);
      const arr = Array.isArray(obj) ? obj : (obj && (obj.files || obj.order));
      if (Array.isArray(arr)) {
        // 元素可能是字符串，也可能是 {file|path}
        const flat = arr.map(x => (typeof x === 'string') ? x : (x && (x.file || x.path || '')));
        if (flat.every(x => typeof x === 'string' && x)) return finish(flat, 1, '');
      }
    } catch (e) { /* silent-ok: JSON 解析失败是设计内的常态，继续走下一级恢复（§4.3 的 7 级降级） */ }
  }

  // ---- 2. 裸字符串数组（可能在 JSON 之外）----
  const arrM = /\[([^\]]*)\]/.exec(stripFence(text));
  if (arrM) {
    const parts = arrM[1].split(',').map(x => x.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    if (parts.length && parts.every(p => wlSet.has(p))) return finish(parts, 2, '从裸数组恢复');
  }

  // ---- 3. 对象数组 {file|path} ----
  const objM = /\{[^{}]*"?(?:file|path)"?\s*:\s*"([^"]+)"[^{}]*\}/g;
  const objs = []; let m;
  while ((m = objM.exec(text)) !== null) objs.push(m[1]);
  if (objs.length) return finish(objs, 3, '从对象数组恢复');

  // ---- 4. 文本扫描已知路径 ----
  const scanned = scanPaths(stripFence(text), wlSet);
  if (scanned.length) return finish(scanned, 4, '从文本扫描恢复');

  // ---- 5. 去重白名单补齐（有扫描结果但被过滤光 / 有 JSON 但全非法）----
  //   到这里说明前面的结构都不成立，只能靠「文本里出现过哪些合法路径」
  //   已经在第 4 级覆盖；所以第 5 级是「按出现次数」再捞一遍（处理 JSON 截断成半截的情况）。
  const halfJson = /"files"\s*:\s*\[([^\]]*)/.exec(stripFence(text));
  if (halfJson) {
    const parts = halfJson[1].split(',').map(x => x.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    const valid = parts.filter(p => wlSet.has(p));
    if (valid.length) return finish(valid, 5, '从截断输出恢复');
  }

  // ---- 6. 完全无法解析：交回确定性顺序（level 7）----
  return { order: [], appended: wl, level: 7, note: '无法解析模型输出' };
}

/* ============================================================
   §4.4 模块聚类 + §9.1 结构校验
   ============================================================ */

// 按目录自动聚类（模型没给模块时的兜底）
function autoCluster(hunks, opts) {
  const o = opts || {};
  const max = Number(o.max) || 30;
  const list = Array.isArray(hunks) ? hunks.filter(Boolean) : [];
  const groups = new Map();
  for (const h of list) {
    const p = String(h.file || '').replace(/\\/g, '/');
    const parts = p.split('/').filter(Boolean);
    // 取前两级目录作为模块名（src/api/x.cpp → src/api），文件在根目录则用文件名
    let key = parts.length >= 2 ? parts.slice(0, 2).join('/') : (parts[0] || '未归类');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(h.id);
  }
  let mods = [...groups.entries()].map(([name, ids], i) => ({
    id: 'auto-' + (i + 1), name, summary: '', hunks: ids, source: 'rule'
  }));
  // 超过上限：把最小的几个合并成「其他改动」（不能丢 hunk）
  if (mods.length > max) {
    mods.sort((a, b) => b.hunks.length - a.hunks.length);
    const keep = mods.slice(0, max - 1);
    const rest = mods.slice(max - 1);
    keep.push({
      id: 'auto-other', name: '其他改动（' + rest.length + ' 个目录）',
      summary: '', hunks: rest.flatMap(m => m.hunks), source: 'rule'
    });
    mods = keep;
  }
  return mods;
}

/**
 * 校验模型给的模块：只保留真实 hunk；没被任何模块覆盖的 hunk 进「未归类」组。
 * 设计 §4.4：「未归类改动必须显式展示，不能静默丢失」。
 */
function validateModules(rawModules, hunks) {
  const list = Array.isArray(hunks) ? hunks.filter(Boolean) : [];
  const ids = new Set(list.map(h => String(h.id)));
  const out = [];
  const claimed = new Set();

  for (const m of (Array.isArray(rawModules) ? rawModules : [])) {
    if (!m || typeof m !== 'object') continue;
    const hs = (Array.isArray(m.hunks) ? m.hunks : []).map(String).filter(id => {
      if (!ids.has(id)) return false;        // §9.1 白名单
      if (claimed.has(id)) return false;      // 一个 hunk 只归主模块一次
      claimed.add(id); return true;
    });
    if (!hs.length) continue;                // 每模块至少 1 个有效 hunk
    out.push({
      id: String(m.id || ('m' + (out.length + 1))),
      name: String(m.name || m.title || '').slice(0, 60) || ('模块 ' + (out.length + 1)),
      summary: String(m.summary || m.desc || '').slice(0, 400),
      hunks: hs,
      source: m.source === 'rule' ? 'rule' : 'model'
    });
  }

  // 未被覆盖的 → 显式「未归类」
  const orphans = list.map(h => String(h.id)).filter(id => !claimed.has(id));
  if (orphans.length) {
    out.push({
      id: 'unclassified', name: '未归类改动',
      summary: '这些改动没有被模型归入任何模块，按文件与行号排列。',
      hunks: orphans, source: 'rule'
    });
  }
  return out;
}

/* ============================================================
   §5.1 阶段状态模型
   ============================================================ */

const STAGE_NAMES = ['parse', 'fileOrder', 'moduleCluster', 'knowledge',
  'mainChain', 'hunkOrder', 'nodeText', 'riskPath', 'coverage'];
const STATUSES = ['success', 'partial', 'failed', 'fallback', 'pending'];

function stageState(o) {
  const x = o || {};
  const status = STATUSES.includes(x.status) ? x.status : 'pending';
  return {
    status,
    attempts: Number.isFinite(Number(x.attempts)) ? Number(x.attempts) : 0,
    source: ['model', 'agent', 'rule'].includes(x.source) ? x.source : 'rule',
    failedUnits: Array.isArray(x.failedUnits) ? x.failedUnits.map(String) : [],
    reason: x.reason ? String(x.reason).slice(0, 200) : '',
    inputHash: x.inputHash ? String(x.inputHash) : '',
    outputHash: x.outputHash ? String(x.outputHash) : '',
    updatedAt: x.updatedAt || new Date().toISOString()
  };
}

function createPipeline() {
  const stages = {};
  for (const n of STAGE_NAMES) stages[n] = stageState({ status: 'pending' });
  return {
    stages,
    markStage(name, patch) {
      if (!STAGE_NAMES.includes(name)) return false;
      // 合并旧值再归一化：局部更新不会丢掉 attempts 等字段
      this.stages[name] = stageState(Object.assign({}, this.stages[name], patch || {},
        { updatedAt: new Date().toISOString() }));
      return true;
    }
  };
}

/* ============================================================
   §9.3 质量指标
   ============================================================ */

// ids 来自当前 diff / 批次。仅计这些节点，每个 id 只算一次。
function nodeTextCoverage(ids, nodes) {
  const wanted = [...new Set(ids)];
  const missing = wanted.filter(id => typeof nodes?.[id]?.why !== 'string' || !nodes[id].why.trim());
  const covered = wanted.length - missing.length;
  return { covered, total: wanted.length, missing, status: !covered ? 'failed' : missing.length ? 'partial' : 'success' };
}

/**
 * 从 order + modules + stages 算质量指标（前端质量状态区直接用）。
 *
 * v2.24：按设计文档 §9.3 的 13 个指标补齐。原来只有覆盖率与来源分布两个，
 * 结果是「任务成功了，但用户拿到的旅程到底可不可信」完全看不出来 ——
 * 这正是设计文档强调的：「重点不是只看任务成功」。
 *
 * 纯函数：不依赖调用时序，可单测；所有比例都是 0~100 的整数（前端直接显示 X%）。
 *
 * @param {string[]} order  最终顺序（hunkId 数组）
 * @param {Array} modules   模块数组
 * @param {object} stageMap createPipeline().stages
 * @param {object} [extra]  额外数据：{ manual, skipped, findingsHunkIds, aiOrder }
 * @returns {object} 指标集合
 */
function qualityStats(order, modules, stageMap, extra) {
  const ids = Array.isArray(order) ? order.map(String) : [];
  const mods = Array.isArray(modules) ? modules : [];
  const st = stageMap || {};
  const ex = extra || {};
  const covered = new Set();
  for (const m of mods) {
    for (const id of (m && m.hunks) || []) covered.add(String(id));
  }
  const total = ids.length;
  const coveredN = ids.filter(id => covered.has(id)).length;
  const ruleN = ids.filter(id => {
    const m = mods.find(x => (x.hunks || []).map(String).includes(id));
    return m && m.source === 'rule';
  }).length;
  // v2.24（§9.3「重点不是只看任务成功」）：分母为 0 时返回 **null（不适用）**，
  // 不能返回 100。100 会被读成「完美」，而实际是「什么都没有，没法算」——
  // 一个空旅程报「覆盖率 100%」正是最误导人的那种指标。
  const pct = (n, d) => (d > 0 ? Math.round(n / d * 100) : null);
  const stageOk = (name) => !!(st[name] && st[name].status === 'success');
  const stageAny = (name) => !!(st[name] && ['success', 'partial'].includes(st[name].status));

  // ---- §9.3 的 13 个指标 ----
  // ① 旅程整体完成率 = 覆盖且有说明的节点 / 总数
  const withText = ids.filter(id => {
    const m = mods.find(x => (x.hunks || []).map(String).includes(id));
    return !!m;
  }).length;
  const completeness = pct(Math.max(coveredN, withText), total);
  // ②~⑥ 各阶段成功率（文件级排序 / 模块聚类 / 批次排序 / 节点说明 / JSON 首次通过率）
  const fileOrderRate = stageOk('fileOrder') ? 100 : (st.fileOrder && st.fileOrder.status === 'partial' ? 50 : 0);
  const moduleRate = stageOk('moduleCluster') ? 100 : (stageAny('moduleCluster') ? 50 : 0);
  // 批次成功率：从 fileOrder 的 attempts / failedUnits 推
  const fo = st.fileOrder || {};
  const attempts = Number(fo.attempts) || 0;
  const failedBatches = Array.isArray(fo.failedUnits) ? fo.failedUnits.length : 0;
  const batchRate = attempts > 0 ? pct(Math.max(0, attempts - failedBatches), attempts) : (stageOk('fileOrder') ? 100 : 0);
  const text = ex.nodes && nodeTextCoverage(ids, ex.nodes);
  const nodeRate = text ? pct(text.covered, text.total)
    : stageOk('nodeText') ? 100 : (st.nodeText && st.nodeText.status === 'partial' ? 50 : 0);
  // JSON 首次通过率：没有「重试」记录就视为一次过（attempts<=1）
  const jsonFirstPass = (!attempts || attempts <= 1) ? 100 : pct(1, attempts);
  // ⑦ 重试成功率：本次有重试且最终成功 = 100；有重试仍失败 = 0；没重试 = null（不适用）
  const retrySuccess = attempts > 1 ? (stageOk('fileOrder') ? 100 : 0) : null;
  // ⑧ 规则兜底比例 = 由规则产出的模块覆盖的节点 / 总数
  const ruleFallback = pct(ruleN, total);
  // ⑨ hunk 覆盖率
  const hunkCoverage = pct(coveredN, total);
  // ⑩ 未归类比例 = 不在任何模块里的节点 / 总数
  const uncategorized = pct(total - coveredN, total);
  // ⑪ 用户人工重排比例：有 manual 且与 aiOrder 不同 = 100
  const manual = !!ex.manual;
  const aiOrder = Array.isArray(ex.aiOrder) ? ex.aiOrder.map(String) : null;
  const reordered = manual && aiOrder && aiOrder.length
    ? (aiOrder.join(',') !== ids.join(',') ? 100 : 0)
    : (manual ? 100 : 0);
  // ⑫ 用户跳过节点比例：skipped / 总数
  const skipped = Array.isArray(ex.skipped) ? ex.skipped.length : 0;
  const skipRate = pct(skipped, total);
  // ⑬ Findings 与旅程节点关联率：有发现的 hunk 里，多少在旅程顺序中
  const fIds = Array.isArray(ex.findingsHunkIds) ? ex.findingsHunkIds.map(String) : [];
  const idSet = new Set(ids);
  const findingLink = fIds.length ? pct(fIds.filter(id => idSet.has(id)).length, fIds.length) : null;

  return {
    total,
    covered: coveredN,
    uncovered: total - coveredN,
    coverRate: hunkCoverage,
    ruleOrdered: ruleN,
    modelOrdered: total - ruleN,
    // v2.24：§9.3 指标
    completeness,
    fileOrderRate,
    moduleRate,
    batchRate,
    nodeRate,
    jsonFirstPass,
    retrySuccess,
    ruleFallback,
    hunkCoverage,
    uncategorized,
    reordered,
    skipRate,
    findingLink,
    stages: stageMap || {}
  };
}

module.exports = {
  LAYERS, layerOf, layerName, deterministicOrder,
  recoverFiles,
  autoCluster, validateModules,
  STAGE_NAMES, stageState, createPipeline,
  qualityStats, nodeTextCoverage
};
