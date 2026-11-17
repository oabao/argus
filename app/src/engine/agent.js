// engine/agent.js —— 本地 code agent 桥接（自 v1 平移）：自动拉起、SSE 流读取、失败回退直连
// 桥接脚本路径可配置（config.agent.bridgeScript）；未配置时按常见相对位置探测，找不到则明确报错。
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

function createAgent(deps) {
  const { llm, config } = deps;
  let dataDir = deps.dataDir; // v2.5：可变（站点工作目录热切换）
  const candidates = [
    config && config.agent && config.agent.bridgeScript,
    path.join(__dirname, '..', '..', '..', 'local-agent', 'server.js'),
    path.join(__dirname, '..', '..', '..', '..', 'gitlab-diff-explainer', 'local-agent', 'server.js')
  ].filter(Boolean);
  let bridgeChild = null, bridgeStarting = null;

  function bridgeScript() { return candidates.find(p => fs.existsSync(p)) || null; }

  // v2.5：站点工作目录热切换 —— 桥接日志/pid 落到新目录（仅影响后续写入，不改运行中的桥接）
  function setRoot(newDataDir) {
    dataDir = newDataDir;
    try { fs.mkdirSync(dataDir, { recursive: true }); } catch (e) { /* 忽略 */ }
  }

  function agentConfig() {
    const s = llm.loadSettings();
    return {
      enabled: !!s.agentEnabled,
      bridgeUrl: String(s.agentBridgeUrl || 'http://127.0.0.1:8790').replace(/\/+$/, ''),
      token: s.agentToken || '',
      configPath: s.agentConfigPath || '',
      options: {
        agent: s.agentName || 'auto',
        preset: s.agentPreset || '',
        model: s.agentModel || '',
        envText: s.agentEnv || '',
        timeoutMs: Number(s.agentTimeoutMs) || 0
      }
    };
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
      return { ok: false, error: '没找到本地 agent 桥接脚本，请在 config.yaml 的 agent.bridgeScript 里配置其绝对路径（gitlab-diff-explainer/local-agent/server.js）' };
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
    if (!boot.ok) return { ok: false, bridgeUrl: merged.bridgeUrl, error: boot.error };
    try {
      const res = await bridgeFetch(merged, '/status', { project: repo || '', agentOptions: merged.options }, 15000);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { ok: false, bridgeUrl: merged.bridgeUrl, error: data.error || ('HTTP ' + res.status) };
      return Object.assign({ ok: true, bridgeUrl: merged.bridgeUrl, enabled: cfg.enabled, autoStarted: boot.started }, data);
    } catch (e) {
      return { ok: false, bridgeUrl: merged.bridgeUrl, error: '桥接请求失败：' + (e.message || e) };
    }
  }

  // 调桥接的 /explain（SSE），把流拼成完整回答
  // v2.2：agentExplainWith(cfg, payload) 支持传入自定义配置（多本地 agent 并行评审用，各自独立 agent/模型/env）；
  //      agentExplain(payload) = 用全局设置调 agentExplainWith。
  async function agentExplainWith(cfg, payload) {
    const boot = await ensureBridge(cfg);
    if (!boot.ok) throw new Error(boot.error);
    const started = Date.now();
    const res = await bridgeFetch(cfg, '/explain', Object.assign({}, payload, {
      projectPath: payload.repoPath || payload.repo,
      agentOptions: cfg.options
    }), resolveAgentTimeoutMs(cfg));
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      let msg = t;
      try { msg = JSON.parse(t).error || t; } catch (e) { /* 原样保留 */ }
      throw new Error('桥接拒绝请求 HTTP ' + res.status + '：' + String(msg).slice(0, 300));
    }
    if (!res.body) throw new Error('桥接未返回流式内容');

    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let text = '';
    let agent = '', model = '', repo = '';
    let steps = 0;
    let failure = null;

    const handle = (ev, data) => {
      if (ev === 'meta') { agent = data.agent || ''; model = data.model || ''; repo = data.repo || ''; }
      else if (ev === 'delta') text += data.text || '';
      else if (ev === 'step') steps++;
      else if (ev === 'error') failure = data.message || 'agent 失败';
    };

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

    if (failure) throw new Error(failure);
    if (!text.trim()) throw new Error('本地 agent 没有返回内容');
    return { answer: text.trim(), agent, model, repo, steps, ms: Date.now() - started };
  }

  async function agentExplain(payload) {
    return agentExplainWith(agentConfig(), payload);
  }

  // v2.2：多本地 agent 并行评审 —— 把 settings.reviewAgents 的一项解析为可执行配置
  function agentRunnerOf(a) {
    return {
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

  function reviewAgentsInUse() {
    const s = llm.loadSettings();
    return (s.reviewAgents || []).filter(a => a && a.enabled !== false && (a.name || a.agent))
      .map(agentRunnerOf);
  }

  // v2.9.3：把设置里「用本地 code agent 解读」开启的**主 agent**也当成一个评审器，
  // 供 AI 检查（findings）使用 —— 此前只有 reviewAgents（另配的清单）能参与，
  // 普通用户只开了主 agent 时，AI 检查永远是纯模型。
  function mainRunner(label) {
    const cfg = agentConfig();
    if (!cfg.enabled) return null;
    return { label: label || '本地 agent（主）', cfg };
  }

  // 开了 agent 就走 agent，失败自动退回模型直连（INV-7：来源标记必须真实）
  async function aiAnswer({ agentPayload, messages }) {
    const cfg = agentConfig();
    if (cfg.enabled) {
      try {
        const r = await agentExplain(agentPayload);
        return { answer: r.answer, via: 'agent', agent: r.agent, model: r.model, repo: r.repo, steps: r.steps };
      } catch (e) {
        const answer = await llm.llmChat(messages);
        return { answer, via: 'model', warning: '本地 agent 失败，已退回模型直连：' + e.message };
      }
    }
    return { answer: await llm.llmChat(messages), via: 'model' };
  }

  return { agentConfig, agentStatus, agentExplain, agentExplainWith, agentRunnerOf, reviewAgentsInUse, mainRunner, aiAnswer, stopBridgeChild, setRoot, resolveAgentTimeoutMs };
}

module.exports = { createAgent };
