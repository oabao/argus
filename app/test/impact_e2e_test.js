// test/impact_e2e_test.js —— 增量影响判定的端到端证明（真实 git 仓库 → diffparse → analyzeImpact）
//
// 为什么单测之外还要这一条（这条口径**只能**在这里证明）：
//   「改了个数字也要判影响」需要同时成立三件事 ——
//     ① 从**真实 diff**（`git diff` 出来的 hunk 头、行号、上下文）能定位到那个函数；
//     ② 那个函数的行为变化被认出来（一个数字）；
//     ③ 靠函数名把引用方拉进检查重跑集，而把无关文件排除在外。
//   桩数据能把任意一条调通，但**三条一起**只有真仓库能证明。
//
// 断言口径：只写「用户看到产物怎么变」（哪些 hunk 进说明重跑集 / 检查重跑集 / 都不进），
// 不写中间变量 —— 中间变量改名不该让用例变红。
//
// 运行：node test/impact_e2e_test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const impact = require('../src/engine/impact');
const { parseUnifiedDiff, decorateHunks } = require('../src/core/diffparse');

let pass = 0;
let fail = 0;
let skip = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); } catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + (e && e.message ? e.message : e)); }
}

// ---------------------------------------------------------------------------
// 真实 git 仓库夹具
// ---------------------------------------------------------------------------
const SVC_BASE = [
  'function applyRate(x) {',
  '  if (x < 3) { return 1; }',
  '  return 2;',
  '}',
  'module.exports = { applyRate };'
];
const SVC_HEAD = [
  'function applyRate(x) {',
  '  if (x < 5) { return 1; }',          // ← 只改了一个数字
  '  return 2;',
  '}',
  'module.exports = { applyRate };'
];
const USE_BASE = [
  'const { applyRate } = require("./svc");',
  'function handler(x) {',
  '  return applyRate(x);',
  '}'
];
const USE_HEAD = [
  'const { applyRate } = require("./svc");',
  'function handler(x) {',
  '  // 只加了一行注释（引用方没变逻辑）',   // ← 内容变了，行为没变
  '  return applyRate(x);',
  '}'
];
const UNREL_BASE = [
  'function drawSomething() {',
  '  return 42;',
  '}'
];
const UNREL_HEAD = [
  'function drawSomething() {',
  '  return 43;',
  '}'
];

function git(cwd, args) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false'].concat(args), { cwd, encoding: 'utf8' });
}

function makeGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-ie2e-'));
  const write = (rel, lines) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, lines.join('\n') + '\n');
  };
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'qa@example.com']);
  git(dir, ['config', 'user.name', 'qa']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  write('src/svc.js', SVC_BASE);
  write('src/use.js', USE_BASE);
  write('src/unrelated.js', UNREL_BASE);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'base']);
  git(dir, ['branch', '-M', 'main']);
  git(dir, ['checkout', '-qb', 'feature']);
  write('src/svc.js', SVC_HEAD);
  write('src/use.js', USE_HEAD);
  write('src/unrelated.js', UNREL_HEAD);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'feature: 调阈值 + 补注释']);
  return {
    dir,
    diff: () => git(dir, ['diff', 'main...feature']),
    rm: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ } }
  };
}

/** 真实 diff → 平台同款 hunk 结构（id 用 anchor 的 hunkId，与生产一致） */
function hunksOf(diffText) {
  const files = decorateHunks(parseUnifiedDiff(diffText));
  const out = [];
  for (const f of files) {
    for (const h of f.hunks) {
      out.push({ id: h.id, file: f.path, header: h.header, diffText: String(h.diffText || '') });
    }
  }
  return out;
}

function diffFilesText(hunks) {
  // 用例里只按文件断言，出问题时打印人话
  return hunks.map(h => h.file).join('、');
}

// ---------------------------------------------------------------------------
console.log('增量影响判定端到端（真实 git 仓库）');

let gitOk = true;
try { execFileSync('git', ['--version'], { encoding: 'utf8' }); } catch (e) { gitOk = false; }
if (!gitOk) {
  console.log('  - 跳过：环境里没有 git（本用例需要真实 git 仓库）');
  skip = 1;
  console.log('\n结果：0 通过，0 失败，1 跳过');
  process.exit(0);
}

const repo = makeGitRepo();
try {
  const diffText = repo.diff();
  assert.ok(diffText && diffText.length > 0, '夹具没产出 diff');
  const hunks = hunksOf(diffText);
  const findHunk = (file) => hunks.find(h => h.file === file);

  const svcHunk = findHunk('src/svc.js');
  const useHunk = findHunk('src/use.js');
  const unrelHunk = findHunk('src/unrelated.js');

  // 造出「增量形态」：只有 svc.js 是明确变化的，另两处是本次 diff 里内容未变的候选改动
  const analysis = impact.analyzeImpact({
    hunks,
    changedIds: svcHunk ? [svcHunk.id] : [],
    repoPath: repo.dir
  });

  ok('E1 夹具成立：真实 diff 里三个文件各有一处改动（否则下面的断言没有意义）', () => {
    assert.ok(svcHunk, '缺 src/svc.js 的 hunk：' + diffFilesText(hunks));
    assert.ok(useHunk, '缺 src/use.js 的 hunk：' + diffFilesText(hunks));
    assert.ok(unrelHunk, '缺 src/unrelated.js 的 hunk：' + diffFilesText(hunks));
    assert.notStrictEqual(svcHunk.id, useHunk.id, '两处改动的锚点不能相同');
  });

  ok('E2 改函数内一个数字 → 该函数被定位、behaviorChanged=true（改了个数字也是行为变化）', () => {
    const unit = analysis.units.find(u => u.file === 'src/svc.js');
    assert.ok(unit, '应有一处判定单位落在 src/svc.js：' + JSON.stringify((analysis.units || []).map(u => u.file)));
    assert.strictEqual(unit.function, 'applyRate', '定位到函数而不是 hunk：' + unit.function);
    assert.strictEqual(unit.behaviorChanged, true, '一个数字也算行为变了');
    assert.ok(unit.kinds.includes('literal'), '要说清是字面量变化：' + JSON.stringify(unit.kinds));
    assert.ok(unit.locate.level <= 2, '真实 diff 里应能定位到函数（level 1/2），实际 ' + unit.locate.level + '/' + unit.locate.method);
    assert.ok(analysis.explain.includes(svcHunk.id), '说明要重跑：' + JSON.stringify(analysis.explain));
  });

  ok('E3 只加了一行注释的引用方（src/use.js）→ 进检查重跑集，不进说明重跑集', () => {
    assert.ok(analysis.check.includes(useHunk.id),
      '引用方要重新检查（它调用 applyRate，而 applyRate 的行为变了）：' + JSON.stringify(analysis.check));
    assert.ok(!analysis.explain.includes(useHunk.id),
      '说明只回答「这处 diff 做了什么」，它自己逻辑没变 → 不重写：' + JSON.stringify(analysis.explain));
  });

  ok('E4 无关文件（src/unrelated.js）→ 说明与检查都不进（这才叫「增量」）', () => {
    assert.ok(!analysis.explain.includes(unrelHunk.id), JSON.stringify(analysis.explain));
    assert.ok(!analysis.check.includes(unrelHunk.id),
      '无关改动不该被牵连：' + JSON.stringify(analysis.check));
  });

  ok('E5 判定记录与预期一致：1 个函数 / 1 个文件 / 盘上文件太少时比例闸门不参与 / 无安全阀', () => {
    const rec = analysis.record;
    assert.strictEqual(rec.changedFunctions, 1, '只有 src/svc.js 里的 applyRate 一个判定单位');
    assert.strictEqual(rec.changedFiles, 1);
    assert.strictEqual(rec.contractTouched, false, '改的是函数体内的数字，不是公共契约');
    assert.strictEqual(rec.ratioGate.applied, false,
      'MR/本地检出目录可见文件只有 3 个时，比例不能当闸门（否则 1/3 就全量）');
    assert.deepStrictEqual(rec.safeValveTriggered, [], '这一路不该命中任何安全阀');
    assert.strictEqual(analysis.inconclusive, false, '判得出来就不该说判不出来：' + analysis.reason);
    assert.strictEqual(rec.rebuilt.explain, 1);
    assert.strictEqual(rec.rebuilt.check, 2, 'svc + use 两处要重新检查');
  });

  ok('E6 传了可信的仓库文件数时，比例闸门照常参与（同一份 diff，阈值可生效）', () => {
    const withCount = impact.analyzeImpact({
      hunks, changedIds: [svcHunk.id], repoPath: repo.dir, repoFileCount: 100
    });
    assert.strictEqual(withCount.record.ratioGate.applied, true);
    assert.strictEqual(withCount.record.changedRatio, 0.01, '1 个文件 / 100 = 0.01');
    const tiny = impact.analyzeImpact({
      hunks, changedIds: [svcHunk.id], repoPath: repo.dir, repoFileCount: 100,
      config: { global: { maxChangedRatio: 0.005 } }
    });
    assert.strictEqual(tiny.strategy, 'full', '比例超阈值 → 直接全量');
    assert.ok(tiny.safeValves.some(v => /^8:/.test(v)), JSON.stringify(tiny.safeValves));
  });

  ok('E7 进度文案与判定一致（说明 1 处 / 检查 2 处），用户看得懂为什么多跑了一处', () => {
    const plan = impact.buildPlan({
      changed: [svcHunk.id], explain: analysis.explain, check: analysis.check,
      inconclusive: analysis.inconclusive, reason: analysis.reason,
      units: analysis.units, strategy: analysis.strategy, record: analysis.record
    });
    assert.ok(/1 处明确变化/.test(plan.summary), plan.summary);
    assert.ok(/说明重跑 1 处/.test(plan.summary) && /检查重跑 2 处/.test(plan.summary), plan.summary);
    assert.strictEqual(plan.strategy, 'cluster', '默认策略：' + plan.strategy);
  });

  ok('E8 反向：把「明确变化的」标错（把无关文件当变化）→ 判定必须跟着变（证明它真的在算，不是常量）', () => {
    const flipped = impact.analyzeImpact({
      hunks, changedIds: [unrelHunk.id], repoPath: repo.dir
    });
    const unit = flipped.units.find(u => u.file === 'src/unrelated.js');
    assert.ok(unit, '应有一处判定单位落在 src/unrelated.js');
    assert.strictEqual(unit.function, 'drawSomething', unit.function);
    assert.ok(flipped.explain.includes(unrelHunk.id));
    assert.ok(!flipped.check.includes(svcHunk.id),
      '改成无关文件后，svc.js 的改动不该再被牵连：' + JSON.stringify(flipped.check));
  });
} finally {
  repo.rm();
}

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败' + (skip ? '，' + skip + ' 跳过' : ''));
process.exit(fail ? 1 : 0);
