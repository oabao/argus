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

// 在复核者的系统提示词后面补一段「本次对象不同」的口径差异，其余规则（禁编造、要命令与输出）完全复用。
const PICK_SYSTEM = verify.VERIFY_SYSTEM + '\n\n' +
  '【本次的复核对象不同】你要复核的不是"一条评审发现"，而是一段**代码改动说明**' +
  '（通常是"改动逻辑 / 为什么这样改 / 影响面 / 风险点"四段）。' +
  '请先把这段说明拆成若干条「事实性断言」（例如：调用了某函数、删掉了某个分支、该字段没有别处写入、' +
  '这是唯一注册点），再逐条做双向举证：能证实某条断言的证据放 support，能推翻某条断言的证据放 counter。' +
  '说明里若只是一句主观判断（"这样更清晰"）而没有可核查的事实，就不要为它编造证据。' +
  '输出字段与之前完全一致（status / note / facts / premises / counter / support / commands），只输出 JSON。';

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
  PICK_SYSTEM, VERIFY_OUT_PER_CANDIDATE,
  buildPickPrompt, scoreCandidate, pickBest, estimateVerifyCost
};
