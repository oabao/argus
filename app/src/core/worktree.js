// core/worktree.js —— v2.6.29：让本地 agent 读到的代码，就是「你要评审的那个提交」
//
// 背景（这是一个真实的语义缺口）：
//   · 取 diff 一直是 ref 语义：`git diff base...target`，与工作区无关；
//   · 但本地 code agent 是用 cwd 读工作区（Read/Grep/`git log`），平台从不切分支。
//   于是「评审别人的分支」时 agent 看到的是本地检出那份代码，流程图里的 `文件:行` 甚至会和
//   抽屉（按 target ref 读）对不上。
//
// 解法分两层，都不动用户工作区（绝不在用户仓库里 checkout —— 会打断 IDE、还可能带出未提交改动）：
//   1) 工作区已经等于目标提交且「已跟踪文件没有改动」→ 直接用工作区，零成本、零副作用（最常见路径）；
//   2) 否则用 `git worktree add --detach` 检出目标提交到临时目录，agent 指向那里，用完删除；
//   3) worktree 建不出来（只读仓库 / 磁盘 / 权限 / 子模块）→ 退回工作区，并把「不一致」显式告知用户。
//
// 两个易踩的坑（已按此实现）：
//   · 引用计数：队列并发 2，「说明」和「发现」两个 job 会用同一个 key 拿到同一个目录，
//     谁先结束都不能把对方正在读的目录删掉 —— 靠 liveRefs 计数，最后一个才真删。
//   · 异步检出：`git worktree add` 大仓库要几秒到几十秒，必须异步，
//     否则同步执行期间整个 HTTP 服务（含 /api/job 进度轮询）全卡住。
'use strict';
const { checkJobLease } = require('../queue/execution');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, execFile } = require('child_process');

const WT_ROOT = path.join(os.tmpdir(), 'argus-worktrees');
const GIT_TIMEOUT = 120000;

// stderr 必须抓住而不是漏到父进程：git 的 "Preparing worktree" 之类提示会污染任务日志；
// 失败时 execFileSync 仍会把 stderr 拼进 e.message，告警文案照样有信息量。
const BASE_OPTS = {
  maxBuffer: 32 * 1024 * 1024, timeout: GIT_TIMEOUT, windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe']
};

function git(repo, args, opts) {
  return execFileSync('git', ['-C', repo, ...args], Object.assign({}, BASE_OPTS, opts || {})).toString('utf8');
}

// 慢操作（检出）用异步：不让一次 worktree add 把事件循环钉住
function gitAsync(repo, args, opts) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', repo, ...args], Object.assign({}, BASE_OPTS, opts || {}), (err, stdout) => {
      if (err) return reject(err);
      resolve(String(stdout));
    });
  });
}

function isRepo(repo) {
  if (!repo) return false;
  try { git(repo, ['rev-parse', '--is-inside-work-tree']); return true; } catch (e) { return false; }
}

function safeKey(key) {
  const s = String(key || '').replace(/[^0-9a-zA-Z_-]/g, '');
  return s || 'adhoc';
}

function shortSha(s) { return String(s || '').slice(0, 8); }

// 目标提交 vs 本地工作区：这是「agent 会不会读错代码」的唯一判据
function preflight(repo, ref) {
  if (!isRepo(repo)) return { ok: false, error: '不是可用的 Git 仓库' };
  let headCommit = '', headBranch = '', targetCommit = '';
  try {
    headCommit = git(repo, ['rev-parse', 'HEAD']).trim();
    headBranch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  } catch (e) {
    return { ok: false, error: '无法读取 HEAD：' + String(e.message).split('\n')[0] };
  }
  try {
    targetCommit = ref ? git(repo, ['rev-parse', String(ref) + '^{commit}']).trim() : headCommit;
  } catch (e) {
    return { ok: false, error: '目标引用不可用：' + ref };
  }
  // 只算「已跟踪文件」的改动：未跟踪文件（node_modules、.env、临时脚本）不影响 agent 读到的
  // 目标提交内容，却会让每个带 node_modules 的仓库永远判为不 exact、每次评审都全量检出。
  let dirty = false;
  try { dirty = git(repo, ['status', '--porcelain', '--untracked-files=no']).trim().length > 0; } catch (e) { dirty = false; }
  return {
    ok: true, headCommit, headBranch, targetCommit, dirty,
    same: headCommit === targetCommit,
    exact: headCommit === targetCommit && !dirty
  };
}

// 说人话的差异描述：给用户看的，不是给日志看的
function driftText(p, ref) {
  if (!p || !p.ok) return '无法确认本地代码与待评审分支是否一致：' + ((p && p.error) || '未知原因');
  if (p.exact) return '';
  const bits = [];
  if (!p.same) {
    bits.push('本地在 ' + p.headBranch + '@' + shortSha(p.headCommit) + '，目标是 ' + (ref || 'HEAD') + '@' + shortSha(p.targetCommit));
  }
  if (p.dirty) bits.push('工作区还有未提交改动');
  return bits.join('，');
}

function wtDir(key) { return path.join(WT_ROOT, safeKey(key)); }

// v2.6.33（加固 11）：子模块提示 —— 临时检出里若有未初始化的子模块
// （`git submodule status` 输出里行首为 '-' 的条目），agent 读不到子模块内容。
// 只提示、不阻断（不替用户初始化子模块：那会改仓库状态、还可能拉取失败）。
function submoduleHint(dir) {
  try {
    if (!fs.existsSync(path.join(dir, '.gitmodules'))) return '';
    const out = git(dir, ['submodule', 'status']);
    const uninit = String(out).split('\n').filter(l => l.startsWith('-'));
    if (uninit.length) return '该仓库含未初始化的子模块，agent 读不到子模块内容';
  } catch (e) { /* 查不到子模块状态就不提示 */ }
  return '';
}

// 引用计数：同一个目录可能同时被多个 job 使用（并发 2 时「说明」和「发现」同 key）
const liveRefs = new Map();
function retain(dir) { liveRefs.set(dir, (liveRefs.get(dir) || 0) + 1); }
function dropRef(dir) {
  const n = (liveRefs.get(dir) || 1) - 1;
  if (n > 0) { liveRefs.set(dir, n); return false; }   // 还有人在读
  liveRefs.delete(dir);
  return true;
}

// 记录 key → 仓库，便于清理时把 .git/worktrees 里的登记也 prune 掉
function indexFile() { return path.join(WT_ROOT, 'index.json'); }
function readIndex() {
  try { return JSON.parse(fs.readFileSync(indexFile(), 'utf8')); } catch (e) { return {}; }
}
function writeIndex(idx) {
  try {
    fs.mkdirSync(WT_ROOT, { recursive: true });
    fs.writeFileSync(indexFile(), JSON.stringify(idx, null, 2));
  } catch (e) { /* 索引写不了不影响主流程 */ }
}

// 清理残留（进程被杀、取消任务都可能留下）：按 mtime 超过 maxAgeMs 的删掉
// 注意用 Number.isFinite 而不是 `maxAgeMs || default`：gc(0) 表示「全清」，不能被当成「没传」
function gc(maxAgeMs) {
  const ttl = Number.isFinite(maxAgeMs) ? Math.max(0, maxAgeMs) : 24 * 3600 * 1000;
  const idx = readIndex();
  const now = Date.now();
  let changed = false;
  for (const key of Object.keys(idx)) {
    const it = idx[key] || {};
    if (now - Number(it.at || 0) < ttl) continue;
    // 正在被 job 使用的绝不回收
    if (liveRefs.has(wtDir(key))) continue;
    const dir = wtDir(key);
    try {
      if (it.repo && isRepo(it.repo)) git(it.repo, ['worktree', 'remove', '--force', dir]);
      else if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e2) { /* 忽略 */ }
      try { if (it.repo && isRepo(it.repo)) git(it.repo, ['worktree', 'prune']); } catch (e2) { /* 忽略 */ }
    }
    delete idx[key];
    changed = true;
  }
  if (changed) writeIndex(idx);
}

// 在临时目录检出目标提交；已存在且指向同一提交则复用
async function ensureWorktree(repo, commit, key) {
  const dir = wtDir(key);
  if (fs.existsSync(dir)) {
    try {
      if (git(dir, ['rev-parse', 'HEAD']).trim() === commit) return dir;   // 复用，省一次检出
    } catch (e) { /* 目录坏了，下面重建 */ }
    try { git(repo, ['worktree', 'remove', '--force', dir]); }
    catch (e) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e2) { /* 忽略 */ } }
    try { git(repo, ['worktree', 'prune']); } catch (e) { /* 忽略 */ }
  }
  fs.mkdirSync(WT_ROOT, { recursive: true });
  await gitAsync(repo, ['worktree', 'add', '--detach', '--force', dir, commit]);
  const head = git(dir, ['rev-parse', 'HEAD']).trim();
  if (head !== commit) throw new Error('临时检出指向的提交不对（' + shortSha(head) + ' ≠ ' + shortSha(commit) + '）');
  return dir;
}

// 主入口：返回 { dir, mode, preflight, warning, reason }
//   mode='workspace' 表示 agent 直接读用户工作区（要么本来就一致，要么建不出临时检出）
// 注意：拿到返回值就必须配对调用 releaseAgentWorkspace（放在 finally 里）
async function prepareAgentWorkspace(opts) {
  checkJobLease(true);
  const repo = opts && opts.repo;
  const ref = (opts && opts.ref) || 'HEAD';
  const key = opts && opts.key;
  const p = preflight(repo, ref);
  const base = { repo: repo ? path.resolve(repo) : '', key: safeKey(key), ref, preflight: p };
  if (!p.ok) {
    retain(repo || '');
    return Object.assign({}, base, { dir: repo || '', mode: 'workspace', warning: driftText(p, ref), reason: 'preflight-failed' });
  }
  if (p.exact) {
    retain(repo);
    return Object.assign({}, base, { dir: repo, mode: 'workspace', warning: '', reason: 'already-exact' });
  }
  try {
    gc();  // 顺手清掉上次残留（默认 24h TTL，不会碰正在跑的任务）
    const dir = await ensureWorktree(repo, p.targetCommit, key);
    const idx = readIndex();
    idx[safeKey(key)] = { repo: path.resolve(repo), at: Date.now() };
    writeIndex(idx);
    retain(dir);
    // 加固 11：检出后检查未初始化子模块，只在 warning 里提示（不阻断）
    return Object.assign({}, base, { dir, mode: 'worktree', warning: submoduleHint(dir), reason: 'drifted' });
  } catch (e) {
    retain(repo);
    return Object.assign({}, base, {
      dir: repo, mode: 'workspace',
      warning: driftText(p, ref) + '；本想为 ' + (ref || 'HEAD') + ' 建临时检出但没成功（' + String(e.message).split('\n')[0].slice(0, 120) + '），所以 agent 读的是本地工作区',
      reason: 'worktree-failed'
    });
  }
}

async function releaseAgentWorkspace(ws) {
  if (!ws || !ws.dir) return;
  if (!dropRef(ws.dir)) return;               // 还有别的 job 在读同一个目录
  if (ws.mode !== 'worktree') return;         // 工作区模式：什么都不做（绝不能删用户仓库）
  const repo = ws.repo || '';
  try { if (repo) await gitAsync(repo, ['worktree', 'remove', '--force', ws.dir]); } catch (e) { /* 下面兜底 */ }
  if (fs.existsSync(ws.dir)) {
    try { fs.rmSync(ws.dir, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }
  try { if (repo) git(repo, ['worktree', 'prune']); } catch (e) { /* 忽略 */ }
}

module.exports = {
  preflight, prepareAgentWorkspace, releaseAgentWorkspace, driftText, gc, WT_ROOT, submoduleHint,
  _liveRefs: liveRefs // 仅测试用于断言引用计数，不要在业务里读写
};
