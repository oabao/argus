// test/critic_test.js —— v2.9.5 审稿人（Critic）：结果收敛 + 模型/agent 双通道 + 队列落盘
// node test/critic_test.js
'use strict';
const assert = require('assert');
const { createCritic, clampResult } = require('../src/engine/critic');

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

(async () => {
  console.log('审稿（Critic）测试（v2.9.5）');

  await ok('结果收敛：分数夹在 1~5，弱稿判定与条目上限', () => {
    const r = clampResult({
      score: 9,
      issues: [{ kind: 'mechanical', detail: '只复述了改了什么' }, { kind: '乱写', detail: 'x' }, { kind: 'vague', detail: '' }],
      questions: ['为什么改？', '影响谁？'], rewriteHint: '补影响面'
    });
    assert.strictEqual(r.score, 5);
    assert.strictEqual(r.issues.length, 2, 'detail 为空的条目应丢弃');
    assert.strictEqual(r.issues[1].kind, 'other', '未知 kind 归为 other');
    assert.strictEqual(r.verdict, 'weak', '有 issue 即建议改进');
  });

  await ok('结果收敛：干净高分为 ok；空输入不炸', () => {
    assert.strictEqual(clampResult({ score: 5, issues: [], questions: [] }).verdict, 'ok');
    const r = clampResult(null);
    assert.strictEqual(r.score, 3);
    assert.deepStrictEqual(r.issues, []);
    assert.deepStrictEqual(r.questions, []);
  });

  const findingsJson = JSON.stringify({
    score: 2,
    issues: [{ kind: 'mechanical', detail: '通篇在翻译 diff' }],
    questions: ['这次改动对 follower 回放有影响吗？'],
    rewriteHint: '补「为什么」和影响面'
  });

  await ok('critiqueOne：模型通道（agent 关闭）标注 by=model', async () => {
    const critic = createCritic({
      artifacts: memArtifacts(null),
      llm: { loadSettings: () => ({ agentEnabled: false }), llmChat: async () => findingsJson },
      agent: null, queue: null
    });
    const r = await critic.critiqueOne({ file: 'a.js', header: '@@', diffText: '-a\n+b', body: '把 a 改成 b', useAgent: false });
    assert.strictEqual(r.by, 'model');
    assert.strictEqual(r.verdict, 'weak');
    assert.strictEqual(r.issues[0].kind, 'mechanical');
  });

  await ok('critiqueOne：agent 通道优先，失败自动回落模型', async () => {
    let agentCalls = 0;
    const critic = createCritic({
      artifacts: memArtifacts(null),
      llm: { loadSettings: () => ({ agentEnabled: true }), llmChat: async () => findingsJson },
      agent: { agentExplain: async () => { agentCalls++; return { answer: findingsJson, agent: 'claude' }; } },
      queue: null
    });
    const r = await critic.critiqueOne({ file: 'a.js', diffText: 'x', body: 'y', useAgent: true });
    assert.strictEqual(agentCalls, 1);
    assert.strictEqual(r.by, 'agent:claude');

    const critic2 = createCritic({
      artifacts: memArtifacts(null),
      llm: { loadSettings: () => ({ agentEnabled: true }), llmChat: async () => findingsJson },
      agent: { agentExplain: async () => { throw new Error('桥接挂了'); } },
      queue: null
    });
    const r2 = await critic2.critiqueOne({ file: 'a.js', diffText: 'x', body: 'y', useAgent: true });
    assert.strictEqual(r2.by, 'model', 'agent 失败应回落模型');
  });

  await ok('队列任务：逐处审稿并落盘到 store.critic', async () => {
    const art = memArtifacts({
      repo: '/r', base: 'main', target: 'feat',
      hunks: { aaaaaaaa: { file: 'a.js', body: '把 a 改成 b' }, bbbbbbbb: { file: 'b.js', body: '把 c 改成 d' } },
      contexts: { aaaaaaaa: { file: 'a.js', header: '@@ -1 +1 @@', diffText: '-a\n+b' }, bbbbbbbb: { file: 'b.js', header: '@@', diffText: '-c\n+d' } }
    });
    let handler = null;
    createCritic({
      artifacts: art,
      llm: { loadSettings: () => ({ agentEnabled: false }), llmChat: async () => findingsJson },
      agent: null,
      queue: { on: (t, h) => { if (t === 'critic') handler = h; } }
    });
    const logs = [];
    await handler({ payload: { key: 'k' } }, { report: l => logs.push(l), touch: () => {}, isCanceled: () => false });
    const st = art.current();
    assert.ok(st.critic && st.critic.aaaaaaaa && st.critic.bbbbbbbb, '两处都应有审稿结果');
    assert.strictEqual(st.critic.aaaaaaaa.verdict, 'weak');
    assert.ok(logs.some(l => /审稿完成/.test(l)));

    // 已有意见 + 不 force → 不重复审
    let calls = 0;
    createCritic({
      artifacts: art,
      llm: { loadSettings: () => ({ agentEnabled: false }), llmChat: async () => { calls++; return findingsJson; } },
      agent: null,
      queue: { on: (t, h) => { if (t === 'critic') handler = h; } }
    });
    await handler({ payload: { key: 'k' } }, { report: () => {}, touch: () => {}, isCanceled: () => false });
    assert.strictEqual(calls, 0, '已有意见且未 force 时不应再调模型');
  });

  await ok('rewriteOne：agent 走四段式（传 explanation、不传 question），by 标注来源', async () => {
    let seen = null;
    const critic = createCritic({
      artifacts: memArtifacts(null),
      llm: { loadSettings: () => ({ agentEnabled: true }), llmChat: async () => '模型稿' },
      agent: { agentExplain: async (p) => { seen = p; return { answer: '**改动逻辑**：新稿', agent: 'claude' }; } },
      queue: null
    });
    const r = await critic.rewriteOne({
      file: 'a.js', header: '@@', diffText: '-a\n+b', body: '把 a 改成 b',
      critique: { issues: [{ kind: 'mechanical', detail: '只复述' }], questions: ['为什么改？'], rewriteHint: '补为什么' },
      repo: '/tmp/repo', useAgent: true
    });
    assert.strictEqual(r.by, 'agent:claude');
    assert.ok(seen && !seen.question, 'agent 调用不应带 question（桥接会走简短追问模式）');
    assert.ok(seen.explanation.includes('审稿意见') && seen.explanation.includes('补为什么'), '旧说明与审稿意见应一起交给 agent');
  });

  await ok('rewriteOne：agent 不可用时回落模型', async () => {
    const critic = createCritic({
      artifacts: memArtifacts(null),
      llm: { loadSettings: () => ({}), llmChat: async () => '**改动逻辑**：模型稿' },
      agent: { agentExplain: async () => { throw new Error('桥接挂了'); } },
      queue: null
    });
    const r = await critic.rewriteOne({ file: 'a.js', diffText: 'x', body: 'y', critique: {}, useAgent: true });
    assert.strictEqual(r.by, 'model');
    assert.ok(r.body.includes('模型稿'));
  });

  await ok('批量修正：重写 → 复审 → 变好才写回', async () => {
    const art = memArtifacts({
      repo: '/r', base: 'main', target: 'feat',
      hunks: { aaaaaaaa: { file: 'a.js', body: '把 a 改成 b' } },
      contexts: { aaaaaaaa: { file: 'a.js', header: '@@', diffText: '-a\n+b' } },
      critic: { aaaaaaaa: { score: 2, verdict: 'weak', issues: [{ kind: 'mechanical', detail: '只复述' }], questions: [], rewriteHint: '补为什么' } }
    });
    let handler = null;
    const critic = createCritic({
      artifacts: art,
      llm: {
        loadSettings: () => ({ agentEnabled: false }),
        // 按 system 区分：审稿 → 给 4 分（变好）；重写 → 返回新稿
        llmChat: async (msgs) => {
          const sys = msgs[0].content || '';
          if (sys.includes('审稿人')) return JSON.stringify({ score: 4, issues: [], questions: [], rewriteHint: '' });
          return '**改动逻辑**：改进了的新说明\n**为什么这样改**：因为要修边界\n**影响面**：不影响调用方\n**风险点**：无';
        }
      },
      agent: null,
      queue: { on: (t, h) => { if (t === 'criticfix') handler = h; } }
    });
    const logs = [];
    await handler({ payload: { key: 'k', useAgent: false, rounds: 1 } }, { report: l => logs.push(l), touch: () => {}, isCanceled: () => false });
    const st = art.current();
    assert.ok(st.hunks.aaaaaaaa.body.includes('改进了的新说明'), '新稿应写回');
    assert.strictEqual(st.critic.aaaaaaaa.score, 4, '复审结果应更新');
    assert.strictEqual(st.critic.aaaaaaaa.verdict, 'ok');
    assert.ok(logs.some(l => /修正完成/.test(l)));
  });

  await ok('批量修正：改写后没变好则保留原文', async () => {
    const art = memArtifacts({
      repo: '/r', base: 'main', target: 'feat',
      hunks: { bbbbbbbb: { file: 'b.js', body: '原说明' } },
      contexts: { bbbbbbbb: { file: 'b.js', header: '@@', diffText: '-c\n+d' } },
      critic: { bbbbbbbb: { score: 3, verdict: 'weak', issues: [{ kind: 'vague', detail: '空话' }] } }
    });
    let handler = null;
    createCritic({
      artifacts: art,
      llm: {
        loadSettings: () => ({ agentEnabled: false }),
        llmChat: async (msgs) => {
          const sys = msgs[0].content || '';
          if (sys.includes('审稿人')) return JSON.stringify({ score: 3, issues: [{ kind: 'vague', detail: '还是空话' }], questions: [] });
          return '**改动逻辑**：换个说法的原说明';
        }
      },
      agent: null,
      queue: { on: (t, h) => { if (t === 'criticfix') handler = h; } }
    });
    await handler({ payload: { key: 'k', useAgent: false, rounds: 1 } }, { report: () => {}, touch: () => {}, isCanceled: () => false });
    const st = art.current();
    assert.strictEqual(st.hunks.bbbbbbbb.body, '原说明', '没变好不应覆盖');
    assert.strictEqual(st.critic.bbbbbbbb.score, 3);
  });

  await ok('队列任务：没有说明时明确报错，不空跑', async () => {
    const art = memArtifacts({ repo: '/r', base: 'b', target: 't', hunks: {}, contexts: {} });
    let handler = null;
    createCritic({
      artifacts: art, llm: { loadSettings: () => ({}), llmChat: async () => '{}' }, agent: null,
      queue: { on: (t, h) => { if (t === 'critic') handler = h; } }
    });
    const job = { payload: { key: 'k' } };
    const logs = [];
    await handler(job, { report: l => logs.push(l), touch: () => {}, isCanceled: () => false });
    assert.ok(job.error, '应设置 job.error');
    assert.ok(logs.some(l => /还没有 AI 说明/.test(l)));
  });

  console.log(`\n结果：${pass} 通过，${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常：', e); process.exit(1); });
