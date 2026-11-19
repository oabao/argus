// test/ui_auth.js —— 浏览器级验证：登录 / 注册全流程（首次引导 → 注册 → 会话 → 退出 → 错密码 → 登录）
// 用法：BASE=http://127.0.0.1:8820 node test/ui_auth.js
// 前置：一个「登录开启 + 尚无任何账号」的隔离实例（auth.enabled 默认 true；站点目录已初始化）。
//       测完该实例就有了账号，重跑要先清掉它的 data 目录（或换个端口重开）。
// 依赖：playwright-core + 本地 chromium（与 test/ui_intent_warn.js 同一套，不纳入 run_tests）。
'use strict';
const { chromium } = require('playwright-core');

const BASE = process.env.BASE || 'http://127.0.0.1:8820/';
const EXE = process.env.CHROME_PATH || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';
const U = process.env.AUTH_USER || 'owner_ui';
const P = process.env.AUTH_PASS || 'ui-pass-1234';

const results = [];
const check = (n, c, extra) => { results.push(!!c); console.log((c ? '  ✓ ' : '  ✗ ') + n + (!c && extra ? ' —— ' + extra : '')); };

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: EXE });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', e => errs.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !/status of 40[0-9]/.test(m.text())) errs.push('console: ' + m.text()); });
  const visible = sel => page.isVisible(sel);
  const text = sel => page.textContent(sel);

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(900);

  // 1) 首次引导：第一个账号 = 所有者
  check('首次打开弹登录/注册窗', await visible('#loginMask'));
  check('提示这是第一个账号（将成为所有者）', await visible('#loginSetupTip'));
  check('标题为创建账号', /创建/.test(await text('#loginTitle')), await text('#loginTitle'));
  check('「创建账号」可见、「登录」隐藏', (await visible('#btnRegGo')) && !(await visible('#btnLoginGo')));
  check('注册时显示「显示名」输入', await visible('#loginRegFields'));

  // 2) 弱口令被拒（可读提示，不静默）
  await page.fill('#loginUser', U);
  await page.fill('#loginPass', '123');
  await page.click('#btnRegGo');
  await page.waitForTimeout(400);
  const weakMsg = (await text('#loginMsg')).trim();
  check('弱口令被拒绝并提示', /6|密码/.test(weakMsg) && (await visible('#loginMask')), weakMsg);

  // 3) 正常注册 → 自动登录
  await page.fill('#loginPass', P);
  await page.fill('#loginDisplayName', '界面所有者');
  await page.click('#btnRegGo');
  await page.waitForTimeout(900);
  check('注册成功后登录窗关闭', !(await visible('#loginMask')));
  check('顶栏显示当前用户 + 「退出」', (await visible('#userChip')) && (await visible('#btnLogout')));
  const me = await page.evaluate(() => fetch('/api/auth/me', { credentials: 'same-origin' }).then(r => r.json()));
  check('会话生效且角色为 owner', me && me.user && me.user.role === 'owner', JSON.stringify(me && me.user));
  check('显示名生效', me && me.user && me.user.displayName === '界面所有者', me && me.user && me.user.displayName);

  // 4) 刷新保持登录
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(800);
  check('刷新后仍是登录态', !(await visible('#loginMask')) && await visible('#userChip'));

  // 5) 退出：会话与注册开关都回到该有的状态
  await page.click('#btnLogout');
  await page.waitForTimeout(800);
  const cfg = await page.evaluate(() => fetch('/api/auth/config').then(r => r.json()));
  check('退出后顶栏不再显示用户', !(await visible('#userChip')));
  check('退出后会话探针返回 user:null', await page.evaluate(() => fetch('/api/auth/me').then(r => r.json()).then(j => j.user === null)));
  check('退出后受保护接口回到 401', await page.evaluate(() => fetch('/api/settings').then(r => r.status === 401)));
  check('已有账号后自助注册默认关闭', cfg.allowSignup === false && cfg.needSetup === false, JSON.stringify(cfg));

  // 6) 错密码 → 可读错误且不登录
  await page.evaluate(() => document.getElementById('loginMask').classList.remove('hidden'));
  await page.waitForTimeout(200);
  check('有账号后「登录」出现、注册按钮隐藏', (await visible('#btnLoginGo')) && !(await visible('#btnRegGo')));
  await page.fill('#loginUser', U);
  await page.fill('#loginPass', 'wrong-pass');
  await page.click('#btnLoginGo');
  await page.waitForTimeout(700);
  check('错密码给出可读错误且不登录', /用户名或密码|错误/.test(await text('#loginMsg')) && await visible('#loginMask'), (await text('#loginMsg')).trim());

  // 7) 正确密码 → 登录成功
  await page.fill('#loginPass', P);
  await page.click('#btnLoginGo');
  await page.waitForTimeout(900);
  check('正确密码登录成功', !(await visible('#loginMask')) && await visible('#userChip'));

  // 8) 会话 Cookie 属性
  const cookies = await ctx.cookies();
  const sess = cookies.find(c => /sess|sid|token/i.test(c.name));
  check('会话 Cookie 为 HttpOnly', !!sess && sess.httpOnly, sess ? sess.name : 'no cookie');
  check('会话 Cookie SameSite=Lax/Strict', !!sess && /Lax|Strict/i.test(sess.sameSite || ''), sess && sess.sameSite);

  check('无前端脚本错误', errs.length === 0, errs.slice(0, 3).join(' | '));
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });

  await browser.close();
  const fail = results.filter(x => !x).length;
  console.log('\n结果：' + (results.length - fail) + ' 通过，' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', e); process.exit(2); });
