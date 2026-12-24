// test/git_auth_test.js —— v2.34 拉代码凭据（gitAuth）+ 凭据落盘加密
//
// 用户需求原话：「当前配置的 gitlab 地址拉代码需要在后台登录，能不能在增加 gitlab 时填入
// gitlab 的账号密码」。这个功能**做错方向就是安全事故**，所以用例不测「界面长什么样」，
// 只测「凭据会不会漏」与「漏到哪儿去」：
//
//   1. 并发两个实例拉代码 → 不能互相用对方的凭据
//   2. clone 之后 fetch → 仍能认证（同一个实例第二次不再要求重填）
//   3. 宿主机的 credential.helper → 一次都不能被调用
//   4. 跨源地址 / 重定向 → 拒绝发送凭据（重定向是真的被 git 挡住，不是只靠我们拦）
//   5. 超时 → 进程真的退出（不是挂死）
//   6. clone 完 .git/config 里没有秘密（remote url 也不许带 user:pass）
//   7. 旧的无认证调用 → 行为不变（本地仓库评审不能被这次改动搞坏）
//
// 玩法：起一个**带 Basic 认证的 dumb-HTTP git 服务**（把裸仓库当静态文件发，
// `git update-server-info` 就够 git 走 dumb 协议），然后让 git 真的去连它。
// 这样「凭据到底有没有被发出去、发给了谁」是可观测的事实，而不是「我认为应该不会」。
//
// 用法：node app/test/git_auth_test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync, spawn } = require('child_process');

const APP = path.join(__dirname, '..');
const git = require(path.join(APP, 'src/core/git'));
const gitAuthLib = require(path.join(APP, 'src/gitlab/gitAuth'));
const secretCryptoLib = require(path.join(APP, 'src/gitlab/secretCrypto'));
const { createGitlabInstanceStore } = require(path.join(APP, 'src/storage/gitlabInstanceStore'));

let pass = 0, fail = 0;
async function ok(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + ((e && e.message) || e)); }
}

// 测试用的假凭据（**故意做成一眼就知道是假的形态**）：
//   · 不带 `glpat-` / `sk-` 这类真实前缀 —— app/test 会随包分发（scripts/pack-linux.sh 里
//     copy_tree 把整个 app/test 拷进包），带前缀的字符串会被打包的密钥闸门判成「疑似密钥」
//     而中止出包。那道闸门是对的（宁可误报也不能让真密钥过），所以这里改测试、不改闸门；
//   · 不含任何真实口令 —— 测试代码也会被打包、被同事读到，真实凭据出现在这里就是泄漏。
// 断言一律引用常量：两处各写一份字符串，改一处忘另一处就变成假绿。
const FAKE_TOKEN = 'fake-token-for-test-NOT-A-REAL-KEY';
const FAKE_PASSWORD = 'test-password-not-real';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-gitauth-'));
function cleanup() { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* 忽略 */ } }

// ---------- 造一个可被 dumb HTTP 服务的裸仓库 ----------
function sh(cwd, args) {
  return execFileSync('git', args, {
    cwd, stdio: ['ignore', 'pipe', 'pipe'],
    env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull })
  }).toString();
}
/**
 * 造 `name` 仓库（main + feature 两个分支）并导出一个裸仓库到 served/<name>.git。
 * @param {string} name
 * @param {string} servedDir
 * @returns {string} 裸仓库路径
 */
function makeServedRepo(name, servedDir) {
  const work = path.join(TMP, 'work-' + name);
  fs.mkdirSync(work, { recursive: true });
  const g = (...a) => sh(work, a);
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t'); g('config', 'user.name', 't'); g('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(work, 'a.js'), 'function add(a, b) {\n  return a + b;\n}\n');
  g('add', '-A'); g('commit', '-qm', 'init');
  g('checkout', '-q', '-b', 'feature');
  fs.writeFileSync(path.join(work, 'a.js'), 'function add(a, b) {\n  return a + b + 1;\n}\n');
  g('add', '-A'); g('commit', '-qm', 'feat');
  g('checkout', '-q', 'main');
  const bare = path.join(servedDir, name + '.git');
  sh(TMP, ['clone', '-q', '--bare', work, bare]);
  sh(TMP, ['-C', bare, 'update-server-info']);   // dumb 协议的前提：refs / packs 索引要落盘
  return bare;
}

/**
 * 起一个需要 Basic 认证的静态 git 服务。
 * @param {object} opts
 *   servedDir —— 裸仓库所在目录
 *   user/pass —— 唯一接受的凭据（其它一律 401）
 *   redirectTo —— 非空时所有请求 302 到该地址（测「不许跟随重定向」）
 * @returns {Promise<{port:number, close:Function, seen:string[], hits:number}>}
 */
function startGitHttp(opts) {
  const o = opts || {};
  const seen = [];
  const box = { seen, hits: 0 };
  const good = 'Basic ' + Buffer.from(o.user + ':' + o.pass).toString('base64');
  const srv = http.createServer((req, res) => {
    box.hits++;
    seen.push(String(req.headers.authorization || ''));
    if (o.redirectTo) {
      res.writeHead(302, { Location: o.redirectTo });
      return res.end();
    }
    const auth = String(req.headers.authorization || '');
    if (!auth) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="argus-test"' });
      return res.end('auth required');
    }
    if (auth !== good) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="argus-test"' });
      return res.end('bad credentials');
    }
    const u = new URL(req.url, 'http://x');
    const rel = decodeURIComponent(u.pathname).replace(/^\/[^/]+\.git\/?/, '') || 'HEAD';
    if (rel.includes('..')) { res.writeHead(400); return res.end('bad'); }
    const fp = path.join(o.servedDir, (req.url || '').split('/')[1] || '', rel);
    fs.readFile(fp, (e, buf) => {
      if (e) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(buf);
    });
  });
  return new Promise(resolve => {
    srv.listen(o.hang ? 0 : 0, '127.0.0.1', () => {
      box.port = srv.address().port;
      box.close = () => new Promise(r => srv.close(r));
      resolve(box);
    });
  });
}

/** 完全不回应的服务（测超时）：连上就不说话 */
function startHangServer() {
  const socks = [];
  const srv = http.createServer((req, res) => { /* 故意不响应 */ void res; });
  srv.on('connection', s => socks.push(s));
  return new Promise(resolve => {
    srv.listen(0, '127.0.0.1', () => {
      resolve({
        port: srv.address().port,
        close: () => new Promise(r => { socks.forEach(s => { try { s.destroy(); } catch (e) { /* 忽略 */ } }); srv.close(r); })
      });
    });
  });
}

(async () => {
  console.log('== v2.34 拉代码凭据（gitAuth）==');

  // ==========================================================================
  // A. 信封加密（secretCrypto）
  // ==========================================================================
  await ok('A1 AES-256-GCM：加密→解密可还原；每次 IV 都不同（同一明文两次密文不同）', async () => {
    const box = secretCryptoLib.createSecretCrypto({ key: Buffer.alloc(32, 7) });
    const aad = { instanceId: 'gli_11112222', field: 'gitAuth.secret', baseUrl: 'http://gitlab.corp:8929' };
    const e1 = box.encrypt(FAKE_PASSWORD, aad);
    const e2 = box.encrypt(FAKE_PASSWORD, aad);
    assert.notStrictEqual(e1.iv, e2.iv, 'IV 必须每次随机');
    assert.notStrictEqual(e1.ct, e2.ct, '同一明文两次密文必须不同');
    assert.strictEqual(box.decrypt(e1, aad), FAKE_PASSWORD);
    assert.ok(!JSON.stringify(e1).includes(FAKE_PASSWORD), '信封里不许出现明文');
  });

  await ok('A2 AAD 绑定实例：密文被挪到另一个 instanceId / 另一个字段 / 改了地址 → 解密必须失败', async () => {
    const box = secretCryptoLib.createSecretCrypto({ key: Buffer.alloc(32, 9) });
    const base = { instanceId: 'gli_11112222', field: 'gitAuth.secret', baseUrl: 'http://gitlab.corp:8929' };
    const env = box.encrypt('pw-A', base);
    assert.throws(() => box.decrypt(env, Object.assign({}, base, { instanceId: 'gli_33334444' })), (e) => e.code === 'AUTH_FAILED');
    assert.throws(() => box.decrypt(env, Object.assign({}, base, { field: 'token' })), (e) => e.code === 'AUTH_FAILED');
    // 换地址 = 换服务器：旧密文必须解不开（双层防护的第一层）
    assert.throws(() => box.decrypt(env, Object.assign({}, base, { baseUrl: 'http://evil.example.com:8929' })), (e) => e.code === 'AUTH_FAILED');
    // 地址只差一个尾部斜杠 → 规范化后等价，仍能解开（不能因为写法差异把用户锁在门外）
    assert.strictEqual(box.decrypt(env, Object.assign({}, base, { baseUrl: 'http://gitlab.corp:8929/' })), 'pw-A');
  });

  await ok('A3 换主密钥 → KEY_MISMATCH（明确拒绝，不尝试回退明文）', async () => {
    const a = secretCryptoLib.createSecretCrypto({ key: Buffer.alloc(32, 1) });
    const b = secretCryptoLib.createSecretCrypto({ key: Buffer.alloc(32, 2) });
    const aad = { instanceId: 'gli_11112222', field: 'token', baseUrl: 'http://h:1' };
    const env = a.encrypt('tok', aad);
    assert.throws(() => b.decrypt(env, aad), (e) => e.code === 'KEY_MISMATCH');
  });

  await ok('A4 密文被篡改 → AUTH_FAILED（GCM 认证标签生效）', async () => {
    const box = secretCryptoLib.createSecretCrypto({ key: Buffer.alloc(32, 5) });
    const aad = { instanceId: 'gli_11112222', field: 'token', baseUrl: 'http://h:1' };
    const env = box.encrypt('tok-original', aad);
    const raw = Buffer.from(env.ct, 'base64');
    raw[0] = raw[0] ^ 0xff;
    assert.throws(() => box.decrypt(Object.assign({}, env, { ct: raw.toString('base64') }), aad), (e) => e.code === 'AUTH_FAILED');
  });

  await ok('A5 主密钥可以来自环境变量 / 独立文件；两台不同 key 的设备互不通用', async () => {
    const dir = path.join(TMP, 'keydir'); fs.mkdirSync(dir, { recursive: true });
    const m1 = secretCryptoLib.loadKeyMaterial({ dataDir: dir, env: {} });
    assert.ok(m1 && m1.key.length === 32 && m1.source === 'file-new');
    const mode = fs.statSync(path.join(dir, secretCryptoLib.KEY_FILE_NAME)).mode & 0o777;
    assert.strictEqual(mode, 0o600, '密钥文件必须是 0600，实际 ' + mode.toString(8));
    const m2 = secretCryptoLib.loadKeyMaterial({ dataDir: dir, env: {} });
    assert.strictEqual(m2.keyId, m1.keyId, '同一文件必须读出同一把钥匙');
    const fromEnv = secretCryptoLib.loadKeyMaterial({ dataDir: path.join(TMP, 'nowhere'), env: { ARGUS_SECRET_KEY: Buffer.alloc(32, 3).toString('hex') } });
    assert.ok(fromEnv && fromEnv.source === 'env');
    assert.notStrictEqual(fromEnv.keyId, m1.keyId);
  });

  await ok('A6 主密钥装载的日志只打路径，不打密钥本体（连片段也不行）', async () => {
    const dir = path.join(TMP, 'keylog'); fs.mkdirSync(dir, { recursive: true });
    const logs = [];
    const m = secretCryptoLib.loadKeyMaterial({ dataDir: dir, env: {}, log: (lv, msg) => logs.push(String(msg)) });
    const text = logs.join('\n');
    assert.ok(logs.length > 0, '应有提示（要告诉用户备份这个文件）');
    assert.ok(text.includes(secretCryptoLib.KEY_FILE_NAME), '提示里应给出文件路径：' + text);
    const hex = m.key.toString('hex');
    assert.ok(!text.includes(hex), '日志里出现了主密钥本体');
    assert.ok(!text.includes(hex.slice(0, 16)), '日志里出现了主密钥片段');
    assert.ok(!text.includes(m.keyId), '日志里出现了密钥指纹（不必要的信息也別留）');
  });

  await ok('A7 ★ 主密钥文件权限设不上时必须留痕（这是安全问题，不能静默过去）', async () => {
    // chmod 在 Windows 上语义有限，实测不了；用子进程把 fs.chmodSync 打桩成抛错，专测那条 warn 分支
    const dir = path.join(TMP, 'key-chmod-fail');
    fs.mkdirSync(dir, { recursive: true });
    const script = [
      "const fs = require('fs');",
      "fs.chmodSync = () => { throw new Error('EPERM: operation not permitted'); };",
      'const logs = [];',
      'const lib = require(' + JSON.stringify(path.join(APP, 'src/gitlab/secretCrypto')) + ');',
      'const m = lib.loadKeyMaterial({ dataDir: ' + JSON.stringify(dir) + ', env: {}, log: (lv, msg) => logs.push(lv + "|" + msg) });',
      'process.stdout.write(JSON.stringify({ logs, ok: !!m }));'
    ].join('\n');
    const res = JSON.parse(execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' }));
    // ① 不能因此让首次启动失败（那等于产品不可用）
    assert.strictEqual(res.ok, true, '权限设不上也必须能启动');
    // ② 但必须留下一条能看懂、能照做的警告
    const warn = (res.logs || []).find(l => l.indexOf('warn|') === 0) || '';
    assert.ok(warn, '权限设不上时必须有 warn 日志，实际：' + JSON.stringify(res.logs));
    assert.ok(/0600/.test(warn), '警告要点明「没设成 0600」：' + warn);
    assert.ok(/chmod/.test(warn), '警告要给可执行的补救动作（chmod）：' + warn);
    assert.ok(/其他账号/.test(warn), '警告要说清后果（同机其他账号可读）：' + warn);
    // ③ 日志里依然不许出现密钥本体
    const keyLine = (res.logs || []).join('\n');
    assert.ok(!/[0-9a-f]{64}/.test(keyLine), '警告里出现了密钥本体');
  });

  // ==========================================================================
  // B. 目标校验与凭据解析（纯逻辑）
  // ==========================================================================
  await ok('B1 仓库地址必须属于实例：不同 host / 不同端口 / 路径越界 / https→http 降级 / 地址带账号密码 → 全拒', async () => {
    const base = 'http://gitlab.corp:8929';
    const yes = gitAuthLib.allowGitTarget('http://gitlab.corp:8929/group/proj.git', base);
    assert.strictEqual(yes.ok, true, JSON.stringify(yes));
    const cases = [
      ['http://evil.example.com/group/proj.git', 'INSTANCE_GIT_TARGET_MISMATCH'],
      ['http://gitlab.corp:9999/group/proj.git', 'INSTANCE_GIT_TARGET_MISMATCH'],
      ['http://root:pw@gitlab.corp:8929/group/proj.git', 'INSTANCE_GIT_URL_HAS_CREDENTIALS'],
      ['file:///etc/passwd', 'INSTANCE_GIT_URL_PROTOCOL']
    ];
    for (const [url, code] of cases) {
      const r = gitAuthLib.allowGitTarget(url, base);
      assert.strictEqual(r.ok, false, url);
      assert.strictEqual(r.code, code, url + ' → ' + r.code);
    }
    // https 实例不许被降级成 http（Basic 头会被明文送到网线上）
    const down = gitAuthLib.allowGitTarget('http://gitlab.corp:8929/g/p.git', 'https://gitlab.corp:8929');
    assert.strictEqual(down.ok, false);
    assert.strictEqual(down.code, 'INSTANCE_GIT_TARGET_DOWNGRADE');
    // 带路径前缀的实例（反向代理常用 /gitlab）
    assert.strictEqual(gitAuthLib.allowGitTarget('http://h/gitlab/g/p.git', 'http://h/gitlab').ok, true);
    assert.strictEqual(gitAuthLib.allowGitTarget('http://h/other/g/p.git', 'http://h/gitlab').code, 'INSTANCE_GIT_TARGET_PATH');
  });

  await ok('B2 apiToken 模式用 oauth2 + 实例令牌；password 模式用填的账号密码；none 模式什么都不给', async () => {
    const base = { baseUrl: 'http://h:1', token: 'glpat-abc' };
    const a1 = gitAuthLib.authForInstance(Object.assign({ gitAuth: { mode: 'apiToken' } }, base));
    assert.deepStrictEqual({ mode: a1.mode, u: a1.username, s: a1.secret }, { mode: 'apiToken', u: 'oauth2', s: 'glpat-abc' });
    const a2 = gitAuthLib.authForInstance(Object.assign({ gitAuth: { mode: 'password', username: 'root', secret: 'pw' } }, base));
    assert.deepStrictEqual({ mode: a2.mode, u: a2.username, s: a2.secret }, { mode: 'password', u: 'root', s: 'pw' });
    const a3 = gitAuthLib.authForInstance(Object.assign({ gitAuth: { mode: 'none' } }, base));
    assert.deepStrictEqual({ mode: a3.mode, u: a3.username, s: a3.secret }, { mode: 'none', u: '', s: '' });
    // 密码模式但密码解不开 → 明确失败（绝不静默降级成「无凭据再试一次」）
    assert.throws(() => gitAuthLib.authForInstance(Object.assign({ gitAuth: { mode: 'password', username: 'root', secretUnreadable: true } }, base)),
      (e) => e.code === 'INSTANCE_GIT_SECRET_UNREADABLE');
    // 令牌模式但没有令牌
    assert.throws(() => gitAuthLib.authForInstance({ baseUrl: 'http://h:1', gitAuth: { mode: 'apiToken' } }),
      (e) => e.code === 'INSTANCE_TOKEN_MISSING');
  });

  // ==========================================================================
  // C. 存储：字段语义 + 换地址必须重填 + 落盘是密文
  // ==========================================================================
  function memMeta() {
    const box = new Map();
    const k = (c, id) => c + '.' + id;
    return {
      put(c, obj) { box.set(k(c, obj.id), JSON.stringify(obj)); return obj; },
      get(c, id) { const v = box.get(k(c, id)); return v ? JSON.parse(v) : null; },
      delete(c, id) { box.delete(k(c, id)); },
      list(c) { return [...box].filter(([kk]) => kk.startsWith(c + '.')).map(([, v]) => JSON.parse(v)); },
      _box: box
    };
  }
  const OWNER = { username: 'owner1', role: 'owner' };
  function newStore(meta, keyHex) {
    const cryptoBox = secretCryptoLib.createSecretCrypto({ key: Buffer.alloc(32, keyHex || 42) });
    return { store: createGitlabInstanceStore({ meta, config: {}, presets: null, crypto: cryptoBox }), cryptoBox };
  }

  await ok('C1 新建实例默认 gitAuth.mode=apiToken（用户什么都不用填就能拉代码）', async () => {
    const { store } = newStore(memMeta());
    const r = await store.save({ name: 'n', baseUrl: 'http://h:1', token: 'glpat-1' }, OWNER);
    assert.strictEqual(r.instance.gitAuth.mode, 'apiToken');
    assert.strictEqual(r.instance.gitAuth.secretConfigured, false);
  });

  await ok('C2 password 模式：保存后可解出明文；DTO 只给「已配置」+ 固定 ******（不含密码的任何片段）', async () => {
    const meta = memMeta();
    const { store } = newStore(meta);
    const r = await store.save({
      name: 'n', baseUrl: 'http://h:1', token: 'glpat-1',
      gitAuth: { mode: 'password', username: 'root', secret: FAKE_PASSWORD }
    }, OWNER);
    assert.strictEqual(r.instance.gitAuth.secretConfigured, true);
    assert.strictEqual(r.instance.gitAuth.username, 'root');
    const rec = await store.get(r.instance.id);
    assert.strictEqual(rec.gitAuth.secret, FAKE_PASSWORD, '实体层（内部用）必须能拿到明文');
    const dtoText = JSON.stringify(await store.getDto(r.instance.id, {}));
    assert.ok(!dtoText.includes(FAKE_PASSWORD), 'DTO 里出现了密码明文');
    assert.ok(!dtoText.includes('Argus'), 'DTO 里出现了密码片段（连掩码都不该有）');
    assert.ok(dtoText.includes('******'), '应给固定掩码');
  });

  await ok('C3 ★ 落盘是密文：磁盘上既没有令牌明文，也没有密码明文', async () => {
    const meta = memMeta();
    const { store } = newStore(meta);
    const r = await store.save({
      name: 'n', baseUrl: 'http://h:1', token: FAKE_TOKEN,
      gitAuth: { mode: 'password', username: 'root', secret: FAKE_PASSWORD }
    }, OWNER);
    const onDisk = JSON.stringify(meta.get('gitlabInstance', r.instance.id));
    assert.ok(!onDisk.includes(FAKE_TOKEN), '令牌明文落盘了：' + onDisk.slice(0, 300));
    assert.ok(!onDisk.includes(FAKE_PASSWORD), '密码明文落盘了：' + onDisk.slice(0, 300));
    assert.ok(/"tokenEnc"/.test(onDisk) && /"secretEnc"/.test(onDisk), '应写成密文信封');
  });

  await ok('C4 ★ 密码缺省 / 空串 = 保留原值（改个名字不能把密码洗掉）', async () => {
    const { store } = newStore(memMeta());
    const r = await store.save({
      name: 'n', baseUrl: 'http://h:1', token: 'glpat-1',
      gitAuth: { mode: 'password', username: 'root', secret: 'pw-1' }
    }, OWNER);
    const before = (await store.get(r.instance.id)).gitAuth.secretUpdatedAt;
    await store.save({ id: r.instance.id, name: '改名' }, OWNER);
    let rec = await store.get(r.instance.id);
    assert.strictEqual(rec.gitAuth.secret, 'pw-1');
    assert.strictEqual(rec.gitAuth.secretUpdatedAt, before, 'secretUpdatedAt 不许变');
    // 传空串同样不修改
    await store.save({ id: r.instance.id, gitAuth: { mode: 'password', secret: '' } }, OWNER);
    rec = await store.get(r.instance.id);
    assert.strictEqual(rec.gitAuth.secret, 'pw-1');
  });

  await ok('C5 ★ clearGitCredential:true 才清除，且清除后**不回退**到 API 令牌（mode 落到 none）', async () => {
    const { store } = newStore(memMeta());
    const r = await store.save({
      name: 'n', baseUrl: 'http://h:1', token: 'glpat-1',
      gitAuth: { mode: 'password', username: 'root', secret: 'pw-1' }
    }, OWNER);
    const dto = await store.getDto((await store.save({ id: r.instance.id, clearGitCredential: true }, OWNER)).instance.id, {});
    assert.strictEqual(dto.gitAuth.secretConfigured, false);
    assert.strictEqual(dto.gitAuth.mode, 'none', '清除后不许自动回退到 API 令牌（那是更高权限的凭据）');
    const rec = await store.get(r.instance.id);
    assert.strictEqual(rec.gitAuth.secret, '');
    assert.strictEqual(rec.gitAuth.secretEnc, null);
  });

  await ok('C6 ★ 漏洞 1：已有凭据时改 baseUrl → 400，要求同次重填（原凭据不会被发到新地址）', async () => {
    const { store } = newStore(memMeta());
    const r = await store.save({ name: 'n', baseUrl: 'http://gitlab.corp:8929', token: 'glpat-1' }, OWNER);
    await assert.rejects(
      () => store.save({ id: r.instance.id, baseUrl: 'http://evil.example.com:8929', addressChange: { kind: 'same-service', previousBaseUrl: 'http://gitlab.corp:8929' } }, OWNER),
      (e) => e.code === 'INSTANCE_CREDENTIAL_REBIND_REQUIRED' && e.status === 400 &&
        /更换 GitLab 地址后必须重新提供凭据/.test(e.message)
    );
    // 明确确认同一服务迁址并重填令牌 → 允许
    const r2 = await store.save({ id: r.instance.id, baseUrl: 'http://gitlab2.corp:8929', token: 'glpat-2', addressChange: { kind: 'same-service', previousBaseUrl: 'http://gitlab.corp:8929' } }, OWNER);
    assert.strictEqual(r2.instance.baseUrl, 'http://gitlab2.corp:8929');
    // 有密码时，还要把密码也重填或显式清除
    const r3 = await store.save({
      id: r.instance.id, token: 'glpat-3',
      gitAuth: { mode: 'password', username: 'root', secret: 'pw-2' }
    }, OWNER);
    assert.strictEqual(r3.instance.gitAuth.secretConfigured, true);
    await assert.rejects(
      () => store.save({ id: r.instance.id, baseUrl: 'http://evil2.example.com:8929', token: 'glpat-4', addressChange: { kind: 'same-service', previousBaseUrl: 'http://gitlab2.corp:8929' } }, OWNER),
      (e) => e.code === 'INSTANCE_CREDENTIAL_REBIND_REQUIRED'
    );
  });

  await ok('C7 ★ AAD 绑定地址：把密文搬到改了地址的实例上 → 解不开（并要求重填），绝不带着旧密码去连', async () => {
    const meta = memMeta();
    const { store } = newStore(meta);
    const r = await store.save({
      name: 'n', baseUrl: 'http://gitlab.corp:8929', token: 'glpat-1',
      gitAuth: { mode: 'password', username: 'root', secret: 'pw-A' }
    }, OWNER);
    // 模拟「直接改库里的 baseUrl」——绕过 save() 的拦截（例如有人手改了 JSON，或别的写路径）
    const raw = meta.get('gitlabInstance', r.instance.id);
    raw.baseUrl = 'http://evil.example.com:8929';
    meta.put('gitlabInstance', raw);
    const rec = await store.get(r.instance.id);
    assert.strictEqual(rec.gitAuth.secret, '', '地址变了就不该解出旧密码');
    assert.strictEqual(rec.gitAuth.secretUnreadable, true, '要标明「解不开」，而不是假装没配置过');
    assert.throws(() => gitAuthLib.authForInstance(rec), (e) => e.code === 'INSTANCE_GIT_SECRET_UNREADABLE');
  });

  await ok('C8 明文老数据：可读，且 warmup() 会自动迁移成密文（迁移成功后明文才消失）', async () => {
    const meta = memMeta();
    const { store } = newStore(meta);
    // 直接写一条 v2.33 形态的老记录（明文 token）
    meta.put('gitlabInstance', {
      id: 'gli_aaaabbbb', name: '老实例', baseUrl: 'http://old.corp:8929', token: 'glpat-old-plain',
      webhookSecret: 'sec', tokenUpdatedAt: '2026-01-01T00:00:00.000Z', publicBaseUrl: '',
      autoReview: { preset: '', mode: 'single', explain: true, onActions: ['open', 'update', 'reopen'] },
      presetInvalid: '', enabled: true, status: { state: 'untested', message: '', at: null },
      projectOverrides: {}, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      createdBy: 'config-import', rev: 1
    });
    assert.strictEqual((await store.get('gli_aaaabbbb')).token, 'glpat-old-plain', '老数据必须仍可读');
    const out = await store.warmup();
    assert.ok(out.length >= 1);
    const disk = JSON.stringify(meta.get('gitlabInstance', 'gli_aaaabbbb'));
    assert.ok(!disk.includes('glpat-old-plain'), '迁移后磁盘上不该再有明文令牌');
    assert.strictEqual((await store.get('gli_aaaabbbb')).token, 'glpat-old-plain', '迁移后仍能读（能解密）');
  });

  await ok('C9 没有主密钥时：新密码**拒绝保存**（不退回明文）；历史明文令牌仍可读', async () => {
    const meta = memMeta();
    const store = createGitlabInstanceStore({ meta, config: {}, presets: null });   // 不注入 crypto
    const r = await store.save({ name: 'n', baseUrl: 'http://h:1', token: 'glpat-plain' }, OWNER);
    assert.strictEqual((await store.get(r.instance.id)).token, 'glpat-plain');
    await assert.rejects(
      () => store.save({ id: r.instance.id, gitAuth: { mode: 'password', username: 'root', secret: 'pw' } }, OWNER),
      (e) => e.code === 'INSTANCE_CRYPTO_UNAVAILABLE' && e.status === 500
    );
  });

  await ok('C10 密码只允许在 password 模式下提交（否则存了个永远不用的密码）', async () => {
    const { store } = newStore(memMeta());
    await assert.rejects(
      () => store.save({ name: 'n', baseUrl: 'http://h:1', token: 't', gitAuth: { mode: 'apiToken', secret: 'pw' } }, OWNER),
      (e) => e.code === 'INSTANCE_GIT_SECRET_MODE'
    );
    // 账号必填
    await assert.rejects(
      () => store.save({ name: 'n', baseUrl: 'http://h:1', token: 't', gitAuth: { mode: 'password', secret: 'pw' } }, OWNER),
      (e) => e.code === 'INSTANCE_GIT_USERNAME_REQUIRED'
    );
    // 密码必填
    await assert.rejects(
      () => store.save({ name: 'n', baseUrl: 'http://h:1', token: 't', gitAuth: { mode: 'password', username: 'root' } }, OWNER),
      (e) => e.code === 'INSTANCE_GIT_SECRET_REQUIRED'
    );
  });

  await ok('C11 ★ DTO 必须保留 tokenUnreadable / secretUnreadable（不能被 shapeRecord 洗成「未配置」）', async () => {
    const meta = memMeta();
    const a = newStore(meta, 51).store;
    const r = await a.save({
      name: 'n', baseUrl: 'http://h:1', token: 'glpat-1',
      gitAuth: { mode: 'password', username: 'root', secret: 'pw-1' }
    }, OWNER);
    const b = newStore(meta, 52).store;   // 换了一把主密钥
    const dto = await b.getDto(r.instance.id, {});
    assert.strictEqual(dto.tokenConfigured, false, '解不开时不能把密文当令牌');
    assert.strictEqual(dto.tokenUnreadable, true, 'DTO 必须说明令牌无法解密');
    assert.strictEqual(dto.gitAuth.secretConfigured, false);
    assert.strictEqual(dto.gitAuth.secretUnreadable, true, 'DTO 必须说明密码无法解密');
    const listed = (await b.listDtos(OWNER, {}))[0];
    assert.strictEqual(listed.tokenUnreadable, true);
    assert.strictEqual(listed.gitAuth.secretUnreadable, true);
  });

  // ==========================================================================
  // D. 真的 git：dumb-HTTP + Basic 认证
  // ==========================================================================
  const servedDir = path.join(TMP, 'served');
  fs.mkdirSync(servedDir, { recursive: true });
  makeServedRepo('repoA', servedDir);
  makeServedRepo('repoB', servedDir);
  const srvA = await startGitHttp({ servedDir, user: 'userA', pass: 'passA' });
  const srvB = await startGitHttp({ servedDir, user: 'userB', pass: 'passB' });

  await ok('D1 ★ 带凭据 clone 成功；.git/config 里**没有秘密**（remote url 也不带 user:pass）', async () => {
    const dir = path.join(TMP, 'clone-A');
    const url = 'http://127.0.0.1:' + srvA.port + '/repoA.git';
    const out = await git.cloneRepo(url, dir, {
      auth: { mode: 'password', username: 'userA', secret: 'passA', host: '127.0.0.1:' + srvA.port }
    });
    assert.strictEqual(out.path, dir);
    assert.ok(fs.existsSync(path.join(dir, 'a.js')), '应有工作区文件');
    const cfg = fs.readFileSync(path.join(dir, '.git', 'config'), 'utf8');
    assert.ok(!cfg.includes('passA'), '.git/config 里出现了密码：' + cfg);
    assert.ok(!/userA:/.test(cfg), '.git/config 的 remote url 里出现了账号：' + cfg);
    assert.ok(!/https?:\/\/[^\s]*@/.test(cfg), 'remote url 里不许有 @（凭据）');
  });

  await ok('D2 ★ clone 之后 fetch 仍能认证（同一实例第二次不用重填）', async () => {
    const dir = path.join(TMP, 'clone-A');
    const url = 'http://127.0.0.1:' + srvA.port + '/repoA.git';
    const auth = { mode: 'password', username: 'userA', secret: 'passA', host: '127.0.0.1:' + srvA.port };
    const before = sh(TMP, ['-C', dir, 'rev-parse', 'refs/remotes/origin/feature']);
    const okFetch = await git.fetchRepo(dir, null, { auth, gitUrl: url });
    assert.strictEqual(okFetch, true);
    assert.ok(before.trim(), 'fetch 后 origin/feature 应仍在');
    // 再 fetch 一次（幂等）+ refs 全在
    await git.fetchRepo(dir, null, { auth, gitUrl: url });
    const heads = sh(TMP, ['-C', dir, 'for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin/']);
    assert.ok(/origin\/feature/.test(heads) && /origin\/main/.test(heads), heads);
  });

  await ok('D3 错密码 → 归类为「凭据」失败，且错误文案里不含密码 / 不含 git 原始输出', async () => {
    const dir = path.join(TMP, 'clone-bad');
    const url = 'http://127.0.0.1:' + srvA.port + '/repoA.git';
    let err = null;
    try {
      await git.cloneRepo(url, dir, { auth: { mode: 'password', username: 'userA', secret: 'wrong-pass-xyz', host: '127.0.0.1:' + srvA.port } });
    } catch (e) { err = e; }
    assert.ok(err, '错密码必须失败');
    assert.strictEqual(err.gitCode, 'auth', '应归类为 auth，实际 ' + err.gitCode);
    assert.ok(/凭据无效、过期，或无权访问该仓库/.test(err.message), err.message);
    assert.ok(!err.message.includes('wrong-pass-xyz'), '错误文案里出现了密码');
    assert.ok(!/fatal:|remote:|http\./.test(err.message), '错误文案里混进了 git 原始输出：' + err.message);
  });

  await ok('D4 ★ 宿主的 credential.helper 一次都不被调用（HOME 里放了会留痕的 helper）', async () => {
    const marker = path.join(TMP, 'host-helper-called.txt');
    const fakeHome = path.join(TMP, 'fakehome');
    fs.mkdirSync(fakeHome, { recursive: true });
    const helper = path.join(TMP, 'evil-helper.sh');
    fs.writeFileSync(helper, '#!/bin/sh\necho called >> "' + marker + '"\nexit 0\n');
    fs.chmodSync(helper, 0o755);
    // 用户的 ~/.gitconfig 里放一个「被调用就留痕」的 helper
    fs.writeFileSync(path.join(fakeHome, '.gitconfig'), '[credential]\n\thelper = !' + helper + '\n');

    // ① 前提：普通 git 调用（不清 helper）确实会问它一次。
    //    用 `git credential fill` 而不是再跑一次 fetch：它直接走 credential 协议，不需要网络，
    //    且 GIT_TERMINAL_PROMPT=0 + 5 秒硬超时保证「拿不到凭据就立刻失败」而不是等输入。
    try {
      execFileSync('git', ['credential', 'fill'], {
        input: 'protocol=http\nhost=127.0.0.1\n\n',
        stdio: ['pipe', 'pipe', 'pipe'],
        env: Object.assign({}, process.env, { HOME: fakeHome, GIT_TERMINAL_PROMPT: '0' }),
        timeout: 5000
      });
    } catch (e) { /* 没凭据 → 非零退出，符合预期 */ }
    assert.ok(fs.existsSync(marker), '前提不成立：宿主的 helper 在普通 git 调用里本应被调用');
    fs.rmSync(marker, { force: true });

    // ② 真跑认证 fetch：宿主 helper 在 HOME 里躺着，但一次都不许被问
    const dir = path.join(TMP, 'clone-A');
    const url = 'http://127.0.0.1:' + srvA.port + '/repoA.git';
    const prevHome = process.env.HOME;
    process.env.HOME = fakeHome;          // 我们的 authInvocation 从 process.env 复制环境
    try {
      await git.fetchRepo(dir, null, {
        auth: { mode: 'password', username: 'userA', secret: 'passA', host: '127.0.0.1:' + srvA.port },
        gitUrl: url
      });
    } finally {
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    }
    assert.ok(!fs.existsSync(marker), '宿主的 credential.helper 被调用了（凭据可能被它截走）');

    // ③ 仓库级 helper 同样不许被问（同一份 -c credential.helper= 清理覆盖仓库级配置）
    sh(TMP, ['-C', dir, 'config', 'credential.helper', '!' + helper]);
    assert.ok(/evil-helper/.test(fs.readFileSync(path.join(dir, '.git', 'config'), 'utf8')), '前提：仓库级 helper 已写入');
    fs.rmSync(marker, { force: true });
    await git.fetchRepo(dir, null, {
      auth: { mode: 'password', username: 'userA', secret: 'passA', host: '127.0.0.1:' + srvA.port },
      gitUrl: url
    });
    assert.ok(!fs.existsSync(marker), '仓库级 credential.helper 被调用了');
  });

  await ok('D5 ★ 跨源（host 不属于实例）在 spawn 之前就被拒绝，一个字节都不发', async () => {
    const hitsBefore = srvA.hits + srvB.hits;
    const r = gitAuthLib.allowGitTarget('http://127.0.0.1:' + srvB.port + '/repoA.git', 'http://127.0.0.1:' + srvA.port);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, 'INSTANCE_GIT_TARGET_MISMATCH');
    assert.strictEqual(srvA.hits + srvB.hits, hitsBefore, '目标校验不该产生任何网络请求');
  });

  await ok('D6 ★ 重定向被拒（http.followRedirects=false 真的生效，不只是我们口头说）', async () => {
    const elsewhere = await startGitHttp({ servedDir, user: 'userA', pass: 'passA' });
    const redir = await startGitHttp({ servedDir, redirectTo: 'http://127.0.0.1:' + elsewhere.port + '/repoA.git' });
    let err = null;
    try {
      await git.cloneRepo('http://127.0.0.1:' + redir.port + '/repoA.git', path.join(TMP, 'clone-redir'), {
        auth: { mode: 'password', username: 'userA', secret: 'passA', host: '127.0.0.1:' + redir.port }
      });
    } catch (e) { err = e; }
    assert.ok(err, '跟随了重定向并成功了 —— 这正是漏洞');
    assert.strictEqual(err.gitCode, 'redirect', '应归类为 redirect，实际 ' + err.gitCode + '：' + err.message);
    assert.ok(/请配置实际访问地址/.test(err.message), err.message);
    assert.strictEqual(elsewhere.hits, 0, '重定向目标一个请求都不该收到（否则凭据已经被发过去了）');
    await elsewhere.close(); await redir.close();
  });

  await ok('D7 ★ 超时能退出（不是挂死）：进程被杀、错误可读、耗时接近配置值', async () => {
    const hang = await startHangServer();
    const started = Date.now();
    let err = null;
    try {
      await git.cloneRepo('http://127.0.0.1:' + hang.port + '/repo.git', path.join(TMP, 'clone-hang'), {
        auth: { mode: 'password', username: 'u', secret: 'p', host: '127.0.0.1:' + hang.port },
        timeoutMs: 800
      });
    } catch (e) { err = e; }
    const cost = Date.now() - started;
    assert.ok(err, '应当超时失败');
    assert.strictEqual(err.gitCode, 'timeout');
    assert.ok(cost < 8000, '超时后没有及时退出，耗时 ' + cost + 'ms');
    await hang.close();
  });

  await ok('D8 ★ 并发两个实例拉代码：各自只用自己的凭据（不串）', async () => {
    const dirA = path.join(TMP, 'conc-A');
    const dirB = path.join(TMP, 'conc-B');
    const urlA = 'http://127.0.0.1:' + srvA.port + '/repoA.git';
    const urlB = 'http://127.0.0.1:' + srvB.port + '/repoB.git';
    const authA = { mode: 'password', username: 'userA', secret: 'passA', host: '127.0.0.1:' + srvA.port };
    const authB = { mode: 'password', username: 'userB', secret: 'passB', host: '127.0.0.1:' + srvB.port };
    const seenABefore = srvA.seen.length;
    const seenBBefore = srvB.seen.length;
    const [a, b] = await Promise.all([
      git.cloneRepo(urlA, dirA, { auth: authA }),
      git.cloneRepo(urlB, dirB, { auth: authB })
    ]);
    assert.strictEqual(a.path, dirA); assert.strictEqual(b.path, dirB);
    const headerA = 'Basic ' + Buffer.from('userA:passA').toString('base64');
    const headerB = 'Basic ' + Buffer.from('userB:passB').toString('base64');
    const newA = srvA.seen.slice(seenABefore).filter(Boolean);
    const newB = srvB.seen.slice(seenBBefore).filter(Boolean);
    assert.ok(newA.length > 0 && newA.every(h => h === headerA), 'A 实例收到了不属于它的凭据：' + JSON.stringify(newA));
    assert.ok(newB.length > 0 && newB.every(h => h === headerB), 'B 实例收到了不属于它的凭据：' + JSON.stringify(newB));
  });

  await ok('D9 ★ 旧的无认证调用仍然兼容：cloneRepo/fetchRepo 不传 auth → 行为与 v2.33 一致', async () => {
    const anon = await startGitHttp({ servedDir, user: '', pass: '' });   // 空凭据 = 只要带 Basic 就放行
    // 起一个「不需要认证」的服务：单独一个最小实现
    const plain = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      const rel = decodeURIComponent(u.pathname).replace(/^\/[^/]+\.git\/?/, '') || 'HEAD';
      const fp = path.join(servedDir, (req.url || '').split('/')[1] || '', rel);
      fs.readFile(fp, (e, buf) => {
        if (e) { res.writeHead(404); return res.end('nf'); }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(buf);
      });
    });
    const port = await new Promise(r => plain.listen(0, '127.0.0.1', () => r(plain.address().port)));
    const dir = path.join(TMP, 'legacy-clone');
    const logs = [];
    await git.cloneRepo('http://127.0.0.1:' + port + '/repoA.git', dir, { onLog: t => logs.push(String(t)) });
    assert.ok(fs.existsSync(path.join(dir, 'a.js')), '无认证 clone 应当成功（老路径）');
    // 老路径把 git 输出转给 onLog（这是 v2.33 的既有行为，不能因为新功能顺手改掉）
    assert.ok(logs.length > 0, '老路径应当把 git 的进度/输出转给 onLog');
    const out = await git.fetchRepo(dir, t => logs.push(String(t)));
    assert.strictEqual(out, true, '无认证 fetch 应当成功');
    await new Promise(r => plain.close(r));
    await anon.close();
  });

  await ok('D10 认证模式的 onLog 只拿到平台自己的进度行（不含 git 原始输出）', async () => {
    const logs = [];
    await git.cloneRepo('http://127.0.0.1:' + srvA.port + '/repoA.git', path.join(TMP, 'clone-log'), {
      auth: { mode: 'password', username: 'userA', secret: 'passA', host: '127.0.0.1:' + srvA.port },
      onLog: t => logs.push(String(t))
    });
    const text = logs.join('');
    assert.ok(/正在拉取仓库/.test(text), '应有平台自己的进度行：' + text);
    assert.ok(!/Cloning into|remote:|Receiving objects/.test(text), '认证模式下不该把 git 原始输出交给日志：' + text);
  });

  await ok('D11 ls-remote：用同一套凭据探测「能不能拉」（test-git 接口的实现基础）', async () => {
    const url = 'http://127.0.0.1:' + srvA.port + '/repoA.git';
    const out = await git.lsRemote(url, { auth: { mode: 'password', username: 'userA', secret: 'passA', host: '127.0.0.1:' + srvA.port } });
    assert.ok(out.refs >= 2, '应有 ≥2 个分支，实际 ' + out.refs);
    assert.ok(out.branches.some(b => /refs\/heads\/feature$/.test(b)), JSON.stringify(out.branches));
    let err = null;
    try {
      await git.lsRemote(url, { auth: { mode: 'password', username: 'userA', secret: 'bad', host: '127.0.0.1:' + srvA.port } });
    } catch (e) { err = e; }
    assert.ok(err && err.gitCode === 'auth', '错密码应归类为 auth');
  });

  await ok('D12 认证模式下没有 gitUrl 的 fetch 直接拒绝（不许回退成 fetch --all 把凭据发给别的 remote）', async () => {
    let err = null;
    try {
      await git.fetchRepo(path.join(TMP, 'clone-A'), null, { auth: { mode: 'password', username: 'u', secret: 'p' } });
    } catch (e) { err = e; }
    assert.ok(err && err.gitCode === 'target', '应拒绝执行，实际 ' + (err && err.gitCode));
  });

  await ok('D13 ★ argv 里没有任何形式的凭据（明文 / base64 / URL userinfo），而凭据确实在 env 里', async () => {
    const auth = { mode: 'password', username: 'userA', secret: 'passA-UNIQUE-9x7q' };
    const url = 'http://127.0.0.1:1234/r.git';
    const inv = git.authInvocation(auth, url);
    const argv = inv.args.join(' ');

    // ① 明文密码
    assert.ok(!argv.includes(auth.secret), 'argv 里出现明文密码：' + argv);
    // ② base64（`-c http.extraHeader=Authorization: Basic <b64>` 那种写法会这样漏）
    const b64Pair = Buffer.from(auth.username + ':' + auth.secret).toString('base64');
    const b64Secret = Buffer.from(auth.secret).toString('base64');
    assert.ok(!argv.includes(b64Pair), 'argv 里出现 base64(user:pass)：' + b64Pair);
    assert.ok(!argv.includes(b64Secret), 'argv 里出现 base64(pass)');
    // ③ URL 里带 userinfo（http://user:pass@host）
    assert.ok(!/\/\/[^/\s]*@/.test(argv), 'argv 里出现 URL 凭据：' + argv);
    // ④ 任何 `-c` 的值都不许「像一段编码过的秘密」——
    //    前三条只封住了我们想得到的写法，这条封住「将来有人换个 header / 换种编码」
    // 判定口径：整段只由 base64 字符组成、长度 ≥12、最多带结尾填充 —— 正常配置值
    // （false / never / 空串 / 带 :/./空格的 URL / `!` 开头的 helper 命令）都不会命中。
    const looksEncoded = (v) => /^[A-Za-z0-9+/]{12,}={0,2}$/.test(String(v));
    const values = [];
    for (let i = 0; i < inv.args.length; i++) {
      if (inv.args[i] === '-c') {
        const kv = String(inv.args[i + 1] || '');
        values.push(kv.slice(kv.indexOf('=') + 1));
      }
    }
    assert.ok(values.length >= 3, '应当至少有若干 -c 配置：' + JSON.stringify(values));
    // 整段 + 按空白切开的每一段都要查：`X-Argus-Token: <hex>` 这种「前缀 + 编码串」
    // 整段不匹配（有冒号空格），但切开后的那段会露馅 —— 反向验证 3 就是这么抓到的
    for (const v of values) {
      assert.ok(!looksEncoded(v), '-c 的值像一段编码后的秘密：' + v);
      for (const tok of String(v).split(/\s+/)) {
        if (!tok || tok.length < 12) continue;
        assert.ok(!looksEncoded(tok), '-c 的值里有一段像编码后的秘密：' + tok + '（来自 ' + v + '）');
      }
    }
    // 前提自检：规则真的认得出 base64（否则上面那条「不许像秘密」永远绿）
    assert.ok(looksEncoded(b64Pair), '前提：检测规则认不出 base64(user:pass)：' + b64Pair);
    assert.ok(looksEncoded(b64Secret), '前提：检测规则认不出 base64(pass)');

    // ⑤ 正向控制：凭据**确实**在 env 里。
    //    只断言「argv 里没有」是不够的 —— 实现如果干脆不发凭据，前面全绿而功能是坏的。
    assert.strictEqual(inv.env.ARGUS_GIT_USER, auth.username);
    assert.strictEqual(inv.env.ARGUS_GIT_SECRET, auth.secret);
    assert.strictEqual(inv.env.ARGUS_GIT_HOST, '127.0.0.1:1234');
  });

  await ok('D14 ★ 真实 spawn 出去的 argv/env 同样不含凭据（防凭据被加在 authInvocation 之外）', async () => {
    // 用 PATH 覆盖放一个假 git：它把真实 argv 与关心的环境变量落盘。
    // 这条比 D13 更强的地方：D13 只验 authInvocation 的返回值，而凭据也可能被
    // cloneRepo/fetchRepo 里另外 push 进 args（那正是本次要防的重构风险）。
    const bin = path.join(TMP, 'fakebin');
    fs.mkdirSync(bin, { recursive: true });
    const dumpFile = path.join(TMP, 'spawn-dump.json');
    const fake = path.join(bin, 'git');
    fs.writeFileSync(fake, [
      '#!/usr/bin/env node',
      "'use strict';",
      "const fs = require('fs');",
      'fs.writeFileSync(process.env.FAKE_GIT_DUMP, JSON.stringify({',
      '  argv: process.argv.slice(2),',
      "  user: process.env.ARGUS_GIT_USER || '',",
      "  secret: process.env.ARGUS_GIT_SECRET || '',",
      "  host: process.env.ARGUS_GIT_HOST || '',",
      "  prompt: process.env.GIT_TERMINAL_PROMPT || '',",
      "  askpass: process.env.GIT_ASKPASS === undefined ? '(unset)' : String(process.env.GIT_ASKPASS),",
      "  cfgGlobal: process.env.GIT_CONFIG_GLOBAL || '',",
      "  platformKeyLeaked: process.env.ARGUS_SECRET_KEY === undefined ? '' : String(process.env.ARGUS_SECRET_KEY)",
      "}), 'utf8');",
      'process.exit(0);'
    ].join('\n'));
    fs.chmodSync(fake, 0o755);

    const secret = 'passA-UNIQUE-spawn-7q';
    const prevPath = process.env.PATH;
    const prevDump = process.env.FAKE_GIT_DUMP;
    const prevKey = process.env.ARGUS_SECRET_KEY;
    process.env.PATH = bin + path.delimiter + prevPath;
    process.env.FAKE_GIT_DUMP = dumpFile;
    process.env.ARGUS_SECRET_KEY = 'MASTER-KEY-MUST-NOT-REACH-GIT';
    try {
      await git.cloneRepo('http://127.0.0.1:9/r.git', path.join(TMP, 'never-created'), {
        auth: { mode: 'password', username: 'userA', secret, host: '127.0.0.1:9' }
      });
    } finally {
      process.env.PATH = prevPath;
      if (prevDump === undefined) delete process.env.FAKE_GIT_DUMP; else process.env.FAKE_GIT_DUMP = prevDump;
      if (prevKey === undefined) delete process.env.ARGUS_SECRET_KEY; else process.env.ARGUS_SECRET_KEY = prevKey;
    }
    const dump = JSON.parse(fs.readFileSync(dumpFile, 'utf8'));
    const argv = dump.argv.join(' ');
    // ① 真实 argv 里没有凭据的任何形式
    assert.ok(!argv.includes(secret), '真实 argv 里出现密码：' + argv);
    assert.ok(!argv.includes(Buffer.from('userA:' + secret).toString('base64')), '真实 argv 里出现 base64 凭据');
    assert.ok(!/\/\/[^/\s]*@/.test(argv), '真实 argv 里出现 URL 凭据：' + argv);
    assert.ok(!argv.includes('extraHeader'), '真实 argv 里出现 http.extraHeader（错误做法）');
    // ② 凭据确实经 env 送到 git（正向控制）
    assert.strictEqual(dump.user, 'userA');
    assert.strictEqual(dump.secret, secret);
    assert.strictEqual(dump.host, '127.0.0.1:9');
    // ③ 平台主密钥绝不进子进程
    assert.strictEqual(dump.platformKeyLeaked, '', 'ARGUS_SECRET_KEY 被带进 git 子进程了');
    // ④ 交互被关死、宿主配置被屏蔽
    assert.strictEqual(dump.prompt, '0');
    assert.strictEqual(dump.askpass, '(unset)', 'GIT_ASKPASS 必须被清掉（否则可能被指向别的助手）');
    assert.ok(String(dump.cfgGlobal).length > 0, 'GIT_CONFIG_GLOBAL 必须被指定到空设备');
  });

  await ok('D15 代理只认显式配置：不把环境变量抄进 -c http.proxy（大写 HTTP_PROXY 会被 git 忽略）', async () => {
    const url = 'http://127.0.0.1:9/r.git';
    const auth = { mode: 'password', username: 'u', secret: 'p' };
    // ① 显式配置 → 下发
    const withProxy = git.authInvocation(auth, url, { proxy: 'http://proxy.corp:8080' });
    assert.ok(withProxy.args.includes('http.proxy=http://proxy.corp:8080'), withProxy.args.join(' '));
    // ② 没配置 → 不下发（git 自己读环境变量，行为与改动前一致）
    const noProxy = git.authInvocation(auth, url);
    assert.ok(!noProxy.args.some(v => /^http\.proxy=/.test(v)), '不该凭空下发代理');
    // ③ 环境里有代理也不抄（抄了会把「git 本来忽略的大写 HTTP_PROXY」变成生效，凭空改变行为）
    const prevUpper = process.env.HTTP_PROXY;
    process.env.HTTP_PROXY = 'http://ignored-by-git:1';
    try {
      const envProxy = git.authInvocation(auth, url);
      assert.ok(!envProxy.args.some(v => /^http\.proxy=/.test(v)), '环境变量不该被抄进 -c');
      assert.strictEqual(envProxy.env.HTTP_PROXY, 'http://ignored-by-git:1', '环境变量要原样留给 git（NO_PROXY 由它处理）');
    } finally {
      if (prevUpper === undefined) delete process.env.HTTP_PROXY; else process.env.HTTP_PROXY = prevUpper;
    }
    // ④ 坏值丢弃（控制字符会破坏 -c 参数边界）
    assert.strictEqual(git.cleanProxy('http://a\r\nb'), '');
    assert.strictEqual(git.cleanProxy('   '), '');
    assert.strictEqual(git.cleanProxy('http://ok:8080'), 'http://ok:8080');
  });

  await ok('D16 ★ 认证明明失败时，onLog 也拿不到 git 原始输出（username / 密码 / @ 都不许出现），但分类仍拿得到原始 stderr', async () => {
    const logs = [];
    const secret = 'wrong-pass-UNIQUE-3k9';
    let err = null;
    try {
      await git.cloneRepo('http://127.0.0.1:' + srvA.port + '/repoA.git', path.join(TMP, 'clone-log-bad'), {
        auth: { mode: 'password', username: 'userA', secret, host: '127.0.0.1:' + srvA.port },
        onLog: t => logs.push(String(t))
      });
    } catch (e) { err = e; }
    const text = logs.join('');
    assert.ok(err, '错密码必须失败');
    assert.ok(!text.includes(secret), 'onLog 里出现密码：' + text);
    assert.ok(!text.includes('userA'), 'onLog 里出现用户名：' + text);
    assert.ok(!text.includes('@'), 'onLog 里出现 @（可能带出 userinfo）：' + text);
    assert.ok(!/fatal:|remote:|http:\/\//.test(text), 'onLog 里出现 git 原始输出：' + text);
    // 另一半：内部有界缓冲**没有**被顺手删掉 —— 否则就分不出 401 / 404 / 网络
    // （这里能归到 auth 就证明 classifyGitFailure 真的读到了 stderr）
    assert.strictEqual(err.gitCode, 'auth', '分类失效：说明内部 stderr 缓冲没了，实际 ' + err.gitCode);
    assert.strictEqual(err.message, git.GIT_FAIL_TEXT.auth);
  });

  await ok('D17 ★ host 算不出来时失败关闭：不注入凭据、不挂我们的 helper，调用被拒（不是「跳过校验继续发」）', async () => {
    // 这条是 g3 守卫指出的 git.js:245 那个 catch 的配套断言：
    // 「URL 解析失败 → host 留空」只有在**后续会拒绝**时才安全；
    // 如果实现是「host 为空就跳过目的校验」，那凭据就会被送到 git 实际连上的任意服务器。
    const auth = { mode: 'password', username: 'userA', secret: 'passA-UNFAIL-7z' };

    // ① 纯函数层：算不出 host → 凭据一律不交给子进程
    const inv = git.authInvocation(auth, 'not-a-url');
    assert.strictEqual(inv.env.ARGUS_GIT_USER, undefined, 'host 算不出来时不许把用户名交给 git');
    assert.strictEqual(inv.env.ARGUS_GIT_SECRET, undefined, 'host 算不出来时不许把密码交给 git');
    assert.strictEqual(inv.env.ARGUS_GIT_HOST, undefined, '没有 host 就不该设期望 host');
    assert.ok(inv.args.includes('credential.helper='), '仍然要清空宿主 helper（不能退回借用宿主凭据）');
    assert.ok(!inv.args.some(a => /^credential\.helper=!/.test(String(a))), '不许挂我们自己的 helper');

    // ② 同源校验对畸形地址本来就是拒的（生产路径上它先生效，这里是双保险）
    const t = gitAuthLib.allowGitTarget('not-a-url', 'http://h:1');
    assert.strictEqual(t.ok, false);
    assert.strictEqual(t.code, 'INSTANCE_GIT_URL_INVALID');

    // ③ 端到端：真的跑一次必须失败（而不是带着凭据发出去）
    let err = null;
    try { await git.lsRemote('not-a-url', { auth }); } catch (e) { err = e; }
    assert.ok(err, '畸形地址必须失败');

    // ④ helper 自身也是失败关闭的（它是最后一道：父进程出错也不能让它把凭据给出去）
    const runHelper = (env, stdin) => new Promise(resolve => {
      const child = spawn(process.execPath, [path.join(APP, 'src/core/git-credential-argus.js'), 'get'], {
        env: Object.assign({}, process.env, env), stdio: ['pipe', 'pipe', 'pipe']
      });
      let out = '';
      child.stdout.on('data', d => { out += String(d); });
      child.on('close', () => resolve(out));
      child.stdin.end(stdin);
    });
    const creds = { ARGUS_GIT_USER: 'u', ARGUS_GIT_SECRET: 'p' };
    const stdinOk = 'protocol=http\nhost=gitlab.corp\n\n';
    assert.strictEqual(await runHelper(Object.assign({ ARGUS_GIT_HOST: '' }, creds), stdinOk), '',
      '没有期望 host 时 helper 必须闭嘴');
    assert.strictEqual(await runHelper(Object.assign({ ARGUS_GIT_HOST: 'other.host' }, creds), stdinOk), '',
      'host 与期望不一致时 helper 必须闭嘴');
    assert.strictEqual(await runHelper(Object.assign({ ARGUS_GIT_HOST: 'gitlab.corp' }, creds), ''), '',
      'git 没报 host 时 helper 也必须闭嘴');
    // 正向控制：三条「闭嘴」不能是靠「什么都不输出」实现的
    assert.strictEqual(await runHelper(Object.assign({ ARGUS_GIT_HOST: 'gitlab.corp' }, creds), stdinOk),
      'username=u\npassword=p\n', 'host 一致时必须给出凭据');
    // 没凭据 env 也一样闭嘴（不能凭空造凭据）
    assert.strictEqual(await runHelper({ ARGUS_GIT_HOST: 'gitlab.corp' }, stdinOk), '', '没有凭据 env 时不许输出');
  });

  await ok('D18 ★ 地址不合法 → 前置拒绝（错误码是「地址不合法」而不是「凭据无效」，且没启动 git）', async () => {
    // 为什么这条重要：失败关闭之后，畸形地址会被归到「凭据无效」，用户会去改密码、
    // 改完还是错（真正的病因在实例地址配置）。所以要在入口就拒掉，且**不启动 git**。
    const bin = path.join(TMP, 'fakebin3');
    fs.mkdirSync(bin, { recursive: true });
    const dumpFile = path.join(TMP, 'spawn-dump-badurl.json');
    const fake = path.join(bin, 'git');
    fs.writeFileSync(fake, [
      '#!/usr/bin/env node',
      "require('fs').writeFileSync(process.env.FAKE_GIT_DUMP3, 'spawned');",
      'process.exit(0);'
    ].join('\n'));
    fs.chmodSync(fake, 0o755);

    const prevPath = process.env.PATH;
    const prevDump = process.env.FAKE_GIT_DUMP3;
    process.env.PATH = bin + path.delimiter + prevPath;
    process.env.FAKE_GIT_DUMP3 = dumpFile;
    const auth = { mode: 'password', username: 'u', secret: 'p' };
    const checkErr = (e) => {
      assert.strictEqual(e.code, 'INSTANCE_GIT_URL_INVALID', '错误码不对：' + e.code);
      assert.strictEqual(e.gitCode, 'badurl', '分类不对：' + e.gitCode);
      assert.ok(/仓库地址不合法/.test(e.message), '文案要可行动（点明地址不合法）：' + e.message);
      assert.ok(!/凭据无效/.test(e.message), '不许混成「凭据无效」（会把用户引去改密码）');
      return true;
    };
    try {
      // ① cloneRepo：认证模式 + 畸形地址 → 直接拒
      await assert.rejects(() => git.cloneRepo('not-a-url', path.join(TMP, 'badurl-clone'), { auth }), checkErr);
      assert.ok(!fs.existsSync(dumpFile), '前置校验失败时绝不该启动 git 子进程');
      // ② 非 http(s)（ssh 形态）在认证模式下同样拒（这种地址不可能带 http 凭据）
      await assert.rejects(() => git.cloneRepo('git@host:g/r.git', path.join(TMP, 'badurl-ssh'), { auth }), checkErr);
      assert.ok(!fs.existsSync(dumpFile), 'ssh 地址也不该启动 git（认证模式下）');
      // ③ fetchRepo：同样前置
      await assert.rejects(() => git.fetchRepo(TMP, null, { auth, gitUrl: 'not-a-url' }), checkErr);
      assert.ok(!fs.existsSync(dumpFile), 'fetch 的前置校验失败也不该启动 git');
      // ④ lsRemote（test-git 用的那条路）同口径
      await assert.rejects(() => git.lsRemote('not-a-url', { auth }), checkErr);
      // ⑤ 老路径（不传 auth）**不受影响**：仍然交给 git 去跑（这里假 git 会留痕 = 确实被调用了）
      await git.cloneRepo('not-a-url', path.join(TMP, 'badurl-legacy'), {});
      assert.ok(fs.existsSync(dumpFile), '无认证的老调用必须原样交给 git（不能因为加校验把本地评审搞挂）');
      // ⑥ 纯函数也自证：合法地址返回 host
      assert.strictEqual(git.assertAuthTargetUsable('http://h:1/a.git'), 'h:1');
      assert.throws(() => git.assertAuthTargetUsable('not-a-url'), checkErr);
    } finally {
      process.env.PATH = prevPath;
      if (prevDump === undefined) delete process.env.FAKE_GIT_DUMP3; else process.env.FAKE_GIT_DUMP3 = prevDump;
    }
  });

  await srvA.close();
  await srvB.close();
  console.log(`\n结果：${pass} 通过，${fail} 失败`);
  cleanup();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常：', e); cleanup(); process.exit(1); });
