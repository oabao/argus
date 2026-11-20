// tests/ui/u6-signup.js —— 登录 / 注册 / 角色入口可见性（浏览器级，自建隔离实例）
//
// 为什么另写一份：原来的 app/test/ui_auth.js 依赖外部已跑实例（BASE 环境变量），
// 因此被放进了 run-all 的 MANUAL 名单 —— 发版时从来不跑，「登录注册」等于没验收。
// 这里用 harness.startInstance() 自建干净实例（无账号状态），并补上第 9 节：
// **同一套界面在不同角色下的入口可见性**（这是权限的 UI 面，接口 403 测不到它）。
//
// 跑法：NODE_PATH=/Users/zmb/.workbuddy/binaries/node/workspace/node_modules \
//        /Users/zmb/.workbuddy/binaries/node/versions/22.22.2-6/bin/node tests/ui/u6-signup.js
'use strict';
const { chromium } = require('playwright-core');
const { createRunner, startInstance } = require('../lib/harness');

const EXE = process.env.CHROME_PATH
  || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';
const R = createRunner('登录注册与角色入口（u6）');

(async () => {
  R.begin();
  // register:false —— 保持「尚无任何账号」，才能测首次引导
  const inst = await startInstance({ register: false });
  const browser = await chromium.launch({ headless: true, executablePath: EXE });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', e => errs.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !/status of 40[0-9]/.test(m.text())) errs.push('console: ' + m.text()); });

  const vis = async (sel) => { try { return await page.isVisible(sel); } catch (e) { return false; } };
  const txt = async (sel) => { try { return (await page.textContent(sel) || '').trim(); } catch (e) { return ''; } };
  // 等某个遮罩真正显示出来（前端 initAuth 是串行请求，固定 sleep 会偶发抢跑）
  const waitShown = async (sel, ms) => {
    try { await page.waitForFunction((s) => {
      const e = document.querySelector(s);
      return !!e && !e.classList.contains('hidden') && getComputedStyle(e).display !== 'none';
    }, sel, { timeout: ms || 6000 }); return true; } catch (e) { return false; }
  };
  const waitHidden = async (sel, ms) => {
    try { await page.waitForFunction((s) => {
      const e = document.querySelector(s);
      return !e || e.classList.contains('hidden') || getComputedStyle(e).display === 'none';
    }, sel, { timeout: ms || 6000 }); return true; } catch (e) { return false; }
  };
  const apiIn = (p, body) => page.evaluate(async ([p, body]) => {
    const r = await fetch(p, body === null ? { credentials: 'same-origin' }
      : { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    let j = null; try { j = await r.json(); } catch (e) { j = null; }
    return { status: r.status, json: j };
  }, [p, body === undefined ? null : body]);

  const OWNER = { u: 'ui_owner', p: 'owner-pass-1234', dn: '界面所有者' };
  const USERS = [
    { u: 'ui_viewer', p: 'viewer-pass-1234', role: 'viewer', dn: '只读甲' },
    { u: 'ui_dev', p: 'dev-pass-1234', role: 'developer', dn: '开发乙' },
    { u: 'ui_rev', p: 'rev-pass-1234', role: 'reviewer', dn: '评审丙' },
    { u: 'ui_admin', p: 'admin-pass-1234', role: 'admin', dn: '管理丁' }
  ];

  try {
    await page.goto(inst.url, { waitUntil: 'domcontentloaded' });
    await waitShown('#loginMask');

    // ---- 1. 首次引导：第一个账号 = 所有者 ----
    await R.checkAsync('首次打开弹出登录/注册窗', await vis('#loginMask'));
    await R.checkAsync('提示这是第一个账号（将成为所有者）', await vis('#loginSetupTip'));
    await R.checkAsync('标题为「创建账号」', /创建/.test(await txt('#loginTitle')), await txt('#loginTitle'));
    await R.checkAsync('只显示「创建账号」，不显示「登录」', (await vis('#btnRegGo')) && !(await vis('#btnLoginGo')));
    await R.checkAsync('注册时显示「显示名」输入', await vis('#loginRegFields'));

    // ---- 2. 弱口令被拒（可读提示，不静默） ----
    await page.fill('#loginUser', OWNER.u);
    await page.fill('#loginPass', '123');
    await page.click('#btnRegGo');
    await page.waitForTimeout(400);
    const weak = await txt('#loginMsg');
    await R.checkAsync('弱口令被拒绝且给出可读提示（窗不关）', /6|密码/.test(weak) && await vis('#loginMask'), weak);

    // ---- 3. 正常注册 → 自动登录 ----
    await page.fill('#loginPass', OWNER.p);
    await page.fill('#loginDisplayName', OWNER.dn);
    await page.click('#btnRegGo');
    await waitHidden('#loginMask', 8000);
    await R.checkAsync('注册成功后登录窗关闭', !(await vis('#loginMask')));
    await waitShown('#userChip', 6000);
    await R.checkAsync('顶栏显示当前用户与「退出」', (await vis('#userChip')) && (await vis('#btnLogout')));
    const me = await apiIn('/api/auth/me');
    await R.checkAsync('会话生效且角色为 owner', me.json && me.json.user && me.json.user.role === 'owner', JSON.stringify(me.json && me.json.user));
    await R.checkAsync('显示名生效', me.json && me.json.user && me.json.user.displayName === OWNER.dn, me.json && me.json.user && me.json.user.displayName);

    // ---- 4. 刷新保持 ----
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(800);
    await R.checkAsync('刷新后仍是登录态', !(await vis('#loginMask')) && await vis('#userChip'));

    // ---- 5. 退出 ----
    await page.click('#btnLogout');
    await page.waitForTimeout(800);
    const cfg = await apiIn('/api/auth/config');
    await R.checkAsync('退出后顶栏不再显示用户', !(await vis('#userChip')));
    await R.checkAsync('退出后会话探针返回 user:null', (await apiIn('/api/auth/me')).json.user === null);
    await R.checkAsync('退出后受保护接口回到 401', (await apiIn('/api/settings')).status === 401);
    await R.checkAsync('已有账号后自助注册关闭（needSetup/allowSignup 双关）',
      cfg.json && cfg.json.allowSignup === false && cfg.json.needSetup === false, JSON.stringify(cfg.json));

    // ---- 6. 错密码 ----
    await page.evaluate(() => document.getElementById('loginMask').classList.remove('hidden'));
    await page.waitForTimeout(200);
    await R.checkAsync('有账号后「登录」出现、注册按钮隐藏', (await vis('#btnLoginGo')) && !(await vis('#btnRegGo')));
    await page.fill('#loginUser', OWNER.u);
    await page.fill('#loginPass', 'wrong-pass');
    await page.click('#btnLoginGo');
    await page.waitForTimeout(700);
    const bad = await txt('#loginMsg');
    await R.checkAsync('错密码给出可读错误且不登录', /用户名或密码|错误/.test(bad) && await vis('#loginMask'), bad);

    // ---- 7. 正确密码 ----
    await page.fill('#loginPass', OWNER.p);
    await page.click('#btnLoginGo');
    await waitHidden('#loginMask', 8000);
    await waitShown('#userChip', 6000);
    await R.checkAsync('正确密码登录成功', !(await vis('#loginMask')) && await vis('#userChip'));

    // ---- 8. Cookie 安全属性 ----
    const cookies = await ctx.cookies();
    const sess = cookies.find(c => /sess|sid|token/i.test(c.name));
    await R.checkAsync('会话 Cookie 为 HttpOnly', !!sess && sess.httpOnly === true, sess ? sess.name : 'no cookie');
    await R.checkAsync('会话 Cookie 为 SameSite=Lax/Strict', !!sess && /Lax|Strict/i.test(sess.sameSite || ''), sess && sess.sameSite);

    // ---- 9. 角色入口可见性矩阵（本文件的重点） ----
    // 先由 owner 把四个角色建出来
    const created = [];
    for (const x of USERS) {
      const r = await apiIn('/api/users/create', { username: x.u, password: x.p, role: x.role, displayName: x.dn });
      created.push({ ...x, status: r.status, err: r.json && r.json.error });
    }
    await R.checkAsync('owner 能创建 viewer/developer/reviewer/admin 四个账号',
      created.every(x => x.status === 200), JSON.stringify(created.map(x => x.u + ':' + x.status + (x.err ? '/' + x.err : ''))));

    const loginAs = async (u, p) => {
      // 清 cookie 比「先 POST logout 再导航」稳：后者会和导航抢执行上下文
      await ctx.clearCookies();
      await page.goto(inst.url, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(600);
      if (!(await vis('#loginMask'))) await page.evaluate(() => document.getElementById('loginMask').classList.remove('hidden'));
      await page.fill('#loginUser', u);
      await page.fill('#loginPass', p);
      await page.click('#btnLoginGo');
      await waitHidden('#loginMask', 8000);
      await page.waitForTimeout(400);   // 等 initAuth 的 setUser 完成，避免入口可见性读到旧状态
      return (await apiIn('/api/auth/me')).json;
    };

    // viewer：只读 → 用户管理/评测台/设置 全不可见；报告中心可见
    await loginAs('ui_viewer', 'viewer-pass-1234');
    await R.checkAsync('viewer 登录后「用户管理」入口隐藏', !(await vis('#btnUsers')));
    await R.checkAsync('viewer 登录后「评测台」入口隐藏', !(await vis('#btnBench')));
    // 设置入口当前对所有角色可见（历史行为）；真正的门在接口上，所以这里钉接口而不是钉可见性
    const vSave = await apiIn('/api/settings', { provider: 'glm' });
    await R.checkAsync('viewer 保存设置被 403（权限由接口守住，不只靠入口隐藏）', vSave.status === 403, String(vSave.status));
    await R.checkAsync('viewer 登录后「报告中心」可见（只读视图）', await vis('#btnReports'));

    // developer：可生成说明，仍不能管用户/配置
    await loginAs('ui_dev', 'dev-pass-1234');
    await R.checkAsync('developer 登录后「用户管理」入口隐藏', !(await vis('#btnUsers')));
    await R.checkAsync('developer 登录后「评测台」入口隐藏', !(await vis('#btnBench')));

    // reviewer：可归档报告，不能管用户
    await loginAs('ui_rev', 'rev-pass-1234');
    await R.checkAsync('reviewer 登录后「用户管理」入口仍隐藏（需 admin）', !(await vis('#btnUsers')));

    // admin：能管用户，但评测台只归 owner
    await loginAs('ui_admin', 'admin-pass-1234');
    await R.checkAsync('admin 登录后「用户管理」入口可见', await vis('#btnUsers'));
    await R.checkAsync('admin 登录后「评测台」入口隐藏（仅 owner）', !(await vis('#btnBench')));

    // owner：默认评测台也隐藏（缺省 benchEnabled=false），开启后才出现
    await loginAs(OWNER.u, OWNER.p);
    await R.checkAsync('owner 登录后「用户管理」入口可见', await vis('#btnUsers'));
    const benchDefaultHidden = !(await vis('#btnBench'));
    await apiIn('/api/settings', { benchEnabled: true });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(900);
    await R.checkAsync('评测台入口缺省隐藏，开启 benchEnabled 后对 owner 可见',
      benchDefaultHidden && await vis('#btnBench'), '缺省隐藏=' + benchDefaultHidden);

    // ---- 10. 提权路径：admin 不能创建 owner / admin ----
    await loginAs('ui_admin', 'admin-pass-1234');
    const tryOwner = await apiIn('/api/users/create', { username: 'evil_owner', password: 'evil-pass-1234', role: 'owner' });
    await R.checkAsync('admin 创建 owner 被拒（不得提权）', tryOwner.status === 403 || tryOwner.status === 400,
      tryOwner.status + ' ' + JSON.stringify(tryOwner.json));
    const tryAdmin = await apiIn('/api/users/create', { username: 'evil_admin', password: 'evil-pass-1234', role: 'admin' });
    await R.checkAsync('admin 创建 admin 被拒或降级（管理员只能授予评审员及以下）',
      tryAdmin.status === 403 || tryAdmin.status === 400 || (tryAdmin.json && tryAdmin.json.role && tryAdmin.json.role !== 'admin'),
      tryAdmin.status + ' ' + JSON.stringify(tryAdmin.json));

    // ---- 11. 停用即失效 ----
    await loginAs(OWNER.u, OWNER.p);
    const list = await apiIn('/api/users/list', null);
    // /api/users/update 收的是 body.id（不是用户名），先从列表里取 id
    const row = (((list.json || {}).users) || []).find(u => u && u.username === 'ui_viewer') || {};
    const off = await apiIn('/api/users/update', { id: row.id, disabled: true });
    await R.checkAsync('owner 能停用账号', off.status === 200, off.status + ' ' + JSON.stringify(off.json));
    const disabledLogin = await apiIn('/api/auth/login', { username: 'ui_viewer', password: 'viewer-pass-1234' });
    await R.checkAsync('停用账号无法再登录', disabledLogin.status === 401 || disabledLogin.status === 403,
      String(disabledLogin.status));
    R.check('停用目标确实存在过（不是 404 冒充成功）', JSON.stringify(list.json || {}).includes('ui_viewer'),
      'users 列表里没找到 ui_viewer：' + JSON.stringify(list.json).slice(0, 160));

    await R.checkAsync('全程无前端脚本错误', errs.length === 0, errs.slice(0, 3).join(' | '));
  } finally {
    try { await browser.close(); } catch (e) { /* silent-ok: 关闭失败不影响结论 */ }
    inst.stop();
  }

  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', e && e.stack || e); process.exit(2); });
