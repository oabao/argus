// engine/moduleAttention.js —— 模块关注度评估（纯函数，确定性，可单测）
//
// 依据：docs/模块关注度评估标准.md（v1，2026-12-07）
//
// 为什么要有这个模块：
// 原来每个模块只有一个「风险等级」，判据是 `c >= 8 ? 中风险 : 低风险`（c = 改动处数），
// 阈值拍脑袋、why 只写「10 处改动」，用户看不出凭什么；而且「风险」这个词
// 会让用户以为平台在说「代码有缺陷」—— 但平台不编译不执行，物理上做不到。
//
// 现在的口径：三个维度各自打分，最后合成「关注等级」。
//   改动量 V：文件数 / 改动位置数 / 正式代码行数
//   影响面 I：全局默认值 / 接口契约 / 重点链路 / 是否有正式代码
//   复杂度 C：模板特化·并发·递归 / 一般复杂结构 / 嵌套深度或大步长
//
// **硬边界**：本模块只做静态文本与路径的事实判断，
// 绝不输出「代码有缺陷 / 能否编译 / 测试是否通过 / 运行时如何」这类结论。
// 无法由静态证据确认的，一律不计分（并在 reason 里说明「未检出」）。
'use strict';

// ---------------- 路径分类 ----------------

const RE_TEST = /(^|\/)(test|tests|testing)\/|_test\.|Test\.java$|_spec\.|(^|\/)spec\//i;
const RE_DOC = /\.(md|txt|rst|adoc)$|(^|\/)(docs?|documentation)\//i;
const RE_BUILD = /(^|\/)CMakeLists\.txt$|\.cmake$|\.gradle$|(^|\/)package\.json$|(^|\/)Makefile$|\.bzl$/i;

function isTestPath(p) { return RE_TEST.test(String(p || '')); }
function isDocPath(p) { return !isTestPath(p) && RE_DOC.test(String(p || '')); }
function isBuildPath(p) { return !isTestPath(p) && !isDocPath(p) && RE_BUILD.test(String(p || '')); }
/** 非正式代码：测试 / 文档 / 构建清单（这三类不改变运行行为） */
function isNonCodePath(p) { return isTestPath(p) || isDocPath(p) || isBuildPath(p); }

// ---------------- 行过滤：只要正式代码行 ----------------

/** 判断一行是否「空行或纯注释」。语言无关的启发式，宁可漏判（把注释算成代码）也不误杀代码。 */
function isBlankOrComment(line) {
  const t = String(line || '').trim();
  if (!t) return true;
  return /^(\/\/|\/\*|\*|\*\/|#(?!include|define|if|ifdef|ifndef|endif|else|elif)|--|<!--|"""|''')/.test(t);
}

/**
 * 从 diff 文本里抽出「新增/删除的正式代码行」。
 * 只取以 + 或 - 开头的行（排除 +++ / --- 文件头），剔除空行与纯注释。
 * 返回 { lines: string[], added: number, removed: number }
 */
function codeLinesOf(diffText) {
  const out = [];
  let added = 0;
  let removed = 0;
  for (const raw of String(diffText || '').split('\n')) {
    if (!raw) continue;
    const c = raw[0];
    if (c !== '+' && c !== '-') continue;
    if (raw.startsWith('+++') || raw.startsWith('---')) continue;
    const body = raw.slice(1);
    if (isBlankOrComment(body)) continue;
    if (c === '+') added++; else removed++;
    out.push(body);
  }
  return { lines: out, added, removed };
}

// ---------------- 敏感面规则 ----------------

// 全局默认值（配置项）识别。
// 为什么不能只看变量名：实测 starrocks 的配置项叫 `jdbc_connection_timeout_ms`，
// 不带 default_ 前缀，但它是 @ConfField 注册的服务端配置，改它会改变所有实例的默认行为。
// 所以三类信号任一命中即算：
//   ① 变量名带 default_/DEFAULT_/global 前缀 + 赋值
//   ② 打了配置注解（@ConfField / @Config / @Value / @ConfigProperty 等）
//   ③ 显式注册调用（Config.add / registerConf / define 宏）
const RE_GLOBAL_NAME = /\b(default_[A-Za-z0-9_]+|DEFAULT_[A-Z0-9_]+|global[A-Za-z0-9_]*)\b/;
const RE_CONFIG_ANNO = /@(?:ConfField|ConfDynamic|Config|ConfigProperty|Value|Setting|Option)\b/;
const RE_CONFIG_REGISTER = /\b(?:Config\.add\w*|registerConf\w*|addConf\w*|define\s*\(|DEFINE_\w+)\s*\(/;
const RE_ASSIGN = /(=|:=|:\s*\w+\s*=)/;

// 接口契约：签名 / 继承 / 路由 / 注册表
const RE_CONTRACT = new RegExp([
  '\\b(?:public|protected)\\s+(?:static\\s+|final\\s+|abstract\\s+|synchronized\\s+)*[\\w<>\\[\\],.\\s]+\\s+\\w+\\s*\\(', // 方法签名
  '\\binterface\\s+\\w+',
  '\\bvirtual\\s+[\\w:<>,\\s*&]+\\s+\\w+\\s*\\(',
  '\\boverride\\b',
  '\\b(?:get|post|put|delete|route|addRoute|HandleFunc)\\s*\\(\\s*["\']',                // 路由注册
  '\\bregister[A-Za-z0-9_]*\\s*\\(',                                                      // 注册表
  '\\baddBuiltin\\s*\\('
].join('|'));

// 重点链路：名称类（须出现在代码语句里，不是只出现在路径）
const RE_CORE = /\b(transaction|scheduler|planner|catalog|storage|auth|permission|replication|consensus)\b/i;

// 复杂度：强结构
const RE_C3 = new RegExp([
  '\\btemplate\\s*<',
  '\\bstd::mutex\\b', '\\block_guard\\b', '\\bunique_lock\\b', '\\bscoped_lock\\b',
  '\\bstd::atomic\\b', '\\bcondition_variable\\b', '\\bstd::thread\\b',
  '\\bcompare_exchange', '\\bstd::recursive_mutex\\b'
].join('|'));
// 弱结构
const RE_C2 = new RegExp([
  '\\btemplate\\b', '\\btypename\\s+\\w+', '\\bauto\\s+\\w+\\s*=',
  '\\bmutex\\b', '\\batomic\\b', '\\bspinlock\\b', '\\brwlock\\b',
  '\\bvolatile\\b', '\\b__atomic_'
].join('|'));

// 误报抑制：字段名语境（前后只有 name/key/field/timeout/config 之类）
const RE_FIELD_CTX = /^\s*(?:public|private|protected|final|static|\s)*[\w<>\[\]]+\s+(lockTimeout|threadName|timeoutName|lockName)\s*[;=]/i;

/**
 * 扫描一个模块的敏感面命中情况。
 * @param {Array} hunks  [{ id, file, header, diffText }]
 * @returns {{globalDefault:Array, contract:Array, core:Array, hasProduction:bool, complex3:Array, complex2:Array, maxHunkLines:number}}
 */
function scanSensitive(hunks) {
  const list = Array.isArray(hunks) ? hunks : [];
  const hit = { globalDefault: [], contract: [], core: [], hasProduction: false, complex3: [], complex2: [], maxHunkLines: 0 };

  for (const h of list) {
    const file = String((h && h.file) || '');
    const nonCode = isNonCodePath(file);
    if (!nonCode) hit.hasProduction = true;

    const { lines } = codeLinesOf(h && h.diffText);
    // 正式代码规模（单处最大行数），用于复杂度 3 分判定
    const codeN = lines.length;
    if (codeN > hit.maxHunkLines) hit.maxHunkLines = codeN;

    // 敏感面只对**正式代码**有意义（测试里的 public 方法不算接口契约）
    if (nonCode) continue;

    const at = String((h && h.header) || '');
    let gotGlobal = false;
    let gotContract = false;
    let gotC3 = false;
    let gotC2 = false;

    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      // 字段名语境直接跳过（防 lockTimeout 之类误报）
      if (RE_FIELD_CTX.test(ln)) continue;

      if (!gotGlobal) {
        // 注解/注册调用本身即可判定（它们就是「把这一项注册成配置」的动作）
        const annoHit = RE_CONFIG_ANNO.test(ln) || RE_CONFIG_REGISTER.test(ln);
        const nameHit = RE_GLOBAL_NAME.test(ln);
        if (annoHit || nameHit) {
          // 名字命中时，同一行或相邻行还要有赋值，避免「注释里提到 default_xxx」
          const ctx = lines.slice(Math.max(0, i - 1), i + 3).join('\n');
          if (annoHit || RE_ASSIGN.test(ctx)) {
            hit.globalDefault.push({ file, header: at, line: ln.trim().slice(0, 160) });
            gotGlobal = true;
          }
        }
      }
      if (!gotContract && RE_CONTRACT.test(ln)) {
        hit.contract.push({ file, header: at, line: ln.trim().slice(0, 160) });
        gotContract = true;
      }
      if (RE_CORE.test(ln) && hit.core.length < 3 &&
          /[=(:]|\breturn\b|\bif\b|\bcall\b|\bnew\b/i.test(ln)) {
        hit.core.push({ file, header: at, line: ln.trim().slice(0, 160) });
      }
      if (!gotC3 && RE_C3.test(ln)) { hit.complex3.push({ file, header: at, line: ln.trim().slice(0, 160) }); gotC3 = true; }
      else if (!gotC2 && RE_C2.test(ln)) { hit.complex2.push({ file, header: at, line: ln.trim().slice(0, 160) }); gotC2 = true; }
    }
  }
  return hit;
}

// ---------------- 三维度打分 ----------------

/** 改动量 V：任一指标达标即取该档，不累加（避免「文件多但每处很小」虚高） */
function scoreVolume(F, H, L) {
  const vF = F >= 5 ? 3 : F >= 3 ? 2 : F >= 1 ? 1 : 0;
  const vH = H >= 10 ? 3 : H >= 4 ? 2 : H >= 1 ? 1 : 0;
  const vL = L >= 500 ? 3 : L >= 100 ? 2 : L >= 1 ? 1 : 0;
  return { v: Math.max(vF, vH, vL), vF, vH, vL };
}

/** 影响面 I：取各规则最高分 */
function scoreImpact(hit, nonCodeOnly) {
  if (hit.globalDefault.length) return { i: 3, why: 'global', detail: hit.globalDefault };
  if (hit.contract.length) return { i: 3, why: 'contract', detail: hit.contract };
  if (hit.core.length) return { i: 2, why: 'core', detail: hit.core };
  if (!nonCodeOnly && hit.hasProduction) return { i: 1, why: 'production', detail: [] };
  return { i: 0, why: 'none', detail: [] };
}

/** 复杂度 C */
function scoreComplex(hit, nonCodeOnly) {
  if (nonCodeOnly) return { c: 0, why: 'noncode', detail: [] };
  if (hit.complex3.length || hit.maxHunkLines >= 200) {
    return { c: 3, why: hit.complex3.length ? 'strong' : 'bigHunk', detail: hit.complex3.slice(0, 2) };
  }
  if (hit.complex2.length) return { c: 2, why: 'weak', detail: hit.complex2.slice(0, 2) };
  if (hit.maxHunkLines >= 50) return { c: 1, why: 'biggish', detail: [] };
  return { c: 0, why: 'none', detail: [] };
}

/**
 * 综合等级。
 * 注意第一条降档规则：纯测试/文档/构建且无影响面、无复杂度 → 低。
 * 理由：这类改动不改变运行行为，列出来是给用户核对测试意图，不是让他优先读。
 * （codex 原方案会给「中」，与用户预期不符，这里按用户口径修正。）
 */
function gradeOf(v, i, c, nonCodeOnly) {
  if (nonCodeOnly && i === 0 && c === 0) return 'low';
  if (i === 3 || c === 3) return 'high';
  if (v === 3 && i >= 2) return 'high';
  if (i === 2 || c === 2 || v >= 2) return 'mid';
  return 'low';
}

// ---------------- 对外：评估一个模块 ----------------

const LEVEL_TEXT = { high: '高关注', mid: '中关注', low: '低关注' };
const WHY_TEXT = {
  global: '改了全局默认值或配置项',
  contract: '改了接口契约（签名 / 继承 / 路由 / 注册表）',
  core: '改动落在重点链路相关代码里',
  production: '有正式代码改动',
  none: '未检出公共接口、重点链路或全局默认值变化'
};
const C_WHY_TEXT = {
  strong: '含模板特化 / 并发 / 锁 / 原子操作',
  bigHunk: '单处改动规模较大',
  weak: '含泛型 / 锁 / 原子等结构',
  biggish: '单处改动中等规模',
  noncode: '测试 / 文档 / 构建类改动',
  none: '未检出并发、锁、模板特化、递归等复杂结构'
};

/**
 * @param {object} m 模块（含 hunks / files）
 * @param {object} ctx { hunksById } —— 用来查每处改动的 diff 原文
 */
function evaluateModule(m, ctx) {
  const mod = m || {};
  const byId = (ctx && ctx.hunksById) || {};
  const ids = Array.isArray(mod.hunks) ? mod.hunks : [];

  const list = ids.map(id => byId[id]).filter(Boolean);
  const files = new Set(list.map(h => String(h.file || '')).filter(Boolean));

  let codeLines = 0;
  for (const h of list) {
    const r = codeLinesOf(h.diffText);
    codeLines += r.added + r.removed;
  }

  const F = files.size;
  const H = ids.length;
  const L = codeLines;
  const nonCodeOnly = files.size > 0 && [...files].every(isNonCodePath);

  const hit = scanSensitive(list);
  const vol = scoreVolume(F, H, L);
  const imp = scoreImpact(hit, nonCodeOnly);
  const cpx = scoreComplex(hit, nonCodeOnly);
  const level = gradeOf(vol.v, imp.i, cpx.c, nonCodeOnly);

  // 依据文案（给界面直接用；含变量占位替换后的成品）
  const impactText = imp.i === 0
    ? '仅发现测试 / 文档 / 构建类改动，未检出公共接口、重点链路或全局默认值变化'
    : WHY_TEXT[imp.why];
  const complexText = cpx.c === 0
    ? C_WHY_TEXT[cpx.why] + (hit.maxHunkLines ? '；单个改动最大 ' + hit.maxHunkLines + ' 行' : '')
    : C_WHY_TEXT[cpx.why] + (hit.maxHunkLines ? '；单个改动最大 ' + hit.maxHunkLines + ' 行' : '');

  return {
    version: 1,
    level,                          // high | mid | low
    levelText: LEVEL_TEXT[level],
    volume: { score: vol.v, files: F, hunks: H, codeLines: L, detail: { vF: vol.vF, vH: vol.vH, vL: vol.vL } },
    impact: { score: imp.i, why: imp.why, text: impactText, evidence: imp.detail.slice(0, 3) },
    complexity: { score: cpx.c, why: cpx.why, text: complexText, evidence: cpx.detail },
    // 供界面渲染「命中的原始代码行」
    evidence: {
      globalDefault: hit.globalDefault.slice(0, 2),
      contract: hit.contract.slice(0, 2),
      core: hit.core.slice(0, 2),
      complex: cpx.detail
    }
  };
}

module.exports = {
  evaluateModule,
  scanSensitive,
  scoreVolume,
  scoreImpact,
  scoreComplex,
  gradeOf,
  codeLinesOf,
  isBlankOrComment,
  isTestPath,
  isDocPath,
  isBuildPath,
  isNonCodePath,
  LEVEL_TEXT,
  WHY_TEXT,
  C_WHY_TEXT
};
