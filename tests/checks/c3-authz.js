// tests/checks/c3-authz.js —— 角色权限全矩阵（五级角色 × 全部路由）
//
// 为什么需要这个文件：
//   过去「五级角色权限」只有 app/test/e2e_team.js 一个用例，而它在 tests/run-all.js 的 MANUAL 名单里
//   （发版从不跑）；覆盖清单又只按「cases 指向的文件存在」判覆盖，于是 AUTH-02 长期假绿。
//   本文件从 app/src/core/auth.js 的 ROUTE_PERMS **正推**矩阵：清点出来的每个路由 × 每个角色都要实测，
//   不靠人肉枚举，也不靠「文档说应该 403」。
//
// 断言口径（三条线，缺一条就等于没测）：
//   ① 未登录 → 401（公开接口除外，它们各有别的门槛，见第 3 节）
//   ② 角色 rank < 该路由最低角色 → 401/403
//   ③ 角色 rank ≥ 该路由最低角色 → 不是 401/403（200/400/404/500 都算通过：
//      那是业务参数问题，不是权限问题。请求体一律发 {}，只探权限、不追求业务成功）
//
// 注意两个「矩阵之外的真实门槛」，不处理就会假绿：
//   · /api/bench/*：权限表里 GET 全部缺省 viewer，但 api.js 的 benchGuard 另有「仅 owner + 开启开关」
//     双门禁 —— 所以本文件对 bench 路由取「权限表与 api 门禁的更严者」= owner（见 minRoleOf）。
//   · POST /api/auth/logout：不在 PUBLIC_APIS（未登录 401），但成功登出会**销毁该会话**。
//     若把它放进角色矩阵，第一个角色登出后其余全部 401 —— 那是矩阵自己制造的假红，故单独测。
//
// 零依赖：只用 node 内置模块 + tests/lib（不得 require 任何第三方包）。
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');

const H = require('../lib/harness');
const inv = require('../lib/inventory');
const { createRunner, startInstance, run } = H;

const R = createRunner('角色权限全矩阵（五级角色 × 全部路由）');

// ---------- 身份与清单 ----------
const ROLES = (inv.ROLES && inv.ROLES.length) ? inv.ROLES : ['viewer', 'developer', 'reviewer', 'admin', 'owner'];
const RANK = ROLES.reduce((a, r, i) => { a[r] = i; return a; }, {});
const PERMS = inv.permissions();
const ROUTES = inv.routes().exact;

// 匿名可访问的接口（server.js 的 PUBLIC_APIS）：真正的门槛另测，不做 401 断言。
// 注：/api/site/init 只在「站点尚未配置」时放行（引导必须在建账号之前），配置完成后回到权限矩阵，
//     所以它照常参与矩阵（实例已初始化 → 匿名 401、viewer 403、developer 放行）。
const PUBLIC_APIS = new Set([
  'GET /api/site/config', 'GET /api/auth/config', 'GET /api/version',
  'POST /api/auth/login', 'POST /api/auth/register', 'GET /api/auth/me',
  'POST /api/webhook/gitlab'
]);
// 会销毁会话的路由：不能进角色矩阵（否则矩阵自己把后面的身份全登出）
const SESSION_DESTROYING = new Set(['POST /api/auth/logout']);

// 评测台双门禁：api.js benchGuard「仅 owner + settings.benchEnabled」
const BENCH_PREFIX = '/api/bench/';

// 路由的真实最低角色 = 权限表（缺省 viewer）与 api 层额外门禁中更严的那个
function minRoleOf(method, p) {
  const need = PERMS[method + ' ' + p] || 'viewer';
  if (String(p).startsWith(BENCH_PREFIX)) return RANK.owner > RANK[need] ? 'owner' : need;
  return need;
}

// ---------- 带显式 cookie 的请求器 ----------
// 权限矩阵要**同时**持有五份会话，而 httpJson 用的是模块级单例 COOKIE（A 登录完 B 再登录就把 A 顶掉，
// 那样测出来的 403 可能是「没登录」而不是「角色不够」，是最容易假绿的一种）。
// 这里优先用 tests/lib/harness.js 的 httpJsonAs / login（本轮补齐的导出）；万一哪天导出被改回去，
// 就地兜底一份语义完全相同的实现，保证本用例不会整份崩掉。
function fallbackAs(port, method, p, body, cookie) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const headers = { 'Content-Type': 'application/json' };
    if (cookie) headers.Cookie = cookie;
    if (data) headers['Content-Length'] = Buffer.byteLength(data);
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers, timeout: 30000 }, res => {
      let raw = '';
      res.on('data', d => { raw += d; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch (e) { json = null; }   // 非 JSON（如 bench 报告 HTML）不影响状态码断言
        const sc = res.headers['set-cookie'];
        resolve({ status: res.statusCode, json, text: raw, cookie: sc && sc.length ? String(sc[0]).split(';')[0] : '' });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('请求超时 ' + method + ' ' + p)); });
    if (data) req.write(data);
    req.end();
  });
}
const httpAs = typeof H.httpJsonAs === 'function' ? H.httpJsonAs : fallbackAs;

// 权限探测：POST 一律 {}、GET 无 body（只探权限，不追求业务成功）
function probe(port, method, p, cookie) {
  return httpAs(port, method, p, method === 'GET' || method === 'HEAD' ? undefined : {}, cookie);
}

async function login(port, username, password) {
  if (typeof H.login === 'function') return H.login(port, username, password);
  const r = await httpAs(port, 'POST', '/api/auth/login', { username, password }, '');
  return r.cookie || '';
}

const denied = (status) => status === 401 || status === 403;
const ok = (status) => !denied(status);

// 本地建一个 git 仓库（用于 viewer 仓库白名单：越界必须被拒、白名单内必须可读）
function makeRepoAt(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const env = { GIT_AUTHOR_NAME: 'qa', GIT_AUTHOR_EMAIL: 'qa@qa', GIT_COMMITTER_NAME: 'qa', GIT_COMMITTER_EMAIL: 'qa@qa' };
  run('git', ['init', '-q', '-b', 'main'], { cwd: dir, env });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello authz\n');
  run('git', ['add', '.'], { cwd: dir, env });
  run('git', ['commit', '-q', '-m', 'init'], { cwd: dir, env });
  return dir;
}

// 每个小节的条数（报告里要按小节列）
const sections = [];
let mark = { pass: 0, fail: 0 };
function closeSection(name) {
  const s = R.stats();
  sections.push({ name, pass: s.pass - mark.pass, fail: s.fail - mark.fail });
  mark = { pass: s.pass, fail: s.fail };
}

const instances = [];
const PWD = 'qa-pass-123456';

(async () => {
  try {
    // ================= 0. 多身份准备 =================
    // register: false —— 不要 harness 预置的 argus_qa，首个注册者必须由本文件造（owner 引导本身也要断言）
    const inst = await startInstance({ register: false });
    instances.push(inst);
    const port = inst.port;
    const CK = {};

    const reg = await httpAs(port, 'POST', '/api/auth/register', { username: 'authz_owner', password: PWD, displayName: '所有者' }, '');
    await R.checkAsync('首个注册者成为 owner（用户表为空 → 引导）',
      reg.status === 200 && reg.json && reg.json.user && reg.json.user.role === 'owner',
      '实测 ' + reg.status + ' ' + String(reg.text).slice(0, 160));
    CK.owner = reg.cookie;

    // 首个账号建好后，默认配置下自助注册即关闭（v2.6.33 语义）：后续账号只能由 owner 创建
    const cfgAfter = await httpAs(port, 'GET', '/api/auth/config', undefined, '');
    await R.checkAsync('引导完成后 needSetup=false 且默认关闭自助注册',
      cfgAfter.status === 200 && cfgAfter.json.needSetup === false && cfgAfter.json.allowSignup === false,
      '实测 ' + cfgAfter.text.slice(0, 160));

    for (const role of ['admin', 'reviewer', 'developer', 'viewer']) {
      const username = 'authz_' + role;
      const c = await httpAs(port, 'POST', '/api/users/create', { username, password: PWD, role, displayName: role + '账号' }, CK.owner);
      await R.checkAsync('owner 创建 ' + role + ' 账号 → 200 且角色正确',
        c.status === 200 && c.json && c.json.user && c.json.user.role === role,
        '实测 ' + c.status + ' ' + String(c.text).slice(0, 160));
      CK[role] = await login(port, username, PWD);
      await R.checkAsync(role + ' 账号能独立登录（拿到自己的会话 cookie）', !!CK[role], '登录未返回 cookie');
    }

    // 五份会话必须同时在手：任何一份缺失，后面的矩阵都会退化成「未登录 401」的假红
    const missing = ROLES.filter(r => !CK[r]);
    await R.checkAsync('五个身份同时持有独立会话（owner/admin/reviewer/developer/viewer）',
      missing.length === 0, '缺会话：' + missing.join('、'));
    // cookie 名带端口（v2.15.6：浏览器 cookie 不按端口隔离，同名会互相顶下线）
    await R.checkAsync('会话 cookie 名带端口（crv_token_<port>）',
      String(CK.owner).split('=')[0] === 'crv_token_' + port, '实测 cookie 名 ' + String(CK.owner).split('=')[0]);
    closeSection('0 多身份准备');

    // ================= 1. 评测台双门禁（owner + benchEnabled） =================
    // 必须在矩阵之前测「没开启」的状态，然后把开关打开，好让矩阵里 owner 的 bench 行能通过。
    const benchRoutes = ROUTES.filter(r => r.path.startsWith(BENCH_PREFIX));
    await R.checkAsync('评测台路由全部按 owner 口径推导（权限表 + api 双门禁）',
      benchRoutes.length > 0 && benchRoutes.every(r => minRoleOf(r.method, r.path) === 'owner'),
      benchRoutes.filter(r => minRoleOf(r.method, r.path) !== 'owner').map(r => r.method + ' ' + r.path).join('、'));

    const bOff1 = await probe(port, 'GET', '/api/bench/options', CK.owner);
    await R.checkAsync('评测台未开启：owner GET /api/bench/options → 403（开关门禁）', bOff1.status === 403,
      '实测 ' + bOff1.status + ' ' + String(bOff1.text).slice(0, 120));
    const bOff2 = await probe(port, 'POST', '/api/bench/label', CK.owner);
    await R.checkAsync('评测台未开启：owner POST /api/bench/label → 403（GET/POST 都要拦）', bOff2.status === 403,
      '实测 ' + bOff2.status + ' ' + String(bOff2.text).slice(0, 120));
    const bOff3 = await probe(port, 'GET', '/api/bench/options', '');
    await R.checkAsync('评测台未开启：匿名 GET /api/bench/options → 401', bOff3.status === 401, '实测 ' + bOff3.status);

    const enable = await httpAs(port, 'POST', '/api/settings', { benchEnabled: true }, CK.owner);
    await R.checkAsync('owner 打开评测台开关（POST /api/settings benchEnabled=true）→ 200', enable.status === 200,
      '实测 ' + enable.status + ' ' + String(enable.text).slice(0, 120));

    const bOn1 = await probe(port, 'GET', '/api/bench/options', CK.owner);
    await R.checkAsync('开启后：owner GET /api/bench/options → 200', bOn1.status === 200,
      '实测 ' + bOn1.status + ' ' + String(bOn1.text).slice(0, 120));
    const bOn2 = await probe(port, 'GET', '/api/bench/list', CK.owner);
    await R.checkAsync('开启后：owner GET /api/bench/list → 200', bOn2.status === 200, '实测 ' + bOn2.status);
    // 关键回归点：/api/bench/label 此前漏配权限 → 落到缺省 viewer，任何登录用户都能改 owner 的评测台
    const bOn3 = await probe(port, 'POST', '/api/bench/label', CK.admin);
    await R.checkAsync('开启后：admin POST /api/bench/label → 403（v2.15.20 补的 owner 权限生效）', bOn3.status === 403,
      '实测 ' + bOn3.status + ' ' + String(bOn3.text).slice(0, 120));
    const bOn4 = await probe(port, 'GET', '/api/bench/options', CK.admin);
    await R.checkAsync('开启后：admin GET /api/bench/options → 403（非 owner 一律拦）', bOn4.status === 403, '实测 ' + bOn4.status);
    const bOn5 = await probe(port, 'GET', '/api/bench/reviews', CK.reviewer);
    await R.checkAsync('开启后：reviewer GET /api/bench/reviews → 403', bOn5.status === 403, '实测 ' + bOn5.status);
    closeSection('1 评测台双门禁');

    // ================= 2. 旅程权限（读 viewer / 写 developer） =================
    const JKEY = '0123456789abcdef';   // 合法格式（16 位小写十六进制）、但不存在的产物
    const jReadV = await httpAs(port, 'GET', '/api/journey?key=' + JKEY, undefined, CK.viewer);
    await R.checkAsync('旅程读：viewer GET /api/journey → 200（评审产物只读视图）', jReadV.status === 200,
      '实测 ' + jReadV.status + ' ' + String(jReadV.text).slice(0, 120));
    const jReadD = await httpAs(port, 'GET', '/api/journey?key=' + JKEY, undefined, CK.developer);
    await R.checkAsync('旅程读：developer GET /api/journey → 200', jReadD.status === 200, '实测 ' + jReadD.status);
    // v2.20.4：/api/journey 进了「访客只读」白名单（深链页要显示旅程），匿名不再是 401。
    // 但边界不变：只能读自己手上那个 key，读不到别的东西（全站枚举见 3b 节）。
    const jAnon = await httpAs(port, 'GET', '/api/journey?key=' + JKEY, undefined, '');
    await R.checkAsync('旅程读：匿名 GET /api/journey → 放行到业务层（访客只读，不是 401）',
      jAnon.status !== 401, '实测 ' + jAnon.status + ' ' + String(jAnon.text).slice(0, 100));

    for (const sub of ['generate', 'order', 'progress']) {
      const v = await httpAs(port, 'POST', '/api/journey/' + sub, {}, CK.viewer);
      await R.checkAsync('旅程写：viewer POST /api/journey/' + sub + ' → 403（只读访客不能改旅程）', v.status === 403,
        '实测 ' + v.status + ' ' + String(v.text).slice(0, 120));
    }
    const jGen = await httpAs(port, 'POST', '/api/journey/generate', {}, CK.developer);
    await R.checkAsync('旅程写：developer POST /api/journey/generate → 放行（非 401/403）', ok(jGen.status),
      '实测 ' + jGen.status + ' ' + String(jGen.text).slice(0, 120));
    const jOrd = await httpAs(port, 'POST', '/api/journey/order', { key: JKEY, order: [] }, CK.developer);
    await R.checkAsync('旅程写：developer POST /api/journey/order → 放行（非 401/403）', ok(jOrd.status),
      '实测 ' + jOrd.status + ' ' + String(jOrd.text).slice(0, 120));
    const jProg = await httpAs(port, 'POST', '/api/journey/progress', { key: JKEY, visited: ['deadbeef'] }, CK.developer);
    await R.checkAsync('旅程写：developer POST /api/journey/progress → 放行（非 401/403）', ok(jProg.status),
      '实测 ' + jProg.status + ' ' + String(jProg.text).slice(0, 120));
    const jOrdR = await httpAs(port, 'POST', '/api/journey/order', { key: JKEY, order: [] }, CK.reviewer);
    await R.checkAsync('旅程写：reviewer POST /api/journey/order → 放行（rank ≥ developer）', ok(jOrdR.status),
      '实测 ' + jOrdR.status);
    closeSection('2 旅程权限');

    // ================= 3. 匿名（未登录）× 全部路由 = 401 =================
    // v2.20.4：新增一类「访客只读」（从 GitLab 深链点进来的未登录用户）。
    // 它们**故意**不再 401 —— 但边界必须更窄：只能读自己带 key 的那一份，
    // 且不能写。所以这里从 401 矩阵里排除，另加一组「访客越界必须被拒」的断言（见 3b）。
    const GUEST_READ = new Set([
      'POST /api/gitlab/open', 'GET /api/store', 'GET /api/comments',
      'GET /api/job', 'GET /api/jobs', 'GET /api/files', 'GET /api/code', 'GET /api/journey',
      // v2.22.0（旅程优化 §7.5.1）：独立总览页的数据，与 GET /api/journey 同级只读
      'GET /api/journey/view'
    ]);
    const matrixRoutes = ROUTES.filter(r => {
      const k = r.method + ' ' + r.path;
      return !PUBLIC_APIS.has(k) && !GUEST_READ.has(k);
    });
    await R.checkAsync('清点到的路由数 ≥ 80（矩阵覆盖分母，防清点器失效导致空跑）', matrixRoutes.length >= 80,
      '实测 ' + matrixRoutes.length + ' 条');
    for (const route of matrixRoutes) {
      const k = route.method + ' ' + route.path;
      const r = await probe(port, route.method, route.path, '');
      const denied = k === 'POST /api/gitlab/instances/adopt' ? 403 : 401;
      await R.checkAsync('匿名 ' + k + ' → ' + denied, r.status === denied, '实测 ' + r.status + ' ' + String(r.text).slice(0, 120));
    }
    closeSection('3 匿名 401');

    // ================= 3b. 访客只读的边界：能读、不能写、读不到「全站」 =================
    // 这一节的存在理由：把「放行」写成断言，否则以后谁都能以「反正是只读」为由继续放宽。
    {
      const anonOpen = await probe(port, 'POST', '/api/gitlab/open', { key: '0123456789abcdef' });
      await R.checkAsync('访客-读：匿名开一份不存在的 MR 产物 → 不是 401（门禁放行，交给业务判 404）',
        anonOpen.status !== 401, '实测 ' + anonOpen.status + ' ' + String(anonOpen.text).slice(0, 100));
      const anonStore = await probe(port, 'GET', '/api/store?key=0123456789abcdef', undefined);
      await R.checkAsync('访客-读：匿名读产物 → 不是 401', anonStore.status !== 401, '实测 ' + anonStore.status);
      // 旅程总览（v2.22.0）：深链点开总览页时未登录也要看得到，但只能看手上那个 key
      const anonView = await probe(port, 'GET', '/api/journey/view?key=0123456789abcdef', undefined);
      await R.checkAsync('访客-读：匿名读旅程总览 → 不是 401（总览页给未登录深链用户看）',
        anonView.status !== 401, '实测 ' + anonView.status + ' ' + String(anonView.text).slice(0, 100));
      // 关键边界：全站级读接口仍然严格 401（访客只知道手上那个 key，不能枚举站点内容）
      for (const p of ['/api/history', '/api/repos', '/api/settings', '/api/gitlab/projects', '/api/users/list', '/api/presets', '/api/reports']) {
        const r = await probe(port, 'GET', p, undefined);
        await R.checkAsync('访客-边界：匿名 GET ' + p + ' → 401（不能借只读枚举全站）', r.status === 401,
          '实测 ' + r.status + ' ' + String(r.text).slice(0, 100));
      }
      // 关键边界：写接口一个都不能过
      for (const [m, p] of [['POST', '/api/generate'], ['POST', '/api/findings/generate'], ['POST', '/api/findings/act'],
        ['POST', '/api/comments/add'], ['POST', '/api/gitlab/push'], ['POST', '/api/store/clear'], ['POST', '/api/settings']]) {
        const r = await probe(port, m, p, {});
        await R.checkAsync('访客-边界：匿名 ' + m + ' ' + p + ' → 401（只读就是只读）', r.status === 401,
          '实测 ' + r.status + ' ' + String(r.text).slice(0, 100));
      }
    }
    closeSection('3b 访客只读边界');

    // ================= 4. 五级角色 × 全部路由（正推矩阵） =================
    if (missing.length) {
      R.skipCase('五级角色 × 全部路由矩阵', '身份准备失败，缺会话：' + missing.join('、'));
    } else {
      for (const route of matrixRoutes) {
        const k = route.method + ' ' + route.path;
        const min = minRoleOf(route.method, route.path);
        if (SESSION_DESTROYING.has(k)) {
          // 登出会销毁会话，放进循环会把它后面所有身份变成 401（矩阵自己制造的假红）→ 第 5 节单独测
          R.skipCase(k + ' 的角色矩阵', '会销毁会话，见第 5 节「公开接口的真正门槛」');
          continue;
        }
        for (const role of ROLES) {
          const shouldPass = RANK[role] >= RANK[min];
          const r = await probe(port, route.method, route.path, CK[role]);
          await R.checkAsync(
            k + ' → ' + role + '（最低 ' + min + '）',
            shouldPass ? ok(r.status) : denied(r.status),
            shouldPass
              ? '期望放行（' + role + ' ≥ ' + min + '），实测 ' + r.status + ' ' + String(r.text).slice(0, 120)
              : '期望 403/401（' + role + ' < ' + min + '），实测 ' + r.status + ' ' + String(r.text).slice(0, 160)
          );
        }
      }
    }
    closeSection('4 角色 × 路由矩阵');

    // ================= 5. 公开接口的真正门槛 =================
    // 这些接口匿名可访问，所以「不做 401 断言」= 必须逐个断言它自己那道门。
    const loginBad = await httpAs(port, 'POST', '/api/auth/login', { username: 'authz_owner', password: 'wrong-password' }, '');
    await R.checkAsync('公开-登录：错密码 → 401', loginBad.status === 401, '实测 ' + loginBad.status);
    const loginOk = await httpAs(port, 'POST', '/api/auth/login', { username: 'authz_viewer', password: PWD }, '');
    await R.checkAsync('公开-登录：正确密码 → 200 且下发会话 cookie',
      loginOk.status === 200 && !!loginOk.cookie, '实测 ' + loginOk.status + ' cookie=' + (loginOk.cookie ? 'y' : 'n'));

    const reg2 = await httpAs(port, 'POST', '/api/auth/register', { username: 'authz_intruder', password: PWD }, '');
    await R.checkAsync('公开-注册：已有账号且 allowSignup=false 时 → 400 拒绝', reg2.status === 400,
      '实测 ' + reg2.status + ' ' + String(reg2.text).slice(0, 140));
    await R.checkAsync('公开-注册：拒绝文案可读（注册已关闭/联系管理员）',
      !!(reg2.json && /注册已关闭/.test(String(reg2.json.error || ''))), '实测 ' + String(reg2.text).slice(0, 140));

    const meAnon = await httpAs(port, 'GET', '/api/auth/me', undefined, '');
    await R.checkAsync('公开-身份：匿名 GET /api/auth/me → 200 且 user=null（前端据此弹登录框）',
      meAnon.status === 200 && meAnon.json && meAnon.json.user === null, '实测 ' + String(meAnon.text).slice(0, 140));
    const meOwner = await httpAs(port, 'GET', '/api/auth/me', undefined, CK.owner);
    await R.checkAsync('公开-身份：owner GET /api/auth/me → 200 且回自己',
      meOwner.status === 200 && meOwner.json && meOwner.json.user && meOwner.json.user.role === 'owner',
      '实测 ' + String(meOwner.text).slice(0, 140));

    const hookAnon = await httpAs(port, 'POST', '/api/webhook/gitlab', {}, '');
    await R.checkAsync('公开-webhook：无令牌 → 401（未配置 webhookSecret 时入口关闭）', hookAnon.status === 401,
      '实测 ' + hookAnon.status + ' ' + String(hookAnon.text).slice(0, 140));

    // 登出：不在 PUBLIC_APIS（所以匿名 401），成功登出必须立刻销毁会话
    const logoutAnon = await httpAs(port, 'POST', '/api/auth/logout', {}, '');
    await R.checkAsync('公开-登出：无会话 → 401（真实门槛是「需要登录」，不是匿名放行）', logoutAnon.status === 401,
      '实测 ' + logoutAnon.status);
    const tmpCk = await login(port, 'authz_viewer', PWD);
    const logoutOk = await httpAs(port, 'POST', '/api/auth/logout', {}, tmpCk);
    await R.checkAsync('公开-登出：有效会话 → 200', logoutOk.status === 200, '实测 ' + logoutOk.status);
    const afterLogout = await httpAs(port, 'GET', '/api/users/list', undefined, tmpCk);
    await R.checkAsync('公开-登出：登出后同一 cookie 立刻失效 → 401', afterLogout.status === 401, '实测 ' + afterLogout.status);
    const logoutAgain = await httpAs(port, 'POST', '/api/auth/logout', {}, tmpCk);
    await R.checkAsync('公开-登出：重复登出给出明确状态（幂等：401/200，不 5xx）',
      logoutAgain.status === 401 || logoutAgain.status === 200, '实测 ' + logoutAgain.status);
    // viewer 的正式会话没被动过（上面用的是重新登录出来的临时 cookie）
    const viewerStill = await httpAs(port, 'GET', '/api/users/list', undefined, CK.viewer);
    await R.checkAsync('公开-登出：只销毁被登出的那把会话（viewer 原会话仍有效）', viewerStill.status === 200,
      '实测 ' + viewerStill.status);

    // 只读仓库接口的门槛：viewer 只能读 codeDir 之内（AUTH-03 的兄弟口径），developer 不受限
    const outside = makeRepoAt(path.join(inst.dir, 'outside-repo'));
    const inside = makeRepoAt(path.join(inst.dir, 'data', 'repos', 'inside-repo'));
    const repoViewerIn = await httpAs(port, 'POST', '/api/repo', { repo: inside }, CK.viewer);
    await R.checkAsync('只读-repo：viewer 读 codeDir 内的仓库 → 200（读操作，不是 403）',
      repoViewerIn.status === 200, '实测 ' + repoViewerIn.status + ' ' + String(repoViewerIn.text).slice(0, 140));
    const repoViewerOut = await httpAs(port, 'POST', '/api/repo', { repo: outside }, CK.viewer);
    await R.checkAsync('只读-repo：viewer 读 codeDir 外的仓库 → 被拒（400/403）', denied(repoViewerOut.status) || repoViewerOut.status === 400,
      '实测 ' + repoViewerOut.status + ' ' + String(repoViewerOut.text).slice(0, 140));
    await R.checkAsync('只读-repo：越界拒绝文案点明「只能在代码克隆目录内」',
      !!(repoViewerOut.json && /代码克隆目录/.test(String(repoViewerOut.json.error || ''))),
      '实测 ' + String(repoViewerOut.text).slice(0, 140));
    const repoDevOut = await httpAs(port, 'POST', '/api/repo', { repo: outside }, CK.developer);
    await R.checkAsync('只读-repo：developer 不受白名单约束（越界仓库也能读）→ 200',
      repoDevOut.status === 200 && repoDevOut.json && Array.isArray(repoDevOut.json.branches),
      '实测 ' + repoDevOut.status + ' ' + String(repoDevOut.text).slice(0, 140));
    const filesViewerOut = await httpAs(port, 'POST', '/api/files', { repo: outside, base: 'main', target: 'main', paths: ['a.txt'] }, CK.viewer);
    await R.checkAsync('只读-files：viewer 取越界仓库的文件 → 被拒（400/403）', denied(filesViewerOut.status) || filesViewerOut.status === 400,
      '实测 ' + filesViewerOut.status + ' ' + String(filesViewerOut.text).slice(0, 140));
    const filesDevOut = await httpAs(port, 'POST', '/api/files', { repo: outside, base: 'main', target: 'main', paths: ['a.txt'] }, CK.developer);
    await R.checkAsync('只读-files：developer 取越界仓库文件 → 200', filesDevOut.status === 200,
      '实测 ' + filesDevOut.status + ' ' + String(filesDevOut.text).slice(0, 140));
    closeSection('5 公开接口门槛');

    // ================= 6. 账号生命周期（创建/改角色/停用/删除） =================
    const byName = (list, name) => (list || []).find(u => u.username === name) || {};
    const listNow = async () => {
      const r = await httpAs(port, 'GET', '/api/users/list', undefined, CK.owner);
      return r.json && r.json.users ? r.json.users : [];
    };

    const cTmp = await httpAs(port, 'POST', '/api/users/create', { username: 'authz_tmp1', password: PWD, role: 'viewer' }, CK.owner);
    await R.checkAsync('生命周期-创建：owner 建 viewer（不填 displayName）→ 200，displayName 缺省为用户名',
      cTmp.status === 200 && cTmp.json.user.displayName === 'authz_tmp1', '实测 ' + String(cTmp.text).slice(0, 160));
    const cTmpNamed = await httpAs(port, 'POST', '/api/users/create',
      { username: 'authz_tmp2', password: PWD, role: 'viewer', displayName: '临时二号' }, CK.owner);
    await R.checkAsync('生命周期-创建：displayName 可选（填了就用填的）',
      cTmpNamed.status === 200 && cTmpNamed.json.user.displayName === '临时二号', '实测 ' + String(cTmpNamed.text).slice(0, 160));
    const cDup = await httpAs(port, 'POST', '/api/users/create', { username: 'authz_tmp1', password: PWD, role: 'viewer' }, CK.owner);
    await R.checkAsync('生命周期-创建：重复用户名 → 400 且 code=USERNAME_TAKEN（前端据此引导去登录）',
      cDup.status === 400 && cDup.json && cDup.json.code === 'USERNAME_TAKEN', '实测 ' + String(cDup.text).slice(0, 160));
    const cShortPwd = await httpAs(port, 'POST', '/api/users/create', { username: 'authz_tmp3', password: '123', role: 'viewer' }, CK.owner);
    await R.checkAsync('生命周期-创建：密码不足 6 位 → 400 且文案可读',
      cShortPwd.status === 400 && !!(cShortPwd.json && /密码至少 6 位/.test(String(cShortPwd.json.error))),
      '实测 ' + String(cShortPwd.text).slice(0, 160));
    const cBadRole = await httpAs(port, 'POST', '/api/users/create', { username: 'authz_tmp4', password: PWD, role: 'superuser' }, CK.owner);
    await R.checkAsync('生命周期-创建：未知角色 → 400 且文案带角色名',
      cBadRole.status === 400 && !!(cBadRole.json && /未知角色/.test(String(cBadRole.json.error))),
      '实测 ' + String(cBadRole.text).slice(0, 160));
    const cBadName = await httpAs(port, 'POST', '/api/users/create', { username: 'a', password: PWD, role: 'viewer' }, CK.owner);
    await R.checkAsync('生命周期-创建：用户名不合法（1 位）→ 400（规则与文案同源）',
      cBadName.status === 400 && !!(cBadName.json && /2~32/.test(String(cBadName.json.error))),
      '实测 ' + String(cBadName.text).slice(0, 160));

    // 提权：admin 只能管到 reviewer，不能造 admin/owner
    const admCreateOwner = await httpAs(port, 'POST', '/api/users/create', { username: 'authz_evil1', password: PWD, role: 'owner' }, CK.admin);
    await R.checkAsync('生命周期-提权：admin 创建 owner → 400 拒绝（需要所有者操作）',
      admCreateOwner.status === 400, '实测 ' + admCreateOwner.status + ' ' + String(admCreateOwner.text).slice(0, 160));
    const admCreateAdmin = await httpAs(port, 'POST', '/api/users/create', { username: 'authz_evil2', password: PWD, role: 'admin' }, CK.admin);
    await R.checkAsync('生命周期-提权：admin 创建 admin → 400 拒绝', admCreateAdmin.status === 400,
      '实测 ' + admCreateAdmin.status + ' ' + String(admCreateAdmin.text).slice(0, 160));
    const admCreateRev = await httpAs(port, 'POST', '/api/users/create', { username: 'authz_tmp5', password: PWD, role: 'reviewer' }, CK.admin);
    await R.checkAsync('生命周期-授权：admin 创建 reviewer → 200（admin 可管到 reviewer）', admCreateRev.status === 200,
      '实测 ' + admCreateRev.status + ' ' + String(admCreateRev.text).slice(0, 160));

    for (const role of ['reviewer', 'developer', 'viewer']) {
      const r = await httpAs(port, 'POST', '/api/users/create', { username: 'authz_x_' + role, password: PWD, role: 'viewer' }, CK[role]);
      await R.checkAsync('生命周期-越权：' + role + ' 调 POST /api/users/create → 403', r.status === 403,
        '实测 ' + r.status + ' ' + String(r.text).slice(0, 120));
    }
    const admDelete = await httpAs(port, 'POST', '/api/users/delete', { id: byName(await listNow(), 'authz_tmp1').id }, CK.admin);
    await R.checkAsync('生命周期-越权：admin 调 POST /api/users/delete → 403（删除只归 owner）', admDelete.status === 403,
      '实测 ' + admDelete.status + ' ' + String(admDelete.text).slice(0, 120));

    // 改角色
    const tmp2 = byName(await listNow(), 'authz_tmp2');
    const upRole = await httpAs(port, 'POST', '/api/users/update', { id: tmp2.id, role: 'reviewer' }, CK.owner);
    await R.checkAsync('生命周期-改角色：owner 把 tmp2 从 viewer 提到 reviewer → 200 且回传新角色',
      upRole.status === 200 && upRole.json.user.role === 'reviewer', '实测 ' + String(upRole.text).slice(0, 160));
    const upRoleSeen = byName(await listNow(), 'authz_tmp2');
    await R.checkAsync('生命周期-改角色：用户表里生效（列表显示 reviewer）', upRoleSeen.role === 'reviewer',
      '实测 ' + JSON.stringify(upRoleSeen));

    // 停用 → 旧 cookie 立刻 401
    const tmp2Ck = await login(port, 'authz_tmp2', PWD);
    await R.checkAsync('生命周期-停用：tmp2 登录可用（停用前）',
      (await httpAs(port, 'GET', '/api/users/list', undefined, tmp2Ck)).status === 200, '登录后不可用');
    const upDisable = await httpAs(port, 'POST', '/api/users/update', { id: tmp2.id, disabled: true }, CK.owner);
    await R.checkAsync('生命周期-停用：owner 停用 tmp2 → 200', upDisable.status === 200, '实测 ' + String(upDisable.text).slice(0, 140));
    const tmp2After = await httpAs(port, 'GET', '/api/users/list', undefined, tmp2Ck);
    await R.checkAsync('生命周期-停用：停用后旧 cookie 立刻 401（不等过期）', tmp2After.status === 401, '实测 ' + tmp2After.status);
    const tmp2Relogin = await httpAs(port, 'POST', '/api/auth/login', { username: 'authz_tmp2', password: PWD }, '');
    await R.checkAsync('生命周期-停用：停用后连登录也进不来 → 401', tmp2Relogin.status === 401, '实测 ' + tmp2Relogin.status);

    // 重置密码：旧密码失效、新密码可用
    const tmp1 = byName(await listNow(), 'authz_tmp1');
    const upPwd = await httpAs(port, 'POST', '/api/users/update', { id: tmp1.id, password: 'new-pass-987654' }, CK.owner);
    await R.checkAsync('生命周期-重置密码：owner 改 tmp1 密码 → 200', upPwd.status === 200, '实测 ' + String(upPwd.text).slice(0, 140));
    const oldPwdLogin = await httpAs(port, 'POST', '/api/auth/login', { username: 'authz_tmp1', password: PWD }, '');
    await R.checkAsync('生命周期-重置密码：旧密码登录 → 401', oldPwdLogin.status === 401, '实测 ' + oldPwdLogin.status);
    const newPwdLogin = await httpAs(port, 'POST', '/api/auth/login', { username: 'authz_tmp1', password: 'new-pass-987654' }, '');
    await R.checkAsync('生命周期-重置密码：新密码登录 → 200', newPwdLogin.status === 200, '实测 ' + newPwdLogin.status);

    // 删除
    const delTmp2 = await httpAs(port, 'POST', '/api/users/delete', { id: tmp2.id }, CK.owner);
    await R.checkAsync('生命周期-删除：owner 删除 tmp2 → 200', delTmp2.status === 200, '实测 ' + String(delTmp2.text).slice(0, 140));
    await R.checkAsync('生命周期-删除：删掉的账号从列表消失', !byName(await listNow(), 'authz_tmp2').id, '仍在列表里');
    const delLogin = await httpAs(port, 'POST', '/api/auth/login', { username: 'authz_tmp2', password: PWD }, '');
    await R.checkAsync('生命周期-删除：已删除账号登录 → 401', delLogin.status === 401, '实测 ' + delLogin.status);

    // 自保护
    const ownerRow = byName(await listNow(), 'authz_owner');
    const delSelf = await httpAs(port, 'POST', '/api/users/delete', { id: ownerRow.id }, CK.owner);
    await R.checkAsync('生命周期-自保护：owner 删除自己 → 400「不能删除自己」',
      delSelf.status === 400 && !!(delSelf.json && /不能删除自己/.test(String(delSelf.json.error))),
      '实测 ' + String(delSelf.text).slice(0, 140));
    const demoteSelf = await httpAs(port, 'POST', '/api/users/update', { id: ownerRow.id, role: 'admin' }, CK.owner);
    await R.checkAsync('生命周期-自保护：owner 给自己降级 → 400（先有另一个所有者）',
      demoteSelf.status === 400 && !!(demoteSelf.json && /所有者不能降级自己/.test(String(demoteSelf.json.error))),
      '实测 ' + String(demoteSelf.text).slice(0, 140));
    const owner2 = await httpAs(port, 'POST', '/api/users/create', { username: 'authz_owner2', password: PWD, role: 'owner' }, CK.owner);
    await R.checkAsync('生命周期-创建：owner 可以再建一个 owner → 200', owner2.status === 200,
      '实测 ' + String(owner2.text).slice(0, 140));
    const delOwner2 = await httpAs(port, 'POST', '/api/users/delete', { id: owner2.json && owner2.json.user && owner2.json.user.id }, CK.owner);
    await R.checkAsync('生命周期-自保护：连 owner 也不能删除所有者 → 400「不能删除所有者」',
      delOwner2.status === 400 && !!(delOwner2.json && /不能删除所有者/.test(String(delOwner2.json.error))),
      '实测 ' + String(delOwner2.text).slice(0, 140));
    closeSection('6 账号生命周期');

    // ================= 7. 注册与首次引导（另一个实例：allowSignup=true） =================
    // 关键回归：首个引导完成后，**第二个注册者绝不能成为 owner**（历史事故：任谁注册都是所有者）
    const signup = await startInstance({ register: false, config: 'auth:\n  allowSignup: true' });
    instances.push(signup);
    const sp = signup.port;
    const first = await httpAs(sp, 'POST', '/api/auth/register', { username: 'boot_first', password: PWD }, '');
    await R.checkAsync('引导：空站首个注册者 = owner', first.status === 200 && first.json.user.role === 'owner',
      '实测 ' + String(first.text).slice(0, 160));
    const second = await httpAs(sp, 'POST', '/api/auth/register', { username: 'boot_second', password: PWD }, '');
    await R.checkAsync('引导：allowSignup=true 时第二个注册者成功注册', second.status === 200,
      '实测 ' + second.status + ' ' + String(second.text).slice(0, 160));
    await R.checkAsync('引导：第二个注册者**不是** owner（只能是低权角色）',
      second.status === 200 && second.json.user.role !== 'owner', '实测角色 ' + (second.json && second.json.user && second.json.user.role));
    await R.checkAsync('引导：第二个注册者是 developer（按代码口径）',
      second.status === 200 && second.json.user.role === 'developer', '实测角色 ' + (second.json && second.json.user && second.json.user.role));
    const cfgOpen = await httpAs(sp, 'GET', '/api/auth/config', undefined, '');
    await R.checkAsync('引导：allowSignup=true 时 config 如实回报开放注册',
      cfgOpen.status === 200 && cfgOpen.json.allowSignup === true && cfgOpen.json.needSetup === false,
      '实测 ' + String(cfgOpen.text).slice(0, 140));
    const regShort = await httpAs(sp, 'POST', '/api/auth/register', { username: 'boot_short', password: '12345' }, '');
    await R.checkAsync('引导-校验：注册密码不足 6 位 → 400 且文案可读',
      regShort.status === 400 && !!(regShort.json && /密码至少 6 位/.test(String(regShort.json.error))),
      '实测 ' + String(regShort.text).slice(0, 140));
    const regDup = await httpAs(sp, 'POST', '/api/auth/register', { username: 'boot_first', password: PWD }, '');
    await R.checkAsync('引导-校验：注册重名 → 400 且 code=USERNAME_TAKEN',
      regDup.status === 400 && regDup.json && regDup.json.code === 'USERNAME_TAKEN', '实测 ' + String(regDup.text).slice(0, 140));

    // --- 提权探测（一次性实例：这里会把 owner 弄坏，绝不放在主实例上） ---
    const spOwner = first.cookie;
    const spAdminC = await httpAs(sp, 'POST', '/api/users/create', { username: 'boot_admin', password: PWD, role: 'admin' }, spOwner);
    await R.checkAsync('提权探测：先由 owner 建一个 admin（前提成立）', spAdminC.status === 200, '实测 ' + spAdminC.status);
    const spAdmin2C = await httpAs(sp, 'POST', '/api/users/create', { username: 'boot_admin2', password: PWD, role: 'admin' }, spOwner);
    await R.checkAsync('提权探测：再建第二个 admin（用于验证「admin 也不能停用另一个 admin」）',
      spAdmin2C.status === 200, '实测 ' + spAdmin2C.status);
    const spAdmin = await login(sp, 'boot_admin', PWD);
    const spUsers = await httpAs(sp, 'GET', '/api/users/list', undefined, spOwner);
    const byNameSp = (name) => (spUsers.json && spUsers.json.users || []).find(u => u.username === name) || {};
    const spOwnerRow = byNameSp('boot_first');
    const admDisableOwner = await httpAs(sp, 'POST', '/api/users/update', { id: spOwnerRow.id, disabled: true }, spAdmin);
    await R.checkAsync('提权：admin 停用 owner 必须被拒（400/403）—— admin 只能管到 reviewer',
      denied(admDisableOwner.status) || admDisableOwner.status === 400,
      '实测 ' + admDisableOwner.status + ' ' + String(admDisableOwner.text).slice(0, 200));
    const admResetOwnerPwd = await httpAs(sp, 'POST', '/api/users/update', { id: spOwnerRow.id, password: 'hijack-123456' }, spAdmin);
    await R.checkAsync('提权：admin 重置 owner 密码必须被拒（400/403）',
      denied(admResetOwnerPwd.status) || admResetOwnerPwd.status === 400,
      '实测 ' + admResetOwnerPwd.status + ' ' + String(admResetOwnerPwd.text).slice(0, 200));
    const admDisableAdmin = await httpAs(sp, 'POST', '/api/users/update', { id: byNameSp('boot_admin2').id, disabled: true }, spAdmin);
    await R.checkAsync('提权：admin 停用另一个 admin 必须被拒（同级不能互相处置）',
      denied(admDisableAdmin.status) || admDisableAdmin.status === 400,
      '实测 ' + admDisableAdmin.status + ' ' + String(admDisableAdmin.text).slice(0, 200));
    const ownerStillOld = await httpAs(sp, 'POST', '/api/auth/login', { username: 'boot_first', password: PWD }, '');
    await R.checkAsync('提权：owner 原密码仍可登录（账号未被 admin 劫持/停用）',
      ownerStillOld.status === 200, '实测 ' + ownerStillOld.status + ' ' + String(ownerStillOld.text).slice(0, 200));

    // 预置所有者（config auth.owner）跳过引导
    const preset = await startInstance({ register: false, config: 'auth:\n  owner:\n    username: preset_root\n    password: preset-pass-123' });
    instances.push(preset);
    const presetCfg = await httpAs(preset.port, 'GET', '/api/auth/config', undefined, '');
    await R.checkAsync('预置所有者：auth.owner 配好后 needSetup=false（不再弹「创建所有者账号」）',
      presetCfg.status === 200 && presetCfg.json.needSetup === false, '实测 ' + String(presetCfg.text).slice(0, 140));
    const presetLogin = await httpAs(preset.port, 'POST', '/api/auth/login', { username: 'preset_root', password: 'preset-pass-123' }, '');
    await R.checkAsync('预置所有者：预置账号能登录且角色是 owner',
      presetLogin.status === 200 && presetLogin.json.user.role === 'owner', '实测 ' + String(presetLogin.text).slice(0, 140));
    const presetReg = await httpAs(preset.port, 'POST', '/api/auth/register', { username: 'preset_other', password: PWD }, '');
    await R.checkAsync('预置所有者：已有账号且未显式开放 → 自助注册被拒（400）', presetReg.status === 400,
      '实测 ' + presetReg.status + ' ' + String(presetReg.text).slice(0, 140));

    // 免登录模式（auth.enabled: false）必须回到「个人模式 = 隐式 owner」
    const open = await startInstance({ register: false, config: 'auth:\n  enabled: false' });
    instances.push(open);
    const openMe = await httpAs(open.port, 'GET', '/api/auth/me', undefined, '');
    await R.checkAsync('免登录模式：匿名 GET /api/auth/me → 200 且 user.role=owner（作者记为 local）',
      openMe.status === 200 && openMe.json.user && openMe.json.user.role === 'owner' && openMe.json.enabled === false,
      '实测 ' + String(openMe.text).slice(0, 160));
    const openSettings = await httpAs(open.port, 'GET', '/api/settings', undefined, '');
    await R.checkAsync('免登录模式：无会话也能读设置 → 200（个人模式不受权限矩阵约束）', openSettings.status === 200,
      '实测 ' + openSettings.status);
    const openJourneyWrite = await httpAs(open.port, 'POST', '/api/journey/order', { key: JKEY, order: [] }, '');
    await R.checkAsync('免登录模式：个人模式写操作不是 403（权限矩阵整体关闭）', ok(openJourneyWrite.status),
      '实测 ' + openJourneyWrite.status + ' ' + String(openJourneyWrite.text).slice(0, 120));

    // 会话 cookie：自定义名 + 旧名 crv_token 只读兼容
    const custom = await startInstance({ register: false, config: 'auth:\n  cookieName: argus_token' });
    instances.push(custom);
    await httpAs(custom.port, 'POST', '/api/auth/register', { username: 'ck_owner', password: PWD }, '');
    // login() 返回的就是 "名字=值" 这一对，名字即 Set-Cookie 名（无需额外读响应头）
    const ckLogin = await login(custom.port, 'ck_owner', PWD);
    await R.checkAsync('会话-cookie：自定义 cookieName 生效（Set-Cookie 名 = argus_token）',
      String(ckLogin).startsWith('argus_token='), '实测 ' + String(ckLogin).split('=')[0]);
    const ckUse = await httpAs(custom.port, 'GET', '/api/users/list', undefined, ckLogin);
    await R.checkAsync('会话-cookie：自定义名 cookie 可用于鉴权 → 200', ckUse.status === 200, '实测 ' + ckUse.status);
    const legacyCk = 'crv_token=' + String(ckLogin).split('=')[1];
    const ckLegacy = await httpAs(custom.port, 'GET', '/api/users/list', undefined, legacyCk);
    await R.checkAsync('会话-cookie：升级前的旧名 crv_token 仍认（老用户不被强制重登）→ 200', ckLegacy.status === 200,
      '实测 ' + ckLegacy.status);
    const legacyMain = await httpAs(port, 'GET', '/api/users/list', undefined, 'crv_token=' + String(CK.owner).split('=')[1]);
    await R.checkAsync('会话-cookie：主实例（带端口名）同样兼容旧名 crv_token → 200', legacyMain.status === 200,
      '实测 ' + legacyMain.status);
    closeSection('7 注册引导/提权/模式');

    // ================= 8. 登录限流（同一账号连续 5 次错密码 → 锁 10 分钟） =================
    const lockUser = 'authz_lockprobe';
    const mkLock = await httpAs(port, 'POST', '/api/users/create', { username: lockUser, password: PWD, role: 'viewer' }, CK.owner);
    await R.checkAsync('限流：准备一个专用账号（避免锁到矩阵用的身份）', mkLock.status === 200, '实测 ' + mkLock.status);
    let lastFail = null;
    for (let i = 0; i < 5; i++) {
      lastFail = await httpAs(port, 'POST', '/api/auth/login', { username: lockUser, password: 'wrong-' + i }, '');
    }
    await R.checkAsync('限流：连续 5 次错密码全部 401', lastFail.status === 401, '实测 ' + lastFail.status);
    const lockedRight = await httpAs(port, 'POST', '/api/auth/login', { username: lockUser, password: PWD }, '');
    await R.checkAsync('限流：锁定期间正确密码也 401（防在线爆破）', lockedRight.status === 401, '实测 ' + lockedRight.status);
    await R.checkAsync('限流：锁定提示可读（含「尝试次数过多」/10 分钟）',
      !!(lockedRight.json && /10 分钟|尝试次数过多/.test(String(lockedRight.json.error))),
      '实测 ' + String(lockedRight.text).slice(0, 160));
    const otherUser = await httpAs(port, 'POST', '/api/auth/login', { username: 'authz_developer', password: PWD }, '');
    await R.checkAsync('限流：锁定只按「IP+账号」计，别的账号不受牵连', otherUser.status === 200, '实测 ' + otherUser.status);
    closeSection('8 登录限流');
  } finally {
    for (const i of instances) { try { i.stop(); } catch (e) { /* 实例已退出 */ } }
  }

  // ---------- 小节统计（给报告用，不参与断言） ----------
  console.log('\n  小节：' + sections.map(s => s.name + ' ' + s.pass + '/' + (s.pass + s.fail)).join(' · '));
  console.log('  路由清点：精确路由 ' + ROUTES.length + ' 条，权限表 ' + Object.keys(PERMS).length + ' 条，角色 ' + ROLES.join(' < '));
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => {
  console.error('c3-authz 执行失败：', e && e.stack ? e.stack : e);
  for (const i of instances) { try { i.stop(); } catch (err) { /* 已退出 */ } }
  process.exit(2);
});
