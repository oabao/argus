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

// v2.17：工具的指纹/重复判定要用「实际会用到的 baseUrl/model」（含服务商预设默认值），
// 所以把唯一一份预设表交给 engine/tools.js —— 避免两处常量各写一份、改一处漏一处。
const engineTools = require('./tools');
engineTools.setPresets(PROVIDERS);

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
    // v2.17：改成原子写（tmp + rename）。设置文件现在不只被这一个接口写（「按项目默认」的
    // 工具清单也落在同一目录），非原子写一旦在写入中途被打断，会把整份配置留成半截 JSON ——
    // 那等于把用户的密钥与模型清单一起丢掉。
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    const tmp = settingsFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2), 'utf8');
    fs.renameSync(tmp, settingsFile);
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
  // v2.17：每条带稳定 id；并按指纹去重 —— 「同 provider/模型/密钥」的两条配置只会跑一次
  // （保存时已经禁止重复，这里是给历史设置文件兜底，避免同一模型被算两次钱）。
  function reviewModelsInUse(mode) {
    const s = loadSettings();
    const out = [];
    const seen = new Set();
    try {
      const r = resolveLLM(s);
      const fp = engineTools.modelFingerprint(s);
      if (!seen.has(fp)) {
        seen.add(fp);
        out.push({
          id: engineTools.MAIN_MODEL_ID, name: r.model, provider: s.provider,
          endpoint: r.endpoint, model: r.model, apiKey: r.apiKey
        });
      }
    } catch (e) { /* 主模型未配置时允许只用副模型 */ }
    if (mode === 'parallel') {
      for (const m of s.reviewModels) {
        if (m.enabled === false) continue;
        const fp = engineTools.modelFingerprint(m);
        if (seen.has(fp)) continue;
        try {
          const r = resolveReviewModel(m);
          seen.add(fp);
          out.push({
            id: m.id || engineTools.modelIdOf(m), name: m.name || r.model, provider: m.provider,
            endpoint: r.endpoint, model: r.model, apiKey: r.apiKey
          });
        } catch (e) { /* 缺配置的副模型跳过（不阻断整个评审） */ }
      }
    }
    return out;
  }

  // v2.17：可勾选的模型工具清单（主模型 + 启用且配置完整的副模型）。
  // 与 reviewModelsInUse 的区别：这里**不做 mode 过滤**，纯粹是「有哪些工具可选」，
  // 供 /api/settings、tools.check/tools.explain 的 id 校验、以及勾选映射 runner 使用。
  function modelToolEntries() {
    const s = loadSettings();
    const out = [];
    const usedIds = new Set([engineTools.MAIN_MODEL_ID]);
    try {
      const r = resolveLLM(s);
      out.push({
        id: engineTools.MAIN_MODEL_ID, kind: 'model', main: true,
        name: r.model, label: engineTools.modelLabelOf({ model: r.model }, true),
        cfg: { name: r.model, provider: s.provider, endpoint: r.endpoint, model: r.model, apiKey: r.apiKey }
      });
    } catch (e) { /* silent-ok: 主模型未配置不该阻断「列出有哪些工具」，勾了它会被判「工具不可用」 */ }
    for (const m of s.reviewModels || []) {
      if (m.enabled === false) continue;
      const id = m.id || engineTools.modelIdOf(m);
      if (usedIds.has(id)) continue;
      let r = null;
      try { r = resolveReviewModel(m); } catch (e) { /* silent-ok: 缺地址/密钥的副模型不进候选，勾了会被判「工具不可用」 */ continue; }
      usedIds.add(id);
      out.push({
        id, kind: 'model', main: false,
        name: m.name || r.model, label: engineTools.modelLabelOf(m, false),
        cfg: { name: m.name || r.model, provider: m.provider, endpoint: r.endpoint, model: r.model, apiKey: r.apiKey }
      });
    }
    return out;
  }

  // v2.2：参与并行评审的本地 agent 清单（settings.reviewAgents 中启用的项）
  function reviewAgentsInUse() {
    const s = loadSettings();
    return (s.reviewAgents || []).filter(a => a && a.enabled !== false && (a.name || a.agent));
  }

  // v2.17：温度可配（默认 0.3，行为与旧版等价）。
  // 「多生成器择优」的事实核查与后续 RSI 都需要更确定性的输出（temperature=0）。
  async function llmChat(messages, opts) {
    const s = loadSettings();
    const { endpoint, model, apiKey } = resolveLLM(s);
    return llmChatRaw(endpoint, model, apiKey, messages, resolveTimeoutMs(s), opts);
  }

  async function llmChatWith(cfg, messages, opts) {
    // 副模型配置里没有超时字段，统一走 settings.llmTimeoutMs / 模块默认值
    return llmChatRaw(cfg.endpoint, cfg.model, cfg.apiKey, messages, resolveTimeoutMs(loadSettings()), opts);
  }

  // v2.15.28：模型调用的日志外壳 —— 记端点主机、模型名、prompt/回答长度、耗时、失败原因，
  // 以及（截断后的）原始回答，方便排查「模型到底回了什么」。
  async function llmChatRaw(endpoint, model, apiKey, messages, timeoutMs, opts) {
    const t0 = Date.now();
    let host = endpoint;
    try { host = new URL(endpoint).host; } catch (e) { /* silent-ok: endpoint 不是合法 URL 时原样记录，日志不需要更精确 */ }
    const promptChars = (messages || []).reduce((n, m) => n + String((m && m.content) || '').length, 0);
    try {
      const out = await llmChatInner(endpoint, model, apiKey, messages, timeoutMs, opts);
      if (runlog) runlog.model({ ok: true, model, host, promptChars, resChars: String(out || '').length, ms: Date.now() - t0, raw: out });
      return out;
    } catch (e) {
      if (runlog) runlog.model({ ok: false, level: 'warn', model, host, promptChars, ms: Date.now() - t0, err: (e && e.message) || String(e) });
      throw e;
    }
  }

  async function llmChatInner(endpoint, model, apiKey, messages, timeoutMs, opts) {
    const tm = Number(timeoutMs) > 0 ? Number(timeoutMs) : llmTimeoutMs;
    // 温度默认 0.3（旧行为）；显式传 0 也生效 —— 所以判断用 Number.isFinite，不能用 || 兜底
    const t = Number(opts && opts.temperature);
    const temperature = Number.isFinite(t) ? t : 0.3;
    let lastErr = null;
    // 网络层错误（ECONNRESET/ETIMEDOUT/AbortError 等）重试 1 次；其余错误立即抛出
    for (let attempt = 0; attempt <= 1; attempt++) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), tm);
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
          body: JSON.stringify({ model, messages, temperature, stream: false }),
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

  return {
    loadSettings, saveSettings, resolveLLM, resolveReviewModel, llmChat, llmChatWith,
    reviewModelsInUse, reviewAgentsInUse, modelToolEntries, setRoot, PROVIDERS
  };
}

module.exports = { createLlm, setRunLog, setLlmTimeoutMs, getLlmTimeoutMs, resolveTimeoutMs, PROVIDERS };
