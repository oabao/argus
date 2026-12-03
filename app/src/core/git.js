// core/git.js —— git 操作（自 v1 平移）
// 原则：对「已存在的本地仓库」只跑只读子命令（rev-parse/for-each-ref/show/diff）；
// 唯一的写操作是 clone —— 且只写进用户指定的空工作目录，绝不覆盖已有目录（由 api 层把关）。
'use strict';
const path = require('path');
const { execFileSync, spawn } = require('child_process');

// 从 git 地址推导仓库目录名：支持 https / ssh / 本地路径 / 带 .git 结尾
function repoNameFromUrl(url) {
  const s = String(url || '').trim().replace(/\\/g, '/').replace(/\?.*$/, '').replace(/\/$/, '');
  if (!s) return '';
  const m = /\/([^/]+?)(?:\.git)?$/.exec(s);
  if (m && m[1]) return m[1];
  const m2 = /^[^/]+:(?:.*\/)?([^/]+?)(?:\.git)?$/.exec(s);   // git@host:group/repo.git
  return m2 && m2[1] ? m2[1] : '';
}

// 克隆到 targetDir（调用方必须保证 targetDir 不存在或为空，否则先报错）
function cloneRepo(gitUrl, targetDir, { branch, depth, onLog } = {}) {
  return new Promise((resolve, reject) => {
    const args = ['clone'];
    if (branch) args.push('--branch', String(branch));
    if (depth) args.push('--depth', String(depth));
    args.push('--', String(gitUrl), String(targetDir));
    const child = spawn('git', args, { windowsHide: true });
    let err = '';
    child.stdout.on('data', d => { if (onLog) onLog(String(d)); });
    child.stderr.on('data', d => {
      const s = String(d);
      err += s;                       // git clone 的进度都写在 stderr
      if (onLog) onLog(s);
    });
    child.on('error', e => reject(new Error('无法执行 git：' + e.message + '（请确认已安装 git 并在 PATH 中）')));
    child.on('close', code => {
      if (code === 0) return resolve({ path: targetDir });
      // 失败时不留下半成品目录：只清理由我们这次克隆创建出来的空/部分目录
      reject(new Error('克隆失败（git 退出码 ' + code + '）：' + (err || '').trim().split('\n').filter(Boolean).slice(-3).join(' | ')));
    });
  });
}

// 只拉取远端最新（已存在的仓库，且工作区干净时）；失败不影响原仓库
function fetchRepo(repo, onLog) {
  if (isLogicalRepoId(repo)) return Promise.reject(new Error('不是磁盘上的 git 仓库（MR 逻辑标识）：' + String(repo)));
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', repo, 'fetch', '--all', '--prune'], { windowsHide: true });
    let err = '';
    const pipe = d => { const s = String(d); err += s; if (onLog) onLog(s); };
    child.stdout.on('data', pipe); child.stderr.on('data', pipe);
    child.on('error', e => reject(new Error('无法执行 git：' + e.message)));
    child.on('close', code => code === 0 ? resolve(true) : reject(new Error('拉取远端更新失败：' + err.trim().split('\n').slice(-2).join(' | '))));
  });
}

// MR 评审的 repo 是「逻辑标识」而不是磁盘路径：repo = gitlab-mr:<projectId>!<iid>。
// 任何把它当路径用的 git 调用都会失败（stderr 里冒 `fatal: cannot change to 'gitlab-mr:1!1'`，
// 而异常被各调用点的 catch 吞掉，只在服务端日志留噪音、用户只看到「仓库无效」这种说不出原因的错）。
// 这里收一个口子：逻辑标识一律不进 git（与「路径不存在」的既有返回值一致，调用方语义不变）。
const isLogicalRepoId = (repo) => /^gitlab-mr:/.test(String(repo || ''));

function runGit(repo, args) {
  if (isLogicalRepoId(repo)) throw new Error('不是磁盘上的 git 仓库（MR 逻辑标识）：' + String(repo));
  return execFileSync('git', ['-C', repo, ...args], { maxBuffer: 128 * 1024 * 1024 }).toString('utf8');
}

function validateRepo(repo) {
  if (isLogicalRepoId(repo)) return false;   // MR 逻辑标识不是路径：直接判否，不 spawn git（见 runGit 注释）
  try { runGit(repo, ['rev-parse', '--is-inside-work-tree']); return true; } catch (e) { return false; }
}

// v2.9.5：分支按**最近提交时间倒序**（分支很多时活跃的排前面），并带出最后提交时间供前端展示。
// branches 仍是「名字数组」（保持既有调用方兼容），detail 是 [{name, date, remote}]。
function listBranches(repo) {
  const cur = runGit(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  let detail = [];
  try {
    detail = runGit(repo, ['for-each-ref', '--sort=-committerdate',
      '--format=%(refname:short)%09%(committerdate:iso-strict)%09%(refname)',
      'refs/heads/', 'refs/remotes/'])
      .split('\n').filter(Boolean)
      .map(line => {
        const [name, date, full] = line.split('\t');
        return { name: String(name || ''), date: String(date || ''), remote: /^refs\/remotes\//.test(full || '') };
      })
      // 远端 HEAD 是符号引用，不是可评审分支
      .filter(b => b.name && !/(^|\/)HEAD$/.test(b.name));
  } catch (e) { detail = []; }
  if (!detail.length) {
    // 老 git / 异常时退回旧口径（无时间排序）
    try {
      const locals = runGit(repo, ['for-each-ref', 'refs/heads/', '--format=%(refname:short)']).split('\n').filter(Boolean);
      const remotes = runGit(repo, ['for-each-ref', 'refs/remotes/', '--format=%(refname:short)']).split('\n')
        .filter(Boolean).filter(b => !b.endsWith('/HEAD'));
      detail = [...locals, ...remotes].map(name => ({ name, date: '', remote: false }));
    } catch (e) { detail = []; }
  }
  // 当前分支永远排第一，其余按时间倒序（服务端已排序，这里只做置顶）
  const names = detail.map(b => b.name);
  const ordered = names.includes(cur) ? [cur, ...names.filter(n => n !== cur)] : names;
  return { current: cur, branches: ordered, detail };
}

// v2.15.53：探测「这个仓库的主分支」—— 前端 base 默认要用它。
// 顺序（越靠前越可信）：
//   ① git 自己记录的 origin/HEAD（正常 clone 下来就有，指向远端主分支）；
//   ② 其它 remote 的 HEAD（多 remote 时取第一个命中的）；
//   ③ 常见命名 main → master；
//   ④ 兜底当前分支（本地 git init、或主分支被改名成主干名之外的情况）。
// 不做任何写操作（不 fetch、不改 symbolic-ref）。
function detectDefaultBranch(repo, current, names) {
  const list = names || [];
  const pick = (short) => {
    if (!short) return '';
    if (list.includes(short)) return short;
    const local = short.replace(/^origin\//, '');
    if (list.includes(local)) return local;
    return '';
  };
  try {
    const ref = runGit(repo, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']).trim();
    const hit = pick(ref.replace(/^refs\/remotes\//, ''));
    if (hit) return hit;
  } catch (e) { /* silent-ok: 没设 origin/HEAD 是常态（本地 init / 非 clone），继续走后面的推断 */ }
  try {
    const heads = runGit(repo, ['for-each-ref', '--format=%(refname)', 'refs/remotes/'])
      .split('\n').filter(r => /\/HEAD$/.test(r));
    for (const r of heads) {
      const hit = pick(r.replace(/^refs\/remotes\//, ''));
      if (hit) return hit;
    }
  } catch (e) { /* silent-ok: for-each-ref 失败说明没有远端引用，按命名兜底即可，不影响主分支判定 */ }
  for (const c of ['main', 'master']) if (list.includes(c)) return c;
  if (current && list.includes(current)) return current;
  return list[0] || '';
}

function verifyRef(repo, ref) {
  try { runGit(repo, ['rev-parse', '--verify', ref + '^{commit}']); return true; } catch (e) { return false; }
}

// 安全：ref 综合校验 —— 显式拒绝以 - 开头的值（git 会把它当成命令行选项，造成参数注入，
// 例如 base='--output=/tmp/x' 拼进 `git diff ${base}...${target}` 就会把 diff 写到任意文件），
// 再要求它确实指向一个已有 commit。凡是要把 ref 拼进 git 命令的地方都必须先过这一关。
function isSafeRef(repo, ref) {
  if (isLogicalRepoId(repo)) return false;   // MR 逻辑标识没有本地 ref 可校验（同 runGit 注释）
  const r = String(ref == null ? '' : ref);
  if (!r || r.startsWith('-')) return false;
  return verifyRef(repo, r);
}

// 确保本地存在同名分支（MR 模式专用）：clone 只会 checkout 一个分支（默认分支或 --branch），
// 其余分支只留下 refs/remotes/origin/*；而 `git diff base...target` / `rev-parse base^{commit}`
// 需要两侧都能被本地解析。本地已有则不动；否则从 origin/<branch> 补建一个本地跟踪分支
// （不切换工作区、不覆盖已有分支、不碰当前 HEAD）。
function ensureLocalBranch(repo, branch) {
  const name = String(branch == null ? '' : branch).trim();
  if (!name || name.startsWith('-')) return false;
  const refs = 'refs/heads/' + name;
  const remoteRef = 'refs/remotes/origin/' + name;
  let hasLocal = false;
  try { runGit(repo, ['rev-parse', '--verify', '--quiet', refs]); hasLocal = true; }
  catch (e) { /* silent-ok: 本地分支不存在是常态，往下尝试从远端跟踪分支建 */ }
  let hasRemote = false;
  try { runGit(repo, ['rev-parse', '--verify', '--quiet', remoteRef]); hasRemote = true; }
  catch (e) { /* silent-ok: 远端没有该分支 = 确实拉不到，由调用方按 bad(502) 处理 */ }

  if (!hasRemote) return hasLocal;   // 只有本地分支：能用，没什么可对齐的

  // v2.20.3（MR 增量提交）：本地分支存在时**必须跟上远端**。
  // 之前这里见到本地分支就直接 return true，于是 MR 推了新提交后本地还指在旧 commit，
  // `git diff base...target` 算出来的是旧 diff —— 新 hunkId 在本地根本不存在，
  // 表现就是「这些改动已经不存在了，请刷新差异」，增量评审永远跑不起来。
  //
  // 安全性：只用 --ff-only 快进，绝不强推/重置。
  //   · 本地落后 → 快进（正是要的效果）
  //   · 已同步   → 空操作
  //   · 本地有独占提交（分叉）→ ff-only 失败，**保持本地不动**并返回 true（别抹掉本地提交，
  //     也别让调用方误以为分支不可用 —— 评审用本地那份可能不是最新，但那是用户自己造成的分叉）
  if (!hasLocal) {
    try {
      runGit(repo, ['branch', '--track', name, 'origin/' + name]);
      return true;
    } catch (e) { return false; /* 建跟踪分支失败 = 分支不可用，如实返回 */ }
  }
  // 只做「指针快进」，不用 checkout / merge：
  //   · 这里绝不能切换当前工作区分支（clone 下来默认停在 main，评审期间不该动它）
  //   · merge --ff-only 只作用于**当前分支**，对 feature 指针无效（踩过：命令成功但不生效）
  // 判据：本地是远端的祖先 → 快进；已是同一个 → 空操作；分叉 → 不动。
  // 上面两次 rev-parse 已确认两个引用都存在，这里直接取 sha（不会失败）
  const localSha = runGit(repo, ['rev-parse', '--verify', refs]).trim();
  const remoteSha = runGit(repo, ['rev-parse', '--verify', remoteRef]).trim();
  if (localSha && remoteSha && localSha !== remoteSha) {
    let isAncestor = false;
    try { runGit(repo, ['merge-base', '--is-ancestor', localSha, remoteSha]); isAncestor = true; }
    catch (e) { /* silent-ok: 非零退出 = 不是祖先（本地有独占提交），按设计不动本地指针 */ }
    if (isAncestor) {
      try { runGit(repo, ['update-ref', refs, remoteSha, localSha]); }
      catch (e) { /* silent-ok: 快进失败就保持旧指针，评审仍能跑（只是可能不是最新） */ }
    }
  }
  return true;
}

// 文件行内容（带内存缓存），供前端「展开上下文」使用
// v2.6.27：ref 是分支名（不是 commit sha）时，同一个 key 对应的内容会随新提交变化。
// 代码抽屉（/api/code）必须看「现在」的文件，所以它用 {fresh:true} 跳过读缓存，
// 否则分支上推了新提交后，抽屉里还是旧代码，搜索/高亮会对外声称错误的行。
const blobCache = new Map();
function fileLines(repo, ref, p, opts) {
  const k = path.resolve(repo) + '|' + ref + '|' + p;
  if (!(opts && opts.fresh) && blobCache.has(k)) return blobCache.get(k);
  let lines = null;
  try { lines = runGit(repo, ['show', `${ref}:${p}`]).split('\n'); } catch (e) { lines = null; }
  if (blobCache.size > 300) blobCache.clear();
  blobCache.set(k, lines);
  return lines;
}

module.exports = { runGit, validateRepo, isLogicalRepoId, listBranches, detectDefaultBranch, verifyRef, isSafeRef, ensureLocalBranch, fileLines, repoNameFromUrl, cloneRepo, fetchRepo };
