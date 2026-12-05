// engine/impact.js —— 增量重生成的「影响集」计算（v2.26，零 LLM / 确定性 / 可单测）
//
// 为什么不用模型判断影响：模型没有仓库，只能凭「表面像不像」猜；而真正危险的影响恰恰是
// **表面不相似**的（配置键改名、返回值约定变了、共享状态被改）。这类影响模型看不出来，
// 看出来的又常常是误报。所以这一步必须确定性：
//   ① 从本次 diff 里提取「被改动的符号」（函数/类/字段/配置键/环境变量/API 路径/表名/事件名/模块）
//   ② 扫仓库找引用方（纯 Node 读文件 + 正则，不依赖 rg 二进制，零第三方依赖）
//   ③ 命中引用关系的改动进入影响集；判不出来的一律**保守算受影响**
//
// 用户口径（拍板）：明确变化的 diff 全量重新生成；未变动的 diff 要过一遍「有没有被影响」，
// **怀疑有影响就重新生成**（宁愿多跑，也不要给评审人看过期结论）。
//
// 说明侧与检查侧的边界不同（设计文档 §1.3）：
//   · 说明只回答「这处 diff 做了什么」→ 内容没变通常仍成立 → 重跑集 = 真实变化
//   · 检查回答「在当前仓库状态下有没有问题」→ 依赖整个仓库语义 → 重跑集 = 真实变化 + 依赖受影响
// 所以本模块同时给出 explain / check 两个集合，绝不合成一个。
'use strict';

const fs = require('fs');
const path = require('path');
const { normalizeChangedLines } = require('../core/anchor');

// ---- 扫描上限（防止在超大仓库里把一次 webhook 拖死）----
const SCAN_MAX_FILES = 4000;
const SCAN_MAX_FILE_BYTES = 512 * 1024;
const SCAN_MAX_TOTAL_BYTES = 40 * 1024 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'out', 'target', 'vendor',
  '__pycache__', '.venv', 'venv', 'coverage', '.idea', '.vscode', '.next', '.nuxt', '.cache', '.argus']);
// 参与扫描的文件类型：只搜「可能承载引用」的源码/配置，不搜图片/二进制/大日志
const SCAN_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue', '.svelte',
  '.py', '.go', '.java', '.kt', '.kts', '.rs', '.rb', '.php', '.cs', '.c', '.h', '.cc', '.cpp', '.hpp',
  '.sql', '.sh', '.bash', '.yml', '.yaml', '.json', '.toml', '.ini', '.conf', '.env', '.properties', '.xml']);

// 太常见的名字不参与「引用命中」判定：它们会把影响面糊成「全部」，
// 反而让保守兜底失去意义（保守兜底留给「真的判不出来」）。
const GENERIC_NAMES = new Set(['data', 'item', 'items', 'list', 'result', 'results', 'value', 'values',
  'name', 'type', 'index', 'count', 'total', 'error', 'errors', 'msg', 'message', 'key', 'keys',
  'self', 'this', 'true', 'false', 'null', 'none', 'undefined', 'string', 'number', 'object', 'array',
  'main', 'test', 'tests', 'init', 'setup', 'run', 'start', 'stop', 'load', 'save', 'read', 'write',
  'get', 'set', 'add', 'put', 'del', 'delete', 'update', 'create', 'close', 'open', 'send', 'call',
  'args', 'opts', 'options', 'config', 'params', 'props', 'state', 'props', 'ctx', 'req', 'res']);

// ============================================================================
// ① 从 diff 提取「被改动的符号」
// 规则集（每条都是保守的：宁多提，不漏提；提错的代价只是多跑几处检查）
// ============================================================================
const RULES = [
  // ---- 声明类（局部/全局都可能有引用方）----
  { kind: 'decl', re: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/ },
  { kind: 'decl', re: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/ },
  { kind: 'decl', re: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\(|function|\w+\s*=>)/ },
  { kind: 'decl', re: /^\s*(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/ },
  { kind: 'decl', re: /^\s*(?:public\s+|private\s+|protected\s+|static\s+|final\s+|override\s+)*(?:[\w<>[\]]+\s+)([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?:\{|=>)/ },
  // ---- 其它语言 ----
  { kind: 'decl', re: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/ },                                   // python
  { kind: 'decl', re: /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/ },                              // go
  { kind: 'decl', re: /^\s*type\s+([A-Za-z_]\w*)\s+(?:struct|interface)\b/ },                            // go
  { kind: 'decl', re: /^\s*(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)/ },                        // rust
  // ---- 导出面变化（影响面最大）----
  { kind: 'export', re: /^\s*module\.exports\.([A-Za-z_$][\w$]*)\s*=/ },
  { kind: 'export', re: /^\s*exports\.([A-Za-z_$][\w$]*)\s*=/ },
  { kind: 'export', re: /^\s*export\s*\{([^}]*)\}/ },
  // ---- 模块依赖（导入/导出路径变了，所有引用方都要看一眼）----
  { kind: 'module', re: /(?:require\s*\(\s*|from\s+|import\s+)['"]([^'"]+)['"]/ },
  // ---- 配置键 / 环境变量（最容易「表面不相似」的一类）----
  { kind: 'config', re: /process\.env\.([A-Za-z_][\w]*)/ },
  { kind: 'config', re: /ENV\[['"]([A-Za-z_][\w]*)['"]\]/ },
  { kind: 'config', re: /['"]([a-zA-Z_][\w.]{2,})['"]\s*:\s*[^,}\]]/ },                                  // "someKey": value
  // ---- API 路径 / 事件名 / 表名 ----
  { kind: 'api', re: /['"`](\/[\w\-\/:{}]{2,})['"`]/ },
  { kind: 'event', re: /['"]([a-z][\w-]*[:.][\w.:-]{2,})['"]/i },
  { kind: 'table', re: /\b(?:FROM|INTO|UPDATE|JOIN)\s+([A-Za-z_][\w.]*)/i },
  { kind: 'table', re: /\.(?:table|collection|from)\(\s*['"]([A-Za-z_][\w.]*)['"]/ }
];

// 这些 kind 属于「全局型」：搜不到引用也**不能**认为无影响（可能被配置驱动 / 动态调用 / 反射）
const GLOBAL_KINDS = new Set(['export', 'module', 'config', 'api', 'event']);

function isInterestingName(n) {
  if (!n) return false;
  const s = String(n).trim();
  if (s.length < 3 || s.length > 120) return false;
  if (/^\d+$/.test(s)) return false;
  if (GENERIC_NAMES.has(s.toLowerCase())) return false;
  return true;
}

/**
 * 从一批 hunk 里提取「被改动的符号」。
 * 只看变更行（+ / -），上下文行不算 —— 否则等于把整份 diff 都当变化。
 * @param {Array<{id:string, file:string, diffText:string}>} hunks
 * @returns {{symbols: Array<{name:string, kind:string, hunkId:string, file:string}>, files: string[]}}
 */
function extractChangedSymbols(hunks) {
  const out = [];
  const seen = new Set();
  const files = [];
  for (const h of hunks || []) {
    if (h && h.file && !files.includes(h.file)) files.push(h.file);
    const lines = normalizeChangedLines(String((h && h.diffText) || '').split('\n'));
    for (const line of lines) {
      // normalizeChangedLines 已经去掉了 +/- 前缀与行尾空白
      for (const rule of RULES) {
        const m = rule.re.exec(line);
        if (!m) continue;
        // export { a, b, c } 要拆成多个名字
        const names = rule.kind === 'export' && /[{,]/.test(m[1] || '')
          ? String(m[1]).split(',').map(x => x.trim().split(/\s+as\s+/).pop())
          : [m[1]];
        for (const raw of names) {
          const name = String(raw || '').trim();
          if (!isInterestingName(name)) continue;
          const k = rule.kind + '\u0001' + name;
          if (seen.has(k)) continue;
          seen.add(k);
          out.push({ name, kind: rule.kind, hunkId: h.id, file: h.file });
        }
      }
    }
  }
  return { symbols: out, files };
}

// ============================================================================
// ② 仓库文本扫描（纯 Node，可注入 reader 便于单测）
// ============================================================================
function defaultLister(root) {
  const files = [];
  let totalBytes = 0;
  let truncated = false;
  const walk = (dir) => {
    if (truncated) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        walk(full);
        if (truncated) return;
        continue;
      }
      if (!ent.isFile()) continue;
      if (!SCAN_EXT.has(path.extname(ent.name).toLowerCase())) continue;
      let size = 0;
      try { size = fs.statSync(full).size; } catch (e) { continue; }
      if (size > SCAN_MAX_FILE_BYTES) continue;
      if (files.length >= SCAN_MAX_FILES || totalBytes + size > SCAN_MAX_TOTAL_BYTES) { truncated = true; return; }
      totalBytes += size;
      files.push(full);
    }
  };
  walk(root);
  return { files, truncated };
}

function readTextSafe(file) {
  try {
    const buf = fs.readFileSync(file);
    if (buf.includes(0)) return '';           // 二进制（含 0 字节）不参与文本匹配
    return buf.toString('utf8');
  } catch (e) {
    return '';
  }
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 搜索每个符号的引用文件。
 * @param {{root:string, symbols:Array, lister?:Function, reader?:Function}} input
 * @returns {{hits: Object<string, string[]>, scanned:number, truncated:boolean, ok:boolean, error:string}}
 */
function searchSymbolRefs(input) {
  const x = input || {};
  const root = String(x.root || '');
  const symbols = Array.isArray(x.symbols) ? x.symbols : [];
  const res = { hits: {}, scanned: 0, truncated: false, ok: false, error: '' };
  if (!root) { res.error = '没有可读的仓库目录'; return res; }
  try {
    if (!fs.statSync(root).isDirectory()) { res.error = '仓库目录不可读'; return res; }
  } catch (e) { res.error = '仓库目录不可读：' + (e.message || e); return res; }

  const lister = x.lister || defaultLister;
  const reader = x.reader || readTextSafe;
  let list;
  try { list = lister(root); } catch (e) { res.error = '遍历仓库失败：' + (e.message || e); return res; }
  res.truncated = !!list.truncated;
  // 每个符号预编译一个「整词」正则：避免 `foo` 命中 `foobar` 造成大面积误判
  const pats = symbols.map(s => ({
    name: s.name,
    re: new RegExp('(^|[^A-Za-z0-9_$])' + escapeRe(s.name) + '([^A-Za-z0-9_$]|$)', 'm')
  }));
  for (const file of list.files) {
    const text = reader(file);
    if (!text) continue;
    res.scanned++;
    const rel = String(file).startsWith(root) ? String(file).slice(root.length).replace(/^[\\/]+/, '') : String(file);
    for (const p of pats) {
      if (!p.re.test(text)) continue;
      if (!res.hits[p.name]) res.hits[p.name] = [];
      if (res.hits[p.name].length < 200) res.hits[p.name].push(rel.split(path.sep).join('/'));
    }
  }
  res.ok = true;
  return res;
}

// ============================================================================
// ③ 判定影响集
// ============================================================================
/**
 * @param {{hunks:Array, changedIds:string[], repoPath:string, lister?:Function, reader?:Function}} input
 *        hunks = 当前 diff 的全部改动；changedIds = 明确变化的（内容变了 / 新出现的）
 * @returns {{
 *   ok:boolean, inconclusive:boolean, reason:string,
 *   symbols:Array, explain:string[], check:string[],
 *   reasons:Object<string,string[]>, scan:{scanned:number, truncated:boolean}
 * }}
 *   explain = 说明重跑集（真实变化）；check = 检查重跑集（真实变化 + 依赖受影响 + 同文件其他 + 判不出来的）
 */
function analyzeImpact(input) {
  const x = input || {};
  const hunks = Array.isArray(x.hunks) ? x.hunks : [];
  const changedSet = new Set((x.changedIds || []).map(String));
  const changed = [];
  const candidates = [];
  for (const h of hunks) {
    if (changedSet.has(String(h.id))) changed.push(h);
    else candidates.push(h);
  }
  const out = {
    ok: true, inconclusive: false, reason: '',
    symbols: [], explain: [], check: [],
    reasons: {}, scan: { scanned: 0, truncated: false }
  };
  for (const id of changedSet) {
    if (hunks.some(h => String(h.id) === id)) out.explain.push(id);
  }
  out.check = out.explain.slice();
  const addReason = (id, why) => {
    if (!out.reasons[id]) out.reasons[id] = [];
    if (!out.reasons[id].includes(why)) out.reasons[id].push(why);
    if (!out.check.includes(id)) out.check.push(id);
  };

  if (!candidates.length) return out;   // 没有「内容未变」的改动 → 只需重跑明确变化的那批

  // 同文件其他改动：检查侧一律受影响（同一文件的改动最容易互相影响，且不看无法排除）
  const changedFiles = new Set(changed.map(h => h.file));
  const sameFileCands = [];
  for (const c of candidates) {
    if (changedFiles.has(c.file)) { sameFileCands.push(c); addReason(String(c.id), '同文件内还有别的改动'); }
  }

  const ex = extractChangedSymbols(changed);
  out.symbols = ex.symbols;
  // 提取不到任何符号（纯字面量/逻辑调整）→ 判不出依赖 → 保守：所有未变动的改动都受影响
  if (!ex.symbols.length) {
    out.inconclusive = true;
    out.reason = '本次改动提取不到可用于追踪依赖的符号，无法判断影响面';
    for (const c of candidates) addReason(String(c.id), '无法判断依赖，保守重跑');
    return out;
  }

  const found = searchSymbolRefs({ root: x.repoPath, symbols: ex.symbols, lister: x.lister, reader: x.reader });
  out.scan = { scanned: found.scanned, truncated: found.truncated };
  if (!found.ok) {
    out.inconclusive = true;
    out.reason = found.error || '仓库扫描失败';
    for (const c of candidates) addReason(String(c.id), '仓库扫描失败，保守重跑');
    return out;
  }

  // 符号 → 引用文件集合
  const refFiles = new Map();
  for (const s of ex.symbols) refFiles.set(s.name, new Set(found.hits[s.name] || []));
  const globalUnresolved = ex.symbols
    .filter(s => GLOBAL_KINDS.has(s.kind) && (found.hits[s.name] || []).length === 0)
    .map(s => s.name);

  for (const c of candidates) {
    const file = String(c.file || '');
    if (sameFileCands.includes(c)) continue;   // 已命中同文件规则
    // ① 该 hunk 的文本里直接引用了变化符号
    const text = String(c.diffText || '');
    for (const s of ex.symbols) {
      const word = new RegExp('(^|[^A-Za-z0-9_$])' + escapeRe(s.name) + '([^A-Za-z0-9_$]|$)');
      if (!word.test(text)) continue;
      addReason(String(c.id), `引用了本次改动的 ${s.kind}「${s.name}」`);
      break;
    }
    if (out.check.includes(String(c.id))) continue;
    // ② 该 hunk 所在文件里出现了变化符号的引用（跨文件的依赖闭包）
    for (const s of ex.symbols) {
      const hits = refFiles.get(s.name);
      if (!hits || !hits.has(file)) continue;
      addReason(String(c.id), `所在文件引用了本次改动的 ${s.kind}「${s.name}」`);
      break;
    }
    if (out.check.includes(String(c.id))) continue;
    // ③ 全局型符号（导出/模块/配置键/API 路径/事件名）搜不到引用 → 不能被配置驱动 / 动态调用排除
    if (globalUnresolved.length) {
      addReason(String(c.id), `无法排除「${globalUnresolved.slice(0, 3).join('、')}」的配置/动态引用，保守重跑`);
      continue;
    }
    // ④ 扫到上限（大仓库没扫完）→ 判不了
    if (found.truncated) addReason(String(c.id), '仓库过大未扫完，保守重跑');
  }
  if (found.truncated && candidates.some(c => !out.check.includes(String(c.id)))) {
    out.inconclusive = true;
    out.reason = '仓库过大，引用扫描未完成';
  }
  if (globalUnresolved.length && !out.inconclusive) {
    out.inconclusive = true;
    out.reason = `有 ${globalUnresolved.length} 个全局型符号找不到引用（可能被配置或动态调用）`;
  }
  return out;
}

// ============================================================================
// ④ 规划书（进度文案 / 产物 stats / 两侧共用）
// ============================================================================
function buildPlan(o) {
  const x = o || {};
  const changed = (x.changed || []).map(String);
  const explain = (x.explain || []).map(String);
  const check = (x.check || []).map(String);
  const plan = {
    mode: x.mode === 'full' ? 'full' : 'incremental',
    changed,
    explain: explain.length ? explain : changed.slice(),
    check: check.length ? check : changed.slice(),
    migrated: Array.isArray(x.migrated) ? x.migrated : [],
    symbols: Array.isArray(x.symbols) ? x.symbols : [],
    reasons: x.reasons && typeof x.reasons === 'object' ? x.reasons : {},
    inconclusive: !!x.inconclusive,
    reason: String(x.reason || ''),
    scan: x.scan || null,
    error: String(x.error || '')
  };
  plan.summary = summarize(plan);
  return plan;
}

/** 进度与产物里那句人话（I6：几处直接变化 / 几处迁移复用 / 几处受影响重跑） */
function summarize(plan) {
  const p = plan || {};
  const changed = (p.changed || []).length;
  const migrated = (p.migrated || []).length;
  const explain = (p.explain || []).length;
  const check = (p.check || []).length;
  const affected = Math.max(0, check - explain);
  const moveNote = migrated ? `，${migrated} 处只是行号变动（已按内容认领、评论与发现没有丢）` : '';
  if (p.mode === 'full') return `全量：本次 ${changed} 处改动全部重新生成说明与检查${moveNote}`;
  if (p.error) return `增量规划失败（${p.error}）：本次按全量重新生成${moveNote}`;
  const tail = p.inconclusive ? `（${p.reason || '依赖关系判不出来'}，已按保守口径扩大重跑范围）` : '';
  if (!check || check === explain) {
    return `增量：${changed} 处明确变化，没有别的改动受影响 → 重新生成说明与检查各 ${explain} 处${moveNote}${tail}`;
  }
  return `增量：${changed} 处明确变化，另判定 ${affected} 处受本次改动影响 → 说明重跑 ${explain} 处、检查重跑 ${check} 处${moveNote}${tail}`;
}

module.exports = {
  extractChangedSymbols, searchSymbolRefs, analyzeImpact, buildPlan, summarize,
  RULES, GLOBAL_KINDS, GENERIC_NAMES,
  SCAN_MAX_FILES, SCAN_MAX_FILE_BYTES, SCAN_MAX_TOTAL_BYTES, SCAN_EXT, SKIP_DIRS
};
