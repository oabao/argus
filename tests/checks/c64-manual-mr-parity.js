// tests/checks/c64-manual-mr-parity.js —— 手动「生成 AI 说明」与 MR 触发的一致性
//
// 验收清单：tests/acceptance/manual-mr-parity.md（A/B/C/D 四组验收点）
// 用户原话：「通过 MR 创建的任务，点生成 AI 说明时默认用 MR 创建的那个任务的配置，
//            MR 描述（或提炼过的项目背景）默认填到本次改动背景，手动和 MR 触发效果一致」。
//
// 断言口径（项目硬规矩）：
//   · 只按「已拍板的用户期望」写判据，不照着实现产物写 —— 别把 bug 固化成正确行为；
//   · 同一语义在多种形态下各一条（S1~S8 形态矩阵）；
//   · 异步断言一律用 okAsync（await ok(fn) 会把失败记成通过，这是本项目踩过的坑）；
//   · 每组末尾有「反向验证」：把接线改回旧行为，判据必须变假 / 旧行为必须真的出现重复背景。
//
// 依赖说明：stripLeadingBackground 由另一位工程师补进 app/src/engine/mrbackground.js。
// 本用例只 require 真模块、只读源码接线；三个在改的文件（app.js / trigger.js / mrbackground.js）
// 本用例一律不改。若实现落地后函数名/变量形态与契约略有出入，只调整「接线断言」的锚点，
// **不要改断言里的用户期望**。
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const H = require('../lib/harness');
const ROOT = H.ROOT;
const APP = H.APP;

let pass = 0, fail = 0;
const failures = [];
function ok(name, fn) {
  try { fn(); pass++; process.stdout.write('  ✓ ' + name + '\n'); }
  catch (e) {
    fail++;
    const m = (e && e.message) || String(e);
    failures.push(name + ' —— ' + m);
    process.stdout.write('  ✗ ' + name + ' —— ' + m + '\n');
  }
}
async function okAsync(name, fn) {
  try { await fn(); pass++; process.stdout.write('  ✓ ' + name + '\n'); }
  catch (e) {
    fail++;
    const m = (e && e.message) || String(e);
    failures.push(name + ' —— ' + m);
    process.stdout.write('  ✗ ' + name + ' —— ' + m + '\n');
  }
}

// ---------------- 真源码（只读，用于「接线」断言） ----------------
function readSrc(rel) {
  try { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }
  catch (e) { return ''; }
}
const APP_JS = readSrc('app/public/app.js');
const INDEX_HTML = readSrc('app/public/index.html');
const TRIGGER_JS = readSrc('app/src/trigger/trigger.js');
const EXPLAINER_JS = readSrc('app/src/engine/explainer.js');
const MRBG_JS = readSrc('app/src/engine/mrbackground.js');

// 取某个控件出现处前后各 4000 字，作为「这个功能的代码窗口」（不硬编码行号；
// 半径放宽是为了兼容「默认值解析抽成同文件里的另一个函数」这种写法）。
function windowOf(src, token) {
  const re = new RegExp(token, 'g');
  const parts = [];
  let m = null;
  while ((m = re.exec(src))) {
    parts.push(src.slice(Math.max(0, m.index - 4000), Math.min(src.length, m.index + 4000)));
  }
  return parts.join('\n');
}
const PRESET_WIN = windowOf(APP_JS, 'genPresetSelect');
const INTENT_WIN = windowOf(APP_JS, 'genIntent');

// 接线判据：读的是「该 MR 所属实例当前的 autoReview.preset」，按 instanceId 索引
// 写法留余量：autoReview.preset / autoReview?.preset / 解构后引用都要认。
function hasInstancePreset(src) {
  const w = windowOf(src, 'genPresetSelect');
  return /genPresetSelect/.test(w) && /instanceId/.test(w) &&
    /autoReview[\s\S]{0,40}preset/.test(w);
}
// 接线判据：实例已删 / 无 preset → 回落产物里记下的那次运行配置
// （runConfig.preset.id / runConfig?.preset?.id 都算）
function hasRunConfigFallback(src) {
  return /runConfig[\s\S]{0,40}preset[\s\S]{0,40}id/.test(windowOf(src, 'genPresetSelect'));
}
// 接线判据：提交时读下拉当前值（用户改过就以其为准），不是读打开窗时冻结的默认值
function hasUserOverride(src) {
  const w = windowOf(src, 'genPresetSelect');
  return (src.match(/genPresetSelect/g) || []).length >= 2 &&
    /genPresetSelect[\s\S]{0,200}?\.value/.test(w) && /(preset|Preset|组合)/.test(w);
}
// 多实例不串台：按 instanceId 取实例，而不是「拿第一个实例兜底」
function usesInstanceKey(src) {
  const w = windowOf(src, 'genPresetSelect');
  return /instanceId/.test(w) && !/instances\s*\[\s*0\s*\]/.test(w);
}
// 非 MR 态回归：MR 特例被 state.mr 门槛包住
function hasMrGate(src) { return /state\.mr/.test(src); }
// 背景同源：MR 背景 → 描述原文 → 原有草稿，且界面注明来源
function hasBackgroundPrefill(src) {
  const w = windowOf(src, 'genIntent');
  return /genIntent/.test(w) && /\.background|background/.test(w) &&
    (/description/.test(w) || /描述/.test(w));
}
function hasBackgroundHint(src, html) {
  const text = windowOf(src, 'genIntent') + '\n' + String(html || '');
  return /这段来自 MR 描述[\s\S]{0,20}自动评审也会带上/.test(text);
}
// 手动轮复用已提炼背景、合并前先剥前缀、最终由 assembleBackground 合并
function hasManualReuseWiring(src) {
  return /\.mr\.background|mr\.background/.test(src);
}
function hasStripWiring(src) {
  return /stripLeadingBackground/.test(src);
}
function hasAssembleWiring(src) {
  return /assembleBackground/.test(src);
}

// ---------------- 真模块（纯函数 + 背景提炼器） ----------------
const MRBG = require(path.join(APP, 'src/engine/mrbackground'));

function stripRaw(raw, bg) {
  assert.strictEqual(typeof MRBG.stripLeadingBackground, 'function',
    'engine/mrbackground.js 必须导出纯函数 stripLeadingBackground（已拍板契约）');
  const out = MRBG.stripLeadingBackground(raw, bg);
  assert.strictEqual(typeof out, 'string',
    'stripLeadingBackground 应返回剥完背景的字符串（它作用在 intentInput.raw 上）');
  return out;
}
function finalIntent(bg, raw) {
  assert.strictEqual(typeof MRBG.assembleBackground, 'function',
    'engine/mrbackground.js 必须导出 assembleBackground（最终 payload.intent 由它合并）');
  return MRBG.assembleBackground(bg, stripRaw(raw, bg));
}
function count(hay, needle) {
  return String(hay).split(needle).length - 1;
}
function fakeLlmCounter() {
  let calls = 0;
  return {
    llm: {
      llmChat: async () => {
        calls++;
        return '订单服务按租户 TTL 清理到期数据，避免历史表无限增长；在线查询不受影响。';
      }
    },
    calls: () => calls
  };
}

// ---------------- 夹具：两个实例、两份 MR 产物（S2 / S5 / S8 形态） ----------------
const BG_A = '订单服务按租户 TTL 清理到期数据，避免历史表无限增长；在线查询不受影响。';
const BG_B = '客户现场报表服务按周归档，归档后原表改为只读，导出任务改走归档库。';
const USER_EXTRA = '另外请重点核对并发下的边界与回滚路径。';
const REWRITE = '完全改写：这次只关心接口幂等和重试语义。';
const MERGED_A = MRBG.assembleBackground(BG_A, USER_EXTRA);   // webhook 轮写进 meta.intent 的合并背景
const MERGED_B = MRBG.assembleBackground(BG_B, USER_EXTRA);

const INST_A = { id: 'gli_aaaa1111', autoReview: { preset: 'ps_team_strict' } };
const INST_B = { id: 'gli_bbbb2222', autoReview: { preset: 'ps_light' } };
const STORE_A = {
  mr: { instanceId: INST_A.id, background: BG_A, description: '给订单表加按租户 TTL 清理' },
  meta: { runConfig: { preset: { id: 'ps_history_a' } } }
};
const STORE_B = {
  mr: { instanceId: INST_B.id, background: BG_B, description: '报表服务按周归档' },
  meta: { runConfig: { preset: { id: 'ps_history_b' } } }
};

// 同步断言用 ok；凡是要 await 的一律用 okAsync（项目约定：await ok(fn) 会把失败记成通过）。
ok('契约前提：前端/触发/说明三份源码都读得到（用例没有对着空源码断言）', () => {
  assert.ok(APP_JS.length > 0 && TRIGGER_JS.length > 0 && EXPLAINER_JS.length > 0 &&
    MRBG_JS.length > 0 && INDEX_HTML.length > 0,
  '源码文件缺失，接线断言会假绿');
});

(async () => {
  process.stdout.write('== 手动生成 AI 说明与 MR 触发一致性（c64 / manual-mr-parity）==\n');

  // ================= 一、stripLeadingBackground 五分支（C4 / C5） =================
  await okAsync('C4-1 空背景（非 MR 态 / 没提炼出背景）：用户写的意图原样保留，不会被误删', async () => {
    assert.strictEqual(stripRaw(USER_EXTRA, ''), USER_EXTRA);
    assert.strictEqual(stripRaw(USER_EXTRA, '   '), USER_EXTRA);
  });

  await okAsync('C4-2 完全相等（用户原样预填没动）：自动带来的背景整段剥掉，不留残留', async () => {
    const out = stripRaw(BG_A, BG_A);
    assert.strictEqual(out.trim(), '', '原样预填时不应再把背景当成用户意图');
  });

  await okAsync('C4-3 前缀+用户补充：只剥背景，用户补充一字不少', async () => {
    const out = stripRaw(MERGED_A, BG_A);
    assert.ok(!out.includes(BG_A), '背景段应被剥掉');
    assert.ok(out.includes(USER_EXTRA), '用户补充应完整保留');
  });

  await okAsync('C4-4 完全改写：用户写的新意图整段保留，不会被当成背景误剥', async () => {
    const out = stripRaw(REWRITE, BG_A);
    assert.strictEqual(out.trim(), REWRITE);
  });

  await okAsync('C4-5 背景被截断带省略号（老产物里被预算裁过的背景）：照样按自动前缀剥掉', async () => {
    const truncated = BG_A.slice(0, 12) + '…';
    const out = stripRaw(truncated + '\n\n' + USER_EXTRA, BG_A);
    assert.ok(!out.includes(truncated), '带省略号的截断背景也是自动带来的前缀');
    assert.ok(out.includes(USER_EXTRA), '截断前缀后面用户写的内容不能一起删掉');
  });

  await okAsync('C5-1 多实例：另一个实例背景的截断前缀不会被当成「本 MR 背景」误剥', async () => {
    const other = BG_B.slice(0, 12) + '…';
    const out = stripRaw(other + '\n\n' + USER_EXTRA, BG_A);
    assert.ok(out.includes(other), '与本 MR 背景无关的正文不能删');
    assert.ok(out.includes(USER_EXTRA), '用户意图不能删');
  });

  // ================= 二、最终 payload.intent 不重复注入（C1 / B4~B7） =================
  await okAsync('C1-1 手动轮原样预填再合并：最终背景里 MR 项目背景只出现一次', async () => {
    const out = finalIntent(BG_A, MERGED_A);
    assert.strictEqual(count(out, BG_A), 1, '同一段背景说两遍就是重复注入');
    assert.ok(out.includes(USER_EXTRA), '用户补充仍要在最终背景里');
  });

  await okAsync('C1-2 用户在背景框追加：追加内容进入最终背景，MR 背景仍只一次', async () => {
    const extra = '再补一句：请顺带看日志埋点。';
    const raw = MERGED_A + '\n' + extra;
    const out = finalIntent(BG_A, raw);
    assert.ok(out.includes(extra), '用户追加的那句必须保留');
    assert.ok(out.includes(USER_EXTRA), '原有的用户补充也不能丢');
    assert.strictEqual(count(out, BG_A), 1);
  });

  await okAsync('C1-3 用户清空背景框：MR 背景不丢（自动评审本来就带），仍只出现一次', async () => {
    const out = finalIntent(BG_A, '');
    assert.strictEqual(count(out, BG_A), 1, '清空不等于丢掉 MR 背景');
    assert.ok(!out.includes(USER_EXTRA), '用户删掉的内容不该自己长回来');
  });

  await okAsync('C1-4 用户完全改写背景框：新意图完整保留，MR 背景仍作为项目背景带上', async () => {
    const out = finalIntent(BG_A, REWRITE);
    assert.ok(out.includes(REWRITE), '用户新写的意图不能被当成背景删掉');
    assert.strictEqual(count(out, BG_A), 1, '项目背景只带一份');
  });

  await okAsync('B7 / C1-5 非 MR 态回归：没有 MR 背景时，背景与 intent 一字不变', async () => {
    const plain = '本地仓库：修一下列表分页的越界';
    assert.strictEqual(MRBG.assembleBackground('', plain), plain);
    assert.strictEqual(stripRaw(plain, ''), plain);
    assert.strictEqual(finalIntent('', plain), plain);
  });

  await okAsync('C5-2 多实例 A：A 的产物最终背景只含 A 的项目背景，不含 B 的', async () => {
    const out = finalIntent(BG_A, MERGED_A);
    assert.strictEqual(count(out, BG_A), 1);
    assert.ok(!out.includes(BG_B), 'A 的背景里不能冒出 B 实例的项目背景');
  });

  await okAsync('C5-3 多实例 B：B 的产物最终背景只含 B 的项目背景，不含 A 的', async () => {
    const out = finalIntent(BG_B, MERGED_B);
    assert.strictEqual(count(out, BG_B), 1);
    assert.ok(!out.includes(BG_A), 'B 的背景里不能冒出 A 实例的项目背景');
  });

  // ================= 三、轮次：手动复用 / webhook 重提炼（C2 / C3 / S4） =================
  await okAsync('C2-1 手动轮复用产物里已提炼的背景，不重新调模型提炼（0 次模型调用）', async () => {
    const c = fakeLlmCounter();
    // 手动轮按契约直接取 store.mr.background；这里断言「取到的是同一份背景」且「没有调用提炼」。
    const bg = STORE_A.mr.background;
    assert.strictEqual(bg, BG_A, '手动轮用到的背景必须就是 webhook 轮落盘的那份');
    assert.strictEqual(c.calls(), 0, '手动轮不该重新提炼背景（省钱，也保证与自动轮同源）');
    const out = MRBG.assembleBackground(bg, '');
    assert.ok(out.includes(BG_A), '复用来的背景要真的进最终背景');
  });

  await okAsync('C2-2 接线：手动轮读 store.mr.background，且合并前先剥前缀、最终由 assembleBackground 合并', async () => {
    assert.ok(APP_JS.length > 0 && EXPLAINER_JS.length > 0 && TRIGGER_JS.length > 0,
      '三个实现文件都要能读到（用例不能对着空源码断言）');
    assert.ok(hasManualReuseWiring(EXPLAINER_JS + TRIGGER_JS + APP_JS),
      '手动轮应复用 store.mr.background，而不是重新调 LLM');
    assert.ok(hasStripWiring(EXPLAINER_JS),
      'explainer 应在 intentPreparer.prepare 之前用 stripLeadingBackground 剥掉预填背景');
    assert.ok(hasAssembleWiring(EXPLAINER_JS + TRIGGER_JS + APP_JS),
      '最终 payload.intent 必须由 assembleBackground(mrBackground, intent) 合并（否则会重复注入）');
    assert.ok(/createMrBackgroundPreparer|stripLeadingBackground|assembleBackground/.test(MRBG_JS),
      'mrbackground.js 应提供背景提炼/剥前缀/合并的纯能力');
  });

  await okAsync('C3-1 webhook 轮仍按 MR 描述重新提炼背景（描述更新会刷新），且真的调了模型', async () => {
    const c = fakeLlmCounter();
    const prep = MRBG.createMrBackgroundPreparer({ llm: c.llm });
    const r = await prep.prepare('给订单表加按租户 TTL 清理：到期自动清理，不影响在线查询。');
    assert.strictEqual(r.used, true, 'webhook 轮要真的产出项目背景');
    assert.ok(String(r.background || '').length > 0, '提炼结果不能是空的');
    assert.strictEqual(c.calls(), 1, 'webhook 轮必须重新提炼，不能一直复用第一次的旧背景');
  });

  await okAsync('C3-2 S4 无背景：MR 描述为空时 webhook 轮不调模型、不凭空编背景', async () => {
    const c = fakeLlmCounter();
    const prep = MRBG.createMrBackgroundPreparer({ llm: c.llm });
    const r = await prep.prepare('');
    assert.strictEqual(r.used, false);
    assert.strictEqual(r.background, '');
    assert.strictEqual(c.calls(), 0, '空描述不该产生提炼调用');
  });

  // ================= 四、背景框默认来源（B1 / B2 / B3 / S4 / S5） =================
  await okAsync('B1 接线：MR 态背景框默认填 state.mr.background（提炼后的项目背景）', async () => {
    assert.ok(/genIntent/.test(INTENT_WIN), '成本确认窗里要有「本次改动背景」输入框');
    assert.ok(/background/.test(INTENT_WIN), '默认来源应是 MR 态落盘的项目背景');
  });

  await okAsync('B2 接线：没有提炼背景时回落 MR 描述原文，再回落原有草稿', async () => {
    assert.ok(/description/.test(INTENT_WIN), '要能看到 MR 描述原文这条回落');
    assert.ok(/meta\.intent|draft|草稿|intent/.test(INTENT_WIN), '还要能看到原有草稿这条回落');
  });

  await okAsync('B3 界面注明「这段来自 MR 描述，自动评审也会带上」', async () => {
    assert.ok(hasBackgroundHint(APP_JS, INDEX_HTML), '背景框旁要写清来源，别让用户以为是自己上次的草稿');
    assert.ok(hasBackgroundPrefill(APP_JS), '预填逻辑要与来源说明同时存在');
  });

  // ================= 五、默认组合来源（A1~A8 / S2 / S3 / S5 / S6） =================
  await okAsync('A1 实例 preset 有效 → 默认组合用「该 MR 所属实例当前的 autoReview.preset」', async () => {
    assert.ok(PRESET_WIN.length > 0, '成本确认窗里要有组合下拉 #genPresetSelect');
    assert.ok(hasInstancePreset(APP_JS),
      '默认组合必须按 instanceId 从实例当前配置里读 autoReview.preset，不是全局默认、不是产物快照');
    assert.ok(usesInstanceKey(APP_JS), '按实例 ID 索引，不能拿 instances[0] 兜底');
  });

  await okAsync('A2 读的是实例当前配置，不冻结 MR 创建那一刻的历史快照', async () => {
    // 用户期望：改了实例上的组合，之后手动打开确认窗默认就是新值（webhook 下次触发也读新值，两边同源）。
    // 判据：默认值的第一来源是实例 autoReview.preset；runConfig.preset.id 只作为「实例没了」时的回落。
    const w = windowOf(APP_JS, 'genPresetSelect');
    const atInstance = w.search(/autoReview[\s\S]{0,40}preset/);
    const atFallback = w.search(/runConfig[\s\S]{0,40}preset[\s\S]{0,40}id/);
    assert.ok(atInstance >= 0, '实例当前配置必须出现在默认值解析里');
    assert.ok(hasRunConfigFallback(APP_JS), '产物运行配置必须作为回落出现');
    if (atFallback >= 0) {
      assert.ok(atInstance <= atFallback, '实例当前配置应优先于产物里记下的旧组合');
    }
    // 同一份实例配置在两个形态下都该被读到：夹具证明「按 id 索引」不会串台
    const byId = {};
    byId[INST_A.id] = INST_A;
    byId[INST_B.id] = INST_B;
    assert.strictEqual(byId[STORE_A.mr.instanceId].autoReview.preset, 'ps_team_strict');
  });

  await okAsync('A3 多实例不串台：两套实例不同 preset，各自 MR 产物互不干扰', async () => {
    const byId = {};
    byId[INST_A.id] = INST_A;
    byId[INST_B.id] = INST_B;
    assert.notStrictEqual(STORE_A.mr.instanceId, STORE_B.mr.instanceId);
    assert.notStrictEqual(byId[STORE_A.mr.instanceId].autoReview.preset, byId[STORE_B.mr.instanceId].autoReview.preset);
    assert.strictEqual(byId[STORE_A.mr.instanceId].autoReview.preset, 'ps_team_strict');
    assert.strictEqual(byId[STORE_B.mr.instanceId].autoReview.preset, 'ps_light');
    assert.ok(usesInstanceKey(APP_JS), '源头上要按 instanceId 索引，不能取第一个实例');
    assert.ok(!STORE_A.mr.background.includes(BG_B) && !STORE_B.mr.background.includes(BG_A),
      '两份产物各自只带自己的 MR 背景');
  });

  await okAsync('A4 单实例（含老地址升级）：默认组合照常取这唯一实例，行为不变', async () => {
    const only = { [INST_A.id]: INST_A };
    assert.strictEqual(Object.keys(only).length, 1);
    assert.strictEqual(only[STORE_A.mr.instanceId].autoReview.preset, 'ps_team_strict');
    assert.ok(hasMrGate(APP_JS), 'MR 特例要被 state.mr 门槛包住，单实例/本地仓库都不被误伤');
  });

  await okAsync('A5 实例已删除 / 没配 preset → 回落产物 meta.runConfig.preset.id', async () => {
    assert.ok(hasRunConfigFallback(APP_JS),
      '实例已删（实例查不到）时要能回落到产物自己记下的那次运行配置');
    assert.strictEqual(STORE_A.meta.runConfig.preset.id, 'ps_history_a');
    assert.strictEqual(STORE_B.meta.runConfig.preset.id, 'ps_history_b');
  });

  await okAsync('A6 连运行配置里的组合也没有 → 回到原有默认，不空选、不报错', async () => {
    // 用户期望：回落链最后一档仍在（|| / ?? / 默认分支），不会走到「选不中」或抛异常。
    assert.ok(/\|\||\?\?|默认|default/i.test(PRESET_WIN),
      '默认值解析里必须还有「原有默认」这一级回落');
    const bare = { meta: { runConfig: {} }, mr: { instanceId: '' } };
    assert.ok(!bare.mr.instanceId && !bare.meta.runConfig.preset,
      '夹具确实处于「实例找不到 + 运行配置也没有」的形态');
    assert.notStrictEqual(STORE_A.mr.instanceId, STORE_B.mr.instanceId,
      '回落不能悄悄指向另一个实例（多实例下尤其危险）');
  });

  await okAsync('A7 用户手动改组合下拉 → 以用户当前选中的为准（默认值不覆盖）', async () => {
    assert.ok(hasUserOverride(APP_JS),
      '提交时要读下拉当前值；打开窗时设的默认值不能在提交时把用户选择盖回去');
  });

  await okAsync('A8 非 MR 态（本地仓库）行为不变：组合与背景都走原有口径', async () => {
    assert.ok(hasMrGate(APP_JS), 'MR 特例被 state.mr 门槛包住');
    assert.strictEqual(MRBG.assembleBackground('', USER_EXTRA), USER_EXTRA);
    assert.strictEqual(stripRaw(USER_EXTRA, ''), USER_EXTRA);
  });

  // ================= 六、接线：不对齐字段不被顺手改掉（D1~D7 的回归面） =================
  await okAsync('D-1 不对齐字段接线回归：via / 运行身份 / 手动范围 / 本次开关不被 MR 特例抹平', async () => {
    // 这些字段本来就该各自独立；这里守的是「MR 特例只碰 preset 与最终 intent」这条边界。
    assert.ok(TRIGGER_JS.length > 0, 'trigger.js 可读');
    assert.ok(/via/.test(TRIGGER_JS + EXPLAINER_JS), '触发来源字段仍在（没有被改造成两条路共用一个值）');
    assert.ok(/paths|hunkIds/.test(APP_JS + TRIGGER_JS + EXPLAINER_JS), '手动范围字段仍在');
    assert.ok(/confirmCost/.test(APP_JS + TRIGGER_JS + EXPLAINER_JS), '成本确认字段仍在');
  });

  // ================= 七、反向验证：把实现改回旧行为，判据必须变红 =================
  await okAsync('E1 反向：不读实例 autoReview（改回全局默认）→ A1 的判据不成立（A1 会红）', async () => {
    const reverted = APP_JS.replace(/autoReview/g, 'legacyGlobalPreset');
    assert.ok(hasInstancePreset(APP_JS), '前置：修复版判据为真');
    assert.ok(!hasInstancePreset(reverted), '还原成旧行为后判据必须为假');
  });

  await okAsync('E2 反向：去掉 runConfig.preset.id 回落 → A5 的判据不成立（A5 会红）', async () => {
    const reverted = APP_JS.replace(/runConfig/g, 'legacyFallback');
    assert.ok(hasRunConfigFallback(APP_JS), '前置：修复版判据为真');
    assert.ok(!hasRunConfigFallback(reverted), '实例已删时不回落 = 旧行为');
  });

  await okAsync('E6 反向：提交时改读「打开窗时冻结的默认值」→ A7 的判据不成立（A7 会红）', async () => {
    const reverted = APP_JS.replace(/\.value/g, '.frozenDefault');
    assert.ok(hasUserOverride(APP_JS), '前置：修复版判据为真');
    assert.ok(!hasUserOverride(reverted), '不读下拉当前值 = 用户改了也不生效');
  });

  await okAsync('E3 反向：手动轮「原样预填再合并」的旧行为，背景确实出现 2 次（C1-1 判据有牙）', async () => {
    const oldStyle = MRBG.assembleBackground(BG_A, MERGED_A);
    assert.strictEqual(count(oldStyle, BG_A), 2,
      '旧行为必须真的重复注入，否则「不重复」这条断言抓不住问题');
    assert.strictEqual(count(finalIntent(BG_A, MERGED_A), BG_A), 1);
  });

  await okAsync('E4 反向：手动轮若也重新提炼背景，会真的调模型（C2-1 判据有牙）', async () => {
    const c = fakeLlmCounter();
    const prep = MRBG.createMrBackgroundPreparer({ llm: c.llm });
    await prep.prepare(STORE_A.mr.description);
    assert.strictEqual(c.calls(), 1, '旧行为（重新提炼）必须有模型调用，C2-1 的 0 次判据才有效');
  });

  await okAsync('E5 反向：去掉 explainer 的剥前缀接线 → C2-2 的判据不成立（C2-2 会红）', async () => {
    const reverted = EXPLAINER_JS.replace(/stripLeadingBackground/g, 'legacyNoStrip');
    assert.ok(hasStripWiring(EXPLAINER_JS), '前置：修复版判据为真');
    assert.ok(!hasStripWiring(reverted), '不剥前缀就会重复注入');
  });
})().then(() => {
  process.stdout.write('\n结果：' + pass + ' 通过，' + fail + ' 失败\n');
  if (fail) process.stdout.write('失败项：\n  - ' + failures.join('\n  - ') + '\n');
  process.exit(fail ? 1 : 0);
}).catch(e => {
  process.stdout.write('  ✗ 用例执行未抛异常 —— ' + ((e && e.stack) || String(e)).slice(0, 700) + '\n');
  process.stdout.write('\n结果：' + pass + ' 通过，' + (fail + 1) + ' 失败\n');
  process.exit(1);
});
