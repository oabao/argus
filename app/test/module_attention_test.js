// test/module_attention_test.js —— 模块关注度评估（docs/模块关注度评估标准.md）
//
// 守的是「标准文档里的规则」而不是「某个实现细节」：
// 每一条断言都能对应到文档的章节，改实现时不会因为重构而失效。
//
// 为什么需要这一层：原来的 riskOfModule 只按 `c >= 8 → 中风险`，
// 阈值拍脑袋、why 只有「10 处改动」，用户看不出凭什么；
// 更严重的是「风险」这个词会让用户以为平台在判断代码缺陷 —— 而平台不编译不执行。
'use strict';
const assert = require('assert');
const path = require('path');
const APP = path.join(__dirname, '..');
const A = require(path.join(APP, 'src/engine/moduleAttention.js'));

let pass = 0, fail = 0;
const ok = (n, fn) => {
  try { fn(); pass++; console.log('  ✓ ' + n); }
  catch (e) { fail++; console.log('  ✗ ' + n + '\n      ' + (e.message || e)); }
};
const mk = (file, diffText, header) => ({ id: 'x', file, header: header || '@@ -1,1 +1,3 @@ foo()', diffText });
const byId = (arr) => { const m = {}; arr.forEach((h, i) => { m['h' + i] = h; }); return m; };
const evalMod = (hunks) => A.evaluateModule({ hunks: hunks.map((_, i) => 'h' + i) }, { hunksById: byId(hunks) });

console.log('== 行过滤：只算正式代码 ==');

ok('A1 空行与纯注释不计入正式代码行数', () => {
  const r = A.codeLinesOf('+   \n+// 注释\n+/* 块注释 */\n+int a = 1;');
  assert.strictEqual(r.added, 1, '只应算 1 行正式代码，实际 ' + r.added);
});

ok('A2 新增/删除都算，且排除 +++/--- 文件头', () => {
  const r = A.codeLinesOf('+++ b/x.js\n--- a/x.js\n+foo();\n-bar();');
  assert.strictEqual(r.added, 1);
  assert.strictEqual(r.removed, 1);
});

ok('A3 #include / #define 是代码不是注释', () => {
  const r = A.codeLinesOf('+#include <stdio.h>\n+#define X 1\n+# this is comment');
  assert.strictEqual(r.added, 2, '#include 与 #define 必须算代码，实际 ' + r.added);
});

console.log('\n== 影响面（文档 §2.2）==');

ok('B1 配置注解 @ConfField 判为全局默认值（行数极少也要判高）', () => {
  const e = evalMod([mk('fe/Config.java',
    '+    @ConfField(mutable = true, comment = "timeout")\n+    public static long jdbc_query_timeout_ms = 30000L;')]);
  assert.strictEqual(e.impact.why, 'global', '应命中 global，实际 ' + e.impact.why);
  assert.strictEqual(e.level, 'high', '改动量极小但命中配置注册，必须判高');
  assert.ok(e.volume.codeLines < 10, '这组数据本身就该是极少行，实际 ' + e.volume.codeLines);
});

ok('B2 公共方法签名判为接口契约', () => {
  const e = evalMod([mk('a/A.java', '+    public int compute(int x) {\n+        return x;\n+    }')]);
  assert.strictEqual(e.impact.why, 'contract', '实际 ' + e.impact.why);
});

ok('B3 函数注册（addBuiltin / registerXxx）判为接口契约', () => {
  const e = evalMod([mk('a/factory.hpp', '+ addBuiltin(AggregateFunctionSet, "f", impl());')]);
  assert.strictEqual(e.impact.why, 'contract');
});

ok('B4 仅正式代码、无敏感面 → 影响面 1 分', () => {
  const e = evalMod([mk('a/a.c', '+ int a = 1;\n+ a = a + 1;')]);
  assert.strictEqual(e.impact.score, 1, '实际 ' + e.impact.score);
});

ok('B5 纯测试文件里的 public 方法不算接口契约', () => {
  const e = evalMod([mk('test/a_test.cpp', '+ public void testFoo() {\n+   assert(1);')]);
  assert.strictEqual(e.impact.why, 'none', '测试里的 public 方法不该算契约，实际 ' + e.impact.why);
});

ok('B6 lockTimeout 这类字段名不判并发', () => {
  const e = evalMod([mk('a/a.java', '+ private long lockTimeout = 1000;')]);
  assert.ok(e.complexity.score < 2, '字段名不该命中复杂度，实际 ' + e.complexity.score);
});

console.log('\n== 复杂度（文档 §2.3）==');

ok('C1 模板特化 + mutex 判最高档', () => {
  const e = evalMod([mk('a/a.hpp', '+ template <typename T> class X {};\n+ std::mutex m;')]);
  assert.strictEqual(e.complexity.score, 3, '实际 ' + e.complexity.score);
});

ok('C2 单处 ≥200 行正式代码判最高档', () => {
  const big = Array.from({ length: 210 }, (_, i) => '+ x' + i + ' = ' + i + ';').join('\n');
  const e = evalMod([mk('a/a.c', big)]);
  assert.strictEqual(e.complexity.score, 3, '实际 ' + e.complexity.score);
});

ok('C3 纯测试文件复杂度恒为 0', () => {
  const e = evalMod([mk('test/a_test.cpp', '+ std::mutex m;\n+ template <typename T> void f(){}')]);
  assert.strictEqual(e.complexity.score, 0, '实际 ' + e.complexity.score);
});

console.log('\n== 综合等级（文档 §3）==');

ok('D1 高关注：影响面 3（哪怕改动量 1）', () => {
  assert.strictEqual(A.gradeOf(1, 3, 0, false), 'high');
});
ok('D2 高关注：复杂度 3', () => {
  assert.strictEqual(A.gradeOf(1, 0, 3, false), 'high');
});
ok('D3 高关注：改动量 3 且影响面 ≥2', () => {
  assert.strictEqual(A.gradeOf(3, 2, 0, false), 'high');
});
ok('D4 中关注：改动量 3 但影响面 1', () => {
  assert.strictEqual(A.gradeOf(3, 1, 0, false), 'mid');
});
ok('D5 低关注：纯测试/文档且无影响面无复杂度（降档规则）', () => {
  assert.strictEqual(A.gradeOf(3, 0, 0, true), 'low',
    '226 行纯测试不该判中 —— 它不改变运行行为');
});
ok('D6 同样的分数，非测试就不降档', () => {
  assert.strictEqual(A.gradeOf(3, 0, 0, false), 'mid');
});

console.log('\n== 真实场景回归（starrocks MR）==');

ok('E1 9 行改配置项 → 高关注；134 行纯测试 → 低关注', () => {
  const cfg = evalMod([mk('fe/fe-core/src/main/java/com/starrocks/common/Config.java',
    '+    @ConfField(mutable = false, comment = "Timeout")\n+    public static long jdbc_connection_timeout_ms = 10000L;')]);
  const test = evalMod([mk('be/test/schema_fe_metrics_scanner_test.cpp',
    Array.from({ length: 130 }, (_, i) => '+ EXPECT_EQ(v' + i + ', ' + i + ');').join('\n'))]);
  assert.strictEqual(cfg.level, 'high', '配置项改动必须判高');
  assert.strictEqual(test.level, 'low', '纯测试改动必须判低');
  assert.ok(cfg.volume.codeLines < test.volume.codeLines, '行数上恰好是反过来的');
});

ok('E2 兜底模块（目录名）不因名字推断语义，只看实际命中', () => {
  const e = evalMod([mk('be/some/file.cpp', '+ int x = 1;')]);
  // 目录名 be 不该让它变成 core 或 contract
  assert.strictEqual(e.impact.why, 'production', '实际 ' + e.impact.why);
});

console.log('\n== 输出契约 ==');

ok('F1 结果必须含三段依据文案与等级文案（界面直接渲染）', () => {
  const e = evalMod([mk('a/a.c', '+ int a = 1;')]);
  for (const k of ['level', 'levelText', 'volume', 'impact', 'complexity', 'evidence']) {
    assert.ok(e[k] !== undefined, '缺少字段 ' + k);
  }
  assert.ok(e.impact.text && e.complexity.text, '影响面/复杂度必须有文案');
});

ok('F2 命中敏感面时必须给得出原始代码行（可核对）', () => {
  const e = evalMod([mk('a/A.java', '+    public int f() { return 1; }')]);
  assert.ok(e.evidence.contract.length > 0, '命中契约却没给证据');
  assert.ok(e.evidence.contract[0].file && e.evidence.contract[0].line, '证据要含文件与代码行');
});

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
