// engine/critic.js —— v2.9.5：审稿人（Critic）—— 检查 AI 生成的说明是否「人能看懂、不偷懒」
// 与 detector（找代码问题）不同：它只评判**说明文本本身**：
// 机械复述、空话套话、指代不明、术语未解释、漏掉为什么/影响/风险、缺少可核对的事实。
// 输出结构化意见（issues/questions/改写建议），供人工决定是否追问或重写。
'use strict';
const { extractJson } = require('./detector');
const { mergeSave } = require('./explainer');

const CRITIC_SYSTEM = [
  '你是代码评审说明的**审稿人**。给你一处代码改动和一份 AI 写的说明，判断这份说明是否真的**对人有用**。',
  '你不评价代码好坏，只评判说明文本本身，重点抓四类问题：',
  '1. mechanical 机械复述：把 diff 翻译成自然语言（"把 A 改成 B"），没有解释为什么改、影响谁、有什么风险；',
  '2. vague 空话套话：只有"优化逻辑""提升健壮性"这类无法核对的判断；',
  '3. ambiguous 歧义：指代不明（"这个方法""相关逻辑"到底指谁）、前后矛盾、术语/缩写未解释；',
  '4. missing 遗漏：缺少改动意图、影响面（调用方/下游）或风险点中至少一项关键信息。',
  '还有一类：unsupported —— 说明里的事实（函数行为、调用关系）在 diff 中找不到依据，属于臆测。',
  '要求：',
  '- 每条 issue 必须**具体**：引用说明里的原句或指出缺了什么，不要泛泛而谈；',
  '- questions 是「读者看完仍不清楚、必须追问作者」的问题，最多 5 条，写成可直接提问的句子；',
  '- rewriteHint 给作者**可执行的改写方向**（补哪一段、拆哪句、换成什么表述），不要替作者写整篇；',
  '- 说明已经清晰、具体、无歧义时：score=5，issues 与 questions 为空数组。**不要为凑数挑刺**。',
  '只输出一个 JSON 对象，不要任何多余文字：',
  '{"score":1-5,"issues":[{"kind":"mechanical|vague|ambiguous|missing|unsupported","detail":"…"}],' +
  '"questions":["…"],"rewriteHint":"…"}'
].join('\n');

function buildAsk({ file, header, diffText, body }) {
  return [
    `文件：${file || ''}`,
    header ? `位置：${header}` : '',
    '【代码改动】',
    String(diffText || '').slice(0, 6000),
    '',
    '【AI 写的说明】',
    String(body || '').slice(0, 6000),
    '',
    '请按 rubric 审稿，只输出 JSON。'
  ].filter(x => x !== '').join('\n');
}

function clampResult(p) {
  const score = Math.max(1, Math.min(5, Math.round(Number(p && p.score) || 3)));
  const issues = Array.isArray(p && p.issues) ? p.issues.slice(0, 6).map(x => ({
    kind: ['mechanical', 'vague', 'ambiguous', 'missing', 'unsupported', 'other'].includes(String(x && x.kind)) ? String(x.kind) : 'other',
    detail: String((x && x.detail) || '').slice(0, 300)
  })).filter(x => x.detail) : [];
  const questions = Array.isArray(p && p.questions) ? p.questions.slice(0, 5).map(q => String(q).slice(0, 200)).filter(Boolean) : [];
  const rewriteHint = String((p && p.rewriteHint) || '').slice(0, 600);
  return { score, verdict: score >= 4 && !issues.length ? 'ok' : 'weak', issues, questions, rewriteHint, at: new Date().toISOString() };
}

function createCritic(deps) {
  const { artifacts, llm, agent, queue } = deps;

  // 审一份说明：优先本地 agent（能读仓库，判断"臆测"更准），否则主模型
  async function critiqueOne({ file, header, diffText, body, repo, useAgent }) {
    const user = buildAsk({ file, header, diffText, body });
    let text = '', by = 'model';
    if (useAgent && agent && agent.agentExplain) {
      try {
        const r = await agent.agentExplain({
          kind: 'critic', repoPath: (/^gitlab-mr:/.test(repo || '') ? null : repo), filePath: file || '',
          header: header || '', diffText: String(diffText || '').slice(0, 6000),
          question: CRITIC_SYSTEM + '\n\n' + user
        });
        text = r.answer;
        by = 'agent:' + (r.agent || 'agent');
      } catch (e) { text = ''; }
    }
    if (!text) {
      text = await llm.llmChat([{ role: 'system', content: CRITIC_SYSTEM }, { role: 'user', content: user }]);
      by = 'model';
    }
    const parsed = extractJson(text);
    if (!parsed) throw new Error('审稿输出不是合法 JSON');
    return Object.assign(clampResult(parsed), { by });
  }

  // 队列任务：对当前评审里所有已有说明的改动逐处审稿
  async function handler(job, ctx) {
    const { key, hunkIds, force } = job.payload || {};
    const store = await artifacts.loadReview(key);
    if (!store || !store.hunks || !Object.keys(store.hunks).length) {
      ctx.report('还没有 AI 说明，先把说明生成出来再审稿');
      job.error = '没有可审的说明';
      return;
    }
    const ids = Array.isArray(hunkIds) && hunkIds.length ? hunkIds.filter(id => store.hunks[id]) : Object.keys(store.hunks);
    const prev = store.critic || {};
    const todo = ids.filter(id => force || !prev[id]);
    const useAgent = !!llm.loadSettings().agentEnabled;
    ctx.report(`审稿 ${todo.length} 处说明（审稿人：${useAgent ? '本地 agent + 模型兜底' : '主模型'}）`);
    let done = 0, weak = 0, failed = 0;
    const results = {};
    for (const id of todo) {
      if (ctx.isCanceled()) { ctx.report(`已取消：已完成 ${done} 处，可重新发起`); break; }
      const h = store.hunks[id] || {};
      const c = (store.contexts || {})[id] || {};
      try {
        const r = await critiqueOne({
          file: h.file || c.file || '', header: c.header || '', diffText: c.diffText || '',
          body: h.body || '', repo: store.repo, useAgent
        });
        results[id] = r;
        done++;
        if (r.verdict === 'weak') weak++;
        ctx.report(`  ${r.verdict === 'weak' ? '⚠' : '✓'} ${String(h.file || '').split('/').pop()} · 第 ${done}/${todo.length} 处（${r.score} 分${r.issues.length ? '，' + r.issues.length + ' 条意见' : ''}）`);
      } catch (e) {
        failed++;
        ctx.report(`  ✗ 审稿失败（${String(e.message).slice(0, 120)}）`);
      }
      if (done % 3 === 0 || done === todo.length) {
        // 逐批落盘：中途取消/重启不丢已出的意见（走 mergeSave，不覆盖并发写入）
        await mergeSave(artifacts, key, {
          repo: store.repo, base: store.base, target: store.target, critic: results
        });
        ctx.touch();
      }
    }
    if (!ctx.isCanceled()) {
      ctx.report(`审稿完成：${done} 处已审，${weak} 处建议改进${failed ? `，${failed} 处失败` : ''}`);
    }
    if (failed && !done) job.error = '全部审稿失败';
  }

  if (queue) queue.on('critic', handler);

  return { critiqueOne, handler, CRITIC_SYSTEM, clampResult };
}

module.exports = { createCritic, CRITIC_SYSTEM, clampResult };
