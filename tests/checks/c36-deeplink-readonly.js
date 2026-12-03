// tests/checks/c36-deeplink-readonly.js —— 深链只读 + 登录后操作（R1~R5）
//
// 用户原话：「通过 gitlab 深链点进平台的，只能看当前项目的，不能更改，
//   必须要登陆后才可以重新触发一些说明啥的」
//
// 用真服务（隔离实例）验门禁 —— 「未登录能不能写」只有真实 HTTP 才说了算。
'use strict';
const H = require('../lib/harness');
const { createRunner, startInstance, httpJson, httpJsonAs, resetCookie, login } = H;

const R = createRunner('深链只读 + 登录后操作（R1~R5）');

(async () => {
  R.begin();
  let inst = null;
  try {
    inst = await startInstance();           // 默认开登录 + 建好 argus_qa 账号
    const P = inst.port;
    const call = (m, p, b) => httpJson(P, m, p, b);

    // ---------- 未登录（先清掉 startInstance 留下的会话） ----------
    resetCookie();

    // R4：写接口一律 401
    const w1 = await call('POST', '/api/generate', { repo: '/tmp', base: 'a', target: 'b' });
    const w2 = await call('POST', '/api/findings/generate', {});
    const w3 = await call('POST', '/api/findings/act', { key: 'aaaaaaaaaaaaaaaa', hunkId: 'x', index: 0, action: 'adopt' });
    const w4 = await call('POST', '/api/gitlab/push', { key: 'aaaaaaaaaaaaaaaa' });
    const w5 = await call('POST', '/api/comments/add', { key: 'aaaaaaaaaaaaaaaa', hunkId: 'x', body: 'hi' });
    await R.checkAsync('R4 未登录调写接口一律 401（不靠界面藏按钮兜底）',
      [w1, w2, w3, w4, w5].every(r => r.status === 401),
      `generate=${w1.status} findings=${w2.status} act=${w3.status} push=${w4.status} comment=${w5.status}`);

    // R1/R2：深链需要的只读接口放行
    const open = await call('POST', '/api/gitlab/open', { key: 'aaaaaaaaaaaaaaaa' });
    const store = await call('GET', '/api/store?key=aaaaaaaaaaaaaaaa');
    await R.checkAsync('R1 未登录能读「这一份评审」（门禁放行，不存在则 404 而非 401）',
      open.status !== 401 && store.status !== 401,
      `open=${open.status} store=${store.status}`);
    await R.checkAsync('R2b 未登录读不到不存在的东西时是 404（说明确实走到业务层了，不是被门禁拦）',
      open.status === 404, 'open=' + open.status + ' ' + JSON.stringify(open.json).slice(0, 100));

    // R3：全站级列表（历史 / 仓库 / 设置）未登录一律拿不到
    const hist = await call('GET', '/api/history');
    const repos = await call('GET', '/api/repos');
    const settings = await call('GET', '/api/settings');
    const glproj = await call('GET', '/api/gitlab/projects');
    await R.checkAsync('R3 未登录拿不到历史 / 仓库清单 / 设置 / GitLab 项目列表（只能靠手上那条深链）',
      [hist, repos, settings, glproj].every(r => r.status === 401),
      `history=${hist.status} repos=${repos.status} settings=${settings.status} gitlab=${glproj.status}`);

    // R5b：登录后恢复（login 返回 cookie 串，空串=失败）
    const ck = await login(P, 'argus_qa', 'qa-pass-123456');
    const hist2 = await httpJsonAs(P, 'GET', '/api/history', undefined, ck);
    await R.checkAsync('R5b 登录后同样的读接口恢复可用（不是把人永久关在只读里）',
      !!ck && hist2.status === 200, 'cookie=' + (ck ? 'ok' : '空') + ' history=' + hist2.status);

    // R5c：登录后写入口重新可用（用不存在的 key 会 400/404，但**不是 401**）
    const w6 = await httpJsonAs(P, 'POST', '/api/findings/act', { key: 'aaaaaaaaaaaaaaaa', hunkId: 'x', index: 0, action: 'adopt' }, ck);
    await R.checkAsync('R5c 登录后写接口不再是 401（权限交给既有角色矩阵）',
      w6.status !== 401, 'act=' + w6.status);
  } finally {
    resetCookie();
    if (inst && inst.stop) { try { inst.stop(); } catch (e) { /* ignore */ } }
    R.done();
  }
})().then(f => process.exit(f ? 1 : 0)).catch(e => { console.error(e); process.exit(1); });
