// tests/checks/c21-manager-auth.js —— 管理平台鉴权：只认站点所有者 + 默认拒绝（MGR-02）
//
// 为什么单开一组：管理服务能启停站点、能往主线合并代码。v2.15.34 之前它**完全没有身份校验**，
// 边界只有「监听 127.0.0.1」，本机任何进程/浏览器都能调 /api/start、/api/dev/promote。
// 这组用例真起一个管理实例（MGR_CFG 指向临时配置，端口随机），从 HTTP 层钉住：
//
//   1. 默认拒绝：未登录时 / 是 302 → /login，所有 /api/* 一律 401（含 /api/start、/api/dev/promote）；
//   2. 首次引导：本机没有所有者时登录返回 409 NEED_SETUP，且只开放「拉起站点」一个动作；
//   3. 只认所有者：开发者口令正确也 401（不是 403 —— 不暴露「这个账号存在」）；
//   4. 会话：HttpOnly cookie、篡改即失效、登出后失效、刷新（再请求）仍有效；
//   5. 非回环监听必须显式 allowRemote，否则直接拒绝启动。
//
// 不碰本机真实配置：config 与 session.key 都落在临时目录（MGR_CFG 的兄弟路径）。
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const H = require('../lib/harness');
const { ROOT, NODE, createRunner } = H;

const R = createRunner('管理平台鉴权（MGR-02 只认所有者 / 默认拒绝）');
R.begin();

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const hashPassword = (pw, salt) => crypto.scryptSync(String(pw), salt, 32).toString('hex');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = require('net').createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

// 极简 HTTP：要自己控制 cookie 与状态码（harness 的 httpJsonAs 是给站点用的）
function req(port, method, p, opts) {
  const o = opts || {};
  const body = o.body === undefined ? null : JSON.stringify(o.body);
  const headers = Object.assign({}, o.headers || {});
  if (body) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(body); }
  return new Promise((resolve, reject) => {
    const r = require('http').request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      let buf = '';
      res.on('data', d => { buf += d; });
      res.on('end', () => {
        let json = null;
        try { json = buf ? JSON.parse(buf) : null; } catch (e) { json = null; }
        resolve({ status: res.statusCode, headers: res.headers, text: buf, json });
      });
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

async function waitUp(port, ms) {
  const until = Date.now() + (ms || 8000);
  while (Date.now() < until) {
    try { const r = await req(port, 'GET', '/api/mgr/status'); if (r.status === 200) return true; }
    catch (e) { /* 还没起来 */ }
    await sleep(120);
  }
  return false;
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-mgr-auth-'));
  const cfgFile = path.join(tmp, 'config.json');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const port = await freePort();
  fs.writeFileSync(cfgFile, JSON.stringify({
    managerHost: '127.0.0.1', managerPort: port,
    appHost: '127.0.0.1', appPort: await freePort(),
    dataDir, version: 'source', bridgeUrl: 'http://127.0.0.1:1',   // 桥接指向不存在的端口：本组不测 agent
    testCmd: 'node tests/run-all.js --fast', autoRestart: false
  }, null, 2), 'utf8');

  let child = null;
  const store = {};   // 会话 cookie
  const login = (username, password) => req(port, 'POST', '/api/mgr/login', { body: { username, password } });
  const cookieOf = (res) => {
    const sc = res.headers['set-cookie'];
    const raw = Array.isArray(sc) ? sc[0] : sc;
    const m = raw && /^argus_mgr=([^;]*)/.exec(raw);
    return m ? m[1] : '';
  };
  const withCookie = (token) => ({ Cookie: 'argus_mgr=' + token });

  try {
    // ---------- 启动管理实例（临时配置） ----------
    child = require('child_process').spawn(NODE, [path.join(ROOT, 'manager', 'manager.js')], {
      cwd: ROOT, env: Object.assign({}, process.env, { MGR_CFG: cfgFile, MGR_PORT: String(port) }), stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    const up = await waitUp(port);
    await R.checkAsync('MGR-02 管理实例可用（MGR_CFG 覆盖配置，不碰本机真实配置）', up, out.slice(-400));
    if (!up) throw new Error('管理实例没起来：' + out.slice(-400));

    // ---------- 1. 默认拒绝 ----------
    const home = await req(port, 'GET', '/');
    await R.checkAsync('MGR-02 未登录访问首页 → 302 到 /login', home.status === 302 && /\/login/.test(String(home.headers.location)), home.status + ' → ' + home.headers.location);
    const loginPage = await req(port, 'GET', '/login');
    await R.checkAsync('MGR-02 登录页可访问（200，且带表单）', loginPage.status === 200 && /id="btnLogin"/.test(loginPage.text), loginPage.status);

    for (const [name, method, p] of [
      ['/api/state', 'GET', '/api/state'],
      ['/api/start（启动站点）', 'POST', '/api/start'],
      ['/api/dev/promote（合并到主线）', 'POST', '/api/dev/promote'],
      ['/api/logs/app（后台日志）', 'GET', '/api/logs/app']
    ]) {
      const r = await req(port, method, p, { body: method === 'POST' ? {} : undefined });
      await R.checkAsync('MGR-02 未登录调用 ' + name + ' → 401 且标 needLogin',
        r.status === 401 && r.json && r.json.needLogin === true, r.status + ' ' + r.text.slice(0, 120));
    }

    // ---------- 2. 首次引导 ----------
    const boot = await req(port, 'POST', '/api/mgr/boot', { body: {} });
    await R.checkAsync('MGR-02 没有所有者时，登录页的「拉起站点」是可用入口（不是 401）',
      boot.status !== 401, boot.status + ' ' + boot.text.slice(0, 160));
    const st0 = await req(port, 'GET', '/api/mgr/status');
    await R.checkAsync('MGR-02 状态接口公开但只说「没登录/没账号」，不泄露其他信息',
      st0.status === 200 && st0.json && st0.json.authenticated === false && st0.json.needSetup === true && !('cfg' in st0.json),
      JSON.stringify(st0.json));
    const noOwner = await login('boss', 'whatever');
    await R.checkAsync('MGR-02 没有所有者时登录 → 409 NEED_SETUP（引导去站点创建）',
      noOwner.status === 409 && noOwner.json && noOwner.json.code === 'NEED_SETUP', noOwner.status + ' ' + noOwner.text);

    // ---------- 3. 只认所有者 ----------
    const salt = crypto.randomBytes(12).toString('hex');
    const pw = hashPassword('pw-123456', salt);
    fs.writeFileSync(path.join(dataDir, 'users.json'), JSON.stringify({
      users: [
        { id: 'u1', username: 'boss', displayName: '所有人', role: 'owner', salt, passHash: pw, disabled: false },
        { id: 'u2', username: 'dev', displayName: '开发者', role: 'developer', salt, passHash: pw, disabled: false },
        { id: 'u3', username: 'admin2', displayName: '管理员', role: 'admin', salt, passHash: pw, disabled: false },
        { id: 'u4', username: 'gone', displayName: '停用', role: 'owner', salt, passHash: pw, disabled: true }
      ]
    }, null, 2), 'utf8');

    const wrongPw = await login('boss', 'wrong-pw');
    await R.checkAsync('MGR-02 所有者密码错误 → 401', wrongPw.status === 401 && !cookieOf(wrongPw), wrongPw.status);
    for (const [name, user] of [['开发者', 'dev'], ['管理员', 'admin2'], ['已停用的所有者', 'gone']]) {
      const r = await login(user, 'pw-123456');
      await R.checkAsync('MGR-02 ' + name + '（口令正确）也进不来 → 401 且不下发 cookie',
        r.status === 401 && !cookieOf(r), r.status + ' ' + r.text.slice(0, 120));
    }

    const ok = await login('boss', 'pw-123456');
    const token = cookieOf(ok);
    const sc = String((ok.headers['set-cookie'] || [''])[0] || '');
    await R.checkAsync('MGR-02 所有者登录成功并下发 HttpOnly + SameSite=Strict 的 cookie',
      ok.status === 200 && !!token && /HttpOnly/i.test(sc) && /SameSite=Strict/i.test(sc), sc.slice(0, 160));

    // ---------- 4. 会话有效性 ----------
    const st1 = await req(port, 'GET', '/api/state', { headers: withCookie(token) });
    await R.checkAsync('MGR-02 带 cookie 访问 /api/state → 200，且回传当前所有者',
      st1.status === 200 && st1.json && st1.json.user && st1.json.user.username === 'boss', st1.status + ' ' + st1.text.slice(0, 160));
    await R.checkAsync('MGR-02 /api/state 暴露 env.git（发布包内没有 .git，页面据此禁用开发页）',
      st1.json && st1.json.env && typeof st1.json.env.git === 'boolean', JSON.stringify(st1.json && st1.json.env));

    const tampered = await req(port, 'GET', '/api/state', { headers: withCookie(token.slice(0, -1) + (token.slice(-1) === 'A' ? 'B' : 'A')) });
    await R.checkAsync('MGR-02 篡改签名的 cookie → 401（签名校验生效）', tampered.status === 401, tampered.status);

    const forged = await req(port, 'GET', '/api/state', {
      headers: withCookie(Buffer.from(JSON.stringify({ u: 'x', r: 'owner', jti: 'z', exp: Date.now() + 1e7 })).toString('base64url') + '.AAAA')
    });
    await R.checkAsync('MGR-02 伪造 payload（自签 owner）→ 401（没有密钥签不出签名）', forged.status === 401, forged.status);

    const again = await req(port, 'GET', '/api/state', { headers: withCookie(token) });
    await R.checkAsync('MGR-02 同一会话可重复使用（刷新页面不用重新登录）', again.status === 200, again.status);

    const lo = await req(port, 'POST', '/api/mgr/logout', { headers: withCookie(token), body: {} });
    const afterOut = await req(port, 'GET', '/api/state', { headers: withCookie(token) });
    await R.checkAsync('MGR-02 登出后同一 cookie 立刻失效 → 401', lo.status === 200 && afterOut.status === 401, lo.status + '/' + afterOut.status);

    // ---------- 5. 非回环监听必须有显式开关 ----------
    const { execFileSync } = require('child_process');
    let guardCode = 0, guardOut = '';
    try {
      execFileSync(NODE, [path.join(ROOT, 'manager', 'manager.js')], {
        cwd: ROOT, timeout: 8000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        env: Object.assign({}, process.env, { MGR_CFG: cfgFile, MGR_PORT: String(await freePort()), MGR_HOST: '0.0.0.0' })
      });
    } catch (e) {
      guardCode = e.status == null ? 1 : e.status;
      guardOut = String(e.stdout || '') + String(e.stderr || '');
    }
    await R.checkAsync('MGR-02 监听 0.0.0.0 且未设 allowRemote → 直接拒绝启动（退出码 2）',
      guardCode === 2 && /allowRemote/.test(guardOut), guardCode + ' ' + guardOut.slice(-200));

    // ---------- 6. 首次启动落盘默认配置 ----------
    // 用户要改 allowRemote 得先有文件可改；README 也写了「首次启动会生成 config.json」。
    const cfg2 = path.join(tmp, 'fresh', 'config.json');
    fs.mkdirSync(path.dirname(cfg2), { recursive: true });
    const port2 = await freePort();
    const child2 = require('child_process').spawn(NODE, [path.join(ROOT, 'manager', 'manager.js')], {
      cwd: ROOT, env: Object.assign({}, process.env, { MGR_CFG: cfg2, MGR_PORT: String(port2) }), stdio: ['ignore', 'pipe', 'pipe']
    });
    const up2 = await waitUp(port2);
    let wroteCfg = false, cfgHost = '';
    try {
      const o = JSON.parse(fs.readFileSync(cfg2, 'utf8'));
      wroteCfg = true; cfgHost = String(o.managerHost || '');
    } catch (e) { /* 没写出来 */ }
    try { child2.kill('SIGKILL'); } catch (e) { /* 忽略 */ }
    await R.checkAsync('MGR-02 首次启动生成 config.json，且默认只监听回环',
      up2 && wroteCfg && cfgHost === '127.0.0.1', 'up=' + up2 + ' wrote=' + wroteCfg + ' host=' + cfgHost);
  } catch (e) {
    const where = String((e && e.stack) || '').split('\n').slice(0, 3).join(' ⏎ ');
    await R.checkAsync('用例未抛异常', false, ((e && e.message) || String(e)) + ' @ ' + where);
  } finally {
    if (child) { try { child.kill('SIGKILL'); } catch (e) { /* 忽略 */ } }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }

  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
