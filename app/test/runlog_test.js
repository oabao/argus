// test/runlog_test.js —— 后台运行日志（v2.15.28）
//
// 单测负责「不与网络耦合」的部分：
//   · 写入 / 增量游标 / 过滤 / 上限环形缓冲
//   · 打码（含嵌套对象、Bearer、apiKey）与单条截断
//   · 保留天数：过期文件被删、当天保留；天数越界回落默认
//   · 开关关闭时一条都不写
//   · 模型调用经 llm 注入点真实落一条 model 条目（用 stub fetch，不联网）
// 端到端（权限 403 / 页面可达 / 真实请求落盘）在 tests/checks/c16-runlog.js。
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRunLog } = require('../src/core/runlog');
const { createLlm, setRunLog } = require('../src/engine/llm');

let pass = 0, fail = 0;
async function ok(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + (e.message || e)); }
}
const dayStr = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');

(async () => {
  console.log('后台运行日志（v2.15.28）');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runlog-'));
  const mk = (settings) => createRunLog({
    dataDir: root,
    llm: { loadSettings: () => settings }
  });

  // 1. 开关
  await ok('1 关闭时 write 返回 null 且不落盘', () => {
    const rl = mk({ logEnabled: false });
    assert.strictEqual(rl.api({ path: '/api/x' }), null);
    assert.strictEqual(rl.listFiles().length, 0);
  });

  // 2. 写入 + 读取 + 游标
  const on = { logEnabled: true, logRetentionDays: 1 };
  const rl = mk(on);
  rl.api({ method: 'GET', path: '/api/a', status: 200, ms: 3 });
  rl.model({ model: 'm1', ok: true, resChars: 10 });
  rl.agent({ agent: 'claude', ok: true, callKind: 'journey' });
  await ok('2 三类条目都写进同一天的文件（api/model/agent）', () => {
    const t = rl.tail({});
    assert.deepStrictEqual(t.entries.map(e => e.kind), ['api', 'model', 'agent']);
    assert.ok(rl.listFiles()[0].name.startsWith('run-'));
  });
  await ok('3 since=seq 只回新条目，limit 生效', () => {
    const first = rl.tail({}).seq;
    rl.api({ method: 'POST', path: '/api/b', status: 500 });
    const inc = rl.tail({ since: first });
    assert.strictEqual(inc.entries.length, 1);
    assert.strictEqual(inc.entries[0].path, '/api/b');
    assert.strictEqual(rl.tail({ limit: 2 }).entries.length, 2);
  });
  await ok('4 kind / level / q 过滤', () => {
    assert.strictEqual(rl.tail({ kind: 'model' }).entries.every(e => e.kind === 'model'), true);
    assert.ok(rl.tail({ level: 'error' }).entries.every(e => e.level === 'error'));
    assert.ok(rl.tail({ q: '/api/b' }).entries.length >= 1);
  });

  // 3. 打码 + 截断
  await ok('5 嵌套对象里的 apiKey / Bearer 全部打码', () => {
    const rl2 = mk(Object.assign({ apiKey: 'sk-abcdef123456', agentToken: 'tk_abcdef123456' }, on));
    rl2.api({
      method: 'POST', path: '/api/s', status: 200,
      req: { apiKey: 'sk-abcdef123456', nested: { token: 'Bearer abcdefghij' }, list: ['sk-abcdef123456'] }
    });
    const all = JSON.stringify(rl2.tail({}).entries);
    assert.ok(all.indexOf('sk-abcdef123456') < 0, '不得出现明文 apiKey');
    assert.ok(all.indexOf('abcdefghij') < 0, '不得出现明文 Bearer');
    assert.ok(all.indexOf('***') >= 0, '应留下打码痕迹');
  });
  await ok('6 超长字符串被截断并标注原长', () => {
    const rl3 = mk(Object.assign({ logFieldMax: 300 }, on));
    rl3.api({ path: '/api/big', req: { blob: 'y'.repeat(5000) } });
    const e = rl3.tail({}).entries[0];
    assert.ok(String(e.req.blob).length < 800, '应被截断');
    assert.ok(/已截断/.test(String(e.req.blob)));
  });

  // 4. 保留天数
  await ok('7 保留 1 天：5 天前的文件被清、当天保留', () => {
    const rl4 = mk(on);
    const old = new Date(); old.setDate(old.getDate() - 5);
    const oldName = 'run-' + dayStr(old) + '.jsonl';
    fs.writeFileSync(path.join(rl4.dir(), oldName), '{}\n');
    rl4.api({ path: '/api/keep' });                 // 写入会顺带触发剪枝
    const left = rl4.listFiles().map(f => f.name);
    assert.ok(!left.includes(oldName), '过期文件应删除：' + left.join(','));
  });
  await ok('8 保留天数越界回落默认 1 天（不会出现 0 天把当天也删掉）', () => {
    const rl5 = mk({ logEnabled: true, logRetentionDays: 0 });
    assert.strictEqual(rl5.retentionDays(), 1);
    const rl6 = mk({ logEnabled: true, logRetentionDays: 999 });
    assert.strictEqual(rl6.retentionDays(), 30);
  });

  // 5. 模型调用落日志（stub fetch，不联网）
  await ok('9 模型调用（成功）落一条 model 条目，含模型名/长度/耗时', async () => {
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'runlog-llm-'));
    const settings = { provider: 'custom', apiKey: 'sk-test123456', baseUrl: 'http://127.0.0.1:9', model: 'stub-model', logEnabled: true };
    fs.writeFileSync(path.join(dir2, 'settings.json'), JSON.stringify(settings), 'utf8');   // createLlm 自己读这个文件
    const rl7 = createRunLog({ dataDir: dir2, llm: { loadSettings: () => settings } });
    setRunLog(rl7);
    const orig = global.fetch;
    global.fetch = async () => ({
      ok: true, status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: '好的，这是回答' } }] })
    });
    try {
      const llm = createLlm(dir2);
      const out = await llm.llmChat([{ role: 'user', content: '你好' }]);
      assert.strictEqual(out, '好的，这是回答');
      const m = rl7.tail({ kind: 'model' }).entries;
      assert.strictEqual(m.length, 1);
      assert.strictEqual(m[0].model, 'stub-model');
      assert.strictEqual(m[0].ok, true);
      assert.ok(m[0].resChars >= 4);
      assert.ok(m[0].raw.indexOf('这是回答') >= 0, '原始回答要能在日志里看到');
    } finally { global.fetch = orig; setRunLog(null); fs.rmSync(dir2, { recursive: true, force: true }); }
  });
  await ok('10 模型调用（失败）落一条 warn 条目，含失败原因', async () => {
    const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'runlog-llm2-'));
    const settings = { provider: 'custom', apiKey: 'sk-test123456', baseUrl: 'http://127.0.0.1:9', model: 'stub-model', logEnabled: true };
    fs.writeFileSync(path.join(dir3, 'settings.json'), JSON.stringify(settings), 'utf8');
    const rl8 = createRunLog({ dataDir: dir3, llm: { loadSettings: () => settings } });
    setRunLog(rl8);
    const orig = global.fetch;
    global.fetch = async () => ({ ok: false, status: 500, text: async () => 'boom' });
    try {
      const llm = createLlm(dir3);
      await assert.rejects(() => llm.llmChat([{ role: 'user', content: '你好' }]));
      const m = rl8.tail({ kind: 'model' }).entries;
      assert.strictEqual(m.length, 1);
      assert.strictEqual(m[0].ok, false);
      assert.ok(/LLM HTTP 500/.test(String(m[0].err)), '失败原因要记进日志：' + m[0].err);
    } finally { global.fetch = orig; setRunLog(null); fs.rmSync(dir3, { recursive: true, force: true }); }
  });

  try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
