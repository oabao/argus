#!/usr/bin/env node
// manager.js —— 智鉴 Argus 平台管理服务（v1.0）
//
// 为什么单独一个进程：它负责「拉起/切换/重启站点」和「看日志」，站点代码改坏、起不来、
// 端口被占的时候，它必须照样能用。所以这里**不 require 站点的任何模块**，只通过 HTTP + 文件
// 与站点打交道（端口 / 版本目录 / data 目录）。
//
// 三个页签：
//   1) 启动：选版本（源码工作区 / 已导入的历史版本）→ 设监听 IP 与端口 → 启动 / 停止 / 重启
//   2) 日志：站点进程 stdout+stderr（实时）+ 站点自己的后台运行日志 data/logs/run-*.jsonl
//            （站点挂了也能读，因为直接读盘）
//   3) 开发：写需求 → agent 出计划 → agent 出补丁 → 隔离分支应用 → 跑测试 → 看 diff →
//            提升到主线 / 丢弃回滚（P0：补丁走 git apply，agent 不需要写权限）
//
// 启动：node manager/manager.js [--port 8795]
// 配置：manager/config.json（UI 里改也会写回这里）
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const ROOT = path.resolve(__dirname, '..');            // 仓库根（diff-review-v2）/ 发布包根
const APP_SRC = path.join(ROOT, 'app');                 // 源码工作区里的站点
const DIR = __dirname;
// 配置路径可被 MGR_CFG 覆盖：测试用临时目录起独立管理实例，不碰本机真实配置
const CFG_FILE = process.env.MGR_CFG ? path.resolve(process.env.MGR_CFG) : path.join(DIR, 'config.json');
const KEY_FILE = path.join(path.dirname(CFG_FILE), 'session.key');   // 会话签名密钥（0600）
const VERS_DIR = path.join(DIR, 'versions');            // 导入的历史版本：<name>/app/...
const DEV_DIR = path.join(ROOT, '.devwt');              // 开发隔离工作区（git worktree）
const LOG_DIR = path.join(DIR, 'logs');                 // 站点进程 stdout/stderr
const PID_FILE = path.join(DIR, 'app.pid');             // 站点进程 pid（管理服务自己重启后能接管）
const DEV_FILE = path.join(DIR, 'dev-state.json');      // TDD 工作区状态（管理服务重启不丢进度）

const DEFAULT_CFG = {
  managerHost: '127.0.0.1',
  managerPort: 8795,
  appHost: '127.0.0.1',
  appPort: 8799,
  dataDir: path.join(APP_SRC, 'data'),
  version: 'source',
  bridgeUrl: 'http://127.0.0.1:8790',
  testCmd: 'node tests/run-all.js --fast',
  autoRestart: false,
  // v2.15.44：把「对局域网开放」这个硬开关**显式写进配置文件**，默认 false。
  // 以前它只是代码里的隐含默认（缺字段 = 非回环拒绝启动），文件里根本没有这一项：
  // 用户想开放时只能照着报错文案自己拼字段名，或者在管理页勾选后由保存逻辑补上。
  // 语义没有任何变化（false = 只允许回环），只是让这个开关在配置里看得见、改得着。
  allowRemote: false
};

// ---------------- 基础工具 ----------------
function readCfg() {
  try { return Object.assign({}, DEFAULT_CFG, JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'))); }
  catch (e) { return Object.assign({}, DEFAULT_CFG); }
}
function writeCfg(cfg) {
  try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(CFG_FILE, JSON.stringify(cfg, null, 2), 'utf8'); }
  catch (e) { /* silent-ok: 配置写失败只影响下次启动的默认值，当前进程用内存里的 */ }
}
// 配置落盘时的「补默认值」：首次启动写全量；已有文件只补缺失字段，不覆盖用户设过的值。
// 为什么需要这一步：allowRemote 这类开关以前只存在于代码里的隐含默认，
// 老配置里没有这一项 → 用户想改都不知道字段叫什么，只能照着报错文案猜。
function ensureCfgDefaults() {
  if (!fs.existsSync(CFG_FILE)) { writeCfg(cfg); return; }
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')); } catch (e) { raw = null; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;   // 文件坏了：不擅自重写，留给 readCfg 的兜底
  const missing = Object.keys(DEFAULT_CFG).filter(k => raw[k] === undefined);
  if (!missing.length) return;
  for (const k of missing) raw[k] = DEFAULT_CFG[k];
  writeCfg(raw);
  console.log('  已把缺失的配置项写进 ' + CFG_FILE + '：' + missing.join(', ') +
    (missing.indexOf('allowRemote') >= 0 ? '（allowRemote=false 表示只允许回环，要开放局域网自己改成 true）' : ''));
}
let cfg = readCfg();

// ---------------- 鉴权（v2.15.34） ----------------
// 设计口径：管理页只给**站点里已有的所有者账号**打开，且必须在本机登录。
//
// 为什么不复用站点的会话 cookie：站点会话是站点进程内存里的（重启即失效），而且浏览器 cookie
// 不按端口隔离 —— 站点一挂就进不了管理页，而「站点挂了要进去修」正是本服务存在的理由。
// 所以这里自己验口令（读 <数据目录>/users.json，用站点同一套 scrypt 口径）并自己签会话。
//
// 默认拒绝：除下面 PUBLIC 里列的少数入口，所有路径先验会话。新增接口不需要记得配权限，漏配也不会裸奔。
const COOKIE = 'argus_mgr';
const SESSION_TTL_MS = 12 * 3600 * 1000;
const LOGIN_MAX_FAILS = 5;
const LOGIN_LOCK_MS = 10 * 60 * 1000;
const PUBLIC_PATHS = new Set(['/login', '/api/mgr/status', '/api/mgr/login', '/api/mgr/boot', '/favicon.ico']);
const loginFails = new Map();     // ip|user -> {count, until}
const revoked = new Set();        // 登出的 jti（内存级：重启即清，够用且不落盘）
let lastBootAt = 0;               // 首次引导「拉起站点」的节流时间戳

let KEY = null;
function sessionKey() {
  try {
    const hex = fs.readFileSync(KEY_FILE, 'utf8').trim();
    if (/^[0-9a-f]{64,}$/i.test(hex)) return Buffer.from(hex, 'hex');
  } catch (e) { /* silent-ok: 首次运行还没有密钥文件，下面生成 */ }
  const buf = crypto.randomBytes(32);
  try { fs.writeFileSync(KEY_FILE, buf.toString('hex') + '\n', { mode: 0o600 }); }
  catch (e) { /* silent-ok: 写不了就只在本进程用，重启后所有人重新登录（不影响安全性，只影响续期） */ }
  return buf;
}
const keyOf = () => (KEY || (KEY = sessionKey()));

const b64u = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

// 签发 / 校验（纯函数 + 显式 now，自检与用例可以钉住过期、篡改、非 owner 三种拒绝）
function signSession(user, nowMs) {
  const payload = {
    u: user.username, r: user.role, d: user.displayName || user.username,
    jti: crypto.randomBytes(8).toString('hex'), iat: nowMs, exp: nowMs + SESSION_TTL_MS
  };
  const body = b64u(JSON.stringify(payload));
  const sig = b64u(crypto.createHmac('sha256', keyOf()).update(body).digest());
  return { token: body + '.' + sig, payload };
}
function verifySession(token, nowMs) {
  const parts = String(token || '').split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const want = b64u(crypto.createHmac('sha256', keyOf()).update(parts[0]).digest());
  const a = Buffer.from(parts[1]), b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;   // 篡改/换密钥
  let p = null;
  try { p = JSON.parse(unb64u(parts[0]).toString('utf8')); } catch (e) { return null; }
  if (!p || typeof p.exp !== 'number' || p.exp < nowMs) return null;         // 过期
  if (p.r !== 'owner') return null;                                          // 只有所有者能进管理页
  if (p.jti && revoked.has(p.jti)) return null;                              // 已登出
  return p;
}
function cookieOf(req, name) {
  for (const part of String((req.headers && req.headers.cookie) || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}
function whoami(req) { return verifySession(cookieOf(req, COOKIE), Date.now()); }

// 账号来源：站点的 users.json（与 app/src/core/auth.js 同一套哈希口径）
const usersFile = () => path.join(String(cfg.dataDir || ''), 'users.json');
function readUsers() {
  try { return JSON.parse(fs.readFileSync(usersFile(), 'utf8')).users || []; }
  catch (e) { return []; }
}
function activeOwners() {
  return readUsers().filter(u => u && u.role === 'owner' && !u.disabled);
}
const hashPassword = (pw, salt) => crypto.scryptSync(String(pw), String(salt), 32).toString('hex');

// 登录校验：只认 owner；同 IP+用户名 连错 5 次锁 10 分钟（与站点口径一致）
function checkLogin(username, password, ip) {
  const owners = activeOwners();
  if (!owners.length) return { ok: false, code: 'NEED_SETUP', error: '本机还没有所有者账号：请先启动站点并创建所有者' };
  const key = String(ip || '') + '|' + String(username || '').trim();
  const rec = loginFails.get(key);
  if (rec && rec.until) {
    if (rec.until > Date.now()) return { ok: false, code: 'LOCKED', error: '尝试次数过多，请 10 分钟后再试' };
    loginFails.delete(key);
  }
  const name = String(username || '').trim();
  const u = owners.find(x => x.username === name);
  const okPw = !!(u && u.salt && u.passHash && hashPassword(password, u.salt) === u.passHash);
  if (!okPw) {
    // 密码对但角色不是 owner 的情形已经在 owners 里筛掉了：这里统一回「用户名或密码错误」，
    // 不告诉对方「这个账号存在但不是所有者」（少暴露一份账号信息）
    const count = ((rec && rec.count) || 0) + 1;
    loginFails.set(key, { count, until: count >= LOGIN_MAX_FAILS ? Date.now() + LOGIN_LOCK_MS : 0 });
    return { ok: false, error: '用户名或密码错误（管理平台只认所有者账号）' };
  }
  loginFails.delete(key);
  return { ok: true, user: u };
}

// git 能力：发布包里没有 .git → 开发页（worktree 隔离分支）用不了，要如实说明而不是报一串 git 错误
function gitReady() {
  try { return fs.existsSync(path.join(ROOT, '.git')); } catch (e) { return false; }
}

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
function text(res, code, body, type) {
  res.writeHead(code, { 'Content-Type': type || 'text/plain; charset=utf-8' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve) => {
    let buf = '';
    req.on('data', c => { buf += c; if (buf.length > 2e6) req.destroy(); });
    req.on('end', () => { try { resolve(buf ? JSON.parse(buf) : {}); } catch (e) { resolve({}); } });
  });
}
function stamp() {
  const d = new Date(); const p = n => (n < 10 ? '0' + n : n);
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}
function dayStr(d) {
  const x = d || new Date(); const p = n => (n < 10 ? '0' + n : n);
  return x.getFullYear() + '-' + p(x.getMonth() + 1) + '-' + p(x.getDate());
}
function sh(cmd, args, opts) {
  return new Promise((resolve) => {
    const o = Object.assign({ maxBuffer: 8 * 1024 * 1024 }, opts || {});
    // opts.onLine：逐行回调（跑测试时用来看进度）。execFile 的 promise 形态拿不到中间输出，
    // 但它在回调前就会返回 ChildProcess，可以直接挂 data 监听。
    const onLine = o.onLine; delete o.onLine;
    const child = execFile(cmd, args, o, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code == null ? 1 : err.code) : 0, out: String(stdout || ''), err: String(stderr || '') });
    });
    if (!onLine) return;
    let buf = '';
    const feed = (chunk) => {
      buf += String(chunk);
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) onLine(line);
      }
      if (buf.length > 2000) { onLine(buf.slice(0, 2000)); buf = ''; }  // 无换行的长输出也漏一点出来
    };
    try { if (child.stdout) child.stdout.on('data', feed); if (child.stderr) child.stderr.on('data', feed); }
    catch (e) { /* silent-ok: 拿不到子进程流时只是少一行进度，不影响测试结果 */ }
  });
}

// ---------------- 进程管理 ----------------
const st = {
  child: null,
  startedAt: 0,
  lastExit: null,
  lines: [],                 // 站点进程输出（环形）
  logFile: '',
  health: null,              // { ok, version, at, error }
  timer: null
};
const LINE_MAX = 1200;

function pushLine(s) {
  String(s || '').split('\n').forEach(line => {
    if (!line) return;
    st.lines.push('[' + stamp().slice(11) + '] ' + line);
    if (st.lines.length > LINE_MAX) st.lines.shift();
  });
  try {
    if (st.logFile) fs.appendFileSync(st.logFile, s.endsWith('\n') ? s : s + '\n', 'utf8');
  } catch (e) { /* silent-ok: 日志写盘失败不应影响站点运行 */ }
}

function entryOf(version) {
  // source = 仓库里的 app；v:<name> = manager/versions/<name>/app
  if (!version || version === 'source') return { dir: APP_SRC, label: '源码工作区（当前 HEAD）', kind: 'source' };
  const name = String(version).replace(/^v:/, '');
  const dir = path.join(VERS_DIR, name, 'app');
  return { dir, label: name, kind: 'version' };
}

function listVersions() {
  const out = [];
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(APP_SRC, 'package.json'), 'utf8'));
    out.push({ id: 'source', label: '源码工作区', desc: '当前仓库 app/（改了代码立即生效，适合开发）', version: pkg.version || '' });
  } catch (e) {
    out.push({ id: 'source', label: '源码工作区', desc: '当前仓库 app/', version: '' });
  }
  try {
    for (const name of fs.readdirSync(VERS_DIR)) {
      const dir = path.join(VERS_DIR, name, 'app');
      if (!fs.existsSync(path.join(dir, 'server.js'))) continue;
      let ver = '';
      try { ver = fs.readFileSync(path.join(dir, 'VERSION'), 'utf8').trim(); } catch (e) { /* silent-ok: 老包可能没有 VERSION 文件 */ }
      out.push({ id: 'v:' + name, label: name, desc: '已导入版本（' + dir + '）', version: ver });
    }
  } catch (e) { /* silent-ok: versions 目录还不存在 */ }
  return out;
}
// 版本号按「数字段」逐段比：字符串排序会把 2.9.9 排在 2.15.35 前面（'9' > '1'），
// 导入下拉里第一个就是最老的包，用户很容易选错。
function cmpVer(a, b) {
  const pa = String(a).split('.').map(x => Number(x) || 0);
  const pb = String(b).split('.').map(x => Number(x) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}
// 发布包的两个投放目录（v2.15.39）：
//   <仓库根>/dist     —— 源码仓库打出来的包（pack-all.sh 的产物）
//   manager/packages  —— 发布包里没有 dist，给用户一个能自己丢包进来的地方
// 空态必须把这些**绝对路径**告诉页面：之前只写「dist/ 里没有 tar.gz」，
// 从包里跑管理服务的人根本不知道自己该往哪放（实测提问过一次）。
function packageDirs() {
  const list = [{ path: path.join(ROOT, 'dist'), label: '仓库 dist/' }, { path: path.join(DIR, 'packages'), label: 'manager/packages' }];
  return list.map(d => {
    let files = [];
    try { files = fs.readdirSync(d.path).filter(f => /\.(tar\.gz|tgz)$/.test(f)); }
    catch (e) { files = []; }
    return { path: d.path, label: d.label, exists: (() => { try { return fs.statSync(d.path).isDirectory(); } catch (e) { return false; } })(), count: files.length };
  });
}
function listPackages() {
  const seen = new Set();
  const rows = [];
  for (const d of packageDirs()) {
    let files = [];
    try { files = fs.readdirSync(d.path); } catch (e) { continue; }
    for (const f of files) {
      if (!/\.(tar\.gz|tgz)$/.test(f) || seen.has(f)) continue;   // 同名以先找到的为准（dist 优先）
      seen.add(f);
      let t = 0;
      try { t = fs.statSync(path.join(d.path, f)).mtimeMs; } catch (e) { t = 0; }
      rows.push({ f, dir: d.path, v: (/(\d+(?:\.\d+)*)/.exec(f) || [])[1] || '', t });
    }
  }
  return rows
    .sort((a, b) => cmpVer(b.v, a.v) || (b.t - a.t))   // 新版本在前；同版本按文件时间
    .slice(0, 30);
}
// 导入时按文件名找回实际所在目录（两个投放目录都要找）
function packagePathOf(file) {
  const name = String(file || '');
  for (const d of packageDirs()) {
    const p = path.join(d.path, name);
    try { if (fs.statSync(p).isFile()) return p; } catch (e) { /* 不在这个目录 */ }
  }
  return '';
}

// v1.1（线上事故）：**绝对不能**改写「源码工作区」自己的 data/site.json。
// 事故经过：管理页用 source 版本启动过一遍（dataDir 配的是演示目录），结果把 app/data/site.json
// 指向了演示目录 —— 生产的账号/产物"消失"（其实还在 app/data 里，只是指针被改了），登录直接 401。
// 现在的口径：
//   · kind=source：站点用它自己的 app/data（= 生产数据），一个字节都不动；
//     若操作者把 dataDir 配成别的目录，直接拒绝启动并说清楚（要隔离数据就用版本副本）。
//   · kind=version：站点是 manager/versions/<名>/app 的一次性副本，才允许写指针到共享数据目录。
function ensureSitePointer(appDir, kind) {
  const ownData = path.join(appDir, 'data');
  if (kind === 'source') {
    return { ok: true, note: '源码工作区使用自己的 app/data，不改写指针' };
  }
  try {
    fs.mkdirSync(ownData, { recursive: true });
    const p = path.join(ownData, 'site.json');
    const want = { dataDir: cfg.dataDir, codeDir: path.join(cfg.dataDir, 'repos'), createdAt: new Date().toISOString() };
    let cur = null;
    try { cur = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { /* silent-ok: 首次启动没有这个文件 */ }
    if (!cur || cur.dataDir !== want.dataDir) fs.writeFileSync(p, JSON.stringify(want, null, 2), 'utf8');
    return { ok: true, note: '已写入共享数据目录指针' };
  } catch (e) {
    return { ok: false, error: '写数据目录指针失败：' + e.message };
  }
}

async function portBusy(port) {
  return new Promise((resolve) => {
    const s = require('net').createServer();
    s.once('error', () => resolve(true));
    s.once('listening', () => s.close(() => resolve(false)));
    s.listen(port, '127.0.0.1');
  });
}

async function startApp() {
  if (st.child) return { ok: false, error: '已经在运行（pid ' + st.child.pid + '）' };
  const e = entryOf(cfg.version);
  if (!fs.existsSync(path.join(e.dir, 'server.js'))) return { ok: false, error: '这个版本目录里没有 server.js：' + e.dir };
  // 重启场景：旧进程收到 SIGTERM 后还要几百毫秒才释放端口 —— 等一下再说，别一上来就报占用
  let busy = await portBusy(cfg.appPort);
  for (let i = 0; busy && i < 12; i++) {
    await new Promise(r => setTimeout(r, 500));
    busy = await portBusy(cfg.appPort);
  }
  if (busy) return { ok: false, error: '端口 ' + cfg.appPort + ' 已被其他进程占用（先停掉占用的实例，或换端口）' };
  // 源码工作区若被配了别的数据目录 → 拒绝（避免再次把生产指针改走）
  if (e.kind === 'source') {
    const own = path.resolve(path.join(e.dir, 'data'));
    if (path.resolve(cfg.dataDir) !== own) {
      return {
        ok: false,
        error: '拒绝启动：当前数据目录是 ' + cfg.dataDir + '，而源码工作区固定使用 ' + own +
          '。要隔离数据请改用「版本副本」（导入发布包），或把数据目录改回 ' + own + '。'
      };
    }
  }
  const ptr = ensureSitePointer(e.dir, e.kind);
  if (!ptr.ok) return { ok: false, error: ptr.error };
  try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch (e2) { /* silent-ok: 日志目录建不出来时后续 append 会失败并被吞掉 */ }
  st.logFile = path.join(LOG_DIR, 'app-' + dayStr() + '.log');
  const env = Object.assign({}, process.env, { CRV_HOST: cfg.appHost, CRV_PORT: String(cfg.appPort) });
  const child = spawn(process.execPath, ['server.js', String(cfg.appPort)], { cwd: e.dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  st.child = child; st.startedAt = Date.now();
  try { fs.writeFileSync(PID_FILE, String(child.pid), 'utf8'); } catch (e) { /* silent-ok: pid 文件写不了只是失去接管能力 */ }
  pushLine('=== 启动 ' + e.label + ' · ' + cfg.appHost + ':' + cfg.appPort + ' · data=' + cfg.dataDir + ' ===');
  child.stdout.on('data', d => pushLine(String(d)));
  child.stderr.on('data', d => pushLine(String(d)));
  child.on('exit', (code, sig) => {
    st.lastExit = { code, sig, at: new Date().toISOString() };
    pushLine('=== 进程退出 code=' + code + (sig ? ' signal=' + sig : '') + ' ===');
    st.child = null;
    try { if (String(fs.readFileSync(PID_FILE, 'utf8')).trim() === String(child.pid)) fs.unlinkSync(PID_FILE); } catch (e) { /* silent-ok: 已被清理 */ }
    if (cfg.autoRestart && code !== 0) {
      pushLine('=== 自动重启（autoRestart=on） ===');
      setTimeout(() => { startApp().catch(() => {}); }, 1200);
    }
  });
  // 等健康检查通过（最多 20s）
  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 500));
    const h = await probe();
    if (h.ok) return { ok: true, pid: child.pid, addr: listenUrls(cfg.appHost, cfg.appPort)[0], urls: listenUrls(cfg.appHost, cfg.appPort) };
    if (!st.child) break;
  }
  return { ok: false, error: '进程已启动但未通过健康检查，看「日志 → 站点进程输出」' };
}

function stopApp() {
  if (!st.child) return { ok: true, stopped: false };
  const child = st.child;                 // 抓住当前这个，别在 3 秒后误杀「新起来的」
  const pid = child.pid;
  try { child.kill('SIGTERM'); } catch (e) { /* silent-ok: 进程可能已退出 */ }
  setTimeout(() => {
    try { if (st.child === child && !child.killed) child.kill('SIGKILL'); } catch (e) { /* silent-ok: 已退出 */ }
  }, 3000);
  // 立刻把引用摘掉：这样「停止 → 启动」不会因为 st.child 还在而被判定「已经在运行」
  if (st.child === child) st.child = null;
  return { ok: true, stopped: true, pid };
}

async function probe() {
  const url = 'http://127.0.0.1:' + cfg.appPort + '/api/version';
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 2000);
    const r = await fetch(url, { signal: ctrl.signal });
    clearTimeout(t);
    if (!r.ok) { st.health = { ok: false, at: new Date().toISOString(), error: 'HTTP ' + r.status }; return st.health; }
    const j = await r.json().catch(() => ({}));
    st.health = { ok: true, at: new Date().toISOString(), version: j.version || '', pid: j.pid, startedAt: j.startedAt };
  } catch (e) {
    st.health = { ok: false, at: new Date().toISOString(), error: '连不上（进程没起 / 端口不对）' };
  }
  return st.health;
}

function stateOf() {
  return {
    cfg: {
      appHost: cfg.appHost, appPort: cfg.appPort, dataDir: cfg.dataDir, version: cfg.version,
      bridgeUrl: cfg.bridgeUrl, testCmd: cfg.testCmd, autoRestart: !!cfg.autoRestart,
      // 管理服务自己的监听（v2.15.35 起可在页面里改）：改 host/port 需要重启管理服务生效
      managerHost: cfg.managerHost, managerPort: cfg.managerPort, allowRemote: !!cfg.allowRemote
    },
    listen: {
      host: MGR_HOST_NOW, port: MGR_PORT_NOW,
      loopback: isLoopbackHost(MGR_HOST_NOW),
      urls: listenUrls(MGR_HOST_NOW, MGR_PORT_NOW)
    },
    running: !!st.child,
    pid: st.child ? st.child.pid : null,
    uptimeSec: st.startedAt ? Math.round((Date.now() - st.startedAt) / 1000) : 0,
    lastExit: st.lastExit,
    health: st.health,
    versions: listVersions(),
    packages: listPackages().map(x => x.f),
    pkgDirs: packageDirs(),
    dev: devState()
  };
}

// ---------------- 站点后台运行日志（直接读盘，站点挂了也能看） ----------------
function runlogFiles() {
  const dir = path.join(cfg.dataDir, 'logs');
  try {
    return fs.readdirSync(dir).filter(f => /^run-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort();
  } catch (e) { return []; }
}
function tailRunlog(opts) {
  const o = opts || {};
  const files = runlogFiles();
  if (!files.length) return { entries: [], files: [], note: '数据目录下还没有 logs/run-*.jsonl（站点里「设置 → 后台运行日志」开启后才会写）' };
  const pick = files.slice(-2);
  const out = [];
  for (const f of pick) {
    let txt = '';
    try { txt = fs.readFileSync(path.join(cfg.dataDir, 'logs', f), 'utf8'); } catch (e) { continue; }
    const lines = txt.split('\n').filter(Boolean).slice(-(Number(o.limit) || 300));
    for (const line of lines) {
      try {
        const e = JSON.parse(line);
        if (o.kind && e.kind !== o.kind) continue;
        if (o.level && e.level !== o.level) continue;
        if (o.q && JSON.stringify(e).toLowerCase().indexOf(String(o.q).toLowerCase()) < 0) continue;
        out.push(e);
      } catch (e2) { /* silent-ok: 末尾可能正在写的半行 */ }
    }
  }
  return { entries: out.slice(-(Number(o.limit) || 300)), files };
}

// ---------------- 开发工作区（git worktree + 补丁 + TDD 两段） ----------------
// 硬约束（用户明确要求）：
//   ① **必须有本地 agent**：没有 agent 就不给开发（模型直连读不到仓库，出不了可靠补丁）；
//   ② **TDD loop**：先在 tests/（含 app/test/）补用例 → 人工确认用例 → 跑红 → 再生成实现 → 跑绿。
//      用「补丁 + git apply」而不是放开 agent 写权限：每步可检查、可丢弃，主线不受影响。
//   ③ 路径守卫：用例补丁只许动测试；实现补丁**不许动测试**（否则就成了「改测试让它变绿」）。
const TEST_PATH_RE = /^(tests\/|app\/test\/)/;
const IMPL_PATH_RE = /^(app\/(?!data\/|test\/)|docs\/|scripts\/)/;

const dev = {
  id: null, dir: null, branch: null, status: 'idle',
  plan: '', testsPatch: '', implPatch: '', testOut: '', error: '', startedAt: 0,
  testsConfirmedAt: '', redOut: '', greenOut: '', rawAnswer: '',
  prog: progEmpty()
};

function devState() {
  return {
    id: dev.id, dir: dev.dir, branch: dev.branch, status: dev.status,
    plan: dev.plan, testsPatch: dev.testsPatch, implPatch: dev.implPatch,
    testOut: dev.testOut, error: dev.error, startedAt: dev.startedAt,
    testsConfirmedAt: dev.testsConfirmedAt, redOut: dev.redOut, greenOut: dev.greenOut, rawAnswer: dev.rawAnswer,
    prog: dev.prog,
    hasWorkspace: !!(dev.dir && fs.existsSync(dev.dir))
  };
}

// 本地 agent 可用性：开发功能的前置条件
async function bridgeReady() {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 1800);
    const r = await fetch(String(cfg.bridgeUrl).replace(/\/+$/, '') + '/status', { signal: ctrl.signal });
    clearTimeout(t);
    if (!r.ok) return { ok: false, error: '桥接返回 HTTP ' + r.status };
    const j = await r.json().catch(() => ({}));
    return { ok: true, agent: j.agent || '', version: j.version || '' };
  } catch (e) {
    return { ok: false, error: '连不上本地 agent 桥接（' + cfg.bridgeUrl + '）：开发功能必须有本地 agent，请在站点设置里开启并测试连接' };
  }
}

// 从补丁里抽所有被改动的文件路径（兼容 a/ b/ 前缀与 /dev/null）
function patchPaths(patch) {
  const out = new Set();
  for (const line of String(patch || '').split('\n')) {
    const m = /^(?:\+\+\+|---)\s+(?:[ab]\/)?([^\t\s]+)/.exec(line);
    if (!m) continue;
    const p = m[1].trim();
    if (!p || p === '/dev/null') continue;
    out.add(p.replace(/^[ab]\//, ''));
  }
  return [...out];
}
// 校验补丁只动允许的路径；返回 { ok, bad: [...] }
function guardPaths(patch, allowRe, allowLabel) {
  const paths = patchPaths(patch);
  if (!paths.length) return { ok: false, bad: [], error: '补丁里没有识别到被改动的文件' };
  const bad = paths.filter(p => !allowRe.test(p));
  if (bad.length) return { ok: false, bad, error: '补丁动了不允许的路径（本步只允许 ' + allowLabel + '）：' + bad.slice(0, 6).join('、') };
  return { ok: true, paths };
}
// 进度（v2.15.33）：开发任务是 90~270 秒的长请求，光有「阶段」看不见它在干什么。
// 这里把桥接流出来的 step（Read/Grep…）与 delta 字数实时记进 dev.prog，页面轮询 /api/state 即可看到。
const PROG_LINE_MAX = 80;
// 纯函数：把一次桥接事件并进进度对象。抽成纯函数是为了让 --selftest 能直接断言，
// 不必起站点 / 连 agent。
function progReduce(p, kind, payload, tsStr, nowMs) {
  if (!p) p = { startedAt: nowMs, steps: 0, chars: 0, lastAt: 0, lines: [], label: '' };
  if (!Array.isArray(p.lines)) p.lines = [];
  p.lastAt = nowMs;
  if (kind === 'step') {
    p.steps = (p.steps || 0) + 1;
    p.lines.push('[' + tsStr + '] ' + String(payload == null ? '' : payload).slice(0, 160));
  } else if (kind === 'delta') {
    // 每跨过 400 字才记一行：delta 是逐字回流，一次一行会把日志冲成几万行
    const before = p.chars || 0;
    p.chars = before + String(payload == null ? '' : payload).length;
    if (Math.floor(p.chars / 400) > Math.floor(before / 400)) {
      p.lines.push('[' + tsStr + '] 正在写… 累计 ' + p.chars + ' 字');
    }
  } else if (kind === 'meta') {
    p.lines.push('[' + tsStr + '] agent=' + ((payload && payload.agent) || '?') + ' 已连上');
  } else if (kind === 'line') {
    // 跑测试时的逐行输出（③ 跑红 / ⑤ 跑绿）：能看见「跑到哪一组」而不是干等
    p.lines.push('[' + tsStr + '] ' + String(payload == null ? '' : payload).slice(0, 160));
  }
  if (p.lines.length > PROG_LINE_MAX) p.lines = p.lines.slice(-PROG_LINE_MAX);
  return p;
}
// 用函数声明（不是 const 箭头）—— dev 对象字面量在本文件更靠前，靠提升才能调用
function progEmpty() { return { startedAt: 0, steps: 0, chars: 0, lastAt: 0, lines: [], label: '' }; }
function progStart(label) {
  dev.prog = progEmpty();
  dev.prog.startedAt = Date.now();
  dev.prog.lastAt = Date.now();
  dev.prog.label = label || '';
  saveDev();
}
function progEvent(kind, payload) {
  const t = new Date();
  const z = n => (n < 10 ? '0' + n : n);
  const ts = z(t.getHours()) + ':' + z(t.getMinutes()) + ':' + z(t.getSeconds());
  dev.prog = progReduce(dev.prog || progEmpty(), kind, payload, ts, Date.now());
}
function progDone() {
  if (dev.prog && dev.prog.startedAt) {
    dev.prog.lastAt = Date.now();
    dev.prog.done = true;
    dev.prog.ms = Date.now() - dev.prog.startedAt;
  }
  saveDev();
}

function saveDev() {
  try {
    const snap = Object.assign({}, dev);
    snap.rawAnswer = String(snap.rawAnswer || '').slice(0, 2000);
    fs.writeFileSync(DEV_FILE, JSON.stringify(snap, null, 2), 'utf8');
  } catch (e) { /* silent-ok: 状态写盘失败只影响重启后续跑，不影响当前流程 */ }
}
function loadDev() {
  try {
    const o = JSON.parse(fs.readFileSync(DEV_FILE, 'utf8'));
    if (!o || !o.dir || !fs.existsSync(o.dir)) return;
    Object.assign(dev, o);
    pushLine('=== 恢复 TDD 工作区 ' + dev.branch + '（阶段 ' + (o.status || '?') + '） ===');
  } catch (e) { /* silent-ok: 首次运行没有这个文件 */ }
}

function stageOf() {
  if (!dev.dir) return 'idle';
  if (dev.status === 'tests-drafted') return 'tests-confirm';
  if (dev.testsConfirmedAt && !dev.implPatch) return 'impl-needed';
  if (dev.implPatch) return 'impl-drafted';
  return dev.status;
}

async function devOpen(goal) {
  if (dev.dir) return { ok: false, error: '已有开发工作区，先「丢弃」再开新的' };
  const id = 'd' + Date.now().toString(36);
  try { fs.mkdirSync(DEV_DIR, { recursive: true }); } catch (e) { /* silent-ok: 已存在 */ }
  const dir = path.join(DEV_DIR, id);
  const branch = 'dev/' + id;
  const r = await sh('git', ['-C', ROOT, 'worktree', 'add', '-b', branch, dir, 'HEAD'], { cwd: ROOT });
  if (r.code !== 0) return { ok: false, error: '建隔离工作区失败：' + (r.err || r.out).slice(0, 300) };
  Object.assign(dev, {
    id, dir, branch, status: 'opened', plan: '', testsPatch: '', implPatch: '',
    testOut: '', error: '', startedAt: Date.now(), testsConfirmedAt: '', redOut: '', greenOut: '',
    prog: progEmpty()
  });
  saveDev();
  return { ok: true, state: devState(), goal: String(goal || '') };
}

async function devClose(discard) {
  if (!dev.dir) return { ok: true };
  const d = dev.dir, b = dev.branch;
  await sh('git', ['-C', ROOT, 'worktree', 'remove', '--force', d]);
  try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* silent-ok: 目录可能已被 worktree remove 清掉 */ }
  if (discard !== false && b) await sh('git', ['-C', ROOT, 'branch', '-D', b]);
  Object.assign(dev, {
    id: null, dir: null, branch: null, status: 'idle', plan: '', testsPatch: '', implPatch: '',
    testOut: '', error: '', testsConfirmedAt: '', redOut: '', greenOut: '',
    prog: progEmpty()
  });
  try { fs.unlinkSync(DEV_FILE); } catch (e) { /* silent-ok: 已清理 */ }
  return { ok: true };
}

// 调桥接（只读 agent）问一次，收集 SSE 里的文本
async function askBridge(question, projectPath, onEvent) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 900000);
  try {
    const res = await fetch(String(cfg.bridgeUrl).replace(/\/+$/, '') + '/explain', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      // 桥接的 /explain 契约要求 diffText 非空（它原本是「审 diff」的入口）；开发任务没有 diff，
      // 给一句占位说明，真正的需求在 question 里。实测：空 diffText 会被桥接 400 拒绝。
      body: JSON.stringify({
        kind: 'dev', projectPath, repoPath: projectPath, filePath: '', header: '',
        diffText: '（开发任务：没有 diff。请按 question 里的需求，在你的工作目录里读代码并产出补丁。）',
        question, agentOptions: { agent: 'auto' }
      }),
      signal: ctrl.signal
    });
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      throw new Error('桥接拒绝请求 HTTP ' + res.status + '：' + t.slice(0, 200));
    }
    const reader = res.body.getReader(); const dec = new TextDecoder();
    let buf = '', out = '';
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
        let ev = '', data = [];
        chunk.split('\n').forEach(l => {
          if (l.startsWith('event:')) ev = l.slice(6).trim();
          else if (l.startsWith('data:')) data.push(l.slice(5).trim());
        });
        if (!data.length) continue;
        let o = {}; try { o = JSON.parse(data.join('\n')); } catch (e) { o = { text: data.join('\n') }; }
        if (ev === 'delta' && o.text) { out += o.text; if (onEvent) onEvent('delta', o.text); }
        else if (ev === 'step') { if (onEvent) onEvent('step', o.text || o.name || 'step'); }
        else if (ev === 'meta') { if (onEvent) onEvent('meta', o); }
        else if (ev === 'error') throw new Error(o.message || 'agent 失败');
      }
    }
    return out.trim();
  } finally { clearTimeout(timer); }
}

// ---------------- HTTP 服务 ----------------
const PAGE = fs.readFileSync(path.join(DIR, 'ui.html'), 'utf8');
const LOGIN_PAGE = fs.readFileSync(path.join(DIR, 'login.html'), 'utf8');

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;
  try {
    // ---- 鉴权入口（公开）----
    if (p === '/login' || p === '/login.html') return text(res, 200, LOGIN_PAGE, 'text/html; charset=utf-8');
    if (p === '/api/mgr/status') {
      const who = whoami(req);
      return json(res, 200, {
        ownerOnly: true, authenticated: !!who,
        user: who ? { username: who.u, displayName: who.d, role: who.r, exp: who.exp } : null,
        needSetup: activeOwners().length === 0,
        usersFile: usersFile()
      });
    }
    if (p === '/api/mgr/login' && req.method === 'POST') {
      const b = await readBody(req);
      const r = checkLogin(b.username, b.password, req.socket && req.socket.remoteAddress);
      if (!r.ok) {
        pushLine('[管理页登录失败] ' + String(b.username || '?') + ' · ' + r.error);
        return json(res, r.code === 'NEED_SETUP' ? 409 : (r.code === 'LOCKED' ? 429 : 401), { ok: false, code: r.code || '', error: r.error });
      }
      const s = signSession(r.user, Date.now());
      pushLine('[管理页登录成功] ' + r.user.username + '（所有者）· 有效期 ' + Math.round(SESSION_TTL_MS / 3600000) + ' 小时');
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        // HttpOnly：JS 读不到；SameSite=Strict：别的站点发起的请求不带它；Path=/：整站生效
        'Set-Cookie': COOKIE + '=' + s.token + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=' + Math.round(SESSION_TTL_MS / 1000)
      });
      return res.end(JSON.stringify({ ok: true, user: { username: r.user.username, displayName: r.user.displayName || r.user.username, role: r.user.role } }));
    }
    if (p === '/api/mgr/logout' && req.method === 'POST') {
      const who = whoami(req);
      if (who && who.jti) revoked.add(who.jti);
      if (who) pushLine('[管理页登出] ' + who.u);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': COOKIE + '=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
      return res.end(JSON.stringify({ ok: true }));
    }
    // 首次引导：本机还没有任何所有者时，允许「从管理页把站点拉起来」去创建所有者。
    // 只开放「启动」这一个动作、只在无所有者时可用、10 秒一次 —— 此时本来就没有可保护的东西。
    if (p === '/api/mgr/boot' && req.method === 'POST') {
      if (activeOwners().length) return json(res, 403, { ok: false, error: '已存在所有者账号：请先登录，再在页面里操作' });
      if (Date.now() - lastBootAt < 10000) return json(res, 429, { ok: false, error: '刚启动过一次，请稍候' });
      lastBootAt = Date.now();
      pushLine('[首次引导] 从登录页拉起站点（尚无所有者账号）');
      return json(res, 200, await startApp());
    }

    // ---- 默认拒绝：以下全部要求有效会话（且会话本身已限定 owner）----
    const who = whoami(req);
    if (!who && !PUBLIC_PATHS.has(p)) {
      if (p === '/' || p === '/index.html') { res.writeHead(302, { Location: '/login' }); return res.end(); }
      return json(res, 401, { ok: false, needLogin: true, error: '需要所有者登录' });
    }

    if (p === '/' || p === '/index.html') return text(res, 200, PAGE, 'text/html; charset=utf-8');
    if (p === '/api/state') {
      await probe();
      const stt = stateOf();
      stt.bridge = await bridgeReady();
      stt.dev.stage = stageOf();
      stt.env = { git: gitReady(), packaged: !gitReady() };
      stt.user = { username: who.u, displayName: who.d, role: who.r, exp: who.exp };
      return json(res, 200, stt);
    }
    if (p === '/api/config' && req.method === 'POST') {
      const b = await readBody(req);
      // 先在副本上改、校验通过再落到 cfg：否则「端口非法」这种 400 也会把内存里的配置改脏
      // （实测过：`/api/config {managerPort:99999}` 返回 400，但 /api/state 已经显示 99999）
      const next = Object.assign({}, cfg);
      for (const k of ['appHost', 'appPort', 'dataDir', 'version', 'bridgeUrl', 'testCmd', 'managerHost', 'managerPort']) {
        if (b[k] !== undefined && b[k] !== '') next[k] = (k === 'appPort' || k === 'managerPort') ? Math.round(Number(b[k])) : String(b[k]);
      }
      if (b.autoRestart !== undefined) next.autoRestart = !!b.autoRestart;
      // allowRemote 是「对局域网开放」的硬开关：非回环监听没有它直接拒绝启动（见 listen()）。
      if (b.allowRemote !== undefined) next.allowRemote = !!b.allowRemote;
      // 「取消勾选」= 要求关闭：把地址一并拉回回环（用户没同时指定地址时），不留半吊子配置。
      // 但「填了 0.0.0.0 却没勾」属于明确错误，下面单独报 400，不能悄悄改。
      const hostGiven = b.managerHost !== undefined && b.managerHost !== '';
      if (b.allowRemote === false && !hostGiven && !isLoopbackHost(next.managerHost)) next.managerHost = '127.0.0.1';
      for (const k of ['appPort', 'managerPort']) {
        const n = Number(next[k]);
        if (!Number.isFinite(n) || n < 1 || n > 65535) return json(res, 400, { ok: false, error: k + ' 必须是 1~65535 的端口' });
      }
      // 先验地址格式，再验「非回环必须显式 allowRemote」。
      // 这两步都不能省：只做回退会把「手滑打了个错的地址」静默改成 127.0.0.1，用户以为保存成功了。
      if (!/^[0-9a-zA-Z_.:-]+$/.test(String(next.managerHost || ''))) return json(res, 400, { ok: false, error: '监听地址不合法：' + next.managerHost + '（填 127.0.0.1 或 0.0.0.0）' });
      if (!isLoopbackHost(next.managerHost) && !next.allowRemote) {
        return json(res, 400, { ok: false, error: '监听 ' + next.managerHost + ' 属于对局域网开放，必须同时勾选「允许局域网访问」（allowRemote: true）' });
      }
      cfg = next;
      writeCfg(cfg);
      // 管理端自己的 host/port 改了必须重启本进程才生效（env 覆盖时也要重启），如实告诉页面
      const needRestart = String(cfg.managerHost) !== String(MGR_HOST_NOW) || Number(cfg.managerPort) !== Number(MGR_PORT_NOW);
      if (needRestart) pushLine('[配置] 管理服务监听改为 ' + listenUrls(cfg.managerHost, cfg.managerPort).join(' / ') + '，重启管理服务后生效');
      return json(res, 200, { ok: true, cfg, needRestart, urls: listenUrls(cfg.managerHost, cfg.managerPort) });
    }
    if (p === '/api/start' && req.method === 'POST') return json(res, 200, await startApp());
    if (p === '/api/stop' && req.method === 'POST') return json(res, 200, stopApp());
    if (p === '/api/restart' && req.method === 'POST') {
      stopApp();
      return json(res, 200, await startApp());   // startApp 内部会等端口释放
    }
    if (p === '/api/import' && req.method === 'POST') {
      const b = await readBody(req);
      const file = String(b.file || '');
      if (!/^argus-v[0-9.]+-(linux|windows)\.tar\.gz$/.test(file)) return json(res, 400, { ok: false, error: '文件名不认识：' + file });
      const name = file.replace(/\.tar\.gz$/, '');
      const dest = path.join(VERS_DIR, name);
      try { fs.mkdirSync(dest, { recursive: true }); } catch (e) { /* silent-ok: 已存在 */ }
      const srcPkg = packagePathOf(file);
      if (!srcPkg) return json(res, 400, { ok: false, error: '找不到这个包：' + file + '（找过 ' + packageDirs().map(d => d.path).join(' 与 ') + '）' });
      const r = await sh('tar', ['-xzf', srcPkg, '-C', dest, '--strip-components=1'], { cwd: ROOT });
      if (r.code !== 0) return json(res, 500, { ok: false, error: '解压失败：' + (r.err || r.out).slice(0, 200) });
      return json(res, 200, { ok: true, name: name, versions: listVersions() });
    }
    if (p === '/api/logs/child') {
      const since = Number(u.searchParams.get('since') || 0);
      return json(res, 200, { total: st.lines.length, lines: st.lines.slice(Math.max(0, since)), since: st.lines.length });
    }
    if (p === '/api/logs/app') {
      const q = u.searchParams;
      return json(res, 200, tailRunlog({ limit: q.get('limit'), kind: q.get('kind'), level: q.get('level'), q: q.get('q') }));
    }

    // ---- 开发页 ----
    if (p === '/api/dev/open' && req.method === 'POST') {
      const b = await readBody(req);
      return json(res, 200, await devOpen(b.goal));
    }
    if (p === '/api/dev/plan' && req.method === 'POST') {
      if (!dev.dir) return json(res, 400, { ok: false, error: '先「新建开发工作区」' });
      const b = await readBody(req);
      const goal = String(b.goal || '').trim();
      if (!goal) return json(res, 400, { ok: false, error: '需求不能为空' });
      dev.status = 'planning'; dev.error = '';
      try {
        const q = '你是「智鉴 Argus v2」的资深工程师。仓库就在你的工作目录里，请先 Read/Grep 摸清相关实现，然后只输出**变更计划**：\n' +
          '1) 改哪些文件（相对路径）与每处改什么；2) 为什么这样改；3) 风险与需要回归的点；4) 建议的验证命令。\n' +
          '暂时不要输出代码补丁。需求如下：\n' + goal;
        dev.plan = await askBridge(q, dev.dir);
        dev.status = 'planned';
        return json(res, 200, { ok: true, plan: dev.plan, state: devState() });
      } catch (e) {
        dev.status = 'error'; dev.error = e.message;
        if (dev.prog) dev.prog.lines.push('失败：' + String(e.message).slice(0, 140));
        progDone();
        return json(res, 200, { ok: false, error: e.message, state: devState() });
      }
    }
    // ---- TDD 第 1 步：先补测试用例（只许动 tests/ 与 app/test/） ----
    if (p === '/api/dev/tests' && req.method === 'POST') {
      const br = await bridgeReady();
      if (!br.ok) return json(res, 400, { ok: false, error: br.error });
      if (!dev.dir) return json(res, 400, { ok: false, error: '先「新建隔离工作区」' });
      if (dev.testsPatch && dev.testsConfirmedAt) return json(res, 400, { ok: false, error: '用例已确认冻结，不能再改（要改用例就丢弃重开）' });
      const b = await readBody(req);
      const goal = String(b.goal || '').trim();
      if (!goal) return json(res, 400, { ok: false, error: '需求不能为空' });
      dev.status = 'tests-drafting'; dev.error = '';
      try {
        const q = '你是「智鉴 Argus v2」的资深工程师，现在处于 **TDD 第一步：只写测试，不写实现**。\n' +
          '仓库就在你的工作目录里，请先 Read/Grep 摸清现有测试的写法（tests/ 与 app/test/），然后**只输出一个 unified diff 补丁**' +
          '（git diff 格式，能直接被 `git apply`；不要 markdown 围栏、不要解释）。\n' +
          '硬约束：\n' +
          '【工作范围硬约束 —— 违反会被拒绝，也会让你超时】\n' +
          '· 只允许读：app/src/**、tests/**、app/test/**、docs/**；要看前端最多读 app/public/index.html，**不要读 app/public/app.js**（40 万字节）。\n' +
          '· 严禁读取或搜索：app/data/、dist/、.devwt/、node_modules/（app/data 里有 43MB 的产物 JSON，一读就卡死）。\n' +
          '· 最多读 6 个文件：先 Glob 看目录，再精读 1~2 个同类文件当模板。\n' +
          '· 不要运行任何命令（不跑测试、不 git、不 npm）。\n' +
          '· 本步**只允许改 tests/ 与 app/test/ 下的文件**；绝不许改 app/src、app/public 等实现代码（改了会被拒绝）。\n' +
          '· **只新增一个测试文件**（放在 tests/checks/ 下，命名参考同目录既有文件），不要新增多个、不要改现有测试。\n' +
          '· 用例必须能跑：零依赖 node 脚本，末尾输出「结果：N 通过，M 失败」。\n' +
          '· 不要在这个阶段运行测试（跑起来会超时），只输出补丁。\n' +
          '· 用例要**先失败**（因为实现还不存在）：断言新行为，而不是断言现状。\n' +
          '· 每条断言名称带上可检索的前缀（例如 FEAT-01 …），并在文件头注释里写清这条用例在验证什么。\n' +
          '需求：\n' + goal;
        progStart('①生成用例补丁');
        let raw = await askBridge(q, dev.dir, progEvent);
        dev.rawAnswer = String(raw || '').slice(0, 8000);
        let patch = extractPatch(raw);
        if (!patch) {
          // 模型有时会先解释原因、忘了给补丁（实测过）。自动要一次「只要补丁」，而不是直接失败。
          dev.prog.lines.push('（没有识别到补丁，自动再要一次纯补丁）');
          raw = await askBridge(q + '\n\n【重要】你上一次只解释了原因、没有给补丁。现在**只输出 unified diff 补丁本身**：'
            + '以 `diff --git` 或 `--- a/` 开头，不要任何解释文字、不要 markdown 围栏。', dev.dir, progEvent);
          dev.rawAnswer = String(raw || '').slice(0, 8000);
          patch = extractPatch(raw);
        }
        if (!patch) throw new Error('agent 没有给出可识别的补丁（回答前 200 字：' + String(raw || '').slice(0, 200).replace(/\s+/g, ' ') + '）');
        const guard = guardPaths(patch, TEST_PATH_RE, 'tests/ 与 app/test/（第一步只写测试）');
        if (!guard.ok) throw new Error(guard.error);
        dev.testsPatch = patch;
        dev.implPatch = '';
        dev.testsConfirmedAt = '';
        const ap = await applyPatchText(patch, true);
        if (!ap.ok) throw new Error('用例补丁校验失败：' + ap.error);
        dev.status = 'tests-drafted';
        progDone();
      saveDev();
        return json(res, 200, { ok: true, patch, paths: guard.paths, state: devState() });
      } catch (e) {
        dev.status = 'error'; dev.error = e.message;
        if (dev.prog) dev.prog.lines.push('失败：' + String(e.message).slice(0, 140));
        progDone();
        return json(res, 200, { ok: false, error: e.message, state: devState() });
      }
    }

    // ---- TDD 第 2 步：人工确认用例（冻结并提交到隔离分支） ----
    if (p === '/api/dev/confirm' && req.method === 'POST') {
      if (!dev.dir || !dev.testsPatch) return json(res, 400, { ok: false, error: '还没有用例补丁' });
      const ap = await applyPatchText(dev.testsPatch, false);
      if (!ap.ok) return json(res, 200, { ok: false, error: '应用用例补丁失败：' + ap.error });
      await sh('git', ['-C', dev.dir, 'add', '-A']);
      const cm = await sh('git', ['-C', dev.dir, 'commit', '-m', 'test: 先补用例（TDD 第 1 步，人工已确认）', '--no-verify']);
      if (cm.code !== 0) return json(res, 200, { ok: false, error: '提交用例失败：' + (cm.err || cm.out).slice(0, 200) });
      dev.testsConfirmedAt = new Date().toISOString();
      dev.status = 'tests-confirmed';
      saveDev();
      return json(res, 200, { ok: true, commit: (cm.out || '').trim().split('\n')[0], state: devState() });
    }

    // ---- TDD 第 3 步：跑红（复核「用例确实在断言新行为」，不是空跑） ----
    if (p === '/api/dev/red' && req.method === 'POST') {
      if (!dev.testsConfirmedAt) return json(res, 400, { ok: false, error: '先确认用例（第 2 步）' });
      dev.status = 'red-running';
      const cmd = String((cfg.redCmd || cfg.testCmd || 'node tests/run-all.js --fast'));
      const parts = cmd.split(/\s+/);
      progStart('③跑红（预期有用例失败）');
      progEvent('line', '$ ' + cmd);
      const r = await sh(parts[0], parts.slice(1), { cwd: dev.dir, onLine: (l) => progEvent('line', l) });
      dev.redOut = (r.out + '\n' + r.err).trim().slice(-8000);
      progEvent('line', '跑红结束：退出码 ' + r.code + (r.code === 0 ? '（全部通过 —— 新用例可能没断言到新行为）' : '（符合预期）'));
      dev.status = 'red-ran';
      progDone();
      saveDev();
      // 红是**预期**：code!==0 说明新用例确实在失败；code===0 反而要提醒（可能用例没断到东西）
      return json(res, 200, { ok: true, expectFail: true, code: r.code, out: dev.redOut });
    }

    // ---- TDD 第 4 步：生成实现（只许动 app/，**不许动测试**） ----
    if (p === '/api/dev/impl' && req.method === 'POST') {
      const br = await bridgeReady();
      if (!br.ok) return json(res, 400, { ok: false, error: br.error });
      if (!dev.testsConfirmedAt) return json(res, 400, { ok: false, error: 'TDD 顺序：先补用例并确认，再生成实现' });
      const b = await readBody(req);
      const goal = String(b.goal || '').trim();
      if (!goal) return json(res, 400, { ok: false, error: '需求不能为空' });
      // TDD 回喂：跑绿失败后允许再生成一次实现（补丁基于当前工作区状态，覆盖上一份）
      const retryNote = (dev.status === 'green-failed' && dev.greenOut)
        ? ('\n\n【上一轮跑绿失败 —— 先看这些失败再改】\n' +
           dev.greenOut.split('\n').filter(l => /^\s+✗|失败项|结果：/.test(l)).slice(0, 12).join('\n') +
           '\n注意：新用例本身已通过，失败的是仓库守卫（例如 g3 禁止静默 catch，确需吞掉要写 /* silent-ok: 原因 */）。' +
           '只改实现侧，别动测试。\n')
        : '';
      dev.status = 'impl-drafting'; dev.error = '';
      try {
        const q = '你是「智鉴 Argus v2」的资深工程师，现在处于 **TDD 第二步：让刚提交的用例变绿**。\n' +
          '仓库就在你的工作目录里：先用 Read/Grep 看 git 最新提交里新加的测试（`git show --stat HEAD` + 读那些文件），' +
          '再读相关实现，然后**只输出一个 unified diff 补丁**（git diff 格式，能直接被 `git apply`；不要围栏、不要解释）。\n' +
          '硬约束：\n' +
          '【工作范围硬约束 —— 违反会被拒绝，也会让你超时】\n' +
          '· 只允许读：app/src/**、tests/**、app/test/**、docs/**；要看前端最多读 app/public/index.html，**不要读 app/public/app.js**（40 万字节）。\n' +
          '· 严禁读取或搜索：app/data/、dist/、.devwt/、node_modules/（app/data 里有 43MB 的产物 JSON，一读就卡死）。\n' +
          '· 最多读 6 个文件：先 Glob 看目录，再精读 1~2 个同类文件当模板。\n' +
          '· 不要运行任何命令（不跑测试、不 git、不 npm）。\n' +
          '· **绝不许改测试文件**（tests/、app/test/ 下的一律不许动）——改了会被拒绝；只能改实现让它符合用例。\n' +
          '· 不要动 data/、dist/、不要引入 npm 依赖、不要改 VERSION。\n' +
          '· 修根因，不要为了让断言过而写特例。\n' +
          '需求：\n' + goal + retryNote;
        progStart('④生成实现补丁');
        let raw = await askBridge(q, dev.dir, progEvent);
        dev.rawAnswer = String(raw || '').slice(0, 8000);
        let patch = extractPatch(raw);
        if (!patch) {
          dev.prog.lines.push('（没有识别到补丁，自动再要一次纯补丁）');
          raw = await askBridge(q + '\n\n【重要】你上一次只解释了原因、没有给补丁。现在**只输出 unified diff 补丁本身**：'
            + '以 `diff --git` 或 `--- a/` 开头，不要任何解释文字、不要 markdown 围栏。', dev.dir, progEvent);
          dev.rawAnswer = String(raw || '').slice(0, 8000);
          patch = extractPatch(raw);
        }
        if (!patch) throw new Error('agent 没有给出可识别的补丁（回答前 200 字：' + String(raw || '').slice(0, 200).replace(/\s+/g, ' ') + '）');
        const guard = guardPaths(patch, IMPL_PATH_RE, 'app/（不含 app/data、app/test）、docs/、scripts/');
        if (!guard.ok) throw new Error(guard.error);
        dev.implPatch = patch;
        const ap = await applyPatchText(patch, true);
        if (!ap.ok) throw new Error('实现补丁校验失败：' + ap.error);
        dev.status = 'impl-drafted';
        progDone();
      saveDev();
        return json(res, 200, { ok: true, patch, paths: guard.paths, state: devState() });
      } catch (e) {
        dev.status = 'error'; dev.error = e.message;
        if (dev.prog) dev.prog.lines.push('失败：' + String(e.message).slice(0, 140));
        progDone();
        return json(res, 200, { ok: false, error: e.message, state: devState() });
      }
    }

    // ---- TDD 第 5 步：应用实现并跑绿 ----
    if (p === '/api/dev/green' && req.method === 'POST') {
      if (!dev.implPatch) return json(res, 400, { ok: false, error: '还没有实现补丁' });
      const ap = await applyPatchText(dev.implPatch, false);
      if (!ap.ok) return json(res, 200, { ok: false, error: '应用实现补丁失败：' + ap.error });
      await sh('git', ['-C', dev.dir, 'add', '-A']);
      const cm = await sh('git', ['-C', dev.dir, 'commit', '-m', 'feat: 实现让用例变绿（TDD 第 2 步）', '--no-verify']);
      const cmd = String(cfg.testCmd || 'node tests/run-all.js --fast');
      const parts = cmd.split(/\s+/);
      progStart('⑤跑绿（应用实现补丁后跑测试）');
      progEvent('line', '$ ' + cmd);
      const r = await sh(parts[0], parts.slice(1), { cwd: dev.dir, onLine: (l) => progEvent('line', l) });
      dev.greenOut = (r.out + '\n' + r.err).trim().slice(-8000);
      progEvent('line', '跑绿结束：退出码 ' + r.code);
      dev.status = r.code === 0 ? 'green' : 'green-failed';
      progDone();
      saveDev();
      return json(res, 200, { ok: r.code === 0, code: r.code, commit: (cm.out || '').trim().split('\n')[0], out: dev.greenOut });
    }

    if (p === '/api/dev/test' && req.method === 'POST') {
      if (!dev.dir) return json(res, 400, { ok: false, error: '没有工作区' });
      dev.status = 'testing'; dev.testOut = '';
      const cmd = String(cfg.testCmd || 'node tests/run-all.js --fast');
      const parts = cmd.split(/\s+/);
      const r = await sh(parts[0], parts.slice(1), { cwd: path.join(dev.dir) });
      dev.testOut = (r.out + '\n' + r.err).trim().slice(-8000);
      dev.status = r.code === 0 ? 'tested' : 'testfailed';
      return json(res, 200, { ok: r.code === 0, code: r.code, out: dev.testOut });
    }
    if (p === '/api/dev/diff') {
      if (!dev.dir) return json(res, 400, { ok: false, error: '没有工作区' });
      const d = await sh('git', ['-C', dev.dir, 'diff', 'HEAD~1', '--stat']);
      const full = await sh('git', ['-C', dev.dir, 'diff', 'HEAD~1']);
      return json(res, 200, { ok: true, stat: d.out, diff: full.out.slice(0, 200000) });
    }
    if (p === '/api/dev/promote' && req.method === 'POST') {
      if (!dev.dir || !dev.branch) return json(res, 400, { ok: false, error: '没有工作区' });
      const dirty = await sh('git', ['-C', ROOT, 'status', '--porcelain']);
      if (dirty.out.trim()) return json(res, 200, { ok: false, error: '主线工作区有未提交改动，先处理干净再提升' });
      const m = await sh('git', ['-C', ROOT, 'merge', '--no-ff', dev.branch, '-m', 'dev: 合并 ' + dev.branch]);
      if (m.code !== 0) return json(res, 200, { ok: false, error: '合并失败：' + (m.err || m.out).slice(0, 300) });
      return json(res, 200, { ok: true, note: '已合并到当前分支，重启站点后生效', state: devState() });
    }
    if (p === '/api/dev/close' && req.method === 'POST') {
      const b = await readBody(req);
      return json(res, 200, await devClose(b.discard !== false));
    }

    return json(res, 404, { error: 'not found' });
  } catch (e) {
    return json(res, 500, { error: (e && e.message) || String(e) });
  }
});

function extractPatch(raw) {
  const s = String(raw || '');
  // 候选：所有围栏块 + 全文。模型有时把补丁整段缩进 2~4 空格（没加围栏），或围栏语言标成 text/plain。
  const blocks = [];
  const re = /```[a-zA-Z]*\s*([\s\S]*?)```/g;
  let m;
  while ((m = re.exec(s)) !== null) blocks.push(m[1]);
  blocks.push(s);
  const deindent = (text) => {
    const lines = text.split('\n');
    const ind = lines.filter(l => l.trim()).reduce((min, l) => {
      const n = (/^ */.exec(l) || [''])[0].length;
      return n < min ? n : min;
    }, 1e9);
    if (ind > 0 && ind < 1e9) return lines.map(l => l.slice(Math.min(ind, (/^ */.exec(l) || [''])[0].length))).join('\n');
    return text;
  };
  for (const b of blocks) {
    for (const body of [b, deindent(b)]) {
      const at = body.search(/^(diff --git |--- )/m);
      if (at < 0) continue;
      const out = body.slice(at).trim();
      // 必须包含 hunk 头或 +++ 行，否则不是可用补丁
      if (!/^\+\+\+ /m.test(out) && !/^@@ /m.test(out)) continue;
      return out + '\n';
    }
  }
  return '';
}
async function applyPatchText(patch, checkOnly) {
  if (!dev.dir || !patch) return { ok: false, error: '没有补丁' };
  const pf = path.join(dev.dir, '.argus-dev.patch');
  try { fs.writeFileSync(pf, patch, 'utf8'); } catch (e) { return { ok: false, error: '补丁写盘失败' }; }
  const args = ['-C', dev.dir, 'apply', checkOnly ? '--check' : ''].filter(Boolean).concat([pf]);
  const r = await sh('git', args);
  try { if (!checkOnly) fs.unlinkSync(pf); } catch (e) { /* silent-ok: 临时补丁文件删不掉不影响结果 */ }
  if (r.code !== 0) return { ok: false, error: (r.err || r.out).slice(0, 400) };
  return { ok: true };
}

function adoptExisting() {
  let pid = 0;
  try { pid = Number(fs.readFileSync(PID_FILE, 'utf8').trim()); } catch (e) { return; }
  if (!pid) return;
  try { process.kill(pid, 0); } catch (e) { return; }         // 不在了：什么都不做
  // 用 shim 顶替 ChildProcess：只需 pid / kill，够本服务管理「停止/重启」
  st.child = { pid, kill: (sig) => { try { process.kill(pid, sig); } catch (e2) { /* silent-ok: 已退出 */ } }, adopted: true };
  st.startedAt = Date.now();
  pushLine('=== 接管已在运行的站点 pid ' + pid + '（管理服务重启过；此前的 stdout 已丢失，之后的新输出继续记） ===');
}

const isLoopbackHost = (h) => /^(127\.0\.0\.1|localhost|::1)$/i.test(String(h || '').trim());

// 当前进程实际监听的地址（env 覆盖优先）。/api/state 会回传，页面据此显示「改配置后要重启」。
let MGR_HOST_NOW = '';
let MGR_PORT_NOW = 0;

const isPrivateV4 = (ip) => /^10\./.test(ip) || /^192\.168\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);

function lanIPv4() {
  const all = [];
  try {
    const nets = require('os').networkInterfaces();
    for (const name of Object.keys(nets)) {
      for (const a of nets[name] || []) {
        if (a && (a.family === 'IPv4' || a.family === 4) && !a.internal) all.push(a.address);
      }
    }
  } catch (e) { /* silent-ok: 拿不到网卡就只给回环地址，不影响监听本身 */ }
  // 内网地址优先（virtual 网卡 / VPN 常量地址经常也在列表里，排后面免得误导），最多列 3 个
  const priv = all.filter(isPrivateV4), other = all.filter(ip => !isPrivateV4(ip));
  return [...new Set([...priv, ...other])].slice(0, 3);
}

// 把「监听地址」翻成「浏览器能打开的地址」：0.0.0.0 / :: 本身不能访问，得换成具体网卡 IP。
// 这个函数只做展示（页面提示、启动成功回执），不参与绑定。
function listenUrls(host, port) {
  const h = String(host || '').trim();
  if (isLoopbackHost(h)) return ['http://127.0.0.1:' + port];
  if (h === '0.0.0.0' || h === '::') {
    const ips = lanIPv4();
    return ips.length ? ips.map(ip => 'http://' + ip + ':' + port) : ['http://127.0.0.1:' + port];
  }
  return ['http://' + h + ':' + port];
}
const displayAddr = (host, port) => listenUrls(host, port)[0].replace(/^http:\/\//, '');

function listen() {
  adoptExisting();
  loadDev();
  const port = Number(process.env.MGR_PORT) || Number(process.argv[2]) || cfg.managerPort;
  const host = process.env.MGR_HOST || cfg.managerHost;
  // 只监听回环：管理服务能启停站点、能往主线合并代码，不该默认暴露到局域网。
  // 要用 0.0.0.0 必须显式改配置（allowRemote），避免「顺手一改就裸奔」。
  if (!isLoopbackHost(host) && !cfg.allowRemote) {
    console.error('拒绝监听 ' + host + '：管理服务默认只允许回环地址（能启停站点、能合并代码）。');
    console.error('确实要对局域网开放，请在 ' + CFG_FILE + ' 里加 "allowRemote": true，并自己加一层反向代理鉴权。');
    console.error('（也可以先以回环启动，在管理页「管理服务监听」里勾选开放——同样需要 allowRemote。）');
    process.exit(2);
  }
  MGR_HOST_NOW = host;
  MGR_PORT_NOW = port;
  server.listen(port, host, () => {
    // 默认配置落盘：README 说「首次启动会生成 config.json」，用户要改 allowRemote 也得先有文件可改。
    // 已有配置则只补**缺失的字段**（v2.15.44 起补 allowRemote），绝不覆盖用户显式设过的值。
    try { ensureCfgDefaults(); }
    catch (e) { /* silent-ok: 配置写不了不影响启动（内存里有一份默认值），只是没法手改 allowRemote */ }
    console.log('智鉴 Argus 平台管理服务已启动：' + listenUrls(host, port).join('  |  '));
    if (!isLoopbackHost(host)) {
      console.log('  ⚠ 已对局域网开放（' + host + '）：登录走 HTTP 明文，请只在内网/VPN 内使用，');
      console.log('    或在前置反向代理上做 HTTPS + 额外鉴权。管理页能启停站点、能合并代码。');
    }
    console.log('  站点：' + listenUrls(cfg.appHost, cfg.appPort)[0] + ' · 版本 ' + cfg.version + ' · 数据 ' + cfg.dataDir);
    console.log('  日志（站点进程输出）：' + LOG_DIR);
    const owners = activeOwners();
    console.log('  登录：只允许所有者账号（读取 ' + usersFile() + '）· 当前所有者 ' + owners.length + ' 个');
    if (!owners.length) console.log('  ⚠ 还没有所有者：打开页面会引导你先启动站点创建所有者账号。');
    if (!gitReady()) console.log('  · 未检测到 .git：开发页（隔离分支/TDD）不可用，启动/日志/切版本照常。');
    console.log('  提示：管理页只管「拉起/切版本/日志/开发」，站点代码改坏了它照样能开。');
    // 启动时把过期的开发工作区清掉（只清没有 dev 记录的那些）
    try {
      if (fs.existsSync(DEV_DIR)) {
        for (const name of fs.readdirSync(DEV_DIR)) {
          const d = path.join(DEV_DIR, name);
          if (dev.dir && d === dev.dir) continue;
          console.log('  清理残留工作区：' + d);
        }
      }
    } catch (e) { /* silent-ok: 清理只是提示 */ }
  });
}
// ---------------- 自检（--selftest）：不联网、不起站点，只验路径守卫与补丁解析 ----------------
// 为什么要有：TDD 两道闸门（用例补丁只能动 tests/、实现补丁不许动 tests/）是这套流程的
// 安全底线，改一行正则就可能静默失效。这里用固定样本把它钉住，可随时 `node manager/manager.js --selftest`。
if (process.argv.includes('--selftest')) {
  const cases = [
    ['用例补丁只动 tests/ → 通过', 'diff --git a/tests/checks/x.js b/tests/checks/x.js\n--- a/tests/checks/x.js\n+++ b/tests/checks/x.js', TEST_PATH_RE, true],
    ['用例补丁动 app/ → 拒绝', 'diff --git a/app/public/app.js b/app/public/app.js\n--- a/app/public/app.js\n+++ b/app/public/app.js', TEST_PATH_RE, false],
    ['用例补丁动 app/test/ → 通过', '+++ b/app/test/ui_x.js', TEST_PATH_RE, true],
    ['实现补丁动 app/src → 通过', '+++ b/app/src/http/api.js', IMPL_PATH_RE, true],
    ['实现补丁动 app/public → 通过', '+++ b/app/public/app.js', IMPL_PATH_RE, true],
    ['实现补丁动 tests/ → 拒绝（禁止改测试让它变绿）', '+++ b/tests/checks/x.js', IMPL_PATH_RE, false],
    ['实现补丁动 app/test/ → 拒绝', '+++ b/app/test/ui_x.js', IMPL_PATH_RE, false],
    ['实现补丁动 app/data/ → 拒绝', '+++ b/app/data/settings.json', IMPL_PATH_RE, false],
    ['实现补丁动 data/ → 拒绝', '+++ b/data/reviews/x.json', IMPL_PATH_RE, false],
    ['实现补丁动 VERSION → 拒绝', '+++ b/VERSION', IMPL_PATH_RE, false]
  ];
  let bad = 0;
  for (const [name, patch, re, expectOk] of cases) {
    const r = guardPaths(patch, re, 'x');
    const ok = (!!r.ok) === expectOk;
    if (!ok) bad++;
    console.log((ok ? '  ✓ ' : '  ✗ ') + name + (ok ? '' : '（实际 ' + (r.ok ? '通过' : '拒绝: ' + r.error) + '）'));
  }
  // 补丁抽取
  const sample = '好的，补丁如下：\n```diff\n' + cases[0][1] + '\n```\n以上。';
  const ex = extractPatch(sample);
  const okEx = /^diff --git/.test(ex) && !/```/.test(ex);
  if (!okEx) bad++;
  console.log((okEx ? '  ✓ ' : '  ✗ ') + '从带围栏的回答里抽出纯补丁');

  // 进度采集（v2.15.33）：页面靠它显示「agent 走到哪一步」。这几条钉住「步数会涨、字数会累、
  // 日志不会爆、空进度不会炸」——这些错了进度面板就会显示错误信息，比没有更糟。
  const say = (ok, name) => { if (!ok) bad++; console.log((ok ? '  ✓ ' : '  ✗ ') + name); };
  const p0 = progEmpty();
  const p1 = progReduce(p0, 'step', 'Read app/src/http/api.js', '10:00:00', 1000);
  say(p1.steps === 1 && /Read app\/src/.test(p1.lines[0]) && p1.lastAt === 1000, 'step 事件：步数 +1、记一行、刷新 lastAt');
  const p2 = progReduce(p1, 'delta', 'x'.repeat(500), '10:00:01', 2000);
  say(p2.chars === 500 && p2.lines.length === 2 && /累计 500 字/.test(p2.lines[1]), 'delta 事件：累计字数并跨 400 字记一行');
  const p3 = progReduce(p2, 'delta', 'y'.repeat(100), '10:00:02', 3000);
  say(p3.chars === 600 && p3.lines.length === 2, 'delta 未跨 400 字：不刷日志（否则面板会被冲爆）');
  const fat = progEmpty(); fat.startedAt = 1; fat.lines = new Array(200).fill('old');
  const p4 = progReduce(fat, 'step', 'Grep', '10:00:03', 4000);
  say(p4.lines.length === PROG_LINE_MAX && /Grep/.test(p4.lines[p4.lines.length - 1]), '日志上限 ' + PROG_LINE_MAX + ' 行，保留最新');
  const p5 = progReduce(null, 'meta', { agent: 'claude' }, '10:00:04', 5000);
  say(/agent=claude/.test(p5.lines[0]), 'meta 事件：记下 agent 名字');
  const p6 = progReduce(null, 'step', 'x', '10:00:05', 6000);
  say(p6.startedAt === 6000, '空进度（首次事件）也能自己初始化');
  const p7 = progReduce(null, 'line', '✓ tests/checks/c4-report-export.js  108/108', '10:00:06', 7000);
  say(/c4-report-export/.test(p7.lines[0]), 'line 事件（跑红/跑绿的逐行输出）也能记');

  // 鉴权（v2.15.34）：会话签名 / 过期 / 篡改 / 只认 owner，以及口令校验与限流。
  // 这几条错了的后果是「管理页谁都能进」，比任何功能 bug 都严重。
  const s1 = signSession({ username: 'boss', displayName: '张三', role: 'owner' }, 10000);
  say(!!verifySession(s1.token, 10000), '会话：刚签发的 token 可通过');
  say(verifySession(s1.token, 10000 + SESSION_TTL_MS + 1) === null, '会话：超过 12 小时失效');
  say(verifySession(s1.token.slice(0, -1) + (s1.token.slice(-1) === 'A' ? 'B' : 'A'), 10000) === null, '会话：签名被改一个字符即拒绝');
  const sDevTok = signSession({ username: 'dev', role: 'developer' }, 10000);
  say(verifySession(sDevTok.token, 10000) === null, '会话：非 owner 的会话不认（管理页只给所有者）');
  say(verifySession('garbage', 10000) === null && verifySession('', 10000) === null, '会话：乱码/空 token 不炸也不通过');

  const os2 = require('os');
  const tmpData = fs.mkdtempSync(path.join(os2.tmpdir(), 'mgr-auth-'));
  const oldData = cfg.dataDir;
  cfg.dataDir = tmpData;
  say(checkLogin('boss', 'x', 'ip0').code === 'NEED_SETUP', '登录：本机没有所有者 → NEED_SETUP（引导去站点创建）');
  const salt = crypto.randomBytes(12).toString('hex');
  const pw = hashPassword('pw-123456', salt);
  fs.writeFileSync(path.join(tmpData, 'users.json'), JSON.stringify({
    users: [
      { username: 'boss', displayName: '张三', role: 'owner', salt, passHash: pw, disabled: false },
      { username: 'dev', displayName: '李四', role: 'developer', salt, passHash: pw, disabled: false },
      { username: 'gone', displayName: '停用', role: 'owner', salt, passHash: pw, disabled: true }
    ]
  }), 'utf8');
  say(checkLogin('boss', 'pw-123456', 'ip1').ok === true, '登录：所有者口令正确即通过');
  say(checkLogin('dev', 'pw-123456', 'ip2').ok === false, '登录：开发者口令正确也拒绝（只认所有者）');
  say(checkLogin('gone', 'pw-123456', 'ip3').ok === false, '登录：已停用的所有者拒绝');
  say(checkLogin('boss', 'wrong-pw', 'ip4').ok === false, '登录：口令错误拒绝');
  let locked = false;
  // 第 5 次失败时开始计时，第 6 次起才回 LOCKED（与站点 auth.js 同口径）
  for (let i = 0; i < 6; i++) { if (checkLogin('boss', 'bad', 'ip5').code === 'LOCKED') locked = true; }
  say(locked, '登录：同 IP+用户名 连错 5 次后锁定 10 分钟');
  cfg.dataDir = oldData;
  try { fs.rmSync(tmpData, { recursive: true, force: true }); } catch (e) { /* silent-ok: 临时目录清不掉不影响自检结论 */ }

  say(isLoopbackHost('127.0.0.1') && isLoopbackHost('localhost') && !isLoopbackHost('0.0.0.0') && !isLoopbackHost('192.168.1.5'),
    '监听地址：只认回环（0.0.0.0 / 局域网 IP 需要显式 allowRemote）');
  say(listenUrls('127.0.0.1', 8795).length === 1 && listenUrls('127.0.0.1', 8795)[0] === 'http://127.0.0.1:8795',
    '展示地址：回环 → http://127.0.0.1:<port>');
  const lanU = listenUrls('0.0.0.0', 8795);
  say(lanU.length >= 1 && !lanU.some(u => /0\.0\.0\.0/.test(u)),
    '展示地址：0.0.0.0 不会被当成可访问地址（换成具体网卡 IP，没有网卡时回落 127.0.0.1）');
  say(listenUrls('192.168.1.9', 8795)[0] === 'http://192.168.1.9:8795', '展示地址：明确 IP 原样使用');
  say(displayAddr('0.0.0.0', 8795).indexOf('http://') < 0, '展示地址去掉协议头（用于「已在 <addr> 启动」这类句子）');
  // 导入下拉的排序：字符串排序会把 2.9.9 排在 2.15.35 前面（实测下拉第一项就是最老的包）
  say(cmpVer('2.15.35', '2.9.9') > 0, '版本比较：2.15.35 > 2.9.9（数字段逐段比，不是字符串比）');
  say(cmpVer('2.15.35', '2.15.35') === 0 && cmpVer('1.0', '1.0.0') === 0, '版本比较：相等与补零等价');

  console.log(bad ? '\n自检失败：' + bad + ' 项' : '\n自检通过');
  process.exit(bad ? 1 : 0);
}

listen();
