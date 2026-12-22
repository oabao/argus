// app/test/journey_func_range_test.js —— 弹窗「改动」页签的函数边界识别
//
// 背景（v2.30）：总览页点走读步骤不再跳回 Diff，改为原地弹窗看「改动 / 说明 / 流程图」。
// 用户要求 diff 默认展示**改动所在的完整函数**，还能上下展开。
// 函数边界在前端识别（hdFuncRange），这个用例把它的判据钉住 ——
// 它出错的表现很隐蔽：不报错，只是展示的行数不对（实测一开始把 458 行整份文件铺了出来，
// 后来又塌成 from==to 的 1 行）。
//
// 只测纯函数，不起服务、不开浏览器。
'use strict';
const fs = require('fs');
const path = require('path');

const R = { pass: 0, fail: 0, fails: [] };
function ok(name, cond, extra) {
  if (cond) { R.pass++; console.log('  ✓ ' + name); }
  else {
    R.fail++; R.fails.push(name);
    console.log('  ✗ ' + name + ' —— ' + JSON.stringify(extra));
  }
}

// 从页面里抽出 hdLooksLikeFuncHead / hdFuncRange（零依赖页，函数是纯的，可以直接跑）
function loadFns() {
  const p = path.join(__dirname, '..', '..', 'app', 'public', 'journey-overview.html');
  const html = fs.readFileSync(p, 'utf8');
  const src = (html.match(/<script>([\s\S]*?)<\/script>/) || [])[1] || '';
  // 抽取方式：在 vm 里执行整段 <script>，只挂出这两个函数。
  // 不用「大括号配对」——注释和正则字面量里的 { } 会把配对数错位（踩过）。
  // 也不用正则截取 —— 函数里有多个顶层 } 时会截断。
  const vm = require('vm');
  const sandbox = {
    document: { getElementById: () => null, querySelector: () => null,
      querySelectorAll: () => [], addEventListener: () => {} },
    window: { addEventListener: () => {}, innerWidth: 1440, innerHeight: 900 },
    fetch: () => Promise.reject(new Error('no fetch')),
    console,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  // 只跑「函数声明」这一段：把 hdLooksLikeFuncHead / hdFuncRange 的定义单独提出来执行。
  // 用 acorn 太重，这里用「从 function 关键字到下一个顶层 function 或空行」的简单切分，
  // 并在 vm 里报错时给出明确提示。
  const pick = (name) => {
    const start = src.indexOf('function ' + name + '(');
    if (start < 0) return '';
    // 找到下一个顶层 function 或文件末尾
    const next = src.indexOf('\nfunction ', start + 10);
    const end = next < 0 ? src.length : next;
    return src.slice(start, end);
  };
  const code = pick('hdLooksLikeFuncHead') + '\n' + pick('hdFuncRange') + '\n' +
    pick('hdChangedLines') + '\n' + pick('hdFirstChangeLine') +
    '\n;globalThis.__exp = { hdLooksLikeFuncHead, hdFuncRange, hdChangedLines, hdFirstChangeLine };';
  vm.runInContext(code, sandbox, { filename: 'journey-overview-inline.js' });
  return sandbox.__exp;
}

const L = arr => arr.map((t, i) => ({ n: i + 1, text: t }));

console.log('== 函数边界识别（hdFuncRange）==');

let fns;
try {
  fns = loadFns();
} catch (e) {
  console.log('  ✗ 加载失败：' + e.message);
  console.log('\n结果：0 通过，1 失败');
  process.exit(1);
}
const { hdFuncRange, hdLooksLikeFuncHead, hdChangedLines, hdFirstChangeLine } = fns;

// ① C++ 头文件里的模板声明：不能吞成大块，head 要落到真声明行
{
  const lines = L([
    '', '    template <LogicalType T>', '    static AggregateFunctionPtr MakeThetaAgg();', '',
    '    template <LogicalType LT>', '    static AggregateFunctionPtr MakePercentileContAggregateFunction();', '',
    '    template <LogicalType LT>', '    static AggregateFunctionPtr MakePercentileContDecimalRateAggregateFunction();', '',
  ]);
  const r = hdFuncRange(lines, 6);
  ok('C++ 模板声明识别为「单行声明」，不会一路吞到下一个函数',
    r.decl === true && (r.to - r.from) <= 20, r);
  ok('C++ 模板头不是函数本身：head 落到下一行的真声明（6）', r.head === 6, r);
}

// ①b C++ 模板声明（无函数体）：真正的「模板 + 声明」两行结构。
// 这类在头文件里极常见（本项目实测的 aggregate_factory.hpp 就是），
// 必须识别成「单行声明 + 上下文」，不能把整个文件铺出来。
{
  const lines = L([
    'class X {',
    ' public:',
    '  template <LogicalType LT>',
    '  static Foo MakeCont();',
    '',
    '  static int Other;',
    '};',
  ]);
  const r = hdFuncRange(lines, 4);
  ok('C++ 模板 + 单行声明：识别为声明，区间不越出附近（≤20 行）',
    r.decl === true && (r.to - r.from) <= 20 && r.head === 4, r);
}

// ② 带函数体的 C++ 函数：给整个函数
{
  const lines = L([
    'void a() {', '  x();', '}', '', 'void b() {', '  y();', '  z();', '}', '', 'void c() {', '}',
  ]);
  const r = hdFuncRange(lines, 6);      // 改动落在 b 内部
  ok('带函数体：区间正好是 b 的 5..8 行（含收尾 }）', r.from === 5 && r.to === 8, r);
}

// ③ Python：缩进决定边界，尾部空行不算
{
  const lines = L([
    'def a():', '    x = 1', '', 'def b():', '    y = 2', '    z = 3', '', 'def c():', '    pass',
  ]);
  const r = hdFuncRange(lines, 5);
  ok('Python：区间是 def b 的 4..6 行（不含函数间的空行）', r.from === 4 && r.to === 6, r);
}

// ④ 认不出函数头：退回一个有限窗口，不能把整份文件铺出来
{
  const lines = L(Array.from({ length: 50 }, (_, i) => '  x' + i));
  const r = hdFuncRange(lines, 25);
  // 现在是 ±12/-20 的窗口（33 行），关键是「有限」而不是精确值：
  // 50 行的文件里给出 33 行是合理的，重点是绝不能是整份 50 行。
  ok('认不出函数头时给出有限窗口（远小于整份文件），不铺整份文件',
    r.found === false && (r.to - r.from) < 40, r);
}

// ④b 改动行高亮：必须覆盖全部新增行，不能只高亮第一个改动行
{
  const newFile = {
    header: '@@ -0,0 +1,25 @@',
    diffText: Array.from({ length: 25 }, (_, i) => '+line ' + (i + 1)).join('\n')
  };
  const c = hdChangedLines(newFile, { at: '1' });
  ok('新增文件：25 行新增全部进入高亮集合（不是只高亮第一行）',
    c.first === 1 && c.lines.length === 25 && c.lines[0] === 1 && c.lines[24] === 25, c);
  ok('hdFirstChangeLine 仍返回首个改动行（头部文件:行号口径不变）',
    hdFirstChangeLine(newFile, { at: '1' }) === 1, hdFirstChangeLine(newFile, { at: '1' }));
}
{
  const mixed = {
    header: '@@ -10,4 +10,6 @@',
    diffText: ' const a = 1;\n-const b = readAll(col);\n+const b = readSeg(col, segSize);\n+// 新增按段读取 0\n const c = 3;'
  };
  const c = hdChangedLines(mixed, { at: '10' });
  ok('混合 hunk：高亮全部新增行（target 侧行号 11、12），不把上下文行算进去',
    JSON.stringify(c.lines) === JSON.stringify([11, 12]) && c.first === 11, c);
}
{
  const deletion = { header: '@@ -3,2 +2,0 @@', diffText: '-old1\n-old2' };
  const c = hdChangedLines(deletion, { at: '2' });
  ok('纯删除 hunk：没有新增行时退回首个改动位置（不产生空高亮集合）',
    c.first === 2 && c.lines.length === 1 && c.lines[0] === 2, c);
}

// ⑤ 函数头判据：控制流 / 注释不算
ok('if / for / while 不算函数头', !hdLooksLikeFuncHead('  if (a) {') && !hdLooksLikeFuncHead('  for (i) {'));
// 函数头 vs 单行声明：`void f() {` 是函数头；`static Foo Make();` 只有 allowDecl 时才认
ok('有函数体的声明算函数头', hdLooksLikeFuncHead('  void f() {'));
ok('单行声明默认不算函数头，allowDecl 时才算（避免跨过它跑到别的函数里）',
  !hdLooksLikeFuncHead('  static Foo Make();') && hdLooksLikeFuncHead('  static Foo Make();', true));
ok('带 } 的 else 不算函数头（曾把区间锚到上一个函数中间）',
  !hdLooksLikeFuncHead('} else if constexpr (lt_is_arithmetic<LT>) {') &&
  !hdLooksLikeFuncHead('  } else {'));
ok('参数续行不算函数头（缩进过深）',
  !hdLooksLikeFuncHead('                                               size_t row_idx = std::numeric_limits<size_t>::max()) {'));
ok('注释行不算函数头', !hdLooksLikeFuncHead('  // Foo Make();') && !hdLooksLikeFuncHead('  /* void f() { */'));

console.log('\n结果：' + R.pass + ' 通过，' + R.fail + ' 失败');
if (R.fail) console.log('失败项：\n  - ' + R.fails.join('\n  - '));
process.exit(R.fail ? 1 : 0);
