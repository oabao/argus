// engine/explainer.js —— 「AI 说明」生成任务（自 v1 runGeneration 平移为队列 handler）
// 断点续跑：payload.remaining 记录未完成文件路径，服务重启后 queue.resume() 重新入队，
// handler 只处理 remaining 里的文件，已完成的说明不重跑（省时省钱）。
'use strict';
const path = require('path');
const { runGit } = require('../core/git');
const { parseUnifiedDiff, decorateHunks, hunkIdsOf, fingerprintOf } = require('../core/diffparse');
const { normalizeHeader } = require('../core/anchor');
const { ensureStoreShape } = require('../core/contract');
const { buildMarkdown } = require('../report/report');

const SYSTEM_PROMPT =
  '你是资深代码评审助手。会给你同一文件内的若干处代码变更（diff hunk），' +
  '请对每个 hunk 输出一节，格式严格为：\n' +
  '### [HUNK_ID] 文件路径 @@ 头（原样保留我给的 HUNK_ID 与位置）\n' +
  '然后四段，每段一行：\n' +
  '**改动逻辑**：这段代码做了什么\n' +
  '**为什么这样改**：推断改动动机，不确定就写无法确定\n' +
  '**影响面**：可能影响的调用方/模块\n' +
  '**风险点**：潜在 bug、边界、并发、安全等\n' +
  '用中文，客观、克制，不要编造 diff 中不存在的逻辑。';

// 把模型/agent 输出里的 `### [HUNK_ID] …` 段落拆成 {id: body}
function parseHunkSections(content) {
  const out = {};
  const re = /^###\s*\[([0-9a-f]{8})\][^\n]*$/gm;
  const marks = []; let m;
  while ((m = re.exec(content)) !== null) marks.push({ id: m[1], start: re.lastIndex });
  for (let j = 0; j < marks.length; j++) {
    const end = j + 1 < marks.length ? content.lastIndexOf('###', marks[j + 1].start) : content.length;
    const body = content.slice(marks[j].start, end > marks[j].start ? end : undefined).trim();
    if (body) out[marks[j].id] = body;
  }
  return out;
}

const hunkBlock = (hs) => hs.map(h =>
  `\n[HUNK_ID] ${h.id}\n[HUNK_HEADER] ${normalizeHeader(h.header)}\n\`\`\`diff\n${h.diffText}\n\`\`\``
).join('\n');

function createExplainer(deps) {
  const { artifacts, llm, kb, agent, queue } = deps;

  function deriveFiles(payload) {
    let files = decorateHunks(parseUnifiedDiff(runGit(payload.repo, ['diff', `${payload.base}...${payload.target}`])));
    if (payload.paths && payload.paths.length) files = files.filter(f => payload.paths.includes(f.path));
    if (payload.hunkIds && payload.hunkIds.length) {
      const want = new Set(payload.hunkIds);
      files = files.map(f => Object.assign({}, f, { hunks: f.hunks.filter(h => want.has(h.id)) }))
        .filter(f => f.hunks.length);
    }
    if (payload.remaining && payload.remaining.length) {
      const rem = new Set(payload.remaining);
      files = files.filter(f => rem.has(f.path));
    }
    return files;
  }

  async function handler(job, ctx) {
    const payload = job.payload;
    const { repo, base, target, key, useKb, viaAgent } = payload;
    const store = ensureStoreShape(await artifacts.loadReview(key) || {
      repo: path.resolve(repo), base, target,
      hunks: {}, contexts: {}, threads: {}, md: '', meta: null
    });

    const hunks = { ...(store.hunks || {}) };
    const contexts = { ...(store.contexts || {}) };
    let kbUsedTotal = 0;
    let agentNameUsed = '';
    let agentFiles = 0; // 实际由 agent 成功产出的文件数（退回直连的不算）

    const files = deriveFiles(payload);
    if (!files.length) { ctx.report('这些改动已经不存在了（或已全部完成），无需处理'); return; }
    payload.remaining = files.map(f => f.path);
    ctx.touch();

    for (let i = 0; i < files.length; i++) {
      if (ctx.isCanceled()) { ctx.report(`已取消：剩余 ${files.length - i} 个文件未处理，可重新发起续跑`); return; }
      const f = files[i];
      ctx.report(`(${i + 1}/${files.length}) 解读 ${f.path} …${viaAgent ? '（本地 agent 深读仓库）' : ''}`);
      const diffAll = f.hunks.map(h => h.diffText).join('\n');
      const kbRes = useKb ? await kb.buildBlock(repo, f.path + '\n' + diffAll, 3) : { block: '', used: 0 };
      kbUsedTotal += kbRes.used;
      if (kbRes.used) ctx.report(`  ✓ 命中知识库 ${kbRes.used} 段参考资料`);

      let done = false;
      if (viaAgent) {
        try {
          const r = await agent.agentExplain({
            kind: 'hunk', repoPath: repo, filePath: f.path, header: '',
            diffText: hunkBlock(f.hunks), multi: true,
            mrTitle: [base, target].filter(Boolean).join(' → ')
          });
          agentNameUsed = r.agent || agentNameUsed;
          const got = parseHunkSections(r.answer);
          const gotIds = new Set();
          let n = 0;
          for (const [id, body] of Object.entries(got)) {
            if (f.hunks.some(h => h.id === id)) { hunks[id] = { file: f.path, body, via: 'agent' }; gotIds.add(id); n++; }
          }
          ctx.report(`  ✓ 本地 agent（${r.agent || 'agent'}，${(r.ms / 1000).toFixed(0)}s）返回 ${n} 处说明`);
          const missing = f.hunks.filter(h => !gotIds.has(h.id));
          if (missing.length) {
            ctx.report(`  ↻ agent 漏了 ${missing.length} 处，重试一次…`);
            try {
              const r2 = await agent.agentExplain({
                kind: 'hunk', repoPath: repo, filePath: f.path, header: '',
                diffText: hunkBlock(missing), multi: true,
                mrTitle: [base, target].filter(Boolean).join(' → ')
              });
              agentNameUsed = r2.agent || agentNameUsed;
              const got2 = parseHunkSections(r2.answer);
              for (const [id, body] of Object.entries(got2)) {
                if (missing.some(h => h.id === id)) { hunks[id] = { file: f.path, body, via: 'agent' }; gotIds.add(id); }
              }
            } catch (e) { /* 重试失败不阻塞整体 */ }
          }
          const still = f.hunks.filter(h => !gotIds.has(h.id));
          if (still.length) ctx.report(`  ⚠ ${f.path} 仍有 ${still.length} 个 hunk 未返回说明（可重试该文件）`);
          if (!gotIds.size) throw new Error('agent 没有返回可解析的说明');
          agentFiles++;
          done = true;
        } catch (e) {
          ctx.report(`  ⚠ 本地 agent 失败（${String(e.message).slice(0, 160)}），该文件退回模型直连`);
        }
      }

      if (!done) {
        const prompt = [`文件路径：${f.path}`];
        if (kbRes.block) prompt.push(kbRes.block);
        prompt.push(hunkBlock(f.hunks));
        try {
          const content = await llm.llmChat([
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: prompt.join('\n') }
          ]);
          const got = parseHunkSections(content);
          const gotIds = new Set();
          for (const [id, body] of Object.entries(got)) {
            if (f.hunks.some(h => h.id === id)) { hunks[id] = { file: f.path, body }; gotIds.add(id); }
          }
          const missing = f.hunks.filter(h => !gotIds.has(h.id));
          if (missing.length) {
            ctx.report(`  ↻ ${missing.length} 个 hunk 未返回，重试一次…`);
            const retryPrompt = [`文件路径：${f.path}`];
            if (kbRes.block) retryPrompt.push(kbRes.block);
            retryPrompt.push(hunkBlock(missing));
            retryPrompt.push('\n注意：必须为每个 [HUNK_ID] 输出一节，格式严格为 `### [HUNK_ID] …`，一个都不能漏。');
            try {
              const content2 = await llm.llmChat([
                { role: 'system', content: SYSTEM_PROMPT },
                { role: 'user', content: retryPrompt.join('\n') }
              ]);
              const got2 = parseHunkSections(content2);
              for (const [id, body] of Object.entries(got2)) {
                if (missing.some(h => h.id === id)) { hunks[id] = { file: f.path, body }; gotIds.add(id); }
              }
            } catch (e) { /* 重试失败不阻塞整体 */ }
            const still = f.hunks.filter(h => !gotIds.has(h.id));
            if (still.length) ctx.report(`  ⚠ ${f.path} 仍有 ${still.length} 个 hunk 未返回说明（可重试该文件）`);
          }
        } catch (e) {
          ctx.report(`  ✗ ${f.path} 生成失败：${e.message}`);
        }
      }
      for (const h of f.hunks) contexts[h.id] = { file: f.path, header: normalizeHeader(h.header), diffText: h.diffText };
      // 断点续跑：完成一个文件就更新剩余清单并落盘
      payload.remaining = files.slice(i + 1).map(x => x.path);
      ctx.touch();
    }

    // 当前完整 diff 指纹：下次打开时判断「生成之后代码有没有变」
    let allIds = [];
    try {
      allIds = hunkIdsOf(decorateHunks(parseUnifiedDiff(runGit(repo, ['diff', `${base}...${target}`]))));
    } catch (e) {
      allIds = Object.keys(hunks);
    }
    const alive = new Set(allIds);
    for (const id of Object.keys(hunks)) {
      if (!alive.has(id)) { delete hunks[id]; delete contexts[id]; }
    }

    let modelLabel = '';
    try { modelLabel = llm.resolveLLM().model; } catch (e) { modelLabel = '（未配置直连模型）'; }

    const allAgent = viaAgent && agentFiles === files.length;
    const mixed = viaAgent && agentFiles > 0 && agentFiles < files.length;
    const agentTag = agentNameUsed ? `本地 agent（${agentNameUsed}）` : '本地 agent';

    const prevMeta = store.meta || null;
    store.hunks = hunks;
    store.contexts = contexts;
    store.md = buildMarkdown(store.meta, hunks);
    store.meta = {
      repo: path.resolve(repo), base, target,
      model: allAgent ? agentTag : (mixed ? `${agentTag} + ${modelLabel}（部分文件 agent 失败退回直连）` : modelLabel),
      generator: allAgent ? 'local-agent' : (mixed ? 'mixed' : 'model'),
      kbUsed: kbUsedTotal,
      files: files.length, totalHunks: Object.keys(hunks).length,
      diffIds: allIds,
      diffFingerprint: fingerprintOf(allIds),
      generatedAt: new Date().toISOString(),
      findingsModel: prevMeta && prevMeta.findingsModel // 说明重算不冲掉 findings 元信息
    };
    await artifacts.saveReview(key, store);
    ctx.report(`完成：共 ${Object.keys(hunks).length} 处说明，已保存，可在评审页复用`);
  }

  queue.on('generate', handler);
  return { handler, SYSTEM_PROMPT, parseHunkSections, hunkBlock, deriveFiles };
}

module.exports = { createExplainer, parseHunkSections, hunkBlock, SYSTEM_PROMPT };
