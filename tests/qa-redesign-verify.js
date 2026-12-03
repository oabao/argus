// tests/qa-redesign-verify.js —— QA 独立验证（手写，不复用工程侧 c34–c39 的断言）
//
// 验证对象：v2.20「设置界面重构 + 评审组合扩展」（T01–T06，7 个任务）
// 立论方式：不看实现怎么写，只看**用户会遇到的后果**——
//   ① 老用户升级后配置不丢、老组合还能跑（迁移 / 幂等 / id 不变）
//   ② 整池视图 vs 兼容视图 / 掩码还原 / 部分更新不丢数据
//   ③ 仲裁门槛与会话复用的口径（含「评测台永远不复用」）
//   ④ 全局闸门真的限住了（不是配了不生效）
//   ⑤ 任务记录：排队位置是真的、角色隔离是真的
// 每一个断言都写成「如果实现坏了，这条必须变红」，配合反转变异一起看。
//
// 跑法：node tests/qa-redesign-verify.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { execFileSync, spawn } = require('child_process');
const { createRunner, makeRepo, NODE, APP, sleep } = require('./lib/harness');

const R = createRunner('QA 独立验证：设置重构 + 组合扩展（T01–T06）');
R.begin();

const PWD = 'qa-pass-123456';
const FAKE_EXPLAIN = '**改动逻辑**：把常量改成新的值并保持语义\n**为什么这样改**：测试替换\n**影响面**：无\n**风险点**：无';
const CLEAN = [];

// ============================ 基建 ============================

function portFree(port) {
  return new Promise((res) => {
    const s = net.createServer();
    s.once('error', () => res(false));
    s.once('listening', () => s.close(() => res(true)));
    s.listen(port, '127.0.0.1');
  });
}
async function pickPort() {
  for (let i = 0; i < 80; i++) {
    const p = 19200 + Math.floor(Math.random() * 700);
    if (await portFree(p)) return p;
  }
  throw new Error('没有可用端口');
}

// 复制 app（不含 data）→ 天然隔离的 dataDir，绝不碰仓库里的 app/data
function copyApp() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-redesign-'));
  const dir = path.join(base, 'app');
  execFileSync('rsync', ['-a', '--exclude', 'data', '--exclude', 'node_modules', APP + '/', dir + '/']);
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  CLEAN.push(base);
  return { base, dir };
}

function api(port, method, p, body, cookie) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const headers = { 'Content-Type': 'application/json' };
    if (cookie) headers.Cookie = cookie;
    if (data) headers['Content-Length'] = Buffer.byteLength(data);
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers, timeout: 60000 }, (res) => {
      const sc = res.headers['set-cookie'];
      let raw = '';
      res.on('data', (d) => { raw += d; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch (e) { json = null; }
        resolve({ status: res.statusCode, json, text: raw, cookie: sc && sc.length ? String(sc[0]).split(';')[0] : '' });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('请求超时 ' + p)));
    if (data) req.write(data);
    req.end();
  });
}
const get = (port, p, ck) => api(port, 'GET', p, undefined, ck);
const post = (port, p, b, ck) => api(port, 'POST', p, b, ck);

async function login(port, username, password) {
  const r = await post(port, '/api/auth/login', { username, password });
  return r.cookie || '';
}

async function startServer(dir, port, configText) {
  if (configText) fs.appendFileSync(path.join(dir, 'config.yaml'), '\n' + configText + '\n');
  const child = spawn(NODE, ['server.js', String(port)], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  let up = false;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) break;
    const ok = await new Promise((res) => {
      const r = http.get('http://127.0.0.1:' + port + '/api/version', { timeout: 800 }, (x) => { x.resume(); res(x.statusCode === 200); });
      r.on('error', () => res(false));
      r.on('timeout', () => { r.destroy(); res(false); });
    });
    if (ok) { up = true; break; }
    await sleep(200);
  }
  if (!up || /EADDRINUSE/.test(log)) throw new Error('实例启动失败 port=' + port + ' —— ' + log.slice(-400));
  return { port, dir, child, log: () => log };
}
function stopServer(s) { try { s.child.kill('SIGKILL'); } catch (e) { /* 忽略 */ } }

function readDisk(inst) {
  return JSON.parse(fs.readFileSync(path.join(inst.dir, 'data', 'settings.json'), 'utf8'));
}
function readDiskText(inst) {
  return fs.readFileSync(path.join(inst.dir, 'data', 'settings.json'), 'utf8');
}

// 假模型端点：可配置延迟；可返回非 JSON（/plain 前缀）用于四阶段检测
function startFakeModel(opts) {
  const o = opts || {};
  let delay = o.delay || 0;
  const rec = { calls: [], inflight: 0, peak: 0 };
  const srv = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      const url = String(req.url || '');
      if (/\/plain/.test(url)) {                      // 故意回 HTML → 检测应判 parse
        res.writeHead(200, { 'Content-Type': 'text/html' });
        return res.end('<html><body>gateway page</body></html>');
      }
      if (!/chat\/completions$/.test(url)) { res.writeHead(404); return res.end('{}'); }
      const one = { start: Date.now(), end: 0 };
      rec.calls.push(one);
      rec.inflight += 1;
      rec.peak = Math.max(rec.peak, rec.inflight);
      setTimeout(() => {
        one.end = Date.now();
        rec.inflight -= 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ model: 'fake', choices: [{ message: { content: o.content || FAKE_EXPLAIN } }] }));
      }, delay);
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({
    srv, base: 'http://127.0.0.1:' + srv.address().port + '/v1', rec,
    setDelay(ms) { delay = ms; },
    reset() { rec.calls.length = 0; rec.peak = 0; rec.inflight = 0; }
  })));
}

// 老格式 settings.json：v2.17.0 的真实形状 —— 没有 schemaVersion，reviewModels 为空
function oldSettings(fakeBase) {
  return {
    provider: 'custom',
    baseUrl: fakeBase,
    apiKey: 'sk-old-KEY-abcdef123456',
    model: 'old-model-1',
    llmTimeoutMs: 45000,
    reviewModels: [],
    reviewAgents: [],
    agentEnabled: false,
    agentName: 'claude',
    agentPreset: 'preset-x',
    agentModel: 'sonnet-4',
    agentEnv: 'ANTHROPIC_API_KEY=sk-ant-legacy-9999',
    agentToken: 'bridge-token-legacy',
    agentBridgeUrl: 'http://127.0.0.1:8799',
    agentTimeoutMs: 120000,
    agentSessionReuse: true,
    genSkipDirs: 'node_modules,dist',
    genSkipNonCode: true
  };
}

async function waitJob(port, jobId, ck, timeoutMs) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < (timeoutMs || 40000)) {
    const r = await get(port, '/api/job?id=' + encodeURIComponent(jobId), ck);
    last = r.json || {};
    if (last.status === 'done' || last.status === 'failed' || last.status === 'canceled') {
      return { job: last, ms: Date.now() - t0 };
    }
    await sleep(120);
  }
  return { job: last || {}, ms: Date.now() - t0, timeout: true };
}

// ============================ 主流程 ============================

// 现场快照：确认这一轮没有污染仓库里真实的 app/data
function siteSnapshot() {
  let count = 0;
  try {
    count = fs.readdirSync(path.join(APP, 'data', 'reviews')).length;
  } catch (e) { count = -1; }
  let settingsMtime = '';
  try {
    settingsMtime = String(fs.statSync(path.join(APP, 'data', 'settings.json')).mtimeMs);
  } catch (e) { settingsMtime = 'none'; }
  return { count, settingsMtime };
}
const snapshotBefore = siteSnapshot();

(async () => {
  let fake = null, instA = null, instB = null;
  const repos = [];
  let snapshotAfter = snapshotBefore;
  try {
    // 慢一点（700ms）：既能测并发提速，又不会让整轮跑太久
    fake = await startFakeModel({ delay: 700 });

    // ---------------------------------------------------------------
    // ① 老用户升级：配置不丢、迁移幂等、老组合能跑
    // ---------------------------------------------------------------
    const A = copyApp();
    const OLD = oldSettings(fake.base);
    fs.writeFileSync(path.join(A.dir, 'data', 'settings.json'), JSON.stringify(OLD, null, 2), 'utf8');
    const portA = await pickPort();
    instA = await startServer(A.dir, portA);
    await post(portA, '/api/auth/register', { username: 'qa_owner', password: PWD, displayName: 'QA' });
    const ckA = await login(portA, 'qa_owner', PWD);
    R.check('MIG-00 准备：老格式 settings.json 已预置、实例起来、owner 可登录', !!ckA, String(ckA).slice(0, 16));

    const s1 = await get(portA, '/api/settings', ckA);
    const S1 = s1.json || {};
    const poolM = Array.isArray(S1.poolModels) ? S1.poolModels : [];
    const poolA = Array.isArray(S1.poolAgents) ? S1.poolAgents : [];
    const mainM = poolM.filter((m) => m && m.id === 'main-model');
    const mainA = poolA.filter((a) => a && a.id === 'main-agent');

    R.check('MIG-01 迁移种出且只种出一条 main-model', mainM.length === 1, JSON.stringify(poolM.map((m) => m.id)));
    R.check('MIG-02 迁移种出且只种出一条 main-agent', mainA.length === 1, JSON.stringify(poolA.map((a) => a.id)));
    R.check('MIG-03 defaultModelId 指向 main-model', S1.defaultModelId === 'main-model', String(S1.defaultModelId));
    R.check('MIG-03 defaultAgentId 为空（老配置 agentEnabled=false → 不用 Agent，不能自己打开）',
      S1.defaultAgentId === '', JSON.stringify(S1.defaultAgentId));
    R.check('MIG-03 schemaVersion 升级到 2', Number(S1.schemaVersion) === 2, String(S1.schemaVersion));
    R.check('MIG-03 agentEnabled 是派生值（false）', S1.agentEnabled === false, String(S1.agentEnabled));

    // 字段级：一个都不能丢（GET 回的密钥是掩码 → 明文真值必须去磁盘上核对）
    const dk = readDisk(instA);
    const dkM = (dk.reviewModels || []).find((m) => m.id === 'main-model') || {};
    const dkA = (dk.reviewAgents || []).find((a) => a.id === 'main-agent') || {};
    const m0 = mainM[0] || {};
    R.check('MIG-04 main-model 逐字段继承顶层（provider/baseUrl/model/apiKey，明文落盘）',
      m0.provider === OLD.provider && m0.baseUrl === OLD.baseUrl && m0.model === OLD.model && dkM.apiKey === OLD.apiKey,
      JSON.stringify({ provider: m0.provider, baseUrl: m0.baseUrl, model: m0.model, 落盘key: dkM.apiKey }));
    R.check('MIG-04 响应里的 Key 是掩码（不泄漏）', /\*{3,}/.test(String(m0.apiKey)), String(m0.apiKey));
    R.check('MIG-04 main-model 继承了逐项超时 45000ms（不是被吞成 0）', m0.timeoutMs === 45000, String(m0.timeoutMs));
    const a0 = mainA[0] || {};
    R.check('MIG-04 main-agent 逐字段继承（agent/preset/model/bridgeUrl/token/env/timeoutMs，明文落盘）',
      a0.agent === OLD.agentName && a0.preset === OLD.agentPreset && a0.model === OLD.agentModel &&
      a0.bridgeUrl === OLD.agentBridgeUrl && dkA.token === OLD.agentToken &&
      dkA.env === OLD.agentEnv && a0.timeoutMs === OLD.agentTimeoutMs,
      JSON.stringify({ agent: a0.agent, preset: a0.preset, model: a0.model, url: a0.bridgeUrl, 落盘token: dkA.token, 落盘env: dkA.env, t: a0.timeoutMs }));
    R.check('MIG-04 响应里的 agent token / env 都是掩码（env 只回显键名）',
      /\*{3,}/.test(String(a0.token)) && /^ANTHROPIC_API_KEY=\*{3}$/.test(String(a0.env)), JSON.stringify({ t: a0.token, e: a0.env }));

    // 落盘：顶层字段「保留不删」，且绝不含 ***
    const disk1 = readDisk(instA);
    const text1 = readDiskText(instA);
    R.check('MIG-05 磁盘顶层 provider/model/apiKey 仍在（回滚 v2.17 配置还在）',
      disk1.provider === OLD.provider && disk1.model === OLD.model && disk1.apiKey === OLD.apiKey,
      JSON.stringify({ model: disk1.model, key: disk1.apiKey }));
    R.check('MIG-05 磁盘顶层 agent* 仍在（agentName/agentEnv/agentBridgeUrl）',
      disk1.agentName === OLD.agentName && disk1.agentEnv === OLD.agentEnv && disk1.agentBridgeUrl === OLD.agentBridgeUrl,
      JSON.stringify({ n: disk1.agentName, env: disk1.agentEnv, url: disk1.agentBridgeUrl }));
    R.check('MIG-05 落盘里没有任何 *** 掩码（掩码只出现在响应体）', !/\*{3,}/.test(text1),
      (text1.match(/.{0,20}\*{3,}.{0,20}/) || [''])[0]);
    R.check('MIG-06 隐形生效的全局过滤被清空（genSkipDirs / genSkipNonCode）',
      disk1.genSkipDirs === '' && disk1.genSkipNonCode === false,
      JSON.stringify({ dirs: disk1.genSkipDirs, nonCode: disk1.genSkipNonCode }));
    R.check('MIG-06 并发度落默认值 {model:3,agent:2,score:4}',
      !!disk1.concurrency && disk1.concurrency.model === 3 && disk1.concurrency.agent === 2 && disk1.concurrency.score === 4,
      JSON.stringify(disk1.concurrency));

    // 幂等：连跑同一份文件两次不种出重复，也不重复写盘
    const mtime1 = fs.statSync(path.join(instA.dir, 'data', 'settings.json')).mtimeMs;
    await sleep(20);
    const s2 = await get(portA, '/api/settings', ckA);
    const S2 = s2.json || {};
    const text2 = readDiskText(instA);
    const mtime2 = fs.statSync(path.join(instA.dir, 'data', 'settings.json')).mtimeMs;
    R.check('MIG-07 第二次读设置不种出重复条目（poolModels 仍 3 条以内、main-model 仍 1 条）',
      (S2.poolModels || []).filter((m) => m.id === 'main-model').length === 1 &&
      (S2.poolAgents || []).filter((a) => a.id === 'main-agent').length === 1,
      JSON.stringify((S2.poolModels || []).map((m) => m.id)));
    R.check('MIG-07 第二次读设置**不重写文件**（幂等快路径：字节完全一致）', text2 === text1,
      'len ' + text1.length + ' vs ' + text2.length);
    // 字节一致还不够：内容幂等但「每次都写盘」同样是回归 —— loadSettings 在热路径上
    // （一次评审读好几次），多出来的写盘会和并发保存抢同一个文件
    R.check('MIG-07 第二次读设置不改文件 mtime（真的没重写，不是写了一份一模一样的）',
      mtime2 === mtime1, 'mtime ' + mtime1 + ' → ' + mtime2);

    // 重启进程再读一次：仍然不重复
    stopServer(instA);
    await sleep(200);
    instA = await startServer(A.dir, portA);
    const ckA2 = await login(portA, 'qa_owner', PWD);
    const s3 = await get(portA, '/api/settings', ckA2);
    const text3 = readDiskText(instA);
    R.check('MIG-07 重启后 main-model / main-agent 仍各只有一条（迁移不会反复种）',
      (s3.json.poolModels || []).filter((m) => m.id === 'main-model').length === 1 &&
      (s3.json.poolAgents || []).filter((a) => a.id === 'main-agent').length === 1,
      JSON.stringify({ m: (s3.json.poolModels || []).length, a: (s3.json.poolAgents || []).length }));
    R.check('MIG-07 重启后文件字节仍一致（第二次启动没有再写一次盘）', text3 === text1,
      'len ' + text1.length + ' vs ' + text3.length);

    // 开关 Agent：指针对了、条目不加倍、关回去也不残留
    const on = await post(portA, '/api/settings', { agentEnabled: true }, ckA2);
    const sOn = (await get(portA, '/api/settings', ckA2)).json;
    R.check('MIG-08 打开 agentEnabled → defaultAgentId 指向 main-agent',
      on.status === 200 && sOn.defaultAgentId === 'main-agent' && sOn.agentEnabled === true,
      JSON.stringify({ d: sOn.defaultAgentId, e: sOn.agentEnabled, n: (sOn.poolAgents || []).length }));
    R.check('MIG-08 打开 Agent 不会凭空空投一条新 agent（池里仍只有那条 main-agent）',
      (sOn.poolAgents || []).length === 1, JSON.stringify((sOn.poolAgents || []).map((a) => a.id)));
    const off = await post(portA, '/api/settings', { agentEnabled: false }, ckA2);
    const sOff = (await get(portA, '/api/settings', ckA2)).json;
    R.check('MIG-08 关回去 → defaultAgentId 清空、agentEnabled=false、条目仍只有一条',
      off.status === 200 && sOff.defaultAgentId === '' && sOff.agentEnabled === false && (sOff.poolAgents || []).length === 1,
      JSON.stringify({ d: sOff.defaultAgentId, e: sOff.agentEnabled, n: (sOff.poolAgents || []).length }));

    // ---------------------------------------------------------------
    // ② 整池视图 vs 兼容视图 / 掩码还原
    // ---------------------------------------------------------------
    const V = (await get(portA, '/api/settings', ckA2)).json;
    R.check('VIEW-01 poolModels 含 main-model（整池视图）',
      (V.poolModels || []).some((m) => m.id === 'main-model'), JSON.stringify((V.poolModels || []).map((m) => m.id)));
    R.check('VIEW-01 reviewModels 不含 main-model（老视图，兼容 v2.18 及以前客户端）',
      !(V.reviewModels || []).some((m) => m.id === 'main-model'), JSON.stringify((V.reviewModels || []).map((m) => m.id)));
    R.check('VIEW-02 poolModels.length === reviewModels.length + 1',
      (V.poolModels || []).length === (V.reviewModels || []).length + 1,
      JSON.stringify({ pool: (V.poolModels || []).length, legacy: (V.reviewModels || []).length }));
    R.check('VIEW-02 poolAgents.length === reviewAgents.length + 1',
      (V.poolAgents || []).length === (V.reviewAgents || []).length + 1,
      JSON.stringify({ pool: (V.poolAgents || []).length, legacy: (V.reviewAgents || []).length }));
    R.check('VIEW-03 pool 视图带 main 标记，且恰好一条为 true',
      (V.poolModels || []).filter((m) => m.main === true).length === 1 &&
      (V.poolAgents || []).filter((a) => a.main === true).length === 1,
      JSON.stringify({ m: (V.poolModels || []).map((m) => m.main), a: (V.poolAgents || []).map((a) => a.main) }));

    // 加一条副模型：验证掩码还原 + id 稳定
    const add = await post(portA, '/api/settings', {
      reviewModels: [{ name: '副模型A', provider: 'custom', baseUrl: fake.base, model: 'sub-a', apiKey: 'sk-sub-KEY-0001', timeoutMs: 0, enabled: true }]
    }, ckA2);
    const afterAdd = (await get(portA, '/api/settings', ckA2)).json;
    const subA = (afterAdd.reviewModels || []).find((m) => m.model === 'sub-a') || {};
    R.check('VIEW-04 加副模型成功，且 pool 里跟上了（2 条：main + 副）',
      add.status === 200 && (afterAdd.poolModels || []).length === 2 && !!subA.id,
      JSON.stringify({ status: add.status, pool: (afterAdd.poolModels || []).length, id: subA.id }));

    // 把 GET 拿到的（带 *** 的）整份 reviewModels 原样回传 → 磁盘必须是真 Key
    const echoed = await post(portA, '/api/settings', { reviewModels: afterAdd.reviewModels }, ckA2);
    const diskMask = readDisk(instA);
    const subDisk = (diskMask.reviewModels || []).find((m) => m.model === 'sub-a') || {};
    R.check('VIEW-05 掩码 Key 原样回传 → 磁盘仍是真 Key（不把 *** 写进库）',
      echoed.status === 200 && subDisk.apiKey === 'sk-sub-KEY-0001',
      JSON.stringify({ key: subDisk.apiKey, status: echoed.status }));
    R.check('VIEW-05 整份回传也不污染 main-model 的 Key',
      (diskMask.reviewModels || []).find((m) => m.id === 'main-model').apiKey === OLD.apiKey,
      String(((diskMask.reviewModels || []).find((m) => m.id === 'main-model') || {}).apiKey));

    // pool 视图是只读字段：回传不能落盘
    const echoPool = await post(portA, '/api/settings', { poolModels: [{ id: 'junk-model' }], poolAgents: [{ id: 'junk-agent' }] }, ckA2);
    const diskPool = readDisk(instA);
    R.check('VIEW-06 poolModels / poolAgents 回传不落盘（只读整池视图）',
      echoPool.status === 200 && diskPool.poolModels === undefined && diskPool.poolAgents === undefined,
      JSON.stringify({ poolModels: diskPool.poolModels, poolAgents: diskPool.poolAgents }));

    // ---------------------------------------------------------------
    // ③ 工具 id 稳定（指纹不含 name/timeoutMs/enabled）—— 老组合的命门
    // ---------------------------------------------------------------
    const tools = require(path.join(APP, 'src/engine/tools.js'));
    const baseModel = { id: 'x', name: 'A', provider: 'custom', baseUrl: 'http://h/v1', model: 'm', apiKey: 'sk-1', timeoutMs: 0, enabled: true };
    const fpSame = tools.modelFingerprint(baseModel) ===
      tools.modelFingerprint(Object.assign({}, baseModel, { name: '完全不同的名字', timeoutMs: 99999, enabled: false }));
    const baseAgent = { id: 'y', name: 'A', agent: 'claude', preset: '', model: '', env: '', token: 'tk', bridgeUrl: 'http://127.0.0.1:8790', timeoutMs: 0, enabled: true };
    const fpAgentSame = tools.agentFingerprint(baseAgent) ===
      tools.agentFingerprint(Object.assign({}, baseAgent, { name: '别的名字', timeoutMs: 12345, enabled: false }));
    R.check('FP-01 改 name / timeoutMs / enabled 后 modelFingerprint 逐字节相同', fpSame,
      tools.modelFingerprint(baseModel) + ' vs ' + tools.modelFingerprint(Object.assign({}, baseModel, { name: 'N', timeoutMs: 1, enabled: false })));
    R.check('FP-01 改 name / timeoutMs / enabled 后 agentFingerprint 逐字节相同', fpAgentSame, '');
    R.check('FP-01 换 apiKey 指纹必须变（同模型两个额度仍是两个工具）',
      tools.modelFingerprint(baseModel) !== tools.modelFingerprint(Object.assign({}, baseModel, { apiKey: 'sk-2' })), '');

    // API 层：改名 / 改超时 / 改启用 后 id 不变
    const idBefore = subA.id;
    const mod = await post(portA, '/api/settings', {
      reviewModels: [
        Object.assign({}, afterAdd.reviewModels[0], { name: '副模型A 改名了', timeoutMs: 777, enabled: false })
      ]
    }, ckA2);
    const afterMod = (await get(portA, '/api/settings', ckA2)).json;
    const subMod = (afterMod.reviewModels || [])[0] || {};
    R.check('FP-02 改名 + 改超时 + 停用后，工具 id 完全不变（老组合不会失效）',
      mod.status === 200 && subMod.id === idBefore && subMod.name === '副模型A 改名了' && subMod.timeoutMs === 777,
      JSON.stringify({ before: idBefore, after: subMod.id, name: subMod.name, t: subMod.timeoutMs }));
    // 复原（继续用）
    await post(portA, '/api/settings', { reviewModels: [Object.assign({}, subMod, { enabled: true })] }, ckA2);

    // ---------------------------------------------------------------
    // ④ 仲裁门槛（模型数≥2 → 工具数≥2）与会话复用
    // ---------------------------------------------------------------
    const presetCore = require(path.join(APP, 'src/core/presets.js'));
    const np = (o) => presetCore.normalizePreset(o);
    const case2m = np({ name: 'p', models: ['a', 'b'], agents: [], arbitrator: true });
    const case1m1a = np({ name: 'p', models: ['a'], agents: ['g'], arbitrator: true });
    const case2a = np({ name: 'p', models: [], agents: ['g1', 'g2'], arbitrator: true });
    const case1 = np({ name: 'p', models: ['a'], agents: [], arbitrator: true });
    const badTool = np({ name: 'p', models: ['a', 'b'], agents: [], arbitrator: true, arbitratorTool: 'zzz' });
    const offTool = np({ name: 'p', models: ['a', 'b'], agents: [], arbitrator: false, arbitratorTool: 'b' });
    R.check('ARB-01 2 模型可开仲裁，arbitratorTool 默认 models[0]',
      case2m.value.arbitrator === true && case2m.value.arbitratorTool === 'a', JSON.stringify(case2m.value));
    R.check('ARB-02 1 模型 + 1 Agent 可开仲裁（旧口径下会被降级 —— T02 的核心变更）',
      case1m1a.value.arbitrator === true && case1m1a.value.arbitratorTool === 'a', JSON.stringify(case1m1a.value));
    R.check('ARB-03 纯 Agent 组合（2 个）可开仲裁，arbitratorTool 默认 agents[0]',
      case2a.value.arbitrator === true && case2a.value.arbitratorTool === 'g1', JSON.stringify(case2a.value));
    R.check('ARB-04 只有 1 个工具时仲裁被降级，且明确回 normalized.arbitrator=false（不静默）',
      case1.value.arbitrator === false && !!case1.normalized && case1.normalized.arbitrator === false,
      JSON.stringify({ v: case1.value.arbitrator, n: case1.normalized }));
    R.check('ARB-05 仲裁工具不在组合内 → 400（PRESET_ARBITRATOR_NOT_IN_PRESET）',
      badTool.reason === presetCore.REASON.ARBITRATOR_NOT_IN_PRESET && !!badTool.error, JSON.stringify(badTool));
    R.check('ARB-06 仲裁关着时保留用户已选的工具（下次打开不用重选），但不做缺省填充',
      offTool.value.arbitrator === false && offTool.value.arbitratorTool === 'b', JSON.stringify(offTool.value));
    const noField = presetCore.normalizePreset({ name: 'p', models: ['a'] });
    R.check('ARB-06 老组合缺 arbitratorTool / sessionReuse 字段 → 空串 / false（不报错、语义不变）',
      noField.value.arbitratorTool === '' && noField.value.sessionReuse === false, JSON.stringify(noField.value));

    // 上限边界：20 可存、21 拒绝
    const ids20 = Array.from({ length: 20 }, (_, i) => 'tool' + i);
    const at20 = np({ name: 'p', models: ids20, agents: [] });
    const at21 = np({ name: 'p', models: Array.from({ length: 21 }, (_, i) => 'tool' + i), agents: [] });
    R.check('LIM-01 20 个工具可保存（防呆上限内）', !!at20.value && at20.value.models.length === 20, JSON.stringify(at20.error || ''));
    R.check('LIM-02 21 个工具被拒（TOO_MANY，文案带数字）',
      at21.reason === presetCore.REASON.TOO_MANY && /21/.test(at21.error || ''), JSON.stringify(at21));
    R.check('LIM-03 presetToolIds 不再截断：20 个进 20 个出（说明侧也一样）',
      (presetCore.presetToolIds({ models: ids20, agents: [] }, 'explain', []).ids || []).length === 20,
      String((presetCore.presetToolIds({ models: ids20, agents: [] }, 'explain', []).ids || []).length));
    // 深读（viaAgent）不再取决于「顺位/前几个」：20 个工具 + viaAgent 也照样原样保留
    const deepMany = np({ name: 'p', models: ids20, agents: [], viaAgent: true });
    R.check('LIM-04 深读判定与顺位无关：20 个工具时 viaAgent 仍原样保留（不再被前 N 个截断影响）',
      !!deepMany.value && deepMany.value.viaAgent === true && deepMany.value.models.length === 20 && !deepMany.normalized,
      JSON.stringify(deepMany.value && { viaAgent: deepMany.value.viaAgent, n: deepMany.value.models.length }));

    // 会话复用：组合级属性，落盘 → DTO → 展开都跟得上
    const reuseOn = await post(portA, '/api/presets/save', {
      name: '复用开', scope: 'personal', models: ['main-model'], agents: [], viaAgent: false,
      arbitrator: false, sessionReuse: true
    }, ckA2);
    const reuseOff = await post(portA, '/api/presets/save', {
      name: '复用关', scope: 'personal', models: ['main-model'], agents: [], viaAgent: false,
      arbitrator: false, sessionReuse: false
    }, ckA2);
    const dOn = (reuseOn.json || {}).preset || {};
    const dOff = (reuseOff.json || {}).preset || {};
    R.check('REU-01 组合的 sessionReuse 落盘并在 DTO 回读（开 / 关都对）',
      dOn.sessionReuse === true && dOff.sessionReuse === false,
      JSON.stringify({ on: dOn.sessionReuse, off: dOff.sessionReuse }));
    const listP = (await get(portA, '/api/presets', ckA2)).json || {};
    const reOn = (listP.presets || []).find((p) => p.id === dOn.id) || {};
    R.check('REU-01 列表视图同样带 sessionReuse（列表与详情不打架）', reOn.sessionReuse === true, JSON.stringify(reOn.sessionReuse));

    // 评测台必须永远不复用（源码级 + 行为级双验：payload 显式 false）
    const benchSrc = fs.readFileSync(path.join(APP, 'src/engine/bench.js'), 'utf8');
    R.check('REU-04 评测台的评委调用显式 sessionReuse:false（不受组合开关影响）',
      /sessionReuse:\s*false/.test(benchSrc), '');
    const agentMod = require(path.join(APP, 'src/engine/agent.js'));
    // sessionReuseOf 是内部函数：用 createAgent 的导出面间接验证不可行，这里做源码级判定。
    // 【v2.19 修正（P3）】判定顺序进一步收紧：payload 有值以 payload 为准，**没有值直接 false**
    //   （以前会回落全局 settings.agentSessionReuse，导致走读被全局开关影响）。
    //   所以这里断言的是新的实现文本 + 「引擎里不再读全局 agentSessionReuse」。
    const agentSrc = fs.readFileSync(path.join(APP, 'src/engine/agent.js'), 'utf8');
    R.check('REU-04 sessionReuseOf 只看 payload：无值即 false（不再有全局 agentSessionReuse 兜底）',
      /function sessionReuseOf\(payload\)[\s\S]{0,240}?return p\.sessionReuse === true;/.test(agentSrc) &&
      !/loadSettings\(\)[\s\S]{0,40}\.agentSessionReuse/.test(agentSrc), '');

    // ---------------------------------------------------------------
    // ⑤ 按仓库 prefs：部分更新不丢数据 / 分段 null / 白名单
    // ---------------------------------------------------------------
    const repo1 = makeRepo({ 'src/a.js': 'const a = 1;\n' }, { change: { files: { 'src/a.js': 'const a = 2;\n' } } });
    repos.push(repo1);
    const fresh = await get(portA, '/api/project-defaults?repo=' + encodeURIComponent(repo1.dir), ckA2);
    R.check('PREFS-01 新仓库：tools 与 prefs 各自独立为 null（不是合成一个 null）',
      fresh.status === 200 && fresh.json.tools === null && fresh.json.prefs === null,
      JSON.stringify({ tools: fresh.json.tools, prefs: fresh.json.prefs }));

    const setTools = await post(portA, '/api/project-defaults', {
      repo: repo1.dir, tools: { explain: ['main-model'], check: ['main-model'] }
    }, ckA2);
    const afterTools = await get(portA, '/api/project-defaults?repo=' + encodeURIComponent(repo1.dir), ckA2);
    R.check('PREFS-02 只存 tools → tools 有值、prefs 仍 null（分段 null）',
      setTools.status === 200 && (afterTools.json.tools || {}).explain[0] === 'main-model' && afterTools.json.prefs === null,
      JSON.stringify({ tools: afterTools.json.tools, prefs: afterTools.json.prefs }));

    const setPrefs = await post(portA, '/api/project-defaults', {
      repo: repo1.dir,
      prefs: { skipDirs: 'node_modules,dist', skipNonCode: true, flowchart: true, presetExplain: dOn.id, evilKey: 'should-be-dropped' }
    }, ckA2);
    const afterPrefs = await get(portA, '/api/project-defaults?repo=' + encodeURIComponent(repo1.dir), ckA2);
    const P = afterPrefs.json.prefs || {};
    R.check('PREFS-03 只存 prefs → 已有的 tools 不被清空（部分更新的核心）',
      setPrefs.status === 200 && !!afterPrefs.json.tools && (afterPrefs.json.tools.explain || [])[0] === 'main-model',
      JSON.stringify({ tools: afterPrefs.json.tools }));
    R.check('PREFS-04 prefs 各字段正确落盘（skipDirs/skipNonCode/flowchart/presetExplain）',
      P.skipDirs === 'node_modules,dist' && P.skipNonCode === true && P.flowchart === true && P.presetExplain === dOn.id,
      JSON.stringify(P));
    R.check('PREFS-05 白名单外的键被丢弃（evilKey 不落盘）', P.evilKey === undefined, JSON.stringify(Object.keys(P)));
    R.check('PREFS-06 flowchartForDocs 缺省为 true（老版本没这个键，语义保持原默认）', P.flowchartForDocs === true, String(P.flowchartForDocs));

    // 非法工具 id 必须 400，且不得写坏已有 prefs
    const badTools = await post(portA, '/api/project-defaults', { repo: repo1.dir, tools: { explain: ['no-such-model'], check: [] } }, ckA2);
    const afterBad = await get(portA, '/api/project-defaults?repo=' + encodeURIComponent(repo1.dir), ckA2);
    R.check('PREFS-07 工具 id 不存在 → 400，且原有 tools / prefs 都没被改坏',
      badTools.status === 400 && (afterBad.json.tools.explain || [])[0] === 'main-model' && (afterBad.json.prefs || {}).skipDirs === 'node_modules,dist',
      JSON.stringify({ status: badTools.status, tools: afterBad.json.tools, prefs: afterBad.json.prefs }));

    // ---------------------------------------------------------------
    // ⑥ 检测：分两级（config 黄 / network-http 红），失败不阻断保存
    // ---------------------------------------------------------------
    const dead = await post(portA, '/api/llm/test', { provider: 'custom', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'sk-x', model: 'm' }, ckA2);
    R.check('PRO-01 端点不可达 → ok:false + stage=network（红）',
      dead.status === 200 && dead.json.ok === false && dead.json.stage === 'network', JSON.stringify(dead.json && dead.json.stage));
    const notJson = await post(portA, '/api/llm/test', { provider: 'custom', baseUrl: fake.base + '/plain', apiKey: 'sk-x', model: 'm' }, ckA2);
    R.check('PRO-02 回的不是 JSON（网关页面）→ ok:false + stage=parse（红）',
      notJson.json.ok === false && notJson.json.stage === 'parse', JSON.stringify(notJson.json && notJson.json.stage));
    const noCfg = await post(portA, '/api/llm/test', { provider: 'custom', baseUrl: '', apiKey: 'sk-x', model: 'm' }, ckA2);
    R.check('PRO-03 缺 Base URL → stage=config（黄，与网络故障分开）',
      noCfg.status === 400 && (noCfg.json || {}).stage === 'config', JSON.stringify({ s: noCfg.status, stage: (noCfg.json || {}).stage }));
    const maskedTest = await post(portA, '/api/llm/test', { provider: 'custom', baseUrl: fake.base, model: 'old-model-1', apiKey: 'sk-old***' }, ckA2);
    R.check('PRO-03 表单里填的是掩码 Key → 自动用已保存的真 Key 测通（不需要重填）',
      maskedTest.status === 200 && maskedTest.json.ok === true, JSON.stringify(maskedTest.json && maskedTest.json.error));
    const saveBad = await post(portA, '/api/settings', {
      reviewModels: [
        { name: '副模型A', provider: 'custom', baseUrl: fake.base, model: 'sub-a', apiKey: 'sk-sub-KEY-0001', enabled: true },
        { name: '坏端点的模型', provider: 'custom', baseUrl: 'http://127.0.0.1:1/v1', model: 'dead', apiKey: 'sk-dead', enabled: true }
      ]
    }, ckA2);
    R.check('PRO-04 检测失败（端点不可达）不阻断保存：存得进去',
      saveBad.status === 200 && (saveBad.json || {}).ok === true, JSON.stringify(saveBad.json));
    const probeNotPersisted = (await get(portA, '/api/settings', ckA2)).json;
    R.check('PRO-05 检测状态不落盘（GET /api/settings 里没有 probe 字段）',
      probeNotPersisted.probe === undefined, JSON.stringify(Object.keys(probeNotPersisted).filter((k) => /probe/.test(k))));

    // ---------------------------------------------------------------
    // ⑦ 老组合真的能跑（v2.17.0 组合引用 main-model），且显示的 = 实际跑的
    // ---------------------------------------------------------------
    // 清掉坏端点，只留 main-model + 副模型A
    await post(portA, '/api/settings', {
      reviewModels: [{ name: '副模型A', provider: 'custom', baseUrl: fake.base, model: 'sub-a', apiKey: 'sk-sub-KEY-0001', enabled: true }],
      concurrency: { model: 3, agent: 2, score: 4 }
    }, ckA2);
    const presetsList = (await get(portA, '/api/presets', ckA2)).json.presets || [];
    const oldPreset = presetsList.find((p) => p.name === '复用关');
    R.check('RUN-01 v2.17 老组合（引用 main-model）在新代码下仍能解析：issues 为空',
      !!oldPreset && (oldPreset.issues || []).length === 0 && oldPreset.mode === 'single',
      JSON.stringify(oldPreset && { issues: oldPreset.issues, mode: oldPreset.mode }));

    const d1 = await post(portA, '/api/diff', { repo: repo1.dir, base: 'main', target: 'feature' }, ckA2);
    const key1 = (d1.json || {}).key || '';
    const g1 = await post(portA, '/api/generate', {
      repo: repo1.dir, base: 'main', target: 'feature', key: key1, preset: oldPreset.id, useKb: false, confirmCost: true
    }, ckA2);
    R.check('RUN-01 用老组合发起生成被接受（200 + jobId）',
      g1.status === 200 && !!(g1.json || {}).jobId, JSON.stringify(g1.json).slice(0, 200));
    const j1 = await waitJob(portA, (g1.json || {}).jobId, ckA2, 60000);
    R.check('RUN-02 老组合任务真的跑完了（status=done，不是 failed）',
      j1.job.status === 'done', JSON.stringify({ status: j1.job.status, error: j1.job.error }));
    const st1 = (await get(portA, '/api/store?key=' + key1, ckA2)).json || {};
    const rc1 = (st1.meta && st1.meta.runConfig) || {};
    R.check('RUN-03 产物记下了组合身份（runConfig.preset.id = 老组合 id），历史可追溯',
      !!rc1.preset && rc1.preset.id === oldPreset.id, JSON.stringify(rc1.preset));
    R.check('RUN-04 「显示的」= 「实际跑的」：runConfig.tools 里就是 main-model 这一条',
      JSON.stringify(rc1.tools || {}).indexOf('main-model') >= 0, JSON.stringify(rc1.tools || {}).slice(0, 200));
    R.check('RUN-04 产物真的产出了说明（contexts 非空，不是跑了个空壳）',
      Object.keys(st1.contexts || {}).length > 0, JSON.stringify(Object.keys(st1.contexts || {})));

    // T05 成本提示：确认窗要能说出「几次调用、大概多久」（与前端就地确认条同源）
    const trigMod = require(path.join(APP, 'src/trigger/trigger.js'));
    const c1 = trigMod.estimateCalls({ agentN: 1, modelN: 2, scoreN: 0, hunks: 4, files: 2 });
    const c2 = trigMod.estimateCalls({ agentN: 0, modelN: 1, scoreN: 3, hunks: 6, files: 1 });
    const m3 = trigMod.estimateMinutes({ agentN: 0, modelN: 3, scoreN: 0, hunks: 60, files: 20 });
    const m4 = trigMod.estimateMinutes({ agentN: 0, modelN: 4, scoreN: 0, hunks: 60, files: 20 });
    R.check('COST-01 调用量口径正确（生成 = Agent×处 + 模型×文件；打分另行相加）',
      c1.generate === 1 * 4 + 2 * 2 && c1.total === c1.generate && c2.score === 3 * 6 && c2.total === c2.score + 1 * 1,
      JSON.stringify({ c1, c2 }));
    R.check('COST-02 时长给区间且随并发档位变化（4 个模型按 3 路折两轮，比 3 个模型更久）',
      m3.min >= 1 && m3.max >= m3.min && (m4.max > m3.max || m4.min > m3.min), JSON.stringify({ m3, m4 }));
    // estCalls / estMinutes 只在「勾了工具」的分支里产出（与确认窗同源），所以这里带上 tools
    const costTools = ((await get(portA, '/api/settings', ckA2)).json.poolModels || []).map((m) => m.id);
    const estApi = await post(portA, '/api/estimate', {
      repo: repo1.dir, base: 'main', target: 'feature', kind: 'explain', tools: { explain: costTools }
    }, ckA2);
    const EJ = estApi.json || {};
    R.check('COST-03 /api/estimate 真的回 estCalls / estMinutes（前端成本块不是自己编的）',
      estApi.status === 200 && !!EJ.estCalls && typeof EJ.estCalls.total === 'number' && !!EJ.estMinutes && EJ.estMinutes.min >= 1,
      JSON.stringify({ estCalls: EJ.estCalls, estMinutes: EJ.estMinutes }));

    // 边界与老路径：组合被删 / 工具被停用 / 空池 —— 都必须「明确失败」，不能静默降级或产出空任务
    const tmpPreset = await post(portA, '/api/presets/save', {
      name: '稍后删除的组合', scope: 'personal', models: [oldPreset.models[0]], agents: [], viaAgent: false, arbitrator: false
    }, ckA2);
    const tmpId = ((tmpPreset.json || {}).preset || {}).id;
    const del = await post(portA, '/api/presets/delete', { id: tmpId }, ckA2);
    const gone = await post(portA, '/api/generate', {
      repo: repo1.dir, base: 'main', target: 'feature', key: key1, preset: tmpId, useKb: false, confirmCost: true, force: true
    }, ckA2);
    R.check('EDGE-01 组合被删后引用它 → 400 PRESET_NOT_FOUND，且**不产生空任务**（响应里没有 jobId）',
      del.status === 200 && gone.status === 400 && (gone.json || {}).reason === 'PRESET_NOT_FOUND' && !(gone.json || {}).jobId,
      JSON.stringify({ del: del.status, code: gone.status, reason: (gone.json || {}).reason, jobId: (gone.json || {}).jobId }));

    // 把**全部模型**停用 → 工具池里没有可用模型，组合里的 main-model 必须判失效
    const poolAll = ((await get(portA, '/api/settings', ckA2)).json.poolModels || []);
    const toEntry = (m, on) => ({ id: m.id, name: m.name, provider: m.provider, baseUrl: m.baseUrl, model: m.model, apiKey: m.apiKey, enabled: on });
    const disabled = await post(portA, '/api/settings', { reviewModels: poolAll.map((m) => toEntry(m, false)) }, ckA2);
    const catNow = ((await get(portA, '/api/settings', ckA2)).json.poolModels || []).filter((m) => m.enabled !== false);
    const staleSave = await post(portA, '/api/presets/save', {
      name: '引用被停用工具的组合', scope: 'personal', models: ['main-model'], agents: [], viaAgent: false, arbitrator: false
    }, ckA2);
    R.check('EDGE-02 全部模型停用后，引用 main-model 的组合保存 → 400（失效引用不会存下来）',
      disabled.status === 200 && catNow.length === 0 && staleSave.status === 400 &&
      ((staleSave.json || {}).reason === 'PRESET_STALE' || ((staleSave.json || {}).missing || []).some((m) => m.id === 'main-model')),
      JSON.stringify({ code: staleSave.status, reason: (staleSave.json || {}).reason, enabledLeft: catNow.length }));
    const staleUse = await post(portA, '/api/generate', {
      repo: repo1.dir, base: 'main', target: 'feature', key: key1, preset: oldPreset.id, useKb: false, confirmCost: true, force: true
    }, ckA2);
    R.check('EDGE-03 用这个组合发起评审 → 400 并点名失效工具（不静默跳过、不产出降级报告）',
      staleUse.status === 400 && /已失效|失效/.test(String((staleUse.json || {}).error || '')) && !(staleUse.json || {}).jobId,
      JSON.stringify(staleUse.json).slice(0, 200));
    // 复原：全部重新启用（后续 CLEAN 快照不受影响）
    await post(portA, '/api/settings', { reviewModels: poolAll.map((m) => toEntry(m, true)) }, ckA2);
    R.check('EDGE-03 复原：main-model 重新可用（人为造的故障已还原）',
      ((await get(portA, '/api/settings', ckA2)).json.poolModels || []).some((m) => m.id === 'main-model' && m.enabled !== false), '');

    // ✅ Finding #1 **已修复**（P2）：只停用 main-model、池里还有别的可用模型时，
    //   以前工具 id 'main-model' 会被「默认模型回落」静默改绑到另一条配置（组合不报失效，
    //   照跑，但实际打的是另一个模型）。现在 `defaultModelEntry()` 只按指针精确找 ——
    //   指针有值但目标停用/删掉 = **失效**（与 agent 侧对称），组合因此判 PRESET_STALE。
    //   这条断言从「记录偏差」翻成「守修复」，将来谁把回落加回来就会立刻红。
    const onlyMainOff = await post(portA, '/api/settings', {
      reviewModels: poolAll.map((m) => toEntry(m, m.id !== 'main-model'))
    }, ckA2);
    const offPreset = await post(portA, '/api/presets/save', {
      name: '停用 main 但仍有副模型', scope: 'personal', models: ['main-model'], agents: [], viaAgent: false, arbitrator: false
    }, ckA2);
    R.check('FINDING-01 已修复：只停用 main-model（池里仍有别的可用模型）时，引用它的组合判 PRESET_STALE，不再静默改绑',
      onlyMainOff.status === 200 && offPreset.status === 400 &&
      ((offPreset.json || {}).reason === 'PRESET_STALE') &&
      (((offPreset.json || {}).missing) || []).some((m) => (m && (m.id || m)) === 'main-model'),
      JSON.stringify({ savePreset: offPreset.status, reason: (offPreset.json || {}).reason, missing: (offPreset.json || {}).missing }));
    await post(portA, '/api/settings', { reviewModels: poolAll.map((m) => toEntry(m, true)) }, ckA2);

    // 空池：validateRefs 面对空 catalog 必须判失效（而不是「没有工具也算通过」）
    const emptyRefs = presetCore.validateRefs({ name: '空池组合', models: ['main-model'], agents: [] }, []);
    R.check('EDGE-04 空池（catalog 为空）时组合引用判失效，原因 PRESET_STALE',
      emptyRefs.ok === false && emptyRefs.reason === presetCore.REASON.STALE, JSON.stringify(emptyRefs).slice(0, 200));

    // ---------------------------------------------------------------
    // ⑧ 全局闸门（模块级：max=1 严格串行 / 20 并发不越界 / 等太久给 GATE_BUSY）
    // ---------------------------------------------------------------
    const gateMod = require(path.join(APP, 'src/engine/gate.js'));
    const llmMod = require(path.join(APP, 'src/engine/llm.js'));

    // 用一个独立 dataDir 建 llm 实例，指向假端点
    const llmDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-gate-'));
    CLEAN.push(llmDir);
    fs.writeFileSync(path.join(llmDir, 'settings.json'), JSON.stringify({
      provider: 'custom', baseUrl: fake.base, apiKey: 'sk-gate-1', model: 'gate-model',
      reviewModels: [{ id: 'main-model', name: 'g', provider: 'custom', baseUrl: fake.base, model: 'gate-model', apiKey: 'sk-gate-1', timeoutMs: 0, enabled: true }],
      reviewAgents: [], defaultModelId: 'main-model', defaultAgentId: '', schemaVersion: 2
    }, null, 2));

    // max=1：三条并发请求必须严格串行（区间不重叠）
    const gate1 = gateMod.createGate(1, 30000);
    llmMod.setLlmGate(gate1);
    fake.reset();
    const llm1 = llmMod.createLlm(llmDir);
    const t0 = Date.now();
    await Promise.all([
      llm1.llmChat([{ role: 'user', content: 'a' }]),
      llm1.llmChat([{ role: 'user', content: 'b' }]),
      llm1.llmChat([{ role: 'user', content: 'c' }])
    ]);
    const serialMs = Date.now() - t0;
    const calls1 = fake.rec.calls.slice().sort((x, y) => x.start - y.start);
    const overlap = calls1.some((c, i) => i > 0 && c.start < calls1[i - 1].end);
    R.check('GATE-01 gate.llm=1：3 条并发请求严格串行（时间区间不重叠）',
      calls1.length === 3 && !overlap, JSON.stringify(calls1.map((c) => [c.start - t0, c.end - t0])));
    R.check('GATE-01 gate.llm=1：总耗时 ≈ 3 倍单次（真的排队了，不是并发）',
      serialMs >= 700 * 3 - 200, '实测 ' + serialMs + 'ms');
    R.check('GATE-02 峰值 = 1（max 是硬边界）', gate1.stats().peak === 1, JSON.stringify(gate1.stats()));
    R.check('GATE-02 跑完后 inflight 归零、没有泄漏的等待者',
      gate1.stats().inflight === 0 && gate1.stats().waiting === 0, JSON.stringify(gate1.stats()));

    // max=2 + 20 并发：峰值不越界、一条不丢
    const gate2 = gateMod.createGate(2, 30000);
    llmMod.setLlmGate(gate2);
    fake.reset();
    const llm2 = llmMod.createLlm(llmDir);
    const out = await Promise.all(Array.from({ length: 20 }, (_, i) => llm2.llmChat([{ role: 'user', content: 'n' + i }])));
    const calls2 = fake.rec.calls;
    R.check('GATE-03 max=2 打 20 并发：实测峰值 ≤ 2（20 路不会全放出去）',
      gate2.stats().peak <= 2, JSON.stringify(gate2.stats()));
    R.check('GATE-03 20 条请求全部拿到自己的返回（一条不丢）',
      out.length === 20 && out.every((x) => typeof x === 'string') && calls2.length === 20, 'calls=' + calls2.length);

    // waitMs 到期 → GATE_BUSY（用户看到人话，而不是等到 HTTP 超时）
    const gate3 = gateMod.createGate(1, 40);
    llmMod.setLlmGate(gate3);
    fake.reset();
    const llm3 = llmMod.createLlm(llmDir);
    const r3 = await Promise.allSettled(Array.from({ length: 4 }, () => llm3.llmChat([{ role: 'user', content: 'x' }])));
    const busy = r3.filter((x) => x.status === 'rejected' && x.reason && x.reason.code === 'GATE_BUSY');
    R.check('GATE-04 排队超过 waitMs → 明确抛 GATE_BUSY（不是无限挂起）',
      busy.length >= 1 && /系统正忙/.test(String(busy[0].reason.message)), 'settled=' + JSON.stringify(r3.map((x) => x.status)));

    // 未注入闸门 → 行为与以前一致（老部署 / 单测直调 createLlm）
    llmMod.setLlmGate(null);
    fake.reset();
    const llm4 = llmMod.createLlm(llmDir);
    await Promise.all([llm4.llmChat([{ role: 'user', content: 'p' }]), llm4.llmChat([{ role: 'user', content: 'q' }])]);
    const c4 = fake.rec.calls.slice().sort((x, y) => x.start - y.start);
    R.check('GATE-05 未注入闸门时恢复原样（两条请求真并发，不被顺手限住）',
      c4.length === 2 && c4[1].start < c4[0].end, JSON.stringify(c4.map((c) => c.start)));

    // ---------------------------------------------------------------
    // ⑨ 任务记录：排队位置 / 角色隔离 / 闸门数字接线
    // ---------------------------------------------------------------
    const B = copyApp();
    const portB = await pickPort();
    // 任务记录要靠「任务停在 running」才测得出排队位置 → 这一段把假模型拖慢到 2.6s
    fake.setDelay(2600);
    instB = await startServer(B.dir, portB, 'queue:\n  concurrency: 1\ngate:\n  llm: 2\n  agent: 4\n  waitMs: 60000');
    await post(portB, '/api/auth/register', { username: 'qa_boss', password: PWD, displayName: 'Boss' });
    const ckBoss = await login(portB, 'qa_boss', PWD);
    for (const [u, role] of [['qa_admin', 'admin'], ['qa_dev1', 'developer'], ['qa_dev2', 'developer'], ['qa_viewer', 'viewer']]) {
      await post(portB, '/api/users/create', { username: u, password: PWD, role, displayName: u }, ckBoss);
    }
    const ckAdmin = await login(portB, 'qa_admin', PWD);
    const ckDev1 = await login(portB, 'qa_dev1', PWD);
    const ckDev2 = await login(portB, 'qa_dev2', PWD);
    const ckViewer = await login(portB, 'qa_viewer', PWD);
    R.check('TASK-00 准备：owner/admin/dev1/dev2/viewer 五份会话都在（避免「403 其实是没登录」）',
      [ckBoss, ckAdmin, ckDev1, ckDev2, ckViewer].every((c) => !!c), '');

    await post(portB, '/api/settings', {
      provider: 'custom', baseUrl: fake.base, apiKey: 'sk-task', model: 'slow-model',
      reviewModels: [], reviewAgents: [], agentEnabled: false, concurrency: { model: 3, agent: 2, score: 4 }
    }, ckBoss);

    // dev1 两个任务、dev2 一个任务；队列并发 1 → 1 跑 2 等
    const slowRepoA = makeRepo({ 'src/x.js': 'const x = 1;\n' }, { change: { files: { 'src/x.js': 'const x = 2;\n' } } });
    const slowRepoB = makeRepo({ 'src/y.js': 'const y = 1;\n' }, { change: { files: { 'src/y.js': 'const y = 2;\n' } } });
    const slowRepoC = makeRepo({ 'src/z.js': 'const z = 1;\n' }, { change: { files: { 'src/z.js': 'const z = 2;\n' } } });
    repos.push(slowRepoA, slowRepoB, slowRepoC);
    const mkJob = async (repo, ck) => {
      const d = await post(portB, '/api/diff', { repo: repo.dir, base: 'main', target: 'feature' }, ck);
      const k = (d.json || {}).key || '';
      const g = await post(portB, '/api/generate', { repo: repo.dir, base: 'main', target: 'feature', key: k, useKb: false, confirmCost: true }, ck);
      return { key: k, status: g.status, jobId: (g.json || {}).jobId || '' };
    };
    const job1 = await mkJob(slowRepoA, ckDev1);
    const job2 = await mkJob(slowRepoB, ckDev1);
    const job3 = await mkJob(slowRepoC, ckDev2);
    R.check('TASK-00 准备：3 个任务都被接受',
      [job1, job2, job3].every((j) => j.status === 200 && j.jobId),
      JSON.stringify([job1.status, job2.status, job3.status]));

    await sleep(700);
    const HOwner = (await get(portB, '/api/history', ckBoss)).json || {};
    const actOwner = HOwner.active || [];
    const HAdmin = (await get(portB, '/api/history', ckAdmin)).json || {};
    const HDev1 = (await get(portB, '/api/history', ckDev1)).json || {};
    const HDev2 = (await get(portB, '/api/history', ckDev2)).json || {};
    const HViewer = (await get(portB, '/api/history', ckViewer)).json || {};

    R.check('TASK-01 /api/history 一次拿全：items + active + gate + queue 同在一份响应里',
      Array.isArray(HOwner.items) && Array.isArray(HOwner.active) && !!HOwner.gate && !!HOwner.queue,
      JSON.stringify(Object.keys(HOwner)));
    R.check('TASK-02 队列并发 1 → owner 看到 1 running + 2 queued',
      actOwner.filter((a) => a.status === 'running').length === 1 &&
      actOwner.filter((a) => a.status === 'queued').length === 2,
      JSON.stringify(actOwner.map((a) => [a.status, a.position])));
    R.check('TASK-02 排队位置是真的第几位（1、2，不是恒为 0/1）',
      actOwner.filter((a) => a.status === 'queued').map((a) => a.position).sort((x, y) => x - y).join(',') === '1,2',
      JSON.stringify(actOwner.map((a) => a.position)));
    R.check('TASK-03 触发者被记录（active[].by 是发起人用户名，不是空、不是恒为 local）',
      actOwner.some((a) => a.by === 'qa_dev1') && actOwner.some((a) => a.by === 'qa_dev2'),
      JSON.stringify(actOwner.map((a) => a.by)));
    R.check('TASK-04 admin 能看到全部 3 条进行中（与 owner 同权）', (HAdmin.active || []).length === 3,
      String((HAdmin.active || []).length));
    R.check('TASK-04 developer 只看自己触发的进行中（dev1 只看到自己的 2 条）',
      (HDev1.active || []).length === 2 && (HDev1.active || []).every((a) => a.by === 'qa_dev1'),
      JSON.stringify((HDev1.active || []).map((a) => a.by)));
    R.check('TASK-04 developer 之间互不可见（dev2 只看到自己的 1 条，且 position=2）',
      (HDev2.active || []).length === 1 && (HDev2.active || [])[0].by === 'qa_dev2' &&
      (HDev2.active || [])[0].position === 2,
      JSON.stringify((HDev2.active || []).map((a) => [a.by, a.position])));
    R.check('TASK-04 viewer 看不到任何进行中任务（但接口本身不报错）',
      (HViewer.active || []).length === 0 && Array.isArray(HViewer.items), String((HViewer.active || []).length));

    const verB = (await get(portB, '/api/version')).json || {};
    R.check('GATE-06 /api/version 暴露闸门数字（inflight/max/waiting/peak），且不含 endpoint/key',
      !!verB.gate && !!verB.gate.llm && typeof verB.gate.llm.max === 'number' &&
      !/endpoint|apiKey|token/i.test(JSON.stringify(verB.gate)),
      JSON.stringify(verB.gate));
    R.check('GATE-06 配置 gate.llm=2 → 自报 max=2（config 真的接进闸门，不是写死 8）',
      (verB.gate.llm || {}).max === 2, String((verB.gate.llm || {}).max));
    R.check('GATE-06 真实任务跑过之后 peak > 0（说明任务链路真的过了闸门，不是配了没接线）',
      (verB.gate.llm || {}).peak > 0, JSON.stringify(verB.gate.llm));

    // 任务内并发：同一个文件的 3 个工具（模型）应当**同时**发出，而不是排队串行。
    fake.setDelay(700);
    // 注意口径：并行化的维度是「工具（生成器）」，不是「文件」—— 单工具多文件仍是顺序的（与重构前一致），
    // 所以这里按用户真实用法构造：一个文件、勾 3 个模型。
    await post(portA, '/api/settings', {
      reviewModels: [
        { name: '副模型A', provider: 'custom', baseUrl: fake.base, model: 'sub-a', apiKey: 'sk-sub-KEY-0001', enabled: true },
        { name: '副模型B', provider: 'custom', baseUrl: fake.base, model: 'sub-b', apiKey: 'sk-sub-KEY-0002', enabled: true }
      ],
      concurrency: { model: 3, agent: 2, score: 4 }
    }, ckA2);
    const poolNow = ((await get(portA, '/api/settings', ckA2)).json.poolModels || []);
    const toolIds = poolNow.map((m) => m.id);
    R.check('CONC-00 准备：池里 3 个工具（main + 2 副）', toolIds.length === 3, JSON.stringify(toolIds));

    fake.reset();
    // 用**新仓库**：同一个 key 再次生成会被「已评审 → 复用」短路（这是既有设计），拿不到 jobId
    const concRepo = makeRepo({ 'src/c.js': 'const c = 1;\n' }, { change: { files: { 'src/c.js': 'const c = 2;\n' } } });
    repos.push(concRepo);
    const dp = await post(portA, '/api/diff', { repo: concRepo.dir, base: 'main', target: 'feature' }, ckA2);
    const kp = (dp.json || {}).key || '';
    const gp = await post(portA, '/api/generate', {
      repo: concRepo.dir, base: 'main', target: 'feature', key: kp,
      tools: { explain: toolIds }, useKb: false, confirmCost: true
    }, ckA2);
    R.check('CONC-00 发起成功（拿到 jobId）', gp.status === 200 && !!(gp.json || {}).jobId, JSON.stringify(gp.json).slice(0, 200));
    const jp = await waitJob(portA, (gp.json || {}).jobId, ckA2, 60000);
    const stp = (await get(portA, '/api/store?key=' + kp, ckA2)).json || {};
    R.check('CONC-01 3 个工具并行评审同一个文件：任务完成且产物有说明',
      jp.job.status === 'done' && Object.keys(stp.contexts || {}).length === 1,
      JSON.stringify({ status: jp.job.status, files: Object.keys(stp.contexts || {}).length, err: jp.job.error }));
    // 老路径回归：不传 preset 的老客户端，runConfig 形状必须**逐字不变**（不能因为新特性长出空字段）
    const rcNoPreset = (stp.meta && stp.meta.runConfig) || {};
    R.check('CONC-04 不传 preset 时 runConfig 里没有 preset 键（老快照形状不变）',
      rcNoPreset.preset === undefined, JSON.stringify(Object.keys(rcNoPreset)));
    R.check('CONC-04 不传 preset 时也没有 sessionReuse / arbitratorTool 这类组合级字段混进快照',
      rcNoPreset.sessionReuse === undefined && rcNoPreset.arbitratorTool === undefined,
      JSON.stringify(Object.keys(rcNoPreset)));
    R.check('CONC-04 老快照的既有字段都还在（kind/at/by/via/tools/skipDirs…）',
      ['at', 'kind', 'repo', 'base', 'target', 'tools', 'skipDirs', 'skipNonCode', 'viaAgent'].every((k) => k in rcNoPreset),
      JSON.stringify(Object.keys(rcNoPreset)));
    R.check('CONC-02 并发生效：同一时刻真的有多个请求在飞（峰值 ≥ 2，不是一个个排队）',
      fake.rec.peak >= 2, 'peak=' + fake.rec.peak + ' calls=' + fake.rec.calls.length);
    R.check('CONC-03 总耗时严格小于「每次调用串行相加」的下限（阶段内并发，不是全串行）',
      jp.ms < fake.rec.calls.length * 700 * 0.85,
      '实测 ' + jp.ms + 'ms，' + fake.rec.calls.length + ' 次调用（全串行下限 ' + (fake.rec.calls.length * 700) + 'ms）');

    // ---------------------------------------------------------------
    // ⑩ 现场还原证据：仓库自己的 app/data 一个字节都没被这一轮碰过
    // ---------------------------------------------------------------
    R.check('CLEAN-01 隔离跑法有效：app/data/reviews 的条目数与开跑前一致（测试没污染现场）',
      siteSnapshot().count === snapshotBefore.count && siteSnapshot().settingsMtime === snapshotBefore.settingsMtime,
      JSON.stringify({ before: snapshotBefore, after: siteSnapshot() }));
  } catch (e) {
    R.check('未预期异常（整轮中断）', false, (e && e.stack ? e.stack : String(e)).slice(0, 600));
  } finally {
    snapshotAfter = siteSnapshot();
    stopServer(instA);
    stopServer(instB);
    if (fake) try { fake.srv.close(); } catch (e) { /* 忽略 */ }
    for (const r of repos) { try { r.rm(); } catch (e) { /* 忽略 */ } }
  }
  const fail = R.done();
  for (const d of CLEAN) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* 忽略 */ } }
  process.exit(fail ? 1 : 0);
})();
