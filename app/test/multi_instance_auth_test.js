// test/multi_instance_auth_test.js —— 同机多实例的登录态不应互相顶掉（v2.15.6）
//
// 用户报：同一台机器部署了 v2.14.3 与 v2.15.3 两个实例（不同端口），一个登录成功，另一个就要重新登录。
// 根因：浏览器 cookie **不区分端口**（RFC 6265 只按 host 隔离），两个实例都写同一个 crv_token，
// 谁后登录就覆盖谁；而会话是按实例（各自 data 目录）存在服务端的，于是另一个实例读到陌生 token → 401。
//
// 本用例：一个浏览器上下文（共享 cookie jar）同时访问两个实例 —— 正是用户的环境。
//   · A 注册/登录 → A 可用
//   · B 注册/登录 → B 可用，**A 仍然可用**（旧代码这里会 401）
//   · 两个实例的会话 cookie 名称不同（带端口）
//   · 升级兼容：手工只带旧名 crv_token 时，新实例仍然认（不强制老用户重新登录）
//
// 用法：NODE_PATH=<node_modules> node test/multi_instance_auth_test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

let chromium;
try {
  ({ chromium } = require('playwright-core'));
} catch (e) {
  console.error('缺少 playwright-core（' + e.message + '）\n提示：NODE_PATH=<node_modules 所在目录> node test/multi_instance_auth_test.js');
  process.exit(2);
}

const APP_SRC = path.join(__dirname, '..');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-multi-'));
const WANT_PORT = Number(process.env.PORT || 8851);
const EXE = process.env.CHROME_PATH || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';

const results = [];
const check = (n, c, extra) => { results.push(!!c); console.log((c ? '  ✓ ' : '  ✗ ') + n + (!c && extra ? ' —— ' + extra : '')); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function prepInstance(tag, port) {
  const dir = path.join(WORK, tag);
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('rsync', ['-a', '--exclude', 'data', APP_SRC + '/', dir + '/'], { stdio: 'pipe' });
  // 登录模式 + 允许注册（首个注册者成为 owner）
  fs.writeFileSync(path.join(dir, 'config.yaml'), 'title: MULTI ' + tag + '\nauth:\n  enabled: true\n  allowSignup: true\n', 'utf8');
  return dir;
}

const instances = [];
async function startInstance(tag, port) {
  const dir = prepInstance(tag, port);
  const child = spawn(process.execPath, ['server.js', String(port)], {
    cwd: dir, env: Object.assign({}, process.env, { CRV_CONFIG: path.join(dir, 'config.yaml') }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  child.stdout.on('data', d => { log += String(d); });
  child.stderr.on('data', d => { log += String(d); });
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch('http://127.0.0.1:' + port + '/api/version');
      const j = await r.json();
      if (j && j.pid === child.pid) { instances.push({ child, port, dir }); return; }
    } catch (e) { /* 还没起 */ }
    await sleep(200);
  }
  throw new Error(tag + ' 没起来：\n' + log.slice(-600));
}

(async () => {
  let browser = null;
  const t0 = Date.now();
  try {
    console.log('同机多实例登录态隔离（v2.15.6）');
    // 探两个空闲端口
    const ports = [];
    for (let p = WANT_PORT; p < WANT_PORT + 20 && ports.length < 2; p++) {
      try { await fetch('http://127.0.0.1:' + p + '/api/version'); } catch (e) { ports.push(p); }
    }
    if (ports.length < 2) throw new Error('找不到两个空闲端口，请用 PORT=<起始端口> 指定');
    const [PA, PB] = ports;
    await startInstance('A', PA);
    await startInstance('B', PB);
    const A = 'http://127.0.0.1:' + PA;
    const B = 'http://127.0.0.1:' + PB;
    console.log('  · 实例 A :' + PA + ' / 实例 B :' + PB);

    browser = await chromium.launch({ headless: true, executablePath: EXE });
    const ctx = await browser.newContext();       // 同一个 context = 共享 cookie jar（用户就是这样）
    const req = ctx.request;

    const post = async (base, pathname, body) => {
      const r = await req.post(base + pathname, { data: body, failOnStatusCode: false });
      let json = null; try { json = await r.json(); } catch (e) { json = null; }
      return { status: r.status(), json };
    };
    const me = async base => {
      const r = await req.get(base + '/api/auth/me', { failOnStatusCode: false });
      let json = null; try { json = await r.json(); } catch (e) { json = null; }
      return { status: r.status(), user: (json && json.user) || null };
    };

    // 1) A 注册 owner
    const regA = await post(A, '/api/auth/register', { username: 'owner_a', password: 'Passw0rd!a' });
    check('实例 A 注册成功（首个账号 = owner）', regA.status === 200 && regA.json && regA.json.ok, JSON.stringify(regA).slice(0, 200));
    const meA1 = await me(A);
    check('实例 A 已登录（/api/auth/me 有 user）', !!(meA1.user && meA1.user.username === 'owner_a'), JSON.stringify(meA1));

    // 2) B 注册 owner —— 旧代码在这里会把 A 的 cookie 覆盖掉
    const regB = await post(B, '/api/auth/register', { username: 'owner_b', password: 'Passw0rd!b' });
    check('实例 B 注册成功', regB.status === 200 && regB.json && regB.json.ok, JSON.stringify(regB).slice(0, 200));
    const meB = await me(B);
    check('实例 B 已登录', !!(meB.user && meB.user.username === 'owner_b'), JSON.stringify(meB));

    // 3) 关键断言：B 登录后 A 仍然可用
    const meA2 = await me(A);
    check('B 登录之后，实例 A 的登录态**没有被顶掉**（这就是用户报的问题）',
      !!(meA2.user && meA2.user.username === 'owner_a'), JSON.stringify(meA2));

    // 4) 两个实例的 cookie 名不同（都带端口）
    const cookies = await ctx.cookies();
    const names = cookies.map(c => c.name).filter(n => /^crv_token/.test(n));
    check('两个实例各写各的会话 cookie（名称带端口，互不覆盖）',
      names.includes('crv_token_' + PA) && names.includes('crv_token_' + PB), JSON.stringify(names));

    // 5) 来回切换几次都还在线
    for (let i = 0; i < 3; i++) { await me(A); await me(B); }
    const meA3 = await me(A);
    const meB3 = await me(B);
    check('来回访问 3 轮后，两边都还在线',
      !!(meA3.user && meB3.user), JSON.stringify({ a: meA3.user && meA3.user.username, b: meB3.user && meB3.user.username }));

    // 6) 升级兼容：老 cookie 名（crv_token）仍然认
    const tokenA = (regA.json && regA.json.token) || '';
    const legacy = await req.get(A + '/api/auth/me', {
      headers: { Cookie: 'crv_token=' + tokenA }, failOnStatusCode: false
    });
    const legacyJson = await legacy.json().catch(() => null);
    check('升级兼容：只带旧名 crv_token 时仍然认（老用户不必被迫重新登录）',
      !!(legacyJson && legacyJson.user && legacyJson.user.username === 'owner_a'), JSON.stringify(legacyJson && legacyJson.user));

    // 7) 登出只清自己那个实例的 cookie
    await post(B, '/api/auth/logout', {});
    const meB4 = await me(B);
    const meA4 = await me(A);
    check('在 B 登出后 B 掉线', !meB4.user, JSON.stringify(meB4.user));
    check('在 B 登出不影响 A', !!(meA4.user && meA4.user.username === 'owner_a'), JSON.stringify(meA4.user));
  } catch (e) {
    console.error('异常：', e.message);
    results.push(false);
  } finally {
    try { if (browser) await browser.close(); } catch (e) { /* 忽略 */ }
    for (const it of instances) { try { it.child.kill('SIGKILL'); } catch (e) { /* 忽略 */ } }
    try { fs.rmSync(WORK, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }
  const fail = results.filter(x => !x).length;
  console.log('\n结果：' + (results.length - fail) + ' 通过，' + fail + ' 失败（' + ((Date.now() - t0) / 1000).toFixed(1) + 's）');
  process.exit(fail ? 1 : 0);
})();
