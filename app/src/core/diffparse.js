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
const { HUNK_RE, normalizeHeader, computeHunkId, contentFingerprint } = require('./anchor');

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

// ---- v2.26：orphan 的「搬家识别」（增量重生成的第二步：消灭假变化）----
// 事故口径（用户数据，优先级最高）：hunkId 里含 hunk 头的行号，所以「在文件开头插 5 行」
// 会让同一文件后面每一处改动都换 id —— 旧 id 变成 orphan，而 orphan 清理会连带删掉
// 说明 / 追问线程 / 评论 / AI 发现，用户辛苦攒的处置结果全没了（实测：插 5 行，0/2 幸存）。
//
// 修法：清理之前先做**行号无关的内容匹配**（这一步零成本、零 LLM、确定性）。四类判定：
//   ① moved    内容完全一致（指纹相同）→ 只是位置变了 → 数据迁到新 id
//   ② merged   老改动的变更行是新改动的一部分（两个旧 hunk 合成一个）→ 迁到新 id
//   ③ split    新改动的变更行是老改动的一部分（一个旧 hunk 拆成两个）→ 迁到最贴近的那个新 id
//   ④ rewritten 有重叠但对不上（代码被改写）→ **不删**，留给调用方按「过时」处理（数据还在）
// 都判不出来（无重叠 / 没有文件名）→ removed，调用方按既有的「改动真消失」口径清理。
//
// 口径细节（别按直觉改）：
//   · 指纹吃的是 diffText（已按 MAX_DIFF_LINES 截断），因为产物 contexts 里存的就是它 ——
//     两边取同一个来源，才不会「新 hunk 用全量行、老 hunk 用截断行」算出不同的指纹。
//   · 重命名：`git diff -M` 能识别时解析器已置 status='R' + oldPath，这里用**旧路径**再配一次指纹
//     （否则重命名 = 旧 hunk 全消失 + 新 hunk 全新增，说明与评论全丢）。
//   · 目标 id 上已经有数据时（理论上不该发生）→ 保留新的、丢弃老的，并记冲突；
//     绝不覆盖用户在新锚点上刚写的东西。
const HUNK_DATA_SECTIONS = ['hunks', 'contexts', 'threads', 'findings', 'comments', 'flowcharts'];

/** hunk（或它的 diffText 字符串）→ 位置无关的内容指纹 */
function hunkContentId(filePath, hunkOrText) {
  const text = typeof hunkOrText === 'string'
    ? hunkOrText
    : String((hunkOrText && hunkOrText.diffText) || '');
  return contentFingerprint(filePath, text.split('\n'));
}

// 变更行（只取 +/- 行，去掉前缀与行尾空白、丢掉空行）—— 合并/拆分判定用
function changedOnlyLines(text) {
  return String(text || '').split('\n')
    .filter(l => l && (l[0] === '+' || l[0] === '-'))
    .map(l => l.slice(1).replace(/\s+$/, ''))
    .filter(l => l.length > 0);
}

/** a 是否被 b 完全包含（按重数比较，顺序无关） */
function linesContained(a, b) {
  if (!a.length) return false;
  const pool = new Map();
  for (const x of b) pool.set(x, (pool.get(x) || 0) + 1);
  for (const x of a) {
    const n = pool.get(x) || 0;
    if (!n) return false;
    pool.set(x, n - 1);
  }
  return true;
}

/** 重叠比例（以 a 为分母） */
function overlapRatio(a, b) {
  if (!a.length) return 0;
  const pool = new Map();
  for (const x of b) pool.set(x, (pool.get(x) || 0) + 1);
  let hit = 0;
  for (const x of a) {
    const n = pool.get(x) || 0;
    if (!n) continue;
    hit++;
    pool.set(x, n - 1);
  }
  return hit / a.length;
}

/**
 * 把「只是搬家 / 合并 / 拆分」的老 hunk 数据迁到新 hunkId（就地改 store）。
 * @param {object} store 评审产物（hunks/contexts/threads/findings/comments/flowcharts 均按 hunkId 索引）
 * @param {Array} files 本轮解析出的文件（decorateHunks 之后；rename 认 status/oldPath）
 * @returns {{moved: Array<{from:string,to:string,file:string,kind:string}>, removed: string[],
 *            conflicts: string[], kept: Array<{from:string,file:string,ratio:number,why:string}>,
 *            expanded: Array<{from:string,to:string,file:string}>}}
 *   moved = 已迁移（kind = moved/merged/split）；removed = 确实消失（调用方清理）；
 *   conflicts = 新锚点已有数据、老数据被丢弃；kept = 有重叠但对不上，**保留数据不删**，按过时处理；
 *   expanded = 新 hunk 夹带了旧数据未覆盖的变更行：说明仍须重跑，用户数据已迁到新锚点
 */
function relocateOrphans(store, files) {
  const out = { moved: [], removed: [], conflicts: [], kept: [], expanded: [] };
  if (!store || !Array.isArray(files)) return out;
  const currentIds = new Set(hunkIdsOf(files));

  // 当前 diff 的索引：指纹 → 尚未被认领的新 hunkId；以及「旧路径 → 新路径」的重命名别名
  const index = new Map();
  const aliasOf = new Map();      // 新路径 → 旧路径（rename）
  const pushIndex = (fp, item) => {
    if (!index.has(fp)) index.set(fp, []);
    index.get(fp).push(item);
  };
  const cur = [];
  for (const f of files) {
    if (f && f.status === 'R' && f.oldPath) aliasOf.set(String(f.path), String(f.oldPath));
    for (const h of f.hunks || []) {
      const item = { id: h.id, file: String(f.path), oldFile: String(f.oldPath || ''), lines: changedOnlyLines(h.diffText) };
      cur.push(item);
      pushIndex(hunkContentId(f.path, h), item);
      if (item.oldFile) pushIndex(hunkContentId(item.oldFile, h), item);   // 重命名：用旧路径也登记一次
    }
  }

  // 旧产物按文件汇总的变更行池：判断新 hunk 是否夹带了旧数据里从未出现过的新行。
  // 合并/拆分只能迁移「内容本来就有」的改动；新 hunk 比旧 hunk 多出新代码时必须重新评审，
  // 不能把旧说明当成已覆盖（否则 webhook 会误判 diff 指纹未变、不建任务）。
  const oldLinesByFile = new Map();
  for (const ctx of Object.values((store && store.contexts) || {})) {
    if (!ctx) continue;
    const f = String(ctx.file || '');
    if (!f) continue;
    const lines = changedOnlyLines(ctx.diffText || '');
    if (!lines.length) continue;
    if (!oldLinesByFile.has(f)) oldLinesByFile.set(f, []);
    oldLinesByFile.get(f).push(...lines);
  }

  // 孤儿候选 = 任一数据段里出现、但当前 diff 已没有的 id（含只有评论/发现、没有说明的改动）
  const orphans = [];
  const seen = new Set();
  for (const section of HUNK_DATA_SECTIONS) {
    for (const id of Object.keys((store && store[section]) || {})) {
      if (seen.has(id) || currentIds.has(id)) continue;
      seen.add(id);
      orphans.push(id);
    }
  }
  if (!orphans.length) return out;

  const claimedNew = new Set();
  const rebindHunkId = (arr, from, to) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) if (item && typeof item === 'object' && item.hunkId === from) item.hunkId = to;
  };
  const migrate = (from, to) => {
    let conflicted = false;
    for (const section of HUNK_DATA_SECTIONS) {
      const bag = store[section];
      if (!bag || bag[from] === undefined) continue;
      if (bag[to] === undefined) {
        bag[to] = bag[from];
        if (section === 'findings' || section === 'comments' || section === 'threads') rebindHunkId(bag[to], from, to);
      } else conflicted = true;    // 新锚点已有数据：保留新的
      delete bag[from];
    }
    if (conflicted) out.conflicts.push(from + '→' + to);
    return conflicted;
  };
  // 扩展 hunk：内容长出了新行，说明必须重跑，但用户的追问/评论/发现仍对齐到新锚点，避免“复核缺上下文”。
  const migrateUserData = (from, to) => {
    let conflicted = false;
    for (const section of ['threads', 'findings', 'comments']) {
      const bag = store[section];
      if (!bag || bag[from] === undefined) continue;
      if (bag[to] === undefined) {
        bag[to] = bag[from];
        rebindHunkId(bag[to], from, to);
      } else if (Array.isArray(bag[to]) && Array.isArray(bag[from])) {
        const moved = bag[from];
        rebindHunkId(moved, from, to);
        bag[to] = bag[to].concat(moved);
        conflicted = true;
      } else conflicted = true;
      delete bag[from];
    }
    if (conflicted) out.conflicts.push(from + '→' + to);
  };

  for (const from of orphans) {
    const ctx = (store.contexts && store.contexts[from]) || null;
    const note = (store.hunks && store.hunks[from]) || null;
    const file = String((ctx && ctx.file) || (note && note.file) || '');
    const text = String((ctx && ctx.diffText) || '');
    const oldLines = changedOnlyLines(text);
    if (!file || !text) { out.removed.push(from); continue; }

    // ① 位置移动（含重命名）：指纹完全一致
    let hit = null;
    for (const fp of [hunkContentId(file, text)]) {
      const list = index.get(fp) || [];
      hit = list.find(x => !claimedNew.has(x.id) && (x.file === file || x.oldFile === file)) || null;
      if (hit) break;
    }
    if (hit) {
      claimedNew.add(hit.id);
      migrate(from, hit.id);
      out.moved.push({ from, to: hit.id, file, kind: 'moved' });
      continue;
    }
    // 同文件候选（供下面两条规则用）
    const sameFile = cur.filter(x => (x.file === file || x.oldFile === file) && !claimedNew.has(x.id));
    if (!sameFile.length) { out.removed.push(from); continue; }

    // ② 合并：老改动的变更行被某个新 hunk 完全包含（两旧 → 一新）
    // 但仅当新 hunk 的所有变更行都能在旧产物里找到出处（没有新增代码行）才成立；
    // 否则是「旧改动 + 新改动」长在同一个 hunk 里（如 amend 往新文件追加函数），必须重新评审。
    const oldPool = oldLinesByFile.get(file) || [];
    const supersetCandidates = sameFile.filter(x => x.lines.length > oldLines.length && linesContained(oldLines, x.lines));
    const mergedInto = supersetCandidates.find(x => linesContained(x.lines, oldPool));
    if (mergedInto) {
      claimedNew.add(mergedInto.id);
      migrate(from, mergedInto.id);
      out.moved.push({ from, to: mergedInto.id, file, kind: 'merged' });
      continue;
    }
    const expandedInto = supersetCandidates[0];
    if (expandedInto) {
      claimedNew.add(expandedInto.id);
      migrateUserData(from, expandedInto.id);
      out.kept.push({
        from, file, ratio: +overlapRatio(oldLines, expandedInto.lines).toFixed(2),
        why: '内容新增了旧数据未覆盖的变更行，用户数据已对齐新锚点，旧说明保留为过时'
      });
      out.expanded.push({ from, to: expandedInto.id, file });
      continue;
    }
    // ③ 拆分：某个新 hunk 的变更行被老改动完全包含（一旧 → 两新）
    const splitInto = sameFile.find(x => x.lines.length < oldLines.length && linesContained(x.lines, oldLines));
    if (splitInto) {
      claimedNew.add(splitInto.id);
      migrate(from, splitInto.id);
      out.moved.push({ from, to: splitInto.id, file, kind: 'split' });
      continue;
    }
    // ④ 改写：有重叠但对不上 → **不删数据**，交给调用方按「过时」处理（保守，用户数据不丢）
    let best = { ratio: 0, item: null };
    for (const x of sameFile) {
      const r = overlapRatio(oldLines, x.lines);
      if (r > best.ratio) best = { ratio: r, item: x };
    }
    if (best.ratio >= 0.5) {
      out.kept.push({ from, file, ratio: +best.ratio.toFixed(2), why: '内容已改写但仍有重叠，保守保留旧数据' });
      continue;
    }
    out.removed.push(from);
  }
  return out;
}

module.exports = {
  parseUnifiedDiff, decorateHunks, liteFile, hunkIdsOf, fingerprintOf, staleInfo,
  hunkContentId, relocateOrphans, HUNK_DATA_SECTIONS,
  MAX_DIFF_LINES, BINARY_EXT_RE
};
