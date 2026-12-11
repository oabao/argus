'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { Readable } = require('node:stream');
const { fakeSmtp } = require('../lib/fake-smtp');
const { createRunLog } = require('../../app/src/core/runlog');
const { mailConfig, recipients, sendMail } = require('../../app/src/rating/smtp');
const { fixture, issue, hid, now } = require('../rating-calibration/fixture');
const { generateRating, appendRating } = require('../../app/src/rating/ratingEngine');
const { mailPreview } = require('../../app/src/report/ratingReport');
const { JsonFileRepo } = require('../../app/src/storage/metadata');
const { LocalFsArtifactStore } = require('../../app/src/storage/artifactStore');
const { createApi } = require('../../app/src/http/api');
const { sensitivePath, apiLogEntry } = require('../../app/src/core/logprivacy');
const host = '127.0.0.1', user = 'private-login', pass = 'private-password', from = '评级 <sender@example.test>';
const to = ['good@example.test','bad@example.test'];
const mail = { subject: '评级摘要', body: '第一行\n.\n结果已核对' };
const secret = 'do-not-copy-this-diagnostic';

function decoded(message) {
  const [headers, ...parts] = message.split('\r\n\r\n');
  const subject = headers.replace(/\r\n /g, ' ').match(/^Subject: (.*)$/m)[1].trim();
  return { subject: [...subject.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)].map(m => Buffer.from(m[1], 'base64').toString()).join(''),
    body: Buffer.from(parts.join('\r\n\r\n'), 'base64').toString().replace(/\r\n/g, '\n') };
}
async function withServer(options, test) {
  const server = await fakeSmtp(options);
  try {
    await test(server, mailConfig({ enabled: 'true', host, port: String(server.port), secure: String(!!options.implicit), from }, {}, {}));
  } finally { await server.close(); }
}
async function protocol() {
  for (const method of ['LOGIN', 'PLAIN']) {
    const options = { auth: method, starttls: method === 'LOGIN', implicit: method === 'PLAIN', loseQuit: true };
    await withServer(options, async (server, config) => {
      assert.equal(config.rejectUnauthorized, true);
      const optionsTLS = { connectTLS: opts => tls.connect({ ...opts, ca: server.cert }), timeoutMs: 5000 };
      const effective = mailConfig(config, { user, pass: 'unused-on-disk' }, { ARGUS_SMTP_PASS: pass });
      const receipt = await sendMail(effective, to, mail, optionsTLS);
      assert.deepEqual(receipt.accepted, to);
      assert.equal(receipt.ok, true);
      const log = server.sessions[0], b64 = text => Buffer.from(text).toString('base64');
      assert.deepEqual(log.commands, ['EHLO argus.local', ...(options.starttls ? ['STARTTLS','EHLO argus.local'] : []),
        ...(method === 'PLAIN' ? ['AUTH PLAIN ' + b64('\0' + user + '\0' + pass)] : ['AUTH LOGIN', b64(user), b64(pass)]),
        'MAIL FROM:<sender@example.test>', ...to.map(t => 'RCPT TO:<' + t + '>'), 'DATA', 'QUIT']);
      assert.deepEqual(decoded(log.messages[0]), mail);
      assert.ok(log.messages[0].includes('Message-ID: ' + receipt.messageId));
      for (const value of [...to,user,pass]) assert.ok(!log.messages[0].includes(value));
      await assert.rejects(sendMail(config, to, mail), { status: 502, stage: options.starttls ? 'STARTTLS' : 'CONNECT' });
      options.authReply = '535 ' + secret + user + pass;
      await assert.rejects(sendMail({ ...config, user, pass }, to, mail, optionsTLS), {
        status: 502, message: 'SMTP ' + host + ':' + server.port + ' · AUTH'
      });
    });
  }
  await withServer({}, async (server, config) => {
    await assert.rejects(sendMail({ ...config, user, pass }, to, mail), { status: 502, stage: 'AUTH' });
    assert.deepEqual(server.sessions[0].commands, ['EHLO argus.local']);
  });
  await withServer({ deny: to }, async (server, config) => {
    await assert.rejects(sendMail(config, to, mail), { status: 502, stage: 'RCPT' });
    assert.ok(!server.sessions[0].commands.includes('DATA'));
  });
  await withServer({ stall: true }, async (server, config) => {
    await assert.rejects(sendMail(config, to, mail, { timeoutMs: 100 }), { status: 502, stage: 'CONNECT' });
  });
  assert.equal(mailConfig({ pass: 'disk' }, {}, { ARGUS_SMTP_PASS: 'in-memory' }).pass, 'in-memory');
  assert.deepEqual(recipients(['a@EXAMPLE.test','a@example.test']), ['a@example.test']);
}

async function apiCases(server, options, dir) {
  const artifacts = new LocalFsArtifactStore(dir), meta = new JsonFileRepo(dir);
  const config = {}, key = '1'.repeat(16);
  let settings = { reviewModels: [], reviewAgents: [] };
  const llm = { loadSettings: () => structuredClone(settings), saveSettings: s => { settings = structuredClone(s); } };
  const deps = { artifacts, meta, config, llm, auth: { enabled: true }, agent: {}, kb: {}, queue: {},
    site: { get: () => ({ codeDir: path.join(dir, 'repos') }), getDataDir: () => dir } };
  const api = createApi(deps);
  const runlog = createRunLog({ llm: { loadSettings: () => ({ logEnabled: true, ratingMail: { pass } }) },
    dataDir: dir, ratingMail: { pass: 'yaml-private-value' } });
  const masked = JSON.stringify(runlog.write({ req: { ratingMail: { host, from, user, pass } },
    err: 'diagnostic ' + pass + ' yaml-private-value', res: { ARGUS_SMTP_PASS: 'in-memory-value' } }));
  for (const value of [host,from,user,pass,'yaml-private-value','in-memory-value']) assert.ok(!masked.includes(value));
  const request = async (method, url, body, role = 'developer', guest = false) => {
    const pathname = url.split('?')[0];
    const req = Object.assign(Readable.from([JSON.stringify(body || {})]), { method, url, headers: {}, _guest: guest, _runlogUser: role });
    const parsed = method === 'POST' ? await api.readBody(req) : {};
    assert.equal(req._runlogBody, undefined);
    let response;
    const res = { _runlogSensitive: sensitivePath(pathname), writeHead(code) { this.statusCode = code; },
      end(raw) { response = { status: this.statusCode, body: JSON.parse(raw) }; } };
    await api.handleApi(req, res, pathname, parsed, { username: role, role });
    assert.deepEqual(res._runlogRes, { status: response.status });
    const entry = apiLogEntry(req, res, pathname, 1);
    for (const k of ['actor','req','res','error','to']) assert.ok(!(k in entry));
    for (const value of [...to, user, pass, secret, host, from]) assert.ok(!JSON.stringify(entry).includes(value));
    return response;
  };
  const send = '/api/rating/mail/send', retry = '/api/rating/mail/retry', log = '/api/rating/mail/log';
  artifacts.saveReview(key, fixture());
  assert.equal((await request('POST', send, { key, to })).status, 404);
  const store = artifacts.loadReview(key);
  store.findings[hid] = [issue('blocker', { reason: secret })];
  const first = generateRating({ store, now });
  const old = appendRating(store, first);
  old.findings = {};
  const latest = generateRating({ store: old, now });
  artifacts.saveReview(key, appendRating(old, latest), { ratingParent: store });
  const payload = { key, ratingId: first.ratingId, to };
  const auditUrl = log + '?key=' + key + '&ratingId=' + first.ratingId;
  for (const role of ['viewer','guest']) for (const [method,url] of [['POST',send],['POST',retry],['GET',auditUrl]]) {
    assert.equal((await request(method, url, payload, role === 'guest' ? 'admin' : role, role === 'guest')).status, 403);
  }
  const other = '2'.repeat(16);
  artifacts.saveReview(other, fixture());
  // 另一份可见评审也不能借用本评审的快照 ID 或投递历史。
  assert.equal((await request('GET', auditUrl.replace(key, other), {})).status, 404);
  for (const url of [send,retry]) assert.equal((await request('POST', url, { ...payload, key: other })).status, 404);
  assert.equal((await request('POST', send, payload)).status, 409);
  assert.equal((await request('POST', retry, payload)).status, 404);
  assert.equal((await request('POST', retry, { key, to })).status, 400);
  for (const invalid of [[], 'a@b', Array(21).fill(to[0]), ['a..b@test'], ['a@-bad.test'], ['a@a.test\r\nDATA']]) {
    assert.equal((await request('POST', send, { ...payload, to: invalid })).status, 400);
  }
  config.rating = { mail: { enabled: 'true', host, port: server.port } };
  assert.equal((await request('POST', send, payload)).status, 409);
  assert.equal((await request('POST', send, { ...payload, ratingId: 'missing' })).status, 404);
  assert.equal(server.sessions.length, 0);

  const edit = (patch, role = 'admin') => request('POST', '/api/settings', { ratingMail: patch }, role);
  assert.equal((await edit({ from }, 'developer')).status, 403);
  assert.equal((await edit({ port: 99999, from })).status, 400);
  assert.equal((await edit({ from, user, pass })).status, 200);
  const view = (await request('GET', '/api/settings', {}, 'admin')).body.ratingMail;
  assert.equal(view.hasPass, true);
  assert.ok(!JSON.stringify(view).includes(pass));
  assert.equal(view.user, user);
  assert.ok(!('ratingMail' in (await request('GET', '/api/settings')).body));
  assert.equal((await edit({ ...view, pass: '' })).status, 200);
  assert.equal((await edit({ secure: false })).status, 200);
  assert.equal(settings.ratingMail.pass, pass);
  assert.equal((await edit({ user: '' })).status, 200);
  const partial = await request('POST', send, { ...payload, to: [...to, to[0]] });
  assert.equal(partial.status, 200);
  assert.deepEqual([partial.body.ok, partial.body.accepted, partial.body.rejected], [false,[to[0]],[to[1]]]);
  const preview = mailPreview(first, key);
  assert.notEqual(preview.subject, mailPreview(latest, key).subject);
  assert.deepEqual(decoded(server.sessions[0].messages[0]), { subject: preview.subject, body: preview.body });
  assert.ok(!preview.body.includes(secret));
  options.deny = [];
  const requests = await Promise.all([request('POST', retry, payload), request('POST', retry, payload)]);
  assert.ok(requests.every(r => r.status === 200 && r.body.ok));
  assert.deepEqual(requests.flatMap(r => r.body.accepted), [to[1]]);
  assert.equal(server.sessions.length, 2);
  assert.deepEqual(server.sessions[1].commands.filter(c => c.startsWith('RCPT')), ['RCPT TO:<' + to[1] + '>']);
  assert.deepEqual(decoded(server.sessions[1].messages[0]), decoded(server.sessions[0].messages[0]));
  assert.deepEqual((await request('POST', retry, payload)).body.accepted, []);
  const records = (await request('GET', auditUrl, {}, 'admin')).body.log;
  assert.deepEqual(records.map(r => [r.attempt,r.actor,r.result,r.error]), [[2,'developer','sent',null],[1,'developer','partial','RCPT']]);
  assert.deepEqual(meta.get('ratingMailLog', records[0].id), records[0]);
  for (const value of [user, pass, from, host, secret, preview.subject, preview.body]) assert.ok(!JSON.stringify(records).includes(value));

  options.dataReply = '554 ' + secret;
  const fail = await request('POST', send, { key, to });
  assert.equal(fail.status, 502);
  assert.equal(fail.body.stage, 'DATA-ACK');
  assert.deepEqual(fail.body.rejected, to);
  assert.deepEqual(fail.body.accepted, []);
  assert.ok(!fail.body.error.includes(secret));
  options.loseReceipt = true;
  const latestPayload = { ...payload, ratingId: latest.ratingId };
  const lost = await request('POST', retry, latestPayload);
  assert.deepEqual(lost.body.uncertain, to);
  const count = server.sessions.length;
  assert.equal((await request('POST', retry, latestPayload)).status, 409);
  assert.equal(server.sessions.length, count);
}
async function main() {
  // 由 CI 或用户设置的凭据不应参与本地假服务测试。
  delete process.env.ARGUS_SMTP_PASS;
  await protocol();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c69-'));
  const options = { deny: [to[1]] };
  try { await withServer(options, server => apiCases(server, options, dir)); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
  console.log('评级邮件 SMTP、设置、冻结快照、审计及幂等重试通过');
}
main().catch(e => { console.error(e); process.exitCode = 1; });
