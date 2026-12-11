// core/auth.js —— M1 用户与权限（RBAC + 会话）
// 设计原则（6.0 渐进式部署）：零依赖不变（本地 JSON 用户表 data/users.json + scrypt + 会话落盘）。
// v2.3：本地/个人模式也默认开启登录（评论要有真实作者、能 @ 到具体成员）：
//   - auth.enabled 默认为 true；显式写 auth.enabled: false 才回到免登录的旧个人模式（作者 = local）。
//   - 用户表为空 = 尚未初始化：第一个注册的账号成为 owner（前端引导「创建所有者账号」）。
//   - auth.allowSignup: false → 关闭自助注册（邀请制），但首个所有者注册仍然放行，否则系统不可用。
// 角色：viewer < developer < reviewer < admin < owner（只提级不降级判断，权限用「最低角色」表达）。
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROLES = ['viewer', 'developer', 'reviewer', 'admin', 'owner'];
const ROLE_LABEL = { viewer: '只读访客', developer: '开发者', reviewer: '评审员', admin: '管理员', owner: '所有者' };

function rank(role) { const i = ROLES.indexOf(String(role || '').toLowerCase()); return i < 0 ? -1 : i; }
function atLeast(userRole, minRole) { return rank(userRole) >= rank(minRole); }

// 各 API 的最低角色（权限矩阵，M1 验收口径）
// 缺省 = viewer（登录即可读）。个人模式（auth 关闭）时调用方直接放行。
const ROUTE_PERMS = {
  'GET /api/rating/profiles': 'viewer', 'GET /api/rating/audit': 'admin',
  'POST /api/rating/profiles/draft': 'admin', 'POST /api/rating/profiles/publish': 'admin',
  'POST /api/rating/profiles/bind': 'admin', 'POST /api/rating/profiles/unbind': 'admin',
  'POST /api/comments/confirm': 'reviewer', 'POST /api/comments/unconfirm': 'reviewer',
  'GET /api/rating': 'viewer', 'GET /api/rating/standard': 'viewer',
  'POST /api/rating/generate': 'developer', 'POST /api/rating/mail/preview': 'developer',
  'POST /api/rating/mail/send': 'developer', 'POST /api/rating/mail/retry': 'developer', 'GET /api/rating/mail/log': 'developer',
  // 读：全部 viewer
  // 提问/解读/划词：developer
  // v2.4：工作目录（浏览只读；建目录/拉仓库属于写操作 → developer）
  // v2.5：站点工作目录初始化（引导发生在登录之前，路由在 PUBLIC_APIS 放行；这里仍登记以保持矩阵完整）
  'POST /api/site/init': 'developer',
  'POST /api/fs/mkdir': 'developer', 'POST /api/repo/prepare': 'developer', 'POST /api/repo/fetch': 'developer',
  'POST /api/ask': 'developer', 'POST /api/explain': 'developer',
  'POST /api/sel-explain': 'developer', 'POST /api/sel-ask': 'developer',
  'POST /api/generate': 'developer', 'POST /api/estimate': 'developer',
  // v2.16.0：API/MCP 外部触发的成本预评估 —— 与 /api/estimate 同级，收 repo 绝对路径并触发 git diff → developer
  'POST /api/external/estimate': 'developer',
  // v2.17：按项目保存的默认工具（说明/检查各一份勾选结果）
  // 读是「这个仓库上次勾了什么」→ 与评审产物同口径，viewer 可读；写会改变后续生成的默认行为 → developer。
  'GET /api/project-defaults': 'viewer',
  'POST /api/project-defaults': 'developer',
  // v2.14.0：代码走读旅程 —— 生成会消耗模型额度、写盘，按 developer；
  // 人工顺序与阅读进度都是「改动本次评审产物」的写操作，同样 developer（避免 viewer 改写别人的顺序）。
  // GET /api/journey 是评审产物的只读视图，与 /api/store 同口径 → viewer 可看。
  'POST /api/journey/generate': 'developer',
  // v2.15.20：改写类接口（重写建议稿 / 采用此稿 / 批量修正）此前漏配 → 落到缺省 viewer，
  //           只读访客能触发模型调用并改写说明。与 /api/explain 同级，统一 developer。
  'POST /api/explain/rewrite': 'developer', 'POST /api/explain/apply': 'developer',
  'POST /api/critic/fix': 'developer',
  'POST /api/journey/order': 'developer',
  // v2.24：恢复顺序（§8.4）与人工调整同权限 —— 它改的就是人工顺序
  'POST /api/journey/order-restore': 'developer',
  'POST /api/journey/progress': 'developer',
  'GET /api/journey': 'viewer',
  // v2.14.2：任务列表（刷新后恢复进度框）—— 只读，与 /api/job 同口径
  'GET /api/jobs': 'viewer',
  // v2.6.30 安全修复：/api/diff 会把评审上下文落盘（reviews/<key>.json），不是纯读操作，不能再按缺省 viewer 放行
  'POST /api/diff': 'developer',
  'POST /api/findings/generate': 'reviewer',
  // v2.6.30 安全修复：/api/agent/status 会触发桥接进程拉起（有副作用）且历史上可被用来外送桥接 token
  'POST /api/agent/status': 'developer',
  // 评论：developer 可发（只读访客不能发，符合「Viewer = 只读」）；resolve 处置需要 reviewer
  'POST /api/comments/add': 'developer',
  'POST /api/comments/act': 'reviewer',
  // 发现处置（人守门）：reviewer
  'POST /api/findings/act': 'reviewer',
  // v2.15.22：对抗验证会调模型/agent 取证（消耗额度、写产物），与「运行 AI 检查」同级 → reviewer
  'POST /api/findings/verify': 'reviewer',
  'POST /api/hunk/keep': 'reviewer',
  // v2.15.31 说明 / 发现的版本：编辑说明与「追问」同级（developer），
  // 编辑发现与「发现处置」同级（reviewer）—— 谁能改结论，谁才能改结论的措辞。
  'POST /api/note/edit': 'developer', 'POST /api/note/version': 'developer', 'POST /api/note/restore': 'developer',
  'POST /api/finding/edit': 'reviewer', 'POST /api/finding/version': 'reviewer', 'POST /api/finding/restore': 'reviewer',
  'POST /api/store/clear': 'reviewer',
  // 报告归档 / 删除归档
  'POST /api/report/archive': 'reviewer', 'POST /api/reports/delete': 'admin',
  // 知识库维护 / 规则库 / 设置 / GitLab 配置
  'POST /api/kb/add': 'reviewer', 'POST /api/kb/delete': 'reviewer',
  // v2.15.0：知识库 git 来源 —— 会出网（clone/fetch）且写盘、起本地目录，按 reviewer
  'POST /api/kb/source/add': 'reviewer',
  'POST /api/kb/source/sync': 'reviewer',
  'POST /api/kb/source/delete': 'reviewer',
  // 导入 MR 需 developer；viewer 打开 MR 只读缓存产物；回写评论对外可见 → reviewer
  'POST /api/gitlab/import': 'developer', 'POST /api/gitlab/open': 'viewer',
  'POST /api/gitlab/push': 'reviewer',
  'POST /api/webhook/gitlab/review-done': 'admin',
  // v2.23 多 GitLab 实例面板：读实例列表/Webhook 地址 → viewer（只读访客能看见「接了哪几套」）；
  // 增删改 / 试连 / 重置 secret / 显示 secret 都会改变全站自动评审行为或吐出密钥 → developer；
  // 审计记录里是「谁在什么时候看过密钥」→ 只有 owner 能读（PRD 6.8）。
  //
  // v2.34 安全修复（漏洞 2）：这几个写接口从 developer **提到 owner**。
  // 它们能改的东西等于「把平台持有的凭据发到哪里」：
  //   · save      —— 能改 baseUrl（服务地址）与令牌，等于决定「原令牌被发到哪台服务器」；
  //   · test      —— 会带着该实例的令牌出网（可以拿来探测内网可达性）；
  //   · test-git  —— 同上，而且是**带凭据**的 git 请求；
  //   · regenerate-secret / reveal-secret —— 能重置/取出平台 secret（webhook 验签凭据）。
  // 一个 developer 若能改地址，就能让「写着 root 令牌的实例」去连自己的服务器 —— 这是提权。
  // 只读面板（列表 / Webhook 地址 / 角色说明）仍留给 viewer，不影响「只读访客能看见接了哪几套」。
  'GET /api/gitlab/instances': 'viewer',
  'GET /api/gitlab/instances/webhook-url': 'viewer',
  'POST /api/gitlab/instances/save': 'owner',
  'POST /api/gitlab/instances/delete': 'owner',
  'POST /api/gitlab/instances/test': 'owner',
  'POST /api/gitlab/instances/test-git': 'owner',
  'POST /api/gitlab/instances/regenerate-secret': 'owner',
  'POST /api/gitlab/instances/reveal-secret': 'owner',
  'GET /api/gitlab/instances/audit': 'owner',
  // v2.34.2 认领实例归属（旧产物「该属于哪套 GitLab」）：写产物、会出网校验 MR 是否存在。
  // 定 developer 而不是 owner：它**不碰密钥、不改实例档案**，只把「这份评审挂在哪个实例下」
  // 记清楚 —— 与 /api/gitlab/import（导入 MR 同样会写产物 + 出网）同级；
  // 若定成 owner，团队里真正干活的 developer 反而修不了自己的死产物。
  'POST /api/gitlab/instances/adopt': 'developer',
  // 取消任务：有副作用（会中断正在跑的生成/评审）→ developer
  'POST /api/job/cancel': 'developer',
  // 模型连通性测试：发起外部请求但只读、最小消耗 → developer
  'POST /api/llm/test': 'developer',
  // 注：/api/repo（加载仓库分支）、/api/files（取文件内容）、/api/code（读代码片段）
  //     都是只读操作，按设计留在 viewer；/api/gitlab/status|projects|mrs 同理。
  // 规则库：保存与删除都归 admin（与 save 对齐，避免「要 admin 才能存、谁都能删」）
  'POST /api/rules/save': 'admin', 'POST /api/rules/delete': 'admin',
  'POST /api/settings': 'admin',
  // 用户管理：admin（admin 只能管到 reviewer；owner 全权）
  'POST /api/users/create': 'admin', 'POST /api/users/update': 'admin', 'POST /api/users/delete': 'owner',
  // v2.8.0 评测台：运营设施（勾选已有报告 + AI 评委打分），只归 owner；GET 接口在 api 层另有 owner+benchEnabled 双门禁
  // v2.8.1：/api/bench/copy（把当前评审现场存为报告副本，供多组合对比）同样只归 owner
  // v2.15.20：/api/bench/label（改报告名）此前漏配 → 落到缺省 viewer，任何登录用户都能改 owner 的评测台；
  //           与同组接口对齐，归 owner（由 tests/checks/c6-wiring.js 的「写操作必须有显式权限」抓到）
  'POST /api/bench/run': 'owner', 'POST /api/bench/judge': 'owner', 'POST /api/bench/delete': 'owner',
  'POST /api/bench/copy': 'owner', 'POST /api/bench/label': 'owner',
  // v2.15.28 后台运行日志：里面有 prompt、代码片段与响应正文，属最敏感运行数据 → 只归 owner。
  // 读写都限 owner：连「看」都不该给 admin（管理员能看代码评审产物，但不该看模型原始回答）。
  'GET /api/logs/meta': 'owner', 'GET /api/logs/tail': 'owner',
  'GET /api/logs/download': 'owner',
  'POST /api/logs/config': 'owner', 'POST /api/logs/prune': 'owner',
  // v2.15.20：/api/critic/run（审稿：批量修正说明并按分数写回）是写操作，此前漏配 → 缺省 viewer，
  //           只读访客能触发模型调用并改写说明；与 /api/explain（改写说明）同级，归 developer
  'POST /api/critic/run': 'developer',
  // v2.18 评审组合（Review Preset）：
  //   · 读：组合就是「本次用谁做评审」的说明，评审产物的读者都该看得见 → viewer（缺省值，仍显式登记）
  //   · 写：改组合 = 改变**下一次评审**用哪些模型/agent（会消耗额度、影响结论质量）→ developer；
  //     team 范围另在 handler 内二次判定「必须 admin+」（跨人可见的公共配置，不能由 developer 擅自改）
  'GET /api/presets': 'viewer',
  'POST /api/presets/save': 'developer',
  'POST /api/presets/delete': 'developer'
};
function routePerm(method, pathname) {
  const k = method + ' ' + pathname;
  return ROUTE_PERMS[k] || 'viewer';
}

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 32).toString('hex');
}

// 配置布尔值：config.yaml 走极简解析器，标量都是字符串（'false' / 'true'）；未写 = def
function asBool(v, def) {
  if (v === undefined || v === null) return def;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (!s) return def;
    return !['false', '0', 'no', 'off'].includes(s);
  }
  return !!v;
}

// 用户名规则（register 与 createUser 共用）：2~32 位字母/数字/下划线/短横线/中文
// 正则与提示文案必须同源，避免「实际允许短横线但文案没说」这类不一致
const USERNAME_RE = /^[a-zA-Z0-9_\-\u4e00-\u9fa5]{2,32}$/;
const USERNAME_RULE_MSG = '用户名需 2~32 位字母/数字/下划线/短横线/中文';

// v2.6.33（加固 10）：登录限流 —— 同一 IP+用户名连续失败 5 次锁 10 分钟（内存级，重启即清零）
const LOGIN_MAX_FAILS = 5;
const LOGIN_LOCK_MS = 10 * 60 * 1000;
const LOGIN_LOCK_MSG = '尝试次数过多，请 10 分钟后再试';

// v2.15.6：会话 cookie 的默认名**带端口**。
// 起因：浏览器 cookie 不区分端口（RFC 6265 只按 host 隔离），同一台机器跑两个实例
// （8799 / 8899）会共用同一个 crv_token：谁后登录就把对方的覆盖掉，表现为「一个登录成功，
// 另一个就要重新登录」。cookie 名里带端口即可天然隔离；反向代理场景（Host 无端口）不受影响，
// 因为那种情况本来就该用不同域名（域名已经隔离了 cookie）。
const LEGACY_COOKIE = 'crv_token';

function newUser(username, password, displayName, role) {
  const salt = crypto.randomBytes(12).toString('hex');
  return {
    id: crypto.randomBytes(6).toString('hex'), username,
    displayName: String(displayName || '').slice(0, 40) || username, role,
    salt, passHash: hashPassword(password, salt), createdAt: new Date().toISOString(), disabled: false
  };
}

function newSession(userId) {
  const token = crypto.randomBytes(24).toString('hex');
  return { id: token, token, userId, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 7 * 864e5).toISOString() };
}

class Auth {
  constructor(dataDir, cfg, metaRepo, opts) {
    this.dataDir = dataDir;
    this.usersFile = path.join(dataDir, 'users.json');
    this.meta = metaRepo;
    const authCfg = (cfg && cfg.auth) || {};
    // 默认开启登录（v2.3）；只有显式 auth.enabled: false 才回到免登录个人模式
    this.enabled = asBool(authCfg.enabled, true);
    // v2.6.33（加固 10）：注册开关新语义 ——
    //   未配置（默认）：站点已有账号 → 关闭自助注册（防止默认配置下陌生人注册进站点）；
    //                   站点还没有账号（needSetup）→ 开放（首个所有者引导，永远允许）。
    //   显式 auth.allowSignup: true → 强制开放；显式 false → 强制关闭（首个所有者仍可注册）。
    // 具体判断见下方 allowSignup getter（用户表是动态的，不能只在构造时算一次）。
    this._signupExplicit = (authCfg.allowSignup === undefined || authCfg.allowSignup === null)
      ? null
      : asBool(authCfg.allowSignup, true);
    this.ownerCfg = authCfg.owner || null; // {username, password}（可选：脚本化预置所有者）
    // cookie 名：config 里显式配了就用配置（多实例部署可各配一个），否则用调用方给的（server.js 传端口）
    this.cookieName = String(authCfg.cookieName || (opts && opts.cookieName) || LEGACY_COOKIE);
    if (cfg?.deployment?.mode === 'active-active') {
      const { PgAuthStore } = require('./pgAuth');
      this.shared = new PgAuthStore(metaRepo, cfg.deployment.siteId.trim());
      this.ready = this.shared.initialize(this.usersFile, () => this._configuredOwner());
      return;
    }
    this.sessions = new Map(); // token -> {userId, createdAt, expiresAt}
    this.loginFails = new Map(); // 'ip|username' -> { count, until }（加固 10：登录限流，内存级）
    this._ensureUsers();
    this._loadSessions();
  }

  // v2.5：站点工作目录热切换 —— 用户表/目录重算；会话从新 meta 目录合并装载（不清内存态）
  setRoot(dataDir) {
    if (this.shared) return;
    this.dataDir = dataDir;
    this.usersFile = path.join(dataDir, 'users.json');
    fs.mkdirSync(this.dataDir, { recursive: true });
    this._ensureUsers();   // 迁移没带 users.json 且 config 预置了 owner 时保持原语义
    this._loadSessions();  // 合并式装载：切目录前签发的会话仍然有效
  }

  // 用户表已有账号？
  hasUsers() {
    if (this.shared) return this.ready.then(() => this.shared.hasUsers());
    return this._readUsers().length > 0;
  }
  // 尚未初始化（用户表为空）：前端据此引导「创建所有者账号」而不是「登录」
  needsSetup() {
    if (this.shared) return this.hasUsers().then(has => !has);
    return !this.hasUsers();
  }

  // v2.6.33（加固 10）：注册是否开放（动态判断，用户表会变）。
  // 显式配置优先；未配置时只有「站点还没有账号」才开放（首个所有者引导）。
  get allowSignup() {
    if (this._signupExplicit === true) return true;
    if (this._signupExplicit === false) return false;
    return this.needsSetup();
  }

  // 仅当 config 显式给了 auth.owner 时预置所有者（脚本化部署）；
  // 否则保持空表 —— 首个注册者即 owner，不再自动预置 admin/argus-admin。
  _configuredOwner() {
    const username = this.ownerCfg ? String(this.ownerCfg.username || '').trim() : '';
    const password = this.ownerCfg ? String(this.ownerCfg.password || '') : '';
    return username && password ? newUser(username, password, '所有者', 'owner') : null;
  }
  _ensureUsers() {
    if (fs.existsSync(this.usersFile)) return;
    const owner = this._configuredOwner();
    if (!owner) return;
    const users = [owner];
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(this.usersFile, JSON.stringify({ users }, null, 2), 'utf8');
    if (this.enabled) {
      console.log(`[auth] 已按 config 预置所有者账号：${owner.username}（请登录后立即修改密码）`);
    }
  }

  _readUsers() {
    try { return JSON.parse(fs.readFileSync(this.usersFile, 'utf8')).users || []; }
    catch (e) { return []; }
  }
  _writeUsers(users) {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = this.usersFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ users }, null, 2), 'utf8');
    fs.renameSync(tmp, this.usersFile);
  }

  // ---- 会话 ----
  // v2.2-M6：MetadataRepo 可能是异步实现（Postgres）。同步实现（json/sqlite）立即装载；
  // 异步实现后台预热（极短窗口内旧会话可能要求重新登录，属可接受降级）。
  _loadSessions() {
    if (!this.meta) return;
    let list;
    try { list = this.meta.list('sessions'); }
    catch (e) { return; }
    if (list && typeof list.then === 'function') {
      list.then(l => this._ingestSessions(l)).catch(() => { /* 元数据存储异常：会话退化为内存态 */ });
    } else {
      this._ingestSessions(list);
    }
  }
  _ingestSessions(list) {
    for (const s of list || []) {
      if (new Date(s.expiresAt) > new Date()) this.sessions.set(s.token, s);
      else this._deleteMeta('sessions', s.token);
    }
  }
  _deleteMeta(collection, id) {
    try {
      const r = this.meta && this.meta.delete(collection, id);
      if (r && typeof r.then === 'function') r.catch(() => {});
    } catch (e) { /* 忽略 */ }
  }
  _persistSession(s) {
    try {
      const r = this.meta && this.meta.put('sessions', s);
      if (r && typeof r.then === 'function') r.catch(() => { /* 不阻断 */ });
    } catch (e) { /* 不阻断 */ }
  }
  _dropSession(token) {
    this.sessions.delete(token);
    this._deleteMeta('sessions', token);
  }

  // 签发会话令牌（登录与注册共用：注册后自动登录）
  _issueSession(u) {
    const s = newSession(u.id);
    this.sessions.set(s.token, s);
    this._persistSession(s);
    return { ok: true, token: s.token, user: this.sanitize(u) };
  }

  login(username, password, ip) {
    // v2.6.33（加固 10）：同一 IP+用户名 连续失败 5 次锁 10 分钟（内存级限流，防在线爆破口令）
    const failKey = String(ip || '') + '|' + String(username || '').trim();
    const valid = u => !!(u && !u.disabled && hashPassword(String(password || ''), u.salt) === u.passHash);
    if (this.shared) return this.ready.then(() => this.shared.login(String(username || '').trim(), failKey, valid, u => ({
      session: newSession(u.id), user: this.sanitize(u)
    })));
    const rec = this.loginFails.get(failKey);
    if (rec && rec.until) {
      if (rec.until > Date.now()) return { ok: false, error: LOGIN_LOCK_MSG };
      this.loginFails.delete(failKey);   // 锁已过期：重新计数
    }
    const u = this._readUsers().find(x => x.username === String(username || '').trim());
    if (!valid(u)) {
      const count = ((rec && rec.count) || 0) + 1;
      if (count >= LOGIN_MAX_FAILS) {
        this.loginFails.set(failKey, { count, until: Date.now() + LOGIN_LOCK_MS });
      } else {
        this.loginFails.set(failKey, { count, until: 0 });
      }
      return { ok: false, error: '用户名或密码错误' };
    }
    this.loginFails.delete(failKey);      // 登录成功：清空失败计数
    return this._issueSession(u);
  }

  // 自助注册：用户表为空 → 首个注册者成为 owner；之后 → developer（受 allowSignup 约束）。
  // v2.6.33（加固 10）：首个账号（needSetup）永远允许注册；其余按 allowSignup（见 getter）判断。
  register({ username, password, displayName } = {}) {
    if (!this.enabled) return { ok: false, error: '当前为免登录模式，无需注册' };
    username = String(username || '').trim();
    password = String(password || '');
    if (!USERNAME_RE.test(username)) return { ok: false, error: USERNAME_RULE_MSG };
    if (password.length < 6) return { ok: false, error: '密码至少 6 位' };
    return this._editUsers(users => {
      if (users.some(u => u.username === username)) {
        // code 供前端区分「撞名」与其它校验失败。
        return { ok: false, error: '用户名已存在', code: 'USERNAME_TAKEN' };
      }
      if (users.length && !this._signupExplicit) return { ok: false, error: '注册已关闭，请联系管理员创建账号' };
      return newUser(username, password, displayName, users.length ? 'developer' : 'owner');
    }, { signIn: true });
  }

  logout(token) {
    if (!token) return;
    if (this.shared) return this.ready.then(() => this.shared.logout(token));
    this._dropSession(token);
  }

  // 从请求头解析令牌（Cookie: <cookieName>=...，或 Authorization: Bearer ...）
  // 兼容：升级前写下的 crv_token 仍然认（只读），避免老用户被迫重新登录一次。
  tokenOf(req) {
    const auth = req.headers && req.headers.authorization;
    if (auth && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
    const cookie = (req.headers && req.headers.cookie) || '';
    const pick = name => {
      const re = new RegExp('(?:^|;\\s*)' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '=([a-f0-9]+)');
      const m = re.exec(cookie);
      return m ? m[1] : null;
    };
    return pick(this.cookieName) || (this.cookieName === LEGACY_COOKIE ? null : pick(LEGACY_COOKIE));
  }

  resolveUser(req, options) {
    if (!this.enabled) return { id: 'local', username: 'local', displayName: '本地模式', role: 'owner' };
    const token = this.tokenOf(req);
    if (!token) return null;
    if (this.shared) return this.ready.then(() => this.shared.resolve(token)).then(u => u && this.sanitize(u));
    const s = this.sessions.get(token);
    if (!s || new Date(s.expiresAt) <= new Date()) { if (s && !options?.readOnly) this._dropSession(token); return null; }
    const u = this._readUsers().find(x => x.id === s.userId);
    if (!u || u.disabled) return null;
    return this.sanitize(u);
  }

  userOf(req, options) { return this.resolveUser(req, options); }

  sanitize(u) {
    return { id: u.id, username: u.username, displayName: u.displayName || u.username, role: u.role, createdAt: u.createdAt };
  }

  // ---- 用户管理（admin/owner） ----
  listUsers() {
    if (this.shared) return this.ready.then(() => this.meta.list('users')).then(users => users.map(u => this.sanitize(u)));
    return this._readUsers().map(u => this.sanitize(u));
  }

  // edit 在最新用户表上运行，返回待写用户或原有的业务错误。AA 把用户和会话变更一起提交。
  _editUsers(edit, { remove = false, signIn = false, revoke = false } = {}) {
    if (this.shared) return this.ready.then(() => this.shared.edit(users => {
      const user = edit(users);
      if (user.ok === false) return { result: user };
      const session = signIn ? newSession(user.id) : null;
      const result = remove ? { ok: true } : { ok: true, user: this.sanitize(user) };
      if (session) result.token = session.token;
      return { user, session, remove, revoke, result };
    }));
    const users = this._readUsers();
    const user = edit(users);
    if (user.ok === false) return user;
    if (remove) this._writeUsers(users.filter(u => u.id !== user.id));
    else this._writeUsers(users.includes(user) ? users : [...users, user]);
    if (signIn) return this._issueSession(user);
    return remove ? { ok: true } : { ok: true, user: this.sanitize(user) };
  }

  _assertManager(actor, targetRole) {
    // admin 只能创建/修改 reviewer 及以下；owner 全权
    if (rank(actor.role) >= rank('owner')) return null;
    if (rank(actor.role) >= rank('admin')) {
      if (rank(targetRole) >= rank('admin')) return '管理员不能指定 admin/owner 角色（需要所有者操作）';
      return null;
    }
    return '需要管理员或所有者权限';
  }

  createUser(actor, { username, password, role, displayName }) {
    username = String(username || '').trim();
    password = String(password || '');
    role = String(role || 'developer').toLowerCase();
    if (!USERNAME_RE.test(username)) return { ok: false, error: USERNAME_RULE_MSG };
    if (password.length < 6) return { ok: false, error: '密码至少 6 位' };
    if (!ROLES.includes(role)) return { ok: false, error: '未知角色：' + role };
    const err = this._assertManager(actor, role);
    if (err) return { ok: false, error: err };
    return this._editUsers(users => users.some(u => u.username === username)
      ? { ok: false, error: '用户名已存在', code: 'USERNAME_TAKEN' } : newUser(username, password, displayName, role));
  }

  updateUser(actor, userId, patch) {
    return this._editUsers(users => this._updateUser(actor, users.find(x => x.id === userId), patch),
      { revoke: patch.password !== undefined || (!!patch.disabled && actor.id !== userId) });
  }
  _updateUser(actor, u, patch) {
    if (!u) return { ok: false, error: '用户不存在' };
    const targetRole = patch.role !== undefined ? String(patch.role).toLowerCase() : u.role;
    if (!ROLES.includes(targetRole)) return { ok: false, error: '未知角色：' + targetRole };

    // ① 先判「能不能处置这个人」——按目标用户**当前**角色，与这次要改成什么无关。
    //    v2.15.20 修复：原实现是 `if (err && rank(targetRole) !== rank(u.role))`，
    //    只有「角色变了」才做权限检查。于是 admin 不改角色、只重置密码或停用，
    //    就完全绕过检查 —— 实测 admin 能重置 owner 密码并停用 owner（直接劫持所有者账号）。
    if (u.id === actor.id) {
      // 处置自己只许改密码/显示名；给自己提权一律拒绝
      if (patch.role !== undefined && rank(targetRole) > rank(u.role)) {
        return { ok: false, error: '不能给自己提权', code: 'FORBIDDEN' };
      }
    } else if (rank(actor.role) >= rank('owner')) {
      // 所有者全权（含处置其他 owner）
    } else if (rank(actor.role) >= rank('admin')) {
      if (rank(u.role) >= rank('admin')) {
        // v2.15.23：越权拒绝改用 403（code=FORBIDDEN），与路由门禁口径一致。
        // 原来一律 400，前端/调用方无法区分「请求不合法」与「你没权限」。
        return { ok: false, error: '管理员不能处置同级或更高权限的账号（需要所有者操作）', code: 'FORBIDDEN' };
      }
    } else {
      return { ok: false, error: '需要管理员或所有者权限', code: 'FORBIDDEN' };
    }

    // ② 再判「能授予什么角色」——任何人不能把与自己同级或更高的角色授出去
    const err = this._assertManager(actor, targetRole);
    if (err && rank(targetRole) !== rank(u.role)) return { ok: false, error: err };
    if (err && u.id !== actor.id && rank(u.role) >= rank(actor.role)) return { ok: false, error: err };
    if (u.id === actor.id && patch.role !== undefined && rank(patch.role) < rank('owner') && rank(u.role) >= rank('owner')) {
      // v2.15.23：这条**不**归为越权（不带 FORBIDDEN），保持 400。
      // 理由：owner 完全有权降级任何人，只是不能对自己这么做 —— 和「不能删除自己」同类，
      // 是自保护业务规则（防止系统失去最后一个所有者），不是「你没权限」。
      return { ok: false, error: '所有者不能降级自己（先用另一个所有者操作）' };
    }
    if (patch.password !== undefined) {
      if (String(patch.password).length < 6) return { ok: false, error: '密码至少 6 位' };
      u.salt = crypto.randomBytes(12).toString('hex');
      u.passHash = hashPassword(String(patch.password), u.salt);
    }
    if (patch.role !== undefined) u.role = targetRole;
    if (patch.displayName !== undefined) u.displayName = String(patch.displayName).slice(0, 40) || u.username;
    if (patch.disabled !== undefined && u.id !== actor.id) u.disabled = !!patch.disabled;
    return u;
  }

  deleteUser(actor, userId) {
    return this._editUsers(users => this._deleteUser(actor, users.find(x => x.id === userId)), { remove: true, revoke: true });
  }
  _deleteUser(actor, u) {
    if (!u) return { ok: false, error: '用户不存在' };
    if (u.id === actor.id) return { ok: false, error: '不能删除自己' };
    if (rank(u.role) >= rank('owner')) return { ok: false, error: '不能删除所有者' };
    if (rank(actor.role) < rank('admin')) return { ok: false, error: '需要管理员或所有者权限' };
    if (rank(actor.role) < rank('owner') && rank(u.role) >= rank('admin')) return { ok: false, error: '删除管理员需要所有者权限' };
    return u;
  }
}

module.exports = {
  Auth, ROLES, ROLE_LABEL, rank, atLeast, routePerm, ROUTE_PERMS,
  hashPassword, asBool, USERNAME_RE, USERNAME_RULE_MSG,
  LOGIN_MAX_FAILS, LOGIN_LOCK_MS, LOGIN_LOCK_MSG
};
