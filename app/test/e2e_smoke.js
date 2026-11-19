// test/e2e_smoke.js —— 端到端冒烟（对运行中的服务发真实 HTTP 请求）
// 用法：node test/e2e_smoke.js [baseUrl]（默认 http://127.0.0.1:8799）
// 覆盖：登录/注册 → 评论全链路 / 规则库 / 多模型设置 / 报告归档 / 权限。
// v2.3：登录默认开启，跑用例前先拿会话（首次用 register 建账号，已有账号则 login）；
// 服务是免登录模式（auth.enabled: false）时自动退回无凭据直连，作者为 local。
'use strict';
const assert = require('assert');
const BASE = process.argv[2] || 'http://127.0.0.1:8799';
const FIX = require('path').join(__dirname, 'fixtures', 'demo-repo');
const SMOKE_USER = 'smoke_owner';
const SMOKE_PASS = 'smoke-pass-123';

let COOKIE = null;   // 已登录会话（免登录模式为 null）
let AUTHOR = 'local'; // 期望的评论作者署名

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
}
async function api(path, body, opts = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (COOKIE) headers.Cookie = COOKIE;
  const res = await fetch(BASE + path, body !== undefined ? {
    method: 'POST', headers, body: JSON.stringify(body)
  } : { headers });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data, headers: res.headers };
}

// 取文本型接口（报告 HTML/MD）：登录开启后这些也要带会话
async function getText(path) {
  const headers = COOKIE ? { Cookie: COOKIE } : undefined;
  const res = await fetch(BASE + path, headers ? { headers } : undefined);
  return { status: res.status, text: await res.text() };
}

// 取会话：配置里开着登录就注册/登录，已有人注册过就登录（健壮：register 失败 → login）
// 目标实例若已被真人注册过（needSetup=false 且账号不是冒烟账号），用环境变量传入凭据：
//   ARGUS_USER=你的账号 ARGUS_PASS=你的密码 node test/e2e_smoke.js http://127.0.0.1:8799
// 或者把 app 目录复制到别处、删掉 data/users.json 起一个空白实例再跑（推荐，不污染真实账号）。
async function ensureSession() {
  const cfg = await api('/api/auth/config');
  if (!cfg.data.enabled) return { enabled: false, author: 'local' };
  const user = process.env.ARGUS_USER || SMOKE_USER;
  const pass = process.env.ARGUS_PASS || SMOKE_PASS;
  let r = await api('/api/auth/register', { username: user, password: pass, displayName: '冒烟测试' });
  if (r.status !== 200) r = await api('/api/auth/login', { username: user, password: pass });
  assert.strictEqual(r.status, 200,
    `既不能注册也不能登录（用户 ${user}）：${r.data.error || r.status}。` +
    '若目标实例已由真人注册，请用 ARGUS_USER / ARGUS_PASS 传入其凭据，或用 ISOLATE=1 起一个隔离实例');
  const setCookie = r.headers.get('set-cookie');
  // v2.15.6：会话 cookie 名带端口（crv_token_8799），不能写死名字 —— 只校验「下发了 <name>=<token>」
  assert.ok(setCookie && /^[A-Za-z0-9_]+=[a-f0-9]+/.test(String(setCookie).trim()), '登录应下发会话 Cookie');
  return { enabled: true, author: r.data.user.username, cookie: setCookie.split(';')[0] };
}

(async () => {
  console.log('== 端到端冒烟 ==');

  await step('服务在线 + 取会话（默认登录：注册/登录均可）', async () => {
    const s = await ensureSession();
    if (s.enabled) { COOKIE = s.cookie; AUTHOR = s.author; }
    const me = await api('/api/auth/me');
    assert.strictEqual(me.data.enabled, s.enabled);
    if (s.enabled) {
      assert.strictEqual(me.data.user.username, SMOKE_USER);
      assert.ok(['owner', 'developer'].includes(me.data.user.role));
    } else {
      assert.strictEqual(me.data.user.role, 'owner'); // 免登录个人模式
    }
  });

  await step('成员列表：已登录可读且不含敏感字段（未登录 401）', async () => {
    const r = await api('/api/users/list');
    if (!COOKIE) { assert.deepStrictEqual(r.data.users, []); return; }
    assert.strictEqual(r.status, 200);
    assert.ok(r.data.users.some(u => u.username === SMOKE_USER), '成员列表应包含当前账号');
    for (const u of r.data.users) {
      assert.ok(!('salt' in u) && !('passHash' in u), '成员列表不能泄漏口令');
      assert.ok(u.displayName, '成员列表应带显示名（用于 @ 提示）');
    }
    const anon = await fetch(BASE + '/api/users/list');
    assert.strictEqual(anon.status, 401, '未登录不能读成员列表');
  });

  let key, hunkId;
  await step('加载差异（含 findings/comments 汇总）', async () => {
    const { data } = await api('/api/diff', { repo: FIX, base: 'main', target: 'feature' });
    key = data.key;
    hunkId = data.files[0].hunks[0].id;
    assert.ok(data.findings && data.comments);
  });

  let rootId;
  await step('评论：发布（@提及自动抽取）→ 回复线程 → resolve', async () => {
    const r1 = await api('/api/comments/add', { key, hunkId, body: '建议 @zhang 复核支付路径', type: 'suggestion' });
    assert.strictEqual(r1.data.ok, true);
    rootId = r1.data.comment.id;
    assert.deepStrictEqual(r1.data.comment.mentions, ['zhang']);
    assert.strictEqual(r1.data.comment.author, AUTHOR, '评论作者应为登录账号（免登录模式为 local）');
    const r2 = await api('/api/comments/add', { key, hunkId, body: '已修复，请复审', type: 'note', parentId: rootId });
    assert.strictEqual(r2.data.ok, true);
    assert.strictEqual(r2.data.comment.author, AUTHOR);
    const r3 = await api('/api/comments/act', { key, hunkId, commentId: rootId, action: 'resolve' });
    assert.strictEqual(r3.data.comment.status, 'resolved');
    assert.strictEqual(r3.data.comment.resolvedBy, AUTHOR, '处置人应为登录账号（免登录模式为 local）');
    const list = await api('/api/comments?key=' + key);
    assert.ok(list.data.summary.threads >= 1);
    assert.ok(list.data.summary.resolved >= 1);
    const t = list.data.threads[hunkId].find(x => x.root.id === rootId);
    assert.ok(t, '应能按根评论定位线程');
    assert.strictEqual(t.replies.length, 1);
    assert.strictEqual(t.resolved, true);
  });

  await step('规则库：保存开关 + 自定义规则 → 读取生效', async () => {
    const s = await api('/api/rules/save', {
      categories: [{ id: 'security', enabled: false }, { id: 'bug', enabled: true }],
      custom: [{ id: 'e2e1', name: 'E2E 规则', content: '必须使用 timeService.now()', enabled: true }]
    });
    assert.strictEqual(s.data.ok, true);
    const g = await api('/api/rules');
    assert.strictEqual(g.data.categories.find(c => c.id === 'security').enabled, false);
    assert.strictEqual(g.data.categories.find(c => c.id === 'concurrency').enabled, true);
    assert.ok(g.data.custom.some(r => r.id === 'e2e1'));
    await api('/api/rules/delete', { id: 'e2e1' });
    const g2 = await api('/api/rules');
    assert.ok(!g2.data.custom.some(r => r.id === 'e2e1'));
  });

  await step('设置：多模型 reviewModels 保存 + 掩码回传不破坏', async () => {
    const before = (await api('/api/settings')).data;
    // 并行估算只统计「配置完整（有 Key）」的模型；隔离实例没有主模型 Key，这里补上前提，否则 modelCount 只有 1
    const r = await api('/api/settings', {
      provider: before.provider, apiKey: before.apiKey || 'sk-e2e-main-123456', model: before.model || '', baseUrl: before.baseUrl || '',
      reviewModels: [{ id: 'rmE2E', name: 'e2e-model', provider: 'deepseek', model: 'deepseek-chat', apiKey: 'sk-test-123456', enabled: true }]
    });
    assert.strictEqual(r.data.ok, true);
    const after = (await api('/api/settings')).data;
    const m = after.reviewModels.find(x => x.id === 'rmE2E');
    assert.ok(m, '副模型应已保存');
    assert.ok(/\*{3,}/.test(m.apiKey), '副模型 Key 应回传掩码');
    // 并行估算：模型数参与计价
    const est = await api('/api/estimate', { repo: FIX, base: 'main', target: 'feature', kind: 'findings', mode: 'parallel' });
    assert.strictEqual(est.data.modelCount, 2);
    assert.ok(est.data.priceNote.includes('×2'));
    // 清理：删掉 e2e 副模型
    await api('/api/settings', {
      provider: after.provider, apiKey: after.apiKey || '', model: after.model || '', baseUrl: after.baseUrl || '',
      reviewModels: []
    });
    const final = (await api('/api/settings')).data;
    assert.strictEqual(final.reviewModels.length, 0);
  });

  await step('报告：归档 → 列表 → 查看含讨论纪要 → 删除', async () => {
    const a = await api('/api/report/archive', { key });
    assert.strictEqual(a.data.ok, true);
    const id = a.data.report.id;
    assert.ok(a.data.report.verdict);
    const list = await api('/api/reports');
    assert.ok(list.data.items.some(x => x.id === id));
    const fileRes = await getText('/api/report/file?id=' + id);
    assert.strictEqual(fileRes.status, 200);
    const html = fileRes.text;
    assert.ok(html.includes('讨论纪要'));
    assert.ok(html.includes('@zhang') || html.includes('复核支付路径'));
    const del = await api('/api/reports/delete', { id });
    assert.strictEqual(del.data.ok, true);
    const list2 = await api('/api/reports');
    assert.ok(!list2.data.items.some(x => x.id === id));
  });

  await step('MD 报告：讨论纪要章节', async () => {
    const res = await getText('/api/report?key=' + key + '&format=md');
    assert.strictEqual(res.status, 200);
    const md = res.text;
    assert.ok(md.includes('## 讨论纪要'));
    assert.ok(md.includes('已修复，请复审'));
  });

  await step('GitLab：未配置时状态明确、MR 接口可预期报错', async () => {
    const st = await api('/api/gitlab/status');
    assert.strictEqual(st.data.configured, false);
    const mrs = await api('/api/gitlab/mrs?projectId=1');
    assert.strictEqual(mrs.status, 502);
    assert.ok(/GitLab 未配置/.test(mrs.data.error));
  });

  // v2.6.26：流程图节点 → 代码抽屉（/api/code）。真实仓库里读文件 + 越权/越界防护。
  await step('代码片段：正常取行区间（含上下文与高亮区间）', async () => {
    const r = await api(`/api/code?key=${key}&path=a.js&start=2&end=2&ctx=1`);
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    assert.strictEqual(r.data.path, 'a.js');
    assert.strictEqual(r.data.start, 2);
    assert.strictEqual(r.data.end, 2);
    assert.strictEqual(r.data.total, 4);
    assert.strictEqual(r.data.from, 1, 'ctx=1 应带上上一行');
    assert.ok(r.data.lines.some(l => l.n === 2 && /typeof/.test(l.text)), '应返回目标行内容');
    // 目标行必须落在 [start,end] 里，前端据此上高亮
    const hit = r.data.lines.filter(l => l.n >= r.data.start && l.n <= r.data.end);
    assert.strictEqual(hit.length, 1);
  });

  await step('代码片段：只给文件名时按仓库清单兜底定位', async () => {
    const r = await api(`/api/code?key=${key}&path=no/such/dir/c.js&start=1&end=1&ctx=0`);
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    assert.strictEqual(r.data.path, 'c.js', '应兜底到仓库里同名文件');
    assert.strictEqual(r.data.requested, 'no/such/dir/c.js');
  });

  await step('代码片段：越权与越界都要挡住（key/路径/缺文件）', async () => {
    const badKey = await api('/api/code?key=zzzz&path=a.js&start=1&end=1');
    assert.strictEqual(badKey.status, 400);
    for (const p of ['../../etc/passwd', '/etc/passwd', 'a/../../b.js']) {
      const r = await api('/api/code?key=' + key + '&path=' + encodeURIComponent(p) + '&start=1&end=1');
      assert.strictEqual(r.status, 400, p + ' 应被拒');
    }
    const miss = await api(`/api/code?key=${key}&path=definitely-missing.js&start=1&end=1`);
    assert.strictEqual(miss.status, 404);
  });

  await step('代码全文：默认窗口 + 按区间补加载 + 边界标记', async () => {
    const w = await api(`/api/code?key=${key}&path=a.js&mode=full&start=2`);
    assert.strictEqual(w.status, 200, JSON.stringify(w.data));
    assert.strictEqual(w.data.mode, 'full');
    assert.strictEqual(w.data.from, 1, '小文件应从第 1 行开始');
    assert.strictEqual(w.data.to, 4);
    assert.strictEqual(w.data.hasBefore, false);
    assert.strictEqual(w.data.hasAfter, false);
    assert.strictEqual(w.data.lines.length, 4);

    const seg = await api(`/api/code?key=${key}&path=a.js&mode=full&from=2&to=3`);
    assert.strictEqual(seg.status, 200);
    assert.deepStrictEqual(seg.data.lines.map(l => l.n), [2, 3]);
    assert.strictEqual(seg.data.hasBefore, true, '上面还有 → 出现「加载上方」');
    assert.strictEqual(seg.data.hasAfter, true, '下面还有 → 出现「加载下方」');

    const clamp = await api(`/api/code?key=${key}&path=a.js&mode=full&from=3&to=99999`);
    assert.strictEqual(clamp.data.to, 4, 'to 要夹到文件末尾');
  });

  await step('代码搜索：只搜当前文件，函数声明行排前', async () => {
    const r = await api(`/api/code?key=${key}&path=a.js&mode=find&q=add`);
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    assert.strictEqual(r.data.mode, 'find');
    assert.ok(r.data.count >= 1);
    assert.strictEqual(r.data.matches[0].n, 1, '函数声明行应排第一');
    assert.strictEqual(r.data.matches[0].isFunc, true, '函数声明行要打标');
    const none = await api(`/api/code?key=${key}&path=a.js&mode=find&q=zzz-not-exist`);
    assert.strictEqual(none.data.count, 0);
    assert.deepStrictEqual(none.data.matches, []);
    const bad = await api(`/api/code?key=${key}&path=a.js&mode=find&q=`);
    assert.strictEqual(bad.status, 400);
  });

  await step('历史记录：含评论统计', async () => {
    const h = await api('/api/history');
    const it = h.data.items.find(x => x.key === key);
    assert.ok(it);
    assert.ok(it.comments && it.comments.threads >= 1);
  });

  // 清理本轮回灌的评论，恢复产物原状
  await step('清理：删除测试评论', async () => {
    const { data } = await api('/api/comments?key=' + key);
    for (const [hid, list] of Object.entries(data.comments)) {
      for (const c of list) {
        if (c.body.includes('复核支付路径') || c.body.includes('请复审')) {
          // 无删除接口（评论不可删是设计语义），改用 dismiss 保持产物干净
          await api('/api/comments/act', { key, hunkId: hid, commentId: c.id, action: 'dismiss' });
        }
      }
    }
  });

  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
