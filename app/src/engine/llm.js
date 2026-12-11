// engine/llm.js —— 模型接入（自 v1 平移）：设置、服务商预设、直连调用
// v2.1 扩展（M3b 多模型评审）：settings.reviewModels = [{name, provider, baseUrl, apiKey, model}]
//   - 主模型（原 provider/apiKey/model 字段）始终参与；
//   - reviewModels 里启用的模型在「并行评审」模式下与主模型一起跑 Detector，Findings 标注 detectedBy；
//   - llmChatWith(cfg, messages) 支持按指定模型配置调用（多模型并行用）。
'use strict';
const { requestController } = require('./gate');
const { checkJobLease } = require('../queue/execution');
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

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

// ============================================================================
// v2.19（T01）：统一工具池 —— 不再分「主/副」
//
// 旧模型：主模型是 settings 顶层的单例字段（provider/baseUrl/model/apiKey），主 agent 是
//   另外 8 个顶层 agent* 字段；副模型/副 agent 在 reviewModels[] / reviewAgents[] 里。
//   结果是「同一件事有两套落点」：设置界面要把一个 agent 的凭证劈成两半配。
// 新模型：**只有一份清单**（reviewModels[] / reviewAgents[]），每个条目都是完整独立配置。
//   其中 id='main-model' / 'main-agent' 两条由迁移从顶层字段种出来，并用
//   settings.defaultModelId / defaultAgentId 指向「默认用哪个」。
//
// 三条硬约束（改动前必读）：
//   ① 顶层字段**保留不删**（provider/model/baseUrl/apiKey/agent*）：回滚到 v2.17 时配置还在。
//      它们从此只作「老客户端垫片」的输入，读侧一律以池子为准（loadSettings 里做派生）。
//   ② main-model / main-agent 这两个 id 字符串**永远不变**：v2.17.0 已发版的评审组合按 id 引用
//      工具，id 一变所有老组合立刻失效。
//   ③ engine/tools.js 的指纹（modelFingerprint / agentFingerprint）**绝不能**掺进 timeoutMs
//      或任何「只影响这一次怎么跑」的字段 —— 否则 m_xxx / a_xxx 全部重算，老组合同样全废。
// ============================================================================
const SCHEMA_VERSION = 3;                       // 迁移幂等标记（settings.schemaVersion）
const DEFAULT_MODEL_ID = 'main-model';          // 池里「默认模型」的固定 id
const DEFAULT_AGENT_ID = 'main-agent';          // 池里「默认 Agent」的固定 id
// 并发度默认值（model 上限 10：再高基本必被网关 429；agent 上限 4：桥接是单进程，再大只是排队）
const DEFAULT_CONCURRENCY = Object.freeze({ model: 3, agent: 2, score: 4 });
// v2.26（用户拍板）：**不再设配置上限**。
// 原因是后续可能做成分布式部署 —— 多台机器分担时，单机"合理上限"就是错的约束，
// 硬夹取会让用户在自己的部署环境里也调不上去。这里只保留下限 1（0/负数无意义）。
// 真正的保护不在这一层，而在：
//   · engine/gate.js 的进程级总闸（config.gate.llm / config.gate.agent）—— 部署方按机器能力配；
//   · 用户自己的设置项（填多大就代表他愿意承担多大压力）。
// 非法值（NaN / 空 / 字符串）仍静默纠正为默认值，不因性能参数让整次评审失败。
const CONCURRENCY_MIN = 1;
const CONCURRENCY_HARD_LIMIT = 1000;   // 仅防「填 1e9 把进程撑爆」，不是业务上限

// 整数 + 区间夹取：非法值（NaN / 空 / 字符串 / 越界）一律静默纠正为「夹取后的值或默认值」。
// 为什么不报错：并发度是性能参数，用户填错了也不该让整次评审失败（GET 会回显实际生效值）。
function clampInt(v, lo, hi, dv) {
  // v2.26：空串 / 纯空白 / null 视为「没填」→ 回落默认值。
  // 不能直接 Number('')：那是 0，会被下面夹成下限 1 —— 用户 yaml 里写 `model:` 后面留空，
  // 本意是「用默认」，结果变成「并发 1」，整份评审慢到没法用，且完全看不出原因。
  if (v === null || v === undefined) return dv;
  const s = String(v).trim();
  if (!s) return dv;
  const n = Math.floor(Number(s));
  if (!Number.isFinite(n)) return dv;
  return Math.min(hi, Math.max(lo, n));
}

// settings.concurrency → 实际生效值
function clampConcurrency(raw) {
  const c = (raw && typeof raw === 'object') ? raw : {};
  return {
    model: clampInt(c.model, CONCURRENCY_MIN, CONCURRENCY_HARD_LIMIT, DEFAULT_CONCURRENCY.model),
    agent: clampInt(c.agent, CONCURRENCY_MIN, CONCURRENCY_HARD_LIMIT, DEFAULT_CONCURRENCY.agent),
    score: clampInt(c.score, CONCURRENCY_MIN, CONCURRENCY_HARD_LIMIT, DEFAULT_CONCURRENCY.score)
  };
}

// ============================================================================
// v2.26（T4）：任务内并行度（settings.concurrency.intra）
//
// 用户口径（拍板原话）：所有 diff 的所有任务现在都是串行的，需要支持并行且并行度可配；
// 已有全局（模型 / agent）并行度配置，需要**任务内部**的并行度，
// 在不超过全局并行度的基础上跑任务，尽量跑满任务内的配置。
//
// 四条硬约束（改之前先读）：
//   ① 全局是**不可突破的天花板**：生效值 = min(任务内, 全局)。用户把任务内配成 10、全局是 3 → 实际 3。
//   ② 只有**一处**配置：任务内并行度是「全局默认参数」，**不按仓库 / 不按任务覆盖**（用户拍板：先简单实现一把）。
//   ③ **不设业务上限**：与全局同一条口径（后续可能做分布式部署，单机"合理上限"就是错的约束），只保下限 1，
//      上限只做防「填 1e9 撑爆进程」的兜底。
//   ④ 非法值静默纠正为默认值，不因性能参数让整次评审失败（沿用 clampInt 口径）。
// ============================================================================
const DEFAULT_INTRA = Object.freeze({ model: 3, agent: 2, score: 4 });

/** settings.concurrency.intra → 任务内声明的并行度（只夹下限与溢出兜底，不设业务上限） */
function clampIntra(raw) {
  const c = (raw && typeof raw === 'object') ? raw : {};
  return {
    model: clampInt(c.model, CONCURRENCY_MIN, CONCURRENCY_HARD_LIMIT, DEFAULT_INTRA.model),
    agent: clampInt(c.agent, CONCURRENCY_MIN, CONCURRENCY_HARD_LIMIT, DEFAULT_INTRA.agent),
    score: clampInt(c.score, CONCURRENCY_MIN, CONCURRENCY_HARD_LIMIT, DEFAULT_INTRA.score)
  };
}

/**
 * 任务内并发度的「三个数」：全局值 / 任务内值 / 实际生效值。
 * runConfig 与进度都要用这一份，避免两处各算一遍导致「日志显示 5、实际跑 3」。
 * @param {object} concurrency settings.concurrency（含 intra 子对象）
 * @returns {{global:object, intra:object, effective:object, fileLimit:number}}
 */
function resolveIntraConcurrency(concurrency) {
  const c = (concurrency && typeof concurrency === 'object') ? concurrency : {};
  const global = clampConcurrency(c);
  const intra = clampIntra(c.intra);
  const effective = {
    model: Math.min(intra.model, global.model),
    agent: Math.min(intra.agent, global.agent),
    score: Math.min(intra.score, global.score)
  };
  // 文件级并行度：一个文件可能既跑模型又跑 agent，文件级并发超过任一通道的预算
  // 就会让该通道自己排队（等于白配）。取两条通道的较小值 = 「谁都不会被自己压爆」。
  const fileLimit = Math.max(1, Math.min(effective.model, effective.agent));
  return { global, intra, effective, fileLimit };
}

// 「默认模型」的那一条。
//
// 两种情况的区别**必须**守住（P2 修复，QA FINDING-1）：
//   · defaultModelId 有值，但目标被停用/删掉了 → 返回 null = **失效**。
//     绝不回落到池里第一条：那会让「引用 main-model 的老组合」静默改绑到另一个模型上 ——
//     报告里仍标着 main-model，实际跑的是别人，用户看到的评审者和真跑的不是同一个。
//     （agent 侧一直是这个语义：默认 Agent 停用就是「不用 Agent」，不会换一个顶上。）
//   · defaultModelId 为空 → 全新安装 / 老设置文件没这个字段 → 取第一条可用（这是兜底，不是"换一个"）。
function defaultModelEntry(settings) {
  const s = settings || {};
  const list = (Array.isArray(s.reviewModels) ? s.reviewModels : []).filter(m => m && m.enabled !== false);
  if (!list.length) return null;
  const id = String(s.defaultModelId || '');
  if (!id) return list[0];                                            // 指针为空 → 兜底第一条
  return list.find(m => String(m.id || '') === id) || null;            // 指针有值 → 精确命中，否则失效
}

// 「默认 Agent」的那一条：**空 defaultAgentId = 不用 Agent**（与旧 agentEnabled=false 等价），
// 所以这里不像模型那样回落到第一条 —— 否则关掉 Agent 的用户会莫名其妙开始跑 agent。
function defaultAgentEntry(settings) {
  const s = settings || {};
  const id = String(s.defaultAgentId || '');
  if (!id) return null;
  const list = Array.isArray(s.reviewAgents) ? s.reviewAgents : [];
  return list.find(a => a && String(a.id || '') === id && a.enabled !== false) || null;
}

// 派生 agentEnabled：后端还有 9 处按 s.agentEnabled 判断（detector / critic / api ...），
// 这里统一由 defaultAgentId + 该条是否启用来算，那些调用点一行都不用改。
function derivedAgentEnabled(settings) {
  return !!defaultAgentEntry(settings);
}

// 把「顶层老字段」刷成池里单例条目的镜像（只改内存里的这份对象，不改文件本身）。
//
// 为什么需要镜像：顶层字段从此不是权威落点，但仍有代码在读它们（runlog 打码、journey 的脱敏、
// api 的 /api/llm/test 兜底、以及所有还没迁移的老插件）。让它们读到「当前生效值」而不是
// 迁移那一刻的快照，比要求每一处都改成读池子安全得多 —— 陈旧快照是这类重构里最容易埋的坑。
//
// 只在池里有那一条时才覆盖：全新安装只配了池里其它模型的场景，不能把顶层清空。
function applyDerivedSettings(settings) {
  const s = settings;
  if (!s || typeof s !== 'object') return s;
  const models = Array.isArray(s.reviewModels) ? s.reviewModels : [];
  const agents = Array.isArray(s.reviewAgents) ? s.reviewAgents : [];
  const mainModel = models.find(m => m && String(m.id || '') === DEFAULT_MODEL_ID);
  if (mainModel) {
    s.provider = mainModel.provider || s.provider || 'custom';
    s.baseUrl = mainModel.baseUrl || '';
    s.model = mainModel.model || '';
    s.apiKey = String(mainModel.apiKey || '');
    s.llmTimeoutMs = Number(mainModel.timeoutMs) || 0;
  }
  const mainAgent = agents.find(a => a && String(a.id || '') === DEFAULT_AGENT_ID);
  if (mainAgent) {
    s.agentName = mainAgent.agent || 'auto';
    s.agentPreset = mainAgent.preset || '';
    s.agentModel = mainAgent.model || '';
    s.agentEnv = mainAgent.env || '';
    s.agentToken = mainAgent.token || '';
    s.agentBridgeUrl = mainAgent.bridgeUrl || '';
    s.agentTimeoutMs = Number(mainAgent.timeoutMs) || 0;
  }
  // agentEnabled 永远由指针派生（哪怕池里没有 main-agent —— 那表示「不用 Agent」）
  s.agentEnabled = derivedAgentEnabled(s);
  return s;
}

// 幂等迁移：把顶层「主模型 / 主 Agent」种进池子，并清掉两个「隐形生效」的全局默认。
// 双保险：schemaVersion 是快路径，`some(id === 'main-model')` 是重复执行时的保险
// （例如迁移落盘失败后下次启动再跑一遍 —— 绝不能种出两条）。
// 返回 true 表示「确实做了事」，由 loadSettings 决定是否落盘。
function migrateSettings(s) {
  if (!s || typeof s !== 'object') return false;
  if (!Array.isArray(s.reviewModels)) s.reviewModels = [];
  if (!Array.isArray(s.reviewAgents)) s.reviewAgents = [];
  if (Number(s.schemaVersion) >= SCHEMA_VERSION) return false;

  if ((Number(s.schemaVersion) || 0) < 2) migrateLegacyPools(s);
  // 旧版本仅在主条目读取时隐式指定这个端点。固化它一次，用户随后可以清空以跟随桥接。
  const main = s.reviewAgents.find(a => a && a.id === DEFAULT_AGENT_ID);
  if (main && !main.preset && ['claude', 'costrict'].includes(String(main.agent).toLowerCase())) {
    main.preset = 'deepseek-anthropic';
  }
  s.schemaVersion = SCHEMA_VERSION;
  return true;
}

function migrateLegacyPools(s) {
  // 1) 主模型 → reviewModels[] 里 id='main-model' 的一条（字段名原样搬，组合兼容靠 id 不变）
  if (s.apiKey || s.model || s.baseUrl) {
    if (!s.reviewModels.some(m => m && String(m.id || '') === DEFAULT_MODEL_ID)) {
      s.reviewModels.unshift({
        id: DEFAULT_MODEL_ID,
        name: s.model || '模型',
        provider: s.provider || 'custom',
        model: s.model || '',
        baseUrl: s.baseUrl || '',
        apiKey: s.apiKey || '',
        timeoutMs: Number(s.llmTimeoutMs) || 0,
        enabled: true
      });
    }
    if (!s.defaultModelId) s.defaultModelId = DEFAULT_MODEL_ID;
  }

  // 2) 主 Agent → reviewAgents[] 里 id='main-agent' 的一条（那 8 个顶层字段本身就是一条 agent 配置）
  if (s.agentName || s.agentBridgeUrl || s.agentEnv || s.agentToken) {
    if (!s.reviewAgents.some(a => a && String(a.id || '') === DEFAULT_AGENT_ID)) {
      s.reviewAgents.unshift({
        id: DEFAULT_AGENT_ID,
        name: (s.agentName && s.agentName !== 'auto') ? s.agentName : '本地 Agent',
        agent: s.agentName || 'auto',
        preset: s.agentPreset || '',
        model: s.agentModel || '',
        env: s.agentEnv || '',
        token: s.agentToken || '',
        bridgeUrl: s.agentBridgeUrl || '',
        timeoutMs: Number(s.agentTimeoutMs) || 0,
        enabled: s.agentEnabled !== false
      });
    }
    if (s.agentEnabled) s.defaultAgentId = s.defaultAgentId || DEFAULT_AGENT_ID;
  }

  // 3) 「全局默认过滤」必须清空：保留 = 隐形地少做事（静默漏检查几个目录），用户永远发现不了。
  //    口径改为「本次比对」（生成确认窗按仓库记忆），所以这里连读侧一起废掉。
  s.genSkipDirs = '';
  s.genSkipNonCode = false;

  // 4) 并发度：只落默认值，读侧用 clampConcurrency 兜底（用户没设过也能直接用）
  if (!s.concurrency || typeof s.concurrency !== 'object') s.concurrency = Object.assign({}, DEFAULT_CONCURRENCY);

  // v2.27 说明：`incremental`（增量判定配置）**不放在迁移函数里**。
  // 迁移函数的职责是「把老结构升级成新结构并落盘」，返回值 true 会触发 saveSettings。
  // 把运行时默认值塞进来会让「用户什么都没配」也变成一次迁移写盘 ——
  // 实测后果：ui_busy_guard 的忙碌拦截判定跟着变了（19/19 → 15/19），
  // 而且污染了本不该被改写的用户设置文件。
  // 正确位置：读侧兜底（见 settingsForRuntime / 判定侧的 repoKey 合并），
  // 「没配」= 走代码默认，「配了」= 以用户为准，全程不写盘。
}

// v2.15.28：运行日志注入点（server.js 装配时 setRunLog）；没装就静默不记，测试不受影响
let runlog = null;
function setRunLog(rl) { runlog = rl; }

// v2.20（T06）：全局并发闸门（engine/gate.js 的实例，server.js 装配时注入）。
// 与 setRunLog 同构的模块级注入：createLlm 是每实例的，闸门是全进程的，注入点必须在这一层。
// 没装（单测 / 老部署）时 llmChatRaw 直接跑，行为与装之前逐字一致。
let gate = null;
function setLlmGate(g) { gate = g; }

function createLlm(dataDir) {
  let settingsFile = path.join(dataDir, 'settings.json');

  // v2.5：站点工作目录热切换 —— 重算设置文件路径（dataDir 由调用方保证已存在）
  function setRoot(newDataDir) {
    settingsFile = path.join(newDataDir, 'settings.json');
  }

  // 全新安装（还没有 settings.json）时的初值：与旧版回的兜底对象同形，另加 v2.19 的三个新字段
  function defaultSettings() {
    return {
      provider: 'glm', baseUrl: '', apiKey: '', model: '',
      reviewModels: [], reviewAgents: [],               // reviewAgents 是 v2.2 的多 agent 并行评审
      schemaVersion: SCHEMA_VERSION,
      defaultModelId: '', defaultAgentId: '',
      concurrency: Object.assign({}, DEFAULT_CONCURRENCY)
    };
  }

  function loadSettings() {
    let s = null;
    try {
      s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    } catch (e) {
      // silent-ok: 首次启动没有 settings.json（或文件坏了）→ 用空配置继续，不能因为读不到设置就起不来
      s = null;
    }
    if (!s || typeof s !== 'object' || Array.isArray(s)) return defaultSettings();

    // v2.19（T01）：幂等迁移。只在真有老结构时写盘一次；写失败不影响本次运行（下次启动会再试）。
    const migrated = migrateSettings(s);
    if (migrated) {
      try { saveSettings(s); }
      catch (e) { /* silent-ok: 迁移落盘失败不影响本次读写，下次启动会重跑（幂等，不会种出重复条目） */ }
    }
    // 派生值只存在于内存（文件里的顶层字段保持「保留不删」的原样）：
    // 读了 agent* / 顶层模型字段的旧调用点因此零改动，并且读到的是**当前生效值**而不是迁移快照。
    applyDerivedSettings(s);
    // v2.27（增量影响判定规范 6.3）：`incremental` 的兜底形状只在**读侧**给，不写盘。
    // 「没配」= 空壳（{global:{},repos:{}}）→ 判定侧逐字段回落代码默认；
    // 「配了」= 原样返回，以用户为准。绝不因为读一次设置就改写用户的配置文件。
    if (!s.incremental || typeof s.incremental !== 'object' || Array.isArray(s.incremental)) {
      s.incremental = { global: {}, repos: {} };
    } else {
      if (!s.incremental.global || typeof s.incremental.global !== 'object') s.incremental.global = {};
      if (!s.incremental.repos || typeof s.incremental.repos !== 'object' || Array.isArray(s.incremental.repos)) {
        s.incremental.repos = {};
      }
    }
    return s;
  }
  function saveSettings(s) {
    if (!Array.isArray(s.reviewModels)) s.reviewModels = [];
    if (!Array.isArray(s.reviewAgents)) s.reviewAgents = [];
    // v2.17：改成原子写（tmp + rename）。设置文件现在不只被这一个接口写（「按项目默认」的
    // 工具清单也落在同一目录），非原子写一旦在写入中途被打断，会把整份配置留成半截 JSON ——
    // 那等于把用户的密钥与模型清单一起丢掉。
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    const tmp = settingsFile + '.' + randomUUID() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2), s.ratingMail?.pass ? { encoding: 'utf8', mode: 0o600 } : 'utf8');
    fs.renameSync(tmp, settingsFile);
  }

  // 解析一条模型配置 → {endpoint, model, apiKey}
  // v2.19：池子里每条都是「独立完整配置」，包括迁移种进来的 main-model，
  // 所以这里不再分主副 —— 唯一区别是报错文案（老设置文件里可能只有顶层字段，那种情况在迁移时已经补成条目了）。
  function resolveReviewModel(m) {
    const preset = PROVIDERS[m.provider] || PROVIDERS.custom;
    const baseUrl = (m.baseUrl || preset.baseUrl || '').replace(/\/+$/, '');
    const model = m.model || preset.model;
    if (!baseUrl) throw new Error(`模型「${m.name || m.provider}」缺 Base URL`);
    if (!m.apiKey || /\*{3,}/.test(m.apiKey)) throw new Error(`模型「${m.name || m.provider}」缺 API Key`);
    return { endpoint: baseUrl + '/chat/completions', model, apiKey: m.apiKey };
  }

  // v2.19（T01）：把「默认模型」解析成直连配置。
  //   按 settings.defaultModelId 精确找；**指针有值但目标不可用 = 失效**（P2：绝不换一个顶上）。
  //   返回值在老的 {endpoint, model, apiKey} 之上多带 provider / timeoutMs / entry，
  //   供 modelToolEntries / reviewModelsInUse 组装工具条目（不改变任何老调用点的取用方式）。
  function pickDefaultModel(settings) {
    const s = settings || loadSettings();
    const hit = defaultModelEntry(s);
    if (!hit) {
      // 文案要能分辨两种「没有模型」：一条都没配 vs 配好的那条被停用/删了（后者的修法完全不同）
      const anyModel = (Array.isArray(s.reviewModels) ? s.reviewModels : []).length > 0;
      throw new Error(anyModel || String(s.defaultModelId || '')
        ? '默认模型已停用或不存在，请到「设置 → 模型与 Agent」启用它，或把别的模型设为默认'
        : '还没有配置模型，去「设置 → 模型与 Agent」里加一个');
    }
    const r = resolveReviewModel(hit);
    return {
      endpoint: r.endpoint, model: r.model, apiKey: r.apiKey,
      provider: hit.provider || 'custom',
      timeoutMs: Number(hit.timeoutMs) > 0 ? Number(hit.timeoutMs) : 0,
      entry: hit
    };
  }

  // 老名字：签名、返回值形状与导出位置全部保留，内部转调 pickDefaultModel
  // （llmChat / journey / explainer / 各测试都在用它，改成别名是零改动迁移的关键）
  function resolveLLM(settings) {
    return pickDefaultModel(settings);
  }

  // 参与评审的模型清单（默认模型在前）。mode='parallel' 时包含池里全部启用项；'single' 只用默认模型。
  // v2.19：池子里已经**包含**默认模型那一条（迁移种进来的 main-model），所以默认项按 id / 身份
  //        跳过，避免同一个模型被算两次钱；指纹去重继续保留给历史设置文件兜底。
  function reviewModelsInUse(mode) {
    const s = loadSettings();
    const out = [];
    const seen = new Set();
    let mainEntry = null;
    try {
      mainEntry = defaultModelEntry(s);
      // P2：默认模型被停用/删除时 defaultModelEntry 返回 null → 这里**什么都不推**。
      // 绝不能拿池里第一条顶上还挂 main-model 的 id —— 那等于静默改绑（报告与实际不符）。
      if (!mainEntry) throw new Error('no-default-model');
      const r = resolveReviewModel(mainEntry);
      seen.add(engineTools.modelFingerprint(mainEntry));
      out.push({
        id: engineTools.MAIN_MODEL_ID, name: r.model, provider: mainEntry.provider,
        endpoint: r.endpoint, model: r.model, apiKey: r.apiKey,
        timeoutMs: Number(mainEntry.timeoutMs) > 0 ? Number(mainEntry.timeoutMs) : 0
      });
    } catch (e) { /* silent-ok: 默认模型未配置时允许只用池里其它模型（不阻断整轮评审） */ }
    if (mode === 'parallel') {
      for (const m of s.reviewModels) {
        if (!m || m.enabled === false) continue;
        if (m === mainEntry) continue;                                   // 默认项已入列
        if (String(m.id || '') === engineTools.MAIN_MODEL_ID) continue;   // 同上（id 兜底）
        const fp = engineTools.modelFingerprint(m);
        if (seen.has(fp)) continue;
        try {
          const r = resolveReviewModel(m);
          seen.add(fp);
          out.push({
            id: m.id || engineTools.modelIdOf(m), name: m.name || r.model, provider: m.provider,
            endpoint: r.endpoint, model: r.model, apiKey: r.apiKey,
            timeoutMs: Number(m.timeoutMs) > 0 ? Number(m.timeoutMs) : 0
          });
        } catch (e) { /* silent-ok: 缺配置的模型跳过（不阻断整个评审） */ }
      }
    }
    return out;
  }

  // v2.17：可勾选的模型工具清单（默认模型 + 池里启用且配置完整的其它模型）。
  // v2.19：默认模型的 id 恒为 main-model（v2.17.0 已发版组合按它引用，不能重算），
  //        并且这份清单里 **不能再出现** 池子里的那一条 —— 否则同一工具会有两个 id。
  function modelToolEntries() {
    const s = loadSettings();
    const out = [];
    const usedIds = new Set([engineTools.MAIN_MODEL_ID]);
    let mainEntry = null;
    try {
      mainEntry = defaultModelEntry(s);
      // P2：默认模型停用/删除 → 解析不到 → **不进 catalog**。
      // 后果是「引用 main-model 的组合」被 validateRefs 判 PRESET_STALE（明确告知），
      // 而不是悄悄换一个模型跑（QA FINDING-1 的根因）。
      if (!mainEntry) throw new Error('no-default-model');
      const r = resolveReviewModel(mainEntry);
      out.push({
        id: engineTools.MAIN_MODEL_ID, kind: 'model', main: true,
        name: r.model, label: engineTools.modelLabelOf({ model: r.model }, true),
        cfg: {
          name: r.model, provider: mainEntry.provider, endpoint: r.endpoint, model: r.model,
          apiKey: r.apiKey, timeoutMs: Number(mainEntry.timeoutMs) > 0 ? Number(mainEntry.timeoutMs) : 0
        }
      });
    } catch (e) { /* silent-ok: 默认模型未配置不该阻断「列出有哪些工具」，勾了它会被判「工具不可用」 */ }
    for (const m of s.reviewModels || []) {
      if (!m || m.enabled === false) continue;
      if (m === mainEntry) continue;                                   // 默认项已作为 main-model 入列
      const id = m.id || engineTools.modelIdOf(m);
      if (usedIds.has(id)) continue;
      let r = null;
      try { r = resolveReviewModel(m); } catch (e) { /* silent-ok: 缺地址/密钥的模型不进候选，勾了会被判「工具不可用」 */ continue; }
      usedIds.add(id);
      out.push({
        id, kind: 'model', main: false,
        name: m.name || r.model, label: engineTools.modelLabelOf(m, false),
        cfg: {
          name: m.name || r.model, provider: m.provider, endpoint: r.endpoint, model: r.model,
          apiKey: r.apiKey, timeoutMs: Number(m.timeoutMs) > 0 ? Number(m.timeoutMs) : 0
        }
      });
    }
    return out;
  }

  // v2.2：参与并行评审的本地 agent 条目（settings.reviewAgents 中启用的项，原样返回）
  // v2.19：与 engine/agent.js 的同名函数保持同一口径 —— main-agent 与「当前默认 Agent」不在这里返回
  //        （它们由 agent.mainRunner() 提供），否则并行检查会把同一个 agent 跑两遍。
  function reviewAgentsInUse() {
    const s = loadSettings();
    const defId = String(s.defaultAgentId || '');
    return (s.reviewAgents || []).filter(a => a && a.enabled !== false && (a.name || a.agent) &&
      String(a.id || '') !== engineTools.MAIN_AGENT_ID &&
      !(defId && String(a.id || '') === defId));
  }

  // v2.17：温度可配（默认 0.3，行为与旧版等价）。
  // 「多生成器择优」的事实核查与后续 RSI 都需要更确定性的输出（temperature=0）。
  async function llmChat(messages, opts) {
    const s = loadSettings();
    const { endpoint, model, apiKey } = resolveLLM(s);
    return llmChatRaw(endpoint, model, apiKey, messages, resolveTimeoutMs(s), opts);
  }

  async function llmChatWith(cfg, messages, opts) {
    // v2.19：逐项超时优先 —— reviewModels[].timeoutMs / reviewAgents[].timeoutMs 各自生效，
    // 没设才回落到全局 settings.llmTimeoutMs（口径：项 > 全局）。
    const n = Number(cfg && cfg.timeoutMs);
    const timeoutMs = Number.isFinite(n) && n > 0 ? n : resolveTimeoutMs(loadSettings());
    return llmChatRaw(cfg.endpoint, cfg.model, cfg.apiKey, messages, timeoutMs, opts);
  }

  // v2.19（T01）：并发度实际生效值（clamp 后）。**本轮只导出、不接线**
  // —— 真正吃它的是 explainer 的三条通道（T06），别在这里提前改行为。
  function resolveConcurrency(settings) {
    return clampConcurrency((settings || loadSettings()).concurrency);
  }

  // v2.26（T4）：任务内并行度的三个数（全局 / 任务内 / 生效值）。
  // 任务入口（explainer/detector 的 runHandler）**只调一次**，全程用这一份 ——
  // 不在循环里重读设置，否则任务跑一半用户改设置会让同一个 job 的并发度中途变化，事后无法复现。
  function resolveIntra(settings) {
    return resolveIntraConcurrency((settings || loadSettings()).concurrency);
  }

  // v2.15.28：模型调用的日志外壳 —— 记端点主机、模型名、prompt/回答长度、耗时、失败原因，
  // 以及（截断后的）原始回答，方便排查「模型到底回了什么」。
  //
  // v2.20（T06）：全局并发闸门放在**日志外壳之内、重试之外**：
  //   · 在外壳之内 → 被闸门拒掉的那次（GATE_BUSY）也会进运行日志，用户排查「为什么这次没调成」有据可依；
  //   · 在重试之外 → 一次逻辑请求（含内部重试 1 次）只占 1 个槽。放进 llmChatInner 会让一次重试
  //     占两个槽 —— gate.llm=1 时重试永远排在自己的第一次尝试后面，自己把自己卡死。
  // 计时：ms 只算「请求本身」（拿到槽位之后），排队时间单独记 gateWaitMs ——
  // 否则压测时看到「某次请求 60 秒」，会以为是端点慢，其实是在排队。
  async function llmChatRaw(endpoint, model, apiKey, messages, timeoutMs, opts) {
    checkJobLease(true);
    const t0 = Date.now();
    let host = endpoint;
    try { host = new URL(endpoint).host; } catch (e) { /* silent-ok: endpoint 不是合法 URL 时原样记录，日志不需要更精确 */ }
    const promptChars = (messages || []).reduce((n, m) => n + String((m && m.content) || '').length, 0);
    let tReq = t0;      // 真正开始请求的时刻（= 拿到闸门槽位之后）
    const call = signal => { tReq = Date.now(); return llmChatInner(endpoint, model, apiKey, messages, timeoutMs, opts, signal); };
    try {
      // 没注入闸门（单测 / 直调 createLlm）时保持原样，行为与装之前逐字一致
      const out = gate ? await gate.run(call) : await call();
      if (runlog) {
        runlog.model({
          ok: true, model, host, promptChars, resChars: String(out || '').length,
          ms: Date.now() - tReq, gateWaitMs: tReq - t0, raw: out
        });
      }
      return out;
    } catch (e) {
      if (runlog) {
        runlog.model({
          ok: false, level: 'warn', model, host, promptChars,
          ms: Date.now() - tReq, gateWaitMs: tReq - t0,
          err: (e && e.message) || String(e),
          // 被闸门拒掉与「端点报错」是两回事，日志里必须分得开
          busy: !!(e && e.code === 'GATE_BUSY')
        });
      }
      throw e;
    }
  }

  async function llmChatInner(endpoint, model, apiKey, messages, timeoutMs, opts, gateSignal) {
    const tm = Number(timeoutMs) > 0 ? Number(timeoutMs) : llmTimeoutMs;
    // 温度默认 0.3（旧行为）；显式传 0 也生效 —— 所以判断用 Number.isFinite，不能用 || 兜底
    const t = Number(opts && opts.temperature);
    const temperature = Number.isFinite(t) ? t : 0.3;
    let lastErr = null;
    // 网络层错误（ECONNRESET/ETIMEDOUT/AbortError 等）重试 1 次；其余错误立即抛出
    for (let attempt = 0; attempt <= 1; attempt++) {
      checkJobLease(true); // 拿到模型槽（包括网络重试）时原世代仍须有效
      const ac = requestController(gateSignal);
      const timer = setTimeout(() => ac.abort(), tm);
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
          body: JSON.stringify({ model, messages, temperature, stream: false }),
          signal: ac.signal
        });
        const text = await res.text().catch(() => '');
        gateSignal?.throwIfAborted();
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
    loadSettings, saveSettings, resolveLLM, pickDefaultModel, resolveReviewModel, llmChat, llmChatWith,
    reviewModelsInUse, reviewAgentsInUse, modelToolEntries, setRoot, PROVIDERS,
    // v2.19（T01）：统一工具池的读侧工具（api 层垫片 / 派生字段 / 并发度）
    defaultModelEntry, defaultAgentEntry, resolveConcurrency, resolveIntra
  };
}

module.exports = {
  createLlm, setRunLog, setLlmTimeoutMs, getLlmTimeoutMs, resolveTimeoutMs, PROVIDERS,
  // v2.20（T06）：全局并发闸门注入点（server.js 装配时 setLlmGate(createGate(...))）
  setLlmGate,
  // v2.19（T01）：纯函数导出（不依赖 dataDir，便于单测直接断言）
  SCHEMA_VERSION, DEFAULT_CONCURRENCY, DEFAULT_INTRA, DEFAULT_MODEL_ID, DEFAULT_AGENT_ID,
  clampInt, clampConcurrency, clampIntra, resolveIntraConcurrency,
  defaultModelEntry, defaultAgentEntry, derivedAgentEnabled,
  applyDerivedSettings, migrateSettings
};
