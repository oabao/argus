// tests/checks/c63-mr-instance-payload.js —— 多实例下的 MR 请求必须带上 instanceId
//
// 用户报障（v2.34.1）：
//   评审栏明明显示「实例：poc.srcplatform.com/」，点「生成 AI 说明」却弹
//   「当前有多套 GitLab 接入，请先选择要操作哪一个实例。」—— 生成按钮点不动。
//
// 根因：前端 `mrPayload()` 只往请求体里塞了 {projectId, iid}，漏了 instanceId。
// 服务端的实例解析「绝不猜归属」（gateway.resolveForRequest）：
//   显式给了 id → 必须存在（404）
//   没给        → 0 个启用实例 502 / **恰好 1 个用它** / ≥2 个 400 INSTANCE_REQUIRED
// 单实例部署靠「恰好 1 个 → 用它」的兜底蒙过去了，所以此前所有用例（都是单实例）全绿。
//
// 本用例的形态前提（缺一不可，否则复现不出这个 bug）：
//   ① 一个隔离实例里配 **2 个 GitLab 实例**（两个假 GitLab，不同端口/令牌/差异内容）
//   ② 两个假 GitLab 返回**文件数不同**的 diff → 能凭 fileCount 反推「到底路由到了哪一个」
//      （这样不光测「不报错」，还测「不串台」）
//   ③ 用例里真的调 `/api/gitlab/import` 造出 store.mr，再从 `/api/gitlab/open` 取回前端看到的 mr，
//      用**真实后端载荷**喂给从 app.js 源码抠出来的 `mrPayload()` —— 而不是手搓一个假 mr。
//
// 反向验证：把 `mrPayload()` 按修复前的样子（只返回 projectId/iid）在内存里还原一份，
// 断言同一组判据在还原版上**必然不成立**（第 7 组）。判据没有「牙」的话这条用例自己会红。
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const H = require('../lib/harness');
const { createRunner, startInstance, httpJsonAs, login } = H;

const R = createRunner('多实例 MR：mrPayload 必须带 instanceId（「明明知道实例却说没选」回归）');

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// 假 GitLab：fileCount 决定它返回几个文件的 diff（两个实例的差异内容必须可区分）
// ---------------------------------------------------------------------------
function startFakeGitlab(tag, fileCount) {
  const n = Math.max(1, Number(fileCount) || 1);
  const changes = [];
  for (let i = 0; i < n; i++) {
    changes.push({
      old_path: `src/f${i}.js`, new_path: `src/f${i}.js`, new_file: false, deleted_file: false,
      diff: `@@ -1,3 +1,4 @@\n const a${i} = 1;\n-const b${i} = 2;\n+const b${i} = 3;\n+const c${i} = 4;\n const d${i} = 5;\n`
    });
  }
  const mr = {
    id: 9001, iid: 3, project_id: 7, title: `多实例 demo ${tag}`, state: 'opened',
    author: { username: 'demo' }, source_branch: 'feature', target_branch: 'main',
    sha: 'sha-' + tag, web_url: `http://fake-${tag}/demo/x/-/merge_requests/3`,
    references: { full: 'demo/x!3' }, description: '', changes
  };
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      const u = req.url || '';
      res.setHeader('Content-Type', 'application/json');
      if (/\/api\/v4\/user$/.test(u)) return res.end(JSON.stringify({ username: 'bot-' + tag, name: 'Bot ' + tag }));
      if (/\/api\/v4\/version$/.test(u)) return res.end(JSON.stringify({ version: '16.0.0' }));
      if (/\/merge_requests\/\d+\/changes$/.test(u)) return res.end(JSON.stringify(mr));
      if (/\/merge_requests\/\d+$/.test(u)) return res.end(JSON.stringify(mr));
      if (/\/api\/v4\/projects\/\d+$/.test(u)) {
        return res.end(JSON.stringify({
          id: 7, path_with_namespace: 'demo/x', default_branch: 'main',
          http_url_to_repo: `http://fake-${tag}/demo/x.git`,
          ssh_url_to_repo: `git@fake-${tag}:demo/x.git`
        }));
      }
      res.statusCode = 404;
      res.end('{}');
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, tag, fileCount: n }));
  });
}

// ---------------------------------------------------------------------------
// 从 app.js 源码里抠出 mrPayload()（按花括号配对，改缩进/加注释都不会切坏）
// ---------------------------------------------------------------------------
function extractFn(src, name) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) return null;
  const open = src.indexOf('{', start);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  return null;
}

/** 把 mrPayload 源码变回「修复前」的样子：删掉补 instanceId 的三行。 */
function revertFix(fnSrc) {
  return fnSrc.split('\n')
    .filter(line => !/out\.instanceId\s*=/.test(line))
    .filter(line => !/const\s+instId\s*=/.test(line))
    .filter(line => !/if\s*\(\s*instId\s*\)/.test(line))
    .join('\n');
}

/**
 * 用给定源码构造一个 `(state) => mrPayload()` 的可调用体。
 * `new Function('state', <函数声明> + 'return mrPayload();')` 会给 mrPayload 造出
 * 它真正依赖的那个 `state` 形参 —— 所以抠出来的函数看到的就是我们传进去的 state。
 */
function makeMrPayload(fnSrc) {
  // eslint-disable-next-line no-new-func
  const factory = new Function('state', fnSrc + '\nreturn mrPayload();');
  return (state) => factory(state);
}

(async () => {
  R.begin();
  let inst = null;
  let A = null;
  const fakeA = await startFakeGitlab('a', 1);   // 实例 A：1 个文件
  const fakeB = await startFakeGitlab('b', 2);   // 实例 B：2 个文件
  try {
    // config.yaml 里没有 gitlab 段 → 0 实例启动，随后用面板接口加两个
    inst = await startInstance({});
    const P = inst.port;
    const ck = await login(P, 'argus_qa', 'qa-pass-123456');
    const api = (m, p, b) => httpJsonAs(P, m, p, b, ck);

    const srcPath = path.join(H.APP, 'public', 'app.js');
    const appSrc = fs.readFileSync(srcPath, 'utf8');
    const fnSrc = extractFn(appSrc, 'mrPayload');

    // ================= 0. 源码前提 =================
    await R.checkAsync('0.1 能从 app.js 里抠出 mrPayload()（用例没有对着不存在的函数断言）',
      !!fnSrc && fnSrc.length > 40, fnSrc ? `len=${fnSrc.length}` : '未找到 function mrPayload(');

    const hasInstLine = /out\.instanceId\s*=/.test(fnSrc || '');
    await R.checkAsync('0.2 mrPayload() 里有一句「只在有值时才补 instanceId」',
      hasInstLine, (fnSrc || '').slice(0, 600));

    // C 项守卫：除 mrPayload() 内部，不许再手写 {projectId, iid} 的 mr 字面量
    // （手写的地方一定会漏 instanceId —— 也就是这个 bug 的复发入口）
    const handWritten = (appSrc.match(/mr\s*:\s*\{\s*projectId/g) || []).length;
    await R.checkAsync('0.3 前端没有第二处手写 mr 字面量（所有 mr 都出自 mrPayload）',
      handWritten === 0, `手写 ${handWritten} 处："mr: {projectId"`);
    const callSites = (appSrc.match(/mrPayload\(\)/g) || []).length;
    await R.checkAsync('0.3b mrPayload() 被生成/检查/估算/旅程共用（≥5 个调用点）',
      callSites >= 5, `调用点 ${callSites} 个`);

    const payload = makeMrPayload(fnSrc);

    // ================= 1. 单实例兜底：说明「为什么以前测不出来」 =================
    {
      const r = await api('POST', '/api/gitlab/instances/save', {
        name: '公司 GitLab', baseUrl: 'http://127.0.0.1:' + fakeA.port, token: 'tk-a-0001'
      });
      const A0 = (r.json || {}).instance || {};
      A = A0;
      await R.checkAsync('1.1 只配 1 个实例时，缺 instanceId 的 mr 估算**照常成功**（修复前全绿的原因）',
        r.status === 200 && /^gli_[0-9a-f]{8}$/.test(A0.id || ''),
        `status=${r.status} id=${A0.id}`);
      const est = await api('POST', '/api/estimate', {
        mr: { projectId: 7, iid: 3 }, kind: 'explain', useKb: false
      });
      await R.checkAsync('1.2 单实例 + 无 instanceId → 200（gateway「恰好 1 个 → 用它」的兜底）',
        est.status === 200, `status=${est.status} body=${JSON.stringify(est.json || {}).slice(0, 160)}`);
    }

    // ================= 2. 加第二个实例 → 进入「多实例」形态 =================
    let B = null;
    {
      const r = await api('POST', '/api/gitlab/instances/save', {
        name: '客户现场', baseUrl: 'http://127.0.0.1:' + fakeB.port, token: 'tk-b-0002'
      });
      B = (r.json || {}).instance || {};
      await R.checkAsync('2.1 已配 2 个 GitLab 实例（用例形态：多实例）',
        r.status === 200 && /^gli_[0-9a-f]{8}$/.test(B.id || '') && B.id !== A.id,
        `status=${r.status} A=${A.id} B=${B.id}`);
    }

    // ================= 3. 复现修复前的 400 =================
    {
      const est = await api('POST', '/api/estimate', {
        mr: { projectId: 7, iid: 3 }, kind: 'explain', useKb: false
      });
      const j = est.json || {};
      await R.checkAsync('3.1 【复现】多实例 + 缺 instanceId → 400 INSTANCE_REQUIRED（用户截图里那句话）',
        est.status === 400 && j.code === 'INSTANCE_REQUIRED' && /实例/.test(j.error || ''),
        `status=${est.status} code=${j.code} error=${String(j.error || '').slice(0, 80)}`);
      await R.checkAsync('3.2 400 体里列出两个实例名（前端据此让用户选，不是干说一句）',
        Array.isArray(j.instances) && j.instances.length === 2 &&
        j.instances.some(x => x.id === A.id) && j.instances.some(x => x.id === B.id),
        JSON.stringify(j.instances || []).slice(0, 200));
    }

    // ================= 4. 带 instanceId → 200，且路由到对的那个实例 =================
    {
      const ea = await api('POST', '/api/estimate', {
        mr: { projectId: 7, iid: 3, instanceId: A.id }, kind: 'explain', useKb: false
      });
      await R.checkAsync('4.1 【修复后】多实例 + 带 instanceId=A → 200（不再是 400）',
        ea.status === 200 && (ea.json || {}).fileCount === fakeA.fileCount,
        `status=${ea.status} fileCount=${(ea.json || {}).fileCount} 期望 ${fakeA.fileCount}`);

      const eb = await api('POST', '/api/estimate', {
        mr: { projectId: 7, iid: 3, instanceId: B.id }, kind: 'explain', useKb: false
      });
      await R.checkAsync('4.2 同一个 projectId=7&iid=3 换成 instanceId=B → 200 且 fileCount 是 B 的',
        eb.status === 200 && (eb.json || {}).fileCount === fakeB.fileCount,
        `status=${eb.status} fileCount=${(eb.json || {}).fileCount} 期望 ${fakeB.fileCount}`);

      await R.checkAsync('4.3 两个实例的估算结果**不同**（证明没有静默串台到同一个实例）',
        (ea.json || {}).fileCount !== (eb.json || {}).fileCount,
        `A=${(ea.json || {}).fileCount} B=${(eb.json || {}).fileCount}`);
    }

    // ================= 5. 显式给一个不存在的实例 → 404，绝不回落 =================
    {
      const bad = await api('POST', '/api/estimate', {
        mr: { projectId: 7, iid: 3, instanceId: 'gli_deadbeef' }, kind: 'explain', useKb: false
      });
      await R.checkAsync('5.1 instanceId 指向不存在的实例 → 404 INSTANCE_NOT_FOUND（不回落第一个实例）',
        bad.status === 404 && (bad.json || {}).code === 'INSTANCE_NOT_FOUND',
        `status=${bad.status} body=${JSON.stringify(bad.json || {}).slice(0, 160)}`);
    }

    // ================= 6. 端到端：import → open → mrPayload → estimate =================
    // 这一段是整个 bug 的完整链路：前端 state.mr 来自 /api/gitlab/open，然后交给 mrPayload()
    let mrFromOpen = null;
    {
      const imp = await api('POST', '/api/gitlab/import', { projectId: 7, iid: 3, instanceId: A.id });
      const impJ = imp.json || {};
      await R.checkAsync('6.1 导入 MR（带 instanceId=A）→ 产物里 store.mr.instanceId 就是 A',
        imp.status === 200 && (impJ.mr || {}).instanceId === A.id && !!impJ.key,
        `status=${imp.status} mr.instanceId=${(impJ.mr || {}).instanceId} key=${impJ.key}`);

      const open = await api('POST', '/api/gitlab/open', { key: impJ.key });
      mrFromOpen = (open.json || {}).mr || null;
      await R.checkAsync('6.2 /api/gitlab/open 回给前端的 mr 带 instanceId（= 工具条那行「实例：…」的数据源）',
        open.status === 200 && !!mrFromOpen && mrFromOpen.instanceId === A.id,
        `status=${open.status} mr.instanceId=${mrFromOpen && mrFromOpen.instanceId}`);

      // 前端真实行为：state.mr = 上面的 mr → doGenerate/refreshEstimate 调 mrPayload()
      const p = payload({ mr: mrFromOpen });
      await R.checkAsync('6.3 【核心】mrPayload(真实 state.mr) 的结果里含 instanceId（前端把手里的实例交出去了）',
        !!p && p.instanceId === A.id && String(p.instanceId) === String(p.instanceId).trim(),
        JSON.stringify(p));

      const est = await api('POST', '/api/estimate', Object.assign(
        { kind: 'explain', useKb: false }, { mr: p }));
      await R.checkAsync('6.4 【端到端】把这个 payload 发给 /api/estimate → 200（修复前是 400）',
        est.status === 200 && (est.json || {}).fileCount === fakeA.fileCount,
        `status=${est.status} body=${JSON.stringify(est.json || {}).slice(0, 160)}`);

      // 「运行 AI 检查」走同一个 mrPayload
      const estF = await api('POST', '/api/estimate', Object.assign(
        { kind: 'findings', useKb: false }, { mr: payload({ mr: mrFromOpen }) }));
      await R.checkAsync('6.5 同一 payload 用于「运行 AI 检查」的估算（kind=findings）→ 也是 200',
        estF.status === 200, `status=${estF.status} body=${JSON.stringify(estF.json || {}).slice(0, 160)}`);
    }

    // ================= 7. 前端单元：mrPayload 的空值语义 + 反向验证 =================
    {
      const withInst = payload({ mr: { projectId: 7, iid: 3, instanceId: A.id } });
      await R.checkAsync('7.1 state.mr 有 instanceId → 原样带出（字符串）',
        !!withInst && withInst.instanceId === A.id && withInst.projectId === 7 && withInst.iid === 3,
        JSON.stringify(withInst));

      const noInst = payload({ mr: { projectId: 7, iid: 3 } });
      await R.checkAsync('7.2 state.mr 没有 instanceId → **不带这个键**（不是空字符串）',
        !!noInst && !('instanceId' in noInst) && noInst.projectId === 7,
        JSON.stringify(noInst));

      const emptyInst = payload({ mr: { projectId: 7, iid: 3, instanceId: '' } });
      await R.checkAsync('7.3 instanceId 是空串 → 也不带这个键（空串会被读成「明确指定了空实例」）',
        !!emptyInst && !('instanceId' in emptyInst), JSON.stringify(emptyInst));

      const blankInst = payload({ mr: { projectId: 7, iid: 3, instanceId: '  ' } });
      await R.checkAsync('7.4 instanceId 是纯空白 → 不带这个键', !('instanceId' in blankInst), JSON.stringify(blankInst));

      const paddedInst = payload({ mr: { projectId: 7, iid: 3, instanceId: '  ' + A.id + ' ' } });
      await R.checkAsync('7.5 instanceId 带空格 → 去掉首尾空白再带出',
        paddedInst.instanceId === A.id, JSON.stringify(paddedInst));

      const pidZero = payload({ mr: { projectId: 0, iid: 0, instanceId: A.id } });
      await R.checkAsync('7.6 projectId/iid 为 0 也照常返回（判空只认 null/undefined，不认 falsy）',
        !!pidZero && pidZero.projectId === 0 && pidZero.iid === 0,
        JSON.stringify(pidZero));

      await R.checkAsync('7.7 非 MR 模式（state.mr 为空）→ 返回 null（本地请求体一字不变）',
        payload({ mr: null }) === null && payload({}) === null, '应为 null');

      // --- 反向验证：把 mrPayload 还原成修复前的样子，同一组判据必须不成立 ---
      const oldSrc = revertFix(fnSrc);
      await R.checkAsync('7.8 反向验证前置：还原版确实少掉了「补 instanceId」那几句（不是空改）',
        oldSrc.length < fnSrc.length && !/out\.instanceId\s*=/.test(oldSrc),
        `修复版 ${fnSrc.length} 字符 / 还原版 ${oldSrc.length} 字符`);

      let oldFn = null;
      let buildErr = '';
      try { oldFn = makeMrPayload(oldSrc); } catch (e) { buildErr = String((e && e.message) || e); }
      await R.checkAsync('7.9 反向验证：还原版源码仍然可执行（删的不是语法骨架）',
        !!oldFn, buildErr);

      const oldOut = oldFn ? oldFn({ mr: { projectId: 7, iid: 3, instanceId: A.id } }) : null;
      await R.checkAsync('7.10 【反向验证·关键】还原版 **不带** instanceId —— ' +
        '所以 6.3 / 7.1 那两条判据在修复前必定红（判据有牙）',
        !!oldOut && !('instanceId' in oldOut),
        JSON.stringify(oldOut));

      // 用还原版真实复现用户的 400：证明「还原 → 用例红」不是纸面推理
      if (oldOut) {
        const estOld = await api('POST', '/api/estimate', Object.assign(
          { kind: 'explain', useKb: false }, { mr: oldOut }));
        await R.checkAsync('7.11 【反向验证·端到端】还原版 payload → /api/estimate 复现 400 INSTANCE_REQUIRED',
          estOld.status === 400 && (estOld.json || {}).code === 'INSTANCE_REQUIRED',
          `status=${estOld.status} code=${(estOld.json || {}).code}`);
      }
    }

    // ================= 8. 后端 B 项：generate 三兄弟缺 instanceId 时也是明确报错 =================
    // /api/generate、/api/findings/generate、/api/journey/generate 都不走 resolveGitlabFor，
    // 走的是 trigger.* 里的 resolveMrRepo —— 必须确认它同样是「缺省 + 多实例 → 400」，
    // 而不是静默拿第一个实例（那会串台，比报错严重得多）。
    {
      const cases = [
        ['/api/generate', '生成 AI 说明'],
        ['/api/findings/generate', '运行 AI 检查'],
        ['/api/journey/generate', '走读旅程']
      ];
      const jobRecords = () => fs.readdirSync(path.join(inst.dir, 'data', 'meta'))
        .filter(name => name.startsWith('jobs.') && name.endsWith('.json')).sort();
      for (const [ep, label] of cases) {
        const before = jobRecords();
        const r = await api('POST', ep, {
          repo: 'gitlab-mr:' + A.id + ':7!3', base: 'main', target: 'feature',
          key: null, confirmCost: true, useKb: false,
          mr: { projectId: 7, iid: 3 }   // 修复前的 mrPayload 形状
        });
        const j = r.json || {};
        // 注意：这三个接口经 respondTrigger 整形，响应体只有 error（没有 code 字符串，
        // trigger.bad() 的第一个参数是 HTTP 状态）。所以这里按「状态码 + 文案」判，
        // 不能按 INSTANCE_REQUIRED 这个 code 判 —— 那在 trigger 路径上根本不存在。
        await R.checkAsync(`8.x ${label}（${ep}）多实例 + 缺 instanceId → 400 并指向预览认领或按实例重新导入`,
          r.status === 400 && /未确认实例归属/.test(j.error || '') && /认领|重新导入/.test(j.error || ''),
          `status=${r.status} body=${JSON.stringify(j).slice(0, 160)}`);
        const after = jobRecords();
        await R.checkAsync(`8.y ${label} 没有入队任何任务（不能「报错了但任务还跑起来了」）`,
          !j.jobId && JSON.stringify(after) === JSON.stringify(before),
          `jobId=${j.jobId} before=${before} after=${after}`);
      }
    }
  } catch (e) {
    await R.checkAsync('用例执行未抛异常', false, (e && e.stack || String(e)).slice(0, 700));
  } finally {
    if (inst) inst.stop();
    try { fakeA.srv.close(); } catch (e) { /* ignore */ }
    try { fakeB.srv.close(); } catch (e) { /* ignore */ }
  }
  await sleep(50);
  const fails = R.done();
  process.exit(fails ? 1 : 0);
})();
