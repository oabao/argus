// tests/checks/c12-verify.js —— 对抗验证的**判定规则**（纯函数，不依赖模型/网络）
//
// 为什么单独测规则：验证流程的价值全在「规则优先」——只要规则是确定的，同一份证据
// 两次判定结果就一致，不会出现「问一遍说误报、再问一遍说属实」。模型/agent 只负责取证，
// 定性由这里决定。
//
//   R1 命中反例（counter 带命令输出/位置证据）→ refuted 判非问题（接口层驳回/过滤），并保留降级档位
//   R2 有未验证前提                          → need_confirm，上限 major
//   R3 双向都空证据                          → unverified，不改级别
//   R4 其它（有事实/支持证据）               → confirmed，保持原级别
//
// 另测：输出规范化、质疑提示词的「隔离性」（不能把原判断的推理喂回去）、
// finder/judge 失败时的降级行为。
'use strict';
const path = require('path');
const { createRunner, APP } = require('../lib/harness');

const R = createRunner('c12 对抗验证：判定规则与降级');
R.begin();
const V = require(path.join(APP, 'src/engine/verify.js'));

// ---------- 1. R1：命中反例 → 降一档 ----------
(function r1() {
  const f = { severity: 'blocker', title: '迁移缺列' };
  const out1 = V.judgeByRule(f, { counter: [{ text: '后续迁移已补列', cmd: 'grep -rln parse_settings alembic/versions/', output: 'og_dataset_config.py:12-13' }] });
  R.check('R1 反例带命令输出 → status=refuted', out1.status === 'refuted', out1.status);
  R.check('R1 blocker 降一档 → major（保留原级别可追溯；接口层据 refuted 直接驳回）', out1.finalSeverity === 'major' && out1.originalSeverity === 'blocker', JSON.stringify(out1));
  R.check('R1 判定记录规则名（可追溯是哪条规则降的）', out1.rule === 'R1-COUNTER-HIT', out1.rule);
  const out2 = V.judgeByRule({ severity: 'info' }, { counter: [{ text: 'x', cmd: 'grep', output: 'y' }] });
  R.check('R1 info 已是最后一档，不再降级', out2.finalSeverity === 'info', out2.finalSeverity);
  const out3 = V.judgeByRule({ severity: 'major' }, { counter: [{ text: '只有一句话，没有命令/输出' }] });
  R.check('R1 反例没有命令/输出时不算命中（避免"我觉得可能误报"就降级）', out3.status !== 'refuted', out3.status);
})();

// ---------- 1b. 标准复核重新定级：按当前有效等级累计，支持继续复核继续降级 ----------
(function regrade() {
  const f = { severity: 'blocker', title: '缺列' };
  const confirmedCounter = { status: 'confirmed', support: [{ text: '确实缺列', source: 'a.js:2' }], counter: [{ text: '补充证据', source: 'a.js:1' }] };
  const out1 = V.judgeByRule(f, confirmedCounter);
  R.check('R1 复核结论仍为 confirmed → 重新定级（blocker→major），不误判非问题',
    out1.status === 'confirmed' && out1.finalSeverity === 'major' && out1.severityDecision.decision === 'downgraded', JSON.stringify(out1));
  const out2 = V.judgeByRule({ severity: 'blocker', verification: { finalSeverity: 'major' } }, confirmedCounter);
  R.check('继续复核从当前有效等级继续降级（major→minor），不会重置回原判',
    out2.originalSeverity === 'blocker' && out2.severityDecision.base === 'major' && out2.finalSeverity === 'minor',
    JSON.stringify({ o: out2.originalSeverity, base: out2.severityDecision.base, f: out2.finalSeverity }));
  const out3 = V.judgeByRule(f, Object.assign({}, confirmedCounter, { finalSeverity: 'info' }));
  R.check('复核方给出 finalSeverity 时可一次重新定级到更低等级（blocker→info）',
    out3.finalSeverity === 'info' && out3.severityDecision.decision === 'downgraded', JSON.stringify({ f: out3.finalSeverity, d: out3.severityDecision.decision }));
  const out4 = V.judgeByRule({ severity: 'major' }, Object.assign({}, confirmedCounter, { finalSeverity: 'blocker' }));
  R.check('finalSeverity 只能维持或下调，不能把等级抬高',
    out4.finalSeverity === 'major', out4.finalSeverity);
  const nonIssue = V.judgeByRule(f, { status: 'refuted', counter: [{ text: '明确反例', source: 'a.js:1' }] });
  R.check('明确反例且复核结论 refuted → 直接判为非问题（decision=non_issue）',
    nonIssue.status === 'refuted' && nonIssue.severityDecision.decision === 'non_issue', JSON.stringify(nonIssue));
})();

// ---------- 2. R2：前提未验证 → 上限 major ----------
(function r2() {
  const f = { severity: 'blocker' };
  const a = V.judgeByRule(f, { premises: [{ text: '该迁移会单独执行', verified: false, how: '' }], facts: [{ text: 'a', source: 'x.py:1' }] });
  R.check('R2 有未验证前提 → need_confirm（交人确认，不直接给结论）', a.status === 'need_confirm', a.status);
  R.check('R2 blocker 在前提未验证时不得维持 blocker（上限 major）', a.finalSeverity === 'major', a.finalSeverity);
  const b = V.judgeByRule({ severity: 'minor' }, { premises: [{ text: 'p', verified: false }] });
  R.check('R2 minor 不会被"降级"抬高（只降不升）', b.finalSeverity === 'minor', b.finalSeverity);
  const c = V.judgeByRule(f, { premises: [{ text: 'p', verified: true, how: 'grep 已验证' }], facts: [{ text: 'a', source: 'x:1' }] });
  R.check('R2 前提全部已验证 → 不再 need_confirm', c.status !== 'need_confirm', c.status);
})();

// ---------- 3. R3/R4 ----------
(function r34() {
  const f = { severity: 'blocker' };
  const a = V.judgeByRule(f, {});
  R.check('R3 双向都空 → unverified', a.status === 'unverified', a.status);
  R.check('R3 证据不足时不擅自改级别（宁可不判，也不乱降）', a.finalSeverity === 'blocker', a.finalSeverity);
  const b = V.judgeByRule(f, { facts: [{ text: '证据', source: 'og.py:89' }], support: [{ text: '可复现', cmd: 'sed -n 14,28p x.py', output: '…' }] });
  R.check('R4 有事实 + 支持证据 → confirmed 且保持原级别', b.status === 'confirmed' && b.finalSeverity === 'blocker', JSON.stringify(b));
})();

// ---------- 4. 输出规范化 ----------
(function norm() {
  const n1 = V.normalizeVerdict({ status: '胡说', note: 'x', counter: 'not-array' });
  R.check('规范：非法 status 归一为 need_confirm（不信任模型自述）', n1.status === 'need_confirm', n1.status);
  R.check('规范：counter 非数组不炸，归一为空数组', Array.isArray(n1.counter) && n1.counter.length === 0, JSON.stringify(n1.counter));
  const n2 = V.normalizeVerdict(null);
  R.check('规范：null → null（交给上层走 R0 解析失败分支）', n2 === null, String(n2));
  const n3 = V.normalizeVerdict({ status: 'refuted', counter: Array.from({ length: 20 }, (_, i) => ({ text: 't' + i, cmd: 'c' + i, output: 'o' + i })) });
  R.check('规范：证据条数有上限（8 条），防止面板被撑爆', n3.counter.length === 8, n3.counter.length);
  const n4 = V.normalizeVerdict({ status: 'confirmed', facts: [{ text: 'x'.repeat(500), source: 'y' }] });
  R.check('规范：单条文本截断到 300 字（防止超长输出撑爆 UI）', n4.facts[0].text.length === 300, n4.facts[0].text.length);
})();

// ---------- 5. 质疑提示词的「隔离性」 ----------
(function iso() {
  const finding = { severity: 'blocker', title: '迁移缺列', description: '这个迁移没建 parse_settings', evidence: 'models.py:7613 声明了该列' };
  const p = V.buildChallengePrompt(finding, { file: 'alembic/versions/a.py', lines: '14-28', diffText: '+ sa.Column("id"...)', repo: '/tmp/repo' });
  R.check('提示词含被质疑问题的标题与说明（质疑方要知道在问什么）', /迁移缺列/.test(p) && /parse_settings/.test(p), p.slice(0, 80));
  R.check('提示词含文件路径与 diff 摘要（取证入口）', /alembic\/versions\/a\.py/.test(p) && /sa\.Column/.test(p), '缺少上下文');
  R.check('提示词含仓库根目录（告诉它去哪读）', /仓库根目录/.test(p), '缺少 repo');
  R.check('提示词不含「最初的推理链/其它发现的结论」（隔离上下文，避免迎合）',
    !/原判断的推理|之前的结论|其它发现/.test(p), '出现了不该有的上下文');
  R.check('系统提示要求双向举证（反例 + 支持都要）', /反例/.test(V.VERIFY_SYSTEM) && /支持/.test(V.VERIFY_SYSTEM));
  // v2.28：这条原来守着「过滤不限制取证范围 / 可以读任意文件」那句话。
  // 但**那句话本身违反契约第一章**：对模型直连（没有工具）说「你可以读取仓库里的任意文件」是假的，
  // 模型会照抄「我读了 X 文件」而实际没读（伪证据）。explainer.js 已修过同一处，verify 这是漏网的第二处。
  // 现在按有无工具分口径：有工具才承诺能读，没工具明确说看不到仓库。
  R.check('系统提示（无工具口径）不谎称能读任意文件',
    !/任意文件/.test(V.VERIFY_SYSTEM), '对模型直连承诺了它没有的能力');
  R.check('系统提示（无工具口径）明确告知看不到仓库',
    /没有仓库访问能力|看不到其它文件/.test(V.VERIFY_SYSTEM), '应如实说明能力边界');
  R.check('系统提示（有工具口径）才说明过滤不限制取证范围',
    /过滤只(?:用于|影响)|不限制你能看什么/.test(V.buildVerifySystem(true)), '有工具时该给出完整取证范围');
})();

// ---------- 6. verifyOne：失败降级 ----------
(async () => {
  const finding = { severity: 'blocker', title: 't', description: 'd' };
  // 6.1 finder 返回非 JSON → 不改级别 + 可读原因
  const a = await V.verifyOne({ finder: async () => '我觉得可能是误报吧（没有 JSON）' }, finding, {});
  R.check('R0 finder 输出非 JSON → status=unverified 且不改级别', a.status === 'unverified' && a.finalSeverity === 'blocker', JSON.stringify({ s: a.status, f: a.finalSeverity }));
  R.check('R0 解析失败时给出可读原因（不是静默）', /不是合法 JSON/.test(a.error || ''), a.error);
  // 6.2 finder 抛错 → 同样降级，不冒泡
  const b = await V.verifyOne({ finder: async () => { throw new Error('agent 超时'); } }, finding, {});
  R.check('R0 finder 抛错 → 降级为 unverified 且记录错误（不阻断主流程）', b.status === 'unverified' && /agent 超时/.test(b.error || ''), b.error);
  // 6.3 正常 JSON → 走规则
  const c = await V.verifyOne({
    finder: async () => JSON.stringify({ status: 'refuted', note: '后续迁移补了列', counter: [{ text: '补列', source: 'og_dataset_config.py:12', cmd: 'grep', output: 'hit' }] })
  }, finding, {});
  R.check('正常复核：命中反例 → refuted 且降到 major', c.status === 'refuted' && c.finalSeverity === 'major', JSON.stringify({ s: c.status, f: c.finalSeverity }));
  R.check('正常复核：带上质疑方身份（UI 要显示是谁复核的）', c.verifier && c.verifier.type === 'model', JSON.stringify(c.verifier));
  // 6.4 judge 想抬回 blocker → 被拒（只降不升）
  const d = await V.verifyOne({
    finder: async () => JSON.stringify({ status: 'refuted', counter: [{ text: 'x', cmd: 'g', output: 'o' }] }),
    judge: async () => ({ finalSeverity: 'blocker', status: 'confirmed', reason: '我觉得很严重' })
  }, finding, {});
  R.check('judge 不能把规则已降的级别提回去（只降不升）', d.finalSeverity === 'major', d.finalSeverity);
  // 6.5 judge 可以继续降
  const e = await V.verifyOne({
    finder: async () => JSON.stringify({ status: 'refuted', counter: [{ text: 'x', cmd: 'g', output: 'o' }] }),
    judge: async () => ({ finalSeverity: 'info', status: 'refuted', reason: '完全无关' })
  }, finding, {});
  R.check('judge 可以继续降级（更保守的判定被接受）', e.finalSeverity === 'info', e.finalSeverity);
  // 6.6 同一输入两次判定完全一致（确定性）
  const j1 = V.judgeByRule(finding, { premises: [{ text: 'p', verified: false }] });
  const j2 = V.judgeByRule(finding, { premises: [{ text: 'p', verified: false }] });
  R.check('确定性：同一输入两次规则判定完全一致', JSON.stringify(j1) === JSON.stringify(j2), JSON.stringify(j1));

  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', e && e.stack || e); process.exit(2); });
