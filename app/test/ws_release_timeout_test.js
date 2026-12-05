// test/ws_release_timeout_test.js —— 临时检出的释放不能拖住任务终态
//
// 实测事故：说明已经跑完（进度里打了「完成：共 N 处说明，已保存」），
// 但 handler 的 finally 里 `await worktree.releaseAgentWorkspace(ws)` 卡住（git 在临时检出上挂起）
// → 任务永远停在 running、队列并发槽被占、MR 评论停在「进行中」两小时。
// 用户看到的是「说明跑完了却一直显示进行中」，而且同一份评审再也起不了新任务。
//
// 本组用例钉住：释放操作必须有超时兜底，超时后任务终态照常交给队列。
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const APP = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(APP, 'src/engine/explainer.js'), 'utf8');

let pass = 0, fail = 0;
const ok = (n, fn) => { try { fn(); pass++; console.log('  ✓ ' + n); } catch (e) { fail++; console.log('  ✗ ' + n + '\n    ' + (e.message || e)); } };

console.log('== 临时检出释放的超时兜底 ==');

ok('W1 释放调用被 Promise.race 包裹（不能裸 await）', () => {
  assert.ok(/Promise\.race\(/.test(SRC), '未找到 Promise.race —— 释放仍是裸 await，会卡住任务终态');
});

ok('W2 有明确的超时定时器（15s）且超时后会放行', () => {
  assert.ok(/setTimeout\([\s\S]{0,200}15000/.test(SRC), '未找到 15s 超时定时器');
  assert.ok(/释放临时检出超时/.test(SRC), '超时后没有留痕日志');
});

ok('W3 定时器 unref（不阻止进程退出）并被清理', () => {
  assert.ok(/\.unref\(\)/.test(SRC), '定时器未 unref');
  assert.ok(/clearTimeout\(wsTimer\)/.test(SRC), '定时器未清理');
});

ok('W4 释放失败被捕获且不影响任务结论（不能让异常冒出 finally）', () => {
  const m = /releaseAgentWorkspace\(ws\)[\s\S]{0,400}/.exec(SRC);
  assert.ok(m, '找不到释放调用');
  assert.ok(/catch\(/.test(m[0]), '释放失败未捕获');
});

ok('W5 actx.cleanup 也被保护（同步清理抛错同样不能拖住终态）', () => {
  const m = /if \(actx\) \{[\s\S]{0,160}\}/.exec(SRC);
  assert.ok(m, '找不到 actx.cleanup 块');
  assert.ok(/try\s*\{/.test(m[0]) && /catch/.test(m[0]), 'actx.cleanup 未包 try/catch');
});

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
