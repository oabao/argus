// engine/journeyView.js —— 旅程「总览页」的视图推导（纯函数，零 IO）
//
// 依据 docs/代码走读旅程优化设计方案.md：
//   §3.1  L0 评审总览：一屏读完，且**必须区分「AI 结论」与「系统统计」**
//   §6.1  几千处改动默认只展示 10~30 个模块
//   §6.2  三种阅读模式（快速 / 标准 / 穷尽）
//   §7.5.2 主链路/模块依赖必须图形化；不可靠推断必须标注「模型推断 / 待确认」
//   §7.5.5 质量状态区（覆盖率 / 模型排序 / 规则排序 / 节点说明 / 降级 / 受影响模块）
//   §9.2  事实边界：无法确认时必须说「未知 / 需要人工确认」，不能把推测写成结论
//
// 为什么单独一个模块（而不是写在前端）：
//   1. 这些推导全是纯函数，可以直接单测（不启浏览器、不调模型）；
//   2. 总览页与抽屉、导出页可以共用同一份口径 —— 三处渲染的「同一语义」永远一致；
//   3. 设计 §9.2 的事实边界集中在这里把关，前端只负责排版，没法各自编一句。
//
// 数据来源只认真实产物（journey.order / nodes / modules / knowledge），
// 产物里没有的信息一律走**确定性兜底并显式标注来源**，绝不编造业务结论。
'use strict';

const P = require('./journeyPipeline');

/* ============================================================
   基础：节点 / 模块归一化
   ============================================================ */

// 节点里出现的模块名（normalizeJourney 已保证每个节点都有 m，缺省是「未归类」）
const ORPHAN_NAME = '未归类';

/**
 * 人造顺序（journey.manual.order）是不是 AI 顺序的一个**合法排列**。
 *
 * 为什么要校验、而且要比 app.js 更严：
 *   抽屉（app/public/app.js 的 jrApply）只比了长度；但长度相同不足以说明「同一批 id」——
 *   一份被改坏的产物里 manual.order 完全可能是另一批 id，那样总览会渲染出一条
 *   连节点都找不到的阅读顺序（比报错更难查）。所以这里做集合级校验：
 *     · 长度必须与 AI 顺序一致（不能多、不能少）；
 *     · 自身不能有重复 id（重复 = 某个节点被排了两次，等于另一个节点被丢了）；
 *     · 元素集合必须与 AI 顺序完全相同（用 Set 比较，尺寸相等 + 全部命中 base 即等价）。
 * 任何一条不满足 → 返回 null，调用方**整体回退**到 AI 顺序（不做「半用半不用」）。
 *
 * 只读 journey.manual.order；journey.manualHistory 是「恢复上一次人工顺序」用的历史栈，
 * 展示时**绝不能**拿它当当前顺序（否则用户点过一次恢复，页面会自己变回去）。
 *
 * @param {object} journey 旅程产物
 * @param {Array<string>} base AI 顺序（已 map(String)）
 * @returns {Array<string>|null} 合法的自定义顺序，或 null
 */
function validManualOrder(journey, base) {
  const j = journey && typeof journey === 'object' ? journey : {};
  const m = (j.manual && typeof j.manual === 'object') ? j.manual : null;
  if (!m || !Array.isArray(m.order) || !m.order.length) return null;
  if (!Array.isArray(base) || !base.length) return null;
  const cand = m.order.map(String);
  if (cand.length !== base.length) return null;                     // 多 / 少
  const seen = new Set(cand);
  if (seen.size !== cand.length) return null;                       // 有重复
  const baseSet = new Set(base);
  if (seen.size !== baseSet.size) return null;                      // 换成另一批等长 id
  for (const id of seen) if (!baseSet.has(id)) return null;
  return cand;
}

/**
 * 取出「有效顺序」，并说明它是哪来的。
 *
 * 契约（与抽屉一致，v2.30 一致性修复）：
 *   manual.order 合法 → 用它；否则用 AI 顺序（journey.order）。
 * 之前这里只读 journey.order，导致用户拖过顺序后「抽屉按人工顺序、总览按 AI 顺序」，
 * 同一个 MR 在两个人眼里是两条不同的走读路径。
 *
 * @returns {{order:Array<string>, nodes:object, orderSource:'manual'|'ai', manualAt:string}}
 */
function nodesOf(journey) {
  const j = journey && typeof journey === 'object' ? journey : {};
  const nodes = (j.nodes && typeof j.nodes === 'object') ? j.nodes : {};
  const aiOrder = Array.isArray(j.order) ? j.order.map(String) : [];
  const manual = validManualOrder(j, aiOrder);
  return {
    order: manual || aiOrder,
    nodes,
    // 顺序来源：界面据此说明「当前显示的是你调整后的顺序」，不静默替换
    orderSource: manual ? 'manual' : 'ai',
    manualAt: manual ? String((j.manual && j.manual.at) || '') : ''
  };
}

// 文件所属层级（§4.2 的确定性分层），给「角色判定」与「分组」用
function layerOfFile(file) {
  return P.layerOf(file);
}

/**
 * 模块归一化。
 * - 只用 order 里真实存在的节点（§9.1 白名单）；
 * - 模块里没有节点就不展示（不能凭空造模块）；
 * - 节点有、但模块列表里没有的，按「未归类」显式成组（§4.4 不能静默丢失）。
 * @returns {Array<{id,name,summary,hunks,files,layers,source,role,risk,count}>}
 */
function normalizeModules(journey) {
  const { order, nodes } = nodesOf(journey);
  const j = journey || {};
  const inOrder = new Set(order);
  const raw = Array.isArray(j.modules) ? j.modules : [];
  const out = [];
  const claimed = new Set();

  for (let i = 0; i < raw.length; i++) {
    const m = raw[i] || {};
    const name = String(m.n || m.name || '').trim();
    if (!name) continue;
    const hs = order.filter(id => {
      const nd = nodes[id] || {};
      return String(nd.m || '') === name && inOrder.has(id) && !claimed.has(id);
    });
    if (!hs.length) continue;
    hs.forEach(id => claimed.add(id));
    out.push(buildModule({
      id: 'm' + (out.length + 1), name,
      summary: String(m.summary || m.desc || ''),
      hunks: hs, nodes,
      // v2.29：把生成时算好的关注度评估带下来（这里重建对象，不显式搬就会丢）
      attention: m.attention || null,
      // v2.30.3：**来源也必须搬下来**。这里是「重建对象」，只搬 attention 会把
      // source/auto 丢掉，下游 `source: m.rule ? 'rule' : 'model'` 于是恒为 'model' ——
      // 按目录归集的兜底模块在总览里被标成「模型划分」，用户看到的是一句谎话。
      // （与 v2.29 的 attention 丢失是同一类错误：buildModule 重建时挑字段，挑漏了。）
      rule: m.source === 'rule' || !!m.auto,
      auto: !!m.auto
    }));
  }

  // 模型没给模块、或节点模块名对不上模块列表 → 走目录自动聚类（§4.4 确定性兜底），
  // 一个 hunk 都不能丢。只有连文件路径都没有的节点才落「未归类」。
  const orphans = order.filter(id => !claimed.has(id));
  if (orphans.length) {
    const withFile = [];
    const noFile = [];
    for (const id of orphans) {
      const nd = nodes[id] || {};
      const f = String(nd.f || nd.file || '');
      if (f) withFile.push({ id, file: f }); else noFile.push(id);
    }
    if (withFile.length) {
      const auto = P.autoCluster(withFile.map(x => ({ id: x.id, file: x.file })), { max: 12 });
      for (const a of auto) {
        out.push(buildModule({
          id: 'auto-' + a.name.replace(/[^\w\u4e00-\u9fa5]+/g, '-'),
          name: a.name,
          summary: '模型没有给出模块划分，按目录自动聚合（' + a.hunks.length + ' 处）。',
          auto: true,
          hunks: a.hunks, nodes, rule: true
        }));
      }
    }
    if (noFile.length) {
      out.push(buildModule({
        id: 'unclassified', name: ORPHAN_NAME,
        summary: '这些改动没有文件位置信息，按行号排列。',
        hunks: noFile, nodes, rule: true
      }));
    }
  }
  // 合并后重算（未归类可能被追加过 hunk）—— 保留 source 标记，不能在这里被重置成 model
  return out.map(m => buildModule({ ...m, nodes, rule: m.source === 'rule' || m.auto }));
}

// ---- v2.24（设计 §6.1）：模块级标注 ----
// 注意：**风险等级沿用既有的 riskOfModule**（基于角色 + 改动量，已带 riskWhy 可解释），
// 这里不再另写一套 —— 之前我按文件类型写了一版，被 buildView 里的 riskOfModule 覆盖，
// 属于重复造轮子且口径不一致（实测：配置+业务同改被两边判出不同结果）。
// 这里只补既有逻辑没有的三件事：是否有测试、是否有主链路、推荐阅读优先级。

/** 文件是不是测试/规格 */
function isTestFile(f) {
  const s = String(f || '');
  return /(^|\/)(test|tests|spec|specs|__tests__)\//.test(s) || /\.(test|spec)\.[a-z]+$/i.test(s);
}

/**
 * 推荐阅读优先级（§6.1「推荐阅读优先级」）：数字越小越先看。
 * 意图：主链路业务逻辑优先 → 高风险 → 大改动 → 纯测试垫后。
 * 只做**标注**，不改 V.reading 的顺序（顺序仍由引擎与 buildChain 给）。
 */
function modulePriorityOf(x) {
  const risk = x.risk || 'low';
  let p = 0;
  if (risk === 'high') p -= 100;
  else if (risk === 'mid') p -= 50;
  if (x.hasMainChain) p -= 30;
  p -= Math.min(20, Number(x.count) || 0);
  if (x.hasTest && !x.hasMainChain) p += 10;
  return p;
}

/**
 * v2.24（设计 §6.1 / §6.3）：把模块内的 hunk 聚成「逻辑步骤」。
 *
 * 设计要求：模块下展示 3~10 个逻辑步骤，每个步骤对应多个文件或 hunk，再往下才是具体 Diff。
 * 为什么不能直接用 hunk 列表：165 处改动的模块就是 165 行，用户读不动
 *（§6.3 明确禁止「用一条几百步的线性列表替代模块聚合」）。
 *
 * 规则（确定性、可解释、不调模型）：
 *   1. 按文件分组，文件内按行号相邻性切段（差 > 30 视为断开）
 *   2. 超过 10 段时，每次合并「改动量最小」的相邻两段，直到 ≤ 10
 *   3. 步骤覆盖全部 hunk，一个不丢（丢了用户就看不到那处改动）
 *
 * @param {object} m { hunks, files }
 * @param {object} nodes 节点表
 * @returns {Array<{no:number,title:string,hunks:string[],files:string[],why:string}>}
 */
function buildSteps(m, nodes) {
  const hunks = Array.isArray(m && m.hunks) ? m.hunks : [];
  const nd = nodes || {};
  if (!hunks.length) return [];
  const byFile = new Map();
  for (const id of hunks) {
    const f = String((nd[id] || {}).f || (nd[id] || {}).file || '');
    if (!byFile.has(f)) byFile.set(f, []);
    byFile.get(f).push(id);
  }
  const segs = [];
  for (const [f, ids] of byFile) {
    const sorted = ids.slice().sort((a, b) => (Number((nd[a] || {}).at) || 0) - (Number((nd[b] || {}).at) || 0));
    let cur = [];
    let lastAt = null;
    for (const id of sorted) {
      const at = Number((nd[id] || {}).at) || 0;
      if (lastAt !== null && at - lastAt > 30 && cur.length) {
        segs.push({ file: f, hunks: cur });
        cur = [];
      }
      cur.push(id);
      lastAt = at;
    }
    if (cur.length) segs.push({ file: f, hunks: cur });
  }
  while (segs.length > 10) {
    let bestI = 0;
    let bestScore = Infinity;
    for (let i = 1; i < segs.length; i++) {
      const score = segs[i - 1].hunks.length + segs[i].hunks.length;
      if (score < bestScore) { bestScore = score; bestI = i; }
    }
    segs.splice(bestI - 1, 2, {
      file: segs[bestI - 1].file,
      hunks: segs[bestI - 1].hunks.concat(segs[bestI].hunks)
    });
  }
  // v2.24（§6.1「3~10 个逻辑步骤」）：少于 3 步时按「文件内连续 hunk」再拆细。
  // 为什么值得拆：一段 12 处改动的步骤，用户看到的还是「一个黑盒」，等于没聚合。
  // 但只在「拆得动」时拆（至少 3 个 hunk），且**不跨文件**（跨文件拆出来的步骤没有共同语义）。
  while (segs.length < 3) {
    // 找「hunk 数最多且 ≥2」的段来拆
    let cand = -1;
    let candN = 1;
    for (let i = 0; i < segs.length; i++) {
      if (segs[i].hunks.length > candN) { candN = segs[i].hunks.length; cand = i; }
    }
    if (cand < 0) break;              // 没有可拆的（都是单处）→ 如实保持 1~2 步
    const seg = segs[cand];
    const half = Math.ceil(seg.hunks.length / 2);
    segs.splice(cand, 1,
      { file: seg.file, hunks: seg.hunks.slice(0, half) },
      { file: seg.file, hunks: seg.hunks.slice(half) });
  }
  return segs.map((s, i) => {
    const files = [...new Set(s.hunks.map(id => String((nd[id] || {}).f || (nd[id] || {}).file || '')))];
    const first = nd[s.hunks[0]] || {};
    const t = String(first.t || '').trim();
    const title = t || (files.length === 1
      ? `${shortPath(files[0])} 的 ${s.hunks.length} 处改动`
      : `${files.length} 个文件的 ${s.hunks.length} 处改动`);
    return { no: i + 1, title, hunks: s.hunks, files, why: String(first.why || '').trim() };
  });
}

/** 路径缩短（只留最后两段，卡片放得下） */
function shortPath(f) {
  const parts = String(f || '').split('/').filter(Boolean);
  return parts.length <= 2 ? String(f || '') : '…/' + parts.slice(-2).join('/');
}

function buildModule(m) {
  const nodes = m.nodes || {};
  const hunks = Array.isArray(m.hunks) ? m.hunks : [];
  const files = [];
  const layers = [];
  for (const id of hunks) {
    const nd = nodes[id] || {};
    const f = String(nd.f || nd.file || '');
    if (f && !files.includes(f)) files.push(f);
    const lv = layerOfFile(f);
    if (!layers.includes(lv)) layers.push(lv);
  }
  layers.sort((a, b) => a - b);
  const named = hunks.filter(id => {
    const nd = nodes[id] || {};
    return !!(nd.t && String(nd.t).trim());
  }).length;
  const why = hunks.filter(id => (nodes[id] || {}).why).length;
  // ===== v2.24（设计 §6.1）：模块卡片要能一眼判断「先看哪个」 =====
  // 设计要求模块默认展示：改动数量 / 风险等级 / 是否有主链路 / 是否有测试 / 推荐阅读优先级。
  // 这里全部从**已有节点数据**推导，不额外调模型（确定性、不增加成本）。
  const hasTest = files.some(f => isTestFile(f));
  // 主链路：模块里有没有被标成主业务链路的节点（k==='biz' 或 why 提到链路）
  const hasMainChain = hunks.some(id => {
    const nd = nodes[id] || {};
    return String(nd.k || '') === 'biz' || /链路|核心|主流程/.test(String(nd.why || ''));
  });
  return {
    id: String(m.id || ''),
    name: String(m.name || ORPHAN_NAME),
    summary: String(m.summary || '').trim(),
    hunks, files, layers,
    count: hunks.length,
    named, why,
    // v2.24（§6.1）：模块级的四个判断位 —— 卡片上直接显示，用户不必点进去才知道该不该先看
    hasTest,
    hasMainChain,
    // 风险不在这里定：buildView 用既有的 riskOfModule（角色+改动量，带 riskWhy）统一赋值。
    // 这里只放「标注意图」，priority 在 buildView 拿到 risk 之后补算（见 withPriority）。
    // v2.24（§6.1 / §6.3）：模块 → 逻辑步骤（3~10 个）→ hunk。中间这层是设计要求，
    // 缺了它「模块展开」就等于把 165 个 hunk 平铺，用户还是读不动。
    steps: buildSteps({ hunks, files }, nodes),
    // 模块是不是规则兜底出来的（§4.4）：未归类 / 目录自动聚类
    source: m.rule ? 'rule' : 'model',
    // 目录自动聚类（模型没给模块名）：卡片上要说清「这是按目录分的，不是业务模块」
    auto: !!m.auto,
    // 折叠组（模块太多时合并的最小一批）
    collapsed: m.collapsed || null,
    // v2.29：关注度评估结果（生成时算好存在产物里，这里原样透传 —— 不重算，
    // 因为总览接口拿不到 diff 原文）。老产物没有这个字段，前端显示「未评估」。
    attention: m.attention || null
  };
}

/* ============================================================
   规模：几千处改动不许渲染成一条长列表（§6.1 / §7.5.2）
   ============================================================ */

const MODULE_SHOW_MAX = 30;      // 设计 §4.4：模块上限 30
const CARD_MAX = 30;             // 首屏/导航最多渲染的模块卡片数

/**
 * 模块太多时的收敛：把最小的一批折成「其他改动（N 个模块）」，
 * **一个 hunk 都不能丢**（折叠组的 hunks 是并集）。
 */
function collapseModules(mods, max) {
  const list = Array.isArray(mods) ? mods.slice() : [];
  const cap = Math.max(2, Number(max) || MODULE_SHOW_MAX);
  if (list.length <= cap) return list;
  const sorted = list.slice().sort((a, b) => b.count - a.count);
  const keep = sorted.slice(0, cap - 1);
  const rest = sorted.slice(cap - 1);
  const order = new Map(list.map((m, i) => [m.id, i]));
  keep.sort((a, b) => (order.get(a.id) || 0) - (order.get(b.id) || 0));
  const hunks = [];
  for (const m of rest) for (const id of m.hunks) if (!hunks.includes(id)) hunks.push(id);
  const files = [];
  for (const m of rest) for (const f of m.files) if (!files.includes(f)) files.push(f);
  keep.push({
    id: 'collapsed', name: '其他改动（' + rest.length + ' 个模块）',
    summary: '改动量较小的一批模块合并显示：' + rest.map(m => m.name).slice(0, 8).join('、') +
      (rest.length > 8 ? ' 等' : '') + '。',
    hunks, files, layers: [2],
    count: hunks.length,
    named: rest.reduce((a, m) => a + m.named, 0),
    why: rest.reduce((a, m) => a + m.why, 0),
    source: 'rule', collapsed: rest.map(m => m.name)
  });
  return keep;
}

/* ============================================================
   角色分组（§3.1 模块角色 / demo 的四组）
   ============================================================ */

const ROLE_ORDER = ['core', 'support', 'release', 'verify'];
const ROLE_LABEL = {
  core: '核心功能链路', support: '配套支撑', release: '数据与发布', verify: '验证保障'
};

// 层级 → 角色的确定性映射（层来自 §4.2，不是模型判断，所以可复现）
//   entry/api/domain/ui  → 核心链路（用户能感知的功能改动）
//   storage/infra        → 配套支撑（底层被牵连）
//   config/compat        → 数据与发布（上线风险集中）
//   test/doc             → 验证保障
const LAYER_ROLE = { 0: 'core', 1: 'core', 2: 'core', 3: 'support', 4: 'support', 5: 'core',
  6: 'release', 7: 'release', 8: 'verify', 9: 'verify' };

// 「未归类」不是业务模块：它代表「模型没给出模块划分」。
// 把它当核心链路会让整页变成「沿着『未归类』这条链路推进」—— 用户什么也没看懂。
// 所以在编排层（主链路 / 叙事）里它一律不参与，只在模块列表里如实展示（§4.4 不许静默丢失）。
function isOrphan(m) {
  return !!(m && (m.name === ORPHAN_NAME || m.id === 'unclassified'));
}

function roleOfModule(m) {
  const mods = Array.isArray(m) ? m : [m];
  const name = mods.map(x => String((x && x.name) || '')).join(' ');
  if (mods.every(isOrphan)) return 'support';            // 未归类 → 配套支撑（低优先级，不抢链路）
  // 名称优先：测试 / 文档 / 迁移 这些词比路径更可靠
  if (/test|spec|测试|文档|docs?\b|readme/i.test(name)) return 'verify';
  if (/migrat|迁移|兼容|compat|schema|deploy|发布|配置|config/i.test(name)) return 'release';
  const counts = {};
  for (const x of mods) {
    for (const lv of (x && x.layers) || []) {
      const r = LAYER_ROLE[lv] || 'support';
      counts[r] = (counts[r] || 0) + 1;
    }
  }
  const best = Object.entries(counts).sort((a, b) => b[1] - a[1] || ROLE_ORDER.indexOf(a[0]) - ROLE_ORDER.indexOf(b[0]))[0];
  return best ? best[0] : 'support';
}

/**
 * 风险等级（确定性，基于可复现的规模事实，不是模型打分）。
 * 说明口径必须随结果一起给出 —— 用户看到「高风险」要知道凭什么。
 */
function riskOfModule(m) {
  const c = Number(m.count) || 0;
  const role = m.role;
  if (role === 'release' && c >= 10) return { lv: 'high', why: `发布类改动 ${c} 处，不可逆操作集中区` };
  if (role === 'core' && c >= 60) return { lv: 'high', why: `核心链路 ${c} 处，回归面最大` };
  if ((role === 'core' || role === 'support') && c >= 20) return { lv: 'mid', why: `${c} 处改动，需逐段确认边界` };
  if (role === 'release') return { lv: 'mid', why: '发布类改动，需确认默认值与兼容性' };
  if (c >= 8) return { lv: 'mid', why: `${c} 处改动` };
  return { lv: 'low', why: `${c} 处改动，低风险长尾` };
}

/* ============================================================
   主链路（§7.5.2 图形化 + §9.2 标注推断）
   ============================================================ */

// 「做了什么」—— 优先用模块 summary 的第一句（模型给的），否则由文件与节点标题拼（规则）
function changeOf(m, nodes) {
  const s = String(m.summary || '').trim();
  // 自动聚类 / 折叠组的摘要本身是「怎么来的」，不是「改了什么」——不能当卡片主文案
  if (s && !m.auto && !m.collapsed) {
    const first = s.split(/(?<=[。！？])/)[0] || s;
    return { text: first.replace(/[。！？]$/, ''), src: 'model' };
  }
  const ts = m.hunks.map(id => String((nodes[id] || {}).t || '').trim()).filter(Boolean).slice(0, 3);
  if (ts.length) return { text: ts.join('；'), src: 'rule' };
  const dirs = m.files.slice(0, 2).map(f => f.split('/').slice(-2).join('/'));
  return { text: `改动集中在 ${dirs.join('、') || m.name}`, src: 'rule' };
}

/**
 * 跨模块主链路。
 * 节点顺序：核心链路模块按「层级 → 首次出现顺序」排（确定性），不按改动量。
 * 每个节点回答三问：
 *   what  做了什麼
 *   solves 解决上一步什么问题（第一个节点写「它是链路起点」）
 *   gives  给下一步什么能力
 * 事实边界：模块之间的真实调用关系**无法从产物推断**，所以措辞统一用
 * 「承接 / 依赖它的产出」这类可验证表述，并在节点上标 inferred=true（前端要显示「模型推断」）。
 */
function buildChain(mods, journey) {
  const { nodes } = nodesOf(journey);
  const core = mods.filter(m => m.role === 'core');
  // 核心链路的顺序 = 「谁是谁的输入」→ 用层级（§4.2 确定性分层）而不是改动量。
  // 注意：**不能**在返回的对象上原地 sort —— 那会打乱模块数组，导致阅读序号与链路顺序对不上。
  const ordered = core.slice().sort((a, b) => (a.layers[0] || 9) - (b.layers[0] || 9) || b.count - a.count);
  const tail = mods.filter(m => m.role !== 'core');
  return {
    core: ordered.slice(0, 8).map((m, i) => {
      const ch = changeOf(m, nodes);
      const prev = ordered[i - 1];
      const next = ordered[i + 1];
      return {
        id: m.id, name: m.name, count: m.count, risk: m.risk,
        what: ch.text, whatSrc: ch.src,
        solves: i === 0
          ? `链路起点：它不承接上一环，但它的产出是后面每一步的输入。`
          : `承接「${prev.name}」：上一步给到的能力在这里被实际用起来。`,
        gives: next
          ? `给「${next.name}」一个可用的结果，下一环在它之上继续。`
          : '链路在这里收尾：再往后是配套支撑、发布与验证。',
        inferred: true
      };
    }),
    tail: tail.map(m => ({
      id: m.id, name: m.name, count: m.count, risk: m.risk,
      sub: changeOf(m, nodes).text
    }))
  };
}

/* ============================================================
   四段叙事（§3.1 / demo 的「问题 → 办法 → 牵连 → 结果」）
   ============================================================ */

// 「改前 / 改后」：从改动行的增删对比里提炼，不做业务结论
// 只画出一侧（「改前」/「改后」各列同一批模块）等于没对照，所以两侧刻意不对称：
//   改前 = 用户原本的路径（入口 → 旧的处理方式 → 输出），
//   改后 = 新链路（入口 → 每一步新能力 → 输出），中间一步用模块说明当工。
function behaviorOf(mods, nodes) {
  const core = mods.filter(m => m.role === 'core');
  const first = core[0];
  const beforeSteps = [
    { k: '原先', t: '按原来的方式处理：请求进来后一次性走完整条路径。' },
    { k: '缺口', t: core.length
      ? `本次要改的 ${core.length} 块（${core.slice(0, 3).map(m => m.name).join('、')}）原来各自按旧逻辑运行。`
      : '本次没有识别出要改的核心路径。' },
    { k: '结果', t: '功能可用，但上面这些问题没有被解决。' }
  ];
  const afterSteps = core.slice(0, 4).map(m => ({
    k: '改后', t: changeOf(m, nodes).text, add: true
  }));
  if (!afterSteps.length) afterSteps.push({ k: '改后', t: '本次没有核心链路改动。', add: true });
  return {
    before: { sum: '改动前：' + (first ? first.name + '等模块按旧逻辑运行。' : '按旧逻辑运行。'), steps: beforeSteps },
    after: {
      sum: '改动后：' + core.map(m => m.name).join(' → ') + '，按上文顺序串成一条新链路。',
      steps: afterSteps
    },
    // 事实边界：真正的「行为变化」要靠 Diff 读，总览只给结构化对照
    note: '上面是按改动归属推导的结构对照，具体行为变化需要逐处读 Diff 确认。'
  };
}

/**
 * 四段叙事。
 * @param {object} o { journey, modules, chain, quality }
 */
function narrativeOf(o) {
  const { journey, modules, chain } = o;
  const total = modules.reduce((a, m) => a + m.count, 0);
  const j = journey || {};
  const mode = j.mode || 'rule';
  const degraded = j.stats && j.stats.degraded ? String(j.stats.degraded) : '';
  const noModel = mode === 'rule';
  const core = chain.core;

  // ① 问题：只说事实（改了多少、动在哪），有模型摘要就引用它
  const topNames = core.slice(0, 3).map(x => x.name).join('、');
  const problem = {
    head: noModel
      ? `本次改动分布在 ${modules.length} 个模块、共 ${total} 处代码变更。`
      : `本次改动集中在 ${topNames || '若干模块'}，共 ${total} 处代码变更。`,
    body: noModel
      ? '本次没有可用的模型生成的改动说明，以下结论全部由改动归属与文件位置推导（规则兜底），不含业务判断。'
      : (String(j.note || '').trim() || `改动覆盖 ${modules.length} 个模块、${modules.reduce((a, m) => a + m.files.length, 0)} 个文件。`),
    goal: core.length
      ? `目标（基于改动事实推导）：完成「${core.slice(0, 2).map(x => x.name).join(' → ')}」这条链路的变更，并同步处理被牵连的配套、发布与验证。`
      : '目标：本次改动没有识别出核心链路，按分组逐块确认即可。',
    metrics: [
      { k: '改动规模', d: `${total} 处 / ${modules.length} 个模块` },
      { k: '高风险模块', d: String(modules.filter(m => m.risk === 'high').length) + ' 个' },
      { k: '生成来源', d: noModel ? '规则兜底（无模型）' : (mode === 'agent' ? '本地 Agent' : '模型生成') }
    ]
  };

  // ② 办法：按链路顺序，每步说明承接上一步什么
  const approach = core.map((n, i) => ({
    n: i + 1,
    t: n.what,
    d: i === 0
      ? '这是链路的前提 —— 后面的每一步都建立在它的产出之上。'
      : `承接上一步（${core[i - 1].name}）：${n.solves}`,
    links: [n.id],
    inferred: true
  }));

  // ③ 牵连：非核心模块为什么必须改
  const spillover = modules.filter(m => m.role !== 'core').map(m => ({
    t: m.name,
    why: spillWhyOf(m),
    src: m.source === 'rule' ? 'rule' : 'model',
    links: [m.id]
  }));

  // ④ 结果 + 复述
  const behavior = behaviorOf(modules, (j.nodes || {}));
  const recapParts = [];
  if (core.length) recapParts.push(`这次改动沿着「${core.map(x => x.name).join(' → ')}」这条链路推进`);
  if (spillover.length) recapParts.push(`并同步处理了 ${spillover.length} 个被牵连的配套模块`);
  if (!recapParts.length) recapParts.push('这次改动没有可识别的核心链路');
  const recap = recapParts.join('，') + '。' +
    (noModel ? '（本句由改动归属推导，不含模型结论）' : '');

  return {
    // 顺序即阅读顺序（§7.5.4 一级信息）：问题 → 办法 → 牵连 → 结果
    sections: ['problem', 'approach', 'spillover', 'behavior'],
    problem, approach, spillover, behavior, recap
  };

  function spillWhyOf(m) {
    if (m.summary) return m.summary.split(/(?<=[。！？])/)[0];
    const roles = { support: '核心链路换了读写方式，这一块必须跟着调整，否则行为不一致。',
      release: '上线风险集中在这里：配置、兼容与迁移需要单独确认。',
      verify: '行为变了必须有测试与文档固化，否则下次改动无从判断。' };
    return roles[m.role] || '被核心链路牵连，需要同步确认。';
  }
}

/* ============================================================
   影响面（§3.1「影响哪些入口、数据、接口、权限或外部依赖」）
   ============================================================ */

function impactsOf(mods, quality) {
  const out = [];
  const byRole = r => mods.filter(m => m.role === r);
  const core = byRole('core');
  const release = byRole('release');
  const support = byRole('support');
  const verify = byRole('verify');
  const sum = list => list.reduce((a, m) => a + m.count, 0);

  if (core.length) {
    out.push({ t: '核心功能行为', d: `${core.length} 个模块、${sum(core)} 处改动，用户可感知的路径都在这里。`,
      lv: core.some(m => m.risk === 'high') ? 'high' : 'mid', dir: 'change', dirText: '行为变化' });
  }
  if (support.length) {
    out.push({ t: '底层与依赖', d: `${support.length} 个模块被牵连，需确认接口与缓存的兼容。`,
      lv: 'mid', dir: 'need', dirText: '需验证' });
  }
  if (release.length) {
    out.push({ t: '上线与发布', d: `${release.length} 个发布类模块（配置 / 迁移 / 兼容），上线顺序与回滚要单独确认。`,
      lv: 'high', dir: 'need', dirText: '需验证' });
  }
  if (verify.length) {
    out.push({ t: '测试覆盖', d: `${verify.length} 个验证类模块、${sum(verify)} 处；没覆盖到的风险点要人工补。`,
      lv: 'mid', dir: 'need', dirText: '需验证' });
  } else {
    out.push({ t: '测试覆盖', d: '本次改动里没有测试类文件，风险点没有被固化 —— 需要人工确认验证方式。',
      lv: 'high', dir: 'need', dirText: '需验证' });
  }
  // §3.1：入口 / 存储 / 外部依赖 的覆盖面必须显式列出，缺哪块就说「本次没动」
  const layerNames = { 0: '入口 / 路由', 1: 'API / 控制层', 2: '领域逻辑', 3: '数据与存储', 4: '外部依赖' };
  const touched = new Set();
  for (const m of mods) for (const lv of m.layers) touched.add(lv);
  const missing = Object.entries(layerNames).filter(([lv]) => !touched.has(Number(lv)));
  if (missing.length) {
    out.push({ t: '未涉及的层次', d: '本次改动没有触及：' + missing.map(x => x[1]).join('、') + '。',
      lv: 'low', dir: 'none', dirText: '未改动' });
  }
  if (quality && quality.degraded) {
    out.push({ t: '旅程可信度', d: `本次为降级生成（${quality.degraded}），顺序与说明的可信度低于正常生成。`,
      lv: 'mid', dir: 'degraded', dirText: '可信度下降' });
  }
  return out;
}

/* ============================================================
   质量状态区（§7.5.5）
   ============================================================ */

// v2.24：六类降级的中文名（与 app.js 的 JR_KIND_META 同一套口径；
// 这里再放一份是因为总览页是独立页面，不加载 app.js）
const DEGRADE_KIND_LABEL = {
  'file-order-fallback': '文件级顺序',
  'module-fallback': '模块划分',
  'batch-order-fallback': '部分批次',
  'node-text-fallback': '节点说明',
  'knowledge-fallback': '背景知识',
  'coverage-fallback': '节点覆盖'
};

function qualityOf(journey, mods) {
  const j = journey || {};
  const st = j.stats || {};
  const total = mods.reduce((a, m) => a + m.count, 0);
  const covered = mods.filter(m => m.source !== 'rule' || m.name === ORPHAN_NAME)
    .reduce((a, m) => a + m.count, 0);
  const named = mods.reduce((a, m) => a + m.named, 0);
  const why = mods.reduce((a, m) => a + m.why, 0);
  const ruleMods = mods.filter(m => m.source === 'rule' && m.name !== ORPHAN_NAME);
  const ruleCount = ruleMods.reduce((a, m) => a + m.count, 0);
  const mode = j.mode || 'rule';
  const degraded = st.degraded ? String(st.degraded) : '';
  return {
    total,
    covered,
    coverText: `${covered}/${total} 处`,
    coverOk: covered === total,
    // 有标题 / 有导语：两个维度，别用一个数字概括
    named, namedText: `${named}/${total} 处`,
    why, whyText: `${why}/${total} 处`,
    // 排序来源
    mode,
    modeText: mode === 'agent' ? '本地 Agent' : (mode === 'model' ? '模型生成' : '规则兜底（无模型）'),
    ruleCount, ruleText: `${ruleCount}/${total} 处`,
    degraded,
    degradedText: degraded || '无',
    modules: mods.length,
    modulesText: `${mods.length} 个`,
    // 受影响模块（降级时点名，§5.3「受影响模块」）
    affected: ruleMods.map(m => m.name).slice(0, 5),
    affectedText: ruleMods.length ? ruleMods.map(m => m.name).slice(0, 5).join('、') : '无',
    // ===== v2.24（设计 §9.3）：把质量指标透出去，界面按需显示 =====
    // 设计文档原话：「重点不是只看任务成功，而是判断用户是否得到一份可信、可继续使用的旅程」。
    // 这些数来自引擎落盘的 stats.quality（一次算好，前端不重算 —— 避免三处各算一套）。
    quality: (st.quality && typeof st.quality === 'object') ? {
      completeness: st.quality.completeness,
      fileOrderRate: st.quality.fileOrderRate,
      moduleRate: st.quality.moduleRate,
      batchRate: st.quality.batchRate,
      nodeRate: st.quality.nodeRate,
      jsonFirstPass: st.quality.jsonFirstPass,
      retrySuccess: st.quality.retrySuccess,
      ruleFallback: st.quality.ruleFallback,
      hunkCoverage: st.quality.hunkCoverage,
      uncategorized: st.quality.uncategorized,
      reordered: st.quality.reordered,
      skipRate: st.quality.skipRate,
      findingLink: st.quality.findingLink
    } : null,
    // 六类降级（v2.24）：总览页也要能看到「这次是哪几步退化了」，不只抽屉里有
    degradedKinds: Array.isArray(st.degradedKinds) ? st.degradedKinds.slice() : [],
    degradedKindsText: (Array.isArray(st.degradedKinds) && st.degradedKinds.length)
      ? st.degradedKinds.map(k => DEGRADE_KIND_LABEL[k] || k).join('、')
      : '无'
  };
}


/* ============================================================
   三种阅读模式（§6.2）
   ============================================================ */

const MODES = ['quick', 'standard', 'exhaustive'];
const MODE_TEXT = { quick: '快速', standard: '标准', exhaustive: '穷尽' };

/* ============================================================
   顺序来源（v2.30 一致性修复：总览与抽屉必须读同一份顺序）
   ============================================================ */

// 「谁排的序」要能说出口：人工顺序生效时界面必须提示，不能静默替换
const ORDER_SOURCE_TEXT = {
  ai: 'AI 推荐顺序',
  manual: '你调整过的顺序'
};

/**
 * 按模式筛模块。
 *   quick      高风险 + 阅读顺序前 5
 *   standard   全部模块（折叠后 ≤30）
 *   exhaustive 全部模块 + 全部节点可见（前端据此渲染节点列表）
 */
function modulesForMode(mods, mode, orderOf) {
  const list = Array.isArray(mods) ? mods : [];
  if (mode === 'quick') {
    return list.filter(m => m.risk === 'high' || (orderOf && (orderOf.get ? orderOf.get(m.id) : orderOf[m.id]) || 99) <= 5);
  }
  return list.slice();
}

/* ============================================================
   总入口：一次算好总览页需要的全部数据
   ============================================================ */

/**
 * v2.29：把关注度评估结果拼成一句人话（老字段 riskWhy 复用）。
 * 三段分别对应「改动量 / 影响面 / 复杂度」，界面与 tooltip 都用同一份口径。
 */
function buildAttentionWhy(a) {
  if (!a) return '';
  const v = a.volume || {};
  const parts = [
    `改动量：${v.hunks || 0} 处 / ${v.files || 0} 个文件 / ${v.codeLines || 0} 行正式代码`,
    `影响面：${(a.impact && a.impact.text) || '未检出'}`,
    `复杂度：${(a.complexity && a.complexity.text) || '未检出'}`
  ];
  return parts.join('；');
}

function buildView(journey, opts) {
  const o = opts || {};
  const j = journey && typeof journey === 'object' ? journey : null;
  const { order, nodes, orderSource, manualAt } = nodesOf(j);
  if (!j || !order.length) {
    return {
      ok: false, empty: true, total: 0, modules: [], nodes: {}, reading: [], start: null,
      order: [], orderOf: {}, chain: { core: [], tail: [] },
      // 空态也带顺序来源字段：前端不必为「有没有旅程」写两套读法
      orderSource: 'ai', orderSourceText: ORDER_SOURCE_TEXT.ai, manualAt: '',
      quality: null, narrative: null, impacts: [], roles: [], modes: MODES,
      message: '这份评审还没有生成走读旅程。'
    };
  }

  let mods = normalizeModules(j);
  mods = mods.map(m => {
    const role = roleOfModule(m);
    // v2.29：关注度评估在**生成时**已算好并存在 m.attention 里
    // （因为它需要 diff 原文，而总览接口拿不到 diffText）。
    // 这里的 riskOfModule 只作为**老产物的兼容兜底** —— 新产物一律以 attention 为准。
    const att = m.attention && typeof m.attention === 'object' ? m.attention : null;
    const rk = riskOfModule({ ...m, role });
    const lv = att ? att.level : rk.lv;
    return {
      ...m, role,
      attention: att,
      // 兼容字段：老界面/老用例仍读 risk/riskText/riskWhy，保持可用
      risk: lv,
      riskText: att ? att.levelText : (rk.lv === 'high' ? '高风险' : (rk.lv === 'mid' ? '中风险' : '低风险')),
      riskWhy: att ? buildAttentionWhy(att) : rk.why,
      priority: modulePriorityOf({ risk: lv, count: m.count, hasMainChain: m.hasMainChain, hasTest: m.hasTest })
    };
  });
  mods = collapseModules(mods, o.maxModules || MODULE_SHOW_MAX);

  // ===== 推荐阅读顺序 =====
  // 主链路（chain）表达的是「谁是谁的输入」这一**依赖推断**（§7.5.2，节点上都标了 inferred），
  // 它由层级 + 改动量确定性推导，不随人工阅读顺序漂移 —— 用户拖的是「读的顺序」，
  // 不是「依赖关系」，把链路图跟着改会变成一句没人能验证的断言。
  // 真正要跟人工顺序走的是「按顺序读这些模块」这份 reading（见下）。
  const chain = buildChain(mods, j);
  const coreIds = chain.core.map(x => x.id);

  // 「按顺序读这些模块」的权威顺序（§6.2 快速模式取前 5 个，§8.1 推荐第一条链路）。
  //
  // v2.30（一致性修复，用户报障）：用户拖过顺序后，抽屉按 journey.manual 排、总览按
  // journey.order 排 —— 同一个 MR 两处显示两条不同的走读路径。修法：**用同一份有效顺序**。
  //   · orderSource === 'manual'：模块的阅读位置 = 它**最早出现的那处改动**在人工顺序里的位置
  //     （用户把某模块的某处改动拖到最前，这个模块就该第一个读）。节点级顺序投影到模块级，
  //     这样抽屉里的第 1 处改动与总览里的第 1 个模块永远是同一处代码。
  //   · orderSource === 'ai'：沿用原口径（核心链路 → 角色 → 改动量），行为一字不变。
  //   · 未归类永远垫底（它不是业务模块，见 isOrphan）。
  const posOf = new Map(order.map((id, i) => [id, i]));
  const firstPosOf = m => {
    let best = Infinity;
    for (const id of m.hunks) {
      const p = posOf.has(id) ? posOf.get(id) : Infinity;
      if (p < best) best = p;
    }
    return best;
  };
  const reading = mods.slice().sort((a, b) => {
    const ao = isOrphan(a) ? 1 : 0, bo = isOrphan(b) ? 1 : 0;
    if (ao !== bo) return ao - bo;
    if (orderSource === 'manual') {
      const ap = firstPosOf(a), bp = firstPosOf(b);
      if (ap !== bp) return ap - bp;
      return b.count - a.count || (a.id < b.id ? -1 : (a.id > b.id ? 1 : 0));
    }
    const ac = coreIds.indexOf(a.id), bc = coreIds.indexOf(b.id);
    if (ac >= 0 || bc >= 0) return (ac < 0 ? 999 : ac) - (bc < 0 ? 999 : bc);
    return ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role) || b.count - a.count;
  }).map((m, i) => ({ ...m, readNo: i + 1 }));

  // orderOf（模块 → 推荐阅读序号）**直接由 reading 派生**，不再单独算一遍。
  // 原来这里有一套 readOrder 排序、reading 又有一套排序（口径差在「未归类是否垫底」），
  // 结果是同一个模块「导航里排第 3、卡片上写第 7」；合并成一份从根上消掉这个不一致，
  // 也保证快速模式（取 orderOf ≤ 5）与界面上看到的 1..N 是同一份顺序。
  const orderOf = new Map(reading.map(m => [m.id, m.readNo]));

  const quality = qualityOf(j, mods);
  const narrative = narrativeOf({ journey: j, modules: mods, chain });
  const impacts = impactsOf(mods, quality);
  const roles = ROLE_ORDER.map(r => {
    const list = mods.filter(m => m.role === r).sort((a, b) => (orderOf.get(a.id) || 999) - (orderOf.get(b.id) || 999));
    return {
      role: r, label: ROLE_LABEL[r], count: list.length,
      hunks: list.reduce((a, m) => a + m.count, 0),
      modules: list
    };
  }).filter(g => g.count);

  return {
    ok: true, empty: false,
    at: j.at || '',
    mode: j.mode || 'rule',
    total: mods.reduce((a, m) => a + m.count, 0),
    // 有效顺序：manual 合法时就是人工顺序（与抽屉同一份），否则是 AI 顺序
    order,
    // 顺序来源（不静默）：界面要说清「当前显示的是你调整过的顺序」
    orderSource,
    orderSourceText: ORDER_SOURCE_TEXT[orderSource] || ORDER_SOURCE_TEXT.ai,
    manualAt,
    orderOf: Object.fromEntries(orderOf),
    quality, narrative, impacts, roles,
    chain,
    modules: mods,
    // 节点原文（总览页渲染「走读步骤」要用）：只给 order 里的节点，白名单之外一律不传
    nodes: Object.fromEntries(order.map(id => [id, nodes[id] || {}])),
    reading,
    start: reading.length ? reading[0].id : null,
    knowledge: Array.isArray(j.knowledge) ? j.knowledge : [],
    modes: MODES,
    modeText: MODE_TEXT,
    roleOrder: ROLE_ORDER,
    roleLabel: ROLE_LABEL,
    // §9.2：这一页哪些画的是推断，前端必须标出来
    inferred: ['chain', 'approach', 'behavior']
  };
}

module.exports = {
  ORPHAN_NAME, MODULE_SHOW_MAX, CARD_MAX, ROLE_ORDER, ROLE_LABEL, MODES, MODE_TEXT,
  ORDER_SOURCE_TEXT,
  normalizeModules, collapseModules, roleOfModule, riskOfModule, changeOf, buildChain,
  narrativeOf, impactsOf, qualityOf, modulesForMode, behaviorOf, buildView,
  // 顺序推导（v2.30）：独立导出便于单测直接验「人工顺序的合法性判据」
  nodesOf, validManualOrder
};
