// server.js —— 智鉴 Argus v2 入口（零依赖，Node >= 18）
// 渐进式部署（6.0）：不装任何外部组件即可运行（个人模式默认值）；
// config.yaml 只写需要改的项（storage / queue / auth / gitlab / agent / title）。
// 启动：node server.js [端口]   默认 8788
// 监听：默认只绑 127.0.0.1；部署到服务器需要对局域网/公网提供服务时设 CRV_HOST=0.0.0.0
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.argv[2]) || Number(process.env.CRV_PORT) || 8788;
const HOST = process.env.CRV_HOST || '127.0.0.1';
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');

// ---------- 站点工作目录（v2.5）：首次启动选一次，之后持久化、不再问 ----------
// ARGUS_DATA_DIR 直接指定工作目录；未指定时沿用 ROOT/data/site.json 引导。
const { readSite, writeSite, defaultDataDir } = require('./src/core/site');
const siteInfo = readSite();
let currentDataDir = (siteInfo && siteInfo.dataDir) || defaultDataDir();
const DATA_DIR = currentDataDir;

// ---------- 极简 YAML 子集解析（缩进栈驱动，支持任意层级嵌套映射 + 标量，零依赖） ----------
// v2.20：补了「行内数组 [a, b]」（gitlab.autoReview.onActions 要用）。
// 为什么不引 yaml 库：这个项目零依赖是硬约束；而且此前所有配置项都是标量，
// 只有新加的 onActions 是列表 —— 为它引一整个 YAML 解析器不划算。
function parseTinyScalar(val) {
  const v = String(val == null ? '' : val).replace(/^["']|["']$/g, '');
  // 行内数组：[open, reopen] → ['open','reopen']（元素不再递归解析，配置里只会是简单标识符）
  if (/^\[.*\]$/.test(v)) {
    const body = v.slice(1, -1).trim();
    if (!body) return [];
    return body.split(',').map(s => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
  }
  return v;
}
function parseTinyYaml(text) {
  const root = {};
  const stack = [{ indent: -1, obj: root }];
  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.replace(/#.*$/, '').replace(/\s+$/, '');
    if (!line.trim()) continue;
    const indent = line.length - line.replace(/^ */, '').length;
    const m = /^([\w.-]+):\s*(.*)$/.exec(line.trim());
    if (!m) continue;
    const key = m[1], val = m[2];
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();
    const cur = stack[stack.length - 1].obj;
    if (val === '') {
      cur[key] = {};
      stack.push({ indent, obj: cur[key] });
    } else {
      cur[key] = parseTinyScalar(val);
    }
  }
  return root;
}

function loadConfig() {
  const file = process.env.CRV_CONFIG || path.join(ROOT, 'config.yaml');
  try { return parseTinyYaml(fs.readFileSync(file, 'utf8')); }
  catch (e) {
    if (process.env.CRV_CONFIG) throw new Error('读取 CRV_CONFIG 失败：' + e.message);
    return {}; /* silent-ok: 没有显式指定配置文件时沿用单机默认值 */
  }
}

// ---------- 装配适配器（全部有零依赖默认实现） ----------
const { validateDeployment, resolveDeploymentEnv } = require('./src/core/deployment');
const config = resolveDeploymentEnv(loadConfig());
const deployment = validateDeployment(config);
const activeActive = deployment.mode === 'active-active';
const { createArtifactStore } = require('./src/storage/artifactStore');
const { createMetadataRepo } = require('./src/storage/metadata');
const { createQueue } = require('./src/queue/inqueue');
const { createLlm } = require('./src/engine/llm');
const { createKb } = require('./src/engine/kb');
const { createAgent } = require('./src/engine/agent');
const { createExplainer } = require('./src/engine/explainer');
const { createDetector } = require('./src/engine/detector');
const { createRules } = require('./src/engine/rules');
// 多 GitLab 实例：单实例 client 工厂保留（gateway 内部用它构造每个实例的 client），
// 但**不再把全局单例**交给 api / trigger —— 它们一律经 gateway 取「某个实例的 client」。
const { createGateway } = require('./src/gitlab/gateway');
const { createGitlabInstanceStore } = require('./src/storage/gitlabInstanceStore');
const { createArchive } = require('./src/report/archive');
const { buildReportHtml } = require('./src/report/report');
const { createApi } = require('./src/http/api');
const { Auth, routePerm, atLeast, ROLE_LABEL } = require('./src/core/auth');
// v2.16.0：API/MCP 外部触发的触发服务层 + MCP JSON-RPC 服务
const { createTriggerService } = require('./src/trigger/trigger');
const { createMcpServer } = require('./src/mcp/server');

const artifacts = createArtifactStore(config.storage, DATA_DIR);
const meta = createMetadataRepo(config.storage, DATA_DIR, deployment);
const queue = createQueue(config.queue, meta, deployment);
const settingsDir = activeActive && config.deployment.settingsDir;
const llm = createLlm(settingsDir || DATA_DIR);
// 另一副本的编辑无法清除本进程的检索缓存，AA 从共享对象读取最新文档。
const kb = createKb(artifacts, activeActive ? { cacheMs: 0 } : undefined);
// v2.15.28：后台运行日志（模型/agent/API 请求与响应）。默认关闭，设置里开启；
// 只保留最近 N 天（默认 1 天），落盘前统一打码，路径 data/logs/run-YYYY-MM-DD.jsonl。
const { createRunLog } = require('./src/core/runlog');
const { createAdoptionPreview } = require('./src/gitlab/ownership');
const { sensitivePath, apiLogEntry } = require('./src/core/logprivacy');
const runlog = createRunLog({ dataDir: DATA_DIR, llm, ratingMail: config.rating?.mail });
require('./src/engine/llm').setRunLog(runlog);   // 模型调用也进运行日志（llm 模块级注入点）
// v2.20（T06）：全局并发闸门（第 3 层，唯一硬边界）。
// 为什么需要：queue.concurrency（任务级，默认 2）× settings.concurrency（任务内 model 3 / agent 2）
//   相乘会失控（10 任务 × 10 模型 = 100 路必炸），这一层不受前两层影响。
// 为什么两个池：一次 agent 调用动辄 45s，与模型共用槽会让模型请求全排在 agent 后面饿死
//   （用户看到的是「说明卡住不动」）；反过来 agent 失控是拖死本机 CPU/内存，保护的也不是网关。
// waitMs：排队超过它就回「系统正忙」（GATE_BUSY），不让用户干等到 HTTP 超时。
const { createGate } = require('./src/engine/gate');
const gateCfg = (config && config.gate) || {};
const gateRedis = activeActive && new (require('./src/queue/redisqueue').RedisClient)({
  url: config.queue.redis.url, timeoutMs: Math.min(5000, Number(gateCfg.leaseMs || 30000) / 4)
});
function configuredGate(name) {
  if (!activeActive) return createGate(gateCfg[name], gateCfg.waitMs);
  return require('./src/engine/redisGate').createRedisGate({ redis: gateRedis, prefix: config.queue.redis.prefix,
    siteId: deployment.siteId, name, limit: gateCfg[name], waitMs: gateCfg.waitMs, leaseMs: gateCfg.leaseMs });
}
const llmGate = configuredGate('llm');
const agentGate = configuredGate('agent');
require('./src/engine/llm').setLlmGate(llmGate);
require('./src/engine/agent').setAgentGate(agentGate);
const agent = createAgent({ llm, dataDir: DATA_DIR, config, runlog });
const rules = createRules(settingsDir || DATA_DIR);
const archive = createArchive(DATA_DIR, meta, buildReportHtml, activeActive ? artifacts : null);
// v2.15.6：cookie 名默认带端口 —— 浏览器 cookie 不区分端口，同机多实例会互相顶掉登录态
const auth = new Auth(DATA_DIR, config, meta, { cookieName: 'crv_token_' + PORT });
const appTitle = config.title || '智鉴 Argus';
// v2.4：把 git 地址拉到用户指定的工作目录（只写空目录，已存在由 api 层提前 409 拦住）
const { cloneRepo, fetchRepo, listBranches } = require('./src/core/git');
const { dirState } = require('./src/core/fs');
queue.on('clone', async (job, ctx) => {
  const { gitUrl, target, branch } = job.payload;
  if (dirState(target) === 'repo' || dirState(target) === 'nonempty') {
    throw new Error('目标目录已有内容，已中止（不覆盖本地已有目录）：' + target);
  }
  ctx.report(`开始克隆 ${gitUrl} → ${target}`);
  // 不浅克隆：评审要看 base/target 两个分支，浅克隆会丢分支导致选不出来
  await cloneRepo(gitUrl, target, { branch, onLog: line => ctx.report(line.trim().slice(0, 160)) });
  ctx.report('克隆完成');
  job.result = { path: target };
});
queue.on('fetch', async (job, ctx) => {
  const { repo } = job.payload;
  ctx.report('拉取远端最新（不改变你的本地工作区）…');
  await fetchRepo(repo, line => ctx.report(line.trim().slice(0, 160)));
  const { branches, current } = listBranches(repo);
  job.result = { branches, current };
  ctx.report('已完成');
});

const explainer = createExplainer({ artifacts, llm, kb, agent, queue });
const detector = createDetector({ artifacts, llm, kb, queue, rules, agent });
// v2.14.0：代码走读旅程（逻辑顺序 + 逐处节点文案；无模型时确定性降级）
// getDataDir 延迟取值：组件知识缓存 data/kb/tech/ 要跟随站点工作目录热切换
const { createJourney } = require('./src/engine/journey');
const journey = createJourney({ artifacts, llm, agent, queue, getDataDir: () => currentDataDir });
// v2.8.1：评测台（bench）—— 「比较器」语义：不做生成，勾选已有报告（含组合信息）→
// 发起时快照 → AI 评委（模型或本地 agent）逐处打分 → 可归档对比报告。
// getDataDir 延迟取值以兼容站点工作目录热切换。
const { createBench } = require('./src/engine/bench');
const bench = createBench({ artifacts, llm, agent, queue, meta: activeActive ? meta : null, getDataDir: () => currentDataDir });
// v2.9.5：审稿人（Critic）—— 检查 AI 说明是否人能看懂、不偷懒（模型或本地 agent）
const { createCritic } = require('./src/engine/critic');
const critic = createCritic({ artifacts, llm, agent, queue });

// ---------- 站点热切换（v2.5）：改完目录不用重启 ----------
// 依次通知所有持有目录的对象重算内部路径；最后写 site.json（指针 + 新目录自标识两处）。
function sameDataDir(a, b) {
  try { return fs.realpathSync(String(a)) === fs.realpathSync(String(b)); }
  catch (e) { return path.resolve(String(a)) === path.resolve(String(b)); }
}
const site = {
  get: readSite,
  set: writeSite,
  configured: !!(siteInfo && siteInfo.dataDir),
  getDataDir: () => currentDataDir,
  switchTo(newDataDir, codeDir) {
    const dataDirChanged = !sameDataDir(currentDataDir, newDataDir);
    currentDataDir = newDataDir;
    // 各适配器带 setRoot 才切（如 S3/Sqlite/Postgres 等外部存储不适用本地目录切换）
    for (const m of [artifacts, meta, llm, rules, archive, auth, agent, runlog, instances, gateway]) {
      if (settingsDir && (m === llm || m === rules)) continue;
      if (m && typeof m.setRoot === 'function') m.setRoot(newDataDir);
    }
    // 主密钥跟着站点数据目录走：未用环境变量时它就在 <dataDir>/gitlab-secrets.key。
    // 启动时可能按空默认目录生成过临时钥匙；切到旧数据目录后必须重新加载，否则密文令牌全解不开。
    if (!activeActive) reloadCryptoForDataDir(newDataDir);
    writeSite({
      dataDir: newDataDir,
      codeDir: codeDir || (siteInfo && siteInfo.codeDir) || null,
      createdAt: (siteInfo && siteInfo.createdAt) || new Date().toISOString()
    });
    site.configured = true;
    console.log(`[site] 站点工作目录已切换：${newDataDir}（代码目录：${codeDir || path.join(newDataDir, 'repos')}）`);
    // 队列也在旧目录启动时预热过；切到旧数据目录后要重新装载该目录里的未完成任务，
    // 否则记录停在 running（界面显示进度失联），但进程内没有执行器、停止也找不到它。
    let queueReload = null;
    if (dataDirChanged && queue && typeof queue.resetForRoot === 'function' && queue.resetForRoot()) {
      queueReload = Promise.resolve(queue.resume()).then(n => {
        if (n) console.log(`[queue] 站点目录切换后已恢复 ${n} 个未完成任务（断点续跑）`);
        return n;
      }).catch(e => {
        console.error('[queue] 站点目录切换后恢复任务失败：' + ((e && e.message) || String(e)));
      });
    }
    return queueReload;
  }
};

// v2.18：评审组合（Review Preset）—— 复用 metadata 的 collection='presets'（一项一个文件，原子写）。
// 不新写存储适配器的理由见 docs/system_design-preset.md §1.2：并发保存天然不互相覆盖，
// 切 storage.metadata: postgres 即可跨实例共享团队组合，且 meta 已注入 api / trigger，装配最省。
// 工具池用**函数**注入（组合里的 id 与池子实时对齐 —— 池里换 key，组合自动跟着走，不会留僵尸配置）。
const { createPresetStore } = require('./src/storage/presetStore');
const presets = createPresetStore({
  meta,
  toolCatalog: () => {
    const models = (llm && typeof llm.modelToolEntries === 'function') ? llm.modelToolEntries() : [];
    const agents = (agent && typeof agent.agentToolEntries === 'function') ? agent.agentToolEntries() : [];
    return models.concat(agents);
  }
});

// v2.23：GitLab 实例（多实例的唯一存储与唯一取 client 的入口）。
// 放在 presets 之后：实例的组合字段要靠它做「团队组合」校验与失效标记。
// 从 config.yaml 的迁移是惰性的（首次读时播种一次），这里只装配，不做 IO。
// v2.34：凭据加密主密钥。优先取部署方提供的环境变量（ARGUS_SECRET_KEY / ARGUS_SECRET_KEY_FILE），
// 否则用数据目录下独立生成的 gitlab-secrets.key（0600，与实例记录不同文件）——
// 主密钥绝不写进实例 JSON，也绝不复用 webhookSecret（那个值会显示在面板上）。
const { loadKeyMaterial, createSecretCrypto } = require('./src/gitlab/secretCrypto');
const cryptoLog = (level, msg) => console.log('[crypto] ' + (level === 'warn' ? '警告：' : '') + msg);
let keyMaterial = loadKeyMaterial({
  ...(activeActive ? { env: { ARGUS_SECRET_KEY: process.env.ARGUS_SECRET_KEY } } : { dataDir: DATA_DIR }),
  log: cryptoLog
});
let cryptoBox = createSecretCrypto({ key: keyMaterial && keyMaterial.key });
if (!cryptoBox.available) {
  if (activeActive) console.error('[crypto] 请检查 ARGUS_SECRET_KEY 的 32 字节密钥格式');
  console.log('[crypto] 警告：没有可用的主密钥 —— 拉代码密码无法保存（历史明文令牌仍可读）');
}
const instances = createGitlabInstanceStore({ meta, config, presets, crypto: cryptoBox });
const gateway = createGateway({ config, instances });
// 主密钥可能随站点目录切换而更新；adoptionPreview 走一层延迟引用，始终用当前钥匙派生签名。
let adoptionPreviewImpl = createAdoptionPreview(keyMaterial?.key);
const adoptionPreview = (...args) => adoptionPreviewImpl(...args);

// 站点数据目录热切换时重新装主密钥（只影响引用同一 dataDir 的本地密文；环境变量模式保持原优先级）。
function reloadCryptoForDataDir(dataDir) {
  keyMaterial = loadKeyMaterial({
    ...(activeActive ? { env: { ARGUS_SECRET_KEY: process.env.ARGUS_SECRET_KEY } } : { dataDir }),
    log: cryptoLog
  });
  cryptoBox = createSecretCrypto({ key: keyMaterial && keyMaterial.key });
  if (instances && typeof instances.setCrypto === 'function') instances.setCrypto(cryptoBox);
  adoptionPreviewImpl = createAdoptionPreview(keyMaterial?.key);
  if (!cryptoBox.available) {
    if (activeActive) console.error('[crypto] 请检查 ARGUS_SECRET_KEY 的 32 字节密钥格式');
    console.log('[crypto] 警告：没有可用的主密钥 —— 拉代码密码无法保存（历史明文令牌仍可读）');
  }
}

const trigger = createTriggerService({ artifacts, queue, llm, kb, agent, config, auth, site, gitlab: gateway, instances, runlog, meta, presets });
const mcp = createMcpServer({ trigger, appVersion: (() => {
  try { return fs.readFileSync(path.join(ROOT, '..', 'VERSION'), 'utf8').trim(); }
  catch (e) { return '2.15.53'; }
})() });

const api = createApi({ adoptionPreview,
  artifacts, queue, llm, kb, agent, config, appTitle, rules, gitlab: gateway, instances, archive, auth, meta, site, bench, critic, runlog, trigger, presets,
  // v2.20（T06）：闸门实例注入 —— /api/version 与 /api/history 只读它们的数字（不给 endpoint/key）
  gates: { llm: llmGate, agent: agentGate } });

// 队列提交终态后通知。发布在评审处理器及并发槽之外运行。
queue.onTerminal = job => api.settleReviewRound(job);

// ---------- 静态资源 ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8', '.svg': 'image/svg+xml'
};
function serveStatic(res, urlPath) {
  let p = urlPath === '/' ? '/index.html' : urlPath;
  try { p = decodeURIComponent(p); } catch (e) { /* 非法编码按原样，必然 404 */ } // 支持中文文件名（如内置文档）
  const file = path.join(PUBLIC_DIR, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); res.end('Not Found'); return;
  }
  // v2.34.3：先读盘、再发头。读盘失败时响应头还没发出，顶层兜底才能干净地写 500；
  // 若先 writeHead(200) 再读盘，读盘抛错 → catch 里二次 writeHead → ERR_HTTP_HEADERS_SENT
  // → async handler 的未处理拒绝 → 整个进程退出（一个请求失败拖垮平台）。
  const buf = fs.readFileSync(file);
  // 静态资源不缓存：前端迭代后用户刷新即生效，不必手动清缓存（改过 app.js/styles.css 时尤其关键）
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
    'Cache-Control': 'no-cache, must-revalidate'
  });
  return res.end(buf);
}

// ---------- 鉴权（M1 / v2.3）：无需登录的 API 白名单 ----------
// 登录默认开启，因此「引导所需」的接口必须放行：config（是否要登录/是否要初始化）、
// register（首个所有者靠它创建）、login、me（前端判断当前是否已登录）、webhook（GitLab 回调带签名）、
// site/config + site/init（v2.5：站点引导发生在创建账号之前 —— 账号表就在 dataDir 里，必须先定 dataDir；
//   安全：site/init 仅在「尚未配置」时按白名单放行，已配置后 authGate 会改走 routePerm，见下方注释）
const PUBLIC_APIS = new Set([
  '/api/auth/login', '/api/auth/register', '/api/auth/config', '/api/auth/me', '/api/webhook/gitlab',
  '/api/site/config', '/api/site/init',
  '/api/version'   // 版本自报：未登录也要能看，用于排查「页面是不是旧版」
]);

// v2.20.4：只读访客（从 GitLab 深链点进来的未登录用户）能调的接口。
// 用户原话：「通过 gitlab 深链点进平台的，只能看当前项目的，不能更改，必须要登陆后才可以重新触发」。
// 口径只有一条硬约束：**这里列的全是只读**（不落盘、不调模型、不写 GitLab）。
//   · /api/gitlab/open 是 POST 只是为了带 body，语义是「打开这一份产物」——
//     viewer/访客仅阅读缓存，不认领实例、不落盘；只能开 MR 产物。
//   · 其它写接口一律不放行（401），与「登录后才能操作」对齐。
const GUEST_READ_APIS = new Set([
  'POST /api/gitlab/open',
  'GET /api/store',
  'GET /api/comments',
  'GET /api/job',
  'GET /api/jobs',
  'GET /api/files',
  'GET /api/code',
  'GET /api/journey',
  // v2.22.0（§7.5.1）：独立总览页的数据 —— 与 GET /api/journey 同级别的只读内容
  'GET /api/journey/view'
  // v2.30 记：曾想把 GET /api/store/hunk 也加进来（弹窗读单条说明要用它），
  // 但 c3-authz 守着「匿名访问必须 401」——那条断言是对的：
  // 单条说明含完整正文与追问记录，比 /api/store 的元信息敏感，
  // 不能因为「总览页是静态文件、访客能打开」就顺带放行数据接口。
  // 改成让弹窗在 401 时**给出可操作的提示**（见 journey-overview.html 的 401 文案），
  // 而不是放宽鉴权。用例侧则改用已登录实例（见 u20-journey-overview.js）。
]);

function isGuestReadAllowed(method, pathname) {
  if (activeActive && method === 'GET' && /^\/api\/jobs\/[^/]+$/.test(pathname)) return true;
  return GUEST_READ_APIS.has(method + ' ' + pathname);
}

function authGate(req, pathname) {
  if (!auth.enabled) return { ok: true, user: { id: 'local', username: 'local', displayName: '本地模式', role: 'owner' } };
  // 安全（v2.6.30）：/api/site/init 只在「站点尚未配置」时免登录放行（引导必须发生在建账号之前）；
  // 已配置后继续留在白名单就等于绕过权限矩阵 —— 必须回到 routePerm（developer）校验。
  const siteInitOpen = pathname === '/api/site/init' && !site.configured;
  if ((PUBLIC_APIS.has(pathname) && (pathname !== '/api/site/init' || siteInitOpen)) || !pathname.startsWith('/api/')) {
    return { ok: true, user: null };
  }
  const resolved = auth.resolveUser(req, { readOnly: req.method === 'GET' || pathname === '/api/gitlab/open' ||
    pathname === '/api/files' || pathname === '/api/gitlab/instances/adopt' });
  if (resolved?.then) return resolved.then(user => authorizeApiUser(req, pathname, user));
  return authorizeApiUser(req, pathname, resolved);
}

function authorizeApiUser(req, pathname, user) {
  // v2.20.4：未登录 + 只读白名单 → 放行，但**明确标成访客**（下游据此只给 MR 产物、不给写）。
  // 不标成 viewer：viewer 在权限矩阵里是能读全站仓库的，访客只能读他手上那一条深链。
  if (!user && isGuestReadAllowed(req.method, pathname)) {
    return { ok: true, user: null, guest: true };
  }
  if (!user && req.method === 'POST' && pathname === '/api/gitlab/instances/adopt') {
    return { ok: false, code: 403, error: '认领实例需要 developer 权限', needLogin: true };
  }
  if (!user) return { ok: false, code: 401, error: '未登录', needLogin: true };
  const perm = routePerm(req.method, pathname);
  if (!atLeast(user.role, perm)) {
    return { ok: false, code: 403, error: `权限不足：该操作至少需要「${ROLE_LABEL[perm] || perm}」角色（当前：${ROLE_LABEL[user.role] || user.role}）` };
  }
  return { ok: true, user };
}

// v2.16.0：MCP over HTTP 的鉴权入口 —— 复用 auth.resolveUser（认 Bearer 与 cookie）。
// 工具级角色门禁（generate=developer / check=reviewer / 查询=viewer）在 mcp/server.js 里做。
async function mcpGate(req) {
  if (!auth.enabled) return { ok: true, user: { id: 'local', username: 'local', displayName: '本地模式', role: 'owner' } };
  const user = await auth.resolveUser(req);
  if (!user) return { ok: false, code: 401, error: '未登录', needLogin: true };
  return { ok: true, user };
}

// ---------- HTTP 服务 ----------
// v2.34.3：请求处理体抽成具名 async 函数，createServer 里用 .catch 显式收敛拒绝。
// 旧写法是 http.createServer(async (req,res)=>{...})，catch 块内再抛的异常会变成
// unhandled rejection，Node 22 直接退出进程。这里只收敛「本请求」的拒绝，作用域最小，
// 不注册全局 process.on('unhandledRejection'/'uncaughtException') —— 全局监听会掩盖问题、
// 且与项目「禁止静默失败」守卫冲突。
async function handle(req, res) {
  const u = new URL(req.url, 'http://localhost');
  // v2.15.28：一条 API 请求 = 一条运行日志（方法 / 路径 / 状态 / 耗时 / 请求体 / 响应体摘要）。
  // 只记 /api/*，且不记日志接口自身（否则打开日志页就把自己刷满）。
  req._runlogSensitive = res._runlogSensitive = sensitivePath(u.pathname);
  const logThis = u.pathname.startsWith('/api/') && !u.pathname.startsWith('/api/logs');
  if (logThis) {
    const t0 = Date.now();
    res.on('finish', () => {
      try {
        if (req._readOnlyRequest) return;
        runlog.write(apiLogEntry(req, res, u.pathname, Date.now() - t0));
      } catch (e) { /* silent-ok: 日志失败绝不影响请求 */ }
    });
  }
  try {
    if (u.pathname.startsWith('/api/')) {
      let gate = authGate(req, u.pathname);
      if (gate?.then) gate = await gate;
      if (gate.ok && gate.user) req._runlogUser = gate.user.username || '';
      const reading = req.method === 'GET' || u.pathname === '/api/gitlab/open' || u.pathname === '/api/files';
      req._readOnlyRequest = !!gate.guest || ((!gate.user || gate.user.role === 'viewer') && reading)
        || (!gate.ok && u.pathname === '/api/gitlab/instances/adopt');
      if (!gate.ok) return api.json(res, gate.code, { error: gate.error, needLogin: !!gate.needLogin });
      const body = req.method === 'POST' ? await api.readBody(req) : {};
      // v2.20.4：访客标记透传给接口层（只读访问者：只能开 MR 产物、不能写）
      if (gate.guest) req._guest = true;
      return await api.handleApi(req, res, u.pathname, body, gate.user);
    }
    // v2.16.0：MCP over HTTP/SSE（复用 authGate 鉴权，工具级角色门禁在 mcp/server.js）
    if (u.pathname === '/mcp') {
      const gate = await mcpGate(req);
      if (!gate.ok) return api.json(res, gate.code, { error: gate.error, needLogin: !!gate.needLogin });
      if (req.method !== 'POST') return api.json(res, 405, { error: 'MCP 仅支持 POST' });
      const body = await api.readBody(req);
      const result = await mcp.handle(body, { user: gate.user, allowRepo: repo => trigger.repoAllowed(repo, gate.user), via: 'mcp' });
      if (result == null) { res.writeHead(202, { 'Content-Type': 'application/json; charset=utf-8' }); return res.end('{}'); }
      return api.json(res, 200, result);
    }
    return serveStatic(res, u.pathname);
  } catch (e) {
    // v2.34.3：响应头已发出（或响应已结束 / 连接已销毁）时，绝不再写第二次响应。
    // 二次 writeHead 会抛 ERR_HTTP_HEADERS_SENT，而它发生在 catch 块内部 —— 正是
    // 「一个请求失败 → 整个平台退出」那次事故的直接原因。此时只记日志并放弃兜底写响应。
    const errorSummary = req._runlogSensitive ? '敏感接口请求失败' : runlog.redact((e && e.message) || String(e));
    if (res.headersSent || res.writableEnded || res.destroyed || (res.socket && res.socket.destroyed)) {
      console.error('[api] 未处理异常（响应已发出，放弃兜底写响应）：' + errorSummary);
      return;
    }
    // v2.6.33（加固 8）：客户端输入类错误（readBody 抛出）按其携带的状态码返回
    // （坏 JSON → 400「请求体不是合法 JSON」、超限 → 413「请求体过大」）；
    // 其余未处理异常统一 500 且不回显原始错误（可能含内部路径），只打服务端日志。
    if (e && e.status) {
      api.json(res, e.status, { error: e.message });
      // 413 时客户端往往还在继续发送：响应写出后直接断开连接，不再陪它收剩余数据
      if (e.status === 413) res.on('finish', () => { try { req.destroy(); } catch (_) { /* 忽略 */ } });
      return;
    }
    console.error('[api] 未处理异常：' + errorSummary);
    return api.json(res, 500, { error: '服务器内部错误' });
  }
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(e => {
    // 最后一道、作用域最小的兜底：只处理「本请求」的 handle 拒绝，不注册任何全局监听。
    // 必须留日志（绝不静默），且响应头已发出时不再二次写响应。
    const msg = req._runlogSensitive ? '敏感接口请求失败' : runlog.redact((e && e.message) || String(e));
    if (res.headersSent || res.writableEnded || res.destroyed || (res.socket && res.socket.destroyed)) {
      console.error('[api] 请求处理拒绝（响应已发出，放弃兜底写响应）：' + msg);
      return;
    }
    console.error('[api] 请求处理拒绝（catch 之外）：' + msg);
    try { api.json(res, 500, { error: '服务器内部错误' }); }
    catch (e2) { console.error('[api] 兜底写 500 也失败：' + (req._runlogSensitive ? '敏感接口响应失败' : runlog.redact((e2 && e2.message) || String(e2)))); }
  });
});

// 监听失败时给可操作提示，而不是抛一整段堆栈（start.sh 会提前探测，这里兜住直接 node 启动的情况）
server.on('error', (e) => {
  const code = e && e.code;
  if (code === 'EADDRINUSE') {
    console.error(`[启动失败] 端口 ${PORT} 已被占用（${HOST}:${PORT}）`);
    console.error(`  换个端口：node server.js ${PORT + 1}`);
    console.error(`  查占用：  lsof -nP -iTCP:${PORT} -sTCP:LISTEN   # Linux: ss -ltnp | grep :${PORT}`);
    console.error(`           Windows: netstat -ano | findstr :${PORT}   → taskkill /PID <PID> /F`);
  } else if (code === 'EACCES') {
    console.error(`[启动失败] 无权限绑定 ${HOST}:${PORT}（<1024 的端口需要 root）`);
    console.error(`  建议改用 8788 / 8799 这类 >1024 的端口。`);
  } else if (code === 'EADDRNOTAVAIL') {
    console.error(`[启动失败] 监听地址不可用：${HOST}（本机没有这个 IP）`);
    console.error(`  CRV_HOST 只能填本机已有的地址，或用 0.0.0.0 监听全部网卡。`);
  } else {
    console.error('[启动失败] ' + (e && e.message ? e.message : String(e)));
  }
  process.exit(1);
});

// 测试可 require 这个模块拿解析器（设 CRV_NO_LISTEN=1 时不监听端口）
module.exports = { parseTinyYaml, parseTinyScalar };

function startWorkers() {
  // v2.23：先把「GitLab 实例」预热好（老部署的 config.yaml 在这里被迁移成一条实例），
  // 再恢复队列 —— 顺序不能反：恢复出来的 MR 任务要在收尾时按实例回写评论。
  // 播种失败只打日志，绝不阻止启动（面板会显示「读取失败」，用户还能手工新增）。
  return Promise.resolve(instances.warmup()).catch(e => {
    console.error('[gitlab] 实例预热失败（不影响启动）：' + ((e && e.message) || String(e)));
  }).then(() => queue.resume());
}

async function announce(resumed) {
  console.log(`${appTitle} v2 已启动：http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}` +
    (HOST === '0.0.0.0' ? '（已监听 0.0.0.0，局域网可访问）' : ''));
  if (activeActive) console.log('active-active · 站点 ' + deployment.siteId + ' · PG Worker ' + queue.workerId + ' · 产物存储 S3');
  else console.log('零依赖个人模式 · 产物存储：' + ((config.storage && config.storage.artifacts) || 'local') +
    '（' + path.join(DATA_DIR, 'reviews') + '，格式兼容 v1）');
  api.recoverReviewRounds().catch(e => console.error('[gitlab] 恢复评审收尾失败：' + e.message));
  if (resumed) console.log(`已恢复 ${resumed} 个未完成任务（断点续跑）`);
  if (auth.enabled) {
    if (await auth.needsSetup()) console.log('登录已开启（默认）：首次打开页面请「创建所有者账号」，第一个注册的账号即为所有者');
    else {
      // 明确列出已有账号（尤其 owner）：换目录/复用旧数据时，一眼看出「为什么提示账号已存在」
      const list = await auth.listUsers();
      const owner = list.find(u => u.role === 'owner');
      const names = list.slice(0, 3).map(u => u.username).join('、') + (list.length > 3 ? ' 等' : '');
      console.log(`登录已开启：共 ${list.length} 个账号（${names}）${owner ? '，owner：' + owner.username : ''}` +
        ' —— 打开页面用已有账号登录，不需要再注册');
    }
    if (!(await auth.allowSignup)) console.log('自助注册已关闭（默认：站点已有账号即关闭；开放请写 auth.allowSignup: true）：新账号需管理员在「用户管理」里创建');
  } else {
    console.log('免登录个人模式（auth.enabled: false）：评论作者记为 local；需要署名与 @成员请开启登录');
  }
  console.log('先在页面右上角「设置」里配置 GLM / DeepSeek 的 API Key。');
  // 实例计数：升级用户一眼看出「config.yaml 里那套配置已经迁成一条实例了」
  const glCounts = instances.counts();
  if (glCounts.total) console.log(`GitLab 实例：${glCounts.total} 个（启用 ${glCounts.enabled} 个）`);
  else console.log('GitLab 实例：0 个（需要接入时在页面「GitLab MR」面板里新增）');
}

function startupFailed(e) {
  console.error('启动失败：' + e.message);
  process.exit(1);
}

if (process.env.CRV_NO_LISTEN !== '1') {
  if (activeActive) {
    Promise.all([queue.ready, auth.ready, llmGate.stats(), agentGate.stats(), artifacts.client.checkBucket(artifacts.prefix)])
      .then(() => archive.importLocalHtml()).then(count => {
        if (count) console.log('[archive] 已将 ' + count + ' 份本机旧报告导入 S3');
        return startWorkers();
      })
      .then(resumed => server.listen(PORT, HOST, () => announce(resumed).catch(startupFailed))).catch(startupFailed);
  } else server.listen(PORT, HOST, () => startWorkers().then(announce).catch(startupFailed));
}

process.on('exit', () => agent.stopBridgeChild());
process.on('SIGINT', () => { agent.stopBridgeChild(); process.exit(0); });
process.on('SIGTERM', () => {
  const exit = () => { agent.stopBridgeChild(); process.exit(0); };
  if (!activeActive) return exit();
  queue.stopClaiming();
  setTimeout(exit, queue.leaseMs).unref();
  Promise.all([new Promise(resolve => server.close(resolve)), queue.drain()]).then(exit, e => {
    console.error('[pg-queue] 停机排空失败：' + e.message);
    exit();
  });
});
