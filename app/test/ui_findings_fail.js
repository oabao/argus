// test/ui_findings_fail.js —— 「运行 AI 检查失败」不许显示成「✓ 未发现问题」（v2.16.0）
//
// 用户投诉原文（32 个文件全部如此）：
//   ⚠ 评审器失败（不影响其他评审器）：deepseek-v4.1-flash-local、本地 agent（主）
//   ✓ 未发现问题
//   完成：新增 0 条发现；32/32 个文件失败，可重试；当前待处理 blocker=0 major=0 minor=0 info=0
// 三处问题：
//   ① 失败被念成通过：文件级「全部评审器都挂了」仍打 ✓ 未发现问题（后端 Detector 的责任）；
//   ② 前端把每行进度当纯文本渲染，✗/⚠/✓ 一个色，失败看不出来（本用例的主战场）；
//   ③ 任务结束后没有任何地方说「哪些文件没查成功、为什么、怎么办」，发现面板空态还写
//      「没有发现问题」——把「没检查成功」说成「没问题」，这是最伤人的一处。
//
// 本用例验证**前端**这三件事（②③ + 契约渲染），口径全部来自服务端：
//   GET /api/job?id=  →  job.failureSummary = { total, failed, reasons:[{code,text,count}] }
//                        job.failedPaths    = ['a.js', …]
//   POST /api/findings/generate  body 支持 paths（只检查指定文件）→ 「重试这 N 个文件」复用它
// 前端不推断、不改写后端文案：没有 failureSummary 就什么都不做（不许自己把 ⚠ 推成「失败」）。
//
// 用法（必须在 app 目录下跑）：
//   NODE_PATH=/Users/zmb/.workbuddy/binaries/node/workspace/node_modules \
//     /Users/zmb/.workbuddy/binaries/node/versions/22.22.2-6/bin/node test/ui_findings_fail.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

let chromium;
try {
  ({ chromium } = require('playwright-core'));
} catch (e) {
  console.error('缺少 playwright-core（' + e.message + '）\n提示：NODE_PATH=<node_modules 所在目录> node test/ui_findings_fail.js');
  process.exit(2);
}

const APP_SRC = path.join(__dirname, '..');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-fndfail-'));
const APP = path.join(WORK, 'app');
const DATA = path.join(WORK, 'data');
const REPO_FAIL = path.join(WORK, 'repo_fail');   // 假模型返 500 → 两个评审器都失败
const REPO_OK = path.join(WORK, 'repo_ok');       // 假模型返 {"findings":[]} → 全成功
const REPO_SLOW = path.join(WORK, 'repo_slow');   // 假模型慢 1.4s → 够时间点「停止」
const REPO_SLOW_OK = path.join(WORK, 'repo_slow_ok'); // 慢 + 成功：取消时 failed=0，最容易被念成「没问题」
const WANT_PORT = Number(process.env.PORT || 8893);
const EXE = process.env.CHROME_PATH || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';

const results = [];
const skipped = [];
const check = (n, c, extra) => {
  results.push(!!c);
  console.log((c ? '  ✓ ' : '  ✗ ') + n + (!c && extra ? ' —— ' + extra : ''));
};
// 后端还没上线某字段时如实打 SKIP：不冒充「通过」（假绿比红更糟），但也不算失败
const skip = (n, why) => {
  skipped.push(n + ' —— ' + why);
  console.log('  · SKIP ' + n + ' —— ' + why);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

function buildRepo(dir, files, marker) {
  fs.mkdirSync(dir, { recursive: true });
  const nameOf = f => { const i = String(f).indexOf('|'); return i < 0 ? String(f) : String(f).slice(0, i); };
  const markOf = f => { const i = String(f).indexOf('|'); return i < 0 ? marker : String(f).slice(i + 1); };
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, stdio: 'pipe' });
  g('init', '-q', '-b', 'main');
  for (const f of files) fs.writeFileSync(path.join(dir, nameOf(f)), `export const v = 1; // ${markOf(f)}\n`);
  g('add', '.'); g('commit', '-q', '-m', 'base');
  g('checkout', '-q', '-b', 'feature');
  for (const f of files) fs.writeFileSync(path.join(dir, nameOf(f)), `export const v = 2; // ${markOf(f)}\n`);
  g('commit', '-q', '-am', 'change');
}

// 假 OpenAI 兼容端点：prompt 里带 OK_MARK 的仓库回「没问题」，其余一律 500（模拟端点连不上/服务端报错）；
// 带 SLOW_MARK 的仓库故意慢 1.4s —— 「点停止」的用例要能在文件跑完前点到按钮。
function startFakeModel() {
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', async () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch (e) { body = {}; }
      const text = (body.messages || []).map(m => m.content || '').join('\n');
      // SLOW_MARK / SLOW_OK_MARK 都含 “SLOW”；慢一点才点得到「停止」
      await sleep(/SLOW/.test(text) ? 1400 : 60);
      if (/OK_MARK/.test(text)) {
        const payload = JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: '{"findings":[]}' } }] });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
        res.end(payload);
        return;
      }
      const payload = JSON.stringify({ error: { message: 'upstream unreachable (stub 500)' } });
      res.writeHead(500, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
      res.end(payload);
    });
  });
  return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port })));
}

async function httpJson(port, method, pathname, body) {
  const res = await fetch('http://127.0.0.1:' + port + pathname, {
    method, headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (e) { json = null; }
  return { status: res.status, json, text };
}

// ---------- 桩：把契约里的 job 记录直接喂给前端（与后端上线时序解耦） ----------
// 两种进度行形态都放进去（后端契约里就是这么写的）：
//   文件级判定：  ✗ 未检查成功（2/2 评审器失败）：<label> — <原因>
//   逐评审器告警：  ⚠ 部分评审器失败：<label> — <原因>
const STUB_FAIL_PROGRESS = [
  '(1/2) 检查 a1.js …',
  '  ✗ 未检查成功（2/2 评审器失败）：fake-1 — 连不上端点；fake-2 — 请求超时',
  '(2/2) 检查 a2.js …',
  '  ⚠ 部分评审器失败：fake-2 — 请求超时',
  '  ✗ 未检查成功（2/2 评审器失败）：fake-1 — 连不上端点；fake-2 — 请求超时',
  '完成：新增 0 条发现；2/2 个文件失败，可重试；当前待处理 blocker=0 major=0 minor=0 info=0'
];
const STUB_JOB_FAIL = {
  id: 'stubFail', status: 'done', done: true, error: null, canceled: false,
  progress: STUB_FAIL_PROGRESS,
  failedPaths: ['a1.js', 'a2.js'],
  failureSummary: {
    total: 2, failed: 2,
    reasons: [
      { code: 'net', text: '连不上端点', count: 2 },
      { code: 'timeout', text: '请求超时', count: 1 }
    ]
  }
};
const STUB_JOB_OK = {
  id: 'stubRetry', status: 'done', done: true, error: null, canceled: false,
  progress: [
    '(1/2) 检查 a1.js …',
    '  ✓ 未发现问题',
    '(2/2) 检查 a2.js …',
    '  ✓ 未发现问题',
    '完成：新增 0 条发现；2/2 个文件检查完成'
  ],
  failedPaths: [],
  failureSummary: { total: 2, failed: 0, reasons: [] }
};
// 取消（中点「停止」）：`canceled:true` 是判据的全部来源 —— failureSummary 里 failed 可能为 0，
// 只看 failed 就会把「还有文件没查」念成「没有发现问题」。两条桩各覆盖一种：
//   CANCEL0：取消前零失败（最容易被念成没问题）
//   CANCEL1：取消前已失败 1 个（面板 + 空态都要说清「被中断」）
const STUB_JOB_CANCEL0 = {
  id: 'stubCancel0', status: 'canceled', done: true, error: '已取消：剩余 1 个文件未检查', canceled: true,
  progress: [
    '(1/2) 检查 a1.js …',
    '  ✓ 未发现问题',
    '已取消：剩余 1 个文件未检查，可重新发起续跑'
  ],
  failedPaths: [],
  failureSummary: { total: 2, failed: 0, reasons: [] }
};
const STUB_JOB_CANCEL1 = {
  id: 'stubCancel1', status: 'canceled', done: true, error: '已取消：剩余 1 个文件未检查', canceled: true,
  progress: [
    '(1/2) 检查 a1.js …',
    '  ✗ 未检查成功（2/2 评审器失败）：fake-1 — 连不上端点；fake-2 — 请求超时',
    '已取消：剩余 1 个文件未检查，可重新发起续跑'
  ],
  failedPaths: ['a1.js'],
  failureSummary: {
    total: 2, failed: 1,
    reasons: [{ code: 'net', text: '连不上端点', count: 1, runners: ['fake-1', 'fake-2'] }]
  }
};

// 刷新后走的是落盘的 meta.findingsFailures.files（后端 slice(0,300) 有上限）：
// 拿到的清单可能少于 failed —— 按钮文案必须降级成「重试前 N 个文件」，不能谎称「全部重试」
const STUB_JOB_TRUNC = {
  id: 'stubTrunc', status: 'done', done: true, error: null, canceled: false,
  progress: [
    '(1/5) 检查 a1.js …',
    '  ✗ 未检查成功（2/2 评审器失败）：fake-1 — 连不上端点；fake-2 — 连不上端点',
    '完成：新增 0 条发现；5/5 个文件未检查成功（原因：连不上端点 ×5）'
  ],
  failedPaths: ['a1.js', 'a2.js'],
  failureSummary: {
    total: 5, failed: 5,
    reasons: [{ code: 'net', text: '连不上端点', count: 5, runners: ['fake-1', 'fake-2'] }]
  }
};

(async () => {
  let server = null, fake = null, browser = null;
  const t0 = Date.now();
  try {
    console.log('AI 检查失败 → 不许显示成「未发现问题」（v2.16.0）');
    buildRepo(REPO_FAIL, ['a1.js', 'a2.js'], 'FAIL_MARK');
    buildRepo(REPO_OK, ['ok1.js', 'ok2.js'], 'OK_MARK');
    buildRepo(REPO_SLOW, ['s1.js', 's2.js'], 'SLOW_MARK');
    buildRepo(REPO_SLOW_OK, ['k1.js', 'k2.js'], 'SLOW_OK_MARK');
    fake = await startFakeModel();
    fs.mkdirSync(APP, { recursive: true });
    execFileSync('rsync', ['-a', '--exclude', 'data', APP_SRC + '/', APP + '/'], { stdio: 'pipe' });
    fs.writeFileSync(path.join(APP, 'config.yaml'), 'title: FNDFAIL\nauth:\n  enabled: false\n', 'utf8');
    fs.mkdirSync(DATA, { recursive: true });
    // 两个评审器（主模型 + 1 个副模型）都指向假端点：并行模式下「2/2 评审器失败」
    // v2.15.40：这里刻意不写 id —— 后端会给每条配置补算稳定 id（m_xxxxxxxx），
    // 前端确认窗按 id 勾选、请求里带 tools:{check:[...]}；这条用例仍从真实 UI 点「并行评审」，
    // 走的是「快捷预设 → 勾选 → 提交」全链路，等价于主模型 + 副模型 2 个评审器。
    fs.writeFileSync(path.join(DATA, 'settings.json'), JSON.stringify({
      provider: 'custom',
      baseUrl: 'http://127.0.0.1:' + fake.port,
      apiKey: 'k-main',
      model: 'stub-main',
      reviewModels: [{
        name: 'fake-2', provider: 'custom',
        baseUrl: 'http://127.0.0.1:' + fake.port, apiKey: 'k-2', model: 'stub-2', enabled: true
      }],
      reviewAgents: [],
      agentEnabled: false
    }, null, 2), 'utf8');

    let port = 0;
    for (let p = WANT_PORT; p < WANT_PORT + 12; p++) {
      try { await fetch('http://127.0.0.1:' + p + '/api/version'); } catch (e) { port = p; break; }
    }
    const proc = spawn(process.execPath, ['server.js', String(port)], {
      cwd: APP,
      env: Object.assign({}, process.env, { CRV_CONFIG: path.join(APP, 'config.yaml') }),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    server = proc;
    let log = '';
    proc.stdout.on('data', d => { log += String(d); });
    proc.stderr.on('data', d => { log += String(d); });
    let up = false;
    for (let i = 0; i < 80; i++) {
      try { const r = await httpJson(port, 'GET', '/api/version'); if (r.json && r.json.pid === proc.pid) { up = true; break; } } catch (e) { /* 等 */ }
      await sleep(150);
    }
    if (!up) throw new Error('实例没起来：\n' + log.slice(-600));
    await httpJson(port, 'POST', '/api/site/init', { dataDir: DATA });
    const BASE = 'http://127.0.0.1:' + port + '/';
    console.log('  · 实例端口：' + port + '（假模型端口：' + fake.port + '）');

    // v2.18：并行已经不是工具条上的段控 —— 策略由「评审组合」推导。
    // 等价路径：建一个含 2 个模型（主模型 + 副模型）的组合，再在检查确认窗的下拉里选它。
    // 幂等：同名组合已存在就直接复用（本用例会换仓库反复进确认窗）。
    let parallelPresetId = '';
    const ensureParallelPreset = async () => {
      if (parallelPresetId) return parallelPresetId;
      const st = await httpJson(port, 'GET', '/api/settings');
      let models = (((st.json || {}).reviewModels) || []).filter(m => m.enabled !== false).map(m => m.id).filter(Boolean);
      if (!models.length) {
        // settings.json 是直接写盘的（副模型还没有 id）→ 回写一次让后端补算稳定 id
        await httpJson(port, 'POST', '/api/settings', st.json || {});
        const st2 = await httpJson(port, 'GET', '/api/settings');
        models = (((st2.json || {}).reviewModels) || []).filter(m => m.enabled !== false).map(m => m.id).filter(Boolean);
      }
      const list = await httpJson(port, 'GET', '/api/presets');
      const hit = (((list.json || {}).presets) || []).find(p => p.name === '并行评审');
      if (hit) { parallelPresetId = hit.id; return parallelPresetId; }
      const saved = await httpJson(port, 'POST', '/api/presets/save', {
        name: '并行评审', scope: 'personal', models: ['main-model'].concat(models).slice(0, 2),
        agents: [], viaAgent: false, arbitrator: false
      });
      parallelPresetId = (((saved.json || {}).preset) || {}).id || '';
      if (!parallelPresetId) throw new Error('建「并行评审」组合失败：' + saved.status + ' ' + saved.text);
      console.log('  · 并行组合：' + parallelPresetId + '（' + JSON.stringify((saved.json.preset || {}).models) + '）');
      return parallelPresetId;
    };
    // 页面在 bootstrap 时只拉一次组合列表 —— 先把组合建好，再打开页面，下拉里才有它
    await ensureParallelPreset();

    browser = await chromium.launch({ headless: true, executablePath: EXE });
    const page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
    const errs = [];
    page.on('pageerror', e => errs.push('pageerror: ' + e.message));
    page.on('console', m => { if (m.type() === 'error' && !/status of 404/.test(m.text())) errs.push('console: ' + m.text()); });

    const loadRepo = async (repo) => {
      await page.goto(BASE, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(400);
      if (await page.evaluate(() => document.getElementById('cfgSection').classList.contains('folded'))) {
        await page.click('#btnCfgFold');
        await page.waitForTimeout(250);
      }
      await page.fill('#repoPath', repo);
      await page.click('#btnLoadRepo');
      await page.waitForFunction(() => !document.getElementById('baseBranch').disabled, null, { timeout: 20000 });
      await page.waitForTimeout(600);
      await page.fill('#baseBranch', 'main');
      await page.fill('#targetBranch', 'feature');
      await page.click('#btnDiff');
      await page.waitForFunction(() => document.querySelectorAll('#fileTree .titem.file').length === 2, null, { timeout: 30000 });
      await page.waitForTimeout(300);
      // 评审条可能被「已有产物就自动收起」的逻辑折叠成一行 → 先展开，否则点不到并行按钮
      if (await page.evaluate(() => document.getElementById('reviewBar').classList.contains('folded'))) {
        await page.click('#btnBarFold');
        await page.waitForTimeout(250);
      }
      // 并行 ×2：主模型 + 副模型（两个都失败才是用户截图那种 2/2）。
      // v2.18：不再点工具条段控（#fmParallel 已删除，策略由组合推导），
      // 组合在 runFindings 打开确认窗后用 #fndPresetSelect 选。
      const masks = await visibleMasks();
      if (masks.length) throw new Error('换仓库后还开着遮罩，点不到工具条：' + masks.join(', '));
    };

    // 走真实 UI 发起一次检查（确认窗 → 「没填背景」确认 → 提交）
    const runFindings = async () => {
      const pid = await ensureParallelPreset();     // v2.18：等价于原来点「并行评审」
      await page.click('#btnFindings');
      await page.waitForFunction(() => !document.getElementById('fndGoMask').classList.contains('hidden'), null, { timeout: 10000 });
      // 在确认窗的组合下拉里选中「并行评审」（策略由组合推导：2 个模型 → 并行）
      await page.selectOption('#fndPresetSelect', pid);
      await page.waitForTimeout(200);
      const picked = await page.evaluate(() => ({
        val: (document.getElementById('fndPresetSelect') || {}).value || '',
        sum: (document.getElementById('fndPresetSummary') || {}).textContent || ''
      }));
      if (picked.val !== pid) throw new Error('组合没选上：' + JSON.stringify(picked));
      if (!/并行/.test(picked.sum)) throw new Error('只读摘要没显示「并行」：' + JSON.stringify(picked));
      await page.waitForFunction(() => !document.getElementById('btnFndGo').disabled, null, { timeout: 20000 });
      await page.click('#btnFndGo');
      const warn = await page.waitForFunction(
        () => !document.getElementById('intentWarnMask').classList.contains('hidden'), null, { timeout: 4000 }
      ).catch(() => null);
      if (warn) await page.click('#btnIntentWarnGo');
    };

    // 排障用：点不到元素时把「当前还开着的遮罩」打出来，别只留一句 timeout
    const visibleMasks = () => page.evaluate(() =>
      [...document.querySelectorAll('.mask')].filter(m => !m.classList.contains('hidden')).map(m => m.id || m.className));

    // 任务结束的判据：进度框被标了 data-finished。框在 5s 后自动移除，所以每 120ms 抢一次。
    // consumed 记已经取过的 jobId：上一轮的收尾框可能还在 DOM 里，别把它的行当成本轮结果。
    const consumed = new Set();
    // v2.22.8：全量跑时这条会偶发「没抓到收尾的进度框」—— 不是功能错，是 250×120ms≈30s
    // 在「几十个用例争抢 CPU + 真起浏览器 + 真跑检查」时不够（单跑 63/63 全绿）。
    // 判断口径不变（仍要求真的抓到 data-finished 且是本轮 jobId），只是把等待放宽到 ~120s，
    // 让它在慢机器/并发下也能定性成「慢」而不是「坏」。
    const waitJobDone = async (maxPolls) => {
      // v2.29.1：默认 250 次 × 120ms ≈ 30s，场景 C 是 1000 次 ≈ 120s。
      // 全量回归时负载高，检查任务真实跑完常常超过这些窗口，于是 doneA/doneC 为 null、
      // 后续断言假红（单跑 43s 全过）。统一放宽到 1500 次 ≈ 180s。
      // 耗时本身要优化，见 tests/README.md「长耗时用例」一节。
      const polls = Number(maxPolls) > 0 ? Math.max(Number(maxPolls), 1500) : 1500;
      for (let i = 0; i < polls; i++) {
        const r = await page.evaluate(() => {
          const box = document.querySelector('#jobBar .progress[data-finished="1"]');
          if (!box) return null;
          return {
            jobId: box.dataset.jobId || '',
            lines: [...box.querySelectorAll('.progress-lines div')].map(d => ({
              text: (d.textContent || '').trim(), cls: d.className, color: getComputedStyle(d).color
            }))
          };
        });
        if (r && r.lines.length && !consumed.has(r.jobId)) { consumed.add(r.jobId); return r; }
        await sleep(120);
      }
      return null;
    };

    // 期望的三档颜色（从 :root 的变量里取真值，别写死 rgb）
    const readColors = () => page.evaluate(() => {
      const probe = css => {
        const el = document.createElement('span');
        el.style.color = css;
        document.body.appendChild(el);
        const c = getComputedStyle(el).color;
        el.remove();
        return c;
      };
      return {
        fail: probe('var(--sev-blocker)'),
        warn: probe('var(--sev-major)'),
        ok: probe('var(--ok-text)'),
        text: probe('var(--text)')
      };
    });

    const uiState = () => page.evaluate(() => {
      const panel = document.getElementById('fndFailPanel');
      return {
        panelExists: !!panel,
        panelText: panel ? (panel.textContent || '').replace(/\s+/g, ' ').trim() : '',
        retryLabel: panel && panel.querySelector('#ffRetry') ? panel.querySelector('#ffRetry').textContent : '',
        hasSettingsBtn: !!(panel && panel.querySelector('#ffSettings')),
        reasonCount: panel ? panel.querySelectorAll('.ff-reason').length : 0,
        findingsText: (document.getElementById('findingsList') || {}).textContent || '',
        settingsOpen: !document.getElementById('settingsMask').classList.contains('hidden')
      };
    });
    const openFindingsPanel = async () => {
      await page.click('#btnFindingsPanel');
      await page.waitForFunction(() => !document.getElementById('findingsMask').classList.contains('hidden'), null, { timeout: 8000 });
      await page.waitForTimeout(200);
    };
    const closeFindingsPanel = async () => {
      await page.click('#btnFindingsClose');
      await page.waitForTimeout(250);
    };

    // ============================================================
    // 场景 A：桩 —— 前端契约（不依赖后端上线时序）
    // ============================================================
    console.log('· 场景 A：两个评审器都失败（契约桩：✗ 行 + failureSummary + failedPaths）…');
    await loadRepo(REPO_FAIL);
    const colors = await readColors();
    const genCalls = [];
    let nextStubJob = 'stubFail';       // A3 用它把「落盘清单被截断」的 job 喂进来
    await page.route(/\/api\/findings\/generate$/, async route => {
      let body = {};
      try { body = route.request().postDataJSON() || {}; } catch (e) { body = {}; }
      genCalls.push(body);
      const jobId = (body.paths && body.paths.length) ? 'stubRetry' : nextStubJob;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ jobId }) });
    });
    await page.route(/\/api\/job\?id=/, async route => {
      const id = new URL(route.request().url()).searchParams.get('id');
      const rec = id === 'stubRetry' ? STUB_JOB_OK
        : (id === 'stubTrunc' ? STUB_JOB_TRUNC
          : (id === 'stubCancel0' ? STUB_JOB_CANCEL0
            : (id === 'stubCancel1' ? STUB_JOB_CANCEL1 : STUB_JOB_FAIL)));
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(rec) });
    });

    await runFindings();
    const doneA = await waitJobDone();
    check('A1 任务结束后仍能在进度区读到行（不是空白）', !!doneA && doneA.lines.length >= 2,
      doneA ? String(doneA.lines.length) : '进度框在 5s 内没抓到');
    const failLine = doneA ? doneA.lines.find(l => l.text.startsWith('✗')) : null;
    check('A1 进度区出现服务端拼的「✗ 未检查成功」行', !!failLine && /未检查成功（2\/2 评审器失败）/.test(failLine.text),
      doneA ? doneA.lines.map(l => l.text.slice(0, 24)).join(' | ') : '—');
    check('A1 「✗」行带失败色（pl-fail + --sev-blocker），不再是纯文本',
      !!failLine && /\bpl-fail\b/.test(failLine.cls) && failLine.color === colors.fail,
      failLine ? `cls=${failLine.cls} color=${failLine.color} want=${colors.fail}` : '没有 ✗ 行');
    const warnLine = doneA ? doneA.lines.find(l => l.text.startsWith('⚠')) : null;
    check('A1 「⚠」行带警告色（pl-warn + --sev-major）',
      !!warnLine && /\bpl-warn\b/.test(warnLine.cls) && warnLine.color === colors.warn,
      warnLine ? `cls=${warnLine.cls} color=${warnLine.color} want=${colors.warn}` : '没有 ⚠ 行');
    const plainLine = doneA ? doneA.lines.find(l => !/^[✗⚠✓]/.test(l.text)) : null;
    check('A1 无状态符的行保持普通文字色（没被整块染色）',
      !!plainLine && plainLine.color === colors.text && !/\bpl-/.test(plainLine.cls),
      plainLine ? `color=${plainLine.color} want=${colors.text}` : '没有普通行');

    const uiA = await uiState();
    check('A1 任务结束后出现失败摘要块（不是只在进度里滚过去）', uiA.panelExists, uiA.panelText.slice(0, 80));
    check('A1 失败摘要写明「2/2 个文件未检查成功」', /2\/2 个文件未检查成功/.test(uiA.panelText), uiA.panelText.slice(0, 120));
    check('A1 原因逐条渲染且带「×数量」（不是只说一句「失败」）',
      /连不上端点/.test(uiA.panelText) && /×2/.test(uiA.panelText) && uiA.reasonCount === 2,
      `reasonCount=${uiA.reasonCount} text=${uiA.panelText.slice(0, 160)}`);
    check('A1 全部原因都列出来了（第二条「请求超时」没被截掉）', /请求超时/.test(uiA.panelText), uiA.panelText);
    check('A1 有「重试这 2 个文件」按钮（数量=失败文件数）', /重试这 2 个文件/.test(uiA.retryLabel), uiA.retryLabel);
    check('A1 有「去设置里测试模型」入口', uiA.hasSettingsBtn, uiA.panelText);

    await openFindingsPanel();
    const uiA2 = await uiState();
    check('A1 发现面板空态说「本次检查未成功」，不再说「没有问题」',
      /未成功/.test(uiA2.findingsText) && /没有发现问题/.test(uiA2.findingsText) === false,
      uiA2.findingsText.replace(/\s+/g, ' ').slice(0, 140));
    check('A1 空态给出下一步（原因见进度框 / 重试）', /原因见进度框/.test(uiA2.findingsText), uiA2.findingsText.slice(0, 140));
    await closeFindingsPanel();

    // 「去设置里测试模型」→ 打开设置窗并把**工具池的检测入口**滚到眼前
    // v2.19（T03b）：原来的「测试模型」按钮随「模型」区一起删了；检测入口是工具池顶部的
    // 「⚡ 全部检测」与每行的状态芯片，所以这里验的是「设置窗打开 + 检测入口可见」。
    await page.click('#ffSettings');
    const settingsUp = await page.waitForFunction(
      () => !document.getElementById('settingsMask').classList.contains('hidden'), null, { timeout: 8000 }
    ).catch(() => null);
    const testBtnVisible = await page.evaluate(() => {
      const b = document.getElementById('btnProbeAll');
      if (!b) return false;
      const r = b.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    check('A1 「去设置里测试模型」真的把人带到设置窗的工具池检测入口', !!settingsUp && testBtnVisible, String(testBtnVisible));
    await page.click('#btnSettingsCancel');
    await page.waitForTimeout(250);

    // ---------- A2：点「重试这 2 个文件」 ----------
    await page.click('#ffRetry');
    await page.waitForTimeout(600);
    const retryCall = genCalls.find(c => Array.isArray(c.paths) && c.paths.length);
    const sortedPaths = retryCall ? [...retryCall.paths].sort() : [];
    check('A2 重试发的就是 /api/findings/generate，body.paths 恰好等于失败文件列表',
      !!retryCall && JSON.stringify(sortedPaths) === JSON.stringify(['a1.js', 'a2.js']),
      retryCall ? JSON.stringify(retryCall.paths) : '没抓到请求');
    check('A2 重试复用同一条链路（repo/base/target/key 与首次请求一致，confirmCost=true）',
      !!retryCall && retryCall.repo === genCalls[0].repo && retryCall.base === 'main' &&
        retryCall.target === 'feature' && retryCall.key === genCalls[0].key && retryCall.confirmCost === true,
      retryCall ? JSON.stringify({ repo: retryCall.repo, base: retryCall.base, target: retryCall.target, confirmCost: retryCall.confirmCost }) : '—');

    const doneA2 = await waitJobDone();
    const okLine = doneA2 ? doneA2.lines.find(l => l.text.startsWith('✓')) : null;
    check('A2 重试成功那轮：「✓」行是成功色（pl-ok + --ok-text）',
      !!okLine && /\bpl-ok\b/.test(okLine.cls) && okLine.color === colors.ok,
      okLine ? `cls=${okLine.cls} color=${okLine.color} want=${colors.ok}` : '重试那轮没抓到 ✓ 行');
    const uiA3 = await uiState();
    check('A2 检查成功后失败摘要块整体消失（不留上次的残留文案）',
      !uiA3.panelExists && !/未检查成功/.test(uiA3.panelText), uiA3.panelText.slice(0, 80));
    await openFindingsPanel();
    const uiA4 = await uiState();
    check('A2 检查成功后空态回到「本次没有发现问题」',
      /没有发现问题/.test(uiA4.findingsText) && !/未成功/.test(uiA4.findingsText),
      uiA4.findingsText.replace(/\s+/g, ' ').slice(0, 140));
    await closeFindingsPanel();

    // ---------- A3：落盘清单被后端截断（meta.files 上限 300）时按钮不许谎称「全部重试」 ----------
    nextStubJob = 'stubTrunc';
    await runFindings();
    const doneA3 = await waitJobDone();
    const uiA5 = await uiState();
    check('A3 清单少于失败数时：摘要仍按真实失败数说「5/5」（不拿清单长度冒充）',
      !!doneA3 && /5\/5 个文件未检查成功/.test(uiA5.panelText), uiA5.panelText.slice(0, 120));
    check('A3 清单少于失败数时：按钮降级成「重试前 2 个文件」',
      /重试前 2 个文件/.test(uiA5.retryLabel), uiA5.retryLabel || '(没有按钮)');

    // ---------- A4/A5：取消（canceled:true）—— 用桩，不依赖慢模型时序 ----------
    // failureSummary 只有 {total,failed}，取消的语义全靠 job.canceled；只看 failed 就会假绿。
    nextStubJob = 'stubCancel0';
    await runFindings();
    await waitJobDone();
    const uiA6 = await uiState();
    check('A4 取消（failed=0）：不挂失败摘要块（没东西可重试）', !uiA6.panelExists, uiA6.panelText.slice(0, 80));
    await openFindingsPanel();
    const uiA7 = await uiState();
    check('A4 取消（failed=0）：空态说「中途停止」，绝不说「没有发现问题」',
      /中途停止/.test(uiA7.findingsText) && !/没有发现问题/.test(uiA7.findingsText) &&
        /不代表没有问题/.test(uiA7.findingsText),
      uiA7.findingsText.replace(/\s+/g, ' ').slice(0, 160));
    await closeFindingsPanel();

    nextStubJob = 'stubCancel1';
    await runFindings();
    await waitJobDone();
    const uiA8 = await uiState();
    check('A5 取消（failed=1/2）：面板摘要 1/2 且带「中途停止」提示',
      uiA8.panelExists && /1\/2 个文件未检查成功/.test(uiA8.panelText) && /中途停止/.test(uiA8.panelText),
      uiA8.panelText.slice(0, 200));
    check('A5 取消：重试按钮只覆盖那 1 个失败文件', /重试这 1 个文件/.test(uiA8.retryLabel), uiA8.retryLabel || '(没有按钮)');
    await openFindingsPanel();
    const uiA9 = await uiState();
    check('A5 取消（failed=1/2）：空态说「中途停止」，绝不说「没有发现问题」',
      /中途停止/.test(uiA9.findingsText) && !/没有发现问题/.test(uiA9.findingsText),
      uiA9.findingsText.replace(/\s+/g, ' ').slice(0, 160));
    await closeFindingsPanel();
    nextStubJob = 'stubFail';
    await page.waitForTimeout(300);

    // ============================================================
    // 场景 B：真实后端（假模型 500 → 两个评审器都失败）
    // 这一段依赖后端把 failureSummary / failedPaths 写进 job 记录。
    // 后端还没上线时如实 SKIP（不冒充通过），上线后同一段自动变严格断言。
    // ============================================================
    console.log('· 场景 B：真实后端两个评审器都失败（假模型 500）…');
    await page.unroute(/\/api\/findings\/generate$/);
    await page.unroute(/\/api\/job\?id=/);
    await loadRepo(REPO_FAIL);
    await runFindings();
    const doneB = await waitJobDone();
    check('B 真实路径：检查任务跑完（进度框收尾）', !!doneB, '没抓到收尾的进度框');
    let jobRaw = null;
    if (doneB && doneB.jobId) {
      jobRaw = await page.evaluate(async id => {
        const r = await fetch('/api/job?id=' + encodeURIComponent(id));
        return r.ok ? r.json() : null;
      }, doneB.jobId);
    }
    const backendHasSummary = !!(jobRaw && jobRaw.failureSummary && typeof jobRaw.failureSummary === 'object');
    // 无论后端新旧，这条都不许破：进度行按行首字符着色
    const chColor = { '✗': colors.fail, '⚠': colors.warn, '✓': colors.ok };
    const badLines = (doneB ? doneB.lines : []).filter(l => {
      const ch = l.text.charAt(0);
      if (!chColor[ch]) return false;
      return !(/\bpl-(fail|warn|ok)\b/.test(l.cls) && l.color === chColor[ch]);
    });
    check('B 真实路径：每一行的颜色都和它的行首状态符一致（✗/⚠/✓ 三档）',
      badLines.length === 0, badLines.map(l => l.text.slice(0, 30) + ' → ' + l.cls + '/' + l.color).join(' | '));

    if (!backendHasSummary) {
      skip('B 真实路径：✗ 未检查成功 行 / 失败摘要块 / 空态「未成功」',
        '后端 GET /api/job 还没有 failureSummary+failedPaths（detector-backend 并行上线中）');
      const uiB0 = await uiState();
      check('B 真实路径（后端未上线字段）：前端不自行编造失败面板', !uiB0.panelExists, uiB0.panelText.slice(0, 60));
    } else {
      const fsB = jobRaw.failureSummary;
      check('B 真实路径：job.failureSummary 是 2/2 失败（假模型 500 → 两个评审器都挂）',
        Number(fsB.failed) === 2 && Number(fsB.total) === 2, JSON.stringify(fsB));
      check('B 真实路径：job.failedPaths 就是这两个文件',
        JSON.stringify([...(jobRaw.failedPaths || [])].sort()) === JSON.stringify(['a1.js', 'a2.js']),
        JSON.stringify(jobRaw.failedPaths));
      const failLineB = (doneB ? doneB.lines : []).find(l => l.text.startsWith('✗'));
      check('B 真实路径：进度区出现「✗ 未检查成功」行且是失败色',
        !!failLineB && /\bpl-fail\b/.test(failLineB.cls) && failLineB.color === colors.fail,
        failLineB ? failLineB.text.slice(0, 40) + ' → ' + failLineB.cls : '没有 ✗ 行');
      const uiB = await uiState();
      // 可选：SHOT=<png> 把「真实失败现场」截一张图，便于人工复核版式（不纳入断言）
      if (process.env.SHOT) {
        try { await page.screenshot({ path: process.env.SHOT }); console.log('    · 截图：' + process.env.SHOT); }
        catch (e) { console.log('    · 截图失败：' + e.message); }
      }
      check('B 真实路径：失败摘要块 2/2 + 原因 ×N + 重试按钮',
        uiB.panelExists && /2\/2 个文件未检查成功/.test(uiB.panelText) && /×\d/.test(uiB.panelText) &&
          /重试这 2 个文件/.test(uiB.retryLabel),
        uiB.panelText.slice(0, 160));
      console.log('    · 真实失败摘要块文案：' + uiB.panelText.slice(0, 220));
      // 后端 reasons[] 里带可选 runners（撞到该原因的评审器名）→ 前端要把它们拼在括号里
      const withRunners = (fsB.reasons || []).find(r => Array.isArray(r.runners) && r.runners.length);
      if (withRunners) {
        check('B 真实路径：原因行带上「是哪个评审器」（reasons[].runners → 括号）',
          uiB.panelText.indexOf('（' + withRunners.runners.join('、') + '）') >= 0,
          withRunners.runners.join('、') + ' / ' + uiB.panelText.slice(0, 160));
      }
      await openFindingsPanel();
      if (process.env.SHOT_FINDINGS) {
        try { await page.screenshot({ path: process.env.SHOT_FINDINGS }); console.log('    · 截图（发现面板空态）：' + process.env.SHOT_FINDINGS); }
        catch (e) { console.log('    · 截图失败：' + e.message); }
      }
      const uiB2 = await uiState();
      check('B 真实路径：发现面板空态不说「没问题」',
        /未成功/.test(uiB2.findingsText) && !/没有发现问题/.test(uiB2.findingsText),
        uiB2.findingsText.replace(/\s+/g, ' ').slice(0, 140));
      await closeFindingsPanel();
    }

    // ============================================================
    // 场景 D：刷新页面后账目还在（meta.findingsFailures 落盘 → 前端水合）
    // 用户不会一直开着这个标签页：刷新之后如果面板和空态又退回「还没有 AI 检查」，
    // 等于这次修复只在「当场」有效 —— 所以这条必须验。
    // ============================================================
    console.log('· 场景 D：刷新页面后失败账目仍可见（落盘 meta.findingsFailures）…');
    if (backendHasSummary) {
      // 整页重载 → 重新走一遍「选仓库 + 看差异」（= 用户过一会儿回来）
      await loadRepo(REPO_FAIL);
      const uiD = await uiState();
      check('D 刷新后失败摘要块仍在（不再是「什么都没发生」）',
        uiD.panelExists && /2\/2 个文件未检查成功/.test(uiD.panelText), uiD.panelText.slice(0, 120));
      check('D 刷新后原因仍带数量与评审器（来自落盘 reasons[].runners）',
        /×2/.test(uiD.panelText), uiD.panelText.slice(0, 160));
      check('D 刷新后「重试这 2 个文件」仍可用（paths 来自 meta.findingsFailures.files）',
        /重试这 2 个文件/.test(uiD.retryLabel), uiD.retryLabel || '(没有按钮)');
      await openFindingsPanel();
      const uiD2 = await uiState();
      check('D 刷新后空态仍说「本次检查未成功」，不退回「没有问题」',
        /未成功/.test(uiD2.findingsText) && !/没有发现问题/.test(uiD2.findingsText),
        uiD2.findingsText.replace(/\s+/g, ' ').slice(0, 140));
      await closeFindingsPanel();
    } else {
      skip('D 刷新后失败账目仍可见', '后端未提供 failureSummary/meta.findingsFailures');
    }

    // ============================================================
    // 场景 C：真实后端全成功（假模型回 {"findings":[]}）
    // ============================================================
    console.log('· 场景 C：真实后端全成功（假模型 {"findings":[]}）…');
    await loadRepo(REPO_OK);
    await runFindings();
    const doneC = await waitJobDone(1000);   // 场景 C 单独放宽（见 waitJobDone 注释）
    check('C 全成功：检查任务跑完', !!doneC, '没抓到收尾的进度框');
    const uiC = await uiState();
    check('C 全成功：不出现失败摘要块', !uiC.panelExists && !/未检查成功/.test(uiC.panelText), uiC.panelText.slice(0, 60));
    let jobRawC = null;
    if (doneC && doneC.jobId) {
      jobRawC = await page.evaluate(async id => {
        const r = await fetch('/api/job?id=' + encodeURIComponent(id));
        return r.ok ? r.json() : null;
      }, doneC.jobId);
    }
    await openFindingsPanel();
    const uiC2 = await uiState();
    check('C 全成功：空态不含「未成功」（这次是真检查过了）', !/未成功/.test(uiC2.findingsText), uiC2.findingsText.slice(0, 120));
    if (jobRawC && jobRawC.failureSummary) {
      check('C 全成功：failureSummary.failed === 0', Number(jobRawC.failureSummary.failed) === 0, JSON.stringify(jobRawC.failureSummary));
      check('C 全成功：空态回到「本次没有发现问题」', /没有发现问题/.test(uiC2.findingsText), uiC2.findingsText.replace(/\s+/g, ' ').slice(0, 140));
    } else {
      skip('C 全成功：空态「本次没有发现问题」', '后端 GET /api/job 还没有 failureSummary（无法区分「没查」和「查过没问题」）');
    }
    await closeFindingsPanel();

    // ============================================================
    // 场景 E：点「停止」中断 —— 没跑到的文件既没通过也没失败
    // 这是「把没查到说成没问题」的第二条触发路径：失败 1 个 / 共 2 个 + 用户点了停止，
    // 若空态判据只看 failed===0 或 failed===total，就会漏掉「还有文件没检查」。
    // 后端保证：取消也写 failureSummary/failedPaths 与 meta.findingsFailures（cancel-meta）。
    // ============================================================
    console.log('· 场景 E：点「停止」中断（慢模型 → 第 1 个文件跑完前点停止）…');
    await loadRepo(REPO_SLOW);
    await runFindings();
    // 等任务真的开始（进度区出现第一个文件的行），再点停止
    const started = await page.waitForFunction(() => {
      const box = document.querySelector('#jobBar .progress .progress-lines');
      return !!box && /\(\d+\/\d+\)/.test(box.textContent || '');
    }, null, { timeout: 15000 }).catch(() => null);
    const stopClicked = await page.evaluate(() => {
      const btn = document.querySelector('#jobBar .progress .progress-head button');
      if (!btn) return false;
      btn.click();
      return true;
    });
    const doneE = await waitJobDone();
    let jobRawE = null;
    if (doneE && doneE.jobId) {
      jobRawE = await page.evaluate(async id => {
        const r = await fetch('/api/job?id=' + encodeURIComponent(id));
        return r.ok ? r.json() : null;
      }, doneE.jobId);
    }
    check('E 取消：任务真的被停下来了（进度框收尾 + 已点过停止按钮）', !!started && stopClicked && !!doneE,
      JSON.stringify({ started: !!started, stopClicked, done: !!doneE }));
    const canceledE = !!(jobRawE && (jobRawE.canceled || jobRawE.status === 'canceled'));
    if (!canceledE) {
      skip('E 取消场景的断言', '后端这次没把任务标成 canceled（可能模型跑太快，停止来晚了）');
    } else {
      const fsE = jobRawE.failureSummary || {};
      // v2.27：检查侧改成有界并发池（poolMap，默认 2 路）后，「先跑完 1 个再点停止」的时序假设不再成立 ——
      // 2 个文件会**同时**开始并同时拿到 500，所以 canceled 也可能是 2/2。
      // 本场景真正要守的语义（v2.16.0）是：**没跑到的文件既不算 failed、也不算通过**，
      // 即 failed + unchecked === total，且两者都不为 0 以外的错误组合。
      // 所以这里不写死「1/2」，而是断言这个恒等式 + 重试集合恰等于 failedPaths。
      const nFailed = Number(fsE.failed) || 0;
      const nUnchecked = Number(fsE.unchecked) || 0;
      const nTotal = Number(fsE.total) || 0;
      check('E 取消：failureSummary 守恒（failed + unchecked === total，没跑到的既不算失败也不算通过）',
        nTotal === 2 && nFailed + nUnchecked === nTotal && nFailed >= 1,
        JSON.stringify(fsE));
      check('E 取消：failedPaths 的数量与 failed 一致（没跑到的不能塞进重试）',
        Array.isArray(jobRawE.failedPaths) && jobRawE.failedPaths.length === nFailed &&
        jobRawE.failedPaths.every(p => p === 's1.js' || p === 's2.js'),
        JSON.stringify(jobRawE.failedPaths));
      const uiE = await uiState();
      check('E 取消：面板摘要说「N/2 个文件未检查成功」（N 与 failureSummary 一致，不是恒为 0 或 2 以外的怪值）',
        uiE.panelExists && new RegExp(nFailed + '\\/2 个文件未检查成功').test(uiE.panelText), uiE.panelText.slice(0, 120));
      check('E 取消：面板明确说「中途停止」且提醒其余文件要走整轮重跑',
        /中途停止/.test(uiE.panelText) && /其余请用「运行 AI 检查」继续/.test(uiE.panelText), uiE.panelText.slice(0, 220));
      // 重试按钮的数字必须与 failed 一致（并行下可能不是 1）
      check('E 取消：重试按钮覆盖的文件数 === failureSummary.failed（不多不少）',
        new RegExp('重试这 ' + nFailed + ' 个文件').test(uiE.retryLabel), uiE.retryLabel || '(没有按钮)');
      await openFindingsPanel();
      const uiE2 = await uiState();
      check('E 取消：空态说「被停止 / 可能还没检查到」，绝不说「没有问题」',
        /停止/.test(uiE2.findingsText) && /不代表没有问题/.test(uiE2.findingsText) &&
          !/本次没有发现问题/.test(uiE2.findingsText),
        uiE2.findingsText.replace(/\s+/g, ' ').slice(0, 160));
      // 后端给了 failureSummary.unchecked → 当场文案就该说准数字（老实例没有则退回「可能」）
      const uncheckedE = Math.max(0, Number(fsE.unchecked) || 0);
      if (uncheckedE > 0) {
        check('E 取消：当场（不刷新）就用 failureSummary.unchecked 说准「还有 N 个没检查到」',
          /还有 \d+ 个文件没检查到/.test(uiE2.findingsText) ||
            /全部 \d+ 个文件都还没检查到/.test(uiE2.findingsText),
          'unchecked=' + uncheckedE + ' / ' + uiE2.findingsText.replace(/\s+/g, ' ').slice(0, 160));
      } else {
        skip('E 取消：当场说准「还有 N 个」', '后端 failureSummary 还没有 unchecked 字段');
      }
      await closeFindingsPanel();
      // 重试请求体只带那 1 个文件（stub 掉 generate，避免再跑一轮慢模型）
      const retryCalls = [];
      await page.route(/\/api\/findings\/generate$/, async route => {
        try { retryCalls.push(route.request().postDataJSON() || {}); } catch (e) { retryCalls.push({}); }
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ jobId: 'stubE' }) });
      });
      await page.route(/\/api\/job\?id=/, async route => route.fulfill({
        status: 200, contentType: 'application/json', body: JSON.stringify(STUB_JOB_OK)
      }));
      await page.click('#ffRetry');
      await page.waitForTimeout(500);
      check('E 取消：重试请求的 paths 恰等于 failedPaths（没跑到的文件不被塞进去）',
        retryCalls.length > 0 &&
        JSON.stringify([...(retryCalls[0].paths || [])].sort()) === JSON.stringify([...(jobRawE.failedPaths || [])].sort()),
        JSON.stringify(retryCalls[0] && retryCalls[0].paths));
      await page.unroute(/\/api\/findings\/generate$/);
      await page.unroute(/\/api\/job\?id=/);
      // 刷新后走 meta 水合：后端在 meta.findingsFailures 里落了 canceled/unchecked，
      // 所以「被停止」这层语义不该丢（老实例没有这两个字段时才退化成「部分失败」）
      await loadRepo(REPO_SLOW);
      const uiE3 = await uiState();
      check('E 取消：刷新后「N/2」与「重试这 N 个文件」仍在',
        new RegExp(nFailed + '\\/2 个文件未检查成功').test(uiE3.panelText) &&
        new RegExp('重试这 ' + nFailed + ' 个文件').test(uiE3.retryLabel),
        uiE3.panelText.slice(0, 120) + ' | ' + uiE3.retryLabel);
      await openFindingsPanel();
      const uiE4 = await uiState();
      check('E 取消：刷新后空态仍说「被停止」且不说「本次没有发现问题」（吃到 meta.canceled）',
        /中途停止/.test(uiE4.findingsText) && !/本次没有发现问题/.test(uiE4.findingsText) &&
          /不代表没有问题/.test(uiE4.findingsText),
        uiE4.findingsText.replace(/\s+/g, ' ').slice(0, 170));
      // v2.27：这里不写死「还有 N 个」。并行执行下两个文件可能都已跑到（unchecked=0），
      // 此时正确的文案是「其余文件可能还没检查到」而不是编一个数字。
      // 要守的语义是：**至少明确说了「被中途停止」+ 没说「没有问题」**，
      // 且当 unchecked>0 时必须给出精确数字（否则退回保守措辞，不猜）。
      {
        const unE = Math.max(0, Number((jobRawE.failureSummary || {}).unchecked) || 0);
        const txt = uiE4.findingsText.replace(/\s+/g, ' ');
        check('E 取消：刷新后空态与 unchecked 一致（有精确数就说数字，没有就说「可能」）',
          /中途停止/.test(txt) && !/本次没有发现问题/.test(txt) &&
          (unE > 0 ? /还有 \d+ 个文件没检查到/.test(txt) : /可能还没检查到/.test(txt)),
          'unchecked=' + unE + ' / ' + txt.slice(0, 170));
      }
      await closeFindingsPanel();
    }

    // ============================================================
    // 场景 F：取消 + failed === 0 —— 最容易被念成「没问题」的那一种
    // 第 1 个文件查成功了（慢），第 2 个还没开始就点了停止 → failureSummary={total:2,failed:0}。
    // 只看 failed===0 就会写「本次没有发现问题。2 个文件都检查过了」——纯属胡说。
    // ============================================================
    console.log('· 场景 F：取消时一个都没失败（failed=0）也不许说「没有问题」…');
    await loadRepo(REPO_SLOW_OK);
    await runFindings();
    await page.waitForFunction(() => {
      const box = document.querySelector('#jobBar .progress .progress-lines');
      return !!box && /\(\d+\/\d+\)/.test(box.textContent || '');
    }, null, { timeout: 15000 }).catch(() => null);
    await page.evaluate(() => {
      const btn = document.querySelector('#jobBar .progress .progress-head button');
      if (btn) btn.click();
    });
    const doneF = await waitJobDone();
    let jobRawF = null;
    if (doneF && doneF.jobId) {
      jobRawF = await page.evaluate(async id => {
        const r = await fetch('/api/job?id=' + encodeURIComponent(id));
        return r.ok ? r.json() : null;
      }, doneF.jobId);
    }
    const canceledF = !!(jobRawF && (jobRawF.canceled || jobRawF.status === 'canceled'));
    if (!canceledF) {
      skip('F 取消 + failed=0 的空态断言', '这次没停成（模型跑太快或取消没落到该文件之后）');
    } else {
      const fsF = jobRawF.failureSummary || {};
      check('F 取消 + 全成功那一路：failureSummary 是 failed=0', Number(fsF.failed) === 0, JSON.stringify(fsF));
      const uiF = await uiState();
      check('F 没有失败文件 → 不挂失败摘要块（也没东西可重试）', !uiF.panelExists, uiF.panelText.slice(0, 80));
      await openFindingsPanel();
      const uiF2 = await uiState();
      check('F 取消且 failed=0：空态说「被停止 / 可能还没检查到」，绝不说「本次没有发现问题」',
        /停止/.test(uiF2.findingsText) && !/本次没有发现问题/.test(uiF2.findingsText) &&
          /不代表没有问题/.test(uiF2.findingsText),
        uiF2.findingsText.replace(/\s+/g, ' ').slice(0, 160));
      // 这条正是 detector-backend 用例 8 的 UI 侧对照：failed=0 但 unchecked>0
      const uncheckedF = Math.max(0, Number(fsF.unchecked) || 0);
      if (uncheckedF > 0) {
        check('F 取消且 failed=0：当场就说准「还有 N 个没检查到」，而不是含糊的「可能」',
          /还有 \d+ 个文件没检查到/.test(uiF2.findingsText) ||
            /全部 \d+ 个文件都还没检查到/.test(uiF2.findingsText),
          'unchecked=' + uncheckedF + ' / ' + uiF2.findingsText.replace(/\s+/g, ' ').slice(0, 160));
      } else {
        skip('F 取消且 failed=0：当场说准「还有 N 个」', '后端 failureSummary 还没有 unchecked 字段');
      }
      await closeFindingsPanel();
    }

    // ============================================================
    // 场景 G：刷新后空态靠 meta.unchecked 说准「还有几个没检查到」（含极端值 unchecked===total）
    // 用桩把 store 的 meta.findingsFailures 直接喂给前端（不依赖取消时序，跑得也快）：
    //   ① canceled:true, unchecked:1, failed:1/total:2 → 「还有 1 个文件没检查到（1/2 个未检查成功）」
    //   ② canceled:true, unchecked:3, failed:0/total:3 → 「全部 3 个文件都还没检查到」（点得极快那种）
    // ============================================================
    console.log('· 场景 G：刷新后用 meta.unchecked 说准「还有几个没检查到」…');
    const stubStore = (meta) => ({
      repo: REPO_FAIL, base: 'main', target: 'feature',
      hunks: {}, contexts: {}, findings: {}, threads: {}, comments: {}, critic: {}, flowcharts: {},
      meta: meta
    });
    const loadWithMeta = async (meta) => {
      await page.route(/\/api\/store\?key=/, async route => route.fulfill({
        status: 200, contentType: 'application/json', body: JSON.stringify(stubStore(meta))
      }));
      await loadRepo(REPO_FAIL);
      await openFindingsPanel();
      const s = await uiState();
      await closeFindingsPanel();
      await page.unroute(/\/api\/store\?key=/);
      return s;
    };
    const g1 = await loadWithMeta({
      findingsFailures: { at: new Date().toISOString(), total: 2, failed: 1, canceled: true, unchecked: 1, reasons: [], files: [] }
    });
    check('G 刷新后（unchecked=1/2）：空态说「中途停止」+「还有 1 个文件没检查到」+「1/2 个未检查成功」',
      /中途停止/.test(g1.findingsText) && /还有 1 个文件没检查到/.test(g1.findingsText) &&
        /1\/2 个文件未检查成功/.test(g1.findingsText) && !/没有发现问题/.test(g1.findingsText),
      g1.findingsText.replace(/\s+/g, ' ').slice(0, 180));
    const g2 = await loadWithMeta({
      findingsFailures: { at: new Date().toISOString(), total: 3, failed: 0, canceled: true, unchecked: 3, reasons: [], files: [] }
    });
    check('G 刷新后（unchecked===total，点得极快）：空态说「全部 3 个文件都还没检查到」，绝不说「没有问题」',
      /全部 3 个文件都还没检查到/.test(g2.findingsText) && /中途停止/.test(g2.findingsText) &&
        !/没有发现问题/.test(g2.findingsText),
      g2.findingsText.replace(/\s+/g, ' ').slice(0, 180));
    const g3 = await loadWithMeta({
      findingsFailures: { at: new Date().toISOString(), total: 2, failed: 0, canceled: false, unchecked: 0, reasons: [], files: [] }
    });
    check('G 刷新后（canceled:false 全成功）：文案不带「中途停止」，仍是「本次没有发现问题」',
      !/中途停止/.test(g3.findingsText) && /本次没有发现问题/.test(g3.findingsText),
      g3.findingsText.replace(/\s+/g, ' ').slice(0, 160));

    check('无前端脚本错误', errs.length === 0, errs.slice(0, 3).join(' | '));
  } catch (e) {
    console.error('异常：', e && e.stack ? e.stack.split('\n').slice(0, 12).join('\n') : e);
    results.push(false);
  } finally {
    try { if (browser) await browser.close(); } catch (e) { /* 忽略 */ }
    try { if (server && !server.killed) server.kill('SIGKILL'); } catch (e) { /* 忽略 */ }
    try { if (fake && fake.srv) fake.srv.close(); } catch (e) { /* 忽略 */ }
    try { fs.rmSync(WORK, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }
  const fail = results.filter(x => !x).length;
  console.log('\n结果：' + (results.length - fail) + ' 通过，' + fail + ' 失败，' + skipped.length + ' 跳过（' +
    ((Date.now() - t0) / 1000).toFixed(1) + 's）');
  if (skipped.length) console.log('跳过项（后端字段未上线，不冒充通过）：\n  - ' + skipped.join('\n  - '));
  process.exit(fail ? 1 : 0);
})();
