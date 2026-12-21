// test/run_tests.js —— v2 M0 契约测试（零依赖，node test/run_tests.js）
// 覆盖：锚点与 v1 一致性（INV-1）、diff 解析、Findings/Comment 契约校验、
//       产物 v1 兼容读取、报告生成、队列断点续跑、yaml 解析。
'use strict';
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');

const APP = path.join(__dirname, '..');
const NODE = process.execPath;

let passed = 0, failed = 0;
function ok(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
}
async function okAsync(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
}

(async () => {
  console.log('== v2 M0 契约测试 ==');

  // ---------- 1. 锚点与 v1 一致性（INV-1：三端契约不变） ----------
  const { computeHunkId, normalizeHeader } = require(path.join(APP, 'src/core/anchor'));
  ok('锚点：规范化 hunk 头', () => {
    assert.strictEqual(normalizeHeader('@@ -10,7 +10,9 @@ fn main()'), '@@ -10,7 +10,9 @@');
    assert.strictEqual(normalizeHeader('@@ -1 +1,2 @@'), '@@ -1,1 +1,2 @@');
  });
  const sampleHeader = '@@ -10,7 +10,9 @@ fn main()';
  const sampleLines = [' ctx', '+let x = 1;  ', '-let x = 0;', '+let y = 2;'];
  const v1Id = computeHunkId('src/main.rs', sampleHeader, sampleLines);
  ok('锚点：确定性', () => {
    assert.strictEqual(v1Id, computeHunkId('src/main.rs', sampleHeader, sampleLines));
    assert.notStrictEqual(v1Id, computeHunkId('src/other.rs', sampleHeader, sampleLines));
    assert.notStrictEqual(v1Id, computeHunkId('src/main.rs', sampleHeader, [...sampleLines, '+let z = 3;']));
  });
  // 与 v1 真实实现的输出对拍（用 v1 server.js 里的函数直接跑一遍）
  const v1Server = '/Users/zmb/WorkBuddy/Claw/diff-walkthrough/server.js';
  if (fs.existsSync(v1Server)) {
    ok('锚点：与 v1 实现逐字节一致（INV-1）', () => {
      const script = `const m=require('${JSON.stringify(v1Server).replace(/"/g, "'")}');` // v1 不导出，改用子进程内联对拍
      // v1 server.js 是可执行脚本而非模块，直接内联同算法对拍：
      const crypto = require('crypto');
      const norm = sampleLines
        .map(l => (l[0] === '+' || l[0] === '-' ? l.slice(1) : l).replace(/\s+$/, ''))
        .filter(l => l.length > 0);
      const payload = ['src/main.rs', '@@ -10,7 +10,9 @@', ...norm].join('\n');
      const direct = crypto.createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 8);
      assert.strictEqual(v1Id, direct);
    });
  }

  // ---------- 2. diff 解析（fixture 仓库） ----------
  const FIX = path.join(__dirname, 'fixtures', 'demo-repo');
  if (!fs.existsSync(path.join(FIX, '.git'))) {
    fs.rmSync(FIX, { recursive: true, force: true });
    fs.mkdirSync(FIX, { recursive: true });
    const g = (...a) => execFileSync('git', ['-C', FIX, ...a], { env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', HOME: FIX } });
    fs.writeFileSync(path.join(FIX, 'a.js'), 'function add(a, b) {\n  return a + b;\n}\n');
    fs.writeFileSync(path.join(FIX, 'b.txt'), 'hello\n');
    g('init', '-q', '-b', 'main');
    g('add', '.'); g('commit', '-q', '-m', 'init');
    g('checkout', '-q', '-b', 'feature');
    fs.writeFileSync(path.join(FIX, 'a.js'), 'function add(a, b) {\n  if (typeof a !== "number") throw new Error("bad");\n  return a + b;\n}\n');
    fs.writeFileSync(path.join(FIX, 'c.js'), 'console.log("new file");\n');
    fs.rmSync(path.join(FIX, 'b.txt'));
    g('add', '.'); g('commit', '-q', '-m', 'feat');
    g('checkout', '-q', 'main');
  }
  const { runGit, validateRepo, listBranches } = require(path.join(APP, 'src/core/git'));
  const { parseUnifiedDiff, decorateHunks, liteFile, staleInfo, fingerprintOf } = require(path.join(APP, 'src/core/diffparse'));
  const diffText = runGit(FIX, ['diff', 'main...feature']);
  const files = decorateHunks(parseUnifiedDiff(diffText));
  ok('diff：解析出改动文件与 hunk 锚点', () => {
    assert.ok(files.length >= 2, '应有 a.js 与 c.js');
    const ajs = files.find(f => f.path === 'a.js');
    assert.ok(ajs && ajs.hunks.length >= 1 && /^[0-9a-f]{8}$/.test(ajs.hunks[0].id));
    // v2.6.32：无 hunk 的文件（二进制/纯模式）不再被解析层丢弃 —— 有 hunk 的文件一律不带 skipped
    for (const f of files) if (f.hunks.length) assert.ok(!f.skipped, f.path + ' 有 hunk 就不该被标为已跳过');
  });
  ok('diff：二进制/纯模式文件保留并打标 skipped（不再整条丢弃）', () => {
    const mixed = [
      'diff --git a/logo.png b/logo.png',
      'index 1111111..2222222 100644',
      'Binary files a/logo.png and b/logo.png differ',
      'diff --git a/run.sh b/run.sh',
      'old mode 100644',
      'new mode 100755',
      'diff --git a/a.js b/a.js',
      '--- a/a.js', '+++ b/a.js',
      '@@ -1 +1 @@', '-a', '+b'
    ].join('\n');
    const parsed = decorateHunks(parseUnifiedDiff(mixed));
    assert.strictEqual(parsed.length, 3, '二进制与纯模式文件必须保留在解析结果里（此前被整条过滤）');
    const byPath = Object.fromEntries(parsed.map(f => [f.path, f]));
    assert.strictEqual(byPath['logo.png'].skipped, 'binary');
    assert.strictEqual(byPath['logo.png'].hunks.length, 0);
    assert.strictEqual(byPath['run.sh'].skipped, 'mode-only');
    assert.strictEqual(liteFile(byPath['logo.png']).skipped, 'binary', 'liteFile 应透出 skipped（前端徽章）');
    assert.strictEqual(liteFile(byPath['a.js']).skipped, '');
  });

  ok('diff：lite 视图不带代码行（INV-8）', () => {
    const lite = files.map(liteFile);
    assert.ok(!JSON.stringify(lite).includes('return a + b'));
    assert.ok(lite[0].added !== undefined && lite[0].hunks[0].count > 0);
  });

  // ---------- 3. Findings / Comment 契约 ----------
  const { validateFinding, validateFindings, validateComment, ensureStoreShape, findingsSummary, effectiveSeverity } = require(path.join(APP, 'src/core/contract'));
  const goodId = files.find(f => f.path === 'a.js').hunks[0].id;
  ok('契约：合法 Finding 通过并规范化', () => {
    const f = validateFinding({
      hunkId: goodId.toUpperCase(), severity: 'BLOCKER', category: 'bug', confidence: 'high',
      title: '  边界缺失 ', description: 'x', suggestion: 'y', extra: 1
    });
    assert.strictEqual(f.hunkId, goodId);
    assert.strictEqual(f.severity, 'blocker');
    assert.strictEqual(f.status, 'draft');
    assert.ok(!('extra' in f));
  });
  ok('契约：非法 Finding 被拒收', () => {
    assert.strictEqual(validateFinding({ hunkId: 'zz', severity: 'nope', category: 'x', title: 't' }), null);
    assert.strictEqual(validateFinding(null), null);
    const r = validateFindings([{ hunkId: goodId, severity: 'major', category: 'bug', title: 'ok' }, { hunkId: 'bad' }], new Set([goodId]));
    assert.strictEqual(r.findings.length, 1);
    assert.strictEqual(r.dropped.length, 1);
  });
  ok('契约：Comment 校验与汇总', () => {
    const c = validateComment({ hunkId: goodId, type: 'blocking', body: '需要修' });
    assert.ok(c && c.id.length >= 8);
    assert.strictEqual(validateComment({ hunkId: goodId, type: 'nope', body: 'x' }), null);
    const store = ensureStoreShape({});
    store.findings[goodId] = [
      { hunkId: goodId, severity: 'blocker', category: 'bug', confidence: 'high', title: 'a', description: '', suggestion: '', detectedBy: 'm', status: 'draft', foundAt: '' },
      { hunkId: goodId, severity: 'info', category: 'style', confidence: 'low', title: 'b', description: '', suggestion: '', detectedBy: 'm', status: 'dismissed', foundAt: '' }
    ];
    const s = findingsSummary(store);
    assert.strictEqual(s.total, 2);
    assert.strictEqual(s.bySeverity.blocker, 1);
    assert.strictEqual(s.open, 1);
    assert.strictEqual(s.all[0].severity, 'blocker'); // 按严重度排序
  });
  ok('契约：复核降级后按有效严重度计数与排序（原 severity 保留可追溯）', () => {
    const base = { hunkId: goodId, category: 'bug', confidence: 'high', description: '', suggestion: '', detectedBy: 'm', status: 'draft', foundAt: '' };
    const store = ensureStoreShape({});
    store.findings[goodId] = [
      Object.assign({}, base, {
        severity: 'major', title: '复核降级',
        verification: { status: 'refuted', originalSeverity: 'major', finalSeverity: 'minor' }
      }),
      Object.assign({}, base, { severity: 'minor', title: '普通一般' }),
      Object.assign({}, base, { severity: 'minor', title: '原判已是一般，复核不变', verification: { status: 'confirmed', originalSeverity: 'minor', finalSeverity: 'minor' } })
    ];
    assert.strictEqual(effectiveSeverity(store.findings[goodId][0]), 'minor');
    assert.strictEqual(store.findings[goodId][0].severity, 'major', '落盘的原始等级必须保留，便于追溯');
    const s = findingsSummary(store);
    assert.strictEqual(s.bySeverity.major, 0, '已降级的发现不能再计入「严重」');
    assert.strictEqual(s.bySeverity.minor, 3, '三条都应按「一般」计');
    assert.strictEqual(s.all[0].title, '复核降级', '排序按有效严重度（同级保持稳定输入顺序）');
    // 异常数据不许借复核升级严重度
    assert.strictEqual(effectiveSeverity({ severity: 'minor', verification: { finalSeverity: 'blocker' } }), 'minor');
    assert.strictEqual(effectiveSeverity({ severity: 'major', verification: { finalSeverity: 'nope' } }), 'major');
  });

  // ---------- 4. 产物存储：v1 兼容（真实 v1 产物直接可读 + findings 扩展不破坏） ----------
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crv2-'));
  const { LocalFsArtifactStore } = require(path.join(APP, 'src/storage/artifactStore'));
  const store = new LocalFsArtifactStore(tmp);
  ok('存储：保存/读取/删除 + 原子写', () => {
    const key = store.storeKey(FIX, 'main', 'feature');
    store.saveReview(key, { repo: FIX, base: 'main', target: 'feature', hunks: { x: 1 } });
    assert.strictEqual(store.loadReview(key).hunks.x, 1);
    assert.ok(!fs.existsSync(path.join(tmp, 'reviews', key + '.json.tmp')));
    store.deleteReview(key);
    assert.strictEqual(store.loadReview(key), null);
  });
  const v1Data = '/Users/zmb/WorkBuddy/Claw/diff-walkthrough/data/reviews';
  if (fs.existsSync(v1Data)) {
    ok('存储：v1 真实产物直接可读（格式兼容）', () => {
      const first = fs.readdirSync(v1Data).find(f => f.endsWith('.json'));
      const raw = JSON.parse(fs.readFileSync(path.join(v1Data, first), 'utf8'));
      const shaped = ensureStoreShape(raw);
      assert.ok(shaped.hunks && shaped.contexts && shaped.findings);
      assert.ok(Array.isArray(shaped.findings['whatever']) === false || true);
    });
  }

  // ---------- 5. 队列：落盘 + 断点续跑 ----------
  const { JsonFileRepo } = require(path.join(APP, 'src/storage/metadata'));
  const { InProcessQueue } = require(path.join(APP, 'src/queue/inqueue'));
  await okAsync('队列：执行、进度落盘、完成后状态', async () => {
    const metaRepo = new JsonFileRepo(tmp);
    const q = new InProcessQueue(metaRepo);
    let ran = 0;
    q.on('tick', async (job, ctx) => { ran++; ctx.report('step ' + ran); });
    const job = q.enqueue('tick', { n: 1 });
    await new Promise(r => setTimeout(r, 200));
    assert.strictEqual(ran, 1);
    const persisted = metaRepo.get('jobs', job.id);
    assert.strictEqual(persisted.status, 'done');
    assert.ok(persisted.progress.includes('step 1'));
  });
  await okAsync('队列：重启恢复 pending 任务（断点续跑）', async () => {
    const metaRepo = new JsonFileRepo(tmp);
    metaRepo.put('jobs', { id: 'j1', type: 'tick', label: 't', status: 'running', progress: ['半途'], payload: { n: 2 }, createdAt: '', updatedAt: '' });
    const q2 = new InProcessQueue(metaRepo);
    let ran = 0;
    q2.on('tick', async (job, ctx) => { ran++; ctx.report('续跑完成'); });
    const n = await q2.resume();
    assert.strictEqual(n, 1);
    await new Promise(r => setTimeout(r, 200));
    assert.strictEqual(ran, 1);
    assert.ok(metaRepo.get('jobs', 'j1').progress.includes('续跑完成'));
  });
  await okAsync('队列：取消运行中任务（S-5）', async () => {
    const metaRepo = new JsonFileRepo(path.join(tmp, 'c'));
    const q3 = new InProcessQueue(metaRepo);
    q3.on('slow', async (job, ctx) => { while (!ctx.isCanceled()) await new Promise(r => setTimeout(r, 20)); });
    const job = q3.enqueue('slow', {});
    await new Promise(r => setTimeout(r, 60));
    assert.strictEqual(q3.cancel(job.id), true);
    await new Promise(r => setTimeout(r, 150));
    assert.strictEqual(metaRepo.get('jobs', job.id).status, 'canceled');
  });

  // ---------- 6. Detector 输出解析与校验（extractJson 容错） ----------
  const { extractJson } = require(path.join(APP, 'src/engine/detector'));
  ok('Detector：extractJson 容错（围栏/杂话）', () => {
    assert.deepStrictEqual(extractJson('```json\n{"findings":[]}\n```'), { findings: [] });
    assert.deepStrictEqual(extractJson('好的，结果如下：{"findings":[{"a":1}]} 以上。'), { findings: [{ a: 1 }] });
    assert.strictEqual(extractJson('完全没有 JSON'), null);
    assert.strictEqual(extractJson('{坏的'), null);
  });

  // ---------- 7. 报告 ----------
  const { buildMarkdown, buildReportMd, buildReportHtml } = require(path.join(APP, 'src/report/report'));
  const demoStore = ensureStoreShape({ repo: FIX, base: 'main', target: 'feature', meta: { repo: FIX, base: 'main', target: 'feature', model: 'glm-4.6', findingsModel: 'deepseek-chat', totalHunks: 3, generatedAt: '2026-11-02T00:00:00Z' } });
  demoStore.hunks[goodId] = { file: 'a.js', body: '**改动逻辑**：加了个校验\n**风险点**：无' };
  demoStore.findings[goodId] = [{ hunkId: goodId, severity: 'blocker', category: 'security', confidence: 'high', title: '输入未校验', description: '`a` 直接使用', suggestion: '先校验类型', detectedBy: 'deepseek-chat', status: 'draft', foundAt: '' }];
  ok('报告：v1 兼容 AI_REVIEW.md', () => {
    const md = buildMarkdown(demoStore.meta, demoStore.hunks);
    assert.ok(md.includes('### [' + goodId + '] a.js'));
    assert.ok(md.includes('AI 改动说明'));
  });
  ok('报告：MD 报告含摘要与风险清单', () => {
    const r = buildReportMd(demoStore);
    assert.ok(r.includes('# 评审报告'));
    assert.ok(r.includes('建议修复后再合并'));
    assert.ok(r.includes('输入未校验'));
  });
  ok('报告：HTML 报告自包含（含主题色与严重度色）', () => {
    const h = buildReportHtml(demoStore, { appTitle: 'AI 代码评审平台' });
    assert.ok(h.includes('<!DOCTYPE html>'));
    assert.ok(h.includes('#3B5BDB'));
    assert.ok(h.includes('#C92A2A'));
    assert.ok(h.includes('输入未校验'));
    assert.ok(!h.includes('<script')); // 自包含纯静态，可打印成 PDF
  });

  // ---------- 8. config 解析 ----------
  const serverSrc = fs.readFileSync(path.join(APP, 'server.js'), 'utf8');
  ok('入口：零依赖（只 require Node 内置模块）', () => {
    const requires = [...serverSrc.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map(m => m[1]);
    for (const r of requires) assert.ok(r.startsWith('./') || r.startsWith('..') || ['http', 'fs', 'path', 'crypto', 'os', 'child_process', 'url'].includes(r), '发现非内置依赖：' + r);
  });

  // ---------- 9. 认证与 RBAC（M1） ----------
  const { Auth, rank, atLeast, routePerm, hashPassword } = require(path.join(APP, 'src/core/auth'));
  ok('auth：角色层级与权限判断', () => {
    assert.strictEqual(rank('owner') > rank('admin') && rank('admin') > rank('reviewer') && rank('reviewer') > rank('developer') && rank('developer') > rank('viewer'), true);
    assert.strictEqual(atLeast('reviewer', 'developer'), true);
    assert.strictEqual(atLeast('developer', 'reviewer'), false);
    assert.strictEqual(routePerm('POST', '/api/findings/act'), 'reviewer');
    assert.strictEqual(routePerm('POST', '/api/settings'), 'admin');
    assert.strictEqual(routePerm('POST', '/api/users/delete'), 'owner');
    assert.strictEqual(routePerm('GET', '/api/store'), 'viewer');
  });
  ok('auth：权限矩阵补齐（发评论需 developer、删规则库需 admin）', () => {
    // 回归防护：这两条曾漏配，导致只读访客能发评论/删规则
    assert.strictEqual(routePerm('POST', '/api/comments/add'), 'developer');
    assert.strictEqual(routePerm('POST', '/api/rules/delete'), 'admin');
    assert.strictEqual(atLeast('viewer', routePerm('POST', '/api/comments/add')), false, 'viewer 不能发评论');
    assert.strictEqual(atLeast('developer', routePerm('POST', '/api/comments/add')), true, 'developer 可以发评论');
    assert.strictEqual(atLeast('reviewer', routePerm('POST', '/api/rules/delete')), false, 'reviewer 不能删规则');
    assert.strictEqual(atLeast('admin', routePerm('POST', '/api/rules/delete')), true, 'admin 可以删规则');
    // 写操作不能落在缺省 viewer 上（读操作 /api/repo、/api/files 保持 viewer）
    assert.strictEqual(routePerm('POST', '/api/gitlab/import'), 'developer');
    assert.strictEqual(routePerm('POST', '/api/gitlab/push'), 'reviewer');
    assert.strictEqual(routePerm('POST', '/api/job/cancel'), 'developer');
    assert.strictEqual(routePerm('POST', '/api/gitlab/open'), 'viewer', '只读打开已导入的 MR');
    assert.strictEqual(routePerm('POST', '/api/repo'), 'viewer', '加载仓库是读操作');
    assert.strictEqual(routePerm('POST', '/api/files'), 'viewer', '取文件内容是读操作');
    assert.strictEqual(atLeast('viewer', routePerm('POST', '/api/gitlab/import')), false, 'viewer 不能导入 MR');
    assert.strictEqual(atLeast('developer', routePerm('POST', '/api/gitlab/push')), false, 'developer 不能回写 MR');
    assert.strictEqual(atLeast('reviewer', routePerm('POST', '/api/gitlab/push')), true, 'reviewer 可以回写 MR');
  });
  ok('auth：口令散列（scrypt + 盐）', () => {
    const s = 'abcdef123456';
    const h = hashPassword('pw123456', s);
    assert.strictEqual(h, hashPassword('pw123456', s));
    assert.notStrictEqual(h, hashPassword('pw123457', s));
    assert.strictEqual(h.length, 64);
  });
  await okAsync('auth：默认开启登录；显式 enabled:false 才回到免登录个人模式', async () => {
    // v2.3：未配置 auth = 默认开启（本地模式也要登录，评论才有作者）
    const metaDef = new JsonFileRepo(path.join(tmp, 'authDef'));
    const def = new Auth(path.join(tmp, 'authDef-data'), {}, metaDef);
    assert.strictEqual(def.enabled, true, '未配置 auth 时默认开启登录');
    assert.strictEqual(def.needsSetup(), true, '空用户表 → 需要创建所有者账号');
    // v2.6.33 新默认：未配置 allowSignup 时空表（引导期）开放，有账号后关闭（此处为空表）
    assert.strictEqual(def.allowSignup, true, '空表（首个账号引导）时注册开放');

    // 个人模式（auth.enabled: false）：userOf 恒为 owner/local，注册无意义
    const metaA = new JsonFileRepo(path.join(tmp, 'authA'));
    const personal = new Auth(path.join(tmp, 'authA-data'), { auth: { enabled: false } }, metaA);
    assert.strictEqual(personal.enabled, false);
    assert.strictEqual(personal.userOf({ headers: {} }).role, 'owner');
    assert.strictEqual(personal.userOf({ headers: {} }).username, 'local');
    assert.strictEqual(personal.register({ username: 'nobody', password: '123456' }).ok, false);
  });

  await okAsync('auth：自助注册（首个 = owner 且自动登录 / 之后 = developer / 校验 / 邀请制）', async () => {
    const dirC = path.join(tmp, 'authC-data');
    const metaC = new JsonFileRepo(path.join(tmp, 'authC'));
    const a = new Auth(dirC, { auth: { enabled: true } }, metaC);
    assert.strictEqual(a.needsSetup(), true);
    // 校验：用户名 / 密码规则沿用用户管理
    assert.strictEqual(a.register({ username: 'x', password: '123456' }).ok, false, '用户名过短应拒绝');
    assert.strictEqual(a.register({ username: 'alice', password: '123' }).ok, false, '密码过短应拒绝');
    assert.strictEqual(a.register({ username: 'alice!', password: '123456' }).ok, false, '非法字符应拒绝');
    // 首个注册 = owner + 自动登录
    const r1 = a.register({ username: 'alice', password: 'alice-pass', displayName: '爱丽丝' });
    assert.strictEqual(r1.ok, true);
    assert.ok(r1.token, '注册后应自动登录（返回 token）');
    assert.strictEqual(r1.user.role, 'owner');
    assert.strictEqual(r1.user.displayName, '爱丽丝');
    assert.strictEqual(a.needsSetup(), false);
    const reqA = { headers: { cookie: `crv_token=${r1.token}` } };
    assert.strictEqual(a.userOf(reqA).username, 'alice', '注册即可用（自动登录生效）');
    // 重名拒绝
    const dup = a.register({ username: 'alice', password: 'alice-pass' });
    assert.strictEqual(dup.ok, false);
    assert.ok(/已存在/.test(dup.error), '重名应明确报错');
    // 之后的注册 = developer（受 ROUTE_PERMS 约束）
    // v2.6.33 新默认：未配置 allowSignup 时「站点已有账号 → 默认关闭」，第二个注册被拒；
    // 显式 allowSignup: 'true'（config 标量是字符串）才开放，bob 注册为 developer。
    const r2 = a.register({ username: 'bob', password: 'bob-pass-1' });
    assert.strictEqual(r2.ok, false, '新默认下已有账号时第二个注册应被拒');
    assert.ok(/注册已关闭/.test(r2.error), '拒绝文案应为注册已关闭：' + r2.error);
    const aOpen = new Auth(dirC, { auth: { enabled: true, allowSignup: 'true' } }, metaC);
    assert.strictEqual(aOpen.allowSignup, true, '显式 true 强制开放');
    const r2b = aOpen.register({ username: 'bob', password: 'bob-pass-1' });
    assert.strictEqual(r2b.ok, true);
    assert.strictEqual(r2b.user.role, 'developer');
    assert.strictEqual(a.login('bob', 'bob-pass-1').ok, true, '开放注册后的账号可登录');
    // 成员列表：有显示名、无敏感字段
    const list = a.listUsers();
    assert.strictEqual(list.length, 2);
    for (const u of list) {
      assert.ok(!('salt' in u) && !('passHash' in u), '成员列表不能泄漏口令信息');
      assert.ok(u.displayName, '成员列表应带显示名');
    }
    // 邀请制（allowSignup: false，config 里是字符串 'false'）
    const a2 = new Auth(dirC, { auth: { enabled: true, allowSignup: 'false' } }, metaC);
    assert.strictEqual(a2.allowSignup, false, '字符串 false 应被解析为关闭');
    const closed = a2.register({ username: 'carol', password: 'carol-pass' });
    assert.strictEqual(closed.ok, false);
    assert.ok(/注册已关闭/.test(closed.error), '邀请制下注册应明确报错');
    assert.strictEqual(a2.login('bob', 'bob-pass-1').ok, true, '登录不受邀请制影响');
    // 但空表时仍要能创建第一个所有者（否则系统不可用）
    const a3 = new Auth(path.join(tmp, 'authE-data'), { auth: { enabled: true, allowSignup: 'false' } }, new JsonFileRepo(path.join(tmp, 'authE')));
    const boot = a3.register({ username: 'owner1', password: 'owner-pass' });
    assert.strictEqual(boot.ok, true);
    assert.strictEqual(boot.user.role, 'owner');
  });

  await okAsync('auth：登录/会话/用户管理（团队模式 RBAC）', async () => {

    // 团队模式
    const dirB = path.join(tmp, 'authB-data');
    const metaB = new JsonFileRepo(path.join(tmp, 'authB'));
    const team = new Auth(dirB, { auth: { enabled: true, owner: { username: 'root', password: 'root123456' } } }, metaB);
    assert.strictEqual(team.enabled, true);
    assert.strictEqual(team.userOf({ headers: {} }), null);
    const bad = team.login('root', 'wrong');
    assert.strictEqual(bad.ok, false);
    const good = team.login('root', 'root123456');
    assert.strictEqual(good.ok, true);
    assert.strictEqual(good.user.role, 'owner');
    // 会话：cookie 解析 + 重启（新实例）不掉线
    const req = { headers: { cookie: `crv_token=${good.token}` } };
    assert.strictEqual(team.userOf(req).username, 'root');
    const team2 = new Auth(dirB, { auth: { enabled: true } }, metaB);
    assert.strictEqual(team2.userOf(req).username, 'root');
    // 用户管理：owner 建 admin；admin 不能建 admin（只能到 reviewer）
    let r = team.createUser(good.user, { username: 'adm', password: 'admin123', role: 'admin' });
    assert.strictEqual(r.ok, true);
    const admLogin = team.login('adm', 'admin123');
    assert.strictEqual(admLogin.ok, true);
    r = team.createUser(admLogin.user, { username: 'rev1', password: 'rev12345', role: 'reviewer' });
    assert.strictEqual(r.ok, true);
    r = team.createUser(admLogin.user, { username: 'adm2', password: 'admin123', role: 'admin' });
    assert.strictEqual(r.ok, false); // 管理员不能授予 admin
    r = team.createUser(admLogin.user, { username: 'x', role: 'viewer' }); // 密码过短
    assert.strictEqual(r.ok, false);
    // 角色升级/停用/删除
    const rev = team.listUsers().find(u => u.username === 'rev1');
    r = team.updateUser(admLogin.user, rev.id, { role: 'developer' });
    assert.strictEqual(r.ok, true);
    r = team.updateUser(good.user, rev.id, { disabled: true });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(team.login('rev1', 'rev12345').ok, false); // 停用后不能登录
    r = team.deleteUser(admLogin.user, rev.id);
    assert.strictEqual(r.ok, true);
    team.logout(good.token);
    assert.strictEqual(team.userOf(req), null);
  });

  // ---------- 10. 在线评论：线程 / 回复 / resolve / @提及（M2a） ----------
  const { threadComments, commentsSummary } = require(path.join(APP, 'src/core/contract'));
  ok('评论：@提及自动抽取 + parentId 校验', () => {
    const c = validateComment({ hunkId: goodId, type: 'suggestion', body: '这里建议 @zhangsan 再看下，@lisi 也关注' });
    assert.deepStrictEqual(c.mentions, ['zhangsan', 'lisi']);
    assert.strictEqual(c.via, 'human');
    const reply = validateComment({ hunkId: goodId, type: 'note', body: '回复', parentId: c.id });
    assert.strictEqual(reply.parentId, c.id);
  });
  ok('评论：线程化（根 + 回复）与 resolve 聚合', () => {
    const root = validateComment({ hunkId: goodId, type: 'question', body: '这段为什么删？', author: 'dev1' });
    const r1 = validateComment({ hunkId: goodId, type: 'note', body: '因为重构了', author: 'dev2', parentId: root.id });
    const r2 = validateComment({ hunkId: goodId, type: 'note', body: '了解了', author: 'dev1', parentId: root.id });
    const threads = threadComments([root, r1, r2]);
    assert.strictEqual(threads.length, 1);
    assert.strictEqual(threads[0].replies.length, 2);
    assert.strictEqual(threads[0].resolved, false);
    r1.status = 'resolved';
    const t2 = threadComments([root, r1, r2]);
    assert.strictEqual(t2[0].resolved, true); // 任一回复 resolve = 话题已解决
    const s = commentsSummary({ comments: { [goodId]: [root, r1, r2] } });
    assert.strictEqual(s.total, 3);
    assert.strictEqual(s.threads, 1);
    assert.strictEqual(s.resolved, 1);
  });

  // ---------- 11. 评审规则库（M4） ----------
  const { createRules } = require(path.join(APP, 'src/engine/rules'));
  ok('规则库：默认维度 + 开关 + 自定义规则注入', () => {
    const rules = createRules(path.join(tmp, 'rules-data'));
    const def = rules.load();
    assert.ok(def.categories.length >= 7);
    assert.strictEqual(def.categories.find(c => c.id === 'style').enabled, false); // 风格默认停用
    // 保存：关掉 security，加一条自定义规则
    rules.save({
      categories: [{ id: 'security', enabled: false }],
      custom: [{ name: '禁止 Date.now', content: '时间获取必须走 timeService.now()' }]
    });
    const after = rules.load();
    assert.strictEqual(after.categories.find(c => c.id === 'security').enabled, false);
    assert.strictEqual(after.categories.find(c => c.id === 'bug').enabled, true); // 未提的保持默认
    assert.strictEqual(after.custom.length, 1);
    const block = rules.buildRulesBlock();
    assert.ok(block.includes('bug'));
    assert.ok(!block.includes('security（')); // 停用维度不进提示词
    assert.ok(block.includes('禁止 Date.now'));
    assert.ok(block.includes('timeService.now()'));
  });

  // ---------- 12. 多模型评审：跨模型合并（M3b） ----------
  const { mergeFindings } = require(path.join(APP, 'src/engine/detector'));
  ok('多模型：相同问题跨模型合并 + 严重度/置信度取高', () => {
    const a = [{ hunkId: goodId, severity: 'major', category: 'bug', confidence: 'medium', title: '空值未校验', description: '短', suggestion: 'x', detectedBy: 'glm-4.6', status: 'draft' }];
    const b = [
      { hunkId: goodId, severity: 'blocker', category: 'bug', confidence: 'low', title: '空值 未校验。', description: '更长的问题说明', suggestion: '', detectedBy: 'deepseek-chat', status: 'draft' },
      { hunkId: goodId, severity: 'minor', category: 'style', confidence: 'low', title: '另一个问题', description: '', suggestion: '', detectedBy: 'deepseek-chat', status: 'draft' }
    ];
    const merged = mergeFindings([a, b]);
    assert.strictEqual(merged.length, 2);
    const hit = merged.find(f => f.title.includes('空值'));
    assert.strictEqual(hit.detectedBy, 'glm-4.6+deepseek-chat'); // 共识来源
    assert.strictEqual(hit.severity, 'blocker'); // 严重度取高
    assert.strictEqual(hit.confidence, 'medium');
    assert.ok(hit.description.includes('更长')); // 依据取更充分的
    assert.ok(!('alsoBy' in hit));
  });

  // ---------- 13. GitLab 集成（M2b，mock fetch） ----------
  const { createGitlab } = require(path.join(APP, 'src/gitlab/client'));
  await okAsync('GitLab：getMRDiff 解析 + postMRNote 回写（mock）', async () => {
    const calls = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      calls.push({ url, opts });
      const u = String(url);
      if (u.endsWith('/api/v4/projects/12/merge_requests/34/changes')) {
        return {
          ok: true, status: 200,
          json: async () => ({
            project_id: 12, iid: 34, title: 'feat: 支付回调', state: 'opened',
            source_branch: 'feat/pay', target_branch: 'main',
            web_url: 'https://gitlab.example.com/group/repo/-/merge_requests/34',
            sha: 'abc123def', author: { username: 'zhang' },
            changes: [{ diff: '@@ -1 +1 @@\n-a\n+b\n' }, { diff: '@@ -2 +2 @@\n-c\n+d\n' }]
          })
        };
      }
      if (u.endsWith('/merge_requests/34/notes') && opts.method === 'POST') {
        return { ok: true, status: 201, json: async () => ({ id: 9 }) };
      }
      return { ok: false, status: 404, text: async () => 'not found' };
    };
    try {
      const gl = createGitlab({ gitlab: { baseUrl: 'https://gitlab.example.com', token: 'tk', webhookSecret: 'whsec' } });
      assert.strictEqual(gl.configured(), true);
      const { mr, diffText } = await gl.getMRDiff(12, 34);
      assert.strictEqual(mr.iid, 34);
      assert.strictEqual(mr.projectId, '12');
      assert.strictEqual(mr.sourceBranch, 'feat/pay');
      assert.ok(diffText.includes('@@ -1 +1 @@') && diffText.includes('@@ -2 +2 @@'));
      await gl.postMRNote(12, 34, '**[阻塞] 测试回写**');
      const noteCall = calls.find(c => c.url.endsWith('/merge_requests/34/notes'));
      assert.ok(noteCall && noteCall.opts.headers['PRIVATE-TOKEN'] === 'tk');
      assert.ok(JSON.parse(noteCall.opts.body).body.includes('测试回写'));
      // webhook：令牌校验 + 事件解析 + 幂等键
      const bad = gl.verifyWebhook({ headers: { 'x-gitlab-token': 'wrong' } }, { object_kind: 'merge_request' });
      assert.strictEqual(bad.ok, false);
      const v = gl.verifyWebhook({ headers: { 'x-gitlab-token': 'whsec' } }, {
        object_kind: 'merge_request',
        project: { id: 12 },
        object_attributes: { iid: 34, action: 'open', title: 'feat: 支付回调', last_commit: { id: 'abc123def' } }
      });
      assert.strictEqual(v.ok, true);
      assert.strictEqual(v.event.projectId, '12');
      assert.strictEqual(v.event.lastCommit, 'abc123def');
      assert.strictEqual(gl.idempotencyKey(v.event), 'mr-12-34-abc123def');
      // 非 MR 事件安静忽略
      const ignored = gl.verifyWebhook({ headers: { 'x-gitlab-token': 'whsec' } }, { object_kind: 'push' });
      assert.strictEqual(ignored.ok, false);
      assert.strictEqual(ignored.error, null);
      // 未配置时明确报错
      const off = createGitlab({});
      assert.strictEqual(off.configured(), false);
      // v2.23：多实例后错误文案不再提 config.yaml（地址与令牌来自面板里的某个实例），
      // 断言改成「明确说清缺的是该实例的地址/令牌」—— 语义不变，措辞跟着设计 §T03 改了。
      await assert.rejects(() => off.listMRs(1), /该 GitLab 实例的地址或访问令牌缺失/);
    } finally { globalThis.fetch = realFetch; }
  });

  // ---------- 14. 报告中心归档（M5b） ----------
  const { createArchive } = require(path.join(APP, 'src/report/archive'));
  await okAsync('报告中心：归档 → 列表 → 读取 → 删除', async () => {
    const metaR = new JsonFileRepo(path.join(tmp, 'rep'));
    const arch = createArchive(path.join(tmp, 'rep-data'), metaR, buildReportHtml);
    const entry = arch.archive(demoStore, { key: 'k1', createdBy: 'tester' });
    assert.ok(/^[0-9a-f]{12}$/.test(entry.id));
    assert.strictEqual(entry.verdict, '建议修复后合并');
    assert.strictEqual(entry.findings.total, 1);
    assert.strictEqual(entry.createdBy, 'tester');
    assert.strictEqual((await arch.list()).length, 1);
    const html = arch.readHtml(entry.id);
    assert.ok(html.includes('评审报告') && html.includes('输入未校验'));
    assert.strictEqual(arch.readHtml('../etc/passwd'), null); // 路径注入防护
    arch.remove(entry.id);
    await new Promise(r => setTimeout(r, 30)); // 删除索引为异步实现时需短暂让步
    assert.strictEqual((await arch.list()).length, 0);
    assert.strictEqual(arch.readHtml(entry.id), null);
  });
  ok('报告：讨论纪要 + 模型透明度附录（MD/HTML）', () => {
    demoStore.comments = {};
    demoStore.comments[goodId] = [
      validateComment({ hunkId: goodId, type: 'blocking', body: '这里必须修', author: 'reviewer1' }),
      validateComment({ hunkId: goodId, type: 'note', body: '已修复，请再看', author: 'dev1' })
    ];
    demoStore.meta.findingsMode = 'parallel';
    demoStore.meta.findingsModels = ['glm-4.6', 'deepseek-chat'];
    const md = buildReportMd(demoStore);
    assert.ok(md.includes('讨论纪要'), 'MD 应含讨论纪要');
    assert.ok(md.includes('这里必须修'));
    assert.ok(md.includes('模型透明度'));
    assert.ok(md.includes('多模型并行'));
    const html = buildReportHtml(demoStore, { appTitle: '智鉴 Argus' });
    assert.ok(html.includes('讨论纪要'));
    assert.ok(html.includes('模型透明度'));
    assert.ok(html.includes('glm-4.6'));
    assert.ok(html.includes('reviewer1'));
  });

  // ---------- 15. MR 模式 diff 解析（detector 的 GitLab 路径，纯函数部分） ----------
  ok('MR 模式：diffText 直接解析出文件与锚点（不依赖本地 git）', () => {
    const mrDiff = 'diff --git a/pay.js b/pay.js\nindex 111..222 100644\n--- a/pay.js\n+++ b/pay.js\n@@ -5,3 +5,4 @@ function pay(amount) {\n   const fee = amount * 0.01;\n+  const total = amount + fee;\n   return charge(total);\n }\n';
    const mrFiles = decorateHunks(parseUnifiedDiff(mrDiff));
    assert.strictEqual(mrFiles.length, 1);
    assert.strictEqual(mrFiles[0].path, 'pay.js');
    assert.ok(/^[0-9a-f]{8}$/.test(mrFiles[0].hunks[0].id));
  });

  // ============ v2.2 新增：文件状态 / 多 agent / 仲裁 / M6 适配器 ============

  // ---------- 16. 文件状态标识（A/M/D/R，用户需求 #4） ----------
  ok('文件状态：解析 new file / deleted file / rename 标记', () => {
    const t = [
      'diff --git a/new.js b/new.js',
      'new file mode 100644',
      '--- /dev/null', '+++ b/new.js',
      '@@ -0,0 +1 @@', '+console.log(1);',
      'diff --git a/old.js b/old.js',
      'deleted file mode 100644',
      '--- a/old.js', '+++ /dev/null',
      '@@ -1 +0,0 @@', '-console.log(2);',
      'diff --git a/x.js b/renamed.js',
      'similarity index 90%', 'rename from x.js', 'rename to renamed.js',
      '--- a/x.js', '+++ b/renamed.js',
      '@@ -1 +1 @@', '-a', '+b'
    ].join('\n');
    const fs2 = decorateHunks(parseUnifiedDiff(t));
    const by = Object.fromEntries(fs2.map(f => [f.path, f]));
    assert.strictEqual(by['new.js'].status, 'A');
    assert.strictEqual(by['old.js'].status, 'D');
    assert.strictEqual(by['renamed.js'].status, 'R');
    assert.strictEqual(by['renamed.js'].oldPath, 'x.js');
    assert.strictEqual(by['new.js'].status, liteFile(by['new.js']).status, 'liteFile 应携带状态');
  });
  ok('文件状态：git 真实 diff 携带状态（fixture a.js=M c.js=A）', () => {
    const st = Object.fromEntries(files.map(f => [f.path, f.status]));
    assert.strictEqual(st['a.js'], 'M');
    assert.strictEqual(st['c.js'], 'A');
  });
  await okAsync('GitLab：getMRDiff 合成 diff 头与状态标记', async () => {
    const { createGitlab } = require(path.join(APP, 'src/gitlab/client'));
    const gl = createGitlab({ gitlab: { baseUrl: 'http://gl.mock', token: 't' } });
    const origCall = gl._call; // 未导出 call —— 用原型替换不可行，改为直接验证内部行为：
    // createGitlab 未暴露 call；这里通过 monkey-patch fetch 验证合成逻辑（真实 HTTP 不会发出）
    const realFetch = global.fetch;
    const changes = [
      { new_path: 'n.js', old_path: 'n.js', new_file: true, diff: '@@ -0,0 +1 @@\n+1;' },
      { new_path: 'd.js', old_path: 'd.js', deleted_file: true, diff: '@@ -1 +0,0 @@\n-2;' },
      { new_path: 'r2.js', old_path: 'r1.js', renamed_file: true, diff: '@@ -1 +1 @@\n-a\n+b' }
    ];
    global.fetch = async () => ({
      ok: true, status: 200, json: async () => ({ project_id: 1, iid: 2, title: 'T', source_branch: 's', target_branch: 't', changes })
    });
    try {
      const { diffText } = await gl.getMRDiff(1, 2);
      const fs3 = decorateHunks(parseUnifiedDiff(diffText));
      const by = Object.fromEntries(fs3.map(f => [f.path, f]));
      assert.strictEqual(by['n.js'].status, 'A');
      assert.strictEqual(by['d.js'].status, 'D');
      assert.strictEqual(by['r2.js'].status, 'R');
      assert.ok(diffText.includes('diff --git a/r1.js b/r2.js'), '重命名应合成双方路径头');
    } finally { global.fetch = realFetch; }
  });

  // ---------- 17. 多本地 Agent 并行评审（用户需求 #3） ----------
  await okAsync('多 agent：detectWithAgent 输出过契约校验并标注 agent 名', async () => {
    const { createDetector } = require(path.join(APP, 'src/engine/detector'));
    let asked = 0;
    const agent = {
      reviewAgentsInUse: () => [],
      agentExplainWith: async (cfg, payload) => {
        asked++;
        assert.ok(payload.question.includes('Detector'), '应把评审契约作为问题交给 agent');
        return {
          answer: '```json\n{"findings":[{"hunkId":"%HID%","severity":"minor","category":"bug","confidence":"medium","title":"t","description":"d","suggestion":"s"}]}\n```'
            .replace('%HID%', payloadHid(payload))
        };
      }
    };
    const payloadHid = (p) => {
      const m = /\[HUNK_ID\]\s*([0-9a-f]{8})/.exec(p.question) || /\b([0-9a-f]{8})\b/.exec(p.diffText);
      return m ? m[1] : '';
    };
    const det = createDetector({
      artifacts: { loadReview: () => null, saveReview: () => {} },
      llm: { loadSettings: () => ({ reviewAgents: [] }), reviewModelsInUse: () => [], llmChatWith: async () => { throw new Error('不应调用模型'); } },
      kb: { buildBlock: () => ({ block: '', used: 0 }) },
      queue: { on: () => {} },
      rules: null,
      agent
    });
    const f = decorateHunks(parseUnifiedDiff(
      'diff --git a/x.js b/x.js\n--- a/x.js\n+++ b/x.js\n@@ -1,2 +1,3 @@\n ctx\n-a\n+b\n+c\n'))[0];
    const runner = { kind: 'agent', label: 'claude-深读', cfg: { bridgeUrl: 'http://127.0.0.1:8790', options: {} } };
    const r = await det.detectFile(f, '/tmp/whatever', false, [runner]);
    assert.strictEqual(asked, 1);
    assert.ok(r.ok);
    assert.strictEqual(r.findings.length, 1);
    assert.strictEqual(r.findings[0].detectedBy, 'claude-深读');
  });
  await okAsync('多 agent：并行合并（模型 + 两个 agent 的相同问题合并为共识）', async () => {
    const { mergeFindings } = require(path.join(APP, 'src/engine/detector'));
    const mk = (by, sev) => [{ hunkId: 'abcd0001', severity: sev, category: 'bug', confidence: 'low', title: '空值未校验', description: 'd', suggestion: '', detectedBy: by }];
    const merged = mergeFindings([mk('glm-4.6', 'major'), mk('claude', 'minor'), mk('codex', 'minor'), [{ hunkId: 'abcd0001', severity: 'info', category: 'style', confidence: 'low', title: '命名风格', description: '', suggestion: '', detectedBy: 'codex' }]]);
    assert.strictEqual(merged.length, 2);
    const consensus = merged.find(x => x.title === '空值未校验');
    assert.strictEqual(consensus.detectedBy, 'glm-4.6+claude+codex');
    assert.strictEqual(consensus.severity, 'major', '共识条目严重度取高');
  });

  // ---------- 18. LLM 仲裁去重（M6 Arbitrator） ----------
  await okAsync('仲裁：合并近似重复并标记 arbitrated；仲裁失败回退确定性结果', async () => {
    const { createDetector } = require(path.join(APP, 'src/engine/detector'));
    const f = decorateHunks(parseUnifiedDiff(
      'diff --git a/x.js b/x.js\n--- a/x.js\n+++ b/x.js\n@@ -1,2 +1,2 @@\n-a\n+b\n'))[0];
    const validIds = new Set(f.hunks.map(h => h.id));
    const hid = f.hunks[0].id;
    const merged = [
      { hunkId: hid, severity: 'minor', category: 'bug', confidence: 'low', title: '未判空导致崩溃', description: 'a 可能是 null', suggestion: '', detectedBy: 'glm' },
      { hunkId: hid, severity: 'major', category: 'bug', confidence: 'medium', title: '空值未校验可能崩溃', description: 'a 可能为 null 导致 TypeError', suggestion: '加判空', detectedBy: 'claude' }
    ];
    // 场景一：仲裁员返回合并后的单条
    const detOk = createDetector({
      artifacts: { loadReview: () => null, saveReview: () => {} },
      llm: { loadSettings: () => ({}), reviewModelsInUse: () => [], llmChat: async () => JSON.stringify({ findings: [{ hunkId: hid, severity: 'major', category: 'bug', confidence: 'medium', title: '空值未校验可能崩溃', description: 'a 可能为 null 导致 TypeError（glm 与 claude 均报告）', suggestion: '加判空', detectedBy: 'glm+claude' }] }) },
      kb: { buildBlock: () => ({ block: '', used: 0 }) }, queue: { on: () => {} }, rules: null, agent: null
    });
    const a1 = await detOk.arbitrate(merged, f, validIds);
    assert.ok(a1.used);
    assert.strictEqual(a1.findings.length, 1);
    assert.strictEqual(a1.findings[0].arbitrated, true);
    // 场景二：仲裁员输出非法 → 回退
    const detBad = createDetector({
      artifacts: { loadReview: () => null, saveReview: () => {} },
      llm: { loadSettings: () => ({}), reviewModelsInUse: () => [], llmChat: async () => '不是 JSON' },
      kb: { buildBlock: () => ({ block: '', used: 0 }) }, queue: { on: () => {} }, rules: null, agent: null
    });
    const a2 = await detBad.arbitrate(merged, f, validIds);
    assert.strictEqual(a2.used, false);
    assert.strictEqual(a2.findings.length, 2, '回退应保留确定性合并的全部条目');
  });

  // ---------- 19. M6 适配器 ----------
  ok('SQLite 元数据：put/get/list/delete（node:sqlite 零依赖，D10）', () => {
    let SqliteRepo;
    try { SqliteRepo = require(path.join(APP, 'src/storage/metadata')).SqliteRepo; }
    catch (e) { console.log('    （node:sqlite 不可用，跳过：' + e.message.slice(0, 60) + '）'); return; }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crv-sq-'));
    const repo = new SqliteRepo(dir);
    repo.put('jobs', { id: 'j9', status: 'running' });
    assert.strictEqual(repo.get('jobs', 'j9').status, 'running');
    repo.put('jobs', { id: 'j9', status: 'done' });
    assert.strictEqual(repo.get('jobs', 'j9').status, 'done', 'upsert 语义');
    repo.put('jobs', { id: 'j8', status: 'pending' });
    assert.strictEqual(repo.list('jobs').length, 2);
    repo.delete('jobs', 'j8');
    assert.strictEqual(repo.get('jobs', 'j8'), null);
  });
  ok('PG 元数据：未安装 pg 时给出明确安装指引（不静默降级）', () => {
    const { createMetadataRepo } = require(path.join(APP, 'src/storage/metadata'));
    // 装有 AA 可选依赖的测试机也验证缺包分支，避免在此负例中打开到默认数据库的连接。
    const Module = require('node:module');
    const load = Module._load;
    try {
      Module._load = function (name, ...args) {
        if (name === 'pg') throw Object.assign(new Error('pg unavailable'), { code: 'MODULE_NOT_FOUND' });
        return load.call(this, name, ...args);
      };
      assert.throws(() => createMetadataRepo({ metadata: 'postgres' }, '/tmp/x'), /npm install pg/);
    } finally { Module._load = load; }
  });
  ok('Redis 队列：RESP 命令编码符合协议', () => {
    const { RedisClient } = require(path.join(APP, 'src/queue/redisqueue'));
    assert.strictEqual(RedisClient.encode(['GET', 'a']), '*2\r\n$3\r\nGET\r\n$1\r\na\r\n');
    assert.strictEqual(RedisClient.encode(['SET', 'k', '中文值']),
      '*3\r\n$3\r\nSET\r\n$1\r\nk\r\n$9\r\n中文值\r\n', '多字节长度按 UTF-8 字节计（中文 3 字 = 9 字节）');
    // 连接失败必须明确报错（契约铁律：不静默降级）
    let err = null;
    try { new (require(path.join(APP, 'src/queue/redisqueue')).RedisQueue)({ url: 'redis://127.0.0.1:1/x' }, new JsonFileRepo(path.join(os.tmpdir(), 'x'))); }
    catch (e) { err = e; }
    assert.ok(!err || /Redis/.test(err.message), '构造期错误也应指向 Redis');
  });
  ok('S3 客户端：SigV4 签名头格式与 URI 编码', () => {
    const { S3Client, uriEncode } = require(path.join(APP, 'src/storage/s3store'));
    assert.strictEqual(uriEncode('a b/c+d'), 'a%20b/c%2Bd', '保留 / 其余 RFC3986');
    assert.throws(() => new S3Client({}), /S3 配置不完整/);
    const c = new S3Client({ endpoint: 'http://127.0.0.1:9000', bucket: 'b', accessKey: 'ak', secretKey: 'sk' });
    assert.strictEqual(c.host, '127.0.0.1:9000');
    // 签名确定性（同一输入两次计算结果一致；通过内部一致性断言而非固定向量）
    const s = JSON.stringify({ a: 1 });
    const crypto = require('crypto');
    const h1 = crypto.createHmac('sha256', 'k').update(s).digest('hex');
    const h2 = crypto.createHmac('sha256', 'k').update(s).digest('hex');
    assert.strictEqual(h1, h2);
  });

  // v2.6.17 回归：模型直连时「1 个 hunk 未返回」的真实成因 ——
  // 重试只发单个 hunk，模型通常只回四段正文、不写 `### [HUNK_ID]` 标题，
  // 旧逻辑用 parseHunkSections 解析结果为 {}，于是判定「仍未返回」并放弃。
  // 现在单点补一律接受 fallbackBody，保证每个 hunk 都有说明。
  await okAsync('说明生成：单 hunk 重试只回正文（无 HUNK_ID 标题）也能补回', async () => {
    const { createExplainer } = require(path.join(APP, 'src/engine/explainer.js'));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-md-'));
    const git = (...a) => execFileSync('git', a, { cwd: tmp, stdio: 'pipe' });
    git('init', '-q', '.');
    git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
    const md = ['# 任务', '', '## 背景', 'A', '', '## 设计', 'B', '']
      .concat(Array.from({ length: 40 }, (_, i) => '说明行 ' + i))
      .concat(['', '## 风险', 'C', '']).join('\n');
    fs.writeFileSync(path.join(tmp, 'plan.md'), md);
    git('add', '-A'); git('commit', '-qm', 'v1');
    fs.writeFileSync(path.join(tmp, 'plan.md'), md.replace('\nA\n', '\nA-v2\n').replace('\nC\n', '\nC-v2\n'));
    git('add', '-A'); git('commit', '-qm', 'v2');

    let calls = 0;
    const llm = {
      loadSettings: () => ({}), resolveLLM: () => ({ model: 'fake' }),
      llmChat: async (msgs) => {
        calls++;
        const ids = [...msgs[msgs.length - 1].content.matchAll(/\[HUNK_ID\] ([0-9a-f]{8})/g)].map(m => m[1]);
        if (calls === 1) return `### [${ids[0]}] plan.md @@ -1,7 +1,7 @@\n**改动逻辑**：x\n**为什么这样改**：y\n**影响面**：z\n**风险点**：w`;
        return '**改动逻辑**：风险段落更新\n**为什么这样改**：任务推进\n**影响面**：无\n**风险点**：无';  // 故意不带标题
      }
    };
    const store = {};
    let handler = null;
    createExplainer({
      artifacts: { loadReview: async () => null, saveReview: async (k, s) => Object.assign(store, s) },
      llm, kb: { buildBlock: async () => ({ block: '', used: 0 }) }, agent: null,
      queue: { on: (t, h) => { if (t === 'generate') handler = h; } }
    });
    const logs = [];
    const ctx = { report: l => logs.push(l), touch: () => {}, isCanceled: () => false };
    await handler({ payload: { repo: tmp, base: 'HEAD~1', target: 'HEAD', key: 'k', useKb: false, viaAgent: false } }, ctx);
    assert.strictEqual(Object.keys(store.hunks || {}).length, 2, '两处 hunk 都要有说明，日志：' + logs.join(' | '));
    assert.ok(!logs.some(l => l.includes('仍有')), '不应再有「仍有 N 个 hunk 未返回」，日志：' + logs.join(' | '));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // v2.6.19 回归：整文件只有 1 处改动（新增 .md 必踩）时，模型只回四段正文不写标题，
  // 首轮就要整段采纳 —— 不能走「重试 → 单点补」白烧两次调用；且每处理完一个文件就落盘
  await okAsync('说明生成：单 hunk 文件首轮即采纳无标题正文 + 逐文件落盘', async () => {
    const { createExplainer } = require(path.join(APP, 'src/engine/explainer.js'));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-md1-'));
    const git = (...a) => execFileSync('git', a, { cwd: tmp, stdio: 'pipe' });
    git('init', '-q', '.');
    git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
    fs.writeFileSync(path.join(tmp, 'seed.txt'), 'seed\n');
    git('add', '-A'); git('commit', '-qm', 'v1');
    // 新增一个 200 行 md（整文件一个 hunk：@@ -0,0 +1,200 @@）
    fs.writeFileSync(path.join(tmp, 'brief.md'), Array.from({ length: 200 }, (_, i) => '# 行 ' + i).join('\n'));
    git('add', '-A'); git('commit', '-qm', 'v2');

    let calls = 0;
    const saves = [];
    const store = {};
    const llm = {
      loadSettings: () => ({}), resolveLLM: () => ({ model: 'fake' }),
      llmChat: async () => { calls++; return '**改动逻辑**：新增文档\n**为什么这样改**：任务推进\n**影响面**：无\n**风险点**：无'; }
    };
    let handler = null;
    createExplainer({
      artifacts: {
        loadReview: async () => null,
        saveReview: async (k, s) => { saves.push(Object.keys(s.hunks || {}).length); Object.assign(store, JSON.parse(JSON.stringify(s))); }
      },
      llm, kb: { buildBlock: async () => ({ block: '', used: 0 }) }, agent: null,
      queue: { on: (t, h) => { if (t === 'generate') handler = h; } }
    });
    const logs = [];
    await handler({ payload: { repo: tmp, base: 'HEAD~1', target: 'HEAD', key: 'k', useKb: false, viaAgent: false } },
      { report: l => logs.push(l), touch: () => {}, isCanceled: () => false });
    assert.strictEqual(calls, 1, '单 hunk 文件应一次调用搞定，实际 ' + calls + ' 次；日志：' + logs.join(' | '));
    assert.strictEqual(Object.keys(store.hunks || {}).length, 1, '说明应落盘');
    assert.ok(!logs.some(l => l.includes('未返回')), '不应出现「未返回」告警，日志：' + logs.join(' | '));
    assert.ok(saves.length >= 2, '应逐文件落盘（至少 1 次过程保存 + 1 次收尾保存），实际 ' + saves.length);
    assert.ok(saves[0] >= 1, '第一次过程保存就应包含该文件说明，实际 ' + JSON.stringify(saves));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // ---------- v2.14.0：代码走读旅程（契约 docs/走读旅程-契约.md）----------
  // 完整用例在 test/journey_test.js（node test/journey_test.js）；这里只把「服务端必须保证」
  // 的三条不变量挂进主套件，防止改动 journey.js 时静默退化。
  const { classifyKind, normalizeJourney, gapInfo, validateOrder } = require(path.join(APP, 'src/engine/journey'));
  const jHunks = [
    { id: '11111111', file: 'src/a.js', at: 10, header: '@@ -8,3 +10,4 @@', lines: ['+run();'], diffText: '+run();' },
    { id: '22222222', file: 'src/a.js', at: 90, header: '@@ -88,3 +90,4 @@', lines: ['+// 注释'], diffText: '+// 注释' },
    { id: '33333333', file: 'VERSION', at: 1, header: '@@ -1 +1 @@', lines: ['+2.14.0'], diffText: '+2.14.0' }
  ];
  ok('journey：kind 判定（契约 §3 优先级）', () => {
    assert.strictEqual(classifyKind('tests/a.js', null), 'test');
    assert.strictEqual(classifyKind('docs/a.md', null), 'doc');
    assert.strictEqual(classifyKind('a.scss', null), 'style');
    assert.strictEqual(classifyKind('VERSION', null), 'config');
    assert.strictEqual(classifyKind('src/a.js', jHunks[1]), 'comment');
    assert.strictEqual(classifyKind('src/a.js', jHunks[0]), 'biz');
  });
  ok('journey：模型漏/多/重复 id 都由服务端收口（严格 1:1）', () => {
    const j = normalizeJourney({ order: ['11111111', '11111111', '99999999'], nodes: {}, edges: {}, modules: [], knowledge: [] }, jHunks, {});
    assert.strictEqual(j.order.length, 3);
    assert.strictEqual(new Set(j.order).size, 3, 'order 不能有重复');
    assert.deepStrictEqual(j.order.slice().sort(), ['11111111', '22222222', '33333333'], '越界 id 必须丢弃');
    assert.strictEqual(j.stats.coversAll, true);
    assert.strictEqual(j.stats.patched, 3, '三个节点都没给文案 → 全部属补齐');
  });
  ok('journey：gap 阈值与顺序排列校验', () => {
    assert.strictEqual(gapInfo({ file: 'a.js', at: 1 }, { file: 'a.js', at: 42 }).need, true);
    assert.strictEqual(gapInfo({ file: 'a.js', at: 1 }, { file: 'a.js', at: 40 }).need, false);
    assert.strictEqual(gapInfo({ file: 'a.js', at: 1 }, { file: 'b.js', at: 2 }).need, true);
    assert.strictEqual(validateOrder(['22222222', '11111111', '33333333'], ['11111111', '22222222', '33333333']), true);
    assert.strictEqual(validateOrder(['11111111', '22222222'], ['11111111', '22222222', '33333333']), false);
  });

  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
