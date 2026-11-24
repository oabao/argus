// tests/checks/c16-runlog.js —— 后台运行日志（LOG-01 / LOG-02）
//
// 为什么单开一组：这个功能的价值全在「出问题时能查到什么」，所以断言必须落到
// **真实的请求 → 真实的日志条目** 上，而不是「接口返回 200」：
//   ① 开关默认关闭；打开后 API 请求与响应**确实**进日志（含请求体、响应体、状态、耗时）；
//   ② 凭据必须打码（apiKey / token / Bearer），单条超长必须截断（否则一次大 diff 就撑爆盘）；
//   ③ 只有 owner 能读、能写配置（developer/admin 一律 403）——日志里有 prompt 与源码片段；
//   ④ 保留天数真的生效：过期文件被删、当天文件保留；天数非法被拒；
//   ⑤ 增量游标（since=seq）只回新条目，页面轮询不会重复刷。
//
// 零依赖：只用 node 内置模块 + tests/lib。实例一律 startInstance 自建（绝不碰 8799 常驻实例）。
'use strict';
const fs = require('fs');
const path = require('path');

const H = require('../lib/harness');
const { createRunner, startInstance, httpJsonAs, login } = H;

const R = createRunner('后台运行日志（LOG-01 记录与打码 / LOG-02 权限与保留）');
const PWD = 'qa-pass-123456';

const body = (r) => String((r && r.text) || '');
const SECRET = 'sk-qa-secret-1234567890';

(async () => {
  const inst = await startInstance({});            // 默认团队模式：第一个注册的 argus_qa = owner
  try {
    const owner = await login(inst.port, 'argus_qa', PWD);
    R.checkAsync('LOG-01 准备：owner 拿到会话', !!owner);

    // ---------- 1. 默认关闭 ----------
    let m = await httpJsonAs(inst.port, 'GET', '/api/logs/meta', null, owner);
    await R.checkAsync('LOG-01 默认不记录（meta.enabled=false，避免平时白写盘）',
      m.status === 200 && m.json && m.json.enabled === false, body(m).slice(0, 200));

    // 关闭状态下操作一次，日志里不应出现
    await httpJsonAs(inst.port, 'GET', '/api/settings', null, owner);
    const offTail = await httpJsonAs(inst.port, 'GET', '/api/logs/tail?limit=50', null, owner);
    await R.checkAsync('LOG-01 关闭时请求不进日志（条目数 0）',
      (offTail.json && Array.isArray(offTail.json.entries) && offTail.json.entries.length === 0),
      JSON.stringify(offTail.json || {}).slice(0, 200));

    // ---------- 2. 打开开关 ----------
    const on = await httpJsonAs(inst.port, 'POST', '/api/logs/config', { enabled: true, retentionDays: 1 }, owner);
    await R.checkAsync('LOG-01 打开开关（retentionDays=1）→ meta.enabled=true、保留 1 天',
      on.status === 200 && on.json && on.json.meta && on.json.meta.enabled === true && on.json.meta.retentionDays === 1,
      body(on).slice(0, 200));

    // 触发一次「带密钥的 POST」：密钥必须打码进日志
    await httpJsonAs(inst.port, 'POST', '/api/settings', { apiKey: SECRET, model: 'qa-model' }, owner);
    // 再触发一次普通 GET，验证响应体也进日志
    await httpJsonAs(inst.port, 'GET', '/api/version', null, owner);
    const wrapped = await httpJsonAs(inst.port, 'GET', '/api/logs/tail?limit=100', null, owner);
    const entries = (wrapped.json && wrapped.json.entries) || [];
    const settingsEntry = entries.slice().reverse().find(e => e.kind === 'api' && e.path === '/api/settings' && e.method === 'POST');
    const versionEntry = entries.slice().reverse().find(e => e.kind === 'api' && e.path === '/api/version');
    await R.checkAsync('LOG-01 API 请求进日志（POST /api/settings 有条目、含状态码与耗时）',
      !!settingsEntry && settingsEntry.status === 200 && typeof settingsEntry.ms === 'number',
      JSON.stringify(entries.map(e => e.kind + ' ' + (e.path || '')).slice(-8)));
    await R.checkAsync('LOG-01 请求体进日志且密钥已打码（不含明文 ' + SECRET.slice(0, 8) + '…）',
      !!settingsEntry && !!settingsEntry.req && String(JSON.stringify(settingsEntry.req)).indexOf(SECRET) < 0 &&
      /qa-model/.test(String(JSON.stringify(settingsEntry.req))),
      JSON.stringify(settingsEntry && settingsEntry.req).slice(0, 240));
    await R.checkAsync('LOG-01 响应体进日志（/api/version 的返回里能看到 app 名）',
      !!versionEntry && /argus/.test(String(JSON.stringify(versionEntry.res))),
      JSON.stringify(versionEntry && versionEntry.res).slice(0, 200));
    await R.checkAsync('LOG-01 打码覆盖整个文件（把全部条目串起来也不出现明文密钥）',
      String(JSON.stringify(entries)).indexOf(SECRET) < 0);

    // ---------- 3. 超长截断 ----------
    await httpJsonAs(inst.port, 'POST', '/api/settings', { baseUrl: 'x'.repeat(9000) }, owner);
    const tail2 = await httpJsonAs(inst.port, 'GET', '/api/logs/tail?limit=100', null, owner);
    const big = ((tail2.json || {}).entries || []).slice().reverse()
      .find(e => e.kind === 'api' && e.path === '/api/settings' && e.method === 'POST' && JSON.stringify(e.req || {}).indexOf('xxx') >= 0);
    await R.checkAsync('LOG-01 超长字段被截断并标注原长（不会把日志撑爆）',
      !!big && /已截断/.test(String(JSON.stringify(big.req))), JSON.stringify(big && big.req).slice(0, 200));

    // ---------- 4. 增量游标 ----------
    const base = (wrapped.json && wrapped.json.seq) || 0;
    await httpJsonAs(inst.port, 'GET', '/api/settings', null, owner);
    const inc = await httpJsonAs(inst.port, 'GET', '/api/logs/tail?since=' + base + '&limit=100', null, owner);
    const incEntries = (inc.json && inc.json.entries) || [];
    await R.checkAsync('LOG-01 since=seq 只回新条目（旧条目不会重复刷）',
      incEntries.length > 0 && incEntries.every(e => e.seq > base),
      JSON.stringify({ base, seqs: incEntries.map(e => e.seq).slice(0, 5) }));

    // ---------- 5. 权限：只有 owner ----------
    const dev = await httpJsonAs(inst.port, 'POST', '/api/users/create',
      { username: 'qa_dev', password: PWD, displayName: '开发', role: 'developer' }, owner);
    R.checkAsync('LOG-02 准备：owner 创建一个 developer 账号', dev.status === 200, body(dev).slice(0, 160));
    const devCookie = await login(inst.port, 'qa_dev', PWD);
    const devRead = await httpJsonAs(inst.port, 'GET', '/api/logs/tail', null, devCookie);
    const devCfg = await httpJsonAs(inst.port, 'POST', '/api/logs/config', { enabled: false }, devCookie);
    const devDl = await httpJsonAs(inst.port, 'GET', '/api/logs/download', null, devCookie);
    await R.checkAsync('LOG-02 developer 读日志 → 403（日志含 prompt 与源码片段，不给非 owner）',
      devRead.status === 403, devRead.status + ' ' + body(devRead).slice(0, 160));
    await R.checkAsync('LOG-02 developer 改日志配置 → 403（不能替 owner 关掉或打开）',
      devCfg.status === 403, devCfg.status + ' ' + body(devCfg).slice(0, 160));
    await R.checkAsync('LOG-02 developer 下载原始日志 → 403',
      devDl.status === 403, devDl.status);
    const anonRead = await httpJsonAs(inst.port, 'GET', '/api/logs/tail', null, '');
    await R.checkAsync('LOG-02 未登录读日志 → 401', anonRead.status === 401, String(anonRead.status));

    // ---------- 6. 保留天数 ----------
    const logDir = path.join(inst.dir, 'data', 'logs');
    const old = new Date(); old.setDate(old.getDate() - 5);
    const oldName = 'run-' + old.getFullYear() + '-' + String(old.getMonth() + 1).padStart(2, '0') + '-' +
      String(old.getDate()).padStart(2, '0') + '.jsonl';
    fs.writeFileSync(path.join(logDir, oldName), JSON.stringify({ seq: 0, ts: old.toISOString(), kind: 'api', path: '/old' }) + '\n');
    const prune = await httpJsonAs(inst.port, 'POST', '/api/logs/prune', {}, owner);
    const left = fs.readdirSync(logDir);
    await R.checkAsync('LOG-02 保留 1 天：5 天前的日志文件被删，当天文件保留（' + JSON.stringify(left) + '）',
      prune.status === 200 && prune.json && prune.json.removed >= 1 &&
      !left.includes(oldName) && left.some(f => /^run-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)),
      JSON.stringify({ prune: prune.json, left }));

    const bad = await httpJsonAs(inst.port, 'POST', '/api/logs/config', { retentionDays: 0 }, owner);
    const bad2 = await httpJsonAs(inst.port, 'POST', '/api/logs/config', { retentionDays: 99 }, owner);
    await R.checkAsync('LOG-02 保留天数越界被拒（0 与 99 都 400，不是静默改成合法值）',
      bad.status === 400 && bad2.status === 400, bad.status + '/' + bad2.status);

    // ---------- 7. 页面可达 ----------
    const page = await new Promise((resolve) => {
      const http = require('http');
      http.get('http://127.0.0.1:' + inst.port + '/logs.html', (res) => {
        let d = ''; res.on('data', c => { d += c; });
        res.on('end', () => resolve({ status: res.statusCode, html: d }));
      }).on('error', () => resolve({ status: 0, html: '' }));
    });
    await R.checkAsync('LOG-01 日志页面 /logs.html 可访问且引到 logs.js',
      page.status === 200 && /后台运行日志/.test(page.html) && /\/logs\.js\?v=/.test(page.html), 'HTTP ' + page.status);
  } catch (e) {
    const where = String((e && e.stack) || '').split('\n').slice(0, 3).join(' ⏎ ');
    await R.checkAsync('用例未抛异常', false, ((e && e.message) || String(e)) + ' @ ' + where);
  } finally {
    try { if (inst) inst.stop(); } catch (e) { /* 忽略 */ }
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
