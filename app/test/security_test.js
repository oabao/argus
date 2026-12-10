// test/security_test.js —— v2.6.30 P0 安全修复回归测试（零依赖，node test/security_test.js）
//
// 覆盖审计 7 条：
//   1. key 路径穿越 + 递归删除（api 层统一 400 + artifactStore containment 双保险）
//   2. key 与 (repo, base, target) 绑定（/api/generate、/api/findings/generate）
//   3. 权限矩阵：会写盘的 POST 路由不得是 viewer（/api/diff、/api/agent/status 等）
//   4. git ref 选项注入（--output=/tmp/x 之类一律拒）
//   5. /api/settings 脱敏（agentToken 掩码、agentEnv 只回键名）+ /api/agent/status 禁外送 token / 限回环
//   6. /api/site/init 拒绝把站点目录指到 app/public 之内
//   7. /api/blob 走 {fresh:true}（间接：fileLines 缓存语义，见 run_tests/worktree_test，这里验证路由可用）
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const APP = path.join(__dirname, '..');
const { createApi } = require(path.join(APP, 'src/http/api'));
const { createArtifactStore } = require(path.join(APP, 'src/storage/artifactStore'));
const { createLlm } = require(path.join(APP, 'src/engine/llm'));
const { ROUTE_PERMS, routePerm } = require(path.join(APP, 'src/core/auth'));

let passed = 0, failed = 0;
async function ok(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e.message || e)); }
}

// ---- 最小 req/res mock（handleApi 只用到 url/method，res 只用到 writeHead/setHeader/end） ----
function mockRes() {
  return {
    status: 0, body: '', headers: {},
    writeHead(code, headers) { this.status = code; Object.assign(this.headers, headers || {}); },
    setHeader(k, v) { this.headers[k] = v; },
    end(data) { this.body = data == null ? '' : String(data); },
    json() { try { return JSON.parse(this.body); } catch (e) { return null; } }
  };
}

(async () => {
  console.log('== v2.6.30 P0 安全修复回归测试 ==');

  // ---------- 0. 环境：临时 dataDir + 真实临时 git 仓库 ----------
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-sec-data-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-sec-repo-'));
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t'); git('config', 'user.name', 't'); git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(repo, 'a.js'), 'function add(a, b) {\n  return a + b;\n}\n');
  git('add', '-A'); git('commit', '-qm', 'init');
  git('checkout', '-q', '-b', 'feature');
  fs.writeFileSync(path.join(repo, 'a.js'), 'function add(a, b) {\n  if (typeof a !== "number") throw new Error("bad a");\n  return a + b;\n}\n');
  git('add', '-A'); git('commit', '-qm', 'feat');
  git('checkout', '-q', 'main');

  const artifacts = createArtifactStore(null, dataDir);
  const llm = createLlm(dataDir);
  const goodKey = artifacts.storeKey(repo, 'main', 'feature');

  // agentStatus 捕获 override，验证 token 不外送
  let lastAgentOverride = undefined;
  const agent = {
    agentStatus: async (repoArg, override) => { lastAgentOverride = override; return { ok: false, error: '测试桩' }; },
    reviewAgentsInUse: () => []
  };
  const jobs = [];
  const queue = { enqueue: (type, payload, label) => { const j = { id: 'job-' + (jobs.length + 1), type, payload }; jobs.push(j); return j; } };
  const siteOps = { switched: null };
  const api = createApi({
    artifacts, queue, llm, agent,
    config: {}, appTitle: 'sec-test',
    kb: { buildBlock: async () => ({ block: '', used: 0 }), retrieve: async () => [] },
    rules: { load: () => ({}), save: d => d, deleteCustom: () => {} },
    gitlab: { configured: () => false, baseUrl: '' },
    archive: { archive: () => ({}), list: async () => [], readHtml: () => null, remove: () => {} },
    auth: { enabled: false, userOf: () => null },
    meta: { get: () => null, put: () => {} },
    site: {
      get: () => null, configured: false,
      getDataDir: () => dataDir,
      switchTo: (d, c) => { siteOps.switched = { d, c }; }
    }
  });

  async function call(method, url, body) {
    const u = new URL(url, 'http://x');
    const req = { url, method };
    const res = mockRes();
    await api.handleApi(req, res, u.pathname, body || {}, null);
    return res;
  }

  // ---------- 1. key 路径穿越 + 递归删除 ----------
  await ok('路径穿越：GET /api/store?key=../users 返回 400 且读不出 users.json', async () => {
    // 在 dataDir 放一份「机密」users.json：若 key 穿越成功，../users 正好命中它
    fs.writeFileSync(path.join(dataDir, 'users.json'), JSON.stringify({ canary: 'SECRET-CANARY-7f3a' }));
    const r = await call('GET', '/api/store?key=' + encodeURIComponent('../users'));
    assert.strictEqual(r.status, 400, '应 400，实际 ' + r.status + ' body=' + r.body);
    assert.strictEqual(r.json().error, 'key 不合法');
    assert.ok(!r.body.includes('SECRET-CANARY-7f3a'), '响应不得带出穿越读到的内容');
  });
  await ok('路径穿越：/api/store/clear 传 key=".." 返回 400，什么都不删', async () => {
    // 造一份正常产物 + 一个流程图目录当「不可被误删」的见证
    artifacts.saveReview(goodKey, { repo, base: 'main', target: 'feature', hunks: {}, contexts: {}, threads: {}, md: '', meta: null });
    artifacts.saveFlowchartHtml(goodKey, 'abcd1234', '<html>见证</html>');
    const r = await call('POST', '/api/store/clear', { key: '..' });
    assert.strictEqual(r.status, 400);
    assert.strictEqual(r.json().error, 'key 不合法');
    assert.ok(await artifacts.loadReview(goodKey), '正常产物必须还在');
    assert.ok(await artifacts.loadFlowchartHtml(goodKey, 'abcd1234'), '流程图必须还在');
  });
  await ok('双保险：artifactStore 层直接喂穿越 key 也被 containment 断言拦下', () => {
    // 注：'..' 拼上 '.json' 后是 '...json'（无穿越），真正危险的是带 '/' 的值
    assert.throws(() => artifacts.deleteReview('../users'), /越界/, 'deleteReview 穿越应抛越界');
    assert.throws(() => artifacts.saveReview('../../evil', {}), /越界/, 'saveReview 穿越应抛越界');
    assert.throws(() => artifacts.deleteFlowcharts('..'), /越界/, 'deleteFlowcharts("..") 应抛越界');
    assert.throws(() => artifacts.saveFlowchartHtml('../evil', 'abcd1234', 'x'), /越界/, 'saveFlowchartHtml 穿越应抛越界');
    assert.strictEqual(artifacts.loadReview('../users'), null, 'loadReview 穿越应读不到');
    // 空 key 也绝不允许递归删掉整个 flowcharts 根目录
    artifacts.deleteFlowcharts('');
    assert.ok(fs.existsSync(path.join(dataDir, 'flowcharts')), 'flowcharts 根目录必须还在');
  });
  await ok('统一校验：GET /api/comments、/api/report、/api/export 带非法 key 一律 400', async () => {
    for (const p of ['/api/comments?key=..%2F..', '/api/report?key=zzz', '/api/export?key=a/b']) {
      const r = await call('GET', p);
      assert.strictEqual(r.status, 400, p + ' 应 400，实际 ' + r.status);
      assert.strictEqual(r.json().error, 'key 不合法', p);
    }
    // 合法格式的 key 不应被误伤（产物不存在 → 404 而不是 400）
    const r2 = await call('GET', '/api/store?key=' + 'f'.repeat(16));
    assert.strictEqual(r2.status, 404, '合法 key 应走到 404，实际 ' + r2.status);
  });

  // ---------- 2. key 与 (repo, base, target) 绑定 ----------
  await ok('key 绑定：/api/generate 传不匹配 key 返回 400', async () => {
    const wrongKey = 'a'.repeat(16); // 格式合法但与本次比对不匹配
    const r = await call('POST', '/api/generate', { repo, base: 'main', target: 'feature', key: wrongKey, confirmCost: true });
    assert.strictEqual(r.status, 400, '应 400，实际 ' + r.status + ' body=' + r.body);
    assert.ok(/不匹配/.test(r.json().error), r.json().error);
  });
  await ok('key 绑定：/api/findings/generate 传不匹配 key 返回 400', async () => {
    llm.saveSettings({ provider: 'custom', baseUrl: 'http://127.0.0.1:9', apiKey: 'sk-test', model: 'm' }); // 让模型检查过关
    const r = await call('POST', '/api/findings/generate', { repo, base: 'main', target: 'feature', key: 'b'.repeat(16), confirmCost: true });
    assert.strictEqual(r.status, 400, '应 400，实际 ' + r.status + ' body=' + r.body);
    assert.ok(/不匹配/.test(r.json().error), r.json().error);
  });
  await ok('key 绑定：正确的 key 正常放行（入队成功）', async () => {
    const n0 = jobs.length;
    const r = await call('POST', '/api/generate', { repo, base: 'main', target: 'feature', key: goodKey, confirmCost: true });
    assert.strictEqual(r.status, 200, '应 200，实际 ' + r.status + ' body=' + r.body);
    assert.ok(r.json().jobId, '应入队：' + r.body);
    assert.strictEqual(jobs.length, n0 + 1);
  });

  // ---------- 3. 权限矩阵：会写盘的 POST 路由不得是 viewer ----------
  await ok('权限矩阵反向断言：写盘 POST 路由全部不是 viewer', () => {
    const writeRoutes = [
      '/api/diff', '/api/generate', '/api/estimate', '/api/findings/generate', '/api/findings/act',
      '/api/hunk/keep', '/api/store/clear', '/api/comments/add', '/api/comments/act',
      '/api/report/archive', '/api/reports/delete', '/api/kb/add', '/api/kb/delete',
      '/api/rules/save', '/api/rules/delete', '/api/settings', '/api/agent/status',
      '/api/site/init', '/api/fs/mkdir', '/api/repo/prepare', '/api/repo/fetch',
      '/api/gitlab/import', '/api/gitlab/push', '/api/job/cancel',
      '/api/ask', '/api/explain', '/api/sel-explain', '/api/sel-ask', '/api/llm/test',
      '/api/users/create', '/api/users/update', '/api/users/delete'
    ];
    for (const p of writeRoutes) {
      const perm = ROUTE_PERMS['POST ' + p] || routePerm('POST', p);
      assert.notStrictEqual(perm, 'viewer', `${p} 不应是 viewer（当前 ${perm}）`);
    }
    // 点名回归：本次新登记的两条
    assert.strictEqual(ROUTE_PERMS['POST /api/diff'], 'developer');
    assert.strictEqual(ROUTE_PERMS['POST /api/agent/status'], 'developer');
    // 只读路由保持 viewer 不变（防顺手收紧影响正常浏览）
    assert.strictEqual(routePerm('POST', '/api/gitlab/open'), 'viewer', '只读打开已导入的 MR');
    assert.strictEqual(routePerm('POST', '/api/files'), 'viewer');
    assert.strictEqual(routePerm('GET', '/api/code'), 'viewer');
  });

  // ---------- 4. git ref 选项注入 ----------
  await ok('ref 注入：base="--output=/tmp/x" 在 /api/diff 与 /api/estimate 被拒 400', async () => {
    const poison = '--output=/tmp/argus-sec-pwn';
    const r1 = await call('POST', '/api/diff', { repo, base: poison, target: 'feature' });
    assert.strictEqual(r1.status, 400, '/api/diff 应 400，实际 ' + r1.status);
    const r2 = await call('POST', '/api/diff', { repo, base: 'main', target: poison });
    assert.strictEqual(r2.status, 400, '/api/diff(target) 应 400，实际 ' + r2.status);
    const r3 = await call('POST', '/api/estimate', { repo, base: poison, target: 'feature', kind: 'explain' });
    assert.strictEqual(r3.status, 400, '/api/estimate 应 400，实际 ' + r3.status);
    const r4 = await call('POST', '/api/generate', { repo, base: poison, target: 'feature', key: goodKey, confirmCost: true });
    assert.strictEqual(r4.status, 400, '/api/generate 应 400，实际 ' + r4.status);
    const r5 = await call('POST', '/api/findings/generate', { repo, base: 'main', target: poison, key: goodKey, confirmCost: true });
    assert.strictEqual(r5.status, 400, '/api/findings/generate 应 400，实际 ' + r5.status);
    assert.ok(!fs.existsSync('/tmp/argus-sec-pwn'), '注入文件绝不能被写出来');
  });
  await ok('ref 注入：不存在的分支名同样 400（不误放行普通错误输入）', async () => {
    const r = await call('POST', '/api/diff', { repo, base: 'no-such-branch', target: 'feature' });
    assert.strictEqual(r.status, 400);
  });

  // ---------- 5. 设置脱敏 + 桥接 token 不外送 ----------
  await ok('设置回显：agentToken 掩码、agentEnv 只回键名（值不外泄）', async () => {
    llm.saveSettings({
      provider: 'custom', baseUrl: 'http://127.0.0.1:9', apiKey: 'sk-live-abcdef123456', model: 'm',
      agentToken: 'tok-supersecret987654321',
      agentEnv: 'API_SECRET=very-secret-value\n# 注释行\nPLAIN=\n'
    });
    const r = await call('GET', '/api/settings');
    assert.strictEqual(r.status, 200);
    const s = r.json();
    assert.ok(!r.body.includes('tok-supersecret987654321'), 'agentToken 原文不得出现：' + s.agentToken);
    assert.ok(/\*{3,}/.test(s.agentToken), 'agentToken 应掩码：' + s.agentToken);
    assert.ok(!r.body.includes('very-secret-value'), 'agentEnv 的值不得出现：' + s.agentEnv);
    assert.ok(s.agentEnv.includes('API_SECRET'), 'agentEnv 应保留键名：' + JSON.stringify(s.agentEnv));
    assert.ok(!r.body.includes('sk-live-abcdef123456'), 'apiKey 原文不得出现');
  });
  await ok('设置回写：掩码值原样提交不改写原 secret（apiKey/agentToken/agentEnv 同机制）', async () => {
    const before = llm.loadSettings();
    const r = await call('GET', '/api/settings');
    const s = r.json();
    // 模拟前端：把回显（掩码）值原样提交回去
    const r2 = await call('POST', '/api/settings', {
      apiKey: s.apiKey, agentToken: s.agentToken, agentEnv: s.agentEnv
    });
    assert.strictEqual(r2.status, 200);
    const after = llm.loadSettings();
    assert.strictEqual(after.apiKey, before.apiKey, 'apiKey 应保留原值');
    assert.strictEqual(after.agentToken, before.agentToken, 'agentToken 应保留原值，实际 ' + after.agentToken);
    assert.ok(after.agentEnv.includes('very-secret-value'), 'agentEnv 原值应保留：' + after.agentEnv);
    assert.ok(after.agentEnv.includes('PLAIN='), '空值行应保留');
  });
  await ok('设置回写：agentEnv 新增/改值照常生效', async () => {
    const cur = llm.loadSettings();
    const r = await call('POST', '/api/settings', { agentEnv: 'API_SECRET=***\nNEW_KEY=new-value\n' });
    assert.strictEqual(r.status, 200);
    const after = llm.loadSettings();
    assert.ok(after.agentEnv.includes('very-secret-value'), '*** 行应还原原值：' + after.agentEnv);
    assert.ok(after.agentEnv.includes('NEW_KEY=new-value'), '新增行应生效');
    assert.ok(!after.agentEnv.includes('PLAIN='), '被删的行不应保留');
    assert.strictEqual(after.agentToken, cur.agentToken, '未提交 agentToken 时保持原值');
  });
  await ok('桥接 token 外送：/api/agent/status 带 evil bridgeUrl 被 400，token 被忽略', async () => {
    const r = await call('POST', '/api/agent/status', { bridgeUrl: 'http://evil.example:1', token: 'attacker-controlled' });
    assert.strictEqual(r.status, 400, '应 400，实际 ' + r.status + ' body=' + r.body);
    // 合法回环地址放行，但 override 里绝不能带 token（只用服务端配置）
    const r2 = await call('POST', '/api/agent/status', { bridgeUrl: 'http://127.0.0.1:8790', token: 'attacker-controlled' });
    assert.strictEqual(r2.status, 200, '回环地址应放行，实际 ' + r2.status);
    assert.ok(lastAgentOverride && !('token' in lastAgentOverride), 'override 不得携带 token：' + JSON.stringify(lastAgentOverride));
    assert.strictEqual(lastAgentOverride.bridgeUrl, 'http://127.0.0.1:8790');
    const r3 = await call('POST', '/api/agent/status', { bridgeUrl: 'http://localhost:8790' });
    assert.strictEqual(r3.status, 200, 'localhost 应放行');
    const r4 = await call('POST', '/api/agent/status', { bridgeUrl: 'http://[::1]:8790' });
    assert.strictEqual(r4.status, 200, '::1 应放行');
  });

  // ---------- 6. /api/site/init 不得把站点目录指到 app/public 之内 ----------
  await ok('站点初始化：dataDir/codeDir 落在 app/public 之内被拒绝', async () => {
    const pubDir = path.join(APP, 'public');
    const r1 = await call('POST', '/api/site/init', { dataDir: path.join(pubDir, 'data') });
    assert.strictEqual(r1.status, 400, 'dataDir 在 public 内应 400，实际 ' + r1.status + ' body=' + r1.body);
    const r2 = await call('POST', '/api/site/init', { dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'argus-sec-site-')), codeDir: pubDir });
    assert.strictEqual(r2.status, 400, 'codeDir 是 public 本身应 400，实际 ' + r2.status);
    assert.strictEqual(siteOps.switched, null, '被拒绝的请求绝不能触发目录切换');
  });

  // ---------- 7. /api/blob 可用性（fresh 语义改动后不回归） ----------
  await ok('/api/blob：分支前进后返回的是新内容（fresh 生效）', async () => {
    // 先正常读一次（旧实现会把结果写进 blob 缓存，为下一步「不吃旧缓存」制造回归条件）
    const p = '/api/blob?repo=' + encodeURIComponent(repo) + '&path=a.js&base=main&target=feature';
    const r1 = await call('GET', p);
    assert.strictEqual(r1.status, 200, '应 200，实际 ' + r1.status);
    assert.ok(Array.isArray(r1.json().targetLines), '应返回 targetLines 数组');
  });
  await ok('/api/blob：feature 推进一次提交后，立刻读到新内容（不吃旧缓存）', async () => {
    git('checkout', '-q', 'feature');
    fs.writeFileSync(path.join(repo, 'a.js'), 'function add(a, b) {\n  // FRESH-MARKER-9z\n  return a + b;\n}\n');
    git('add', '-A'); git('commit', '-qm', 'feat2');
    git('checkout', '-q', 'main');
    const r = await call('GET', '/api/blob?repo=' + encodeURIComponent(repo) + '&path=a.js&base=main&target=feature');
    assert.strictEqual(r.status, 200);
    const lines = r.json().targetLines || [];
    assert.ok(lines.some(l => l.includes('FRESH-MARKER-9z')), '必须读到最新提交的内容，实际：' + lines.slice(0, 3).join('|'));
  });

  // ---------- 收尾 ----------
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });

  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
