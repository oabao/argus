#!/usr/bin/env node
'use strict';

// Run on the Compose host. See docs/deploy-active-active.md for setup and recovery.
const { execFile } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const exec = require('node:util').promisify(execFile);

const env = process.env;
const project = env.ARGUS_AA_PROJECT || 'argus-aa';
const compose = ['compose', '-p', project, '-f',
  env.ARGUS_AA_COMPOSE_FILE || path.join(__dirname, '../deploy/docker-compose.aa.yml')];
if (env.ARGUS_AA_ENV_FILE) compose.push('--env-file', env.ARGUS_AA_ENV_FILE);
const repo = env.ARGUS_AA_REPO || '/var/lib/argus/repos/aa-drill';
const A = { name: 'A', service: 'argus1', port: Number(env.ARGUS_AA_PORT1 || 8788) };
const B = { name: 'B', service: 'argus2', port: Number(env.ARGUS_AA_PORT2 || 8789) };
const delay = Number(env.ARGUS_AA_MODEL_DELAY_S || 60);
const takeoverTimeout = Number(env.ARGUS_AA_TAKEOVER_TIMEOUT_S || 180);
const doneTimeout = Number(env.ARGUS_AA_DONE_TIMEOUT_S || (delay + 120));
const keep = env.ARGUS_AA_KEEP_ARTIFACTS || '0';
const runId = 'aa-drill-' + randomBytes(8).toString('hex');
const modelKey = randomBytes(24).toString('hex');
const secrets = new Set([modelKey, env.ARGUS_AA_PASSWORD, env.ARGUS_SECRET_KEY, env.POSTGRES_PASSWORD]);
const paused = new Set();
let signal, cleaning = false, backupAttempted = false, repoAttempted = false;
let server, modelSide = 'A';
const modelCalls = { A: 0, B: 0 };
let releaseFirstReply;
const frozenA = new Promise(resolve => { releaseFirstReply = resolve; });
let cookie, presetId, presetAttempted = false, submitted = false, jobId, key, lastRow;

function check(condition, message) {
  if (!condition) throw new Error(message);
}
function checkpoint() {
  if (signal && !cleaning) throw new Error(`收到 ${signal}，演练中断`);
}
// Finish the current HTTP/Docker operation before unwinding its effects.
for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, () => { signal = name; });

function redact(text) {
  let value = String(text);
  for (const secret of secrets) {
    if (secret) value = value.split(secret).join('[已隐藏]');
  }
  return value.split('\n').map(line =>
    /(?:password|passwd|secret[_-]?key|api[_-]?key|authorization|cookie|token)["']?\s*[:=]/i.test(line)
      ? '[含凭据的日志行已隐藏]' : line).join('\n');
}
function report(text) { console.error(redact(text)); }
function progress(text) { console.log(redact(text)); }

async function docker(...args) {
  checkpoint();
  try {
    const { stdout } = await exec('docker', args, { timeout: 15000, maxBuffer: 2 ** 21 });
    return stdout.trim();
  } catch (e) {
    // execFile's message repeats the entire command. Only stderr belongs in diagnostics.
    throw new Error(`docker ${args[0]} (${e.code || e.signal}): ${redact(e.stderr || '').trim().slice(0, 1000)}`);
  }
}
const dc = (...args) => docker(...compose, ...args);
const inside = (service, ...cmd) => dc('exec', '-T', service, ...cmd);
async function inShell(script, ...args) {
  const cmd = ['sh', '-eu', '-c', script, 'aa-drill', ...args];
  try { return await inside(A.service, ...cmd); }
  catch (e) {
    if (!cleaning) throw e;
    return inside(B.service, ...cmd); // Both volumes are shared. Cleanup checks the run marker.
  }
}
const sql = query => inside('postgres', 'psql', '-XqAtw', '-v', 'ON_ERROR_STOP=1', '-U', 'argus', '-d', 'argus', '-c', query);

async function api(side, route, body, timeout = 15000) {
  checkpoint();
  let res;
  try {
    res = await fetch(`http://127.0.0.1:${side.port}${route}`, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
      body: JSON.stringify(body), signal: AbortSignal.timeout(timeout)
    });
  } catch (e) {
    throw new Error(`${side.name} ${route} (${side.port}): ${e.cause?.code || e.message}`);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(`${side.name} ${route} HTTP ${res.status} ${data?.error || ''}`), { status: res.status });
  check(data, `${side.name} ${route} 返回空响应或无效 JSON`);
  if (route === '/api/auth/login' || route === '/api/auth/register') {
    cookie = res.headers.get('set-cookie')?.split(';')[0];
    check(cookie, `${side.name} ${route} 缺少 Set-Cookie`);
    secrets.add(cookie);
    secrets.add(data.token);
  }
  return data;
}

async function discover(side) {
  side.id = await dc('ps', '-a', '-q', side.service);
  check(/^[0-9a-f]+$/.test(side.id), `找不到唯一的 ${side.service} 容器，请检查 Compose 项目和文件`);
  const format = '[{{json .Config.Hostname}},{{json .Config.Env}},{{json .NetworkSettings.Ports}}]';
  const [hostname, entries, ports] = JSON.parse(await docker('inspect', '-f', format, side.id));
  let pod, appPort = '8788';
  for (const entry of entries) {
    const i = entry.indexOf('=');
    const name = entry.slice(0, i), value = entry.slice(i + 1);
    if (name === 'POD_UID') pod = value;
    if (name === 'CRV_PORT') appPort = value;
    if (/PASSWORD|SECRET|TOKEN|ACCESS_KEY/.test(name)) secrets.add(value);
  }
  side.workerPrefix = (pod || hostname) + '/'; // Same identity prefix as PgQueue.
  side.published = ports?.[`${appPort}/tcp`]?.some(p =>
    Number(p.HostPort) === side.port && ['', '0.0.0.0', '127.0.0.1', '::'].includes(p.HostIp));
}
const stateOf = side => docker('inspect', '-f',
  '{{if .State.Paused}}paused{{else}}{{.State.Status}}{{end}}/{{if .State.Health}}{{.State.Health.Status}}{{end}}', side.id);

async function setPaused(side, pause) {
  if (pause) {
    paused.add(side); // A lost Docker response can still mean the container was paused.
    await docker('pause', side.id);
  } else {
    if ((await stateOf(side)).startsWith('paused/')) await docker('unpause', side.id);
    paused.delete(side);
  }
}

// Keep the original, unmasked settings inside the shared volume. mkdir also excludes a second drill.
const backup = '/var/lib/argus/settings/.aa-failover-drill';
async function saveSettings() {
  backupAttempted = true;
  await inShell(`
    umask 077
    mkdir "$1" || { echo "检查演练是否正在运行或有待恢复的设置备份 $1" >&2; exit 1; }
    trap 'rm -rf "$1"' 0
    if [ -f "$1/../settings.json" ]; then cp -p "$1/../settings.json" "$1/settings.json"
    else touch "$1/absent"; fi
    printf '%s\\n' "$2" > "$1/run"
    trap - 0`, backup, runId);
}
const restoreSettings = () => inShell(`
  if [ ! -f "$1/run" ] || [ "$(cat "$1/run")" != "$2" ]; then exit 0; fi
  if [ -f "$1/settings.json" ]; then mv -f "$1/settings.json" "$1/../settings.json"
  elif [ -f "$1/absent" ]; then rm -f "$1/../settings.json"; fi
  rm -f "$1/run" "$1/absent"
  rmdir "$1"`, backup, runId);

// The marker is written before git init so a partial initialization can also be removed.
const fixture = `
  dir=$1; mark=$dir/.argus-aa-fixture
  parent=$(dirname "$dir")
  if [ "$(cd -P "$parent" && pwd -P)" != "$parent" ] || [ -L "$dir" ] || [ -L "$mark" ]; then
    echo "演练目录的父目录必须存在，路径须为物理路径" >&2
    exit 1
  fi
  if [ "$3" = remove ]; then
    if [ -f "$mark" ] && [ "$(cat "$mark")" = "argus-aa-v1 $2" ]; then rm -rf "$dir"; fi
    exit 0
  fi
  if [ -e "$dir" ]; then
    # A hand-built drill may predate this script. Reuse its two commits read-only.
    if [ ! -d "$dir/.git" ] || [ -L "$dir/.git" ]; then
      echo "目标路径已存在，请选择独立的测试仓库" >&2
      exit 1
    fi
    cd "$dir" || exit 1
    main=$(git rev-parse --verify refs/heads/main)
    parent_commit=$(git show -s --format=%P refs/heads/feature)
    refs=$(git for-each-ref --format='%(refname)')
    if [ -n "$(git remote)" ] || [ "$parent_commit" != "$main" ] || [ "$(git rev-list --count --all)" != 2 ] ||
       [ "$refs" != "$(printf 'refs/heads/feature\\nrefs/heads/main')" ]; then
      echo "已有仓库须为无远端、仅含 main 和 feature 两次提交的演练仓库" >&2
      exit 1
    fi
    if [ ! -f "$mark" ]; then echo "只读复用手工演练仓库，退出时保留源码"; exit 0; fi
    case "$(cat "$mark")" in
      "argus-aa-v1 aa-drill-"*) ;;
      *) echo "无法识别已有演练标记" >&2; exit 1 ;;
    esac
    printf 'argus-aa-v1 %s\\n' "$2" > "$mark"
    echo "复用已有演练仓库"
  else
    if git -C "$parent" rev-parse --git-dir >/dev/null 2>&1; then
      echo "演练目录不能建在其他 Git 仓库内" >&2
      exit 1
    fi
    mkdir "$dir"
    if ! printf 'argus-aa-v1 %s\\n' "$2" > "$mark"; then
      rm -f "$mark"
      rmdir "$dir"
      exit 1
    fi
    cd "$dir" || exit 1
    git init -q -b main
    git config user.name 'AA drill'
    git config user.email 'aa-drill@example.invalid'
    echo 'module.exports = 1' > drill.js
    git add drill.js
    git commit -qm main
    git checkout -qb feature
    echo 'module.exports = 2' > drill.js
    git commit -qam feature
    echo "已创建 main、feature 两次提交"
  fi`;

function credentials(needSetup) {
  const username = env.ARGUS_AA_OWNER, password = env.ARGUS_AA_PASSWORD;
  if (username && password) return { username, password };
  const dir = path.join(env.XDG_STATE_HOME || path.join(os.homedir(), '.local/state'), 'argus/aa-drill');
  const file = path.join(dir, `${project}-${A.port}.json`);
  if (fs.existsSync(file)) {
    let saved;
    try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch { throw new Error(`无法读取凭据文件 ${file}`); }
    check(typeof saved?.username === 'string' && typeof saved.password === 'string', `凭据文件格式错误 ${file}`);
    check(!username || username === saved.username, '指定的 owner 与本机保存的账号不同，请同时指定 ARGUS_AA_PASSWORD');
    progress(`使用本机保存的 owner ${saved.username}（${file}）`);
    return { username: saved.username, password: password || saved.password };
  }
  check(needSetup, '站点已有账号，请设置 ARGUS_AA_OWNER 和 ARGUS_AA_PASSWORD');
  const pair = { username: username || `drill-${randomBytes(6).toString('hex')}`, password: password || randomBytes(24).toString('hex') };
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(pair) + '\n', { flag: 'wx', mode: 0o600 });
  progress(`已随机生成缺省凭据，owner ${pair.username}，凭据已保存到 ${file}（0600）`);
  return pair;
}

async function signIn() {
  const flags = await api(A, '/api/auth/config');
  check(flags.enabled, '演练需要启用登录的 AA 站点');
  const pair = credentials(flags.needSetup);
  secrets.add(pair.password);
  const route = flags.needSetup ? '/api/auth/register' : '/api/auth/login';
  const session = await api(A, route, pair);
  check(session.user?.role === 'owner', 'A 的会话需要 owner 角色');
  const me = await api(B, '/api/auth/me');
  check(me.user?.role === 'owner' && me.user.username === pair.username, 'B 读取同一 Cookie 时用户不一致');
  await api(B, '/api/auth/logout', {});
  // Deliberately present the SAME pre-logout cookie to A.
  const revoked = await api(A, '/api/auth/me');
  check(revoked.enabled && revoked.user === null, 'B 注销后 A 仍接受旧 Cookie');
  cookie = undefined;
  await api(A, '/api/auth/login', pair);
  progress('A 的 owner Cookie 在 B 可用，B 注销后 A 已拒绝旧 Cookie');
}

async function startModel() {
  server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    if (req.headers.authorization !== `Bearer ${modelKey}`) return res.writeHead(401).end();
    try {
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 1024 * 1024) return res.writeHead(413).end();
      }
      const { model, messages } = JSON.parse(raw);
      const prompt = messages.filter(m => m.role === 'user').map(m => m.content).join('\n');
      const ids = [...prompt.matchAll(/^\[HUNK_ID\]\s+([0-9a-f]{8})\b/gm)].map(m => m[1]);
      if (model !== runId || !ids.length) return res.writeHead(400).end();
      const side = modelSide;
      modelCalls[side]++;
      const content = ids.map(id => [
        `### ${id}`, `**一句话结论**：已读取本轮演练差异（${runId}/${side}）`,
        `**改动逻辑**：比对 main 和 feature 的测试改动 ${id}。`, '**为什么这样改**：为接管演练提供可比对的正文。',
        '**影响面**：演练仓库的评审产物。', '**风险点**：需核对接管后的产物是否在两个入口一致。',
        '```json', '{"certainty":"inferred","source":"model","evidence":[]}', '```'
      ].join('\n')).join('\n\n');
      const timer = setTimeout(async () => {
        // With short delays, keep the first request in flight until Docker confirms A is frozen.
        if (side === 'A') await frozenA;
        if (res.destroyed) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ model, choices: [{ message: { role: 'assistant', content } }] }));
      }, delay * 1000);
      res.on('close', () => clearTimeout(timer));
    } catch { if (!res.destroyed) res.writeHead(400).end(); }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '0.0.0.0', resolve);
  });
  const url = `http://host.docker.internal:${server.address().port}/v1`;
  progress(`宿主机假模型 ${url}，每次响应延迟 ${delay}s`);
  return url;
}

async function jobRow() {
  if (!submitted) return null;
  // jobId is validated hex; runId is generated locally. The latter also finds a committed job after a lost HTTP reply.
  const where = `payload->>'runId'='${runId}'` + (jobId ? ` AND id='${jobId}'` : '');
  const raw = await sql(`SELECT row_to_json(j) FROM (SELECT id, payload->>'key' AS key, status,
    worker_id AS worker, attempt, error, lease_until FROM crv_jobs WHERE ${where}) j`);
  lastRow = raw ? JSON.parse(raw) : null;
  return lastRow;
}
const owns = (side, row) => row?.worker?.startsWith(side.workerPrefix);
const active = row => row && ['pending', 'running'].includes(row.status);
function describe(row) {
  if (!row) return '没有本轮任务行';
  const side = [A, B].find(s => owns(s, row));
  return `job=${row.id} status=${row.status} worker=${side?.name || '?'} (${row.worker || '-'}) attempt=${row.attempt}`
    + ` error=${redact(row.error || '-')}${row.lease_until ? ' lease_until=' + row.lease_until : ''}`;
}
async function waitJob(label, seconds, accept) {
  const start = Date.now(), end = start + seconds * 1000;
  let nextReport = start;
  while (Date.now() < end) {
    const row = await jobRow();
    const accepted = accept(row);
    if (accepted || Date.now() >= nextReport) {
      progress(`${label} ${Math.floor((Date.now() - start) / 1000)}/${seconds}s ${describe(row)}`);
      nextReport = Date.now() + 10000;
    }
    if (accepted) return row;
    check(!row || active(row), `${label}之前任务已结束，${describe(row)}`);
    await sleep(1000);
  }
  throw new Error(`${label}超时 (${seconds}s)，${describe(lastRow)}`);
}

async function drill() {
  check(/^[a-z0-9][a-z0-9_-]*$/.test(project), '无效的 Compose 项目名');
  check(path.posix.resolve(repo) === repo && repo !== '/', 'ARGUS_AA_REPO 需要规范的绝对目录路径');
  check([A, B].every(s => Number.isInteger(s.port) && s.port > 0 && s.port <= 65535) && A.port !== B.port, '需要两个不同的有效端口');
  check([delay, takeoverTimeout, doneTimeout].every(n => n > 0 && Number.isSafeInteger(n * 1000)), '延迟和等待上限须为正数，单位为秒');
  check((delay + 30) * 1000 <= 2 ** 31 - 1, '模型延迟超过 Node 定时器上限');
  check(['0', '1'].includes(keep), 'ARGUS_AA_KEEP_ARTIFACTS 须为 0 或 1');
  for (const side of [A, B]) {
    await discover(side);
    check(side.published, `${side.port} 与 ${side.service} 发布的宿主机端口不符`);
    const state = await stateOf(side);
    check(state === 'running/healthy', `${side.service} 当前为 ${state}`);
    const v = await api(side, '/api/version', undefined, 5000);
    check(v.app === 'argus-v2' && v.version, `${side.service} /api/version 返回异常`);
    progress(`${side.name} ${side.service} ${side.port} ${state} Argus ${v.version}`);
  }
  check(A.workerPrefix !== B.workerPrefix, '两个副本的 PG worker 身份前缀相同');
  await saveSettings();
  check(await inside(B.service, 'cat', `${backup}/run`) === runId, 'B 没有挂载同一份设置卷');
  check(await sql("SELECT count(*) FROM crv_jobs WHERE status IN ('pending','running')") === '0', 'PG 队列仍有活动任务，请在空闲演练环境运行');
  repoAttempted = true;
  progress(`${repo} ${await inShell(fixture, repo, runId, 'prepare')}`);
  const refs = side => inside(side.service, 'git', '-C', repo, 'rev-parse', 'refs/heads/main', 'refs/heads/feature');
  const [refsA, refsB] = await Promise.all([refs(A), refs(B)]);
  check(refsA === refsB, 'A、B 的演练仓库修订不一致');
  const url = await startModel();
  await signIn();
  const settings = await api(A, '/api/settings');
  const model = { id: 'main-model', name: 'AA drill', provider: 'custom', model: runId, baseUrl: url,
    enabled: true, apiKey: modelKey, timeoutMs: (delay + 30) * 1000 };
  await api(A, '/api/settings', { reviewModels: [...settings.reviewModels, model], defaultModelId: model.id });
  const shared = await api(B, '/api/settings');
  check(shared.poolModels?.some(m => m.id === model.id && m.model === runId && m.baseUrl === url), 'B 未读到本轮模型设置');
  presetAttempted = true;
  const { preset } = await api(A, '/api/presets/save', { name: runId, scope: 'personal', models: [model.id], agents: [] });
  check(preset?.id, '创建演练组合失败');
  presetId = preset.id;

  await setPaused(B, true);
  submitted = true;
  const task = await api(A, '/api/generate', { repo, base: 'main', target: 'feature', preset: presetId,
    runId, force: true, confirmCost: true, useKb: false, skipDirs: [], skipNonCode: false });
  check(/^[0-9a-f]{12}$/.test(task.jobId) && /^[0-9a-f]{16}$/.test(task.key), '生成请求没有返回有效 jobId/key');
  jobId = task.jobId;
  key = task.key;
  await waitJob('等待 A 领取并请求假模型', 60, r => owns(A, r) && r.status === 'running' && r.attempt === 1 && modelCalls.A > 0);
  await setPaused(A, true);
  modelSide = 'B';
  releaseFirstReply();
  await setPaused(B, false);
  const taken = await waitJob('等待 B 接管', takeoverTimeout, r =>
    owns(B, r) && r.attempt >= 2 && ['running', 'done'].includes(r.status));
  await waitJob('等待 B 完成', doneTimeout, r => r?.status === 'done' && r.worker === taken.worker && r.attempt >= 2);
  const route = `/api/store?key=${key}`;
  const right = await api(B, route); // A is still frozen when B proves it published the result.
  await setPaused(A, false);
  const left = await api(A, route);
  for (const store of [left, right]) {
    check(store.repo === repo && store.base === 'main' && store.target === 'feature', '产物的 repo/base/target 与本轮请求不符');
  }
  const hunk = Object.keys(left.hunks || {}).find(id => {
    const body = left.hunks[id]?.body;
    return typeof body === 'string' && body.includes(`${runId}/B`) && right.hunks?.[id]?.body === body;
  });
  check(hunk, '两侧没有同一 hunk 的本轮 B 模型正文，或正文不一致');
  progress(`A/B 产物一致 key=${key} repo=${repo} base=main target=feature hunk=${hunk}`);
}

async function diagnose() {
  report(`假模型已收到本轮请求 A=${modelCalls.A} B=${modelCalls.B}`);
  try { report(`PG ${describe(await jobRow())}`); }
  catch (e) { report(`PG 查询失败 (${e.message})，最近观察到 ${describe(lastRow)}`); }
  for (const side of [A, B]) {
    try {
      if (!side.workerPrefix) await discover(side);
      report(`${side.service} Docker ${await stateOf(side)}`);
    } catch (e) { report(`${side.service} Docker 状态不可读 (${e.message})`); }
    try { report(`${side.name} /api/version ${(await api(side, '/api/version', undefined, 3000)).version}`); }
    catch (e) { report(e.message); }
  }
  try {
    report('Compose 容器日志（每个服务最后 20 行）');
    report(await dc('logs', '--no-color', '--tail', '20', A.service, B.service, 'postgres', 'rustfs', 'redis'));
  } catch (e) { report(`读取日志失败 (${e.message})`); }
}

async function cleanup() {
  let ok = true;
  async function step(label, action) {
    try { await action(); }
    catch (e) { ok = false; report(`清理失败，${label} (${e.message})`); }
  }
  // All these requests are idempotent. Either replica can finish cleanup after a lost reply.
  async function cleanupApi(route, body) {
    try { return await api(A, route, body); }
    catch (e) {
      if (e.status === 404) return;
      try { return await api(B, route, body); }
      catch (other) { if (other.status !== 404) throw other; }
    }
  }
  for (const side of [...paused]) await step(`unpause ${side.service}`, () => setPaused(side, false));
  if (submitted && (!lastRow || active(lastRow))) {
    await step('停止本轮任务', async () => {
      const row = await jobRow();
      if (!row) return;
      if (active(row)) {
        await cleanupApi('/api/job/cancel', { id: row.id });
        await waitJob('等待取消生效', takeoverTimeout + 30, r => r && !active(r));
      }
    });
  }
  releaseFirstReply();
  if (server?.listening) await step('关闭宿主机假模型', async () => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
  });
  if (lastRow?.key && keep === '0') {
    await step('清除当前演练产物', () => cleanupApi('/api/store/clear', { key: lastRow.key }));
  }
  if (presetAttempted) await step('删除临时组合', async () => {
    if (!presetId) presetId = (await cleanupApi('/api/presets')).presets.find(p => p.name === runId)?.id;
    if (presetId) await cleanupApi('/api/presets/delete', { id: presetId });
  });
  if (cookie) await step('注销会话', () => cleanupApi('/api/auth/logout', {}));
  if (repoAttempted) await step('删除测试仓库', () => inShell(fixture, repo, runId, 'remove'));
  if (backupAttempted) await step(`恢复共享设置 ${backup}`, restoreSettings);
  return ok;
}

(async () => {
  let passed = false;
  try {
    await drill();
    checkpoint();
    passed = true;
  } catch (e) {
    cleaning = true;
    report(`演练失败，${e.message}`);
    await diagnose();
  } finally {
    cleaning = true;
    const cleaned = await cleanup();
    if (passed && (!cleaned || signal)) await diagnose();
    if (passed && cleaned && !signal) progress(`PASS 双实例故障接管演练完成，当前产物${keep === '1' ? '已保留' : '已清除'}`);
    else process.exitCode = 1;
  }
})().catch(e => { report(e.message); process.exitCode = 1; });
