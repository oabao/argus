// engine/impact.js —— 增量重生成的「影响集」计算（v2.27，零 LLM / 确定性 / 可单测）
//
// 为什么不用模型判断影响：模型没有仓库，只能凭「表面像不像」猜；而真正危险的影响恰恰是
// **表面不相似**的（配置键改名、返回值约定变了、共享状态被改）。这类影响模型看不出来，
// 看出来的又常常是误报。所以这一步必须确定性。
//
// ============================================================================
// v2.27 的核心变更：判定单位从「diff 改动」改成「函数」
// ============================================================================
// 依据 docs/增量影响判定规范.md 第一章。为什么必须改：
//
//   - if (retry < 3) {
//   + if (retry < 5) {
//
// 以「改动」为单位看，这处改动没有引入新符号、没改签名、没改配置键 —— 按字面引用做关联，
// 它「什么都没影响」。但它的实际影响是**所在函数的行为变了**（重试 3 次 → 5 次），
// 凡依赖这个函数返回值 / 耗时 / 副作用的下游都可能受影响。
//
// 所以现在的流程是：
//   diff hunk → 定位它所在的**函数** F（1.4 的四级降级）→ F 的行为是否变化 → 以 F 为单位做关联
//   关联的载体是**调用链**与**结构化描述**（第二章策略 B/C/D），不是 diff 文本的字面相似度。
//
// 模块分工（同一个文件内按 §号分节，便于定位）：
//   §1 语言规则与定义行识别        —— 函数如何被认出来
//   §2 函数定位（1.4 四级降级）    —— hunk → 函数
//   §3 行为变化判定（1.3 规则 2）  —— 注释/格式化/局部重命名 vs 真的改行为
//   §4 公共契约识别（第二章 E）    —— 触及契约无条件全量
//   §5 结构化描述（第三章）        —— 版本化 JSON + evidence，来源按 3.2 优先级
//   §6 静态扫描（v2.26 保留）      —— 符号提取 + 引用扫描（可注入 reader，便于单测）
//   §7 调用链（策略 C）            —— 流程图产物优先，静态扫描兜底
//   §8 四种策略 A/B/C/D + 规模闸门 E
//   §9 安全阀（第四章 9 条）
//   §10 主流程 analyzeImpact       —— 判定记录（6.6）随结果一起落出
//   §11 规划书（进度文案）
//
// 平台不编译不执行、零第三方依赖：函数定位靠「缩进 + 花括号配平 + 定义行正则」，
// 聚类靠 engine/impactCluster.js 里的纯 JS 实现（含图社区发现）。
'use strict';

const fs = require('fs');
const path = require('path');
const { normalizeChangedLines } = require('../core/anchor');
const repoKeyLib = require('../core/repoKey');
const clusterLib = require('./impactCluster');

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

// 变动比例闸门的分母下限：少于这么多个可见文件时，「盘上文件数」不能当仓库规模用
// （MR 检出目录是 base 分支的样子；几个文件的仓库里 1 处改动就是 20%+）。
// 详见 analyzeImpact 里 scale 段的注释。
const RATIO_MIN_DENOM = 50;

// 太常见的名字不参与「引用命中」判定：它们会把影响面糊成「全部」，
// 反而让保守兜底失去意义（保守兜底留给「真的判不出来」）。
const GENERIC_NAMES = new Set(['data', 'item', 'items', 'list', 'result', 'results', 'value', 'values',
  'name', 'type', 'index', 'count', 'total', 'error', 'errors', 'msg', 'message', 'key', 'keys',
  'self', 'this', 'true', 'false', 'null', 'none', 'undefined', 'string', 'number', 'object', 'array',
  'main', 'test', 'tests', 'init', 'setup', 'run', 'start', 'stop', 'load', 'save', 'read', 'write',
  'get', 'set', 'add', 'put', 'del', 'delete', 'update', 'create', 'close', 'open', 'send', 'call',
  'args', 'opts', 'options', 'config', 'params', 'props', 'state', 'ctx', 'req', 'res']);

// 判定记录里的安全阀编号（第四章 9 条，编号固定，便于事后核对）——
// 文案与规范表格一一对应，不要改写顺序。
const SAFE_VALVES = {
  1: 'contract',                    // 触及公共契约
  2: 'function-unlocated',          // 无法定位改动所在函数
  3: 'no-evidence',                 // 结构化描述缺失 / 缺 evidence
  4: 'callchain-incomplete',        // 调用链不完整（策略 C 任一侧取不全）
  5: 'scan-truncated',              // 仓库扫描被截断
  6: 'agent-failed',                // agent / 模型失败、超时、非法 JSON
  7: 'low-confidence',              // 判定置信度低于阈值
  8: 'scale-exceeded',              // 变更规模超过前置阈值（策略 E）
  9: 'cluster-member-no-evidence'   // 聚类命中但簇内存在证据不足的成员
};

// ============================================================================
// §1 语言规则与定义行识别
// ============================================================================
const LANG_BY_EXT = {
  '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.jsx': 'js', '.ts': 'js', '.tsx': 'js', '.vue': 'js', '.svelte': 'js',
  '.py': 'py', '.go': 'go', '.java': 'java', '.kt': 'java', '.kts': 'java', '.cs': 'java', '.php': 'java',
  '.rs': 'rust', '.rb': 'rb',
  '.c': 'c', '.h': 'c', '.cc': 'c', '.cpp': 'c', '.hpp': 'c'
};

function langOf(file) {
  return LANG_BY_EXT[path.extname(String(file || '')).toLowerCase()] || 'js';
}

// 缩进型语言（py/rb）用缩进判定归属；花括号型语言用配平判定归属。
const INDENT_LANGS = new Set(['py', 'rb']);

// 控制关键字：`if (x) {` 这样的行也满足「标识符 + 括号 + 花括号」的形状，必须排除，
// 否则任何改动都会被归到最近的 if 块上（比 hunk 粒度更糟）。
const CONTROL_WORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'else', 'do', 'try', 'finally',
  'return', 'function', 'await', 'new', 'typeof', 'case', 'default', 'with', 'synchronized', 'using',
  'foreach', 'unless', 'elif']);

const RESERVED_TYPES = new Set(['void', 'int', 'long', 'short', 'byte', 'char', 'float', 'double', 'boolean',
  'bool', 'string', 'String', 'Object', 'var', 'let', 'const', 'auto', 'dynamic', 'any', 'number', 'unknown']);

const DEF_PATTERNS = [
  // JS / TS：function / class / 箭头函数赋值
  { langs: ['js'], re: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/ },
  { langs: ['js'], re: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, cls: true },
  { langs: ['js'], re: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[\w$]+\s*=>)/ },
  // JS / TS：类方法（`create(req) {` / `async create(req) {` / `get x() {`）
  { langs: ['js', 'java', 'c'], re: /^\s*(?:(?:public|private|protected|static|async|get|set|override|virtual|internal|final|abstract|synchronized|readonly)\s+)*\*?\s*([A-Za-z_$][\w$]*)\s*\([^;{}]*\)\s*\{\s*$/ },
  // Python
  { langs: ['py'], indent: true, re: /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/ },
  // Go
  { langs: ['go'], re: /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/ },
  // Java / Kotlin / C# / C++：`public Order create(Order o) throws X {`
  { langs: ['java'], re: /^\s*(?:(?:public|private|protected|internal|static|final|abstract|synchronized|override|open|suspend|virtual|async|sealed)\s+)*[\w<>\[\],.?\s]*?([A-Za-z_$][\w$]*)\s*\([^;{}]*\)\s*(?:throws\s+[\w,.\s]+)?\{\s*$/ },
  // Rust
  { langs: ['rust'], indent: true, re: /^(\s*)(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/ },
  // Ruby
  { langs: ['rb'], indent: true, re: /^(\s*)def\s+(?:self\.)?([A-Za-z_]\w*[?!=]?)/ }
];

const CLASS_PATTERNS = [
  { langs: ['js'], re: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/ },
  { langs: ['java'], re: /^\s*(?:(?:public|private|protected|internal|static|final|abstract|sealed)\s+)*(?:class|interface|enum|record|struct|object)\s+([A-Za-z_$][\w$]*)/ },
  { langs: ['py'], indent: true, re: /^(\s*)class\s+([A-Za-z_]\w*)/ },
  { langs: ['rust'], indent: true, re: /^(\s*)(?:pub\s+)?(?:struct|enum|trait|impl)\s+([A-Za-z_]\w*)/ },
  { langs: ['go'], re: /^\s*type\s+([A-Za-z_]\w*)\s+(?:struct|interface)\b/ }
];

function indentWidth(line) {
  const s = String(line || '');
  let w = 0;
  for (const ch of s) {
    if (ch === ' ') w += 1;
    else if (ch === '\t') w += 4;
    else break;
  }
  return w;
}

/** 去掉行内注释与字符串内容：括号配平必须只看代码，否则 `"}"` 会毁掉整个作用域判定 */
function stripNonCode(line) {
  return String(line == null ? '' : line)
    .replace(/\/\/.*$/, '')
    .replace(/\/\*.*?\*\//g, '')
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, '``');
}

function braceDelta(line) {
  const s = stripNonCode(line);
  let d = 0;
  for (const ch of s) { if (ch === '{') d++; else if (ch === '}') d--; }
  return d;
}

/**
 * 判断一行是否是定义行。
 * @param {string} line
 * @param {string} lang
 * @returns {?{name:string, indent:(number|null), isClass:boolean}}
 */
function matchDef(line, lang) {
  const text = String(line == null ? '' : line);
  if (!text.trim()) return null;
  for (const p of DEF_PATTERNS) {
    if (!p.langs.includes(lang)) continue;
    const m = p.re.exec(text);
    if (!m) continue;
    const name = p.indent ? m[2] : m[1];
    if (!name) continue;
    if (CONTROL_WORDS.has(name)) continue;
    if (RESERVED_TYPES.has(name)) continue;
    // `catch (e) {` / `else {` 之类：名字后面紧跟括号但名本身是关键字，上面已排除
    return { name, indent: p.indent ? indentWidth(m[1]) : null, isClass: false };
  }
  return null;
}

function matchClassDef(line, lang) {
  const text = String(line == null ? '' : line);
  for (const p of CLASS_PATTERNS) {
    if (!p.langs.includes(lang)) continue;
    const m = p.re.exec(text);
    if (!m) continue;
    const name = p.indent ? m[2] : m[1];
    if (name) return { name, indent: p.indent ? indentWidth(m[1]) : null };
  }
  return null;
}

/** 花括号型语言：从 defLine 开始的作用域是否覆盖 targetLine */
function braceBlockContains(lines, defLine, targetLine, lang) {
  let depth = 0;
  let opened = false;
  for (let i = defLine; i <= targetLine && i < lines.length; i++) {
    depth += braceDelta(lines[i]);
    if (depth > 0) opened = true;
    if (opened && depth <= 0) {
      // 作用域在 targetLine 之前就闭合了 → 不覆盖
      return i >= targetLine;
    }
  }
  return opened;
}

/** 缩进型语言：找 defLine 之后第一行缩进 ≤ 定义行的非空行，作为作用域结束 */
function indentBlockRange(lines, defLine) {
  const base = indentWidth(lines[defLine]);
  for (let i = defLine + 1; i < lines.length; i++) {
    const l = lines[i];
    if (!String(l).trim()) continue;
    if (indentWidth(l) <= base) return { endLine: i - 1 };
  }
  return { endLine: lines.length - 1 };
}

/**
 * 从 lineIdx 向上找最近的、且作用域覆盖 lineIdx 的定义行；花括号型语言再往上找出类名做限定。
 * @param {string[]} lines
 * @param {number} lineIdx 0 基
 * @param {string} lang
 * @returns {?{name:string, startLine:number, endLine:number, defLine:number}}
 *          startLine / endLine 为 1 基（给 evidence 用）
 */
function findEnclosing(lines, lineIdx, lang) {
  if (!lines.length) return null;
  const idx = Math.min(Math.max(0, lineIdx), lines.length - 1);
  const isIndent = INDENT_LANGS.has(lang);
  const targetIndent = indentWidth(lines[idx]);
  for (let i = idx; i >= Math.max(0, idx - 400); i--) {
    const d = matchDef(lines[i], lang);
    if (!d) continue;
    let endLine;
    if (isIndent) {
      if (i !== idx && !(d.indent < targetIndent)) continue;
      endLine = indentBlockRange(lines, i).endLine;
    } else {
      // 改动行本身就是定义行（单行函数 `function f(){ … }` 也算）→ 它自己就是判定单位
      if (i !== idx && !braceBlockContains(lines, i, idx, lang)) continue;
      // 花括号型：配平回到 0 的那一行就是结束行
      let depth = 0;
      let end = lines.length - 1;
      for (let j = i; j < lines.length; j++) {
        depth += braceDelta(lines[j]);
        if (depth <= 0 && j > i) { end = j; break; }
      }
      endLine = end;
    }
    // 限定名：再往上找类；只有花括号型有可靠的块归属，缩进型只在能确认缩进更浅时才拼
    let qualifier = '';
    for (let j = i - 1; j >= Math.max(0, i - 400); j--) {
      const c = matchClassDef(lines[j], lang);
      if (!c) continue;
      let ok;
      if (isIndent) ok = c.indent < d.indent;
      else ok = braceBlockContains(lines, j, i, lang);
      if (!ok) continue;
      qualifier = c.name;
      break;
    }
    return {
      name: qualifier ? qualifier + '.' + d.name : d.name,
      defLine: i,
      startLine: i + 1,
      endLine: endLine + 1
    };
  }
  return null;
}

// ============================================================================
// §2 函数定位（规范 1.4 的四级降级）
// ============================================================================
const HUNK_HEADER_RE = /^@@\s*-(\d+)(?:,(\d+))?\s*\+(\d+)(?:,(\d+))?\s*@@(.*)$/;

function parseHunkHeader(header) {
  const m = HUNK_HEADER_RE.exec(String(header == null ? '' : header));
  if (!m) return null;
  return {
    oldStart: Number(m[1]), oldCount: m[2] === undefined ? 1 : Number(m[2]),
    newStart: Number(m[3]), newCount: m[4] === undefined ? 1 : Number(m[4]),
    tail: m[5] || ''
  };
}

/** hunk 头可能被 normalizeHeader 削掉了尾巴，也可能夹在 diffText 里 —— 两处都找 */
function findHeader(header, diffText) {
  const direct = parseHunkHeader(header);
  if (direct) return direct;
  for (const line of String(diffText == null ? '' : diffText).split(/\r?\n/)) {
    const h = parseHunkHeader(line);
    if (h) return h;
  }
  return null;
}

/** 从 hunk 头尾巴里取函数名（Git 常带；`@@ ... @@ function foo() {` / `@@ ... @@ class A#m`） */
function nameFromHeaderTail(tail) {
  const t = String(tail == null ? '' : tail).trim();
  if (!t) return '';
  let m = /(?:function|def|func|fn|class|sub|method)\s+\*?\s*([A-Za-z_$][\w$]*)/.exec(t);
  if (m) return m[1];
  m = /([A-Za-z_$][\w$]*)\s*\(/.exec(t);
  if (m && !CONTROL_WORDS.has(m[1]) && !RESERVED_TYPES.has(m[1])) return m[1];
  m = /([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+)/.exec(t);
  return m ? m[1] : '';
}

/** diff 正文（按 +/-/空格前缀解析）：返回变更行与新侧行号锚点 */
function parseDiffBody(diffText, hunk) {
  const lines = String(diffText == null ? '' : diffText).split(/\r?\n/);
  const added = [];
  const removed = [];
  let cur = hunk && Number.isFinite(hunk.newStart) ? hunk.newStart : null;
  let firstChangedLine = null;
  for (const raw of lines) {
    if (!raw) continue;
    if (/^(diff --git|index |--- |\+\+\+ |new file mode|deleted file mode|rename (from|to)|similarity index|\\ No newline)/.test(raw)) continue;
    if (HUNK_HEADER_RE.test(raw)) continue;
    const sign = raw[0];
    const text = raw.slice(1);
    if (sign === '+') { added.push(text); if (cur != null && firstChangedLine == null) firstChangedLine = cur; if (cur != null) cur++; continue; }
    if (sign === '-') { removed.push(text); continue; }
    if (sign === ' ') { if (cur != null) cur++; continue; }
    // 没有前缀（单测里手写的 diffText）——按变更行处理
    added.push(raw);
    if (cur != null && firstChangedLine == null) firstChangedLine = cur;
  }
  return { added, removed, firstChangedLine };
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 在文件里按文本找第一处出现（无 hunk 头时用它把改动行落到行号上） */
function findLineByText(lines, needles) {
  const list = (needles || []).map(n => String(n).trim()).filter(s => s.length >= 8);
  for (const needle of list) {
    for (let i = 0; i < lines.length; i++) {
      if (String(lines[i]).trim() === needle) return i;
    }
  }
  return -1;
}

/**
 * 定位一处改动所在的函数（规范 1.4，按可靠性排序，命中即停）。
 *
 *   level 1  hunk 头里的上下文行（`@@ ... @@ function foo(`）
 *   level 2  向上扫描最近的定义行（缩进 / 花括号配平 + 定义行正则）
 *            2b. 改动行本身就是定义行（改名、加参数都在这一类）
 *   level 3  已生成的流程图产物（`codeFlow.self`）
 *   level 4  以上都失败 → 退化为「文件 + 改动」，标低置信、按受影响处理（**不退回 hunk 粒度判定**）
 *
 * @param {{file:string, header?:string, diffText?:string, fileText?:string,
 *          flowchart?:object, reader?:Function}} input
 * @returns {{name:string, level:number, method:string, confidence:number, lowConfidence:boolean,
 *            startLine:(number|null), endLine:(number|null), file:string,
 *            evidence:Array<{kind:string, path:string, line:number}>}}
 */
function locateFunction(input) {
  const x = input || {};
  const file = String(x.file || '');
  const lang = langOf(file);
  const fileText = String(x.fileText == null ? '' : x.fileText);
  const lines = fileText ? fileText.split(/\r?\n/) : [];
  const hunk = findHeader(x.header, x.diffText);
  const body = parseDiffBody(x.diffText, hunk);
  const base = {
    name: '', level: 4, method: 'none', confidence: 0.3, lowConfidence: true,
    startLine: null, endLine: null, file, lang, evidence: []
  };

  // ---- level 1：hunk 头的上下文行 ----
  if (hunk && hunk.tail) {
    const name = nameFromHeaderTail(hunk.tail);
    if (name) {
      return Object.assign({}, base, {
        name, level: 1, method: 'hunk-header', confidence: 0.9, lowConfidence: false,
        startLine: hunk.newStart || null,
        evidence: [{ kind: 'code', path: file, line: hunk.newStart || 1 }]
      });
    }
  }

  // ---- level 2：向上扫描定义行 ----
  if (lines.length) {
    let idx = body.firstChangedLine != null ? body.firstChangedLine - 1 : -1;
    if (idx < 0 || idx >= lines.length) {
      // 没有可用行号：用改动行的文本在文件里落一个位置（仍是「扫定义行」，不是退回 hunk 判定）
      idx = findLineByText(lines, body.added.concat(body.removed));
    }
    if (idx >= 0 && idx < lines.length) {
      const enc = findEnclosing(lines, idx, lang);
      if (enc) {
        return Object.assign({}, base, {
          name: enc.name, level: 2, method: 'upward-scan', confidence: 0.85, lowConfidence: false,
          startLine: enc.startLine, endLine: enc.endLine,
          evidence: [{ kind: 'code', path: file, line: enc.startLine }]
        });
      }
    }
  }

  // ---- level 2b：改动行自己就是定义行（改名 / 加参数 / 新增函数）----
  for (const text of body.added.concat(body.removed)) {
    const d = matchDef(text, lang) || matchClassDef(text, lang);
    if (!d) continue;
    const hitIdx = lines.length ? findLineByText(lines, [text]) : -1;
    return Object.assign({}, base, {
      name: d.name, level: 2, method: 'changed-line-def', confidence: 0.75, lowConfidence: false,
      startLine: hitIdx >= 0 ? hitIdx + 1 : (body.firstChangedLine || 1),
      evidence: [{ kind: 'code', path: file, line: hitIdx >= 0 ? hitIdx + 1 : (body.firstChangedLine || 1) }]
    });
  }

  // ---- level 3：流程图产物 ----
  const fc = x.flowchart || {};
  const cf = (fc && fc.codeFlow) || {};
  const fcSelf = String(cf.self || fc.self || '').trim();
  if (fcSelf) {
    const nodes = (Array.isArray(cf.callers) ? cf.callers : []).concat(Array.isArray(cf.callees) ? cf.callees : []);
    const hitNode = nodes.find(n => n && String(n.name || '').includes(fcSelf.split(/[.#]/).pop()));
    const ev = [];
    if (hitNode && hitNode.loc) {
      const [p, l] = String(hitNode.loc).split(':');
      const line = Number(String(l || '').split('-')[0]);
      if (p) ev.push({ kind: 'code', path: p, line: Number.isFinite(line) && line > 0 ? line : 1 });
    }
    return Object.assign({}, base, {
      name: fcSelf, level: 3, method: 'flowchart', confidence: 0.8, lowConfidence: false, evidence: ev
    });
  }

  // ---- level 4：退化（低置信，按受影响处理；判定单位仍是「文件 + 这处改动」）----
  return Object.assign({}, base, {
    lowConfidence: true, confidence: 0.3, method: 'none', name: '',
    evidence: [{ kind: 'code', path: file, line: body.firstChangedLine || 1 }]
  });
}

// ============================================================================
// §3 行为变化判定（规范 1.3 规则 2 / 3.1 的 behaviorChanged）
// ============================================================================
const COMMENT_LINE_RE = /^\s*(?:\/\/|#(?!!)|%|--|;|<!--|-->|\/\*|\*\/?|\*)/;

function isCommentOrBlank(line) {
  const t = String(line == null ? '' : line).trim();
  if (!t) return true;
  return COMMENT_LINE_RE.test(t);
}

const TOKEN_RE = /[A-Za-z_$][\w$]*|\d+(?:\.\d+)?|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[^\s]/g;

function tokenize(text) {
  return String(text == null ? '' : text).match(TOKEN_RE) || [];
}

function isIdentToken(t) {
  return /^[A-Za-z_$][\w$]*$/.test(String(t || ''));
}

/**
 * 这处改动是否改变了函数行为（纯注释 / 纯格式化 / 仅局部变量重命名 → false）。
 *
 * 判定顺序（前一步命中就不再往下走）：
 *   ① 变更行全是注释或空行              → comment，行为未变
 *   ② 变更行的 token 序列完全一致        → format（只动了空白/换行），行为未变
 *   ③ token 差异是「一致的 1:1 标识符改名」→ rename，行为未变（局部重命名）
 *   ④ 其余（数字、条件、默认值、语句顺序…）→ logic，**行为已变**
 *
 * ③ 只在能确认是局部名字时才认：改名后两侧 token 序列必须完全对齐（逐位比较），
 * 且改名不涉及导出面（导出名变化由 §4 的契约判定升级为无条件全量）。
 *
 * @param {{diffText?:string, fileText?:string, unitName?:string}} input
 * @returns {{behaviorChanged:boolean, kind:string, confidence:number, reason:string,
 *            renamePairs:Array<{from:string,to:string}>}}
 */
function classifyChange(input) {
  const x = input || {};
  const hunk = findHeader('', x.diffText);
  const body = parseDiffBody(x.diffText, hunk);
  const added = body.added.filter(l => String(l).trim());
  const removed = body.removed.filter(l => String(l).trim());
  const res = { behaviorChanged: true, kind: 'logic', confidence: 0.9, reason: '', renamePairs: [] };
  if (!added.length && !removed.length) {
    return Object.assign({}, res, { behaviorChanged: false, kind: 'empty', reason: '没有可判定的变更行' });
  }
  if (added.every(isCommentOrBlank) && removed.every(isCommentOrBlank)) {
    return Object.assign({}, res, { behaviorChanged: false, kind: 'comment', confidence: 0.95, reason: '只改了注释' });
  }
  const tokA = tokenize(removed.join('\n'));
  const tokB = tokenize(added.join('\n'));
  if (tokA.length === tokB.length && tokA.every((t, i) => t === tokB[i])) {
    return Object.assign({}, res, { behaviorChanged: false, kind: 'format', confidence: 0.95, reason: '只改了格式（空白/换行）' });
  }
  // ③ 局部重命名：逐位对齐，差异必须全是标识符且构成一致的 1:1 映射
  if (tokA.length === tokB.length) {
    const pairs = [];
    let ok = true;
    for (let i = 0; i < tokA.length; i++) {
      if (tokA[i] === tokB[i]) continue;
      if (!isIdentToken(tokA[i]) || !isIdentToken(tokB[i])) { ok = false; break; }
      pairs.push({ from: tokA[i], to: tokB[i] });
    }
    if (ok && pairs.length) {
      const fwd = new Map();
      const back = new Map();
      let consistent = true;
      for (const p of pairs) {
        if (fwd.has(p.from) && fwd.get(p.from) !== p.to) { consistent = false; break; }
        if (back.has(p.to) && back.get(p.to) !== p.from) { consistent = false; break; }
        fwd.set(p.from, p.to);
        back.set(p.to, p.from);
      }
      // 只有「局部名字」才算重命名：**函数名 / 类名本身的改名会改变调用方的行为**，
      // 必须算行为变化（改名的代价是引用方全都失效），不能当格式化放过。
      const lang = langOf(x.file || '');
      const defNames = new Set();
      for (const text of added.concat(removed)) {
        const d = matchDef(text, lang) || matchClassDef(text, lang);
        if (d && d.name) defNames.add(d.name);
      }
      const touchesSymbol = pairs.some(pr => defNames.has(pr.from) || defNames.has(pr.to));
      const exported = String(x.diffText || '').match(/^\s*(?:export|module\.exports|exports\.|pub\s)/m);
      if (consistent && !touchesSymbol && !exported) {
        return Object.assign({}, res, {
          behaviorChanged: false, kind: 'rename', confidence: 0.7,
          reason: '只是局部变量/参数重命名（映射：' + pairs.map(pr => pr.from + '→' + pr.to).join('、') + '）',
          renamePairs: [...fwd.entries()].map(([from, to]) => ({ from, to }))
        });
      }
    }
  }
  // ④ 真改行为：哪怕只是一个数字
  const literalOnly = tokA.length === tokB.length && tokA.every((t, i) => t === tokB[i] || (/^\d/.test(t) && /^\d/.test(tokB[i])));
  return Object.assign({}, res, {
    behaviorChanged: true,
    kind: literalOnly ? 'literal' : 'logic',
    confidence: 0.9,
    reason: literalOnly ? '改了字面量/阈值（函数行为随之变化）' : '函数逻辑发生变化'
  });
}

// ============================================================================
// §4 公共契约识别（触及即无条件全量）
// ============================================================================
function detectContracts(input) {
  const x = input || {};
  const file = String(x.file || '');
  const hunk = findHeader(x.header, x.diffText);
  const body = parseDiffBody(x.diffText, hunk);
  const items = [];
  const seen = new Set();
  const add = (kind, value) => {
    const v = String(value || '').trim();
    if (!v) return;
    const k = kind + '\u0001' + v;
    if (seen.has(k)) return;
    seen.add(k);
    items.push({ kind, value: v, evidence: [{ kind: 'code', path: file, line: body.firstChangedLine || 1 }] });
  };
  const lines = body.added.concat(body.removed);
  const lang = langOf(file);

  // ---- 先算出「被删或被改」的名字（只出现在 `+` 侧的新增不算，见下面 add 的注释）----
  // 为什么必须区分新增与修改：新增一个公共函数**不改变任何既有调用方的行为**，它只是新代码；
  // 而「每次新增公共函数都无条件全量」等于关掉增量（大 MR 里新增导出很常见）。
  // 规范里的「函数签名 / 导出名」指的正是**既有对外承诺被改**：改名、改参数、删导出。
  const namesOnRemoved = new Set();
  const rememberRemoved = (text) => {
    const s = String(text);
    let m = /^\s*module\.exports\.([A-Za-z_$][\w$]*)/.exec(s) || /^\s*exports\.([A-Za-z_$][\w$]*)/.exec(s);
    if (m) namesOnRemoved.add(m[1]);
    m = /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/.exec(s);
    if (m) namesOnRemoved.add(m[1]);
    m = /^\s*export\s*\{([^}]*)\}/.exec(s);
    if (m) for (const n of m[1].split(',')) namesOnRemoved.add(String(n).trim().split(/\s+as\s+/).pop());
    const d = matchDef(s, lang) || matchClassDef(s, lang);
    if (d && d.name) namesOnRemoved.add(d.name);
  };
  for (const text of body.removed) rememberRemoved(text);

  for (const text of lines) {
    const s = String(text);
    // 导出面：只有「这一侧有 -」的名字才算契约（纯新增导出不算）
    let m = /^\s*module\.exports\.([A-Za-z_$][\w$]*)/.exec(s) || /^\s*exports\.([A-Za-z_$][\w$]*)/.exec(s);
    if (m && namesOnRemoved.has(m[1])) add('export', m[1]);
    m = /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/.exec(s);
    if (m && namesOnRemoved.has(m[1])) add('export', m[1]);
    m = /^\s*export\s*\{([^}]*)\}/.exec(s);
    if (m) for (const n of m[1].split(',')) {
      const nm = String(n).trim().split(/\s+as\s+/).pop();
      if (namesOnRemoved.has(nm)) add('export', nm);
    }
    // 公共函数签名：定义行本身被改（`-` 侧有同名定义），且是 public / 导出 / Go 包外可见
    const def = matchDef(s, lang);
    if (def && isPublicDefinition(s, lang, def.name) && namesOnRemoved.has(def.name)) add('signature', def.name);
    // 配置键 / 环境变量
    m = /process\.env\.([A-Za-z_][\w]*)/.exec(s);
    if (m) add('config', m[1]);
    m = /ENV\[['"]([A-Za-z_][\w]*)['"]\]/.exec(s);
    if (m) add('config', m[1]);
    m = /['"]([a-zA-Z_][\w.-]{2,})['"]\s*:\s*[^,}\]]/.exec(s);
    if (m) add('config', m[1]);
    // API 路径
    m = /['"`](\/[\w\-/:{}]{2,})['"`]/.exec(s);
    if (m) add('api', m[1]);
    // 事件名
    m = /['"]([a-z][\w-]*[:.][\w.:-]{2,})['"]/i.exec(s);
    if (m) add('event', m[1]);
    // 表名 / 字段
    m = /\b(?:FROM|INTO|UPDATE|JOIN)\s+([A-Za-z_][\w.]*)/i.exec(s);
    if (m) add('table', m[1]);
  }
  return items;
}

/** 这行定义是否对外可见（导出 / pub / public / Go 首字母大写 / Python 非下划线开头） */
function isPublicDefinition(line, lang, name) {
  const s = String(line || '');
  if (/^\s*export\s/.test(s)) return true;
  if (/^\s*(?:module\.exports|exports\.)/.test(s)) return true;
  if (/^\s*pub\s/.test(s)) return true;
  if (/\b(?:public|open|protected)\b/.test(s)) return true;
  const n = String(name || '');
  if (lang === 'go') return /^[A-Z]/.test(n);
  if (lang === 'py') return !!n && !n.startsWith('_');
  // JS：只有显式导出才算公共契约。这里故意不把「非下划线命名」当对外 ——
  // 平台不做完整 AST，猜错的代价是**每次改动都无条件全量**（等于关掉增量），比漏一次更糟。
  return false;
}

// ============================================================================
// §5 结构化描述（规范第三章）
// ============================================================================
const DESCRIPTION_SCHEMA_VERSION = 1;

/** 模块标签：`src/order/service.js` → ['src/order', 'order', 'src'] */
function modulesOf(file) {
  const p = String(file || '').replace(/\\/g, '/');
  const segs = p.split('/').filter(Boolean);
  segs.pop();
  if (!segs.length) return [];
  const out = [segs.join('/')];
  for (const s of segs) if (!out.includes(s)) out.push(s);
  return out;
}

function uniq(list) {
  const out = [];
  for (const v of list || []) if (v && !out.includes(v)) out.push(v);
  return out;
}

function nodesOf(list, max) {
  const out = [];
  for (const it of Array.isArray(list) ? list : []) {
    if (!it || !it.name) continue;
    out.push({ name: String(it.name).slice(0, 120), loc: String(it.loc || '').slice(0, 160), depth: Number(it.depth) || 1 });
    if (out.length >= (max || 12)) break;
  }
  return out;
}

/**
 * 生成/合并一处产物的结构化描述（第三章 3.1 的完整字段）。
 *
 * 来源优先级（3.2）：流程图产物 → agent 现场分析 → 静态扫描 → 模型推断。
 * **无 evidence 的描述不参与「安全复用」**（3.3）：`reusable=false`，调用方必须重建。
 *
 * @param {{hunkId:string, file:string, locate?:object, flowchart?:object, provided?:object,
 *          symbols?:Array, contracts?:Array, behaviorChanged?:boolean}} input
 * @returns {object} schema v1 描述
 */
function describeHunk(input) {
  const x = input || {};
  const file = String(x.file || '');
  const hunkId = String(x.hunkId || '');
  const locate = x.locate || {};
  const provided = x.provided && typeof x.provided === 'object' ? x.provided : null;
  const fc = x.flowchart || {};
  const cf = (fc && fc.codeFlow) || {};

  const desc = {
    schemaVersion: DESCRIPTION_SCHEMA_VERSION,
    hunkId,
    file,
    function: String(locate.name || '').slice(0, 160),
    symbols: uniq((x.symbols || []).map(s => (typeof s === 'string' ? s : s && s.name)).filter(Boolean)).slice(0, 40),
    modules: modulesOf(file),
    callers: [],
    callees: [],
    bizChain: [],
    contracts: Array.isArray(x.contracts) ? x.contracts.slice(0, 20) : [],
    behaviorChanged: x.behaviorChanged !== false,
    evidence: Array.isArray(locate.evidence) ? locate.evidence.filter(e => e && e.path) : [],
    source: 'static',
    confidence: Number.isFinite(locate.confidence) ? locate.confidence : 0.5
  };

  // ① 流程图产物（高可信，且提示词要求必须来自实际读到的仓库代码）
  const hasFlow = !!(cf.self || (Array.isArray(cf.callers) && cf.callers.length) || (Array.isArray(cf.callees) && cf.callees.length));
  if (hasFlow) {
    desc.source = 'flowchart';
    desc.confidence = Math.max(desc.confidence, 0.85);
    if (!desc.function && cf.self) desc.function = String(cf.self).slice(0, 160);
    desc.callers = nodesOf(cf.callers, 12);
    desc.callees = nodesOf(cf.callees, 12);
    desc.bizChain = uniq((Array.isArray(fc.bizChain) ? fc.bizChain : [])
      .map(b => (typeof b === 'string' ? b : b && b.step)).filter(Boolean)).slice(0, 10);
    // 流程图节点的 loc 也是代码证据（评审人能点过去）
    for (const n of desc.callers.concat(desc.callees)) {
      const loc = String(n.loc || '');
      if (!loc.includes(':')) continue;
      const [p, l] = loc.split(':');
      const line = Number(String(l || '').split('-')[0]);
      if (p) desc.evidence.push({ kind: 'code', path: p, line: Number.isFinite(line) && line > 0 ? line : 1 });
    }
  }

  // ② agent 现场分析（调用方传入的既有描述）
  if (provided) {
    if (provided.schemaVersion && Number(provided.schemaVersion) > DESCRIPTION_SCHEMA_VERSION) {
      desc.warnings = ['描述 schemaVersion=' + provided.schemaVersion + ' 高于当前 ' + DESCRIPTION_SCHEMA_VERSION + '，按当前版本解析'];
    }
    if (!hasFlow) desc.source = String(provided.source || 'agent') === 'model' ? 'infer' : (provided.source || 'agent');
    if (provided.function && !desc.function) desc.function = String(provided.function);
    if (Array.isArray(provided.callers) && !desc.callers.length) desc.callers = nodesOf(provided.callers, 12);
    if (Array.isArray(provided.callees) && !desc.callees.length) desc.callees = nodesOf(provided.callees, 12);
    if (Array.isArray(provided.bizChain) && !desc.bizChain.length) {
      desc.bizChain = uniq(provided.bizChain.map(b => (typeof b === 'string' ? b : b && b.step)).filter(Boolean)).slice(0, 10);
    }
    if (Array.isArray(provided.contracts) && provided.contracts.length) {
      desc.contracts = provided.contracts.slice(0, 20);
    }
    if (Array.isArray(provided.evidence)) {
      for (const e of provided.evidence) if (e && e.path) desc.evidence.push(e);
    }
    if (Array.isArray(provided.modules) && provided.modules.length) desc.modules = uniq(provided.modules);
    if (Array.isArray(provided.symbols)) desc.symbols = uniq(desc.symbols.concat(provided.symbols.map(s => (typeof s === 'string' ? s : s && s.name)).filter(Boolean))).slice(0, 40);
    if (typeof provided.behaviorChanged === 'boolean') desc.behaviorChanged = provided.behaviorChanged;
  }

  // ③ 证据去重 + 「无证据不参与安全复用」
  const evSeen = new Set();
  desc.evidence = desc.evidence.filter(e => {
    const k = String(e.path) + ':' + String(e.line || 0);
    if (evSeen.has(k)) return false;
    evSeen.add(k);
    return true;
  }).slice(0, 20);
  desc.reusable = desc.evidence.length > 0;
  if (!desc.reusable) {
    // 无任何代码证据的描述只能当「低可信标签」：安全阀 3 会把它纳入重建
    desc.source = desc.source === 'flowchart' ? 'infer' : desc.source;
    desc.confidence = Math.min(desc.confidence, 0.4);
  }
  if (!desc.function && !desc.symbols.length && !desc.callers.length && !desc.callees.length && !desc.contracts.length) {
    // 完全空描述：来源退化为模型推断级别的占位（绝不参与「无影响」判定）
    desc.source = 'infer';
    desc.confidence = Math.min(desc.confidence, 0.3);
  }
  return desc;
}

// ============================================================================
// §6 静态扫描（v2.26 保留：符号提取 + 引用扫描；零 rg、零第三方依赖）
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

function defaultLister(root) {
  const files = [];
  let totalBytes = 0;
  let truncated = false;
  const walk = (dir) => {
    if (truncated) return;
    let entries = [];
    // 读不了某个子目录（权限 / 被删）只影响它自己：整仓扫描是「尽力而为」，
    // 扫不全的情况由上面的 truncated 与调用方的保守口径兜住，不能让一个目录把整次评审打挂。
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; /* silent-ok: 子目录不可读，跳过 */ }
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
      try { size = fs.statSync(full).size; } catch (e) { continue; /* silent-ok: 取不到大小就当它不存在 */ }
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
    return '';   // silent-ok: 读不了的文件不参与文本匹配（由调用方的保守口径兜住）
  }
}

/**
 * 搜索每个符号的引用文件。
 * @param {{root:string, symbols:Array, lister?:Function, reader?:Function}} input
 * @returns {{hits: Object<string, string[]>, scanned:number, truncated:boolean, ok:boolean, error:string, fileCount:number}}
 */
function searchSymbolRefs(input) {
  const x = input || {};
  const root = String(x.root || '');
  const symbols = Array.isArray(x.symbols) ? x.symbols : [];
  const res = { hits: {}, scanned: 0, truncated: false, ok: false, error: '', fileCount: 0 };
  if (!root) { res.error = '没有可读的仓库目录'; return res; }
  try {
    if (!fs.statSync(root).isDirectory()) { res.error = '仓库目录不可读'; return res; }
  } catch (e) { res.error = '仓库目录不可读：' + (e.message || e); return res; }

  const lister = x.lister || defaultLister;
  const reader = x.reader || readTextSafe;
  let list;
  try { list = lister(root); } catch (e) { res.error = '遍历仓库失败：' + (e.message || e); return res; }
  res.truncated = !!list.truncated;
  res.fileCount = (list.files || []).length;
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
// §7 调用链（策略 C 的数据来源）
// ============================================================================
/**
 * 取一个函数的调用链（上 N 层调用方 + 下 N 层被调方）。
 *
 * 来源：流程图产物（最可靠，已实现且提示词要求必须来自实际读到的代码）→ 结构化描述里的 callers/callees
 * → 静态扫描（仅在策略 C 下按需做，避免默认路径变贵）。
 *
 * `complete=false` 的含义很重要：**调用链取不全时不得判为无影响**（安全阀 4）。
 * 一个函数取不到任何调用方/被调方并不能证明它「没人用」—— 可能是动态调用、反射、配置驱动。
 *
 * @param {{desc:object, index:Array, depth:number, hits:object}} input
 *        index = [{name, file, line}]（静态符号索引）；hits = 符号 → 引用文件（来自 §6）
 * @returns {{nodes:Array<{name:string, loc:string, depth:number}>, complete:boolean, source:string, reason:string}}
 */
function buildCallChain(input) {
  const x = input || {};
  const desc = x.desc || {};
  const depth = Math.max(1, Number(x.depth) || 3);
  const name = String(desc.function || '');
  const nodes = [];
  const push = (n, dir) => {
    if (!n || !n.name) return;
    const key = String(n.name);
    if (nodes.some(v => v.name === key)) return;
    nodes.push({ name: key, loc: String(n.loc || ''), depth: Number(n.depth) || 1, dir });
  };
  if (Array.isArray(desc.callers)) for (const n of desc.callers) if (Number(n.depth || 1) <= depth) push(n, 'caller');
  if (Array.isArray(desc.callees)) for (const n of desc.callees) if (Number(n.depth || 1) <= depth) push(n, 'callee');
  const fromProduct = nodes.length > 0;

  // 静态兜底（规范 3.2 的第三顺位）：没有任何产物时，用「仓库里哪些文件引用了这个函数」当上一层的边。
  // 粒度是文件级（不是函数级），所以它只能**加宽**影响面，不会被用来单独判「无影响」——
  // 判「无影响」仍要求两侧都有可用的链（见 complete）。
  if (!fromProduct && name && x.hits) {
    const addHits = (sym) => {
      const files = (x.hits && x.hits[sym]) || [];
      for (const f of files.slice(0, 12)) push({ name: f, loc: f + ':1', depth: 1 }, 'caller');
    };
    addHits(name);
    const owner = String(name).split('.')[0];
    if (owner && owner !== name) addHits(owner);
  }
  const complete = !!name && nodes.length > 0;
  return {
    nodes,
    complete,
    source: fromProduct ? 'description' : (nodes.length ? 'static' : 'none'),
    reason: complete ? '' : (name ? '调用链取不到任何节点（可能是动态调用 / 反射 / 配置驱动）' : '函数未定位，调用链无从谈起')
  };
}

function chainKeys(chain) {
  const set = new Set();
  for (const n of (chain && chain.nodes) || []) {
    const nm = String(n.name || '').toLowerCase();
    if (nm) set.add('n:' + nm);
    const loc = String(n.loc || '');
    if (loc.includes(':')) set.add('f:' + loc.split(':')[0].toLowerCase());
  }
  return set;
}

function intersectSize(a, b) {
  let n = 0;
  for (const v of a) if (b.has(v)) n++;
  return n;
}

// ============================================================================
// §8 判定主体
// ============================================================================
function baseOut() {
  return {
    ok: true, inconclusive: false, reason: '',
    symbols: [], explain: [], check: [],
    reasons: {}, scan: { scanned: 0, truncated: false, fileCount: 0 },
    units: [], descriptions: {}, strategy: '', repoKey: '', config: null, configSource: {},
    safeValves: [], notes: [], clusters: null, record: null
  };
}

function addReason(out, id, why) {
  const k = String(id);
  if (!out.reasons[k]) out.reasons[k] = [];
  if (!out.reasons[k].includes(why)) out.reasons[k].push(why);
  if (!out.check.includes(k)) out.check.push(k);
}

/** 同一函数内的多处改动合并为一个判定对象（规范 1.3 规则 1） */
function groupUnits(hunks, ctx, opts) {
  const units = [];
  const byKey = new Map();
  for (const h of hunks) {
    if (!h || !h.id) continue;
    const file = String(h.file || '');
    const fileText = ctx.readRel(file);
    const loc = locateFunction({
      file, header: h.header, diffText: h.diffText, fileText,
      flowchart: ctx.flowcharts[String(h.id)]
    });
    const behavior = opts && opts.classify === false
      ? { behaviorChanged: true, kind: 'unknown', confidence: 0.5, reason: '' }
      : classifyChange({ diffText: h.diffText, fileText });
    const contracts = detectContracts({ file, header: h.header, diffText: h.diffText });
    const key = loc.name ? 'f\u0001' + file + '\u0001' + loc.name : 'h\u0001' + String(h.id);
    let u = byKey.get(key);
    if (!u) {
      u = {
        key,
        id: 'u' + String(units.length + 1).padStart(3, '0'),
        file,
        function: loc.name || '',
        locate: loc,
        hunkIds: [],
        behaviorChanged: false,
        kinds: [],
        contracts: [],
        behaviorReasons: [],
        desc: null
      };
      byKey.set(key, u);
      units.push(u);
    }
    u.hunkIds.push(String(h.id));
    u.behaviorChanged = u.behaviorChanged || behavior.behaviorChanged;
    if (!u.kinds.includes(behavior.kind)) u.kinds.push(behavior.kind);
    if (behavior.reason) u.behaviorReasons.push(behavior.reason);
    for (const c of contracts) {
      u.contracts.push(c);
    }
    // 同一函数里只要有一处改得狠（置信度高），整个单元就以它为准
    u.confidence = Math.max(Number(u.confidence) || 0, Number(behavior.confidence) || 0.5);
  }
  return units;
}

/** 为一个判定单元生成结构化描述（把它的所有 hunk 的信息合并） */
function describeUnit(unit, ctx, symbolsByHunk) {
  const descs = unit.hunkIds.map(id => {
    const h = ctx.hunkById.get(id) || {};
    return describeHunk({
      hunkId: id,
      file: unit.file,
      locate: unit.locate,
      flowchart: ctx.flowcharts[id],
      provided: ctx.descriptions[id] || ctx.descriptions[unit.file],
      symbols: (symbolsByHunk.get(id) || []),
      contracts: unit.contracts,
      behaviorChanged: unit.behaviorChanged
    });
  });
  const first = descs[0] || describeHunk({ hunkId: '', file: unit.file, locate: unit.locate });
  const merged = Object.assign({}, first);
  merged.hunkId = unit.hunkIds[0] || '';
  merged.symbols = uniq(descs.flatMap(d => d.symbols)).slice(0, 40);
  merged.callers = first.callers;
  merged.callees = first.callees;
  merged.bizChain = uniq(descs.flatMap(d => d.bizChain)).slice(0, 10);
  merged.contracts = unit.contracts.length ? unit.contracts : first.contracts;
  merged.evidence = uniq(descs.flatMap(d => (d.evidence || []).map(e => e.path + ':' + e.line)))
    .map(k => {
      const i = k.lastIndexOf(':');
      return { kind: 'code', path: k.slice(0, i), line: Number(k.slice(i + 1)) || 1 };
    });
  merged.reusable = merged.evidence.length > 0;
  merged.behaviorChanged = !!unit.behaviorChanged;
  merged.function = unit.function || first.function || '';
  return merged;
}

/**
 * 判定影响集（口径见文件头）。
 *
 * @param {{
 *   hunks:Array, changedIds:string[], repoPath:string,
 *   lister?:Function, reader?:Function,
 *   config?:{global?:object, repos?:Object}, repoKey?:string, repoFileCount?:number,
 *   flowcharts?:Object<string,object>, descriptions?:Object<string,object>,
 *   agentError?:string, log?:Function
 * }} input
 *        hunks = 当前 diff 的全部改动；changedIds = 明确变化的（内容变了 / 新出现的）
 * @returns {{ok:boolean, inconclusive:boolean, reason:string, symbols:Array,
 *            explain:string[], check:string[], reasons:Object, scan:object,
 *            units:Array, descriptions:Object, strategy:string, repoKey:string,
 *            config:object, configSource:object, safeValves:string[], record:object}}
 *   explain = 说明重跑集（函数行为真的变了的）；check = 检查重跑集（更宽，见规范第五章）
 */
function analyzeImpact(input) {
  const x = input || {};
  const log = typeof x.log === 'function' ? x.log : () => {};
  const hunks = Array.isArray(x.hunks) ? x.hunks.filter(h => h && h.id) : [];
  const changedSet = new Set((x.changedIds || []).map(String));
  const changed = [];
  const candidates = [];
  for (const h of hunks) {
    if (changedSet.has(String(h.id))) changed.push(h);
    else candidates.push(h);
  }
  const out = baseOut();
  for (const id of changedSet) {
    if (hunks.some(h => String(h.id) === id)) out.explain.push(id);
  }
  out.check = out.explain.slice();

  // ---- 配置（仓库级逐字段覆盖全局默认）----
  const repoKey = String(x.repoKey || '') || repoKeyLib.localRepoKey(x.repoPath);
  const cfgInput = x.config && typeof x.config === 'object' ? x.config : {};
  const cfgRes = repoKeyLib.resolveConfig({
    global: cfgInput.global || (cfgInput.repos ? null : cfgInput),
    repos: cfgInput.repos || {},
    repoKey,
    log
  });
  const cfg = cfgRes.effective;
  out.repoKey = repoKey;
  out.config = cfg;
  out.configSource = cfgRes.configSource;
  out.configWarnings = cfgRes.warnings;

  // ---- 读文件（可注入 reader：单测用 fake reader，生产用 fs）----
  const root = String(x.repoPath || '');
  const reader = typeof x.reader === 'function' ? x.reader : readTextSafe;
  const fileCache = new Map();
  const readRel = (relFile) => {
    const key = String(relFile || '').replace(/^\.\//, '');
    if (fileCache.has(key)) return fileCache.get(key);
    let text = '';
    try {
      const abs = path.isAbsolute(key) ? key : path.join(root, key);
      text = String(reader(abs) || '');
    } catch (e) { text = ''; /* silent-ok: 读不到就按「无内容」处理，由安全阀兜住 */ }
    fileCache.set(key, text);
    return text;
  };
  const ctx = {
    root, reader, readRel,
    flowcharts: x.flowcharts && typeof x.flowcharts === 'object' ? x.flowcharts : {},
    descriptions: x.descriptions && typeof x.descriptions === 'object' ? x.descriptions : {},
    hunkById: new Map(hunks.map(h => [String(h.id), h]))
  };

  // ---- ① 判定单位：函数（同一函数内多处改动合并）----
  const changedUnits = groupUnits(changed, ctx, { classify: true });
  out.units = changedUnits;

  // ---- ② 说明侧 vs 检查侧（规范第五章：两个集合绝不共用）----
  //   说明只回答「这处 diff 做了什么」→ 函数行为真的变了才重写（1.2：纯注释/格式化/局部重命名可复用）；
  //   检查回答「在当前代码状态下有没有问题」→ 内容变了就要重建，与行为是否变化无关。
  const changedOrder = changed.map(h => String(h.id));
  const needExplain = new Set();
  for (const u of changedUnits) {
    if (u.behaviorChanged || (u.locate && u.locate.lowConfidence)) {
      for (const id of u.hunkIds) needExplain.add(id);
    } else {
      for (const id of u.hunkIds) {
        addReason(out, id, '内容变了但函数行为未变（' + (u.behaviorReasons[0] || '不影响行为') + '）→ 说明可复用、检查重建');
      }
    }
  }
  out.explain = changedOrder.filter(id => needExplain.has(id));
  out.check = uniq(changedOrder.concat(out.check));

  if (!candidates.length) {
    // 没有「内容未变」的改动 → 只需重跑明确变化的那批，不做无谓扫描（但函数定位与行为判定已经做了，
    // 否则「这处改动到底算不算行为变化」就没法回答）
    out.strategy = cfg.strategy;
    out.record = {
      repoKey, configSource: out.configSource, strategy: cfg.strategy,
      clusterAlgorithm: cfg.clusterAlgorithm,
      changedFunctions: changedUnits.length,
      changedFiles: uniq(changed.map(h => String(h.file || ''))).length,
      changedRatio: 0, contractTouched: false,
      rebuilt: { explain: out.explain.length, check: out.check.length },
      safeValveTriggered: [], reasons: {}, config: cfg
    };
    return out;
  }

  // ---- ③ 公共契约（触及即无条件全量）----
  const contractItems = [];
  for (const u of changedUnits) for (const c of u.contracts) contractItems.push(c);

  // ---- ④ 规模闸门（策略 E，前置）----
  const changedFilesList = uniq(changed.map(h => String(h.file || '')));
  const symbolPack0 = extractChangedSymbols(changed);
  // 函数粒度的关键一步（规范 1.1）：改动本身可能「没有引入任何新符号」（改了个数字、改了个条件），
  // 但它所在的**函数名**就是关联载体 —— 把定位到的函数名补进符号集，
  // 否则「改了重试次数」这类改动会得出「什么都没影响」的错结论。
  const unitSymbols = [];
  for (const u of changedUnits) {
    if (!u.function) continue;
    const parts = String(u.function).split('.');
    const base = parts.pop();
    const owner = parts.pop() || '';
    // 全名 / 方法名 / 所属类名都算关联载体：
    // 方法名常常太常见（`create`、`run`）而被过滤，但调用方代码里通常会出现**类名**
    // （`new OrderService().create()`），只认方法名会漏掉真正的调用方。
    for (const name of uniq([u.function, base, owner])) {
      if (!isInterestingName(name)) continue;
      unitSymbols.push({ name, kind: 'function', hunkId: u.hunkIds[0], file: u.file });
    }
  }
  const symSeen = new Set();
  out.symbols = symbolPack0.symbols.concat(unitSymbols).filter(s => {
    const k = s.kind + '\u0001' + s.name;
    if (symSeen.has(k)) return false;
    symSeen.add(k);
    return true;
  });
  // 符号索引覆盖**全部** hunk（候选侧也要有自己的符号，才能作为结构化描述的输入）
  const symbolByHunk = new Map();
  for (const h of changed.concat(candidates)) {
    const names = extractChangedSymbols([h]).symbols.map(s => s.name);
    if (names.length) symbolByHunk.set(String(h.id), names);
  }
  for (const u of changedUnits) u.desc = describeUnit(u, ctx, symbolByHunk);

  const scale = {
    changedFunctions: changedUnits.length,
    changedFiles: changedFilesList.length,
    changedRatio: 0,
    denominator: 0,
    ratioGateApplied: false,
    exceeded: false,
    reasons: []
  };
  // 变动比例的分母必须可信，否则这道闸门会乱开：
  //   · MR 模式下触发方把源码检到本地，**工作区是 base 分支的样子**（不是 MR head），
  //     「盘上有几个文件」远小于仓库真实规模 —— 两个文件的 diff 会算出 100% 的改动比例，
  //     结果每次增量都退化成全量（等于关掉增量）。
  //   · 所以：调用方**显式**给了 `repoFileCount` 才无条件用；否则只在「盘上文件数 ≥ RATIO_MIN_DENOM」
  //     时才敢当分母（几个文件的仓库里 1 处改动就是 20%+，比例没有统计意义）。
  //   绝对闸门（变动函数数 / 文件数）不受影响，仍然照常生效。
  const explicitDenom = Number(x.repoFileCount) > 0 ? Number(x.repoFileCount) : 0;
  if (explicitDenom) {
    scale.denominator = explicitDenom;
    scale.ratioGateApplied = true;
  }
  if (scale.denominator) scale.changedRatio = scale.changedFiles / scale.denominator;
  if (scale.changedFunctions > cfg.maxChangedFunctions) {
    scale.exceeded = true;
    scale.reasons.push('改动函数数 ' + scale.changedFunctions + ' > ' + cfg.maxChangedFunctions);
  }
  if (scale.changedFiles > cfg.maxChangedFiles) {
    scale.exceeded = true;
    scale.reasons.push('改动文件数 ' + scale.changedFiles + ' > ' + cfg.maxChangedFiles);
  }
  if (scale.ratioGateApplied && scale.changedRatio > cfg.maxChangedRatio) {
    scale.exceeded = true;
    scale.reasons.push('改动比例 ' + scale.changedRatio.toFixed(2) + ' > ' + cfg.maxChangedRatio);
  }

  // ---- ⑤ 策略选择（安全阀优先于任何策略判定）----
  let strategy = cfg.strategy;
  if (contractItems.length) {
    strategy = 'full';
    out.safeValves.push('1:' + SAFE_VALVES[1]);
    for (const c of contractItems.slice(0, 3)) {
      out.notes.push('触及公共契约（' + contractKindLabel(c.kind) + '「' + c.value + '」）→ 无条件全量重建');
    }
    // 契约优先于其他原因展示：事后看记录要能一眼看出「为什么这次是全量」
    out.reason = '触及公共契约（' + contractKindLabel(contractItems[0].kind) + '「' + contractItems[0].value + '」）→ 无条件全量重建，不参与后续判定';
    out.inconclusive = true;
  } else if (scale.exceeded) {
    strategy = 'full';
    out.safeValves.push('8:' + SAFE_VALVES[8]);
    out.notes.push('变更规模超过前置阈值（' + scale.reasons.join('；') + '）→ 直接全量');
  }
  out.strategy = strategy;

  // ---- ⑥ 静态扫描（符号引用 + 文件数；判不出时它只扩展、不排除）----
  const found = searchSymbolRefs({ root, symbols: out.symbols, lister: x.lister, reader });
  out.scan = { scanned: found.scanned, truncated: found.truncated, fileCount: found.fileCount, error: found.error || '' };
  const refFiles = new Map();
  for (const s of out.symbols) refFiles.set(s.name, new Set(found.hits[s.name] || []));
  const scanOk = found.ok && !found.truncated;
  if (!found.ok) {
    out.safeValves.push('5:' + SAFE_VALVES[5]);
    out.inconclusive = true;
    out.reason = found.error || '仓库扫描失败';
  } else if (found.truncated) {
    out.safeValves.push('5:' + SAFE_VALVES[5]);
    out.inconclusive = true;
    out.reason = '仓库过大，引用扫描未完成';
  }
  // 扫完才知道「盘上有多少文件」——只有多到能当分母时，才补算比例闸门（口径同上）
  if (!scale.denominator && found.ok && found.fileCount >= RATIO_MIN_DENOM) {
    scale.denominator = found.fileCount;
    scale.ratioGateApplied = true;
    scale.changedRatio = scale.changedFiles / scale.denominator;
    if (scale.changedRatio > cfg.maxChangedRatio && !scale.exceeded) {
      scale.exceeded = true;
      out.safeValves.push('8:' + SAFE_VALVES[8]);
      if (strategy !== 'full') {
        strategy = 'full';
        out.strategy = strategy;
        out.notes.push('变更规模超过前置阈值（改动比例 ' + scale.changedRatio.toFixed(2) + ' > ' + cfg.maxChangedRatio + '）→ 直接全量');
      }
    }
  } else if (!scale.denominator && found.ok && found.fileCount > 0) {
    // 盘上文件太少：比例不可信，只记数不开闸（绝对闸门仍然生效）
    out.notes.push('仓库可见文件数 ' + found.fileCount + ' 少于 ' + RATIO_MIN_DENOM +
      '，改动比例不做闸门（以变动函数数 ' + cfg.maxChangedFunctions + ' / 文件数 ' + cfg.maxChangedFiles + ' 为准）');
  }

  // ---- ⑦ 判定 ---- 
  const judgments = new Map(); // 候选 hunkId → {affected, reasons, valves, confidence}
  for (const c of candidates) {
    judgments.set(String(c.id), { affected: false, reasons: [], valves: [], confidence: 1 });
  }
  const mark = (id, why, valve) => {
    const j = judgments.get(String(id));
    if (!j) return;
    j.affected = true;
    if (why && !j.reasons.includes(why)) j.reasons.push(why);
    if (valve && !j.valves.includes(valve)) j.valves.push(valve);
  };

  // 7.1 同文件规则（检查侧一律受影响：同文件的改动会改变上下文，不看无法排除）
  const changedFileSet = new Set(changedFilesList);
  for (const c of candidates) {
    if (changedFileSet.has(String(c.file || ''))) mark(c.id, '同文件内还有别的改动');
  }
  // 7.2 符号级硬信号：候选改动所在文件 / hunk 文本引用了本次改动的符号
  for (const c of candidates) {
    const id = String(c.id);
    if (judgments.get(id).affected) continue;
    const file = String(c.file || '');
    const text = String(c.diffText || '');
    let why = '';
    for (const s of out.symbols) {
      const word = new RegExp('(^|[^A-Za-z0-9_$])' + escapeRe(s.name) + '([^A-Za-z0-9_$]|$)');
      if (word.test(text)) { why = '这处改动直接引用了本次改动的 ' + s.kind + '「' + s.name + '」'; break; }
    }
    if (!why) {
      for (const s of out.symbols) {
        const hits = refFiles.get(s.name);
        if (hits && hits.has(file)) { why = '所在文件引用了本次改动的 ' + s.kind + '「' + s.name + '」'; break; }
      }
    }
    if (why) mark(id, why);
  }

  // 7.3 按策略判定
  const candidateUnits = groupUnits(candidates, ctx, { classify: false });
  const unitByHunk = new Map();
  for (const u of candidateUnits) for (const id of u.hunkIds) unitByHunk.set(id, u);
  for (const u of candidateUnits) u.desc = describeUnit(u, ctx, symbolByHunk);
  out.descriptions = {};
  for (const u of changedUnits.concat(candidateUnits)) {
    for (const id of u.hunkIds) out.descriptions[id] = u.desc;
  }

  const strategyResult = runStrategy({
    strategy, cfg, changedUnits, candidateUnits, unitByHunk, judgments, mark,
    found, refFiles, ctx, out, log
  });

  // ---- ⑧ 安全阀（第四章；优先于策略判定）----
  const unlocated = changedUnits.filter(u => u.locate && u.locate.lowConfidence);
  if (unlocated.length) {
    out.safeValves.push('2:' + SAFE_VALVES[2]);
    out.inconclusive = true;
    for (const c of candidates) mark(c.id, '无法定位改动所在的函数（' + unlocated[0].file + '），按受影响处理', '2');
  }
  if (x.agentError) {
    out.safeValves.push('6:' + SAFE_VALVES[6]);
    out.inconclusive = true;
    for (const c of candidates) mark(c.id, 'agent/模型调用失败（' + String(x.agentError).slice(0, 80) + '），保守重跑', '6');
  }
  // 证据类安全阀（3 / 7 / 9）：只对「本次想判为无影响」的候选生效
  const minConfidence = Number(cfg.minJudgmentConfidence) || 0.6;
  for (const c of candidates) {
    const id = String(c.id);
    const j = judgments.get(id);
    if (!j || j.affected) continue;
    const u = unitByHunk.get(id);
    const desc = u && u.desc ? u.desc : null;
    const providedDesc = ctx.descriptions[id];
    if (providedDesc && !(Array.isArray(providedDesc.evidence) && providedDesc.evidence.length)) {
      out.safeValves.push('3:' + SAFE_VALVES[3]);
      mark(id, '既有产物缺 evidence，不参与安全复用', '3');
      continue;
    }
    if (!desc || !desc.reusable) {
      out.safeValves.push('3:' + SAFE_VALVES[3]);
      mark(id, '结构化描述缺失代码证据，不参与安全复用', '3');
      continue;
    }
    if (!scanOk) {
      mark(id, '仓库未能完整扫描，保守重跑', '5');
      continue;
    }
    // 判定置信度：改动侧定位得越准、扫描越完整，才越有资格说「无影响」
    const conf = Math.min(
      ...[].concat(changedUnits.map(uu => Number(uu.locate && uu.locate.confidence) || 0.3))
    );
    if (!(conf >= minConfidence)) {
      out.safeValves.push('7:' + SAFE_VALVES[7]);
      mark(id, '判定置信度 ' + conf.toFixed(2) + ' 低于阈值 ' + minConfidence + '，保守重跑', '7');
    }
  }
  // 全局型符号搜不到引用 → 不能被配置/动态调用排除（保守，但只在策略本身要给「无影响」时才有意义）
  const globalUnresolved = symbolPack0.symbols
    .filter(s => GLOBAL_KINDS.has(s.kind) && !(found.hits[s.name] || []).length)
    .map(s => s.name);
  if (globalUnresolved.length) {
    out.inconclusive = true;
    if (!out.reason) out.reason = '有 ' + globalUnresolved.length + ' 个全局型符号找不到引用（可能被配置或动态调用）';
    for (const c of candidates) {
      const j = judgments.get(String(c.id));
      if (j && !j.affected) mark(c.id, '无法排除「' + globalUnresolved.slice(0, 3).join('、') + '」的配置/动态引用，保守重跑');
    }
  }

  // ---- ⑨ 收敛结果 ----
  for (const c of candidates) {
    const j = judgments.get(String(c.id));
    if (!j) continue;
    for (const r of j.reasons) addReason(out, c.id, r);
    for (const v of j.valves) out.safeValves.push(v + ':' + SAFE_VALVES[v]);
  }
  out.safeValves = uniq(out.safeValves);
  if (out.safeValves.length && !out.inconclusive) out.inconclusive = true;
  if (out.inconclusive && !out.reason) out.reason = '命中了安全阀（' + out.safeValves.join('、') + '），已按保守口径扩大重跑范围';
  out.notes = uniq(out.notes.concat(strategyResult.notes || []));
  out.clusters = strategyResult.clusters || null;
  out.check = uniq(out.explain.concat(out.check));

  // ---- ⑩ 判定记录（规范 6.6：必须含本次生效的配置与来源）----
  out.record = {
    repoKey: out.repoKey,
    configSource: out.configSource,
    strategy: out.strategy,
    clusterAlgorithm: cfg.clusterAlgorithm,
    changedFunctions: scale.changedFunctions,
    changedFiles: scale.changedFiles,
    changedRatio: Math.round((scale.changedRatio || 0) * 10000) / 10000,
    // 比例闸门是否真的参与判定（分母不可信时为 false —— 否则「为什么这次是全量」会被误读）
    ratioGate: { applied: !!scale.ratioGateApplied, denominator: scale.denominator || 0 },
    contractTouched: contractItems.length > 0,
    rebuilt: { explain: out.explain.length, check: out.check.length },
    safeValveTriggered: out.safeValves.slice(),
    reasons: out.reasons,
    config: cfg,
    clusters: out.clusters ? { count: out.clusters.clusters.length, saturated: out.clusters.saturated, algorithm: out.clusters.algorithm } : null
  };
  return out;
}

function contractKindLabel(kind) {
  const m = { export: '导出名', signature: '函数签名', config: '配置键', api: 'API 路径', event: '事件名', table: '表字段', module: '模块路径' };
  return m[kind] || kind;
}

// ============================================================================
// §8.1 策略实现（A 全量 / B 聚类 / C 调用链 / D 语义）
// ============================================================================
function runStrategy(p) {
  const { strategy, candidateUnits, out, log, mark } = p;
  const notes = [];
  if (strategy === 'full') {
    for (const u of candidateUnits) {
      for (const id of u.hunkIds) mark(id, '本次按全量策略重建（' + (out.notes[0] || '策略=full') + '）');
    }
    return { notes, clusters: null };
  }

  if (strategy === 'cluster') return runClusterStrategy(p);
  if (strategy === 'callchain') return runCallchainStrategy(p);
  if (strategy === 'semantic') return runSemanticStrategy(p);
  // 未知策略名 → 回落默认（配置校验已挡一次，这里是双保险）
  log('[impact] 未知策略「' + strategy + '」，回落 cluster');
  return runClusterStrategy(p);
}

/**
 * 策略 B：结构化描述 + 聚类中心。
 *
 * 流程：候选产物的描述 → 聚类 → 新改动与各簇中心比相似度
 *   ≥ 阈值 → 该簇**全部**重建（同族改动一锅端）
 *   < 阈值 → 它自己就是一个新簇，只重建它自己（不牵连候选）
 */
function runClusterStrategy(p) {
  const { cfg, changedUnits, candidateUnits, mark, out } = p;
  const notes = [];
  if (!candidateUnits.length) return { notes, clusters: null };
  const items = candidateUnits.map(u => u.desc);
  const res = clusterLib.clusterItems(items, {
    algorithm: cfg.clusterAlgorithm,
    clusterMax: cfg.clusterMax,
    clusterTarget: cfg.clusterTarget,
    policy: cfg.clusterMaxSaturatedPolicy,
    hitThreshold: cfg.clusterHitThreshold,
    metric: cfg.clusterSimilarityMetric,
    seed: cfg.clusterSeed
  });
  notes.push(...res.notes);
  if (res.action === 'full') {
    out.safeValves.push('8:' + SAFE_VALVES[8]);
    for (const u of candidateUnits) for (const id of u.hunkIds) mark(id, '聚类饱和策略=full → 直接全量重建');
    return { notes, clusters: res };
  }
  for (const cu of changedUnits) {
    let best = null;
    let bestScore = -1;
    let bestR = null;
    for (const cl of res.clusters) {
      const r = clusterLib.similarityToCluster(cu.desc, items, cl, { metric: cfg.clusterSimilarityMetric });
      if (r.score > bestScore + 1e-12) { bestScore = r.score; best = cl; bestR = r; }
    }
    // 「同一公共契约 → 命中即视为同族」（B-4 表格第一行），不靠加权分去凑阈值
    const contractHit = !!(bestR && bestR.detail && bestR.detail.contract && bestR.detail.contract.inter > 0);
    if (best && (bestScore + 1e-12 >= cfg.clusterHitThreshold || contractHit)) {
      const why = contractHit
        ? '命中聚类 ' + best.id + '（共用同一公共契约，视为同族）'
        : '命中聚类 ' + best.id + '（相似度 ' + bestScore.toFixed(2) + '，阈值 ' + cfg.clusterHitThreshold + '）';
      notes.push(why);
      for (const m of best.members) {
        const u = candidateUnits[m];
        if (!u) continue;
        for (const id of u.hunkIds) mark(id, why, best.evidenceOk ? null : '9');
        if (!best.evidenceOk) out.safeValves.push('9:' + SAFE_VALVES[9]);
      }
    } else {
      notes.push('未命中任何聚类（最高相似度 ' + Math.max(0, bestScore).toFixed(2) + ' < ' + cfg.clusterHitThreshold + '）→ 仅重建自己');
    }
  }
  return { notes, clusters: res };
}

/** 策略 C：调用链深度判定（上下各 N 层，两侧无交集 → 无影响） */
function runCallchainStrategy(p) {
  const { cfg, changedUnits, candidateUnits, mark, out, judgments } = p;
  const notes = [];
  const depth = cfg.callchainDepth;
  const hits = (p.found && p.found.hits) || {};
  const done = (u) => u.hunkIds.every(id => (judgments.get(String(id)) || {}).affected);
  const chainsOf = (units) => units.map(u => {
    const c = buildCallChain({ desc: u.desc, depth, hits });
    return { unit: u, chain: c };
  });
  const changedChains = chainsOf(changedUnits);
  const candChains = chainsOf(candidateUnits);
  const incomplete = changedChains.filter(c => !c.chain.complete);
  if (incomplete.length) {
    out.safeValves.push('4:' + SAFE_VALVES[4]);
    for (const u of candidateUnits) for (const id of u.hunkIds) mark(id, '改动侧调用链不完整（' + incomplete[0].chain.reason + '），按受影响处理', '4');
    return { notes, clusters: null };
  }
  for (const cc of candChains) {
    if (done(cc.unit)) continue;   // 已被更硬的信号判为受影响，不再重复给「无影响」的口径
    const ck = chainKeys(cc.chain);
    let hit = null;
    let size = 0;
    for (const fc of changedChains) {
      const n = intersectSize(ck, chainKeys(fc.chain));
      if (n > size) { size = n; hit = fc; }
    }
    if (!cc.chain.complete) {
      out.safeValves.push('4:' + SAFE_VALVES[4]);
      for (const id of cc.unit.hunkIds) mark(id, '自身调用链不完整（' + cc.chain.reason + '）→ 不得判为无影响', '4');
      continue;
    }
    if (size >= cfg.callchainMinIntersect) {
      const why = '调用链在 ' + depth + ' 层内有交集（' + size + ' 个节点：' + (hit ? hit.unit.function || hit.unit.file : '') + '）';
      for (const id of cc.unit.hunkIds) mark(id, why);
      notes.push(why);
    } else {
      notes.push('调用链在 ' + depth + ' 层内无交集 → 判定无影响（' + (cc.unit.function || cc.unit.file) + '）');
    }
  }
  return { notes, clusters: null };
}

/** 策略 D：语义关联 + 阈值（结构对齐为主，文本相似度仅微调） */
function runSemanticStrategy(p) {
  const { cfg, changedUnits, candidateUnits, mark, judgments } = p;
  const notes = [];
  const done = (u) => u.hunkIds.every(id => (judgments.get(String(id)) || {}).affected);
  for (const cu of candidateUnits) {
    if (done(cu)) continue;
    let best = 0;
    let contractHit = false;
    for (const fu of changedUnits) {
      const r = clusterLib.similarity(fu.desc, cu.desc, cfg.clusterSimilarityMetric);
      if (r.score > best) best = r.score;
      if (r.detail && r.detail.contract && r.detail.contract.inter > 0) contractHit = true;
    }
    if (best + 1e-12 >= cfg.semanticThreshold || contractHit) {
      const why = contractHit
        ? '共用同一公共契约（视为同族）'
        : '结构化描述相似度 ' + best.toFixed(2) + ' ≥ 阈值 ' + cfg.semanticThreshold;
      for (const id of cu.hunkIds) mark(id, why);
      notes.push(why);
    } else {
      notes.push('结构化描述相似度 ' + best.toFixed(2) + ' < 阈值 ' + cfg.semanticThreshold + ' → 判定无影响');
    }
  }
  return { notes, clusters: null };
}

// ============================================================================
// §11 规划书（进度文案 / 产物 stats / 两侧共用）
// ============================================================================
function buildPlan(o) {
  const x = o || {};
  const changed = (x.changed || []).map(String);
  const plan = {
    mode: x.mode === 'full' ? 'full' : 'incremental',
    changed,
    explain: Array.isArray(x.explain) ? x.explain.map(String) : changed.slice(),
    check: Array.isArray(x.check) ? x.check.map(String) : changed.slice(),
    migrated: Array.isArray(x.migrated) ? x.migrated : [],
    symbols: Array.isArray(x.symbols) ? x.symbols : [],
    reasons: x.reasons && typeof x.reasons === 'object' ? x.reasons : {},
    inconclusive: !!x.inconclusive,
    reason: String(x.reason || ''),
    scan: x.scan || null,
    error: String(x.error || ''),
    // v2.27：函数粒度的判定痕迹（供 UI / 产物 stats / 事后核对）
    units: Array.isArray(x.units) ? x.units : [],
    strategy: String(x.strategy || ''),
    repoKey: String(x.repoKey || ''),
    configSource: x.configSource && typeof x.configSource === 'object' ? x.configSource : {},
    safeValves: Array.isArray(x.safeValves) ? x.safeValves : [],
    notes: Array.isArray(x.notes) ? x.notes : [],
    record: x.record && typeof x.record === 'object' ? x.record : null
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
  if (p.error) return `增量规划失败（${p.error}）：本次按过滤后的全量重新生成，说明 ${explain} 处、检查 ${check} 处${moveNote}`;
  const tail = p.inconclusive ? `（${p.reason || '依赖关系判不出来'}，已按保守口径扩大重跑范围）` : '';
  if (!explain || !check) return `增量：${changed} 处明确变化，说明重跑 ${explain} 处、检查重跑 ${check} 处${moveNote}${tail}`;
  if (check === explain) {
    return `增量：${changed} 处明确变化，没有别的改动受影响 → 重新生成说明与检查各 ${explain} 处${moveNote}${tail}`;
  }
  return `增量：${changed} 处明确变化，另判定 ${affected} 处受本次改动影响 → 说明重跑 ${explain} 处、检查重跑 ${check} 处${moveNote}${tail}`;
}

module.exports = {
  // 兼容 v2.26 的导出面（既有调用方与用例依赖）
  extractChangedSymbols, searchSymbolRefs, analyzeImpact, buildPlan, summarize,
  RULES, GLOBAL_KINDS, GENERIC_NAMES,
  SCAN_MAX_FILES, SCAN_MAX_FILE_BYTES, SCAN_MAX_TOTAL_BYTES, SCAN_EXT, SKIP_DIRS,
  // v2.27：函数粒度判定
  locateFunction, classifyChange, detectContracts, describeHunk,
  buildCallChain, groupUnits, modulesOf,
  SAFE_VALVES, DESCRIPTION_SCHEMA_VERSION,
  // 配置（仓库级两级合并的唯一入口在 core/repoKey.js，这里转出便于调用方一处引用）
  resolveConfig: repoKeyLib.resolveConfig, defaultConfig: repoKeyLib.defaultConfig,
  CONFIG_SPEC: repoKeyLib.CONFIG_SPEC
};
