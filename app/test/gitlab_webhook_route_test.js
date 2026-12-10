// test/gitlab_webhook_route_test.js —— 网关路由与验签矩阵（T03）
// node app/test/gitlab_webhook_route_test.js
//
// 这张表（设计 §5.2 W1–W10）每一格都必须有确定行为，因为**每一格都是用户能看到的**：
//   · 地址贴错实例 → 401 + 带实例名的文案（用户才发现「secret 配错了」）
//   · 多套接入却用老地址 → 400 + 列出实例名（不猜、不静默丢弃、不回 200）
//   · 关掉自动评审的实例 → 200 + ignored（GitLab 页面不能变红）
// 另外两条静默错误在这里钉死：
//   ① `gl` 绝不能进 hasAny（否则每条事件都算「参数更完整」→ 已完成的记录被接管 → 同一事件重跑）
//   ② client 用真件（verifyWebhook 走恒定时间比较），保证「长度不等不抛异常」这条真的成立。
'use strict';
const assert = require('assert');
const path = require('path');

const { createGateway } = require('../src/gitlab/gateway');
const { createGitlab } = require('../src/gitlab/client');
const params = require('../src/gitlab/webhookParams');

let pass = 0, fail = 0;
async function ok(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + (e && e.message || e)); }
}
const eq = assert.strictEqual;

const A = 'gli_aaaaaaaa';
const B = 'gli_bbbbbbbb';
const C = 'gli_cccccccc';

function rec(id, opt) {
  const o = opt || {};
  return {
    id, name: o.name || ('实例' + id.slice(-1)),
    baseUrl: o.baseUrl || ('http://' + id + ':8929'),
    token: o.token || 'glpat-' + id,
    webhookSecret: o.webhookSecret === undefined ? ('secret-' + id) : o.webhookSecret,
    publicBaseUrl: o.publicBaseUrl || '',
    autoReview: { preset: '', mode: 'single', explain: true, onActions: ['open', 'update', 'reopen'] },
    enabled: o.enabled !== false,
    status: { state: 'untested', message: '', at: null },
    projectOverrides: {}, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    createdBy: 't', rev: o.rev || 1
  };
}

// 假实例存储：只实现 gateway 用到的同步/异步两套读方法
function fakeInstances(list) {
  const rows = list.slice();
  const byId = () => new Map(rows.map(r => [r.id, r]));
  return {
    _rows: rows,
    async warmup() { return rows; },
    async list() { return rows.slice(); },
    listSync() { return rows.slice(); },
    async get(id) { return byId().get(String(id)) || null; },
    getSync(id) { return byId().get(String(id)) || null; },
    idsSync() { return rows.map(r => r.id); },
    enabledIdsSync() { return rows.filter(r => r.enabled).map(r => r.id); },
    counts() { return { total: rows.length, enabled: rows.filter(r => r.enabled).length }; },
    legacyFallbackAllowed(id) { const en = rows.filter(r => r.enabled); return en.length === 1 && en[0].id === id; }
  };
}

function req(url) { return { url, headers: {} }; }
function reqH(url, headers) { return { url, headers: headers || {} }; }
function mrBody(extra) {
  return Object.assign({
    object_kind: 'merge_request',
    project: { id: 77 },
    object_attributes: { iid: 3, action: 'open', title: 't', last_commit: { id: 'c0ffee' }, source_branch: 'f', target_branch: 'm' }
  }, extra || {});
}

function gw(list, cfg) {
  return createGateway({ instances: fakeInstances(list), config: cfg || {}, createClient: createGitlab });
}

(async () => {
  console.log('== Webhook 路由（设计 §5.2 W1–W10）==');

  // ---------- W3：0 个启用实例 ----------
  await ok('W3 gl 缺省 + 0 个启用实例 → 401 NO_INSTANCE', async () => {
    const g = gw([]);
    const r = await g.resolveForWebhook(req('/api/webhook/gitlab'), mrBody());
    eq(r.ok, false); eq(r.status, 401); eq(r.code, 'NO_INSTANCE');
    assert.ok(/还没有接入任何 GitLab 实例/.test(r.body.error));
  });
  await ok('W3b 只有一个实例但 enabled=false 也算「0 个启用实例」', async () => {
    const g = gw([rec(A, { enabled: false })]);
    const r = await g.resolveForWebhook(req('/api/webhook/gitlab'), mrBody());
    eq(r.status, 401); eq(r.code, 'NO_INSTANCE');
  });

  // ---------- W4：单实例老地址 ----------
  await ok('W4 gl 缺省 + 恰好 1 个实例 → 用它（老地址升级零改动）', async () => {
    const g = gw([rec(A)]);
    const r = await g.resolveForWebhook(req('/api/webhook/gitlab?token=secret-' + A), mrBody());
    eq(r.ok, true);
    eq(r.instance.id, A);
    eq(r.event.instanceId, A, 'ev.instanceId 必须由 gateway 注入');
    eq(r.event.projectId, '77');
  });

  // ---------- W5：多实例 + 老地址 ----------
  await ok('W5 gl 缺省 + ≥2 个启用实例 → 400 INSTANCE_REQUIRED 且列出实例名（不猜、不回 200）', async () => {
    const g = gw([rec(A, { name: '公司 GitLab' }), rec(B, { name: '客户现场' })]);
    const r = await g.resolveForWebhook(req('/api/webhook/gitlab?token=x'), mrBody());
    eq(r.ok, false); eq(r.status, 400); eq(r.code, 'INSTANCE_REQUIRED');
    assert.ok(/公司 GitLab/.test(r.body.error) && /客户现场/.test(r.body.error), r.body.error);
    eq(r.body.instances.length, 2);
  });

  // ---------- W1 / W2：gl 命中 / 非法 / 不存在 ----------
  await ok('gl 命中 → 用该实例（3 个实例也能精确路由）', async () => {
    const g = gw([rec(A), rec(B), rec(C)]);
    const r = await g.resolveForWebhook(req('/api/webhook/gitlab?gl=' + B + '&token=secret-' + B), mrBody());
    eq(r.ok, true);
    eq(r.instance.id, B);
    eq(r.event.instanceId, B);
  });
  await ok('W1 gl 合法但库里没有（gl=gli_deadbeef）→ 404 INSTANCE_NOT_FOUND + 列出当前实例', async () => {
    const g = gw([rec(A)]);
    const r = await g.resolveForWebhook(req('/api/webhook/gitlab?gl=gli_deadbeef'), mrBody());
    eq(r.status, 404); eq(r.code, 'INSTANCE_NOT_FOUND');
    assert.ok(/找不到 Webhook 地址里的 GitLab 实例/.test(r.body.error));
    assert.ok(Array.isArray(r.body.instances) && r.body.instances.length === 1);
  });
  await ok('W2 gl 格式非法（gl=abc / gl=）→ 同 W1 的 404（用户视角都是「找不到实例」）', async () => {
    const g = gw([rec(A)]);
    for (const q of ['gl=abc', 'gl=', 'gl=gli_ABC', 'gl=' + 'x'.repeat(60)]) {
      const r = await g.resolveForWebhook(req('/api/webhook/gitlab?' + q), mrBody());
      eq(r.status, 404, q);
      eq(r.code, 'INSTANCE_NOT_FOUND', q);
    }
  });

  // ---------- W6：关自动评审 ----------
  await ok('W6 命中实例但 enabled=false → 200 + ignored + INSTANCE_AUTOREVIEW_OFF', async () => {
    const g = gw([rec(A, { enabled: false })]);
    const r = await g.resolveForWebhook(req('/api/webhook/gitlab?gl=' + A + '&token=secret-' + A), mrBody());
    eq(r.ok, false); eq(r.status, 200);
    eq(r.body.ok, true); eq(r.body.ignored, true);
    eq(r.body.code, 'INSTANCE_AUTOREVIEW_OFF');
    assert.ok(/已关闭自动评审/.test(r.body.reason));
  });

  // ---------- W7：secret 为空 ----------
  await ok('W7 命中实例但 secret 为空 → 401 INSTANCE_SECRET_EMPTY（提示去重新生成）', async () => {
    const g = gw([rec(A, { webhookSecret: '' })]);
    const r = await g.resolveForWebhook(req('/api/webhook/gitlab?gl=' + A), mrBody());
    eq(r.status, 401); eq(r.code, 'INSTANCE_SECRET_EMPTY');
    assert.ok(/重新生成/.test(r.body.error));
  });

  // ---------- W8：A 的 secret 打 B 的地址 ----------
  await ok('W8 A 的 secret 打 B 的地址 → 401 WEBHOOK_BAD_SECRET，文案带 B 的实例名', async () => {
    const g = gw([rec(A, { name: '公司 GitLab' }), rec(B, { name: '客户现场' })]);
    const r = await g.resolveForWebhook(req('/api/webhook/gitlab?gl=' + B + '&token=secret-' + A), mrBody());
    eq(r.ok, false); eq(r.status, 401); eq(r.code, 'WEBHOOK_BAD_SECRET');
    assert.ok(/客户现场/.test(r.body.error), r.body.error);
  });
  await ok('W8b 长度不对的 token 不会让 webhook 变 500（恒定时间比较先判长度）', async () => {
    const g = gw([rec(A)]);
    const r = await g.resolveForWebhook(req('/api/webhook/gitlab?gl=' + A + '&token=sh'), mrBody());
    eq(r.status, 401);
    eq(r.code, 'WEBHOOK_BAD_SECRET');
  });
  await ok('W8c 空 token 打有 secret 的实例 → 401（不许当成验签通过）', async () => {
    const g = gw([rec(A)]);
    const r = await g.resolveForWebhook(req('/api/webhook/gitlab?gl=' + A), mrBody());
    eq(r.status, 401);
  });

  // ---------- W9：project 限定 ----------
  await ok('W9 命中 + 验签通过 + project 不匹配 → 401 +「限定了项目」', async () => {
    const g = gw([rec(A)]);
    const r = await g.resolveForWebhook(req('/api/webhook/gitlab?gl=' + A + '&token=secret-' + A + '&project=99'), mrBody());
    eq(r.ok, false); eq(r.status, 401);
    assert.ok(/限定了项目/.test(r.body.error), r.body.error);
  });

  // ---------- W10：非 MR 事件 ----------
  await ok('W10 非 merge_request 事件（验签通过）→ 200 ignored（安静忽略）', async () => {
    const g = gw([rec(A)]);
    const r = await g.resolveForWebhook(req('/api/webhook/gitlab?gl=' + A + '&token=secret-' + A), { object_kind: 'push' });
    eq(r.ok, false); eq(r.status, 200);
    eq(r.body.ok, true); eq(r.body.ignored, true);
  });
  await ok('W10b 非 MR 事件但 secret 不对 → 仍然 401（不许无鉴权就回 200）', async () => {
    const g = gw([rec(A)]);
    const r = await g.resolveForWebhook(req('/api/webhook/gitlab?gl=' + A + '&token=wrong'), { object_kind: 'push' });
    eq(r.status, 401);
  });

  // ---------- 混排：gl + token ----------
  await ok('?gl=&token= 混排时 token 仍然生效（gl 不干扰验签）', async () => {
    const g = gw([rec(A), rec(B)]);
    const r = await g.resolveForWebhook(req('/api/webhook/gitlab?gl=' + A + '&skipDirs=docs&token=secret-' + A + '&skipNonCode=1'), mrBody());
    eq(r.ok, true);
    eq(r.event.instanceId, A);
    assert.deepStrictEqual(r.params.skipDirs, ['docs']);
    eq(r.params.skipNonCode, true);
  });
  await ok('X-Secret 头这条路仍然可用（老配置不用改）', async () => {
    const g = gw([rec(A)]);
    const r = await g.resolveForWebhook(reqH('/api/webhook/gitlab?gl=' + A, { 'x-gitlab-token': 'secret-' + A }), mrBody());
    eq(r.ok, true);
  });

  // ---------- gl 不进 hasAny（静默错误的源头）----------
  await ok('★ gl 不进 hasAny（只带 gl 的地址不算「参数更完整」）', async () => {
    eq(params.parseWebhookParams('gl=' + A).hasAny, false);
    eq(params.parseWebhookParams('?gl=' + A).hasAny, false);
    eq(params.parseWebhookParams('gl=' + A + '&token=x').hasAny, true, 'token 仍算');
    eq(params.parseWebhookParams('gl=' + A + '&skipNonCode=1').hasAny, true, '布尔仍算');
  });
  await ok('★ gl 被回出且不报「忽略不认识的参数」', async () => {
    const p = params.parseWebhookParams('gl=' + A);
    eq(p.gl, A);
    eq(p.unknown.includes('gl'), false);
    eq(p.notes.length, 0);
  });

  // ---------- idempotencyKey ----------
  await ok('idempotencyKey 带实例段；没有 instanceId 时退回旧键（老记录能匹配）', async () => {
    const g = gw([rec(A)]);
    eq(g.idempotencyKey({ instanceId: A, projectId: '7', iid: '3', lastCommit: 'abc' }), `mr-${A}-7-3-abc`);
    eq(g.idempotencyKey({ projectId: '7', iid: '3', lastCommit: 'abc' }), 'mr-7-3-abc');
    eq(g.idempotencyKey({ instanceId: A, projectId: '7', iid: '3' }), `mr-${A}-7-3-na`);
    // 两个实例的同一 MR 永不撞键
    assert.notStrictEqual(
      g.idempotencyKey({ instanceId: A, projectId: '7', iid: '3', lastCommit: 'c' }),
      g.idempotencyKey({ instanceId: B, projectId: '7', iid: '3', lastCommit: 'c' })
    );
  });

  // ---------- forInstance / 保存即生效 ----------
  await ok('forInstance：命中返回 client、不存在返回 null（不抛）', async () => {
    const g = gw([rec(A)]);
    const c = g.forInstance(A);
    assert.ok(c && typeof c.getMRDiff === 'function');
    eq(c.baseUrl, 'http://' + A + ':8929');
    eq(g.forInstance('gli_deadbeef'), null);
    eq(g.forInstance(''), null);
  });
  await ok('★ 保存即生效：rev+1 后 forInstance 拿到新 client（新地址/新 secret 立刻生效）', async () => {
    const inst = fakeInstances([rec(A)]);
    const g = createGateway({ instances: inst, config: {}, createClient: createGitlab });
    eq(g.forInstance(A).baseUrl, 'http://' + A + ':8929');
    inst._rows[0] = rec(A, { baseUrl: 'http://new-host:8929', webhookSecret: 'new-secret', rev: 2 });
    eq(g.forInstance(A).baseUrl, 'http://new-host:8929');
    const r = await g.resolveForWebhook(req('/api/webhook/gitlab?gl=' + A + '&token=new-secret'), mrBody());
    eq(r.ok, true, '新 secret 立刻可用');
  });

  // ---------- resolveForRequest（REST / trigger 用）----------
  await ok('resolveForRequest：传 id → 必须存在；不存在 404 INSTANCE_NOT_FOUND', async () => {
    const g = gw([rec(A)]);
    eq((await g.resolveForRequest(A)).ok, true);
    const bad = await g.resolveForRequest('gli_deadbeef');
    eq(bad.ok, false); eq(bad.status, 404); eq(bad.code, 'INSTANCE_NOT_FOUND');
  });
  await ok('resolveForRequest：0 → 502 NO_INSTANCE；1 → 用它；≥2 → 400 INSTANCE_REQUIRED', async () => {
    eq((await gw([]).resolveForRequest('')).status, 502);
    const one = await gw([rec(A)]).resolveForRequest('');
    eq(one.ok, true); eq(one.instance.id, A);
    const many = await gw([rec(A), rec(B)]).resolveForRequest('');
    eq(many.ok, false); eq(many.status, 400); eq(many.code, 'INSTANCE_REQUIRED');
    eq(many.body.instances.length, 2);
  });
  await ok('resolveForRequest：停用的选择不能继续发起项目/MR/导入请求', async () => {
    const g = gw([rec(A, { enabled: false })]);
    const r = await g.resolveForRequest(A);
    eq(r.ok, false);
    eq(r.status, 409);
    eq(r.code, 'INSTANCE_DISABLED');
  });

  // ---------- 回链基址 ----------
  await ok('backlinkBase：实例 publicBaseUrl → config.publicBaseUrl → 请求 origin', async () => {
    const g = gw([rec(A)], { gitlab: { publicBaseUrl: 'http://cfg:8799' } });
    eq(g.backlinkBase(rec(A, { publicBaseUrl: 'http://own:1' }), 'http://req:1'), 'http://own:1');
    eq(g.backlinkBase(rec(A), 'http://req:1'), 'http://cfg:8799');
    const g2 = gw([rec(A)], {});
    eq(g2.backlinkBase(rec(A), 'http://req:1'), 'http://req:1');
    eq(g2.backlinkBase(rec(A), ''), '');
  });

  // ---------- 旧 gitlab 对象替身（§5.5）----------
  await ok('旧对象替身：恰好 1 个实例时转发到它（中间提交可启动、老路径行为不变）', async () => {
    const g = gw([rec(A)]);
    eq(g.configured(), true);
    eq(g.baseUrl, 'http://' + A + ':8929');
    const v = g.verifyWebhook(req('/api/webhook/gitlab?token=secret-' + A), mrBody());
    eq(v.ok, true);
  });
  await ok('旧对象替身：0 个实例 → configured()=false，调用方法抛 NO_INSTANCE 文案', async () => {
    const g = gw([]);
    eq(g.configured(), false);
    eq(g.baseUrl, '');
    assert.throws(() => g.listProjects('x'), /还没有接入任何 GitLab 实例/);
  });
  await ok('旧对象替身：多实例 → 方法抛 INSTANCE_REQUIRED，绝不静默落到某个实例', async () => {
    const g = gw([rec(A), rec(B)]);
    assert.throws(() => g.listProjects('x'), /请先选择要操作哪一个实例/);
    assert.throws(() => g.postMRNote(1, 2, 'x'), /请先选择要操作哪一个实例/);
  });

  console.log(`\n结果：${pass} 通过，${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常：', e); process.exit(1); });
