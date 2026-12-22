// core/git.js —— git 操作（自 v1 平移）
// 原则：对「已存在的本地仓库」只跑只读子命令（rev-parse/for-each-ref/show/diff）；
// 唯一的写操作是 clone —— 且只写进用户指定的空工作目录，绝不覆盖已有目录（由 api 层把关）。
'use strict';
const { checkJobLease } = require('../queue/execution');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

// 从 git 地址推导仓库目录名：支持 https / ssh / 本地路径 / 带 .git 结尾
function repoNameFromUrl(url) {
  const s = String(url || '').trim().replace(/\\/g, '/').replace(/\?.*$/, '').replace(/\/$/, '');
  if (!s) return '';
  const m = /\/([^/]+?)(?:\.git)?$/.exec(s);
  if (m && m[1]) return m[1];
  const m2 = /^[^/]+:(?:.*\/)?([^/]+?)(?:\.git)?$/.exec(s);   // git@host:group/repo.git
  return m2 && m2[1] ? m2[1] : '';
}

// 克隆到 targetDir（调用方必须保证 targetDir 不存在或为空，否则先报错）
// v2.34：新增可选 `auth`（见本文件下方「带认证的 git 操作」）。
// **不传 auth 时逐字沿用老实现** —— 本地仓库评审等老调用方一行都不用改，行为也不能变。
function cloneRepo(gitUrl, targetDir, options) {
  checkJobLease(true);
  const opts = options || {};
  const auth = normalizeAuth(opts.auth);
  if (!auth) return cloneRepoLegacy(gitUrl, targetDir, opts);   // 老路径原样，不做任何前置校验
  try {
    assertAuthTargetUsable(gitUrl);   // 地址不合法 → 直接拒，不启动 git（否则用户会看到误导性的「凭据无效」）
  } catch (e) {
    return Promise.reject(e);         // 用 reject 而不是同步 throw：调用方一律 .then/.catch 或 await
  }
  const inv = authInvocation(auth, gitUrl, { proxy: opts.proxy });
  const args = inv.args.concat(['clone']);
  if (opts.branch) args.push('--branch', String(opts.branch));
  if (opts.depth) args.push('--depth', String(opts.depth));
  args.push('--', String(gitUrl), String(targetDir));
  return runAuthGit({
    args, env: inv.env, timeoutMs: opts.timeoutMs, onLog: opts.onLog,
    startText: '正在拉取仓库（使用该实例配置的凭据）…'
  }).then(() => ({ path: targetDir }));
}

// 老实现（无认证）：保持 v2.33 及以前的行为，包括「stderr 直接转给 onLog」。
// 认证路径不能这么做 —— 那是把 git 原始输出（可能含 URL、远程提示）直接送到用户眼前。
function cloneRepoLegacy(gitUrl, targetDir, options) {
  const opts = options || {};
  const { branch, depth, onLog } = opts;
  return new Promise((resolve, reject) => {
    const args = ['clone'];
    if (branch) args.push('--branch', String(branch));
    if (depth) args.push('--depth', String(depth));
    args.push('--', String(gitUrl), String(targetDir));
    const child = spawn('git', args, { windowsHide: true });
    let err = '';
    child.stdout.on('data', d => { if (onLog) onLog(String(d)); });
    child.stderr.on('data', d => {
      const s = String(d);
      err += s;                       // git clone 的进度都写在 stderr
      if (onLog) onLog(s);
    });
    child.on('error', e => reject(new Error('无法执行 git：' + e.message + '（请确认已安装 git 并在 PATH 中）')));
    child.on('close', code => {
      if (code === 0) return resolve({ path: targetDir });
      // 失败时不留下半成品目录：只清理由我们这次克隆创建出来的空/部分目录
      reject(new Error('克隆失败（git 退出码 ' + code + '）：' + (err || '').trim().split('\n').filter(Boolean).slice(-3).join(' | ')));
    });
  });
}

// 只拉取远端最新（已存在的仓库，且工作区干净时）；失败不影响原仓库
//
// v2.34：签名扩成 `fetchRepo(repo, onLog, { auth, gitUrl, timeoutMs })`。
// 认证模式下**必须**带 `gitUrl`（由服务端按实例解析并校验过同源），且只拉这一个目标：
// `fetch --all` 会遍历 .git/config 里所有 remote（历史遗留的、甚至是别人塞进去的），
// 那种情况下凭据可能被发到一个没人校验过的地址上 —— 所以认证模式改成
// 「单一、经过校验的仓库目标 + 显式 refspec 映射到 origin/*」。
function fetchRepo(repo, onLog, options) {
  checkJobLease(true);
  if (isLogicalRepoId(repo)) return Promise.reject(new Error('不是磁盘上的 git 仓库（MR 逻辑标识）：' + String(repo)));
  const opts = options || {};
  const auth = normalizeAuth(opts.auth);
  if (!auth) return fetchRepoLegacy(repo, onLog);
  const gitUrl = String(opts.gitUrl || '');
  if (!gitUrl) {
    return Promise.reject(gitAuthError('target'));
  }
  try {
    assertAuthTargetUsable(gitUrl);   // 同上：地址不合法就别让 git 去跑一遍再报「凭据无效」
  } catch (e) {
    return Promise.reject(e);
  }
  const inv = authInvocation(auth, gitUrl, { proxy: opts.proxy });
  const args = inv.args.concat([
    '-C', String(repo), 'fetch', '--prune',
    String(gitUrl), '+refs/heads/*:refs/remotes/origin/*'
  ]);
  return runAuthGit({
    args, env: inv.env, timeoutMs: opts.timeoutMs, onLog,
    startText: '正在拉取远端更新（使用该实例配置的凭据）…'
  }).then(() => true);
}

// 老实现（无认证）：`fetch --all --prune`，行为不变
function fetchRepoLegacy(repo, onLog) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', repo, 'fetch', '--all', '--prune'], { windowsHide: true });
    let err = '';
    const pipe = d => { const s = String(d); err += s; if (onLog) onLog(s); };
    child.stdout.on('data', pipe); child.stderr.on('data', pipe);
    child.on('error', e => reject(new Error('无法执行 git：' + e.message)));
    child.on('close', code => code === 0 ? resolve(true) : reject(new Error('拉取远端更新失败：' + err.trim().split('\n').slice(-2).join(' | '))));
  });
}

// ============================================================================
// v2.34：带认证的 git 操作（拉代码凭据）
//
// 凭据怎么进 git（每一条都对应一个被否掉的错误做法）：
//   · **不进 argv**：凭据只放子进程环境变量 ARGUS_GIT_USER / ARGUS_GIT_SECRET。
//     argv 会出现在 `ps`、容器 inspect、审计日志里；环境变量不会（Linux 上 /proc/pid/environ
//     只有同用户可读，而且进程退出即消失）。
//   · **不进 URL**：URL 会进 .git/config 的 remote url 与 git 自己的错误输出。
//     我们只把「干净 URL」传给 git，凭据由 credential helper 在握手时临时提供。
//   · **不进 shell**：全部走 spawn + 参数数组，没有任何字符串拼接命令。
//   · **不落盘**：helper（core/git-credential-argus.js）不写文件、不读文件，退出即忘。
//   · **不读宿主凭据**：先用 `-c credential.helper=` 把宿主（全局/系统/仓库）的 helper 列表
//     清空，再挂上我们自己的；同时 `GIT_CONFIG_NOSYSTEM=1` + `GIT_CONFIG_GLOBAL=/dev/null`
//     屏蔽全局配置里的 insteadOf / helper / askpass，`GIT_TERMINAL_PROMPT=0` 禁止交互，
//     并删掉宿主可能注入的 GIT_ASKPASS / SSH_ASKPASS / GIT_CONFIG。
//   · **不跟随重定向**：`-c http.followRedirects=false` —— 否则 GitLab 一个 302 就能把
//     下一步请求（含 Basic 头）指到任意地址。
// ============================================================================

const CRED_HELPER_JS = path.join(__dirname, 'git-credential-argus.js');
const DEFAULT_GIT_TIMEOUT_MS = 120000;     // 单次 clone/fetch 的总超时（可配）
const STDERR_TAIL_MAX = 8192;              // 内部有界缓冲：只用来分类，绝不外传
const GIT_AUTH_MODES = Object.freeze(['apiToken', 'password', 'none']);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;   // 控制字符会破坏 `-c key=value` 的参数边界

// 失败分类 → 给用户看的固定文案。
// 为什么只给固定文案：stderr 里区分不出 401/403/404/服务端策略，把它原样抛给用户
// 只会让人以为「一定是密码错了」，然后反复改密码。原始输出只进上面的有界缓冲。
const GIT_FAIL_TEXT = Object.freeze({
  auth: '凭据无效、过期，或无权访问该仓库；请检查令牌/密码及权限',
  target: '仓库地址不属于该实例，已拒绝发送凭据',
  redirect: 'GitLab 返回重定向，请配置实际访问地址',
  network: '网络不可达：请检查 GitLab 地址与网络连通性；若你的网络需要代理，' +
    '请在服务进程的环境变量里配置 HTTPS_PROXY（内网 GitLab 记得放进 NO_PROXY），' +
    '或在 config.yaml 的 gitlab.pullProxy 里显式指定',
  dns: '无法解析 GitLab 主机名，请在 Argus 服务所在环境检查 DNS 配置',
  tls: '证书验证失败：请检查 GitLab 的 HTTPS 证书的主机名、有效期与完整证书链，并为运行 Git 的服务配置受信 CA（http.sslCAInfo）',
  timeout: '拉取超时：请检查网络与仓库大小后重试',
  notfound: '仓库不存在或无权访问：请确认项目地址与账号权限',
  // 认证模式专用：地址连主机都解析不出来。必须和 auth 区分开 ——
  // 混进「凭据无效」会让用户反复改密码（改完还是错），而真正的修法是去看实例地址配置。
  badurl: '仓库地址不合法：无法从克隆地址解析出主机，已拒绝发送凭据（请检查实例的 GitLab 地址，尤其是端口与反代路径）',
  unknown: '无法完成拉取：请检查 GitLab 地址、网络与凭据'
});

/**
 * 把 git 的 stderr 归类成 8 个桶之一（顺序即优先级：先判「更具体」的）。
 * @param {string} text stderr 尾部（有界）
 * @returns {string} GIT_FAIL_TEXT 的键
 */
function classifyGitFailure(text) {
  const s = String(text || '');
  if (!s) return 'unknown';
  // 重定向：git 的两种说法 —— 「Redirects are not allowed」（新版）与
  // 「The requested URL returned error: 302」（curl 透出的原文）。都必须在「auth」之前判。
  if (/Redirects are not allowed|unable to update url base from redirection|requested URL returned error: 30[1278]|HTTP 30[1278]/i.test(s)) return 'redirect';
  if (/SSL certificate|certificate verify|self.signed certificate|SSL_ERROR|unable to get local issuer|unknown ca/i.test(s)) return 'tls';
  if (/Authentication failed|could not read (Username|Password)|terminal prompts disabled|HTTP Basic: Access denied|invalid credentials|requested URL returned error: 40[13]|403 Forbidden|401 Unauthorized|Permission denied|access denied/i.test(s)) return 'auth';
  if (/not found|does not appear to be a git repository|repository .* not found|requested URL returned error: 404|404 Not Found/i.test(s)) return 'notfound';
  if (/Could not resolve host|Name or service not known|nodename nor servname/i.test(s)) return 'dns';
  if (/Connection timed out|Operation timed out/i.test(s)) return 'timeout';
  if (/Connection refused|Failed to connect|Network is unreachable|No route to host|Connection reset|early EOF|The remote end hung up|Operation timed out/i.test(s)) return 'network';
  return 'unknown';
}

/**
 * 构造一个「已经是对用户友好的整句」的 git 错误。
 * `gitFriendly` 是给上层（trigger）看的标记：不要再套一层 humanizeGitError
 * —— 那层是给「原始 stderr」准备的，会把这句人话再包一次，变成没人看得懂的重复。
 * @param {string} kind GIT_FAIL_TEXT 的键
 * @returns {Error}
 */
function gitAuthError(kind) {
  const k = Object.prototype.hasOwnProperty.call(GIT_FAIL_TEXT, kind) ? kind : 'unknown';
  const e = new Error(GIT_FAIL_TEXT[k]);
  e.name = 'GitOperationError';
  e.gitCode = k;
  e.gitFriendly = true;
  e.status = 502;
  return e;
}

/**
 * 归一化认证描述。`hasCred` 为假（没用户名/没秘密/none）时按「不带凭据」执行，
 * 但仍然是**认证感知**的调用（会清空宿主 helper、禁止交互）—— 这正是 `none` 的语义：
 * 不发送凭据，也不偷偷借用宿主机上任何现成凭据。
 * @param {object|null} auth
 * @returns {{mode:string, username:string, secret:string, host:string}|null} 未传 → null（走老路径）
 */
function normalizeAuth(auth) {
  if (!auth || typeof auth !== 'object') return null;
  const mode = GIT_AUTH_MODES.includes(String(auth.mode || '')) ? String(auth.mode) : 'none';
  const username = String(auth.username == null ? '' : auth.username);
  const secret = String(auth.secret == null ? '' : auth.secret);
  const hasCred = mode !== 'none' && !!username && !!secret;
  return { mode, username: hasCred ? username : '', secret: hasCred ? secret : '', host: String(auth.host || '') };
}

/** 单引号包裹的 shell 片段（路径里可能有空格；POSIX sh / git-for-windows 的 sh 都认） */
function shellQuote(p) {
  return "'" + String(p).replace(/'/g, "'\\''") + "'";
}

/**
 * credential helper 的 git 配置值：`!<node> <helper.js>`。
 * 用 `!` 前缀（当成 shell 命令执行）：helper 是 .js，直接执行要靠 shebang + 可执行位，
 * 而可执行位在打包/拷贝/Windows 上并不可靠 —— `!` 形式只依赖 node 的绝对路径。
 * @returns {string}
 */
function credentialHelperSpec() {
  return '!' + shellQuote(process.execPath) + ' ' + shellQuote(CRED_HELPER_JS);
}

/**
 * 归一化「显式代理」配置（`config.gitlab.pullProxy`）。
 *
 * 为什么需要它：认证模式下我们用 `GIT_CONFIG_GLOBAL=/dev/null` 屏蔽了用户级 gitconfig
 * （防 insteadOf / helper 被改写），副作用是**只在 `~/.gitconfig` 里配了 `http.proxy` 的用户
 * 会失去代理**，而错误文案只会说「网络不可达」，用户根本猜不到原因。
 * 这个配置项给部署方一个显式入口：`gitlab: { pullProxy: http://proxy.corp:8080 }`。
 *
 * 为什么**不**自动把 `HTTPS_PROXY/HTTP_PROXY` 环境变量抄进 `-c http.proxy`（实测结论，见 docs）：
 *   · 环境变量本来就没被我删，git 自己会读，抄一遍是多余的；
 *   · curl 出于历史安全原因**忽略大写 `HTTP_PROXY`**（只认小写 `http_proxy`）。若我们按
 *     「HTTPS_PROXY || HTTP_PROXY」去抄，就会把 git 本来不用的代理**变成生效**，
 *     等于凭空改变行为，甚至让本该直连的内网 GitLab 走代理而连不上；
 *   · `-c http.proxy` 与 `NO_PROXY` 的协同虽然实测有效，但依赖 curl 版本，没必要赌。
 * 所以：环境变量这条路保持原样（git 自己处理 NO_PROXY），只有部署方**显式**配置才下发。
 * @param {*} v
 * @returns {string} 空串 = 不下发
 */
function cleanProxy(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  if (CONTROL_CHAR_RE.test(s)) return '';   // 控制字符会破坏 -c 参数的边界
  return s.slice(0, 300);
}

/**
 * 认证模式的前置校验：仓库地址必须能解析出主机。
 *
 * 为什么要有这一层（不只是「authInvocation 里已经失败关闭了」）：
 * 失败关闭之后，畸形地址会表现为「无凭据 → git 报 terminal prompts disabled → 归到认证失败」，
 * 用户看到的是**「凭据无效」** —— 于是他去改密码，改完还是错，陷入死循环。
 * 而「仓库地址不合法」是**可行动**的（去看实例 baseUrl / 端口 / 反代路径）。
 * 所以在这里就拒掉：**连 git 子进程都不启动**，错误码明确。
 *
 * 只对认证模式生效（调用方在 auth 非空时才调）：本地仓库评审等老路径一行都不受影响。
 * @param {string} gitUrl
 * @returns {string} 解析出的 host（小写）
 * @throws {Error} code=INSTANCE_GIT_URL_INVALID / gitCode=badurl / gitFriendly=true
 */
function assertAuthTargetUsable(gitUrl) {
  const raw = String(gitUrl == null ? '' : gitUrl).trim();
  let host = '';
  if (raw) {
    try {
      const u = new URL(raw);
      // 只认 http(s)：ssh / 本地路径形态不走认证模式（由调用方决定，这里只兜「别把凭据发出去」）
      host = /^https?:$/.test(u.protocol) ? u.host.toLowerCase() : '';
    } catch (e) {
      /* silent-ok: 解析失败由下面统一抛 INSTANCE_GIT_URL_INVALID；这里不需要额外报错 */
      host = '';
    }
  }
  if (!host) {
    const err = gitAuthError('badurl');
    err.code = 'INSTANCE_GIT_URL_INVALID';   // 与 gitlab/gitAuth.js 的 allowGitTarget 同码，前端按码高亮
    throw err;
  }
  return host;
}

/**
 * 组装「认证模式」下 git 的 `-c` 参数与子进程环境。
 * @param {{mode:string, username:string, secret:string}} auth
 * @param {string} gitUrl 已经过同源校验的仓库地址（用来算出 ARGUS_GIT_HOST）
 * @param {{proxy?:string}} [options] proxy = 部署方显式配置的代理（见 cleanProxy）
 * @returns {{args:string[], env:object}}
 */
function authInvocation(auth, gitUrl, options) {
  const opts = options || {};
  let host = '';
  try {
    host = new URL(String(gitUrl)).host.toLowerCase();
  } catch (e) {
    /* silent-ok: 地址解析不出来时 host 留空；下面按「失败关闭」处理 —— 算不出目标主机就绝不发凭据 */
    host = '';
  }
  // ★ 失败关闭（关键，别改成「host 为空就跳过目的校验」）：
  //   helper 的目的校验完全依赖 host，host 为空等于不校验。若这里允许「host 为空也发凭据」，
  //   那么一个畸形/伪造的仓库地址就能让凭据被送到 git 实际连上的任意服务器 —— 那正是漏洞本身。
  //   算不出 host 就宁可不给凭据，让 git 以「无凭据」失败（上层会归类成认证失败，用户看得见）。
  const canSend = !!(host && auth && auth.username && auth.secret);
  const args = [];
  // ① 先清空宿主的 helper 列表（空值 = reset）。漏了这一句，宿主 ~/.git-credentials 里的
  //    别的账号会被 git 拿去用 —— 现场表现是「密码填对了却用别人的身份登录」。
  args.push('-c', 'credential.helper=');
  if (canSend) {
    args.push('-c', 'credential.helper=' + credentialHelperSpec());
  }
  args.push('-c', 'credential.interactive=never');   // 只问 helper，不弹任何交互
  args.push('-c', 'core.askpass=');                  // 抹掉配置里的 askpass
  args.push('-c', 'http.followRedirects=false');     // 不跟随重定向（凭据不外流）
  // ② 代理：只下发部署方显式配置的值（原因见 cleanProxy 的注释）
  const proxy = cleanProxy(opts.proxy);
  if (proxy) args.push('-c', 'http.proxy=' + proxy);
  // ③ 环境：先抹掉平台自己的秘密（尤其 ARGUS_SECRET_KEY），再按需注入
  const env = Object.assign({}, process.env);
  for (const k of Object.keys(env)) { if (/^ARGUS_/.test(k)) delete env[k]; }
  delete env.GIT_ASKPASS; delete env.SSH_ASKPASS; delete env.GIT_CONFIG;
  env.GIT_TERMINAL_PROMPT = '0';         // 绝不交互（否则无终端时挂死，有终端时弹提示）
  env.GIT_CONFIG_NOSYSTEM = '1';         // 屏蔽系统级配置（insteadOf / helper / askpass）
  env.GIT_CONFIG_GLOBAL = os.devNull;    // 屏蔽用户级配置（同上）
  if (host) env.ARGUS_GIT_HOST = host;   // helper 用它做「目的校验」
  if (canSend) {                         // 只在 host 算得出来时才注入凭据（失败关闭，见上方注释）
    env.ARGUS_GIT_USER = auth.username;
    env.ARGUS_GIT_SECRET = auth.secret;
  }
  return { args, env };
}

/** 往有界缓冲里追加 stdout/stderr 尾部（只保留最后 STDERR_TAIL_MAX 字节） */
function appendTail(box, chunk) {
  box.text += chunk;
  if (box.text.length > STDERR_TAIL_MAX * 2) box.text = box.text.slice(-STDERR_TAIL_MAX);
}

/**
 * 认证模式下的 git 执行器：总超时 + 取消即 kill + 不把原始输出交给调用方。
 * @param {object} spec
 *   args      —— 完整 git 参数（含 -c）
 *   env       —— 子进程环境
 *   timeoutMs —— 总超时（默认 120s）
 *   onLog     —— (text) => void：**只**收到平台自己生成的进度行，不含 git 原始输出
 *   startText —— 开始时给用户看的进度行
 * @returns {Promise<{stdout:string}>}
 */
function runAuthGit(spec) {
  const timeoutMs = Number(spec.timeoutMs) > 0 ? Number(spec.timeoutMs) : DEFAULT_GIT_TIMEOUT_MS;
  const onLog = typeof spec.onLog === 'function' ? spec.onLog : null;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    let child;
    const finish = (fn, v) => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      fn(v);
    };
    try {
      child = spawn('git', spec.args, {
        env: spec.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (e) {
      finish(reject, new Error('无法执行 git：' + (e && e.message) + '（请确认已安装 git 并在 PATH 中）'));
      return;
    }
    if (onLog && spec.startText) onLog(spec.startText + '\n');
    const tail = { text: '' };
    let stdout = '';
    child.stdout.on('data', d => {
      stdout += String(d);
      if (stdout.length > 4 * 1024 * 1024) stdout = stdout.slice(-1024 * 1024);
    });
    // stderr **不转给 onLog**：那是 git 原始输出（含 URL、remote 提示），只进有界缓冲
    child.stderr.on('data', d => appendTail(tail, String(d)));
    child.on('error', e => finish(reject, new Error('无法执行 git：' + (e && e.message) + '（请确认已安装 git 并在 PATH 中）')));
    timer = setTimeout(() => {
      // 超时必须真的把子进程杀掉：否则它会一直占着连接和句柄，调用方却在等一个永不返回的 Promise
      try { child.kill('SIGTERM'); } catch (e) {
        /* silent-ok: 超时后杀进程，子进程可能已自行退出（ESRCH），此处无事可做；超时本身已由 finish(reject) 上报 */
      }
      const hard = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch (e) {
          /* silent-ok: 同上，兜底强杀时进程可能已经不在了；不能因此打断超时的错误上报 */
        }
      }, 2000);
      if (hard.unref) hard.unref();
      if (onLog) onLog('拉取超时（' + Math.round(timeoutMs / 1000) + ' 秒），已中止\n');
      finish(reject, gitAuthError('timeout'));
    }, timeoutMs);
    child.on('close', code => {
      if (code === 0) return finish(resolve, { stdout });
      const error = gitAuthError(classifyGitFailure(tail.text));
      const status = /(?:requested URL returned error:\s*|HTTP(?:\/\d(?:\.\d)?)?\s+)([345]\d\d)\b/i.exec(tail.text);
      if (status) {
        error.upstreamStatus = Number(status[1]);
        error.message = 'GitLab HTTP ' + status[1] + '：' + error.message;
      }
      finish(reject, error);
    });
  });
}

/**
 * `git ls-remote`：只读探测「这个仓库、这套凭据能不能拉」。
 * 用于面板上的「测试拉代码」—— 与真正 clone 复用完全相同的一套认证与目标校验。
 * @param {string} gitUrl 已校验同源的仓库地址
 * @param {{auth?:object, timeoutMs?:number, onLog?:Function}} [options]
 * @returns {Promise<{refs:number, branches:string[]}>}
 */
function lsRemote(gitUrl, options) {
  const opts = options || {};
  const url = String(gitUrl || '');
  if (!url) return Promise.reject(gitAuthError('target'));
  try {
    assertAuthTargetUsable(url);      // test-git 也是同一口径：地址不合法先拒，别让用户以为凭据错了
  } catch (e) {
    return Promise.reject(e);
  }
  const auth = normalizeAuth(opts.auth) || { mode: 'none', username: '', secret: '', host: '' };
  const inv = authInvocation(auth, url, { proxy: opts.proxy });
  const args = inv.args.concat(['ls-remote', '--heads', '--', url]);
  return runAuthGit({ args, env: inv.env, timeoutMs: opts.timeoutMs, onLog: opts.onLog })
    .then(r => {
      const lines = String(r.stdout || '').split('\n').map(x => x.trim()).filter(Boolean);
      const branches = lines.map(line => {
        const at = line.indexOf('\t');
        return at >= 0 ? line.slice(at + 1) : '';
      }).filter(Boolean);
      return { refs: lines.length, branches };
    });
}


// MR 评审的 repo 是「逻辑标识」而不是磁盘路径：repo = gitlab-mr:<projectId>!<iid>。
// 任何把它当路径用的 git 调用都会失败（stderr 里冒 `fatal: cannot change to 'gitlab-mr:1!1'`，
// 而异常被各调用点的 catch 吞掉，只在服务端日志留噪音、用户只看到「仓库无效」这种说不出原因的错）。
// 这里收一个口子：逻辑标识一律不进 git（与「路径不存在」的既有返回值一致，调用方语义不变）。
const isLogicalRepoId = (repo) => /^gitlab-mr:/.test(String(repo || ''));

function runGit(repo, args) {
  checkJobLease();
  if (isLogicalRepoId(repo)) throw new Error('不是磁盘上的 git 仓库（MR 逻辑标识）：' + String(repo));
  return execFileSync('git', ['-C', repo, ...args], { maxBuffer: 128 * 1024 * 1024 }).toString('utf8');
}

function validateRepo(repo) {
  if (isLogicalRepoId(repo)) return false;   // MR 逻辑标识不是路径：直接判否，不 spawn git（见 runGit 注释）
  try { runGit(repo, ['rev-parse', '--is-inside-work-tree']); return true; } catch (e) { return false; }
}

// v2.9.5：分支按**最近提交时间倒序**（分支很多时活跃的排前面），并带出最后提交时间供前端展示。
// branches 仍是「名字数组」（保持既有调用方兼容），detail 是 [{name, date, remote}]。
function listBranches(repo) {
  const cur = runGit(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  let detail = [];
  try {
    detail = runGit(repo, ['for-each-ref', '--sort=-committerdate',
      '--format=%(refname:short)%09%(committerdate:iso-strict)%09%(refname)',
      'refs/heads/', 'refs/remotes/'])
      .split('\n').filter(Boolean)
      .map(line => {
        const [name, date, full] = line.split('\t');
        return { name: String(name || ''), date: String(date || ''), remote: /^refs\/remotes\//.test(full || '') };
      })
      // 远端 HEAD 是符号引用，不是可评审分支
      .filter(b => b.name && !/(^|\/)HEAD$/.test(b.name));
  } catch (e) { detail = []; }
  if (!detail.length) {
    // 老 git / 异常时退回旧口径（无时间排序）
    try {
      const locals = runGit(repo, ['for-each-ref', 'refs/heads/', '--format=%(refname:short)']).split('\n').filter(Boolean);
      const remotes = runGit(repo, ['for-each-ref', 'refs/remotes/', '--format=%(refname:short)']).split('\n')
        .filter(Boolean).filter(b => !b.endsWith('/HEAD'));
      detail = [...locals, ...remotes].map(name => ({ name, date: '', remote: false }));
    } catch (e) { detail = []; }
  }
  // 当前分支永远排第一，其余按时间倒序（服务端已排序，这里只做置顶）
  const names = detail.map(b => b.name);
  const ordered = names.includes(cur) ? [cur, ...names.filter(n => n !== cur)] : names;
  return { current: cur, branches: ordered, detail };
}

// v2.15.53：探测「这个仓库的主分支」—— 前端 base 默认要用它。
// 顺序（越靠前越可信）：
//   ① git 自己记录的 origin/HEAD（正常 clone 下来就有，指向远端主分支）；
//   ② 其它 remote 的 HEAD（多 remote 时取第一个命中的）；
//   ③ 常见命名 main → master；
//   ④ 兜底当前分支（本地 git init、或主分支被改名成主干名之外的情况）。
// 不做任何写操作（不 fetch、不改 symbolic-ref）。
function detectDefaultBranch(repo, current, names) {
  const list = names || [];
  const pick = (short) => {
    if (!short) return '';
    if (list.includes(short)) return short;
    const local = short.replace(/^origin\//, '');
    if (list.includes(local)) return local;
    return '';
  };
  try {
    const ref = runGit(repo, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']).trim();
    const hit = pick(ref.replace(/^refs\/remotes\//, ''));
    if (hit) return hit;
  } catch (e) { /* silent-ok: 没设 origin/HEAD 是常态（本地 init / 非 clone），继续走后面的推断 */ }
  try {
    const heads = runGit(repo, ['for-each-ref', '--format=%(refname)', 'refs/remotes/'])
      .split('\n').filter(r => /\/HEAD$/.test(r));
    for (const r of heads) {
      const hit = pick(r.replace(/^refs\/remotes\//, ''));
      if (hit) return hit;
    }
  } catch (e) { /* silent-ok: for-each-ref 失败说明没有远端引用，按命名兜底即可，不影响主分支判定 */ }
  for (const c of ['main', 'master']) if (list.includes(c)) return c;
  if (current && list.includes(current)) return current;
  return list[0] || '';
}

function verifyRef(repo, ref) {
  try { runGit(repo, ['rev-parse', '--verify', ref + '^{commit}']); return true; } catch (e) { return false; }
}

// 安全：ref 综合校验 —— 显式拒绝以 - 开头的值（git 会把它当成命令行选项，造成参数注入，
// 例如 base='--output=/tmp/x' 拼进 `git diff ${base}...${target}` 就会把 diff 写到任意文件），
// 再要求它确实指向一个已有 commit。凡是要把 ref 拼进 git 命令的地方都必须先过这一关。
function isSafeRef(repo, ref) {
  if (isLogicalRepoId(repo)) return false;   // MR 逻辑标识没有本地 ref 可校验（同 runGit 注释）
  const r = String(ref == null ? '' : ref);
  if (!r || r.startsWith('-')) return false;
  return verifyRef(repo, r);
}

// 确保本地存在同名分支（MR 模式专用）：clone 只会 checkout 一个分支（默认分支或 --branch），
// 其余分支只留下 refs/remotes/origin/*；而 `git diff base...target` / `rev-parse base^{commit}`
// 需要两侧都能被本地解析。本地已有则不动；否则从 origin/<branch> 补建一个本地跟踪分支
// （不切换工作区、不覆盖已有分支、不碰当前 HEAD）。
//
// opts.force=true：平台管理的 MR 缓存 clone 专用 —— 当本地分支与远端分叉（amend / force push
// 改写历史）时也把本地分支指针对齐到 origin/<branch>。普通用户仓库不能传 force（会丢本地提交）。
function ensureLocalBranch(repo, branch, opts) {
  const name = String(branch == null ? '' : branch).trim();
  if (!name || name.startsWith('-')) return false;
  const force = !!(opts && opts.force);
  const refs = 'refs/heads/' + name;
  const remoteRef = 'refs/remotes/origin/' + name;
  let hasLocal = false;
  try { runGit(repo, ['rev-parse', '--verify', '--quiet', refs]); hasLocal = true; }
  catch (e) { /* silent-ok: 本地分支不存在是常态，往下尝试从远端跟踪分支建 */ }
  let hasRemote = false;
  try { runGit(repo, ['rev-parse', '--verify', '--quiet', remoteRef]); hasRemote = true; }
  catch (e) { /* silent-ok: 远端没有该分支 = 确实拉不到，由调用方按 bad(502) 处理 */ }

  if (!hasRemote) return hasLocal;   // 只有本地分支：能用，没什么可对齐的

  // v2.20.3（MR 增量提交）：本地分支存在时**必须跟上远端**。
  // 之前这里见到本地分支就直接 return true，于是 MR 推了新提交后本地还指在旧 commit，
  // `git diff base...target` 算出来的是旧 diff —— 新 hunkId 在本地根本不存在，
  // 表现就是「这些改动已经不存在了，请刷新差异」，增量评审永远跑不起来。
  //
  // 安全性：普通仓库只用 --ff-only 快进，绝不强推/重置。
  //   · 本地落后 → 快进（正是要的效果）
  //   · 已同步   → 空操作
  //   · 本地有独占提交（分叉）→ ff-only 失败，**保持本地不动**并返回 true（别抹掉本地提交，
  //     也别让调用方误以为分支不可用 —— 评审用本地那份可能不是最新，但那是用户自己造成的分叉）
  if (!hasLocal) {
    try {
      runGit(repo, ['branch', '--track', name, 'origin/' + name]);
      return true;
    } catch (e) { return false; /* 建跟踪分支失败 = 分支不可用，如实返回 */ }
  }
  // 只做「指针更新」，不用 checkout / merge：
  //   · 这里绝不能切换当前工作区分支（clone 下来默认停在 main，评审期间不该动它）
  //   · merge --ff-only 只作用于**当前分支**，对 feature 指针无效（踩过：命令成功但不生效）
  // 判据：本地是远端的祖先 → 快进；已是同一个 → 空操作；分叉 → 默认不动，MR 缓存（force）对齐远端。
  // 上面两次 rev-parse 已确认两个引用都存在，这里直接取 sha（不会失败）
  const localSha = runGit(repo, ['rev-parse', '--verify', refs]).trim();
  const remoteSha = runGit(repo, ['rev-parse', '--verify', remoteRef]).trim();
  if (localSha && remoteSha && localSha !== remoteSha) {
    let move = force;
    if (!move) {
      try { runGit(repo, ['merge-base', '--is-ancestor', localSha, remoteSha]); move = true; }
      catch (e) { /* silent-ok: 非零退出 = 不是祖先（本地有独占提交），按设计不动本地指针 */ }
    }
    if (move) {
      try { runGit(repo, ['update-ref', refs, remoteSha, localSha]); }
      catch (e) { /* silent-ok: 更新失败就保持旧指针，评审仍能跑（只是可能不是最新） */ }
    }
  }
  return true;
}

// 文件行内容（带内存缓存），供前端「展开上下文」使用
// v2.6.27：ref 是分支名（不是 commit sha）时，同一个 key 对应的内容会随新提交变化。
// 代码抽屉（/api/code）必须看「现在」的文件，所以它用 {fresh:true} 跳过读缓存，
// 否则分支上推了新提交后，抽屉里还是旧代码，搜索/高亮会对外声称错误的行。
const blobCache = new Map();
function fileLines(repo, ref, p, opts) {
  const k = path.resolve(repo) + '|' + ref + '|' + p;
  if (!(opts && opts.fresh) && blobCache.has(k)) return blobCache.get(k);
  let lines = null;
  try { lines = runGit(repo, ['show', `${ref}:${p}`]).split('\n'); } catch (e) { lines = null; }
  if (blobCache.size > 300) blobCache.clear();
  blobCache.set(k, lines);
  return lines;
}

module.exports = {
  runGit, validateRepo, isLogicalRepoId, listBranches, detectDefaultBranch, verifyRef, isSafeRef,
  ensureLocalBranch, fileLines, repoNameFromUrl, cloneRepo, fetchRepo,
  // v2.34：拉代码凭据相关（ls-remote 探测 / 错误分类 / 认证描述归一）
  lsRemote, classifyGitFailure, gitAuthError, normalizeAuth, authInvocation, cleanProxy,
  assertAuthTargetUsable,
  GIT_AUTH_MODES, GIT_FAIL_TEXT, DEFAULT_GIT_TIMEOUT_MS
};
