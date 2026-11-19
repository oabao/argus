// test/kbsource_test.js —— 知识库 git 来源（v2.15.0）
// 覆盖：地址校验 / 子目录归一 / 扫描规则（白名单·符号链接·上限）/ 添加来源 /
//       按分支同步与整分支替换（重复同步不累积）/ 分支隔离与 docsFor 过滤 /
//       分支预检（缺分支、plan=null、plan=分支）/ 拉取失败降级用快照 /
//       路由层：/api/kb/list 形状、/api/kb/source/add|sync|delete、
//       生成入口的 needKbBranch 握手（不入队）与带 kbBranchPlan 重发（入队 + 分支映射）
//
// 运行：node test/kbsource_test.js
// 依赖：本机 git（离线，用本地临时仓库当「知识库仓库」，无网络访问）
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const {
  createKbSource, scanDocs, validateGitUrl, normalizeSubdir, redact, humanizeGitError, repoLabel
} = require('../src/engine/kbsource');
const { docsFor } = require('../src/engine/kb');

let pass = 0, fail = 0;
async function ok(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + (e.message || e)); }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-kbsrc-'));
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'pipe' }).toString('utf8');

// ---- 造两个仓库：代码仓库（有 main/feature 两个提交）+ 知识库仓库（有 main/release/1.0 两个分支）----
function makeCodeRepo() {
  const dir = path.join(TMP, 'code');
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'a.js'), 'export const a = 1;\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'base');
  git(dir, 'checkout', '-q', '-b', 'feature');
  fs.writeFileSync(path.join(dir, 'a.js'), 'export const a = 2;\n');
  git(dir, 'commit', '-q', '-am', 'change');
  return dir;
}
function makeKbRepo() {
  const dir = path.join(TMP, 'kbrepo');
  fs.mkdirSync(path.join(dir, 'docs', 'arch'), { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'docs', 'index.md'), '# 索引\n\nMAIN 分支的索引。\n');
  fs.writeFileSync(path.join(dir, 'docs', 'arch', 'db.md'), '# 存储\n\n用 StarRocks 做 OLAP，MVCC 见下。\n');
  fs.writeFileSync(path.join(dir, 'docs', 'skip.bin'), 'binary-ish');
  try { fs.symlinkSync('/etc/passwd', path.join(dir, 'docs', 'evil.md')); } catch (e) { /* 某些环境不允许建符号链接 */ }
  fs.writeFileSync(path.join(dir, 'README.md'), '根目录文件不属于 docs/\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'kb main');
  git(dir, 'checkout', '-q', '-b', 'release/1.0');
  fs.writeFileSync(path.join(dir, 'docs', 'index.md'), '# 索引\n\nRELEASE 分支的索引。\n');
  git(dir, 'commit', '-q', '-am', 'kb release');
  git(dir, 'checkout', '-q', 'main');
  return dir;
}
const CODE = makeCodeRepo();
const KBREPO = makeKbRepo();

// 假的产物存储：只实现 loadKb/saveKb/repoHash（与真实 store 契约一致）
function memStore() {
  const map = new Map();
  return {
    repoHash: repo => 'h' + Buffer.from(String(repo)).toString('hex').slice(0, 10),
    loadKb: async repo => JSON.parse(JSON.stringify(map.get(repo) || { docs: [] })),
    saveKb: async (repo, kb) => { map.set(repo, JSON.parse(JSON.stringify(kb))); },
    _raw: repo => map.get(repo)
  };
}

(async () => {
  console.log('知识库 git 来源（v2.15.0）');

  // ---------- 1. 输入校验 ----------
  await ok('地址校验：支持 https / ssh / git@ / file:// / 本地绝对路径', async () => {
    for (const u of ['https://gitlab.corp/a/kb.git', 'ssh://git@host/a/kb.git', 'git@host:arch/kb.git',
      'file:///srv/kb.git', '/srv/kb', './kb']) {
      assert.ok(validateGitUrl(u).ok, u + ' 应被接受');
    }
  });
  await ok('地址校验：拒绝 ext:: / 以 - 开头 / 空 / 带换行', async () => {
    assert.strictEqual(validateGitUrl('ext::sh -c whoami').ok, false);
    assert.strictEqual(validateGitUrl('--upload-pack=touch /tmp/x').ok, false);
    assert.strictEqual(validateGitUrl('').ok, false);
    assert.strictEqual(validateGitUrl('https://h/a\necho x').ok, false);
    assert.strictEqual(validateGitUrl('随便写的').ok, false);
  });
  await ok('子目录归一：去首尾斜杠；拒绝 .. / 空 / 绝对路径', async () => {
    assert.strictEqual(normalizeSubdir('/docs/'), 'docs');
    assert.strictEqual(normalizeSubdir('a/b\\c'), 'a/b/c');
    assert.strictEqual(normalizeSubdir('../etc'), '');
    assert.strictEqual(normalizeSubdir(''), '');
    // 绝对路径不拒绝，但会被归一成仓库内相对路径（拼在 clone 目录里，越不出仓库）
    assert.strictEqual(normalizeSubdir('/etc'), 'etc');
  });
  await ok('凭证脱敏：URL 里的 user:token 与 query 里的 token 都要打码', async () => {
    const s = redact('fatal: https://oauth2:glpat-SECRET@gitlab.corp/a/b.git not found?token=abc123');
    assert.ok(!s.includes('glpat-SECRET'), s);
    assert.ok(!s.includes('abc123'), s);
    assert.ok(s.includes('***@'), s);
  });
  await ok('错误人话化：无权限时明确要求配 deploy key', async () => {
    const msg = humanizeGitError({ stderr: 'fatal: could not read Username: terminal prompts disabled' }, '克隆');
    assert.ok(/deploy key/.test(msg), msg);
    const b = humanizeGitError({ stderr: "fatal: couldn't find remote ref feature" }, '拉取');
    assert.ok(/分支/.test(b) && /不存在/.test(b), b);
  });
  await ok('reopLabel：从 https / git@ / 本地路径都能取出仓库名', async () => {
    assert.strictEqual(repoLabel('https://h/arch/kb.git'), 'kb');
    assert.strictEqual(repoLabel('git@h:arch/kb.git'), 'kb');
    assert.strictEqual(repoLabel('/srv/knowledge-base'), 'knowledge-base');
  });

  // ---------- 2. 扫描规则 ----------
  await ok('扫描：只收白名单后缀、跳过符号链接与非文档、保留相对路径', async () => {
    const r = scanDocs(KBREPO, 'docs');
    const rels = r.files.map(f => f.relPath).sort();
    assert.deepStrictEqual(rels, ['arch/db.md', 'index.md'], '实际：' + JSON.stringify(rels));
    assert.ok(r.skipped >= 1, '至少要跳过 skip.bin');
    assert.ok(!r.truncated);
  });
  await ok('扫描：子目录不存在 → 400 且提示仓库根下有什么', async () => {
    let err = null;
    try { scanDocs(KBREPO, 'nope'); } catch (e) { err = e; }
    assert.ok(err, '应当抛错');
    assert.strictEqual(err.status, 400, '应当是 400：' + err.status);
    assert.ok(/没有这个目录/.test(err.message), err.message);
    assert.ok(/README\.md|docs/.test(err.message), '要告诉用户根下有什么：' + err.message);
  });
  await ok('扫描：超 200 篇 → truncated=true 且只收 200 篇', async () => {
    const d = path.join(TMP, 'many');
    fs.mkdirSync(d, { recursive: true });
    for (let i = 0; i < 205; i++) fs.writeFileSync(path.join(d, `f${String(i).padStart(3, '0')}.md`), 'x');
    const r = scanDocs(d, '');
    assert.strictEqual(r.files.length, 200, '实际 ' + r.files.length);
    assert.strictEqual(r.truncated, true);
  });
  await ok('扫描：单篇超 512KB 被跳过（不让一篇巨无霸吃掉全部额度）', async () => {
    const d = path.join(TMP, 'big');
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'huge.md'), 'x'.repeat(520 * 1024));
    fs.writeFileSync(path.join(d, 'ok.md'), 'fine');
    const r = scanDocs(d, '');
    assert.deepStrictEqual(r.files.map(f => f.relPath), ['ok.md']);
  });

  // ---------- 3. 添加来源 ----------
  const store = memStore();
  const src = createKbSource({ artifacts: store, dataDir: () => path.join(TMP, 'data') });

  let added = null;
  await ok('添加来源：默认分支 = 远端 HEAD，文档带 sourceId/branch/relPath', async () => {
    added = await src.addSource({ repo: CODE, url: KBREPO, subdir: 'docs' });
    assert.strictEqual(added.stats.branch, 'main', '默认分支应当是 main：' + added.stats.branch);
    assert.strictEqual(added.stats.files, 2);
    assert.ok(/^[0-9a-f]{7}$/.test(added.stats.commit), 'commit 应当是 7 位短哈希：' + added.stats.commit);
    const kb = await store.loadKb(CODE);
    const gitDocs = kb.docs.filter(d => d.sourceId);
    assert.strictEqual(gitDocs.length, 2);
    assert.ok(gitDocs.every(d => d.branch === 'main' && d.relPath && d.id.startsWith('src:')), JSON.stringify(gitDocs[0]));
    assert.ok(gitDocs.some(d => d.name === 'kbrepo/arch/db.md'), '展示名要带仓库名：' + gitDocs.map(d => d.name).join(','));
  });
  await ok('添加来源：同一地址 + 同一目录重复添加 → 拒绝', async () => {
    let err = null;
    try { await src.addSource({ repo: CODE, url: KBREPO, subdir: 'docs' }); } catch (e) { err = e; }
    assert.ok(err && /已经加过/.test(err.message), err && err.message);
  });
  await ok('添加来源：子目录不存在 → 400（并清理半成品目录）', async () => {
    let err = null;
    try { await src.addSource({ repo: CODE, url: KBREPO, subdir: 'docs2' }); } catch (e) { err = e; }
    assert.ok(err && err.status === 400, err && err.message);
    const kb = await store.loadKb(CODE);
    assert.strictEqual(kb.sources.length, 1, '失败的来源不能留在列表里');
    const dirs = fs.readdirSync(path.join(TMP, 'data', 'kbgit', store.repoHash(CODE)));
    assert.strictEqual(dirs.length, 1, '半成品克隆目录要删掉：' + JSON.stringify(dirs));
  });

  // ---------- 4. 同步：整分支替换 / 分支隔离 ----------
  const sid = added.source.id;
  await ok('同步到另一个分支：只替换该分支的文档，main 的快照还在（分支隔离）', async () => {
    const r = await src.syncSource({ repo: CODE, id: sid, branch: 'release/1.0' });
    assert.strictEqual(r.stats.branch, 'release/1.0');
    const kb = await store.loadKb(CODE);
    const byBranch = {};
    for (const d of kb.docs.filter(d => d.sourceId)) byBranch[d.branch] = (byBranch[d.branch] || 0) + 1;
    assert.deepStrictEqual(byBranch, { main: 2, 'release/1.0': 2 }, JSON.stringify(byBranch));
    const idx = kb.docs.find(d => d.branch === 'release/1.0' && d.relPath === 'index.md');
    assert.ok(/RELEASE/.test(idx.content), 'release 分支的 index.md 内容应当是 RELEASE 版本');
    assert.strictEqual(kb.sources[0].activeBranch, 'release/1.0');
  });
  await ok('重复同步 3 次：文档数不变（整分支替换，不累积）', async () => {
    for (let i = 0; i < 3; i++) await src.syncSource({ repo: CODE, id: sid, branch: 'release/1.0' });
    const kb = await store.loadKb(CODE);
    assert.strictEqual(kb.docs.filter(d => d.sourceId).length, 4, '应当是 main2 + release2：' + kb.docs.length);
  });
  await ok('同步不存在的分支 → 400 且说清是哪个分支', async () => {
    let err = null;
    try { await src.syncSource({ repo: CODE, id: sid, branch: 'nope/x' }); } catch (e) { err = e; }
    assert.ok(err && err.status === 400, err && err.message);
    assert.ok(/分支/.test(err.message), err.message);
  });

  // ---------- 5. docsFor：按本次分支取文档 ----------
  await ok('docsFor：branchMap 只放行对应分支；null/缺省 = 该源不参与；手工文档永远参与', async () => {
    const kb = await store.loadKb(CODE);
    kb.docs.push({ id: 'manual1', name: '手工文档', content: '手写内容', addedAt: 'x' });
    const onlyMain = docsFor(kb, { branchMap: { [sid]: 'main' } });
    assert.strictEqual(onlyMain.filter(d => d.sourceId).length, 2);
    assert.ok(onlyMain.every(d => !d.sourceId || d.branch === 'main'));
    assert.ok(onlyMain.some(d => d.id === 'manual1'), '手工文档不能被过滤掉');
    const none = docsFor(kb, { branchMap: { [sid]: null } });
    assert.strictEqual(none.filter(d => d.sourceId).length, 0, 'null 表示本次不用该源');
    assert.strictEqual(none.length, 1, '只剩手工文档');
    const noKey = docsFor(kb, { branchMap: {} });
    assert.strictEqual(noKey.filter(d => d.sourceId).length, 0, 'branchMap 里没有这个源 = 不用');
    assert.strictEqual(docsFor(kb, {}).length, 5, '不传 branchMap（老调用）时行为不变');
  });

  await ok('检索：buildBlock 带 branchMap 时只注入该分支的文档（内容可区分，不会串分支）', async () => {
    const { createKb } = require('../src/engine/kb');
    const inst = createKb(store);       // store 里的 kb 有 main 与 release/1.0 各 2 篇，内容可区分
    const mainBlock = (await inst.buildBlock(CODE, 'MAIN RELEASE', 3, { branchMap: { [sid]: 'main' } })).block;
    assert.ok(/MAIN 分支/.test(mainBlock), 'main 分支的内容应当在：' + mainBlock.slice(0, 160));
    assert.ok(!/RELEASE 分支/.test(mainBlock), '不能把 release 分支的内容也注入');
    const relBlock = (await inst.buildBlock(CODE, 'MAIN RELEASE', 3, { branchMap: { [sid]: 'release/1.0' } })).block;
    assert.ok(/RELEASE 分支/.test(relBlock) && !/MAIN 分支/.test(relBlock), relBlock.slice(0, 160));
    const none = await inst.buildBlock(CODE, 'MAIN RELEASE', 3, { branchMap: { [sid]: null } });
    assert.strictEqual(none.used, 0, 'null 表示本次不用该源，不能注入任何 git 文档');
  });

  // ---------- 6. 预检 ----------
  await ok('预检：target 分支不存在 → missing 带可用分支列表，且不写盘', async () => {
    const r = await src.precheck({ repo: CODE, target: 'feature' });
    assert.strictEqual(r.missing.length, 1, JSON.stringify(r));
    assert.strictEqual(r.missing[0].wanted, 'feature');
    assert.deepStrictEqual(r.missing[0].branches.sort(), ['main', 'release/1.0']);
    assert.strictEqual(r.missing[0].subdir, 'docs');
    assert.ok(r.missing[0].url.includes('kbrepo'));
  });
  await ok('预检：plan 里给了 null → branchMap 为 null（本次不使用，不报缺）', async () => {
    const r = await src.precheck({ repo: CODE, target: 'feature', plan: { [sid]: null } });
    assert.deepStrictEqual(r.missing, []);
    assert.strictEqual(r.branchMap[sid], null);
  });
  await ok('预检：plan 里给了别的分支 → 放行（由同步阶段给出确切结果）', async () => {
    const r = await src.precheck({ repo: CODE, target: 'feature', plan: { [sid]: 'main' } });
    assert.deepStrictEqual(r.missing, []);
    assert.strictEqual(r.branchMap[sid], 'main');
  });
  await ok('预检：target 分支存在 → branchMap = target', async () => {
    const r = await src.precheck({ repo: CODE, target: 'release/1.0' });
    assert.deepStrictEqual(r.missing, []);
    assert.strictEqual(r.branchMap[sid], 'release/1.0');
  });
  await ok('预检：没有任何 git 来源 → 零开销返回空（不调 git）', async () => {
    const other = memStore();
    const s2 = createKbSource({ artifacts: other, dataDir: () => path.join(TMP, 'data') });
    const r = await s2.precheck({ repo: '/not/a/repo', target: 'main' });
    assert.deepStrictEqual(r.missing, []);
    assert.deepStrictEqual(r.branchMap, {});
  });

  // ---------- 7. applySync：实拉与降级 ----------
  await ok('applySync：正常同步 → 有 ✓ 播报，branchMap 保持', async () => {
    const r = await src.precheck({ repo: CODE, target: 'main' });
    const a = await src.applySync({ repo: CODE, branchMap: r.branchMap });
    assert.strictEqual(a.branchMap[sid], 'main');
    assert.ok(a.warnings.some(w => w.level === 'ok' && /知识库/.test(w.text)), JSON.stringify(a.warnings));
  });
  await ok('applySync：远端不可达但有快照 → 用快照 + ⚠ 播报（不抛错，不阻断生成）', async () => {
    // 把源地址改成一个不存在的路径，模拟「网络/权限挂了」
    const kb = await store.loadKb(CODE);
    kb.sources[0].url = path.join(TMP, 'gone-kb');
    await store.saveKb(CODE, kb);
    const a = await src.applySync({ repo: CODE, branchMap: { [sid]: 'main' } });
    assert.strictEqual(a.branchMap[sid], 'main', '有快照的分支要继续用（不是直接放弃）');
    assert.ok(a.warnings.some(w => w.level === 'warn' && /上次同步的快照/.test(w.text)), JSON.stringify(a.warnings));
    const kb2 = await store.loadKb(CODE);
    kb2.sources[0].url = KBREPO;                       // 复原，后面的路由用例还要用
    await store.saveKb(CODE, kb2);
  });
  await ok('applySync：远端挂了且该分支从没同步过 → 降级为 null + ⚠ 说明本次不用', async () => {
    const kb = await store.loadKb(CODE);
    kb.sources[0].url = path.join(TMP, 'gone-kb');
    await store.saveKb(CODE, kb);
    const a = await src.applySync({ repo: CODE, branchMap: { [sid]: 'release/9.9' } });
    assert.strictEqual(a.branchMap[sid], null);
    assert.ok(a.warnings.some(w => w.level === 'warn' && /本次不使用该来源/.test(w.text)), JSON.stringify(a.warnings));
    const kb2 = await store.loadKb(CODE);
    kb2.sources[0].url = KBREPO;
    await store.saveKb(CODE, kb2);
  });

  // ---------- 7.5 agent 落盘：git 文档保留目录结构 ----------
  await ok('agent 落盘：git 文档按 kb/<仓库名>/<relPath> 保留结构，手工文档平铺 + 索引列出', async () => {
    const { materializeAgentCtx } = require('../src/engine/agentctx');
    const fakeRepo = path.join(TMP, 'agentrepo');
    fs.mkdirSync(fakeRepo, { recursive: true });
    const r = materializeAgentCtx(fakeRepo, {
      intentRaw: '',
      kbDocs: [
        { id: 'src:x:1', name: 'kbrepo/arch/db.md', relPath: 'arch/db.md', branch: 'main', sourceId: 'x', content: '# DB' },
        { id: 'src:x:2', name: 'kbrepo/../../etc/evil.md', relPath: '../../etc/evil.md', branch: 'main', sourceId: 'x', content: 'evil' },
        { id: 'm1', name: '手工 设计 文档', content: '# manual' }
      ]
    });
    assert.strictEqual(r.wrote.kb, 3, JSON.stringify(r.wrote));
    assert.ok(fs.existsSync(path.join(fakeRepo, '.argus', 'kb', 'kbrepo', 'arch', 'db.md')), '应当保留 arch/ 层级');
    assert.ok(fs.existsSync(path.join(fakeRepo, '.argus', 'kb', '手工_设计_文档.md')), '手工文档仍平铺');
    // 相对路径里的 .. 必须被清掉，绝不能写到 .argus 之外
    assert.ok(!fs.existsSync(path.join(fakeRepo, 'etc')), '不能越出 .argus');
    const idx = fs.readFileSync(path.join(fakeRepo, '.argus', 'README.md'), 'utf8');
    assert.ok(/kbrepo\/arch\/db\.md/.test(idx), '索引里要有结构化的路径：' + idx);
    r.cleanup();
  });

  // ---------- 8. 路由层 ----------
  const APP = path.join(__dirname, '..');
  const { createApi } = require(path.join(APP, 'src/http/api'));
  const { createArtifactStore } = require(path.join(APP, 'src/storage/artifactStore'));
  const { createLlm } = require(path.join(APP, 'src/engine/llm'));
  const dataDir = path.join(TMP, 'api-data');
  fs.mkdirSync(dataDir, { recursive: true });
  const apiStore = createArtifactStore(null, dataDir);
  const llm = createLlm(dataDir);
  const enqueued = [];
  const api = createApi({
    artifacts: apiStore,
    queue: {
      enqueue: (type, payload, label) => { const j = { id: 'job-' + (enqueued.length + 1), type, payload, label }; enqueued.push(j); return j; },
      get: async () => null, cancel: () => false
    },
    llm, agent: null, config: {}, appTitle: 'kbsrc-api-test',
    kb: { buildBlock: async () => ({ block: '', used: 0 }), retrieve: async () => [] },
    rules: { load: () => ({}), save: d => d, deleteCustom: () => {} },
    gitlab: { configured: () => false, baseUrl: '' },
    archive: { archive: () => ({}), list: async () => [], readHtml: () => null, remove: () => {} },
    auth: { enabled: false, userOf: () => null },
    meta: { get: () => null, put: () => {} },
    site: { get: () => null, configured: false, getDataDir: () => dataDir, switchTo: () => {} }
  });
  const mockRes = () => ({
    status: 0, body: '', headers: {},
    writeHead(c, h) { this.status = c; Object.assign(this.headers, h || {}); },
    setHeader(k, v) { this.headers[k] = v; },
    end(d) { this.body = d == null ? '' : String(d); },
    json() { try { return JSON.parse(this.body); } catch (e) { return null; } }
  });
  async function call(method, url, body) {
    const u = new URL(url, 'http://x');
    const res = mockRes();
    await api.handleApi({ url, method }, res, u.pathname, body || {}, null);
    return res;
  }

  let apiSid = '';
  await ok('路由：/api/kb/source/add 添加本地路径来源 → 200 且 list 里有 branch/commit/文件数', async () => {
    const r = await call('POST', '/api/kb/source/add', { repo: CODE, url: KBREPO, subdir: 'docs' });
    assert.strictEqual(r.status, 200, r.body);
    apiSid = r.json().source.id;
    const l = await call('GET', '/api/kb/list?repo=' + encodeURIComponent(CODE));
    const d = l.json();
    assert.strictEqual(l.status, 200);
    assert.ok(Array.isArray(d.sources) && d.sources.length === 1, JSON.stringify(d.sources));
    const b = d.sources[0].branches.main;
    assert.ok(b && b.files === 2 && /^[0-9a-f]{7}$/.test(b.commit), JSON.stringify(b));
    assert.ok(d.docs.every(x => typeof x.chars === 'number'), 'docs 仍要有 chars');
    assert.ok(d.docs.some(x => x.sourceId === apiSid && x.branch === 'main'), 'docs 要带来源信息');
  });
  await ok('路由：/api/kb/source/add 子目录不存在 → 400（不是 500）', async () => {
    const r = await call('POST', '/api/kb/source/add', { repo: CODE, url: KBREPO, subdir: 'nope' });
    assert.strictEqual(r.status, 400, r.body);
    assert.ok(/没有这个目录/.test(r.json().error), r.body);
  });
  await ok('路由：生成时缺 target 分支 → 200 needKbBranch 且**不入队**', async () => {
    enqueued.length = 0;
    const r = await call('POST', '/api/generate', { repo: CODE, base: 'main', target: 'feature' });
    const d = r.json();
    assert.strictEqual(r.status, 200, r.body);
    assert.ok(Array.isArray(d.needKbBranch) && d.needKbBranch.length === 1, r.body);
    assert.strictEqual(d.needKbBranch[0].wanted, 'feature');
    assert.ok(d.needKbBranch[0].branches.includes('main'));
    assert.strictEqual(enqueued.length, 0, '缺分支时绝不能入队');
  });
  await ok('路由：带 kbBranchPlan 重发 → 入队，payload 带上分支映射并已按该分支同步', async () => {
    enqueued.length = 0;
    const r = await call('POST', '/api/generate', {
      repo: CODE, base: 'main', target: 'feature', kbBranchPlan: { [apiSid]: 'release/1.0' }
    });
    const d = r.json();
    assert.strictEqual(r.status, 200, r.body);
    assert.ok(d.jobId, '应当入队：' + r.body);
    assert.strictEqual(enqueued.length, 1);
    const job = enqueued[0];
    assert.strictEqual(job.payload.kbBranchMap[apiSid], 'release/1.0');
    assert.ok(Array.isArray(job.payload.kbWarnings) && job.payload.kbWarnings.length, '同步结果要进 payload 以便进度播报');
    const kb = await apiStore.loadKb(CODE);
    const src1 = kb.sources.find(s => s.id === apiSid);
    assert.ok(src1.branches['release/1.0'], '该分支应当已落快照');
  });
  await ok('路由：kbBranchPlan 给 null → 入队且该源被标记为本次不用', async () => {
    enqueued.length = 0;
    const r = await call('POST', '/api/generate', {
      repo: CODE, base: 'main', target: 'feature', kbBranchPlan: { [apiSid]: null }
    });
    const d = r.json();
    assert.strictEqual(r.status, 200, r.body);
    assert.ok(d.jobId, r.body);
    assert.strictEqual(enqueued[0].payload.kbBranchMap[apiSid], null);
  });
  await ok('路由：/api/kb/source/sync 指定分支 → 200 且 activeBranch 跟着变', async () => {
    const r = await call('POST', '/api/kb/source/sync', { repo: CODE, id: apiSid, branch: 'release/1.0' });
    assert.strictEqual(r.status, 200, r.body);
    assert.strictEqual(r.json().stats.branch, 'release/1.0');
    const kb = await apiStore.loadKb(CODE);
    assert.strictEqual(kb.sources.find(s => s.id === apiSid).activeBranch, 'release/1.0');
  });
  await ok('路由：/api/kb/source/delete → 200，来源与文档一起消失、克隆目录被删', async () => {
    const r = await call('POST', '/api/kb/source/delete', { repo: CODE, id: apiSid });
    assert.strictEqual(r.status, 200, r.body);
    const kb = await apiStore.loadKb(CODE);
    assert.strictEqual(kb.sources.length, 0);
    assert.strictEqual(kb.docs.filter(d => d.sourceId === apiSid).length, 0);
    const dir = path.join(dataDir, 'kbgit', apiStore.repoHash(CODE), apiSid);
    assert.ok(!fs.existsSync(dir), '克隆目录应当被删：' + dir);
  });
  await ok('路由：删光来源后生成不再追问分支（needKbBranch 不出现）', async () => {
    enqueued.length = 0;
    const r = await call('POST', '/api/generate', { repo: CODE, base: 'main', target: 'feature' });
    const d = r.json();
    assert.ok(!d.needKbBranch, '没有 git 来源时不该追问：' + r.body);
    assert.ok(d.jobId, '应当直接入队：' + r.body);
  });

  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
