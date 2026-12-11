// 归档事务负责提供时钟和持久化。相同产物、标准、时刻得到相同结果。
'use strict';
const { STANDARD } = require('./ratingPolicy');
const { collectEvidence, collectIssues, targetOf, validRefs, conflict, digest } = require('./ratingEvidence');
const { isTestPath } = require('../engine/flowchart');
const { validateProfile } = require('./ratingProfiles');
const { domainScope, domainEvidence } = require('./ratingDomains');
const grades = STANDARD.gradeOrder;
const minimum = (...values) => values.includes(null) ? null : grades[Math.min(...values.map(v => grades.indexOf(v)))];

function groupBy(rows, key) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row[key])) groups.set(row[key], []);
    groups.get(row[key]).push(row);
  }
  return groups;
}

// 可复查的主路径运行本身就是判定来源。失败的行为断言仍能证明测试捕获了缺陷。
function mainPathObservation(data, records, testing) {
  const runs = records.filter(r => r.scenario === 'main' &&
    r.headSha && r.headSha === data.target.headSha && r.id && r.artifactId && r.assertion &&
    r.actual != null && r.expected != null && isTestPath(r.path) && Number.isInteger(r.line) && r.line > 0 &&
    ['passed', 'failed'].includes(r.result) && (r.result === 'passed' || r.assertionEvaluated === true));
  const observed = runs.find(r => r.result === 'failed') || runs[0];
  if (!observed) return null;
  const impl = validRefs(observed.implementationRefs, data.target);
  if (!testing && (!impl.length || !observed.contract || observed.assertionEvaluated !== true)) return null;
  return { outcome: testing || observed.result === 'passed' ? 'met' : 'violated', runId: observed.id,
    decisionSource: 'observation', reason: observed.assertion, evidenceRefs: [
      ...impl, { path: observed.path, line: observed.line, revision: observed.headSha },
      { artifactId: observed.artifactId, revision: observed.headSha }] };
}

// 运行成功只能支持它实际验证的场景。普通主路径结果不能重复引用为增强或独立验证。
function supportsTest(level, record) {
  if (!record) return false;
  if (level === '最低') return record.scenario === 'main';
  if (level === '增强') return ['boundary', 'failure', 'retry', 'compatibility', 'authorization', 'migration'].includes(record.scenario);
  return ['integration', 'recovery'].includes(record.scenario) && record.independent === true;
}

function evaluateDimension(def, data, store, formalIssues) {
  const doc = def.id === 'designDoc', testing = def.id === 'testing';
  const domain = !def.core && !doc;
  const coreBehaviors = doc ? data.applicableDocs.map(d => d.id) : data.snapshot.behaviors;
  let reason = null;
  if (!domain && !coreBehaviors.length) {
    reason = doc ? [...new Set(data.snapshot.documents.map(d => d.reason))].join('、') || '本次未引用规范设计文档' : '没有可评核心行为';
  }
  const rowsByBehavior = groupBy(data.evidence.criteriaResults || [], 'behavior');
  const runsByBehavior = groupBy(data.snapshot.testRuns, 'behavior');
  const runById = new Map(data.snapshot.testRuns.map(run => [run.id, run]));
  const assertionsByHunk = groupBy(data.assertions, 'hunkId');
  const byCriterion = [];
  for (const criterion of def.criteria) {
    const results = [];
    const clause = def.clauses?.find(c => c.id === criterion.id);
    let behaviors = coreBehaviors;
    if (domain) behaviors = domainScope(store, clause, data);
    if (doc && clause && clause.appliesWhen !== 'referencedDesignDoc') {
      const matched = domainScope(store, clause, data);
      if (!matched.length) behaviors = [];
      else if (!coreBehaviors.length) {
        byCriterion.push(matched.map(behavior => ({ criterionId: criterion.id, behavior, outcome: 'unknown',
          reason, evidenceRefs: [], decisionSource: 'artifact', confirmedBy: null })));
        continue;
      }
    }
    for (const behavior of behaviors) {
      const matches = (rowsByBehavior.get(behavior) || []).filter(r => r.criterionId === criterion.id);
      // 同一行为的相互冲突判定须先解决；不能任取其中一条升级。
      let row = matches.length === 1 ? matches[0] : {};
      if (!matches.length && def.core && criterion.level === '最低' && criterion.id === (testing ? 'TEST-1' : 'CODE-1')) {
        row = mainPathObservation(data, runsByBehavior.get(behavior) || [], testing) || row;
      }
      const domainBasis = domain && domainEvidence(row, store, data, behavior, formalIssues);
      const refs = domain ? domainBasis.refs : validRefs(row.evidenceRefs, data.target);
      const judgment = row.confirmedBy && row.decisionSource === 'human' || row.decisionSource === 'observation';
      let outcome = 'unknown';
      let gap = '缺少可复核的条款判定';
      let run = null;
      if (testing) {
        const record = runById.get(row.runId);
        if (supportsTest(criterion.level, record) && record.id && record.headSha && record.headSha === data.target.headSha && record.artifactId &&
            (record.result === 'passed' || (record.result === 'failed' && record.assertionEvaluated === true)) &&
            record.assertion && record.actual != null &&
            refs.some(a => isTestPath(a.path) && a.path === record.path && a.line === record.line)) {
          run = record;
        }
        gap = '缺少对应测试断言及目标修订的运行结果';
      }
      const citedDoc = doc && data.applicableDocs.find(d => d.id === behavior && d.sections.includes(row.section));
      const independent = !(criterion.level === '优秀' && (def.id === 'code' || doc)) || row.outcome !== 'met' ||
        (row.independent === true && refs.some(r => r.artifactId));
      const sufficient = independent && (!domain || domainBasis.validFacts) && refs.length && (!testing || run || (row.outcome === 'violated' && row.verifiedMissing === true && row.confirmedBy)) &&
        (!doc || citedDoc) && judgment && row.reason;
      if (sufficient && ['met','violated'].includes(row.outcome)) outcome = row.outcome;
      if (row.outcome === 'notApplicable' && row.reason && row.confirmedBy) outcome = 'notApplicable';
      if (matches.length > 1) gap = '同一行为存在多份条款判定，须重新核对';
      if (run && !refs.some(r => r.artifactId === run.artifactId)) refs.push({ revision: run.headSha, artifactId: run.artifactId });
      if (!refs.length && !doc) {
        if (testing) refs.push(...(behaviors.length === 1 ? data.assertions : assertionsByHunk.get(behavior) || []));
        else {
          refs.push(...(data.codeRefs[behavior] || []));
          if (!refs.length && data.anchors[behavior]) refs.push(data.anchors[behavior]);
        }
      }
      results.push({ criterionId: criterion.id, behavior, outcome, reason: outcome === 'unknown' ? gap : row.reason,
        evidenceRefs: refs, ...(domain && domainBasis.factIds.length && { factIds: domainBasis.factIds }), decisionSource: outcome === 'unknown' ? 'artifact' : row.decisionSource,
        confirmedBy: row.confirmedBy || null, ...(citedDoc ? { documentVersion: citedDoc.version, section: row.section } : {}) });
    }
    if (!results.length) results.push({ criterionId: criterion.id, behavior: null, outcome: 'notApplicable', reason: reason || '本次改动未命中条款适用条件',
      evidenceRefs: [], decisionSource: 'scope', confirmedBy: null });
    byCriterion.push(results);
  }
  const applicable = ['最低','增强','优秀'].map(level => byCriterion.flatMap((rows, i) =>
    def.criteria[i].level === level ? rows.filter(r => r.outcome !== 'notApplicable') : []));
  const notApplicable = def.clauses ? !def.core && applicable.every(rows => !rows.length) : doc && !!reason;
  if (notApplicable && !reason) reason = '本次改动没有适用的领域条款';
  const allMet = group => group.length > 0 && group.every(r => r.outcome === 'met');
  let baseGrade = null;
  if (applicable[0].some(r => r.outcome === 'violated')) baseGrade = 'C';
  else if (allMet(applicable[0])) {
    baseGrade = 'B';
    if (allMet(applicable[1])) baseGrade = allMet(applicable[2]) ? 'A' : 'B+';
  }
  const criteriaResults = byCriterion.flat();
  if (domain && !reason && baseGrade === null) reason = '适用的最低条款缺少可复核证据';
  const describe = r => r.criterionId + ' · ' + r.behavior + ' · ' + r.reason;
  return { id: def.id, applicability: notApplicable ? 'notApplicable' : 'applicable', reason, baseGrade, finalGrade: baseGrade,
    strengths: criteriaResults.filter(r => r.outcome === 'met').map(describe),
    gaps: criteriaResults.filter(r => ['violated','unknown'].includes(r.outcome)).map(describe), criteriaResults };
}

/**
 * store.ratingEvidence 是可选的归档补证记录，headSha 与 diffFingerprint 都必须匹配。
 * scope 记录 behaviors、keyFiles、triggers、exclusions 及 checklist；criteriaResults 以
 * (behavior, criterionId) 关联有理由的判定与 evidenceRefs。测试引用同修订 testRuns 的
 * id、断言位置、实际结果与运行产物。缺失的记录产出 unknown，HTTP 只接受产物 key。
 * now 由持久化入口注入。opts.current 是从当前比对取得的修订与指纹。
 */
function generateRating({ store, profile = STANDARD, now, opts = {}, projectKey,
    bindingSource = profile === STANDARD ? 'builtin' : 'provided' }) {
  validateProfile(profile);
  const published = profile;
  const profileId = published.profileId || published.id;
  const binding = { id: profileId, version: published.version, source: bindingSource, ...(projectKey && { projectKey }) };
  if (store.ratingProfile && bindingSource === 'builtin' &&
      (store.ratingProfile.version !== binding.version || store.ratingProfile.id !== binding.id)) conflict('评级标准绑定无效');
  if (opts.active) conflict('说明或检查任务正在运行');
  const generatedAt = new Date(now).toISOString();
  if (generatedAt < published.effectiveAt) conflict('评级标准尚未生效');
  const target = targetOf(store, opts.current);
  const data = collectEvidence(store, target, published);
  const { formalIssues, pendingCandidates, sources, excluded } = collectIssues(store, data, generatedAt);
  const dimensions = published.dimensions.map(def => evaluateDimension(def, data, store, formalIssues));
  const [code, testing] = dimensions;
  const designDoc = dimensions.find(d => d.id === 'designDoc');
  const { completeness, snapshot } = data;
  const { scope } = snapshot;
  const gatesHit = [];
  function hit(gateId, scope, evaluatedValue, threshold, evidenceRefs) {
    const gate = published.gates.find(g => g.id === gateId);
    gatesHit.push({ gateId, scope, evaluatedValue, threshold, evidenceRefs, cap: gate.cap,
      disposition: gate.disposition, before: null, after: null, decisive: false, gradeDecisive: false, flowDecisive: false });
  }
  function risk(gateId, predicate, scope = 'overall') {
    const facts = formalIssues.filter(predicate);
    if (facts.length) hit(gateId, scope, facts.map(f => f.factId), '至少一项正式事实', facts.flatMap(f => f.evidenceRefs));
  }
  risk('G01', f => f.severity === 'blocker');
  risk('G02', f => f.riskEvidence.severeSecurity?.affectedDomain);
  risk('G03', f => f.riskEvidence.irrecoverableDataLoss?.recoveryChecked === true);
  risk('G04', f => f.riskEvidence.breakingContract?.consumer && f.riskEvidence.breakingContract.noMigration === true && f.riskEvidence.breakingContract.noCompatibility === true);
  risk('G05', f => f.severity === 'major');
  for (const id of ['code','testing']) risk('G05', f => f.severity === 'major' && f.dimension === id, id);
  if (completeness.minimumMissingKeyFiles > 0) hit('G06', 'overall', {
    paths: completeness.missingKeyFiles, atLeast: completeness.minimumMissingKeyFiles
  }, '关键文件全部成功', [{ field: 'completeness.keyFiles', revision: target.headSha },
    ...completeness.missingKeyFiles.map(path => ({ path, revision: target.headSha }))]);
  const h = completeness.hunks;
  const notesMissing = h.total > 0 && h.success * 100 < published.explanationThreshold * h.total;
  if (notesMissing) hit('G07', 'overall', h, published.explanationThreshold, completeness.missingHunks.map(hunkId =>
    ({ hunkId, ...data.anchors[hunkId] })));
  const missingChecks = (scope.checklist || []).filter(c => c.status !== 'verified');
  const missingTests = missingChecks.filter(c => c.kind === 'keyTest' && c.status === 'verifiedMissing' && c.confirmedBy &&
    validRefs(c.evidenceRefs, target).length);
  const premises = missingChecks.filter(c => c.kind === 'keyPremise' && validRefs(c.evidenceRefs, target).length);
  for (const [id, dim, rows] of [['G08', 'testing', missingTests], ['G09', 'code', premises]]) {
    if (rows.length) hit(id, dim, rows.map(r => r.id), '全部适用项有实证', rows.flatMap(r => validRefs(r.evidenceRefs, target)));
  }
  if (snapshot.designRequired && !data.applicableDocs.some(d => d.adr && d.reviewed)) {
    hit('G10', 'process', '缺有效且已核对的必需 ADR', '版本匹配并核对', [{ revision: target.headSha, field: 'scope.triggers' }]);
  }

  function capped(scope, grade) {
    const hits = gatesHit.filter(g => g.scope === scope);
    const final = minimum(grade, ...hits.map(g => g.cap));
    for (const g of hits) {
      g.before = grade;
      g.after = minimum(grade, g.cap);
      g.gradeDecisive = final !== grade && g.after === final;
    }
    return final;
  }
  for (const d of dimensions) d.finalGrade = capped(d.id, d.baseGrade);
  const baseGrade = minimum(code.finalGrade, testing.finalGrade);
  const unknownCore = [code, testing].flatMap(d => d.criteriaResults.filter(r => r.outcome === 'unknown'));
  const mandatory = missingChecks.filter(c => c.required || published.designTriggers.includes(c.trigger));
  const missingContexts = missingChecks.filter(c => c.kind === 'requiredContext');
  const confidenceReasons = [
    [!snapshot.behaviors.length && '无可评核心改动', !completeness.files.success && '无有效成功检查',
      ...[code, testing].filter(d => !d.baseGrade).map(d => d.id + ' 最低条款无法判定')],
    [completeness.files.success < completeness.files.total && '应检文件存在失败或漏检',
      (missingContexts.length > 0 || mandatory.some(c => c.kind !== 'adr')) && '必需的核心证据待补',
      notesMissing && '有效说明未覆盖全部应说明改动'],
    [pendingCandidates.length > 0 && '尚有未处置候选或开放提问', h.success < h.total && !notesMissing && '说明达标但未满', unknownCore.length > 0 && '核心条款证据有未知项'],
    ['核心证据齐全，应检成功，说明覆盖达标']
  ].map(group => group.filter(Boolean));
  const priority = confidenceReasons.findIndex(group => group.length) + 1;
  const { status, level } = published.confidenceRules[priority];
  const confidence = { level, reasons: confidenceReasons[priority - 1], priority };
  const overall = capped('overall', status === 'unrated' ? null : baseGrade);
  const blocking = gatesHit.filter(g => ['G01','G02','G03','G04'].includes(g.gateId));
  const supplement = gatesHit.filter(g => ['G06','G07','G10'].includes(g.gateId) ||
    (g.gateId === 'G08' || g.gateId === 'G09') && mandatory.some(c => g.evaluatedValue.includes(c.id)));
  let flowIndex = 3;
  if (blocking.length) flowIndex = 0;
  else if (!overall || supplement.length || mandatory.length) flowIndex = 1;
  else if (gatesHit.some(g => g.gateId === 'G05')) flowIndex = 2;
  for (const g of gatesHit) {
    g.flowDecisive = (flowIndex === 0 && blocking.includes(g)) || (flowIndex === 1 && supplement.includes(g)) ||
      (flowIndex === 2 && g.gateId === 'G05');
    g.decisive = g.gradeDecisive || g.flowDecisive;
  }

  const inputSnapshot = { ...snapshot, criteriaInputs: structuredClone(data.evidence.criteriaResults || []),
    confirmations: sources, excludedIssues: excluded, failures: completeness.failures,
    binding };
  const supersedes = store.rating?.ratingId || null;
  const ratingId = 'r-' + digest([generatedAt, supersedes, published.contentHash, inputSnapshot, dimensions, formalIssues]).slice(0, 32);
  return structuredClone({ ratingId, reportRevision: ratingId, supersedes, generatedAt, targetFingerprint: target.diffFingerprint,
    status, overall, overallScope: '代码与测试', baseGrade, confidence, completeness,
    mergeDisposition: published.dispositionPriority[flowIndex], dimensions, code: code.finalGrade, testing: testing.finalGrade,
    designDoc: designDoc?.finalGrade ?? null, gatesHit, formalIssues, pendingCandidates,
    profileId, profileVersion: published.version, algorithmVersion: published.algorithmVersion,
    profileSnapshot: { ...published, bindingSource }, inputSnapshot });
}

// history 包含最新一份。追加时复制新快照，旧项原样保留，超过上限淘汰最老的一份。
function appendRating(store, rating) {
  if ((store.rating?.ratingId || null) !== rating.supersedes) conflict('前序评级已变化，请重新生成');
  const history = store.ratingHistory?.length ? store.ratingHistory : store.rating ? [store.rating] : [];
  return { ...store, rating: structuredClone(rating), ratingHistory: [...history.slice(-4), structuredClone(rating)] };
}

module.exports = { generateRating, appendRating };
