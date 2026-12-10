// test/verify_capability_test.js —— 复核能力预检
//
// 要解决的问题（用户明确要求「加吧，做完整」）：
// 平台有两条复核路径，能力差别极大——本地 agent 能读仓库取证，模型直连只能逻辑推断。
// 此前界面上几乎不可区分。典型事故链：
//   agent 桥接挂了 → 静默降级 → 模型照样说「我检查了相关文件，没发现别处有校验」
//   → 用户以为有取证 → 据此驳回了本来正确的发现。
// 降级信息虽然写进了审查时间线，但要**点开详情、展开时间线**才看得到。
//
// 本组用例守的是：**点复核之前就能知道这次能不能取证**，且四种档位不能混。
'use strict';
const assert = require('assert');
const path = require('path');

const APP = path.join(__dirname, '..');
const P = require(path.join(APP, 'src/engine/verifyPreflight.js'));

let pass = 0, fail = 0;
const ok = (n, fn) => {
  try { fn(); pass++; console.log('  ✓ ' + n); }
  catch (e) { fail++; console.log('  ✗ ' + n + '\n      ' + (e.message || e)); }
};

console.log('== 四种档位必须互不混淆 ==');

ok('C1 桥接连通，CLI 与仓库分别说明，取证由执行确认', () => {
  const r = P.describeCapability({ configuredType: 'agent', probe: { ok: true, agent: 'claude' } });
  assert.strictEqual(r.capability, 'connected');
  assert.strictEqual(r.canCollectEvidence, false);
  assert.ok(/桥接已连通/.test(r.title) && /CLI 状态未知/.test(r.detail) && /仓库路径未确认/.test(r.detail), r.title);
  assert.ok(/claude/.test(r.detail), '应说明是哪个 agent');
});

ok('C2 agent 配了但不可用 → 必须是「将降级·无法取证」，并带出错误原因', () => {
  const r = P.describeCapability({ configuredType: 'agent', probe: { ok: false, error: 'ECONNREFUSED 127.0.0.1:8790' } });
  assert.strictEqual(r.capability, 'degraded', '这是最容易让人误判的档，不能归到别的档');
  assert.strictEqual(r.canCollectEvidence, false);
  assert.ok(/降级/.test(r.title), r.title);
  assert.ok(/无法取证|不读仓库|逻辑审阅/.test(r.detail), '必须说清后果，不能只说"不可用"');
  assert.ok(/ECONNREFUSED/.test(r.probeError), '要把错误原因给出来，否则用户没法排查');
});

ok('C3 配了 agent 但还没探测 → 「未探测」，不许假装可用也不许假装不可用', () => {
  const r = P.describeCapability({ configuredType: 'agent', probe: null });
  assert.strictEqual(r.capability, 'unknown');
  assert.strictEqual(r.canCollectEvidence, false, '没探测就不能声称能取证');
  assert.ok(!/可用/.test(r.title), '不能因未探测就说可用');
  assert.ok(/未探测/.test(r.title), r.title);
});

ok('C4 配置就是模型 → 「仅逻辑审阅」，明确说读不到仓库', () => {
  const r = P.describeCapability({ configuredType: 'model', probe: null });
  assert.strictEqual(r.capability, 'logic_only');
  assert.strictEqual(r.canCollectEvidence, false);
  assert.ok(/逻辑审阅/.test(r.title), r.title);
  assert.ok(/读不到|读取不到|只看得到/.test(r.detail), '要说清能力边界，不能含糊');
});

ok('C5 探测只报告连通状态，无法承诺取证', () => {
  const cases = [
    { configuredType: 'agent', probe: { ok: true } },
    { configuredType: 'agent', probe: { ok: false, error: 'x' } },
    { configuredType: 'agent', probe: null },
    { configuredType: 'model', probe: null },
    {}
  ];
  for (const c of cases) {
    const r = P.describeCapability(c);
    assert.strictEqual(r.canCollectEvidence, false, JSON.stringify(c) + ' → ' + r.capability);
  }
});

ok('C5b 桥接连通仍要区分未安装 CLI 和已找到 CLI', () => {
  const probe = { ok: true, agent: 'claude', repoResolved: true, cliAvailable: false };
  const missing = P.describeCapability({ configuredType: 'agent', probe });
  assert.strictEqual(missing.capability, 'degraded');
  assert.ok(missing.detail.includes('未找到 claude'));
  const ready = P.describeCapability({ configuredType: 'agent', probe: { ...probe, cliAvailable: true } });
  assert.ok(ready.detail.includes('已找到 CLI') && ready.detail.includes('仓库路径已解析') && !ready.canCollectEvidence);
});

ok('C6 空输入不炸，按模型直连处理（安全默认：不承诺取证）', () => {
  const r = P.describeCapability();
  assert.ok(r && r.capability, '不能返回 undefined');
  assert.strictEqual(r.canCollectEvidence, false);
  assert.strictEqual(r.capability, 'logic_only');
});

ok('C7 每个档位都必须有可读的 title 与 detail（界面不出现空白徽标）', () => {
  const cases = [
    { configuredType: 'agent', probe: { ok: true } },
    { configuredType: 'agent', probe: { ok: false, error: 'e' } },
    { configuredType: 'agent', probe: null },
    { configuredType: 'model', probe: null }
  ];
  for (const c of cases) {
    const r = P.describeCapability(c);
    assert.ok(r.title && r.title.length > 3, '缺 title：' + JSON.stringify(c));
    assert.ok(r.detail && r.detail.length > 10, '缺 detail：' + JSON.stringify(c));
  }
});

ok('C8 探测错误过长要截断（不能把整段堆栈塞进界面）', () => {
  const r = P.describeCapability({ configuredType: 'agent', probe: { ok: false, error: 'x'.repeat(2000) } });
  assert.ok(r.probeError.length <= 300, '实际 ' + r.probeError.length);
});

console.log('\n== 接口与前端接线 ==');

const fs = require('fs');
const API_SRC = fs.readFileSync(path.join(APP, 'src/http/api.js'), 'utf8');
const APP_SRC = fs.readFileSync(path.join(APP, 'public/app.js'), 'utf8');
const HTML_SRC = fs.readFileSync(path.join(APP, 'public/index.html'), 'utf8');

ok('C9 有预检接口，且只在配置要 agent 时才真去探测', () => {
  assert.ok(/\/api\/findings\/verify\/capability/.test(API_SRC), '缺少预检接口');
  // v2.34.4：原来用「if (configuredType === 'agent') ＋ 200 字内出现 agentStatus」的
  // 字窗口粗判。现在两者之间插入了「按 verify.verifier.agent 解析出真实 runner」的逻辑
  // （resolveVerifierCfg），200 字装不下 —— 是实现变复杂了，不是语义退步。
  // 改成按结构判定：① 探测确实被 configuredType === 'agent' 这个条件包住；
  //                 ② agentStatus 只在那个分支里被调用（模型直连路径没有它）。
  const capAt = API_SRC.indexOf("pathname === '/api/findings/verify/capability'");
  assert.ok(capAt >= 0, '缺少预检接口');
  // 取该接口的整个分支（到下一个 if (req.method 为止）
  const nextIf = API_SRC.indexOf('if (req.method', capAt + 10);
  const seg = API_SRC.slice(capAt, nextIf > 0 ? nextIf : capAt + 6000);
  assert.ok(/if \(configuredType === 'agent'\)/.test(seg), '应只在配置要 agent 时才进入探测分支');
  assert.ok(/agentStatus\(/.test(seg), '探测分支里应真的调用 agentStatus');
  // agentStatus 必须出现在 configuredType 判断之后（不能提到外面无条件执行）
  assert.ok(seg.indexOf("configuredType === 'agent'") < seg.indexOf('agentStatus('),
    'agentStatus 不能在「是否要 agent」判断之前被无条件调用');
});

ok('C10 详情面板有「测试能力」按钮与能力徽标', () => {
  assert.ok(/id="fdVerifyProbe"/.test(HTML_SRC), '缺少测试按钮');
  assert.ok(/id="fdCapBadge"/.test(HTML_SRC), '缺少能力徽标');
});

ok('C11 打开详情时自动探测（不能要求用户先手动点才知道）', () => {
  assert.ok(/fdLoadCapability\(false\)/.test(APP_SRC), '打开面板时应自动探测');
});

ok('C12 「将降级」要在面板里明说，不能只靠鼠标悬停', () => {
  assert.ok(/cap === 'degraded'[\s\S]{0,240}fdMsg/.test(APP_SRC),
    '降级时应在可见区域提示，否则用户不会去悬停');
});

ok('C13 探测结果有缓存（避免每次开面板都打一次 agent）', () => {
  assert.ok(/60000/.test(APP_SRC) && /fdCapAt/.test(APP_SRC), '缺少缓存');
});

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
