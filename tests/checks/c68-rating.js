// M3 通过真实评级入口验算；API 直接调用 handleApi，使用临时产物，无模型、网络或邮件依赖。
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createRunner, makeRepo } = require('../lib/harness');
const { STANDARD } = require('../../app/src/rating/ratingPolicy');
const { generateRating, appendRating } = require('../../app/src/rating/ratingEngine');
const { ensureStoreShape } = require('../../app/src/core/contract');
const { fingerprintOf } = require('../../app/src/core/diffparse');
const { buildMarkdown, buildReportMd, buildReportHtml } = require('../../app/src/report/report');
const { LocalFsArtifactStore } = require('../../app/src/storage/artifactStore');
const { S3ArtifactStore } = require('../../app/src/storage/s3store');
const { createApi } = require('../../app/src/http/api');

const R = createRunner('c68 代码走读评级 P0 / P1-A');
const { fixture, judgments, issue, head, base, now, hid, tid, fp, codeRef, testRef } = require('../rating-calibration/fixture');
const grade = store => generateRating({ store, now });

async function scenario(name, work) {
  try { await work(); R.check(name, true); }
  catch (e) { R.check(name, false, e.stack); }
}

async function main() {
  R.begin();
  await scenario('四档 4×4 组合；旧权重字段、独立文档均无法抵消最低等级', () => {
    const grades = ['C', 'B', 'B+', 'A'];
    for (const [i, c] of grades.entries()) for (const [j, t] of grades.entries()) {
      const s = fixture(c, t);
      s.weights = { code: 0.99, testing: 0.01 };
      const r = grade(s);
      assert.deepEqual([r.code, r.testing, r.baseGrade, r.overall], [c, t, grades[Math.min(i,j)], grades[Math.min(i,j)]]);
      assert.equal(r.confidence.level, 'high');
      assert.deepEqual(r.gatesHit, []);
      assert.equal(r.profileSnapshot.explanationThreshold, 100);
    }
    assert(Object.isFrozen(STANDARD.dimensions[0].criteria[0]));
    assert.throws(() => generateRating({ store: fixture(), now, profile: { ...STANDARD, weight: 0.5 } }), /绑定/);
  });
  await scenario('正式风险 G01–G05、跨域 major、并列决定项与不可评级阻断', () => {
    const s = fixture();
    s.findings[hid] = [issue('major', { dimension: 'code' })];
    let r = grade(s);
    assert.deepEqual([r.overall, r.code, r.testing, r.baseGrade], ['B','B','A','B']);
    assert.deepEqual(r.gatesHit.map(g => [g.gateId,g.scope,g.before,g.after]), [
      ['G05','overall','B','B'], ['G05','code','A','B'] ]);
    delete s.findings[hid][0].confirmation.dimension;
    r = grade(s);
    assert.deepEqual([r.overall, r.baseGrade], ['B','A']);
    const blocked = fixture();
    blocked.findings[hid] = [issue('blocker')];
    assert.deepEqual([grade(blocked).baseGrade, grade(blocked).overall, grade(blocked).mergeDisposition], ['A', 'C', '阻断合并']);
    s.findings[hid].push({ ...issue('blocker', { contract: '可恢复', riskEvidence: {
      severeSecurity: { affectedDomain: 'tenant' }, irrecoverableDataLoss: { recoveryChecked: true },
      breakingContract: { consumer: 'v1', noMigration: true, noCompatibility: true } } }), id: 'f2' });
    r = grade(s);
    assert.deepEqual([r.baseGrade,r.overall,r.mergeDisposition], ['A','C','阻断合并']);
    assert.equal(r.formalIssues.length, 2);
    assert.deepEqual(r.gatesHit.filter(g => g.gradeDecisive).map(g => g.gateId), ['G01','G02','G03','G04']);
    s.ratingEvidence.testRuns = [];
    r = grade(s);
    assert.deepEqual([r.overall,r.status,r.mergeDisposition], [null,'unrated','阻断合并']);
  });
  await scenario('授权、来源修订、目标、处置和证据同时成立；原创评论与 AI 来源按事实归并', () => {
    const s = fixture();
    const good = issue('major');
    const manual = { ...good, id: 'c1', revision: 1, type: 'blocking', status: 'published',
      body: '私有评论', via: 'human', confirmation: { ...good.confirmation, adopted: true } };
    s.comments[hid] = [manual];
    assert.equal(grade(s).formalIssues[0].origin, 'human_comment');
    s.findings[hid] = [good];
    const both = grade(s);
    assert.equal(both.formalIssues.length, 1);
    assert.equal(both.formalIssues[0].sources.length, 2);
    s.comments = {};
    for (const change of [{ status: 'draft' }, { status: 'dismissed' }, { verification: { status: 'refuted' } },
      { verification: { status: 'need_confirm' } }, { resolvedAt: now }, { confirmation: null, actedAt: now, actedBy: 'reviewer' },
      { fv: 2 }, ...[{ authorized: false }, { project: 'other' }, { by: '' }, { reason: '' }, { at: 'invalid' },
        { headSha: base }, { unresolved: false }, { applicableToTarget: false }, { evidenceRefs: [] }].map(c => ({
        confirmation: { ...good.confirmation, ...c } }))]) {
      s.findings[hid] = [{ ...good, ...change }];
      assert.equal(grade(s).formalIssues.length, 0, JSON.stringify(change));
    }
    s.findings[hid] = [{ ...good, confirmation: null, commentId: 'mirror' }];
    s.comments[hid] = [{ ...manual, id: 'mirror', confirmation: null, via: 'ai' },
      { ...manual, id: 'q', confirmation: null, type: 'question' }];
    assert.equal(grade(s).pendingCandidates.length, 2);
    s.findings = {};
    s.comments[hid] = [manual, { id: 'reply', parentId: 'c1', status: 'resolved', hunkId: hid }];
    assert.equal(grade(s).formalIssues.length, 0);
  });
  await scenario('完整性、取消、关键/非关键失败、未知与证实违反、全失败和三个零分母', () => {
    const s = fixture();
    s.findings[hid] = [{ ...issue('blocker'), status: 'draft' }];
    let r = grade(s);
    assert.deepEqual([r.overall,r.status,r.confidence.level], ['A','complete','medium']);
    s.findings = {};
    const failures = { total: 2, failed: 1, unchecked: 0, reasons: [{ text: '超时', count: 1 }], files: [{ path: codeRef.path }] };
    s.meta.findingsFailures = failures;
    r = grade(s);
    assert.deepEqual([r.overall,r.status,r.confidence.level], ['B','incomplete','low']);
    assert.deepEqual(r.completeness.keyFiles, { success: 0, total: 1, ratio: 0 });
    assert.equal(r.gatesHit[0].gateId, 'G06');
    s.ratingEvidence.scope.keyFiles = [];
    r = grade(s);
    assert.equal(r.overall, 'A');
    assert.equal(r.confidence.level, 'low');
    s.meta.findingsFailures = { ...failures, total: 2, failed: 0, unchecked: 2, canceled: true, files: [] };
    assert.equal(grade(s).overall, null);
    s.meta.findingsFailures = { ...failures, failed: 2, files: [{ path: codeRef.path }, { path: testRef.path }] };
    assert.equal(grade(s).confidence.level, 'unrated');
    s.meta.findingsFailures = { ...failures, failed: 0, files: [] };
    s.ratingEvidence.scope.exclusions = [hid,tid].map(hunkId => ({ scope: 'hunks', hunkId, reason: '已登记排除' }));
    r = grade(s);
    assert.equal(r.completeness.hunks.ratio, null);
    assert.equal(r.confidence.level, 'high');
    assert.equal(r.completeness.keyFiles.ratio, null);
    s.ratingEvidence.scope.exclusions = [];
    s.hunks[hid].versions = [{ v: 1, body: '旧版本' }, { v: 2, body: '生成失败' }];
    Object.assign(s.hunks[hid], { bodyV: 2, body: '生成失败' });
    r = grade(s);
    assert.equal(r.inputSnapshot.notes[hid].version, 2);
    assert.equal(r.gatesHit[0].gateId, 'G07');
    assert.deepEqual([r.completeness.hunks.success,r.completeness.hunks.total,r.overall], [1,2,'B']);
    delete s.hunks[tid];
    assert.equal(grade(s).completeness.hunks.total, 2);
    assert.equal(grade({}).completeness.files.ratio, null);
    assert.equal(grade({}).status, 'unrated');
    s.ratingEvidence.scope.behaviors = [];
    assert.equal(grade(s).overall, null);
  });
  await scenario('仅跑一个 hunk 的检查不会把同文件其他失败或未运行的改动算成成功', () => {
    const s = fixture();
    s.meta.findingsFailures = { total: 1, failed: 0, unchecked: 0, files: [], hunkIds: [tid] };
    s.findingStates[hid] = 'pending';
    const r = grade(s);
    assert.equal(r.completeness.files.success, 1);
    assert.deepEqual(r.completeness.missingKeyFiles, [codeRef.path]);
    assert.equal(r.overall, 'B');
  });
  await scenario('实际断言、运行修订、测试建议及强制检查 G08/G09 分开判定', () => {
    const s = fixture();
    delete s.ratingEvidence.criteriaResults;
    s.ratingEvidence.testRuns = [];
    s.testAdvice = '建议运行所有测试，预计通过';
    let r = grade(s);
    assert.equal(r.testing, null);
    assert.equal(r.inputSnapshot.assertions[0].line, 20);
    s.ratingEvidence.testRuns.push({ id: 'pipeline', scenario: 'main', behavior: hid, path: testRef.path, line: 20,
      headSha: head, artifactId: 'result.xml#42', assertion: '返回值等于 1', result: 'failed', expected: 1, actual: 2,
      assertionEvaluated: true, implementationRefs: [codeRef], contract: '返回 1' });
    r = grade(s);
    assert.deepEqual([r.code,r.testing,r.overall,r.confidence.level], ['C','B','C','medium']);
    const native = fixture();
    native.testRuns = structuredClone(s.ratingEvidence.testRuns);
    delete native.ratingEvidence;
    assert.deepEqual([grade(native).code, grade(native).testing], ['C', 'B']);
    s.ratingEvidence.testRuns[0].headSha = base;
    assert.equal(grade(s).testing, null);
    const replayed = fixture();
    replayed.ratingEvidence.testRuns.forEach(run => { run.scenario = 'main'; });
    assert.equal(grade(replayed).testing, 'B');
    const t = fixture();
    t.ratingEvidence.scope.checklist = [
      { id: 'case', kind: 'keyTest', status: 'verifiedMissing', confirmedBy: 'reviewer', evidenceRefs: [testRef], required: true },
      { id: 'condition', kind: 'keyPremise', status: 'unknown', evidenceRefs: [codeRef] }];
    r = grade(t);
    assert.deepEqual([r.code,r.testing,r.mergeDisposition], ['B','B','待补验']);
    assert.deepEqual(r.gatesHit.map(g => g.gateId), ['G08','G09']);
  });
  await scenario('实际引用 normative 设计章节才参与；低档自愿文档独立，必需 ADR 待补验', () => {
    const s = fixture();
    s.meta.kbUsed = 20;
    assert.equal(grade(s).dimensions[2].applicability, 'notApplicable');
    const doc = { id: 'adr', type: 'architecture', authority: 'normative', status: 'active', version: '3',
      headSha: head, actuallyRead: true, sections: ['§2'] };
    s.kbReferences = [doc];
    s.ratingEvidence.criteriaResults.push(...judgments('DOC', 'C', 'adr'));
    let r = grade(s);
    assert.deepEqual([r.designDoc,r.overall,r.confidence.level], ['C','A','high']);
    s.ratingEvidence.scope.triggers = ['authorizationBoundary'];
    r = grade(s);
    assert.deepEqual([r.overall,r.mergeDisposition,r.gatesHit[0].gateId], ['A','待补验','G10']);
    Object.assign(doc, { adr: true, reviewed: true });
    assert.equal(grade(s).gatesHit.length, 0);
    for (const invalid of [{ actuallyRead: false }, { sections: [] }, { status: 'deprecated' }, { headSha: base }, { authority: 'reference' }]) {
      s.kbReferences = [{ ...doc, ...invalid }];
      assert.equal(grade(s).designDoc, null);
      assert.equal(grade(s).gatesHit[0].gateId, 'G10');
    }
  });
  await scenario('纯函数不改输入；冻结版本、指纹与 FIFO，失配拒绝', () => {
    let s = fixture();
    const input = JSON.stringify(s);
    const first = grade(s);
    assert.deepEqual(first, grade(s));
    assert.equal(JSON.stringify(s), input);
    assert.equal(ensureStoreShape({}).rating, null);
    s = appendRating(s, first);
    const frozen = JSON.stringify(s.ratingHistory[0]);
    s.hunks[hid].body = '编辑后的说明';
    for (let n = 0; n < 4; n++) {
      const next = grade(s);
      assert.equal(next.supersedes, s.rating.ratingId);
      assert.notEqual(next.ratingId, s.rating.ratingId);
      s = appendRating(s, next);
    }
    assert.equal(JSON.stringify(s.ratingHistory[0]), frozen);
    s = appendRating(s, grade(s));
    assert.equal(s.ratingHistory.length, 5);
    assert(!s.ratingHistory.some(r => r.ratingId === first.ratingId));
    assert.equal(JSON.stringify(first), frozen);
    s.meta.diffFingerprint = 'different';
    assert.throws(() => grade(s), /指纹/);
    s.meta.diffFingerprint = fp;
    s.mr.lastCommit = base;
    assert.throws(() => grade(s), /修订/);
  });
  await scenario('三种报告按同一快照展示，离线 HTML 转义正文且无第二个候选合并建议', () => {
    const s = fixture();
    s.findings[hid] = [issue('blocker'), { ...issue('major'), id: 'f2', title: '<候选>', status: 'draft' }];
    s.rating = grade(s);
    for (const report of [buildMarkdown(s), buildReportMd(s), buildReportHtml(s)]) {
      for (const text of ['代码走读评级', 'C 不合格', '正式问题（1）', '未确认候选（1', 'G01', 'src/order.js:10', '阻断合并', 'code-walkthrough-v1']) assert(report.includes(text), text);
      assert(!report.includes('<候选>'));
      assert(report.indexOf('代码走读评级') < report.indexOf('返回订单结果'));
      assert(!report.includes('建议修复后合并'));
    }
    s.ratingEvidence.testRuns = [];
    s.rating = grade(s);
    assert(buildReportMd(s).includes('不可评级'));
    assert(buildReportHtml(s).includes('不可评级'));
    delete s.rating;
    assert(!buildMarkdown(s.meta,s.hunks).includes('代码走读评级'));
    assert(!buildReportHtml(s).includes('代码走读评级'));
  });
  await apiCases();
  process.exitCode = R.done() ? 1 : 0;
}

async function apiCases() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c68-'));
  const artifacts = new LocalFsArtifactStore(dir);
  const key = '1'.repeat(16), other = '2'.repeat(16);
  const jobs = [];
  const queue = { listByKey: async k => jobs.filter(j => j.payload.key === k) };
  const { JsonFileRepo } = require('../../app/src/storage/metadata');
  const meta = new JsonFileRepo(dir);
  const deps = { artifacts, meta, queue, config: {}, llm: {}, kb: {}, agent: {}, auth: { enabled: true },
    now: () => Date.parse(now), site: { get: () => ({ codeDir: path.join(dir,'repos') }), getDataDir: () => dir } };
  const api = createApi(deps);
  const call = async (method, url, body = {}, role = 'developer', guest = false) => {
    const res = { writeHead() {}, end() {} };
    await api.handleApi({ method, url, headers: {}, _guest: guest }, res, url.split('?')[0], body, { username: role, role });
    return res._runlogRes;
  };
  try {
    await scenario('API 权限、队列、404/409、历史快照、匿名和跨仓库读取，以及脱敏邮件预览', async () => {
      const s = fixture();
      const token = 'SENSITIVE-fixture-never-copy';
      s.comments[hid] = [{ id: 'secret', status: 'published', type: 'blocking', body: token, hunkId: hid }];
      s.findings[hid] = [{ ...issue('major', { reason: token, owner: token }), title: token }];
      s.hunks[tid].body += ' ' + token;
      artifacts.saveReview(key, s);
      artifacts.saveReview(other, { repo: path.join(dir, 'private'), contexts: {}, hunks: {} });
      assert.equal((await call('GET','/api/rating?key=' + other, {}, 'viewer')).status, 403);
      assert.equal((await call('GET','/api/rating?key=' + key, {}, 'viewer', true)).status, 403);
      assert.equal((await call('POST','/api/rating/generate', { key }, 'viewer')).status, 403);
      assert.equal((await call('POST','/api/rating/mail/preview', { key }, 'viewer')).status, 403);
      assert.equal((await call('POST','/api/rating/generate', { key: '0'.repeat(16) })).status, 404);
      assert.equal((await call('POST','/api/rating/generate?key=' + key, { key: '../bad' })).status, 400);
      const read = await call('GET','/api/rating?key=' + key, {}, 'viewer');
      assert.deepEqual(read.body, { rating: null, history: [], standard: STANDARD });
      assert.deepEqual((await call('GET','/api/rating/standard?version=v1', {}, 'viewer')).body.standard, STANDARD);
      assert.equal((await call('GET','/api/rating/standard?version=other')).status, 404);
      assert.equal((await call('POST','/api/rating/mail/preview', { key })).status, 404);
      for (const type of ['generate', 'findings']) {
        jobs.push({ id: type, type, status: 'running', payload: { key } });
        assert.equal((await call('POST','/api/rating/generate', { key })).status, 409);
        jobs.pop();
      }
      assert.equal(artifacts.loadReview(key).rating, undefined);
      const oldWriter = artifacts.loadReview(key);
      const r1 = await call('POST','/api/rating/generate', { key, overall: 'A' });
      assert.equal(r1.status, 200);
      assert.equal(r1.body.rating.overall, 'B');
      const firstId = r1.body.ratingId;
      const p1 = await call('POST','/api/rating/mail/preview', { key, ratingId: firstId });
      assert.equal(p1.status, 200);
      assert.equal(p1.body.snapshot.ratingId, firstId);
      assert(p1.body.subject.startsWith('[代码走读][B]'));
      for (const hidden of [token, codeRef.path, 'return 1', 'assert.equal']) assert(!JSON.stringify(p1.body).includes(hidden));
      assert.equal((await call('GET','/api/store?key=' + key, {}, 'viewer', true)).body.rating, null);
      oldWriter.findings = {}; oldWriter.comments = {};
      artifacts.saveReview(key, oldWriter);
      assert.deepEqual(artifacts.loadReview(key).rating, JSON.parse(JSON.stringify(r1.body.rating)));
      const concurrent = await Promise.all([1,2].map(() => call('POST','/api/rating/generate', { key })));
      assert(concurrent.every(x => x.status === 200));
      const latest = (await call('GET','/api/rating?key=' + key, {}, 'viewer')).body;
      assert.equal(latest.history.length, 3);
      assert.equal(latest.rating.overall, 'A');
      assert.equal(new Set(latest.history.map(h => h.ratingId)).size, 3);
      assert(!('inputSnapshot' in latest.history[0]));
      assert.equal((await call('GET',p1.body.snapshot.report, {}, 'viewer')).body.rating.ratingId, firstId);
      assert.deepEqual((await call('POST','/api/rating/mail/preview', { key, ratingId: firstId })).body, p1.body);
      assert.equal((await call('POST','/api/rating/mail/preview', { key, ratingId: 'unknown' })).status, 404);
      const edit = artifacts.loadReview(key);
      edit.ratingHistory[0].overall = 'C';
      artifacts.saveReview(key, edit);
      assert.equal(artifacts.loadReview(key).ratingHistory[0].overall, 'B');
      let stale = artifacts.loadReview(key);
      stale.meta.diffFingerprint = 'mismatch';
      artifacts.saveReview(key, stale);
      assert.equal((await call('POST','/api/rating/generate', { key })).status, 409);
      assert.equal(artifacts.loadReview(key).ratingHistory.length, 3);
    });
    await scenario('本地 git 重新解析 ref，在待评审分支前进后拒绝使用旧指纹生成', async () => {
      const local = makeRepo({ 'a.js': 'a\n' }, { change: { files: { 'a.js': 'b\n' } } });
      try {
        const target = local.git('rev-parse','feature').trim();
        const { decorateHunks, parseUnifiedDiff } = require('../../app/src/core/diffparse');
        const files = decorateHunks(parseUnifiedDiff(local.git('diff','main...feature')));
        const hunk = files[0].hunks[0];
        artifacts.saveReview(other, { repo: local.dir, base: 'main', target: 'feature',
          contexts: { [hunk.id]: { file: 'a.js', header: hunk.header, diffText: hunk.diffText } },
          meta: { headSha: target, diffFingerprint: fingerprintOf([hunk.id]) } });
        assert.equal((await call('POST','/api/rating/generate', { key: other })).status, 200);
        local.git('branch','-f','feature','main');
        assert.equal((await call('POST','/api/rating/generate', { key: other })).status, 409);
      } finally { local.rm(); }
    });
    await scenario('S3 条件写拒绝过期生成，早读的普通写入保留已经追加的评级', async () => {
      const storage = new S3ArtifactStore({ endpoint: 'http://unused.invalid', bucket: 'test', accessKey: 'x', secretKey: 'x' }, dir);
      let raw = JSON.stringify(fixture()), version = 1;
      storage.client = {
        async get() { return { body: Buffer.from(raw), etag: String(version) }; },
        async put(k, body, headers) {
          if (headers['If-Match'] !== String(version)) throw Object.assign(new Error('stale'), { upstreamStatus: 412 });
          raw = body;
          return { etag: String(++version) };
        }
      };
      const early = await storage.loadReview(key);
      const source = await storage.loadReview(key);
      const r = grade(source);
      await storage.saveReview(key, appendRating(source, r), { ratingParent: source });
      await assert.rejects(storage.saveReview(key, appendRating(early, grade(early)), { ratingParent: early }), { status: 409 });
      early.comments = {};
      await storage.saveReview(key, early);
      assert.equal((await storage.loadReview(key)).ratingHistory[0].ratingId, r.ratingId);
    });
    await templateCases(call, artifacts, meta);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
async function templateCases(call, artifacts, meta) {
  const key = '3'.repeat(16), projectKey = 'gli_aaaaaaaa:7';
  const api = (method, path, body = {}, role = 'admin') => call(method, path, body, role);
  const profiles = '/api/rating/profiles', audit = '/api/rating/audit';
  const draft = { profileId: 'payments', name: '支付走读', description: '订单服务',
    dimensions: STANDARD.dimensions.filter(d => d.core).map(d => ({ id: d.id, clauses: d.criteria.map((c,i) => ({
      id: c.id, description: c.description, level: ['min','plus','best'][i], appliesWhen: c.applicability, evidenceRequired: c.evidenceRequired
    })) })), gates: [{id: 'G07', threshold: 50}], changeSummary: '支付域最低条款', reason: '试行' };
  const sec = { id: 'security', clauses: [{id: 'SEC-1', level: 'min', appliesWhen: {fileGlobs: ['auth/**']},
    description: '授权边界经过验证', evidenceRequired: '授权测试或已确认的反例'}] };
  draft.dimensions.push(sec);
  const save = d => api('POST',profiles + '/draft', d);
  const publish = () => api('POST',profiles + '/publish', {profileId: draft.profileId, reason: '复核完成'});
  const bind = (scope, version) => api('POST',profiles + '/bind', {scope, projectKey, profileId: draft.profileId, version, reason: '采用此版'});
  const unbind = scope => api('POST',profiles + '/unbind', {scope, projectKey});
  const generate = async () => {
    const r = await api('POST','/api/rating/generate',{key});
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.rating;
  };
  await scenario('内置模板只读兜底，管理员发布校验逐项拒绝，viewer 无写入或审计权限', async () => {
    assert.deepEqual(meta.list('ratingProfiles'), []);
    const list = await api('GET',profiles,{},'viewer');
    assert.equal(list.body.profiles[0].profileId, STANDARD.id);
    assert.deepEqual(meta.list('ratingProfiles'), []);
    for (const op of ['draft','publish','bind','unbind']) assert.equal((await api('POST',profiles + '/' + op,draft,'viewer')).status,403);
    assert.equal((await api('GET',audit,{},'reviewer')).status,403);
    for (const [edit, reason] of [
      [d => d.dimensions.shift(), /核心维度/], [d => d.dimensions[0].clauses.pop(), /优秀/],
      [d => d.dimensions[2].clauses[0].level = 'plus', /最低/],
      [d => d.dimensions.push({id:'other',clauses:[]}), /未知.*维度/],
      [d => d.gates.push({id:'G01',cap:'A'}), /固定字段.*cap/],
      [d => d.gates.push({id:'G11'}), /未知.*闸门/], [d => d.gates[0].threshold = 101, /阈值/],
      [d => d.weight = 1, /weight/], [d => d.gradeScale = {min:80}, /gradeScale/],
      [d => d.dimensions[0].clauses[0].appliesWhen = {candidateProbability:[1]}, /Probability/]
    ]) {
      const d = structuredClone(draft);
      edit(d);
      // 已有或手工导入的坏草稿也必须经过发布端的完整校验。
      const { reason: ignored, ...fields } = d;
      meta.put('ratingDrafts', { id:d.profileId, ...fields });
      const result = await publish();
      assert.equal(result.status,400);
      assert.match(result.body.error,reason);
      assert.equal(meta.list('ratingProfiles').length,0);
    }
    assert.equal((await save({...draft,weight:1})).status,400);
    assert.equal((await save(draft)).status,200);
    assert.equal((await publish()).body.profile.version,1);
    const v1 = (await api('GET','/api/rating/standard?profileId=payments&version=1')).body.standard;
    const { contentHash, ...content } = v1;
    assert.match(contentHash,/^[a-f0-9]{64}$/);
    const { profileHash } = require('../../app/src/rating/ratingProfiles');
    assert.equal(profileHash(content),contentHash);
    assert.equal(profileHash(Object.fromEntries(Object.entries(content).reverse())),contentHash);
    assert.equal(v1.id,'payments@v1');
    const incomplete = structuredClone(draft);
    incomplete.dimensions[2].clauses[0].appliesWhen = {fileGlobs:['src/**/*.js'],fileRoles:['code'],keywords:['return']};
    assert.equal((await save(incomplete)).status,200);
    assert.equal((await publish()).body.profile.version,2);
    assert.deepEqual((await api('GET','/api/rating/standard?profileId=payments&version=1')).body.standard,v1);
    assert.deepEqual((await api('GET',profiles,{},'viewer')).body.drafts,[]);
    assert.equal((await api('GET',profiles)).body.drafts.length,1);
  });
  await scenario('项目 > 实例 > 内置，领域缺口和不适用独立；旧快照与正式风险闸门', async () => {
    const s = fixture();
    artifacts.saveReview(key,s);
    assert.equal((await generate()).profileSnapshot.bindingSource,'builtin');
    assert.equal((await bind('instance',1)).status,200);
    const first = await generate();
    assert.equal(first.profileSnapshot.bindingSource,'instance');
    assert.equal(first.overall,'A');
    assert.equal(first.dimensions[2].applicability,'notApplicable');
    const partial = artifacts.loadReview(key);
    const note = partial.hunks[tid];
    delete partial.hunks[tid];
    artifacts.saveReview(key,partial);
    const threshold = await generate();
    assert.equal(threshold.overall,'A');
    assert.equal(threshold.confidence.level,'medium');
    assert.ok(!threshold.gatesHit.some(g => g.gateId === 'G07'));
    const restored = artifacts.loadReview(key);
    restored.hunks[tid] = note;
    artifacts.saveReview(key,restored);
    assert.equal((await bind('project',2)).status,200);
    assert.deepEqual(JSON.parse(JSON.stringify((await api('GET',profiles,{},'viewer')).body.bindings)),{instance:null,projects:{}});
    const next = await generate();
    assert.equal(next.profileSnapshot.bindingSource,'project');
    assert.equal(next.dimensions[2].criteriaResults[0].outcome,'unknown');
    assert.equal(next.dimensions[2].finalGrade,null);
    assert.equal(next.overall,'A');
    assert.deepEqual(next.confidence,first.confidence);
    const frozen = (await api('GET','/api/rating?key=' + key + '&ratingId=' + first.ratingId)).body.rating;
    assert.deepEqual(frozen,JSON.parse(JSON.stringify(first)));
    const mail = await api('POST','/api/rating/mail/preview',{key,ratingId:first.ratingId});
    const standardLink = await api('GET',mail.body.snapshot.standard);
    assert.equal(standardLink.body.standard.contentHash,first.profileSnapshot.contentHash);
    for (const [severity,expected,gate] of [['major','B','G05'],['blocker','C','G01']]) {
      const source = artifacts.loadReview(key);
      source.ratingEvidence.criteriaResults.push(...(severity === 'major' ? [{criterionId:'SEC-1', behavior:hid,
        outcome:'met', reason:'复核授权用例', decisionSource:'human', confirmedBy:'qa', evidenceRefs:[codeRef]}] : []));
      source.findings[hid] = [issue(severity)];
      artifacts.saveReview(key,source);
      const rated = await generate();
      assert.equal(rated.dimensions[2].finalGrade,'B');
      assert.equal(rated.overall,expected);
      assert.ok(rated.gatesHit.some(g => g.gateId === gate));
    }
    const evidence = artifacts.loadReview(key);
    const formal = evidence.rating.formalIssues[0];
    const judgment = evidence.ratingEvidence.criteriaResults.find(r => r.criterionId === 'SEC-1');
    Object.assign(judgment,{outcome:'violated',factIds:[formal.factId],evidenceRefs:[]});
    artifacts.saveReview(key,evidence);
    assert.equal((await generate()).dimensions[2].finalGrade,'C');
    const removed = artifacts.loadReview(key);
    removed.findings = {};
    artifacts.saveReview(key,removed);
    const lostFact = await generate();
    assert.deepEqual([lostFact.dimensions[2].finalGrade,lostFact.overall],[null,'A']);
    assert.equal((await bind('project',1)).status,200);
    const before = artifacts.loadReview(key).rating.ratingId;
    const id = 'project:' + projectKey;
    meta.put('ratingBindings',{id,profileId:draft.profileId,version:99});
    assert.equal((await api('POST','/api/rating/generate',{key})).status,409);
    assert.equal(artifacts.loadReview(key).rating.ratingId,before);
    assert.equal((await unbind('project')).status,200);
    const version = meta.get('ratingProfiles','payments@v1');
    meta.put('ratingProfiles',{...version,algorithmVersion:'unknown'});
    assert.equal((await api('POST','/api/rating/generate',{key})).status,409);
    meta.put('ratingProfiles',version);
    assert.equal((await generate()).profileSnapshot.bindingSource,'instance');
    assert.equal((await unbind('instance')).status,200);
    assert.equal((await generate()).profileSnapshot.bindingSource,'builtin');
    assert.equal((await api('POST',profiles + '/bind',{scope:'project',profileId:'payments',version:1,reason:'绑定'})).status,400);
    // 本地路径不能在 JSON 文件名里因下划线转义碰撞；同项目中另一 MR 使用相同解析键。
    const { createProfiles, projectKeyOf } = require('../../app/src/rating/ratingProfiles');
    const registry = createProfiles(meta);
    assert.equal(projectKeyOf({...s,mr:{...s.mr,iid:4}}),projectKey);
    const localKey = projectKeyOf({repo:'/team/a/b'});
    assert.equal(localKey,'repo:/team/a/b');
    assert.equal((await api('POST',profiles + '/bind',{scope:'project',projectKey:localKey,profileId:'payments',version:2,reason:'本地仓库'})).status,200);
    assert.equal((await registry.resolve({repo:'/team/a/b'})).profile.version,2);
    assert.equal((await registry.resolve({repo:'/team/a_b'})).bindingSource,'builtin');
    const rows = (await api('GET',audit)).body.audit;
    for (const action of ['draft','publish','bind','rollback','unbind']) {
      assert.ok(rows.some(r => r.action === action && r.actor === 'admin' && Object.keys(r.diff).length));
    }
  });
  await scenario('评论确认幂等、冻结目标、去重和可审计撤销，保留原文、解决状态与既有评级', async () => {
    const s = fixture();
    const comment = {id:'manual',hunkId:hid,body:'重试重复扣款',createdAt:now,status:'published',type:'blocking',via:'human'};
    s.comments[hid] = [comment,{...comment,id:'duplicate'}];
    artifacts.saveReview(key,s);
    const body = {key,hunkId:hid,commentId:'manual',reason:'复查重试触发两次扣款',severity:'blocker'};
    const confirm = '/api/comments/confirm', revoke = '/api/comments/unconfirm';
    for (const endpoint of [confirm,revoke]) assert.equal((await api('POST',endpoint,body,'viewer')).status,403);
    assert.equal((await api('POST',confirm,{...body,reason:''},'reviewer')).status,400);
    const accepted = (await api('POST',confirm,{...body,by:'forged'},'reviewer')).body.comment;
    assert.deepEqual(accepted.confirmation.target,{base, head, fingerprint:fp});
    assert.equal(accepted.confirmation.project,projectKey);
    assert.equal(accepted.confirmation.by,'reviewer');
    assert.deepEqual((await api('POST',confirm,body,'admin')).body.comment,accepted);
    assert.equal((await api('POST',confirm,{...body,commentId:'duplicate'},'reviewer')).status,200);
    const rated = await generate();
    assert.equal(rated.formalIssues.length,1);
    assert.equal(rated.formalIssues[0].sources.length,2);
    assert.equal(rated.formalIssues[0].origin,'human_comment');
    assert.equal(rated.overall,'C');
    const staleWriter = artifacts.loadReview(key);
    const guestRead = await call('GET','/api/comments?key=' + key,{},'viewer',true);
    assert.ok(!JSON.stringify(guestRead.body).includes(body.reason));
    for (const commentId of ['manual','duplicate']) {
      const r = (await api('POST',revoke,{...body,commentId},'reviewer')).body.comment;
      assert.equal(r.status,comment.status);
      assert.equal(r.body,comment.body);
      assert.equal(r.confirmation,null);
      assert.equal(r.confirmationHistory.length,1);
      assert.equal(r.confirmationHistory[0].revokedBy,'reviewer');
    }
    staleWriter.hunks[tid].body += ' · 后台说明';
    artifacts.saveReview(key,staleWriter);
    assert.equal(artifacts.loadReview(key).comments[hid][0].confirmation,null);
    assert.equal((await generate()).formalIssues.length,0);
    assert.deepEqual(artifacts.loadReview(key).findings,{});
    assert.equal((await api('GET','/api/rating?key=' + key + '&ratingId=' + rated.ratingId)).body.rating.formalIssues.length,1);
    const mirrored = artifacts.loadReview(key);
    mirrored.comments[hid][0].via = 'ai';
    mirrored.findings[hid] = [{...issue('major'),commentId:'manual',confirmation:null}];
    artifacts.saveReview(key,mirrored);
    assert.equal((await api('POST',confirm,body,'reviewer')).status,200);
    const linked = await generate();
    assert.equal(linked.formalIssues.length,1);
    assert.equal(linked.formalIssues[0].origin,'ai');
    assert.deepEqual(linked.formalIssues[0].sources.map(r => r.kind).sort(),['comment','finding']);
    assert.ok(!linked.pendingCandidates.some(c => c.id === 'f1'));
    const refuted = artifacts.loadReview(key);
    refuted.findings[hid][0].verification.status = 'refuted';
    artifacts.saveReview(key,refuted);
    assert.equal((await generate()).formalIssues.length,0);
  });
}

main().catch(e => { console.error(e); process.exitCode = 1; });
