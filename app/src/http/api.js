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
const { runGit, validateRepo, isLogicalRepoId, listBranches, detectDefaultBranch, isSafeRef, fileLines } = require('../core/git');
const { parseUnifiedDiff, decorateHunks, liteFile, staleInfo } = require('../core/diffparse');
const { normalizeHeader } = require('../core/anchor');
const { asBool, rank, atLeast } = require('../core/auth');
const {
  ensureStoreShape, findingsSummary, commentsSummary, threadComments,
  validateComment, validateFindings, validateFinding
} = require('../core/contract');
const { estimateFromFiles, PRICE } = require('../engine/cost');
// v2.14.0：走读旅程 —— 路由层只用到「顺序排列校验」与估算口径常量（纯函数，无副作用）
const {
  validateOrder, SKELETON_IN_TOKENS, PER_HUNK_IN_TOKENS, PER_HUNK_OUT_TOKENS, SKELETON_BATCH
} = require('../engine/journey');
const { parseSkipDirs, filterFiles, skipNote } = require('../core/pathfilter');
const { createMrStoreLocator } = require('../core/mrstores');   // MR 产物定位（api 与 trigger 共用）
const { createIntentPreparer } = require('../engine/intent');
const { createKbSource } = require('../engine/kbsource');   // v2.15.0：知识库的 git 来源
const { buildMarkdown, buildReportMd, buildReportHtml } = require('../report/report');
const { defaultDataDir: siteDefaultDataDir, hasMigratable, migrateData } = require('../core/site');
const worktree = require('../core/worktree');
// v2.17：工具选择（模型/agent 的 id、指纹与重复校验）与「多生成器择优」的成本口径
const engineTools = require('../engine/tools');
const explainpick = require('../engine/explainpick');
// v2.16.0：API/MCP 外部触发的触发服务层（REST 与 MCP 共用同一套核心逻辑）
const { createTriggerService } = require('../trigger/trigger');
// v2.18：评审组合（纯逻辑：校验 / 重名 / 可见性 / 引用失效 / DTO）；存储走 deps.presets
const presetCore = require('../core/presets');

// 版本号：包根目录的 VERSION（app/ 的上一级）。前端据此分辨「页面是不是旧版」。
const APP_VERSION = (() => {
  try { return fs.readFileSync(path.join(__dirname, '..', '..', '..', 'VERSION'), 'utf8').trim(); }
  catch (e) { return 'unknown'; }
})();
const STARTED_AT = new Date().toISOString();

function json(res, code, obj, headers) {
  const body = JSON.stringify(obj);
  // v2.15.28：把响应挂到 res 上，交给 server.js 在请求结束时统一写运行日志。
  // 不在这里直接写日志，是为了让「一条请求 = 一条日志」包含状态码与耗时（由 server.js 计时）。
  try { res._runlogRes = { status: code, body: obj }; } catch (e) { /* 忽略 */ }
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
      if (!buf) { req._runlogBody = {}; return resolve({}); }
      try {
        const parsed = JSON.parse(buf);
        req._runlogBody = parsed;      // v2.15.28：给运行日志留一份（日志层会打码 + 截断）
        resolve(parsed);
      }
      catch (e) {
        req._runlogBody = '（请求体不是合法 JSON，原长 ' + buf.length + '）';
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

// v2.6.33（加固 4）：/api/estimate 与 /api/generate 的成本评估改用缓存 diff。
// 口径与 engine/cost.js 的 estimateGeneration 完全一致（该文件不在本次改动范围），
// 区别只在「取 diff」这一步走 diffFilesCached；KB 检索量同样计入输入 token。
async function estimateCached(repo, base, target, { paths, hunkIds, useKb, kind, kb, kbBranchMap } = {}) {
  let files = diffFilesCached(repo, base, target);
  if (paths && paths.length) files = files.filter(f => paths.includes(f.path));
  if (hunkIds && hunkIds.length) {
    const want = new Set(hunkIds);
    files = files.map(f => Object.assign({}, f, { hunks: f.hunks.filter(h => want.has(h.id)) }))
      .filter(f => f.hunks.length);
  }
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

// 仓库文件清单缓存（v2.6.26：/api/code 按「只有文件名」的 loc 兜底定位时用）
// v2.6.33（加固 5）：缓存 key 从 repo|ref 改为 repo|ref@sha（先 rev-parse）——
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

// v2.6.29：追问 / 实时解读 / 划词解读，必须和「生成」读同一份代码。
// 生成走队列（explainer / detector 内已对齐 target），这几条是同步接口，在这里对齐一次：
// 本地已在该提交 → 直接读工作区；不一致 → 建临时检出，用完立刻删（不常驻磁盘）。
// 返回值就是原来那个 repoPath 语义：GitLab MR 模式没有本地仓库，给 null。
async function withAgentRepo(repo, ref, fn) {
  if (!repo || /^gitlab-mr:/.test(repo)) return fn(null);
  const key = 'ask-' + crypto.createHash('sha1').update(path.resolve(repo) + '|' + (ref || '')).digest('hex').slice(0, 10);
  const ws = await worktree.prepareAgentWorkspace({ repo, ref: ref || 'HEAD', key });
  try { return await fn(ws.dir); } finally { await worktree.releaseAgentWorkspace(ws); }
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

function createApi(deps) {
  const { artifacts, queue, llm, kb, agent, config, appTitle, rules, gitlab, archive, auth, site, bench, critic, runlog } = deps;
  // v2.16.0：触发服务层（REST 与 MCP 共用）。server.js 会显式注入，缺省时这里自建（兼容直接调 createApi 的单测）。
  const trigger = deps.trigger || createTriggerService(deps);
  // v2.18：评审组合存储（server.js 注入）。未装配时 /api/presets* 明确 500，而不是静默返回空表。
  const presets = deps.presets || null;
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

  // ---- 关于产物：所有读写都经 ArtifactStore（个人模式 = 本地 JSON，格式兼容 v1） ----
  const loadStore = (key) => artifacts.loadReview(key);
  const saveStore = (key, store) => artifacts.saveReview(key, store);
  const storeKey = (repo, base, target) => artifacts.storeKey(repo, base, target);
  // MR 产物定位器（api 与 trigger 共用同一实现，见 core/mrstores.js）
  const mrStoreLocator = createMrStoreLocator({ artifacts, gitlab });

  // v2.15.6：会话 cookie 名跟随实例（默认带端口），避免同机多实例互相顶掉登录态
  function setSessionCookie(res, token) {
    const name = (auth && auth.cookieName) || 'crv_token';
    res.setHeader('Set-Cookie', `${name}=${token}; HttpOnly; Path=/; Max-Age=604800; SameSite=Lax`);
  }

  const currentUser = (req) => {
    if (auth && auth.userOf) {
      const u = auth.userOf(req);
      if (u) return u;
    }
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

  // ---- v2.11.0（P1）：本次改动背景的长度治理（实现在 engine/intent.js，可单测）----
  const intentPreparer = createIntentPreparer({
    llm,
    // site 在个别测试/嵌入场景可能没有：兜底到系统临时目录，保证不炸
    getDataDir: () => (site && typeof site.getDataDir === 'function' ? site.getDataDir() : require('os').tmpdir())
  });

  // v2.15.0：知识库 git 来源（克隆 / 按分支同步 / 预检）。
  // 克隆放站点工作目录的 kbgit/ 下；落盘后清掉 kb 的检索缓存（否则同步完还会读到旧文档）。
  const kbsource = createKbSource({
    artifacts,
    dataDir: () => (site && typeof site.getDataDir === 'function' ? site.getDataDir() : require('os').tmpdir()),
    onSaved: () => { try { if (kb && typeof kb.bust === 'function') kb.bust(); } catch (e) { /* 忽略 */ } }
  });

  // v2.15.4：同一份评审同时只允许一个任务在跑。
  // 之前再点一次「生成」会真的并行跑两个（队列 concurrency=2）：成本翻倍、两个进度框，
  // 而且两个任务都是「读最新产物 → 整份写回」，并发写会互相覆盖（丢更新）。
  async function activeJobOf(key) {
    if (!key || typeof queue.listByKey !== 'function') return null;
    try {
      const rows = await queue.listByKey(key, { activeOnly: true });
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
  const repoWhitelisted = (repo, req) => {
    if (!(auth && auth.enabled)) return true;                       // 个人模式：行为完全不变
    const sec = (config && config.security) || {};
    if (asBool(sec.allowOutsideCodeDir, false)) return true;        // 显式放宽
    const u = currentUser(req);
    if (rank(u && u.role) >= rank('developer')) return true;        // developer 及以上不受限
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

  // ---- v2.6.33（加固 2）：webhook 幂等并发安全 ----
  // 此前是「先查后写且写不 await」，两个并发 webhook 会重复自动评审同一 MR（双倍花费）。
  // 现在三层防护：① 进程内 in-flight 互斥；② 先 await 占位写（state:'running'）再执行、
  // 完成后再写 state:'done'；③ 执行失败删除占位，同一事件后续重发可重试。
  // 崩溃残留的 running 记录超过 30 分钟视为过期，允许新事件接管。
  const WEBHOOK_STALE_MS = 30 * 60 * 1000;
  const webhookInFlight = new Set();
  async function webhookClaim(idem) {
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
      if (!stale) { webhookInFlight.delete(idem); return { dup: true }; }
    }
    try {
      // 占位写必须真正落盘成功才放行（此处的失败要让请求 502，而不是静默失去幂等性）
      await deps.meta.put('webhookSeen', { id: idem, at: new Date().toISOString(), state: 'running' });
    } catch (e) {
      webhookInFlight.delete(idem);
      throw e;
    }
    return { claimed: true };
  }
  const webhookRelease = (idem) => { webhookInFlight.delete(idem); };

  async function handleApi(req, res, pathname, body, user) {
    const q = new URL(req.url, 'http://x').searchParams;
    const me = user || currentUser(req);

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
        if ((st === 'missing' || st === 'empty') && hasMigratable(curDataDir)) {
          ensureDir(newDataDir);
          migrateData(curDataDir, newDataDir);
        }
      }
      try {
        ensureDir(newDataDir);
        ensureDir(newCodeDir);
      } catch (e) {
        return json(res, 400, { error: '目录创建失败：' + e.message });
      }
      site.switchTo(newDataDir, newCodeDir);
      return json(res, 200, { ok: true, dataDir: newDataDir, codeDir: newCodeDir });
    }

    // ================= 认证与用户（M1 / v2.3 个人模式也登录） =================
    // 引导状态：enabled（是否要登录）+ needSetup（用户表为空 → 首个注册者成为所有者）+ allowSignup（是否开放自助注册）
    const authFlags = () => {
      const enabled = !!(auth && auth.enabled);
      return {
        enabled,
        needSetup: enabled ? auth.needsSetup() : false,
        allowSignup: enabled ? !!auth.allowSignup : false
      };
    };
    if (req.method === 'GET' && pathname === '/api/auth/config') {
      return json(res, 200, authFlags());
    }
    // 版本自报：前端展示 + 排查「页面像是旧版/缺功能」（v2.6.10）
    if (req.method === 'GET' && pathname === '/api/version') {
      return json(res, 200, {
        app: 'argus-v2', version: APP_VERSION, node: process.version,
        pid: process.pid, startedAt: STARTED_AT,
        uptimeSec: Math.round(process.uptime())
      });
    }
    if (req.method === 'POST' && pathname === '/api/auth/login') {
      if (!(auth && auth.enabled)) return json(res, 200, { ok: true, user: { username: 'local', displayName: '本地模式', role: 'owner' }, enabled: false });
      // v2.6.33（加固 10）：带上客户端 IP —— auth 内做「同一 IP+用户名 连续失败 5 次锁 10 分钟」的限流
      const ip = (req.socket && req.socket.remoteAddress) || '';
      const r = auth.login(body.username, body.password, ip);
      if (!r.ok) return json(res, 401, { error: r.error });
      setSessionCookie(res, r.token);
      // v2.16.0：外部调用方拿 token 走 Authorization: Bearer（与 register 已有 token 字段对齐；前端只用 cookie，无影响）
      return json(res, 200, { ok: true, token: r.token, user: r.user, ...authFlags() });
    }
    if (req.method === 'POST' && pathname === '/api/auth/register') {
      // 自助注册：空表 → owner；否则 developer（allowSignup: false 时明确拒绝，不静默成功）
      if (!(auth && auth.enabled)) return json(res, 400, { ok: false, error: '当前为免登录模式，无需注册' });
      const r = auth.register({ username: body.username, password: body.password, displayName: body.displayName });
      if (!r.ok) return json(res, 400, { ok: false, error: r.error, code: r.code || null });
      setSessionCookie(res, r.token);
      return json(res, 200, { ok: true, token: r.token, user: r.user, ...authFlags() });
    }
    if (req.method === 'POST' && pathname === '/api/auth/logout') {
      if (auth && auth.enabled) auth.logout(auth.tokenOf(req));
      res.setHeader('Set-Cookie', (auth && auth.cookieName ? auth.cookieName : 'crv_token') + '=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax');
      return json(res, 200, { ok: true });
    }
    if (req.method === 'GET' && pathname === '/api/auth/me') {
      const flags = authFlags();
      // 登录模式下未登录 = user:null（前端据此弹登录框）；免登录模式回传 local 用户
      const meUser = flags.enabled ? (me && me.username !== 'local' ? me : null) : me;
      return json(res, 200, { ...flags, user: meUser });
    }
    if (req.method === 'GET' && pathname === '/api/users/list') {
      // 任何已登录用户（viewer 即可）都能拿成员列表：评论 @提及要用（sanitize 已剔除 salt/passHash）
      if (!(auth && auth.enabled)) return json(res, 200, { users: [], enabled: false });
      return json(res, 200, { users: auth.listUsers(), enabled: true });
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
      return usersDeny(auth.createUser(me, body));
    }
    if (req.method === 'POST' && pathname === '/api/users/update') {
      if (!(auth && auth.enabled)) return json(res, 400, { ok: false, error: AUTH_OFF_MSG });
      return usersDeny(auth.updateUser(me, body.id, {
        role: body.role, displayName: body.displayName, password: body.password, disabled: body.disabled
      }));
    }
    if (req.method === 'POST' && pathname === '/api/users/delete') {
      if (!(auth && auth.enabled)) return json(res, 400, { ok: false, error: AUTH_OFF_MSG });
      return usersDeny(auth.deleteUser(me, body.id));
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

    // ================= 设置（+ 多模型 reviewModels） =================
    if (req.method === 'GET' && pathname === '/api/settings') {
      const s = llm.loadSettings();
      if (s.apiKey) s.apiKey = s.apiKey.slice(0, 6) + '***'; // 接口脱敏（v2 安全设计）
      s.hasApiKey = !!s.apiKey;
      // v2.17：每条工具都要带稳定 id（老设置文件里没有 id → 服务端按指纹补算），
      // 前端勾选工具时只传 id，所以这里必须回传（否则用户勾完下次就打不开了）。
      s.reviewModels = (s.reviewModels || []).map((m) => {
        const o = Object.assign({}, m);
        if (o.apiKey) o.apiKey = o.apiKey.slice(0, 6) + '***';
        o.id = o.id || engineTools.modelIdOf(m);
        return o;
      });
      // 安全（v2.6.30）：桥接 token 同样脱敏；agentEnv 只回显键名（值掩成 ***），防密钥经设置接口泄漏
      if (s.agentToken) s.agentToken = s.agentToken.slice(0, 6) + '***';
      s.hasAgentToken = !!s.agentToken;
      if (s.agentEnv) s.agentEnv = maskEnvText(s.agentEnv);
      // v2.17 安全修复：此前 reviewAgents 里每条自己的 token / env **完全裸奔**（明文回显）。
      // 副 agent 的 token 整段掩成 ***（它通常就是桥接口令，没有"前 6 位"这种可展示的部分）；
      // env 与主 agent 同口径，只回显键名。POST 时按同一口径还原（见 restoreEnvText）。
      s.reviewAgents = (s.reviewAgents || []).map((a) => {
        const o = Object.assign({}, a);
        if (o.token) o.token = '***';
        if (o.env) o.env = maskEnvText(o.env);
        o.id = o.id || engineTools.agentIdOf(a);
        return o;
      });
      return json(res, 200, s);
    }
    if (req.method === 'POST' && pathname === '/api/settings') {
      const cur = llm.loadSettings();
      // 浅合并：部分字段提交不清掉其他配置（v1 前端全量提交不受影响）
      const next = Object.assign({}, cur, body);
      // 前端传回掩码 Key 时保留原值（不把 *** 写进设置）
      if (next.apiKey && /\*{3,}/.test(next.apiKey)) next.apiKey = cur.apiKey;
      // 安全（v2.6.30）：agentToken 同一机制 —— 回显的是掩码值，原样回传则保留原 token
      if (next.agentToken && /\*{3,}/.test(next.agentToken)) next.agentToken = cur.agentToken;
      // 安全（v2.6.30）：agentEnv 回显只有键名，把仍是 *** 的行还原为原值（新增/改值/删除照常生效）
      // 容错：有客户端会按 JSON 对象传（{KEY: 'value'}），先归一成 KEY=VALUE 多行文本，否则会被存成 "[object Object]"
      if (body.agentEnv !== undefined) {
        const envIn = (body.agentEnv && typeof body.agentEnv === 'object')
          ? Object.entries(body.agentEnv).map(([k, v]) => `${k}=${v}`).join('\n')
          : body.agentEnv;
        next.agentEnv = restoreEnvText(envIn, cur.agentEnv || '');
      }
      const curModels = cur.reviewModels || [];
      if (Array.isArray(body.reviewModels)) {
        next.reviewModels = body.reviewModels.map((m, i) => {
          const o = Object.assign({}, m);
          if (o.apiKey && /\*{3,}/.test(o.apiKey)) {
            const old = (o.id && curModels.find(x => x.id === o.id)) || curModels[i];
            o.apiKey = old ? old.apiKey : '';
          }
          // v2.17：缺 id 时按指纹补算（指纹含密钥摘要，换 key 就是另一个工具）
          o.id = o.id || engineTools.modelIdOf(o);
          return o;
        });
      } else {
        next.reviewModels = curModels; // 未提交模型清单时保持原状
      }
      // v2.2：多本地 agent 清单（未提交时保持原状）
      // v2.17：每条同样补 id，并按「掩码原样回传则保留原值」还原 token / env
      // （GET 已把 token 整段掩成 ***、env 只回显键名，不还原就会把 *** 存进设置）
      const curAgents = cur.reviewAgents || [];
      if (Array.isArray(body.reviewAgents)) {
        next.reviewAgents = body.reviewAgents.map((a, i) => {
          const o = Object.assign({}, a);
          // 兜底顺序：id 命中 → 数组下标。
          // 下标分支在真实链路上不可达：掩码只可能来自 GET /api/settings，而 GET 一定回 id。
          // 保留它是为了兼容「客户端自造带 *** 且无 id 的数组」，已知局限：可能把两条副 agent 的
          // token/env 还原到彼此身上（不外泄、不越权），故不为此改动主链路。
          const old = (o.id && curAgents.find(x => x.id === o.id)) || curAgents[i];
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
      } else {
        next.reviewAgents = curAgents;
      }
      // v2.2：LLM 仲裁开关（未提交时保持原状）
      if (body.arbitratorEnabled === undefined) next.arbitratorEnabled = !!cur.arbitratorEnabled;
      // v2.17：保存时禁止重复 —— 同 kind 内指纹唯一、副模型不与主模型同指纹、副 agent 不与主 agent 同指纹。
      // 冲突必须当场 400：否则同一个模型会被并行评审跑两遍（双倍费用、发现去重后仍带两份来源）。
      const dup = engineTools.findDuplicateTools({
        mainModel: next,
        models: next.reviewModels,
        // 主 agent 只在开启时参与评审；没开时它不构成"两条一样的东西"，不计入重复判定
        mainAgent: next.agentEnabled ? {
          bridgeUrl: next.agentBridgeUrl, agent: next.agentName, preset: next.agentPreset,
          model: next.agentModel, env: next.agentEnv, token: next.agentToken
        } : null,
        agents: next.reviewAgents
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
        const agents = (s.agentEnabled && agent) ? [{ name: '本地 agent（' + (s.agentName || 'auto') + '）' }] : [];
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
        bench.setLabel(String(body.key || ''), String(body.label || ''));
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
        const job = queue.enqueue('bench', { runId: run.id }, `评测台：${run.versions.length} 份报告对比评分`);
        return json(res, 200, { runId: run.id, jobId: job.id });
      }

      if (req.method === 'GET' && pathname === '/api/bench/list') {
        return json(res, 200, {
          runs: bench.listRuns().map(r => ({
            id: r.id, label: r.label, repo: r.repo, base: r.base, target: r.target,
            createdAt: r.createdAt, createdBy: r.createdBy, status: r.status,
            judgeType: r.judge && r.judge.type, judgeName: r.judge && r.judge.name, judgedAt: r.judgedAt,
            versions: (r.versions || []).map(v => ({ id: v.id, label: v.label, status: v.status }))
          }))
        });
      }

      if (req.method === 'GET' && pathname === '/api/bench/detail') {
        const r = bench.loadRun(q.get('id') || '');
        if (!r) return json(res, 404, { error: '运行不存在' });
        return json(res, 200, r);
      }

      if (req.method === 'POST' && pathname === '/api/bench/judge') {
        const r = bench.loadRun(body.id || '');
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
        bench.saveRun(r);
        // 重评：清空旧评分后整体重跑（judgeRun 内部断点续跑逻辑按空表从头来）
        const job = queue.enqueue('bench', { runId: r.id, judgeOnly: true, clearJudge: true }, '评测台：重新评分');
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
      // 设置页回显的是掩码 Key（sk-****），此时用服务端已保存的真实 Key
      if (/\*{3,}/.test(apiKey)) apiKey = String(llm.loadSettings().apiKey || '');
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
      const store = await loadStore(q.get('key'));
      if (!store) return json(res, 404, { error: '产物不存在' });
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
      return json(res, 200, {
        configured: !!(gitlab && gitlab.configured()),
        baseUrl: gitlab ? gitlab.baseUrl : ''
      });
    }
    if (req.method === 'GET' && pathname === '/api/gitlab/projects') {
      try { return json(res, 200, { projects: await gitlab.listProjects(q.get('search') || '') }); }
      catch (e) { return json(res, 502, { error: e.message }); }
    }
    if (req.method === 'GET' && pathname === '/api/gitlab/mrs') {
      try { return json(res, 200, { mrs: await gitlab.listMRs(q.get('projectId') || '', q.get('state') || 'opened') }); }
      catch (e) { return json(res, 502, { error: e.message }); }
    }
    if (req.method === 'POST' && pathname === '/api/gitlab/import') {
      // 导入 MR：拉 diff 文本 → 建产物（不依赖本地 git）→ 前端用 /api/gitlab/open 打开
      try {
        const { projectId, iid } = body;
        const { mr, diffText } = await gitlab.getMRDiff(projectId, iid);
        if (!diffText.trim()) return json(res, 400, { error: '该 MR 没有可评审的文件变更' });
        const files = decorateHunks(parseUnifiedDiff(diffText));
        const repoId = mrRepoId(mr.projectId, mr.iid);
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
        const fsum = findingsSummary(store);
        store.stats = { files: files.length, hunks: files.reduce((s, f) => s + f.hunks.length, 0), covered: Object.keys(store.hunks || {}).length, at: new Date().toISOString() };
        await saveStore(key, store);
        return json(res, 200, { ok: true, key, mr });
      } catch (e) { return json(res, 502, { error: e.message }); }
    }
    if (req.method === 'POST' && pathname === '/api/gitlab/open') {
      // 打开已导入的 MR 产物：返回与 /api/diff 同构的载荷（前端复用同一渲染链路）
      const store = await loadStore(body.key);
      if (!store || !store.mr) return json(res, 404, { error: 'MR 产物不存在' });
      const { mr, diffText } = await gitlab.getMRDiff(store.mr.projectId, store.mr.iid).catch(() => ({ mr: store.mr, diffText: '' }));
      const files = diffText ? decorateHunks(parseUnifiedDiff(diffText)) : [];
      if (files.length) {
        store.contexts = {};
        for (const f of files) {
          for (const h of f.hunks) store.contexts[h.id] = { file: f.path, header: normalizeHeader(h.header), diffText: h.diffText, truncated: h.truncated || 0, lines: (h.lines || []).length };
        }
      }
      store.mr = Object.assign({}, store.mr, mr);
      const stale = staleInfo(store, files);
      // v2.15.5：与 /api/diff 同口径 —— 这份评审正在跑任务时，不判「代码有更新」、也不整份写回
      const runningMr = await activeJobOf(body.key);
      stale.running = !!runningMr;
      if (runningMr) stale.changed = false;
      else { store.stats = store.stats || {}; await saveStore(body.key, store); }
      const fsum = findingsSummary(store);
      const totalHunks = files.reduce((s, f) => s + f.hunks.length, 0);
      return json(res, 200, {
        key: body.key, repo: store.repo, files: files.map(liteFile),
        light: true, totalHunks,
        hasStore: true, hasReview: !!(store.meta && Object.keys(store.hunks).length),
        meta: store.meta || null, mr: store.mr,
        stale, findings: { total: fsum.total, bySeverity: fsum.bySeverity, open: fsum.open },
        comments: commentsSummary(store),
        stats: { files: files.length, hunks: totalHunks }
      });
    }
    if (req.method === 'POST' && pathname === '/api/gitlab/push') {
      // 回写评审结论到 MR（D2：只写评论，不碰合并状态）
      const { key, scope } = body;
      const store = await loadStore(key);
      if (!store || !store.mr) return json(res, 400, { error: '该产物不是 MR 评审（没有可回写的 MR）' });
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
        await gitlab.postMRNote(store.mr.projectId, store.mr.iid, header + '\n\n> AI 发现仅辅助判断，采纳/驳回由评审人决定。');
        let pushed = 0;
        for (const f of list) {
          const ctx = store.contexts && store.contexts[f.hunkId];
          const bodyNote = `**[${SEV_CN[f.severity] || f.severity}] ${f.title}**（${f.category} · 置信度 ${f.confidence} · ${f.detectedBy}）` +
            `\n\n${f.description || ''}${f.suggestion ? '\n\n建议：' + f.suggestion : ''}` +
            `\n\n位置：${ctx ? ctx.file : ''} ${ctx ? ctx.header : ''}`;
          await gitlab.postMRNote(store.mr.projectId, store.mr.iid, bodyNote);
          pushed++;
        }
        store.mr = store.mr || {};
        store.mr.pushedAt = new Date().toISOString();
        store.mr.pushedCount = (store.mr.pushedCount || 0) + pushed;
        await saveStore(key, store);
        return json(res, 200, { ok: true, pushed });
      } catch (e) { return json(res, 502, { error: '回写失败：' + e.message }); }
    }

    // ================= Webhook（MR 事件 → 幂等自动评审；merge → 自动归档报告） =================
    // v2.6.33（加固 2）：幂等改为「先 await 占位（state:'running'）→ 执行 → done」，
    // 并发到达的同一事件只有一个真正执行（webhookClaim 内含进程内互斥 + 落盘状态双保险）。
    if (req.method === 'POST' && pathname === '/api/webhook/gitlab') {
      const v = gitlab.verifyWebhook(req, body);
      if (!v.ok) return json(res, v.error ? 401 : 200, v.error ? { error: v.error } : { ok: true, ignored: true });
      const ev = v.event;
      // ---- M6：MR 合并 → 自动归档评审报告（快照留痕，与手动「归档报告」同一入口） ----
      if (ev.action === 'merge') {
        const idem = 'merged-' + gitlab.idempotencyKey(ev);
        const claim = await webhookClaim(idem);
        if (claim.dup) return json(res, 200, { ok: true, deduplicated: true });
        try {
          const { mr, diffText } = await gitlab.getMRDiff(ev.projectId, ev.iid);
          const repoId = mrRepoId(mr.projectId, mr.iid);
          const key = storeKey(repoId, mr.targetBranch, mr.sourceBranch);
          const store = await loadStore(key);
          if (store) {
            store.mr = Object.assign({}, store.mr, mr);
            const entry = archive.archive(store, { key, appTitle, createdBy: 'gitlab-webhook', archivedBy: 'merge' });
            await metaRepoPut('webhookSeen', { id: idem, at: new Date().toISOString(), key, archivedReport: entry.id, state: 'done' });
            return json(res, 200, { ok: true, merged: true, archivedReport: entry.id, verdict: entry.verdict });
          }
          await metaRepoPut('webhookSeen', { id: idem, at: new Date().toISOString(), state: 'done' });
          return json(res, 200, { ok: true, merged: true, archived: false, note: '无评审产物，跳过归档' });
        } catch (e) {
          await metaRepoDelete('webhookSeen', idem);   // 失败清占位：同一事件重发时可重试
          return json(res, 502, { error: e.message });
        } finally {
          webhookRelease(idem);
        }
      }
      if (!['open', 'update', 'reopen'].includes(ev.action)) return json(res, 200, { ok: true, ignored: true });
      const idem = gitlab.idempotencyKey(ev);
      const claim = await webhookClaim(idem);
      if (claim.dup) return json(res, 200, { ok: true, deduplicated: true });
      try {
        const { mr, diffText } = await gitlab.getMRDiff(ev.projectId, ev.iid);
        if (!diffText.trim()) {
          await metaRepoPut('webhookSeen', { id: idem, at: new Date().toISOString(), state: 'done' });
          return json(res, 200, { ok: true, empty: true });
        }
        const files = decorateHunks(parseUnifiedDiff(diffText));
        const repoId = mrRepoId(mr.projectId, mr.iid);
        const key = storeKey(repoId, mr.targetBranch, mr.sourceBranch);
        let store = await loadStore(key) || { repo: repoId, base: mr.targetBranch, target: mr.sourceBranch, hunks: {}, contexts: {}, threads: {}, md: '', meta: null };
        store.mr = mr;
        store.contexts = {};
        for (const f of files) for (const h of f.hunks) store.contexts[h.id] = { file: f.path, header: normalizeHeader(h.header), diffText: h.diffText, truncated: h.truncated || 0, lines: (h.lines || []).length };
        store.stats = { files: files.length, hunks: files.reduce((s, f) => s + f.hunks.length, 0), covered: 0, at: new Date().toISOString() };
        await saveStore(key, store);
        const mode = (config.gitlab && config.gitlab.autoReview && config.gitlab.autoReview.mode) === 'parallel' ? 'parallel' : 'single';
        const job = queue.enqueue('findings', {
          repo: null, base: mr.targetBranch, target: mr.sourceBranch, key,
          paths: null, useKb: false, mode, diffText, mr, remaining: null, via: 'webhook'
        }, `webhook 自动评审：MR !${mr.iid}`);
        await metaRepoPut('webhookSeen', { id: idem, at: new Date().toISOString(), jobId: job.id, key, state: 'done' });
        return json(res, 200, { ok: true, jobId: job.id, key });
      } catch (e) {
        await metaRepoDelete('webhookSeen', idem);   // 失败清占位：同一事件重发时可重试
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
      const job = queue.enqueue('clone', { gitUrl, target, branch }, `克隆仓库：${name}`);
      return json(res, 200, { ok: true, jobId: job.id, path: target, name });
    }

    // 本地已有仓库时刷新远端（不改动工作区内容，只读语义的 fetch）
    if (req.method === 'POST' && pathname === '/api/repo/fetch') {
      // MR 逻辑标识不是磁盘路径：先让路再说，别 path.resolve 成假路径去跑 git
      if (isLogicalRepoId(body.repo)) return json(res, 400, { error: MR_NO_LOCAL_REPO_MSG });
      const repo = path.resolve(String(body.repo || ''));
      if (!validateRepo(repo)) return json(res, 400, { error: '不是有效的 git 仓库：' + repo });
      const job = queue.enqueue('fetch', { repo }, `拉取远端更新：${path.basename(repo)}`);
      return json(res, 200, { ok: true, jobId: job.id });
    }

    if (req.method === 'POST' && pathname === '/api/repo') {
      if (isLogicalRepoId(body.repo)) return json(res, 400, { error: MR_NO_LOCAL_REPO_MSG });
      const repo = path.resolve(body.repo || '');
      if (!validateRepo(repo)) return json(res, 400, { error: '不是有效的 git 仓库：' + repo });
      if (!repoWhitelisted(repo, req)) return rejectOutsideRepo(res);   // 团队模式：codeDir 之外一律拒绝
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
      if (!repoWhitelisted(repo, req)) return rejectOutsideRepo(res);   // 团队模式：白名单之外一律拒绝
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
      if (!repoWhitelisted(repo, req)) return rejectOutsideRepo(res);   // 团队模式：codeDir 之外一律拒绝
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
      store.contexts = {};
      for (const f of files) {
        for (const h of f.hunks) {
          store.contexts[h.id] = { file: f.path, header: normalizeHeader(h.header), diffText: h.diffText, truncated: h.truncated || 0, lines: (h.lines || []).length };
        }
      }
      // v2.6.33（加固 1）：剪掉「幽灵条目」——重建 contexts 后，不在本轮 alive 集合里的
      // 说明/发现/评论/问答/流程图一并清除（语义对齐 explainer 的孤儿清理：删条目 +
      // deleteFlowchartHtml），让已消失改动的发现/评论不再计入统计。
      {
        const alive = new Set(Object.keys(store.contexts));
        for (const id of Object.keys(store.hunks || {})) if (!alive.has(id)) delete store.hunks[id];
        for (const id of Object.keys(store.findings || {})) if (!alive.has(id)) delete store.findings[id];
        for (const id of Object.keys(store.comments || {})) if (!alive.has(id)) delete store.comments[id];
        for (const id of Object.keys(store.threads || {})) if (!alive.has(id)) delete store.threads[id];
        for (const id of Object.keys(store.flowcharts || {})) {
          if (alive.has(id)) continue;
          delete store.flowcharts[id];
          try { await artifacts.deleteFlowchartHtml(key, id); } catch (e) { /* 文件不存在等，忽略 */ }
        }
      }
      const stale = staleInfo(store, files);
      // v2.15.5：这份评审正在生成时——
      //  ① 不要判「代码有更新」：产物正被逐文件写，覆盖数当然是缺的，判出来全是假阳性，
      //     用户一点「重建」就叠出第二个任务（用户截图那件事的另一半原因）；
      //  ② 也不要把整份 store 再写回去：任务正在逐文件 mergeSave，这里读写整份会互相覆盖（丢更新）。
      const runningJob = await activeJobOf(key);
      stale.running = !!runningJob;
      if (runningJob) stale.changed = false;
      if (!runningJob) {
        store.stats = { files: files.length, hunks: stale.total, covered: stale.covered, at: new Date().toISOString() };
        await saveStore(key, store);
      }

      const hasReview = !!(store.meta && Object.keys(store.hunks).length);
      const totalHunks = files.reduce((s, f) => s + f.hunks.length, 0);
      const payloadFiles = body.full ? files : files.map(liteFile);
      const fsum = findingsSummary(store);
      return json(res, 200, {
        key, repo: path.resolve(repo), files: payloadFiles,
        light: !body.full, totalHunks,
        hasStore: !!store, hasReview,
        meta: store.meta || null,
        stale, findings: { total: fsum.total, bySeverity: fsum.bySeverity, open: fsum.open },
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
        const store = await findMrStore(repo, base, target);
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
        if (needLive.length && store.mr && store.mr.projectId && store.mr.iid) {
          try {
            const { diffText } = await gitlab.getMRDiff(store.mr.projectId, store.mr.iid);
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
      if (!repoWhitelisted(repo, req)) return rejectOutsideRepo(res);   // 团队模式：codeDir 之外一律拒绝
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

    // ================= 历史记录 =================
    if (req.method === 'GET' && pathname === '/api/history') {
      const list = (await artifacts.listReviews()).map(({ key, store: s }) => {
        const ctxCount = Object.keys(s.contexts || {}).length;
        const stats = s.stats || {};
        const fsum = findingsSummary(s);
        const csum = commentsSummary(s);
        return {
          key,
          repo: s.repo || '',
          repoExists: !!(s.repo && fs.existsSync(s.repo)),
          source: s.source || null,
          base: s.base, target: s.target,
          mr: s.mr ? { iid: s.mr.iid, title: s.mr.title, author: s.mr.author || '', webUrl: s.mr.webUrl, background: s.mr.background || '' } : null,
          intent: ((s.meta && s.meta.intent) || '').slice(0, 800),
          files: stats.files !== undefined ? stats.files : null,
          hunks: stats.hunks !== undefined ? stats.hunks : ctxCount,
          covered: Object.keys(s.hunks || {}).length,
          findings: { total: fsum.total, blocker: fsum.bySeverity.blocker, major: fsum.bySeverity.major },
          comments: { threads: csum.threads, open: csum.open },
          generatedAt: s.meta ? s.meta.generatedAt : null,
          openedAt: s.updatedAt || stats.at || null,
          hasMeta: !!s.meta
        };
      });
      list.sort((a, b) => String(b.openedAt || '').localeCompare(String(a.openedAt || '')));
      return json(res, 200, { items: list.slice(0, 60) });
    }

    // ================= 成本评估（kind: explain | findings；mode 乘以并行模型数） =================
    if (req.method === 'POST' && pathname === '/api/estimate') {
      const { repo, base, target, paths, useKb, hunkIds, kind, mode, mr: mrParam } = body;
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
        // MR 模式：diff 从 GitLab 拉（无本地 git）
        try {
          const { diffText } = await gitlab.getMRDiff(mrParam.projectId, mrParam.iid);
          const fr = filterFiles(decorateHunks(parseUnifiedDiff(diffText)), skip);
          est = estimateFromFiles(fr.files, kind || 'findings');
          if (fr.skipped.length) est.skipNote = skipNote(fr.skipped);
        } catch (e) { return json(res, 502, { error: e.message }); }
      } else {
        // 逻辑标识却没带 mr：说明调用方漏了参数，直接给可操作提示（不去跑 git）
        if (isLogicalRepoId(repo)) return json(res, 400, { error: MR_ESTIMATE_HINT_MSG });
        if (!validateRepo(repo)) return json(res, 400, { error: '仓库无效' });
        if (!repoWhitelisted(repo, req)) return rejectOutsideRepo(res); // 团队模式：codeDir 之外一律拒绝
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
      const r = await trigger.triggerExplain(body, { user: me, allowRepo: repo => repoWhitelisted(repo, req), via: 'api' });
      return respondTrigger(res, r);
    }

    // ================= v2.14.0：代码走读旅程（契约 docs/走读旅程-契约.md §6） =================
    // 生成：校验口径与 /api/generate 完全一致（repo 白名单 / ref 安全 / key 与比对绑定 / 过滤同源），
    // 二次确认用的是 journey 自己的计价口径（骨架 + 每 hunk）。
    if (req.method === 'POST' && pathname === '/api/journey/generate') {
      const { repo, base, target, key, confirmCost, force, overwriteManual, paths, hunkIds } = body;
      if (!validateRepo(repo)) return json(res, 400, { error: '仓库无效' });
      if (!repoWhitelisted(repo, req)) return rejectOutsideRepo(res);   // 团队模式：codeDir 之外一律拒绝
      for (const ref of [base, target]) {
        if (!isSafeRef(repo, ref)) return json(res, 400, { error: `分支不存在或 ref 不合法：${ref}` });
      }
      // 安全：key 必须与 (repo, base, target) 绑定（服务端重算，防拿别的评审的 key 写盘）
      const expectKey = storeKey(repo, base, target);
      if (key && key !== expectKey) return json(res, 400, { error: 'key 与本次比对的仓库/分支不匹配' });
      const jkey = expectKey;
      // v2.15.0：知识库 git 来源（旅程本身不用知识库文档，但同一个仓库的评审口径要一致；
      // 且「每次生成前强制先拉」对旅程同样成立 —— 否则旅程引用的术语解释会落后于文档）
      const kbPrep = await prepareKb({ repo, target, body });
      if (kbPrep.need) return json(res, 200, { needKbBranch: kbPrep.need });
      // 估算与执行同口径：过滤后的文件集（跳过目录 / 跳过非代码文档）
      const skip = resolveSkip(body);
      let files = diffFilesCached(repo, base, target);
      if (paths && paths.length) files = files.filter(f => paths.includes(f.path));
      const fr = filterFiles(files, skip);
      files = fr.files.filter(f => (f.hunks || []).length);
      if (!files.length) {
        return json(res, 400, {
          error: (fr.skipped.length ? skipNote(fr.skipped) + '，' : '') + '两个分支没有可走读的代码差异'
        });
      }
      let est = await estimateCached(repo, base, target, {
        paths: files.map(f => f.path), hunkIds: hunkIds || null, kind: 'journey'
      });
      est = journeyEstimateOf(est);
      if (fr.skipped.length) est.skipNote = skipNote(fr.skipped);
      if (est.confirmNeeded && !confirmCost) return json(res, 200, { needConfirm: true, estimate: est });
      // 人工顺序受保护：**只要**存在 manual 且请求没带 overwriteManual，就要求前端确认
      // （产品口径：重新生成一律先问，与 force 无关；选「不覆盖」时前端不发任务）
      const store0 = await loadStore(jkey);
      const manual = store0 && store0.journey && store0.journey.manual;
      if (manual && !overwriteManual) return json(res, 200, { needOverwriteConfirm: true });
      const steps = est.totalHunks || files.reduce((s, f) => s + f.hunks.length, 0);
      const busyJ = await activeJobOf(jkey);
      if (busyJ) {
        if (!body.replaceActive) return json(res, 200, { activeJob: busyJ });
        await cancelAndWait(busyJ.id);
      }
      const job = queue.enqueue('journey', {
        repo, base, target, key: jkey, paths: paths || null, hunkIds: hunkIds || null,
        skipDirs: skip.skipDirs, skipNonCode: skip.skipNonCode,
        force: !!force, overwriteManual: !!overwriteManual,
        kbBranchMap: kbPrep.branchMap || {}, kbWarnings: kbPrep.warnings || [],
        intent: String(body.intent || '').slice(0, 2000)
      }, `走读旅程：${steps} 步`);
      return json(res, 200, { jobId: job.id, key: jkey });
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
      const job = queue.enqueue('critic', { key, hunkIds: Array.isArray(hunkIds) ? hunkIds : null, force: !!force },
        '审稿：检查 AI 说明是否清晰、不偷懒');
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
          useAgent: wantAgent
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
      const job = queue.enqueue('criticfix', {
        key, hunkIds: Array.isArray(hunkIds) && hunkIds.length ? hunkIds : null,
        useAgent, rounds: Math.max(1, Math.min(3, Number(rounds) || 1))
      }, `修正说明：${(Array.isArray(hunkIds) && hunkIds.length) ? hunkIds.length : weak.length} 处（${useAgent ? '本地 agent' : '模型'}）`);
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
      const r = await trigger.triggerFindings(body, { user: me, allowRepo: repo => repoWhitelisted(repo, req), via: 'api' });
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
          type: (f.severity === 'blocker' || f.severity === 'major') ? 'blocking' : 'suggestion',
          author: 'ai:' + (f.detectedBy || 'model'),
          via: 'ai',
          body: `【${f.severity}】${f.title}\n${f.description || ''}${f.suggestion ? '\n建议：' + f.suggestion : ''}`
        });
        if (c) {
          store.comments[hunkId] = [...(store.comments[hunkId] || []), c];
          f.commentId = c.id;
        }
      }
      await saveStore(key, store);
      const sum = findingsSummary(store);
      return json(res, 200, { ok: true, finding: f, summary: { total: sum.total, bySeverity: sum.bySeverity, open: sum.open } });
    }

    // ================= v2.15.22：对抗验证（质疑 → 取证 → 判定） =================
    // 为什么需要：2026-11-20 一条真误报——只读了 ORM 与调用方，没扫同批迁移，就把「本迁移缺列」
    // 推成「上线必炸」，而一次 grep 就能找到补列迁移。提示词已改成「取证到全仓库」，这里补机制：
    // 让一个**隔离上下文**的复核方对它取证，再由规则判定（确定性、不花钱），模型/agent 只负责取证。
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
            (wantScope === 'blocker' ? f.severity === 'blocker' : ['blocker', 'major'].includes(f.severity));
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
      // 质疑方：model 走主模型；agent 走本地 agent（不可用则降级 model 并记录，不静默）
      const verifyMod = require('../engine/verify');
      const warnings = [];
      const finder = async (prompt) => {
        if (vCfg.type === 'agent') {
          try {
            if (agent && typeof agent.ask === 'function') {
              const r = await agent.ask({ repo, question: prompt, mode: 'verify' });
              if (r && r.answer) return r.answer;
              throw new Error((r && r.error) || '本地 agent 没有返回内容');
            }
            throw new Error('本地 agent 未启用（设置里开启「用本地 code agent 解读」并配置桥接）');
          } catch (e) {
            warnings.push('质疑方 agent 不可用，已降级为模型直连：' + String((e && e.message) || e).slice(0, 160));
          }
        }
        return llm.llmChat([
          { role: 'system', content: verifyMod.VERIFY_SYSTEM },
          { role: 'user', content: prompt }
        ]);
      };
      const judgeFn = jCfg.type === 'model'
        ? async ({ finding, verdict, judged }) => {
            const txt = await llm.llmChat([
              { role: 'system', content: '你是资深评审仲裁者。你只做一件事：判断复核结论是否成立，且**只能维持或下调严重度**，不得上调。只输出 JSON：{"status":"confirmed|refuted|need_confirm","finalSeverity":"blocker|major|minor|info","reason":"≤40字"}' },
              { role: 'user', content: JSON.stringify({ finding: { title: finding.title, severity: finding.severity, description: finding.description }, verdict, ruleJudged: judged }).slice(0, 8000) }
            ]);
            const j = verifyMod.extractJson(txt) || {};
            return j;
          }
        : null;
      const out = [];
      for (const t of targets) {
        const ctx = (store.contexts && store.contexts[t.hid]) || {};
        const v = await verifyMod.verifyOne(
          { finder, judge: judgeFn, verifierType: vCfg.type, verifierName: vCfg.agent || vCfg.model || '', judgeType: jCfg.type, judgeName: jCfg.model || jCfg.agent || '' },
          t.f, { file: ctx.file || t.f.file || '', diffText: ctx.diffText || '', repo }, {}
        );
        // 落盘：只改 verification，不动 status（人守门的采纳/驳回不受影响）
        const nf = validateFinding(Object.assign({}, t.f, { verification: v }));
        if (nf) store.findings[t.hid][t.i] = nf;
        out.push({ id: t.hid + '#' + t.i, status: v.status, from: v.originalSeverity, to: v.finalSeverity, rule: v.rule, error: v.error || '' });
      }
      await saveStore(key, store);
      const sum = findingsSummary(store);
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
      const out = {
        id: job.id, status: job.status, done: ['done', 'failed', 'canceled'].includes(job.status),
        error: job.error || null, canceled: !!job.canceled, progress: job.progress || []
      };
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
      const rows = await queue.listByKey(key, { activeOnly: q.get('active') === '1' });
      return json(res, 200, {
        jobs: (rows || []).map(j => ({
          id: j.id, type: j.type, label: j.label, status: j.status,
          createdAt: j.createdAt, progress: (j.progress || []).slice(-20)
        }))
      });
    }
    if (req.method === 'POST' && pathname === '/api/job/cancel') {
      const ok = queue.cancel(body.id);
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
      // MR 评审没有本地仓库（产物只存 hunk 片段）—— 明确说清「展开不了全文」，别回一句「仓库无效」
      if (isLogicalRepoId(repo)) {
        return json(res, 400, { error: 'MR 评审只保存了差异片段，无法展开全文（需要完整上下文请到 GitLab 查看）' });
      }
      if (!validateRepo(repo)) return json(res, 400, { error: '仓库无效' });
      if (!repoWhitelisted(repo, req)) return rejectOutsideRepo(res);   // 团队模式：codeDir 之外一律拒绝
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
      return json(res, 200, ensureStoreShape(store));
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
      return json(res, 200, {
        id,
        hunk: pre,
        context: (store.contexts && store.contexts[id]) || null,
        flowchart: (store.flowcharts && store.flowcharts[id]) || null
      });
    }
    if (req.method === 'POST' && pathname === '/api/store/clear') {
      // v2.15.52：历史记录删除入口直接调这个接口，所以这里必须自己把关。
      // ① key 只能是我们生成的 16 位 hex（storage 层另有 contained 兜底，但错误形态应当 400 而不是 500）；
      // ② 不存在时明确 404 —— 静默 200 会让人以为「删掉了」，其实什么也没发生（刷新后又出现）。
      const clearKey = String(body.key || '');
      if (!/^[0-9a-f]{16}$/.test(clearKey)) return json(res, 400, { error: '历史标识不合法' });
      if (!(await loadStore(clearKey))) return json(res, 404, { error: '这条历史不存在（可能已被删除）' });
      await artifacts.deleteReview(body.key);
      if (typeof artifacts.deleteFlowcharts === 'function') {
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
      const mrClone = isLogicalRepoId(storeRepo)
        ? String((store.meta && store.meta.runConfig && store.meta.runConfig.repo) || '').trim() : '';
      const repo = isLogicalRepoId(storeRepo) ? (mrClone && validateRepo(mrClone) ? mrClone : '') : storeRepo;
      if (!repo || !validateRepo(repo)) {
        return json(res, 404, {
          error: isLogicalRepoId(storeRepo)
            ? 'MR 评审的产物只保存了差异片段；生成时的本地 clone 已不可用，无法读取完整文件正文'
            : '仓库不可用（可能已被移动或删除）'
        });
      }
      if (!repoWhitelisted(repo, req)) return rejectOutsideRepo(res);   // 团队模式：codeDir 之外一律拒绝
      const ref = String(store.target || 'HEAD');
      // 先按原样判危险形态（绝对路径 / 盘符 / .. 段 / NUL），再归一化：否则 "/etc/x" 会被
      // 前缀清洗成 "etc/x"，看起来像仓库内相对路径，安全性就靠运气了
      const rawIn = String(q.get('path') || '').replace(/\\/g, '/').trim();
      if (!rawIn || path.isAbsolute(rawIn) || /^[A-Za-z]:/.test(rawIn) ||
        rawIn.includes('\0') || rawIn.split('/').includes('..')) {
        return json(res, 400, { error: '路径不合法' });
      }
      const rawPath = rawIn.replace(/^(\.\/)+/, '').replace(/^\/+/, '').trim();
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
    if (req.method === 'GET' && pathname === '/api/export') {
      const store = await loadStore(q.get('key'));
      if (!store) return json(res, 404, { error: '产物不存在' });
      if (!store.md && store.hunks && Object.keys(store.hunks).length) {
        store.md = buildMarkdown(store.meta, store.hunks); // 兜底：有说明没 md 时现场重建
        await saveStore(q.get('key'), store);
      }
      if (!store.md) return json(res, 404, { error: '无可导出的说明文件' });
      res.writeHead(200, {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Disposition': 'attachment; filename="AI_REVIEW.md"'
      });
      return res.end(store.md);
    }

    // ================= v2：一键评审报告（HTML / MD）+ 报告中心（M5b） =================
    if (req.method === 'GET' && pathname === '/api/report') {
      const store = await loadStore(q.get('key'));
      if (!store) return json(res, 404, { error: '产物不存在' });
      const format = (q.get('format') || 'html').toLowerCase();
      const repoBase = path.basename(store.repo || 'repo');
      if (format === 'md' || format === 'markdown') {
        res.writeHead(200, {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': `attachment; filename="REVIEW_REPORT_${repoBase}.md"`
        });
        return res.end(buildReportMd(store));
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Disposition': `attachment; filename="REVIEW_REPORT_${repoBase}.html"`
      });
      return res.end(buildReportHtml(store, { appTitle }));
    }
    if (req.method === 'POST' && pathname === '/api/report/archive') {
      const store = await loadStore(body.key);
      if (!store) return json(res, 404, { error: '产物不存在' });
      const entry = archive.archive(store, {
        key: body.key, appTitle, createdBy: actorOf(me),
        archivedBy: body.via || 'manual'
      });
      return json(res, 200, { ok: true, report: entry });
    }
    if (req.method === 'GET' && pathname === '/api/reports') {
      return json(res, 200, { items: await archive.list() });
    }
    if (req.method === 'GET' && pathname === '/api/report/file') {
      const html = archive.readHtml(q.get('id'));
      if (!html) return json(res, 404, { error: '报告不存在' });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }
    if (req.method === 'POST' && pathname === '/api/reports/delete') {
      archive.remove(body.id);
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
      if (!repoWhitelisted(repo, req)) return rejectOutsideRepo(res);
      try {
        const r = await kbsource.addSource({ repo, url, subdir });
        return json(res, 200, { ok: true, source: r.source, stats: r.stats });
      } catch (e) { return json(res, e.status || 500, { error: e.message }); }
    }
    if (req.method === 'POST' && pathname === '/api/kb/source/sync') {
      const { repo, id, branch } = body;
      if (!repo || !validateRepo(repo)) return json(res, 400, { error: '仓库无效' });
      if (!repoWhitelisted(repo, req)) return rejectOutsideRepo(res);
      try {
        const r = await kbsource.syncSource({ repo, id, branch });
        return json(res, 200, { ok: true, source: r.source, stats: r.stats });
      } catch (e) { return json(res, e.status || 500, { error: e.message }); }
    }
    if (req.method === 'POST' && pathname === '/api/kb/source/delete') {
      const { repo, id } = body;
      if (!repo || !validateRepo(repo)) return json(res, 400, { error: '仓库无效' });
      if (!repoWhitelisted(repo, req)) return rejectOutsideRepo(res);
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
      const r = await withAgentRepo(repo, store.target, (repoPath) => agent.aiAnswer({
        agentPayload: {
          kind: 'hunk', repoPath, filePath: ctx.file, header: ctx.header,
          diffText: ctx.diffText,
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
      const r = await withAgentRepo(repo, store.target, (repoPath) => agent.aiAnswer({
        agentPayload: {
          kind: 'hunk', repoPath, filePath: ctx.file, header: ctx.header, diffText: ctx.diffText,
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
      const r = await withAgentRepo(repo, store.target, (repoPath) => agent.aiAnswer({
        agentPayload: {
          kind: 'selection', repoPath, filePath: file, header: lines,
          diffText: code, selectionText: code,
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
        file, lines, hunkHeader, code,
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
      const r = await withAgentRepo(repo, store.target, (repoPath) => agent.aiAnswer({
        agentPayload: {
          kind: 'selection', repoPath, filePath: sel.file, header: sel.lines,
          diffText: sel.code, selectionText: sel.code,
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
    // 落盘：<dataDir>/projects/<repoHash>.json —— 内容 { repo, repoHash, tools:{explain,check}, updatedAt }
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

      if (req.method === 'GET' && pathname === '/api/project-defaults') {
        const repo = String(q.get('repo') || '').trim();
        // MR 评审：repo 是逻辑标识，本机没有这个仓库 —— 跳过「路径校验 + 白名单」，
        // 按逻辑标识算 hash（artifacts.repoHash 对逻辑标识不做 path.resolve）。
        // 此前这里直接 validateRepo('gitlab-mr:…') → 400，MR 态的「项目默认工具」永远加载不到。
        if (!isLogicalRepoId(repo)) {
          if (!validateRepo(repo)) return json(res, 400, { error: '仓库无效' });
          if (!repoWhitelisted(repo, req)) return rejectOutsideRepo(res);
        }
        const hash = artifacts.repoHash(repo);
        const obj = readOne(hash);
        // 没有默认值不是错误：返回 tools:null（前端据此用「全局默认」）
        if (!obj) return json(res, 200, { tools: null });
        // 防篡改：文件里的 repoHash 必须是同一仓库重算出来的值，否则当作没有
        if (String(obj.repoHash || '') !== hash) return json(res, 200, { tools: null });
        return json(res, 200, {
          repo: obj.repo || (isLogicalRepoId(repo) ? repo : path.resolve(repo)),
          repoHash: hash,
          tools: shapeTools(obj.tools),
          updatedAt: obj.updatedAt || null
        });
      }
      if (req.method === 'POST' && pathname === '/api/project-defaults') {
        const repo = String((body && body.repo) || '').trim();
        if (!isLogicalRepoId(repo)) {   // MR 逻辑标识：同 GET，无本地仓库可校验
          if (!validateRepo(repo)) return json(res, 400, { error: '仓库无效' });
          if (!repoWhitelisted(repo, req)) return rejectOutsideRepo(res);
        }
        // repoHash 一律服务端重算（不信客户端传的）—— 否则可以拿着 A 仓库的 hash 覆盖 B 的默认值
        const hash = artifacts.repoHash(repo);
        const rawTools = (body && body.tools) || {};
        const fit = shapeTools(rawTools);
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
        // 逻辑标识原样存（不要 path.resolve，否则会写成 /…/app/gitlab-mr:1!1 这种假路径）
        const out = { repo: isLogicalRepoId(repo) ? repo : path.resolve(repo), repoHash: hash, tools: fit, updatedAt: new Date().toISOString() };
        try { writeOne(hash, out); }
        catch (e) { return json(res, 500, { error: '保存默认工具失败：' + String(e.message).slice(0, 120) }); }
        return json(res, 200, out);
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
    if (req.method === 'GET' && pathname === '/api/external/history') {
      const r = await trigger.historyQuery({ repo: q.get('repo'), base: q.get('base'), target: q.get('target'), key: q.get('key') });
      return json(res, 200, r);
    }
    if (req.method === 'GET' && pathname === '/api/external/review-version') {
      const r = await trigger.reviewVersion({ key: q.get('key'), version: q.get('version') });
      if (!r.ok) return json(res, r.code || 400, { error: r.error });
      return json(res, 200, r.store);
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
    try { if (deps.meta) await deps.meta.put(col, obj); }
    catch (e) { /* 落盘失败不阻断主流程（webhookClaim 内的占位写除外，那里直接调用并让错误冒泡） */ }
  }
  async function metaRepoDelete(col, id) {
    try { if (deps.meta && typeof deps.meta.delete === 'function') await deps.meta.delete(col, id); }
    catch (e) { /* 忽略：清理失败不影响主流程 */ }
  }

  return { handleApi, readBody, json };
}

module.exports = { createApi, isFuncLine, diffFilesCached, _diffCache: diffCache, _repoFileIdxCache: repoFileIdxCache };
// 注：diffFilesCached / _diffCache / _repoFileIdxCache 仅供测试断言缓存行为，业务代码请走 createApi。
