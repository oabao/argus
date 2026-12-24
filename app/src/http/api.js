// http/api.js —— 路由层：v1 全部接口（行为不变）+ v2 新增
// v2.1 新增路由：
//   认证与用户（M1）：/api/auth/*、/api/users/*
//   在线评论（M2a）：/api/comments/*
//   GitLab 集成（M2b）：/api/gitlab/*、/api/webhook/gitlab
//   规则库（M4）：/api/rules/*
//   多模型评审（M3b）：/api/findings/generate 支持 mode=parallel；/api/settings 支持 reviewModels
//   报告中心（M5b）：/api/report/archive、/api/reports、/api/report/file
// 权限：src/core/auth.ROUTE_PERMS（个人模式 auth 关闭时全放行）
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { runGit, validateRepo, isLogicalRepoId, listBranches, detectDefaultBranch, isSafeRef, fileLines, lsRemote } = require('../core/git');
const { parseUnifiedDiff, decorateHunks, liteFile, staleInfo, relocateOrphans, fingerprintOf, hunkIdsOf } = require('../core/diffparse');
const { normalizeHeader } = require('../core/anchor');
const { asBool, rank, atLeast, routePerm } = require('../core/auth');
const {
  ensureStoreShape, reviewForRatingAccess, findingsSummary, commentsSummary, threadComments,
  validateComment, validateFindings, validateFinding, effectiveSeverity
} = require('../core/contract');
const { estimateFromFiles, PRICE } = require('../engine/cost');
// v2.14.0：走读旅程 —— 路由层只用到「顺序排列校验」与估算口径常量（纯函数，无副作用）
const {
  validateOrder, missingJourneyStages, SKELETON_IN_TOKENS, PER_HUNK_IN_TOKENS, PER_HUNK_OUT_TOKENS, SKELETON_BATCH
} = require('../engine/journey');
const { parseSkipDirs, filterFiles, skipNote } = require('../core/pathfilter');
// v2.27：任务状态管理规范（docs/任务状态管理规范.md）的确定性实现 —— 调度/范围/状态与结论
const ts = require('../core/taskstate');
const { buildHistory, artifactPresets } = require('../core/taskhistory');
const { TERMINAL_STATUSES, leaseExpired } = require('../queue/inqueue');
const { createMrStoreLocator } = require('../core/mrstores');   // MR 产物定位（api 与 trigger 共用）
// v2.34：拉代码凭据（实例 → 凭据解析 + 目标同源校验）；「测试拉代码」与自动评审/AI 走同一套
const gitAuthLib = require('../gitlab/gitAuth');
const { createKbSource } = require('../engine/kbsource');   // v2.15.0：知识库的 git 来源
const { buildMarkdown, buildReportMd, buildReportHtml } = require('../report/report');
const { STANDARD } = require('../rating/ratingPolicy');
const { generateRating, appendRating } = require('../rating/ratingEngine');
const { createProfiles, profileHash } = require('../rating/ratingProfiles');
const { cachedMrDiff, changeConfirmation } = require('../rating/ratingEvidence');
const ratingMail = require('../rating/ratingMail');
const { mailConfig } = require('../rating/smtp');
const { mailPreview } = require('../report/ratingReport');
const { defaultDataDir: siteDefaultDataDir, hasMigratable, migrateData, MIGRATE_ENTRIES } = require('../core/site');
const worktree = require('../core/worktree');
// v2.17：工具选择（模型/agent 的 id、指纹与重复校验）与「多生成器择优」的成本口径
const engineTools = require('../engine/tools');
// v2.19（T01）：统一工具池的纯函数（并发度 clamp / 迁移常量），设置接口的垫片用
const llmEngine = require('../engine/llm');
const explainpick = require('../engine/explainpick');
// v2.16.0：API/MCP 外部触发的触发服务层（REST 与 MCP 共用同一套核心逻辑）
// v2.19（T05）：成本提示的两把尺子与 trigger 同源（确认窗与组合编辑页必须给同一组数字）
const { createTriggerService, estimateCalls, estimateMinutes } = require('../trigger/trigger');
// v2.18：评审组合（纯逻辑：校验 / 重名 / 可见性 / 引用失效 / DTO）；存储走 deps.presets
const presetCore = require('../core/presets');
// v2.20（回链）：GitLab ↔ 平台的深链拼装（纯函数；webhook 评论与徽章模板共用一套口径）
const backlink = require('../gitlab/backlink');
const { diagnosis } = require('../gitlab/diagnostics');

function gitlabFailure(res, err, target, code) {
  const d = err?.details || diagnosis(err, target);
  return safeJson(res, d.upstreamStatus >= 400 ? d.upstreamStatus : 502, {
    ok: false, code: code || ({ permission: 'INSTANCE_PERMISSION_DENIED', project_invisible: 'INSTANCE_PROJECT_INVISIBLE',
      mr_not_found: 'INSTANCE_MR_NOT_FOUND', token_invalid: 'INSTANCE_TOKEN_INVALID' }[d.reason]) || 'INSTANCE_UNREACHABLE', ...d, error: d.message
  });
}
// MR 身份串的唯一真源（生成/解析/匹配都不在这里手写 —— P0-9 的唯一硬改点）
const identity = require('../gitlab/identity');
const secrets = require('../gitlab/secrets');
const { sensitivePath } = require('../core/logprivacy');
const { createAdoptionPreview } = require('../gitlab/ownership');
// v2.20.4：一个 MR 只留一条智鉴评论（webhook / 手动回写 / 处置同步三处共用）
const { createMrNoteStore } = require('../gitlab/mrnote');
const { createPublisher } = require('../gitlab/publication');
// v2.21.0：结论写进 MR 描述顶部（评论会被后续提交记录压到最下，描述不会）
const mrdesc = require('../gitlab/mrdesc');

// 版本号：包根目录的 VERSION（app/ 的上一级）。前端据此分辨「页面是不是旧版」。
const APP_VERSION = (() => {
  try { return fs.readFileSync(path.join(__dirname, '..', '..', '..', 'VERSION'), 'utf8').trim(); }
  catch (e) { return 'unknown'; }
})();
const STARTED_AT = new Date().toISOString();

// v2.34.3：安全地写一条 JSON 响应 —— 顶层无闭包依赖，供 createApi 与用例直接求值。
// 起因（一次真实事故）：某个请求先发出了 200 响应头，随后读盘抛错冒泡到 server.js 的顶层 catch，
// catch 里无条件再 writeHead 写 500 → 抛 ERR_HTTP_HEADERS_SENT；而这个异常发生在 async handler
// 的 catch 块内部，没有任何收敛点，Node 22 以「未处理拒绝」直接退出进程 —— 一个请求失败拖垮整个平台。
// 现在：头已发 / 响应已结束 / 连接已销毁时，绝不二次写头、绝不二次 end，只记一条服务端日志后返回。
/**
 * 安全地写出 JSON 响应。响应已发出的四种形态一律跳过，不再尝试写响应。
 * @param {object} res HTTP ServerResponse（或具备同名字段/方法的假 res）
 * @param {number} code HTTP 状态码
 * @param {*} obj 响应体（会被 JSON.stringify）
 * @param {object} [headers] 附加响应头
 * @returns {void}
 */
function safeJson(res, code, obj, headers) {
  if (res.headersSent || res.writableEnded || res.destroyed || (res.socket && res.socket.destroyed)) {
    console.error('[api] 响应已发出，跳过重复写响应：status=' + code +
      ' headersSent=' + !!res.headersSent + ' writableEnded=' + !!res.writableEnded +
      ' destroyed=' + !!res.destroyed + ' socketDestroyed=' + !!(res.socket && res.socket.destroyed));
    return;
  }
  const body = JSON.stringify(obj);
  // v2.15.28：把响应挂到 res 上，交给 server.js 在请求结束时统一写运行日志。
  // 不在这里直接写日志，是为了让「一条请求 = 一条日志」包含状态码与耗时（由 server.js 计时）。
  try { res._runlogRes = res._runlogSensitive ? { status: code } : { status: code, body: obj }; } catch (e) { /* silent-ok: 运行日志挂载失败不影响响应写出 */ }
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, headers || {}));
  res.end(body);
}

// v2.6.33（加固 8）：body 解析错误按类型分流 —— 坏 JSON → 400「请求体不是合法 JSON」，
// 超上限 → 413「请求体过大」；错误对象带 status，由 server.js 统一映射状态码，
// 不再把原始解析错误/内部路径回显给客户端。
function readBody(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    let rejected = false;
    req.on('data', c => {
      if (rejected) return;   // 已判超限：后续数据直接丢弃（连接由 server.js 在响应写出后关闭）
      buf += c;
      if (buf.length > 32e6) {
        rejected = true;
        const e = new Error('请求体过大'); e.status = 413;
        reject(e);
      }
    });
    req.on('end', () => {
      if (rejected) return;
      const privateBody = req._runlogSensitive || sensitivePath((req.url || '/').split('?')[0]);
      try {
        const parsed = buf ? JSON.parse(buf) : {};
        if (privateBody) {
          const id = String(parsed?.id || parsed?.instanceId || '');
          req._runlogInstance = /^gli_[a-f0-9]{8}$/.test(id) ? id : '';
        } else req._runlogBody = parsed;      // v2.15.28：给运行日志留一份（日志层会打码 + 截断）
        resolve(parsed);
      }
      catch (e) {
        if (!privateBody) req._runlogBody = '（请求体不是合法 JSON，原长 ' + buf.length + '）';
        const err = new Error('请求体不是合法 JSON'); err.status = 400;
        reject(err);
      }
    });
    req.on('error', e => {
      if (rejected) return;
      rejected = true;
      reject(e);
    });
  });
}

function fullFilesFor(repo, base, target, paths) {
  const text = runGit(repo, ['diff', `${base}...${target}`, '--', ...paths]);
  return decorateHunks(parseUnifiedDiff(text));
}

// ---- v2.6.33（加固 4）：diff 结果缓存 ----
// 同一 (repo, base, target) 在 /api/diff、/api/estimate、/api/generate、/api/findings/generate
// 会各跑一遍 git diff + 解析。缓存 key 用 rev-parse 出的两个 sha：分支前进 → sha 变化 →
// 自动失效（无需 TTL）。上限 8 条，LRU 淘汰。
const DIFF_CACHE_MAX = 8;
const diffCache = new Map(); // key: path.resolve(repo)|baseSha|targetSha -> { files }

// v2.6.33（加固 6）：ref → commit sha（解析失败返回 null，调用方各自兜底）
function revResolve(repo, ref) {
  try { return runGit(repo, ['rev-parse', String(ref) + '^{commit}']).trim(); } catch (e) { return null; }
}

// Map 的 LRU 读写（命中/写入都把条目移到最新端，超上限淘汰最旧端）
function lruGet(map, k, max) {
  if (!map.has(k)) return undefined;
  const v = map.get(k);
  map.delete(k); map.set(k, v);
  return v;
}
function lruSet(map, k, v, max) {
  if (map.has(k)) map.delete(k);
  map.set(k, v);
  while (map.size > max) map.delete(map.keys().next().value);
}

// 取 diff 文件的统一入口（说明/发现/估算/差异展示共用，命中缓存不再重跑 git diff + parse）。
// sha 解析失败（仓库临时不可用等）不缓存、直接现算，保持旧行为。
function diffFilesCached(repo, base, target) {
  const bs = revResolve(repo, base);
  const ts = revResolve(repo, target);
  const k = path.resolve(repo) + '|' + bs + '|' + ts;
  if (bs && ts) {
    const hit = lruGet(diffCache, k, DIFF_CACHE_MAX);
    if (hit) return hit.files;
  }
  const files = decorateHunks(parseUnifiedDiff(runGit(repo, ['diff', `${base}...${target}`])));
  if (bs && ts) lruSet(diffCache, k, { files }, DIFF_CACHE_MAX);
  return files;
}

function selectDiffScope(files, paths, hunkIds) {
  if (paths && paths.length) files = files.filter(f => paths.includes(f.path));
  if (hunkIds && hunkIds.length) {
    const want = new Set(hunkIds);
    files = files.map(f => Object.assign({}, f, { hunks: f.hunks.filter(h => want.has(h.id)) }))
      .filter(f => f.hunks.length);
  }
  return files;
}

// v2.6.33（加固 4）：/api/estimate 与 /api/generate 的成本评估改用缓存 diff。
// 口径与 engine/cost.js 的 estimateGeneration 完全一致（该文件不在本次改动范围），
// 区别只在「取 diff」这一步走 diffFilesCached；KB 检索量同样计入输入 token。
async function estimateCached(repo, base, target, { paths, hunkIds, useKb, kind, kb, kbBranchMap } = {}) {
  const files = selectDiffScope(diffFilesCached(repo, base, target), paths, hunkIds);
  const est = estimateFromFiles(files, kind || 'explain');
  if (!useKb || !kb) return est;
  for (const pf of est.files) {
    const f = files.find(x => x.path === pf.path);
    if (!f || !(f.hunks || []).length) continue;
    // v2.15.0：估算与执行同口径 —— 只算与评审分支对齐的 git 知识库文档
    const refs = await kb.retrieve(repo, f.path + '\n' + f.hunks.map(h => h.diffText).join('\n'), 3, { branchMap: kbBranchMap });
    const kbChars = refs.reduce((s, r) => s + r.chunk.length, 0) + 200;
    pf.inputTokens += Math.ceil(kbChars / 3);
    est.totalIn += Math.ceil(kbChars / 3);
  }
  est.estCost = +(est.totalIn / 1e6 * PRICE.inPerM + est.totalOut / 1e6 * PRICE.outPerM).toFixed(2);
  // 阈值与 engine/cost.js 保持同值（高成本二次确认）
  est.confirmNeeded = est.estCost > 2 || est.totalIn > 120000;
  return est;
}

// v2.14.0：走读旅程的估价口径（契约 §6）—— 骨架固定约 2000 输入 + 每处 60 输入 / 200 输出。
// v2.15.11：改动超过 SKELETON_BATCH（60）处时骨架会分批（1 次文件级 + N 次批内），
//   输入略高于这里固定的 2000，priceNote 会如实补一句（口径仍「只会偏高不会低估」的近似值）。
// 与说明/检查的「按 diff 字符数折算」不同：旅程骨架只送 header+前 3 行，填肉才送全文，
// 所以按 hunk 数计价更接近真实消耗。价格常量仍取自 cost.js（PRICE），单价口径全项目一致。
function journeyEstimateOf(est) {
  const base = est && typeof est === 'object' ? est : {};
  const n = Number(base.totalHunks) || 0;
  const totalIn = SKELETON_IN_TOKENS + n * PER_HUNK_IN_TOKENS;
  const totalOut = n * PER_HUNK_OUT_TOKENS;
  const out = Object.assign({}, base, { totalIn, totalOut });
  out.estCost = +(totalIn / 1e6 * PRICE.inPerM + totalOut / 1e6 * PRICE.outPerM).toFixed(2);
  out.confirmNeeded = out.estCost > 2 || totalIn > 120000;
  out.priceNote = `走读旅程：骨架约 ${SKELETON_IN_TOKENS} 输入` +
    // v2.15.11：超过分批阈值时骨架会拆成「先排文件 + 按批排文件内」多次调用，
    // 输入会略高于上面的固定估值 —— 成本确认窗里必须如实说明（不能再说「骨架 1 次」）
    (n > SKELETON_BATCH
      ? `（改动 ${n} 处超过 ${SKELETON_BATCH} 处，排顺序会拆成「先排文件 + 分批排批内」多次调用，输入略高于此估值）`
      : '') +
    ` + 每处改动约 ${PER_HUNK_IN_TOKENS} 输入、${PER_HUNK_OUT_TOKENS} 输出；` + (base.priceNote || '');
  return out;
}

// ---- 安全（v2.6.30）：设置回显脱敏 ----
// agentEnv 是多行 KEY=VALUE 文本，回显时只给键名（值一律掩成 ***），防环境变量里的密钥经 /api/settings 泄漏。
function maskEnvText(envText) {
  return String(envText || '').split('\n').map(line => {
    const t = line.trim();
    if (!t || t.startsWith('#') || !t.includes('=')) return line;
    return t.slice(0, t.indexOf('=') + 1) + '***';
  }).join('\n');
}
// 保存时把「值仍是 ***」的行还原为服务端原值（与 apiKey 掩码「原样回传则保留原值」同一机制）；
// 用户新加的行、改过值的行按提交内容生效，删掉的行不再保留。
function restoreEnvText(submitted, original) {
  const orig = {};
  for (const line of String(original || '').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#') || !t.includes('=')) continue;
    orig[t.slice(0, t.indexOf('=')).trim()] = t.slice(t.indexOf('=') + 1);
  }
  return String(submitted || '').split('\n').map(line => {
    const t = line.trim();
    if (!t || t.startsWith('#') || !t.includes('=')) return line;
    const k = t.slice(0, t.indexOf('=')).trim();
    const v = t.slice(t.indexOf('=') + 1).trim();
    if (v === '***' && orig[k] !== undefined) return k + '=' + orig[k];
    return line;
  }).join('\n');
}

// ---- v2.19（T01）：设置接口的「老客户端垫片」 ----
// 落点变了（顶层单例 → 池子里 id 固定的那一条），但接口形状必须不变：
//   ① GET 仍回顶层 provider/model/baseUrl/apiKey 与 agent*，值一律由池里的条目派生（永不过期）；
//   ② POST 收到顶层字段时翻译成「对池里那一条的更新」，顶层字段不再具备权威性；
//   ③ 数组里那两条单例（main-model / main-agent）不会被数组提交冲掉（老客户端不提交它们）。
const POOL_MODEL_ID = engineTools.MAIN_MODEL_ID;   // 'main-model'（v2.17.0 已发版组合按它引用，**不可变**）
const POOL_AGENT_ID = engineTools.MAIN_AGENT_ID;   // 'main-agent'
const LEGACY_MODEL_FIELDS = ['provider', 'baseUrl', 'model', 'apiKey', 'llmTimeoutMs'];
const LEGACY_AGENT_FIELDS = ['agentEnabled', 'agentName', 'agentBridgeUrl', 'agentPreset',
  'agentModel', 'agentEnv', 'agentToken', 'agentTimeoutMs'];

function poolEntryOf(list, id) {
  return (Array.isArray(list) ? list : []).find(x => x && String(x.id || '') === id) || null;
}
function hasAnyField(body, keys) {
  return keys.some(k => Object.prototype.hasOwnProperty.call(body || {}, k));
}
// 保证单例条目在数组里存在「且只有一条」：老客户端的数组不含它 → 补回去；含它 → 原样保留。
function withSingletonEntry(list, entry) {
  const arr = Array.isArray(list) ? list.slice() : [];
  const id = String((entry && entry.id) || '');
  if (!id) return arr;
  if (!arr.some(x => x && String(x.id || '') === id)) arr.unshift(Object.assign({}, entry));
  return arr;
}
// 顶层模型字段 → 池里 main-model 的更新（掩码 Key 原样回传时保留旧值）
function applyLegacyModelFields(entry, body, prevApiKey) {
  if (!entry) return;
  if (body.provider !== undefined) entry.provider = String(body.provider || 'custom');
  if (body.baseUrl !== undefined) entry.baseUrl = String(body.baseUrl || '');
  if (body.model !== undefined) entry.model = String(body.model || '');
  if (body.apiKey !== undefined) {
    const k = String(body.apiKey || '');
    entry.apiKey = /\*{3,}/.test(k) ? String(prevApiKey || '') : k;
  }
  if (body.llmTimeoutMs !== undefined) {
    const n = Number(body.llmTimeoutMs);
    entry.timeoutMs = Number.isFinite(n) && n > 0 ? n : 0;
  }
  if (!entry.name || entry.name === '模型') entry.name = entry.model || '模型';
  entry.enabled = entry.enabled !== false;
}
// 顶层 agent 字段 → 池里 main-agent 的更新（token / env 掩码同样保留旧值）
function applyLegacyAgentFields(entry, body, prev) {
  if (!entry) return;
  if (body.agentName !== undefined) entry.agent = String(body.agentName || 'auto');
  if (body.agentBridgeUrl !== undefined) entry.bridgeUrl = String(body.agentBridgeUrl || '');
  if (body.agentPreset !== undefined) entry.preset = String(body.agentPreset || '');
  if (body.agentModel !== undefined) entry.model = String(body.agentModel || '');
  if (body.agentToken !== undefined) {
    const t = String(body.agentToken || '');
    entry.token = /\*{3,}/.test(t) ? String((prev && prev.token) || '') : t;
  }
  if (body.agentEnv !== undefined) {
    // 与老实现同口径：对象形式先归一成 KEY=VALUE 多行文本，再按 *** 行还原旧值
    const envIn = (body.agentEnv && typeof body.agentEnv === 'object')
      ? Object.entries(body.agentEnv).map(([k, v]) => `${k}=${v}`).join('\n')
      : body.agentEnv;
    entry.env = restoreEnvText(envIn, (prev && prev.env) || '');
  }
  if (body.agentTimeoutMs !== undefined) {
    const n = Number(body.agentTimeoutMs);
    entry.timeoutMs = Number.isFinite(n) && n > 0 ? n : 0;
  }
  if (body.agentEnabled !== undefined) entry.enabled = !!body.agentEnabled;
  if (!entry.name) entry.name = (entry.agent && entry.agent !== 'auto') ? entry.agent : '本地 Agent';
}

// 仓库文件清单缓存（v2.6.26：/api/code 按「只有文件名」的 loc 兜底定位时用）// v2.6.33（加固 5）：缓存 key 从 repo|ref 改为 repo|ref@sha（先 rev-parse）——
// 分支前进后 sha 变化，自动拿到新索引，不再需要「攒到 40 个 key 才 clear」的粗暴失效。
// 上限 16 条 LRU。
const REPO_IDX_CACHE_MAX = 16;
const repoFileIdxCache = new Map();
function repoFileIndex(repo, ref) {
  const sha = revResolve(repo, ref);
  const k = path.resolve(repo) + '|' + ref + '@' + (sha || String(ref || ''));
  const hit = lruGet(repoFileIdxCache, k, REPO_IDX_CACHE_MAX);
  if (hit) return hit;
  let list = [];
  try { list = runGit(repo, ['ls-tree', '-r', '--name-only', ref]).split('\n').filter(Boolean); } catch (_) { list = []; }
  lruSet(repoFileIdxCache, k, list, REPO_IDX_CACHE_MAX);
  return list;
}

// v2.6.27：全文态一次加载的行数（以本改动为中心，上下各 1000 行），以及单次请求上限
const CODE_FULL_SPAN = 1000;
const CODE_FULL_MAX = 4000;

// 取文件内容的统一入口：/api/code 的 snippet / full / find 三种模式共用同一套路径兜底
// （精确路径 → 同名文件 → 工作区未提交的新文件）
function readSource(repo, ref, rawPath, hint) {
  let resolved = '';
  let lines = fileLines(repo, ref, rawPath, { fresh: true });
  if (lines && lines.length) resolved = rawPath;
  let ambiguous = 0;
  if (!resolved) {
    const base = rawPath.split('/').pop();
    if (base) {
      const idx = repoFileIndex(repo, ref);
      const hits = idx.filter(p => p === base || p.endsWith('/' + base));
      if (hits.length) {
        ambiguous = hits.length;
        const hintDir = hint && hint.includes('/') ? hint.slice(0, hint.lastIndexOf('/')) : '';
        const sameDir = hintDir ? hits.filter(p => p.startsWith(hintDir + '/')) : [];
        resolved = sameDir[0] || hits[0];
        lines = fileLines(repo, ref, resolved, { fresh: true });
      }
    }
  }
  if (!resolved || !lines || !lines.length) {
    try {
      const abs = path.resolve(repo, rawPath);
      if (abs.startsWith(path.resolve(repo) + path.sep)) {
        lines = fs.readFileSync(abs, 'utf8').split('\n');
        resolved = rawPath;
      }
    } catch (_) { /* 忽略：文件确实不存在 */ }
  }
  return { path: resolved || '', lines: lines || [], ambiguous };
}

// MR 评审产物没有本地仓库路径（repo 是 gitlab-mr:<instance>:<pid>!<iid> 逻辑标识）。
// 生成/检查时平台会把 MR 源码 clone 到缓存目录，并记在 meta.runConfig.repo；/api/code 与
// /api/blob 共用这一份解析逻辑，避免两处漂移（/api/blob 展开上下文、/api/code 打开原文）。
function resolveMrCloneRepo(store) {
  const meta = (store && store.meta) || {};
  const cands = [];
  const push = (v) => {
    const s = String(v || '').trim();
    if (s && !cands.includes(s)) cands.push(s);
  };
  push(meta.runConfig && meta.runConfig.repo);
  const runs = Array.isArray(meta.runs) ? meta.runs : [];
  for (let i = runs.length - 1; i >= 0; i--) push(runs[i] && runs[i].runConfig && runs[i].runConfig.repo);
  for (const c of cands) {
    if (isLogicalRepoId(c)) continue;
    if (validateRepo(c)) return c;
  }
  return '';
}

// MR 请求的 repo 必须与产物所属 MR 一致，防止拿 A 产物的 key 读 B 的 clone/文件。
function mrStoreMatchesRepo(repo, store) {
  if (!store || !store.mr) return false;
  if (String(store.repo || '') === String(repo || '')) return true;
  const parsed = identity.parseRepoId(repo);
  return !!(parsed && identity.artifactMatches(parsed, store));
}

// 仓库内相对路径校验（/api/code 与 MR /api/blob 共用）：拒绝绝对路径、盘符、NUL、.. 逃逸。
function repoRelPath(raw) {
  const rawIn = String(raw || '').replace(/\\/g, '/').trim();
  if (!rawIn || path.isAbsolute(rawIn) || /^[A-Za-z]:/.test(rawIn) ||
    rawIn.includes('\0') || rawIn.split('/').includes('..')) return '';
  return rawIn.replace(/^(\.\/)+/, '').replace(/^\/+/, '').trim();
}

// v2.6.29：追问 / 实时解读 / 划词解读，必须和「生成」读同一份代码。
// 生成走队列（explainer / detector 内已对齐 target），这几条是同步接口，在这里对齐一次：
// 本地已在该提交 → 直接读工作区；不一致 → 建临时检出，用完立刻删（不常驻磁盘）。
// 返回值就是原来那个 repoPath 语义：GitLab MR 模式没有本地仓库，给 null。
async function withAgentRepo(repo, ref, fn, requireAligned = false) {
  if (!repo || /^gitlab-mr:/.test(repo)) {
    if (requireAligned) throw new Error('缺少可复核的目标仓库');
    return fn(null);
  }
  const key = 'ask-' + crypto.createHash('sha1').update(path.resolve(repo) + '|' + (ref || '')).digest('hex').slice(0, 10);
  const ws = await worktree.prepareAgentWorkspace({ repo, ref: ref || 'HEAD', key });
  try {
    if (requireAligned && ws.mode !== 'worktree' && ws.reason !== 'already-exact') throw new Error(ws.warning || '无法准备目标检出');
    return await fn(ws.dir);
  } finally { await worktree.releaseAgentWorkspace(ws); }
}

// 函数声明行识别（语言无关启发式，不引入语法解析）：搜索时「声明」排在「调用」前面，
// 搜 centroid 想先看到 centroid 的定义，而不是 17 处调用。
function isFuncLine(text, name) {
  const t = String(text || '');
  const trimmed = t.trim();
  if (!trimmed || /^(\/\/|\/\*|\*|#|--)/.test(trimmed)) return false;
  const nm = String(name || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!nm) return false;
  if (!new RegExp('(^|[^\\w$])' + nm + '\\s*\\(').test(t)) return false;
  // 显式声明关键字：js/ts/py/go/kotlin/scala
  if (new RegExp('\\b(?:function|def|func|fn|sub|class|interface|struct|trait)\\s+' + nm + '\\b').test(t)) return true;
  const indent = t.length - t.replace(/^\s+/, '').length;
  if (indent > 4) return false;
  // 行首是控制流关键字 → 是调用，不是声明
  if (/^(?:return|if|for|while|switch|catch|new|throw|else|elif|case|await)\b/.test(trimmed)) return false;
  // 修饰符 / 返回类型 + 名字(
  if (new RegExp('\\b(?:public|private|protected|static|final|abstract|synchronized|override|async|export)\\b[^;{}=]*' +
    nm + '\\s*\\(').test(t)) return true;
  // 兜底：行首可选「类型 + 空格」+ 名字(…) 且以 { 或 => 收尾（典型方法声明）
  if (new RegExp('^\\s*(?:[\\w<>\\[\\],.?\\s]+\\s+)?' + nm + '\\s*\\([^;]*\\)\\s*(?:\\{|=>|:)').test(t)) return true;
  return false;
}

// v2.15.30：本地 agent 模式的「必须读仓库」硬要求。
// 用户诉求（原话）：追问质量是核心，agent 不能只看贴给它的几行，要自己去仓库里核对。
// 这段会拼进 agent 的 question，最终进 CLI 的提示词；模型直连（没有仓库读权限）不走这条。
const AGENT_READ_DIRECTIVE =
  '【硬性要求】不要只依据我贴给你的片段作答。请先用 Read / Grep / git log 在这个仓库里核对：' +
  '① 这段代码所在函数的完整实现与它调用的下层；② 相关变量的类型/来源；③ 谁调用它、失败会传导到哪里。' +
  '核对这些之后再回答，并在回答末尾单起一行「依据：文件:行、文件:行」列出你实际读过并据以判断的位置。' +
  '如果仓库里读不到关键部分，就明确说「未能确认 X」，不要凭片段推测。';

// 给模型直连用的诚实标注：它看不到仓库，只有这几块材料
function truncatedNote(truncated, shown) {
  const total = Number(truncated) || 0;
  if (!total || total <= (shown || 0)) return '';
  return `（该处改动共 ${total} 行，以上仅为前 ${shown || 120} 行，后半部分未提供给你；如判断需要请说明「看不到后半部分」）`;
}

// settings.askHistoryMax：追问带上多少轮历史。未配置 / 非法 / <1 回落 6；上限 20。
function askHistoryMaxOf(llm) {
  let n = NaN;
  try {
    n = Number(((llm && llm.loadSettings()) || {}).askHistoryMax);
  } catch (e) {
    // silent-ok: settings.json 读不出来或字段不可解析时按默认 6 轮追问，不能因为一条历史配置让追问整体失败
    n = NaN;
  }
  if (!Number.isFinite(n) || n < 1) return 6;
  return Math.min(20, Math.floor(n));
}

// 说明与检查共享 meta.runConfig。派生操作只取来源类型相同的快照。
function sourceRunConfig(store, kind) {
  const meta = (store && store.meta) || {};
  const latest = meta.runConfig;
  if (!kind || (latest && latest.kind === kind)) return latest;
  const run = (meta.runs || []).slice().reverse().find(r => r.kind === kind && r.runConfig);
  return run ? run.runConfig : (latest && !latest.kind ? latest : null);
}

/**
 * v2.19（T02）：这份产物「用哪个组合生成的」→ 该组合的会话复用开关。
 *
 * 为什么从产物反查而不是看当前设置：追问/解读是对历史产物的补充操作，必须与「当初生成它的
 * 那一份组合」保持同一口径 —— 用户后来新建/改了别的组合，不该改变这份产物的行为。
 *
 * 组合被删 / 读不到 / 没有组合身份（老产物、手勾工具生成）→ 一律 false（不复用）。
 * 绝不抛错：追问不能因为「组合已删除」而失败（这是最容易被踩到的降级点）。
 *
 * @param {object} store 评审产物
 * @param {object|null} presets 组合存储（未装配时为 null）
 * @returns {Promise<boolean>}
 */
async function reuseOfReview(store, presets, kind, presetId) {
  const id = presetId ?? sourceRunConfig(store, kind)?.preset?.id;
  if (!id || !presets) return false;
  try {
    const one = await presets.get(id);
    return !!(one && one.sessionReuse);
  } catch (e) {
    return false;   // silent-ok: 组合已删除/读盘失败 → 按「不复用」继续，追问本身不能因此报错
  }
}

function createApi(deps) {
  const profiles = createProfiles(deps.meta, deps.now);
  // v2.34.3：全部 353 处 json(res, …) 与 return { …, json, … } 统一委托到顶层的 safeJson
  // （响应已发出时不二次写响应）。只加这一行接线，调用点一个都不用改。
  const json = safeJson;
  const { artifacts, queue, llm, kb, agent, config, appTitle, rules, gitlab, archive, auth, site, bench, critic, runlog } = deps;
  const activeActive = config?.deployment?.mode === 'active-active';
  // v2.23：GitLab 实例存储（server.js 注入）。缺省 null = 未装配（单测直调 createApi 时）——
  // 此时所有「实例」相关接口明确报错，而不是静默返回空表或落到某个实例上。
  const instances = deps.instances || null;
  const adoptionPreview = deps.adoptionPreview || createAdoptionPreview();

  async function withReviewRepo(store, repo, fn, ref, requireAligned = false) {
    if (!/^gitlab-mr:/.test(repo || '')) return withAgentRepo(repo, ref || store.target, fn, requireAligned);
    const rp = await trigger.resolveMrRepo(store.mr);
    if (!rp.ok) throw new Error(rp.error || '无法准备 MR 检出目录');
    return withAgentRepo(rp.repo, ref || rp.target, fn, requireAligned);
  }

  // 复核发现缺少改动上下文（产物老旧 / 上下文丢失 / MR 更新后旧锚点残留）时，先尝试按锚点
  // 从当前差异里把 hunk 正文找回来。恢复成功就不该降级，更不该说成「agent 不可用」。
  // 本地仓库按 base...target 重算 diff；MR 按产物所属实例重新拉 MR diff。
  async function recoverFindingContext(store, repo, hid) {
    const pick = (files) => {
      for (const f of files || []) {
        for (const h of f.hunks || []) {
          if (h.id === hid) return { file: f.path, header: normalizeHeader(h.header), diffText: h.diffText || '' };
        }
      }
      return null;
    };
    try {
      if (/^gitlab-mr:/.test(String(repo || '')) && store && store.mr) {
        const rt = await resolveGitlabFor(storedInstanceId(store));
        if (!rt.ok || !rt.client || typeof rt.client.getMRDiff !== 'function') return null;
        const { diffText } = await rt.client.getMRDiff(store.mr.projectId, store.mr.iid);
        return pick(decorateHunks(parseUnifiedDiff(String(diffText || ''))));
      }
      if (!repo || !store) return null;
      const diff = runGit(repo, ['diff', `${store.base}...${store.target}`]);
      return pick(decorateHunks(parseUnifiedDiff(diff)));
    } catch (e) {
      /* silent-ok: 恢复失败按「缺少改动上下文」处理，不影响其它发现的复核 */
      return null;
    }
  }

  async function answerForReview(store, repo, ids, makeRequest) {
    const tools = engineTools.selectedTools(ids, llm, agent);
    const runner = tools && (tools.find(t => t.kind === 'agent') || tools[0]);
    if (runner && runner.kind === 'model') {
      return { answer: await llm.llmChatWith(runner.cfg, makeRequest(null).messages), via: 'model' };
    }
    const cfg = runner ? runner.cfg : agent.agentConfig?.();
    const answer = path => agent.aiAnswer(makeRequest(path), cfg);
    return cfg?.enabled !== false ? withReviewRepo(store, repo, answer) : answer(null);
  }

  function reviewSource(store, hunkId, sourceKind, findingIndex) {
    const meta = store.meta || {};
    const hunk = (store.hunks || {})[hunkId];
    const findings = (store.findings || {})[hunkId] || [];
    const finding = findings[findingIndex] || findings[0];
    const hasExplanation = hunk || (!finding && (Object.keys(store.hunks || {}).length || 'explainGenerators' in meta));
    const kind = sourceKind === 'findings' || !hasExplanation ? 'findings' : 'explain';
    const field = kind === 'explain' ? 'explainGenerators' : 'findingsGenerators';
    const item = kind === 'explain' ? hunk : finding;
    const rc = sourceRunConfig(store, kind);
    const presetId = item?.sourcePresetId ?? rc?.preset?.id ?? '';
    if (item && field in item) return { kind, ids: item[field], presetId };
    if (field in meta) return { kind, ids: meta[field], presetId };
    const tools = rc && rc.tools && rc.tools[kind === 'explain' ? 'explain' : 'check'];
    return { kind, ids: Array.isArray(tools) ? tools.map(t => t.id).filter(Boolean) : null, presetId };
  }

  /**
   * 这个实例配置的组合「能不能用于自动评审」（T16）。返回 'personal' | 'missing' | 'stale' | ''。
   *
   * 两条信息源要一起看，缺一不可：
   *   · 现算（presets.get，不过可见性）：权威 —— 用户把组合改成团队可见后**立刻**恢复可用；
   *   · 落盘标记 `instance.presetInvalid`：组合表读不到（存储抖动 / 迁移中途）时的唯一依据 ——
   *     没有它，「读不到」会被当成「没问题」，历史遗留的 personal 组合就会静默按默认组合跑（PRD 明令禁止）。
   *
   * @param {object} instance 实例实体
   * @param {string} presetRef 实例配置里的组合 id
   * @returns {Promise<'personal'|'missing'|'stale'|''>}
   */
  async function presetProblemOf(instance, presetRef, presetState) {
    const ref = String(presetRef == null ? '' : presetRef).trim();
    if (!ref) return '';
    const marked = String((instance && instance.presetInvalid) || '');
    const ps = presetState || await presetStateOf(ref);
    if (ps.state === 'personal') return 'personal';
    if (ps.state === 'missing') return 'missing';
    if (ps.state === 'stale') return 'stale';
    if (ps.state === 'ok') return '';
    // 组合表读不到（unknown）：只能信落盘标记
    return marked || 'unknown';
  }

  /**
   * 按 instanceId 取 GitLab client（REST / trigger 的实例解析，规则与 webhook 同口径，**绝不猜**）：
   *   传了 id → 必须存在（404）；没传 → 0 个启用实例 502 / 恰好 1 个用它 / ≥2 个 400。
   * @returns {Promise<{ok:true, client:object, instance:object|null}|{ok:false, status:number, body:object}>}
   */
  async function resolveGitlabFor(idOrEmpty) {
    const id = String(idOrEmpty == null ? '' : idOrEmpty).trim();
    if (gitlab && typeof gitlab.resolveForRequest === 'function') return await gitlab.resolveForRequest(id);
    // 未装配 gateway（单测直调 createApi / 极简装配）：沿用单实例语义
    return { ok: true, client: gitlab, instance: null };
  }

  /**
   * Webhook 入口的实例解析 + 验签。
   * 装配了 gateway 就走完整的 W1–W10；**未装配**（单测直接注入单实例 client / 内嵌使用）时
   * 沿用老的单实例验签语义，并把 config.gitlab.autoReview 当作「默认实例」的配置 ——
   * 这样一条老部署的 webhook 行为一个字都不变。
   */
  async function webhookRoute(req, body) {
    if (gitlab && typeof gitlab.resolveForWebhook === 'function') return await gitlab.resolveForWebhook(req, body);
    if (!gitlab || typeof gitlab.verifyWebhook !== 'function') {
      return { ok: false, status: 502, code: 'NO_INSTANCE', body: { ok: false, code: 'NO_INSTANCE', error: '还没有接入任何 GitLab 实例：请先在「GitLab 集成」面板新增一个。' } };
    }
    const v = gitlab.verifyWebhook(req, body);
    if (!v.ok) {
      return { ok: false, status: v.error ? 401 : 200, code: v.error ? 'WEBHOOK_BAD_SECRET' : 'NOT_MR_EVENT', body: v.error ? { ok: false, error: v.error } : { ok: true, ignored: true } };
    }
    const cfgAr = (config.gitlab && config.gitlab.autoReview) || {};
    return {
      ok: true,
      client: gitlab,
      event: Object.assign({}, v.event, { instanceId: '' }),
      params: v.params,
      instance: {
        id: '', name: '', baseUrl: gitlab.baseUrl || '', publicBaseUrl: '', enabled: true,
        status: { state: 'untested', message: '', at: null },
        autoReview: {
          preset: cfgAr.preset || '',
          mode: cfgAr.mode || 'single',
          explain: backlink.onOff(cfgAr.explain, true),
          autoVerify: backlink.onOff(cfgAr.autoVerify, true),
          onActions: Array.isArray(cfgAr.onActions) && cfgAr.onActions.length ? cfgAr.onActions : backlink.DEFAULT_ON_ACTIONS
        }
      }
    };
  }

  /**
   * MR 身份串：有实例 → 新串；没实例（未装配实例存储的内嵌/单测形态）→ 旧串。
   * 生产装配（server.js 注入 instances）下，调用方必须先解析出实例，这边不允许「悄悄用旧串」。
   */
  function mrRepoIdOf(instanceId, projectId, iid) {
    const inst = String(instanceId || '').trim();
    if (inst) return identity.mrRepoId(inst, projectId, iid);
    return identity.mrRepoIdLegacy(projectId, iid);
  }

  // 只读身份解析：启用实例数量与远端同号 MR 均不是归属证明。
  function storedInstanceId(store) {
    return String(identity.historyIdentity(store?.mr, store?.repo)?.instanceId || '');
  }

  /**
   * 取「某实例」的 client（同步）。实例被删除 → null（调用方跳过回写或给专门文案，Q2/F6）。
   */
  function instanceClientOf(instanceId) {
    const id = String(instanceId || '').trim();
    if (!id) return null;
    if (gitlab && typeof gitlab.forInstance === 'function') return gitlab.forInstance(id);
    return null;
  }
  // v2.16.0：触发服务层（REST 与 MCP 共用）。server.js 会显式注入，缺省时这里自建（兼容直接调 createApi 的单测）。
  const trigger = deps.trigger || createTriggerService(deps);
  // v2.18：评审组合存储（server.js 注入）。未装配时 /api/presets* 明确 500，而不是静默返回空表。
  const presets = deps.presets || null;
  // v2.20（T06）：全局并发闸门（server.js 注入 createGate 实例；未装配时返回 null）。
  // 只读它的 stats()，绝不对闸门做任何控制动作 —— 接口层不该有「放行/掐断」的权力。
  const gates = deps.gates || {};
  async function gateStats() {
    const one = async (g) => {
      if (!g || typeof g.stats !== 'function') return null;
      try {
        const s = await g.stats() || {};
        return {
          inflight: Number(s.inflight) || 0, max: Number(s.max) || 0,
          waiting: Number(s.waiting) || 0, peak: Number(s.peak) || 0
        };
      } catch (e) { return null; /* silent-ok: 闸门读不到数字不该让任何接口失败 */ }
    };
    const [llm, agent] = await Promise.all([one(gates.llm), one(gates.agent)]);
    return { llm, agent };
  }
  // v2.15.31：说明 / 发现的版本操作（core/versions.js 纯函数，接口层只做分派与落盘）
  const {
    ensureNote, appendNoteVersion, restoreNoteVersion, noteView, setNoteView,
    ensureFinding, appendFindingVersion, restoreFindingVersion, setFindingView, FINDING_FIELDS
  } = require('../core/versions');

  // 三个动作共用：edit（追加内容版本）/ view（切当前查看）/ restore（老版本复制成新版本）
  function applyVersionAction(pathname, target, body, meta) {
    const action = pathname.split('/').pop();
    if (action === 'edit') {
      if (target.versions && target.body === undefined && FINDING_FIELDS.some(k => k in target)) {
        // 发现：只允许改这四个可编辑字段，severity/category 属于模型结论不动
        const patch = {};
        for (const k of ['title', 'description', 'evidence', 'suggestion']) {
          if (body[k] !== undefined) patch[k] = String(body[k]);
        }
        if (!Object.keys(patch).length) return { ok: false, error: '没有要修改的字段' };
        if (patch.title !== undefined && !patch.title.trim()) return { ok: false, error: '标题不能为空' };
        appendFindingVersion(target, patch, meta);
        return { ok: true };
      }
      const text = String(body.body == null ? '' : body.body).trim();
      if (!text) return { ok: false, error: '说明内容不能为空' };
      if (text.length > 20000) return { ok: false, error: '说明过长（上限 20000 字）' };
      appendNoteVersion(target, text, meta);
      return { ok: true };
    }
    if (action === 'version') {
      const v = Number(body.v);
      const ok = target.versions && target.versions.some(x => Number(x.v) === v);
      if (!ok) return { ok: false, error: '没有这个版本' };
      if ('body' in target) setNoteView(target, v); else setFindingView(target, v);
      return { ok: true };
    }
    if (action === 'restore') {
      const v = Number(body.v);
      const out = 'body' in target ? restoreNoteVersion(target, v, meta) : restoreFindingVersion(target, v, meta);
      if (!out) return { ok: false, error: '没有这个版本' };
      return { ok: true };
    }
    return { ok: false, code: 404, error: '不支持的版本操作：' + action };
  }

  // MR 以已授权的产物为边界，离线核对最后导入的 diff。磁盘仓库沿用代码目录白名单。
  function ratingVisible(store, me, req) {
    if (req._guest || (auth?.enabled && !me?.username)) return false;
    if (store.mr) return true;
    return !!store.repo && repoWhitelisted(store.repo, me);
  }

  function reviewForReader(raw, me, req) {
    const store = ensureStoreShape(raw);
    return reviewForRatingAccess(store, ratingVisible(store, me, req));
  }

  function currentRatingDiff(store) {
    if (store.mr) return cachedMrDiff(store);
    const { repo, base, target } = store;
    if (!repo || !isSafeRef(repo, base) || !isSafeRef(repo, target)) {
      throw Object.assign(new Error('无法核对当前比对修订，请刷新 diff'), { status: 409 });
    }
    const baseSha = revResolve(repo, base), headSha = revResolve(repo, target);
    if (!baseSha || !headSha) throw Object.assign(new Error('无法核对当前提交'), { status: 409 });
    try {
      const ids = hunkIdsOf(diffFilesCached(repo, baseSha, headSha));
      const diffBaseSha = runGit(repo, ['merge-base', baseSha, headSha]).trim();
      return { headSha, baseSha, diffBaseSha, diffFingerprint: fingerprintOf(ids) };
    } catch (cause) {
      throw Object.assign(new Error('无法核对当前 diff，请刷新比对', { cause }), { status: 409 });
    }
  }

  function mrDiffSnapshot(files, mr) {
    return { headSha: mr.lastCommit || null, diffBaseSha: mr.diffBaseSha || null, diffFingerprint: fingerprintOf(hunkIdsOf(files)) };
  }

  // ---- 关于产物：所有读写都经 ArtifactStore（个人模式 = 本地 JSON，格式兼容 v1） ----
  const loadStore = (key) => artifacts.loadReview(key);
  const saveStore = (key, store) => artifacts.saveReview(key, store);
  const storeKey = (repo, base, target) => artifacts.storeKey(repo, base, target);
  // 先复制正文，再保存新锚点；索引写成后才允许删旧正文。
  async function copyMovedFlowcharts(key, moves, existing) {
    const copied = [];
    if (!artifacts.loadFlowchartHtml) return copied;
    for (const { from, to } of moves) {
      try {
        if (existing.has(to)) { copied.push(from); continue; }
        const html = await artifacts.loadFlowchartHtml(key, from);
        if (html !== null && html !== undefined) {
          await artifacts.saveFlowchartHtml(key, to, html);
          copied.push(from);
        }
      } catch (e) { if (activeActive) throw e; /* silent-ok: 单机保留既有的可选流程图降级 */ }
    }
    return copied;
  }
  async function deleteOldFlowcharts(key, ids) {
    if (!artifacts.deleteFlowchartHtml) return;
    for (const id of ids) {
      try { await artifacts.deleteFlowchartHtml(key, id); }
      catch (e) { if (activeActive) throw e; /* silent-ok: 单机兼容旧图清理失败仍可读评审 */ }
    }
  }
  // MR 产物定位器（api 与 trigger 共用同一实现，见 core/mrstores.js）
  const mrStoreLocator = createMrStoreLocator({ artifacts, gitlab });
  // v2.20.4：MR 评论「只留一条」的统一入口（有就 edit，没有才 post；noteId 落盘）
  const mrNoteStore = createMrNoteStore({
    meta: deps.meta,
    // 每次调用现解析 client（实例改了令牌/地址，下一次回写立刻用新的 —— 保存即生效）
    resolveClient: instanceClientOf,
    legacyFallbackAllowed: () => false,
    gitlab,
    log: (level, msg) => {
      try { if (runlog && typeof runlog.write === 'function') runlog.write({ kind: 'api', level, path: 'mrnote', status: 200, actor: 'gitlab-sync', res: String(msg).slice(0, 400) }); }
      catch (e) { /* silent-ok: 日志失败不影响同步本身 */ }
    }
  });

  const publication = createPublisher({ meta: deps.meta, writeNote: mrNoteStore.upsert, writeDescription: syncMRDescription,
    withLock: activeActive && ((id, action) => deps.meta.locks.run('publication', id, action)) });
  function publicationView(result) {
    return result && { publication: result.publication, comment: result.comment, desc: result.desc, digest: result.digest,
      ...(result.noteId ? { noteId: result.noteId } : {}),
      ...(Number.isInteger(result.commentCount) ? { commentCount: result.commentCount } : {}) };
  }

  /**
   * 某个评审组合「在自动评审（webhook）下能不能用」（T07 §5 的守卫依据）。
   *
   * 为什么不用 presets.resolve(ref, null)：`visibleTo` 对 user=null 走的是「本地模式全部可见」，
   * 于是 personal 组合在 webhook 上下文里**会**被判为可见 —— 那就等于偷偷用别人的个人组合跑自动评审。
   * 所以这里按 scope 显式判定（口径变更：实例的组合只能用团队组合）。
   *
   * @returns {Promise<{state:'none'|'ok'|'personal'|'missing'|'stale'|'unknown', name?:string, missing?:Array}>}
   */
  async function presetStateOf(presetId) {
    const id = String(presetId == null ? '' : presetId).trim();
    if (!id) return { state: 'none' };
    if (!presets || typeof presets.get !== 'function') return { state: 'unknown' };
    let p = null;
    try { p = await presets.get(id); }
    catch (e) { /* silent-ok: 存储不可读时阻止入队，保留重投入口。 */ return { state: 'unknown' }; }
    if (!p) return { state: 'missing' };
    if (p.scope !== 'team') return { state: 'personal', name: p.name };
    let refs = { ok: true, missing: [] };
    try { refs = presets.checkRefs ? presets.checkRefs(p) : presetCore.validateRefs(p, presets.catalog?.() || []); }
    catch (e) { /* silent-ok: 无法校验引用时阻止本次入队，保留重投入口。 */ return { state: 'unknown' }; }
    if (refs.ok === false) return { state: 'stale', name: p.name, missing: refs.missing || [] };
    return { state: 'ok', name: p.name, preset: p };
  }

  // v2.15.6：会话 cookie 名跟随实例（默认带端口），避免同机多实例互相顶掉登录态
  function setSessionCookie(res, token) {
    const name = (auth && auth.cookieName) || 'crv_token';
    res.setHeader('Set-Cookie', `${name}=${token}; HttpOnly; Path=/; Max-Age=604800; SameSite=Lax`);
  }

  const currentUser = async (req) => {
    if (auth?.resolveUser || auth?.userOf) {
      const u = await (auth.resolveUser || auth.userOf).call(auth, req, { readOnly: !!req._guest || req.method === 'GET' || req.url?.split('?')[0] === '/api/gitlab/open' });
      if (u) return u;
    }
    if (auth?.enabled) return { username: '', role: 'viewer' };
    return { id: 'local', username: 'local', displayName: '本地模式', role: 'owner' };
  };

  // 评论/处置/归档的作者署名：登录模式用真实用户名（前端按成员表映射成显示名，@ 提及可命中）；
  // 免登录个人模式（auth.enabled: false）沿用 local（评审笔记语义）
  const actorOf = (who) => {
    if (!(auth && auth.enabled)) return 'local';
    // v2.15.20：署名优先用「显示名」，没有才回退用户名。
    // 原来只用 username，与 06-协作 文档「评论署名 = 登录账号（显示名优先）」不一致 ——
    // 用户在用户管理里设了显示名，评论里却看到一串账号名（c7-gaps 的 COL-06 抓到的）。
    const name = (who && (who.displayName || who.username)) || '';
    return name && name !== 'local' ? name : 'local';
  };

  // ---- MR 评审产物定位（/api/files 的 MR 分支用）----
  // 实现抽到 core/mrstores.js：trigger 侧要按同一口径把生成结果写回「用户眼前那份 MR 产物」，
  // 两处必须是同一份查找逻辑（三级递降：正方向 → 反方向 → 按 repo 反查消歧），否则会各写一套再漂移。
  const { mrRepoId, findMrStore } = mrStoreLocator;

  // 逻辑标识（MR 评审）遇到「按仓库路径用」的接口时的统一说法：不跑 git，直接讲清怎么办
  const MR_NO_LOCAL_REPO_MSG = '这是 GitLab MR 评审（repo 为逻辑标识 gitlab-mr:<projectId>!<iid>），没有本地仓库；本操作用不到它';
  const MR_OPEN_HINT_MSG = 'MR 评审请用「从 GitLab 打开」进入（POST /api/gitlab/open），不支持按仓库路径重新比对';
  const MR_ESTIMATE_HINT_MSG = 'MR 评审的估算请带上 mr:{projectId,iid}（服务端据此从 GitLab 取 diff 估算）';
  // v2.25：走读旅程同样吃 mr 参数（服务端据此把该 MR 的源码拉到本地检出再生成）。
  // 漏带时给可操作提示，不回「仓库无效」——那句话对用户没有下一步。
  const MR_JOURNEY_HINT_MSG = 'MR 评审生成走读旅程请带上 mr:{projectId,iid}（repo 是逻辑标识，本机没有这个仓库；服务端会拉该 MR 的源码）';

  // 从产物 contexts 还原 hunk 正文 —— 输出结构与 /api/files 本地分支完全一致：
  // { files: { [path]: { path, hunks: [{ id, header, lines }] } } }
  // contexts[hunkId] = { file, header, diffText, truncated, lines }
  // 其中 diffText 就是 hunk 正文各行 join('\n') 的结果（见 diffparse.decorateHunks），
  // split 回来即可得到前端渲染用的 lines；id 直接用产物里的 id，保证与说明/发现/评论的锚点一致。
  function mrHunksFromContexts(store, paths) {
    const want = new Set(paths);
    const out = {};
    for (const [id, c] of Object.entries((store && store.contexts) || {})) {
      if (!c || !want.has(String(c.file))) continue;
      const body = String(c.diffText || '');
      if (!out[c.file]) out[c.file] = { path: c.file, hunks: [] };
      out[c.file].hunks.push({ id, header: c.header || '', lines: body ? body.split('\n') : [] });
    }
    return out;
  }

  // v2.9.0：生成/检查的文件过滤（跳过目录 / 跳过非代码文档）。
  // body 显式携带（含空数组/ false = 本次不过滤）优先；未携带回落设置默认（genSkipDirs/genSkipNonCode）。
  function resolveSkip(body) {
    const s = llm.loadSettings();
    const hasDirs = Object.prototype.hasOwnProperty.call(body, 'skipDirs');
    const hasNc = Object.prototype.hasOwnProperty.call(body, 'skipNonCode');
    const skipDirs = hasDirs ? parseSkipDirs(body.skipDirs) : parseSkipDirs(s.genSkipDirs || '');
    const skipNonCode = hasNc ? !!body.skipNonCode : !!s.genSkipNonCode;
    return { skipDirs, skipNonCode };
  }
  function skipActive(skip) { return !!(skip.skipNonCode || skip.skipDirs.length); }

  // ---- v2.17：「每次调用可勾选工具」的请求字段 ----
  // body.tools = { explain: [id...], check: [id...] }；元素是工具 id（main-model / main-agent / m_xxxxxxxx / a_xxxxxxxx）。
  // 不传 / 空数组 → { ids: null }，完全沿用旧默认行为（说明按 viaAgent、检查按 mode），老客户端不受影响。
  function toolSelectionOf(body, kind) {
    const raw = (body && body.tools && typeof body.tools === 'object') ? body.tools[kind] : undefined;
    return engineTools.normalizeToolIds(raw, kind);
  }
  // 勾选的 id → 真实工具条目（模型 + agent 一起查）。missing = 不存在或已停用。
  function pickToolEntries(ids) {
    const models = (llm && typeof llm.modelToolEntries === 'function') ? llm.modelToolEntries() : [];
    const agents = (agent && typeof agent.agentToolEntries === 'function') ? agent.agentToolEntries() : [];
    return engineTools.pickByIds(models.concat(agents), ids || []);
  }

  // v2.15.0：知识库 git 来源（克隆 / 按分支同步 / 预检）。
  // 克隆放站点工作目录的 kbgit/ 下；落盘后清掉 kb 的检索缓存（否则同步完还会读到旧文档）。
  const kbsource = createKbSource({
    artifacts,
    locks: activeActive && deps.meta.locks,
    dataDir: () => (site && typeof site.getDataDir === 'function' ? site.getDataDir() : require('os').tmpdir()),
    onSaved: () => { try { if (kb && typeof kb.bust === 'function') kb.bust(); } catch (e) { /* 忽略 */ } }
  });

  // 活动判断和进度列表共用 key、实例及 MR 的匹配规则。
  async function listReviewJobs(key, store, activeOnly, listedJob = () => true) {
    let rows = (await queue.listByKey(key, { activeOnly })).filter(listedJob);
    let keyMissed = false;
    // v2.22.7（用户报障：用深链打开页面时看不到正在跑的任务进度，但「生成 AI 说明」还能点）：
    // 任务实际用的 key 可能和产物 key 不同 —— MR 场景的 storeKey 由 clone 后的实际分支算出，
    // 两次并发请求各算一个 key 时就分裂了。用深链里的 key 查不到任务，进度框自然出不来。
    // 兜底：这个产物是 MR 评审 → 再按「MR 身份」查一次，把在跑的都带回来（并回传实际 key，
    // 前端据此把进度框挂到正确的那份任务上）。
    const owner = identity.historyIdentity(store?.mr, store?.repo);
    if (owner) {
      const instanceId = owner.instanceId;
      const exact = j => {
        const p = j.payload || {};
        const m = identity.historyIdentity(p.mr, p.storeRepo);
        if (!m) return p.key === key;
        if (m.iid !== owner.iid || m.projectId !== owner.projectId) return false;
        if (!m.instanceId) return p.key === key;
        return m.instanceId === instanceId;
      };
      rows = rows.filter(exact);
      const direct = rows.length;
      const matches = new Map(rows.map(j => [j.id, j]));
      if (instanceId && typeof queue.listActiveOfMr === 'function') {
        for (const id of await queue.listActiveOfMr(identity.mrIdentityOf({ ...owner, instanceId }))) {
          const j = await queue.get(id);
          if (j && ['pending', 'running'].includes(j.status) && !j.canceled && exact(j) && !leaseExpired(j) && listedJob(j)) matches.set(id, j);
        }
      }
      rows = [...matches.values()];
      keyMissed = !direct && rows.length > 0;
    }
    return { rows, keyMissed };
  }

  // v2.15.4：同一份评审同时只允许一个任务在跑。
  // 之前再点一次「生成」会真的并行跑两个（队列 concurrency=2）：成本翻倍、两个进度框，
  // 而且两个任务都是「读最新产物 → 整份写回」，并发写会互相覆盖（丢更新）。
  async function activeJobOf(key, store) {
    if (!key || typeof queue.listByKey !== 'function') return null;
    try {
      const { rows } = await listReviewJobs(key, store, true);
      const j = (rows || [])[0];
      if (!j) return null;
      return {
        id: j.id, type: j.type, label: j.label || '',
        progress: (j.progress || []).slice(-3).map(x => String(x))
      };
    } catch (e) { return null; }
  }
  // 取消是「文件间」协作式停止，所以要等它真的退出再入队新的，否则会重叠跑一小段
  async function cancelAndWait(id, ms) {
    try { await queue.cancel(id); } catch (e) { /* 忽略 */ }
    const deadline = Date.now() + (ms || 6000);
    while (Date.now() < deadline) {
      let j = null;
      try { j = await queue.get(id); } catch (e) { j = null; }
      if (!j || j.done || ['canceled', 'failed', 'done'].includes(j.status)) return true;
      await new Promise(r => setTimeout(r, 150));
    }
    return false;
  }

  /**
   * v2.27（任务状态管理规范 1.3/1.4）：批量取消并等待退出 —— **共享一个截止时间**。
   * 为什么不能逐个 cancelAndWait：webhook 有对端超时（GitLab 默认 10 秒）。两个任务各等
   * 6 秒 = 12 秒，必然超时，表现为 GitLab 侧「internal error / 空响应」，而服务端其实还在跑
   * （实测踩到：新任务压根没建出来，MR 上什么都没发生）。
   * @returns {{exited:string[], timedOut:string[]}}
   */
  async function cancelAndWaitMany(ids, ms) {
    const list = [...new Set((ids || []).map(String).filter(Boolean))];
    const out = { exited: [], timedOut: [] };
    if (!list.length) return out;
    // 先全部发取消（协作式停止：让每个 handler 在下一个检查点就退出，而不是排队等）
    for (const id of list) {
      try { await queue.cancel(id); } catch (e) { /* silent-ok: 单个取消失败仍继续等其余任务 */ }
    }
    const deadline = Date.now() + (ms || 6000);
    const left = new Set(list);
    while (left.size && Date.now() < deadline) {
      for (const id of [...left]) {
        let j = null;
        try { j = await queue.get(id); } catch (e) { j = null; }
        if (!j || j.done || ['canceled', 'failed', 'done', 'abandoned'].includes(j.status)) {
          left.delete(id); out.exited.push(id);
        }
      }
      if (!left.size) break;
      await new Promise(r => setTimeout(r, 150));
    }
    out.timedOut = [...left];
    return out;
  }

  // 预检 + 实拉：返回 { need:[缺分支] } 或 { branchMap, warnings }
  //  - 缺分支且用户还没选（没有 kbBranchPlan）→ 交给 HTTP 层回 needKbBranch，不入队；
  //  - 否则按 plan 逐源同步（每次生成前强制先拉，契约 §5.2）。
  async function prepareKb({ repo, target, body }) {
    const plan = (body && body.kbBranchPlan && typeof body.kbBranchPlan === 'object') ? body.kbBranchPlan : null;
    let pc;
    try { pc = await kbsource.precheck({ repo, target, plan }); }
    catch (e) { return { branchMap: {}, warnings: [{ level: 'warn', text: '⚠ 知识库预检失败：' + e.message }] }; }
    if (pc.missing.length && !plan) return { need: pc.missing };
    return await kbsource.applySync({ repo, branchMap: pc.branchMap });
  }

  // v2.9.3：AI 检查的本地 agent 评审器 —— reviewAgents 清单 + 设置里开启的主 agent（去重）
  function agentRunnersForFindings() {
    if (!agent) return [];
    let list = agent.reviewAgentsInUse ? agent.reviewAgentsInUse() : [];
    if (typeof agent.mainRunner === 'function') {
      const main = agent.mainRunner();
      if (main && !list.some(r => r.label === main.label)) list = [main, ...list];
    }
    return list;
  }

  // ---- v2.6.33（加固 · 团队模式 repo 路径白名单） ----
  // 审计发现：团队模式（auth 开启）下 viewer 可把 repo 指向服务器任意 git 仓库逐文件读内容。
  // 修法：白名单只约束 viewer——developer 及以上在本机/团队服务器上本来就有权选仓库
  // （否则「登录默认开启的个人单用户」会连自己机器上的仓库都选不了，这是不可接受的回归）；
  // viewer 访问时 repo 必须落在站点 codeDir 之下；个人模式（auth 关闭）不限制；
  // 可用 config 的 security.allowOutsideCodeDir: true 显式放宽（团队也放开）。
  // 比较优先按真实路径（fs.realpathSync）：符号链接会造成词法口径失真（macOS 的 /tmp →
  // /private/tmp 误拒合法仓库），词法在 codeDir 之内的软链也可能指向外部（逃逸）；
  // 任一路径解析不了（目录尚未创建等）才退回词法比较。
  const pathUnderDir = (repoPath, dir) => {
    const r = path.resolve(String(repoPath || ''));
    const c = path.resolve(String(dir || ''));
    let rReal = null, cReal = null;
    try { rReal = fs.realpathSync(r); } catch (e) { /* 路径不存在或不可解析 */ }
    try { cReal = fs.realpathSync(c); } catch (e) { /* 同上 */ }
    if (rReal && cReal) return rReal === cReal || rReal.startsWith(cReal + path.sep);
    return r === c || r.startsWith(c + path.sep);
  };
  const repoWhitelisted = (repo, user) => {
    if (!(auth && auth.enabled)) return true;                       // 个人模式：行为完全不变
    const sec = (config && config.security) || {};
    if (asBool(sec.allowOutsideCodeDir, false)) return true;        // 显式放宽
    if (rank(user?.role) >= rank('developer')) return true;        // developer 及以上不受限
    const siteCfg = (site && site.get && site.get()) || null;
    const codeDir = (siteCfg && siteCfg.codeDir) ||
      path.join(site && site.getDataDir ? site.getDataDir() : siteDefaultDataDir(), 'repos');
    return pathUnderDir(repo, codeDir);
  };
  const rejectOutsideRepo = (res) =>
    json(res, 400, { error: '当前角色（viewer）只能评审代码克隆目录之内的仓库' });

  // v2.16.0：把触发服务的 TriggerResult 统一转成 HTTP 响应（成功剥掉内部 ok 标记，保持旧响应形状）
  // v2.18：失败时**必须**把 reason / field / missing / preset / candidates 一起透出 ——
  // 否则前端只知道「失败了」，拿不到可路由的信息（跳不到修复页、高亮不了对应输入、
  // MCP 调用方也无法按 reason 分支处理）。文案统一放 error，机器可读放 reason。
  function respondTrigger(res, r) {
    if (!r || !r.ok) {
      const extra = {};
      for (const k of ['reason', 'field', 'missing', 'preset', 'candidates']) {
        if (r && r[k] !== undefined) extra[k] = r[k];
      }
      return json(res, (r && r.code) || 400, Object.assign({ error: (r && r.error) || '触发失败' }, extra));
    }
    const { ok, ...rest } = r;
    return json(res, 200, rest);
  }

  // v2.18：组合保存 —— 权限 / 字段归一 / 重名 / 引用失效全在这一处（REST 只有这一条写路径）
  // 返回 { code, body }：调用方只负责 json()，避免每条分支各写一遍响应格式。
  async function savePresetOf(body, me) {
    const src = (body && typeof body === 'object') ? body : {};
    if (!presets) return { code: 500, body: { error: '评审组合功能未启用（服务端未装配 presets）' } };
    const id = String(src.id === null || src.id === undefined ? '' : src.id).trim();

    // 1) update：id 必须存在、必须可见（不可见按不存在，不泄漏存在性）、必须可写
    let prev = null;
    if (id) {
      prev = await presets.get(id);
      if (!prev || !presetCore.visibleTo(prev, me)) {
        return { code: 404, body: { error: '组合不存在：' + id, reason: presetCore.REASON.NOT_FOUND, field: 'id' } };
      }
      if (!presetCore.canEditPreset(prev, me)) {
        return {
          code: 403,
          body: {
            error: prev.scope === 'team' ? '团队组合仅管理员可修改' : '只能修改自己的个人组合',
            reason: presetCore.REASON.FORBIDDEN,
            field: 'id'
          }
        };
      }
    }

    // 2) 字段校验与归一（工具上限按检查侧 6；单模型时的 arbitrator 归一为 false 并回 normalized）
    const norm = presetCore.normalizePreset(src);
    if (norm.error) return { code: 400, body: { error: norm.error, reason: norm.reason, field: norm.field } };
    const value = norm.value;

    // 3) team 范围的写门槛：admin+（与 POST /api/settings 同门槛）。本地模式 role=owner 自然通过。
    if (value.scope === 'team' && !atLeast(me && me.role, 'admin')) {
      return {
        code: 403,
        body: {
          error: '团队组合仅管理员可创建或修改',
          reason: presetCore.REASON.FORBIDDEN,
          field: 'scope'
        }
      };
    }

    // 4) 重名：唯一域 = 保存者可见集合（personal 比「我的 personal + 全部 team」；team 比全部）
    //    保证「能保存成功 ⇒ 之后按名解析一定唯一」，用户不会掉进「存好了却解析歧义」的坑。
    const owner = (prev && prev.owner) || String((me && me.username) || '');
    const all = await presets.list();
    const hit = presetCore.findNameConflict({ id, name: value.name, scope: value.scope, owner }, all, { excludeId: id });
    if (hit) return { code: 400, body: presetCore.nameConflictError(hit) };

    // 5) 引用失效：保存时就拦住 —— 否则用户能存下一个「从出生就坏」的组合，体验更差
    const refs = presetCore.validateRefs({ name: value.name, models: value.models, agents: value.agents }, presets.catalog());
    if (!refs.ok) {
      // 文案要按**场景**说：core 的通用文案是给「触发」写的（「请打开『评审组合』修复该组合后再生成」），
      // 而这里用户**就在编辑页上**，那句会自相矛盾。保存场景改为「去掉或替换」。
      const ids = refs.missing.map((m) => m.id).join('、');
      return {
        code: 400,
        body: {
          error: `组合引用的工具已失效：${ids}（可能已在「设置 → 其它工具」里删除或停用）。`
            + '请去掉这些工具或换成可用工具后再保存。',
          reason: refs.reason,
          field: 'models',
          missing: refs.missing
        }
      };
    }

    // 6) 落盘：id 与时间戳由 store 负责（客户端自填的非法 id 一律忽略）
    const rec = await presets.save(Object.assign({}, value, { id: id || undefined, owner }));
    const out = { ok: true, preset: presetCore.toDto(rec, { catalog: presets.catalog(), user: me }) };
    if (norm.normalized) out.normalized = norm.normalized;
    return { code: 200, body: out };
  }

  // v2.18：组合删除 —— 与保存同一套可见性 / 可写性判定
  async function deletePresetOf(body, me) {
    const src = (body && typeof body === 'object') ? body : {};
    if (!presets) return { code: 500, body: { error: '评审组合功能未启用（服务端未装配 presets）' } };
    const id = String(src.id === null || src.id === undefined ? '' : src.id).trim();
    if (!presetCore.PRESET_ID_RE.test(id)) {
      return {
        code: 404,
        body: { error: '组合不存在：' + (id || '（未提供 id）'), reason: presetCore.REASON.NOT_FOUND, field: 'id' }
      };
    }
    const one = await presets.get(id);
    if (!one || !presetCore.visibleTo(one, me)) {
      return { code: 404, body: { error: '组合不存在：' + id, reason: presetCore.REASON.NOT_FOUND, field: 'id' } };
    }
    if (!presetCore.canEditPreset(one, me)) {
      return {
        code: 403,
        body: {
          error: one.scope === 'team' ? '团队组合仅管理员可删除' : '只能删除自己的个人组合',
          reason: presetCore.REASON.FORBIDDEN,
          field: 'id'
        }
      };
    }
    await presets.remove(id);
    return { code: 200, body: { ok: true, id } };
  }

  // v2.20（回链）：按集合列全部记录（找「这次评审是哪条 webhook 记录的」）。
  // 不同 meta 适配器方法名不一（json/sqlite/pg 的 list / all / values），三种都试；
  // 读不到就当没有历史记录 —— 最坏退化成「完成时不编辑评论」，不能因此让评审失败。
  async function metaRepoList(col) {
    if (activeActive) return deps.meta.list(col);
    if (!deps.meta) return [];
    try {
      if (typeof deps.meta.list === 'function') return await deps.meta.list(col);
      if (typeof deps.meta.all === 'function') return await deps.meta.all(col);
      if (typeof deps.meta.values === 'function') return await deps.meta.values(col);
    } catch (e) { /* silent-ok: 见上 */ }
    return [];
  }

  // ---- v2.6.33（加固 2）：webhook 幂等并发安全 ----
  // 此前是「先查后写且写不 await」，两个并发 webhook 会重复自动评审同一 MR（双倍花费）。
  // 现在三层防护：① 进程内 in-flight 互斥；② 先 await 占位写（state:'running'）再执行、
  // 完成后再写 state:'done'；③ 执行失败删除占位，同一事件后续重发可重试。
  // 崩溃残留的 running 记录超过 30 分钟视为过期，允许新事件接管。
  const WEBHOOK_STALE_MS = 30 * 60 * 1000;
  const pgClaims = require('../storage/pgClaims');
  const webhookInFlight = activeActive ? null : new Set();
  // v2.22.2：占位记录带「这条事件是按什么规则跑的」。
  // 起因（实测踩到）：同一个 GitLab 项目上挂着两条指向本平台的 webhook（一条带参数、一条不带），
  // GitLab 会**两条都发**，先到的那条把事件占掉，后到的直接 deduplicated —— 带参数那条等于没用。
  // 现在带上 rich（参数是否更完整），后来者如果更完整且前一条还没真正落任务，就允许接管。
  async function webhookClaim(idem, opt) {
    if (activeActive) return pgClaims.claim(deps.meta, 'webhookSeen', idem, opt);
    const o = opt || {};
    if (webhookInFlight.has(idem)) return { dup: true };
    // 进程内互斥：占坑必须在第一个 await 之前完成（否则两个并发请求都会通过哈希检查）
    webhookInFlight.add(idem);
    let seen = null;
    try { seen = await metaRepoGet('webhookSeen', idem); } catch (e) { seen = null; }
    if (seen) {
      // 已完成（含旧格式无 state 的历史记录）→ 去重；running 且未过期 → 并发重复；
      // running 且超过 30 分钟 → 崩溃残留，接管
      const at = Date.parse(seen.at || '') || 0;
      const stale = seen.state === 'running' && at > 0 && (Date.now() - at >= WEBHOOK_STALE_MS);
      // 更完整的参数可以接管一条「占位中 / 已完成」的记录 —— 但只在它还没真正建立任务时，
      // 否则会把同一个 MR 的评审跑两遍（那才是真正的浪费）。
      const richer = o.rich && !seen.rich && !seen.jobId && !(Array.isArray(seen.jobs) && seen.jobs.length);
      if (seen.publication === 'pending' || (!stale && !richer)) { webhookInFlight.delete(idem); return { dup: true }; }
    }
    try {
      // 占位写必须真正落盘成功才放行（此处的失败要让请求 502，而不是静默失去幂等性）
      await deps.meta.put('webhookSeen', {
        id: idem, at: new Date().toISOString(), state: 'running',
        rich: !!o.rich, paramsSummary: String(o.summary || '').slice(0, 200)
      });
    } catch (e) {
      webhookInFlight.delete(idem);
      throw e;
    }
    return { claimed: true };
  }
  const webhookRelease = (idem) => { webhookInFlight?.delete(idem); };

  async function handleApi(req, res, pathname, body, user) {
    const q = new URL(req.url, 'http://x').searchParams;
    if (activeActive && req.method === 'GET') {
      const detail = /^\/api\/jobs\/([^/]+)$/.exec(pathname);
      if (detail) { pathname = '/api/job'; q.set('id', detail[1]); }
    }
    const me = user || await currentUser(req);
    if (req.method === 'POST' && (pathname.startsWith('/api/gitlab/') || pathname === '/api/webhook/gitlab/review-done')) {
      const required = routePerm(req.method, pathname);
      if (required !== 'viewer' && (req._guest || (auth?.enabled && !atLeast(me.role, required)))) {
        return json(res, 403, { error: '该操作需要 ' + required + ' 权限' });
      }
    }
    const allJobsVisible = !auth?.enabled || (!req._guest && ['owner', 'admin'].includes(me.role));
    const visibleJob = j => allJobsVisible || (!req._guest && !!me.username && j.payload?.jobOwner === me.username);

    // v2.20（T06）：补记「谁触发的这个任务」。
    // 为什么不放进 trigger：入队的调用方有四种身份（页面 / REST 外部调用 / MCP / GitLab webhook），
    // 后两种根本没有登录用户。让 trigger 去关心用户身份是错的抽象 —— 只有接口层知道「现在是谁」。
    // 补记失败不阻断任务（任务记录里最多显示「—」，不该因为多记一个字段就让用户发不出评审）。
    const stampOwner = (jobId, owner) => {
      if (activeActive) return; // PG 入队事务已经提交归属，派生任务从数据库继承它
      const id = String(jobId || '');
      if (!id || typeof queue.setPayload !== 'function') return;
      // owner 显式给定时优先（webhook 没有登录用户，标成 gitlab-webhook 才不会冒充某个人）
      const who = String(owner || (me && me.username) || 'local');
      try { queue.setPayload(id, { jobOwner: who }); }
      catch (e) { /* silent-ok: 补记触发人失败不影响任务本身 */ }
    };

    // 安全（v2.6.30）：所有携带评审 key 的接口统一先做格式校验 —— key 直接拼成产物文件名
    // （reviews/<key>.json、flowcharts/<key>/），必须是 storeKey 产出的 16 位小写十六进制。
    // 非法值（如 '../users'、'..'）一律 400，杜绝路径穿越；artifactStore 内还有第二道 containment 断言。
    const keyParam = q.get('key') !== null ? q.get('key') : (body && typeof body.key === 'string' ? body.key : '');
    if (keyParam && !/^[0-9a-f]{16}$/.test(keyParam)) return json(res, 400, { error: 'key 不合法' });

    // ================= 站点工作目录（v2.5）：首次启动选一次，之后不再问 =================
    // 「站点工作目录」存产物/知识库/账号/报告，与「代码仓库路径」彻底分开。
    // 两个接口都在 PUBLIC_APIS：引导发生在创建账号之前（账号表就在 dataDir 里，必须先定 dataDir）。
    if (req.method === 'GET' && pathname === '/api/site/config') {
      const cur = (site && site.get && site.get()) || null;
      const dataDir = site && site.getDataDir ? site.getDataDir() : siteDefaultDataDir();
      const codeDir = (cur && cur.codeDir) || null;
      return json(res, 200, {
        configured: !!(cur && cur.dataDir) || !!(site && site.configured),
        dataDir,
        defaultDataDir: siteDefaultDataDir(),
        codeDir,
        defaultCodeDir: codeDir || path.join(dataDir, 'repos')
      });
    }
    if (req.method === 'POST' && pathname === '/api/site/init') {
      const { ensureDir, dirState } = require('../core/fs');
      if (!site || !site.switchTo) return json(res, 500, { error: '站点模块不可用' });
      const existing = site.get();
      if ((existing && existing.dataDir) || site.configured) {
        return json(res, 409, { code: 'ALREADY', error: '站点工作目录已设置过了' });
      }
      const curDataDir = path.resolve(site.getDataDir());
      let newDataDir = String(body.dataDir || '').trim();
      newDataDir = path.resolve(newDataDir || siteDefaultDataDir());
      let newCodeDir = String(body.codeDir || '').trim();
      newCodeDir = path.resolve(newCodeDir || path.join(newDataDir, 'repos'));

      // 安全（v2.6.30）：站点目录绝不允许落在前端静态目录（app/public）之内 ——
      // 否则产物 / 账号表 / 设置（含密钥）会被静态文件服务直接暴露给任何能访问页面的人。
      const PUB_DIR = path.join(__dirname, '..', '..', 'public');
      const insidePublic = (p) => { const r = path.resolve(p); return r === PUB_DIR || r.startsWith(PUB_DIR + path.sep); };
      if (insidePublic(newDataDir) || insidePublic(newCodeDir)) {
        return json(res, 400, { error: '站点工作目录/代码目录不能位于前端静态目录（public）之内' });
      }

      // 迁移：新目录为空、且旧 DATA_DIR 里已有内容 → 拷贝过去再切换（拷贝而非移动，绝不删旧目录）
      if (newDataDir !== curDataDir) {
        const st = dirState(newDataDir);
        const entries = activeActive
          ? MIGRATE_ENTRIES.filter(name => name !== 'users.json' && name !== 'meta' && name !== 'gitlab-secrets.key')
          : MIGRATE_ENTRIES;
        if ((st === 'missing' || st === 'empty') && hasMigratable(curDataDir, entries)) {
          ensureDir(newDataDir);
          migrateData(curDataDir, newDataDir, entries);
        }
      }
      try {
        ensureDir(newDataDir);
        ensureDir(newCodeDir);
      } catch (e) {
        return json(res, 400, { error: '目录创建失败：' + e.message });
      }
      const switched = site.switchTo(newDataDir, newCodeDir);
      if (switched && typeof switched.then === 'function') await switched;
      return json(res, 200, { ok: true, dataDir: newDataDir, codeDir: newCodeDir });
    }

    // ================= 认证与用户（M1 / v2.3 个人模式也登录） =================
    // 引导状态：enabled（是否要登录）+ needSetup（用户表为空 → 首个注册者成为所有者）+ allowSignup（是否开放自助注册）
    const authFlags = async () => {
      const enabled = !!(auth && auth.enabled);
      return {
        enabled,
        needSetup: enabled ? await auth.needsSetup() : false,
        allowSignup: enabled ? !!(await auth.allowSignup) : false
      };
    };
    if (req.method === 'GET' && pathname === '/api/auth/config') {
      return json(res, 200, await authFlags());
    }
    // 版本自报：前端展示 + 排查「页面像是旧版/缺功能」（v2.6.10）
    if (req.method === 'GET' && pathname === '/api/version') {
      return json(res, 200, {
        app: 'argus-v2', version: APP_VERSION, node: process.version,
        pid: process.pid, startedAt: STARTED_AT,
        uptimeSec: Math.round(process.uptime()),
        // v2.20（T06）：全局并发闸门的实时数字。**只给数字**（不给 endpoint / key）。
        // peak = 历史最高在飞数，是唯一能回答「gate.llm 该设多大」的数据。
        gate: await gateStats()
      });
    }
    if (req.method === 'POST' && pathname === '/api/auth/login') {
      if (!(auth && auth.enabled)) return json(res, 200, { ok: true, user: { username: 'local', displayName: '本地模式', role: 'owner' }, enabled: false });
      // v2.6.33（加固 10）：带上客户端 IP —— auth 内做「同一 IP+用户名 连续失败 5 次锁 10 分钟」的限流
      const ip = (req.socket && req.socket.remoteAddress) || '';
      const r = await auth.login(body.username, body.password, ip);
      if (!r.ok) return json(res, 401, { error: r.error });
      setSessionCookie(res, r.token);
      // v2.16.0：外部调用方拿 token 走 Authorization: Bearer（与 register 已有 token 字段对齐；前端只用 cookie，无影响）
      return json(res, 200, { ok: true, token: r.token, user: r.user, ...await authFlags() });
    }
    if (req.method === 'POST' && pathname === '/api/auth/register') {
      // 自助注册：空表 → owner；否则 developer（allowSignup: false 时明确拒绝，不静默成功）
      if (!(auth && auth.enabled)) return json(res, 400, { ok: false, error: '当前为免登录模式，无需注册' });
      const r = await auth.register({ username: body.username, password: body.password, displayName: body.displayName });
      if (!r.ok) return json(res, 400, { ok: false, error: r.error, code: r.code || null });
      setSessionCookie(res, r.token);
      return json(res, 200, { ok: true, token: r.token, user: r.user, ...await authFlags() });
    }
    if (req.method === 'POST' && pathname === '/api/auth/logout') {
      if (auth && auth.enabled) await auth.logout(auth.tokenOf(req));
      res.setHeader('Set-Cookie', (auth && auth.cookieName ? auth.cookieName : 'crv_token') + '=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax');
      return json(res, 200, { ok: true });
    }
    if (req.method === 'GET' && pathname === '/api/auth/me') {
      const flags = await authFlags();
      // 登录模式下未登录 = user:null（前端据此弹登录框）；免登录模式回传 local 用户
      const meUser = flags.enabled ? (me && me.username && me.username !== 'local' ? me : null) : me;
      return json(res, 200, { ...flags, user: meUser });
    }
    if (req.method === 'GET' && pathname === '/api/users/list') {
      // 任何已登录用户（viewer 即可）都能拿成员列表：评论 @提及要用（sanitize 已剔除 salt/passHash）
      if (!(auth && auth.enabled)) return json(res, 200, { users: [], enabled: false });
      return json(res, 200, { users: await auth.listUsers(), enabled: true });
    }
    // v2.15.23：
    //  ① 免登录模式（auth.enabled:false）下用户管理写接口一律拒绝 —— 原来照样写盘，
    //     而 /api/users/list 在免登录模式返回空表，于是写进去的账号「界面看不见、users.json 里真实存在」，
    //     哪天把 auth 打开就突然多出一个账号。与 /api/auth/register 同口径（400 + 同一句文案）。
    //  ② 越权拒绝（code=FORBIDDEN）改用 403，与路由门禁一致；其余业务校验仍 400。
    const usersDeny = (r) => json(res, r.ok ? 200 : (r.code === 'FORBIDDEN' ? 403 : 400), r);
    const AUTH_OFF_MSG = '当前为免登录模式（auth.enabled: false），用户管理不可用';
    if (req.method === 'POST' && pathname === '/api/users/create') {
      if (!(auth && auth.enabled)) return json(res, 400, { ok: false, error: AUTH_OFF_MSG });
      return usersDeny(await auth.createUser(me, body));
    }
    if (req.method === 'POST' && pathname === '/api/users/update') {
      if (!(auth && auth.enabled)) return json(res, 400, { ok: false, error: AUTH_OFF_MSG });
      return usersDeny(await auth.updateUser(me, body.id, {
        role: body.role, displayName: body.displayName, password: body.password, disabled: body.disabled
      }));
    }
    if (req.method === 'POST' && pathname === '/api/users/delete') {
      if (!(auth && auth.enabled)) return json(res, 400, { ok: false, error: AUTH_OFF_MSG });
      return usersDeny(await auth.deleteUser(me, body.id));
    }

    // ================= v2.15.28：后台运行日志（owner 专属） =================
    // 为什么 owner 专属：日志里有 prompt、代码片段与响应正文，属于最敏感的运行数据；
    // 只有所有者能看、能开关、能调保留天数、能下载原始 JSONL。
    if (pathname.startsWith('/api/logs')) {
      if (!runlog) return json(res, 503, { error: '运行日志模块不可用' });
      if (req.method === 'GET' && pathname === '/api/logs/meta') {
        return json(res, 200, runlog.meta());
      }
      if (req.method === 'GET' && pathname === '/api/logs/tail') {
        const q = new URL('http://x' + (req.url || '')).searchParams;
        return json(res, 200, runlog.tail({
          since: q.get('since'), limit: q.get('limit'),
          kind: q.get('kind') || '', level: q.get('level') || '', q: q.get('q') || ''
        }));
      }
      if (req.method === 'POST' && pathname === '/api/logs/config') {
        const s = llm.loadSettings();
        if (body.enabled !== undefined) s.logEnabled = !!body.enabled;
        if (body.retentionDays !== undefined) {
          const n = Math.round(Number(body.retentionDays));
          if (!Number.isFinite(n) || n < 1 || n > 30) return json(res, 400, { ok: false, error: '保留天数需在 1~30 之间' });
          s.logRetentionDays = n;
        }
        if (body.fieldMax !== undefined) {
          const n = Math.round(Number(body.fieldMax));
          if (!Number.isFinite(n) || n < 200 || n > 20000) return json(res, 400, { ok: false, error: '单条上限需在 200~20000 字符之间' });
          s.logFieldMax = n;
        }
        llm.saveSettings(s);
        // 打开开关后立刻清一次过期文件，用户不用等下次写入
        runlog.prune(true);
        return json(res, 200, { ok: true, meta: runlog.meta() });
      }
      if (req.method === 'GET' && pathname === '/api/logs/download') {
        const q = new URL('http://x' + (req.url || '')).searchParams;
        const day = String(q.get('day') || '').slice(0, 10);
        const files = runlog.listFiles();
        const f = files.find(x => x.day === day) || files[files.length - 1];
        if (!f) return json(res, 404, { error: '没有可下载的日志文件' });
        let text = '';
        try { text = require('fs').readFileSync(require('path').join(runlog.dir(), f.name), 'utf8'); }
        catch (e) { return json(res, 500, { error: '读取日志文件失败' }); }
        res.writeHead(200, {
          'Content-Type': 'application/x-ndjson; charset=utf-8',
          'Content-Disposition': 'attachment; filename="' + f.name + '"'
        });
        return res.end(text);
      }
      if (req.method === 'POST' && pathname === '/api/logs/prune') {
        return json(res, 200, { ok: true, removed: runlog.prune(true), meta: runlog.meta() });
      }
      return json(res, 404, { error: '找不到该日志接口' });
    }

    // ================= 设置（+ 统一工具池 reviewModels / reviewAgents） =================
    if (req.method === 'GET' && pathname === '/api/settings') {
      const s = llm.loadSettings();
      if (!req._guest && (!auth?.enabled || atLeast(me?.role, 'admin'))) {
        s.ratingMail = ratingMail.publicSettings(config?.rating?.mail, s.ratingMail);
      } else delete s.ratingMail;
      const poolModels = Array.isArray(s.reviewModels) ? s.reviewModels : [];
      const poolAgents = Array.isArray(s.reviewAgents) ? s.reviewAgents : [];

      // v2.19：顶层的 provider/model/baseUrl/apiKey 与 agent* 由 loadSettings 从池里那一条派生
      // （见 engine/llm.js 的 applyDerivedSettings），这里只负责脱敏与「把单例摘出数组视图」。
      // 注意：下面这些 `s.xxx = 掩码值` 都是**响应体变换**（loadSettings 每次返回新解析的对象，
      // 这里的赋值不落盘），不是「顶层字段可写」—— 顶层字段的写入口只有迁移函数。
      if (s.apiKey) s.apiKey = s.apiKey.slice(0, 6) + '***'; // 接口脱敏（v2 安全设计）
      s.hasApiKey = !!s.apiKey;
      // 安全（v2.6.30）：桥接 token 同样脱敏；agentEnv 只回显键名（值掩成 ***），防密钥经设置接口泄漏
      if (s.agentToken) s.agentToken = s.agentToken.slice(0, 6) + '***';
      s.hasAgentToken = !!s.agentToken;
      if (s.agentEnv) s.agentEnv = maskEnvText(s.agentEnv);
      // 派生 agentEnabled 必须在「把单例摘出数组视图」之前算 —— 摘掉 main-agent 之后就算不出来了
      const agentOn = llmEngine.derivedAgentEnabled(s);

      // v2.17：每条工具都要带稳定 id（老设置文件里没有 id → 服务端按指纹补算），
      // 前端勾选工具时只传 id，所以这里必须回传（否则用户勾完下次就打不开了）。
      //
      // @deprecated reviewModels —— v2.19 起「老视图」：**不含** main-model，仅供 v2.18 及以前的调用方
      //   （它们把「主模型」当顶层单例，数组里只有副模型）。整池见下面的 `poolModels`。下一版移除。
      // @deprecated reviewAgents —— 同上：不含 main-agent，整池见 `poolAgents`。下一版移除。
      s.reviewModels = poolModels.filter(m => m && String(m.id || '') !== POOL_MODEL_ID).map((m) => {
        const o = Object.assign({}, m);
        if (o.apiKey) o.apiKey = o.apiKey.slice(0, 6) + '***';
        o.id = o.id || engineTools.modelIdOf(m);
        return o;
      });
      // v2.17 安全修复：此前 reviewAgents 里每条自己的 token / env **完全裸奔**（明文回显）。
      // token 整段掩成 ***（它通常就是桥接口令，没有"前 6 位"这种可展示的部分）；
      // env 与主 agent 同口径，只回显键名。POST 时按同一口径还原（见 restoreEnvText）。
      s.reviewAgents = poolAgents.filter(a => a && String(a.id || '') !== POOL_AGENT_ID).map((a) => {
        const o = Object.assign({}, a);
        if (o.token) o.token = '***';
        if (o.env) o.env = maskEnvText(o.env);
        o.id = o.id || engineTools.agentIdOf(a);
        return o;
      });

      // v2.19：**整池视图**（含单例），供重构后的设置界面渲染「一份清单、不分主副」。
      // 与上面两个老视图并存、互不影响；只读（POST 不认这两个字段，见 POST 分支的 delete）。
      s.poolModels = poolModels.map((m) => {
        const o = Object.assign({}, m);
        if (o.apiKey) o.apiKey = o.apiKey.slice(0, 6) + '***';
        o.id = o.id || engineTools.modelIdOf(m);
        o.main = String(o.id) === POOL_MODEL_ID;
        return o;
      });
      s.poolAgents = poolAgents.map((a) => {
        const o = Object.assign({}, a);
        if (o.token) o.token = '***';
        if (o.env) o.env = maskEnvText(o.env);
        o.id = o.id || engineTools.agentIdOf(a);
        o.main = String(o.id) === POOL_AGENT_ID;
        return o;
      });

      // v2.19 派生值与实际生效值：
      //   · agentEnabled 由 defaultAgentId + 该条是否启用算出（后端 9 处旧调用点直接继续用）；
      //   · concurrency 回 clamp 后的值 —— 用户填 99 时界面上要看到「实际是 10」，不能回 99。
      s.agentEnabled = agentOn;
      s.schemaVersion = llmEngine.SCHEMA_VERSION;
      s.defaultModelId = String(s.defaultModelId || '');
      s.defaultAgentId = String(s.defaultAgentId || '');
      // v2.26（T4）：回显里带上「任务内并行度」的实际值（含 intra）—— 界面要能看到
      // 「我填了 10，实际最多 3」这件事，否则用户会以为是设置没生效。
      s.concurrency = Object.assign(llmEngine.clampConcurrency(s.concurrency),
        { intra: llmEngine.clampIntra((s.concurrency || {}).intra) });
      return json(res, 200, s, { 'Cache-Control': 'no-store' });
    }
    if (req.method === 'POST' && pathname === '/api/settings') {
      const cur = llm.loadSettings();
      // 浅合并：部分字段提交不清掉其他配置（v1 前端全量提交不受影响）
      const next = Object.assign({}, cur, body);
      // v2.19：poolModels / poolAgents 是 GET 的**只读整池视图**，不是可提交字段。
      // 不清掉的话，客户端顺手把它们回传就会在 settings.json 里长出一份永远不更新的死数据。
      if (body.ratingMail !== undefined) {
        if (req._guest || (auth?.enabled && !atLeast(me?.role, 'admin'))) return json(res, 403, { error: '邮件设置需要管理员权限' });
        try { next.ratingMail = ratingMail.updateSettings(config?.rating?.mail, cur.ratingMail, body.ratingMail); }
        catch (e) { return json(res, 400, { error: e.message }); }
      }
      delete next.poolModels;
      delete next.poolAgents;

      // ---- 1) 池子：数组提交（掩码还原 + 补 id），并保住两条单例 ----
      const curModels = Array.isArray(cur.reviewModels) ? cur.reviewModels : [];
      const curAgents = Array.isArray(cur.reviewAgents) ? cur.reviewAgents : [];
      // 老客户端看到的数组视图里**没有**单例条目，所以「按下标兜底还原」必须用同一份视图，
      // 否则 restore 会错位一条（把甲的 Key 还原到乙身上）。
      const curModelsView = curModels.filter(m => m && String(m.id || '') !== POOL_MODEL_ID);
      const curAgentsView = curAgents.filter(a => a && String(a.id || '') !== POOL_AGENT_ID);

      if (Array.isArray(body.reviewModels)) {
        const submitted = body.reviewModels.map((m, i) => {
          const o = Object.assign({}, m);
          if (o.apiKey && /\*{3,}/.test(o.apiKey)) {
            const old = (o.id && curModels.find(x => x && String(x.id || '') === String(o.id))) || curModelsView[i];
            o.apiKey = old ? old.apiKey : '';
          }
          // v2.17：缺 id 时按指纹补算（指纹含密钥摘要，换 key 就是另一个工具）
          o.id = o.id || engineTools.modelIdOf(o);
          return o;
        });
        // v2.19：老客户端不提交 main-model（GET 已把它折进顶层字段），这里按 id 补回去
        next.reviewModels = withSingletonEntry(submitted, poolEntryOf(curModels, POOL_MODEL_ID));
      } else {
        next.reviewModels = curModels; // 未提交模型清单时保持原状
      }

      // v2.2：多本地 agent 清单（未提交时保持原状）
      // v2.17：每条同样补 id，并按「掩码原样回传则保留原值」还原 token / env
      if (Array.isArray(body.reviewAgents)) {
        const submitted = body.reviewAgents.map((a, i) => {
          const o = Object.assign({}, a);
          // 兜底顺序：id 命中 → 数组下标。
          // 下标分支在真实链路上不可达：掩码只可能来自 GET /api/settings，而 GET 一定回 id。
          // 保留它是为了兼容「客户端自造带 *** 且无 id 的数组」，已知局限：可能把两条副 agent 的
          // token/env 还原到彼此身上（不外泄、不越权），故不为此改动主链路。
          const old = (o.id && curAgents.find(x => x && String(x.id || '') === String(o.id))) || curAgentsView[i];
          if (o.token && /\*{3,}/.test(o.token)) o.token = old ? (old.token || '') : '';
          if (o.env !== undefined) {
            const envIn = (o.env && typeof o.env === 'object')
              ? Object.entries(o.env).map(([k, v]) => `${k}=${v}`).join('\n')
              : o.env;
            o.env = restoreEnvText(envIn, old ? (old.env || '') : '');
          }
          o.id = o.id || engineTools.agentIdOf(o);
          return o;
        });
        next.reviewAgents = withSingletonEntry(submitted, poolEntryOf(curAgents, POOL_AGENT_ID));
      } else {
        next.reviewAgents = curAgents;
      }

      // ---- 2) 顶层老字段 → 翻译成池里那一条的更新（真正生效的落点只有池子） ----
      //
      // ⚠ 掩码还原（*** 出现时取原值）**必须从池里那一条取**，不能从 cur（顶层镜像）取：
      //   镜像是派生出来的，一旦有 *** 漏进池子，镜像就会把它派生到顶层，再下次还原时自我复制成脏值。
      //   这里是整个文件里唯一「故意读池里条目的明文」的地方（读出来只为写回同一条，不外送）。
      if (hasAnyField(body, LEGACY_MODEL_FIELDS)) {
        let entry = poolEntryOf(next.reviewModels, POOL_MODEL_ID);
        if (!entry) {
          // 全新安装、只有顶层字段：先按迁移的口径种出那一条，再套用提交值
          entry = {
            id: POOL_MODEL_ID, name: '模型', provider: 'custom', model: '', baseUrl: '',
            apiKey: '', timeoutMs: 0, enabled: true
          };
          next.reviewModels = withSingletonEntry(next.reviewModels, entry);
          entry = poolEntryOf(next.reviewModels, POOL_MODEL_ID);
        }
        const prev = poolEntryOf(curModels, POOL_MODEL_ID);
        // 池里还没有这条时才退回顶层镜像（只可能是「刚升级、迁移还没跑」的窄窗口）
        applyLegacyModelFields(entry, body, (prev && prev.apiKey) || cur.apiKey || '');
        if (!next.defaultModelId) next.defaultModelId = POOL_MODEL_ID;
      }
      if (hasAnyField(body, LEGACY_AGENT_FIELDS)) {
        let entry = poolEntryOf(next.reviewAgents, POOL_AGENT_ID);
        if (!entry) {
          entry = {
            id: POOL_AGENT_ID, name: '本地 Agent', agent: 'auto', preset: '', model: '',
            env: '', token: '', bridgeUrl: '', timeoutMs: 0, enabled: true
          };
          next.reviewAgents = withSingletonEntry(next.reviewAgents, entry);
          entry = poolEntryOf(next.reviewAgents, POOL_AGENT_ID);
        }
        // 同上：原值优先取池里那条；池里没有（刚种出来）才用顶层镜像兜底
        const prev = poolEntryOf(curAgents, POOL_AGENT_ID) || { token: cur.agentToken, env: cur.agentEnv };
        applyLegacyAgentFields(entry, body, prev);
      }

      // ---- 3) defaultAgentId：与旧 agentEnabled 一一对应（true → 指向 main-agent；false → 清空） ----
      if (body.defaultAgentId !== undefined) {
        next.defaultAgentId = String(body.defaultAgentId || '');
      } else if (body.agentEnabled !== undefined) {
        next.defaultAgentId = body.agentEnabled ? POOL_AGENT_ID : '';
      }
      // v2.19 不变式：本版**不支持**「选某个条目当默认 Agent」—— 用户要的是去掉主副概念，
      // 不是多一个「默认是谁」的旋钮。池里除 main-agent 以外的项都只能作为组合里的普通评审工具。
      // 放开这条会连带影响组合兼容（main-agent 这个 id 必须永远指向同一条配置），所以直接 400。
      if (next.defaultAgentId && next.defaultAgentId !== POOL_AGENT_ID) {
        return json(res, 400, {
          error: '本版不支持把其它条目设为「默认 Agent」：请用 agentEnabled 开关，或用组合里的评审工具指定',
          field: 'defaultAgentId'
        });
      }
      if (body.defaultModelId !== undefined) next.defaultModelId = String(body.defaultModelId || '');
      else if (!next.defaultModelId && poolEntryOf(next.reviewModels, POOL_MODEL_ID)) next.defaultModelId = POOL_MODEL_ID;
      // 指向的条目被删掉了 → 清空指针，避免「默认 Agent 指向一个不存在的 id」这种半套状态
      if (next.defaultAgentId && !poolEntryOf(next.reviewAgents, next.defaultAgentId)) next.defaultAgentId = '';
      if (next.defaultModelId && !poolEntryOf(next.reviewModels, next.defaultModelId)) next.defaultModelId = '';

      if (body.verify !== undefined) {
        const patch = body.verify;
        const object = value => value && typeof value === 'object' && !Array.isArray(value);
        if (!object(patch)) return json(res, 400, { error: 'verify 必须是对象' });
        next.verify = Object.assign({}, cur.verify, patch);
        for (const field of ['verifier', 'judge']) {
          if (patch[field] === undefined) continue;
          if (!object(patch[field])) return json(res, 400, { error: 'verify.' + field + ' 必须是对象' });
          next.verify[field] = Object.assign({}, (cur.verify || {})[field], patch[field]);
        }
        if (patch.verifier) {
          const v = next.verify.verifier;
          if (!['agent', 'model'].includes(v.type)) return json(res, 400, { error: '请选择有效的复核方类型' });
          if (v.type === 'model') v.agent = '';
          if (v.agent !== undefined && typeof v.agent !== 'string') return json(res, 400, { error: '复核 Agent 必须使用工具 ID' });
          if (v.agent && !next.reviewAgents.some(a => a && a.enabled !== false &&
              (a.id || engineTools.agentIdOf(a)) === v.agent &&
              (v.agent === POOL_AGENT_ID ? next.defaultAgentId === v.agent : (a.name || a.agent)))) {
            return json(res, 400, { error: '指定的复核 Agent 未启用或已失效：' + v.agent, field: 'verify.verifier.agent' });
          }
        }
      }

      // ---- 4) 全局默认过滤：不再接受（口径改为「本次比对」，按仓库记忆在确认窗里选） ----
      // 仍是「写了就生效」的字段一律清空，否则老客户端会把隐形生效的默认值又写回来。
      next.genSkipDirs = '';
      next.genSkipNonCode = false;

      // ---- 5) 并发度：非法值静默夹取（性能参数，不为它报错；GET 回显实际生效值） ----
      // v2.26（T4）：concurrency.intra = 任务内并行度。clampConcurrency 只认 model/agent/score，
      // 会顺手把 intra 丢掉 —— 所以这里显式分开夹取再合回去（否则用户保存一次设置就丢配置）。
      if (body.concurrency !== undefined) {
        const c = body.concurrency || {};
        next.concurrency = Object.assign(llmEngine.clampConcurrency(c), { intra: llmEngine.clampIntra(c.intra) });
      }

      // 前端传回掩码 Key 时保留原值（不把 *** 写进设置）——
      // 顶层字段从此只是池里单例条目的**镜像**（真值在池子里，第 2 步已经写好了）：
      // 落盘前统一刷一次，保证文件自解释、回滚到 v2.17 也能拿到当前配置，且永远不含 ***。
      llmEngine.applyDerivedSettings(next);
      next.schemaVersion = llmEngine.SCHEMA_VERSION;

      // v2.2：LLM 仲裁开关（未提交时保持原状）
      if (body.arbitratorEnabled === undefined) next.arbitratorEnabled = !!cur.arbitratorEnabled;

      // v2.17：保存时禁止重复 —— 同 kind 内指纹唯一、模型池内不与默认模型同指纹、agent 不与默认 agent 同指纹。
      // 冲突必须当场 400：否则同一个模型会被并行评审跑两遍（双倍费用、发现去重后仍带两份来源）。
      // v2.19：默认项就在池子里，按 id 摘出来单独传（指纹与文案口径与 v2.17 一致：文案点名「主模型」）。
      // v2.19：默认项就在池子里，按 id 摘出来单独传（指纹与文案口径与 v2.17 一致：文案点名「主模型」）。
      //        agent 侧有两件事要分开：
      //          ① main-agent 是**单例**，不管当前是不是默认，都要从 agents 里摘掉
      //             （否则「关掉主 Agent + 一条同配置的副 Agent」会被误判重复 —— u14 TOOL-A5）；
      //          ② 真正参与评审的是 defaultAgentId 指向的那条，只有它算「主 agent」。
      const dupMainModel = poolEntryOf(next.reviewModels, POOL_MODEL_ID);
      const dupMainAgent = poolEntryOf(next.reviewAgents, POOL_AGENT_ID);
      const agentInUse = llmEngine.defaultAgentEntry(next);
      const dup = engineTools.findDuplicateTools({
        mainModel: dupMainModel,
        models: next.reviewModels.filter(m => m !== dupMainModel),
        mainAgent: agentInUse ? {
          bridgeUrl: agentInUse.bridgeUrl, agent: agentInUse.agent, preset: agentInUse.preset,
          model: agentInUse.model, env: agentInUse.env, token: agentInUse.token
        } : null,
        agents: next.reviewAgents.filter(a => a !== dupMainAgent && a !== agentInUse)
      });
      if (dup) return json(res, 400, dup);
      llm.saveSettings(next); return json(res, 200, { ok: true });
    }

    // ================= v2.8.1：评测台（owner 专属 + 需在设置里显式开启） =================
    // 「比较器」语义：日常评审已按任意自配组合生成多份报告（产物里带组合信息），
    // 评测台不做生成——勾选 2~4 份报告 + 选评委（模型或本地 agent）→ 快照 + 逐处打分 → 可归档对比。
    // 双门禁：① 仅 owner；② settings.benchEnabled 为真（未开启时连接口都不存在）。
    const benchGuard = () => {
      if (!bench) return '评测台模块不可用';
      if (rank(me && me.role) < rank('owner')) return '评测台仅所有者可使用';
      if (!llm.loadSettings().benchEnabled) return '评测台未开启（设置 → 评测台（测试模式））';
      return null;
    };
    if (pathname.startsWith('/api/bench/')) {
      const deny = benchGuard();
      if (deny) return json(res, 403, { error: deny });

      if (req.method === 'GET' && pathname === '/api/bench/options') {
        // 评委候选 = 已配置的全部模型（主+副）+ 本地 agent（主 agent 开启时）
        const models = llm.reviewModelsInUse('parallel').map(m => m.name);
        const s = llm.loadSettings();
        // v2.19：默认 Agent 的名字从池里那一条读（顶层 agentName 只是迁移快照，会变旧）
        const aCfg = (agent && s.agentEnabled) ? agent.agentConfig() : null;
        const agents = (aCfg && aCfg.enabled) ? [{ name: '本地 agent（' + (aCfg.options.agent || 'auto') + '）' }] : [];
        return json(res, 200, {
          models, agents,
          judgeDefault: s.benchJudgeName || models[0] || '',
          judgeTypeDefault: s.benchJudgeType === 'agent' && agents.length ? 'agent' : 'model',
          weights: s.benchWeights || bench.DEFAULT_WEIGHTS
        });
      }

      if (req.method === 'GET' && pathname === '/api/bench/reviews') {
        // 可选报告清单：当前评审现场（repo/base/target 查询参数）命中的排最前，其余按生成时间倒序
        const reviews = await bench.listReviews(q.get('repo') || '', q.get('base') || '', q.get('target') || '');
        return json(res, 200, { reviews });
      }

      if (req.method === 'POST' && pathname === '/api/bench/label') {
        // 报告命名：空串 = 恢复自动名（组合信息 + 时间）
        await bench.setLabel(String(body.key || ''), String(body.label || ''));
        return json(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/bench/copy') {
        // 报告副本：同一 (repo, base, target) 的产物只有一份、重跑会覆盖；
        // 想在评测台对比多个组合，就把当前评审现场存为副本（新随机 key，内容冻结在该时刻）。
        let key = String(body.key || '');
        if (!key) {
          const { repo, base, target } = body;
          if (!repo || !base || !target) return json(res, 400, { error: '缺少当前评审的 repo/base/target' });
          key = storeKey(repo, base, target);
        }
        if (!/^[0-9a-f]{16}$/.test(key)) return json(res, 400, { error: '报告 key 不合法' });
        try {
          const r = await bench.copyReview(key);
          return json(res, 200, { ok: true, key: r.key, label: r.label });
        } catch (e) { return json(res, 400, { error: e.message }); }
      }

      if (req.method === 'POST' && pathname === '/api/bench/run') {
        const { keys, label, weights, judgeType, judgeName } = body;
        if (!Array.isArray(keys) || keys.length < 2 || keys.length > 4) {
          return json(res, 400, { error: '请勾选 2~4 份报告进行对比' });
        }
        for (const k of keys) {
          if (!/^[0-9a-f]{16}$/.test(String(k))) return json(res, 400, { error: '报告 key 不合法' });
        }
        if (judgeType === 'agent') {
          const s = llm.loadSettings();
          if (!s.agentEnabled || !agent) return json(res, 400, { error: '本地 agent 未开启（设置里配置后可作为评委）' });
        } else {
          if (!judgeName || !llm.reviewModelsInUse('parallel').some(m => m.name === judgeName)) {
            return json(res, 400, { error: '请选择一个可用的评委模型（设置里已配置的模型）' });
          }
        }
        let run;
        try {
          run = await bench.createRun({
            keys, label, weights, judge: { type: judgeType, name: judgeName },
            createdBy: (me && me.username) || ''
          });
        } catch (e) { return json(res, 400, { error: e.message }); }
        const job = await queue.enqueue('bench', { runId: run.id, ...(activeActive ? { jobOwner: me.username } : {}) }, `评测台：${run.versions.length} 份报告对比评分`);
        return json(res, 200, { runId: run.id, jobId: job.id });
      }

      if (req.method === 'GET' && pathname === '/api/bench/list') {
        return json(res, 200, {
          runs: (await bench.listRuns()).map(r => ({
            id: r.id, label: r.label, repo: r.repo, base: r.base, target: r.target,
            createdAt: r.createdAt, createdBy: r.createdBy, status: r.status,
            judgeType: r.judge && r.judge.type, judgeName: r.judge && r.judge.name, judgedAt: r.judgedAt,
            versions: (r.versions || []).map(v => ({ id: v.id, label: v.label, status: v.status }))
          }))
        });
      }

      if (req.method === 'GET' && pathname === '/api/bench/detail') {
        const r = await bench.loadRun(q.get('id') || '');
        if (!r) return json(res, 404, { error: '运行不存在' });
        return json(res, 200, r);
      }

      if (req.method === 'POST' && pathname === '/api/bench/judge') {
        const r = await bench.loadRun(body.id || '');
        if (!r) return json(res, 404, { error: '运行不存在' });
        if (body.judgeType === 'agent') {
          const s = llm.loadSettings();
          if (!s.agentEnabled || !agent) return json(res, 400, { error: '本地 agent 未开启' });
          r.judge = { type: 'agent', name: '' };
        } else if (body.judgeName) {
          if (!llm.reviewModelsInUse('parallel').some(m => m.name === body.judgeName)) {
            return json(res, 400, { error: '评委模型不可用' });
          }
          r.judge = { type: 'model', name: body.judgeName };
        }
        if (body.weights) r.weights = bench.normalizeWeights(body.weights);
        r.judgedAt = null; r.judgeError = null; r.status = 'judging';
        await bench.saveRun(r);
        // 重评：清空旧评分后整体重跑（judgeRun 内部断点续跑逻辑按空表从头来）
        const job = await queue.enqueue('bench', { runId: r.id, ...(activeActive ? { jobOwner: me.username } : {}), judgeOnly: true, clearJudge: true }, '评测台：重新评分');
        return json(res, 200, { runId: r.id, jobId: job.id });
      }

      if (req.method === 'POST' && pathname === '/api/bench/delete') {
        const ok = await bench.deleteRun(body.id || '');
        return json(res, ok ? 200 : 404, ok ? { ok: true } : { error: '运行不存在' });
      }

      if (req.method === 'GET' && pathname === '/api/bench/report') {
        const data = await bench.buildReportData(q.get('id') || '');
        if (!data) return json(res, 404, { error: '运行不存在' });
        const { renderBenchReport } = require('../engine/benchReport');
        const html = renderBenchReport(data);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          ...(q.get('download') ? { 'Content-Disposition': `attachment; filename="bench-${data.run.id}.html"` } : {})
        });
        return res.end(html);
      }

      return json(res, 404, { error: '未知的评测台接口' });
    }


    // ================= 模型连通性测试（v2.6.18：设置页「测试模型」） =================
    // 用与生产完全相同的请求形状打一次最小调用，成功返回耗时与模型回复；
    // 失败返回可贴回的诊断包（请求 URL/脱敏头/请求体 + 响应状态/正文片段），便于反馈定位。
    if (req.method === 'POST' && pathname === '/api/llm/test') {
      const t0 = Date.now();
      // v2.15.15：支持测**副模型**（并行评审真正用的那个）。
      // 「测试模型」原先只测主模型——用户主模型连通正常，副模型（如本地网关 deepseek-xxx-local）
      // 却是 401/404，于是并行检查里每个文件都失败，而测试按钮一直显示正常，根本查不出来。
      if (String(body.testTarget || '') === 'reviewModel' || body.reviewModelId) {
        // v2.17：勾选窗与工具清单按 **id** 定位工具，所以这里除了已保存的 m.id，
        // 也接受「按指纹现算出的 id」（老设置文件里的条目还没落 id 时同样能测通）。
        const wanted = String(body.reviewModelId);
        const saved = (Array.isArray(llm.loadSettings().reviewModels) ? llm.loadSettings().reviewModels : [])
          .find(m => m && (String(m.id || '') === wanted || engineTools.modelIdOf(m) === wanted)) || {};
        if (!body.provider) body.provider = saved.provider || 'custom';
        if (!body.baseUrl) body.baseUrl = saved.baseUrl || '';
        if (!body.model) body.model = saved.model || '';
        // 掩码 Key / 空 Key → 用已保存的这把（副模型各用各的 Key，不能拿主模型的顶）
        if (!body.apiKey || /\*{3,}/.test(String(body.apiKey))) body.apiKey = saved.apiKey || '';
      }
      const preset = (llm.PROVIDERS || {})[body.provider] || (llm.PROVIDERS || {}).custom || {};
      const base = String(body.baseUrl || preset.baseUrl || '').replace(/\/+$/, '');
      const model = String(body.model || preset.model || '');
      let apiKey = String(body.apiKey || '');
      // 设置页回显的是掩码 Key（sk-****），此时用服务端已保存的真实 Key。
      // v2.19：真实 Key 的权威落点是池里的默认模型那一条（顶层 apiKey 只是迁移快照）。
      if (/\*{3,}/.test(apiKey)) {
        let savedKey = '';
        try {
          if (typeof llm.pickDefaultModel === 'function') savedKey = String((llm.pickDefaultModel() || {}).apiKey || '');
          else savedKey = String(llm.loadSettings().apiKey || '');
        } catch (e) { savedKey = String(llm.loadSettings().apiKey || ''); /* silent-ok: 没配默认模型时退回顶层快照，下面会按「空 Key」报 config 错误 */ }
        apiKey = savedKey;
      }
      const endpoint = base + '/chat/completions';
      const reqBody = { model, messages: [{ role: 'user', content: 'ping，请只回复 pong（连通性测试）' }], temperature: 0.3, stream: false };
      const request = {
        method: 'POST', url: endpoint,
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + (apiKey ? apiKey.slice(0, 4) + '***' : '（空）')
        },
        body: reqBody
      };
      if (!base) return json(res, 400, { ok: false, stage: 'config', error: '未配置 Base URL（选服务商或填覆盖地址）', request });
      if (!apiKey) return json(res, 400, { ok: false, stage: 'config', error: '未配置 API Key', request });

      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 20000);
      let res2 = null;
      try {
        res2 = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
          body: JSON.stringify(reqBody), signal: ctrl.signal
        });
      } catch (e) {
        clearTimeout(timer);
        return json(res, 200, {
          ok: false, stage: 'network', ms: Date.now() - t0, request,
          error: '请求未到达模型端点：' + (e.name === 'AbortError' ? '超时（20s）' : String(e.message || e)) +
            '（检查：端点可达性、HTTPS_PROXY/NO_PROXY、DNS、证书）'
        });
      }
      clearTimeout(timer);
      const text = await res2.text().catch(() => '');
      const response = {
        status: res2.status, statusText: res2.statusText,
        contentType: res2.headers.get('content-type') || '',
        bodySnippet: text.slice(0, 1500)
      };
      const ms = Date.now() - t0;
      if (!res2.ok) return json(res, 200, { ok: false, stage: 'http', ms, request, response, error: 'HTTP ' + res2.status + ' ' + res2.statusText });
      const head = text.trimStart();
      if (!head.startsWith('{') && !head.startsWith('[')) {
        return json(res, 200, { ok: false, stage: 'parse', ms, request, response, error: '返回的不是 JSON（多半 Base URL 指到了网页，或被网关/代理拦截）' });
      }
      let data = null;
      try { data = JSON.parse(text); } catch (e) {
        return json(res, 200, { ok: false, stage: 'parse', ms, request, response, error: 'JSON 解析失败：' + e.message });
      }
      const reply = data && data.choices && data.choices[0] && data.choices[0].message && String(data.choices[0].message.content || '').trim();
      if (!reply) return json(res, 200, { ok: false, stage: 'shape', ms, request, response, error: '返回缺 choices[0].message.content（可能不是标准 OpenAI 兼容端点）' });
      return json(res, 200, { ok: true, ms, request, reply: reply.slice(0, 120), model: data.model || model });
    }

    // ================= 规则库（M4） =================
    if (req.method === 'GET' && pathname === '/api/rules') {
      return json(res, 200, rules.load());
    }
    if (req.method === 'POST' && pathname === '/api/rules/save') {
      const data = rules.save(body);
      return json(res, 200, { ok: true, rules: data });
    }
    if (req.method === 'POST' && pathname === '/api/rules/delete') {
      rules.deleteCustom(body.id);
      return json(res, 200, { ok: true, rules: rules.load() });
    }

    // ================= 在线评论（M2a） =================
    if (req.method === 'GET' && pathname === '/api/comments') {
      const raw = await loadStore(q.get('key'));
      if (!raw) return json(res, 404, { error: '产物不存在' });
      const store = reviewForReader(raw, me, req);
      return json(res, 200, {
        comments: store.comments || {},
        threads: Object.fromEntries(Object.entries(store.comments || {})
          .map(([hid, list]) => [hid, threadComments(list)])),
        summary: commentsSummary(store)
      });
    }
    if (req.method === 'POST' && pathname === '/api/comments/add') {
      const { key, hunkId, body: text, type, parentId } = body;
      const store = ensureStoreShape(await loadStore(key) || {});
      const ctx = store.contexts && store.contexts[hunkId];
      if (!ctx) return json(res, 400, { error: '找不到该处改动（先加载差异或重新打开）' });
      const c = validateComment({
        id: crypto.randomBytes(5).toString('hex'),
        hunkId, file: ctx.file, type: type || 'note',
        author: actorOf(me),
        body: text, parentId: parentId || null
      });
      if (!c) return json(res, 400, { error: '评论内容不合法（类型或正文为空）' });
      store.comments[hunkId] = [...(store.comments[hunkId] || []), c];
      await saveStore(key, store);
      return json(res, 200, { ok: true, comment: c, summary: commentsSummary(store) });
    }
    async function updateCommentConfirmation(remove) {
      return withRatingKey(key => withReviewLock(key, async () => {
        const raw = await loadVisibleRatingStore(key);
        const result = changeConfirmation(raw, body, me.username || 'local', new Date(deps.now?.() ?? Date.now()).toISOString(),
          remove ? null : currentRatingDiff(raw), remove);
        if (result.changed) await artifacts.saveReview(key, raw, { ratingParent: raw });
        return json(res, 200, { ok: true, comment: result.item });
      }));
    }
    if (req.method === 'POST' && pathname === '/api/comments/confirm') {
      return updateCommentConfirmation(false);
    }
    if (req.method === 'POST' && pathname === '/api/comments/unconfirm') {
      return updateCommentConfirmation(true);
    }
    if (req.method === 'POST' && pathname === '/api/comments/act') {
      const { key, hunkId, commentId, action } = body;
      const store = ensureStoreShape(await loadStore(key) || {});
      const list = store.comments && store.comments[hunkId];
      const c = list && list.find(x => x.id === commentId);
      if (!c) return json(res, 400, { error: '找不到该条评论' });
      if (!['resolve', 'reopen', 'dismiss'].includes(action)) return json(res, 400, { error: '未知操作：' + action });
      c.status = action === 'resolve' ? 'resolved' : (action === 'reopen' ? 'published' : 'dismissed');
      if (action === 'resolve') {
        c.resolvedBy = actorOf(me);
        c.resolvedAt = new Date().toISOString();
      } else {
        c.resolvedBy = null; c.resolvedAt = null;
      }
      // resolve 语义作用于整个线程：标记根评论后回复保持原状，threadComments 聚合时视为已解决
      await saveStore(key, store);
      return json(res, 200, { ok: true, comment: c, summary: commentsSummary(store) });
    }

    // ================= GitLab 集成（M2b） =================
    if (req.method === 'GET' && pathname === '/api/gitlab/status') {
      // v2.23：老字段**全部保留**（老前端不炸），只改语义并在末尾追加实例摘要：
      //   configured → 「启用实例 ≥ 1」
      //   baseUrl    → 「恰好一个实例时它的地址，否则空串」
      //   autoReview → 「恰好一个实例时它的组合，否则默认值」（只读回显用途）
      const origin = originOf(req);
      const rows = instances ? await instances.list() : [];
      const enabledRows = rows.filter(r => r.enabled);
      const only = enabledRows.length === 1 ? enabledRows[0] : null;
      const ar = (only && only.autoReview) || { preset: '', mode: 'single', explain: true, onActions: backlink.DEFAULT_ON_ACTIONS };
      const cfgBase = backlink.normalizeBase(config.gitlab && config.gitlab.publicBaseUrl);
      const baseOf = (only && only.publicBaseUrl) || cfgBase || origin;
      return json(res, 200, {
        // v2.22.1：Webhook 地址模板 —— 面板据此拼「带参数的 Webhook 地址生成器」
        // 回链基址为空时退回「当前访问的地址」，面板照样能生成一条可用的 URL（现场换 IP 不用改配置）
        webhookUrl: secrets.webhookUrl(baseOf, null, {}),
        configured: enabledRows.length >= 1,
        baseUrl: only ? only.baseUrl : '',
        // v2.20（回链）：前端「GitLab 集成」面板要显示「回链是否可用 + 徽章怎么配」
        publicBaseUrl: cfgBase,
        autoReview: {
          explain: backlink.onOff(ar.explain, true),
          autoVerify: ar.autoVerify !== false,
          onActions: Array.isArray(ar.onActions) && ar.onActions.length ? ar.onActions : backlink.DEFAULT_ON_ACTIONS,
          preset: ar.preset || '',
          mode: ar.mode || 'single'
        },
        // v2.23 新增（老前端忽略即可）
        instances: rows.map(r => ({ id: r.id, name: r.name, baseUrl: r.baseUrl, enabled: r.enabled })),
        instanceCount: rows.length,
        enabledCount: enabledRows.length,
        legacyAddressAllowed: enabledRows.length === 1,
        defaultPublicBaseUrl: cfgBase || origin
      });
    }
    if (req.method === 'GET' && pathname === '/api/gitlab/projects') {
      // instanceId 缺省：0 实例 → 502 NO_INSTANCE；1 实例 → 用它；多实例 → 400 INSTANCE_REQUIRED
      const rt = await resolveGitlabFor(q.get('instanceId') || '');
      if (!rt.ok) return json(res, rt.status, rt.body);
      try { return json(res, 200, { projects: await rt.client.listProjects(q.get('search') || ''), instanceId: rt.instance ? rt.instance.id : '' }); }
      catch (e) { return gitlabFailure(res, e, { stage: '项目列表' }); }
    }
    if (req.method === 'GET' && pathname === '/api/gitlab/mrs') {
      const rt = await resolveGitlabFor(q.get('instanceId') || '');
      if (!rt.ok) return json(res, rt.status, rt.body);
      try { return json(res, 200, { mrs: await rt.client.listMRs(q.get('projectId') || '', q.get('state') || 'opened'), instanceId: rt.instance ? rt.instance.id : '' }); }
      catch (e) { return gitlabFailure(res, e, { stage: 'MR 列表', projectId: q.get('projectId') }); }
    }
    if (req.method === 'POST' && pathname === '/api/gitlab/import') {
      // 导入 MR：拉 diff 文本 → 建产物（不依赖本地 git）→ 前端用 /api/gitlab/open 打开
      // 实例存储已装配时，导入必须来自明确选择的项目行。
      if (instances && !String(body.instanceId || '').trim()) return json(res, 400, { error: '导入必须明确选择 GitLab 实例', code: 'INSTANCE_REQUIRED' });
      const rtImp = await resolveGitlabFor(body.instanceId || '');
      if (!rtImp.ok) return json(res, rtImp.status, rtImp.body);
      if (rtImp.instance && (!rtImp.instance.enabled || (body.instanceBaseUrl && body.instanceBaseUrl !== rtImp.instance.baseUrl))) return json(res, 409, { code: 'INSTANCE_CHANGED', error: '实例已停用或地址已变化，请重新选择' });
      try {
        const { projectId, iid } = body;
        const { mr, diffText } = await rtImp.client.getMRDiff(projectId, iid);
        if (instances) {
          const current = await instances.get(rtImp.instance.id);
          if (!current?.enabled || current.baseUrl !== rtImp.instance.baseUrl) return json(res, 409, { code: 'INSTANCE_CHANGED', error: '实例已变化，请重新选择' });
        }
        if (!diffText.trim()) return json(res, 400, { error: '该 MR 没有可评审的文件变更' });
        // 实例身份写进产物：之后回写评论/描述只认 store.mr.instanceId（唯一权威来源）
        const instId = String((rtImp.instance && rtImp.instance.id) || body.instanceId || '');
        if (instId) mr.instanceId = instId;
        if (rtImp.instance) Object.assign(mr, identity.displayInstance(rtImp.instance));
        const files = decorateHunks(parseUnifiedDiff(diffText));
        // /changes 一定会带 project_id/iid；万一上游缺字段，用请求参数兜住（不能因此算出一个坏身份串）
        const pidOf = (mr.projectId === undefined || mr.projectId === null || mr.projectId === '') ? projectId : mr.projectId;
        const iidOf = (mr.iid === undefined || mr.iid === null || mr.iid === '') ? iid : mr.iid;
        const repoId = mrRepoIdOf(instId, pidOf, iidOf);
        const key = storeKey(repoId, mr.targetBranch, mr.sourceBranch);
        let store = await loadStore(key) || {
          repo: repoId, base: mr.targetBranch, target: mr.sourceBranch,
          hunks: {}, contexts: {}, threads: {}, md: '', meta: null
        };
        store.base = mr.targetBranch; store.target = mr.sourceBranch;
        store.contexts = {};
        for (const f of files) {
          for (const h of f.hunks) {
            store.contexts[h.id] = { file: f.path, header: normalizeHeader(h.header), diffText: h.diffText, truncated: h.truncated || 0, lines: (h.lines || []).length };
          }
        }
        store.mr = mr;
        store.diffSnapshot = mrDiffSnapshot(files, mr);
        store.historyStartedAt = new Date().toISOString();
        const fsum = findingsSummary(store);
        store.stats = { files: files.length, hunks: files.reduce((s, f) => s + f.hunks.length, 0), covered: Object.keys(store.hunks || {}).length, at: new Date().toISOString() };
        await saveStore(key, store);
        return json(res, 200, { ok: true, key, mr, instanceId: instId });
      } catch (e) { return gitlabFailure(res, e, { stage: '导入', projectId: body.projectId, iid: body.iid }); }
    }
    if (req.method === 'POST' && pathname === '/api/gitlab/open') {
      // 打开已导入的 MR 产物：返回与 /api/diff 同构的载荷（前端复用同一渲染链路）
      if (!/^[0-9a-f]{16}$/.test(String(body.key || ''))) return json(res, 404, { error: 'MR 产物不存在' });
      const loaded = await loadStore(body.key);
      const store = loaded ? JSON.parse(JSON.stringify(loaded)) : null;
      if (!store || !store.mr) return json(res, 404, { error: 'MR 产物不存在' });
      // v2.20.4：访客（未登录）只能打开 MR 评审 —— 本地仓库的评审不对访客开放。
      // 这里再兜一道：即使有人构造了 key，也只能落在「MR 产物」这条路径上。
      if (req._guest && !store.mr) return json(res, 403, { error: '只读预览仅限 MR 评审' });
      // v2.23：实例从产物里取（store.mr.instanceId，权威来源）。实例已被删除 → **不报错**，
      // 照常返回产物与（空的）diff，并用 instanceMissing 让前端把工具条标成「已删除（只读）」。
      // viewer 的历史恢复只读缓存，不认领实例、不拉远端、不写回产物。
      const readOnlyOpen = !!req._guest || !!(auth?.enabled && !atLeast(me.role, 'developer'));
      const openInstId = storedInstanceId(store);
      if (body.instanceId && body.instanceId !== openInstId) return json(res, 409, { code: 'INSTANCE_CHANGED', error: '产物归属与选择的实例不一致' });
      let openIdentity = null, instanceLookupError = false;
      if (openInstId && instances) {
        try { openIdentity = readOnlyOpen ? await instances.readIdentity(openInstId) : await instances.get(openInstId); }
        catch (e) { /* silent-ok: 读取失败时只提供缓存，用户可重新读取实例。 */ instanceLookupError = true; }
      }
      const instanceMissing = !!openInstId && !!instances && !instanceLookupError && !openIdentity;
      const openClient = readOnlyOpen || instanceLookupError || instanceMissing || openIdentity?.enabled === false ? null : instanceClientOf(openInstId);
      const instanceName = instanceMissing ? '（已删除）' : (openIdentity?.name || '');
      const snapshot = { mr: store.mr, diffText: '', cached: true };
      const { mr, diffText, cached } = openClient
        ? await openClient.getMRDiff(store.mr.projectId, store.mr.iid).catch(() => {
          /* silent-ok: 远端暂不可读时，深链返回已保存的差异。 */
          return snapshot;
        })
        : snapshot;
      // v2.20.7：MR 就是 git 仓库 —— 界面要显示**真实 git 克隆地址**（http/ssh），
      // 而不是 `root/argusrepo` 这种项目路径（那个填进「本地目录」框里点什么都失败）。
      // changes 接口不带克隆地址，这里补一次 project（失败不影响评审，只是退化成显示项目路径）。
      try {
        if (!cached && !instanceMissing && openClient && typeof openClient.getProject === 'function' && !(mr && mr.httpUrlToRepo)) {
          const pj = await openClient.getProject(mr.sourceProjectId || mr.projectId);
          if (pj) {
            mr.httpUrlToRepo = pj.httpUrlToRepo || '';
            mr.sshUrlToRepo = pj.sshUrlToRepo || '';
            if (!mr.projectPath && pj.pathWithNamespace) mr.projectPath = pj.pathWithNamespace;
          }
        }
      } catch (e) { /* silent-ok: 取不到克隆地址不影响评审浏览，前端会退回显示项目路径 */ }
      const cachedPaths = cached ? Object.values(store.contexts || {}).map(c => c?.file) : [];
      const files = cached ? Object.values(mrHunksFromContexts(store, cachedPaths)) : decorateHunks(parseUnifiedDiff(diffText || ''));
      const writable = !req._guest && !readOnlyOpen;
      const oldFlowcharts = [];
      if (!cached && files.length) {
        // 与 /api/diff 同口径：先按内容指纹认领搬家/合并/拆分的老锚点，再重建 contexts，
        // 最后剪掉本轮不存在的幽灵条目。否则 MR 推送新提交后旧发现还挂在旧 hunkId 上，
        // 没有对应 context，点「复核这条」会因缺少改动上下文而失败（还被误报成 agent 不可用）。
        const existing = new Set(Object.keys(store.flowcharts || {}));
        const reloc = relocateOrphans(store, files);
        if (writable) oldFlowcharts.push(...await copyMovedFlowcharts(body.key, reloc.moved, existing));
        store.contexts = {};
        for (const f of files) {
          for (const h of f.hunks) store.contexts[h.id] = { file: f.path, header: normalizeHeader(h.header), diffText: h.diffText, truncated: h.truncated || 0, lines: (h.lines || []).length };
        }
        const alive = new Set(Object.keys(store.contexts));
        // 保守保留（kept/expanded）：旧数据不静默删，等下一次确认消失后再清理。
        const keptOld = new Set((reloc.kept || []).map(k => k.from));
        for (const id of Object.keys(store.hunks || {})) if (!alive.has(id) && !keptOld.has(id)) delete store.hunks[id];
        for (const id of Object.keys(store.findings || {})) if (!alive.has(id) && !keptOld.has(id)) delete store.findings[id];
        for (const id of Object.keys(store.comments || {})) if (!alive.has(id) && !keptOld.has(id)) delete store.comments[id];
        for (const id of Object.keys(store.threads || {})) if (!alive.has(id) && !keptOld.has(id)) delete store.threads[id];
        for (const id of Object.keys(store.flowcharts || {})) {
          if (alive.has(id) || keptOld.has(id)) continue;
          delete store.flowcharts[id];
          oldFlowcharts.push(id);
        }
      }
      store.mr = Object.assign({}, store.mr, mr);
      if (!cached) store.diffSnapshot = mrDiffSnapshot(files, mr);
      const stale = staleInfo(store, files);
      // v2.15.5：与 /api/diff 同口径 —— 这份评审正在跑任务时，不判「代码有更新」、也不整份写回
      const runningMr = await activeJobOf(body.key, store);
      stale.running = !!runningMr;
      if (runningMr) stale.changed = false;
      // v2.20.4：访客是只读 —— 不写回产物（只读请求不该改磁盘）
      else if (writable && !cached) {
        store.stats = store.stats || {};
        await saveStore(body.key, store);
        await deleteOldFlowcharts(body.key, oldFlowcharts);
      }
      let lastPublication = null;
      if (openInstId) {
        try {
          const record = await publication.read(openInstId, store.mr.projectId, store.mr.iid);
          if (record?.key === body.key) lastPublication = publicationView(record);
        } catch (e) {
          /* silent-ok: 回写记录暂不可读时仍允许查看缓存产物。 */
          lastPublication = { unavailable: true };
        }
      }
      const fsum = findingsSummary(store);
      const totalHunks = files.reduce((s, f) => s + f.hunks.length, 0);
      return json(res, 200, {
        key: body.key, repo: store.repo || identity.mrIdentityOf(store.mr),
        // v2.20.5：必须回 base/target —— MR 模式没有输入框，前端全靠这里渲染
        // 「仓库 · 分支 → 分支」。漏掉这两个字段，工具条就一直显示 `? → ?`（用户截图）。
        // 兜底用 mr 分支名：老产物可能没写 store.base/target。
        base: store.base || (store.mr && store.mr.targetBranch) || '',
        target: store.target || (store.mr && store.mr.sourceBranch) || '',
        files: files.map(liteFile),
        light: true, totalHunks,
        hasStore: true, hasReview: !!(store.meta && Object.keys(store.hunks || {}).length),
        meta: store.meta || null, mr: store.mr,
        // v2.23：实例信息（工具条「实例：X · 组合：Y」与「已删除（只读）」都靠它）
        roundPresets: artifactPresets(store.meta),
        instanceId: openInstId, instanceName, instanceMissing, instanceLookupError, readOnly: readOnlyOpen,
        currentDefault: readOnlyOpen && !req._guest ? openIdentity?.currentDefault : undefined,
        publication: lastPublication,
        stale, findings: { total: fsum.total, bySeverity: fsum.bySeverity, open: fsum.open },
        // v2.26（§1.4）：检查结果的四态与「过时」标记 —— 界面必须能说出
        // 「这处是本次重新检查的 / 内容未变复用 / 尚未重新验证」，不能把旧结论冒充成本轮结论。
        findingStates: store.findingStates || {},
        staleIds: Object.keys(store.stale || {}),
        comments: commentsSummary(store),
        stats: { files: files.length, hunks: totalHunks }
      });
    }
    if (req.method === 'POST' && pathname === '/api/gitlab/push') {
      // 回写评审结论到 MR（D2：只写评论，不碰合并状态）
      const { key, scope } = body;
      const store = await loadStore(key);
      if (!store || !store.mr) return json(res, 400, { error: '该产物不是 MR 评审（没有可回写的 MR）' });
      // v2.23：实例从产物里取（唯一权威来源）。实例已被删除 → 502 专用文案（历史评审仍可查看，Q2/F6）
      const pushInstId = storedInstanceId(store);
      if (body.instanceId && body.instanceId !== pushInstId) return json(res, 409, { code: 'INSTANCE_CHANGED', error: '产物归属与确认实例不一致' });
      const instance = instances && pushInstId ? await instances.get(pushInstId) : null;
      if (instance && !instance.enabled) return json(res, 409, { code: 'INSTANCE_UNAVAILABLE', error: '实例已停用，不能回写' });
      if (pushInstId && (instances ? !instance : !instanceClientOf(pushInstId))) {
        return json(res, 502, {
          ok: false, code: 'INSTANCE_DELETED',
          error: '这个 MR 所属的 GitLab 实例已被删除，无法回写评论（历史评审仍可查看）。'
        });
      }
      if (!pushInstId && instances) {
        // 多实例下无法确定归属 → 不猜（设计 §4.4-①）
        return json(res, 200, {
          ok: true, skipped: true,
          reason: '这份评审创建于旧版本，无法确定它属于哪个 GitLab 实例；请在对应实例里重新导入'
        });
      }
      async function finishPush(result) {
        if (result.ok && result.findingCount != null) {
          const latest = await loadStore(key);
          if (latest?.mr && storedInstanceId(latest) === pushInstId) {
            latest.mr.pushedAt = new Date().toISOString();
            latest.mr.pushedCount = (latest.mr.pushedCount || 0) + result.findingCount;
            await saveStore(key, latest);
          }
        }
        return json(res, result.skipped ? 409 : result.ok ? 200 : 502, {
          ...result, pushed: result.ok ? result.findingCount || 0 : 0
        });
      }
      if (body.retryPublication) {
        return finishPush(await publication.publish(pushInstId, store.mr, key, null, { retryDigest: body.retryPublication }));
      }
      const sum = findingsSummary(store);
      const fscope = String(scope || 'adopted');
      const list = fscope === 'all' ? sum.all
        : fscope === 'open' ? sum.all.filter(f => f.status === 'draft')
          : sum.all.filter(f => f.status === 'adopted');
      const SEV_CN = { blocker: '阻塞', major: '严重', minor: '一般', info: '提示' };
      const header = `【智鉴 Argus · AI 评审${store.meta && store.meta.findingsMode === 'parallel' ? '（多模型并行）' : ''}】` +
        `共 ${sum.total} 条发现：阻塞 ${sum.bySeverity.blocker} · 严重 ${sum.bySeverity.major} · 一般 ${sum.bySeverity.minor} · 提示 ${sum.bySeverity.info}` +
        `（待处理 ${sum.open} / 已采纳 ${sum.adopted} / 已驳回 ${sum.dismissed}）。本次回写范围：${fscope === 'all' ? '全部' : (fscope === 'open' ? '待处理' : '已采纳')}，共 ${list.length} 条。`;
      try {
        // v2.20.4：整份回写只更新**一条**评论（原来每条发现都 post 一次，一个 MR 能刷出十几条）。
        // 发现逐条列在同一份正文里，Markdown 折叠块收起来，不占屏。
        let pushed = 0;
        const parts = [];
        for (const f of list) {
          const ctx = store.contexts && store.contexts[f.hunkId];
          const sev = effectiveSeverity(f);
          parts.push(`- **[${SEV_CN[sev] || sev}] ${f.title}**（${f.category} · 置信度 ${f.confidence} · ${f.detectedBy}）` +
            `${f.description ? '\n  ' + String(f.description).replace(/\n/g, '\n  ') : ''}` +
            `${f.suggestion ? '\n  建议：' + f.suggestion : ''}` +
            `\n  位置：${ctx ? ctx.file : ''} ${ctx ? ctx.header : ''}`);
          pushed++;
        }
        const detail = parts.length
          ? `\n\n<details><summary>展开 ${parts.length} 条发现明细</summary>\n\n${parts.join('\n\n')}\n\n</details>`
          : '';
        const pushBody = header + '\n\n> AI 发现仅辅助判断，采纳/驳回由评审人决定。' + detail;
        return await finishPush(await publication.publish(pushInstId, store.mr, key, pushBody, { findingCount: pushed }));
      } catch (e) { return json(res, 502, { error: '回写失败：' + e.message }); }
    }

    // ================= v2.23：GitLab 实例管理（A1–A8）=================
    // 统一约定：成功 `{ ok:true, ... }`；失败 `{ ok:false, code, error }`，error 是给人看的整句。
    // **所有实例对象一律来自 instances.toDto()**（P0-11：token / webhookSecret 永不出现在响应里）。
    const instFail = (e, fallback) => json(res, (e && e.status) || 500, {
      ok: false,
      code: (e && e.code) || fallback || 'INSTANCE_STORE_FAILED', ...(e?.field ? { field: e.field } : {}),
      error: (e && e.message) || '操作失败'
    });
    if ((pathname === '/api/gitlab/instances' || pathname.startsWith('/api/gitlab/instances/')) && !instances) {
      return json(res, 500, { ok: false, code: 'INSTANCE_STORE_FAILED', error: '读取 GitLab 实例失败：实例存储未装配（请检查服务端启动配置）' });
    }
    const dtoCtxOf = async () => ({ origin: originOf(req) });

    // A1 列表（读：viewer）
    if (req.method === 'GET' && pathname === '/api/gitlab/instances') {
      try {
        const ctx = await dtoCtxOf();
        const list = await instances.listDtos(me, ctx);
        const enabled = list.filter(one => one.enabled).length;
        const cfgBase = backlink.normalizeBase(config.gitlab && config.gitlab.publicBaseUrl);
        return json(res, 200, {
          ok: true,
          instances: list,
          instanceCount: list.length,
          enabledCount: enabled,
          // 老地址（不带 gl）现在是否还能用：恰好一个启用实例才行（前端据此决定是否提示）
          legacyAddressAllowed: enabled === 1,
          defaultPublicBaseUrl: cfgBase || originOf(req)
        });
      } catch (e) { return instFail(e, 'INSTANCE_STORE_FAILED'); }
    }

    // A7 Webhook 地址（读：viewer）
    if (req.method === 'GET' && pathname === '/api/gitlab/instances/webhook-url') {
      try {
        const id = String(q.get('id') || '').trim();
        const rec = await instances.get(id);
        if (!rec) return json(res, 404, { ok: false, code: 'INSTANCE_NOT_FOUND', error: '找不到这个 GitLab 实例：它可能已被删除，请刷新面板。' });
        const base = rec.publicBaseUrl || backlink.normalizeBase(config.gitlab && config.gitlab.publicBaseUrl) || originOf(req);
        const warnings = [];
        if (!rec.webhookSecret) warnings.push('该实例还没有平台 secret：请点「重新生成」后再把地址贴到 GitLab。');
        if (!rec.enabled) warnings.push('该实例已关闭自动评审：地址仍可复制，但事件会被安静忽略。');
        return json(res, 200, {
          ok: true,
          url: secrets.webhookUrl(base, rec.id, {}),
          instanceId: rec.id,
          legacyAllowed: instances.legacyFallbackAllowed(rec.id),
          warnings
        });
      } catch (e) { return instFail(e, 'INSTANCE_STORE_FAILED'); }
    }

    // A8 审计（读：owner —— 只有 owner 能看「谁在什么时候显示过密钥」）
    if (req.method === 'GET' && pathname === '/api/gitlab/instances/audit') {
      try {
        const records = await instances.audit(String(q.get('id') || '').trim(), Number(q.get('limit') || 20) || 20);
        return json(res, 200, { ok: true, records });
      } catch (e) { return instFail(e, 'INSTANCE_STORE_FAILED'); }
    }

    // A2 保存（写：owner）。字段语义逐个判断在 store 里（token/webhookSecret 空串=不改）
    if (req.method === 'POST' && pathname === '/api/gitlab/instances/save') {
      try {
        const out = await instances.save(body || {}, me, await dtoCtxOf());
        req._runlogInstance = out.instance.id;
        return json(res, 200, { ok: true, instance: out.instance, warnings: out.warnings || [] });
      } catch (e) { return instFail(e, 'INSTANCE_SAVE_FAILED'); }
    }

    // A3 删除（写：owner）。不级联删产物/评论（Q2）
    if (req.method === 'POST' && pathname === '/api/gitlab/instances/delete') {
      try {
        const out = await instances.remove(String((body && body.id) || ''));
        if (gitlab && typeof gitlab.invalidate === 'function') gitlab.invalidate(out.id);
        return json(res, 200, { ok: true, id: out.id });
      } catch (e) { return instFail(e, 'INSTANCE_SAVE_FAILED'); }
    }

    // A4 测试连接（写：owner —— 会出网，并且会把状态点写回实例）
    if (req.method === 'POST' && pathname === '/api/gitlab/instances/test') {
      try {
        const id = String((body && body.id) || '').trim();
        const rec = await instances.get(id);
        if (!rec) return json(res, 404, { ok: false, code: 'INSTANCE_NOT_FOUND', error: '找不到这个 GitLab 实例：它可能已被删除，请刷新面板。' });
        if (rec.tokenUnreadable) {
          const message = '访问令牌无法解密（主密钥不匹配或缺失）：请到「GitLab 集成」面板重新填写令牌后再测试。';
          const dto = await instances.getDto(rec.id, await dtoCtxOf());
          return json(res, 502, { ok: false, code: 'INSTANCE_TOKEN_UNREADABLE', state: 'token_invalid', message, error: message, instance: dto });
        }
        const client = instanceClientOf(rec.id);
        const out = (client && typeof client.testConnection === 'function')
          ? await client.testConnection()
          : { ok: false, state: 'unreachable', message: '地址不通：该实例的客户端不可用（地址或令牌为空）。请检查地址与网络。' };
        // 成功/失败都写状态点（用户下次打开面板能直接看到上次结论）；
        // 成功时把「认到的身份/版本」一并落盘 —— 否则面板只有这一次响应能拿到（P0-7）。
        await instances.setStatus(rec.id, out.ok ? 'ok' : (out.state || 'unreachable'), out.message || '',
          out.ok ? { identity: out.identity || {} } : null);
        const dto = await instances.getDto(rec.id, await dtoCtxOf());
        if (!out.ok) {
          return json(res, 502, {
            ok: false, code: out.state === 'token_invalid' ? 'INSTANCE_TOKEN_INVALID' : 'INSTANCE_UNREACHABLE',
            reason: out.reason, upstreamStatus: out.upstreamStatus, stage: out.stage, state: out.state, message: out.message, error: out.message, instance: dto
          });
        }
        // identity 同时出现在顶层与 instance.status.identity（老/新前端读哪一处都拿得到）
        return json(res, 200, {
          ok: true, instance: dto, state: 'ok', message: out.message || '',
          identity: out.identity || {},
          version: (out.identity && out.identity.version) || ''
        });
      } catch (e) { return instFail(e, 'INSTANCE_UNREACHABLE'); }
    }

    // A5 重新生成 secret（写：owner）。旧 Secret Token 立即失效
    if (req.method === 'POST' && pathname === '/api/gitlab/instances/regenerate-secret') {
      try {
        const rec = await instances.regenerateSecret(String((body && body.id) || ''));
        if (gitlab && typeof gitlab.invalidate === 'function') gitlab.invalidate(rec.id);
        const dto = await instances.getDto(rec.id, await dtoCtxOf());
        return json(res, 200, { ok: true, instance: dto, webhookUrl: dto ? dto.webhookUrl : '' });
      } catch (e) { return instFail(e, 'INSTANCE_SAVE_FAILED'); }
    }

    // A6 显示 secret（写：owner）。**唯一**允许返回明文的地方：按次 + 写审计 + 10s 节流
    if (req.method === 'POST' && pathname === '/api/gitlab/instances/reveal-secret') {
      try {
        const out = await instances.revealSecret(String((body && body.id) || ''), me);
        // revealSecret 已写审计；HTTP 完成时统一记录动作、实例、状态和耗时。
        return json(res, 200, { ok: true, secret: out.secret, expiresIn: out.expiresIn });
      } catch (e) { return instFail(e, 'INSTANCE_STORE_FAILED'); }
    }

    // A9 测试拉代码（写：owner，v2.34）
    // 为什么要单独一个接口：**「API 连得上」和「git 拉得动」是两件事** —— 用户报障的实例
    // 恰恰是「面板测试连接成功、自动评审却拉不到代码」。这个接口只回答后者。
    // 安全口径（三条，缺一条就变成漏洞）：
    //   ① **只接受 instanceId + projectId**：仓库地址一律由服务端用该实例的令牌解析出来
    //      （否则任何能点这个按钮的人都能让平台「带着实例凭据」去请求任意外部地址，
    //       这个接口就成了「带凭据的任意 URL 请求器」）；
    //   ② 解析出的地址必须过 allowGitTarget()（同 host / 同路径前缀 / 不许 https→http 降级）；
    //   ③ 与自动评审复用**完全相同**的凭据与 credential helper（同一条代码路径，不另写一套）。
    if (req.method === 'POST' && pathname === '/api/gitlab/instances/test-git') {
      const b = body || {};
      for (const k of ['url', 'gitUrl', 'repo', 'repoUrl', 'httpUrlToRepo', 'sshUrlToRepo']) {
        if (Object.prototype.hasOwnProperty.call(b, k)) {
          return json(res, 400, {
            ok: false, code: 'INSTANCE_GIT_URL_NOT_ALLOWED',
            error: '这个接口只接受实例与项目 ID：仓库地址一律由服务端按实例解析，不接受调用方提交的地址。'
          });
        }
      }
      const instanceId = String(b.instanceId || '').trim();
      const projectId = String(b.projectId == null ? '' : b.projectId).trim();
      if (!identity.isValidInstanceId(instanceId)) {
        return json(res, 404, { ok: false, code: 'INSTANCE_NOT_FOUND', error: '找不到这个 GitLab 实例：它可能已被删除，请刷新面板。' });
      }
      if (!projectId) {
        return json(res, 400, { ok: false, code: 'INSTANCE_PROJECT_REQUIRED', error: '请提供要测试的项目 ID（在 GitLab 项目设置页能看到）。' });
      }
      try {
        const rec = await instances.get(instanceId);
        if (!rec) {
          return json(res, 404, { ok: false, code: 'INSTANCE_NOT_FOUND', error: '找不到这个 GitLab 实例：它可能已被删除，请刷新面板。' });
        }
        const client = instanceClientOf(rec.id);
        if (!client || typeof client.getProject !== 'function') {
          return json(res, 502, {
            ok: false, code: 'INSTANCE_UNREACHABLE',
            api: { ok: false, message: '' }, git: { ok: false, skipped: true, message: '' },
            error: '该实例的客户端不可用（地址或访问令牌为空）：请先补上地址与令牌。'
          });
        }
        // ① API 侧：取克隆地址（顺带验证令牌与项目可见性）
        let proj = null;
        try { proj = await client.getProject(projectId); }
        catch (e) {
          const d = e.details || diagnosis(e, { stage: '读取项目', projectId });
          return json(res, d.upstreamStatus >= 400 ? d.upstreamStatus : 502, {
            ok: false, code: 'INSTANCE_API_FAILED', ...d, api: { ok: false, ...d },
            git: { ok: false, skipped: true }, error: d.message
          });
        }
        const gitUrl = String((proj && (proj.httpUrlToRepo || proj.sshUrlToRepo)) || '');
        if (!gitUrl) {
          const why = '项目 ' + projectId + ' 缺少克隆地址（http_url_to_repo）';
          return json(res, 502, {
            ok: false, code: 'INSTANCE_API_FAILED',
            api: { ok: false, message: why },
            git: { ok: false, skipped: true, message: 'API 没通，无法测试拉代码' },
            error: 'API 侧没取到克隆地址：' + why + '（需要 api 权限，且项目对该令牌可见）'
          });
        }
        // ② 目标必须属于该实例
        const target = gitAuthLib.allowGitTarget(gitUrl, rec.baseUrl);
        if (!target.ok) {
          return json(res, 502, {
            ok: false, code: target.code,
            api: { ok: true, message: '' },
            git: { ok: false, mode: '', url: '', message: target.message },
            error: target.message
          });
        }
        // ③ 凭据（与自动评审同一条解析路径；缺凭据就明确说，不静默降级成「无凭据再试」）
        let auth = null;
        try {
          auth = gitAuthLib.withHost(gitAuthLib.authForInstance(rec), target.host);
        } catch (e) {
          const message = (e && e.message) || '凭据不可用';
          return json(res, (e && e.status) || 502, {
            ok: false, code: (e && e.code) || 'INSTANCE_GIT_AUTH_MISSING',
            api: { ok: true, message: '' },
            git: { ok: false, mode: '', url: '', message },
            error: message
          });
        }
        const startedAt = Date.now();
        try {
          // 代理口径与自动评审一致（config.yaml 的 gitlab.pullProxy）；环境变量那条路由 git 自己处理
          const proxy = String((config.gitlab && config.gitlab.pullProxy) || '').trim();
          const out = await lsRemote(target.url, { auth, proxy, timeoutMs: 60000 });
          const modeText = auth.mode === 'apiToken' ? '复用访问令牌' : (auth.mode === 'password' ? '账号密码' : '不使用凭据');
          return json(res, 200, {
            ok: true,
            api: { ok: true, message: '' },
            git: {
              ok: true, mode: auth.mode, url: target.url,
              refs: out.refs, branches: out.branches.slice(0, 20),
              elapsedMs: Date.now() - startedAt
            },
            message: `拉代码正常（${out.refs} 个分支，凭据方式：${modeText}）`
          });
        } catch (e) {
          const message = '项目 ' + projectId + ' · git ls-remote：' + (e.message || '拉取失败');
          return json(res, 502, {
            ok: false, code: (e && e.gitCode) ? ('GIT_' + String(e.gitCode).toUpperCase()) : 'INSTANCE_GIT_FAILED',
            api: { ok: true, message: '' },
            projectId, upstreamStatus: e.upstreamStatus || null, git: { ok: false, mode: auth.mode, url: target.url, message, elapsedMs: Date.now() - startedAt },
            error: message
          });
        }
      } catch (e) { return instFail(e, 'INSTANCE_GIT_FAILED'); }
    }

    // 旧产物认领：developer 先预览原/候选 URL，再提交绑定实例版本的确认摘要。
    // 缺少完整 URL、跨主机/端口或预览变化均保留未归属；同号存在不能证明归属。
    if (req.method === 'POST' && pathname === '/api/gitlab/instances/adopt') {
      const b = body || {};
      const key = String(b.key == null ? '' : b.key).trim();
      const instanceId = String(b.instanceId == null ? '' : b.instanceId).trim();
      // force 只接受真正的布尔 true：字符串 "false" 不能被当成「确认改绑」
      const force = b.force === true;

      if (!key) {
        return json(res, 400, {
          ok: false, code: 'ARTIFACT_KEY_REQUIRED',
          error: '请提供要认领的评审产物（key 为空）。'
        });
      }
      // ① 实例存在且启用
      if (!identity.isValidInstanceId(instanceId)) {
        return json(res, 404, { ok: false, code: 'INSTANCE_NOT_FOUND', error: '找不到这个 GitLab 实例：它可能已被删除，请刷新面板。' });
      }
      const rec = await instances.get(instanceId);
      if (!rec) {
        return json(res, 404, { ok: false, code: 'INSTANCE_NOT_FOUND', error: '找不到这个 GitLab 实例：它可能已被删除，请刷新面板。' });
      }
      if (!rec.enabled) {
        return json(res, 400, {
          ok: false, code: 'INSTANCE_DISABLED',
          error: `实例「${rec.name || rec.id}」已停用：先到「GitLab 集成」面板把它打开，再来认领这份产物。`
        });
      }
      // ② 产物必须是 MR 产物（本地仓库的评审没有 MR 可认领）
      const adStore = await loadStore(key);
      if (!adStore) {
        return json(res, 404, { ok: false, code: 'ARTIFACT_NOT_FOUND', error: '这份评审产物不存在（可能已被删除），请刷新后重试。' });
      }
      if (!adStore.mr) {
        return json(res, 400, { ok: false, code: 'ARTIFACT_NOT_MR', error: '这份产物不是 MR 评审（没有可认领的 MR），本地仓库的评审不需要指定实例。' });
      }
      const before = String(identity.historyIdentity(adStore.mr, adStore.repo)?.instanceId || '').trim();
      const prevName = before ? String(((await instances.get(before)) || {}).name || before) : '';
      if (before && before !== rec.id && (!force || identity.parseRepoId(adStore.repo)?.instanceId)) {
        return json(res, 409, {
          ok: false, code: 'INSTANCE_ALREADY_ADOPTED',
          currentInstanceId: before, currentInstanceName: prevName,
          error: `这份产物已属于实例「${prevName || before}」。请在目标实例下重新导入 MR。`
        });
      }
      // ③ 可信度：用**该实例**的令牌查这个 MR 是否真的存在
      const projectId = adStore.mr.projectId;
      const iid = adStore.mr.iid;
      if (projectId === undefined || projectId === null || projectId === ''
        || iid === undefined || iid === null || iid === '') {
        return json(res, 400, {
          ok: false, code: 'ARTIFACT_MR_INCOMPLETE',
          error: '这份产物缺少 projectId / iid，无法确认它在哪套 GitLab 上：请在对应实例里重新导入这个 MR。'
        });
      }
      const adClient = instanceClientOf(rec.id);
      if (!adClient || typeof adClient.getMR !== 'function') {
        return json(res, 502, {
          ok: false, code: 'INSTANCE_UNREACHABLE',
          error: '该实例的客户端不可用（地址或访问令牌为空）：请先到面板补上地址与令牌。'
        });
      }
      let remote = null;
      try { remote = await adClient.getMR(projectId, iid); }
      catch (e) {
        const details = e.details || diagnosis(e, { stage: '查询 MR', projectId, iid });
        if (details.upstreamStatus !== 404) return gitlabFailure(res, e, { stage: '查询 MR', projectId, iid });
        if (adClient.getProject) {
          try { await adClient.getProject(projectId); }
          catch (projectError) { return gitlabFailure(res, projectError, { stage: '查询项目', projectId }); }
        }
      }
      if (!remote) return json(res, 404, { ok: false, code: 'INSTANCE_MR_NOT_FOUND', upstreamStatus: 404,
        instanceId: rec.id, projectId, iid, error: `实例「${rec.name || rec.id}」项目 ${projectId} 找不到 MR !${iid}（HTTP 404）。请在该项目的合并请求列表核对 IID 和可见性。` });
      // 分支/标题差异仅是预览提示；真正的归属校验在下方完整 URL 与实例地址边界。
      const warnings = [];
      const cmp = (label, a, bb) => {
        const x = String(a == null ? '' : a);
        const y = String(bb == null ? '' : bb);
        if (x && y && x !== y) warnings.push(`${label}不一致：产物里是「${x}」，该实例上是「${y}」`);
      };
      cmp('MR 源分支', adStore.mr.sourceBranch, remote.source_branch);
      cmp('MR 目标分支', adStore.mr.targetBranch, remote.target_branch);
      cmp('标题', adStore.mr.title, remote.title);

      const candidates = await instances.list();
      const actor = me.id || me.username;
      const preview = adoptionPreview(key, adStore, rec, remote, candidates, actor);
      if (b.preview === true) return json(res, 200, { ok: true, preview, warnings });
      if (!preview.canAdopt || b.confirmation !== preview.confirmation) {
        return json(res, 409, { ok: false, code: 'INSTANCE_IDENTITY_UNCONFIRMED',
          error: '请先核对原 MR URL 与候选 URL。无法辨认或预览已变化时保留未归属，不会写入。' });
      }
      const current = await instances.get(rec.id);
      if (!current || !current.enabled || current.baseUrl !== rec.baseUrl || current.rev !== rec.rev) {
        return json(res, 409, { ok: false, code: 'INSTANCE_CHANGED', error: '实例已变化，请重新预览认领' });
      }
      // ④ URL 证明与用户确认均通过后才写归属。

      if (before !== rec.id) {
        const latest = await loadStore(key);
        if (!latest?.mr || adoptionPreview(key, latest, current, remote, candidates, actor).confirmation !== preview.confirmation) {
          return json(res, 409, { code: 'INSTANCE_CHANGED', error: '产物已变化，请重新预览认领' });
        }
        await saveStore(key, { ...latest, mr: { ...latest.mr, instanceId: rec.id } });
      }
      // 审计：谁把哪份产物认领/改绑到了哪个实例（不记任何密钥）
      try {
        if (runlog && typeof runlog.write === 'function') {
          runlog.write({
            kind: 'audit', level: 'info', path: '/api/gitlab/instances/adopt', status: 200,
            actor: actorOf(me),
            res: `认领实例归属：${key} → ${rec.id}（${rec.name || ''}）`
              + (before && before !== rec.id ? `，原归属 ${before}` : '') + (force ? '，force' : '')
          });
        }
      } catch (e) { /* silent-ok: 运行日志写不进去不该让「已经落盘的认领」失败 */ }
      return json(res, 200, {
        ok: true, key,
        instanceId: rec.id, instanceName: rec.name || '',
        previousInstanceId: before, rebind: !!(before && before !== rec.id),
        mr: {
          projectId: String(projectId),
          iid: remote.iid === undefined ? iid : remote.iid,
          title: String(remote.title || ''),
          sourceBranch: String(remote.source_branch || ''),
          targetBranch: String(remote.target_branch || ''),
          webUrl: String(remote.web_url || '')
        },
        warnings
      });
    }

    // ================= Webhook（MR 事件 → 幂等自动评审；merge → 自动归档报告） =================    // v2.6.33（加固 2）：幂等改为「先 await 占位（state:'running'）→ 执行 → done」，
    // 并发到达的同一事件只有一个真正执行（webhookClaim 内含进程内互斥 + 落盘状态双保险）。

    // v2.20（回链）：评审收尾内部回调。webhook 触发的任务跑完/失败时由 server.js 的收尾钩子打到这里，
    // 把那一条「已开始评审」的评论编辑成结论（实现在 webhookReviewDone，见文件下方）。
    if (req.method === 'POST' && pathname === '/api/webhook/gitlab/review-done') {
      const r = await webhookReviewDone({ ...body, originBase: originOf(req) });
      return json(res, r.ok === false && r.publication === 'pending' ? 502 : 200, r);
    }

    // v2.20（回链）：给 GitLab 徽章用的配置模板（用户去 GitLab 点一次「添加徽章」）
    if (req.method === 'GET' && pathname === '/api/gitlab/badge-template') {
      // v2.23：按 instanceId 出模板（缺省按 0/1/多 规则）。
      // ⚠ 兼容取舍：`webhookUrl` 保持「不带查询串的基址」（老前端与 c41 都断言它以
      //   `/api/webhook/gitlab` 结尾）；带实例标识的完整地址另给 `webhookUrlWithInstance` + `gl`，
      //   前端生成器把 gl 作为第一个参数拼上去即可。
      const rtBadge = await resolveGitlabFor(q.get('instanceId') || '');
      if (!rtBadge.ok) return json(res, rtBadge.status, rtBadge.body);
      const inst = rtBadge.instance;
      const ar = (inst && inst.autoReview) || { preset: '', mode: 'single', explain: true, onActions: backlink.DEFAULT_ON_ACTIONS };
      const baseForBadge = (inst && inst.publicBaseUrl)
        || backlink.normalizeBase(config.gitlab && config.gitlab.publicBaseUrl) || originOf(req);
      const t = backlink.badgeTemplate(baseForBadge);
      const baseNoQuery = secrets.webhookUrl(baseForBadge, null, {});
      return json(res, 200, Object.assign({}, t, {
        serviceUrl: (inst && inst.baseUrl) || (config.gitlab && config.gitlab.baseUrl) || '',
        webhookUrl: baseNoQuery,
        instanceId: inst ? inst.id : '',
        gl: inst ? inst.id : '',
        webhookUrlWithInstance: secrets.webhookUrl(baseForBadge, inst ? inst.id : '', {}),
        legacyAllowed: !!(inst && instances && instances.legacyFallbackAllowed(inst.id)),
        autoReview: {
          explain: backlink.onOff(ar.explain, true),
          autoVerify: ar.autoVerify !== false,
          onActions: Array.isArray(ar.onActions) && ar.onActions.length ? ar.onActions : backlink.DEFAULT_ON_ACTIONS,
          preset: ar.preset || '',
          mode: ar.mode || 'single'
        }
      }));
    }

    // v2.22.1：这个组合开没开「用本地 agent 深读」—— 流程图与 agent 深读硬绑定
    //（直连模型只看得到 diff，画不出真实调用链）。组合读不到时返回 false（宁可不画，也不假装画了）。
    // 当前访问来源（用于拼 webhook 地址；反代场景读 x-forwarded-proto/host）
    function originOf(req) {
      const h = (req && req.headers) || {};
      const proto = String(h['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
      const host = String(h['x-forwarded-host'] || h.host || '').split(',')[0].trim();
      return host ? proto + '://' + host : '';
    }

    // 回显用：token 绝不进响应（它是密钥），只回「用鉴权来源」这种非敏感事实
    function webhookConfigSummary(wp) {
      if (!wp || !wp.hasAny && !(wp.skipDirs && wp.skipDirs.length)) return null;
      const out = {};
      if (wp.project) out.project = wp.project;
      if (wp.skipDirs && wp.skipDirs.length) out.skipDirs = wp.skipDirs.slice();
      if (wp.skipNonCode !== null && wp.skipNonCode !== undefined) out.skipNonCode = wp.skipNonCode;
      if (wp.autoCritic) out.autoCritic = true;
      if (wp.flowchart) out.flowchart = true;
      if (wp.journey) out.journey = true;
      return Object.keys(out).length ? out : null;
    }

    if (req.method === 'POST' && pathname === '/api/webhook/gitlab') {
      if (!activeActive) return handleWebhook();
      try { return await handleWebhook(); }
      catch (e) { return json(res, 502, { error: e.message }); }
    }
    async function handleWebhook() {
      // ---- v2.23 多实例：入口先解析「这条事件属于哪个实例」并验签（设计 §5.2 W1–W10）----
      // 失败一律直接回 route.status / route.body：
      //   · 认证类（找不到实例 / secret 不对 / 没实例）→ 4xx：GitLab 侧显示「失败」，用户才查得出地址贴错
      //   · 业务忽略（关自动评审 / 非 MR 事件）→ 200 + ignored：GitLab 页面不能变红
      const route = await webhookRoute(req, body);
      if (!route.ok) return json(res, route.status, route.body);
      const client = route.client;
      const instance = route.instance;
      const ev = route.event;
      // 自动评审配置取自本次验签命中的实例。
      const ar = instance.autoReview || {};
      // v2.22.1：Webhook URL 上的「按仓库」配置（跳过目录/跳过文档/自动审稿/流程图/走读旅程）。
      // 解析规则见 app/src/gitlab/webhookParams.js（白名单 + 上限 + 非法当没填）。
      // ⚠ gl（实例标识）虽然也被解析出来，但它**不参与 hasAny**（见 webhookParams 文件头 §6）。
      const wp = route.params || require('../gitlab/webhookParams').parseWebhookParams('');
      // 回链基址：实例 publicBaseUrl → config.gitlab.publicBaseUrl → 请求 origin（§5.4）
      const base = (typeof gitlab.backlinkBase === 'function')
        ? gitlab.backlinkBase(instance, originOf(req))
        : (instance.publicBaseUrl || config.gitlab?.publicBaseUrl || originOf(req));
      // 幂等键带实例段：两个实例的同一 pid!iid 永不互相去重（P0-9）
      const idemOf = (e) => (typeof gitlab.idempotencyKey === 'function'
        ? gitlab.idempotencyKey(e) : `mr-${e.projectId}-${e.iid}-${e.lastCommit || 'na'}`);

      if (!['merge', 'open', 'update', 'reopen'].includes(ev.action)) return json(res, 200, { ok: true, ignored: true });
      // v2.20（回链）：onActions 决定「哪些事件**允许**触发」，不等于「一定触发」。
      // v2.20.3（增量）：update 太吵（改描述、加标签都发），但推代码也发 update ——
      //   只按 action 滤会把「真增量」一起挡掉（用户实测：推了新文件，平台完全不动）。
      //   所以 update 放行，真正的门槛交给下面的「头提交指纹有没有变」。
      if (ev.action !== 'merge' && !backlink.shouldTrigger(ev.action, ar.onActions)) {
        return json(res, 200, { ok: true, ignored: true, reason: `action=${ev.action} 不在 autoReview.onActions 内` });
      }
      const idem = (ev.action === 'merge' ? 'merged-' : '') + idemOf(ev);
      // v2.22.2：带参数（且有实际内容）的事件算「更完整」，遇到同一事件已被一条**无参**的
      // webhook 占掉时可以接管 —— 否则项目上同时挂着两条时，用户配的参数永远不生效。
      // ⚠ 这里绝不能把 gl 算进 hasAny（否则每条事件都「更完整」→ 已完成的记录被接管 → 同一事件重跑）。
      const rich = ev.action !== 'merge' && !!wp.hasAny;
      const claim = await webhookClaim(idem, ev.action === 'merge' ? undefined : {
        rich,
        summary: require('../gitlab/webhookParams').summaryOf(wp)
      });
      // 事件已经受理。发布失败由回写入口按 digest 补发。
      if (claim.dup) return json(res, 200, { ok: true, deduplicated: true });

      const finishEvent = row => activeActive ? pgClaims.complete(deps.meta, claim.ticket, row) : metaRepoPut('webhookSeen', row);
      const clearEvent = async (strict, published) => {
        if (activeActive) {
          const jobId = await pgClaims.release(deps.meta, claim.ticket, published?.publication === 'done');
          if (jobId) await settleReviewRound(await queue.get(jobId));
          return;
        }
        return strict ? deps.meta.delete('webhookSeen', idem) : metaRepoDelete('webhookSeen', idem);
      };
      const beforeWrite = activeActive && (pending => pgClaims.publishing(deps.meta, claim.ticket, pending));
      const publishEvent = (mr, key, body) => publication.publish(instance.id, mr, key, body, { beforeWrite });

      // 令牌失效的统一处置（F5）：①实例状态点变红 ②MR 评论写明原因 ③502 INSTANCE_TOKEN_INVALID
      const tokenInvalid = async (key, mr, errMsg) => {
        try {
          if (instances && typeof instances.setStatus === 'function') {
            await instances.setStatus(instance.id, 'token_invalid', String(errMsg || '').slice(0, 200));
          }
        } catch (e) { /* silent-ok: 状态点写不进去不该影响错误返回 */ }
        try {
          if (key && mr) {
            await publishEvent(mr, key, backlink.noteBody({
              kind: 'failed', base, key,
              reason: '本次未完成评审：该 GitLab 实例的访问令牌无效或权限不足。请在「GitLab 集成」面板更新访问令牌后重新推送代码。'
            }));
          }
        } catch (e) { /* silent-ok: 评论写不进去也要如实返回 502（用户至少能在 GitLab 的 webhook 日志里看到） */ }
      };
      // 组合不可用的统一处置（F3/F4）：**不静默降级成默认组合**，写清原因并释放未入队占位
      const presetUnusable = async (key, mr, why, code) => {
        let diagnostic;
        try {
          if (key && mr) {
            const failBody = backlink.noteBody({ kind: 'failed', base, key, reason: why });
            // 评论 + 描述顶部都写清原因（用户可能先看描述区；只写一处等于半途而废）
            diagnostic = await publishEvent(mr, key, failBody);
          }
        } catch (e) { if (activeActive) throw e; /* silent-ok: 评论写不进去不影响「没跑」这个事实 */ }
        await clearEvent(true, diagnostic);
        return json(res, 409, { ok: false, code: code || 'INSTANCE_PRESET_UNUSABLE', instanceId: instance.id,
          presetId: ar.preset, error: why + ' 也可清空绑定后按模式跑。修复后请重新投递本事件。' });
      };

      // ---- M6：MR 合并 → 自动归档评审报告（快照留痕，与手动「归档报告」同一入口） ----
      if (ev.action === 'merge') {
        try {
          const { mr, diffText } = await client.getMRDiff(ev.projectId, ev.iid);
          mr.instanceId = instance.id;
          // 身份串的 pid/iid 以**事件**为准（/changes 万一缺字段也不会算出坏串）
          const repoId = mrRepoIdOf(instance.id,
            mr.projectId === undefined || mr.projectId === '' ? ev.projectId : mr.projectId,
            mr.iid === undefined || mr.iid === '' ? ev.iid : mr.iid);
          const key = storeKey(repoId, mr.targetBranch, mr.sourceBranch);
          const store = await loadStore(key);
          if (store) {
            store.mr = Object.assign({}, store.mr, mr, { instanceId: instance.id });
            const options = { key, appTitle, createdBy: 'gitlab-webhook', archivedBy: 'merge' };
            const entry = activeActive ? await pgClaims.archive(deps.meta, claim.ticket, () => archive.prepareEntry(store, options))
              : await archive.archive(store, options);
            if (!activeActive) await finishEvent({ id: idem, at: new Date().toISOString(), key, archivedReport: entry.id, state: 'done' });
            return json(res, 200, { ok: true, merged: true, archivedReport: entry.id, verdict: entry.verdict });
          }
          await finishEvent({ id: idem, at: new Date().toISOString(), state: 'done' });
          return json(res, 200, { ok: true, merged: true, archived: false, note: '无评审产物，跳过归档' });
        } catch (e) {
          await clearEvent(false);   // 失败清占位：同一事件重发时可重试
          return json(res, 502, { error: e.message });
        } finally {
          webhookRelease(idem);
        }
      }
      try {
        const { mr, diffText } = await client.getMRDiff(ev.projectId, ev.iid);
        // 实例身份由解析结果注入：产物落盘后，「回写评论用哪套令牌」只认 store.mr.instanceId
        mr.instanceId = instance.id;
        Object.assign(mr, identity.displayInstance(instance));
        const repoId = mrRepoIdOf(instance.id,
          mr.projectId === undefined || mr.projectId === '' ? ev.projectId : mr.projectId,
          mr.iid === undefined || mr.iid === '' ? ev.iid : mr.iid);
        const key = storeKey(repoId, mr.targetBranch, mr.sourceBranch);
        // v2.27（任务状态管理规范 2.3 / 3.4）：原始 diff 为空 = completed_no_changes，
        // 评论写「本次没有可评审的代码改动」。之前这里什么都不写，评论会永远停在上一轮的话术里。
        if (!diffText.trim()) {
          const concl = ts.conclusionText(ts.STATE.COMPLETED_NO_CHANGES);
          let published = { publication: 'pending' };
          try {
            const emptyBody = backlink.noteBody({ state: ts.STATE.COMPLETED_NO_CHANGES, conclusion: concl, base, key, mr });
            published = await publishEvent(mr, key, emptyBody);
          } catch (e) { if (activeActive) throw e; /* silent-ok: 评论写不进去不影响「没有改动」这个事实 */ }
          await finishEvent({
            ...publicationView(published), id: idem, rich, at: new Date().toISOString(), state: 'done', key,
            taskState: ts.STATE.COMPLETED_NO_CHANGES, conclusion: concl
          });
          return json(res, 200, { ...publicationView(published), ok: true, empty: true, key, taskState: ts.STATE.COMPLETED_NO_CHANGES, conclusion: concl });
        }
        const files = decorateHunks(parseUnifiedDiff(diffText));
        let store = await loadStore(key) || { repo: repoId, base: mr.targetBranch, target: mr.sourceBranch, hunks: {}, contexts: {}, threads: {}, md: '', meta: null };

        // ---- v2.27（任务状态管理规范 2.3 / 铁律 6）：**先过滤，再用过滤后的集合判定待处理** ----
        // 之前是拿全量 diff 算缺失（staleInfo(store, files)），再把全量丢给 trigger 让它自己过滤：
        // 于是「只改了 docs/ 下的文档」会被判成「有 N 处新改动要生成」→ 建任务 → trigger 过滤后
        // 发现没东西可做 → 400 → webhook 记失败 → 评论写「评审未能完成」（用户实测踩到）。
        // 现在的顺序固定为：解析 → 应用跳过规则 → **用过滤后的集合**判定。
        const skipBody = {};
        if (Array.isArray(wp.skipDirs) && wp.skipDirs.length) skipBody.skipDirs = wp.skipDirs;
        if (typeof wp.skipNonCode === 'boolean') skipBody.skipNonCode = wp.skipNonCode;
        const skip = resolveSkip(skipBody);
        const fr = filterFiles(files, skip);
        const filesKept = fr.files;
        // 当前目标版本（来源比对基准）：GitLab 的 /changes 里 mr.sha 或 diff_refs.head_sha
        const headSha = String(mr.lastCommit || '');
        const keptIds = filesKept.reduce((acc, f) => acc.concat((f.hunks || []).map(h => h.id)), []);
        const scopeV = ts.scopeVerdict({
          rawFiles: files, keptFiles: filesKept, skipped: fr.skipped,
          skipDirs: skip.skipDirs, skipNonCode: skip.skipNonCode
        });
        // 过滤后为空 / 原始 diff 为空 → **不建任务**（铁律 7）：状态与结论按规范写，绝不写失败。
        if (scopeV.kind !== 'kept') {
          let published = { publication: 'pending' };
          try {
            const noteB = backlink.noteBody({
              state: scopeV.state, conclusion: scopeV.conclusion, base, key, mr,
              detail: scopeV.configSuspicion ? '如确认这些改动应当评审，请在 webhook URL 上调整 skipDirs / skipNonCode 参数' : ''
            });
            published = await publishEvent(mr, key, noteB);
          } catch (e) { if (activeActive) throw e; /* silent-ok: 评论写不进去不影响「没有需要评审的改动」这个事实 */ }
          await finishEvent({
            ...publicationView(published), id: idem, rich, at: new Date().toISOString(), state: 'done', key,
            taskState: scopeV.state, conclusion: scopeV.conclusion,
            skipped: fr.skipped.map(s => s.path).slice(0, 200)
          });
          return json(res, 200, { ...publicationView(published),
            ok: true, key, jobs: [], taskState: scopeV.state, conclusion: scopeV.conclusion,
            skipped: fr.skipped.length, configSuspicion: !!scopeV.configSuspicion,
            ...(webhookConfigSummary(wp) ? { config: webhookConfigSummary(wp), summary: require('../gitlab/webhookParams').summaryOf(wp) } : {})
          });
        }

        // ---- 触发前的组合守卫（T07 §5）----
        // 口径变更（用户拍板）：实例的组合**只能用团队组合**。这里三道都可能拒绝执行，
        // 但**绝不静默降级成默认组合**（用户会以为跑的是自己配的组合）。
        const presetRef = String(ar.preset || '').trim();
        const ps = await presetStateOf(presetRef);
        if (presetRef) {
          const problem = await presetProblemOf(instance, presetRef, ps);
          // T16（历史遗留 personal 组合的可见降级）：**不入队任何任务、不回落 mode**，
          // 写清原因并释放未入队占位。为什么不能「退回按 mode 跑」：用户配了组合就是要那个组合的评审质量，
          // 悄悄换一套跑等于给他一份他不知道来源的结论（PRD P0-6 / 口径变更都明令禁止）。
          if (problem === 'unknown') return await presetUnusable(key, mr, '无法读取团队组合或校验工具引用，请检查组合配置。');
          if (problem === 'personal') {
            return await presetUnusable(key, mr,
              '本次未按预期评审：实例配置的组合是个人组合，团队模式下不可用。' +
              '请到「评审组合」把该组合改为团队可见，或在「GitLab 集成」面板给这个实例另选一个团队组合。',
              'INSTANCE_PRESET_NOT_TEAM');
          }
          if (problem === 'missing') {
            return await presetUnusable(key, mr,
              `本次未按预期评审：评审组合「${presetRef}」已失效（组合不存在）。` +
              '请在「GitLab 集成」面板把该实例的组合换成可用的团队组合。',
              'INSTANCE_PRESET_UNUSABLE');
          }
          if (problem === 'stale') {
            const miss = (ps.missing || []).map(m => (m.label || m.id)).join('、');
            return await presetUnusable(key, mr,
              `本次未按预期评审：评审组合「${ps.name || presetRef}」已失效（缺少：${miss || '模型或 agent 已删除'}）。` +
              '请在「GitLab 集成」面板把该实例的组合换成可用的团队组合。',
              'INSTANCE_PRESET_UNUSABLE');
          }
        }

        // ---- v2.20.3：增量判定（复用页面上已有的 staleInfo，不另造逻辑） ----
        // 三件事一次算出来：
        //   · changed   —— diff 指纹变没变（改描述 → 指纹不变 → 不跑，零成本）
        //   · missing   —— 新出现的改动（要补说明的正是这几处）
        //   · orphan    —— 已消失的改动（产物里的孤儿说明要清掉）
        // 判「变了」用指纹而不是 lastCommit：GitLab 的 update 事件在改描述时 lastCommit 也不变，
        // 但更稳的判据还是 diff 内容本身（force push / 等价改写都能覆盖）。
        // v2.27（铁律 6）：增量判定用**过滤后**的集合 —— 被跳过的文件既不参与「缺什么」，
        // 也不参与「覆盖了几处」，否则「只改文档」会永远判成「有改动没生成」。
        let stale = staleInfo(store, filesKept);
        const isIncremental = stale.hasMeta;
        store.mr = mr;

        // ---- v2.26（T3，优先级最高）：先认领「只是搬了家」的改动，再做任何清理 ----
        // 事故：hunkId 含 hunk 头行号 → 文件开头插 5 行，同文件后面每处改动都换 id，旧 id 变 orphan，
        // 下面的清理会把说明 / 追问 / 评论 / 发现一起删掉（用户数据，只在「推新提交」这条路上丢）。
        // 修法：清理前按「文件路径 + 变更行内容」的位置无关指纹重新配对：内容没变 = 搬家（数据迁到新 id）。
        // ⚠ 顺序不能动：必须在重建 store.contexts 之前（老改动的内容与文件名只存在老 contexts 里）。
        const reloc = { moved: [], removed: [], conflicts: [], kept: [] };
        const oldFlowcharts = [];
        if (isIncremental && stale.orphanCount) {
          const existing = new Set(Object.keys(store.flowcharts || {}));
          const r = relocateOrphans(store, files);
          reloc.moved = r.moved; reloc.removed = r.removed; reloc.conflicts = r.conflicts; reloc.kept = r.kept || [];
          oldFlowcharts.push(...await copyMovedFlowcharts(key, r.moved, existing));
          if (r.conflicts.length && runlog && typeof runlog.write === 'function') {
            try {
              runlog.write({ kind: 'api', level: 'warn', path: '/api/webhook/gitlab', status: 200, actor: 'gitlab-webhook',
                res: `行号迁移时新锚点已有数据，保留新的丢弃老的：${r.conflicts.slice(0, 10).join('、')}` });
            } catch (e) { /* silent-ok: 日志失败不影响评审 */ }
          }
          // 迁移改变了「覆盖了几处」，必须重算，否则会把刚认领回来的当成 missing 再跑一遍
          stale = staleInfo(store, filesKept);
        }
        store.stats = { files: files.length, hunks: files.reduce((s, f) => s + f.hunks.length, 0), covered: stale.covered, at: new Date().toISOString() };
        store.diffSnapshot = mrDiffSnapshot(files, mr);
        if (reloc.moved.length) store.stats.relocated = reloc.moved.length;
        // contexts 按当前 diff 重建（认领迁移已在上一步做完，这里只放「本轮真存在」的锚点）
        store.contexts = {};
        for (const f of files) for (const h of f.hunks) store.contexts[h.id] = { file: f.path, header: normalizeHeader(h.header), diffText: h.diffText, truncated: h.truncated || 0, lines: (h.lines || []).length };

        // 已有产物，但「没有新出现的改动」→ 这次 update 只是改描述/标签，什么都不做。
        // 为什么不用 stale.changed 单独判：changed 要求**两边都有指纹**（历史产物没指纹时为 false），
        // 光看它会漏掉「老产物 + 后来推了新改动」这种常见情况。真正的语义是 missing 为空：
        //   · 改描述   → 当前 diff 与上次生成时一致 → missing=[] → 跳过
        //   · 推了代码 → 新改动没有对应说明 → missing 非空 → 增量
        // missing 的判据是「当前每个 hunk 在 store.hunks 里有没有说明」，这才是用户关心的「有没有东西要生成」。
        if (isIncremental && stale.missingCount === 0 && stale.orphanCount === 0) {
          await saveStore(key, store);          // 只更新 mr 元信息（标题可能变了），不动说明
          await deleteOldFlowcharts(key, oldFlowcharts);
          // v2.20.9：「不重跑」不等于「评论不用管」—— 评论可能停在「进行中/已开始」，
          // 而那两个任务其实早就跑完了（实测：评论卡在「第 5/5 个文件」）。
          // v2.27（规范 4.1 A6「保持原状态」/ 3.3）：刷新时**按状态机判定**，不再无条件写「已完成」。
          // 指纹未变 = 该重建的锚点是空集；剩下要看的就是「产物是否适用于当前版本」与「有没有任务在跑」。
          let stateUnchanged = ts.STATE.IDLE;
          let conclusionUnchanged = ts.conclusionText(stateUnchanged);
          try {
            const activeU = [];
            try {
              if (typeof queue.listByKey === 'function') {
                for (const j of (await queue.listByKey(key, { activeOnly: true })) || []) activeU.push(ts.stateFromTask(j));
              }
            } catch (e) { /* silent-ok: 列任务失败按「没有在跑的」处理（下面仍按产物判定） */ }
            const storeU = ensureStoreShape(store);
            // 走到这里的前提是「过滤后一处都没变」（missing/orphan 都为 0）：那当前版本的每一处
            // 改动都与产物内容一致 —— 按规范 2.1 ⑤「内容指纹存在且一致」就是来源可证，
            // 不能因为「产物是上一次提交生成的」就判成来源不明（那会让每次改描述都显示「正在评审」）。
            const expU = ts.sideFacts({ kind: 'explain', hunkIds: keptIds, store: storeU, currentHeadSha: headSha, rebuildIds: [], migratable: keptIds });
            const insU = ts.sideFacts({ kind: 'check', hunkIds: keptIds, store: storeU, currentHeadSha: headSha, rebuildIds: [], migratable: keptIds });
            const vU = ts.judge({
              targetHeadSha: headSha, scopeEvaluated: true,
              rawHunkCount: files.reduce((n, f) => n + (f.hunks || []).length, 0),
              keptHunkIds: keptIds, skippedCount: fr.skipped.length,
              explanation: { facts: expU, taskStates: activeU },
              inspection: { facts: insU, taskStates: activeU },
              activeStates: activeU, failedCount: 0, targetAdvanced: false, commentOk: true
            });
            // 「保持原状态」的另一半：状态机判出来仍是 queued（有产物来源不明等）时，
            // 说明上一轮并未真正完成，此时不能借「指纹未变」把它写成已完成。
            if (vU.state === ts.STATE.COMPLETED || vU.state === ts.STATE.COMPLETED_WITH_SKIPS) {
              stateUnchanged = vU.state;
              conclusionUnchanged = ts.conclusionText(vU.state, { skippedCount: fr.skipped.length });
            } else if (ts.ACTIVE_STATES.includes(vU.state)) {
              stateUnchanged = vU.state;
              conclusionUnchanged = ts.conclusionText(vU.state);
            } else {
              stateUnchanged = vU.state;
              conclusionUnchanged = ts.conclusionText(vU.state, { skippedCount: fr.skipped.length });
            }
          } catch (e) { /* silent-ok: 判定失败时退回「已完成」以外的最保守结论 */ }
          let published = { publication: 'pending' };
          try {
            const fs4 = findingsSummary(ensureStoreShape(store));
            const prog4 = await taskProgressOf(key);
            // v2.21.0：描述区块也要一起刷新（否则第一次之后的同步永远不写描述）
            const body4 = backlink.noteBody({
              state: stateUnchanged, conclusion: conclusionUnchanged, base, key, mr,
              findings: fs4 && fs4.total ? fs4 : null, progress: prog4,
              detail: [fr.skipped.length ? ts.skippedNote(fr.skipped, skip) : '', '本次提交未改动代码内容（diff 指纹未变），未重跑评审'].filter(Boolean).join('；')
            });
            published = await publishEvent(mr, key, body4);
          } catch (e) { if (activeActive) throw e; /* silent-ok: 评论/描述刷新失败不影响「没变化」的结论 */ }
          await finishEvent({
            ...publicationView(published), id: idem, rich, at: new Date().toISOString(), key, state: 'done',
            taskState: stateUnchanged,
            note: 'diff 指纹未变（仅描述/标签变化），不重跑'
          });
          return json(res, 200, { ...publicationView(published), ok: true, unchanged: true, key, reason: 'diff 指纹未变', taskState: stateUnchanged, conclusion: conclusionUnchanged });
        }
        // 已消失的改动：把它们的说明从产物里剪掉（与 /api/diff 剪枝同口径），否则界面会留着幽灵说明。
        // v2.26（保守口径）：只删**确实消失**的那些（reloc.removed）。凡是「有重叠但对不上」的
        // （reloc.kept，代码被改写）一律保留数据 —— 宁可留一条过时条目，也不静默删用户的评论与发现。
        const deadOrphanIds = isIncremental ? reloc.removed.slice() : stale.orphan.slice();
        if (deadOrphanIds.length) {
          for (const id of deadOrphanIds) {
            delete store.hunks[id];
            delete store.contexts[id];
            delete store.threads[id];
            if (store.findings) delete store.findings[id];
            if (store.comments) delete store.comments[id];
            if (store.flowcharts?.[id]) {
              oldFlowcharts.push(id);
              delete store.flowcharts[id];
            }
          }
        }
        await saveStore(key, store);
        await deleteOldFlowcharts(key, oldFlowcharts);

        // 增量时「明确变化」的改动（没有对应说明的这几处）。空数组 = 没有新改动。
        const missingIds = (isIncremental && stale.missingCount) ? stale.missing.slice() : null;

        // ---- 做什么：说明 + 检查（用户诉求「创建 MR 时自动生成 AI 说明 + 运行 AI 检查」） ----
        // 用 trigger 而不是直插队列：组合（preset）展开、失效校验、MR 拉源码、runConfig 快照
        // 都已经在那里做完了，webhook 不该长出第二套。两者都失败才不建评论（避免留一条空承诺）。
        const wantExplain = backlink.onOff(ar.explain, true);

        // 评论要「先发一条、完成后编辑成结论」：这里先占住 noteId，拿不到就照常评审（链接仍可用）
        // 评论改到「入队之后」再发（v2.20.8）：这样能带上 jobId，
        // 深链点进去直接定位到这次任务，而不是只打开这份评审。
        let noteId = null;

        // ---- v2.27（规范第一章 / 铁律 1、4、5）：抢占式调度 ----
        // 规范 1.1 的原话：新提交到达时**旧任务必须停止**，立即以最新 diff 开始新任务。
        // 之前的实现是「同 key 有任务在跑就跳过、不入队」——正好是规范明令禁止的那种做法。
        // 这里把决策交给 core/taskstate.preemptDecision（纯函数，可单测），执行部分只做三件事：
        //   发取消 → 等它退出（默认 6 秒）→ 超时标 abandoned 并放行新任务。
        const preemptedIds = [];
        const abandonedIds = [];
        const activeJobRows = async () => {
          const byId = new Map();
          try {
            if (mrIdentity && typeof queue.listActiveOfMr === 'function') {
              for (const id of await queue.listActiveOfMr(mrIdentity)) {
                const j = await queue.get(id);
                if (j) byId.set(j.id, j);
              }
            }
          } catch (e) { /* silent-ok: 按 MR 身份列失败时下面还有按 key 的一次机会 */ }
          try {
            if (typeof queue.listByKey === 'function') {
              for (const j of (await queue.listByKey(key, { activeOnly: true })) || []) if (j) byId.set(j.id, j);
            }
          } catch (e) { /* silent-ok: 列任务失败按「没有在跑的」处理，会让新任务照常启动 */ }
          return [...byId.values()].map(j => ({
            id: j.id, type: j.type, status: j.status, canceled: !!j.canceled,
            historyRound: j.payload?.historyRound,
            headSha: String((j.payload && (j.payload.headSha || j.payload.inputHeadSha)) || '')
          }));
        };
        // 停止等待上限：规范 1.4「默认 6 秒，可配」。配置项 gitlab.autoReview.preemptWaitMs ——
        // 大 MR 的取消检查点可能落在一次长调用之后，6 秒不够时用户可以调；测试用它把等待压到毫秒级。
        const preemptWaitMs = (() => {
          const n = Number(config && config.gitlab && config.gitlab.autoReview && config.gitlab.autoReview.preemptWaitMs);
          return Number.isFinite(n) && n > 0 ? n : ts.DEFAULT_PREEMPT_WAIT_MS;
        })();
        // 一次算清两类任务的抢占决策，**旧任务只停一次**。
        // 逐个类型分别停会把等待时间翻倍（说明等 6 秒 + 检查再等 6 秒），直接撞上 GitLab
        // 的 10 秒 webhook 超时 —— GitLab 侧显示 internal error、MR 上什么都没发生（实测）。
        let preemptJoin = { generate: false, findings: false };
        const preemptPass = async () => {
          const actives = await activeJobRows();
          const dg = ts.preemptDecision({ activeJobs: actives, type: 'generate', targetHeadSha: headSha });
          const df = ts.preemptDecision({ activeJobs: actives, type: 'findings', targetHeadSha: headSha });
          preemptJoin = { generate: dg.action === 'join', findings: df.action === 'join' };
          const joined = actives.find(j => preemptJoin[j.type] && j.headSha === headSha && j.historyRound);
          if (joined) webhookCtx.historyRound = joined.historyRound;
          const stop = [...dg.stop, ...df.stop];
          const byId = new Map();
          for (const st of stop) if (!byId.has(st.id)) byId.set(st.id, st);
          if (!byId.size) return;
          // 规范 1.3：**必须等旧任务真的退出**再建新任务 —— 取消是协作式的（在文件/处的边界
          // 检查取消标记），不等它退出就建新的，会短暂出现两个任务同时往同一份产物里写。
          let r = { exited: [], timedOut: [] };
          try { r = await cancelAndWaitMany([...byId.keys()], preemptWaitMs); }
          catch (e) {
            // 不能静默吞：抢占失败意味着旧任务可能还在跑。按「全部超时未退出」处理
            // （下面会逐个标 abandoned 并放行新任务，runId 隔离保证旧 run 的迟到写入被丢弃），
            // 同时记一条日志，避免事后无从判断这次抢占到底成功了没有。
            r = { exited: [], timedOut: [...byId.keys()] };
            console.error('[argus][preempt-failed] 等待旧任务退出时出错，按超时处理：' + String((e && e.message) || e).slice(0, 200));
          }
          for (const id of r.exited) preemptedIds.push({ id, type: (byId.get(id) || {}).type || '', why: (byId.get(id) || {}).why || '' });
          for (const id of r.timedOut) {
            // 规范 1.4 / C4：停止超时 → 标记 abandoned，新任务照常启动；
            // 旧 run 的迟到写入由 runId 隔离（5.2）在落盘处丢弃，所以这里可以放心放行。
            try {
              if (typeof queue.abandon === 'function') await queue.abandon(id, '停止超时未退出，已由新一轮提交取代');
              else await queue.cancel(id);
            } catch (e) { /* silent-ok: 放弃旧任务失败不阻断新任务（写入隔离仍会拦住迟到写入） */ }
            abandonedIds.push({ id, type: (byId.get(id) || {}).type || '', why: (byId.get(id) || {}).why || '' });
          }
        };

        const jobs = [];
        const failures = [];
        const notes = [];
        // trigger 若回报「过滤后为空」（noTask），把它的范围结论存这里，收尾时按它写评论
        let scopeNoTask = null;
        const webhookCtx = { user: null, webhookEvent: idem, webhookClaim: claim.ticket, historyRound: ts.makeRunId('review'), via: 'webhook', allowRepo: () => true };
        // mr 必须带实例标识（trigger 侧也断言一次；漏了就会算到旧 key 上串台）
        const mrRef = { projectId: mr.projectId, iid: mr.iid, instanceId: instance.id };
        // 稳定的 MR 身份（key 会因分支名/检出路径漂移，去重与抢占都靠它）
        const mrIdentity = identity.mrIdentityOf(Object.assign({}, mrRef));
        const common = { mr: mrRef, confirmCost: true, via: 'webhook' };
        // v2.27（规范 5.1）：把本次目标版本一起下发 —— 任务快照的 inputHeadSha 由此而来，
        // 产物（sourceHeadSha）与调度（抢占判定）都以它为基准。
        common.headSha = headSha;
        // 人工与 webhook 同时到达时只建一个任务（A8）：两边都用同一个幂等键占位，
        // 后到的那个在 webhookClaim 处就被 deduplicated 挡掉了。
        if (presetRef) common.preset = presetRef;
        else if (ar.mode === 'parallel') common.mode = 'parallel';
        // v2.22.1：把 URL 参数带进 trigger —— **只在用户真的写了才带**，
        // 不写就完全不下发（trigger 的 resolveSkip 会回落全局默认，那条默认现在是空的，
        // 但「不写就不带」能保证老 URL 的请求体形状一个字都不变）。
        const wpNotes = [];
        if (wp.skipDirs && wp.skipDirs.length) common.skipDirs = wp.skipDirs.slice();
        if (wp.skipNonCode === true) common.skipNonCode = true;
        if (wp.skipNonCode === false) common.skipNonCode = false;
        if (wp.autoCritic === true) common.autoCritic = true;
        if (wp.flowchart === true) common.flowchart = true;
        if (wp.journey === true) common.journey = true;
        if (wp.notes && wp.notes.length) wpNotes.push(...wp.notes);
        // 流程图有硬前置：没有本地 agent 深读就画不出真实调用链。
        // 这时**不能静默吞掉**（用户以为开了），要在结果里写明原因（验收 W5）。
        // v2.22.8：判据与引擎/界面统一为「组合里有本地 agent」，不再额外要求 viaAgent ——
        // viaAgent 只是生成方式开关，组合里同时有模型时会走逐处择优，agent 照样在跑；
        // 旧判据会把这种情况误判成「没开深读」，用户明明按界面开了流程图却一张都拿不到。
        if (common.flowchart && !ps.preset?.agents?.length) {
          wpNotes.push('流程图未生成：评审组合里没有本地 agent（或未指定组合），无法深读仓库画调用链');
          delete common.flowchart;
        }

        // 工具池为空（没配模型 / 没装配组合）时，trigger 会在「拉源码」以外的环节就拒掉，
        // 而 MR diff 我们手上已经有了 —— 这种情况直接按最朴素的方式入队检查（v2.19 之前的行为），
        // 不让「没配组合」演变成「webhook 完全不工作」。
        // v2.27：增量规划提到分支外声明 —— 收尾的完成判定要读它（否则「本次没建任务」那一段
        // 算不出「还有哪几处该重建」，只能退化成猜「已完成」）。
        let incPlan = null;
        // 「两侧本轮是否还有活要干」：也提到外层 —— 收尾的完成判定要用，
        // 而它们原本是 else 分支里的 const（poolEmpty 路径下引用会 ReferenceError，实测踩到）。
        let nothingToExplain = false;
        let nothingToCheck = false;
        const poolEmpty = (() => {
          try {
            const ms = (llm && typeof llm.modelToolEntries === 'function') ? llm.modelToolEntries() : [];
            const as = (agent && typeof agent.agentToolEntries === 'function') ? agent.agentToolEntries() : [];
            return ((ms || []).length + (as || []).length) === 0;
          } catch (e) { return true; }
        })();

        const autoVerify = ar.autoVerify !== false;
        if (poolEmpty && !presetRef) {
          // v2.27（规范 5.1/5.2）：这条路径不经过 trigger，快照与「当前有效 run」要在这里补上，
          // 否则它写出的产物没有来源标识（事后一律算「来源不明」）、也无法被抢占隔离。
          const runId = ts.makeRunId('whf');
          const job = await queue.enqueue('findings', {
            repo: null, base: mr.targetBranch, target: mr.sourceBranch, key,
            paths: null, hunkIds: keptIds.slice(), useKb: false, mode: (ar.mode === 'parallel' ? 'parallel' : 'single'),
            diffText, mr, autoVerify, remaining: null, via: 'webhook',
            historyRound: webhookCtx.historyRound, webhookEvent: idem, jobOwner: 'gitlab-webhook',
            runId, headSha, inputHunkIds: keptIds.slice(), triggerSource: 'webhook'
          }, `webhook 自动评审：MR !${mr.iid}`, claim.ticket);
          try {
            store.historyStartedAt = job.createdAt;
            store.meta = Object.assign({}, store.meta || {}, {
              runConfig: { kind: 'findings', historyRound: webhookCtx.historyRound, at: job.createdAt, via: 'webhook', mode: job.payload?.mode || (ar.mode === 'parallel' ? 'parallel' : 'single') },
              currentRuns: Object.assign({}, (store.meta && store.meta.currentRuns) || {}, { findings: runId }),
              headSha: headSha || ((store.meta && store.meta.headSha) || ''),
              runSnapshot: { runId, inputHeadSha: headSha, inputHunkIds: keptIds.slice(), triggerSource: 'webhook', kind: 'findings', jobId: job.id }
            });
            await saveStore(key, store);
          } catch (e) { /* silent-ok: 记账失败不影响评审（产物仍会带 sourceHeadSha） */ }
          stampOwner(job.id, 'gitlab-webhook');
          jobs.push({ type: 'findings', id: job.id, key });
        } else {
          // ---- v2.26：分集重跑（确定性影响集，零 LLM）----
          // 用户口径：明确变化的 diff 全量重新生成说明和检查；未变动的 diff 过一遍「有没有被影响」，
          // 有影响就重跑（保守：怀疑有影响就重跑）。影响集由 trigger.planIncremental 用
          // 「符号提取 + 仓库引用扫描」确定性算出来，**不经过模型**（模型没仓库，会误判）。
          //
          // 说明与检查的边界不同（设计文档 §1.3）：
          //   explain = 真实变化（说明只回答「这处 diff 做了什么」）
          //   check   = 真实变化 + 依赖受影响 + 同文件其他 hunk（检查依赖整个仓库语义）
          if (isIncremental) {
            let pr;
            try {
              pr = await trigger.planIncremental({
                mr, key,
                hunkIds: missingIds || [],
                moved: reloc.moved,
                // v2.27（增量影响判定规范 6.1）：把设置里的增量段传下去（含仓库级 repos 覆盖）。
                // 取不到就是 undefined —— trigger 侧会走模块内默认（strategy: cluster），
                // 与「用户没配」的预期一致，不会因为读设置失败让整次评审挂掉。
                impactConfig: (() => {
                  try {
                    const st = llm.loadSettings();
                    return (st && st.incremental) || null;
                  } catch (e) { /* silent-ok: 配置不可读时使用默认增量策略。 */ return null; }
                })()
              });
            } catch (e) {
              pr = { ok: false, error: String(e?.message || e) };
            }
            if (pr?.ok && Array.isArray(pr.plan?.explain) && Array.isArray(pr.plan?.check) && !pr.plan.error) {
              const kept = new Set(keptIds);
              incPlan = { ...pr.plan,
                explain: wantExplain ? pr.plan.explain.filter(id => kept.has(id)) : [],
                check: pr.plan.check.filter(id => kept.has(id))
              };
            } else {
              // 规划不出来（本地仓库不可用等）→ **保守全量重跑**，绝不悄悄只跑一部分：
              // 少跑一段 = 用户拿着过期结论以为覆盖到了，比多跑几处严重。
              const reason = String(pr?.error || pr?.plan?.error || '规划失败');
              incPlan = {
                mode: 'incremental', changed: (missingIds || []).slice(),
                explain: wantExplain ? keptIds.slice() : [], check: keptIds.slice(), migrated: reloc.moved, symbols: [], reasons: {},
                inconclusive: true, error: reason, reason, scan: null
              };
            }
            incPlan.summary = require('../engine/impact').summarize(incPlan);
            // 规划结果记账：产物里也留一份（事后排查「为什么这次多跑了几处」只看产物就够）
            store.stats = Object.assign({}, store.stats, { incremental: incPlan });
            // 过时标记（设计文档 §1.4）：影响集里的改动在重跑完成前**不得**显示成「已确认无问题」。
            // 检查侧重新跑完写发现时会清掉这个标记（detector 落盘时带 clearStale）。
            const checkSet = new Set(incPlan.check);
            const previousStale = store.stale || {};
            store.stale = {};
            const previousStates = store.findingStates || {};
            store.findingStates = {};
            for (const f of files) {
              for (const h of f.hunks || []) {
                if (checkSet.has(h.id)) {
                  store.stale[h.id] = {
                    at: new Date().toISOString(),
                    reason: '本次改动可能影响此处，正在重新检查',
                    why: (incPlan.reasons && incPlan.reasons[h.id]) || []
                  };
                  store.findingStates[h.id] = 'pending';          // 尚未重新验证
                } else {
                  // 没进影响集：内容未变、引用扫描也没发现依赖 → 复用旧结论（如实标注复用原因）
                  const previous = previousStates[h.id];
                  if (previousStale[h.id]) {
                    store.stale[h.id] = previousStale[h.id];
                    store.findingStates[h.id] = previous === 'failed' ? 'failed' : 'pending';
                  } else if (['fresh', 'reused-unchanged', 'reused-no-dependency'].includes(previous)) {
                    store.findingStates[h.id] = incPlan.inconclusive ? 'reused-no-dependency' : 'reused-unchanged';
                  } else if (previous) store.findingStates[h.id] = previous;
                }
              }
            }
            try { await saveStore(key, store); } catch (e) { /* silent-ok: 记账失败不影响评审 */ }
            if (incPlan.error) {
              wpNotes.push(incPlan.summary);
            }
            common.incremental = incPlan;
          }
          // 两侧各自的 hunkIds（**绝不能共用一份**：说明只看真实变化，检查要走依赖闭包）。
          // hunkIds 为空数组在 trigger 里等于「全量」，所以只有非空时才下发。
          const explainIds = incPlan ? (incPlan.explain || []) : (missingIds || []);
          const checkIds = incPlan ? (incPlan.check || []) : (missingIds || []);
          nothingToCheck = !!(incPlan && !checkIds.length);
          nothingToExplain = !!(incPlan && !explainIds.length);
          if (nothingToCheck && nothingToExplain) {
            notes.push('本次改动没有影响任何已有说明与检查，无需重新生成');
          }
          // trigger 有几种「ok 但没有 jobId」的正常短路，webhook 必须如实区分：
          //   · { reused: true }        —— 这次 diff 已有说明，跳过（说明侧不重复花钱）
          //   · { activeJob: {...} }    —— 同一份评审已有任务在跑，不叠跑
          // 把这两种当失败会得到「入队失败」这种假错误（实测踩过：说明被复用 + 检查正在跑，
          // 结果 MR 评论被改成「评审未能完成」，而实际上两边都正常）。
          const take = (type, r) => {
            const who = type === 'generate' ? '说明' : '检查';
            if (r && r.ok && r.jobId) { jobs.push({ type, id: r.jobId, key: r.key || key }); return; }
            // v2.27（规范 2.3 / 铁律 7）：过滤后为空 —— 不是失败，不写「未能完成」。
            // 走到这里说明 trigger 的跳过规则比 webhook 更严（例如组合里另有排除项），
            // 按 scopeVerdict 的结论如实记账，绝不能落进下面的 failures。
            if (r && r.ok && r.noTask && r.scope) {
              notes.push(`${who}：${r.scope.conclusion || '本次改动全部在跳过范围，无需评审'}`);
              scopeNoTask = r.scope;
              return;
            }
            if (r && r.ok && r.reused) { notes.push(`${who}：已有结果，本次复用`); return; }
            // 抢占之后仍然「有任务在跑」只有一种可能：那是**同一目标版本**的任务（A8 原子 claim /
            // 同一份 diff 的重复事件）。此时不重复建任务，也不写失败 —— 只推进目标版本。
            if (r && r.ok && r.activeJob) {
              notes.push(`${who}：同一版本的任务已在跑（${r.activeJob.id}），本次不重复建`);
              return;
            }
            failures.push({ type, error: (r && r.error) || '入队失败' });
          };
          const explainBody = Object.assign({ force: true }, common, explainIds.length ? { hunkIds: explainIds.slice() } : {});
          const findingsBody = Object.assign({ force: true, autoVerify }, common, checkIds.length ? { hunkIds: checkIds.slice() } : {});
          // 建任务之前先做一次抢占（规范 1.3：只保留最新目标版本，中间版本不单独执行）
          const willCreate = (wantExplain && !nothingToExplain) || !nothingToCheck;
          if (willCreate) await preemptPass();
          if (wantExplain && !nothingToExplain) {
            if (preemptJoin.generate) { notes.push('说明：同一版本的任务已在跑，本次不重复建'); }
            else take('generate', await trigger.triggerExplain(Object.assign({}, explainBody, { replaceActive: true }), webhookCtx));
          }
          if (!nothingToCheck) {
            if (preemptJoin.findings) { notes.push('检查：同一版本的任务已在跑，本次不重复建'); }
            else take('findings', await trigger.triggerFindings(Object.assign({}, findingsBody, { replaceActive: true }), webhookCtx));
          }
        }
        // 判定失败的标准是「**确实失败了**」（failures 非空），而不是「没有新任务」：
        // 说明被复用、检查已在跑都会得到 0 个新任务，但那是正常结果，不该报错、更不该改评论。
        if (failures.length && !jobs.length) {
          const why = failures.map(f => f.error).join('；').slice(0, 300) || '评审任务没能入队';
          const published = await publishEvent(mr, key, backlink.noteBody({ kind: 'failed', base, key, mr, reason: why }));
          await clearEvent(true, published);
          return json(res, 409, { ...publicationView(published), ok: false, error: why, failures });
        }
        // 有「已在跑/已复用」但没有任何新任务：稍等那一轮跑完会回调收尾，
        // 但若它其实是上一次的遗留（早已 done），就再也不会回调 —— 所以这里主动写一次结论。
        if (!jobs.length) {
          // ---- v2.27（规范 3.3 / 铁律 11、13）：**「本次没建任务」不构成完成条件** ----
          // 之前的实现是：只要本次没建任务，就把评论写成「已完成」。那条路正是规范点名的错法：
          // 「没有创建任务」既可能是「全都已适用于当前版本」，也可能是「还有该处理的改动没产物」
          // 「上一轮的产物来源不明」。所以这里改成按状态机判（第六章），判不出来就写「正在评审」。
          const st = await loadStore(key);
          const store2 = st ? ensureStoreShape(st) : null;
          // 本轮归类要求重建的锚点（增量规划里 explain/check 两侧各自的清单）——
          // 有产物的也必须算缺失（铁律 2、3：内容没变不代表结论仍成立）。
          const rebuildExplain = incPlan?.explain || missingIds || [];
          const rebuildCheck = incPlan?.check || missingIds || [];
          const migratable = (reloc.moved || []).map(m => m.to);
          const expFacts = ts.sideFacts({
            kind: 'explain', hunkIds: keptIds, store: store2, currentHeadSha: headSha,
            rebuildIds: nothingToExplain ? [] : rebuildExplain, migratable
          });
          const insFacts = ts.sideFacts({
            kind: 'check', hunkIds: keptIds, store: store2, currentHeadSha: headSha,
            rebuildIds: nothingToCheck ? [] : rebuildCheck, migratable
          });
          // 当前 key 上还有没有活跃任务（抢占之后本该没有；有就是「正在跑」，不能写完成）
          const stillActive = (await activeJobRows()).map(j => ts.stateFromTask(j));
          const v = ts.judge({
            targetHeadSha: headSha, scopeEvaluated: true,
            rawHunkCount: files.reduce((n, f) => n + (f.hunks || []).length, 0),
            keptHunkIds: keptIds, skippedCount: fr.skipped.length,
            explanation: { facts: expFacts, taskStates: stillActive },
            inspection: { facts: insFacts, taskStates: stillActive },
            activeStates: stillActive, failedCount: 0,
            targetAdvanced: false,
            commentOk: true
          });
          const concl2 = scopeNoTask
            ? String(scopeNoTask.conclusion || '')
            : ts.conclusionText(v.state, { skippedCount: fr.skipped.length, failedCount: 0 });
          let published = { publication: 'pending' };
          try {
            const fs2 = store2 ? findingsSummary(store2) : null;
            // v2.20.8：带上两类任务的真实进度 —— 否则会一直显示「进行中」，
            // 即使它们其实早就 done 了（实测：评论卡在「第 5/5 个文件」不动）。
            const prog = await taskProgressOf(key);
            const detailBits = notes.slice();
            if (fr.skipped.length) detailBits.push(ts.skippedNote(fr.skipped, skip));
            if (abandonedIds.length) detailBits.push(`上一轮任务未能正常退出（${abandonedIds.length} 个），已由最新版本取代`);
            const body2 = backlink.noteBody({
              state: scopeNoTask ? scopeNoTask.state : v.state,
              conclusion: concl2, base, key, mr,
              findings: fs2 && fs2.total ? fs2 : null, progress: prog,
              detail: detailBits.filter(Boolean).join('；')
            });
            published = await publishEvent(mr, key, body2);
            noteId = published.noteId || noteId;
          } catch (e) {
            if (activeActive) throw e;
            // 规范 5.3：执行完成但评论没发出去 → publication=pending（重试发布，不重跑 agent）
            try {
              if (runlog && typeof runlog.write === 'function') {
                runlog.write({ kind: 'api', level: 'warn', path: '/api/webhook/gitlab', status: 200, actor: 'gitlab-webhook', res: '结论评论写入失败（已记录待重试）：' + e.message });
              }
            } catch (e2) { /* silent-ok: 日志失败不影响评审 */ }
          }
          await finishEvent({
            id: idem, rich, at: new Date().toISOString(), key, noteId, base,
            projectId: mr.projectId, iid: mr.iid, state: 'done', notes,
            taskState: scopeNoTask ? scopeNoTask.state : v.state,
            ...publicationView(published),
            preempted: preemptedIds, abandoned: abandonedIds
          });
          return json(res, 200, {
            ok: true, key, jobs: [], noteId, notes,
            taskState: scopeNoTask ? scopeNoTask.state : v.state,
            conclusion: concl2,
            execution: v.execution, ...publicationView(published),
            ...(preemptedIds.length ? { preempted: preemptedIds.map(x => x.id) } : {}),
            ...(abandonedIds.length ? { abandoned: abandonedIds.map(x => x.id) } : {}),
            ...(webhookConfigSummary(wp) ? { config: webhookConfigSummary(wp), summary: require('../gitlab/webhookParams').summaryOf(wp) } : {}),
            ...(wpNotes.length ? { webhookNotes: wpNotes } : {})
          });
        }
        const primary = jobs[jobs.length - 1];
        let startedPublication = { publication: 'pending' };
        for (const j of jobs) stampOwner(j.id, 'gitlab-webhook');
        // v2.20.8：入队后再发评论 —— 能带上 jobId + 各任务的初始状态（排队中）。
        // 本轮成员均持久化终态后，收尾钩子更新原评论。
        try {
          const progress = await (async () => {
            const out = {};
            for (const j of jobs) {
              const job = await queue.get(j.id);
              const tv = backlink.taskView(job);
              if (tv) out[j.type === 'generate' ? 'explain' : 'findings'] = tv;
            }
            return out;
          })();
          // v2.27（规范 3.4）：入队后这条只写「正在评审（当前版本）」——
          // 抢占过就写「检测到新提交，正在切换到最新版本」（preempting），绝不提前写「已完成」。
          const startState = preemptedIds.length ? ts.STATE.PREEMPTING : ts.STATE.RUNNING;
          const startDetail = [
            ...notes,
            ...(fr.skipped.length ? [ts.skippedNote(fr.skipped, skip)] : []),
            ...(preemptedIds.length ? [`已停止基于旧版本的 ${preemptedIds.length} 个任务，按最新提交重新开始`] : []),
            ...(abandonedIds.length ? [`${abandonedIds.length} 个旧任务未能正常退出（已标记为 abandoned），其迟到写入会被丢弃`] : [])
          ].filter(Boolean).join('；');
          const startBody = backlink.noteBody({
            state: startState, conclusion: ts.conclusionText(startState),
            base, key, mr, jobId: primary.id, progress, detail: startDetail
          });
          startedPublication = await publishEvent(mr, key, startBody);
          noteId = startedPublication.noteId || null;
        } catch (e) {
          if (activeActive) throw e;
          // 评论写不进去不影响评审（平台上照常能看结果）
          try {
            if (runlog && typeof runlog.write === 'function') {
              runlog.write({ kind: 'api', level: 'warn', path: '/api/webhook/gitlab', status: 200, actor: 'gitlab-webhook', res: '回链评论写入失败：' + e.message });
            }
          } catch (e2) { /* silent-ok: 日志失败不影响评审 */ }
        }
        // ingest 成功 → 实例状态点回绿（F5 的另一半：令牌修好后不该一直红着）
        try {
          if (instances && typeof instances.setStatus === 'function' && instance.status && instance.status.state !== 'ok') {
            await instances.setStatus(instance.id, 'ok', '');
          }
        } catch (e) { /* silent-ok: 状态点写不进去不影响本次评审 */ }
        await finishEvent({
          id: idem, rich, at: new Date().toISOString(), key: primary.key, jobId: primary.id,
          jobs, noteId, base, projectId: mr.projectId, iid: mr.iid, state: 'done',
          instanceId: instance.id, round: webhookCtx.historyRound, failures, ...publicationView(startedPublication),
          // v2.27（规范 5.1）：这次事件的目标版本与调度动作 —— 事后排查「为什么停了那个任务」只看这里
          headSha, triggerSource: 'webhook',
          taskState: preemptedIds.length ? ts.STATE.PREEMPTING : ts.STATE.RUNNING,
          preempted: preemptedIds, abandoned: abandonedIds,
          inputHunkIds: incPlan ? [...new Set([...incPlan.explain, ...incPlan.check])] : keptIds.slice()
        });
        // A fast handler can finish before the start message and event membership are saved.
        // Recheck the same persisted state after closing registration.
        if (queue.onTerminal) {
          const job = await queue.get(primary.id);
          if (job) Promise.resolve(queue.onTerminal(job)).catch(e => console.error('[gitlab] 发布收尾失败：' + e.message));
        }
        return json(res, 200, {
          ok: true, ...publicationView(startedPublication), jobId: primary.id, key: primary.key, jobs: jobs.map(j => j.type), noteId,
          instanceId: instance.id,
          // 当前版本的状态与调度动作：抢占过就是 preempting，否则 running
          taskState: preemptedIds.length ? ts.STATE.PREEMPTING : ts.STATE.RUNNING,
          headSha,
          ...(preemptedIds.length ? { preempted: preemptedIds.map(x => x.id) } : {}),
          ...(abandonedIds.length ? { abandoned: abandonedIds.map(x => x.id) } : {}),
          // v2.22.1：把「这条 URL 上的规则」如实回显 —— 排查「为什么没跳文档」时第一眼看这里
          ...(webhookConfigSummary(wp) ? { config: webhookConfigSummary(wp), summary: require('../gitlab/webhookParams').summaryOf(wp) } : {}),
          ...(wpNotes.length ? { notes: wpNotes } : (notes.length ? { notes } : {}))
        });
      } catch (e) {
        await clearEvent(false);   // 失败清占位：同一事件重发时可重试
        // 令牌失效（401/403 或「令牌无效」类文案）→ 状态点变红 + 502 专用机器码（F5）
        const msg = String((e && e.message) || '');
        if (e.upstreamStatus === 401 || /HTTP 401|Unauthorized/i.test(msg)) {
          await tokenInvalid(null, null, msg);
          return json(res, 502, { ok: false, code: 'INSTANCE_TOKEN_INVALID', error: `本次未完成评审：该 GitLab 实例的访问令牌无效或已过期（${msg.slice(0, 160)}）。请在「GitLab 集成」面板更新访问令牌后重新推送代码。` });
        }
        if (e.details) return gitlabFailure(res, e);
        return json(res, 502, { error: e.message });
      } finally {
        webhookRelease(idem);
      }
    }

    // ================= 仓库与差异（v1 行为不变） =================
    // ================= v2.4：工作目录浏览 / 建目录（本机服务代劳，跨平台） =================
    if (req.method === 'GET' && pathname === '/api/fs/browse') {
      const { browseDir, dirState } = require('../core/fs');
      const p = q.get('path') || '';
      const r = browseDir(p);
      if (q.get('probe')) r.current = dirState(p ? path.resolve(p) : p);  // 顺带判定输入框里的路径
      return json(res, 200, r);
    }
    if (req.method === 'POST' && pathname === '/api/fs/mkdir') {
      const { ensureDir } = require('../core/fs');
      const target = String(body.path || '').trim();
      if (!target) return json(res, 400, { error: '请填写要创建的目录名' });
      try { return json(res, 200, { ok: true, path: ensureDir(target) }); }
      catch (e) { return json(res, 400, { error: '创建目录失败：' + e.message }); }
    }

    // v2.4：从 git 地址准备仓库；v2.5：workspace 可选 —— 缺省落到站点代码目录（site.codeDir 或 <dataDir>/repos）
    // 目标已存在则拒绝（绝不覆盖本地已有内容）
    if (req.method === 'POST' && pathname === '/api/repo/prepare') {
      const { ensureDir, dirState } = require('../core/fs');
      const { repoNameFromUrl } = require('../core/git');
      const gitUrl = String(body.gitUrl || '').trim();
      const workspace = String(body.workspace || '').trim();
      const branch = String(body.branch || '').trim();
      if (!gitUrl) return json(res, 400, { error: '请填写 git 地址', code: 'NO_GITURL' });

      // v2.5：不传 workspace 时用站点代码目录（配置的是 git 仓库 → 不用再选工作目录）
      const siteCfg = (site && site.get && site.get()) || null;
      const fallbackWs = (siteCfg && siteCfg.codeDir) ||
        path.join(site && site.getDataDir ? site.getDataDir() : siteDefaultDataDir(), 'repos');
      const wsDir = ensureDir(workspace || fallbackWs);
      const name = body.name ? String(body.name).trim() : repoNameFromUrl(gitUrl);
      if (!name) return json(res, 400, { error: '无法从 git 地址推断仓库名，请换一个地址' });
      const target = path.join(wsDir, name);
      const st = dirState(target);

      // 铁律：本地已有该仓库（或该目录非空）→ 不克隆、不覆盖，交给用户决策
      if (st === 'repo' || st === 'nonempty') {
        return json(res, 409, {
          code: 'EXISTS', path: target, isRepo: st === 'repo',
          error: `本地工作目录里已经有「${name}」了（${target}），无需从 git 重新拉取。` +
            '可以「直接打开本地已有的」；如果确实要重新拉取，请更换一个空的工作目录——系统不会覆盖或删除本地已有内容。'
        });
      }
      const job = await queue.enqueue('clone', { jobOwner: me.username, gitUrl, target, branch }, `克隆仓库：${name}`);
      return json(res, 200, { ok: true, jobId: job.id, path: target, name });
    }

    // 本地已有仓库时刷新远端（不改动工作区内容，只读语义的 fetch）
    if (req.method === 'POST' && pathname === '/api/repo/fetch') {
      // MR 逻辑标识不是磁盘路径：先让路再说，别 path.resolve 成假路径去跑 git
      if (isLogicalRepoId(body.repo)) return json(res, 400, { error: MR_NO_LOCAL_REPO_MSG });
      const repo = path.resolve(String(body.repo || ''));
      if (!validateRepo(repo)) return json(res, 400, { error: '不是有效的 git 仓库：' + repo });
      const job = await queue.enqueue('fetch', { jobOwner: me.username, repo }, `拉取远端更新：${path.basename(repo)}`);
      return json(res, 200, { ok: true, jobId: job.id });
    }

    if (req.method === 'POST' && pathname === '/api/repo') {
      if (isLogicalRepoId(body.repo)) return json(res, 400, { error: MR_NO_LOCAL_REPO_MSG });
      const repo = path.resolve(body.repo || '');
      if (!validateRepo(repo)) return json(res, 400, { error: '不是有效的 git 仓库：' + repo });
      if (!repoWhitelisted(repo, me)) return rejectOutsideRepo(res);   // 团队模式：codeDir 之外一律拒绝
      const { current, branches, detail } = listBranches(repo);
      // v2.15.53：一并给出「这个仓库的主分支」，前端 base 默认用它（原来写死 main，
      // 仓库主分支是 master/develop 时会退化成最近活跃分支 —— 而那往往就是要评的 feature）。
      const defaultBranch = detectDefaultBranch(repo, current, branches);
      // v2.9.5：detail 带每个分支的最后提交时间（前端按最近活跃排序展示、可输入筛选）
      return json(res, 200, { repo, current, branches, branchDetail: detail || [], defaultBranch });
    }
    // v2.9.5：仓库目录树（只列目录，git 不跟踪空目录）—— 供「排除目录」勾选，免得手输路径
    if (req.method === 'GET' && pathname === '/api/tree') {
      const repo = q.get('repo') || '';
      const ref = q.get('ref') || 'HEAD';
      // MR 评审没有本地仓库，但「排除目录」选择器仍要能列目录：目录由产物 contexts 里的文件路径推出。
      // （此前这里直接 validateRepo('gitlab-mr:…') → 必 400 + 顺带 spawn 一次注定失败的 git）
      if (isLogicalRepoId(repo)) {
        const hit = await mrStoreLocator.findMrEntry(repo, '', '');
        if (!hit) return json(res, 404, { error: 'MR 产物不存在，请先在「GitLab」里打开该 MR' });
        const files = Object.values(((hit.store && hit.store.contexts) || {}))
          .map(c => String((c && c.file) || '')).filter(Boolean);
        const dirSet = new Set();
        for (const f of files) {
          const parts = f.split('/');
          for (let i = 1; i < parts.length; i++) dirSet.add(parts.slice(0, i).join('/'));
        }
        const dirs = [...dirSet].sort();
        const MAX_DIRS = 4000;
        return json(res, 200, { dirs: dirs.slice(0, MAX_DIRS), total: dirs.length, truncated: dirs.length > MAX_DIRS, mr: true });
      }
      if (!validateRepo(repo)) return json(res, 400, { error: '仓库无效' });
      if (!repoWhitelisted(repo, me)) return rejectOutsideRepo(res);   // 团队模式：白名单之外一律拒绝
      if (!isSafeRef(repo, ref)) return json(res, 400, { error: '分支不存在或 ref 不合法：' + ref });
      try {
        const all = runGit(repo, ['ls-tree', '-r', '-d', '--name-only', ref]).split('\n').filter(Boolean);
        const MAX = 4000;
        return json(res, 200, { dirs: all.slice(0, MAX), total: all.length, truncated: all.length > MAX });
      } catch (e) { return json(res, 400, { error: '读取目录失败：' + String(e.message || e).slice(0, 200) }); }
    }

    if (req.method === 'POST' && pathname === '/api/diff') {
      const { repo, base, target } = body;
      if (isLogicalRepoId(repo)) return json(res, 400, { error: MR_OPEN_HINT_MSG });
      if (!validateRepo(repo)) return json(res, 400, { error: '仓库无效' });
      if (!repoWhitelisted(repo, me)) return rejectOutsideRepo(res);   // 团队模式：codeDir 之外一律拒绝
      // 安全：isSafeRef 额外拒绝以 - 开头的 ref（防 git 选项注入，如 --output=/tmp/x）
      for (const ref of [base, target]) {
        if (!isSafeRef(repo, ref)) return json(res, 400, { error: `分支不存在：${ref}` });
      }
      // 加固 4：diff 解析走模块级缓存（同一 repo|baseSha|targetSha 只算一次）
      const files = diffFilesCached(repo, base, target);
      const key = storeKey(repo, base, target);
      // 加固 6：sha 锚定 —— 把 rev-parse 结果写进 store.meta（只在已有 meta 时合并，
      // 不新建：新 store 无 meta 是「尚未生成」的语义，staleInfo 据此决定要不要弹变更提示）
      const baseSha = revResolve(repo, base);
      const targetSha = revResolve(repo, target);

      let store = await loadStore(key);
      if (!store) {
        store = { repo: path.resolve(repo), base, target, hunks: {}, contexts: {}, threads: {}, md: '', meta: null };
      }
      store.base = base; store.target = target;
      if (store.meta && (baseSha || targetSha)) {
        const meta = Object.assign({}, store.meta);
        if (baseSha) meta.baseSha = baseSha;
        if (targetSha) meta.targetSha = targetSha;
        store.meta = meta;
      }
      // v2.5：记录评审来源（本地目录 / git 克隆），历史列表展示用。
      // 部分提交：缺失字段用旧值补齐，绝不清空已有来源信息。
      if (body.source && typeof body.source === 'object') {
        const prev = (store.source && typeof store.source === 'object') ? store.source : {};
        const src = String(body.source.src || prev.src || 'local');
        store.source = {
          src: src === 'git' ? 'git' : 'local',
          gitUrl: body.source.gitUrl !== undefined ? String(body.source.gitUrl || '') : (prev.gitUrl || ''),
          codeDir: body.source.codeDir !== undefined ? String(body.source.codeDir || '') : (prev.codeDir || ''),
          repoPath: body.source.repoPath !== undefined ? String(body.source.repoPath || '') : (prev.repoPath || '')
        };
      }
      // 认领移动的锚点要用旧 contexts 中的 diffText。目标已有流程图时保留目标正文。
      const existing = new Set(Object.keys(store.flowcharts || {}));
      const reloc = relocateOrphans(store, files);
      const oldFlowcharts = await copyMovedFlowcharts(key, reloc.moved, existing);
      store.contexts = {};
      for (const f of files) {
        for (const h of f.hunks) {
          store.contexts[h.id] = { file: f.path, header: normalizeHeader(h.header), diffText: h.diffText, truncated: h.truncated || 0, lines: (h.lines || []).length };
        }
      }
      // v2.6.33（加固 1）：剪掉「幽灵条目」——重建 contexts 后，不在本轮 alive 集合里的
      // 说明/发现/评论/问答/流程图一并清除（语义对齐 explainer 的孤儿清理：删条目 +
      // deleteFlowchartHtml），让已消失改动的发现/评论不再计入统计。
      // v2.26（T3）：清理之前先按「内容指纹」把只是行号移动的改动认领回来 —— 否则
      // 「在文件开头插 5 行」会让整份产物里的说明/评论/发现被这里一次性删光（用户数据）。
      {
        const alive = new Set(Object.keys(store.contexts));
        // 保守保留（kept/expanded）：旧数据不静默删，等下一次确认消失后再清理。
        const keptOld = new Set((reloc.kept || []).map(k => k.from));
        for (const id of Object.keys(store.hunks || {})) if (!alive.has(id) && !keptOld.has(id)) delete store.hunks[id];
        for (const id of Object.keys(store.findings || {})) if (!alive.has(id) && !keptOld.has(id)) delete store.findings[id];
        for (const id of Object.keys(store.comments || {})) if (!alive.has(id) && !keptOld.has(id)) delete store.comments[id];
        for (const id of Object.keys(store.threads || {})) if (!alive.has(id) && !keptOld.has(id)) delete store.threads[id];
        for (const id of Object.keys(store.flowcharts || {})) {
          if (alive.has(id) || keptOld.has(id)) continue;
          delete store.flowcharts[id];
          oldFlowcharts.push(id);
        }
      }
      const stale = staleInfo(store, files);
      // v2.15.5：这份评审正在生成时——
      //  ① 不要判「代码有更新」：产物正被逐文件写，覆盖数当然是缺的，判出来全是假阳性，
      //     用户一点「重建」就叠出第二个任务（用户截图那件事的另一半原因）；
      //  ② 也不要把整份 store 再写回去：任务正在逐文件 mergeSave，这里读写整份会互相覆盖（丢更新）。
      const runningJob = await activeJobOf(key, store);
      stale.running = !!runningJob;
      if (runningJob) stale.changed = false;
      if (!runningJob) {
        store.stats = { files: files.length, hunks: stale.total, covered: stale.covered, at: new Date().toISOString() };
        await saveStore(key, store);
        await deleteOldFlowcharts(key, oldFlowcharts);
      }

      const hasReview = !!(store.meta && Object.keys(store.hunks).length);
      const totalHunks = files.reduce((s, f) => s + f.hunks.length, 0);
      const payloadFiles = body.full ? files : files.map(liteFile);
      const fsum = findingsSummary(store);
      return json(res, 200, {
        key, repo: path.resolve(repo),
        base: base || '', target: target || '',   // v2.20.5：与 open 同口径回分支名
        files: payloadFiles,
        light: !body.full, totalHunks,
        hasStore: !!store, hasReview,
        meta: store.meta || null,
        stale, findings: { total: fsum.total, bySeverity: fsum.bySeverity, open: fsum.open },
        // v2.26（§1.4）：检查结果的四态与「过时」标记 —— 界面必须能说出
        // 「这处是本次重新检查的 / 内容未变复用 / 尚未重新验证」，不能把旧结论冒充成本轮结论。
        findingStates: store.findingStates || {},
        staleIds: Object.keys(store.stale || {}),
        comments: commentsSummary(store),
        stats: { files: files.length, hunks: stale.total }
      });
    }
    if (req.method === 'POST' && pathname === '/api/files') {
      const { repo, base, target, paths } = body;
      // BugFix(MR)：MR 触发/导入的评审，repo 是逻辑标识 gitlab-mr:<projectId>!<iid>，磁盘上没有
      // 这个仓库 —— 落到下面的 validateRepo 必然 400「仓库无效」，前端文件块就停在 failed 占位，
      // 看不到代码正文。这里前置一个 MR 分支，正文从该 MR 产物里取；
      // 非 MR 路径（真实 repo）的校验与顺序一字未动（下面几行保持原样）。
      if (/^gitlab-mr:/.test(String(repo || ''))) {
        // 入参校验与本地路径同口径，不因为走 MR 分支就跳过
        if (!Array.isArray(paths) || !paths.length) return json(res, 400, { error: '缺少 paths' });
        if (paths.length > 40) return json(res, 400, { error: '一次最多加载 40 个文件' });
        const wantPaths = paths.map(String).filter(Boolean);
        let store;
        if (body.key) {
          if (!/^[0-9a-f]{16}$/.test(String(body.key))) return json(res, 400, { error: '产物 key 不合法' });
          store = await loadStore(body.key);
          if (!identity.artifactMatches(identity.parseRepoId(repo), store)) store = null;
        } else {
          store = await findMrStore(repo, base, target);
        }
        if (!store) return json(res, 404, { error: 'MR 产物不存在' });
        const out = mrHunksFromContexts(store, wantPaths);
        // 需要现场补拉的两种情况：
        //  1) 产物里查不到（二进制 / 仅权限变更 / 早期没落 contexts 的产物）；
        //  2) 该文件有超大 hunk —— 产物的 diffText 只在 120 行内保存（diffparse.MAX_DIFF_LINES），
        //     用 contexts 还原会少行，现场按 MR 重新解析才能拿到完整 lines（与本地路径口径一致）。
        // 拉不到（GitLab 不可达等）就退回 contexts 的结果，前端行为不变。
        const needLive = wantPaths.filter(p => {
          if (!(p in out)) return true;
          return out[p].hunks.some(h => {
            const c = (store.contexts || {})[h.id];
            return !!(c && c.truncated);
          });
        });
        if (req._guest || (auth?.enabled && !atLeast(me.role, 'developer'))) return json(res, 200, { files: out });
        const filesClient = instanceClientOf(storedInstanceId(store));
        if (needLive.length && store.mr && store.mr.projectId && store.mr.iid && filesClient) {
          try {
            const { diffText } = await filesClient.getMRDiff(store.mr.projectId, store.mr.iid);
            for (const f of decorateHunks(parseUnifiedDiff(String(diffText || '')))) {
              if (!needLive.includes(f.path)) continue;
              out[f.path] = {
                path: f.path,
                hunks: (f.hunks || []).map(h => ({ id: h.id, header: h.header, lines: h.lines }))
              };
            }
          } catch (e) {
            // silent-ok: GitLab 不可达 / 无凭据时补拉失败是预期降级 —— 已先返回产物 contexts 里的正文，
            // 缺失项在前端仍显示「失败可重试」，用户点一下就会重走本接口。
          }
        }
        return json(res, 200, { files: out });
      }
      if (!validateRepo(repo)) return json(res, 400, { error: '仓库无效' });
      if (!repoWhitelisted(repo, me)) return rejectOutsideRepo(res);   // 团队模式：codeDir 之外一律拒绝
      for (const ref of [base, target]) {
        if (!isSafeRef(repo, ref)) return json(res, 400, { error: `分支不存在：${ref}` });
      }
      if (!Array.isArray(paths) || !paths.length) return json(res, 400, { error: '缺少 paths' });
      if (paths.length > 40) return json(res, 400, { error: '一次最多加载 40 个文件' });
      const list = paths.map(String).filter(Boolean);
      const files = fullFilesFor(repo, base, target, list);
      const out = {};
      for (const f of files) {
        out[f.path] = { path: f.path, hunks: f.hunks.map(h => ({ id: h.id, header: h.header, lines: h.lines })) };
      }
      return json(res, 200, { files: out });
    }

    // ================= 任务记录（原「历史记录」，v2.20/T06 扩了「进行中」） =================
    // 一次请求拿全：已完成产物 + 正在跑/排队的任务 + 网关繁忙度。
    // 为什么不新开一个接口：三块要一起刷新（关掉任务时三块同时变），分三次请求必然出现
    // 「产物已消失但任务还在进行中」这种自相矛盾的中间态。
    if (req.method === 'GET' && pathname === '/api/history') {
      const [reviews, jobs, events, deleted] = await Promise.all([
        artifacts.listReviews({ currentOnly: true, includeIncompleteMr: true }), queue.listJobs ? queue.listJobs() : deps.meta?.list?.('jobs') || [],
        deps.meta?.list?.('webhookSeen') || [], deps.meta?.list?.('historyDeleted') || []
      ]);
      const snap = (activeActive ? await queue.snapshot(jobs) : queue.snapshot?.()) || { waiting: [], active: 0, concurrency: 0 };
      const now = deps.now ? deps.now() : Date.now();
      const view = buildHistory({ reviews, jobs, events, deleted, snapshot: snap, now,
        visible: visibleJob,
        mayStop: !auth?.enabled || (!req._guest && atLeast(me.role, 'developer'))
      });
      // Older jobs may only carry an instance ID. Read display metadata once per such ID.
      const historicalRows = [...view.active, ...view.items, ...view.taskItems].filter(r =>
        r.mr?.instanceId && (!r.mr.instanceName || !r.mr.instanceHost));
      if (instances?.readIdentity) {
        const labels = new Map();
        for (const id of new Set(historicalRows.map(r => r.mr.instanceId))) {
          try { labels.set(id, identity.displayInstance(await instances.readIdentity(id))); }
          catch (e) { /* silent-ok: 名称读取失败时仍按已有 ID 与历史主机展示任务。 */ }
        }
        for (const { mr } of historicalRows) {
          mr.instanceName ||= labels.get(mr.instanceId)?.instanceName || '';
          mr.instanceHost ||= labels.get(mr.instanceId)?.instanceHost || '';
        }
      }
      return json(res, 200, { ...view, gate: await gateStats(), queue: {
        concurrency: Number(snap.concurrency) || 0,
        active: allJobsVisible ? Number(snap.active) || 0 : jobs.filter(j => visibleJob(j) && j.status === 'running' && (!activeActive || !j.leaseExpired)).length,
        waiting: allJobsVisible ? snap.waiting.length : jobs.filter(j => visibleJob(j) && j.status === 'pending').length
      } });
    }

    // ================= 成本评估（kind: explain | findings；mode 乘以并行模型数） =================
    if (req.method === 'POST' && pathname === '/api/estimate') {
      const { repo, base, target, paths, useKb, hunkIds, kind, mode, mr: mrParam } = body;
      if (instances && mrParam && (body.key || identity.isMrRepo(repo)) && !String(mrParam.instanceId || '').trim()) {
        return json(res, 400, { code: 'INSTANCE_REQUIRED', error: 'MR 尚未确认实例归属，请预览认领或在明确实例下重新导入' });
      }
      // v2.18：组合 → 展开成与 tools 完全相同的形状，后面复用**同一套**算价分支
      // （解析/互斥/失效判定只在 trigger.presetExpansion 一份，REST 与 MCP 同源）
      const px = await trigger.presetExpansion(body, { user: me }, kind === 'explain' ? 'explain' : 'check');
      if (px.error) {
        const extraE = { reason: px.reason, field: px.field };
        if (px.missing) extraE.missing = px.missing;
        if (px.preset) extraE.preset = px.preset;
        if (px.candidates) extraE.candidates = px.candidates;
        return json(res, px.code || 400, Object.assign({ error: px.error }, extraE));
      }
      // 有组合时「本次要跑的工具」由组合决定；把 body 换成等价的 tools（不修改调用方对象）
      const effBody = px.preset ? Object.assign({}, body, { tools: { [kind === 'explain' ? 'explain' : 'check']: px.ids } }) : body;
      const presetWarnings = (px.preset && px.warnings) ? px.warnings : [];
      const skip = resolveSkip(body); // v2.9.0：估算与最终执行同口径过滤
      let est;
      if (mrParam) {
        // MR 模式：diff 从 GitLab 拉（无本地 git）；实例先解析（缺省按 0/1/多 规则，绝不猜）
        const rtEst = await resolveGitlabFor(mrParam.instanceId || '');
        if (!rtEst.ok) return json(res, rtEst.status, rtEst.body);
        try {
          const { diffText } = await rtEst.client.getMRDiff(mrParam.projectId, mrParam.iid);
          const files = selectDiffScope(decorateHunks(parseUnifiedDiff(diffText)), paths, hunkIds);
          const fr = filterFiles(files, skip);
          est = estimateFromFiles(fr.files, kind || 'findings');
          if (fr.skipped.length) est.skipNote = skipNote(fr.skipped);
        } catch (e) { return json(res, 502, { error: e.message }); }
      } else {
        // 逻辑标识却没带 mr：说明调用方漏了参数，直接给可操作提示（不去跑 git）
        if (isLogicalRepoId(repo)) return json(res, 400, { error: MR_ESTIMATE_HINT_MSG });
        if (!validateRepo(repo)) return json(res, 400, { error: '仓库无效' });
        if (!repoWhitelisted(repo, me)) return rejectOutsideRepo(res); // 团队模式：codeDir 之外一律拒绝
        // 安全：估算也会跑 git diff，ref 必须先过校验（防选项注入；estimateCached 内同样有）
        for (const ref of [base, target]) {
          if (!isSafeRef(repo, ref)) return json(res, 400, { error: `分支不存在：${ref}` });
        }
        if (skipActive(skip)) {
          // 过滤生效：把过滤后的文件集换算成 paths 传给 estimateCached（保持 KB 口径不变）
          let files = diffFilesCached(repo, base, target);
          if (paths && paths.length) files = files.filter(f => paths.includes(f.path));
          const fr = filterFiles(files, skip);
          const fpaths = fr.files.map(f => f.path);
          est = fpaths.length
            ? await estimateCached(repo, base, target, { paths: fpaths, hunkIds: hunkIds || null, useKb: !!useKb, kind: kind || 'explain', kb })
            : estimateFromFiles([], kind || 'explain');
          if (fr.skipped.length) est.skipNote = skipNote(fr.skipped);
        } else {
          // 加固 4：估算的 diff 也走缓存（estimateCached 口径 = estimateGeneration，见函数注释）
          est = await estimateCached(repo, base, target, {
            paths, hunkIds: hunkIds || null, useKb: !!useKb, kind: kind || 'explain', kb
          });
        }
      }
      // v2.17：勾了工具时要以「纯单模型口径」为基准重算，所以先把基准值留一份 ——
      // 上面的 mode 分支会把 est 乘过（parallel）或清零（agent），拿它当基准会算错。
      const baseEst = { totalIn: est.totalIn, totalOut: est.totalOut, estCost: est.estCost, totalHunks: est.totalHunks };
      const basePriceNote = est.priceNote;
      if (mode === 'agent') {
        // v2.9.3：只用本地 agent 检查 —— 模型费用为 0，按本机 CLI 计费
        const runners = agentRunnersForFindings();
        est.modelCount = 0;
        est.estCost = 0;
        est.agentCount = runners.length;
        est.priceNote = `本地 agent ×${runners.length}（${runners.map(r => r.label).join('、')}；按本机 CLI 计费，不计入模型费用）`;
      } else if (mode === 'parallel') {
        const n = Math.max(1, llm.reviewModelsInUse('parallel').length);
        est.totalIn *= n; est.totalOut *= n;
        est.estCost = +(est.estCost * n).toFixed(2);
        est.modelCount = n;
        est.priceNote += `；多模型并行 ×${n}`;
        const agentRunners = agentRunnersForFindings();
        if (agentRunners.length) {
          est.agentCount = agentRunners.length;
          est.priceNote += `；本地 agent ×${agentRunners.length}（${agentRunners.map(r => r.label).join('、')}，按本机 CLI 计费，不计入估算）`;
        }
      }
      // v2.17：勾选了工具时，估算必须吃同一份 tools（否则确认窗的价与实际执行差一倍以上）
      //   · check：模型数 = 勾了几个模型（只勾 agent 时模型费用为 0）
      //   · explain：单模型估值 × 生成器数 + 事实核查开销（按每份候选一次计价，与 engine 落盘同口径）
      // 注意两套命名不要混：**估值口径**叫 explain/findings（决定算式），**请求字段**叫 explain/check
      // （决定的读 body.tools 的哪一项、以及上限表用哪一行）。此前这里把 findings 当字段名去读，
      // 导致 `{kind:'findings', tools:{check:[…]}}` 完全走了空分支（勾选不影响估价、也不校验 id）。
      let estKind = kind === 'explain' ? 'explain' : 'findings';
      // v2.18：有组合时 effBody.tools 就是组合展开的结果 —— 与手勾 tools 走同一套算式
      const toolsIn = (effBody && effBody.tools && typeof effBody.tools === 'object') ? effBody.tools : null;
      if (toolsIn && !toolsIn[estKind === 'explain' ? 'explain' : 'check']) {
        if (toolsIn.explain) estKind = 'explain';
        else if (toolsIn.check) estKind = 'findings';
      }
      const selKey = estKind === 'explain' ? 'explain' : 'check';
      const selTool = toolSelectionOf(effBody, selKey);
      if (selTool.error) return json(res, 400, { error: selTool.error });
      if (selTool.ids && selTool.ids.length) {
        const picked = pickToolEntries(selTool.ids);
        if (picked.missing.length) return json(res, 400, engineTools.unavailable(picked.missing[0]));
        const modelN = picked.picked.filter(e => e.kind !== 'agent').length;
        const agentN = picked.picked.filter(e => e.kind === 'agent').length;
        const labels = picked.picked.map(e => (e.kind === 'agent' ? 'agent:' : '') + (e.label || e.name || e.id));
        if (estKind === 'explain') {
          const n = Math.max(1, picked.picked.length);
          const verifyCost = explainpick.estimateVerifyCost(baseEst, n);
          est.totalIn = baseEst.totalIn * n;
          est.totalOut = baseEst.totalOut * n;
          est.estCost = +(baseEst.estCost * n + verifyCost).toFixed(2);
          est.generatorCount = picked.picked.length;
          // v2.19（T05）：调用量 + 时长区间（前端成本块与按钮文案直接用这两个字段）
          // 口径：生成 = Agent数×处数 + 模型数×文件数；打分 = 生成器数×处数（详见 trigger.js 的注释）
          const shapeE = {
            agentN, modelN, scoreN: picked.picked.length,
            hunks: baseEst.totalHunks || est.totalHunks || 0,
            files: est.fileCount || 1
          };
          est.estCalls = estimateCalls(shapeE);
          est.estMinutes = estimateMinutes(shapeE);
          est.priceNote = basePriceNote + (n >= 2
            ? `；多生成器择优 ×${n}（${labels.join('、')}）+ 事实核查（每份候选一次核查，按 ¥${verifyCost} 量级估算）`
            : `；按勾选的生成器（${labels.join('、')}）计价`);
        } else {
          // 以单模型基准重算：勾了 N 个模型就是 N 倍；只勾 agent 时模型费用为 0
          est.modelCount = modelN;
          est.agentCount = agentN;
          est.totalIn = baseEst.totalIn * Math.max(1, modelN);
          est.totalOut = baseEst.totalOut * Math.max(1, modelN);
          est.estCost = modelN > 0 ? +(baseEst.estCost * modelN).toFixed(2) : 0;
          est.priceNote = basePriceNote + `；按勾选的 ${picked.picked.length} 个工具计价（模型 ×${modelN}` +
            (agentN ? `、本地 agent ×${agentN}（按本机 CLI 计费，不计入估算）` : '') + '）';
        }
        est.confirmNeeded = est.estCost > 2 || est.totalIn > 120000;
      }
      // v2.14.0：走读旅程按「骨架 + 每 hunk」的固定口径换算（覆盖上面的按字符折算）
      if (kind === 'journey') est = journeyEstimateOf(est);
      // v2.18：说明侧超 3 个时，算价阶段就给出同一句警示（确认窗与生成响应文案同源）
      if (presetWarnings.length) est.warnings = presetWarnings;
      return json(res, 200, est);
    }

    // ================= AI 说明生成（队列化，断点续跑） =================
    // v2.16.0：退化为薄壳 —— 校验/估算/幂等/快照/入队全部收敛到触发服务层（trigger.triggerExplain）。
    // 关键口径修正：响应与入队 payload 的 key 一律用服务端重算的 expectKey（不再用用户未传时的 body.key）。
    if (req.method === 'POST' && pathname === '/api/generate') {
      const r = await trigger.triggerExplain(body, { user: me, allowRepo: repo => repoWhitelisted(repo, me), via: 'api' });
      if (!r?.deduplicated) stampOwner(r?.jobId);                 // v2.20（T06）：任务记录显示「谁触发的」
      return respondTrigger(res, r);
    }

    // ================= v2.14.0：代码走读旅程（契约 docs/走读旅程-契约.md §6） =================
    // 生成：校验口径与 /api/generate 完全一致（repo 白名单 / ref 安全 / key 与比对绑定 / 过滤同源），
    // 二次确认用的是 journey 自己的计价口径（骨架 + 每 hunk）。
    if (req.method === 'POST' && pathname === '/api/journey/generate') {
      const { key, confirmCost, force, overwriteManual, paths, hunkIds, stage } = body;
      // v2.25：MR 模式下 repo/base/target 由「解析出来的本地检出」覆盖（见下方 mr 分支）
      let { repo, base, target } = body;
      let mr = null;
      // v2.24（设计文档 §5.2）：六个分类重试入口。以前只有一个「重新生成」，出问题只能整份重来 ——
      // 165 处改动重排一次要几分钟，而实际可能只是「节点文案缺了」。
      // 因此按阶段给粒度：只重跑坏掉的那一段，其余（尤其人工顺序与已有文案）保留。
      const RETRY_STAGES = {
        'missing':       '仅生成缺失部分',
        'file-order':    '只重试文件级排序（保留已有节点文案与模块）',
        'module':        '只重试模块聚类与知识点（不动顺序）',
        'batch':         '只重试失败的批次（其余批次保持逻辑顺序）',
        'node-text':     '保留当前顺序，只重新生成节点文案',
        'full':          '重新生成完整旅程',
        'text-only':     '保留当前顺序，只重新生成节点文案（同 node-text，兼容旧前端）'
      };
      const retryStage = String(stage || '').trim();
      if (retryStage && !RETRY_STAGES[retryStage]) {
        return json(res, 400, {
          error: `未知的重试范围：${retryStage}。可选：${Object.keys(RETRY_STAGES).join(' / ')}`
        });
      }
      // v2.25（用户报障：MR 里「只生成旅程」按钮是灰的）：MR 评审也要能生成走读旅程。
      // 口径与 /api/generate 完全一致 —— 传了 mr 就把源码拉到本地检出（resolveMrRepo 内部做
      // clone / fetch / 补分支，**绝不动用户工作区**），再用该检出当 repo 走原有旅程流程。
      // 不做这件事的后果（修复前）：repo 是逻辑标识 gitlab-mr:<pid>!<iid>，validateRepo 必判否 →
      // 永远 400「仓库无效」，前端只好把三个入口统一禁用。
      if (body.mr) {
        const resolved = await trigger.resolveMrRepo(body.mr);
        if (!resolved || !resolved.ok) {
          return json(res, (resolved && resolved.code) || 400, {
            error: (resolved && resolved.error) || '拉取该 MR 的源码失败，请重试'
          });
        }
        repo = resolved.repo;
        base = resolved.base;      // = mr.target_branch（基准）
        target = resolved.target;  // = mr.source_branch（评审对象）
        mr = resolved.mr || null;
      } else if (isLogicalRepoId(repo)) {
        // 逻辑标识却没带 mr：给出可操作的一步，而不是回一句「仓库无效」让用户无从下手
        return json(res, 400, { error: MR_JOURNEY_HINT_MSG });
      }
      if (!validateRepo(repo)) return json(res, 400, { error: '仓库无效' });
      if (!repoWhitelisted(repo, me)) return rejectOutsideRepo(res);   // 团队模式：codeDir 之外一律拒绝
      for (const ref of [base, target]) {
        if (!isSafeRef(repo, ref)) return json(res, 400, { error: `分支不存在或 ref 不合法：${ref}` });
      }
      // 安全：key 必须与 (repo, base, target) 绑定（服务端重算，防拿别的评审的 key 写盘）。
      // MR 模式例外且必须例外：repo 是本地检出路径，用它算 key 会算到**另一个命名空间**上去
      // （本地某个真实仓库评审的 key），用户眼前这份 MR 产物永远是空的。
      // 所以 MR 一律走「MR 产物 key」（gitlab-mr:<pid>!<iid> 参与哈希，见 core/mrstores.js）。
      let expectKey = storeKey(repo, base, target);
      if (mr) expectKey = await trigger.mrExpectKey(mr, base, target, key);
      if (!expectKey || (key && key !== expectKey && !(mr && await trigger.keyIsOtherInstance?.(key, mr)))) {
        return json(res, 400, { error: mr ? 'key 与本次比对的 MR 不匹配' : 'key 与本次比对的仓库/分支不匹配' });
      }
      const jkey = expectKey;
      // 估算与执行同口径：过滤后的文件集（跳过目录 / 跳过非代码文档）
      const skip = resolveSkip(body);
      const diffFiles = diffFilesCached(repo, base, target);
      let files = paths?.length ? diffFiles.filter(f => paths.includes(f.path)) : diffFiles;
      const fr = filterFiles(files, skip);
      files = fr.files.filter(f => (f.hunks || []).length);
      if (!files.length) {
        if (retryStage === 'missing') return json(res, 200, { noTask: true, message: '当前范围没有可补生成的旅程节点。' });
        return json(res, 400, {
          error: (fr.skipped.length ? skipNote(fr.skipped) + '，' : '') + '两个分支没有可走读的代码差异'
        });
      }
      if (retryStage === 'missing') {
        const store0 = await loadStore(jkey);
        const ids = selectDiffScope(files, null, hunkIds).flatMap(f => f.hunks.map(h => h.id));
        const outsideIds = new Set(diffFiles.flatMap(f => f.hunks.map(h => h.id)));
        for (const id of ids) outsideIds.delete(id);
        if (!missingJourneyStages(store0?.journey, ids, outsideIds).length) {
          return json(res, 200, { noTask: true, message: '当前范围的走读旅程已完整，无需生成。' });
        }
      }
      // v2.15.0：知识库 git 来源（旅程本身不用知识库文档，但同一个仓库的评审口径要一致；
      // 且「每次生成前强制先拉」对旅程同样成立 —— 否则旅程引用的术语解释会落后于文档）
      // MR 模式跳过：源码刚刚拉过，本地已有真实分支（与 trigger.triggerExplain 的 mr 分支同口径）
      let kbBranchMap = {};
      let kbWarnings = [];
      if (!mr) {
        const kbPrep = await prepareKb({ repo, target, body });
        if (kbPrep.need) return json(res, 200, { needKbBranch: kbPrep.need });
        kbBranchMap = kbPrep.branchMap || {};
        kbWarnings = kbPrep.warnings || [];
      }
      let est = await estimateCached(repo, base, target, {
        paths: files.map(f => f.path), hunkIds: hunkIds || null, kind: 'journey'
      });
      est = journeyEstimateOf(est);
      if (fr.skipped.length) est.skipNote = skipNote(fr.skipped);
      if (est.confirmNeeded && !confirmCost) return json(res, 200, { needConfirm: true, estimate: est });
      const fullReorder = !retryStage || retryStage === 'full';
      if (fullReorder && overwriteManual !== true && (await loadStore(jkey))?.journey?.manual) {
        return json(res, 200, { needOverwriteConfirm: true });
      }
      const steps = est.totalHunks || files.reduce((s, f) => s + f.hunks.length, 0);
      const busyJ = await activeJobOf(jkey);
      if (busyJ) {
        if (!body.replaceActive) return json(res, 200, { activeJob: busyJ });
        await cancelAndWait(busyJ.id);
      }
      const job = await queue.enqueue('journey', {
        jobOwner: me?.username || 'local',
        repo, base, target, key: jkey, paths: paths || null, hunkIds: hunkIds || null,
        skipDirs: skip.skipDirs, skipNonCode: skip.skipNonCode,
        force: !!force, overwriteManual: fullReorder && overwriteManual === true,
        // v2.24：重试范围（空 = 完整生成，与旧行为完全一致）
        stage: retryStage || '',
        kbBranchMap, kbWarnings,
        intent: String(body.intent || '').slice(0, 2000),
        // v2.25：MR 模式 —— 任务要知道自己跑的是哪个 MR 的源码：
        //   · 引擎据此把本地 agent 指向「该 MR source 提交」的临时检出（不是默认分支的工作区）；
        //   · 产物副标题据此如实标注来源（agent 读的是该 MR 源码版本的临时检出）。
        // storeRepo 是「产物身份 repo」（gitlab-mr:<pid>!<iid>）：万一份产物还不存在（外部 API 先跑旅程），
        // 新建的产物也要挂在 MR 逻辑标识下，而不是把本地检出路径写成身份。
        // 非 MR 时这两个键都不出现 —— 老 payload 形状一字不变。
        ...(mr ? { mr, headSha: mr.lastCommit || '', storeRepo: trigger.mrRepoIdOf(mr) } : {})
      }, retryStage ? `走读旅程重试（${RETRY_STAGES[retryStage]}）：${steps} 步` : `走读旅程：${steps} 步`);
      stampOwner(job.id);                        // v2.20（T06）
      return json(res, 200, mr ? { jobId: job.id, key: jkey, mr: true } : { jobId: job.id, key: jkey });
    }
    // v2.22.0（旅程优化 §7.5.1）：独立总览页的数据接口 —— 一次返回四段叙事、主链路、
    // 角色分组、影响面与质量状态，全部由 journeyView 的纯函数从真实产物推导。
    // 与 /api/journey 同权限（viewer 可读）；只读访客在 server.js 的 GUEST_READ 里放行。
    if (req.method === 'GET' && pathname === '/api/journey/view') {
      const key = String(q.get('key') || '');
      if (!/^[0-9a-f]{16}$/.test(key)) return json(res, 400, { error: 'key 不合法' });
      const store = await loadStore(key);
      // 总览页必须自己说清「还没有内容 / 读不到东西」——
      // 直接抛 404 的话页面只能显示一串英文，用户不知道下一步该干什么（§7.5.1 空态要求）。
      if (!store) {
        return json(res, 200, {
          view: require('../engine/journeyView').buildView(null),
          missing: true,
          repo: '', base: '', target: '', mr: null,
          progress: { visited: [], confirmed: [], at: null }
        });
      }
      const j = store.journey || null;
      const view = require('../engine/journeyView').buildView(j);
      const p = store.journeyProgress || {};
      return json(res, 200, {
        view,
        repo: store.repo || '',
        base: store.base || '',
        target: store.target || '',
        mr: store.mr || null,
        progress: {
          visited: Array.isArray(p.visited) ? p.visited : [],
          confirmed: Array.isArray(p.confirmed) ? p.confirmed : [],
          at: p.at || null
        }
      });
    }
    // 读取：journey 不存在时给 {journey:null}（前端据此显示「还没有旅程，点这里生成」）
    if (req.method === 'GET' && pathname === '/api/journey') {
      const key = String(q.get('key') || '');
      if (!/^[0-9a-f]{16}$/.test(key)) return json(res, 400, { error: 'key 不合法' });
      const store = await loadStore(key);
      const j = (store && store.journey) || null;
      const p = (store && store.journeyProgress) || {};
      return json(res, 200, {
        journey: j,
        progress: {
          visited: Array.isArray(p.visited) ? p.visited : [],
          confirmed: Array.isArray(p.confirmed) ? p.confirmed : [],
          at: p.at || null
        }
      });
    }
    // 人工顺序：必须是当前 order 的排列（不能多、不能少、不能重复），独立存进 journey.manual
    if (req.method === 'POST' && pathname === '/api/journey/order') {
      const { key, order } = body;
      if (!/^[0-9a-f]{16}$/.test(String(key || ''))) return json(res, 400, { error: 'key 不合法' });
      const store = ensureStoreShape(await loadStore(key) || {});
      const j = store.journey;
      if (!j || !Array.isArray(j.order) || !j.order.length) {
        return json(res, 400, { error: '还没有走读旅程，先生成一次再调整顺序' });
      }
      if (!validateOrder(order, j.order)) {
        return json(res, 400, { error: '顺序必须是当前旅程全部节点的排列（不能多、不能少、不能重复）' });
      }
      j.manual = { order: order.map(String), at: new Date().toISOString() };
      store.journey = j;
      await saveStore(key, store);
      return json(res, 200, { ok: true, manual: j.manual });
    }
    // v2.24（§8.4）：恢复 AI 顺序 / 恢复上一次人工顺序
    // 设计文档要求「支持恢复 AI 顺序和恢复上一次人工顺序」—— 原来只有「拖」没有「退」，
    // 用户拖乱了只能重新生成整份（还可能把好文案一起重写）。这里提供两条确定的回退路径。
    if (req.method === 'POST' && pathname === '/api/journey/order-restore') {
      const { key, to } = body;
      if (!/^[0-9a-f]{16}$/.test(String(key || ''))) return json(res, 400, { error: 'key 不合法' });
      const target = String(to || '').trim();
      if (!['ai', 'prev-manual'].includes(target)) {
        return json(res, 400, { error: '恢复目标只能是 ai（恢复 AI 顺序）或 prev-manual（恢复上一次人工顺序）' });
      }
      const store = ensureStoreShape(await loadStore(key) || {});
      const j = store.journey;
      if (!j || !Array.isArray(j.order) || !j.order.length) {
        return json(res, 400, { error: '还没有走读旅程，无法恢复顺序' });
      }
      const okOrder = (arr) => validateOrder(arr, j.order);
      let next = null;
      let label = '';
      if (target === 'ai') {
        // 优先用「上一版 AI 顺序」；没有就用 order 本身（order 在生成时就是 AI 给的顺序）
        const cand = okOrder(j.aiOrderPrev) ? j.aiOrderPrev : (j.aiOrder || null);
        if (!okOrder(cand)) {
          return json(res, 400, { error: '没有可恢复的 AI 顺序（这版旅程从生成起就是当前顺序）' });
        }
        next = cand.map(String);
        label = 'AI 顺序';
      } else {
        // 上一次人工顺序：从 manualHistory 取最近一条
        const hist = Array.isArray(j.manualHistory) ? j.manualHistory : [];
        const cand = hist.find(h => okOrder(h && h.order));
        if (!cand) {
          return json(res, 400, { error: '没有可恢复的上一次人工顺序（还没被覆盖过）' });
        }
        next = cand.order.map(String);
        label = '上一次人工顺序';
      }
      // 恢复 = 把当前 manual 换成目标顺序；若目标是 AI 顺序，表示「取消人工顺序」→ 直接删掉 manual
      if (target === 'ai') {
        // 保留当前 manual 到 history，方便用户反悔
        const hist = Array.isArray(j.manualHistory) ? j.manualHistory.slice(0, 4) : [];
        if (j.manual && Array.isArray(j.manual.order) && j.manual.order.length) {
          hist.unshift({ order: j.manual.order.slice(), at: j.manual.at || '', by: j.manual.by || '' });
        }
        j.manualHistory = hist.slice(0, 5);
        delete j.manual;
        store.journey = j;
        await saveStore(key, store);
        return json(res, 200, { ok: true, restored: 'ai', order: next, manual: null });
      }
      // 恢复到上一次人工顺序：当前 manual 也进 history（可反复来回）
      const hist = Array.isArray(j.manualHistory) ? j.manualHistory.slice(0, 4) : [];
      if (j.manual && Array.isArray(j.manual.order) && j.manual.order.length) {
        hist.unshift({ order: j.manual.order.slice(), at: j.manual.at || '', by: j.manual.by || '' });
      }
      j.manualHistory = hist.slice(0, 5);
      j.manual = { order: next, at: new Date().toISOString(), restoredFrom: 'prev-manual' };
      store.journey = j;
      await saveStore(key, store);
      return json(res, 200, { ok: true, restored: 'prev-manual', manual: j.manual, label });
    }
    // 阅读进度（多人共享）：visited / confirmed 与已有值求并集，永不回退
    if (req.method === 'POST' && pathname === '/api/journey/progress') {
      const { key, visited, confirmed } = body;
      if (!/^[0-9a-f]{16}$/.test(String(key || ''))) return json(res, 400, { error: 'key 不合法' });
      const store = ensureStoreShape(await loadStore(key) || {});
      const prev = store.journeyProgress || {};
      const mergeIds = (a, b) => {
        const out = [];
        for (const raw of [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]) {
          const id = String(raw || '').toLowerCase();
          if (!/^[0-9a-f]{8}$/.test(id) || out.includes(id)) continue;
          out.push(id);
        }
        return out;
      };
      const merged = {
        visited: mergeIds(prev.visited, visited),
        confirmed: mergeIds(prev.confirmed, confirmed),
        at: new Date().toISOString()
      };
      store.journeyProgress = merged;
      await saveStore(key, store);
      return json(res, 200, { ok: true, visited: merged.visited, confirmed: merged.confirmed, at: merged.at });
    }

    // ================= v2.9.5：审稿人（Critic）—— 检查 AI 说明是否「人能看懂、不偷懒」 =================
    if (req.method === 'POST' && pathname === '/api/critic/run') {
      if (!critic) return json(res, 400, { error: '审稿模块不可用' });
      const { key, hunkIds, force } = body;
      if (!/^[0-9a-f]{16}$/.test(String(key || ''))) return json(res, 400, { error: 'key 不合法' });
      const store = await loadStore(key);
      if (!store || !store.hunks || !Object.keys(store.hunks).length) {
        return json(res, 400, { error: '还没有 AI 说明，先把说明生成出来再审稿' });
      }
      const job = await queue.enqueue('critic', {
        ...(store.mr ? { mr: store.mr, headSha: store.meta?.headSha || '' } : {}), jobOwner: me?.username || 'local',
        key, hunkIds: Array.isArray(hunkIds) ? hunkIds : null, force: !!force,
        sessionReuse: await reuseOfReview(store, presets)   // v2.19（T02）：审稿跟随产物所属组合
      }, '审稿：检查 AI 说明是否清晰、不偷懒');
      stampOwner(job.id);                        // v2.20（T06）
      return json(res, 200, { jobId: job.id });
    }
    if (req.method === 'GET' && pathname === '/api/critic') {
      const key = q.get('key') || '';
      if (!/^[0-9a-f]{16}$/.test(key)) return json(res, 400, { error: 'key 不合法' });
      const store = await loadStore(key);
      return json(res, 200, { critic: (store && store.critic) || {}, at: (store && store.criticAt) || null });
    }
    // 按审稿意见重写一处说明（只出建议稿，不覆盖原说明）。
    // v2.9.6：judgeType=agent 时由本地 agent 深读仓库后按四段式重写（传 explanation 而非 question），失败回落模型
    if (req.method === 'POST' && pathname === '/api/explain/rewrite') {
      const { key, hunkId, judgeType } = body;
      if (!/^[0-9a-f]{16}$/.test(String(key || '')) || !hunkId) return json(res, 400, { error: '参数不合法' });
      const store = await loadStore(key);
      const h = store && store.hunks && store.hunks[hunkId];
      if (!h) return json(res, 404, { error: '这一处还没有说明' });
      if (!critic) return json(res, 400, { error: '审稿模块不可用' });
      const c = (store.contexts || {})[hunkId] || {};
      const cr = (store.critic || {})[hunkId] || {};
      const wantAgent = judgeType === 'agent' || (judgeType == null && llm.loadSettings().agentEnabled);
      try {
        const rw = await critic.rewriteOne({
          file: h.file || c.file || '', header: c.header || '', diffText: c.diffText || '',
          body: h.body || '', critique: cr, repo: store.repo, base: store.base, target: store.target,
          useAgent: wantAgent,
          sessionReuse: await reuseOfReview(store, presets)   // v2.19（T02）
        });
        return json(res, 200, { body: rw.body, by: rw.by });
      } catch (e) { return json(res, 500, { error: '重写失败：' + String(e.message || e).slice(0, 200) }); }
    }
    // 批量修正「建议改进」的说明：重写 → 复审 → 只有变好才写回（可多轮）
    if (req.method === 'POST' && pathname === '/api/critic/fix') {
      if (!critic) return json(res, 400, { error: '审稿模块不可用' });
      const { key, hunkIds, judgeType, rounds } = body;
      if (!/^[0-9a-f]{16}$/.test(String(key || ''))) return json(res, 400, { error: 'key 不合法' });
      const store = await loadStore(key);
      if (!store || !store.hunks || !Object.keys(store.hunks).length) {
        return json(res, 400, { error: '还没有 AI 说明' });
      }
      const criticMap = store.critic || {};
      const weak = Object.keys(criticMap).filter(id => criticMap[id] && criticMap[id].verdict === 'weak');
      if (!weak.length) return json(res, 400, { error: '没有「建议改进」的说明（先跑一次审稿）' });
      const useAgent = judgeType === 'agent' || (judgeType == null && llm.loadSettings().agentEnabled);
      const job = await queue.enqueue('criticfix', {
        ...(store.mr ? { mr: store.mr, headSha: store.meta?.headSha || '' } : {}), jobOwner: me?.username || 'local',
        key, hunkIds: Array.isArray(hunkIds) && hunkIds.length ? hunkIds : null,
        useAgent, rounds: Math.max(1, Math.min(3, Number(rounds) || 1)),
        sessionReuse: await reuseOfReview(store, presets)   // v2.19（T02）
      }, `修正说明：${(Array.isArray(hunkIds) && hunkIds.length) ? hunkIds.length : weak.length} 处（${useAgent ? '本地 agent' : '模型'}）`);
      stampOwner(job.id);                        // v2.20（T06）
      return json(res, 200, { jobId: job.id, count: (Array.isArray(hunkIds) && hunkIds.length) ? hunkIds.length : weak.length, by: useAgent ? 'agent' : 'model' });
    }
    // 采用建议稿：写回该处说明
    if (req.method === 'POST' && pathname === '/api/explain/apply') {
      const { key, hunkId, body: newBody } = body;
      if (!/^[0-9a-f]{16}$/.test(String(key || '')) || !hunkId) return json(res, 400, { error: '参数不合法' });
      const text = String(newBody || '').trim();
      if (!text) return json(res, 400, { error: '内容为空' });
      const store = await loadStore(key);
      const h = store && store.hunks && store.hunks[hunkId];
      if (!h) return json(res, 404, { error: '这一处还没有说明' });
      const { mergeSave } = require('../engine/explainer');
      await mergeSave(artifacts, key, { hunks: { [hunkId]: { file: h.file, body: text.slice(0, 12000), via: h.via } } });
      // 旧稿已改，旧审稿意见随之失效
      const latest = (await loadStore(key)) || {};
      if (latest.critic) { delete latest.critic[hunkId]; await saveStore(key, latest); }
      return json(res, 200, { ok: true });
    }

    // ================= v2：AI 评审发现（Findings）生成（+ 多模型并行 + MR 模式） =================
    // v2.16.0：退化为薄壳 —— 校验/评审器选择/估算/幂等/快照/入队收敛到触发服务层（trigger.triggerFindings）。
    if (req.method === 'POST' && pathname === '/api/findings/generate') {
      const r = await trigger.triggerFindings(body, { user: me, allowRepo: repo => repoWhitelisted(repo, me), via: 'api' });
      if (!r?.deduplicated) stampOwner(r?.jobId);                 // v2.20（T06）
      return respondTrigger(res, r);
    }

    // ================= v2：发现处置（人守门：采纳 / 驳回 / 重新打开） =================
    if (req.method === 'POST' && pathname === '/api/findings/act') {
      const { key, hunkId, index, action } = body;
      const store = ensureStoreShape(await loadStore(key) || {});
      const list = store.findings[hunkId];
      if (!list || !list[index]) return json(res, 400, { error: '找不到该条发现' });
      if (!['adopt', 'dismiss', 'reopen'].includes(action)) return json(res, 400, { error: '未知操作：' + action });
      const f = list[index];
      f.status = action === 'adopt' ? 'adopted' : (action === 'dismiss' ? 'dismissed' : 'draft');
      f.actedAt = new Date().toISOString();
      f.actedBy = actorOf(me);
      if (action === 'adopt' && !f.commentId) {
        // 采纳 = 落一条评审评论（在线评论内核：个人模式=评审笔记，团队模式=多人评论）
        const c = validateComment({
          id: crypto.randomBytes(5).toString('hex'),
          hunkId, file: f.file || (store.contexts[hunkId] && store.contexts[hunkId].file) || '',
          type: (effectiveSeverity(f) === 'blocker' || effectiveSeverity(f) === 'major') ? 'blocking' : 'suggestion',
          author: 'ai:' + (f.detectedBy || 'model'),
          via: 'ai',
          body: `【${effectiveSeverity(f)}】${f.title}\n${f.description || ''}${f.suggestion ? '\n建议：' + f.suggestion : ''}`
        });
        if (c) {
          store.comments[hunkId] = [...(store.comments[hunkId] || []), c];
          f.commentId = c.id;
        }
      }
      await saveStore(key, store);
      const sum = findingsSummary(store);
      // v2.20.4：处置结果自动同步回 GitLab 那一条评论（不阻断本地操作，失败只记日志）
      const noteSync = await syncMrNote(key);
      return json(res, 200, { ok: true, finding: f, summary: { total: sum.total, bySeverity: sum.bySeverity, open: sum.open }, noteSync });
    }

    // ================= v2.15.22：对抗验证（质疑 → 取证 → 判定） =================
    // 为什么需要：2026-11-20 一条真误报——只读了 ORM 与调用方，没扫同批迁移，就把「本迁移缺列」
    // 推成「上线必炸」，而一次 grep 就能找到补列迁移。提示词已改成「取证到全仓库」，这里补机制：
    // 让一个**隔离上下文**的复核方对它取证，再由规则判定（确定性、不花钱），模型/agent 只负责取证。
    // ================= v2.28：复核能力预检 =================
    // 目的：把「这次复核会走 agent（可取证）还是降级为模型直连（仅逻辑审阅）」
    // **提前到点击复核之前**说清楚。此前这个差别只在降级后写进审查时间线，
    // 要点开详情、展开时间线才看得到 —— 用户很可能以为有取证能力，实际没有。
    // 只做能力探测与口径说明，不产出任何关于代码的结论（契约第一章）。
    if (req.method === 'GET' && pathname === '/api/findings/verify/capability') {
      try {
        const pre = require('../engine/verifyPreflight');
        const st = llm.loadSettings();
        const vv = (st && st.verify && st.verify.verifier) || {};
        const configuredType = String(vv.type || 'model') === 'agent' ? 'agent' : 'model';
        let probe = null;
        let runner = null;
        // 只有配置要 agent 时才真去探 —— 模型直连不需要探（探了也没意义，还拖慢页面）
        if (configuredType === 'agent') {
          runner = engineTools.verifierRunner(agent, vv.agent);
          const repo = String(q.get('repo') || '');
          if (!runner) {
            // 一条可用 agent 都没有：如实回「没配」，不要让 describeCapability 误判成可取证
            probe = { ok: false, error: vv.agent ? '指定的复核方已失效：' + vv.agent : '设置里没有启用的本地 agent 条目', agent: '', model: '' };
          } else {
            try {
              const r = await agent.agentStatus(repo, runner.cfg);
              const cli = r && r.agents && r.agents[r.agent];
              probe = { ok: !!(r && r.ok), error: (r && r.error) || '', agent: (r && r.agent) || '',
                cliAvailable: cli ? !!cli.available : null, repoResolved: !!(repo && r && r.resolved && r.resolved.repo && r.resolved.how !== 'defaultRepo 兜底'),
                model: (r && r.model) || '' };
            } catch (e) {
              probe = { ok: false, error: String((e && e.message) || e).slice(0, 200) };
            }
          }
        }
        const desc = pre.describeCapability({ configuredType, probe });
        return json(res, 200, Object.assign({
          configuredType,
          verifier: runner ? { id: runner.id, label: runner.label, matched: runner.matched } : null,
          probe,
          checkedAt: new Date().toISOString()
        }, desc));
      } catch (e) {
        return json(res, 200, {
          capability: 'unknown', canCollectEvidence: false,
          title: '复核能力未探测', detail: '探测时出错：' + String((e && e.message) || e).slice(0, 160),
          probeError: String((e && e.message) || e).slice(0, 160)
        });
      }
    }

    if (req.method === 'POST' && pathname === '/api/findings/verify') {
      const { key, findingIds, verifier, judge: judgeCfg, scope } = body;
      const st = llm.loadSettings();
      const conf = st.verify || {};
      const vCfg = Object.assign({ type: 'model', agent: '', model: '' }, conf.verifier || {}, verifier || {});
      const jCfg = Object.assign({ type: 'rule' }, conf.judge || {}, judgeCfg || {});
      const wantScope = String(scope || conf.scope || 'blocker+major');
      const store = ensureStoreShape(await loadStore(key) || {});
      const repo = store.repo || (store.meta && store.meta.repo) || '';
      // 收集待验证项：显式 findingIds 优先，否则按 scope 取「未验证」的
      const picked = [];
      const ids = Array.isArray(findingIds) ? new Set(findingIds.map(String)) : null;
      for (const [hid, list] of Object.entries(store.findings || {})) {
        (list || []).forEach((f, i) => {
          const tag = hid + '#' + i;
          if (ids) { if (ids.has(tag) || ids.has(String(i)) && ids.size === 1) picked.push({ hid, i, f }); return; }
          const sevOk = wantScope === 'all' ||
            (wantScope === 'blocker' ? effectiveSeverity(f) === 'blocker' : ['blocker', 'major'].includes(effectiveSeverity(f)));
          if (sevOk && f.status === 'draft' && !(f.verification && f.verification.status && f.verification.status !== 'unverified')) {
            picked.push({ hid, i, f });
          }
        });
      }
      const limit = Math.max(1, Math.min(20, Number(conf.maxPerRun) || 10));
      const targets = picked.slice(0, limit);
      if (!targets.length) {
        return json(res, 200, { ok: true, verified: 0, skipped: picked.length, note: '没有需要验证的发现（可能都已验证过，或不在此范围）' });
      }
      // 质疑方：model 走主模型；agent 走本地 agent。
      // v2.27（用户决定）：agent 不可用时**仍给逻辑审阅意见**（不要中断），但必须
      //   ① 记为降级；② 用正确的能力口径提示词（模型看不到仓库）；③ 不产出任何「命令执行」证据。
      // 此前这里只 push 一条 warning 就继续用 VERIFY_SYSTEM（内含「你可以读取仓库任意文件」），
      // 模型于是照抄「我 grep 了…」，前端再把它标成「实际执行的命令」—— 那是伪证据。
      const verifyMod = require('../engine/verify');
      const { mergeSave, verificationSnapshot } = require('../engine/explainer');
      const warnings = [];
      const vRunner = vCfg.type === 'agent' ? engineTools.verifierRunner(agent, vCfg.agent) : null;
      const unavailable = vCfg.agent ? '指定的复核方已失效：' + vCfg.agent : '复核方没有可用的本地 agent';
      const judgeFn = jCfg.type === 'model'
        ? async ({ finding, verdict, judged }) => {
            const txt = await llm.llmChat([
              { role: 'system', content: '你是资深评审仲裁者。你只做一件事：判断复核结论是否成立，且**只能维持或下调严重度**，不得上调。只输出 JSON：{"status":"confirmed|refuted|need_confirm","finalSeverity":"blocker|major|minor|info","reason":"≤40字"}' },
              { role: 'user', content: JSON.stringify({ finding: { title: finding.title, severity: effectiveSeverity(finding) || finding.severity, originalSeverity: finding.severity, description: finding.description }, verdict, ruleJudged: judged }).slice(0, 8000) }
            ]);
            const j = verifyMod.extractJson(txt) || {};
            return j;
          }
        : null;
      const changes = [];
      const recoveredContexts = {};
      for (const t of targets) {
        const before = verificationSnapshot(t.f);
        const ctx = (store.contexts && store.contexts[t.hid]) || {};
        const issueCtx = { file: ctx.file || t.f.file || '', header: ctx.header || '', diffText: ctx.diffText || '', repo };
        const finder = async (_prompt, { recordFallback }) => {
          if (!String(issueCtx.diffText || '').trim()) {
            const rec = await recoverFindingContext(store, repo, t.hid);
            if (rec && String(rec.diffText || '').trim()) {
              issueCtx.file = rec.file || issueCtx.file;
              issueCtx.header = rec.header || issueCtx.header;
              issueCtx.diffText = rec.diffText;
              recoveredContexts[t.hid] = rec;
            }
          }
          if (vCfg.type === 'agent') {
            if (!vRunner) {
              recordFallback({ from: 'agent', to: 'model', why: unavailable });
              warnings.push('质疑方 agent 不可用，已降级为模型直连（本次仅逻辑审阅，未做仓库取证）：' + unavailable);
            } else if (!String(issueCtx.diffText || '').trim()) {
              // 平台前置条件缺失，不是 agent 的问题：文案不能说成「agent 不可用」。
              const why = '缺少改动上下文（该处改动可能已变化，或产物缺少 diff 正文）';
              recordFallback({ from: 'agent', to: 'model', why, action: '复核未执行仓库取证：缺少改动上下文，已改用模型直连' });
              warnings.push('缺少改动上下文，无法让复核方（agent）到仓库取证，已按模型直连做逻辑审阅；请刷新差异并重新检查后再复核');
            } else {
              try {
                const sourceSha = /^[a-f0-9]{7,64}$/i.test(t.f.sourceHeadSha || '') ? t.f.sourceHeadSha : '';
                return await withReviewRepo(store, repo, async repoPath => {
                  const prompt = verifyMod.buildVerifySystem(true) + '\n\n' +
                    verifyMod.buildChallengePrompt(t.f, { ...issueCtx, repo: repoPath });
                  const r = await agent.aiAnswer({
                    agentPayload: { kind: 'verify', repoPath, filePath: issueCtx.file, header: issueCtx.header || '',
                      diffText: issueCtx.diffText, question: prompt, sessionReuse: false },
                    agentOnly: true
                  }, vRunner.cfg);
                  if (!r || r.via !== 'agent' || !String(r.answer || '').trim()) {
                    throw new Error((r && r.warning) || '没有收到 Agent 取证结果');
                  }
                  return { ...r, prompt };
                }, sourceSha, true);
              } catch (e) {
                const why = String(e.message || e).slice(0, 160);
                recordFallback({ from: 'agent', to: 'model', why });
                warnings.push('质疑方 agent 不可用，已降级为模型直连（本次仅逻辑审阅，未做仓库取证）：' + why);
              }
            }
          }
          const messages = [
            { role: 'system', content: verifyMod.buildVerifySystem(false) },
            { role: 'user', content: verifyMod.buildChallengePrompt(t.f, issueCtx) }
          ];
          return { via: 'model', answer: await llm.llmChat(messages), prompt: messages.map(m => m.content).join('\n\n') };
        };
        const v = await verifyMod.verifyOne(
          { finder, judge: judgeFn, judgeType: jCfg.type, judgeName: jCfg.model || jCfg.agent || '' },
          t.f, issueCtx, { realToolExecution: !!vRunner }
        );
        const usedAgent = v.verifier.type === 'agent';
        v.verifier.name = usedAgent ? vRunner.label : (vCfg.model || '');
        v.verifier.id = usedAgent ? vRunner.id : '';
        v.verifier.matched = usedAgent ? vRunner.matched : '';
        // 落盘：复核结果写 verification；明确判为非问题（refuted）时直接驳回，
        // 自动复核路径则走 suppressed 过滤。其它结论（confirmed/need_confirm/unverified）
        // 只改复核结果与有效严重度，不动人工处置状态。
        const nf = validateFinding(Object.assign({}, t.f, { verification: v }));
        if (nf) {
          const fields = { verification: nf.verification };
          if (v.status === 'refuted' && !t.f.suppressed && t.f.status !== 'dismissed') {
            fields.status = 'dismissed';
            fields.actedAt = new Date().toISOString();
            fields.actedBy = 'verify';
          }
          changes.push({ hid: t.hid, index: t.i, before, fields });
        } else {
          warnings.push(t.hid + '#' + t.i + ' 的发现记录不完整，请重新运行检查后再复核' + (v.error ? '。' + v.error : ''));
        }
      }
      const latest = await mergeSave(artifacts, key, Object.assign(
        { verifications: changes },
        Object.keys(recoveredContexts).length ? { contexts: recoveredContexts } : {}
      ));
      const out = [];
      for (const change of changes) {
        const id = change.hid + '#' + change.index;
        const v = change.fields.verification;
        const cur = latest.findings[change.hid]?.[change.index];
        if (cur?.verification !== v) {
          warnings.push(id + ' 已被更新，保留当前发现，请重新复核');
          continue;
        }
        out.push({
          id, status: v.status, from: v.originalSeverity, to: v.finalSeverity, rule: v.rule,
          error: v.error || '', findingStatus: cur.status || '', dismissed: cur.status === 'dismissed'
        });
      }
      const sum = findingsSummary(latest);
      return json(res, 200, {
        ok: true, verified: out.length, items: out, warnings,
        summary: { total: sum.total, bySeverity: sum.bySeverity, open: sum.open }
      });
    }

    // ================= 任务查询 / 取消（v1 兼容形状 + 新增 cancel） =================
    if (req.method === 'GET' && pathname === '/api/job') {
      const job = await queue.get(q.get('id'));
      if (!job) return json(res, 404, { error: '任务不存在' });
      // v2.6.33（加固 7）：job.partial 透出 —— 部分失败（P1-5）此前只写进 job 不回给前端，
      // 用户看到 done 却不知道有文件失败；没有该字段时省略（保持旧响应形状）
      if (!visibleJob(job)) return json(res, 403, { error: '没有权限查看其他成员的任务进度' });
      const out = {
        id: job.id, status: job.status, done: TERMINAL_STATUSES.includes(job.status),
        stale: leaseExpired(job, deps.now?.() ?? Date.now()), updatedAt: job.updatedAt, abandonReason: job.abandonReason,
        error: job.error || null, canceled: !!job.canceled, progress: job.progress || []
      };
      if (job.payload?.followUpIds?.length) {
        out.followUps = [];
        for (const id of job.payload.followUpIds) {
          const child = await queue.get(id);
          if (child?.payload?.parentJobId === job.id && visibleJob(child)) {
            out.followUps.push({ id, label: child.label, type: child.type });
          }
        }
      }
      if (job.partial !== undefined && job.partial !== null) out.partial = job.partial;
      // v2.15.12：检查失败要说清「哪些文件没成功 / 为什么」—— 此前只回 partial 计数，
      // 前端因此无法给出原因与「重试失败的 N 个文件」入口（用户看到的是「✓ 未发现问题」）。
      if (Array.isArray(job.failedPaths) && job.failedPaths.length) out.failedPaths = job.failedPaths;
      if (job.failureSummary) out.failureSummary = job.failureSummary;
      return json(res, 200, out);
    }
    // v2.14.2：按评审 key 列任务 —— 刷新页面后前端凭它恢复进度框与「停止」按钮。
    // 只回该 key 的任务、且不带 payload（payload 里有用户填的改动背景等输入）。
    if (req.method === 'GET' && pathname === '/api/jobs') {
      const key = String(q.get('key') || '');
      if (!/^[0-9a-f]{16}$/.test(key)) return json(res, 400, { error: 'key 不合法' });
      if (typeof queue.listByKey !== 'function') return json(res, 200, { jobs: [] });
      const activeOnly = q.get('active') === '1';
      // 按评审 key 查询的任务摘要是共享的（含外部 API 触发）；历史聚合及详细进度仍按 owner 授权。
      const listedJob = j => !req._guest || visibleJob(j);
      const { rows, keyMissed } = await listReviewJobs(key, await loadStore(key), activeOnly, listedJob);
      return json(res, 200, {
        // keyMissed：命中的是「同一 MR 但不同 key」的任务 —— 前端据此提示「已切到在跑的那份产物」
        ...(keyMissed ? { keyMissed: true, actualKey: (rows[0] && rows[0].payload && rows[0].payload.key) || '' } : {}),
        jobs: (rows || []).map(j => ({
          id: j.id, type: j.type, label: j.label, status: j.status,
          createdAt: j.createdAt, progress: visibleJob(j) ? (j.progress || []).slice(-20) : [],
          progressReadable: visibleJob(j),
          cancelable: visibleJob(j) && (!auth?.enabled || atLeast(me.role, 'developer')) &&
            ['pending', 'running'].includes(j.status) && !j.canceled
        }))
      });
    }
    if (req.method === 'POST' && pathname === '/api/job/cancel') {
      if (auth?.enabled && (req._guest || !atLeast(me.role, 'developer'))) {
        return json(res, 403, { error: '停止任务需要开发者权限' });
      }
      if (!allJobsVisible) {
        const j = await queue.get(body.id);
        if (j && !visibleJob(j)) return json(res, 403, { error: '没有权限停止其他成员的任务' });
      }
      const ok = await queue.cancel(body.id);
      return json(res, ok ? 200 : 404, ok ? { ok: true } : { error: '任务不存在或已结束' });
    }

    // ================= agent 精讲落库（v1 混合模式） =================
    if (req.method === 'POST' && pathname === '/api/hunk/keep') {
      const { key, hunkId, body: text } = body;
      const store = ensureStoreShape(await loadStore(key) || {});
      const ctx = store.contexts && store.contexts[hunkId];
      if (!ctx) return json(res, 400, { error: '找不到该处改动的上下文，请重新加载 diff' });
      if (!text || !String(text).trim()) return json(res, 400, { error: '没有可保存的内容' });
      // v2.15.31：保存正式说明也是「新增版本」——人改过的历史不能被一次保存冲掉
      const hunk = ensureNote(store.hunks[hunkId] || { file: ctx.file });
      hunk.file = hunk.file || ctx.file;
      appendNoteVersion(hunk, String(text).trim(), { via: 'agent', author: actorOf(me) });
      store.hunks[hunkId] = hunk;
      store.md = buildMarkdown(store.meta, store.hunks);
      await saveStore(key, store);
      return json(res, 200, { ok: true, covered: Object.keys(store.hunks).length, hunk: noteView(hunk) });
    }

    // ================= v2.15.31：说明 / 发现的版本（编辑 · 切换查看 · 恢复） =================
    // 口径：**只追加**。编辑正文/标题都生成新版本，历史版本永不改写；「恢复」= 把某个老版本
    // 复制成一条新版本（不是把指针挪回去），所以随时能再回来。
    // 权限：说明编辑 developer（与追问同口径）；发现编辑 reviewer（与处置同口径）。
    if (req.method === 'POST' && pathname.startsWith('/api/note/')) {
      const { key, hunkId } = body;
      const store = ensureStoreShape(await loadStore(key) || {});
      const ctx = store.contexts && store.contexts[hunkId];
      if (!ctx) return json(res, 400, { error: '找不到该处改动的上下文，请重新加载 diff' });
      const hunk = ensureNote(store.hunks[hunkId] || { file: ctx.file });
      hunk.file = hunk.file || ctx.file;
      const r = applyVersionAction(pathname, hunk, body, { via: 'manual', author: actorOf(me) });
      if (!r.ok) return json(res, r.code || 400, { error: r.error });
      store.hunks[hunkId] = hunk;
      store.md = buildMarkdown(store.meta, store.hunks);
      await saveStore(key, store);
      return json(res, 200, { ok: true, hunk: noteView(hunk) });
    }
    if (req.method === 'POST' && pathname.startsWith('/api/finding/')) {
      const { key, hunkId, index } = body;
      const store = ensureStoreShape(await loadStore(key) || {});
      const list = (store.findings || {})[hunkId];
      if (!Array.isArray(list)) return json(res, 400, { error: '这处改动还没有检查结果' });
      const i = Math.round(Number(index));
      if (!(i >= 0 && i < list.length)) return json(res, 400, { error: '发现序号越界（列表可能已刷新，请重新打开）' });
      const f = ensureFinding(list[i]);
      const r = applyVersionAction(pathname, f, body, { via: 'manual', author: actorOf(me) });
      if (!r.ok) return json(res, r.code || 400, { error: r.error });
      list[i] = f;
      await saveStore(key, store);
      return json(res, 200, { ok: true, finding: f });
    }

    // ================= blob / store / 导出（v1 行为不变） =================
    if (req.method === 'GET' && pathname === '/api/blob') {
      const repo = q.get('repo'), p = q.get('path');
      const base = q.get('base'), target = q.get('target');
      if (isLogicalRepoId(repo)) {
        // MR 评审的完整文件来自生成/检查时留下的本地缓存 clone（与 /api/code 同源）。
        // 必须带产物 key：既用于定位正确的产物，也防止拿别的 MR 的 key 读当前项目的缓存。
        const key = String(q.get('key') || '');
        if (!/^[0-9a-f]{16}$/.test(key)) return json(res, 400, { error: '缺少或不合法的评审 key' });
        const store = await loadStore(key);
        if (!store || !store.mr) return json(res, 404, { error: 'MR 评审产物不存在' });
        if (!mrStoreMatchesRepo(repo, store)) return json(res, 403, { error: '评审产物与 MR 不匹配' });
        const clone = resolveMrCloneRepo(store);
        if (!clone) {
          return json(res, 404, { error: 'MR 评审的本地缓存仓库不可用，无法展开全文；请重新触发评审或到 GitLab 查看' });
        }
        if (!repoWhitelisted(clone, me)) return rejectOutsideRepo(res);
        const rel = repoRelPath(p);
        if (!rel) return json(res, 400, { error: '路径不合法' });
        const snap = store.diffSnapshot || {};
        const rc = (store.meta && store.meta.runConfig) || {};
        const meta = store.meta || {};
        // 优先按评审时锚定的提交读取：amend / force push 后分支前进，旧产物的上下文仍必须对应旧提交。
        const firstRef = (...cands) => {
          for (const c of cands) {
            const s = String(c || '').trim();
            if (s && isSafeRef(clone, s)) return s;
          }
          return '';
        };
        const baseRef = firstRef(snap.diffBaseSha, rc.baseSha, meta.baseSha, store.base, base);
        const targetRef = firstRef(snap.headSha, rc.targetSha, meta.targetSha, store.mr && store.mr.lastCommit, store.target, target);
        if (!targetRef) {
          return json(res, 404, { error: 'MR 评审对应提交在本地缓存中不存在，无法展开全文' });
        }
        return json(res, 200, {
          baseLines: baseRef ? fileLines(clone, baseRef, rel, { fresh: true }) : null,
          targetLines: fileLines(clone, targetRef, rel, { fresh: true })
        });
      }
      if (!validateRepo(repo)) return json(res, 400, { error: '仓库无效' });
      if (!repoWhitelisted(repo, me)) return rejectOutsideRepo(res);   // 团队模式：codeDir 之外一律拒绝
      // v2.6.30：{fresh:true} 跳过 blob 缓存 —— 分支名指向的提交会前进，缓存会把「旧代码」当当前内容返回
      return json(res, 200, {
        baseLines: fileLines(repo, base, p, { fresh: true }),
        targetLines: fileLines(repo, target, p, { fresh: true })
      });
    }
    if (req.method === 'GET' && pathname === '/api/store') {
      const store = await loadStore(q.get('key'));
      if (!store) return json(res, 404, { error: '产物不存在' });
      // v2.15.31：读取路径也做版本归一化（老产物折成 v1），否则前端拿不到 versions/cur
      return json(res, 200, reviewForReader(store, me, req));
    }
    // v2.15.3：生成过程中的增量可见。
    // 说明是**逐文件落盘**的（explainer.mergeSave），任务跑到一半服务端已经有部分产物了，
    // 但前端只在任务结束时才 refreshStore —— 表现为「进度条说某个文件生成了，鼠标放上去却没有说明」。
    // 这里只回「哪些 hunkId 已经有说明」+ 产物时间戳（几 KB），让前端边跑边点亮；
    // 单条正文由 /api/store/hunk 按需取（悬停时才拉，几十字节）。
    if (req.method === 'GET' && pathname === '/api/store/covered') {
      const key = String(q.get('key') || '');
      if (!/^[0-9a-f]{16}$/.test(key)) return json(res, 400, { error: '参数不合法' });
      const store = await loadStore(key);
      if (!store) return json(res, 404, { error: '产物不存在' });
      return json(res, 200, {
        ids: Object.keys(store.hunks || {}),
        generatedAt: (store.meta && store.meta.generatedAt) || null
      });
    }
    if (req.method === 'GET' && pathname === '/api/store/hunk') {
      const key = String(q.get('key') || '');
      const id = String(q.get('id') || '');
      if (!/^[0-9a-f]{16}$/.test(key) || !/^[0-9a-f]{8}$/.test(id)) return json(res, 400, { error: '参数不合法' });
      const store = await loadStore(key);
      const pre = store && store.hunks && store.hunks[id];
      if (!pre) return json(res, 404, { error: '这一处还没有说明' });
      const context = (store.contexts && store.contexts[id]) || null;
      const flowchart = (store.flowcharts && store.flowcharts[id]) || null;
      // 没有流程图时把原因一并给出（测试/规格文件按规则不生成、未勾选流程图等），
      // 走读旅程弹窗据此显示准确提示，而不是让 iframe 去撞 /api/flowchart 的 404。
      let flowchartSkip = null;
      if (!flowchart) {
        const rc = sourceRunConfig(store, 'explain');
        const requested = rc && typeof rc.flowchart === 'boolean' ? rc.flowchart : undefined;
        flowchartSkip = require('../engine/flowchart').flowchartSkipInfo((context && context.file) || pre.file || '', { requested });
      }
      return json(res, 200, {
        id,
        hunk: pre,
        context,
        flowchart,
        flowchartSkip
      });
    }
    if (req.method === 'POST' && pathname === '/api/store/clear') {
      // v2.15.52：历史记录删除入口直接调这个接口，所以这里必须自己把关。
      // ① key 只能是我们生成的 16 位 hex（storage 层另有 contained 兜底，但错误形态应当 400 而不是 500）；
      // ② 不存在时明确 404 —— 静默 200 会让人以为「删掉了」，其实什么也没发生（刷新后又出现）。
      const clearKey = String(body.key || '');
      if (!/^[0-9a-f]{16}$/.test(clearKey)) return json(res, 400, { error: '历史标识不合法' });
      const cleared = await loadStore(clearKey);
      if (!cleared) return json(res, 404, { error: '这条历史不存在（可能已被删除）' });
      // 先写标记再删除。标记写失败时保留产物，防止下次轮询用旧 job 或别名复活记录。
      const mr = identity.historyIdentity(cleared.mr, cleared.repo);
      const previous = await deps.meta?.get?.('historyDeleted', clearKey);
      if (deps.meta) await deps.meta.put('historyDeleted', {
        id: clearKey, mr, at: new Date(deps.now?.() ?? Date.now()).toISOString()
      });
      try {
        if (activeActive && artifacts.deleteFlowcharts) await artifacts.deleteFlowcharts(clearKey);
        await artifacts.deleteReview(clearKey);
      }
      catch (e) {
        if (previous) await deps.meta.put('historyDeleted', previous);
        else await deps.meta?.delete?.('historyDeleted', clearKey);
        throw e;
      }
      if (!activeActive && typeof artifacts.deleteFlowcharts === 'function') {
        try { await artifacts.deleteFlowcharts(body.key); } catch (e) { /* 忽略 */ }
      }
      return json(res, 200, { ok: true });
    }

    // ================= v2.6.26：流程图节点 → 取代码片段（右侧抽屉用） =================
    // 只按「评审 key + 仓库相对路径」读，不接受绝对路径，也不允许 ../ 逃逸。
    if (req.method === 'GET' && pathname === '/api/code') {
      const key = String(q.get('key') || '');
      if (!/^[0-9a-f]{16}$/.test(key)) return json(res, 400, { error: '参数不合法' });
      const store = await loadStore(key);
      if (!store) return json(res, 404, { error: '评审记录不存在' });
      const storeRepo = store.repo || (store.meta && store.meta.repo) || '';
      // MR 评审：storeRepo 是逻辑标识（本机没有这个仓库）。生成时用过的本地 clone 路径记在
      // meta.runConfig.repo —— 它还在就从那里读（流程图「看代码」在 MR 态可用）；
      // 不在了就如实说明，别把逻辑标识交给 git（此前会 spawn 一次注定失败的 git 并吞掉异常）。
      const repo = isLogicalRepoId(storeRepo) ? resolveMrCloneRepo(store) : storeRepo;
      if (!repo || !validateRepo(repo)) {
        return json(res, 404, {
          error: isLogicalRepoId(storeRepo)
            ? 'MR 评审的产物只保存了差异片段；生成时的本地 clone 已不可用，无法读取完整文件正文'
            : '仓库不可用（可能已被移动或删除）'
        });
      }
      if (!repoWhitelisted(repo, me)) return rejectOutsideRepo(res);   // 团队模式：codeDir 之外一律拒绝
      const ref = String(store.target || 'HEAD');
      // 先按原样判危险形态（绝对路径 / 盘符 / .. 段 / NUL），再归一化：否则 "/etc/x" 会被
      // 前缀清洗成 "etc/x"，看起来像仓库内相对路径，安全性就靠运气了
      const rawPath = repoRelPath(q.get('path'));
      if (!rawPath) return json(res, 400, { error: '路径不合法' });
      const hint = String(q.get('hint') || '').replace(/\\/g, '/').trim();
      const mode = String(q.get('mode') || 'snippet');

      // v2.6.33（加固 6）：sha 锚定 —— store.meta.targetSha 记录了「评审时」的提交。
      // 分支前进后，历史评审的抽屉/流程图锚点仍指向评审时那份代码：优先按 sha 读，
      // 分支名只作兜底（meta 无 sha 或按 sha 读不到时）。响应里的 ref 仍回分支名（展示用）。
      const anchorSha = (store.meta && store.meta.targetSha) || '';
      let src = null;
      if (anchorSha && /^[0-9a-f]{7,40}$/.test(anchorSha)) {
        src = readSource(repo, anchorSha, rawPath, hint);
      }
      if (!src || !src.path || !src.lines || !src.lines.length) {
        src = readSource(repo, ref, rawPath, hint);
      }
      if (!src.path || !src.lines || !src.lines.length) {
        return json(res, 404, { error: '文件不存在或不在当前分支：' + rawPath });
      }
      let lines = src.lines;
      if (lines.length && lines[lines.length - 1] === '') lines = lines.slice(0, -1);
      const total = lines.length;
      const base = { path: src.path, requested: rawPath, ref, ambiguous: src.ambiguous, total };
      const slice = (from, to) => {
        const out = [];
        for (let n = from; n <= to; n++) out.push({ n, text: lines[n - 1] });
        return out;
      };

      // ---- 文件内搜索（v2.6.27）：全量扫描 + 函数声明行置顶 ----
      if (mode === 'find') {
        const query = String(q.get('q') || '').slice(0, 120).trim();
        if (!query) return json(res, 400, { error: '搜索词不能为空' });
        const needle = query.toLowerCase();
        const hits = [];
        for (let i = 0; i < total; i++) {
          const text = lines[i] || '';
          if (text.toLowerCase().indexOf(needle) < 0) continue;
          hits.push({ n: i + 1, text: text.slice(0, 400), isFunc: isFuncLine(text, query) });
        }
        // 函数声明行优先，其余按行号升序：可解释、可复现，不引入模糊打分
        hits.sort((a, b) => (a.isFunc === b.isFunc ? a.n - b.n : (a.isFunc ? -1 : 1)));
        const truncated = hits.length > 200;
        return json(res, 200, {
          ...base, mode: 'find', count: hits.length, truncated, matches: hits.slice(0, 200)
        });
      }

      // ---- 全文窗口（v2.6.27）：默认以 start 为中心上下各 1000 行；带 from/to 时按区间取（滚到边界再加载） ----
      if (mode === 'full') {
        const qf = parseInt(q.get('from'), 10);
        const qt = parseInt(q.get('to'), 10);
        let from, to;
        if (qf && qt) {
          from = Math.max(1, Math.min(qf, total));
          to = Math.min(total, Math.max(qt, from));
        } else {
          const center = Math.max(1, Math.min(parseInt(q.get('start'), 10) || 1, total));
          from = Math.max(1, center - CODE_FULL_SPAN);
          to = Math.min(total, center + CODE_FULL_SPAN);
        }
        if (to - from + 1 > CODE_FULL_MAX) to = from + CODE_FULL_MAX - 1;
        return json(res, 200, {
          ...base, mode: 'full', from, to,
          hasBefore: from > 1, hasAfter: to < total, lines: slice(from, to)
        });
      }

      // ---- 片段（默认，v2.6.26 行为不变） ----
      const start = Math.max(1, parseInt(q.get('start'), 10) || 1);
      const end = Math.max(start, parseInt(q.get('end'), 10) || start);
      const ctx = Math.min(80, Math.max(0, parseInt(q.get('ctx'), 10) || 12));
      const s0 = Math.min(start, total);
      const e0 = Math.min(Math.max(end, s0), total);
      let from = Math.max(1, s0 - ctx);
      let to = Math.min(total, e0 + ctx);
      if (to - from > 400) to = from + 400; // 单次最多回 400 行，避免超大文件拖垮页面
      return json(res, 200, {
        ...base, mode: 'snippet', start: s0, end: e0, from, to, lines: slice(from, to)
      });
    }

    // ================= v2.6：流程图 HTML（独立文件存储，按 key + hunkId 取） =================
    if (req.method === 'GET' && pathname === '/api/flowchart') {
      const key = String(q.get('key') || '');
      const hunkId = String(q.get('hunkId') || '');
      if (!/^[0-9a-f]{16}$/.test(key) || !/^[0-9a-f]{8}$/.test(hunkId)) {
        return json(res, 400, { error: '参数不合法' });
      }
      if (typeof artifacts.loadFlowchartHtml !== 'function') return json(res, 404, { error: '当前存储不支持流程图' });
      const html = await artifacts.loadFlowchartHtml(key, hunkId);
      if (!html) return json(res, 404, { error: '流程图不存在（可能尚未生成或已被清理）' });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }
    async function withRatingPermission(action) {
      if (req._guest || (auth?.enabled && (!me.username || !atLeast(me.role, routePerm(req.method, pathname))))) {
        return json(res, 403, { error: '没有该评级操作的权限' });
      }
      try { return await action(); }
      catch (e) { return json(res, [400,403,404,409,503].includes(e.status) ? e.status : 500, { error: e.message }); }
    }

    function withRatingKey(action) {
      return withRatingPermission(async () => {
        const key = req.method === 'GET' ? q.get('key') : body?.key;
        if (typeof key !== 'string' || !/^[0-9a-f]{16}$/.test(key)) return json(res, 400, { error: 'key 不合法' });
        return action(key);
      });
    }

    async function loadVisibleRatingStore(key) {
      const raw = await loadStore(key);
      if (!raw) throw Object.assign(new Error('产物不存在'), { status: 404 });
      if (!ratingVisible(raw, me, req)) throw Object.assign(new Error('没有权限读取该产物'), { status: 403 });
      return raw;
    }

    async function loadRatingSnapshot(key) {
      const store = ensureStoreShape(await loadVisibleRatingStore(key));
      const id = req.method === 'GET' ? q.get('ratingId') : body.ratingId;
      const rating = id ? store.ratingHistory.find(r => r.ratingId === id) : store.rating;
      if (id && !rating) throw Object.assign(new Error('评级快照不存在'), { status: 404 });
      return { store, rating };
    }

    if (req.method === 'GET' && pathname === '/api/rating') {
      return withRatingKey(async key => {
        const { store, rating } = await loadRatingSnapshot(key);
        const history = store.ratingHistory.map(({ ratingId, generatedAt, status, overall, profileVersion }) =>
          ({ ratingId, generatedAt, status, overall, profileVersion }));
        return json(res, 200, { rating, history, standard: rating?.profileSnapshot || (await profiles.resolve(store)).profile });
      });
    }

    if (req.method === 'GET' && pathname === '/api/rating/standard') {
      return withRatingPermission(async () => {
        const key = q.get('key');
        if (key !== null && !/^[0-9a-f]{16}$/.test(key)) return json(res, 400, { error: 'key 不合法' });
        const store = key ? await loadVisibleRatingStore(key) : null;
        const explicit = q.has('profileId') || q.has('version');
        const binding = !explicit || key ? await profiles.resolve(store) : null;
        const standard = explicit ? await profiles.readVersion(q.get('profileId') || STANDARD.id, q.get('version')) : binding.profile;
        if (!standard) return json(res, 404, { error: '标准版本不存在' });
        return json(res, 200, { standard, ...(binding && { bindingSource: binding.bindingSource, projectKey: binding.projectKey,
          effective: { profileId: binding.profile.profileId || binding.profile.id, version: binding.profile.version } }) });
      });
    }
    if (req.method === 'GET' && pathname === '/api/rating/profiles') {
      return withRatingPermission(async () => json(res, 200, await profiles.catalog(!auth?.enabled || atLeast(me.role, 'admin'))));
    }
    function editProfile(action) {
      return withRatingPermission(() => withReviewLock('ratingProfiles', async () =>
        json(res, 200, await action(me.username || 'local'))));
    }
    if (req.method === 'POST' && pathname === '/api/rating/profiles/draft') {
      return editProfile(async actor => {
        const draft = await profiles.save(body, actor);
        return { draft, draftHash: profileHash(draft) };
      });
    }
    if (req.method === 'POST' && pathname === '/api/rating/profiles/publish') {
      return editProfile(async actor => ({ profile: await profiles.publish(body, actor) }));
    }
    if (req.method === 'POST' && pathname === '/api/rating/profiles/bind') {
      return editProfile(async actor => ({ binding: await profiles.bind(body, actor) }));
    }
    if (req.method === 'POST' && pathname === '/api/rating/profiles/unbind') {
      return editProfile(async actor => ({ binding: await profiles.bind(body, actor, true) }));
    }
    if (req.method === 'GET' && pathname === '/api/rating/audit') {
      return withRatingPermission(async () => json(res, 200, { audit: await profiles.audit() }));
    }

    if (req.method === 'POST' && pathname === '/api/rating/generate') {
      return withRatingKey(key => withReviewLock(key, async () => {
        const raw = await loadVisibleRatingStore(key);
        if (!queue?.listByKey) return json(res, 409, { error: '无法确认当前任务状态' });
        const { rows } = await listReviewJobs(key, raw, true);
        if (rows.some(j => ['generate', 'findings', 'criticfix'].includes(j.type))) {
          return json(res, 409, { error: '说明或检查任务正在进行，请在任务结束后生成评级' });
        }
        // 队列查询和计算期间若有产物更新，saveReview 按读时的文件修订 / ETag 拒绝写入。
        const current = currentRatingDiff(raw);
        const store = ensureStoreShape(raw);
        const resolved = await profiles.resolve(store);
        const rating = generateRating({ store, ...resolved, now: deps.now?.() ?? Date.now(), opts: { current } });
        await artifacts.saveReview(key, appendRating(store, rating), { ratingParent: raw });
        return json(res, 200, { ratingId: rating.ratingId, rating });
      }));
    }

    if (req.method === 'POST' && pathname === '/api/rating/mail/preview') {
      return withRatingKey(async key => {
        const { rating } = await loadRatingSnapshot(key);
        return rating ? json(res, 200, mailPreview(rating, key)) : json(res, 404, { error: '尚未生成评级' });
      });
    }

    function sendRatingMail(retry) {
      return withRatingKey(key => withReviewLock('mail:' + key, async () => {
        if (retry && !body.ratingId) return json(res, 400, { error: '重试需要评级快照 ID' });
        const { rating } = await loadRatingSnapshot(key);
        if (!rating) return json(res, 404, { error: '尚未生成评级' });
        try {
          const result = await ratingMail.deliver({ meta: deps.meta, key, rating, retry, to: body.to,
            actor: me?.username || 'local', config: mailConfig(config?.rating?.mail, llm?.loadSettings?.()?.ratingMail) });
          return json(res, 200, result);
        } catch (e) {
          if (e.status === 502) return json(res, 502, { ...e.delivery, error: e.message, stage: e.stage });
          if ([400,404,409].includes(e.status)) throw e;
          throw new Error('评级邮件审计存储不可用，请核对发送记录');
        }
      }));
    }
    if (req.method === 'POST' && pathname === '/api/rating/mail/send') {
      return sendRatingMail(false);
    }
    if (req.method === 'POST' && pathname === '/api/rating/mail/retry') {
      return sendRatingMail(true);
    }
    if (req.method === 'GET' && pathname === '/api/rating/mail/log') {
      return withRatingKey(async key => {
        if (!q.get('ratingId')) return json(res, 400, { error: '查询记录需要评级快照 ID' });
        const { rating } = await loadRatingSnapshot(key);
        return json(res, 200, { log: await ratingMail.mailLog(deps.meta, key, rating.ratingId) }, { 'Cache-Control': 'no-store' });
      });
    }

    if (req.method === 'GET' && pathname === '/api/export') {
      const store = await loadStore(q.get('key'));
      if (!store) return json(res, 404, { error: '产物不存在' });
      if (store.rating && !ratingVisible(store, me, req)) return json(res, 403, { error: '没有权限读取该评级报告' });
      if (!store.rating && !store.md && store.hunks && Object.keys(store.hunks).length) {
        store.md = buildMarkdown(store.meta, store.hunks); // 兜底：有说明没 md 时现场重建
        await saveStore(q.get('key'), store);
      }
      const markdown = store.rating ? buildMarkdown(store) : store.md;
      if (!markdown) return json(res, 404, { error: '无可导出的说明文件' });
      res.writeHead(200, {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Disposition': 'attachment; filename="AI_REVIEW.md"'
      });
      return res.end(markdown);
    }

    // ================= v2：一键评审报告（HTML / MD）+ 报告中心（M5b） =================
    if (req.method === 'GET' && pathname === '/api/report') {
      const store = await loadStore(q.get('key'));
      if (!store) return json(res, 404, { error: '产物不存在' });
      if (store.rating && !ratingVisible(store, me, req)) return json(res, 403, { error: '没有权限读取该评级报告' });
      const format = (q.get('format') || 'html').toLowerCase();
      const repoBase = path.basename(store.repo || 'repo');
      if (format === 'md' || format === 'markdown') {
        // v2.34.3：先求值、再发头 —— 构造报告抛错时头还没发出，顶层兜底能干净地写 500
        const md = buildReportMd(store);
        res.writeHead(200, {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': `attachment; filename="REVIEW_REPORT_${repoBase}.md"`
        });
        return res.end(md);
      }
      // v2.34.3：同上，html 分支也先求值再发头
      const html = buildReportHtml(store, { appTitle });
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Disposition': `attachment; filename="REVIEW_REPORT_${repoBase}.html"`
      });
      return res.end(html);
    }
    if (req.method === 'POST' && pathname === '/api/report/archive') {
      const store = await loadStore(body.key);
      if (!store) return json(res, 404, { error: '产物不存在' });
      const entry = await archive.archive(store, {
        key: body.key, appTitle, createdBy: actorOf(me),
        archivedBy: body.via || 'manual'
      });
      return json(res, 200, { ok: true, report: entry });
    }
    if (req.method === 'GET' && pathname === '/api/reports') {
      const items = (await archive.list()).filter(entry => !entry.ratingId || ratingVisible(entry, me, req));
      return json(res, 200, { items });
    }
    if (req.method === 'GET' && pathname === '/api/report/file') {
      // 索引校验与 archive.readHtml 使用同一规范化 id。
      const id = String(q.get('id') || '').replace(/[^a-f0-9]/g, '');
      if (!id) return json(res, 404, { error: '报告不存在' });
      const entry = await deps.meta?.get?.('reports', id);
      if (activeActive && !entry) return json(res, 404, { error: '报告不存在' });
      if (entry?.ratingId && !ratingVisible(entry, me, req)) return json(res, 403, { error: '没有权限读取该评级报告' });
      const html = await archive.readHtml(id);
      if (!entry && auth?.enabled && html?.includes('<section data-rating-id=')) {
        return json(res, 403, { error: '缺少该评级报告的授权索引' });
      }
      if (!html) return json(res, 404, { error: '报告不存在' });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }
    if (req.method === 'POST' && pathname === '/api/reports/delete') {
      await archive.remove(body.id);
      return json(res, 200, { ok: true });
    }

    // ================= 知识库（v1 行为不变，经 ArtifactStore） =================
    // v2.15.0：多了「git 来源」这一类（见 engine/kbsource.js 与 docs/知识库-git来源-契约.md）
    if (req.method === 'GET' && pathname === '/api/kb/list') {
      const kbData = await artifacts.loadKb(q.get('repo') || '');
      kbData.docs = kbData.docs || [];
      return json(res, 200, {
        docs: kbData.docs.map(d => ({
          id: d.id, name: d.name, chars: d.content.length, addedAt: d.addedAt,
          sourceId: d.sourceId || null, branch: d.branch || null
        })),
        sources: (kbData.sources || []).map(s => ({
          id: s.id, url: s.url, subdir: s.subdir, addedAt: s.addedAt,
          activeBranch: s.activeBranch || '', branches: s.branches || {}
        }))
      });
    }
    if (req.method === 'POST' && pathname === '/api/kb/add') {
      const { repo, name, content } = body;
      if (!repo || !content || !String(content).trim()) return json(res, 400, { error: '文档内容为空' });
      // v2.15.1：与 git 来源的同步共用一把仓库级锁 —— 否则「正在同步」时手工加一篇，
      // 两边的读-改-写会互相覆盖（并发用例 test/concurrency_test.js 覆盖这类丢更新）
      const r = await kbsource.withLock(repo, async () => {
        const kbData = await artifacts.loadKb(repo);
        kbData.docs = kbData.docs || [];
        const doc = {
          id: crypto.randomBytes(5).toString('hex'),
          name: (name || '未命名文档').slice(0, 80),
          content: String(content),
          addedAt: new Date().toISOString()
        };
        kbData.docs.push(doc);
        await artifacts.saveKb(repo, kbData);
        return { id: doc.id, total: kbData.docs.length };
      });
      try { if (kb && kb.bust) kb.bust(); } catch (e) { /* 忽略 */ }
      return json(res, 200, { ok: true, id: r.id, total: r.total });
    }
    if (req.method === 'POST' && pathname === '/api/kb/delete') {
      const { repo, id } = body;
      const total = await kbsource.withLock(repo, async () => {
        const kbData = await artifacts.loadKb(repo);
        kbData.docs = (kbData.docs || []).filter(d => d.id !== id);
        await artifacts.saveKb(repo, kbData);
        return kbData.docs.length;
      });
      try { if (kb && kb.bust) kb.bust(); } catch (e) { /* 忽略 */ }
      return json(res, 200, { ok: true, total });
    }

    // ---- v2.15.0：git 来源的增 / 同步 / 删 ----
    // 三者都会出网（clone / fetch），且写盘，权限按 reviewer；错误文案由 engine 层人话化后原样返回。
    if (req.method === 'POST' && pathname === '/api/kb/source/add') {
      const { repo, url, subdir } = body;
      if (!repo || !validateRepo(repo)) return json(res, 400, { error: '仓库无效' });
      if (!repoWhitelisted(repo, me)) return rejectOutsideRepo(res);
      try {
        const r = await kbsource.addSource({ repo, url, subdir });
        return json(res, 200, { ok: true, source: r.source, stats: r.stats });
      } catch (e) { return json(res, e.status || 500, { error: e.message }); }
    }
    if (req.method === 'POST' && pathname === '/api/kb/source/sync') {
      const { repo, id, branch } = body;
      if (!repo || !validateRepo(repo)) return json(res, 400, { error: '仓库无效' });
      if (!repoWhitelisted(repo, me)) return rejectOutsideRepo(res);
      try {
        const r = await kbsource.syncSource({ repo, id, branch });
        return json(res, 200, { ok: true, source: r.source, stats: r.stats });
      } catch (e) { return json(res, e.status || 500, { error: e.message }); }
    }
    if (req.method === 'POST' && pathname === '/api/kb/source/delete') {
      const { repo, id } = body;
      if (!repo || !validateRepo(repo)) return json(res, 400, { error: '仓库无效' });
      if (!repoWhitelisted(repo, me)) return rejectOutsideRepo(res);
      try {
        await kbsource.deleteSource({ repo, id });
        return json(res, 200, { ok: true });
      } catch (e) { return json(res, e.status || 500, { error: e.message }); }
    }

    // ================= 本地 agent 预检（v1 行为不变） =================
    if (req.method === 'POST' && pathname === '/api/agent/status') {
      // 安全（v2.6.30）：
      //  - body.token 一律忽略，只用服务端已保存的桥接 token —— 否则「指定一个攻击者控制的
      //    bridgeUrl + 让服务端带上真实 token 去请求」就把 token 外送了；
      //  - body.bridgeUrl 只允许本机回环（127.0.0.1 / localhost / ::1），其余直接 400。
      let override = null;
      if (body.agentOptions || body.bridgeUrl) {
        const bridgeUrl = String(body.bridgeUrl || '').replace(/\/+$/, '');
        if (bridgeUrl) {
          let host = '';
          try { host = new URL(bridgeUrl).hostname; } catch (e) { host = ''; }
          if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) {
            return json(res, 400, { error: '桥接地址只允许本机回环（127.0.0.1 / localhost / ::1）' });
          }
        }
        override = { bridgeUrl: bridgeUrl || undefined, options: body.agentOptions };
      }
      return json(res, 200, await agent.agentStatus(body.repo || '', override));
    }

    // ================= AI 交互：追问 / 实时解读 / 划词（v1 行为不变） =================
    if (req.method === 'POST' && pathname === '/api/ask') {
      const { key, hunkId, question, useKb } = body;
      const store = await loadStore(key);
      const ctx = store && store.contexts && store.contexts[hunkId];
      if (!ctx) return json(res, 400, { error: '找不到该处改动的上下文，请先生成或重新加载 diff' });
      const pre = store.hunks && store.hunks[hunkId];
      const threads = store.threads || {};
      const history = (threads[hunkId] || []).slice(-askHistoryMaxOf(llm))
        .map(t => `${t.q ? '问：' + t.q : '（实时解读）'}\n答：${t.a}`).join('\n\n');
      const repo = store.repo || body.repo;
      const kbRes = useKb && repo && !/^gitlab-mr:/.test(repo || '') ? await kb.buildBlock(repo, ctx.file + '\n' + ctx.diffText + '\n' + question, 2) : { block: '', used: 0 };
      // v2.19（T02）：追问的会话复用跟随「这份产物所属的组合」（见 reuseOfReview）
      const source = reviewSource(store, hunkId, body.sourceKind, body.findingIndex);
      const reuse = await reuseOfReview(store, presets, source.kind, source.presetId);
      const r = await answerForReview(store, repo, source.ids, (repoPath) => ({
        agentPayload: {
          kind: 'hunk', repoPath, filePath: ctx.file, header: ctx.header,
          diffText: ctx.diffText, sessionReuse: reuse,
          question: `${question}\n\n${AGENT_READ_DIRECTIVE}`,
          mrTitle: [store.base, store.target].filter(Boolean).join(' → ') + (store.mr ? ` · MR !${store.mr.iid}` : '')
        },
        messages: [
          { role: 'system', content: '你是资深代码评审助手，正在协助代码走读。请用中文简洁、准确地回答，基于给出的 diff、说明与参考资料，不确定就明说，不要编造。' },
          {
            role: 'user',
            content: `文件：${ctx.file}\n位置：${ctx.header}\n\n【diff】\n${ctx.diffText}\n` +
              (truncatedNote(ctx.truncated, ctx.lines) ? truncatedNote(ctx.truncated, ctx.lines) + '\n' : '') +
              (pre ? `【已有说明】\n${pre.body}\n` : '') +
              (kbRes.block || '') +
              (history ? `【之前的问答】\n${history}\n\n` : '') +
              `【用户问题】${question}`
          }
        ]
      }));
      threads[hunkId] = [...(threads[hunkId] || []), { q: question, a: r.answer, via: r.via, at: new Date().toISOString() }];
      store.threads = threads;
      await saveStore(key, store);
      return json(res, 200, { answer: r.answer, via: r.via, agent: r.agent, warning: r.warning });
    }
    if (req.method === 'POST' && pathname === '/api/explain') {
      const { key, hunkId, useKb } = body;
      const store = await loadStore(key);
      const ctx = store && store.contexts && store.contexts[hunkId];
      if (!ctx) return json(res, 400, { error: '找不到该处改动的上下文' });
      const repo = store.repo || body.repo;
      const kbRes = useKb && repo && !/^gitlab-mr:/.test(repo || '') ? await kb.buildBlock(repo, ctx.file + '\n' + ctx.diffText, 2) : { block: '', used: 0 };
      const source = reviewSource(store, hunkId);
      const reuse = await reuseOfReview(store, presets, source.kind, source.presetId);   // v2.19（T02）
      const r = await answerForReview(store, repo, source.ids, (repoPath) => ({
        agentPayload: {
          kind: 'hunk', repoPath, filePath: ctx.file, header: ctx.header, diffText: ctx.diffText,
          sessionReuse: reuse,
          mrTitle: [store.base, store.target].filter(Boolean).join(' → ') + (store.mr ? ` · MR !${store.mr.iid}` : '')
        },
        messages: [
          { role: 'system', content: '你是资深代码评审助手。用中文输出四段：改动逻辑 / 为什么这样改 / 影响面 / 风险点。只基于给出的代码与参考资料判断，不确定就明说，不要编造。' },
          { role: 'user', content: `文件：${ctx.file}\n位置：${ctx.header}\n\n${kbRes.block || ''}${ctx.diffText}` }
        ]
      }));
      const threads = store.threads || {};
      threads[hunkId] = [...(threads[hunkId] || []), { q: null, a: r.answer, via: r.via, at: new Date().toISOString() }];
      store.threads = threads;
      await saveStore(key, store);
      return json(res, 200, { answer: r.answer, via: r.via, agent: r.agent, warning: r.warning });
    }
    if (req.method === 'POST' && pathname === '/api/sel-explain') {
      const { key, selId, file, lines, hunkHeader, code, hunkContext, useKb } = body;
      const store = ensureStoreShape(await loadStore(key) || {});
      if (!code || !String(code).trim()) return json(res, 400, { error: '选区内容为空' });
      const repo = store.repo || body.repo;
      const kbRes = useKb && repo && !/^gitlab-mr:/.test(repo || '') ? await kb.buildBlock(repo, `${file || ''}\n${code}`, 2) : { block: '', used: 0 };
      const source = reviewSource(store, body.hunkId);
      const reuse = await reuseOfReview(store, presets, source.kind, source.presetId);   // v2.19（T02）
      const toolIds = source.ids;
      const r = await answerForReview(store, repo, toolIds, (repoPath) => ({
        agentPayload: {
          kind: 'selection', repoPath, filePath: file, header: lines,
          diffText: code, selectionText: code, sessionReuse: reuse,
          // v2.15.30：agent 必须自己去仓库核对（用户要求：不能只看选中片段）
          question: AGENT_READ_DIRECTIVE,
          mrTitle: [store.base, store.target].filter(Boolean).join(' → ') + (store.mr ? ` · MR !${store.mr.iid}` : '')
        },
        messages: [
          {
            role: 'system', content: '你是资深代码走读助手，正在陪开发逐段阅读一次分支改动。用户会选中 diff 里的几行代码，' +
              '你要针对这几行讲清业务语义，而不是复述语法。用中文输出四段，每段一行、以粗体小标题开头：\n' +
              '**这段在做什么** / **在链路中的位置** / **边界与异常** / **需要留意**。' +
              '只依据给出的代码与参考资料；不清楚就写"无法确定，需要看 X"，不要编造。'
          },
          {
            role: 'user', content: [
              `文件：${file}`, lines ? `选中行：${lines}` : '', hunkHeader ? `所在 hunk：${hunkHeader}` : '',
              '', '【选中的代码（+ 新增行 / - 删除行 / 空格为上下文）】', code,
              // v2.15.30：原来这里写「完整改动」，但客户端只带该 hunk 的前若干行 —— 措辞改真，
              // 并把「共多少行、给你的是前多少行」说清楚，避免模型以为看到了全部。
              hunkContext ? `\n【该处改动的上下文（可能已截断）】\n${hunkContext}` : '',
              (hunkContext ? truncatedNote(body.hunkTruncated, body.hunkShown) : ''),
              kbRes.block || '', '', '请针对【选中的代码】作答；需要引用上下文时以【该处改动的上下文】为据，不要臆造未提供的内容。'
            ].filter(x => x !== '').join('\n')
          }
        ]
      }));
      const sels = store.sels || {};
      const prev = sels[selId] || { thread: [] };
      sels[selId] = {
        file, lines, hunkHeader, hunkId: body.hunkId, code, toolIds, sourcePresetId: source.presetId,
        // v2.15.30：把改动的上下文一起存下来 —— 原来只存 code，导致「划词后的追问」
        // 完全看不到这处改动的其余部分（用户反馈的核心问题）。
        hunkContext: hunkContext || '',
        thread: [...(prev.thread || []), { q: null, a: r.answer, via: r.via, at: new Date().toISOString() }]
      };
      store.sels = sels;
      if (key) await saveStore(key, store);
      return json(res, 200, { answer: r.answer, via: r.via, agent: r.agent, warning: r.warning, kbUsed: kbRes.used });
    }
    if (req.method === 'POST' && pathname === '/api/sel-ask') {
      const { key, selId, question, useKb } = body;
      const store = ensureStoreShape(await loadStore(key) || {});
      const sel = store.sels && store.sels[selId];
      if (!sel) return json(res, 400, { error: '找不到这段选区，请重新选中代码' });
      if (!question || !String(question).trim()) return json(res, 400, { error: '问题为空' });
      const repo = store.repo || body.repo;
      const history = (sel.thread || []).slice(-askHistoryMaxOf(llm))
        .map(t => `${t.q ? '问：' + t.q : '（首次解读）'}\n答：${t.a}`).join('\n\n');
      const kbRes = useKb && repo && !/^gitlab-mr:/.test(repo || '') ? await kb.buildBlock(repo, `${sel.file || ''}\n${sel.code}\n${question}`, 2) : { block: '', used: 0 };
      const source = sel.hunkId ? reviewSource(store, sel.hunkId) : { ids: null };
      const reuse = await reuseOfReview(store, presets, source.kind, sel.sourcePresetId ?? source.presetId);   // v2.19（T02）
      const r = await answerForReview(store, repo, 'toolIds' in sel ? sel.toolIds : source.ids, (repoPath) => ({
        agentPayload: {
          kind: 'selection', repoPath, filePath: sel.file, header: sel.lines,
          diffText: sel.code, selectionText: sel.code, sessionReuse: reuse,
          // 追问也要求 agent 回仓库核对（含选择文本本身 + 用户的追问 + 硬要求）
          question: `${question}\n\n${AGENT_READ_DIRECTIVE}`,
          mrTitle: [store.base, store.target].filter(Boolean).join(' → ') + (store.mr ? ` · MR !${store.mr.iid}` : '')
        },
        messages: [
          { role: 'system', content: '你是资深代码走读助手，围绕用户选中的这几行代码回答问题。用中文，简洁准确，落到具体的变量、条件、调用关系上；依据不足就明说，不要编造。' },
          {
            role: 'user',
            content: `文件：${sel.file || '未知'}\n${sel.lines ? '选中行：' + sel.lines + '\n' : ''}` +
              (sel.hunkHeader ? `所在 hunk：${sel.hunkHeader}\n` : '') +
              `\n【选中的代码】\n${sel.code}\n` +
              (sel.hunkContext ? `\n【该处改动的上下文（可能已截断）】\n${sel.hunkContext}\n` : '') +
              (kbRes.block || '') +
              (history ? `\n【之前的问答】\n${history}\n` : '') +
              `\n【用户问题】${question}` +
              '\n\n（回答以【选中的代码】为准；需要引用周边实现时以【该处改动的上下文】为据，' +
              '不要臆造未提供的内容；关键位置写成 文件:行。）'
          }
        ]
      }));
      sel.thread = [...(sel.thread || []), { q: question, a: r.answer, via: r.via, at: new Date().toISOString() }];
      if (key) await saveStore(key, store);
      return json(res, 200, { answer: r.answer, via: r.via, agent: r.agent, warning: r.warning, kbUsed: kbRes.used });
    }

    // ================= v2.17：按项目保存的默认工具（说明/检查各一份勾选结果） =================
    // 落盘：<dataDir>/projects/<repoHash>.json —— 内容 { repo, repoHash, tools:{explain,check}, prefs:{…}, updatedAt }
    // v2.20（T03a）：POST 从「整体覆盖」改成「部分更新」，GET 的 tools / prefs 各自独立成段 ——
    // 否则前端只存 prefs 时会把 tools 清空（反之亦然），这是最典型的静默数据丢失。
    // 为什么放服务端而不是 localStorage：同一个人换机器/换浏览器还要再勾一次；团队里同一仓库
    // 的默认组合本来就是「这个项目该怎么评」的一部分，应该跟着站点工作目录一起备份。
    if (pathname === '/api/project-defaults') {
      const projDir = () => path.join((site && typeof site.getDataDir === 'function') ? site.getDataDir() : require('os').tmpdir(), 'projects');
      // 路径穿越防护：文件名只由 repoHash 生成，且必须是 12 位小写十六进制
      const fileOf = (hash) => {
        if (!/^[0-9a-f]{12}$/.test(String(hash))) throw new Error('repoHash 不合法');
        const dir = projDir();
        const p = path.resolve(dir, hash + '.json');
        if (!p.startsWith(path.resolve(dir) + path.sep)) throw new Error('产物路径越界（拒绝访问）');
        return p;
      };
      const readOne = (hash) => {
        try { return JSON.parse(fs.readFileSync(fileOf(hash), 'utf8')); } catch (e) { return null; }
      };
      // 原子写（tmp + rename）：与 saveSettings 同因 —— 半截 JSON 会丢掉整份默认值
      const writeOne = (hash, obj) => {
        const p = fileOf(hash);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        const tmp = p + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
        fs.renameSync(tmp, p);
      };
      // 保存/读取的 tools 统一成 {explain:[], check:[]}（缺字段补空数组，非法内容一律当空）
      const shapeTools = (t) => {
        const src = (t && typeof t === 'object') ? t : {};
        const pick = (v) => (Array.isArray(v) ? v.map(x => String(x == null ? '' : x)).filter(Boolean) : []);
        return { explain: pick(src.explain), check: pick(src.check) };
      };
      // v2.20（T03a）：按仓库的界面偏好。此前这些值只在浏览器 localStorage 里，换机器 /
      // 换浏览器 / 清缓存就全没了；「跳过哪些目录」「文档改动要不要生成流程图」其实属于
      // 「这个仓库该怎么评」，应该跟站点数据目录一起备份，所以挪到服务端。
      //
      // 服务端 allowlist：白名单外的键一律丢弃（不认识的字段绝不落盘），
      // 且每个字段都做长度 / 类型收敛 —— 前端传什么都写不坏这份文件。
      const shapePrefs = (p) => {
        if (!p || typeof p !== 'object') return null;
        const s = (v, max) => String(v == null ? '' : v).slice(0, max);
        const b = (v) => !!v;
        // 组合 id 只校验「格式」，不校验组合是否存在：组合被删是正常情况，
        // 前端有三级回落（组合 → 全局默认 → 内置默认），服务端卡死反而加载不出来。
        const pid = (v) => { const t = String(v == null ? '' : v).trim(); return presetCore.PRESET_ID_RE.test(t) ? t : ''; };
        return {
          skipDirs: s(p.skipDirs, 1000).trim(),
          skipNonCode: b(p.skipNonCode),
          flowchart: b(p.flowchart),
          // 缺省为 true：老版本没有这个键，语义上「文档改动也生成流程图」是原来的默认行为
          flowchartForDocs: p.flowchartForDocs === undefined ? true : b(p.flowchartForDocs),
          presetExplain: pid(p.presetExplain),
          presetCheck: pid(p.presetCheck)
        };
      };

      if (req.method === 'GET' && pathname === '/api/project-defaults') {
        const repo = String(q.get('repo') || '').trim();
        // MR 评审：repo 是逻辑标识，本机没有这个仓库 —— 跳过「路径校验 + 白名单」，
        // 按逻辑标识算 hash（artifacts.repoHash 对逻辑标识不做 path.resolve）。
        // 此前这里直接 validateRepo('gitlab-mr:…') → 400，MR 态的「项目默认工具」永远加载不到。
        if (!isLogicalRepoId(repo)) {
          if (!validateRepo(repo)) return json(res, 400, { error: '仓库无效' });
          if (!repoWhitelisted(repo, me)) return rejectOutsideRepo(res);
        }
        const hash = artifacts.repoHash(repo);
        const obj = activeActive ? await deps.meta.get('projectDefaults', hash) : readOne(hash);
        // 没有默认值不是错误：tools / prefs **各自独立**返回 null（前端据此用「全局默认」）。
        // 两者绝不能合成一个 null —— 某仓库可能只存过 tools 没存过 prefs，合成的话前端会
        // 误判「这仓库什么都没有」→ 回头把已有的 tools 覆盖掉（静默数据丢失，最难查）。
        if (!obj) return json(res, 200, { tools: null, prefs: null });
        // 防篡改：文件里的 repoHash 必须是同一仓库重算出来的值，否则当作没有
        if (String(obj.repoHash || '') !== hash) return json(res, 200, { tools: null, prefs: null });
        return json(res, 200, {
          repo: obj.repo || (isLogicalRepoId(repo) ? repo : path.resolve(repo)),
          repoHash: hash,
          tools: obj.tools === undefined || obj.tools === null ? null : shapeTools(obj.tools),
          prefs: obj.prefs === undefined || obj.prefs === null ? null : shapePrefs(obj.prefs),
          updatedAt: obj.updatedAt || null
        });
      }
      if (req.method === 'POST' && pathname === '/api/project-defaults') {
        const repo = String((body && body.repo) || '').trim();
        if (!isLogicalRepoId(repo)) {   // MR 逻辑标识：同 GET，无本地仓库可校验
          if (!validateRepo(repo)) return json(res, 400, { error: '仓库无效' });
          if (!repoWhitelisted(repo, me)) return rejectOutsideRepo(res);
        }
        // repoHash 一律服务端重算（不信客户端传的）—— 否则可以拿着 A 仓库的 hash 覆盖 B 的默认值
        const hash = artifacts.repoHash(repo);
        // 【关键】部分更新：只有 body 里**真的出现过**的键才覆盖，其余从磁盘上的现值继承。
        // 早先这里是整体覆盖（一次 POST 写全 {tools}），前端只存 prefs 时就会把 tools 清空 ——
        // 静默数据丢失：界面上没有任何报错，下次打开默认勾选全没，极难定位。
        const hasKey = (k) => Object.prototype.hasOwnProperty.call(body || {}, k);
        const out = {
          // 逻辑标识原样存（不要 path.resolve，否则会写成 /…/app/gitlab-mr:1!1 这种假路径）
          repo: isLogicalRepoId(repo) ? repo : path.resolve(repo),
          repoHash: hash,
          updatedAt: new Date().toISOString()
        };
        if (hasKey('tools')) {
          const fit = shapeTools(body.tools);
          for (const kind of ['explain', 'check']) {
            const norm = engineTools.normalizeToolIds(fit[kind], kind);
            if (norm.error) return json(res, 400, { error: norm.error });
            const ids = norm.ids || [];
            if (ids.length) {
              const picked = pickToolEntries(ids);
              if (picked.missing.length) return json(res, 400, engineTools.unavailable(picked.missing[0]));
            }
            fit[kind] = ids;
          }
          out.tools = fit;
        }
        if (hasKey('prefs')) out.prefs = shapePrefs(body.prefs);
        async function saveDefaults() {
          const cur = activeActive ? await deps.meta.get('projectDefaults', hash) : readOne(hash);
          for (const field of ['tools', 'prefs']) {
            if (!hasKey(field) && cur?.[field] !== undefined) out[field] = cur[field];
          }
          if (activeActive) await deps.meta.put('projectDefaults', { ...out, id: hash });
          else writeOne(hash, out);
        }
        try {
          if (activeActive) await deps.meta.locks.run('projectDefaults', hash, saveDefaults);
          else await saveDefaults();
        }
        catch (e) { return json(res, 500, { error: '保存默认工具失败：' + String(e.message).slice(0, 120) }); }
        // 回包与 GET 同形（缺哪段就 null）：前端拿到 POST 的结果可以直接当缓存用，
        // 不必再区分「没存过」和「存成了空」。
        return json(res, 200, {
          repo: out.repo,
          repoHash: hash,
          tools: out.tools === undefined || out.tools === null ? null : shapeTools(out.tools),
          prefs: out.prefs === undefined || out.prefs === null ? null : out.prefs,
          updatedAt: out.updatedAt
        });
      }
      return json(res, 405, { error: '该方法不支持' });
    }

    // ================= v2.16.0：API/MCP 外部触发的查询接口（viewer 登录即可） =================
    if (req.method === 'GET' && pathname === '/api/external/status') {
      const r = await trigger.jobStatus({ repo: q.get('repo'), base: q.get('base'), target: q.get('target'), key: q.get('key') });
      return json(res, 200, r);
    }
    if (req.method === 'GET' && pathname === '/api/external/findings') {
      const r = await trigger.findingsQuery({
        repo: q.get('repo'), base: q.get('base'), target: q.get('target'), key: q.get('key'),
        severity: q.get('severity'), status: q.get('status'), limit: q.get('limit')
      });
      return json(res, 200, r);
    }
    async function sendReviewHistory() {
      const r = await trigger.historyQuery({ repo: q.get('repo'), base: q.get('base'), target: q.get('target'), key: q.get('key') });
      return json(res, 200, r);
    }
    async function sendReviewVersion() {
      const r = await trigger.reviewVersion({ key: q.get('key'), version: q.get('version') });
      if (!r.ok) return json(res, r.code || 400, { error: r.error });
      return json(res, 200, reviewForReader(r.store, me, req));
    }
    if (req.method === 'GET' && pathname === '/api/external/history') {
      return sendReviewHistory();
    }
    if (req.method === 'GET' && pathname === '/api/external/review-version') {
      return sendReviewVersion();
    }
    if (req.method === 'GET' && pathname === '/api/report/versions') {
      return q.has('version') ? sendReviewVersion() : sendReviewHistory();
    }
    if (req.method === 'POST' && pathname === '/api/external/estimate') {
      // v2.18：组合需要用户上下文（可见性），ctx 一起传下去；失败时 reason/missing 原样透出
      const r = await trigger.estimate(body, { user: me });
      if (!r.ok) return respondTrigger(res, r);
      const est = Object.assign({}, r.estimate);
      if (r.warnings && r.warnings.length) est.warnings = r.warnings;
      if (r.preset) est.preset = r.preset;
      return json(res, 200, est);
    }

    // ================= v2.18：评审组合（Review Preset） =================
    // 读：调用者可见集合（personal 只出本人的、team 全员可见）→ viewer
    // 写：developer 起；team 范围在 handler 内二次判定「必须 admin+」（跨人可见的公共配置）
    if (req.method === 'GET' && pathname === '/api/presets') {
      if (!presets) return json(res, 500, { error: '评审组合功能未启用（服务端未装配 presets）' });
      return json(res, 200, { presets: await presets.listDtos(me) });
    }
    if (req.method === 'POST' && pathname === '/api/presets/save') {
      const r = await savePresetOf(body, me);
      return json(res, r.code, r.body);
    }
    if (req.method === 'POST' && pathname === '/api/presets/delete') {
      const r = await deletePresetOf(body, me);
      return json(res, r.code, r.body);
    }

    return json(res, 404, { error: 'API 不存在：' + pathname });
  }

  // webhook 幂等记录用的元数据助手（依赖注入的 metaRepo）
  // v2.6.33（加固 2）：put 改为 async 并 await（此前「写不 await」，并发窗口内幂等记录丢失）；
  // 同步实现（json/sqlite）await 同步值同样成立，异步实现（postgres）真正串行化。
  function metaRepoGet(col, id) { return deps.meta && deps.meta.get(col, id); }
  async function metaRepoPut(col, obj) {
    if (activeActive) return deps.meta.put(col, obj);
    try { if (deps.meta) await deps.meta.put(col, obj); }
    catch (e) { /* 落盘失败不阻断主流程（webhookClaim 内的占位写除外，那里直接调用并让错误冒泡） */ }
  }
  async function metaRepoDelete(col, id) {
    try { if (deps.meta && typeof deps.meta.delete === 'function') await deps.meta.delete(col, id); }
    catch (e) { /* 忽略：清理失败不影响主流程 */ }
  }

  // =========================================================================
  // v2.20（回链）：GitLab ↔ 平台的深链
  // =========================================================================

  const settling = new Map();
  const registrationTimers = new Map();
  async function withReviewLock(key, action) {
    if (activeActive) return deps.meta.locks.run('review', key, action);
    const prior = settling.get(key) || Promise.resolve();
    const next = prior.then(action, action);
    settling.set(key, next);
    try { return await next; } finally { if (settling.get(key) === next) settling.delete(key); }
  }

  // 进程可能在任务终态落盘之后、发布收尾之前退出。启动恢复时补做这一轮收尾。
  async function recoverReviewRounds() {
    for (const event of await metaRepoList('webhookSeen')) {
      if (!event.round || !event.jobId || event.finishedRound) continue;
      try {
        const job = await queue.get(event.jobId);
        if (job && queue.terminalIsPersisted(job)) await settleReviewRound(job);
      } catch (e) {
        console.error('[gitlab] 恢复评审收尾失败：' + event.jobId + ' ' + e.message);
      }
    }
  }

  async function settleReviewRound(job) {
    const p = job?.payload || {}, key = p.key, round = p.historyRound;
    if (!key || !(p.mr || p.parentJobId || p.webhookEvent)) return;
    // Serialize notifications per artifact. Re-read membership inside the lock.
    return withReviewLock(key, async () => {
      const rows = await queue.reviewJobsByKey(key);
      const members = rows.filter(j => round ? j.payload?.historyRound === round : j.id === job.id);
      const root = members.find(j => j.payload?.mr && ['generate', 'findings'].includes(j.type));
      if (!root) return;
      const eventId = p.webhookEvent || members.find(j => j.payload?.webhookEvent)?.payload.webhookEvent;
      let event = eventId ? await metaRepoGet('webhookSeen', eventId) : null;
      if (activeActive && event?.state === 'running' && event.jobId && event.round === round) {
        const registration = await pgClaims.recoverRegistration(deps.meta, eventId);
        if (registration.wait) {
          if (!registrationTimers.has(eventId)) registrationTimers.set(eventId, setTimeout(() => {
            registrationTimers.delete(eventId);
            settleReviewRound(job).catch(e => console.error('[gitlab] 恢复未封定的评审轮次失败：' + e.message));
          }, registration.wait).unref());
          return;
        }
        event = registration.event;
      }
      if (registrationTimers.has(eventId)) {
        clearTimeout(registrationTimers.get(eventId));
        registrationTimers.delete(eventId);
      }
      if (eventId && (!event?.jobId || event.finishedRound || event.round !== round)) return;
      if (event?.jobs?.some(j => !members.some(m => m.id === j.id))) return;
      if (!members.every(j => queue.terminalIsPersisted(j))) return;
      const started = members.map(j => j.payload?.historyStartedAt || j.createdAt).filter(Boolean).sort()[0];
      if (rows.some(j => j.payload?.mr && ['generate', 'findings'].includes(j.type) &&
        j.payload.historyRound !== round && (j.payload.historyStartedAt || j.createdAt) > started)) return;
      const membership = members.map(j => j.id).sort().join(',');
      if (!event && (await metaRepoGet('mrSettledRounds', key))?.membership === membership) return;
      const failed = members.filter(j => j.error || j.status === 'failed' || j.partial?.failed);
      const failureCount = failed.reduce((sum, j) => sum + (Number(j.partial?.failed) || 1), 0) + (event?.failures?.length || 0);
      const canceled = members.find(j => j.status === 'canceled');
      const abandoned = members.find(j => j.status === 'abandoned');
      const ok = !failureCount && !canceled && !abandoned;
      const partial = failed.some(j => j.partial?.failed) || members.some(j => j.status === 'done' && !failed.includes(j));
      const taskState = failureCount ? (partial ? ts.STATE.PARTIALLY_FAILED : ts.STATE.BLOCKED)
        : abandoned ? ts.STATE.ABANDONED : canceled ? ts.STATE.CANCELED : ts.STATE.COMPLETED;
      const reason = [ts.conclusionText(taskState, { failedCount: failureCount, reason: failed[0]?.error || event?.failures?.[0]?.error }),
        taskState === ts.STATE.PARTIALLY_FAILED && (failed[0]?.error || event?.failures?.[0]?.error)].filter(Boolean).join(' · ');
      const result = await publishReviewConclusion({ key, round, jobId: event?.jobId || job.id, taskState,
        ok, reason, originBase: event?.base, headSha: event?.headSha || root.payload.headSha, owner: event?.instanceId || root.payload.mr.instanceId });
      if (result.skipped) return;
      if (!event) await metaRepoPut('mrSettledRounds', { id: key, membership });
      else await metaRepoPut('webhookSeen', {
        ...event, taskState, conclusion: reason, finishedRound: true, ...publicationView(result)
      });
    });
  }

  // 评审跑完/失败后，把那条「已开始评审」的评论编辑成结论。
  // 由 server.js 的任务收尾钩子调用（api 不订阅队列完成事件 —— 那是装配层的事）。
  // 开始消息发布失败时，终态仍独立发布，并记录需要补发的部分。
  async function webhookReviewDone(info) {
    if (activeActive && info?.key) return withReviewLock(info.key, () => publishReviewConclusion(info));
    return publishReviewConclusion(info);
  }

  async function publishReviewConclusion(info) {
    const x = info || {};
    const key = String(x.key || '');
    if (!/^[0-9a-f]{16}$/.test(key)) return { ok: false, error: 'key 不合法' };
    const store = await loadStore(key);
    if (!store) return { ok: true, skipped: true, reason: '产物不存在，无需同步' };
    // v2.20.4：不再要求「这次必须是 webhook 触发」—— 只要这份 MR 评审有变化，
    // 评论就该跟着最新结论走（手动重新生成 / 处置后同样要同步回 GitLab）。
    const mrOf = store.mr;
    if (!mrOf || !mrOf.projectId || mrOf.iid == null) {
      return { ok: true, skipped: true, reason: '这份产物不是 MR 评审，无需同步' };
    }
    // v2.23：实例从产物里取（唯一权威来源）；实例已被删除 → 跳过回写（历史评审仍可查看，Q2/F6）
    const mrInst = storedInstanceId(store);
    const instance = instances && mrInst ? await instances.get(mrInst) : null;
    if ((x.owner && x.owner !== mrInst) || (x.headSha && store.meta?.headSha && store.meta.headSha !== x.headSha))
      return { ok: true, skipped: true, reason: '产物已切换归属或提交' };
    if (instances && !instance?.enabled) return { ok: true, skipped: true, reason: '实例归属未确认、已停用或删除' };
    const fsum = findingsSummary(ensureStoreShape(store));
    // v2.20.8：带上「说明 / 检查」各自的进度，让 GitLab 上能看出跑到哪一步了
    const progress = await taskProgressOf(key, x.round);
    const body = backlink.noteBody({
      kind: x.ok === false ? 'failed' : 'done',
      state: x.taskState, conclusion: x.reason,
      base: gitlab?.backlinkBase ? gitlab.backlinkBase(instance, x.originBase)
        : instance?.publicBaseUrl || config.gitlab?.publicBaseUrl || x.originBase || '',
      key, jobId: x.jobId, mr: { iid: mrOf.iid },
      reason: x.reason,
      findings: fsum && fsum.total ? fsum : null,
      progress
    });
    return publication.publish(mrInst, mrOf, key, body);
  }

  /**
   * v2.20.8：取这份评审里「说明」「检查」最近一次任务，压成评论用的状态。
   * 用户诉求：「gitlab 上能不能有个进度说明，比如说进行中或者已完成这些」
   * 取不到就返回空对象 —— 评论退化成只有结论，不显示空进度。
   */
  async function taskProgressOf(key, round) {
    const out = {};
    try {
      if (!queue || typeof queue.listByKey !== 'function') return out;
      const rows = await queue.listByKey(key);
      const pick = (type) => {
        const list = (rows || []).filter(j => j && j.type === type && (!round || j.payload?.historyRound === round));
        // 优先「正在跑」，其次「排队中」，否则取最新一条。
        // v2.27：抢占之后旧任务会留下 canceled/abandoned 记录，若按「最新一条」直接取，
        // 刚入队的新任务反而看不到 —— 评论会显示上一轮「已取消」，与实际正在跑的事矛盾。
        const running = list.find(j => j.status === 'running' && !j.canceled && !j.abandoned);
        if (running) return running;
        const queued = list.find(j => j.status === 'pending');
        if (queued) return queued;
        return list.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0] || null;
      };
      const t1 = backlink.taskView(pick('generate'));
      const t2 = backlink.taskView(pick('findings'));
      if (t1) out.explain = t1;
      if (t2) out.findings = t2;
    } catch (e) { /* silent-ok: 进度取不到不影响结论同步 */ }
    return out;
  }

  /**
   * v2.21.0：把同一份结论写进 MR 描述顶部的固定区块。
   *
   * 为什么不用评论：GitLab MR 的讨论区是**时间正序**（旧在上、新在下），
   * 每推一次代码就会把我们的评论往下推一格；CE 版也没有评论置顶能力。
   * 描述区在页面最上方，且只改我们自己标记之间的内容 —— 用户正文一个字都不动。
   */
  async function syncMRDescription(instanceId, projectId, iid, body) {
    // 兼容旧签名 syncMRDescription(projectId, iid, body)：实例为空 → 走「默认解析规则」
    if (arguments.length === 3) { body = iid; iid = projectId; projectId = instanceId; instanceId = ''; }
    const inst = String(instanceId || '').trim();
    if (instances && !inst) return { ok: false, skipped: true, reason: '未确认实例归属' };
    const client = inst
      ? (gitlab && typeof gitlab.forInstance === 'function' ? gitlab.forInstance(inst) : null)
      : (gitlab && typeof gitlab.updateMRDescription === 'function' ? gitlab : null);
    if (!client || typeof client.updateMRDescription !== 'function') {
      // 实例被删除（Q2）或未装配：跳过，不让「描述同步」拖垮平台上的操作
      return { ok: false, skipped: true, reason: inst ? '该 MR 所属的 GitLab 实例已不存在，跳过描述同步' : '当前 GitLab 客户端不支持改描述' };
    }
    try {
      const cur = await client.getMR(projectId, iid);
      const before = String((cur && cur.description) || '');
      const after = mrdesc.applyBlock(before, body);
      if (after === before) return { ok: true, unchanged: true };
      const updated = await client.updateMRDescription(projectId, iid, after);
      if (updated?.ok === false) return { ok: false, error: updated.error || 'GitLab 未能更新 MR 描述' };
      return { ok: true, unchanged: false, hadBlock: mrdesc.hasBlock(before) };
    } catch (e) {
      // 权限不足 / 网络 / 描述被锁：都不影响平台上的评审结果
      return { ok: false, error: (e && e.message) || String(e) };
    }
  }

  /**
   * v2.20.4：平台上任何「改动评审结果」的动作之后，把结果同步回 GitLab 那一条评论。
   * 调用点：发现处置（采纳/驳回）、重新生成说明、重新运行检查。
   * 失败只记日志 —— 用户在平台上的操作已经成功了，不能因为 GitLab 挂了就回滚。
   */
  async function syncMrNote(key, opts) {
    if (!key) return null;
    try { return await webhookReviewDone(Object.assign({ key }, opts || {})); }
    catch (e) { return { ok: false, error: (e && e.message) || String(e) }; }
  }

  return { handleApi, readBody, json, webhookReviewDone, settleReviewRound, recoverReviewRounds };
}

module.exports = { createApi, safeJson, isFuncLine, diffFilesCached, _diffCache: diffCache, _repoFileIdxCache: repoFileIdxCache };
// 注：safeJson 供回归用例直接 require 求值；diffFilesCached / _diffCache / _repoFileIdxCache 仅供测试断言缓存行为，业务代码请走 createApi。
