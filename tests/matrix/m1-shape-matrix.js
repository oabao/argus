// tests/matrix/m1-shape-matrix.js —— 开关 × 数据形态矩阵（给 agent 执行）
//
// 为什么要有这个文件：历史上 4 个线上 bug（v2.15.16「勾了知识库就 32/32 全失败」、
// v2.15.18「路径带 db/ 就加载差异永远转圈」…）都是「测试只覆盖默认值」漏掉的。
// 所以这里不写「一个仓库跑一遍」，而是把**开关**（知识库 / 评审模式 / 过滤 / 取消）
// 和**数据形态**（增删改重命名 / db·lib·web 目录 / 空格路径 / 二进制 / 空文件 / 纯权限变更）
// 组成矩阵，每条用例的名字里写清组合。
//
// 每个用例都断言不出现这些「假成功」信号：
//   500 错误、未检查成功、payload is not defined、空 hunk、路径不存在的文件。
//
// 依赖：tests/lib/harness.js（隔离实例 / 临时仓库 / 断言汇总）。假模型是本地 http 服务，
// 按提示词形态回对应 JSON，所以全程不出网、不花钱。
// 运行：node tests/matrix/m1-shape-matrix.js    结尾输出「结果：N 通过，M 失败」
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const { createRunner, startInstance, makeRepo, run, sleep } = require('../lib/harness');

const R = createRunner('m1 开关 × 数据形态矩阵');

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'qa', GIT_AUTHOR_EMAIL: 'qa@t',
  GIT_COMMITTER_NAME: 'qa', GIT_COMMITTER_EMAIL: 'qa@t'
};

// 1x1 透明 PNG（67 字节）：足够让 git 判定为二进制
const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

// 形状仓库里全部改动（顺序无关；用作集合比对）
const EXPECT = [
  'a b.py',                 // 文件名含空格
  'db/og_batches.py',       // db/（v2.15.18：路径自带 b/）
  'docs/guide.md',          // 目录过滤 / 非代码文档
  'job/queue.py',           // job/（同样自带 b/）
  'lib/db/new_name.py',     // 重命名后的新路径（两侧都含 db/）
  'lib/util.py',            // lib/
  'script.sh',              // 只有权限变化（100644 → 100755）
  'src/added.py',           // 新增
  'src/deleted.py',         // 删除
  'src/empty.py',           // 空文件（0 字节）
  'static/logo.png',        // 二进制
  'web/app.js'              // web/
];

// 每类失败都要看得见的禁词（出现在进度/错误里就说明是「假成功」）
const FORBIDDEN_COMMON = ['payload is not defined', 'ReferenceError', 'TypeError', '服务器内部错误'];

function snip(r, n) {
  const s = (r && (r.text || (r.json && JSON.stringify(r.json)))) || '';
  // 折成单行：失败摘要里一条断言就是一行，别让多行响应把列表撑散
  return String(s).slice(0, n || 300).replace(/\s*\n\s*/g, ' ⏎ ');
}
function textOf(job) {
  return [(job && job.progress) || [], (job && job.error) || '', JSON.stringify((job && job.failureSummary) || {})]
    .flat().join('\n');
}
function hits(txt, words) { return words.filter(w => String(txt).includes(w)); }
const sameSet = (a, b) => a.length === b.length && JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

// ---------- 假模型（OpenAI 兼容） ----------
// 按提示词形态分派：发现=findings / 走读骨架=order|files / 填肉=nodes / 补料=knowledge / 说明=四段文本
function replyFor(text) {
  const ids = [...new Set([...String(text).matchAll(/\[HUNK_ID\]\s*([0-9a-f]{8})/g)].map(m => m[1]))];
  if (/"findings"\s*:/.test(text)) return JSON.stringify({ findings: [] });
  if (/"files"\s*:/.test(text)) {
    const files = [...String(text).matchAll(/^\[FILE\] (.+?)\s{2,}\d+ 处改动/gm)].map(m => m[1]);
    return JSON.stringify({ files, modules: [], knowledge: [] });
  }
  if (/"order"\s*:/.test(text)) return JSON.stringify({ order: ids, modules: [], knowledge: [] });
  if (/"nodes"\s*:/.test(text)) {
    const nodes = {};
    for (const id of ids) nodes[id] = { t: '改了一处逻辑', why: '按调用链顺序读到这里', m: '核心' };
    return JSON.stringify({ nodes });
  }
  if (/"knowledge"\s*:/.test(text)) return JSON.stringify({ knowledge: [], modules: [] });
  // 说明生成：按 explainer 的解析格式回四段
  return ids.map(id => `### [${id}] stub\n**改动逻辑**：把返回值改成可配置。\n` +
    '**为什么这样改**：为下一次迭代留出口。\n**影响面**：仅本文件调用方。\n**风险点**：默认值需与旧行为一致。').join('\n\n');
}

function startStubModel() {
  const state = { delay: 0, calls: 0 };
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', async () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch (e) { body = {}; }
      const text = (body.messages || []).map(m => String(m.content || '')).join('\n');
      state.calls++;
      const reply = replyFor(text);
      if (state.delay) await sleep(state.delay);
      const payload = JSON.stringify({
        id: 'stub', object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }
      });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
      res.end(payload);
    });
  });
  return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve({
    port: srv.address().port, state,
    close: () => new Promise(r => {
      try { srv.closeAllConnections(); } catch (e) { /* 老 node 没有该 API */ }
      srv.close(() => r());
    })
  })));
}

// ---------- 形状仓库：一个仓库里同时放齐所有数据形态 ----------
function buildShapeRepo() {
  const base = {
    'db/og_batches.py': 'def batches():\n    return 1\n    # keep\n',
    'lib/util.py': 'def util():\n    return 1\n    # keep\n',
    'web/app.js': 'export function app() {\n  return 1;\n}\n',
    'job/queue.py': 'def queue():\n    return 1\n    # keep\n',
    'a b.py': 'def spaced():\n    return 1\n    # keep\n',
    'docs/guide.md': '# guide\n\n初始版本。\n',
    'src/deleted.py': 'def gone():\n    return 1\n    # keep\n',
    // 8 行、feature 只改 1 行 → 相似度 90%，git 才会按「重命名」输出
    'src/db/old_name.py': 'def old():\n    a = 1\n    b = 2\n    c = 3\n    d = 4\n    e = 5\n    f = 6\n    g = 7\n    return a + b + c\n',
    'script.sh': '#!/bin/sh\necho hi\n'
  };
  const repo = makeRepo(base);
  const g = (args) => {
    const r = run('git', args, { cwd: repo.dir, env: GIT_ENV });
    if (r.code !== 0) throw new Error('git ' + args.join(' ') + ' 失败：' + String(r.out).slice(0, 200));
    return r.out;
  };
  const w = (rel, content) => {
    const p = path.join(repo.dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };
  // 模式变化要能被 git 看见（否则 skipped='mode-only' 这条形态就消失了）
  g(['config', 'core.filemode', 'true']);
  g(['checkout', '-q', '-b', 'feature']);
  w('db/og_batches.py', 'def batches():\n    return 2\n    # keep\n');
  w('lib/util.py', 'def util():\n    return 2\n    # keep\n');
  w('web/app.js', 'export function app() {\n  return 2;\n}\n');
  w('job/queue.py', 'def queue():\n    return 2\n    # keep\n');
  w('a b.py', 'def spaced():\n    return 2\n    # keep\n');
  w('docs/guide.md', '# guide\n\n第二版。\n');
  w('src/added.py', 'def added():\n    return 1\n');
  w('src/empty.py', '');                                    // 空文件（0 字节）
  fs.mkdirSync(path.join(repo.dir, 'static'), { recursive: true });
  fs.writeFileSync(path.join(repo.dir, 'static/logo.png'), Buffer.from(PNG_1PX, 'base64'));
  // 重命名 + 改 1 行（两侧都含 db/）
  fs.mkdirSync(path.join(repo.dir, 'lib/db'), { recursive: true });
  g(['mv', 'src/db/old_name.py', 'lib/db/new_name.py']);
  w('lib/db/new_name.py', 'def old():\n    a = 100\n    b = 2\n    c = 3\n    d = 4\n    e = 5\n    f = 6\n    g = 7\n    return a + b + c\n');
  g(['rm', '-q', 'src/deleted.py']);
  fs.chmodSync(path.join(repo.dir, 'script.sh'), 0o755);     // 纯权限变化
  g(['add', '-A']);
  g(['commit', '-q', '-m', 'feature']);
  g(['checkout', '-q', 'main']);
  return repo;
}

// ---------- 任务轮询 ----------
async function waitJob(inst, id, ms) {
  const deadline = Date.now() + (ms || 60000);
  let last = null;
  while (Date.now() < deadline) {
    const r = await inst.api('GET', '/api/job?id=' + encodeURIComponent(id));
    if (r.status !== 200) throw new Error('查询任务失败：HTTP ' + r.status + ' ' + snip(r, 200));
    last = r.json;
    if (last && last.done) return last;
    await sleep(120);
  }
  throw new Error('任务超时未结束：' + JSON.stringify((last && last.progress || []).slice(-3)));
}
async function waitUntil(inst, id, pred, ms) {
  const deadline = Date.now() + (ms || 20000);
  let last = null;
  while (Date.now() < deadline) {
    const r = await inst.api('GET', '/api/job?id=' + encodeURIComponent(id));
    if (r.status === 200) { last = r.json; if (pred(last) || (last && last.done)) return last; }
    await sleep(100);
  }
  return last;
}
async function labelOf(inst, key) {
  const r = await inst.api('GET', '/api/jobs?key=' + key);
  const jobs = (r.json && r.json.jobs) || [];
  return jobs.length ? jobs[0].label : '';
}

// ---------- 主流程 ----------
(async () => {
  R.begin();
  let stub = null, repo = null, inst = null;
  const state = { key: '', totalHunks: 0, lightFiles: [], hunkPaths: [] };

  async function step(name, fn) {
    try { await fn(); }
    catch (e) { R.check(name + '（用例异常）', false, String((e && e.message) || e).slice(0, 240)); }
  }

  // 起任务并断言「真的入队了」（needConfirm / activeJob / reused 都算没跑起来）
  async function startJob(p, body) {
    const r = await inst.api('POST', p, body);
    if (r.status !== 200) throw new Error('入队失败：HTTP ' + r.status + ' ' + snip(r, 300));
    const j = r.json || {};
    const blocked = ['needConfirm', 'activeJob', 'needKbBranch', 'needOverwriteConfirm'].filter(k => j[k]);
    if (blocked.length) throw new Error('没有真正入队（返回了 ' + blocked.join('/') + '）：' + snip(r, 300));
    if (!j.jobId) throw new Error('响应里没有 jobId：' + snip(r, 300));
    return j;
  }

  try {
    stub = await startStubModel();
    repo = buildShapeRepo();
    inst = await startInstance();
    if (!inst) throw new Error('实例没起来');

    // ---- 0) 装配：模型指向假端点 + 加一篇知识库文档（让 useKb=true 真的检索到东西）----
    await step('0 装配', async () => {
      const baseUrl = 'http://127.0.0.1:' + stub.port;
      const s = await inst.api('POST', '/api/settings', {
        provider: 'custom', baseUrl, apiKey: 'qa-key', model: 'stub-main',
        reviewModels: [{ name: 'stub-sub', provider: 'custom', baseUrl, apiKey: 'qa-sub', model: 'stub-sub', enabled: true }],
        reviewAgents: [], agentEnabled: false, arbitratorEnabled: false
      });
      R.check('0.1 设置保存成功（主模型 + 1 个副模型都指向假端点）', s.status === 200, snip(s));
      const got = await inst.api('GET', '/api/settings');
      R.check('0.2 设置回读：主模型与副模型都在', got.status === 200 &&
        !!(got.json && got.json.model === 'stub-main') &&
        !!(got.json && (got.json.reviewModels || []).length === 1), snip(got));
      const kb = await inst.api('POST', '/api/kb/add', {
        repo: repo.dir, name: 'db 术语表',
        content: '# db/og_batches 术语\n\nog_batches 是离线批次调度表，return 表示返回批次号。\n'
      });
      R.check('0.3 知识库文档写入成功', kb.status === 200 && !!(kb.json && kb.json.ok), snip(kb));
    });

    // ======================================================================
    // 用例 3（最重要）：数据形态矩阵 —— /api/diff 的 path 必须是真的
    //   同时覆盖 v2.15.18：db/ lib/ web/ job/ 自带 b/、空格文件名、重命名、删除、二进制、空文件
    // ======================================================================
    await step('3 数据形态', async () => {
      const r = await inst.api('POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature' });
      R.check('3.0 /api/diff 不是 5xx', r.status < 500, snip(r));
      if (r.status !== 200) { R.check('3.1 /api/diff 200', false, snip(r)); return; }
      const j = r.json || {};
      state.lightFiles = j.files || [];
      state.key = j.key;
      state.totalHunks = j.totalHunks;
      const paths = state.lightFiles.map(f => f.path);

      R.check(`3.1 改动文件集合与真实仓库一致（${EXPECT.length} 个：增/删/改/重命名/二进制/空文件/权限）`,
        sameSet(paths, EXPECT), sameSet(paths, EXPECT) ? '' : { 期望: EXPECT, 实际: paths });

      const badPrefix = paths.filter(p => /^b\//.test(p));
      const badQuote = paths.filter(p => /["\\]/.test(p));
      const badSpace = paths.filter(p => /\s/.test(p) && !EXPECT.includes(p));
      R.check('3.2 路径不带 b/ 前缀、不带引号转义、不带意外空格（v2.15.18 判据）',
        !badPrefix.length && !badQuote.length && !badSpace.length, { badPrefix, badQuote, badSpace });

      const miss = paths.filter(p => run('git', ['diff', 'main...feature', '--', p], { cwd: repo.dir, env: GIT_ENV }).out.length === 0);
      R.check('3.3 每个 path 都能用 git diff -- <path> 取回内容（= 前端「加载差异」按钮的行为）',
        paths.length > 0 && miss.length === 0, { 取不回: miss });

      const emptyHunk = state.lightFiles.filter(f => (f.hunks || []).some(h => !h.id || !h.header || !(h.count > 0)));
      R.check('3.4 没有空 hunk（每个 hunk 都有 id / header / count>0）',
        emptyHunk.length === 0, emptyHunk.map(f => f.path));

      const badge = (p) => (state.lightFiles.find(f => f.path === p) || {});
      R.check('3.5 状态徽章：新增=A、删除=D、重命名=R（且 oldPath 保留）',
        badge('src/added.py').status === 'A' && badge('src/deleted.py').status === 'D' &&
        badge('lib/db/new_name.py').status === 'R' && badge('lib/db/new_name.py').oldPath === 'src/db/old_name.py',
        { added: badge('src/added.py').status, deleted: badge('src/deleted.py').status, renamed: badge('lib/db/new_name.py') });

      R.check('3.6 二进制文件标 skipped=binary（不是静默丢失）',
        badge('static/logo.png').skipped === 'binary', badge('static/logo.png'));
      R.check('3.7 空文件 / 纯权限变更标 skipped=mode-only（script.sh、src/empty.py）',
        badge('script.sh').skipped === 'mode-only' && badge('src/empty.py').skipped === 'mode-only',
        { script: badge('script.sh').skipped, empty: badge('src/empty.py').skipped });

      state.hunkPaths = state.lightFiles.filter(f => (f.hunks || []).length).map(f => f.path);
      R.check(`3.8 有 ${state.hunkPaths.length} 个文件带 hunk（含 db/lib/web/job/a b.py/重命名）`,
        state.hunkPaths.length >= 8 && state.hunkPaths.includes('a b.py') &&
        state.hunkPaths.includes('lib/db/new_name.py'), state.hunkPaths);
    });

    // ======================================================================
    // 用例 3b：/api/files 用 /api/diff 给的 path 回取 hunks（占位块不能停在「加载中…」）
    // ======================================================================
    await step('3b /api/files 回取', async () => {
      const paths = state.hunkPaths.slice(0, 40);
      R.check('3b.0 有一批 path 待回取', paths.length > 0, paths);
      const r = await inst.api('POST', '/api/files', { repo: repo.dir, base: 'main', target: 'feature', paths });
      R.check('3b.1 /api/files 不是 5xx', r.status < 500, snip(r));
      const got = (r.json && r.json.files) || {};
      const missing = paths.filter(p => !got[p] || !(got[p].hunks || []).length);
      R.check(`3b.2 ${paths.length} 个文件全部回取到 hunks（否则占位块永远「加载中…」）`,
        missing.length === 0, { 取不到: missing, 响应片段: snip(r, 200) });
      const blank = paths.filter(p => got[p] && got[p].hunks.some(h => !Array.isArray(h.lines) || h.lines.length === 0));
      R.check('3b.3 回取的 hunk 都带非空 lines（不是空 hunk 占位）', blank.length === 0, blank);
    });

    // ======================================================================
    // 用例 5：过滤（skipDirs=['docs'] + skipNonCode=true）
    //   放在前面跑：此时产物还是空的，能干净地断言 store 里没有 docs/
    // ======================================================================
    await step('5 过滤', async () => {
      const j = await startJob('/api/generate', {
        repo: repo.dir, base: 'main', target: 'feature', key: state.key,
        force: true, useKb: false, skipDirs: ['docs'], skipNonCode: true
      });
      const job = await waitJob(inst, j.jobId);
      R.check('5.0 过滤组合下说明任务正常结束（done）', job.status === 'done' && !job.error,
        { status: job.status, error: job.error, 片段: snip({ text: textOf(job) }, 300) });
      const label = await labelOf(inst, state.key);
      R.check('5.1 任务标签如实写「已跳过 2」（docs/guide.md + static/logo.png）',
        /已跳过 2/.test(label), label);
      R.check('5.2 进度里写明「按过滤规则跳过 2 个文件」',
        /按过滤规则跳过 2 个文件/.test(textOf(job)), snip({ text: textOf(job) }, 300));
      const st = await inst.api('GET', '/api/store?key=' + state.key);
      const files = Object.values((st.json && st.json.hunks) || {}).map(h => h.file);
      R.check('5.3 产物里没有 docs/guide.md（被过滤掉的文件不进入结果）',
        !files.some(f => String(f).startsWith('docs/')), [...new Set(files)]);
      R.check('5.4 产物里没有 static/logo.png（非代码文档不进入结果）',
        !files.includes('static/logo.png'), [...new Set(files)]);
      const kept = [...new Set(files)];
      R.check('5.5 未被过滤的文件照常产出说明（db/ lib/ web/ a b.py）',
        ['db/og_batches.py', 'lib/util.py', 'web/app.js', 'a b.py'].every(p => kept.includes(p)), kept);
    });

    // ======================================================================
    // 用例 1：知识库开关 useKb=false / useKb=true（v2.15.16 事故组合）
    // ======================================================================
    async function runExplain(useKb, tag) {
      const j = await startJob('/api/generate', {
        repo: repo.dir, base: 'main', target: 'feature', key: state.key,
        force: true, useKb
      });
      const job = await waitJob(inst, j.jobId);
      const txt = textOf(job);
      R.check(`1${tag}.1 说明生成 useKb=${useKb}：done 且无 error`,
        job.status === 'done' && !job.error, { status: job.status, error: job.error, 片段: snip({ text: txt }) });
      R.check(`1${tag}.2 说明生成 useKb=${useKb}：不出现假成功信号（未检查成功 / payload is not defined / TypeError）`,
        hits(txt, FORBIDDEN_COMMON).length === 0, hits(txt, FORBIDDEN_COMMON));
      R.check(`1${tag}.3 说明生成 useKb=${useKb}：没有文件级失败（生成失败 / 未产出任何说明）`,
        !/生成失败/.test(txt) && !/未产出任何说明/.test(txt), snip({ text: txt }));
      const st = await inst.api('GET', '/api/store?key=' + state.key);
      const covered = Object.keys((st.json && st.json.hunks) || {}).length;
      R.check(`1${tag}.4 说明生成 useKb=${useKb}：${state.totalHunks} 处改动全部有说明（不是部分成功）`,
        covered === state.totalHunks, { covered, total: state.totalHunks });
      if (useKb) {
        R.check('1B.5 useKb=true 时知识库真的被用到（进度出现「命中知识库」，说明 buildPrompt 走到了）',
          /命中知识库/.test(txt), snip({ text: txt }));
      }
      return job;
    }
    await step('1A 说明 useKb=false', () => runExplain(false, 'A'));
    await step('1B 说明 useKb=true', () => runExplain(true, 'B'));

    // ======================================================================
    // 用例 1c/1d + 2：发现检查 —— 知识库开关 × 评审模式
    // ======================================================================
    async function runFindings(body, tag) {
      const j = await startJob('/api/findings/generate', Object.assign({
        repo: repo.dir, base: 'main', target: 'feature', key: state.key, confirmCost: true
      }, body));
      const job = await waitJob(inst, j.jobId);
      const txt = textOf(job);
      const fs2 = job.failureSummary || {};
      R.check(`${tag}.1 检查任务 done 且无 error`, job.status === 'done' && !job.error,
        { status: job.status, error: job.error, 片段: snip({ text: txt }) });
      R.check(`${tag}.2 不出现「未检查成功」（v2.15.16 就是 32/32 全失败被显示成没问题）`,
        !/未检查成功/.test(txt), snip({ text: txt }));
      R.check(`${tag}.3 不出现 payload is not defined（v2.15.16 根因）`,
        !/payload is not defined/.test(txt), snip({ text: txt }));
      R.check(`${tag}.4 失败账目为 0（failureSummary.failed=0, unchecked=0）`,
        Number(fs2.failed) === 0 && Number(fs2.unchecked) === 0, fs2);
      R.check(`${tag}.5 每个文件都真的被检查过（进度里有一条「✓ 未发现问题」/文件）`,
        (txt.match(/✓ 未发现问题/g) || []).length >= state.hunkPaths.length,
        (txt.match(/✓ 未发现问题/g) || []).length + ' 条');
      return job;
    }
    await step('1C 检查 useKb=false', () => runFindings({ mode: 'single', useKb: false }, '1C'));
    await step('1D 检查 useKb=true', () => runFindings({ mode: 'single', useKb: true }, '1D'));
    await step('2A 检查 mode=single', () => runFindings({ mode: 'single' }, '2A'));
    await step('2B 检查 mode=parallel（主模型 + 1 个副模型）', async () => {
      await runFindings({ mode: 'parallel' }, '2B');
      const label = await labelOf(inst, state.key);
      R.check('2B.6 并行评审真的跑了 2 个评审器（标签写明「2 个评审器并行」）',
        /2 个评审器并行/.test(label), label);
    });

    // mode=agent 且本地 agent 未开启：必须是**明确报错**，不能静默成功
    await step('2C 检查 mode=agent', async () => {
      const r = await inst.api('POST', '/api/findings/generate', {
        repo: repo.dir, base: 'main', target: 'feature', key: state.key, mode: 'agent'
      });
      R.check('2C.1 mode=agent 且本地 agent 未开启：返回 400（不是 200 假成功）', r.status === 400, snip(r));
      R.check('2C.2 错误文案明确指向「本地 agent 未开启/不可用」，并给出该去哪儿开',
        !!(r.json && /本地 ?agent ?未开启|不可用/.test(r.json.error || '')) && /设置/.test((r.json || {}).error || ''),
        snip(r, 200));
      R.check('2C.3 这条路径没有入队任何任务（没有 jobId）', !(r.json && r.json.jobId), snip(r, 160));
    });

    // ======================================================================
    // 用例 4：取消 —— 慢模型 + /api/job/cancel
    // ======================================================================
    await step('4 取消', async () => {
      stub.state.delay = 900;                       // 每个文件 0.9s，才来得及点「停止」
      try {
        const j = await startJob('/api/findings/generate', {
          repo: repo.dir, base: 'main', target: 'feature', key: state.key, mode: 'single', confirmCost: true
        });
        // 等到第一个文件真的检查完（这样 failureSummary 一定已经建好，取消账目可查）
        const mid = await waitUntil(inst, j.jobId,
          (job) => (job.progress || []).some(l => /✓ 未发现问题|✗ 未检查成功/.test(String(l))), 30000);
        R.check('4.1 慢任务已经跑起来（进度里出现了第一个文件的结论）',
          !!(mid && (mid.progress || []).some(l => /✓ 未发现问题|✗ 未检查成功/.test(String(l)))),
          snip({ text: textOf(mid) }, 300));
        const c = await inst.api('POST', '/api/job/cancel', { id: j.jobId });
        R.check('4.2 /api/job/cancel 返回 200', c.status === 200 && !!(c.json && c.json.ok), snip(c));
        const job = await waitJob(inst, j.jobId, 30000);
        R.check('4.3 任务以 canceled 收尾（job.canceled=true）', job.canceled === true, { status: job.status, canceled: job.canceled });
        const fsum = job.failureSummary;
        R.check('4.4 取消时字段齐全：failureSummary 有 total / failed / unchecked 且都 ≥ 0',
          !!fsum && Number(fsum.total) >= 0 && Number(fsum.failed) >= 0 && Number(fsum.unchecked) >= 0, fsum);
        R.check('4.5 取消不能是「unchecked=0 且 failed=0」的假象（那等于宣称全部检查完了）',
          !!fsum && !(Number(fsum.unchecked) === 0 && Number(fsum.failed) === 0), fsum);
        R.check('4.6 进度里说清了「已取消 + 还剩几个文件」',
          /已取消/.test(textOf(job)) && /剩余|没检查到|未检查/.test(textOf(job)), snip({ text: textOf(job) }, 300));
      } finally {
        stub.state.delay = 0;
      }
    });

    // ======================================================================
    // 用例 6：走读旅程（最小链路收尾）—— 顺序必须覆盖全部改动，不能空
    // ======================================================================
    await step('6 走读旅程', async () => {
      const j = await startJob('/api/journey/generate', {
        repo: repo.dir, base: 'main', target: 'feature', key: state.key, confirmCost: true
      });
      const job = await waitJob(inst, j.jobId, 60000);
      const txt = textOf(job);
      R.check('6.1 旅程任务 done 且无 error', job.status === 'done' && !job.error,
        { status: job.status, error: job.error, 片段: snip({ text: txt }) });
      R.check('6.2 旅程不出现假成功/模型越界（骨架生成失败 / payload is not defined）',
        !/骨架生成失败/.test(txt) && !/payload is not defined/.test(txt), snip({ text: txt }));
      const jr = await inst.api('GET', '/api/journey?key=' + state.key);
      const order = (jr.json && jr.json.journey && jr.json.journey.order) || [];
      R.check(`6.3 旅程节点数 = 改动数（${state.totalHunks}），没有漏节点`,
        order.length === state.totalHunks, { order: order.length, total: state.totalHunks });
      R.check('6.4 旅程每个节点都有文案（t / why 非空）',
        !!jr.json && order.every(id => {
          const n = (jr.json.journey.nodes || {})[id];
          return n && String(n.t || '').trim() && String(n.why || '').trim();
        }), order.slice(0, 3));
    });

    // ======================================================================
    // 用例 7：空 diff（两个分支完全无差异）—— 这是「合法状态」，不是错误
    //   /api/diff 必须 200 + 空列表；/api/generate 必须**明确报错**而不是静默成功或 500
    // ======================================================================
    await step('7 空 diff', async () => {
      const empty = makeRepo({ 'a.txt': 'x\n' });
      try {
        const r0 = run('git', ['branch', 'feature'], { cwd: empty.dir, env: GIT_ENV });
        R.check('7.0 造出「两分支同提交」的仓库', r0.code === 0, String(r0.out).slice(0, 120));
        const r = await inst.api('POST', '/api/diff', { repo: empty.dir, base: 'main', target: 'feature' });
        R.check('7.1 空 diff：/api/diff 返回 200（空差异是合法状态，不是 4xx/5xx）', r.status === 200, snip(r));
        const j = r.json || {};
        R.check('7.2 空 diff：files 为空数组、totalHunks=0、stats.files=0',
          Array.isArray(j.files) && j.files.length === 0 && j.totalHunks === 0 &&
          !!(j.stats && j.stats.files === 0), { files: j.files, totalHunks: j.totalHunks, stats: j.stats });
        R.check('7.3 空 diff：key 照常返回（前端能建立这次比对的上下文）',
          /^[0-9a-f]{16}$/.test(String(j.key || '')), j.key);
        const g = await inst.api('POST', '/api/generate', {
          repo: empty.dir, base: 'main', target: 'feature', key: j.key, force: true
        });
        R.check('7.4 空 diff：/api/generate 明确报错（不是 500、也不是假成功入队）',
          g.status === 400 && !(g.json && g.json.jobId), snip(g));
        R.check('7.5 空 diff：错误文案说清「两个分支没有代码差异」',
          !!(g.json && /没有代码差异/.test(g.json.error || '')), snip(g, 200));
      } finally {
        empty.rm();
      }
    });

    // ======================================================================
    // 用例 8：三种「边角形态」共处一仓 —— 纯重命名（无内容改动）/ 超长单行 / CRLF
    //   纯重命名没有 hunk（只有 rename from/to），最容易被解析器丢掉 path；
    //   超长单行与 CRLF 是 diff 文本层面的边界，不能因解析而丢 hunk 或污染 path。
    // ======================================================================
    await step('8 重命名/超长行/CRLF', async () => {
      const LONG = 'A'.repeat(200000);                 // 单行 200k 字符
      const edge = makeRepo({
        'src/web/old_name.js': 'export const a = 1;\nexport const b = 2;\n',
        'lib/long_line.py': 'x = 1\n',
        'web/crlf.js': 'const a = 1;\nconst b = 2;\n'
      });
      try {
        const g = (args) => {
          const r = run('git', args, { cwd: edge.dir, env: GIT_ENV });
          if (r.code !== 0) throw new Error('git ' + args.join(' ') + '：' + String(r.out).slice(0, 160));
          return r.out;
        };
        const w = (rel, content) => {
          const p = path.join(edge.dir, rel);
          fs.mkdirSync(path.dirname(p), { recursive: true });
          fs.writeFileSync(p, content);
        };
        g(['checkout', '-q', '-b', 'feature']);
        // 1) 纯重命名：内容一字不改 → git 只给 similarity 100% + rename from/to，没有任何 hunk
        fs.mkdirSync(path.join(edge.dir, 'lib/web'), { recursive: true });
        g(['mv', 'src/web/old_name.js', 'lib/web/new_name.js']);
        // 2) 超长单行（改一行）
        w('lib/long_line.py', 'x = 2\ny = "' + LONG + '"\n');
        // 3) CRLF 换行
        w('web/crlf.js', 'const a = 1;\r\nconst b = 2;\r\nconst c = 3;\r\n');
        g(['add', '-A']);
        g(['commit', '-q', '-m', 'edge']);
        g(['checkout', '-q', 'main']);

        const WANT = ['lib/web/new_name.js', 'lib/long_line.py', 'web/crlf.js'];
        const r = await inst.api('POST', '/api/diff', { repo: edge.dir, base: 'main', target: 'feature' });
        R.check('8.1 边角形态：/api/diff 不是 5xx', r.status < 500, snip(r));
        const files = (r.json && r.json.files) || [];
        const paths = files.map(f => f.path);
        R.check('8.2 边角形态：三条路径都解析成真实路径（纯重命名不丢 path）',
          sameSet(paths, WANT), { 期望: WANT, 实际: paths });

        const byPath = {};
        for (const f of files) byPath[f.path] = f;
        const ren = byPath['lib/web/new_name.js'] || {};
        R.check('8.3 纯重命名（内容未改）：status=R、oldPath 保留、且无 hunk → skipped=mode-only',
          ren.status === 'R' && ren.oldPath === 'src/web/old_name.js' &&
          (ren.hunks || []).length === 0 && ren.skipped === 'mode-only',
          { status: ren.status, oldPath: ren.oldPath, hunks: (ren.hunks || []).length, skipped: ren.skipped });

        const miss = WANT.filter(p => run('git', ['diff', 'main...feature', '--', p], { cwd: edge.dir, env: GIT_ENV }).out.length === 0);
        R.check('8.4 边角形态：三条路径都能 git diff -- <path> 取回（纯重命名也算有 diff）',
          miss.length === 0, miss);

        const longF = byPath['lib/long_line.py'] || {};
        const crlfF = byPath['web/crlf.js'] || {};
        R.check('8.5 超长单行（200k 字符）：hunk 没被丢掉',
          (longF.hunks || []).length >= 1, { hunks: (longF.hunks || []).length });
        R.check('8.6 CRLF 文件：hunk 没被丢掉',
          (crlfF.hunks || []).length >= 1, { hunks: (crlfF.hunks || []).length });

        const back = await inst.api('POST', '/api/files', {
          repo: edge.dir, base: 'main', target: 'feature', paths: ['lib/long_line.py', 'web/crlf.js']
        });
        const got = (back.json && back.json.files) || {};
        const longOk = !!(got['lib/long_line.py'] && (got['lib/long_line.py'].hunks || []).length &&
          got['lib/long_line.py'].hunks.some(h => (h.lines || []).some(l => l.length > 100000)));
        const crlfOk = !!(got['web/crlf.js'] && (got['web/crlf.js'].hunks || []).length &&
          got['web/crlf.js'].hunks.some(h => (h.lines || []).some(l => l.startsWith('+'))));
        R.check('8.7 超长单行回取到 /api/files 时内容完整（>100k 字符的行还在）', longOk, snip(back, 200));
        R.check('8.8 CRLF 文件回取到 /api/files 时仍是合法 hunk（行以 + 开头）', crlfOk, snip(back, 200));
      } finally {
        edge.rm();
      }
    });

    // ======================================================================
    // 收尾：全程不该出现 5xx / 模型侧被静默吞掉的异常
    // ======================================================================
    await step('9 收尾', async () => {
      const log = inst.log();
      R.check('9.1 服务端日志里没有未处理异常（[api] 未处理异常）',
        !/未处理异常/.test(log), log.split('\n').filter(l => /未处理异常/.test(l)).slice(0, 3));
      R.check('9.2 假模型确实被调用过（不是「没配模型也绿」）', stub.state.calls > 0, stub.state.calls);
    });
  } finally {
    if (inst) inst.stop();
    if (repo) repo.rm();
    if (stub) await stub.close();
  }

  process.exit(R.done() ? 1 : 0);
})().catch(e => {
  console.error('矩阵执行失败：', e && e.stack || e);
  process.exit(1);
});
