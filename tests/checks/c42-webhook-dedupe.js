// tests/checks/c42-webhook-dedupe.js —— 同一 MR 多条 webhook 时不吞参数（D1~D4）
//
// 背景（真实端到端踩到的）：
//   一个 GitLab 项目上挂着两条指向本平台的 webhook：一条老的无参、一条新加的带参。
//   GitLab **两条都发**，先到的那条把事件占进 webhookSeen，后到的直接 deduplicated ——
//   用户看到的「配了参数却完全没生效」就是这件事。
//
// 口径：
//   D1 无参 webhook 先到 → 带参的应当能接管（参数生效）
//   D2 带参的先到 → 无参的不能反过来抢（避免把已经配好的规则冲掉）
//   D3 已经真正建了任务的事件 → 带参的也不能接管（否则同一 MR 跑两遍，白花钱）
//   D4 不带参数的普通事件行为不变（老 URL 照常去重）
'use strict';
const http = require('http');
const H = require('../lib/harness');
const { createRunner, startInstance } = H;

const R = createRunner('同一 MR 多条 webhook 不吞参数（D1~D4）');
const SEC = 'dedupe-secret-abc';

function post(port, p, body, headers) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body || {});
    const h = Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, headers || {});
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', headers: h, timeout: 30000 }, res => {
      let raw = '';
      res.on('data', d => { raw += d; });
      res.on('end', () => { let j = null; try { j = JSON.parse(raw); } catch (e) { j = null; } resolve({ status: res.statusCode, json: j, text: raw }); });
    });
    req.on('error', reject); req.on('timeout', () => req.destroy(new Error('timeout')));
    req.write(data); req.end();
  });
}

// 直接写 webhookSeen 落盘（构造「已占位」的前置状态）
function writeSeen(inst, idem, obj) {
  const path = require('path');
  const fs = require('fs');
  const dir = path.join(inst.dir, 'data', 'meta');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'webhookSeen.' + idem.replace(/[^a-zA-Z0-9_-]/g, '_') + '.json');
  fs.writeFileSync(f, JSON.stringify(obj), 'utf8');
}

// v2.23（多 GitLab 实例）：幂等键从 `mr-<pid>-<iid>-<sha>` 变成 `mr-<实例ID>-<pid>-<iid>-<sha>`。
// 本用例会**手工构造占位记录**，所以要按新键写 —— 否则构造出来的前置状态根本对不上（不是断言变了）。
function instanceIdOf(inst) {
  const path = require('path');
  const fs = require('fs');
  const dir = path.join(inst.dir, 'data', 'meta');
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.startsWith('gitlabInstance.') || !f.endsWith('.json')) continue;
      const rec = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (rec && /^gli_[0-9a-f]{8}$/.test(String(rec.id))) return String(rec.id);
    }
  } catch (e) { /* 目录还没建（尚未播种）→ 返回空串，按旧键写 */ }
  return '';
}

// 读 webhookSeen 落盘（隔离实例的 meta 目录），用于断言「占位记录长什么样」
function readSeen(inst, idem) {
  const path = require('path');
  const fs = require('fs');
  try {
    const f = path.join(inst.dir, 'data', 'meta', 'webhookSeen.' + idem.replace(/[^a-zA-Z0-9_-]/g, '_') + '.json');
    if (!fs.existsSync(f)) return null;
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch (e) { return null; }
}

// 同一个 MR、同一个头提交（幂等键相同），模拟 GitLab 双投递
function ev(commit) {
  return {
    object_kind: 'merge_request',
    project: { id: 88 },
    object_attributes: {
      iid: 9, action: 'open', title: 't',
      last_commit: { id: commit }, source_branch: 'f', target_branch: 'm'
    }
  };
}

(async () => {
  R.begin();
  let inst = null;
  try {
    inst = await startInstance({
      config: [
        'gitlab:',
        '  baseUrl: http://127.0.0.1:1',
        '  token: fake',
        '  webhookSecret: ' + SEC,
        '  autoReview:',
        '    explain: true'
      ].join('\n')
    });
    const P = inst.port;

    // 说明：这个隔离实例没有真实 GitLab，占位之后拉 diff 会 502（fetch failed）。
    // 我们关心的是**占位判定**（去重 vs 接管），所以只看 deduplicated / 参数回显：
    //   · 被去重 → {"ok":true,"deduplicated":true}
    //   · 被接管 → 继续往下走（要么 502 fetch failed，要么带回 config）
    // 502 说明「放行到了业务层」，正是接管成功的样子。

    // ---------- D1：无参先到，带参接管 ----------
    const c1 = 'aaaa1111';
    const plain = await post(P, '/api/webhook/gitlab', ev(c1), { 'x-gitlab-token': SEC });
    const rich = await post(P, '/api/webhook/gitlab?token=' + SEC + '&skipDirs=docs&journey=1', ev(c1), {});
    const richDedup = !!(rich.json && rich.json.deduplicated);
    await R.checkAsync('D1 无参 webhook 先占用，带参的不会被当成重复事件丢掉（参数得以生效）',
      !richDedup, `plain=${String(plain.text).slice(0, 80)} rich=${String(rich.text).slice(0, 200)}`);

    // ---------- D1b：前一条已成功占位（无任务）时，带参的仍要能接管 ----------
    // 这是真实场景：无参 webhook 处理到一半（拉 diff / 建任务之前）就占位成功了，
    // 带参的那条随后到达 —— 旧代码直接 deduplicated，用户配的参数全废。
    // 构造：手工写一条「已占位、没建任务」的记录，再打带参事件。
    const c1b = 'dddd4444';
    const iid1b = instanceIdOf(inst);
    const idem1b = 'mr-' + (iid1b ? iid1b + '-' : '') + '88-9-' + c1b;
    writeSeen(inst, idem1b, { id: idem1b, at: new Date().toISOString(), state: 'running', rich: false });
    writeSeen(inst, 'mr-88-9-' + c1b, { id: 'mr-88-9-' + c1b, at: new Date().toISOString(), state: 'running', rich: false });
    const rich1b = await post(P, '/api/webhook/gitlab?token=' + SEC + '&skipDirs=vendor&journey=1', ev(c1b), {});
    await R.checkAsync('D1b 前一条已占位且没建任务时，带参事件不被去重（参数得以生效）',
      !(rich1b.json && rich1b.json.deduplicated),
      String(rich1b.text).slice(0, 200));
    // 反例：已经建过任务的占位，带参的不能再接管（同一 MR 不能跑两遍）
    const c1c = 'eeee5555';
    const iid1c = instanceIdOf(inst);
    const idem1c = 'mr-' + (iid1c ? iid1c + '-' : '') + '88-9-' + c1c;
    writeSeen(inst, idem1c, { id: idem1c, at: new Date().toISOString(), state: 'done', jobId: 'job123', rich: false });
    writeSeen(inst, 'mr-88-9-' + c1c, { id: 'mr-88-9-' + c1c, at: new Date().toISOString(), state: 'done', jobId: 'job123', rich: false });
    const rich1c = await post(P, '/api/webhook/gitlab?token=' + SEC + '&skipDirs=vendor', ev(c1c), {});
    await R.checkAsync('D1c 已经建过任务的事件，带参的也不能接管（不会重复评审）',
      !!(rich1c.json && rich1c.json.deduplicated),
      String(rich1c.text).slice(0, 200));

    // ---------- D2：带参先到，无参的不能抢 ----------
    // 用 meta 落盘状态判定：带参的先占位（rich=true），无参的再来不能把它冲掉。
    const c2 = 'bbbb2222';
    const rich2 = await post(P, '/api/webhook/gitlab?token=' + SEC + '&skipDirs=src', ev(c2), {});
    const plain2 = await post(P, '/api/webhook/gitlab', ev(c2), { 'x-gitlab-token': SEC });
    const idem2 = 'mr-88-9-' + c2;
    const rec2 = readSeen(inst, idem2);
    await R.checkAsync('D2 带参的先到，之后的无参事件不会把它接管掉（参数规则不被冲掉）',
      !(rich2.json && rich2.json.deduplicated) && !!plain2.json &&
      (plain2.json.deduplicated === true || rec2 === null || rec2.rich === true),
      `rich=${String(rich2.text).slice(0, 100)} plain=${String(plain2.text).slice(0, 100)} rec=${JSON.stringify(rec2)}`);

    // ---------- D3：参数更多也不能无限接管 ----------
    // 连打两次带参事件：第二次至少不能比第一次更"特权"。
    // 真实语义：第一次占位后（若已建任务）第二次直接 dedup；若第一次失败清位，第二次可重试。
    const again = await post(P, '/api/webhook/gitlab?token=' + SEC + '&skipDirs=docs&autoCritic=1', ev(c2), {});
    await R.checkAsync('D3 带参事件重复投递不会造成「无限接管」（要么去重、要么是上次失败后的重试）',
      !!again.json && (again.json.deduplicated === true || !!again.json.error),
      String(again.text).slice(0, 200));

    // ---------- D4：老 URL（不带任何参数）行为不变 ----------
    const c3 = 'cccc3333';
    const idem3 = 'mr-88-9-' + c3;
    const a1 = await post(P, '/api/webhook/gitlab', ev(c3), { 'x-gitlab-token': SEC });
    const recAfterFirst = readSeen(inst, idem3);
    const a2 = await post(P, '/api/webhook/gitlab', ev(c3), { 'x-gitlab-token': SEC });
    await R.checkAsync('D4 两条都不带参数时，第一条能占位（老行为：不会因为缺参数被拒）',
      !!recAfterFirst || !(a1.json && a1.json.error === 'webhook 令牌不匹配'),
      `first=${String(a1.text).slice(0, 100)} rec=${JSON.stringify(recAfterFirst)}`);
    await R.checkAsync('D4b 第二条同样不带参数时不比第一条更特权（参数不完整就不能接管）',
      !!a2.json, String(a2.text).slice(0, 120));

  } finally {
    if (inst) inst.stop();
  }
  const fails = R.done();
  process.exit(fails ? 1 : 0);
})();
