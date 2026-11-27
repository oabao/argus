#!/usr/bin/env node
// test/bridge_compat.js —— 本地 agent 桥接的「CLI 参数兼容」回归
//
// 背景：csc / claude 的 --allowedTools 在部分 build 里是**可变长选项**（csc 4.2.50 还是隐藏选项，
// --help 里没有），空格形式会把紧跟其后的提示词当成又一个工具名吃掉，CLI 报
// "Input must be provided either through stdin or as a prompt argument"。
// 这里用假 CLI（复刻各种参数解析行为）打桥接的 /explain，验证桥接拼出来的参数能被正确接受。
//
// 用法：node test/bridge_compat.js              # 自动找桥接
//       BRIDGE_PATH=/path/to/server.js node test/bridge_compat.js
// 退出码 0 = 全通过。

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.join(os.tmpdir(), 'argus-bridge-compat');
const PORT = Number(process.env.BRIDGE_TEST_PORT || 8917);
const CFG = path.join(ROOT, 'config.json');
const REPO = path.join(ROOT, 'repo');

function findBridge() {
  if (process.env.BRIDGE_PATH) return process.env.BRIDGE_PATH;
  const cands = [
    path.join(__dirname, '..', '..', 'local-agent', 'server.js'),
    path.join(__dirname, '..', '..', '..', 'gitlab-diff-explainer', 'local-agent', 'server.js'),
    path.join(__dirname, '..', '..', '..', 'Claw', 'gitlab-diff-explainer', 'local-agent', 'server.js')
  ];
  return cands.find((p) => { try { return fs.statSync(p).isFile(); } catch (_) { return false; } }) || '';
}

// ---------- 假 CLI ----------
const FAKES = {
  // 复刻 csc 4.2.50：--allowedTools 可变长（吞非 - 开头的 token），没有提示词就打真实报错
  'csc-real/csc': `#!/bin/sh
prompt=""
while [ $# -gt 0 ]; do
  case "$1" in
    --allowedTools)
      shift
      while [ $# -gt 0 ]; do
        case "$1" in -*) break ;; *) shift ;; esac
      done ;;
    --allowedTools=*) shift ;;
    --output-format|--model|--max-budget-usd|--tools)
      [ $# -ge 2 ] || { echo "error: option '$1' argument missing" >&2; exit 1; }
      shift 2 ;;
    -p|--verbose|--include-partial-messages) shift ;;
    --) shift; [ $# -gt 0 ] && { prompt="$1"; shift; } ;;
    -*) echo "error: unknown option '$1'" >&2; exit 1 ;;
    *) prompt="$1"; shift ;;
  esac
done
[ -n "$prompt" ] || prompt="$(cat 2>/dev/null)"
[ -n "$prompt" ] || { echo "Error: Input must be provided either through stdin or as a prompt argument when using --print" >&2; exit 1; }
printf '%s\\n' '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"OK-CSC"}}}'
printf '%s\\n' '{"type":"result","is_error":false,"result":"OK-CSC"}'
`,
  // 只认位置参数、完全不读 stdin 的 build（区分「等号形式」与「stdin」两套方案）
  'csc-posonly/csc': `#!/bin/sh
prompt=""
while [ $# -gt 0 ]; do
  case "$1" in
    --allowedTools)
      shift
      while [ $# -gt 0 ]; do
        case "$1" in -*) break ;; *) shift ;; esac
      done ;;
    --allowedTools=*) shift ;;
    --output-format|--model|--max-budget-usd|--tools)
      [ $# -ge 2 ] || { echo "error: option '$1' argument missing" >&2; exit 1; }
      shift 2 ;;
    -p|--verbose|--include-partial-messages) shift ;;
    --) shift; [ $# -gt 0 ] && { prompt="$1"; shift; } ;;
    -*) echo "error: unknown option '$1'" >&2; exit 1 ;;
    *) prompt="$1"; shift ;;
  esac
done
[ -n "$prompt" ] || { echo "Error: Input must be provided either through stdin or as a prompt argument when using --print" >&2; exit 1; }
printf '%s\\n' '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"OK-POSONLY"}}}'
printf '%s\\n' '{"type":"result","is_error":false,"result":"OK-POSONLY"}'
`,
  // 极端 build：忽略位置参数，只读 stdin（验证最后一级兜底）
  'csc-stdinonly/csc': `#!/bin/sh
for a in "$@"; do :; done
p="$(cat 2>/dev/null)"
[ -n "$p" ] || { echo "Error: Input must be provided either through stdin or as a prompt argument when using --print" >&2; exit 1; }
printf '%s\\n' '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"OK-STDIN"}}}'
printf '%s\\n' '{"type":"result","is_error":false,"result":"OK-STDIN"}'
`,
  // cs（opencode 内核）：必须有 run 子命令，不认 --dir
  'cs/cs': `#!/bin/sh
[ "$1" = "run" ] || { echo "error: too many arguments. Expected 1 argument but got 2." >&2; exit 1; }
shift
prompt=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dir) echo "error: unknown option '--dir'" >&2; exit 1 ;;
    --format|--model) [ $# -ge 2 ] || exit 1; shift 2 ;;
    -*) echo "error: unknown option '$1'" >&2; exit 1 ;;
    *) prompt="$1"; shift ;;
  esac
done
[ -n "$prompt" ] || { echo "error: prompt required" >&2; exit 1; }
printf '%s\\n' '{"type":"text","part":{"type":"text","text":"OK-CS"}}'
`,
  // claude：--allowedTools 同样是可变长
  'claude/claude': `#!/bin/sh
prompt=""
while [ $# -gt 0 ]; do
  case "$1" in
    --allowedTools)
      shift
      while [ $# -gt 0 ]; do
        case "$1" in -*) break ;; *) shift ;; esac
      done ;;
    --allowedTools=*) shift ;;
    --tools|--output-format|--model|--max-budget-usd)
      [ $# -ge 2 ] || { echo "error: option '$1' argument missing" >&2; exit 1; }
      shift 2 ;;
    --tools=*|--output-format=*|--model=*|--max-budget-usd=*) shift ;;
    -p|--verbose|--include-partial-messages) shift ;;
    --) shift; [ $# -gt 0 ] && { prompt="$1"; shift; } ;;
    -*) echo "error: unknown option '$1'" >&2; exit 1 ;;
    *) prompt="$1"; shift ;;
  esac
done
[ -n "$prompt" ] || { echo "error: prompt required (claude)" >&2; exit 1; }
printf '%s\\n' '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"OK-CLAUDE"}}}'
printf '%s\\n' '{"type":"result","is_error":false,"result":"OK-CLAUDE"}'
`,

  // dsh（DeepSeek Harness）：--profile headless --json 输出 NDJSON 投影。
  // 这里复刻真实契约（读 dsh-headless 源码 + 实跑确认）：session / status / thinking /
  // text / tool_call / tool_result / final，失败时 exit 0、错因只在 reason.error 里。
  'dsh/dsh': `#!/bin/sh
prompt=""
while [ $# -gt 0 ]; do
  case "$1" in
    --profile|--permission-mode|--approval-policy|--session-id|--add-dir|--patch)
      [ $# -ge 2 ] || { echo "error: option '$1' argument missing" >&2; exit 1; }
      shift 2 ;;
    --json|--help|-h) shift ;;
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

  // dsh 老版本：不认 --permission-mode / --approval-policy → 应降到第 2 级（只 --json）
  'dsh-old/dsh': `#!/bin/sh
prompt=""
while [ $# -gt 0 ]; do
  case "$1" in
    --permission-mode|--approval-policy) echo "error: unknown option '$1'" >&2; exit 1 ;;
    --profile|--session-id|--patch) shift 2 ;;
    --json) shift ;;
    -*) echo "error: unknown option '$1'" >&2; exit 1 ;;
    *) prompt="$1"; shift ;;
  esac
done
[ -n "$prompt" ] || { echo "error: prompt required" >&2; exit 1; }
printf '%s\\n' '{"type":"session","sessionId":"session-fake","cwd":"/tmp"}'
printf '%s\\n' '{"type":"text","text":"OK-DSH-OLD"}'
printf '%s\\n' '{"type":"final","sessionId":"session-fake","reason":{"kind":"completed"},"text":"OK-DSH-OLD"}'
`,

  // dsh 只发 final、不发 text 事件 → 正文必须靠 final.text 兜底（否则 chars:0 假成功）
  'dsh-finalonly/dsh': `#!/bin/sh
prompt=""
while [ $# -gt 0 ]; do
  case "$1" in
    --profile|--permission-mode|--approval-policy|--session-id|--patch) shift 2 ;;
    --json) shift ;;
    -*) echo "error: unknown option '$1'" >&2; exit 1 ;;
    *) prompt="$1"; shift ;;
  esac
done
[ -n "$prompt" ] || { echo "error: prompt required" >&2; exit 1; }
printf '%s\\n' '{"type":"session","sessionId":"session-fake","cwd":"/tmp"}'
printf '%s\\n' '{"type":"final","sessionId":"session-fake","reason":{"kind":"completed"},"text":"OK-DSH-FINALONLY"}'
`,

  // dsh 缺凭证：真实行为是 exit 0 + reason.kind=error —— 桥接必须判失败，不能当空成功
  'dsh-nocred/dsh': `#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in
    --profile|--permission-mode|--approval-policy|--session-id) shift 2 ;;
    --json) shift ;;
    -*) shift ;;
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

function materialize() {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(REPO, { recursive: true });
  for (const [rel, body] of Object.entries(FAKES)) {
    const p = path.join(ROOT, 'bin', rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
    fs.chmodSync(p, 0o755);
  }
}

const baseCfg = {
  agent: 'costrict',
  reposRoot: ROOT,
  projects: { demo: REPO },
  timeoutMs: 20000,
  env: {},
  agents: {
    claude: { binPath: '', model: '', provider: 'none', env: {} },
    costrict: { binPath: '', model: '', provider: 'none', env: {} },
    opencode: { binPath: '', model: '', provider: 'none', env: {} },
    codex: { binPath: '', model: '', provider: 'none', env: {} },
    dsh: { binPath: '', model: '', provider: 'none', env: {}, permissionMode: 'read-only', approvalPolicy: 'never' }
  }
};

const writeCfg = (mut) => {
  const c = JSON.parse(JSON.stringify(baseCfg));
  mut(c);
  fs.writeFileSync(CFG, JSON.stringify(c, null, 2));
};

const BODY = JSON.stringify({
  projectPath: 'demo',
  diffText: '--- a/x.js\n+++ b/x.js\n@@ -1,2 +1,2 @@\n-const a = 1;\n+const a = 2;',
  mrTitle: 'test',
  filePath: 'x.js',
  header: '@@ -1,2 +1,2 @@',
  selectionText: ''
});

function post(body) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: PORT, path: '/explain', method: 'POST',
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
  out.degraded = out.steps.filter((s) => /参数不被该 CLI 支持/.test(s)).length;
  return out;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitBridge() {
  for (let i = 0; i < 60; i++) {
    try {
      await new Promise((res, rej) => {
        http.get({ host: '127.0.0.1', port: PORT, path: '/status' }, (r) => { r.resume(); res(); }).on('error', rej);
      });
      return true;
    } catch (_) { await wait(150); }
  }
  return false;
}

const CASES = [
  {
    name: 'csc 真实形态（--allowedTools 可变长）→ 等号形式，0 次降级',
    cfg: (c) => { c.agents.costrict.binPath = path.join(ROOT, 'bin/csc-real/csc'); },
    expect: { marker: 'OK-CSC', degraded: 0 }
  },
  {
    name: 'csc 只认位置参数（不读 stdin）→ 等号形式，0 次降级',
    cfg: (c) => { c.agents.costrict.binPath = path.join(ROOT, 'bin/csc-posonly/csc'); },
    expect: { marker: 'OK-POSONLY', degraded: 0 }
  },
  {
    name: 'csc 只认 stdin → 自动降到第 4 级成功',
    cfg: (c) => { c.agents.costrict.binPath = path.join(ROOT, 'bin/csc-stdinonly/csc'); },
    expect: { marker: 'OK-STDIN', degraded: 3 }
  },
  {
    name: 'csc + bare:true → 直接走最保守一级，0 次降级',
    cfg: (c) => { c.agents.costrict.binPath = path.join(ROOT, 'bin/csc-real/csc'); c.agents.costrict.bare = true; },
    expect: { marker: 'OK-CSC', degraded: 0 }
  },
  {
    name: 'cs（不认 --dir）→ 降级后成功',
    cfg: (c) => { c.agents.costrict.binPath = path.join(ROOT, 'bin/cs/cs'); },
    expect: { marker: 'OK-CS', degraded: 2 }
  },
  {
    name: 'dsh（headless --json）→ NDJSON 正常解析，思考过程不进正文、正文不重复',
    cfg: (c) => { c.agent = 'dsh'; c.agents.dsh.binPath = path.join(ROOT, 'bin/dsh/dsh'); },
    expect: { marker: 'OK-DSH', degraded: 0, absent: 'THINKING-SHOULD-NOT-APPEAR', once: true }
  },
  {
    name: 'dsh 老版本不认 --permission-mode → 降到第 2 级（1 次降级）',
    cfg: (c) => { c.agent = 'dsh'; c.agents.dsh.binPath = path.join(ROOT, 'bin/dsh-old/dsh'); },
    expect: { marker: 'OK-DSH-OLD', degraded: 1 }
  },
  {
    name: 'dsh 只发 final 不发 text → 正文靠 final.text 兜底（不是 chars:0 假成功）',
    cfg: (c) => { c.agent = 'dsh'; c.agents.dsh.binPath = path.join(ROOT, 'bin/dsh-finalonly/dsh'); },
    expect: { marker: 'OK-DSH-FINALONLY', degraded: 0 }
  },
  {
    name: 'dsh 缺凭证（exit 0 + reason.error）→ 必须报错，不能当成功',
    cfg: (c) => { c.agent = 'dsh'; c.agents.dsh.binPath = path.join(ROOT, 'bin/dsh-nocred/dsh'); },
    expect: { error: /凭据|api key|MISSING_CREDENTIAL/i }
  },
  {
    name: 'claude（--allowedTools 可变长，且无预算参数夹在中间）→ 0 次降级',
    cfg: (c) => {
      c.agent = 'claude';
      c.agents.claude.binPath = path.join(ROOT, 'bin/claude/claude');
      c.maxBudgetUsd = 0;
    },
    expect: { marker: 'OK-CLAUDE', degraded: 0 }
  }
];

(async () => {
  const BRIDGE = findBridge();
  if (!BRIDGE) {
    console.log('跳过：没找到 local-agent/server.js（可用 BRIDGE_PATH 指定）');
    process.exit(0);
  }
  materialize();
  writeCfg((c) => { c.agents.costrict.binPath = path.join(ROOT, 'bin/csc-real/csc'); });

  const child = spawn(process.execPath, [BRIDGE], {
    cwd: ROOT,
    env: { ...process.env, GDE_CONFIG: CFG, GDE_PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });

  if (!await waitBridge()) {
    console.error('桥接未启动：\n' + log);
    child.kill('SIGTERM');
    process.exit(1);
  }

  let pass = 0; let fail = 0;
  for (const c of CASES) {
    writeCfg(c.cfg);
    const r = parseSse(await post(BODY));
    const e = c.expect;
    // 「必须失败」的用例（dsh 缺凭证这种 exit 0 的假成功）单独走一条判据
    const ok = e.error
      ? (r.errors.length > 0 && e.error.test(r.errors.join(' ')))
      : (r.errors.length === 0 && r.text.includes(e.marker) && r.degraded === (e.degraded || 0)
        && (!e.absent || !r.text.includes(e.absent))
        // once：正文里只能出现一次（防止 final.text 把已流过的正文再说一遍）
        && (!e.once || r.text.split(e.marker).length === 2));
    if (ok) { pass++; console.log(`  ✓ ${c.name}`); }
    else {
      fail++;
      console.log(`  ✗ ${c.name}`);
      console.log(`      errors=${JSON.stringify(r.errors)} text=${JSON.stringify(r.text.slice(0, 160))} degraded=${r.degraded}（期望 ${e.degraded || 0}）`);
      console.log(`      steps=${JSON.stringify(r.steps)}`);
    }
  }
  child.kill('SIGTERM');
  console.log(`\n结果：${pass} 通过，${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
