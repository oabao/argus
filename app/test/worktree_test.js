// test/worktree_test.js —— v2.6.29 本地 agent 工作区对齐测试（零依赖，node test/worktree_test.js）
//
// 要证明的只有一件事：agent 读到的代码，就是「你要评审的那个提交」。
//   · 本地已在该提交且已跟踪文件干净 → 直接用工作区，不建任何临时目录（零副作用）
//   · 不一致 / 有未提交改动 → 建临时检出，agent 读它；用户工作区一个字节都不动
//   · 建不出来（引用不可用、不是仓库、只读仓库）→ 退回工作区，但必须把不一致说出来，不能静默
//   · 用完必须清理干净：临时目录消失 + `git worktree list` 不留登记
//   · 并发：同一个 key 的两个 job 共用目录时，先结束的不许把对方正在读的目录删掉
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const APP = path.join(__dirname, '..');
const {
  preflight, prepareAgentWorkspace, releaseAgentWorkspace, driftText, gc, WT_ROOT, _liveRefs
} = require(path.join(APP, 'src/core/worktree'));

let passed = 0, failed = 0;
async function ok(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
}

(async () => {
  console.log('== v2.6.29 本地 agent 工作区对齐测试 ==');

  // ---------- 0. 造一个真实仓库：main 干净、feature 改了 a.js 并新增 c.js ----------
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-wt-'));
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(repo, 'a.js'), 'function add(a, b) {\n  return a + b;\n}\n');
  git('add', '-A'); git('commit', '-qm', 'init');
  git('checkout', '-q', '-b', 'feature');
  fs.writeFileSync(path.join(repo, 'a.js'), 'function add(a, b) {\n  if (typeof a !== "number") throw new Error("bad a");\n  return a + b;\n}\n');
  fs.writeFileSync(path.join(repo, 'c.js'), 'module.exports = 1;\n');
  git('add', '-A'); git('commit', '-qm', 'feat');
  git('checkout', '-q', 'main');   // 本地停在 main —— 这正是问题场景：要评审 feature，但工作区是 main

  const mainSha = git('rev-parse', 'main');
  const featSha = git('rev-parse', 'feature');

  // ---------- 1. 预检：判定「agent 会不会读错代码」 ----------
  await ok('预检：本地在 main、目标 feature → 明确判定不一致', () => {
    const p = preflight(repo, 'feature');
    assert.strictEqual(p.ok, true);
    assert.strictEqual(p.same, false);
    assert.strictEqual(p.exact, false);
    assert.strictEqual(p.headBranch, 'main');
    assert.strictEqual(p.headCommit, mainSha);
    assert.strictEqual(p.targetCommit, featSha);
    assert.strictEqual(p.dirty, false);
  });
  await ok('预检：本地就在 main、目标 main → 判定一致且干净', () => {
    const p = preflight(repo, 'main');
    assert.strictEqual(p.exact, true);
    assert.strictEqual(p.same, true);
  });
  await ok('预检：未跟踪文件不算脏（否则带 node_modules 的仓库永远要全量检出）', () => {
    fs.mkdirSync(path.join(repo, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'node_modules', 'x.js'), '无关文件\n');
    fs.writeFileSync(path.join(repo, '.env'), 'SECRET=1\n');
    try {
      const p = preflight(repo, 'main');
      assert.strictEqual(p.dirty, false, '未跟踪文件不该判为脏');
      assert.strictEqual(p.exact, true, '未跟踪文件不该让 exact 失效');
    } finally {
      fs.rmSync(path.join(repo, 'node_modules'), { recursive: true, force: true });
      fs.rmSync(path.join(repo, '.env'), { force: true });
    }
  });
  await ok('预检：引用不存在 / 不是仓库 → ok=false 并给出原因（不抛异常）', () => {
    const bad = preflight(repo, 'no-such-branch');
    assert.strictEqual(bad.ok, false);
    assert.ok(/目标引用不可用/.test(bad.error), '原因应指向引用：' + bad.error);
    const notRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-notrepo-'));
    const nr = preflight(notRepo, 'HEAD');
    assert.strictEqual(nr.ok, false);
    assert.ok(/不是可用的 Git 仓库/.test(nr.error), nr.error);
    fs.rmSync(notRepo, { recursive: true, force: true });
  });
  await ok('说人话的差异描述：带分支名 + 短 sha + 未提交改动', () => {
    const t = driftText(preflight(repo, 'feature'), 'feature');
    assert.ok(t.includes('main@' + mainSha.slice(0, 8)), t);
    assert.ok(t.includes('feature@' + featSha.slice(0, 8)), t);
  });

  // ---------- 2. 不一致 → 建临时检出，agent 读到的是目标提交 ----------
  let ws1 = null;
  await ok('不一致：为 feature 建临时检出，且不动用户工作区', async () => {
    ws1 = await prepareAgentWorkspace({ repo, ref: 'feature', key: 'case-drift' });
    assert.strictEqual(ws1.mode, 'worktree', 'reason=' + ws1.reason + ' warning=' + ws1.warning);
    assert.strictEqual(ws1.reason, 'drifted');
    assert.strictEqual(ws1.warning, '', '建成功就不该有告警');
    assert.notStrictEqual(ws1.dir, repo);
    assert.ok(ws1.dir.startsWith(WT_ROOT), '临时检出应落在受控目录：' + ws1.dir);
    assert.ok(fs.existsSync(ws1.dir), '临时检出应存在');
    // 关键断言：agent 读到的确实是 feature 的代码
    const a = fs.readFileSync(path.join(ws1.dir, 'a.js'), 'utf8');
    assert.ok(a.includes('typeof a !== "number"'), '临时检出应是 feature 内容，实际：' + a.slice(0, 60));
    assert.ok(fs.existsSync(path.join(ws1.dir, 'c.js')), 'feature 新增的文件也应存在');
    // 用户工作区一个字节都没动
    assert.ok(!fs.readFileSync(path.join(repo, 'a.js'), 'utf8').includes('typeof a'), '用户工作区必须保持 main 内容');
    assert.strictEqual(git('rev-parse', 'HEAD'), mainSha, '用户仓库 HEAD 不能被切走');
  });
  await ok('临时检出可复用：同 key 再取一次不重复检出', async () => {
    const again = await prepareAgentWorkspace({ repo, ref: 'feature', key: 'case-drift' });
    assert.strictEqual(again.mode, 'worktree');
    assert.strictEqual(again.dir, ws1.dir, '同 key 应复用同一目录');
    // 这次拿到的是「第二份引用」，先释放它不能删目录
    await releaseAgentWorkspace(again);
    assert.strictEqual(fs.existsSync(ws1.dir), true, '还有 job 在读时不能删目录');
  });
  await ok('用完清理：临时目录消失 + worktree 登记不残留', async () => {
    await releaseAgentWorkspace(ws1);
    assert.strictEqual(fs.existsSync(ws1.dir), false, '临时目录应被删除：' + ws1.dir);
    const list = git('worktree', 'list');
    assert.strictEqual(list.split('\n').filter(Boolean).length, 1, 'worktree 列表应只剩主仓库：\n' + list);
    assert.strictEqual(_liveRefs.size, 0, '引用计数应归零：' + JSON.stringify([..._liveRefs]));
  });

  // ---------- 3. 已一致 → 直接用工作区，零副作用 ----------
  let ws2 = null;
  await ok('已一致：直接读工作区，不建临时目录', async () => {
    ws2 = await prepareAgentWorkspace({ repo, ref: 'main', key: 'case-exact' });
    assert.strictEqual(ws2.mode, 'workspace');
    assert.strictEqual(ws2.reason, 'already-exact');
    assert.strictEqual(ws2.dir, repo);
    assert.strictEqual(ws2.warning, '');
    assert.strictEqual(fs.existsSync(path.join(WT_ROOT, 'case-exact')), false, '一致时不应有任何临时目录');
  });
  await ok('已一致的释放是空操作（不能删用户仓库！）', async () => {
    await releaseAgentWorkspace(ws2);
    assert.ok(fs.existsSync(repo) && fs.existsSync(path.join(repo, 'a.js')), '释放 workspace 模式的 ws 必须什么都不做');
  });

  // ---------- 4. 工作区脏：仍按提交建检出（未提交改动不能混进评审） ----------
  await ok('工作区有未提交改动：agent 读的是干净的目标提交，不是半成品', async () => {
    const dirtyFile = path.join(repo, 'a.js');
    const clean = fs.readFileSync(dirtyFile, 'utf8');
    fs.writeFileSync(dirtyFile, clean + '// 本地临时改动，尚未提交\n');
    try {
      const p = preflight(repo, 'main');
      assert.strictEqual(p.dirty, true, '应识别出工作区脏');
      assert.strictEqual(p.exact, false, '脏工作区不能算 exact');
      const ws = await prepareAgentWorkspace({ repo, ref: 'main', key: 'case-dirty' });
      assert.strictEqual(ws.mode, 'worktree', '脏工作区应走临时检出，理由=' + ws.reason);
      const got = fs.readFileSync(path.join(ws.dir, 'a.js'), 'utf8');
      assert.ok(!got.includes('本地临时改动'), '临时检出不能带未提交改动：' + got.slice(-40));
      await releaseAgentWorkspace(ws);
      assert.strictEqual(fs.existsSync(ws.dir), false);
    } finally {
      fs.writeFileSync(dirtyFile, clean);
    }
  });

  // ---------- 5. 建不出来 → 退回工作区，但必须说出来 ----------
  await ok('引用不可用：退回工作区并给出明确告警（不静默）', async () => {
    const ws = await prepareAgentWorkspace({ repo, ref: 'no-such-branch', key: 'case-badref' });
    assert.strictEqual(ws.mode, 'workspace');
    assert.strictEqual(ws.dir, repo);
    assert.strictEqual(ws.reason, 'preflight-failed');
    assert.ok(/目标引用不可用/.test(ws.warning), '告警要说清为什么：' + ws.warning);
    await releaseAgentWorkspace(ws);
  });
  await ok('不是 Git 仓库：退回原目录并告警', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-nr-'));
    const ws = await prepareAgentWorkspace({ repo: tmp, ref: 'HEAD', key: 'case-nr' });
    assert.strictEqual(ws.mode, 'workspace');
    assert.strictEqual(ws.reason, 'preflight-failed');
    assert.ok(/不是可用的 Git 仓库/.test(ws.warning), ws.warning);
    await releaseAgentWorkspace(ws);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  await ok('worktree 建失败时降级到工作区，并把原因附在告警里', async () => {
    // 最贴近现实的失败：仓库只读（.git 不可写 → 建不了 worktree）。root 下 chmod 不生效，跳过。
    const gitDir = path.join(repo, '.git');
    const mode0 = fs.statSync(gitDir).mode;
    fs.chmodSync(gitDir, 0o555);
    let writable = true;
    try { fs.accessSync(gitDir, fs.constants.W_OK); } catch (e) { writable = false; }
    if (writable) {
      fs.chmodSync(gitDir, mode0);
      console.log('    （当前身份对只读目录仍可写，跳过降级路径）');
      return;
    }
    try {
      const ws = await prepareAgentWorkspace({ repo, ref: 'feature', key: 'case-ro' });
      assert.strictEqual(ws.mode, 'workspace', '建失败应退回工作区，reason=' + ws.reason);
      assert.strictEqual(ws.reason, 'worktree-failed');
      assert.strictEqual(ws.dir, repo);
      assert.ok(/没成功/.test(ws.warning) && /本地工作区/.test(ws.warning), '告警要说明降级去了哪里：' + ws.warning);
      await releaseAgentWorkspace(ws);
    } finally {
      fs.chmodSync(gitDir, mode0);
      try { git('worktree', 'prune'); } catch (e) { /* 忽略 */ }
    }
  });

  // ---------- 6. key 净化：不能让 key 把临时目录带出受控根目录 ----------
  await ok('key 净化：../ 之类的路径穿越被吃掉', async () => {
    const ws = await prepareAgentWorkspace({ repo, ref: 'feature', key: '../../evil' });
    if (ws.mode === 'worktree') {
      assert.ok(ws.dir.startsWith(WT_ROOT), '临时目录不得逃出 ' + WT_ROOT + '，实际 ' + ws.dir);
      assert.ok(!ws.dir.includes('..'), ws.dir);
      await releaseAgentWorkspace(ws);
    }
    assert.ok(ws.key.indexOf('/') < 0 && ws.key.indexOf('..') < 0, 'key 应被净化：' + ws.key);
  });

  // ---------- 7. 并发：同 key 两个 job 共用目录 ----------
  await ok('并发：两个 job 同 key，先结束的不许删掉对方正在读的目录', async () => {
    const a = await prepareAgentWorkspace({ repo, ref: 'feature', key: 'case-conc' });
    const b = await prepareAgentWorkspace({ repo, ref: 'feature', key: 'case-conc' });
    assert.strictEqual(a.dir, b.dir, '同 key 应共用同一个临时检出（省一次全量检出）');
    await releaseAgentWorkspace(a);                       // 说明任务先跑完
    assert.strictEqual(fs.existsSync(b.dir), true, '发现任务还在读，目录必须还在');
    assert.ok(fs.readFileSync(path.join(b.dir, 'a.js'), 'utf8').includes('typeof a'), '内容仍然可读');
    await releaseAgentWorkspace(b);                       // 发现任务跑完
    assert.strictEqual(fs.existsSync(b.dir), false, '最后一个引用释放后才删');
  });

  // ---------- 8. 残留清理：进程被杀留下的目录按 TTL 回收 ----------
  await ok('gc：超时残留的临时检出被回收，且摘掉 worktree 登记', async () => {
    const ws = await prepareAgentWorkspace({ repo, ref: 'feature', key: 'case-gc' });
    assert.strictEqual(ws.mode, 'worktree');
    assert.ok(fs.existsSync(ws.dir));
    await releaseAgentWorkspace(ws);                      // 先正常释放……
    const again = await prepareAgentWorkspace({ repo, ref: 'feature', key: 'case-gc' });  // 再造一个残留
    _liveRefs.clear();                                    // 模拟「进程被杀」：引用计数随进程一起没了
    assert.ok(fs.existsSync(again.dir));
    gc(0); // TTL=0 → 所有记账条目都算过期
    assert.strictEqual(fs.existsSync(again.dir), false, '过期残留应被删除：' + again.dir);
    const list = git('worktree', 'list');
    assert.strictEqual(list.split('\n').filter(Boolean).length, 1, '登记也要清掉：\n' + list);
  });
  await ok('gc：TTL 内不动，正在被 job 使用的更不动', async () => {
    const ws = await prepareAgentWorkspace({ repo, ref: 'feature', key: 'case-gc-live' });
    assert.strictEqual(ws.mode, 'worktree');
    gc(24 * 3600 * 1000);
    assert.strictEqual(fs.existsSync(ws.dir), true, 'TTL 内不该被回收');
    gc(0);
    assert.strictEqual(fs.existsSync(ws.dir), true, '还有 job 引用时，即使 TTL 过期也不能回收');
    await releaseAgentWorkspace(ws);
  });

  // ---------- 收尾 ----------
  fs.rmSync(repo, { recursive: true, force: true });

  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
