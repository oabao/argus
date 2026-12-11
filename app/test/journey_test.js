// test/journey_test.js —— v2.14.0「代码走读旅程」后端契约测试（零依赖）
// 覆盖：kind 判定（契约 §3）/ normalizeJourney 补齐丢弃（§1）/ gapInfo（§4）/ validateOrder（§6）
//       无模型确定性降级（§4）/ 人工顺序保护（§2）/ 组件知识缓存按仓库隔离（§4）
//       路由层响应形状（§6：GET 空态、progress 脏 id、order 非法排列、generate 入队）
// 运行：node test/journey_test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const {
  createJourney, classifyKind, normalizeJourney, gapInfo, validateOrder, missingJourneyStages, moduleOf, sortByPath,
  // v2.15.36 输出容错（模型/agent 的 JSON 被截断、键名被改写时的兜底）
  pickIds, salvageOrder, resolveHunkKey, normalizeNodesPayload
} = require('../src/engine/journey');
// v2.24（§9.1）：where 引用校验的纯函数入口
const { normalizeKnowledge } = require('../src/engine/journey');

let pass = 0, fail = 0;
async function ok(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + (e.message || e)); }
}

// ---- 测试辅助 ----
function hunk(id, file, at, header, lines) {
  return {
    id, file, at,
    header: header || `@@ -${at},3 +${at},4 @@`,
    diffText: (lines || ['+x']).join('\n'),
    lines: lines || ['+x']
  };
}

function memArtifacts(initial) {
  let mem = initial;
  return {
    current: () => mem,
    loadReview: async () => (mem == null ? null : JSON.parse(JSON.stringify(mem))),
    saveReview: async (k, s) => { mem = JSON.parse(JSON.stringify(s)); }
  };
}

// 迷你仓库：一个 main 提交 + 一个 feature 提交（跨 2 个文件、含测试文件，保证 hunk 数 > 1）
function makeRepo() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-journey-'));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t'
  };
  const git = (...a) => execFileSync('git', a, { cwd: tmp, stdio: 'pipe', env });
  fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'README.md'), '# demo\n');
  fs.writeFileSync(path.join(tmp, 'src', 'app.js'), 'function run() {\n  return 1;\n}\n');
  git('init', '-q', '-b', 'main');
  git('add', '.'); git('commit', '-q', '-m', 'init');
  git('checkout', '-q', '-b', 'feature');
  fs.writeFileSync(path.join(tmp, 'src', 'app.js'), 'function run() {\n  // 入口\n  return 2;\n}\nmodule.exports = { run };\n');
  fs.writeFileSync(path.join(tmp, 'src', 'util.js'), 'const id = x => x;\nmodule.exports = { id };\n');
  git('add', '.'); git('commit', '-q', '-m', 'feat');
  git('checkout', '-q', 'main');
  return tmp;
}

// 大仓库：nFiles 个文件各 1 处改动（hunk 数 === nFiles），用来复现「169 处改动」的真实规模
function makeBigRepo(nFiles) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-journey-big-'));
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
    fs.writeFileSync(path.join(tmp, 'src', names[i]), `function f${i}() {\n  return 2;\n}\nmodule.exports = { f${i} };\n`);
  }
  git('add', '.'); git('commit', '-q', '-m', 'change all');
  git('checkout', '-q', 'main');
  return tmp;
}

// 假模型（不联网）：按提示词里的标记区分「文件级骨架 / 批内骨架 / 填肉 / 补知识点」，
// truncateOver 模拟「一次要求太多 id 就被 max_tokens 截断」。
function fakeModel(opts) {
  const o = opts || {};
  const state = { calls: 0, stage1: 0, stage2: 0, single: 0, meat: 0, patch: 0, truncated: 0, maxIdsPerCall: 0, prompts: [] };
  const order = o.modelOrder || (xs => xs.slice().reverse());
  const llm = {
    loadSettings: () => ({ model: o.model || 'fake-model', apiKey: o.apiKey || 'k' }),
    resolveLLM: () => ({ model: o.model || 'fake-model', endpoint: 'http://x', apiKey: o.apiKey || 'k' }),
    llmChat: async (msgs) => {
      state.calls++;
      const text = msgs.map(m => m.content).join('\n');
      state.prompts.push(text);
      const ids = [...new Set([...text.matchAll(/\[HUNK_ID\] ([0-9a-z]{8})/g)].map(m => m[1]))];
      state.maxIdsPerCall = Math.max(state.maxIdsPerCall, ids.length);
      if (o.truncateOver && ids.length > o.truncateOver) {
        // 模拟截断：JSON 停在半个字符串上（没有收尾的 }）
        state.truncated++;
        return '{"order":["' + ids.slice(0, Math.floor(ids.length / 2)).join('","') + '","';
      }
      if (o.alwaysGarbage) return o.alwaysGarbage;
      if (text.includes('只补「基础知识」')) {                 // 补知识点（v2.15.12）
        state.patch++;
        return JSON.stringify({ knowledge: o.patchKnowledge || [], modules: [] });
      }
      if (text.includes('请只对这')) {                       // 阶段一：文件级
        state.stage1++;
        const files = [...new Set([...text.matchAll(/\[FILE\] (\S+)/g)].map(m => m[1]))];
        return JSON.stringify({
          files: order(files),
          modules: [{ n: 'src', summary: '本次改动集中在 src 目录下的多个文件。' }],
          knowledge: []
        });
      }
      if (text.includes('只排本批内部的阅读顺序')) {            // 阶段二：批内
        state.stage2++;
        if (Array.isArray(o.failStage2) && o.failStage2.includes(state.stage2)) return '算了，我先不排了。';
        return JSON.stringify({ order: order(ids) });
      }
      if (text.includes('必须全部出现在 order 里')) {           // 单次骨架（改动少时的旧路径）
        state.single++;
        return JSON.stringify({
          order: order(ids),
          modules: [{ n: 'src', summary: '本次改动集中在 src 目录。' }],
          knowledge: []
        });
      }
      state.meat++;                                          // 填肉
      const nodes = {};
      for (const id of ids) nodes[id] = o.nodeFor ? o.nodeFor(id) : { t: '这一处改动 ' + id, why: '按调用链顺序读它', m: 'src' };
      return JSON.stringify({ nodes, edges: {} });
    }
  };
  return { llm, state };
}

// 「基础知识为空」这组的假模型：骨架/填肉/补料各自可配，用调用计数判断「补了几次」
function knowledgeModel(opts) {
  const o = opts || {};
  const st = { calls: 0, stage1: 0, stage2: 0, skeleton: 0, meat: 0, patch: 0 };
  const llm = {
    loadSettings: () => ({ model: o.model || 'fake-model', apiKey: o.apiKey || 'k' }),
    resolveLLM: () => ({ model: o.model || 'fake-model', endpoint: 'http://x', apiKey: o.apiKey || 'k' }),
    llmChat: async (msgs) => {
      st.calls++;
      const text = msgs.map(m => m.content).join('\n');
      const ids = [...new Set([...text.matchAll(/\[HUNK_ID\] ([0-9a-z]{8})/g)].map(m => m[1]))];
      if (text.includes('只补「基础知识」')) {                   // 补料
        st.patch++;
        if (o.patchGarbage) return o.patchGarbage;
        return JSON.stringify({ knowledge: o.patchKnowledge || [], modules: o.patchModules || [] });
      }
      if (text.includes('请只对这')) {                          // 阶段一：文件级
        st.stage1++;
        const files = [...new Set([...text.matchAll(/\[FILE\] (\S+)/g)].map(m => m[1]))];
        return JSON.stringify({ files, modules: [], knowledge: [] });
      }
      if (text.includes('只排本批内部的阅读顺序')) {              // 阶段二：批内
        st.stage2++;
        if (Array.isArray(o.failStage2) && o.failStage2.includes(st.stage2)) return '这一批我先不排了。';
        return JSON.stringify({ order: ids.slice().reverse() });
      }
      if (text.includes('必须全部出现在 order 里')) {             // 单次骨架
        st.skeleton++;
        if (o.skeletonGarbage) return o.skeletonGarbage;
        return JSON.stringify(Object.assign({ order: ids.slice().reverse() }, o.skeleton || {}));
      }
      st.meat++;                                               // 填肉
      const nodes = {};
      for (const id of ids) nodes[id] = { t: '第 ' + id + ' 处', why: '按调用链顺序读', m: o.meatModule || 'src' };
      return JSON.stringify({ nodes, edges: {} });
    }
  };
  return { llm, state: st };
}

(async () => {
  console.log('代码走读旅程（v2.14.0）契约测试');

  // ---------- 1. classifyKind：契约 §3 每个分支 ----------
  await ok('classifyKind：test（目录 / *.test.* / test_*.py）', () => {
    assert.strictEqual(classifyKind('src/__tests__/a.js', null), 'test');
    assert.strictEqual(classifyKind('pkg/fixtures/x.json', null), 'test');
    assert.strictEqual(classifyKind('src/a.test.js', null), 'test');
    assert.strictEqual(classifyKind('src/a.spec.tsx', null), 'test');
    assert.strictEqual(classifyKind('tests/test_order.py', null), 'test');
    assert.strictEqual(classifyKind('svc/order_test.go', null), 'test');
  });

  await ok('classifyKind：doc / style / config（含 VERSION、Dockerfile、CI）', () => {
    assert.strictEqual(classifyKind('docs/a.md', null), 'doc');
    assert.strictEqual(classifyKind('a.rst', null), 'doc');
    assert.strictEqual(classifyKind('styles/a.scss', null), 'style');
    assert.strictEqual(classifyKind('a.css', null), 'style');
    assert.strictEqual(classifyKind('VERSION', null), 'config');
    assert.strictEqual(classifyKind('config.yaml', null), 'config');
    assert.strictEqual(classifyKind('Dockerfile', null), 'config');
    assert.strictEqual(classifyKind('.github/workflows/ci.yml', null), 'config');
    assert.strictEqual(classifyKind('a.properties', null), 'config');
  });

  await ok('classifyKind：comment（该 hunk 全部变更行都是注释）', () => {
    assert.strictEqual(classifyKind('src/a.js', hunk('id1', 'src/a.js', 1, null, ['+// 说明', '-// 旧说明'])), 'comment');
    assert.strictEqual(classifyKind('src/a.js', hunk('id2', 'src/a.js', 1, null, ['+  /* 块注释 */'])), 'comment');
    assert.strictEqual(classifyKind('src/a.py', hunk('id3', 'src/a.py', 1, null, ['+# 注释', '+# 再来一行'])), 'comment');
    assert.strictEqual(classifyKind('src/a.sql', hunk('id4', 'src/a.sql', 1, null, ['+-- sql 注释'])), 'comment');
    assert.strictEqual(classifyKind('a.html', hunk('id5', 'a.html', 1, null, ['+<!-- 注释 -->'])), 'comment');
    assert.strictEqual(classifyKind('src/a.js', hunk('id6', 'src/a.js', 1, null, ['+* 续行注释'])), 'comment');
  });

  await ok('classifyKind：biz（有代码行就不是 comment；路径不命中任何规则）', () => {
    assert.strictEqual(classifyKind('src/a.js', hunk('id7', 'src/a.js', 1, null, ['+// 注释', '+run();'])), 'biz');
    assert.strictEqual(classifyKind('src/a.js', hunk('id8', 'src/a.js', 1, null, ['+const x = 1;'])), 'biz');
    assert.strictEqual(classifyKind('src/a.js', null), 'biz');
    // 优先级：tests 目录里的 .md 仍算 test（表格顺序，取第一个命中）
    assert.strictEqual(classifyKind('tests/readme.md', null), 'test');
  });

  // ---------- 2. normalizeJourney：严格 1:1 ----------
  const hunks5 = [
    hunk('aaaaaaaa', 'src/b.js', 10, '@@ -8,3 +10,4 @@ run()', ['+// a', '+run();']),
    hunk('bbbbbbbb', 'src/a.js', 30, '@@ -28,3 +30,4 @@', ['+const y = 2;']),
    hunk('cccccccc', 'src/a.js', 80, '@@ -78,3 +80,4 @@', ['+const z = 3;']),
    hunk('dddddddd', 'docs/x.md', 1, '@@ -0,0 +1,2 @@', ['+# 文档']),
    hunk('eeeeeeee', 'VERSION', 1, '@@ -1 +1 @@', ['+2.14.0'])
  ];
  const allIds = hunks5.map(h => h.id);

  await ok('normalizeJourney：模型漏 2 个 id → 补齐、stats.patched===2、coversAll===true', () => {
    const raw = {
      order: ['aaaaaaaa', 'bbbbbbbb', 'cccccccc'],   // 漏了 dddddddd / eeeeeeee
      nodes: { aaaaaaaa: { t: '入口', why: '先看入口', m: 'src' }, bbbbbbbb: { t: 'x', why: '', m: 'src' }, cccccccc: { t: 'y', why: '', m: 'src' } },
      edges: {},
      modules: [{ n: 'src', summary: '给 src 加两处改动' }],
      knowledge: []
    };
    const j = normalizeJourney(raw, hunks5, { mode: 'model', model: 'm1' });
    assert.strictEqual(j.order.length, 5, 'order 必须补齐到 5');
    assert.strictEqual(j.stats.coversAll, true);
    assert.strictEqual(j.stats.patched, 2, '补了 2 个节点，patched 应为 2，实际 ' + j.stats.patched);
    for (const id of allIds) assert.ok(j.order.includes(id), '缺 id ' + id);
    // 补齐的节点：m 未归类、k 由服务端判定、t 来自 header
    assert.strictEqual(j.nodes.dddddddd.m, '未归类');
    assert.strictEqual(j.nodes.dddddddd.k, 'doc');
    assert.ok(j.nodes.eeeeeeee.t.length > 0, '补齐节点必须有标题');
    assert.strictEqual(j.nodes.eeeeeeee.k, 'config');
    // 补齐顺序：按「文件路径 + 行号」→ VERSION < docs/x.md
    assert.deepStrictEqual(j.order.slice(3), ['eeeeeeee', 'dddddddd']);
    // 模型给的节点保留，k 由服务端算（a.js 有代码行 → biz）
    assert.strictEqual(j.nodes.aaaaaaaa.t, '入口');
    assert.strictEqual(j.nodes.aaaaaaaa.k, 'biz');
  });

  await ok('normalizeJourney：模型多给 2 个 id → 丢弃（order / nodes / edges 都不留）', () => {
    const raw = {
      order: [...allIds, 'ffffffff', '00000000'],
      nodes: {
        aaaaaaaa: { t: 'A', why: 'w', m: 'src' }, bbbbbbbb: { t: 'B', why: 'w', m: 'src' },
        cccccccc: { t: 'C', why: 'w', m: 'src' }, dddddddd: { t: 'D', why: 'w', m: 'docs' },
        eeeeeeee: { t: 'E', why: 'w', m: 'src' },
        ffffffff: { t: '伪造', why: 'w', m: 'src' }
      },
      edges: { bbbbbbbb: '跨文件', ffffffff: '伪造' },
      modules: [{ n: 'src', summary: 's' }, { n: '不存在的模块', summary: 's' }],
      knowledge: []
    };
    const j = normalizeJourney(raw, hunks5, {});
    assert.deepStrictEqual(j.order.slice().sort(), allIds.slice().sort(), '多余 id 必须被丢弃');
    assert.strictEqual(j.order.length, 5);
    assert.ok(!j.nodes.ffffffff, '越界节点的文案不能落盘');
    assert.ok(!j.edges.ffffffff, '越界 edges 必须丢弃');
    assert.strictEqual(j.stats.patched, 0, '模型给全了就不算补齐，实际 ' + j.stats.patched);
    // v2.15.37：模型给的模块**不再**因为没有节点引用就被丢掉（实测 6 个模块被过滤成 0，
    // 用户看到「没有模块划分」，可模型明明给了）。被引用的排前面，没引用的保留在后面。
    assert.strictEqual(j.stats.modules, 3, '模型给的 2 个 + 节点引用了但没给 summary 的 docs 补 1 条，实际 ' + j.stats.modules);
    assert.strictEqual(j.modules[0].n, 'src', '被节点引用的模块排最前');
    assert.ok(j.modules.some(m => m.n === '不存在的模块'), '未被引用的模块保留在末尾');
    // 第一个节点没有「前一节点」→ 跳过说明无意义
    assert.ok(!j.edges.aaaaaaaa);
  });

  await ok('normalizeJourney：order 有重复 → 去重后补齐，仍覆盖全部且无重复', () => {
    const raw = {
      order: ['aaaaaaaa', 'bbbbbbbb', 'bbbbbbbb', 'aaaaaaaa', 'cccccccc'],
      nodes: {}, edges: {}, modules: [], knowledge: []
    };
    const j = normalizeJourney(raw, hunks5, {});
    assert.strictEqual(j.order.length, 5);
    assert.strictEqual(new Set(j.order).size, 5, '不能有重复 id');
    assert.strictEqual(j.stats.coversAll, true);
    assert.strictEqual(j.stats.patched, 5, '5 个节点都没给文案 → 全部属补齐');
    // 全部补齐时 m 统一「未归类」，k 仍按文件类型判定
    assert.strictEqual(j.nodes.aaaaaaaa.m, '未归类');
  });

  await ok('normalizeJourney：knowledge 归一化（≤6 条、full 每节截断、非组件不带 arch）', () => {
    const knowledge = Array.from({ length: 8 }, (_, i) => ({
      lv: i === 0 ? '组件' : '概念', t: 'K' + i, short: 's'.repeat(100),
      full: [['定义', 'x'.repeat(400)]], arch: ['A', 'B', 'C', 'D', 'E'], why: 'w', where: 'a:1', link: 'l'
    }));
    const j = normalizeJourney({ order: allIds, nodes: {}, edges: {}, modules: [], knowledge }, hunks5, {});
    assert.strictEqual(j.knowledge.length, 6, 'knowledge 上限 6 条');
    assert.strictEqual(j.knowledge[0].short.length, 40, 'short 截到 40 字');
    assert.strictEqual(j.knowledge[0].full[0][1].length, 150, 'full 每节截到 150 字');
    assert.strictEqual(j.knowledge[0].arch.length, 4, 'arch 上限 4 层');
    assert.strictEqual(j.knowledge[1].arch, undefined, '非组件类不带 arch');
  });

  // v2.24（设计文档 §9.1「路径是否引用真实模块和 hunk」）：
  // knowledge.where 以前原样照抄模型输出 —— 模型幻觉一个仓库里没有的路径时，
  // 界面「在代码里」就指向不存在的文件（用户会当事实点进去）。
  // 口径：只认本次 diff 里真实出现的文件；对不上摘掉 where，知识点本身保留。
  await ok('normalizeJourney（§9.1）：where 指向 diff 里的真实文件 → 保留（忽略行号/相对路径/仅文件名）', () => {
    const mk = w => ({ lv: '概念', t: 'T' + w, short: 's', full: [['定义', 'd']], why: 'w', where: w });
    const j = normalizeJourney({
      order: allIds, nodes: {}, edges: {}, modules: [],
      knowledge: [mk('src/a.js:30'), mk('a.js:80'), mk('src/b.js')]
    }, hunks5, {});
    assert.strictEqual(j.knowledge.length, 3, '三条都应保留（知识点本身成立）');
    assert.strictEqual(j.knowledge[0].where, 'src/a.js:30', '全路径 + 行号：保留（行号不参与比对）');
    assert.strictEqual(j.knowledge[1].where, 'a.js:80', '只写文件名且在 diff 里：保留');
    assert.strictEqual(j.knowledge[2].where, 'src/b.js', '无行号：保留');
  });

  await ok('normalizeJourney（§9.1）：where 指向不存在的路径 → 摘掉 where，但不删知识点', () => {
    const j = normalizeJourney({
      order: allIds, nodes: {}, edges: {}, modules: [],
      knowledge: [
        { lv: '概念', t: '幻觉路径', short: 's', full: [['定义', 'd']], why: 'w', where: 'src/不存在.js:12' },
        { lv: '概念', t: '另一个', short: 's', full: [['定义', 'd']], why: 'w', where: 'com/foo/Bar.java:1' }
      ]
    }, hunks5, {});
    assert.strictEqual(j.knowledge.length, 2, '知识点不能因为路径对不上就整条丢掉');
    assert.strictEqual(j.knowledge[0].where, '', '不存在的路径必须摘掉（不能让界面指向幻觉文件）');
    assert.strictEqual(j.knowledge[1].where, '', '同上：完全无关的路径也摘掉');
    assert.strictEqual(j.knowledge[0].t, '幻觉路径', '其余字段原样保留');
  });

  await ok('normalizeJourney（§9.1）：没有 diff 上下文（hunkFiles 为空）时不误伤 where', () => {
    // 纯函数被单独调用（例如单测/离线重排）时拿不到 hunks —— 此时不做校验，避免把对的路径也摘掉
    const k = normalizeKnowledge([{ lv: '概念', t: 'X', short: 's', full: [['定义', 'd']], why: 'w', where: 'src/a.js:1' }]);
    assert.strictEqual(k.length, 1);
    assert.strictEqual(k[0].where, 'src/a.js:1', '无上下文时保留原值（宁保留不误删）');
  });

  // ---------- 3. gapInfo：契约 §4 的阈值 ----------
  await ok('gapInfo：同文件 41 行 → need，39 行 → 不需要，跨文件 → need', () => {
    const a = { file: 'src/a.js', at: 100 };
    assert.deepStrictEqual(gapInfo(a, { file: 'src/a.js', at: 141 }), { crossFile: false, lineGap: 41, need: true });
    assert.deepStrictEqual(gapInfo(a, { file: 'src/a.js', at: 139 }), { crossFile: false, lineGap: 39, need: false });
    assert.deepStrictEqual(gapInfo(a, { file: 'src/a.js', at: 140 }), { crossFile: false, lineGap: 40, need: false });
    const cross = gapInfo(a, { file: 'src/b.js', at: 101 });
    assert.strictEqual(cross.crossFile, true);
    assert.strictEqual(cross.need, true, '跨文件一律需要跳过说明');
    assert.strictEqual(gapInfo(null, a).need, false);
  });

  // ---------- 4. validateOrder：必须是排列 ----------
  await ok('validateOrder：合法排列 true；缺 id / 多 id / 重复 / 非数组 → false', () => {
    assert.strictEqual(validateOrder(['c', 'a', 'b'], ['a', 'b', 'c']), true);
    assert.strictEqual(validateOrder(['c', 'a'], ['a', 'b', 'c']), false, '缺 id 应 false');
    assert.strictEqual(validateOrder(['c', 'a', 'b', 'd'], ['a', 'b', 'c']), false, '多 id 应 false');
    assert.strictEqual(validateOrder(['a', 'a', 'b'], ['a', 'b', 'c']), false, '重复应 false');
    assert.strictEqual(validateOrder(null, ['a']), false);
    assert.strictEqual(validateOrder([], []), true, '空集空序也是合法排列');
  });

  await ok('moduleOf：一级目录，根目录文件归「根目录」', () => {
    assert.strictEqual(moduleOf('src/a/b.js'), 'src');
    assert.strictEqual(moduleOf('a.js'), '根目录');
  });

  // ---------- 5. 无模型确定性降级（QA 端到端就用这条） ----------
  const repo = makeRepo();
  await ok('Q5 完整生成和 node-text 都只算有效导语；missing 只发缺导语的一处，补齐后零调用', async () => {
    const payload = { repo, base: 'main', target: 'feature', key: 'node-coverage' };
    const progress = [];
    const ctx = { report: msg => progress.push(msg), touch() {}, isCanceled: () => false };
    const art = memArtifacts(null);
    let missingId, repaired = false;
    const fake = fakeModel({ patchKnowledge: [{ t: '接口', short: '约定' }],
      nodeFor: id => id === missingId && !repaired ? { m: 'src' } : { t: id, m: 'src', why: '入口先处理请求' } });
    const engine = createJourney({ artifacts: art, llm: fake.llm });
    const ids = engine.collectHunks(payload).map(h => h.id);
    assert.equal(ids.length, 2);
    missingId = ids[0];
    for (const stage of ['full', 'node-text']) {
      progress.length = 0;
      await engine.handler({ payload: { ...payload, stage } }, ctx);
      const j = art.current().journey;
      assert.ok(progress.some(msg => msg.includes('导语 1/2')));
      assert.equal(j.stages.nodeText.status, 'partial');
      assert.equal(j.stats.quality.nodeRate, 50);
      assert.ok(j.stats.degradedKinds.includes('node-text-fallback'));
      assert.deepStrictEqual(j.stages.nodeText.failedUnits, ['hunk:' + missingId]);
      assert.deepStrictEqual(missingJourneyStages(j, ids), ['node-text']);
    }
    repaired = true;
    const start = fake.state.calls;
    await engine.handler({ payload: { ...payload, stage: 'missing' } }, ctx);
    assert.equal(fake.state.calls - start, 1);
    assert.ok(fake.state.prompts.at(-1).includes(missingId) && !fake.state.prompts.at(-1).includes(ids[1]));
    const j = art.current().journey;
    assert.equal(j.stages.nodeText.status, 'success');
    assert.equal(j.stats.quality.nodeRate, 100);
    await engine.handler({ payload: { ...payload, stage: 'missing' } }, ctx);
    assert.equal(fake.state.calls - start, 1);
  });

  await ok('missing 在同一任务修复所需阶段，正常导语、模块、人工顺序与历史保留', async () => {
    const payload = { key: 'repair-missing', repo, base: 'main', target: 'feature', stage: 'missing' };
    const ctx = { report() {}, touch() {}, isCanceled: () => false };
    const knowledge = [{ t: '接口', short: '调用约定' }];
    const fake = fakeModel({ patchKnowledge: knowledge });
    const art = memArtifacts(null);
    const engine = createJourney({ artifacts: art, llm: fake.llm });
    const ids = engine.collectHunks(payload, ctx).map(h => h.id);
    assert.deepStrictEqual(missingJourneyStages(null, ids), ['full']);
    await engine.handler({ payload }, ctx);
    assert.ok(fake.state.single && fake.state.meat, '无旅程应完成初次生成');
    const base = art.current().journey;
    base.knowledge = knowledge;
    base.manual = { order: [...ids].reverse(), at: 'manual time' };
    base.manualHistory = [{ order: ids }];
    base.stages.moduleCluster.status = 'success';
    base.stats.degradedKinds = [];
    assert.deepStrictEqual(missingJourneyStages(base, ids), []);
    const counts = () => [fake.state.single, fake.state.patch, fake.state.meat];
    async function repair(change, want, countsWanted) {
      const j = JSON.parse(JSON.stringify(base));
      change(j);
      await art.saveReview(payload.key, { journey: j });
      assert.deepStrictEqual(missingJourneyStages(j, ids), want);
      const before = counts();
      const start = fake.state.prompts.length;
      await engine.handler({ payload }, ctx);
      assert.deepStrictEqual(counts().map((v, i) => v - before[i]), countsWanted);
      const out = art.current().journey;
      assert.deepStrictEqual(out.manual, base.manual);
      assert.deepStrictEqual(out.manualHistory, base.manualHistory);
      assert.deepStrictEqual(out.nodes[ids[0]], base.nodes[ids[0]]);
      assert.deepStrictEqual(missingJourneyStages(out, ids), []);
      return { out, prompts: fake.state.prompts.slice(start) };
    }
    await repair(() => {}, [], [0, 0, 0]);
    await repair(j => { delete j.order; }, ['file-order'], [1, 0, 0]);
    await repair(j => { j.stats.degraded = 'order-by-path'; }, ['file-order'], [1, 0, 0]);
    await repair(j => { j.knowledge = []; }, ['module'], [0, 1, 0]);
    const moduleModel = fake.llm.llmChat;
    fake.llm.llmChat = async msgs => {
      const raw = await moduleModel(msgs);
      if (msgs.at(-1).content.includes('只补「基础知识」')) return JSON.stringify({ modules: base.modules, knowledge });
      return raw;
    };
    await repair(j => { j.modules = []; }, ['module'], [0, 1, 0]);
    const node = await repair(j => { j.nodes[ids[1]].why = ' '; }, ['node-text'], [0, 0, 1]);
    assert.ok(!node.prompts[0].includes(ids[0]) && node.prompts[0].includes(ids[1]));
    assert.deepStrictEqual(node.out.order, base.order);
    const outsideBatch = { ...base, stats: { ...base.stats, degraded: 'partial-order', failedBatchHunks: [ids[1]] } };
    assert.deepStrictEqual(missingJourneyStages(outsideBatch, [ids[0]], new Set([ids[1]])), []);
    const batch = await repair(j => {
      j.stats.degraded = 'partial-order';
      j.stats.failedBatchHunks = [ids[1]];
      j.stats.batches = { total: 2, ok: 1, failed: 1 };
      j.knowledge = [];
      j.nodes[ids[1]].why = '';
    }, ['batch', 'module', 'node-text'], [1, 1, 1]);
    assert.ok(!batch.prompts[0].includes(ids[0]) && !batch.prompts[2].includes(ids[0]));
  });

  await ok('降级：llm 无 apiKey 且 agent 未开启 → 按路径排序，coversAll、degraded=no-llm', async () => {
    const art = memArtifacts(null);
    let handler = null;
    createJourney({
      artifacts: art,
      llm: {
        loadSettings: () => ({}),
        resolveLLM: () => { throw new Error('未配置模型 API Key（右上角设置）'); },
        llmChat: async () => { throw new Error('降级路径不应调用模型'); }
      },
      agent: null,
      queue: { on: (t, h) => { if (t === 'journey') handler = h; } }
    });
    if (!handler) throw new Error('journey handler 未注册');
    const logs = [];
    await handler({ payload: { repo, base: 'main', target: 'feature', key: 'k'.repeat(16) } },
      { report: l => logs.push(l), touch: () => {}, isCanceled: () => false });
    const store = art.current();
    assert.ok(store && store.journey, 'store.journey 必须写入；日志：' + logs.join(' | '));
    const j = store.journey;
    assert.strictEqual(j.stats.degraded, 'no-llm');
    assert.strictEqual(j.stats.coversAll, true, '降级也要覆盖全部改动');
    // 来源必须真实：没有模型参与就不能标成 model（前端会把 mode 当来源展示）
    assert.strictEqual(j.mode, 'rule', '无模型降级时 mode 必须是 rule，实际 ' + j.mode);
    assert.ok(j.order.length >= 2, '至少 2 处改动，实际 ' + j.order.length);
    assert.strictEqual(j.order.length, Object.keys(j.nodes).length, '节点数必须等于顺序长度');
    assert.deepStrictEqual(j.knowledge, [], '降级不给知识点');
    assert.strictEqual(j.v, 1);
    // 顺序 = 文件路径 + 行号
    const files = j.order.map(id => j.nodes[id] && id);
    assert.ok(files.length === j.order.length);
    const at = j.order.map(id => j.nodes[id]);
    for (const n of at) assert.ok(n.t.length > 0, '降级节点必须有标题（header 提炼）');
    assert.ok(logs.some(l => l.includes('降级') || l.includes('文件路径')), '进度里要说清降级：' + logs.join(' | '));
    // 模块名用一级目录
    assert.ok(Object.values(j.nodes).every(n => n.m && n.m !== ''), '每个节点都要有模块名');
    // 不破坏 store 其它字段
    assert.ok(store.hunks && typeof store.hunks === 'object');
  });

  // ---------- 6. 人工顺序保护（契约 §2） ----------
  await ok('人工顺序：store 里有 manual 且 payload 未带 overwriteManual → 生成后 manual 仍在', async () => {
    const art = memArtifacts(null);
    let handler = null;
    createJourney({
      artifacts: art,
      llm: { loadSettings: () => ({}), resolveLLM: () => { throw new Error('no key'); }, llmChat: async () => '' },
      agent: null,
      queue: { on: (t, h) => { if (t === 'journey') handler = h; } }
    });
    const key = 'k'.repeat(16);
    // 先跑一次拿到真实 order，再模拟用户拖动后保存的 manual
    const ctx = { report: () => {}, touch: () => {}, isCanceled: () => false };
    await handler({ payload: { repo, base: 'main', target: 'feature', key } }, ctx);
    const first = art.current().journey.order.slice();
    const manual = { order: first.slice().reverse(), at: new Date().toISOString() };
    const cur = art.current();
    cur.journey.manual = manual;
    await art.saveReview(key, cur);

    const logs = [];
    await handler({ payload: { repo, base: 'main', target: 'feature', key, force: true } },
      { report: l => logs.push(l), touch: () => {}, isCanceled: () => false });
    const after = art.current();
    assert.ok(after.journey.manual, 'manual 必须保留');
    assert.deepStrictEqual(after.journey.manual.order, manual.order, 'manual.order 不能被重新生成覆盖');
    assert.ok(logs.some(l => l.includes('已保留人工顺序')), '进度里要明确说保留：' + logs.join(' | '));
    assert.ok(after.journey.order.length === first.length, 'order 本身仍要重新生成');
  });

  await ok('人工顺序：非 force 的普通重新生成同样不覆盖 manual（口径与 force 无关）', async () => {
    const art = memArtifacts(null);
    let handler = null;
    createJourney({
      artifacts: art,
      llm: { loadSettings: () => ({}), resolveLLM: () => { throw new Error('no key'); }, llmChat: async () => '' },
      agent: null,
      queue: { on: (t, h) => { if (t === 'journey') handler = h; } }
    });
    const key = 'm'.repeat(16);
    const ctx = { report: () => {}, touch: () => {}, isCanceled: () => false };
    await handler({ payload: { repo, base: 'main', target: 'feature', key } }, ctx);
    const manual = { order: art.current().journey.order.slice().reverse(), at: new Date().toISOString() };
    const cur = art.current();
    cur.journey.manual = manual;
    await art.saveReview(key, cur);
    // 不带 force
    const logs = [];
    await handler({ payload: { repo, base: 'main', target: 'feature', key } },
      { report: l => logs.push(l), touch: () => {}, isCanceled: () => false });
    const after = art.current();
    assert.ok(after.journey.manual, '非 force 也必须保留 manual');
    assert.deepStrictEqual(after.journey.manual.order, manual.order);
    assert.ok(logs.some(l => l.includes('已保留人工顺序')), '日志应说明保留：' + logs.join(' | '));
  });

  // ---------- 5b. 模型路径（假 llm）：骨架顺序被采纳、填肉漏项被补齐 ----------
  await ok('模型路径：骨架的逆序被采纳，填肉漏 1 个 → 补齐且 coversAll 仍为 true', async () => {
    const art = memArtifacts(null);
    let calls = 0;
    let skeletonIds = [];
    const llm = {
      loadSettings: () => ({}),
      resolveLLM: () => ({ model: 'fake-model', endpoint: 'http://x', apiKey: 'k' }),
      llmChat: async (msgs) => {
        calls++;
        const text = msgs.map(m => m.content).join('\n');
        const ids = [...new Set([...text.matchAll(/\[HUNK_ID\] ([0-9a-f]{8})/g)].map(m => m[1]))];
        if (calls === 1) {
          skeletonIds = ids.slice().reverse();               // 故意逆序：验证「采纳模型的逻辑顺序」
          return JSON.stringify({
            order: skeletonIds,
            modules: [{ n: 'src', summary: '给 src 加两处改动' }],
            knowledge: [{ lv: '概念', t: '模块作用域', short: '模块顶层声明的绑定', why: '读懂导出即需', where: 'src/app.js:1' }]
          });
        }
        const nodes = {};
        ids.forEach((id, i) => { if (i === 0) return; nodes[id] = { t: '第 ' + i + ' 步', why: '要先看懂前一步', m: 'src' }; });
        return JSON.stringify({ nodes, edges: {} });        // 故意漏掉本批第一个 id
      }
    };
    const jr = createJourney({ artifacts: art, llm, agent: null, queue: { on: () => {} } });
    const hunks = jr.collectHunks({ repo, base: 'main', target: 'feature' }, { report: () => {} });
    assert.ok(hunks.length >= 2, '仓库应有多处改动');
    const logs = [];
    await jr.handler({ payload: { repo, base: 'main', target: 'feature', key: 'k'.repeat(16) } },
      { report: l => logs.push(l), touch: () => {}, isCanceled: () => false });
    const j = art.current().journey;
    assert.strictEqual(j.stats.degraded, null, '模型可用时不应降级；日志：' + logs.join(' | '));
    assert.strictEqual(j.mode, 'model');
    assert.strictEqual(j.model, 'fake-model');
    assert.strictEqual(j.stats.coversAll, true);
    assert.deepStrictEqual(j.order, skeletonIds, '顺序必须采纳骨架给出的逻辑顺序');
    assert.strictEqual(j.stats.patched, 1, '填肉漏 1 个 → patched 应为 1，实际 ' + j.stats.patched);
    assert.strictEqual(j.knowledge.length, 1);
    assert.strictEqual(j.modules.length, 1);
    assert.ok(logs.some(l => l.includes('校验补齐 1')), '进度里要报补齐数量：' + logs.join(' | '));
  });

  // ---------- 5c. 组件知识缓存：按仓库隔离 ----------
  await ok('组件知识缓存：按 repoHash 隔离，A 仓库的描述不会喂给 B 仓库', async () => {
    const crypto = require('crypto');
    const kbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-kbtech-'));
    const art = memArtifacts(null);
    art.kbDir = kbDir;                                     // 与 LocalFsArtifactStore 同形
    art.repoHash = (r) => crypto.createHash('sha1').update(path.resolve(r)).digest('hex').slice(0, 12);
    const repoB = makeRepo();

    const prompts = [];
    const llm = {
      loadSettings: () => ({}),
      resolveLLM: () => ({ model: 'fake-model', endpoint: 'http://x', apiKey: 'k' }),
      llmChat: async (msgs) => {
        const text = msgs.map(m => m.content).join('\n');
        const ids = [...new Set([...text.matchAll(/\[HUNK_ID\] ([0-9a-f]{8})/g)].map(m => m[1]))];
        if (text.includes('必须全部出现在 order 里')) {      // 骨架提示词
          prompts.push(text);
          return JSON.stringify({
            order: ids,
            modules: [{ n: 'src', summary: '本次给 src 加改动。' }],
            knowledge: [{ lv: '组件', t: 'Redis', short: '内存键值库，常做缓存与会话存储', where: 'src/app.js:1' }]
          });
        }
        const nodes = {};
        ids.forEach((id, i) => { nodes[id] = { t: '第 ' + (i + 1) + ' 步', why: '按链路顺序读', m: 'src' }; });
        return JSON.stringify({ nodes, edges: {} });
      }
    };
    const jr = createJourney({ artifacts: art, llm, agent: null, queue: { on: () => {} } });
    const ctx = { report: () => {}, touch: () => {}, isCanceled: () => false };

    // A 仓库第一次生成 → 写入 kbDir/<hashA>/tech/redis.md
    await jr.handler({ payload: { repo, base: 'main', target: 'feature', key: 'a'.repeat(16) } }, ctx);
    const hashA = art.repoHash(repo);
    const fileA = path.join(kbDir, hashA, 'tech', 'redis.md');
    assert.ok(fs.existsSync(fileA), '应按 repoHash 落盘：' + fileA);
    assert.ok(fs.readFileSync(fileA, 'utf8').includes('Redis'), '缓存文件里应有组件名');

    // B 仓库生成 → 写自己的目录，且读回的缓存里不含 A 的描述
    await jr.handler({ payload: { repo: repoB, base: 'main', target: 'feature', key: 'b'.repeat(16) } }, ctx);
    const hashB = art.repoHash(repoB);
    assert.notStrictEqual(hashA, hashB, '两个仓库的 repoHash 必须不同');
    assert.ok(fs.existsSync(path.join(kbDir, hashB, 'tech', 'redis.md')), 'B 仓库应写自己的文件');
    const promptB = prompts[prompts.length - 1];
    assert.ok(!promptB.includes('已有组件描述'), 'B 仓库首次生成不该命中缓存（也不能读到 A 的）：');
    assert.ok(!promptB.includes('内存键值库'), 'A 仓库的组件描述不能出现在 B 仓库的提示词里');

    // A 仓库第二次生成 → 命中自己的缓存并沿用
    await jr.handler({ payload: { repo, base: 'main', target: 'feature', key: 'c'.repeat(16) } }, ctx);
    const promptA2 = prompts[prompts.length - 1];
    assert.ok(promptA2.includes('已有组件描述'), 'A 仓库二次生成应命中缓存：');
    assert.ok(promptA2.includes('Redis') && promptA2.includes('内存键值库'), '应读回自己缓存的描述');
    // 两个仓库互不覆盖
    assert.strictEqual(fs.readdirSync(path.join(kbDir, hashA, 'tech')).length, 1);
    assert.strictEqual(fs.readdirSync(path.join(kbDir, hashB, 'tech')).length, 1);

    fs.rmSync(kbDir, { recursive: true, force: true });
    fs.rmSync(repoB, { recursive: true, force: true });
  });

  // ---------- 5d. 骨架分批：改动很多时必须真的排出逻辑顺序（「重新生成永远没用」的修复） ----------
  // 用户截图：169 处改动 → 抽屉写「169/169 全覆盖」「本地规则（无模型）」「逻辑顺序生成失败」，
  // 点右上角「重新生成」重试多次结果完全一样。
  // 根因：骨架把 169 个 id 塞进**一次**调用，模型必然漏 id 或输出被 max_tokens 截断 → 解析失败 →
  // 按路径降级；重试是同一个必然失败的调用，所以「重试没用」是结构性的。
  // 修复：超过 SKELETON_BATCH（默认 60，可用 CRG_SKELETON_BATCH 覆盖）就拆成
  // 「先排文件 → 再排文件内」，每批 ≤ 阈值；某批失败只影响该批，并把原因写进 stats.note。
  const BIG_N = 169;
  const envBatch = process.env.CRG_SKELETON_BATCH;
  delete process.env.CRG_SKELETON_BATCH;          // 本组用例按默认阈值（60）行为断言
  const bigRepo = makeBigRepo(BIG_N);
  const BIG_KEY = 'G'.repeat(16);
  const bigRun = async (llm) => {
    const art = memArtifacts(null);
    const jr = createJourney({ artifacts: art, llm, agent: null, queue: { on: () => {} } });
    const hunks = jr.collectHunks({ repo: bigRepo, base: 'main', target: 'feature' }, { report: () => {} });
    const logs = [];
    await jr.handler({ payload: { repo: bigRepo, base: 'main', target: 'feature', key: BIG_KEY } },
      { report: l => logs.push(l), touch: () => {}, isCanceled: () => false });
    return { art, hunks, logs, j: art.current().journey, pathOrder: sortByPath(hunks).map(h => h.id) };
  };

  await ok('骨架分批：169 处 + 模型一次只吃得下 ≤60 个 id → 仍排出逻辑顺序（不是按路径）', async () => {
    const { llm, state } = fakeModel({ truncateOver: 60, model: 'fake-small' });
    const { hunks, logs, j, pathOrder } = await bigRun(llm);
    assert.strictEqual(hunks.length, BIG_N, '前置：应有 ' + BIG_N + ' 处改动，实际 ' + hunks.length);
    assert.strictEqual(j.order.length, BIG_N, '必须覆盖全部 ' + BIG_N + ' 处；日志：' + logs.join(' | '));
    assert.strictEqual(j.stats.coversAll, true, '日志：' + logs.join(' | '));
    assert.ok(j.stats.degraded === null || j.stats.degraded === 'partial-order',
      '不应整体降级成 order-by-path，实际 ' + j.stats.degraded);
    assert.notDeepStrictEqual(j.order, pathOrder, '顺序必须是模型排的逻辑顺序，不能等于纯路径顺序');
    assert.ok(hunks.length > 60, '前置：改动数必须超过单批阈值，否则打不中根因');
    // 修好后每批都 ≤ 60，所以那条「超了就截断」的假模型一次都没被打中（这正是修复的意义）
    assert.ok(state.maxIdsPerCall <= 60, '任何一次调用都不该要求超过 60 个 id，实际 ' + state.maxIdsPerCall);
    assert.strictEqual(state.truncated, 0, '分批后不该再触发截断（截断次数 ' + state.truncated + '）');
    assert.ok(state.stage1 >= 1 && state.stage2 >= 2, '应走「先排文件 + 多批文件内」：' + JSON.stringify(state));
    // 逐处说明也要到位（这些节点不是服务端补齐的）
    assert.ok(j.order.every(id => j.nodes[id] && j.nodes[id].why), '每个节点都该有逐处导语');
    assert.strictEqual(j.stats.patched, 0, '模型给全了就不该有补齐，实际 ' + j.stats.patched);
    assert.strictEqual(j.stats.batches.failed, 0, '不应有失败批：' + JSON.stringify(j.stats.batches));
    assert.ok(j.stats.batches.total >= 3, '169 处应至少拆成 3 批，实际 ' + JSON.stringify(j.stats.batches));
    assert.strictEqual(j.stats.note, '', '没失败就不该写原因，实际：' + j.stats.note);
  });

  await ok('骨架全失败：degraded=order-by-path 且 stats.note 说清真正原因（不再静默）', async () => {
    const { llm } = fakeModel({ alwaysGarbage: '抱歉，我无法完成这个任务。' });
    const { j, pathOrder } = await bigRun(llm);
    assert.strictEqual(j.stats.degraded, 'order-by-path', '全失败应按代码顺序，实际 ' + j.stats.degraded);
    assert.ok(j.stats.note && j.stats.note.length > 0, 'note 不能为空（旧版就是这里静默）');
    assert.ok(/不是合法 JSON/.test(j.stats.note), 'note 要说清是 JSON 不合法，实际：' + j.stats.note);
    assert.ok(j.stats.note.length <= 200, 'note 上限 200 字，实际 ' + j.stats.note.length);
    assert.deepStrictEqual(j.order, pathOrder, '全失败时顺序退化为「文件路径 + 行号」');
    // 来源不说谎：模型参与过（虽然失败）→ mode 仍是 model，不能写成 rule/no-model
    assert.strictEqual(j.mode, 'model', '模型参与过就不能标成 rule，实际 ' + j.mode);
    assert.ok(j.model, 'model 名要带出来（前端要展示到底是谁失败了）');
    assert.ok(j.stats.batches.failed > 0, '失败批数要记账：' + JSON.stringify(j.stats.batches));
  });

  await ok('骨架产出不可用（order 全是非法 id）：skeleton-invalid + note 说清，batches 记一次失败批', async () => {
    // 记账口径：单批路径与分批路径必须一致 —— 分批里「该批 id 全非法」算失败批，
    // 单批里「产出不可用」也必须算失败批，否则拿 batches.failed>0 当信号的人会漏判。
    const art = memArtifacts(null);
    const llm = {
      loadSettings: () => ({ model: 'fake-model' }),
      resolveLLM: () => ({ model: 'fake-model', apiKey: 'k' }),
      llmChat: async (msgs) => {
        const text = msgs.map(m => m.content).join('\n');
        if (text.includes('必须全部出现在 order 里')) return '{"order":[],"modules":[],"knowledge":[]}';
        return JSON.stringify({ nodes: {}, edges: {} });
      }
    };
    const jr = createJourney({ artifacts: art, llm, agent: null, queue: { on: () => {} } });
    await jr.handler({ payload: { repo, base: 'main', target: 'feature', key: 'S'.repeat(16) } },
      { report: () => {}, touch: () => {}, isCanceled: () => false });
    const j = art.current().journey;
    assert.strictEqual(j.stats.degraded, 'skeleton-invalid', '实际 ' + j.stats.degraded);
    assert.ok(/没有一个能对上的改动 id/.test(j.stats.note), 'note 要说清是 id 非法，实际：' + j.stats.note);
    assert.deepStrictEqual(j.stats.batches, { total: 1, ok: 0, failed: 1 },
      '产出不可用必须记成失败批（与分批路径同口径），实际 ' + JSON.stringify(j.stats.batches));
    assert.strictEqual(j.mode, 'model', '模型参与过就不是 rule，实际 ' + j.mode);
  });

  await ok('骨架不分批：≤60 处仍是一次骨架调用（旧行为完全不变）', async () => {
    const art = memArtifacts(null);
    const { llm, state } = fakeModel({});
    const jr = createJourney({ artifacts: art, llm, agent: null, queue: { on: () => {} } });
    const logs = [];
    await jr.handler({ payload: { repo, base: 'main', target: 'feature', key: 'K'.repeat(16) } },
      { report: l => logs.push(l), touch: () => {}, isCanceled: () => false });
    const j = art.current().journey;
    assert.strictEqual(state.stage1, 0, '不该走文件级阶段');
    assert.strictEqual(state.stage2, 0, '不该走批内阶段');
    assert.strictEqual(state.single, 1, '骨架应只调用一次（单次路径），实际 ' + state.single);
    assert.ok(state.prompts[0].includes('必须全部出现在 order 里'), '单次骨架提示词保持原样');
    assert.strictEqual(j.stats.batches.total, 1, '单批记账：' + JSON.stringify(j.stats.batches));
    assert.strictEqual(j.stats.batches.failed, 0, '单批不该有失败：' + JSON.stringify(j.stats.batches));
    assert.strictEqual(j.stats.degraded, null, '日志：' + logs.join(' | '));
    assert.strictEqual(j.stats.note, '', '成功时 note 必须是空串');
    assert.strictEqual(state.calls, 3, '2 处改动 = 1 次骨架 + 1 次填肉 + 1 次补知识点（骨架只回了 order），实际 ' + state.calls);
  });

  await ok('骨架分批：只有 1 批失败 → degraded=partial-order（其余批照常排，note 说清哪批）', async () => {
    // v2.15.37 起批内失败会重试一次：这里让第 2 批的**两次**调用都失败，才是真的「这一批失败」
    const { llm, state } = fakeModel({ failStage2: [2, 3] });
    const { j, pathOrder } = await bigRun(llm);
    // 批数由 SKELETON_BATCH 决定（v2.15.37 起默认 20，不再写死 60）：批数 + 失败那批重试 1 次
    const perNow = require('../src/engine/journey').skeletonBatchLimit();
    const expectCalls = Math.ceil(BIG_N / perNow) + 1;
    assert.strictEqual(state.stage2, expectCalls, perNow + ' 处/批 → ' + Math.ceil(BIG_N / perNow) + ' 批 + 1 次重试，实际 ' + state.stage2);
    assert.strictEqual(j.stats.degraded, 'partial-order', '部分失败应标 partial-order，实际 ' + j.stats.degraded);
    assert.strictEqual(j.stats.batches.failed, 1, '失败批数：' + JSON.stringify(j.stats.batches));
    // batches 记「批次」不记「调用次数」：失败那批重试 1 次仍算同一批（stage2 已单独断言 4 次调用）
    assert.strictEqual(j.stats.batches.total, 1 + Math.ceil(BIG_N / perNow), '1 次文件级 + 若干批内批：' + JSON.stringify(j.stats.batches));
    assert.strictEqual(j.order.length, BIG_N, '顺序仍必须完整覆盖');
    assert.ok(/1 批失败/.test(j.stats.note), 'note 要说清失败批数，实际：' + j.stats.note);
    assert.ok(j.stats.note.length <= 200, 'note 上限 200 字，实际 ' + j.stats.note.length);
    // 该批按代码顺序：整体顺序不该等于纯路径顺序（其余两批仍是模型的逻辑顺序）
    assert.notDeepStrictEqual(j.order, pathOrder);
  });

  await ok('骨架分批的组批规则：整文件成批、单文件超阈值按 hunk 顺序切块', () => {
    const { groupByFile, planInnerBatches, skeletonBatchLimit, SKELETON_BATCH } = require('../src/engine/journey');
    const mk = (file, id) => ({ id, file, at: 1 });
    // a.js 2 处、b.js 1 处、big.js 5 处（阈值 3 → big.js 必须切块）
    const list = [mk('a.js', 'a1'), mk('a.js', 'a2'), mk('b.js', 'b1')]
      .concat([1, 2, 3, 4, 5].map(i => mk('big.js', 'g' + i)));
    const groups = groupByFile(list);
    assert.deepStrictEqual(groups.map(g => g.file), ['a.js', 'b.js', 'big.js'], '文件顺序 = 首次出现顺序');
    assert.deepStrictEqual(groups.map(g => g.hunks.length), [2, 1, 5]);
    const batches = planInnerBatches(list, 3);
    assert.deepStrictEqual(batches.map(b => b.map(h => h.id)),
      [['a1', 'a2', 'b1'], ['g1', 'g2', 'g3'], ['g4', 'g5']], '跨文件小碎块合成一批，大文件按 hunk 顺序切');
    // 每批都不超过阈值
    for (const b of batches) assert.ok(b.length <= 3, '批大小不得超过阈值：' + b.length);
    // 阈值可被环境变量覆盖（测试就靠它逼出分批路径）
    assert.strictEqual(skeletonBatchLimit(), SKELETON_BATCH, '默认阈值');
    process.env.CRG_SKELETON_BATCH = '7';
    assert.strictEqual(skeletonBatchLimit(), 7, '环境变量可覆盖');
    process.env.CRG_SKELETON_BATCH = 'abc';
    assert.strictEqual(skeletonBatchLimit(), SKELETON_BATCH, '非法值落回默认');
    delete process.env.CRG_SKELETON_BATCH;
    assert.strictEqual(skeletonBatchLimit(), SKELETON_BATCH);
  });

  await ok('note 不泄漏敏感串：模型报错里带出 API Key 也要抹掉', async () => {
    const KEY = 'sk-live-SECRETKEY-9f8e7d';
    const { llm } = fakeModel({ apiKey: KEY, alwaysGarbage: '调用失败：401 Unauthorized（apiKey=' + KEY + '）' });
    const { j } = await bigRun(llm);
    assert.ok(j.stats.note, 'note 不能为空');
    assert.ok(j.stats.note.indexOf(KEY) < 0 && j.stats.note.indexOf('SECRETKEY') < 0,
      'note 里不能出现 API Key，实际：' + j.stats.note);
    assert.ok(!/sk-[A-Za-z0-9]{6,}/.test(j.stats.note), '应以掩码替代：' + j.stats.note);
  });

  fs.rmSync(bigRepo, { recursive: true, force: true });
  if (envBatch != null) process.env.CRG_SKELETON_BATCH = envBatch;

  // ---------- 5e. 基础知识为空（用户反馈「经常基础知识没有」） ----------
  // 两个原因：① normalizeKnowledge/normalizeModules 只认 t / n，agent 与不少模型给的是
  // name/title/summary/desc → 内容明明给了却被整条丢掉；② 骨架提示词里 knowledge 只是第 4 条规则，
  // 模型经常只排 order 就收工（实测 65 步 / 0 模块 / 0 知识点）。
  const kJourney = async (llm, keyChar) => {
    const art = memArtifacts(null);
    const jr = createJourney({ artifacts: art, llm, agent: null, queue: { on: () => {} } });
    const logs = [];
    await jr.handler({ payload: { repo, base: 'main', target: 'feature', key: keyChar.repeat(16) } },
      { report: l => logs.push(l), touch: () => {}, isCanceled: () => false });
    return { art, logs, j: art.current().journey };
  };

  await ok('知识点别名容错：name/level/summary 与 modules.name/desc 也能救回来（不再整条丢）', async () => {
    const { llm } = knowledgeModel({
      skeleton: {
        knowledge: [{ name: 'gRPC 流控', level: '协议', summary: '客户端与服务端之间的流量控制机制' }],
        modules: [{ name: 'src', desc: '本次改动集中在 src 目录' }]
      }
    });
    const { j } = await kJourney(llm, 'N');
    assert.strictEqual(j.knowledge.length, 1, '别名必须救回来，实际 ' + JSON.stringify(j.knowledge));
    assert.strictEqual(j.knowledge[0].t, 'gRPC 流控', 't 应取 name');
    assert.strictEqual(j.knowledge[0].lv, '协议', 'lv 应取 level 且落在合法档位');
    assert.ok(j.knowledge[0].short.indexOf('流量控制') >= 0, 'short 应取 summary：' + JSON.stringify(j.knowledge[0]));
    assert.strictEqual(j.modules.length, 1, 'modules 别名也要救：' + JSON.stringify(j.modules));
    assert.strictEqual(j.modules[0].n, 'src', 'n 应取 name');
    assert.ok(/src/.test(j.modules[0].summary) && /。$/.test(j.modules[0].summary),
      'summary 应取 desc 并补成完整句子：' + j.modules[0].summary);
    assert.strictEqual(j.stats.knowledge, 1);
    assert.strictEqual(j.stats.knowledgeWhyEmpty, '', '有知识点就不该给「为什么为空」');
    assert.strictEqual(j.stats.knowledgePatched, 0, '已有知识就不该记补料');
  });

  await ok('知识点为空：只补一次料（知识 2 条 + 模块 1 个），总调用次数只多 1', async () => {
    const { llm, state } = knowledgeModel({
      skeleton: {},                                            // 只回 order，knowledge/modules 全空
      patchKnowledge: [
        { t: '模块作用域', lv: '概念', short: '模块顶层声明的绑定', where: 'src/app.js:1' },
        { t: 'CommonJS 导出', lv: '协议', short: 'require/exports 的解析规则', where: 'src/util.js:1' }
      ],
      patchModules: [{ n: 'src', summary: '给 src 加了两处改动。' }]
    });
    const { j, logs } = await kJourney(llm, 'P');
    assert.strictEqual(state.skeleton, 1, '骨架 1 次');
    assert.strictEqual(state.meat, 1, '填肉 1 次');
    assert.strictEqual(state.patch, 1, '补料只能调一次（不能循环补），实际 ' + state.patch);
    assert.strictEqual(state.calls, 3, '2 处改动 = 1 骨架 + 1 填肉 + 1 补料，实际 ' + state.calls);
    assert.strictEqual(j.knowledge.length, 2, '知识点：' + JSON.stringify(j.knowledge));
    assert.strictEqual(j.stats.knowledge, 2);
    assert.strictEqual(j.stats.knowledgePatched, 2, '补料记账：' + j.stats.knowledgePatched);
    assert.strictEqual(j.stats.knowledgeWhyEmpty, '', '补到了就不能再说空');
    assert.strictEqual(j.modules.length, 1, '模块也要一起补上：' + JSON.stringify(j.modules));
    assert.ok(logs.some(l => /补知识点/.test(l)), '进度里要说补过：' + logs.join(' | '));
  });

  await ok('补料也失败：不抛错、任务仍完成，knowledgeWhyEmpty=model-none', async () => {
    const { llm, state } = knowledgeModel({ skeleton: {}, patchGarbage: '我不太确定，先跳过这段。' });
    const { j, logs } = await kJourney(llm, 'Q');            // handler 不 reject 即算「任务仍 done」
    assert.strictEqual(state.patch, 1, '补过一次');
    assert.strictEqual(j.knowledge.length, 0);
    assert.strictEqual(j.stats.knowledgePatched, 0);
    assert.strictEqual(j.stats.knowledgeWhyEmpty, 'model-none', '实际 ' + j.stats.knowledgeWhyEmpty);
    assert.ok(logs.some(l => /补知识点失败/.test(l)), '日志要写清失败原因：' + logs.join(' | '));
    assert.strictEqual(j.stats.degraded, null, '补料失败不能把整份任务标降级');
  });

  await ok('降级不补料：order-by-path 时补料 0 次，knowledgeWhyEmpty=degraded', async () => {
    const { llm, state } = knowledgeModel({ skeletonGarbage: '抱歉，我无法完成这个任务。' });
    const { j } = await kJourney(llm, 'R');
    assert.strictEqual(j.stats.degraded, 'order-by-path', '实际 ' + j.stats.degraded);
    assert.strictEqual(state.patch, 0, '降级时不该白烧一次补料调用');
    assert.strictEqual(j.stats.knowledgePatched, 0);
    assert.strictEqual(j.stats.knowledgeWhyEmpty, 'degraded', '实际 ' + j.stats.knowledgeWhyEmpty);
  });

  await ok('无模型：knowledgeWhyEmpty=no-llm，且一次模型调用都没有', async () => {
    let calls = 0;
    const llm = {
      loadSettings: () => ({}),
      resolveLLM: () => { throw new Error('未配置模型 API Key'); },
      llmChat: async () => { calls++; return ''; }
    };
    const { j } = await kJourney(llm, 'T');
    assert.strictEqual(calls, 0, 'no-llm 路径不该调用模型');
    assert.strictEqual(j.mode, 'rule');
    assert.strictEqual(j.stats.knowledgePatched, 0);
    assert.strictEqual(j.stats.knowledgeWhyEmpty, 'no-llm', '实际 ' + j.stats.knowledgeWhyEmpty);
  });

  await ok('partial-order 下补料成功：knowledgeWhyEmpty 必须是空串（不是 degraded）', async () => {
    // 阈值调到 1：2 处改动也走分批（1 次文件级 + 2 次批内），再让第 2 批失败
    process.env.CRG_SKELETON_BATCH = '1';
    try {
      const { llm, state } = knowledgeModel({
        failStage2: [2, 3],      // 首轮 + 重试都失败，才是真的这一批失败
        patchKnowledge: [{ t: '模块作用域', lv: '概念', short: '模块顶层声明的绑定' }]
      });
      const { j } = await kJourney(llm, 'V');
      assert.strictEqual(j.stats.degraded, 'partial-order', '实际 ' + j.stats.degraded);
      assert.strictEqual(state.patch, 1, '部分降级也要补一次料');
      assert.ok(j.knowledge.length >= 1, '应补到知识点：' + JSON.stringify(j.knowledge));
      assert.strictEqual(j.stats.knowledgePatched, j.knowledge.length);
      assert.strictEqual(j.stats.knowledgeWhyEmpty, '', '补到了就是空串，实际 ' + j.stats.knowledgeWhyEmpty);
    } finally {
      delete process.env.CRG_SKELETON_BATCH;
    }
  });

  fs.rmSync(repo, { recursive: true, force: true });

  // ---------- 7. 路由层契约（浏览器用例打不到的三条，QA 建议补） ----------
  // 说明：这里只 mock req/res、用真实 LocalFsArtifactStore + 真 createApi，
  // 验证「响应形状」而不是引擎行为（引擎行为在上面 1~6 已覆盖）。
  const APP = path.join(__dirname, '..');
  const { createApi } = require(path.join(APP, 'src/http/api'));
  const { createArtifactStore } = require(path.join(APP, 'src/storage/artifactStore'));
  const { createLlm } = require(path.join(APP, 'src/engine/llm'));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-journey-api-'));
  const store = createArtifactStore(null, dataDir);
  const llm = createLlm(dataDir);              // 没有 settings.json → 无 apiKey（与线上降级同条件）
  const enqueued = [];
  const api = createApi({
    artifacts: store,
    queue: {
      enqueue: (type, payload, label) => {
        const j = { id: 'job-' + (enqueued.length + 1), type, payload, label };
        enqueued.push(j); return j;
      },
      get: async () => null, cancel: () => false
    },
    llm, agent: null,
    config: {}, appTitle: 'journey-api-test',
    kb: { buildBlock: async () => ({ block: '', used: 0 }), retrieve: async () => [] },
    rules: { load: () => ({}), save: d => d, deleteCustom: () => {} },
    gitlab: { configured: () => false, baseUrl: '' },
    archive: { archive: () => ({}), list: async () => [], readHtml: () => null, remove: () => {} },
    auth: { enabled: false, userOf: () => null },
    meta: { get: () => null, put: () => {} },
    site: { get: () => null, configured: false, getDataDir: () => dataDir, switchTo: () => {} }
  });
  const mockRes = () => ({
    status: 0, body: '', headers: {},
    writeHead(code, headers) { this.status = code; Object.assign(this.headers, headers || {}); },
    setHeader(k, v) { this.headers[k] = v; },
    end(data) { this.body = data == null ? '' : String(data); },
    json() { try { return JSON.parse(this.body); } catch (e) { return null; } }
  });
  async function call(method, url, body) {
    const u = new URL(url, 'http://x');
    const res = mockRes();
    await api.handleApi({ url, method }, res, u.pathname, body || {}, null);
    return res;
  }

  await ok('路由：GET /api/journey 无产物 → journey:null 且 progress 两个数组不为 undefined', async () => {
    const r = await call('GET', '/api/journey?key=' + '0'.repeat(16));
    const d = r.json();
    assert.strictEqual(r.status, 200, 'body=' + r.body);
    assert.strictEqual(d.journey, null, '无产物时 journey 必须是 null');
    // 前端空态直接 .length / .indexOf，这里退化成 undefined 会白屏
    assert.ok(Array.isArray(d.progress.visited), 'progress.visited 必须是数组：' + r.body);
    assert.ok(Array.isArray(d.progress.confirmed), 'progress.confirmed 必须是数组：' + r.body);
    assert.strictEqual(d.progress.visited.length, 0);
    assert.strictEqual(d.progress.confirmed.length, 0);
    assert.strictEqual(d.progress.at, null);
  });

  await ok('路由：/api/journey/progress 过滤非法 id → 200（不 400 不 500）且大小写归一去重', async () => {
    const key = '1'.repeat(16);
    await store.saveReview(key, {
      repo: '', base: null, target: null, hunks: {}, contexts: {}, threads: {}, md: '', meta: null
    });
    const r = await call('POST', '/api/journey/progress', {
      key,
      visited: ['../../etc/passwd', 'zzzzzzzz', 'abcd1234', 'ABCD1234', '', '1234567'],
      confirmed: ['deadbeef']
    });
    const d = r.json();
    assert.strictEqual(r.status, 200, '脏 id 必须被静默过滤而不是报错：' + r.body);
    assert.deepStrictEqual(d.visited, ['abcd1234'], '非法 id 丢弃 + 大小写归一后去重：' + r.body);
    assert.deepStrictEqual(d.confirmed, ['deadbeef']);
    // 落盘结果与响应一致（防止只改响应不写盘）
    const saved = await store.loadReview(key);
    assert.deepStrictEqual(saved.journeyProgress.visited, ['abcd1234']);
    assert.deepStrictEqual(saved.journeyProgress.confirmed, ['deadbeef']);
    // 第二轮（team-lead 给的原始形状）：只有 c60e35aa 合法 → 与已有值求并集，confirmed 的脏值不写入
    const r2 = await call('POST', '/api/journey/progress', {
      key, visited: ['zzzz', '123', 'c60e35aa'], confirmed: ['not-hex']
    });
    assert.strictEqual(r2.status, 200, 'body=' + r2.body);
    assert.deepStrictEqual(r2.json().visited, ['abcd1234', 'c60e35aa'], '并集且只收 8 位 hex：' + r2.body);
    assert.deepStrictEqual(r2.json().confirmed, ['deadbeef'], '脏 confirmed 不能清掉已有值：' + r2.body);
  });

  await ok('路由：/api/journey/order 重复/缺项 → 400 且不写盘；合法排列 → 200 写 manual', async () => {
    const key = '2'.repeat(16);
    const order = ['aaaaaaaa', 'bbbbbbbb', 'cccccccc'];
    await store.saveReview(key, {
      repo: '', base: null, target: null, hunks: {}, contexts: {}, threads: {}, md: '', meta: null,
      journey: {
        v: 1, at: new Date().toISOString(), mode: 'rule', model: '',
        order, nodes: {}, edges: {}, modules: [], knowledge: [],
        stats: { hunks: 3, modules: 0, knowledge: 0, coversAll: true, patched: 0, degraded: 'no-llm' }
      }
    });
    const dup = await call('POST', '/api/journey/order', { key, order: ['aaaaaaaa', 'aaaaaaaa', 'bbbbbbbb'] });
    assert.strictEqual(dup.status, 400, '重复 id 应 400：' + dup.body);
    const short = await call('POST', '/api/journey/order', { key, order: ['aaaaaaaa', 'bbbbbbbb'] });
    assert.strictEqual(short.status, 400, '缺项应 400：' + short.body);
    const extra = await call('POST', '/api/journey/order', { key, order: [...order, 'dddddddd'] });
    assert.strictEqual(extra.status, 400, '越界 id 应 400：' + extra.body);
    const beforeManual = (await store.loadReview(key)).journey.manual;
    assert.strictEqual(beforeManual, undefined, '失败的请求不能留下 manual');

    const good = await call('POST', '/api/journey/order', { key, order: ['cccccccc', 'aaaaaaaa', 'bbbbbbbb'] });
    assert.strictEqual(good.status, 200, 'body=' + good.body);
    assert.deepStrictEqual(good.json().manual.order, ['cccccccc', 'aaaaaaaa', 'bbbbbbbb']);
    const after = (await store.loadReview(key)).journey;
    assert.deepStrictEqual(after.manual.order, ['cccccccc', 'aaaaaaaa', 'bbbbbbbb'], 'manual 必须落盘');
    assert.deepStrictEqual(after.order, order, '改人工顺序不能动 order 本身');
  });

  // team-lead 问的语义边界：已有 manual 时再 POST 一次 order 会怎样？
  // 实测：**直接覆盖**（manual 是「当前这一份人工顺序」的单值状态，拖动就是不停改写它），
  // 不需要二次确认——「覆盖确认」只属于「重新生成」（生成会重排 order，人工顺序可能失效），
  // 而改 order 不触碰 order 本身，所以两者语义不冲突。
  await ok('路由：已有 manual 时再次 POST order → 直接覆盖同名一份 manual（无确认，与 generate 的覆盖确认分工不冲突）', async () => {
    const key = '2'.repeat(16);            // 复用上一条用例留下的 journey + manual
    const prev = (await store.loadReview(key)).journey.manual;
    assert.ok(prev && prev.order.length === 3, '前置：应已有 manual');

    const r = await call('POST', '/api/journey/order', { key, order: ['bbbbbbbb', 'cccccccc', 'aaaaaaaa'] });
    assert.strictEqual(r.status, 200, 'body=' + r.body);
    assert.deepStrictEqual(r.json().manual.order, ['bbbbbbbb', 'cccccccc', 'aaaaaaaa']);
    const cur = (await store.loadReview(key)).journey;
    assert.deepStrictEqual(cur.manual.order, ['bbbbbbbb', 'cccccccc', 'aaaaaaaa'], 'manual 被抓新的覆盖');
    assert.ok(cur.manual.at >= prev.at, 'manual.at 必须刷新（at 是字符串 ISO，可比较）');
    assert.deepStrictEqual(cur.order, ['aaaaaaaa', 'bbbbbbbb', 'cccccccc'], 'order 始终不变');

    // 边角：覆盖后仍存在 manual，所以「重新生成」依旧要覆盖确认（两者互不影响）
    assert.ok(cur.manual, 'manual 仍在 → 下次 generate 仍会弹 needOverwriteConfirm');
  });

  await ok('路由：/api/journey/generate 无模型也照常入队（降级发生在任务内，不在入口拦）', async () => {
    const repo2 = makeRepo();
    const r = await call('POST', '/api/journey/generate', {
      repo: repo2, base: 'main', target: 'feature', confirmCost: true
    });
    const d = r.json();
    assert.strictEqual(r.status, 200, 'body=' + r.body);
    assert.ok(d.jobId, '应返回 jobId：' + r.body);
    assert.strictEqual(enqueued.length, 1);
    assert.strictEqual(enqueued[0].type, 'journey', '必须入队 journey 任务');
    assert.ok(/^走读旅程：\d+ 步$/.test(enqueued[0].label), '队列标签：' + enqueued[0].label);
    assert.strictEqual(enqueued[0].payload.key, store.storeKey(repo2, 'main', 'feature'), 'key 必须由服务端重算');
    // 同一比对再请求一次：没有 manual → 不该弹覆盖确认
    const again = await call('POST', '/api/journey/generate', {
      repo: repo2, base: 'main', target: 'feature', confirmCost: true
    });
    assert.strictEqual(again.status, 200);
    assert.ok(again.json().jobId, '无 manual 时第二次也应直接入队：' + again.body);
    const missingBody = { repo: repo2, base: 'main', target: 'feature', stage: 'missing' };
    const fixtureModel = fakeModel({ modelOrder: ids => ids, patchKnowledge: [{ t: '接口', short: '约定' }] });
    const engine = createJourney({ artifacts: store, llm: fixtureModel.llm });
    const hunks = engine.collectHunks(missingBody);
    const ids = hunks.map(h => h.id);
    const retryKey = store.storeKey(repo2, 'main', 'feature');
    const complete = normalizeJourney({ order: ids, nodes: Object.fromEntries(ids.map(id => [id, { m: 'src', why: '已有导语' }])),
      modules: [{ n: 'src', summary: '模块说明' }], knowledge: [{ t: '概念', short: '背景' }] }, hunks);
    complete.manual = { order: ids.slice().reverse() };
    await store.saveReview(retryKey, { repo: repo2, journey: complete });
    const before = enqueued.length;
    assert.equal((await call('POST', '/api/journey/generate', missingBody)).json().noTask, true);
    assert.equal(enqueued.length, before);
    delete complete.nodes[ids[0]].why;
    await store.saveReview(retryKey, { repo: repo2, journey: complete });
    assert.ok((await call('POST', '/api/journey/generate', missingBody)).json().jobId);
    assert.equal(enqueued.at(-1).payload.stage, 'missing');
    assert.equal(enqueued.at(-1).payload.overwriteManual, false);
    const ctx = { report() {}, touch() {}, isCanceled: () => false };
    const uiSource = fs.readFileSync(path.join(APP, 'public/app.js'), 'utf8');
    const apply = uiSource.match(/  function jrApply\(data\) \{[\s\S]*?^  \}/m)[0];
    async function checkViews(expectedOrder, manual) {
      const data = (await call('GET', '/api/journey?key=' + retryKey)).json();
      const overview = (await call('GET', '/api/journey/view?key=' + retryKey)).json().view;
      const drawer = {};
      require('node:vm').runInNewContext(apply + '\njrApply(data)', {
        data, jr: drawer, jrTrackDegraded() {}, jrReadPos: () => ({})
      });
      assert.deepStrictEqual(Array.from(drawer.order), expectedOrder);
      assert.deepStrictEqual(overview.order, expectedOrder);
      assert.equal(drawer.manual, manual);
      assert.equal(overview.orderSource, manual ? 'manual' : 'ai');
      return data.journey;
    }
    const manual = { order: ids.slice().reverse(), at: '2026-12-01', by: 'owner' };
    const history = [{ order: ids, at: '2026-11-30', by: 'reviewer' }];
    complete.manual = manual;
    complete.manualHistory = history;
    await store.saveReview(retryKey, { repo: repo2, journey: complete });
    const full = { ...missingBody, stage: 'full', confirmCost: true };
    for (const stage of ['missing', 'node-text']) {
      const accepted = await call('POST', '/api/journey/generate', { ...full, stage, overwriteManual: true });
      assert.ok(accepted.json().jobId, accepted.body);
      const job = enqueued.at(-1);
      assert.equal(job.payload.overwriteManual, false);
      await engine.handler(job, ctx);
      assert.deepStrictEqual((await checkViews(manual.order, true)).manualHistory, history);
    }
    const n = enqueued.length;
    assert.equal((await call('POST', '/api/journey/generate', full)).json().needOverwriteConfirm, true);
    assert.equal(enqueued.length, n);
    // 后台完整生成（例如自动续接）没有覆盖确认时也必须保留人工版本。
    await engine.handler({ payload: { ...full, key: retryKey } }, ctx);
    assert.deepStrictEqual((await checkViews(manual.order, true)).manualHistory, history);
    const accepted = await call('POST', '/api/journey/generate', { ...full, overwriteManual: true });
    assert.ok(accepted.json().jobId, accepted.body);
    assert.equal(enqueued.at(-1).payload.overwriteManual, true);
    await engine.handler(enqueued.at(-1), ctx);
    const overwritten = await checkViews((await store.loadReview(retryKey)).journey.order, false);
    assert.deepStrictEqual(overwritten.order, ids);
    assert.deepStrictEqual(overwritten.manualHistory, [manual, ...history]);
    assert.ok(!overwritten.manual);
    // 没有当前人工顺序时再次生成也保留可恢复的历史。
    await engine.handler({ payload: { ...full, key: retryKey } }, ctx);
    const restored = await call('POST', '/api/journey/order-restore', { key: retryKey, to: 'prev-manual' });
    assert.equal(restored.json().restored, 'prev-manual');
    await checkViews(manual.order, true);
    fs.rmSync(repo2, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // ---------- 5f. v2.15.36 输出容错：截断的骨架 / 被改写的键名 ----------
  // 真实故障（33 处改动的评审）：
  //   ① 骨架回答被 max_tokens 截断 → 整条链路降级成「按代码顺序」，33 个标题全退回改动摘要；
  //   ② 填肉明明给了 12 条文案，但键名被改写成 "id（文件:行）"，旧代码严格相等比对 → 0/12。
  await ok('容错纯函数：pickIds 只捡本次的 id、salvageOrder 能标出「救回但不完整」', async () => {
    const ids = ['5cc0c136', '1eadc45a', '0f00d580'];
    const text = '工具轨迹 {}\n{"order":["5cc0c136","1eadc45a","ffffffff",';
    const p = pickIds(text, ids);
    assert.deepStrictEqual(p.ids, ['5cc0c136', '1eadc45a'], '只保留本次存在的 id，且按出现顺序');
    assert.strictEqual(p.all, false);
    const sv = salvageOrder(text, ids);
    assert.deepStrictEqual(sv, { order: ['5cc0c136', '1eadc45a'], complete: false, rescued: 2, total: 3 });
    assert.strictEqual(salvageOrder('完全无关的一段话', ids), null, '没有可救的 id 时返回 null');
    const full = salvageOrder('{"order":["5cc0c136","1eadc45a","0f00d580"]}', ids);
    assert.strictEqual(full.complete, true, '全部救回时要标 complete');
  });

  await ok('容错纯函数：键名被改写 / nodes 是数组 / 序数键三种形态都能对上 hunkId', async () => {
    const ids = new Set(['5cc0c136', '1eadc45a']);
    assert.strictEqual(resolveHunkKey('5cc0c136 (src/app.js:12)', null, ids), '5cc0c136', '带路径后缀的键');
    assert.strictEqual(resolveHunkKey('5CC0C136', null, ids), '5cc0c136', '大小写不同');
    assert.strictEqual(resolveHunkKey('hunk_1', { hunkId: '1eadc45a' }, ids), '1eadc45a', '键没用但值里有 hunkId');
    assert.strictEqual(resolveHunkKey('nonsense', null, ids), '', '真对不上就返回空（不猜）');

    const arr = normalizeNodesPayload({ nodes: [{ id: '5cc0c136', t: 'A' }, { hunkId: '1eadc45a', title: 'B' }] }, ids);
    assert.strictEqual(arr.matched, 2, '数组形态要能取 id / hunkId 字段');
    assert.strictEqual(arr.nodes['1eadc45a'].t, 'B', 'title 是 t 的别名');

    const suf = normalizeNodesPayload({ nodes: { '5cc0c136（src/a.js:3）': { t: 'X', why: 'w', m: 'src' } } }, ids);
    assert.strictEqual(suf.matched, 1);
    assert.strictEqual(suf.nodes['5cc0c136'].t, 'X');

    const ord = normalizeNodesPayload({ nodes: { 0: { t: '一' }, 1: { t: '二' } } }, ids);
    assert.strictEqual(ord.matched, 2);
    assert.strictEqual(ord.positional, true, '序数键 + 条目数正好等于本批 → 按位置对齐');
    assert.strictEqual(ord.nodes['5cc0c136'].t, '一');

    const repeated = normalizeNodesPayload({ nodes: [
      { id: '5cc0c136', why: '有效导语' }, { id: '5cc0c136', why: ' ' }, { id: 'deadbeef', why: '越界' }
    ] }, ids);
    assert.equal(repeated.matched, 1);
    assert.equal(repeated.nodes['5cc0c136'].why, '有效导语');
    const ordinal = normalizeNodesPayload({ nodes: [{ t: 'A', why: '缺 id' }, { t: 'B', why: '缺 id' }] }, ids);
    assert.ok(ordinal.positional && Object.values(ordinal.nodes).every(node => !node.why));
    const empty = normalizeNodesPayload({ nodes: {} }, ids);
    assert.strictEqual(empty.matched, 0);
    assert.deepStrictEqual(empty.sampleKeys, [], '空 nodes 不要编出键名');
  });

  await ok('骨架回答被截断：从文本救回顺序 → 不整体降级，节点文案仍由填肉给出', async () => {
    const art = memArtifacts(null);
    const repoX = makeRepo();
    let skIds = [];
    let half = 0;
    const llm = {
      loadSettings: () => ({}),
      resolveLLM: () => ({ model: 'fake-model', endpoint: 'http://x', apiKey: 'k' }),
      llmChat: async (msgs) => {
        const text = msgs.map(m => m.content).join('\n');
        const ids = [...new Set([...text.matchAll(/\[HUNK_ID\] ([0-9a-z]{8})/g)].map(m => m[1]))];
        if (text.includes('必须全部出现在 order 里')) {
          skIds = ids;
          half = Math.max(1, Math.ceil(ids.length / 2));
          // 模拟 max_tokens 截断：前一半 id 完整，最后一个字符串没闭合、没有收尾的 }]
          return '{"order":["' + ids.slice(0, half).join('","') + '","';
        }
        if (text.includes('只补「基础知识」')) return JSON.stringify({ knowledge: [], modules: [] });
        const nodes = {};
        ids.forEach(id => { nodes[id] = { t: '模型标题 ' + id, why: '按链路读', m: 'src' }; });
        return JSON.stringify({ nodes, edges: {} });
      }
    };
    const jr = createJourney({ artifacts: art, llm, agent: null, queue: { on: () => {} } });
    const logs = [];
    await jr.handler({ payload: { repo: repoX, base: 'main', target: 'feature', key: 'T'.repeat(16) } },
      { report: l => logs.push(l), touch: () => {}, isCanceled: () => false });
    const j = art.current().journey;
    assert.strictEqual(j.order.length, skIds.length, '救回后顺序仍覆盖全部改动');
    assert.deepStrictEqual(j.order.slice(0, half), skIds.slice(0, half),
      '救回的那部分必须严格保持模型给的顺序');
    assert.notStrictEqual(j.stats.degraded, 'order-by-path', '不该再整体降级（实际 ' + j.stats.degraded + '）');
    assert.ok(logs.some(l => l.includes('救回')), '进度里要说清是「回答不完整」而不是「模型没给」：' + logs.join(' | '));
    assert.ok(Object.keys(j.nodes).some(id => /模型标题/.test(j.nodes[id].t)),
      '填肉仍应生效（标题来自模型，而不是全部退回 header 摘要）');
    fs.rmSync(repoX, { recursive: true, force: true });
  });

  await ok('填肉键名被改写（带路径后缀）：不再判 0/12，文案照常采纳', async () => {
    const art = memArtifacts(null);
    const repoX = makeRepo();
    const llm = {
      loadSettings: () => ({}),
      resolveLLM: () => ({ model: 'fake-model', endpoint: 'http://x', apiKey: 'k' }),
      llmChat: async (msgs) => {
        const text = msgs.map(m => m.content).join('\n');
        const ids = [...new Set([...text.matchAll(/\[HUNK_ID\] ([0-9a-z]{8})/g)].map(m => m[1]))];
        if (text.includes('必须全部出现在 order 里')) {
          return JSON.stringify({ order: ids, modules: [{ n: 'src', summary: '给 src 加改动。' }], knowledge: [] });
        }
        if (text.includes('只补「基础知识」')) return JSON.stringify({ knowledge: [], modules: [] });
        // 真故障形态：把 hunkId 写成了「id + 文件行号」
        const nodes = {};
        ids.forEach(id => { nodes[id + '（src/app.js:12）'] = { t: '改写键 ' + id, why: '按链路读', m: 'src' }; });
        return JSON.stringify({ nodes, edges: {} });
      }
    };
    const jr = createJourney({ artifacts: art, llm, agent: null, queue: { on: () => {} } });
    const logs = [];
    await jr.handler({ payload: { repo: repoX, base: 'main', target: 'feature', key: 'U'.repeat(16) } },
      { report: l => logs.push(l), touch: () => {}, isCanceled: () => false });
    const j = art.current().journey;
    assert.strictEqual(j.stats.patched, 0, '键名能对上就不该有「服务端补齐」，实际 patched=' + j.stats.patched +
      '；日志：' + logs.join(' | '));
    assert.ok(Object.keys(j.nodes).every(id => /改写键/.test(j.nodes[id].t)), '每个节点标题都应来自模型');
    fs.rmSync(repoX, { recursive: true, force: true });
  });


  // ---------- 5g. 按字符预算组批（v2.15.38）：19KB 的批会让 agent 超时 ----------
  await ok('填肉组批：按「处数 + 字符预算」切，单个超大 hunk 独占一批且顺序不变', () => {
    const { planMeatBatches, BATCH_SIZE } = require('../src/engine/journey');
    const mk = (id, n) => ({ id, diffText: 'x'.repeat(n) });
    const list = [mk('a', 3000), mk('b', 3000), mk('c', 3000), mk('d', 500)];
    const bs = planMeatBatches(list, 6, 6000);
    // 3KB+3KB 正好等于 6KB 预算 → 允许同批（等于不超），c 再加 d 会超 → 另起一批
    assert.deepStrictEqual(bs.map(x => x.map(y => y.id)), [['a', 'b'], ['c', 'd']],
      '实际 ' + JSON.stringify(bs.map(x => x.map(y => y.id))));
    const flat = bs.reduce((n, x) => n.concat(x), []);
    assert.deepStrictEqual(flat.map(y => y.id), list.map(y => y.id), '不丢不重、顺序不变');
    const big = planMeatBatches([mk('huge', 19000), mk('t', 100)], 6, 6000);
    assert.deepStrictEqual(big.map(x => x.map(y => y.id)), [['huge'], ['t']], '超大 hunk 独占一批，不连累别人');
    const capped = planMeatBatches([...Array(9)].map((_, i) => mk('i' + i, 10)), BATCH_SIZE, 6000);
    assert.strictEqual(capped[0].length, BATCH_SIZE, '处数上限仍然生效');
  });

  // v2.30.1：hunk 的「改动位置」必须是**第一个真正改动的行**，不是 hunk 起始行。
  // 踩过的坑：`@@ -172,6 +176,13 @@` 这种「在已有函数后追加新函数」的 hunk，
  // 前 2 行是老代码上下文，真正新增从第 179 行才开始。按 +176 定位会让弹窗把高亮
  // 打在**上一个函数**里（用户看到的「改动」根本不是改动）。
  await ok('hunkAt：追加型 hunk 定位到第一个新增行，而不是 hunk 起始行', async () => {
    const { hunkAt } = require('../src/engine/journey');
    const header = '@@ -172,6 +176,13 @@';
    const diffText = [
      '     return result;',
      ' }',
      ' ',
      '+inline void log_binary_serialize_size_overflow(const char* fn_name, size_t old_size, size_t new_size,',
      '+                                               size_t row_idx = std::numeric_limits<size_t>::max()) {',
      '+    LOG(WARNING) << "Binary serialize size exceeds uint32 range in " << fn_name;',
      '+}',
      '+',
      ' template <LogicalType LT, typename = guard::Guard>',
      ' class PercentileContDiscAggregateFunction',
    ].join('\n');
    assert.strictEqual(hunkAt(header, diffText), 179, '应定位到第一个 + 行（第 179 行）');
    // 没有 diffText 时退回 header 的 +N（向后兼容，老调用方不炸）
    assert.strictEqual(hunkAt(header), 176, '没给 diffText 时退回 hunk 起始行');
    // 纯删除：改动就是那一行的位置
    assert.strictEqual(hunkAt('@@ -10,3 +10,2 @@', ' keep\n-gone()\n keep2'), 11, '删除行按所在位置算');
    // 改动就在 hunk 开头
    assert.strictEqual(hunkAt('@@ -5,2 +5,3 @@', '+added\n keep'), 5, '开头就是新增 → 起始行');
  });

  console.log(`\n结果：${pass} 通过，${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
