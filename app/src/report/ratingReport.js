// 报告和邮件都读取归档。邮件投影只包含枚举、计数和归档标识，避免把评论正文、
// 测试命令/输出、路径或原始确认理由拷到收件范围尚未确定的预览里。
'use strict';
const { ratingStandardUrl } = require('../../public/rating-standard-url');
const confidenceText = { high: '高', medium: '中', low: '低', unrated: '不可评级' };
const outcomes = { met: '满足', violated: '证实不满足', unknown: '未知', notApplicable: '不适用' };
function grade(r, value) { return value ? value + ' ' + r.profileSnapshot.gradeLabels[value] : '不可评级'; }
function count(m) { return m.total ? (m.success ?? '未知') + '/' + m.total : 'N/A（0/0）'; }
function integrity(c) {
  return '应检文件 ' + count(c.files) + ' · 关键文件 ' + count(c.keyFiles) + ' · 有效说明 ' + count(c.hunks);
}
function location(r) {
  const at = r.path ? r.path + (r.line ? ':' + r.line : '') : r.artifactId || r.hunkId || r.field;
  return at ? [at, r.documentId, r.version, r.section, r.state].filter(Boolean).join(' · ') + (r.revision ? ' @ ' + r.revision : '') : '';
}
function evidence(refs) { return [...new Set(refs.map(location).filter(Boolean))].join('、'); }

function ratingSections(r) {
  const profile = r.profileSnapshot;
  const summary = [
    r.overallScope + '总体评级　' + grade(r, r.overall),
    '可信度' + confidenceText[r.confidence.level] + '　' + r.confidence.reasons.join('、'),
    '合并处置　' + r.mergeDisposition, integrity(r.completeness),
    '标准版本　' + profile.id + ' / ' + profile.version + ' · ' + profile.algorithmVersion + ' · 评级 ' + r.ratingId
  ];
  const dimensions = r.dimensions.map((d, i) => profile.dimensions[i].name + '　' +
    (d.applicability === 'notApplicable' ? '不适用 · ' + d.reason : grade(r, d.finalGrade)) +
    (!['code','testing'].includes(d.id) ? '（独立展示）' : ''));
  const issues = r.formalIssues.map(f => [f.severity, f.title, '确认人 ' + f.confirmedBy,
    f.owner && '负责人 ' + f.owner, evidence(f.evidenceRefs)].filter(Boolean).join(' · '));
  const candidates = r.pendingCandidates.map(c => [c.id, c.title, c.reason, evidence(c.evidenceRefs)].filter(Boolean).join(' · '));
  const coverage = [
    ...r.completeness.missingFiles.map(p => '失败或漏检文件 · ' + p),
    ...r.completeness.missingHunks.map(id => '待补说明 · ' + id),
    ...r.inputSnapshot.exclusions.map(e => '排除 · ' + (e.hunkId || e.path) + ' · ' + e.reason)
  ];
  if (r.completeness.unattributedSuccess) coverage.push('仅有汇总的检查成功数 · ' + r.completeness.unattributedSuccess);
  const basis = r.dimensions.flatMap(d => d.criteriaResults.map(c => [c.criterionId, c.behavior, outcomes[c.outcome],
    c.reason, c.section, evidence(c.evidenceRefs)].filter(Boolean).join(' · ')));
  for (const g of r.gatesHit) basis.push([g.gateId, g.scope, (g.before || '—') + ' → ' + (g.after || '—'),
    g.decisive && '决定项', g.disposition, evidence(g.evidenceRefs)].filter(Boolean).join(' · '));
  return [['代码走读评级', summary], ['维度评级', dimensions], ['正式问题（' + issues.length + '）', issues],
    ['未确认候选（' + candidates.length + '，不计入正式问题）', candidates], ['评级依据', basis], ['完整性缺口与排除项', coverage]];
}

function markdownText(text) {
  return String(text).replace(/[\r\n]+/g, ' ').replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/[\\`*_\[\]|]/g, '\\$&');
}
function ratingMarkdown(r) {
  return ratingSections(r).map(([title, lines], i) =>
    (i ? '### ' : '## ') + title + '\n\n' + (lines.length ? lines.map(s => '- ' + markdownText(s)).join('\n') : '无')).join('\n\n') + '\n';
}
function ratingHtml(r, esc) {
  const sections = ratingSections(r).map(([title, lines], i) => {
    const tag = i ? 'h3' : 'h2';
    return '<' + tag + '>' + esc(title) + '</' + tag + '>' +
      (lines.length ? '<ul>' + lines.map(s => '<li>' + esc(s) + '</li>').join('') + '</ul>' : '<p>无</p>');
  }).join('\n');
  return '<section data-rating-id="' + esc(r.ratingId) + '">' + sections + '</section>';
}
function mailPreview(r, key) {
  const decisiveGates = [...new Set(r.gatesHit.filter(g => g.decisive).map(g => g.gateId))];
  const snapshot = {
    key, ratingId: r.ratingId, generatedAt: r.generatedAt, profileVersion: r.profileVersion,
    overall: r.overall, confidence: r.confidence.level, mergeDisposition: r.mergeDisposition,
    dimensions: r.dimensions.filter(d => d.applicability === 'applicable').map(d => ({ id: d.id, grade: d.finalGrade })),
    integrity: integrity(r.completeness), decisiveGates, formalIssues: r.formalIssues.map(f => ({
      severity: f.severity, origin: f.origin, assigned: Boolean(f.owner) })),
    pending: r.pendingCandidates.length, dismissed: r.inputSnapshot.excludedIssues.filter(c => c.reason === '已驳回或推翻').length,
    report: '/api/rating?key=' + key + '&ratingId=' + r.ratingId,
    standard: ratingStandardUrl({ profileId: r.profileId, version: r.profileVersion })
  };
  const mr = r.inputSnapshot.mr;
  const moduleName = mr ? '项目 ' + mr.projectId + ' · MR !' + mr.iid : '评审 ' + key;
  const subject = '[代码走读][' + (r.overall || '不可评级') + '] ' + moduleName + ' · ' + r.mergeDisposition;
  const lines = [r.overallScope + '总体评级　' + grade(r, r.overall) + ' · 可信度' + confidenceText[snapshot.confidence],
    ...snapshot.dimensions.map(d => r.profileSnapshot.dimensions.find(x => x.id === d.id).name + '　' + grade(r, d.grade)),
    '合并处置　' + snapshot.mergeDisposition, snapshot.integrity, '正式问题　' + snapshot.formalIssues.length + ' 条',
    ...snapshot.formalIssues.map((f, i) => (i + 1) + '. ' + f.severity + ' · ' +
      (f.origin === 'ai' ? 'AI 候选经人工确认' : '人工直接验证') + ' · ' + (f.assigned ? '已有负责人' : '待登记负责人')),
    '待确认 ' + snapshot.pending + ' 条 · 已驳回或推翻的来源 ' + snapshot.dismissed + ' 条',
    '决定性闸门　' + (decisiveGates.join('、') || '无'), '标准版本　' + r.profileId + ' / ' + r.profileVersion,
    '测试建议　' + (r.testing === 'A' ? '复核归档的独立验证结果。' : '按未满足或未知的测试条款，核对目标修订的断言和运行记录。'),
    '授权评级　' + snapshot.report, '评级标准　' + snapshot.standard,
    'AI 辅助整理，正式问题由授权人确认，最终合并决定由评审人负责。'];
  return { subject, body: lines.join('\n'), snapshot };
}

module.exports = { ratingMarkdown, ratingHtml, mailPreview };
