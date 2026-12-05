// app/test/journey_view_test.js —— 旅程优化 P1：独立总览页的视图推导（O1~O15）
//
// 依据 docs/代码走读旅程优化设计方案.md §3.1 / §6.1 / §6.2 / §7.5.2 / §7.5.5 / §9.2 / §11.2
// 验收清单：tests/acceptance/journey-overview.md
//
// 断言口径（TDD 纪律）：全部写「用户能看到什么」，不写实现细节。
//   例：不测「buildChain 里 i===0 时返回了某字符串」，而测「主链路每个节点都有三问且非空」。
'use strict';
const assert = require('assert');
const path = require('path');

const APP = path.join(__dirname, '..');
const V = require(path.join(APP, 'src/engine/journeyView'));

let pass = 0, fail = 0;
const ok = (name, fn) => {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
};

/* ---------- 造数：一份「正常」产物 ----------
   四个业务模块（入口 / API / 领域 / 存储）+ 配置 + 测试 + 文档，
   节点带文件位置与导语 —— 与 normalizeJourney 的真实输出同形状。
   模块名刻意不用「API」这种会命中层级正则的词：真实产物的模块名是业务短语，
   角色判定要能只看路径就有结论（这是 §4.2 确定性分层的意义）。 */
function node(id, file, m, extra) {
  return Object.assign({ t: '第 ' + id + ' 处改动', why: '先看这里，因为后面依赖它', m, k: 'biz', f: file, at: '12' }, extra || {});
}
function makeJourney(over) {
  const nodes = {
    e1: node('e1', 'src/main.js', '读取入口'),
    e2: node('e2', 'src/cli.js', '读取入口'),
    d1: node('d1', 'src/domain/reader.js', '列读取扩展'),
    d2: node('d2', 'src/domain/reader.js', '列读取扩展'),
    s1: node('s1', 'src/storage/segment.cpp', '存储适配'),
    s2: node('s2', 'src/storage/segment.cpp', '存储适配'),
    c1: node('c1', 'conf/app.yaml', '配置项'),
    t1: node('t1', 'test/reader_test.js', '测试'),
    t2: node('t2', 'test/reader_test.js', '测试'),
    x1: node('x1', 'docs/README.md', '文档')
  };
  const j = {
    v: 1, at: '2026-12-03T10:00:00.000Z', mode: 'model', model: 'demo',
    order: ['e1', 'd1', 'e2', 'd2', 's1', 's2', 'c1', 't1', 't2', 'x1'],
    nodes,
    edges: {},
    modules: [
      { n: '读取入口', summary: '新增按段读取参数透传，保持旧调用方行为不变。' },
      { n: '列读取扩展', summary: '把整列读取改成按段读取，减少无效 IO。' },
      { n: '存储适配', summary: '把按段读取落到实际 IO 缓冲。' },
      { n: '配置项', summary: '新增段大小配置。' },
      { n: '测试', summary: '补测试覆盖读取边界。' },
      { n: '文档', summary: '补充走读说明。' }
    ],
    knowledge: [{ lv: '组件', t: 'ColumnReader', short: '列读取入口' }],
    stats: { hunks: 10, modules: 6, knowledge: 1, coversAll: true, patched: 0, degraded: null, note: '' }
  };
  return Object.assign(j, over || {});
}

/* ============================================================ */
console.log('== O1 先讲「解决什么问题」，不是先甩统计 ==');
ok('O1 第一段是问题陈述，且引用了真实的模块与处数', () => {
  const v = V.buildView(makeJourney());
  const p = v.narrative.problem;
  assert.ok(p && p.head, '没有问题陈述');
  assert.ok(/\d+\s*处/.test(p.head) || /\d+\s*个模块/.test(p.head), '问题陈述没有引用规模：' + p.head);
  assert.ok(v.narrative.sections[0] === 'problem', '章节顺序第一段不是「问题」');
});
ok('O1b 系统统计与推导结论分开：problem.metrics 是统计，goal 标明是推导', () => {
  const v = V.buildView(makeJourney());
  assert.ok(Array.isArray(v.narrative.problem.metrics) && v.narrative.problem.metrics.length >= 2, '缺少系统统计');
  assert.ok(/推导/.test(v.narrative.problem.goal), '目标没有标明「基于改动事实推导」：' + v.narrative.problem.goal);
});

console.log('\n== O2 接着讲「采用什么办法」，每步承接上一步 ==');
ok('O2 章节顺序 = 问题 → 办法 → 牵连 → 结果', () => {
  assert.deepStrictEqual(V.buildView(makeJourney()).narrative.sections,
    ['problem', 'approach', 'spillover', 'behavior']);
});
ok('O2b 办法条目 ≥1，且第 2 条起写明承接上一步', () => {
  const a = V.buildView(makeJourney()).narrative.approach;
  assert.ok(a.length >= 2, '办法条目太少：' + a.length);
  assert.strictEqual(a[0].n, 1, '编号不是从 1 开始');
  assert.ok(/承接/.test(a[1].d), '第 2 条没写承接：' + a[1].d);
});
ok('O2c 办法每条都指得回真实模块', () => {
  const v = V.buildView(makeJourney());
  const ids = new Set(v.modules.map(m => m.id));
  for (const a of v.narrative.approach) {
    assert.ok(a.links.length && a.links.every(id => ids.has(id)), '办法条目链接到了不存在的模块：' + JSON.stringify(a.links));
  }
});

console.log('\n== O3 讲清「为什么还改了其他地方」==');
ok('O3 牵连段列出非核心模块，每条有原因', () => {
  const sp = V.buildView(makeJourney()).narrative.spillover;
  assert.ok(sp.length >= 1, '没有牵连段');
  for (const x of sp) assert.ok(x.why && x.why.length >= 6, '牵连项没有原因：' + JSON.stringify(x));
});
ok('O3b 牵连项不含核心链路模块（核心已在「办法」里讲过）', () => {
  const v = V.buildView(makeJourney());
  const coreNames = new Set(v.chain.core.map(c => c.name));
  for (const x of v.narrative.spillover) assert.ok(!coreNames.has(x.t), '核心模块被重复算进牵连：' + x.t);
});

console.log('\n== O4 讲清「最终行为怎么变」==');
ok('O4 有改前 / 改后两栏，各含有序步骤与一句话总结', () => {
  const b = V.buildView(makeJourney()).narrative.behavior;
  for (const side of ['before', 'after']) {
    assert.ok(b[side] && b[side].sum, side + ' 缺总结句');
    assert.ok(Array.isArray(b[side].steps) && b[side].steps.length >= 1, side + ' 缺步骤');
    assert.ok(b[side].steps.every(s => s.t), side + ' 有步骤没有文字');
  }
  assert.notStrictEqual(b.before.sum, b.after.sum, '改前改后总结一模一样');
});
ok('O4b 行为对照明确提示「具体变化要读 Diff 确认」（不把推导说成结论）', () => {
  const b = V.buildView(makeJourney()).narrative.behavior;
  assert.ok(/Diff/.test(b.note), '缺少事实边界提示：' + b.note);
});

console.log('\n== O5 复述句 ==');
ok('O5 复述句存在且是完整句子（以句号结尾）', () => {
  const r = V.buildView(makeJourney()).narrative.recap;
  assert.ok(r && r.length >= 12, '复述句太短：' + r);
  assert.ok(/[。.]/.test(r), '复述句不是完整句子：' + r);
});
ok('O5b 复述句含因果结构（沿着…这条链路）', () => {
  const r = V.buildView(makeJourney()).narrative.recap;
  assert.ok(/链路/.test(r), '复述句没有链路结构：' + r);
});

console.log('\n== O6 主链路三问 ==');
ok('O6 主链路 ≥2 个节点，每个节点三问齐全', () => {
  const c = V.buildView(makeJourney()).chain.core;
  assert.ok(c.length >= 2, '主链路节点太少：' + c.length);
  for (const n of c) {
    assert.ok(n.what && n.what.length >= 4, '缺「做了什么」：' + n.name);
    assert.ok(n.solves && n.solves.length >= 6, '缺「解决前一步」：' + n.name);
    assert.ok(n.gives && n.gives.length >= 6, '缺「给出下一步」：' + n.name);
  }
});
ok('O6b 主链路顺序按层级（入口在存储之前），不是按改动量', () => {
  const c = V.buildView(makeJourney()).chain.core;
  const names = c.map(x => x.name);
  const iEntry = names.indexOf('读取入口');
  const iStore = names.indexOf('存储适配');
  assert.ok(iEntry >= 0 && (iStore === -1 || iEntry < iStore),
    '入口类模块没有排在存储类之前：' + names.join(' → '));
});
ok('O6c 主链路标注了「推断」而不是画成确定调用关系', () => {
  const c = V.buildView(makeJourney()).chain.core;
  assert.ok(c.every(n => n.inferred === true), '主链路节点没有标 inferred');
});

console.log('\n== O7 卡片主文案 = 改了什么 ==');
ok('O7 模块卡片主文案用模块摘要（改了什么），不是模块名', () => {
  const v = V.buildView(makeJourney());
  const core = v.chain.core[0];
  assert.ok(core.what !== core.name, '主文案等于模块名：' + core.what);
  assert.ok(/按段读取/.test(core.what) || core.what.length > core.name.length, '主文案没有讲改动：' + core.what);
});
ok('O7b 自动聚类的模块不会把「怎么来的」当成「改了什么」', () => {
  const j = makeJourney({ modules: [], nodes: {
    a: node('a', 'src/api/x.js', '未归类'), b: node('b', 'src/domain/y.js', '未归类')
  }, order: ['a', 'b'], stats: { hunks: 2, modules: 0, coversAll: true, patched: 2 } });
  const v = V.buildView(j);
  const auto = v.modules.find(m => m.auto);
  assert.ok(auto, '没有自动聚类模块');
  const c = v.chain.core.find(x => x.id === auto.id);
  if (c) assert.ok(!/自动聚合/.test(c.what), '把生成方式当成改动内容：' + c.what);
});

console.log('\n== O8 角色分组 ==');
ok('O8 四个角色按固定顺序出现，每组带模块数与处数', () => {
  const v = V.buildView(makeJourney());
  const roles = v.roles.map(r => r.role);
  const idx = roles.map(r => V.ROLE_ORDER.indexOf(r));
  assert.deepStrictEqual(idx, idx.slice().sort((a, b) => a - b), '角色分组顺序不对：' + roles.join(','));
  for (const g of v.roles) {
    assert.ok(g.count >= 1 && g.hunks >= 1, '分组缺少计数：' + g.role);
    assert.ok(g.label, '分组没有中文名：' + g.role);
  }
});
ok('O8b 测试类模块归入「验证保障」，配置/迁移归入「数据与发布」', () => {
  const v = V.buildView(makeJourney());
  const roleOf = name => (v.modules.find(m => m.name === name) || {}).role;
  assert.strictEqual(roleOf('测试'), 'verify');
  assert.strictEqual(roleOf('配置项'), 'release');
});

console.log('\n== O9 质量状态区 ==');
ok('O9 覆盖率/有标题/有导语/排序来源/规则兜底/降级/模块数 全部带单位', () => {
  const q = V.buildView(makeJourney()).quality;
  const vals = [q.coverText, q.namedText, q.whyText, q.modeText, q.ruleText, q.degradedText, q.modulesText];
  for (const s of vals) assert.ok(s && String(s).length, '质量项为空');
  assert.ok(/\/\d+\s*处/.test(q.coverText), '覆盖率没有「x/y 处」上下文：' + q.coverText);
  assert.ok(/\/\d+\s*处/.test(q.ruleText), '规则兜底没有上下文：' + q.ruleText);
  assert.ok(/\d+\s*个/.test(q.modulesText), '模块数没有单位：' + q.modulesText);
});
ok('O9b 覆盖率分母 = 全部改动处数（不能只算被模块覆盖的部分）', () => {
  const v = V.buildView(makeJourney());
  assert.strictEqual(v.quality.total, 10);
  assert.strictEqual(v.quality.covered, 10);
});
ok('O9c 降级时点名受影响模块', () => {
  // 真实降级产物：模型没给出模块划分 → 节点全部规则兜底（stats.patched 打满）
  const nodes = {
    e1: node('e1', 'src/main.js', '未归类'),
    d1: node('d1', 'src/domain/reader.js', '未归类')
  };
  const j = makeJourney({
    order: ['e1', 'd1'], nodes, modules: [], mode: 'rule',
    stats: { hunks: 2, modules: 0, coversAll: true, patched: 2, degraded: 'order-by-path' }
  });
  const q = V.buildView(j).quality;
  assert.strictEqual(q.degraded, 'order-by-path');
  assert.ok(q.affectedText && q.affectedText !== '无', '降级但没有点名受影响模块');
  assert.ok(/处/.test(q.ruleText), '规则兜底处数没有上下文');
  assert.strictEqual(q.ruleCount, 2, '规则兜底处数不对：' + q.ruleCount);
});

console.log('\n== O10 影响面 ==');
ok('O10 影响面 ≥3 项，每项带方向文字标签（不只靠颜色）', () => {
  const im = V.buildView(makeJourney()).impacts;
  assert.ok(im.length >= 3, '影响面太少：' + im.length);
  for (const x of im) {
    assert.ok(x.t && x.d, '影响项缺字段：' + JSON.stringify(x));
    assert.ok(x.dirText && x.dirText.length >= 2, '影响项没有方向文字：' + x.t);
  }
});
ok('O10b 没有测试类改动时，明确说「风险点没被固化」', () => {
  const j = makeJourney({ order: ['e1', 'd1'], nodes: {
    e1: node('e1', 'src/api/handler.js', '列读取扩展'),
    d1: node('d1', 'src/domain/reader.js', '列读取扩展')
  }, modules: [{ n: '列读取扩展', summary: '把整列读取改成按段读取。' }] });
  const im = V.buildView(j).impacts;
  const t = im.find(x => /测试/.test(x.t));
  assert.ok(t && /没被固化|人工确认/.test(t.d), '没有测试时的提示不到位：' + JSON.stringify(t));
});

console.log('\n== O11 三种阅读模式 ==');
ok('O11 快速 ⊂ 标准 ⊆ 穷尽', () => {
  const v = V.buildView(makeJourney());
  const ids = mode => V.modulesForMode(v.modules, mode, v.orderOf).map(m => m.id);
  const q = ids('quick'), s = ids('standard'), e = ids('exhaustive');
  assert.ok(q.every(id => s.includes(id)), '快速模式的模块不在标准模式里');
  assert.ok(s.every(id => e.includes(id)), '标准模式的模块不在穷尽模式里');
});
ok('O11b 快速模式至少包含全部高风险模块', () => {
  const v = V.buildView(makeJourney());
  const q = V.modulesForMode(v.modules, 'quick', v.orderOf).map(m => m.id);
  for (const m of v.modules) if (m.risk === 'high') assert.ok(q.includes(m.id), '快速模式漏了高风险模块：' + m.name);
});

console.log('\n== O12 大规模改动不许长列表 ==');
ok('O12 模块超过 30 个时折叠，但一个 hunk 都不能丢', () => {
  const order = [], nodes = {}, modules = [];
  for (let i = 0; i < 60; i++) {
    const id = 'h' + i;
    order.push(id);
    nodes[id] = node(id, 'src/m' + i + '/a.js', 'mod' + i);
    modules.push({ n: 'mod' + i, summary: '模块 ' + i + ' 的改动说明。' });
  }
  const v = V.buildView({ order, nodes, modules, stats: { hunks: 60 }, mode: 'model' });
  assert.ok(v.modules.length <= 30, '模块数没有收敛：' + v.modules.length);
  const sum = v.modules.reduce((a, m) => a + m.count, 0);
  assert.strictEqual(sum, 60, '折叠后处数对不上：' + sum);
  assert.ok(v.modules.some(m => m.collapsed), '没有折叠组');
});

console.log('\n== O13 事实边界 ==');
ok('O13 推理类区块在 inferred 清单里（前端据此标注）', () => {
  const v = V.buildView(makeJourney());
  for (const k of ['chain', 'approach', 'behavior']) assert.ok(v.inferred.includes(k), '没有标注推断：' + k);
});
ok('O13b 没有模型说明时（rule 模式）明确说「按规则推导」', () => {
  const j = makeJourney({ mode: 'rule', stats: { hunks: 10, degraded: null, coversAll: true } });
  const p = V.buildView(j).narrative.problem;
  assert.ok(/规则/.test(p.body), 'rule 模式没有说明来源：' + p.body);
  assert.ok(/规则/.test(V.buildView(j).quality.modeText), '质量区没有写规则兜底');
});

console.log('\n== O14 空态 ==');
ok('O14 没有旅程时返回 empty 且有说明，不抛异常', () => {
  for (const j of [null, {}, { order: [] }]) {
    const v = V.buildView(j);
    assert.strictEqual(v.empty, true);
    assert.ok(v.message && v.message.length > 4, '空态没有说明');
    assert.deepStrictEqual(v.modules, []);
  }
});

console.log('\n== O15 形态：窄屏 / 深色 / 节点透传 ==');
ok('O15 只透出 order 内的节点（白名单），不把整个 nodes 塞给前端', () => {
  const j = makeJourney();
  j.nodes.ghost = node('ghost', 'src/x.js', '不存在的模块');   // 不在 order 里
  const v = V.buildView(j);
  assert.ok(!v.nodes.ghost, '把不在 order 里的节点也透出去了');
  assert.strictEqual(Object.keys(v.nodes).length, j.order.length);
});
ok('O15b 每个模块都能回到它的节点原文（渲染走读步骤要用）', () => {
  const v = V.buildView(makeJourney());
  for (const m of v.modules) for (const id of m.hunks) assert.ok(v.nodes[id], '模块引用了不存在的节点：' + id);
});
ok('O15c 推荐起点存在且可点', () => {
  const v = V.buildView(makeJourney());
  assert.ok(v.start, '没有推荐起点');
  assert.ok(v.modules.some(m => m.id === v.start), '起点不在模块列表里：' + v.start);
});
ok('O15d 阅读序号连续（1..N）且未归类永远垫底', () => {
  const j = makeJourney();
  j.order.push('z1');
  j.nodes.z1 = { t: '', m: '未归类', k: 'biz', f: '' };
  const v = V.buildView(j);
  const nos = v.reading.map(m => m.readNo);
  assert.deepStrictEqual(nos, nos.map((_, i) => i + 1), '阅读序号不连续：' + nos.join(','));
  const last = v.reading[v.reading.length - 1];
  assert.strictEqual(last.name, '未归类', '未归类没有排在最后：' + last.name);
});

// ============================================================
// v2.25（用户报障，真实截图）：总览页四处举证全部渲染不出来
//   · 右侧证据栏「关联文件（0 个 / 2 处）」→ 0 个文件却有 2 处改动，自相矛盾
//   · 右侧证据栏显示「该模块的节点没有文件位置信息」
//   · 逻辑步骤头「N 处 · 0 个文件」
//   · 每条 hunk 下面的路径行空白
// 根因：normalizeJourney 构造 nodes 时**只写 t/why/m/k，从来没写 f（文件路径）**，
// 而 buildModule / buildSteps 都按 `nd.f || nd.file` 取 —— 取不到就当成"无文件"。
//
// 下面两条用例走**真实的 normalizeJourney**（不是手工构造带 f 的 node），
// 因为本文件前面所有用例都用 node() 手工塞了 f，恰好把这个 bug 掩盖了。
// ============================================================
{
  const J = require(path.join(APP, 'src/engine/journey'));
  const hunks = [
    { id: 'aa11bb22', file: 'field_guard.go', header: '@@ -0,0 +1,41 @@', diffText: '+package zap', at: 1, lines: 41 },
    { id: 'cc33dd44', file: 'field_guard.go', header: '@@ -50,3 +55,4 @@', diffText: '+x', at: 55, lines: 4 },
    { id: 'ee55ff66', file: 'field_guard_test.go', header: '@@ -0,0 +1,29 @@', diffText: '+package zap', at: 1, lines: 29 }
  ];
  const j = J.normalizeJourney({
    order: ['aa11bb22', 'cc33dd44', 'ee55ff66'], nodes: {}, edges: {},
    modules: [{ n: 'zap Field 写入校验', summary: '新增字段写入前的校验守卫。' }]
  }, hunks, {});

  ok('O16 真实 normalizeJourney 产出的节点必须带文件路径（f）', () => {
    for (const id of j.order) {
      const n = j.nodes[id] || {};
      assert.ok(n.f, '节点 ' + id + ' 缺少 f 字段（文件路径），下游举证会全部失效');
      assert.ok(/\.go$/.test(n.f), 'f 应是真实文件路径，实际：' + n.f);
    }
  });

  const v = V.buildView(j);
  ok('O17 视图里模块的 files 不为空，且「N 个文件 / M 处」不再自相矛盾', () => {
    assert.ok(v.modules.length > 0, '应有模块');
    for (const m of v.modules) {
      assert.ok(m.files.length > 0, '模块「' + m.name + '」files 为空 —— 证据栏会显示"没有文件位置信息"');
      assert.ok(m.files.length <= m.count, '文件数 ' + m.files.length + ' 不应大于改动数 ' + m.count);
      // 用户看到的正是这个矛盾：0 个文件 / 2 处
      assert.ok(!(m.count > 0 && m.files.length === 0), '出现「0 个文件却有 ' + m.count + ' 处改动」');
    }
  });

  ok('O18 逻辑步骤的 files 也不为空（步骤头「N 处 · 0 个文件」是用户看到的问题）', () => {
    for (const m of v.modules) {
      for (const st of (m.steps || [])) {
        assert.ok(st.files.length > 0, '步骤「' + st.title + '」的 files 为空');
      }
    }
  });
}

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
