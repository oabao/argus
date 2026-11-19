// test/agentctx_test.js —— v2.11.1（P2）：长背景 / 知识库文档落到 agent 可读目录
// node test/agentctx_test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { materializeAgentCtx, DOC_COUNT_MAX, DOC_MAX } = require('../src/engine/agentctx');

let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + (e.message || e)); }
}

console.log('agent 参考资料落盘测试（v2.11.1）');

ok('写入：intent.md + kb/*.md + README 索引，并给出 note', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'actx-'));
  const r = materializeAgentCtx(repo, {
    intentRaw: '要做租户 TTL 清理，边界：时区、天数上限。',
    kbDocs: [{ name: '设计文档 A', content: '架构说明……' }, { name: '需求 B', content: '需求描述……' }]
  });
  assert.ok(r.dir && fs.existsSync(path.join(repo, '.argus')), '应创建 .argus');
  assert.ok(fs.existsSync(path.join(repo, '.argus', 'intent.md')));
  const kbDir = path.join(repo, '.argus', 'kb');
  assert.strictEqual(fs.readdirSync(kbDir).length, 2, '两篇文档都应落盘');
  const idx = fs.readFileSync(path.join(repo, '.argus', 'README.md'), 'utf8');
  assert.ok(idx.includes('intent.md') && idx.includes('kb/'), '索引应列出两类文件');
  assert.ok(r.note.includes('.argus/') && r.note.includes('自行读取'), 'note 应指引 agent 自己读');
  assert.deepStrictEqual(r.wrote, { intent: true, kb: 2 });
  r.cleanup();
  assert.ok(!fs.existsSync(path.join(repo, '.argus')), 'cleanup 应删除 .argus');
  fs.rmSync(repo, { recursive: true, force: true });
});

ok('只在有内容时生成 note；空输入不建目录', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'actx0-'));
  const r = materializeAgentCtx(repo, { intentRaw: '', kbDocs: [] });
  assert.strictEqual(r.note, '');
  assert.strictEqual(r.wrote.intent, false);
  assert.strictEqual(r.wrote.kb, 0);
  fs.rmSync(repo, { recursive: true, force: true });
});

ok('上限：单篇截断、篇数封顶、非法文件名被规整', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'actx2-'));
  const docs = [];
  for (let i = 0; i < DOC_COUNT_MAX + 5; i++) docs.push({ name: 'a/b:c*' + i, content: 'x'.repeat(100) });
  const r = materializeAgentCtx(repo, { intentRaw: 'y'.repeat(DOC_MAX * 2), kbDocs: docs });
  assert.ok(r.wrote.kb <= DOC_COUNT_MAX, '篇数应封顶');
  assert.ok(fs.readFileSync(path.join(repo, '.argus', 'intent.md'), 'utf8').length <= DOC_MAX, '单篇应截断');
  const names = fs.readdirSync(path.join(repo, '.argus', 'kb'));
  assert.ok(names.every(n => !/[\\/:*?"<>|]/.test(n)), '文件名应被规整');
  r.cleanup();
  fs.rmSync(repo, { recursive: true, force: true });
});

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
