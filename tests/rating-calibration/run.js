'use strict';
const assert = require('node:assert/strict');
const engine = require('../../app/src/rating/ratingEngine');
const cases = require('./cases');

function check(id, r, expected) {
  const projection = { overall: r.overall, dimensions: Object.fromEntries(r.dimensions.map(d => [d.id, d.finalGrade])),
    confidence: r.confidence.level, gates: r.gatesHit.map(g => g.gateId + ':' + g.scope),
    status: r.status, disposition: r.mergeDisposition, facts: r.formalIssues.length,
    sources: r.formalIssues.reduce((n,f) => n + f.sources.length, 0),
    version: r.profileVersion, threshold: r.profileSnapshot.explanationThreshold };
  const actual = Object.fromEntries(Object.keys(expected).map(k => [k, projection[k]]));
  assert.deepStrictEqual(actual, expected, id + '\n期望 ' + JSON.stringify(expected) + '\n实际 ' + JSON.stringify(actual));
}
async function runCases(selected = cases, { generateRating, appendRating } = engine) {
  const failures = [];
  for (const c of selected) {
    const { store, profile, now, next } = await c.input();
    const first = generateRating({ store, profile, now });
    const results = [[c.id, first, c.expected]];
    if (c.nextExpected) {
      let history = appendRating(store, first);
      const second = generateRating({ store: history, profile: next, now });
      history = appendRating(history, second);
      results.push([c.id + '/new', second, c.nextExpected],
        [c.id + '/archived', history.ratingHistory.find(r => r.ratingId === first.ratingId), c.expected]);
    }
    for (const [id, rating, expected] of results) {
      try { check(id, rating, expected); }
      catch (e) {
        if (!(e instanceof assert.AssertionError)) throw e;
        failures.push({ id, message: e.message });
      }
    }
  }
  return failures;
}
if (require.main === module) {
  runCases().then(failures => {
    console.log(JSON.stringify({ cases: cases.length, failures }));
    process.exitCode = failures.length ? 1 : 0;
  }).catch(e => { console.error(e); process.exitCode = 2; });
}
module.exports = { runCases };
