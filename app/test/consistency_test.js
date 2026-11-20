// test/consistency_test.js —— v2.6.30 一致性/健壮性修复回归（零依赖，node test/consistency_test.js）
//
// 覆盖审计提出的 P1 项：
//   a. mergeSave 不丢并发写入（只传 hunks 时，threads/comments/sels 原样保留）
//   b. mergeSave 按 hunkId 覆盖（旧 hunk 被新内容替换，别的 hunk 不动）
//   c. detector 逐文件落盘（第一个文件处理完，store 里已有该文件的 findings）
//      + 部分失败/全部失败的 job 状态（job.partial / job.error，不再假成功）
//   d. LLM 调用超时（AbortController + 重试 1 次；超时文案可操作）
//      + GitLab 调用超时文案
//   e. 队列 progress 环形缓冲（report 300 次后 ≤200 条，首条保留）
'use strict';
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const APP = path.join(__dirname, '..');
const { mergeSave } = require(path.join(APP, 'src/engine/explainer'));
const { createDetector } = require(path.join(APP, 'src/engine/detector'));
const { createLlm, setLlmTimeoutMs } = require(path.join(APP, 'src/engine/llm'));
const { createGitlab, setGitlabTimeoutMs } = require(path.join(APP, 'src/gitlab/client'));
const { InProcessQueue } = require(path.join(APP, 'src/queue/inqueue'));

let passed = 0, failed = 0;
async function ok(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
}

// 内存版 artifacts：loadReview 每次返回深拷贝（模拟「读磁盘上的最新」），saveReview 整份替换并留快照
function memArtifacts(initial) {
  let mem = initial;
  const saves = [];
  return {
    saves,
    current: () => mem,
    loadReview: async () => (mem == null ? null : JSON.parse(JSON.stringify(mem))),
    saveReview: async (k, s) => { mem = JSON.parse(JSON.stringify(s)); saves.push(JSON.parse(JSON.stringify(s))); }
  };
}

(async () => {
  console.log('== v2.6.30 一致性/健壮性测试 ==');

  // ---------- a. mergeSave：不丢并发写入 ----------
  await ok('mergeSave 只传 hunks 时，threads/comments/sels 及未处理条目原样保留', async () => {
    const art = memArtifacts({
      repo: '/r', base: 'b', target: 't',
      hunks: { aaaaaaaa: { file: 'a.js', body: '旧说明' }, bbbbbbbb: { file: 'b.js', body: '旧说明b' } },
      contexts: { aaaaaaaa: { file: 'a.js' } },
      threads: { aaaaaaaa: [{ id: 't1' }] },
      comments: { aaaaaaaa: [{ id: 'c1', body: '用户生成期间写的评论' }] },
      sels: { aaaaaaaa: { lines: [1] } },
      findings: { bbbbbbbb: [{ hunkId: 'bbbbbbbb', severity: 'minor', title: 'x' }] },
      md: '旧 md', meta: { model: '旧模型', findingsModel: 'detector-A' }
    });
    await mergeSave(art, 'k', {
      hunks: { cccccccc: { file: 'c.js', body: '本轮新产出' } }
    });
    const s = art.current();
    assert.ok(s.threads && s.threads.aaaaaaaa, 'threads 不能被回滚掉');
    assert.ok(s.comments && s.comments.aaaaaaaa && s.comments.aaaaaaaa[0].body === '用户生成期间写的评论', '生成期间的评论不能被回滚掉');
    assert.ok(s.sels && s.sels.aaaaaaaa, 'sels 不能被回滚掉');
    assert.ok(s.findings && s.findings.bbbbbbbb && s.findings.bbbbbbbb.length === 1, '别的任务/处置写入的 findings 不能被回滚掉');
    assert.ok(s.hunks.aaaaaaaa && s.hunks.aaaaaaaa.body === '旧说明', '未处理的 hunk 不能被动');
    assert.ok(s.hunks.cccccccc.body === '本轮新产出', '本次产出应写入');
    assert.ok(s.meta && s.meta.model === '旧模型' && s.meta.findingsModel === 'detector-A', 'meta 不能被整份覆盖');
    assert.strictEqual(s.md, '旧 md', '没传 md 就不动 md');
  });

  // ---------- b. mergeSave：按 hunkId 覆盖 + 删除语义 ----------
  await ok('mergeSave 按 hunkId 覆盖：旧 hunk 被新内容替换，别的 hunk 不动', async () => {
    const art = memArtifacts({
      hunks: { aaaaaaaa: { file: 'a.js', body: '旧' }, bbbbbbbb: { file: 'b.js', body: '旧b' } },
      contexts: { aaaaaaaa: { file: 'a.js' }, bbbbbbbb: { file: 'b.js' } },
      threads: {}, comments: {}, sels: {}, findings: {}, flowcharts: { aaaaaaaa: { file: 'a.js' } }
    });
    await mergeSave(art, 'k', { hunks: { aaaaaaaa: { file: 'a.js', body: '新' } } });
    const s1 = art.current();
    assert.strictEqual(s1.hunks.aaaaaaaa.body, '新', '同 id 应被覆盖');
    assert.strictEqual(s1.hunks.bbbbbbbb.body, '旧b', '别的 hunk 不能动');
    // removeHunkIds（清理已消失锚点 = 有意删除）：hunks 与 contexts 同步删，别的条目不动
    await mergeSave(art, 'k', { removeHunkIds: ['aaaaaaaa'] });
    const s2 = art.current();
    assert.ok(!s2.hunks.aaaaaaaa && !s2.contexts.aaaaaaaa, '被删锚点的说明与 context 都应删除');
    assert.ok(s2.hunks.bbbbbbbb, '别的 hunk 不能被误删');
    assert.ok(s2.flowcharts.aaaaaaaa && s2.flowcharts.aaaaaaaa.file === 'a.js',
      'removeHunkIds 不误删流程图（流程图有独立的 removeFlowchartIds 通道）');
    // findings 整体替换 + removeFindingIds
    await mergeSave(art, 'k', {
      removeFindingIds: ['bbbbbbbb'],
      findings: { bbbbbbbb: [{ hunkId: 'bbbbbbbb', severity: 'major', title: '重查后的新发现' }] }
    });
    const s3 = art.current();
    assert.strictEqual(s3.findings.bbbbbbbb.length, 1);
    assert.strictEqual(s3.findings.bbbbbbbb[0].title, '重查后的新发现');
    // removeFlowchartIds：已消失锚点的流程图登记同步清理
    await mergeSave(art, 'k', { removeFlowchartIds: ['aaaaaaaa'] });
    assert.strictEqual(art.current().flowcharts.aaaaaaaa, undefined, 'removeFlowchartIds 应删除流程图登记');
  });

  // ---------- c. detector：逐文件落盘 + 失败如实反映到 job ----------
  const mkRepo = (tag) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-cs-' + tag + '-'));
    const git = (...a) => execFileSync('git', a, { cwd: tmp, stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@t'); git('config', 'user.name', 't'); git('config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(tmp, 'a.js'), 'function add(a, b) {\n  return a + b;\n}\n');
    fs.writeFileSync(path.join(tmp, 'keep.js'), 'module.exports = 0;\n');
    git('add', '-A'); git('commit', '-qm', 'v1');
    fs.writeFileSync(path.join(tmp, 'a.js'), 'function add(a, b) {\n  return a + b + 1;\n}\n');  // 文件 1：改 a.js
    fs.writeFileSync(path.join(tmp, 'b.js'), 'module.exports = 1;\n');                        // 文件 2：新增 b.js
    git('add', '-A'); git('commit', '-qm', 'v2');
    return tmp;
  };

  const mkDetector = (art, chatWith) => {
    let handler = null;
    createDetector({
      artifacts: art,
      llm: {
        loadSettings: () => ({}),
        reviewModelsInUse: () => [{ name: 'fake', provider: 'custom', endpoint: 'http://x', model: 'fake', apiKey: 'k' }],
        llmChatWith: chatWith
      },
      kb: { buildBlock: async () => ({ block: '', used: 0 }) },
      queue: { on: (t, h) => { if (t === 'findings') handler = h; } },
      rules: null, agent: null
    });
    return handler;
  };

  await ok('detector：第一个文件处理完即落盘（中途重启不丢已完成文件的发现）', async () => {
    const tmp = mkRepo('ok');
    const art = memArtifacts(null);
    const chatWith = async (cfg, msgs) => {
      const ids = [...msgs[msgs.length - 1].content.matchAll(/\[HUNK_ID\] ([0-9a-f]{8})/g)].map(m => m[1]);
      return JSON.stringify({
        findings: ids.map(id => ({
          hunkId: id, severity: 'major', category: 'bug', confidence: 'high',
          title: '问题-' + id, description: 'd', suggestion: 's'
        }))
      });
    };
    const handler = mkDetector(art, chatWith);
    const logs = [];
    const job = { payload: { repo: tmp, base: 'HEAD~1', target: 'HEAD', key: 'k', useKb: false } };
    await handler(job, { report: l => logs.push(l), touch: () => {}, isCanceled: () => false });
    // 逐文件落盘：第一次保存就应包含第一个文件的发现（不等全部跑完）
    assert.ok(art.saves.length >= 3, '应逐文件落盘（2 次过程保存 + 1 次收尾），实际 ' + art.saves.length);
    const first = art.saves[0];
    assert.ok(first.findings && Object.keys(first.findings).length === 1,
      '第一次保存就应有第一个文件的发现，实际 ' + JSON.stringify(Object.keys(first.findings || {})));
    // 收尾：两个文件的发现都在
    const final = art.current();
    assert.strictEqual(Object.keys(final.findings).length, 2, '两个文件的发现都应落盘');
    assert.ok(!job.error, '全部成功不应有 job.error');
    assert.strictEqual(job.partial, undefined, '全部成功不应有 job.partial');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  await ok('detector：部分失败 → job.partial + 完成播报写明 N/M，成功文件的发现不丢', async () => {
    const tmp = mkRepo('half');
    const art = memArtifacts(null);
    const chatWith = async (cfg, msgs) => {
      const ids = [...msgs[msgs.length - 1].content.matchAll(/\[HUNK_ID\] ([0-9a-f]{8})/g)].map(m => m[1]);
      if (/b\.js/.test(msgs[msgs.length - 1].content)) throw new Error('模拟网络故障 ECONNRESET');
      return JSON.stringify({ findings: ids.map(id => ({ hunkId: id, severity: 'minor', category: 'bug', confidence: 'low', title: 't', description: 'd', suggestion: 's' })) });
    };
    const handler = mkDetector(art, chatWith);
    const logs = [];
    const job = { payload: { repo: tmp, base: 'HEAD~1', target: 'HEAD', key: 'k', useKb: false } };
    await handler(job, { report: l => logs.push(l), touch: () => {}, isCanceled: () => false });
    assert.ok(job.partial && job.partial.failed === 1 && job.partial.total === 2,
      '部分失败应留 job.partial={failed:1,total:2}，实际 ' + JSON.stringify(job.partial));
    assert.ok(!job.error, '部分失败不应设 job.error');
    // v2.16.0：旧文案「N/M 个文件失败，可重试」只说结果不说原因 —— 现在必须带失败类型与后续动作
    assert.ok(logs.some(l => /1\/2 个文件未检查成功（原因：连不上端点 ×1）/.test(l)), '完成播报应写明失败数与原因：' + logs.join(' | '));
    assert.ok(logs.some(l => /旧发现未被改动，可重试/.test(l)), '完成播报应告诉用户旧发现没被动、可重试：' + logs.join(' | '));
    const final = art.current();
    assert.strictEqual(Object.keys(final.findings).length, 1, '成功文件的发现应保留');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  await ok('detector：全部失败 → job.error，不再是「完成」的假成功', async () => {
    const tmp = mkRepo('allfail');
    const art = memArtifacts(null);
    const chatWith = async () => { throw new Error('模拟端点不可达'); };
    const handler = mkDetector(art, chatWith);
    const logs = [];
    const job = { payload: { repo: tmp, base: 'HEAD~1', target: 'HEAD', key: 'k', useKb: false } };
    await handler(job, { report: l => logs.push(l), touch: () => {}, isCanceled: () => false });
    assert.ok(/^全部 2 个文件未检查成功：/.test(job.error || ''),
      '全部失败应设 job.error 并说明全部未成功，实际 ' + JSON.stringify(job.error));
    // v2.16.0：job.error 必须带失败原因（旧文案只说「所有文件检查失败」，用户不知道该改什么）
    assert.ok(String(job.error).includes('连不上端点'), 'job.error 应含归类后的失败原因，实际 ' + JSON.stringify(job.error));
    assert.strictEqual(job.partial, undefined, '全失败不设 partial');
    assert.strictEqual(Object.keys(art.current().findings || {}).length, 0, '零发现落盘');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // ---------- d. LLM / GitLab 超时 ----------
  await ok('LLM 调用超时：AbortController 生效、重试 1 次、文案可操作', async () => {
    let hits = 0;
    const server = http.createServer((req, res) => { hits++; /* 永不响应 */ });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-llm-'));
    const llm = createLlm(dir);
    llm.saveSettings({ provider: 'custom', baseUrl: 'http://127.0.0.1:' + port, model: 'm', apiKey: 'k' });
    setLlmTimeoutMs(200); // 测试注入：把默认 120s 临时调小
    try {
      let err = null;
      try { await llm.llmChat([{ role: 'user', content: 'x' }]); }
      catch (e) { err = e; }
      assert.ok(err, '永不响应的端点必须报错');
      assert.ok(/LLM 请求超时/.test(err.message), '超时文案要可操作：' + err.message);
      assert.strictEqual(hits, 2, '网络层错误应重试 1 次（共 2 次请求），实际 ' + hits);
      // 恢复生产默认值，避免影响其他用例
      setLlmTimeoutMs(120000);
    } finally {
      setLlmTimeoutMs(120000);
      server.close();
      server.closeAllConnections && server.closeAllConnections();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await ok('GitLab 调用超时：默认 60s 可注入，文案含「GitLab 请求超时」', async () => {
    let hits = 0;
    const server = http.createServer((req, res) => { hits++; /* 永不响应 */ });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const gl = createGitlab({ gitlab: { baseUrl: 'http://127.0.0.1:' + port, token: 't' } });
    setGitlabTimeoutMs(200);
    try {
      let err = null;
      try { await gl.listProjects(); }
      catch (e) { err = e; }
      assert.ok(err, '永不响应的 GitLab 必须报错');
      assert.ok(/GitLab 请求超时/.test(err.message), '文案应指向 GitLab 超时：' + err.message);
    } finally {
      setGitlabTimeoutMs(60000);
      server.close();
      server.closeAllConnections && server.closeAllConnections();
    }
  });

  // ---------- e. 队列 progress 环形缓冲 ----------
  await ok('progress 环形缓冲：report 300 次后 ≤200 条，首条保留、最新在尾部', async () => {
    const meta = { put: () => {}, get: () => null, list: () => [] };
    const q = new InProcessQueue(meta, { concurrency: 1 });
    const job = { id: 'j1', type: 't', status: 'pending', progress: [], payload: {} };
    q._load(job);
    for (let i = 0; i < 300; i++) q.report(job, '行 ' + i);
    assert.ok(job.progress.length <= 200, '300 条日志后 progress 应 ≤200，实际 ' + job.progress.length);
    assert.strictEqual(job.progress[0], '行 0', '首条（任务开始关键信息）应保留');
    assert.strictEqual(job.progress[job.progress.length - 1], '行 299', '最新一条应在尾部');
  });

  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
