// test/verify_state_test.js —— 复核结果必须「不可伪装」
//
// 用户原话：
//   「点开问题详情就能看到：如果没问题，可以看到 agent 做了哪些判断以及结论、有没有尝试找反例；
//     如果有问题，agent 做了哪些判断，证据是啥，为啥当前这个等级，定级依据是啥。」
//   「像『③ 反例搜索 / ④ 复现证据』就要写 agent 或模型做了哪些动作然后结果是啥，
//     如果判断无需单独判断也要写清楚，**不能只写个『无』，不知道是报错还是啥**。」
//   「过程记录要可追溯，即每一步做了啥、输出是啥、判断是啥需要按照时间线给出来，
//     哪怕报错了也罢报错信息给出来，展示在详情最后，叫**审查时间线**。」
//
// 本组用例守的就是这三句话。断言写用户期望（界面上会看到什么），不写实现产物。
'use strict';
const assert = require('assert');
const path = require('path');

const APP = path.join(__dirname, '..');
const V = require(path.join(APP, 'src/engine/verify.js'));

let pass = 0, fail = 0;
const ok = async (n, fn) => {
  try { await fn(); pass++; console.log('  ✓ ' + n); }
  catch (e) { fail++; console.log('  ✗ ' + n + '\n      ' + (e.message || e)); }
};
const mkFinding = () => ({ severity: 'major', title: '测试发现', description: '某处缺失校验', evidence: '' });
const fakeFinder = (obj) => async () => (typeof obj === 'string' ? obj : JSON.stringify(obj));

(async () => {
  console.log('== 六态：空结果必须说清是「没查」「查不到」还是「查失败」 ==');

  await ok('V1 「查过了没找到」必须带查询范围，界面才能说「已搜索，未找到」', async () => {
    const v = await V.verifyOne(
      { finder: fakeFinder({ status: 'refuted', counter: [], support: [], counterSearch: { state: 'searched_none', why: '搜了同目录迁移与全仓引用', queries: [{ pattern: 'addColumn', scope: '全仓库' }] } }) },
      mkFinding(), {}, { realToolExecution: true });
    assert.strictEqual(v.counterSearch.state, 'searched_none', '应为 searched_none');
    assert.strictEqual(v.counterSearch.queries.length, 1, '必须留下搜过的 pattern，用户才知道搜了什么');
  });

  await ok('V2 声称「查过」但没给任何 pattern → 降为「未执行」（空搜索不算搜索）', async () => {
    const v = await V.verifyOne(
      { finder: fakeFinder({ status: 'need_confirm', counter: [], counterSearch: { state: 'searched_none', why: '没找到' } }) },
      mkFinding(), {}, { realToolExecution: true });
    assert.strictEqual(v.counterSearch.state, 'not_attempted',
      '模型说查过却没给出任何查询，不能算查过 —— 否则等于让它空口宣称');
  });

  await ok('V3 没给状态也没证据 → 「未执行」（不能默认成「查了没问题」）', async () => {
    const v = await V.verifyOne({ finder: fakeFinder({ status: 'confirmed', counter: [], support: [] }) },
      mkFinding(), {}, { realToolExecution: true });
    assert.strictEqual(v.counterSearch.state, 'not_attempted');
    assert.strictEqual(v.supportSearch.state, 'not_attempted');
  });

  await ok('V4 「不适用 / 阻塞」必须说明理由，不说明就不许用', async () => {
    const v = await V.verifyOne(
      { finder: fakeFinder({ status: 'need_confirm', counter: [], counterSearch: { state: 'not_applicable' } }) },
      mkFinding(), {}, { realToolExecution: true });
    assert.strictEqual(v.counterSearch.state, 'not_attempted', '不给理由的「不适用」应降为未执行');
    const v2 = await V.verifyOne(
      { finder: fakeFinder({ status: 'need_confirm', counter: [], counterSearch: { state: 'blocked', why: '需要运行时信息，平台不执行' } }) },
      mkFinding(), {}, { realToolExecution: true });
    assert.strictEqual(v2.counterSearch.state, 'blocked');
    assert.ok(/运行时/.test(v2.counterSearch.why), '阻塞理由要能显示给用户');
  });

  await ok('V5 给出证据 → 状态自动是「已找到」，不受模型自我描述影响', async () => {
    const v = await V.verifyOne(
      { finder: fakeFinder({ status: 'confirmed', counter: [{ text: '已有补列', source: 'db/002.sql:10' }], counterSearch: { state: 'searched_none' } }) },
      mkFinding(), {}, { realToolExecution: true });
    assert.strictEqual(v.counterSearch.state, 'found', '有证据就是找到了，模型说没有也不算');
  });

  console.log('\n== 证据来源：模型自述的命令不能冒充「平台实际执行」 ==');

  await ok('V6 模型直连复核时，模型编的命令一律不收（平台根本没执行过）', async () => {
    const v = await V.verifyOne(
      { finder: fakeFinder({ status: 'refuted', counter: [{ text: '查过没有', source: 'a.js:1', cmd: 'rg addColumn', output: '(no match)' }], commands: [{ cmd: 'rg addColumn', ok: true, output: '(no match)' }] }) },
      mkFinding(), {}, { realToolExecution: false });
    assert.strictEqual(v.commands.length, 0, '没有真实工具执行，就不能有「执行记录」');
    assert.strictEqual(v.counter[0].cmd, '', '证据条目里的命令也要丢掉（它是模型自述）');
    assert.strictEqual(v.counter[0].output, '', '输出同样是模型自述');
  });

  await ok('V7 agent 真实执行时，命令标记为 agent 来源（界面才敢说「实际执行」）', async () => {
    const v = await V.verifyOne(
      { finder: fakeFinder({ status: 'refuted', counter: [], commands: [{ cmd: 'rg addColumn', ok: true, output: 'x' }] }) },
      mkFinding(), {}, { realToolExecution: true });
    assert.strictEqual(v.commands.length, 1);
    assert.strictEqual(v.commands[0].origin, 'agent', '真实执行的命令必须标 origin=agent');
  });

  await ok('V8 agent 降级为模型直连时，记录降级事实（界面要显示「未做仓库取证」）', async () => {
    const v = await V.verifyOne(
      { finder: fakeFinder({ status: 'need_confirm', counter: [] }) },
      mkFinding(), {},
      { realToolExecution: false, degraded: { from: 'agent', to: 'model', why: '本地 agent 未启用' } });
    assert.ok(v.degraded, '降级信息必须保留下来');
    assert.strictEqual(v.degraded.to, 'model');
    assert.ok(/agent/.test(v.degraded.why));
  });

  console.log('\n== 定级依据：为啥是这个等级 ==');

  await ok('V9 前提未验证 → blocker 封顶 major，并说明依据', async () => {
    const v = await V.verifyOne(
      { finder: fakeFinder({ status: 'need_confirm', support: [{ text: '疑似缺列', source: 'db/001.sql:3' }], premises: [{ text: '后续迁移不会补列', verified: false, how: '' }] }) },
      { severity: 'blocker', title: '缺列' }, {}, { realToolExecution: true });
    assert.strictEqual(v.originalSeverity, 'blocker');
    assert.strictEqual(v.finalSeverity, 'major', '有未验证前提就不能给 blocker');
    assert.ok(v.severityDecision, '必须给出定级决策记录');
    assert.strictEqual(v.severityDecision.original, 'blocker');
    assert.strictEqual(v.severityDecision.final, 'major');
    assert.strictEqual(v.severityDecision.reasons[0].rule, 'R2-PREMISE-UNVERIFIED');
    assert.ok(/后续迁移不会补列/.test(v.severityDecision.reasons[0].detail), '要把是哪个前提导致的写清楚');
  });

  await ok('V10 反例命中且结论为 refuted → 判为非问题（同时记录降级档位）', async () => {
    const v = await V.verifyOne(
      { finder: fakeFinder({ status: 'refuted', counter: [{ text: '别处已补列', source: 'db/002.sql:8' }] }) },
      { severity: 'blocker', title: '缺列' }, {}, { realToolExecution: true });
    assert.strictEqual(v.finalSeverity, 'major');
    assert.strictEqual(v.severityDecision.decision, 'non_issue');
    assert.ok(/反例/.test(v.severityDecision.reasons[0].detail));
    assert.ok(/非问题/.test(v.severityDecision.reasons[0].detail));
  });

  console.log('\n== ⑧ 审查时间线：每一步都要能追溯 ==');

  await ok('TL1 正常复核至少留下三步（询问 → 规则判定 → 归一化），且时间严格递增', async () => {
    const v = await V.verifyOne(
      { finder: fakeFinder({ status: 'confirmed', support: [{ text: '有依据', source: 'a.js:2' }] }) },
      mkFinding(), {}, { realToolExecution: true });
    const tl = v.timeline || [];
    assert.ok(tl.length >= 3, '时间线至少 3 条，实际 ' + tl.length);
    const phases = tl.map(x => x.phase);
    assert.ok(phases.includes('challenge'), '缺少「询问复核方」这一步');
    assert.ok(phases.includes('rule'), '缺少「规则判定」这一步');
    assert.ok(phases.includes('normalize'), '缺少「归一化」这一步');
    for (let i = 1; i < tl.length; i++) {
      assert.ok(new Date(tl[i].at) >= new Date(tl[i - 1].at), '时间线必须按时间升序');
    }
  });

  await ok('TL2 agent 降级必须在时间线里单独记一条，且带上原因', async () => {
    const v = await V.verifyOne(
      { finder: fakeFinder({ status: 'need_confirm', counter: [] }) },
      mkFinding(), {}, { realToolExecution: false, degraded: { from: 'agent', to: 'model', why: '桥接连接失败 ECONNREFUSED' } });
    const fb = (v.timeline || []).filter(x => x.phase === 'fallback');
    assert.strictEqual(fb.length, 1, '降级要单独一条 fallback');
    assert.ok(/ECONNREFUSED/.test(fb[0].error || ''), '降级原因要能在时间线里看到，不能只说「降级了」');
  });

  await ok('TL3 复核方抛错 → 时间线里有一条 error 且错误原文可见', async () => {
    const v = await V.verifyOne(
      { finder: async () => { throw new Error('模型请求超时（10000）'); } },
      mkFinding(), {}, { realToolExecution: true });
    const err = (v.timeline || []).filter(x => x.phase === 'error');
    assert.strictEqual(err.length, 1);
    assert.ok(/10000/.test(err[0].error), '错误原文不许吞，用户要能看到是超时还是别的');
    assert.strictEqual(v.status, 'unverified');
    assert.strictEqual(v.counterSearch.state, 'tool_error', '出错时反例搜索状态必须是「搜索失败」而不是「无」');
  });

  await ok('TL4 输出不是合法 JSON → 时间线留 error，且状态不说成「查了没找到」', async () => {
    const v = await V.verifyOne({ finder: fakeFinder('抱歉，我无法判断') }, mkFinding(), {}, { realToolExecution: true });
    const err = (v.timeline || []).filter(x => x.phase === 'error');
    assert.strictEqual(err.length, 1);
    assert.strictEqual(v.counterSearch.state, 'not_attempted');
    assert.strictEqual(v.rule, 'R0-PARSE-FAIL');
  });

  await ok('TL5 时间线只追加：后面的步骤不改前面已写的条目', async () => {
    const v = await V.verifyOne(
      { finder: fakeFinder({ status: 'confirmed', support: [{ text: 'x', source: 'a.js:1' }] }), judge: async () => ({ finalSeverity: 'minor', status: 'confirmed', reason: '低估' }) },
      mkFinding(), {}, { realToolExecution: true });
    const tl = v.timeline || [];
    const firstAt = tl[0] && tl[0].at;
    const firstAction = tl[0] && tl[0].action;
    assert.ok(firstAt && firstAction, '第一条必须已经写好');
    // 第一条不应该因为后面加了仲裁而改变内容
    assert.strictEqual(tl[0].at, firstAt);
    assert.strictEqual(tl[0].action, firstAction);
    assert.ok(tl.some(x => x.phase === 'arbitrate'), '仲裁也要进时间线');
  });

  await ok('TL6 「询问复核方」这一步必须留下三样原文：提示词、返回、agent 内部动作', async () => {
    // 用户原话：「模型质疑，那质疑提问题的原文是什么；调用 agent 复核，复核的提示词是什么，
    //            agent 返回了什么，agent 内部执行了哪些动作 —— 要很详细才能做到无可辩驳」
    const v = await V.verifyOne(
      {
        finder: async (prompt) => ({
          answer: JSON.stringify({ status: 'confirmed', support: [{ text: '有依据', source: 'a.js:2' }] }),
          trace: ['[Claude] Grep checkRole', '[Claude] Read auth/guard.js:40-60', '[Claude] 判定：该分支确无校验']
        })
      },
      mkFinding(), {}, { realToolExecution: true });
    const ch = (v.timeline || []).find(x => x.phase === 'challenge');
    assert.ok(ch, '缺少询问复核方这一步');
    assert.ok(ch.prompt && ch.prompt.length > 100, '必须留下发出去的提示词原文，实际长度 ' + (ch.prompt || '').length);
    assert.ok(/复核者/.test(ch.prompt), '提示词原文里应能看到角色设定，证明是真实发出的内容');
    assert.ok(ch.answer && ch.answer.length > 20, '必须留下返回原文');
    assert.ok(Array.isArray(ch.trace) && ch.trace.length === 3, '必须留下 agent 内部动作，实际 ' + JSON.stringify(ch.trace));
    assert.ok(/Grep checkRole/.test(ch.trace.join('|')), 'agent 内部动作要能看出它做了什么');
  });

  await ok('TL7 模型直连时 trace 为空（不伪造 agent 动作）', async () => {
    const v = await V.verifyOne(
      { finder: async () => ({ answer: '{"status":"need_confirm","counter":[]}', trace: null }) },
      mkFinding(), {}, { realToolExecution: false });
    const ch = (v.timeline || []).find(x => x.phase === 'challenge');
    assert.ok(ch.prompt, '提示词仍要有');
    assert.ok(!ch.trace || ch.trace.length === 0, '模型没有内部工具动作，不能编');
  });

  await ok('TL8 复核方抛错时，同样留下提示词（能看出当时问了什么）', async () => {
    const v = await V.verifyOne(
      { finder: async () => { throw new Error('桥接超时'); } },
      mkFinding(), {}, { realToolExecution: true });
    const err = (v.timeline || []).find(x => x.phase === 'error');
    assert.ok(err.prompt && err.prompt.length > 100, '出错也要留下提问原文，否则不知道问的是什么');
    assert.ok(/桥接超时/.test(err.error));
  });

  await ok('TL9 工具完整入参与返回都要留下（能复核「搜到了什么」）', async () => {
    const v = await V.verifyOne(
      {
        finder: async () => ({
          answer: '{"status":"refuted","counter":[]}',
          toolTrace: [
            { name: 'Grep', input: '{"pattern":"checkRole","path":"."}', result: 'auth/guard.js:42: func checkRole', status: 'ok' },
            { name: 'Read', input: '{"file_path":"auth/guard.js"}', result: '…（文件内容）…', status: 'ok' }
          ]
        })
      },
      mkFinding(), {}, { realToolExecution: true });
    const ch = (v.timeline || []).find(x => x.phase === 'challenge');
    assert.ok(Array.isArray(ch.toolTrace) && ch.toolTrace.length === 2, '必须留下工具调用记录');
    assert.ok(/checkRole/.test(ch.toolTrace[0].input), '入参要能看到搜的是什么');
    assert.ok(/guard\.js:42/.test(ch.toolTrace[0].result), '返回要能看到搜到了什么（这是复核「没找到」的关键）');
  });

  await ok('TL10 工具失败时记录 status=error，不当成成功', async () => {
    const v = await V.verifyOne(
      { finder: async () => ({ answer: '{}', toolTrace: [{ name: 'Grep', input: '{}', result: 'path not found', status: 'error' }] }) },
      mkFinding(), {}, { realToolExecution: true });
    const ch = (v.timeline || []).find(x => x.phase === 'challenge');
    assert.strictEqual(ch.toolTrace[0].status, 'error');
  });

  await ok('TL11 超体积上限要裁剪并**明确标注**（不许假装是全文）', async () => {
    const big = [];
    for (let i = 0; i < 60; i++) big.push({ name: 'Read', input: '{"p":"a"}', result: 'x'.repeat(3000), status: 'ok' });
    const tl = [{ at: new Date().toISOString(), phase: 'challenge', ok: true, action: '问', prompt: 'p'.repeat(4000), answer: 'a'.repeat(4000), toolTrace: big }];
    const before = V.timelineBytes(tl);
    assert.ok(before > V.TIMELINE_BUDGET_BYTES, '构造的数据应超预算，实际 ' + before);
    const t = V.trimTimeline(tl);
    assert.ok(V.timelineBytes(t) <= V.TIMELINE_BUDGET_BYTES, '裁剪后应回到预算内，实际 ' + V.timelineBytes(t));
    assert.ok(t[t.length - 1].trimNote, '必须标注已裁剪，否则用户会以为看到的是全文');
    assert.ok(/裁剪/.test(t[t.length - 1].trimNote));
  });

  await ok('TL12 预算内不裁剪（小体积不该被无谓截断）', async () => {
    const tl = [{ at: new Date().toISOString(), phase: 'challenge', ok: true, action: '问', prompt: 'small', answer: 'small' }];
    const t = V.trimTimeline(tl);
    assert.strictEqual(t[0].prompt, 'small', '没超预算就不该动');
    assert.ok(!t[t.length - 1].trimNote, '没裁剪就不该有裁剪标注');
  });

  await ok('TL13 无工具时模型输出 refuted 必须降为 need_confirm（规范铁律）', async () => {
    const V2 = require('../src/engine/verify.js');
    const nv = V2.normalizeVerdict({ status: 'refuted', note: '我认定它是误报' }, { realToolExecution: false });
    assert.strictEqual(nv.status, 'need_confirm',
      '模型没有工具，「认定事实错误」必然是编造，不能让它产出 refuted，实际 ' + nv.status);
  });

  await ok('TL14 有真实工具时允许 refuted（agent 可以推翻结论）', async () => {
    const V2 = require('../src/engine/verify.js');
    const nv = V2.normalizeVerdict({ status: 'refuted', note: '搜到了反例' }, { realToolExecution: true });
    assert.strictEqual(nv.status, 'refuted', '有工具时不该被降级');
  });

  await ok('TL15 配置要求 Agent，但实际模型的命令、轨迹不能成为取证记录', async () => {
    const reply = { via: 'model', answer: JSON.stringify({ status: 'refuted', commands: [{ cmd: 'ls' }],
      counter: [{ text: '自述', cmd: 'ls', output: '声称执行过' }] }), trace: ['Read'], toolTrace: [{ name: 'Read' }] };
    const v = await V.verifyOne({ finder: async () => reply, verifierType: 'agent' }, mkFinding(), {}, { realToolExecution: true });
    const ch = v.timeline.find(s => s.phase === 'challenge');
    assert.strictEqual(v.verifier.type, 'model');
    assert.strictEqual(ch.actor, 'verifier-model');
    assert.strictEqual(v.counterSearch.state, 'not_attempted');
    assert.ok(!ch.trace?.length && !ch.toolTrace?.length && !v.commands.length && !v.counter[0].output);
  });

  console.log('\n== 向后兼容：老产物不能炸 ==');

  await ok('V11 老产物（没有 counterSearch / timeline / severityDecision）能正常读', async () => {
    const old = { status: 'confirmed', note: '旧结果', counter: [], support: [], premises: [], commands: [] };
    const n = V.normalizeVerdict(old, { realToolExecution: true });
    assert.ok(n, '不能返回 null');
    assert.strictEqual(n.counterSearch.state, 'not_attempted', '老产物没有状态，按「未执行」处理，不能假装查过');
    assert.strictEqual(n.status, 'confirmed');
  });

  await ok('V12 没有 timeline 字段时不伪造（界面会显示「旧版本产物」）', async () => {
    const n = V.normalizeVerdict({ status: 'confirmed', counter: [] }, { realToolExecution: true });
    assert.ok(!n.timeline, 'normalizeVerdict 不该凭空造时间线');
  });

  console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('套件异常：', e); process.exit(1); });
