// tests/checks/c81-verify-regrade.js —— 复核重新定级 / 直接判非问题（接口端到端，假模型）
//
// 用户口径：
//   · 有明确反例的问题按标准流程重新定级，严重度不能只降一档就被锁死；
//   · 最终审核为非问题（refuted）时直接驳回（自动复核路径沿用过滤）；
//   · 允许继续复核继续降级——后续复核从当前有效等级起算，不重置回原判。
'use strict';
const fs = require('fs');
const http = require('http');
const path = require('path');
const { createRunner, startInstance, makeRepo, httpJsonAs, login } = require('../lib/harness');

const R = createRunner('c81 复核重新定级与非问题驳回');
R.begin();
const PWD = 'qa-pass-123456';

function startStub() {
  const state = { calls: 0 };
  const baseVerdict = {
    facts: [{ text: '改动文件存在该分支', source: 'src/a.js:1' }],
    premises: [], counterSearch: { state: 'found' }, supportSearch: { state: 'found' }, commands: []
  };
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch (e) { body = {}; }
      const text = (body.messages || []).map(m => String(m.content || '')).join('\n');
      state.calls++;
      let verdict = null;
      if (/独立.*复核者|复核者/.test(text)) {
        if (/应多次降级/.test(text)) {
          verdict = Object.assign({}, baseVerdict, {
            status: 'confirmed', note: '问题仍成立，等级需下调',
            counter: [{ text: '有减轻情节的反例', source: 'src/a.js:2' }],
            support: [{ text: '核心问题仍存在', source: 'src/a.js:1' }]
          });
        } else if (/一次降到提示/.test(text)) {
          verdict = Object.assign({}, baseVerdict, {
            status: 'confirmed', note: '按标准复核重新定级为提示', finalSeverity: 'info',
            counter: [{ text: '大面积反例', source: 'src/a.js:2' }],
            support: [{ text: '仍有轻微影响', source: 'src/a.js:1' }]
          });
        } else if (/明确非问题/.test(text)) {
          verdict = Object.assign({}, baseVerdict, {
            status: 'refuted', note: '明确反例证明不是问题',
            counter: [{ text: '别处已有完整实现', source: 'src/a.js:2' }], support: [],
            supportSearch: { state: 'not_applicable', why: '结论已被反例推翻' }
          });
        }
      }
      const content = verdict ? JSON.stringify(verdict) : 'pong';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'stub', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ srv, port: srv.address().port, state })));
}

(async () => {
  const stub = await startStub();
  const inst = await startInstance({ register: false });
  let repo = null;
  try {
    await inst.api('POST', '/api/auth/register', { username: 'regrade_owner', password: PWD, displayName: 'RG' });
    const ck = await login(inst.port, 'regrade_owner', PWD);
    await httpJsonAs(inst.port, 'POST', '/api/settings', {
      provider: 'custom', baseUrl: 'http://127.0.0.1:' + stub.port, apiKey: 'k', model: 'stub',
      verify: { enabled: true, scope: 'all', verifier: { type: 'model', model: 'stub' }, judge: { type: 'rule' } }
    }, ck);

    const oldLine = 'const sum = (a, b) => a + b;\n';
    repo = makeRepo({ 'src/a.js': oldLine }, { change: { files: { 'src/a.js': 'const sum = (a, b) => a + b + 0;\n' } } });
    const d = await httpJsonAs(inst.port, 'POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature' }, ck);
    const key = (d.json || {}).key || '';
    const hids = [];
    for (const f of (d.json || {}).files || []) for (const h of f.hunks || []) hids.push(h.id);
    R.check('c81 准备：拿到 1 处改动', hids.length === 1, hids.length);
    const hid = hids[0];
    const sp = path.join(inst.dir, 'data', 'reviews', key + '.json');
    const store = JSON.parse(fs.readFileSync(sp, 'utf8'));
    const mk = (title) => ({
      id: 'f-' + title, hunkId: hid, file: 'src/a.js', severity: 'blocker',
      category: 'bug', confidence: 'high', title,
      description: '示例发现', evidence: 'src/a.js:1', suggestion: '建议',
      detectedBy: 'stub', status: 'draft'
    });
    store.findings = { [hid]: [mk('应多次降级'), mk('一次降到提示'), mk('明确非问题')] };
    fs.writeFileSync(sp, JSON.stringify(store, null, 2));

    const verify = (index) => httpJsonAs(inst.port, 'POST', '/api/findings/verify',
      { key, findingIds: [hid + '#' + index], scope: 'all' }, ck);
    const load = () => JSON.parse(fs.readFileSync(sp, 'utf8')).findings[hid];

    // ---------- 1. 继续复核继续降级：原判 blocker → major → minor → info ----------
    const r1 = await verify(0);
    const it1 = ((r1.json || {}).items || [])[0] || {};
    let f1 = load()[0];
    await R.checkAsync('c81 第一次复核：blocker → major，且仍为 confirmed 草稿',
      r1.status === 200 && it1.status === 'confirmed' && it1.from === 'blocker' && it1.to === 'major' &&
      f1.status === 'draft' && f1.verification && f1.verification.finalSeverity === 'major',
      JSON.stringify({ it: it1, st: f1.status, fin: f1.verification && f1.verification.finalSeverity }));

    const r2 = await verify(0);
    const it2 = ((r2.json || {}).items || [])[0] || {};
    f1 = load()[0];
    await R.checkAsync('c81 第二次复核从当前有效等级继续降级：major → minor（不重置回 blocker）',
      it2.from === 'blocker' && it2.to === 'minor' && f1.verification.finalSeverity === 'minor' &&
      f1.verification.severityDecision.base === 'major' && f1.severity === 'blocker',
      JSON.stringify({ it: it2, base: f1.verification.severityDecision && f1.verification.severityDecision.base, orig: f1.severity }));

    const r3 = await verify(0);
    const it3 = ((r3.json || {}).items || [])[0] || {};
    f1 = load()[0];
    await R.checkAsync('c81 第三次复核继续降级：minor → info，原判仍保留 blocker',
      it3.to === 'info' && f1.verification.finalSeverity === 'info' && f1.severity === 'blocker' && f1.status === 'draft',
      JSON.stringify({ it: it3, fin: f1.verification.finalSeverity, orig: f1.severity, st: f1.status }));

    // ---------- 2. 复核方按标准流程重新定级：可一次降到更低等级（但不允许上调） ----------
    const r4 = await verify(1);
    const it4 = ((r4.json || {}).items || [])[0] || {};
    const f2 = load()[1];
    await R.checkAsync('c81 复核方 finalSeverity=info → 一次重新定级（blocker → info）',
      it4.status === 'confirmed' && it4.from === 'blocker' && it4.to === 'info' &&
      f2.verification.finalSeverity === 'info' && f2.status === 'draft',
      JSON.stringify({ it: it4, fin: f2.verification && f2.verification.finalSeverity }));

    // ---------- 3. 最终审核为非问题 → 直接驳回（dismissed），不留待处置 ----------
    const r5 = await verify(2);
    const it5 = ((r5.json || {}).items || [])[0] || {};
    const f3 = load()[2];
    await R.checkAsync('c81 复核结论 refuted → 直接判为非问题并驳回（dismissed）',
      r5.status === 200 && it5.status === 'refuted' && it5.dismissed === true && it5.findingStatus === 'dismissed' &&
      f3.status === 'dismissed' && !!f3.actedAt && f3.verification.status === 'refuted',
      JSON.stringify({ it: it5, st: f3.status, actedAt: f3.actedAt }));

    // 手动驳回后其它两条仍是待处置：确认只影响被复核的那一条
    const othersOpen = load().filter((f, i) => i !== 2).every(f => f.status === 'draft');
    R.check('c81 非问题驳回只影响被复核的那条发现', othersOpen, load().map(f => f.status).join(','));
  } catch (e) {
    R.check('c81 用例未抛异常', false, (e && e.stack) || String(e));
  } finally {
    inst.stop(); if (repo) repo.rm(); stub.srv.close();
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})();
