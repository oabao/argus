// engine/evidenceCheck.js —— 说明侧「平台确定性校验」（规范第六章第②关 / 契约第四章）
//
// 这一层**不经模型**：只做格式、路径、行号、能力越界的确定性判定，因此结论可复现。
// 为什么必须有这一层（两个真实事故，附录 B）：
//   B1 伪证据：纯模型批判方输出了 {"cmd":"go test ./...","output":"…undefined: Type FAIL"}，
//      该命令**从未被执行**（平台不编译不执行），结论碰巧对、证据是编的；
//   B2 越界结论：agent 写「不影响下游模块编译」，而本平台不编译，这句话无法被证实。
// 平台既然不编译不执行，就必须由确定性代码拦住「声称跑过命令 / 编译通过 / 测试通过」的产物。
//
// 设计约束：
//   · 零第三方依赖、纯同步、只读文件（可注入 opts.root，便于单测）；
//   · **只降不升**：certainty 只会被降级，绝不会因为「证据条数多」被抬高；
//   · 老产物（没有证据块）不判死：只记 warning 并给 inferred —— 向后兼容优先，
//     否则升级当天所有历史说明都会变成「证据不合规」。
//
// 反复被问到的口径（这里一次说清，代码里不再重复）：
//   · certainty = confirmed 的含义是「我读过这个文件，能指到 path:line」；
//   · 模型直连没有工具，物理上不可能 confirmed —— 它自报 confirmed 只能有两种解释：
//     要么不懂字段含义，要么在编证据。两种都必须降级。
'use strict';
const fs = require('fs');
const path = require('path');

const CERTAINTY_VALUES = ['confirmed', 'inferred', 'unknown'];
const SOURCE_VALUES = ['agent', 'model'];
// 强度序：降级 = 取更小的一档；绝不取更大的一档（只降不升）
const CERTAINTY_RANK = { confirmed: 2, inferred: 1, unknown: 0 };

// 算作「代码证据」的 kind（能指到文件位置的才算；diff 只是输入，不是证据）
const CODE_KINDS = ['code', 'file', 'source'];
// 命令/构建/测试类 kind：平台不执行命令，这类「证据」必然是编的
const FORBIDDEN_KINDS = ['command', 'shell', 'cmd', 'terminal', 'cli', 'test', 'tests', 'ci', 'build', 'output', 'stdout'];

// ---------------------------------------------------------------------------
// 能力越界识别（契约 §1.2 三条铁律 / §4.2）
// ---------------------------------------------------------------------------

// 命令执行痕迹：出现即视为「声称跑过命令」。白名单之外的命令名字要写全，
// 不能只匹配 `test`（英文散文里遍地都是）—— 必须带工具名。
const CAPABILITY_CMD_RE = new RegExp([
  '\\bgo\\s+(test|build|vet|run|generate|install)\\b',
  '\\bnpm\\s+(run\\s+)?(test|build|install|ci|start)\\b',
  '\\byarn(\\s+run)?\\s+(test|build|install)\\b',
  '\\bpnpm\\s+(run\\s+)?(test|build|install)\\b',
  '\\bnpx\\s+[\\w@./-]+',
  '\\bcargo\\s+(test|build|check|run)\\b',
  '\\b(pytest|py\\.test|tox|nox)\\b',
  '\\bmake\\s+(-\\w|[\\w.-]+\\s*$)',
  '\\b(make|cmake|gradle|mvn|maven|ant|bazel|buck)\\b',
  '\\b(mocha|jest|vitest|karma|jasmine|ava|rspec|phpunit)\\b',
  '\\b(tsc|javac|gcc|g\\+\\+|clang|dotnet\\s+(build|test|run)|msbuild)\\b',
  '\\b(bundle\\s+exec|node\\s+--test|swift\\s+build|flutter\\s+(test|build))\\b',
  '\\b(exitCode|exit_code|exit\\s+code|returncode|return_code)\\s*[:=]',
  '(^|[\\s"`])[$#>]\\s+(npm|yarn|pnpm|go|make|cargo|python|pytest|node|git|java|mvn)\\b'
].join('|'), 'i');

// 结论性措辞：本平台无法证实（契约 §1.2 铁律 1）
const CAPABILITY_CLAIM_RE = new RegExp([
  '编译(通过|成功|失败|不通过|不过)',
  '(能|可以|不能|无法|不会|不影响)[^。；;\\n]{0,14}(编译|构建)',
  '(测试|单测|用例|UT|CI|流水线)(全部)?(通过|失败|挂了|失败率|绿灯|红了)',
  '运行时(正常|异常|报错|不会|会|崩溃)',
  '(跑|执行)(了|过)(测试|单测|用例)'
].join('|'), 'i');

// 条件句 / 已标注未验证 —— 契约 §1.2 铁律 3 推荐的写法，不算越界，只提示
const HEDGE_RE = /(需|需要|待|尚未|未)(编译|运行|执行|验证)|按源码(看|维度)|源码维度|无法验证|不能验证|有条件|条件句|若要/;

// 句子切分（中文句号/分号/换行/英文句点+空格）
const SENTENCE_SPLIT_RE = /[。；;！!？?\n]+|(?<=\.)\s+/;

function firstHit(re, text) {
  const m = re.exec(String(text || ''));
  return m ? String(m[0]).slice(0, 60) : '';
}

// 逐句看结论性措辞：带 hedge 的句子算「合规的条件句」，不打回，只提示。
function scanCapabilityClaims(text) {
  const out = { blocked: [], hedged: [] };
  for (const raw of String(text || '').split(SENTENCE_SPLIT_RE)) {
    const s = raw.trim();
    if (!s) continue;
    const hit = firstHit(CAPABILITY_CLAIM_RE, s);
    if (!hit) continue;
    if (HEDGE_RE.test(s)) out.hedged.push({ hit, sentence: s.slice(0, 120) });
    else out.blocked.push({ hit, sentence: s.slice(0, 120) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 证据块解析（模型/agent 在五段正文之后输出的 ```json 片段）
// ---------------------------------------------------------------------------
const FENCE_RE = /```([A-Za-z0-9_+-]*)[ \t]*\r?\n([\s\S]*?)```/g;

function tryParseJson(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  // 第一遍解析失败是**预期的**（下一步要试「去尾逗号」），不是吞异常：
  // 第二遍仍失败就返回 null 交给调用方判「无证据块」。这里显式标注，避免守卫误判为静默失败。
  try { return JSON.parse(s); } catch (e) { /* silent-ok: 第一遍失败是预期，下面还有一遍带清理的解析 */ }
  try { return JSON.parse(s.replace(/,\s*([}\]])/g, '$1')); } catch (e) { return null; }
}

const isEvidenceObj = (o) => !!o && typeof o === 'object' && !Array.isArray(o)
  && ('certainty' in o || 'evidence' in o);

function normalizeEvidenceEntry(e) {
  const x = (e && typeof e === 'object') ? e : {};
  const out = {
    kind: String(x.kind == null ? 'code' : x.kind).trim().toLowerCase() || 'code',
    path: x.path == null ? '' : String(x.path).trim(),
    quote: x.quote == null ? '' : String(x.quote).slice(0, 500)
  };
  const line = Number(x.line);
  if (x.line != null && x.line !== '' && Number.isFinite(line)) out.line = Math.trunc(line);
  const sl = Number(x.startLine), el = Number(x.endLine);
  if (x.startLine != null && Number.isFinite(sl)) out.startLine = Math.trunc(sl);
  if (x.endLine != null && Number.isFinite(el)) out.endLine = Math.trunc(el);
  if (x.revision != null) out.revision = String(x.revision);
  if (x.cmd != null) out.cmd = String(x.cmd);
  if (x.output != null) out.output = String(x.output).slice(0, 200);
  if (x.exitCode != null) out.exitCode = x.exitCode;
  return out;
}

/**
 * 从一段文本里找结构化证据块（唯一一处结构化数据）。
 * @param {string} text
 * @returns {{hasEvidenceBlock: boolean, certainty: string, source: string,
 *            evidence: Array<object>, start: number, end: number}}
 */
function parseEvidenceBlock(text) {
  const s = String(text || '');
  const empty = { hasEvidenceBlock: false, certainty: '', source: '', evidence: [], start: -1, end: -1 };
  FENCE_RE.lastIndex = 0;
  let m;
  while ((m = FENCE_RE.exec(s)) !== null) {
    const lang = String(m[1] || '').toLowerCase();
    // 只认 json（或无语言标记）的围栏；```diff / ```js 之类明确不是证据块
    if (lang && lang !== 'json' && lang !== 'jsonc') continue;
    const obj = tryParseJson(m[2]);
    if (!isEvidenceObj(obj)) continue;
    return finishParse(obj, m.index, m.index + m[0].length);
  }
  // 兜底：有的模型不写围栏，直接贴一行 JSON（只认单行，避免吞掉正文）
  const line = /(^|\n)[ \t]*(\{[^\n]*"certainty"[^\n]*\})[ \t]*(\n|$)/.exec(s);
  if (line) {
    const obj = tryParseJson(line[2]);
    if (isEvidenceObj(obj)) {
      const start = line.index + line[1].length;
      return finishParse(obj, start, start + line[2].length);
    }
  }
  return empty;
}

function finishParse(obj, start, end) {
  const ev = Array.isArray(obj.evidence) ? obj.evidence.map(normalizeEvidenceEntry) : [];
  return {
    hasEvidenceBlock: true,
    certainty: String(obj.certainty == null ? '' : obj.certainty).trim().toLowerCase(),
    source: String(obj.source == null ? '' : obj.source).trim().toLowerCase(),
    evidence: ev, start, end
  };
}

/** 去掉证据块，只留给人看的正文（证据块是给平台校验的，不该渲染进说明卡）。 */
function stripEvidenceBlock(text) {
  const s = String(text || '');
  const b = parseEvidenceBlock(s);
  if (!b.hasEvidenceBlock || b.start < 0) return s;
  return (s.slice(0, b.start) + s.slice(b.end)).replace(/\n{3,}/g, '\n\n').trim();
}

// ---------------------------------------------------------------------------
// 文件事实（路径/行号）—— 带缓存，避免同一文件反复读
// ---------------------------------------------------------------------------
const fileCache = new Map();

function readFileFacts(abs) {
  if (fileCache.has(abs)) return fileCache.get(abs);
  let v;
  try {
    const content = fs.readFileSync(abs, 'utf8');
    const lines = content === '' ? 0 : (content.endsWith('\n') ? content.split('\n').length - 1 : content.split('\n').length);
    v = { ok: true, lines, content };
  } catch (e) {
    v = { ok: false, lines: 0, error: String((e && e.message) || e) };
  }
  fileCache.set(abs, v);
  return v;
}

/** 清缓存（单测用；生产一次校验的生命周期内共享即可）。 */
function clearCache() { fileCache.clear(); }

// 把证据里的相对路径解析到仓库根内；越界（../ 或绝对路径跑到根外）返回 null
function resolveInRoot(root, rel) {
  const r = String(root || '').trim();
  if (!r) return { abs: '', escape: false, rootless: true };
  const p = String(rel || '').trim();
  if (!p) return { abs: '', escape: false, rootless: false };
  const abs = path.isAbsolute(p) ? path.resolve(p) : path.resolve(r, p);
  const inner = path.relative(path.resolve(r), abs);
  const escape = inner.startsWith('..') || path.isAbsolute(inner);
  return { abs, escape, rootless: false };
}

const DEFAULT_LOG = (level, code, payload) => {
  try {
    // 结构化一行，方便接告警（与 explainer 的 [argus][save-failed] 同一风格）
    console.error(`[argus][evidence-${level}] ${code} ${JSON.stringify(payload || {})}`);
  } catch (e) { /* silent-ok: 日志输出失败不能反过来让校验本身失败（否则校验器成了故障源） */ }
};

// ---------------------------------------------------------------------------
// 规则清单（对外可读，验收文档与用例都按这张表逐条核对）
// ---------------------------------------------------------------------------
const RULES = [
  {
    code: 'E_PATH_MISSING', severity: 'block', title: '证据指向的文件不存在',
    why: '契约 §4.1：path 必须真实存在，否则就是「引用造假」'
  },
  {
    code: 'E_PATH_ESCAPE', severity: 'block', title: '证据路径越出仓库根',
    why: '路径穿越（../ 或绝对路径指向根外）不是有效证据，且属越权读取'
  },
  {
    code: 'E_EVIDENCE_FORMAT', severity: 'block', title: '证据条目格式不合规',
    why: '契约 §4.1：source / kind / path 必须是平台指定值，缺一个就无法校验'
  },
  {
    code: 'E_LINE_RANGE', severity: 'block', title: '证据行号超出文件实际行数',
    why: '契约 §4.1：startLine ≤ endLine 且必须落在文件内，否则是无法定位的证据'
  },
  {
    code: 'E_CONFIRMED_NO_CODE', severity: 'block', title: 'certainty=confirmed 却没有可定位的代码证据',
    why: '契约 §4.3：confirmed 但证据为空 → 退回；confirmed 的语义就是「我读到了这一行」'
  },
  {
    code: 'E_MODEL_CONFIRMED', severity: 'block', title: '模型来源却标 confirmed',
    why: '契约 §1.1：模型无工具，物理上不可能读到仓库 → 必然降级为 inferred'
  },
  {
    code: 'E_FAKE_EVIDENCE', severity: 'block', title: '伪证据：出现命令执行痕迹',
    why: '契约 §1.2 / §4.2：平台不编译不执行，命令与输出必然是编的，整条退回并告警'
  },
  {
    code: 'E_CAPABILITY_CLAIM', severity: 'block', title: '越界结论：声称编译/测试/运行结果',
    why: '契约 §1.2 铁律 1：这类结论在本平台无法被证实，必须改写成条件句'
  },
  {
    code: 'E_SOURCE_LIE', severity: 'block', title: '自述来源与平台记录不一致',
    why: '契约 §4.1：source 由平台指定，不许自填（模型自称 agent 就是想蒙过第 5 条）'
  },
  {
    code: 'E_REVISION_MISMATCH', severity: 'block', title: '证据版本与目标版本不一致',
    why: '契约 §4.1：revision 必须等于 target revision，否则是旧版本的证据'
  },
  {
    code: 'E_CERTAINTY_MISSING', severity: 'warn', title: '证据块缺少合法的 certainty',
    why: '字段缺失不判死（老产物兼容），但按 inferred 处理并提示'
  },
  {
    code: 'E_LINE_MISSING', severity: 'warn', title: '代码证据没有行号',
    why: '没有行号就无法定位，不计入 confirmed 的可定位证据，但保留为参考'
  },
  {
    code: 'W_NO_EVIDENCE_BLOCK', severity: 'warn', title: '说明没有带结构化证据块',
    why: '老产物 / 模型未按格式输出：不判死，certainty 按 inferred 处理'
  },
  {
    code: 'W_QUOTE_NOT_FOUND', severity: 'warn', title: '证据 quote 在文件里找不到',
    why: '引用片段对不上说明可能被改写或引错，提示人工确认（不判死，避免空白/缩进差异误杀）'
  },
  {
    code: 'W_CAPABILITY_HEDGED', severity: 'warn', title: '编译/运行相关表达已写成条件句',
    why: '契约 §1.2 铁律 3 推荐的写法：保留但不升级 certainty'
  }
];

const RULE_BY_CODE = RULES.reduce((acc, r) => { acc[r.code] = r; return acc; }, {});

// ---------------------------------------------------------------------------
// 主校验
// ---------------------------------------------------------------------------
const lower = (x) => String(x == null ? '' : x).trim().toLowerCase();

/**
 * 校验一份说明产物的证据链（确定性，不调模型）。
 * @param {object} section {body, certainty, source, evidence, hasEvidenceBlock}
 * @param {object} [opts] {root, source, revision, log}
 *   root      仓库根（相对路径的基准）。不给则跳过文件存在性校验（只做格式与能力越界）
 *   source    平台记录的真实来源（agent|model），优先于产物自述
 *   revision  目标版本号，给了才校验证据里的 revision
 *   log       (level, code, payload) => void，默认写 stderr
 * @returns {{ok:boolean, violations:Array, certainty:string, declared:string,
 *            source:string, evidence:Array, stats:object, downgraded:boolean,
 *            reason:string, blocked:boolean}}
 */
function check(section, opts) {
  const o = opts || {};
  const log = typeof o.log === 'function' ? o.log : DEFAULT_LOG;
  const sec = section || {};
  const body = String(sec.body == null ? (sec.text == null ? '' : sec.text) : sec.body);
  const violations = [];
  const push = (code, message, extra) => violations.push(Object.assign(
    { code, message, severity: (RULE_BY_CODE[code] && RULE_BY_CODE[code].severity) || 'block' },
    extra || {}
  ));

  // ---- ① 来源：平台记录优先（source 不许自填）----
  const normSrc = (x) => { const s = lower(x); return SOURCE_VALUES.indexOf(s) >= 0 ? s : ''; };
  const platSrc = normSrc(o.source);
  const selfSrc = normSrc(sec.source);
  if (platSrc && selfSrc && platSrc !== selfSrc) {
    push('E_SOURCE_LIE', `证据块自述来源「${selfSrc}」，与平台记录的「${platSrc}」不符`);
  }
  const source = platSrc || selfSrc || 'model';

  // ---- ② 声明值 ----
  const declaredRaw = lower(sec.certainty);
  const declared = CERTAINTY_VALUES.indexOf(declaredRaw) >= 0 ? declaredRaw : '';
  const rawEv = Array.isArray(sec.evidence) ? sec.evidence : [];
  const hasBlock = sec.hasEvidenceBlock === true || !!declared || rawEv.length > 0;
  if (hasBlock && !declared) {
    push('E_CERTAINTY_MISSING', `certainty 缺失或不合法：${JSON.stringify(sec.certainty == null ? '' : sec.certainty)}（应为 ${CERTAINTY_VALUES.join(' / ')}）`);
  }
  if (!hasBlock) {
    push('W_NO_EVIDENCE_BLOCK', '没有结构化证据块：certainty 按 inferred 处理（老产物兼容）');
  }

  // ---- ③ 逐条校验证据 ----
  const root = String(o.root || '');
  const kept = [];
  let fakeCount = 0;
  for (let i = 0; i < rawEv.length; i++) {
    const e = normalizeEvidenceEntry(rawEv[i]);
    const at = i + 1;
    if (!rawEv[i] || typeof rawEv[i] !== 'object') {
      push('E_EVIDENCE_FORMAT', `第 ${at} 条证据不是对象`, { index: i });
      continue;
    }
    // 命令/测试类 kind、或带 cmd/output/exitCode 字段 → 伪证据（平台从不执行命令）
    const kindForged = FORBIDDEN_KINDS.indexOf(e.kind) >= 0;
    const fieldForged = e.cmd != null || e.output != null || e.exitCode != null;
    const cmdInQuote = !!firstHit(CAPABILITY_CMD_RE, e.quote);
    if (kindForged || fieldForged || cmdInQuote) {
      fakeCount++;
      push('E_FAKE_EVIDENCE',
        `第 ${at} 条证据是命令类/命令痕迹证据（kind=${e.kind}${fieldForged ? '，含 cmd/output/exitCode 字段' : ''}` +
        `${cmdInQuote ? `，quote 含「${firstHit(CAPABILITY_CMD_RE, e.quote)}」` : ''}）：本平台不编译不执行，此类证据必然是编的`,
        { index: i });
      continue;
    }
    if (CODE_KINDS.indexOf(e.kind) < 0 && e.kind !== 'diff' && e.kind !== 'doc' && e.kind !== 'config' && e.kind !== 'other') {
      push('E_EVIDENCE_FORMAT', `第 ${at} 条证据的 kind「${e.kind}」不在平台指定范围内`, { index: i });
      continue;
    }
    if (!e.path) {
      push('E_EVIDENCE_FORMAT', `第 ${at} 条证据缺少 path`, { index: i });
      continue;
    }
    // 版本一致性
    if (o.revision && e.revision && String(e.revision) !== String(o.revision)) {
      push('E_REVISION_MISMATCH', `第 ${at} 条证据的 revision（${e.revision}）与目标版本（${o.revision}）不一致`, { index: i });
      continue;
    }
    const loc = resolveInRoot(root, e.path);
    if (loc.escape) {
      push('E_PATH_ESCAPE', `第 ${at} 条证据的路径「${e.path}」越出仓库根`, { index: i });
      continue;
    }
    let verified = false;
    if (!loc.rootless) {
      const facts = readFileFacts(loc.abs);
      if (!facts.ok) {
        push('E_PATH_MISSING', `第 ${at} 条证据指向的文件不存在或不可读：${e.path}`, { index: i });
        continue;
      }
      // 行号校验
      const hasLine = e.line != null;
      const hasRange = e.startLine != null || e.endLine != null;
      const sl = hasRange ? (e.startLine != null ? e.startLine : e.endLine) : null;
      const el = hasRange ? (e.endLine != null ? e.endLine : e.startLine) : null;
      if (hasRange && sl > el) {
        push('E_LINE_RANGE', `第 ${at} 条证据 startLine(${sl}) > endLine(${el})`, { index: i });
        continue;
      }
      const probe = hasLine ? e.line : (el != null ? el : null);
      if (probe != null && (probe < 1 || probe > facts.lines)) {
        push('E_LINE_RANGE', `第 ${at} 条证据行号 ${probe} 超出文件实际行数（${e.path} 共 ${facts.lines} 行）`, { index: i });
        continue;
      }
      if (probe == null && CODE_KINDS.indexOf(e.kind) >= 0) {
        push('E_LINE_MISSING', `第 ${at} 条代码证据没有行号（path=${e.path}），不计入可定位证据`, { index: i });
      }
      // quote 是否真的在文件里（只提示，不判死：缩进/换行差异会误杀）
      if (e.quote) {
        const norm = (t) => String(t).replace(/\s+/g, ' ').trim();
        if (norm(e.quote) && norm(facts.content).indexOf(norm(e.quote)) < 0) {
          push('W_QUOTE_NOT_FOUND', `第 ${at} 条证据的 quote 在 ${e.path} 里找不到`, { index: i });
        }
      }
      verified = probe != null;
    }
    kept.push(Object.assign({}, e, { verified }));
  }

  // ---- ④ 正文能力越界 ----
  const claims = scanCapabilityClaims(body);
  for (const c of claims.blocked) {
    push('E_CAPABILITY_CLAIM', `正文出现无法证实的结论「${c.hit}」（原句：${c.sentence}）`);
  }
  for (const c of claims.hedged) {
    push('W_CAPABILITY_HEDGED', `正文把「${c.hit}」写成条件句（符合契约 §1.2 铁律 3）`);
  }
  // 正文里的命令执行痕迹（不是 suggestion 而是「我跑了」的陈述）同样算伪证据
  const cmdInBody = firstHit(CAPABILITY_CMD_RE, body);
  if (cmdInBody && !HEDGE_RE.test(body)) {
    fakeCount++;
    push('E_FAKE_EVIDENCE', `正文出现命令执行痕迹「${cmdInBody}」：平台不执行命令，这段输出必然是编的`);
  }

  // ---- ⑤ 计算 certainty（只降不升）----
  const locatableCode = kept.filter(e => CODE_KINDS.indexOf(e.kind) >= 0 && e.verified === true);
  const hasCode = locatableCode.length > 0;
  // weaker(a,b) = 取更弱的一档。全模块**只有这一个**改 certainty 的入口，
  // 保证「只降不升」是结构性约束，不是靠每处调用自觉。
  const weaker = (a, b) => (CERTAINTY_RANK[a] <= CERTAINTY_RANK[b] ? a : b);
  let certainty = declared || 'inferred';

  // 规则 3：confirmed 必须有 ≥1 条可定位代码证据（按**声明值**判，判定依据不随降级漂移）
  if (declared === 'confirmed' && !hasCode) {
    push('E_CONFIRMED_NO_CODE',
      `certainty=confirmed，但没有任何带 path:line 的代码证据（共 ${kept.length} 条证据，可定位代码证据 0 条）→ 降级为 inferred`);
    certainty = weaker(certainty, 'inferred');
  }
  // 规则 5：模型来源不许 confirmed
  if (declared === 'confirmed' && source === 'model') {
    push('E_MODEL_CONFIRMED',
      '来源是模型直连（无工具、看不到仓库），却标 confirmed → 降级为 inferred');
    certainty = weaker(certainty, 'inferred');
  }
  // 规则 4：伪证据 → 整份说明的确定性一律降为 unknown（编过证据，后面的话不能信）
  if (fakeCount > 0) {
    // 强制到最弱一档 —— 不走 weaker()：这里不是「取较小」，而是「一律判为无法确定」
    certainty = 'unknown';
    log('fake', 'E_FAKE_EVIDENCE', { body: body.slice(0, 80), fakeCount, source });
  }
  // 越界结论（非条件句）→ 最多只能 inferred。
  // 为什么不是直接 unknown：正文说「测试通过」不一定整份说明都废，但它**不能**承载确定性。
  if (claims.blocked.length) certainty = weaker(certainty, 'inferred');

  const blocked = violations.some(x => x.severity === 'block');
  const reason = (violations.find(x => x.severity === 'block') || {}).message || '';
  return {
    ok: !blocked,
    blocked,
    violations,
    certainty,
    declared: declared || '',
    source,
    evidence: kept,
    downgraded: !!declared && certainty !== declared,
    reason,
    stats: {
      total: rawEv.length,
      kept: kept.length,
      dropped: rawEv.length - kept.length,
      code: locatableCode.length,
      fake: fakeCount,
      claims: claims.blocked.length,
      hedged: claims.hedged.length
    }
  };
}

/** 便捷入口：直接从「带证据块的原始文本」校验（解析 + 校验一步到位）。 */
function checkText(text, opts) {
  const b = parseEvidenceBlock(text);
  const stripped = stripEvidenceBlock(text);
  return check({
    body: stripped, certainty: b.certainty, source: b.source,
    evidence: b.evidence, hasEvidenceBlock: b.hasEvidenceBlock
  }, opts);
}

module.exports = {
  // 规则表（验收文档 / 用例按这张表逐条核对）
  RULES, RULE_BY_CODE,
  CERTAINTY_VALUES, SOURCE_VALUES, CERTAINTY_RANK, CODE_KINDS, FORBIDDEN_KINDS,
  CAPABILITY_CMD_RE, CAPABILITY_CLAIM_RE, HEDGE_RE,
  // 解析
  parseEvidenceBlock, stripEvidenceBlock, normalizeEvidenceEntry,
  // 校验
  check, checkText,
  // 测试辅助
  clearCache, fileFacts: readFileFacts,
  scanCapabilityClaims
};
