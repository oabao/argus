// test/mrbackground_test.js —— MR description 提炼「项目背景知识」+ 与 intent 合并
// node app/test/mrbackground_test.js
//
// 覆盖（离线，全部 mock llm，不依赖真实模型/网络）：
//   prepare：空/全空白 description 不调 LLM、正常提炼、LLM 抛异常降级、输出「无」→ background=''
//   assembleBackground：背景/意图为空的分支、合并方向、预算裁剪（积压时砍背景保 intent）
'use strict';
const assert = require('assert');

const {
  createMrBackgroundPreparer,
  assembleBackground,
  MRBG_OUT_MAX,
  BACKGROUND_JOINED_CAP
} = require('../src/engine/mrbackground');

let pass = 0, fail = 0;
async function ok(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + (e.message || e)); }
}

(async () => {
  console.log('MR 背景提炼 + 合并测试（mrbackground）');

  await ok('prepare：空 description 不调 LLM，返回未使用', async () => {
    let calls = 0;
    const prep = createMrBackgroundPreparer({ llm: { llmChat: async () => { calls++; return 'x'; } } });
    const r = await prep.prepare('');
    assert.deepStrictEqual(r, { background: '', used: false });
    assert.strictEqual(calls, 0);
  });

  await ok('prepare：全空白 description 不调 LLM', async () => {
    let calls = 0;
    const prep = createMrBackgroundPreparer({ llm: { llmChat: async () => { calls++; return 'x'; } } });
    const r = await prep.prepare('   \n\t  ');
    assert.deepStrictEqual(r, { background: '', used: false });
    assert.strictEqual(calls, 0);
  });

  await ok('prepare：正常提炼 —— 系统提示词 + description 交给模型', async () => {
    let seen = null;
    const prep = createMrBackgroundPreparer({
      llm: { llmChat: async (msgs) => { seen = msgs; return '订单系统增加按租户 TTL 清理能力，避免历史数据无限增长。'; } }
    });
    const r = await prep.prepare('给订单表加按租户 TTL 清理：到期自动清理，不影响在线查询。');
    assert.strictEqual(r.used, true);
    assert.strictEqual(r.background, '订单系统增加按租户 TTL 清理能力，避免历史数据无限增长。');
    assert.ok(seen && Array.isArray(seen) && seen.length === 2, '应发两段消息（system + user）');
    assert.ok(seen[0].content.includes('项目背景知识'), '系统提示词应声明提炼目标');
    assert.ok(seen[0].content.includes('必须过滤'), '系统提示词应过滤执行细节');
    assert.ok(seen[1].content.includes('租户 TTL 清理'), 'description 应交给模型');
  });

  await ok('prepare：LLM 抛异常 → 静默降级为未使用', async () => {
    const prep = createMrBackgroundPreparer({ llm: { llmChat: async () => { throw new Error('模型挂了'); } } });
    const r = await prep.prepare('有描述但模型不可用');
    assert.deepStrictEqual(r, { background: '', used: false });
  });

  await ok('prepare：模型输出「无」→ background 为空、未使用', async () => {
    const prep = createMrBackgroundPreparer({ llm: { llmChat: async () => '无' } });
    const r = await prep.prepare('改了几处代码，跑一下看看');
    assert.deepStrictEqual(r, { background: '', used: false });
  });

  await ok('prepare：模型输出「无。」→ 同样视为无背景', async () => {
    const prep = createMrBackgroundPreparer({ llm: { llmChat: async () => '无。' } });
    const r = await prep.prepare('只是修个样式');
    assert.deepStrictEqual(r, { background: '', used: false });
  });

  await ok('prepare：输出超长被截断到 MRBG_OUT_MAX', async () => {
    const prep = createMrBackgroundPreparer({ llm: { llmChat: async () => '背'.repeat(MRBG_OUT_MAX + 200) } });
    const r = await prep.prepare('项目背景很长');
    assert.strictEqual(r.used, true);
    assert.strictEqual(r.background.length, MRBG_OUT_MAX);
  });

  await ok('assembleBackground：背景为空 → 原样返回 intent', async () => {
    assert.strictEqual(assembleBackground('', '给订单表加 TTL 清理'), '给订单表加 TTL 清理');
    assert.strictEqual(assembleBackground('   ', '给订单表加 TTL 清理'), '给订单表加 TTL 清理');
  });

  await ok('assembleBackground：intent 为空 → 原样返回背景', async () => {
    assert.strictEqual(assembleBackground('订单系统背景', ''), '订单系统背景');
    assert.strictEqual(assembleBackground('订单系统背景', null), '订单系统背景');
  });

  await ok('assembleBackground：两者都有 → 背景在前、intent 在后，空行分隔', async () => {
    const out = assembleBackground('订单系统背景', '加 TTL 清理');
    assert.strictEqual(out, '订单系统背景\n\n加 TTL 清理');
  });

  await ok('assembleBackground：背景积压时裁背景、保证 intent 完整', async () => {
    const intent = 'I'.repeat(1900);
    const bg = 'B'.repeat(500);
    const out = assembleBackground(bg, intent);
    assert.ok(out.endsWith(intent), 'intent 尾部必须完整保留');
    assert.ok(out.startsWith('B'.repeat(97)), '背景应被裁剪到预算内');
    assert.ok(out.includes('…'), '被裁剪的背景应有省略号留痕');
    assert.ok(out.length <= BACKGROUND_JOINED_CAP, '合并总长不得超过硬上限');
    assert.strictEqual(out.length, BACKGROUND_JOINED_CAP);
  });

  await ok('assembleBackground：intent 已占满上限 → 舍弃背景', async () => {
    const intent = 'I'.repeat(BACKGROUND_JOINED_CAP);
    const out = assembleBackground('B'.repeat(10), intent);
    assert.strictEqual(out, intent);
  });

  console.log(`\n结果：${pass} 通过，${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常：', e); process.exit(1); });
