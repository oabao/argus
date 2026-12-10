// tests/lib/harness.js —— 验收测试公共骨架（零依赖）
// 给 tests/ 下所有用例复用：临时仓库、隔离实例、断言与结果汇总、报告口径。
// 设计约束：
//   1. 不引入任何 npm 依赖（项目本身零依赖）；
//   2. 每个用例文件都能单独 `node tests/xxx.js` 跑，也能被 tests/run-all.js 编排；
//   3. 输出格式固定：每个断言一行 ✓/✗，结尾一行 `结果：N 通过，M 失败`，退出码 = 失败数>0。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');      // 仓库根
const APP = path.join(ROOT, 'app');                    // 应用目录
const NODE = process.execPath;                         // 用当前 node，避免 PATH 差异

// ---------- 断言与结果 ----------
function createRunner(title) {
  let pass = 0, fail = 0, skip = 0;
  const failures = [];
  const p = (s) => process.stdout.write(s + '\n');

  function check(name, cond, extra) {
    if (cond) { pass++; p('  ✓ ' + name); return true; }
    fail++;
    const msg = extra == null ? '' : ' —— ' + (typeof extra === 'string' ? extra : JSON.stringify(extra));
    failures.push(name + msg);
    p('  ✗ ' + name + msg);
    return false;
  }
  // async 版本：**必须在 await 的用例里用它**，同步 check 会把 async 断言当成功（假绿）
  async function checkAsync(name, cond, extra) {
    return check(name, await cond, extra);
  }
  function skipCase(name, why) { skip++; p('  - 跳过：' + name + (why ? '（' + why + '）' : '')); }

  function done() {
    p('\n结果：' + pass + ' 通过，' + fail + ' 失败' + (skip ? '，' + skip + ' 跳过' : ''));
    if (fail) p('失败项：\n  - ' + failures.join('\n  - '));
    return fail;
  }
  function begin() { if (title) p('== ' + title + ' =='); }
  return { begin, check, checkAsync, skipCase, done, stats: () => ({ pass, fail, skip, failures }) };
}

// ---------- 同步/异步执行 ----------
function run(cmd, args, opts) {
  const o = opts || {};
  try {
    const out = execFileSync(cmd, args, { cwd: o.cwd || ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: Object.assign({}, process.env, o.env || {}), maxBuffer: 64 * 1024 * 1024 });
    return { code: 0, out: String(out) };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---------- 临时 git 仓库 ----------
// files: { '相对路径': '内容' }；branch 提交到 main，可选 feature 分支再做一轮改动
function makeRepo(files, opts) {
  const o = opts || {};
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-t-'));
  const env = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const git = (...a) => run('git', a, { cwd: dir, env }).out;
  for (const [rel, content] of Object.entries(files || {})) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  git('init', '-q', '-b', 'main');
  git('add', '.'); git('commit', '-q', '-m', 'init');
  if (o.change) {
    git('checkout', '-q', '-b', 'feature');
    for (const [rel, content] of Object.entries(o.change.files || {})) {
      const p = path.join(dir, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content);
    }
    for (const rel of (o.change.remove || [])) git('rm', '-q', rel);
    git('add', '-A'); git('commit', '-q', '-m', 'feature');
    git('checkout', '-q', 'main');
  }
  return { dir, git, rm: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} } };
}

// ---------- 隔离实例 ----------
// 复制 app 到临时目录（不含 data），用干净 data 起一个独立端口的服务
//
// v2.15.28（测试基建）：原来端口是 18800 + random(900) 直接就用，不检查是否被占。
// 万一撞上一个「上一组泄漏的实例」或别的进程，被 spawn 的服务 bind 失败立刻退出，
// 而 ping 会因为**占着端口的那个服务**回 200 而判定「起来了」——测试于是对着别人的实例
// 发请求，症状五花八门（本次实测 c14 的免登录实例拿到 team 模式的用户表：create 回 500、
// update/delete 回「用户不存在」）。修法：① 挑端口前先 bind 一次确认空闲；
// ② 起来后再核对子进程没退出、日志里没有 EADDRINUSE，否则换端口重试。
function portFree(port) {
  return new Promise(res => {
    const s = require('net').createServer();
    s.once('error', () => res(false));
    s.once('listening', () => s.close(() => res(true)));
    s.listen(port, '127.0.0.1');
  });
}
async function pickPort(exclude) {
  for (let i = 0; i < 60; i++) {
    const p = 18800 + Math.floor(Math.random() * 900);
    if ((exclude || []).includes(p)) continue;
    if (await portFree(p)) return p;
  }
  return 0;   // 极端情况交给 server.js 自己找（0 = 由系统分配）
}

async function startInstance(opts) {
  const o = opts || {};
  const tried = [];
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const port = o.port || await pickPort(tried);
    tried.push(port);
    // 显式指定的端口也要先确认真空闲：否则「别人回 200」会被当成自己启动成功（见上面的注释）
    if (!(await portFree(port))) {
      if (o.port) throw new Error('隔离实例启动失败：指定的端口 ' + port + ' 已被占用');
      continue;
    }
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-inst-'));
    const dir = path.join(base, 'app');
    run('rsync', ['-a', '--exclude', 'data', '--exclude', 'node_modules', APP + '/', dir + '/']);
    fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
    if (o.config) fs.appendFileSync(path.join(dir, 'config.yaml'), '\n' + o.config + '\n');
    // o.env：给实例注入环境变量（v2.15.35 起用于验证 CRV_HOST=0.0.0.0 的监听范围）
    const child = spawn(NODE, ['server.js', String(port)], {
      cwd: dir, stdio: o.ipc ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
      env: Object.assign({}, process.env, o.env || {})
    });
    let log = '';
    child.stdout.on('data', d => { log += d; });
    child.stderr.on('data', d => { log += d; });
    const url = 'http://127.0.0.1:' + port;
    let up = false;
    for (let i = 0; i < 80; i++) {
      if (await ping(url + '/api/version')) { up = true; break; }
      if (child.exitCode !== null) break;          // 子进程已经退出，别等满 20 秒
      await sleep(250);
    }
    const inst = {
      port, url, dir, log: () => log, ...(o.ipc ? { child } : {}),
      stop: () => { try { child.kill('SIGKILL'); } catch (e) {} try { fs.rmSync(base, { recursive: true, force: true }); } catch (e) {} },
      api: (method, p, body) => httpJson(port, method, p, body)
    };
    // 关键校验：ping 通了不代表通的是**我们起的这个**进程。子进程自己 bind 失败时，
    // 会有一个「占着端口的别人」替它回 200。给子进程一点时间暴露 bind 失败，再双条件判定：
    // ① 子进程还活着；② 日志里没有 EADDRINUSE。
    if (up) await sleep(300);
    const bindFailed = /EADDRINUSE/.test(log) || child.exitCode !== null;
    if (!up || bindFailed) {
      inst.stop();
      lastErr = new Error('隔离实例启动失败（port ' + port + '）：' +
        (bindFailed ? '端口被占用（子进程 bind 失败）' : '20 秒内没响应') + ' —— ' + log.slice(-300));
      if (!o.port && attempt < 2) continue;        // 换一个端口重试
      throw lastErr;
    }
    if (o.initSite !== false) {
      await httpJson(port, 'POST', '/api/site/init', { dataDir: path.join(dir, 'data') }).catch(() => null);
    }
    if (o.register !== false) {
      await httpJson(port, 'POST', '/api/auth/register', { username: 'argus_qa', password: 'qa-pass-123456', displayName: 'QA' }).catch(() => null);
    }
    return inst;
  }
  throw lastErr || new Error('隔离实例启动失败（无可用端口）');
}

function ping(url) {
  return new Promise(res => {
    const r = http.get(url, { timeout: 800 }, x => { x.resume(); res(x.statusCode === 200); });
    r.on('error', () => res(false));
    r.on('timeout', () => { r.destroy(); res(false); });
  });
}

let COOKIE = null;
function httpJson(port, method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const headers = { 'Content-Type': 'application/json' };
    if (COOKIE) headers.Cookie = COOKIE;
    if (data) headers['Content-Length'] = Buffer.byteLength(data);
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers, timeout: 30000 }, res => {
      const sc = res.headers['set-cookie'];
      if (sc && sc.length) COOKIE = String(sc[0]).split(';')[0];
      let raw = '';
      res.on('data', d => { raw += d; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch (e) { json = null; }
        resolve({ status: res.statusCode, json, text: raw });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('请求超时 ' + p)); });
    if (data) req.write(data);
    req.end();
  });
}
function resetCookie() { COOKIE = null; }

// ---------- 多身份调用 ----------
// 为什么单独一份：权限矩阵要「同时」持有 owner/admin/reviewer/developer/viewer 五份会话，
// 而 httpJson 用的是模块级单例 COOKIE，A 登录完 B 再登录就把 A 顶掉了 —— 那样测出来的 403
// 可能是「没登录」而不是「角色不够」，是最容易假绿的一种。
function httpJsonAs(port, method, p, body, cookie) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const headers = { 'Content-Type': 'application/json' };
    if (cookie) headers.Cookie = cookie;
    if (data) headers['Content-Length'] = Buffer.byteLength(data);
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers, timeout: 30000 }, res => {
      const sc = res.headers['set-cookie'];
      let raw = '';
      res.on('data', d => { raw += d; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch (e) { json = null; }
        resolve({ status: res.statusCode, json, text: raw, cookie: sc && sc.length ? String(sc[0]).split(';')[0] : '' });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('请求超时 ' + p)); });
    if (data) req.write(data);
    req.end();
  });
}

// 登录并返回该身份的 cookie（失败返回 ''）
async function login(port, username, password) {
  const r = await httpJsonAs(port, 'POST', '/api/auth/login', { username, password });
  return r.cookie || '';
}

// ---------- 版本/仓库信息 ----------
function version() {
  try { return fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim(); } catch (e) { return 'unknown'; }
}
function head() { return run('git', ['rev-parse', '--short', 'HEAD']).out.trim(); }
function dirty() { return run('git', ['status', '--porcelain']).out.trim(); }

module.exports = {
  ROOT, APP, NODE, run, sleep, makeRepo, startInstance, httpJson, httpJsonAs, login, resetCookie,
  createRunner, ping, version, head, dirty
};
