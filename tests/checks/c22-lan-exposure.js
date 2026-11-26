// tests/checks/c22-lan-exposure.js —— 监听地址：manager 与站点各自怎么开放到局域网（MGR-03）
//
// 用户诉求：manager 监听 0.0.0.0，它拉起的站点也监听 0.0.0.0。
// 这两件事是两个独立开关，容易混淆，所以分开钉住：
//
//   · 站点：`CRV_HOST=0.0.0.0` → 绑全部网卡；不设 → 只绑回环（默认安全）。
//   · manager：`managerHost: 0.0.0.0` + `allowRemote: true` → 绑全部网卡；
//     只改 host 不勾 allowRemote → 保存被拒（400），启动也会被拒（退出码 2，c21 已覆盖）。
//
// 「真的绑到全部网卡了吗」不能只看 127.0.0.1 通不通（回环永远通），
// 所以这里读 lsof 的监听项：`TCP *:PORT` = 全接口；`TCP 127.0.0.1:PORT` = 仅回环。
// lsof 不可用时跳过该条（标明跳过原因），不假装通过。
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const H = require('../lib/harness');
const { ROOT, NODE, run, createRunner, startInstance } = H;

const R = createRunner('监听地址（MGR-03 站点 / 管理服务开放到局域网）');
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

// lsof 是否可用（不可用就跳过「真的绑到哪」这类断言，而不是默认通过）
// 注意：`lsof -iTCP:1 -sTCP:LISTEN` 在没有匹配时退出码是 1 且无输出，不能用它判断「有没有装」。
function lsofOk() {
  const cands = ['/usr/sbin/lsof', '/usr/bin/lsof', '/sbin/lsof'];
  if (cands.some(f => { try { return fs.existsSync(f); } catch (e) { return false; } })) return true;
  const r = run('which', ['lsof']);
  return r.code === 0 && !!String(r.out).trim();
}
// 返回该端口上的监听地址文本（如 "TCP *:8799 (LISTEN)"），没有则 ''
function listenLines(port) {
  const r = run('lsof', ['-nP', '-iTCP:' + port, '-sTCP:LISTEN']);
  return String(r.out || '').split('\n').filter(l => /LISTEN/.test(l));
}
const bindsAll = (port) => listenLines(port).some(l => new RegExp('TCP \\*:' + port + '\\b').test(l));
const bindsLoopOnly = (port) => {
  const ls = listenLines(port);
  return ls.length > 0 && ls.every(l => new RegExp('TCP 127\\.0\\.0\\.1:' + port + '\\b').test(l));
};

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
        let j = null;
        try { j = buf ? JSON.parse(buf) : null; } catch (e) { j = null; }
        resolve({ status: res.statusCode, headers: res.headers, text: buf, json: j });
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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-lan-'));
  const haveLsof = lsofOk();
  const mgrKids = [];
  let inst = null;

  try {
    // ---------- 1. 站点：默认只绑回环 ----------
    inst = await startInstance({ config: 'auth:\n  enabled: false' });
    await R.checkAsync('MGR-03 站点默认监听回环（127.0.0.1 可访问）',
      (await req(inst.port, 'GET', '/api/version')).status === 200, inst.port);
    if (haveLsof) {
      await R.checkAsync('MGR-03 站点默认只绑 127.0.0.1（lsof 里不是 *:port）',
        bindsLoopOnly(inst.port) && !bindsAll(inst.port), listenLines(inst.port).join(' | ').slice(0, 200));
    } else {
      R.skipCase('MGR-03 站点默认只绑回环（lsof 不可用）', '没有 lsof');
    }
    inst.stop(); inst = null;

    // ---------- 2. 站点：CRV_HOST=0.0.0.0 → 绑全部网卡 ----------
    inst = await startInstance({ config: 'auth:\n  enabled: false', env: { CRV_HOST: '0.0.0.0' } });
    await R.checkAsync('MGR-03 站点 CRV_HOST=0.0.0.0 后仍可从回环访问',
      (await req(inst.port, 'GET', '/api/version')).status === 200, inst.port);
    if (haveLsof) {
      await R.checkAsync('MGR-03 站点 CRV_HOST=0.0.0.0 时确实绑到全部网卡（lsof: *:port）',
        bindsAll(inst.port), listenLines(inst.port).join(' | ').slice(0, 200));
    } else {
      R.skipCase('MGR-03 站点绑定全部网卡（lsof 不可用）', '没有 lsof');
    }
    inst.stop(); inst = null;

    // ---------- 3a. allowRemote 默认值必须落盘（用户 2026-11-26 要求） ----------
    // 「默认写入 manager/config.json，默认 false」。以前它只是代码里的隐含默认
    // （缺字段 = 非回环拒绝启动），文件里根本没有这一项 —— 想开放的人只能照着报错文案猜字段名。
    {
      const t2 = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-cfgdef-'));
      const f2 = path.join(t2, 'config.json');
      const d2 = path.join(t2, 'data');
      fs.mkdirSync(d2, { recursive: true });
      const base = { managerHost: '127.0.0.1', appHost: '127.0.0.1', dataDir: d2, version: 'source',
        bridgeUrl: 'http://127.0.0.1:1', testCmd: 'false', autoRestart: false };
      const boot = async (port, seed) => {
        if (seed) fs.writeFileSync(f2, JSON.stringify(seed, null, 2), 'utf8');
        const k = require('child_process').spawn(NODE, [path.join(ROOT, 'manager', 'manager.js')],
          { cwd: ROOT, env: Object.assign({}, process.env, { MGR_CFG: f2 }), stdio: ['ignore', 'pipe', 'pipe'] });
        mgrKids.push(k);
        const ok = await waitUp(port);
        await sleep(200);                       // 落盘发生在 listen 回调里
        let o = null;
        try { o = JSON.parse(fs.readFileSync(f2, 'utf8')); } catch (e) { o = null; }
        try { k.kill('SIGKILL'); } catch (e) { /* 忽略 */ }
        return { ok, cfg: o };
      };

      // (a) 首次启动：没有 config.json → 生成的文件里必须有 allowRemote: false
      const pA = await freePort();
      const a = await boot(pA, Object.assign({ managerPort: pA, appPort: await freePort() }));
      await R.checkAsync('MGR-03 首次启动生成的 config.json 里显式写着 allowRemote: false',
        a.ok && a.cfg && a.cfg.allowRemote === false, JSON.stringify(a.cfg));

      // (b) 老配置缺这个字段 → 启动后补上 false，且其它字段（含用户自定义项）一律不动
      const pB = await freePort();
      const b = await boot(pB, Object.assign({ managerPort: pB, appPort: await freePort() },
        { autoRestart: true, keepMe: 'do-not-touch' }));
      await R.checkAsync('MGR-03 老配置缺 allowRemote 时启动补齐为 false（不改用户已设的其它值）',
        b.ok && b.cfg && b.cfg.allowRemote === false && b.cfg.autoRestart === true && b.cfg.keepMe === 'do-not-touch',
        JSON.stringify(b.cfg));

      // (c) 已经显式开着的不能被「补默认」改回 false（否则等于偷偷关掉用户开好的口子）
      const pC = await freePort();
      const c = await boot(pC, Object.assign({ managerPort: pC, appPort: await freePort() }, { allowRemote: true }));
      await R.checkAsync('MGR-03 已显式设 allowRemote: true 的配置不被补默认覆盖',
        c.ok && c.cfg && c.cfg.allowRemote === true, JSON.stringify(c.cfg));

      try { fs.rmSync(t2, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
    }

    // ---------- 3. manager 配置接口：开放必须显式确认 ----------
    const cfgFile = path.join(tmp, 'config.json');
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const salt = crypto.randomBytes(12).toString('hex');
    fs.writeFileSync(path.join(dataDir, 'users.json'), JSON.stringify({
      users: [{ username: 'boss', displayName: '所有人', role: 'owner', salt, passHash: hashPassword('pw-123456', salt), disabled: false }]
    }, null, 2), 'utf8');
    const mPort = await freePort();
    const sitePort = await freePort();     // 本组不真起站点，只占位，避免端口撞车
    const writeCfg = (o) => fs.writeFileSync(cfgFile, JSON.stringify(Object.assign({
      managerHost: '127.0.0.1', managerPort: mPort, appHost: '127.0.0.1', appPort: sitePort,
      dataDir, version: 'source', bridgeUrl: 'http://127.0.0.1:1', testCmd: 'false', autoRestart: false
    }, o || {}), null, 2), 'utf8');

    writeCfg();
    const kid = require('child_process').spawn(NODE, [path.join(ROOT, 'manager', 'manager.js')], {
      cwd: ROOT, env: Object.assign({}, process.env, { MGR_CFG: cfgFile }), stdio: ['ignore', 'pipe', 'pipe']
    });
    mgrKids.push(kid);
    const up = await waitUp(mPort);
    await R.checkAsync('MGR-03 管理实例可用（回环）', up, 'port=' + mPort);
    if (!up) throw new Error('管理实例没起来');

    const login = await req(mPort, 'POST', '/api/mgr/login', { body: { username: 'boss', password: 'pw-123456' } });
    const raw = String((login.headers['set-cookie'] || [''])[0] || '');
    const token = (/argus_mgr=([^;]*)/.exec(raw) || [])[1] || '';
    const ck = { Cookie: 'argus_mgr=' + token };
    await R.checkAsync('MGR-03 所有者登录成功', login.status === 200 && !!token, login.status);

    const badHost = await req(mPort, 'POST', '/api/config', { headers: ck, body: { managerHost: 'bad host!', allowRemote: true } });
    await R.checkAsync('MGR-03 非法监听地址 → 400（不再静默改成 127.0.0.1）',
      badHost.status === 400 && /不合法/.test(badHost.text), badHost.status + ' ' + badHost.text.slice(0, 120));

    const noAllow = await req(mPort, 'POST', '/api/config', { headers: ck, body: { managerHost: '0.0.0.0' } });
    await R.checkAsync('MGR-03 只填 0.0.0.0 不勾 allowRemote → 400（明确要求勾选）',
      noAllow.status === 400 && /allowRemote/.test(noAllow.text), noAllow.status + ' ' + noAllow.text.slice(0, 160));

    const badPort = await req(mPort, 'POST', '/api/config', { headers: ck, body: { managerPort: 99999 } });
    const after = await req(mPort, 'GET', '/api/state', { headers: ck });
    await R.checkAsync('MGR-03 非法端口 → 400 且不动内存里的配置（先校验副本再提交）',
      badPort.status === 400 && after.json && Number(after.json.cfg.managerPort) === mPort,
      badPort.status + ' / 之后 managerPort=' + (after.json && after.json.cfg.managerPort));

    const wantPort = await freePort();
    const okCfg = await req(mPort, 'POST', '/api/config', { headers: ck, body: { managerHost: '0.0.0.0', managerPort: wantPort, allowRemote: true } });
    await R.checkAsync('MGR-03 勾选 allowRemote 后保存成功，并提示需重启',
      okCfg.status === 200 && okCfg.json && okCfg.json.needRestart === true && okCfg.json.cfg.managerHost === '0.0.0.0',
      okCfg.status + ' ' + okCfg.text.slice(0, 160));
    await R.checkAsync('MGR-03 返回的可访问地址不是 0.0.0.0（换成具体网卡 IP，浏览器才打得开）',
      okCfg.json && (okCfg.json.urls || []).length >= 1 && !(okCfg.json.urls || []).some(u => /0\.0\.0\.0/.test(u)),
      JSON.stringify(okCfg.json && okCfg.json.urls));
    await R.checkAsync('MGR-03 配置已落盘（重启后能按新地址监听）',
      (() => { try { const o = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); return o.managerHost === '0.0.0.0' && Number(o.managerPort) === wantPort && o.allowRemote === true; } catch (e) { return false; } })(),
      fs.readFileSync(cfgFile, 'utf8').slice(0, 200));

    // 关闭 allowRemote → 地址必须回到回环（不留「想开放但没开」的半吊子配置）
    const off = await req(mPort, 'POST', '/api/config', { headers: ck, body: { allowRemote: false } });
    await R.checkAsync('MGR-03 关掉 allowRemote → managerHost 自动回落到 127.0.0.1',
      off.status === 200 && off.json && off.json.cfg.managerHost === '127.0.0.1' && off.json.cfg.allowRemote === false,
      off.status + ' ' + off.text.slice(0, 160));

    // ---------- 4. 按新配置重启 → 真的绑到全部网卡 ----------
    if (haveLsof) {
      fs.writeFileSync(cfgFile, JSON.stringify({
        managerHost: '0.0.0.0', managerPort: wantPort, appHost: '127.0.0.1', appPort: await freePort(),
        dataDir, version: 'source', bridgeUrl: 'http://127.0.0.1:1', testCmd: 'false', autoRestart: false, allowRemote: true
      }, null, 2), 'utf8');
      const kid2 = require('child_process').spawn(NODE, [path.join(ROOT, 'manager', 'manager.js')], {
        cwd: ROOT, env: Object.assign({}, process.env, { MGR_CFG: cfgFile }), stdio: ['ignore', 'pipe', 'pipe']
      });
      mgrKids.push(kid2);
      const up2 = await waitUp(wantPort);
      await R.checkAsync('MGR-03 allowRemote=true 后管理服务确实启动并绑全部网卡（lsof: *:port）',
        up2 && bindsAll(wantPort), 'up=' + up2 + ' | ' + listenLines(wantPort).join(' | ').slice(0, 200));
      const viaLoop = await req(wantPort, 'GET', '/api/mgr/status');
      await R.checkAsync('MGR-03 开放后仍可从回环访问（回环包含在 0.0.0.0 内）', viaLoop.status === 200, viaLoop.status);
    } else {
      R.skipCase('MGR-03 管理服务绑全部网卡', '没有 lsof');
    }

    // ---------- 5. 页面入口（静态契约：没有入口等于「只能手改配置」） ----------
    const ui = fs.readFileSync(path.join(ROOT, 'manager', 'ui.html'), 'utf8');
    await R.checkAsync('MGR-03 启动页有「管理服务监听」设置（IP / 端口 / 允许局域网访问 / 保存）',
      /id="mgrHost"/.test(ui) && /id="mgrPort"/.test(ui) && /id="mgrAllowRemote"/.test(ui) && /id="btnMgrSave"/.test(ui));
    await R.checkAsync('MGR-03 页面显示「当前实际监听」与「需重启才生效」',
      /id="mgrNow"/.test(ui) && /重启管理服务后生效/.test(ui));
    // 2026-11-26 用户实测：在「启动参数」的版本下拉里选了 argus-v2.15.44，2 秒后自己跳回「源码工作区」，
    // 来不及点保存 —— 因为 refresh() 每 2 秒轮询，而那一行是无条件赋值（旁边三个 input 都有 activeElement 保护，唯独 select 漏了）。
    await R.checkAsync('MGR-03 版本下拉不会被 2 秒轮询冲掉（焦点保护 + 改动未保存标记）',
      /!sel\.dataset\.dirty\)\s*sel\.value\s*=\s*s\.cfg\.version/.test(ui) &&
      /verSel'\)\.addEventListener\('change'/.test(ui) &&
      /delete \$\('verSel'\)\.dataset\.dirty/.test(ui),
      '版本下拉仍会被轮询无条件重置：' + (ui.match(/sel\.value = s\.cfg\.version[^\n]*/) || [''])[0]);
    await R.checkAsync('MGR-03 切换版本后明确提示「需点重启才生效」（原来只提示监听/端口）',
      /切版本需点「重启」才生效/.test(ui), '提示文案没区分切版本');
    await R.checkAsync('MGR-03 站点监听仍在「启动参数」里（两处独立，可只开放一处）',
      /id="appHost"/.test(ui) && /id="appPort"/.test(ui));
    const mgr = fs.readFileSync(path.join(ROOT, 'manager', 'manager.js'), 'utf8');
    await R.checkAsync('MGR-03 启动站点时把 appHost 作为 CRV_HOST 传给子进程（站点按这个绑）',
      /CRV_HOST:\s*cfg\.appHost/.test(mgr));
  } catch (e) {
    const where = String((e && e.stack) || '').split('\n').slice(0, 3).join(' ⏎ ');
    await R.checkAsync('用例未抛异常', false, ((e && e.message) || String(e)) + ' @ ' + where);
  } finally {
    try { if (inst) inst.stop(); } catch (e) { /* 忽略 */ }
    for (const k of mgrKids) { try { k.kill('SIGKILL'); } catch (e) { /* 忽略 */ } }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }

  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
