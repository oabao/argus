'use strict';
const fs = require('node:fs');
const Module = require('node:module');
const assert = require('node:assert/strict');
const { runCases } = require('../rating-calibration/run');
const cases = require('../rating-calibration/cases');
const { mutations, applyMutation } = require('../../scripts/rating-mutation-pilot');

async function main() {
  const failures = await runCases();
  assert.equal(failures.length, 0, failures.map(f => f.message).join('\n'));
  // 仅在内存加载一个已知变体，验证校准断言能杀死它。完整矩阵单独手动运行。
  const filename = require.resolve('../../app/src/rating/ratingEngine');
  const mutant = new Module(filename, module);
  mutant.filename = filename;
  mutant.paths = module.paths;
  mutant._compile(applyMutation(fs.readFileSync(filename, 'utf8'), mutations.find(m => m.id === 'core-max')), filename);
  const witness = cases.find(c => c.id === 'core-a-b');
  assert.deepEqual((await runCases([witness], mutant.exports)).map(f => f.id), [witness.id], '总体取高变异应被 A+B 契约检出');
  console.log(cases.length + ' 个评级校准案例通过，已知取高变异被检出');
}
main().catch(e => { console.error(e); process.exitCode = 1; });
