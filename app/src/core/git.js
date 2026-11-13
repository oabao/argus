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
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', repo, 'fetch', '--all', '--prune'], { windowsHide: true });
    let err = '';
    const pipe = d => { const s = String(d); err += s; if (onLog) onLog(s); };
    child.stdout.on('data', pipe); child.stderr.on('data', pipe);
    child.on('error', e => reject(new Error('无法执行 git：' + e.message)));
    child.on('close', code => code === 0 ? resolve(true) : reject(new Error('拉取远端更新失败：' + err.trim().split('\n').slice(-2).join(' | '))));
  });
}

function runGit(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], { maxBuffer: 128 * 1024 * 1024 }).toString('utf8');
}

function validateRepo(repo) {
  try { runGit(repo, ['rev-parse', '--is-inside-work-tree']); return true; } catch (e) { return false; }
}

function listBranches(repo) {
  const cur = runGit(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  const locals = runGit(repo, ['for-each-ref', 'refs/heads/', '--format=%(refname:short)']).split('\n').filter(Boolean);
  const remotes = runGit(repo, ['for-each-ref', 'refs/remotes/', '--format=%(refname:short)']).split('\n')
    .filter(Boolean).filter(b => !b.endsWith('/HEAD'));
  return { current: cur, branches: [...locals, ...remotes] };
}

function verifyRef(repo, ref) {
  try { runGit(repo, ['rev-parse', '--verify', ref + '^{commit}']); return true; } catch (e) { return false; }
}

// 安全：ref 综合校验 —— 显式拒绝以 - 开头的值（git 会把它当成命令行选项，造成参数注入，
// 例如 base='--output=/tmp/x' 拼进 `git diff ${base}...${target}` 就会把 diff 写到任意文件），
// 再要求它确实指向一个已有 commit。凡是要把 ref 拼进 git 命令的地方都必须先过这一关。
function isSafeRef(repo, ref) {
  const r = String(ref == null ? '' : ref);
  if (!r || r.startsWith('-')) return false;
  return verifyRef(repo, r);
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

module.exports = { runGit, validateRepo, listBranches, verifyRef, isSafeRef, fileLines, repoNameFromUrl, cloneRepo, fetchRepo };
