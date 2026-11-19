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
const { materializeAgentCtx } = require('./agentctx');
const { hunkBlock, mergeSave } = require('./explainer');
const worktree = require('../core/worktree');

const FINDINGS_SYSTEM =
  '你是严格把关的资深代码评审员（Detector 角色）。给你同一文件内的若干处代码变更（带 [HUNK_ID]），' +
  '请逐处检查并只报告真实存在的问题。检查维度：bug（逻辑/边界/空值/错误处理）、security（注入/越权/密钥泄露）、' +
  'concurrency（竞态/锁）、performance（N+1/循环重活/无界内存）、design（职责混乱/破坏抽象）、test-missing（改动无测试覆盖）、' +
  'style（仅当会误导维护者时才报，不做风格吹毛求疵）。\n' +
  '要求：\n' +
  '1. 输出必须是严格 JSON（不要 markdown 代码围栏、不要任何多余文字）：{"findings":[{...}]}\n' +
  '2. 每条 finding 字段：hunkId（8 位十六进制，原样使用我给的 ID）、severity（blocker=必须修才能合并 / major=严重应修 / ' +
  'minor=一般可后补 / info=仅提示）、category（bug|security|performance|concurrency|style|design|test-missing）、' +
  'confidence（high|medium|low）、title（≤40 字）、description（问题说明，必须引用相关代码作依据）、' +
  'evidence（判断依据：引用相关代码或行为事实，≤200字）、suggestion（建议修法，可给代码片段）\n' +
  '3. 没有值得报告的问题就输出 {"findings":[]}，宁缺毋滥；拿不准的问题 severity 不升级、confidence 用 low\n' +
  '4. 用中文，客观克制，禁止编造 diff 中不存在的代码。evidence 只能来自我给你的 diff、参考资料与仓库事实：' +
  '引用不到就留空串，禁止臆测函数行为、禁止虚构行号或调用关系 —— 依据造假比漏报更严重';

// 从模型回复里抽 JSON（容忍代码围栏与前后杂话）
function extractJson(content) {
  const text = String(content || '').trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const body = fence ? fence[1] : text;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(body.slice(start, end + 1)); } catch (e) { return null; }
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
    if (payload.remaining && payload.remaining.length) {
      const rem = new Set(payload.remaining);
      files = files.filter(f => rem.has(f.path));
    }
    files.skippedCount = skipped.length; // 供调用方区分「没有改动」与「全是二进制/纯模式」
    return files;
  }

  // 组装评审提示词（模型与 agent 共用同一份内容，保证口径一致）
  async function buildPrompt(f, useKb, repo, extra) {
    const diffAll = f.hunks.map(h => h.diffText).join('\n');
    // v2.10.0：本次改动背景（作者填的意图）——检查时据此判断「是否达成目标/是否偏离需求」
    const intent = String(f.intent || '').trim();
    const kbRes = useKb && repo && !/^gitlab-mr:/.test(repo)
      // v2.15.0：同上 —— 只取与评审分支对齐的 git 知识库文档
      ? await kb.buildBlock(repo, (intent ? intent + '\n' : '') + f.path + '\n' + diffAll, 3, { branchMap: payload.kbBranchMap })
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
    if (parts.length === 1) return runOnce(parts[0]); // 单批：异常向上抛，由 runHandler 按文件失败计
    const findings = []; let dropped = 0, ok = false, batchFails = 0;
    for (const p of parts) {
      try {
        const r = await runOnce(p);
        findings.push(...r.findings); dropped += r.dropped; ok = ok || r.ok;
      } catch (e) { batchFails++; /* 单批失败不阻断 */ }
    }
    // batchFails/batches（P1-5）：全部批次都失败且零产出 ≠ 「没问题」，是文件级失败信号
    return { ok, findings, dropped, batchFails, batches: parts.length };
  }

  // 评审器①：模型直连
  async function detectModelOnce(f, repo, useKb, modelCfg) {
    const validIds = new Set(f.hunks.map(h => h.id));
    const ask = async (extra) => {
      const { text } = await buildPrompt(f, useKb, repo, extra);
      const messages = [
        { role: 'system', content: FINDINGS_SYSTEM },
        { role: 'user', content: text }
      ];
      return modelCfg ? llm.llmChatWith(modelCfg, messages) : llm.llmChat(messages);
    };
    let parsed = extractJson(await ask());
    let result = parsed ? validateFindings(parsed.findings, validIds) : { ok: false, findings: [], dropped: [] };
    if (!parsed || !result.ok || result.dropped.length) {
      try {
        parsed = extractJson(await ask(RETRY_NOTE));
        const r2 = parsed ? validateFindings(parsed.findings, validIds) : { ok: false, findings: [], dropped: [] };
        if (r2.findings.length >= result.findings.length) result = r2;
      } catch (e) { /* 重试失败保留首轮结果 */ }
    }
    for (const x of result.findings) x.detectedBy = modelCfg ? modelCfg.name : 'model';
    return { ok: result.ok, findings: result.findings, dropped: result.dropped.length };
  }

  // 评审器②：本地 code agent（深读仓库后输出同一 JSON 契约）
  // agentRepo：agent 实际去读的目录（可能就是 repo，也可能是为目标提交建的临时检出）
  async function detectAgentOnce(f, repo, useKb, runner, agentRepo) {
    const validIds = new Set(f.hunks.map(h => h.id));
    const header = f.hunks.map(h => h.header).join(' / ').slice(0, 200);
    const diffAll = f.hunks.map(h => h.diffText).join('\n').slice(0, 24000);
    const ask = async (extra) => {
      const { text } = await buildPrompt(f, useKb, repo, extra);
      const question = FINDINGS_SYSTEM + '\n\n【评审材料】\n' + text;
      const r = await agent.agentExplainWith(runner.cfg, {
        kind: 'findings',
        repoPath: /^gitlab-mr:/.test(agentRepo || '') ? null : agentRepo,
        filePath: f.path, header, diffText: diffAll, question, sessionKey: f.sessionKey
      });
      return r.answer;
    };
    let parsed = extractJson(await ask());
    let result = parsed ? validateFindings(parsed.findings, validIds) : { ok: false, findings: [], dropped: [] };
    if (!parsed || !result.ok || result.dropped.length) {
      try {
        parsed = extractJson(await ask(RETRY_NOTE));
        const r2 = parsed ? validateFindings(parsed.findings, validIds) : { ok: false, findings: [], dropped: [] };
        if (r2.findings.length >= result.findings.length) result = r2;
      } catch (e) { /* 重试失败保留首轮结果 */ }
    }
    for (const x of result.findings) x.detectedBy = runner.label;
    return { ok: result.ok, findings: result.findings, dropped: result.dropped.length };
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
      return { ...r, runnerCount: 1, failedRunners: [] };
    }
    const results = await Promise.allSettled(runners.map(rn =>
      rn.kind === 'agent' ? detectWithAgent(f, repo, useKb, rn, agentRepo) : detectWithModel(f, repo, useKb, rn.cfg)));
    const lists = [];
    const failedRunners = [];
    let dropped = 0, anyOk = false;
    results.forEach((r, i) => {
      const label = runners[i].kind === 'agent' ? runners[i].label : (runners[i].cfg ? runners[i].cfg.name : 'model');
      if (r.status === 'fulfilled' && r.value.ok) {
        anyOk = true; lists.push(r.value.findings);
        dropped += r.value.dropped;
      } else if (r.status === 'rejected') {
        failedRunners.push(label);
      } else {
        lists.push(r.value.findings); // ok=false（空结果合法：没问题就空）
        dropped += r.value.dropped;
      }
    });
    const merged = mergeFindings(lists);
    return {
      ok: anyOk || merged.length > 0 || lists.length > 0, findings: merged, dropped, runnerCount: runners.length, failedRunners,
      allRunnersFailed: failedRunners.length === runners.length // P1-5：全体评审器都抛异常 = 文件级失败
    };
  }

  // ---- M6 Arbitrator：LLM 仲裁去重（仅并行模式 + 开关开启时）----
  async function arbitrate(merged, f, validIds) {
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
    try {
      const content = await llm.llmChat([{ role: 'system', content: sys }, { role: 'user', content: usr }]);
      const parsed = extractJson(content);
      const checked = parsed ? validateFindings(parsed.findings, validIds) : { ok: false, findings: [], dropped: [] };
      if (checked.ok && checked.findings.length && checked.findings.length <= merged.length) {
        for (const x of checked.findings) x.arbitrated = true;
        return { findings: checked.findings, used: true };
      }
    } catch (e) { /* 仲裁失败：保留确定性结果 */ }
    return { findings: merged, used: false };
  }

  async function runHandler(job, ctx, state) {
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
    const findings = { ...(ensureStoreShape((await artifacts.loadReview(key)) || {}).findings || {}) };
    const newFindings = {}; // 本轮产出（只含处理过的 hunkId）
    const contexts = {};    // 本轮刷新的 contexts（追问/说明兜底可用）

    // 参与本轮评审的评审器（模型 + 本地 agent，多评审器并行）
    // v2.9.3：新增 mode='agent'（只用本地 agent 检查）；parallel 下也把设置里开启的**主 agent**
    // 一并纳入（此前只有 reviewAgents 清单生效，开了 agent 的普通用户检查仍是纯模型）
    const agentOnly = mode === 'agent';
    const parallel = mode === 'parallel';
    const wantAgents = parallel || agentOnly;
    const models = agentOnly ? [] : llm.reviewModelsInUse(parallel ? 'parallel' : 'single');
    let agentRunners = (wantAgents && agent && agent.reviewAgentsInUse) ? agent.reviewAgentsInUse() : [];
    if (wantAgents && agent && typeof agent.mainRunner === 'function') {
      const main = agent.mainRunner();
      if (main && !agentRunners.some(r => r.label === main.label)) agentRunners = [main, ...agentRunners];
    }
    const runners = [
      ...models.map(m => ({ kind: 'model', cfg: m })),
      ...agentRunners.map(r => ({ kind: 'agent', label: r.label, cfg: r.cfg }))
    ];
    if (!runners.length) {
      ctx.report(agentOnly
        ? '✗ 本地 agent 未开启或桥接不可用（右上角「设置 → 本地 Agent」）'
        : '✗ 未配置任何可用模型或本地 agent（右上角「设置」）');
      job.error = agentOnly ? '本地 agent 未开启' : '未配置评审器';
      return;
    }
    // v2.6.29：本轮只要有本地 agent 参与，就先把它要读的目录对齐到目标提交
    // （取 diff 用 target ref，agent 却读工作区 —— 两者不一致时评审结论会跑偏）
    let agentRepo = repo;
    if (agentRunners.length && repo && !/^gitlab-mr:/.test(repo)) {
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
      try {
        const k = await artifacts.loadKb(repo);
        kbDocs = (k && k.docs) || [];
      } catch (e) { kbDocs = []; }
      const actx = materializeAgentCtx(state.ws.dir, { intentRaw: payload.intentRaw || intent, kbDocs });
      if (actx.note) {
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
    const arbitratorOn = mode === 'parallel' && !!settings.arbitratorEnabled;
    if (arbitratorOn) ctx.report('已启用 LLM 仲裁去重（近似重复将由主模型终审合并）');

    const files = deriveFiles(payload, ctx);
    if (!files.length) {
      // v2.6.32：全是二进制/纯模式变更时，「已经不存在了」会误导用户
      ctx.report(files.skippedCount
        ? `这些改动只有二进制/纯模式变更（${files.skippedCount} 个文件），没有可检查的代码内容`
        : '这些改动已经不存在了（或已全部完成），无需检查');
      return;
    }
    // v2.10.0：把意图挂到每个文件对象上（buildPrompt 读取；detectBatched 的浅拷贝会一起带上）
    if (intent) files.forEach(f => { f.intent = intent; f.intentFile = intentFile; });
    if (agentCtxNote) files.forEach(f => { f.agentCtxNote = agentCtxNote; });
    // v2.12.0：会话复用键（仓库 + 比对）
    files.forEach(f => { f.sessionKey = String(repo || '') + '|' + String(target || base || ''); });
    payload.remaining = files.map(f => f.path);
    ctx.touch();

    let totalNew = 0, totalDropped = 0, arbitratedFiles = 0, failCount = 0;

    for (let i = 0; i < files.length; i++) {
      if (ctx.isCanceled()) { ctx.report(`已取消：剩余 ${files.length - i} 个文件未检查，可重新发起续跑`); return; }
      const f = files[i];
      ctx.report(`(${i + 1}/${files.length}) 检查 ${f.path} …`);
      let fileFindings = null; // 该文件本轮最终发现；null = 检查抛异常（旧发现不动）
      try {
        const r = await detectFile(f, repo, useKb, runners, agentRepo);
        totalDropped += r.dropped;
        if (r.failedRunners.length) ctx.report(`  ⚠ 评审器失败（不影响其他评审器）：${r.failedRunners.join('、')}`);
        let final = r.findings;
        if (arbitratorOn && final.length >= 2) {
          const validIds = new Set(f.hunks.map(h => h.id));
          const arb = await arbitrate(final, f, validIds);
          if (arb.used) { final = arb.findings; arbitratedFiles++; ctx.report(`  ✓ 仲裁合并后保留 ${final.length} 条`); }
        }
        if (final.length) {
          ctx.report(`  ⚠ 发现 ${final.length} 个问题（${final.map(x => x.severity).join('、')}）`);
        } else {
          ctx.report('  ✓ 未发现问题');
        }
        // P1-5：全部批次/全部评审器都失败且零产出 ≠ 「没问题」——计文件级失败
        const allBatchesFailed = r.batchFails > 0 && r.batchFails >= (r.batches || 1);
        if (allBatchesFailed || r.allRunnersFailed) failCount++;
        // 该文件本轮结果整体替换（重查该文件 = 覆盖旧发现；未处理的文件保持原状）
        for (const h of f.hunks) delete findings[h.id];
        fileFindings = {};
        for (const x of final) {
          findings[x.hunkId] = [...(findings[x.hunkId] || []), x];
          newFindings[x.hunkId] = [...(newFindings[x.hunkId] || []), x];
          fileFindings[x.hunkId] = [...(fileFindings[x.hunkId] || []), x];
          totalNew++;
        }
      } catch (e) {
        failCount++; // P1-5：真实失败计入统计（此前只写进度，全失败仍报「完成」）
        ctx.report(`  ✗ ${f.path} 检查失败：${e.message}`);
      }
      // 同步 contexts（追问/说明兜底可用）
      for (const h of f.hunks) {
        contexts[h.id] = { file: f.path, header: normalizeHeader(h.header), diffText: h.diffText };
      }
      // v2.6.30（P1-1）：逐文件落盘 —— 此前只在结尾 saveReview 一次，中途重启后已完成文件的
      // 发现永久丢失；现在每个文件处理完就（合并式）保存一次，与 explainer 的逐文件节奏对齐。
      // 检查抛异常时不动该文件的旧发现（fileFindings 仍为 null → 不传 findings 段）。
      try {
        await mergeSave(artifacts, key, {
          repo: repo ? path.resolve(repo) : '', base, target,
          contexts,
          ...(fileFindings ? { removeFindingIds: f.hunks.map(h => h.id), findings: fileFindings } : {})
        });
      } catch (e) {
        // v2.6.32：落盘失败不能只在界面进度里留一行（进程无人看时等于不可观测）
        console.error('[argus][save-failed]', key, f.path, e.message);
        ctx.report(`  ⚠ 保存失败（${String(e.message).slice(0, 60)}），继续检查后面的文件`);
      }
      payload.remaining = files.slice(i + 1).map(x => x.path);
      ctx.touch();
    }

    // 清理已消失 hunk 的发现（GitLab MR 模式以本轮解析到的 hunk 为准）。
    // 以「最新 store ∪ 本地视图」为准：合并式落盘下 latest 可能含本轮之外的写入。
    let alive = new Set();
    try {
      alive = new Set(deriveFiles({ ...payload, remaining: null, paths: payload.paths }).flatMap(f => f.hunks.map(h => h.id)));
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
    // v2.6.30（P1-2）：结尾落盘走 mergeSave —— findings 只覆盖本轮处理过的 hunkId，
    // 未处理文件/其他任务的发现与处置原样保留；meta 浅合并（不冲掉说明任务的元信息）
    const finalStore = await mergeSave(artifacts, key, {
      repo: repo ? path.resolve(repo) : '', base, target,
      contexts,
      findings: newFindings,
      removeFindingIds: deadFindingIds,
      metaDefaults: {
        repo: repo ? path.resolve(repo) : '', base, target, model: '', generator: 'model',
        kbUsed: 0, files: 0, totalHunks: 0, diffIds: [], diffFingerprint: '',
        generatedAt: new Date().toISOString()
      }
    }, {
      findingsModel: detectorNames.join(' + '),
      findingsModels: detectorNames,
      findingsMode: agentOnly ? 'agent' : (parallel ? 'parallel' : 'single'),
      // v2.10.0：留存作者填的改动背景（空则清掉，避免旧背景串到新一轮检查）
      // v2.11.0：存原文，并记落盘路径
      intent: String(payload.intentRaw || intent || '').slice(0, 20000),
      intentFile: intentFile || '',
      findingsAt: new Date().toISOString(),
      // v2.8.1：供评测台对比报告展示（并行按评审器数量折算估算成本）
      findingsDurationMs: Date.now() - t0,
      estFindingsCost: (() => {
        try {
          const e = require('./cost').estimateFromFiles(files, 'findings');
          const n = parallel ? Math.max(1, models.length) : 1;
          return +(e.estCost * n).toFixed(2);
        } catch (e) { return null; }
      })(),
      ...(arbitratorOn ? { arbitrator: 'enabled（' + arbitratedFiles + ' 个文件经仲裁合并）' } : {})
    });

    // P1-5：「完成但实际全失败」的假成功修正：全部失败 → job.error；部分失败 → 完成播报 + job.partial
    if (files.length && failCount === files.length) {
      job.error = '所有文件检查失败';
    } else if (failCount > 0) {
      job.partial = { failed: failCount, total: files.length };
    }

    const sum = findingsSummary(finalStore);
    ctx.report(`完成：新增 ${totalNew} 条发现` +
      (totalDropped ? `（拒收非法输出 ${totalDropped} 条）` : '') +
      (failCount ? `；${failCount}/${files.length} 个文件失败，可重试` : '') +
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

  queue.on('findings', handler);
  return {
    handler, detectFile, detectWithModel, detectWithAgent, deriveFiles, extractJson, mergeFindings, arbitrate, FINDINGS_SYSTEM
  };
}

module.exports = { createDetector, extractJson, mergeFindings, FINDINGS_SYSTEM };
