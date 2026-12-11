// test/findings_fail_test.js —— v2.16.0：AI 检查「假成功」与「不说原因」修复
// 用户反馈（真实截图）：32/32 个文件全部失败，界面却是
//   ⚠ 评审器失败（不影响其他评审器）：deepseek-v4.1-flash-local、本地 agent（主）
//   ✓ 未发现问题
//   ... 完成：新增 0 条发现；32/32 个文件失败，可重试
// 三个缺陷：
//   1. final 为空就报「✓ 未发现问题」，而此刻两个评审器全都抛了异常（失败被显示成通过）；
//   2. detectFile 的 rejected 分支只记 label，把 r.reason 丢掉 —— 界面上说不出「为什么失败」；
//   3. 结尾只说「N/N 个文件失败，可重试」，不写失败类型，也不告诉用户该去改什么。
// 本用例覆盖（零依赖：假 llm + 假 agent + 内存 artifacts）：
//   1. 两个评审器都抛异常 → 没有「✓ 未发现问题」，有「✗ 未检查成功（2/2 评审器失败）」+ 归类文案，
//      job.failedPaths 含该文件、failureSummary.failed===1
//   2. 一个成功一个失败 → 「⚠ 部分评审器失败」，成功侧「未发现问题」照常出现，该文件不算失败
//   3. 错误里带 sk-live-xxx / Bearer abcdefg → 进度、failureSummary、meta 里都看不到原文（脱敏）
//   4. 全成功 → 完成播报与旧文案逐字一致，failedPaths 为空数组
//   5. classifyError / redactErr 单元
//   6. 文件级失败不删该文件的旧发现（截图里「旧发现未被改动」必须属实）
// 运行：node test/findings_fail_test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeRepo } = require('../../tests/lib/harness');
const { LocalFsArtifactStore } = require('../src/storage/artifactStore');
const { createKb } = require('../src/engine/kb');
const { createApi } = require('../src/http/api');
const { decorateHunks, parseUnifiedDiff } = require('../src/core/diffparse');
const { createDetector, classifyError, redactErr } = require('../src/engine/detector');

let pass = 0, fail = 0;
async function ok(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + (e.message || e)); }
}

// 单文件 1 处改动
const DIFF1 = [
  'diff --git a/src/a.js b/src/a.js',
  'index 1111111..2222222 100644',
  '--- a/src/a.js',
  '+++ b/src/a.js',
  '@@ -1,3 +1,4 @@',
  ' function add(a, b) {',
  '-  return a + b;',
  '+  return a + b + 1;',
  ' }',
  '+module.exports = { add };',
  ''
].join('\n');

// 两个文件各 1 处改动（用来验证「原因 ×N」的计数与多路径汇总）
const DIFF2 = [
  'diff --git a/src/a.js b/src/a.js',
  '--- a/src/a.js',
  '+++ b/src/a.js',
  '@@ -1,2 +1,2 @@',
  '-const a = 1;',
  '+const a = 2;',
  'diff --git a/src/b.js b/src/b.js',
  '--- a/src/b.js',
  '+++ b/src/b.js',
  '@@ -1,2 +1,2 @@',
  '-const b = 1;',
  '+const b = 2;',
  ''
].join('\n');

function memArtifacts(initial) {
  let mem = initial === undefined ? null : initial;
  return {
    current: () => mem,
    loadReview: async () => (mem == null ? null : JSON.parse(JSON.stringify(mem))),
    saveReview: async (k, s) => { mem = JSON.parse(JSON.stringify(s)); },
    loadKb: async () => ({ docs: [] })
  };
}

// 假环境：1 个模型评审器 + 1 个主 agent 评审器（parallel 模式 → 2/2 评审器）
function mkDetector(opts) {
  const o = opts || {};
  const art = o.art || memArtifacts();
  const calls = { model: 0, agent: 0 };
  let handler = null;
  createDetector({
    artifacts: art,
    llm: {
      loadSettings: () => ({ arbitratorEnabled: false, ...o.settings }),
      reviewModelsInUse: () => [{
        name: 'deepseek-v4.1-flash-local', provider: 'custom',
        endpoint: 'http://127.0.0.1:1/v1', model: 'deepseek-v4.1-flash-local', apiKey: 'sk-live-TESTSECRET0001'
      }],
      llmChatWith: async (cfg, msgs) => { calls.model++; return o.chat(cfg, msgs); },
      llmChat: async (msgs) => { calls.model++; return o.chat(null, msgs); }
    },
    kb: o.kb || { buildBlock: async () => ({ block: '', used: 0 }) },
    queue: { on: (t, h) => { if (t === 'findings') handler = h; } },
    rules: null,
    agent: {
      reviewAgentsInUse: () => [],
      mainRunner: () => ({ label: '本地 agent（主）', cfg: { bridgeUrl: 'http://127.0.0.1:9', options: {} } }),
      agentExplainWith: async (cfg, payload) => { calls.agent++; return { answer: await o.agentChat(payload) }; },
      ...o.agent
    }
  });
  return { handler, art, calls };
}

function mkJob(diffText) {
  return { payload: { repo: null, base: 'b', target: 't', key: 'k1', useKb: false, mode: 'parallel', diffText } };
}

async function run(handler, job) {
  const logs = [];
  await handler(job, { report: l => logs.push(l), touch: () => {}, isCanceled: () => false });
  return logs;
}

(async () => {
  console.log('AI 检查失败展示测试（v2.16.0）');

  await ok('同一文件按批记录实际成功的评审器；仅重试降级批，正常批调用零次', async () => {
    const diff = DIFF1 + '\n@@ -20 +20 @@\n-old2\n+changed2\n@@ -40 +40 @@\n-old3\n+changed3\n';
    const { decorateHunks, parseUnifiedDiff } = require('../src/core/diffparse');
    const { retryHunkIds } = require('../public/retry-scope');
    const files = decorateHunks(parseUnifiedDiff(diff));
    const ids = files[0].hunks.map(h => h.id);
    assert.equal(ids.length, 3);
    const prompts = [];
    let failLast = true;
    const { handler, art } = mkDetector({
      chat: async (_cfg, messages) => { prompts.push(messages.at(-1).content); return '{"findings":[]}'; },
      agentChat: async p => {
        prompts.push(p.diffText);
        if (failLast && p.diffText.includes('changed3')) throw Error('agent unavailable');
        return '{"findings":[]}';
      }
    });
    await run(handler, mkJob(diff));
    assert.deepStrictEqual(art.current().findingStates, {
      [ids[0]]: 'fresh', [ids[1]]: 'fresh', [ids[2]]: 'degraded'
    });
    const job = mkJob(diff);
    job.payload.hunkIds = retryHunkIds(files, art.current(), 'findings');
    assert.deepStrictEqual(job.payload.hunkIds, [ids[2]]);
    job.payload.missingOnly = true;
    prompts.length = 0;
    failLast = false;
    await run(handler, job);
    assert.equal(prompts.length, 2);
    assert.ok(prompts.every(p => p.includes('changed3') && !p.includes('changed2')));
    assert.deepStrictEqual(retryHunkIds(files, art.current(), 'findings'), []);
    prompts.length = 0;
    await run(handler, { payload: { ...mkJob(diff).payload, hunkIds: ids, missingOnly: true } });
    assert.equal(prompts.length, 0, '排队期间已检查成功的改动不再调用评审器');
  });

  // ---------- 1. 两个评审器都抛异常：不许显示成「未发现问题」 ----------
  await ok('两个评审器都抛异常：显示「✗ 未检查成功（2/2 评审器失败）」+ 归类原因，不显示「✓ 未发现问题」', async () => {
    const { handler, art } = mkDetector({
      chat: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:11434'); },
      agentChat: async () => { throw new Error('LLM 请求超时（240s），请检查端点连通性'); }
    });
    const job = mkJob(DIFF1);
    const logs = await run(handler, job);

    assert.ok(!logs.some(l => String(l).includes('✓ 未发现问题')),
      '全部评审器失败时绝不能显示「✓ 未发现问题」，实际：' + logs.join(' | '));
    const line = logs.find(l => String(l).includes('未检查成功'));
    assert.ok(line, '应有一行「✗ 未检查成功」，实际：' + logs.join(' | '));
    assert.strictEqual(line,
      '  ✗ 未检查成功（2/2 评审器失败）：deepseek-v4.1-flash-local — 连不上端点；本地 agent（主） — 请求超时',
      '进度行应写明每个评审器的失败原因，实际：' + line);

    assert.deepStrictEqual(job.failedPaths, ['src/a.js'], 'failedPaths 应含失败文件');
    assert.ok(job.failureSummary, '应有 failureSummary');
    assert.strictEqual(job.failureSummary.total, 1);
    assert.strictEqual(job.failureSummary.failed, 1);
    assert.strictEqual(job.failureSummary.reasons.length, 2, '两个评审器应归类出两条原因：' + JSON.stringify(job.failureSummary.reasons));
    assert.deepStrictEqual(job.failureSummary.reasons.map(r => r.code).sort(), ['net', 'timeout']);
    // 每个原因各命中 1 个文件、各来自 1 个评审器（count 是文件数口径）
    for (const r of job.failureSummary.reasons) {
      assert.strictEqual(r.count, 1, '每个原因命中 1 个文件：' + JSON.stringify(r));
      assert.strictEqual(r.runners.length, 1, 'runners 应有 1 个评审器：' + JSON.stringify(r));
    }
    assert.strictEqual(job.failureSummary.reasons.find(r => r.code === 'net').runners[0], 'deepseek-v4.1-flash-local');
    assert.strictEqual(job.failureSummary.reasons.find(r => r.code === 'timeout').runners[0], '本地 agent（主）');
    assert.ok(/^全部 1 个文件未检查成功：/.test(job.error || ''), 'job.error 应说明全部失败与原因，实际：' + job.error);
    assert.ok(String(job.error).includes('连不上端点'), 'job.error 应含归类原因：' + job.error);

    // 落盘：刷新页面后还能看到「上次检查为何失败」
    const meta = (art.current() || {}).meta || {};
    assert.ok(meta.findingsFailures, 'meta.findingsFailures 应落盘');
    assert.strictEqual(meta.findingsFailures.failed, 1);
    assert.strictEqual(meta.findingsFailures.files[0].path, 'src/a.js');
  });

  // ---------- 2. 一个成功一个失败：部分失败，不算文件级失败 ----------
  await ok('一个成功一个失败：显示「⚠ 部分评审器失败」，成功侧照常「✓ 未发现问题」，不算失败文件', async () => {
    const { handler } = mkDetector({
      chat: async () => '{"findings":[]}',
      agentChat: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:8790'); }
    });
    const job = mkJob(DIFF1);
    const logs = await run(handler, job);

    const part = logs.find(l => String(l).includes('部分评审器失败'));
    assert.ok(part, '应有「⚠ 部分评审器失败」，实际：' + logs.join(' | '));
    assert.strictEqual(part, '  ⚠ 部分评审器失败：本地 agent（主） — 连不上端点',
      '部分失败行应带原因，实际：' + part);
    assert.ok(logs.some(l => l === '  ✓ 未发现问题'), '成功侧零发现应照常报「✓ 未发现问题」：' + logs.join(' | '));
    assert.ok(!logs.some(l => String(l).includes('未检查成功')), '部分失败不是文件级失败');
    assert.deepStrictEqual(job.failedPaths, [], '部分失败不算 failed 文件');
    assert.strictEqual(job.failureSummary.failed, 0);
    assert.ok(!job.error, '部分失败不设 job.error，实际：' + job.error);
    assert.strictEqual(job.partial, undefined, '未检查成功数为 0 时不设 partial');
  });

  // ---------- 3. 错误里带凭据：一律打码 ----------
  await ok('错误信息带 sk-live-xxx / Bearer abcdefg：进度、failureSummary、meta 都不出现原文', async () => {
    const { handler, art } = mkDetector({
      chat: async () => {
        throw new Error('LLM HTTP 401：Invalid API key sk-live-9f8e7d，header Authorization: Bearer abcdefg');
      },
      agentChat: async () => {
        throw new Error('桥接拒绝请求 HTTP 401：x-gde-token=Bearer abcdefg (key sk-live-abcdef99)');
      }
    });
    const job = mkJob(DIFF2);
    const logs = await run(handler, job);

    const seen = [logs.join('\n'), JSON.stringify(job.failureSummary || {}), String(job.error || ''),
      JSON.stringify(((art.current() || {}).meta || {}).findingsFailures || {})].join('\n');
    for (const secret of ['sk-live', 'abcdefg', '9f8e7d', 'abcdef99']) {
      assert.ok(!seen.includes(secret), '凭据「' + secret + '」不应出现在界面文案或落盘汇总里：' + seen);
    }
    assert.deepStrictEqual(job.failedPaths, ['src/a.js', 'src/b.js'], '两个文件都应记入 failedPaths：' + JSON.stringify(job.failedPaths));
    assert.strictEqual(job.failureSummary.failed, 2);
    assert.strictEqual(job.failureSummary.reasons.length, 1, '四个 401 应归为同一条原因：' + JSON.stringify(job.failureSummary.reasons));
    assert.strictEqual(job.failureSummary.reasons[0].code, 'auth');
    // count 口径 = 因此原因失败的「文件数」（2 个文件 × 2 评审器同因 → 2，不是 4）
    assert.strictEqual(job.failureSummary.reasons[0].count, 2, '同一文件多评审器同因只算 1 个文件');
    assert.deepStrictEqual(job.failureSummary.reasons[0].runners,
      ['deepseek-v4.1-flash-local', '本地 agent（主）'], 'runners 应列出撞到该原因的评审器');
    assert.ok(logs.some(l => String(l).includes('鉴权失败')), '进度里应能看到归类后的原因：' + logs.join(' | '));
    assert.ok(logs.some(l => /2\/2 个文件未检查成功（原因：鉴权失败（Key 无效或无权限） ×2）/.test(l)),
      '完成播报应写明失败数 + 原因与文件数：' + logs.join(' | '));
  });

  // ---------- 4. 全成功：文案逐字不变，零噪音 ----------
  await ok('全成功：完成播报逐字不变，failedPaths 为空数组，无 failureSummary 噪音', async () => {
    const { handler, art } = mkDetector({
      chat: async () => '{"findings":[]}',
      agentChat: async () => '{"findings":[]}'
    });
    const job = mkJob(DIFF1);
    const logs = await run(handler, job);

    assert.ok(logs.some(l => l === '  ✓ 未发现问题'), '全成功零发现应报「✓ 未发现问题」：' + logs.join(' | '));
    const done = logs.find(l => String(l).startsWith('完成：'));
    assert.strictEqual(done,
      '完成：新增 0 条发现；当前待处理 blocker=0 major=0 minor=0 info=0（采纳/驳回在「评审发现」面板操作）',
      '全成功时完成播报必须与旧文案逐字一致，实际：' + done);
    assert.deepStrictEqual(job.failedPaths, []);
    // unchecked：当场路径也要给出「还有几个文件没检查到」的精确值（跑完 = 0）
    // v2.27：job.failureSummary 新增 canceled —— 当场也能分清「被用户停止」与「跑完但全失败」，
    // 否则并行下（点停止时多个文件在飞一起抛错）会显示成「检查未成功」，用户以为模型坏了。
    assert.deepStrictEqual(job.failureSummary, { total: 1, failed: 0, unchecked: 0, canceled: false, reasons: [] });
    assert.ok(!job.error, '全成功不设 job.error');
    // 成功一轮必须把落盘汇总翻成 failed:0 —— 否则前端刷新后仍会挂上一轮的失败面板
    const meta = (art.current() || {}).meta || {};
    assert.ok(meta.findingsFailures, '成功一轮也应刷新 meta.findingsFailures');
    assert.strictEqual(meta.findingsFailures.failed, 0);
    assert.deepStrictEqual(meta.findingsFailures.reasons, []);
    // 上一轮「被停止」的标记必须被清掉，否则刷新后会把成功的一轮读成「中途取消」
    assert.strictEqual(meta.findingsFailures.canceled, false);
    assert.strictEqual(meta.findingsFailures.unchecked, 0);
  });

  // ---------- 7. 中途取消：已发生的失败要带住（含落盘，供刷新后水合） ----------
  await ok('中途取消：job 与 meta 都保留取消前已失败的目录（刷新后不退回「没有发现问题」）', async () => {
    const { handler, art } = mkDetector({
      chat: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:11434'); },
      agentChat: async () => { throw new Error('LLM 请求超时'); }
    });
    const job = mkJob(DIFF2);
    const logs = [];
    let checks = 0;  // 第 1 个文件正常跑（失败），第 2 个文件前取消
    await handler(job, {
      report: l => logs.push(l), touch: () => {},
      isCanceled: () => (checks++ >= 1)
    });

    assert.deepStrictEqual(job.failedPaths, ['src/a.js'], '取消前已失败的文件要留在 failedPaths');
    assert.strictEqual(job.failureSummary.total, 2, 'total 是本次要检查的文件数');
    assert.strictEqual(job.failureSummary.failed, 1);
    assert.strictEqual(job.failureSummary.unchecked, 1, '当场就要给出没跑到的文件数（不必等刷新）');
    assert.strictEqual(job.failureSummary.reasons[0].code, 'net');
    assert.ok(logs.some(l => /已取消：剩余 1 个文件未检查/.test(l)), '取消播报应保留：' + logs.join(' | '));

    const meta = (art.current() || {}).meta || {};
    assert.ok(meta.findingsFailures, '取消也要落盘失败汇总（前端刷新后靠它水合面板）');
    assert.strictEqual(meta.findingsFailures.failed, 1);
    assert.deepStrictEqual(meta.findingsFailures.files.map(x => x.path), ['src/a.js']);
    // 刷新后必须还能说出「被停止 + 还有几个没检查到」。没有这两个标记时，failed=0 的取消
    // 会被前端读成「N 个文件都检查过了，本次没有发现问题」—— 同一类假象换个触发路径。
    assert.strictEqual(meta.findingsFailures.canceled, true, '取消必须落盘 canceled 标记');
    assert.strictEqual(meta.findingsFailures.unchecked, 1, '未检查到的文件数 = 总数 - 已处理');
  });

  // ---------- 8. 取消但零失败（慢模型下点停止）：不许落成「全检查过了」 ----------
  await ok('取消且 failed=0：meta 仍标明 canceled 与未检查数（防止刷新后谎称「都检查过了」）', async () => {
    const { handler, art } = mkDetector({
      chat: async () => '{"findings":[]}',
      agentChat: async () => '{"findings":[]}'
    });
    const job = mkJob(DIFF2);
    let checks = 0;
    await handler(job, { report: () => {}, touch: () => {}, isCanceled: () => (checks++ >= 1) });

    assert.deepStrictEqual(job.failedPaths, [], '没有文件真失败时 failedPaths 为空');
    assert.strictEqual(job.failureSummary.failed, 0);
    assert.strictEqual(job.failureSummary.total, 2);
    assert.strictEqual(job.failureSummary.unchecked, 1, 'job 上也要有精确的未检查数，别让前端只能含糊说「可能还没检查到」');
    const meta = (art.current() || {}).meta || {};
    assert.strictEqual(meta.findingsFailures.canceled, true, 'failed=0 的取消也必须留 canceled 标记');
    assert.strictEqual(meta.findingsFailures.unchecked, 1, '还有 1 个文件没检查到');
  });

  // ---------- 5. 归类与脱敏单元 ----------
  await ok('classifyError：ECONNREFUSED / 401 / 429 / timeout / not valid JSON 归类正确', async () => {
    const cases = [
      ['connect ECONNREFUSED 127.0.0.1:11434', 'net'],
      ['socket hang up', 'net'],
      ['LLM HTTP 401：Unauthorized', 'auth'],
      ['LLM HTTP 403：forbidden', 'auth'],
      ['LLM HTTP 404：model_not_found', 'notfound'],
      ['LLM HTTP 429：Too Many Requests', 'ratelimit'],
      ['LLM HTTP 502：Bad Gateway', 'server'],
      ['LLM 请求超时（240s），请检查端点连通性', 'timeout'],
      ['桥接进程已启动但没响应，详情见 data/bridge.log', 'agent'],
      ['模型端点返回的 JSON 解析失败：not valid JSON', 'contract'],
      ['莫名其妙的一句话', 'other']
    ];
    for (const [msg, code] of cases) {
      const got = classifyError(msg);
      assert.strictEqual(got.code, code, '「' + msg + '」应归类为 ' + code + '，实际 ' + got.code);
      assert.ok(got.text && typeof got.text === 'string', '应带中文文案：' + JSON.stringify(got));
    }
    assert.strictEqual(classifyError('connect ECONNREFUSED 127.0.0.1:1').text, '连不上端点');
  });

  await ok('redactErr：sk- / Bearer / token= / apiKey= 打码，并截断到 120 字', async () => {
    const out = redactErr('key sk-live-abc123 header Bearer abcdefg token=zzz9 apiKey=qqq7');
    for (const secret of ['abc123', 'abcdefg', 'zzz9', 'qqq7']) {
      assert.ok(!out.includes(secret), '应打码「' + secret + '」，实际：' + out);
    }
    assert.ok(out.includes('***'), '应出现打码占位：' + out);
    const long = redactErr('x'.repeat(500));
    assert.ok(long.length <= 121, '应截断到 120 字左右，实际 ' + long.length);
  });

  // ---------- 6. 文件级失败不删旧发现 ----------
  await ok('文件级失败：该文件的旧发现不被改动（进度承诺「旧发现未被改动」必须属实）', async () => {
    const art = memArtifacts();
    // 第一轮：正常产出 1 条发现
    const good = mkDetector({ art, chat: async () => '{"findings":[]}', agentChat: async () => '{"findings":[]}' });
    await run(good.handler, mkJob(DIFF1));
    const ids = Object.keys(((art.current() || {}).findings) || {});
    assert.strictEqual(ids.length, 0, '空发现时没有旧发现可测');

    // 第一轮改成有发现：直接用合法 finding 覆盖
    const hunkId = Object.keys(((art.current() || {}).contexts) || {})[0];
    assert.ok(hunkId, '应已落盘 contexts 拿到 hunkId');
    const seeded = JSON.parse(JSON.stringify(art.current()));
    seeded.findings = { [hunkId]: [{ hunkId, severity: 'major', category: 'bug', confidence: 'high', title: '旧发现', description: 'd', suggestion: 's', status: 'draft', detectedBy: 'model' }] };
    await art.saveReview('k1', seeded);

    // 第二轮：两个评审器全抛异常 → 该文件的旧发现必须原样还在
    const bad = mkDetector({
      art,
      chat: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:11434'); },
      agentChat: async () => { throw new Error('LLM 请求超时'); }
    });
    await run(bad.handler, mkJob(DIFF1));
    const after = (art.current() || {}).findings || {};
    assert.ok(after[hunkId] && after[hunkId].length === 1, '文件级失败不应删除旧发现，实际：' + JSON.stringify(after));
    assert.strictEqual(after[hunkId][0].title, '旧发现');
  });

  await ok('Q4/Q6 检测回包只能创建草稿；限额仅用于本轮新发现；旧处置与复核记录原样重读', async () => {
    const repo = makeRepo({ 'src/a.js': 'old\n', 'src/b.js': 'old\n' }, {
      change: { files: { 'src/a.js': 'new A\n', 'src/b.js': 'new B\n' } }
    });
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-findings-'));
    try {
      const art = new LocalFsArtifactStore(data);
      const key = art.storeKey(repo.dir, 'main', 'feature');
      const base = { repo: repo.dir, key, base: 'main', target: 'feature', mode: 'single' };
      const files = decorateHunks(parseUnifiedDiff(repo.git('diff', 'main...feature')));
      const [oldId, newId] = files.map(f => f.hunks[0].id);
      let empty = false;
      const verified = [];
      const { handler } = mkDetector({ art, settings: { verify: { verifier: { type: 'agent', agent: 'proof' }, maxPerRun: 1 } },
        chat: async (_cfg, msgs) => {
          const id = msgs.at(-1).content.match(/\[HUNK_ID\] ([0-9a-f]{8})/)[1];
          return JSON.stringify({ findings: empty ? [] : [{ hunkId: id, severity: 'major', category: 'bug',
            title: '发现-' + id, status: 'dismissed', actedBy: 'generator', verification: { status: 'confirmed' },
            suppressed: { by: 'generator' }, foundAt: 'generator-clock', detectedBy: 'generator-label' }] });
        },
        agent: {
          agentToolEntries: () => [{ id: 'proof', kind: 'agent', cfg: { enabled: true }, label: '复核' }],
          aiAnswer: async ({ agentPayload }) => {
            verified.push(agentPayload.filePath);
            return { via: 'agent', answer: JSON.stringify({ status: 'refuted',
              counter: [{ source: agentPayload.filePath + ':1', text: '已有保护条件' }] }) };
          }
        }
      });
      const check = async opts => {
        const job = { payload: { ...base, ...opts } };
        await run(handler, job);
        assert.ok(!job.error, job.error);
        return art.loadReview(key);
      };
      // 先用真实检测、自动复核及持久化生成一份上一轮产物。
      await check({ paths: ['src/a.js'], autoVerify: true });
      assert.deepStrictEqual(verified.splice(0), ['src/a.js']);
      const api = createApi({ artifacts: art, config: {}, auth: { enabled: true }, trigger: {} });
      const url = '/api/findings/act';
      const response = { writeHead(code) { this.status = code; }, end() {} };
      await api.handleApi({ method: 'POST', url }, response, url, { key, hunkId: oldId, index: 0, action: 'dismiss' },
        { role: 'owner', username: 'reviewer' });
      assert.equal(response.status, 200);
      const oldStore = art.loadReview(key);
      const historical = oldStore.findings[oldId][0];
      assert.equal(historical.status, 'dismissed');
      assert.equal(historical.actedBy, 'reviewer');
      assert.ok(historical.actedAt && historical.verification.timeline.length && historical.suppressed);
      const drafts = Array.from({ length: 10 }, (_, i) => ({ hunkId: oldId, status: 'draft',
        severity: 'minor', confidence: 'low', category: 'bug', title: '旧草稿 ' + i }));
      oldStore.findings[oldId].push(...drafts);
      art.saveReview(key, oldStore);
      const first = await check({ paths: ['src/b.js'] });
      const fresh = first.findings[newId][0];
      assert.equal(fresh.status, 'draft');
      assert.equal(fresh.actedBy, undefined);
      assert.equal(fresh.suppressed, undefined);
      assert.equal(fresh.verification, undefined);
      assert.notEqual(fresh.foundAt, 'generator-clock');
      assert.notEqual(fresh.detectedBy, 'generator-label');
      for (const scope of [{ paths: ['src/b.js'] }, { hunkIds: [newId] }, { via: 'webhook', hunkIds: [newId] }]) {
        const out = await check({ ...scope, autoVerify: true });
        assert.deepStrictEqual(verified.splice(0), ['src/b.js']);
        assert.deepStrictEqual(out.findings[oldId], first.findings[oldId]);
        assert.deepStrictEqual(out.findings[oldId][0], historical);
      }
      empty = true;
      const out = await check({ hunkIds: [newId], autoVerify: true });
      assert.equal(out.findingStates[newId], 'fresh');
      assert.ok(!out.findings[newId]?.length);
      assert.deepStrictEqual(verified, []);
      assert.deepStrictEqual(out.findings[oldId], first.findings[oldId]);
    } finally {
      repo.rm();
      fs.rmSync(data, { recursive: true, force: true });
    }
  });

  await ok('Q7 检查用选中分支的同路径文档；关闭知识库仍可读作者背景', async () => {
    const repo = makeRepo({ 'policy.js': 'old\n' }, { change: { files: { 'policy.js': 'new\n' } } });
    try {
      const art = memArtifacts();
      const docs = ['feature', 'main'].map(branch => ({ sourceId: 'kb1', branch, name: 'rules/docs/policy.md',
        relPath: 'docs/policy.md', content: branch === 'feature' ? 'policy ALLOW' : 'policy DENY' }));
      let loads = 0;
      art.loadKb = async () => { loads++; return { docs }; };
      const snapshots = [];
      const { handler } = mkDetector({ art, kb: createKb(art), agentChat: async p => {
        const dir = path.join(p.repoPath, '.argus');
        const doc = path.join(dir, 'kb/rules/docs/policy.md');
        snapshots.push({ index: fs.readFileSync(path.join(dir, 'README.md'), 'utf8'),
          intent: fs.readFileSync(path.join(dir, 'intent.md'), 'utf8'), body: fs.existsSync(doc) && fs.readFileSync(doc, 'utf8'),
          prompt: p.question });
        return '{"findings":[]}';
      } });
      for (const branch of ['feature', 'main', null]) {
        const before = loads;
        const job = { payload: { repo: repo.dir, base: 'main', target: 'feature', key: path.basename(repo.dir),
          mode: 'agent', useKb: !!branch, kbBranchMap: { kb1: branch || 'feature' }, intentRaw: '作者背景' } };
        await run(handler, job);
        assert.ok(!job.error, job.error);
        const { body, index, prompt, intent } = snapshots.at(-1);
        assert.equal(intent, '作者背景');
        if (branch) {
          const selected = docs.find(d => d.branch === branch);
          assert.equal(body, selected.content);
          assert.equal(index.split('kb/rules/docs/policy.md').length, 2);
          assert.ok(prompt.includes(selected.content) && !prompt.includes(docs.find(d => d !== selected).content));
        } else {
          assert.equal(loads, before);
          assert.equal(body, false);
          assert.ok(!index.includes('policy.md') && !prompt.includes('policy ALLOW') && !prompt.includes('policy DENY'));
        }
      }
      assert.equal(snapshots.length, 3);
    } finally { repo.rm(); }
  });

  // ---------- 7. 勾了「用知识库」时不许炸（v2.15.16 回归） ----------
  // 真实报障：设置里连通性测试全正常，但运行 AI 检查 32/32 文件失败，日志清一色
  // `test_xxx.py 检查失败：payload is not defined`。
  // 根因是 buildPrompt 里引用了 runHandler 的局部变量 payload —— 只要 useKb=true 就 ReferenceError，
  // 跟模型/网络毫无关系。这条用例锁死「开知识库也能跑通，且分支方案确实传到了 kb.buildBlock」。
  await ok('开知识库（useKb=true）不炸：不出现 payload is not defined，且 branchMap 传到 buildBlock', async () => {
    const seen = [];
    const { handler } = mkDetector({
      chat: async () => JSON.stringify({ findings: [] }),
      agentChat: async () => JSON.stringify({ findings: [] }),
      kb: { buildBlock: async (repo, query, topN, opts) => { seen.push({ repo, topN, opts }); return { block: '【知识库片段】x', used: 1 }; } }
    });
    const job = mkJob(DIFF1);
    job.payload.repo = '/tmp/argus-fake-repo';           // 非 gitlab-mr 才走知识库
    job.payload.useKb = true;
    job.payload.kbBranchMap = { src1: 'feature' };
    const logs = await run(handler, job);
    const all = logs.join('\n');
    assert.ok(!/payload is not defined/.test(all), '不该再出现 ReferenceError：' + all.slice(0, 200));
    assert.ok(!/未检查成功/.test(all), '开知识库不该导致文件级失败：' + all.slice(0, 300));
    assert.ok(seen.length >= 1, 'kb.buildBlock 应该被调用（每个文件一次）');
    assert.deepStrictEqual(seen[0].opts, { branchMap: { src1: 'feature' } }, '分支方案必须传给 buildBlock，实际 ' + JSON.stringify(seen[0].opts));
    assert.strictEqual(seen[0].repo, '/tmp/argus-fake-repo');
  });

  console.log(`\n结果：${pass} 通过，${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常：', e); process.exit(1); });
