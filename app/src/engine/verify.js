// engine/verify.js —— 对抗验证：对**单条**评审发现做「质疑 → 取证 → 判定」
//
// 为什么要有它：2026-11-20 一条真误报——只读了 ORM 与调用方，没扫同批迁移，
// 就把「本迁移缺列」推成「上线必炸」；只差一次 grep。提示词已经改了（取证到全仓库），
// 但提示词是"请求它自觉"，这里补的是"机制上逼它自证"：
//
//   1. 隔离上下文：质疑方只拿到 diff 摘要 + 这条发现的原文，**拿不到"当初为什么这么判"**
//      （否则它只会迎合当前提问姿态，一问就翻案、再问又翻回来）；
//   2. 双向举证：既要说"可能误报"的反例证据，也要说"可能属实"的复现证据；
//   3. 强制列前提：结论依赖哪些"文件之外的事实"，逐条标 verified；
//   4. 判定先走规则（纯函数、确定、不花钱），规则判不了才交给模型/agent。
//
// 依赖注入，不直接 require llm/agent（便于测试与替换）：
//   finder: async (prompt, {signal}) => string   —— 质疑方（模型或 agent）
//   judge:  async (payload) => verdict            —— 可选；不给则纯规则判定
'use strict';

const SEV_ORDER = ['blocker', 'major', 'minor', 'info'];

function validSeverity(v) {
  const s = String(v == null ? '' : v).toLowerCase();
  return SEV_ORDER.includes(s) ? s : '';
}

// 当前有效等级：保留原判用于追溯，复核降级后下一次复核从当前有效等级继续。
function effectiveSeverityOf(finding) {
  const f = finding || {};
  const orig = validSeverity(f.severity);
  if (!orig) return '';
  const fin = validSeverity(f.verification && f.verification.finalSeverity);
  if (!fin) return orig;
  return SEV_ORDER.indexOf(fin) >= SEV_ORDER.indexOf(orig) ? fin : orig;
}

// v2.27：**能力边界必须按真实情况说**。
// 此前这里无条件写「你可以读取仓库里的任意文件」—— 对**模型直连**（没有工具）来说这是假的，
// 模型只能看到 prompt，却会照抄「我读了 X 文件」，产生伪证据。
// 这与 explainer.js 已修过的是同一类错误（契约第一章：不得声称未具备的能力）。
// 现在按 hasTools 分两种口径，模型直连明确告诉它：你看不到仓库，只能做逻辑审阅。
function buildVerifySystem(hasTools) {
  const scope = hasTools
    ? '【取证范围】你可以通过只读工具（Read/Grep/Glob/rg/git log|diff|show）读取仓库里的任意文件，' +
      '包括本次没有改动、以及被「跳过目录/跳过非代码」过滤掉的文件（过滤只用于少生成说明，不限制你能看什么）。' +
      '改动只是入口，不是检查范围。**你给出的每条 path:line 都必须是工具真实返回的**。\n'
    : '【取证范围】**你没有仓库访问能力**：你只能看到下面提供的改动片段，看不到其它文件，也无法执行命令。' +
      '因此你**不得**声称「我检查了某文件」「grep 结果如下」这类你并未真正做过的事。' +
      '你只能基于眼前的片段做**逻辑审阅**：指出推理上的缺口、需要什么证据才能定论。\n' +
      '【能力边界】平台不编译、不执行、不跑测试。任何「能否编译 / 测试是否通过 / 运行时如何」的问题，' +
      '你只能给出「源码必要条件 + 条件句（如果 X 成立，则会 Y）」，不得下运行时结论。\n';
  return '你是一名**独立的复核者**，职责是判断别人报的代码问题是否成立。你没有见过原判断者的推理过程，' +
    '也不需要维护它的结论：你的唯一标准是证据。\n' + scope +
    '【双向举证，缺一不可】\n' +
    'A. 反例（counter）：能推翻这条结论、或证明该问题不成立的证据。特别地，如果原结论是「缺失 / 没有 / 不一致 / 未注册 / 没被清理」，' +
    '你必须先搜索「别处是否已经做了这件事」（同目录同前缀的迁移、兄弟模块、配置默认值、路由权限表）；' +
    '找到就写进 counter。不要把「没找到支持证据」或与原结论无关的说明写进 counter，它会被当作反例处理。\n' +
    'B. 支持（support）：能证实这条结论的证据。\n' +
    '【结论与定级】status 是复核结论：confirmed=问题仍成立；refuted=有明确反例证明这不是问题；need_confirm=证据不足待确认。' +
    '有明确反例时按标准流程重新定级：如果 status=confirmed 但原等级偏高，请在 finalSeverity 给出复核后的等级——' +
    '只能等于或低于当前有效等级，不得上调；若等级不变，finalSeverity 填当前等级。status=refuted 时直接判为非问题（驳回/过滤）。\n' +
    '【每一节都必须给出状态，不许只留空数组】\n' +
    'counterSearch / supportSearch 各给一个对象：\n' +
    '  state = "found"          找到了证据（counter/support 里要有条目）\n' +
    '  state = "searched_none"  查过了、没找到 —— **必须**附 queries（至少一条 {pattern, scope}）\n' +
    '  state = "not_applicable" 这条结论不需要这类证据 —— **必须**写 why\n' +
    '  state = "blocked"        想做但受能力边界阻塞 —— **必须**写 why（例如：需要运行时信息，平台不执行）\n' +
    '  state = "not_attempted"  本次没有做这一步\n' +
    '  state = "tool_error"     尝试了但工具失败 —— 写 why（失败原因）\n' +
    '规则：**空数组不是答案**。「没查到」和「没查」和「查失败」必须分开说清楚。\n' +
    '【前提清单】列出这条结论文本之外必须成立的事实（例如「该迁移会单独执行」「后续迁移不会补列」），' +
    '逐条标 verified=true/false，并写你怎么验证的（命令或文件:行号）。\n' +
    '【禁止】不许编造文件、行号、命令输出。\n' +
    // v2.28：**无工具时禁止输出 refuted**（规范第五章：「模型输出 refuted 必然是编造」）。
    // refuted 的含义是「我找到了反例、结论被推翻」，这必须建立在真实搜过仓库的基础上；
    // 模型直连看不到仓库，它说 refuted 只能是猜。所以这里把可选值收窄为两态。
    '【输出】严格 JSON，不要 markdown 围栏，不要多余文字：\n' +
    (hasTools
      ? '{"status":"confirmed|refuted|need_confirm","finalSeverity":"blocker|major|minor|info","note":"一句话结论（≤80字）",'
      : '{"status":"confirmed|need_confirm","finalSeverity":"blocker|major|minor|info","note":"一句话结论（≤80字）",') +
    '' +
    '"facts":[{"text":"...","source":"路径:行号"}],' +
    '"premises":[{"text":"...","verified":true,"how":"grep ..."}],' +
    '"counter":[{"text":"...","source":"路径:行号"}],' +
    '"support":[{"text":"...","source":"路径:行号"}],' +
    '"counterSearch":{"state":"searched_none","why":"...","queries":[{"pattern":"...","scope":"..."}]},' +
    '"supportSearch":{"state":"...","why":"...","queries":[...]}}';
}

// 兼容旧调用点：默认按「无工具」口径（安全默认 —— 宁可少承诺能力）
const VERIFY_SYSTEM = buildVerifySystem(false);

// 只给质疑方「够用且中立」的上下文：文件路径 + 该文件改动 + 这条发现的原文。
// 刻意不含：原判断的推理链、其它发现的结论、历史对话。
function buildChallengePrompt(finding, ctx) {
  const c = ctx || {};
  const lines = [];
  const curSev = effectiveSeverityOf(finding) || String(finding.severity || '');
  const origSev = String(finding.severity || '');
  lines.push('【被质疑的问题】');
  lines.push('标题：' + String(finding.title || ''));
  lines.push('严重度：' + curSev + (curSev && origSev && curSev !== origSev ? '（原判：' + origSev + '）' : '') +
    '　类别：' + String(finding.category || ''));
  lines.push('说明：' + String(finding.description || '').slice(0, 1200));
  if (finding.evidence) lines.push('它给出的依据：' + String(finding.evidence).slice(0, 400));
  if (c.file) lines.push('\n【所在文件】' + c.file + (c.lines ? '（约第 ' + c.lines + ' 行）' : ''));
  if (c.diffText) {
    lines.push('\n【该处改动的原文（仅作入口，不代表检查范围）】');
    lines.push('```diff\n' + String(c.diffText).slice(0, 4000) + '\n```');
  }
  if (c.repo) lines.push('\n【仓库根目录】' + c.repo);
  lines.push('\n请按系统提示做双向举证 + 列前提，只输出 JSON。');
  return lines.join('\n');
}

// 从模型/agent 的回复里抽 JSON（容忍代码围栏与前后杂话）
function extractJson(content) {
  const text = String(content || '').trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const body = fence ? fence[1] : text;
  const s = body.indexOf('{');
  const e = body.lastIndexOf('}');
  if (s < 0 || e <= s) return null;
  try { return JSON.parse(body.slice(s, e + 1)); } catch (err) { return null; }
}

function arr(v, max) {
  return Array.isArray(v) ? v.filter(x => x && (typeof x === 'object' || typeof x === 'string')).slice(0, max) : [];
}
function str(v, n) { return String(v == null ? '' : v).slice(0, n); }

// ---- v2.28：时间线体积预算 ----
// 用户选了「落盘 + 设体积上限」。工具轨迹可能很大（一次 Read 就几千字），
// 不设预算会让单条发现撑到几百 KB、整份产物几 MB（保存慢、界面卡、备份变大）。
// 策略：给时间线一个总预算（默认 64KB/条发现），超了就**从最早的步骤开始压缩**：
//   ① 先砍工具轨迹的 result（保留 input —— 知道"搜了什么"比"返回全文"更关键）；
//   ② 再砍提示词/返回原文到 800 字；
//   ③ 仍超就只留摘要动作，并**明确标注「已按体积上限裁剪」**（绝不假装是全文）。
const TIMELINE_BUDGET_BYTES = 64 * 1024;

function timelineBytes(tl) {
  try { return Buffer.byteLength(JSON.stringify(tl || []), 'utf8'); } catch (e) { return 0; }
}

function trimTimeline(tl, budget) {
  const cap = Number(budget) > 0 ? Number(budget) : TIMELINE_BUDGET_BYTES;
  const list = Array.isArray(tl) ? tl : [];
  if (timelineBytes(list) <= cap) return list;
  // 第 ① 轮：砍 result
  let trimmed = 0;
  for (const step of list) {
    if (Array.isArray(step.toolTrace)) {
      for (const t of step.toolTrace) {
        if (t && t.result) { trimmed += String(t.result).length; t.result = ''; }
      }
    }
    if (timelineBytes(list) <= cap) break;
  }
  if (timelineBytes(list) <= cap) return markTrim(list, trimmed);
  // 第 ② 轮：提示词/返回压到 800 字
  for (const step of list) {
    if (step.prompt && String(step.prompt).length > 800) { trimmed += String(step.prompt).length - 800; step.prompt = String(step.prompt).slice(0, 800); }
    if (step.answer && String(step.answer).length > 800) { trimmed += String(step.answer).length - 800; step.answer = String(step.answer).slice(0, 800); }
    if (timelineBytes(list) <= cap) break;
  }
  if (timelineBytes(list) <= cap) return markTrim(list, trimmed);
  // 第 ③ 轮：只留摘要（删掉全部大字段）
  for (const step of list) {
    trimmed += (step.prompt || '').length + (step.answer || '').length;
    delete step.prompt; delete step.answer; delete step.toolTrace;
    if (timelineBytes(list) <= cap) break;
  }
  return markTrim(list, trimmed);
}

function markTrim(list, trimmedChars) {
  if (!list.length) return list;
  const last = list[list.length - 1];
  last.trimmed = true;
  last.trimNote = '时间线已按体积上限裁剪（省略约 ' + Math.round(trimmedChars / 1000) + 'K 字符）。' +
    '裁剪顺序：工具返回 → 提示词/返回原文 → 仅留摘要。如需完整过程请在复核当时查看。';
  return list;
}

// ---- v2.27：空结果必须能区分「查了没找到 / 没查 / 查失败 / 不适用 / 能力边界」 ----
// 用户原话：只写个「(无)」，不知道是报错还是啥。
const SEARCH_STATES = ['found', 'searched_none', 'not_applicable', 'blocked', 'not_attempted', 'tool_error'];

// 把模型给的 search 对象 + 实际证据，**确定性地**算出一个最终状态。
// 关键：不相信模型的自觉，用证据数组反推。
//   - 有证据条目           → found（哪怕模型说 searched_none，证据才是事实）
//   - 无条目 + 模型说 found → 降为 searched_none（声称找到却没给出东西）
//   - 无条目 + searched_none 但 queries 为空 → not_attempted（空搜索不算搜索）
//   - 无条目 + 没给状态     → not_attempted（默认不假装查过）
function resolveSearchState(rawSearch, evidenceList) {
  const n = Array.isArray(evidenceList) ? evidenceList.length : 0;
  if (n > 0) return { state: 'found', why: str(rawSearch && rawSearch.why, 300), queries: [] };
  const s = rawSearch && typeof rawSearch === 'object' ? rawSearch : {};
  let state = SEARCH_STATES.includes(String(s.state)) ? String(s.state) : 'not_attempted';
  const queries = arr(s.queries, 10).map(q => ({
    pattern: str(q && q.pattern, 120),
    scope: str(q && q.scope, 120)
  })).filter(q => q.pattern || q.scope);
  const why = str(s.why, 300);
  if (state === 'found') state = 'searched_none';              // 声称找到但没东西
  if (state === 'searched_none' && !queries.length) state = 'not_attempted';   // 空搜索不算搜索
  if ((state === 'not_applicable' || state === 'blocked' || state === 'tool_error') && !why) {
    state = 'not_attempted';                                   // 不说明理由就不许用这几种
  }
  return { state, why, queries };
}

// 把模型输出规范成稳定的 verification 结构（字段齐全，便于 UI 直接渲染）
// opts.realToolExecution：调用方是否真的具备工具执行能力（agent=true / 模型直连=false）
//   —— 决定 commands 的 origin，**绝不让模型自述的命令被当成平台执行记录**
function normalizeVerdict(raw, opts) {
  if (!raw || typeof raw !== 'object') return null;
  const o = opts || {};
  const realTool = o.realToolExecution === true;
  let status = ['confirmed', 'refuted', 'need_confirm'].includes(String(raw.status)) ? String(raw.status) : 'need_confirm';
  const modelClaimedRefuted = !realTool && status === 'refuted';
  // v2.28：**无工具时不许 refuted**（规范第五章明确：模型没有工具，「认定事实错误」必然是编造）。
  // 提示词已经收窄了可选值，但模型可能不听话 —— 平台层再兜一次，把它降为 need_confirm。
  // 这不是「削弱结论」，而是如实表达：模型没有能力证明「结论被推翻」，那它最多只能说「需要确认」。
  // 保留 modelClaimedRefuted 供规则层判断「模型给了可定位反例且自己主张推翻」的情况。
  if (!realTool && status === 'refuted') {
    status = 'need_confirm';
  }
  const mapEv = (list) => arr(list, 8).map(x => ({
    text: str(x.text, 300),
    source: str(x.source, 200),
    // 没有真实工具执行时，模型给的 cmd/output 一概丢弃 —— 它们不是平台的执行记录
    cmd: realTool ? str(x.cmd, 300) : '',
    output: realTool ? str(x.output, 1200) : ''
  })).filter(x => x.text || x.source);
  const counter = mapEv(raw.counter);
  const support = mapEv(raw.support);
  return {
    status,
    modelClaimedRefuted,
    finalSeverity: validSeverity(raw.finalSeverity),
    note: str(raw.note, 200),
    facts: arr(raw.facts, 10).map(x => ({ text: str(x.text, 300), source: str(x.source, 200) })).filter(x => x.text),
    premises: arr(raw.premises, 10).map(x => ({ text: str(x.text, 300), verified: !!x.verified, how: str(x.how, 200) })).filter(x => x.text),
    counter,
    support,
    counterSearch: realTool ? resolveSearchState(raw.counterSearch, counter) : { state: 'not_attempted', why: '模型直连未搜索仓库', queries: [] },
    supportSearch: realTool ? resolveSearchState(raw.supportSearch, support) : { state: 'not_attempted', why: '模型直连未搜索仓库', queries: [] },
    // origin: 'agent' = 平台经 agent 真实执行的只读命令；'model' = 模型自述（平台未执行）
    commands: (realTool ? arr(raw.commands, 12).map(x => ({
      cmd: str(x.cmd, 300), ok: x.ok !== false, output: str(x.output, 1200), origin: 'agent'
    })).filter(x => x.cmd) : [])
  };
}

// 纯规则判定：确定性、可单测、不花钱。
// 规则优先于模型——这保证「同一份证据两次判定结果一致」。
//
//   R1 反例命中（counter 里至少一条带命令输出/位置证据）：
//      · 复核结论明确为 refuted（或无 status 的历史调用）→ refuted，判为非问题并降一档
//      · 结论仍为 confirmed / need_confirm → 按复核结论重新定级（支持 finalSeverity 建议；
//        没有建议时从当前有效等级降一档），允许继续复核继续降级
//   R2 存在未验证前提                                    → need_confirm，上限 major
//   R3 证据不足（双向都空）                              → unverified，不改级别
//   R4 其它                                             → confirmed，保持当前有效级别
function judgeByRule(finding, verdict) {
  const declared = validSeverity(finding && finding.severity) || 'minor';
  const base = effectiveSeverityOf(finding) || declared;
  const v = verdict || {};
  const declaredStatus = ['confirmed', 'refuted', 'need_confirm'].includes(String(v.status))
    ? String(v.status) : '';
  const suggested = validSeverity(v.finalSeverity);
  // v2.28：反例命中要有「实证」，但**实证不等于必须带命令**。
  // 两条互相拉扯的要求：
  //   ① 旧口径「没有 cmd/output 就不算命中」—— 防的是「我觉得可能误报」这种空口降级（c12 用例守着）；
  //   ② 但模型直连时我们会清空模型自述的 cmd/output（防伪证据），若仍要求 cmd，
  //      降级场景下的反例就永远命不中 —— 等于为了防伪把能推翻结论的证据也废了。
  // 折中：**可定位（source 形如 path:line）算实证，纯文字不算**。
  // source 是模型对代码位置的指认，用户能点开原文核对，不是"空口"；
  // 而只有 text 的一句话是无法核对的断言，继续不认。
  const counterHit = (v.counter || []).some(x => x && ((x.cmd || x.output) || (x.source && /:\d+/.test(x.source))));
  const premiseOpen = (v.premises || []).some(p => p && p.verified === false);
  const supportPresent = (v.support || []).length > 0;
  const noEvidence = !(v.counter || []).length && !supportPresent && !(v.facts || []).length;
  const nextLower = (sev) => SEV_ORDER[Math.min(SEV_ORDER.length - 1, SEV_ORDER.indexOf(sev) + 1)];

  let status = 'confirmed', final = base, rule = 'R4', effect = 'keep', detail = '';
  if (counterHit) {
    rule = 'R1-COUNTER-HIT';
    // 标准复核结论为「非问题」：agent 明确 refuted，或历史/降级调用里没有明确反对且没有支持证据。
    const nonIssue = declaredStatus === 'refuted' || !declaredStatus ||
      (declaredStatus === 'need_confirm' && v.modelClaimedRefuted === true && !supportPresent);
    if (nonIssue) {
      status = 'refuted';
      final = nextLower(base);
      effect = 'non_issue';
      detail = '明确反例证明原结论不成立：判为非问题（人工复核直接驳回，自动复核过滤）';
    } else {
      status = declaredStatus; // confirmed 或带支持证据的 need_confirm
      if (suggested) {
        // 只降不升：复核方建议比当前有效等级更严重时忽略，保持当前等级。
        final = SEV_ORDER.indexOf(suggested) >= SEV_ORDER.indexOf(base) ? suggested : base;
      } else {
        final = nextLower(base);
      }
      if (final === base) {
        effect = 'keep';
        detail = '反例证据命中：按复核结论重新定级，维持当前有效等级 ' + base;
      } else {
        const step = SEV_ORDER.indexOf(final) - SEV_ORDER.indexOf(base);
        effect = step === 1 ? 'downgrade_one' : 'downgraded';
        detail = '反例证据命中：按复核结论从当前有效等级 ' + base + ' 重新定级为 ' + final;
      }
    }
    if (premiseOpen && final === 'blocker') {
      final = 'major';
      effect = effect === 'non_issue' ? effect : 'cap_at_major';
      detail += '；另有未验证前提，最高只给 major';
    }
  } else if (premiseOpen) {
    // 前提没验证：不许给 blocker
    final = base === 'blocker' ? 'major' : base;
    status = 'need_confirm'; rule = 'R2-PREMISE-UNVERIFIED';
    effect = final === base ? 'keep' : 'cap_at_major';
  } else if (noEvidence) {
    status = 'unverified'; final = base; rule = 'R3-NO-EVIDENCE';
  }
  // v2.27：定级**决策记录**（用户要「为啥当前这个等级、定级依据是啥」）。
  // 刻意不做「严重度 × 证据强度」评分矩阵 —— 证据条数不等于证据质量，
  // 一条关键反例比十条支持更重要，把它数值化只会产生伪精确。
  // 这里只记录：原判等级、本轮起始有效等级 → 最终等级、命中哪条规则、规则效果。
  const decision = effect === 'non_issue'
    ? 'non_issue'
    : (final === base ? (effect === 'cap_at_major' ? 'capped' : 'keep') : 'downgraded');
  const severityDecision = {
    original: declared,
    base,
    final,
    decision,
    reasons: []
  };
  if (rule === 'R1-COUNTER-HIT') {
    severityDecision.reasons.push({ rule, effect, detail });
  } else if (rule === 'R2-PREMISE-UNVERIFIED') {
    const open = (v.premises || []).filter(p => p && p.verified === false);
    severityDecision.reasons.push({
      rule, effect, premise: open[0] ? open[0].text : '', state: 'unverified',
      detail: '有前提未验证（' + (open[0] ? open[0].text : '见前提清单') + '）' + (effect === 'cap_at_major' ? '，因此最高只给 major' : '')
    });
  } else if (rule === 'R3-NO-EVIDENCE') {
    severityDecision.reasons.push({ rule, effect: 'keep', detail: '双向证据都为空，结论未经验证（等级未调整不等于已证实）' });
  } else {
    severityDecision.reasons.push({ rule, effect: 'keep', detail: '有支持证据且无反例、无未验证前提，维持当前有效等级' });
  }
  return { status, originalSeverity: declared, finalSeverity: final, rule, severityDecision };
}

// 单条验证：调 finder 取证 → 规范化 → 规则判定（可选再交给 judge 复核）
// 返回的对象直接挂到 finding.verification 上，UI 照它渲染。
//
// v2.27「审查时间线」：整个过程**逐步留痕**，只追加不修改。
// 用户要能按时间看：这一步做了什么、输入输出是什么、结论是什么、报错了原件是什么。
async function verifyOne(deps, finding, ctx, opts) {
  const d = deps || {};
  const o = opts || {};
  const started = Date.now();
  const realTool = o.realToolExecution === true;
  // v2.28：`realToolExecution` **缺省**时的语义要谨慎。
  // 显式 false = 调用方明确告知「本次没有工具能力」→ 清空模型自述命令（防伪证据）。
  // 缺省 = 老调用点（单测 / 直调 verifyOne），它们按"有工具"构造证据；
  //   若按 false 处理会把证据清空、让 R1 规则失效（c12 实测踩到）。
  // 决定数据是否可信的是调用方（api.js 已显式传 usedAgent），这里不替它猜。
  const keepEvidence = o.realToolExecution !== false;
  // 时间线只追加：所有步骤都往这里 push，谁也不回头改前面的条目
  const timeline = [];
  const say = (step) => {
    timeline.push(Object.assign({ at: new Date().toISOString(), ok: true }, step));
    return timeline[timeline.length - 1];
  };
  const base = {
    verifier: { type: 'model', name: '' },
    originalSeverity: String(finding.severity || ''),
    // 复核失败/解析失败时不能把之前已经降下来的有效等级“重置”回原判。
    finalSeverity: effectiveSeverityOf(finding) || String(finding.severity || ''),
    status: 'unverified',
    verifiedAt: new Date().toISOString(),
    degraded: o.degraded || null,
    timeline
  };
  // 降级必须先说：它决定了后面所有证据的可信度
  const recordFallback = degraded => {
    base.degraded = degraded;
    say({
      phase: 'fallback', actor: 'platform', ok: true,
      action: degraded.action || ('复核方降级：' + String(degraded.from || 'agent') + ' 不可用 → 改用' + String(degraded.to || 'model') + '直连'),
      output: '本次未做仓库取证，只能给逻辑审阅意见',
      error: String(degraded.why || '')
    });
  };
  if (o.degraded) recordFallback(o.degraded);
  let verdict = null;
  // v2.28：**留原文**。用户要求「模型质疑的提问原文、复核提示词、agent 返回了什么、
  // agent 内部执行了哪些动作」都要能看到 —— 只留一句结论等于过程不可复核。
  // 正文可能很长，落盘会撑爆产物，因此截断（够复核用，不追求全文归档）。
  const PROMPT_KEEP = 4000;    // 提示词留 4000 字
  const ANSWER_KEEP = 4000;    // 返回原文留 4000 字
  let lastPrompt = '';
  let lastAnswer = '';
  let lastTrace = null;
  let lastToolTrace = null;
  try {
    const sys = buildVerifySystem(realTool);
    const prompt = buildChallengePrompt(finding, ctx);
    const fullPrompt = sys + '\n\n' + prompt;
    lastPrompt = fullPrompt;
    const t1 = Date.now();
    const raw = await d.finder(fullPrompt, { signal: o.signal, recordFallback });
    const msCall = Date.now() - t1;
    // finder 可以回传 { answer, trace } 形式（agent 路径会带内部动作），也可以只回字符串
    lastAnswer = String((raw && typeof raw === 'object' ? (raw.answer || '') : raw) || '');
    // 显式 via 决定来源；只有旧的无 via 调用沿用传入的证据契约。
    const via = raw && raw.via;
    const actuallyTooled = via === 'agent';
    const viaTool = via == null ? keepEvidence : actuallyTooled;
    if (actuallyTooled) base.verifier = { type: 'agent', name: d.verifierName || '' };
    if (viaTool && Array.isArray(raw && raw.trace)) lastTrace = raw.trace;
    if (viaTool && Array.isArray(raw && raw.toolTrace)) lastToolTrace = raw.toolTrace;
    if (raw && raw.prompt) lastPrompt = raw.prompt;
    const parsed = extractJson(lastAnswer);
    verdict = normalizeVerdict(parsed, { realToolExecution: viaTool });
    if (!verdict) {
      say({
        phase: 'error', actor: actuallyTooled ? 'verifier-agent' : 'verifier-model', ok: false, ms: msCall,
        action: '询问复核方（' + (actuallyTooled ? '本地 agent' : '模型直连') + '）',
        prompt: str(lastPrompt, PROMPT_KEEP),
        answer: str(lastAnswer, ANSWER_KEEP),
        trace: lastTrace,
        toolTrace: lastToolTrace,
        error: '输出不是合法 JSON，无法解析',
        output: str(lastAnswer, 300),
        verdict: 'failed'
      });
      return Object.assign(base, {
        status: 'unverified',
        rule: 'R0-PARSE-FAIL',
        error: '复核方输出不是合法 JSON（已忽略，结论保持原级别）',
        counterSearch: { state: 'not_attempted', why: '复核方输出无法解析', queries: [] },
        supportSearch: { state: 'not_attempted', why: '复核方输出无法解析', queries: [] },
        ms: Date.now() - started
      });
    }

    say({
      phase: 'challenge', actor: actuallyTooled ? 'verifier-agent' : 'verifier-model', ok: true, ms: msCall,
      action: '询问复核方（' + (actuallyTooled ? '本地 agent，可读仓库' : '模型直连，不可读仓库') + '）',
      input: '被质疑问题：' + str(finding.title, 80),
      // 三样原文：发出去的提示词、收回来的回复、agent 内部动作
      prompt: str(lastPrompt, PROMPT_KEEP),
      answer: str(lastAnswer, ANSWER_KEEP),
      trace: lastTrace,
      toolTrace: lastToolTrace,
      output: '结论 ' + verdict.status + (verdict.note ? '：' + verdict.note : ''),
      verdict: verdict.status
    });
  } catch (e) {
    const msg = String((e && e.message) || e).slice(0, 300);
    say({
      phase: 'error', actor: realTool && !base.degraded ? 'verifier-agent' : 'verifier-model', ok: false,
      action: '询问复核方',
      prompt: str(lastPrompt, PROMPT_KEEP),
      answer: str(lastAnswer, ANSWER_KEEP),
      trace: lastTrace,
      toolTrace: lastToolTrace,
      error: msg, verdict: 'failed'
    });
    return Object.assign(base, {
      status: 'unverified',
      rule: 'R0-FINDER-ERROR',
      error: msg,
      counterSearch: { state: 'tool_error', why: '复核方调用失败：' + msg, queries: [] },
      supportSearch: { state: 'tool_error', why: '复核方调用失败：' + msg, queries: [] },
      ms: Date.now() - started
    });
  }

  const judged = judgeByRule(finding, verdict);
  const baseSev = (judged.severityDecision && judged.severityDecision.base) || judged.originalSeverity;
  say({
    phase: 'rule', actor: 'rule-engine', ok: true,
    action: '平台规则判定',
    input: '当前有效等级 ' + baseSev + (baseSev !== judged.originalSeverity ? '（原判 ' + judged.originalSeverity + '）' : '') +
      '；反例 ' + (verdict.counter || []).length +
      ' 条、支持 ' + (verdict.support || []).length + ' 条、未验证前提 ' +
      (verdict.premises || []).filter(p => p && p.verified === false).length + ' 条',
    output: baseSev + ' → ' + judged.finalSeverity + '（命中 ' + judged.rule + '）',
    verdict: judged.rule
  });
  // 归一化结果如实记一笔：六态是这轮的关键产物，用户要能看到「为什么这里是(无)」
  say({
    phase: 'normalize', actor: 'platform', ok: true,
    action: '汇总反例/支持搜索状态',
    output: '反例搜索：' + verdict.counterSearch.state +
      (verdict.counterSearch.why ? '（' + verdict.counterSearch.why + '）' : '') +
      '；复现证据：' + verdict.supportSearch.state +
      (verdict.supportSearch.why ? '（' + verdict.supportSearch.why + '）' : ''),
    verdict: verdict.counterSearch.state + '/' + verdict.supportSearch.state
  });

  // 可选：judge 复核（模型/agent）。它只能**维持或降级**，不能凭空升回 blocker ——
  // 避免"仲裁者一句我觉得很严重"把规则已经降下来的又提回去。
  if (typeof d.judge === 'function') {
    const t2 = Date.now();
    try {
      const j = await d.judge({ finding, verdict, judged });
      const msJ = Date.now() - t2;
      const jSev = validSeverity(j && j.finalSeverity);
      if (j && jSev && SEV_ORDER.indexOf(jSev) >= SEV_ORDER.indexOf(judged.finalSeverity)) {
        const before = judged.finalSeverity;
        judged.finalSeverity = jSev;
        if (j.status) judged.status = j.status;
        judged.rule = 'JUDGE-' + String(j.reason || 'model').slice(0, 40);
        if (judged.severityDecision) {
          judged.severityDecision.final = judged.finalSeverity;
          if (judged.status === 'refuted') judged.severityDecision.decision = 'non_issue';
          else if (judged.finalSeverity !== judged.severityDecision.base) judged.severityDecision.decision = 'downgraded';
          judged.severityDecision.reasons = (judged.severityDecision.reasons || []).concat([{
            rule: judged.rule,
            effect: judged.status === 'refuted' ? 'non_issue' : (judged.finalSeverity === judged.severityDecision.base ? 'keep' : 'downgraded'),
            detail: '仲裁者复核：' + before + ' → ' + judged.finalSeverity + '（' + String(j.reason || '模型判断').slice(0, 40) + '）'
          }]);
        }
        say({
          phase: 'arbitrate', actor: 'judge-model', ok: true, ms: msJ,
          action: '仲裁者复核', output: before + ' → ' + judged.finalSeverity + '（' + (j.reason || '模型判断') + '）',
          verdict: j.status || ''
        });
      } else {
        say({
          phase: 'arbitrate', actor: 'judge-model', ok: true, ms: msJ,
          action: '仲裁者复核', output: '维持规则判定（' + judged.finalSeverity + '）', verdict: 'kept'
        });
      }
    } catch (e) {
      say({
        phase: 'error', actor: 'judge-model', ok: false, ms: Date.now() - t2,
        action: '仲裁者复核', error: String((e && e.message) || e).slice(0, 300), verdict: 'failed'
      });
      /* silent-ok: 仲裁失败保留规则判定，不因仲裁故障丢结果（已记入时间线） */
    }
  }

  return Object.assign(base, verdict, judged, {
    judgedBy: typeof d.judge === 'function' ? { type: d.judgeType || 'model', name: d.judgeName || '' } : { type: 'rule', name: 'rule' },
    // v2.28：落盘前按体积预算裁剪（用户选「落盘 + 设上限」）
    timeline: trimTimeline(timeline, o.timelineBudget || d.timelineBudget),
    ms: Date.now() - started
  });
}

module.exports = {
  VERIFY_SYSTEM, buildVerifySystem, buildChallengePrompt, normalizeVerdict,
  resolveSearchState, judgeByRule, verifyOne, extractJson, SEV_ORDER, SEARCH_STATES,
  validSeverity, effectiveSeverityOf,
  trimTimeline, timelineBytes, TIMELINE_BUDGET_BYTES
};
