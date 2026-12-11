// 适用性只圈定本次差异中的位置。命中关键词或找到一个候选问题不能证明条款满足或违反。
'use strict';
const { positions, validRefs } = require('./ratingEvidence');
const { isTestPath } = require('../engine/flowchart');
const { isNonCodePath } = require('../core/pathfilter');

function fileGlob(pattern, file) {
  const parts = pattern.split('/'), path = file.split('/');
  let reachable = new Set([0]);
  for (const part of parts) {
    const next = new Set();
    if (part === '**') {
      for (const i of reachable) for (let j = i; j <= path.length; j++) next.add(j);
    } else {
      const matcher = new RegExp('^' + [...part].map(c => c === '*' ? '.*' : c === '?' ? '.' :
        /[\w-]/.test(c) ? c : '\\' + c).join('') + '$');
      for (const i of reachable) if (i < path.length && matcher.test(path[i])) next.add(i + 1);
    }
    reachable = next;
  }
  return reachable.has(path.length);
}
function matches(selector, ctx, rows) {
  const file = ctx.file || '';
  const role = ctx.fileRole || (isTestPath(file) ? 'test' : isNonCodePath(file) ? 'document' : 'code');
  if (selector === '*' || selector === 'always') return true;
  if (typeof selector === 'string') {
    selector = /[*/?]/.test(selector) ? { fileGlobs: [selector] } : { keywords: [selector] };
  }
  const text = [file, ctx.diffText, role, ...rows.map(f => f.category)].join('\n').toLowerCase();
  return Object.entries(selector).every(([key, values]) => values.some(v => {
    if (key === 'fileGlobs') return fileGlob(v, file);
    if (key === 'fileRoles') return v === role;
    if (key === 'categories') return rows.some(f => f.category === v);
    return text.includes(v.toLowerCase());
  }));
}
function domainScope(store, clause, data) {
  return Object.entries(store.contexts || {}).filter(([id, ctx]) => {
    const rows = (store.findings?.[id] || []).filter(f => !store.stale?.[id] && (!f.sourceHeadSha || f.sourceHeadSha === data.target.headSha));
    return matches(clause.appliesWhen, ctx, rows);
  }).map(([id]) => id);
}
// 领域判定必须指回冻结的来源。覆盖率、检查成功、候选分类本身均不代表业务条款满足。
function domainEvidence(row, store, data, hid, facts) {
  const factIds = Array.isArray(row.factIds) ? row.factIds : [];
  if (!factIds.length && !row.evidenceRefs?.length) return { refs: [], validFacts: true, factIds };
  const citedFacts = factIds.map(id => facts.find(f => f.factId === id && f.sources.some(s => s.hunkId === hid)));
  const known = [...positions(store.contexts[hid], data.target), ...(data.codeRefs[hid] || []), ...data.assertions];
  const refs = citedFacts.flatMap(f => f?.evidenceRefs || []);
  for (const run of data.snapshot.testRuns) {
    if (run.headSha === data.target.headSha && run.artifactId && run.assertion && run.actual != null &&
        (run.result === 'passed' || run.result === 'failed' && run.assertionEvaluated)) {
      known.push({ artifactId: run.artifactId, revision: run.headSha }, { path: run.path, line: run.line, revision: run.headSha });
    }
  }
  for (const ref of validRefs(row.evidenceRefs, data.target)) {
    if (known.some(k => k.revision === ref.revision && (ref.artifactId ? ref.artifactId === k.artifactId :
      ref.path === k.path && ref.line === k.line && ref.side === (k.side || 'head')))) refs.push(ref);
  }
  for (const ref of Array.isArray(row.evidenceRefs) ? row.evidenceRefs : []) {
    if (!ref || !ref.revision || ref.revision !== data.target.headSha) continue;
    const note = data.snapshot.notes[hid];
    if (ref.field === 'notes' && ref.hunkId === hid && note?.valid && ref.contentHash === note.contentHash) {
      refs.push({ field: 'notes', hunkId: hid, contentHash: note.contentHash, revision: ref.revision });
    }
    if (ref.field === 'completeness.files' && ref.path === store.contexts[hid].file &&
        ['success','failed','unchecked'].includes(data.completeness.fileStates[ref.path])) {
      refs.push({ field: ref.field, path: ref.path, revision: ref.revision, state: data.completeness.fileStates[ref.path] });
    }
    const doc = ref.documentId && data.applicableDocs.find(d => d.id === ref.documentId &&
      d.version === ref.version && d.sections.includes(ref.section));
    if (doc) refs.push({ field: 'documents', documentId: doc.id, version: doc.version, section: ref.section, revision: ref.revision });
  }
  return { refs, validFacts: citedFacts.every(Boolean), factIds };
}
module.exports = { domainScope, domainEvidence };
