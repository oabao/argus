#!/usr/bin/env node
// scripts/rsi-dataset-import.js —— 把「人写的 CSV」变成 RSI 基准集（manifest + 条目 JSON）
//
// 为什么要有这个脚本（设计文档 8.1 的留白）：
//   金标清单里的 hunkId 是**内容派生**的（core/anchor.js：sha256(路径 + 规范化 hunk 头 + 变更行) 前 8 位），
//   人眼抄不出来、抄了也会错。所以标注方式定成：**人写看得见的东西（文件 + @@ 头），机器算 id**。
//   id 一律调平台同一份 computeHunkId 得到（INV-1 禁止第二份实现），不在这里复制算法。
//
// 用法：
//   node scripts/rsi-dataset-import.js --check                 # 只校验，不写盘
//   node scripts/rsi-dataset-import.js                         # 校验 + 写 data/rsi/datasets/
//   node scripts/rsi-dataset-import.js --src <dir> --out <dir> --owner owner:zhang
//
// 输入（<src>/）：
//   repos.csv  alias,path,split,note                        split ∈ {dev,holdout}，按仓库整仓切
//   gold.csv   alias,diffId,base,target,kind,file,hunkHeader,category,severity,note,source
//              kind ∈ {gold,key,空}；空＝只把该 diff 登记进基准集，不标金标
//              hunkHeader 可留空 —— 该文件只有一个 hunk 时自动匹配
//
// 输出（<out>/）：manifest.json + dev/<id>.json + holdout/<id>.json（结构见设计文档 8.1）
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const { parseUnifiedDiff, decorateHunks } = require(path.join(ROOT, 'app/src/core/diffparse'));
const { normalizeHeader } = require(path.join(ROOT, 'app/src/core/anchor'));

const SEVERITIES = ['blocker', 'major', 'minor', 'info'];
const CATEGORIES = ['bug', 'security', 'perf', 'correctness', 'compat', 'readability', 'test', 'doc'];
// 门槛取自设计文档 3.3.5 第 5 条与 M0 验收条件
const GATE = { minDevItems: 20, minGoldPerRepo: 30, minKeyPerRepo: 10 };

/* ---------------- 极简 CSV（支持双引号包裹、"" 转义、逗号、换行） ---------------- */
function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else q = false;
      } else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

let csvRepairs = 0;

// CSV 的经典坑：`@@ -1,2 +1,5 @@` 自带逗号，人一般不会加引号，于是被拆成三列。
// 只在**能唯一判定**时救援：仅把多出来的列并回 hunkHeader，且拼完必须仍长得像 @@ 头；
// 判定不了就原样返回，让下面的列错位报错 —— 宁可报错，也不能猜出个错的 hunkId。
function repairHunkHeader(cells, head) {
  const hi = head.indexOf('hunkheader');
  if (hi < 0 || cells.length <= head.length) return cells;
  const extra = cells.length - head.length;
  const joined = cells.slice(hi, hi + extra + 1).join(',');
  if (!/^@@[^@]*@@/.test(joined)) return cells;
  const out = cells.slice(0, hi).concat([joined], cells.slice(hi + extra + 1));
  return out.length === head.length ? out : cells;
}

function readCsv(file, need, errors) {
  if (!fs.existsSync(file)) {
    errors.push('缺少文件：' + path.basename(file) + '（可从 scripts/templates/rsi-dataset/ 复制）');
    return [];
  }
  const raw = parseCsv(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  const rows = [];
  let head = null;
  for (let i = 0; i < raw.length; i++) {
    let cells = raw[i].map(c => String(c == null ? '' : c).trim());
    if (!cells.length || cells.every(c => !c) || /^#/.test(cells[0])) continue;
    if (!head) {
      head = cells.map(c => c.toLowerCase().replace(/\s+/g, ''));
      const miss = need.filter(k => head.indexOf(k) < 0);
      if (miss.length) errors.push(path.basename(file) + ' 表头缺少列：' + miss.join(', '));
      continue;
    }
    if (cells.length > head.length) {
      const fixed = repairHunkHeader(cells, head);
      if (fixed !== cells) { cells = fixed; csvRepairs++; }
    }
    const o = { __line: i + 1 };
    head.forEach((h, k) => { o[h] = cells[k] || ''; });
    rows.push(o);
  }
  if (!head) errors.push(path.basename(file) + ' 是空的');
  return rows;
}

/* ---------------- 参数 ---------------- */
function parseArgs(argv) {
  const o = { src: '', out: '', owner: '', check: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--src') o.src = argv[++i] || '';
    else if (a === '--out') o.out = argv[++i] || '';
    else if (a === '--owner') o.owner = argv[++i] || '';
    else if (a === '--check') o.check = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error('未知参数：' + a + '（见 --help）');
  }
  return o;
}

function stable(v) {
  if (Array.isArray(v)) return v.map(stable);
  if (v && typeof v === 'object') {
    const o = {};
    Object.keys(v).sort().forEach(k => { o[k] = stable(v[k]); });
    return o;
  }
  return v;
}
const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

/* ---------------- git：取 diff 并算真实 hunkId ---------------- */
function gitDiff(repoPath, base, target) {
  return execFileSync('git', ['-C', repoPath, 'diff', base + '..' + target],
    { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

function indexDiff(repoPath, base, target) {
  const text = gitDiff(repoPath, base, target);
  const files = decorateHunks(parseUnifiedDiff(text));
  return { text, files, diffHash: 'sha256:' + sha256(text), hunks: files.reduce((n, f) => n + (f.hunks || []).length, 0) };
}

// 人写的是「哪个文件的 @@ 头」，这里换成真实 id；换不出来就把候选列给他改
function matchHunk(files, file, header) {
  const f = files.find(x => x.path === file || x.oldPath === file);
  if (!f) return { err: '该文件不在 diff 里' };
  const want = header ? normalizeHeader(header) : '';
  if (!want) {
    if (f.hunks.length === 1) return { hunk: f.hunks[0] };
    return { err: '该文件有 ' + f.hunks.length + ' 个 hunk，hunkHeader 不能留空', candidates: f.hunks.map(h => h.header) };
  }
  const h = f.hunks.find(x => normalizeHeader(x.header) === want);
  if (!h) return { err: 'hunkHeader 匹配不到', candidates: f.hunks.map(x => x.header) };
  return { hunk: h };
}

/* ---------------- 主流程 ---------------- */
function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.help) {
    console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 22).join('\n').replace(/^\/\/ ?/gm, ''));
    return 0;
  }
  const src = path.resolve(a.src || path.join(ROOT, 'data/rsi/datasets/_src'));
  const out = path.resolve(a.out || path.join(ROOT, 'data/rsi/datasets'));
  const errors = [], warnings = [];

  const repoRows = readCsv(path.join(src, 'repos.csv'), ['alias', 'path', 'split'], errors);
  const goldRows = readCsv(path.join(src, 'gold.csv'), ['alias', 'diffid', 'kind', 'file'], errors);

  // ---- 仓库 ----
  const repos = new Map();
  for (const r of repoRows) {
    const alias = r.alias || '';
    const split = (r.split || '').toLowerCase();
    if (!alias) { errors.push('repos.csv 第 ' + r.__line + ' 行：alias 不能为空'); continue; }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(alias)) errors.push('repos.csv 第 ' + r.__line + ' 行：alias「' + alias + '」只能含字母数字与 . _ -');
    if (split !== 'dev' && split !== 'holdout') errors.push('repos.csv 第 ' + r.__line + ' 行：split 必须是 dev 或 holdout，收到「' + r.split + '」');
    if (repos.has(alias)) errors.push('repos.csv 第 ' + r.__line + ' 行：alias「' + alias + '」重复（一个仓库只能有一个 split）');
    if (!r.path) errors.push('repos.csv 第 ' + r.__line + ' 行：path 不能为空');
    repos.set(alias, { alias, repoPath: r.path, split, note: r.note || '' });
  }

  // ---- 条目 + 金标 ----
  const items = new Map();   // alias \0 diffId
  const idOwner = new Map();
  let lastAlias = '';
  let lastDiffId = '';
  let goldCount = 0, keyCount = 0;

  for (const r of goldRows) {
    // 换仓库时把「沿用」清掉：否则新仓库的金标会挂到上一个仓库的 diff 上
    if (r.alias && r.alias !== lastAlias) { lastAlias = r.alias; lastDiffId = ''; }
    const alias = r.alias || lastAlias;
    const line = 'gold.csv 第 ' + r.__line + ' 行';
    if (!alias) { errors.push(line + '：alias 为空（首行必须填仓库 alias）'); continue; }
    const repo = repos.get(alias);
    if (!repo) { errors.push(line + '：alias「' + alias + '」不在 repos.csv 里'); continue; }
    const diffId = r.diffid || lastDiffId;
    if (r.diffid) lastDiffId = r.diffid;
    if (!diffId) { errors.push(line + '：diffId 为空（首行或换仓库后的第一行必须填）'); continue; }
    if (r.diffid) {
      if (idOwner.has(diffId) && idOwner.get(diffId) !== alias) {
        errors.push(line + '：diffId「' + diffId + '」已被仓库「' + idOwner.get(diffId) + '」占用');
        continue;
      }
      idOwner.set(diffId, alias);
    }

    const key = alias + '\u0000' + diffId;
    let it = items.get(key);
    if (!it) {
      it = { id: diffId, alias, base: '', target: '', keyChanges: [], goldFindings: [], lines: [] };
      items.set(key, it);
    }
    if (r.base) it.base = r.base;
    if (r.target) it.target = r.target;

    const kind = (r.kind || '').toLowerCase();
    if (!kind) { it.lines.push({ line: r.__line, kind: '' }); continue; }
    if (kind !== 'gold' && kind !== 'key') { errors.push(line + '：kind 只能是 gold / key（或留空）'); continue; }

    const file = r.file || '';
    if (!file) { errors.push(line + '：file 不能为空'); continue; }
    const note = r.note || '';
    if (!note) { errors.push(line + '：note 不能为空' + (kind === 'key' ? '（关键改动要写清为什么关键）' : '（要写清这处问题是什么）')); continue; }

    if (kind === 'gold') {
      const cat = (r.category || '').toLowerCase();
      const sev = (r.severity || '').toLowerCase();
      if (!cat) errors.push(line + '：gold 行必须有 category');
      else if (CATEGORIES.indexOf(cat) < 0) errors.push(line + '：category「' + r.category + '」不在允许集合里（' + CATEGORIES.join(' / ') + '）');
      if (!sev) errors.push(line + '：gold 行必须有 severity');
      else if (SEVERITIES.indexOf(sev) < 0) errors.push(line + '：severity 必须是 ' + SEVERITIES.join(' / '));
      if (!cat || !sev || CATEGORIES.indexOf(cat) < 0 || SEVERITIES.indexOf(sev) < 0) continue;
      goldCount++;
    } else {
      keyCount++;
    }
    it.lines.push({
      line: r.__line, kind, file,
      hunkHeader: r.hunkheader || '',
      category: (r.category || '').toLowerCase(),
      severity: (r.severity || '').toLowerCase(),
      note, source: r.source || ''
    });
  }

  // ---- 逐仓库取 diff、算 id ----
  const cache = new Map();
  for (const it of items.values()) {
    if (!it.base || !it.target) {
      errors.push('条目「' + it.id + '」缺少 base / target（每个 diffId 至少有一行要填）');
      continue;
    }
    const repo = repos.get(it.alias);
    if (!repo) continue;
    const ck = it.alias + '\u0000' + it.base + '\u0000' + it.target;
    let info = cache.get(ck);
    if (info === undefined) {
      try {
        info = indexDiff(repo.repoPath, it.base, it.target);
        if (!info.text.trim()) {
          errors.push('条目「' + it.id + '」：git diff ' + it.base + '..' + it.target + ' 是空的（分支写错，或两个分支没有差异）');
          info = null;
        }
      } catch (e) {
        const msg = String((e && e.stderr) || (e && e.message) || e).split('\n')[0].trim();
        errors.push('条目「' + it.id + '」：取 diff 失败（' + repo.repoPath + '）：' + msg + '　—— 金标必须锚在真实 diff 上，仓库不可达时拒绝生成');
        info = null;
      }
      cache.set(ck, info);
    }
    if (!info) { it.broken = true; continue; }
    it.diff = info;

    for (const l of it.lines) {
      if (!l.kind) continue;
      const m = matchHunk(info.files, l.file, l.hunkHeader);
      if (m.err) {
        errors.push('gold.csv 第 ' + l.line + ' 行：' + m.err + '（file=' + l.file + '）'
          + (m.candidates && m.candidates.length ? '\n      候选：' + m.candidates.join('  |  ') : ''));
        it.broken = true;
        continue;
      }
      if (l.kind === 'gold') {
        it.goldFindings.push({
          file: l.file, hunkId: m.hunk.id, category: l.category, severity: l.severity,
          note: l.note, source: l.source || '', hunkHeader: m.hunk.header
        });
      } else {
        it.keyChanges.push({ file: l.file, hunkId: m.hunk.id, why: l.note, hunkHeader: m.hunk.header });
      }
    }
  }

  // ---- 门槛（不阻断，写进 warnings） ----
  const devItems = [...items.values()].filter(it => (repos.get(it.alias) || {}).split === 'dev');
  const holdItems = [...items.values()].filter(it => (repos.get(it.alias) || {}).split === 'holdout');
  if (devItems.length < GATE.minDevItems) {
    warnings.push('dev 只有 ' + devItems.length + ' 个 diff（建议 ≥' + GATE.minDevItems + '）：可用 hunk 很可能不足 30，按 3.3.5 第 5 条只能写「方向性观察」，禁止出现百分比涨跌');
  }
  if (!holdItems.length) warnings.push('holdout 是空的：没有任何「提升」能通过留存集复现，结论最高只能到「方向性观察」');
  for (const repo of repos.values()) {
    const mine = [...items.values()].filter(it => it.alias === repo.alias);
    const g = mine.reduce((n, it) => n + it.goldFindings.length, 0);
    const k = mine.reduce((n, it) => n + it.keyChanges.length, 0);
    if (g < GATE.minGoldPerRepo) warnings.push(repo.alias + '：金标 ' + g + ' 条（建议 ' + GATE.minGoldPerRepo + '~50）：召回率分母偏小，单条变化就能带偏 3pt 以上');
    if (k < GATE.minKeyPerRepo) warnings.push(repo.alias + '：关键改动 ' + k + ' 处（建议 ' + GATE.minKeyPerRepo + '~20）：关键覆盖度会不稳');
    if (mine.length < 10) warnings.push(repo.alias + '：只有 ' + mine.length + ' 个 diff（建议 ≥10）：这个仓库上的结论基本是抽样噪声');
  }
  if (!a.owner) warnings.push('没有 --owner：manifest.approvedBy 写成未签署，按 4.3 B 档属于「未生效」，不能作为迭代基线');

  // ---- 报告 ----
  const ok = items.size;
  console.log('RSI 评测集导入');
  console.log('  src  ' + src);
  console.log('  out  ' + (a.check ? '（--check：不写盘）' : out));
  console.log('仓库 ' + repos.size + ' 个：' + [...repos.values()].map(r => r.alias + '(' + r.split + ')').join(' / ') || '（无）');
  console.log('条目 ' + ok + ' 个：dev ' + devItems.length + ' / holdout ' + holdItems.length);
  console.log('金标：gold ' + goldCount + ' 条 / key ' + keyCount + ' 处');
  const withGit = [...items.values()].filter(it => it.diff).length;
  console.log('diff 内容：已从 git 解析 ' + withGit + '/' + ok + ' 个（hunkId 由 core/anchor.js 计算，与平台同源）');
  if (csvRepairs) {
    warnings.push('有 ' + csvRepairs + ' 行的 hunkHeader 含未加引号的逗号（自动并回，已按 @@ 头校验）；建议按模板写成 "@@ -1,2 +1,5 @@"');
  }
  if (warnings.length) {
    console.log('\n⚠ 门槛提醒 ' + warnings.length + ' 条：');
    warnings.forEach(w => console.log('  - ' + w));
  }
  if (errors.length) {
    console.log('\n✗ 校验失败 ' + errors.length + ' 处：');
    errors.forEach(e => console.log('  - ' + e));
    console.log('\n没有写任何文件。改完 CSV 再跑一次。');
    return 1;
  }
  if (a.check) { console.log('\n✓ 校验通过（未写盘）'); return 0; }

  // ---- 写盘 ----
  const manifestPath = path.join(out, 'manifest.json');
  const now = process.env.RSI_DATASET_NOW || new Date().toISOString();
  const writes = [];
  for (const it of items.values()) {
    const split = (repos.get(it.alias) || {}).split;
    const body = {
      id: it.id,
      schema: 'rsi/datasetItem@1',
      repo: repos.get(it.alias).repoPath,
      repoAlias: it.alias,
      base: it.base,
      target: it.target,
      diffHash: it.diff.diffHash,
      files: it.diff.files.length,
      hunks: it.diff.hunks,
      keyHunkCount: it.keyChanges.length,
      keyChanges: it.keyChanges,
      goldFindings: it.goldFindings,
      goldNote: '由 scripts/rsi-dataset-import.js 从 _src/*.csv 生成；hunkId 由 core/anchor.js 计算',
      approvedBy: a.owner || 'owner:未签署',
      splitLocked: true
    };
    writes.push({ split, file: path.join(out, split, it.id + '.json'), body });
  }

  const core = {
    splitRule: 'by-repo-stratified',
    split: {
      dev: writes.filter(w => w.split === 'dev').map(w => path.basename(w.file, '.json')).sort(),
      holdout: writes.filter(w => w.split === 'holdout').map(w => path.basename(w.file, '.json')).sort()
    },
    items: writes.map(w => ({
      id: w.body.id, repoAlias: w.body.repoAlias, diffHash: w.body.diffHash,
      hunks: w.body.hunks, keyChanges: w.body.keyChanges, goldFindings: w.body.goldFindings
    })).sort((x, y) => (x.id < y.id ? -1 : 1))
  };
  const lockHash = 'sha256:' + sha256(JSON.stringify(stable(core)));
  // 内容没变就不算新版本：重复导入不该把 version 刷上去，否则历史结论会被无故标 stale
  let prev = null;
  if (fs.existsSync(manifestPath)) {
    try { prev = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch (e) { prev = null; }
  }
  const same = !!(prev && prev.lock && prev.lock.hash === lockHash);
  const version = same ? (prev.version || 1) : (((prev && prev.version) || 1) + 1);
  const createdAt = same && prev.createdAt ? prev.createdAt : now;
  const lockedAt = same && prev.lock && prev.lock.lockedAt ? prev.lock.lockedAt : now;
  const manifest = {
    schema: 'rsi/dataset@1',
    version,
    createdAt,
    approvedBy: a.owner || 'owner:未签署',
    splitRule: core.splitRule,
    counts: { dev: core.split.dev.length, holdout: core.split.holdout.length, repos: repos.size },
    split: core.split,
    lock: { hash: lockHash, lockedAt },
    generatedBy: 'scripts/rsi-dataset-import.js',
    warnings
  };

  for (const w of writes) {
    fs.mkdirSync(path.dirname(w.file), { recursive: true });
    fs.writeFileSync(w.file, JSON.stringify(w.body, null, 2) + '\n');
  }
  // 清掉上一版留下、本次不再生成的条目（金标删了但文件还在 = 考卷和清单不一致）
  const removed = [];
  for (const split of ['dev', 'holdout']) {
    const dir = path.join(out, split);
    if (!fs.existsSync(dir)) continue;
    const keep = new Set(writes.filter(w => w.split === split).map(w => path.basename(w.file)));
    for (const f of fs.readdirSync(dir)) {
      if (!/\.json$/.test(f) || keep.has(f)) continue;
      fs.unlinkSync(path.join(dir, f));
      removed.push(split + '/' + f);
    }
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

  console.log('\n✓ 已写入 ' + out);
  console.log('  manifest.json（version ' + manifest.version + '，lock ' + manifest.lock.hash.slice(0, 18) + '…）');
  console.log('  条目 ' + writes.length + ' 个：dev ' + manifest.counts.dev + ' / holdout ' + manifest.counts.holdout);
  if (removed.length) console.log('  清理旧条目 ' + removed.length + ' 个：' + removed.join(', '));
  return 0;
}

try {
  process.exit(main());
} catch (e) {
  console.error('异常：' + ((e && e.message) || e));
  process.exit(2);
}
