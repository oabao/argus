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
const { runGit, validateRepo, listBranches, isSafeRef, fileLines } = require('../core/git');
const { parseUnifiedDiff, decorateHunks, liteFile, staleInfo } = require('../core/diffparse');
const { normalizeHeader } = require('../core/anchor');
const {
  ensureStoreShape, findingsSummary, commentsSummary, threadComments,
  validateComment, validateFindings
} = require('../core/contract');
const { estimateGeneration, estimateFromFiles } = require('../engine/cost');
const { buildMarkdown, buildReportMd, buildReportHtml } = require('../report/report');
const { defaultDataDir: siteDefaultDataDir, hasMigratable, migrateData } = require('../core/site');
const worktree = require('../core/worktree');

// 版本号：包根目录的 VERSION（app/ 的上一级）。前端据此分辨「页面是不是旧版」。
const APP_VERSION = (() => {
  try { return fs.readFileSync(path.join(__dirname, '..', '..', '..', 'VERSION'), 'utf8').trim(); }
  catch (e) { return 'unknown'; }
})();
const STARTED_AT = new Date().toISOString();

function json(res, code, obj, headers) {
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, headers || {}));
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', c => { buf += c; if (buf.length > 32e6) reject(new Error('body too large')); });
    req.on('end', () => { try { resolve(buf ? JSON.parse(buf) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

function fullFilesFor(repo, base, target, paths) {
  const text = runGit(repo, ['diff', `${base}...${target}`, '--', ...paths]);
  return decorateHunks(parseUnifiedDiff(text));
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
const repoFileIdxCache = new Map();
function repoFileIndex(repo, ref) {
  const k = path.resolve(repo) + '|' + ref;
  if (repoFileIdxCache.has(k)) return repoFileIdxCache.get(k);
  let list = [];
  try { list = runGit(repo, ['ls-tree', '-r', '--name-only', ref]).split('\n').filter(Boolean); } catch (_) { list = []; }
  if (repoFileIdxCache.size > 40) repoFileIdxCache.clear();
  repoFileIdxCache.set(k, list);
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

function createApi(deps) {
  const { artifacts, queue, llm, kb, agent, config, appTitle, rules, gitlab, archive, auth, site } = deps;

  // ---- 关于产物：所有读写都经 ArtifactStore（个人模式 = 本地 JSON，格式兼容 v1） ----
  const loadStore = (key) => artifacts.loadReview(key);
  const saveStore = (key, store) => artifacts.saveReview(key, store);
  const storeKey = (repo, base, target) => artifacts.storeKey(repo, base, target);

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
    const name = who && who.username;
    return name && name !== 'local' ? name : 'local';
  };

  // MR 评审产物 key：与本地仓库 key 同一命名空间（repo 字符串带 gitlab-mr: 前缀）
  const mrRepoId = (projectId, iid) => `gitlab-mr:${projectId}!${iid}`;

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
      const r = auth.login(body.username, body.password);
      if (!r.ok) return json(res, 401, { error: r.error });
      res.setHeader('Set-Cookie', `crv_token=${r.token}; HttpOnly; Path=/; Max-Age=604800; SameSite=Lax`);
      return json(res, 200, { ok: true, user: r.user, ...authFlags() });
    }
    if (req.method === 'POST' && pathname === '/api/auth/register') {
      // 自助注册：空表 → owner；否则 developer（allowSignup: false 时明确拒绝，不静默成功）
      if (!(auth && auth.enabled)) return json(res, 400, { ok: false, error: '当前为免登录模式，无需注册' });
      const r = auth.register({ username: body.username, password: body.password, displayName: body.displayName });
      if (!r.ok) return json(res, 400, { ok: false, error: r.error, code: r.code || null });
      res.setHeader('Set-Cookie', `crv_token=${r.token}; HttpOnly; Path=/; Max-Age=604800; SameSite=Lax`);
      return json(res, 200, { ok: true, token: r.token, user: r.user, ...authFlags() });
    }
    if (req.method === 'POST' && pathname === '/api/auth/logout') {
      if (auth && auth.enabled) auth.logout(auth.tokenOf(req));
      res.setHeader('Set-Cookie', 'crv_token=; HttpOnly; Path=/; Max-Age=0');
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
    if (req.method === 'POST' && pathname === '/api/users/create') {
      const r = auth.createUser(me, body);
      return json(res, r.ok ? 200 : 400, r);
    }
    if (req.method === 'POST' && pathname === '/api/users/update') {
      const r = auth.updateUser(me, body.id, {
        role: body.role, displayName: body.displayName, password: body.password, disabled: body.disabled
      });
      return json(res, r.ok ? 200 : 400, r);
    }
    if (req.method === 'POST' && pathname === '/api/users/delete') {
      const r = auth.deleteUser(me, body.id);
      return json(res, r.ok ? 200 : 400, r);
    }

    // ================= 设置（+ 多模型 reviewModels） =================
    if (req.method === 'GET' && pathname === '/api/settings') {
      const s = llm.loadSettings();
      if (s.apiKey) s.apiKey = s.apiKey.slice(0, 6) + '***'; // 接口脱敏（v2 安全设计）
      s.hasApiKey = !!s.apiKey;
      for (const m of s.reviewModels || []) {
        if (m.apiKey) m.apiKey = m.apiKey.slice(0, 6) + '***';
      }
      // 安全（v2.6.30）：桥接 token 同样脱敏；agentEnv 只回显键名（值掩成 ***），防密钥经设置接口泄漏
      if (s.agentToken) s.agentToken = s.agentToken.slice(0, 6) + '***';
      s.hasAgentToken = !!s.agentToken;
      if (s.agentEnv) s.agentEnv = maskEnvText(s.agentEnv);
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
          if (m.apiKey && /\*{3,}/.test(m.apiKey)) {
            const old = (m.id && curModels.find(x => x.id === m.id)) || curModels[i];
            m.apiKey = old ? old.apiKey : '';
          }
          return m;
        });
      } else {
        next.reviewModels = curModels; // 未提交模型清单时保持原状
      }
      // v2.2：多本地 agent 清单（未提交时保持原状）
      if (!Array.isArray(body.reviewAgents)) next.reviewAgents = cur.reviewAgents || [];
      // v2.2：LLM 仲裁开关（未提交时保持原状）
      if (body.arbitratorEnabled === undefined) next.arbitratorEnabled = !!cur.arbitratorEnabled;
      llm.saveSettings(next); return json(res, 200, { ok: true });
    }

    // ================= 模型连通性测试（v2.6.18：设置页「测试模型」） =================
    // 用与生产完全相同的请求形状打一次最小调用，成功返回耗时与模型回复；
    // 失败返回可贴回的诊断包（请求 URL/脱敏头/请求体 + 响应状态/正文片段），便于反馈定位。
    if (req.method === 'POST' && pathname === '/api/llm/test') {
      const t0 = Date.now();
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
        const key = storeKey(repoId, mr.sourceBranch, mr.targetBranch);
        let store = await loadStore(key) || {
          repo: repoId, base: mr.sourceBranch, target: mr.targetBranch,
          hunks: {}, contexts: {}, threads: {}, md: '', meta: null
        };
        store.base = mr.sourceBranch; store.target = mr.targetBranch;
        store.contexts = {};
        for (const f of files) {
          for (const h of f.hunks) {
            store.contexts[h.id] = { file: f.path, header: normalizeHeader(h.header), diffText: h.diffText };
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
          for (const h of f.hunks) store.contexts[h.id] = { file: f.path, header: normalizeHeader(h.header), diffText: h.diffText };
        }
      }
      store.mr = Object.assign({}, store.mr, mr);
      const stale = staleInfo(store, files);
      store.stats = store.stats || {};
      await saveStore(body.key, store);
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
    if (req.method === 'POST' && pathname === '/api/webhook/gitlab') {
      const v = gitlab.verifyWebhook(req, body);
      if (!v.ok) return json(res, v.error ? 401 : 200, v.error ? { error: v.error } : { ok: true, ignored: true });
      const ev = v.event;
      // ---- M6：MR 合并 → 自动归档评审报告（快照留痕，与手动「归档报告」同一入口） ----
      if (ev.action === 'merge') {
        const idem = 'merged-' + gitlab.idempotencyKey(ev);
        if (await metaRepoGet('webhookSeen', idem)) return json(res, 200, { ok: true, deduplicated: true });
        try {
          const { mr, diffText } = await gitlab.getMRDiff(ev.projectId, ev.iid);
          const repoId = mrRepoId(mr.projectId, mr.iid);
          const key = storeKey(repoId, mr.sourceBranch, mr.targetBranch);
          const store = await loadStore(key);
          if (store) {
            store.mr = Object.assign({}, store.mr, mr);
            const entry = archive.archive(store, { key, appTitle, createdBy: 'gitlab-webhook', archivedBy: 'merge' });
            metaRepoPut('webhookSeen', { id: idem, at: new Date().toISOString(), key, archivedReport: entry.id });
            return json(res, 200, { ok: true, merged: true, archivedReport: entry.id, verdict: entry.verdict });
          }
          metaRepoPut('webhookSeen', { id: idem, at: new Date().toISOString() });
          return json(res, 200, { ok: true, merged: true, archived: false, note: '无评审产物，跳过归档' });
        } catch (e) { return json(res, 502, { error: e.message }); }
      }
      if (!['open', 'update', 'reopen'].includes(ev.action)) return json(res, 200, { ok: true, ignored: true });
      const idem = gitlab.idempotencyKey(ev);
      if (await metaRepoGet('webhookSeen', idem)) return json(res, 200, { ok: true, deduplicated: true });
      try {
        const { mr, diffText } = await gitlab.getMRDiff(ev.projectId, ev.iid);
        if (!diffText.trim()) { metaRepoPut('webhookSeen', { id: idem, at: new Date().toISOString() }); return json(res, 200, { ok: true, empty: true }); }
        const files = decorateHunks(parseUnifiedDiff(diffText));
        const repoId = mrRepoId(mr.projectId, mr.iid);
        const key = storeKey(repoId, mr.sourceBranch, mr.targetBranch);
        let store = await loadStore(key) || { repo: repoId, base: mr.sourceBranch, target: mr.targetBranch, hunks: {}, contexts: {}, threads: {}, md: '', meta: null };
        store.mr = mr;
        store.contexts = {};
        for (const f of files) for (const h of f.hunks) store.contexts[h.id] = { file: f.path, header: normalizeHeader(h.header), diffText: h.diffText };
        store.stats = { files: files.length, hunks: files.reduce((s, f) => s + f.hunks.length, 0), covered: 0, at: new Date().toISOString() };
        await saveStore(key, store);
        const mode = (config.gitlab && config.gitlab.autoReview && config.gitlab.autoReview.mode) === 'parallel' ? 'parallel' : 'single';
        const job = queue.enqueue('findings', {
          repo: null, base: mr.sourceBranch, target: mr.targetBranch, key,
          paths: null, useKb: false, mode, diffText, mr, remaining: null, via: 'webhook'
        }, `webhook 自动评审：MR !${mr.iid}`);
        metaRepoPut('webhookSeen', { id: idem, at: new Date().toISOString(), jobId: job.id, key });
        return json(res, 200, { ok: true, jobId: job.id, key });
      } catch (e) {
        return json(res, 502, { error: e.message });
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
      const repo = path.resolve(String(body.repo || ''));
      if (!validateRepo(repo)) return json(res, 400, { error: '不是有效的 git 仓库：' + repo });
      const job = queue.enqueue('fetch', { repo }, `拉取远端更新：${path.basename(repo)}`);
      return json(res, 200, { ok: true, jobId: job.id });
    }

    if (req.method === 'POST' && pathname === '/api/repo') {
      const repo = path.resolve(body.repo || '');
      if (!validateRepo(repo)) return json(res, 400, { error: '不是有效的 git 仓库：' + repo });
      const { current, branches } = listBranches(repo);
      return json(res, 200, { repo, current, branches });
    }
    if (req.method === 'POST' && pathname === '/api/diff') {
      const { repo, base, target } = body;
      if (!validateRepo(repo)) return json(res, 400, { error: '仓库无效' });
      // 安全：isSafeRef 额外拒绝以 - 开头的 ref（防 git 选项注入，如 --output=/tmp/x）
      for (const ref of [base, target]) {
        if (!isSafeRef(repo, ref)) return json(res, 400, { error: `分支不存在：${ref}` });
      }
      const diffText = runGit(repo, ['diff', `${base}...${target}`]);
      const files = decorateHunks(parseUnifiedDiff(diffText));
      const key = storeKey(repo, base, target);

      let store = await loadStore(key);
      if (!store) {
        store = { repo: path.resolve(repo), base, target, hunks: {}, contexts: {}, threads: {}, md: '', meta: null };
      }
      store.base = base; store.target = target;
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
          store.contexts[h.id] = { file: f.path, header: normalizeHeader(h.header), diffText: h.diffText };
        }
      }
      const stale = staleInfo(store, files);
      store.stats = { files: files.length, hunks: stale.total, covered: stale.covered, at: new Date().toISOString() };
      await saveStore(key, store);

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
      if (!validateRepo(repo)) return json(res, 400, { error: '仓库无效' });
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
          mr: s.mr ? { iid: s.mr.iid, title: s.mr.title, webUrl: s.mr.webUrl } : null,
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
      let est;
      if (mrParam) {
        // MR 模式：diff 从 GitLab 拉（无本地 git）
        try {
          const { diffText } = await gitlab.getMRDiff(mrParam.projectId, mrParam.iid);
          const files = decorateHunks(parseUnifiedDiff(diffText));
          est = estimateFromFiles(files, kind || 'findings');
        } catch (e) { return json(res, 502, { error: e.message }); }
      } else {
        if (!validateRepo(repo)) return json(res, 400, { error: '仓库无效' });
        // 安全：估算也会跑 git diff，ref 必须先过校验（防选项注入；estimateGeneration 内部还有第二道）
        for (const ref of [base, target]) {
          if (!isSafeRef(repo, ref)) return json(res, 400, { error: `分支不存在：${ref}` });
        }
        est = await estimateGeneration(repo, base, target, {
          paths, hunkIds: hunkIds || null, useKb: !!useKb, kind: kind || 'explain', kb
        });
      }
      if (mode === 'parallel') {
        const n = Math.max(1, llm.reviewModelsInUse('parallel').length);
        est.totalIn *= n; est.totalOut *= n;
        est.estCost = +(est.estCost * n).toFixed(2);
        est.modelCount = n;
        est.priceNote += `；多模型并行 ×${n}`;
        const agentRunners = (agent && agent.reviewAgentsInUse) ? agent.reviewAgentsInUse() : [];
        if (agentRunners.length) {
          est.agentCount = agentRunners.length;
          est.priceNote += `；本地 agent ×${agentRunners.length}（按本机 CLI 计费，不计入估算）`;
        }
      }
      return json(res, 200, est);
    }

    // ================= AI 说明生成（队列化，断点续跑） =================
    if (req.method === 'POST' && pathname === '/api/generate') {
      const { repo, base, target, key, force, paths, hunkIds, useKb, confirmCost, viaAgent, flowchart } = body;
      // 安全（v2.6.30）：base/target 会拼进 git diff —— 必须是真实 ref 且不得以 - 开头（防选项注入）
      for (const ref of [base, target]) {
        if (!isSafeRef(repo, ref)) return json(res, 400, { error: `分支不存在或 ref 不合法：${ref}` });
      }
      // 安全（v2.6.30）：key 必须与 (repo, base, target) 绑定 —— 服务端重算一次，
      // 防止拿别的评审的合法 key 触发对任意仓库/分支的生成与写盘
      const expectKey = storeKey(repo, base, target);
      if (key && key !== expectKey) return json(res, 400, { error: 'key 与本次比对的仓库/分支不匹配' });
      const store = await loadStore(key);
      const hasHunks = store && store.meta && Object.keys(store.hunks).length;
      if (!force && !paths && !(hunkIds && hunkIds.length) && hasHunks) {
        return json(res, 200, { reused: true, key });
      }
      let files = decorateHunks(parseUnifiedDiff(runGit(repo, ['diff', `${base}...${target}`])));
      if (paths && paths.length) {
        files = files.filter(f => paths.includes(f.path));
        if (!files.length) return json(res, 400, { error: '所选文件没有代码差异' });
      }
      if (hunkIds && hunkIds.length) {
        const want = new Set(hunkIds);
        files = files.map(f => Object.assign({}, f, { hunks: f.hunks.filter(h => want.has(h.id)) }))
          .filter(f => f.hunks.length);
        if (!files.length) return json(res, 400, { error: '这些改动已经不存在了，请刷新差异' });
      }
      if (!files.length) return json(res, 400, { error: '两个分支没有代码差异' });

      // 高成本二次确认（服务端复核，防绕过前端，INV-5）
      const est = await estimateGeneration(repo, base, target, {
        paths: paths && paths.length ? paths : null, hunkIds: hunkIds || null, useKb: !!useKb, kind: 'explain', kb
      });
      if (est.confirmNeeded && !confirmCost) {
        return json(res, 200, { needConfirm: true, estimate: est });
      }

      const job = queue.enqueue('generate', {
        repo, base, target, key, paths: paths || null, hunkIds: hunkIds || null,
        useKb: !!useKb, viaAgent: !!viaAgent, flowchart: !!(flowchart && viaAgent), remaining: null
      }, `AI 说明：${files.length} 个文件${flowchart && viaAgent ? '（含流程图）' : ''}`);
      return json(res, 200, { jobId: job.id, key });
    }

    // ================= v2：AI 评审发现（Findings）生成（+ 多模型并行 + MR 模式） =================
    if (req.method === 'POST' && pathname === '/api/findings/generate') {
      const { repo, base, target, key, paths, useKb, confirmCost, mode, mr: mrParam } = body;
      const parallel = mode === 'parallel';
      const models = llm.reviewModelsInUse(parallel ? 'parallel' : 'single');
      const agentRunners = (parallel && agent && agent.reviewAgentsInUse) ? agent.reviewAgentsInUse() : [];
      if (!models.length && !agentRunners.length) return json(res, 400, { error: '未配置任何可用模型或本地 agent（右上角「设置」）' });

      let files, diffText = null, mr = null;
      if (mrParam) {
        try {
          const r = await gitlab.getMRDiff(mrParam.projectId, mrParam.iid);
          diffText = r.diffText; mr = r.mr;
        } catch (e) { return json(res, 502, { error: e.message }); }
        // 安全（v2.6.30）：MR 模式同样要求 key 与 (gitlab-mr:<project>!<iid>, source, target) 绑定
        const expectMrKey = storeKey(mrRepoId(mr.projectId, mr.iid), mr.sourceBranch, mr.targetBranch);
        if (key && key !== expectMrKey) return json(res, 400, { error: 'key 与本次比对的仓库/分支不匹配' });
        files = decorateHunks(parseUnifiedDiff(diffText));
      } else {
        // 安全（v2.6.30）：ref 校验（防选项注入）+ key 与 (repo, base, target) 绑定
        for (const ref of [base, target]) {
          if (!isSafeRef(repo, ref)) return json(res, 400, { error: `分支不存在或 ref 不合法：${ref}` });
        }
        const expectKey = storeKey(repo, base, target);
        if (key && key !== expectKey) return json(res, 400, { error: 'key 与本次比对的仓库/分支不匹配' });
        files = decorateHunks(parseUnifiedDiff(runGit(repo, ['diff', `${base}...${target}`])));
      }
      if (paths && paths.length) {
        files = files.filter(f => paths.includes(f.path));
        if (!files.length) return json(res, 400, { error: '所选文件没有代码差异' });
      }
      if (!files.length) return json(res, 400, { error: '两个分支没有代码差异' });

      let est = estimateFromFiles(files, 'findings');
      if (parallel) {
        const n = Math.max(1, models.length);
        est.totalIn *= n; est.totalOut *= n;
        est.estCost = +(est.estCost * n).toFixed(2);
        est.modelCount = n;
        if (agentRunners.length) {
          est.agentCount = agentRunners.length;
          est.priceNote += `；本地 agent ×${agentRunners.length}（${agentRunners.map(r => r.label).join('、')}，按本机 CLI 计费，不计入上方估算）`;
        }
      }
      if (est.confirmNeeded && !confirmCost) {
        return json(res, 200, { needConfirm: true, estimate: est });
      }
      const job = queue.enqueue('findings', {
        repo: repo || null, base, target, key, paths: paths || null, useKb: !!useKb,
        mode: parallel ? 'parallel' : 'single', diffText, mr, remaining: null
      }, `AI 评审发现：${files.length} 个文件${parallel ? ` · ${models.length + agentRunners.length} 个评审器并行` : ''}`);
      return json(res, 200, { jobId: job.id, key });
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

    // ================= 任务查询 / 取消（v1 兼容形状 + 新增 cancel） =================
    if (req.method === 'GET' && pathname === '/api/job') {
      const job = await queue.get(q.get('id'));
      if (!job) return json(res, 404, { error: '任务不存在' });
      return json(res, 200, {
        id: job.id, status: job.status, done: ['done', 'failed', 'canceled'].includes(job.status),
        error: job.error || null, canceled: !!job.canceled, progress: job.progress || []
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
      store.hunks[hunkId] = { file: ctx.file, body: String(text).trim(), via: 'agent', keptAt: new Date().toISOString() };
      store.md = buildMarkdown(store.meta, store.hunks);
      await saveStore(key, store);
      return json(res, 200, { ok: true, covered: Object.keys(store.hunks).length });
    }

    // ================= blob / store / 导出（v1 行为不变） =================
    if (req.method === 'GET' && pathname === '/api/blob') {
      const repo = q.get('repo'), p = q.get('path');
      const base = q.get('base'), target = q.get('target');
      if (!validateRepo(repo)) return json(res, 400, { error: '仓库无效' });
      // v2.6.30：{fresh:true} 跳过 blob 缓存 —— 分支名指向的提交会前进，缓存会把「旧代码」当当前内容返回
      return json(res, 200, {
        baseLines: fileLines(repo, base, p, { fresh: true }),
        targetLines: fileLines(repo, target, p, { fresh: true })
      });
    }
    if (req.method === 'GET' && pathname === '/api/store') {
      const store = await loadStore(q.get('key'));
      if (!store) return json(res, 404, { error: '产物不存在' });
      return json(res, 200, store);
    }
    if (req.method === 'POST' && pathname === '/api/store/clear') {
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
      const repo = store.repo || (store.meta && store.meta.repo) || '';
      if (!repo || !validateRepo(repo)) return json(res, 404, { error: '仓库不可用（可能已被移动或删除）' });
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

      const src = readSource(repo, ref, rawPath, hint);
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
    if (req.method === 'GET' && pathname === '/api/kb/list') {
      const kbData = await artifacts.loadKb(q.get('repo') || '');
      return json(res, 200, { docs: kbData.docs.map(d => ({ id: d.id, name: d.name, chars: d.content.length, addedAt: d.addedAt })) });
    }
    if (req.method === 'POST' && pathname === '/api/kb/add') {
      const { repo, name, content } = body;
      if (!repo || !content || !String(content).trim()) return json(res, 400, { error: '文档内容为空' });
      const kbData = await artifacts.loadKb(repo);
      const doc = {
        id: crypto.randomBytes(5).toString('hex'),
        name: (name || '未命名文档').slice(0, 80),
        content: String(content),
        addedAt: new Date().toISOString()
      };
      kbData.docs.push(doc);
      await artifacts.saveKb(repo, kbData);
      return json(res, 200, { ok: true, id: doc.id, total: kbData.docs.length });
    }
    if (req.method === 'POST' && pathname === '/api/kb/delete') {
      const { repo, id } = body;
      const kbData = await artifacts.loadKb(repo);
      kbData.docs = kbData.docs.filter(d => d.id !== id);
      await artifacts.saveKb(repo, kbData);
      return json(res, 200, { ok: true, total: kbData.docs.length });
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
      const history = (threads[hunkId] || []).slice(-6)
        .map(t => `${t.q ? '问：' + t.q : '（实时解读）'}\n答：${t.a}`).join('\n\n');
      const repo = store.repo || body.repo;
      const kbRes = useKb && repo && !/^gitlab-mr:/.test(repo || '') ? await kb.buildBlock(repo, ctx.file + '\n' + ctx.diffText + '\n' + question, 2) : { block: '', used: 0 };
      const r = await withAgentRepo(repo, store.target, (repoPath) => agent.aiAnswer({
        agentPayload: {
          kind: 'hunk', repoPath, filePath: ctx.file, header: ctx.header,
          diffText: ctx.diffText, question,
          mrTitle: [store.base, store.target].filter(Boolean).join(' → ') + (store.mr ? ` · MR !${store.mr.iid}` : '')
        },
        messages: [
          { role: 'system', content: '你是资深代码评审助手，正在协助代码走读。请用中文简洁、准确地回答，基于给出的 diff、说明与参考资料，不确定就明说，不要编造。' },
          {
            role: 'user',
            content: `文件：${ctx.file}\n位置：${ctx.header}\n\n【diff】\n${ctx.diffText}\n` +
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
              hunkContext ? `\n【该 hunk 的完整改动】\n${hunkContext}` : '',
              kbRes.block || '', '', '请只针对【选中的代码】作答。'
            ].filter(x => x !== '').join('\n')
          }
        ]
      }));
      const sels = store.sels || {};
      const prev = sels[selId] || { thread: [] };
      sels[selId] = {
        file, lines, hunkHeader, code,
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
      const history = (sel.thread || []).slice(-6)
        .map(t => `${t.q ? '问：' + t.q : '（首次解读）'}\n答：${t.a}`).join('\n\n');
      const kbRes = useKb && repo && !/^gitlab-mr:/.test(repo || '') ? await kb.buildBlock(repo, `${sel.file || ''}\n${sel.code}\n${question}`, 2) : { block: '', used: 0 };
      const r = await withAgentRepo(repo, store.target, (repoPath) => agent.aiAnswer({
        agentPayload: {
          kind: 'selection', repoPath, filePath: sel.file, header: sel.lines,
          diffText: sel.code, selectionText: sel.code, question,
          mrTitle: [store.base, store.target].filter(Boolean).join(' → ') + (store.mr ? ` · MR !${store.mr.iid}` : '')
        },
        messages: [
          { role: 'system', content: '你是资深代码走读助手，围绕用户选中的这几行代码回答问题。用中文，简洁准确，落到具体的变量、条件、调用关系上；依据不足就明说，不要编造。' },
          {
            role: 'user',
            content: `文件：${sel.file || '未知'}\n${sel.lines ? '选中行：' + sel.lines + '\n' : ''}` +
              (sel.hunkHeader ? `所在 hunk：${sel.hunkHeader}\n` : '') +
              `\n【选中的代码】\n${sel.code}\n` +
              (kbRes.block || '') +
              (history ? `\n【之前的问答】\n${history}\n` : '') +
              `\n【用户问题】${question}`
          }
        ]
      }));
      sel.thread = [...(sel.thread || []), { q: question, a: r.answer, via: r.via, at: new Date().toISOString() }];
      if (key) await saveStore(key, store);
      return json(res, 200, { answer: r.answer, via: r.via, agent: r.agent, warning: r.warning, kbUsed: kbRes.used });
    }

    return json(res, 404, { error: 'API 不存在：' + pathname });
  }

  // webhook 幂等记录用的元数据助手（依赖注入的 metaRepo）
  function metaRepoGet(col, id) { return deps.meta && deps.meta.get(col, id); }
  function metaRepoPut(col, obj) { try { deps.meta && deps.meta.put(col, obj); } catch (e) { /* 忽略 */ } }

  return { handleApi, readBody, json };
}

module.exports = { createApi, isFuncLine };
