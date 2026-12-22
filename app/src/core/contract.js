// core/contract.js —— v2 数据契约：Finding / Comment 的 schema 与校验
// 原则（M0 契约先行）：模型/引擎产出的结构化数据必须过这里的校验，校验失败一律拒收重试，
// 绝不把垃圾结构写进产物。产物 JSON 向后兼容 v1（只增字段，不改不删）。
'use strict';
const crypto = require('crypto');

const SEVERITIES = ['blocker', 'major', 'minor', 'info'];
const CATEGORIES = ['bug', 'security', 'performance', 'concurrency', 'style', 'design', 'test-missing'];
const CONFIDENCES = ['high', 'medium', 'low'];
const FINDING_STATUS = ['draft', 'adopted', 'dismissed'];
const COMMENT_TYPES = ['blocking', 'suggestion', 'question', 'note'];
const COMMENT_STATUS = ['published', 'resolved', 'dismissed'];

function cleanStr(v, maxLen) {
  const s = String(v == null ? '' : v).trim();
  return s.slice(0, maxLen || 4000);
}

// v2.15.29：给「会展示给用户」的长文本用 —— 超长要留痕（末尾加 …），不能静默切半句。
// 线上反馈：发现详情的「原始依据」停在一句「…明确写『等」，看着像界面没渲染完，其实是
// 这里按 200 字符硬切且不加省略号。契约层的截断必须让人看得出来，否则用户会怀疑功能坏了。
function cleanText(v, maxLen) {
  const s = String(v == null ? '' : v).trim();
  const n = maxLen || 4000;
  return s.length <= n ? s : s.slice(0, n - 1) + '…';
}

// 校验并规范化单条 Finding；返回 null 表示不可救药（拒收）
// v2.6.32：新增可选字段 evidence（判断依据，≤200 字）。产品文档与面板文案一直承诺「依据」，
// 但契约里没有承载字段 —— 现在补上。缺省空串、不因缺失而拒收（老模型不输出该字段，产物仍要能落库）。
function validateFinding(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const hunkId = String(raw.hunkId || '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(hunkId)) return null;
  const severity = String(raw.severity || '').toLowerCase();
  const category = String(raw.category || '').toLowerCase();
  const confidence = String(raw.confidence || 'medium').toLowerCase();
  const title = cleanText(raw.title, 120);
  if (!SEVERITIES.includes(severity) || !CATEGORIES.includes(category) || !CONFIDENCES.includes(confidence)) return null;
  if (!title) return null;
  return {
    hunkId,
    severity, category, confidence,
    title,
    description: cleanText(raw.description, 3000),
    // 依据是「能不能复核这条发现」的关键，200 字符经常把一句带引用的推理切半（v2.15.29 上调到 600）
    evidence: cleanText(raw.evidence, 600),
    suggestion: cleanText(raw.suggestion, 3000),
    detectedBy: String(raw.detectedBy || 'model'),
    // v2.15.22：对抗验证结果（质疑 + 仲裁）。可选：老的产物/未验证的发现没有这个字段。
    // 只保留结构化字段并逐项限长——模型输出可能很长，也可能是 HTML，直接落盘会撑大产物或注入面板。
    verification: (raw.verification && typeof raw.verification === 'object') ? {
      status: ['unverified', 'refuted', 'confirmed', 'need_confirm'].includes(String(raw.verification.status))
        ? String(raw.verification.status) : 'unverified',
      originalSeverity: cleanStr(raw.verification.originalSeverity, 20),
      finalSeverity: cleanStr(raw.verification.finalSeverity, 20),
      rule: cleanStr(raw.verification.rule, 40),
      note: cleanStr(raw.verification.note, 300),
      error: cleanStr(raw.verification.error, 300),
      verifier: raw.verification.verifier || null,
      judgedBy: raw.verification.judgedBy || null,
      facts: Array.isArray(raw.verification.facts) ? raw.verification.facts.slice(0, 10) : [],
      premises: Array.isArray(raw.verification.premises) ? raw.verification.premises.slice(0, 10) : [],
      counter: Array.isArray(raw.verification.counter) ? raw.verification.counter.slice(0, 8) : [],
      support: Array.isArray(raw.verification.support) ? raw.verification.support.slice(0, 8) : [],
      commands: Array.isArray(raw.verification.commands) ? raw.verification.commands.slice(0, 12) : [],
      verifiedAt: cleanStr(raw.verification.verifiedAt, 40),
      ms: Number(raw.verification.ms) || 0,
      // v2.28 **重要修复**：这里是白名单式重建 —— 没列出来的字段会被**静默丢掉**。
      // 实测事故：verify.js 精心产出的 timeline / toolTrace / 六态搜索状态 / 定级理由，
      // 全都在这一层被抹掉，界面永远显示「暂无过程记录」，看起来像功能没做。
      // 教训：凡是「产出端加了字段」，必须同时检查落库白名单，否则等于没做。
      degraded: raw.verification.degraded || null,
      // 六态搜索状态（『没查』『查不到』『查失败』必须能分开）
      counterSearch: raw.verification.counterSearch || null,
      supportSearch: raw.verification.supportSearch || null,
      // 定级理由（为什么是这个等级）
      severityDecision: raw.verification.severityDecision || null,
      // 审查时间线：只追加、每步留原文。体积由 verify.js 的 trimTimeline 在产出时已裁剪到 64KB，
      // 这里不再二次裁剪（二次裁剪会把 trimNote 的说明也削掉一半）。
      timeline: Array.isArray(raw.verification.timeline) ? raw.verification.timeline : []
    } : undefined,
    // v2.15.47：自动复核判定「不当作问题呈现」的标记。
    // 注意：**不删数据**，只标记 —— 静默消失会让人以为模型漏报，必须能在「已过滤」里查回来。
    suppressed: (raw.suppressed && typeof raw.suppressed === 'object') ? {
      by: cleanStr(raw.suppressed.by, 40),
      reason: ['refuted', 'unverified'].includes(String(raw.suppressed.reason))
        ? String(raw.suppressed.reason) : 'unverified',
      rule: cleanStr(raw.suppressed.rule, 40),
      note: cleanStr(raw.suppressed.note, 300),
      at: cleanStr(raw.suppressed.at, 40)
    } : undefined,
    status: FINDING_STATUS.includes(raw.status) ? raw.status : 'draft',
    foundAt: raw.foundAt || new Date().toISOString()
  };
}

// 批量校验：抽掉非法项，返回 {ok, findings, dropped}
// v2.6.32：缺 evidence 不拒收（老模型/agent 可能只输出 description）—— evidence 只在 validateFinding
// 里规范化（截断到 200 字、缺省空串），这里的拒收条件不变（锚点非法/枚举越界/标题为空）。
function validateFindings(list, validHunkIds) {
  const okIds = validHunkIds instanceof Set ? validHunkIds : null;
  const findings = [], dropped = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const f = validateFinding(raw);
    if (!f || (okIds && !okIds.has(f.hunkId))) { dropped.push(raw && raw.hunkId); continue; }
    findings.push(f);
  }
  return { ok: findings.length > 0, findings, dropped };
}

function severityRank(s) { return SEVERITIES.indexOf(s); }

// 评论（v2 在线评论内核；个人模式=本地评审笔记，团队模式=多用户评论）
// v2.1 扩展：parentId（回复线程）、mentions（@提及）、resolvedBy/resolvedAt（resolve 留痕）
function validateComment(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const hunkId = String(raw.hunkId || '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(hunkId)) return null;
  const type = String(raw.type || 'note').toLowerCase();
  if (!COMMENT_TYPES.includes(type)) return null;
  const body = cleanStr(raw.body, 8000);
  if (!body) return null;
  const id = String(raw.id || '').trim() || crypto.randomBytes(5).toString('hex');
  const parentId = raw.parentId ? String(raw.parentId).slice(0, 40) : null;
  const mentions = Array.isArray(raw.mentions)
    ? raw.mentions.map(m => String(m).slice(0, 32)).filter(Boolean).slice(0, 10)
    : [...new Set((body.match(/@[a-zA-Z0-9_\-\u4e00-\u9fa5]{2,32}/g) || []).map(m => m.slice(1)))];
  return {
    id: id.slice(0, 40),
    hunkId,
    file: cleanStr(raw.file, 500),
    type,
    author: String(raw.author || 'local').slice(0, 64),
    status: COMMENT_STATUS.includes(raw.status) ? raw.status : 'published',
    body,
    parentId,
    mentions,
    resolvedBy: raw.resolvedBy ? String(raw.resolvedBy).slice(0, 64) : null,
    resolvedAt: raw.resolvedAt || null,
    via: raw.via === 'ai' ? 'ai' : 'human',   // ai = AI 草稿采纳落库
    createdAt: raw.createdAt || new Date().toISOString()
  };
}

// 评论线程化：把拍平的 Comment[] 组织成 [{root, replies[], resolved}]；父评论不存在时按根评论兜底
function threadComments(list) {
  const roots = [];
  const byId = new Map();
  for (const c of Array.isArray(list) ? list : []) {
    if (!c || !c.id) continue;
    byId.set(c.id, c);
    if (!c.parentId || !byId.has(c.parentId)) roots.push({ root: c, replies: [] });
    else {
      const parent = byId.get(c.parentId);
      const thread = roots.find(r => r.root === parent || (parent.parentId && r.root.id === parent.parentId));
      if (thread) thread.replies.push(c);
      else roots.push({ root: c, replies: [] });
    }
  }
  for (const t of roots) t.resolved = t.root.status === 'resolved' || t.replies.some(r => r.status === 'resolved');
  return roots;
}

function commentsSummary(store) {
  const all = [];
  for (const list of Object.values((store && store.comments) || {})) {
    for (const c of list || []) all.push(c);
  }
  const threads = [];
  for (const list of Object.values((store && store.comments) || {})) threads.push(...threadComments(list));
  return {
    total: all.length,
    threads: threads.length,
    resolved: threads.filter(t => t.resolved).length,
    open: threads.length - threads.filter(t => t.resolved).length,
    mentions: all.flatMap(c => (c.mentions || []).map(m => ({ from: c.author, to: m, at: c.createdAt, body: c.body.slice(0, 80) })))
  };
}

// 产物结构 v2：在 v1 store 上仅追加 findings / comments 两个集合（向后兼容）
function ensureStoreShape(store) {
  if (!store.hunks) store.hunks = {};
  if (!store.rating) store.rating = null;
  if (!Array.isArray(store.ratingHistory)) store.ratingHistory = [];
  if (!store.contexts) store.contexts = {};
  if (!store.threads) store.threads = {};
  if (!store.sels) store.sels = {};
  if (!store.findings) store.findings = {};   // { [hunkId]: Finding[] }
  if (!store.comments) store.comments = {};   // { [hunkId]: Comment[] }
  // v2.15.31：说明与发现的多版本 —— 读取路径统一归一化（老产物自动折成 v1，不改写磁盘）。
  // 放在这里而不是各接口：所有读产物的入口都过 ensureStoreShape，漏一处就会出现
  // 「某个面板没有版本下拉」的割裂感。
  try { require('./versions').ensureStoreVersions(store); } catch (e) { /* silent-ok: 版本归一化失败不影响主流程，前端会按无版本渲染 */ }
  return store;
}

// 后台任务与评论处置可能从更早的产物开始写。由确认接口拥有的字段随最新记录合入，避免撤销被旧写复活。
function preserveCommentConfirmations(store, latest) {
  for (const [hid, comments] of Object.entries(latest?.comments || {})) {
    if (!store.contexts?.[hid] || !Array.isArray(comments)) continue;
    for (const current of comments) {
      if (current.confirmation?.source !== 'human_direct' && !current.confirmationHistory?.length) continue;
      store.comments ||= {};
      const rows = store.comments[hid] ||= [];
      const row = rows.find(c => c.id === current.id);
      if (row) {
        row.confirmation = current.confirmation;
        if (current.confirmationHistory) row.confirmationHistory = current.confirmationHistory;
      } else rows.push(current);
    }
  }
}

// 通用产物接口还服务只读深链。评级历史和补证必须服从报告的仓库授权。
function reviewForRatingAccess(store, allowed) {
  if (allowed) return store;
  const { ratingEvidence, testRuns, kbReferences, ...view } = store;
  const comments = Object.fromEntries(Object.entries(store.comments || {}).map(([hid, rows]) => [hid, !Array.isArray(rows) ? rows : rows.map(c => {
    if (!c || (!c.confirmationHistory && c.confirmation?.source !== 'human_direct')) return c;
    const { confirmation, confirmationHistory, ...comment } = c;
    return comment;
  })]));
  return { ...view, comments, rating: null, ratingHistory: [] };
}

// 复核后的「有效严重度」。复核命中反例 / 前提未验证时，verify.js 只把 finalSeverity
// 写进 verification（finding.severity 刻意保留原值用于追溯）；界面展示、排序、严重度计数、
// 报告/GitLab 回写必须以有效严重度为准，否则详情显示「严重 → 一般」，diff 徽章与报告仍按
// 「严重」计数（用户报障：复核降级后严重问题数量不变）。
function effectiveSeverity(f) {
  const orig = String((f && f.severity) || '').toLowerCase();
  if (!SEVERITIES.includes(orig)) return orig;
  const fin = String((f && f.verification && f.verification.finalSeverity) || '').toLowerCase();
  if (!SEVERITIES.includes(fin)) return orig;
  // 规则只允许维持或下调；数据异常时也不凭空升级（取更不严重的那个）。
  return severityRank(fin) >= severityRank(orig) ? fin : orig;
}

function findingsSummary(store) {
  const every = [];
  for (const list of Object.values((store && store.findings) || {})) {
    for (const f of list || []) every.push(f);
  }
  // v2.15.47：被自动复核过滤掉的不计入任何「待处理/按严重度」口径，
  // 否则界面会出现「说有 10 条，列表里只有 6 条」的错位。
  const suppressedAll = every.filter(f => f && f.suppressed);
  const all = every.filter(f => f && !f.suppressed);
  const bySeverity = { blocker: 0, major: 0, minor: 0, info: 0 };
  for (const f of all) {
    const s = effectiveSeverity(f);
    if (bySeverity[s] !== undefined) bySeverity[s]++;
  }
  const open = all.filter(f => f.status === 'draft');
  const adopted = all.filter(f => f.status === 'adopted');
  const dismissed = all.filter(f => f.status === 'dismissed');
  all.sort((a, b) => severityRank(effectiveSeverity(a)) - severityRank(effectiveSeverity(b)));
  return {
    total: all.length, bySeverity, open: open.length, adopted: adopted.length, dismissed: dismissed.length,
    all,
    // 被过滤的：数量 + 明细（前端「已过滤 N 条」与展开列表用它）
    suppressed: suppressedAll.length,
    suppressedRefuted: suppressedAll.filter(f => f.suppressed.reason === 'refuted').length,
    suppressedAll
  };
}

module.exports = {
  cleanText,
  SEVERITIES, CATEGORIES, CONFIDENCES, FINDING_STATUS, COMMENT_TYPES, COMMENT_STATUS,
  validateFinding, validateFindings, validateComment, severityRank, effectiveSeverity,
  ensureStoreShape, preserveCommentConfirmations, reviewForRatingAccess, findingsSummary, threadComments, commentsSummary
};
