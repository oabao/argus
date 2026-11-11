// core/fs.js —— 服务端本地目录浏览与状态判定（v2.4：工作目录 / 仓库来源）
// 为什么需要：浏览器出于安全拿不到本地目录的绝对路径（file input 只给文件名），
// 所以「弹窗选文件夹」必须由本机服务端代劳——这也天然跨平台（Win/macOS/Linux 一致）。
// 只读浏览 + 建目录；不删、不改名、不覆盖任何已有内容。
'use strict';
const fs = require('fs');
const path = require('path');

// 目录状态：missing 不存在 / file 是文件 / empty 空目录 / nonempty 非空 / repo 是 git 仓库
function dirState(p) {
  try {
    const st = fs.statSync(p);
    if (!st.isDirectory()) return 'file';
    if (fs.existsSync(path.join(p, '.git'))) return 'repo';
    return fs.readdirSync(p).length ? 'nonempty' : 'empty';
  } catch (e) {
    return 'missing';
  }
}

function isDir(p) { try { return fs.statSync(p).isDirectory(); } catch (e) { return false; } }

// 无路径时给出「起点」：Windows 列可用盘符，其它系统列根/家目录
function roots() {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  if (process.platform === 'win32') {
    const drives = [];
    for (let c = 67; c <= 90; c++) {           // C..Z
      const d = String.fromCharCode(c) + ':\\';
      if (isDir(d)) drives.push({ name: d, path: d, isDir: true, isRepo: false, nonEmpty: true, kind: 'drive' });
    }
    if (drives.length) return { path: '', parent: null, entries: drives, kind: 'roots' };
  }
  return {
    path: path.parse(home || '/').root || '/',
    parent: null,
    entries: [
      { name: home || '/', path: home || '/', isDir: true, isRepo: false, nonEmpty: true, kind: 'home' }
    ],
    kind: 'roots'
  };
}

// 浏览一个目录：只列子目录（选工作目录不需要看文件），标注是否 git 仓库、是否非空
function browseDir(p) {
  const raw = String(p || '').trim();
  if (!raw) return roots();
  const dir = path.resolve(raw);
  if (!isDir(dir)) {
    // 可能填的是盘符/根还没选：退回起点
    return { path: dir, parent: path.dirname(dir), entries: [], error: '目录不存在或不可读：' + dir, kind: 'error' };
  }
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
      .filter(d => {
        if (d.isDirectory()) return true;
        return false;                        // 只列目录
      })
      .map(d => {
        const full = path.join(dir, d.name);
        const st = dirState(full);
        return {
          name: d.name, path: full, isDir: true,
          isRepo: st === 'repo', nonEmpty: st === 'nonempty' || st === 'repo',
          kind: st
        };
      })
      .filter(e => !e.name.startsWith('$') && e.name !== 'System Volume Information')
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (e) {
    return { path: dir, parent: path.dirname(dir), entries: [], error: '无法读取目录：' + e.message, kind: 'error' };
  }
  const parent = path.dirname(dir);
  return { path: dir, parent: parent === dir ? null : parent, entries, kind: 'dir', state: dirState(dir) };
}

// 建目录（多级），已存在则直接返回成功——绝不覆盖已有内容
function ensureDir(p) {
  const dir = path.resolve(String(p || ''));
  if (!dir) throw new Error('目录路径为空');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

module.exports = { dirState, browseDir, ensureDir, isDir, roots };
