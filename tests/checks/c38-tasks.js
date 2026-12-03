// tests/checks/c38-tasks.js —— 「任务记录」（原「历史记录」）的进行中 / 排队 / 角色隔离 / 闸门数字
//
// 用户要求：历史记录改名「任务记录」，能看到哪些在跑、哪些在排队。
// 这里按**用户真会看到的四件事**逐条钉：
//   TASK-01 GET /api/history 一次拿全：items + active + gate（不新增接口，避免三块数据不同步）
//   TASK-02 两个任务并发、队列并发 1 时：第一个 running、第二个 queued 且 position=1
//   TASK-03 位置是真的「第几位」：第 3 个任务 position=2；取消前一个后自动前进
//   TASK-04 谁触发的：payload.jobOwner 记到用户名（不是空、不是恒为 local）
//   TASK-05 角色隔离：developer 只看自己触发的 active；admin 看全部；viewer 空
//   TASK-06 产物列表**不隔离**（developer 互看产物是既有协作行为，收紧会破坏 review）
//   TASK-07 取消排队任务后它从 active 里消失（不会留一条永远「排队中」的幽灵）
//   TASK-08 /api/version 带 gate 数字（inflight/max/waiting/peak），且不含任何 endpoint/key
//
// 为什么用**慢速假模型**：任务要「停在 running」才测得出排队位置。真实网关会 401，
// 我们要的是「慢」，不是「真」。
'use strict';
const http = require('http');
const { createRunner, startInstance, makeRepo, login, httpJsonAs, sleep } = require('../lib/harness');

const R = createRunner('c38 任务记录（进行中 / 排队 / 角色隔离）');
R.begin();
const PWD = 'qa-pass-123456';

// 轮询等条件成立（上限 timeout），返回「最后一次」的取值 —— 不是固定 sleep。
// 为什么必须这样等：要等的是**异步副作用**（队列把 job 拉起来、元数据落盘、取消生效）。
// 固定 sleep(700) 在机器满载时（别的用例在 rsync / 跑浏览器）会不够 —— TASK-02/03 曾经
// 因此假红（单跑必绿、满载偶红），这种红最坑人：看起来像产品坏了，实际是用例自己掐了秒表。
// 口径：**等到就立刻继续（正常情况 <200ms），最多等到 timeout**；超时也不抛异常，
// 把最后一次快照交给断言 —— 该红的地方照样红，只是不再取决于机器有多忙。
async function waitFor(poll, opts) {
  const o = opts || {};
  const timeout = Number(o.timeout) > 0 ? Number(o.timeout) : 4000;
  const interval = Number(o.interval) > 0 ? Number(o.interval) : 100;
  const until = Date.now() + timeout;
  let last = null;
  for (;;) {
    last = await poll();
    if (o.test ? o.test(last) : !!last) return last;
    if (Date.now() >= until) return last;
    await sleep(interval);
  }
}

// 慢速假模型：每次 /chat/completions 拖 5 秒，让任务稳稳停在 running。
// 为什么给到 5 秒（而不是够用就行的 2.5 秒）：整段断言期间任务必须**一直**在跑，
// 机器满载时 HTTP 往返会明显变慢，2.5 秒的余量会被吃掉；5 秒对用例耗时零成本
// （没有任何一处等它跑完，收尾直接取消）。
function startSlowModel(ms) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let raw = '';
      req.on('data', d => { raw += d; });
      req.on('end', () => {
        if (!/\/chat\/completions$/.test(String(req.url || ''))) { res.writeHead(404); return res.end('{}'); }
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ model: 'slow', choices: [{ message: { content: '### [HUNK_ID] 00000000\n**改动逻辑**：慢速假模型\n**为什么这样改**：测试\n**影响面**：无\n**风险点**：无' } }] }));
        }, ms || 2500);
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, base: 'http://127.0.0.1:' + srv.address().port + '/v1' }));
  });
}

(async () => {
  let inst = null, inst2 = null, fake = null;
  const repos = [];
  try {
    fake = await startSlowModel(5000);

    // =================== 实例 A：本地模式（auth off）+ 队列并发 1 ===================
    inst = await startInstance({ config: 'auth:\n  enabled: false\nqueue:\n  concurrency: 1' });
    const apiA = (m, p, b) => httpJsonAs(inst.port, m, p, b);
    let r = await apiA('POST', '/api/settings', {
      provider: 'custom', baseUrl: fake.base, apiKey: 'sk-task-000', model: 'slow-model',
      agentEnabled: false, reviewAgents: [], reviewModels: [], genSkipNonCode: false, genSkipDirs: ''
    });
    await R.checkAsync('TASK-00 前置：主模型指向慢速假端点', r.status === 200 && r.json && r.json.ok,
      JSON.stringify(r.json).slice(0, 160));

    // 三个独立比对（各 1 文件 1 处改动），这样能凑出 running + 两条 queued
    const jobs = [];
    for (let i = 0; i < 3; i++) {
      const repo = makeRepo({ ['src/a' + i + '.js']: 'const v = 1;\n' },
        { change: { files: { ['src/a' + i + '.js']: 'const v = ' + (100 + i) + ';\n' } } });
      repos.push(repo);
      const d = await apiA('POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature' });
      const key = (d.json || {}).key || '';
      const g = await apiA('POST', '/api/generate', {
        repo: repo.dir, base: 'main', target: 'feature', key, useKb: false, confirmCost: true
      });
      jobs.push({ key, status: g.status, jobId: (g.json || {}).jobId || '', json: g.json });
    }
    await R.checkAsync('TASK-00 前置：3 个生成任务都被接受（队列并发 1 → 1 跑 2 等）',
      jobs.every(j => j.status === 200 && j.jobId), JSON.stringify(jobs.map(j => [j.status, j.jobId])).slice(0, 200));

    // 等到队列把第一个拉起来、把后两个排进 waiting（最多等 4s，等到就继续）
    const shapeOf = (act) => ({
      running: act.filter(a => a.status === 'running').length,
      queued: act.filter(a => a.status === 'queued').length
    });
    const snapA = await waitFor(async () => {
      const r = await apiA('GET', '/api/history');
      const H0 = r.json || {};
      return { r, H: H0, act: H0.active || [] };
    }, {
      timeout: 4000,
      test: (v) => { const n = shapeOf(v.act); return n.running === 1 && n.queued === 2; }
    });
    const h = snapA.r;
    const H = snapA.H;
    await R.checkAsync('TASK-01 /api/history 一次拿全：items + active + gate 都在同一份响应里',
      h.status === 200 && Array.isArray(H.items) && Array.isArray(H.active) && !!H.gate,
      JSON.stringify({ keys: Object.keys(H), active: (H.active || []).length }));

    const act = H.active || [];
    const running = act.filter(a => a.status === 'running');
    const queued = act.filter(a => a.status === 'queued');
    await R.checkAsync('TASK-02 进行中能看到 1 个 running', running.length === 1,
      JSON.stringify(act.map(a => [a.status, a.position])));
    await R.checkAsync('TASK-02 队列并发 1 → 另外两个是 queued', queued.length === 2,
      JSON.stringify(act.map(a => [a.status, a.position])));
    await R.checkAsync('TASK-03 排队位置是真的第几位（1 和 2，不是恒为 0/1）',
      queued.map(q => q.position).sort((a, b) => a - b).join(',') === '1,2',
      JSON.stringify(queued.map(q => q.position)));
    await R.checkAsync('TASK-04 触发人被记下来（本地模式 = local，不是空字符串）',
      act.length === 3 && act.every(a => a.by === 'local'), JSON.stringify(act.map(a => a.by)));
    await R.checkAsync('TASK-01 active 项带汇报字段：label/type/repo/base/target/createdAt/progress',
      act.length === 3 && act.every(a => a.label && a.type && a.base && a.target && a.createdAt && Array.isArray(a.progress)),
      JSON.stringify(act[0] || {}).slice(0, 220));
    await R.checkAsync('TASK-01 gate 数字形状正确（llm: inflight/max/waiting/peak）',
      !!(H.gate && H.gate.llm) && ['inflight', 'max', 'waiting', 'peak'].every(k => typeof H.gate.llm[k] === 'number'),
      JSON.stringify(H.gate));
    await R.checkAsync('TASK-01 gate.llm.max = 8（config.yaml 默认值真的生效了）',
      !!(H.gate && H.gate.llm) && H.gate.llm.max === 8, JSON.stringify(H.gate && H.gate.llm));

    // ---- TASK-07：取消排队中的那条 → 它从 active 消失，位置自动前进 ----
    const firstQueued = queued.slice().sort((a, b) => a.position - b.position)[0];
    if (firstQueued) {
      const c = await apiA('POST', '/api/job/cancel', { id: firstQueued.jobId });
      await R.checkAsync('TASK-07 排队中的任务可以被取消', c.status === 200, JSON.stringify(c.json).slice(0, 120));
      // 等取消真的生效（从队列里摘掉 + 后面那条位置前移）
      const snapB = await waitFor(async () => {
        const r2 = await apiA('GET', '/api/history');
        const a2 = (r2.json || {}).active || [];
        return a2;
      }, {
        timeout: 4000,
        test: (a2) => {
          if (a2.some(a => a.jobId === firstQueued.jobId)) return false;
          const q = a2.filter(a => a.status === 'queued');
          return q.length === 1 && q[0].position === 1;
        }
      });
      const act2 = snapB || [];
      await R.checkAsync('TASK-07 取消后它不再出现在 active（不留「排队中」幽灵）',
        !act2.some(a => a.jobId === firstQueued.jobId), JSON.stringify(act2.map(a => [a.status, a.position])));
      const q2 = act2.filter(a => a.status === 'queued');
      await R.checkAsync('TASK-03 前面的任务走了，剩下的排队位置自动前进（变成第 1 位）',
        q2.length === 1 && q2[0].position === 1, JSON.stringify(q2.map(a => a.position)));
    }

    // ---- TASK-08：/api/version 里的 gate 只有数字，不含 endpoint / key ----
    const ver = await apiA('GET', '/api/version');
    const vj = ver.json || {};
    await R.checkAsync('TASK-08 /api/version 带 gate 数字（含 peak）',
      !!(vj.gate && vj.gate.llm) && typeof vj.gate.llm.peak === 'number', JSON.stringify(vj.gate));
    await R.checkAsync('TASK-08 gate 里**不含** endpoint / key / token 等任何敏感字段',
      !/apiKey|endpoint|token|bearer|sk-|127\.0\.0\.1|https?:/i.test(JSON.stringify(vj.gate || {})),
      JSON.stringify(vj.gate));

    // =================== 实例 B：团队模式（auth on）—— 角色隔离 ===================
    // 团队模式：startInstance 默认会种一个 owner（argus_qa），这里直接用它当 owner。
    // 不要再 register：站点已有账号后自助注册默认关闭（register 会 400「注册已关闭」）。
    inst2 = await startInstance({ config: 'auth:\n  enabled: true' });
    const apiB = (m, p, b, ck) => httpJsonAs(inst2.port, m, p, b, ck);
    const ckOwner = await login(inst2.port, 'argus_qa', PWD);
    await R.checkAsync('TASK-05 前置：owner 会话可用', !!ckOwner, ckOwner ? 'ok' : '登录失败');
    for (const [u, role] of [['task_dev', 'developer'], ['task_viewer', 'viewer']]) {
      const cr = await apiB('POST', '/api/users/create', { username: u, password: PWD, role, displayName: u }, ckOwner);
      await R.checkAsync('TASK-05 前置：创建 ' + role + ' 账号', cr.status === 200, JSON.stringify(cr.json).slice(0, 120));
    }
    const ckDev = await login(inst2.port, 'task_dev', PWD);
    const ckViewer = await login(inst2.port, 'task_viewer', PWD);
    await apiB('POST', '/api/settings', {
      provider: 'custom', baseUrl: fake.base, apiKey: 'sk-task-111', model: 'slow-model',
      agentEnabled: false, reviewAgents: [], reviewModels: [], genSkipNonCode: false, genSkipDirs: ''
    }, ckOwner);

    const repoB = makeRepo({ 'src/b.js': 'const b = 1;\n' }, { change: { files: { 'src/b.js': 'const b = 2;\n' } } });
    repos.push(repoB);
    const dB = await apiB('POST', '/api/diff', { repo: repoB.dir, base: 'main', target: 'feature' }, ckDev);
    const keyB = (dB.json || {}).key || '';
    const gDev = await apiB('POST', '/api/generate', {
      repo: repoB.dir, base: 'main', target: 'feature', key: keyB, useKb: false, confirmCost: true
    }, ckDev);
    await R.checkAsync('TASK-05 前置：developer 能触发任务', gDev.status === 200 && (gDev.json || {}).jobId,
      JSON.stringify(gDev.json).slice(0, 160));

    const repoC = makeRepo({ 'src/c.js': 'const c = 1;\n' }, { change: { files: { 'src/c.js': 'const c = 3;\n' } } });
    repos.push(repoC);
    const dC = await apiB('POST', '/api/diff', { repo: repoC.dir, base: 'main', target: 'feature' }, ckOwner);
    const keyC = (dC.json || {}).key || '';
    const gOwn = await apiB('POST', '/api/generate', {
      repo: repoC.dir, base: 'main', target: 'feature', key: keyC, useKb: false, confirmCost: true
    }, ckOwner);
    await R.checkAsync('TASK-05 前置：owner 也能触发任务（默认队列并发 2，两条会同时在跑）',
      gOwn.status === 200 && (gOwn.json || {}).jobId, JSON.stringify(gOwn.json).slice(0, 160));

    // 等两条任务都落到 active（并发 2 → 两条都该在跑；最多等 4s）
    await waitFor(async () => {
      const r2 = await apiB('GET', '/api/history', null, ckOwner);
      return ((r2.json || {}).active || []);
    }, { timeout: 4000, test: (a) => a.length === 2 });
    const hDev = (await apiB('GET', '/api/history', null, ckDev)).json || {};
    const hOwn = (await apiB('GET', '/api/history', null, ckOwner)).json || {};
    const hView = (await apiB('GET', '/api/history', null, ckViewer)).json || {};

    await R.checkAsync('TASK-04 团队模式下 active 项带真实用户名（不是恒为 local）',
      ((hOwn.active || []).some(a => a.by === 'task_dev') && (hOwn.active || []).some(a => a.by === 'argus_qa')),
      JSON.stringify((hOwn.active || []).map(a => [a.by, a.status])));
    await R.checkAsync('TASK-05 developer 只看自己触发的（看不到 owner 的那条）',
      (hDev.active || []).length >= 1 && (hDev.active || []).every(a => a.by === 'task_dev'),
      JSON.stringify((hDev.active || []).map(a => a.by)));
    await R.checkAsync('TASK-05 owner/admin 看全部（两条都在）',
      (hOwn.active || []).length === 2, JSON.stringify((hOwn.active || []).map(a => a.by)));
    await R.checkAsync('TASK-05 viewer 的 active 为空（他没有任务，也不该看到别人在跑什么）',
      Array.isArray(hView.active) && hView.active.length === 0, JSON.stringify(hView.active));
    await R.checkAsync('TASK-06 产物列表对 developer **不隔离**（互看产物是既有协作行为）',
      Array.isArray(hDev.items) && Array.isArray(hView.items) && hDev.items.length === hView.items.length,
      JSON.stringify({ dev: (hDev.items || []).length, viewer: (hView.items || []).length }));

    // 收尾：把还在跑/排队的任务停掉，别让实例退出时留着一堆慢请求
    for (const a of (hOwn.active || [])) await apiB('POST', '/api/job/cancel', { id: a.jobId }, ckOwner);
  } catch (e) {
    await R.checkAsync('c38 未抛异常', false, String((e && e.stack) || e).slice(0, 400));
  } finally {
    try { for (const rp of repos) rp.rm(); } catch (e) { /* silent-ok: 临时仓库清理失败不影响结论 */ }
    try { if (inst) inst.stop(); } catch (e) { /* silent-ok */ }
    try { if (inst2) inst2.stop(); } catch (e) { /* silent-ok */ }
    try { if (fake && fake.srv) fake.srv.close(); } catch (e) { /* silent-ok */ }
  }

  const fail = R.done();
  process.exit(fail ? 1 : 0);
})();
