// engine/agent.js —— 本地 code agent 桥接（自 v1 平移）：自动拉起、SSE 流读取、失败回退直连
// 桥接脚本路径的解析顺序（v2.15.27）：设置界面 agentScript → 环境变量 GDE_BRIDGE_SCRIPT →
// config.agent.bridgeScript → 常见相对位置自动探测；全都没有则明确报错（并列出试过哪些路径）。
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const engineTools = require('./tools');

// 桥接默认地址（写一处，agentConfig / 未启用兜底共用）
const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:8790';

// v2.20（T06）：本机 Agent 的全局并发闸门（engine/gate.js 实例，server.js 注入）。
// **必须是独立于模型闸门的第二个池**：一次 agent 调用动辄 45 秒，如果和模型共用 8 个槽，
// 8 个 agent 一开就把池子占满几分钟，所有模型请求全饿死（用户看到的是「说明卡住不动」，
// 其实是排队排在一个 45s 的 agent 后面）。agent 侧失控同样真实：10 任务 × 4 agent
// = 40 个 Node 子进程，机器先垮，轮不到网关。
// 没注入（单测 / 直调 createAgent）时直接跑，行为与装之前逐字一致。
let agentGate = null;
function setAgentGate(g) { agentGate = g; }

function createAgent(deps) {
  const { llm, config, runlog } = deps;
  let dataDir = deps.dataDir; // v2.5：可变（站点工作目录热切换）
  let bridgeChild = null, bridgeStarting = null;

  // v2.15.27（线上问题）：桥接脚本原来只认 config.yaml 与两个写死的相对路径。
  // 用户把 bridge 放在别的项目目录（常见：另一个 checkout 里的 gitlab-diff-explainer）时，
  // 自动探测必然落空 → 每次解读都退回模型直连，只在界面上闪一条「没找到桥接脚本」。
  // 现在改成「先看设置界面填的路径，再看环境变量，再看 config.yaml，最后才猜相对位置」，
  // 并且每次调用都重新读设置（用户在设置里改完立刻生效，不用重启）。
  // v2.15.46：桥接脚本已随包分发（local-agent/ 就在仓库里），四个「猜」的候选通常必然存在。
  // 副作用是「显式指定的路径不生效」会变得很难察觉——猜到的脚本总是能顶上，用户以为用的是自己那份。
  // 想锁死来源时设 GDE_BRIDGE_AUTODETECT=0：只认设置/环境变量/config，不再猜。
  function autoDetectOn() {
    const v = String(process.env.GDE_BRIDGE_AUTODETECT || '').trim().toLowerCase();
    return !['0', 'false', 'off', 'no'].includes(v);
  }
  // 拆分：explicit（用户显式给的，永远参与）与 guessed（相对位置猜的，可被关掉）
  function bridgeSources() {
    // 候选路径一律归一成「非空字符串」。原因：config.yaml 里 bridgeScript 若写成嵌套结构，
    // yaml 会解析成对象 —— 直接拼进报错文案就变成「已尝试：… | [object Object]」，
    // 而那段文案正是让用户自己去核对路径的唯一线索，脏值会让排障彻底失效（T04 反馈）。
    const asPath = (v) => (typeof v === 'string' ? v.trim() : '');
    let fromSettings = '';
    // 设置文件读坏了就当「没填」，继续走后面的探测；这里不该把整个桥接启动搞挂。
    try { fromSettings = asPath((llm.loadSettings() || {}).agentScript); }
    catch (e) { fromSettings = ''; /* silent-ok: 设置读取失败按未配置处理，后续候选路径仍可命中 */ }
    const explicit = [
      fromSettings,
      asPath(process.env.GDE_BRIDGE_SCRIPT),
      asPath(config && config.agent && config.agent.bridgeScript)
    ];
    const guessed = [
      // 包内布局：<包根>/app/src/engine → <包根>/local-agent/server.js
      path.join(__dirname, '..', '..', '..', 'local-agent', 'server.js'),
      // 源码布局：diff-review-v2/app/src/engine → 同级 gitlab-diff-explainer/local-agent/server.js
      path.join(__dirname, '..', '..', '..', '..', 'gitlab-diff-explainer', 'local-agent', 'server.js'),
      // 从仓库根 / 桥接项目根启动时
      path.join(process.cwd(), 'local-agent', 'server.js'),
      path.join(process.cwd(), '..', 'gitlab-diff-explainer', 'local-agent', 'server.js')
    ];
    const dedupe = (arr) => {
      const seen = new Set();
      return arr.filter(p => {
        const s = asPath(p);
        if (!s) return false;
        if (seen.has(s)) return false;
        seen.add(s);
        return true;
      });
    };
    return { explicit: dedupe(explicit), guessed: dedupe(guessed) };
  }
  function bridgeCandidates() {
    const { explicit, guessed } = bridgeSources();
    return autoDetectOn() ? explicit.concat(guessed) : explicit;
  }
  function bridgeScript() {
    return bridgeCandidates().find(p => {
      try { return fs.existsSync(p); } catch (e) { return false; }
    }) || null;
  }

  // v2.5：站点工作目录热切换 —— 桥接日志/pid 落到新目录（仅影响后续写入，不改运行中的桥接）
  function setRoot(newDataDir) {
    dataDir = newDataDir;
    try { fs.mkdirSync(dataDir, { recursive: true }); } catch (e) { /* 忽略 */ }
  }

  // v2.19（T01）：Agent 不再是「settings 顶层的 8 个 agent* 字段」，而是池子里的一条。
  // 读侧统一走 settings.defaultAgentId：指向哪一条就用哪一条；空 / 指向已停用的条目 = 不用 Agent
  // （等价于旧的 agentEnabled=false）。顶层 agent* 字段由迁移搬进 main-agent 后停止读取。
  //
  // cfg.id 是「实际生效的那一条的 id」，必须带出去：agentToolEntries / mainRunner 用它当工具 id，
  // 否则会出现「按 main-agent 勾选、实际跑的是 a_xxx 的配置」这种错位（评审者与标注不是同一个）。
  function agentConfig() {
    const s = llm.loadSettings();
    const id = String(s.defaultAgentId || '');
    const list = Array.isArray(s.reviewAgents) ? s.reviewAgents : [];
    const e = list.find(x => x && String(x.id || '') === id && x.enabled !== false);
    if (!e) {
      // 未启用：返回与启用时同形的一份（调用方按 cfg.enabled 判断，不需要额外分支）
      return {
        id: '',
        enabled: false,
        bridgeUrl: DEFAULT_BRIDGE_URL,
        token: '',
        configPath: s.agentConfigPath || '',
        options: { agent: 'auto', preset: '', model: '', envText: '', timeoutMs: 0 }
      };
    }
    return {
      id: String(e.id || id),
      enabled: true,
      bridgeUrl: String(e.bridgeUrl || DEFAULT_BRIDGE_URL).replace(/\/+$/, ''),
      token: e.token || '',
      // configPath 是「桥接级」参数（一个桥接供多个 Agent 用），条目上没写就沿用顶层
      configPath: e.configPath || s.agentConfigPath || '',
      options: {
        agent: e.agent || 'auto',
        // v2.22.2：条目没显式选预设时**不要下发空 preset** —— 桥接会把「空」当成「用本机 CLI 自己的登录态」，
        // 于是 claude 直接回「Not logged in · Please run /login」（实测：说明/旅程全是这句话）。
        // 这里是「用哪家模型端点」的默认值来源：桥接配置文件里该 agent 的 provider（如 deepseek-anthropic）。
        // 显式写了就尊重用户选择（含 'none'）。
        preset: e.preset || defaultPresetOf(e.agent),
        model: e.model || '',
        envText: e.env || '',
        timeoutMs: Number(e.timeoutMs) || 0
      }
    };
  }

  // 桥接预设在本地 CLI 生态里是「端点 + 模型」的打包（deepseek-anthropic / cs-deepseek …）。
  // 平台侧没有这个概念，所以按 agent 类型给一个稳妥默认：
  //   · claude / costrict：Anthropic 兼容端点（DeepSeek 提供）—— 这两者都认 ANTHROPIC_* 变量
  //   · 其它 agent：不下发（桥接自会用它自己的默认）
  // 用户在图层面选的预设（组合里的 agents.preset）优先级更高，这里只是「没选时的兜底」。
  function defaultPresetOf(agentName) {
    const a = String(agentName || '').toLowerCase();
    if (a === 'claude' || a === 'costrict') return 'deepseek-anthropic';
    return '';
  }

  function bridgeTarget(cfg) {
    try {
      const u = new URL(cfg.bridgeUrl);
      if (!['127.0.0.1', 'localhost', '::1'].includes(u.hostname)) return null; // 远端桥接无法代启
      return { port: Number(u.port) || 8790 };
    } catch (e) { return null; }
  }

  async function bridgeReachable(cfg, timeoutMs) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), timeoutMs || 1500);
      const res = await fetch(cfg.bridgeUrl + '/status', {
        signal: ctrl.signal,
        headers: cfg.token ? { 'x-gde-token': cfg.token } : {}
      });
      clearTimeout(t);
      return res.ok;
    } catch (e) { return false; }
  }

  async function ensureBridge(cfg) {
    if (await bridgeReachable(cfg)) return { ok: true, started: false };
    const target = bridgeTarget(cfg);
    if (!target) return { ok: false, error: `桥接地址 ${cfg.bridgeUrl} 不是本机，无法代为启动，请手动启动` };
    const script = bridgeScript();
    if (!script) {
      // 报错要能自解释：把「去哪里填」和「试过哪些路径」一起给出来，否则用户只能猜。
      // 自动探测被关掉时，把被跳过的位置也列出来——否则用户会以为「我明明有 local-agent/ 啊」。
      const { guessed } = bridgeSources();
      const skipped = autoDetectOn() ? '' : '（GDE_BRIDGE_AUTODETECT=0 已关闭自动探测，以下位置未尝试：' + guessed.join(' | ') + '）';
      const tried = bridgeCandidates();
      const triedText = tried.length ? tried.join(' | ') : '（未配置任何脚本路径）';
      return {
        ok: false,
        error: '没找到本地 agent 桥接脚本：请在「设置 → 用本地 code agent 解读 → 桥接脚本路径」填绝对路径' +
          '（也可用环境变量 GDE_BRIDGE_SCRIPT 或 config.yaml 的 agent.bridgeScript）。已尝试：' +
          triedText + skipped
      };
    }
    if (bridgeStarting) return bridgeStarting;
    bridgeStarting = (async () => {
      try {
        const log = fs.openSync(path.join(dataDir, 'bridge.log'), 'a');
        const env = Object.assign({}, process.env, { GDE_PORT: String(target.port) });
        if (cfg.configPath) env.GDE_CONFIG = cfg.configPath;
        const child = spawn(process.execPath, [script], { env, detached: true, stdio: ['ignore', log, log] });
        child.unref();
        bridgeChild = child;
        try { fs.writeFileSync(path.join(dataDir, 'bridge.pid'), String(child.pid)); } catch (e) { /* 忽略 */ }
        for (let i = 0; i < 25; i++) {
          await new Promise(r => setTimeout(r, 300));
          if (await bridgeReachable(cfg, 1000)) return { ok: true, started: true };
        }
        return { ok: false, error: '桥接进程已启动但没响应，详情见 data/bridge.log' };
      } catch (e) {
        return { ok: false, error: '桥接自动启动失败：' + e.message };
      } finally {
        bridgeStarting = null;
      }
    })();
    return bridgeStarting;
  }

  function stopBridgeChild() {
    if (!bridgeChild) return;
    try { process.kill(bridgeChild.pid); } catch (e) { /* 已经退出 */ }
    bridgeChild = null;
  }

  // v2.9.1：agent 单次执行超时 —— options.timeoutMs > 0 时**覆盖**默认 240s
  // （此前是 240s + 增量的累加语义，既不直观也没法往小调；设置界面可配后统一为覆盖语义）
  const AGENT_TIMEOUT_DEFAULT = 240000;
  function resolveAgentTimeoutMs(cfg) {
    const n = Number(cfg && cfg.options && cfg.options.timeoutMs);
    return Number.isFinite(n) && n > 0 ? n : AGENT_TIMEOUT_DEFAULT;
  }

  async function bridgeFetch(cfg, pathname, payload, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.max(15000, timeoutMs || 30000));
    try {
      const res = await fetch(cfg.bridgeUrl + pathname, {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, cfg.token ? { 'x-gde-token': cfg.token } : {}),
        body: JSON.stringify(payload),
        signal: ctrl.signal
      });
      return res;
    } finally { clearTimeout(timer); }
  }

  async function agentStatus(repo, override) {
    const cfg = agentConfig();
    const merged = Object.assign({}, cfg, override || {});
    merged.options = Object.assign({}, cfg.options, (override && override.options) || {});
    const boot = await ensureBridge(merged);
    // v2.15.27：把「解析到的桥接脚本」也带出去，排障时不用再猜是哪一份
    const script = bridgeScript() || '';
    if (!boot.ok) return { ok: false, bridgeUrl: merged.bridgeUrl, script, error: boot.error };
    try {
      const res = await bridgeFetch(merged, '/status', { project: repo || '', agentOptions: merged.options }, 15000);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { ok: false, bridgeUrl: merged.bridgeUrl, script, error: data.error || ('HTTP ' + res.status) };
      return Object.assign({ ok: true, bridgeUrl: merged.bridgeUrl, enabled: cfg.enabled, autoStarted: boot.started, script }, data);
    } catch (e) {
      return { ok: false, bridgeUrl: merged.bridgeUrl, script, error: '桥接请求失败：' + (e.message || e) };
    }
  }

  // ---------- v2.12.0（P3）：会话复用 ----------
  // 目的：同一「仓库+目标提交+agent」的连续调用复用 CLI 的会话上下文，避免每次全量重读代码。
  // 安全边界：① 默认关闭（设置里开）；② 同一会话加锁，并发时自动新开，避免两个进程抢同一会话；
  //          ③ 24h / 复用 10 次后重建；④ 复用失败自动退回新会话（桥接侧也有兜底）。
  const SESSION_TTL_MS = 24 * 3600 * 1000;
  const SESSION_MAX_USES = 10;
  const sessionLocks = new Map();   // key -> true（正在跑）
  const sessionsFile = () => path.join(dataDir, 'agent-sessions.json');
  function loadSessions() {
    try { return JSON.parse(fs.readFileSync(sessionsFile(), 'utf8')) || {}; } catch (e) { return {}; }
  }
  function saveSessions(all) {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = sessionsFile() + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(all, null, 2), 'utf8');
      fs.renameSync(tmp, sessionsFile());
    } catch (e) { /* 存档失败不影响主流程 */ }
  }
  // 取可复用的会话（过期/超次/上锁 → 不复用）
  function pickSession(key) {
    if (!key || sessionLocks.has(key)) return null;
    const rec = loadSessions()[key];
    if (!rec || !rec.id) return null;
    if (Date.now() - (Number(rec.at) || 0) > SESSION_TTL_MS) return null;
    if ((Number(rec.uses) || 0) >= SESSION_MAX_USES) return null;
    return rec.id;
  }
  function recordSession(key, id) {
    if (!key || !id) return;
    const all = loadSessions();
    const prev = all[key] || {};
    all[key] = { id, at: Date.now(), uses: (Number(prev.uses) || 0) + 1 };
    saveSessions(all);
  }
  function dropSession(key) {
    const all = loadSessions();
    if (all[key]) { delete all[key]; saveSessions(all); }
  }

  // v2.19（T02）：会话复用开关从「全局 settings.agentSessionReuse」改成「**组合级**属性」。
  //
  // 口径（P3 修正）：payload.sessionReuse 有值 → 以它为准；**没有值 → 不复用（false）**。
  //   以前在这里回落全局设置，结果是「走读（journey）与任何内部直调」仍然被那个全局开关影响 ——
  //   与「复用是组合级属性」的口径自相矛盾：用户明明没在任何组合里开复用，走读却复用了上一个会话。
  //   现在全局 settings.agentSessionReuse 只剩一个用途：**新建组合时的预填默认值**（编辑页初值）。
  //
  // 为什么默认不是「沿用全局」：复用会把上一个任务的上下文带进来、改变结论可信度。
  // 宁可不复用（慢一点、结论干净），也不要用户没开就被复用。
  function sessionReuseOf(payload) {
    const p = payload || {};
    return p.sessionReuse === true;
  }

  // 调桥接的 /explain（SSE），把流拼成完整回答
  // v2.2：agentExplainWith(cfg, payload) 支持传入自定义配置（多本地 agent 并行评审用，各自独立 agent/模型/env）；
  //      agentExplain(payload) = 用全局设置调 agentExplainWith。
  // v2.20（T06）：全局 agent 闸门包在**整个调用**外面（含桥接启动判定、SSE 流读完）——
  //   只包 bridgeFetch 是不够的：bridgeFetch 只拿到响应头就返回，真正的时长在「把流读完」这段，
  //   提前放槽等于没限流。一次 agent 调用 = 一个槽，且槽一直持有到回答拼完。
  async function agentExplainWith(cfg, payload) {
    const run = () => agentExplainRun(cfg, payload);
    return agentGate ? agentGate.run(run) : run();
  }

  // v2.33.2（失败可追溯）：写 agent 日志的**唯一出口**。
  // 任何异常都不许冒泡 —— 日志是辅助信息，绝不能因为它把解读主流程搞挂。
  function safeAgentLog(entry) {
    if (!runlog || typeof runlog.agent !== 'function') return;
    try { runlog.agent(entry); } catch (e) { /* silent-ok: 日志写入失败按预算丢弃，不影响解读主流程 */ }
  }

  // 失败可追溯（v2.33.2）：把「失败在哪个阶段 + 完整错因 + 桥接 stderr 尾部」写进 runlog。
  //
  // 背景（真实事故）：一次说明任务里同一个文件的 15 次 agent 调用全部失败，产物 14 处全部
  // 「单侧失败」、流程图 0/1，而 runlog 里**一行都没有** —— 因为日志只写在成功路径的末尾
  // （下面 agentExplainRunCore 的返回前），抛异常时已经跳出函数了。结果就是：界面上只有一句
  // 没有信息量的「agent 返回错误」，事后既不能定位阶段，也看不到 CLI 到底说了什么。
  //
  // 现在 agentExplainRun 只做两件事：给 agentExplainRunCore 提供「失败现场」容器，
  // 并在它抛异常时统一落一条 ok:false。stage 是最关键的定位信息：同样是「agent 返回错误」，
  // 来自桥接 HTTP、SSE failure 事件、超时、空正文、未登录提示，处置方式完全不同。
  async function agentExplainRun(cfg, payload) {
    const started = Date.now();
    const callKind = (payload && payload.kind) || 'explain';
    // 成功路径也从 st 取值（含成功日志），避免「成功一套口径、失败另一套」两处漂移。
    const st = {
      // bridge-boot | payload-check | bridge-http | timeout | sse-read | sse-failure | empty-text | auth-hint | unknown
      stage: 'bridge-boot',
      agent: '', model: '', repo: '', steps: 0, resChars: 0,
      stderrTail: '', sessionId: '', reuseId: null,
      promptChars: String((payload && (payload.diffText || payload.question)) || '').length
    };
    try {
      return await agentExplainRunCore(cfg, payload, started, st);
    } catch (e) {
      // fetch / 读流被 AbortController 打断 = 超时（这是唯一能可靠识别超时的地方：
      // 桥接侧的超时会以 SSE error 落地，平台侧的超时只会表现为 AbortError）。
      if (e && e.name === 'AbortError') st.stage = 'timeout';
      safeAgentLog({
        ok: false, level: 'warn', callKind,
        agent: st.agent, model: st.model, repo: st.repo,
        promptChars: st.promptChars, resChars: st.resChars, steps: st.steps,
        ms: Date.now() - started, stage: st.stage, reuse: !!st.reuseId,
        // error 传**完整**消息：日志层自己会按 settings.logFieldMax 截断与打码。
        // 不再预先砍到 80 字 —— 「桥接拒绝请求 HTTP 400：…」这种最有用的尾巴正是被砍掉的那段。
        error: (e && e.message) || String(e),
        ...(st.stderrTail ? { stderrTail: st.stderrTail } : {})
      });
      throw e;
    }
  }

  // 真正的调用实现（从原来的 agentExplainRun 平移，行为逐字未变；只多了 st.* 的现场同步）
  async function agentExplainRunCore(cfg, payload, started, st) {
    const boot = await ensureBridge(cfg);
    if (!boot.ok) throw new Error(boot.error);   // stage 仍是 bridge-boot：桥接不可达/起不来
    // v2.12.0：会话复用（默认关；payload.sessionKey 由引擎给：repo|base...target）
    // v2.19（T02）：复用开关由 payload 决定（组合级），见 sessionReuseOf
    const reuseOn = sessionReuseOf(payload);
    const skey = reuseOn ? String(payload.sessionKey || payload.repoPath || payload.repo || '') : '';
    const reuseId = skey ? pickSession(skey) : null;
    if (skey) sessionLocks.set(skey, true);
    // v2.31.3：payload.noTools 优先 —— 让调用方按任务类型决定「给不给 agent 工具」。
    // 纯文案任务（写节点文案/补知识点/结构化抽取）不该给工具：模型看到工具就会去用，
    // 实测 13~31 轮、50~200 秒；同一个任务不给工具只要 1 轮、5 秒。
    const opts = Object.assign({}, cfg.options,
      reuseId ? { sessionId: reuseId } : {},
      payload && payload.noTools ? { noTools: true } : {});
    let res;
    // 预检阶段（不是桥接的问题，是配置问题）：失败要能和「桥接挂了」区分开
    st.stage = 'payload-check';
    try {
      // v2.22.2：预设生效但没带 API Key 时，桥接发出的请求没有 Authorization ——
      // CLI 会回一句「Not logged in · Please run /login」，那句话会被当成「模型回答」写进说明。
      // 这里提前拦住并给出可行动的话（去设置里填 Key），比让用户对着 Not logged in 猜要好。
      const optPreset = String((opts && opts.preset) || '');
      const hasEnv = !!(opts && (opts.env && Object.keys(opts.env).length || String(opts.envText || '').trim()));
      const hasKey = !!(cfg && (cfg.apiKey || (cfg.options && cfg.options.apiKey)));
      if (optPreset && optPreset !== 'none' && !hasEnv && !hasKey) {
        throw new Error('本地 agent 的模型端点没配密钥：请到「设置 → 本地 agent」填 API Key，' +
          '或把该 Agent 的预设改成「不使用预设」（改用本机 CLI 已登录的账号）');
      }
      st.stage = 'bridge-http';   // 请求已发出 → 之后的错都属于「桥接/传输」段
      res = await bridgeFetch(cfg, '/explain', Object.assign({}, payload, {
        // v2.22.2：必须传**本地绝对路径**。payload.repo 在 MR 模式是本地 clone 路径
        // （trigger 的 resolveMrRepo 填的），在本地仓库模式就是用户选的那个目录 —— 两种都是绝对路径。
        // 以前这里只有 repoPath（会话复用时的别名），MR 场景下可能为空，桥接就拿项目名
        // 去 reposRoot 下搜；平台把仓库 clone 在 data/repos 深处，搜不到 → claude 在错误目录里
        // 跑起来报「Not logged in」，表现为「所有 agent 输出都是 Not logged in」。
        projectPath: payload.repoPath || payload.repo || payload.repoAbs || '',
        agentOptions: opts
      }), resolveAgentTimeoutMs(cfg));
    } catch (e) {
      if (skey) sessionLocks.delete(skey);
      throw e;
    }
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      let msg = t;
      try { msg = JSON.parse(t).error || t; } catch (e) { /* 原样保留 */ }
      if (skey) sessionLocks.delete(skey);
      throw new Error('桥接拒绝请求 HTTP ' + res.status + '：' + String(msg).slice(0, 300));
    }
    if (!res.body) { if (skey) sessionLocks.delete(skey); throw new Error('桥接未返回流式内容'); }

    try {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let text = '';
      let agent = '', model = '', repo = '';
      let steps = 0;
      // v2.28：**保留 agent 内部动作的原文**。
      // 桥接的 step 事件带 text（如「[Claude] 读取 auth/guard.js」），此前只 steps++ 把内容丢了，
      // 于是界面只能显示「走了 12 步」——用户无法复核它到底做了什么，等于过程不可追溯。
      // steps 仍保留为数字（兼容既有调用点），另加 trace 数组承载原文。
      const trace = [];
      // v2.28：工具级轨迹（完整入参 + 返回）。与 trace（摘要）并存：
      // trace 给「它做了什么」的快速浏览，toolTrace 给「它到底看到了什么」的复核依据。
      // 体积控制：单条已在桥接侧截断（input 2000 / result 3000），这里再设总条数上限。
      const toolTrace = [];
      let failure = null;
      let sessionId = reuseId || '';

      const handle = (ev, data) => {
        if (ev === 'meta') { agent = data.agent || ''; model = data.model || ''; repo = data.repo || ''; }
        else if (ev === 'delta') text += data.text || '';
        else if (ev === 'step') {
          steps++;
          const t = String((data && data.text) || '').trim();
          // 只留前 200 条：agent 可能走几十步，全留会让产物膨胀且界面卡
          if (t && trace.length < 200) trace.push(t.slice(0, 400));
        }
        else if (ev === 'tool') {
          // v2.28：桥接的 tool 事件分两次发 —— 先发「工具名 + 入参」（tool_use），
          // 再发「返回内容」（tool_result，此时不带 name/input）。
          // 必须**按顺序合并成一条**，否则界面上会出现
          // 「Read {file_path:...}（无返回）」+「tool（无入参）返回内容」两条，对不上号。
          const nm = String((data && data.name) || '');
          const hasInput = !!(data && data.input);
          const hasResult = !!(data && data.result);
          const isResultOnly = !nm && hasResult;   // tool_result 那条：无 name、只有 result
          if (isResultOnly && toolTrace.length) {
            const last = toolTrace[toolTrace.length - 1];
            if (last && !last.result) {
              last.result = String(data.result).slice(0, 3000);
              if ((data.status) === 'error') last.status = 'error';
              return;
            }
          }
          if (toolTrace.length < 60) {
            toolTrace.push({
              name: nm ? nm.slice(0, 40) : 'tool',
              input: String((data && data.input) || '').slice(0, 2000),
              result: String((data && data.result) || '').slice(0, 3000),
              status: (data && data.status) === 'error' ? 'error' : 'ok'
            });
          }
        }
        else if (ev === 'session') { if (data.sessionId) sessionId = data.sessionId; }
        else if (ev === 'done') { if (data && data.sessionId) sessionId = data.sessionId; }
        else if (ev === 'error') {
          failure = data.message || 'agent 失败';
          // 桥接回传的 stderr 尾部（可能含路径/片段）**只进日志**，不进 UI —— 见 local-agent/server.js
          if (data && data.stderrTail) st.stderrTail = String(data.stderrTail);
        }
        // 失败现场同步：st 只在「抛异常时」被读，所以在 handle 末尾统一刷一次最省心，
        // 也保证「哪一步、走了多少步、回来多少字」这些现场都是失败那一刻的值。
        st.agent = agent; st.model = model; st.repo = repo;
        st.steps = steps; st.resChars = text.length; st.sessionId = sessionId;
      };

      st.stage = 'sse-read';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let ev = '', data = [];
          chunk.split('\n').forEach((line) => {
            if (line.startsWith('event:')) ev = line.slice(6).trim();
            else if (line.startsWith('data:')) data.push(line.slice(5).trim());
          });
          if (!data.length) continue;
          let payloadObj = {};
          try { payloadObj = JSON.parse(data.join('\n')); } catch (e) { payloadObj = { text: data.join('\n') }; }
          handle(ev, payloadObj);
        }
      }

      // 失败阶段：这两种 throw 是「agent 真的回了东西但不能用」，与桥接/传输错误区分开
      if (failure) { st.stage = 'sse-failure'; throw new Error(failure); }
      if (!text.trim()) {
        // 走到这里 = 桥接没报错、但一个字都没回（CLI 静默失败最常见：被安全策略拦下/额度耗尽）
        st.stage = 'empty-text';
        throw new Error('本地 agent 没有返回内容');
      }
      // v2.28：**必须检查返回内容，不能只看配置**。
      // 实测事故：claude CLI 没登录时，749ms 就回一句「Not logged in · Please run /login」，
      // 上面的配置检查（preset 没配密钥）不看这种情形（当时 preset=none），于是这句话被
      // 当成「模型的正常回答」收下 → 复核解析 JSON 失败 → 界面显示「模型输出不是合法 JSON」
      // → 用户完全不知道真正原因是"没登录"。这比直接报错更糟：它伪装成了别的问题。
      // 契约要求：能力问题必须报可行动的错，不能把 CLI 的报错文本当回答入库。
      const cliAuthHint = /^(?:\s*)(?:Not logged in|Please run \/login|Invalid API key|unauthorized|401 unauthorized)/i;
      if (cliAuthHint.test(text.trim()) || /Please run \/login/i.test(text)) {
        st.stage = 'auth-hint';
        throw new Error('本地 agent 未登录或凭证失效（CLI 原话：' + text.trim().slice(0, 80) + '）。' +
          '请在终端执行 `claude` 后运行 `/login` 完成登录，或在「设置 → 本地 agent」里为它配置 API Key / 预设');
      }
      // 已知失败点全部通过：之后若还抛（极少），stage=unknown 才说明是我们没预想到的路径
      st.stage = 'unknown';
      // 会话存档：下次同 key 的调用可复用它（新会话或复用的会话都记）
      if (skey && sessionId) recordSession(skey, sessionId);
      // v2.15.28：agent 调用进运行日志（含原始回答，截断由日志层统一处理）。
      // 这里记的 raw 就是「模型/agent 到底回了什么」，是排查解析类问题最直接的证据。
      // v2.33.2：改走 safeAgentLog / st 取值 —— 成功与失败共用一套字段口径（callKind/stage/promptChars…），
      // 排查时不必再分辨「这条日志是老格式还是新格式」。
      safeAgentLog({
        ok: true, callKind: (payload && payload.kind) || 'explain', agent, model, repo,
        promptChars: st.promptChars, resChars: text.length, steps,
        ms: Date.now() - started, reuse: !!reuseId, stage: 'done', raw: text
      });
      return { answer: text.trim(), agent, model, repo, steps, trace, toolTrace, ms: Date.now() - started, sessionId, sessionReused: !!reuseId };
    } finally {
      if (skey) sessionLocks.delete(skey);
    }
  }

  // v2.34.4：允许调用方显式指定用哪一条 agent 配置（cfgOverride）。
  //
  // 修的是什么：复核 / 流程图 / 旅程这几条链路此前只调 agentConfig()，而它只认
  // settings.defaultAgentId（且该字段被服务端硬约束为只能是 'main-agent'）。
  // 于是「组合里勾了另一个 agent」对它们完全无效 —— 复核尤其离谱：它已经把
  // vCfg.agent 读进来了，却只拿它当显示名（api.js 的 name 字段），实际执行者
  // 永远是 defaultAgentId 那条。表现是：用户勾了 csc 做复核，时间线仍显示
  // 「verifier-model / 模型直连，不可读仓库」，且**不报任何错**（defaultAgentId
  // 为空时 agentConfig() 返回 enabled:false，aiAnswer 直接跳过 agent 分支）。
  //
  // 不传 cfgOverride 时行为与改前逐字一致（走 agentConfig()），所以既有调用点不受影响。
  async function agentExplain(payload, cfgOverride) {
    return agentExplainWith(cfgOverride || agentConfig(), payload);
  }

  // v2.2：多本地 agent 并行评审 —— 把 settings.reviewAgents 的一项解析为可执行配置
  // v2.17：带稳定 id（按指纹补算，用户自带 id 时保留），供「每次调用勾选工具」按 id 映射
  function agentRunnerOf(a) {
    return {
      id: (a && a.id) || engineTools.agentIdOf(a),
      label: a.name || a.agent || 'agent',
      cfg: {
        enabled: true,
        bridgeUrl: String(a.bridgeUrl || 'http://127.0.0.1:8790').replace(/\/+$/, ''),
        token: a.token || '',
        configPath: a.configPath || '',
        options: {
          agent: a.agent || 'auto',
          preset: a.preset || '',
          model: a.model || '',
          envText: a.env || '',
          timeoutMs: Number(a.timeoutMs) || 0
        }
      }
    };
  }

  // v2.2：参与并行评审的本地 agent 清单（settings.reviewAgents 中启用的项）
  // v2.19：`main-agent` 那一条与「当前默认 Agent」都**排除在外** —— 它们由 mainRunner() 提供
  //        （id 恒为 main-agent），两边都收会在并行检查里把同一个 agent 跑两遍（双倍耗时 + 重复发现）。
  //        这也保持了重构前的口径：主 agent 从来不由 reviewAgents 清单提供。
  function reviewAgentsInUse() {
    const s = llm.loadSettings();
    const defId = String(s.defaultAgentId || '');
    return (s.reviewAgents || []).filter(a => a && a.enabled !== false && (a.name || a.agent) &&
      String(a.id || '') !== engineTools.MAIN_AGENT_ID &&
      !(defId && String(a.id || '') === defId))
      .map(agentRunnerOf);
  }

  // v2.9.3：把设置里「用本地 code agent 解读」开启的**主 agent**也当成一个评审器，
  // 供 AI 检查（findings）使用 —— 此前只有 reviewAgents（另配的清单）能参与，
  // 普通用户只开了主 agent 时，AI 检查永远是纯模型。
  // v2.19：id 取「实际解析到的那一条」（cfg.id），不再写死 main-agent ——
  // 写死会让「组合引用 main-agent」命中一条根本不存在的配置，评审者与报告标注对不上。
  // 迁移态下 cfg.id === 'main-agent'，行为与 v2.17 逐字一致。
  function mainRunner(label) {
    const cfg = agentConfig();
    if (!cfg.enabled) return null;
    return { id: String(cfg.id || engineTools.MAIN_AGENT_ID), label: label || '本地 agent（主）', cfg };
  }

  // v2.17：可勾选的 agent 工具清单（主 agent 开启时 + 启用的副 agent）。
  // 与 reviewAgentsInUse 的区别：不在开启主 agent 的 runner 里混入清单顺序问题，
  // 这里是「有哪些 agent 工具可选」的唯一来源（id 校验与勾选映射共用）。
  function agentToolEntries() {
    const out = [];
    const main = mainRunner();
    if (main) out.push({ id: main.id, kind: 'agent', main: true, label: main.label, cfg: main.cfg });
    for (const r of reviewAgentsInUse()) {
      out.push({ id: r.id, kind: 'agent', main: false, label: r.label, cfg: r.cfg });
    }
    return out;
  }

  // 开了 agent 就走 agent，失败自动退回模型直连（INV-7：来源标记必须真实）
  // v2.34.4：第二参数 cfgOverride 可指定用哪条 agent 配置；不传则用全局主 agent。
  async function aiAnswer({ agentPayload, messages }, cfgOverride) {
    // v2.34.4：cfgOverride 允许调用方指定具体哪条 agent 配置（复核按组合勾选的那条）。
    // 不传时仍走 agentConfig()，行为与改前一致。
    const cfg = cfgOverride || agentConfig();
    if (cfg.enabled) {
      try {
        const r = await agentExplain(agentPayload, cfg);
        return { answer: r.answer, via: 'agent', agent: r.agent, model: r.model, repo: r.repo, steps: r.steps, trace: r.trace, toolTrace: r.toolTrace, ms: r.ms, sessionId: r.sessionId };
      } catch (e) {
        // v2.15.28：失败也要落日志 —— 用户界面上只有一句「已退回模型直连」，原因（桥接没起 / 超时 / 解析）
        // 必须能在后台日志里查到，否则又是一次「只能截图猜」。
        // v2.33.2：走 safeAgentLog（日志自身出错不影响退回模型）；err 保留给既有读取方，新增 error 字段与线上口径一致。
        safeAgentLog({ ok: false, level: 'warn', callKind: 'explain', stage: 'fallback-to-model', err: (e && e.message) || String(e), error: (e && e.message) || String(e) });
        const answer = await llm.llmChat(messages);
        return { answer, via: 'model', warning: '本地 agent 失败，已退回模型直连：' + e.message };
      }
    }
    return { answer: await llm.llmChat(messages), via: 'model' };
  }

  return {
    agentConfig, agentStatus, agentExplain, agentExplainWith, agentRunnerOf, reviewAgentsInUse,
    mainRunner, agentToolEntries, aiAnswer, stopBridgeChild, setRoot, resolveAgentTimeoutMs,
    // v2.15.46：解析结果是可诊断的（「我到底会用哪份脚本」），测试也靠它免去真去 spawn
    bridgeScript, bridgeCandidates,
    // v2.12.0：会话复用（便于测试/运维排查）
    pickSession, recordSession, dropSession, SESSION_TTL_MS, SESSION_MAX_USES,
    // v2.19（T02）：复用开关的判定（单点口径，测试与 detector/explainer/critic 共用）
    sessionReuseOf
  };
}

module.exports = { createAgent, setAgentGate };
