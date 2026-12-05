// engine/explainpick.js —— 「多生成器择优」的打分器（说明侧）
//
// 背景：说明可以一次勾多个生成器（模型/本地 agent）对**同一处改动**各写一份文案，
// 然后按「谁更接近代码事实」择优，而不是按「谁写得更长/更漂亮」——
// 后者会稳定地奖励话多但没根据的回答，那正是我们要避免的。
//
// 打分机制：复用 engine/verify.js 已用于 AI 检查的「双向举证」内核
//   verify.VERIFY_SYSTEM       —— 复核者的角色设定（反例必须给命令与输出、禁止编造）
//   verify.extractJson         —— 从回答里抽 JSON（容忍围栏与前后杂话）
//   verify.normalizeVerdict    —— 归一成 {status, facts, premises, counter, support, commands}
// 本模块只补两件事：
//   1. 把「一段改动说明」改写成复核方吃得下的提问（说明是断言集合，不是"评审发现"）；
//   2. 把归一后的证据折算成分数：**score = support 条数 − counter 条数**（同分按生成器顺序取先）。
// 这样同一份候选在同样证据下得分恒定（确定性），也不会因为文案长短而偏袒。
'use strict';
const verify = require('./verify');
const { PRICE } = require('./cost');

// v2.25（契约 §1.2 / §3.2）：**不再复用 verify.VERIFY_SYSTEM**。
// 原来直接拼 verify.VERIFY_SYSTEM，而那段提示词写着「你可以读取仓库里的任意文件」——
// 但说明择优的 finder 是 llm.llmChat（纯模型，没有任何工具）。两者一矛盾，
// 模型就会**编造命令与输出**（真实事故：它输出了 `cmd: "go test ./..."` 和一段假的
// `undefined: Type / FAIL` 输出，而本平台根本不编译不执行）。
// 现在改成只做它真能做的事：检查「这段说明是否被它自己给的文字/证据支撑」。
const PICK_SYSTEM =
  '你是一名**文本审查者**，审查对象是一段「代码改动说明」（通常是五段：' +
  '一句话结论 / 改动逻辑 / 为什么这样改 / 影响面 / 风险点，末尾可能带一个结构化证据块）。\n' +
  '【你的能力边界（必须遵守）】**你没有读取仓库的能力，也没有执行命令的能力。**' +
  '你看不到任何文件，跑不了任何命令。因此：\n' +
  '· 禁止生成任何命令、命令输出、文件内容、行号证据；\n' +
  '· 禁止写"我检查了仓库""我运行了测试"这类你没做过的事；\n' +
  '· 证据只能引用**说明正文里已经出现的内容**（它自己写了什么），不能引用你想象的文件。\n' +
  '【你只判断一件事】这段说明的论断，是否被它**自己给出**的依据支撑。具体检查：\n' +
  '1. 有事实性断言（"不影响编译""没有其他调用方""这是唯一注册点"），但没有任何依据 → 不成立；\n' +
  '2. 给了依据，但依据只支持局部结论，却被扩写成全局结论 → 不成立；\n' +
  '3. 前后自相矛盾（例如说"未导出因此不影响下游"，同时又说"调用方在另一个模块"）→ 不成立；\n' +
  '4. 把推测（"可能""应该是"）写成确定结论 → 不成立；\n' +
  '5. 只复述代码语法，没有说明行为变化 → 可读性差（不算事实错误）。\n' +
  '【重要】你判断的是「表达与自洽」，不是「仓库里到底有没有这件事」。' +
  '若你觉得某个事实可疑但说明本身写得自洽，**不要**把它算成反例 —— 那是 agent 的职责。\n' +
  '输出严格 JSON，不要 markdown 围栏，不要多余文字：\n' +
  '{"status":"confirmed|need_confirm|refuted","note":"一句话结论（≤80字）",' +
  '"facts":[{"text":"...","source":"说明正文里的出处或空"}],' +
  '"premises":[{"text":"...","verified":true,"how":"（无工具：只能写『由说明正文可推出』或『无法判断』）"}],' +
  '"counter":[{"text":"...","source":"说明正文里的哪句话"}],' +
  '"support":[{"text":"...","source":"说明正文里的哪句话"}],' +
  '"commands":[]}';

// 每次候选核查的输出 token 量级（一句话结论 + 若干证据），用于成本估算
const VERIFY_OUT_PER_CANDIDATE = 400;

// 一次候选核查的提问：说明原文 + 该处改动的原文（复核方只信证据，但需要知道"改了什么"）
function buildPickPrompt(c) {
  const cand = c || {};
  const lines = [];
  lines.push('【被检验的说明】');
  lines.push('文件：' + String(cand.file || ''));
  if (cand.lines) lines.push('位置：约第 ' + cand.lines + ' 行');
  lines.push('说明原文：\n' + String(cand.body || '').slice(0, 3000));
  if (cand.diffText) {
    lines.push('\n【该处改动的原文（仅作入口，不代表检查范围）】');
    lines.push('```diff\n' + String(cand.diffText).slice(0, 4000) + '\n```');
  }
  if (cand.repo) lines.push('\n【仓库根目录】' + cand.repo);
  lines.push('\n请按系统提示把这段说明拆成事实性断言并双向举证，只输出 JSON。');
  return lines.join('\n');
}

// 单份候选打分 → {ok, score, support, counter, note, error}
// finder: async (prompt) => string（由调用方决定用哪个模型/agent 当核查方）
async function scoreCandidate(finder, cand) {
  const started = Date.now();
  try {
    const raw = await finder(PICK_SYSTEM + '\n\n' + buildPickPrompt(cand));
    const verdict = verify.normalizeVerdict(verify.extractJson(raw));
    if (!verdict) {
      // 核查方输出不合法 → 记 0 分而不是"猜一个分数"：同分会在 pickBest 里按生成器顺序取先，
      // 也就是退回「第一个生成器」的老行为，绝不因为解析失败就偏袒某一方。
      return { ok: false, score: 0, support: 0, counter: 0, error: '核查方输出不是合法 JSON', ms: Date.now() - started };
    }
    return {
      ok: true,
      score: verdict.support.length - verdict.counter.length,
      support: verdict.support.length,
      counter: verdict.counter.length,
      status: verdict.status,
      note: verdict.note,
      ms: Date.now() - started
    };
  } catch (e) {
    return {
      ok: false, score: 0, support: 0, counter: 0,
      error: String((e && e.message) || e).slice(0, 200), ms: Date.now() - started
    };
  }
}

// 从 [{id, score}] 里挑最高分；同分取先（生成器顺序 = 用户在设置里的顺序）
function pickBest(scores) {
  const list = Array.isArray(scores) ? scores : [];
  if (!list.length) return null;
  let best = list[0];
  for (const s of list) {
    if (!s) continue;
    if (Number(s.score) > Number(best.score)) best = s;
  }
  return best;
}

// ============ v2.25（契约 §3.4）：硬门槛优先，不靠分数 ============
// 原来直接用 `support - counter` 挑最高分，有两个硬伤（真实事故已暴露）：
//   ① 断言不等权：「新增了一个私有结构体」是局部事实，「不影响编译」是全局结论，
//      现在被当成同等分量计数；
//   ② 一条错误断言等于整篇归零，而「什么都不说、只说不知道」的那份反而安全 ——
//      方向是反的：**写得越具体越容易被扣分**。
// 新口径：先用平台能判死的硬门槛过滤，再比较证据覆盖与可读性。
//   · refuted（被推翻）不是"0 分"，是**硬门槛不通过**：有明确错误，不能当最终说明；
//   · 但也不是一票否决整批 —— 若所有候选都被 refuted，取"错误最少"的那份并如实标注，
//     而不是随便挑一份装作没问题（诚实优先于好看）。
const HARD_GATE_WHY = {
  badjson: '审查方输出不是合法 JSON（无法判断）',
  refuted: '存在被推翻的断言',
  nocountercheck: '有结论性断言但没有任何依据',
  // v2.27（规范 2.4 硬门槛①③④ / 契约第四章）：平台确定性校验不过关的候选，连比分数都不比。
  platform: '平台证据校验未通过'
};

// 单份候选是否过硬门槛 → { pass, why }
// v2.27：新增**平台校验**这一关（确定性，最优先）。evGate 由 explainer 用 engine/evidenceCheck
// 算好后随分数一起传下来；没传（老装配 / 单测）时忽略，行为与 v2.25 逐字相同。
function gateOf(r) {
  const x = r || {};
  if (x.evGate && x.evGate.pass === false) {
    return { pass: false, why: HARD_GATE_WHY.platform + '：' + (x.evGate.why || '证据不合规') };
  }
  if (!x.ok) return { pass: false, why: HARD_GATE_WHY.badjson };
  if (String(x.status) === 'refuted') return { pass: false, why: HARD_GATE_WHY.refuted };
  // 一条支持证据都没有，却也没被判 need_confirm —— 说明是空转，不能算"合格"
  if (!x.support && !x.counter && String(x.status) !== 'need_confirm') {
    return { pass: false, why: HARD_GATE_WHY.nocountercheck };
  }
  // need_confirm = 审查方也不确定：不淘汰，但降级（下面用 rank 区分）
  return { pass: true, why: '' };
}

// 排序键：先过硬门槛，再比证据覆盖，最后比可读性（counter 扣分）
// 返回新数组（每项加 gate 与 rank），不修改入参
const CERT_RANK = { confirmed: 2, inferred: 1, unknown: 0 };
function rankCandidates(scores) {
  const list = Array.isArray(scores) ? scores : [];
  return list.filter(Boolean).map(s => {
    const gate = gateOf(s);
    return Object.assign({}, s, { gate });
  }).sort((a, b) => {
    // ① 过硬门槛的永远排在被淘汰的前面
    if (a.gate.pass !== b.gate.pass) return a.gate.pass ? -1 : 1;
    // ② 证据覆盖率高的优先
    const ac = Number(a.support) || 0, bc = Number(b.support) || 0;
    if (ac !== bc) return bc - ac;
    // ②b v2.27（规范 §2.4 第二步）：certainty 更硬的优先（confirmed > inferred > unknown）。
    // 它衡量的是「证据覆盖到哪一层」，不是文案水平；两侧都没这个字段时全为 0，
    // 排序结果与 v2.25 逐字相同（老装配不受影响）。
    const ar = CERT_RANK[String(a.evCertainty || '')] || 0;
    const br = CERT_RANK[String(b.evCertainty || '')] || 0;
    if (ar !== br) return br - ar;
    // ③ 被推翻少的优先
    const ax = Number(a.counter) || 0, bx = Number(b.counter) || 0;
    if (ax !== bx) return ax - bx;
    // ④ 同分取先生成器（保持既有确定性口径）
    return 0;
  });
}

// 从排序结果里取最优，并如实告诉调用方「这份是不是真的合格」
// status: 'ok'（过硬门槛且唯一最优）| 'degraded'（全部不过门槛，取错误最少的）
function pickByGate(scores) {
  const ranked = rankCandidates(scores);
  if (!ranked.length) return null;
  const top = ranked[0];
  return Object.assign({}, top, {
    gatePassed: !!top.gate.pass,
    picked: top.id,
    rejected: ranked.slice(1).map(s => ({ id: s.id, why: (s.gate && s.gate.why) || '分数较低' }))
  });
}

// 核查开销估算：每份候选一次，输入 ≈ 一次生成的输入量级（同一处 diff + 说明 + 系统提示），
// 输出 ≈ VERIFY_OUT_PER_CANDIDATE。与执行侧同口径（explainer 与 /api/estimate 都调这里）。
function estimateVerifyCost(est, gens) {
  const n = Number(gens) || 0;
  if (n < 2) return 0;
  const base = est || {};
  const inTok = Math.round((Number(base.totalIn) || 0) * n);
  const outTok = Math.round((Number(base.totalHunks) || 0) * n * VERIFY_OUT_PER_CANDIDATE);
  return +(inTok / 1e6 * PRICE.inPerM + outTok / 1e6 * PRICE.outPerM).toFixed(2);
}

module.exports = {
  PICK_SYSTEM, VERIFY_OUT_PER_CANDIDATE, HARD_GATE_WHY,
  buildPickPrompt, scoreCandidate, pickBest, estimateVerifyCost,
  // v2.25（契约 §3.4）：硬门槛优先的择优入口
  gateOf, rankCandidates, pickByGate
};
