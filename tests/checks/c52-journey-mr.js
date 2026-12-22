// tests/checks/c52-journey-mr.js —— MR 评审也能生成走读旅程（验收点 A~F）
//
// 用户报障（原话口径）：打开的是一份 GitLab MR，评审栏「只生成旅程」是**灰的**，点不了；
// 想补一份走读顺序，只能先去本地把这个仓库 clone 下来按本地仓库评审，得出来的还不是那份 MR 的代码。
//
// 根因（修复前）：/api/journey/generate 拿 repo 直接 validateRepo(repo)，而 MR 的 repo 是
// 逻辑标识 gitlab-mr:<projectId>!<iid>（本机没有这个仓库）→ 必返回 400「仓库无效」。
// 前端只好把三个入口统一禁用（btnJourney / jrRegen / jrEmptyGen）。
//
// 本文件把「修复后用户应得的结果」钉成可执行断言：
//   A  MR 里点「只生成旅程」真的能入队（200 + 任务），且任务指向该 MR 的真实源码
//   B  任务用的是该 MR 的 base/target 方向（base=MR 目标分支、target=MR 源分支）
//   C  结果写回**用户眼前这份** MR 产物（key 不跑到本地检出路径的命名空间去）
//   D  历史 MR 产物仍能写回（正/反方向都认；MR 的 key 口径没有变，老记录不丢）
//   E  人工顺序在 MR 下同样受保护（重新生成前必须先确认）
//   F  出错时说人话：漏带 mr 给可操作提示；拉不到源码给明确失败且不入队
//
// 三条硬口径（与 c32/c51 一致）：
//   ① 断言写「用户期望」，不写实现产物；
//   ② 拉源码用「本地 git 仓库 + mock gitlab.getProject 返回本地克隆地址」确定性覆盖，
//      不依赖 Docker GitLab 在线；真 agent / 真 LLM 不跑（集成环境）；
//   ③ async 断言一律 await R.checkAsync(...)。
//
// 零依赖：只用 node 内置模块 + tests/lib。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const H = require('../lib/harness');
const { ROOT, createRunner, makeRepo } = H;
const APP = path.join(ROOT, 'app');

const { createApi } = require(path.join(APP, 'src/http/api'));
const { createArtifactStore } = require(path.join(APP, 'src/storage/artifactStore'));
const { createLlm } = require(path.join(APP, 'src/engine/llm'));
const { validateRepo } = require(path.join(APP, 'src/core/git'));

// 读仓库对象里的内容（不碰工作区：旅程的 diff 与源码一律是 ref 语义，与当前检出分支无关）
function gitOut(repo, ...args) {
  if (!repo) return '';
  try {
    return H.run('git', ['-C', repo, ...args]).out || '';
  } catch (e) { return ''; }
}

const R = createRunner('MR 评审生成走读旅程（验收点 A~F）');

function mockRes() {
  return {
    status: 0, body: '', headers: {},
    writeHead(code, headers) { this.status = code; Object.assign(this.headers, headers || {}); },
    setHeader(k, v) { this.headers[k] = v; },
    end(data) { this.body = data == null ? '' : String(data); },
    json() { try { return JSON.parse(this.body); } catch (e) { return null; } }
  };
}

// 与 c32 同构的最小装配：队列只记录入队（不跑任务），产物存到临时 dataDir
function buildApi(over) {
  const dataDir = over.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c52-data-'));
  const artifacts = createArtifactStore(null, dataDir);
  const jobs = [];
  const queue = {
    enqueue: (type, payload, label) => { const j = { id: 'job-' + (jobs.length + 1), type, payload, label }; jobs.push(j); return j; },
    get: async (id) => jobs.find(j => j.id === id) || null,
    cancel: () => false
  };
  const meta = {
    _store: new Map(),
    async put(c, obj) { if (!this._store.has(c)) this._store.set(c, new Map()); this._store.get(c).set(obj.id, obj); return obj; },
    async get(c, id) { return (this._store.get(c) || new Map()).get(id) || null; },
    async delete(c, id) { (this._store.get(c) || new Map()).delete(id); }
  };
  const api = createApi(Object.assign({
    artifacts, queue, meta,
    llm: createLlm(dataDir),
    agent: { agentStatus: async () => ({ ok: false }), reviewAgentsInUse: () => [], agentConfig: () => ({ enabled: false }) },
    config: {},
    appTitle: 'c52-journey-mr',
    kb: { buildBlock: async () => ({ block: '', used: 0 }), retrieve: async () => [], bust: () => {} },
    rules: { load: () => ({}), save: d => d, deleteCustom: () => {} },
    gitlab: over.gitlab,
    archive: { archive: () => ({}), list: async () => [], readHtml: () => null, remove: () => {} },
    auth: { enabled: false, userOf: () => null },
    site: { get: () => ({ codeDir: over.codeDir }), configured: true, getDataDir: () => dataDir }
  }, over.apiOnly || {}));
  return { api, artifacts, jobs, dataDir };
}

function callOf(api) {
  return async (method, url, body) => {
    const u = new URL(url, 'http://x');
    const req = { url, method };
    const res = mockRes();
    await api.handleApi(req, res, u.pathname, body || {}, null);
    return res;
  };
}

// MR 逻辑标识（与 gitlab/identity.js 同口径，这里只用旧串：单实例形态，无需实例段）
const MR_REPO = 'gitlab-mr:1!1';

// 正向 diffText（feature 相对 main 新增 drop.go）
const DIFF_TEXT = 'diff --git a/drop.go b/drop.go\nnew file mode 100644\n--- /dev/null\n+++ b/drop.go\n@@ -0,0 +1,3 @@\n+package zap\n+\n+func Drop() {}\n';

// 一份 MR 产物（不生成真实旅程：只验证「写回哪一份」，journey 内容与本组断言无关）
function mrStore(extra) {
  return Object.assign({
    repo: MR_REPO, base: 'main', target: 'feature',
    mr: { projectId: '1', iid: '1', sourceBranch: 'feature', targetBranch: 'main', title: 't' },
    hunks: {}, contexts: {}, threads: {}, md: '', meta: null
  }, extra || {});
}

(async () => {
  R.begin();
  const repos = [];
  try {
    // 源仓库：main 基线 + feature 分支新增 drop.go
    const src = makeRepo(
      { 'go.mod': 'module x\n', 'main.go': 'package main\n' },
      { change: { files: { 'drop.go': 'package zap\n\nfunc Drop() {}\n' } } }
    );
    repos.push(src);

    const gitlabOk = {
      configured: () => true, baseUrl: 'http://mock',
      getMRDiff: async () => ({
        mr: {
          projectId: '1', iid: '1', sourceBranch: 'feature', targetBranch: 'main',
          sourceProjectId: '1', targetProjectId: '1', title: 'drop logger', author: 'u'
        },
        diffText: DIFF_TEXT
      }),
      getProject: async () => ({ httpUrlToRepo: src.dir, pathWithNamespace: 'argusrepo', defaultBranch: 'main' })
    };

    // =====================================================================
    // A + B + C：MR 里点「只生成旅程」→ 任务入队，指向该 MR 的真实源码
    // =====================================================================
    const codeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c52-code-'));
    const inst = buildApi({ gitlab: gitlabOk, codeDir });
    const call = callOf(inst.api);

    // 用户眼前这份 MR 产物（前端状态里 state.key 就是它）
    const frontKey = inst.artifacts.storeKey(MR_REPO, 'main', 'feature');
    inst.artifacts.saveReview(frontKey, mrStore());

    const rA = await call('POST', '/api/journey/generate', {
      repo: MR_REPO, base: 'main', target: 'feature', key: frontKey,
      mr: { projectId: 1, iid: 1 }, confirmCost: true, force: true
    });
    const jobA = inst.jobs.find(j => j.type === 'journey');
    const repoA = jobA && jobA.payload && jobA.payload.repo;

    await R.checkAsync('A1 MR 里点「只生成旅程」能生成（200 + 真的入队一个旅程任务）',
      rA.status === 200 && !!(rA.json() && rA.json().jobId) && !!jobA,
      'status=' + rA.status + ' body=' + (rA.body || '').slice(0, 200));

    await R.checkAsync('A2 任务指向该 MR 的真实源码（不是逻辑标识 gitlab-mr:<pid>!<iid>）',
      !!repoA && !/^gitlab-mr:/.test(String(repoA)) && validateRepo(String(repoA)),
      'payload.repo=' + String(repoA));

    await R.checkAsync('A3 该源码里带着 MR 源分支的改动（旅程能读到这份代码，不是空仓库）',
      !!repoA && gitOut(String(repoA), 'show', 'feature:drop.go').includes('func Drop'),
      'repo=' + String(repoA) + ' show feature:drop.go=' + gitOut(String(repoA), 'show', 'feature:drop.go').slice(0, 60));

    await R.checkAsync('B1 任务用 MR 的方向：对比基线=MR 目标分支(main)、待评审分支=MR 源分支(feature)',
      !!jobA && jobA.payload.base === 'main' && jobA.payload.target === 'feature',
      'base=' + JSON.stringify(jobA && jobA.payload.base) + ' target=' + JSON.stringify(jobA && jobA.payload.target));

    await R.checkAsync('C1 结果写回用户眼前这份 MR 产物（沿用前端带来的 key）',
      !!jobA && jobA.payload.key === frontKey,
      'payload.key=' + String(jobA && jobA.payload.key) + ' frontKey=' + frontKey);

    // 注：断言里用短条件（局部变量）+ 失败时打印实际值，任何一步红都不影响后面的断言照常跑完
    const localKey = repoA ? inst.artifacts.storeKey(repoA, 'main', 'feature') : '';
    await R.checkAsync('C2 MR 的 key 与「本地检出路径 + 同样分支」算出的 key 不同（不会串到本地评审那份产物）',
      !!jobA && !!localKey && jobA.payload.key !== localKey,
      'mrKey=' + String(jobA && jobA.payload.key) + ' localKey=' + localKey);

    // =====================================================================
    // D：历史 MR 产物仍能写回（外部触发不带 key；正/反方向都认）
    // =====================================================================
    {
      // D1：正方向历史产物（base=main, target=feature）
      const d1 = buildApi({ gitlab: gitlabOk, codeDir: fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c52-code-')) });
      const k1 = d1.artifacts.storeKey(MR_REPO, 'main', 'feature');
      d1.artifacts.saveReview(k1, mrStore());
      const r = await callOf(d1.api)('POST', '/api/journey/generate', {
        repo: MR_REPO, base: 'main', target: 'feature', mr: { projectId: 1, iid: 1 }, confirmCost: true
      });
      const j = d1.jobs.find(x => x.type === 'journey');
      await R.checkAsync('D1 外部触发（不带 key）写回该 MR 已有的那份产物（key 口径没变，老记录不丢）',
        r.status === 200 && !!j && j.payload.key === k1,
        'status=' + r.status + ' payload.key=' + String(j && j.payload.key) + ' 期望=' + k1);
    }
    {
      // D2：反向历史产物（早期产物的 base/target 是反的：base=feature, target=main）
      const d2 = buildApi({ gitlab: gitlabOk, codeDir: fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c52-code-')) });
      const k2 = d2.artifacts.storeKey(MR_REPO, 'feature', 'main');
      d2.artifacts.saveReview(k2, mrStore({ base: 'feature', target: 'main' }));
      const r = await callOf(d2.api)('POST', '/api/journey/generate', {
        repo: MR_REPO, base: 'main', target: 'feature', mr: { projectId: 1, iid: 1 }, confirmCost: true
      });
      const j = d2.jobs.find(x => x.type === 'journey');
      await R.checkAsync('D2 方向相反的历史 MR 产物也能写回（不新起一份空产物）',
        r.status === 200 && !!j && j.payload.key === k2,
        'status=' + r.status + ' payload.key=' + String(j && j.payload.key) + ' 期望=' + k2);
    }

    // =====================================================================
    // E：人工顺序在 MR 下同样受保护
    // =====================================================================
    {
      const e1 = buildApi({ gitlab: gitlabOk, codeDir: fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c52-code-')) });
      const ke = e1.artifacts.storeKey(MR_REPO, 'main', 'feature');
      e1.artifacts.saveReview(ke, mrStore({
        journey: { order: ['a', 'b'], manual: { order: ['b', 'a'], at: '2026-01-01T00:00:00Z', by: 'u' } }
      }));
      const r = await callOf(e1.api)('POST', '/api/journey/generate', {
        repo: MR_REPO, base: 'main', target: 'feature', key: ke, mr: { projectId: 1, iid: 1 }, confirmCost: true
      });
      const jj = e1.jobs.find(x => x.type === 'journey');
      await R.checkAsync('E1 已有手动调过的顺序时，MR 重新生成前先要求确认（不静默冲掉）',
        r.status === 200 && !!(r.json() && r.json().needOverwriteConfirm) && !jj,
        'status=' + r.status + ' body=' + (r.body || '').slice(0, 160) + ' 入队=' + !!jj);
    }

    // =====================================================================
    // F：出错时说人话
    // =====================================================================
    {
      const r = await call('POST', '/api/journey/generate', {
        repo: MR_REPO, base: 'main', target: 'feature', confirmCost: true
      });
      const msg = String((r.json() && r.json().error) || '');
      await R.checkAsync('F1 漏带 mr 时给可操作提示（不是一句「仓库无效」）',
        r.status === 400 && /mr/.test(msg) && /projectId/.test(msg) && !/^仓库无效$/.test(msg),
        'status=' + r.status + ' error=' + msg.slice(0, 160));
    }
    {
      // 拉不到源码（GitLab 不可达）：明确失败 + 不产生空任务
      const bad = buildApi({
        gitlab: Object.assign({}, gitlabOk, {
          getMRDiff: async () => { throw new Error('GitLab HTTP 502：Bad Gateway'); }
        }),
        codeDir: fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c52-code-'))
      });
      const r = await callOf(bad.api)('POST', '/api/journey/generate', {
        repo: MR_REPO, base: 'main', target: 'feature', mr: { projectId: 1, iid: 1 }, confirmCost: true
      });
      const jj = bad.jobs.find(x => x.type === 'journey');
      await R.checkAsync('F2 拉不到该 MR 源码时明确失败（不是 200 空任务，也不是「仓库无效」）',
        r.status >= 400 && !jj && /GitLab|源码|失败/.test(String(r.body || '')),
        'status=' + r.status + ' body=' + String(r.body || '').slice(0, 160) + ' 入队=' + !!jj);
    }
    {
      // 空态：MR 源分支与目标分支相同（没有可走读的差异）
      const same = buildApi({
        gitlab: Object.assign({}, gitlabOk, {
          getMRDiff: async () => ({
            mr: { projectId: '1', iid: '1', sourceBranch: 'main', targetBranch: 'main', sourceProjectId: '1', title: 't' },
            diffText: ''
          })
        }),
        codeDir: fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c52-code-'))
      });
      const r = await callOf(same.api)('POST', '/api/journey/generate', {
        repo: MR_REPO, base: 'main', target: 'main', mr: { projectId: 1, iid: 1 }, confirmCost: true
      });
      const jj = same.jobs.find(x => x.type === 'journey');
      await R.checkAsync('F3 这个 MR 没有代码差异时如实说「没有可走读的代码差异」（不排空任务）',
        r.status === 400 && /没有可走读的代码差异/.test(String(r.body || '')) && !jj,
        'status=' + r.status + ' body=' + String(r.body || '').slice(0, 160) + ' 入队=' + !!jj);
    }

    // =====================================================================
    // G：前端不再禁用入口，且请求带上 mr（MR 态「只生成旅程」按钮可点）
    //    前端这一层无法在 Node 里点按钮，用静态契约盯住「不许改回禁用 / 不许漏带 mr」。
    // =====================================================================
    {
      const appJs = fs.readFileSync(path.join(APP, 'public', 'app.js'), 'utf8');
      const at = appJs.indexOf('function jrSyncAvailability()');
      const seg = at < 0 ? '' : appJs.slice(at, at + 1200);
      const bad = ['btnJourney', 'jrRegen', 'jrEmptyGen'].filter(id => {
        const m = new RegExp("setActionAvail\\('" + id + "'[^;]*;").exec(seg);
        return m && /!state\.mr/.test(m[0]);
      });
      await R.checkAsync('G1 MR 态三个旅程入口不再被禁用（只生成旅程 / 重新生成 / 空态生成）',
        !!seg && bad.length === 0, '仍按 MR 禁用的入口：' + (bad.join('、') || '无'));

      const gj = appJs.indexOf('async function jrGenerate(opts)');
      const gseg = gj < 0 ? '' : appJs.slice(gj, gj + 900);
      await R.checkAsync('G2 生成旅程的请求带上 mr（否则服务端只能拿逻辑标识当仓库路径校验）',
        /mrPayload\(\)/.test(gseg) && /\.\.\.\(mr \? \{ mr \} : \{\}\)/.test(gseg),
        '片段=' + gseg.slice(0, 120).replace(/\s+/g, ' '));
    }
  } finally {
    for (const r of repos) { try { r.rm(); } catch (e) { /* 清临时仓库失败不影响结论 */ } }
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})();
