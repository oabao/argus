// tests/checks/c27-dsh.js —— dsh（DeepSeek Harness）接入回归（AG-03）
//
// 为什么单开一组：dsh 的事件契约有两处反直觉，写错了都不会报错，只会「看起来正常但结果是错的」：
//   ① headless 失败也 exit 0，错因只在 final.reason.error 里 —— 只看退出码就是 chars:0 的假成功；
//   ② thinking 事件也带 text 字段 —— 解析顺序错了，思考过程会当正文吐给用户；
//   ③ final.text 就是最后一条 assistant 文本，正常已随 text 事件流过了 —— 无条件补发正文会出现两遍。
// 这三条都是「静默错」，所以这里用假 dsh 真打桥接的 /explain，按 SSE 正文逐条验。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const H = require('../lib/harness');
const { ROOT } = H;

const R = H.createRunner('dsh 接入（AG-03 事件流 / 权限 / exit 0 假成功）');
R.begin();

const BRIDGE = path.join(ROOT, 'local-agent', 'server.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-dsh-'));
const REPO = path.join(TMP, 'repo');
const CFG = path.join(TMP, 'config.json');

// ---------- 假 dsh：复刻真实 NDJSON 契约 ----------
const FAKES = {
  // 正常一次：session / status / thinking / tool_call / tool_result / text / final
  'dsh/dsh': `#!/bin/sh
# 记录完整 argv（必须在下面的 while 之前：解析会把位置参数 shift 掉）
[ -n "$ARGV_LOG" ] && printf '%s ' "$@" > "$ARGV_LOG"
prev=""
for a in "$@"; do
  if [ "$prev" = "--patch" ] && [ -n "$PATCH_CAPTURE" ]; then cp "$a" "$PATCH_CAPTURE"; fi
  prev="$a"
done
prompt=""
while [ $# -gt 0 ]; do
  case "$1" in
    --profile|--permission-mode|--approval-policy|--session-id|--add-dir|--patch)
      [ $# -ge 2 ] || { echo "error: option '$1' argument missing" >&2; exit 1; }
      shift 2 ;;
    --json) shift ;;
    -*) echo "error: unknown option '$1'" >&2; exit 1 ;;
    *) prompt="$1"; shift ;;
  esac
done
[ -n "$prompt" ] || { echo "error: prompt required" >&2; exit 1; }
printf '%s\\n' '{"type":"session","sessionId":"session-fake","cwd":"/tmp"}'
printf '%s\\n' '{"type":"status","phase":"turn_start","turn":1}'
printf '%s\\n' '{"type":"status","phase":"step_start","turn":1,"step":1}'
printf '%s\\n' '{"type":"thinking","text":"THINKING-SHOULD-NOT-APPEAR"}'
printf '%s\\n' '{"type":"tool_call","callId":"c1","tool":"Grep","input":{"pattern":"orderId"}}'
printf '%s\\n' '{"type":"tool_result","callId":"c1","status":"completed","result":"..."}'
printf '%s\\n' '{"type":"status","phase":"step_end","turn":1,"step":1,"usage":{"totalTokens":42}}'
printf '%s\\n' '{"type":"text","text":"OK-DSH"}'
printf '%s\\n' '{"type":"status","phase":"turn_end","turn":1,"reason":{"kind":"completed"}}'
printf '%s\\n' '{"type":"final","sessionId":"session-fake","reason":{"kind":"completed"},"text":"OK-DSH"}'
`,
  // 缺凭证：真实行为是 exit 0 + reason.kind=error + text="" —— 桥接必须判失败
  'dsh-nocred/dsh': `#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in
    --profile|--permission-mode|--approval-policy|--session-id) shift 2 ;;
    *) shift ;;
  esac
done
printf '%s\\n' '{"type":"session","sessionId":"session-fake","cwd":"/tmp"}'
printf '%s\\n' '{"type":"status","phase":"turn_start","turn":1}'
printf '%s\\n' '{"type":"status","phase":"turn_end","turn":1,"reason":{"kind":"error","error":{"message":"llm-deepseek: no API key for provider route","code":"MISSING_CREDENTIAL"}}}'
printf '%s\\n' '{"type":"final","sessionId":"session-fake","reason":{"kind":"error","error":{"message":"llm-deepseek: no API key for provider route","code":"MISSING_CREDENTIAL"}},"text":""}'
exit 0
`
};

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = require('net').createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}

function writeCfg(binRel, model) {
  const cfg = {
    agent: 'dsh',
    reposRoot: TMP,
    projects: { demo: REPO },
    timeoutMs: 20000,
    env: {},
    agents: {
      claude: { binPath: '', model: '', provider: 'none', env: {} },
      costrict: { binPath: '', model: '', provider: 'none', env: {} },
      opencode: { binPath: '', model: '', provider: 'none', env: {} },
      codex: { binPath: '', model: '', provider: 'none', env: {} },
      dsh: { binPath: path.join(TMP, 'bin', binRel), model: model || '', provider: 'none', env: {}, permissionMode: 'read-only', approvalPolicy: 'never' }
    }
  };
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2));
}

function post(port, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: '/explain', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { b += d; });
      res.on('end', () => resolve(b));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function parseSse(raw) {
  const out = { text: '', errors: [], steps: [] };
  raw.split('\n\n').forEach((chunk) => {
    const m = /^event: (\w+)\ndata: (.*)$/s.exec(chunk.trim());
    if (!m) return;
    let d = {};
    try { d = JSON.parse(m[2]); } catch (_) { return; }
    if (m[1] === 'delta') out.text += d.text || '';
    else if (m[1] === 'step') out.steps.push(d.text || '');
    else if (m[1] === 'error') out.errors.push(d.message || '');
  });
  return out;
}

const BODY = JSON.stringify({
  projectPath: 'demo',
  diffText: '--- a/x.js\n+++ b/x.js\n@@ -1,2 +1,2 @@\n-const a = 1;\n+const a = 2;',
  mrTitle: 'test', filePath: 'x.js', header: '@@ -1,2 +1,2 @@', selectionText: ''
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  if (!fs.existsSync(BRIDGE)) {
    R.check('桥接脚本存在（local-agent/server.js）', false, BRIDGE);
    process.exit(R.done() ? 1 : 0);
  }
  fs.mkdirSync(REPO, { recursive: true });
  for (const [rel, body] of Object.entries(FAKES)) {
    const p = path.join(TMP, 'bin', rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
    fs.chmodSync(p, 0o755);
  }
  const ARGV_LOG = path.join(TMP, 'argv.log');
  const PATCH_CAPTURE = path.join(TMP, 'captured-patch.yml');
  writeCfg('dsh/dsh', 'deepseek-v4-pro');
  const port = await freePort();
  const child = spawn(process.execPath, [BRIDGE], {
    cwd: TMP,
    env: Object.assign({}, process.env, {
      GDE_CONFIG: CFG, GDE_PORT: String(port),
      ARGV_LOG, PATCH_CAPTURE
    }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });

  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    try {
      await new Promise((res, rej) => {
        http.get({ host: '127.0.0.1', port, path: '/status' }, (r) => { r.resume(); res(); }).on('error', rej);
      });
      up = true;
    } catch (_) { await wait(150); }
  }
  R.check('桥接能拉起并响应 /status', up, log.slice(0, 300));

  if (up) {
    // 1) 正常一轮
    const a = parseSse(await post(port, BODY));
    R.check('AG-03 正文解析正确（text 事件被当作答案）', a.text.includes('OK-DSH'), JSON.stringify(a.text.slice(0, 120)));
    R.check('AG-03 thinking 事件不进正文（否则思考过程会被当答案）', !a.text.includes('THINKING-SHOULD-NOT-APPEAR'), JSON.stringify(a.text.slice(0, 120)));
    R.check('AG-03 正文只出现一次（final.text 不重复补发已流过的正文）', a.text.split('OK-DSH').length === 2, JSON.stringify(a.text));
    R.check('AG-03 tool_call 被翻成进度而不是正文（能看出在 Grep orderId）',
      a.steps.some((s) => /Grep/.test(s) && /orderId/.test(s)), JSON.stringify(a.steps));
    R.check('AG-03 正常一轮不应有 error 事件', a.errors.length === 0, JSON.stringify(a.errors));

    // 1.5) 模型覆盖：--patch 真的传了，而且必须排在 --json 之前
    //      （dsh 是 `dsh [launcher 参数] <profile> [app 参数...]`：一遇到第一个 app 参数就不再解析
    //        launcher 选项，所以 --patch 放在 --json 后面会被当成 headless 的未知选项 ——
    //        实测报 unknown option '--patch'，模型静默回退到 profile 默认值。）
    const argv = (() => { try { return fs.readFileSync(ARGV_LOG, 'utf8').trim().split(/\s+/); } catch (_) { return []; } })();
    R.check('AG-03 模型经 --patch 传给 dsh（不是只在界面里显示）', argv.includes('--patch'), JSON.stringify(argv));
    R.check('AG-03 --patch 排在 --json 之前（否则 launcher 不认，模型静默失效）',
      argv.indexOf('--patch') >= 0 && argv.indexOf('--json') >= 0 && argv.indexOf('--patch') < argv.indexOf('--json'),
      JSON.stringify(argv));
    const patchBody = (() => { try { return fs.readFileSync(PATCH_CAPTURE, 'utf8'); } catch (_) { return ''; } })();
    R.check('AG-03 patch 覆盖 agent-default-model 且模型名加引号（[1m] 这类标记不能被 YAML 当序列）',
      /agent-default-model/.test(patchBody) && /model:\s*"deepseek-v4-pro"/.test(patchBody), patchBody.slice(0, 200));

    // 2) 缺凭证：exit 0 + reason.kind=error 必须判失败
    writeCfg('dsh-nocred/dsh');
    const b = parseSse(await post(port, BODY));
    R.check('AG-03 exit 0 但 reason.kind=error 必须报错（不是 chars:0 假成功）', b.errors.length > 0, JSON.stringify({ errors: b.errors, text: b.text }));
    R.check('AG-03 报错里带原始错因代号（便于判断是凭证问题）',
      /MISSING_CREDENTIAL|api key|凭证/i.test(b.errors.join(' ')), JSON.stringify(b.errors));
  }

  try { child.kill('SIGTERM'); } catch (_) { /* 忽略 */ }
  await wait(200);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* 忽略 */ }
  process.exit(R.done() ? 1 : 0);
})().catch((e) => {
  R.check('用例自身未抛异常', false, (e && e.stack) || String(e));
  process.exit(R.done() ? 1 : 0);
});
