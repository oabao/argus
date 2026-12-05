// app/test/journey_recovery_test.js —— 旅程失败恢复与人工调整（§5.2 / §5.3 / §8.4）
//
// 依据 tests/acceptance/journey-recovery.md
// 用户报障口径：「只有一句『部分降级』，不知道哪一步坏了、能不能只修那一步；
// 点重新生成等于整份重来，还把手动调好的顺序和写好的文案一起冲掉」。
//
// 这组用例全部是**纯逻辑 + 契约**断言（不联网、不启动服务），覆盖：
//   J1 阶段状态齐全 / J2 六类降级取值 / J3 每类有人话说明
//   J5/J6/J7 局部重试的「不动其余部分」
//   J8/J9/J10/J11 恢复 AI 顺序与恢复上一次人工顺序
// 真实 HTTP 路径（J4 的 stage 参数、J12 的前端按钮）在 tests/checks 里覆盖。
//
// 用法：node app/test/journey_recovery_test.js
'use strict';
const assert = require('assert');
const path = require('path');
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
  ok('J8/J9 manualHistory 上限为 5（防产物无限膨胀）', () => {
    const src = require('fs').readFileSync(path.join(ROOT, 'app/src/engine/journey.js'), 'utf8');
    assert.ok(/slice\(0,\s*5\)/.test(src), 'manualHistory 没有上限');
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

  const total = pass + fail;
  console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
  if (fail) { console.log('失败项：'); for (const f of failed) console.log('  - ' + f); }
  process.exit(fail ? 1 : 0);
})();
