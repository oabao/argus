// tests/checks/c28-preset.js —— 评审组合（Review Preset）真 REST + payload 级验收
//
// 为什么需要这一份（c30/c32 之外的缺口）：组合的价值在**四条入口共用一条链路**——
//   REST /api/presets（CRUD）→ 触发（/api/generate、/api/findings/generate、/api/estimate）
//   → 展开成 payload → 引擎。单测（app/test/preset_*.js）覆盖了纯逻辑与 trigger 分支，
//   这里补「真 HTTP + 真实例」的那一层：鉴权、权限矩阵、错误体（reason/field/missing）可路由性。
//
// 覆盖（验收点 A~G）：
//   A  CRUD 走真 REST：save → list → delete → 再删 404；重名 400；update 排除自身
//   B  名字 / 组合 ID 两种引用都能解析；不存在 404/400 PRESET_NOT_FOUND
//   C  重名拦截（PRESET_NAME_TAKEN）+ team scope 需 admin（developer 403）
//   D  引用失效 → 400 PRESET_STALE + missing[]（保存时也拦）
//   E  说明侧超 3 个：**不报错**，响应带 warnings[]，估价按前 3 个算
//   F  preset 与 tools 互斥 → 400 PRESET_CONFLICT（不静默忽略）
//   G  payload 级：说明侧 tools.explain=前 3、viaAgent 来自组合；检查侧 arbitrator 三态
//      （组合 true / 组合 false / 无组合 → 读全局）；老 payload 不含 arbitrator 键
//
// 两条硬口径（与 c30/c31/c32 一致）：
//   ① 断言写「用户期望」，不写实现产物；async 断言一律 await R.checkAsync(...)；
//   ② 实例隔离：真 HTTP 部分起独立实例（自由端口 + 临时 dataDir）；payload 部分同进程注入假队列，
//      **都不碰 app/data/**。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const H = require('../lib/harness');
const { ROOT, createRunner, makeRepo } = H;
const APP = path.join(ROOT, 'app');

const { createPresetStore } = require(path.join(APP, 'src/storage/presetStore'));
const { createTriggerService } = require(path.join(APP, 'src/trigger/trigger'));

const R = createRunner('评审组合（REST + payload + 引用失效 + 互斥）');
const sleep = ms => new Promise(r => setTimeout(r, ms));

let inst = null;
let PORT = 0;
const call = (cookie, method, p, body) => H.httpJsonAs(PORT, method, p, body, cookie);
const j = (r) => (r && r.json) || {};

// ---------------------------------------------------------------- payload 级
/** 同进程装配：假队列（只收 payload）+ 真 presetStore（隔离 dataDir） */
function buildInProcess() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c28-inproc-'));
  const jobs = [];
  const saved = new Map();
  const CATALOG = [
    { id: 'main-model', kind: 'model', label: '主模型', cfg: { name: '主模型', model: 'glm-4.6', provider: 'custom', apiKey: 'k' } },
    { id: 'm_11112222', kind: 'model', label: 'deepseek-v3', cfg: { name: 'deepseek-v3', model: 'deepseek-chat', provider: 'custom', apiKey: 'k' } },
    { id: 'm_33334444', kind: 'model', label: 'glm-4.6', cfg: { name: 'glm-4.6', model: 'glm-4.6', provider: 'custom', apiKey: 'k' } },
    { id: 'main-agent', kind: 'agent', label: '主 agent', cfg: { name: '主 agent' } }
  ];
  const memMeta = () => {
    const m = new Map();
    return {
      async put(c, o) { m.set(c + '|' + o.id, JSON.parse(JSON.stringify(o))); return o; },
      async get(c, id) { const v = m.get(c + '|' + id); return v ? JSON.parse(JSON.stringify(v)) : null; },
      async delete(c, id) { m.delete(c + '|' + id); },
      async list(c) { const out = []; for (const [k, v] of m) if (k.startsWith(c + '|')) out.push(JSON.parse(JSON.stringify(v))); return out; }
    };
  };
  const presets = createPresetStore({ meta: memMeta(), toolCatalog: () => CATALOG });
  const trigger = createTriggerService({
    artifacts: {
      storeKey: (repo, base, target) => require('crypto').createHash('sha256').update(`${repo}|${base}|${target}`).digest('hex').slice(0, 16),
      loadReview: async (k) => (saved.has(k) ? JSON.parse(JSON.stringify(saved.get(k))) : null),
      saveReview: async (k, s) => { saved.set(k, JSON.parse(JSON.stringify(s))); },
      loadKb: async () => ({ docs: [], sources: [] }),
      saveVersion: async () => {}, listVersions: async () => [], deleteVersion: async () => {}
    },
    queue: {
      on: () => {}, listByKey: async () => [],
      enqueue: (type, payload, label) => { const job = { id: 'job-' + (jobs.length + 1), type, payload, label }; jobs.push(job); return job; }
    },
    llm: {
      loadSettings: () => ({ arbitratorEnabled: true }),
      modelToolEntries: () => CATALOG.filter(e => e.kind !== 'agent'),
      agentToolEntries: () => CATALOG.filter(e => e.kind === 'agent'),
      reviewModelsInUse: () => [{ id: 'main-model', name: '主模型', model: 'glm-4.6' }],
      resolveLLM: () => ({ model: 'fake' }), llmChat: async () => '{}'
    },
    agent: {
      agentToolEntries: () => CATALOG.filter(e => e.kind === 'agent'),
      reviewAgentsInUse: () => [], mainRunner: () => null
    },
    kb: { buildBlock: async () => ({ block: '', used: 0 }), retrieve: async () => [] },
    config: {}, auth: null, gitlab: null, meta: memMeta(),
    site: { get: () => null, getDataDir: () => dataDir },
    presets
  });
  return { trigger, presets, jobs, saved, dataDir };
}

(async () => {
  R.begin();
  try {
    // =====================================================================
    // 准备：隔离实例（自由端口 + 临时 dataDir）+ 一个可评审的本地仓库
    // =====================================================================
    inst = await H.startInstance({});
    PORT = inst.port;
    const repo = makeRepo({ 'lib/a.js': 'export const a = 1;\n', 'lib/b.js': 'export const b = 1;\n' },
      { change: { files: { 'lib/a.js': 'export const a = 2;\n' } } });
    console.log('  · 实例端口：' + PORT + '（仓库：' + repo.dir + '）');

    const anon = await call('', 'GET', '/api/presets');
    await R.checkAsync('A0 未登录访问 /api/presets → 401（组合是账号级资产，不是公开数据）',
      anon.status === 401, anon.status + ' ' + String(anon.text).slice(0, 120));

    const ownerCookie = await H.login(PORT, 'argus_qa', 'qa-pass-123456');
    await R.checkAsync('A0 所有者登录成功（后续断言都带会话）', !!ownerCookie);
    const asOwner = (method, p, body) => call(ownerCookie, method, p, body);

    // 配两个可用模型（custom + baseUrl + apiKey 才算「可用」；本用例不真的调模型）
    const set1 = await asOwner('POST', '/api/settings', {
      provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k-main', model: 'stub-main',
      reviewModels: [
        { name: 'alpha', provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k-a', model: 'sa', enabled: true },
        { name: 'beta', provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k-b', model: 'sb', enabled: true }
      ],
      reviewAgents: [], agentEnabled: false
    });
    await R.checkAsync('A0 能保存「模型池」设置（两个副模型）', set1.status === 200, set1.status + ' ' + String(set1.text).slice(0, 160));
    const st = j(await asOwner('GET', '/api/settings'));
    const models = (st.reviewModels || []).map(m => m.id).filter(Boolean);
    await R.checkAsync('A0 后端给副模型分配了稳定 id（m_xxxxxxxx）',
      models.length === 2 && models.every(id => /^m_[0-9a-f]{8}$/.test(id)), JSON.stringify(st.reviewModels));

    // =====================================================================
    // A. CRUD 走真 REST
    // =====================================================================
    const mk = async (body) => j(await asOwner('POST', '/api/presets/save', body));
    const pStrict = await mk({ name: '严格评审', scope: 'personal', models: ['main-model', models[0]], agents: [], viaAgent: false, arbitrator: true });
    await R.checkAsync('A1 保存组合 → 200 + 回 DTO（含 mode / canEdit / issues）',
      !!pStrict.preset && /^ps_[0-9a-f]{8}$/.test(pStrict.preset.id) &&
      pStrict.preset.mode === 'single' && pStrict.preset.canEdit === true && Array.isArray(pStrict.preset.issues),
      JSON.stringify(pStrict).slice(0, 200));

    const list1 = j(await asOwner('GET', '/api/presets'));
    await R.checkAsync('A2 列表里能看到刚存的组合（且只有自己的）',
      (list1.presets || []).some(p => p.id === pStrict.preset.id), JSON.stringify((list1.presets || []).map(p => p.name)));

    const dup = await asOwner('POST', '/api/presets/save', { name: '严格评审', scope: 'personal', models: ['main-model'] });
    await R.checkAsync('A3 同名再存 → 400 PRESET_NAME_TAKEN + field=name（前端据此高亮名称框）',
      dup.status === 400 && j(dup).reason === 'PRESET_NAME_TAKEN' && j(dup).field === 'name',
      dup.status + ' ' + JSON.stringify(j(dup)).slice(0, 160));

    const ren = await asOwner('POST', '/api/presets/save', {
      id: pStrict.preset.id, name: '严格评审', scope: 'personal', models: ['main-model', models[0]], agents: [], arbitrator: true
    });
    await R.checkAsync('A3b update 时排除自身：改成同样的名字不报重名（200）',
      ren.status === 200 && j(ren).preset && j(ren).preset.name === '严格评审', ren.status + ' ' + String(ren.text).slice(0, 140));

    const pTmp = await mk({ name: '临时组合', scope: 'personal', models: ['main-model'] });
    const del1 = await asOwner('POST', '/api/presets/delete', { id: pTmp.preset.id });
    const del2 = await asOwner('POST', '/api/presets/delete', { id: pTmp.preset.id });
    await R.checkAsync('A4 删除 → 200；再删同一个 → 404 PRESET_NOT_FOUND（幂等但有明确错）',
      del1.status === 200 && j(del1).ok === true && del2.status === 404 && j(del2).reason === 'PRESET_NOT_FOUND',
      del1.status + '/' + del2.status);

    // =====================================================================
    // B. 名字 / ID 两种引用
    // =====================================================================
    const estByName = await asOwner('POST', '/api/estimate', { repo: repo.dir, base: 'main', target: 'feature', kind: 'explain', preset: '严格评审' });
    const estById = await asOwner('POST', '/api/estimate', { repo: repo.dir, base: 'main', target: 'feature', kind: 'explain', preset: pStrict.preset.id });
    await R.checkAsync('B1 按名字与按 ID 引用得到同一份估价（两条路都通）',
      estByName.status === 200 && estById.status === 200 &&
      j(estByName).estCost === j(estById).estCost, estByName.status + '/' + estById.status);

    const miss = await asOwner('POST', '/api/estimate', { repo: repo.dir, base: 'main', target: 'feature', kind: 'explain', preset: '不存在的组合' });
    const missId = await asOwner('POST', '/api/estimate', { repo: repo.dir, base: 'main', target: 'feature', kind: 'explain', preset: 'ps_deadbeef' });
    await R.checkAsync('B2 名字不存在 / ID 不存在 → 400 PRESET_NOT_FOUND（不泄漏存在性）',
      miss.status === 400 && j(miss).reason === 'PRESET_NOT_FOUND' &&
      missId.status === 400 && j(missId).reason === 'PRESET_NOT_FOUND',
      miss.status + ' ' + JSON.stringify(j(miss)).slice(0, 120));

    // =====================================================================
    // C. 权限：team scope 需 admin；跨用户 personal 看不到
    // =====================================================================
    const mkUser = await asOwner('POST', '/api/users/create', { username: 'c28_dev', password: 'dev-pass-123456', role: 'developer' });
    await R.checkAsync('C1 前置：所有者能建 developer 账号', mkUser.status === 200, mkUser.status + ' ' + String(mkUser.text).slice(0, 120));
    const devCookie = await H.login(PORT, 'c28_dev', 'dev-pass-123456');
    await R.checkAsync('C2 前置：developer 能登录', !!devCookie);
    const asDev = (method, p, body) => call(devCookie, method, p, body);

    const devTeam = await asDev('POST', '/api/presets/save', { name: 'dev 想建团队组合', scope: 'team', models: ['main-model'] });
    await R.checkAsync('C3 developer 建 team 组合 → 403 PRESET_FORBIDDEN（跨人可见的公共配置只有 admin+ 能改）',
      devTeam.status === 403 && j(devTeam).reason === 'PRESET_FORBIDDEN', devTeam.status + ' ' + JSON.stringify(j(devTeam)).slice(0, 140));

    const ownerTeam = await asOwner('POST', '/api/presets/save', { name: '团队标准组合', scope: 'team', models: ['main-model'] });
    await R.checkAsync('C4 所有者建 team 组合 → 200', ownerTeam.status === 200 && j(ownerTeam).preset.scope === 'team',
      ownerTeam.status + ' ' + String(ownerTeam.text).slice(0, 140));

    const devEditTeam = await asDev('POST', '/api/presets/save', { id: j(ownerTeam).preset.id, name: '团队标准组合', scope: 'team', models: ['main-model'] });
    await R.checkAsync('C5 developer 改 team 组合 → 403（能看不能改）',
      devEditTeam.status === 403 && j(devEditTeam).reason === 'PRESET_FORBIDDEN', devEditTeam.status + '');

    const devList = j(await asDev('GET', '/api/presets'));
    await R.checkAsync('C6 developer 的列表：team 组合可见、别人的 personal 不可见',
      (devList.presets || []).some(p => p.id === j(ownerTeam).preset.id) &&
      !(devList.presets || []).some(p => p.id === pStrict.preset.id),
      JSON.stringify((devList.presets || []).map(p => [p.name, p.scope])));

    const devPeek = await asDev('POST', '/api/estimate', { repo: repo.dir, base: 'main', target: 'feature', kind: 'explain', preset: pStrict.preset.id });
    await R.checkAsync('C7 猜别人的 personal 组合 ID → 按「不存在」处理（不泄漏存在性）',
      devPeek.status === 400 && j(devPeek).reason === 'PRESET_NOT_FOUND', devPeek.status + ' ' + JSON.stringify(j(devPeek)).slice(0, 120));

    // =====================================================================
    // D. 引用失效 → 硬失败（保存时 + 触发时都拦）
    // =====================================================================
    const stale = await asOwner('POST', '/api/presets/save', { name: '引用了好模型', scope: 'personal', models: ['main-model', models[1]] });
    await R.checkAsync('D1 前置：引用两个模型的组合能存下', stale.status === 200, stale.status + ' ' + String(stale.text).slice(0, 140));
    const disable = await asOwner('POST', '/api/settings', {
      provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k-main', model: 'stub-main',
      reviewModels: [
        { id: models[0], name: 'alpha', provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k-a', model: 'sa', enabled: true },
        { id: models[1], name: 'beta', provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k-b', model: 'sb', enabled: false }
      ]
    });
    await R.checkAsync('D2 前置：把被引用的副模型停用（制造引用失效）', disable.status === 200, disable.status + '');
    const staleUse = await asOwner('POST', '/api/estimate', { repo: repo.dir, base: 'main', target: 'feature', kind: 'explain', preset: j(stale).preset.id });
    await R.checkAsync('D3 触发（估价）时引用失效 → 400 PRESET_STALE + missing[] 指名哪个工具',
      staleUse.status === 400 && j(staleUse).reason === 'PRESET_STALE' &&
      Array.isArray(j(staleUse).missing) && j(staleUse).missing.some(m => m.id === models[1]),
      staleUse.status + ' ' + JSON.stringify(j(staleUse)).slice(0, 200));
    const staleSave = await asOwner('POST', '/api/presets/save', { name: '存的时候就坏', scope: 'personal', models: ['main-model', models[1]] });
    await R.checkAsync('D4 保存时引用失效 → 直接 400 PRESET_STALE（不让人存下「出生就坏」的组合）',
      staleSave.status === 400 && j(staleSave).reason === 'PRESET_STALE', staleSave.status + ' ' + JSON.stringify(j(staleSave)).slice(0, 160));
    // 恢复启用，后面的用例要用
    await asOwner('POST', '/api/settings', {
      provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k-main', model: 'stub-main',
      reviewModels: [
        { id: models[0], name: 'alpha', provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k-a', model: 'sa', enabled: true },
        { id: models[1], name: 'beta', provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k-b', model: 'sb', enabled: true }
      ]
    });

    // =====================================================================
    // E. 说明侧超 3 个：不报错，但必须警示（warnings + 估价按前 3 算）
    // =====================================================================
    const agentOn = await asOwner('POST', '/api/settings', {
      provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k-main', model: 'stub-main',
      reviewModels: [
        { id: models[0], name: 'alpha', provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k-a', model: 'sa', enabled: true },
        { id: models[1], name: 'beta', provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k-b', model: 'sb', enabled: true }
      ],
      agentEnabled: true, agentBridgeUrl: 'http://agent.invalid:1', agentName: 'auto'
    });
    await R.checkAsync('E0 前置：开启本地 Agent（才能造出 4 个工具的组​合）', agentOn.status === 200, agentOn.status + '');
    const pFour = await mk({ name: '四个工具', scope: 'personal', models: ['main-model', models[0], models[1]], agents: ['main-agent'], viaAgent: true });
    await R.checkAsync('E1 前置：4 个工具的组合能保存（保存按检查侧上限 6 校验）',
      pFour.status === 200 || (pFour.preset && pFour.preset.id), JSON.stringify(pFour).slice(0, 200));
    const fourId = pFour.preset && pFour.preset.id;

    const estFour = await asOwner('POST', '/api/estimate', { repo: repo.dir, base: 'main', target: 'feature', kind: 'explain', preset: fourId });
    await R.checkAsync('E2 说明侧估价：按前 3 个生成器算（generatorCount=3，不是 4）',
      estFour.status === 200 && j(estFour).generatorCount === 3, estFour.status + ' ' + JSON.stringify(j(estFour)).slice(0, 200));
    await R.checkAsync('E3 说明侧估价同时回 warnings（确认窗在算价阶段就能看到「只用前 3 个」）',
      Array.isArray(j(estFour).warnings) && j(estFour).warnings.length === 1 && /只用前 3 个/.test(j(estFour).warnings[0]),
      JSON.stringify(j(estFour).warnings));

    const genFour = await asOwner('POST', '/api/generate', {
      repo: repo.dir, base: 'main', target: 'feature', confirmCost: true, preset: fourId, intent: 'c28 超限验证'
    });
    await R.checkAsync('E4 超 3 个**不报错**：/api/generate 正常入队（200 + jobId）',
      genFour.status === 200 && !!j(genFour).jobId, genFour.status + ' ' + String(genFour.text).slice(0, 200));
    await R.checkAsync('E5 响应带 warnings[] 说清「只用前 3 个、检查不受影响」',
      Array.isArray(j(genFour).warnings) && j(genFour).warnings.length === 1 &&
      /说明/.test(j(genFour).warnings[0]) && /检查不受影响/.test(j(genFour).warnings[0]),
      JSON.stringify(j(genFour).warnings));
    await R.checkAsync('E6 响应回显 preset(dto 身份)：{id,name,scope}（历史页据此显示组合名）',
      !!j(genFour).preset && j(genFour).preset.id === fourId && j(genFour).preset.name === '四个工具' &&
      j(genFour).preset.scope === 'personal', JSON.stringify(j(genFour).preset));

    // 说明侧被截断的审计记录落在 runConfig（历史可查，不用于复现）
    await sleep(50);
    const hist = await asOwner('GET', '/api/external/history?repo=' + encodeURIComponent(repo.dir) + '&base=main&target=feature');
    const rc = (j(hist).latest && j(hist).latest.runConfig) || {};
    await R.checkAsync('E7 runConfig 记了 preset{id,name,scope} + presetTruncated{total,used}',
      !!rc.preset && rc.preset.id === fourId && !!rc.presetTruncated &&
      rc.presetTruncated.total === 4 && rc.presetTruncated.used === 3,
      JSON.stringify({ preset: rc.preset, truncated: rc.presetTruncated }));

    // =====================================================================
    // F. preset 与 tools 互斥（硬失败，不静默忽略）
    // =====================================================================
    const conflict = await asOwner('POST', '/api/generate', {
      repo: repo.dir, base: 'main', target: 'feature', confirmCost: true, preset: fourId, tools: { explain: ['main-model'] }
    });
    await R.checkAsync('F1 同时传 preset 与 tools → 400 PRESET_CONFLICT（调用方必须看见自己的参数没生效）',
      conflict.status === 400 && j(conflict).reason === 'PRESET_CONFLICT', conflict.status + ' ' + JSON.stringify(j(conflict)).slice(0, 160));
    const conflict2 = await asOwner('POST', '/api/findings/generate', {
      repo: repo.dir, base: 'main', target: 'feature', confirmCost: true, preset: fourId, mode: 'single'
    });
    await R.checkAsync('F2 同时传 preset 与 mode → 400 PRESET_CONFLICT', conflict2.status === 400 && j(conflict2).reason === 'PRESET_CONFLICT',
      conflict2.status + ' ' + JSON.stringify(j(conflict2)).slice(0, 160));

    // =====================================================================
    // G. 老路径（不传 preset）逐字不变
    // =====================================================================
    // 用一份独立仓库：同一份评审上还有 E4 的任务在跑时，服务端会回 activeJob（那是另一条契约，
    // 不该混进「老路径不变」的断言里）
    const repoLegacy = makeRepo({ 'lib/legacy.js': 'export const l = 1;\n' },
      { change: { files: { 'lib/legacy.js': 'export const l = 2;\n' } } });
    const legacy = await asOwner('POST', '/api/generate', {
      repo: repoLegacy.dir, base: 'main', target: 'feature', confirmCost: true, viaAgent: false, tools: { explain: ['main-model'] }
    });
    await R.checkAsync('G1 不传 preset 的老客户端照常工作（200 + jobId，无 warnings/preset 字段）',
      legacy.status === 200 && !!j(legacy).jobId && j(legacy).warnings === undefined && j(legacy).preset === undefined,
      legacy.status + ' ' + JSON.stringify(j(legacy)).slice(0, 200));
    await sleep(50);
    const hist2 = await asOwner('GET', '/api/external/history?repo=' + encodeURIComponent(repoLegacy.dir) + '&base=main&target=feature');
    const rc2 = (j(hist2).latest && j(hist2).latest.runConfig) || {};
    await R.checkAsync('G2 老路径的 runConfig 里没有 preset / presetTruncated 键（历史形状不变）',
      rc2.preset === undefined && rc2.presetTruncated === undefined, JSON.stringify({ preset: rc2.preset }));

    // ---------------------------------------------------------------------
    // payload 级（同一份代码，注入假队列后直接看入队 payload）
    // ---------------------------------------------------------------------
    const inproc = buildInProcess();
    const iRepo = makeRepo({ 'x.js': 'export const x = 1;\n' }, { change: { files: { 'x.js': 'export const x = 2;\n' } } });
    const p5 = Object.assign({}, {
      name: '四工具', scope: 'personal', owner: 'local',
      models: ['m_33334444', 'main-model', 'm_11112222'], agents: ['main-agent'], viaAgent: true, arbitrator: true
    });
    const rec5 = await inproc.presets.save(p5);

    const rExp = await inproc.trigger.triggerExplain({ repo: iRepo.dir, base: 'main', target: 'feature', preset: '四工具' }, { user: { username: 'local', role: 'owner', id: 'local' } });
    const expPayload = inproc.jobs.find(x => x.type === 'generate');
    await R.checkAsync('G3 payload：说明侧 tools.explain = 组合的前 3 个（models 在前、agents 在后截断）',
      rExp.ok === true && !!expPayload &&
      JSON.stringify(expPayload.payload.tools.explain) === JSON.stringify(['m_33334444', 'main-model', 'm_11112222']) &&
      expPayload.payload.tools.explain.length === 3,
      JSON.stringify(expPayload && expPayload.payload.tools));
    await R.checkAsync('G4 payload：说明侧 viaAgent 来自组合（不是请求参数），且**不含** arbitrator 键',
      !!expPayload && expPayload.payload.viaAgent === true && expPayload.payload.arbitrator === undefined,
      JSON.stringify({ viaAgent: expPayload && expPayload.payload.viaAgent, arb: expPayload && expPayload.payload.arbitrator }));

    const rFnd = await inproc.trigger.triggerFindings({ repo: iRepo.dir, base: 'main', target: 'feature', preset: '四工具' }, { user: { username: 'local', role: 'owner', id: 'local' } });
    const fndPayload = inproc.jobs.find(x => x.type === 'findings');
    await R.checkAsync('G5 payload：检查侧用全量 4 个工具（不截断），mode 由组合推导（并行），arbitrator=组合的 true',
      rFnd.ok === true && !!fndPayload &&
      fndPayload.payload.tools.check.length === 4 && fndPayload.payload.mode === 'parallel' && fndPayload.payload.arbitrator === true,
      JSON.stringify({ tools: fndPayload && fndPayload.payload.tools, mode: fndPayload && fndPayload.payload.mode, arb: fndPayload && fndPayload.payload.arbitrator }));

    // 组合明确关掉仲裁 → 即使全局 settings.arbitratorEnabled=true 也必须关
    await inproc.presets.save(Object.assign({}, rec5, { id: '', name: '不仲裁', arbitrator: false }));
    const rOff = await inproc.trigger.triggerFindings({ repo: iRepo.dir, base: 'main', target: 'feature', preset: '不仲裁' }, { user: { username: 'local', role: 'owner', id: 'local' } });
    const offPayload = inproc.jobs.filter(x => x.type === 'findings').pop();
    await R.checkAsync('G6 组合明确关掉仲裁 → payload.arbitrator=false（能压过全局 settings.arbitratorEnabled=true）',
      rOff.ok === true && !!offPayload && offPayload.payload.arbitrator === false,
      JSON.stringify({ arb: offPayload && offPayload.payload.arbitrator }));

    // 老路径：payload 里不出现 arbitrator（引擎继续读全局）
    const rLegacy = await inproc.trigger.triggerFindings({ repo: iRepo.dir, base: 'main', target: 'feature', mode: 'single' }, { user: { username: 'local', role: 'owner', id: 'local' } });
    const legacyPayload = inproc.jobs.filter(x => x.type === 'findings').pop();
    await R.checkAsync('G7 老路径 payload：没有 arbitrator 键（继续读全局设置，行为不变）、tools 为 null',
      rLegacy.ok === true && !!legacyPayload &&
      legacyPayload.payload.arbitrator === undefined && legacyPayload.payload.tools === null,
      JSON.stringify({ arb: legacyPayload && legacyPayload.payload.arbitrator, tools: legacyPayload && legacyPayload.payload.tools }));

    try { fs.rmSync(inproc.dataDir, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
    repo.rm();
    repoLegacy.rm();
  } catch (e) {
    R.check('用例执行未抛异常', false, String((e && e.message) || e).split('\n')[0]);
    console.error(e && e.stack || e);
  } finally {
    try { if (inst) inst.stop(); } catch (e) { /* 忽略 */ }
    process.exit(R.done() ? 1 : 0);
  }
})();
