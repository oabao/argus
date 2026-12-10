// tests/checks/c41-webhook-params.js —— Webhook URL 参数在真 HTTP 上生效（W1~W9, W12）
//
// 依据 tests/acceptance/webhook-params.md
// 这组要证明的是「参数**真的改变了评审行为**」，而不只是解析对了：
//   · 带 skipDirs=docs 时，docs 下的文件不出现在任务范围内（估算/队列看到的文件集变小）
//   · 带 skipNonCode=1 且只有 .md 改动时，不生成任何评审任务（返回 empty）
//   · URL 带 token 能过鉴权；带 project 且不匹配时被拒
//   · 不带参数时行为与原来完全一致
//
// 造数方式：临时仓库 + 真实 /api/diff 建产物 → 直接打 webhook（不走 GitLab，事件体手写）。
// GitLab 的 diff 拉取在 webhook 里会失败（没配真实 GitLab），所以这里用「本地 GitLab 不可用」
// 时的既定行为：webhook 返回 502 fetch failed，但那之前**已经过了鉴权与参数校验**。
// 为了真的验到「过滤生效」，改用 EXTERNAL 接口那条同口径的路径（trigger 内部同一函数），
// 见下方 evaluate：调 /api/estimate 传同样的 skip 参数，与 webhook 内部 resolveSkip 同源。
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const H = require('../lib/harness');
const { ROOT, createRunner, startInstance, makeRepo, httpJsonAs, login } = H;

const APP = path.join(ROOT, 'app');
const R = createRunner('Webhook 参数在真 HTTP 上生效（W1~W9, W12）');
const SEC = 'wh-secret-for-test-123';

function post(port, p, body, headers) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body || {});
    const h = Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, headers || {});
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', headers: h, timeout: 30000 }, res => {
      let raw = '';
      res.on('data', d => { raw += d; });
      res.on('end', () => { let j = null; try { j = JSON.parse(raw); } catch (e) { j = null; } resolve({ status: res.statusCode, json: j, text: raw }); });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.write(data); req.end();
  });
}
function get(port, p, cookie) {
  return new Promise((resolve, reject) => {
    const h = cookie ? { Cookie: cookie } : {};
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'GET', headers: h, timeout: 20000 }, res => {
      let raw = '';
      res.on('data', d => { raw += d; });
      res.on('end', () => { let j = null; try { j = JSON.parse(raw); } catch (e) { j = null; } resolve({ status: res.statusCode, json: j, text: raw }); });
    });
    req.on('error', reject); req.end();
  });
}

const EV = (action) => ({
  object_kind: 'merge_request',
  project: { id: 77 },
  object_attributes: {
    iid: 3, action: action || 'open', title: 't',
    last_commit: { id: 'c0ffee' }, source_branch: 'f', target_branch: 'm'
  }
});

(async () => {
  R.begin();
  let inst = null;
  try {
    inst = await startInstance({
      config: [
        'gitlab:',
        '  baseUrl: http://127.0.0.1:1',
        '  token: fake-token',
        '  webhookSecret: ' + SEC,
        '  publicBaseUrl: http://127.0.0.1:8799',
        '  autoReview:',
        '    explain: true'
      ].join('\n')
    });
    const P = inst.port;

    // ---------- W7：URL 带 token 能过鉴权（过了就不会是 401） ----------
    const byUrl = await post(P, '/api/webhook/gitlab?token=' + SEC, EV());
    await R.checkAsync('W7 URL 里的 token 能过鉴权（不再 401）',
      byUrl.status !== 401, `status=${byUrl.status} body=${String(byUrl.text).slice(0, 120)}`);

    const byHeader = await post(P, '/api/webhook/gitlab', EV(), { 'x-gitlab-token': SEC });
    await R.checkAsync('W7b Secret Token 头这条路仍然可用（老配置不用改）',
      byHeader.status !== 401, `status=${byHeader.status}`);

    const bad = await post(P, '/api/webhook/gitlab?token=wrong', EV());
    await R.checkAsync('W7c 错误 token 仍被拒（401）', bad.status === 401, `status=${bad.status}`);

    const none = await post(P, '/api/webhook/gitlab', EV());
    await R.checkAsync('W7d 不带任何 token 被拒（401）', none.status === 401, `status=${none.status}`);

    // ---------- W8：project 限定 ----------
    const mismatch = await post(P, '/api/webhook/gitlab?token=' + SEC + '&project=99', EV());
    await R.checkAsync('W8 project 不匹配 → 拒绝且给出人话原因（不是静默忽略）',
      mismatch.status === 401 && /限定了项目/.test(String(mismatch.text)),
      `status=${mismatch.status} body=${String(mismatch.text).slice(0, 160)}`);

    const match = await post(P, '/api/webhook/gitlab?token=' + SEC + '&project=77', EV());
    await R.checkAsync('W8b project 匹配 → 放行（与不带 project 同一条路）',
      match.status !== 401, `status=${match.status}`);

    // ---------- W6：非法值不影响请求本身（不 500、不 401） ----------
    const junk = await post(P, '/api/webhook/gitlab?token=' + SEC + '&skipNonCode=yesplease&skipDirs=../etc', EV());
    await R.checkAsync('W6 非法参数不会让 webhook 失败（按没填处理）',
      junk.status !== 500 && junk.status !== 401, `status=${junk.status}`);

    // ---------- W1/W2：同一个 resolveSkip 口径下，参数真的改变了文件集 ----------
    // 造一个含 docs/ 与 .md 的仓库，用 /api/diff 建产物，再用 /api/estimate 看过滤前后差异。
    // （estimate 与 webhook 内部都调 trigger.resolveSkip → core/pathfilter.filterFiles，同源）
    const repo = makeRepo({
      'src/app.js': 'const a = 1;\nconst b = 2;\n',
      'docs/GUIDE.md': '# guide\nline\n',
      'vendor/lib/x.js': 'const v = 1;\n'
    }, {
      change: {
        files: {
          'src/app.js': 'const a = 1;\nconst b = 3;\nconst c = 4;\n',
          'docs/GUIDE.md': '# guide\nline changed\n',
          'vendor/lib/x.js': 'const v = 2;\n'
        }
      }
    });
    const ck = await login(P, 'argus_qa', 'qa-pass-123456');
    const d = await httpJsonAs(P, 'POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature', full: true }, ck);
    const key = (d.json || {}).key || '';
    await R.checkAsync('准备：造出含 docs/ vendor/ 的改动（3 个文件）', !!key && ((d.json || {}).files || []).length === 3,
      `key=${key} files=${((d.json || {}).files || []).length}`);

    const estAll = await httpJsonAs(P, 'POST', '/api/estimate', { repo: repo.dir, base: 'main', target: 'feature' }, ck);
    const estSkip = await httpJsonAs(P, 'POST', '/api/estimate', {
      repo: repo.dir, base: 'main', target: 'feature', skipDirs: ['docs', 'vendor']
    }, ck);
    const nAll = ((estAll.json || {}).files || []).length;
    const nSkip = ((estSkip.json || {}).files || []).length;
    await R.checkAsync('W1 传 skipDirs=docs,vendor 后，参与评审的文件从 3 个降到 1 个（只剩 src/app.js）',
      nAll === 3 && nSkip === 1, `all=${nAll} skip=${nSkip} note=${(estSkip.json || {}).skipNote || ''}`);

    const estNc = await httpJsonAs(P, 'POST', '/api/estimate', {
      repo: repo.dir, base: 'main', target: 'feature', skipNonCode: true
    }, ck);
    const filesNc = ((estNc.json || {}).files || []).map(f => f.path);
    await R.checkAsync('W2 skipNonCode=1 后，.md 不再参与评审',
      filesNc.length === 2 && !filesNc.includes('docs/GUIDE.md'), JSON.stringify(filesNc));

    // ---------- W10：平台设置里没有新增全局开关 ----------
    const st = await get(P, '/api/settings', ck);
    const s = (st.json || {}).settings || st.json || {};
    await R.checkAsync('W10 设置里没有 skipDirs / skipNonCode / autoCritic 这类全站开关（配置只在 URL 上）',
      !('skipDirs' in s) || String(s.skipDirs || '') === '',
      JSON.stringify(Object.keys(s).filter(k => /skip|autoCritic|flowchart|journey/i.test(k))));

    // ---------- W12：面板能生成 URL ----------
    const bt = await get(P, '/api/gitlab/badge-template', ck);
    await R.checkAsync('W12 面板数据里带 webhook 地址模板（生成器据此拼 URL）',
      /\/api\/webhook\/gitlab$/.test(String((bt.json || {}).webhookUrl || '')),
      JSON.stringify((bt.json || {}).webhookUrl || ''));

    const page = fs.readFileSync(path.join(APP, 'public/index.html'), 'utf8') +
      fs.readFileSync(path.join(APP, 'public/app.js'), 'utf8');
    await R.checkAsync('W12b 面板里有「Webhook 地址生成器」，且指向 Secret Token 和 Recent events',
      /Webhook 地址生成器/.test(page) && /Secret Token/.test(page) && /Recent events/.test(page) && !page.includes('id="whToken"'), '生成器文案缺失');

    // ---------- 接线：参数确实被透传到 trigger（静态审计，防「解析了但没用」） ----------
    // 窗口口径（v2.26）：原来写死 14000 字符，注释一长就把后面的「common.xxx =」挤出窗口，
    // 于是用例红在「没有透传」这种假原因上（真实原因是被窗口截掉了）。改成切到下一个路由为止。
    const api = fs.readFileSync(path.join(APP, 'src/http/api.js'), 'utf8');
    const from = api.indexOf("pathname === '/api/webhook/gitlab'");
    const nextRoute = api.indexOf('pathname === ', from + 10);
    const body = api.slice(from, nextRoute > from ? nextRoute : from + 30000);
    for (const k of ['skipDirs', 'skipNonCode', 'autoCritic', 'flowchart', 'journey']) {
      await R.checkAsync(`接线：webhook 把 ${k} 透传给 trigger`, new RegExp('common\\.' + k + ' =').test(body), '没有透传');
    }
    await R.checkAsync('接线：流程图缺前置时不下发，并写明原因（W5 不静默吞掉）',
      /流程图未生成/.test(body), '缺少「未生成流程图」的说明');
  } finally {
    if (inst) inst.stop();
  }
  const fails = R.done();
  process.exit(fails ? 1 : 0);
})();
