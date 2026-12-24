// tests/checks/c13-verify-api.js —— 对抗验证的接口层（端到端，用假模型，零外网）
//
// 验的是「点一下复核，产物里真的多了一条可核对的 verification，且级别按规则降了」：
//   VFY-01  正常复核：命中反例 → verification 落盘，severity 降一档，原级别保留
//   VFY-02  权限：viewer 不能复核（403），reviewer 可以
//   VFY-03  模型不可用时逐条降级为 unverified + 可读原因（不 500、不静默、不改级别）
//   VFY-04  findingIds 精确指定只验这一条（不误伤其它发现）
'use strict';
const fs = require('fs');
const http = require('http');
const path = require('path');
const { createRunner, startInstance, makeRepo, httpJsonAs, login } = require('../lib/harness');

const R = createRunner('c13 对抗验证（接口端到端）');
R.begin();
const PWD = 'qa-pass-123456';

// 假模型：按 prompt 内容分流。验证请求 → 返回一条「反例」；
function startStub() {
  const state = { calls: 0, mode: 'refute' };
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch (e) { body = {}; }
      const text = (body.messages || []).map(m => String(m.content || '')).join('\n');
      state.calls++;
      let content;
      if (/独立.*复核者|复核者/.test(text)) {
        content = state.mode === 'refute'
          ? JSON.stringify({
              status: 'refuted', note: '后续迁移已补列',
              facts: [{ text: '本迁移未建该列', source: 'alembic/versions/a.py:14' }],
              premises: [{ text: '该迁移会单独执行', verified: false, how: '' }],
              counter: [{ text: '补列迁移在后面', source: 'alembic/versions/og_config.py:12', cmd: 'grep -rln parse_settings alembic/versions/', output: 'og_config.py:12' }],
              support: [], commands: [{ cmd: 'grep -rln parse_settings alembic/versions/', ok: true, output: 'og_config.py:12' }]
            })
          : JSON.stringify({ status: 'confirmed', note: '确实缺列', facts: [{ text: '查过，没有补列迁移', source: 'alembic/versions/a.py:14' }], premises: [], counter: [], support: [{ text: '可复现', cmd: 'sed -n 14,28p a.py', output: '...' }], commands: [] });
      } else {
        content = 'pong';
      }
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
    await inst.api('POST', '/api/auth/register', { username: 'vfy_owner', password: PWD, displayName: 'VFY' });
    const ck = await login(inst.port, 'vfy_owner', PWD);
    // 主模型指向假端点；verifier 用 model（agent 不可用时也会降级到 model）
    await httpJsonAs(inst.port, 'POST', '/api/settings', {
      provider: 'custom', baseUrl: 'http://127.0.0.1:' + stub.port, apiKey: 'k', model: 'stub',
      verify: { enabled: true, scope: 'all', verifier: { type: 'model', model: 'stub' }, judge: { type: 'rule' } }
    }, ck);
    // reviewer 账号（复核需要 reviewer+）
    const mkRev = await httpJsonAs(inst.port, 'POST', '/api/users/create', { username: 'vfy_rev', password: PWD, role: 'reviewer', displayName: '复核员' }, ck);
    const mkView = await httpJsonAs(inst.port, 'POST', '/api/users/create', { username: 'vfy_view', password: PWD, role: 'viewer' }, ck);
    const ckRev = await login(inst.port, 'vfy_rev', PWD);
    const ckView = await login(inst.port, 'vfy_view', PWD);
    R.checkAsync('c13 准备：owner 建成 reviewer / viewer 两个账号', mkRev.status === 200 && mkView.status === 200, [mkRev.status, mkView.status].join('/'));

    // 仓库 + diff + 注入 2 条 blocker 发现
    const lines = Array.from({ length: 60 }, (_, i) => `const v${i} = ${i};`);
    const ch = lines.slice(); ch[20] = 'const v20 = 9;'; ch[45] = 'const v45 = 9;';
    repo = makeRepo({ 'alembic/versions/a.py': lines.join('\n') + '\n' }, { change: { files: { 'alembic/versions/a.py': ch.join('\n') + '\n' } } });
    const d = await httpJsonAs(inst.port, 'POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature' }, ck);
    const key = (d.json || {}).key || '';
    const hids = [];
    for (const f of (d.json || {}).files || []) for (const h of f.hunks || []) hids.push(h.id);
    R.checkAsync('c13 准备：拿到 2 处改动', hids.length === 2, hids.length);
    const sp = path.join(inst.dir, 'data', 'reviews', key + '.json');
    const store = JSON.parse(fs.readFileSync(sp, 'utf8'));
    store.findings = store.findings || {};
    hids.forEach((hid, i) => {
      store.findings[hid] = [{
        id: 'f' + i, hunkId: hid, file: 'alembic/versions/a.py', severity: 'blocker',
        category: 'bug', confidence: 'high', title: '迁移缺列 #' + i,
        description: '本迁移没有建 parse_settings 列', evidence: 'models.py:7613',
        detectedBy: 'stub', status: 'draft'
      }];
    });
    fs.writeFileSync(sp, JSON.stringify(store, null, 2));

    // ---------- VFY-02 权限 ----------
    const asView = await httpJsonAs(inst.port, 'POST', '/api/findings/verify', { key, scope: 'all' }, ckView);
    R.checkAsync('VFY-02 viewer 复核被拒（403）', asView.status === 403, String(asView.status));
    const asDev = await httpJsonAs(inst.port, 'POST', '/api/findings/verify', { key, scope: 'all' }, ckRev);
    R.checkAsync('VFY-02 reviewer 可以复核（200）', asDev.status === 200, String(asDev.status));

    // ---------- VFY-01 正常复核：落盘 + 降级 ----------
    const items = (asDev.json || {}).items || [];
    R.checkAsync('VFY-01 复核了 2 条（不重复、不漏）', items.length === 2, items.length);
    R.checkAsync('VFY-01 命中反例 → 判定 refuted', items.every(x => x.status === 'refuted'), JSON.stringify(items.map(x => x.status)));
    R.checkAsync('VFY-01 blocker 降一档 → major（保留原级别可追溯）', items.every(x => x.from === 'blocker' && x.to === 'major'), JSON.stringify(items.map(x => x.from + '>' + x.to)));
    R.check('VFY-01 明确反例直接判非问题（手动复核驳回）', items.every(x => x.dismissed === true && x.findingStatus === 'dismissed'), JSON.stringify(items.map(x => ({ d: x.dismissed, s: x.findingStatus }))));
    const after = JSON.parse(fs.readFileSync(sp, 'utf8'));
    const stored = Object.values(after.findings).flat();
    R.checkAsync('VFY-01 verification 真的落盘了（刷新页面还能看到证据）',
      stored.every(f => f.verification && f.verification.status === 'refuted'), JSON.stringify(stored.map(f => !!(f && f.verification))));
    const one = stored[0].verification;
    R.checkAsync('VFY-01 落盘保留原级别（可追溯「本来是 blocker」）', one.originalSeverity === 'blocker' && one.finalSeverity === 'major', JSON.stringify({ o: one.originalSeverity, f: one.finalSeverity }));
    // v2.28：这条原来守「落盘带反例证据**与命令**」—— 但**平台从不执行命令**
    // （verify.js 里没有 execFile/spawn），模型给的 cmd/output 是它自己编的，
    // 前端却把它标成「实际执行的命令」。那是伪证据，比没有证据更危险（用户会以为平台真跑过）。
    // 现在守的是：**位置证据必须落盘**（用户能点开原文核对「凭什么说误报」），
    // 而**模型自述的命令一条都不许收**。
    R.checkAsync('VFY-01 落盘带反例的位置证据（UI 才能展示「凭什么说误报」）',
      (one.counter || []).some(c => /:\d+/.test(c.source || '')), JSON.stringify(one.counter || []).slice(0, 160));
    R.checkAsync('VFY-01 模型复核没有真实工具执行 → 命令不落盘（不许冒充「实际执行」）',
      !(one.commands || []).length && (one.counter || []).every(c => !c.cmd && !c.output),
      JSON.stringify({ cmds: one.commands, counter: one.counter }).slice(0, 200));
    R.checkAsync('VFY-01 记录的复核方是实际执行者（模型），不是配置里想要的 agent',
      one.verifier && one.verifier.type === 'model', JSON.stringify(one.verifier));
    R.checkAsync('VFY-01 落盘带前提清单（未验证项也在）', (one.premises || []).some(p => p.verified === false), JSON.stringify(one.premises || []));
    R.checkAsync('VFY-01 记录判定规则名（可解释是哪条规则降的）', !!one.rule, one.rule);
    R.checkAsync('VFY-01 记录的严重度仍是原值（人守门仍按 blocker 显示原判，只是叠了 finalSeverity）',
      after.findings[hids[0]][0].severity === 'blocker', after.findings[hids[0]][0].severity);
    R.check('VFY-01 明确反例落盘为已驳回，非问题不再留在待处置里',
      stored.every(f => f.status === 'dismissed' && f.actedAt), JSON.stringify(stored.map(f => ({ s: f.status, a: f.actedAt }))));

    // ---------- VFY-04 只验指定的那一条 ----------
    // 先把两条都重置成未验证，再只验第一条
    const reset = JSON.parse(fs.readFileSync(sp, 'utf8'));
    Object.values(reset.findings).flat().forEach(f => { delete f.verification; });
    fs.writeFileSync(sp, JSON.stringify(reset, null, 2));
    const one2 = await httpJsonAs(inst.port, 'POST', '/api/findings/verify', { key, findingIds: [hids[0] + '#0'], scope: 'all' }, ckRev);
    R.checkAsync('VFY-04 指定 findingIds 时只验这一条', ((one2.json || {}).items || []).length === 1, JSON.stringify((one2.json || {}).items || []).length);
    const after2 = JSON.parse(fs.readFileSync(sp, 'utf8'));
    R.checkAsync('VFY-04 其它发现没有被顺手改掉', !after2.findings[hids[1]][0].verification, JSON.stringify(!!after2.findings[hids[1]][0].verification));
    R.checkAsync('VFY-04 再次复核同一条会刷新（不是"已验过就跳过"导致证据过期）',
      !!(after2.findings[hids[0]][0].verification && after2.findings[hids[0]][0].verification.status), '第一条没有 verification');

    // ---------- VFY-03 模型不可用 → 降级不 500 ----------
    await httpJsonAs(inst.port, 'POST', '/api/settings', { baseUrl: 'http://127.0.0.1:1/v1', apiKey: '' }, ck);
    const bad = await httpJsonAs(inst.port, 'POST', '/api/findings/verify', { key, findingIds: [hids[1] + '#0'], scope: 'all' }, ckRev);
    await R.checkAsync('VFY-03 模型不可用时不 5xx（复核失败不该让整个接口崩）', bad.status === 200, String(bad.status));
    const b1 = ((bad.json || {}).items || [])[0] || {};
    await R.checkAsync('VFY-03 逐条降级为 unverified 且给出可读原因', b1.status === 'unverified' && /未配置|Key|超时|失败|ECONN/i.test(b1.error || ''), JSON.stringify(b1).slice(0, 200));
    const after3 = JSON.parse(fs.readFileSync(sp, 'utf8'));
    await R.checkAsync('VFY-03 复核失败不改级别（宁可不判，也不乱降）',
      after3.findings[hids[1]][0].verification.finalSeverity === 'blocker', after3.findings[hids[1]][0].verification.finalSeverity);
  } finally {
    inst.stop();
    if (repo) repo.rm();
    stub.srv.close();
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', e && e.stack || e); process.exit(2); });
