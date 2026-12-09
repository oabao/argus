// tests/checks/c66-verifier-agent-selection.js —— 复核方必须用「组合里勾选的那个 agent」
//
// 验收清单：tests/acceptance/verifier-agent-selection.md（S1~S10 形态矩阵 + A1~A11 验收点）
//
// 要守住的用户期望：
//   我在组合里勾了 csc，点「复核」就该用 csc 去仓库取证；配了但没生效时必须说清楚原因，
//   不能无声无息变成「模型直连，不可读仓库」还让我以为它在取证。
//
// 断言口径（项目硬规矩）：
//   · 写用户期望，不写实现产物；
//   · 异步断言一律 await（同步 check 传 Promise 会假绿）；
//   · 反向验证：把接线改回旧行为，对应断言必须真的变红。
//
// 本用例只读源码 / 真模块求值，不改任何生产文件。
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const H = require('../lib/harness');

const ROOT = H.ROOT;
const APP = H.APP;
const API_JS = path.join(APP, 'src', 'http', 'api.js');
const AGENT_JS = path.join(APP, 'src', 'engine', 'agent.js');

const R = H.createRunner('复核方 agent 选择');

// ---------- 工具：从源码里按区间取函数体 ----------
function readSrc(p) { return fs.readFileSync(p, 'utf8'); }

// 去掉 // 与 /* */ 注释，避免注释里的文字撑出假绿
function stripJsComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  let state = 'code';      // code | line | block | sq | dq | tpl
  while (i < n) {
    const c = src[i], c2 = src.slice(i, i + 2);
    if (state === 'code') {
      if (c2 === '//') { state = 'line'; i += 2; continue; }
      if (c2 === '/*') { state = 'block'; i += 2; continue; }
      if (c === "'") { state = 'sq'; out += c; i++; continue; }
      if (c === '"') { state = 'dq'; out += c; i++; continue; }
      if (c === '`') { state = 'tpl'; out += c; i++; continue; }
      out += c; i++; continue;
    }
    if (state === 'line') { if (c === '\n') { state = 'code'; out += c; } i++; continue; }
    if (state === 'block') { if (c2 === '*/') { state = 'code'; i += 2; continue; } i++; continue; }
    if (state === 'sq') { if (c === '\\') { out += c2; i += 2; continue; } if (c === "'") state = 'code'; out += c; i++; continue; }
    if (state === 'dq') { if (c === '\\') { out += c2; i += 2; continue; } if (c === '"') state = 'code'; out += c; i++; continue; }
    if (state === 'tpl') { if (c === '\\') { out += c2; i += 2; continue; } if (c === '`') state = 'code'; out += c; i++; continue; }
  }
  return out;
}

// 取「从 marker 开始、花括号配平」的那一段
// 注意：aiAnswer 的参数是解构写法 aiAnswer({ agentPayload, messages }, cfgOverride)，
// 直接用第一个 '{' 会把参数解构当函数体起点 —— 必须先跳过参数列表。
function sliceBlock(src, marker) {
  const at = src.indexOf(marker);
  if (at < 0) return '';
  // 找到参数列表的配对右括号，函数体从它之后的第一个 '{' 开始
  const parenAt = src.indexOf('(', at);
  if (parenAt < 0) return '';
  let pd = 0, bodyStart = -1;
  for (let i = parenAt; i < src.length; i++) {
    if (src[i] === '(') pd++;
    else if (src[i] === ')') { pd--; if (pd === 0) { bodyStart = i + 1; break; } }
  }
  if (bodyStart < 0) return '';
  const start = src.indexOf('{', bodyStart);
  if (start < 0) return '';
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(at, i + 1); }
  }
  return '';
}

(async () => {
  R.begin();
  const apiSrc = readSrc(API_JS);
  const agentSrc = readSrc(AGENT_JS);
  const apiCode = stripJsComments(apiSrc);
  const agentCode = stripJsComments(agentSrc);

  // ================= L1 真模块：agentExplain / aiAnswer 接受 cfgOverride =================
  // 期望：调用方指定了 cfg 就用它，不指定才回落 agentConfig（行为不变）。

  R.check('A9a agentExplain 接受第二个参数（可显式指定用哪条 agent）',
    (() => {
      const fn = sliceBlock(agentCode, 'async function agentExplain(');
      return /async function agentExplain\(\s*payload\s*,\s*cfgOverride\s*\)/.test(fn.replace(/\s+/g, ' ').replace(/\( /, '('));
    })(),
    '应该是 agentExplain(payload, cfgOverride)');

  R.check('A9b aiAnswer 接受第二个参数，且内部优先用它',
    (() => {
      const fn = sliceBlock(agentCode, 'async function aiAnswer(');
      const flat = fn.replace(/\s+/g, ' ');
      return /async function aiAnswer\(\{[^}]*\}, cfgOverride\)/.test(flat) &&
        /const cfg = cfgOverride \|\| agentConfig\(\)/.test(flat);
    })(),
    '应该是 aiAnswer({...}, cfgOverride) 且 cfg = cfgOverride || agentConfig()');

  R.check('A9c 调用方不传 cfgOverride 时行为不变（仍走全局主 agent）',
    (() => {
      const fn = sliceBlock(agentCode, 'async function aiAnswer(').replace(/\s+/g, ' ');
      // cfgOverride 必须只在 `||` 的左侧出现，不能出现 `const cfg = agentConfig() ||`
      return /cfgOverride \|\| agentConfig\(\)/.test(fn) && !/agentConfig\(\) \|\| cfgOverride/.test(fn);
    })(),
    '优先级写反会让「不传」也走 override，等于改坏既有调用');

  // ================= L2 复核接口：按 verify.verifier.agent 解析出真实 runner =================
  // 期望：指定的那条优先，取不到才回落，全都取不到就明确告知（不是静默走模型）。

  const resolveFn = sliceBlock(apiCode, 'function resolveVerifierCfg(');
  R.check('A1a 复核接口里存在「按 verify.verifier.agent 查池条目」的解析逻辑',
    !!resolveFn && /agentToolEntries/.test(resolveFn) && /vCfg\.agent/.test(resolveFn),
    resolveFn ? '解析函数存在但内容不符' : '没找到 resolveVerifierCfg');

  R.check('A2 匹配同时支持 id 与显示名（用户不必记 id）',
    !!resolveFn && /String\(t\.id \|\| ''\) === want/.test(resolveFn) &&
    /String\(t\.label \|\| ''\) === want/.test(resolveFn),
    '应同时比对 id 与 label');

  R.check('A3 未指定 / 指定的取不到时，回落到池里第一条可用 agent',
    !!resolveFn && /tools\.find\(t => t && t\.kind === 'agent' && t\.cfg && t\.cfg\.enabled !== false\)/.test(resolveFn),
    '应回落到第一条可用 agent，而不是直接走模型');

  R.check('A5 一条可用 agent 都没有时，明确告知原因（不能静默）',
    (() => {
      // 条件必须是「要 agent 且解析不到」，缺一不可
      const guard = /if \(vCfg\.type === 'agent' && !vRunner\)/.test(apiCode);
      const says = /复核方没有可用的本地 agent/.test(apiCode);
      return guard && says;
    })(),
    '缺少「没配 agent」的明确告知，用户会以为在取证');

  R.check('A1b 复核调用 aiAnswer 时把解析到的 cfg 真的传下去了',
    (() => {
      const at = apiCode.indexOf("kind: 'verify'");
      if (at < 0) return false;
      const seg = apiCode.slice(at, at + 1800);
      return /\}, vRunner\.cfg\)/.test(seg);
    })(),
    'aiAnswer 没收到 vRunner.cfg 就等于没改，复核仍只认 defaultAgentId');

  R.check('A1c 只有「配置要 agent」且「真的解析到可用 agent」才走 agent 分支',
    /if \(vCfg\.type === 'agent' && vRunner\)/.test(apiCode),
    '只判 type 会让「配了但没 agent」走进 agent 分支再静默降级');

  // ================= L3 不误报 / 不误判 =================
  R.check('A9d 「有没有工具能力」按实际可用 agent 判定，不只看配置',
    /realToolExecution: vCfg\.type === 'agent' && !!vRunner/.test(apiCode),
    '无 agent 时被标成 realToolExecution=true 会让模型自述命令被误认可');

  R.check('A11 记录的执行者名字取实际 runner 的 label（不是配置里随手写的串）',
    /name: \(vCfg\.type === 'agent' && usedAgent\)\s*\?\s*\(\(vRunner && vRunner\.label\) \|\| vCfg\.agent \|\| ''\)/.test(apiCode),
    'vCfg.agent 可能是别名或已删条目，与实际执行者不符');

  R.check('A10a 能力探测按同一口径解析 agent（与真跑一致）',
    (() => {
      const at = apiCode.indexOf("pathname === '/api/findings/verify/capability'");
      if (at < 0) return false;
      const seg = apiCode.slice(at, at + 3600);
      return /agentToolEntries/.test(seg) && /String\(vv\.agent \|\| ''\)\.trim\(\)/.test(seg);
    })(),
    '探测若仍用 agentConfig()，会「探主 agent、跑另一条」，结论不可信');

  R.check('A10b 探测时把解析到的 cfg 传给 agentStatus（探的就是复核会用的那条）',
    (() => {
      const at = apiCode.indexOf("pathname === '/api/findings/verify/capability'");
      if (at < 0) return false;
      const seg = apiCode.slice(at, at + 3600);
      return /agent\.agentStatus\(repo, runner\.cfg\)/.test(seg);
    })(),
    'agentStatus(repo, null) 探的是主 agent，不是复核实际用的那条');

  R.check('A10c 一条可用 agent 都没有时，探测如实回「没配」而不是可取证',
    (() => {
      const at = apiCode.indexOf("pathname === '/api/findings/verify/capability'");
      if (at < 0) return false;
      const seg = apiCode.slice(at, at + 3600);
      return /if \(!runner\)/.test(seg) && /没有启用的本地 agent/.test(seg);
    })(),
    '缺这条会把「没配」误报成 capability=evidence');

  // ================= L4 不破坏既有语义 =================
  R.check('A6 用户明确选「模型直连」时不碰 agent（vCfg.type 不为 agent 就不解析/不调用）',
    /const vRunner = \(vCfg\.type === 'agent'\) \? resolveVerifierCfg\(\) : null;/.test(apiCode),
    'type 不是 agent 时仍解析会让模型直连路径多出无谓开销');

  R.check('A7 没有 verify 段时默认仍是模型直连（老配置行为不变）',
    /const vCfg = Object\.assign\(\{ type: 'model', agent: '', model: '' \}, conf\.verifier \|\| \{\}, verifier \|\| \{\}\)/.test(apiCode),
    '默认值被改动会让老配置升级后行为漂移');

  R.check('A8 agent 失败仍如实降级并写原因（不假装成功）',
    (() => {
      const at = apiCode.indexOf("kind: 'verify'");
      const seg = apiCode.slice(at - 1200, at + 2600);
      return /degradedInfo = \{ from: 'agent', to: 'model', why \}/.test(seg) &&
        /已降级为模型直连/.test(seg);
    })(),
    '降级不说原因，用户又只能截图猜');

  // ================= L4 自动复核（检查完补证）也用同一条链路 =================
  // 「复核证据不足」复选框触发的 autoVerifyFindings 是第二个复核入口，
  // 用户在这里同样期望「用我勾的那个 agent」，不能两处口径分裂。
  const detectorSrc = readSrc(path.join(APP, 'src', 'engine', 'detector.js'));
  const detectorCode = stripJsComments(detectorSrc);
  const autoFn = (() => {
    const at = detectorCode.indexOf('async function autoVerifyFindings(');
    return at < 0 ? '' : sliceBlock(detectorCode.slice(at), 'async function autoVerifyFindings(');
  })();

  R.check('A12 自动复核按 verify.verifier.agent 解析 agent，而不是只看 agentEnabled',
    (() => {
      if (!autoFn) return false;
      // 三件事缺一不可：
      //   ① 真的按 verify.verifier.agent 去匹配池条目
      //   ② 门槛判定用的是「解析到了 vRunner」，不是 settings.agentEnabled
      //   ③ 不能让 settings.agentEnabled 单独决定跳不跳过（改回旧行为必须被抓住）
      const byVerifier = /vv\.agent/.test(autoFn) && /agentToolEntries/.test(autoFn);
      const gateByRunner = /const agentOn = !!\(agent && vRunner\)/.test(autoFn);
      const notByLegacyFlag = !/const agentOn = !!\(agent && settings\.agentEnabled\)/.test(autoFn);
      return byVerifier && gateByRunner && notByLegacyFlag;
    })(),
    (() => {
      if (!autoFn) return '没找到 autoVerifyFindings';
      if (!/vv\.agent/.test(autoFn)) return '没按 verify.verifier.agent 匹配';
      if (!/const agentOn = !!\(agent && vRunner\)/.test(autoFn)) return '门槛不是「解析到 vRunner」';
      if (/const agentOn = !!\(agent && settings\.agentEnabled\)/.test(autoFn)) return '仍在用 agentEnabled 当唯一门槛';
      return '';
    })());

  R.check('A13 自动复核取不到指定条目时回落到池里第一条可用 agent',
    !!autoFn && /firstRunner/.test(autoFn) && /enabled !== false/.test(autoFn),
    '应回落到第一条可用 agent');

  R.check('A14 自动复核把解析到的 cfg 传给 aiAnswer（与手动复核对齐）',
    !!autoFn && /vRunner\.cfg/.test(autoFn),
    'aiAnswer 没收到 vRunner.cfg 就等于自动复核仍只认 defaultAgentId');

  R.check('A15 自动复核对用户播报实际用的是哪个 agent（不写死「本地 agent」）',
    !!autoFn && /复核方：\$\{vRunner\.label/.test(autoFn) || /vRunner\.label/.test(autoFn),
    '写死本地 agent 会让用户不知道到底是谁在补证');

  R.check('A16 一个可用 agent 都没有时，自动复核明确说明原因并跳过',
    !!autoFn && /没有可用的本地 agent，已跳过自动复核/.test(autoFn),
    '缺这条会静默什么都不做，用户以为复核过了');

  // ================= L5 真实隔离实例：接口能起来且探测可用 =================
  let inst = null;
  try {
    inst = await H.startInstance();
    const cap = await H.httpJson(inst.port, 'GET', '/api/findings/verify/capability?repo=' + encodeURIComponent(ROOT));
    R.check('S1 能力探测接口在真实实例上可用（不抛错、返回可解析 JSON）',
      cap.status === 200 && cap.json && typeof cap.json === 'object',
      'status=' + cap.status + ' body=' + String(cap.text || '').slice(0, 160));

    R.check('S2 探测结果里能看出「配置的是 agent 还是 model」',
      cap.json && (cap.json.configuredType === 'agent' || cap.json.configuredType === 'model'),
      'configuredType=' + (cap.json && cap.json.configuredType));

    R.check('S3 探测结果里带上实际会用的 agent（配了 agent 才有）',
      cap.json && (cap.json.configuredType === 'model'
        ? cap.json.verifier === null || cap.json.verifier === undefined
        : typeof cap.json.verifier === 'object'),
      JSON.stringify(cap.json && cap.json.verifier));

    R.check('S4 探测失败时也给出人能看懂的原因（不是空白）',
      !cap.json || cap.json.capability !== 'degraded' || !!(cap.json.probe && cap.json.probe.error) || !!cap.json.detail,
      JSON.stringify({ cap: cap.json && cap.json.capability, probe: cap.json && cap.json.probe, detail: cap.json && cap.json.detail }));
  } catch (e) {
    R.check('S1 隔离实例启动并完成能力探测', false, String((e && e.message) || e));
  } finally {
    if (inst) { try { inst.stop(); } catch (e) { /* 忽略 */ } }
  }

  const fail = R.done();
  process.exit(fail ? 1 : 0);
})();
