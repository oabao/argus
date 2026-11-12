// engine/llm.js —— 模型接入（自 v1 平移）：设置、服务商预设、直连调用
// v2.1 扩展（M3b 多模型评审）：settings.reviewModels = [{name, provider, baseUrl, apiKey, model}]
//   - 主模型（原 provider/apiKey/model 字段）始终参与；
//   - reviewModels 里启用的模型在「并行评审」模式下与主模型一起跑 Detector，Findings 标注 detectedBy；
//   - llmChatWith(cfg, messages) 支持按指定模型配置调用（多模型并行用）。
'use strict';
const fs = require('fs');
const path = require('path');

const PROVIDERS = {
  glm: { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4.6' },
  deepseek: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' },
  custom: { baseUrl: '', model: '' }
};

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
    const { endpoint, model, apiKey } = resolveLLM();
    return llmChatRaw(endpoint, model, apiKey, messages);
  }

  async function llmChatWith(cfg, messages) {
    return llmChatRaw(cfg.endpoint, cfg.model, cfg.apiKey, messages);
  }

  async function llmChatRaw(endpoint, model, apiKey, messages) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({ model, messages, temperature: 0.3, stream: false })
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
  }

  return { loadSettings, saveSettings, resolveLLM, llmChat, llmChatWith, reviewModelsInUse, reviewAgentsInUse, setRoot, PROVIDERS };
}

module.exports = { createLlm };
