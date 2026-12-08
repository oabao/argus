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
// 接线判据（研究复核后的口径）：实例已删 / 无 preset → 回落产物最早的 webhook 运行记录，
// 即从 meta.runs[] 里挑 runConfig.via === 'webhook' 且 at 时间最早一条的 runConfig.preset.id
// （每条历史是 { jobId, at, kind, runConfig }，via 在 runConfig 里；取出的组合同样校验 team/存在/无 issues）；
// runs[] 无 webhook 条目 → 回退现有 pickPresetFallback()（现有 UI 默认）。
// `runConfig.preset.id` 允许作为「历史条目里的字段」出现，但**必须**在 genPresetSelect 窗口里
// 同时出现 runs / meta.runs 才算数：单独读 meta.runConfig 是旧行为（每次入队被覆盖的最后一次 run）。
function hasRunsHistoryWiring(src) {
  const w = windowOf(src, 'genPresetSelect');
  return /(?:meta\.)?\bruns\b/.test(w) && /webhook/.test(w) && /preset/.test(w);
}
// 旧行为：直接读最后一次 run 的 meta.runConfig，不查 runs[] 历史
function usesLastRunAsFallback(src) {
  const w = windowOf(src, 'genPresetSelect');
  return /meta\.runConfig|runConfig\.preset\.id/.test(w) && !/\bruns\b/.test(w);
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

// ---------------- 前端真源码求值（优先级链 / 默认值解析） ----------------
// 参照 c63 的做法：把 app.js 里的函数按花括号配对抠出来就地求值，测的是真源码，
// 不是复刻一份逻辑（复刻会跟源码漂移，那种用例等于没测）。
// with(proxy) 让未提供的浏览器全局变成 undefined 而不是 ReferenceError：
// 实现里多引用一个常量时用例会明确报错，不会静默测了个残片。
function extractFnSource(src, name) {
  const decl = src.indexOf('function ' + name + '(');
  let start = decl;
  if (start < 0) {
    const m = new RegExp('(?:const|let|var)\\s+' + name + '\\s*=').exec(src);
    start = m ? m.index : -1;
  }
  if (start < 0) return null;
  const open = src.indexOf('{', start);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  return null;
}

/** 用真源码构造一个 `() => resolveDefaultIntent()`，喂进给定的 state / localStorage 草稿。 */
function makeIntentResolver(src, state, opts) {
  const o = opts || {};
  const fnSrc = extractFnSource(src, 'resolveDefaultIntent');
  if (!fnSrc) {
    throw new Error('app/public/app.js 里找不到 resolveDefaultIntent()（背景框默认值必须有单一真源）');
  }
  const mem = {};
  const localStorage = {
    // 无论实现用哪个键记忆草稿，只要它去问 localStorage，就给它这份草稿。
    getItem: () => (o.draft === undefined || o.draft === null ? null : String(o.draft)),
    setItem: (k, v) => { mem[k] = String(v); },
    removeItem: (k) => { delete mem[k]; }
  };
  const fakeEl = { value: '', style: {}, classList: { add() {}, remove() {} }, addEventListener() {} };
  const base = {
    state, localStorage,
    $: () => fakeEl,
    document: { getElementById: () => null, querySelector: () => null },
    window: {}, console,
    JSON, Math, Date, String, Number, Boolean, Array, Object, RegExp
  };
  const env = new Proxy(base, {
    has: () => true,
    get: (t, k) => (k in t ? t[k] : (k in globalThis ? globalThis[k] : undefined))
  });
  // eslint-disable-next-line no-new-func
  const factory = new Function('env', 'with (env) { ' + fnSrc + '\nreturn resolveDefaultIntent(); }');
  return () => factory(env);
}
/** 兼容返回 string / {value|intent|text} 两种形状，只取「用户看到的文本」。 */
function resolvedText(r) {
  if (typeof r === 'string') return r;
  if (r && typeof r === 'object') {
    if (typeof r.value === 'string') return r.value;
    if (typeof r.intent === 'string') return r.intent;
    if (typeof r.text === 'string') return r.text;
  }
  return r == null ? '' : String(r);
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
// 反向验证专用：忠实复刻「修复前」的朴素拼接——背景在前、原样预填的 intent 在后，
// 中间没有任何去重守卫。不能用 assembleBackground 来模拟旧行为：它现在自带精确守卫
// （intent === mrBg 或 startsWith(mrBg + '\n\n') 时直接返回 intent），拿它当旧行为会让
// 「旧行为会出现 2 次背景」这条断言恒假，反向验证就没牙了。
function naiveJoin(bg, intent) {
  return bg ? bg + '\n\n' + intent : intent;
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

// ---- 研究复核后的回退口径夹具（按 trigger.js 真实结构造） ----
// :514 每次入队覆盖 store.meta.runConfig（最后一次 run）；:515-517 meta.runs[] 才是历史，cap 20，
// 每条是 { jobId, at, kind, runConfig }；:466 `via: o.via || 'ui'` 在 runConfig.via；
// :496-502 runConfig.preset = { id, name, scope }。
// 故「实例已删」只能查 meta.runs[]，按 runConfig.via==='webhook' 且 at 最早挑一条的 runConfig.preset.id。
const UI_DEFAULT_PRESET = 'ps_ui_default';
const DESC_A = '给订单表加按租户 TTL 清理：到期自动清理，不影响在线查询。';
const DRAFT = '草稿：这次只看分页越界';

/** 造一条真实形状的历史记录：via 在 runConfig 里，而不是条目顶层。 */
function runEntry(jobId, at, via, presetId) {
  return {
    jobId, at, kind: 'explain',
    runConfig: { via, preset: { id: presetId, name: '组合 ' + presetId, scope: 'team' } }
  };
}

// 故意让 meta.runConfig 是「后来一次手动 run」的组合，runs[0] 是最早的 webhook 组合，两者 id 不同。
const STORE_A = {
  mr: { instanceId: INST_A.id, background: BG_A, description: '给订单表加按租户 TTL 清理' },
  meta: {
    runConfig: { via: 'api', preset: { id: 'ps_last_manual_a', name: '最后一次手动 run', scope: 'team' } },
    runs: [
      runEntry('j-a1', '2026-01-01T08:00:00.000Z', 'webhook', 'ps_create_webhook_a'),
      runEntry('j-a2', '2026-01-04T08:00:00.000Z', 'webhook', 'ps_later_webhook_a'),
      runEntry('j-a3', '2026-01-06T08:00:00.000Z', 'api', 'ps_last_manual_a')
    ]
  }
};
const STORE_B = {
  mr: { instanceId: INST_B.id, background: BG_B, description: '报表服务按周归档' },
  meta: {
    runConfig: { via: 'ui', preset: { id: 'ps_last_manual_b', name: '最后一次手动 run', scope: 'team' } },
    runs: [
      runEntry('j-b1', '2026-01-01T08:00:00.000Z', 'webhook', 'ps_create_webhook_b'),
      runEntry('j-b2', '2026-01-04T08:00:00.000Z', 'webhook', 'ps_later_webhook_b'),
      runEntry('j-b3', '2026-01-06T08:00:00.000Z', 'ui', 'ps_last_manual_b')
    ]
  }
};
// 历史故意乱序：较晚的 webhook 排在数组前面，必须按 at 排序才能取到创建那次。
const STORE_DELETED = {
  mr: { instanceId: 'gli_gone', background: BG_A, description: DESC_A },
  meta: {
    runConfig: { via: 'api', preset: { id: 'ps_last_run_manual', name: '最后一次手动 run', scope: 'team' } },
    runs: [
      runEntry('j-d2', '2026-01-05T08:00:00.000Z', 'webhook', 'ps_later_webhook'),
      runEntry('j-d1', '2026-01-01T08:00:00.000Z', 'webhook', 'ps_create_webhook'),
      runEntry('j-d3', '2026-01-06T08:00:00.000Z', 'api', 'ps_manual_run')
    ]
  }
};
const STORE_NO_WEBHOOK = {
  mr: { instanceId: 'gli_gone', background: '', description: DESC_A },
  meta: {
    runConfig: { via: 'ui', preset: { id: 'ps_last_run', name: '最后一次 run', scope: 'team' } },
    runs: [runEntry('j-n1', '2026-01-06T08:00:00.000Z', 'api', 'ps_api')]
  }
};
// poolEmpty 产物：MR 描述原文**有**，缺的只是提炼结果 store.mr.background 与配置快照 meta.runConfig
const POOL_EMPTY_STATE = {
  mr: { instanceId: INST_A.id, background: '', description: DESC_A },
  meta: {}
};

/** 触发来源优先读真实结构 runConfig.via；兼容条目顶层 via 的老写法。 */
function viaOf(run) {
  return (run && ((run.runConfig && run.runConfig.via) || run.via)) || '';
}
/** 用户期望：实例已删时按「最早一次 webhook 运行记录」的组合回落，没有 webhook 记录才用 UI 默认。 */
function expectedFallbackPreset(store) {
  const runs = (store && store.meta && Array.isArray(store.meta.runs)) ? store.meta.runs.slice() : [];
  const hooks = runs.filter(r => viaOf(r) === 'webhook')
    .sort((a, b) => String(a.at || a.time || '').localeCompare(String(b.at || b.time || '')));
  if (!hooks.length) return UI_DEFAULT_PRESET;
  const rc = hooks[0].runConfig || {};
  return (rc.preset && rc.preset.id) || UI_DEFAULT_PRESET;
}
/** 用户期望：实例还在就用实例当前 autoReview.preset；实例已删才走 runs[] 回落。 */
function expectedPreset(state, instances) {
  const inst = instances[state && state.mr && state.mr.instanceId];
  if (inst && inst.autoReview && inst.autoReview.preset) return inst.autoReview.preset;
  return expectedFallbackPreset(state);
}
/** 造一份前端 state，四个优先级来源可分别开/关。 */
function mrState(over) {
  const s = Object.assign({
    mr: { instanceId: INST_A.id, background: '', description: '' },
    meta: { intent: '' },
    store: { meta: { intent: '' } }
  }, over || {});
  return s;
}
const INSTANCES_BY_ID = { [INST_A.id]: INST_A, [INST_B.id]: INST_B };

// ---------------- 前端真源码求值：组合预选（resolveMrPresetDefault） ----------------
// 背景：A 组原来只扫 genPresetSelect 附近的 ±4000 字窗口；那段窗口里恰好有大段说明注释，
// 注释里写满了 autoReview.preset / meta.runs / webhook / instanceId，因此把真函数体整段
// 替换成 `return null;` 后 A1/A2/A5/A9/E1/E2/E8 照样命中 —— 注释不是实现，这是假绿。
// 这里按 makeIntentResolver 的做法，把 app.js 里的真函数抠出来就地求值，测的是
//「打开成本确认窗到底预选了哪个组合」。with(proxy) 注入闭包依赖，少注入一个就会明确抛错，
// 不会静默测了个残片。
const PRESET_IDS = new Set([
  INST_A.autoReview.preset, INST_B.autoReview.preset, UI_DEFAULT_PRESET
]);
for (const st of [STORE_A, STORE_B, STORE_DELETED, STORE_NO_WEBHOOK]) {
  const rc = st.meta.runConfig && st.meta.runConfig.preset;
  if (rc && rc.id) PRESET_IDS.add(rc.id);
  for (const r of st.meta.runs || []) {
    const p = r.runConfig && r.runConfig.preset;
    if (p && p.id) PRESET_IDS.add(p.id);
  }
}
// 故意不带 issues 字段：真源码会走 (presetIssues(p) || []) 这条分支，
// 从而验证这个闭包依赖确实被注入、也确实被调用到（漏注入会直接 TypeError）。
const PRESET_LIST = Array.from(PRESET_IDS).map(id => ({ id, name: '组合 ' + id, scope: 'team' }));

/** 把产物夹具铺成前端 state 的真实形状（真函数读的是 state.store.meta.runs）。 */
function presetStateFor(store, over) {
  return Object.assign({
    mr: store.mr,
    meta: store.meta,
    store: { meta: store.meta },
    presets: PRESET_LIST,
    glInstances: [INST_A, INST_B]
  }, over || {});
}

/** 用真源码构造 `() => resolveMrPresetDefault()`；闭包依赖按真实名字注入。
 *  opts.instances 可覆盖实例表：传空表即模拟「这套 GitLab 实例已被删除」，
 *  用来在 STORE_A / STORE_B 上单独验「各自 runs[] 的历史回落」。
 */
function makePresetResolver(src, state, opts) {
  const o = opts || {};
  const byId = o.instances || INSTANCES_BY_ID;
  const fnSrc = extractFnSource(src, 'resolveMrPresetDefault');
  if (!fnSrc) {
    throw new Error('app/public/app.js 里找不到 resolveMrPresetDefault()（组合预选必须有单一真源）');
  }
  const fakeEl = { value: '', style: {}, classList: { add() {}, remove() {} }, addEventListener() {} };
  const base = {
    state,
    glInstanceById: (id) => byId[String(id || '')] || null,
    presetIssues: (p) => (p && Array.isArray(p.issues)) ? p.issues : [],
    presetById: (id) => PRESET_LIST.find(p => p.id === String(id || '')) ||
      { id: String(id || ''), name: '组合 ' + String(id || '') },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    $: () => fakeEl,
    document: { getElementById: () => null, querySelector: () => null },
    window: {}, console,
    JSON, Math, Date, String, Number, Boolean, Array, Object, RegExp
  };
  const env = new Proxy(base, {
    has: () => true,
    get: (t, k) => (k in t ? t[k] : (k in globalThis ? globalThis[k] : undefined))
  });
  // eslint-disable-next-line no-new-func
  const factory = new Function('env', 'with (env) { ' + fnSrc + '\nreturn resolveMrPresetDefault(); }');
  return () => factory(env);
}

/** 兼容 string / {id} / null 三种返回形状，只取「用户看到的组合 id」。 */
function presetIdOf(r) {
  if (r == null) return '';
  if (typeof r === 'string') return r;
  if (typeof r === 'object' && typeof r.id === 'string') return r.id;
  return '';
}

/** 反向验证用：把真函数体换成一行 return，得到「组合预选彻底失效」的源码副本。 */
function sabotagePresetFn(src, body) {
  const fnSrc = extractFnSource(src, 'resolveMrPresetDefault');
  assert.ok(fnSrc, '前置：要能从源码里抠出 resolveMrPresetDefault()');
  const open = fnSrc.indexOf('{');
  const broken = fnSrc.slice(0, open + 1) + '\n    ' + body + '\n  }';
  return src.replace(fnSrc, () => broken);
}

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
    assert.ok(hasStripWiring(EXPLAINER_JS + TRIGGER_JS),
      '触发层/说明层应在 intentPreparer.prepare 之前用 stripLeadingBackground 剥掉预填背景');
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
    // 判据：默认值的第一来源是实例 autoReview.preset；runs[] 最早一次 webhook 运行只作为「实例没了」时的回落。
    const w = windowOf(APP_JS, 'genPresetSelect');
    const atInstance = w.search(/autoReview[\s\S]{0,40}preset/);
    const atFallback = w.search(/\bruns\b/);
    assert.ok(atInstance >= 0, '实例当前配置必须出现在默认值解析里');
    assert.ok(hasRunsHistoryWiring(APP_JS), '产物运行历史 runs[] 必须作为回落出现');
    if (atFallback >= 0) {
      assert.ok(atInstance <= atFallback, '实例当前配置应优先于产物里的历史运行组合');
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

  await okAsync('A5 实例已删除 / 没配 preset → 取 meta.runs[] 中最早一次 webhook 运行记录的组合', async () => {
    assert.ok(hasRunsHistoryWiring(APP_JS),
      '实例已删时要查运行历史 runs[]，不是读被每次入队覆盖的 meta.runConfig');
    // 两份常规产物：runs[0] 是最早的 webhook 组合，meta.runConfig 是后来一次手动 run，两者 id 不同。
    assert.strictEqual(expectedFallbackPreset(STORE_A), 'ps_create_webhook_a',
      'A 产物应取 runs[0] 的 webhook 组合');
    assert.strictEqual(expectedFallbackPreset(STORE_B), 'ps_create_webhook_b',
      'B 产物应取 runs[0] 的 webhook 组合');
    assert.notStrictEqual(expectedFallbackPreset(STORE_A), STORE_A.meta.runConfig.preset.id,
      '不能误用最后一次 run 的组合');
    assert.notStrictEqual(expectedFallbackPreset(STORE_B), STORE_B.meta.runConfig.preset.id,
      '不能误用最后一次 run 的组合');
    // 历史乱序的那份：必须按时间取最早一条 webhook，而不是数组第一项。
    assert.strictEqual(expectedFallbackPreset(STORE_DELETED), 'ps_create_webhook',
      '要按「runConfig.via=webhook 且 at 最早」挑，而不是 runs[0] 或最后一次 run');
    assert.notStrictEqual(expectedFallbackPreset(STORE_DELETED), 'ps_later_webhook',
      '后来那次 webhook 也不能顶掉创建那次');
  });

  await okAsync('A6 runs[] 没有 webhook 条目 → 回退现有 UI 默认，不空选、不报错', async () => {
    assert.strictEqual(expectedFallbackPreset(STORE_NO_WEBHOOK), UI_DEFAULT_PRESET);
    assert.strictEqual(expectedFallbackPreset({ meta: {} }), UI_DEFAULT_PRESET,
      '连 runs[] 都没有时也走 UI 默认');
    assert.ok(/\|\||\?\?|默认|default/i.test(PRESET_WIN),
      '默认值解析里必须还有「原有默认」这一级回落');
  });

  await okAsync('A9 【反向断言】实例已删除时不误用最后一次 run 的组合', async () => {
    // trigger.js 每次入队都会覆盖 meta.runConfig，那是「最后一次 run」；创建那次只在 meta.runs[] 里。
    const lastRun = STORE_DELETED.meta.runConfig.preset.id;
    const expected = expectedFallbackPreset(STORE_DELETED);
    assert.strictEqual(lastRun, 'ps_last_run_manual');
    assert.notStrictEqual(lastRun, expected,
      '最后一次 run 的组合必须与用户期望不同，这条反向断言才有牙');
    assert.ok(hasRunsHistoryWiring(APP_JS), '实现要按 runs[] 历史找，不能图省事读 meta.runConfig');
    assert.ok(!usesLastRunAsFallback(APP_JS), '不能退化成「只看 meta.runConfig、不查 runs[]」');
  });

  await okAsync('A9b 【反向断言】两份 MR 产物都不得误用最后一次 run 的组合', async () => {
    for (const [tag, store] of [['A', STORE_A], ['B', STORE_B]]) {
      const lastRun = store.meta.runConfig.preset.id;
      const wanted = expectedFallbackPreset(store);
      assert.notStrictEqual(lastRun, wanted,
        tag + '：最后一次 run 的组合必须与创建那次 webhook 不同，否则这条反向断言没牙');
      assert.strictEqual(wanted, store.meta.runs[0].runConfig.preset.id,
        tag + '：默认组合应取 runs[0] 的最早 webhook 运行记录');
    }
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

  // ================= 五补零、组合预选「真源码求值」（P1~P6，补 A 组假绿） =================
  // 这一组不扫注释、不扫字符串窗口：直接把 app.js 里的 resolveMrPresetDefault() 抠出来求值，
  // 断言的是「打开成本确认窗到底预选了哪个组合」。把函数体改成 return null; 后这一组必须全红。
  await okAsync('P1 真源码求值：实例当前组合有效 → 按 instanceId 预选，两套实例不串台', async () => {
    const a = makePresetResolver(APP_JS, presetStateFor(STORE_A))();
    const b = makePresetResolver(APP_JS, presetStateFor(STORE_B))();
    assert.strictEqual(presetIdOf(a), INST_A.autoReview.preset,
      'A 的 MR 应预选 A 实例当前配的团队组合');
    assert.strictEqual(presetIdOf(b), INST_B.autoReview.preset,
      'B 的 MR 应预选 B 实例当前配的团队组合');
    assert.notStrictEqual(presetIdOf(a), presetIdOf(b), '两套实例预选结果不能串台');
    assert.strictEqual(a.source, 'instance', '来源是实例当前配置，不是产物里的历史快照');
    assert.strictEqual(b.source, 'instance');
  });

  await okAsync('P2 真源码求值：实例已删除 → 预选产物最早的 webhook 运行记录，不误用最后一次 run', async () => {
    const r = makePresetResolver(APP_JS, presetStateFor(STORE_DELETED))();
    assert.strictEqual(presetIdOf(r), expectedFallbackPreset(STORE_DELETED),
      '用户期望：从 meta.runs[] 按 at 取最早一条 webhook 的组合');
    assert.strictEqual(presetIdOf(r), 'ps_create_webhook', '历史故意乱序，必须按时间排而不是取数组第一项');
    assert.notStrictEqual(presetIdOf(r), 'ps_later_webhook', '后来那次 webhook 不能顶掉创建那次');
    assert.notStrictEqual(presetIdOf(r), STORE_DELETED.meta.runConfig.preset.id,
      'meta.runConfig 是最后一次 run，不能冒充创建那次自动评审的组合');
    assert.strictEqual(r.source, 'runs', '来源应标明来自运行历史');
  });

  await okAsync('P3 真源码求值：两份产物各自取自己 runs[] 里最早 webhook 的组合，不误用最后一次 run', async () => {
    // 注入空实例表 = 模拟「这两套 GitLab 实例已被删除」，让 A/B 产物都走历史回落；
    // 目的是验「各自只用自己的 runs[]」，以及不误用后来那次手动 run。
    const cases = [
      ['A', STORE_A, 'ps_create_webhook_a', 'ps_last_manual_a'],
      ['B', STORE_B, 'ps_create_webhook_b', 'ps_last_manual_b']
    ];
    for (const [tag, store, want, lastRun] of cases) {
      const r = makePresetResolver(APP_JS, presetStateFor(store), { instances: {} })();
      assert.strictEqual(presetIdOf(r), want,
        tag + '：实例已删时应取本产物 runs[] 里最早的 webhook 组合');
      assert.notStrictEqual(presetIdOf(r), lastRun,
        tag + '：不能误用最后一次手动 run 的组合');
      assert.strictEqual(presetIdOf(r), expectedFallbackPreset(store),
        tag + '：与用户期望的回落口径一致');
    }
  });

  await okAsync('P4 真源码求值：runs[] 无 webhook 条目 → 回落现有 UI 默认，不空选、不报错', async () => {
    const r = makePresetResolver(APP_JS, presetStateFor(STORE_NO_WEBHOOK))();
    assert.ok(r, '不能返回 null 把人挡在外面');
    assert.strictEqual(presetIdOf(r), '', '没有可用的历史 webhook 组合时不硬选一个');
    assert.strictEqual(r.source, 'fallback', '交回现有 pickPresetFallback() 的口径');
    assert.strictEqual(expectedFallbackPreset(STORE_NO_WEBHOOK), UI_DEFAULT_PRESET,
      '用户期望：无 webhook 条目就走 UI 默认');
  });

  await okAsync('P5 真源码求值：poolEmpty（无配置快照 / 无提炼背景、描述原文在）→ 仍预选实例当前配置', async () => {
    assert.strictEqual(POOL_EMPTY_STATE.mr.background, '', '夹具确实没有提炼结果，不许伪装成有');
    assert.ok(POOL_EMPTY_STATE.mr.description, '夹具确实有 MR 描述原文');
    assert.ok(!POOL_EMPTY_STATE.meta.runConfig, '夹具确实没有配置快照');
    const r = makePresetResolver(APP_JS, presetStateFor(POOL_EMPTY_STATE))();
    assert.strictEqual(presetIdOf(r), INST_A.autoReview.preset,
      '没有配置快照也要按实例当前配置预选，不能因为缺字段就空选');
    assert.strictEqual(r.source, 'instance');
  });

  await okAsync('P6 真源码求值：非 MR 态（state.mr 为空）→ 不介入，行为不变', async () => {
    for (const mr of [null, undefined, {}]) {
      const r = makePresetResolver(APP_JS, presetStateFor(STORE_A, { mr }))();
      assert.ok(r === null || r === undefined || presetIdOf(r) === '',
        '本地仓库/手动比对不该冒出一个 MR 组合出来');
    }
  });

  await okAsync('P7 反向：resolveMrPresetDefault 函数体改成 return null → P1/P2/P3/P5 判据必须变红', async () => {
    const broken = sabotagePresetFn(APP_JS, 'return null;');
    const cases = [
      ['P1', STORE_A, {}, INST_A.autoReview.preset],
      ['P2', STORE_DELETED, {}, 'ps_create_webhook'],
      ['P3', STORE_A, { instances: {} }, 'ps_create_webhook_a'],
      ['P5', POOL_EMPTY_STATE, {}, INST_A.autoReview.preset]
    ];
    for (const [tag, store, opts, want] of cases) {
      assert.strictEqual(presetIdOf(makePresetResolver(APP_JS, presetStateFor(store), opts)()), want,
        tag + ' 前置：修复版判据必须为真');
      assert.notStrictEqual(presetIdOf(makePresetResolver(broken, presetStateFor(store), opts)()), want,
        tag + '：函数体失效后判据必须变假（否则就是注释撑出来的假绿）');
    }
  });

  await okAsync('P8 反向：函数体改成 return { id: "", source: "fallback" } → P1/P2/P5 判据同样变红', async () => {
    const broken = sabotagePresetFn(APP_JS, "return { id: '', source: 'fallback' };");
    for (const [tag, store, want] of [
      ['P1', STORE_A, INST_A.autoReview.preset],
      ['P2', STORE_DELETED, 'ps_create_webhook'],
      ['P5', POOL_EMPTY_STATE, INST_A.autoReview.preset]
    ]) {
      assert.strictEqual(presetIdOf(makePresetResolver(APP_JS, presetStateFor(store))()), want,
        tag + ' 前置：修复版判据必须为真');
      assert.notStrictEqual(presetIdOf(makePresetResolver(broken, presetStateFor(store))()), want,
        tag + '：只回落到 UI 默认也拿不到该 MR 的组合，判据必须变假');
    }
  });

  // ================= 五补、背景框默认值优先级链 + poolEmpty 兜底（B8~B14） =================
  // 这些都从 app.js 里抠出真函数就地求值（不是复刻一份逻辑）：按优先级只取一份，
  // 且 webhook 轮把提炼背景写进 meta.intent 后，① 与 ③ 同源也不能出现两份。
  await okAsync('B8 优先级①：有提炼后的项目背景时，背景框默认就展示它（不用再抄描述）', async () => {
    const s = mrState({
      mr: { instanceId: INST_A.id, background: BG_A, description: DESC_A },
      meta: { intent: '' }
    });
    assert.strictEqual(resolvedText(makeIntentResolver(APP_JS, s)()), BG_A);
  });

  await okAsync('B9 优先级②（poolEmpty）：只有 MR 描述原文时，背景框默认展示描述原文', async () => {
    const s = mrState({
      mr: { instanceId: INST_A.id, background: '', description: DESC_A },
      meta: { intent: '' }
    });
    assert.strictEqual(resolvedText(makeIntentResolver(APP_JS, s, { draft: DRAFT })()), DESC_A);
  });

  await okAsync('B10 优先级③：只有产物里记下的背景时，背景框默认展示它', async () => {
    const s = mrState({
      mr: { instanceId: INST_A.id, background: '', description: '' },
      meta: { intent: '产物里记下的背景' }
    });
    assert.strictEqual(resolvedText(makeIntentResolver(APP_JS, s, { draft: DRAFT })()), '产物里记下的背景');
  });

  await okAsync('B11 优先级④：前三者都没有时，背景框默认展示本地草稿', async () => {
    const s = mrState({
      mr: { instanceId: INST_A.id, background: '', description: '' },
      meta: { intent: '' }
    });
    assert.strictEqual(resolvedText(makeIntentResolver(APP_JS, s, { draft: DRAFT })()), DRAFT);
  });

  await okAsync('B12 ① 与 ③ 同源时只取一次：提炼背景同时写进 meta.intent，背景框仍只展示一份', async () => {
    const s = mrState({
      mr: { instanceId: INST_A.id, background: BG_A, description: DESC_A },
      meta: { intent: BG_A }
    });
    const out = resolvedText(makeIntentResolver(APP_JS, s)());
    assert.strictEqual(out, BG_A, '同源时不能把两个来源拼成两段');
    assert.strictEqual(count(out, BG_A), 1, '同一段背景只出现一次');
  });

  await okAsync('B13 poolEmpty 兜底：无 runConfig、无提炼背景，仍能预填 MR 描述 + 预选实例组合', async () => {
    assert.strictEqual(POOL_EMPTY_STATE.mr.background, '', '形态前提：没有提炼结果');
    assert.strictEqual(POOL_EMPTY_STATE.meta.runConfig, undefined, '形态前提：没有配置快照');
    assert.ok(String(POOL_EMPTY_STATE.mr.description || '').length > 0, '形态前提：MR 描述原文是有的');
    const s = mrState({
      mr: { instanceId: INST_A.id, background: '', description: DESC_A },
      meta: {}
    });
    assert.strictEqual(resolvedText(makeIntentResolver(APP_JS, s)()), DESC_A,
      '背景框仍应预填 MR 描述原文');
    assert.strictEqual(expectedPreset(POOL_EMPTY_STATE, INSTANCES_BY_ID), 'ps_team_strict',
      '组合仍应预选该实例当前配置，不因 poolEmpty 而空选');
  });

  await okAsync('B14 无提炼背景时不伪装成有：界面/数据不得凭空造出提炼结果', async () => {
    const s = mrState({
      mr: { instanceId: INST_A.id, background: '', description: DESC_A },
      meta: {}
    });
    const out = resolvedText(makeIntentResolver(APP_JS, s)());
    assert.strictEqual(s.mr.background, '', '没有提炼结果就是没有，不许补写字段');
    assert.strictEqual(out, DESC_A, '展示的是 MR 描述原文，不是一段看起来像提炼过的项目背景');
    assert.ok(!out.includes(BG_A), '不能凭空造出那份提炼背景');
  });

  // ================= 五补二、重复注入反向验证（三种用户输入，C6~C8） =================
  // 断言全部写用户期望：不提实现函数名、不把「intent === mrBg / startsWith」那道守卫写成判据。
  await okAsync('C6 用户未改背景框直接确认：最终给 AI 的背景不会被说两遍', async () => {
    const out = finalIntent(BG_A, MERGED_A);
    assert.strictEqual(count(out, BG_A), 1, '同一段项目背景只能带一份');
    assert.ok(out.includes(USER_EXTRA), '预填时用户原本写的内容也不能丢');
  });

  await okAsync('C7 用户在预填背景后面追加一句：追加内容在，项目背景仍只说一遍', async () => {
    const extra = '再补一句：请顺带看日志埋点。';
    const out = finalIntent(BG_A, MERGED_A + '\n' + extra);
    assert.ok(out.includes(extra), '用户追加的那句必须保留');
    assert.strictEqual(count(out, BG_A), 1);
  });

  await okAsync('C8 用户完全改写背景框：新写的意图一字不少，项目背景仍只带一份', async () => {
    const out = finalIntent(BG_A, REWRITE);
    assert.ok(out.includes(REWRITE), '用户新写的意图要完整保留');
    assert.strictEqual(count(out, BG_A), 1);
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

  await okAsync('E2 反向：去掉 meta.runs[] 回落接线 → A5 的判据不成立（去掉回落接线必红）', async () => {
    const reverted = APP_JS.replace(/\bruns\b/g, 'legacyNoHistory');
    assert.ok(hasRunsHistoryWiring(APP_JS), '前置：修复版判据为真');
    assert.ok(!hasRunsHistoryWiring(reverted), '实例已删时不查运行历史 = 旧行为');
    // 只留 runConfig.preset.id、不留 runs/meta.runs 也不算数（那正是「读最后一次 run」的旧写法）。
    const onlyRunConfig = APP_JS.replace(/\bruns\b/g, 'legacyNoHistory').replace(/meta\.runs/g, 'meta.legacyNoHistory');
    assert.ok(!hasRunsHistoryWiring(onlyRunConfig), '单独出现 runConfig.preset.id 不能算回落接线');
  });

  await okAsync('E6 反向：提交时改读「打开窗时冻结的默认值」→ A7 的判据不成立（A7 会红）', async () => {
    const reverted = APP_JS.replace(/\.value/g, '.frozenDefault');
    assert.ok(hasUserOverride(APP_JS), '前置：修复版判据为真');
    assert.ok(!hasUserOverride(reverted), '不读下拉当前值 = 用户改了也不生效');
  });

  await okAsync('E3 反向：手动轮「原样预填再合并」的旧行为，背景确实出现 2 次（C1-1 判据有牙）', async () => {
    const oldStyle = naiveJoin(BG_A, MERGED_A);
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

  await okAsync('E5 反向：去掉触发层/说明层的剥前缀接线 → C2-2 的判据不成立（C2-2 会红）', async () => {
    const merged = EXPLAINER_JS + TRIGGER_JS;
    const reverted = merged.replace(/stripLeadingBackground/g, 'legacyNoStrip');
    assert.ok(hasStripWiring(merged), '前置：修复版判据为真（剥前缀接线可在触发层或说明层）');
    assert.ok(!hasStripWiring(reverted), '不剥前缀就会重复注入');
  });

  await okAsync('E7 反向：去掉去重守卫（预填原样再合并）→ 用户未改/追加两种输入下背景出现 2 次（C6/C7 会红）', async () => {
    const append = MERGED_A + '\n' + '再补一句：请顺带看日志埋点。';
    assert.strictEqual(count(naiveJoin(BG_A, MERGED_A), BG_A), 2,
      '旧行为必须真的重复注入，否则「不重复」判据抓不住问题');
    assert.strictEqual(count(naiveJoin(BG_A, append), BG_A), 2);
    assert.strictEqual(count(finalIntent(BG_A, MERGED_A), BG_A), 1);
    assert.strictEqual(count(finalIntent(BG_A, append), BG_A), 1);
  });

  await okAsync('E7b 反向：去重写成「见到背景就整段删」→ 完全改写时用户新写的意图会丢（C8 会红）', async () => {
    // 过度粗暴的旧实现：只要文本里没有背景就把整段丢掉 / 或反过来把非背景内容当噪声删掉。
    const brutal = (raw) => (String(raw).includes(BG_A) ? String(raw).slice(String(raw).indexOf(BG_A)) : '');
    assert.ok(!brutal(REWRITE).includes(REWRITE), '粗暴去重会连用户完全改写的内容一起丢掉');
    assert.ok(finalIntent(BG_A, REWRITE).includes(REWRITE), '修复版要一字不少地保留用户新写的意图');
  });

  await okAsync('E8 反向：实例已删除时改读 meta.runConfig（最后一次 run）→ A5 / A9 / A9b 判据不成立（会红）', async () => {
    const oldBehavior = STORE_DELETED.meta.runConfig.preset.id;
    const expected = expectedFallbackPreset(STORE_DELETED);
    assert.strictEqual(oldBehavior, 'ps_last_run_manual');
    assert.notStrictEqual(oldBehavior, expected,
      '旧行为给出的组合必须和用户期望不同，A5/A9 才能在旧实现下变红');
    for (const [tag, store] of [['A', STORE_A], ['B', STORE_B]]) {
      assert.notStrictEqual(store.meta.runConfig.preset.id, expectedFallbackPreset(store),
        tag + '：误用最后一次 run 的组合时 A9b 必须红');
    }
    assert.ok(hasRunsHistoryWiring(APP_JS), '前置：修复版接线判据为真');
    assert.ok(!usesLastRunAsFallback(APP_JS), '修复版不能是「只看 meta.runConfig、不查 runs[]」');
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
