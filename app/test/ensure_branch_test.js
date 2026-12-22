// app/test/ensure_branch_test.js —— MR 增量提交的前提：本地分支必须跟上远端
//
// 起因（2026-12-03 实测）：MR 推了新文件后，平台一直报「这些改动已经不存在了」。
// 根因：ensureLocalBranch(repo, 'feature/x') 见到「本地已有该分支」就 return true，从不快进。
// 于是 `git diff main...feature/x` 用的还是旧提交，新 hunkId 在本地 diff 里根本不存在。
//
// 断言口径：用户能观察到的 —— 推了新提交之后，用本地分支算出来的 diff 应该包含新文件。
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const APP = path.join(__dirname, '..');
const { ensureLocalBranch, fetchRepo } = require(path.join(APP, 'src/core/git'));

let pass = 0, fail = 0;
const ok = (name, fn) => {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
};
const okAsync = async (name, fn) => {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
};

const env = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd, ...a) => execFileSync('git', a, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }).toString();

console.log('== MR 增量：本地分支跟上远端 ==');

// 造一个「上游仓库 + 平台侧克隆」
const upstream = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-up-'));
git(upstream, 'init', '-q', '-b', 'main');
fs.writeFileSync(path.join(upstream, 'a.txt'), 'main\n');
git(upstream, 'add', '-A'); git(upstream, 'commit', '-qm', 'init');
git(upstream, 'checkout', '-qb', 'feature');
fs.writeFileSync(path.join(upstream, 'f1.go'), 'package x\n');
git(upstream, 'add', '-A'); git(upstream, 'commit', '-qm', 'f1');
git(upstream, 'checkout', '-q', 'main');

const local = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-local-'));
git(path.dirname(local), 'clone', '-q', upstream, local);
ensureLocalBranch(local, 'feature');

// 上游再推一个新文件（模拟 MR 的第二次提交）
git(upstream, 'checkout', '-q', 'feature');
fs.writeFileSync(path.join(upstream, 'f2.go'), 'package x\n\nfunc F2() {}\n');
git(upstream, 'add', '-A'); git(upstream, 'commit', '-qm', 'f2');
git(upstream, 'checkout', '-q', 'main');

(async () => {
await okAsync('D1 上游推了新提交后，平台侧本地分支能跟上（diff 里出现新文件）', async () => {
  await fetchRepo(local, () => {});
  ensureLocalBranch(local, 'feature');
  const d = git(local, 'diff', 'main...feature');
  assert.ok(/f2\.go/.test(d), '新文件 f2.go 没出现在 diff 里 —— 本地分支没跟上远端：\n' + d.slice(0, 200));
});

ok('D2 快进是安全的：本地分支没有领先/分叉时不会丢提交', () => {
  const before = git(local, 'rev-parse', 'feature').trim();
  ensureLocalBranch(local, 'feature');
  const after = git(local, 'rev-parse', 'feature').trim();
  assert.strictEqual(after, before, '重复调用不应改变本地分支指向');
});

ok('D3 本地分支有独占提交（分叉）时不强推远端覆盖，返回 true 且不丢本地提交', () => {
  fs.writeFileSync(path.join(local, 'local_only.go'), 'package x\n');
  git(local, 'checkout', '-q', 'feature');
  git(local, 'add', '-A'); git(local, 'commit', '-qm', 'local only');
  const mine = git(local, 'rev-parse', 'feature').trim();
  const r = ensureLocalBranch(local, 'feature');
  assert.strictEqual(r, true, '有本地提交时应返回 true（还能用）');
  const still = git(local, 'rev-parse', 'feature').trim();
  assert.strictEqual(still, mine, '本地独占提交被覆盖了（用户的工作不该被抹掉）');
});

await okAsync('D4 force：amend/force push 后 MR 缓存分支对齐远端（不再停在分叉的旧提交）', async () => {
  // 模拟 amend + force push：改写 feature 最新提交（与旧提交分叉）
  git(upstream, 'checkout', '-q', 'feature');
  fs.writeFileSync(path.join(upstream, 'f2.go'), 'package x\n\nfunc F2Amended() {}\n');
  git(upstream, 'add', '-A'); git(upstream, 'commit', '-q', '--amend', '-m', 'f2 amended');
  git(upstream, 'checkout', '-q', 'main');
  const remoteSha = git(upstream, 'rev-parse', 'feature').trim();
  await fetchRepo(local, () => {});
  ensureLocalBranch(local, 'feature');
  const before = git(local, 'rev-parse', 'feature').trim();
  assert.notStrictEqual(before, remoteSha, '普通模式应保留本地分叉提交（D3 口径）');
  ensureLocalBranch(local, 'feature', { force: true });
  const after = git(local, 'rev-parse', 'feature').trim();
  assert.strictEqual(after, remoteSha, 'force 后本地分支必须对齐 origin/feature');
  const d = git(local, 'diff', 'main...feature');
  assert.ok(/F2Amended/.test(d), 'diff 必须反映 amend 后的新提交：\n' + d.slice(0, 200));
});

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
})();
