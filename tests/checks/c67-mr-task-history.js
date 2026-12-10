// 验收 MR 历史的 HTTP 契约。普通场景注入持久化记录，状态迁移、派生与取消使用真实队列。
'use strict';
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');
const { once } = require('events');
const { createRunner, makeRepo } = require('../lib/harness');
const { createApi } = require('../../app/src/http/api');
const { JsonFileRepo } = require('../../app/src/storage/metadata');
const { LocalFsArtifactStore } = require('../../app/src/storage/artifactStore');
const { createPresetStore } = require('../../app/src/storage/presetStore');
const { InProcessQueue, enqueueFollowUp } = require('../../app/src/queue/inqueue');
const { RedisQueue } = require('../../app/src/queue/redisqueue');
const { createGitlab } = require('../../app/src/gitlab/client');
const { createLlm } = require('../../app/src/engine/llm');
const { createDetector } = require('../../app/src/engine/detector');
const identity = require('../../app/src/gitlab/identity');

const R = createRunner('c67 一个 MR 一条任务记录');
const A = { instanceId: 'gli_aaaaaaaa', projectId: '7', iid: '3' };
const B = { ...A, instanceId: 'gli_bbbbbbbb' };
const K = 'a'.repeat(16), K2 = 'b'.repeat(16);
const set = ids => [...ids].sort();
const day = 86400000;

async function until(read, accept) {
  const deadline = Date.now() + 8000;
  do {
    const value = await read();
    if (accept(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  } while (Date.now() < deadline);
  throw Error('等待状态迁移超时');
}

function controlled(queue) {
  const gates = new Map();
  for (const type of ['generate', 'findings', 'critic', 'criticfix', 'journey', 'clone']) {
    queue.on(type, async (j, ctx) => {
      ctx.report(type + ' 第一条进度');
      const end = await new Promise(resolve => gates.set(j.id, resolve));
      if (end?.child) enqueueFollowUp(queue, j, end.child, { key: j.payload.key }, end.child);
      if (end?.error) throw Error(end.error);
    });
  }
  return async (j, end) => {
    assert(gates.has(j.id), 'handler 应当正在等待释放');
    gates.get(j.id)(end);
    await new Promise(resolve => setImmediate(resolve));
    await until(() => queue.get(j.id), x => !['running', 'pending'].includes(x.status));
  };
}

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c67-'));
  const artifacts = new LocalFsArtifactStore(dir), meta = new JsonFileRepo(dir);
  const queue = new InProcessQueue(meta, { concurrency: 8 });
  const llm = createLlm(dir);
  const clock = { now: Date.now() }, enabled = [A.instanceId, B.instanceId];
  const deps = { artifacts, queue, meta, llm, kb: {}, agent: {}, config: {}, now: () => clock.now,
    site: { get: () => ({ codeDir: path.join(dir, 'repos') }), getDataDir: () => dir },
    auth: { enabled: false }, instances: { enabledIdsSync: () => enabled } };
  let api = createApi(deps), seq = 0;
  const f = { dir, clock, enabled, deps, artifacts, meta, queue, release: controlled(queue),
    configure() { api = createApi(deps); },
    async call(method, url, body = {}, user) {
      const res = { writeHead() {}, end() {} };
      await api.handleApi({ method, url, headers: {} }, res, url.split('?')[0], body, user);
      return res._runlogRes;
    },
    async history(user) {
      const res = await f.call('GET', '/api/history', {}, user);
      assert.equal(res.status, 200);
      assert(res.body.items.every(row => /^[0-9a-f]{16}$/.test(row.key)), 'items 只能包含可打开的产物');
      assert(res.body.taskItems.every(row => row.key === null && row.jobIds.length), '无产物终态必须保留真实任务 ID');
      return res.body;
    },
    http(req, res, body) { return api.handleApi(req, res, req.url.split('?')[0], body); },
    store(key = K, mr = A, extra = {}) {
      artifacts.saveReview(key, { repo: identity.mrIdentityOf(mr), mr, base: 'main', target: 'feature',
        hunks: {}, contexts: {}, ...extra });
    },
    seed(id, status, extra = {}, payload = {}) {
      const at = new Date(clock.now - 3000 + seq++).toISOString();
      const j = { id, status, type: 'generate', label: id, createdAt: at, updatedAt: at, progress: [id + '-log'],
        payload: { key: K, mr: A, historyRound: 'round', jobOwner: 'alice', ...payload }, ...extra };
      meta.put('jobs', j);
      return j;
    },
    run(type, payload = {}) {
      return queue.enqueue(type, { key: K, mr: A, headSha: 'sha', jobOwner: 'alice', ...payload }, type);
    }
  };
  return f;
}

async function scenario(name, fn) {
  const f = fixture();
  try { await fn(f); await R.checkAsync(name, true); }
  catch (e) { await R.checkAsync(name, false, e.stack); }
  finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
}

async function webhookCase(f, explain, emptyPool, { usePreset, verifyA, verifyB = false } = {}) {
  const repo = makeRepo({ 'x.js': 'const x = 1;\n' }, { change: { files: { 'x.js': 'const x = 2;\n' } } });
  const config = { gitlab: { webhookSecret: 'local-fixture', autoReview: { explain, preemptWaitMs: 30 } } };
  const client = createGitlab(config);
  let headSha = 'sha1';
  Object.assign(client, {
    getMRDiff: async () => ({ mr: { projectId: '7', iid: '3', title: 'history', lastCommit: headSha, targetBranch: 'main', sourceBranch: 'feature' },
      diffText: repo.git('diff', 'main...feature') }),
    getProject: async () => ({ httpUrlToRepo: repo.dir }), getMR: async () => ({ description: '' }),
    postMRNote: async () => ({ id: 42 }), editMRNote: async () => ({ id: 42 }),
    deleteMRNote: async () => true, updateMRDescription: async () => true
  });
  const records = [A, B].map(m => ({ id: m.instanceId, name: m.instanceId, enabled: true,
    webhookSecret: 'local-fixture', autoReview: { explain, onActions: ['open', 'update'] } }));
  if (verifyA !== undefined) records[0].autoReview.autoVerify = verifyA;
  records[1].autoReview.autoVerify = verifyB;
  Object.assign(f.deps.instances, { warmup: async () => {}, list: async () => records, listSync: () => records,
    get: async id => records.find(r => r.id === id), getSync: id => records.find(r => r.id === id) });
  f.deps.gitlab = require('../../app/src/gitlab/gateway').createGateway({ instances: f.deps.instances, config, createClient: () => client });
  f.deps.config = config;
  fs.mkdirSync(path.join(f.dir, 'repos'), { recursive: true });
  if (!emptyPool) {
    const s = f.deps.llm.loadSettings();
    s.reviewModels = [{ id: 'main-model', name: 'fixture', provider: 'deepseek', model: 'fixture', apiKey: 'fixture', enabled: true }];
    s.defaultModelId = 'main-model'; f.deps.llm.saveSettings(s);
  }
  if (usePreset) {
    f.deps.presets = createPresetStore({ meta: f.meta, toolCatalog: () => f.deps.llm.modelToolEntries() });
    const preset = await f.deps.presets.save({ name: '团队检查', scope: 'team', models: ['main-model'] });
    for (const record of records) record.autoReview.preset = preset.id;
  }
  f.configure();
  const server = http.createServer(async (req, res) => {
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      await f.http(req, res, JSON.parse(body));
    } catch (e) { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const post = async (kind, sha, instanceId = A.instanceId) => {
      const r = await fetch('http://127.0.0.1:' + server.address().port + '/api/webhook/gitlab?gl=' + instanceId, {
        method: 'POST', headers: { 'x-gitlab-token': 'local-fixture', 'content-type': 'application/json' },
        body: JSON.stringify({ object_kind: kind, project: { id: 7 }, object_attributes: {
          iid: 3, action: 'open', last_commit: { id: sha }, source_branch: 'feature', target_branch: 'main'
        } })
      });
      const answer = await r.json(); assert.equal(r.status, 200, JSON.stringify(answer)); return answer;
    };
    assert.equal((await post('push', 'skipped')).ignored, true);
    assert.equal((await f.queue.listJobs()).length, 0);
    const delivery = await post('merge_request', 'sha1');
    assert.equal(delivery.ok, true, JSON.stringify(delivery));
    const real = await f.queue.listJobs(), ids = set(real.map(j => j.id));
    const { active, items } = await f.history();
    assert.equal(active.length, 1); assert.equal(items.length, 0);
    assert.deepEqual(set(real.map(j => j.type)), explain && !emptyPool ? ['findings', 'generate'] : ['findings']);
    const findingsA = real.find(j => j.type === 'findings');
    assert.equal(findingsA.payload.autoVerify, verifyA ?? true);
    if (usePreset) assert.equal(findingsA.payload.sourcePresetId, records[0].autoReview.preset);
    for (const job of real.filter(j => j.type !== 'findings')) assert(!Object.hasOwn(job.payload, 'autoVerify'));
    assert.deepEqual(set(active[0].jobIds), ids); assert.deepEqual(set(active[0].activeJobIds), ids);
    assert.equal(active[0].counts.running, ids.length);
    assert(active[0].jobs.every(j => j.by === 'gitlab-webhook' && j.progress.includes(j.type + ' 第一条进度')));
    assert.equal((await post('merge_request', 'sha1')).deduplicated, true);
    assert.deepEqual(set((await f.queue.listJobs()).map(j => j.id)), ids);
    if (explain && !emptyPool) {
      headSha = 'sha2';
      const takeover = await post('merge_request', headSha);
      assert.equal(takeover.ok, true, JSON.stringify(takeover));
      assert.deepEqual(set(takeover.abandoned), ids);
      const current = (await f.queue.listJobs()).filter(j => !ids.includes(j.id));
      assert.equal(current.length, 2);
      for (const j of real) await f.release(j);  // 已被取代的 handler 迟到返回
      assert.deepEqual(set((await f.history()).active[0].jobIds), set(current.map(j => j.id)));
      for (const j of current) await f.release(j);
      const store = f.artifacts.loadReview(delivery.key);
      for (const id of Object.keys(store.contexts)) store.hunks[id] = { body: '已生成', file: 'x.js' };
      f.artifacts.saveReview(delivery.key, store);
      assert.equal((await post('merge_request', 'unchanged')).unchanged, true);
      assert.equal((await f.queue.listJobs()).length, 4);
      const generate = async mr => {
        const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/generate', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mr, key: delivery.key, confirmCost: true, force: true })
        });
        const manual = await response.json(); assert.equal(response.status, 200, JSON.stringify(manual));
        return f.queue.get(manual.jobId);
      };
      const failed = await generate(A);
      await f.release(failed, { error: '本轮手动失败' });
      assert.equal((await f.history()).items[0].state, 'failed');
      const retry = await generate(A);
      assert.equal(retry.payload.headSha, failed.payload.headSha);
      assert.notEqual(retry.payload.historyRound, failed.payload.historyRound);
      await f.release(retry);
      assert.deepEqual((await f.history()).items[0].jobIds, [retry.id]);
      // 请求体带 B 的身份和 A 的 key，应重新定位 B。
      const j = await generate(B);
      assert.equal(j.payload.mr.instanceId, B.instanceId); assert.notEqual(j.payload.key, delivery.key);
      await f.release(j);
    } else {
      for (const j of real) await f.release(j);
      // 同一个 project/iid 和 SHA 在 B 建独立任务，可直接读回该实例的入队参数。
      const other = await post('merge_request', headSha, B.instanceId);
      assert.notEqual(other.key, delivery.key);
      const otherJobs = await f.queue.listByKey(other.key);
      const findingsB = otherJobs.find(j => j.type === 'findings');
      assert.equal(findingsB.payload.mr.instanceId, B.instanceId);
      assert.equal(findingsB.payload.autoVerify, verifyB);
      if (usePreset) assert.equal(findingsB.payload.sourcePresetId, records[1].autoReview.preset);
      for (const job of otherJobs) await f.release(job);
    }
    assert.equal((await f.history()).items.find(t => t.mr.instanceId === A.instanceId).state, 'done');
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); repo.rm(); }
}

(async () => {
  R.begin();
  await scenario('A01/A09 HTTP webhook、双根任务、同 SHA 重投、ignored', f => webhookCase(f, true, false));
  await scenario('A09 关闭说明只建检查', f => webhookCase(f, false, false));
  await scenario('A09 空池只建检查', f => webhookCase(f, true, true));
  await scenario('同一团队组合、同号 MR 按各自实例开关对检查任务自动补证',
    f => webhookCase(f, false, false, { usePreset: true, verifyA: false, verifyB: true }));
  await scenario('A02 FIFO 第 2/4 位、运行优先、未知位置', async f => {
    f.queue.concurrency = 1;
    const blocker = f.run('clone', { mr: null });
    const first = f.run('clone', { mr: null });
    const g = f.run('generate'); f.run('clone', { mr: null }); const h = f.run('findings');
    let rows = (await f.history()).active;
    assert.equal(rows[0].jobId, blocker.id);
    let row = rows.find(t => t.mr);
    assert.equal(row.status, 'queued'); assert.equal(row.position, 2);
    assert.deepEqual(set(row.jobs.map(j => j.position)), [2, 4]);
    await f.release(blocker); await f.release(first);
    row = (await f.history()).active.find(t => t.mr);
    assert.equal(row.status, 'running'); assert.equal(row.position, null);
    assert.deepEqual(set(row.activeJobIds), set([g.id, h.id]));
    f.seed('unknown', 'pending', {}, { mr: B });
    assert.equal((await f.history()).active.find(t => t.mr?.instanceId === B.instanceId).position, null);
  });
  await scenario('A03/A04 子任务先结束、全部终态和软失败矩阵', async f => {
    f.store();
    for (const [left, right, expected, extra] of [
      ['running', 'done', 'running'], ['done', 'running', 'running'], ['failed', 'running', 'running'],
      ['running', 'failed', 'running'], ['canceled', 'pending', 'queued'], ['pending', 'canceled', 'queued'],
      ['done', 'done', 'done'], ['failed', 'done', 'partial'], ['canceled', 'done', 'canceled'],
      ['abandoned', 'done', 'abandoned'], ['failed', 'failed', 'failed'], ['canceled', 'canceled', 'canceled'],
      ['failed', 'canceled', 'failed'], ['done', 'done', 'partial', { error: '生成失败' }],
      ['done', 'done', 'partial', { partial: { failed: 1, total: 2 } }]
    ]) {
      const details = status => status === 'failed' ? { error: '检查失败' } : {};
      f.seed('g', left, { ...details(left), ...extra }); f.seed('f', right, { type: 'findings', ...details(right) });
      const h = await f.history(), ongoing = ['running', 'queued'].includes(expected);
      assert.equal(h.active.length, Number(ongoing)); assert.equal(h.items.length, Number(!ongoing));
      const row = (ongoing ? h.active : h.items)[0];
      assert.equal(row.state, expected); assert.deepEqual(set(row.jobIds), ['f', 'g']);
      const states = [extra?.error ? 'failed' : extra?.partial ? 'partial' : left, right];
      for (const st of ['done', 'failed', 'partial', 'canceled', 'abandoned']) assert.equal(row.counts[st], states.filter(x => x === st).length);
      assert.deepEqual(set(row.activeJobIds), set(['g', 'f'].filter((id, i) => ['pending', 'running'].includes(states[i]))));
      if (states.includes('failed')) assert.match(row.error, /失败/);
    }
  });
  await scenario('A05 两个当前 key 与旧产物，补齐部分命中的实际 ID', async f => {
    f.store(K, A, { meta: { diffFingerprint: 'deadbeefdeadbeef' } });
    const h = f.run('findings', { key: K2 });
    const previous = (await f.history()).active[0];
    assert.equal(previous.key, K); assert.equal(previous.artifactPrevious, true);
    f.store(K2, A, { meta: { runSnapshot: { jobId: h.id } } });
    const g = f.run('generate');
    const both = [g.id, h.id];
    let history = await f.history();
    assert.equal(history.active.length, 1); assert.equal(history.items.length, 0);
    assert.deepEqual(set(history.active[0].activeJobIds), set(both));
    assert.equal(history.active[0].key, K2); assert.equal(history.active[0].artifactPrevious, false);
    const jobsAt = async k => (await f.call('GET', '/api/jobs?key=' + k + '&active=1')).body;
    assert.deepEqual(set((await jobsAt(K)).jobs.map(j => j.id)), set(both));
    await f.release(g);
    assert.equal((await jobsAt(K)).actualKey, K2);
    assert.deepEqual((await f.history()).active[0].activeJobIds, [h.id]);
    const staleAtK = async () => {
      const opened = await f.call('POST', '/api/gitlab/open', { key: K });
      assert.equal(opened.status, 200);
      return opened.body.stale;
    };
    const during = await staleAtK();
    assert.equal(during.running, true, '同实例 MR 的活动任务可在另一个 key 上');
    assert.equal(during.changed, false);
    await f.release(h, { child: 'critic' });
    const [child] = (await jobsAt(K)).jobs;
    assert.equal(child?.type, 'critic');
    assert.equal((await staleAtK()).running, true, '派生任务通过 storeRepo 继承同一 MR');
    await f.release(child);
    history = await f.history(); assert.equal(history.items.length, 1); assert.equal(history.active.length, 0);
    assert.equal(history.items[0].key, K2); assert(f.artifacts.loadReview(K));
    const other = f.run('findings', { key: K, mr: B });
    const after = await staleAtK();
    assert.equal(after.running, false, '同号 MR 即使 key 碰撞，也不借用另一实例的活动状态');
    assert.equal(after.changed, true, '本实例任务结束，同一份指纹差异恢复可见');
    await f.release(other);
  });
  await scenario('A06 同号跨实例、不同项目/IID、本地同 key、手动 front key', async f => {
    f.store(K); f.store(K2, B);
    const g = f.run('generate'), b = f.run('generate', { key: K2, mr: B });
    f.run('generate', { mr: { ...A, projectId: '8' } }); f.run('generate', { mr: { ...A, iid: '4' } });
    const locals = [f.run('clone', { mr: null, key: 'local' }), f.run('clone', { mr: null, key: 'local' })];
    const rows = (await f.history()).active;
    assert.equal(rows.length, 6);
    const row = rows.find(r => r.rowId === identity.mrIdentityOf(A));
    assert.deepEqual(row.activeJobIds, [g.id]); assert.deepEqual(row.cancelableJobIds, [g.id]);
    assert.deepEqual(set(rows.filter(r => !r.mr).map(r => r.jobId)), set(locals.map(j => j.id)));
    const trigger = require('../../app/src/trigger/trigger').createTriggerService(f.deps);
    assert.equal(await trigger.mrExpectKey(B, 'main', 'feature', K), K2);
    assert.equal((await f.call('POST', '/api/job/cancel', { id: g.id })).status, 200);
    assert(!b.canceled);
  });
  await scenario('A07 无 MR 的 critic 和 criticfix 继承 owner 与轮次，手动和派生旅程', async f => {
    f.store(); const g = f.run('generate'), other = f.run('clone', { key: 'unknown', mr: null });
    const manual = f.run('journey');
    await f.release(g, { child: 'critic' });
    const critic = (await f.queue.listJobs()).find(j => j.type === 'critic');
    const journey = enqueueFollowUp(f.queue, critic, 'journey', { key: K }, '派生旅程');
    await f.release(critic, { child: 'criticfix' });
    const fix = (await f.queue.listJobs()).find(j => j.type === 'criticfix');
    const row = (await f.history()).active.find(r => r.mr);
    assert.deepEqual(set(row.jobIds), set([g.id, critic.id, manual.id, journey.id, fix.id]));
    assert.deepEqual(set(row.activeJobIds), set([manual.id, journey.id, fix.id]));
    assert.equal(fix.payload.parentJobId, critic.id); assert.equal(fix.payload.historyRound, g.payload.historyRound);
    assert.equal(fix.payload.jobOwner, 'alice'); assert(!fix.payload.mr);
    assert((await f.history()).active.some(r => r.jobId === other.id));
  });
  await scenario('A07 自动复核由实际 findings handler 记录进度', async f => {
    const repo = makeRepo({ 'x.js': 'let x=1;\n' }, { change: { files: { 'x.js': 'let x=2;\n' } } });
    try {
      const llm = f.deps.llm;
      const s = llm.loadSettings(); s.verify = { verifier: { type: 'agent', agent: 'a_review' }, scope: 'all' }; llm.saveSettings(s);
      llm.reviewModelsInUse = () => [{ name: 'fixture' }];
      llm.llmChatWith = async (_cfg, messages) => {
        const id = /\[HUNK_ID\]\s*([a-f0-9]{8})/.exec(messages[1].content)[1];
        return JSON.stringify({ findings: [{ hunkId: id, title: '检查返回值', severity: 'major', confidence: 'medium', category: 'bug' }] });
      };
      let releaseVerify;
      const verify = new Promise(resolve => { releaseVerify = resolve; });
      f.deps.agent.agentToolEntries = () => [{ kind: 'agent', id: 'a_review', cfg: { enabled: true }, label: '复核测试' }];
      f.deps.agent.aiAnswer = async () => {
        await verify;
        return { via: 'agent', answer: JSON.stringify({ status: 'refuted', counter: [{ source: 'x.js:1', text: '检查到保护条件' }] }) };
      };
      const { handler } = createDetector(f.deps);
      f.queue.on('findings', handler);
      f.store();
      const j = f.run('findings', { repo: repo.dir, base: 'main', target: 'feature', autoVerify: true, mode: 'single' });
      const row = await until(async () => (await f.history()).active[0], r => r?.progress.some(p => p.includes('自动复核 1/1')));
      assert.deepEqual(row.activeJobIds, [j.id]); releaseVerify();
      await until(() => f.queue.get(j.id), x => x.done || x.status === 'failed');
      assert(!j.error, j.error);
      assert(j.progress.some(line => /自动复核|自动补证/.test(line)));
      assert.deepEqual((await f.history()).items[0].jobIds, [j.id]);
    } finally { repo.rm(); }
  });
  await scenario('A08 缺实例、认领、冲突、列表不补写', async f => {
    const old = { projectId: 7, iid: 3 }, oldRepo = identity.mrIdentityOf(old);
    f.store(K, old); f.seed('old', 'running', {}, { mr: null, storeRepo: oldRepo });
    f.seed('b', 'running', {}, { key: K2, mr: B });
    const before = JSON.stringify(f.artifacts.loadReview(K));
    for (const enabled of [[], [A.instanceId], [A.instanceId, B.instanceId]]) {
      f.enabled.splice(0, Infinity, ...enabled);
      const rows = (await f.history()).active;
      assert.equal(rows.length, 2);
      const r = rows.find(t => t.jobIds.includes('old'));
      assert.equal(r.mr.instanceId, '', 'P0-02 即使只剩一个启用实例，旧产物也只能按原 key 聚合');
      assert.deepEqual(r.activeJobIds, ['old']);
      assert.equal(JSON.stringify(f.artifacts.loadReview(K)), before);
    }
    f.store(K, A, { repo: oldRepo });
    f.seed('conflict', 'running', {}, { key: K, mr: B });
    const rows = (await f.history()).active;
    assert(!rows.find(r => r.mr.instanceId === B.instanceId).key);
    assert.deepEqual(rows.find(r => r.key === K).activeJobIds, ['old']);
  });
  await scenario('A08/A09 历史投递清单、不同轮的 currentRuns 与旧派生成员', async f => {
    f.store(K, A, { meta: { currentRuns: { generate: 'old', findings: 'new' } } });
    const old = f.seed('old', 'failed', { finishedAt: '2020-01-01', error: '旧轮错误' }, { historyRound: null, runId: 'old' });
    const current = f.seed('current', 'running', { type: 'findings' }, { historyRound: null, runId: 'new' });
    let row = (await f.history()).active[0];
    assert.deepEqual(row.jobIds, [current.id]); assert.equal(row.counts.failed, 0);
    f.meta.put('webhookSeen', { id: 'delivery', jobs: [{ id: old.id }, { id: current.id }] });
    f.seed('child', 'running', { type: 'critic' }, { historyRound: null, mr: null, parentJobId: current.id });
    row = (await f.history()).active[0];
    assert.deepEqual(set(row.jobIds), ['child', 'current', 'old']); assert.equal(row.counts.failed, 1);
  });
  await scenario('A09 同 SHA 重跑、旧轮收尾与迟到结束', async f => {
    const old = f.run('generate'); await f.release(old, { error: '上一轮失败' });
    const rerun = f.run('generate'); assert.notEqual(rerun.payload.historyRound, old.payload.historyRound);
    await f.release(rerun);
    assert.equal((await f.history()).taskItems[0].state, 'done');
    const g = f.run('generate'); f.queue.cancel(g.id);
    await until(() => Date.now(), t => t > Date.parse(g.createdAt));
    const h = f.run('generate', { headSha: 'new' });
    let r = (await f.history()).active[0];
    assert(r.jobs.find(j => j.jobId === g.id).previousRound); assert.equal(r.counts.running, 1);
    await f.release(h); assert.equal((await f.history()).active.length, 1);
    await f.release(g); r = (await f.history()).taskItems[0];
    assert.equal(r.state, 'done'); assert.deepEqual(r.jobIds, [h.id]);
  });
  await scenario('A10 用户可见成员、共享产物与直接访问授权', async f => {
    f.deps.auth.enabled = true; f.store(); f.store(K2, B);
    f.seed('alice', 'running', {}, { credential: 'DO-NOT-LEAK' });
    f.seed('bob', 'pending', {}, { jobOwner: 'bob' });
    f.seed('webhook', 'running', {}, { mr: B, key: K2, jobOwner: 'gitlab-webhook' });
    for (const role of ['admin', 'owner']) assert.equal((await f.history({ role })).active.length, 2);
    for (const username of ['alice', 'bob', 'viewer']) {
      const user = { username, role: username === 'viewer' ? 'viewer' : 'developer' };
      const h = await f.history(user), own = username !== 'viewer';
      assert.equal(h.active.length, Number(own)); assert.equal(h.items.length, own ? 1 : 2);
      if (own) {
        assert.deepEqual(h.active[0].jobIds, [username]); assert.deepEqual(h.active[0].cancelableJobIds, [username]);
        assert.equal(h.active[0].counts.running + h.active[0].counts.queued, 1);
        assert.equal(h.queue.active + h.queue.waiting, 1);
      }
      assert(!JSON.stringify(h).includes('DO-NOT-LEAK'));
      assert(!JSON.stringify(h).includes('webhook-log'));
      assert(!JSON.stringify(h).includes((username === 'alice' ? 'bob' : 'alice') + '-log'));
      // 按 key 的共享摘要不因 owner 不同而消失，详细进度继续按成员授权。
      const listed = await f.call('GET', '/api/jobs?key=' + K, {}, user);
      assert.equal(listed.status, 200);
      assert.deepEqual(set(listed.body.jobs.map(j => j.id)), ['alice', 'bob']);
      for (const job of listed.body.jobs) {
        assert.equal(job.progressReadable, job.id === username);
        if (job.id !== username) { assert.deepEqual(job.progress, []); assert.equal(job.cancelable, false); }
      }
      assert.equal((await f.call('GET', '/api/job?id=webhook', {}, user)).status, 403);
      assert.equal((await f.call('POST', '/api/job/cancel', { id: 'webhook' }, user)).status, 403);
    }
  });
  await scenario('A11 租约、停止看门狗、四种终态、重启原 ID', async f => {
    f.queue.concurrency = 1; f.queue.cancelGraceMs = 30;
    const g = f.run('generate'), h = f.run('findings');
    f.clock.now += 2 * day;
    assert.equal((await f.history()).active[0].state, 'stale');
    f.queue.cancel(h.id); f.queue.cancel(g.id);
    const r = (await f.history()).active[0]; assert.deepEqual(r.activeJobIds, [g.id]); assert.equal(r.state, 'stopping');
    assert.equal(r.cancelableJobIds.length, 0);
    await until(() => f.history(), x => !x.active.length);
    assert.equal((await f.history()).taskItems[0].state, 'canceled');
    for (const status of ['canceled', 'failed', 'abandoned', 'done']) {
      f.seed(status, status);
      assert.equal((await f.call('GET', '/api/job?id=' + status)).body.done, true);
    }
    f.seed('resume', 'running', { createdAt: null, updatedAt: null, startedAt: null });
    assert.equal((await f.history()).active[0].state, 'running');
    const q = new InProcessQueue(f.meta); controlled(q); await q.resume();
    assert.equal((await q.get('resume')).status, 'running');
    assert((await q.get('resume')).progress.includes('服务重启，任务续跑'));
  });
  await scenario('A12 产物缺失、保留期限、归档、删除别名与残留任务', async f => {
    const g = f.run('generate'); assert.equal((await f.history()).active[0].key, null);
    await f.release(g, { error: '模型不可用' }); const r = (await f.history()).taskItems[0];
    assert.equal((await f.history()).items.length, 0);
    assert.equal(r.key, null); assert.equal(r.error, '模型不可用'); assert.deepEqual(r.jobIds, [g.id]);
    const archiveKey = K + '.v123';
    f.store(archiveKey); assert.equal((await f.history()).taskItems[0].key, null);
    // 全局 key 格式校验防止路径穿越，归档 .vN 也必须在进入当前产物路由前被拒绝。
    const archived = await f.call('POST', '/api/gitlab/open', { key: archiveKey });
    assert.equal(archived.status, 400);
    assert.equal(archived.body.error, 'key 不合法');
    f.store(K2); f.store(K); f.clock.now = Date.now() + 5;
    assert.equal((await f.call('POST', '/api/store/clear', { key: K })).status, 200);
    assert(f.artifacts.loadReview(K2)); assert.equal((await f.history()).items.length, 0);
    assert.equal((await f.history()).taskItems.length, 0);
    f.seed('late-child', 'done', { createdAt: new Date(f.clock.now + 1000).toISOString() },
      { key: K2, mr: null, parentJobId: g.id });
    assert.equal((await f.history()).items.length, 0);
    const old = new Date(Date.now() - 8 * day).toISOString();
    f.seed('expired', 'failed', { updatedAt: old }, { mr: B, key: 'c'.repeat(16) });
    await new InProcessQueue(f.meta).resume();
    assert.equal(f.meta.get('jobs', 'expired'), null);
    f.store(K); f.store(K2); assert.equal((await f.history()).items.length, 0);
    f.store('d'.repeat(16), B); const hist = await f.history();
    assert.equal(hist.items.length, 1); assert.equal(hist.items[0].state, 'artifact');
    await until(() => Date.now(), t => t > f.clock.now);
    const fresh = f.run('generate');
    assert.deepEqual((await f.history()).active[0].jobIds, [fresh.id]);
  });
  await scenario('A12 本地产物与无产物终态分栏，目录丢失仍可恢复', async f => {
    const repo = path.join(f.dir, 'missing-repo');
    f.artifacts.saveReview(K, { repo, base: 'main', target: 'feature', hunks: {}, contexts: {} });
    f.seed('clone-done', 'done', { type: 'clone' }, { mr: null, key: null });
    f.seed('clone-failed', 'failed', { type: 'clone', error: '克隆失败' }, { mr: null, key: null });
    let h = await f.history();
    assert.deepEqual(h.items.map(row => row.key), [K]);
    assert.equal(h.items[0].repoExists, false);
    assert.deepEqual(set(h.taskItems.flatMap(row => row.jobIds)), ['clone-done', 'clone-failed']);
    const failed = h.taskItems.find(row => row.jobIds.includes('clone-failed'));
    assert.equal(failed.state, 'failed'); assert.equal(failed.error, '克隆失败');
    fs.mkdirSync(repo);
    h = await f.history();
    assert.deepEqual(h.items.map(row => row.key), [K]); assert.equal(h.items[0].repoExists, true);
    assert.equal(h.taskItems.length, 2);
  });
  await scenario('A13 去重过滤后截取 60 行，异步存储并列顺序稳定', async f => {
    for (let i = 0; i < 62; i++) {
      const mr = { ...A, iid: String(i + 1) };
      f.store(i.toString(16).padStart(16, '0'), mr);
    }
    f.store(K, A); f.store(K + '.v1', A); f.run('generate');
    const list = f.artifacts.listReviews.bind(f.artifacts);
    const data = list(); data.forEach(r => { r.store.updatedAt = '2026-01-01T00:00:00Z'; });
    f.artifacts.listReviews = () => data;
    const h = await f.history();
    f.artifacts.listReviews = async () => data.slice().reverse();
    assert.deepEqual(await f.history(), h);
    assert.equal(h.items.length, 60); assert.equal(new Set(h.items.map(x => x.rowId)).size, 60);
    assert(!h.items.some(x => x.rowId === h.active[0].rowId || x.key.includes('.v')));
    const expected = Array.from({ length: 62 }, (_, i) => identity.mrIdentityOf({ ...A, iid: i + 1 }))
      .filter(id => id !== identity.mrIdentityOf(A)).sort((a, b) => a.localeCompare(b)).slice(0, 60);
    assert.deepEqual(h.items.map(r => r.rowId), expected);
    assert.equal(h.queue.active, 1); assert('llm' in h.gate);
  });
  await scenario('A14 真实 Redis 持久化与重启（需要 redis-server）', async f => {
    const reserve = net.createServer(); reserve.listen(0, '127.0.0.1'); await once(reserve, 'listening');
    const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
    const server = spawn(process.env.REDIS_SERVER || 'redis-server', ['--bind', '127.0.0.1', '--port', String(port),
      '--dir', f.dir, '--save', '', '--appendonly', 'no'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const clients = [];
    try {
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(Error('Redis 启动超时')), 8000);
        const ready = err => { clearTimeout(timeout); if (err) reject(err); else resolve(); };
        server.once('error', ready); server.once('exit', code => ready(Error('Redis 退出 ' + code)));
        server.stdout.on('data', d => { if (/Ready to accept connections/i.test(d.toString())) ready(); });
      });
      const connect = async () => {
        const q = new RedisQueue({ url: 'redis://127.0.0.1:' + port }, f.meta, { concurrency: 2 });
        clients.push(q); await q.ready; f.deps.queue = q; f.configure(); return q;
      };
      const first = await connect(); controlled(first);
      const g = first.enqueue('generate', { mr: A, key: K });
      const h = first.enqueue('findings', { mr: A, key: K });
      await until(() => first.redis.cmd('LLEN', first._waitKey()), n => n === 2);
      assert.deepEqual(f.meta.list('jobs'), []);
      assert.deepEqual(set((await f.history()).active[0].activeJobIds), set([g.id, h.id]));
      const next = await connect(), finish = controlled(next);
      assert.equal(await next.resume(), 2);
      for (const j of [g, h]) await finish(await next.get(j.id));
      await until(async () => JSON.parse(await next.redis.cmd('GET', next._jobKey(h.id))), x => x?.status === 'done');
      await connect(); const row = (await f.history()).taskItems[0];
      assert.equal(row.state, 'done'); assert.deepEqual(set(row.jobIds), set([g.id, h.id]));
    } finally { for (const q of clients) q.redis.sock?.destroy(); server.kill(); }
  });
  await scenario('A17 取消的父任务不能再派生，404 不改变其它轮或实例', async f => {
    const g = f.run('generate'), b = f.run('findings', { mr: B, key: K2 });
    const completed = f.run('findings'); await f.release(completed);
    const snapshot = (await f.history()).active.find(r => r.mr.instanceId === A.instanceId);
    assert.deepEqual(snapshot.cancelableJobIds, [g.id]);
    const post = j => f.call('POST', '/api/job/cancel', { id: j.id });
    assert.equal((await post(completed)).status, 404); assert.equal((await post(g)).status, 200);
    const fresh = f.run('generate'); await f.release(g, { child: 'journey' });
    assert(!(await f.queue.listJobs()).some(j => j.type === 'journey'));
    assert(!b.canceled); assert(!fresh.canceled);
    assert.notEqual(fresh.payload.historyRound, g.payload.historyRound);
  });
  process.exitCode = R.done() ? 1 : 0;
})().catch(e => { console.error(e); process.exitCode = 1; });
