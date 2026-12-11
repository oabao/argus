// engine/kbsource.js —— v2.15.0：知识库的 git 来源（克隆 / 按分支同步 / 取材）
//
// 为什么要有这一层：知识库原本只有「手工粘贴的文档」，而真实团队的设计文档几乎都在 git 里。
// 这里把「一个 git 仓库的一个子目录」变成一批 {name, content} 文档，下游（模型检索 / agent 落盘）
// 一行都不用改 —— 见 docs/知识库-git来源-契约.md。
//
// 三条硬约束（都由这里守住）：
//  1) 分支必须与本次评审的 target 对齐；分支缺失由调用方（API 层）问用户，本模块只负责查与同步。
//  2) 凭证只用运行机器的 SSH / git 凭证：GIT_TERMINAL_PROMPT=0 + BatchMode=yes，
//     绝不在服务端挂住等输入；错误信息统一人话化，且脱敏。
//  3) 文档按 (sourceId, branch) 整分支替换 —— 重复同步不会累积重复文档。
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const DOC_EXT = /\.(md|mdx|markdown|txt|rst|adoc|asciidoc)$/i;
const SKIP_DIRS = new Set(['.git', '.hg', '.svn', 'node_modules', '__pycache__']);
const FILE_MAX = 512 * 1024;            // 单篇上限
const TOTAL_MAX = 2 * 1024 * 1024;      // 单分支合计上限
const FILES_MAX = 200;                  // 单分支文件数上限
const BRANCH_KEEP = 5;                  // 每个来源保留几个分支的快照
const SOURCES_MAX = 5;                  // 每个代码仓库最多几个 git 来源
const CLONE_TIMEOUT = 90000;
const SYNC_TIMEOUT = 60000;
const LSMOTE_TIMEOUT = 20000;

// ---------- 错误 ----------
function bad(message) {
  const e = new Error(message);
  e.status = 400;
  return e;
}

// 凭证脱敏：https://user:token@host/… 与 query 里的 token/password 一律打码。
// 这条不是洁癖 —— 克隆失败时 git 会把整条 URL 回显，不打码就等于把凭证写进日志和用户截图。
function redact(s) {
  return String(s || '')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/gi, '$1***@')
    .replace(/([?&](?:token|access_token|password|private_token)=)[^&\s]+/gi, '$1***');
}

// git 的 stderr 转人话：能做的动作直接写清楚，别让用户去猜
function humanizeGitError(e, what) {
  const raw = redact((e && (e.stderr || e.message)) || '');
  const last = raw.split('\n').map(x => x.trim()).filter(Boolean).slice(-2).join(' | ');
  if (e && e.timedOut) {
    return `git ${what}超时（${Math.round((e.timeoutMs || 0) / 1000)}s）：网络不可达、仓库过大，或私库在等凭证`;
  }
  if (/couldn't find remote ref|unknown revision or path|not our ref/i.test(raw)) {
    return '这个分支在知识库仓库里不存在';
  }
  if (/terminal prompts disabled|Authentication failed|Permission denied|publickey|access denied|403|401/i.test(raw)) {
    return `没有权限访问这个仓库：${last}（私有仓库请在运行本服务的机器上配好 SSH key / deploy key；` +
      '本服务不会弹窗要密码）';
  }
  if (/Could not resolve host|Name or service not known|nodename nor servname/i.test(raw)) {
    return `域名解析失败：${last}`;
  }
  if (/Repository not found|does not appear to be a git repository|not found/i.test(raw)) {
    return `仓库不存在或无权访问：${last}`;
  }
  return `git ${what}失败：${last || '（git 没有输出原因）'}`;
}

function gitExec(args, opts) {
  const o = opts || {};
  const env = Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo' });
  // BatchMode=yes：缺 key 时立刻失败而不是等交互输入。用户自己设了 GIT_SSH_COMMAND 就不覆盖。
  if (!env.GIT_SSH_COMMAND) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new';
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn('git', args, { cwd: o.cwd, env, windowsHide: true });
    } catch (e) { return reject(new Error('无法执行 git：' + e.message)); }
    let out = '', err = '', timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch (e) { /* 已经退了 */ }
    }, o.timeoutMs || SYNC_TIMEOUT);
    child.stdout.on('data', d => { out += String(d); });
    child.stderr.on('data', d => { err += String(d); });
    child.on('error', e => {
      clearTimeout(timer);
      reject(new Error('无法执行 git：' + e.message + '（请确认已安装 git 并在 PATH 中）'));
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) return resolve({ out, err });
      const e = new Error('git 退出码 ' + code + '：' + redact(err).trim().split('\n').filter(Boolean).slice(-2).join(' | '));
      e.code = code; e.stderr = err; e.timedOut = timedOut; e.timeoutMs = o.timeoutMs || SYNC_TIMEOUT;
      reject(e);
    });
  });
}

// ---------- 输入校验 ----------
// 支持：https / http / ssh / git / file 协议、git@host:org/repo 形式、本地路径。
// 拒绝：ext:: / fd:: （等于「执行任意命令」）、以 - 开头（git 选项注入）。
function validateGitUrl(raw) {
  const url = String(raw || '').trim();
  if (!url) return { ok: false, error: '请填 git 地址' };
  if (url.length > 500) return { ok: false, error: 'git 地址过长（>500 字符）' };
  if (url.startsWith('-')) return { ok: false, error: 'git 地址不合法（不能以 - 开头）' };
  if (/^(ext|fd)::/i.test(url)) return { ok: false, error: '不支持 ext:: 协议' };
  if (/[\r\n\t]/.test(url)) return { ok: false, error: 'git 地址里不能有换行/制表符' };
  const okScheme = /^(https?|ssh|git|file):\/\//i.test(url);
  const okScp = /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:/.test(url);
  const okLocal = path.isAbsolute(url) || /^\.{1,2}\//.test(url);
  if (!okScheme && !okScp && !okLocal) {
    return { ok: false, error: 'git 地址不合法（支持 https / http / ssh / git / file:// 与本地路径，或 git@host:org/repo.git）' };
  }
  return { ok: true, url };
}

// 子目录归一：去首尾斜杠；拒绝 .. 与绝对路径（只允许仓库内相对目录）
function normalizeSubdir(raw) {
  const s = String(raw || '').trim().replace(/^\/+|\/+$/g, '').replace(/\\/g, '/');
  if (!s) return '';
  if (s === '.' || s.split('/').some(p => p === '..' || p === '')) return '';
  if (path.isAbsolute(s)) return '';
  return s;
}

// 仓库名（用于文档展示名与 agent 落盘目录）：取 URL 最后一段，去掉 .git
function repoLabel(url) {
  const s = String(url || '').replace(/\/+$/, '').replace(/\.git$/i, '');
  const m = /[/:]([^/:]+)$/.exec(s);
  return (m && m[1]) || 'kb';
}

// ---------- 扫描 ----------
function listTop(dir, n) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .slice(0, n || 12)
      .map(d => d.name + (d.isDirectory() ? '/' : ''))
      .join(', ');
  } catch (e) { return ''; }
}

// 递归收集文档：只认白名单后缀；跳过 VCS/依赖目录；**跳过符号链接**（防指向仓库外）
function scanDocs(root, subdir) {
  const base = subdir ? path.join(root, ...subdir.split('/')) : root;
  let st = null;
  try { st = fs.statSync(base); } catch (e) { st = null; }
  if (!st || !st.isDirectory()) {
    const near = listTop(root);
    throw bad(`仓库里没有这个目录：${subdir || '（空）'}` + (near ? `（仓库根下有：${near}）` : '（仓库是空的？）'));
  }
  const found = [];
  let skipped = 0;
  const walk = (dir, rel) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of ents) {
      const abs = path.join(dir, ent.name);
      const relPath = rel ? rel + '/' + ent.name : ent.name;
      let lst = null;
      try { lst = fs.lstatSync(abs); } catch (e) { continue; }
      if (lst.isSymbolicLink()) { skipped++; continue; }         // 符号链接一律不跟
      if (lst.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) { skipped++; continue; }
        walk(abs, relPath);
        continue;
      }
      if (!lst.isFile()) continue;
      if (!DOC_EXT.test(ent.name)) { skipped++; continue; }
      if (lst.size > FILE_MAX) { skipped++; continue; }
      found.push({ relPath, size: lst.size, depth: relPath.split('/').length });
    }
  };
  walk(base, '');
  // 浅的优先（docs/index.md 比 docs/legacy/2001/x.md 更可能是主文档），同层按字典序
  found.sort((a, b) => (a.depth - b.depth) || a.relPath.localeCompare(b.relPath));
  const files = [];
  let chars = 0, truncated = false;
  for (const f of found) {
    if (files.length >= FILES_MAX) { truncated = true; break; }
    let text = '';
    try { text = fs.readFileSync(path.join(base, ...f.relPath.split('/')), 'utf8'); } catch (e) { skipped++; continue; }
    if (!text.trim()) { skipped++; continue; }
    if (chars + text.length > TOTAL_MAX) { truncated = true; break; }
    chars += text.length;
    files.push({ relPath: f.relPath, content: text });
  }
  if (found.length > files.length) truncated = true;
  return { files, chars, skipped, truncated };
}

// ---------- 文档写入（按 (sourceId, branch) 整分支替换） ----------
function docId(sid, branch, relPath) {
  // 分支名可能含 / 与各种符号，不能直接拼进 id
  return 'src:' + sid + ':' + crypto.createHash('sha1').update(branch + ':' + relPath).digest('hex').slice(0, 10);
}

function writeBranchDocs(kb, source, branch, scanned, commit) {
  const sid = source.id;
  kb.docs = (kb.docs || []).filter(d => !(d.sourceId === sid && d.branch === branch));
  const label = repoLabel(source.url);
  const at = new Date().toISOString();
  for (const f of scanned.files) {
    kb.docs.push({
      id: docId(sid, branch, f.relPath),
      name: `${label}/${f.relPath}`,
      content: f.content,
      addedAt: at,
      sourceId: sid, branch, relPath: f.relPath
    });
  }
  source.branches = source.branches || {};
  source.branches[branch] = {
    commit: commit || '', files: scanned.files.length, chars: scanned.chars,
    syncedAt: at, truncated: !!scanned.truncated, skipped: scanned.skipped || 0
  };
  source.activeBranch = branch;
  // 只留最近用过的 BRANCH_KEEP 个分支（被淘汰分支的文档一并删除，否则 json 会越长越大）
  const keys = Object.keys(source.branches);
  if (keys.length > BRANCH_KEEP) {
    keys.sort((a, b) => String(source.branches[a].syncedAt).localeCompare(String(source.branches[b].syncedAt)));
    for (const dead of keys.slice(0, keys.length - BRANCH_KEEP)) {
      delete source.branches[dead];
      kb.docs = kb.docs.filter(d => !(d.sourceId === sid && d.branch === dead));
    }
  }
}

// 按仓库串行化「读-改-写 kb json」的操作。
// 为什么必须锁：队列 concurrency=2，两个任务（同一仓库的不同分支）会同时跑，
// 而同步是「loadKb → git fetch（await，控制权切走）→ saveKb」。不锁就会丢更新：
// 后保存的请求把先保存的那份快照覆盖掉，先同步的分支在检索时凭空少了文档（已用并发用例复现）。
function withRepoLock(repo, fn) {
  const key = String(repo || '');
  const prev = repoLocks.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  repoLocks.set(key, tail);
  tail.then(() => { if (repoLocks.get(key) === tail) repoLocks.delete(key); });
  return run;
}
const repoLocks = new Map();     // repo -> 该仓库最后一个排队任务的 promise

function createKbSource(deps) {
  const artifacts = deps.artifacts;
  const dataDir = deps.dataDir;                       // 站点工作目录（克隆放 <data>/kbgit 下）
  // 落盘后通知上层把「知识库检索缓存」清掉，否则同步完 3 秒内还可能读到旧文档
  const onSaved = typeof deps.onSaved === 'function' ? deps.onSaved : () => {};

  const hash = repo => (typeof artifacts.repoHash === 'function'
    ? artifacts.repoHash(repo)
    : crypto.createHash('sha1').update(path.resolve(repo)).digest('hex').slice(0, 12));
  const withLock = deps.locks ? (repo, fn) => deps.locks.run('kb', hash(repo), fn) : withRepoLock;
  const cloneDir = (repo, sid) => path.join(dataDir(), 'kbgit', hash(repo), sid);

  async function loadKb(repo) {
    const kb = await artifacts.loadKb(repo);
    const out = kb && typeof kb === 'object' ? kb : { docs: [] };
    if (!Array.isArray(out.docs)) out.docs = [];
    if (!Array.isArray(out.sources)) out.sources = [];
    return out;
  }
  const saveKb = async (repo, kb) => { await artifacts.saveKb(repo, kb); try { onSaved(repo); } catch (e) { /* 忽略 */ } };

  // 远端分支列表：ls-remote 只要 refs/heads，不需要克隆
  async function remoteBranches(url) {
    const r = await gitExec(['ls-remote', '--heads', '--', url], { timeoutMs: LSMOTE_TIMEOUT });
    return String(r.out || '').split('\n')
      .map(l => /\trefs\/heads\/(.+)$/.exec(l))
      .filter(Boolean).map(m => m[1]);
  }

  async function defaultBranch(dir) {
    try {
      const r = await gitExec(['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeoutMs: 10000 });
      const b = String(r.out || '').trim();
      return b && b !== 'HEAD' ? b : 'main';
    } catch (e) { return 'main'; }
  }

  async function headCommit(dir) {
    try {
      const r = await gitExec(['-C', dir, 'rev-parse', '--short=7', 'HEAD'], { timeoutMs: 10000 });
      return String(r.out || '').trim();
    } catch (e) { return ''; }
  }

  async function _addSource({ repo, url, subdir }) {
    const v = validateGitUrl(url);
    if (!v.ok) throw bad(v.error);
    const sd = normalizeSubdir(subdir);
    if (!sd) throw bad('请填知识库仓库里的目录（例如 docs）');
    const kb = await loadKb(repo);
    if (kb.sources.length >= SOURCES_MAX) throw bad(`一个仓库最多 ${SOURCES_MAX} 个 git 来源，先删掉不用的`);
    if (kb.sources.some(s => s.url === v.url && s.subdir === sd)) throw bad('这个来源（同一地址 + 同一目录）已经加过了');

    const sid = crypto.randomBytes(3).toString('hex');
    const dir = cloneDir(repo, sid);
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* 不存在 */ }
    try {
      await gitExec(['-c', 'core.hooksPath=/dev/null', 'clone', '--depth', '1', '--single-branch', '--', v.url, dir],
        { timeoutMs: CLONE_TIMEOUT });
    } catch (e) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e2) { /* 忽略 */ }
      throw bad(humanizeGitError(e, '克隆'));
    }
    const branch = await defaultBranch(dir);
    let scanned;
    try { scanned = scanDocs(dir, sd); }
    catch (e) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e2) { /* 忽略 */ }
      throw e;
    }
    const commit = await headCommit(dir);
    const source = {
      id: sid, url: v.url, subdir: sd, addedAt: new Date().toISOString(),
      activeBranch: branch, branches: {}
    };
    kb.sources.push(source);
    writeBranchDocs(kb, source, branch, scanned, commit);
    await saveKb(repo, kb);
    return { source, stats: { branch, commit, files: scanned.files.length, chars: scanned.chars, truncated: !!scanned.truncated, skipped: scanned.skipped || 0 } };
  }

  // 同步到指定分支。失败抛错（调用方决定是报错还是降级用快照）。
  async function _syncSource({ repo, id, branch, kb: kbIn }) {
    const kb = kbIn || await loadKb(repo);
    const source = kb.sources.find(s => s.id === String(id || ''));
    if (!source) throw bad('这个 git 来源不存在（可能已被删除）');
    const want = String(branch || source.activeBranch || '').trim();
    if (!want) throw bad('请指定要同步的分支');
    const dir = cloneDir(repo, source.id);
    const exists = fs.existsSync(path.join(dir, '.git'));
    try {
      if (!exists) {
        fs.mkdirSync(path.dirname(dir), { recursive: true });
        await gitExec(['-c', 'core.hooksPath=/dev/null', 'clone', '--depth', '1', '--single-branch',
          '--branch', want, '--', source.url, dir], { timeoutMs: CLONE_TIMEOUT });
      } else {
        // 以 store 里的 url 为准：用户改了地址/来源被重建时，旧克隆的 origin 可能是错的
        await gitExec(['-C', dir, 'remote', 'set-url', 'origin', source.url], { timeoutMs: 10000 });
        await gitExec(['-C', dir, 'fetch', '--depth', '1', 'origin', want], { timeoutMs: SYNC_TIMEOUT });
        await gitExec(['-C', dir, 'checkout', '-f', '--detach', 'FETCH_HEAD'], { timeoutMs: 30000 });
      }
    } catch (e) {
      throw bad(humanizeGitError(e, exists ? '拉取' : '克隆'));
    }
    let scanned;
    try { scanned = scanDocs(dir, source.subdir); }
    catch (e) { throw bad(`${e.message}（分支 ${want} 里没有这个目录）`); }
    const commit = await headCommit(dir);
    writeBranchDocs(kb, source, want, scanned, commit);
    if (!kbIn) await saveKb(repo, kb);
    return { source, stats: { branch: want, commit, files: scanned.files.length, chars: scanned.chars, truncated: !!scanned.truncated, skipped: scanned.skipped || 0 } };
  }

  async function _deleteSource({ repo, id }) {
    const kb = await loadKb(repo);
    const sid = String(id || '');
    const source = kb.sources.find(s => s.id === sid);
    if (!source) throw bad('这个 git 来源不存在');
    kb.sources = kb.sources.filter(s => s.id !== sid);
    kb.docs = kb.docs.filter(d => d.sourceId !== sid);
    await saveKb(repo, kb);
    try { fs.rmSync(cloneDir(repo, sid), { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }

  // 预检：本次评审要用的分支在知识库仓库里有没有。
  // plan：用户在弹窗里做过的选择 { sourceId: '分支' | null }。null = 本次不使用该源。
  // 返回 { missing:[...], branchMap:{ sourceId: branch|null } }
  async function precheck({ repo, target, plan }) {
    const kb = await loadKb(repo);
    if (!kb.sources.length) return { missing: [], branchMap: {} };
    const branchMap = {};
    const missing = [];
    for (const s of kb.sources) {
      const chosen = plan && Object.prototype.hasOwnProperty.call(plan, s.id) ? plan[s.id] : undefined;
      if (chosen === null) { branchMap[s.id] = null; continue; }          // 用户明确说本次不用
      const want = String(chosen || target || '').trim();
      if (!want) { branchMap[s.id] = null; continue; }
      let branches = [];
      try { branches = await remoteBranches(s.url); }
      catch (e) {
        // 连远端都问不到（网络/权限）：不在预检阶段打断用户，
        // 交给同步阶段「用快照 + 告警」，或（首次添加后从未同步过）在那里报错。
        branchMap[s.id] = want;
        continue;
      }
      if (branches.includes(want)) { branchMap[s.id] = want; continue; }
      if (chosen) { branchMap[s.id] = want; continue; }                   // 用户自己选的，同步阶段会给出确切报错
      missing.push({ id: s.id, url: s.url, subdir: s.subdir, wanted: want, branches });
    }
    return { missing, branchMap };
  }

  // 任务开始前的实拉：逐源同步到 branchMap 指定的分支。
  // 失败不抛：保留该分支已有的快照继续用（返回 warnings 让调用方写进进度），
  // 若该分支从没成功同步过 → 把它降级为 null（本次不贡献文档）。
  async function _applySync({ repo, branchMap }) {
    const kb = await loadKb(repo);
    const map = Object.assign({}, branchMap || {});
    const warnings = [];
    for (const s of kb.sources) {
      const want = map[s.id];
      if (!want) continue;                                                // null/缺省 = 本次不用
      try {
        const r = await _syncSource({ repo, id: s.id, branch: want, kb });
        warnings.push({ level: 'ok', text: `✓ 知识库 ${repoLabel(s.url)}（${s.subdir} @ ${r.stats.branch}）：` +
          `${r.stats.files} 个文件 / ` + (r.stats.chars < 1024 ? `${r.stats.chars} 字` : `${Math.round(r.stats.chars / 1024)}KB`) +
          (r.stats.truncated ? `（已截断，上限 ${FILES_MAX} 篇 / ${Math.round(TOTAL_MAX / 1024)}KB）` : '') });
      } catch (e) {
        const snap = s.branches && s.branches[want];
        if (snap) {
          warnings.push({ level: 'warn', text: `⚠ 知识库 ${repoLabel(s.url)}（${s.subdir} @ ${want}）拉取失败：${e.message}；` +
            `已用上次同步的快照（commit ${snap.commit || '未知'}，${String(snap.syncedAt).slice(0, 16).replace('T', ' ')}）` });
        } else {
          map[s.id] = null;
          warnings.push({ level: 'warn', text: `⚠ 知识库 ${repoLabel(s.url)}（${s.subdir} @ ${want}）拉取失败：${e.message}；` +
            '本次不使用该来源（该分支还没有任何可用快照）' });
        }
      }
    }
    if (Object.keys(map).length) await saveKb(repo, kb);
    return { branchMap: map, warnings };
  }

  return {
    validateGitUrl, normalizeSubdir, repoLabel, remoteBranches, precheck, loadKb,
    // 写操作一律经仓库级串行锁：同一仓库的并发同步/增删不会互相覆盖快照
    addSource: (a) => withLock(a.repo, () => _addSource(a)),
    syncSource: (a) => withLock(a.repo, () => _syncSource(a)),
    deleteSource: (a) => withLock(a.repo, () => _deleteSource(a)),
    applySync: (a) => withLock(a.repo, () => _applySync(a)),
    // 手工文档的增删也走同一把锁（它们同样是 kb json 的读-改-写）
    withLock,
    FILES_MAX, TOTAL_MAX
  };
}

module.exports = { createKbSource, scanDocs, validateGitUrl, normalizeSubdir, repoLabel, redact, humanizeGitError, DOC_EXT, FILES_MAX, TOTAL_MAX, BRANCH_KEEP };
