'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createApi } = require('../src/http/api');
const { createGitlab } = require('../src/gitlab/client');
const { createGateway } = require('../src/gitlab/gateway');
const { createMrNoteStore } = require('../src/gitlab/mrnote');
const { InProcessQueue, enqueueFollowUp } = require('../src/queue/inqueue');
const { buildHistory } = require('../src/core/taskhistory');
const { displayInstance } = require('../src/gitlab/identity');
const { webhookUrl } = require('../src/gitlab/secrets');

const A = 'gli_aaaaaaaa', key = '1111222233334444';
const event = { object_kind: 'merge_request', project: { id: 2 },
  object_attributes: { iid: 1, action: 'open', last_commit: { id: 'head' } } };
const diffText = 'diff --git a/x.js b/x.js\n--- a/x.js\n+++ b/x.js\n@@ -1 +1 @@\n-old\n+new\n';

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}
function memory() {
  const rows = new Map();
  return {
    get: (col, id) => structuredClone(rows.get(col + '/' + id) || null),
    put: (col, row) => rows.set(col + '/' + row.id, structuredClone(row)),
    delete: (col, id) => rows.delete(col + '/' + id),
    list: col => [...rows].filter(([k]) => k.startsWith(col + '/')).map(([, v]) => structuredClone(v))
  };
}
function fixture() {
  const meta = memory(), artifacts = new Map();
  const record = { id: A, name: '东区', rev: 1, baseUrl: 'https://git.test:8929', publicBaseUrl: 'https://argus.test/east',
    token: 'fixture', webhookSecret: 'fixture-hook', enabled: true, autoReview: {}, status: { state: 'ok' } };
  const instances = { get: async id => id === A ? record : null, getSync: id => id === A ? record : null,
    list: async () => [record], warmup: async () => {}, listSync: () => [record] };
  const mr = { projectId: '2', iid: 1, title: 'same', instanceId: A, lastCommit: 'head', targetBranch: 'main', sourceBranch: 'f' };
  const calls = [], fault = {}, remote = { description: '用户正文', noteId: 31 };
  const client = createGitlab({ gitlab: record });
  Object.assign(client, {
    getMRDiff: async () => ({ mr: { ...mr }, diffText }),
    getMR: async () => ({ description: remote.description }),
    getProject: async () => ({ id: '2', pathWithNamespace: 'team/test' }),
    updateMRDescription: async (pid, iid, body) => {
      calls.push(['description', body]); if (fault.desc) throw Error('GitLab HTTP 403');
      remote.description = body; return {};
    },
    postMRNote: async (pid, iid, body) => {
      calls.push(['create', body]); if (fault.note) throw Error('GitLab HTTP 403'); return { id: remote.noteId };
    },
    editMRNote: async (pid, iid, id, body) => {
      assert.equal(id, remote.noteId); calls.push(['edit', body]);
      if (fault.note) throw Error('GitLab HTTP 403'); return { id };
    },
    deleteMRNote: () => assert.fail('原评论不能删除')
  });
  const gitlab = createGateway({ instances, config: {}, createClient: cfg => Object.assign(Object.create(client), { verifyWebhook: createGitlab(cfg).verifyWebhook }) });
  const queue = new InProcessQueue(meta, { concurrency: 1 });
  const presets = { get: async () => ({ name: '团队', scope: 'team' }), checkRefs: () => ({ ok: true }) };
  const deps = { queue, instances, gitlab, presets, config: {}, trigger: {}, llm: { loadSettings: () => ({}) },
    artifacts: { loadReview: async k => structuredClone(artifacts.get(k)), saveReview: async (k, v) => artifacts.set(k, structuredClone(v)), storeKey: () => key }, meta };
  const api = createApi(deps);
  async function request(url, body, header = record.webhookSecret, method = 'POST') {
    const req = { method, url, headers: { 'x-gitlab-token': header } };
    const res = { writeHead(status) { this.status = status; }, end(s) { this.body = JSON.parse(s); } };
    await api.handleApi(req, res, url.split('?')[0], body, { role: 'owner', username: 'owner' });
    return res;
  }
  const deliver = () => request('/api/webhook/gitlab?gl=' + A, event);
  const seed = () => artifacts.set(key, { repo: 'gitlab-mr:' + A + ':2!1', mr, contexts: {}, hunks: {}, findings: {}, meta: {} });
  return { api, artifacts, client, instances, record, queue, presets, trigger: deps.trigger, meta, calls, fault, remote, request, deliver, seed };
}

test('06 实例地址只携带 gl；header 优先，缺失时提示，轮换覆盖旧鉴权', async () => {
  const f = fixture(), url = webhookUrl('https://argus.test', A, { token: 'never-include' });
  assert.equal(url, 'https://argus.test/api/webhook/gitlab?gl=' + A);
  const path = new URL(url).pathname + new URL(url).search;
  for (const suffix of ['', '&token=stale']) {
    assert.equal((await f.request(path + suffix, { object_kind: 'push' })).body.ignored, true);
  }
  const old = f.record.webhookSecret;
  f.record.webhookSecret = 'rotated'; f.record.rev++;
  const missing = await f.request(path, event, '');
  assert.equal(missing.status, 401); assert.match(missing.body.error, /缺少.*Secret Token/);
  assert.equal((await f.request(path, event, old)).status, 401);
  assert.equal((await f.request(path + '&token=rotated', event, old)).status, 401);
  assert.equal((await f.request(path, { object_kind: 'push' }, 'rotated')).body.ignored, true);
});

test('07 API 探测保留阶段、HTTP 状态和修复提示', async t => {
  const gl = createGitlab({ gitlab: { baseUrl: 'https://git.test', token: 'fixture' } });
  const fetch = t.mock.method(globalThis, 'fetch');
  for (const [kind, failure, hint] of [
    ['address', { code: 'ERR_INVALID_URL' }, /根地址/], ['dns', { cause: { code: 'ENOTFOUND' } }, /DNS/],
    ['network', { cause: { code: 'ECONNREFUSED' } }, /端口/], ['timeout', { name: 'AbortError' }, /超时/],
    ['tls', { cause: { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' } }, /受信 CA/],
    ['path', 404, /根路径/], ['token_invalid', 401, /PAT/], ['permission', 403, /权限/], ['http', 503, /代理日志/]
  ]) {
    fetch.mock.mockImplementation(async () => { if (typeof failure === 'number') return { status: failure, ok: false }; throw failure; });
    const r = await gl.testConnection();
    assert.equal(r.ok, false); assert.equal(r.reason, kind); assert.match(r.message, hint);
    assert.equal(r.upstreamStatus, typeof failure === 'number' ? failure : null);
    assert.equal(r.stage, '/api/v4/user');
  }
  fetch.mock.mockImplementation(async url => url.endsWith('/user') ? { ok: true, json: async () => ({ username: 'readonly' }) } : { ok: false, status: 403 });
  const r = await gl.testConnection();
  assert.equal(r.ok, true); assert.equal(r.state, 'ok'); assert.match(r.message, /版本未知.*403/);
  assert.equal(r.identity.username, 'readonly'); assert.equal(r.identity.version, '');
  await assert.rejects(() => gl.editMRNote('2', 1, 31, 'body'), e => e.details.reason === 'permission' && /项目 2.*写入权限/.test(e.message));
  fetch.mock.mockImplementation(async () => ({ ok: false, status: 404 }));
  await assert.rejects(() => gl.listMRs('2'), e => e.details.reason === 'project_invisible' && /项目 2/.test(e.message));
  await assert.rejects(() => gl.getMR('2', 1), e => e.details.reason === 'mr_not_found' && /MR !1.*IID/.test(e.message));
});

test('07 非 HTTP 根地址在发起请求前即定位到地址格式', async t => {
  const spy = t.mock.method(globalThis, 'fetch', () => assert.fail('不应请求非法地址'));
  for (const baseUrl of ['bad-address', 'ftp://git.test']) {
    const r = await createGitlab({ gitlab: { baseUrl, token: 'fixture' } }).testConnection();
    assert.equal(r.reason, 'address');
  }
  assert.equal(spy.mock.callCount(), 0);
});

test('07 认领 404 分开核对项目可见性与项目内 IID，失败后归属保持为空', async () => {
  const f = fixture();
  const legacy = { repo: 'gitlab-mr:2!1', mr: { projectId: '2', iid: 1 } };
  f.artifacts.set(key, legacy);
  const missing = () => { throw Object.assign(Error('GitLab HTTP 404'), { upstreamStatus: 404 }); };
  f.client.getMR = missing; f.client.getProject = missing;
  const adopt = () => f.request('/api/gitlab/instances/adopt', { instanceId: A, key, preview: true });
  const project = await adopt();
  assert.equal(project.status, 404); assert.equal(project.body.reason, 'project_invisible');
  assert.equal(project.body.projectId, '2'); assert.match(project.body.error, /查看此项目/);
  f.client.getProject = async () => ({ id: '2' });
  const iid = await adopt(); assert.equal(iid.status, 404); assert.equal(iid.body.code, 'INSTANCE_MR_NOT_FOUND');
  assert.match(iid.body.error, /项目 2.*MR !1.*IID/); assert.deepEqual(f.artifacts.get(key), legacy);
});

test('07 项目/MR 列表保留上游状态码及项目', async () => {
  const f = fixture();
  f.client.listProjects = async () => { throw Error('GitLab HTTP 503'); };
  f.client.listMRs = async () => { throw Error('GitLab HTTP 404'); };
  const projects = await f.request('/api/gitlab/projects?instanceId=' + A, {}, '', 'GET');
  assert.equal(projects.status, 503); assert.equal(projects.body.upstreamStatus, 503);
  const mrs = await f.request('/api/gitlab/mrs?instanceId=' + A + '&projectId=2', {}, '', 'GET');
  assert.equal(mrs.status, 404); assert.match(mrs.body.error, /项目 2.*可见|项目 2.*查看/);
});

for (const [note, desc] of [[true, false], [false, true], [true, true]]) {
  test('08 两处独立发布及补发 ' + JSON.stringify({ note, desc }), async () => {
    const f = fixture(); f.seed(); Object.assign(f.fault, { note, desc });
    const push = retry => f.request('/api/gitlab/push', { key, instanceId: A, retryPublication: retry });
    const failed = await push();
    assert.equal(failed.status, 502); assert.equal(failed.body.publication, 'pending');
    assert.equal(failed.body.comment.ok, !note); assert.equal(failed.body.desc.ok, !desc);
    assert.equal(failed.body.commentCount, note ? 0 : 1); assert.equal(f.artifacts.get(key).mr.pushedAt, undefined);
    f.calls.length = 0; Object.assign(f.fault, { note: false, desc: false });
    const retried = await push(failed.body.digest);
    assert.equal(retried.status, 200); assert.equal(retried.body.publication, 'done');
    assert.deepEqual(f.calls.map(c => c[0]), [...(note ? ['create'] : []), ...(desc ? ['description'] : [])]);
    assert.equal(retried.body.commentCount, note ? 1 : 0);
    assert.ok(f.artifacts.get(key).mr.pushedAt); assert.match(f.remote.description, /用户正文/);
    assert.equal((await push(failed.body.digest)).status, 409);
  });
}
test('08 原评论仅在确认 404 后重建；编辑失败保留原 ID', async () => {
  const f = fixture(), st = createMrNoteStore({ meta: f.meta, resolveClient: () => f.client });
  const write = () => st.upsert(A, '2', '1', 'new');
  await write(); f.fault.note = true;
  assert.equal((await write()).ok, false); assert.equal((await st.read(A, '2', '1')).noteId, 31);
  assert.deepEqual(f.calls.map(c => c[0]), ['create', 'edit']);
  f.fault.note = false; f.client.editMRNote = async () => { throw Object.assign(Error('missing'), { upstreamStatus: 404 }); };
  f.remote.noteId++; assert.equal((await write()).noteId, 32);
});

test('08 客户端返回显式失败时不计成功，原评论保持可编辑', async () => {
  const f = fixture(); f.seed();
  const push = () => f.request('/api/gitlab/push', { key, instanceId: A });
  await push(); const at = f.artifacts.get(key).mr.pushedAt;
  f.remote.description = '编辑后的正文';
  f.client.editMRNote = async () => ({ ok: false, error: '原评论不可写' });
  f.client.updateMRDescription = async () => ({ ok: false, error: '描述不可写' });
  const r = await push();
  assert.equal(r.status, 502); assert.equal(r.body.commentCount, 0);
  assert.equal(r.body.comment.error, '原评论不可写'); assert.equal(r.body.desc.error, '描述不可写');
  assert.equal(f.artifacts.get(key).mr.pushedAt, at);
});

for (const problem of ['personal', 'missing', 'stale']) {
  test('10 ' + problem + ' 未入队，修正绑定后原样重投', async () => {
    const f = fixture();
    f.record.autoReview.preset = 'ps_abcdef12';
    f.presets.get = async () => problem === 'missing' ? null : { scope: problem === 'personal' ? 'personal' : 'team' };
    f.presets.checkRefs = () => ({ ok: problem !== 'stale', missing: [{ id: 'removed' }] });
    const rejected = await f.deliver(); assert.equal(rejected.status, 409); assert.match(rejected.body.error, /重.*投递/);
    assert.deepEqual(f.meta.list('webhookSeen'), []); assert.deepEqual(await f.queue.listJobs(), []);
    assert.equal(f.artifacts.size, 0);
    f.queue.on('findings', async () => {});
    if (problem === 'stale') {
      // Repair the reference in place and replay the same payload without clearing the binding.
      f.presets.checkRefs = () => ({ ok: true }); f.record.autoReview.explain = false;
      f.trigger.triggerFindings = async (body, ctx) => {
        assert.equal(body.preset, 'ps_abcdef12');
        const job = f.queue.enqueue('findings', { key, mr: body.mr, historyRound: ctx.historyRound, webhookEvent: ctx.webhookEvent });
        return { ok: true, jobId: job.id, key };
      };
    } else { f.record.autoReview.preset = ''; }
    const accepted = await f.deliver(); assert.equal(accepted.status, 200); assert.ok(accepted.body.jobId);
    assert.equal((await f.deliver()).body.deduplicated, true); assert.equal((await f.queue.listJobs()).length, 1);
  });
}

for (const scenario of ['failed', 'threw', 'no-explain', 'no-check', 'check-only-failed']) {
  test('Q3 webhook 规划、过时记账与实际入队范围 ' + scenario, async () => {
    const { decorateHunks, parseUnifiedDiff } = require('../src/core/diffparse');
    const f = fixture();
    f.record.autoReview.preset = 'ps_abcdef12';
    const diff = ['one.js', 'two.js', 'three.js', 'docs/skipped.md'].map(name => diffText.replaceAll('x.js', name)).join('');
    const fetchDiff = f.client.getMRDiff;
    f.client.getMRDiff = async () => ({ ...await fetchDiff(), diffText: diff });
    const ids = decorateHunks(parseUnifiedDiff(diff)).map(file => file.hunks[0].id);
    const kept = ids.slice(0, 3);
    const missing = [ids[2]];
    f.seed();
    f.artifacts.get(key).hunks = Object.fromEntries(ids.slice(0, 2).map(id => [id, { body: '已有说明' }]));
    if (scenario === 'check-only-failed') f.record.autoReview.explain = false;
    let plannerInput;
    f.trigger.planIncremental = async input => {
      plannerInput = input.hunkIds;
      if (scenario === 'threw') throw new Error('fixture planner');
      if (scenario.endsWith('failed')) return { ok: false, error: 'fixture planner' };
      return { ok: true, plan: { changed: missing,
        explain: scenario === 'no-explain' ? [] : missing,
        check: scenario === 'no-check' ? [] : ids } };
    };
    for (const [type, method] of [['generate', 'triggerExplain'], ['findings', 'triggerFindings']]) {
      f.queue.on(type, async () => {});
      f.trigger[method] = async (body, ctx) => {
        const job = f.queue.enqueue(type, { ...body, key, historyRound: ctx.historyRound, webhookEvent: ctx.webhookEvent });
        return { ok: true, jobId: job.id, key };
      };
    }
    const resp = await f.request('/api/webhook/gitlab?gl=' + A + '&skipDirs=docs', event);
    assert.equal(resp.status, 200, JSON.stringify(resp.body));
    assert.deepEqual(plannerInput, missing);
    const explain = ['no-explain', 'check-only-failed'].includes(scenario) ? [] : scenario === 'no-check' ? missing : kept;
    const check = scenario === 'no-check' ? [] : kept;
    const queued = await f.queue.reviewJobsByKey(key);
    const scopes = type => queued.filter(job => job.type === type).map(job => job.payload.hunkIds);
    assert.deepEqual(scopes('generate'), explain.length ? [explain] : []);
    assert.deepEqual(scopes('findings'), check.length ? [check] : []);
    const saved = f.artifacts.get(key);
    assert.deepEqual(saved.stats.incremental.explain, explain);
    assert.deepEqual(saved.stats.incremental.check, check);
    assert.deepEqual(Object.keys(saved.stale).sort(), [...check].sort());
    for (const id of check) assert.equal(saved.findingStates[id], 'pending');
    assert.deepEqual(f.meta.list('webhookSeen')[0].inputHunkIds.sort(), [...new Set([...explain, ...check])].sort());
    if (scenario.endsWith('failed') || scenario === 'threw') {
      assert.ok(resp.body.notes.includes(saved.stats.incremental.summary));
      assert.match(saved.stats.incremental.summary, new RegExp('全量.*说明 ' + explain.length + ' 处、检查 3 处'));
    }
  });
}

test('相同的带参事件已处理且 diff 为空，重投不再回写', async () => {
  const f = fixture(), fetchDiff = f.client.getMRDiff;
  f.client.getMRDiff = async () => ({ ...await fetchDiff(), diffText: '' });
  const deliver = () => f.request('/api/webhook/gitlab?gl=' + A + '&skipDirs=docs', event);
  const first = await deliver();
  assert.equal(first.body.empty, true); assert.equal(first.body.publication, 'done');
  f.calls.length = 0;
  const duplicate = await deliver();
  assert.equal(duplicate.status, 200); assert.equal(duplicate.body.deduplicated, true);
  assert.deepEqual(f.calls, []); assert.deepEqual(await f.queue.listJobs(), []);
});

test('09 先发布开始；父任务不等自身或子任务；子任务失败落盘后用实例深链收尾', { timeout: 3000 }, async () => {
  const f = fixture(), parent = deferred(), child = deferred(), final = deferred(), persisted = deferred();
  const releaseWrite = deferred(), originalPut = f.meta.put;
  f.meta.put = async (collection, obj) => {
    if (collection === 'jobs' && obj.type === 'critic' && obj.status === 'failed') {
      persisted.resolve(); await releaseWrite.promise;
    }
    originalPut(collection, obj);
    if (collection === 'webhookSeen' && obj.finishedRound) final.resolve(obj);
  };
  f.queue.onTerminal = job => f.api.settleReviewRound(job);
  f.queue.on('findings', async job => {
    await parent.promise; enqueueFollowUp(f.queue, job, 'critic', { key }, '审稿');
  });
  f.queue.on('critic', async () => { child.resolve(); throw Error('本轮审稿失败'); });
  const delivery = await f.deliver();
  assert.equal(delivery.status, 200); const link = 'https://argus.test/east/#/review/' + key;
  assert.ok(f.calls[0][1].includes(link)); parent.resolve();
  await child.promise; await persisted.promise;
  assert.equal(f.meta.get('jobs', delivery.body.jobId).status, 'done');
  assert.deepEqual(f.calls.map(c => c[0]), ['create', 'description']);
  releaseWrite.resolve(); const seen = await final.promise;
  assert.equal(seen.taskState, 'partially_failed'); assert.equal(seen.publication, 'done');
  assert.deepEqual(f.calls.map(c => c[0]), ['create', 'description', 'edit', 'description']);
  assert.match(f.calls[2][1], /本轮审稿失败/); assert.ok(f.calls[2][1].includes(link));
});

test('09 快速任务在开始评论之前结束，仍发布真实失败且可仅补发失败部分', { timeout: 3000 }, async () => {
  const f = fixture(), final = deferred();
  const put = f.meta.put;
  f.meta.put = (col, obj) => { put(col, obj); if (col === 'webhookSeen' && obj.finishedRound) final.resolve(obj); };
  f.queue.onTerminal = job => f.api.settleReviewRound(job);
  f.queue.on('findings', async () => { throw Error('首个任务失败'); });
  f.fault.desc = true; const response = await f.deliver(); assert.ok(response.body.jobId);
  const seen = await final.promise; assert.equal(seen.taskState, 'blocked'); assert.equal(seen.publication, 'pending');
  assert.match(f.calls.filter(c => c[0] === 'edit').at(-1)[1], /首个任务失败/);
  f.calls.length = 0; f.fault.desc = false;
  const duplicate = await f.deliver();
  assert.deepEqual(duplicate.body, { ok: true, deduplicated: true }); assert.deepEqual(f.calls, []);
  const retry = await f.request('/api/gitlab/push', { key, instanceId: A, retryPublication: seen.digest });
  assert.equal(retry.status, 200); assert.equal(retry.body.publication, 'done');
  assert.deepEqual(f.calls.map(c => c[0]), ['description']); assert.equal((await f.queue.listJobs()).length, 1);
});

test('09 任务终态已落盘但收尾中断，启动恢复只编辑一次原评论', async () => {
  const f = fixture(), terminal = deferred();
  f.queue.onTerminal = job => { if (f.queue.terminalIsPersisted(job)) terminal.resolve(); };
  f.queue.on('findings', async () => {});
  await f.deliver();
  await terminal.promise;
  f.calls.length = 0;
  const duplicate = await f.deliver();
  assert.equal(duplicate.body.deduplicated, true); assert.deepEqual(f.calls, []);
  await f.api.recoverReviewRounds();
  await f.api.recoverReviewRounds();
  assert.deepEqual(f.calls.map(c => c[0]), ['edit', 'description']);
  assert.equal(f.meta.list('webhookSeen')[0].finishedRound, true);
  assert.equal((await f.queue.listJobs()).length, 1);
});

test('11 三套同号 MR 的活动与完成行保留各自的实例、端口及本轮组合', () => {
  const jobs = ['aaaaaaaa', 'bbbbbbbb', 'cccccccc'].map((suffix, i) => {
    const instance = { id: 'gli_' + suffix, name: '实例' + i, baseUrl: 'https://git.test:' + (8929 + i) };
    return { id: 'job' + i, type: 'findings', status: i ? 'running' : 'done', createdAt: '2026-01-01', payload: {
      key: suffix.repeat(2), historyRound: 'r' + i, mr: { projectId: 2, iid: 1, instanceId: instance.id, ...displayInstance(instance) },
      preset: { id: 'p' + i, name: '组合' + i } } };
  });
  const result = buildHistory({ jobs, reviews: [], events: [], deleted: [], visible: () => true, mayStop: true, snapshot: {}, now: 0 });
  const rows = [...result.active, ...result.taskItems]; assert.equal(rows.length, 3);
  jobs.forEach((j, i) => {
    const r = rows.find(r => r.mr.instanceId === j.payload.mr.instanceId);
    assert.equal(r.mr.instanceName, '实例' + i); assert.equal(r.mr.instanceHost, 'git.test:' + (8929 + i));
    assert.deepEqual(r.roundPresets, ['组合' + i]); assert.deepEqual(r.jobIds, [j.id]);
  });
});


test('11 实例读取异常时仍可打开缓存；只在确认不存在后标记删除', async () => {
  const f = fixture(); f.seed();
  f.instances.get = async () => { throw Error('实例表暂不可读'); };
  f.client.getMRDiff = () => assert.fail('读取身份失败后只能展示已保存的产物');
  const open = () => f.request('/api/gitlab/open', { key });
  const unavailable = await open(); assert.equal(unavailable.status, 200);
  assert.equal(unavailable.body.instanceMissing, false); assert.equal(unavailable.body.instanceLookupError, true);
  f.instances.get = async () => null;
  const removed = await open(); assert.equal(removed.body.instanceMissing, true);
});


test('11 更换实例绑定后旧产物仍返回实际评审的组合快照', async () => {
  const f = fixture(); f.seed();
  f.artifacts.get(key).meta.runConfig = { kind: 'findings', historyRound: 'old-round', preset: { id: 'old', name: '原组合' } };
  f.record.autoReview.preset = 'new';
  const r = await f.request('/api/gitlab/open', { key, instanceId: A });
  assert.equal(r.status, 200); assert.deepEqual(r.body.roundPresets, ['原组合']);
});
