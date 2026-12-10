// tests/checks/c44-webhook-empty-pool.js —— 没配评审组合时 webhook 不许 502（WH-06）
//
// 用户真报障（2026-12-04，内网 GitLab）：
//   点 Webhook 的 Test → Merge request events，返回 HTTP 502
//   {"error":"anyActive is not defined"}
//   而 Push Events 返回 200 正常。
//
// 根因（实测，不是推测）：
//   app/src/http/api.js 的 webhook 分支有两套入队路径：
//     if (poolEmpty) { queue.enqueue('findings', ...) }        ← 分支 A（没配模型/组合的兜底）
//     else { let anyActive = false; ... }                      ← 声明在 else 里
//   后面 `if (failures.length && !jobs.length && !anyActive)` 在分支外使用 →
//   走分支 A 就 ReferenceError。而分支 A 的注释原话是
//   「不让『没配组合』演变成『webhook 完全不工作』」—— 兜底路径自己崩了。
//
// 这一层要守住的是**用户视角**：没配组合也得能跑，而且不能把错的说成对的。
'use strict';
const fs = require('fs');
const http = require('http');
const path = require('path');
const H = require('../lib/harness');
const { ROOT } = H;
const R = H.createRunner('Webhook 空工具池（WH-06 没配组合也必须能跑）');

const SEC = 'c44-secret-0001';

// 一个最小的 MR 事件（object_kind / project / object_attributes 是 verifyWebhook 要的字段）
function mrEvent(commit) {
  return {
    object_kind: 'merge_request',
    project: { id: 4242, path_with_namespace: 'demo/empty-pool' },
    object_attributes: {
      iid: 7, action: 'open', title: '空工具池也评审',
      last_commit: { id: commit }, source_branch: 'feature', target_branch: 'main'
    }
  };
}

// 假 GitLab：只实现 webhook 拉 diff 需要的两个接口。
// 为什么必须有它：用户报的 bug 只在「拉 diff 成功之后」才走到入队判定；
// 拿不可达地址测，会先死在 fetch failed，测不到 anyActive。
function startFakeGitlab() {
  const MR = {
    id: 9001, iid: 7, project_id: 4242, title: '空工具池也评审', state: 'opened',
    author: { username: 'demo' }, source_branch: 'feature', target_branch: 'main',
    sha: 'c44a1b2c3d', web_url: 'http://fake/demo/empty-pool/-/merge_requests/7',
    references: { full: 'demo/empty-pool!7' }, description: '',
    changes: [{
      old_path: 'src/app.js', new_path: 'src/app.js', new_file: false, deleted_file: false,
      diff: '@@ -1,3 +1,4 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;\n const d = 5;\n'
    }]
  };
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      const u = req.url || '';
      res.setHeader('Content-Type', 'application/json');
      if (/\/merge_requests\/\d+\/changes$/.test(u)) return res.end(JSON.stringify(MR));
      if (/\/merge_requests\/\d+$/.test(u)) return res.end(JSON.stringify(MR));
      if (/\/api\/v4\/projects\/\d+$/.test(u)) return res.end(JSON.stringify({ id: 4242, path_with_namespace: 'demo/empty-pool', http_url_to_repo: 'http://fake/demo/empty-pool.git', ssh_url_to_repo: 'git@fake:demo/empty-pool.git' }));
      if (/\/notes/.test(u)) return res.end('{}'); // 刻意省略评论 ID，覆盖待发布时的事件重投
      res.statusCode = 404;
      res.end('{}');
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

(async () => {
  R.begin();
  const fake = await startFakeGitlab();
  // 关键配置：不给任何模型条目 / agent 条目 / 组合 → poolEmpty 必然为 true
  // （这就是用户那台机器上的真实状态：preset: default 但组合不存在）
  const inst = await H.startInstance({
    register: false,
    config: 'auth:\n  enabled: false\ngitlab:\n  baseUrl: http://127.0.0.1:' + fake.port + '\n  token: x\n  webhookSecret: ' + SEC + '\n  autoReview:\n    explain: true\n    mode: single'
  });
  try {
    const post = (q, body) => H.httpJson(inst.port, 'POST', '/api/webhook/gitlab' + q, body);

    // ---------- P1/P2：不许 502，不许把程序错误当响应 ----------
    const r1 = await post('?token=' + SEC, mrEvent('c44a1b2c3d'));
    const body1 = JSON.stringify((r1 && r1.json) || {});
    await R.checkAsync('P1 没配评审组合时，MR 事件不返回 5xx（用户点 Test 不该看到服务器错误）',
      r1.status < 500, '实测 HTTP ' + r1.status + '：' + body1.slice(0, 200));
    await R.checkAsync('P2 响应里不出现「is not defined」这类程序错误',
      !/is not defined|ReferenceError/.test(body1), body1.slice(0, 200));

    // P3：兜底路径必须真的干活（不是静默 200 什么都不做）
    //   没配组合时应该走 findings 的最朴素入队，或用别的方式明确说明「为什么没跑」。
    //   判据：要么响应里有 findings 任务，要么有明确的说明文字（notes / error 都行），
    //   但不许是「200 + 空对象」这种假装成功。
    const hasFindings = /findings/.test(body1);
    const hasExplain = /notes|error|ignored|empty|deduplicated|config/.test(body1);
    await R.checkAsync('P3 没配组合时要么真的入队检查，要么明确说明原因（不能静默成功）',
      hasFindings || hasExplain, body1.slice(0, 240));

    // P6：同一事件重复投递仍然幂等（第二次不许再跑一遍）
    const r2 = await post('?token=' + SEC, mrEvent('c44a1b2c3d'));
    const body2 = JSON.stringify((r2 && r2.json) || {});
    const jobs = await H.httpJson(inst.port, 'GET', '/api/jobs?key=' + encodeURIComponent(r1.json?.key || ''));
    const reviews = (jobs.json?.jobs || []).filter(job => job.type === 'findings');
    await R.checkAsync('P6 同一事件重复投递仍然幂等（第二次不会重复评审）',
      r2.status === 200 && r2.json?.ok === true && r2.json.deduplicated === true &&
        reviews.length === 1 && reviews[0].id === r1.json?.jobId,
      '实测 HTTP ' + r2.status + '：' + body2.slice(0, 200) + '；检查任务 ' + reviews.map(job => job.id).join(','));

    // ---------- 静态守卫：anyActive 必须在两个分支之外声明 ----------
    // 这条不是为了「测实现」，是因为这个 bug 的形态就是「变量作用域」，运行时只在
    // 特定配置下才触发（用户那台就是），静态守卫能让它在任何配置下都不可能再出现。
    const src = fs.readFileSync(path.join(ROOT, 'app/src/http/api.js'), 'utf8');
    const iDecl = src.indexOf('const failures = [];');
    const iPool = src.indexOf('const poolEmpty = ');
    const iUse = src.indexOf('if (failures.length && !jobs.length)');
    await R.checkAsync('WH-06 入队失败清单声明在两个入队分支之前（poolEmpty 之前），不是藏在 else 里',
      iDecl > 0 && iPool > 0 && iDecl < iPool,
      '声明位置 ' + iDecl + ' / poolEmpty 位置 ' + iPool);
    await R.checkAsync('WH-06 两个分支共用入队失败判定，零任务拒绝入队',
      iUse > iDecl, '使用位置 ' + iUse + ' / 声明位置 ' + iDecl);

    // ---------- P7~P9：配了工具池但 clone 必失败（用户真实命中路径） ----------
    // 用户那台机器：模型条目存在（poolEmpty=false）→ 走 else 分支
    // → triggerFindings 里 resolveMrRepo 用 HTTP 地址 clone，需要账密 → 失败 → 往 failures push
    // → 块外访问 anyActive → ReferenceError → 502。
    // 这里用「假 GitLab 给一个不可克隆的仓库地址」精确复现。
    {
      const inst2 = await H.startInstance({
        register: false,
        config: 'auth:\n  enabled: false\ngitlab:\n  baseUrl: http://127.0.0.1:' + fake.port + '\n  token: x\n  webhookSecret: ' + SEC + '\n  autoReview:\n    explain: true\n    mode: single'
      });
      try {
        // 配一个模型条目 → poolEmpty 为 false（走 else 分支）。
        // 直接写 settings.json（与 c19/c34 同一做法），不经 /api/settings 的字段白名单。
        const sp = path.join(inst2.dir, 'data', 'settings.json');
        let st = {};
        try { st = JSON.parse(fs.readFileSync(sp, 'utf8')); } catch (e) { st = {}; }
        st.reviewModels = [{ id: 'm_c44001', name: 't', provider: 'openai', model: 'x', baseUrl: 'http://127.0.0.1:1', apiKey: 'k', enabled: true }];
        fs.mkdirSync(path.dirname(sp), { recursive: true });
        fs.writeFileSync(sp, JSON.stringify(st, null, 1), 'utf8');
        const rr = await H.httpJson(inst2.port, 'POST', '/api/webhook/gitlab?token=' + SEC, mrEvent('c44p7p8p9'));
        const bb = JSON.stringify((rr && rr.json) || {});
        await R.checkAsync('P7 配了工具池、clone 失败时：不返回 5xx（用户点 Test 不该看到服务器错误）',
          rr.status < 500, '实测 HTTP ' + rr.status + '：' + bb.slice(0, 240));
        await R.checkAsync('P8 clone 失败时响应里不出现「anyActive is not defined」',
          !/anyActive is not defined/.test(bb), bb.slice(0, 240));
        await R.checkAsync('P9 clone 失败要如实说明原因（不是静默成功）',
          /error|fail|评审任务没能入队|clone|克隆/i.test(bb), bb.slice(0, 240));
      } finally { inst2.stop(); }
    }

    // ---------- P4/P5：配了工具池时行为不变（不能为修兜底弄坏主路径） ----------
    // 主路径的行为由 c41 / c35 / c42 覆盖（那些用例都带真实工具池），这里只做守卫：
    // 确认 poolEmpty 分支没有把 else 分支整个吃掉（语法层面 else 仍在）。
    await R.checkAsync('P4 有工具池时仍走 else 分支（不能为了修兜底把主路径删了）',
      /else\s*\{[\s\S]{0,400}const take = /.test(src) || /const take = \(type, r\)/.test(src),
      '找不到 take() 主路径');
  } catch (e) {
    await R.checkAsync('用例未抛异常', false, (e && e.message) || String(e));
  } finally {
    inst.stop();
    try { fake.srv.close(); } catch (e) { /* 关闭失败不影响结论 */ }
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
