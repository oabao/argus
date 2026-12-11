// 真实 S3，两个独立客户端和数据目录。只访问随机测试前缀，保留测试桶。
'use strict';
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');
const { APP, ROOT, createRunner, makeRepo } = require('../lib/harness');
const { createArtifactStore } = require('../../app/src/storage/artifactStore');
const { createMetadataRepo } = require('../../app/src/storage/metadata');
const { createArchive } = require('../../app/src/report/archive');
const { createApi } = require('../../app/src/http/api');
const { createBench } = require('../../app/src/engine/bench');
const { createKb } = require('../../app/src/engine/kb');
const claims = require('../../app/src/storage/pgClaims');

const required = ['ENDPOINT', 'ACCESS_KEY', 'SECRET_KEY', 'BUCKET'].map(k => 'ARGUS_TEST_S3_' + k);
const deployment = { mode: 'active-active', siteId: 'c73' };
const user = { username: 'owner', role: 'owner' };
const hunk = 'deadcafe';

// 只给 S3 参数就能测。另给 PG URL 时，两个独立连接池走真实 schema 和 merge 收据事务。
async function withMeta(dir, action) {
  if (!process.env.ARGUS_TEST_PG_URL) {
    const handles = [0, 1].map(() => createMetadataRepo({ metadata: 'json' }, path.join(dir, 'index')));
    // 文件索引用例串行调用触发器；跨进程锁由 c72 验收。
    for (const m of handles) m.locks = { run: (_namespace, _id, fn) => fn() };
    return action(...handles);
  }
  const { Pool } = createRequire(path.join(APP, 'server.js'))('pg');
  const schema = 'argus_c73_' + randomUUID().replace(/-/g, '');
  const admin = new Pool({ connectionString: process.env.ARGUS_TEST_PG_URL, connectionTimeoutMillis: 5000 });
  const handles = [];
  let created = false;
  try {
    await admin.query('CREATE SCHEMA ' + schema);
    created = true;
    const url = new URL(process.env.ARGUS_TEST_PG_URL);
    url.searchParams.set('options', [url.searchParams.get('options'), '-csearch_path=' + schema].filter(Boolean).join(' '));
    for (let i = 0; i < 2; i++) {
      const m = createMetadataRepo({ metadata: 'postgres', postgres: { connectionString: url.href } }, null, deployment);
      handles.push(m);
      await m.ready;
    }
    await action(...handles);
  } finally {
    try {
      for (const m of handles) { await m.locks.close(); await m.pool.end(); }
      if (created) await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    } finally { await admin.end(); }
  }
}

function replica(dir, s3, meta) {
  fs.mkdirSync(dir);
  const storage = { artifacts: 's3', maxVersions: 2, s3 };
  const artifacts = createArtifactStore(storage, dir);
  const archive = createArchive(dir, meta, store => '<article>归档 ' + store.hunks[hunk].body + '</article>', artifacts);
  let submitted;
  const queue = { on() {}, listByKey: () => [], enqueue(type, payload) {
    submitted = payload;
    return { id: randomUUID(), type, payload };
  } };
  const llm = { loadSettings: () => ({ benchEnabled: true }), llmChat: async () => '背景摘要' };
  const kb = createKb(artifacts, { cacheMs: 0 });
  const bench = createBench({ artifacts, meta, llm, queue, getDataDir: () => dir });
  const api = createApi({ artifacts, archive, queue, bench, meta, llm, agent: {}, kb, auth: { enabled: true },
    config: { storage, deployment }, site: { getDataDir: () => dir } });
  async function call(method, url, body = {}, expected = 200) {
    let status, type, result;
    const res = { writeHead(code, headers) { status = code; type = headers['Content-Type']; },
      end(text) { result = type.includes('json') ? JSON.parse(text) : text; } };
    await api.handleApi({ method, url, headers: {} }, res, url.split('?')[0], body, user);
    assert.equal(status, expected, method + ' ' + url + ' ' + JSON.stringify(result));
    return result;
  }
  return { dir, artifacts, meta, archive, bench, kb, call, submitted: () => submitted };
}

async function checkArtifacts(R, a, b, repo, s3) {
  const key = a.artifacts.storeKey(repo, 'main', 'feature');
  const otherKey = 'ffeeffeeffeeffee';
  const seed = { repo, base: 'main', target: 'feature', hunks: { [hunk]: { body: '初稿', at: '2000-01-01T00:00:00Z' } },
    contexts: { [hunk]: { file: 'x.js' } }, critic: { [hunk]: { score: 80 } }, meta: { runConfig: { kind: 'explain' } } };
  await a.artifacts.saveReview(key, seed);
  const html = '<html>流程图 &amp; 字节</html>';
  const flowUrl = '/api/flowchart?key=' + key + '&hunkId=' + hunk;
  await a.artifacts.saveFlowchartHtml(key, hunk, html);
  assert.equal(await b.call('GET', flowUrl), html);
  await b.artifacts.deleteFlowchartHtml(key, hunk);
  await a.call('GET', flowUrl, {}, 404);
  for (const id of [hunk, '1234abcd']) await a.artifacts.saveFlowchartHtml(key, id, html);
  await a.artifacts.saveFlowchartHtml(otherKey, hunk, html);
  await b.artifacts.deleteFlowcharts(key);
  assert.equal(await a.artifacts.loadFlowchartHtml(key, hunk), null);
  assert.equal(await a.artifacts.loadFlowchartHtml(key, '1234abcd'), null);
  assert.equal(await b.artifacts.loadFlowchartHtml(otherKey, hunk), html);
  R.check('跨副本流程图 HTTP 读取、单图删除和仅清理指定评审', true);

  const old = '20000101T000000', keep = '20000102T000000';
  for (const version of [old, keep]) await a.artifacts.saveVersion(key, version, { ...seed, updatedAt: version });
  await assert.rejects(b.artifacts.saveVersion(key, keep, {}), e => [409, 412].includes(e.upstreamStatus));
  const intent = '跨副本背景。'.repeat(400);
  const job = await a.call('POST', '/api/generate', { key, repo, base: 'main', target: 'feature',
    force: true, confirmCost: true, intent });
  assert.ok(job.jobId);
  assert.equal(a.submitted().intentRaw, intent);
  assert.equal(a.submitted().intentFile, '');
  assert((await b.artifacts.loadIntent(key)).includes(intent));
  const { versions } = await b.call('GET', '/api/report/versions?key=' + key);
  assert.equal(versions.length, 2);
  assert.equal(versions[0].version, keep);
  assert.equal(versions[1].kind, 'explain');
  assert.deepEqual((await a.call('GET', '/api/external/history?key=' + key)).versions, versions);
  await a.call('GET', '/api/report/versions?key=' + key + '&version=' + old, {}, 404);
  const snapshot = await b.call('GET', '/api/external/review-version?key=' + key + '&version=' + versions[1].version);
  assert.deepEqual(await a.call('GET', '/api/report/versions?key=' + key + '&version=' + versions[1].version), snapshot);
  assert.equal(snapshot.hunks[hunk].body, '初稿');
  assert.equal(snapshot.critic[hunk].score, 80);
  assert.equal((await b.artifacts.loadVersion(key, keep)).updatedAt, keep);
  assert.deepEqual((await b.artifacts.listReviews()).map(r => r.key), [key]);
  R.check('真实触发入口按 maxVersions=2 归档与 FIFO、按版本读、快照不覆盖', true);

  const mr = 'gitlab-mr:42!7';
  const docs = { docs: [{ name: '设计', content: '共享知识' }] };
  await a.artifacts.saveKb(mr, docs);
  assert.deepEqual(await b.artifacts.loadKb(mr), docs);
  assert.deepEqual(await b.kb.retrieve(mr, 'newterm'), []);
  await a.call('POST', '/api/kb/add', { repo: mr, name: '增补', content: 'newterm' });
  assert.equal((await b.kb.retrieve(mr, 'newterm'))[0].chunk, 'newterm');
  const defaults = await a.call('POST', '/api/project-defaults', { repo: mr, prefs: { skipNonCode: true } });
  assert.deepEqual(await b.call('GET', '/api/project-defaults?repo=' + encodeURIComponent(mr)), defaults);
  const slot = a.artifacts.repoHash(mr);
  assert(await a.artifacts.addTechNote(slot, '组件', '第一份'));
  assert.equal(await b.artifacts.addTechNote(slot, '组件', '第二份'), false);
  assert.deepEqual(await b.artifacts.listTechNotes(slot), [{ file: '组件.md', text: '第一份' }]);
  await b.artifacts.saveReview(otherKey, { ...seed, hunks: { [hunk]: { body: '改稿' } }, flowcharts: { [hunk]: { file: 'x.js' } } });
  const copy = await a.bench.copyReview(otherKey);
  assert.equal(await b.call('GET', '/api/flowchart?key=' + copy.key + '&hunkId=' + hunk), html);
  await a.bench.setLabel(key, '基线');
  const run = await b.bench.createRun({ keys: [key, otherKey] });
  const data = await a.bench.buildReportData(run.id);
  assert.equal(data.run.artifactStore, 's3');
  assert.equal(data.run.versions[0].label, '基线');
  assert.equal(data.hunks[0].vers.B.expl, '改稿');
  await b.artifacts.saveBenchPart(run.id, 'judge', { hunks: { [hunk]: { results: { B: { agg: 4 } } } } });
  assert.equal((await a.bench.buildReportData(run.id)).hunks[0].vers.B.agg, 4);
  assert((await a.bench.listRuns()).some(r => r.id === run.id));
  assert(await a.bench.deleteRun(run.id));
  assert.equal(await b.bench.loadRun(run.id), null);
  assert.equal(await b.artifacts.loadBenchPart(run.id, 'snap-B'), null);
  R.check('长 intent、KB、组件知识、critic 和评测快照/评分/标签可在另一副本读取', true);

  const { report } = await a.call('POST', '/api/report/archive', { key });
  const file = '/api/report/file?id=' + report.id;
  assert.deepEqual((await b.call('GET', '/api/reports')).items, [report]);
  assert.equal(await b.call('GET', file), '<article>归档 初稿</article>');
  assert.equal(await a.archive.readHtml(report.id), await b.archive.readHtml(report.id));
  assert(!fs.existsSync(path.join(a.dir, 'reports')) && !fs.existsSync(path.join(b.dir, 'reports')));
  await b.call('POST', '/api/reports/delete', { id: report.id });
  await a.call('GET', file, {}, 404);
  assert.deepEqual((await a.call('GET', '/api/reports')).items, []);
  assert.equal(await a.archive.readHtml(report.id), null);
  const legacy = createArchive(a.dir, a.meta, () => '旧卷上的归档');
  const entry = await legacy.archive(seed, { key });
  assert.equal(await b.archive.readHtml(entry.id), null);
  assert.equal(await a.archive.importLocalHtml(), 1);
  assert.equal(await b.call('GET', '/api/report/file?id=' + entry.id), '旧卷上的归档');
  fs.writeFileSync(path.join(a.dir, 'reports', entry.id + '.html'), '此副本的旧内容');
  assert.equal(await a.archive.importLocalHtml(), 0);
  assert.equal(await b.archive.readHtml(entry.id), '旧卷上的归档');
  await b.archive.remove(entry.id);
  assert.equal(await a.archive.importLocalHtml(), 0);
  assert.equal(await b.archive.readHtml(entry.id), null);
  if (a.meta.pool) {
    const { ticket } = await claims.claim(a.meta, 'webhookSeen', 'merge-c73');
    const merged = await claims.archive(a.meta, ticket, () => a.archive.prepareEntry(seed, { key, archivedBy: 'merge' }));
    assert.equal((await b.meta.get('webhookSeen', ticket.id)).archivedReport, merged.id);
    assert.deepEqual(await b.meta.get('reports', merged.id), merged);
    assert.equal(await b.call('GET', '/api/report/file?id=' + merged.id), '<article>归档 初稿</article>');
  }
  R.check('手动归档正文和索引经 API 跨副本可读、可删（提供 PG 时另验 merge 事务）', true);

  const broken = createArtifactStore({ artifacts: 's3', s3: { ...s3, secretKey: s3.secretKey + '-invalid' } }, a.dir);
  const denied = e => e.upstreamStatus === 403;
  for (const attempt of [() => broken.loadReview(key), () => broken.listReviews(), () => broken.loadKb(mr),
    () => broken.loadVersion(key, keep), () => broken.listVersions(key), () => broken.deleteFlowchartHtml(otherKey, hunk),
    () => broken.loadReportHtml(report.id)]) await assert.rejects(attempt, denied);
  const before = await b.archive.list();
  const failedArchive = createArchive(a.dir, a.meta, () => html, broken);
  await assert.rejects(failedArchive.archive(seed, { key }), denied);
  assert.deepEqual(await b.archive.list(), before);
  let orphan;
  const unavailableIndex = { put(_collection, entry) { orphan = entry.id; throw new Error('index unavailable'); } };
  const unpublished = createArchive(a.dir, unavailableIndex, () => html, a.artifacts);
  await assert.rejects(unpublished.archive(seed, { key }), /index unavailable/);
  assert.equal(await b.artifacts.loadReportHtml(orphan), html);
  await b.call('GET', '/api/report/file?id=' + orphan, {}, 404);
  const retry = await a.archive.archive(seed, { key });
  await assert.rejects(failedArchive.remove(retry.id), denied);
  await b.call('GET', '/api/report/file?id=' + retry.id, {}, 404);
  assert.notEqual(await b.artifacts.loadReportHtml(retry.id), null);
  await b.archive.remove(retry.id);
  assert.equal(await a.artifacts.loadReportHtml(retry.id), null);
  assert.equal(await b.artifacts.loadFlowchartHtml(otherKey, hunk), html);
  await a.artifacts.client.put(a.artifacts.prefix + 'reviews/' + key + '.v' + keep + '.json', '{');
  await assert.rejects(b.artifacts.listVersions(key), SyntaxError);
  await assert.rejects(b.call('GET', '/api/report/versions?key=' + key), SyntaxError);
  R.check('S3 拒签、删除失败及坏 JSON 可观测，失败归档不会发布索引', true);
}

async function integration(R) {
  const env = { ...process.env };
  for (const k of required) env[k.replace('ARGUS_TEST_', 'ARGUS_')] = env[k];
  env.ARGUS_S3_REGION = env.ARGUS_TEST_S3_REGION || 'us-east-1';
  const init = () => execFileSync(process.execPath, [path.join(ROOT, 'scripts/s3-init.js')], { env, timeout: 60000 });
  init();
  const s3 = { endpoint: env.ARGUS_S3_ENDPOINT, bucket: env.ARGUS_S3_BUCKET, region: env.ARGUS_S3_REGION,
    accessKey: env.ARGUS_S3_ACCESS_KEY, secretKey: env.ARGUS_S3_SECRET_KEY,
    prefix: 'argus-c73/' + randomUUID() + '/中文 & +' };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c73-'));
  const store = createArtifactStore({ artifacts: 's3', s3 }, dir);
  let repo;
  try {
    await store.client.put(store.prefix + 'init.txt', 'before');
    init();
    assert.equal((await store.client.get(store.prefix + 'init.txt')).body.toString(), 'before');
    R.check('初始化脚本可重复执行，保留已有桶内的对象', true);
    repo = makeRepo({ 'x.js': 'const x = 1;\n' }, { change: { files: { 'x.js': 'const x = 2;\n' } } });
    await withMeta(dir, (ma, mb) => checkArtifacts(R, replica(path.join(dir, 'a'), s3, ma),
      replica(path.join(dir, 'b'), s3, mb), repo.dir, s3));
  } finally {
    try {
      for (const key of await store.client.listKeys(store.prefix)) {
        assert(key.startsWith(store.prefix));
        await store.client.del(key);
      }
    } finally { repo?.rm(); fs.rmSync(dir, { recursive: true, force: true }); }
  }
}

async function main() {
  const R = createRunner('c73 AA S3 产物与报告归档');
  R.begin();
  const missing = required.filter(k => !process.env[k]);
  if (missing.length) R.skipCase('真实 S3 双客户端', '未设置 ' + missing.join('、'));
  else {
    try { await integration(R); }
    catch (e) { R.check('真实 S3 双客户端', false, e.stack); }
  }
  process.exitCode = R.done() ? 1 : 0;
}
main().catch(e => { console.error(e); process.exitCode = 1; });
