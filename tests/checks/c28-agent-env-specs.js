// tests/checks/c28-agent-env-specs.js —— agent 环境变量规格的一致性（AG-04）
//
// 为什么值得单开：这份规格决定「界面让用户填什么」，一旦和程序实际认的东西不一致，
// 就是「填了却没用」——最难自查的一类错（选 dsh 却照 ANTHROPIC_* 填，必然 MISSING_CREDENTIAL）。
// 规格只有一份：app/public/agent-env-specs.json。这组用例钉住四条边界：
//   ① 每个 agent 都有条目，必需的 key 必须标 required；
//   ② followKey 必须指向同一个 agent 内的字段（否则「按主模型补齐」点了没反应）；
//   ③ 字段名必须是合法且**不被桥接拒绝**的变量名（PATH / NODE_OPTIONS 这类会被 sanitizeEnv 丢掉，
//      写进规格就是骗用户）；
//   ④ 桥接 /status 透出的 envSpecs 与文件一致，且前端源码里没有第二份硬编码。
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const H = require('../lib/harness');
const { ROOT, APP } = H;

const R = H.createRunner('agent 环境变量规格（AG-04 单一真源 / 不骗用户）');
R.begin();

const SPEC_FILE = path.join(APP, 'public', 'agent-env-specs.json');
const BRIDGE = path.join(ROOT, 'local-agent', 'server.js');

// 与桥接 sanitizeEnv 的黑名单保持一致（这些变量会被拒，填了也传不下去）
const DENY = new Set(['PATH', 'NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD', 'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'BASH_ENV', 'ENV', 'SHELLOPTS', 'PS4', 'IFS',
  'PYTHONPATH', 'PYTHONSTARTUP', 'GIT_EXTERNAL_DIFF', 'GIT_SSH_COMMAND']);

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = require('net').createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  let specs = null;
  try { specs = JSON.parse(fs.readFileSync(SPEC_FILE, 'utf8')); } catch (e) { /* 下面判 */ }
  R.check('规格文件存在且是合法 JSON', !!specs, SPEC_FILE);
  if (!specs) { process.exit(R.done() ? 1 : 0); }

  const agents = Object.keys(specs).filter(k => k.slice(0, 1) !== '_');
  const want = ['claude', 'costrict', 'opencode', 'codex', 'dsh', 'custom'];
  R.check('每个 agent 都有规格条目（claude/costrict/opencode/codex/dsh/custom）',
    want.every(a => agents.includes(a)), JSON.stringify(agents));

  // ---------- ① 必需的 key ----------
  const keysOf = (a) => ((specs[a] || {}).fields || []).map(f => f.key);
  R.check('dsh 的规格里有 DEEPSEEK_API_KEY 且标为必填',
    ((specs.dsh || {}).fields || []).some(f => f.key === 'DEEPSEEK_API_KEY' && f.required === true),
    JSON.stringify(keysOf('dsh')));
  R.check('claude 的规格里有 ANTHROPIC_AUTH_TOKEN 且标为必填',
    ((specs.claude || {}).fields || []).some(f => f.key === 'ANTHROPIC_AUTH_TOKEN' && f.required === true),
    JSON.stringify(keysOf('claude')));
  R.check('claude 的规格覆盖用户实际那套（端点 / 主模型 / 三个 DEFAULT_*）',
    ['ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL',
      'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL'].every(k => keysOf('claude').includes(k)),
    JSON.stringify(keysOf('claude')));
  R.check('dsh 的规格里没有 ANTHROPIC_*（那正是填了没用的坑）',
    !keysOf('dsh').some(k => /^ANTHROPIC_/.test(k)), JSON.stringify(keysOf('dsh')));
  R.check('dsh 声明 modelVia=patch（模型经 --patch 传，界面据此提示）',
    (specs.dsh || {}).modelVia === 'patch', JSON.stringify(specs.dsh && specs.dsh.modelVia));

  // ---------- ② followKey 必须指向同 agent 内的字段 ----------
  const badFollow = [];
  Object.keys(specs).filter(k => k.slice(0, 1) !== '_').forEach((a) => {
    const ks = keysOf(a);
    ((specs[a] || {}).fields || []).forEach((f) => {
      if (f.followKey && !ks.includes(f.followKey)) badFollow.push(a + '.' + f.key + '→' + f.followKey);
    });
  });
  R.check('followKey 全部指向同一 agent 内的字段（否则「按主模型补齐」点了没反应）',
    badFollow.length === 0, JSON.stringify(badFollow));

  // ---------- ③ 变量名合法且不被桥接拒绝 ----------
  const badKey = [];
  Object.keys(specs).filter(k => k.slice(0, 1) !== '_').forEach((a) => {
    ((specs[a] || {}).fields || []).forEach((f) => {
      if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(f.key) || DENY.has(f.key)) badKey.push(a + '.' + f.key);
    });
  });
  R.check('字段名都是合法变量名，且不在桥接的黑名单里（PATH/NODE_OPTIONS 这类填了会被丢掉）',
    badKey.length === 0, JSON.stringify(badKey));

  // ---------- ④ 桥接 /status 透出的与文件一致 ----------
  const TMP = fs.mkdtempSync(path.join(require('os').tmpdir(), 'argus-specs-'));
  const CFG = path.join(TMP, 'config.json');
  fs.writeFileSync(CFG, JSON.stringify({ agent: 'claude', reposRoot: TMP, projects: {}, timeoutMs: 20000, env: {}, agents: {} }));
  const port = await freePort();
  const child = spawn(process.execPath, [BRIDGE], {
    cwd: TMP, env: Object.assign({}, process.env, { GDE_CONFIG: CFG, GDE_PORT: String(port) }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', () => {});

  let status = null;
  for (let i = 0; i < 40 && !status; i++) {
    try {
      status = await new Promise((res, rej) => {
        http.get({ host: '127.0.0.1', port, path: '/status' }, (r) => {
          let b = ''; r.setEncoding('utf8');
          r.on('data', d => { b += d; });
          r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { res(null); } });
        }).on('error', rej);
      });
    } catch (_) { await wait(150); }
  }
  R.check('桥接能拉起并响应 /status', !!status);
  if (status) {
    const es = status.envSpecs || {};
    const esKeys = Object.keys(es);
    R.check('/status 透出 envSpecs，且 agent 集合与文件一致',
      want.every(a => esKeys.includes(a)), JSON.stringify(esKeys));
    R.check('/status 里 dsh 的字段与文件一致',
      JSON.stringify((es.dsh || {}).fields) === JSON.stringify((specs.dsh || {}).fields),
      JSON.stringify((es.dsh || {}).fields));
    R.check('/status 的 modelVia 标出 dsh 走 patch',
      (status.modelVia || {}).dsh === 'patch', JSON.stringify(status.modelVia));
  }
  try { child.kill('SIGTERM'); } catch (_) { /* 忽略 */ }
  await wait(150);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* 忽略 */ }

  // ---------- ⑤ 前端不得有第二份硬编码 ----------
  // 注释里点名变量名是正常的（注释就是在解释这些变量），所以先剥掉注释再查代码
  const stripJs = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
  const stripHtml = (t) => t.replace(/<!--[\s\S]*?-->/g, '');
  const appJs = stripJs(fs.readFileSync(path.join(APP, 'public', 'app.js'), 'utf8'));
  const idxHtml = stripHtml(fs.readFileSync(path.join(APP, 'public', 'index.html'), 'utf8'));
  R.check('前端源码里没有硬编码 DEEPSEEK_API_KEY（规格只许有一份）',
    !appJs.includes('DEEPSEEK_API_KEY') && !idxHtml.includes('DEEPSEEK_API_KEY'),
    'app.js/index.html 出现了该变量名');
  R.check('前端源码里没有硬编码 ANTHROPIC_AUTH_TOKEN',
    !appJs.includes('ANTHROPIC_AUTH_TOKEN') && !idxHtml.includes('ANTHROPIC_AUTH_TOKEN'),
    'app.js/index.html 出现了该变量名');
  R.check('前端按规格渲染字段（存在 data-aef 钩子与 followKey 补齐按钮）',
    /data-aef/.test(appJs) && /aef-fill/.test(appJs), '未找到渲染逻辑');

  process.exit(R.done() ? 1 : 0);
})().catch((e) => {
  R.check('用例自身未抛异常', false, (e && e.stack) || String(e));
  process.exit(R.done() ? 1 : 0);
});
