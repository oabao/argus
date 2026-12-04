// app/test/webhook_params_test.js —— Webhook URL 上的按仓库配置（W1~W12）
//
// 依据 tests/acceptance/webhook-params.md
// 这组只测**纯解析**（零 IO、不启实例）：参数怎么读、非法怎么处理、上限在哪。
// 「参数真的能改变评审行为」由 tests/checks/c41-webhook-params.js 在真 HTTP 上验。
//
// 断言口径：写用户能感知的结果（「拼错的开关按没填处理」），不写内部字段名。
'use strict';
const assert = require('assert');
const path = require('path');
const P = require(path.join(__dirname, '..', 'src/gitlab/webhookParams'));

let pass = 0, fail = 0;
const ok = (name, fn) => {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
};

console.log('== W1 跳过目录 ==');
ok('W1 skipDirs=docs,vendor → 两个目录都被识别', () => {
  const r = P.parseWebhookParams('skipDirs=docs,vendor');
  assert.deepStrictEqual(r.skipDirs, ['docs', 'vendor']);
});
ok('W1b 目录分隔符兼容逗号/空格/分号/换行', () => {
  assert.deepStrictEqual(P.parseWebhookParams('skipDirs=docs, vendor;assets').skipDirs, ['docs', 'vendor', 'assets']);
  assert.deepStrictEqual(P.parseWebhookParams('skipDirs=' + encodeURIComponent('docs vendor')).skipDirs, ['docs', 'vendor']);
});
ok('W1c 多级目录与单个文件都能写（vendor/lib、CLAUDE.md、src/legacy.js）', () => {
  const r = P.parseWebhookParams('skipDirs=' + encodeURIComponent('vendor/lib, CLAUDE.md, src/legacy.js'));
  assert.deepStrictEqual(r.skipDirs, ['vendor/lib', 'CLAUDE.md', 'src/legacy.js']);
});
ok('W1d 首尾斜杠与 ./ 前缀会被剥掉（./docs/ → docs）', () => {
  assert.deepStrictEqual(P.parseWebhookParams('skipDirs=' + encodeURIComponent('/docs/, ./vendor/')).skipDirs, ['docs', 'vendor']);
});
ok('W1e 重复项去重', () => {
  assert.deepStrictEqual(P.parseWebhookParams('skipDirs=docs,docs,./docs').skipDirs, ['docs']);
});

console.log('\n== W2 跳过非代码文档 ==');
ok('W2 skipNonCode=1 → 开', () => assert.strictEqual(P.parseWebhookParams('skipNonCode=1').skipNonCode, true));
ok('W2b skipNonCode 认 true/yes/on/0/false/no/off（大小写不敏感）', () => {
  for (const v of ['true', 'TRUE', 'yes', 'On']) assert.strictEqual(P.parseWebhookParams('skipNonCode=' + v).skipNonCode, true, v);
  for (const v of ['0', 'false', 'no', 'off']) assert.strictEqual(P.parseWebhookParams('skipNonCode=' + v).skipNonCode, false, v);
});
ok('W2c 没写 → null（不是 false：调用方据此决定「不下发这个字段」）', () => {
  assert.strictEqual(P.parseWebhookParams('').skipNonCode, null);
});

console.log('\n== W3/W4 自动审稿与走读旅程 ==');
ok('W3 autoCritic=1 → true', () => assert.strictEqual(P.parseWebhookParams('autoCritic=1').autoCritic, true));
ok('W4 journey=1 → true', () => assert.strictEqual(P.parseWebhookParams('journey=1').journey, true));
ok('W5 flowchart=1 → true（前置条件由服务端另判，不在解析层吞掉）', () => {
  assert.strictEqual(P.parseWebhookParams('flowchart=1').flowchart, true);
});

console.log('\n== W6 非法值按没填处理 ==');
ok('W6 开关拼错（yesplease）→ null，并给一句提示', () => {
  const r = P.parseWebhookParams('skipNonCode=yesplease');
  assert.strictEqual(r.skipNonCode, null);
  assert.ok(r.notes.some(n => /skipNonCode/.test(n)), '没有提示：' + JSON.stringify(r.notes));
});
ok('W6b 路径逃逸（../etc）被丢掉，并提示', () => {
  const r = P.parseWebhookParams('skipDirs=' + encodeURIComponent('../etc, docs'));
  assert.deepStrictEqual(r.skipDirs, ['docs']);
  assert.ok(r.notes.some(n => /不合法/.test(n)), '没有提示：' + JSON.stringify(r.notes));
});
ok('W6c 单个 . 被丢掉（不能把整个仓库跳掉）', () => {
  assert.deepStrictEqual(P.parseWebhookParams('skipDirs=' + encodeURIComponent('., docs')).skipDirs, ['docs']);
});
ok('W6d 未知参数只提示不报错（不影响别的参数生效）', () => {
  const r = P.parseWebhookParams('skipDocz=1&skipNonCode=1');
  assert.strictEqual(r.skipNonCode, true);
  assert.ok(r.notes.some(n => /skipDocz/.test(n)), '没有提示：' + JSON.stringify(r.notes));
});

console.log('\n== W7 令牌双通道 ==');
ok('W7 token 从 URL 读到', () => assert.strictEqual(P.parseWebhookParams('token=abc123').token, 'abc123'));
ok('W7b token 过长视为没填（防复制错）', () => {
  const long = 'x'.repeat(P.MAX_TOKEN_LEN + 1);
  const r = P.parseWebhookParams('token=' + long);
  assert.strictEqual(r.token, '');
  assert.ok(r.notes.some(n => /token/.test(n)));
});

console.log('\n== W8 项目限定 ==');
ok('W8 project=12 → 记住项目 ID', () => assert.strictEqual(P.parseWebhookParams('project=12').project, '12'));
ok('W8b project 非数字 → 忽略并提示', () => {
  const r = P.parseWebhookParams('project=abc');
  assert.strictEqual(r.project, '');
  assert.ok(r.notes.some(n => /project/.test(n)));
});

console.log('\n== W9 老 URL 原样可用 ==');
ok('W9 不带参数 → hasAny=false，全部为 null/空', () => {
  const r = P.parseWebhookParams('');
  assert.strictEqual(r.hasAny, false);
  assert.strictEqual(r.skipNonCode, null);
  assert.deepStrictEqual(r.skipDirs, []);
});
ok('W9b 摘要为空串（老 URL 不该多出一句噪音）', () => {
  assert.strictEqual(P.summaryOf(P.parseWebhookParams('')), '');
});
ok('W9c 摘要能说清「这次按什么规则跑」', () => {
  const s = P.summaryOf(P.parseWebhookParams('skipDirs=docs&skipNonCode=1&autoCritic=1&journey=1'));
  assert.ok(/跳过目录/.test(s) && /跳过非代码文档/.test(s) && /自动审稿/.test(s) && /走读旅程/.test(s), s);
});

console.log('\n== W11 上限 ==');
ok('W11 超过 50 个目录：截断到 50，并说明忽略了几个', () => {
  const many = Array.from({ length: 60 }, (_, i) => 'd' + i).join(',');
  const r = P.parseWebhookParams('skipDirs=' + encodeURIComponent(many));
  assert.strictEqual(r.skipDirs.length, P.MAX_DIRS);
  assert.ok(r.notes.some(n => /上限/.test(n)), JSON.stringify(r.notes));
});
ok('W11b 单项超长（>200 字）被丢掉', () => {
  const r = P.parseWebhookParams('skipDirs=' + encodeURIComponent('x'.repeat(201) + ', docs'));
  assert.deepStrictEqual(r.skipDirs, ['docs']);
});
ok('W11c 超量参数不会抛异常（服务不能被一条 URL 拖垮）', () => {
  const huge = 'skipDirs=' + encodeURIComponent('a'.repeat(50000));
  assert.doesNotThrow(() => P.parseWebhookParams(huge));
});

console.log('\n== 额外：解析来源兼容 ==');
ok('能从 URLSearchParams 对象解析（服务端实际传入形态）', () => {
  const u = new URL('http://x/api/webhook/gitlab?skipDirs=docs&skipNonCode=1');
  const r = P.parseWebhookParams(u.search.slice(1));
  assert.deepStrictEqual(r.skipDirs, ['docs']);
  assert.strictEqual(r.skipNonCode, true);
});
ok('查询串带前导 ? 也能解析', () => {
  assert.deepStrictEqual(P.parseWebhookParams('?skipDirs=docs').skipDirs, ['docs']);
});

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
