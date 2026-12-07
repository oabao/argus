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
  const fn1 = src.match(/function hdLooksLikeFuncHead\(t\)[\s\S]*?\n}/);
  const fn2 = src.match(/function hdFuncRange\(lines, lineNo\)[\s\S]*?\n}/);
  if (!fn1 || !fn2) throw new Error('在 journey-overview.html 里找不到 hdLooksLikeFuncHead / hdFuncRange');
  return new Function(fn1[0] + '\n' + fn2[0] + '\nreturn { hdLooksLikeFuncHead, hdFuncRange };')();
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
const { hdFuncRange, hdLooksLikeFuncHead } = fns;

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
  ok('认不出函数头时给出有限窗口（≤30 行），不铺整份文件',
    r.found === false && (r.to - r.from) <= 30, r);
}

// ⑤ 函数头判据：控制流 / 注释不算
ok('if / for / while 不算函数头', !hdLooksLikeFuncHead('  if (a) {') && !hdLooksLikeFuncHead('  for (i) {'));
ok('普通函数声明算函数头', hdLooksLikeFuncHead('  static Foo Make();') && hdLooksLikeFuncHead('  void f() {'));
ok('注释行不算函数头', !hdLooksLikeFuncHead('  // Foo Make();') && !hdLooksLikeFuncHead('  /* void f() { */'));

console.log('\n结果：' + R.pass + ' 通过，' + R.fail + ' 失败');
if (R.fail) console.log('失败项：\n  - ' + R.fails.join('\n  - '));
process.exit(R.fail ? 1 : 0);
