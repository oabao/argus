// test/e2e_team.js —— 团队模式（auth.enabled）端到端：隔离副本 + 独立端口
// 自包含：复制 app 到临时目录（不带 data），写团队配置，起服务，验证 登录/401/403/RBAC，最后清理。
// 用法：node test/e2e_team.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const APP = path.join(__dirname, '..');
const NODE = process.execPath;
const PORT = 8817;
const BASE = `http://127.0.0.1:${PORT}`;

function copyDir(src, dst, skip) {
  fs.mkdirSync(dst, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    if ((skip || []).includes(name)) continue;
    const s = path.join(src, name), d = path.join(dst, name);
    if (fs.statSync(s).isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
}
async function api(pathname, body, cookie) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(BASE + pathname, body !== undefined ? {
    method: 'POST', headers, body: JSON.stringify(body)
  } : { headers });
  const setCookie = res.headers.get('set-cookie');
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data, cookie: setCookie ? setCookie.split(';')[0] : null };
}

(async () => {
  console.log('== 团队模式（RBAC）端到端 ==');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crv-team-'));
  const appCopy = path.join(tmp, 'app');
  copyDir(APP, appCopy, ['data', 'node_modules']);
  fs.mkdirSync(path.join(appCopy, 'data'), { recursive: true });
  fs.writeFileSync(path.join(appCopy, 'config.yaml'), [
    'title: 智鉴 Argus 团队测试',
    'auth:',
    '  enabled: true',
    '  owner:',
    '    username: root',
    '    password: root-pass-123'
  ].join('\n'), 'utf8');
  // fixture 仓库也要带上
  const proc = spawn(NODE, [path.join(appCopy, 'server.js'), String(PORT)], {
    cwd: appCopy, env: { ...process.env, CRV_CONFIG: path.join(appCopy, 'config.yaml') },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const logs = [];
  proc.stdout.on('data', d => logs.push(String(d)));
  proc.stderr.on('data', d => logs.push(String(d)));
  await new Promise(r => setTimeout(r, 1200));

  try {
    await step('未登录访问受保护 API → 401 needLogin', async () => {
      const r = await api('/api/diff', { repo: 'x', base: 'a', target: 'b' });
      assert.strictEqual(r.status, 401);
      assert.strictEqual(r.data.needLogin, true);
    });
    await step('登录入口开放（错密码拒绝）', async () => {
      const bad = await api('/api/auth/login', { username: 'root', password: 'wrong' });
      assert.strictEqual(bad.status, 401);
      const cfg = await api('/api/auth/config');
      assert.strictEqual(cfg.data.enabled, true);
    });
    let rootCookie;
    await step('所有者登录 → 会话生效 / me 正确', async () => {
      const r = await api('/api/auth/login', { username: 'root', password: 'root-pass-123' });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.data.user.role, 'owner');
      rootCookie = r.cookie;
      // v2.15.6：会话 cookie 名带端口（crv_token_<port>），浏览器 cookie 不区分端口，
      // 同机多实例会互相顶掉登录态。这里只校验「下发了 <name>=<token>」，不写死名字。
      assert.ok(/^[A-Za-z0-9_]+=[a-f0-9]+$/.test(String(rootCookie || '')), '应下发会话 Cookie：' + rootCookie);
      const me = await api('/api/auth/me', undefined, rootCookie);
      assert.strictEqual(me.data.user.username, 'root');
    });
    await step('登录后受保护 API 放行（权限矩阵：owner 全通过）', async () => {
      const r = await api('/api/settings', undefined, rootCookie);
      assert.strictEqual(r.status, 200);
      const rules = await api('/api/rules', undefined, rootCookie);
      assert.strictEqual(rules.status, 200);
    });
    let viewerCookie;
    await step('创建 viewer 用户并登录', async () => {
      const c = await api('/api/users/create', { username: 'guest', password: 'guest123456', role: 'viewer' }, rootCookie);
      assert.strictEqual(c.data.ok, true);
      const l = await api('/api/auth/login', { username: 'guest', password: 'guest123456' });
      assert.strictEqual(l.status, 200);
      viewerCookie = l.cookie;
    });
    await step('RBAC：viewer 读允许 / 写设置 403（含角色提示）', async () => {
      const read = await api('/api/history', undefined, viewerCookie);
      assert.strictEqual(read.status, 200);
      const write = await api('/api/settings', { provider: 'glm' }, viewerCookie);
      assert.strictEqual(write.status, 403);
      assert.ok(write.data.error.includes('管理员'));
      const findings = await api('/api/findings/act', { key: 'x' }, viewerCookie);
      assert.strictEqual(findings.status, 403);
      assert.ok(findings.data.error.includes('评审员'));
    });
    let reviewerCookie, devCookie;
    await step('RBAC：评论权限（developer/reviewer 可发并署名；viewer 发评论 403）', async () => {
      // 先建一个真实评审产物（fixture 仓库），再按角色验证评论权限（原用例只验了规则库，名不副实）
      const d = await api('/api/diff', { repo: path.join(appCopy, 'test', 'fixtures', 'demo-repo'), base: 'main', target: 'feature' }, rootCookie);
      assert.strictEqual(d.status, 200, '加载差异失败：' + JSON.stringify(d.data).slice(0, 160));
      const prodKey = d.data.key;
      const prodHunk = d.data.files[0].hunks[0].id;

      const cDev = await api('/api/users/create', { username: 'dev', password: 'dev-pass-123', role: 'developer' }, rootCookie);
      assert.strictEqual(cDev.data.ok, true);
      devCookie = (await api('/api/auth/login', { username: 'dev', password: 'dev-pass-123' })).cookie;

      const cRev = await api('/api/users/create', { username: 'rev', password: 'rev-pass-123', role: 'reviewer' }, rootCookie);
      assert.strictEqual(cRev.data.ok, true);
      reviewerCookie = (await api('/api/auth/login', { username: 'rev', password: 'rev-pass-123' })).cookie;

      // developer 可发评论，且作者署名为真实用户名
      const devC = await api('/api/comments/add', { key: prodKey, hunkId: prodHunk, body: '这里要不要加边界校验？', type: 'question' }, devCookie);
      assert.strictEqual(devC.status, 200, 'developer 应能发评论：' + JSON.stringify(devC.data));
      assert.strictEqual(devC.data.comment.author, 'dev', '评论作者应为登录用户名');

      // viewer 发评论应被权限矩阵挡住（设计文档：发布评论 Viewer 为「—」）
      const viewerC = await api('/api/comments/add', { key: prodKey, hunkId: prodHunk, body: '只读访客评论', type: 'note' }, viewerCookie);
      assert.strictEqual(viewerC.status, 403, 'viewer 发评论应 403（评论需 developer+），实际 ' + viewerC.status);

      // reviewer：可发评论 + 可 resolve（resolve 留痕为 reviewer 用户名）
      const revC = await api('/api/comments/add', { key: prodKey, hunkId: prodHunk, body: '确认要改 @dev', type: 'note' }, reviewerCookie);
      assert.strictEqual(revC.status, 200);
      assert.deepStrictEqual(revC.data.comment.mentions, ['dev'], '@提及应抽到 dev');
      const act = await api('/api/comments/act', { key: prodKey, hunkId: prodHunk, commentId: revC.data.comment.id, action: 'resolve' }, reviewerCookie);
      assert.strictEqual(act.status, 200, 'reviewer 应能 resolve');
      assert.strictEqual(act.data.comment.resolvedBy, 'rev', 'resolve 留痕应为操作者用户名');

      // 规则库要 admin（reviewer 不行）
      const rulesSave = await api('/api/rules/save', { categories: [], custom: [] }, reviewerCookie);
      assert.strictEqual(rulesSave.status, 403);
      const rulesSave2 = await api('/api/rules/save', { categories: [], custom: [] }, rootCookie);
      assert.strictEqual(rulesSave2.status, 200);
    });

    await step('RBAC：规则库删除需 admin（viewer/developer 不得删规则）', async () => {
      const save = await api('/api/rules/save', { categories: [], custom: [{ id: 'teamRule', name: '团队规则', content: 'x', enabled: true }] }, rootCookie);
      assert.strictEqual(save.status, 200);
      const byViewer = await api('/api/rules/delete', { id: 'teamRule' }, viewerCookie);
      assert.strictEqual(byViewer.status, 403, 'viewer 删规则应 403，实际 ' + byViewer.status);
      const byDev = await api('/api/rules/delete', { id: 'teamRule' }, devCookie);
      assert.strictEqual(byDev.status, 403, 'developer 删规则应 403，实际 ' + byDev.status);
      const left = await api('/api/rules', undefined, rootCookie);
      assert.ok(left.data.custom.some(r => r.id === 'teamRule'), '越权删除不应生效');
      const byRoot = await api('/api/rules/delete', { id: 'teamRule' }, rootCookie);
      assert.strictEqual(byRoot.status, 200, 'owner 应能删规则');
    });
    await step('RBAC：管理员不能授予 admin（越权拒绝）', async () => {
      const c = await api('/api/users/create', { username: 'adm', password: 'adm-pass-123', role: 'admin' }, rootCookie);
      assert.strictEqual(c.data.ok, true);
      const l = await api('/api/auth/login', { username: 'adm', password: 'adm-pass-123' });
      const adminCookie = l.cookie;
      const x = await api('/api/users/create', { username: 'adm2', password: 'adm-pass-123', role: 'admin' }, adminCookie);
      assert.strictEqual(x.status, 400);
      assert.ok(x.data.error.includes('所有者'));
    });
    // ---- 审计「测试缺口 #13」：自助注册开关 / 并发同名 / 登录限流 / 停用账号 ----
    await step('自助注册默认关闭（站点已有账号）→ 明确拒绝而非静默成功', async () => {
      const r = await api('/api/auth/register', { username: 'selfsignup', password: 'signup-pass-1' });
      assert.strictEqual(r.status, 400);
      assert.ok(r.data.error.includes('注册已关闭'), '应提示注册已关闭，实际：' + r.data.error);
    });
    await step('并发创建同名成员：只落一个账号', async () => {
      const rs = await Promise.all([1, 2, 3].map(i => api('/api/users/create', { username: 'race_user', password: 'race-pass-' + i, role: 'developer' }, rootCookie)));
      assert.strictEqual(rs.filter(r => r.status === 200).length, 1, '并发同名应只成功 1 个：' + rs.map(r => r.status).join(','));
      assert.ok(rs.filter(r => r.status !== 200).every(r => r.data.error.includes('已存在')), '其余应明确报「已存在」');
      const list = await api('/api/users/list', undefined, rootCookie);
      assert.strictEqual(list.data.users.filter(u => u.username === 'race_user').length, 1);
    });
    await step('登录限流：连续失败后锁定，锁定期间正确密码也不放行', async () => {
      const c = await api('/api/users/create', { username: 'brute', password: 'brute-pass-1', role: 'developer' }, rootCookie);
      assert.strictEqual(c.data.ok, true);
      let last;
      for (let i = 0; i < 6; i++) last = await api('/api/auth/login', { username: 'brute', password: 'wrong-' + i });
      assert.strictEqual(last.status, 401);
      assert.ok(/锁|稍后|过多/.test(last.data.error || ''), '锁定文案应可读，实际：' + last.data.error);
      const right = await api('/api/auth/login', { username: 'brute', password: 'brute-pass-1' });
      assert.strictEqual(right.status, 401, '锁定期间即使密码正确也不应放行');
    });
    await step('停用账号：旧会话立刻 401，且无法再次登录', async () => {
      await api('/api/users/create', { username: 'tobedisabled', password: 'dis-pass-1', role: 'developer' }, rootCookie);
      const login = await api('/api/auth/login', { username: 'tobedisabled', password: 'dis-pass-1' });
      assert.strictEqual(login.status, 200);
      const before = await api('/api/history', undefined, login.cookie);
      assert.strictEqual(before.status, 200, '停用前旧会话应可用');
      const list = await api('/api/users/list', undefined, rootCookie);
      const u = list.data.users.find(x => x.username === 'tobedisabled');
      const off = await api('/api/users/update', { id: u.id, disabled: true }, rootCookie);
      assert.strictEqual(off.data.ok, true);
      const after = await api('/api/history', undefined, login.cookie);
      assert.strictEqual(after.status, 401, '停用后旧会话必须立刻失效，实际 ' + after.status);
      const relogin = await api('/api/auth/login', { username: 'tobedisabled', password: 'dis-pass-1' });
      assert.strictEqual(relogin.status, 401, '停用账号不应再能登录');
    });
    await step('退出后会话失效 → 401', async () => {
      await api('/api/auth/logout', {}, viewerCookie);
      const r = await api('/api/history', undefined, viewerCookie);
      assert.strictEqual(r.status, 401);
    });
    await step('静态页面无需登录（登录页可达）', async () => {
      const res = await fetch(BASE + '/');
      assert.strictEqual(res.status, 200);
    });
  } finally {
    proc.kill('SIGTERM');
    await new Promise(r => setTimeout(r, 300));
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }

  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
