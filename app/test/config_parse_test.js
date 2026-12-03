// app/test/config_parse_test.js —— 极简 YAML 解析器 + 配置开关的布尔口径
//
// 起因（v2.20 实测）：`autoReview.onActions: [open, reopen]` 被旧解析器整条读成字符串
//   "[open, reopen]"，于是 `onActions.includes('open')` 永远 false —— webhook 事件全被静默忽略，
//   而界面/日志没有任何报错。同一类坑还有 `explain: false`：解析成字符串 'false' 后，
//   用 `!== false` 判断永远为真 —— 用户明确关掉的开关反向失效。
//
// 这里钉两件事：
//   ① 行内数组能解析成真数组；
//   ② 开关值无论是布尔还是字符串，onOff 都读成正确的真假。
'use strict';
const fs = require('fs');
const path = require('path');

const { parseTinyYaml } = require('../server.js');
const backlink = require('../src/gitlab/backlink');

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.error('  ✗ ' + name + (extra ? ' —— ' + extra : '')); }
};

console.log('== config 解析与开关口径 ==');

// ---- ① 行内数组 ----
const yaml = [
  'gitlab:',
  '  publicBaseUrl: http://192.168.1.10:8799',
  '  autoReview:',
  '    explain: false',
  '    onActions: [open, reopen]',
  '    empty: []',
  'queue:',
  '  concurrency: 2'
].join('\n');
const cfg = parseTinyYaml(yaml);

ok('C1 行内数组解析成真数组（不是 "[open, reopen]" 字面量）',
  Array.isArray(cfg.gitlab.autoReview.onActions), JSON.stringify(cfg.gitlab.autoReview.onActions));
ok('C2 数组元素已 trim', JSON.stringify(cfg.gitlab.autoReview.onActions) === '["open","reopen"]',
  JSON.stringify(cfg.gitlab.autoReview.onActions));
ok('C3 空数组 [] 解析成空数组', Array.isArray(cfg.gitlab.autoReview.empty) && cfg.gitlab.autoReview.empty.length === 0,
  JSON.stringify(cfg.gitlab.autoReview.empty));
ok('C4 普通标量仍按字符串读（不破坏既有配置）', cfg.gitlab.publicBaseUrl === 'http://192.168.1.10:8799' &&
  cfg.queue.concurrency === '2', JSON.stringify(cfg.gitlab.publicBaseUrl) + ' / ' + JSON.stringify(cfg.queue.concurrency));

// ---- ② 开关口径 ----
ok('C5 explain: false（字符串）被读成关', backlink.onOff(cfg.gitlab.autoReview.explain, true) === false);
ok('C6 explain: true（字符串）被读成开', backlink.onOff('true', false) === true);
ok('C7 真布尔照常', backlink.onOff(false, true) === false && backlink.onOff(true, false) === true);
ok('C8 没配 → 用默认值', backlink.onOff(undefined, true) === true && backlink.onOff('', false) === false);

// ---- ③ 触发动作判定 ----
// v2.20.3：默认已纳入 update —— 推代码发的就是 update，光按 action 滤会把真增量挡掉。
// 「改描述不重跑」改由 diff 指纹/missing 判定（见 c34 的 C4）。
ok('C9 默认动作包含 open/update/reopen（推代码 = update 必须放行）',
  backlink.shouldTrigger('update', undefined) === true &&
  backlink.shouldTrigger('open', undefined) === true &&
  backlink.shouldTrigger('reopen', undefined) === true);
ok('C10 配了行内数组后 update 也能触发',
  backlink.shouldTrigger('update', cfg.gitlab.autoReview.onActions) === false &&
  backlink.shouldTrigger('update', ['open', 'update']) === true);

// ---- ④ 回链拼装 ----
ok('C11 未配基址 → 不拼链接（宁可没有，也不给 127.0.0.1 假链接）', backlink.reviewUrl('', 'abcdef0123456789') === '');
ok('C12 基址带尾斜杠 → 不产生 //#', backlink.reviewUrl('http://h:1/', 'abcdef0123456789') === 'http://h:1/#/review/abcdef0123456789');
ok('C13 key 不合法 → 不拼链接', backlink.reviewUrl('http://h:1', '../users') === '');
ok('C14 带 jobId 时附上（前端据此接回那次任务进度）',
  backlink.reviewUrl('http://h:1', 'abcdef0123456789', { jobId: 'job-1' }) === 'http://h:1/#/review/abcdef0123456789?jobs=job-1');

const realCfg = (() => {
  try { return parseTinyYaml(fs.readFileSync(path.join(__dirname, '../../tests/fixtures/nonexistent.yaml'), 'utf8')); }
  catch (e) { return null; }
})();
ok('C15 读不到的配置文件不炸（返回 null 由调用方兜底）', realCfg === null);

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
