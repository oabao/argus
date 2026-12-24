// tests/checks/c83-site-switch-crypto.js —— 升级/站点数据目录切换后 GitLab 令牌不能丢
//
// 根因回归：
//   ① 新解压的进程启动时会在默认空 data 目录生成临时主密钥；随后 /api/site/init 指到旧数据目录时，
//      旧密文必须用旧目录里的 gitlab-secrets.key 解密（主密钥要跟着数据目录重新加载）；
//   ② 新目录为空触发迁移时，gitlab-secrets.key 必须跟着 meta 等一起拷走，否则下次重启换钥匙；
//   ③ 真解不开时要如实返回 tokenUnreadable，测试连接不能再说「请先填写令牌」。
'use strict';
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const H = require('../lib/harness');
const { createMetadataRepo } = require('../../app/src/storage/metadata');
const { createGitlabInstanceStore } = require('../../app/src/storage/gitlabInstanceStore');
const { loadKeyMaterial, createSecretCrypto } = require('../../app/src/gitlab/secretCrypto');

const R = H.createRunner('c83 站点数据目录切换后的 GitLab 凭据');
R.begin();
const PWD = 'qa-pass-123456';
const TOKEN_A = 'glpat-c83-old-token-a';
const TOKEN_B = 'glpat-c83-migrated-token-b';

function startStubGitLab() {
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push({ url: req.url, token: String(req.headers['private-token'] || req.headers.authorization || '') });
    if (req.url === '/api/v4/user') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ username: 'stub-user', name: 'Stub' }));
    }
    if (req.url === '/api/v4/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ version: '19.6.2' }));
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve({
      baseUrl: 'http://127.0.0.1:' + srv.address().port,
      seen,
      close: () => new Promise(r => srv.close(r))
    }));
  });
}

(async () => {
  const stub = await startStubGitLab();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c83-'));
  let instA = null, instB = null, instC = null, instD = null;
  try {
    // ========== 1. 新包先启动，再把数据目录指到旧目录（2.37.3 → 2.37.3 升级复现） ==========
    instA = await H.startInstance({ register: true, initSite: true });
    const ownerA = await H.login(instA.port, 'argus_qa', PWD);
    const savedA = await H.httpJsonAs(instA.port, 'POST', '/api/gitlab/instances/save', {
      name: '升级保留实例', baseUrl: stub.baseUrl, token: TOKEN_A
    }, ownerA);
    const idA = ((savedA.json || {}).instance || {}).id || '';
    R.check('c83 准备：旧环境实例已保存且令牌已配置',
      savedA.status === 200 && !!idA && ((savedA.json || {}).instance || {}).tokenConfigured === true,
      JSON.stringify({ status: savedA.status, id: idA, configured: ((savedA.json || {}).instance || {}).tokenConfigured }));

    const oldData = path.join(tmp, 'old-data');
    fs.cpSync(path.join(instA.dir, 'data'), oldData, { recursive: true });
    const oldKey = fs.readFileSync(path.join(oldData, 'gitlab-secrets.key'), 'utf8').trim();
    instA.stop(); instA = null;

    instB = await H.startInstance({ register: false, initSite: false });
    const freshKey = fs.readFileSync(path.join(instB.dir, 'data', 'gitlab-secrets.key'), 'utf8').trim();
    R.check('c83 前提：新包启动时默认空目录生成的是另一把临时主密钥', freshKey !== oldKey, '两处 key 相同，无法验证切换');

    const initB = await H.httpJsonAs(instB.port, 'POST', '/api/site/init', { dataDir: oldData });
    R.check('c83 新包能把站点数据目录指向旧目录', initB.status === 200, initB.status + ' ' + JSON.stringify(initB.json || {}).slice(0, 120));
    const ownerB = await H.login(instB.port, 'argus_qa', PWD);
    const listB = await H.httpJsonAs(instB.port, 'GET', '/api/gitlab/instances', undefined, ownerB);
    const dtoB = (((listB.json || {}).instances || []).find(x => x.id === idA)) || {};
    R.check('c83 切换数据目录后旧令牌仍能解密（tokenConfigured=true / unreadable=false）',
      dtoB.tokenConfigured === true && dtoB.tokenUnreadable === false,
      JSON.stringify({ configured: dtoB.tokenConfigured, unreadable: dtoB.tokenUnreadable }));
    const testB = await H.httpJsonAs(instB.port, 'POST', '/api/gitlab/instances/test', { id: idA }, ownerB);
    R.check('c83 切换数据目录后测试连接真正带着旧令牌出网并成功',
      testB.status === 200 && (testB.json || {}).ok === true &&
      stub.seen.some(x => x.url === '/api/v4/user' && x.token.includes(TOKEN_A)),
      JSON.stringify({ status: testB.status, ok: (testB.json || {}).ok, calls: stub.seen.length }));
    instB.stop(); instB = null;

    // ========== 2. 迁移到空目录时主密钥必须跟着 meta 一起拷贝，并在切换后重新加载 ==========
    instC = await H.startInstance({ register: true, initSite: false });
    const dataC = path.join(instC.dir, 'data');
    const materialC = loadKeyMaterial({ dataDir: dataC, env: {} });
    R.check('c83 迁移准备：当前数据目录已有主密钥', !!(materialC && materialC.key), '无主密钥');
    const metaC = createMetadataRepo({}, dataC, null);
    const storeC = createGitlabInstanceStore({
      meta: metaC, config: {}, presets: null,
      crypto: createSecretCrypto({ key: materialC && materialC.key })
    });
    const savedC = await storeC.save({ name: '待迁移实例', baseUrl: stub.baseUrl, token: TOKEN_B }, { username: 'argus_qa', role: 'owner' });
    const idC = ((savedC || {}).instance || {}).id || '';
    const keyC = fs.readFileSync(path.join(dataC, 'gitlab-secrets.key'), 'utf8').trim();
    const migratedDir = path.join(tmp, 'migrated-data');

    const initC = await H.httpJsonAs(instC.port, 'POST', '/api/site/init', { dataDir: migratedDir });
    R.check('c83 迁移：指向空目录成功', initC.status === 200, initC.status + ' ' + JSON.stringify(initC.json || {}).slice(0, 120));
    R.check('c83 迁移：gitlab-secrets.key 已随数据目录拷贝（且内容一致）',
      fs.existsSync(path.join(migratedDir, 'gitlab-secrets.key')) &&
      fs.readFileSync(path.join(migratedDir, 'gitlab-secrets.key'), 'utf8').trim() === keyC,
      '新目录缺少主密钥或内容不一致');
    R.check('c83 迁移：旧目录的主密钥仍保留（拷贝而非移动）',
      fs.existsSync(path.join(dataC, 'gitlab-secrets.key')), '旧目录主密钥被移走了');
    const ownerC = await H.login(instC.port, 'argus_qa', PWD);
    const listC = await H.httpJsonAs(instC.port, 'GET', '/api/gitlab/instances', undefined, ownerC);
    const dtoC = (((listC.json || {}).instances || []).find(x => x.id === idC)) || {};
    R.check('c83 迁移后实例令牌仍可解密（说明切换时加载的是新目录里的同一把钥匙）',
      dtoC.tokenConfigured === true && dtoC.tokenUnreadable === false,
      JSON.stringify({ configured: dtoC.tokenConfigured, unreadable: dtoC.tokenUnreadable }));
    const testC = await H.httpJsonAs(instC.port, 'POST', '/api/gitlab/instances/test', { id: idC }, ownerC);
    R.check('c83 迁移后测试连接成功',
      testC.status === 200 && (testC.json || {}).ok === true, JSON.stringify({ status: testC.status, ok: (testC.json || {}).ok }));
    instC.stop(); instC = null;

    // ========== 3. 真的解不开：DTO 如实标 unreadable，测试连接给主密钥提示 ==========
    const badKeyData = path.join(tmp, 'bad-key-data');
    fs.cpSync(oldData, badKeyData, { recursive: true });
    const wrongKey = require('crypto').randomBytes(32).toString('hex') + '\n';
    fs.writeFileSync(path.join(badKeyData, 'gitlab-secrets.key'), wrongKey, { mode: 0o600 });
    instD = await H.startInstance({ register: false, initSite: false });
    const initD = await H.httpJsonAs(instD.port, 'POST', '/api/site/init', { dataDir: badKeyData });
    R.check('c83 换错密钥场景：站点初始化成功', initD.status === 200, initD.status);
    const ownerD = await H.login(instD.port, 'argus_qa', PWD);
    const listD = await H.httpJsonAs(instD.port, 'GET', '/api/gitlab/instances', undefined, ownerD);
    const dtoD = (((listD.json || {}).instances || []).find(x => x.id === idA)) || {};
    R.check('c83 密文解不开时 DTO 必须标记 tokenUnreadable（不能显示为未配置）',
      dtoD.tokenConfigured === false && dtoD.tokenUnreadable === true,
      JSON.stringify({ configured: dtoD.tokenConfigured, unreadable: dtoD.tokenUnreadable }));
    const testD = await H.httpJsonAs(instD.port, 'POST', '/api/gitlab/instances/test', { id: idA }, ownerD);
    const msgD = String((testD.json || {}).message || '');
    R.check('c83 令牌解不开时测试连接提示主密钥/无法解密，而不是「请先填写令牌」',
      testD.status === 502 && (testD.json || {}).code === 'INSTANCE_TOKEN_UNREADABLE' &&
      /无法解密/.test(msgD) && !/请先填写/.test(msgD),
      JSON.stringify({ status: testD.status, code: (testD.json || {}).code, message: msgD.slice(0, 80) }));
  } catch (e) {
    R.check('c83 用例未抛异常', false, (e && e.stack) || String(e));
  } finally {
    for (const x of [instA, instB, instC, instD]) { try { if (x) x.stop(); } catch (e) { /* ignore */ } }
    try { await stub.close(); } catch (e) { /* ignore */ }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', e && e.stack || e); process.exit(2); });
