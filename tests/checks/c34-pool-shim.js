// tests/checks/c34-pool-shim.js —— 设置重构 T01：/api/settings 的老客户端垫片
//
// 落点变了（顶层单例 → 池子里 id 固定的那一条），接口形状必须不变。这里钉住垫片的每一条承诺：
//   SHIM-01 顶层 provider/model/apiKey 提交 → 写进池里 main-model，**不写顶层**（顶层只是迁移快照）
//   SHIM-02 顶层 agent* 提交 → 写进池里 main-agent；agentEnabled 由 defaultAgentId 派生
//   SHIM-03 数组提交不会冲掉两条单例（老客户端不提交 main-model / main-agent）
//   SHIM-04 genSkipDirs / genSkipNonCode 不再接受（口径改为「本次比对」）
//   SHIM-05 concurrency 非法值静默夹取，GET 回显实际生效值
//   SHIM-06 掩码 Key 原样回传不会把 *** 存进设置（主模型与 agent token 同一机制）
'use strict';
const fs = require('fs');
const path = require('path');
const { createRunner, startInstance, httpJsonAs, login } = require('../lib/harness');

const R = createRunner('c34 设置垫片（T01 统一工具池）');
R.begin();
const { SCHEMA_VERSION } = require('../../app/src/engine/llm');
const PWD = 'qa-pass-123456';

function readDiskSettings(inst) {
  return JSON.parse(fs.readFileSync(path.join(inst.dir, 'data', 'settings.json'), 'utf8'));
}

(async () => {
  let inst = null;
  try {
    inst = await startInstance({ register: false });
    await inst.api('POST', '/api/auth/register', { username: 'shim_owner', password: PWD, displayName: '垫片' });
    const ck = await login(inst.port, 'shim_owner', PWD);
    R.checkAsync('SHIM-00 准备：owner 拿到会话', !!ck, String(ck).slice(0, 20));

    // ---------- SHIM-01：顶层模型字段 → 池里 main-model ----------
    const post1 = await httpJsonAs(inst.port, 'POST', '/api/settings', {
      provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'sk-shim-AAAA', model: 'shim-model-1',
      llmTimeoutMs: 30000
    }, ck);
    R.checkAsync('SHIM-01 顶层模型字段提交成功', post1.status === 200 && (post1.json || {}).ok, post1.status + ' ' + JSON.stringify(post1.json || {}).slice(0, 120));
    const disk1 = readDiskSettings(inst);
    const main1 = (disk1.reviewModels || []).find(m => m && m.id === 'main-model');
    R.checkAsync('SHIM-01 提交值写进了池里 id=main-model 那一条', !!main1 &&
      main1.model === 'shim-model-1' && main1.baseUrl === 'http://127.0.0.1:9/v1' &&
      main1.apiKey === 'sk-shim-AAAA' && main1.provider === 'custom',
      JSON.stringify(main1 || {}).slice(0, 200));
    R.checkAsync('SHIM-01 逐项超时落在条目上（timeoutMs 从 llmTimeoutMs 继承）', !!main1 && main1.timeoutMs === 30000, String(main1 && main1.timeoutMs));
    R.checkAsync('SHIM-01 默认模型指针指向 main-model', disk1.defaultModelId === 'main-model', String(disk1.defaultModelId));
    R.checkAsync('SHIM-01 迁移标记 已写入当前迁移版本（幂等快路径）', disk1.schemaVersion === SCHEMA_VERSION, String(disk1.schemaVersion));

    // 改一次模型 → 顶层快照不跟着改（顶层从此「保留但停止读取」，回滚安全）
    const post2 = await httpJsonAs(inst.port, 'POST', '/api/settings', { model: 'shim-model-2', baseUrl: 'http://127.0.0.1:9/v2' }, ck);
    const disk2 = readDiskSettings(inst);
    const main2 = (disk2.reviewModels || []).find(m => m && m.id === 'main-model');
    R.checkAsync('SHIM-01 顶层字段是池里那一条的镜像（跟着变、永不陈旧，也不是 ***）',
      post2.status === 200 && !!main2 && main2.model === 'shim-model-2' &&
      disk2.model === 'shim-model-2' && disk2.baseUrl === 'http://127.0.0.1:9/v2' &&
      disk2.apiKey === 'sk-shim-AAAA',
      JSON.stringify({ pool: main2 && main2.model, 顶层: disk2.model, 顶层key: disk2.apiKey }));
    const got2 = await httpJsonAs(inst.port, 'GET', '/api/settings', undefined, ck);
    R.checkAsync('SHIM-01 GET 回显的是**派生值**（池里的新模型，不是顶层快照）',
      (got2.json || {}).model === 'shim-model-2' && (got2.json || {}).baseUrl === 'http://127.0.0.1:9/v2',
      JSON.stringify({ model: (got2.json || {}).model, baseUrl: (got2.json || {}).baseUrl }));
    R.checkAsync('SHIM-01 GET 的 Key 已脱敏（前 6 位 + ***），且 hasApiKey=true',
      String((got2.json || {}).apiKey || '') === 'sk-shi***' && (got2.json || {}).hasApiKey === true,
      JSON.stringify({ apiKey: (got2.json || {}).apiKey, hasApiKey: (got2.json || {}).hasApiKey }));

    // ---------- SHIM-06：掩码 Key 回传不落 *** ----------
    const masked = (got2.json || {}).apiKey;
    const post3 = await httpJsonAs(inst.port, 'POST', '/api/settings', { apiKey: masked, model: 'shim-model-2' }, ck);
    const disk3 = readDiskSettings(inst);
    const main3 = (disk3.reviewModels || []).find(m => m && m.id === 'main-model');
    R.checkAsync('SHIM-06 掩码 Key 原样回传 → 池里仍是真实 Key（没把 *** 存进去）',
      post3.status === 200 && !!main3 && main3.apiKey === 'sk-shim-AAAA', String(main3 && main3.apiKey));

    // ---------- SHIM-02：顶层 agent 字段 → 池里 main-agent；agentEnabled 派生 ----------
    const postA1 = await httpJsonAs(inst.port, 'POST', '/api/settings', {
      agentEnabled: true, agentBridgeUrl: 'http://127.0.0.1:8790', agentName: 'claude',
      agentTimeoutMs: 300000, agentToken: 'bridge-token-shim', agentEnv: 'ANTHROPIC_API_KEY=sk-env-shim'
    }, ck);
    const diskA1 = readDiskSettings(inst);
    const ma1 = (diskA1.reviewAgents || []).find(a => a && a.id === 'main-agent');
    R.checkAsync('SHIM-02 顶层 agent* 写进池里 id=main-agent 那一条', postA1.status === 200 && !!ma1 &&
      ma1.agent === 'claude' && ma1.bridgeUrl === 'http://127.0.0.1:8790' &&
      ma1.token === 'bridge-token-shim' && ma1.timeoutMs === 300000 && ma1.enabled !== false,
      JSON.stringify(ma1 || {}).slice(0, 240));
    R.checkAsync('SHIM-02 agentEnabled 由 defaultAgentId 派生（指针指向 main-agent）',
      diskA1.defaultAgentId === 'main-agent', String(diskA1.defaultAgentId));
    const gotA1 = await httpJsonAs(inst.port, 'GET', '/api/settings', undefined, ck);
    R.checkAsync('SHIM-02 GET 回 agentEnabled=true（后端 9 处旧依赖零改动）',
      (gotA1.json || {}).agentEnabled === true, String((gotA1.json || {}).agentEnabled));
    R.checkAsync('SHIM-02 GET 回派生后的 agent* 顶层视图（名字/桥接地址/超时都来自池里那条）',
      (gotA1.json || {}).agentName === 'claude' && (gotA1.json || {}).agentBridgeUrl === 'http://127.0.0.1:8790' &&
      Number((gotA1.json || {}).agentTimeoutMs) === 300000,
      JSON.stringify({ name: (gotA1.json || {}).agentName, url: (gotA1.json || {}).agentBridgeUrl }));
    R.checkAsync('SHIM-02 GET 的 agentToken 已脱敏、agentEnv 只回键名',
      String((gotA1.json || {}).agentToken || '') === 'bridge***' &&
      /ANTHROPIC_API_KEY=\*{3}/.test(String((gotA1.json || {}).agentEnv || '')),
      JSON.stringify({ token: (gotA1.json || {}).agentToken, env: (gotA1.json || {}).agentEnv }));

    const postA2 = await httpJsonAs(inst.port, 'POST', '/api/settings', { agentEnabled: false }, ck);
    const diskA2 = readDiskSettings(inst);
    const ma2 = (diskA2.reviewAgents || []).find(a => a && a.id === 'main-agent');
    const gotA2 = await httpJsonAs(inst.port, 'GET', '/api/settings', undefined, ck);
    R.checkAsync('SHIM-02 agentEnabled=false → 指针清空、条目置为停用、GET 回 false',
      postA2.status === 200 && diskA2.defaultAgentId === '' && !!ma2 && ma2.enabled === false &&
      (gotA2.json || {}).agentEnabled === false,
      JSON.stringify({ defaultAgentId: diskA2.defaultAgentId, enabled: ma2 && ma2.enabled, get: (gotA2.json || {}).agentEnabled }));

    // ---------- SHIM-03：数组提交不会冲掉单例 ----------
    await httpJsonAs(inst.port, 'POST', '/api/settings', { agentEnabled: true }, ck);
    const postSub = await httpJsonAs(inst.port, 'POST', '/api/settings', {
      reviewModels: [{ name: '甲', provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'sk-sub-1', model: 'sub-1', enabled: true }],
      reviewAgents: [{ name: '乙', agent: 'codex', bridgeUrl: 'http://127.0.0.1:8791', env: 'OPENAI_API_KEY=sk-sub-env', enabled: true }]
    }, ck);
    const diskS = readDiskSettings(inst);
    R.checkAsync('SHIM-03 只提交数组时，池里 main-model / main-agent 仍在（且各一条）',
      postSub.status === 200 &&
      (diskS.reviewModels || []).filter(m => m && m.id === 'main-model').length === 1 &&
      (diskS.reviewAgents || []).filter(a => a && a.id === 'main-agent').length === 1,
      JSON.stringify(((diskS.reviewModels || []).map(m => m.id))));
    R.checkAsync('SHIM-03 新提交的项也进了池子（数组是「全量替换」语义，未被吞掉）',
      (diskS.reviewModels || []).some(m => m && m.name === '甲') &&
      (diskS.reviewAgents || []).some(a => a && a.name === '乙'),
      JSON.stringify((diskS.reviewModels || []).map(m => m.name)));
    const gotS1 = await httpJsonAs(inst.port, 'GET', '/api/settings', undefined, ck);
    const gotS2 = await httpJsonAs(inst.port, 'GET', '/api/settings', undefined, ck);
    R.checkAsync('SHIM-03 GET 的 reviewModels 是「老视图」：不含 main-model（老前端不会看成两条）',
      ((gotS1.json || {}).reviewModels || []).every(m => m.id !== 'main-model') &&
      ((gotS1.json || {}).reviewModels || []).length === 1,
      JSON.stringify(((gotS1.json || {}).reviewModels || []).map(m => m.id)));
    R.checkAsync('SHIM-03 连读两次，池子不膨胀（迁移/垫片都幂等）',
      JSON.stringify((gotS1.json || {}).reviewModels) === JSON.stringify((gotS2.json || {}).reviewModels) &&
      fs.readFileSync(path.join(inst.dir, 'data', 'settings.json'), 'utf8') ===
      JSON.stringify(diskS, null, 2),
      '两次 GET 之间 settings.json 被改写了');

    // ---------- SHIM-04：全局默认过滤不再接受 ----------
    const postSkip = await httpJsonAs(inst.port, 'POST', '/api/settings', { genSkipDirs: 'docs/,dist/', genSkipNonCode: true }, ck);
    const gotSkip = await httpJsonAs(inst.port, 'GET', '/api/settings', undefined, ck);
    R.checkAsync('SHIM-04 POST genSkipDirs / genSkipNonCode 被忽略，回读恒为空',
      postSkip.status === 200 && (gotSkip.json || {}).genSkipDirs === '' && (gotSkip.json || {}).genSkipNonCode === false,
      JSON.stringify({ genSkipDirs: (gotSkip.json || {}).genSkipDirs, genSkipNonCode: (gotSkip.json || {}).genSkipNonCode }));

    // ---------- SHIM-05：并发度 clamp ----------
    // v2.26（用户拍板）：**不再设业务上限**（后续可能分布式部署，单机上限是错的约束）。
    // 所以 99 必须原样保留，不再夹到 10；只保下限 1（0/负数无意义）与非法值回落默认。
    // 断言只比 model/agent/score 三项 —— 读回来还带 `intra`（任务内并行度），
    // 整份 JSON 相等会让这个用例随字段增加而误红。
    const pickConc = (o) => {
      const c = (o && o.concurrency) || {};
      return { model: c.model, agent: c.agent, score: c.score };
    };
    const postC = await httpJsonAs(inst.port, 'POST', '/api/settings', { concurrency: { model: 99, agent: -1, score: 'x' } }, ck);
    const gotC = await httpJsonAs(inst.port, 'GET', '/api/settings', undefined, ck);
    R.checkAsync('SHIM-05 并发度不设业务上限：99 原样保留；非法值回落默认（agent 1、score 4）',
      postC.status === 200 &&
      JSON.stringify(pickConc(gotC.json)) === JSON.stringify({ model: 99, agent: 1, score: 4 }),
      JSON.stringify(pickConc(gotC.json)));
    R.checkAsync('SHIM-05 落盘的也是生效值（99 保留，不是写一半等下次再算）',
      JSON.stringify(pickConc(readDiskSettings(inst))) === JSON.stringify({ model: 99, agent: 1, score: 4 }),
      JSON.stringify(pickConc(readDiskSettings(inst))));
    const postC2 = await httpJsonAs(inst.port, 'POST', '/api/settings', { concurrency: { model: 5, agent: 3, score: 8 } }, ck);
    const gotC2 = await httpJsonAs(inst.port, 'GET', '/api/settings', undefined, ck);
    R.checkAsync('SHIM-05 合法值原样生效（5/3/8）',
      postC2.status === 200 && JSON.stringify(pickConc(gotC2.json)) === JSON.stringify({ model: 5, agent: 3, score: 8 }),
      JSON.stringify(pickConc(gotC2.json)));

    // ---------- 池子解析：默认模型仍在，且工具 id 恒为 main-model ----------
    const diskF = readDiskSettings(inst);
    R.checkAsync('池里 main-model 的 id 字符串恒为 main-model（v2.17.0 已发版组合按它引用）',
      (diskF.reviewModels || []).some(m => m && m.id === 'main-model'),
      JSON.stringify((diskF.reviewModels || []).map(m => m.id)));

    // ---------- SHIM-07：poolModels / poolAgents 整池视图（T02 用），且只读 ----------
    const gPool = await httpJsonAs(inst.port, 'GET', '/api/settings', undefined, ck);
    const gP = gPool.json || {};
    R.checkAsync('SHIM-07 poolModels 含 main-model，而 reviewModels（老视图）不含',
      ((gP.poolModels || []).some(m => m.id === 'main-model')) &&
      !((gP.reviewModels || []).some(m => m.id === 'main-model')),
      JSON.stringify({ pool: (gP.poolModels || []).map(m => m.id), legacy: (gP.reviewModels || []).map(m => m.id) }));
    R.checkAsync('SHIM-07 不变式：存在 main-model 时 poolModels.length === reviewModels.length + 1',
      (gP.poolModels || []).length === (gP.reviewModels || []).length + 1,
      JSON.stringify({ pool: (gP.poolModels || []).length, legacy: (gP.reviewModels || []).length }));
    R.checkAsync('SHIM-07 poolAgents 同样含 main-agent（enabled=true 时）+ main 标记正确',
      ((gP.poolAgents || []).some(a => a.id === 'main-agent' && a.main === true)) &&
      ((gP.poolModels || []).filter(m => m.main).length === 1),
      JSON.stringify((gP.poolAgents || []).map(a => ({ id: a.id, main: a.main }))));
    R.checkAsync('SHIM-07 poolModels 里的密钥同样脱敏（只有前 6 位 + ***）',
      (gP.poolModels || []).filter(m => m.apiKey).every(m => /\*{3}/.test(String(m.apiKey))),
      JSON.stringify((gP.poolModels || []).map(m => m.apiKey)));
    // 只读：回传 poolModels 不生效、也不落盘（否则 settings.json 会长出一份永远不更新的死数据）
    const postPool = await httpJsonAs(inst.port, 'POST', '/api/settings', {
      poolModels: [{ id: 'main-model', name: '伪造', provider: 'custom', model: 'fake-by-pool', baseUrl: 'http://x', apiKey: 'sk-fake', enabled: true }],
      poolAgents: [{ id: 'main-agent', name: '伪造agent', agent: 'fake' }]
    }, ck);
    const diskPool = readDiskSettings(inst);
    const gotPool2 = await httpJsonAs(inst.port, 'GET', '/api/settings', undefined, ck);
    R.checkAsync('SHIM-07 POST poolModels / poolAgents 不生效（池子与文件都没被这两个字段改动）',
      postPool.status === 200 &&
      !Object.prototype.hasOwnProperty.call(diskPool, 'poolModels') &&
      !Object.prototype.hasOwnProperty.call(diskPool, 'poolAgents') &&
      ((gotPool2.json || {}).poolModels || []).every(m => m.name !== '伪造'),
      JSON.stringify({ 盘上有无poolModels: Object.prototype.hasOwnProperty.call(diskPool, 'poolModels') }));

    // ---------- SHIM-08：本版不允许「选别的条目当默认 Agent」 ----------
    const postBadDefault = await httpJsonAs(inst.port, 'POST', '/api/settings', { defaultAgentId: 'a_bbbbbbbb' }, ck);
    const gotBadDefault = await httpJsonAs(inst.port, 'GET', '/api/settings', undefined, ck);
    R.checkAsync('SHIM-08 defaultAgentId 指向别的条目 → 400（本版不变式：默认 Agent 只能是 main-agent）',
      postBadDefault.status === 400 && /默认 Agent/.test(String((postBadDefault.json || {}).error || '')) &&
      (postBadDefault.json || {}).field === 'defaultAgentId',
      postBadDefault.status + ' ' + JSON.stringify(postBadDefault.json || {}).slice(0, 160));
    R.checkAsync('SHIM-08 被拒后指针没被改脏（仍是原值）',
      ['', 'main-agent'].includes(String((gotBadDefault.json || {}).defaultAgentId || '')),
      String((gotBadDefault.json || {}).defaultAgentId));
  } catch (e) {
    const where = String((e && e.stack) || '').split('\n').slice(0, 3).join(' ⏎ ');
    await R.checkAsync('用例未抛异常', false, ((e && e.message) || String(e)) + ' @ ' + where);
  } finally {
    try { if (inst) inst.stop(); } catch (e) { /* 忽略 */ }
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
