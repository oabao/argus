// 任务记录是只读投影。队列的执行身份、MR 的展示身份、可打开的产物 key 分别处理。
'use strict';
const fs = require('fs');
const crypto = require('crypto');
const identity = require('../gitlab/identity');
const { findingsSummary, commentsSummary } = require('./contract');
const { leaseExpired } = require('../queue/inqueue');

const live = j => j.status === 'running' || j.status === 'pending';
const newest = (a, b) => String(b || '').localeCompare(String(a || ''));
const artifactTime = s => s.updatedAt || s.stats?.at || s.meta?.generatedAt || '';
const legacyRoundId = ids => 'legacy-' + crypto.createHash('sha256').update(JSON.stringify(ids)).digest('hex').slice(0, 20);
const sameNumbers = (a, b) => a.projectId === b.projectId && a.iid === b.iid;

function rowIdentity(mr, key, id) {
  if (!mr) return null;
  const name = mr.instanceId && !identity.isValidInstanceId(mr.instanceId)
    ? JSON.stringify([mr.instanceId, mr.projectId, mr.iid]) : identity.mrIdentityOf(mr);
  return mr.instanceId ? name : name + '@' + (key || id);
}

function presetLabel(config) {
  if (!config) return '';
  return config.preset?.name || config.preset?.id || config.sourcePresetId ||
    (config.mode ? '按模式跑（' + config.mode + '）' : config.kind || config.via ? '未指定组合' : '');
}

function artifactPresets(meta) {
  const current = meta?.runConfig;
  if (!current) return [];
  const sameRound = current.historyRound ? (meta.runs || [])
    .map(r => r.runConfig).filter(r => r?.historyRound === current.historyRound) : [];
  return [...new Set([current, ...sameRound].map(presetLabel).filter(Boolean))];
}

function artifactFields(key, s) {
  const f = findingsSummary(s), c = commentsSummary(s);
  return {
    key, repo: s.repo || '', repoExists: !!s.repo && fs.existsSync(s.repo),
    source: s.source || null, base: s.base || '', target: s.target || '',
    mr: s.mr ? { iid: s.mr.iid, title: s.mr.title, author: s.mr.author || '',
      webUrl: s.mr.webUrl, background: s.mr.background || '' } : null,
    intent: String(s.meta?.intent || '').slice(0, 800), files: s.stats?.files ?? null,
    hunks: s.stats?.hunks ?? Object.keys(s.contexts || {}).length, covered: Object.keys(s.hunks || {}).length,
    findings: { total: f.total, blocker: f.bySeverity.blocker, major: f.bySeverity.major },
    comments: { threads: c.threads, open: c.open }, generatedAt: s.meta?.generatedAt || null,
    openedAt: artifactTime(s) || null, hasMeta: !!s.meta
  };
}

function jobView(j, positions, now) {
  const p = j.payload || {};
  let state = j.status;
  if (state === 'pending') state = 'queued';
  else if (state === 'running' && j.canceled) state = 'stopping';
  else if (leaseExpired(j, now)) state = 'stale';
  else if (state === 'done' && j.error) state = 'failed';
  else if (state === 'done' && j.partial?.failed > 0) state = 'partial';
  const reason = j.error || j.abandonReason || ({
    partial: j.partial?.failed + ' 项失败', failed: '任务失败，未记录详细原因', abandoned: '已由其他任务接手',
    canceled: '任务已停止'
  })[state] || '';
  return {
    jobId: j.id, key: p.key || null, repo: String(p.storeRepo || p.repo || ''),
    base: p.base || '', target: p.target || '', type: j.type, label: j.label || j.type,
    status: j.status === 'pending' ? 'queued' : j.status, state,
    position: state === 'queued' ? positions.get(j.id) || null : null,
    createdAt: j.createdAt || null, startedAt: j.startedAt || null, finishedAt: j.finishedAt || null,
    updatedAt: j.updatedAt || j.startedAt || j.createdAt || null,
    progress: (Array.isArray(j.progress) ? j.progress : []).slice(-10), by: String(p.jobOwner || ''), error: String(reason).slice(0, 300),
    cancelable: live(j) && !j.canceled
  };
}

function resultOf(counts) {
  if (counts.partial || (counts.failed && counts.done)) return 'partial';
  if (counts.failed) return 'failed';
  if (counts.abandoned) return 'abandoned';
  if (counts.canceled) return 'canceled';
  return counts.done ? 'done' : 'artifact';
}

// 旧 job 的确切成员证据来自 webhook 入队清单和产物上的当前 run 指针。
function legacyRounds(reviews, events, byId) {
  const byJob = new Map();
  for (const e of events) {
    const ids = (e.jobs || []).map(j => j.id).filter(Boolean);
    const complete = ids.length > 0 && ids.every(id => byId.has(id));
    if (!ids.length && e.jobId) ids.push(e.jobId);
    if (!ids.length) continue;
    const round = legacyRoundId(ids.slice().sort());
    for (const id of ids) byJob.set(id, { round, complete });
  }
  const byKeyRun = new Map();
  for (const j of byId.values()) {
    if (j.payload?.runId) byKeyRun.set(j.payload.key + '/' + j.payload.runId, j);
  }
  for (const { key, store } of reviews) {
    // 两条 currentRuns 指针各自保留到下次同类任务，可能分别属于两次独立重跑。
    const roots = Object.values(store.meta?.currentRuns || {}).map(id => byKeyRun.get(key + '/' + id))
      .filter(j => j && !byJob.has(j.id)).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    let prior;
    for (const j of roots) {
      const overlap = prior && j.createdAt && (live(prior) || prior.finishedAt >= j.createdAt) &&
        prior.type !== j.type && (prior.payload.headSha || '') === (j.payload.headSha || '');
      byJob.set(j.id, { round: overlap ? byJob.get(prior.id).round : legacyRoundId([j.id]), complete: false });
      prior = j;
    }
  }
  return byJob;
}

function buildHistory({ reviews, jobs, events, deleted, visible, mayStop, snapshot, now }) {
  reviews = reviews.filter(r => r.store && /^[0-9a-f]{16}$/.test(r.key));
  jobs = jobs.filter(j => j?.id);
  const byKey = new Map(), groups = new Map(), byId = new Map(jobs.map(j => [j.id, j]));
  const evidence = (key, mr) => {
    if (!key || !mr) return;
    if (!byKey.has(key)) byKey.set(key, new Map());
    byKey.get(key).set(identity.mrIdentityOf(mr), mr);
  };
  const storeOwners = new Map();
  for (const { key, store } of reviews) {
    const mr = identity.historyIdentity(store.mr, store.repo);
    if (mr) storeOwners.set(key, mr);
    evidence(key, mr);
  }
  for (const d of deleted) evidence(d.id, d.mr);
  for (const j of jobs) evidence(j.payload?.key, identity.historyIdentity(j.payload?.mr, j.payload?.storeRepo || j.payload?.repo));
  function resolve(mr, key) {
    if (mr?.instanceId) return mr;
    const stored = storeOwners.get(key);
    if (stored && (!mr || sameNumbers(mr, stored))) return stored;
    const candidates = [...(byKey.get(key)?.values() || [])].filter(m => !mr || sameNumbers(mr, m));
    if (!mr && candidates.some(m => !sameNumbers(m, candidates[0]))) return null;
    const known = candidates.filter(m => m.instanceId);
    if (known.length === 1) return known[0];
    return mr || (candidates.length ? { ...candidates[0], instanceId: '' } : null);
  }
  const resolvedJobs = new Map();
  function jobMr(j) {
    if (j.type === 'clone' || j.type === 'fetch') return null;
    if (resolvedJobs.has(j.id)) return resolvedJobs.get(j.id);
    resolvedJobs.set(j.id, null); // 损坏的父引用可能形成环
    const p = j.payload || {};
    const own = identity.historyIdentity(p.mr, p.storeRepo || p.repo);
    const parent = byId.get(p.parentJobId);
    const inherited = parent && jobMr(parent);
    const fromKey = resolve(own, p.key);
    const mr = !fromKey?.instanceId && inherited && (!fromKey || sameNumbers(fromKey, inherited)) ? inherited : fromKey;
    resolvedJobs.set(j.id, mr);
    return mr;
  }
  function group(id, mr) {
    if (!groups.has(id)) groups.set(id, { id, mr, reviews: [], jobs: [] });
    return groups.get(id);
  }
  const cuts = new Map(), deletedKeys = new Map();
  for (const d of deleted) {
    const id = rowIdentity(resolve(d.mr, d.id), d.id);
    if (id && (!cuts.has(id) || cuts.get(id) < d.at)) cuts.set(id, d.at);
    deletedKeys.set(d.id, d.at);
  }
  const localReviews = [], localJobs = new Map(), active = [], items = [], taskItems = [];
  // 刚删完的旧任务仍可能收尾落盘，updatedAt 不能当作重新创建的证据。
  const jobStarts = new Map();
  function started(j) {
    if (jobStarts.has(j.id)) return jobStarts.get(j.id);
    const p = j.payload || {};
    jobStarts.set(j.id, j.createdAt || '');
    const parent = byId.get(p.parentJobId);
    const at = p.historyStartedAt || (parent && started(parent)) || j.createdAt || '';
    jobStarts.set(j.id, at);
    return at;
  }
  const latestStart = new Map();
  for (const j of jobs) {
    const key = j.payload?.key, at = started(j);
    const id = rowIdentity(jobMr(j), key, j.id);
    if (key && id && at > (latestStart.get(id + '/' + key) || '')) latestStart.set(id + '/' + key, at);
  }
  for (const r of reviews) {
    const owner = storeOwners.get(r.key);
    const mr = owner && resolve(owner, r.key);
    const id = rowIdentity(mr, r.key);
    const cut = [cuts.get(id), deletedKeys.get(r.key)].filter(Boolean).sort().pop();
    if (cut) {
      const start = [r.store.historyStartedAt || r.store.meta?.runConfig?.at, latestStart.get(id + '/' + r.key)].filter(Boolean).sort().pop() || '';
      if ((id ? start : artifactTime(r.store)) <= cut) continue;
    }
    if (id) group(id, mr).reviews.push(r);
    else localReviews.push(r);
  }
  const positions = new Map((snapshot.waiting || []).map(w => [w.id, w.position]));
  const reviewsByLocalKey = new Set(localReviews.map(r => r.key));
  const legacy = legacyRounds(reviews, events, byId);
  const roundOf = (j, seen = new Set()) => {
    const saved = j.payload?.historyRound;
    if (saved && saved !== j.payload.parentJobId) return { round: saved, complete: true };
    if (legacy.has(j.id)) return legacy.get(j.id);
    const parent = byId.get(j.payload?.parentJobId);
    if (parent && !seen.has(parent.id)) {
      seen.add(j.id);
      return roundOf(parent, seen);
    }
    return { round: legacyRoundId([saved || j.id]), complete: false };
  };
  for (const j of jobs) {
    if (!visible(j)) continue;
    const p = j.payload || {}, mr = jobMr(j), id = rowIdentity(mr, p.key, j.id);
    const cut = [cuts.get(id), deletedKeys.get(p.key)].filter(Boolean).sort().pop();
    if (cut && started(j) <= cut) continue;
    const view = jobView(j, positions, now);
    view.cancelable = view.cancelable && mayStop;
    if (!mr) {
      if (!localJobs.has(p.key) || newest(view.createdAt, localJobs.get(p.key).createdAt) < 0) localJobs.set(p.key, view);
      if (live(j)) active.push(view);
      else if (!reviewsByLocalKey.has(p.key)) taskItems.push(jobOnly(view));
      continue;
    }
    // 停止后刷新时仍能认出后继，即使中间的父任务已结束、未列入当前展示轮次。
    if (view.cancelable) {
      const ancestors = new Set();
      let parent = byId.get(p.parentJobId);
      while (parent && parent.id !== j.id && !ancestors.has(parent.id) && visible(parent) &&
          rowIdentity(jobMr(parent), parent.payload?.key, parent.id) === id) {
        ancestors.add(parent.id);
        parent = byId.get(parent.payload?.parentJobId);
      }
      view.ancestorJobIds = [...ancestors];
    }
    const { round, complete } = roundOf(j);
    group(id, mr).jobs.push({ ...view, round, identifiedRound: complete,
      roundStart: started(j) });
  }

  function lastResult(j) {
    return j ? { id: j.jobId, by: j.by, status: j.status === 'queued' ? 'pending' : j.status, error: j.error, startedAt: j.startedAt, finishedAt: j.finishedAt } : null;
  }
  function jobOnly(j) {
    return { ...artifactFields(null, {}), ...j, key: null, rowId: 'job-' + j.jobId, active: false,
      openedAt: j.finishedAt || j.updatedAt, job: lastResult(j), jobs: [j], jobIds: [j.jobId], activeJobIds: [], cancelableJobIds: [] };
  }
  for (const { key, store } of localReviews) {
    const j = localJobs.get(key);
    items.push({ ...artifactFields(key, store), job: lastResult(j), active: !!j && ['running', 'queued'].includes(j.status) });
  }
  for (const g of groups.values()) {
    if (!g.jobs.length && !g.reviews.length) continue;
    const starts = new Map();
    for (const j of g.jobs) {
      if (!starts.has(j.round) || j.roundStart < starts.get(j.round)) starts.set(j.round, j.roundStart);
    }
    const round = [...starts.keys()].sort((a, b) => newest(starts.get(a), starts.get(b)) || newest(a, b))[0] || null;
    g.jobs.sort((a, b) => newest(a.createdAt, b.createdAt) || a.jobId.localeCompare(b.jobId));
    const members = g.jobs.filter(j => j.round === round);
    const running = g.jobs.filter(j => ['running', 'queued'].includes(j.status));
    const all = members.concat(running.filter(j => j.round !== round));
    const counts = { running: 0, queued: 0, stopping: 0, stale: 0, done: 0, failed: 0, partial: 0, canceled: 0, abandoned: 0 };
    for (const j of members) counts[j.state]++;
    const currentKeys = new Set(members.map(j => j.key));
    const memberIds = new Set(members.map(j => j.jobId));
    const belongsToRound = r => {
      if (!currentKeys.has(r.key)) return false;
      const meta = r.store.meta || {};
      if (meta.runSnapshot?.jobId) return memberIds.has(meta.runSnapshot.jobId);
      const knownRuns = (meta.runs || []).filter(run => run.jobId);
      if (knownRuns.length) return knownRuns.some(run => memberIds.has(run.jobId));
      const started = r.store.historyStartedAt;
      return !!started && started >= starts.get(round);
    };
    g.reviews.sort((a, b) => Number(belongsToRound(b)) - Number(belongsToRound(a)) ||
      newest(artifactTime(a.store), artifactTime(b.store)) || a.key.localeCompare(b.key));
    const artifact = g.reviews.find(r => r.store.mr) || g.reviews[0];
    const fields = artifactFields(artifact?.store.mr ? artifact.key : null, artifact?.store || {});
    const state = running.length
      ? ['running', 'stopping', 'stale', 'queued'].find(st => running.some(j => j.state === st))
      : resultOf(counts);
    const first = running.find(j => j.state === state && j.cancelable) || running.find(j => j.state === state) ||
      members.find(j => j.state === state || (state === 'partial' && j.state === 'failed')) || members[0];
    const recent = (running.length ? running : members).filter(j => j.progress.length).sort((a, b) => newest(a.updatedAt, b.updatedAt))[0];
    const error = members.find(j => j.state === 'failed' && j.error)?.error || members.find(j => j.error)?.error || '';
    const places = running.map(j => j.position).filter(n => n > 0);
    const roots = members.map(j => byId.get(j.jobId)).filter(j => j?.payload?.mr);
    const origin = roots[0]?.payload.mr || byId.get(first?.jobId)?.payload?.mr;
    const savedMr = artifact?.store.mr;
    const currentPresetLabels = roots.map(j => {
      const stored = artifact?.store.meta?.runs?.find(r => r.jobId === j.id)?.runConfig;
      return presetLabel(stored) || presetLabel(j.payload);
    }).filter(Boolean);
    const roundPresets = members.length ? [...new Set(currentPresetLabels)] : artifactPresets(artifact?.store.meta);
    const row = {
      ...fields, jobId: first?.jobId || null, type: first?.type, label: first?.label,
      base: first?.base || fields.base, target: first?.target || fields.target, repo: fields.repo || identity.mrIdentityOf(g.mr),
      roundPresets,
      rowId: g.id, mr: { instanceName: origin?.instanceName || savedMr?.instanceName || '',
        instanceHost: origin?.instanceHost || savedMr?.instanceHost || identity.displayInstance({ baseUrl: origin?.webUrl || savedMr?.webUrl }).instanceHost,
        title: origin?.title || '', ...fields.mr, ...g.mr }, roundId: round,
      artifactPrevious: !!artifact && !!members.length && !belongsToRound(artifact),
      jobs: all.map(j => ({ ...j, previousRound: j.round !== round })),
      jobIds: all.map(j => j.jobId), activeJobIds: running.map(j => j.jobId),
      cancelableJobIds: running.filter(j => j.cancelable).map(j => j.jobId),
      status: running.length && state !== 'queued' ? 'running' : state,
      state: state === 'done' && !members.every(j => j.identifiedRound) ? (fields.key ? 'artifact' : 'lastDone') : state,
      position: state === 'queued' && places.length ? Math.min(...places) : null,
      counts, by: first?.by || '', createdAt: first?.createdAt, startedAt: first?.startedAt,
      updatedAt: first?.updatedAt, openedAt: [fields.openedAt, first?.finishedAt, first?.createdAt].sort().filter(Boolean).pop() || null,
      progress: recent ? recent.progress.map(line => recent.label + ' · ' + line) : [],
      active: !!running.length, job: first ? { ...lastResult(first), ...(state === 'failed' || state === 'partial' ? { status: 'failed' } : {}), error } : null, error
    };
    (row.active ? active : row.key ? items : taskItems).push(row);
  }
  active.sort((a, b) => Number(a.status === 'queued') - Number(b.status === 'queued') ||
    (a.position ?? Infinity) - (b.position ?? Infinity) || String(a.startedAt || '').localeCompare(String(b.startedAt || '')) ||
    String(a.jobId).localeCompare(String(b.jobId)));
  const order = (a, b) => newest(a.openedAt, b.openedAt) || String(a.rowId || a.key).localeCompare(String(b.rowId || b.key));
  items.sort(order);
  taskItems.sort(order);
  // items 保持旧契约：只包含可按 key 打开的产物；无产物终态仍可查状态、错误和任务 ID。
  return { active, items: items.slice(0, 60), taskItems: taskItems.slice(0, 60) };
}

module.exports = { buildHistory, artifactPresets };
