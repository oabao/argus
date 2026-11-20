// core/diffparse.js —— unified diff 解析 / 轻量化 / 指纹与增量检测（自 v1 平移，行为不变）
// v2.6.32（审计第二波）两处修正：
//   1. hunk 超长时 diffText 只留前 120 行 —— 此前是「静默截断」，模型/agent 会把残片当全文。
//      现在在 hunk 上打标 truncated（= 该 hunk 的总行数），行数组 h.lines 保持完整不动，
//      由 engine/explainer.hunkBlock 把「已截断」写进提示词，engine/cost 在估价里提示。
//   2. 二进制文件 / 只有权限（mode）变化的文件此前被 `filter(f => f.hunks.length)` 整条丢弃 ——
//      评审页看不到「有意跳过」，用户会以为这些文件被漏了。现在文件条目保留，打标 skipped，
//      由 liteFile 透给前端渲染「已跳过」徽章；引擎侧（explainer/detector）自己过滤并记日志。
'use strict';
const crypto = require('crypto');
const { HUNK_RE, normalizeHeader, computeHunkId } = require('./anchor');

// 单个 hunk 送进提示词的最大行数（超出即截断，截断事实必须显式打标）
const MAX_DIFF_LINES = 120;

// 无 diff 内容的二进制/图片类文件：某些上游（GitLab changes）只给路径不给 "Binary files … differ" 标记，
// 这里用扩展名兜底，避免把二进制文件误标成「纯模式变更」。
const BINARY_EXT_RE = /\.(png|jpe?g|gif|bmp|webp|ico|tiff?|psd|pdf|zip|gz|tgz|bz2|xz|7z|rar|jar|war|class|so|dylib|dll|exe|bin|woff2?|ttf|otf|eot|mp3|mp4|wav|ogg|webm|mov|avi|xlsx|xlsm|xlsb|xls|docx|doc|pptx|ppt|sqlite|db|pyc)$/i;

// v2.15.18 修复（P0）：从 `diff --git` 行取路径此前用 /b\/(.+)$/ —— **没有锚定**，
// 于是路径里第一个 "b/" 会先被吃掉：`a/backend/onnx/db/x.py b/...` 里 `db/` 就含 "b/"，
// 解析出 `x.py b/backend/onnx/db/x.py`。后果不是「名字难看」而已：
// 前端拿这个假路径去 /api/files 请求 → git 匹配不到 → 返回空 → 占位块永远停在「加载中…」，
// 点「加载差异」只是把同一个假路径再请求一次，看起来就是「点了没反应」。
// 且 hunkId 由 path 参与计算，路径一错锚点全错（说明/发现/评论都对不上）。
// git 在路径含空格/特殊字符时会加引号并做 C 风格转义，这里一并还原。
function unquotePath(t) {
  const s = String(t == null ? '' : t).trim();
  if (s.length < 2 || !s.startsWith('"') || !s.endsWith('"')) return s;
  // v2.15.19：git 默认 core.quotepath=true，非 ASCII（中文等）会被写成 \346\225\260 这种
  // C 风格**八进制字节转义**。只做 `\\(.)` 会把 "\346" 变成 "346"，路径变成
  // "db/346225260346215256.py" → 与 v2.15.18 同一种后果：/api/files 匹配不到 →
  // 「加载差异」永远转圈。这里按字节累加，再用 UTF-8 解回字符串。
  const body = s.slice(1, -1);
  const map = { t: '\t', n: '\n', r: '\r', '"': '"', '\\': '\\', a: '\x07', b: '\b', f: '\f', v: '\v' };
  const bytes = [];
  const flush = (out) => {
    if (!bytes.length) return out;
    const str = Buffer.from(bytes).toString('utf8');
    bytes.length = 0;
    return out + str;
  };
  let out = '';
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== '\\') { out = flush(out) + c; continue; }
    const rest = body.slice(i + 1);
    const oct = /^[0-7]{1,3}/.exec(rest);
    if (oct) { bytes.push(parseInt(oct[0], 8)); i += oct[0].length; continue; }
    const ch = rest[0];
    out = flush(out) + (map[ch] != null ? map[ch] : ch);
    i += 1;
  }
  return flush(out);
}

// 从 `--- a/x` / `+++ b/y` 的行尾取路径；/dev/null 返回 ''（新增/删除的另一侧）
function pathAfterPrefix(t) {
  const s = unquotePath(t);
  if (!s || s === '/dev/null') return '';
  return s.replace(/^[ab]\//, '');
}

function pathOfDiffGit(line) {
  const s = String(line).slice('diff --git '.length);
  // 形态 1：两侧都被引号包裹（路径含空格时 git 会这样输出）
  const q = /^"a\/(.+)" "b\/(.+)"$/.exec(s);
  if (q) return unquotePath(q[2]);
  // 形态 2：a/P b/P（含重命名 a/old b/new）。从**最后一个** " b/" 切，
  // 这样 a/db/x b/db/x 这类「路径自带 b/」也能正确切在分隔处。
  const idx = s.lastIndexOf(' b/');
  if (idx > 0) {
    const right = unquotePath(s.slice(idx + 3));
    if (right) return right;
  }
  // 兜底：取最后一段并剥掉 b/ 前缀
  return unquotePath(s.split(' ').pop()).replace(/^b\//, '');
}

// 解析 unified diff：保留全部文件条目（含无 hunk 的二进制/纯模式变更），hunk 行原样收集
function parseUnifiedDiff(diffText) {
  const files = [];
  let curFile = null, curHunk = null;
  for (const line of diffText.split('\n')) {
    if (line.startsWith('diff --git')) {
      curFile = {
        path: pathOfDiffGit(line),
        hunks: [], status: 'M', oldPath: '',
        binary: false, modeChanged: false   // 内部标记，返回前删除（不污染对外契约）
      };
      files.push(curFile); curHunk = null;
    } else if (/^old mode /.test(line) || /^new mode /.test(line)) {
      // 只有权限/模式变化（100644 ↔ 100755）时 git 只输出这两行，不会给 hunk
      if (curFile) { curFile.modeChanged = true; curHunk = null; }
    } else if (/^Binary files .* differ$/.test(line) || /^GIT binary patch/.test(line)) {
      // 二进制文件的两种形态：摘要行 / base85 补丁块。补丁块里的正文不能当 hunk 行收集
      if (curFile) { curFile.binary = true; curHunk = null; }
    } else if (/^(---|\+\+\+|index |old mode|new mode|similarity|rename )/.test(line)) {
      // 扩展头里携带文件状态（git 与 GitLab changes 都会输出这些标记）
      if (curFile && /^rename from /.test(line)) { curFile.status = 'R'; curFile.oldPath = line.slice('rename from '.length); }
      else if (curFile && /^rename to /.test(line)) { curFile.path = line.slice('rename to '.length); }
      // v2.15.18：`+++ b/x` / `--- a/x` 是路径的**权威来源**（比从 diff --git 行猜更可靠）；
      // /dev/null 一侧（新增/删除）不覆盖，避免把 path 清成空。
      else if (curFile && line.startsWith('+++ ')) {
        const p = pathAfterPrefix(line.slice(4));
        if (p) curFile.path = p;
      } else if (curFile && line.startsWith('--- ')) {
        const p = pathAfterPrefix(line.slice(4));
        if (p) curFile.oldPath = p;
      }
      continue;
    } else if (line === 'new file mode 100644' || line === 'new file mode 100755' || /^new file mode/.test(line)) {
      if (curFile) curFile.status = 'A';
    } else if (/^deleted file mode/.test(line)) {
      if (curFile) curFile.status = 'D';
    } else if (HUNK_RE.test(line)) {
      curHunk = { header: line, lines: [], changed: [] };
      if (curFile) curFile.hunks.push(curHunk);
    } else if (curHunk !== null) {
      if (line.startsWith('+') || line.startsWith('-')) { curHunk.lines.push(line); curHunk.changed.push(line); }
      else if (line.startsWith(' ')) curHunk.lines.push(line);
    }
  }
  // v2.6.32：无 hunk 的文件不再丢弃 —— binary = 二进制/图片；mode-only = 只有权限/模式变化
  // （空文件的新增/删除同样没有任何可评审内容，归入 mode-only）
  for (const f of files) {
    if (!f.hunks.length) {
      const byExt = BINARY_EXT_RE.test(f.path);
      f.skipped = (f.binary || byExt) ? 'binary' : 'mode-only';
    }
    delete f.binary;
    delete f.modeChanged;
  }
  return files;
}

function decorateHunks(files) {
  for (const f of files) {
    const hunks = f.hunks || [];
    for (const h of hunks) {
      h.id = computeHunkId(f.path, h.header, h.changed.length ? h.changed : h.lines);
      const total = h.lines.length;
      h.diffText = h.lines.slice(0, MAX_DIFF_LINES).join('\n');
      // 截断发生时打标「总行数」（行数组 h.lines 保留完整，指纹计算与增量检测口径不变），
      // 让 hunkBlock 能明确告诉模型/agent：你看到的是残片，完整内容在仓库文件里。
      if (total > MAX_DIFF_LINES) h.truncated = total;
      delete h.changed;
    }
  }
  return files;
}

// 轻量视图：只带锚点/位置/行数，不带代码行（大 diff 首屏 payload 从几十 MB 降到几百 KB，INV-8）
function liteFile(f) {
  const hunks = f.hunks || [];
  let added = 0, removed = 0;
  for (const h of hunks) {
    for (const l of h.lines) {
      if (l[0] === '+') added++;
      else if (l[0] === '-') removed++;
    }
  }
  return {
    path: f.path, added, removed,
    status: f.status || 'M',          // A 新增 / M 修改 / D 删除 / R 重命名（v2.2 文件树徽章）
    oldPath: f.oldPath || '',
    skipped: f.skipped || '',         // v2.6.32：'binary' | 'mode-only'（前端渲染「已跳过」徽章）
    hunks: hunks.map(h => ({ id: h.id, header: h.header, count: h.lines.length }))
  };
}

function hunkIdsOf(files) {
  return files.flatMap(f => (f.hunks || []).map(h => h.id));
}

function fingerprintOf(ids) {
  return crypto.createHash('sha256').update([...ids].sort().join(','), 'utf8').digest('hex').slice(0, 16);
}

// 当前 diff 与已有产物的差异：missing = 需要（重新）生成，orphan = 对应改动已不存在
function staleInfo(store, files) {
  const currentIds = hunkIdsOf(files);
  const known = Object.keys((store && store.hunks) || {});
  const cur = new Set(currentIds);
  const knownSet = new Set(known);
  const missing = currentIds.filter(id => !knownSet.has(id));
  const orphan = known.filter(id => !cur.has(id));
  const meta = store && store.meta;
  // v2.15.5：判「代码有没有更新」只能靠**指纹**。
  // 之前没有指纹时拿 missing>0 当「变了」，于是「还没生成完」被误判成「代码有更新」——
  // 生成进行中（或历史产物没指纹）会一直弹「代码有更新 / 重建」，用户一点就叠出第二个任务。
  // 旧产物只存了 diffIds 数组，这里用它补算指纹，保持向后兼容。
  const fp = fingerprintOf(currentIds);
  const prevFp = (meta && (meta.diffFingerprint
    || (Array.isArray(meta.diffIds) && meta.diffIds.length ? fingerprintOf(meta.diffIds) : ''))) || '';
  const changed = !!meta && !!prevFp && prevFp !== fp;
  return {
    hasMeta: !!meta, changed,
    total: currentIds.length,
    covered: currentIds.filter(id => knownSet.has(id)).length,
    missing, orphan,
    missingCount: missing.length, orphanCount: orphan.length,
    generatedAt: meta ? meta.generatedAt : null
  };
}

module.exports = {
  parseUnifiedDiff, decorateHunks, liteFile, hunkIdsOf, fingerprintOf, staleInfo,
  MAX_DIFF_LINES, BINARY_EXT_RE
};
