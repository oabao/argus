// 估算、入队复核共用同一套 hunk 判据。files 已按当前目录过滤和本次选区裁剪。
'use strict';

function retryHunkIds(files, store, kind, expectsAgent, jobFailure) {
  const failures = store?.meta?.findingsFailures;
  const failedFiles = new Set((failures?.files || []).map(f => f.path || f));
  const timestamp = at => typeof at === 'number' || typeof at === 'string' ? new Date(at).getTime() : NaN;
  // findingStates 随快照保存；老产物缺少快照时间时，用最近一次检查时间。
  const stateAt = timestamp(store?.updatedAt ?? store?.meta?.findingsAt);
  const savedAt = timestamp(failures?.at);
  const jobAt = timestamp(jobFailure?.at);
  const jobFiles = new Set(savedAt > jobAt ? [] : jobFailure?.paths || []);
  const failedIds = failures?.hunkIds && new Set(failures.hunkIds);
  const jobIds = jobFailure?.hunkIds && new Set(jobFailure.hunkIds);
  const ids = [];
  for (const file of files) {
    for (const { id } of file.hunks) {
      if (kind === 'findings') {
        const status = store?.findingStates?.[id];
        const checked = ['fresh', 'reused-unchanged', 'reused-no-dependency'].includes(status);
        const newerFailure = (savedAt > stateAt && failedFiles.has(file.path) && (!failedIds || failedIds.has(id))) ||
          (jobAt > stateAt && jobFiles.has(file.path) && (!jobIds || jobIds.has(id)));
        if (!checked || newerFailure) ids.push(id);
      } else {
        const note = store?.hunks?.[id];
        const wrongSource = expectsAgent ? note?.via === 'model' : note?.via === 'agent';
        if (!String(note?.body || '').trim() || store?.explainFailed?.[id] || wrongSource) ids.push(id);
      }
    }
  }
  return ids;
}

// 任务排队期间其它任务也可能补好了这些改动。只在已确认的 files 中再次筛选。
function filterRetryFiles(files, store, kind, expectsAgent, failure) {
  const ids = new Set(retryHunkIds(files, store, kind, expectsAgent, failure));
  return files.map(file => ({ ...file, hunks: file.hunks.filter(h => ids.has(h.id)) })).filter(file => file.hunks.length);
}

if (typeof module !== 'undefined') module.exports = { retryHunkIds, filterRetryFiles };
