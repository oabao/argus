'use strict';
const { fingerprintOf } = require('../../app/src/core/diffparse');
const head = 'a'.repeat(40), base = 'b'.repeat(40), now = '2026-12-12T12:00:00.000Z';
const hid = '11111111', tid = '22222222', repo = 'gitlab-mr:gli_aaaaaaaa:7!3';
const fp = fingerprintOf([hid, tid]);
const pos = (path, line) => ({ path, line, revision: head });
const codeRef = pos('src/order.js', 10), testRef = pos('test/order.js', 20);

function judgments(prefix, grade, behavior = hid) {
  const levels = { C: 0, B: 1, 'B+': 2, A: 3 };
  return [1, 2, 3].map(i => ({
    criterionId: prefix + '-' + i, behavior, outcome: i <= levels[grade] ? 'met' : 'violated',
    evidenceRefs: [prefix === 'TEST' ? testRef : codeRef, ...(i === 3 ? [{ artifactId: 'ci/independent', revision: head }] : [])],
    independent: i === 3, decisionSource: 'human', confirmedBy: 'reviewer',
    reason: '核对场景 ' + i + ' 的目标状态', runId: 'run-' + i, section: '§2'
  }));
}
function fixture(code = 'A', testing = 'A') {
  return { repo, base: 'main', target: 'topic', mr: { iid: '3', projectId: '7', instanceId: 'gli_aaaaaaaa', lastCommit: head },
    diffSnapshot: { headSha: head, baseSha: base, diffFingerprint: fp },
    meta: { headSha: head, baseSha: base, diffIds: [tid, hid], diffFingerprint: fp, findingsAt: now,
      findingsFailures: { total: 2, failed: 0, unchecked: 0, reasons: [], files: [] } },
    contexts: { [hid]: { file: codeRef.path, header: '@@ -10,1 +10,1 @@', diffText: '-return 0\n+return 1' },
      [tid]: { file: testRef.path, header: '@@ -20,0 +20,1 @@', diffText: '+assert.equal(order(), 1)' } },
    hunks: { [hid]: { body: '返回订单结果', file: codeRef.path, sourceHeadSha: head },
      [tid]: { body: '断言订单结果', file: testRef.path, sourceHeadSha: head } },
    findingStates: { [hid]: 'fresh', [tid]: 'fresh' }, findings: {}, comments: {},
    ratingEvidence: { headSha: head, diffFingerprint: fp, scope: { behaviors: [hid], keyFiles: [codeRef.path] },
      criteriaResults: [...judgments('CODE', code), ...judgments('TEST', testing)],
      testRuns: [1, 2, 3].map(i => ({ id: 'run-' + i, headSha: head, artifactId: 'ci/result-' + i, result: 'passed',
        path: testRef.path, line: testRef.line, assertion: '核对订单结果与最终状态', actual: 1,
        scenario: ['main', 'boundary', 'integration'][i - 1], independent: i === 3 })) } };
}
function issue(severity, patch = {}) {
  return { id: 'f1', hunkId: hid, title: '订单写入影响', fv: 1, status: 'adopted', severity,
    verification: { status: 'confirmed' }, evidence: '目标实现受影响',
    confirmation: { status: 'confirmed', authorized: true, project: repo, by: 'reviewer', at: now, revision: 1,
      headSha: head, applicableToTarget: true, unresolved: true, severity, reason: '目标版本复核',
      contract: '单次写入', trigger: '请求重试', impact: '重复写入', evidenceRefs: [codeRef], ...patch } };
}

module.exports = { fixture, judgments, issue, head, base, now, hid, tid, fp, repo, codeRef, testRef };
