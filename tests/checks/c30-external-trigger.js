// tests/checks/c30-external-trigger.js —— API/MCP 外部触发验收（v2.16.0，验收点 A~K）
//
// 为什么需要这个文件：
//   新功能「外部系统（CI / 脚本 / Agent / IDE）经 REST 或 MCP 触发评审引擎」把现有
//   「校验 + 估算 + 入队」提炼成触发服务层，REST 与 MCP 两个入口复用同一套核心逻辑。
//   这是一个「没有传统 UI 形态」的功能（窄屏/放大态不适用），它的形态是**接口行为**：
//   鉴权态 / 免登录态、凭 key 还是 repo+base+target、成功/幂等命中/复用/需确认/已有任务/KB 缺分支/空态。
//   本文件把 tests/acceptance/external-trigger.md 的 A~K 组逐条落成可执行断言（断言名带清单编号）。
//
// 三条硬口径（后人不许放宽）：
//   ① 断言写「用户期望」，不写实现产物。例如 A10 断言「intentFile 的文件内容真的进了任务 payload」，
//      而不是「响应里有个 intentFile 字段」——后者是抄实现，会假绿。
//   ② 不依赖真实大模型 / 真实 git 克隆的部分优先写实跑断言（鉴权、参数校验、key 绑定、幂等、
//      查询接口的空态/过滤、MCP 协议面、并发可配）；需要真实 LLM 出产物 / 真 git 克隆的部分
//      用 skipCase 留桩并标注「需集成环境」，绝不强行在单测里拉起真 agent / 真 GitLab。
//   ③ async 断言一律 await R.checkAsync(...)（同步 check(promise) 会把失败记成通过，是项目已知坑）。
//
// 鉴权口径（本次功能以 Bearer 为外部入口，但测试须在不依赖「login 回 token」的前提下也能自证）：
//   · 触发/查询请求一律用「登录后 Set-Cookie 的会话 cookie」鉴权（tokenOf 同时认 cookie 与 Bearer，现有行为）；
//   · Bearer 专项只在 H2 用 register 返回的 token 单测「tokenOf 认 Bearer」；
//   · H1（login 响应体回 token）是本次新增字段，单独断言、当前应红、实现后转绿。
//
// 当前状态（TDD 测试优先）：功能尚未实现，本文件里「新接口 / 新字段」的断言现在应红，
// 实现落地后转绿；已复用现有行为（如 /api/generate 基础校验、鉴权门禁、intent 注入）的断言现在即绿。
//
// 零依赖：只用 node 内置模块 + tests/lib。实例一律 startInstance 自建（绝不碰 8799 常驻实例）。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const H = require('../lib/harness');
const { createRunner, startInstance, makeRepo, sleep } = H;

const R = createRunner('API/MCP 外部触发（验收点 A~K）');

const PWD = 'qa-pass-123456';
const bodyText = (r) => String((r && r.text) || '');

// ---------- 通用 HTTP 请求器（支持任意头：Cookie / Authorization: Bearer） ----------
function call(port, method, p, body, headers) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const h = Object.assign({ 'Content-Type': 'application/json' }, headers || {});
    if (data) h['Content-Length'] = Buffer.byteLength(data);
    // 客户端超时 30s：**不要把超时当解药**（v2.16.4 QA 实测结论）。
    // 曾经的问题：A6 把大仓库（200 文件 × 100 行）的生成任务入队后，紧接着的 A9（POST /api/generate + intent）
    // 会被那个后台任务拖慢（中等负载 37s、load avg 17 时实测 98.9s；跳过 A6 只要 1.2s），压在边界上就假红。
    // 一度把这里抬到 60s「止损」，但负载一高 60s 依然不够（60 < 98.9），等于把假红概率降低而不是消除。
    // 正确修法是把**测试内部互相踩**拆开：A5/A6 已挪到本文件最末尾（见 K3 小节）单独跑，
    // 于是这里的 30s 重新成为有意义的安全网（A9 实测 1.2s，余量 25 倍）。
    // 真正的产品问题（大仓库后台生成期间任何 HTTP 请求都会被拖到几十秒）另开性能单，不在测试里掩盖。
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: h, timeout: 30000 }, res => {
      let raw = '';
      res.on('data', d => { raw += d; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch (e) { json = null; }
        resolve({ status: res.statusCode, json, text: raw, headers: res.headers });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('请求超时 ' + method + ' ' + p)); });
    if (data) req.write(data);
    req.end();
  });
}
const AUTH = (t) => (t ? { Authorization: 'Bearer ' + t } : {});
const COOKIE = (c) => (c ? { Cookie: c } : {});

// 登录并同时拿回 token（本次新增字段，可能为空）与 cookie（现有会话）
async function loginAs(port, username, password) {
  const r = await call(port, 'POST', '/api/auth/login', { username, password });
  const sc = r.headers && r.headers['set-cookie'];
  const cookie = sc ? String(Array.isArray(sc) ? sc[0] : sc).split(';')[0] : '';
  return { token: (r.json && r.json.token) || '', cookie, status: r.status, json: r.json };
}

// ---------- 从磁盘读实例的落盘产物（不信任接口自述，直接看库里到底写了什么） ----------
// 站点 dataDir = <inst.dir>/data（harness 的 site/init 落在这）；meta 用 JsonFileRepo（默认）。
const dataDirOf = (inst) => path.join(inst.dir, 'data');
function readStore(inst, key) {
  try { return JSON.parse(fs.readFileSync(path.join(dataDirOf(inst), 'reviews', key + '.json'), 'utf8')); }
  catch (e) { return null; }
}
function writeStore(inst, key, store) {
  const dir = path.join(dataDirOf(inst), 'reviews');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, key + '.json'), JSON.stringify(store, null, 2), 'utf8');
}
function readJob(inst, jobId) {
  try { return JSON.parse(fs.readFileSync(path.join(dataDirOf(inst), 'meta', 'jobs.' + jobId + '.json'), 'utf8')); }
  catch (e) { return null; }
}
// 与 artifactStore.storeKey 同口径（sha256(resolve(repo)|base|target) 前 16 位 hex）
function storeKey(repo, base, target) {
  return crypto.createHash('sha256').update(`${path.resolve(repo)}|${base}|${target}`, 'utf8').digest('hex').slice(0, 16);
}

// 轮询任务到终态（幂等去重 A14 需要先等首任务结束，避免被 activeJobOf 拦住）
async function waitTerminal(port, cookie, jobId, ms) {
  const deadline = Date.now() + (ms || 5000);
  while (Date.now() < deadline) {
    const r = await call(port, 'GET', '/api/job?id=' + jobId, undefined, COOKIE(cookie));
    if (r.json && ['done', 'failed', 'canceled'].includes(r.json.status)) return r;
    await sleep(100);
  }
  return null;
}

// 构造一条合法 Finding（hunkId 8 位 hex，供 E 组查询夹具用）
function mkFinding(hunkId, severity, status) {
  return {
    hunkId, severity, category: 'bug', confidence: 'high',
    title: '发现 ' + hunkId, description: 'd', suggestion: 's',
    detectedBy: 'glm-4.6', status: status || 'draft', foundAt: new Date().toISOString()
  };
}

// 构造一个含 findings 的 store 夹具（E/F/G 查询接口的读侧，不依赖真实 LLM）
function mkStore(repo, base, target, findingsByHunk, extraMeta) {
  const store = {
    repo, base, target,
    hunks: {}, contexts: {}, threads: {}, sels: {}, comments: {},
    findings: findingsByHunk || {},
    md: '',
    meta: Object.assign({ generatedAt: new Date().toISOString() }, extraMeta || {})
  };
  for (const h of Object.keys(store.findings)) {
    store.contexts[h] = { file: 'src/a.js' };
    store.hunks[h] = { file: 'src/a.js', body: '说明', via: 'model' };
  }
  return store;
}

// 造一个「高成本」仓库：diff 拆成很多个小 hunk（单个 hunk 超 120 行会被 diffparse 截断，
// 截断部分不计入估算），总 diffText 超过阈值即可触发 confirmNeeded（totalIn > 120000）。
function makeBigRepo() {
  const files = {};
  const change = {};
  for (let i = 0; i < 200; i++) {
    const rel = 'src/f' + i + '.js';
    files[rel] = 'const v = 0;\n';
    let s = '';
    for (let j = 0; j < 100; j++) s += 'const value' + j + ' = ' + j + ';\n';
    change[rel] = s;
  }
  return makeRepo(files, { change: { files: change } });
}

const instances = [];
const repos = [];

(async () => {
  R.begin();
  try {
    // =====================================================================
    // 0. 身份准备（register:false —— 首个账号由本文件造，owner 引导与 H 组都用它）
    // =====================================================================
    const inst = await startInstance({ register: false });
    instances.push(inst);
    const port = inst.port;

    const reg = await call(port, 'POST', '/api/auth/register', { username: 'ext_owner', password: PWD, displayName: '所有者' });
    const ownerRegToken = (reg.json && reg.json.token) || '';
    await R.checkAsync('准备：首个注册者成为 owner（后续身份裁决者就位）',
      reg.status === 200 && !!ownerRegToken && reg.json.user && reg.json.user.role === 'owner',
      bodyText(reg).slice(0, 160));

    // 建 developer / reviewer / viewer 三个角色（用 register 回的 Bearer token 授权）
    for (const role of ['developer', 'reviewer', 'viewer']) {
      await call(port, 'POST', '/api/users/create', { username: 'ext_' + role, password: PWD, role }, AUTH(ownerRegToken));
    }

    // 登录各身份：拿会话 cookie（后续触发/查询都用它鉴权），owner 的 login 顺便供 H1 断言 token 字段
    const cookies = {};
    const ownerLogin = await loginAs(port, 'ext_owner', PWD);
    cookies.owner = ownerLogin.cookie;
    for (const role of ['developer', 'reviewer', 'viewer']) {
      cookies[role] = (await loginAs(port, 'ext_' + role, PWD)).cookie;
    }

    // 小仓库（A/B 基础校验用）+ 大仓库（A5/A6 高成本确认用）
    const repo = makeRepo({ 'src/a.js': 'const x = 1;\n' }, { change: { files: { 'src/a.js': 'const x = 2;\n' } } });
    repos.push(repo);
    const bigRepo = makeBigRepo();      // A5/A6 高成本确认用
    repos.push(bigRepo);
    const reuseRepo = makeRepo({ 'src/r.js': 'const a = 1;\n' }, { change: { files: { 'src/r.js': 'const a = 2;\n' } } });   // G2 reused 用（独立 key，避免与 A 组后台任务串写）
    repos.push(reuseRepo);

    // A1 的 key 独立计算（当前 /api/generate 回的是「请求体里的 key」，未传时是 undefined —— 这正是
    // 触发服务要修的行为；下游 D/K 断言不能依赖响应里的 key，必须自己按 storeKey 口径算）
    const a1Key = storeKey(repo.dir, 'main', 'feature');

    // 非 git 目录（A2 用）
    const notGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-notgit-'));
    fs.writeFileSync(path.join(notGitDir, 'readme.txt'), 'not a repo\n');

    // =====================================================================
    // H. 鉴权与登录（复用现有账号体系；先测，因为后面所有触发都靠它）
    // =====================================================================
    await R.checkAsync('H1 登录成功响应体追加 token 字段（不只是 Set-Cookie）',
      typeof ownerLogin.token === 'string' && ownerLogin.token.length >= 32,
      'login.token=' + JSON.stringify(ownerLogin.token).slice(0, 40));

    const meBearer = await call(port, 'GET', '/api/auth/me', undefined, AUTH(ownerRegToken));
    await R.checkAsync('H2 带 Authorization: Bearer <token> 能通过鉴权（tokenOf 认 Bearer）',
      meBearer.status === 200 && meBearer.json && meBearer.json.user && meBearer.json.user.username === 'ext_owner',
      'status=' + meBearer.status + ' ' + bodyText(meBearer).slice(0, 120));

    const anon = await call(port, 'POST', '/api/generate', { repo: repo.dir, base: 'main', target: 'feature' });
    await R.checkAsync('H3 未登录调触发接口 → 401 needLogin',
      anon.status === 401 && anon.json && anon.json.needLogin === true,
      'status=' + anon.status + ' ' + bodyText(anon).slice(0, 120));

    const devFindings = await call(port, 'POST', '/api/findings/generate', { repo: repo.dir, base: 'main', target: 'feature' }, COOKIE(cookies.developer));
    await R.checkAsync('H4 角色不足（developer 调 findings/generate）→ 403',
      devFindings.status === 403, 'status=' + devFindings.status + ' ' + bodyText(devFindings).slice(0, 120));

    const viewerStatus = await call(port, 'GET', '/api/external/status?repo=' + encodeURIComponent(repo.dir) + '&base=main&target=feature', undefined, COOKIE(cookies.viewer));
    await R.checkAsync('H5 查询类接口 viewer 登录即可（不是 401/403）',
      viewerStatus.status !== 401 && viewerStatus.status !== 403,
      'status=' + viewerStatus.status + ' ' + bodyText(viewerStatus).slice(0, 120));

    // =====================================================================
    // A. 触发说明（triggerExplain / POST /api/generate / MCP review_trigger_explain）
    // =====================================================================
    const a1 = await call(port, 'POST', '/api/generate', { repo: repo.dir, base: 'main', target: 'feature' }, COOKIE(cookies.owner));
    await R.checkAsync('A1 repo+base+target 触发说明 → {jobId,key} 并真正入队 generate（key 为本次比对的 16 位 hex）',
      a1.status === 200 && !!a1.json && !!a1.json.jobId && a1.json.key === a1Key,
      'status=' + a1.status + ' ' + bodyText(a1).slice(0, 160));

    const a2 = await call(port, 'POST', '/api/generate', { repo: notGitDir, base: 'main', target: 'feature' }, COOKIE(cookies.owner));
    await R.checkAsync('A2 repo 不是 git 仓库 → 400，不入队',
      a2.status === 400 && a2.json && !a2.json.jobId && typeof a2.json.error === 'string' && a2.json.error.length > 0,
      'status=' + a2.status + ' ' + bodyText(a2).slice(0, 160));

    const a3 = await call(port, 'POST', '/api/generate', { repo: repo.dir, base: '--output=/tmp/x', target: 'feature' }, COOKIE(cookies.owner));
    await R.checkAsync('A3 base/target 非法 ref（- 开头）→ 400，不入队，不执行 git 命令',
      a3.status === 400 && a3.json && !a3.json.jobId,
      'status=' + a3.status + ' ' + bodyText(a3).slice(0, 160));

    const a4 = await call(port, 'POST', '/api/generate', { repo: repo.dir, base: 'main', target: 'feature', key: '0000000000000000' }, COOKIE(cookies.owner));
    await R.checkAsync('A4 传了 key 但与 (repo,base,target) 算出的 key 不一致 → 400',
      a4.status === 400 && a4.json && /key|不匹配/i.test(String(a4.json.error || '')),
      'status=' + a4.status + ' ' + bodyText(a4).slice(0, 160));

    // A5/A6（高成本二次确认）**故意挪到文件最后**：见 K3 小节。
    // 原因（v2.16.4 QA 实测）：A6 会把「200 文件 × 100 行」的大仓库生成任务塞进 inprocess 队列，
    // 该任务的同步 git/diff 工作会和事件循环抢时间，导致**紧接着的每一个 HTTP 请求**都被拖慢：
    //   · A9 紧跟 A6 时：负载中等 37s、负载高（load avg 17）实测 **98.9s**；
    //   · A9 跳过 A6 时：**1.2s**。
    // 这不是 A9 这个接口的行为问题，而是「测试内部互相踩」——所以修法是把 A6 挪到最后，
    // 而不是把 A9 的客户端超时从 30s 抬到 60s（抬了在负载高时依然会假红：60s < 98.9s）。

    // A9/A10/A11/A12：背景说明 intent / intentFile（intentFile 是新增字段，实现后转绿）
    const a9Intent = '重构下单流程，抽取风控校验';
    const a9 = await call(port, 'POST', '/api/generate', { repo: repo.dir, base: 'main', target: 'feature', intent: a9Intent }, COOKIE(cookies.owner));
    const a9Job = a9.json && a9.json.jobId ? readJob(inst, a9.json.jobId) : null;
    await R.checkAsync('A9 带 intent（≤2000 字文本）→ 作为背景注入，正常入队',
      a9.status === 200 && !!a9.json && !!a9.json.jobId && a9Job && a9Job.payload && a9Job.payload.intent === a9Intent,
      'status=' + a9.status + ' payload.intent=' + JSON.stringify(a9Job && a9Job.payload && a9Job.payload.intent).slice(0, 80));

    const intentFileIn = path.join(dataDirOf(inst), 'intent-in.md');
    fs.writeFileSync(intentFileIn, '# 背景\n这是仓库内的需求文档背景', 'utf8');
    const intentFileContent = fs.readFileSync(intentFileIn, 'utf8');
    const a10 = await call(port, 'POST', '/api/generate', { repo: repo.dir, base: 'main', target: 'feature', intentFile: intentFileIn }, COOKIE(cookies.owner));
    const a10Job = a10.json && a10.json.jobId ? readJob(inst, a10.json.jobId) : null;
    await R.checkAsync('A10 带 intentFile（dataDir/codeDir 内）→ 读取文件内容作为背景，正常入队',
      a10.status === 200 && !!a10.json && !!a10.json.jobId && a10Job && a10Job.payload && a10Job.payload.intent === intentFileContent,
      'status=' + a10.status + ' payload.intent=' + JSON.stringify(a10Job && a10Job.payload && a10Job.payload.intent).slice(0, 80));

    const intentFileOut = path.join(os.tmpdir(), 'argus-outside-intent.md');
    fs.writeFileSync(intentFileOut, '越界文件', 'utf8');
    const a11 = await call(port, 'POST', '/api/generate', { repo: repo.dir, base: 'main', target: 'feature', intentFile: intentFileOut }, COOKIE(cookies.owner));
    await R.checkAsync('A11 带 intentFile（dataDir/codeDir 之外）→ 400 越界拒绝，不读文件',
      a11.status === 400 && a11.json && !a11.json.jobId && /越界|路径|允许|范围/i.test(String(a11.json.error || '')),
      'status=' + a11.status + ' ' + bodyText(a11).slice(0, 160));

    const a12 = await call(port, 'POST', '/api/generate', { repo: repo.dir, base: 'main', target: 'feature', intent: a9Intent, intentFile: intentFileIn }, COOKIE(cookies.owner));
    const a12Job = a12.json && a12.json.jobId ? readJob(inst, a12.json.jobId) : null;
    await R.checkAsync('A12 intent 与 intentFile 同时给 → 以 intentFile 为准（文件内容进 payload，而非文本 intent）',
      a12.status === 200 && !!a12.json && !!a12.json.jobId && a12Job && a12Job.payload && a12Job.payload.intent === intentFileContent && a12Job.payload.intent !== a9Intent,
      'status=' + a12.status + ' payload.intent=' + JSON.stringify(a12Job && a12Job.payload && a12Job.payload.intent).slice(0, 80));

    // A13/A14：幂等 idem（新增字段，实现后转绿）
    const a13 = await call(port, 'POST', '/api/generate', { repo: repo.dir, base: 'main', target: 'feature', idem: 'ci-merge-1234' }, COOKIE(cookies.owner));
    const a13JobId = a13.json && a13.json.jobId;
    await R.checkAsync('A13 带 idem 幂等键首次触发 → 正常入队',
      a13.status === 200 && !!a13JobId, 'status=' + a13.status + ' ' + bodyText(a13).slice(0, 160));

    await waitTerminal(port, cookies.owner, a13JobId, 5000);
    const a14 = await call(port, 'POST', '/api/generate', { repo: repo.dir, base: 'main', target: 'feature', idem: 'ci-merge-1234' }, COOKIE(cookies.owner));
    await R.checkAsync('A14 同一 idem 再次触发 → deduplicated:true，不重复执行',
      a14.status === 200 && a14.json && a14.json.deduplicated === true && !!a14.json.jobId && !!a14.json.key,
      'status=' + a14.status + ' ' + bodyText(a14).slice(0, 160));

    // A7/A8：同 key 已有任务在跑 → activeJob / replaceActive 取消重跑 —— 需真实长任务维持 running 态，留桩
    R.skipCase('A7 同 key 已有任务在跑（未带 replaceActive）→ 返回 activeJob，不叠跑', '需真实慢任务/慢模型维持 running 态（集成环境）');
    R.skipCase('A8 带 replaceActive:true 且已有任务 → 取消旧任务后重新入队', '需真实慢任务/慢模型维持 running 态（集成环境）');
    R.skipCase('A15 带 mr:{projectId,iid} 触发说明 → 先拉源码到本地，再走本地仓库完整流程', '需真实 GitLab 远端 + 真 git 克隆（集成环境）');

    // =====================================================================
    // B. 触发检查（triggerFindings / POST /api/findings/generate）
    // =====================================================================
    const b4 = await call(port, 'POST', '/api/findings/generate', { repo: repo.dir, base: 'main', target: 'feature' }, COOKIE(cookies.reviewer));
    await R.checkAsync('B4 未配置任何可用模型或 agent → 400 明确提示，不入队',
      b4.status === 400 && b4.json && !b4.json.jobId && typeof b4.json.error === 'string' && b4.json.error.length > 0,
      'status=' + b4.status + ' ' + bodyText(b4).slice(0, 160));

    // 配置一个带 apiKey 的假模型（仅用于「入队 + 快照落盘」路径；端点不可达，任务后台失败不影响入队/快照）。
    // 必须放在 B4 之后：B4 要断言「未配置模型 → 400」，得在模型配置之前跑。
    const SECRET_QA_KEY = 'SECRET_QA_KEY_9876543210';
    await call(port, 'POST', '/api/settings', {
      provider: 'custom', baseUrl: 'http://127.0.0.1:9', apiKey: SECRET_QA_KEY, model: 'qa-secret-model',
      reviewModels: [], reviewAgents: [], agentEnabled: false
    }, COOKIE(cookies.owner));

    const b1repo = makeRepo({ 'src/f1.js': 'const x = 1;\n' }, { change: { files: { 'src/f1.js': 'const x = 2;\n' } } });
    repos.push(b1repo);
    const b1 = await call(port, 'POST', '/api/findings/generate', { repo: b1repo.dir, base: 'main', target: 'feature' }, COOKIE(cookies.reviewer));
    await R.checkAsync('B1 repo+base+target 触发检查 → {jobId,key} 并入队 findings',
      b1.status === 200 && b1.json && !!b1.json.jobId && /^[0-9a-f]{16}$/.test(String(b1.json.key)),
      'status=' + b1.status + ' ' + bodyText(b1).slice(0, 160));

    R.skipCase('B2 勾选 tools.check → 按勾选的评审器执行（勾选就是勾选）', '需假模型/假桥接数调用次数证明勾选生效（集成环境）');
    R.skipCase('B3 带 mode:single/parallel/agent → 按对应模式选评审器', '需本地 agent + 假端点数调用次数（集成环境）');
    R.skipCase('B5 带 mr:{projectId,iid} 触发检查 → 先拉源码到本地，再走本地路径', '需真实 GitLab 远端（集成环境）');
    R.skipCase('B6 带 autoVerify → 检查完自动复核证据不足的发现', '需真实检查运行（集成环境）');

    // =====================================================================
    // C. MR 拉源码 —— 全部需真实 GitLab 远端 + 真 git 克隆，留桩
    // =====================================================================
    for (const id of ['C1', 'C2', 'C3', 'C4', 'C5', 'C6']) {
      R.skipCase(id + ' MR 拉源码前置（克隆/fetch/非空目录 409/失败人话化/key 口径/agent 全可用）', '需真实 GitLab 远端 + 真 git 克隆（集成环境）');
    }

    // =====================================================================
    // D. 查询任务状态（GET /api/external/status）
    // =====================================================================
    // D1/D2 用 A1 已入队的 key 来查（新增查询接口，实现后转绿）
    const d1 = await call(port, 'GET', '/api/external/status?repo=' + encodeURIComponent(repo.dir) + '&base=main&target=feature', undefined, COOKIE(cookies.viewer));
    await R.checkAsync('D1 repo+base+target 查任务 → 算出 key，返回任务列表 + latest',
      d1.status === 200 && d1.json && d1.json.key === a1Key && Array.isArray(d1.json.jobs) && !!d1.json.latest,
      'status=' + d1.status + ' ' + bodyText(d1).slice(0, 200));

    const d2 = await call(port, 'GET', '/api/external/status?key=' + a1Key, undefined, COOKIE(cookies.viewer));
    await R.checkAsync('D2 传 16 位 hex key 查任务 → 与 repo+base+target 等价',
      d2.status === 200 && d2.json && d2.json.key === a1Key && Array.isArray(d2.json.jobs),
      'status=' + d2.status + ' ' + bodyText(d2).slice(0, 200));

    const d3 = await call(port, 'GET', '/api/external/status?repo=' + encodeURIComponent(repo.dir) + '&base=main&target=never-triggered', undefined, COOKIE(cookies.viewer));
    await R.checkAsync('D3 该 key 无任何任务 → 空 jobs:[] 与 latest:null（不报错）',
      d3.status === 200 && d3.json && Array.isArray(d3.json.jobs) && d3.json.jobs.length === 0 && d3.json.latest === null,
      'status=' + d3.status + ' ' + bodyText(d3).slice(0, 200));

    R.skipCase('D4 任务部分失败 → latest 带 partial / failedPaths / failureSummary', '需真实检查任务的部分失败（集成环境）');

    // =====================================================================
    // E. 查询检查结果（GET /api/external/findings）—— 用落盘夹具测读侧，不依赖真实 LLM
    // =====================================================================
    const FX_REPO = '/tmp/argus-ext-fixture';
    const fxKey = storeKey(FX_REPO, 'main', 'feature');
    const fxFindings = {
      a1b2c3d4: [mkFinding('a1b2c3d4', 'blocker', 'draft')],
      b2c3d4e5: [mkFinding('b2c3d4e5', 'major', 'draft')],
      c3d4e5f6: [mkFinding('c3d4e5f6', 'minor', 'adopted')],
      d4e5f607: [mkFinding('d4e5f607', 'info', 'dismissed')]
    };
    writeStore(inst, fxKey, mkStore(FX_REPO, 'main', 'feature', fxFindings));

    const e1 = await call(port, 'GET', '/api/external/findings?repo=' + encodeURIComponent(FX_REPO) + '&base=main&target=feature', undefined, COOKIE(cookies.viewer));
    await R.checkAsync('E1 查检查结果 → {key, summary, blockers, findings}，summary 含 total/bySeverity/open',
      e1.status === 200 && e1.json && e1.json.key === fxKey && e1.json.summary && e1.json.summary.total === 4 &&
      e1.json.summary.bySeverity && e1.json.summary.bySeverity.blocker === 1 && e1.json.summary.open === 2 &&
      Array.isArray(e1.json.blockers) && Array.isArray(e1.json.findings),
      'status=' + e1.status + ' ' + bodyText(e1).slice(0, 300));

    const e2 = await call(port, 'GET', '/api/external/findings?repo=' + encodeURIComponent(FX_REPO) + '&base=main&target=feature&severity=blocker', undefined, COOKIE(cookies.viewer));
    await R.checkAsync('E2 severity=blocker → 只回 blocker 及以上；blockers 列出阻塞问题',
      e2.status === 200 && e2.json && e2.json.blockers.length === 1 && e2.json.blockers[0].severity === 'blocker' && e2.json.findings.length === 1,
      'status=' + e2.status + ' ' + bodyText(e2).slice(0, 200));

    const e3 = await call(port, 'GET', '/api/external/findings?repo=' + encodeURIComponent(FX_REPO) + '&base=main&target=feature&severity=major', undefined, COOKIE(cookies.viewer));
    await R.checkAsync('E3 severity=major → 只回 major 及以上（含 blocker）',
      e3.status === 200 && e3.json && e3.json.findings.length === 2 &&
      ['blocker', 'major'].includes(e3.json.findings[0].severity) && ['blocker', 'major'].includes(e3.json.findings[1].severity),
      'status=' + e3.status + ' ' + bodyText(e3).slice(0, 200));

    const e4 = await call(port, 'GET', '/api/external/findings?repo=' + encodeURIComponent(FX_REPO) + '&base=main&target=feature&status=adopted', undefined, COOKIE(cookies.viewer));
    await R.checkAsync('E4 status=adopted → 按发现处置状态过滤',
      e4.status === 200 && e4.json && e4.json.findings.length === 1 && e4.json.findings[0].status === 'adopted',
      'status=' + e4.status + ' ' + bodyText(e4).slice(0, 200));

    const e6 = await call(port, 'GET', '/api/external/findings?repo=' + encodeURIComponent(FX_REPO) + '&base=main&target=feature', undefined, COOKIE(cookies.viewer));
    await R.checkAsync('E6 每条发现带 file（从 contexts 回填文件路径）',
      e6.status === 200 && e6.json && Array.isArray(e6.json.findings) && e6.json.findings.length > 0 &&
      e6.json.findings.every(f => typeof f.file === 'string' && f.file.length > 0),
      'status=' + e6.status + ' ' + bodyText(e6).slice(0, 200));

    const e5 = await call(port, 'GET', '/api/external/findings?repo=' + encodeURIComponent(FX_REPO) + '&base=main&target=never-ran', undefined, COOKIE(cookies.viewer));
    await R.checkAsync('E5 产物不存在（还没跑过检查）→ 返回空（summary 全 0），不报错',
      e5.status === 200 && e5.json && !e5.json.error && e5.json.summary && e5.json.summary.total === 0,
      'status=' + e5.status + ' ' + bodyText(e5).slice(0, 200));

    // =====================================================================
    // F. 查历史 + 配置快照（GET /api/external/history）—— 夹具测读侧
    // =====================================================================
    const runConfig = {
      at: new Date().toISOString(), kind: 'findings', by: 'ext_reviewer', via: 'api',
      tools: { check: [{ id: 'm_glm46', label: 'glm-4.6', kind: 'model' }, { id: 'a_local', label: '本地 agent', kind: 'agent' }] },
      mode: 'parallel', useKb: true, skipDirs: ['vendor'], skipNonCode: true,
      autoVerify: false, kbBranchMap: { 'docs-src': 'main' },
      intent: { has: true, bytes: 1800, file: '' }
    };
    writeStore(inst, fxKey, mkStore(FX_REPO, 'main', 'feature', fxFindings, {
      runConfig,
      runs: [
        { jobId: 'run1', at: new Date().toISOString(), kind: 'findings', runConfig },
        { jobId: 'run2', at: new Date().toISOString(), kind: 'findings', runConfig }
      ]
    }));

    const f1 = await call(port, 'GET', '/api/external/history?repo=' + encodeURIComponent(FX_REPO) + '&base=main&target=feature', undefined, COOKIE(cookies.viewer));
    await R.checkAsync('F1 查历史 → {key, latest:{...runConfig...}, runs:[...]}',
      f1.status === 200 && f1.json && f1.json.key === fxKey && f1.json.latest && f1.json.latest.runConfig && Array.isArray(f1.json.runs),
      'status=' + f1.status + ' ' + bodyText(f1).slice(0, 300));

    const f2tools = (f1.json && f1.json.latest && f1.json.latest.runConfig && f1.json.latest.runConfig.tools && f1.json.latest.runConfig.tools.check) || [];
    await R.checkAsync('F2 runConfig 含本次用了哪些模型/agent（label/kind/id）',
      f2tools.length === 2 && f2tools.every(t => t.id && t.label && t.kind),
      'tools=' + JSON.stringify(f2tools).slice(0, 160));

    // F3：快照只落元信息、不落密钥 —— 读侧断言：工具条目只允许 id/label/kind，绝不带 cfg/url/key/token
    // 注意：必须显式要求 f2tools 非空，否则空数组上 .every() 会真空通过（假绿）。
    await R.checkAsync('F3 runConfig 不含密钥（tools 条目只含 id/label/kind）',
      f2tools.length === 2 && f2tools.every(t => Object.keys(t).every(k => ['id', 'label', 'kind'].includes(k))),
      'tools keys=' + f2tools.map(t => Object.keys(t).join(',')).join(' | ').slice(0, 200));

    const f4intent = (f1.json && f1.json.latest && f1.json.latest.runConfig && f1.json.latest.runConfig.intent) || null;
    await R.checkAsync('F4 intent 只落元信息（has/bytes/file），不落原文',
      f4intent && typeof f4intent === 'object' && 'has' in f4intent && 'bytes' in f4intent && 'file' in f4intent,
      'intent=' + JSON.stringify(f4intent).slice(0, 160));

    await R.checkAsync('F5 多次触发 → runs[] append 多条（夹具含 2 条，且 key 不变）',
      Array.isArray(f1.json && f1.json.runs) && f1.json.runs.length === 2 && f1.json.key === fxKey,
      'runs.length=' + (f1.json && f1.json.runs && f1.json.runs.length) + ' key=' + f1.json.key);

    // F3/F4 写侧（真实触发 findings，带 intent）：核对落盘快照不落密钥、intent 不落原文。
    // 与上方 F2/F3/F4 的「读侧夹具」互为补充 —— 夹具只验接口读得对，这里验「触发时真的没把敏感项写进 store」。
    const f3repo = makeRepo({ 'src/s.js': 'const x = 1;\n' }, { change: { files: { 'src/s.js': 'const x = 2;\n' } } });
    repos.push(f3repo);
    const f3key = storeKey(f3repo.dir, 'main', 'feature');
    const F3_INTENT_RAW = 'F4 原文秘密背景XYZ-987';
    const f3trig = await call(port, 'POST', '/api/findings/generate', { repo: f3repo.dir, base: 'main', target: 'feature', intent: F3_INTENT_RAW }, COOKIE(cookies.reviewer));
    await waitTerminal(port, cookies.reviewer, f3trig.json && f3trig.json.jobId, 8000);
    const f3store = readStore(inst, f3key);
    const f3run = f3store && f3store.meta && f3store.meta.runConfig;
    const f3tools = f3run && f3run.tools && f3run.tools.check;
    const f3raw = fs.readFileSync(path.join(dataDirOf(inst), 'reviews', f3key + '.json'), 'utf8');

    await R.checkAsync('F3 写侧：真实触发后 runConfig.tools.check 只含 id/label/kind（不含 cfg/apiKey）',
      f3trig.status === 200 && !!f3trig.json && !!f3trig.json.jobId &&
      Array.isArray(f3tools) && f3tools.length >= 1 &&
      f3tools.every(t => Object.keys(t).every(k => ['id', 'label', 'kind'].includes(k))),
      'tools=' + JSON.stringify(f3tools).slice(0, 200));

    await R.checkAsync('F3 写侧：落盘产物 JSON 不含配置的 apiKey 与 baseUrl（密钥不落盘）',
      !f3raw.includes(SECRET_QA_KEY) && !f3raw.includes('http://127.0.0.1:9'),
      'hasSecret=' + f3raw.includes(SECRET_QA_KEY) + ' hasUrl=' + f3raw.includes('http://127.0.0.1:9'));

    const f3hist = await call(port, 'GET', '/api/external/history?key=' + f3key, undefined, COOKIE(cookies.viewer));
    const f3histIntent = f3hist.json && f3hist.json.latest && f3hist.json.latest.runConfig && f3hist.json.latest.runConfig.intent;
    await R.checkAsync('F4 写侧：历史快照 intent 只落元信息（has/bytes/file），不泄原文',
      f3hist.status === 200 && f3histIntent && typeof f3histIntent === 'object' &&
      f3histIntent.has === true && typeof f3histIntent.bytes === 'number' && 'file' in f3histIntent &&
      !f3hist.text.includes(F3_INTENT_RAW),
      'intent=' + JSON.stringify(f3histIntent).slice(0, 160) + ' leaksRaw=' + f3hist.text.includes(F3_INTENT_RAW));

    // F6 / G4 / G5：产物多版本（<key>.v<ts>.json）—— 夹具造一个历史版本，测读侧
    const versionStamp = '20261127T103000';
    const oldStore = mkStore(FX_REPO, 'main', 'feature', { a1b2c3d4: [mkFinding('a1b2c3d4', 'blocker', 'draft')] });
    fs.writeFileSync(path.join(dataDirOf(inst), 'reviews', fxKey + '.v' + versionStamp + '.json'), JSON.stringify(oldStore, null, 2), 'utf8');

    const f6 = await call(port, 'GET', '/api/external/history?repo=' + encodeURIComponent(FX_REPO) + '&base=main&target=feature', undefined, COOKIE(cookies.viewer));
    await R.checkAsync('F6 历史列表带 versions[] → 能看到历史产物版本列表',
      f6.status === 200 && f6.json && Array.isArray(f6.json.versions) && f6.json.versions.some(v => v.version === versionStamp),
      'status=' + f6.status + ' ' + bodyText(f6).slice(0, 300));

    const g4 = await call(port, 'GET', '/api/external/review-version?key=' + fxKey + '&version=' + versionStamp, undefined, COOKIE(cookies.viewer));
    await R.checkAsync('G4 review-version?key&version → 返回该版本完整产物',
      g4.status === 200 && g4.json && g4.json.findings && g4.json.findings.a1b2c3d4,
      'status=' + g4.status + ' ' + bodyText(g4).slice(0, 200));

    // G5：版本快照不覆盖最新产物 —— /api/store（现有读接口）仍读 <key>.json 最新（夹具含 4 条）
    const g5 = await call(port, 'GET', '/api/store?key=' + fxKey, undefined, COOKIE(cookies.viewer));
    await R.checkAsync('G5 版本快照不覆盖最新产物读写口径（/api/store 仍读 <key>.json 最新 4 条）',
      g5.status === 200 && g5.json && g5.json.findings && Object.keys(g5.json.findings).length === 4,
      'status=' + g5.status + ' ' + bodyText(g5).slice(0, 200));

    // G2：reused 短路不归档 —— 现有 reused 路径（带 key）即可断言（现在即绿，作为防退步守卫）。
    // 注意：当前 /api/generate 的 reused 短路读的是「请求体里的 key」，未传 key 时不会命中 reuse ——
    // 那是 A1/D/K 要抓的「key 口径」缺口；这里显式带 key，把 G2 收敛到「reused 不归档」这一点上。
    const g2SeedKey = storeKey(reuseRepo.dir, 'main', 'feature');
    writeStore(inst, g2SeedKey, mkStore(reuseRepo.dir, 'main', 'feature', { a1b2c3d4: [mkFinding('a1b2c3d4', 'major', 'draft')] }));
    const g2 = await call(port, 'POST', '/api/generate', { repo: reuseRepo.dir, base: 'main', target: 'feature', key: g2SeedKey }, COOKIE(cookies.owner));
    const g2versionFiles = fs.readdirSync(path.join(dataDirOf(inst), 'reviews')).filter(f => f.startsWith(g2SeedKey + '.v') && f.endsWith('.json'));
    await R.checkAsync('G2 reused 短路（未真正运行）→ 不归档新版本',
      g2.status === 200 && g2.json && g2.json.reused === true && g2versionFiles.length === 0,
      'status=' + g2.status + ' ' + bodyText(g2).slice(0, 160) + ' versionFiles=' + g2versionFiles.length);

    // G1：重复触发（force）→ 触发前把当前 <key>.json 归档为 <key>.v<ts>.json
    const g1repo = makeRepo({ 'src/g1.js': 'const a = 1;\n' }, { change: { files: { 'src/g1.js': 'const a = 2;\n' } } });
    repos.push(g1repo);
    const g1key = storeKey(g1repo.dir, 'main', 'feature');
    writeStore(inst, g1key, mkStore(g1repo.dir, 'main', 'feature', { a1b2c3d4: [mkFinding('a1b2c3d4', 'major', 'draft')] }));
    const g1 = await call(port, 'POST', '/api/generate', { repo: g1repo.dir, base: 'main', target: 'feature', force: true }, COOKIE(cookies.owner));
    const g1versions = fs.readdirSync(path.join(dataDirOf(inst), 'reviews')).filter(f => f.startsWith(g1key + '.v') && f.endsWith('.json'));
    await R.checkAsync('G1 重复触发（force）→ 触发前把当前 <key>.json 归档为 <key>.v<ts>.json',
      g1.status === 200 && g1.json && !!g1.json.jobId && g1versions.length >= 1,
      'status=' + g1.status + ' versions=' + g1versions.length + ' ' + bodyText(g1).slice(0, 120));

    // G3：maxVersions FIFO —— 单独起一个 maxVersions=3 的实例，造 5 个历史版本 + 一次触发归档 → 滚动到 3
    const instG3 = await startInstance({ register: false, config: 'storage:\n  maxVersions: 3\n' });
    instances.push(instG3);
    const portG3 = instG3.port;
    await call(portG3, 'POST', '/api/auth/register', { username: 'g3_owner', password: PWD });
    const cookieG3 = (await loginAs(portG3, 'g3_owner', PWD)).cookie;
    const g3repo = makeRepo({ 'src/g3.js': 'const z = 1;\n' }, { change: { files: { 'src/g3.js': 'const z = 2;\n' } } });
    repos.push(g3repo);
    const g3key = storeKey(g3repo.dir, 'main', 'feature');
    writeStore(instG3, g3key, mkStore(g3repo.dir, 'main', 'feature', { a1b2c3d4: [mkFinding('a1b2c3d4', 'major', 'draft')] }));
    // 5 个历史版本（过去时间戳，避免与本次归档的「当前秒」时间戳撞名导致覆盖）
    for (let i = 1; i <= 5; i++) {
      fs.writeFileSync(path.join(dataDirOf(instG3), 'reviews', `${g3key}.v20260101T00000${i}.json`), JSON.stringify({ version: i }), 'utf8');
    }
    const g3trig = await call(portG3, 'POST', '/api/generate', { repo: g3repo.dir, base: 'main', target: 'feature', force: true }, COOKIE(cookieG3));
    const g3hist = await call(portG3, 'GET', '/api/external/history?key=' + g3key, undefined, COOKIE(cookieG3));
    const g3versionCount = (g3hist.json && Array.isArray(g3hist.json.versions)) ? g3hist.json.versions.length : -1;
    await R.checkAsync('G3 版本数超 maxVersions（3）→ FIFO 滚动删除最老版本，保留最近 3 个',
      g3trig.status === 200 && g3hist.status === 200 && g3versionCount === 3,
      'status=' + g3trig.status + ' versionCount=' + g3versionCount);

    // =====================================================================
    // I. 并发控制（L1 可配）—— 直接单测 inqueue 的 createQueue（模块已存在，I2 实现后转绿）
    // =====================================================================
    const { createQueue, InProcessQueue } = require(path.join(H.APP, 'src', 'queue', 'inqueue'));
    const memMeta = { put() {}, get() { return null; }, list() { return []; }, delete() {} };
    const qDefault = createQueue({}, memMeta);
    await R.checkAsync('I1 不配 queue.concurrency → 默认 2（兼容现状）',
      qDefault.concurrency === 2, 'concurrency=' + qDefault.concurrency);

    const qCustom = createQueue({ concurrency: 5 }, memMeta);
    await R.checkAsync('I2 配 config.queue.concurrency: N → 全局同时在跑任务数上限 = N',
      qCustom.concurrency === 5, 'concurrency=' + qCustom.concurrency);

    // I3：外部多任务超出 concurrency 时排队（pending），不拒绝 —— 用可控 handler 数并发
    await (async () => {
      let release;
      const gate = new Promise(r => { release = r; });
      const q = new InProcessQueue(memMeta, { concurrency: 2 });
      q.on('work', async () => { await gate; });
      q.enqueue('work', { n: 1 }, 't1');
      q.enqueue('work', { n: 2 }, 't2');
      q.enqueue('work', { n: 3 }, 't3');
      await sleep(50);
      const running = q.active;
      const waiting = q.waiting.length;
      release();
      await R.checkAsync('I3 外部同时提交多个不同 key 任务 → 超出 concurrency 的排队（pending），不拒绝',
        running === 2 && waiting === 1, 'active=' + running + ' waiting=' + waiting);
    })();

    R.skipCase('I4 同一 key 重复提交 → activeJobOf 防叠跑（不并跑）', '已有 ROB-01 / ui_busy_guard.js 覆盖（同一评审不并行两个任务）');

    // =====================================================================
    // J. MCP 服务（HTTP/SSE，与 REST 一一对应）—— 新增 /mcp 路由，实现后转绿
    // =====================================================================
    function rpc(method, params, id) {
      return call(port, 'POST', '/mcp', { jsonrpc: '2.0', id: id || 1, method, params: params || {} }, COOKIE(cookies.owner));
    }
    const j1 = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'ci', version: '1.0' } });
    await R.checkAsync('J1 MCP initialize → 返回 protocolVersion + capabilities.tools + serverInfo.name=argus',
      j1.status === 200 && j1.json && j1.json.result && j1.json.result.protocolVersion &&
      j1.json.result.capabilities && j1.json.result.capabilities.tools &&
      j1.json.result.serverInfo && j1.json.result.serverInfo.name === 'argus',
      'status=' + j1.status + ' ' + bodyText(j1).slice(0, 200));

    const j2 = await rpc('tools/list', {});
    const j2tools = (j2.json && j2.json.result && j2.json.result.tools) || [];
    await R.checkAsync('J2 MCP tools/list → 列出 6+ 个 tool 及 inputSchema',
      j2.status === 200 && Array.isArray(j2tools) && j2tools.length >= 6 && j2tools.every(t => t.name && t.inputSchema),
      'status=' + j2.status + ' toolCount=' + j2tools.length);

    const j3 = await rpc('tools/call', { name: 'review_trigger_explain', arguments: { repo: repo.dir, base: 'main', target: 'feature' } });
    await R.checkAsync('J3 tools/call review_trigger_explain（与 REST 相同入参）→ 得到与 REST 相同的 TriggerResult 结构',
      j3.status === 200 && j3.json && j3.json.result && j3.json.result.content && Array.isArray(j3.json.result.content) && j3.json.result.content.length > 0,
      'status=' + j3.status + ' ' + bodyText(j3).slice(0, 300));

    const j4 = await rpc('tools/call', { name: 'review_findings', arguments: { repo: FX_REPO, base: 'main', target: 'feature' } });
    await R.checkAsync('J4 tools/call review_findings → 得到与对应 REST 接口（/api/external/findings）相同结果',
      j4.status === 200 && j4.json && j4.json.result && j4.json.result.content && Array.isArray(j4.json.result.content) && j4.json.result.content.length > 0,
      'status=' + j4.status + ' ' + bodyText(j4).slice(0, 200));

    const j5 = await rpc('tools/call', { name: 'review_not_exist', arguments: {} });
    await R.checkAsync('J5 MCP 工具不存在 → 返回 isError 结果，不崩溃',
      j5.status === 200 && j5.json && (j5.json.error || (j5.json.result && j5.json.result.isError)),
      'status=' + j5.status + ' ' + bodyText(j5).slice(0, 200));

    // =====================================================================
    // K. 任务可见性（API 触发 vs 前端触发无区别）
    // =====================================================================
    const k1 = await call(port, 'GET', '/api/jobs?key=' + a1Key, undefined, COOKIE(cookies.viewer));
    const k1Own = await call(port, 'GET', '/api/jobs?key=' + a1Key, undefined, COOKIE(cookies.owner));
    const sharedJob = k1.json?.jobs?.find(j => j.id === a1.json.jobId);
    const ownedJob = k1Own.json?.jobs?.find(j => j.id === a1.json.jobId);
    await R.checkAsync('K1 API 触发的任务 → 出现在现有任务列表（与前端触发无区别）',
      k1.status === 200 && k1Own.status === 200 && sharedJob && ownedJob &&
        sharedJob.progressReadable === false && sharedJob.progress.length === 0 && sharedJob.cancelable === false &&
        ownedJob.progressReadable === true,
      'status=' + k1.status + ' ' + bodyText(k1).slice(0, 200));

    const a1Job = readJob(inst, a1.json.jobId);
    await R.checkAsync('K2 触发来源可追溯 → 任务 payload 带 via 标识（api）',
      a1Job && a1Job.payload && a1Job.payload.via === 'api' && a1Job.payload.jobOwner === 'ext_owner',
      'via=' + JSON.stringify(a1Job && a1Job.payload && a1Job.payload.via));

    // =====================================================================
    // K3. 高成本二次确认（原 A5/A6，挪到最末：大仓库任务一旦入队会拖慢后续所有 HTTP 请求，
    //     压在 A9 前面会让 A9 在负载高时被拖到 60s+ 而假红 —— 详见上面 A5/A6 处的说明）
    // =====================================================================
    const a5 = await call(port, 'POST', '/api/generate', { repo: bigRepo.dir, base: 'main', target: 'feature' }, COOKIE(cookies.owner));
    await R.checkAsync('A5 高成本（confirmNeeded）且未带 confirmCost → needConfirm + estimate，不入队',
      a5.status === 200 && a5.json && a5.json.needConfirm === true && !!a5.json.estimate && !a5.json.jobId,
      'status=' + a5.status + ' ' + bodyText(a5).slice(0, 200));

    const a6 = await call(port, 'POST', '/api/generate', { repo: bigRepo.dir, base: 'main', target: 'feature', confirmCost: true }, COOKIE(cookies.owner));
    await R.checkAsync('A6 高成本但带 confirmCost:true → 直接入队，返回 jobId',
      a6.status === 200 && a6.json && !!a6.json.jobId,
      'status=' + a6.status + ' ' + bodyText(a6).slice(0, 160));

    // 收尾清理
    for (const r of repos) r.rm();
    for (const i of instances) i.stop();
    try { fs.rmSync(notGitDir, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
    try { fs.rmSync(intentFileOut, { force: true }); } catch (e) { /* 忽略 */ }

    process.exit(R.done() ? 1 : 0);
  } catch (e) {
    for (const r of repos) { try { r.rm(); } catch (_) {} }
    for (const i of instances) { try { i.stop(); } catch (_) {} }
    console.error('测试异常：', e && e.stack || e);
    process.exit(1);
  }
})();
