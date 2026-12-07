// test/journey_align_test.js —— 「模块划分覆盖率」回归测试（v2.30.3）
//
// 背景（真实 MR 8593ab16b1fa31b5，65 处改动）：
//   骨架给了 6 个中文语义模块名，但**填肉提示词里从来没下发过这份清单**（只有一句
//   「m 写所属模块名，尽量沿用骨架里已有的模块名」—— 模型根本看不到清单，规则不可满足）；
//   填肉于是自己起名/留空，alignModules 又只能用「名字相等 / 互相包含 / 文件路径含模块名」对齐，
//   中文语义名不可能出现在 Java 路径里 → 53/65 个节点落到目录兜底，
//   而 dirKeyOf 分组 >8 时整体退化到一级目录（fe/be），最后 normalizeModules 用
//   「本次改动涉及该模块的若干处代码」把简介补成一句零信息量的空话，
//   且不标 source/auto → 总览页把它当「模型划分」渲染。
//
// 本文件守四件事：
//   T1 每一次填肉调用都必须带上模块名清单（分批时是 11 次独立调用，漏一批就白改）
//   T2 清单外的模块名不许「静默变成模型模块」，且覆盖率低必须如实标 partial
//   T3 目录兜底模块必须打标（source:'rule' + auto:true）且简介带事实，不许出现零信息量文案
//   T5 长模块名不产生「hunks 为空的幽灵模块」（模块名 / 节点 m 必须同一口径）
//
// 运行：node test/journey_align_test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const J = require('../src/engine/journey');
const P = require('../src/engine/journeyPipeline');

let pass = 0;
let fail = 0;
async function ok(name, fn) {
  try {
    await fn();
    pass++;
    console.log('  ✓ ' + name);
  } catch (e) {
    fail++;
    console.log('  ✗ ' + name + ' —— ' + (e.message || e));
  }
}

/* ---------------- 测试辅助 ---------------- */

function memArtifacts() {
  let mem = null;
  return {
    current: () => mem,
    loadReview: async () => (mem == null ? null : JSON.parse(JSON.stringify(mem))),
    saveReview: async (k, s) => { mem = JSON.parse(JSON.stringify(s)); }
  };
}

// nFiles 个文件各 1 处改动（hunk 数 === nFiles）；文件都在 src/ 下 → 目录兜底键恒为 'src'
function makeRepo(nFiles) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-align-'));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t'
  };
  const git = (...a) => execFileSync('git', a, { cwd: tmp, stdio: 'pipe', env });
  fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
  const names = [];
  for (let i = 0; i < nFiles; i++) {
    const n = 'f' + String(i).padStart(3, '0') + '.js';
    names.push(n);
    fs.writeFileSync(path.join(tmp, 'src', n), `function f${i}() {\n  return 1;\n}\nmodule.exports = { f${i} };\n`);
  }
  git('init', '-q', '-b', 'main');
  git('add', '.'); git('commit', '-q', '-m', 'init');
  git('checkout', '-q', '-b', 'feature');
  for (let i = 0; i < nFiles; i++) {
    fs.writeFileSync(path.join(tmp, 'src', names[i]),
      `function f${i}() {\n  return 2;\n}\nmodule.exports = { f${i} };\n`);
  }
  git('add', '.'); git('commit', '-q', '-m', 'change all');
  git('checkout', '-q', 'main');
  return tmp;
}

/**
 * 假模型：按提示词里的标记分流（离线，不联网）。
 * @param {object} o
 *   o.modules      骨架给的模块（数组，原样回）
 *   o.meatModule   填肉时节点写的 m（字符串或 (id,i)=>string）
 */
function fakeModel(o) {
  const cfg = o || {};
  const st = { meatPrompts: [], meatCalls: 0, skeletonCalls: 0, allPrompts: [] };
  const modules = Array.isArray(cfg.modules) ? cfg.modules : [{ n: '入口与工具函数', summary: '本次改动集中在入口与工具函数。' }];
  const llm = {
    loadSettings: () => ({ model: 'fake-model', apiKey: 'k' }),
    resolveLLM: () => ({ model: 'fake-model', endpoint: 'http://x', apiKey: 'k' }),
    llmChat: async (msgs) => {
      const text = msgs.map(m => m.content).join('\n');
      st.allPrompts.push(text);
      const ids = [...new Set([...text.matchAll(/\[HUNK_ID\] ([0-9a-z]{8})/g)].map(m => m[1]))];
      if (text.includes('只补「基础知识」')) {                       // ④ 补料（本测试尽量不触发）
        return JSON.stringify({ knowledge: [], modules: [] });
      }
      if (text.includes('请只对这')) {                              // ① 文件级骨架
        st.skeletonCalls++;
        const files = [...new Set([...text.matchAll(/\[FILE\] (\S+)/g)].map(m => m[1]))];
        return JSON.stringify({ files, modules, knowledge: [] });
      }
      if (text.includes('只排本批内部的阅读顺序')) {                  // ② 批内骨架
        return JSON.stringify({ order: ids });
      }
      if (text.includes('必须全部出现在 order 里')) {                 // ② 单次骨架
        st.skeletonCalls++;
        return JSON.stringify({
          order: ids,
          modules,
          knowledge: [{
            lv: '概念', t: '模块作用域', short: '模块顶层声明的绑定',
            why: '读懂导出即需', where: 'src/f000.js:1'
          }]
        });
      }
      // ③ 填肉：本文件关注的就是这条提示词
      st.meatCalls++;
      st.meatPrompts.push(text);
      const nodes = {};
      ids.forEach((id, i) => {
        const m = typeof cfg.meatModule === 'function' ? cfg.meatModule(id, i) : (cfg.meatModule == null ? modules[0].n : cfg.meatModule);
        nodes[id] = { t: '第 ' + (i + 1) + ' 处改动', why: '按调用链顺序读它', m };
      });
      return JSON.stringify({ nodes, edges: {} });
    }
  };
  return { llm, state: st };
}

async function runJourney(repo, fake) {
  const art = memArtifacts();
  const jr = J.createJourney({ artifacts: art, llm: fake.llm, agent: null, queue: { on: () => {} } });
  const logs = [];
  const ctx = { report: l => logs.push(l), touch: () => {}, isCanceled: () => false };
  await jr.handler(
    { payload: { repo, base: 'main', target: 'feature', key: 'k'.repeat(16) } },
    ctx
  );
  return { journey: art.current().journey, logs, view: art.current() };
}

(async () => {
  console.log('模块划分 / 兜底打标 回归测试（v2.30.3）');

  /* ---------------- T1：每一批填肉都必须带模块名清单 ---------------- */
  console.log('\n-- T1 填肉提示词必须带模块名清单（分批时每一批都要带） --');
  await ok('T1 8 处改动 → 至少 2 批填肉，每一批的提示词都含【可用模块名】与模块名原文', async () => {
    const repo = makeRepo(8);
    const fake = fakeModel({
      modules: [{ n: '入口与工具函数', summary: '本次改动集中在入口与工具函数。' }],
      meatModule: '入口与工具函数'
    });
    const { journey, logs } = await runJourney(repo, fake);

    assert.ok(fake.state.meatCalls >= 2,
      'BATCH_SIZE=6、8 处改动应至少分 2 批填肉，实际 ' + fake.state.meatCalls + ' 批（日志：' + logs.join(' | ') + '）');
    for (let i = 0; i < fake.state.meatPrompts.length; i++) {
      const p = fake.state.meatPrompts[i];
      assert.ok(p.includes('【可用模块名】'), '第 ' + (i + 1) + ' 批填肉缺少【可用模块名】段');
      assert.ok(p.includes('入口与工具函数'), '第 ' + (i + 1) + ' 批填肉没带上模块名原文');
      assert.ok(!/尽量沿用骨架里已有的模块名/.test(p),
        '第 ' + (i + 1) + ' 批仍在用「尽量沿用」这种不可满足的软约束（清单没下发时模型无从遵守）');
    }
    // 端到端：模型照抄了清单 → 不该再出现目录兜底模块
    const names = (journey.modules || []).map(m => m.n);
    assert.deepStrictEqual(names, ['入口与工具函数'], '应只有模型给定的模块，实际 ' + JSON.stringify(names));
    const m0 = journey.modules[0];
    assert.strictEqual(m0.source, 'model', '模型模块必须标 source:model');
    assert.strictEqual((m0.hunks || []).length, journey.order.length,
      '模型模块应覆盖全部 ' + journey.order.length + ' 处，实际 ' + (m0.hunks || []).length);
    assert.ok(!journey.stats.degradedKinds.includes('module-fallback'),
      '全部节点都落进模型模块时不该报 module-fallback，实际 ' + JSON.stringify(journey.stats.degradedKinds));
  });

  await ok('T1b 骨架没给模块时，提示词要明说「给空字符串、不要自己编」', async () => {
    const repo = makeRepo(2);
    const fake = fakeModel({ modules: [], meatModule: '' });
    await runJourney(repo, fake);
    assert.ok(fake.state.meatCalls >= 1, '应当有填肉调用');
    const p = fake.state.meatPrompts[0];
    assert.ok(p.includes('【本次没有可用模块名】'), '没有模块时应给出明确分支，实际提示词缺该段');
    assert.ok(/空字符串/.test(p), '应要求 m 给空字符串而不是自己编');
  });

  /* ---------------- T2：清单外的名字不许静默变成模型模块 ---------------- */
  console.log('\n-- T2 清单外的模块名 + 覆盖率低 → 如实标 partial，不许静默「变成模型模块」 --');
  await ok('T2 填肉全写清单外的 src → 目录兜底模块必须是 rule，stage 必须 partial', async () => {
    const repo = makeRepo(8);
    const fake = fakeModel({
      modules: [{ n: '入口与工具函数', summary: '本次改动集中在入口与工具函数。' }],
      meatModule: 'src'                       // 故意越界：清单里只有「入口与工具函数」
    });
    const { journey, logs } = await runJourney(repo, fake);
    const mods = journey.modules || [];
    const srcMod = mods.find(m => m.n === 'src');
    assert.ok(srcMod, '8 处改动都在 src/ 下，应有目录兜底模块 src；实际 ' + JSON.stringify(mods.map(m => m.n)));
    assert.strictEqual(srcMod.source, 'rule', '目录兜底模块必须标 source:rule');
    assert.strictEqual(srcMod.auto, true, '目录兜底模块必须标 auto:true（前端据此显示「按目录聚合」）');
    const modelMod = mods.find(m => m.n === '入口与工具函数');
    assert.ok(modelMod, '模型给的模块名仍要保留（如实展示「给了但没归入」）');
    assert.deepStrictEqual(modelMod.hunks, [], '没有节点归入的模型模块不许伪造 hunks');
    assert.strictEqual(modelMod.source, 'model', '模型给的模块仍算 model（不是它变成了兜底）');

    const st = (journey.stages && journey.stages.moduleCluster) || {};
    assert.notStrictEqual(st.status, 'success',
      '0/8 个节点落进模型模块，moduleCluster 不能报 success（日志：' + logs.join(' | ') + '）');
    assert.ok(/归入|未对上/.test(String(st.reason || '')), 'partial 原因要说清「多少归入了」，实际：' + st.reason);
  });

  /* ---------------- T3：兜底模块打标 + 简介带事实 ---------------- */
  console.log('\n-- T3 兜底模块：打标 + 简介带事实（禁止零信息量文案） --');
  await ok('T3 目录兜底模块的简介必须带处数/文件数/文件名，且不含「若干」这种空话', async () => {
    const nodes = {
      a: { m: 'fe', f: 'fe/fe-core/src/main/java/A.java' },
      b: { m: 'fe', f: 'fe/fe-core/src/main/java/B.java' },
      c: { m: 'JDBC Catalog 列类型映射', f: 'fe/fe-core/src/main/java/C.java' }
    };
    const mods = J.normalizeModules([{ n: 'JDBC Catalog 列类型映射', summary: '把类型映射收拢到基类。' }], nodes);

    for (const m of mods) {
      assert.ok(!/若干/.test(String(m.summary || '')),
        '模块「' + m.n + '」的简介仍是零信息量文案：' + m.summary);
      assert.ok(String(m.summary || '').length >= 8, '模块「' + m.n + '」的简介过短：' + m.summary);
    }

    const fe = mods.find(m => m.n === 'fe');
    assert.ok(fe, '应有目录兜底模块 fe');
    assert.strictEqual(fe.source, 'rule', 'fe 必须标 source:rule');
    assert.strictEqual(fe.auto, true, 'fe 必须标 auto:true');
    assert.ok(/2 处改动/.test(fe.summary), '简介要说明处数，实际：' + fe.summary);
    assert.ok(/2 个文件/.test(fe.summary), '简介要说明文件数，实际：' + fe.summary);
    assert.ok(/A\.java|B\.java/.test(fe.summary), '简介要带上主要文件名，实际：' + fe.summary);
    assert.deepStrictEqual((fe.hunks || []).sort(), ['a', 'b'], 'fe 应只含 a、b');

    const jdbc = mods.find(m => m.n === 'JDBC Catalog 列类型映射');
    assert.strictEqual(jdbc.source, 'model', '模型模块不能被打成 rule');
    assert.strictEqual(jdbc.auto, undefined, '模型模块不该带 auto');

    // 未归类永远不能变成模块（§4.4 显式展示，不静默分组）
    const mods2 = J.normalizeModules([], { x: { m: '未归类', f: 'a/b.js' } });
    assert.deepStrictEqual(mods2.map(m => m.n), [], '未归类不许被补成模块');
  });

  await ok('T3b ruleFallback 指标必须反映真实兜底比例（原来恒为 0，等于没有报警）', async () => {
    const nodes = {};
    const order = [];
    for (let i = 0; i < 5; i++) {
      const id = 'h' + i;
      order.push(id);
      nodes[id] = { m: i < 2 ? '真模块' : 'be', f: 'be/src/x' + i + '.cpp' };
    }
    const mods = J.normalizeModules([{ n: '真模块', summary: '本次改动收拢了执行器绑定。' }], nodes);
    const q = P.qualityStats(order, mods, {
      moduleCluster: { status: 'partial' }, nodeText: { status: 'success' }
    }, {});
    assert.strictEqual(q.ruleFallback, 60,
      '3/5 个节点按目录兜底 → ruleFallback 应为 60，实际 ' + q.ruleFallback);
  });

  /* ---------------- T5：长模块名不产生幽灵模块 ---------------- */
  console.log('\n-- T5 长模块名（>24 字）不许产生 hunks 为空的幽灵模块 --');
  await ok('T5 30 字模块名 → 恰好 1 个模块且 hunks 非空，名字不被截断', async () => {
    const long = 'FE 函数注册与类型系统 与 百分位聚合函数扩展支持名';
    assert.ok(long.length > 24, '测试前提：名字要超过旧上限 24 字，实际 ' + long.length);
    const mods = J.normalizeModules([{ n: long, summary: '把 percentile_cont 的类型声明与聚合实现接上。' }],
      { x: { m: long, f: 'fe/a/B.java' } });
    assert.strictEqual(mods.length, 1, '不该出现「截断名 + 原名」两个模块，实际 ' + JSON.stringify(mods.map(m => m.n)));
    assert.strictEqual(mods[0].n, long, '模块名不该被截断');
    assert.deepStrictEqual(mods[0].hunks, ['x'], 'hunhes 必须回填到唯一那个模块上');
  });

  await ok('T5b 超长模块名（>上限）在「模块名 / 节点 m」两侧按同一口径截断，仍能归组', async () => {
    const long = 'x'.repeat(80);
    const j = J.normalizeJourney(
      { order: ['a'], nodes: { a: { t: '读这里', m: long } }, modules: [{ n: long, summary: '本次改动收拢了注入点。' }], knowledge: [] },
      [{ id: 'a', file: 'src/a.js', header: '@@ -1,1 +1,2 @@', diffText: '+x', lines: ['+x'] }],
      { mode: 'model', model: 'x' }
    );
    const m = (j.modules || [])[0];
    assert.ok(m, '应有 1 个模块');
    assert.strictEqual(m.n.length, J.MODULE_N_MAX, '模块名应截到 MODULE_N_MAX，实际 ' + m.n.length);
    assert.deepStrictEqual(m.hunks, ['a'],
      '节点 m 与模块名必须同一口径截断后才能归组，实际 hunks=' + JSON.stringify(m.hunks));
    assert.strictEqual(j.nodes.a.m, m.n, '节点 m 与模块名必须完全一致');
  });

  /* ---------------- T6：阶段来源不许被覆盖成 model ---------------- */
  console.log('\n-- T6 moduleCluster 阶段的来源必须如实（agent 做的不能被记成 model） --');
  // 分两层断言：
  //   ① 机制层：markStage 是合并更新，不传 source 就保留旧值（这是实现依赖的前提）
  //   ② 调用点：journey.js 里那条 partial 记录**不能传 source**
  // 只断言①会假通过 —— 改回硬写 source:'model' 时①照样绿（我踩过）。
  await ok('T6a markStage 是合并更新：不传 source 会保留原值', async () => {
    const { createPipeline } = require('../src/engine/journeyPipeline');
    const p = createPipeline();
    p.markStage('moduleCluster', { status: 'success', source: 'agent' });
    p.markStage('moduleCluster', { status: 'partial', reason: '只有 1/8 个节点归入' });
    assert.strictEqual(p.stages.moduleCluster.status, 'partial');
    assert.strictEqual(p.stages.moduleCluster.source, 'agent', 'source 应保留 agent');
    assert.ok(/1\/8/.test(String(p.stages.moduleCluster.reason || '')));
  });

  await ok('T6b journey.js 的那条 partial 记录不许硬写 source（否则 agent 的活记成 model）', async () => {
    const fs = require('fs');
    const src = fs.readFileSync(path.join(__dirname, '..', 'src/engine/journey.js'), 'utf8');
    // 找出所有「status: 'partial' ... reason: why」的 moduleCluster 调用，断言其中没有 source
    const calls = [...src.matchAll(/markStage\(\s*'moduleCluster'\s*,\s*\{[^}]*\}/g)].map(m => m[0]);
    assert.ok(calls.length > 0, '应能找到 moduleCluster 的 markStage 调用');
    const bad = calls.filter(c => /status:\s*'partial'/.test(c) && /source:/.test(c));
    assert.strictEqual(bad.length, 0,
      '记录 partial 时不应传 source（要保留上方记的真实来源）；违规调用：' + JSON.stringify(bad));
  });

  console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
