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

const VERIFY_SYSTEM =
  '你是一名**独立的复核者**，职责是判断别人报的代码问题是否成立。你没有见过原判断者的推理过程，' +
  '也不需要维护它的结论：你的唯一标准是证据。\n' +
  '【取证范围】你可以读取仓库里的任意文件，包括本次没有改动、以及被「跳过目录/跳过非代码」过滤掉的文件' +
  '（过滤只用于少生成说明，不限制你能看什么）。改动只是入口，不是检查范围。\n' +
  '【双向举证，缺一不可】\n' +
  'A. 反例（counter）：能推翻这条结论的证据。特别地，如果原结论是「缺失 / 没有 / 不一致 / 未注册 / 没被清理」，' +
  '你必须先在仓库里搜索「别处是否已经做了这件事」（同目录同前缀的迁移、兄弟模块、配置默认值、路由权限表）；' +
  '找到就写进 counter，并给出可执行的命令与输出片段。\n' +
  'B. 支持（support）：能证实这条结论的证据，同样要给命令与输出。\n' +
  '【前提清单】列出这条结论文本之外必须成立的事实（例如「该迁移会单独执行」「后续迁移不会补列」），' +
  '逐条标 verified=true/false，并写你怎么验证的（命令或文件:行号）。\n' +
  '【禁止】不许编造文件、行号、命令输出；没有证据就写空数组，并把 status 写成 need_confirm。\n' +
  '【输出】严格 JSON，不要 markdown 围栏，不要多余文字：\n' +
  '{"status":"confirmed|refuted|need_confirm","note":"一句话结论（≤80字）",' +
  '"facts":[{"text":"...","source":"路径:行号"}],' +
  '"premises":[{"text":"...","verified":true,"how":"grep ..."}],' +
  '"counter":[{"text":"...","source":"路径:行号","cmd":"...","output":"..."}],' +
  '"support":[{"text":"...","source":"路径:行号","cmd":"...","output":"..."}],' +
  '"commands":[{"cmd":"...","ok":true,"output":"..."}]}';

// 只给质疑方「够用且中立」的上下文：文件路径 + 该文件改动 + 这条发现的原文。
// 刻意不含：原判断的推理链、其它发现的结论、历史对话。
function buildChallengePrompt(finding, ctx) {
  const c = ctx || {};
  const lines = [];
  lines.push('【被质疑的问题】');
  lines.push('标题：' + String(finding.title || ''));
  lines.push('严重度：' + String(finding.severity || '') + '　类别：' + String(finding.category || ''));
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

// 把模型输出规范成稳定的 verification 结构（字段齐全，便于 UI 直接渲染）
function normalizeVerdict(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const status = ['confirmed', 'refuted', 'need_confirm'].includes(String(raw.status)) ? String(raw.status) : 'need_confirm';
  const mapEv = (list) => arr(list, 8).map(x => ({
    text: str(x.text, 300),
    source: str(x.source, 200),
    cmd: str(x.cmd, 300),
    output: str(x.output, 1200)
  })).filter(x => x.text || x.source);
  return {
    status,
    note: str(raw.note, 200),
    facts: arr(raw.facts, 10).map(x => ({ text: str(x.text, 300), source: str(x.source, 200) })).filter(x => x.text),
    premises: arr(raw.premises, 10).map(x => ({ text: str(x.text, 300), verified: !!x.verified, how: str(x.how, 200) })).filter(x => x.text),
    counter: mapEv(raw.counter),
    support: mapEv(raw.support),
    commands: arr(raw.commands, 12).map(x => ({ cmd: str(x.cmd, 300), ok: x.ok !== false, output: str(x.output, 1200) })).filter(x => x.cmd)
  };
}

const SEV_ORDER = ['blocker', 'major', 'minor', 'info'];

// 纯规则判定：确定性、可单测、不花钱。
// 规则优先于模型——这保证「同一份证据两次判定结果一致」。
//
//   R1 反例命中（counter 里至少一条带 cmd 输出）         → refuted，降一档
//   R2 存在未验证前提                                    → need_confirm，上限 major
//   R3 证据不足（双向都空）                              → unverified，不改级别
//   R4 其它                                             → confirmed，保持原级别
function judgeByRule(finding, verdict) {
  const orig = SEV_ORDER.includes(String(finding.severity)) ? String(finding.severity) : 'minor';
  const v = verdict || {};
  const counterHit = (v.counter || []).some(x => x && (x.cmd || x.output));
  const premiseOpen = (v.premises || []).some(p => p && p.verified === false);
  const noEvidence = !(v.counter || []).length && !(v.support || []).length && !(v.facts || []).length;

  let status = 'confirmed', final = orig, rule = 'R4';
  if (counterHit) {
    // 命中反例：降一档（blocker→major、major→minor、minor→info、info 保持）
    const i = SEV_ORDER.indexOf(orig);
    final = SEV_ORDER[Math.min(SEV_ORDER.length - 1, i + 1)];
    status = 'refuted'; rule = 'R1-COUNTER-HIT';
  } else if (premiseOpen) {
    // 前提没验证：不许给 blocker
    final = orig === 'blocker' ? 'major' : orig;
    status = 'need_confirm'; rule = 'R2-PREMISE-UNVERIFIED';
  } else if (noEvidence) {
    status = 'unverified'; final = orig; rule = 'R3-NO-EVIDENCE';
  }
  return { status, originalSeverity: orig, finalSeverity: final, rule };
}

// 单条验证：调 finder 取证 → 规范化 → 规则判定（可选再交给 judge 复核）
// 返回的对象直接挂到 finding.verification 上，UI 照它渲染。
async function verifyOne(deps, finding, ctx, opts) {
  const d = deps || {};
  const o = opts || {};
  const started = Date.now();
  const base = {
    verifier: { type: d.verifierType || 'model', name: d.verifierName || '' },
    originalSeverity: String(finding.severity || ''),
    finalSeverity: String(finding.severity || ''),
    status: 'unverified',
    verifiedAt: new Date().toISOString()
  };
  let verdict = null;
  try {
    const prompt = buildChallengePrompt(finding, ctx);
    const raw = await d.finder(VERIFY_SYSTEM + '\n\n' + prompt, { signal: o.signal });
    verdict = normalizeVerdict(extractJson(raw));
    if (!verdict) {
      return Object.assign(base, {
        status: 'unverified',
        rule: 'R0-PARSE-FAIL',
        error: '复核方输出不是合法 JSON（已忽略，结论保持原级别）',
        ms: Date.now() - started
      });
    }
  } catch (e) {
    return Object.assign(base, {
      status: 'unverified',
      rule: 'R0-FINDER-ERROR',
      error: String((e && e.message) || e).slice(0, 300),
      ms: Date.now() - started
    });
  }

  const judged = judgeByRule(finding, verdict);
  // 可选：judge 复核（模型/agent）。它只能**维持或降级**，不能凭空升回 blocker ——
  // 避免"仲裁者一句我觉得很严重"把规则已经降下来的又提回去。
  if (typeof d.judge === 'function') {
    try {
      const j = await d.judge({ finding, verdict, judged });
      if (j && j.finalSeverity && SEV_ORDER.indexOf(j.finalSeverity) >= SEV_ORDER.indexOf(judged.finalSeverity)) {
        judged.finalSeverity = j.finalSeverity;
        if (j.status) judged.status = j.status;
        judged.rule = 'JUDGE-' + String(j.reason || 'model').slice(0, 40);
      }
    } catch (e) { /* silent-ok: 仲裁失败保留规则判定，不因仲裁故障丢结果 */ }
  }

  return Object.assign(base, verdict, judged, {
    judgedBy: typeof d.judge === 'function' ? { type: d.judgeType || 'model', name: d.judgeName || '' } : { type: 'rule', name: 'rule' },
    ms: Date.now() - started
  });
}

module.exports = { VERIFY_SYSTEM, buildChallengePrompt, normalizeVerdict, judgeByRule, verifyOne, extractJson, SEV_ORDER };
