// app/test/journey_recovery_test.js —— 旅程失败恢复与人工调整（§5.2 / §5.3 / §8.4）
//
// 依据 tests/acceptance/journey-recovery.md
// 用户报障口径：「只有一句『部分降级』，不知道哪一步坏了、能不能只修那一步；
// 点重新生成等于整份重来，还把手动调好的顺序和写好的文案一起冲掉」。
//
// 这组用例包含纯逻辑、契约和临时仓库的落盘断言（不联网、不启动服务），覆盖：
//   J1 阶段状态齐全 / J2 六类降级取值 / J3 每类有人话说明
//   J5/J6/J7 局部重试的「不动其余部分」
//   J8/J9/J10/J11 恢复 AI 顺序与恢复上一次人工顺序
// 真实 HTTP 路径（J4 的 stage 参数、J12 的前端按钮）在 tests/checks 里覆盖。
//
// 用法：node app/test/journey_recovery_test.js
'use strict';
const assert = require('assert');
const path = require('path');
const { makeRepo } = require('../../tests/lib/harness');
const { LocalFsArtifactStore } = require('../src/storage/artifactStore');
const { createApi } = require('../src/http/api');
const ROOT = path.join(__dirname, '..', '..');
const J = require(path.join(ROOT, 'app/src/engine/journey.js'));
const P = require(path.join(ROOT, 'app/src/engine/journeyPipeline.js'));

let pass = 0, fail = 0;
const failed = [];
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; failed.push(name + ' —— ' + e.message); console.log('  ✗ ' + name + ' —— ' + e.message); }
}
async function okAsync(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; failed.push(name + ' —— ' + e.message); console.log('  ✗ ' + name + ' —— ' + e.message); }
}

(async () => {
  console.log('== 旅程失败恢复与人工调整 ==\n');

  // ---------------- J1 阶段状态模型（§5.1） ----------------
  console.log('-- J1 阶段状态 --');
  ok('J1 九个阶段全部登记（parse→coverage，与设计文档 §4 一一对应）', () => {
    const p = P.createPipeline();
    const names = Object.keys(p.stages);
    assert.strictEqual(names.length, P.STAGE_NAMES.length, '阶段数对不上：' + names.join(','));
    for (const n of P.STAGE_NAMES) assert.ok(names.includes(n), '缺阶段 ' + n);
  });
  ok('J1 阶段状态取值只在白名单内（success/partial/failed/fallback/pending）', () => {
    const p = P.createPipeline();
    p.markStage('fileOrder', { status: 'success', source: 'model', attempts: 2 });
    const st = p.stages.fileOrder;
    assert.ok(['success', 'partial', 'failed', 'fallback', 'pending'].includes(st.status));
    assert.strictEqual(st.attempts, 2);
    assert.strictEqual(st.source, 'model');
  });
  ok('J1 非法阶段名不被接受（避免写入拼错的阶段后静默丢失）', () => {
    const p = P.createPipeline();
    assert.strictEqual(p.markStage('not-a-stage', { status: 'success' }), false);
    assert.ok(!Object.keys(p.stages).includes('not-a-stage'));
  });
  ok('J1 阶段状态字段齐全（前端据此渲染，缺一个就无法定位失败单元）', () => {
    const s = P.stageState({ status: 'failed', attempts: 3, source: 'agent', failedUnits: ['batch:3'], reason: 'invalid-json' });
    for (const k of ['status', 'attempts', 'source', 'failedUnits', 'reason', 'inputHash', 'outputHash', 'updatedAt']) {
      assert.ok(k in s, '缺字段 ' + k);
    }
    assert.deepStrictEqual(s.failedUnits, ['batch:3']);
  });

  // ---------------- J2/J3 六类细分降级（§5.3） ----------------
  console.log('\n-- J2/J3 六类细分降级 --');
  ok('J2 六类降级全部登记且名字与设计文档一致', () => {
    const kinds = J.DEGRADE_KINDS.map(x => x.kind);
    assert.deepStrictEqual(kinds.slice().sort(), [
      'batch-order-fallback', 'coverage-fallback', 'file-order-fallback',
      'knowledge-fallback', 'module-fallback', 'node-text-fallback'
    ].sort());
  });
  ok('J3 每一类都有一句人话说明（不是把代码名丢给用户）', () => {
    for (const k of J.DEGRADE_KINDS) {
      const why = J.DEGRADE_KIND_WHY[k.kind];
      assert.ok(why && why.length >= 6, k.kind + ' 没有可读说明');
      assert.ok(!/[a-z]-[a-z]/i.test(why), k.kind + ' 的说明里混进了代码名：' + why);
    }
  });
  ok('J2 正常生成不误报降级（顺序/文案/知识都拿到时 degradedKinds 为空）', () => {
    const stages = {
      fileOrder: { status: 'success' }, moduleCluster: { status: 'success' },
      knowledge: { status: 'success' }, nodeText: { status: 'success' }
    };
    const j = { order: ['a', 'b', 'c'], knowledge: [{ t: 'x' }], mode: 'model', stats: { patched: 0 } };
    assert.deepStrictEqual(J.degradedKindsOf(stages, j), []);
  });
  ok('J2 只有知识点缺失时只报 knowledge-fallback（不连坐其他类）', () => {
    const stages = {
      fileOrder: { status: 'success' }, moduleCluster: { status: 'success' },
      knowledge: { status: 'fallback' }, nodeText: { status: 'success' }
    };
    const j = { order: ['a', 'b'], knowledge: [], mode: 'model', stats: { patched: 0, knowledgeWhyEmpty: 'degraded' } };
    assert.deepStrictEqual(J.degradedKindsOf(stages, j), ['knowledge-fallback']);
  });
  ok('J2 骨架整份失败 → 报 file-order-fallback + knowledge-fallback', () => {
    const stages = {
      fileOrder: { status: 'failed' }, moduleCluster: { status: 'failed' },
      knowledge: { status: 'failed' }, nodeText: { status: 'success' }
    };
    const j = { order: ['a'], knowledge: [], mode: 'model', stats: { patched: 0 } };
    const k = J.degradedKindsOf(stages, j);
    assert.ok(k.includes('file-order-fallback'), '缺 file-order-fallback：' + k.join(','));
    assert.ok(k.includes('knowledge-fallback'), '缺 knowledge-fallback：' + k.join(','));
  });
  ok('J2 骨架部分批失败 → 报 batch-order-fallback（不是整份顺序失败）', () => {
    const stages = {
      fileOrder: { status: 'partial' }, moduleCluster: { status: 'success' },
      knowledge: { status: 'success' }, nodeText: { status: 'success' }
    };
    const j = { order: ['a', 'b'], knowledge: [{ t: 'x' }], mode: 'model', stats: { patched: 0 } };
    const k = J.degradedKindsOf(stages, j);
    assert.ok(k.includes('batch-order-fallback'), k.join(','));
    assert.ok(!k.includes('file-order-fallback'), '部分批失败不该报成整份失败：' + k.join(','));
  });
  ok('J2 少量节点补齐不算降级（模型漏 1~2 个是常态，报降级反而制造噪音）', () => {
    const stages = {
      fileOrder: { status: 'success' }, moduleCluster: { status: 'success' },
      knowledge: { status: 'success' }, nodeText: { status: 'success' }
    };
    const j = { order: ['a', 'b'], knowledge: [{ t: 'x' }], mode: 'model', stats: { patched: 1 } };
    assert.deepStrictEqual(J.degradedKindsOf(stages, j), []);
  });
  ok('J2 大面积靠补齐 → 报 coverage-fallback（用户看到一屏摘要，必须解释）', () => {
    const stages = {
      fileOrder: { status: 'success' }, moduleCluster: { status: 'success' },
      knowledge: { status: 'success' }, nodeText: { status: 'partial' }
    };
    const j = { order: ['a', 'b', 'c', 'd'], knowledge: [{ t: 'x' }], mode: 'model', stats: { patched: 3 } };
    const k = J.degradedKindsOf(stages, j);
    assert.ok(k.includes('coverage-fallback'), k.join(','));
  });
  ok('J2 结果去重且顺序稳定（同一类不会出现两次）', () => {
    const stages = { fileOrder: { status: 'failed' }, moduleCluster: { status: 'failed' }, knowledge: { status: 'failed' }, nodeText: { status: 'failed' } };
    const j = { order: [], knowledge: [], mode: 'model', stats: { patched: 0 } };
    const k = J.degradedKindsOf(stages, j);
    assert.strictEqual(new Set(k).size, k.length);
  });

  // ---------------- J5/J6/J7 局部重试不动其余部分 ----------------
  // 这三个是「按阶段重试」的核心承诺：只重跑坏的那一段。
  // 这里用纯函数层面验证「顺序保持」的语义（真实 HTTP 在 c51 里测）。
  console.log('\n-- J5/J6/J7 局部重试的边界 --');
  ok('J5 局部重试的合法阶段名与设计文档 §5.2 的六个入口一致', () => {
    // 服务端白名单必须覆盖这六个；少一个就是漏做了一个入口
    const expected = ['file-order', 'module', 'batch', 'node-text', 'full', 'text-only'];
    const src = require('fs').readFileSync(path.join(ROOT, 'app/src/http/api.js'), 'utf8');
    for (const s of expected) {
      assert.ok(src.includes("'" + s + "'"), '服务端缺少阶段入口：' + s);
    }
  });
  ok('J7 局部重试路径显式声明不覆盖人工顺序', () => {
    const src = require('fs').readFileSync(path.join(ROOT, 'app/src/engine/journey.js'), 'utf8');
    // 三种局部重试的落盘必须都带 overwriteManual: false
    const hits = (src.match(/overwriteManual:\s*false/g) || []).length;
    assert.ok(hits >= 3, '局部重试的落盘没有显式声明 overwriteManual:false（实际 ' + hits + ' 处）');
  });

  // ---------------- J8/J9/J10/J11 恢复顺序 ----------------
  console.log('\n-- J8~J11 恢复 AI 顺序 / 上一次人工顺序 --');
  ok('J8 服务端提供恢复接口，且只接受 ai / prev-manual 两个目标', () => {
    const src = require('fs').readFileSync(path.join(ROOT, 'app/src/http/api.js'), 'utf8');
    assert.ok(src.includes("'/api/journey/order-restore'"), '缺少恢复接口');
    assert.ok(/\[.?ai.?,\s*.?prev-manual.?\].includes/.test(src) || /'ai', 'prev-manual'/.test(src),
      '恢复目标的白名单不对');
  });
  await okAsync('J8/J9 覆盖、保留、补跑和恢复后，manualHistory 只保存最近五份', async () => {
    const repo = makeRepo({ 'a.js': 'a\n', 'b.js': 'b\n' }, { change: { files: { 'a.js': 'aa\n', 'b.js': 'bb\n' } } });
    try {
      const artifacts = new LocalFsArtifactStore(path.join(repo.dir, 'artifacts'));
      const key = artifacts.storeKey(repo.dir, 'main', 'feature');
      const payload = { key, repo: repo.dir, base: 'main', target: 'feature' };
      const ctx = { report() {}, touch() {}, isCanceled: () => false };
      const llm = { resolveLLM: () => ({ model: 'fixture' }) };
      const engine = J.createJourney({ artifacts, llm });
      const order = engine.collectHunks(payload).map(h => h.id);
      assert.strictEqual(order.length, 2);
      const nodes = Object.fromEntries(order.map(id => [id, { t: '节点', m: '模块甲', why: '先看入口' }]));
      const modules = [{ n: '模块甲', summary: '入口', hunks: order }];
      const knowledge = [{ t: '入口', short: '调用起点' }];
      llm.llmChat = async () => JSON.stringify({ order, nodes, modules, knowledge });

      const manual = { order: order.slice().reverse(), at: '2026-12-08', by: 'owner' };
      const history = Array.from({ length: 7 }, (_, i) => ({
        order: i % 2 ? manual.order : order, at: '2026-12-0' + (7 - i), by: 'reviewer'
      }));
      const seed = () => artifacts.saveReview(key, { journey: {
        order, aiOrder: order, modules, knowledge, nodes: {}, manual, manualHistory: history,
        stages: { fileOrder: { status: 'partial', failedUnits: ['batch:1'] } },
        stats: { failedBatchHunks: [order[0]] }
      } });
      const newestFive = history.slice(0, 5);
      const withCurrent = [manual, ...history.slice(0, 4)];
      for (const stage of ['full', 'missing', 'file-order', 'module', 'batch', 'node-text', 'text-only']) {
        seed();
        await engine.handler({ payload: { ...payload, stage } }, ctx);
        const saved = artifacts.loadReview(key).journey;
        assert.deepStrictEqual(saved.manualHistory, newestFive, stage);
        assert.deepStrictEqual(saved.manual, manual, stage);
        if (stage !== 'full') assert.strictEqual(saved.stats.retryStage, stage === 'text-only' ? 'node-text' : stage);
      }
      seed();
      await engine.handler({ payload: { ...payload, stage: 'full', overwriteManual: true } }, ctx);
      assert.deepStrictEqual(artifacts.loadReview(key).journey.manualHistory, withCurrent, '确认覆盖');

      const { handleApi } = createApi({ artifacts, trigger: {} });
      const url = '/api/journey/order-restore';
      for (const to of ['ai', 'prev-manual']) {
        seed();
        const res = { writeHead() {}, end() {} };
        await handleApi({ method: 'POST', url }, res, url, { key, to }, { role: 'owner' });
        assert.strictEqual(res._runlogRes.status, 200, to);
        const saved = artifacts.loadReview(key).journey;
        assert.deepStrictEqual(saved.manualHistory, withCurrent, to);
        assert.deepStrictEqual(saved.manual?.order, to === 'ai' ? undefined : history[0].order, to);
      }
    } finally { repo.rm(); }
  });
  ok('J10 恢复顺序不动节点说明（落盘只改 journey.manual / order，不重建 nodes）', () => {
    const src = require('fs').readFileSync(path.join(ROOT, 'app/src/http/api.js'), 'utf8');
    const seg = src.slice(src.indexOf('/api/journey/order-restore'), src.indexOf('/api/journey/progress'));
    assert.ok(!/\.nodes\s*=/.test(seg), '恢复接口里改了 nodes —— 恢复顺序不该碰节点说明');
  });
  ok('J11 没有可恢复内容时返回 4xx 且文案说清缺什么', () => {
    const src = require('fs').readFileSync(path.join(ROOT, 'app/src/http/api.js'), 'utf8');
    const seg = src.slice(src.indexOf('/api/journey/order-restore'), src.indexOf('/api/journey/progress'));
    assert.ok(/没有可恢复的 AI 顺序/.test(seg), '缺「没有可恢复的 AI 顺序」的提示');
    assert.ok(/没有可恢复的上一次人工顺序/.test(seg), '缺「没有上一次人工顺序」的提示');
  });
  ok('J8 生成时记录 aiOrder（恢复 AI 顺序的唯一依据）', () => {
    const src = require('fs').readFileSync(path.join(ROOT, 'app/src/engine/journey.js'), 'utf8');
    assert.ok(/journey\.aiOrder\s*=/.test(src), '没有记录 aiOrder，恢复 AI 顺序无从下手');
  });

  // ---------------- J12 前端入口 ----------------
  console.log('\n-- J12 前端入口 --');
  ok('J12 前端有「恢复 AI 顺序」与「恢复上一次人工顺序」两个按钮', () => {
    const html = require('fs').readFileSync(path.join(ROOT, 'app/public/index.html'), 'utf8');
    assert.ok(/id="jrRestoreAi"/.test(html), '缺恢复 AI 顺序按钮');
    assert.ok(/id="jrRestorePrev"/.test(html), '缺恢复上一次人工顺序按钮');
  });
  ok('J12 降级区每一类后面都有「只重试这一步」（带 data-jr-retry）', () => {
    const js = require('fs').readFileSync(path.join(ROOT, 'app/public/app.js'), 'utf8');
    assert.ok(/data-jr-retry=/.test(js), '降级区没有分类重试按钮');
    assert.ok(/jrDegradedKindsHtml/.test(js), '缺六类降级渲染函数');
  });

  // ---------------- J13~J15 质量指标（§9.3） ----------------
  console.log('\n-- J13~J15 质量指标（设计 §9.3） --');
  ok('J13 十三个指标全部产出（设计文档 §9.3 逐条点名，缺一个就说不清「这份旅程可不可信」）', () => {
    const q = P.qualityStats(['a','b','c'], [{ n: 'm', hunks: ['a','b'], source: 'model' }],
      { fileOrder: { status: 'success', attempts: 1 }, moduleCluster: { status: 'success' }, nodeText: { status: 'success' } },
      { manual: false, findingsHunkIds: ['a'] });
    for (const k of ['completeness','fileOrderRate','moduleRate','batchRate','nodeRate',
      'jsonFirstPass','retrySuccess','ruleFallback','hunkCoverage','uncategorized',
      'reordered','skipRate','findingLink']) {
      assert.ok(k in q, '缺指标 ' + k);
    }
  });
  ok('J13 比率都是 0~100 的整数（前端直接显示 X%，不该出现 0.333）', () => {
    const q = P.qualityStats(['a','b','c'], [{ n: 'm', hunks: ['a'] }],
      { fileOrder: { status: 'partial', attempts: 3 } }, {});
    for (const k of ['completeness','fileOrderRate','moduleRate','batchRate','nodeRate','hunkCoverage','uncategorized','ruleFallback']) {
      const v = q[k];
      assert.ok(Number.isInteger(v) && v >= 0 && v <= 100, k + ' = ' + v + ' 不在 0~100 整数区间');
    }
  });
  ok('J14 未重试时 retrySuccess 为 null（不适用），而不是 100（假的「重试全成功」）', () => {
    const q = P.qualityStats(['a'], [], { fileOrder: { status: 'success', attempts: 1 } }, {});
    assert.strictEqual(q.retrySuccess, null);
  });
  ok('J14 重试后成功 → 100；重试后仍失败 → 0', () => {
    const okQ = P.qualityStats(['a'], [], { fileOrder: { status: 'success', attempts: 3 } }, {});
    assert.strictEqual(okQ.retrySuccess, 100);
    const badQ = P.qualityStats(['a'], [], { fileOrder: { status: 'failed', attempts: 3 } }, {});
    assert.strictEqual(badQ.retrySuccess, 0);
  });
  ok('J14 没有发现时 findingLink 为 null（不适用），有发现才算关联率', () => {
    assert.strictEqual(P.qualityStats(['a'], [], {}, {}).findingLink, null);
    const q = P.qualityStats(['a','b'], [], {}, { findingsHunkIds: ['a','x'] });
    assert.strictEqual(q.findingLink, 50, '两处发现只有一处在旅程里 → 50%');
  });
  ok('J15 人工重排比例：顺序与 AI 原样一致时不算重排', () => {
    const q = P.qualityStats(['a','b'], [], {}, { manual: true, aiOrder: ['a','b'] });
    assert.strictEqual(q.reordered, 0, '顺序没变却算成重排了');
    const q2 = P.qualityStats(['b','a'], [], {}, { manual: true, aiOrder: ['a','b'] });
    assert.strictEqual(q2.reordered, 100);
  });

  // ---------------- J16~J18 模块标注与逻辑步骤（§6.1 / §6.3） ----------------
  console.log('\n-- J16~J18 模块标注与逻辑步骤（设计 §6.1 / §6.3） --');
  const V = require(path.join(ROOT, 'app/src/engine/journeyView.js'));
  function mkJourney(nHunks, fileOf, moduleName) {
    const nodes = {}; const order = [];
    for (let i = 0; i < nHunks; i++) {
      const id = 'h' + i;
      order.push(id);
      nodes[id] = { t: '第' + i + '处', why: '为什么' + i, m: moduleName || '模块甲', f: fileOf(i), at: String(10 + i * 50) };
    }
    return { order, nodes, modules: [{ n: moduleName || '模块甲', summary: '摘要' }], knowledge: [], stats: {} };
  }
  ok('J16 模块卡带上风险 / 主链路 / 测试 / 优先级四项（§6.1 要求默认就能判断先看哪个）', () => {
    const v = V.buildView(mkJourney(4, () => 'src/core/a.js'));
    const m = v.modules[0];
    assert.ok(['high', 'mid', 'low'].includes(m.risk), 'risk 取值不对：' + m.risk);
    assert.ok(typeof m.hasTest === 'boolean');
    assert.ok(typeof m.hasMainChain === 'boolean');
    assert.ok(typeof m.priority === 'number');
    assert.ok(m.riskText && m.riskText.length >= 2);
  });
  ok('J16 纯测试模块判低风险（不该和核心业务代码并列抢注意力）', () => {
    const v = V.buildView(mkJourney(3, () => 'test/a.test.js'));
    const m = v.modules[0];
    assert.strictEqual(m.risk, 'low', '测试模块被判成 ' + m.risk);
    assert.strictEqual(m.hasTest, true);
  });
  ok('J16 风险等级沿用既有判定（角色+改动量），不另写一套文件类型规则', () => {
    // 这一条曾写过「配置+业务同改=高风险」，但既有 riskOfModule 是按角色与改动量判的，
    // 两套口径并存会互相覆盖（实测被覆盖成 low）。现在只保留一套：riskOfModule。
    const v = V.buildView(mkJourney(4, () => 'src/core/a.js'));
    const m = v.modules[0];
    assert.ok(m.riskWhy && m.riskWhy.length > 2, '风险判定必须带可解释的理由（riskWhy）');
    assert.ok(m.riskText === '高风险' || m.riskText === '中风险' || m.riskText === '低风险');
  });
  ok('J17 模块内 hunk 聚成逻辑步骤（20 处 → 不超过 10 步）', () => {
    const v = V.buildView(mkJourney(20, i => 'src/a.js'));
    const m = v.modules[0];
    assert.ok(Array.isArray(m.steps) && m.steps.length > 0, '没有 steps');
    assert.ok(m.steps.length <= 10, '步骤数 ' + m.steps.length + ' 超过 10');
  });
  ok('J17 小模块不硬拆（4 处改动不该被凑成 3 个空步骤）', () => {
    const v = V.buildView(mkJourney(4, i => 'src/a.js'));
    const m = v.modules[0];
    assert.ok(m.steps.length >= 1 && m.steps.length <= 4, '步骤数异常：' + m.steps.length);
  });
  ok('J17 步骤覆盖全部 hunk（一个都不能丢 —— 丢了用户就看不到那处改动）', () => {
    const v = V.buildView(mkJourney(20, i => 'src/a.js'));
    const m = v.modules[0];
    const all = m.steps.reduce((a, s) => a.concat(s.hunks), []);
    assert.strictEqual(all.length, m.hunks.length);
    assert.deepStrictEqual(all.slice().sort(), m.hunks.slice().sort());
  });
  ok('J18 总览页模块卡显示四项标注，模块详情用「逻辑步骤 → hunk」两级', () => {
    const html = require('fs').readFileSync(path.join(ROOT, 'app/public/journey-overview.html'), 'utf8');
    assert.ok(/mc-flags/.test(html), '模块卡没有标注区');
    assert.ok(/主链路/.test(html) && /含测试/.test(html), '缺主链路/测试标注');
    assert.ok(/class="lsteps"/.test(html) && /class="lstep"/.test(html), '缺逻辑步骤层级');
    assert.ok(/第 \$\{st\.no\} 步/.test(html) || /第 \$\{st\.no\}/.test(html), '缺「第 N 步」');
  });

  // ---------------- J19~J21 codex 复核指出的三处欠实现 ----------------
  console.log('\n-- J19~J21 复核指出的三处欠实现 --');
  ok('J19 「只重试失败批次」有独立实现（不是悄悄退化成整份重排）', () => {
    const src = require('fs').readFileSync(path.join(ROOT, 'app/src/engine/journey.js'), 'utf8');
    assert.ok(/stage === 'batch'/.test(src), '没有 batch 分支');
    assert.ok(/failedBatches/.test(src), '没有记录失败批明细');
    assert.ok(/failedBatchHunks/.test(src), '没有存失败批涉及的 hunk（下次无法精确定位）');
  });
  ok('J20 逻辑步骤保证 3~10 步（小模块按连续 hunk 拆细，拆不动时如实少给）', () => {
    // 9 处同一文件、行号连续 → 原本会切成 1 段，现在应拆到 ≥3 步
    const nodes = {}; const order = [];
    for (let i = 0; i < 9; i++) { const id = 'h' + i; order.push(id); nodes[id] = { t: 't' + i, m: 'M', f: 'src/a.js', at: String(10 + i) }; }
    const v = V.buildView({ order, nodes, modules: [{ n: 'M' }], knowledge: [], stats: {} });
    const st = v.modules[0].steps;
    assert.ok(st.length >= 3, '9 处连续改动只切出 ' + st.length + ' 步（设计要求 3~10）');
    assert.ok(st.length <= 10, '超过 10 步');
    const all = st.reduce((a, s) => a.concat(s.hunks), []);
    assert.strictEqual(all.length, 9, '拆分时丢了 hunk');
  });
  ok('J20 拆不动时如实少给（2 处改动不该硬凑成 3 步）', () => {
    const nodes = {}; const order = [];
    for (let i = 0; i < 2; i++) { const id = 'h' + i; order.push(id); nodes[id] = { t: 't' + i, m: 'M', f: 'src/a.js', at: '10' }; }
    const v = V.buildView({ order, nodes, modules: [{ n: 'M' }], knowledge: [], stats: {} });
    assert.ok(v.modules[0].steps.length <= 2, '硬凑出了不存在的步骤');
  });
  ok('J21 零分母指标返回 null（不适用），不再假装 100%', () => {
    const q = P.qualityStats([], [], {}, {});
    for (const k of ['completeness', 'hunkCoverage', 'uncategorized', 'ruleFallback', 'skipRate']) {
      assert.strictEqual(q[k], null, k + ' 在空旅程下应为 null，实际 ' + q[k]);
    }
  });
  ok('J21 有数据时指标仍是整数（null 只用于「没法算」）', () => {
    const q = P.qualityStats(['a', 'b'], [{ n: 'm', hunks: ['a', 'b'], source: 'model' }], {}, {});
    assert.strictEqual(q.hunkCoverage, 100);
    assert.ok(Number.isInteger(q.completeness));
  });

  // ---------------- J22 落盘必须带 key（真踩过的坑） ----------------
  console.log('\n-- J22 落盘 key --');
  ok('J22 saveJourney 缺 key 时抛错，不静默存到空 key（否则「已保存」但读不回来）', () => {
    const src = require('fs').readFileSync(path.join(ROOT, 'app/src/engine/journey.js'), 'utf8');
    assert.ok(/缺少 key/.test(src), '没有 key 缺失的明确报错');
    // 所有 saveJourney(...) 调用都必须带 key（跨行也要覆盖：取调用后 80 字符看有没有 key）
    const idx = [];
    let pos = 0;
    while ((pos = src.indexOf('saveJourney(', pos)) >= 0) { idx.push(pos); pos += 12; }
    const bad = [];
    for (const i of idx) {
      const seg = src.slice(i, i + 90);
      if (/async function saveJourney/.test(src.slice(Math.max(0, i - 20), i + 20))) continue;
      if (!/key/.test(seg)) bad.push(seg.split('\n')[0]);
    }
    assert.strictEqual(bad.length, 0, '有调用没传 key：' + bad.join(' | '));
  });

  const total = pass + fail;
  console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
  if (fail) { console.log('失败项：'); for (const f of failed) console.log('  - ' + f); }
  process.exit(fail ? 1 : 0);
})();
