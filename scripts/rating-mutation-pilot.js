// 仅校准集在隔离副本里拒绝了可执行的变体才算 killed。基线、定位或加载错误单列。
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const engine = 'ratingEngine.js';
const mutations = [
  { id: 'core-max', file: engine, edits: [['minimum(code.finalGrade, testing.finalGrade)',
    'grades[Math.max(grades.indexOf(code.finalGrade), grades.indexOf(testing.finalGrade))]']] },
  { id: 'ignore-cap', file: engine, edits: [['const final = minimum(grade, ...hits.map(g => g.cap));', 'const final = grade;']] },
  { id: 'skip-plus', file: engine, edits: [['if (allMet(applicable[1])) baseGrade', 'baseGrade']] },
  { id: 'skip-comment-auth', file: 'ratingEvidence.js', edits: [
    ["c?.status === 'confirmed' && c.authorized === true && c.project", "c?.status === 'confirmed' && c.project"],
    ["c.status === 'confirmed' && c.authorized === true &&", "c.status === 'confirmed' && (kind === 'comment' || c.authorized === true) &&"]
  ] },
  { id: 'unrated-c', file: engine, edits: [["status === 'unrated' ? null : baseGrade", "status === 'unrated' ? 'C' : baseGrade"]] },
  { id: 'include-domain', file: engine, edits: [['minimum(code.finalGrade, testing.finalGrade)',
    "minimum(code.finalGrade, testing.finalGrade, ...dimensions.filter(d => !['code','testing','designDoc'].includes(d.id)).map(d => d.finalGrade))"]] }
];
function applyMutation(source, mutation) {
  for (const [before, after] of mutation.edits) {
    if (source.split(before).length !== 2) throw new Error(mutation.id + ' 的变异位置不唯一或已变化');
    source = source.replace(before, () => after);
  }
  return source;
}
function runSuite(dir) {
  const result = spawnSync(process.execPath, [path.join(dir, 'tests/rating-calibration/run.js')], {
    cwd: dir, encoding: 'utf8', timeout: 30000 });
  if (result.error || ![0,1].includes(result.status)) throw new Error(result.error?.message || result.stderr || '校准进程中断');
  const { cases, failures } = JSON.parse(result.stdout);
  if (!cases || !Array.isArray(failures) || Boolean(result.status) !== Boolean(failures.length)) throw new Error('校准结果无效');
  return failures;
}
function pilot() {
  const temp = fs.realpathSync(os.tmpdir());
  const relative = path.relative(fs.realpathSync(root), temp);
  if (!(relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))) {
    throw new Error('请将系统临时目录设在工作区外');
  }
  const dir = fs.mkdtempSync(path.join(temp, 'argus-rating-mutants-'));
  const rows = [];
  try {
    // 明列评级引擎的运行时依赖。无 HTTP、数据库、应用配置或工作区写入。
    for (const name of ['app/src/rating', 'tests/rating-calibration', ...[
      'core/anchor','core/diffparse','core/pathfilter','core/contract','core/versions','engine/flowchart','gitlab/identity'
    ].map(n => 'app/src/' + n + '.js')]) {
      const dest = path.join(dir, name);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.cpSync(path.join(root, name), dest, { recursive: true, dereference: true });
    }
    const baseline = runSuite(dir);
    if (baseline.length) throw new Error('未变异基线失败\n' + baseline.map(f => f.message).join('\n'));
    for (const m of mutations) {
      const relative = path.join('app/src/rating', m.file), dest = path.join(dir, relative);
      const original = fs.readFileSync(dest, 'utf8');
      fs.writeFileSync(dest, applyMutation(original, m));
      const failures = runSuite(dir);
      rows.push({ mutation: m.id, result: failures.length ? 'killed' : 'survived', cases: failures.map(f => f.id).join(', ') });
      fs.writeFileSync(dest, original);
    }
    console.table(rows);
    const survived = rows.filter(r => r.result === 'survived').length;
    console.log('killed ' + (rows.length - survived) + ' / survived ' + survived);
    return survived ? 1 : 0;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
if (require.main === module) {
  try { process.exitCode = pilot(); } catch (e) { console.error(e.message); process.exitCode = 2; }
}
module.exports = { mutations, applyMutation };
