// app/test/explain_clean_trace_test.js —— 说明正文不得混入 agent 工具轨迹（验收点 B1~B6）
//
// 起因（用户截图 2026-12-03）：右侧 AI 说明抽屉里本该是「**改动逻辑**」四段正文，
// 实际显示的是 agent 的探查命令：
//   < | | DSL | | invoke name="bash">
//   < | | DSL | | parameter name="command" string="true">cd /repo 2>/dev/null || cd .; pwd; ls; cat go.mod...
// 根因：这一轮 agent 没给出结构化正文，fallbackBody() 把**整段原始输出**（含过程轨迹）兜底成了正文。
//
// 断言口径：写「用户看到的正文长什么样」，不写清洗函数的实现细节。
'use strict';
const assert = require('assert');
const path = require('path');

const APP = path.join(__dirname, '..');
const { cleanAgentTrace, fallbackBody, parseHunkSections } = require(path.join(APP, 'src/engine/explainer'));

let passed = 0, failed = 0;
function ok(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
}

console.log('== 说明正文清洗（B1~B6） ==');

// 现场原文（用户截图里的那几条）
const TRACE = [
  '< | | DSML | | calls>',
  '< | | DSML | | invoke name="bash">',
  '< | | DSML | | parameter name="command" string="true">cd /repo 2>/dev/null || cd .; pwd; ls; cat go.mod 2>/dev/null | head -20< / | | DSML | | parameter>',
  '< / | | DSML | | invoke>',
  '< | | DSML | | invoke name="bash">',
  '< | | DSML | | parameter name="command" string="true">cd /repo 2>/dev/null || cd .; ls *.go | head -50 | grep -n "dropCore|NewDropCore|Dropped()" --include=*.go .< / | | DSML | | parameter>',
  '< / | | DSML | | invoke>',
  '< / | | DSML | | calls>'
].join('\n');

ok('B1a 只有 DSML 包裹行（无 invoke/parameter 字样）也要清掉 —— 现场就有这种残行', () => {
  const only = '< | | DSML | | calls>\n< / | | DSML | | calls>';
  assert.strictEqual(cleanAgentTrace(only).trim(), '', '纯 DSML 容器行没被清掉');
});

ok('B1 工具调用标记（DSML / invoke name= / parameter name=）不出现在正文里', () => {
  const out = cleanAgentTrace(TRACE + '\n\n**改动逻辑**：新增 dropCore 结构，按计数丢弃日志。');
  assert.ok(!/DSML?\s*\|/.test(out), '正文仍含 DSML 标记：' + out.slice(0, 120));
  assert.ok(!/invoke\s+name=/.test(out), '正文仍含 invoke name=');
  assert.ok(!/parameter\s+name=/.test(out), '正文仍含 parameter name=');
});

ok('B2 跑给 agent 看的探查命令（cd /repo、pwd; ls、cat go.mod）不出现在正文里', () => {
  const out = cleanAgentTrace(TRACE + '\n\n**改动逻辑**：新增 dropCore 结构。');
  assert.ok(!/cd \/repo/.test(out), '正文仍含 cd /repo');
  assert.ok(!/cat go\.mod/.test(out), '正文仍含 cat go.mod');
  assert.ok(!/pwd; ls/.test(out), '正文仍含 pwd; ls');
});

ok('B3 用户自己写的 shell 示例（代码块 / 行内代码）必须保留', () => {
  const body = [
    '**改动逻辑**：CI 里新增了构建步骤。',
    '',
    '```bash',
    'cd /repo && npm run build',
    '```',
    '',
    '部署时执行 `cat go.mod` 检查依赖版本。'
  ].join('\n');
  const out = cleanAgentTrace(body);
  assert.ok(out.includes('npm run build'), '代码块里的命令被误删');
  assert.ok(out.includes('cat go.mod'), '行内代码里的命令被误删');
});

ok('B4 只有轨迹、没有任何可读说明时，正文为空（不写垃圾）', () => {
  assert.strictEqual(cleanAgentTrace(TRACE).trim(), '');
  // fallbackBody 是「解析不到结构化段落」时的兜底入口，同样不能把纯轨迹当正文
  assert.strictEqual(fallbackBody(TRACE).trim(), '');
});

ok('B5 轨迹后面跟着真正的说明时，保留说明、丢掉轨迹', () => {
  const out = cleanAgentTrace(TRACE + '\n\n**改动逻辑**：新增 dropCore，按采样率丢弃日志。\n\n**影响面**：仅影响 zapcore 落地。');
  assert.ok(out.includes('**改动逻辑**'), '真正的说明被一起删掉了：' + out.slice(0, 120));
  assert.ok(out.includes('新增 dropCore'), '说明内容丢了');
  assert.ok(!/DSML?\s*\|/.test(out), '轨迹没清干净');
  assert.ok(out.trim().indexOf('**改动逻辑**') === 0, '正文应从有效内容开始，前面不该留空行/残渣');
});

ok('B6 正常正文（不含任何轨迹）原样保留，不被误伤', () => {
  const body = '**改动逻辑**：把重试次数从 3 改成 5。\n\n**为什么这样改**：线上偶发超时。';
  assert.strictEqual(cleanAgentTrace(body), body);
});

// ---------- B4 端到端：只有轨迹的文件不该“看起来生成成功” ----------
// 写入闸门是 `if (body)`；cleanAgentTrace 返回 '' 后 → produced=0 → failCount++ → 任务播报
// 「未产出任何说明（可重试）」。这里直接验这两个函数的配合语义（不打真模型）。
ok('B4b 只有轨迹时 fallbackBody 返回空 → 上层按「未产出」处理，不会写脏正文', () => {
  const traceOnly = [
    '< | | DSML | | calls>',
    '< | | DSML | | invoke name="bash">',
    '< | | DSML | | parameter name="command" string="true">cd /repo 2>/dev/null || cd .; pwd; ls< / | | DSML | | parameter>',
    '< / | | DSML | | invoke>',
    '< / | | DSML | | calls>'
  ].join('\n');
  const body = fallbackBody(traceOnly);
  // 真实写入点的条件就是这个；断言它取假 → 不会进产物
  assert.ok(!body, 'trace-only 仍会写入正文：' + JSON.stringify(body));
});

ok('B7 结构化段落（### hunkId）里的轨迹也要清掉 —— 不是只有兜底路径会中招', () => {
  const raw = [
    '### aa11bb22 drop.go',
    '< | | DSML | | calls>',
    '< | | DSML | | invoke name="bash">',
    '< | | DSML | | parameter name="command" string="true">cd /repo 2>/dev/null || cd .; pwd; ls< / | | DSML | | parameter>',
    '< / | | DSML | | invoke>',
    '',
    '**改动逻辑**：新增 dropCore，按计数丢弃日志。'
  ].join('\n');
  const got = parseHunkSections(raw);
  const body = got['aa11bb22'] || '';
  assert.ok(body.includes('**改动逻辑**'), '说明正文丢了：' + body);
  assert.ok(!/DSML/.test(body), '结构化段落里仍带轨迹：' + body.slice(0, 160));
  assert.ok(!/cd \/repo/.test(body), '结构化段落里仍带探查命令');
});

console.log('\n结果：' + passed + ' 通过，' + failed + ' 失败');
process.exit(failed ? 1 : 0);
