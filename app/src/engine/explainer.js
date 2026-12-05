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
// v2.17：工具选择（id → 生成器）与「多生成器择优」的打分器。
// 这两者都只依赖纯函数 + 注入，不 require 本模块，因此可以顶层 require（不会形成循环依赖）。
const engineTools = require('./tools');
const explainpick = require('./explainpick');
// v2.27（规范第六章第②关）：说明侧的平台确定性校验（证据格式/路径/行号/能力越界）。
// 纯函数 + 只读 fs，零依赖，不会与任何模块形成循环依赖，可以顶层 require。
const evidenceCheck = require('./evidenceCheck');
// 注意：不能顶层 require('./detector') —— detector 也 require 本模块（hunkBlock），
// 顶层互相 require 会形成循环依赖、拿到半成品导出。extractJson 改为调用时惰性获取。

// v2.27（说明与检查角色分工规范 §2.2 / §2.3 / 契约第三章）：
// 说明从**四段式**扩为**五段式**（新增「一句话结论」在最前），并在五段之后要求一个
// **结构化证据块**。为什么必须加证据块：只有四段散文时，平台无法判断「这句断言有没有依据」，
// 择优只能退回比字数/比语气；有了 certainty + evidence，第②关（平台确定性校验）才能判死。
const SYSTEM_PROMPT =
  '你是资深代码评审助手。会给你同一文件内的若干处代码变更（diff hunk），' +
  '请对每个 hunk 输出一节，格式严格为：\n' +
  '### [HUNK_ID] 文件路径 @@ 头（原样保留我给的 HUNK_ID 与位置）\n' +
  '然后五段，每段一行：\n' +
  '**一句话结论**：一句话说清这处改动做了什么、意味着什么（不超过 40 字，不要复述下文）\n' +
  '**改动逻辑**：这段代码做了什么\n' +
  '**为什么这样改**：推断改动动机，不确定就写无法确定\n' +
  '**影响面**：可能影响的调用方/模块\n' +
  '**风险点**：潜在 bug、边界、并发、安全等\n' +
  '五段之后**再输出一个结构化证据块**（整节里唯一的结构化数据，用 ```json 围起来）：\n' +
  '```json\n' +
  '{"certainty":"confirmed|inferred|unknown","source":"agent|model",' +
  '"evidence":[{"kind":"code","path":"相对仓库根的路径","line":42,"quote":"文件里真实存在的一行"}]}\n' +
  '```\n' +
  '【certainty 怎么填（唯一口径）】\n' +
  '· confirmed：你**真的读过**该文件，且 evidence 里至少有 1 条 kind="code" 并带 path + line；\n' +
  '· inferred：只根据这段 diff 推断（看不到仓库、没打开过文件）；\n' +
  '· unknown：连 diff 也不足以判断（例如动机、影响面无法确定）。\n' +
  '**只有 diff、没有工具可用的那一方，绝对不许填 confirmed。** ' +
  '平台会做确定性校验：模型来源填 confirmed 一律降级为 inferred 并记录违规，' +
  'confirmed 却给不出 path:line 也会被降级。\n' +
  '【证据铁律】本平台只读：不编译、不执行、不跑测试、不起服务。因此：\n' +
  '· 禁止输出任何命令、命令输出、退出码（如 go test / npm test / make / pytest）；\n' +
  '· 禁止写「编译通过 / 编译失败 / 测试通过 / 测试失败 / 运行时如何」这类结论；' +
  '确实涉及只能写成条件句并标 inferred 或 unknown，例：「按源码看缺少 import，需编译验证」；\n' +
  '· evidence 的 quote 必须是文件里真实存在的片段，不许自己造句，更不许放命令输出。\n' +
  '用中文，客观、克制，不要编造 diff 中不存在的逻辑。\n' +
  // v2.27（契约 §6 第 2 条，原为 P0 违约）：原句「你可以读取仓库里的任意文件」对
  // **模型直连**是假的 —— 它没有任何工具，被这样授权后必然编造调用方。
  // 现在按「有没有工具」分口径：有工具就真去读，没工具就如实标 inferred。
  '【取证范围】如果你有工具并且真的读过仓库（拿得到 path:line），写「影响面」时请去看真实调用方，' +
  'evidence 里给出你读到的文件与行号；如果你只看到上面这段 diff（模型直连、无工具），' +
  '就不要假装读过仓库 ——「影响面」如实写「无法确定」，certainty 填 inferred 或 unknown。\n' +
  '输出约定（必须遵守）：第一个字符起就是 `### [HUNK_ID] …` 章节；不要输出任何思考过程、工具调用说明、前言或总结；' +
  '我给了几个 HUNK_ID 就必须输出几节，一节都不能少；每节五段各一行加一个证据块，不要写大段散文。';

// v2.6.1：解析器兼容 agent 实际输出的多种写法（严格按「### [id]」解析会大量漏检）：
//   ### [5360409d] path @@ …   /  ### 5360409d path @@ …（无方括号，claude 常见）
//   ## `5360409d`  /  ### **[5360409d]**  /  HUNK_ID: 5360409d
// v2.20.2（用户截图）：说明正文里混进了 agent 的工具调用轨迹。
// 现场长这样（右侧抽屉直接渲染给用户看）：
//   < | | DSL | | calls>
//   < | | DSL | | invoke name="bash">
//   < | | DSL | | parameter name="command" string="true">cd /repo 2>/dev/null || cd .; pwd; ls; cat go.mod...
// 根因：这一轮 agent 没给出结构化正文，fallbackBody 把**整段原始输出**兜底成了正文。
// 为什么在写产物之前清（而不是在界面渲染时清）：同一份 body 会在说明卡、抽屉、放大态、
// 导出 HTML / AI_REVIEW.md 四个地方渲染 —— 只在前端补一处，另外三处继续脏。
//
// 清洗规则（宁少切不多切：正文是给人看的，删错了比留一点痕迹更糟）：
//   ① 整行工具调用标记（含 DSL / invoke name= / parameter name=）→ 删行；
//   ② 只在「代码块之外」动手，``` 里的命令是用户内容，绝不能删；
//   ③ 纯轨迹 → 返回空串，让上层判「这一处没生成」，而不是写一条垃圾进产物。
// 现场实际标记是 `<||DSML||invoke name="bash">`（截图放大确认），也兼容 DSML/DSL 缩写与零散竖线写法
const TRACE_LINE_RE = new RegExp([
  '\\bDSML?\\b',                                  // DSML / DSL 字样（含 <||DSML|| 形式）
  '^\\s*<\\s*[/|]?\\s*\\|?\\s*(invoke|parameter|calls)\\b',   // 行首的容器标签
  'string="(true|false)"\\s*>'                      // 参数结束标签（工具调用专有）
].join('|'), 'i');
// agent 的典型探查命令：cd /repo、pwd; ls、cat go.mod、grep -n ... --include=*.go
const PROBE_CMD_RE = /(^|[\s;|&])(cd\s+\/repo|pwd\s*;|cat\s+go\.mod|ls\s+\*\.go|grep\s+-n\s+["'][^"']*["'])/;

function stripTraceLines(text) {
  const lines = String(text || '').split('\n');
  const out = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) { inFence = !inFence; out.push(line); continue; }
    if (inFence) { out.push(line); continue; }                       // 代码块内原样保留
    if (TRACE_LINE_RE.test(line)) continue;                          // ① 工具调用标记行
    if (PROBE_CMD_RE.test(line) && /<[^>]*>|string="true"/.test(line)) continue;  // ② 带标记的探查命令行
    out.push(line);
  }
  return out.join('\n');
}

/**
 * 把 agent 原始输出收拾成「能给人看的说明正文」。
 * @param {string} raw
 * @returns {string} 清洗后的正文；只剩轨迹时返回 ''。
 */
function cleanAgentTrace(raw) {
  let s = stripTraceLines(raw);
  // 标记行删完常留下成串空行和残缺的尖括号碎片，收一下
  s = s.replace(/^\s*<[^>\n]{0,60}>\s*$/gm, '');
  s = s.replace(/\n{3,}/g, '\n\n').trim();
  // 只剩标点/空白（例如 `</| |DSL| |calls>` 被拆碎后的余渣）→ 视为没有正文
  const meaningful = s.replace(/[<>\|\/\s\-_*:;,.`~=+·—]/g, '');
  if (!meaningful) return '';
  return s;
}

// v2.27（规范 §2.3 / 契约第二章）：逐处解析现在返回**正文 + 证据块**。
// 为什么要新函数而不是改 parseHunkSections 的返回类型：parseHunkSections 在 detector / api /
// 单测里被大量当「{id: 字符串}」用（run_tests.js 等），改类型等于悄悄改契约。
// 因此保留旧函数（只返回正文、且已剥掉证据块，老调用方行为不变），新增 *Full 版本给本模块用。
function parseHunkSectionsFull(content) {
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
    const raw = s.slice(uniq[i].bodyStart, end);
    // 证据块是给平台校验的，不能留在给人看的正文里（否则说明卡里会出现一整段 JSON）
    const ev = evidenceCheck.parseEvidenceBlock(raw);
    // v2.20.2：结构化段落里同样可能混进 agent 轨迹（不是只有兜底路径会中招）
    const body = cleanAgentTrace(evidenceCheck.stripEvidenceBlock(raw));
    if (!body) continue;   // 与旧行为一致：没有正文 = 这一处没生成
    out[uniq[i].id] = {
      body,
      certainty: ev.certainty,
      source: ev.source,
      evidence: ev.evidence,
      hasEvidenceBlock: ev.hasEvidenceBlock
    };
  }
  return out;
}

// 向后兼容入口：只返回正文（老产物没有证据块时逐字等价于旧实现）
function parseHunkSections(content) {
  const full = parseHunkSectionsFull(content);
  const out = {};
  for (const [id, sec] of Object.entries(full)) out[id] = sec.body;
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

// 单 hunk 调用时 agent 可能只回正文、不写 HUNK_ID 标题（桥接单 hunk 提示词导致）：
// 这种输出本身是合格的说明，直接整段采纳，并从「**一句话结论**」（v2.27 五段式）或
// 「**改动逻辑**」（老四段式）起截掉前面的过程叙述 —— 两种都要认，否则升级当天
// 老格式的兜底路径会把「好的第一步」连同前言一起留下。
function fallbackBody(answer) {
  const s = cleanAgentTrace(evidenceCheck.stripEvidenceBlock(answer));
  if (!s) return '';
  const heads = ['**一句话结论**', '**改动逻辑**'];
  let i = -1;
  for (const h of heads) {
    const k = s.indexOf(h);
    if (k >= 0 && (i < 0 || k < i)) i = k;
  }
  return i >= 0 ? s.slice(i).trim() : s;
}

// 兜底路径（单处、无 HUNK_ID 标题）也要带证据块 ——
// 否则 agent 明明给了 path:line，经兜底一过就丢了，产物只能标 inferred（证据白给）。
function fallbackSection(answer) {
  const body = fallbackBody(answer);
  if (!body) return null;
  const ev = evidenceCheck.parseEvidenceBlock(answer);
  return { body, certainty: ev.certainty, source: ev.source, evidence: ev.evidence, hasEvidenceBlock: ev.hasEvidenceBlock };
}

// 把「解析出来的一节」折成产物里的 hunk 记录（正文 + 证据元信息）。
// 证据元信息只在真有证据块时才写，避免给老产物塞一堆空字段。
function noteOf(file, sec, via) {
  const body = (sec && sec.body) || '';
  if (!body) return null;
  const out = { file, body };
  if (via) out.via = via;
  if (sec && sec.hasEvidenceBlock) {
    out.certainty = sec.certainty;
    out.source = sec.source;
    out.evidence = sec.evidence;
  }
  return out;
}

// 从产物记录里取回「待校验的证据三元组」（老产物没有证据块 → hasEvidenceBlock=false）
function evOf(note) {
  const n = note || {};
  const has = !!(n.certainty || (Array.isArray(n.evidence) && n.evidence.length));
  return {
    certainty: n.certainty,
    source: n.source,
    evidence: Array.isArray(n.evidence) ? n.evidence : [],
    hasEvidenceBlock: has
  };
}

// 把平台校验结果写到产物记录上。
// 只留 code/severity/message：violations 会随产物落到 store 里，不该带 fs 细节撑大体积。
function attachCheck(note, evr) {
  const n = note || {};
  const r = evr || {};
  n.certainty = r.certainty;
  n.source = r.source;
  n.evidence = Array.isArray(r.evidence) ? r.evidence.map(e => ({
    kind: e.kind, path: e.path,
    ...(e.line != null ? { line: e.line } : {}),
    ...(e.startLine != null ? { startLine: e.startLine } : {}),
    ...(e.endLine != null ? { endLine: e.endLine } : {}),
    ...(e.quote ? { quote: e.quote } : {})
  })) : [];
  const stats = r.stats || {};
  n.evidenceCheck = {
    ok: !!r.ok,
    certainty: r.certainty,
    declared: r.declared || '',
    downgraded: !!r.downgraded,
    reason: r.reason || '',
    violations: (r.violations || []).map(v => ({ code: v.code, severity: v.severity, message: v.message })),
    stats: {
      total: Number(stats.total) || 0, kept: Number(stats.kept) || 0,
      code: Number(stats.code) || 0, fake: Number(stats.fake) || 0
    }
  };
  return n;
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
  const ts = require('../core/taskstate');
  // BugFix(MR)：产物身份 repo。MR 评审的产物挂在**逻辑标识**（gitlab-mr:<pid>!<iid>）下，
  // 而运行期 payload 里的 repo 是本地 clone 路径 —— 由调用方用 p.storeRepo 指明身份：
  //  · 已有产物：身份一旦是 gitlab-mr: 就永不覆盖（本地路径不能顶掉身份，否则 /api/files 的 MR 分支、
  //    /api/gitlab/open 都认不出这份产物，找不回正文、MR 徽章/回写也失效）；
  //  · 新建产物：直接用身份 repo 兜底建，否则新建出来就是「本地路径身份」的孤儿产物。
  // 本地仓库产物（storeRepo 为空）口径一字未变：repo 仍是真实仓库路径。
  const identityRepo = p.storeRepo != null ? p.storeRepo : p.repo;
  const latest = ensureStoreShape(await artifacts.loadReview(key) || {
    repo: identityRepo || '', base: p.base || null, target: p.target || null,
    hunks: {}, contexts: {}, threads: {}, md: '', meta: null
  });
  // v2.27（任务状态管理规范 5.2 / 铁律 10）：写入隔离 —— 旧 run 的迟到写入直接丢弃。
  // 抢占之后旧任务可能还卡在一次模型调用里，它若在此时落盘，就会把「基于旧 diff 的结论」
  // 写进当前版本的产物里（比丢数据严重得多：用户会看到过期结论被当成最新）。
  // 判定口径见 core/taskstate.runIsCurrent：没有 currentRuns（老产物）或无 runId（老任务）时放行。
  if (p.runId && !ts.runIsCurrent(latest.meta, p.runId, p.runKind)) {
    return latest;
  }
  if (identityRepo != null && (p.storeRepo != null || !/^gitlab-mr:/.test(String(latest.repo || '')))) {
    latest.repo = identityRepo;
  }
  // MR 元信息：新建的 MR 产物补上身份（projectId/iid/分支/title…），/api/gitlab/open 才认得它是 MR 产物。
  // 已有值一律不动（导入 / webhook 写的 mr 是权威，运行期只读它）。
  if (p.mr != null && !latest.mr) latest.mr = p.mr;
  if (p.base != null) latest.base = p.base;
  if (p.target != null) latest.target = p.target;
  if (!latest.flowcharts) latest.flowcharts = {}; // ensureStoreShape 只兜底 v2 契约字段，flowcharts 在此补
  // v2.26（增量重生成 §1.4）：产物「过时状态」的维护点都在这里 ——
  //   · clearStale：本轮真的重新检查过的锚点，清掉「过时/正在重新检查」标记；
  //   · findingStates：检查结果的四态（fresh / reused-unchanged / reused-no-dependency / pending）。
  // 放在 mergeSave 里（而不是各调用方自己抢着写），是因为产物写入本来就串行在这一层。
  if (p.clearStale) {
    if (latest.stale) for (const id of p.clearStale) delete latest.stale[id];
    if (latest.stale && !Object.keys(latest.stale).length) latest.stale = {};
  }
  if (p.findingStates && typeof p.findingStates === 'object') {
    latest.findingStates = Object.assign(latest.findingStates || {}, p.findingStates);
  }
  // 有意删除（如「清理已消失锚点」的删除语义）：先删，再叠加本次产出
  for (const id of p.removeHunkIds || []) { delete latest.hunks[id]; delete latest.contexts[id]; }
  for (const id of p.removeFindingIds || []) delete latest.findings[id];
  for (const id of p.removeFlowchartIds || []) delete latest.flowcharts[id];
  // 本次产出按 hunkId 逐条覆盖；本次没处理的条目原样保留（其他任务可能正在写它们）
  // v2.15.31：说明改为追加版本（生成/重新生成都留历史），发现按标题续链
  for (const [id, h] of Object.entries(p.hunks || {})) {
    latest.hunks[id] = toVersionedHunk(latest.hunks[id], h);
  }
  // v2.27（任务状态管理规范 5.1 / 铁律 9）：产物必须携带来源版本标识。
  // 在这里统一盖章（而不是每个产出口各自写一遍）：漏盖一处，抢占之后就再也无法判定
  // 「这份说明适不适用于新 diff」，只能当来源不明重建 —— 白花钱、还说不清原因。
  const srcHead = String(p.sourceHeadSha || '');
  if (srcHead) {
    for (const id of Object.keys(p.hunks || {})) {
      if (latest.hunks[id]) latest.hunks[id].sourceHeadSha = srcHead;
    }
  }
  Object.assign(latest.contexts, p.contexts || {});
  Object.assign(latest.flowcharts, p.flowcharts || {});
  if (p.findings) {
    for (const [id, list] of Object.entries(p.findings)) {
      latest.findings[id] = toVersionedFindings(latest.findings[id], list);
      // 同「说明」：检查侧产物也必须盖章（规范 5.1「说明与检查都要」）
      if (srcHead && Array.isArray(latest.findings[id])) {
        for (const f of latest.findings[id]) if (f && !f.sourceHeadSha) f.sourceHeadSha = srcHead;
      }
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

  // ---- v2.17：本次调用勾选的生成器 ----
  // 返回 null = 没勾选（完全沿用旧默认：按 viaAgent 决定走本地 agent 还是模型直连）；
  // 返回数组 = 按用户勾选的顺序（1 个 → 单生成器；≥2 → 逐处择优）。
  // 已停用/已删除的 id 静默丢弃：入队到真正执行之间用户可能改过设置，这里不该让整个任务失败
  // （api 层在入队前已经做过一次 400 校验，正常路径走不到丢失）。
  function resolveExplainGenerators(payload) {
    const raw = payload && payload.tools && payload.tools.explain;
    if (!Array.isArray(raw) || !raw.length) return null;
    const models = (llm && typeof llm.modelToolEntries === 'function') ? llm.modelToolEntries() : [];
    const agents = (agent && typeof agent.agentToolEntries === 'function') ? agent.agentToolEntries() : [];
    const picked = engineTools.pickByIds(models.concat(agents), raw).picked;
    if (!picked.length) return null;
    // 统一成 {id, kind, cfg, label}
    return picked.map(e => ({
      id: e.id,
      kind: e.kind,
      label: e.kind === 'agent' ? (e.label || e.id) : (e.name || e.id),
      cfg: e.cfg || null
    }));
  }

  // 一次「向某个生成器要整文件说明」：返回 {bodies: {hunkId: 正文}, ev: {hunkId: 证据块}}
  // 模型生成器 = 整文件一次调用（与旧模型路径一致）；agent 生成器 = 逐处调用（与旧 agent 路径一致，
  // 多 hunk 批量会被 CLI 的输出预算截断，这是 v2.6.1 的既有结论）。
  async function generateWith(gen, f, env) {
    const bodies = {};
    const ev = {};
    const wantIds = new Set(f.hunks.map(h => h.id));
    if (gen.kind === 'agent') {
      if (!agent || typeof agent.agentExplainWith !== 'function') throw new Error('本地 agent 模块不可用');
      const batches = splitHunkBatches(f.hunks, 1);
      for (const batch of batches) {
        const r = await agent.agentExplainWith(gen.cfg, {
          kind: 'hunk', repoPath: env.agentRepo, filePath: f.path, header: '',
          diffText: hunkBlock(batch), multi: true,
          mrTitle: [env.base, env.target].filter(Boolean).join(' → '),
          sessionKey: env.sessionKey,
          // v2.19（T02）：会话复用是组合级属性（env.sessionReuse 由 handler 从 payload 取）
          sessionReuse: env.sessionReuse === true,
          // 桥接把 explanation 当作「已有背景」，正好用来放作者填的改动意图
          ...(env.agentExtra ? { explanation: env.agentExtra } : {})
        });
        const got = parseHunkSectionsFull(r.answer);
        for (const [id, sec] of Object.entries(got)) {
          if (!wantIds.has(id)) continue;
          bodies[id] = sec.body;
          ev[id] = sec;
        }
        if (!bodies[batch[0].id] && batch.length === 1) {
          const sec = fallbackSection(r.answer);
          if (sec) { bodies[batch[0].id] = sec.body; ev[batch[0].id] = sec; }
        }
      }
      // v2.22.8：如实记下「这个文件的说明确实由本地 agent 产出」。
      // 收尾的 allAgent/mixed 原来只看「整窗 viaAgent」，择优路径下 viaAgent 恒为 false，
      // 于是一份 agent 深读出来的说明被标成「模型直连」—— 来源标注失真（INV-7）。
      env.onAgentOk && env.onAgentOk();
      return { bodies, ev };
    }
    // 模型生成器
    const prompt = [`文件路径：${f.path}`];
    if (env.kbBlock) prompt.push(env.kbBlock);
    prompt.push(hunkBlock(f.hunks));
    const messages = [
      { role: 'system', content: env.sysPrompt },
      { role: 'user', content: prompt.join('\n') }
    ];
    const content = gen.cfg ? await llm.llmChatWith(gen.cfg, messages) : await llm.llmChat(messages);
    const got = parseHunkSectionsFull(content);
    for (const [id, sec] of Object.entries(got)) {
      if (!wantIds.has(id)) continue;
      bodies[id] = sec.body;
      ev[id] = sec;
    }
    // 整文件只有 1 处改动时模型几乎不写 `### [HUNK_ID]` 标题（v2.6.19 的既有结论）
    if (!bodies[f.hunks[0].id] && f.hunks.length === 1) {
      const sec = fallbackSection(content);
      if (sec) { bodies[f.hunks[0].id] = sec.body; ev[f.hunks[0].id] = sec; }
    }
    return { bodies, ev };
  }

  // ---- v2.20（T06）：任务内并发 ----
  // 极简并发池（零依赖）：按 limit 路同时跑 fn，**结果顺序与输入下标一一对应**。
  // 为什么必须保序：择优的「同分取先生成器」是 explainpick.pickBest 的既定口径，
  // 谁先返回就排前面会让同一份输入在不同网络条件下选出不同答案（不可复现）。
  // v2.26（T4）：并发池改为 core/pool 的唯一实现（说明/检查两侧共用一份，
  // 避免「一份能及时取消、另一份不能」这种只能靠猜的漂移）。
  const poolMap = require('../core/pool').poolMap;

  // 多生成器择优（本文件的逐处生成 + 打分）
  // 返回 null = 所有生成器都失败（交给调用方走旧的「整文件失败 → 退回模型/降级」路径）。
  async function multiExplainFile(f, gens, env) {
    const { ctx } = env;
    // v2.20（T06）：并发度由 runHandler **在任务入口读一次**给进来（env.conc）。
    // 不在池子里再读 loadSettings()：评审跑到一半用户改设置会让同一个 job 内并发度变化，
    // 事后完全无法复现（runConfig 记的是入口那一刻的值）。
    const conc = env.conc || { model: 1, agent: 1, score: 1 };
    const cands = new Map();   // hunkId -> [{id, kind, body}]（按生成器顺序）
    const failed = [];
    let okGens = 0;

    // 生成器分两档并发：模型 3 路 / agent 2 路（agent 侧是单进程桥接，压太狠只是排队）。
    // 两档各自限路，但**同时**在跑 —— 一个慢 agent 不该把模型生成器一起拖住。
    const genResult = new Array(gens.length);
    const runOne = async (gen, idx) => {
      if (ctx.isCanceled()) { genResult[idx] = { canceled: true }; return; }
      try {
        const r = await generateWith(gen, f, env);
        const n = Object.keys(r.bodies).length;
        if (!n) throw new Error('没有返回可解析的说明');
        genResult[idx] = { bodies: r.bodies, ev: r.ev || {}, n };
      } catch (e) {
        genResult[idx] = { error: String(e.message || e).slice(0, 120) };
      }
    };
    const modelGens = gens.map((g, i) => ({ g, i })).filter(x => x.g.kind !== 'agent');
    const agentGens = gens.map((g, i) => ({ g, i })).filter(x => x.g.kind === 'agent');
    await Promise.all([
      poolMap(modelGens, conc.model, x => runOne(x.g, x.i)),
      poolMap(agentGens, conc.agent, x => runOne(x.g, x.i))
    ]);
    // 汇总：严格按生成器顺序（保序见 poolMap 注释）
    for (let i = 0; i < gens.length; i++) {
      const gen = gens[i];
      const r0 = genResult[i] || { error: '生成器没有返回' };
      if (r0.error !== undefined) {
        failed.push(gen.id);
        ctx.report(`  ⚠ 生成器 ${gen.id} 失败（${r0.error}），改用剩下的继续`);
        continue;
      }
      if (r0.canceled) continue;
      okGens++;
      for (const h of f.hunks) {
        if (!r0.bodies[h.id]) continue;
        const list = cands.get(h.id) || [];
        list.push({ id: gen.id, kind: gen.kind, body: r0.bodies[h.id], ev: (r0.ev && r0.ev[h.id]) || null });
        cands.set(h.id, list);
      }
      if (gens.length > 1) ctx.report(`  · 生成器 ${gen.id}：${r0.n}/${f.hunks.length} 处`);
    }
    if (!okGens) return null;
    // v2.22.8：agent 生成器真的产出了内容才能算「本文件有 agent 参与」
    // （只在 runOne 成功后才记，失败/取消的不算 —— 来源标注必须真实）。
    if (env.onAgentOk && gens.some((g, i) => g.kind === 'agent' && genResult[i] && genResult[i].bodies)) {
      env.onAgentOk();
    }

    // 事实核查方 = 主模型（temperature 0 求确定性）。主模型没配 / 核查失败时
    // scoreCandidate 会给 0 分，同分按生成器顺序取先 —— 等于退回「第一个生成器」，不会随机偏袒。
    const finder = async (prompt) => llm.llmChat([{ role: 'user', content: prompt }], { temperature: 0 });
    // v2.27：out.ev 保存「胜出候选」的平台校验结果（certainty / source / evidence / violations）
    const out = { bodies: {}, via: {}, chosen: {}, scores: {}, ev: {}, partial: 0, okGens, failed, hunks: 0 };
    // 平台确定性校验的唯一调用点（规范 2.4 硬门槛①③④ / 契约第四章）。
    // 落盘与择优必须用**同一份**判定，否则会出现「择优时认为合规、落盘时又被降级」的自相矛盾。
    const checkCand = (body, ev, kind) => evidenceCheck.check(
      Object.assign({ body }, ev || {}),
      { root: env.agentRepo || env.repo, source: kind === 'agent' ? 'agent' : 'model' }
    );

    // v2.20（T06）：打分是纯读的独立 LLM 调用（每处 × 每个候选），最适合并发 —— conc.score 路。
    // 只有「候选 ≥2」的 hunk 才需要打分；单侧成功的照旧直接采用（不打分、不进 scores）。
    const toScore = [];
    for (const h of f.hunks) {
      if (ctx.isCanceled()) break;
      const list = cands.get(h.id) || [];
      if (!list.length) continue;
      out.hunks++;
      if (list.length === 1) {
        // 单侧成功：不用核查（没得比），但要在 meta/进度里如实记「这处只有一方给了文案」
        out.bodies[h.id] = list[0].body;
        out.via[h.id] = list[0].kind === 'agent' ? 'agent' : 'model';
        out.chosen[h.id] = list[0].id;
        out.scores[h.id] = [{ id: list[0].id, score: 0 }];
        const evr1 = checkCand(list[0].body, list[0].ev, list[0].kind);
        out.ev[h.id] = { certainty: evr1.certainty, source: evr1.source, evidence: evr1.evidence, check: evr1 };
        if (!evr1.ok) {
          ctx.report(`  ⚠ 该处只有一方给了文案，且未通过平台证据校验（${evr1.reason}），已降级为 ${evr1.certainty}`);
        }
        out.partial++;
        continue;
      }
      toScore.push(h);
    }
    const scored = await poolMap(toScore, conc.score, async (h) => {
      const list = cands.get(h.id) || [];
      // 一处之内逐个候选打分（顺序、串行）：候选只有几个，串行不慢；
      // 并发在这里会变成 conc.score × 候选数 —— 那样「并发度」这个数字就对不上真实在飞数了。
      const scores = [];
      const evrs = {};   // 候选 id → 平台校验完整结果（落盘要用，不进 meta）
      for (const c of list) {
        // v2.27（规范 2.4 硬门槛①③④）：平台先判死 —— 证据格式/路径/能力越界不过关的候选，
        // 不进入「比较分数」环节。判定与落盘共用 checkCand（同一份口径）。
        const evr = checkCand(c.body, c.ev, c.kind);
        evrs[c.id] = evr;
        const evGate = { pass: evr.ok, why: evr.reason || '' };
        try {
          const r = await explainpick.scoreCandidate(finder, {
            file: f.path, diffText: h.diffText, repo: env.repo, body: c.body, lines: h.header || ''
          });
          // v2.25（契约 §3.4）：必须把门槛判定要用的字段一起带下去。
          // 原来只塞了 {id, score}，导致 pickByGate 拿不到 ok/status/support/counter，
          // 一律判成"审查方输出不是合法 JSON"，把本该胜出的 confirmed 候选也淘汰了。
          scores.push({
            id: c.id, score: r.score,
            ok: r.ok, status: r.status,
            support: r.support, counter: r.counter,
            note: r.note, error: r.error || '',
            // v2.27：平台校验（确定性）优先于模型审查（表达层）
            evGate, evCertainty: evr.certainty
          });
        } catch (e) {
          // scoreCandidate 内部已兜底（失败给 0 分），这里再兜一层：单处打不了分不该让整文件失败
          scores.push({
            id: c.id, score: 0, ok: false, evGate, evCertainty: evr.certainty,
            error: String((e && e.message) || e).slice(0, 120)
          });
        }
      }
      return { scores, evrs };
    });
    toScore.forEach((h, i) => {
      const list = cands.get(h.id) || [];
      const pack = scored[i] || {};
      const scores = pack.scores || list.map(c => ({ id: c.id, score: 0 }));
      const evrs = pack.evrs || {};
      // v2.25（契约 §3.4）：硬门槛优先，不再直接用 `support - counter` 最高分。
      // 真实事故：agent 5 条被证实、1 条被推翻（refuted）→ 原来 0 分落选；
      // 而"什么都没查只说不知道"的模型拿 2 分当选。方向是反的 —— 写得越具体越吃亏。
      // 现在：被推翻 = 硬门槛不通过（不能当最终说明），但全部候选都被推翻时，
      // 取错误最少的那份并如实标注，而不是装作没问题。
      const picked = explainpick.pickByGate(scores);
      const best = picked || { id: (list[0] && list[0].id) || '' };
      const win = list.find(c => c.id === best.id) || list[0];
      out.bodies[h.id] = win.body;
      out.via[h.id] = win.kind === 'agent' ? 'agent' : 'model';
      out.chosen[h.id] = win.id;
      out.scores[h.id] = scores;
      // 胜出候选的平台校验结果（certainty 已按规则降级；evidence 只留合规的那几条）
      const wev = evrs[win.id] || checkCand(win.body, win.ev, win.kind);
      out.ev[h.id] = { certainty: wev.certainty, source: wev.source, evidence: wev.evidence, check: wev };
      // 如实记账：这份说明是否真的过了硬门槛（没过就是"全部候选都有问题"）
      out.gate = out.gate || {};
      out.gate[h.id] = { passed: !!picked && !!picked.gatePassed, rejected: (picked && picked.rejected) || [] };
      if (picked && !picked.gatePassed) {
        ctx.report(`  ⚠ 该处所有候选都没通过质量门槛（${(picked.gate && picked.gate.why) || '存在被推翻的断言'}），` +
          '已取问题最少的一份并标注，建议人工确认');
      }
    });
    // 所有生成器都漏掉的那几处（例如某处改动太短、某个生成器又只回了部分段落）：
    // 用主模型单点补一次 —— 宁可用模型补，也不要留下空说明（沿用旧路径「单点补」的语义）。
    // 这几处不记 chosen/scores：它们没经过择优，记进去会让人误以为「比过」。
    const uncovered = f.hunks.filter(h => !out.bodies[h.id]);
    if (uncovered.length && !ctx.isCanceled()) {
      for (const h of uncovered.slice(0, 5)) {
        try {
          const content = await llm.llmChat([
            { role: 'system', content: env.sysPrompt },
            { role: 'user', content: [`文件路径：${f.path}`, env.kbBlock || '', hunkBlock([h]),
              '\n只输出五段正文（**一句话结论** / **改动逻辑** / **为什么这样改** / **影响面** / **风险点**）' +
              '加一个 ```json 证据块，不要写任何标题或 HUNK_ID。'
            ].filter(Boolean).join('\n') }
          ]);
          const g = parseHunkSectionsFull(content);
          const sec = g[h.id] || fallbackSection(content);
          if (sec && sec.body) {
            out.bodies[h.id] = sec.body;
            out.via[h.id] = 'model';
            const evr = checkCand(sec.body, sec, 'model');
            out.ev[h.id] = { certainty: evr.certainty, source: evr.source, evidence: evr.evidence, check: evr };
          }
        } catch (e) { /* silent-ok: 单点补失败只是少一处，下面统一 report 还剩几处没说明 */ }
      }
      const still = f.hunks.filter(h => !out.bodies[h.id]).length;
      if (still) ctx.report(`  ⚠ ${f.path} 仍有 ${still} 处没有说明（可重试该文件）`);
    }
    return out;
  }


  // v2.6：勾选流程图时，对本文件的非测试 hunk 调一次 agent（深读仓库），按 hunk 渲染独立 HTML。
  // 返回 {hunkId: {html, agent, at}}；失败返回 {} 且不影响说明本身。
  // v2.6.2：fcDocsOn 由 handler 传入（同一轮生成只读一次设置）；false 时文档文件跳过
  async function genFlowchartsForFile(f, agentRepo, ctx, fcDocsOn, key, sessionReuse) {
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
        question: FLOWCHART_PROMPT + (extra || ''),
        // v2.19（T02）：流程图也走同一份组合的复用开关
        // （不带 sessionKey：这条链路历史上就没有复用键，不在这里引入新的会话共享）
        sessionReuse: sessionReuse === true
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
        agent: agentName, at,
        // v2.27（增量影响判定规范 3.2）：把**校验后的结构化链路**一并留下。
        // 此前 it（含 codeFlow.callers/callees、bizChain、impacts）只用于渲染 HTML，
        // 渲染完就丢 —— 于是增量判定拿不到调用链这个最强信号，聚类命中率恒为 0，
        // 「增量」实际退化成了「符号引用闭包 + 同文件」。
        // 这里只存判定要用的字段（不存 html、不存 overflow 冗余），控制产物体积。
        structure: {
          summary: it.summary,
          callers: (it.codeFlow && it.codeFlow.callers) || [],
          callees: (it.codeFlow && it.codeFlow.callees) || [],
          bizChain: it.bizChain || [],
          impacts: it.impacts || []
        }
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
    // v2.27（任务状态管理规范 5.1/5.2）：本轮的「身份三件套」随每次落盘一起带上 ——
    //   runId        写入隔离用（旧 run 的迟到写入会被 _mergeSave 丢弃）
    //   runKind      当前有效 run 按结论侧分别记录（说明/检查互不作废）
    //   sourceHeadSha 产物来源版本（抢占后据此判断产物是否仍适用于新 diff）
    const snapPatch = {
      runId: String(payload.runId || ''),
      runKind: 'generate',
      sourceHeadSha: String(payload.headSha || '')
    };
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
    // v2.17：本次勾选的生成器（null = 未勾选，走旧默认）
    const gens = resolveExplainGenerators(payload);
    // v2.22.8（用户报障：URL 带 flowchart=1 却没有一张流程图）：前置条件从「payload.viaAgent」
    // 改成「本次真的有本地 agent 在产出说明」。viaAgent 只是「生成方式」开关，而说明侧一旦
    // 勾了 ≥2 个生成器（默认组合 = main-model + main-agent 就是两个），走的是「逐处择优」，
    // agent 明明参与了 —— 前端界面判的也是「组合里有 agent 就能开流程图」。两套判据不一致，
    // 用户按界面打开了，引擎却静默不画，还只在进度里留一行没人看的字。
    // 现在与界面同源：勾选里有 agent（或老路径的 viaAgent）即可。
    const agentInGens = !!(gens && gens.some(g => g.kind === 'agent'));
    const fcAllowed = !!(agentInGens || viaAgent);
    // 存储不支持时静默跳过
    const wantFc = !!(payload.flowchart && fcAllowed && agent && typeof artifacts.saveFlowchartHtml === 'function');
    const fcDocsOn = wantFc ? llm.loadSettings().flowchartForDocs !== false : true; // v2.6.2：文档改动默认生成，可关
    if (wantFc) ctx.report('已勾选流程图：每处非测试改动将额外生成「代码调用链 + 业务链路」HTML');
    const multi = !!(gens && gens.length >= 2);
    // v2.20（T06）：任务内并发度**在任务入口读一次**，全程用这一份。
    // 不在每个池子里重新 loadSettings()：评审跑到一半用户改设置，会让同一个 job 内
    // 并发度中途变化 —— 事后完全无法复现（runConfig 记的是入口那一刻的值）。
    // 读不到（老装配 / 单测注入的 llm 没这个函数）时退化为 1 路 = 旧的串行行为，绝不比以前慢。
    const conc = (() => {
      try {
        const c = (typeof llm.resolveConcurrency === 'function') ? llm.resolveConcurrency() : null;
        return {
          model: Math.max(1, Number(c && c.model) || 1),
          agent: Math.max(1, Number(c && c.agent) || 1),
          score: Math.max(1, Number(c && c.score) || 1)
        };
      } catch (e) { return { model: 1, agent: 1, score: 1 }; /* silent-ok: 读不到设置就按串行跑，不能因此让评审失败 */ }
    })();
    // 单生成器也按勾选生效（用户只勾了一个副模型/副 agent，就该用它）：
    // 但**代码路径不变** —— 模型仍走整文件 llmChat 系，agent 仍走逐处 agentExplainWith。
    const singleGen = (gens && gens.length === 1) ? gens[0] : null;
    const askAgentWith = singleGen && singleGen.kind === 'agent' && singleGen.cfg
      ? (p) => agent.agentExplainWith(singleGen.cfg, p)
      : (p) => agent.agentExplain(p);
    const askModelWith = singleGen && singleGen.kind === 'model' && singleGen.cfg && singleGen.id !== engineTools.MAIN_MODEL_ID
      ? (m) => llm.llmChatWith(singleGen.cfg, m)
      : (m) => llm.llmChat(m);
    // 择优的落盘/记账（体积控制：meta 里只记前 40 处，其余只记计数）
    const PICK_META_LIMIT = 40;
    const pickChosen = {};
    const pickScores = {};
    let pickHunks = 0, pickPartial = 0, pickRest = 0, pickAgentWins = 0, pickModelWins = 0;
    if (multi) {
      // v2.22.6（用户反馈）：用户选的是「评审组合」，日志却说「已勾选 N 个生成器」，
      // 容易让人以为平台自作主张加了主模型。如实说明来源：组合展开 / 手动勾选。
      const fromPreset = !!(payload && payload.preset);
      ctx.report((fromPreset
        ? `组合「${payload.preset}」展开为 ${gens.length} 个生成器（${gens.map(g => g.id).join('、')}）`
        : `已勾选 ${gens.length} 个生成器（${gens.map(g => g.id).join('、')}）`)
        + '：逐处各写一份，按事实核查择优');
    }

    // v2.26（增量重生成 T4）：先说清这次是「全量」还是「增量」、为什么重跑这几处。
    // 用户看不到这句就只能猜「怎么又跑了一遍 / 怎么没跑」。
    if (payload.incremental) {
      try {
        const { summarize } = require('./impact');   // 惰性：impact 也在惰性引用本模块的解析器
        ctx.report(String(payload.incremental.summary || summarize(payload.incremental)));
      } catch (e) { /* silent-ok: 文案拼不出来不影响生成 */ }
    }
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

    // v2.26（T4）：**任务入口读一次**任务内并行度（v2.20 T06 口径：不在循环里重读设置）。
    // 读不到（老装配 / 单测注入的 llm 没这个方法）→ 1 = 逐文件串行（老行为）。
    const intra = (llm && typeof llm.resolveIntra === 'function') ? llm.resolveIntra() : null;
    const outerLimit = Math.max(1, Number(intra && intra.fileLimit) || 1);
    if (intra && outerLimit > 1) {
      ctx.report(`任务内并行度 ${outerLimit} 路（任务内 ${intra.intra.model}/${intra.intra.agent} · ` +
        `全局 ${intra.global.model}/${intra.global.agent} → 生效 ${intra.effective.model}/${intra.effective.agent}）`);
    }
    if (typeof job === 'object' && job && intra) job.concurrency = intra;

    // v2.26（T4）：外层逐文件循环 → 有界并发池（设计文档 §2.4）。
    // 四条保证：产物写入走 mergeSave（key 级串行锁已有）；进度谁先完成谁先说；
    // 取消用停止标记（不再取新文件，在飞调用跑完即止）；单文件失败只计一次失败、不拖垮整体。
    // limit=1 时完全退化成旧的串行行为（P1 验收）。
    const donePaths = new Set();
    let canceled = false;
    const workerOf = async (f, i) => {
      if (canceled) return;
      if (ctx.isCanceled()) {
        canceled = true;
        ctx.report(`已取消：剩余 ${files.length - donePaths.size} 个文件未处理，可重新发起续跑`);
        return;
      }
      const tFile = Date.now();
      ctx.report(`(${i + 1}/${files.length}) 解读 ${f.path} …${multi ? `（多生成器择优：${gens.length} 个）` : (viaAgent ? '（本地 agent 深读仓库）' : '')}`);
      const diffAll = f.hunks.map(h => h.diffText).join('\n');
      // v2.10.0：知识库检索也带上意图 —— 让「需求/设计」相关的片段更容易被召回
      // v2.15.0：带上本次的「来源→分支」映射，git 知识库只取与评审分支对齐的那批文档
      const kbRes = useKb
        ? await kb.buildBlock(repo, (intent ? intent + '\n' : '') + f.path + '\n' + diffAll, 3, { branchMap: payload.kbBranchMap })
        : { block: '', used: 0 };
      kbUsedTotal += kbRes.used;
      if (kbRes.used) ctx.report(`  ✓ 命中知识库 ${kbRes.used} 段参考资料`);

      let done = false;
      // v2.17：勾了 ≥2 个生成器 → 先走「逐处择优」。全部生成器失败时 pm 为 null，
      // 下面的旧路径（agent → 模型）照常兜底，任务不会因为择优失败而失败。
      if (multi) {
        const pm = await multiExplainFile(f, gens, {
          ctx, key, repo, base, target, agentRepo, sysPrompt, agentExtra,
          kbBlock: kbRes.block, sessionKey: repo + '|' + (target || base || ''),
          sessionReuse: payload.sessionReuse === true,
          onAgentOk: () => { agentFiles++; },     // v2.22.8：来源标注要真实（见 generateWith）
          conc                                     // v2.20（T06）：入口读定的并发度
        });
        if (pm) {
          for (const [id, body] of Object.entries(pm.bodies)) {
            // v2.27：择优阶段已做过平台校验（与落盘同一口径），这里直接带下来，
            // 不再二次校验 —— 二次校验会看到「已被剔除的伪证据」从而得出不同结论。
            const e = pm.ev && pm.ev[id];
            hunks[id] = Object.assign({ file: f.path, body, via: pm.via[id] || 'model' },
              e ? { certainty: e.certainty, source: e.source, evidence: e.evidence } : {});
            if (e && e.check) attachCheck(hunks[id], e.check);
            if (pm.via[id] === 'agent') pickAgentWins++; else pickModelWins++;
            if (pickHunks < PICK_META_LIMIT) {
              pickChosen[id] = pm.chosen[id] || '';
              pickScores[id] = pm.scores[id] || [];
            } else { pickRest++; }
            pickHunks++;
          }
          pickPartial += pm.partial;
          done = true;
          // 进度文案对齐「几处 × 几个生成器、命中几处、几处单侧失败」
          const hit = Object.keys(pm.bodies).length;
          ctx.report(`  ③ 逐处择优：${pm.hunks} 处 × ${gens.length} 个生成器，命中 ${hit} 处` +
            (pm.partial ? `（${pm.partial} 处单侧失败）` : ''));
        } else {
          ctx.report('  ⚠ 所有生成器都失败，该文件改用默认路径（不影响其他文件）');
        }
      }
      if (!done && viaAgent) {
        try {
          const gotIds = new Set();
          const batches = splitHunkBatches(f.hunks, 1); // v2.6.1：逐处调用最稳（多 hunk 批量会被输出预算截断）
          for (let bi = 0; bi < batches.length; bi++) {
            if (ctx.isCanceled()) { ctx.report(`已取消：剩余 ${files.length - i} 个文件未处理，可重新发起续跑`); return; }
            const batch = batches[bi];
            const r = await askAgentWith({
              kind: 'hunk', repoPath: agentRepo, filePath: f.path, header: '',
              diffText: hunkBlock(batch), multi: true, // 始终 multi：单 hunk 模式桥接会换提示词、不返回 HUNK_ID 标题
              mrTitle: [base, target].filter(Boolean).join(' → '),
              // v2.12.0：会话复用键（仓库 + 比对；换分支自动换会话）
              sessionKey: repo + '|' + (target || base || ''),
              sessionReuse: payload.sessionReuse === true,
              // 桥接把 explanation 当作「已有背景」，正好用来放作者填的改动意图
              ...(agentExtra ? { explanation: agentExtra } : {})
            });
            agentNameUsed = r.agent || agentNameUsed;
            const got = parseHunkSectionsFull(r.answer);
            let n = 0;
            for (const [id, sec] of Object.entries(got)) {
              if (batch.some(h => h.id === id)) {
                hunks[id] = noteOf(f.path, sec, 'agent'); gotIds.add(id); n++;
              }
            }
            // 兜底：单 hunk 且没有任何标题 → 整段正文视为该处说明
            if (!n && batch.length === 1) {
              const sec = fallbackSection(r.answer);
              if (sec) { hunks[batch[0].id] = noteOf(f.path, sec, 'agent'); gotIds.add(batch[0].id); n = 1; }
            }
            const batchTag = batches.length > 1 ? ` · 第 ${bi + 1}/${batches.length} 批` : '';
            ctx.report(`  ✓ 本地 agent（${r.agent || 'agent'}，${(r.ms / 1000).toFixed(0)}s）返回 ${n}/${batch.length} 处${batchTag}`);
            // 批内遗漏 → 逐处单点补（单 hunk 调用最可靠：输出短、不会被截断）
            for (const h of batch) {
              if (gotIds.has(h.id)) continue;
              try {
                const r1 = await askAgentWith({
                  kind: 'hunk', repoPath: agentRepo, filePath: f.path, header: normalizeHeader(h.header),
                  diffText: hunkBlock([h]), multi: true,
                  mrTitle: [base, target].filter(Boolean).join(' → '),
                  sessionKey: repo + '|' + (target || base || ''),
                  sessionReuse: payload.sessionReuse === true,
                  ...(agentExtra ? { explanation: agentExtra } : {})
                });
                agentNameUsed = r1.agent || agentNameUsed;
                const g1 = parseHunkSectionsFull(r1.answer);
                const sec1 = g1[h.id] || fallbackSection(r1.answer);
                if (sec1 && sec1.body) {
                  hunks[h.id] = noteOf(f.path, sec1, 'agent');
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
              const content = await askModelWith([
                { role: 'system', content: sysPrompt },
                { role: 'user', content: [`文件路径：${f.path}`, hunkBlock(still)].join('\n') }
              ]);
              const gm = parseHunkSectionsFull(content);
              let fixed = 0;
              for (const [id, sec] of Object.entries(gm)) {
                if (still.some(h => h.id === id)) { hunks[id] = noteOf(f.path, sec, 'model'); fixed++; }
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
          const content = await askModelWith([
            { role: 'system', content: sysPrompt },
            { role: 'user', content: prompt.join('\n') }
          ]);
          const got = parseHunkSectionsFull(content);
          const gotIds = new Set();
          for (const [id, sec] of Object.entries(got)) {
            if (f.hunks.some(h => h.id === id)) { hunks[id] = noteOf(f.path, sec, 'model'); gotIds.add(id); }
          }
          // v2.6.19：整文件只有 1 处改动时，模型几乎从不写 `### [HUNK_ID]` 标题（只回正文），
          // 首轮就直接整段采纳，别再走「重试 → 单点补」白烧两次调用（新增/整文件重写的 .md 必踩）
          if (!gotIds.size && f.hunks.length === 1) {
            const sec0 = fallbackSection(content);
            if (sec0) { hunks[f.hunks[0].id] = noteOf(f.path, sec0, 'model'); gotIds.add(f.hunks[0].id); }
          }
          const missing = f.hunks.filter(h => !gotIds.has(h.id));
          if (missing.length) {
            ctx.report(`  ↻ ${missing.length} 个 hunk 未返回（${missing.map(h => h.id).join('、')}），重试一次…`);
            const retryPrompt = [`文件路径：${f.path}`];
            if (kbRes.block) retryPrompt.push(kbRes.block);
            retryPrompt.push(hunkBlock(missing));
            retryPrompt.push('\n注意：必须为每个 [HUNK_ID] 输出一节，格式严格为 `### [HUNK_ID] …`，一个都不能漏。');
            try {
              const content2 = await askModelWith([
                { role: 'system', content: sysPrompt },
                { role: 'user', content: retryPrompt.join('\n') }
              ]);
              const got2 = parseHunkSectionsFull(content2);
              for (const [id, sec] of Object.entries(got2)) {
                if (missing.some(h => h.id === id)) { hunks[id] = noteOf(f.path, sec, 'model'); gotIds.add(id); }
              }
            } catch (e) { /* 重试失败不阻塞整体 */ }

            // v2.6.17：重试仍缺 → 逐处单点补。
            // 关键：单 hunk 调用时模型经常只回正文、不写 `### [HUNK_ID]` 标题，
            // 只用 parseHunkSections 会再次判为「未返回」（这就是「仍有 1 个 hunk 未返回」的主因），
            // 因此单点补一律接受 fallbackBody（从「一句话结论」/「改动逻辑」起截取整段）。
            const still0 = f.hunks.filter(h => !gotIds.has(h.id));
            for (const h of still0.slice(0, 5)) {
              try {
                const content3 = await askModelWith([
                  { role: 'system', content: sysPrompt },
                  { role: 'user', content: [`文件路径：${f.path}`, kbRes.block || '', hunkBlock([h]),
                    '\n只输出五段正文（**一句话结论** / **改动逻辑** / **为什么这样改** / **影响面** / **风险点**）' +
                    '加一个 ```json 证据块，不要写任何标题或 HUNK_ID。'
                  ].filter(Boolean).join('\n') }
                ]);
                const g3 = parseHunkSectionsFull(content3);
                const sec3 = g3[h.id] || fallbackSection(content3);
                if (sec3 && sec3.body) {
                  hunks[h.id] = noteOf(f.path, sec3, 'model');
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
      // v2.27（规范第六章第②关 / 契约第四章）：**落盘前的平台确定性校验**。
      // 这是「说明侧」唯一一处把所有产物过一遍的地方，所以校验放在这里：
      // 无论候选来自择优、agent 逐处、模型直连还是单点补，最后都要过这一关。
      // 校验是确定性的（不经模型）：证据格式 / 路径是否存在 / 行号是否在文件内 /
      // 能力越界（伪造命令输出、声称编译测试结论）—— 越界即降级 certainty 并记录违规。
      const checkRoot = agentRepo || repo;
      const badEv = [];
      for (const h of f.hunks) {
        const n = hunks[h.id];
        if (!n) continue;
        if (!n.evidenceCheck) {
          attachCheck(n, evidenceCheck.check(
            Object.assign({ body: n.body }, evOf(n)),
            { root: checkRoot, source: n.via === 'agent' ? 'agent' : 'model' }
          ));
        }
        if (!n.evidenceCheck.ok) badEv.push(h.id);
      }
      if (badEv.length) {
        const first = (hunks[badEv[0]] || {}).evidenceCheck || {};
        const code = ((first.violations || [])[0] || {}).code || '';
        ctx.report(`  ⚠ ${badEv.length}/${f.hunks.length} 处说明未通过平台证据校验` +
          `（${code || '证据不合规'}${badEv.length > 1 ? ' 等' : ''}），certainty 已按规则降级为 inferred/unknown，建议人工确认`);
      }
      // v2.6：流程图跟说明同生命周期 —— 本文件的说明本轮被（重新）生成，其流程图也（重新）生成
      const docSkipRemove = []; // 文档文件按设置跳过流程图 → 旧流程图（含最新 store 里的）一并声明删除
      if (wantFc) {
        try {
          // v2.25（用户报障：进度里说"已产出流程图"，但界面上没有流程图按钮）：
          // 流程图是**紧跟在说明之后**生成的（单次 agent 调用 20~45 秒），
          // 而说明一落盘，前端的 /api/store/covered 轮询就会点亮这个文件 —— 用户以为全部完成，
          // 此时流程图还没写出来，按钮自然不显示。这不是 bug，但**进度没说清**，
          // 所以在这里显式报一句「正在生成」，让等待有解释。
          ctx.report(`  正在生成流程图（${f.hunks.length} 处，agent 深读仓库，通常 20~45 秒）…`);
          const fc = await genFlowchartsForFile(f, agentRepo, ctx, fcDocsOn, key, payload.sessionReuse === true);
          // 先落盘 HTML，再登记 flowcharts —— 顺序反了会出现「登记了但取不到 HTML」
          let fcSaved = 0;
          for (const [id, item] of Object.entries(fc)) {
            try {
              await artifacts.saveFlowchartHtml(key, id, item.html);
              // v2.27：结构（callers/callees/bizChain/impacts）随流程图一起落盘，
              // 增量判定据此建调用链候选（否则 flowcharts 入参恒为 null，聚类命中率恒 0）。
              flowcharts[id] = Object.assign(
                { file: f.path, at: item.at, agent: item.agent },
                item.structure ? { structure: item.structure } : {}
              );
              fcTotal++;
              fcSaved++;
            } catch (e) {
              // v2.6.32：流程图 HTML 落盘失败此前只在进度里留一行 —— 部署方接日志告警时看不到
              console.error('[argus][save-failed]', key, id, e.message);
              ctx.report(`  ⚠ 流程图保存失败（${id}）：${String(e.message).slice(0, 80)}`);
            }
          }
          if (fcSaved) ctx.report(`  ✓ 流程图已生成 ${fcSaved} 份（可点「查看详细流程图」）`);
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
        await mergeSave(artifacts, key, Object.assign({
          repo: path.resolve(repo), base, target,
          storeRepo: payload.storeRepo, mr: payload.mr,   // MR 产物身份（新建时也要挂对，见 _mergeSave）
          hunks, contexts, flowcharts,
          removeFlowchartIds: docSkipRemove
        }, snapPatch));
      }
      catch (e) {
        // v2.6.32：落盘失败不能只留在界面进度里 —— 补一条 stderr 结构化日志，方便接告警
        console.error('[argus][save-failed]', key, f.path, e.message);
        ctx.report(`  ⚠ 保存失败（${String(e.message).slice(0, 60)}），继续生成后面的文件`);
      }
      // 断点续跑：完成一个文件就更新剩余清单并落盘
      donePaths.add(f.path);
      payload.remaining = files.filter(x => !donePaths.has(x.path)).map(x => x.path);
      ctx.touch();
    };
    await poolMap(files, outerLimit, workerOf);
    // 取消与旧行为一致：不再写结尾汇总（已逐文件落盘的结果保留）
    if (canceled) return;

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

    // v2.22.8：判据从「整窗 viaAgent」改成「实际有 agent 产出」。
    // 择优路径下 viaAgent 被置 false，但 agentFiles 会如实计数 —— 以前一份 agent 深读的
    // 说明被标成「模型直连」，流程图也据此不画。现在两个结论都以真实产出为准。
    const agentTouched = !!(viaAgent || agentFiles > 0);
    const allAgent = agentTouched && agentFiles === files.length;
    const mixed = agentTouched && agentFiles > 0 && agentFiles < files.length;
    const agentTag = agentNameUsed ? `本地 agent（${agentNameUsed}）` : '本地 agent';

    // v2.17：勾选生成器时的来源标注（INV-7：来源必须真实）
    //   · 全部由 agent 产出 → local-agent；全部由模型产出 → model；两者都有 → mixed
    //   · 多生成器时把「择优」写进 model 文案，一眼能看出这份产物是比出来的
    const pickTag = `多生成器择优（${(gens || []).map(g => g.id).join(' + ')}）`;
    const pickGenerator = pickAgentWins && !pickModelWins ? 'local-agent'
      : (pickModelWins && !pickAgentWins ? 'model' : 'mixed');
    const finalModel = multi
      ? (pickTag + (pickAgentWins && pickModelWins ? `：agent 胜出 ${pickAgentWins} 处 / 模型胜出 ${pickModelWins} 处` : ''))
      : (singleGen
        ? (singleGen.kind === 'agent'
          ? `本地 agent（${singleGen.label}）`
          : (singleGen.id === engineTools.MAIN_MODEL_ID ? modelLabel : `${singleGen.label}（${singleGen.id}）`))
        : (allAgent ? agentTag : (mixed ? `${agentTag} + ${modelLabel}（部分文件 agent 失败退回直连）` : modelLabel)));
    const finalGenerator = multi ? pickGenerator
      : (singleGen ? (singleGen.kind === 'agent' ? 'local-agent' : 'model')
        : (allAgent ? 'local-agent' : (mixed ? 'mixed' : 'model')));

    // 合并后的统计口径：本轮产出 ∪ 最新已存 − 已消失锚点
    const totalHunks = [...knownHunkIds].filter(id => alive.has(id)).length;
    const totalFc = [...knownFcIds].filter(id => alive.has(id)).length;

    // v2.6.30（P1-2）：结尾落盘同样走 mergeSave —— meta 浅合并进「最新」store 的 meta，
    // findingsModel / findingsAt 等发现任务的元信息不会被覆盖回滚（此前整份覆盖会冲掉它们）
    const finalStore = await mergeSave(artifacts, key, Object.assign({
      repo: path.resolve(repo), base, target,
      storeRepo: payload.storeRepo, mr: payload.mr,   // 同上：产物身份以 MR 逻辑标识为准
      hunks, contexts, flowcharts,
      removeHunkIds: deadHunkIds,
      removeFlowchartIds: deadFcIds,
      md: (h, meta) => buildMarkdown(meta, h)
    }, snapPatch), {
      repo: path.resolve(repo), base, target,
      model: finalModel,
      generator: finalGenerator,
      kbUsed: kbUsedTotal,
      files: files.length, totalHunks, flowcharts: totalFc,
      diffIds: allIds,
      diffFingerprint: fingerprintOf(allIds),
      generatedAt: new Date().toISOString(),
      // v2.8.1：供评测台对比报告展示（历史报告没有这两个字段，显示「—」）
      explainDurationMs: Date.now() - t0,
      // v2.17：成本口径 = 单模型估值 × 生成器数 + 事实核查开销（核查按「每份候选一次」计价）
      // 未勾选生成器时 n=1、核查=0，与旧值逐字相同。
      estExplainCost: (() => {
        try {
          const base = require('./cost').estimateFromFiles(files, 'explain');
          const n = Math.max(1, gens ? gens.length : 1);
          const verifyCost = explainpick.estimateVerifyCost(base, n);
          return +(base.estCost * n + verifyCost).toFixed(2);
        } catch (e) { return null; }
      })(),
      // v2.17：本次勾选的生成器与逐处择优结果
      // 体积控制：只记前 40 处 hunk 的明细，其余只记计数（explainChosenMore / explainScoresMore）
      ...(gens ? {
        explainGenerators: gens.map(g => g.id),
        explainChosen: pickChosen,
        explainScores: pickScores,
        explainChosenMore: pickRest,
        explainScoresMore: pickRest,
        explainSingleSide: pickPartial,
        explainCostNote: gens.length >= 2
          ? `多生成器择优：单模型估值 ×${gens.length} + 事实核查（每份候选一次核查）`
          : `按勾选的单个生成器（${gens[0].id}）计价`
      } : {}),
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
    // v2.15.46：勾选「完成后自动审稿并改写」→ 收尾自动入队同 key 的 critic。
    // 用户口径：人看到的第一版就该是准确的，不该「先生成、再手动点审稿、再手动点修正」。
    // 链路：generate → critic（判 weak）→ criticfix（只有分数严格提高才写回原文）。
    // 放**在 journey 之前**入队：说明一出来就先去审，用户更早看到改好的版本。
    if (payload.autoCritic && !job.error) {
      try {
        queue.enqueue('critic', {
          key, hunkIds: null, force: false, autoFix: true,
          sessionReuse: payload.sessionReuse === true   // v2.19（T02）：审稿跟随本轮组合的复用开关
        }, '审稿：检查说明是否人看得懂');
        ctx.report('已入队「审稿」：说明完成后自动执行；判「建议改进」的会按意见重写（更好才写回）');
      } catch (e) {
        ctx.report('⚠ 审稿入队失败：' + String(e.message).slice(0, 80));
      }
    }
    // v2.14.0：勾选「代码走读旅程」时，说明任务收尾自动串行入队同 key 的 journey 任务
    // （队列并发默认 1，天然串行；payload 带同一套过滤口径，保证旅程分母 === 说明覆盖面）
    if (payload.journey && !job.error) {
      try {
        queue.enqueue('journey', {
          repo, base, target, key,
          paths: payload.paths || null, hunkIds: payload.hunkIds || null,
          skipDirs: payload.skipDirs || [], skipNonCode: !!payload.skipNonCode,
          intent, overwriteManual: false,
          // v2.25：MR 评审要把 MR 身份一起带下去 —— 旅程任务据此把 agent 指向该 MR source 提交的
          // 临时检出（否则读的是检出目录的默认分支），并在产物副标题里如实标注来源。
          ...(payload.mr ? { mr: payload.mr } : {})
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
    // v2.17：勾选了 agent 生成器（主 agent 或副 agent）时，同样要先给 agent 备好「目标提交」的检出 ——
    // 否则择优里那个 agent 侧读的是本地工作区，两份候选的事实基础不一致，比出来的结果没有意义。
    // 用 resolveExplainGenerators 判定（而不是猜 id 前缀），用户自填 id 也能正确识别 kind。
    const gensForGate = resolveExplainGenerators(payload);
    const agentGenSelected = !!(gensForGate && gensForGate.some(g => g.kind === 'agent'));
    if ((!viaAgent && !agentGenSelected) || !agent || !isLocalRepo) return runHandler(job, ctx, repo);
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
      // v2.27：**清理不能拖住任务终态**。
      // 实测踩到：说明已经跑完（进度里已打「完成：共 N 处说明，已保存」），
      // 但 finally 里的 releaseAgentWorkspace 卡住（git 在临时检出上挂起）→
      // 任务永远停在 running、队列槽被占、MR 评论停在「进行中」两小时。
      // 用户看到的是「说明跑完了却一直显示进行中」。
      // 处置：清理加超时，超时只记日志并放行 —— 临时目录残留是可接受的代价
      // （下次同 key 生成会复用/覆盖），任务终态和用户结论不能被它绑架。
      if (actx) {
        try { actx.cleanup(); } catch (e) { /* silent-ok: 上下文清理失败不影响任务结论 */ }
      }
      // 释放临时检出：给它 15 秒，超时就放行。定时器 unref，不因此拖住进程退出。
      let wsTimer = null;
      const wsTimeout = new Promise((resolve) => {
        wsTimer = setTimeout(() => {
          console.error('[argus][ws-release] 释放临时检出超时（15s），已放行任务终态');
          resolve();
        }, 15000);
        if (wsTimer.unref) wsTimer.unref();
      });
      await Promise.race([
        Promise.resolve()
          .then(() => worktree.releaseAgentWorkspace(ws))
          .catch((e) => {
            console.error('[argus][ws-release] 释放临时检出失败：' + String((e && e.message) || e).slice(0, 160));
          }),
        wsTimeout
      ]);
      if (wsTimer) clearTimeout(wsTimer);
    }
  }

  queue.on('generate', handler);
  return {
    handler, SYSTEM_PROMPT, parseHunkSections, parseHunkSectionsFull, hunkBlock, deriveFiles, splitHunkBatches
  };
}

module.exports = {
  createExplainer, mergeSave, parseHunkSections, parseHunkSectionsFull, hunkBlock, SYSTEM_PROMPT,
  splitHunkBatches, cleanAgentTrace, fallbackBody, fallbackSection, noteOf, evOf, attachCheck
};
