// test/diffparse_test.js —— v2.6.32（审计第二波）diff 解析 / 契约 / 成本口径回归测试
// 零依赖、零框架：node test/diffparse_test.js
// 覆盖四件事：
//   1. hunk 超长截断必须打标（truncated = 总行数，行数组不截），hunkBlock 要把「已截断」写进提示词；
//   2. 二进制 / 纯模式变更文件不再被整条丢弃，改为打标 skipped，liteFile 透出，引擎侧过滤并记日志；
//   3. Finding 契约补 evidence（判断依据）：透传、超长截断、老格式（无该字段）不拒收；
//   4. 成本估算：有截断 hunk 时 priceNote 追加说明，skipped 文件不计费。
'use strict';
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');

const APP = path.join(__dirname, '..');

let passed = 0, failed = 0;
function ok(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
}
async function okAsync(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
}

// 造一个「单个 hunk、共 n 行」的 unified diff（整文件新增，最容易触发截断）
function bigHunkDiff(n) {
  const lines = Array.from({ length: n }, (_, i) => '+line ' + i);
  return ['diff --git a/big.txt b/big.txt', 'new file mode 100644', '--- /dev/null', '+++ b/big.txt',
    `@@ -0,0 +1,${n} @@`].concat(lines).join('\n');
}

(async () => {
  console.log('== v2.6.32 diff 解析 / 契约 / 成本口径 ==');

  const dp = require(path.join(APP, 'src/core/diffparse'));
  const { parseUnifiedDiff, decorateHunks, liteFile, MAX_DIFF_LINES } = dp;
  const { validateFinding, validateFindings } = require(path.join(APP, 'src/core/contract'));
  const { hunkBlock } = require(path.join(APP, 'src/engine/explainer'));
  const { estimateFromFiles, priceNoteOf, TRUNC_NOTE } = require(path.join(APP, 'src/engine/cost'));

  // ---------- 1. hunk 静默截断 → 显式打标 ----------
  ok('截断：200 行 hunk 打标 truncated=200，行数组完整、diffText 仍 120 行', () => {
    const files = decorateHunks(parseUnifiedDiff(bigHunkDiff(200)));
    assert.strictEqual(files.length, 1);
    const h = files[0].hunks[0];
    assert.strictEqual(h.truncated, 200, 'truncated 必须是该 hunk 的总行数');
    assert.strictEqual(h.lines.length, 200, '行数组保留完整（指纹与增量检测口径不变）');
    assert.strictEqual(h.diffText.split('\n').length, 120, 'diffText 仍只留前 ' + MAX_DIFF_LINES + ' 行');
    assert.ok(!h.changed, 'changed 中间字段仍要清掉');
  });

  ok('截断：未超长的 hunk 不带 truncated（不误报）', () => {
    const files = decorateHunks(parseUnifiedDiff(bigHunkDiff(120)));
    assert.strictEqual(files[0].hunks[0].truncated, undefined, '正好 120 行不算截断');
    const f2 = decorateHunks(parseUnifiedDiff(bigHunkDiff(121)))[0].hunks[0];
    assert.strictEqual(f2.truncated, 121);
  });

  ok('截断：hunkBlock 在残片末尾明确告知总行数（模型/agent 必须知道）', () => {
    const files = decorateHunks(parseUnifiedDiff(bigHunkDiff(200)));
    const h = files[0].hunks[0];
    const block = hunkBlock([h]);
    assert.ok(block.includes(`…（此处改动共 200 行，已截断，完整内容见仓库文件）`), '应追加截断说明：' + block.slice(-120));
    assert.ok(block.includes('[HUNK_ID] ' + h.id));
    assert.ok(block.trimEnd().endsWith('）'), '截断说明应在该 hunk 块的最末');
    // 未截断的 hunk 不带这行
    const small = decorateHunks(parseUnifiedDiff(bigHunkDiff(10)))[0].hunks[0];
    assert.ok(!hunkBlock([small]).includes('已截断'));
  });

  // ---------- 2. 二进制 / 纯 mode 文件保留 ----------
  const MIXED = [
    'diff --git a/logo.png b/logo.png',
    'index 1111111..2222222 100644',
    'Binary files a/logo.png and b/logo.png differ',
    'diff --git a/run.sh b/run.sh',
    'old mode 100644',
    'new mode 100755',
    'diff --git a/a.js b/a.js',
    '--- a/a.js',
    '+++ b/a.js',
    '@@ -1 +1 @@',
    '-const a = 1;',
    '+const a = 2;'
  ].join('\n');

  ok('二进制/纯模式：不再被丢弃，分别打标 binary / mode-only', () => {
    const files = decorateHunks(parseUnifiedDiff(MIXED));
    assert.strictEqual(files.length, 3, '三个文件条目都要保留（此前只剩 a.js）');
    const by = Object.fromEntries(files.map(f => [f.path, f]));
    assert.strictEqual(by['logo.png'].skipped, 'binary');
    assert.strictEqual(by['logo.png'].hunks.length, 0);
    assert.strictEqual(by['run.sh'].skipped, 'mode-only');
    assert.strictEqual(by['run.sh'].hunks.length, 0);
    assert.strictEqual(by['a.js'].skipped, undefined, '有 hunk 的文件不带 skipped');
    assert.strictEqual(by['a.js'].hunks.length, 1);
    assert.ok(!('binary' in by['logo.png']), '内部标记不得泄漏到对外结构');
  });

  ok('二进制/纯模式：liteFile 透出 skipped 供前端渲染徽章', () => {
    const files = decorateHunks(parseUnifiedDiff(MIXED));
    const lite = Object.fromEntries(files.map(f => [f.path, liteFile(f)]));
    assert.strictEqual(lite['logo.png'].skipped, 'binary');
    assert.strictEqual(lite['run.sh'].skipped, 'mode-only');
    assert.strictEqual(lite['a.js'].skipped, '', '普通文件给空串（前端 falsy 判断即可）');
    assert.strictEqual(lite['a.js'].added, 1);
    assert.strictEqual(lite['a.js'].removed, 1);
    assert.strictEqual(lite['logo.png'].added, 0, '被跳过的文件没有增删行');
    assert.deepStrictEqual(lite['logo.png'].hunks, []);
  });

  ok('二进制：只有扩展名线索（无 Binary files 行）也能识别', () => {
    const t = ['diff --git a/photo.JPEG b/photo.JPEG', 'index aaa..bbb 100644'].join('\n');
    const f = decorateHunks(parseUnifiedDiff(t))[0];
    assert.strictEqual(f.skipped, 'binary', '上游只给路径时用扩展名兜底');
  });

  ok('二进制：GIT binary patch 的 base85 正文不得被当成 hunk 行', () => {
    const t = [
      'diff --git a/blob.bin b/blob.bin',
      'index 111..222 100644',
      'GIT binary patch',
      'literal 8',
      'PcmZ?wbhEHbRA@=o0000',
      '',
      'literal 0',
      'HcmV?d00001'
    ].join('\n');
    const f = decorateHunks(parseUnifiedDiff(t))[0];
    assert.strictEqual(f.hunks.length, 0, '二进制补丁正文不能进 hunks');
    assert.strictEqual(f.skipped, 'binary');
  });

  // ---------- 3. 引擎侧：explainer 过滤零 hunk 文件 + 记日志 ----------
  await okAsync('说明生成：deriveFiles 过滤零 hunk 文件，并在 ctx.report 说明跳过数量', async () => {
    const { createExplainer } = require(path.join(APP, 'src/engine/explainer'));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-skip-'));
    const git = (...a) => execFileSync('git', a, { cwd: tmp, stdio: 'pipe' });
    git('init', '-q', '.');
    git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
    git('config', 'core.fileMode', 'true');
    fs.writeFileSync(path.join(tmp, 'a.js'), 'function add(a, b) {\n  return a + b;\n}\n');
    fs.writeFileSync(path.join(tmp, 'run.sh'), 'echo hi\n');
    git('add', '-A'); git('commit', '-qm', 'v1');
    // 第二提交：文本改动 + 权限变化（纯模式）+ 新增二进制文件
    fs.writeFileSync(path.join(tmp, 'a.js'), 'function add(a, b) {\n  if (typeof a !== "number") throw new Error("bad");\n  return a + b;\n}\n');
    fs.chmodSync(path.join(tmp, 'run.sh'), 0o755);
    fs.writeFileSync(path.join(tmp, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0xff, 0x00]));
    git('add', '-A'); git('commit', '-qm', 'v2');

    const logs = [];
    let handler = null;
    createExplainer({
      artifacts: { loadReview: async () => null, saveReview: async () => {} },
      llm: {
        loadSettings: () => ({}), resolveLLM: () => ({ model: 'fake' }),
        llmChat: async () => '**改动逻辑**：加类型校验\n**为什么这样改**：防止 NaN\n**影响面**：无\n**风险点**：无'
      },
      kb: { buildBlock: async () => ({ block: '', used: 0 }) }, agent: null,
      queue: { on: (t, h) => { if (t === 'generate') handler = h; } }
    });
    const ctx = { report: l => logs.push(l), touch: () => {}, isCanceled: () => false };
    await handler({ payload: { repo: tmp, base: 'HEAD~1', target: 'HEAD', key: 'k', useKb: false, viaAgent: false } }, ctx);

    assert.ok(logs.some(l => l.includes('跳过 2 个二进制/纯模式变更文件')),
      '应有「跳过 N 个二进制/纯模式变更文件」，日志：' + logs.join(' | '));
    assert.ok(!logs.some(l => l.includes('这些改动已经不存在了')), '不该误报「改动已不存在」：' + logs.join(' | '));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  await okAsync('说明生成：全是二进制/纯模式变更时给出准确提示（不说「已不存在」）', async () => {
    const { createExplainer } = require(path.join(APP, 'src/engine/explainer'));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-skip2-'));
    const git = (...a) => execFileSync('git', a, { cwd: tmp, stdio: 'pipe' });
    git('init', '-q', '.');
    git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
    git('config', 'core.fileMode', 'true');
    fs.writeFileSync(path.join(tmp, 'run.sh'), 'echo hi\n');
    git('add', '-A'); git('commit', '-qm', 'v1');
    fs.chmodSync(path.join(tmp, 'run.sh'), 0o755);
    fs.writeFileSync(path.join(tmp, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]));
    git('add', '-A'); git('commit', '-qm', 'v2');

    const logs = [];
    let handler = null;
    createExplainer({
      artifacts: { loadReview: async () => null, saveReview: async () => {} },
      llm: { loadSettings: () => ({}), resolveLLM: () => ({ model: 'fake' }), llmChat: async () => { throw new Error('不应调用模型'); } },
      kb: { buildBlock: async () => ({ block: '', used: 0 }) }, agent: null,
      queue: { on: (t, h) => { if (t === 'generate') handler = h; } }
    });
    await handler({ payload: { repo: tmp, base: 'HEAD~1', target: 'HEAD', key: 'k', useKb: false, viaAgent: false } },
      { report: l => logs.push(l), touch: () => {}, isCanceled: () => false });
    assert.ok(logs.some(l => l.includes('只有二进制/纯模式变更')), '应给出准确原因：' + logs.join(' | '));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // ---------- 4. 引擎侧：detector 的 deriveFiles 同样过滤 ----------
  ok('评审发现：detector.deriveFiles 过滤零 hunk（MR diffText 路径）并记日志', () => {
    const { createDetector } = require(path.join(APP, 'src/engine/detector'));
    const det = createDetector({
      artifacts: { loadReview: async () => null, saveReview: async () => {} },
      llm: { loadSettings: () => ({}), reviewModelsInUse: () => [], llmChat: async () => '{}' },
      kb: { buildBlock: () => ({ block: '', used: 0 }) }, queue: { on: () => {} }, rules: null, agent: null
    });
    const logs = [];
    const files = det.deriveFiles({ repo: 'gitlab-mr:1', diffText: MIXED }, { report: l => logs.push(l) });
    assert.strictEqual(files.length, 1, '只保留有 hunk 的 a.js');
    assert.strictEqual(files[0].path, 'a.js');
    assert.strictEqual(files.skippedCount, 2);
    // 不传 ctx 时不应抛错（收尾清理 alive 集合的调用就属于这种）
    assert.strictEqual(det.deriveFiles({ repo: 'gitlab-mr:1', diffText: MIXED }).length, 1);
  });

  // ---------- 5. 契约：evidence ----------
  const HID = decorateHunks(parseUnifiedDiff(MIXED)).find(f => f.path === 'a.js').hunks[0].id;
  const base = { hunkId: HID, severity: 'major', category: 'bug', confidence: 'high', title: '空值未校验' };

  ok('契约：evidence 原样透传（去首尾空白）', () => {
    const f = validateFinding({ ...base, description: 'd', evidence: '  第 2 行 typeof 只挡了 a，b 仍可能为 undefined  ' });
    assert.strictEqual(f.evidence, '第 2 行 typeof 只挡了 a，b 仍可能为 undefined');
  });

  ok('契约：evidence 上限 600 字，且截断必须留痕（末尾 …，不能静默切半句）', () => {
    // v2.15.29：原来 200 字硬切、不加省略号 —— 用户看到「…明确写『等」以为界面没渲染完。
    const short = validateFinding({ ...base, evidence: '证'.repeat(300) });
    assert.strictEqual(short.evidence.length, 300, '300 字以内应完整保留');
    assert.ok(!short.evidence.endsWith('…'), '未截断不该有省略号');
    const f = validateFinding({ ...base, evidence: '证'.repeat(900) });
    assert.strictEqual(f.evidence.length, 600, '超过 600 才截断');
    assert.ok(f.evidence.endsWith('…'), '截断必须以省略号留痕');
  });

  ok('契约：老格式（无 evidence 字段）不拒收，落为空串', () => {
    const f = validateFinding({ ...base, description: 'only desc' });
    assert.ok(f, '缺 evidence 不应被判为非法');
    assert.strictEqual(f.evidence, '');
    const r = validateFindings([{ ...base }], new Set([HID]));
    assert.strictEqual(r.findings.length, 1);
    assert.strictEqual(r.dropped.length, 0);
    assert.strictEqual(r.findings[0].evidence, '');
  });

  ok('契约：evidence 非字符串输入不炸（归一化为字符串）', () => {
    assert.strictEqual(validateFinding({ ...base, evidence: null }).evidence, '');
    assert.strictEqual(validateFinding({ ...base, evidence: 123 }).evidence, '123');
    assert.strictEqual(validateFinding({ ...base, evidence: { a: 1 } }).evidence, '[object Object]');
  });

  ok('Detector 提示词：要求 evidence 且禁止编造依据', () => {
    const { FINDINGS_SYSTEM } = require(path.join(APP, 'src/engine/detector'));
    assert.ok(FINDINGS_SYSTEM.includes('evidence（判断依据：引用相关代码或行为事实，≤300字）'),
      '字段清单里要有 evidence 及其长度约束');
    const tail = FINDINGS_SYSTEM.split('\n').pop();
    assert.ok(tail.includes('evidence') && tail.includes('禁止'), '第 4 条要强调依据必须来自给定材料');
  });

  // 2026-11-26 线上反馈：用户看到一条「严重」发现，依据写着「未在本次 diff 中给出」，
  // 追问「运行 AI 检查不是要求扫描整个代码库吗」。根因是提示词对**模型直连**也写着
  // 「你有权读取仓库 / 必须结合全库代码判断」——而模型没有任何读取能力。
  // 后果：诚实的模型只能写「未在 diff 中给出」，不诚实的会编造「我查了 xxx 文件」。
  ok('Detector 提示词：能力边界按执行者分两版（模型直连不得被要求读仓库）', () => {
    const { FINDINGS_SYSTEM, FINDINGS_SYSTEM_MODEL } = require(path.join(APP, 'src/engine/detector'));
    // agent 版：必须保留「去读仓库」的强要求（不能为了模型退让）
    assert.ok(FINDINGS_SYSTEM.includes('你有权读取仓库里的任意文件'), 'agent 版要保留读仓库授权');
    assert.ok(FINDINGS_SYSTEM.includes('判断必须结合全库代码'), 'agent 版要保留全库取证要求');
    // 模型版：如实声明看不到仓库，且把「待核对」的严重度压到 minor
    assert.ok(FINDINGS_SYSTEM_MODEL.includes('你只能看到我给出的材料'), '模型版要如实说明材料范围');
    assert.ok(!FINDINGS_SYSTEM_MODEL.includes('你有权读取'), '模型版不得声称能读仓库');
    assert.ok(!FINDINGS_SYSTEM_MODEL.includes('结合全库代码'), '模型版不得要求全库取证');
    assert.ok(FINDINGS_SYSTEM_MODEL.includes('不得声称你查看过某个没有被给出的文件') ||
      FINDINGS_SYSTEM_MODEL.includes('不要假装能看别处'), '模型版要禁止伪造取证');
    // 口径（用户 2026-11-26 拍板）：上下文缺失的**不要标记为问题**——不是降级成 minor/待核对，
    // 而是直接不报。理由是这类条目对评审人是噪音，且按指标口径必然被驳回、计成误报。
    assert.ok(FINDINGS_SYSTEM_MODEL.includes('以下一律**不要报**'), '模型版要明确「上下文不足不报」');
    assert.ok(FINDINGS_SYSTEM_MODEL.includes('来凑一条'), '模型版要禁止用「需要核对/待确认」凑条目');
    assert.ok(!FINDINGS_SYSTEM_MODEL.includes('severity 最高只能给 minor'), '不该退化成「降级 minor」的老口径');
    // 两版的输出契约必须一致（否则解析侧要分叉）
    const ev = 'evidence（判断依据：引用相关代码或行为事实，≤300字）';
    assert.ok(FINDINGS_SYSTEM_MODEL.includes(ev), '模型版的字段清单要与 agent 版一致');
    assert.ok(/evidence[^\n]*禁止/.test(FINDINGS_SYSTEM_MODEL.split('\n').pop()), '模型版末条同样要禁止编造');
  });

  // ---------- 6. 成本估算口径 ----------
  ok('成本：有截断 hunk 时 priceNote 追加说明', () => {
    const files = decorateHunks(parseUnifiedDiff(bigHunkDiff(200)));
    const est = estimateFromFiles(files, 'explain');
    assert.ok(est.truncated, '应识别出截断');
    assert.ok(est.priceNote.includes('含超长改动，实际内容比估算所用文本更长'), 'priceNote：' + est.priceNote);
    assert.ok(est.priceNote.endsWith(TRUNC_NOTE));
    // 无截断时不追加
    const small = estimateFromFiles(decorateHunks(parseUnifiedDiff(bigHunkDiff(10))), 'explain');
    assert.strictEqual(small.truncated, false);
    assert.ok(!small.priceNote.includes('超长改动'));
    assert.strictEqual(small.priceNote, priceNoteOf(false));
  });

  ok('成本：skipped 文件（二进制/纯模式）不计费', () => {
    const files = decorateHunks(parseUnifiedDiff(MIXED));
    const est = estimateFromFiles(files, 'explain');
    assert.strictEqual(est.fileCount, 1, '只有 a.js 计费');
    assert.strictEqual(est.files.length, 1);
    assert.strictEqual(est.files[0].path, 'a.js');
    assert.strictEqual(est.totalHunks, 1);
    assert.ok(est.totalIn > 0);
    // 只有 skipped 文件时几乎不花钱（只剩系统提示词量级）
    const onlySkip = estimateFromFiles(decorateHunks(parseUnifiedDiff(
      ['diff --git a/logo.png b/logo.png', 'Binary files a/logo.png and b/logo.png differ'].join('\n'))), 'explain');
    assert.strictEqual(onlySkip.fileCount, 0);
    assert.strictEqual(onlySkip.totalHunks, 0);
    assert.strictEqual(onlySkip.estCost, 0);
  });

  // ---------- 5. v2.15.18（P0）：路径解析不能被「路径里自带 b/」带偏 ----------
  // 真实报障：目录叫 db/（或 lib/、web/…）时，文件树显示 `x.py b/backend/onnx/db/x.py`，
  // 点「加载差异」永远停在「加载中…」——因为拿这个假路径去 git 取 diff 一条都匹配不到。
  // 根因是 /b\/(.+)$/ 没锚定，第一个 "b/" 出现在 db/ 上。
  await okAsync('路径含 b/ 片段（db/、lib/、web/）时，path 必须解析正确', async () => {
    const { parseUnifiedDiff } = require('../src/core/diffparse');
    const diff = [
      'diff --git a/backend/onnx/db/x.py b/backend/onnx/db/x.py',
      'new file mode 100644',
      'index 0000000..1111111',
      '--- /dev/null',
      '+++ b/backend/onnx/db/x.py',
      '@@ -0,0 +1 @@',
      '+y=2',
      'diff --git a/web/lib/y.js b/web/lib/y.js',
      'index 1111111..2222222 100644',
      '--- a/web/lib/y.js',
      '+++ b/web/lib/y.js',
      '@@ -1 +1 @@',
      '-a',
      '+b',
      ''
    ].join('\n');
    const files = parseUnifiedDiff(diff);
    assert.deepStrictEqual(files.map(f => f.path), ['backend/onnx/db/x.py', 'web/lib/y.js']);
    assert.strictEqual(files[0].status, 'A');
    assert.strictEqual(files[1].status, 'M');
    // 旧实现会产出 `x.py b/backend/onnx/db/x.py` 这种带空格的假路径
    assert.ok(files.every(f => !/\s/.test(f.path)), '路径里不该出现空格：' + JSON.stringify(files.map(f => f.path)));
  });

  await okAsync('重命名：path 取新路径、oldPath 取旧路径（即使两者都含 b/）', async () => {
    const { parseUnifiedDiff } = require('../src/core/diffparse');
    const diff = [
      'diff --git a/src/db/a.py b/src/db/b.py',
      'similarity index 90%',
      'rename from src/db/a.py',
      'rename to src/db/b.py',
      'index 1111111..2222222 100644',
      '--- a/src/db/a.py',
      '+++ b/src/db/b.py',
      '@@ -1 +1 @@',
      '-x',
      '+y',
      ''
    ].join('\n');
    const [f] = parseUnifiedDiff(diff);
    assert.strictEqual(f.path, 'src/db/b.py');
    assert.strictEqual(f.oldPath, 'src/db/a.py');
    assert.strictEqual(f.status, 'R');
  });

  await okAsync('删除文件（+++ /dev/null）不把 path 清空', async () => {
    const { parseUnifiedDiff } = require('../src/core/diffparse');
    const diff = [
      'diff --git a/db/gone.py b/db/gone.py',
      'deleted file mode 100644',
      'index 1111111..0000000',
      '--- a/db/gone.py',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-x',
      ''
    ].join('\n');
    const [f] = parseUnifiedDiff(diff);
    assert.strictEqual(f.path, 'db/gone.py');
    assert.strictEqual(f.status, 'D');
  });

  await okAsync('路径含空格（git 会加引号）：a/x y b/x y → path 还原为带空格的原路径', async () => {
    const { parseUnifiedDiff } = require('../src/core/diffparse');
    const diff = [
      'diff --git "a/db/a b.py" "b/db/a b.py"',
      'index 1111111..2222222 100644',
      '--- "a/db/a b.py"',
      '+++ "b/db/a b.py"',
      '@@ -1 +1 @@',
      '-x',
      '+y',
      ''
    ].join('\n');
    const [f] = parseUnifiedDiff(diff);
    assert.strictEqual(f.path, 'db/a b.py');
  });

  // 端到端复现「加载差异点了没用」：拿解析出的 path 去 git 取 diff，必须取得到内容
  await okAsync('端到端：目录含 db/ 的真实仓库，用解析出的 path 能取回该文件的 diff', async () => {
    const { parseUnifiedDiff } = require('../src/core/diffparse');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-dbpath-'));
    const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
    const git = (...a) => execFileSync('git', a, { cwd: tmp, stdio: 'pipe', env }).toString();
    fs.mkdirSync(path.join(tmp, 'backend/onnx/db'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'backend/onnx/db/base.py'), 'x=1\n');
    git('init', '-q', '-b', 'main'); git('add', '.'); git('commit', '-q', '-m', 'init');
    fs.writeFileSync(path.join(tmp, 'backend/onnx/db/base.py'), 'x=2\n');
    fs.writeFileSync(path.join(tmp, 'backend/onnx/db/new.py'), 'y=2\n');
    git('add', '.');
    const raw = git('diff', 'HEAD', '--cached', '--', '.');
    const files = parseUnifiedDiff(raw);
    assert.ok(files.length === 2, '应解析出 2 个文件，实际 ' + files.length);
    for (const f of files) {
      const back = git('diff', 'HEAD', '--cached', '--', f.path);
      assert.ok(back.length > 0, `用解析出的路径 ${JSON.stringify(f.path)} 取不回 diff（这正是「加载差异」点了没反应的原因）`);
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
