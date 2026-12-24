// engine/detector.js —— v2 核心新能力：「AI 评审发现（Findings）」引擎
// Detector 角色（5.4）：按评审规则库找问题，输出结构化 Finding（severity/category/confidence/依据/建议）。
// 契约铁律：模型输出必须过 core/contract.validateFindings 校验，失败/不合法一律拒收并针对性重试一次；
// 全部产物只落 store.findings[hunkId]，状态默认 draft —— 采纳/驳回只能由人触发（人守门，D5）。
// v2.1 扩展：
//   - 规则库注入（M4）：engine/rules.buildRulesBlock() 拼进系统提示词；
//   - 多模型评审（M3b）：payload.mode='parallel' 时每个文件并行跑全部参与模型，Findings 标注 detectedBy，
//     相同问题（同 hunkId + 同标题归一化）合并为一条、detectedBy 记「模型A+模型B」（跨模型共识加权）；
//   - GitLab MR 模式（M2b）：payload.diffText 存在时不再跑本地 git，直接解析 MR diff。
// v2.2 扩展：
//   - 多本地 agent 并行（用户需求 #3）：parallel 模式下 settings.reviewAgents 中启用的本地 agent
//     （claude / codex / opencode …各自独立模型与 env）与模型一起并行跑同一文件，agent 输出同样过
//     JSON 契约校验，detectedBy 标注 agent 名；agent 失败不阻断其他评审器；
//   - LLM 仲裁去重（M6 Arbitrator）：settings.arbitratorEnabled 且并行模式下，确定性合并后若同文件
//     存在 ≥2 条来自不同评审器的发现，交主模型做一次仲裁合并（近似重复归并 / 严重度校准）；
//     仲裁输出同样过契约校验，失败则保留确定性合并结果（永不因仲裁失败丢结果）。
'use strict';
const path = require('path');
const { runGit, isSafeRef } = require('../core/git');
const { parseUnifiedDiff, decorateHunks } = require('../core/diffparse');
const { normalizeHeader } = require('../core/anchor');
const { ensureStoreShape, validateFindings, findingsSummary } = require('../core/contract');
const { filterFiles, skipNote } = require('../core/pathfilter');
const { runIsCurrent } = require('../core/taskstate');
const { materializeAgentCtx } = require('./agentctx');
const { hunkBlock, mergeSave, verificationSnapshot } = require('./explainer');
const { poolMap } = require('../core/pool');   // v2.26（T4）：有界并发池（唯一实现）
const worktree = require('../core/worktree');
const engineTools = require('./tools');

// 提示词分两版：agent 能真读仓库，模型直连不能。
//
// 2026-11-26 用户反馈（截图）：一条「严重」发现的依据写着「_running_caps 成员声明与初始化位置
// （未在本次 diff 中给出）」。追问「运行 AI 检查不是要求扫描整个代码库吗」。
// 查下来是**提示词与执行能力不匹配**：FINDINGS_SYSTEM 与 buildPrompt 两处都写着
// 「你有权读取仓库里的任意文件 / 请结合全仓库代码判断」，但那句话只对 agent 成立；
// 模型直连（detectedBy=模型名）拿到的只有 diff 片段，无法执行任何读取。
// 后果有两个：诚实的模型只能写「未在 diff 中给出」（就是用户看到的那条），
// 不诚实的模型会直接编造「我查了 xxx 文件」——后者更要命。
// 所以按执行者拆开：agent 版保留「必须去读」，模型版如实声明能力边界，并要求
// 「需要改动之外的信息才能定性时，severity 不高于 minor、confidence 必须 low」。
const FINDINGS_HEAD =
  '你是严格把关的资深代码评审员（Detector 角色）。下面给你同一文件内的若干处代码变更（带 [HUNK_ID]）作为**检查入口**，' +
  '请逐处检查并只报告真实存在的问题。\n';
const FINDINGS_SCOPE_AGENT =
  '【范围：改动是入口，不是检查范围】你有权读取仓库里的任意文件，包括本次没有改动、以及被「跳过目录 / 跳过非代码」过滤掉的文件' +
  '（过滤只用于少生成说明、让界面简洁，不限制你能看什么）。判断必须结合全库代码，不得只在改动行附近下结论。\n';
const FINDINGS_RULES_AGENT =
  '【取证优先于省 token】准确性和质量优先，允许变慢、允许多读文件；宁可多查几个文件，也不许凭印象推断。硬要求：\n' +
  'a) 任何结论若依赖「别处没有做某事」（缺列 / 缺校验 / 未注册 / 不一致 / 没被清理 / 没有迁移），' +
  '必须先在仓库里搜索确认别处是否已有处理（同目录同前缀的迁移、兄弟模块、配置默认值、路由与权限表）；' +
  '找到反例就撤销或改写这条结论，找不到才允许下结论。\n' +
  'b) 结论依赖仓库其它文件时（调用方、迁移链、序列化契约、权限表），必须真的去读那些文件，不许推断。\n' +
  'c) evidence 必须可核对：写清「文件路径:行号」与关键代码片段；写不出具体位置就不要报这条。\n' +
  'd) 取证没做完不许把猜测写成事实：可以把 confidence 标 low 并写明「未验证的前提：…」，但不能给出确定语气。\n';
// 模型直连版：如实说明能力边界，并把「报不报」的门槛写死
// 口径（用户 2026-11-26 拍板）：看不到上下文就只看本 diff 与材料里的关联上下文；
// **只有非常明确的代码逻辑问题才落为问题，上下文缺失的一律不报**（不是降级成 minor/待核对）。
// 理由：一条「我怀疑 X 没初始化，但我看不到」的条目对评审人是纯噪音，按口径它还会被驳回、计成误报。
const FINDINGS_SCOPE_MODEL =
  '【范围：你只能看到我给出的材料】你没有读取仓库、执行命令或搜索代码的能力，能看到的只有下面这些内容' +
  '（本次 diff 的片段、作者填的改动背景、规则库、知识库摘录）。不要假装能看别处。\n' +
  '【报还是不报 —— 这条比多报几条重要】只报「完全靠这份材料就能确证」的代码逻辑问题。可以报的典型：\n' +
  '· 本次改动自己引入的明确逻辑错误：空值解引用、越界、条件写反、异常被吞掉、资源未释放、并发竞态、参数顺序或单位错、边界差一；\n' +
  '· 同一份材料里两处改动自相矛盾（例如一处判空、另一处直接解引用同一个值）；\n' +
  '· 改动删掉了必要的校验或错误处理，而「删掉」本身就是缺陷。\n' +
  '以下一律**不要报**（也不要写成「需要核对」「待确认」「建议确认」来凑一条，直接不输出）：\n' +
  '· 需要改动之外的代码才能判断的：某个成员在哪声明/在哪初始化、别处有没有校验、调用方怎么用、是否已有迁移或注册；\n' +
  '· 只能靠推测代码之外行为的：运行时表现、历史意图、没给出的配置默认值；\n' +
  '· 材料里找不到依据、你自己也拿不准的任何内容。\n' +
  '一句话：**看不到就不猜，也不要把「待核对」丢给读者** —— 只报你能指到具体行、并且逻辑上确实错的问题。\n' +
  'evidence 只能用材料里真实出现的内容与行号；写不出就说明这条本来就不该报。';
const FINDINGS_TAIL =
  '检查维度：bug（逻辑/边界/空值/错误处理）、security（注入/越权/密钥泄露）、' +
  'concurrency（竞态/锁）、performance（N+1/循环重活/无界内存）、design（职责混乱/破坏抽象）、test-missing（改动无测试覆盖）、' +
  'style（仅当会误导维护者时才报，不做风格吹毛求疵）。\n' +
  '输出必须是严格 JSON（以下格式要求不可省略）：\n' +
  '1. 只输出 JSON（不要 markdown 代码围栏、不要任何多余文字）：{"findings":[{...}]}\n' +
  '2. 每条 finding 字段：hunkId（8 位十六进制，原样使用我给的 ID）、severity（blocker=必须修才能合并 / major=严重应修 / ' +
  'minor=一般可后补 / info=仅提示）、category（bug|security|performance|concurrency|style|design|test-missing）、' +
  'confidence（high|medium|low）、title（≤40 字）、description（问题说明，必须引用相关代码作依据）、' +
  'evidence（判断依据：引用相关代码或行为事实，≤300字）、suggestion（建议修法，可给代码片段）\n' +
  // 说明：「必须带 文件:行号」的要求写在上面取证要求里；字段清单这段字符串有单测钉着，别改。
  '3. 没有值得报告的问题就输出 {"findings":[]}，宁缺毋滥；拿不准的问题 severity 不升级、confidence 用 low\n' +
  '4. 用中文，客观克制，禁止编造仓库里不存在的代码与行号。evidence 必须来自你实际读到的 diff、参考资料与仓库文件：' +
  '引用不到就留空串，禁止臆测函数行为、禁止虚构行号或调用关系 —— 依据造假比漏报更严重';

const FINDINGS_SYSTEM = FINDINGS_HEAD + FINDINGS_SCOPE_AGENT + FINDINGS_RULES_AGENT + FINDINGS_TAIL;
const FINDINGS_SYSTEM_MODEL = FINDINGS_HEAD + FINDINGS_SCOPE_MODEL + FINDINGS_TAIL;

// 从模型回复里抽 JSON（容忍代码围栏、前后杂话、**以及工具调用轨迹里的花括号**）
//
// v2.15.28（线上事故）：原来是「第一个 { 到最后一个 }」整段 parse。本地 agent（claude / cs）
// 的回答里会把工具调用轨迹一起流出来，形如
//   [Claude Code] Bash：find be/src -name "*.cpp" -exec grep -l foo {} \; | head -5; echo "=== {"nodes":{…}}
// 第一个 { 落在 shell 的 `{}` 里、最后一个 } 落在真正的 JSON 末尾，中间根本不是合法 JSON →
// 解析恒为 null。表现就是「填肉每批 0 处」「逐处导语全部缺失」，而模型其实答得好好的。
// 现在改成：优先取代码围栏；否则**扫描每个 { 做括号配对**（跳过字符串与转义），把所有能 parse 的
// 候选收集起来取「最大」的那个 —— 杂话里的 `{}` 也能 parse，但只有 2 个字符，永远赢不了真 JSON。
function scanBalanced(s, start) {
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// 在一段文本里找「最大的可解析 JSON 对象」；没有则 null
function largestJsonObject(body) {
  let best = null, bestLen = 0;
  let tried = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== '{') continue;
    if (++tried > 400) break;                 // 上限保护：正常回答不会有几百个裸 {
    const end = scanBalanced(body, i);
    if (end < 0) continue;
    const len = end - i + 1;
    if (len <= bestLen) continue;             // 已被更大的覆盖，省一次 parse
    const slice = body.slice(i, end + 1);
    try {
      const obj = JSON.parse(slice);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) { best = obj; bestLen = len; }
    } catch (e) { /* silent-ok: 候选片段不是合法 JSON，本来就要继续扫描下一个候选 */ }
  }
  return best;
}

function extractJson(content) {
  const text = String(content || '');
  // 0) 整段就是数组：调用方的契约都是「对象」（findings / nodes / order …），
  //    这里明确返回 null，别把数组里的第一个元素当结果交出去（宁可让调用方走重试/降级）。
  const trimmed = text.trim();
  if (trimmed.startsWith('[')) {
    try { if (Array.isArray(JSON.parse(trimmed))) return null; } catch (e) { /* silent-ok: 整段不是完整数组，继续按「夹在杂话里」处理 */ }
  }
  // 1) 代码围栏优先（agent 常把结果单独包在 ```json … ``` 里，围栏内更干净）
  const fences = [];
  const re = /```(?:json|JSON)?\s*([\s\S]*?)```/g;
  let m;
  while ((m = re.exec(text)) !== null) fences.push(m[1]);
  for (const body of fences) {
    const obj = largestJsonObject(body);
    if (obj) return obj;
  }
  // 2) 全文扫描（含工具轨迹、前后杂话）
  return largestJsonObject(text);
}

// 跨评审器（模型/agent）去重合并：同 hunkId + 归一化标题相同 → 合并为一条，detectedBy 拼接、取最高严重度与置信度
function normTitle(t) { return String(t || '').replace(/\s+/g, '').replace(/[，。；：、,.;:]$/g, '').toLowerCase(); }
function mergeFindings(lists) {
  const rankS = { blocker: 0, major: 1, minor: 2, info: 3 };
  const rankC = { high: 0, medium: 1, low: 2 };
  const byKey = new Map();
  for (const list of lists) {
    for (const f of list || []) {
      const k = f.hunkId + '|' + normTitle(f.title);
      const prev = byKey.get(k);
      if (!prev) { byKey.set(k, { ...f, detectedBy: f.detectedBy, alsoBy: [f.detectedBy] }); continue; }
      prev.alsoBy.push(f.detectedBy);
      if ((rankS[f.severity] ?? 9) < (rankS[prev.severity] ?? 9)) { prev.severity = f.severity; }
      if ((rankC[f.confidence] ?? 9) < (rankC[prev.confidence] ?? 9)) { prev.confidence = f.confidence; }
      if (!prev.suggestion && f.suggestion) prev.suggestion = f.suggestion;
      if (f.description && f.description.length > (prev.description || '').length) prev.description = f.description;
      // v2.6.32：依据同样「取更充分者」（与 description 同口径），缺 evidence 的老输出不影响合并
      if (f.evidence && f.evidence.length > (prev.evidence || '').length) prev.evidence = f.evidence;
    }
  }
  const out = [];
  for (const f of byKey.values()) {
    const uniq = [...new Set(f.alsoBy.filter(Boolean))];
    f.detectedBy = uniq.join('+');
    delete f.alsoBy;
    out.push(f);
  }
  return out;
}

// ---- v2.16.0（用户反馈 P0）：「失败了却显示成功」与「说不出为什么失败」----
// 此前 detectFile 的 rejected 分支只记 label、把 reason 丢掉，界面只能写「评审器失败」：
// 用户看到 32/32 全失败，却既不知道是连不上 / 401 / 超时 / 输出不合契约，也不知道该去改什么。
// 下面三个纯函数负责：脱敏（错误里常带凭据）→ 归类（固定 code 集合，供汇总与前端按 code 展示）
// → 一行可读文案。

// 脱敏：sk-xxx / Bearer xxx / token=xxx / apiKey=xxx 一律打码；过长截断（错误信息可能带凭据，不能原样进界面）
function redactErr(msg) {
  let s = String(msg && msg.message != null ? msg.message : (msg == null ? '' : msg))
    .replace(/\s+/g, ' ').trim();
  if (!s) return '';
  s = s
    .replace(/\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{4,}/gi, '***')                 // sk-live-xxx / pk-xxx
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{3,}/gi, 'Bearer ***')             // Authorization: Bearer xxx
    .replace(/\b(api[-_]?key|token|secret|password|passwd|authorization|x-gde-token)\b(\s*[:=]\s*)(["']?)[^\s"',;)]+\3/gi,
      (m, k, sep) => k + sep + '***');                                      // token=xxx / apiKey=xxx
  return s.length > 120 ? s.slice(0, 120) + '…' : s;
}

// 失败归类：code 是固定集合（前端/汇总按它分组），text 是给用户看的中文原因。
// 顺序即优先级：网络层 → 鉴权 → 不存在 → 限流 → 5xx → 超时 → agent → 契约 → 其它。
const ERROR_KINDS = [
  {
    code: 'net', text: '连不上端点',
    re: /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|socket hang up|fetch failed|connect ECONN|不可达|无法连接|连接被拒|连接失败|拒绝连接/i
  },
  {
    code: 'auth', text: '鉴权失败（Key 无效或无权限）',
    re: /(?:\D|^)(?:401|403)(?:\D|$)|unauthorized|forbidden|invalid[ _-]?api[ _-]?key|incorrect api key|鉴权|无权限|密钥无效/i
  },
  {
    code: 'notfound', text: '地址或模型名不存在',
    re: /(?:\D|^)404(?:\D|$)|not found|model_not_found|no such model|模型不存在|地址不存在/i
  },
  {
    code: 'ratelimit', text: '被限流',
    re: /(?:\D|^)429(?:\D|$)|rate[ _-]?limit|too many requests|限流|请求过多/i
  },
  {
    // 5xx 只认「像状态码」的出现（后面不跟 ms/数字），避免把 timeout 500ms 误判成端点 5xx
    code: 'server', text: '端点 5xx',
    re: /(?:\D|^)5\d\d(?!\d|ms)|internal server error|bad gateway|service unavailable/i
  },
  {
    code: 'timeout', text: '请求超时',
    re: /timeout|timed out|ETIMEDOUT|ESOCKETTIMEDOUT|aborted|超时/i
  },
  {
    code: 'agent', text: '本地 agent 桥接不可用',
    re: /bridge|桥接|agent\s*(?:未启动|未就绪|不可用|没有返回|未开启)|本地\s*agent/i
  },
  {
    code: 'contract', text: '输出不合契约（不是合法 JSON）',
    re: /JSON|契约|contract|parse|unexpected token|syntaxerror|不是合法|缺少必要字段/i
  }
];
function classifyError(msg) {
  const raw = String(msg && msg.message != null ? msg.message : (msg == null ? '' : msg));
  if (!raw.trim()) return { code: 'other', text: '其它错误' };
  for (const k of ERROR_KINDS) {
    if (k.re.test(raw)) return { code: k.code, text: k.text };
  }
  return { code: 'other', text: '其它错误' };
}

// 进度行里「<评审器> — <原因>」的原因部分：能归类就用归类文案；归不了类就原样（已脱敏）显示，
// 否则只剩「其它错误」等于又回到「不说为什么」。
function describeFailure(entry) {
  const raw = redactErr(entry && entry.error);
  const c = classifyError(raw);
  if (c.code === 'other') return raw ? raw.slice(0, 80) : '未知错误';
  return c.text;
}

// v2.17：多批文件「全部批次失败」时的可读原因（返回 {text, raw}）。
// 只取**首条**真实原因（同一文件同一评审器通常同因：桥接没起 / 端点 401 / 连不上），
// 后面补「等 N 条原因」交代条数 —— 把每一批的原因都拼进一句会让进度行与 failureSummary 爆长度。
// text 用于进度展示：归类文案（如「连不上端点」）不足以定位时，括号里保留一段脱敏原文
//   （如「桥接请求失败」），否则「agent 桥接不可用」这类关键线索会被归类吃掉。
// raw 用于 failureSummary 的原因归类（保持既有「按原因分组计数」的口径）。
function batchFailureInfo(r) {
  const res = r || {};
  const n = res.batches || 1;
  const errs = (res.batchErrors || []).map(x => redactErr(x)).filter(Boolean);
  const total = Math.max(Number(res.batchFails) || 0, errs.length);
  if (!errs.length) return { text: `该文件 ${n} 批全部失败`, raw: '' };
  const first = errs[0];
  const cls = classifyError(first);
  const cat = cls.code === 'other' ? first.slice(0, 80) : cls.text;
  // 归类文案已经把原文覆盖掉时（cat 与原文无包含关系才补），补一段原文，别让线索丢
  const rawNote = first.includes(cat) ? '' : `（${first.slice(0, 80)}）`;
  return {
    text: `该文件 ${n} 批全部失败：${cat}${rawNote}` + (total > 1 ? ` 等 ${total} 条原因` : ''),
    raw: first
  };
}

function createDetector(deps) {
  const { artifacts, llm, kb, queue, rules, agent } = deps;

  function deriveFiles(payload, ctx) {
    // M2b GitLab MR 模式：直接用 MR diff 文本，不依赖本地 git
    let diffText = payload.diffText;
    if (diffText == null) {
      // 安全：base/target 会拼进 git diff —— 队列 payload 虽由 api 层校验过，这里再兜一道（防选项注入）
      for (const ref of [payload.base, payload.target]) {
        if (!isSafeRef(payload.repo, ref)) throw new Error('分支不存在或 ref 不合法：' + ref);
      }
      diffText = runGit(payload.repo, ['diff', `${payload.base}...${payload.target}`]);
    }
    let files = decorateHunks(parseUnifiedDiff(diffText));
    if (payload.paths && payload.paths.length) files = files.filter(f => payload.paths.includes(f.path));
    // v2.26（增量重生成 T2）：检查侧支持只跑一批改动（与说明侧 payload.hunkIds 同一语义）。
    // 增量时这批 id = 「明确变化的」∪「agent 判定受影响的老改动」，两侧必须是同一份 —— 否则
    // 会出现「说明说这处变了、检查还按旧代码给结论」的错位。
    if (payload.hunkIds && payload.hunkIds.length) {
      const wantIds = new Set(payload.hunkIds);
      files = files.map(f => Object.assign({}, f, { hunks: f.hunks.filter(h => wantIds.has(h.id)) }))
        .filter(f => f.hunks.length);
    }
    // v2.9.0：目录/非代码文档过滤（与说明生成同口径）；payload 未带则不过滤
    if (payload.skipNonCode || (payload.skipDirs && payload.skipDirs.length)) {
      const fr = filterFiles(files, payload);
      files = fr.files;
      if (fr.skipped.length && ctx && typeof ctx.report === 'function') ctx.report(skipNote(fr.skipped));
    }
    // v2.6.32：解析层不再丢弃二进制/纯模式变更文件（前端要渲染「已跳过」徽章），
    // 但评审引擎对它们没有任何可检查的内容 —— 这里过滤，并在进度里交代跳过了几个文件。
    const skipped = files.filter(f => !(f.hunks || []).length);
    if (skipped.length && ctx && typeof ctx.report === 'function') {
      ctx.report(`跳过 ${skipped.length} 个二进制/纯模式变更文件（无可检查的代码改动）`);
    }
    files = files.filter(f => (f.hunks || []).length);
    if (payload.remaining && (payload.remaining.length || ctx?.resumed)) {
      const rem = new Set(payload.remaining);
      files = files.filter(f => rem.has(f.path));
    }
    files.skippedCount = skipped.length; // 供调用方区分「没有改动」与「全是二进制/纯模式」
    return files;
  }

  // 组装评审提示词（模型与 agent 共用同一份内容，保证口径一致）
  async function buildPrompt(f, useKb, repo, extra, opts) {
    const diffAll = f.hunks.map(h => h.diffText).join('\n');
    // v2.10.0：本次改动背景（作者填的意图）——检查时据此判断「是否达成目标/是否偏离需求」
    const intent = String(f.intent || '').trim();
    const kbRes = useKb && repo && !/^gitlab-mr:/.test(repo)
      // v2.15.0：同上 —— 只取与评审分支对齐的 git 知识库文档
      // v2.15.16 修复：这里原来直接引用 runHandler 里的局部变量 payload（不在本函数作用域）
      //   → 只要勾了「用知识库」，每个文件都抛 ReferenceError: payload is not defined，
      //   32 个文件全失败，而设置里的连通性测试一切正常（跟模型无关）。
      //   分支方案随文件对象传递（与 f.intent / f.sessionKey 同一套做法，浅拷贝时不会丢）。
      ? await kb.buildBlock(repo, (intent ? intent + '\n' : '') + f.path + '\n' + diffAll, 3, { branchMap: f.kbBranchMap || null })
      : { block: '', used: 0 };
    const rulesBlock = rules ? rules.buildRulesBlock() : '';
    const prompt = [`文件路径：${f.path}`];
    if (intent) {
      prompt.push('【本次改动背景（作者提供，仅用于判断改动是否达成目标；与代码事实冲突时以代码为准，不要据此编造不存在的行为）】\n' + intent +
        (f.intentFile ? `\n（原文较长，已提炼为上述要点；完整背景见 ${f.intentFile}，需要细节时可读取该文件）` : ''));
    }
    if (f.agentCtxNote) prompt.push(String(f.agentCtxNote).trim());
    if (kbRes.block) prompt.push(kbRes.block);
    prompt.push(hunkBlock(f.hunks));
    // 每次请求都重申一次取证范围：系统提示在长 prompt 里容易被稀释，而这条直接决定「报得准不准」。
    // 依据：2026-11-20 一条真误报——评审只读了 ORM 与调用方，没去扫同批迁移，就把「本迁移缺列」推成「上线必炸」；
    // 而只跑一次 grep 就能发现后续迁移已补列。所以「改动是入口，取证到全仓库」必须写进每一次请求。
    // 同理反过来（2026-11-26）：模型直连没有读取能力，不能对它说「请结合全仓库」——
    // 那会逼出两种坏结果：写「未在本次 diff 中给出」（用户困惑）或编造「我查了 xxx 文件」（更危险）。
    const viaAgent = (opts && opts.via) === 'agent';
    prompt.push(viaAgent
      ? '【取证要求（优先于省 token，允许变慢）】\n' +
        '· 这里的改动只是检查入口，不是你的检查范围：请结合全仓库代码判断，可以读取本次未改动、' +
        '以及被「跳过目录 / 跳过非代码」过滤掉的文件（过滤只影响少生成说明，不影响你能看什么）。\n' +
        '· 若你的结论是「缺某列 / 缺校验 / 未注册 / 与某处不一致 / 没被清理」，请先搜索仓库确认别处是否已有处理（同批迁移、兄弟模块、配置默认值、路由权限表）；' +
        '找到反例就撤销这条结论。\n' +
        '· evidence 要写清 文件路径:行号 + 关键代码；写不出具体位置就不要报。\n' +
        '· 取证没做完就标 confidence=low 并写明「未验证的前提：…」，不要用确定语气。'
      : '【取证边界（你只能看材料，不能读仓库）】\n' +
        '· 你没有读取文件、执行命令、搜索代码的能力；能用的只有上面这些材料。\n' +
        '· 只在「靠这些材料就能确证」时才报；需要改动之外的代码才能判断的（成员在哪声明/初始化、别处有没有校验、调用方怎么用、是否已有迁移），**直接不报**。\n' +
        '· 不要写「需要核对」「待确认」「可能」来凑一条，也不要把「待核对」丢给读者——看不到就不猜。\n' +
        '· 不要声称你查看了某个没被给出的文件；材料没写的就直说没写。');
    if (rulesBlock) prompt.push(rulesBlock);
    if (extra) prompt.push(extra);
    return { text: prompt.join('\n'), kbUsed: kbRes.used };
  }

  const RETRY_NOTE = '\n注意：上一次输出不是合法 JSON 或缺少必要字段。请只输出一个 JSON 对象：' +
    '{"findings":[{"hunkId":"...","severity":"blocker|major|minor|info","category":"bug|security|performance|concurrency|style|design|test-missing",' +
    '"confidence":"high|medium|low","title":"...","description":"...","evidence":"判断依据（引用代码事实，可为空串）","suggestion":"..."}]}，' +
    '没有问题就 {"findings":[]}。不要输出任何其他文字。';

  // v2.6.1：大文件单次调用会被输出预算截断（实测 14 处改动的文件必截），后段改动完全没被评审到。
  // 按 ≤2 处一批分别评审再合并；单批失败不阻断其它批。
  const FINDINGS_MAX_HUNKS_PER_CALL = 2;
  function splitFileHunks(f, maxHunks) {
    const n = Math.max(1, maxHunks || FINDINGS_MAX_HUNKS_PER_CALL);
    if (f.hunks.length <= n) return [f];
    const out = [];
    for (let i = 0; i < f.hunks.length; i += n) out.push(Object.assign({}, f, { hunks: f.hunks.slice(i, i + n) }));
    return out;
  }
  async function detectBatched(f, runOnce) {
    const parts = splitFileHunks(f);
    if (parts.length === 1) {
      const result = await runOnce(f);
      const checkedIds = result.ok ? f.hunks.map(h => h.id) : [];
      return { ...result, checkedIds, agentCheckedIds: result.via === 'agent' ? checkedIds : [] };
    } // 单批：异常向上抛，由 runHandler 按文件失败计
    const checkedIds = [], agentCheckedIds = [];
    const findings = []; let dropped = 0, ok = false, batchFails = 0;
    // v2.17（QA TOOL-C11）：多批文件里每一批的异常此前只 `batchFails++` 就丢了 ——
    // 于是「全部批次失败」的文件在界面上只能说「该文件 2 批全部失败」，
    // 真正原因（agent 桥接不可用 / 端点 401 / 连不上）全被吞掉。这里保留**前 3 条**脱敏后的原因，
    // 拼文件级摘要时用它（只取首因 + 总条数，不把 N 条塞进一句把消息撑爆）。
    const batchErrors = [];
    for (const p of parts) {
      try {
        const r = await runOnce(p);
        if (r.ok) {
          const ids = p.hunks.map(h => h.id);
          checkedIds.push(...ids);
          if (r.via === 'agent') agentCheckedIds.push(...ids);
        } else {
          batchFails++;
          if (batchErrors.length < 3) batchErrors.push('评审器未返回有效检查结论');
        }
        findings.push(...r.findings); dropped += r.dropped; ok = ok || r.ok;
      } catch (e) {
        batchFails++; /* 单批失败不阻断其它批 —— 但原因要留下（见 batchErrors） */
        const msg = redactErr(e);
        if (msg && batchErrors.length < 3) batchErrors.push(msg);
      }
    }
    // batchFails/batches（P1-5）：全部批次都失败且零产出 ≠ 「没问题」，是文件级失败信号
    return { ok, findings, checkedIds, agentCheckedIds, dropped, batchFails, batches: parts.length, batchErrors };
  }

  function checkedResult(parsed, ids) {
    if (Array.isArray(parsed?.findings) && parsed.findings.length === 0) {
      return { ok: true, findings: [], dropped: [] };
    }
    // 生成器只提供检测协议字段。处置、复核、抑制及发现时间均由平台产生。
    const candidates = Array.isArray(parsed?.findings) ? parsed.findings.map(raw => {
      if (!raw || typeof raw !== 'object') return null;
      const { hunkId, severity, category, confidence, title, description, evidence, suggestion, detectedBy } = raw;
      return { hunkId, severity, category, confidence, title, description, evidence, suggestion, detectedBy };
    }) : [];
    return validateFindings(candidates, ids);
  }

  // 评审器①：模型直连
  async function detectModelOnce(f, repo, useKb, modelCfg) {
    const validIds = new Set(f.hunks.map(h => h.id));
    const ask = async (extra) => {
      const { text } = await buildPrompt(f, useKb, repo, extra, { via: 'model' });
      const messages = [
        { role: 'system', content: FINDINGS_SYSTEM_MODEL },
        { role: 'user', content: text }
      ];
      return modelCfg ? llm.llmChatWith(modelCfg, messages) : llm.llmChat(messages);
    };
    let parsed = extractJson(await ask());
    let result = checkedResult(parsed, validIds);
    if (!parsed || !result.ok || result.dropped.length) {
      try {
        parsed = extractJson(await ask(RETRY_NOTE));
        const r2 = checkedResult(parsed, validIds);
        if (r2.ok && r2.findings.length >= result.findings.length) result = r2;
      } catch (e) { /* 重试失败保留首轮结果 */ }
    }
    for (const x of result.findings) x.detectedBy = modelCfg ? modelCfg.name : 'model';
    // 用户口径（2026-11-26）：上下文缺失的不要标记为问题。
    // 提示词已经写了「看不到就不猜、不要写需要核对来凑一条」，但模型偶尔仍会输出
    // 「需核对 X（未在本次 diff 中给出）」这种条目 —— 它对评审人是纯噪音，按口径也会被驳回、计成误报。
    // 所以在落库前直接丢掉，并单独计数（便于在日志里看出「模型想报但拿不准」的量）。
    // 词表刻意收窄：只认「明确表示无法判定」的措辞，避免误杀「该处未提供空值判断」这种真发现。
    const CTX_GAP_RE = /(未在本次\s*diff|不在本次\s*diff|需要?核对|待核对|无法确认|未验证的前提)/;
    const kept = [];
    let ctxGap = 0;
    for (const x of result.findings) {
      const blob = String(x.evidence || '') + ' ' + String(x.description || '');
      if (CTX_GAP_RE.test(blob)) { ctxGap++; continue; }
      kept.push(x);
    }
    return { ok: result.ok, findings: kept, dropped: result.dropped.length, ctxGap };
  }

  // 评审器②：本地 code agent（深读仓库后输出同一 JSON 契约）
  // agentRepo：agent 实际去读的目录（可能就是 repo，也可能是为目标提交建的临时检出）
  async function detectAgentOnce(f, repo, useKb, runner, agentRepo) {
    const validIds = new Set(f.hunks.map(h => h.id));
    const header = f.hunks.map(h => h.header).join(' / ').slice(0, 200);
    const diffAll = f.hunks.map(h => h.diffText).join('\n').slice(0, 24000);
    const ask = async (extra) => {
      const { text } = await buildPrompt(f, useKb, repo, extra, { via: 'agent' });
      const question = FINDINGS_SYSTEM + '\n\n【评审材料】\n' + text;
      const r = await agent.agentExplainWith(runner.cfg, {
        kind: 'findings',
        repoPath: /^gitlab-mr:/.test(agentRepo || '') ? null : agentRepo,
        filePath: f.path, header, diffText: diffAll, question, sessionKey: f.sessionKey,
        // v2.19（T02）：会话复用跟「这份组合」走（不是全局开关）
        sessionReuse: f.sessionReuse === true
      });
      return { ...checkedResult(extractJson(r.answer), validIds), via: r.via === 'model' ? 'model' : 'agent' };
    };
    let result = await ask();
    if (!result.ok || result.dropped.length) {
      try {
        const retry = await ask(RETRY_NOTE);
        if (retry.ok && retry.findings.length >= result.findings.length) result = retry;
      } catch (e) { /* silent-ok: 保留首次返回的有效发现和实际来源。 */ }
    }
    for (const x of result.findings) x.detectedBy = result.via === 'agent' ? runner.label : 'model';
    return { ok: result.ok, via: result.via, findings: result.findings, dropped: result.dropped.length };
  }

  const detectWithModel = (f, repo, useKb, cfg) => detectBatched(f, p => detectModelOnce(p, repo, useKb, cfg));
  const detectWithAgent = (f, repo, useKb, runner, agentRepo) => detectBatched(f, p => detectAgentOnce(p, repo, useKb, runner, agentRepo));

  // 统一入口：单文件 × N 个评审器并行（模型 + 本地 agent），合并去重；单评审器失败不阻断
  async function detectFile(f, repo, useKb, runners, agentRepo) {
    if (!runners || runners.length <= 1) {
      const r0 = runners && runners[0];
      const r = r0
        ? (r0.kind === 'agent' ? await detectWithAgent(f, repo, useKb, r0, agentRepo) : await detectWithModel(f, repo, useKb, r0.cfg || null))
        : await detectWithModel(f, repo, useKb, null);
      // v2.17（QA TOOL-C11）：单评审器的多批文件，此前把 failures 硬编码成 [] ——
      // 于是「N 批全部失败」时 runHandler 只能退化成拼「评审器 — 该文件 N 批全部失败」，
      // 真实原因（桥接不可用/连不上端点）在单批文件上有、多批文件上消失。
      // 这里按与多评审器路径相同的形状把首因交出去。
      const label = r0 ? (r0.kind === 'agent' ? r0.label : (r0.cfg ? r0.cfg.name : 'model')) : 'model';
      const allBatchesFailed = r.batchFails > 0 && r.batchFails >= (r.batches || 1);
      let failures = [];
      if (allBatchesFailed) {
        const info = batchFailureInfo(r);
        failures = [{ label, error: info.raw, text: info.text }];
      }
      return {
        ...r, runnerCount: 1,
        failedRunners: allBatchesFailed ? [label] : [],
        failures,
        allBatchesFailed
      };
    }
    const results = await Promise.allSettled(runners.map(rn =>
      rn.kind === 'agent' ? detectWithAgent(f, repo, useKb, rn, agentRepo) : detectWithModel(f, repo, useKb, rn.cfg)));
    const lists = [];
    const checkedIds = new Set();
    const agentCheckedIds = new Set();
    const failedRunners = [];   // labels 数组（老契约，保持不动）
    const failures = [];        // v2.16.0：{label, error} —— 失败原因（已脱敏），供进度与汇总使用
    let dropped = 0, anyOk = false, batchDead = 0;
    results.forEach((r, i) => {
      const label = runners[i].kind === 'agent' ? runners[i].label : (runners[i].cfg ? runners[i].cfg.name : 'model');
      if (r.status === 'fulfilled' && r.value.ok) {
        for (const id of r.value.checkedIds) checkedIds.add(id);
        for (const id of r.value.agentCheckedIds) agentCheckedIds.add(id);
        anyOk = true; lists.push(r.value.findings);
        dropped += r.value.dropped;
      } else if (r.status === 'rejected') {
        failedRunners.push(label);
        // v2.16.0：reason 不再丢弃 —— 否则界面只能说「评审器失败」，说不出为什么
        failures.push({ label, error: redactErr(r.reason) });
        batchDead++;
      } else {
        lists.push(r.value.findings); // 所有批次都没有返回有效结论
        dropped += r.value.dropped;
        // 逐批评审时「全部批次都抛异常」= 该评审器对文件的检查整体失败
        if (r.value.batchFails > 0 && r.value.batchFails >= (r.value.batches || 1)) {
          batchDead++;
          // v2.17：带上首条真实原因（此前只有一句「N 批全部失败」，界面说不出为什么）
          const info = batchFailureInfo(r.value);
          failures.push({ label, error: info.raw, text: info.text });
        }
      }
    });
    const merged = mergeFindings(lists);
    return {
      checkedIds: [...checkedIds], agentCheckedIds: [...agentCheckedIds],
      ok: anyOk, findings: merged, dropped, runnerCount: runners.length, failedRunners,
      failures,
      allRunnersFailed: failedRunners.length === runners.length, // P1-5：全体评审器都抛异常 = 文件级失败
      // 每个评审器都整份失败（抛异常，或全部批次都抛异常）—— 文件级失败信号
      allBatchesFailed: results.length > 0 && batchDead === results.length
    };
  }

  // ---- M6 Arbitrator：LLM 仲裁去重（多评审器 + 开关开启时）----
  // v2.19（T02）：第 4 参 arbiter = { id, kind:'model'|'agent', cfg, label }，由 resolveArbiter() 解析。
  //   为什么要分派：以前这里写死 llm.llmChat()（= 默认模型），组合里指定了别的工具也用不上，
  //   报告里标的仲裁者和实际跑的不是同一个。agent 仲裁同样可行（它能深读仓库，判重更准）。
  async function arbitrate(merged, f, validIds, arbiter) {
    if (!Array.isArray(merged) || merged.length < 2) return { findings: merged, used: false };
    // 只在有跨评审器信号时才值得仲裁
    const detectors = new Set(merged.flatMap(x => String(x.detectedBy || '').split('+')));
    if (detectors.size < 1 && merged.length < 3) return { findings: merged, used: false };
    const payload = merged.map(x => ({
      hunkId: x.hunkId, severity: x.severity, category: x.category, confidence: x.confidence,
      title: x.title, description: x.description, evidence: x.evidence,   // v2.6.32：依据一并交给仲裁员
      suggestion: x.suggestion, detectedBy: x.detectedBy
    }));
    const sys = '你是代码评审仲裁员（Arbitrator）。多个评审器（模型/本地 agent）对同一文件的发现已经过确定性去重合并，' +
      '现在交给你终审：1) 合并语义重复但标题措辞不同的条目（合并后 detectedBy 用“+”连接双方来源）；2) 校准 severity 与 confidence' +
      '（评审器间分歧时取更合理的值，说明理由）；3) 剔除明显误报；4) 不新增任何发现。输出严格 JSON：{"findings":[{...}]}，' +
      '字段与输入一致（hunkId/severity/category/confidence/title/description/evidence/suggestion/detectedBy），不要输出其他文字。' +
      'evidence 只能沿用或精简输入里已有的依据，不得编造新依据。';
    const usr = `文件：${f.path}\n候选发现（已按 hunkId 归组）：\n${JSON.stringify({ findings: payload }, null, 1)}\n\n请输出仲裁后的最终清单。`;
    const arb = arbiter || null;
    try {
      let content = '';
      if (arb && arb.kind === 'agent' && arb.cfg && agent && typeof agent.agentExplainWith === 'function') {
        // agent 仲裁：question 里同时给 rubric 与候选清单，桥接按完整结构化任务发送
        const r = await agent.agentExplainWith(arb.cfg, {
          kind: 'arbitrate',
          repoPath: (f.agentRepo && !/^gitlab-mr:/.test(String(f.agentRepo))) ? f.agentRepo : null,
          filePath: f.path, header: '',
          diffText: JSON.stringify({ findings: payload }).slice(0, 24000),
          question: sys + '\n\n' + usr,
          sessionKey: f.sessionKey || '',
          sessionReuse: f.sessionReuse === true
        });
        content = (r && r.answer) || '';
      } else if (arb && arb.kind === 'model' && arb.cfg && typeof llm.llmChatWith === 'function') {
        // 模型仲裁：用**这一条工具的配置**（可能是组合里选的副模型），不是全局默认模型
        content = await llm.llmChatWith(arb.cfg, [{ role: 'system', content: sys }, { role: 'user', content: usr }]);
      } else {
        // 兜底（未给 arbiter / 老调用点直接调 arbitrate）：保持 v2.6.30 的行为逐字不变
        content = await llm.llmChat([{ role: 'system', content: sys }, { role: 'user', content: usr }]);
      }
      const parsed = extractJson(content);
      const checked = checkedResult(parsed, validIds);
      if (checked.ok && checked.findings.length && checked.findings.length <= merged.length) {
        for (const x of checked.findings) x.arbitrated = true;
        return { findings: checked.findings, used: true };
      }
    } catch (e) { /* 仲裁失败：保留确定性结果 */ }
    return { findings: merged, used: false };
  }

  // v2.19（T02）：解析「本次用哪个工具终审」。
  //   · payload.arbitratorTool 命中本次实际参与者 → 就用它（组合内已校验过，正常路径必命中）；
  //   · 没给 / 没命中（老客户端、入队后工具被停用）→ 缺省：第一个模型，无模型则第一个 agent。
  // 返回 { id, kind, cfg, label } 交给 arbitrate() 分派；runners 为空时返回 null（=老行为）。
  function resolveArbiter(payload, runners) {
    const all = (runners || []).map((r) => {
      const cfg = r.cfg || {};
      return {
        id: String(r.kind === 'agent' ? (r.id || '') : (cfg.id || '')),
        kind: r.kind === 'agent' ? 'agent' : 'model',
        cfg,
        label: String(r.kind === 'agent' ? (r.label || '本地 agent') : (cfg.name || cfg.model || '模型'))
      };
    });
    const wanted = String((payload && payload.arbitratorTool) || '').trim();
    const hit = wanted ? all.find(x => x.id === wanted) : null;
    if (hit) return hit;
    return all.find(x => x.kind === 'model') || all[0] || null;
  }

  async function runHandler(job, ctx, state) {
    // v2.27（与 explainer 同口径，任务状态管理规范 5.1/5.2）：三个身份字段随每次落盘带上 ——
    //   runId 写入隔离 / runKind 按结论侧记「当前有效 run」 / sourceHeadSha 产物来源版本。
    const snapPatch = {
      runId: String((job.payload && job.payload.runId) || ''),
      runKind: 'findings',
      sourceHeadSha: String((job.payload && job.payload.headSha) || '')
    };
    const payload = job.payload;
    const { repo, base, target, key, useKb, mode } = payload;
    const t0 = Date.now(); // v2.8.1：检查耗时/成本估算记入 meta（评测台对比报告展示用）
    // v2.15.0：知识库 git 来源的同步结果（成功 / 用快照降级 / 本次不使用）—— 由 API 层预检+实拉后带进来
    for (const w of (payload.kbWarnings || [])) ctx.report(String(w && w.text || w));

    // v2.10.0：作者填的改动背景 —— 检查会先看「有没有达成这个目标/有没有偏离」
    const intent = String(payload.intent || '').trim().slice(0, 2000);
    const intentFile = String(payload.intentFile || '').trim();
    if (intent) ctx.report('已带上「本次改动背景」：检查会围绕这次的目标判断是否达成/是否偏离' + (intentFile ? '（原文已落盘，必要时可读）' : ''));
    // v2.6.30（P1-1/P1-2）：不再整份读-改-写 store。本地视图只保留「本轮产出」+
    // 旧发现的副本（用于收尾清理与汇总）；落盘一律走 explainer.mergeSave（读最新 store 合并），
    // 逐文件保存 + 结尾保存都不会回滚生成期间用户/其他任务写入的 threads/comments/findings 处置。
    const initialStore = ensureStoreShape((await artifacts.loadReview(key)) || {});
    const findings = { ...initialStore.findings };
    const newFindings = {}; // 本轮产出（只含处理过的 hunkId）
    const contexts = {};    // 本轮刷新的 contexts（追问/说明兜底可用）

    // 参与本轮评审的评审器（模型 + 本地 agent，多评审器并行）
    // v2.9.3：新增 mode='agent'（只用本地 agent 检查）；parallel 下也把设置里开启的**主 agent**
    // 一并纳入（此前只有 reviewAgents 清单生效，开了 agent 的普通用户检查仍是纯模型）
    // v2.17：payload.tools.check 优先 —— 「勾选就是勾选」：
    //   · 勾了谁就只跑谁（**不再保留「主模型永远参与」的老语义**：只勾 agent 时就是 agent-only，
    //     等于旧 mode='agent' 的效果）；
    //   · 没勾（未传/空数组）才回落到 mode 的老逻辑，保证老客户端行为不变。
    const agentOnly = mode === 'agent';
    const parallel = mode === 'parallel';
    const wantAgents = parallel || agentOnly;
    const checkIds = (payload.tools && Array.isArray(payload.tools.check)) ? payload.tools.check : [];
    let models = [];
    let agentRunners = [];
    let missingTools = [];
    if (checkIds.length) {
      const modelEntries = (llm && typeof llm.modelToolEntries === 'function') ? llm.modelToolEntries() : [];
      const agentEntries = (agent && typeof agent.agentToolEntries === 'function') ? agent.agentToolEntries() : [];
      const picked = engineTools.pickByIds(modelEntries.concat(agentEntries), checkIds);
      for (const e of picked.picked) {
        if (e.kind === 'agent') agentRunners.push({ kind: 'agent', label: e.label, cfg: e.cfg, id: e.id });
        else models.push(Object.assign({ id: e.id }, e.cfg));
      }
      missingTools = picked.missing;
    } else {
      models = agentOnly ? [] : llm.reviewModelsInUse(parallel ? 'parallel' : 'single');
      agentRunners = (wantAgents && agent && agent.reviewAgentsInUse) ? agent.reviewAgentsInUse() : [];
      if (wantAgents && agent && typeof agent.mainRunner === 'function') {
        const main = agent.mainRunner();
        if (main && !agentRunners.some(r => r.label === main.label)) agentRunners = [main, ...agentRunners];
      }
      agentRunners = agentRunners.map(r => ({ kind: 'agent', label: r.label, cfg: r.cfg, id: r.id }));
    }
    // v2.17：勾选的 id 里有一部分已停用/已删除（入队后用户改了设置）—— 说清楚，能用几个跑几个
    if (missingTools.length) {
      ctx.report(`⚠ 有 ${missingTools.length} 个工具已不可用（${missingTools.join('、')}），本次只用剩下的 ${models.length + agentRunners.length} 个`);
    }
    // 本轮的「等效模式」：勾选时按实际参与者推导，保证 meta.findingsMode / 报告透明度文案不出现新值
    const effectiveMode = checkIds.length
      ? (models.length && agentRunners.length ? 'parallel' : (models.length ? 'single' : 'agent'))
      : (agentOnly ? 'agent' : (parallel ? 'parallel' : 'single'));
    // v2.19（T02）：runners 里每条都要带 id —— 仲裁工具（payload.arbitratorTool）按 id 定位。
    // 模型的 id 在 cfg.id（reviewModelsInUse / modelToolEntries 都会给），agent 的 id 单独带着。
    const runners = [
      ...models.map(m => ({ kind: 'model', cfg: m, id: String((m && m.id) || '') })),
      ...agentRunners.map(r => ({ kind: 'agent', label: r.label, cfg: r.cfg, id: String(r.id || '') }))
    ];
    if (!runners.length) {
      ctx.report(missingTools.length
        ? `✗ 勾选的工具都不可用了（${missingTools.join('、')}），请重新勾选`
        : (agentOnly
          ? '✗ 本地 agent 未开启或桥接不可用（右上角「设置 → 本地 Agent」）'
          : '✗ 未配置任何可用模型或本地 agent（右上角「设置」）'));
      job.error = missingTools.length
        ? '勾选的工具不可用：' + missingTools.join('、')
        : (agentOnly ? '本地 agent 未开启' : '未配置评审器');
      return;
    }
    // v2.6.29：本轮只要有本地 agent 参与，就先把它要读的目录对齐到目标提交
    // （取 diff 用 target ref，agent 却读工作区 —— 两者不一致时评审结论会跑偏）
    const expectedAgent = payload.expectedAgent || agentOnly || agentRunners.length > 0;
    const selectedIds = checkIds.length ? checkIds.filter(id => !missingTools.includes(id)) : null;
    let agentRepo = repo;
    const verify = (payload.autoVerify && llm.loadSettings && llm.loadSettings().verify) || {};
    const verifyCfg = verify.verifier;
    if ((agentRunners.length || (verifyCfg && verifyCfg.type === 'agent')) && repo && !/^gitlab-mr:/.test(repo)) {
      const ws = await worktree.prepareAgentWorkspace({ repo, ref: target || base || 'HEAD', key });
      state.ws = ws;
      agentRepo = ws.dir;
      if (ws.warning) ctx.report(`⚠ ${ws.warning}`);
      else if (ws.mode === 'worktree') ctx.report(`✓ 已把 ${target || 'HEAD'} 检出到临时目录给 agent 读（不会动你的工作区）`);
    }
    // v2.11.1（P2）：把「完整背景 + 知识库文档」落到临时检出的 .argus/ 供 agent 按需读
    let agentCtxNote = '';
    if (agentRunners.length && state.ws && state.ws.mode === 'worktree') {
      let kbDocs = [];
      if (useKb) {
        try {
          kbDocs = kb.docsFor(await artifacts.loadKb(repo), { branchMap: payload.kbBranchMap });
        } catch (e) { /* silent-ok: 知识库不可读时仅提供作者背景。 */ }
      }
      const intentRaw = payload.intentRaw || intent;
      const actx = (intentRaw || kbDocs.length) && materializeAgentCtx(state.ws.dir, { intentRaw, kbDocs });
      if (actx?.note) {
        agentCtxNote = actx.note;
        state.actx = actx;
        const parts = [];
        if (actx.wrote.intent) parts.push('完整背景');
        if (actx.wrote.kb) parts.push(actx.wrote.kb + ' 篇知识库文档');
        if (parts.length) ctx.report(`已把 ${parts.join(' 与 ')} 放到 .argus/ 供 agent 按需读取`);
      }
    }
    if ((parallel || agentOnly) && runners.length) {
      const mNames = models.map(m => m.name).join('、') || '（无模型）';
      const aNames = agentRunners.map(r => r.label).join('、') || '（无 agent）';
      if (agentOnly) ctx.report(`本地 agent 检查（${aNames}）—— 深读仓库后按同一 JSON 契约输出发现`);
      else ctx.report(`并行评审（模型：${mNames}；本地 agent：${aNames}）—— 相同问题自动合并，标注共识来源`);
    }
    const settings = llm.loadSettings();
    // v2.18：仲裁开关的三态判定 —— 组合（preset）驱动时由组合说了算，老客户端继续读全局设置。
    //   payload.arbitrator 不存在（undefined/null）→ 沿用 settings.arbitratorEnabled（老行为逐字不变）；
    //   存在 → 以它为准，**组合的 false 必须能压过全局的 true**（用户在组合里明确关掉，不能被全局偷偷打开）。
    // v2.19（T02）：门槛从「effectiveMode==='parallel'」改成「**本次实际参与者 ≥2**」。
    //   旧口径两个真相：「2 模型 + 0 agent」被 deriveMode 判成 single → 仲裁永不触发，界面却显示「并行 ×2」；
    //   「1 模型 + 1 agent」判成 parallel，两类评审器的措辞差异本来也该合并。
    //   安全性由 arbitrate() 自己的两道早退（merged<2 / 无跨评审器信号且 merged<3）保证，不会空烧钱。
    const presetArbitrator = (payload.arbitrator === undefined || payload.arbitrator === null)
      ? null : !!payload.arbitrator;
    const wantArbitrator = presetArbitrator === null ? !!settings.arbitratorEnabled : presetArbitrator;
    const arbitratorOn = wantArbitrator && runners.length >= 2;
    // 谁是仲裁者：组合里的 arbitratorTool → 命不中就缺省「第一个模型 / 第一个 agent」
    const arbiter = arbitratorOn ? resolveArbiter(payload, runners) : null;
    if (arbitratorOn) {
      // 播报要念**实际工具名** —— 写死「主模型」会让用户以为终审用的还是那个模型（v2.19 §8 术语表）
      ctx.report(`已启用 LLM 仲裁去重（近似重复将由「${(arbiter && arbiter.label) || '默认工具'}」终审合并）`);
    }

    // v2.26（增量重生成 T4）：先说清这次是「全量」还是「增量」、为什么重跑这几处。
    // 用户看不到这句就只能猜「怎么又跑了一遍 / 怎么没跑」。
    if (payload.incremental) {
      try {
        const { summarize } = require('./impact');   // 惰性：与 impact→detector 的惰性依赖对称
        ctx.report(String(payload.incremental.summary || summarize(payload.incremental)));
      } catch (e) { /* silent-ok: 文案拼不出来不影响检查 */ }
    }
    let files = deriveFiles(payload, ctx);
    if (payload.missingOnly && files.length) {
      const { filterRetryFiles } = require('../../public/retry-scope');
      files = filterRetryFiles(files, initialStore, 'findings', false, payload.jobFailure);
    }
    // 接管时所有文件可能已经落盘，汇总及后处理仍须完成。
    if (!files.length && !(ctx.resumed && payload.remaining?.length === 0)) {
      // v2.6.32：全是二进制/纯模式变更时，「已经不存在了」会误导用户
      ctx.report(files.skippedCount
        ? `这些改动只有二进制/纯模式变更（${files.skippedCount} 个文件），没有可检查的代码内容`
        : '这些改动已经不存在了（或已全部完成），无需检查');
      return;
    }
    // v2.26（T4）：**任务入口读一次**任务内并行度（沿用 v2.20 T06 口径：不在循环里重读设置，
    // 否则任务跑一半用户改设置会让同一个 job 的并发度中途变化，事后无法复现）。
    // 读不到（老装配 / 单测注入的 llm 没这个方法）→ 1 = 完全退化成逐文件串行（老行为）。
    const intra = (llm && typeof llm.resolveIntra === 'function') ? llm.resolveIntra() : null;
    const outerLimit = Math.max(1, Number(intra && intra.fileLimit) || 1);
    if (intra) {
      job.concurrency = intra;
      if (outerLimit > 1) {
        ctx.report(`任务内并行度 ${outerLimit} 路（任务内 ${intra.intra.model}/${intra.intra.agent} · ` +
          `全局 ${intra.global.model}/${intra.global.agent} → 生效 ${intra.effective.model}/${intra.effective.agent}）`);
      }
    }
    // v2.10.0：把意图挂到每个文件对象上（buildPrompt 读取；detectBatched 的浅拷贝会一起带上）
    if (intent) files.forEach(f => { f.intent = intent; f.intentFile = intentFile; });
    if (agentCtxNote) files.forEach(f => { f.agentCtxNote = agentCtxNote; });
    // v2.12.0：会话复用键（仓库 + 比对）
    // v2.19（T02）：复用开关改成**组合级**属性，随文件对象往下传（与 f.intent / f.sessionKey 同一套做法，
    //   detectBatched 的浅拷贝不会丢）。agent.js 的 sessionReuseOf(payload) 按它决定是否复用。
    files.forEach(f => {
      f.sessionKey = String(repo || '') + '|' + String(target || base || '');
      f.sessionReuse = payload.sessionReuse === true;
      f.agentRepo = agentRepo;   // 仲裁者若走 agent，要用同一份检出目录（不是原 repo）
    });
    // v2.15.16：知识库的「按分支对齐」方案随文件对象传下去（buildPrompt 里读 f.kbBranchMap）；
    // 不要再在 buildPrompt 里直接引用 payload —— 那是 runHandler 的局部变量，勾了知识库就必炸。
    files.forEach(f => { f.kbBranchMap = payload.kbBranchMap || null; });
    payload.remaining = files.map(f => f.path);
    await ctx.touch();

    let totalNew = 0, totalDropped = 0, arbitratedFiles = 0, failCount = 0;
    // v2.16.0：本轮失败汇总（用户反馈：32/32 全失败，界面只说「可重试」，不说为什么、该怎么办）
    const failureScope = payload.hunkIds?.length ? { hunkIds: files.flatMap(f => f.hunks.map(h => h.id)) } : {};
    const failedPaths = [];        // 真正没检查成功的文件（去重保序）
    const reasonMap = new Map();   // code+text -> { code, text, count }
    const fileFailures = [];       // [{ path, reasons: [text] }] —— 落 meta.findingsFailures
    const failedRunnerLabels = []; // 失败评审器 label（去重保序，写进 job.error）
    const runnerLabelOf = (rn) => (rn && rn.kind === 'agent' ? rn.label : (rn && rn.cfg ? rn.cfg.name : 'model'));
    // 失败汇总快照（按次数降序）：进度播报、job 契约、meta 落盘共用；中途取消也要带上已发生的失败
    const reasonsNow = () => [...reasonMap.values()].sort((a, b) => b.count - a.count);

    // 记一次文件级失败：归类 + 计数 + 去重（entries: [{label, error}]，error 已在源头脱敏）
    // 计数口径（与前端约定）：count = 「有多少个文件」因为这个原因没检查成功 ——
    // 同一文件里多个评审器撞同一个原因只算 1（否则「32 个文件」会显示成「连不上端点 ×64」）。
    function noteFailure(filePath, entries, fallbackText) {
      const list = (Array.isArray(entries) ? entries : []).filter(e => e && (e.label || e.error));
      const perFile = new Map();   // k -> { code, text, runners: [] }（本文件内按原因去重）
      const texts = [];
      const note = (raw, label) => {
        const c = classifyError(raw);
        const text = c.code === 'other' ? (raw ? raw.slice(0, 80) : (fallbackText || '未知错误')) : c.text;
        const k = c.code + '\u0001' + text;
        const slot = perFile.get(k) || { code: c.code, text, runners: [] };
        if (label && !slot.runners.includes(label)) slot.runners.push(label);
        perFile.set(k, slot);
        if (!texts.includes(text)) texts.push(text);
        return c;
      };
      if (list.length) {
        for (const e of list) {
          note(redactErr(e.error), e.label);
          if (e.label && !failedRunnerLabels.includes(e.label)) failedRunnerLabels.push(e.label);
        }
      } else {
        note(redactErr(fallbackText) || '未知错误', '');
      }
      // 每个原因对本文件只 +1（文件级口径）
      for (const [k, slot] of perFile) {
        const prev = reasonMap.get(k);
        if (prev) {
          prev.count++;
          for (const l of slot.runners) if (!prev.runners.includes(l)) prev.runners.push(l);
        } else {
          reasonMap.set(k, { code: slot.code, text: slot.text, count: 1, runners: slot.runners.slice() });
        }
      }
      if (filePath && !failedPaths.includes(filePath)) failedPaths.push(filePath);
      if (filePath) fileFailures.push({ path: filePath, reasons: texts });
    }

    // v2.26（T4）：外层逐文件循环 → 有界并发池。
    // 并发下的四条保证（设计文档 §2.4）：
    //   ① 产物写入走 mergeSave（key 级串行锁，已有）；
    //   ② 进度按「谁先完成谁先说」如实上报（不假装有序，也不丢行）；
    //   ③ 取消用停止标记：**不再取新文件**，在飞的调用跑完即止（不会等全部文件）；
    //   ④ 单文件失败只计一次失败（既有 fileErr/failCount 语义），不影响其它文件。
    const donePaths = new Set();
    let canceled = false;
    const workerOf = async (f, i) => {
      if (canceled) return;
      if (ctx.isCanceled()) {
        canceled = true;
        // v2.16.0：中途取消也要把已发生的失败回给前端（否则契约字段缺失，界面回退成「未发现问题」）
        job.failedPaths = failedPaths;
        // unchecked = 本次压根没跑到的文件数（i = 已处理完的文件数）—— 当场路径也能说准「还有几个没检查到」，
        // 不必等刷新后才从 meta 拿到精确值。放在 failureSummary 里是因为 /api/job 对它整包透出（无需改白名单）。
        job.failureSummary = {
          ...failureScope, total: files.length, failed: failCount, unchecked: files.length - donePaths.size, reasons: reasonsNow()
        };
        // 同步落盘：前端会用 meta.findingsFailures 水合「刷新后的失败面板」，
        // 取消时不写就会留下上一轮的旧记录（甚至是被这次取消推翻的「全成功」）。
        // canceled/unchecked：刷新后必须还能说出「被停止、还有 N 个文件没检查到」——
        // 否则 failed=0 的取消会被读成「2 个文件都检查过了，本次没有发现问题」（同一类假象）。
        try {
          await mergeSave(artifacts, key, {}, {
            findingsFailures: {
              at: new Date().toISOString(),
              total: files.length,
              failed: failCount,
              ...failureScope, canceled: true,
              unchecked: files.length - donePaths.size,
              reasons: reasonsNow(),
              files: fileFailures.slice(0, 300)
            }
          });
        } catch (e) {
          console.error('[argus][save-failed]', key, 'cancel-meta', e.message);
        }
        ctx.report(`已取消：剩余 ${files.length - donePaths.size} 个文件未检查，可重新发起续跑`);
        return;
      }
      ctx.report(`(${i + 1}/${files.length}) 检查 ${f.path} …`);
      let checkedIds = [];
      const findingStates = Object.fromEntries(f.hunks.map(h => [h.id, 'failed']));
      let fileFindings = null; // 该文件本轮最终发现；null = 检查没成功（旧发现不动）
      try {
        const r = await detectFile(f, repo, useKb, runners, agentRepo);
        totalDropped += r.dropped;
        const failures = Array.isArray(r.failures) ? r.failures : [];
        const runnerTotal = r.runnerCount || runners.length || 1;
        // 文件级失败 = 全部评审器抛异常，或全部批次都失败（此时「零发现」不等于「没问题」）
        checkedIds = r.checkedIds;
        const agentIds = new Set(r.agentCheckedIds);
        const fileFailed = !checkedIds.length || !!r.allRunnersFailed || !!r.allBatchesFailed ||
          (r.batchFails > 0 && r.batchFails >= (r.batches || 1));
        // v2.17：e.text 是已经拼好的可读原因（多批全失败时带首条真实原因 + 条数）；
        // 没有 text 的老路径仍走 describeFailure（归类文案 / 脱敏原文）。
        const detailOf = (list) => list.map(e => `${e.label || '评审器'} — ${e.text || describeFailure(e)}`).join('；');
        if (fileFailed) {
          // 有失败原因的写原因；只有 label 的（老路径）退化成「该文件 N 批全部失败」
          const known = failures.filter(e => e.error);
          const detail = known.length
            ? detailOf(known)
            : (failures.length ? detailOf(failures) : `${(r.failedRunners || []).join('、') || '评审器'} — 该文件 ${r.batches || 1} 批全部失败`);
          const n = failures.length || runnerTotal;
          ctx.report(`  ✗ 未检查成功（${n}/${runnerTotal} 评审器失败）：${detail}`);
        } else if (failures.length) {
          ctx.report(`  ⚠ 部分评审器失败：${detailOf(failures)}`);
        } else if (r.batchFails > 0) {
          // 大文件按 ≤2 处一批评审：部分批次失败时其余批次结果照常采用，但也必须说出来（同样不许「打勾了事」）
          ctx.report(`  ⚠ 该文件 ${r.batches || '?'} 批中有 ${r.batchFails} 批失败（其余批次结果照常采用）`);
        }
        let final = r.findings;
        if (arbitratorOn && final.length >= 2) {
          const validIds = new Set(f.hunks.map(h => h.id));
          const arb = await arbitrate(final, f, validIds, arbiter);
          if (arb.used) { final = arb.findings; arbitratedFiles++; ctx.report(`  ✓ 仲裁合并后保留 ${final.length} 条`); }
        }
        // v2.16.0：「✓ 未发现问题」只在真的检查成功且零发现时出现（此前全失败也打勾）
        if (!fileFailed) {
          if (final.length) {
            ctx.report(`  ⚠ 发现 ${final.length} 个问题（${final.map(x => x.severity).join('、')}）`);
          } else {
            ctx.report('  ✓ 未发现问题');
          }
        }
        if (fileFailed) {
          failCount++;
          noteFailure(f.path, failures, `该文件 ${r.batches || 1} 批全部失败`);
        } else {
          // 该文件本轮结果整体替换（重查该文件 = 覆盖旧发现；未处理的文件保持原状）
          // v2.16.0：文件级失败时不再删除该文件旧发现 —— 进度里承诺「旧发现未被改动」必须属实
          for (const id of checkedIds) delete findings[id];
          fileFindings = {};
          for (const x of final) {
            x.findingsGenerators = selectedIds;
            x.sourcePresetId = payload.sourcePresetId || '';
            findings[x.hunkId] = [...(findings[x.hunkId] || []), x];
            newFindings[x.hunkId] = [...(newFindings[x.hunkId] || []), x];
            fileFindings[x.hunkId] = [...(fileFindings[x.hunkId] || []), x];
            totalNew++;
          }
          for (const id of checkedIds) findingStates[id] = expectedAgent && !agentIds.has(id) ? 'degraded' : 'fresh';
        }
      } catch (e) {
        // v2.27：**取消之后到达的失败不能算「这个文件检查失败」**。
        // 并行执行下（poolMap，默认 2 路），用户点停止时多个文件正在飞；
        // 它们的请求被中断 → 必然抛错。若照旧 failCount++，取消瞬间两个文件都被记成 failed，
        // 「1 份真失败 + 1 份没跑到」就变成「2 份都失败」，重试范围被放大到全部文件
        // （用户看到「重试这 2 个文件」，其实只有一个真的坏）。
        // 判定口径：已取消 → 该文件属于「没检查到」，交给 failureSummary.unchecked 表达，不计失败。
        fileFindings = null;
        if (canceled || ctx.isCanceled()) {
          for (const h of f.hunks) findingStates[h.id] = 'pending';
          ctx.report(`  · ${f.path} 已随任务停止（未计入失败）`);
        } else {
          failCount++; // P1-5：真实失败计入统计（此前只写进度，全失败仍报「完成」）
          // v2.16.0：抛出到这里的失败同样要脱敏 + 归类（此前直接拼 e.message，可能把 Key 带进界面）
          const msg = redactErr(e);
          const cls = classifyError(msg);
          ctx.report(`  ✗ ${f.path} 检查失败：${cls.code === 'other' ? (msg || '未知错误') : cls.text}` +
            (cls.code !== 'other' && msg ? `（${msg}）` : ''));
          noteFailure(f.path, [{ label: runnerLabelOf(runners[0]), error: msg }]);
        }
      }
      // 同步 contexts（追问/说明兜底可用）
      for (const h of f.hunks) {
        contexts[h.id] = { file: f.path, header: normalizeHeader(h.header), diffText: h.diffText };
      }
      // v2.6.30（P1-1）：逐文件落盘 —— 此前只在结尾 saveReview 一次，中途重启后已完成文件的
      // 发现永久丢失；现在每个文件处理完就（合并式）保存一次，与 explainer 的逐文件节奏对齐。
      // 检查抛异常时不动该文件的旧发现（fileFindings 仍为 null → 不传 findings 段）。
      try {
        await mergeSave(artifacts, key, Object.assign({
          repo: repo ? path.resolve(repo) : '', base, target,
          storeRepo: payload.storeRepo, mr: payload.mr,   // MR 产物身份（新建时也要挂对，见 explainer._mergeSave）
          contexts,
          findingStates,
          // 只在接纳本轮结果时替换旧发现并摘掉过时标记。有效的零发现也走这条路径。
          ...(fileFindings ? { removeFindingIds: checkedIds, findings: fileFindings, clearStale: checkedIds } : {})
        }, snapPatch));
      } catch (e) {
        // v2.6.32：落盘失败不能只在界面进度里留一行（进程无人看时等于不可观测）
        console.error('[argus][save-failed]', key, f.path, e.message);
        if (ctx.signal) throw e; // PG 检查点只确认已经保存的文件
        ctx.report(`  ⚠ 保存失败（${String(e.message).slice(0, 60)}），继续检查后面的文件`);
      }
      donePaths.add(f.path);
      payload.remaining = files.filter(x => !donePaths.has(x.path)).map(x => x.path);
      await ctx.touch();
    };
    await poolMap(files, outerLimit, workerOf);
    // 取消发生在 worker 内：与旧行为一致，取消后不再写结尾汇总（已写过的逐文件结果保留）
    if (canceled) return;

    // 清理已消失 hunk 的发现（GitLab MR 模式以本轮解析到的 hunk 为准）。
    // 以「最新 store ∪ 本地视图」为准：合并式落盘下 latest 可能含本轮之外的写入。
    let alive = new Set();
    try {
      // v2.26（T2 必读）：算「还活着」的锚点必须用**全量 diff**，绝不能带上本轮的 hunkIds ——
      // 带上就等于「本轮没检查的那些改动都算死了」，下面一句会把它们的发现全删掉
      // （用户数据丢失，且只丢在增量路径上，最难发现）。这里显式清掉 hunkIds。
      const fullView = Object.assign({}, payload, { remaining: null, paths: null, hunkIds: null, skipDirs: [], skipNonCode: false });
      alive = new Set(deriveFiles(fullView).flatMap(f => f.hunks.map(h => h.id)));
    } catch (e) {
      // 取不到 diff 时不能把已有发现误判为「锚点已消失」
      const latestIds = Object.keys(((await artifacts.loadReview(key)) || {}).findings || {});
      alive = new Set([...latestIds, ...Object.keys(findings)]);
    }
    const latestNow = ensureStoreShape((await artifacts.loadReview(key)) || {});
    const deadFindingIds = [...new Set([...Object.keys(latestNow.findings || {}), ...Object.keys(findings)])]
      .filter(id => !alive.has(id));
    for (const id of deadFindingIds) delete findings[id];

    const detectorNames = [
      ...models.map(m => m.name),
      ...agentRunners.map(r => 'agent:' + r.label)
    ];
    // v2.16.0：失败汇总（按出现次数降序）—— 进度播报、job 契约、meta 落盘三处共用同一份数据
    const reasons = reasonsNow();
    const reasonText = reasons.map(x => `${x.text} ×${x.count}`).join('、');
    // 前端契约（字段名不可改）：job.failedPaths / job.failureSummary
    // count = 因此原因失败的「文件数」（同文件多评审器同因只算 1）；runners = 撞到该原因的评审器名（可选，前端拼在括号里）
    // unchecked = 本次没跑到的文件数（正常跑完恒为 0；取消时才非 0）—— 让当场文案与刷新后同样精确
    job.failedPaths = failedPaths;
    // v2.27：**不能无条件把 unchecked 写 0、把 canceled 写 false**。
    // 取消路径（workerOf 里）已经写过一份精确的 {failed, unchecked} 并把 canceled 落进 meta；
    // 任务收尾时若在这里硬重置成 unchecked:0，刷新后就再也说不出「还有 N 个没检查到」，
    // 「被用户停止」也会退化成「检查未成功」——用户会以为是模型坏了。
    const wasCanceled = canceled === true || ctx.isCanceled() === true;
    const notRun = wasCanceled ? Math.max(0, files.length - donePaths.size) : 0;
    job.failureSummary = { ...failureScope, total: files.length, failed: failCount, unchecked: notRun, canceled: wasCanceled, reasons };

    // v2.6.30（P1-2）：结尾落盘走 mergeSave —— findings 只覆盖本轮处理过的 hunkId，
    // 未处理文件/其他任务的发现与处置原样保留；meta 浅合并（不冲掉说明任务的元信息）
    const finalStore = await mergeSave(artifacts, key, Object.assign({
      repo: repo ? path.resolve(repo) : '', base, target,
      storeRepo: payload.storeRepo, mr: payload.mr,   // 同上：产物身份以 MR 逻辑标识为准
      contexts,
      findings: newFindings,
      removeFindingIds: deadFindingIds,
      metaDefaults: {
        repo: repo ? path.resolve(repo) : '', base, target, model: '', generator: 'model',
        kbUsed: 0, files: 0, totalHunks: 0, diffIds: [], diffFingerprint: '',
        generatedAt: new Date().toISOString()
      }
    }, snapPatch), {
      findingsModel: detectorNames.join(' + '),
      findingsModels: detectorNames,
      findingsMode: effectiveMode,
      // v2.10.0：留存作者填的改动背景（空则清掉，避免旧背景串到新一轮检查）
      // v2.11.0：存原文，并记落盘路径
      intent: String(payload.intentRaw || intent || '').slice(0, 20000),
      intentFile: intentFile || '',
      findingsAt: new Date().toISOString(),
      // v2.16.0：本轮失败汇总落盘 —— 刷新页面后还能看到「上次检查为何失败」（不只活在进度框里）
      // canceled/unchecked 每轮显式重置：否则「上次被停止」的标记会赖在下一轮成功的记录上
      findingsFailures: {
        at: new Date().toISOString(),
        total: files.length,
        failed: failCount,
        // 同 job.failureSummary：取消语义必须**如实落盘**，否则刷新后分不出
        // 「被用户停止（还有文件没检查）」与「跑完了但全失败」。
        ...failureScope, canceled: wasCanceled,
        unchecked: notRun,
        reasons,
        files: fileFailures.slice(0, 300)
      },
      // v2.8.1：供评测台对比报告展示（并行按评审器数量折算估算成本）
      findingsGenerators: selectedIds,
      findingsDurationMs: Date.now() - t0,
      estFindingsCost: (() => {
        try {
          const e = require('./cost').estimateFromFiles(files, 'findings');
          // v2.17：按实际选中的模型数计价（勾选时 = 勾了几个模型；只勾 agent 时模型费用为 0）；
          // 没勾选时沿用旧口径（parallel 按模型数、其余按 1），不改变历史报告的可比性
          const n = checkIds.length ? models.length : (parallel ? Math.max(1, models.length) : 1);
          return +(e.estCost * n).toFixed(2);
        } catch (e) { return null; }
      })(),
      ...(arbitratorOn ? {
        arbitrator: 'enabled（' + arbitratedFiles + ' 个文件经仲裁合并' +
          (arbiter && arbiter.label ? '，仲裁者：' + arbiter.label : '') + '）'
      } : {})
    });

    // P1-5：「完成但实际全失败」的假成功修正：全部失败 → job.error（写明原因，不再只说「所有文件检查失败」）；
    // 部分失败 → 完成播报 + job.partial
    if (files.length && failCount === files.length) {
      const who = failedRunnerLabels.length ? failedRunnerLabels.join('、') : detectorNames.join('、');
      job.error = `全部 ${files.length} 个文件未检查成功：` +
        (reasons.map(x => (x.count > 1 ? `${x.text} ×${x.count}` : x.text)).join('、') || '未知原因') +
        (who ? `（${who}）` : '');
    } else if (failCount > 0) {
      job.partial = { failed: failCount, total: files.length };
    }

    // 检查完自动复核：模型发现的全部待复核条目（拿不到仓库上下文，证据再足也可能是猜的）+ 证据不足的条目；只在勾了 autoVerify 且配置了复核 Agent 时生效
    if (payload.autoVerify && !job.error && runIsCurrent(finalStore.meta, snapPatch.runId, 'findings')) {
      try {
        const ar = await autoVerifyFindings({ store: finalStore, key, agentRepo, ws: state.ws, verify, snapPatch, ctx,
          hunkIds: Object.keys(newFindings), agentLabels: agentRunners.map(r => String((r && r.label) || '')).filter(Boolean) });
        if (ar && ar.note) ctx.report(ar.note);
      } catch (e) {
        ctx.report('⚠ 自动复核中断（不影响本次检查结果）：' + String((e && e.message) || e).slice(0, 120));
      }
    }

    const sum = findingsSummary(finalStore);
    // v2.16.0：失败时把「多少文件没成功 + 为什么 + 旧发现没被动 + 可重试」写清楚；
    // 全成功时这段为空，播报与旧文案逐字相同（不制造噪音）
    const failNote = failCount
      ? `；${failCount}/${files.length} 个文件未检查成功` + (reasonText ? `（原因：${reasonText}）` : '') +
        '；这些文件的旧发现未被改动，可重试'
      : '';
    ctx.report(`完成：新增 ${totalNew} 条发现` +
      (totalDropped ? `（拒收非法输出 ${totalDropped} 条）` : '') +
      failNote +
      `；当前待处理 blocker=${sum.bySeverity.blocker} major=${sum.bySeverity.major} ` +
      `minor=${sum.bySeverity.minor} info=${sum.bySeverity.info}（采纳/驳回在「评审发现」面板操作）`);
  }

  // 生命周期收口：runHandler 里有多个提前 return，临时检出必须在所有路径上都被清理
  async function handler(job, ctx) {
    const state = { ws: null, actx: null };
    try { return await runHandler(job, ctx, state); }
    finally {
      if (state.actx) state.actx.cleanup();   // v2.11.1：清掉 .argus/ 参考资料
      if (state.ws) await worktree.releaseAgentWorkspace(state.ws);
    }
  }

  // ================= v2.15.47：检查完自动复核「证据不足」的发现 =================
  // 用户口径（2026-11-26）：「大模型提的问题要能让 agent 去搜证据；上下文缺失的不要作为问题呈现」。
  //
  // 分工：agent 去仓库搜证据 → 复用 verify.js 的规则判定（R1 反例 → refuted / R2 未验证前提 → need_confirm /
  // R4 → confirmed）→ 按结论决定「呈现 / 不呈现」。不新造判定逻辑，避免出现两套口径。
  //
  // 三条硬规矩（都是踩过的坑）：
  //   ① **只用 agent 的结论**：agent 不可用就整轮跳过并明说，绝不让模型自己复核自己（自证）；
  //   ② **不删数据**：不呈现的条目标 suppressed（含原因与结论原文），随时能在「已过滤」里查，
  //      静默消失会让人以为漏报；
  //   ③ **技术故障不算判定**：解析失败（status=unverified）不 suppress —— 没查成 ≠ 查无实据。
  const CITE_RE = /(?:^|[\s(（"'`])([A-Za-z0-9_./@+-]+\.[A-Za-z0-9]{1,10}:\d+)/;

  // 「证据不足」= 没写依据 / 置信不是 high / 依据里摘不出「文件:行号」
  function lacksEvidence(f) {
    const ev = String((f && f.evidence) || '').trim();
    if (!ev) return true;
    if (String((f && f.confidence) || '') !== 'high') return true;
    return !CITE_RE.test(ev);
  }

  // 哪条发现来自模型直连。模型只看得到 diff、拿不到仓库上下文：
  // 即使它写出了看起来完整的「文件:行号」证据，也可能是猜的，所以只要配置了复核 Agent，
  // 模型发现默认都交给 Agent 到仓库核实（不要求 confidence=high 或引用格式达标）。
  // detectedBy 由 detector 写入：模型是 modelCfg.name / 'model'，Agent 是 runner.label；
  // 多评审器合并时用 '+' 连接。只要有一个来源不是本次可用的 Agent 标签，就按模型发现处理。
  function isModelFinding(f, agentLabels) {
    const labels = String((f && f.detectedBy) || '').split('+').map(x => x.trim()).filter(Boolean);
    if (!labels.length) return true;
    const agents = agentLabels instanceof Set ? agentLabels : new Set(agentLabels || []);
    return labels.some(x => !agents.has(x));
  }

  async function autoVerifyFindings({ store, key, agentRepo, ws, verify, snapPatch, ctx, hunkIds, agentLabels }) {
    const verifyMod = require('./verify');
    const vv = verify.verifier || {};
    // 自动过滤必须有独立 Agent 取证，模型直连留给手动逻辑审阅。
    if (vv.type !== 'agent') return { note: '复核方为模型直连，已跳过自动补证，保留原发现', touched: 0 };
    const vRunner = engineTools.verifierRunner(agent, vv.agent);
    if (!vRunner) return { note: '没有可用的本地 agent，已跳过自动复核' + (vv.agent ? '：' + vv.agent : ''), touched: 0 };
    if (!ws || (ws.mode !== 'worktree' && ws.reason !== 'already-exact')) {
      return { note: '无法准备目标检出，已跳过自动补证，保留原发现', touched: 0 };
    }
    // 候选：仍未处置、还没复核过，且满足任一条件：
    //   ① 模型发现（模型拿不到仓库上下文，证据写得再足也要让 Agent 核实）；
    //   ② 证据不足（没写依据 / confidence 不是 high / 依据里没有可核对的位置）。
    const cands = [];
    for (const hid of hunkIds) {
      (store.findings?.[hid] || []).forEach((f, i) => {
        if (!f || f.status !== 'draft' || f.suppressed) return;
        if (f.verification && f.verification.status && f.verification.status !== 'unverified') return;
        const modelFinding = isModelFinding(f, agentLabels);
        if (!modelFinding && !lacksEvidence(f)) return;
        cands.push({ hid, i, f, before: verificationSnapshot(f), modelFinding });
      });
    }
    // 模型发现优先复核（受 maxPerRun 限额时先保证模型发现）。
    cands.sort((a, b) => Number(b.modelFinding) - Number(a.modelFinding));
    if (!cands.length) return { note: '自动复核：没有需要 Agent 复核的发现（模型发现或证据不足）', touched: 0 };
    const targets = cands.slice(0, Math.max(1, Math.min(20, Number(verify.maxPerRun) || 10)));
    let confirmed = 0, refuted = 0, needConfirm = 0, failed = 0;
    const changes = [];
    ctx.report(`自动复核 ${targets.length}/${cands.length} 条发现（模型发现默认复核、证据不足补证；复核方：${vRunner.label || '本地 agent'}，会去仓库搜证据）`);
    for (const t of targets) {
      if (ctx.isCanceled && ctx.isCanceled()) break;
      const c = (store.contexts || {})[t.hid] || {};
      if (!String(c.diffText || '').trim()) {
        failed++;
        ctx.report(`  ⚠ ${t.f.title}：缺少上下文，未复核`);
        continue;
      }
      const finder = async (prompt) => {
        const r = await agent.aiAnswer({
          agentPayload: { kind: 'verify', repoPath: agentRepo, filePath: c.file, header: c.header,
            diffText: c.diffText, question: prompt, sessionReuse: false },
          messages: [{ role: 'user', content: prompt }], agentOnly: true
        }, vRunner.cfg);
        if (!r || r.via !== 'agent' || !String(r.answer || '').trim()) {
          throw new Error((r && r.warning) || '没有收到 Agent 取证结果');
        }
        return r;
      };
      let v;
      try {
        v = await verifyMod.verifyOne(
          { finder, judge: null, verifierName: vRunner.label, judgeType: 'rule', judgeName: 'rule' },
          t.f, { file: c.file || t.f.file || '', diffText: c.diffText, repo: agentRepo }, { realToolExecution: true }
        );
      } catch (e) {
        failed++;
        ctx.report(`  ⚠ 复核失败（不影响这条发现，按未核实处理）：${String(e.message).slice(0, 100)}`);
        continue;
      }
      if (v.verifier.type === 'agent') v.verifier.id = vRunner.id;
      const fields = { verification: v };
      const st = String(v && v.status || '');
      if (st === 'refuted') {
        fields.suppressed = { by: 'auto-verify', reason: 'refuted', rule: v.rule || '', note: String(v.note || '').slice(0, 200), at: new Date().toISOString() };
      } else if (st === 'need_confirm') {
        // 搜不到证据支撑 = 上下文缺失 → 按用户口径**不作为问题呈现**，但保留可查
        fields.suppressed = { by: 'auto-verify', reason: 'unverified', rule: v.rule || '', note: String(v.note || '').slice(0, 200), at: new Date().toISOString() };
      } else if (st !== 'confirmed') {
        // unverified（解析失败等）：技术故障，不算「查无实据」——保留原样，别丢
        failed++;
        ctx.report(`  ⚠ 复核未得出结论（按未核实保留）：${t.f.title} · ${v.error || '无结论'}`);
        continue;
      }
      changes.push({ hid: t.hid, index: t.i, before: t.before, fields });
    }
    if (changes.length) {
      const latest = await mergeSave(artifacts, key, Object.assign({ verifications: changes }, snapPatch));
      store.findings = latest.findings;
      for (const change of changes) {
        const v = change.fields.verification;
        const saved = latest.findings[change.hid]?.[change.index]?.verification;
        if (saved !== v) {
          failed++;
          ctx.report('  ↷ 发现已更新，本次自动复核结果未写入');
        } else if (v.status === 'refuted') refuted++;
        else if (v.status === 'need_confirm') needConfirm++;
        else confirmed++;
      }
    }
    const filtered = refuted + needConfirm;
    const note = `自动复核完成：确认 ${confirmed} 条、过滤 ${filtered} 条` +
      (refuted ? `（其中反证 ${refuted}` + (needConfirm ? `、证据不足 ${needConfirm}` : '') + '）' : '') +
      (failed ? `、${failed} 条未能判定（按未核实保留）` : '') + '；被过滤的可在「已过滤」里查';
    return { note, touched: targets.length, confirmed, refuted, needConfirm, failed };
  }

  queue.on('findings', handler);
  return {
    handler, detectFile, detectWithModel, detectWithAgent, deriveFiles, extractJson, mergeFindings, arbitrate, resolveArbiter, isModelFinding, FINDINGS_SYSTEM, FINDINGS_SYSTEM_MODEL,
    classifyError, redactErr, describeFailure
  };
}

module.exports = {
  createDetector, extractJson, mergeFindings, FINDINGS_SYSTEM, FINDINGS_SYSTEM_MODEL,
  classifyError, redactErr, describeFailure
};
