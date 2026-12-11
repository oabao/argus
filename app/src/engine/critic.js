// engine/critic.js —— v2.9.5：审稿人（Critic）—— 检查 AI 生成的说明是否「人能看懂、不偷懒」
// 与 detector（找代码问题）不同：它只评判**说明文本本身**：
// 机械复述、空话套话、指代不明、术语未解释、漏掉为什么/影响/风险、缺少可核对的事实。
// 输出结构化意见（issues/questions/改写建议），供人工决定是否追问或重写。
'use strict';
const { enqueueFollowUp } = require('../queue/inqueue');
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

  // 审一份说明。v2.9.6：改为**模型直连**为主 —— 桥接的 agent 只有带 question 时才走「简短追问」模式，
  // 不会输出 JSON；用 agent 审只会稳定失败。若调用方坚持用 agent，失败会自动回落模型（不静默丢结果）。
  // v2.19（T02）：sessionReuse 由调用方从 payload 传进来（组合级属性，不再读全局开关）
  async function critiqueOne({ file, header, diffText, body, repo, useAgent, sessionReuse }) {
    const user = buildAsk({ file, header, diffText, body });
    let text = '', by = 'model';
    if (useAgent && agent && agent.agentExplain) {
      try {
        const r = await agent.agentExplain({
          kind: 'critic', repoPath: (/^gitlab-mr:/.test(repo || '') ? null : repo), filePath: file || '',
          header: header || '', diffText: String(diffText || '').slice(0, 6000),
          question: CRITIC_SYSTEM + '\n\n' + user,
          sessionKey: String(repo || '') + '|critic',  // v2.12.0：会话复用（同一仓库审稿复用上下文）
          sessionReuse: sessionReuse === true,
          // v2.32：审稿是**纯文本任务** —— 审的是「这段说明有没有机械复述 / 空话 / 缺事实」，
          // 依据是给定的 diff 片段与说明正文，不需要去读仓库。给工具会让它自己去翻代码
          // 找证据来替说明辩护，审稿就失效了。真正需要读仓库的是下面的 rewriteOne（按审稿意见重写）。
          noTools: true
        });
        const p0 = extractJson(r.answer);
        if (p0) { text = r.answer; by = 'agent:' + (r.agent || 'agent'); }
      } catch (e) { /* 回落模型 */ }
    }
    if (!text) {
      text = await llm.llmChat([{ role: 'system', content: CRITIC_SYSTEM }, { role: 'user', content: user }]);
      by = 'model';
    }
    const parsed = extractJson(text);
    if (!parsed) throw new Error('审稿输出不是合法 JSON');
    return Object.assign(clampResult(parsed), { by });
  }

  const REWRITE_SYSTEM = '你是资深代码评审助手。用户会给你一处代码改动、一份**不够好的旧说明**以及审稿意见。' +
    '请按审稿意见重写这份说明：保留事实、去掉机械复述与套话、把「为什么改 / 影响谁 / 有什么风险」讲清楚，' +
    '让不懂这块代码的人也能读懂。严格输出四段，每段一行，不要任何前置说明：\n' +
    '**改动逻辑**：…\n**为什么这样改**：…\n**影响面**：…\n**风险点**：…';

  function critiqueText({ issues, questions, rewriteHint }) {
    return [
      rewriteHint ? '改写方向：' + rewriteHint : '',
      ...(issues || []).map(x => `- [${x.kind}] ${x.detail}`),
      ...(questions || []).map(x => '- 读者会追问：' + x)
    ].filter(Boolean).join('\n');
  }

  // 按审稿意见重写一处说明。
  // useAgent=true 时走本地 agent 的**四段式生成**（传 explanation，不传 question —— 见桥接 buildPrompt），
  // 这样 agent 能深读仓库补事实；失败回落模型。
  async function rewriteOne({ file, header, diffText, body, critique, repo, base, target, useAgent, sessionReuse }) {
    const hint = critiqueText(critique || {});
    if (useAgent && agent && agent.agentExplain && !/^gitlab-mr:/.test(repo || '')) {
      try {
        const r = await agent.agentExplain({
          kind: 'hunk',
          repoPath: repo || null,
          filePath: file || '',
          header: header || '',
          diffText: String(diffText || '').slice(0, 24000),
          mrTitle: [base, target].filter(Boolean).join(' → '),
          // 桥接把 explanation 当作「已有的浅层说明（可直接纠错补充）」，正合适
          explanation: [String(body || '').slice(0, 6000), '', '【审稿意见（必须逐条落实）】', hint].filter(Boolean).join('\n'),
          sessionKey: String(repo || '') + '|critic',
          sessionReuse: sessionReuse === true
        });
        const text = String((r && r.answer) || '').trim();
        if (text) return { body: text, by: 'agent:' + (r.agent || 'agent') };
      } catch (e) { /* 回落模型 */ }
    }
    const usr = [
      `文件：${file || ''}`,
      header ? `位置：${header}` : '',
      '【代码改动】', String(diffText || '').slice(0, 6000), '',
      '【旧说明】', String(body || '').slice(0, 6000), '',
      hint ? '【审稿意见】\n' + hint : ''
    ].join('\n');
    const text = await llm.llmChat([{ role: 'system', content: REWRITE_SYSTEM }, { role: 'user', content: usr }]);
    return { body: String(text || '').trim(), by: 'model' };
  }

  // 队列任务：对当前评审里所有已有说明的改动逐处审稿
  async function handler(job, ctx) {
    const payload = job.payload || {};
    const { key, hunkIds, force } = payload;
    const sessionReuse = payload.sessionReuse === true;   // v2.19（T02）：组合级复用开关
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
          body: h.body || '', repo: store.repo, useAgent, sessionReuse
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
        await ctx.touch();
      }
    }
    if (!ctx.isCanceled()) {
      ctx.report(`审稿完成：${done} 处已审，${weak} 处建议改进${failed ? `，${failed} 处失败` : ''}`);
    }
    if (failed && !done) job.error = '全部审稿失败';
    // v2.15.46：自动链路第二棒 —— 自动审稿（payload.autoFix）判出「建议改进」就接着改写。
    // fixHandler 内部每轮都复审、且**只在分数严格提高时写回**，所以「越改越差」不会发生。
    // 只自动跑一轮：多轮留给用户手动（避免成本失控与半夜长跑）。
    if (payload.autoFix && !job.error && !ctx.isCanceled() && weak > 0) {
      try {
        await enqueueFollowUp(queue, job, 'criticfix', { key, useAgent, rounds: 1, autoChain: true, sessionReuse,
          ...(hunkIds?.length ? { hunkIds: todo.filter(id => results[id]?.verdict === 'weak') } : {}) },
          `按审稿意见重写 ${weak} 处说明`);
        ctx.report(`已入队「按审稿意见重写」：${weak} 处（改完自动复审，只有分数提高才写回）`);
      } catch (e) {
        ctx.report('⚠ 改写入队失败：' + String(e.message).slice(0, 80));
      }
    }
  }

  if (queue) queue.on('critic', handler);

  // v2.9.6：批量修正 —— 对「建议改进」的说明按审稿意见重写，并用模型复审验证是否真的变好；
  // 只有分数严格提高才写回（否则保留原文，避免越改越差）。可多轮（每轮都重新审、重新改）。
  async function fixHandler(job, ctx) {
    const { key, hunkIds, useAgent, rounds } = job.payload || {};
    const sessionReuse = (job.payload || {}).sessionReuse === true;   // v2.19（T02）
    const store = await artifacts.loadReview(key);
    const criticMap = (store && store.critic) || {};
    if (!store || !store.hunks || !Object.keys(store.hunks).length) {
      ctx.report('还没有 AI 说明，无法修正');
      job.error = '没有可修的说明';
      return;
    }
    const targets = (Array.isArray(hunkIds) && hunkIds.length
      ? hunkIds
      : Object.keys(criticMap).filter(id => criticMap[id] && criticMap[id].verdict === 'weak'))
      .filter(id => store.hunks[id]);
    if (!targets.length) { ctx.report('没有「建议改进」的说明（先跑一次审稿）'); return; }
    const maxRounds = Math.max(1, Math.min(3, Number(rounds) || 1));
    ctx.report(`开始修正 ${targets.length} 处说明（改法：${useAgent ? '本地 agent 深读后重写' : '模型重写'}；最多 ${maxRounds} 轮，每轮改完复审）`);
    let improved = 0, failed = 0, i = 0;
    for (const id of targets) {
      if (ctx.isCanceled()) { ctx.report(`已取消：已修正 ${improved} 处，可重新发起`); break; }
      i++;
      const h = store.hunks[id] || {};
      const c = (store.contexts || {})[id] || {};
      const cr0 = criticMap[id] || {};
      let bestBody = h.body || '';
      let bestCritic = cr0;
      let bestScore = Number(cr0.score) || 0;
      let usedBy = '';
      try {
        for (let round = 1; round <= maxRounds; round++) {
          const rw = await rewriteOne({
            file: h.file || c.file || '', header: c.header || '', diffText: c.diffText || '',
            body: bestBody, critique: bestCritic, repo: store.repo, base: store.base, target: store.target,
            useAgent, sessionReuse
          });
          if (!rw.body) break;
          const nc = await critiqueOne({
            file: h.file || c.file || '', header: c.header || '', diffText: c.diffText || '',
            body: rw.body, repo: store.repo, useAgent: false
          });
          nc.rewroteBy = rw.by;
          if (nc.score > bestScore) { bestBody = rw.body; bestCritic = nc; bestScore = nc.score; usedBy = rw.by; }
          if (nc.verdict === 'ok') break;
        }
        if (bestBody && bestBody !== (h.body || '')) {
          await mergeSave(artifacts, key, {
            repo: store.repo, base: store.base, target: store.target,
            hunks: { [id]: { file: h.file, body: bestBody.slice(0, 12000), via: h.via } },
            critic: { [id]: Object.assign({}, bestCritic, { rewroteBy: bestCritic.rewroteBy || usedBy }) }
          });
          improved++;
          ctx.report(`  ✓ ${String(h.file || '').split('/').pop()} 已重写（${cr0.score || '-'} → ${bestScore} 分${usedBy ? '，' + usedBy : ''}）`);
        } else {
          ctx.report(`  · ${String(h.file || '').split('/').pop()} 改写后没有更好，保留原说明`);
        }
      } catch (e) {
        failed++;
        ctx.report(`  ✗ ${String(h.file || '').split('/').pop()} 修正失败：${String(e.message).slice(0, 120)}`);
      }
      if (i % 2 === 0 || i === targets.length) await ctx.touch();
    }
    if (!ctx.isCanceled()) {
      ctx.report(`修正完成：${improved} 处已改进${failed ? `，${failed} 处失败` : ''}；报告已按新说明更新`);
    }
    if (failed && !improved) job.error = '全部修正失败';
  }

  if (queue) queue.on('criticfix', fixHandler);

  return { critiqueOne, rewriteOne, handler, fixHandler, CRITIC_SYSTEM, clampResult };
}

module.exports = { createCritic, CRITIC_SYSTEM, clampResult };
