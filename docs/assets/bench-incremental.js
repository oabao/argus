// docs/bench-incremental.js —— 锚点增量重建机制实测（专利交底书 §5.4 数据源）
// 用法：node docs/bench-incremental.js
// 零外部依赖：只调用本机 git + 项目自己的 diffparse/cost 模块；不发起任何真实模型调用，
// token/费用采用与产品「成本评估」完全相同的口径（src/engine/cost.js：输入=字符数/3，输出=450/hunk）。
//
// 场景设计（模拟"评审期间持续推送"）：
//   R0  初次评审：main..feature 全量 diff，所有块都需生成（基线）
//   A   推送小改动：1 个文件改 3 行        → 期望：重算率很低
//   B   推送中改动：3 个文件各改一段        → 期望：重算率中等
//   C   推送较大改动：8 个文件             → 期望：重算率随改动面增长
//   D   同文件上下文位移：在某文件顶部加注释（不动已评审块的内容）→ 实测保守失效行为
//   E   撤回改动：把某文件的改动整个还原     → 期望：missing=0，orphan>0（消失态判定）
// 每场景输出：总块数 / missing / covered / orphan / 重算率 / 全量重建 vs 增量重建的 token 与费用估算 / 机制开销（ms）
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { parseUnifiedDiff, decorateHunks, staleInfo, hunkIdsOf } = require('../app/src/core/diffparse');
const { estimateFromFiles } = require('../app/src/engine/cost');

const REPO = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-bench-'));
const N_FILES = 30;      // 仓库文件数
const BIG_DIFF_FILES = 20; // feature 分支初始改动面（每文件 3 段 → ~60+ hunk）

function git(args) { return execFileSync('git', args, { cwd: REPO, encoding: 'utf8' }); }
function fpath(i) { return path.join(REPO, 'src', 'f' + String(i).padStart(2, '0') + '.js'); }
function relPath(i) { return 'src/f' + String(i).padStart(2, '0') + '.js'; }
function readLines(i) { return fs.readFileSync(fpath(i), 'utf8').split('\n'); }
function writeLines(i, lines) { fs.writeFileSync(fpath(i), lines.join('\n')); }
function commit(msg) { git(['add', '-A']); git(['commit', '-m', msg]); }

// 在文件的第 p 行附近替换 3 行（内容变化）
function editRegion(i, p, tag) {
  const ls = readLines(i);
  ls[p] = `// ${tag} changed A ${i}`;
  ls[p + 1] = `// ${tag} changed B ${i}`;
  ls[p + 2] = `// ${tag} changed C ${i}`;
  writeLines(i, ls);
}
// 在文件顶部插入注释（只位移，不动其它块的内容）
function insertTop(i, tag) {
  const ls = readLines(i);
  ls.splice(0, 0, `// ${tag} inserted top 1`, `// ${tag} inserted top 2`);
  writeLines(i, ls);
}

function parseDiff() {
  const diffText = git(['diff', 'main...feature']);
  return decorateHunks(parseUnifiedDiff(diffText));
}

// 模拟产物存储：给一批 hunk 生成假产物（只记键，token 用 cost 模块估算）
function simulateProducts(store, files) {
  for (const f of files) for (const h of f.hunks) store.hunks[h.id] = { text: 'ai 说明占位' };
  const ids = hunkIdsOf(files);
  store.meta = { diffFingerprint: fingerprint(ids), generatedAt: new Date().toISOString() };
}
function fingerprint(ids) {
  return require('crypto').createHash('sha256').update([...ids].sort().join(','), 'utf8').digest('hex').slice(0, 16);
}

function bench(label, fn) {
  const files = parseDiff();
  const stale = staleInfo({ hunks: store.hunks, meta: store.meta }, files);
  const cur = files.map(f => ({ ...f, hunks: f.hunks })); // 当前全量
  const missingSet = new Set(stale.missing);
  const incremental = cur
    .map(f => ({ path: f.path, hunks: f.hunks.filter(h => missingSet.has(h.id)) }))
    .filter(f => f.hunks.length);

  // 机制开销：解析 + 锚点 + 三态比对（不含 git 本身），重复 20 次取均值
  let ns = 0;
  for (let k = 0; k < 20; k++) {
    const t0 = process.hrtime.bigint();
    const fl = parseDiff();
    staleInfo({ hunks: store.hunks, meta: store.meta }, fl);
    ns += Number(process.hrtime.bigint() - t0);
  }
  const mechMs = (ns / 20 / 1e6).toFixed(2);

  const estFull = estimateFromFiles(cur, 'explain');
  const estInc = estimateFromFiles(incremental, 'explain');
  const rate = stale.total ? (stale.missingCount / stale.total * 100).toFixed(1) : '0.0';
  const savedTok = estFull.totalIn + estFull.totalOut - estInc.totalIn - estInc.totalOut;
  const savedPct = (estFull.totalIn + estFull.totalOut) ? (savedTok / (estFull.totalIn + estFull.totalOut) * 100).toFixed(1) : '0.0';

  rows.push({
    label,
    total: stale.total, missing: stale.missingCount, covered: stale.covered, orphan: stale.orphanCount,
    rate: rate + '%',
    fullTok: estFull.totalIn + estFull.totalOut, incTok: estInc.totalIn + estInc.totalOut,
    fullCost: estFull.estCost, incCost: estInc.estCost, savedPct: savedPct + '%',
    fullFiles: estFull.fileCount, incFiles: estInc.fileCount,
    mechMs
  });
  if (fn) fn(); // 先记录本场景，再施加下一场景的改动
  simulateProducts(store, files); // 增量重建：只补 missing（等效于全量标记覆盖）
}

// ---------- 构造仓库 ----------
execFileSync('git', ['init', '-b', 'main', REPO], { stdio: 'pipe' });
git(['config', 'user.email', 'bench@argus.local']);
git(['config', 'user.name', 'bench']);
fs.mkdirSync(path.join(REPO, 'src'), { recursive: true });
for (let i = 1; i <= N_FILES; i++) {
  const ls = [];
  for (let l = 1; l <= 120; l++) ls.push('// file ' + i + ' line ' + l);
  writeLines(i, ls);
}
commit('init');

git(['checkout', '-b', 'feature']);
// feature 初始大改动：20 个文件 × 3 段 + 新增 2 个文件 + 删除 1 个文件
for (let i = 1; i <= BIG_DIFF_FILES; i++) { editRegion(i, 10, 'feat'); editRegion(i, 50, 'feat'); editRegion(i, 90, 'feat'); }
for (const i of [28, 29]) { // 新增两个文件
  fs.writeFileSync(fpath(i).replace('.js', '-new.js'), Array.from({ length: 60 }, (_, k) => '// new file ' + i + ' line ' + k).join('\n') + '\n');
}
fs.unlinkSync(fpath(30)); // 删除一个文件
commit('feature big diff');

// ---------- 逐场景测量 ----------
const store = { hunks: {}, meta: null };
const rows = [];

bench('R0 初次评审（基线）', () => {
  editRegion(1, 60, 'pushA'); commit('push A: 1 file');
});
bench('A 小推送（1 文件）', () => {
  editRegion(2, 20, 'pushB'); editRegion(3, 40, 'pushB'); editRegion(4, 70, 'pushB'); commit('push B: 3 files');
});
bench('B 中推送（3 文件）', () => {
  for (const i of [5, 6, 7, 8, 9, 10, 11, 12]) editRegion(i, 25, 'pushC');
  commit('push C: 8 files');
});
bench('C 较大推送（8 文件）', () => {
  insertTop(13, 'pushD'); commit('push D: 同文件顶部插入注释（位移）');
});
bench('D 同文件上下文位移', () => {
  // 还原 14 号文件的 feature 改动（撤回）
  const base = git(['show', 'main:src/f14.js']);
  fs.writeFileSync(fpath(14), base);
  commit('push E: 撤回一个文件的改动');
});
bench('E 撤回改动（消失态）');

// ---------- 汇总输出 ----------
const w = (s, n) => String(s).padEnd(n, '　'.length === 1 ? n : n); // 简单等宽
console.log('\n== 锚点增量重建实测（仓库：30 文件；feature 初始 diff ≈ ' + rows[0].total + ' hunk）==\n');
console.log('场景 | 总块数 | 需重建 | 直接复用 | 已消失 | 重算率 | 全量token | 增量token | 节省 | 全量调用文件数 | 增量调用文件数 | 机制开销ms');
for (const r of rows) {
  console.log([r.label, r.total, r.missing, r.covered, r.orphan, r.rate, r.fullTok, r.incTok, r.savedPct, r.fullFiles, r.incFiles, r.mechMs].join(' | '));
}

const jsonOut = { repoFiles: N_FILES, baseDiffHunks: rows[0].total, priceModel: '输入=字符数/3、输出=450/hunk；单价 ¥2/¥8 每百万 token', rows };
fs.writeFileSync(path.join(__dirname, 'bench-incremental-result.json'), JSON.stringify(jsonOut, null, 2));
console.log('\n明细已写入 docs/bench-incremental-result.json；临时仓库：' + REPO + '（可手动删除）');
