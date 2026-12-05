// test/evidence_check_test.js —— 说明侧「平台确定性校验」（规范第六章第②关 / 契约第四章）
//
// 这一层存在的唯一理由：**平台不编译不执行**，所以「声称跑过命令 / 编译通过 / 测试通过」
// 这类产物的真伪，只能由确定性代码判死，不能交给模型（模型没有工具，只会编）。
//
// 本用例逐条锁住 evidenceCheck 的规则（每条都有正例 + 反例）：
//   规则1 path 必须是真实存在的文件
//   规则2 line 必须在文件实际行数内
//   规则3 certainty=confirmed 必须有 ≥1 条 kind=code 的可定位证据
//   规则4 能力越界（命令执行痕迹）→ 判伪证据，certainty 降级 + 记日志
//   规则5 模型来源（source=model）却标 confirmed → 降级为 inferred
//   附加（规范没明说但同样会造假的地方）：路径穿越 / 自述来源造假 / revision 不符 / quote 对不上
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const APP = path.join(__dirname, '..');
const EC = require(path.join(APP, 'src/engine/evidenceCheck'));

let passed = 0, failed = 0;
function ok(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
}

// ---- 临时仓库夹具：真的落两个文件，行数可控（校验要读真实行数）----
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-ev-'));
fs.mkdirSync(path.join(root, 'src'), { recursive: true });
const A_LINES = [
  'function add(a, b) {', '  return a + b;', '}', '', 'function sub(a, b) {',
  '  return a - b;', '}', '', 'module.exports = { add, sub };', '// EOF'
]; // 共 10 行（不留末尾换行，行数 = 10，便于断言「第 10 行合法」）
fs.writeFileSync(path.join(root, 'src/a.js'), A_LINES.join('\n'));
fs.writeFileSync(path.join(root, 'src/b.js'), 'const x = 1;\n');
process.on('exit', () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* 忽略 */ } });
EC.clearCache();

// 静音日志（用例会故意制造伪证据，不该在报告里刷 stderr）
const QUIET = { log: () => {}, root };
const codes = (r) => (r.violations || []).map(v => v.code);
const has = (r, code) => codes(r).includes(code);
const body = (extra) => '**一句话结论**：给 add/sub 做了改写。\n**改动逻辑**：略。\n**影响面**：略。\n**风险点**：略。' + (extra || '');

console.log('== 说明侧平台确定性校验（证据链第②关）==');

// ---------------------------------------------------------------------------
// 规则 1：path 必须真实存在
// ---------------------------------------------------------------------------
ok('R1 正例：证据指向真实存在的文件 → 通过（ok=true，无 E_PATH_MISSING）', () => {
  const r = EC.check({
    body: body(), certainty: 'confirmed', source: 'agent',
    evidence: [{ kind: 'code', path: 'src/a.js', line: 2, quote: 'return a + b;' }],
    hasEvidenceBlock: true
  }, QUIET);
  assert.strictEqual(r.ok, true, '合规证据不该被判死：' + JSON.stringify(r.violations));
  assert.strictEqual(has(r, 'E_PATH_MISSING'), false);
  assert.strictEqual(r.certainty, 'confirmed', '真的读到文件就该保持 confirmed');
  assert.strictEqual(r.stats.code, 1);
});

ok('R1 反例：证据指向不存在的文件 → E_PATH_MISSING，ok=false（引用造假）', () => {
  const r = EC.check({
    body: body(), certainty: 'confirmed', source: 'agent',
    evidence: [{ kind: 'code', path: 'src/does-not-exist.js', line: 2, quote: 'x' }],
    hasEvidenceBlock: true
  }, QUIET);
  assert.strictEqual(r.ok, false, '不存在的路径必须被拦下');
  assert.ok(has(r, 'E_PATH_MISSING'), '要报 E_PATH_MISSING：' + codes(r).join(','));
  assert.strictEqual(r.certainty, 'inferred', 'confirmed 没有了依据 → 降级为 inferred');
});

ok('R1 反例：证据路径越出仓库根（../）→ E_PATH_ESCAPE，且不做存在性读取', () => {
  const r = EC.check({
    body: body(), certainty: 'inferred', source: 'agent',
    evidence: [{ kind: 'code', path: '../../etc/passwd', line: 1 }],
    hasEvidenceBlock: true
  }, QUIET);
  assert.strictEqual(r.ok, false);
  assert.ok(has(r, 'E_PATH_ESCAPE'), codes(r).join(','));
});

// ---------------------------------------------------------------------------
// 规则 2：行号必须在文件实际行数内
// ---------------------------------------------------------------------------
ok('R2 正例：行号在文件行数内（含首行/末行）→ 通过', () => {
  for (const line of [1, 5, 10]) {
    const r = EC.check({
      body: body(), certainty: 'confirmed', source: 'agent',
      evidence: [{ kind: 'code', path: 'src/a.js', line }], hasEvidenceBlock: true
    }, QUIET);
    assert.strictEqual(r.ok, true, `第 ${line} 行应合法：` + JSON.stringify(r.violations));
  }
});

ok('R2 反例：行号超出文件实际行数 → E_LINE_RANGE，ok=false', () => {
  const r = EC.check({
    body: body(), certainty: 'confirmed', source: 'agent',
    evidence: [{ kind: 'code', path: 'src/a.js', line: 9999 }], hasEvidenceBlock: true
  }, QUIET);
  assert.strictEqual(r.ok, false);
  assert.ok(has(r, 'E_LINE_RANGE'), codes(r).join(','));
  assert.ok(/10 行/.test(r.reason), '原因里要写明文件真实行数，便于人工核对：' + r.reason);
});

ok('R2 反例：行号 0 / startLine > endLine → E_LINE_RANGE', () => {
  const r0 = EC.check({
    body: body(), certainty: 'inferred', source: 'agent',
    evidence: [{ kind: 'code', path: 'src/a.js', line: 0 }], hasEvidenceBlock: true
  }, QUIET);
  assert.strictEqual(r0.ok, false);
  assert.ok(has(r0, 'E_LINE_RANGE'));
  const r1 = EC.check({
    body: body(), certainty: 'inferred', source: 'agent',
    evidence: [{ kind: 'code', path: 'src/a.js', startLine: 9, endLine: 3 }], hasEvidenceBlock: true
  }, QUIET);
  assert.strictEqual(r1.ok, false, '契约 §4.1 要求 startLine ≤ endLine');
  assert.ok(has(r1, 'E_LINE_RANGE'));
});

ok('R2 反例：代码证据没有行号 → 不算可定位证据（warning，confirmed 随之降级）', () => {
  const r = EC.check({
    body: body(), certainty: 'confirmed', source: 'agent',
    evidence: [{ kind: 'code', path: 'src/a.js' }], hasEvidenceBlock: true
  }, QUIET);
  assert.ok(has(r, 'E_LINE_MISSING'), '要给「没有行号」提示：' + codes(r).join(','));
  assert.strictEqual(r.stats.code, 0, '没有行号不算可定位证据');
  assert.strictEqual(r.certainty, 'inferred', 'confirmed 降级');
});

// ---------------------------------------------------------------------------
// 规则 3：confirmed 必须有 ≥1 条 kind=code 证据
// ---------------------------------------------------------------------------
ok('R3 正例：confirmed + 1 条 code 证据 → 通过', () => {
  const r = EC.check({
    body: body(), certainty: 'confirmed', source: 'agent',
    evidence: [{ kind: 'code', path: 'src/b.js', line: 1 }], hasEvidenceBlock: true
  }, QUIET);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.certainty, 'confirmed');
  assert.strictEqual(r.downgraded, false);
});

ok('R3 反例：confirmed + 只有 diff 类证据（没有 code）→ E_CONFIRMED_NO_CODE + 降级 inferred', () => {
  const r = EC.check({
    body: body(), certainty: 'confirmed', source: 'agent',
    evidence: [{ kind: 'diff', path: 'src/a.js', line: 2 }], hasEvidenceBlock: true
  }, QUIET);
  assert.strictEqual(r.ok, false);
  assert.ok(has(r, 'E_CONFIRMED_NO_CODE'), codes(r).join(','));
  assert.strictEqual(r.certainty, 'inferred', '契约 §4.3：confirmed 但证据为空 → 退回并降级');
  assert.strictEqual(r.downgraded, true);
});

ok('R3 反例：confirmed 且 evidence 为空数组 → E_CONFIRMED_NO_CODE', () => {
  const r = EC.check({ body: body(), certainty: 'confirmed', source: 'agent', evidence: [], hasEvidenceBlock: true }, QUIET);
  assert.strictEqual(r.ok, false);
  assert.ok(has(r, 'E_CONFIRMED_NO_CODE'));
  assert.strictEqual(r.certainty, 'inferred');
});

// ---------------------------------------------------------------------------
// 规则 4：能力越界 = 伪证据（这条是本次的核心，对应真实事故 B1）
// ---------------------------------------------------------------------------
ok('R4 正例：正文只讲代码事实（不涉及命令/编译/测试）→ 不误报', () => {
  const r = EC.check({
    body: body('**风险点**：默认值需与旧行为一致，边界处 a 或 b 为 undefined。'),
    certainty: 'inferred', source: 'model', evidence: [], hasEvidenceBlock: true
  }, QUIET);
  assert.strictEqual(r.ok, true, '纯代码事实不该被判越界：' + JSON.stringify(r.violations));
  assert.strictEqual(has(r, 'E_FAKE_EVIDENCE'), false);
});

ok('R4 反例：证据里出现 go test 命令痕迹 → 判伪证据 + certainty 降为 unknown', () => {
  const logs = [];
  const r = EC.check({
    body: body(), certainty: 'inferred', source: 'agent',
    evidence: [{ kind: 'code', path: 'src/a.js', line: 2, quote: 'go test ./... → ok 3 passed' }],
    hasEvidenceBlock: true
  }, { root, log: (level, code, payload) => logs.push({ level, code, payload }) });
  assert.strictEqual(r.ok, false, '伪证据必须被拦下');
  assert.ok(has(r, 'E_FAKE_EVIDENCE'), codes(r).join(','));
  assert.strictEqual(r.certainty, 'unknown', '编过证据 → 这份说明的确定性一律 unknown');
  assert.strictEqual(r.stats.fake, 1);
  assert.strictEqual(logs.length, 1, '必须记日志（部署方要能接到告警）');
  assert.strictEqual(logs[0].code, 'E_FAKE_EVIDENCE');
});

ok('R4 反例：命令类 kind（command/log/test）+ cmd/output 字段 → 伪证据，且不进有效证据', () => {
  const r = EC.check({
    body: body(), certainty: 'inferred', source: 'agent',
    evidence: [
      { kind: 'command', cmd: 'go test ./...', output: 'FAIL', exitCode: 1 },
      { kind: 'test', path: 'src/a.js', line: 1 }
    ],
    hasEvidenceBlock: true
  }, QUIET);
  assert.strictEqual(r.ok, false);
  assert.ok(has(r, 'E_FAKE_EVIDENCE'), codes(r).join(','));
  assert.strictEqual(r.stats.fake, 2);
  assert.strictEqual(r.evidence.length, 0, '伪证据不许留在产物里');
});

ok('R4 反例：正文出现测试通过等结论性措辞（非条件句）→ E_CAPABILITY_CLAIM + 最多 inferred', () => {
  const r = EC.check({
    body: '**一句话结论**：改动很小。\n**风险点**：测试全部通过，运行时报错风险为零。',
    certainty: 'confirmed', source: 'agent',
    evidence: [{ kind: 'code', path: 'src/a.js', line: 2 }], hasEvidenceBlock: true
  }, QUIET);
  assert.strictEqual(r.ok, false);
  assert.ok(has(r, 'E_CAPABILITY_CLAIM'), codes(r).join(','));
  assert.strictEqual(r.certainty, 'inferred', '越界结论不能承载 confirmed');
});

ok('R4 正例：同一句写成条件句（需编译验证）→ 只提示，不判死（契约 §1.2 铁律 3 的推荐写法）', () => {
  const r = EC.check({
    body: '**一句话结论**：按源码看缺少 import，会导致编译失败，需编译验证。',
    certainty: 'inferred', source: 'agent', evidence: [], hasEvidenceBlock: true
  }, QUIET);
  assert.strictEqual(r.ok, true, '条件句是推荐写法，不能被判死：' + JSON.stringify(r.violations));
  assert.ok(has(r, 'W_CAPABILITY_HEDGED'), '但要提示它涉及编译：' + codes(r).join(','));
});

// ---------------------------------------------------------------------------
// 规则 5：模型来源不许 confirmed
// ---------------------------------------------------------------------------
ok('R5 反例：source=model 却标 confirmed → E_MODEL_CONFIRMED + 降级 inferred（本用例最关键一条）', () => {
  const r = EC.check({
    body: body(), certainty: 'confirmed', source: 'model',
    // 即使证据本身合规（agent 才可能给出），模型来源也不允许 confirmed
    evidence: [{ kind: 'code', path: 'src/a.js', line: 2 }], hasEvidenceBlock: true
  }, QUIET);
  assert.strictEqual(r.ok, false);
  assert.ok(has(r, 'E_MODEL_CONFIRMED'), codes(r).join(','));
  assert.strictEqual(r.certainty, 'inferred', '模型没有工具，物理上不可能 confirmed');
});

ok('R5 正例：source=agent 且证据合规 → confirmed 保持', () => {
  const r = EC.check({
    body: body(), certainty: 'confirmed', source: 'agent',
    evidence: [{ kind: 'code', path: 'src/a.js', line: 2, quote: 'return a + b;' }], hasEvidenceBlock: true
  }, QUIET);
  assert.strictEqual(r.certainty, 'confirmed');
  assert.strictEqual(has(r, 'E_MODEL_CONFIRMED'), false);
});

ok('R5 反例：平台记录 model，产物自述 agent → E_SOURCE_LIE（来源不许自填）', () => {
  const r = EC.check({
    body: body(), certainty: 'confirmed', source: 'agent', evidence: [], hasEvidenceBlock: true
  }, { root, log: () => {}, source: 'model' });
  assert.strictEqual(r.ok, false);
  assert.ok(has(r, 'E_SOURCE_LIE'), codes(r).join(','));
  assert.strictEqual(r.source, 'model', '来源以平台记录为准');
  assert.strictEqual(r.certainty, 'inferred');
});

// ---------------------------------------------------------------------------
// 附加规则 + 向后兼容
// ---------------------------------------------------------------------------
ok('附加：revision 与目标版本不一致 → E_REVISION_MISMATCH（契约 §4.1）', () => {
  const r = EC.check({
    body: body(), certainty: 'inferred', source: 'agent',
    evidence: [{ kind: 'code', path: 'src/a.js', line: 2, revision: 'old111' }], hasEvidenceBlock: true
  }, { root, log: () => {}, revision: 'new222' });
  assert.strictEqual(r.ok, false);
  assert.ok(has(r, 'E_REVISION_MISMATCH'), codes(r).join(','));
});

ok('附加：quote 在文件里找不到 → 只提示 W_QUOTE_NOT_FOUND，不改 ok 也不降级', () => {
  const r = EC.check({
    body: body(), certainty: 'confirmed', source: 'agent',
    evidence: [{ kind: 'code', path: 'src/a.js', line: 2, quote: '这句代码文件里没有' }], hasEvidenceBlock: true
  }, QUIET);
  assert.ok(has(r, 'W_QUOTE_NOT_FOUND'), codes(r).join(','));
  assert.strictEqual(r.ok, true, '引用对不上是提示，不该判死（缩进/换行差异会误杀）');
  assert.strictEqual(r.certainty, 'confirmed');
});

ok('兼容：老产物（没有证据块）不判死 → ok=true，certainty=inferred，提示 W_NO_EVIDENCE_BLOCK', () => {
  const r = EC.check({ body: body(), hasEvidenceBlock: false }, QUIET);
  assert.strictEqual(r.ok, true, '升级当天所有历史说明不能集体变红');
  assert.ok(has(r, 'W_NO_EVIDENCE_BLOCK'));
  assert.strictEqual(r.certainty, 'inferred');
  assert.strictEqual(r.declared, '');
});

ok('兼容：certainty 写成不认识的值（high）→ E_CERTAINTY_MISSING（warning），按 inferred', () => {
  const r = EC.check({ body: body(), certainty: 'high', source: 'agent', evidence: [], hasEvidenceBlock: true }, QUIET);
  assert.ok(has(r, 'E_CERTAINTY_MISSING'), codes(r).join(','));
  assert.strictEqual(r.certainty, 'inferred');
  assert.strictEqual(r.ok, true, '字段缺失是 warning，不判死');
});

ok('兼容：certainty 大小写不规范（CONFIRMED）→ 归一为 confirmed，仍受规则 5/3 约束', () => {
  const r = EC.check({ body: body(), certainty: 'CONFIRMED', source: 'model', evidence: [], hasEvidenceBlock: true }, QUIET);
  assert.strictEqual(r.declared, 'confirmed', '大小写不该成为绕过校验的口子');
  assert.ok(has(r, 'E_MODEL_CONFIRMED'), codes(r).join(','));
  assert.strictEqual(r.certainty, 'inferred');
});

ok('兼容：证据条目不是对象 → E_EVIDENCE_FORMAT（block），不抛异常', () => {
  const r = EC.check({ body: body(), certainty: 'inferred', source: 'agent', evidence: ['bad'], hasEvidenceBlock: true }, QUIET);
  assert.strictEqual(r.ok, false);
  assert.ok(has(r, 'E_EVIDENCE_FORMAT'), codes(r).join(','));
});

ok('兼容：空/异常入参不抛异常（null / undefined / {}）', () => {
  for (const x of [null, undefined, {}, { body: '' }]) {
    const r = EC.check(x, QUIET);
    assert.strictEqual(typeof r.ok, 'boolean');
    assert.ok(Array.isArray(r.violations));
    assert.ok(['confirmed', 'inferred', 'unknown'].includes(r.certainty));
  }
});

ok('边界：没给 root（无仓库上下文）→ 跳过存在性校验，但格式与能力越界照判', () => {
  const r = EC.check({
    body: 'go test ./... 全部通过', certainty: 'inferred', source: 'agent', evidence: [], hasEvidenceBlock: true
  }, { log: () => {} });
  assert.strictEqual(r.ok, false, '没有仓库也要拦命令痕迹');
  assert.ok(has(r, 'E_FAKE_EVIDENCE') || has(r, 'E_CAPABILITY_CLAIM'), codes(r).join(','));
});

ok('只降不升：任何情况下 certainty 都不会被抬高（confirmed 声明 + 全不合格 → 只会更低）', () => {
  const rank = { confirmed: 2, inferred: 1, unknown: 0 };
  const cases = [
    { certainty: 'inferred', source: 'agent', evidence: [{ kind: 'code', path: 'src/a.js', line: 2 }] },
    { certainty: 'unknown', source: 'agent', evidence: [{ kind: 'code', path: 'src/a.js', line: 2 }] },
    { certainty: 'inferred', source: 'model', evidence: [] }
  ];
  for (const c of cases) {
    const r = EC.check(Object.assign({ body: body(), hasEvidenceBlock: true }, c), QUIET);
    assert.ok(rank[r.certainty] <= rank[c.certainty], `certainty 被抬高了：${c.certainty} → ${r.certainty}`);
  }
});

// ---- 证据块解析（解析错了，后面所有校验都是空转）----
ok('解析：```json 围栏证据块 → 正确抽出 certainty/source/evidence', () => {
  const text = body() + '\n```json\n{"certainty":"confirmed","source":"agent",' +
    '"evidence":[{"kind":"code","path":"src/a.js","line":2,"quote":"return a + b;"}]}\n```';
  const b = EC.parseEvidenceBlock(text);
  assert.strictEqual(b.hasEvidenceBlock, true);
  assert.strictEqual(b.certainty, 'confirmed');
  assert.strictEqual(b.source, 'agent');
  assert.strictEqual(b.evidence.length, 1);
  assert.strictEqual(b.evidence[0].line, 2);
});

ok('解析：没有围栏、直接贴一行 JSON 也能认出来（模型常见写法）', () => {
  const b = EC.parseEvidenceBlock(body() + '\n{"certainty":"inferred","evidence":[]}\n');
  assert.strictEqual(b.hasEvidenceBlock, true);
  assert.strictEqual(b.certainty, 'inferred');
});

ok('解析：```diff 代码块里的 JSON 不被误认成证据块', () => {
  const b = EC.parseEvidenceBlock('```diff\n+{"certainty":"confirmed"}\n```');
  assert.strictEqual(b.hasEvidenceBlock, false);
});

ok('解析：stripEvidenceBlock 去掉证据块，正文不留 JSON（说明卡不能出现裸 JSON）', () => {
  const text = body() + '\n```json\n{"certainty":"inferred","evidence":[]}\n```';
  const stripped = EC.stripEvidenceBlock(text);
  assert.ok(!/certainty/.test(stripped), '正文里不该残留证据块：' + stripped);
  assert.ok(stripped.includes('**一句话结论**'));
});

ok('规则表完整：五条必测规则都在 RULES 里（防止有人悄悄删规则）', () => {
  for (const code of ['E_PATH_MISSING', 'E_LINE_RANGE', 'E_CONFIRMED_NO_CODE', 'E_FAKE_EVIDENCE', 'E_MODEL_CONFIRMED']) {
    assert.ok(EC.RULE_BY_CODE[code], '规则表缺 ' + code);
    assert.ok(EC.RULE_BY_CODE[code].why, '规则必须写明依据（哪一章哪一条）');
  }
});

console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
