// engine/llm.js —— 模型接入（自 v1 平移）：设置、服务商预设、直连调用
// v2.1 扩展（M3b 多模型评审）：settings.reviewModels = [{name, provider, baseUrl, apiKey, model}]
//   - 主模型（原 provider/apiKey/model 字段）始终参与；
//   - reviewModels 里启用的模型在「并行评审」模式下与主模型一起跑 Detector，Findings 标注 detectedBy；
//   - llmChatWith(cfg, messages) 支持按指定模型配置调用（多模型并行用）。
'use strict';
const fs = require('fs');
const path = require('path');

// v2.6.30（P1-3）：LLM 调用超时与重试。settings 结构里没有现成的超时字段，
// 故默认直接写死 120s；用户可在 settings.json 里加 llmTimeoutMs（毫秒，>0）覆盖。
// 模块级 let + setLlmTimeoutMs 是为了测试可注入（把超时临时调小验证 AbortError 路径）。
let llmTimeoutMs = 120000;

function setLlmTimeoutMs(ms) {
  const n = Number(ms);
  if (Number.isFinite(n) && n > 0) llmTimeoutMs = n;
}
function getLlmTimeoutMs() { return llmTimeoutMs; }

// settings.llmTimeoutMs（毫秒）优先，否则用模块默认值
function resolveTimeoutMs(settings) {
  const n = Number(settings && settings.llmTimeoutMs);
  return Number.isFinite(n) && n > 0 ? n : llmTimeoutMs;
}

// 可重试的网络层错误：AbortError（超时中断）/ ECONNRESET / ETIMEDOUT / 连接失败等。
// HTTP 4xx/5xx 与响应解析错误不属于网络层，不重试（重试也不会好）。
function isRetryableNetError(e) {
  if (!e) return false;
  if (e.name === 'AbortError') return true;
  const code = String((e.cause && e.cause.code) || e.code || '');
  if (/^(ECONNRESET|ETIMEDOUT|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENETDOWN|EAI_AGAIN|ENOTFOUND|EPIPE)$/.test(code)) return true;
  return /fetch failed|network|socket hang up/i.test(String(e.message || ''));
}

const PROVIDERS = {
  glm: { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4.6' },
  deepseek: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' },
  custom: { baseUrl: '', model: '' }
};

// v2.15.28：运行日志注入点（server.js 装配时 setRunLog）；没装就静默不记，测试不受影响
let runlog = null;
function setRunLog(rl) { runlog = rl; }

function createLlm(dataDir) {
  let settingsFile = path.join(dataDir, 'settings.json');

  // v2.5：站点工作目录热切换 —— 重算设置文件路径（dataDir 由调用方保证已存在）
  function setRoot(newDataDir) {
    settingsFile = path.join(newDataDir, 'settings.json');
  }

  function loadSettings() {
    try {
      const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      if (!Array.isArray(s.reviewModels)) s.reviewModels = [];
      if (!Array.isArray(s.reviewAgents)) s.reviewAgents = [];   // v2.2：多本地 agent 并行评审
      return s;
    }
    catch (e) { return { provider: 'glm', baseUrl: '', apiKey: '', model: '', reviewModels: [], reviewAgents: [] }; }
  }
  function saveSettings(s) {
    if (!Array.isArray(s.reviewModels)) s.reviewModels = [];
    if (!Array.isArray(s.reviewAgents)) s.reviewAgents = [];
    fs.writeFileSync(settingsFile, JSON.stringify(s, null, 2), 'utf8');
  }

  function resolveLLM(settings) {
    const s = settings || loadSettings();
    const preset = PROVIDERS[s.provider] || PROVIDERS.custom;
    const baseUrl = (s.baseUrl || preset.baseUrl).replace(/\/+$/, '');
    const model = s.model || preset.model;
    if (!baseUrl) throw new Error('未配置模型 Base URL');
    if (!s.apiKey) throw new Error('未配置模型 API Key（右上角设置）');
    return { endpoint: baseUrl + '/chat/completions', model, apiKey: s.apiKey };
  }

  // 解析一条副模型配置 → {endpoint, model, apiKey}
  function resolveReviewModel(m) {
    const preset = PROVIDERS[m.provider] || PROVIDERS.custom;
    const baseUrl = (m.baseUrl || preset.baseUrl || '').replace(/\/+$/, '');
    const model = m.model || preset.model;
    if (!baseUrl) throw new Error(`副模型「${m.name || m.provider}」缺 Base URL`);
    if (!m.apiKey || /\*{3,}/.test(m.apiKey)) throw new Error(`副模型「${m.name || m.provider}」缺 API Key`);
    return { endpoint: baseUrl + '/chat/completions', model, apiKey: m.apiKey };
  }

  // 参与评审的模型清单（主模型在前）。mode='parallel' 时包含全部启用副模型；'single' 只用主模型。
  function reviewModelsInUse(mode) {
    const s = loadSettings();
    const out = [];
    try {
      const r = resolveLLM(s);
      out.push({ name: r.model, provider: s.provider, endpoint: r.endpoint, model: r.model, apiKey: r.apiKey });
    } catch (e) { /* 主模型未配置时允许只用副模型 */ }
    if (mode === 'parallel') {
      for (const m of s.reviewModels) {
        if (m.enabled === false) continue;
        try {
          const r = resolveReviewModel(m);
          out.push({ name: m.name || r.model, provider: m.provider, endpoint: r.endpoint, model: r.model, apiKey: r.apiKey });
        } catch (e) { /* 缺配置的副模型跳过（不阻断整个评审） */ }
      }
    }
    return out;
  }

  // v2.2：参与并行评审的本地 agent 清单（settings.reviewAgents 中启用的项）
  function reviewAgentsInUse() {
    const s = loadSettings();
    return (s.reviewAgents || []).filter(a => a && a.enabled !== false && (a.name || a.agent));
  }

  async function llmChat(messages) {
    const s = loadSettings();
    const { endpoint, model, apiKey } = resolveLLM(s);
    return llmChatRaw(endpoint, model, apiKey, messages, resolveTimeoutMs(s));
  }

  async function llmChatWith(cfg, messages) {
    // 副模型配置里没有超时字段，统一走 settings.llmTimeoutMs / 模块默认值
    return llmChatRaw(cfg.endpoint, cfg.model, cfg.apiKey, messages, resolveTimeoutMs(loadSettings()));
  }

  // v2.15.28：模型调用的日志外壳 —— 记端点主机、模型名、prompt/回答长度、耗时、失败原因，
  // 以及（截断后的）原始回答，方便排查「模型到底回了什么」。
  async function llmChatRaw(endpoint, model, apiKey, messages, timeoutMs) {
    const t0 = Date.now();
    let host = endpoint;
    try { host = new URL(endpoint).host; } catch (e) { /* silent-ok: endpoint 不是合法 URL 时原样记录，日志不需要更精确 */ }
    const promptChars = (messages || []).reduce((n, m) => n + String((m && m.content) || '').length, 0);
    try {
      const out = await llmChatInner(endpoint, model, apiKey, messages, timeoutMs);
      if (runlog) runlog.model({ ok: true, model, host, promptChars, resChars: String(out || '').length, ms: Date.now() - t0, raw: out });
      return out;
    } catch (e) {
      if (runlog) runlog.model({ ok: false, level: 'warn', model, host, promptChars, ms: Date.now() - t0, err: (e && e.message) || String(e) });
      throw e;
    }
  }

  async function llmChatInner(endpoint, model, apiKey, messages, timeoutMs) {
    const tm = Number(timeoutMs) > 0 ? Number(timeoutMs) : llmTimeoutMs;
    let lastErr = null;
    // 网络层错误（ECONNRESET/ETIMEDOUT/AbortError 等）重试 1 次；其余错误立即抛出
    for (let attempt = 0; attempt <= 1; attempt++) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), tm);
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
          body: JSON.stringify({ model, messages, temperature: 0.3, stream: false }),
          signal: ac.signal
        });
        const text = await res.text().catch(() => '');
        if (!res.ok) throw new Error('LLM HTTP ' + res.status + '：' + text.slice(0, 300));
        // 端点返回 HTML（典型：Base URL 指向了网页/被网关或代理拦成错误页）时，
        // 直接 JSON.parse 只会抛 "Unexpected token '<'"，看不出原因——先识别再报可诊断的错误
        const head = text.trimStart();
        if (!head.startsWith('{') && !head.startsWith('[')) {
          const kind = /^</i.test(head) ? 'HTML 页面' : '非 JSON 内容';
          throw new Error(
            '模型端点返回了' + kind + '而非 JSON（响应开头：' + head.slice(0, 120).replace(/\s+/g, ' ') + '）。' +
            '通常是 Base URL 填错（指到了网站首页而不是 API）、内网网关/代理拦截，或端点要求额外鉴权。' +
            '请检查右上角设置里的 Base URL（当前请求地址：' + endpoint + '）。'
          );
        }
        let data;
        try { data = JSON.parse(text); }
        catch (e) { throw new Error('模型端点返回的 JSON 解析失败：' + e.message + '（响应开头：' + head.slice(0, 120) + '）'); }
        if (!data.choices || !data.choices[0] || !data.choices[0].message) {
          throw new Error('模型端点响应缺少 choices[0].message 字段（响应开头：' + head.slice(0, 200) + '）');
        }
        return data.choices[0].message.content;
      } catch (e) {
        lastErr = e;
        // 超时（AbortError）转成可操作文案；注意重试判定用原始 e
        if (e && e.name === 'AbortError') {
          lastErr = new Error(`LLM 请求超时（${Math.round(tm / 1000)}s），请检查端点连通性或稍后重试`);
          lastErr.code = 'LLM_TIMEOUT';
        }
        if (attempt === 0 && isRetryableNetError(e)) continue;
        throw lastErr;
      } finally { clearTimeout(timer); }
    }
    throw lastErr;
  }

  return { loadSettings, saveSettings, resolveLLM, llmChat, llmChatWith, reviewModelsInUse, reviewAgentsInUse, setRoot, PROVIDERS };
}

module.exports = { createLlm, setRunLog, setLlmTimeoutMs, getLlmTimeoutMs, resolveTimeoutMs };
