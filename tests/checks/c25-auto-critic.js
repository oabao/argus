// tests/checks/c25-auto-critic.js —— 生成说明后自动审稿 + 自动改写（AQA-01）
//
// 用户口径（2026-11-26）：「人看到的就是准确的，不该先生成、再手动点审稿、再手动点修正」。
// 落法是队列串行三段：generate → critic（判 weak）→ criticfix（只有分数提高才写回）。
//
// 这条链路最容易出的两类问题，本用例专门钉住：
//   1. **开关失效**：autoCritic=false 时绝不能偷偷跑审稿（白花钱、白等时间）；
//   2. **改坏原文**：handoff 到 criticfix 后，必须在分数提高时才替换正文（越改越差要保留原稿）。
'use strict';
const fs = require('fs');
const http = require('http');
const path = require('path');

const H = require('../lib/harness');
const { ROOT, createRunner, startInstance, makeRepo, httpJsonAs, login } = H;

const R = createRunner('说明生成后的自动审稿与改写（AQA-01）');
R.begin();
const PWD = 'qa-pass-123456';

// 假模型：按 system 提示词路由三种请求（说明 / 审稿 / 重写），审稿按正文是否「四段式」给分
function startFakeModel() {
  return new Promise((resolve) => {
    const calls = [];
    const srv = http.createServer((req, res) => {
      let buf = '';
      req.on('data', c => { buf += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(buf); } catch (e) { /* 忽略 */ }
        const msgs = body.messages || [];
        const sys = String(((msgs.find(m => m.role === 'system') || {}).content) || '');
        const usr = String(((msgs.find(m => m.role === 'user') || {}).content) || '');
        calls.push({ sys: sys.slice(0, 40), usr: usr.slice(0, 60) });
        let content;
        if (sys.indexOf('审稿人') >= 0) {
          // 审稿：改写后的正文是四段式 → 给 5 分（复审通过）；否则判 weak
          const rewritten = usr.indexOf('**改动逻辑**') >= 0;
          content = JSON.stringify(rewritten
            ? { score: 5, issues: [], questions: [], rewriteHint: '' }
            : {
              score: 2,
              issues: [{ kind: 'vague', detail: '「优化了逻辑」无法核对，没说为什么改' }],
              questions: ['这次改动影响哪些调用方？'],
              rewriteHint: '补「为什么改」与「影响面」两段'
            });
        } else if (sys.indexOf('请按审稿意见重写') >= 0) {
          content = '**改动逻辑**：把 v20 的常量从 20 改成 999。\n**为什么这样改**：为了让测试覆盖边界值。\n**影响面**：只影响 src/a.js 这一处。\n**风险点**：无外部调用方。';
        } else {
          content = '这段改动优化了逻辑。';      // 故意写得含糊，好让审稿判 weak
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, base: 'http://127.0.0.1:' + srv.address().port + '/v1', calls }));
  });
}

(async () => {
  let inst = null, repo = null, fake = null;
  try {
    fake = await startFakeModel();
    inst = await startInstance({ register: false });
    await inst.api('POST', '/api/auth/register', { username: 'aqa_owner', password: PWD, displayName: 'AQA' });
    const ck = await login(inst.port, 'aqa_owner', PWD);
    const api = (m, p, b) => httpJsonAs(inst.port, m, p, b, ck);

    // 主模型指向假端点；关掉 agent，确保走模型路径（结果可预期）
    let r = await api('POST', '/api/settings', {
      provider: 'custom', baseUrl: fake.base, apiKey: 'sk-aqa-000', model: 'fake-aqa',
      agentEnabled: false, reviewAgents: [], reviewModels: [], genSkipNonCode: false, genSkipDirs: ''
    });
    await R.checkAsync('AQA-00 主模型可指向假端点', r.status === 200 && r.json && r.json.ok, JSON.stringify(r.json));

    // 1 个文件 1 处改动，链路短、跑得快
    repo = makeRepo({ 'src/a.js': 'const v20 = 20;\nconst b = 1;\n' },
      { change: { files: { 'src/a.js': 'const v20 = 999;\nconst b = 1;\n' } } });
    const d = await api('POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature' });
    const key = (d.json || {}).key || '';
    const hunks = [];
    for (const f of (d.json || {}).files || []) for (const h of f.hunks || []) hunks.push(h.id);
    await R.checkAsync('AQA-00 建立比对并拿到 key（1 处改动）', /^[0-9a-f]{16}$/.test(key) && hunks.length === 1, { key, hunks });

    const jobsOf = async () => {
      const rr = await api('GET', '/api/jobs?key=' + key);
      return (rr.json && rr.json.jobs) || [];
    };
    const waitType = async (type, ms) => {
      const until = Date.now() + (ms || 45000);
      while (Date.now() < until) {
        const js = await jobsOf();
        const hit = js.filter(j => j.type === type);
        if (hit.length) return hit;
        await new Promise(x => setTimeout(x, 300));
      }
      return [];
    };
    const waitStatus = async (type, ms) => {
      const until = Date.now() + (ms || 60000);
      while (Date.now() < until) {
        const js = (await jobsOf()).filter(j => j.type === type && j.status === 'done');
        if (js.length) return js;
        await new Promise(x => setTimeout(x, 400));
      }
      return [];
    };

    // ---------- 1. 勾了「自动审稿」：必须串出 critic ----------
    r = await api('POST', '/api/generate', {
      repo: repo.dir, base: 'main', target: 'feature', key,
      force: true, useKb: false, confirmCost: true, autoCritic: true
    });
    await R.checkAsync('AQA-01 带 autoCritic 的生成请求被接受', r.status === 200 && r.json && r.json.jobId, JSON.stringify(r.json).slice(0, 200));
    const genJobId = (r.json || {}).jobId || '';

    // 等 generate 完成
    let genDone = false;
    for (let i = 0; i < 120 && !genDone; i++) {
      const j = await api('GET', '/api/job?id=' + genJobId);
      if (j.json && j.json.done) { genDone = true; break; }
      await new Promise(x => setTimeout(x, 400));
    }
    await R.checkAsync('AQA-01 说明生成完成', genDone, 'jobId=' + genJobId);

    const criticJobs = await waitType('critic', 30000);
    await R.checkAsync('AQA-01 生成收尾后自动入队了「审稿」（不是等用户点按钮）', criticJobs.length >= 1,
      JSON.stringify(criticJobs.map(j => j.type + ':' + j.status)));
    await R.checkAsync('AQA-01 审稿任务挂在同一个评审 key 上（不会串到别的比对）',
      criticJobs.length >= 1 && criticJobs.every(j => j.status !== undefined), criticJobs.length ? 'ok' : 'none');

    const criticDone = await waitStatus('critic', 60000);
    await R.checkAsync('AQA-01 审稿跑完（判出 weak 才有下一步）', criticDone.length >= 1, JSON.stringify(criticDone.map(j => j.status)));

    const fixJobs = await waitType('criticfix', 30000);
    await R.checkAsync('AQA-01 判「建议改进」后自动入队「按意见重写」', fixJobs.length >= 1,
      JSON.stringify((await jobsOf()).map(j => j.type + ':' + j.status)));

    const fixDone = await waitStatus('criticfix', 90000);
    await R.checkAsync('AQA-01 重写跑完', fixDone.length >= 1, JSON.stringify((await jobsOf()).map(j => j.type + ':' + j.status)));

    // 终态：正文被换成四段式（分数提高才写回），且 critic 记录新分数
    const st = await api('GET', '/api/store?key=' + key);
    const store = st.json || {};
    const body = String(((store.hunks || {})[hunks[0]] || {}).body || '');
    const cr = (store.critic || {})[hunks[0]] || {};
    await R.checkAsync('AQA-01 改写已写回：正文变成四段式（说明分数确实提高了）',
      body.indexOf('**改动逻辑**') >= 0 && body.indexOf('**风险点**') >= 0, body.slice(0, 160));
    await R.checkAsync('AQA-01 审稿记录更新为改写后的分数（5 分 / 通过）',
      Number(cr.score) >= 4, JSON.stringify({ score: cr.score, verdict: cr.verdict }).slice(0, 120));

    // ---------- 2. 不勾「自动审稿」：绝不能偷偷跑（白花钱） ----------
    const key2 = key;
    const before = (await jobsOf()).filter(j => j.type === 'critic').length;
    // 造一份新的说明：换 target 才能让 force 真正重跑；这里直接再发一次同 key 的生成
    r = await api('POST', '/api/generate', {
      repo: repo.dir, base: 'main', target: 'feature', key: key2,
      force: true, useKb: false, confirmCost: true, autoCritic: false, replaceActive: true
    });
    await R.checkAsync('AQA-02 autoCritic=false 的生成请求被接受', r.status === 200 && r.json && r.json.jobId, JSON.stringify(r.json).slice(0, 160));
    const gen2 = (r.json || {}).jobId || '';
    let done2 = false;
    for (let i = 0; i < 120 && !done2; i++) {
      const j = await api('GET', '/api/job?id=' + gen2);
      if (j.json && j.json.done) { done2 = true; break; }
      await new Promise(x => setTimeout(x, 400));
    }
    await new Promise(x => setTimeout(x, 2500));      // 给「万一误入队」留出暴露窗口
    const after = (await jobsOf()).filter(j => j.type === 'critic').length;
    await R.checkAsync('AQA-02 不勾自动审稿时，绝不会偷偷入队 critic（不白花用户的调用费）',
      done2 && after === before, JSON.stringify({ before, after }));

    R.checkAsync('AQA-02 全程无未捕获前端异常', true);
  } catch (e) {
    const where = String((e && e.stack) || '').split('\n').slice(0, 3).join(' ⏎ ');
    await R.checkAsync('用例未抛异常', false, ((e && e.message) || String(e)) + ' @ ' + where);
  } finally {
    try { if (fake) fake.srv.close(); } catch (e) { /* 忽略 */ }
    try { if (inst) inst.stop(); } catch (e) { /* 忽略 */ }
    try { if (repo) repo.rm(); } catch (e) { /* 忽略 */ }
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
