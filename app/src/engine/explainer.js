// engine/explainer.js —— 「AI 说明」生成任务（自 v1 runGeneration 平移为队列 handler）
// 断点续跑：payload.remaining 记录未完成文件路径，服务重启后 queue.resume() 重新入队，
// handler 只处理 remaining 里的文件，已完成的说明不重跑（省时省钱）。
'use strict';
const path = require('path');
const { runGit, isSafeRef } = require('../core/git');
const { parseUnifiedDiff, decorateHunks, hunkIdsOf, fingerprintOf } = require('../core/diffparse');
const { normalizeHeader } = require('../core/anchor');
const { ensureStoreShape } = require('../core/contract');
const { filterFiles, skipNote } = require('../core/pathfilter');
const { materializeAgentCtx } = require('./agentctx');
const { buildMarkdown } = require('../report/report');
const { FLOWCHART_PROMPT, isTestPath, isDocPath, validateFlowcharts, renderFlowchartHtml } = require('./flowchart');
const worktree = require('../core/worktree');
// 注意：不能顶层 require('./detector') —— detector 也 require 本模块（hunkBlock），
// 顶层互相 require 会形成循环依赖、拿到半成品导出。extractJson 改为调用时惰性获取。

const SYSTEM_PROMPT =
  '你是资深代码评审助手。会给你同一文件内的若干处代码变更（diff hunk），' +
  '请对每个 hunk 输出一节，格式严格为：\n' +
  '### [HUNK_ID] 文件路径 @@ 头（原样保留我给的 HUNK_ID 与位置）\n' +
  '然后四段，每段一行：\n' +
  '**改动逻辑**：这段代码做了什么\n' +
  '**为什么这样改**：推断改动动机，不确定就写无法确定\n' +
  '**影响面**：可能影响的调用方/模块\n' +
  '**风险点**：潜在 bug、边界、并发、安全等\n' +
  '用中文，客观、克制，不要编造 diff 中不存在的逻辑。\n' +
  // 说明阶段同样允许看全库：写「影响面」「为什么这样改」必须去看真实调用方，
  // 否则只能从 diff 猜（历史上出现过「按 diff 推断调用方」的错说明）。
  '【取证范围】你可以读取仓库里的任意文件（含本次未改动、以及被「跳过目录/跳过非代码」过滤掉的文件）；' +
  '写「影响面」时请去看真实调用方，看不出来就写「无法确定」，不要凭 diff 猜。\n' +
  '输出约定（必须遵守）：第一个字符起就是 `### [HUNK_ID] …` 章节；不要输出任何思考过程、工具调用说明、前言或总结；' +
  '我给了几个 HUNK_ID 就必须输出几节，一节都不能少；每节四段各一行，不要写大段散文。';

// v2.6.1：解析器兼容 agent 实际输出的多种写法（严格按「### [id]」解析会大量漏检）：
//   ### [5360409d] path @@ …   /  ### 5360409d path @@ …（无方括号，claude 常见）
//   ## `5360409d`  /  ### **[5360409d]**  /  HUNK_ID: 5360409d
function parseHunkSections(content) {
  const s = String(content || '');
  const pats = [
    /^[ \t]*#{1,6}[ \t]*(?:[*`]{1,2})?[ \t]*(?:\[\s*)?([0-9a-f]{8})(?:\s*\])?(?:[*`]{1,2})?/gm,
    /^[ \t]*(?:\[HUNK_ID\]|HUNK_ID|锚点(?:ID)?)[ \t]*[:：]?[ \t]*\[?([0-9a-f]{8})\]?/gmi
  ];
  const marks = [];
  for (const re of pats) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(s)) !== null) {
      const nl = s.indexOf('\n', m.index);
      marks.push({ id: m[1].toLowerCase(), start: m.index, bodyStart: nl === -1 ? s.length : nl + 1 });
    }
  }
  marks.sort((a, b) => a.start - b.start);
  const seen = new Set();
  const uniq = [];
  for (const mk of marks) {
    if (seen.has(mk.id)) continue;
    seen.add(mk.id);
    uniq.push(mk);
  }
  const out = {};
  for (let i = 0; i < uniq.length; i++) {
    const end = i + 1 < uniq.length ? uniq[i + 1].start : s.length;
    const body = s.slice(uniq[i].bodyStart, end).trim();
    if (body) out[uniq[i].id] = body;
  }
  return out;
}

// v2.6.32：hunk 超过 120 行时 diffText 是残片（core/diffparse 会打 truncated = 总行数）。
// 必须显式告诉模型/agent「你看到的不是全文」—— 否则它会拿残片当完整改动下结论，
// 也会让 agent 误以为仓库里就这么多代码。完整内容从仓库/临时检出里读。
const hunkBlock = (hs) => hs.map(h => {
  const block = `\n[HUNK_ID] ${h.id}\n[HUNK_HEADER] ${normalizeHeader(h.header)}\n\`\`\`diff\n${h.diffText}\n\`\`\``;
  const total = Number(h.truncated) || 0;
  return total > 0 ? `${block}\n…（此处改动共 ${total} 行，已截断，完整内容见仓库文件）` : block;
}).join('\n');

// v2.6.1：本地 agent 单次调用塞太多 hunk 会导致 CLI 输出被截断（实测 1 处改动就输出 2.8KB，
// 多 hunk 必然后段丢失）。按「≤3 处 且 ≤6000 字符」切批，让每批输出都能完整返回。
const AGENT_MAX_HUNKS_PER_CALL = 3;
const AGENT_MAX_CHARS_PER_CALL = 6000;
// 单 hunk 调用时 agent 可能只回四段正文、不写 HUNK_ID 标题（桥接单 hunk 提示词导致）：
// 这种输出本身是合格的说明，直接整段采纳，并从「**改动逻辑**」起截掉前面的过程叙述。
function fallbackBody(answer) {
  const s = String(answer || '').trim();
  if (!s) return '';
  const i = s.indexOf('**改动逻辑**');
  return i >= 0 ? s.slice(i) : s;
}

// maxHunks 可按场景收紧：说明生成实测「3 处一批 = 稳定 0 解析（模型输出没写完就结束）」，
// 逐处调用反而更快（批量那次 60s 完全白费）；流程图是 JSON、单条更短，可 2 处一批。
function splitHunkBatches(hunks, maxHunks) {
  const limit = Math.max(1, Math.min(maxHunks || AGENT_MAX_HUNKS_PER_CALL, AGENT_MAX_HUNKS_PER_CALL));
  const out = [];
  let cur = [], size = 0;
  for (const h of hunks) {
    const len = (h.diffText || '').length + 260;
    if (cur.length && (cur.length >= limit || size + len > AGENT_MAX_CHARS_PER_CALL)) {
      out.push(cur); cur = []; size = 0;
    }
    cur.push(h); size += len;
  }
  if (cur.length) out.push(cur);
  return out;
}

// v2.6.30（P1-2）：合并式保存 —— 修复「读-改-写整份 store」的竞态。
// 此前 explainer/detector 在任务开始一次性 loadReview，结束时把整份（陈旧的）store 覆盖写回：
// 生成期间用户新增的评论、findings 的采纳/驳回处置、另一任务写入的发现全部被回滚。
// mergeSave 每次内部重新 load「最新」store，只把本次产出按 hunkId 逐条覆盖进去，
// 不动最新 store 里的 threads / comments / sels 以及本次没处理过的 hunks / findings。
// 放在本模块导出、detector 复用（不能放 core/contract.js —— 那是纯校验模块，不该依赖 artifacts）。
// patch 字段（全部可选）：
//   repo/base/target     新 store 的兜底字段（key 由它们派生，重复写同值无害）
//   hunks/contexts/flowcharts   本次产出，按 hunkId 逐条覆盖（contexts/hunks 同 id 联动删除见 removeHunkIds）
//   findings             {hunkId: Finding[]}，该 hunk 的清单整体替换（重查语义）
//   removeHunkIds        有意删除的锚点（已消失的改动）——同时删 hunks 与 contexts 里的该 id
//   removeFindingIds     有意删除的发现（该文件本轮整体替换时先清旧清单）
//   removeFlowchartIds   有意删除的流程图登记（含 HTML 已另行删除的）
//   md                   字符串，或 (hunks, meta) => string（基于合并后的视图生成 Markdown）
//   metaDefaults         仅在最新 store 没有 meta 时使用的兜底字段
// metaPatch：浅合并进 latest.meta 的字段（只覆盖显式给出的键，其他任务的元信息原样保留）。
// v2.15.4：同一份评审的「读最新 → 整份写回」必须串行，否则并发写会丢更新
// （A 读到 {h1}，B 读到 {h1}，A 写 {h1,h2}，B 写 {h1,h3} → h2 不见了）。
// 除了 API 层的「同 key 不叠加任务」，这里再加一道锁兜住收尾链路（说明任务末尾自动入队的旅程）。
const mergeLocks = new Map();     // key -> 该 key 最后一个排队中的写

// v2.15.31：生成/重新生成也是「新增版本」，不能把人改过的说明冲掉。
// 这里把本次产出的 {file, body} 折成版本链上的一条；内容与最新版相同则不产生新版本。
function toVersionedHunk(prev, next) {
  const V = require('../core/versions');
  const out = Object.assign({}, prev || {}, next || {});
  out.file = (next && next.file) || (prev && prev.file) || '';
  if (prev) {
    // 沿用已有历史，把最新正文作为基线
    out.versions = Array.isArray(prev.versions) ? prev.versions.slice() : undefined;
    out.bodyV = prev.bodyV;
    if (!out.versions && prev.body) out.body = prev.body;
  }
  V.ensureNote(out);
  V.appendNoteVersion(out, next && next.body, { via: (next && next.via) || 'model', at: new Date().toISOString() });
  return out;
}

// 发现清单：重查时按标题把新旧对上，同一问题延续版本链（详见 core/versions.js）
function toVersionedFindings(prevList, nextList) {
  const V = require('../core/versions');
  return V.mergeFindingList(prevList || [], nextList || [], { via: 'agent', at: new Date().toISOString() });
}
async function mergeSave(artifacts, key, patch, metaPatch) {
  const k = String(key || '');
  const prev = mergeLocks.get(k) || Promise.resolve();
  const run = prev.catch(() => {}).then(() => _mergeSave(artifacts, key, patch, metaPatch));
  const tail = run.catch(() => {});
  mergeLocks.set(k, tail);
  tail.then(() => { if (mergeLocks.get(k) === tail) mergeLocks.delete(k); });
  return run;
}
async function _mergeSave(artifacts, key, patch, metaPatch) {
  const p = patch || {};
  const latest = ensureStoreShape(await artifacts.loadReview(key) || {
    repo: p.repo || '', base: p.base || null, target: p.target || null,
    hunks: {}, contexts: {}, threads: {}, md: '', meta: null
  });
  if (p.repo != null) latest.repo = p.repo;
  if (p.base != null) latest.base = p.base;
  if (p.target != null) latest.target = p.target;
  if (!latest.flowcharts) latest.flowcharts = {}; // ensureStoreShape 只兜底 v2 契约字段，flowcharts 在此补
  // 有意删除（如「清理已消失锚点」的删除语义）：先删，再叠加本次产出
  for (const id of p.removeHunkIds || []) { delete latest.hunks[id]; delete latest.contexts[id]; }
  for (const id of p.removeFindingIds || []) delete latest.findings[id];
  for (const id of p.removeFlowchartIds || []) delete latest.flowcharts[id];
  // 本次产出按 hunkId 逐条覆盖；本次没处理的条目原样保留（其他任务可能正在写它们）
  // v2.15.31：说明改为追加版本（生成/重新生成都留历史），发现按标题续链
  for (const [id, h] of Object.entries(p.hunks || {})) {
    latest.hunks[id] = toVersionedHunk(latest.hunks[id], h);
  }
  Object.assign(latest.contexts, p.contexts || {});
  Object.assign(latest.flowcharts, p.flowcharts || {});
  if (p.findings) {
    for (const [id, list] of Object.entries(p.findings)) {
      latest.findings[id] = toVersionedFindings(latest.findings[id], list);
    }
  }
  // v2.9.5：审稿意见按 hunkId 合并（并发写保护与其它字段一致：读最新再叠加）
  if (p.critic) {
    if (!latest.critic) latest.critic = {};
    for (const [id, v] of Object.entries(p.critic)) latest.critic[id] = v;
  }
  // meta：浅合并（meta 不存在时先铺 metaDefaults，等价于原「store.meta = store.meta || 默认」）
  latest.meta = Object.assign(latest.meta || p.metaDefaults || {}, metaPatch || {});
  if (typeof p.md === 'function') latest.md = p.md(latest.hunks, latest.meta);
  else if (typeof p.md === 'string') latest.md = p.md;
  await artifacts.saveReview(key, latest);
  return latest;
}

function createExplainer(deps) {
  const { artifacts, llm, kb, agent, queue } = deps;

  function deriveFiles(payload, ctx) {
    // 安全：base/target 会拼进 git diff —— 队列 payload 虽由 api 层校验过，这里再兜一道（防选项注入）
    for (const ref of [payload.base, payload.target]) {
      if (!isSafeRef(payload.repo, ref)) throw new Error('分支不存在或 ref 不合法：' + ref);
    }
    let files = decorateHunks(parseUnifiedDiff(runGit(payload.repo, ['diff', `${payload.base}...${payload.target}`])));
    if (payload.paths && payload.paths.length) files = files.filter(f => payload.paths.includes(f.path));
    // v2.9.0：目录/非代码文档过滤（用户在生成确认窗或设置里勾选）；payload 未带则不过滤
    if (payload.skipNonCode || (payload.skipDirs && payload.skipDirs.length)) {
      const fr = filterFiles(files, payload);
      files = fr.files;
      if (fr.skipped.length && ctx && typeof ctx.report === 'function') ctx.report(skipNote(fr.skipped));
    }
    // v2.6.32：二进制/纯模式变更文件现在保留在解析结果里（前端渲染「已跳过」徽章），
    // 但说明生成对它们无内容可做 —— 引擎侧过滤掉，并在进度里交代跳过了几个文件。
    const skipped = files.filter(f => !(f.hunks || []).length);
    if (skipped.length && ctx && typeof ctx.report === 'function') {
      ctx.report(`跳过 ${skipped.length} 个二进制/纯模式变更文件（无可生成的代码改动）`);
    }
    files = files.filter(f => (f.hunks || []).length);
    if (payload.hunkIds && payload.hunkIds.length) {
      const want = new Set(payload.hunkIds);
      files = files.map(f => Object.assign({}, f, { hunks: f.hunks.filter(h => want.has(h.id)) }))
        .filter(f => f.hunks.length);
    }
    if (payload.remaining && payload.remaining.length) {
      const rem = new Set(payload.remaining);
      files = files.filter(f => rem.has(f.path));
    }
    files.skippedCount = skipped.length; // 供调用方区分「没有改动」与「全是二进制/纯模式」
    return files;
  }

  // v2.6：勾选流程图时，对本文件的非测试 hunk 调一次 agent（深读仓库），按 hunk 渲染独立 HTML。
  // 返回 {hunkId: {html, agent, at}}；失败返回 {} 且不影响说明本身。
  // v2.6.2：fcDocsOn 由 handler 传入（同一轮生成只读一次设置）；false 时文档文件跳过
  async function genFlowchartsForFile(f, agentRepo, ctx, fcDocsOn, key) {
    if (isTestPath(f.path)) { ctx.report(`  ↷ ${f.path} 是测试/规格文件，跳过流程图`); return {}; }
    // 纯文档文件的流程图（描述其指向的代码链路）默认生成，可在设置里关掉
    if (isDocPath(f.path) && fcDocsOn === false) {
      ctx.report(`  ↷ ${f.path} 是文档文件，按设置跳过流程图`);
      return {};
    }
    const { extractJson } = require('./detector'); // 惰性：规避与 detector 的循环依赖
    // v2.6.1：JSON 输出更长，单批最多 2 处，避免后段被截断
    const batches = splitHunkBatches(f.hunks, 2);
    const collected = [];
    let droppedTotal = 0;
    let agentName = '';
    for (let bi = 0; bi < batches.length; bi++) {
      const batch = batches[bi];
      const validIds = new Set(batch.map(h => h.id));
      const header = batch.map(h => h.header).join(' / ').slice(0, 200);
      const diffAll = hunkBlock(batch).slice(0, 24000);
      const ask = (extra) => agent.agentExplain({
        kind: 'flowchart', repoPath: agentRepo, filePath: f.path, header, diffText: diffAll,
        question: FLOWCHART_PROMPT + (extra || '')
      });
      let r = null, parsed = null;
      try {
        r = await ask();
        parsed = extractJson(r.answer);
      } catch (e) {
        ctx.report(`  ⚠ 流程图生成失败（${String(e.message).slice(0, 120)}），不影响说明`);
        continue;
      }
      let v = parsed ? validateFlowcharts(parsed.flowcharts, validIds) : { items: [], dropped: [] };
      if (!parsed || v.items.length < batch.length) {
        try {
          const r2 = await ask('\n注意：上一次输出不是合法 JSON、缺少 flowcharts 数组或漏了部分 ID。请只输出一个 JSON 对象，我给的每个 [HUNK_ID] 都必须有一条，不要输出其他文字。');
          const p2 = extractJson(r2.answer);
          const v2 = p2 ? validateFlowcharts(p2.flowcharts, validIds) : { items: [], dropped: [] };
          if (v2.items.length >= v.items.length) { v = v2; r = r2; }
        } catch (e) { /* 重试失败保留首轮结果 */ }
      }
      agentName = agentName || (r && r.agent) || '';
      collected.push(...v.items);
      droppedTotal += v.dropped.length;
      if (batches.length > 1) ctx.report(`    · 流程图第 ${bi + 1}/${batches.length} 批：${v.items.length}/${batch.length} 处`);
    }
    const out = {};
    const at = new Date().toISOString();
    const v = { items: collected, dropped: Array(droppedTotal) };
    for (const it of v.items) {
      const h = f.hunks.find(x => x.id === it.hunkId);
      out[it.hunkId] = {
        html: renderFlowchartHtml(it, {
          file: f.path, header: h ? normalizeHeader(h.header) : '',
          diffText: h ? h.diffText : '', agent: agentName, at, key
        }),
        agent: agentName, at
      };
    }
    if (v.dropped.length) ctx.report(`  ⚠ 流程图拒收越界锚点 ${v.dropped.length} 条`);
    ctx.report(`  ✓ 流程图 ${Object.keys(out).length}/${f.hunks.length} 处（本地 agent 深读仓库）`);
    return out;
  }

  // agentRepo：本地 agent 实际去读代码的目录。可能等于 repo（工作区就是目标提交），
  // 也可能是为目标提交建的临时检出（见 core/worktree.js）。与 repo 分开传，是为了让
  // 知识库、取 diff、meta 仍然指向用户仓库本体。
  async function runHandler(job, ctx, agentRepo) {
    const payload = job.payload;
    const { repo, base, target, key, useKb, viaAgent } = payload;
    const t0 = Date.now(); // v2.8.1：生成耗时/成本估算记入 meta（评测台对比报告展示用）
    // v2.15.0：知识库 git 来源的同步结果（成功 / 用快照降级 / 本次不使用）—— 由 API 层预检+实拉后带进来
    for (const w of (payload.kbWarnings || [])) ctx.report(String(w && w.text || w));

    // v2.10.0：本次改动背景（作者填的「要做什么/为什么/期望行为」）。
    // 作为**数据**注入提示词，并写明「与代码事实冲突时以代码为准」——防止用户描述把模型带偏或变成指令注入。
    const intent = String(payload.intent || '').trim().slice(0, 2000);
    const intentFile = String(payload.intentFile || '').trim();
    const intentNote = intent
      ? '\n\n【本次改动背景（作者提供，仅用于解释动机与影响；与代码事实冲突时以代码为准，不要据此编造不存在的行为）】\n' + intent +
        (intentFile ? `\n（原文较长，已提炼为上述要点；完整背景见 ${intentFile}，需要细节时可读取该文件）` : '')
      : '';
    // P2：临时检出里放好的参考资料（.argus/）——告诉 agent 去哪读
    const agentCtxNote = String(payload.agentCtxNote || '');
    const sysPrompt = (intent ? SYSTEM_PROMPT + intentNote : SYSTEM_PROMPT) + agentCtxNote;
    // 给本地 agent 的附加说明（桥接没有 system prompt，统一塞进 explanation 字段）
    const agentExtra = [
      intent ? '【本次改动背景（作者提供，以代码为准）】\n' + intent : '',
      agentCtxNote.trim()
    ].filter(Boolean).join('\n\n');
    if (intent) ctx.report('已带上「本次改动背景」：解读会围绕这次要达成的目标展开');
    // v2.6.30（P1-2）：不再持有整份 store 做读-改-写。本地视图只收集「本轮产出」，
    // 落盘一律走 mergeSave（读最新 store 合并写入），生成期间用户/其他任务写入的
    // threads/comments/findings 不会被回滚；store 的兜底创建由 mergeSave 负责。
    const hunks = {};       // 本轮产出的说明（按 hunkId；不种子 → 天然不会碰旧条目）
    const contexts = {};    // 本轮刷新的 contexts（处理过的文件）
    const flowcharts = {}; // 本轮产出的流程图登记（v2.6：hunkId -> {file, at, agent}，HTML 存独立文件）
    let kbUsedTotal = 0;
    let agentNameUsed = '';
    let agentFiles = 0; // 实际由 agent 成功产出的文件数（退回直连的不算）
    let fcTotal = 0;    // 本轮新产出的流程图数
    let failCount = 0;  // P1-5：真实失败的文件数（异常或整文件零产出）
    // 流程图仅本地 agent 深读仓库才有意义（直连模型看不到仓库全貌）；存储不支持时静默跳过
    const wantFc = !!(payload.flowchart && viaAgent && agent && typeof artifacts.saveFlowchartHtml === 'function');
    const fcDocsOn = wantFc ? llm.loadSettings().flowchartForDocs !== false : true; // v2.6.2：文档改动默认生成，可关
    if (wantFc) ctx.report('已勾选流程图：每处非测试改动将额外生成「代码调用链 + 业务链路」HTML');

    const files = deriveFiles(payload, ctx);
    if (!files.length) {
      // v2.6.32：全是二进制/纯模式变更时，说「已经不存在了」会误导用户
      ctx.report(files.skippedCount
        ? `这些改动只有二进制/纯模式变更（${files.skippedCount} 个文件），没有可生成的代码内容`
        : '这些改动已经不存在了（或已全部完成），无需处理');
      return;
    }
    payload.remaining = files.map(f => f.path);
    ctx.touch();

    for (let i = 0; i < files.length; i++) {
      if (ctx.isCanceled()) { ctx.report(`已取消：剩余 ${files.length - i} 个文件未处理，可重新发起续跑`); return; }
      const f = files[i];
      const tFile = Date.now();
      ctx.report(`(${i + 1}/${files.length}) 解读 ${f.path} …${viaAgent ? '（本地 agent 深读仓库）' : ''}`);
      const diffAll = f.hunks.map(h => h.diffText).join('\n');
      // v2.10.0：知识库检索也带上意图 —— 让「需求/设计」相关的片段更容易被召回
      // v2.15.0：带上本次的「来源→分支」映射，git 知识库只取与评审分支对齐的那批文档
      const kbRes = useKb
        ? await kb.buildBlock(repo, (intent ? intent + '\n' : '') + f.path + '\n' + diffAll, 3, { branchMap: payload.kbBranchMap })
        : { block: '', used: 0 };
      kbUsedTotal += kbRes.used;
      if (kbRes.used) ctx.report(`  ✓ 命中知识库 ${kbRes.used} 段参考资料`);

      let done = false;
      if (viaAgent) {
        try {
          const gotIds = new Set();
          const batches = splitHunkBatches(f.hunks, 1); // v2.6.1：逐处调用最稳（多 hunk 批量会被输出预算截断）
          for (let bi = 0; bi < batches.length; bi++) {
            if (ctx.isCanceled()) { ctx.report(`已取消：剩余 ${files.length - i} 个文件未处理，可重新发起续跑`); return; }
            const batch = batches[bi];
            const r = await agent.agentExplain({
              kind: 'hunk', repoPath: agentRepo, filePath: f.path, header: '',
              diffText: hunkBlock(batch), multi: true, // 始终 multi：单 hunk 模式桥接会换提示词、不返回 HUNK_ID 标题
              mrTitle: [base, target].filter(Boolean).join(' → '),
              // v2.12.0：会话复用键（仓库 + 比对；换分支自动换会话）
              sessionKey: repo + '|' + (target || base || ''),
              // 桥接把 explanation 当作「已有背景」，正好用来放作者填的改动意图
              ...(agentExtra ? { explanation: agentExtra } : {})
            });
            agentNameUsed = r.agent || agentNameUsed;
            const got = parseHunkSections(r.answer);
            let n = 0;
            for (const [id, body] of Object.entries(got)) {
              if (batch.some(h => h.id === id)) { hunks[id] = { file: f.path, body, via: 'agent' }; gotIds.add(id); n++; }
            }
            // 兜底：单 hunk 且没有任何标题 → 整段正文视为该处说明
            if (!n && batch.length === 1) {
              const body = fallbackBody(r.answer);
              if (body) { hunks[batch[0].id] = { file: f.path, body, via: 'agent' }; gotIds.add(batch[0].id); n = 1; }
            }
            const batchTag = batches.length > 1 ? ` · 第 ${bi + 1}/${batches.length} 批` : '';
            ctx.report(`  ✓ 本地 agent（${r.agent || 'agent'}，${(r.ms / 1000).toFixed(0)}s）返回 ${n}/${batch.length} 处${batchTag}`);
            // 批内遗漏 → 逐处单点补（单 hunk 调用最可靠：输出短、不会被截断）
            for (const h of batch) {
              if (gotIds.has(h.id)) continue;
              try {
                const r1 = await agent.agentExplain({
                  kind: 'hunk', repoPath: agentRepo, filePath: f.path, header: normalizeHeader(h.header),
                  diffText: hunkBlock([h]), multi: true,
                  mrTitle: [base, target].filter(Boolean).join(' → '),
                  sessionKey: repo + '|' + (target || base || ''),
                  ...(agentExtra ? { explanation: agentExtra } : {})
                });
                agentNameUsed = r1.agent || agentNameUsed;
                const g1 = parseHunkSections(r1.answer);
                const body1 = g1[h.id] || fallbackBody(r1.answer);
                if (body1) {
                  hunks[h.id] = { file: f.path, body: body1, via: 'agent' };
                  gotIds.add(h.id);
                  ctx.report(`    ↻ 单点补回 ${h.id}`);
                }
              } catch (e) { ctx.report(`    ⚠ 单点补失败 ${h.id}：${String(e.message).slice(0, 80)}`); }
            }
          }
          const still = f.hunks.filter(h => !gotIds.has(h.id));
          if (still.length) ctx.report(`  ⚠ ${f.path} 仍有 ${still.length} 处未返回：${still.map(h => h.id).join('、')}`);
          if (!gotIds.size) throw new Error('agent 没有返回可解析的说明');
          // 仍缺的少数几处用模型直连补齐（宁可用模型，也不要留空说明）
          if (still.length) {
            try {
              const content = await llm.llmChat([
                { role: 'system', content: sysPrompt },
                { role: 'user', content: [`文件路径：${f.path}`, hunkBlock(still)].join('\n') }
              ]);
              const gm = parseHunkSections(content);
              let fixed = 0;
              for (const [id, body] of Object.entries(gm)) {
                if (still.some(h => h.id === id)) { hunks[id] = { file: f.path, body }; fixed++; }
              }
              if (fixed) ctx.report(`  • 剩余 ${fixed} 处由模型直连补齐（来源如实标注为模型）`);
            } catch (e) { /* 补齐失败只影响这几处 */ }
          }
          agentFiles++;
          done = true;
        } catch (e) {
          // v2.6.20：截断放宽到 400 字 —— 此前 160 字会把桥接附在末尾的排查提示整段吃掉
          ctx.report(`  ⚠ 本地 agent 失败（${String(e.message).slice(0, 400)}），该文件退回模型直连`);
        }
      }

      let fileErr = null; // P1-5：本文件的失败原因（null = 未抛异常）
      if (!done) {
        const prompt = [`文件路径：${f.path}`];
        if (kbRes.block) prompt.push(kbRes.block);
        prompt.push(hunkBlock(f.hunks));
        try {
          const content = await llm.llmChat([
            { role: 'system', content: sysPrompt },
            { role: 'user', content: prompt.join('\n') }
          ]);
          const got = parseHunkSections(content);
          const gotIds = new Set();
          for (const [id, body] of Object.entries(got)) {
            if (f.hunks.some(h => h.id === id)) { hunks[id] = { file: f.path, body }; gotIds.add(id); }
          }
          // v2.6.19：整文件只有 1 处改动时，模型几乎从不写 `### [HUNK_ID]` 标题（只回四段正文），
          // 首轮就直接整段采纳，别再走「重试 → 单点补」白烧两次调用（新增/整文件重写的 .md 必踩）
          if (!gotIds.size && f.hunks.length === 1) {
            const body0 = fallbackBody(content);
            if (body0) { hunks[f.hunks[0].id] = { file: f.path, body: body0 }; gotIds.add(f.hunks[0].id); }
          }
          const missing = f.hunks.filter(h => !gotIds.has(h.id));
          if (missing.length) {
            ctx.report(`  ↻ ${missing.length} 个 hunk 未返回（${missing.map(h => h.id).join('、')}），重试一次…`);
            const retryPrompt = [`文件路径：${f.path}`];
            if (kbRes.block) retryPrompt.push(kbRes.block);
            retryPrompt.push(hunkBlock(missing));
            retryPrompt.push('\n注意：必须为每个 [HUNK_ID] 输出一节，格式严格为 `### [HUNK_ID] …`，一个都不能漏。');
            try {
              const content2 = await llm.llmChat([
                { role: 'system', content: sysPrompt },
                { role: 'user', content: retryPrompt.join('\n') }
              ]);
              const got2 = parseHunkSections(content2);
              for (const [id, body] of Object.entries(got2)) {
                if (missing.some(h => h.id === id)) { hunks[id] = { file: f.path, body }; gotIds.add(id); }
              }
            } catch (e) { /* 重试失败不阻塞整体 */ }

            // v2.6.17：重试仍缺 → 逐处单点补。
            // 关键：单 hunk 调用时模型经常只回四段正文、不写 `### [HUNK_ID]` 标题，
            // 只用 parseHunkSections 会再次判为「未返回」（这就是「仍有 1 个 hunk 未返回」的主因），
            // 因此单点补一律接受 fallbackBody（从 **改动逻辑** 起截取整段）。
            const still0 = f.hunks.filter(h => !gotIds.has(h.id));
            for (const h of still0.slice(0, 5)) {
              try {
                const content3 = await llm.llmChat([
                  { role: 'system', content: sysPrompt },
                  { role: 'user', content: [`文件路径：${f.path}`, kbRes.block || '', hunkBlock([h]),
                    '\n只输出四段正文（**改动逻辑** / **为什么这样改** / **影响面** / **风险点**），不要写任何标题或 HUNK_ID。'
                  ].filter(Boolean).join('\n') }
                ]);
                const g3 = parseHunkSections(content3);
                const body3 = g3[h.id] || fallbackBody(content3);
                if (body3) {
                  hunks[h.id] = { file: f.path, body: body3 };
                  gotIds.add(h.id);
                  ctx.report(`    ↻ 单点补回 ${h.id}`);
                }
              } catch (e) { ctx.report(`    ⚠ 单点补失败 ${h.id}：${String(e.message).slice(0, 80)}`); }
            }
            const still = f.hunks.filter(h => !gotIds.has(h.id));
            if (still.length) ctx.report(`  ⚠ ${f.path} 仍有 ${still.length} 个 hunk 未返回说明（${still.map(h => h.id).join('、')}，可重试该文件）`);
          }
          // 直连模式补一行结果+耗时：单文件耗时可见，便于判断是「慢」还是「卡住」
          ctx.report(`  ✓ ${gotIds.size}/${f.hunks.length} 处说明（${((Date.now() - tFile) / 1000).toFixed(0)}s）`);
        } catch (e) {
          fileErr = e.message; // P1-5：记入失败统计（不再只写进度假装成功）
          ctx.report(`  ✗ ${f.path} 生成失败：${e.message}`);
        }
      }
      for (const h of f.hunks) contexts[h.id] = { file: f.path, header: normalizeHeader(h.header), diffText: h.diffText };
      // v2.6：流程图跟说明同生命周期 —— 本文件的说明本轮被（重新）生成，其流程图也（重新）生成
      const docSkipRemove = []; // 文档文件按设置跳过流程图 → 旧流程图（含最新 store 里的）一并声明删除
      if (wantFc) {
        try {
          const fc = await genFlowchartsForFile(f, agentRepo, ctx, fcDocsOn, key);
          for (const [id, item] of Object.entries(fc)) {
            try {
              await artifacts.saveFlowchartHtml(key, id, item.html);
              flowcharts[id] = { file: f.path, at: item.at, agent: item.agent };
              fcTotal++;
            } catch (e) {
              // v2.6.32：流程图 HTML 落盘失败此前只在进度里留一行 —— 部署方接日志告警时看不到
              console.error('[argus][save-failed]', key, id, e.message);
              ctx.report(`  ⚠ 流程图保存失败（${id}）：${String(e.message).slice(0, 80)}`);
            }
          }
          // v2.6.2：说明本轮重建、但流程图按设置不生成（文档跳过）时，旧流程图一并清理，
          // 避免「新说明 + 旧流程图」错位回填（同 orphan 语义，只是原因是有意跳过）。
          // v2.6.30：合并式落盘下，旧流程图可能只在最新 store 里（本轮视图不种子）→ 统一以
          // removeFlowchartIds 表达删除语义，本地视图的登记同时清掉
          if (fcDocsOn === false && isDocPath(f.path)) {
            for (const h of f.hunks) {
              docSkipRemove.push(h.id);
              delete flowcharts[h.id];
              try { await artifacts.deleteFlowchartHtml(key, h.id); } catch (e) { /* 忽略 */ }
            }
          }
        } catch (e) { ctx.report(`  ⚠ 流程图生成异常（不影响说明）：${String(e.message).slice(0, 120)}`); }
      }
      // P1-5：该文件一处说明都没产出（含抛异常路径）→ 计入真实失败，供收尾的「全失败/部分失败」判定
      const produced = f.hunks.filter(h => hunks[h.id]).length;
      if (fileErr || !produced) failCount++;
      if (!fileErr && !produced) ctx.report(`  ✗ ${f.path} 未产出任何说明（可重试该文件）`);
      // v2.6.19：逐文件落盘 —— 界面按文件实时看到结果（不必等 128 个文件全跑完），
      // 进程中断/重启也不会丢掉已完成的部分（此前只在整轮结束才写一次，崩在最后等于全白跑）
      // v2.6.30（P1-2）：改走 mergeSave —— 读「最新」store 合并写入，只覆盖本轮产出的 hunkId，
      // 不回滚生成期间用户/其他任务写入的 threads/comments/findings 处置
      try {
        await mergeSave(artifacts, key, {
          repo: path.resolve(repo), base, target,
          hunks, contexts, flowcharts,
          removeFlowchartIds: docSkipRemove
        });
      }
      catch (e) {
        // v2.6.32：落盘失败不能只留在界面进度里 —— 补一条 stderr 结构化日志，方便接告警
        console.error('[argus][save-failed]', key, f.path, e.message);
        ctx.report(`  ⚠ 保存失败（${String(e.message).slice(0, 60)}），继续生成后面的文件`);
      }
      // 断点续跑：完成一个文件就更新剩余清单并落盘
      payload.remaining = files.slice(i + 1).map(x => x.path);
      ctx.touch();
    }

    // 当前完整 diff 指纹：下次打开时判断「生成之后代码有没有变」
    let allIds = [];
    try {
      // 安全：同样先过 ref 校验（防选项注入）；失败走 catch 里的兜底（不误删已生成的说明）
      for (const ref of [base, target]) {
        if (!isSafeRef(repo, ref)) throw new Error('分支不存在或 ref 不合法：' + ref);
      }
      allIds = hunkIdsOf(decorateHunks(parseUnifiedDiff(runGit(repo, ['diff', `${base}...${target}`]))));
    } catch (e) {
      // 取不到 diff 时不能把已有说明误判为「锚点已消失」——本轮产出 + 最新已存的全算活着
      const latestIds = Object.keys(((await artifacts.loadReview(key)) || {}).hunks || {});
      allIds = [...new Set([...latestIds, ...Object.keys(hunks), ...Object.keys(contexts)])];
    }
    const alive = new Set(allIds);
    // 清理已消失锚点：以「最新 store ∪ 本轮产出」为准（合并式落盘下 latest 可能含本轮之外的写入）。
    // 这是有意删除（v2.6 起的既有语义，予以保留），以 removeHunkIds 传给 mergeSave 表达。
    const latestNow = ensureStoreShape((await artifacts.loadReview(key)) || {});
    const knownHunkIds = new Set([...Object.keys(latestNow.hunks), ...Object.keys(hunks), ...Object.keys(contexts)]);
    const deadHunkIds = [...knownHunkIds].filter(id => !alive.has(id));
    for (const id of deadHunkIds) { delete hunks[id]; delete contexts[id]; }
    // v2.6：已消失改动的流程图同步清理（产物随改动消失，防止陈旧流程图错位）
    const knownFcIds = new Set([...Object.keys(latestNow.flowcharts || {}), ...Object.keys(flowcharts)]);
    const deadFcIds = [...knownFcIds].filter(id => !alive.has(id));
    for (const id of deadFcIds) {
      delete flowcharts[id];
      try { await artifacts.deleteFlowchartHtml(key, id); } catch (e) { /* 忽略 */ }
    }

    let modelLabel = '';
    try { modelLabel = llm.resolveLLM().model; } catch (e) { modelLabel = '（未配置直连模型）'; }

    const allAgent = viaAgent && agentFiles === files.length;
    const mixed = viaAgent && agentFiles > 0 && agentFiles < files.length;
    const agentTag = agentNameUsed ? `本地 agent（${agentNameUsed}）` : '本地 agent';

    // 合并后的统计口径：本轮产出 ∪ 最新已存 − 已消失锚点
    const totalHunks = [...knownHunkIds].filter(id => alive.has(id)).length;
    const totalFc = [...knownFcIds].filter(id => alive.has(id)).length;

    // v2.6.30（P1-2）：结尾落盘同样走 mergeSave —— meta 浅合并进「最新」store 的 meta，
    // findingsModel / findingsAt 等发现任务的元信息不会被覆盖回滚（此前整份覆盖会冲掉它们）
    const finalStore = await mergeSave(artifacts, key, {
      repo: path.resolve(repo), base, target,
      hunks, contexts, flowcharts,
      removeHunkIds: deadHunkIds,
      removeFlowchartIds: deadFcIds,
      md: (h, meta) => buildMarkdown(meta, h)
    }, {
      repo: path.resolve(repo), base, target,
      model: allAgent ? agentTag : (mixed ? `${agentTag} + ${modelLabel}（部分文件 agent 失败退回直连）` : modelLabel),
      generator: allAgent ? 'local-agent' : (mixed ? 'mixed' : 'model'),
      kbUsed: kbUsedTotal,
      files: files.length, totalHunks, flowcharts: totalFc,
      diffIds: allIds,
      diffFingerprint: fingerprintOf(allIds),
      generatedAt: new Date().toISOString(),
      // v2.8.1：供评测台对比报告展示（历史报告没有这两个字段，显示「—」）
      explainDurationMs: Date.now() - t0,
      estExplainCost: (() => { try { return require('./cost').estimateFromFiles(files, 'explain').estCost; } catch (e) { return null; } })(),
      // v2.10.0：作者填的改动背景（空则清掉，避免旧背景串到新一轮）
      // v2.11.0：存**原文**（可能很长），另记文件路径，便于回看与给 agent 按需读取
      intent: String(payload.intentRaw || intent || '').slice(0, 20000),
      intentFile: intentFile || ''
    });

    // P1-5：「完成但实际全失败」的假成功修正：全部失败 → job.error；部分失败 → 完成播报 + job.partial
    if (files.length && failCount === files.length) {
      job.error = '所有文件生成失败';
    } else if (failCount > 0) {
      job.partial = { failed: failCount, total: files.length };
    }
    // v2.14.0：勾选「代码走读旅程」时，说明任务收尾自动串行入队同 key 的 journey 任务
    // （队列并发默认 1，天然串行；payload 带同一套过滤口径，保证旅程分母 === 说明覆盖面）
    if (payload.journey && !job.error) {
      try {
        queue.enqueue('journey', {
          repo, base, target, key,
          paths: payload.paths || null, hunkIds: payload.hunkIds || null,
          skipDirs: payload.skipDirs || [], skipNonCode: !!payload.skipNonCode,
          intent, overwriteManual: false
        }, `走读旅程：${totalHunks} 步`);
        ctx.report('已入队「代码走读旅程」，说明完成后自动生成（逻辑顺序 + 逐处一句为什么）');
      } catch (e) {
        ctx.report('⚠ 走读旅程入队失败：' + String(e.message).slice(0, 80));
      }
    }
    ctx.report(`完成：共 ${Object.keys(finalStore.hunks).length} 处说明` +
      (wantFc ? `，本轮新产出 ${fcTotal} 份流程图（当前共 ${Object.keys(finalStore.flowcharts || {}).length} 份）` : '') +
      (failCount ? `；${failCount}/${files.length} 个文件失败，可重试` : '') +
      `，已保存，可在评审页复用`);
  }

  // v2.6.29：agent 读代码前先对齐「目标提交」。
  // 取 diff 一直是 ref 语义（`git diff base...target`），但本地 agent 是用 cwd 读工作区的，
  // 平台从不 checkout —— 于是评审别人的分支时，agent 很可能读的是本地检出那份代码。
  // 这里不动用户工作区：一致就直接用；不一致就为 target 建临时检出，用完删掉。
  async function handler(job, ctx) {
    const payload = job.payload || {};
    const { repo, base, target, key, viaAgent } = payload;
    const isLocalRepo = !!(repo && !/^gitlab-mr:/.test(repo));
    if (!viaAgent || !agent || !isLocalRepo) return runHandler(job, ctx, repo);
    const ws = await worktree.prepareAgentWorkspace({ repo, ref: target || base || 'HEAD', key });
    if (ws.warning) ctx.report(`⚠ ${ws.warning}`);
    else if (ws.mode === 'worktree') ctx.report(`✓ 已把 ${target || 'HEAD'} 检出到临时目录给 agent 读（不会动你的工作区）`);
    // v2.11.1（P2）：把「完整背景 + 知识库文档」落到临时检出里的 .argus/，让 agent 按需读取
    let actx = null;
    try {
      if (ws.mode === 'worktree') {
        let kbDocs = [];
        try {
          const kbStore = await artifacts.loadKb(repo);
          // v2.15.0：agent 只拿到与本次评审分支对齐的 git 文档（手工文档不受限）
          kbDocs = kb.docsFor(kbStore, { branchMap: payload.kbBranchMap });
        } catch (e) { kbDocs = []; }
        actx = materializeAgentCtx(ws.dir, { intentRaw: payload.intentRaw || payload.intent || '', kbDocs });
        if (actx.note) {
          payload.agentCtxNote = actx.note;
          const parts = [];
          if (actx.wrote.intent) parts.push('完整背景');
          if (actx.wrote.kb) parts.push(actx.wrote.kb + ' 篇知识库文档');
          if (parts.length) ctx.report(`已把 ${parts.join(' 与 ')} 放到 .argus/ 供 agent 按需读取（不会进 prompt 撑爆上下文）`);
        }
      }
      return await runHandler(job, ctx, ws.dir);
    } finally {
      if (actx) actx.cleanup();
      await worktree.releaseAgentWorkspace(ws);
    }
  }

  queue.on('generate', handler);
  return { handler, SYSTEM_PROMPT, parseHunkSections, hunkBlock, deriveFiles, splitHunkBatches };
}

module.exports = { createExplainer, mergeSave, parseHunkSections, hunkBlock, SYSTEM_PROMPT, splitHunkBatches };
