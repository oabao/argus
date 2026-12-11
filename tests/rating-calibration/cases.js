// 每个 input 返回一份独立的目标修订及其证据。expected 是人工标注，不从引擎导出。
'use strict';
const { fixture, judgments, issue, hid, tid, head, codeRef, now } = require('./fixture');
const { STANDARD } = require('../../app/src/rating/ratingPolicy');
const { createProfiles } = require('../../app/src/rating/ratingProfiles');
const { changeConfirmation } = require('../../app/src/rating/ratingEvidence');

const core = (code, testing, designDoc = null) => ({ code, testing, designDoc });
function expected(overall, dimensions, confidence = 'high', gates = [], extra = {}) {
  return { overall, dimensions, confidence, gates, ...extra };
}
function source(edit, code, testing) {
  return () => {
    const store = fixture(code, testing);
    edit?.(store);
    return { store, now };
  };
}
function comments(store, count, authorized) {
  store.comments[hid] = Array.from({ length: count }, (_, i) => ({ id: 'review-' + i, via: 'human',
    hunkId: hid, type: 'blocking', status: 'published', createdAt: now, body: '重放时订单写入两次' }));
  for (const comment of store.comments[hid]) {
    changeConfirmation(store, { hunkId: hid, commentId: comment.id, severity: 'blocker', reason: '重放破坏单次写入约定' }, 'qa', now);
    comment.confirmation.authorized = authorized;
  }
}
async function versions() {
  const tables = new Map();
  function table(name) {
    if (!tables.has(name)) tables.set(name, new Map());
    return tables.get(name);
  }
  const registry = createProfiles({ get: (c,id) => table(c).get(id), list: c => [...table(c).values()],
    put: (c,row) => table(c).set(row.id, row) }, () => Date.parse(now));
  const draft = { profileId: 'orders', name: '订单标准', dimensions: STANDARD.dimensions.filter(d => d.core).map(d => ({
    id: d.id, clauses: d.criteria.map((c,i) => ({ id: c.id, level: ['min','plus','best'][i],
      description: c.description, appliesWhen: c.applicability, evidenceRequired: c.evidenceRequired }))
  })), gates: [{ id: 'G07', threshold: 50 }] };
  draft.dimensions.push({ id: 'security', clauses: [{ id: 'SEC-1', level: 'min', description: '订单只能读取一次',
    appliesWhen: { fileGlobs: ['src/**'] }, evidenceRequired: '目标版本对应位置' }] });
  await registry.save(draft, 'admin');
  const first = await registry.publish({ profileId: 'orders', reason: '采用 50% 说明阈值' }, 'admin');
  await registry.save({ ...draft, gates: [{ id: 'G07', threshold: 100 }] }, 'admin');
  return [first, await registry.publish({ profileId: 'orders', reason: '全部说明齐备' }, 'admin')];
}
async function domainInput() {
  const store = fixture();
  store.ratingEvidence.criteriaResults.push({ criterionId: 'SEC-1', behavior: hid, outcome: 'met',
    reason: '复查目标实现位置', confirmedBy: 'qa', decisionSource: 'human', evidenceRefs: [codeRef] });
  const [profile, next] = await versions();
  return { store, profile, now, next };
}

module.exports = [
  { id: 'core-a-b', input: source(null, 'A', 'B'), expected: expected('B', core('A','B')) },
  { id: 'core-b-b', input: source(null, 'B', 'B'), expected: expected('B', core('B','B')) },
  { id: 'plus-all', input: source(null, 'B+', 'B+'), expected: expected('B+', core('B+','B+')) },
  { id: 'plus-one-missing', input: source(s => {
    const behavior = 'order-retry';
    s.ratingEvidence.scope.behaviors.push(behavior);
    const runs = s.ratingEvidence.testRuns.map(r => ({ ...r, behavior, id: r.id + '-retry' }));
    s.ratingEvidence.testRuns.push(...runs);
    const second = [...judgments('CODE', 'A', behavior), ...judgments('TEST', 'A', behavior)
      .map(row => ({ ...row, runId: row.runId + '-retry' }))];
    s.ratingEvidence.criteriaResults.push(...second.filter(j => j.criterionId !== 'CODE-2'));
  }), expected: expected('B', core('B','A'), 'medium') },
  { id: 'best-independent', input: source(s => { s.ratingEvidence.testRuns[2].independent = false; }),
    expected: expected('B+', core('A','B+'), 'medium') },
  { id: 'best-all', input: source(), expected: expected('A', core('A','A')) },
  { id: 'major-owned', input: source(s => { s.findings[hid] = [issue('major', { dimension: 'code' })]; }),
    expected: expected('B', core('B','A'), 'high', ['G05:overall','G05:code']) },
  { id: 'blocker', input: source(s => { s.findings[hid] = [issue('blocker')]; }),
    expected: expected('C', core('A','A'), 'high', ['G01:overall'], { disposition: '阻断合并' }) },
  { id: 'g06-key', input: source(s => { Object.assign(s.meta.findingsFailures, { failed: 1, files: [{ path: codeRef.path }] }); }),
    expected: expected('B', core('A','A'), 'low', ['G06:overall']) },
  { id: 'g07-notes', input: source(s => { delete s.hunks[tid]; }),
    expected: expected('B', core('A','A'), 'low', ['G07:overall']) },
  { id: 'unknown-min', input: source(s => { s.ratingEvidence.testRuns = []; }),
    expected: expected(null, core('A',null), 'unrated', [], { status: 'unrated' }) },
  { id: 'voluntary-doc', input: source(s => {
    s.kbReferences = [{ id: 'adr', type: 'architecture', authority: 'normative', status: 'active', version: '3',
      headSha: head, actuallyRead: true, sections: ['§2'] }];
    s.ratingEvidence.criteriaResults.push(...judgments('DOC', 'C', 'adr'));
  }), expected: expected('A', core('A','A','C')) },
  { id: 'mandatory-adr', input: source(s => { s.ratingEvidence.scope.triggers = ['authorizationBoundary']; }),
    expected: expected('A', core('A','A'), 'high', ['G10:process'], { disposition: '待补验' }) },
  { id: 'domain-separate', input: domainInput,
    expected: expected('A', { code: 'A', testing: 'A', security: 'B' }) },
  { id: 'domain-cannot-lift', input: async () => {
    const input = await domainInput();
    input.store.ratingEvidence.criteriaResults.find(row => row.criterionId === 'CODE-1').outcome = 'violated';
    return input;
  }, expected: expected('C', { code: 'C', testing: 'A', security: 'B' }) },
  { id: 'comments-dedup', input: source(s => comments(s, 2, true)),
    expected: expected('C', core('A','A'), 'high', ['G01:overall'], { facts: 1, sources: 2 }) },
  { id: 'comment-unauthorized', input: source(s => comments(s, 1, false)),
    expected: expected('A', core('A','A'), 'medium', [], { facts: 0 }) },
  { id: 'history-version', input: async () => {
    const input = await domainInput();
    delete input.store.hunks[tid];
    return input;
  }, expected: expected('A', { code: 'A', testing: 'A', security: 'B' }, 'medium', [], { version: 1, threshold: 50 }),
  nextExpected: expected('B', { code: 'A', testing: 'A', security: 'B' }, 'low', ['G07:overall'], { version: 2, threshold: 100 }) }
];
