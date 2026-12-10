// test/preset_trigger_test.js —— 「评审组合」触发链路单测（T03）
// 零依赖、零框架：node app/test/preset_trigger_test.js
//
// 覆盖（离线；git 仓库建在系统临时目录，不碰 app/data）：
//   ① presetExpansion：解析（名字/ID）/ 互斥 / 引用失效 / 展开（说明前 3、检查全量）
//   ② triggerExplain：老路径（不传 preset）payload 形状逐字不变；有 preset 时 tools/viaAgent/warnings/
//      runConfig.preset/presetTruncated 全部就位
//   ③ triggerFindings：payload.mode 由 deriveMode 推导、arbitrator 只在有组合时出现
//   ④ detector 仲裁兼容矩阵 5 行（payload.arbitrator 存在/不存在 × 全局 true/false × parallel/single）
//   ⑤ estimate 吃 preset 时与手勾 tools 走同一套算式（不允许第二套计价公式）
//   ⑥ MCP：list_presets + 三个触发工具的 schema 都带 preset
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const APP = path.join(__dirname, '..');
const { createTriggerService, diffFilesCached } = require(path.join(APP, 'src/trigger/trigger'));
const { createPresetStore } = require(path.join(APP, 'src/storage/presetStore'));
const { createDetector } = require(path.join(APP, 'src/engine/detector'));
const { createTools } = require(path.join(APP, 'src/mcp/tools'));
const presetCore = require(path.join(APP, 'src/core/presets'));

let passed = 0;
let failed = 0;
function ok(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (e) {
    failed++;
    console.error('  ✗ ' + name + '\n    ' + (e.message || e));
  }
}
async function okAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (e) {
    failed++;
    console.error('  ✗ ' + name + '\n    ' + (e.message || e));
  }
}

// ---- 夹具：工具池 / 用户 ----
const CATALOG = [
  { id: 'main-model', kind: 'model', label: '主模型', cfg: { name: '主模型', model: 'glm-4.6', provider: 'custom', apiKey: 'k' } },
  { id: 'm_11112222', kind: 'model', label: 'deepseek-v3', cfg: { name: 'deepseek-v3', model: 'deepseek-chat', provider: 'custom', apiKey: 'k' } },
  { id: 'm_33334444', kind: 'model', label: 'glm-4.6', cfg: { name: 'glm-4.6', model: 'glm-4.6', provider: 'custom', apiKey: 'k' } },
  { id: 'main-agent', kind: 'agent', label: '主 agent', cfg: { name: '主 agent' } },
  { id: 'a_55556666', kind: 'agent', label: '本地 agent', cfg: { name: '本地 agent' } }
];
const ALICE = { id: 'u-alice', username: 'alice', role: 'developer' };
const BOB = { id: 'u-bob', username: 'bob', role: 'developer' };
const LOCAL = { id: 'local', username: 'local', role: 'owner' };

/** 同步内存版 MetadataRepo（本地 JSON 语义） */
function memMeta() {
  const data = new Map();
  const keyOf = (c, id) => String(c) + '|' + String(id);
  const clone = (v) => JSON.parse(JSON.stringify(v));
  return {
    put(c, obj) { data.set(keyOf(c, obj.id), clone(obj)); return obj; },
    get(c, id) { const v = data.get(keyOf(c, id)); return v ? clone(v) : null; },
    delete(c, id) { data.delete(keyOf(c, id)); },
    list(c) {
      const out = [];
      for (const [k, v] of data) if (k.startsWith(String(c) + '|')) out.push(clone(v));
      return out;
    }
  };
}

// ---- 夹具：触发服务（假 artifacts / queue / llm / agent，真实 presetStore） ----
function mkTrigger(opts) {
  const o = opts || {};
  const enqueued = [];
  const saved = new Map();
  const meta = memMeta();
  const catalog = o.catalog || CATALOG;
  const presets = createPresetStore({ meta: memMeta(), toolCatalog: () => catalog });

  const artifacts = {
    storeKey: (repo, base, target) => crypto.createHash('sha256').update(`${repo}|${base}|${target}`, 'utf8').digest('hex').slice(0, 16),
    loadReview: async (k) => (saved.has(k) ? JSON.parse(JSON.stringify(saved.get(k))) : null),
    saveReview: async (k, s) => { saved.set(k, JSON.parse(JSON.stringify(s))); },
    loadKb: async () => ({ docs: [], sources: [] }),
    saveVersion: async () => {},
    listVersions: async () => [],
    deleteVersion: async () => {}
  };
  const queue = {
    on: () => {},
    listByKey: async () => [],
    enqueue: (type, payload, label) => {
      const job = { id: 'job' + (enqueued.length + 1), type, payload, label };
      enqueued.push(job);
      return job;
    }
  };
  const llm = {
    loadSettings: () => Object.assign({ arbitratorEnabled: false }, o.settings || {}),
    modelToolEntries: () => catalog.filter((e) => e.kind !== 'agent'),
    agentToolEntries: () => catalog.filter((e) => e.kind === 'agent'),
    reviewModelsInUse: () => [{ id: 'main-model', name: '主模型', model: 'glm-4.6' }],
    resolveLLM: () => ({ model: 'fake' }),
    llmChat: async () => '{}'
  };
  const agent = {
    agentToolEntries: () => catalog.filter((e) => e.kind === 'agent'),
    reviewAgentsInUse: () => (o.agentOn ? [{ label: 'review-agent', id: 'a_55556666', cfg: {} }] : []),
    mainRunner: () => (o.agentOn ? { label: '主 agent', id: 'main-agent', cfg: {} } : null)
  };
  const trigger = createTriggerService({
    artifacts, queue, llm, agent,
    kb: { buildBlock: async () => ({ block: '', used: 0 }), retrieve: async () => [] },
    config: {}, auth: null, gitlab: null, meta,
    site: { get: () => null, getDataDir: () => os.tmpdir() },
    presets
  });
  return { trigger, presets, enqueued, saved, artifacts, queue };
}

/** 临时 git 仓库：两次提交（a.js 一行改动 → 1 个 hunk） */
function mkRepo(lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-preset-'));
  const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  git('init', '-q', '.');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  fs.writeFileSync(path.join(dir, 'a.js'), lines?.before || 'const x = 1;\nkeep();\n');
  git('add', '-A');
  git('commit', '-qm', 'v1');
  fs.writeFileSync(path.join(dir, 'a.js'), lines?.after || 'const x = 2;\nkeep();\n');
  git('add', '-A');
  git('commit', '-qm', 'v2');
  return dir;
}

const FIVE = {
  name: '五工具组合',
  scope: 'personal',
  owner: ALICE.username,
  models: ['m_11112222', 'main-model', 'm_33334444'],
  agents: ['main-agent', 'a_55556666'],
  viaAgent: true,
  arbitrator: true
};

// =====================================================================
(async () => {
  console.log('评审组合触发链路测试（presetExpansion / trigger / detector / MCP）');

  // ---------------- ① presetExpansion ----------------
  console.log('\n-- presetExpansion：解析 / 互斥 / 失效 / 展开 --');

  await okAsync('不传 preset（undefined / null / 空串）→ none:true，老路径不受影响', async () => {
    const { trigger } = mkTrigger();
    for (const preset of [undefined, null, '', '   ']) {
      const px = await trigger.presetExpansion({ repo: '/x', preset }, { user: ALICE }, 'explain');
      assert.strictEqual(px.none, true, `preset=${JSON.stringify(preset)} 应视为「没选组合」`);
      assert.strictEqual(px.error, undefined);
    }
  });

  // 【v2.19 变更（T05）】说明侧不再截断：勾了几个就跑几个（旧口径「取前 3 + warnings」已废）
  await okAsync('按名字解析 + 说明侧展开：models 在前、agents 在后，**全量 5 个**（不截断）', async () => {
    const { trigger, presets } = mkTrigger();
    const rec = await presets.save(FIVE);
    const px = await trigger.presetExpansion({ preset: '五工具组合' }, { user: ALICE }, 'explain');
    assert.ok(px.preset, JSON.stringify(px));
    assert.strictEqual(px.preset.id, rec.id);
    assert.strictEqual(px.preset.name, '五工具组合');
    assert.deepStrictEqual(px.ids, ['m_11112222', 'main-model', 'm_33334444', 'main-agent', 'a_55556666'],
      '顺序由组合里勾选先后决定，不许重排，也不许少');
    assert.strictEqual(px.truncated, null, '不再有截断明细');
    assert.deepStrictEqual(px.warnings, [], '不截断就没有警示');
  });

  await okAsync('按 ID 解析 + 检查侧展开：全量（不截断、无 warnings）', async () => {
    const { trigger, presets } = mkTrigger();
    const rec = await presets.save(FIVE);
    const px = await trigger.presetExpansion({ preset: rec.id }, { user: ALICE }, 'check');
    assert.deepStrictEqual(px.ids, ['m_11112222', 'main-model', 'm_33334444', 'main-agent', 'a_55556666']);
    assert.strictEqual(px.truncated, null);
    assert.deepStrictEqual(px.warnings, []);
    assert.strictEqual(px.mode, 'parallel', '两个以上模型 + agent → 并行');
    assert.strictEqual(px.viaAgent, true);
    assert.strictEqual(px.arbitrator, true);
  });

  await okAsync('同时传 tools / viaAgent / mode / arbitrator → PRESET_CONFLICT（硬失败，不静默忽略）', async () => {
    const { trigger, presets } = mkTrigger();
    await presets.save(FIVE);
    const cases = [{ tools: { explain: ['main-model'] } }, { viaAgent: true }, { mode: 'single' }, { arbitrator: false }];
    for (const extra of cases) {
      const px = await trigger.presetExpansion(Object.assign({ preset: '五工具组合' }, extra), { user: ALICE }, 'explain');
      assert.strictEqual(px.reason, presetCore.REASON.CONFLICT, JSON.stringify(extra));
      assert.strictEqual(px.code, 400);
      assert.ok(px.error.includes(Object.keys(extra)[0]), '文案要点名冲突字段：' + px.error);
    }
  });

  await okAsync('组合不存在 → PRESET_NOT_FOUND；别人的 personal → 同样按不存在', async () => {
    const { trigger, presets } = mkTrigger();
    const other = await presets.save(Object.assign({}, FIVE, { owner: BOB.username }));
    const miss = await trigger.presetExpansion({ preset: '没有这个组合' }, { user: ALICE }, 'explain');
    assert.strictEqual(miss.reason, presetCore.REASON.NOT_FOUND);
    const peek = await trigger.presetExpansion({ preset: other.id }, { user: ALICE }, 'explain');
    assert.strictEqual(peek.reason, presetCore.REASON.NOT_FOUND, '猜 ID 也拿不到别人的个人组合');
    assert.ok(!JSON.stringify(peek).includes('bob'), '错误体不泄漏 owner');
  });

  await okAsync('同名歧义（我的 personal + 同名 team）→ PRESET_NAME_AMBIGUOUS 并给出可用 ID', async () => {
    const { trigger, presets } = mkTrigger();
    const mine = await presets.save(Object.assign({}, FIVE, { scope: 'personal', owner: ALICE.username }));
    const team = await presets.save(Object.assign({}, FIVE, { scope: 'team', owner: BOB.username }));
    const px = await trigger.presetExpansion({ preset: '五工具组合' }, { user: ALICE }, 'explain');
    assert.strictEqual(px.reason, presetCore.REASON.NAME_AMBIGUOUS);
    assert.deepStrictEqual(px.candidates.slice().sort(), [mine.id, team.id].sort(), '两条候选都要列出来（顺序不作约束）');
    assert.ok(px.error.includes(mine.id), '文案里要能直接复制 ID：' + px.error);
  });

  await okAsync('引用失效（工具被删/停用）→ PRESET_STALE + missing[]，绝不自动跳过', async () => {
    const { trigger, presets } = mkTrigger();
    const rec = await presets.save(Object.assign({}, FIVE, { models: ['main-model'], agents: [] }));
    // 直接改盘模拟「保存后池子变了」（工具被删/停用）：save 层不做引用校验的绕过路径
    const raw = await presets.get(rec.id);
    await presets.save(Object.assign({}, raw, { models: ['main-model', 'm_gone'] }));
    const px = await trigger.presetExpansion({ preset: rec.id }, { user: ALICE }, 'explain');
    assert.strictEqual(px.reason, presetCore.REASON.STALE);
    assert.strictEqual(px.code, 400);
    assert.deepStrictEqual(px.missing.map((m) => m.id), ['m_gone']);
    assert.deepStrictEqual(px.preset, { id: rec.id, name: raw.name, scope: 'personal' });
    assert.ok(px.error.includes('已失效'), px.error);
  });

  await okAsync('失效时展开也不给 ids（调用方不可能「悄悄跑残缺评审」）', async () => {
    const { trigger, presets } = mkTrigger();
    await presets.save(Object.assign({}, FIVE, { models: ['main-model'], agents: ['a_gone'], viaAgent: true }));
    const px = await trigger.presetExpansion({ preset: '五工具组合' }, { user: ALICE }, 'explain');
    assert.ok(px.error);
    assert.strictEqual(px.ids, undefined);
  });

  // ---------------- ② triggerExplain ----------------
  console.log('\n-- triggerExplain：展开与响应 --');
  const repo = mkRepo();

  await okAsync('缺失范围按处估算、入队和执行；全正常时没有任务', async () => {
    const { retryHunkIds } = require('../public/retry-scope');
    const { mergeSave, createExplainer } = require('../src/engine/explainer');
    const { createDetector } = require('../src/engine/detector');
    const lines = Array.from({ length: 70 }, (_, i) => 'line' + i);
    const mixedRepo = mkRepo({ before: lines.join('\n'), after: lines.map((l, i) => i % 10 === 0 ? l + ' changed' : l).join('\n') });
    try {
      const { trigger, enqueued, saved, artifacts } = mkTrigger();
      const body = { repo: mixedRepo, base: 'HEAD~1', target: 'HEAD', confirmCost: true, force: true };
      const key = artifacts.storeKey(mixedRepo, body.base, body.target);
      const deps = { artifacts, queue: { on() {} } };
      const explainer = createExplainer(deps);
      const detector = createDetector(deps);
      const files = explainer.deriveFiles(body);
      const ids = files[0].hunks.map(h => h.id);
      assert.equal(ids.length, 7);
      const [normal, model, failed, blank, reused, absent, pending] = ids;
      const missingFindings = [model, failed, absent, pending];
      const store = { hunks: Object.fromEntries(ids.map(id => [id, { via: 'agent', body: '保留正文' }])),
        findingStates: { [normal]: 'fresh', [model]: 'degraded', [failed]: 'failed', [blank]: 'reused-no-dependency',
          [reused]: 'reused-unchanged', [pending]: 'pending' }, findings: { [normal]: [{ title: '已有发现' }] } };
      store.hunks[model].via = 'model';
      store.hunks[blank].body = '  ';
      delete store.hunks[absent];
      saved.set(key, store);
      await mergeSave(artifacts, key, { explainFailedIds: [failed] });
      const snapshot = saved.get(key);
      assert.deepStrictEqual(retryHunkIds(files, snapshot, 'explain', false).includes(model), false);
      for (const kind of ['explain', 'findings']) {
        const explain = kind === 'explain';
        const hunkIds = retryHunkIds(files, snapshot, kind, true);
        const expected = explain ? [model, failed, blank, absent] : missingFindings;
        assert.deepStrictEqual(hunkIds, expected);
        const scope = { ...body, hunkIds, missingOnly: true, ...(explain ? { tools: { explain: ['main-model', 'main-agent'] } } : {}) };
        const est = await trigger.estimate({ ...scope, kind }, { user: ALICE });
        assert.equal(est.estimate.totalHunks, expected.length);
        assert.equal(est.estimate.fileCount, 1);
        const r = explain
          ? await trigger.triggerExplain(scope, { user: ALICE })
          : await trigger.triggerFindings(scope, { user: ALICE });
        assert.ok(r.jobId, JSON.stringify(r));
        const payload = enqueued.at(-1).payload;
        assert.deepStrictEqual(payload.hunkIds, expected);
        assert.deepStrictEqual((explain ? explainer : detector).deriveFiles(payload)[0].hunks.map(h => h.id), expected);
      }
      const changed = await trigger.triggerExplain({
        ...body, hunkIds: [normal, failed], tools: { explain: ['main-agent'] }, missingOnly: true
      }, { user: ALICE });
      assert.ok(changed.scopeChanged && !changed.jobId, '部分已补齐时重新确认费用');
      const checkedAt = '2026-01-02T00:00:00Z';
      const later = '2026-01-03T00:00:00Z';
      for (const [updatedAt, at, hunkIds, expected] of [
        [undefined, later, undefined, missingFindings],
        [checkedAt, undefined, undefined, missingFindings],
        [checkedAt, 'invalid', undefined, missingFindings],
        [checkedAt, '2026-01-01T00:00:00Z', undefined, missingFindings],
        [checkedAt, checkedAt, undefined, missingFindings],
        [checkedAt, later, undefined, ids],
        [checkedAt, later, [normal], [normal, ...missingFindings]]
      ]) {
        const review = { ...snapshot, updatedAt };
        const failure = { paths: ['a.js'], at, hunkIds };
        assert.deepStrictEqual(retryHunkIds(files, review, 'findings', false, failure), expected);
        review.meta = { findingsFailures: { files: [{ path: 'a.js' }], at, hunkIds } };
        assert.deepStrictEqual(retryHunkIds(files, review, 'findings'), expected);
      }
      for (const id of ids) snapshot.findingStates[id] = 'fresh';
      snapshot.hunks = Object.fromEntries(ids.map(id => [id, { body: '完整', via: 'model' }]));
      saved.set(key, snapshot);
      await mergeSave(artifacts, key, { hunks: { [failed]: snapshot.hunks[failed] }, explainFailedIds: [] });
      assert.ok(!saved.get(key).explainFailed?.[failed], '成功生成后清除该处的失败标记');
      delete snapshot.explainFailed;
      for (const kind of ['explain', 'findings']) {
        assert.deepStrictEqual(retryHunkIds(files, snapshot, kind, false), []);
        const send = kind === 'explain' ? trigger.triggerExplain : trigger.triggerFindings;
        assert.ok((await send({ ...body, hunkIds: ids, missingOnly: true }, { user: ALICE })).noTask);
      }
      assert.equal(enqueued.length, 2);
    } finally { fs.rmSync(mixedRepo, { recursive: true, force: true }); }
  });

  await okAsync('替换任务时停止失败不入队，旧任务收尾已全部补齐也不入队', async () => {
    const { trigger, enqueued, saved, artifacts, queue } = mkTrigger();
    const body = { repo, base: 'HEAD~1', target: 'HEAD', force: true, confirmCost: true, replaceActive: true };
    const key = artifacts.storeKey(repo, body.base, body.target);
    const hunkIds = diffFilesCached(repo, body.base, body.target).flatMap(f => f.hunks.map(h => h.id));
    assert.ok(hunkIds.length);
    for (const [type, send] of [['generate', trigger.triggerExplain], ['findings', trigger.triggerFindings]]) {
      const old = { id: 'old', status: 'running', type, payload: { key } };
      queue.listByKey = async () => [old];
      queue.get = async () => old;
      queue.cancel = async () => { throw Error('无法停止'); };
      assert.equal((await send(body, { user: ALICE })).code, 409);
      saved.delete(key);
      queue.cancel = async () => {
        saved.set(key, {
          hunks: Object.fromEntries(hunkIds.map(id => [id, { body: '说明', via: 'model' }])),
          findingStates: Object.fromEntries(hunkIds.map(id => [id, 'fresh']))
        });
        old.status = 'canceled';
        return true;
      };
      const updated = await send({ ...body, missingOnly: true, hunkIds }, { user: ALICE });
      assert.equal(old.status, 'canceled');
      assert.ok(updated.noTask && !updated.jobId, JSON.stringify(updated));
      assert.equal(enqueued.length, 0);
    }
  });

  await okAsync('老路径（不传 preset）：payload 形状逐字不变（无 arbitrator 键、tools 为 null）', async () => {
    const { trigger, enqueued } = mkTrigger();
    const r = await trigger.triggerExplain({ repo, base: 'HEAD~1', target: 'HEAD' }, { user: ALICE });
    assert.ok(r.ok, JSON.stringify(r));
    assert.strictEqual(r.warnings, undefined, '无警示时不该出现 warnings 字段');
    assert.strictEqual(r.preset, undefined, '无组合时不该出现 preset 字段');
    const p = enqueued[0].payload;
    assert.deepStrictEqual(Object.keys(p).sort(), [
      'autoCritic', 'base', 'baseSha', 'flowchart', 'hunkIds', 'intent', 'intentFile', 'intentRaw',
      'journey', 'kbBranchMap', 'kbWarnings', 'key', 'mr', 'mrBackground', 'paths', 'remaining',
      'repo', 'skipDirs', 'skipNonCode', 'storeRepo', 'target', 'targetSha', 'tools', 'useKb', 'via', 'viaAgent',
      // v2.27（任务状态管理规范 5.1）：任务不可变快照 —— 每个任务都必须带，与「有没有组合」无关。
      //   这四个键是**规范要求**，不是本里程碑的副作用；加它们不改变任何既有键的含义。
      'runId', 'headSha', 'inputHunkIds', 'triggerSource'
    ].sort(), '老 payload 的键集合不许因为本次改动变化（新增仅限规范 5.1 的快照字段）');
    assert.strictEqual(p.arbitrator, undefined, 'arbitrator 只在有组合时出现');
    assert.strictEqual(p.tools, null);
    assert.strictEqual(p.viaAgent, false);
  });

  await okAsync('有 preset：tools.explain = **全量 5 个**、viaAgent 取自组合、无 warnings、runConfig 不含 presetTruncated', async () => {
    const { trigger, presets, enqueued, saved } = mkTrigger();
    const rec = await presets.save(FIVE);
    const r = await trigger.triggerExplain({ repo, base: 'HEAD~1', target: 'HEAD', preset: '五工具组合' }, { user: ALICE });
    assert.ok(r.ok, JSON.stringify(r));
    assert.strictEqual(r.preset.id, rec.id);
    assert.strictEqual(r.preset.scope, 'personal');
    assert.strictEqual(r.warnings, undefined, '不再截断 → 响应里没有 warnings');
    const p = enqueued[0].payload;
    assert.deepStrictEqual(p.tools.explain, ['m_11112222', 'main-model', 'm_33334444', 'main-agent', 'a_55556666'],
      '说明侧全量参与（勾了几个跑几个）');
    assert.strictEqual(p.viaAgent, true, 'viaAgent 由组合决定');
    // runConfig 快照：只记组合身份，不存展开快照用于复现，也不再记截断审计
    const store = saved.get(p.key);
    assert.ok(store && store.meta && store.meta.runConfig, '应落 runConfig 快照');
    assert.deepStrictEqual(store.meta.runConfig.preset, { id: rec.id, name: '五工具组合', scope: 'personal' });
    assert.strictEqual(store.meta.runConfig.presetTruncated, undefined);
    assert.strictEqual(store.meta.runConfig.tools.explain.length, 5, 'tools 快照仍是「本次实际跑了哪些」');
  });

  await okAsync('有 preset 且工具 <= 3：不截断、无 warnings、无 presetTruncated', async () => {
    const { trigger, presets, enqueued, saved } = mkTrigger();
    await presets.save(Object.assign({}, FIVE, { models: ['main-model', 'm_11112222'], agents: [], arbitrator: false, name: '轻量组合' }));
    const r = await trigger.triggerExplain({ repo, base: 'HEAD~1', target: 'HEAD', preset: '轻量组合' }, { user: ALICE });
    assert.ok(r.ok, JSON.stringify(r));
    assert.strictEqual(r.warnings, undefined);
    assert.deepStrictEqual(enqueued[0].payload.tools.explain, ['main-model', 'm_11112222']);
    const store = saved.get(enqueued[0].payload.key);
    assert.strictEqual(store.meta.runConfig.presetTruncated, undefined);
  });

  await okAsync('preset + tools 同时传 → 400 硬失败，且不入队', async () => {
    const { trigger, presets, enqueued } = mkTrigger();
    await presets.save(FIVE);
    const r = await trigger.triggerExplain(
      { repo, base: 'HEAD~1', target: 'HEAD', preset: '五工具组合', tools: { explain: ['main-model'] } },
      { user: ALICE }
    );
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, 400);
    assert.strictEqual(r.reason, presetCore.REASON.CONFLICT);
    assert.strictEqual(enqueued.length, 0, '冲突时不许产生任务');
  });

  await okAsync('引用失效 → 400 PRESET_STALE（入队之前拦住，不留半份产物）', async () => {
    const { trigger, presets, enqueued } = mkTrigger();
    const rec = await presets.save(Object.assign({}, FIVE, { models: ['main-model'], agents: [] }));
    const raw = await presets.get(rec.id);
    await presets.save(Object.assign({}, raw, { models: ['main-model', 'm_gone'] }));
    const r = await trigger.triggerExplain({ repo, base: 'HEAD~1', target: 'HEAD', preset: rec.id }, { user: ALICE });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, presetCore.REASON.STALE);
    assert.deepStrictEqual(r.missing.map((m) => m.id), ['m_gone']);
    assert.strictEqual(r.preset.id, rec.id, 'reason/preset 要一起回给调用方（前端据此跳修复页）');
    assert.strictEqual(enqueued.length, 0);
  });

  await okAsync('组合含 Agent 且 viaAgent=false 时流程图请求仍能入队', async () => {
    const { trigger, presets, enqueued } = mkTrigger();
    await presets.save(Object.assign({}, FIVE, { viaAgent: false, name: '不开深读' }));
    const r = await trigger.triggerExplain(
      { repo, base: 'HEAD~1', target: 'HEAD', preset: '不开深读', flowchart: true },
      { user: ALICE }
    );
    assert.ok(r.ok, JSON.stringify(r));
    assert.strictEqual(enqueued[0].payload.viaAgent, false);
    assert.strictEqual(enqueued[0].payload.flowchart, true, '组合里有 Agent 时要保留流程图请求');
  });

  // ---------------- ③ triggerFindings ----------------
  console.log('\n-- triggerFindings：mode 推导与仲裁 --');

  await okAsync('老路径（不传 preset）：payload 无 arbitrator 键，mode 走老逻辑', async () => {
    const { trigger, enqueued } = mkTrigger();
    const r = await trigger.triggerFindings({ repo, base: 'HEAD~1', target: 'HEAD', mode: 'parallel' }, { user: ALICE });
    assert.ok(r.ok, JSON.stringify(r));
    const p = enqueued[0].payload;
    assert.strictEqual(p.arbitrator, undefined, '没有组合就不该出现 arbitrator（老客户端继续读全局设置）');
    assert.strictEqual(p.mode, 'parallel');
    assert.strictEqual(Object.hasOwn(p, 'jobOwner'), false, '触发人由接口层 stampOwner 后置写入');
    assert.strictEqual(r.preset, undefined);
  });

  await okAsync('有 preset：mode = deriveMode、tools.check = 全量、arbitrator 取组合值', async () => {
    const { trigger, presets, enqueued, saved } = mkTrigger({ settings: { arbitratorEnabled: true } });
    const rec = await presets.save(Object.assign({}, FIVE, { arbitrator: true }));
    const r = await trigger.triggerFindings({ repo, base: 'HEAD~1', target: 'HEAD', preset: '五工具组合' }, { user: ALICE });
    assert.ok(r.ok, JSON.stringify(r));
    const p = enqueued[0].payload;
    assert.strictEqual(p.mode, 'parallel', '3 模型 + 2 agent → 并行');
    assert.strictEqual(p.arbitrator, true);
    assert.deepStrictEqual(p.tools.check, ['m_11112222', 'main-model', 'm_33334444', 'main-agent', 'a_55556666'], '检查侧用全量');
    const store = saved.get(p.key);
    assert.deepStrictEqual(store.meta.runConfig.preset, { id: rec.id, name: '五工具组合', scope: 'personal' });
  });

  await okAsync('组合明确关掉仲裁：payload.arbitrator=false（必须能压过全局 arbitratorEnabled=true）', async () => {
    const { trigger, presets, enqueued } = mkTrigger({ settings: { arbitratorEnabled: true } });
    await presets.save(Object.assign({}, FIVE, { arbitrator: false, name: '不仲裁' }));
    const r = await trigger.triggerFindings({ repo, base: 'HEAD~1', target: 'HEAD', preset: '不仲裁' }, { user: ALICE });
    assert.ok(r.ok, JSON.stringify(r));
    assert.strictEqual(enqueued[0].payload.arbitrator, false);
  });

  await okAsync('只有模型的组合：mode=single；只有 agent 的组合：mode=agent', async () => {
    const t1 = mkTrigger();
    await t1.presets.save(Object.assign({}, FIVE, { models: ['main-model', 'm_11112222'], agents: [], arbitrator: false, name: '纯模型' }));
    const r1 = await t1.trigger.triggerFindings({ repo, base: 'HEAD~1', target: 'HEAD', preset: '纯模型' }, { user: ALICE });
    assert.ok(r1.ok, JSON.stringify(r1));
    assert.strictEqual(t1.enqueued[0].payload.mode, 'single');

    const t2 = mkTrigger();
    await t2.presets.save(Object.assign({}, FIVE, { models: [], agents: ['main-agent'], arbitrator: false, name: '纯 agent' }));
    const r2 = await t2.trigger.triggerFindings({ repo, base: 'HEAD~1', target: 'HEAD', preset: '纯 agent' }, { user: ALICE });
    assert.ok(r2.ok, JSON.stringify(r2));
    assert.strictEqual(t2.enqueued[0].payload.mode, 'agent');
  });

  // ---------------- ④ detector 仲裁兼容矩阵 ----------------
  console.log('\n-- detector：仲裁兼容矩阵（5 行） --');
  const DIFF = [
    'diff --git a/src/a.js b/src/a.js',
    '--- a/src/a.js',
    '+++ b/src/a.js',
    '@@ -1,2 +1,2 @@',
    '-const x = 1;',
    '+const x = 2;',
    ' keep();',
    ''
  ].join('\n');

  async function runDetector(payload, settings) {
    let mem = null;
    let handler = null;
    const ids = (text) => [...String(text).matchAll(/\[HUNK_ID\] ([0-9a-f]{8})/g)].map((m) => m[1]);
    const findingsJson = (t) => JSON.stringify({
      findings: ids(t).map((id) => ({ hunkId: id, severity: 'major', category: 'bug', confidence: 'high', title: 'x', description: 'd', suggestion: 's' }))
    });
    createDetector({
      artifacts: {
        loadReview: async () => (mem == null ? null : JSON.parse(JSON.stringify(mem))),
        saveReview: async (k, s) => { mem = JSON.parse(JSON.stringify(s)); }
      },
      llm: {
        loadSettings: () => settings,
        reviewModelsInUse: () => [{ name: 'm1', provider: 'custom', endpoint: 'http://x', model: 'm1', apiKey: 'k' }],
        llmChatWith: async (cfg, msgs) => findingsJson(msgs[msgs.length - 1].content),
        llmChat: async (msgs) => findingsJson(msgs[msgs.length - 1].content)
      },
      kb: { buildBlock: async () => ({ block: '', used: 0 }) },
      queue: { on: (t, h) => { if (t === 'findings') handler = h; } },
      rules: null,
      agent: {
        reviewAgentsInUse: () => [{ label: 'review-agent', cfg: {} }],
        mainRunner: () => ({ label: '本地 agent（主）', cfg: {} }),
        agentExplainWith: async (cfg, payloadIn) => ({ answer: findingsJson(payloadIn.question || payloadIn.diffText || '') })
      }
    });
    const logs = [];
    const job = { payload: Object.assign({ repo: null, base: 'b', target: 't', key: 'k', useKb: false, diffText: DIFF }, payload) };
    await handler(job, { report: (l) => logs.push(l), touch: () => {}, isCanceled: () => false });
    return logs.some((l) => /LLM 仲裁去重/.test(l));
  }

  await okAsync('矩阵 1/5：payload 未传 + 全局 true + parallel → 开（老行为不变）', async () => {
    assert.strictEqual(await runDetector({ mode: 'parallel' }, { arbitratorEnabled: true, agentEnabled: true }), true);
  });
  await okAsync('矩阵 2/5：payload 未传 + 全局 false + parallel → 关（老行为不变）', async () => {
    assert.strictEqual(await runDetector({ mode: 'parallel' }, { arbitratorEnabled: false, agentEnabled: true }), false);
  });
  await okAsync('矩阵 3/5：payload.arbitrator=true + 全局 false + parallel → 开（组合优先于全局）', async () => {
    assert.strictEqual(await runDetector({ mode: 'parallel', arbitrator: true }, { arbitratorEnabled: false, agentEnabled: true }), true);
  });
  await okAsync('矩阵 4/5：payload.arbitrator=false + 全局 true + parallel → 关（组合明确关掉不许被全局打开）', async () => {
    assert.strictEqual(await runDetector({ mode: 'parallel', arbitrator: false }, { arbitratorEnabled: true, agentEnabled: true }), false);
  });
  await okAsync('矩阵 5/5：任意 payload.arbitrator + single → 关（仲裁只对并行多评审器有意义）', async () => {
    assert.strictEqual(await runDetector({ mode: 'single', arbitrator: true }, { arbitratorEnabled: true, agentEnabled: true }), false);
    assert.strictEqual(await runDetector({ mode: 'single' }, { arbitratorEnabled: true, agentEnabled: true }), false);
  });

  // ---------------- ⑤ estimate ----------------
  console.log('\n-- estimate：组合与手勾 tools 同一套算式 --');

  await okAsync('estimate 吃 preset：与手勾同一批 tools 的估价一致（不出现第二套公式）', async () => {
    const { trigger, presets } = mkTrigger();
    await presets.save(FIVE);
    const byPreset = await trigger.estimate({ repo, base: 'HEAD~1', target: 'HEAD', kind: 'explain', preset: '五工具组合' }, { user: ALICE });
    assert.ok(byPreset.ok, JSON.stringify(byPreset));
    const byTools = await trigger.estimate({
      repo, base: 'HEAD~1', target: 'HEAD', kind: 'explain',
      tools: { explain: ['m_11112222', 'main-model', 'm_33334444', 'main-agent', 'a_55556666'] }
    }, { user: ALICE });
    assert.ok(byTools.ok, JSON.stringify(byTools));
    assert.strictEqual(byPreset.estimate.estCost, byTools.estimate.estCost, '组合与手勾的估价必须完全一致');
    assert.strictEqual(byPreset.estimate.generatorCount, byTools.estimate.generatorCount);
    assert.strictEqual(byPreset.estimate.totalIn, byTools.estimate.totalIn);
  });

  await okAsync('estimate 吃 preset（5 个）：按全量计价，且给出调用量与时长区间', async () => {
    const { trigger, presets } = mkTrigger();
    await presets.save(FIVE);
    const r = await trigger.estimate({ repo, base: 'HEAD~1', target: 'HEAD', kind: 'explain', preset: '五工具组合' }, { user: ALICE });
    assert.ok(r.ok, JSON.stringify(r));
    assert.ok(!r.warnings || r.warnings.length === 0, '不截断就没有警示');
    assert.strictEqual(r.estimate.generatorCount, 5, '估价按实际会跑的 5 个生成器算');
    assert.ok(r.estimate.estCalls && r.estimate.estCalls.total > 0, '要给出调用次数：' + JSON.stringify(r.estimate.estCalls));
    assert.ok(r.estimate.estMinutes && r.estimate.estMinutes.max >= r.estimate.estMinutes.min,
      '要给出时长区间：' + JSON.stringify(r.estimate.estMinutes));
  });

  await okAsync('estimate 吃 preset（检查侧）：按全量工具计价', async () => {
    const { trigger, presets } = mkTrigger();
    await presets.save(FIVE);
    const r = await trigger.estimate({ repo, base: 'HEAD~1', target: 'HEAD', kind: 'findings', preset: '五工具组合' }, { user: ALICE });
    assert.ok(r.ok, JSON.stringify(r));
    assert.strictEqual(r.estimate.modelCount, 3, '3 个模型');
    assert.strictEqual(r.estimate.agentCount, 2, '2 个本地 agent');
  });

  await okAsync('estimate：组合失效 → 400 PRESET_STALE', async () => {
    const { trigger, presets } = mkTrigger();
    const rec = await presets.save(Object.assign({}, FIVE, { models: ['main-model'], agents: [] }));
    await presets.save(Object.assign({}, await presets.get(rec.id), { models: ['m_gone'] }));
    const r = await trigger.estimate({ repo, base: 'HEAD~1', target: 'HEAD', kind: 'explain', preset: rec.id }, { user: ALICE });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, presetCore.REASON.STALE);
  });

  // ---------------- ⑥ MCP ----------------
  console.log('\n-- MCP：list_presets + schema --');

  await okAsync('list_presets 已注册（viewer），返回 DTO 列表', async () => {
    const { trigger, presets } = mkTrigger();
    await presets.save(FIVE);
    const tools = createTools(trigger);
    const names = tools.list().map((t) => t.name);
    assert.ok(names.includes('list_presets'), names.join(','));
    const def = tools.find('list_presets');
    assert.strictEqual(def.minRole, 'viewer');
    const out = await tools.call('list_presets', {}, { user: ALICE });
    assert.strictEqual(out.presets.length, 1);
    assert.strictEqual(out.presets[0].name, '五工具组合');
    assert.strictEqual(out.presets[0].mode, 'parallel');
    assert.deepStrictEqual(out.presets[0].issues, []);
    assert.strictEqual(out.presets[0].canEdit, true);
  });

  await okAsync('三个触发工具的 schema 都带 preset；review_estimate 会把 warnings 带出来', async () => {
    const { trigger, presets } = mkTrigger();
    await presets.save(FIVE);
    const tools = createTools(trigger);
    for (const name of ['review_trigger_explain', 'review_trigger_check', 'review_estimate']) {
      const def = tools.find(name);
      assert.ok(def.inputSchema.properties.preset, name + ' 的 schema 缺 preset');
      assert.ok(def.inputSchema.properties.preset.description.includes('ps_'), 'description 要告诉调用方 ID 形态');
    }
    const est = await tools.call('review_estimate', { repo, base: 'HEAD~1', target: 'HEAD', kind: 'explain', preset: '五工具组合' }, { user: ALICE });
    assert.ok(est.estCost !== undefined, JSON.stringify(est));
    assert.ok(!est.warnings || est.warnings.length === 0, 'v2.19 起不截断，MCP 也不会收到截断警示');
    assert.ok(est.estMinutes && est.estMinutes.min >= 1, 'MCP 的估价同样带时长区间（第三方也能提示用户）');
  });

  fs.rmSync(repo, { recursive: true, force: true });
  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('测试异常：', e); process.exit(1); });
