// test/api_timeout_test.js —— v2.34.1 前端请求超时：api() 支持按请求覆盖，长任务读设置
//
// 报障起点（用户原话）：「明明配置里有超时时间，为什么复核这里还有 120s 超时」。
// 根因：后端 /api/findings/verify 会同步调本地 agent 去仓库取证（读设置里的「Agent 执行超时」），
// 而 app/public/app.js 的 api() 把**所有**请求都钉在 120s —— 设置里的 3600 秒还没用上就被掐断。
//
// 这份用例守三件事：
//   1. 两参调用 api(path, opts) 的超时**不变**（仍是 120s）—— 既有 120 多个调用点一个都不受影响；
//   2. 第三参传了就按它走，且超时文案报的是**这次实际的上限**（不再写死「120 秒」）；
//   3. longTaskTimeoutMs() 从设置里算（agent 超时 + 模型超时 + 余量），条数线性放大并 clamp，
//      且 6 个「同步等 agent/模型」的调用点**都**传了它（防止以后又有人写回裸调用）。
//
// 测的是 app/public/app.js 里**真正上线的那份实现**（按函数名从源码里抠出来在 vm 里跑），
// 不是另写一份复制品 —— 复制品迟早与实现漂移，那样用例就成了摆设。
//
// 用法：node app/test/api_timeout_test.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' —— ' + extra : '')); }
}

const APPJS = path.join(__dirname, '..', 'public', 'app.js');
const SRC = fs.readFileSync(APPJS, 'utf8');

// 按「函数名 + 大括号配对」抠出一段可独立执行的源码。
function extractFunction(src, header) {
  const at = src.indexOf(header);
  if (at < 0) throw new Error('源码里找不到：' + header);
  const open = src.indexOf('{', at);
  if (open < 0) throw new Error('源码里找不到函数体：' + header);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(at, i + 1);
    }
  }
  throw new Error('大括号不配对：' + header);
}

// 常量一律从源码里读，不在用例里重复写一遍数字（否则源码改了用例照样过，等于没守）。
function readNumberConst(name) {
  const m = new RegExp('const ' + name + ' = (\\d+);').exec(SRC);
  if (!m) throw new Error('源码里找不到常量：' + name);
  return Number(m[1]);
}

const API_TIMEOUT_MS = readNumberConst('API_TIMEOUT_MS');
const LONG_TASK_MARGIN_MS = readNumberConst('LONG_TASK_MARGIN_MS');
const LONG_TASK_UNITS_MAX = readNumberConst('LONG_TASK_UNITS_MAX');
const DEFAULT_BLOCK = (function () {
  const m = /const TIMEOUT_DEFAULT_MS = (\{[\s\S]*?\});/.exec(SRC);
  if (!m) throw new Error('源码里找不到 TIMEOUT_DEFAULT_MS');
  // 该对象里只有 Math.min / Math.max 的算式，直接当表达式求值即可（拿到与前端完全一致的值）
  return vm.runInNewContext('(' + m[1] + ')', { Math });
})();
const DEFAULT_AGENT_MS = Number(DEFAULT_BLOCK.agentTimeoutMs);
const DEFAULT_LLM_MS = Number(DEFAULT_BLOCK.llmTimeoutMs);

// 把被测的三个函数拼成一段脚本（依赖（settingsCache / AUTH_PATHS …）由沙箱提供）。
// 顶层 function 声明在 vm 里会挂到全局对象上，所以脚本跑完可直接用 box.api / box.longTaskTimeoutMs 取到。
const CODE = [
  extractFunction(SRC, 'async function api('),
  extractFunction(SRC, 'function settingTimeoutMs('),
  extractFunction(SRC, 'function longTaskTimeoutMs(')
].join('\n\n');

// 造一个沙箱：setTimeout 不真的计时，只把「这次请求的上限」记下来（用例要断言的就是它）。
function makeBox(overrides) {
  const box = {
    console,
    __delays: [],
    location: { port: '8080' },
    AUTH_PATHS: new Set(),
    pendingReplay: null,
    API_TIMEOUT_MS: API_TIMEOUT_MS,
    TIMEOUT_DEFAULT_MS: DEFAULT_BLOCK,
    LONG_TASK_MARGIN_MS: LONG_TASK_MARGIN_MS,
    LONG_TASK_UNITS_MAX: LONG_TASK_UNITS_MAX,
    settingsCache: null,
    AbortController: globalThis.AbortController,
    setTimeout: function (fn, ms) { box.__delays.push(ms); return 0; },
    clearTimeout: function () { },
    fetch: async function () { return { ok: true, status: 200, json: async () => ({ ok: true }) }; }
  };
  if (overrides) Object.keys(overrides).forEach(k => { box[k] = overrides[k]; });
  vm.createContext(box);
  vm.runInContext(CODE, box, { filename: 'app.js#extracted' });
  return box;
}

// 让 fetch 抛一个「浏览器 abort」形状的错误，走 api() 的超时分支
function abortBox(extra) {
  return makeBox(Object.assign({
    fetch: async function () {
      const e = new Error('The user aborted a request.');
      e.name = 'AbortError';
      throw e;
    }
  }, extra || {}));
}

(async () => {
  console.log('前端请求超时（v2.34.1）');

  // ---------- 1. 两参调用：默认 120s 不变 ----------
  {
    const box = makeBox();
    await box.api('/api/job?key=x');
    ok('两参调用（GET）仍用默认 ' + (API_TIMEOUT_MS / 1000) + 's', box.__delays[0] === API_TIMEOUT_MS, String(box.__delays[0]));
  }
  {
    const box = makeBox();
    await box.api('/api/findings/act', { key: 'k', action: 'adopt' });
    ok('两参调用（POST）仍用默认 ' + (API_TIMEOUT_MS / 1000) + 's', box.__delays[0] === API_TIMEOUT_MS, String(box.__delays[0]));
  }

  // ---------- 2. 第三参覆盖 ----------
  {
    const box = makeBox();
    await box.api('/api/findings/verify', { key: 'k' }, 600000);
    ok('第三参覆盖：600000ms 原样生效', box.__delays[0] === 600000, String(box.__delays[0]));
  }
  {
    const box = makeBox();
    await box.api('/api/findings/verify', { key: 'k' }, 4230000);
    ok('第三参覆盖：设置里配到小时级（4230s）也原样生效', box.__delays[0] === 4230000, String(box.__delays[0]));
  }

  // ---------- 3. 非法第三参一律回落默认（不能出现「永不超时」） ----------
  {
    const bad = [0, -1, NaN, '', 'abc', null, undefined, {}, Infinity];
    const results = [];
    for (const v of bad) {
      const box = makeBox();
      await box.api('/api/explain', { key: 'k' }, v);
      results.push(box.__delays[0]);
    }
    ok('非法第三参（0/负数/NaN/空串/字符串/对象/null/undefined/Infinity）全部回落 ' +
      (API_TIMEOUT_MS / 1000) + 's', results.every(v => v === API_TIMEOUT_MS), JSON.stringify(results));
  }

  // ---------- 4. 超时文案报「这次实际的上限」，不再写死 120 秒 ----------
  {
    const box = abortBox();
    let err = null;
    try { await box.api('/api/findings/verify', { key: 'k' }, 600000); } catch (e) { err = e; }
    ok('超时文案用实际上限（600 秒）', !!err && /600 秒/.test(err.message), err && err.message);
    ok('超时错误码仍是 TIMEOUT（调用方的重试分支不受影响）', !!err && err.code === 'TIMEOUT', err && err.code);
    ok('超时错误带上实际上限 timeoutMs（排障用）', !!err && err.timeoutMs === 600000, err && String(err.timeoutMs));
  }
  {
    const box = abortBox();
    let err = null;
    try { await box.api('/api/job?key=x'); } catch (e) { err = e; }
    ok('默认超时的文案是 ' + (API_TIMEOUT_MS / 1000) + ' 秒', !!err && /\b120 秒/.test(err.message), err && err.message);
  }

  // ---------- 5. longTaskTimeoutMs：从设置算，不写死 ----------
  {
    const box = makeBox({ settingsCache: { agentTimeoutMs: 3600000, llmTimeoutMs: 600000 } });
    ok('读设置：agent 3600s + 模型 600s + 余量', box.longTaskTimeoutMs(1) === 3600000 + 600000 + LONG_TASK_MARGIN_MS,
      String(box.longTaskTimeoutMs(1)));
    ok('条数线性放大（3 付复核）', box.longTaskTimeoutMs(3) === (4200000 * 3) + LONG_TASK_MARGIN_MS,
      String(box.longTaskTimeoutMs(3)));
    ok('条数上限 clamp 到 ' + LONG_TASK_UNITS_MAX + '（与后端 maxPerRun 同值）',
      box.longTaskTimeoutMs(999) === (4200000 * LONG_TASK_UNITS_MAX) + LONG_TASK_MARGIN_MS,
      String(box.longTaskTimeoutMs(999)));
    ok('条数非法值（0 / 负数 / undefined / 字符串）按 1 条算',
      box.longTaskTimeoutMs(0) === 4200000 + LONG_TASK_MARGIN_MS &&
      box.longTaskTimeoutMs(-2) === 4200000 + LONG_TASK_MARGIN_MS &&
      box.longTaskTimeoutMs(undefined) === 4200000 + LONG_TASK_MARGIN_MS &&
      box.longTaskTimeoutMs('x') === 4200000 + LONG_TASK_MARGIN_MS);
  }
  {
    // 设置没加载（settingsCache = null）→ 用与后端默认值同源的兜底，不另造数字
    const box = makeBox({ settingsCache: null });
    const want = DEFAULT_AGENT_MS + DEFAULT_LLM_MS + LONG_TASK_MARGIN_MS;
    ok('拿不到设置时兜底 = 后端默认 agent ' + (DEFAULT_AGENT_MS / 1000) + 's + 模型 ' +
      (DEFAULT_LLM_MS / 1000) + 's + 余量', box.longTaskTimeoutMs(1) === want, String(box.longTaskTimeoutMs(1)));
    ok('兜底值远大于默认 120s（否则等于没改）', want > API_TIMEOUT_MS, String(want));
  }
  {
    // 只配了 agent 超时（模型超时留空）→ 模型侧按默认 120s 补上，不能算成 0
    const box = makeBox({ settingsCache: { agentTimeoutMs: 600000, llmTimeoutMs: 0 } });
    ok('只配了 agent 超时时，模型侧仍按默认值计入',
      box.longTaskTimeoutMs(1) === 600000 + DEFAULT_LLM_MS + LONG_TASK_MARGIN_MS, String(box.longTaskTimeoutMs(1)));
  }
  {
    // 设置值非法（用户手改 settings.json 写了字符串 / 负数）→ 各项各自回落默认
    const box = makeBox({ settingsCache: { agentTimeoutMs: 'abc', llmTimeoutMs: -1 } });
    ok('设置值非法时各字段各自回落默认',
      box.longTaskTimeoutMs(1) === DEFAULT_AGENT_MS + DEFAULT_LLM_MS + LONG_TASK_MARGIN_MS,
      String(box.longTaskTimeoutMs(1)));
  }

  // ---------- 6. 六个「同步等 agent / 模型」的调用点必须都传超时 ----------
  // 判断依据（逐个核对过 app/src/http/api.js）：这六条都是**同步 await 出结果**再返回，
  // 内部会调 agent.aiAnswer / llm.llmChat，天然超过 120s；其余接口要么立即回 jobId（走队列轮询），
  // 要么有服务端自己的短超时（如 /api/llm/test 内部 20s）。
  const LONG_TASK_PATHS = [
    '/api/findings/verify',    // 复核：逐条等 agent 取证 + 仲裁模型
    '/api/explain',            // 实时解读
    '/api/ask',                // 追问
    '/api/sel-explain',        // 划词解读
    '/api/sel-ask',            // 划词追问
    '/api/explain/rewrite'     // 按审稿意见重写（judgeType=agent 时走本地 agent）
  ];
  LONG_TASK_PATHS.forEach((p) => {
    const needle = "api('" + p + "'";
    let at = SRC.indexOf(needle);
    let total = 0, covered = 0;
    while (at >= 0) {
      total++;
      // 一段调用最多到这里就够（多行参数也在其中）；按「本调用是否出现 longTaskTimeoutMs」判定
      const window = SRC.slice(at, at + 600);
      const end = window.indexOf(');');
      const call = end >= 0 ? window.slice(0, end) : window;
      if (call.indexOf('longTaskTimeoutMs') >= 0) covered++;
      at = SRC.indexOf(needle, at + needle.length);
    }
    ok('调用点 ' + p + ' 传了 longTaskTimeoutMs（' + covered + '/' + total + '）', total > 0 && covered === total,
      'covered=' + covered + ' total=' + total);
  });

  // ---------- 7. 反向守：默认超时没被顺手调大 ----------
  ok('默认超时仍是 ' + (API_TIMEOUT_MS / 1000) + 's（普通请求不该跟着变迟钝）', API_TIMEOUT_MS === 120000, String(API_TIMEOUT_MS));

  console.log(`\n结果：${pass} 通过，${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('用例自身异常：' + ((e && e.stack) || e));
  process.exit(1);
});
