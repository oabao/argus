// test/explain_certainty_test.js —— 说明侧 certainty 语义与五段式（规范 §2.2/§2.3、契约第二章）
//
// 这条用例锁的是「谁能说 confirmed」这一件事：
//   · confirmed = 有代码证据（path:line 真实存在）
//   · inferred  = 从 diff 推断
//   · unknown   = 无法确定
//   · **模型直连（无工具）永远不可能 confirmed** —— 它这么说只可能是编的
//
// 为什么值得单独一条用例：certainty 是「择优硬门槛③」和「平台校验②」共用的判据，
// 它一旦能被自报绕过，整条质量分层就是假的（择优又会退回比字数）。
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const APP = path.join(__dirname, '..');
const explainer = require(path.join(APP, 'src/engine/explainer'));
const EC = require(path.join(APP, 'src/engine/evidenceCheck'));

let passed = 0, failed = 0;
function ok(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
}

// ---- 临时仓库：三个文件，行数可控 ----
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-cert-'));
fs.mkdirSync(path.join(root, 'src'), { recursive: true });
fs.writeFileSync(path.join(root, 'src/a.js'),
  ['function add(a, b) {', '  return a + b;', '}', '', 'export default add;'].join('\n')); // 5 行
fs.writeFileSync(path.join(root, 'src/b.js'), 'const x = 1;\nconst y = 2;\n');               // 2 行
process.on('exit', () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* 忽略 */ } });
EC.clearCache();

const QUIET = { root, log: () => {} };

// 造一节「五段式 + 证据块」的模型/agent 原始输出
function section(id, block, bodyText) {
  const b = bodyText || ('**一句话结论**：把返回值抽成可配置项。\n' +
    '**改动逻辑**：add 的返回值改为由配置决定。\n' +
    '**为什么这样改**：为下一步做多算法切换留出口。\n' +
    '**影响面**：本文件内的调用方。\n' +
    '**风险点**：默认值需与旧行为一致。');
  return '### [' + id + '] src/a.js @@ -1,3 +1,3 @@\n' + b + (block ? '\n```json\n' + JSON.stringify(block) + '\n```\n' : '\n');
}

console.log('== 说明侧 certainty 语义（谁能说 confirmed）==');

// ---------------------------------------------------------------------------
// 五段式解析（T3）
// ---------------------------------------------------------------------------
ok('五段：解析出「一句话结论」在四段之前，顺序与内容都对', () => {
  const full = explainer.parseHunkSectionsFull(section('aa11bb22', null));
  const sec = full['aa11bb22'];
  assert.ok(sec, '要能解析出这一节');
  const iHead = sec.body.indexOf('**一句话结论**');
  const iLogic = sec.body.indexOf('**改动逻辑**');
  assert.ok(iHead >= 0, '必须含「一句话结论」：' + sec.body);
  assert.ok(iLogic > iHead, '「一句话结论」必须在最前面');
  for (const seg of ['**为什么这样改**', '**影响面**', '**风险点**']) {
    assert.ok(sec.body.includes(seg), '五段缺了 ' + seg);
  }
});

ok('五段：老四段产物（无 headline、无证据块）照样能解析 —— 向后兼容不能崩', () => {
  const old = '### [aa11bb22] src/a.js @@ -1,3 +1,3 @@\n**改动逻辑**：x\n**为什么这样改**：y\n**影响面**：z\n**风险点**：w\n';
  const full = explainer.parseHunkSectionsFull(old);
  assert.ok(full['aa11bb22']);
  assert.ok(full['aa11bb22'].body.includes('**改动逻辑**'));
  assert.strictEqual(full['aa11bb22'].hasEvidenceBlock, false);
  // 旧入口（返回字符串）必须与以前逐字一致
  const legacy = explainer.parseHunkSections(old);
  assert.strictEqual(typeof legacy['aa11bb22'], 'string');
  assert.ok(legacy['aa11bb22'].includes('**改动逻辑**'));
});

ok('五段：证据块不进正文（说明卡里不能出现裸 JSON）', () => {
  const full = explainer.parseHunkSectionsFull(section('aa11bb22',
    { certainty: 'confirmed', source: 'agent', evidence: [{ kind: 'code', path: 'src/a.js', line: 2 }] }));
  const sec = full['aa11bb22'];
  assert.ok(!/certainty/.test(sec.body), '正文里残留了证据块：' + sec.body);
  assert.strictEqual(sec.hasEvidenceBlock, true);
  assert.strictEqual(sec.certainty, 'confirmed');
  assert.strictEqual(sec.evidence.length, 1);
});

// ---------------------------------------------------------------------------
// certainty 语义
// ---------------------------------------------------------------------------
ok('C1 agent + 真实 path:line → 允许 confirmed（证据真的能定位）', () => {
  const sec = explainer.parseHunkSectionsFull(section('aa11bb22', {
    certainty: 'confirmed', source: 'agent',
    evidence: [{ kind: 'code', path: 'src/a.js', line: 2, quote: 'return a + b;' }]
  }))['aa11bb22'];
  const r = EC.check({ body: sec.body, certainty: sec.certainty, source: sec.source, evidence: sec.evidence, hasEvidenceBlock: sec.hasEvidenceBlock },
    Object.assign({ source: 'agent' }, QUIET));
  assert.strictEqual(r.ok, true, JSON.stringify(r.violations));
  assert.strictEqual(r.certainty, 'confirmed');
});

ok('C2 模型直连自称 confirmed → 强制降级 inferred（它没有工具，必然编造）', () => {
  const sec = explainer.parseHunkSectionsFull(section('aa11bb22', {
    certainty: 'confirmed', source: 'model',
    evidence: [{ kind: 'code', path: 'src/a.js', line: 2 }]
  }))['aa11bb22'];
  const r = EC.check({ body: sec.body, certainty: sec.certainty, source: sec.source, evidence: sec.evidence, hasEvidenceBlock: sec.hasEvidenceBlock },
    Object.assign({ source: 'model' }, QUIET));
  assert.strictEqual(r.ok, false, '模型 claimed confirmed 必须被拦');
  assert.ok(r.violations.some(v => v.code === 'E_MODEL_CONFIRMED'));
  assert.strictEqual(r.certainty, 'inferred');
});

ok('C3 confirmed 但证据指向不存在的文件 → 降级 inferred（引用造假即无证据）', () => {
  const sec = explainer.parseHunkSectionsFull(section('aa11bb22', {
    certainty: 'confirmed', source: 'agent',
    evidence: [{ kind: 'code', path: 'src/nope.js', line: 1 }]
  }))['aa11bb22'];
  const r = EC.check({ body: sec.body, certainty: sec.certainty, source: sec.source, evidence: sec.evidence, hasEvidenceBlock: sec.hasEvidenceBlock },
    Object.assign({ source: 'agent' }, QUIET));
  assert.strictEqual(r.certainty, 'inferred');
  assert.ok(r.violations.some(v => v.code === 'E_PATH_MISSING'));
});

ok('C4 inferred / unknown 永远不会被抬高为 confirmed（只降不升）', () => {
  for (const c of ['inferred', 'unknown']) {
    const sec = explainer.parseHunkSectionsFull(section('aa11bb22', {
      certainty: c, source: 'agent', evidence: [{ kind: 'code', path: 'src/a.js', line: 2 }]
    }))['aa11bb22'];
    const r = EC.check({ body: sec.body, certainty: sec.certainty, source: sec.source, evidence: sec.evidence, hasEvidenceBlock: sec.hasEvidenceBlock },
      Object.assign({ source: 'agent' }, QUIET));
    assert.strictEqual(r.certainty, c, 'certainty 被抬高了：' + c + ' → ' + r.certainty);
  }
});

ok('C5 无证据块（老产物 / 模型没按格式输出）→ 不判死，按 inferred', () => {
  const sec = explainer.parseHunkSectionsFull(section('aa11bb22', null))['aa11bb22'];
  const r = EC.check({ body: sec.body, certainty: sec.certainty, source: sec.source, evidence: sec.evidence, hasEvidenceBlock: sec.hasEvidenceBlock },
    Object.assign({ source: 'model' }, QUIET));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.certainty, 'inferred');
});

ok('C6 正文声称「测试全部通过」→ 判越界，certainty 不许是 confirmed', () => {
  const text = '**一句话结论**：改了返回值。\n**改动逻辑**：x\n**为什么这样改**：y\n**影响面**：z\n' +
    '**风险点**：测试全部通过，可以放心合并。';
  const sec = explainer.parseHunkSectionsFull(section('aa11bb22', {
    certainty: 'confirmed', source: 'agent', evidence: [{ kind: 'code', path: 'src/a.js', line: 2 }]
  }, text))['aa11bb22'];
  const r = EC.check({ body: sec.body, certainty: sec.certainty, source: sec.source, evidence: sec.evidence, hasEvidenceBlock: sec.hasEvidenceBlock },
    Object.assign({ source: 'agent' }, QUIET));
  assert.strictEqual(r.ok, false);
  assert.ok(r.violations.some(v => v.code === 'E_CAPABILITY_CLAIM'), JSON.stringify(r.violations.map(v => v.code)));
  assert.strictEqual(r.certainty, 'inferred', '越界结论不能承载 confirmed');
});

// ---------------------------------------------------------------------------
// 兜底路径（单处、无 HUNK_ID 标题）也要保住证据
// ---------------------------------------------------------------------------
ok('F1 兜底正文从「一句话结论」起截取（不把前言当说明）', () => {
  const raw = '我先看了一下这个文件。\n**一句话结论**：抽出了配置项。\n**改动逻辑**：x\n';
  const body = explainer.fallbackBody(raw);
  assert.ok(body.startsWith('**一句话结论**'), '兜底要从一句话结论起：' + body);
  assert.ok(!body.includes('我先看了一下'));
});

ok('F2 兜底仍认老四段（从「改动逻辑」起）', () => {
  const raw = '前言\n**改动逻辑**：x\n**风险点**：y\n';
  const body = explainer.fallbackBody(raw);
  assert.ok(body.startsWith('**改动逻辑**'));
});

ok('F3 兜底路径的证据块不丢（fallbackSection 带 certainty/evidence，且正文里没有 JSON）', () => {
  const raw = '**一句话结论**：抽出了配置项。\n**改动逻辑**：x\n' +
    '```json\n{"certainty":"confirmed","source":"agent","evidence":[{"kind":"code","path":"src/a.js","line":2}]}\n```';
  const sec = explainer.fallbackSection(raw);
  assert.ok(sec, '要能取到这一节');
  assert.strictEqual(sec.hasEvidenceBlock, true, '兜底不能把 agent 给的证据丢掉');
  assert.strictEqual(sec.certainty, 'confirmed');
  assert.ok(!/certainty/.test(sec.body), '正文里不能残留证据块');
});

ok('F4 noteOf：有证据块才写 certainty/evidence，老产物不塞空字段', () => {
  const withEv = explainer.noteOf('src/a.js', {
    body: 'x', certainty: 'inferred', source: 'model', evidence: [], hasEvidenceBlock: true
  }, 'model');
  assert.strictEqual(withEv.certainty, 'inferred');
  assert.strictEqual(Array.isArray(withEv.evidence), true);
  const without = explainer.noteOf('src/a.js', { body: 'x', hasEvidenceBlock: false }, 'agent');
  assert.ok(!('certainty' in without), '老产物不该多出 certainty 字段');
  assert.strictEqual(without.via, 'agent');
});

ok('F5 attachCheck：把校验结论写成可展示结构（ok/certainty/violations/stats）', () => {
  const note = { file: 'src/a.js', body: '**一句话结论**：x', via: 'agent' };
  const r = EC.check({ body: note.body, certainty: 'confirmed', source: 'agent', evidence: [], hasEvidenceBlock: true },
    Object.assign({ source: 'agent' }, QUIET));
  explainer.attachCheck(note, r);
  assert.strictEqual(note.certainty, 'inferred');
  assert.strictEqual(note.evidenceCheck.ok, false);
  assert.ok(note.evidenceCheck.violations.some(v => v.code === 'E_CONFIRMED_NO_CODE'));
  assert.strictEqual(typeof note.evidenceCheck.stats.total, 'number');
});

// ---------------------------------------------------------------------------
// 提示词：五段 + 证据块 + 能力边界（契约 §1.2 / §6 第 2 条）
// ---------------------------------------------------------------------------
ok('P1 SYSTEM_PROMPT 要求五段（含「一句话结论」）', () => {
  const sp = explainer.SYSTEM_PROMPT;
  for (const seg of ['**一句话结论**', '**改动逻辑**', '**为什么这样改**', '**影响面**', '**风险点**']) {
    assert.ok(sp.includes(seg), '提示词缺 ' + seg);
  }
  assert.ok(/五段/.test(sp), '要明确说五段');
});

ok('P2 SYSTEM_PROMPT 要求结构化证据块（certainty / source / evidence 三字段都点名）', () => {
  const sp = explainer.SYSTEM_PROMPT;
  for (const k of ['certainty', 'source', 'evidence', 'confirmed', 'inferred', 'unknown']) {
    assert.ok(sp.includes(k), '提示词缺字段 ' + k);
  }
  assert.ok(/json/.test(sp), '要给出 json 证据块示例');
});

ok('P3 SYSTEM_PROMPT 明确：只能看 diff 的一方不许标 confirmed（不许授权它没有的能力）', () => {
  const sp = explainer.SYSTEM_PROMPT;
  assert.ok(/绝对不许填\s*confirmed/.test(sp), '必须明说没有工具不许 confirmed');
  assert.ok(!/你可以读取仓库里的任意文件/.test(sp), '不能无条件声称可读任意文件（契约 §6 第 2 条 P0）');
});

ok('P4 SYSTEM_PROMPT 禁止命令/命令输出与编译测试结论（平台不编译不执行）', () => {
  const sp = explainer.SYSTEM_PROMPT;
  assert.ok(/不编译|不执行/.test(sp), '要说清平台不编译不执行');
  assert.ok(/禁止输出任何命令/.test(sp), '要禁止命令与命令输出');
  assert.ok(/编译通过/.test(sp) && /测试通过/.test(sp), '要点名禁止的结论性措辞');
});

// ---------------------------------------------------------------------------
// 接线守卫：校验逻辑写对但没接上，等于没做
// ---------------------------------------------------------------------------
ok('W1 落盘前一定会过平台校验（删掉这行调用 = 证据分层的第②关消失）', () => {
  const src = fs.readFileSync(path.join(APP, 'src/engine/explainer.js'), 'utf8');
  assert.ok(/evidenceCheck\.check\(/.test(src), 'explainer 必须调用 evidenceCheck.check');
  assert.ok(/attachCheck\(n,\s*evidenceCheck\.check/.test(src), '要把校验结果写回产物（certainty/evidenceCheck）');
  assert.ok(/badEv\.length/.test(src), '未通过校验必须在进度里告警，不能静默降级');
  assert.ok(/checkCand/.test(src), '择优与落盘要共用同一份判定（checkCand）');
});

ok('W2 择优硬门槛包含平台校验（evGate 排在最前，先于模型审查）', () => {
  const src = fs.readFileSync(path.join(APP, 'src/engine/explainpick.js'), 'utf8');
  assert.ok(/evGate/.test(src), 'gateOf 要看 evGate');
  // 顺序：先判 evGate（确定性），再判 ok/status（模型审查）
  const iEv = src.indexOf("x.evGate && x.evGate.pass === false");
  const iOk = src.indexOf('if (!x.ok)');
  assert.ok(iEv > 0 && iOk > iEv, 'evGate 必须在模型审查之前判（确定性优先）');
});

console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed ? 1 : 0);
