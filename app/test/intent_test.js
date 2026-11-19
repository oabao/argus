// test/intent_test.js —— v2.10.0「本次改动背景（intent）」注入：说明与检查都必须带上
// node test/intent_test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { createExplainer } = require('../src/engine/explainer');
const { createDetector } = require('../src/engine/detector');
const { createIntentPreparer, INTENT_LIMIT } = require('../src/engine/intent');

let pass = 0, fail = 0;
async function ok(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + (e.message || e)); }
}

function memArtifacts(initial) {
  let mem = initial;
  return {
    current: () => mem,
    loadReview: async () => (mem == null ? null : JSON.parse(JSON.stringify(mem))),
    saveReview: async (k, s) => { mem = JSON.parse(JSON.stringify(s)); }
  };
}

const DIFF = [
  'diff --git a/src/a.js b/src/a.js',
  '--- a/src/a.js',
  '+++ b/src/a.js',
  '@@ -1,2 +1,2 @@',
  '-const x = 1;',
  '+const x = 2;',
  ' keep();',
  ''
].join('\n');

const INTENT = '给订单表加「按租户 TTL 清理」能力：到期数据自动清理，不影响在线查询';

function findingsJson(text) {
  const ids = [...String(text).matchAll(/\[HUNK_ID\] ([0-9a-f]{8})/g)].map(m => m[1]);
  return JSON.stringify({ findings: ids.map(id => ({ hunkId: id, severity: 'major', category: 'bug', confidence: 'high', title: 'x', description: 'd', suggestion: 's' })) });
}

(async () => {
  console.log('改动背景（intent）注入测试（v2.10.0）');

  await ok('检查：intent 进入提示词，并写入产物 meta', async () => {
    let seen = '';
    const art = memArtifacts(null);
    let handler = null;
    createDetector({
      artifacts: art,
      llm: {
        loadSettings: () => ({ agentEnabled: false }),
        reviewModelsInUse: () => [{ name: 'm1', endpoint: 'http://x', model: 'm1', apiKey: 'k' }],
        llmChatWith: async (cfg, msgs) => { seen = msgs.map(m => m.content).join('\n'); return findingsJson(seen); }
      },
      kb: { buildBlock: async () => ({ block: '', used: 0 }) },
      queue: { on: (t, h) => { if (t === 'findings') handler = h; } },
      rules: null, agent: null
    });
    const job = { payload: { repo: null, base: 'b', target: 't', key: 'k', useKb: false, mode: 'single', diffText: DIFF, intent: INTENT } };
    await handler(job, { report: () => {}, touch: () => {}, isCanceled: () => false });
    assert.ok(seen.includes('本次改动背景'), '提示词应含背景块');
    assert.ok(seen.includes(INTENT), '背景原文应进入提示词');
    assert.strictEqual(art.current().meta.intent, INTENT, 'meta 应留存 intent');
  });

  await ok('检查：不填 intent 时不出现背景块（向后兼容）', async () => {
    let seen = '';
    let handler = null;
    createDetector({
      artifacts: memArtifacts(null),
      llm: {
        loadSettings: () => ({ agentEnabled: false }),
        reviewModelsInUse: () => [{ name: 'm1', endpoint: 'http://x', model: 'm1', apiKey: 'k' }],
        llmChatWith: async (cfg, msgs) => { seen = msgs.map(m => m.content).join('\n'); return findingsJson(seen); }
      },
      kb: { buildBlock: async () => ({ block: '', used: 0 }) },
      queue: { on: (t, h) => { if (t === 'findings') handler = h; } },
      rules: null, agent: null
    });
    const job = { payload: { repo: null, base: 'b', target: 't', key: 'k', useKb: false, mode: 'single', diffText: DIFF } };
    await handler(job, { report: () => {}, touch: () => {}, isCanceled: () => false });
    assert.ok(!seen.includes('本次改动背景'), '未填背景时不应注入');
  });

  await ok('长度治理：≤2000 字原样通过，不落盘、不调模型', async () => {
    let calls = 0;
    const prep = createIntentPreparer({ llm: { llmChat: async () => { calls++; return 'x'; } }, getDataDir: () => os.tmpdir() });
    const r = await prep.prepare('短背景：加 TTL 清理', 'k');
    assert.strictEqual(r.intent, '短背景：加 TTL 清理');
    assert.strictEqual(r.intentFile, '');
    assert.strictEqual(r.condensed, false);
    assert.strictEqual(calls, 0);
    assert.strictEqual(INTENT_LIMIT, 2000);
  });

  await ok('长度治理：超 2000 字 → 原文落盘 + 模型提炼稿注入', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'intentp-'));
    let seenUser = '';
    const prep = createIntentPreparer({
      llm: { llmChat: async (msgs) => { seenUser = msgs[1].content; return '目标：加 TTL 清理\n改动内容：改 A/B\n期望行为：到期清理\n边界与风险：时区'; } },
      getDataDir: () => tmp
    });
    const raw = '背景'.repeat(1500); // 3000 字
    const r = await prep.prepare(raw, '0123456789abcdef');
    assert.strictEqual(r.condensed, true);
    assert.ok(r.intent.includes('目标：加 TTL 清理'), '应注入提炼稿');
    assert.strictEqual(r.intentRaw, raw, '原文应完整保留');
    assert.ok(r.intentFile && fs.existsSync(r.intentFile), '原文应落盘');
    assert.ok(fs.readFileSync(r.intentFile, 'utf8').includes(raw.slice(0, 50)), '落盘内容应是原文');
    assert.ok(seenUser.includes(raw.slice(0, 20)), '提炼时应把原文给模型');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  await ok('长度治理：提炼失败 → 截断兜底且仍指向落盘文件', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'intentf-'));
    const prep = createIntentPreparer({
      llm: { llmChat: async () => { throw new Error('模型挂了'); } },
      getDataDir: () => tmp
    });
    const r = await prep.prepare('x'.repeat(2500), 'k');
    assert.ok(r.intent.length <= INTENT_LIMIT + 40, '兜底应截断到限制附近');
    assert.ok(r.intent.includes('已截断'));
    assert.ok(r.intentFile && fs.existsSync(r.intentFile));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  await ok('说明：intent 进入系统提示词，并写入 meta', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'intent-'));
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo);
    const sh = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    sh(['init', '-q', '-b', 'main']);
    sh(['config', 'user.email', 't@t']); sh(['config', 'user.name', 't']);
    fs.writeFileSync(path.join(repo, 'a.js'), 'const x = 1;\n');
    sh(['add', '.']); sh(['commit', '-qm', 'init']);
    sh(['checkout', '-qb', 'feat']);
    fs.writeFileSync(path.join(repo, 'a.js'), 'const x = 2;\n');
    sh(['add', '.']); sh(['commit', '-qm', 'change']);

    let sysSeen = '';
    const art = memArtifacts(null);
    await createExplainer({
      artifacts: art,
      llm: {
        loadSettings: () => ({}),
        llmChat: async (msgs) => {
          const sys = msgs[0].content || '';
          const user = msgs[1].content || '';
          sysSeen = sys;
          const ids = [...user.matchAll(/\[HUNK_ID\] ([0-9a-f]{8})/g)].map(m => m[1]);
          return ids.map(id => `### [${id}] a.js @@ -1 +1 @@\n**改动逻辑**：x\n**为什么这样改**：y\n**影响面**：z\n**风险点**：w`).join('\n');
        }
      },
      kb: null, agent: null, queue: { on: () => {} }
    }).handler({ payload: { repo, base: 'main', target: 'feat', key: 'k', useKb: false, viaAgent: false, intent: INTENT } },
      { report: () => {}, touch: () => {}, isCanceled: () => false });

    assert.ok(sysSeen.includes('本次改动背景'), '系统提示词应含背景块');
    assert.ok(sysSeen.includes(INTENT), '背景原文应进入系统提示词');
    assert.ok(sysSeen.includes('以代码为准'), '必须声明「与代码冲突时以代码为准」');
    assert.strictEqual(art.current().meta.intent, INTENT, 'meta 应留存 intent');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  console.log(`\n结果：${pass} 通过，${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常：', e); process.exit(1); });
