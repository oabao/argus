// core/diffparse.js —— unified diff 解析 / 轻量化 / 指纹与增量检测（自 v1 平移，行为不变）
'use strict';
const crypto = require('crypto');
const { HUNK_RE, normalizeHeader, computeHunkId } = require('./anchor');

function parseUnifiedDiff(diffText) {
  const files = [];
  let curFile = null, curHunk = null;
  for (const line of diffText.split('\n')) {
    if (line.startsWith('diff --git')) {
      const m = /b\/(.+)$/.exec(line);
      curFile = { path: m ? m[1] : line.split(' ').pop(), hunks: [], status: 'M', oldPath: '' };
      files.push(curFile); curHunk = null;
    } else if (/^(---|\+\+\+|index |old mode|new mode|similarity|rename )/.test(line)) {
      // 扩展头里携带文件状态（git 与 GitLab changes 都会输出这些标记）
      if (curFile && /^rename from /.test(line)) { curFile.status = 'R'; curFile.oldPath = line.slice('rename from '.length); }
      else if (curFile && /^rename to /.test(line)) { curFile.path = line.slice('rename to '.length); }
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
  return files.filter(f => f.hunks.length);
}

function decorateHunks(files) {
  for (const f of files) {
    for (const h of f.hunks) {
      h.id = computeHunkId(f.path, h.header, h.changed.length ? h.changed : h.lines);
      h.diffText = h.lines.slice(0, 120).join('\n');
      delete h.changed;
    }
  }
  return files;
}

// 轻量视图：只带锚点/位置/行数，不带代码行（大 diff 首屏 payload 从几十 MB 降到几百 KB，INV-8）
function liteFile(f) {
  let added = 0, removed = 0;
  for (const h of f.hunks) {
    for (const l of h.lines) {
      if (l[0] === '+') added++;
      else if (l[0] === '-') removed++;
    }
  }
  return {
    path: f.path, added, removed,
    status: f.status || 'M',          // A 新增 / M 修改 / D 删除 / R 重命名（v2.2 文件树徽章）
    oldPath: f.oldPath || '',
    hunks: f.hunks.map(h => ({ id: h.id, header: h.header, count: h.lines.length }))
  };
}

function hunkIdsOf(files) {
  return files.flatMap(f => f.hunks.map(h => h.id));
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
  const prevFp = meta && meta.diffFingerprint;
  const changed = !!meta && (prevFp
    ? prevFp !== fingerprintOf(currentIds)
    : (missing.length > 0 || orphan.length > 0));
  return {
    hasMeta: !!meta, changed,
    total: currentIds.length,
    covered: currentIds.filter(id => knownSet.has(id)).length,
    missing, orphan,
    missingCount: missing.length, orphanCount: orphan.length,
    generatedAt: meta ? meta.generatedAt : null
  };
}

module.exports = { parseUnifiedDiff, decorateHunks, liteFile, hunkIdsOf, fingerprintOf, staleInfo };
