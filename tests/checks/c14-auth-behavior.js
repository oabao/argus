// tests/checks/c14-auth-behavior.js —— 用户与权限的「行为」验收（AUTH-07 / AUTH-09 / AUTH-10）
//
// 为什么需要这个文件：
//   覆盖清单里 AUTH-07「用户管理」只有路由权限断言（app/test/security_test.js 只查权限表字符串），
//   AUTH-09「预置所有者 / 免登录」的 auth.owner 分支靠人工，AUTH-10「cookieName 自定义 / 旧名兼容」
//   只有端口隔离一条。也就是说：**权限表对了 ≠ 用户管理的行为对了**。
//   本文件把这三条的「行为」逐项跑成可执行断言。
//
// 三条硬口径（后人不许放宽）：
//   ① AUTH-07 的越权红线是本组重点（v2.15.20 修过的 P0：admin 能重置/停用 owner = 直接劫持所有者）。
//      断言分三层：**必须是 403 + code=FORBIDDEN**（v2.15.23 起与路由门禁同口径，见 api.js:592 usersDeny）
//      + **文案点明需要所有者** + **目标账号真的没变**（只看返回码会被「拒了但已经写盘」骗过去）。
//   ② 「重置密码只展示一次」的实现位置在**前端**：app/public/app.js:5928-5939 用 genRandomPassword()
//      生成随机口令 → 调 /api/users/update 传 password → prompt() 只显示一次；接口只接收调用方传入的口令，
//      服务端不生成也不回显。因此接口层按等价安全口径验收：响应 / 成员列表 / 落盘三处都不得出现明文口令
//      （只允许 salt + passHash），且新口令立刻生效、旧口令立刻失效；「只显示一次」另用静态契约盯住。
//   ③ AUTH-10 的旧名 crv_token 按 app/src/core/auth.js:313-323 的实际实现是**只读兼容**
//      （cookieName 不是 crv_token 时读一次旧名），所以断言「旧名能用、但绝不写回旧名」。
//   ④ 免登录模式（auth.enabled: false）下三个用户管理写接口必须整体关闭（api.js:593-607 的 AUTH_OFF_MSG），
//      且**落盘也要干净**：被拒后 users.json 里不许出现新账号 —— 只断言返回码会漏掉「拒了但已写盘」。
//
// 零依赖：只用 node 内置模块 + tests/lib。实例一律 startInstance 自建（绝不碰 8799 常驻实例）。
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');

const H = require('../lib/harness');
const { createRunner, startInstance, httpJsonAs, login } = H;

const R = createRunner('用户管理行为（AUTH-07）· 预置所有者/免登录（AUTH-09）· cookie 名（AUTH-10）');

const PWD = 'qa-pass-123456';
const NEW_PWD = 'new-pass-987654';
const DENIED = (s) => s === 401 || s === 403;      // 「被权限拦下」的两种合法状态码
const REJECTED = (s) => s === 400 || s === 403;    // 用户管理层越权：路由门禁 403 / 业务校验 400
const body = (r) => String((r && r.text) || '');
// 读响应里的 user / role。服务端行为回归时（例如「成功也回 4xx」这类）不能因为 undefined.role 让整份用例崩掉——
// 那样后面的小节全不跑，报告里只剩「用例抛异常」一条，定位成本比逐条变红高得多。
const userOf = (r) => (r && r.json && r.json.user) || null;
const roleOf = (r) => (userOf(r) || {}).role || null;

// harness.httpJsonAs 只回第一个 Set-Cookie 的 name=value，拿不到完整 Set-Cookie 头。
// AUTH-10 要断言「写的是哪个 cookie 名、有没有把旧名写回」，所以补一个带 headers 的同款请求器。
function apiFull(port, method, p, payload, cookie) {
  return new Promise((resolve, reject) => {
    const data = payload === undefined ? null : JSON.stringify(payload);
    const headers = { 'Content-Type': 'application/json' };
    if (cookie) headers.Cookie = cookie;
    if (data) headers['Content-Length'] = Buffer.byteLength(data);
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers, timeout: 30000 }, res => {
      let raw = '';
      res.on('data', d => { raw += d; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch (e) { json = null; }
        resolve({ status: res.statusCode, headers: res.headers, json, text: raw });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('请求超时 ' + method + ' ' + p)); });
    if (data) req.write(data);
    req.end();
  });
}

const setCookies = (r) => {
  const sc = (r && r.headers && r.headers['set-cookie']) || [];
  return Array.isArray(sc) ? sc : [String(sc)];
};
const cookieNames = (r) => setCookies(r).map(s => String(s).split('=')[0]);

// 服务端落盘的用户表（data/users.json）—— 用来验「库里到底改没改」，不看返回码的脸色
function usersOf(inst) {
  try { return JSON.parse(fs.readFileSync(path.join(inst.dir, 'data', 'users.json'), 'utf8')).users || []; }
  catch (e) { return []; }
}
const userRow = (inst, username) => usersOf(inst).find(u => u.username === username) || null;

// 前端「重置密码」分支源码（app/public/app.js 的 button[data-ureset] 监听器）。
// 「随机新口令只展示一次」的实现位置在**前端**：genRandomPassword() 生成 → 传 password 给接口 → prompt 显示一次。
// 接口层看不到这一步，只能用静态契约盯住，防止哪天被改成「管理员手输明文」或去掉「只显示一次」提示。
function resetPwdBranchSrc() {
  try {
    const src = fs.readFileSync(path.join(H.APP, 'public', 'app.js'), 'utf8');
    const at = src.indexOf('button[data-ureset]');
    return at < 0 ? '' : src.slice(at, at + 1400);
  } catch (e) { return ''; }
}

// 每个小节的条数（报告里按小节列，不参与断言）
const sections = [];
let mark = { pass: 0, fail: 0 };
function closeSection(name) {
  const s = R.stats();
  sections.push({ name, pass: s.pass - mark.pass, fail: s.fail - mark.fail });
  mark = { pass: s.pass, fail: s.fail };
}

const instances = [];

(async () => {
  try {
    // ======================================================================
    // 0. 五角色身份准备（register: false —— 首个账号由本文件造，owner 引导本身也要用）
    // ======================================================================
    const inst = await startInstance({ register: false });
    instances.push(inst);
    const port = inst.port;
    const CK = {};

    const reg = await httpJsonAs(port, 'POST', '/api/auth/register', { username: 'u7_owner', password: PWD }, '');
    CK.owner = reg.cookie;
    await R.checkAsync('AUTH-07 准备：首个注册者成为 owner（后续所有处置的裁决者就位）',
      reg.status === 200 && !!(reg.json && reg.json.user && reg.json.user.role === 'owner'),
      body(reg).slice(0, 160));

    for (const role of ['admin', 'reviewer', 'developer', 'viewer']) {
      const r = await httpJsonAs(port, 'POST', '/api/users/create',
        { username: 'u7_' + role, password: PWD, role, displayName: role + '账号' }, CK.owner);
      CK[role] = r.status === 200 ? await login(port, 'u7_' + role, PWD) : '';
      await R.checkAsync('AUTH-07 准备：owner 建 ' + role + ' 账号并登录成功（用于权限矩阵）',
        r.status === 200 && !!CK[role], body(r).slice(0, 160));
    }
    const missing = ['owner', 'admin', 'reviewer', 'developer', 'viewer'].filter(x => !CK[x]);
    await R.checkAsync('AUTH-07 准备：五份会话同时在手（缺一份后面的矩阵就会退化成「未登录 401」的假红）',
      missing.length === 0, '缺会话：' + missing.join('、'));
    closeSection('0 五角色准备');

    // ======================================================================
    // 1. 创建用户（AUTH-07）：显示名可选 / 校验 / 口令真的生效
    // ======================================================================
    const only = await httpJsonAs(port, 'POST', '/api/users/create', { username: 'u7_noname', password: PWD }, CK.owner);
    await R.checkAsync('AUTH-07 创建：只给 username + password（不填显示名）→ 200，角色默认 developer',
      only.status === 200 && only.json && only.json.user && only.json.user.role === 'developer',
      body(only).slice(0, 200));
    await R.checkAsync('AUTH-07 创建：未填显示名 → displayName 回退成用户名（响应）',
      only.status === 200 && (userOf(only) || {}).displayName === 'u7_noname',
      '实测 displayName=' + (only.json && only.json.user && only.json.user.displayName));

    const list1 = await httpJsonAs(port, 'GET', '/api/users/list', undefined, CK.owner);
    const rowNoname = ((list1.json && list1.json.users) || []).find(u => u.username === 'u7_noname') || {};
    await R.checkAsync('AUTH-07 创建：未填显示名 → /api/users/list 里 displayName 也回退成用户名（评论 @提及要用）',
      rowNoname.displayName === 'u7_noname', JSON.stringify(rowNoname));

    const named = await httpJsonAs(port, 'POST', '/api/users/create',
      { username: 'u7_named', password: PWD, role: 'viewer', displayName: '张·评审' }, CK.owner);
    await R.checkAsync('AUTH-07 创建：显式填了显示名就原样保存（不被用户名覆盖）',
      named.status === 200 && (userOf(named) || {}).displayName === '张·评审',
      '实测 displayName=' + (named.json && named.json.user && named.json.user.displayName));

    const nonameLogin = await httpJsonAs(port, 'POST', '/api/auth/login', { username: 'u7_noname', password: PWD }, '');
    await R.checkAsync('AUTH-07 创建：新账号能用创建时设的口令登录（口令真的落库生效，不是只写了个壳）',
      nonameLogin.status === 200 && roleOf(nonameLogin) === 'developer',
      body(nonameLogin).slice(0, 200));

    const dup = await httpJsonAs(port, 'POST', '/api/users/create', { username: 'u7_noname', password: PWD }, CK.owner);
    await R.checkAsync('AUTH-07 创建：重名 → 4xx 且 code=USERNAME_TAKEN（前端据此引导去登录而不是反复试）',
      dup.status >= 400 && dup.status < 500 && dup.json && dup.json.code === 'USERNAME_TAKEN',
      body(dup).slice(0, 200));

    const weak = await httpJsonAs(port, 'POST', '/api/users/create', { username: 'u7_weak', password: '12345' }, CK.owner);
    await R.checkAsync('AUTH-07 创建：口令不足 6 位 → 400 且文案说明规则',
      weak.status === 400 && !!(weak.json && /密码至少 6 位/.test(String(weak.json.error))),
      body(weak).slice(0, 200));

    const empty = await httpJsonAs(port, 'POST', '/api/users/create', { username: 'u7_empty', password: '' }, CK.owner);
    await R.checkAsync('AUTH-07 创建：空口令 → 400 且文案说明规则（不能建出空口令账号）',
      empty.status === 400 && !!(empty.json && /密码至少 6 位/.test(String(empty.json.error))),
      body(empty).slice(0, 200));

    const badName = await httpJsonAs(port, 'POST', '/api/users/create', { username: 'x', password: PWD }, CK.owner);
    await R.checkAsync('AUTH-07 创建：用户名不符合规则（1 位）→ 400 且文案说明规则',
      badName.status === 400 && !!(badName.json && /用户名需 2~32 位/.test(String(badName.json.error))),
      body(badName).slice(0, 200));

    const badRole = await httpJsonAs(port, 'POST', '/api/users/create', { username: 'u7_badrole', password: PWD, role: 'god' }, CK.owner);
    await R.checkAsync('AUTH-07 创建：未知角色 → 400 且文案带出角色名（不静默降级成 developer）',
      badRole.status === 400 && !!(badRole.json && /未知角色/.test(String(badRole.json.error))),
      body(badRole).slice(0, 200));

    const admMakeAdmin = await httpJsonAs(port, 'POST', '/api/users/create',
      { username: 'u7_adm_adm', password: PWD, role: 'admin' }, CK.admin);
    await R.checkAsync('AUTH-07 创建：admin 不能创建 admin（只能授到 reviewer 及以下）',
      REJECTED(admMakeAdmin.status) && !!(admMakeAdmin.json && /admin|所有者/.test(String(admMakeAdmin.json.error))),
      body(admMakeAdmin).slice(0, 200));
    closeSection('1 创建用户');

    // ======================================================================
    // 2. 改角色（AUTH-07）：返回码 → /api/auth/me → 权限矩阵三处必须同时变
    // ======================================================================
    // Reviewer 专属写接口：/api/store/clear（routePerm reviewer）。用不存在的 key，只探权限不破坏产物。
    const CLEAR = { key: 'ffffffffffffffff' };
    const beforePromo = await httpJsonAs(port, 'POST', '/api/store/clear', CLEAR, CK.developer);
    await R.checkAsync('AUTH-07 改角色：提级前 developer 打 reviewer 专属写接口 → 403（前提成立）',
      beforePromo.status === 403, body(beforePromo).slice(0, 200));

    const devRow = ((list1.json && list1.json.users) || []).find(u => u.username === 'u7_developer') || {};
    const promo = await httpJsonAs(port, 'POST', '/api/users/update', { id: devRow.id, role: 'reviewer' }, CK.owner);
    await R.checkAsync('AUTH-07 改角色：owner 把 developer 提成 reviewer → 200 且回传新角色',
      promo.status === 200 && promo.json && promo.json.user && promo.json.user.role === 'reviewer',
      body(promo).slice(0, 200));

    const meAfterPromo = await httpJsonAs(port, 'GET', '/api/auth/me', undefined, CK.developer);
    await R.checkAsync('AUTH-07 改角色：该用户 /api/auth/me 立刻显示 reviewer（旧会话不用重新登录）',
      meAfterPromo.status === 200 && meAfterPromo.json.user && meAfterPromo.json.user.role === 'reviewer',
      body(meAfterPromo).slice(0, 200));

    const afterPromo = await httpJsonAs(port, 'POST', '/api/store/clear', CLEAR, CK.developer);
    // v2.15.52：这里探的是「权限有没有放行」，不是业务结果。改用不存在的 key，
    // 接口现在会明确回 404（此前静默 200），所以放行的表现是 200 或 404，只要不是 403。
    await R.checkAsync('AUTH-07 改角色：权限随之生效 —— 同一写接口从 403 变成放行（200/404，都不是 403）',
      [200, 404].includes(afterPromo.status), body(afterPromo).slice(0, 200));

    const admPromo = await httpJsonAs(port, 'POST', '/api/users/update', { id: devRow.id, role: 'developer' }, CK.admin);
    await R.checkAsync('AUTH-07 改角色：admin 能把 reviewer 降回 developer → 200（admin 可处置 reviewer 及以下）',
      admPromo.status === 200 && roleOf(admPromo) === 'developer', body(admPromo).slice(0, 200));

    const afterDemote = await httpJsonAs(port, 'POST', '/api/store/clear', CLEAR, CK.developer);
    const meAfterDemote = await httpJsonAs(port, 'GET', '/api/auth/me', undefined, CK.developer);
    await R.checkAsync('AUTH-07 改角色：降级后 me 回退成 developer 且写接口重新 403（降权同样立刻生效）',
      roleOf(meAfterDemote) === 'developer' && afterDemote.status === 403,
      JSON.stringify({ me: roleOf(meAfterDemote), clear: afterDemote.status }));

    const setRev = await httpJsonAs(port, 'POST', '/api/users/update', { id: devRow.id, role: 'reviewer' }, CK.admin);
    await R.checkAsync('AUTH-07 改角色：admin 把 developer 提成 reviewer → 200（admin 有授 reviewer 的权力）',
      setRev.status === 200 && roleOf(setRev) === 'reviewer', body(setRev).slice(0, 200));
    closeSection('2 改角色');

    // ======================================================================
    // 3. 越权红线（AUTH-07 重点，v2.15.20 修过的 P0；v2.15.23 起拒绝口径统一为 403）
    //    每条都测三层：① 必须恰好 403 且 code=FORBIDDEN；② 文案点明需要所有者；③ 目标账号真的没被改。
    //    口径依据：auth.js:394-399 两条越权拒绝带 code:'FORBIDDEN'，api.js:592 usersDeny() 据此回 403；
    //    其余业务校验（重名 / 弱口令 / 未知角色 / 不能删除自己 / 不能删除所有者 / 用户不存在）仍是 400。
    //    ＝＝ 只看返回码会被「拒了但已写盘」骗过去，所以每条都回读 users.json 复核。＝＝
    // ======================================================================
    const ownerRow = usersOf(inst).find(u => u.username === 'u7_owner') || {};
    const adminRow = usersOf(inst).find(u => u.username === 'u7_admin') || {};
    const forbidden = (r) => r.status === 403 && !!(r.json && r.json.code === 'FORBIDDEN');

    const hijack = await httpJsonAs(port, 'POST', '/api/users/update', { id: ownerRow.id, password: 'hijack-123456' }, CK.admin);
    await R.checkAsync('AUTH-07 越权红线：admin 重置 owner 密码 → 恰好 403 且 code=FORBIDDEN（v2.15.23 起与路由门禁同口径）',
      forbidden(hijack) && /所有者/.test(String(hijack.json.error)),
      hijack.status + ' ' + body(hijack).slice(0, 200));
    const ownerLoginAfterHijack = await httpJsonAs(port, 'POST', '/api/auth/login', { username: 'u7_owner', password: PWD }, '');
    await R.checkAsync('AUTH-07 越权红线：被拒后 owner 原口令仍能登录（口令真的没被换掉，不只是返回码好看）',
      ownerLoginAfterHijack.status === 200, body(ownerLoginAfterHijack).slice(0, 200));
    const ownerHashAfterHijack = (usersOf(inst).find(u => u.username === 'u7_owner') || {}).passHash;
    await R.checkAsync('AUTH-07 越权红线：被拒后 users.json 里 owner 的 passHash 未被改写',
      !!ownerHashAfterHijack && ownerHashAfterHijack === ownerRow.passHash, 'owner passHash 变化=' + (ownerHashAfterHijack !== ownerRow.passHash));

    const admDisableOwner = await httpJsonAs(port, 'POST', '/api/users/update', { id: ownerRow.id, disabled: true }, CK.admin);
    await R.checkAsync('AUTH-07 越权红线：admin 停用 owner → 恰好 403 且 code=FORBIDDEN',
      forbidden(admDisableOwner) && /所有者/.test(String(admDisableOwner.json.error)),
      admDisableOwner.status + ' ' + body(admDisableOwner).slice(0, 200));
    const ownerStillOn = await httpJsonAs(port, 'GET', '/api/auth/me', undefined, ownerLoginAfterHijack.cookie);
    await R.checkAsync('AUTH-07 越权红线：被拒后 owner 账号仍可用（me 200 且 role=owner，没被停用）',
      ownerStillOn.status === 200 && ownerStillOn.json.user && ownerStillOn.json.user.role === 'owner',
      body(ownerStillOn).slice(0, 200));

    const admDemoteOwner = await httpJsonAs(port, 'POST', '/api/users/update', { id: ownerRow.id, role: 'viewer' }, CK.admin);
    await R.checkAsync('AUTH-07 越权红线：admin 改 owner 角色（降级）→ 恰好 403 且 code=FORBIDDEN',
      forbidden(admDemoteOwner) && /所有者/.test(String(admDemoteOwner.json.error)),
      admDemoteOwner.status + ' ' + body(admDemoteOwner).slice(0, 200));
    const ownerRowNow = userRow(inst, 'u7_owner') || {};
    await R.checkAsync('AUTH-07 越权红线：被拒后 owner 在 users.json 里仍是 owner（角色没被偷偷降级）',
      ownerRowNow.role === 'owner', '实测 role=' + ownerRowNow.role);

    const selfPromo = await httpJsonAs(port, 'POST', '/api/users/update', { id: adminRow.id, role: 'owner' }, CK.admin);
    await R.checkAsync('AUTH-07 越权红线：admin 把自己提成 owner → 恰好 403 + code=FORBIDDEN + 文案含「提权」',
      forbidden(selfPromo) && /提权/.test(String(selfPromo.json.error)),
      selfPromo.status + ' ' + body(selfPromo).slice(0, 200));
    const adminRowNow = userRow(inst, 'u7_admin') || {};
    const adminMe = await httpJsonAs(port, 'GET', '/api/auth/me', undefined, CK.admin);
    await R.checkAsync('AUTH-07 越权红线：被拒后 admin 自己仍是 admin（users.json + me 双确认）',
      adminRowNow.role === 'admin' && roleOf(adminMe) === 'admin',
      JSON.stringify({ file: adminRowNow.role, me: roleOf(adminMe) }));

    // 「所有者不能降级自己」（auth.js:406-410）：owner 对自己降级 → **400**（不是 403）+ 文案含「降级」。
    // 口径依据：这条不是「无权」，而是与「不能删除自己」同类的自保护业务规则（防止系统失去最后一个所有者）——
    // 前者 400、后者也 400（见上面第 6 节），两条必须同口径；只有「处置他人时的权限不足」才走 403+FORBIDDEN。
    const selfDemote = await httpJsonAs(port, 'POST', '/api/users/update', { id: ownerRow.id, role: 'viewer' }, CK.owner);
    await R.checkAsync('AUTH-07 自保护：owner 把自己降级 → 400（与「不能删除自己」同口径，不是越权 403）+ 文案含「降级」',
      selfDemote.status === 400 && /降级/.test(String(selfDemote.json.error)),
      selfDemote.status + ' ' + body(selfDemote).slice(0, 200));
    await R.checkAsync('AUTH-07 越权红线：被拒后 owner 仍是 owner（users.json 复核，系统不会失去最后一个所有者）',
      (userRow(inst, 'u7_owner') || {}).role === 'owner',
      JSON.stringify((userRow(inst, 'u7_owner') || {}).role));

    // 同级不能互相处置：再造一个 admin，用第一个 admin 去停用/重置它
    const adm2 = await httpJsonAs(port, 'POST', '/api/users/create', { username: 'u7_admin2', password: PWD, role: 'admin' }, CK.owner);
    const adm2Row = (adm2.json && adm2.json.user) || {};
    const admDisableAdm2 = await httpJsonAs(port, 'POST', '/api/users/update', { id: adm2Row.id, disabled: true }, CK.admin);
    await R.checkAsync('AUTH-07 越权红线：admin 停用同级 admin → 恰好 403 且 code=FORBIDDEN（同级不能互相处置）',
      forbidden(admDisableAdm2), admDisableAdm2.status + ' ' + body(admDisableAdm2).slice(0, 200));
    await R.checkAsync('AUTH-07 越权红线：被拒后另一个 admin 仍在（users.json 里 disabled 不为 true）',
      (userRow(inst, 'u7_admin2') || {}).disabled !== true,
      JSON.stringify(userRow(inst, 'u7_admin2')));

    // 「处置他人」类红线（重置密码 / 停用 / 降级 / 停用同级）现在口径统一：403 + code=FORBIDDEN。
    // 单独钉一条，防止将来只改一半（一半 400 一半 403 前端就无法统一提示）。
    const redLines = [
      { name: '重置 owner 密码', r: hijack },
      { name: '停用 owner', r: admDisableOwner },
      { name: '降级 owner', r: admDemoteOwner },
      { name: '停用同级 admin', r: admDisableAdm2 }
    ];
    await R.checkAsync('AUTH-07 越权红线：四条「处置他人」红线口径一致 —— 全部 403 + code=FORBIDDEN（v2.15.23）',
      redLines.every(x => forbidden(x.r)),
      JSON.stringify(redLines.map(x => x.name + ':' + x.r.status + '/' + (x.r.json && x.r.json.code))));
    closeSection('3 越权红线');

    // ======================================================================
    // 4. 重置密码（AUTH-07）：新口令立即生效、旧口令立即失效、明文不落任何可读位置
    //    「随机新口令只展示一次」由前端实现（app.js:5928-5939 genRandomPassword + prompt），
    //    接口只接收调用方传入的口令、不生成也不回显 —— 所以这一节分两半：
    //      接口侧：明文不落响应 / 不落成员列表 / 不落磁盘 + 新旧口令生效性；
    //      前端侧：静态契约盯住「随机生成 + 只显示这一次」不被改回「管理员手输明文」。
    // ======================================================================
    const pwdUser = await httpJsonAs(port, 'POST', '/api/users/create', { username: 'u7_pwd', password: PWD, role: 'developer' }, CK.owner);
    const pwdId = (pwdUser.json && pwdUser.json.user && pwdUser.json.user.id) || '';

    const reset = await httpJsonAs(port, 'POST', '/api/users/update', { id: pwdId, password: NEW_PWD }, CK.owner);
    await R.checkAsync('AUTH-07 重置密码：owner 重置他人口令 → 200 且回传被重置的账号',
      reset.status === 200 && reset.json && reset.json.user && reset.json.user.id === pwdId,
      body(reset).slice(0, 220));
    await R.checkAsync('AUTH-07 重置密码：响应里没有明文口令 / passHash / salt（「只出现一次」= 不能回显再读）',
      !/password|passHash|salt/i.test(body(reset)) && !(NEW_PWD && body(reset).indexOf(NEW_PWD) >= 0),
      body(reset).slice(0, 220));

    const listPwd = await httpJsonAs(port, 'GET', '/api/users/list', undefined, CK.owner);
    await R.checkAsync('AUTH-07 重置密码：/api/users/list 里没有 password / passHash / salt 字段',
      !/passHash|"salt"|"password"/i.test(body(listPwd)), body(listPwd).slice(0, 200));

    const pwdRow = userRow(inst, 'u7_pwd') || {};
    await R.checkAsync('AUTH-07 重置密码：users.json 只存 salt + passHash，不存明文口令',
      !!pwdRow.salt && !!pwdRow.passHash && !('password' in pwdRow) &&
      String(body(listPwd)).indexOf(NEW_PWD) < 0 && JSON.stringify(pwdRow).indexOf(NEW_PWD) < 0,
      JSON.stringify(Object.keys(pwdRow)));

    const newLogin = await httpJsonAs(port, 'POST', '/api/auth/login', { username: 'u7_pwd', password: NEW_PWD }, '');
    await R.checkAsync('AUTH-07 重置密码：新口令能登录 → 200', newLogin.status === 200, body(newLogin).slice(0, 200));
    const oldLogin = await httpJsonAs(port, 'POST', '/api/auth/login', { username: 'u7_pwd', password: PWD }, '');
    await R.checkAsync('AUTH-07 重置密码：旧口令立刻失效 → 401（不是新旧都能用）',
      oldLogin.status === 401, body(oldLogin).slice(0, 200));

    const shortReset = await httpJsonAs(port, 'POST', '/api/users/update', { id: pwdId, password: '123' }, CK.owner);
    await R.checkAsync('AUTH-07 重置密码：新口令不足 6 位 → 400 且文案说明规则（不能把账号重置成弱口令）',
      shortReset.status === 400 && !!(shortReset.json && /密码至少 6 位/.test(String(shortReset.json.error))),
      body(shortReset).slice(0, 200));

    // 「只展示一次」的实现位置在前端：随机口令由 genRandomPassword() 生成，重置成功后 prompt 只显示一次
    const resetSrc = resetPwdBranchSrc();
    await R.checkAsync('AUTH-07 重置密码：前端用 genRandomPassword() 生成随机新口令并传给接口（不是管理员手输明文）',
      /genRandomPassword\s*\(\s*\)/.test(resetSrc) && /password\s*:\s*pw/.test(resetSrc),
      JSON.stringify({ gen: /genRandomPassword\s*\(\s*\)/.test(resetSrc), pass: /password\s*:\s*pw/.test(resetSrc) }));
    await R.checkAsync('AUTH-07 重置密码：重置成功后 prompt 文案声明「只显示这一次」（随机口令只展示一次的实现点）',
      /prompt\s*\(/.test(resetSrc) && /只显示这一次/.test(resetSrc),
      resetSrc.split('\n').filter(l => /prompt|只显示/.test(l)).join(' | ').slice(0, 220));
    closeSection('4 重置密码');

    // ======================================================================
    // 5. 停用 / 启用（AUTH-07）
    // ======================================================================
    await httpJsonAs(port, 'POST', '/api/users/create', { username: 'u7_dis', password: PWD, role: 'developer' }, CK.owner);
    const disCk = await login(port, 'u7_dis', PWD);
    const disRow = userRow(inst, 'u7_dis') || {};
    const disOn = await httpJsonAs(port, 'GET', '/api/users/list', undefined, disCk);
    await R.checkAsync('AUTH-07 停用：停用前该账号会话可用（前提成立）', disOn.status === 200, '实测 ' + disOn.status);

    const dis = await httpJsonAs(port, 'POST', '/api/users/update', { id: disRow.id, disabled: true }, CK.owner);
    await R.checkAsync('AUTH-07 停用：owner 停用账号 → 200 且 users.json 里 disabled=true',
      dis.status === 200 && (userRow(inst, 'u7_dis') || {}).disabled === true,
      JSON.stringify({ status: dis.status, row: userRow(inst, 'u7_dis') }));

    const disLogin = await httpJsonAs(port, 'POST', '/api/auth/login', { username: 'u7_dis', password: PWD }, '');
    await R.checkAsync('AUTH-07 停用：停用后无法登录 → 401', disLogin.status === 401, body(disLogin).slice(0, 160));
    const disCookie = await httpJsonAs(port, 'GET', '/api/users/list', undefined, disCk);
    await R.checkAsync('AUTH-07 停用：停用前签发的 cookie 也失效 → 401/403（不能靠旧会话绕过停用）',
      DENIED(disCookie.status), '实测 ' + disCookie.status + ' ' + body(disCookie).slice(0, 160));

    const en = await httpJsonAs(port, 'POST', '/api/users/update', { id: disRow.id, disabled: false }, CK.owner);
    await R.checkAsync('AUTH-07 停用：重新启用 → 200 且 users.json 里 disabled=false',
      en.status === 200 && (userRow(inst, 'u7_dis') || {}).disabled === false,
      JSON.stringify({ status: en.status, row: userRow(inst, 'u7_dis') }));
    const reLogin = await login(port, 'u7_dis', PWD);
    const reOn = await httpJsonAs(port, 'GET', '/api/users/list', undefined, reLogin);
    await R.checkAsync('AUTH-07 停用：重新启用后能重新登录并正常访问 → 200（恢复可用）',
      !!reLogin && reOn.status === 200, '实测 ' + reOn.status);

    // 自己停用自己：实现里 `u.id !== actor.id` 才写 disabled（auth.js:414）→ 静默忽略，不能把自己锁在门外
    const selfDis = await httpJsonAs(port, 'POST', '/api/users/update', { id: adminRow.id, disabled: true }, CK.admin);
    const adminStillOn = await httpJsonAs(port, 'GET', '/api/auth/me', undefined, CK.admin);
    await R.checkAsync('AUTH-07 停用：不能停用自己（admin 提交 disabled=true 后自己仍可用、users.json 里仍是 false）',
      (userRow(inst, 'u7_admin') || {}).disabled !== true && adminStillOn.status === 200,
      JSON.stringify({ status: selfDis.status, row: (userRow(inst, 'u7_admin') || {}).disabled, me: adminStillOn.status }));
    closeSection('5 停用/启用');

    // ======================================================================
    // 6. 删除（AUTH-07）
    // ======================================================================
    await httpJsonAs(port, 'POST', '/api/users/create', { username: 'u7_del', password: PWD, role: 'developer' }, CK.owner);
    const delCk = await login(port, 'u7_del', PWD);
    const delRow = userRow(inst, 'u7_del') || {};
    const delOn = await httpJsonAs(port, 'GET', '/api/users/list', undefined, delCk);
    await R.checkAsync('AUTH-07 删除：删除前该账号会话可用（前提成立）', delOn.status === 200, '实测 ' + delOn.status);

    const del = await httpJsonAs(port, 'POST', '/api/users/delete', { id: delRow.id }, CK.owner);
    await R.checkAsync('AUTH-07 删除：owner 删除普通账号 → 200', del.status === 200, body(del).slice(0, 160));
    const listAfterDel = await httpJsonAs(port, 'GET', '/api/users/list', undefined, CK.owner);
    await R.checkAsync('AUTH-07 删除：删除后 /api/users/list 里不再有该账号',
      !((listAfterDel.json && listAfterDel.json.users) || []).some(u => u.username === 'u7_del'),
      body(listAfterDel).slice(0, 200));
    const delCookie = await httpJsonAs(port, 'GET', '/api/users/list', undefined, delCk);
    await R.checkAsync('AUTH-07 删除：删除后该账号 cookie 立即失效 → 401/403（会话不残留）',
      DENIED(delCookie.status), '实测 ' + delCookie.status);

    const delSelf = await httpJsonAs(port, 'POST', '/api/users/delete', { id: ownerRow.id }, CK.owner);
    await R.checkAsync('AUTH-07 删除：不能删除自己 → 400 且文案可读',
      delSelf.status === 400 && !!(delSelf.json && /不能删除自己/.test(String(delSelf.json.error))),
      delSelf.status + ' ' + body(delSelf).slice(0, 200));

    const owner2 = await httpJsonAs(port, 'POST', '/api/users/create', { username: 'u7_owner2', password: PWD, role: 'owner' }, CK.owner);
    const owner2Id = (owner2.json && owner2.json.user && owner2.json.user.id) || '';
    const delOwner = await httpJsonAs(port, 'POST', '/api/users/delete', { id: owner2Id }, CK.owner);
    await R.checkAsync('AUTH-07 删除：连 owner 也不能删除所有者 → 400 且文案「不能删除所有者」',
      delOwner.status === 400 && !!(delOwner.json && /不能删除所有者/.test(String(delOwner.json.error))),
      delOwner.status + ' ' + body(delOwner).slice(0, 200));
    await R.checkAsync('AUTH-07 删除：被拒后另一个 owner 还在（说明「拒绝」不是「已经删了才算失败」）',
      !!userRow(inst, 'u7_owner2'), JSON.stringify(userRow(inst, 'u7_owner2')));

    const delMissing = await httpJsonAs(port, 'POST', '/api/users/delete', { id: 'no-such-user' }, CK.owner);
    await R.checkAsync('AUTH-07 删除：删除不存在的用户 → 400 且文案「用户不存在」',
      delMissing.status === 400 && !!(delMissing.json && /用户不存在/.test(String(delMissing.json.error))),
      delMissing.status + ' ' + body(delMissing).slice(0, 200));
    closeSection('6 删除');

    // ======================================================================
    // 7. 三个写接口 × 五角色矩阵（AUTH-07）
    //    行 = 角色，列 = create / update / delete；create+update 归 admin，delete 归 owner
    //    （app/src/core/auth.js:79）。矩阵里每个角色都用自己那份会话，且目标账号各不相同。
    // ======================================================================
    const ROLE_ORDER = ['owner', 'admin', 'reviewer', 'developer', 'viewer'];
    for (const role of ROLE_ORDER) {
      const r = await httpJsonAs(port, 'POST', '/api/users/create',
        { username: 'u7_mx_c_' + role, password: PWD, role: 'viewer' }, CK[role]);
      const expectAllow = role === 'owner' || role === 'admin';
      await R.checkAsync('AUTH-07 矩阵-创建：' + role + (expectAllow ? ' 可以建号 → 200' : ' 不能建号 → 403'),
        expectAllow ? r.status === 200 : r.status === 403,
        '实测 ' + r.status + ' ' + body(r).slice(0, 160));
    }
    for (const role of ROLE_ORDER) {
      const tgt = await httpJsonAs(port, 'POST', '/api/users/create', { username: 'u7_mx_u_' + role, password: PWD, role: 'viewer' }, CK.owner);
      const tid = (tgt.json && tgt.json.user && tgt.json.user.id) || '';
      const r = await httpJsonAs(port, 'POST', '/api/users/update', { id: tid, displayName: '改-' + role }, CK[role]);
      const expectAllow = role === 'owner' || role === 'admin';
      await R.checkAsync('AUTH-07 矩阵-改角色：' + role + (expectAllow ? ' 可以改他人 → 200' : ' 不能改他人 → 403'),
        expectAllow ? r.status === 200 : r.status === 403,
        '实测 ' + r.status + ' ' + body(r).slice(0, 160));
    }
    for (const role of ROLE_ORDER) {
      const tgt = await httpJsonAs(port, 'POST', '/api/users/create', { username: 'u7_mx_d_' + role, password: PWD, role: 'viewer' }, CK.owner);
      const tid = (tgt.json && tgt.json.user && tgt.json.user.id) || '';
      const r = await httpJsonAs(port, 'POST', '/api/users/delete', { id: tid }, CK[role]);
      const expectAllow = role === 'owner';
      await R.checkAsync('AUTH-07 矩阵-删除：' + role + (expectAllow ? ' 可以删号 → 200' : ' 不能删号 → 403（删除只归 owner）'),
        expectAllow ? r.status === 200 : r.status === 403,
        '实测 ' + r.status + ' ' + body(r).slice(0, 160));
    }
    closeSection('7 五角色矩阵');

    // ======================================================================
    // 8. AUTH-09 免登录模式（auth.enabled: false → 隐式 owner，权限矩阵整体关闭）
    // ======================================================================
    const open = await startInstance({ register: false, config: 'auth:\n  enabled: false' });
    instances.push(open);
    const op = open.port;

    const openCfg = await httpJsonAs(op, 'GET', '/api/auth/config', undefined, '');
    await R.checkAsync('AUTH-09 免登录：/api/auth/config 报 enabled=false / needSetup=false / allowSignup=false',
      openCfg.status === 200 && openCfg.json.enabled === false &&
      openCfg.json.needSetup === false && openCfg.json.allowSignup === false,
      body(openCfg).slice(0, 200));

    const openMe = await httpJsonAs(op, 'GET', '/api/auth/me', undefined, '');
    await R.checkAsync('AUTH-09 免登录：匿名 GET /api/auth/me → 200 且 user.role=owner（隐式所有者）',
      openMe.status === 200 && openMe.json.user && openMe.json.user.role === 'owner',
      body(openMe).slice(0, 220));
    await R.checkAsync('AUTH-09 免登录：隐式所有者是 local（评论作者记为「本地模式」）',
      openMe.json.user && openMe.json.user.username === 'local' && /本地/.test(String(openMe.json.user.displayName)),
      JSON.stringify(openMe.json.user));

    const openSettings = await httpJsonAs(op, 'POST', '/api/settings', {}, '');
    await R.checkAsync('AUTH-09 免登录：admin 级写接口（POST /api/settings）不被 403 → 非 401/403',
      !DENIED(openSettings.status), '实测 ' + openSettings.status + ' ' + body(openSettings).slice(0, 160));

    const openClear = await httpJsonAs(op, 'POST', '/api/store/clear', { key: 'ffffffffffffffff' }, '');
    // 同上：key 不存在时是 404，放行的判据是「不是 403」
    await R.checkAsync('AUTH-09 免登录：reviewer 级写接口（POST /api/store/clear）不被 403 → 放行（200/404）',
      [200, 404].includes(openClear.status), '实测 ' + openClear.status + ' ' + body(openClear).slice(0, 160));

    const openList = await httpJsonAs(op, 'GET', '/api/users/list', undefined, '');
    await R.checkAsync('AUTH-09 免登录：/api/users/list 明确回 enabled=false 且用户表为空（不冒充团队模式）',
      openList.status === 200 && openList.json.enabled === false &&
      Array.isArray(openList.json.users) && openList.json.users.length === 0,
      body(openList).slice(0, 200));

    // 免登录模式下用户管理必须整体关闭（与 /api/auth/register 同口径，api.js:593-607 AUTH_OFF_MSG）。
    // 双确认：① 返回 400 + 文案点明「免登录模式」；② 落盘干净 —— users.json 里不许出现这个账号。
    // （v2.15.23 之前 create 在免登录模式仍会写盘，写进去的账号界面上又看不见，是本轮修的 D-2。）
    const openCreate = await httpJsonAs(op, 'POST', '/api/users/create', { username: 'ghost_in_open', password: PWD }, '');
    await R.checkAsync('AUTH-09 免登录：POST /api/users/create → 400 且文案点明「免登录模式」（与 register 同口径）',
      openCreate.status === 400 && !!(openCreate.json && /免登录模式/.test(String(openCreate.json.error))),
      openCreate.status + ' ' + body(openCreate).slice(0, 200));
    await R.checkAsync('AUTH-09 免登录：被拒后 data/users.json 里没有 ghost_in_open（落盘也必须干净，不能只返回码对）',
      !userRow(open, 'ghost_in_open') && usersOf(open).length === 0,
      JSON.stringify({
        row: userRow(open, 'ghost_in_open'),
        users: usersOf(open).map(u => u.username),
        fileExists: fs.existsSync(path.join(open.dir, 'data', 'users.json'))
      }));

    const openUpdate = await httpJsonAs(op, 'POST', '/api/users/update', { id: 'whatever', password: PWD }, '');
    await R.checkAsync('AUTH-09 免登录：POST /api/users/update → 400 同样被拒（三个写接口一起关，不能只关 create）',
      openUpdate.status === 400 && !!(openUpdate.json && /免登录模式/.test(String(openUpdate.json.error))),
      openUpdate.status + ' ' + body(openUpdate).slice(0, 200));

    const openDelete = await httpJsonAs(op, 'POST', '/api/users/delete', { id: 'whatever' }, '');
    await R.checkAsync('AUTH-09 免登录：POST /api/users/delete → 400 同样被拒（不给免登录模式留删数据的口子）',
      openDelete.status === 400 && !!(openDelete.json && /免登录模式/.test(String(openDelete.json.error))),
      openDelete.status + ' ' + body(openDelete).slice(0, 200));

    // ======================================================================
    // 9. AUTH-09 预置所有者（config auth.owner：跳过引导，直接可登录）
    // ======================================================================
    const preset = await startInstance({
      register: false,
      config: 'auth:\n  owner:\n    username: preset_root\n    password: preset-pass-123'
    });
    instances.push(preset);
    const pp = preset.port;

    const presetCfg = await httpJsonAs(pp, 'GET', '/api/auth/config', undefined, '');
    await R.checkAsync('AUTH-09 预置所有者：启动后 needSetup=false（引导标记 = 已完成，不再弹「创建所有者账号」）',
      presetCfg.status === 200 && presetCfg.json.needSetup === false && presetCfg.json.enabled === true,
      body(presetCfg).slice(0, 200));

    const presetUsers = usersOf(preset);
    await R.checkAsync('AUTH-09 预置所有者：启动即写好 users.json（恰好 1 个账号、role=owner、displayName=所有者）',
      presetUsers.length === 1 && presetUsers[0].role === 'owner' &&
      presetUsers[0].username === 'preset_root' && presetUsers[0].displayName === '所有者',
      JSON.stringify(presetUsers.map(u => ({ username: u.username, role: u.role, displayName: u.displayName }))));

    const presetLogin = await httpJsonAs(pp, 'POST', '/api/auth/login', { username: 'preset_root', password: 'preset-pass-123' }, '');
    await R.checkAsync('AUTH-09 预置所有者：不走引导流程、直接用预置口令登录 → 200 且 role=owner',
      presetLogin.status === 200 && presetLogin.json.user && presetLogin.json.user.role === 'owner',
      body(presetLogin).slice(0, 220));
    const presetMe = await httpJsonAs(pp, 'GET', '/api/auth/me', undefined, presetLogin.cookie);
    await R.checkAsync('AUTH-09 预置所有者：/api/auth/me 回显预置账号（会话真的签发成功，不是只回了个 token 字符串）',
      presetMe.status === 200 && presetMe.json.user && presetMe.json.user.username === 'preset_root',
      body(presetMe).slice(0, 220));

    const presetGrant = await httpJsonAs(pp, 'POST', '/api/users/create',
      { username: 'preset_root2', password: PWD, role: 'owner' }, presetLogin.cookie);
    await R.checkAsync('AUTH-09 预置所有者：owner 权限真实可用（能再建一个 owner → 200）',
      presetGrant.status === 200 && roleOf(presetGrant) === 'owner',
      body(presetGrant).slice(0, 200));

    const presetReg = await httpJsonAs(pp, 'POST', '/api/auth/register', { username: 'preset_other', password: PWD }, '');
    await R.checkAsync('AUTH-09 预置所有者：已有账号且未显式开放 → 自助注册被拒（400）',
      presetReg.status === 400, body(presetReg).slice(0, 200));

    const presetCfgRaw = await httpJsonAs(pp, 'GET', '/api/auth/config', undefined, '');
    await R.checkAsync('AUTH-09 预置所有者：/api/auth/config 不泄漏预置口令（响应里没有 password 字段）',
      !/password/i.test(body(presetCfgRaw)) && body(presetCfgRaw).indexOf('preset-pass-123') < 0,
      body(presetCfgRaw).slice(0, 200));
    closeSection('8-9 免登录 / 预置所有者');

    // ======================================================================
    // 10. AUTH-10 cookieName 自定义 + 旧名 crv_token 只读兼容 + 多实例不串
    //     实现依据 app/src/core/auth.js:313-323（tokenOf）与 api.js:301-304（setSessionCookie）
    // ======================================================================
    const custom = await startInstance({ register: false, config: 'auth:\n  cookieName: my_token' });
    instances.push(custom);
    const cp = custom.port;
    await httpJsonAs(cp, 'POST', '/api/auth/register', { username: 'ck_owner', password: PWD }, '');

    const ckLogin = await apiFull(cp, 'POST', '/api/auth/login', { username: 'ck_owner', password: PWD }, '');
    const ckNames = cookieNames(ckLogin);
    await R.checkAsync('AUTH-10 cookieName：config 配 my_token → 登录响应 Set-Cookie 名就是 my_token',
      ckLogin.status === 200 && ckNames.length === 1 && ckNames[0] === 'my_token',
      JSON.stringify(ckNames));
    await R.checkAsync('AUTH-10 cookieName：自定义名就是最终名（不再带端口后缀 crv_token_<port>）',
      ckNames.length > 0 && ckNames.every(n => n === 'my_token') && ckNames[0].indexOf('crv_token') < 0,
      JSON.stringify(ckNames));

    const ckValue = 'my_token=' + String(setCookies(ckLogin)[0] || '').split('=').slice(1).join('=').replace(/;.*$/, '');
    const ckUse = await httpJsonAs(cp, 'GET', '/api/users/list', undefined, ckValue);
    await R.checkAsync('AUTH-10 cookieName：my_token 名下的会话可用于鉴权 → 200',
      ckUse.status === 200, '实测 ' + ckUse.status);

    const ckToken = ckValue.slice('my_token='.length);
    const badValue = await httpJsonAs(cp, 'GET', '/api/users/list', undefined, 'my_token=deadbeefdeadbeefdeadbeef');
    await R.checkAsync('AUTH-10 cookieName：名字对但值伪造 → 401（不是「名字对就放行」）',
      badValue.status === 401, '实测 ' + badValue.status);

    const legacyUse = await httpJsonAs(cp, 'GET', '/api/users/list', undefined, 'crv_token=' + ckToken);
    await R.checkAsync('AUTH-10 旧名兼容：同一 token 放进旧名 crv_token 仍被接受 → 200（升级后老用户不被强制重登）',
      legacyUse.status === 200, '实测 ' + legacyUse.status + ' ' + body(legacyUse).slice(0, 160));

    const portSuffix = await httpJsonAs(cp, 'GET', '/api/users/list', undefined, 'crv_token_' + cp + '=' + ckToken);
    await R.checkAsync('AUTH-10 旧名兼容：兼容的只有 crv_token 本身，端口后缀名 crv_token_<port> 不被认 → 401',
      portSuffix.status === 401, '实测 ' + portSuffix.status);

    const legacyRead = await apiFull(cp, 'GET', '/api/users/list', undefined, 'crv_token=' + ckToken);
    await R.checkAsync('AUTH-10 旧名兼容：旧名是「只读」—— 用旧名请求不会被回写成 crv_token 的 Set-Cookie',
      !setCookies(legacyRead).some(s => /^crv_token=/.test(String(s))), JSON.stringify(cookieNames(legacyRead)));

    const ckLogout = await apiFull(cp, 'POST', '/api/auth/logout', {}, ckValue);
    const logoutNames = cookieNames(ckLogout);
    await R.checkAsync('AUTH-10 cookieName：退出登录清的是 my_token 名（Max-Age=0 用的也是自定义名）',
      ckLogout.status === 200 && logoutNames.length > 0 && logoutNames.every(n => n === 'my_token') &&
      setCookies(ckLogout).every(s => /Max-Age=0/i.test(String(s))),
      JSON.stringify(setCookies(ckLogout)));

    // 多实例：同名 cookie 不串（会话在各自进程内），异名 cookie 也不串
    const custom2 = await startInstance({ register: false, config: 'auth:\n  cookieName: my_token' });
    instances.push(custom2);
    await httpJsonAs(custom2.port, 'POST', '/api/auth/register', { username: 'ck_owner_b', password: PWD }, '');
    const crossSame = await httpJsonAs(custom2.port, 'GET', '/api/users/list', undefined, 'my_token=' + ckToken);
    await R.checkAsync('AUTH-10 隔离：两个实例都配 my_token 时，A 的 token 在 B 上无效 → 401（会话不串）',
      crossSame.status === 401, '实测 ' + crossSame.status);

    const custom3 = await startInstance({ register: false, config: 'auth:\n  cookieName: other_token' });
    instances.push(custom3);
    await httpJsonAs(custom3.port, 'POST', '/api/auth/register', { username: 'ck_owner_c', password: PWD }, '');
    const crossDiff = await httpJsonAs(custom3.port, 'GET', '/api/users/list', undefined, 'my_token=' + ckToken);
    await R.checkAsync('AUTH-10 隔离：B 配 other_token 时，带 my_token 的请求在 B 上视为未登录 → 401（读取路径不串）',
      crossDiff.status === 401, '实测 ' + crossDiff.status);

    const defLogin = await apiFull(custom3.port, 'POST', '/api/auth/login', { username: 'ck_owner_c', password: PWD }, '');
    await R.checkAsync('AUTH-10 cookieName：每个实例只认自己配的名字（other_token 实例签名用 other_token）',
      cookieNames(defLogin).length === 1 && cookieNames(defLogin)[0] === 'other_token',
      JSON.stringify(cookieNames(defLogin)));

    const mainNames = cookieNames(await apiFull(port, 'POST', '/api/auth/login', { username: 'u7_owner', password: PWD }, ''));
    await R.checkAsync('AUTH-10 cookieName：未配 cookieName 的实例仍用「带端口」默认名 crv_token_<port>（自定义名不污染其他实例）',
      mainNames.length === 1 && mainNames[0] === 'crv_token_' + port, JSON.stringify(mainNames));
    closeSection('10 cookie 名与兼容');
  } finally {
    for (const i of instances) { try { i.stop(); } catch (e) { /* 实例已退出 */ } }
  }

  // ---------- 小节统计（给报告用，不参与断言） ----------
  console.log('\n  小节：' + sections.map(s => s.name + ' ' + s.pass + '/' + (s.pass + s.fail)).join(' · '));
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => {
  console.error('c14-auth-behavior 执行失败：', e && e.stack ? e.stack : e);
  for (const i of instances) { try { i.stop(); } catch (err) { /* 已退出 */ } }
  process.exit(2);
});
