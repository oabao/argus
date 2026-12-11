// 只投影本次产物的证据。文本建议、检查成功、KB 命中次数均不能代替条款实证。
'use strict';
const { createHash } = require('node:crypto');
const { HUNK_RE, computeHunkId } = require('../core/anchor');
const { fingerprintOf } = require('../core/diffparse');
const { filterFiles, isNonCodePath } = require('../core/pathfilter');
const { isTestPath } = require('../engine/flowchart');
const { noteView, ensureFinding } = require('../core/versions');
const { projectKeyOf } = require('./ratingProfiles');
const { threadComments, SEVERITIES } = require('../core/contract');

const list = x => Array.isArray(x) ? x : [];
const unique = xs => [...new Set(xs)].sort();
const digest = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
function conflict(message) { throw Object.assign(new Error(message), { status: 409 }); }

function cachedMrDiff(store) {
  if (store.diffSnapshot) return store.diffSnapshot;
  const meta = store.meta || {};
  const ids = Object.keys(store.contexts || {});
  // 老 MR 缺导入快照时，优先取生成侧记录的独立指纹；仅有片段时用同一锚点算法复核。
  let fp = meta.diffFingerprint || (meta.diffIds?.length && fingerprintOf(meta.diffIds));
  if (!fp) {
    if (!ids.length || (store.stats?.hunks != null && store.stats.hunks !== ids.length)) conflict('缺少完整的 MR 差异快照，请刷新比对');
    for (const id of ids) {
      const ctx = store.contexts[id];
      const lines = String(ctx.diffText || '').split('\n');
      const changed = lines.filter(l => /^[+-]/.test(l));
      if (!changed.length || ctx.truncated || computeHunkId(ctx.file, ctx.header, changed) !== id) {
        conflict('无法核对历史 MR 片段，请刷新比对');
      }
    }
    fp = fingerprintOf(ids);
  }
  return { diffFingerprint: fp, headSha: store.mr.lastCommit || meta.headSha };
}

function targetOf(store, current = store.diffSnapshot || {}) {
  const meta = store.meta || {};
  const ids = Object.keys(store.contexts || {});
  const fp = fingerprintOf(ids);
  const recorded = meta.diffFingerprint || (meta.diffIds?.length && fingerprintOf(meta.diffIds));
  const head = current.headSha || store.mr?.lastCommit || meta.headSha || meta.targetSha || null;
  const base = current.baseSha || meta.baseSha || meta.runConfig?.baseSha || current.diffBaseSha || null;
  if ((recorded && recorded !== fp) || (current.diffFingerprint && current.diffFingerprint !== fp) ||
      (meta.diffIds?.length && fingerprintOf(meta.diffIds) !== fp)) conflict('diff 指纹变化，请刷新比对并重新检查');
  for (const sha of [store.mr?.lastCommit, meta.headSha, meta.targetSha, meta.runSnapshot?.inputHeadSha]) {
    if (sha && head !== sha) conflict('目标修订变化，请重新生成评审产物');
  }
  if (current.baseSha && meta.baseSha && current.baseSha !== meta.baseSha) conflict('基线修订变化，请刷新比对');
  return { diffBaseSha: current.diffBaseSha || store.mr?.diffBaseSha || (store.mr ? null : base), repo: store.repo || null, base: store.base || null, target: store.target || null,
    headSha: head, baseSha: base, diffFingerprint: fp };
}

// 位置只保留复核所需的字段；删除行锚到 base。没有确定的修订不可用作判定实证。
function positions(ctx, target) {
  const match = HUNK_RE.exec(ctx.header || '');
  if (!match) return [];
  let oldLine = Number(match[1]), newLine = Number(match[3]);
  const changes = [];
  for (const text of String(ctx.diffText || '').split('\n')) {
    const kind = text[0];
    if (!['+', '-', ' '].includes(kind)) continue;
    if (kind !== ' ') {
      const added = kind === '+';
      changes.push({ path: ctx.file, line: added ? newLine : oldLine, side: added ? 'head' : 'base',
        revision: added ? target.headSha : target.diffBaseSha,
        assertion: added && isTestPath(ctx.file) && /^\s*(?:await\s+)?(?:assert(?:\b|[A-Z_])|expect\s*\(|self\.assert|require\.(?:Equal|NoError)|t\.(?:equal|ok)\b)/.test(text.slice(1)) });
    }
    if (kind !== '+') oldLine++;
    if (kind !== '-') newLine++;
  }
  return changes;
}

function validRefs(refs, target) {
  return list(refs).filter(r => r && r.revision && r.revision === (r.side === 'base' ? target.diffBaseSha : target.headSha) &&
    ((typeof r.path === 'string' && r.path && Number.isInteger(r.line) && r.line > 0) || r.artifactId))
    .map(r => ({ revision: r.revision, ...(r.path ? { path: r.path, line: r.line, side: r.side || 'head' } : {}),
      ...(r.artifactId ? { artifactId: r.artifactId } : {}) }));
}

function runConfig(meta, kind) {
  if (meta.runConfig?.kind === kind) return meta.runConfig;
  return list(meta.runs).filter(r => r.kind === kind).at(-1)?.runConfig || {};
}

function checkCoverage(store, target, fileIds, requiredFiles, keyFiles, requiredHunks, notes, checks) {
  const meta = store.meta || {};
  const failures = store.findingsFailures || meta.findingsFailures || {};
  const failedPaths = new Set(list(failures.files).map(f => f.path));
  const states = store.findingStates || {};
  const inLastRun = new Set(list(failures.hunkIds));
  const runPaths = inLastRun.size ? new Set([...inLastRun].map(id => store.contexts?.[id]?.file)) : null;
  const runHead = meta.findingsHeadSha || checks.targetSha || (meta.runSnapshot?.kind === 'findings' && meta.runSnapshot.inputHeadSha) || meta.headSha;
  const aligned = !!target.headSha && (runHead === target.headSha ||
    (!runHead && meta.targetSha === target.headSha && meta.diffFingerprint === target.diffFingerprint));
  const checkedInRun = runPaths || new Set(requiredFiles);
  const fullFilesInRun = requiredFiles.filter(p => checkedInRun.has(p) &&
    (!inLastRun.size || fileIds.get(p).every(id => inLastRun.has(id))));
  const hasSummary = aligned && Number.isInteger(failures.total) && failures.total === fullFilesInRun.length &&
    Number.isInteger(failures.failed) && failures.failed >= 0 && Number.isInteger(failures.unchecked ?? 0) &&
    (failures.unchecked ?? 0) >= 0 && failures.total >= failures.failed + (failures.unchecked || 0);
  const runSuccess = hasSummary ? failures.total - failures.failed - (failures.unchecked || 0) : null;
  const fileStates = Object.create(null);
  for (const path of requiredFiles) {
    const ids = fileIds.get(path);
    const current = id => {
      const rows = list(store.findings?.[id]);
      const reused = ['reused-unchanged', 'reused-no-dependency'].includes(states[id]);
      if (!reused && rows.some(f => f.sourceHeadSha && f.sourceHeadSha !== target.headSha)) return false;
      return aligned || (target.headSha && rows.length && rows.every(f => f.sourceHeadSha === target.headSha));
    };
    if (failedPaths.has(path) || ids.some(id => states[id] === 'failed')) fileStates[path] = 'failed';
    else if (ids.some(id => store.stale?.[id] || ['pending','degraded'].includes(states[id]) ||
      (states[id] === 'fresh' && !current(id)))) fileStates[path] = 'unchecked';
    else if (ids.every(id => current(id) && ['fresh','reused-unchanged','reused-no-dependency'].includes(states[id]))) fileStates[path] = 'success';
    else fileStates[path] = 'unknown';
  }
  const inScope = new Set(fullFilesInRun);
  const has = (p, state) => fileStates[p] === state;
  const unknown = fullFilesInRun.filter(p => has(p, 'unknown'));
  let knownInRun = fullFilesInRun.filter(p => has(p, 'success')).length;
  let unattributedSuccess = 0;
  if (hasSummary) {
    // 取消/部分失败可能只有累计数；不为无法定位的成功编造文件名。
    if (knownInRun > runSuccess) {
      for (const p of fullFilesInRun.filter(p => has(p, 'success'))) fileStates[p] = 'unknown';
      knownInRun = 0;
      unknown.splice(0, unknown.length, ...fullFilesInRun.filter(p => has(p, 'unknown')));
    }
    unattributedSuccess = Math.min(unknown.length, runSuccess - knownInRun);
    if (unknown.length === unattributedSuccess || !unattributedSuccess) {
      for (const p of unknown) fileStates[p] = unattributedSuccess ? 'success' : 'unchecked';
      unattributedSuccess = 0;
    }
  }
  const successfulFiles = requiredFiles.filter(p => has(p, 'success'));
  const checked = successfulFiles.length + unattributedSuccess;
  const keySuccess = keyFiles.filter(p => has(p, 'success')).length;
  const keyUncertain = keyFiles.filter(p => has(p, 'unknown') && inScope.has(p)).length;
  const minKey = keySuccess + Math.max(0, unattributedSuccess - (unknown.length - keyUncertain));
  const maxKey = keySuccess + Math.min(keyUncertain, unattributedSuccess);
  const missing = p => !has(p, 'success') && !(unattributedSuccess && has(p, 'unknown') && inScope.has(p));
  const explained = requiredHunks.filter(id => notes[id].valid);
  const metric = (success, total) => ({ success, total, ratio: total && success !== null ? success / total : null });
  const completeness = { files: metric(checked, requiredFiles.length), keyFiles: metric(minKey === maxKey ? minKey : null, keyFiles.length),
    hunks: metric(explained.length, requiredHunks.length), missingFiles: requiredFiles.filter(missing),
    missingKeyFiles: keyFiles.filter(missing), minimumMissingKeyFiles: keyFiles.length - maxKey,
    missingHunks: requiredHunks.filter(id => !notes[id].valid), fileStates, unattributedSuccess,
    failures: structuredClone(failures) };

  return { completeness, successfulFiles, explained };
}

function documentGap(d, target) {
  if (!d.id || !d.version) return '缺少文档标识或版本';
  if (!['design', 'architecture'].includes(d.type) || d.authority !== 'normative') return '非规范设计或架构文档';
  if (d.status !== 'active') return d.status === 'conflicted' ? '资料存在冲突' : '文档未生效或已过期';
  if (!d.headSha || d.headSha !== target.headSha) return '文档与目标修订不匹配';
  if (!d.actuallyRead) return '没有实际读取记录';
  if (!d.sections.some(s => typeof s === 'string' && s.trim())) return '没有引用章节';
  return null;
}

function collectEvidence(store, target, policy) {
  const ctxs = store.contexts || {}, meta = store.meta || {};
  // 可选的结构化补证来自归档端，不接受 HTTP 调用者提交条款、作用域或分数。
  const evidence = store.ratingEvidence || {};
  if (store.ratingEvidence && (!target.headSha || evidence.headSha !== target.headSha ||
      evidence.diffFingerprint !== target.diffFingerprint)) conflict('条款证据与当前比对不一致');
  const scope = evidence.scope || {};
  const fileIds = new Map();
  for (const [id, ctx] of Object.entries(ctxs)) {
    if (!fileIds.has(ctx.file)) fileIds.set(ctx.file, []);
    fileIds.get(ctx.file).push(id);
  }
  const files = [...fileIds.keys()].sort().map(path => ({ path }));
  const checks = runConfig(meta, 'findings'), explains = runConfig(meta, 'explain');
  const checkScope = filterFiles(files, checks), noteScope = filterFiles(files, explains);
  const excluded = list(scope.exclusions).filter(e => e?.reason && (e.path || e.hunkId));
  const excludedFor = (kind, path, id) => excluded.some(e => e.scope === kind && (e.hunkId ? e.hunkId === id : e.path === path));
  const requiredFiles = checkScope.files.map(f => f.path).filter(p => !excludedFor('files', p));
  const keyFiles = requiredFiles.filter(p => list(scope.keyFiles).includes(p));
  const requiredHunks = noteScope.files.flatMap(f => fileIds.get(f.path).filter(id => !excludedFor('hunks', f.path, id))).sort();
  const notes = {}, anchors = {}, assertions = [], codeRefs = {};
  for (const [id, ctx] of Object.entries(ctxs)) {
    const changes = positions(ctx, target);
    anchors[id] = changes.find(x => x.side === 'head') || changes[0] || null;
    assertions.push(...changes.filter(c => c.assertion).map(c => ({ ...c, hunkId: id })));
    const h = store.hunks?.[id];
    // noteView 兼容老产物时会更改入参。投影只使用确定的版本号和正文散列。
    const view = noteView(h ? structuredClone(h) : null);
    const stale = !!(store.explainFailed?.[id] || store.stale?.[id] || (h?.file && h.file !== ctx.file) ||
      (h?.sourceHeadSha && h.sourceHeadSha !== target.headSha));
    const body = typeof view.body === 'string' ? view.body.trim() : '';
    const usable = /[\p{L}\p{N}]/u.test(body) && !/^(?:[⚠✗❌\s*【\[(]*(?:错误|生成失败|说明生成失败|生成说明失败|未生成|待生成|暂无说明|error\b|failed\b|todo\b|n\/a\b))/i.test(body);
    notes[id] = { version: view.cur, contentHash: body ? digest(body) : null, sourceHeadSha: h?.sourceHeadSha || null,
      valid: !stale && usable, stale };
    if (!stale && h?.evidenceCheck?.ok) {
      codeRefs[id] = validRefs(list(h.evidence).filter(r => r.kind === 'code').map(r => ({
        ...r, line: r.line || r.startLine, revision: h.sourceHeadSha
      })), target);
    }
  }

  const { completeness, successfulFiles, explained } = checkCoverage(store, target, fileIds, requiredFiles,
    keyFiles, requiredHunks, notes, checks);
  const citedNotes = Object.values(store.hunks || {}).flatMap(h => list(h.evidence).filter(r => r.kind === 'doc' && r.actuallyRead));
  const documents = [...list(store.kbReferences), ...list(evidence.documents), ...citedNotes].map(d => ({
    id: d.id, version: d.version, type: d.type, authority: d.authority, status: d.status, headSha: d.headSha,
    sections: list(d.sections), actuallyRead: d.actuallyRead === true, adr: d.adr === true, reviewed: d.reviewed === true
  }));
  for (const doc of documents) doc.reason = documentGap(doc, target);
  const applicableDocs = documents.filter(d => !d.reason);
  const changes = requiredFiles.filter(p => !isNonCodePath(p) && !isTestPath(p)).flatMap(p => fileIds.get(p));
  const behaviors = unique(Array.isArray(scope.behaviors) ? scope.behaviors : changes);
  const designRequired = scope.designRequired === true || list(scope.triggers).some(t => policy.designTriggers.includes(t));
  // 复核命令可以定位运行线索。只有同时具备断言、实际结果和行为关联的记录才能判条款。
  const verificationRuns = [];
  for (const [hid, rows] of Object.entries(store.findings || {})) list(rows).forEach((f, index) => {
    if (!f.sourceHeadSha || f.sourceHeadSha !== target.headSha) return;
    list(f.verification?.commands).forEach((cmd, n) => {
      if (cmd.origin !== 'agent' || !cmd.output || !cmd.cmd) return;
      const paths = unique(assertions.map(a => a.path).filter(path => cmd.cmd.includes(path)));
      if (paths.length) verificationRuns.push({ finding: f.id || hid + ':' + index, revision: f.fv || 1,
        commandIndex: n, paths, headSha: f.sourceHeadSha, commandHash: digest(cmd.cmd), outputHash: digest(cmd.output) });
    });
  });
  const mr = store.mr && [store.mr.projectId, store.mr.iid].every(n => /^[0-9]+$/.test(String(n)))
    ? { projectId: String(store.mr.projectId), iid: String(store.mr.iid) } : null;
  return { target, evidence, anchors, assertions, codeRefs, applicableDocs, completeness,
    snapshot: { ...target, mr, anchors, codeRefs, verificationRuns, behaviors, requiredFiles, keyFiles, requiredHunks, notes, documents, assertions,
      exclusions: [...excluded, ...checkScope.skipped.map(x => ({ ...x, scope: 'files' })), ...noteScope.skipped.map(x => ({ ...x, scope: 'hunks' }))],
      findingStates: { ...store.findingStates }, checkRun: meta.currentRuns?.findings || null,
      checkedAt: meta.findingsAt || completeness.failures.at || null,
      successfulFiles, explainedHunks: explained, designRequired,
      scope: structuredClone(scope), testRuns: structuredClone(list(evidence.testRuns || store.testRuns)) } };
}

function commentRevision(item) { return item.revision || item.updatedAt || item.createdAt; }
function targetStamp(target) {
  return { base: target.diffBaseSha || target.baseSha, head: target.headSha, fingerprint: target.diffFingerprint };
}
function sameConfirmation(c, comment, target, project) {
  const stamp = targetStamp(target);
  return !!project && !!stamp.head && !!stamp.base && c?.status === 'confirmed' && c.authorized === true && c.project === project &&
    c.target?.head === stamp.head && c.target.base === stamp.base && c.target.fingerprint === stamp.fingerprint &&
    c.revision === commentRevision(comment) && c.bodyHash === digest(comment.body);
}
function linkedFinding(store, hid, id) {
  return (store.findings?.[hid] || []).find(f => f.commentId === id || f.sourceCommentId === id);
}
function findingStillValid(f, target) {
  return f.status === 'adopted' && !f.suppressed && !['need_confirm','refuted'].includes(f.verification?.status) &&
    !f.resolvedAt && f.unresolved !== false && (!f.sourceHeadSha || f.sourceHeadSha === target.headSha);
}

// 使用请求鉴权后的用户名和服务器读取的评论、修订与行号。客户端不能提交确认记录或证据路径。
function changeConfirmation(store, body, actor, at, current, remove) {
  const { hunkId, commentId, severity, reason } = body;
  const thread = threadComments(store.comments?.[hunkId]).find(t => [t.root,...t.replies].some(c => c.id === commentId));
  const item = thread && [thread.root,...thread.replies].find(c => c.id === commentId);
  if (!item) throw Object.assign(new Error('找不到该条评论'), {status: 404});
  const previous = item.confirmation;
  if (remove) {
    if (!previous) return { item, changed: false };
    item.confirmationHistory = [...(item.confirmationHistory || []), { ...previous, revokedBy: actor, revokedAt: at, revokeReason: reason || '' }];
    item.confirmation = null;
  } else {
    if (!SEVERITIES.includes(severity) || typeof reason !== 'string' || !reason.trim()) {
      throw Object.assign(new Error('请选择有效严重度并填写人工验证理由'), {status: 400});
    }
    const target = targetOf(store, current), project = projectKeyOf(store);
    const stamp = targetStamp(target);
    const revision = commentRevision(item);
    const ctx = store.contexts?.[hunkId];
    if (!project || !stamp.head || !stamp.base || !revision || !ctx || store.stale?.[hunkId] ||
        item.sourceHeadSha && item.sourceHeadSha !== stamp.head) conflict('缺少当前项目、评论修订或有效比对，请刷新比对');
    const finding = linkedFinding(store, hunkId, item.id);
    if (thread.resolved || item.status !== 'published' || item.resolvedAt || item.unresolved === false ||
        (finding && !findingStillValid(finding, target))) conflict('评论已关闭或关联发现尚待有效复核');
    const linkedRevision = finding ? finding.revision || finding.fv || 1 : null;
    if (sameConfirmation(previous, item, target, project) && previous.linkedRevision === linkedRevision &&
        !(Date.parse(finding?.actedAt) > Date.parse(previous.at))) return { item, changed: false };
    const refs = positions(ctx, target);
    const anchor = refs.find(r => r.side === 'head') || refs[0];
    const evidenceRefs = validRefs(anchor ? [anchor] : [], target);
    if (!evidenceRefs.length) conflict('评论缺少可复查的目标修订行号');
    if (previous) item.confirmationHistory = [...(item.confirmationHistory || []), previous];
    item.confirmation = { status: 'confirmed', authorized: true, by: actor, at, project, severity, reason: reason.trim(),
      target: stamp, revision, bodyHash: digest(item.body), evidenceRefs, source: 'human_direct',
      linkedRevision };
  }
  return { item, changed: true };
}

function collectIssues(store, data, generatedAt) {
  const { target, anchors } = data;
  const sources = [], pendingCandidates = [], excluded = [], facts = new Map();
  const linked = new Set(), closedComments = new Set();
  for (const rows of Object.values(store.comments || {})) {
    for (const thread of threadComments(rows)) {
      for (const c of [thread.root, ...thread.replies]) {
        if (thread.resolved || c.status === 'dismissed') closedComments.add(c.id);
      }
    }
  }
  for (const rows of Object.values(store.findings || {})) for (const f of list(rows)) if (f.commentId) linked.add(f.commentId);
  function classify(item, id, hunkId, kind, revision, threadClosed) {
    const c = item.confirmation || {}, status = item.status;
    const review = item.verification?.status || null;
    const ref = { id, kind, revision, hunkId };
    const located = c.evidenceRefs || item.evidenceRefs ||
      (kind === 'finding' && item.evidence && anchors[hunkId] ? [anchors[hunkId]] : []);
    const refs = validRefs(located, target);
    const title = kind === 'finding' ? item.title : '人工评论';
    const candidate = { ...ref, title, status, verification: review,
      evidenceRefs: anchors[hunkId] ? [anchors[hunkId]] : [] };
    const source = { ...ref, status, verification: review, confirmation: structuredClone(item.confirmation || null),
      actedBy: item.actedBy || null, actedAt: item.actedAt || null, commentId: item.commentId || item.sourceCommentId || null,
      contentHash: digest([item.title, item.body, item.description, item.evidence, item.severity, item.suggestion]),
      severity: item.severity || null, resolved: !!(item.resolvedAt || threadClosed || status === 'resolved') };
    sources.push(source);
    function omit(reason) { source.reason = reason; excluded.push({ ...ref, reason }); }
    if (status === 'dismissed' || review === 'refuted' || item.suppressed?.reason === 'refuted') return omit('已驳回或推翻');
    if (source.resolved || item.unresolved === false) return omit('已解决');
    if (kind === 'comment' && linked.has(id) && !item.confirmation) return omit('关联采纳评论');
    if (kind === 'comment' && !c.status && !['blocking','question'].includes(item.type)) return omit('普通建议或笔记');
    const ctxPresent = Object.hasOwn(store.contexts || {}, hunkId);
    const adopted = status === 'adopted' || (kind === 'comment' && status === 'published' && c.adopted === true);
    // 只有授权确认记录可以指定严重度、事实归属和风险；模型 severity/confirmed 仅作候选信息。
    const direct = kind === 'comment' && c.source === 'human_direct';
    const linkedSource = direct && linkedFinding(store, hunkId, id);
    const confirmedTarget = direct
      ? status === 'published' && sameConfirmation(c, item, target, projectKeyOf(store)) &&
        (linkedSource ? findingStillValid(linkedSource, target) && !(Date.parse(linkedSource.actedAt) > Date.parse(c.at)) &&
          (linkedSource.revision || linkedSource.fv || 1) === c.linkedRevision : c.linkedRevision == null)
      : adopted && !!target.repo && c.project === target.repo && c.revision === revision &&
        c.headSha && c.headSha === target.headSha && c.applicableToTarget === true && c.unresolved === true &&
        [c.contract, c.trigger, c.impact].every(v => typeof v === 'string' && v.trim());
    const valid = confirmedTarget && ctxPresent && review !== 'need_confirm' && !item.suppressed && !store.stale?.[hunkId] &&
      c.status === 'confirmed' && c.authorized === true &&
      typeof c.by === 'string' && c.by.trim() && Date.parse(c.at) <= Date.parse(generatedAt) &&
      !(Date.parse(item.actedAt) > Date.parse(c.at)) && typeof c.reason === 'string' && c.reason.trim() &&
      (!item.sourceHeadSha || item.sourceHeadSha === target.headSha) && revision != null && refs.length && SEVERITIES.includes(c.severity);
    if (!valid) {
      source.reason = review === 'need_confirm' ? '复核待补证' : '缺少当前修订的有效人工确认';
      pendingCandidates.push({ ...candidate, reason: source.reason });
      return;
    }
    // 显式关联的采纳评论复用 finding 的事实身份。独立评论用人工指出的问题和影响位置归并。
    const linkedRef = linkedSource && sources.find(s => s.kind === 'finding' && s.hunkId === hunkId &&
      (s.commentId === id || s.id === linkedSource.id));
    const location = c.impactLocation || refs[0];
    const identity = c.factId || [direct ? item.body.trim() : c.contract.trim(), direct ? c.reason.trim() : c.trigger.trim(),
      location.path || location.artifactId || location, location.line || null];
    const factId = linkedRef?.factId || digest([target.headSha, identity]).slice(0, 24);
    const fact = { factId, title: kind === 'comment' ? c.summary || (direct && item.body) || '人工直接验证的问题' : title, severity: c.severity,
      origin: ((kind === 'comment' && item.via !== 'ai') || item.origin === 'human_comment') ? 'human_comment' : 'ai',
      owner: c.owner || null, disposition: c.disposition || null, confirmedBy: c.by, confirmedAt: c.at, reason: c.reason,
      dimension: ['code','testing'].includes(c.dimension) ? c.dimension : null,
      riskEvidence: structuredClone(c.riskEvidence || {}), evidenceRefs: refs, sources: [ref] };
    const previous = facts.get(factId);
    if (previous) {
      const latest = Date.parse(previous.confirmedAt) > Date.parse(c.at) ? previous : fact;
      facts.set(factId, { ...latest, ...(direct && { riskEvidence: previous.riskEvidence, dimension: previous.dimension,
        owner: previous.owner, disposition: previous.disposition }), sources: [...previous.sources, ref], evidenceRefs: [...previous.evidenceRefs, ...refs] });
    } else facts.set(factId, fact);
    source.factId = factId;
    if (linkedRef && !linkedRef.factId) {
      // 已采纳的 AI 发现可以通过它自己的镜像评论得到人工复核，保留两端来源。
      const candidateIndex = pendingCandidates.findIndex(p => p.kind === 'finding' &&
        p.hunkId === hunkId && p.id === linkedRef.id);
      if (candidateIndex >= 0) {
        pendingCandidates.splice(candidateIndex, 1);
        linkedRef.factId = factId;
        linkedRef.reason = '经关联评论人工确认';
        facts.get(factId).sources.push({ kind: linkedRef.kind, id: linkedRef.id, hunkId, revision: linkedRef.revision });
      }
    }
  }
  for (const [hid, rows] of Object.entries(store.findings || {})) list(rows).forEach((f, i) => {
    const current = ensureFinding(structuredClone(f));
    classify(current, current.id || hid + ':' + i, hid, 'finding', f.revision || f.fv || current.fv || 1,
      closedComments.has(f.commentId) || closedComments.has(f.sourceCommentId));
  });
  for (const [hid, rows] of Object.entries(store.comments || {})) {
    for (const t of threadComments(rows)) for (const c of [t.root, ...t.replies]) {
      classify(c, c.id, hid, 'comment', commentRevision(c), t.resolved);
    }
  }
  return { formalIssues: [...facts.values()], pendingCandidates, sources, excluded };
}

module.exports = { positions, changeConfirmation, cachedMrDiff, collectEvidence, collectIssues, targetOf, validRefs, conflict, digest };
