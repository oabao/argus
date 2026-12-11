// engine/journey.js —— v2.14.0「代码走读旅程」生成任务
// 契约：docs/走读旅程-契约.md（§2 store 结构 / §3 kind 判定 / §4 生成流程 / §5 提示词约束）
//
// 设计要点：
//   1. 严格 1:1：节点集合 === 过滤后的 hunk 集合。缺的补、多的丢，**由服务端保证，不信模型**。
//      （normalizeJourney 是唯一的收口点，纯函数、可单测、不依赖网络）
//   2. 三段编排：① 清单（0 成本）→ ② 骨架（1 次调用：order/modules/knowledge）→ ③ 填肉（分批 ≤12）
//   3. 无模型可用（llm 未配 apiKey 且本地 agent 未开启）→ 确定性降级：按「文件路径 + 行号」出顺序，
//      stats.degraded = 'no-llm'。这条路径必须永远能跑通（QA 用它做端到端验证）。
//   4. 落盘一律「重新 load 最新 store → 只改 journey 字段 → 写回」，不覆盖 hunks/threads/findings，
//      并保留 store.journey.manual（人工顺序独立存在，重新生成不静默覆盖）。
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { runGit, isSafeRef } = require('../core/git');
const { parseUnifiedDiff, decorateHunks } = require('../core/diffparse');
const { normalizeHeader } = require('../core/anchor');
const { filterFiles, skipNote } = require('../core/pathfilter');
const { ensureStoreShape } = require('../core/contract');
// v2.24：阶段化流水线（设计文档 §4 / §5）。原来 journeyPipeline 里的 createPipeline/qualityStats
// 是**孤岛** —— 写好了但没有任何地方引用，导致「按阶段重试」「按类降级」「质量指标」全都落不了地。
// 这里把它真正接进生成流程：阶段状态旁路记录，不改变现有编排（改逻辑风险远大于收益）。
const journeyPipeline = require('./journeyPipeline');
const { nodeTextCoverage } = journeyPipeline;
// v2.25：让本地 agent 读到的代码 = 这次要走读的那个提交（MR 模式下就是该 MR 的 source 提交）。
// 依据与说明侧完全相同（core/worktree.js 头注释 / explainer.js 的 v2.6.29 修复）：
// 取 diff 是 ref 语义，而 agent 用 cwd 读工作区 —— 不备好临时检出，agent 读到的是默认分支那份代码，
// 「为什么现在读这里」就会基于一个用户根本没在看的版本得出。全程不动用户工作区。
const worktree = require('../core/worktree');
const { selectedTools } = require('./tools');

// ---- 契约常量（与 doc §2/§4 对齐；不新增「看起来合理」的阈值） ----
const JOURNEY_VERSION = 1;
const GAP_LINES = 40;          // 同文件行号差 > 40 视为「跳过了一段」
const BATCH_SIZE = 6;          // ③ 填肉每批 hunk 上限（v2.15.37：12 → 6。实测本地 agent 一次给 12 条
                               // 时只写得出 4~7 条，批越小越完整；6 条约 1.2k 输出，能一次给全）
// v2.15.38：批大小不能只看「处数」。同一个 6 处的批，diffText 可能是 5KB 也可能是 19KB ——
// 实测 19KB 那批 agent 直接超时 240 秒（6 处全退回摘要），14.5KB 那批只写回 2/6。
// 所以按「字符预算」组批：每批 diffText 合计 ≤ MEAT_BATCH_CHARS，单个 hunk 超过就独占一批并截断。
const MEAT_BATCH_CHARS = 6000;
const MEAT_BATCH_CHARS_ENV = 'CRG_MEAT_CHARS';
const MEAT_HUNK_CHARS = 4000;   // 单个 hunk 塞进提示词的上限（超出截断并如实标注）
const KNOWLEDGE_MAX = 6;       // 基础知识点上限
const MODULE_MAX = 40;         // 改动简介条目上限（防模型回一堆碎片模块）
const T_MAX = 36;              // 节点标题字数上限
const WHY_MAX = 80;            // 节点「为什么现在读」字数上限
const EDGE_MAX = 80;           // 跳过说明字数上限
const FULL_SECTION_MAX = 150;  // knowledge.full 每节字数上限
const KINDS = ['test', 'doc', 'style', 'config', 'comment', 'biz'];
const LEVELS = ['概念', '组件', '协议'];
const SKELETON_IN_TOKENS = 2000; // 估价用（骨架一次调用约 2000 输入）
const PER_HUNK_IN_TOKENS = 60;   // 估价用（填肉每处约 60 输入）
const PER_HUNK_OUT_TOKENS = 200; // 估价用（填肉每处约 200 输出）
// v2.15.11：骨架一次调用能塞多少处改动。超过就拆成「先排文件 → 再排文件内」两阶段
// （一次排 169 处，模型必然漏 id 或输出被 max_tokens 截断 → 必然降级 → 「重试永远没用」）。
// 阈值允许用环境变量覆盖，测试用小值逼出分批路径；默认 60 是「一次调用输出规模仍然安全」的经验值。
const SKELETON_BATCH = 20;  // v2.15.37：60 → 20。60 处一批时模型只排得动 20 来个 id（实测漏 38 个），
// 批内上限同时决定「多少处以上改走分批」：20 处约 1.5k 输出，能排全。
const SKELETON_BATCH_ENV = 'CRG_SKELETON_BATCH';
const NOTE_MAX = 200;            // stats.note 上限（一句人话原因，直接展示给用户）
const NOTE_RAW_MAX = 120;        // note 里引用模型原始输出的上限
const NOTE_REASON_MAX = 60;      // 组合 note 时单条原因的上限（防止多条原因拼爆 200 字）

// ---- §3 节点类型判定（确定性规则，零 token；模型无权参与） ----
const TEST_DIR_RE = /(^|\/)(__tests__|tests?|specs?|fixtures?|mocks?)\//i;
const TEST_FILE_RE = /\.(test|spec)\.[a-z0-9]+$|(^|\/)test_[^/]*\.py$|_test\.go$/i;
const DOC_RE = /\.(md|mdx|markdown|rst|adoc|txt)$/i;
const STYLE_RE = /\.(css|scss|less|sass|styl)$/i;
const CONFIG_RE = /\.(json|jsonc|ya?ml|toml|ini|env|conf|properties)$/i;
const CONFIG_NAME_RE = /(^|\/)(dockerfile|makefile|gnumakefile|version|cmakelists\.txt|jenkinsfile|procfile)$/i;
const CI_PATH_RE = /(^|\/)(\.github|\.gitlab|\.circleci|\.buildkite)\/|(^|\/)\.(gitlab-ci|travis)\.ya?ml$/i;
const COMMENT_PREFIX_RE = /^(\/\/|#|\/\*|\*|--|<!--)/;

function cut(s, n) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) : t;
}

// stats.note：一句人话原因（≤200 字）。没有原因就是空串 —— 前端据此决定要不要展示
function clampNote(s) {
  return cut(s, NOTE_MAX);
}

// stats.batches：{total, ok, failed} —— 字段类型必须稳定（前端直接展示「第 k/n 批」）
function normalizeBatches(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const num = v => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };
  const total = num(r.total);
  const okRaw = num(r.ok);
  const ok = total ? Math.min(okRaw, total) : okRaw;
  const failed = r.failed == null ? Math.max(0, total - ok) : num(r.failed);
  return { total, ok, failed };
}

// 骨架分批阈值：默认 SKELETON_BATCH，CRG_SKELETON_BATCH 可覆盖（非法值一律落回默认）
function skeletonBatchLimit() {
  const raw = String(process.env[SKELETON_BATCH_ENV] == null ? '' : process.env[SKELETON_BATCH_ENV]).trim();
  if (!raw) return SKELETON_BATCH;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return SKELETON_BATCH;
  return Math.floor(n);
}

// 扫一段（可能被截断的）文本里「引号内的 8 位 id」：出现了几个、有几个是完整闭合的。
// 用来区分「模型输出被 max_tokens 截断」与「模型根本没按 JSON 回」——两者的处置与文案不同。
function scanQuotedIds(text) {
  const s = String(text == null ? '' : text);
  let total = 0;
  let closed = 0;
  let i = 0;
  while (i < s.length) {
    if (s[i] !== '"') { i++; continue; }
    let j = i + 1;
    let val = '';
    let ended = false;
    while (j < s.length) {
      const c = s[j];
      if (c === '\\') { val += s[j + 1] || ''; j += 2; continue; }
      if (c === '"') { ended = true; break; }
      val += c;
      j++;
    }
    if (/^[0-9a-z]{8}$/i.test(val)) {
      total++;
      if (ended) closed++;
    }
    if (!ended) break;         // 未闭合 → 后面都是被截断的残片，不再统计
    i = j + 1;
  }
  return { total, closed };
}

// 一个 hunk 所有「变更行」的正文（去掉 diff 的首字符 +/-，再按普通代码看）
function changedLinesOf(hunk) {
  const lines = (hunk && hunk.lines) || [];
  const out = [];
  for (const l of lines) {
    if (!l) continue;
    if (l[0] === '+' || l[0] === '-') out.push(l.slice(1));
  }
  if (!out.length && hunk && hunk.diffText) {
    for (const l of String(hunk.diffText).split('\n')) {
      if (l[0] === '+' || l[0] === '-') out.push(l.slice(1));
    }
  }
  return out;
}

// 该 hunk 是否「纯注释改动」：全部变更行去前导空白后都以注释符号开头
function isCommentOnly(hunk) {
  const lines = changedLinesOf(hunk);
  if (!lines.length) return false;
  return lines.every(l => {
    const t = String(l).replace(/^\s+/, '');
    if (!t) return true;                 // 空行不影响判定（去掉前导空白后为空）
    return COMMENT_PREFIX_RE.test(t);
  }) && lines.some(l => String(l).trim());
}

// 文件路径 → kind（按契约表的优先级取第一个命中；注释类需要 hunk 才能判）
function classifyKind(filePath, hunk) {
  const p = String(filePath == null ? '' : filePath).replace(/\\/g, '/');
  if (!p) return 'biz';
  if (TEST_DIR_RE.test(p) || TEST_FILE_RE.test(p)) return 'test';
  if (DOC_RE.test(p)) return 'doc';
  if (STYLE_RE.test(p)) return 'style';
  if (CONFIG_RE.test(p) || CONFIG_NAME_RE.test(p) || CI_PATH_RE.test(p)) return 'config';
  if (isCommentOnly(hunk)) return 'comment';
  return 'biz';
}

// 新文件起始行（`@@ -a,b +c,d @@` 里的 c）——页面上「文件:行」的锚点
// hunk 的「改动位置」行号。
//
// v2.30.1 修：原来直接取 header 里的 `+N`（新文件起始行），但那是**hunk 从哪开始**，
// 不是「改在哪一行」。对 `@@ -172,6 +176,13 @@` 这种「在已有函数后追加新函数」的 hunk，
// 前 2 行是老代码上下文（`return result;` `}`），真正的新增从第 179 行才开始。
// 按 +176 定位的后果：弹窗把高亮打在**上一个函数**里，用户看到的「改动」根本不是改动。
//
// 现在：给了 diffText 就顺着 hunk 正文往下走，找到第一个 `+`/`-` 行并算出它在新文件里的行号；
// 给不出（没有 diffText / 全是删除）才退回 header 的 +N。
function hunkAt(header, diffText) {
  const m = /^\s*@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/.exec(String(header || ''));
  if (!m) return 0;
  const newStart = Number(m[3]) || 0;
  const body = String(diffText || '');
  if (!body) return newStart;
  let lineNo = newStart;
  let firstChange = 0;
  for (const raw of body.split('\n')) {
    const c = raw.charAt(0);
    if (c === '+') {
      if (!firstChange) firstChange = lineNo;
      lineNo++;
    } else if (c === '-') {
      // 删除行不占新文件行号；它本身就是一处改动
      if (!firstChange) firstChange = lineNo;
    } else {
      // 上下文行（' ' 开头，或以空白/内容开头的无前缀行）
      lineNo++;
    }
  }
  return firstChange || newStart;
}

// 由 hunk header 提炼一句话（降级/补齐共用；模型没给 t 时也用它）
function headerSummary(hunk, totalLines) {
  const header = String((hunk && hunk.header) || '');
  const m = /^\s*@@[^@]*@@\s*(.*)$/.exec(header);
  const ctx = m ? m[1].trim() : '';
  if (ctx) return cut(ctx, T_MAX);
  const at = hunkAt(header);
  const n = Number(totalLines) > 0 ? Number(totalLines) : changedLinesOf(hunk).length;
  // at=0 的典型是「文件被删除」（@@ -1 +0,0 @@）：不编造行号，只描述行数
  if (at > 0) return cut(`第 ${at} 行起共 ${n} 行改动`, T_MAX);
  return cut(`本处共 ${n} 行改动`, T_MAX);
}

// 一级目录 = 模块名（降级路径用；根目录文件归到「根目录」）
function moduleOf(filePath) {
  const p = String(filePath == null ? '' : filePath).replace(/\\/g, '/').replace(/^\.?\//, '');
  const idx = p.indexOf('/');
  if (idx < 0) return '根目录';
  const top = p.slice(0, idx);
  return top || '根目录';
}

// normalizeJourney / handler 共用：把「hunk 清单」统一成数组形式
function hunkListOf(hunks) {
  if (Array.isArray(hunks)) {
    return hunks.filter(h => h && h.id).map(h => ({
      id: String(h.id),
      file: String(h.file || h.path || ''),
      at: Number(h.at) || 0,
      header: String(h.header || ''),
      diffText: String(h.diffText || ''),
      lines: Array.isArray(h.lines) ? h.lines : [],
      k: h.k || ''
    }));
  }
  if (hunks && typeof hunks === 'object') {
    return Object.keys(hunks).map(id => {
      const h = hunks[id] || {};
      return {
        id: String(id),
        file: String(h.file || h.path || ''),
        at: Number(h.at) || 0,
        header: String(h.header || ''),
        diffText: String(h.diffText || ''),
        lines: Array.isArray(h.lines) ? h.lines : [],
        k: h.k || ''
      };
    });
  }
  return [];
}

// 确定性排序：文件路径 → 行号（降级路径与「补齐缺失 id」都用它，保证可复现）
// v2.21.2（旅程优化 P0，§4.2）：兜底顺序改为「确定性语义分层」。
// 设计文档明确要求：模型失败时的兜底顺序**不得退化为简单的路径字典序** ——
// 按字典序排出来的顺序毫无阅读逻辑（a 开头的测试文件会排在最前）。
// 新顺序：入口/路由 → API → 领域 → 存储 → 基础设施 → UI → 异常/兼容 → 配置/迁移 → 测试 → 文档。
// 函数名保留（调用点有 6 处），语义已升级。
function sortByPath(hunkList) {
  return require('./journeyPipeline').deterministicOrder(hunkList);
}

// 合法排列：元素集合与 hunkIds 完全一致、无重复、无越界
function validateOrder(order, hunkIds) {
  const ids = (Array.isArray(hunkIds) ? hunkIds : []).map(String);
  if (!Array.isArray(order) || order.length !== ids.length) return false;
  const set = new Set(ids);
  const seen = new Set();
  for (const raw of order) {
    const id = String(raw);
    if (!set.has(id) || seen.has(id)) return false;
    seen.add(id);
  }
  return seen.size === set.size;
}

function needsModuleRepair(journey) {
  const modules = journey.modules || [];
  return !modules.length || modules.every(m => m.auto || m.source === 'rule') ||
    journey.stats?.degradedKinds?.includes('module-fallback') ||
    ['fallback', 'failed', 'partial'].includes(journey.stages?.moduleCluster?.status);
}

// API 入队前与 worker 开始时均按当前 diff 检查，避免排队期间已补齐的阶段再调用模型。
function missingJourneyStages(journey, ids, outsideIds) {
  if (!ids.length) return [];
  if (!journey) return ['full'];
  const { stats = {}, stages = {} } = journey;
  const kinds = stats.degradedKinds || [];
  const plan = [];
  const order = Array.isArray(journey.order) && outsideIds?.size
    ? journey.order.filter(id => !outsideIds.has(id)) : journey.order;
  if (!validateOrder(order, ids) || ['order-by-path', 'skeleton-invalid', 'no-llm'].includes(stats.degraded) ||
      kinds.includes('file-order-fallback') || ['fallback', 'failed'].includes(stages.fileOrder?.status)) {
    plan.push('file-order');
  } else if (stats.degraded === 'partial-order' || stats.batches?.failed || stats.failedBatchHunks?.length ||
      kinds.includes('batch-order-fallback') || stages.fileOrder?.status === 'partial') {
    const failed = stats.failedBatchHunks || [];
    if (!failed.length || failed.some(id => !outsideIds?.has(id)) || stats.fileOrderFailed ||
        /文件级排序失败/.test(stats.note || '')) plan.push('batch');
  }
  if (needsModuleRepair(journey) || !journey.knowledge?.length) plan.push('module');
  if (nodeTextCoverage(ids, journey.nodes).missing.length) plan.push('node-text');
  return plan;
}

// gap 判定（契约 §4）：与前一节点比较 —— 跨文件，或同文件新文件行号差 > 40 → 需要一句跳过说明
function gapInfo(prevHunk, curHunk) {
  if (!prevHunk || !curHunk) return { crossFile: false, lineGap: 0, need: false };
  const pf = String(prevHunk.file || '');
  const cf = String(curHunk.file || '');
  const crossFile = pf !== cf;
  const lineGap = Math.abs((Number(curHunk.at) || 0) - (Number(prevHunk.at) || 0));
  return { crossFile, lineGap, need: crossFile || lineGap > GAP_LINES };
}

// ---- knowledge 归一化（§2 字段 + §4/§5 上限） ----
// v2.15.12：模型/agent 的字段名不统一（agent 尤其爱用 name/title/summary/desc），
// 旧版只认 t/lv/short/... → 内容明明给了却被整条丢掉，用户看到的就是「本次没有产出基础知识点」。
// 这里做**纯别名映射**（不改写内容、不做语义推断）：按顺序取第一个有值的别名字段。
const KNOWLEDGE_T_KEYS = ['t', 'name', 'title'];
const KNOWLEDGE_SHORT_KEYS = ['short', 'summary', 'desc', 'description'];
const KNOWLEDGE_LV_KEYS = ['lv', 'level', 'kind', 'type'];
const KNOWLEDGE_FULL_KEYS = ['full', 'sections', 'details'];
const KNOWLEDGE_WHERE_KEYS = ['where', 'location', 'file'];
const KNOWLEDGE_LINK_KEYS = ['link', 'doc', 'url'];

// 取第一个「有内容」的别名字段（先做 cut 归一：去空白、超长截断）
// 只认字符串/数字：对象/数组被 String() 化会变成 "[object Object]" 这种假名字，宁可当没给
function pickField(obj, keys, maxLen) {
  if (!obj || typeof obj !== 'object') return '';
  for (const k of keys) {
    const raw = obj[k];
    if (typeof raw !== 'string' && typeof raw !== 'number') continue;
    const v = cut(raw, maxLen);
    if (v) return v;
  }
  return '';
}

// 取第一个「是数组」的别名字段（结构不对就当没给，绝不猜）
function pickArray(obj, keys) {
  if (!obj || typeof obj !== 'object') return [];
  for (const k of keys) {
    if (Array.isArray(obj[k])) return obj[k];
  }
  return [];
}

// v2.24（设计文档 §9.1「路径是否引用真实模块和 hunk」）：
// knowledge.where 是模型给的「路径:行」，此前原样透传 —— 模型幻觉一个不存在的路径时，
// 界面「在代码里」就指向了仓库里根本没有的文件（用户会当成事实去点）。
// 口径：**只认本次 diff 里真实出现的文件**（比对时忽略行号、取 basename 或后缀匹配，
// 因为模型常写相对路径或只写文件名）。对不上就把 where 摘掉，但知识点本身保留
// （知识点是否成立与路径无关，删掉整条会丢信息）。
function whereRefsHunkFiles(where, hunkFiles) {
  const w = String(where || '').trim().replace(/:\d+([-~]\d+)?$/, '').replace(/\\/g, '/');
  if (!w) return false;
  const base = w.split('/').filter(Boolean).pop() || w;
  for (const f of hunkFiles) {
    const p = String(f || '').replace(/\\/g, '/');
    if (!p) continue;
    if (p === w) return true;                       // 全路径一致
    if (p.endsWith('/' + w)) return true;           // 模型只写了后半段
    if (p.split('/').pop() === base) return true;   // 只写了文件名（同名即认，宁宽不严）
  }
  return false;
}

function normalizeKnowledge(raw, hunkFiles) {
  const out = [];
  for (const it of Array.isArray(raw) ? raw : []) {
    if (!it || typeof it !== 'object' || Array.isArray(it)) continue;
    // 名字是唯一硬要求：连名字都取不到就跳过（别把空对象塞进去凑数）
    const t = pickField(it, KNOWLEDGE_T_KEYS, 60);
    if (!t) continue;
    const lvRaw = pickField(it, KNOWLEDGE_LV_KEYS, 20);
    const lv = LEVELS.includes(lvRaw) ? lvRaw : '概念';
    const full = pickArray(it, KNOWLEDGE_FULL_KEYS)
      .filter(pair => Array.isArray(pair) && pair[0])
      .slice(0, 6)
      .map(pair => [cut(pair[0], 20), cut(pair[1], FULL_SECTION_MAX)]);
    const arch = (Array.isArray(it.arch) ? it.arch : [])
      .map(x => cut(x, 100)).filter(Boolean).slice(0, 4);
    const whereRaw = pickField(it, KNOWLEDGE_WHERE_KEYS, 120);
    // §9.1：路径必须指向本次 diff 里真实存在的文件，否则摘掉（知识点保留，见 whereRefsHunkFiles）
    const where = (whereRaw && Array.isArray(hunkFiles) && hunkFiles.length && !whereRefsHunkFiles(whereRaw, hunkFiles))
      ? '' : whereRaw;
    out.push({
      lv, t,
      short: pickField(it, KNOWLEDGE_SHORT_KEYS, 40),
      full,
      ...(lv === '组件' ? { arch } : {}),
      why: cut(it.why, WHY_MAX),
      where,
      link: pickField(it, KNOWLEDGE_LINK_KEYS, 60)
    });
    if (out.length >= KNOWLEDGE_MAX) break;
  }
  return out;
}

// 合并两批知识点：按 t（小写去空白）去重，先来的优先，总数仍受 KNOWLEDGE_MAX 约束
function mergeKnowledge(base, extra, hunkFiles) {
  const out = [];
  const seen = new Set();
  const pushAll = (list) => {
    for (const k of Array.isArray(list) ? list : []) {
      if (!k || !k.t) continue;
      const key = String(k.t).trim().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(k);
      if (out.length >= KNOWLEDGE_MAX) return;
    }
  };
  pushAll(base);
  pushAll(normalizeKnowledge(extra, hunkFiles));
  return out.slice(0, KNOWLEDGE_MAX);
}

// ---- modules 归一化：只保留「有节点引用」的模块；summary 必须是完整句子 ----
// v2.15.12：同 knowledge，模块名也吃别名（n | name | module | m），简介吃 summary | desc | description | text。
// 注意：别名救回来的模块名如果与节点里的 m 对不上，仍然会被过滤 —— 这条不能放宽（否则会凭空造模块）。
const MODULE_N_KEYS = ['n', 'name', 'module', 'm'];
const MODULE_SUMMARY_KEYS = ['summary', 'desc', 'description', 'text'];

// v2.30.3：模块名长度上限**只能有一个口径**。
// 实测（starrocks 65 处）：模块名 27 字被截到 24，而节点 m 里写的是原文，
// 回填 hunks 时两边对不上 → 一个 hunks 为空的幽灵模块 + 一个简介退化成通用句的模块。
// 现在「模块名 / 节点 m / 填肉提示词下发的清单」全部走 moduleNameOf()（同一常量、同一套 cut 归一）。
const MODULE_N_MAX = 60;

// 模块名的唯一归一入口（normalizeModules 入库 + 填肉提示词清单共用，确保「照抄」能对上）
function moduleNameOf(m) {
  return pickField(m, MODULE_N_KEYS, MODULE_N_MAX);
}

// 从骨架（或已有产物）的 modules 里取「可以下发给模型的模块名清单」。
// 与入库用的是同一个归一函数 —— 模型照抄的就是入库后的字符串，不会因为空白/长度对不上。
function moduleNamesOf(modules) {
  const out = [];
  for (const m of (Array.isArray(modules) ? modules : [])) {
    if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
    const n = moduleNameOf(m);
    if (!n || out.includes(n) || out.length >= MODULE_MAX) continue;
    out.push(n);
  }
  return out;
}

// 这个模块名是不是「目录兜底」产生的（fe / be / docs / sql-analyzer 这类）？
// 判据：该模块的改动里**过半的文件确实落在该目录下**（dirKeyOf / moduleOf / 路径前缀任一命中）。
// 为什么必须判：兜底模块要如实标 source:'rule' + auto:true，
// 否则总览页会把「按目录分的」当成「模型划分」，用户根本分辨不出来（本轮报障的直接原因之一）。
function isDirKeyModule(name, ids, nodes) {
  const n = String(name == null ? '' : name).trim();
  if (!n || n === '未归类' || n === '根目录') return false;
  const files = [];
  for (const id of (ids || [])) {
    const nd = (nodes || {})[id] || {};
    const f = String(nd.f || nd.file || '');
    if (f) files.push(f);
  }
  if (!files.length) return false;
  const prefix = n.replace(/\/+$/, '') + '/';
  let hit = 0;
  for (const f of files) {
    if (dirKeyOf(f) === n || moduleOf(f) === n || f.startsWith(prefix)) hit++;
  }
  return hit * 2 >= files.length;
}

// 兜底模块的简介：必须带事实（处数 / 文件数 / 二级目录数 / 主要文件）。
// 旧文案「本次改动涉及该模块的若干处代码」零信息量 —— 用户在总览页第 4 段看到的正是它。
function dirFallbackSummary(name, ids, nodes) {
  const n = String(name == null ? '' : name).trim();
  const files = [];
  for (const id of (ids || [])) {
    const nd = (nodes || {})[id] || {};
    const f = String(nd.f || nd.file || '');
    if (f && !files.includes(f)) files.push(f);
  }
  const count = (ids || []).length;
  if (!files.length) return `${n}：按目录归集的 ${count} 处改动（没有文件位置信息）。`;
  const dirs = new Set(files.map(f => dirKeyOf(f)));
  let sm = `${n}：按目录归集的 ${count} 处改动，涉及 ${files.length} 个文件`;
  if (dirs.size > 1) sm += `（跨 ${dirs.size} 个二级目录）`;
  const top = files.slice(0, 3).map(f => f.split('/').filter(Boolean).pop() || f);
  return sm + `，主要为 ${top.join('、')}${files.length > top.length ? ' 等' : ''}。`;
}

function normalizeModules(raw, nodes) {
  const used = new Set(Object.values(nodes || {}).map(n => String((n && n.m) || '')));
  const out = [];
  const list = Array.isArray(raw) ? raw : [];
  // 模块名 → 节点 id：回填 hunks 与「兜底简介」都要用，先算好（不必等到最后再反查）
  const byMod = new Map();
  Object.keys(nodes || {}).forEach((id) => {
    const mn = String((nodes[id] && nodes[id].m) || '');
    if (!mn) return;
    if (!byMod.has(mn)) byMod.set(mn, []);
    byMod.get(mn).push(String(id));
  });
  // v2.15.37：**模型给的模块不再因为「没有节点引用它」被丢掉**。
  // 实测（starrocks 65 处）：骨架给了 6 个模块，但填肉只填出 5 个节点的 m，剩下全落「未归类」，
  // 于是 6 个模块被整份过滤成 0 —— 用户看到「本次没有模块划分」，可模型明明给了。
  // 现在的口径：模型给的模块都保留（被引用的排前面），
  // 节点里出现但模型没给模块的，用「该模块：本次改动涉及 N 处代码」补一条（往下 order 侧补）。
  const push = (n, summary, fallback) => {
    if (!n || out.some(x => x.n === n)) return;
    const hunks = byMod.get(n) || [];
    let sm = summary || '';
    if (sm && !/[。！？.!?）」』"]$/.test(sm)) sm += '。';
    if (!sm) {
      // 模型给了模块名但没写简介 → 至少把处数说清；一处都没归入 → 如实说「没归入」。
      sm = fallback
        ? dirFallbackSummary(n, hunks, nodes)
        : (hunks.length
          ? `${n}：本次改动涉及 ${hunks.length} 处代码。`
          : `${n}：模型给出了这个模块，但本次没有改动归入。`);
    }
    // v2.30.3：兜底模块必须打标（source:'rule' + auto:true），否则前端当「模型划分」渲染
    const mod = { n, summary: sm, hunks: hunks.slice(), source: fallback ? 'rule' : 'model' };
    if (fallback) mod.auto = true;
    out.push(mod);
  };
  for (const m of list) {
    if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
    const n = moduleNameOf(m);
    if (!n || !used.has(n)) continue;
    push(n, pickField(m, MODULE_SUMMARY_KEYS, 200), false);
    if (out.length >= MODULE_MAX) return out;
  }
  for (const m of list) {
    if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
    const n = moduleNameOf(m);
    if (!n) continue;
    push(n, pickField(m, MODULE_SUMMARY_KEYS, 200), false);
    if (out.length >= MODULE_MAX) break;
  }
  // 节点引用了、但模型没给 summary 的模块：补一条（顺序按首次出现）。
  // v2.30.3：这里要区分「目录兜底」与「模型自己起的名」——
  //   · 目录兜底（fe/be/docs/test、sql-analyzer…）→ source:'rule' + auto:true，简介带事实；
  //   · 模型自己起的语义名（填肉给的、骨架没列）→ 仍算模型划分，但简介同样不写空话。
  for (const n of used) {
    if (!n || n === '未归类' || out.length >= MODULE_MAX) continue;
    push(n, '', isDirKeyModule(n, byMod.get(n) || [], nodes));
  }
  // v2.28 **重要修复**：模块必须带 hunks（本模块包含哪些节点 id）。
  // 实测（starrocks 65 处，真实 agent 跑）：journeyPipeline 用 `m.hunks` 统计
  // covered / completeness / hunkCoverage / uncategorized，但这里只产出 {n, summary}，
  // 于是**所有覆盖率指标恒为 0、未归类恒为 100%** —— 质量面板全线失真。
  // 归属关系直接从 nodes 反查（节点自己写了 m = 所属模块名），不重新聚类。
  for (const m of out) {
    if (!Array.isArray(m.hunks)) m.hunks = (byMod.get(m.n) || []).slice();
  }
  return out;
}

// 兜底用的「目录键」：取文件所在目录的最后两段（fe/.../connector/jdbc/X.java → connector/jdbc）。
// 比一级目录（fe / be）更有信息量，又不至于像完整路径那样碎。
function dirKeyOf(file) {
  const parts = String(file == null ? '' : file).split('/').filter(Boolean);
  if (parts.length <= 1) return '根目录';
  const dirs = parts.slice(0, -1);
  return dirs.slice(Math.max(0, dirs.length - 2)).join('/');
}

// v2.15.37：把节点模块名归一到「骨架给的模块名」，并给没名字的节点兜底（零 token）。
// 实测（starrocks 65 处）：骨架给的是中文模块名（「FE 函数注册与类型系统」），填肉写的是路径片段
// （catalog / connector-jdbc）—— 两套名字并存 → 模块被撑成 17 个碎片、36 个节点落「未归类」。
// 归一顺序：完全相等 → 与某个骨架模块名互相包含 → 文件路径包含模块名 → 目录兜底。
//
// v2.15.38：目录兜底也要收敛。65 处改动里匹配不上骨架的节点会散落在十几个目录
// （sql/analyzer、exprs/agg、test_decimal/T…）→ 模块数从 7 涨到 26，看起来像一堆碎片。
// 口径：目录兜底的分组超过 DIRKEY_MAX 时整体退化为一级目录（fe / be / docs / test），保持可读。
const DIRKEY_MAX = 8;
function alignModules(nodesObj, modules, byId) {
  const nodes = nodesObj && typeof nodesObj === 'object' ? nodesObj : {};
  const mods = (Array.isArray(modules) ? modules : [])
    .map(m => String((m && (m.n || m.name || m.module)) || '').trim())
    .filter(n => n && n.length <= 60);
  if (!mods.length) return 0;
  const fileOf = (id) => String(((byId && byId[id]) || {}).file || ((byId && byId[id]) || {}).path || '');
  let changed = 0;
  const rest = [];
  // 第一遍：能对上骨架模块的直接归入
  for (const [id, node] of Object.entries(nodes)) {
    if (!node || typeof node !== 'object') continue;
    const cur = String(node.m || '').trim();
    if (cur && mods.includes(cur)) continue;          // 已经对得上，不动
    const file = fileOf(id);
    let hit = '';
    if (cur && cur !== '未归类') {
      const lc = cur.toLowerCase();
      for (const n of mods) {
        const ln = n.toLowerCase();
        if (ln.includes(lc) || lc.includes(ln)) { hit = n; break; }
      }
    }
    if (!hit && file) {
      let best = '';
      for (const n of mods) {
        const name = n.replace(/^\.?\//, '').replace(/\/+$/, '');
        if (name && file.includes(name) && name.length > best.length) best = n;
      }
      hit = best;
    }
    if (hit) {
      if (hit !== cur) { node.m = hit; changed++; }
      continue;
    }
    rest.push({ id, node, file });
  }
  // 第二遍：对不上骨架的走目录兜底；目录分组过多就退化为一级目录
  const dirKeys = new Set(rest.map(r => (r.file ? dirKeyOf(r.file) : '')).filter(Boolean));
  const useTop = dirKeys.size > DIRKEY_MAX;
  for (const r of rest) {
    if (!r.file) continue;
    const key = useTop ? moduleOf(r.file) : dirKeyOf(r.file);
    if (!key) continue;
    const cur = String(r.node.m || '').trim();
    if (key !== cur) { r.node.m = key; changed++; }
  }
  return changed;
}

// v2.15.38：按「处数 + 字符预算」给填肉组批。
// 只按处数切会让 diffText 很大的批撑到 19KB —— 实测那种批 agent 会超时（240s）或只写回几条。
// 规则：保持原顺序；每批 ≤ maxCount 处且 diffText 合计 ≤ maxChars；单个 hunk 超过预算时独占一批。
function planMeatBatches(list, maxCount, maxChars) {
const items = Array.isArray(list) ? list : [];
const cap = Math.max(1, Math.floor(Number(maxCount) || BATCH_SIZE));
const cmax = Math.max(500, Math.floor(Number(maxChars) || MEAT_BATCH_CHARS));
const sizeOf = (h) => String((h && h.diffText) || '').length;
const out = [];
let cur = [];
let chars = 0;
for (const h of items) {
  const s = sizeOf(h);
  if (cur.length && (cur.length >= cap || chars + s > cmax)) { out.push(cur); cur = []; chars = 0; }
  cur.push(h);
  chars += s;
}
if (cur.length) out.push(cur);
return out;
}
function meatBatchChars() {
const raw = String(process.env[MEAT_BATCH_CHARS_ENV] == null ? '' : process.env[MEAT_BATCH_CHARS_ENV]).trim();
if (!raw) return MEAT_BATCH_CHARS;
const n = Number(raw);
return Number.isFinite(n) && n >= 500 ? Math.floor(n) : MEAT_BATCH_CHARS;
}


// ---- 契约收口：模型产出 → 可落盘的 journey ----
// raw: {order, nodes, edges, modules, knowledge}；hunks: 清单（数组或 id->hunk）；
// meta: {mode:'agent'|'model', model, degraded, at}
// 服务端保证：order 是 hunk 集合的排列（多余的丢、缺失的按「文件路径+行号」补到末尾）、
// 节点缺失补「未归类」、edges 只留 order 内的 key、modules 只留被引用的、stats.patched 记账。
function normalizeJourney(raw, hunks, meta) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const m = meta && typeof meta === 'object' ? meta : {};
  const hunkList = hunkListOf(hunks);
  const byId = {};
  for (const h of hunkList) byId[h.id] = h;
  const ids = hunkList.map(h => h.id);
  const idSet = new Set(ids);

  // ① order：只保留合法 id 且去重；缺失的按「文件路径 + 行号」补到末尾
  const order = [];
  const inOrder = new Set();
  for (const rawId of Array.isArray(r.order) ? r.order : []) {
    const id = String(rawId);
    if (!idSet.has(id) || inOrder.has(id)) continue;
    order.push(id); inOrder.add(id);
  }
  // 模型「原本给了顺序」的 id（用于 stats.patched 记账：order 漏项与节点漏项都算补齐）
  const orderedByModel = new Set(inOrder);
  const missing = sortByPath(hunkList.filter(h => !inOrder.has(h.id)));
  for (const h of missing) { order.push(h.id); inOrder.add(h.id); }

  // ② nodes：缺失的补 {t: header 一句话, m:'未归类', k: classifyKind}；k 一律服务端判定
  const rawNodes = (r.nodes && typeof r.nodes === 'object') ? r.nodes : {};
  const nodes = {};
  let patched = 0;
  for (const id of order) {
    const h = byId[id];
    const rn = rawNodes[id];
    const given = rn && typeof rn === 'object';
    // 模型既没排进 order、也没给节点文案 → 这个节点是服务端补出来的，要记账
    if (!given || !orderedByModel.has(id)) patched++;
    const t = cut(given ? rn.t : '', T_MAX) || headerSummary(h, (h.lines || []).length);
    const why = typeof rn?.why === 'string' ? cut(rn.why, WHY_MAX) : '';
    const mod = given ? cut(rn.m, MODULE_N_MAX) : '';
    nodes[id] = {
      t,
      ...(why ? { why } : {}),
      m: mod || '未归类',
      k: classifyKind(h ? h.file : '', h),
      // v2.25（用户报障：总览页「关联文件（0 个 / 2 处）」、步骤头「0 个文件」、
      // 右侧证据栏「该模块的节点没有文件位置信息」、每条 hunk 路径行空白）：
      // 下游 journeyView.buildModule / buildSteps 都按 `nd.f || nd.file` 取文件路径，
      // 而这里从来没写过 f —— 于是所有节点都被当成"无文件"，举证全部渲染不出来。
      // h.file 就在手边（下一行 classifyKind 就在用它），补上即可恢复四处渲染。
      ...(h && h.file ? { f: String(h.file) } : {}),
      // 起始行：逻辑步骤按「文件 + 行号相邻」切段，缺了它只能按 order 顺序硬切
      ...(h && Number.isFinite(Number(h.at)) ? { at: Number(h.at) } : {})
    };
  }

  // ③ edges：只保留 key 属于 order 的项（从前一节点跳到本节点时被跳过的逻辑）
  const rawEdges = (r.edges && typeof r.edges === 'object') ? r.edges : {};
  const edges = {};
  for (const [k, v] of Object.entries(rawEdges)) {
    const id = String(k);
    if (!inOrder.has(id)) continue;
    // 第一个节点没有「前一节点」，跳过说明无意义
    if (order[0] === id) continue;
    const s = cut(v, EDGE_MAX);
    if (s) edges[id] = s;
  }

  // ④ modules / knowledge
  const modules = normalizeModules(r.modules, nodes);
  const knowledge = normalizeKnowledge(r.knowledge, hunkList.map(h => h.file));

  // ④.5 v2.29：模块关注度评估（docs/模块关注度评估标准.md）
  // 为什么放在这里：评估需要 diff 原文（算正式代码行数、扫敏感面关键词），
  // 而 diffText 只在**生成时**有（hunkList 带它），产物落盘时不含。
  // 所以必须在这里算好、随 modules 一起存，总览页只读结果，不再重算。
  let attentionError = '';
  try {
    const attentionMod = require('./moduleAttention');
    const byId = Object.create(null);
    for (const h of hunkList) byId[h.id] = h;
    for (const mod of modules) {
      mod.attention = attentionMod.evaluateModule(mod, { hunksById: byId });
    }
  } catch (e) {
    // 评估失败不能阻断旅程生成：留空，界面显示「未评估」（不猜）。
    // 但也不能一声不响 —— 评估崩了说明代码有 bug，必须留下痕迹让人能看到。
    for (const mod of modules) mod.attention = null;
    attentionError = String((e && e.message) || e).slice(0, 200);
    console.warn('[journey] 模块关注度评估失败，本次产物标注为未评估：' + attentionError);
  }

  const coversAll = order.length === ids.length && inOrder.size === ids.length;
  const j = {
    v: JOURNEY_VERSION,
    at: m.at || new Date().toISOString(),
    // v2.14.0：mode 允许 agent | model | rule。
    // rule = 没有可用模型/agent 时的确定性降级（按「文件路径 + 行号」出顺序），
    // 此时**绝不能**标成 model —— 前端把 mode 当来源展示会谎称「由模型生成」（来源必须真实）。
    mode: ['agent', 'rule'].includes(m.mode) ? m.mode : 'model',
    model: cut(m.model, 80),
    order,
    nodes,
    edges,
    modules,
    knowledge,
    stats: {
      hunks: ids.length,
      modules: modules.length,
      knowledge: knowledge.length,
      coversAll,
      patched,
      degraded: m.degraded || null,
      // v2.15.11：失败原因必须带出来（旧版解析失败时一句都不说，用户只能看到「逻辑顺序生成失败」）
      note: clampNote(m.note),
      // 骨架分批记账：单次调用时是 {total:1, ok:1, failed:0}；没调用过模型（no-llm 降级）是 {0,0,0}
      batches: normalizeBatches(m.batches),
      // v2.15.12：补料记账（补了几条知识点）与「为什么没有知识点」的机器可读原因。
      // knowledgePatched 由 runHandler 补料后回填；这里先给稳定的默认值，字段类型恒定是数字。
      knowledgePatched: 0,
      knowledgeWhyEmpty: ''
    }
  };
  j.stats.knowledgeWhyEmpty = knowledgeWhyEmptyOf(j);
  return j;
}

// v2.15.12：stats.knowledgeWhyEmpty —— 这次为什么没有基础知识点（'' = 有，不用解释）
// 判定顺序（契约，前端按此显示不同提示）：有知识 → ''；mode==='rule' → 'no-llm'；
// degraded 非空 → 'degraded'；否则 → 'model-none'（模型跑了、补料也试过，仍然没给）。
function knowledgeWhyEmptyOf(journey) {
  const j = journey && typeof journey === 'object' ? journey : {};
  const st = (j && j.stats) || {};
  if (Array.isArray(j.knowledge) && j.knowledge.length) return '';
  if (j.mode === 'rule') return 'no-llm';
  if (st.degraded) return 'degraded';
  return 'model-none';
}

// ---- v2.24：六类细分降级（设计文档 §5.3） ----
// 为什么不能只给一句「部分降级」：用户看到那句话无从判断「是哪一步退化了、还能不能救」。
// 六类各自对应一个可行动的原因，界面按类展示 + 每类给对应的「重试这一步」入口。
const DEGRADE_KINDS = [
  { kind: 'file-order-fallback', why: '文件级顺序用了规则排序（模型没给出可用顺序）' },
  { kind: 'module-fallback', why: '模块划分用了路径规则（模型没给出可用模块）' },
  { kind: 'batch-order-fallback', why: '部分批次排列失败，这些改动按代码顺序' },
  { kind: 'node-text-fallback', why: '有节点缺少逐处导语，可补写缺失部分' },
  { kind: 'knowledge-fallback', why: '基础知识未生成，走读时没有背景知识点' },
  { kind: 'coverage-fallback', why: '服务端补齐了缺失节点（模型漏给的已按摘要补全）' }
];
const DEGRADE_KIND_WHY = DEGRADE_KINDS.reduce((a, x) => { a[x.kind] = x.why; return a; }, {});

/**
 * 由阶段状态推导出「这次到底哪几类降级了」。
 * 纯函数：只看 stages 与 journey 的最终统计，不依赖调用时序（可单测）。
 * @param {object} stages createPipeline().stages
 * @param {object} journey 最终产物
 * @returns {string[]} 命中降级的 kind 列表（顺序稳定，供 UI 逐条展示）
 */
function degradedKindsOf(stages, journey) {
  const st = stages || {};
  const j = journey || {};
  const stats = j.stats || {};
  const got = (name) => (st[name] && st[name].status) || 'pending';
  const out = [];
  // ① 文件级顺序：模型没给出可用顺序 → 整份按路径
  if (got('fileOrder') === 'failed' || got('fileOrder') === 'fallback') out.push('file-order-fallback');
  // ② 模块：模型没给模块 / 补料也没补上
  if (got('moduleCluster') === 'fallback' || got('moduleCluster') === 'failed') out.push('module-fallback');
  // v2.28：模块**只覆盖少数节点**也算降级（模型给了模块名，但绝大多数节点没归属进去，
  // 用户看到的是「按目录粗分」，与「模型划分的模块」不是一回事）。
  else if (got('moduleCluster') === 'partial') out.push('module-fallback');
  // ③ 批次级：骨架分批里有失败批（顺序部分降级）
  if (got('fileOrder') === 'partial') out.push('batch-order-fallback');
  // ④ 按节点导语阶段记录缺失。旧产物没有阶段结果时沿用全量补齐的记录。
  const nodeStatus = got('nodeText');
  if (['failed', 'partial'].includes(nodeStatus) ||
      (nodeStatus === 'pending' && j.order?.length && stats.patched >= j.order.length)) {
    out.push('node-text-fallback');
  }
  // ⑤ 知识：**只有「本该有却没有」才算降级**。
  //    模型明确返回 0 条知识点是它的正常输出（小改动确实没有可讲的背景），不是降级；
  //    真正要报的是「模型压根没产出可用骨架」或「补料也失败了」这两种。
  {
    const noKnowledge = !Array.isArray(j.knowledge) || j.knowledge.length === 0;
    const modelBroken = got('fileOrder') === 'failed' || got('fileOrder') === 'fallback';
    const patchTried = got('knowledge') === 'fallback' && j.mode !== 'rule';
    if (noKnowledge && (modelBroken || (patchTried && stats.knowledgeWhyEmpty === 'degraded'))) {
      out.push('knowledge-fallback');
    }
  }
  // ⑥ 覆盖：**只有大面积靠服务端补齐**才算降级。
  //    「模型漏给 1~2 个节点」是常见且可接受的（补齐后用户无感），不该报降级；
  //    真正要报的是「一大半节点都是系统补的」—— 那时用户看到的是「每个节点都很像摘要」，
  //    必须解释为什么。阈值用「补齐 ≥ 总数的一半 且 至少 3 个」，避免小样本误报。
  {
    const total = (Array.isArray(j.order) ? j.order.length : 0) || 0;
    const patched = Number(stats.patched) || 0;
    if (total >= 3 && patched >= 3 && patched * 2 >= total && got('nodeText') !== 'failed') {
      out.push('coverage-fallback');
    }
  }
  // 去重且保序
  return out.filter((v, i, a) => a.indexOf(v) === i);
}

// 按文件聚合（文件顺序 = 首次出现顺序，即 git 的路径顺序），供骨架分批使用
function groupByFile(hunks) {
  const list = [];
  const map = new Map();
  for (const h of Array.isArray(hunks) ? hunks : []) {
    const f = String((h && h.file) || '');
    if (!map.has(f)) {
      const g = { file: f, hunks: [] };
      map.set(f, g);
      list.push(g);
    }
    map.get(f).hunks.push(h);
  }
  return list;
}

// 把已排好文件顺序的改动组成 ≤ limit 的批：尽量整文件成批；单文件超过 limit 就按 hunk 顺序切块。
// 批与批之间不交叉文件顺序 —— 合并时按批顺序拼接即可保持「文件顺序 + 文件内模型顺序」。
function planInnerBatches(hunks, limit) {
  const n = Math.max(1, Math.floor(limit) || SKELETON_BATCH);
  const batches = [];
  let cur = [];
  const flush = () => { if (cur.length) { batches.push(cur); cur = []; } };
  for (const g of groupByFile(hunks)) {
    if (g.hunks.length > n) {
      flush();                                  // 大文件先冲刷，保证批顺序 = 文件顺序
      for (let i = 0; i < g.hunks.length; i += n) batches.push(g.hunks.slice(i, i + n));
      continue;
    }
    if (cur.length + g.hunks.length > n) flush();
    cur = cur.concat(g.hunks);
  }
  flush();
  return batches;
}

// ---- §5 提示词（逐条落在这里，别只写在文档里） ----
//
// v2.32：工作区**已经由 prepareAgentWorkspace 对齐到 target 提交**（本地仓库评审同样保证，
// 见 runHandler），所以这条说明从「别读」改成「可以读，而且代码就在这」。
//
// 为什么曾经写「别读」（历史，别退回去）：v2.15.37 时本地 agent 的工作目录是仓库当前 checkout
// （可能是别的分支/tag），而 diff 来自另外两个 ref。实测（starrocks 32 文件 / 65 处改动）agent
// 去 Read/Grep 找不到片段里的代码，于是回一段「当前 HEAD 里搜不到这些符号」的解释，既不是 JSON、
// 还把上下文烧在探索上（每次 14~20 次工具调用，单次 30~117 秒）。
// 当时的处置是「不要用任何工具 + 桥接停用工具」—— 那是**绕开根因**：代价是 why / evidence
// 这类本该有代码依据的字段，只能拿 diff 片段编。根因（工作区 ≠ target）现在修掉了，
// 工具就该还给模型：能查证，才写得出可信的「为什么改这里 / 影响谁 / 有风险吗」。
//
// env = { dir, ref, aligned }：
//   dir     agent 实际读的目录（payload.agentRepo，没有就是 repo）
//   ref     本次对比的 target（写进说明里，让它知道自己在读哪个提交）
//   aligned true=已对齐；false=平台没建出对齐的检出（必须诚实说「不保证是 target 版本」）；
//           null/未传=这次压根没走本地 agent（模型直连，手上没有任何工具）
function exploreNote(env) {
  const e = env && typeof env === 'object' ? env : {};
  const dir = String(e.dir == null ? '' : e.dir).trim();
  const ref = String(e.ref == null ? '' : e.ref).trim();
  const where = dir ? '（' + dir + '）' : '';
  const which = ref || '本次对比的 target 提交';
  if (e.aligned === false) {
    return '【工作区说明 —— 必须遵守】你的工作目录' + where + '**不保证**是本次对比的版本（' + which + '）：\n' +
      '平台想为它备一份对齐的临时检出但没成功，工作区可能停在别的分支。你可以用工具查证，\n' +
      '但凡引用了片段之外的代码，必须给出「文件路径:行号」；查不到、或那几行不是你要找的代码，就不要下结论，\n' +
      '宁可只依据我给的片段。只输出 JSON，不要解释你的探索过程。';
  }
  if (e.aligned == null) {
    return '【工作区说明】你这次没有可用的工作目录（没有工具），一切判断只依据我下面给你的片段：\n' +
      '片段没写的就不要断言，更不要编造文件路径与行号。只输出 JSON，不要解释过程。';
  }
  return '【工作区说明】你现在的工作目录' + where + '**就是**本次对比的 target 提交（' + which + '），\n' +
    '不是别的分支，也不是用户随手打开的那份代码 —— 可以放心去读、去查（Read / Grep / Glob / git 都行）。\n' +
    '需要核实某个符号、调用方、配置项、依赖版本时**就去查**：不要只凭我给的 diff 片段猜，\n' +
    '「为什么改这里 / 影响谁 / 有什么风险」这类结论必须有真实代码依据。\n' +
    '凡是引用了片段之外的代码，结论里必须给出「文件:行号」（或「文件路径:行号」）；给不出行号的就不要写。\n' +
    '仍然只输出 JSON，不要解释你的探索过程。';
}

// 三处 system 提示词 = 任务约束（_BASE）+ 工作区说明（exploreNote）。
// 顺序固定：先立规矩，再交代「代码在哪、可以查」，最后才是任务规则（在后面各自拼接）。
function systemOf(base, env) { return String(base) + '\n' + exploreNote(env); }

const SKELETON_SYSTEM_BASE =
  '你是资深代码走读向导，负责把一次代码评审的改动排成「人类读代码的顺序」。\n' +
  '只输出 JSON，不要解释文字、不要 markdown 代码围栏；字段名必须与我要求的一致。';

const SKELETON_RULES = [
  '1. order 必须包含我给的**每一个** hunkId，且只包含这些 id（漏一个都算失败）。',
  '2. 排序依据是**逻辑顺序**：入口（路由/命令/消息消费）→ 数据层 → 领域逻辑 → 输出/UI → 配置/文档/测试；' +
    '同一调用链内的改动必须相邻。',
  '3. modules 是按模块聚合的改动简介，summary 必须是完整句子（说清这次改了什么，不要写「优化了代码」这种空话）。',
  '4. knowledge 只写**读懂这次改动必须知道**的理论/组件（最多 6 条），不写本次改动的实现理由（那是节点 why）。',
  '5. 组件介绍必须与官方文档一致；拿不准就不写 arch，不要编造模块名，抓不到出处就不写 link。'
].join('\n');

const SKELETON_SHAPE =
  '输出格式（严格 JSON）：\n' +
  '{"order":["8位id","…"],\n' +
  ' "modules":[{"n":"模块名","summary":"完整句子"}],\n' +
  ' "knowledge":[{"lv":"概念|组件|协议","t":"名称","short":"≤40字","full":[["定义","…"],["关键机制","…"]],' +
  '"arch":["仅组件类：分层，≤4 层"],"why":"≤80字","where":"路径:行","link":"官方文档 · 某节"}]}';

// ---- v2.15.11 骨架分批的两段提示词 ----
// 阶段一（文件级）：输入只有「每个文件一行」，输出规模 = 文件数量级，169 处改动也只需回 20~40 行路径，
// 不会被 max_tokens 截断，也不会「漏 id」（漏一个路径只丢一个文件的位置，不影响其它文件）。
const SKELETON_FILE_RULES = [
  '1. files 必须包含我给的**每一个**文件路径，且只包含这些路径（漏一个都算失败）。',
  '2. 排序依据是**逻辑顺序**：入口（路由/命令/消息消费）→ 数据层 → 领域逻辑 → 输出/UI → 配置/文档/测试；' +
    '同一调用链内的文件必须相邻。',
  '3. modules 是按模块聚合的改动简介，summary 必须是完整句子（说清这次改了什么，不要写「优化了代码」这种空话）。',
  '4. knowledge 只写**读懂这次改动必须知道**的理论/组件（最多 6 条），不写本次改动的实现理由。',
  '5. 组件介绍必须与官方文档一致；拿不准就不写 arch，不要编造模块名，抓不到出处就不写 link。'
].join('\n');

const SKELETON_FILE_SHAPE =
  '输出格式（严格 JSON）：\n' +
  '{"files":["文件路径1","文件路径2","…"],\n' +
  ' "modules":[{"n":"模块名","summary":"完整句子"}],\n' +
  ' "knowledge":[{"lv":"概念|组件|协议","t":"名称","short":"≤40字","full":[["定义","…"]],"why":"≤80字","where":"路径:行","link":"官方文档 · 某节"}]}';

// 阶段二（文件内）：每批 ≤ SKELETON_BATCH，order 只含本批 id —— 模型只需排这一批的内部顺序
const SKELETON_BATCH_RULES = [
  '1. order 必须包含本批**每一个** hunkId，且只包含本批这些 id（漏一个都算失败）。',
  '2. 排序依据是**逻辑顺序**：入口（路由/命令/消息消费）→ 数据层 → 领域逻辑 → 输出/UI → 配置/文档/测试；' +
    '同一调用链内的改动必须相邻。',
  '3. 只输出本批内部的 order，不要输出 modules / knowledge，也不要输出本批以外的 id。'
].join('\n');

const SKELETON_BATCH_SHAPE = '输出格式（严格 JSON）：\n{"order":["8位id","…"]}';

// ---- v2.15.12 补料（只补知识点/模块，不重排顺序） ----
// 骨架提示词里 knowledge 只是第 4 条规则，模型经常只排 order 就收工（实测 65 步 / 0 模块 / 0 知识点）。
// 这里单独用**一次**便宜调用把「基础知识 + 模块划分」补上：不碰 order、不写节点文案。
const PATCH_HUNK_MAX = 60;    // 补料最多列多少处改动（与骨架单批同量级，别把大 diff 整份塞进去）
const PATCH_SYSTEM_BASE =
  '你是资深代码走读向导。这次只需要补「读懂这次改动必须知道的基础知识」，以及（若缺）模块划分。\n' +
  '只输出 JSON，不要解释文字、不要 markdown 代码围栏；字段名必须与我要求的一致。';
function patchRules(moduleNames) {
  return [
    '1. knowledge 给 3~4 条**读懂这次改动必须知道**的概念/组件/协议；不要写本次改动的实现理由（那是每个节点的 why），' +
      '也不要复述代码改了什么。',
    '2. 不要输出 order，也不要写任何节点文案 —— 阅读顺序已经排好，重排会让用户的人工顺序与阅读进度失效。',
    '3. modules 用于补模块划分：' + moduleNames + '，summary 用完整句子说清这个模块这次改了什么（不要写「优化了代码」）。',
    '4. 组件介绍必须与官方文档一致；拿不准就不写 arch，不要编造模块名，抓不到出处就不写 link。',
    '5. 内容确实拿不准就少给几条（宁可 2 条真的，也不要 6 条编的）；一条都给不出就给空数组。'
  ].join('\n');
}
const PATCH_RULES = patchRules('n 只能用我列出的模块名');
const PATCH_SHAPE =
  '输出格式（严格 JSON）：\n' +
  '{"knowledge":[{"lv":"概念|组件|协议","t":"名称","short":"≤40字","full":[["定义","…"],["关键机制","…"]],' +
  '"arch":["仅组件类：分层，≤4 层"],"why":"≤80字","where":"路径:行","link":"官方文档 · 某节"}],\n' +
  ' "modules":[{"n":"模块名","summary":"完整句子"}]}';

const MEAT_SYSTEM_BASE =
  '你是资深代码走读向导，正在为「走读顺序」里的每一处改动写节点文案。\n' +
  '只输出 JSON，不要解释文字、不要 markdown 代码围栏；字段名必须与我要求的一致。';

const MEAT_RULES = [
  '1. t 写「做了什么」（≤36 字），不要写「优化了代码」这种空话。',
  '2. why 写「为什么在这个位置读它」（≤80 字）：它在链路里的角色、读它之前应该已经看懂什么。',
  // v2.30.3：原来是「尽量沿用骨架里已有的模块名」——但填肉提示词里**从来没给过**那份清单，
  // 规则不可满足，模型只能自己编（或留空），于是 53/65 个节点落到目录兜底（fe/be）。
  // 现在清单随每批下发（见 buildMeat 的【可用模块名】），这里改成硬约束。
  '3. m 必须从上面【可用模块名】里原文照抄一个；没有清单时给空字符串 ""。不要改写、不要新造模块名。',
  '4. edges 只对我列出的「跳过说明」项输出：说明从前一节点跳到本节点时中间被跳过的逻辑（≤80 字），' +
    '只能依据我给的区间信息写，禁止编造具体代码。',
  // v2.15.37：实测 65 处里有一半节点只给了 t 没给 why → 抽屉里「为什么现在读」整列是空的
  '5. **每一处都必须同时给 t 和 why**（why 不能空、不能写「略」）；m 按上面【可用模块名】原文照抄。'
].join('\n');

const MEAT_SHAPE =
  '输出格式（严格 JSON）：\n' +
  '{"nodes":{"hunkId":{"t":"…","why":"…","m":"…"}}' +
  (', "edges":{"hunkId":"被跳过的逻辑一句话"}' ) + '}';

// 骨架输入：只给「文件路径 + 行号 + header + 每个 hunk 前 3 行变更」（省 token，全局视野够用）
function skeletonLine(h) {
  const preview = changedLinesOf(h).slice(0, 3)
    .map(l => String(l).replace(/^\s+/, '').slice(0, 100));
  return `[HUNK_ID] ${h.id}  ${h.file}:${h.at || '?'}  ${normalizeHeader(h.header) || ''}` +
    (preview.length ? `\n    前几行变更：${preview.join(' / ')}` : '');
}

// 填肉输入：这些 hunk 的完整 diffText（单个 hunk 超过 MEAT_HUNK_CHARS 会截断并标注）
function meatBlock(list) {
  return list.map(h => {
    const raw = String(h.diffText || '');
    const cut0 = raw.length > MEAT_HUNK_CHARS;
    const body = cut0
      ? raw.slice(0, MEAT_HUNK_CHARS) + `\n…（这段 diff 共 ${raw.length} 字符，以上为前 ${MEAT_HUNK_CHARS} 字符）`
      : raw;
    const block = `[HUNK_ID] ${h.id}\n[FILE] ${h.file}:${h.at || '?'}\n[HUNK_HEADER] ${normalizeHeader(h.header)}\n` +
      '```diff\n' + body + '\n```';
    const total = Number(h.truncated) || 0;
    return total > 0 ? `${block}\n…（此处改动共 ${total} 行，已截断）` : block;
  }).join('\n\n');
}

// 惰性 require：detector 间接依赖 explainer，journey 直接顶层 require 会形成多余耦合
function extractJson(content) {
  const { extractJson: ej } = require('./detector');
  return ej(content);
}

// ---- v2.15.36：模型/agent 输出的容错（两块，都只做「照抄已有内容」，不推断、不造数据） ----
//
// 背景（实测）：33 处改动的评审里，
//   ① 骨架那一次回答被 max_tokens 截断 → JSON 不完整 → 整条链路降级成「按代码顺序」，
//      33 个节点标题全部退回改动摘要 —— 可 order 明明就在那段文本里（前 20 个 id 都闭合了）；
//   ② 填肉那 12 条节点文案其实给了，但键名被改写成 "5cc0c136（src/app.js:12）" 之类，
//      旧代码只认严格相等的键 → 0/12，白花一次调用还把标题降级。
// 这两处都不该判死：能从文本里捞回来的就捞回来，捞不到再如实降级。

// 从（可能被截断的）文本里按出现顺序捡出属于 idSet 的 hunkId。
// 只认 idSet 里已有的 id：模型编造的、文件路径里的 8 位串都不会混进来。
function pickIds(text, idSet) {
  const s = String(text == null ? '' : text);
  const set = new Set([...(idSet || [])].map(String));
  if (!set.size) return { ids: [], all: false };
  const lower = new Map([...set].map(id => [id.toLowerCase(), id]));
  const out = [];
  const seen = new Set();
  const re = /([0-9a-f]{8})/gi;
  let m;
  while ((m = re.exec(s)) !== null) {
    const id = lower.get(m[1].toLowerCase());
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return { ids: out, all: out.length === set.size };
}

// 把「不合法但含 order 文本」的回答救回成可用顺序：返回 null 表示没什么可救的
function salvageOrder(raw, idSet) {
  const { ids, all } = pickIds(raw, idSet);
  if (!ids.length) return null;
  return { order: ids, complete: all, rescued: ids.length, total: (idSet || []).length };
}

// 节点键名的容错解析：严格键 → 去空白引号 → 值里的 id/hunkId 字段 → 键里抠 8 位 id（大小写不敏感）
function resolveHunkKey(rawKey, value, idSet) {
  const set = idSet instanceof Set ? idSet : new Set((idSet || []).map(String));
  const exact = (c) => (set.has(c) ? c : '');
  const cands = [String(rawKey == null ? '' : rawKey)];
  // 注意：这里的反引号写成 \x60 而不是字面量 —— tests/guards/g1-scope.js 的词法掩码不识别
  // 正则字面量，遇到字符类里的 ` 会误判成模板字符串开头，进而把括号计数搞错（实测踩到）。
  cands.push(String(rawKey == null ? '' : rawKey).trim().replace(/^[\s"'\x60]+|[\s"'\x60]+$/g, ''));
  if (value && typeof value === 'object') {
    for (const k of ['id', 'hunkId', 'hunk_id', 'hunk', 'key', 'hid']) {
      if (value[k] != null) cands.push(String(value[k]));
    }
  }
  for (const c of cands) { const hit = exact(c); if (hit) return hit; }
  // 键被改写（带路径/行号/说明）时，从里面抠出 8 位 id 再按大小写不敏感比对
  const lower = new Map([...set].map(id => [String(id).toLowerCase(), String(id)]));
  for (const c of cands) {
    const m = /([0-9a-f]{8})/i.exec(c);
    if (!m) continue;
    const hit = lower.get(m[1].toLowerCase());
    if (hit) return hit;
  }
  return '';
}

// 填肉回答 → 以 hunkId 为键的节点表。
// 兼容：nodes 是对象（键被改写 / 大小写不同）、nodes 是数组（[{id,t,why,m}]）、
// 整个回答直接就是 id→节点的对象。返回 matched/entries/sampleKeys 供日志如实说明。
function normalizeNodesPayload(parsed, batchIds) {
  const set = batchIds instanceof Set ? new Set([...batchIds].map(String)) : new Set((batchIds || []).map(String));
  const src = (parsed && typeof parsed === 'object' && parsed.nodes != null) ? parsed.nodes : parsed;
  const pairs = Array.isArray(src)
    ? src.map(v => ['', v])
    : (src && typeof src === 'object' ? Object.entries(src) : []);
  const nodes = {};
  const sampleKeys = [];
  for (const [k, v] of pairs) {
    if (!v || typeof v !== 'object') continue;
    if (sampleKeys.length < 3) {
      const inner = (v.id != null ? v.id : (v.hunkId != null ? v.hunkId : ''));
      sampleKeys.push(inner && inner !== k ? String(k) + '→' + String(inner) : String(k));
    }
    const id = k ? resolveHunkKey(k, v, set) : resolveHunkKey('', v, set);
    if (!id) continue;
    // 重复键最多贡献一处导语；后续空条目不能挤掉已收到的导语。
    if (nodes[id]?.why) continue;
    const why = v.why ?? v.reason;
    nodes[id] = {
      t: v.t != null ? v.t : (v.title != null ? v.title : (v.name != null ? v.name : '')),
      why: typeof why === 'string' ? why.trim() : '',
      m: v.m != null ? v.m : (v.module != null ? v.module : '')
    };
  }
  // 序数键兜底：键是 "0"/"1"/"node_1" 这种按位置编号、且条目数正好等于本批大小
  // → 模型显然按输入顺序逐个回，按位置对齐；只在**完全没有一条能对上**时才用。
  let positional = false;
  if (!Object.keys(nodes).length && pairs.length && pairs.length === set.size) {
    const looksOrdinal = pairs.every(([k], i) => /(^|[^0-9])(0|[1-9][0-9]*)($|[^0-9])/.test(String(k)) || String(k) === '');
    const order = [...set];
    if (looksOrdinal) {
      let okAll = true;
      const tmp = {};
      pairs.forEach(([, v], i) => {
        if (!v || typeof v !== 'object') { okAll = false; return; }
        const t = v.t != null ? v.t : (v.title != null ? v.title : (v.name != null ? v.name : ''));
        if (!t) { okAll = false; return; }
        // 序数仅用于救回展示标题；导语必须能对应到合法 id。
        tmp[order[i]] = { t, why: '', m: v.m != null ? v.m : (v.module != null ? v.module : '') };
      });
      if (okAll) { Object.assign(nodes, tmp); positional = true; }
    }
  }
  return { nodes, entries: pairs.length, matched: Object.keys(nodes).length, sampleKeys, positional };
}

// ---- 组件知识缓存：data/kb/<repoHash>/tech/<slug>.md（最小版：先落文件，下次生成时读回拼进提示词） ----
function slugOf(name) {
  return String(name == null ? '' : name).trim().toLowerCase()
    .replace(/[^0-9a-z\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'item';
}

function createJourney(deps) {
  const { artifacts, llm, agent, queue } = deps || {};

  // ---- 组件知识缓存：data/kb/<repoHash>/tech/<slug>.md ----
  // v2.14.0：**按仓库隔离**（与 loadKb 同口径的 repoHash）——团队模式下 A 仓库的组件描述
  // 不能喂给 B 仓库（既会串味，也可能把内部信息泄漏到别的评审里）。
  // 最小版语义：先落文件 → 下次同仓库生成时读回拼进骨架提示词「请沿用」。
  function repoSlot(repo) {
    const r = String(repo || '');
    if (!r) return '_shared';
    try {
      if (artifacts && typeof artifacts.repoHash === 'function') return String(artifacts.repoHash(r)) || '_shared';
    } catch (e) { /* 落到下面的兜底哈希 */ }
    // 与 storage/artifactStore.repoHash 同算法（非本地存储/上游未提供时口径一致）
    return crypto.createHash('sha1').update(path.resolve(r), 'utf8').digest('hex').slice(0, 12);
  }

  // 组件知识缓存目录（仓库维度）。返回 '' 表示缓存不可用（不影响生成本身）
  function techDir(repo) {
    try {
      let kbDir = '';
      if (artifacts && artifacts.kbDir) kbDir = String(artifacts.kbDir);
      else if (deps && typeof deps.getDataDir === 'function') kbDir = path.join(deps.getDataDir(), 'kb');
      if (!kbDir) return '';
      const d = path.join(kbDir, repoSlot(repo), 'tech');
      fs.mkdirSync(d, { recursive: true });
      return d;
    } catch (e) { return ''; }
  }

  // 读「本仓库」已缓存的组件描述（最多 20 篇）：拼进骨架提示词，让模型「沿用」而不是重新编
  async function readTechCache(repo) {
    const out = [];
    function add(file, text) {
      const name = /^name:\s*(.+)$/m.exec(text);
      const at = /^at:\s*(.+)$/m.exec(text);
      const body = text.split(/^---$/m).slice(2).join('---').trim();
      const slug = file.slice(0, -3);
      if (body) out.push({ slug, name: name ? name[1].trim() : slug, at: at ? at[1].trim() : '',
        short: body.split('\n')[0].trim().slice(0, 200) });
    }
    if (artifacts?.listTechNotes) {
      for (const { file, text } of await artifacts.listTechNotes(repoSlot(repo))) add(file, text);
    } else {
      const dir = techDir(repo);
      if (!dir) return [];
      try {
        for (const file of fs.readdirSync(dir)) {
          if (file.endsWith('.md') && out.length < 20) add(file, fs.readFileSync(path.join(dir, file), 'utf8'));
        }
      } catch (e) { /* silent-ok: 单机本地缓存无法读取时允许重新生成 */ return []; }
    }
    return out;
  }

  // 落盘本轮知识里的组件描述（同仓库同组件复用旧文件：不覆盖已缓存版本，只补缺）
  async function writeTechCache(repo, knowledge, meta) {
    const shared = !!artifacts?.addTechNote;
    const dir = shared ? null : techDir(repo);
    if (!shared && !dir) return 0;
    let n = 0;
    const at = (meta && meta.at) || new Date().toISOString();
    for (const k of Array.isArray(knowledge) ? knowledge : []) {
      if (!k || k.lv !== '组件' || !k.t) continue;
      const slug = slugOf(k.t);
      const body = [
        '---',
        'at: ' + at,
        'version: ' + JOURNEY_VERSION,
        'source: journey',
        'repo: ' + String(repo || ''),
        'name: ' + k.t,
        '---',
        (k.short || k.t),
        (k.arch && k.arch.length ? 'arch: ' + k.arch.join(' › ') : ''),
        (k.link ? 'link: ' + k.link : '')
      ].filter(Boolean).join('\n');
      if (shared) {
        if (await artifacts.addTechNote(repoSlot(repo), slug, body + '\n')) n++;
      } else {
        const file = path.join(dir, slug + '.md');
        try {
          if (fs.existsSync(file)) continue;
          fs.writeFileSync(file, body + '\n', 'utf8');
          n++;
        } catch (e) { /* silent-ok: 单机缓存单篇失败不影响已生成的旅程 */ }
      }
    }
    return n;
  }

// 清单（0 成本）：与说明/检查同口径取 hunk（ref 安全校验 + 同一套过滤规则）
  function collectHunks(payload, ctx) {
    for (const ref of [payload.base, payload.target]) {
      if (!isSafeRef(payload.repo, ref)) throw new Error('分支不存在或 ref 不合法：' + ref);
    }
    let files = decorateHunks(parseUnifiedDiff(runGit(payload.repo, ['diff', `${payload.base}...${payload.target}`])));
    const outsideIds = payload.stage === 'missing' ? new Set(files.flatMap(f => f.hunks.map(h => h.id))) : null;
    if (payload.paths && payload.paths.length) files = files.filter(f => payload.paths.includes(f.path));
    // 过滤口径与生成说明一致：被过滤掉的文件不产生节点（分母 = 过滤后）
    if (payload.skipNonCode || (payload.skipDirs && payload.skipDirs.length)) {
      const fr = filterFiles(files, payload);
      files = fr.files;
      if (fr.skipped.length && ctx && typeof ctx.report === 'function') ctx.report(skipNote(fr.skipped));
    }
    const skipped = files.filter(f => !(f.hunks || []).length);
    if (skipped.length && ctx && typeof ctx.report === 'function') {
      ctx.report(`跳过 ${skipped.length} 个二进制/纯模式变更文件（无可走读的代码改动）`);
    }
    files = files.filter(f => (f.hunks || []).length);
    if (payload.hunkIds && payload.hunkIds.length) {
      const want = new Set(payload.hunkIds);
      files = files.map(f => Object.assign({}, f, { hunks: f.hunks.filter(h => want.has(h.id)) }))
        .filter(f => f.hunks.length);
    }
    const out = [];
    for (const f of files) {
      for (const h of f.hunks) {
        out.push({
          id: h.id,
          file: f.path,
          // v2.30.1：带上 diffText，定位到**第一个真正改动的行**而不是 hunk 起始行
          at: hunkAt(h.header, h.diffText),
          header: h.header,
          diffText: h.diffText || '',
          lines: h.lines || [],
          truncated: Number(h.truncated) || 0,
          k: classifyKind(f.path, h)
        });
      }
    }
    if (outsideIds) {
      for (const h of out) outsideIds.delete(h.id);
      out.outsideIds = outsideIds;
    }
    out.skippedCount = skipped.length;
    return out;
  }

  function modelReady() {
    try { if (!llm || typeof llm.resolveLLM !== 'function') return { ok: false, label: '' }; }
    catch (e) { return { ok: false, label: '' }; }
    try {
      const r = llm.resolveLLM();
      return { ok: !!r, label: (r && r.model) || '' };
    } catch (e) { return { ok: false, label: '' }; }
  }

  function agentReady(payload) {
    return !!(payload.agentCfg?.enabled && typeof agent?.agentExplain === 'function');
  }

  // v2.25 / v2.32：agent 到底该在哪个目录里读代码。
  // runHandler 会先调 prepareAgentWorkspace 把「本次对比的 target 提交」备好 ——
  // 一致就直接给用户工作区，不一致就建临时检出 —— 路径写在 payload.agentRepo，这里优先用它。
  // v2.32 之前这里只对 MR 生效（本地仓库评审不准备检出），于是 agent 读的是用户当前工作区
  // （可能是别的分支），Grep 出来的事实与用户眼前的 diff 不是同一版本。
  function agentRepoOf(payload) {
    const override = payload && payload.agentRepo ? String(payload.agentRepo) : '';
    return override || String((payload && payload.repo) || '');
  }

  // 交给 exploreNote 的三件事（工作区在哪、对比的是哪个 ref、平台有没有真的对齐成功）。
  // agentAligned 由 runHandler 写：true=已对齐（工作区本身就一致 / 已建临时检出），
  // false=想对齐但没成功（只读仓库、磁盘、权限…），undefined=这次没走 agent 对齐流程。
  function exploreEnv(payload) {
    const p = payload || {};
    const aligned = p.agentAligned === true ? true : (p.agentAligned === false ? false : null);
    return { dir: agentRepoOf(p), ref: p.target || p.base || 'HEAD', aligned };
  }
  // 三处 system 提示词各自带上「你的工作区就是 target，可以放心查证」
  const skeletonSystem = (payload) => systemOf(SKELETON_SYSTEM_BASE, exploreEnv(payload));
  const meatSystem = (payload) => systemOf(MEAT_SYSTEM_BASE, exploreEnv(payload));
  const patchSystem = (payload) => systemOf(PATCH_SYSTEM_BASE, exploreEnv(payload));

  // 一次结构化 JSON 调用：本地 agent 优先（能深读仓库），失败/未开启退回模型直连。
  // raw 一并带出：失败时要靠它区分「JSON 被截断」与「根本不是 JSON」，并且要能说明开头内容。
  async function askJson(request) {
    const payload = request.payload;
    const { system, user, filePath } = request;
    if (agentReady(payload)) {
      // v2.32：**给工具**。工作区已由 prepareAgentWorkspace 对齐到本次对比的 target 提交
      // （见 runHandler），所以 agent 读到的就是用户眼前这份代码 —— 工具是安全的，也是必要的：
      // why / evidence 这些字段本来就该有真实代码依据。
      // 历史：v2.31.3 在这里写死 noTools:true 来绕开「工作区可能是别的分支」这个根因，
      // 结果旅程从 13~31 轮 / 180s 超时变成 1 轮 / 5s，但代价是**丧失事实能力**——
      // 模型只能拿 diff 片段编「为什么改这里」。根因修掉后这条绕法必须撤掉。
      const r = await agent.agentExplain({
        kind: 'journey', repoPath: agentRepoOf(payload), filePath: filePath || '', header: '', diffText: user, question: system
      }, payload.agentCfg);
      const answer = String(r?.answer || '');
      return { json: extractJson(answer), via: 'agent', model: r?.agent || r?.model || 'agent', raw: answer };
    }
    const messages = [{ role: 'system', content: system }, { role: 'user', content: user }];
    const raw = payload.modelCfg ? await llm.llmChatWith(payload.modelCfg, messages) : await llm.llmChat(messages);
    const content = String(raw == null ? '' : raw);
    return { json: extractJson(content), via: 'model', model: (payload.modelCfg && payload.modelCfg.model) || modelReady().label || 'model', raw: content };
  }

  // ---- 敏感串脱敏（note / 进度日志会直接展示给用户，绝不能带出 API Key） ----
  // 从当前配置里收集需要抹掉的串（读不到配置就只做样式兜底，绝不因此抛错）
  function secretsOf() {
    const out = new Set();
    const push = (v) => {
      const s = String(v == null ? '' : v).trim();
      if (s.length >= 6) out.add(s);
    };
    try {
      if (llm && typeof llm.loadSettings === 'function') {
        const st = llm.loadSettings() || {};
        push(st.apiKey);
        push(st.key);
        push(st.token);
        for (const k of ['reviewModels', 'models', 'reviewAgents', 'agents']) {
          for (const it of (Array.isArray(st[k]) ? st[k] : [])) {
            if (it && typeof it === 'object') { push(it.apiKey); push(it.key); push(it.token); }
          }
        }
      }
    } catch (e) { /* 读不到配置就只做样式掩码 */ }
    try {
      if (llm && typeof llm.resolveLLM === 'function') {
        const r = llm.resolveLLM() || {};
        push(r.apiKey); push(r.key); push(r.token);
      }
    } catch (e) { /* 未配置模型时会抛，忽略 */ }
    return [...out];
  }

  function redact(text) {
    let s = String(text == null ? '' : text);
    for (const sec of secretsOf()) s = s.split(sec).join('***');
    return s
      .replace(/sk-[A-Za-z0-9_\-]{6,}/g, '***')
      .replace(/(Bearer\s+)[A-Za-z0-9._\-]{6,}/gi, '$1***')
      .replace(/((?:api[_-]?key|apiKey|token|secret)\s*[:=]\s*)["']?[^\s，。；)）"']{6,}["']?/gi, '$1***');
  }

  // 进度日志/note 里的「一句原因」：脱敏 + 截断（异常信息也可能带出 Key）
  function reasonText(msg) {
    return cut(redact(msg), NOTE_REASON_MAX);
  }

  // 一次模型输出为什么不能用：给 note 用的一句话（已脱敏、长度受控）
  function jsonReason(raw) {
    const s = redact(raw).trim();
    if (!s) return '模型返回了空内容';
    const scan = scanQuotedIds(s);
    const closedTail = s[s.length - 1] === '}' || s[s.length - 1] === ']';
    if (scan.total > 0 && !closedTail) {
      return `模型输出疑似被截断（${scan.total} 个 id 只闭合到第 ${scan.closed} 个）`;
    }
    return `模型输出不是合法 JSON（开头：${cut(s, NOTE_RAW_MAX)}）`;
  }

  // 确定性降级：order 按「文件路径 + 行号」，t 用 header 提炼，m 用一级目录，knowledge 空
  // meta 可带 { mode, model, note, batches }：**模型参与过但失败**时 mode 必须是 model/agent，
  // 只有「压根没配模型也没 agent」才写 rule —— 来源标注不许说谎（INV-7）。
  function degrade(hunks, meta, ctx, reason) {
    const m = meta && typeof meta === 'object' ? meta : {};
    const sorted = sortByPath(hunks);
    const rawNodes = {};
    for (const h of sorted) {
      rawNodes[h.id] = { t: headerSummary(h, (h.lines || []).length), why: '', m: moduleOf(h.file) };
    }
    const modules = [];
    for (const h of sorted) {
      const n = moduleOf(h.file);
      if (!modules.some(m2 => m2.n === n)) {
        const count = sorted.filter(x => moduleOf(x.file) === n).length;
        modules.push({ n, summary: `${n}：本次改动涉及 ${count} 处代码，已按文件与行号顺序排列。` });
      }
    }
    if (ctx && typeof ctx.report === 'function') {
      ctx.report(reason === 'order-by-path'
        ? '逻辑顺序生成失败：本次按「文件路径 + 行号」排序（顺序仍完整，可手动拖动调整）'
        : '未检测到可用模型/本地 agent：按「文件路径 + 行号」生成代码顺序（逻辑顺序降级）');
    }
    const usedModel = m.mode === 'model' || m.mode === 'agent';
    const j = normalizeJourney({ order: sorted.map(h => h.id), nodes: rawNodes, edges: {}, modules, knowledge: [] },
      hunks, {
        // rule = 本次没有任何模型/agent 参与；模型参与过（哪怕失败）就如实写它参与过
        mode: usedModel ? m.mode : 'rule',
        model: usedModel ? cut(m.model, 80) : '',
        degraded: reason || 'no-llm',
        at: m.at,
        note: usedModel ? m.note : '',
        batches: usedModel ? m.batches : { total: 0, ok: 0, failed: 0 }
      });
    j.stats.patched = 0; // 降级路径的节点是服务端自己生成的，不算「模型漏了」
    return j;
  }

  // ② 骨架：一次调用拿 order + modules + knowledge
  async function buildSkeleton(hunks, payload, ctx, cacheDocs) {
    const cacheBlock = cacheDocs.length
      ? '\n\n【已有组件描述（上次生成时写入缓存，请沿用其口径，不要改写）】\n' +
        cacheDocs.map(d => `- ${d.name}：${d.short}`).join('\n')
      : '';
    const user = [
      `共 ${hunks.length} 处改动（hunkId 唯一，必须全部出现在 order 里）：`,
      hunks.map(skeletonLine).join('\n'),
      '',
      SKELETON_RULES,
      '',
      cacheBlock,
      SKELETON_SHAPE
    ].filter(Boolean).join('\n');
    const r = await askJson({ system: skeletonSystem(payload), user, payload, ctx });
    // 解析失败时把原因一并带出（旧版这里什么都不说，任务日志里只剩一句「逻辑顺序生成失败」）
    const bad = !r.json || typeof r.json !== 'object' || !Array.isArray(r.json.order);
    if (bad) {
      // v2.15.36：先试着从文本里把 order 救回来。被 max_tokens 截断的回答里，
      // 前半段 id 通常是完整的 —— 救回来就能保住「模型给的逻辑顺序」，标题也不至于全丢。
      const sv = salvageOrder(r.raw, hunks.map(h => h.id));
      if (sv) {
        return Object.assign({}, r, {
          json: { order: sv.order, modules: [], knowledge: [] },
          note: clampNote('骨架回答不是合法 JSON（' + jsonReason(r.raw) + '），' +
            '已从文本里救回 ' + sv.rescued + '/' + sv.total + ' 步顺序' +
            (sv.complete ? '' : '，其余按「文件路径 + 行号」补到末尾')),
          batches: { total: 1, ok: 1, failed: 0 },
          degraded: sv.complete ? null : 'partial-order',
          salvaged: sv
        });
      }
    }
    return Object.assign({}, r, {
      note: bad ? jsonReason(r.raw) : '',
      batches: bad ? { total: 1, ok: 0, failed: 1 } : { total: 1, ok: 1, failed: 0 },
      degraded: null
    });
  }

  function orderSkeleton(hunks, payload, ctx, cacheDocs) {
    const limit = skeletonBatchLimit();
    return hunks.length > limit
      ? buildSkeletonBatched(hunks, payload, ctx, cacheDocs, limit)
      : buildSkeleton(hunks, payload, ctx, cacheDocs);
  }

  // ②-2 骨架分批（改动数 > 阈值）：先排文件、再排文件内。
  // 为什么这样拆：一次把 169 个 id 交给模型，输出必然超 max_tokens 或漏 id（→ 必然降级，
  // 重试是同一个必然失败的调用）；而「文件数量级」的输出（几十行路径）永远塞得下。
  // 失败只影响该批（该批按路径顺序），并在 stats.note 里如实写明原因。
  async function buildSkeletonBatched(hunks, payload, ctx, cacheDocs, limit, filesOnly = false) {
    const per = Math.max(1, Math.floor(limit) || SKELETON_BATCH);
    const groups = groupByFile(hunks);
    const notes = [];
    let via = agentReady(payload) ? 'agent' : 'model';
    let modelName = '';
    let batchesTotal = 0;
    let batchesOk = 0;
    let batchesFailed = 0;
    // v2.24（§5.2）：记下**哪些批**失败了（hunkId 列表），不只是失败数量。
    // 没有这个，「只重试失败批次」只能重跑全部批次 —— 等于把成功的批也白跑一遍。
    const failedBatches = [];
    const cacheBlock = cacheDocs.length
      ? '\n\n【已有组件描述（上次生成时写入缓存，请沿用其口径，不要改写）】\n' +
        cacheDocs.map(d => `- ${d.name}：${d.short}`).join('\n')
      : '';
    if (ctx) ctx.report(`改动较多（${hunks.length} 处 / ${groups.length} 个文件，超过单次 ${per} 处的上限）：` +
      '骨架改为分批 —— 先排文件顺序，再按批排文件内顺序');

    // ---- 阶段一：文件级顺序（输出规模只有文件数量级） ----
    // 只有 1 个文件时这一步排不出新东西，但仍然值得调用：modules / knowledge 只能在这一步拿到
    let fileOrder = groups.map(g => g.file);
    let modules = [];
    let knowledge = [];
    if (groups.length) {
      batchesTotal++;
      const user = [
        `本次改动涉及 ${groups.length} 个文件、共 ${hunks.length} 处改动。请只对这 ${groups.length} 个文件排阅读顺序：`,
        groups.map((g) => {
          const first = g.hunks[0] || {};
          return `[FILE] ${g.file}  ${g.hunks.length} 处改动  首处：${headerSummary(first, (first.lines || []).length)}`;
        }).join('\n'),
        '',
        SKELETON_FILE_RULES,
        '',
        cacheBlock,
        SKELETON_FILE_SHAPE
      ].filter(Boolean).join('\n');
      let r = null;
      let stage1Ok = false;
      let failReason = '';
      try {
        r = await askJson({ system: skeletonSystem(payload), user, payload, ctx });
      } catch (e) {
        failReason = `调用失败（${reasonText(e.message)}）`;
        r = null;
      }
      if (r) {
        via = r.via || via;
        modelName = r.model || modelName;
        const parsed = r.json;
        const wanted = new Set(fileOrder);
        const got = [];
        const seen = new Set();
        for (const rawPath of (parsed && Array.isArray(parsed.files) ? parsed.files : [])) {
          const p = String(rawPath == null ? '' : rawPath).trim().replace(/^\.\//, '');
          const hit = wanted.has(p) ? p : (wanted.has(p.replace(/\\/g, '/')) ? p.replace(/\\/g, '/') : '');
          if (!hit || seen.has(hit)) continue;
          got.push(hit); seen.add(hit);
        }
        if (got.length) {
          const missed = fileOrder.filter(f => !seen.has(f));
          for (const f of missed) got.push(f);      // 模型漏的文件按原顺序补到末尾
          fileOrder = got;
          stage1Ok = true;
          modules = Array.isArray(parsed.modules) ? parsed.modules : [];
          knowledge = Array.isArray(parsed.knowledge) ? parsed.knowledge : [];
          if (missed.length && ctx) {
            ctx.report(`  ① 文件级顺序：模型给了 ${got.length - missed.length}/${groups.length} 个文件，` +
              `漏的 ${missed.length} 个按代码顺序补到末尾`);
          }
        } else {
          failReason = parsed
            ? `模型返回的 files 里没有一个能对上的文件路径（给了 ${Array.isArray(parsed.files) ? parsed.files.length : 0} 个）`
            : jsonReason(r.raw);
        }
      }
      if (stage1Ok) {
        batchesOk++;
      } else {
        batchesFailed++;
        notes.push(`文件级排序失败（${failReason || '模型输出不可用'}），文件按代码顺序`);
        if (ctx) ctx.report(`  ⚠ 骨架分批：文件级排序失败（${failReason || '模型输出不可用'}），文件按代码顺序`);
      }
    }

    // ---- 阶段二：按「文件顺序」组批，逐批只排批内顺序 ----
    const orderedInput = [];
    const byFile = new Map(groups.map(g => [g.file, g]));
    for (const f of fileOrder) {
      const g = byFile.get(f);
      if (g) for (const h of g.hunks) orderedInput.push(h);
    }
    const fileOrderFailed = batchesFailed > 0;
    if (filesOnly) return {
      json: { order: orderedInput.map(h => h.id), modules, knowledge }, via, model: modelName,
      fileOrderFailed, note: notes.join('；'), degraded: fileOrderFailed ? 'partial-order' : null,
      batches: { total: batchesTotal, ok: batchesOk, failed: batchesFailed }
    };
    const plans = planInnerBatches(orderedInput, per);
    const finalOrder = [];
    let innerOk = 0;
    let innerFailed = 0;
    let firstFailReason = '';
    let canceled = false;
    for (let bi = 0; bi < plans.length; bi++) {
      const batch = plans[bi];
      const batchIds = new Set(batch.map(h => h.id));
      if (ctx && typeof ctx.isCanceled === 'function' && ctx.isCanceled()) {
        const left = plans.length - bi;
        batchesTotal += left;
        batchesFailed += left;
        innerFailed += left;
        canceled = true;
        notes.push(`已取消：${left} 批未排，这些批按代码顺序`);
        if (ctx) ctx.report(`已取消：骨架剩余 ${left} 批未处理（这些批按代码顺序）`);
        for (let k = bi; k < plans.length; k++) {
          failedBatches.push({ index: k + 1, hunks: plans[k].map(h => h.id), reason: 'canceled' });
          for (const h of sortByPath(plans[k])) finalOrder.push(h.id);
        }
        break;
      }
      batchesTotal++;
      const user = [
        `本批 ${batch.length} 处改动（只排本批内部的阅读顺序）：`,
        batch.map(skeletonLine).join('\n'),
        '',
        SKELETON_BATCH_RULES,
        '',
        SKELETON_BATCH_SHAPE
      ].filter(Boolean).join('\n');
      let r = null;
      let batchErr = '';
      try {
        r = await askJson({ system: skeletonSystem(payload), user, payload, ctx });
      } catch (e) {
        r = null;
        batchErr = reasonText(e.message);
      }
      // v2.15.37：该批拿不出可用 order 时重试一次（填肉早就有这条，骨架没有）。
      // 实测（starrocks）模型偶尔会回一段"我在工作区里搜不到这些代码"的解释而非 JSON ——
      // 加一句更硬的约束再问一次，多数情况能拿回本批顺序，避免整批退回代码顺序。
      const batchOrderOf = (rr) => {
        const p = rr && rr.json;
        if (!p || !Array.isArray(p.order)) return [];
        const seen2 = new Set();
        const got = [];
        for (const rawId of p.order) {
          const id = String(rawId);
          if (!batchIds.has(id) || seen2.has(id)) continue;
          got.push(id); seen2.add(id);
        }
        return got;
      };
      if (batchOrderOf(r).length < batch.length && !(ctx && ctx.isCanceled && ctx.isCanceled())) {
        try {
          const r2 = await askJson({
            system: skeletonSystem(payload),
            user: user + '\n\n注意：只输出 JSON，形如 ' + SKELETON_BATCH_SHAPE.split('\n').pop() +
              '。order 必须包含上面每一个 hunkId（共 ' + batch.length + ' 个），不要输出任何解释文字。' +
              '（可以查证代码，但查完请直接给 JSON，不要把探索过程写进回答。）',
            payload, ctx
          });
          if (batchOrderOf(r2).length > batchOrderOf(r).length) { r = r2; batchErr = ''; }
        } catch (e) { /* 重试失败保留首轮结果 */ }
      }
      if (r) {
        via = r.via || via;
        modelName = r.model || modelName;
      }
      const parsed = r && r.json;
      let okIds = [];
      let failReason = '';
      if (!r) {
        failReason = `调用失败（${batchErr || '未知错误'}）`;
      } else if (!parsed || !Array.isArray(parsed.order)) {
        // v2.15.36：同上，先从文本里救回本批的顺序，再判这批失败
        const sv = salvageOrder(r.raw, batch.map(h => h.id));
        if (sv) {
          okIds = sv.order;
          if (!sv.complete) failReason = '顺序被截断，已救回 ' + sv.rescued + '/' + sv.total + ' 步（其余按代码顺序补到批末）';
        } else {
          failReason = jsonReason(r.raw);
        }
      } else {
        const seen = new Set();
        for (const rawId of parsed.order) {
          const id = String(rawId);
          if (!batchIds.has(id) || seen.has(id)) continue;
          okIds.push(id); seen.add(id);
        }
        if (!okIds.length) {
          failReason = `模型返回的 order 里没有一个能对上的 id（给了 ${parsed.order.length} 个，全部非法）`;
        }
      }
      if (!okIds.length) {
        batchesFailed++;
        innerFailed++;
        if (!firstFailReason) firstFailReason = failReason;
        failedBatches.push({ index: bi + 1, hunks: batch.map(h => String(h.id)), reason: failReason });
        if (ctx) ctx.report(`  ⚠ 骨架分批：第 ${bi + 1}/${plans.length} 批失败（${failReason}），该批按代码顺序`);
        for (const h of sortByPath(batch)) finalOrder.push(h.id);
        continue;
      }
      batchesOk++;
      innerOk++;
      const got = new Set(okIds);
      for (const id of okIds) finalOrder.push(id);
      const missed = sortByPath(batch.filter(h => !got.has(h.id)));
      if (missed.length) failedBatches.push({ index: bi + 1, hunks: missed.map(h => h.id), reason: 'missing-ids' });
      for (const h of missed) finalOrder.push(h.id);   // 缺的按「文件路径 + 行号」补到该批末尾
      if (missed.length && ctx) ctx.report(`  ② 骨架第 ${bi + 1}/${plans.length} 批：模型漏了 ${missed.length} 个 id，已按代码顺序补到该批末尾`);
      // 阶段二若也给了 modules/knowledge 则合并（阶段一优先，去重交给 normalize）
      if (Array.isArray(parsed.modules)) modules = modules.concat(parsed.modules);
      if (Array.isArray(parsed.knowledge)) knowledge = knowledge.concat(parsed.knowledge);
    }

    // 取消时上面已经写清「剩余批按代码顺序」，不要再叠一句「N 批全失败（模型输出不可用）」
    if (innerFailed > 0 && !canceled) {
      const why = firstFailReason || '模型输出不可用';
      notes.push(innerFailed >= plans.length
        ? `${plans.length} 批全失败，原因：${why}，已按代码顺序`
        : `${plans.length} 批里 ${innerFailed} 批失败，原因：${why}，这些批按代码顺序`);
    }

    // 全失败 → order-by-path（连文件内顺序都没排出来）；部分失败 → partial-order
    let degraded = null;
    if (notes.length) {
      degraded = (plans.length > 0 && innerOk === 0) ? 'order-by-path' : 'partial-order';
    }
    const note = notes.length ? clampNote('骨架分批：' + notes.join('；')) : '';
    if (ctx) {
      ctx.report(`② 骨架分批完成：${batchesTotal} 次调用（成功 ${batchesOk}、失败 ${batchesFailed}）、` +
        `${fileOrder.length} 个文件、${finalOrder.length} 处改动已排序` +
        (degraded ? `；本次降级：${degraded}` : ''));
    }
    return {
      json: { order: finalOrder, modules, knowledge },
      via,
      model: modelName || (via === 'agent' ? 'agent' : (modelReady().label || 'model')),
      raw: '',
      note,
      batches: { total: batchesTotal, ok: batchesOk, failed: batchesFailed },
      // v2.24：失败批明细（hunkId + 原因），供「只重试失败批次」精确定位
      failedBatches, fileOrderFailed,
      degraded
    };
  }

  // ③ 填肉：按「处数 + 字符预算」组批（v2.15.38）；edges 只对 gapInfo().need===true 的相邻对索要
  // v2.30.3：modules 参数 = 骨架模块（主链路传 sk.modules、局部重试传 prev.modules）。
  // **必须每批都下发清单**：填肉是分批调的（BATCH_SIZE=6，65 处 → 11 批），
  // 不下发的话每批各自起名，11 套命名互不相认，对齐器再强也救不回来。
  async function buildMeat(ordered, pairs, payload, ctx, modules) {
    const nodes = {};
    const edges = {};
    let agentName = '';
    let got = 0;
    const modNames = moduleNamesOf(modules);
    const plans = planMeatBatches(ordered, BATCH_SIZE, meatBatchChars());
    const total = Math.max(1, plans.length);
    for (let bi = 0; bi < total; bi++) {
      if (ctx && typeof ctx.isCanceled === 'function' && ctx.isCanceled()) {
        ctx.report(`已取消：剩余 ${total - bi} 批未处理（已产出的节点仍会保存）`);
        break;
      }
      const batch = plans[bi];
      if (!batch || !batch.length) break;
      const batchIds = new Set(batch.map(h => h.id));
      const batchPairs = pairs.filter(p => batchIds.has(p.cur.id));
      const pairBlock = batchPairs.length ? [
        '',
        '【跳过说明】只对下面这些相邻节点输出 edges（说明从前一节点跳到本节点时被跳过的逻辑）：',
        ...batchPairs.map(p => `- 本节点 ${p.cur.id}（${p.cur.file}:${p.cur.at || '?'}）的前一节点是 ${p.prev.id}` +
          `（${p.prev.file}:${p.prev.at || '?'}）；` +
          (p.gap.crossFile
            ? `跨文件（从 ${p.prev.file} 换到 ${p.cur.file}）。`
            : `同一文件，行号间隔 ${p.gap.lineGap} 行（这段没有改动）。`))
      ].join('\n') : '';
      const user = [
        `本批 ${batch.length} 处改动（每处都要有 nodes 条目，一个都不能漏）：`,
        meatBlock(batch),
        '',
        // v2.30.3 根因修复：骨架的模块名清单必须随提示词下发。
        // 实测（starrocks 65 处）：模型给了 6 个语义模块名，但填肉一次都没看到它们，
        // 只能自己编 → 53/65 个节点对不上，最终按目录兜底成 fe/be（用户看到零信息量文案）。
        modNames.length
          ? `【可用模块名】m 只能用这些之一（原文照抄，不要改写、不要新造）：${modNames.join('、')}`
          : '【本次没有可用模块名】m 给空字符串 ""，不要自己编模块名。',
        '',
        MEAT_RULES,
        pairBlock,
        '',
        MEAT_SHAPE
      ].filter(Boolean).join('\n');
      let r = null;
      try {
        r = await askJson({ system: meatSystem(payload), user, payload, ctx });
      } catch (e) {
        if (ctx) ctx.report(`  ⚠ 第 ${bi + 1}/${total} 批生成失败（${reasonText(e.message)}），该批回退为 header 摘要`);
        continue;
      }
      let parsed = r.json;
      // v2.15.36：键名容错 —— 模型常把 hunkId 改写成 "5cc0c136（src/app.js:12）" 或改用数组，
      // 旧代码只认严格相等的键 → 明明给了文案也判 0/12。这里统一归一化后再计数。
      const nodesOf = (p) => normalizeNodesPayload(p, batchIds);
      const countNodes = (p) => nodesOf(p).matched;
      if (!parsed || countNodes(parsed) < batch.length) {
        try {
          const r2 = await askJson({
            system: meatSystem(payload),
            user: user + '\n\n注意：上一次输出不是合法 JSON 或漏了部分 hunkId。请只输出一个 JSON 对象，本批每个 hunkId 都必须出现在 nodes 里，不要输出其他文字。',
            payload, ctx
          });
          if (r2 && r2.json && countNodes(r2.json) >= countNodes(parsed)) { parsed = r2.json; r = r2; }
        } catch (e) { /* 重试失败保留首轮结果 */ }
      }
      agentName = agentName || (r && r.model) || '';
      const norm = nodesOf(parsed);
      Object.assign(nodes, norm.nodes);
      const n = nodeTextCoverage(batchIds, norm.nodes).covered;
      for (const [id, text] of Object.entries((parsed && parsed.edges) || {})) {
        if (!batchIds.has(id)) {
          // edges 的键也可能被改写（和 nodes 同样的问题）
          const fixed = resolveHunkKey(id, null, batchIds);
          if (fixed) edges[fixed] = text;
          continue;
        }
        edges[id] = text;
      }
      got += n;
      if (norm.positional) {
        ctx.report(`  · 填肉 第 ${bi + 1}/${total} 批：键名是序数，已按本批顺序对齐 ${norm.matched} 个标题`);
      }
      if (ctx) {
        if (n) ctx.report(`  ③ 填肉 第 ${bi + 1}/${total} 批：导语 ${n}/${batch.length} 处`);
        else {
          // v2.15.28：0 处必须说清为什么 —— 原来只有一句笼统的「逐处导语全部缺失」，
          // 用户和我们都被引到「模型没给」上，其实是解析失败（agent 回答混着工具轨迹里的花括号）。
          // v2.15.36：再把「模型到底给了哪些键」带出来，下次不用猜「键名被改写」改成了什么。
          const keys = (norm.sampleKeys || []).filter(Boolean).slice(0, 3).join('、');
          const why = !parsed
            ? '模型输出不是合法 JSON：' + cut(redact(r && r.raw || ''), 60)
            : norm.matched ? '已返回节点，但缺少与本批 id 对应的非空导语'
            : ('模型给了 ' + norm.entries + ' 条 nodes，但没有一条能对上本批的 hunkId' +
              (keys ? '（它用的键是：' + keys + '…）' : '（nodes 为空）'));
          ctx.report(`  ⚠ 填肉 第 ${bi + 1}/${total} 批：0/${batch.length} 处（${why}）`);
        }
      }
    }
    return { nodes, edges, got, agentName };
  }

  // ②-b 补料（最多 1 次）：骨架只排了顺序、没给知识点/模块时，单独补一次。
  // 只补料：不碰 order、不写节点文案（重排会让用户的人工顺序与阅读进度失效）。
  // 返回 { knowledge, modules } = 已合并好的最终值；失败返回 { error }（调用方只报一句，不让任务失败）。
  async function buildKnowledgePatch(journey, hunks, payload, ctx, repairModules) {
    const needKnowledge = journey.knowledge.length === 0;
    // 允许的模块名 = 节点里真实出现过的 m：补进来的 modules 只要能对上就会保留，
    // 对不上会被 normalizeModules 过滤（这条不放宽，否则等于凭空造模块）。
    const modNames = [];
    for (const node of Object.values(journey.nodes || {})) {
      const s = String((node && node.m) || '').trim();
      if (s && s !== '未归类' && !modNames.includes(s)) modNames.push(s);
    }
    const list = hunks.slice(0, PATCH_HUNK_MAX);
    const fileCount = new Set(hunks.map(h => h.file)).size;
    const user = [
      `本次改动共 ${hunks.length} 处、${fileCount} 个文件。请只补「基础知识」${modNames.length ? '与模块划分' : ''}：`,
      list.map(skeletonLine).join('\n'),
      hunks.length > list.length
        ? `…（其余 ${hunks.length - list.length} 处改动未列出，模块划分可按文件路径与首处的说明推断）`
        : '',
      '',
      repairModules === true
        ? `已有节点模块名：${modNames.join('、') || '尚无归属'}。按改动给出模块名和归属。`
        : modNames.length
        ? `【可用模块名】modules.n 只能用这些之一：${modNames.join('、')}`
        : '【本次没有可用模块名】modules 给空数组，只输出 knowledge',
      needKnowledge
        ? (repairModules === false ? '【缺什么】仅补基础知识，modules 给空数组。' : '【缺什么】knowledge 现在是空的，必须给 3~4 条；模块也还是空的，一并给出。')
        : `【缺什么】knowledge 已经有 ${journey.knowledge.length} 条，这次只补模块划分：knowledge 给空数组。`,
      '',
      repairModules === true ? patchRules('n 按代码语义命名') : PATCH_RULES,
      repairModules === true
        ? '本次修复模块：可以按上述改动补充语义模块名。每个模块用 hunks 列出属于它的 hunkId；保留已有的正常归属。'
        : repairModules === false ? '本次仅缺知识点，modules 返回空数组。' : '',
      '',
      PATCH_SHAPE
    ].filter(Boolean).join('\n');
    const r = await askJson({ system: patchSystem(payload), user, payload, ctx });
    const parsed = r.json;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { error: jsonReason(r.raw) };
    }
    // 容错：模型/agent 有时把单个条目当对象给（而不是数组），包一层再用，不为这种小事白丢内容
    const asList = v => (Array.isArray(v) ? v : (v && typeof v === 'object' ? [v] : []));
    return {
      knowledge: mergeKnowledge(journey.knowledge, asList(parsed.knowledge), (hunks || []).map(h => h && h.file)),
      via: r.via,
      groups: asList(parsed.modules),
      modules: normalizeModules(
        (journey.modules || []).concat(asList(parsed.modules)),
        journey.nodes
      )
    };
  }

  // ===== v2.24（§5.2 / §8.4）：局部重试 + 落盘（含人工顺序历史） =====

  /**
   * 落盘：重新 load 最新 store，只改 journey 字段。
   * 人工顺序规则（§8.4）：
   *   - 未要求覆盖 → 保留 store 里的 manual（含它的 history）
   *   - 要求覆盖   → 把旧的 manual 推进 history（这样「恢复上一次人工顺序」还能用）
   */
  async function saveJourney(journey, opts) {
    const o = opts || {};
    const key = o.key || (journey && journey.stats && journey.stats._key) || '';
    // 空 key 直接抛：静默存到空 key 下 = 产物写成功但谁都读不到
    // （实测踩过：漏传 key 后进度显示「已保存」，GET /api/journey 却读回 order=0）
    // 只校验「非空」——格式（16 位 hex）由 API 层把关，单测会用可读的假 key，
    // 在这里卡格式会把单测全打死（实测 18 条变红）。
    if (!String(key).trim()) {
      throw new Error('走读旅程落盘失败：缺少 key —— 这是内部错误，请重新生成');
    }
    const fresh = ensureStoreShape((await artifacts.loadReview(key)) || {
      repo: o.repo || '', base: o.base || null, target: o.target || null,
      hunks: {}, contexts: {}, threads: {}, md: '', meta: null
    });
    const oldJourney = fresh.journey || {};
    // 人工顺序和历史以保存时读到的版本为准，包含分类补跑期间做的人工调整或恢复。
    delete journey.manual;
    const history = oldJourney.manualHistory;
    if (oldJourney.manual && o.overwriteManual) {
      // 覆盖：旧的人工顺序进 history（只留最近 5 份，防产物膨胀）
      const hist = Array.isArray(history) ? history.slice(0, 4) : [];
      hist.unshift({ ...oldJourney.manual, order: Array.isArray(oldJourney.manual.order) ? oldJourney.manual.order.slice() : [] });
      journey.manualHistory = hist;
    } else {
      if (oldJourney.manual) journey.manual = oldJourney.manual;
      if (history) journey.manualHistory = Array.isArray(history) ? history.slice(0, 5) : history;
      else delete journey.manualHistory;
    }
    // 把上一版 AI 顺序存下来，「恢复 AI 顺序」要用
    if (Array.isArray(oldJourney.aiOrder) && oldJourney.aiOrder.length && !o.keepAiOrder) {
      journey.aiOrderPrev = oldJourney.aiOrder.slice();
    }
    // v2.24（§8.4）：记下这一版「AI 给的顺序」。用户拖拽后 manual 会盖在上面，
    // 但 aiOrder 保留原样 —— 这是「恢复 AI 顺序」的唯一依据（没有它只能重新生成整份）。
    if (Array.isArray(journey.order) && journey.order.length) {
      journey.aiOrder = journey.order.map(String);
    }
    fresh.journey = journey;
    await artifacts.saveReview(key, fresh);
    return journey;
  }

  /**
   * 按阶段局部重试（§5.2）。返回 null 表示「前置条件不满足，请走完整生成」。
   * 三种局部重试的共同约束：**不重排全局顺序、不动人工顺序**。
   */
  async function retryPartialStage(o) {
    const { stage, prev, hunks, payload, ctx, at, pipe } = o;
    const byId = {};
    for (const h of hunks) byId[h.id] = h;
    // 已有产物里的 hunk 必须仍在本轮 diff 里（改动被改掉了就没法增量，退回全流程）
    const prevIds = (prev.order || []).map(String);
    const keepIds = prevIds.filter(id => byId[id]);
    if (!keepIds.length) return null;
    const droppedCount = prevIds.length - keepIds.length;
    if (droppedCount) ctx.report(`注意：${droppedCount} 处改动已不存在，本次从产物里剔除`);

    const ids = hunks.map(h => h.id);
    const ordered = keepIds.map(id => byId[id]);
    const prevNodes = prev.nodes || {};
    // 复用已有节点文案（只保留仍存在的 hunk）
    const reuseNodes = {};
    for (const id of keepIds) if (prevNodes[id]) reuseNodes[id] = prevNodes[id];

    if (stage === 'node-text' || stage === 'text-only') {
      // 只重写节点文案：顺序、模块、知识点全部沿用
      pipe.markStage('fileOrder', { status: 'success', source: 'model', reason: 'kept-from-previous' });
      pipe.markStage('moduleCluster', {
        status: (prev.modules && prev.modules.length) ? 'success' : 'fallback',
        source: 'model', reason: 'kept-from-previous'
      });
      pipe.markStage('knowledge', {
        status: (prev.knowledge && prev.knowledge.length) ? 'success' : 'fallback',
        source: 'model', reason: 'kept-from-previous'
      });
      pipe.markStage('mainChain', { status: 'success', source: 'model', reason: 'kept-from-previous' });
      pipe.markStage('hunkOrder', { status: 'success', source: 'model', reason: 'kept-from-previous' });
      const pairs = [];
      for (let i = 1; i < ordered.length; i++) {
        const gap = gapInfo(ordered[i - 1], ordered[i]);
        if (gap.need) pairs.push({ prev: ordered[i - 1], cur: ordered[i], gap });
      }
      const meat = await buildMeat(ordered, pairs, payload, ctx, prev.modules);
      const merged = Object.assign({}, reuseNodes, meat.nodes || {});
      const filledM = alignModules(merged, prev.modules, byId);
      if (filledM && ctx) ctx.report(`  · ${filledM} 个节点的模块名已归一到现有模块`);
      const text = nodeTextCoverage(ids, merged);
      pipe.markStage('nodeText', {
        status: text.status, source: 'model', attempts: 1,
        reason: text.missing.length ? 'missing-why' : '',
        failedUnits: text.missing.map(id => 'hunk:' + id),
        outputHash: crypto.createHash('sha1').update(String(text.covered)).digest('hex').slice(0, 12)
      });
      const j2 = normalizeJourney({
        order: keepIds, nodes: merged, edges: meat.edges || prev.edges || [],
        modules: prev.modules || [], knowledge: prev.knowledge || []
      }, hunks, { mode: prev.mode || 'model', model: meat.agentName || prev.model || '', at, note: '', batches: prev.stats && prev.stats.batches });
      j2.stages = pipe.stages;
      j2.stats.degradedKinds = degradedKindsOf(pipe.stages, j2);
      j2.stats.quality = journeyPipeline.qualityStats(j2.order, j2.modules, pipe.stages, { nodes: j2.nodes });
      j2.stats.retryStage = 'node-text';
      return saveJourney(j2, { key: payload.key, overwriteManual: false }); // scope-ok: payload 来自上方 o 的解构
    }

    if (stage === 'module') {
      // 只重算模块与知识点：顺序、节点文案沿用
      pipe.markStage('fileOrder', { status: 'success', source: 'model', reason: 'kept-from-previous' });
      pipe.markStage('hunkOrder', { status: 'success', source: 'model', reason: 'kept-from-previous' });
      pipe.markStage('nodeText', {
        status: nodeTextCoverage(ids, reuseNodes).status,
        source: 'model', reason: 'kept-from-previous'
      });
      const j0 = normalizeJourney({
        order: keepIds, nodes: reuseNodes, edges: prev.edges || [],
        modules: prev.modules || [], knowledge: prev.knowledge || []
      }, hunks, { mode: prev.mode || 'model', model: prev.model || '', at, note: '' });
      let patched = null;
      try { patched = await buildKnowledgePatch(j0, hunks, payload, ctx); }
      catch (e) { patched = { error: reasonText(e.message) }; }
      if (!patched || patched.error) {
        pipe.markStage('moduleCluster', { status: 'failed', source: 'model', reason: (patched && patched.error) || 'no-output' });
        pipe.markStage('knowledge', { status: 'failed', source: 'model', reason: (patched && patched.error) || 'no-output' });
        ctx.report(`⚠ 模块/知识点重试失败（${(patched && patched.error) || '模型输出不可用'}）`);
        const j2 = normalizeJourney({
          order: keepIds, nodes: reuseNodes, edges: prev.edges || [],
          modules: prev.modules || [], knowledge: prev.knowledge || []
        }, hunks, { mode: prev.mode || 'model', model: prev.model || '', at, note: '' });
        j2.stages = pipe.stages;
        j2.stats.degradedKinds = degradedKindsOf(pipe.stages, j2);
        j2.stats.quality = journeyPipeline.qualityStats(j2.order, j2.modules, pipe.stages, { nodes: j2.nodes });
        j2.stats.retryStage = 'module';
        return saveJourney(j2, { key: payload.key, overwriteManual: false }); // scope-ok: payload 来自上方 o 的解构
      }
      pipe.markStage('moduleCluster', { status: patched.modules.length ? 'success' : 'fallback', source: 'model' });
      pipe.markStage('knowledge', { status: patched.knowledge.length ? 'success' : 'fallback', source: 'model' });
      const j2 = normalizeJourney({
        order: keepIds, nodes: reuseNodes, edges: prev.edges || [],
        modules: patched.modules, knowledge: patched.knowledge
      }, hunks, { mode: prev.mode || 'model', model: prev.model || '', at, note: '' });
      j2.stages = pipe.stages;
      j2.stats.degradedKinds = degradedKindsOf(pipe.stages, j2);
      j2.stats.quality = journeyPipeline.qualityStats(j2.order, j2.modules, pipe.stages, { nodes: j2.nodes });
      j2.stats.retryStage = 'module';
      ctx.report(`模块/知识点已重算：${j2.modules.length} 个模块、${j2.knowledge.length} 条知识点（顺序未变）`);
      return saveJourney(j2, { key: payload.key, overwriteManual: false }); // scope-ok: payload 来自上方 o 的解构
    }

    if (stage === 'batch') {
      // v2.24（§5.2「重试失败批次」）：只重排上次失败的批，成功批的顺序原样保留。
      // 为什么不能整份重排：成功的批已经花了模型调用，重跑一遍既慢又可能变差
      //（模型非确定性），而用户的问题只是「那几批没排好」。
      const prevStages = (prev.stages && typeof prev.stages === 'object') ? prev.stages : {};
      const fo = prevStages.fileOrder || {};
      const units = Array.isArray(fo.failedUnits) ? fo.failedUnits : [];
      if (!units.length) {
        ctx.report('没有记录到失败的批次，无法只重试批次；改为重排完整顺序');
        return null;
      }
      // 从 failedUnits 里解出「批:1（12 处）」这种标记，拿到批号；具体 hunk 从上一版顺序里
      // 按「相邻且属于同一批」的启发式无法复原 —— 所以退一步：把**整份顺序重排**，
      // 但复用成功批的输出？不行（无法定位）。这里采取设计允许的做法：
      // 对失败批涉及的 hunk 单独调一次骨架，成功批的 hunk 按原相对顺序保留。
      const failedIds = new Set();
      // 上一轮没存 hunkId 时，用「批号 × 批大小」估算不出，只能对全部 hunks 重排；
      // 这种情况明确告知用户（而不是假装只重试了失败批）。
      const fb = Array.isArray(prev.stats && prev.stats.failedBatchHunks) ? prev.stats.failedBatchHunks : null;
      if (fb && fb.length) fb.forEach(id => failedIds.add(String(id)));
      if (!failedIds.size) {
        ctx.report('上一版没有记录失败批的具体改动（旧产物），本次按完整顺序重排');
        return null;
      }
      const targets = hunks.filter(h => failedIds.has(String(h.id)));
      if (!targets.length) {
        ctx.report('失败的批次涉及的改动已不存在，跳过');
        return null;
      }
      ctx.report(`只重排失败批涉及的 ${targets.length} 处改动（其余 ${hunks.length - targets.length} 处顺序不变）`);
      const cacheDocs = await readTechCache(payload.repo); // scope-ok: payload 来自上方 o 的解构
      let sk = null;
      try { sk = await buildSkeleton(targets, payload, ctx, cacheDocs); }
      catch (e) { ctx.report(`  ⚠ 失败批重排失败（${reasonText(e.message)}）`); return null; }
      const parsed = sk && sk.json;
      const got = (parsed && Array.isArray(parsed.order)) ? parsed.order.map(String) : [];
      const targetSet = new Set(targets.map(h => String(h.id)));
      const okTargets = got.filter(id => targetSet.has(id));
      if (!okTargets.length) {
        pipe.markStage('fileOrder', { status: 'partial', source: (sk && sk.via) || 'model', reason: 'batch-retry-failed' });
        ctx.report('⚠ 失败批重排没拿到可用 id，保留原顺序');
        return null;
      }
      // 把重排后的失败批按「原顺序中第一批出现的位置」插回去
      const prevOrder = keepIds.slice();
      const firstPos = prevOrder.findIndex(id => targetSet.has(id));
      const rest = prevOrder.filter(id => !targetSet.has(id));
      const insertAt = firstPos < 0 ? rest.length : Math.min(firstPos, rest.length);
      const newOrder = rest.slice(0, insertAt)
        .concat(okTargets)
        .concat(sortByPath(targets.filter(h => !okTargets.includes(String(h.id)))).map(h => h.id))
        .concat(rest.slice(insertAt));
      pipe.markStage('fileOrder', { status: 'success', source: (sk.via === 'agent') ? 'agent' : 'model', reason: 'batch-retried' });
      pipe.markStage('moduleCluster', { status: (prev.modules && prev.modules.length) ? 'success' : 'fallback', source: 'model', reason: 'kept-from-previous' });
      pipe.markStage('knowledge', { status: (prev.knowledge && prev.knowledge.length) ? 'success' : 'fallback', source: 'model', reason: 'kept-from-previous' });
      pipe.markStage('nodeText', {
        status: nodeTextCoverage(ids, reuseNodes).status, source: 'model', reason: 'kept-from-previous'
      });
      const jb = normalizeJourney({
        order: newOrder, nodes: reuseNodes, edges: prev.edges || [],
        modules: prev.modules || [], knowledge: prev.knowledge || []
      }, hunks, { mode: (sk.via === 'agent') ? 'agent' : 'model', model: sk.model || prev.model || '', at, note: sk.note || '' });
      jb.stages = pipe.stages;
      jb.stats.degradedKinds = degradedKindsOf(pipe.stages, jb);
      jb.stats.quality = journeyPipeline.qualityStats(jb.order, jb.modules, pipe.stages, { nodes: jb.nodes });
      jb.stats.retryStage = 'batch';
      ctx.report(`失败批已重排：${okTargets.length}/${targets.length} 处拿到逻辑顺序`);
      return saveJourney(jb, { key: payload.key, overwriteManual: false }); // scope-ok: payload 来自上方 o 的解构
    }

    if (stage === 'file-order') {
      // 只重排顺序：节点文案按 hunkId 复用
      const cacheDocs = await readTechCache(payload.repo); // scope-ok: payload 来自上方 o 的解构
      let skeleton = null;
      try {
        skeleton = await orderSkeleton(hunks, payload, ctx, cacheDocs);
      } catch (e) {
        ctx.report(`  ⚠ 顺序重排失败（${reasonText(e.message)}）`);
        return null;
      }
      const sk = skeleton && skeleton.json;
      const skIds = (sk && Array.isArray(sk.order)) ? sk.order.map(String) : [];
      const valid = skIds.filter(id => byId[id]);
      if (!valid.length) {
        pipe.markStage('fileOrder', { status: 'failed', source: (skeleton && skeleton.via) || 'model', reason: 'skeleton-unusable' });
        ctx.report('⚠ 顺序重排没拿到可用 id，保留原顺序');
        return null;
      }
      // 补齐漏掉的（按路径追加到末尾，与全流程同口径）
      const seen = new Set(valid);
      const tail = sortByPath(hunks.filter(h => !seen.has(h.id))).map(h => h.id);
      const finalOrder = valid.concat(tail);
      const batchInfo = (skeleton && skeleton.batches) || { total: 1, ok: 1, failed: 0 };
      pipe.markStage('fileOrder', {
        status: batchInfo.failed ? 'partial' : 'success',
        source: (skeleton.via === 'agent') ? 'agent' : 'model',
        attempts: batchInfo.total || 1,
        failedUnits: batchInfo.failed ? ['batch:failed×' + batchInfo.failed] : []
      });
      pipe.markStage('moduleCluster', { status: (prev.modules && prev.modules.length) ? 'success' : 'fallback', source: 'model', reason: 'kept-from-previous' });
      pipe.markStage('knowledge', { status: (prev.knowledge && prev.knowledge.length) ? 'success' : 'fallback', source: 'model', reason: 'kept-from-previous' });
      pipe.markStage('nodeText', {
        status: nodeTextCoverage(ids, reuseNodes).status,
        source: 'model', reason: 'kept-from-previous'
      });
      const j2 = normalizeJourney({
        order: finalOrder,
        nodes: reuseNodes,
        edges: [],
        modules: prev.modules || [],
        knowledge: prev.knowledge || []
      }, hunks, {
        mode: (skeleton.via === 'agent') ? 'agent' : 'model',
        model: skeleton.model || prev.model || '', at, note: skeleton.note || '',
        batches: batchInfo
      });
      if (skeleton.degraded) j2.stats.degraded = skeleton.degraded;
      j2.stages = pipe.stages;
      j2.stats.degradedKinds = degradedKindsOf(pipe.stages, j2);
      j2.stats.quality = journeyPipeline.qualityStats(j2.order, j2.modules, pipe.stages, { nodes: j2.nodes });
      j2.stats.retryStage = 'file-order';
      ctx.report(`顺序已重排：${j2.order.length} 步（节点文案复用上一版）`);
      return saveJourney(j2, { key: payload.key, overwriteManual: false }); // scope-ok: payload 来自上方 o 的解构
    }

    return null;
  }

  // 局部修复只合并本阶段的字段。分类重试可以重写整阶段，missing 的填肉只接收缺导语的节点。
  async function repairMissing(prev, hunks, payload, ctx, pipe, at) {
    const ids = hunks.map(h => h.id);
    const stages = missingJourneyStages(prev, ids, hunks.outsideIds);
    if (!stages.length) { ctx.report('走读旅程已完整，无需生成。'); return prev; }
    if (ctx.isCanceled()) return prev;
    Object.assign(pipe.stages, prev.stages || {});
    const byId = new Map(hunks.map(h => [h.id, h]));
    const stats = { ...prev.stats };
    const nodes = {};
    const defaults = normalizeJourney({ order: ids, nodes: prev.nodes }, hunks, { at });
    for (const id of ids) nodes[id] = { ...(prev.nodes?.[id] || defaults.nodes[id]) };
    const j = { ...prev, at, stats, nodes, stages: pipe.stages, modules: prev.modules || [], knowledge: prev.knowledge || [] };
    const oldOrder = Array.isArray(prev.order) ? prev.order.filter(id => byId.has(id)) : [];
    j.order = [...new Set([...oldOrder, ...defaults.order])];
    let patchModules = needsModuleRepair(prev);
    const stageResult = (name, ok, source, reason) => pipe.markStage(name, {
      status: ok ? 'success' : 'partial', source, reason: ok ? '' : reason,
      attempts: (pipe.stages[name]?.attempts || 0) + 1, failedUnits: []
    });
    ctx.report('本次只修复：' + stages.join(' / '));
    const orderStage = stages.find(s => s === 'file-order' || s === 'batch');
    if (orderStage && !ctx.isCanceled()) {
      const failed = new Set(stats.failedBatchHunks || []);
      const scopedBatch = orderStage === 'batch' && hunks.some(h => failed.has(h.id));
      const fileOrderFailed = orderStage === 'batch' && (stats.fileOrderFailed || /文件级排序失败/.test(stats.note || ''));
      const targets = scopedBatch ? hunks.filter(h => failed.has(h.id)) : hunks;
      if (orderStage === 'batch' && !scopedBatch && !fileOrderFailed) ctx.report('旧顺序没有记录失败节点，本次只修复排序阶段。');
      try {
        const cache = await readTechCache(payload.repo);
        let fileResult;
        if (fileOrderFailed) {
          fileResult = await buildSkeletonBatched(j.order.map(id => byId.get(id)), payload, ctx, cache, skeletonBatchLimit(), true);
          if (!fileResult.fileOrderFailed) j.order = fileResult.json.order;
        }
        const sk = fileResult && !scopedBatch ? fileResult : await orderSkeleton(targets, payload, ctx, cache);
        stats.fileOrderFailed = !!(fileResult?.fileOrderFailed || sk.fileOrderFailed);
        const wanted = new Set(targets.map(h => h.id));
        const got = [...new Set((sk.json?.order || []).filter(id => wanted.has(id)))];
        const seen = new Set(got);
        const missed = targets.filter(h => !seen.has(h.id)).map(h => h.id);
        const pending = [...new Set([...missed, ...(sk.failedBatches || []).flatMap(b => b.hunks)])];
        if (got.length) {
          const sorted = got.concat(missed);
          let pos = 0;
          j.order = j.order.map(id => wanted.has(id) ? sorted[pos++] : id);
          j.model = sk.model;
          j.mode = sk.via;
        }
        stats.batches = sk.batches;
        stats.failedBatchHunks = [...pending, ...[...failed].filter(id => hunks.outsideIds?.has(id))];
        stats.note = sk.note || '';
        const incomplete = stats.failedBatchHunks.length || sk.degraded || sk.batches?.failed || stats.fileOrderFailed;
        stats.degraded = incomplete ? 'partial-order' : null;
        if (orderStage === 'file-order' && sk.degraded === 'order-by-path') stats.degraded = sk.degraded;
        if (!got.length && !scopedBatch) stats.degraded = 'order-by-path';
        stageResult('fileOrder', !stats.degraded, sk.via, stats.note || 'incomplete-order');
        if (!stats.degraded) stageResult('hunkOrder', true, sk.via);
        if (patchModules && sk.json?.modules?.length && !j.modules.length) {
          j.modules = normalizeModules(sk.json.modules, nodes);
          const names = new Set(j.modules.filter(m => !m.auto && m.source !== 'rule').map(moduleNameOf));
          patchModules = ids.some(id => !names.has(nodes[id].m));
          stageResult('moduleCluster', !patchModules, sk.via, 'no-modules');
        }
        if (!j.knowledge.length && sk.json?.knowledge?.length) {
          j.knowledge = normalizeKnowledge(sk.json.knowledge, hunks.map(h => h.file));
          stageResult('knowledge', !!j.knowledge.length, sk.via, 'no-knowledge');
        }
      } catch (e) {
        stats.note = reasonText(e.message);
        stats.degraded = orderStage === 'batch' ? 'partial-order' : 'order-by-path';
        ctx.report('顺序仍需重试：' + stats.note);
      }
    }

    if (stages.includes('module') && (patchModules || !j.knowledge.length) && !ctx.isCanceled()) {
      try {
        const patch = await buildKnowledgePatch(j, hunks, payload, ctx, patchModules);
        if (patch.error) throw new Error(patch.error);
        if (patchModules) {
          const kept = j.modules.filter(m => !m.auto && m.source !== 'rule');
          const fixedNames = new Set(kept.map(moduleNameOf));
          for (const group of patch.groups) {
            const name = moduleNameOf(group);
            if (!name || !Array.isArray(group?.hunks)) continue;
            for (const id of group.hunks) if (nodes[id] && !fixedNames.has(nodes[id].m)) nodes[id].m = name;
          }
          if (patch.groups.some(moduleNameOf)) {
            const normalized = normalizeModules(kept.concat(patch.groups), nodes);
            j.modules = kept.concat(normalized.filter(m => !fixedNames.has(m.n)));
            const modelModules = new Set(j.modules.filter(m => !m.auto && m.source !== 'rule').map(moduleNameOf));
            const complete = ids.every(id => modelModules.has(nodes[id].m));
            stageResult('moduleCluster', complete, patch.via, 'missing-module-membership');
          } else stageResult('moduleCluster', false, patch.via, 'no-modules');
        }
        if (!j.knowledge.length) {
          j.knowledge = patch.knowledge;
          stageResult('knowledge', !!j.knowledge.length, patch.via, 'no-knowledge');
        }
      } catch (e) {
        const why = reasonText(e.message);
        if (patchModules) stageResult('moduleCluster', false, undefined, why);
        if (!j.knowledge.length) stageResult('knowledge', false, undefined, why);
        ctx.report('模块或知识点仍需重试：' + why);
      }
    }
    if (stages.includes('node-text') && !ctx.isCanceled()) {
      const targets = nodeTextCoverage(j.order, nodes).missing.map(id => byId.get(id));
      const meat = await buildMeat(targets, [], payload, ctx, j.modules);
      for (const h of targets) {
        const n = meat.nodes[h.id];
        if (!n) continue;
        const node = nodes[h.id];
        if (cut(n.why, WHY_MAX)) node.why = cut(n.why, WHY_MAX);
        if (!prev.nodes?.[h.id]?.t && n.t) node.t = cut(n.t, T_MAX);
        if ((!node.m || node.m === '未归类') && n.m) node.m = cut(n.m, MODULE_N_MAX);
      }
    }
    // 过滤范围以外仍存在的节点按原位置合回，避免补一组选区时丢掉另一组的结果。
    const outside = hunks.outsideIds;
    if (outside?.size && Array.isArray(prev.order)) {
      let pos = 0;
      const merged = [];
      for (const id of prev.order) {
        if (outside.has(id)) {
          merged.push(id);
          nodes[id] = prev.nodes?.[id] || {};
        } else if (byId.has(id) && pos < j.order.length) merged.push(j.order[pos++]);
      }
      j.order = merged.concat(j.order.slice(pos));
    }
    if (stages.includes('node-text') && !ctx.isCanceled()) {
      const text = nodeTextCoverage(j.order, nodes);
      stats.patched = text.missing.length;
      pipe.markStage('nodeText', {
        status: text.status, source: agentReady(payload) ? 'agent' : 'model',
        attempts: (pipe.stages.nodeText?.attempts || 0) + 1,
        failedUnits: text.missing.map(id => 'hunk:' + id), reason: text.missing.length ? 'missing-why' : ''
      });
      if (text.covered && stats.degraded === 'nodes-missing') stats.degraded = null;
    }
    if (j.modules !== prev.modules || ids.some(id => nodes[id].m !== prev.nodes?.[id]?.m)) {
      const members = new Map();
      for (const id of j.order) {
        const name = nodes[id].m;
        if (!members.has(name)) members.set(name, []);
        members.get(name).push(id);
      }
      j.modules = j.modules.map(m => ({ ...m, hunks: members.get(m.n) || [] }));
    }
    Object.assign(stats, { retryStage: 'missing', hunks: j.order.length, coversAll: true,
      modules: j.modules.length, knowledge: j.knowledge.length, knowledgeWhyEmpty: knowledgeWhyEmptyOf(j) });
    stats.degradedKinds = degradedKindsOf(pipe.stages, j);
    stats.quality = journeyPipeline.qualityStats(j.order, j.modules, pipe.stages, { nodes, manual: !!j.manual });
    return saveJourney(j, { key: payload.key, overwriteManual: false });
  }

  async function runCore(payload, ctx) {
    const { repo, base, target, key } = payload;
    const at = new Date().toISOString();
    // v2.24：阶段化流水线（设计文档 §4.1）。**旁路记录**：每个阶段写成 success/partial/failed/fallback
    // + source + 失败单元 + hash，最后随 journey 落盘。它不改变任何生成逻辑，
    // 但它是「按阶段重试」和「按类降级」的唯一事实来源 —— 没有它，用户点「重新生成」只能整份重来。
    const pipe = journeyPipeline.createPipeline();
    // v2.24：本次骨架里失败批涉及的 hunkId（「只重试失败批次」要精确知道是哪几处）
    let lastFailedBatchHunks = [];
    let fileOrderFailed = false;
    const stageSnap = () => ({ stages: pipe.stages, quality: journeyPipeline.qualityStats([], [], pipe.stages) });
    // v2.15.0：知识库 git 来源的同步结果（成功 / 用快照降级 / 本次不使用）—— 由 API 层预检+实拉后带进来
    for (const w of (payload.kbWarnings || [])) ctx.report(String(w && w.text || w));

    for (const ref of [base, target]) {
      if (!isSafeRef(repo, ref)) throw new Error('分支不存在或 ref 不合法：' + ref);
    }
    // 人工顺序独立保存：本次不覆盖时先明确播报一句（前端靠它区分「顺序被重排了」）
    let latest = null;
    try { latest = await artifacts.loadReview(key); }
    catch (e) {
      if (payload.stage === 'missing') throw e;
      /* silent-ok: 完整生成按原逻辑建旅程，保存时重新读取人工顺序。 */
    }
    const prevManual = latest && latest.journey && latest.journey.manual;
    const retryStage = String(payload.stage || '').trim();
    const overwriteManual = (!retryStage || retryStage === 'full') && payload.overwriteManual === true;
    if (prevManual && !overwriteManual) {
      ctx.report('已保留人工顺序（store.journey.manual 未被覆盖，可在前端继续拖动调整）');
    }

    const hunks = collectHunks(payload, ctx);
    // 阶段①：解析与过滤（确定性，不需要模型）
    pipe.markStage('parse', {
      status: hunks.length ? 'success' : 'fallback',
      source: 'rule',
      reason: hunks.length ? '' : (hunks.skippedCount ? 'only-binary-or-mode' : 'no-hunks'),
      inputHash: crypto.createHash('sha1').update(String(base) + '|' + String(target)).digest('hex').slice(0, 12)
    });
    if (!hunks.length) {
      ctx.report(hunks.skippedCount
        ? `这些改动只有二进制/纯模式变更（${hunks.skippedCount} 个文件），没有可走读的代码内容`
        : '这些改动已经不存在了（或已被过滤规则全部跳过），无需生成走读旅程');
      return;
    }
    await ctx.touch();
    ctx.report(`已收集 ${hunks.length} 处改动（${new Set(hunks.map(h => h.file)).size} 个文件），开始生成走读顺序`);

    // ===== v2.24（设计文档 §5.2）：按阶段重试 —— 只重跑坏掉的那一段 =====
    // 三个「局部」重试，都在**已有产物**上做增量，不重排全局顺序、不动人工顺序：
    //   node-text  ：保留 order/modules/knowledge，只重写节点文案（§5.2「保留当前顺序，只重新生成节点文案」）
    //   module     ：保留 order，只重算模块划分与知识点（不动顺序，§5.2）
    //   file-order ：只重排顺序（保留已写好的节点文案，按 hunkId 复用）
    // 「batch」与「full」在下面走正常全流程（batch 的失败批定位由骨架分批自然完成）。
    const prevJ = latest && latest.journey;
    if (retryStage === 'missing' && prevJ) return repairMissing(prevJ, hunks, payload, ctx, pipe, at);
    // v2.24：'batch' 也走局部重试 —— 只重排**失败的批**，成功批的顺序原样保留。
    // 只有 'full'（以及不传 stage）才整份重来。
    const canPartial = retryStage && retryStage !== 'full'
      && prevJ && Array.isArray(prevJ.order) && prevJ.order.length;
    if (canPartial) {
      ctx.report(`重试范围：${retryStage}（在已有旅程上增量修复，不整份重排）`);
      const partial = await retryPartialStage({
        stage: retryStage, prev: prevJ, hunks, payload, ctx, at, pipe
      });
      if (partial) {
        ctx.report(`重试完成：${partial.order.length} 步（来源：${partial.mode}）`);
        // retryPartialStage 内部已经落过盘（带 key），这里**不能再存一次**：
        // 重复保存既浪费，又因为这里没有 key 会把产物写到空 key 下（实测踩过）。
        return partial;
      }
      // partial 为 null = 前置条件不满足（例如已有产物与当前 diff 对不上）→ 老老实实走全流程
      ctx.report('已有产物与本次改动对不上（可能改动已变化），改为完整生成');
    }

    const modelOk = !!payload.modelCfg || modelReady().ok;
    const agentOk = agentReady(payload);
    let journey = null;
    if (!modelOk && !agentOk) {
      // 阶段②③④ 全都不成立：没有模型可用 → 确定性兜底
      for (const st of ['fileOrder', 'moduleCluster', 'knowledge', 'mainChain', 'hunkOrder', 'nodeText']) {
        pipe.markStage(st, { status: 'fallback', source: 'rule', reason: 'no-llm' });
      }
      journey = degrade(hunks, { at }, ctx, 'no-llm');
    } else {
      const cacheDocs = await readTechCache(payload.repo); // scope-ok: payload 来自上方 o 的解构
      if (cacheDocs.length) ctx.report(`命中本仓库 ${cacheDocs.length} 篇组件知识缓存（本次沿用，不重复生成）`);
      // v2.15.11：改动多的时候不能再「一次排全部」（必然截断/漏 id → 必然降级 → 重试永远没用），
      // 超过阈值就拆成「先排文件 → 再排文件内」，每批 ≤ 阈值。
      let skeleton = null;
      const tSkeleton = Date.now();
      try {
        skeleton = await orderSkeleton(hunks, payload, ctx, cacheDocs);
      } catch (e) {
        const why = reasonText(e.message);
        ctx.report(`  ⚠ 骨架生成失败（${why}）`);
        skeleton = {
          json: null, via: agentOk ? 'agent' : 'model', model: '', raw: '',
          note: `骨架生成失败（${why}）`,
          batches: { total: 1, ok: 0, failed: 1 },
          degraded: null
        };
      }
      // 阶段②：骨架（顺序 + 模块 + 知识点 一次调用产出）
      // 这里只记「这次调用到底成了没有」，成败判定沿用下面原有的 skValid 逻辑（不改语义）
      const skTmp = skeleton && skeleton.json;
      const skTmpIds = (skTmp && Array.isArray(skTmp.order)) ? skTmp.order.map(String) : [];
      const skTmpSet = new Set(hunks.map(h => h.id));
      const skTmpValid = skTmpIds.filter(id => skTmpSet.has(id));
      const skBatchInfo = (skeleton && skeleton.batches) || { total: 1, ok: 1, failed: 0 };
      if (skeleton && Array.isArray(skeleton.failedBatches)) {
        lastFailedBatchHunks = skeleton.failedBatches.flatMap(b => b.hunks || []);
      }
      if (skTmpValid.length && skTmpValid.length < hunks.length) {
        const got = new Set(skTmpValid);
        lastFailedBatchHunks.push(...hunks.filter(h => !got.has(h.id)).map(h => h.id));
      }
      fileOrderFailed = !!skeleton?.fileOrderFailed;
      const skStageStatus = skTmpValid.length
        ? (skBatchInfo.failed ? 'partial' : 'success')
        : 'failed';
      pipe.markStage('fileOrder', {
        status: skStageStatus,
        source: (skeleton && skeleton.via === 'agent') ? 'agent' : 'model',
        attempts: skBatchInfo.total || 1,
        // v2.24：失败单元记到**批**（含 hunkId），localStorage 里能定位到具体哪几处没排好
        failedUnits: (skeleton && Array.isArray(skeleton.failedBatches))
          ? skeleton.failedBatches.map(b => 'batch:' + b.index + '（' + b.hunks.length + ' 处）')
          : (skBatchInfo.failed ? ['batch:failed×' + skBatchInfo.failed] : []),
        reason: skStageStatus === 'failed' ? ((skeleton && skeleton.note) || 'skeleton-unusable') : '',
        inputHash: crypto.createHash('sha1').update(hunks.map(h => h.id).join(',')).digest('hex').slice(0, 12),
        outputHash: crypto.createHash('sha1').update(skTmpValid.join(',')).digest('hex').slice(0, 12)
      });
      // 模块聚类 / 主链路 / 知识点：同一份骨架输出里的不同字段，分别记账，
      // 这样前端才能说「模块聚类失败但顺序是好的」而不是笼统「部分降级」
      const skMods = (skTmp && Array.isArray(skTmp.modules)) ? skTmp.modules : [];
      const skKnow = (skTmp && Array.isArray(skTmp.knowledge)) ? skTmp.knowledge : [];
      pipe.markStage('moduleCluster', {
        status: skTmpValid.length ? (skMods.length ? 'success' : 'fallback') : 'failed',
        source: (skeleton && skeleton.via === 'agent') ? 'agent' : 'model',
        reason: skMods.length ? '' : 'no-modules-from-model'
      });
      pipe.markStage('knowledge', {
        status: skTmpValid.length ? (skKnow.length ? 'success' : 'fallback') : 'failed',
        source: (skeleton && skeleton.via === 'agent') ? 'agent' : 'model',
        reason: skKnow.length ? '' : 'no-knowledge-from-model'
      });
      pipe.markStage('mainChain', {
        status: skTmpValid.length ? 'success' : 'failed',
        source: (skeleton && skeleton.via === 'agent') ? 'agent' : 'model'
      });
      void tSkeleton;
      const sk = skeleton && skeleton.json;
      // v2.15.8：光「order 是数组」不算成功。模型/agent 可能返回 {"order": []}（或全是非法 id），
      // 这时旧逻辑会走「成功」分支 → 165 个节点全靠服务端补齐、模块「未归类」、知识点 0 条，
      // 却仍标「本地 agent 深读」——用户看到的就是「已补齐 165 处」+ 悬停没有任何说明。
      // 这里要求至少有一个有效 id，否则按骨架失败降级（顺序仍完整，但如实说来源）。
      const skIds = (sk && Array.isArray(sk.order)) ? sk.order.map(String) : [];
      const skIdSet = new Set(hunks.map(h => h.id));
      const skValid = skIds.filter(id => skIdSet.has(id));
      // 模型参与过（哪怕失败）→ 来源就是 model/agent，不能再说成「本地规则（无模型）」
      const skMode = (skeleton && skeleton.via === 'agent') ? 'agent' : 'model';
      const skModel = (skeleton && skeleton.model) || (skMode === 'agent' ? '' : modelReady().label) || '';
      const skNote = (skeleton && skeleton.note) || '';
      // v2.15.36：骨架回答被截断但救回了顺序 —— 必须让用户看到「这不是模型没给，是回答不完整」
      if (skeleton && skeleton.salvaged) {
        const sv = skeleton.salvaged;
        ctx.report(`⚠ 骨架回答不完整（常见原因：输出被 max_tokens 截断）：已从文本里救回 ` +
          `${sv.rescued}/${sv.total} 步逻辑顺序` + (sv.complete ? '' : '，其余按「文件路径 + 行号」补到末尾'));
      }
      let skBatches = (skeleton && skeleton.batches) || { total: 1, ok: 1, failed: 0 };
      if (!sk || !Array.isArray(sk.order) || skValid.length === 0) {
        // §4：②失败 → 降级为按路径排序（顺序仍完整）
        const reason = (!sk || !Array.isArray(sk.order)) ? 'order-by-path' : 'skeleton-invalid';
        // 记账口径统一：这次骨架调用**没产出可用顺序**就算「失败批」—— 与分批路径
        // 「该批返回的 id 全非法 → 失败批」同口径（同一个现象不能单批记成功、分批记失败）。
        // 注意 batches 只是骨架调用账目，**判降级一律看 degraded**：nodes-missing / no-llm
        // 也会置 degraded，但不算骨架失败（前者是填肉阶段缺文案，后者压根没调模型）。
        if (reason === 'skeleton-invalid') skBatches = { total: 1, ok: 0, failed: 1 };
        const why = reason === 'skeleton-invalid'
          ? `模型返回的 order 里没有一个能对上的改动 id（给了 ${skIds.length} 个，全部非法）`
          : (skNote || '模型输出不可用');
        journey = degrade(hunks, {
          at, mode: skMode, model: skModel,
          note: clampNote(skNote || why), batches: skBatches
        }, ctx, reason);
        if (reason === 'skeleton-invalid') {
          ctx.report(`⚠ 骨架输出里没有可用的改动 id（给了 ${skIds.length} 个，全部非法或为空），已按代码顺序排列`);
        }
      } else {
        const byId = {};
        for (const h of hunks) byId[h.id] = h;
        // 先按模型顺序（非法/重复项由 normalizeJourney 收口），用于算相邻 gap 对
        const preOrder = [];
        const seen = new Set();
        for (const rawId of sk.order) {
          const id = String(rawId);
          if (!byId[id] || seen.has(id)) continue;
          preOrder.push(id); seen.add(id);
        }
        for (const h of sortByPath(hunks.filter(x => !seen.has(x.id)))) { preOrder.push(h.id); seen.add(h.id); }
        const ordered = preOrder.map(id => byId[id]);
        const missingCount = hunks.length - new Set(sk.order.map(String).filter(id => byId[id])).size;
        if (missingCount > 0) {
          ctx.report(`骨架漏了 ${missingCount} 个 id，已按「文件路径 + 行号」补到末尾`);
        }
        // gaps：相邻对里「跳过了一段」的才需要模型写一句
        const pairs = [];
        for (let i = 1; i < ordered.length; i++) {
          const prev = ordered[i - 1], cur = ordered[i];
          const gap = gapInfo(prev, cur);
          if (!gap.need) continue;                 // 相邻且同文件连号 → 不需要跳过说明
          pairs.push({ prev, cur, gap });
        }
        ctx.report(`② 骨架完成：逻辑顺序 ${ordered.length} 步、模块 ${(sk.modules || []).length} 个、` +
          `知识点 ${(sk.knowledge || []).length} 条；需写跳过说明 ${pairs.length} 处`);
        const meat = await buildMeat(ordered, pairs, payload, ctx, sk.modules);
        // 阶段⑦：逐节点说明（设计文档的 nodeText）。填肉成败要看「拿到文案的节点数」
        {
          const text = nodeTextCoverage(preOrder, meat.nodes);
          pipe.markStage('nodeText', {
            status: text.status,
            source: (skeleton.via === 'agent') ? 'agent' : 'model',
            attempts: 1,
            failedUnits: text.missing.map(id => 'hunk:' + id),
            reason: text.missing.length ? 'missing-why' : '',
            inputHash: crypto.createHash('sha1').update(ordered.map(h => h.id).join(',')).digest('hex').slice(0, 12),
            outputHash: crypto.createHash('sha1').update(String(text.covered)).digest('hex').slice(0, 12)
          });
          // 阶段⑥：hunk 排序 = 骨架给的顺序（模型给的就是最终顺序，这里只补漏）
          pipe.markStage('hunkOrder', {
            status: 'success',
            source: (skeleton.via === 'agent') ? 'agent' : 'model',
            reason: ''
          });
        }
        // v2.15.37：填肉常只给少数节点写 m，其余落「未归类」→ 用骨架模块名按路径兜底
        const filledM = alignModules(meat.nodes, sk.modules, byId);
        if (filledM && ctx) ctx.report(`  · ${filledM} 个节点的模块名已归一到骨架模块（填肉给的与骨架不一致）`);
        // v2.28：**模块覆盖率太低必须如实降级**。
        // 实测（starrocks 65 处）：模型给了 7 个有意义的模块名（「FE 配置与系统变量」等），
        // 但只有 1 个节点匹配上，其余 64 个落到目录兜底（fe/be/docs/test）。
        // 而 stages.moduleCluster 只要 modules.length>0 就标 success ——
        // 于是 degradedKinds 为空，用户看到「11 个模块」以为划分得很好，
        // 实际上绝大多数节点只是按目录草草归类。
        {
          const modNames = new Set((sk.modules || []).map(m => String((m && m.n) || '')).filter(Boolean));
          // 目录兜底产生的键（fe/be/docs/test 这类）不算「真模块」
          const byMod = new Map();
          Object.keys(meat.nodes || {}).forEach((id) => {
            const mn = String((meat.nodes[id] && meat.nodes[id].m) || '').trim();
            if (!mn) return;
            byMod.set(mn, (byMod.get(mn) || 0) + 1);
          });
          let realCovered = 0;
          byMod.forEach((cnt, mn) => { if (modNames.has(mn) && dirKeyOf(mn) !== mn) realCovered += cnt; });
          const totalNodes = Object.keys(meat.nodes || {}).length;
          // v2.28：两个方向都要看，任一不达标就如实标 partial ——
          //   ① 节点侧：多少节点真的落进了模型模块（< 一半算差）
          //   ② 模块侧：模型给的模块里有多少是空的（有名字却一个节点都没有）
          // 实测（starrocks）：节点侧 33/65=51% 刚好过关，但 7 个模型模块里有 3 个是空的
          // （「SQL 函数解析与注册」「FE Metrics 扫描」「单元测试与 SQL 回归」）——
          // 只看节点侧会把这种「模块名给了但没对齐」的缺口放过去。
          let emptyMods = 0;
          let modelMods = 0;
          for (const mn of modNames) {
            if (dirKeyOf(mn) === mn) continue;   // 目录兜底键不算模型模块
            modelMods++;
            if (!byMod.get(mn)) emptyMods++;
          }
          const lowNodeCover = totalNodes >= 3 && realCovered * 2 < totalNodes;
          const lowModFill = modelMods >= 3 && emptyMods * 3 >= modelMods;   // ≥1/3 的模型模块是空的
          if (lowNodeCover || lowModFill) {
            const why = lowNodeCover
              ? `只有 ${realCovered}/${totalNodes} 个节点归入了模型给出的模块，其余按目录兜底`
              : `${emptyMods}/${modelMods} 个模型模块没有任何节点（模块名与节点未对上），这些改动按目录兜底`;
            // v2.30.3：**不要在这里传 source**。
            // 上方（约 2245）已按实际来源记过 'agent' / 'model'；markStage 是合并更新
            // （journeyPipeline.js:299 用 Object.assign 合并旧值），不传就保留原值。
            // 原来硬写 source:'model' 会把 agent 做的记成 model ——
            // 「这一阶段到底是谁做的」失真，排查「agent 明明跑了为什么模块划分还是差」时会被误导。
            pipe.markStage('moduleCluster', { status: 'partial', reason: why });
            if (ctx) ctx.report('⚠ 模块划分不完整：' + why);
          }
        }
        journey = normalizeJourney({
          order: sk.order, nodes: meat.nodes, edges: meat.edges,
          modules: sk.modules, knowledge: sk.knowledge
        }, hunks, {
          mode: skeleton.via === 'agent' ? 'agent' : 'model',
          model: meat.agentName || skeleton.model || '',
          at,
          note: skNote,
          batches: skBatches
        });
        // 骨架分批里「部分批失败」的如实标注（顺序仍完整，但那几批是按代码顺序的）
        if (skeleton.degraded) journey.stats.degraded = skeleton.degraded;
        if (journey.stats.patched) ctx.report(`③ 校验补齐 ${journey.stats.patched} 个节点（模型漏给的按 header 摘要补全）`);
        // v2.15.8：一个节点都没拿到文案（顺序有、逐处导语全缺）→ 如实标降级，
        // 否则抽屉里 165 个节点全是「未归类 + 悬停无内容」，用户以为功能坏了
        if (pipe.stages.nodeText.status === 'failed') {
          if (!journey.stats.degraded) journey.stats.degraded = 'nodes-missing';
          ctx.report('⚠ 逐处导语全部缺失，可按「仅生成缺失部分」补写');
        }
        if (journey.stats.degraded === 'partial-order') {
          ctx.report(`⚠ 顺序部分降级：${journey.stats.note || '部分批按代码顺序'}`);
        }
        if (journey.stats.coversAll === false) {
          ctx.report(`⚠ 顺序未覆盖全部改动（${journey.order.length}/${journey.stats.hunks}），请重新生成`);
        }
        // ④ 补料（最多 1 次，只补知识点/模块，不动顺序）：模型/agent 经常只排 order 就收工，
        // 用户看到的就是「本次没有产出基础知识点」。这里只在「没有整份降级」时补
        // （order-by-path / skeleton-invalid 走的是另一条分支，压根到不了这里）。
        // 触发条件刻意用 modules.length === 0 而不是 <= 1：单模块的小评审很常见（一次改动只落在一个目录），
        // 那种「1 个模块」是真实的划分，不该为此每次多烧一次调用；用户抱怨的「没有模块划分」就是 0 个。
        if (journey.knowledge.length === 0 || journey.modules.length === 0) {
          ctx.report(`④ 补知识点：知识 ${journey.knowledge.length} 条、模块 ${journey.modules.length} 个，` +
            '单独补一次料（只补知识点与模块，不重排顺序）');
          const before = journey.knowledge.length;
          let patched = null;
          try {
            patched = await buildKnowledgePatch(journey, hunks, payload, ctx);
          } catch (e) {
            patched = { error: reasonText(e.message) };
          }
          if (!patched || patched.error) {
            // 补料失败绝不让任务失败：没有知识点的旅程仍然可用（顺序与节点文案都是好的）
            ctx.report(`⚠ 补知识点失败（${(patched && patched.error) || '模型输出不可用'}），本次不补基础知识`);
          } else {
            journey.knowledge = patched.knowledge;
            journey.modules = patched.modules;
            journey.stats.knowledge = journey.knowledge.length;
            journey.stats.modules = journey.modules.length;
            journey.stats.knowledgePatched = Math.max(0, journey.knowledge.length - before);
            // 补料成功 → 把「知识 / 模块」两个阶段从 fallback 提升为 success（附补料来源）
            if (journey.knowledge.length) {
              pipe.markStage('knowledge', { status: 'success', source: 'model', reason: 'filled-by-patch' });
            }
            if (journey.modules.length) {
              pipe.markStage('moduleCluster', { status: 'success', source: 'model', reason: 'filled-by-patch' });
            }
            if (patched.knowledge.length > before || patched.modules.length) {
              ctx.report(`④ 补知识点完成：+${Math.max(0, patched.knowledge.length - before)} 条知识点、` +
                `${patched.modules.length} 个模块`);
            } else {
              ctx.report('④ 补知识点完成：模型这次也没给出可用内容（本次没有基础知识）');
            }
          }
        }
        const wrote = await writeTechCache(payload.repo, journey.knowledge, { at });
        if (wrote) ctx.report(`已缓存 ${wrote} 篇组件知识（data/kb/<repoHash>/tech/，下次同仓库生成直接复用）`);
      }
    }

    // v2.15.12：知识点记账收尾（补料可能改了 knowledge，这里按最终产物统一判定，
    // 保证 no-llm / 降级 / 正常三条路径都有稳定类型的字段）
    journey.stats.knowledgePatched = Number.isFinite(Number(journey.stats.knowledgePatched))
      ? Math.max(0, Math.floor(Number(journey.stats.knowledgePatched)))
      : 0;
    journey.stats.knowledgeWhyEmpty = knowledgeWhyEmptyOf(journey);

    // ===== v2.24：阶段状态 + 六类细分降级（设计文档 §5.1 / §5.3）=====
    // 落盘两份东西：
    //   ① journey.stages —— 每个阶段的状态/来源/失败单元（前端「按阶段重试」靠它定位；
    //      没有它用户只能看到「生成失败」，然后整份重来）
    //   ② journey.stats.degradedKinds —— 六类细分降级（数组），替代原来单个字符串
    // 旧字段 journey.stats.degraded 保留（老前端/旧产物兼容），新前端优先读 degradedKinds。
    journey.stages = pipe.stages;
    journey.stats.degradedKinds = degradedKindsOf(pipe.stages, journey);
    // v2.24：把「失败批涉及的具体 hunk」存下来 —— 「只重试失败批次」靠它精确定位。
    // 不存的话下次只能整份重排（等于把成功的批也白跑一遍）。
    if (fileOrderFailed) journey.stats.fileOrderFailed = true;
    if (typeof lastFailedBatchHunks !== 'undefined' && Array.isArray(lastFailedBatchHunks) && lastFailedBatchHunks.length) {
      journey.stats.failedBatchHunks = [...new Set(lastFailedBatchHunks)];
    }
    // 注意：**不要把 degradedKinds 回写到旧的 stats.degraded**。
    // 两者语义不同：degraded 是「整份生成走了确定性兜底」（no-llm / order-by-path …，
    // 有它就意味着顺序/文案全不可信）；degradedKinds 是「哪些阶段退化了」（可能只是
    // 知识点缺了而顺序完全正常）。回写会让「模型完全可用、只是没给知识点」被误判成整份降级。
    // 质量指标（§9.3）：把覆盖率/来源分布/各阶段成功率/人工重排比例一起落盘，
    // 前端质量状态区直接读。设计文档的重点：「不是只看任务成功，而是判断用户
    // 是否得到一份可信、可继续使用的旅程」。
    journey.stats.quality = journeyPipeline.qualityStats(
      (journey.order || []), (journey.modules || []), pipe.stages, {
        nodes: journey.nodes, manual: !!journey.manual,
        aiOrder: journey.aiOrder || journey.aiOrderPrev || null,
        skipped: journey.stats && journey.stats.skipped ? journey.stats.skipped : [],
        findingsHunkIds: (latest && latest.findings) ? Object.keys(latest.findings) : []
      });
    void stageSnap;

    // 落盘：重新 load 最新 store，只改 journey 字段（不回滚并发生成的说明/评论/发现）
    // 注意：**必须显式传 key**。saveJourney 不再从 journey 里猜 key ——
    // 之前这里漏传，导致 key 为空、产物存到空 key 下，GET /api/journey 读回来 order 为 0。
    // v2.25：MR 任务带 storeRepo（gitlab-mr:<pid>!<iid>）时一并传下去 —— 它只在「产物还不存在、
    // 需要新建」时生效，作用是别把本地检出路径写成产物身份（否则 /api/files、历史记录按身份查不到它）。
    // 非 MR（payload 没有 storeRepo）的落盘口径一字不变。
    await saveJourney(journey, { key, repo: payload.storeRepo, overwriteManual });

    const modes = { agent: '本地 agent', model: '模型直连', rule: '本地规则（无模型）' };
    // 降级时来源必须如实写「本地规则」，不能声称是模型产出的（INV-7 来源真实）
    const source = journey.stats.degraded
      ? (modes[journey.mode] || '本地规则') + (journey.stats.degraded === 'order-by-path' ? '（逻辑顺序失败，按代码顺序）' : '')
      : (journey.mode === 'agent' ? modes.agent : modes.model);
    ctx.report(`完成：${journey.order.length} 步走读顺序（${journey.stats.modules} 个模块、` +
      `${journey.stats.knowledge} 条知识点` +
      (journey.stats.knowledgePatched ? `（其中 ${journey.stats.knowledgePatched} 条为补料补齐）` : '') + '，来源：' + source +
      (journey.model ? ` ${journey.model}` : '') + '）' +
      (journey.stats.degraded ? `；本次降级：${journey.stats.degraded}` : '') +
      (journey.stats.note ? `（原因：${journey.stats.note}）` : '') + '，已保存');
  }

  /**
   * v2.32：**每一次**用本地 agent 读代码前，都要把工作区对齐到「本次对比的 target 提交」。
   *
   * 为什么必须有这一层：取 diff 一直是 ref 语义（`git diff base...target`），但本地 agent 是
   * 按 cwd 读工作区的 —— 用户当前检出可能是别的分支、也可能是脏的。不备检出，agent Grep 出来的
   * 「事实」与用户眼前的 diff 不是同一版本：要么搜不到片段里的符号（回一段解释而不是 JSON），
   * 要么搜到同名符号的旧实现，把 why 写成另一个版本的理由。
   *
   * v2.25 只对 MR 任务做了这件事（`payload.mr` 存在才准备），本地仓库评审一字未改 ——
   * 那正是漏根因的地方：本地仓库评审同样可能不在 target 上。现在口径与说明侧
   * （explainer.js 的 isLocalRepo 判定）一致：只要有真实仓库路径（不是 gitlab-mr: 逻辑标识）
   * 且有可用 agent，就准备。一致时零开销（直接用工作区），不一致时建临时检出，用完全部回收。
   *
   * 建不出临时检出（只读仓库 / 磁盘 / 权限）时退回原目录，并把这一事实播报给用户、
   * 同时写进 payload.agentAligned=false（提示词据此说「不保证是 target 版本」）——
   * 宁可如实说「读的是工作区」，也不能让用户以为 agent 读的是这个提交。
   */
  async function runHandler(job, ctx) {
    // 配置只存在于本次调用栈，不能把凭证存进队列 payload。
    const payload = Object.assign({}, job.payload);
    const runner = payload.sourceToolId ? selectedTools([payload.sourceToolId], llm, agent)[0] : null;
    payload.agentCfg = runner ? (runner.kind === 'agent' ? runner.cfg : null) : agent?.agentConfig?.();
    payload.modelCfg = runner?.kind === 'model' ? runner.cfg : null;
    const repo = String(payload.repo || '');
    // v2.32：门槛从「只有 MR」放宽到「有真实本地仓库 + 有 agent」。
    // `gitlab-mr:<pid>!<iid>` 是产物身份，不是路径，准备检出没有意义（说明侧同一口径）。
    const isLocalRepo = !!(repo && !/^gitlab-mr:/.test(repo));
    if (!isLocalRepo || !agentReady(payload)) return runCore(payload, ctx);
    let ws = null;
    try {
      // ref 优先 target（对比的两个 ref 里 target 才是「读完之后的代码」）；
      // 没有 target 时退回 base，再没有就 HEAD（等价于「工作区就是目标」）。
      ws = await worktree.prepareAgentWorkspace({
        repo, ref: payload.target || payload.base || 'HEAD', key: payload.key
      });
      if (ws.warning) ctx.report(`⚠ ${ws.warning}`);
      else if (ws.mode === 'worktree') {
        ctx.report(`✓ 已把 ${String(payload.target || 'HEAD')} 提交检出到临时目录给 agent 读（不会动你的工作区）`);
      }
      payload.agentRepo = ws.dir || repo;
      // 只认「真的在 target 上」的两种情况：本来就一致（already-exact）或刚建好并校验过提交的临时检出。
      // 其余（preflight 失败 / 建不出来）都是「退回工作区」，提示词必须诚实降级成「不保证是 target」。
      payload.agentAligned = !!(ws.mode === 'worktree' || ws.reason === 'already-exact');
      return await runCore(payload, ctx);
    } finally {
      // 摘掉这个临时路径：它只在本次运行内有意义，留在 payload 里会把一个已删目录的绝对路径
      // 带进任务记录（队列若把 payload 落盘，用户/日志里看到的就是一个不存在的目录）。
      if (payload.agentRepo) delete payload.agentRepo;
      if ('agentAligned' in payload) delete payload.agentAligned;
      if (ws) {
        // 释放失败不该把已经生成好的旅程判成失败（目录由 worktree.gc 兜底回收）
        try { await worktree.releaseAgentWorkspace(ws); } catch (e) { /* silent-ok: 临时目录回收失败不影响产物 */ }
      }
    }
  }

  async function handler(job, ctx) {
    try {
      await runHandler(job, ctx);
    } catch (e) {
      // 任务失败要留可见原因（前端进度区直接展示），同时把 job.error 交给队列记录。
      // 错误信息可能带出凭据（例如 HTTP 客户端把 apiKey 拼进报错），一律先脱敏再展示。
      if (ctx && typeof ctx.report === 'function') ctx.report('走读旅程生成失败：' + reasonText(e.message));
      throw e;
    }
  }

  if (queue && typeof queue.on === 'function') queue.on('journey', handler);
  return { handler, collectHunks, SKELETON_RULES, MEAT_RULES };
}

module.exports = {
  createJourney,
  classifyKind,
  normalizeJourney,
  gapInfo,
  validateOrder,
  missingJourneyStages,
  // v2.24：六类细分降级（§5.3）—— 纯函数，供单测与 UI 直接引用同一份口径
  DEGRADE_KINDS,
  DEGRADE_KIND_WHY,
  degradedKindsOf,
  // 便于单测/复用的纯工具
  hunkListOf,
  sortByPath,
  headerSummary,
  hunkAt,
  moduleOf,
  isCommentOnly,
  changedLinesOf,
  normalizeKnowledge,
  normalizeModules,
  moduleNameOf,
  moduleNamesOf,
  isDirKeyModule,
  dirFallbackSummary,
  alignModules,
  dirKeyOf,
  planMeatBatches,
  meatBatchChars,
  fillModuleByPath: alignModules,
  mergeKnowledge,
  knowledgeWhyEmptyOf,
  slugOf,
  // v2.15.11 骨架分批（纯函数，便于单测）
  groupByFile,
  planInnerBatches,
  normalizeBatches,
  clampNote,
  scanQuotedIds,
  // v2.15.36 输出容错（纯函数，便于单测）
  pickIds,
  salvageOrder,
  resolveHunkKey,
  normalizeNodesPayload,
  skeletonBatchLimit,
  KINDS, LEVELS, GAP_LINES, BATCH_SIZE, KNOWLEDGE_MAX, MODULE_MAX, MODULE_N_MAX,
  JOURNEY_VERSION, SKELETON_BATCH, SKELETON_BATCH_ENV, NOTE_MAX, PATCH_HUNK_MAX,
  SKELETON_IN_TOKENS, PER_HUNK_IN_TOKENS, PER_HUNK_OUT_TOKENS,
  SKELETON_SYSTEM_BASE, SKELETON_RULES, SKELETON_SHAPE, MEAT_SYSTEM_BASE, MEAT_RULES, MEAT_SHAPE,
  SKELETON_FILE_RULES, SKELETON_FILE_SHAPE, SKELETON_BATCH_RULES, SKELETON_BATCH_SHAPE,
  PATCH_SYSTEM_BASE, PATCH_RULES, PATCH_SHAPE,
  // v2.32：三处 system 提示词改成「任务约束 + 工作区说明」的拼接形态 —— 工作区说明里要写进
  // target 与 agent 实际读的目录，不能是写死占位符的常量。纯函数，便于单测直接断言文案。
  exploreNote, systemOf
};
