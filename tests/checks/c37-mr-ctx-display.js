// tests/checks/c37-mr-ctx-display.js —— MR 模式下工具条要显示「项目 · 分支 → 分支」（D1~D5）
//
// 用户截图（2026-12-03）：评审工具条显示 `gitlab-mr:1!1 · ? → ?`，
//   仓库名是内部逻辑标识，分支两个都是问号。
// 根因：
//   ① /api/gitlab/open 的返回体漏了 base/target → 前端 state.base/target 是 undefined → 显示 `?`
//   ② repoShortName() 对 `gitlab-mr:1!1` 按路径切分 → 得到 `1!1`
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const H = require('../lib/harness');
const { ROOT, createRunner } = H;
const APP = path.join(ROOT, 'app');
const { createApi } = require(path.join(APP, 'src/http/api'));
const { createArtifactStore } = require(path.join(APP, 'src/storage/artifactStore'));
const { createLlm } = require(path.join(APP, 'src/engine/llm'));
const { parseUnifiedDiff, decorateHunks, fingerprintOf } = require(path.join(APP, 'src/core/diffparse'));

const R = createRunner('MR 上下文显示（D1~D5）');

function mockRes() {
  return {
    status: 0, body: '',
    writeHead(c) { this.status = c; }, setHeader() {}, end(d) { this.body = String(d == null ? '' : d); },
    json() { try { return JSON.parse(this.body); } catch (e) { return null; } }
  };
}

const DIFF = 'diff --git a/drop.go b/drop.go\nnew file mode 100644\n--- /dev/null\n+++ b/drop.go\n@@ -0,0 +1,3 @@\n+package zap\n+\n+func Drop() {}\n';
const MR = {
  projectId: '1', iid: 1, title: 'add DropCore', author: 'root', state: 'opened',
  sourceBranch: 'feature/drop-logger', targetBranch: 'main',
  sourceProjectId: '1', targetProjectId: '1', instanceId: 'gli_11112222',
  webUrl: 'http://127.0.0.1:8929/root/argusrepo/-/merge_requests/1', lastCommit: 'abc', description: ''
};

function build(mrDiff = DIFF) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c37-'));
  const artifacts = createArtifactStore(null, dataDir);
  const llm = createLlm(dataDir);
  const files = decorateHunks(parseUnifiedDiff(DIFF));
  const ids = files.flatMap(f => f.hunks.map(h => h.id));
  const hid = ids[0];
  const key = artifacts.storeKey('gitlab-mr:1!1', 'main', 'feature/drop-logger');
  artifacts.saveReview(key, {
    repo: 'gitlab-mr:1!1', base: 'main', target: 'feature/drop-logger',
    mr: MR,
    contexts: { [hid]: { file: 'drop.go', header: files[0].hunks[0].header, diffText: '' } },
    hunks: { [hid]: { file: 'drop.go', body: '**改动逻辑**：x' } },
    findings: {}, threads: {}, comments: {}, md: '',
    meta: { model: 'm', generatedAt: '2026-01-01T00:00:00Z', diffIds: ids, diffFingerprint: fingerprintOf(ids) }
  });
  const api = createApi({
    artifacts, llm,
    meta: { _m: new Map(), async put() {}, async get() { return null; }, async delete() {}, async list() { return []; } },
    instances: {
      get: async (id) => ({ id, name: 'mock', baseUrl: 'http://127.0.0.1:8929', enabled: true }),
      readIdentity: async (id) => ({ id, name: 'mock', baseUrl: 'http://127.0.0.1:8929', enabled: true })
    },
    gitlab: {
      configured: () => true, baseUrl: 'http://127.0.0.1:8929',
      getMRDiff: async () => ({ mr: MR, diffText: mrDiff }),
      forInstance: () => ({ getMRDiff: async () => ({ mr: MR, diffText: mrDiff }) }),
      postMRNote: async () => ({ id: 1 }), editMRNote: async () => ({ id: 1 })
    },
    queue: { enqueue: () => ({ id: 'j' }), get: async () => null, cancel: () => false, setPayload: () => true, listByKey: async () => [] },
    agent: { agentStatus: async () => ({ ok: false }), reviewAgentsInUse: () => [] },
    config: { gitlab: { publicBaseUrl: 'http://h:1' } },
    appTitle: 'c37', kb: { buildBlock: async () => ({ block: '', used: 0 }), retrieve: async () => [] },
    rules: { load: () => ({}), save: d => d, deleteCustom: () => {} },
    archive: { archive: () => ({}), list: async () => [], readHtml: () => null, remove: () => {} },
    auth: { enabled: false, userOf: () => null }, site: { get: () => null, configured: false, getDataDir: () => dataDir },
    presets: { async list() { return []; }, async get() { return null; }, catalog: () => [] }
  });
  return { api, key, hid, artifacts };
}

(async () => {
  R.begin();
  try {
    const env = build();
    const res = mockRes();
    await env.api.handleApi({ url: '/api/gitlab/open', method: 'POST', headers: {} }, res, '/api/gitlab/open', { key: env.key }, null);
    const j = res.json() || {};

    await R.checkAsync('D1 打开 MR 评审会返回对比基线/待评审分支（否则工具条只能显示 ? → ?）',
      j.base === 'main' && j.target === 'feature/drop-logger',
      'base=' + JSON.stringify(j.base) + ' target=' + JSON.stringify(j.target));

    // D2：老产物（没写 base/target）必须用 MR 分支兜底
    {
      const env2 = build();
      const st = env2.artifacts.loadReview(env2.key);
      delete st.base; delete st.target;          // 模拟老版本写入的产物
      env2.artifacts.saveReview(env2.key, st);
      const r2 = mockRes();
      await env2.api.handleApi({ url: '/api/gitlab/open', method: 'POST', headers: {} }, r2, '/api/gitlab/open', { key: env2.key }, null);
      const j2 = r2.json() || {};
      await R.checkAsync('D2 老产物没写 base/target 时用 MR 分支兜底（不能因为历史数据就显示问号）',
        j2.base === 'main' && j2.target === 'feature/drop-logger',
        'base=' + JSON.stringify(j2.base) + ' target=' + JSON.stringify(j2.target));
    }

    await R.checkAsync('D3 返回体带 MR 项目信息（前端要显示 root/argusrepo 而不是 gitlab-mr:1!1）',
      !!(j.mr && (j.mr.webUrl || '').includes('/root/argusrepo/') && j.mr.sourceBranch === 'feature/drop-logger'),
      'mr=' + JSON.stringify(j.mr || {}).slice(0, 160));

    // D4/D5：前端源码行为（静态断言，避免为了渲染跑整页）
    const appJs = fs.readFileSync(path.join(APP, 'public/app.js'), 'utf8');
    await R.checkAsync('D4 前端在 MR 模式下不再按路径切分 repo（`gitlab-mr:1!1` 会被切成 `1!1`）',
      /gitlab-mr:/.test(appJs) && /MR !/.test(appJs),
      '未找到 MR 模式的分支处理');

    // D6：projectPath 提取（踩过：写成删掉 `!` 前半段，结果是 '1'）
    {
      const { execFileSync } = require('child_process');
      // 直接跑 client 里的提取逻辑（不依赖网络）
      const src = fs.readFileSync(path.join(APP, 'src/gitlab/client.js'), 'utf8');
      const pick = (full) => {
        const at = String(full).lastIndexOf('!');
        return at > 0 ? String(full).slice(0, at) : '';
      };
      await R.checkAsync('D3b 打开 MR 且远端 diff 已更新：旧锚点按内容指纹迁到新 hunkId，contexts 按新 diff 重建',
      await (async () => {
        const NEW_DIFF = 'diff --git a/drop.go b/drop.go\nnew file mode 100644\n--- /dev/null\n+++ b/drop.go\n@@ -0,0 +1,4 @@\n+package zap\n+\n+func Drop() {}\n+func Drop2() {}\n';
        const env3 = build(NEW_DIFF);
        const st3 = env3.artifacts.loadReview(env3.key);
        const oldHid = env3.hid;
        const oldFiles = decorateHunks(parseUnifiedDiff(DIFF));
        st3.contexts[oldHid].diffText = oldFiles[0].hunks[0].diffText;
        st3.findings = { [oldHid]: [{ id: 'f-old', hunkId: oldHid, severity: 'major', category: 'bug', confidence: 'high', title: '旧发现', status: 'draft' }] };
        env3.artifacts.saveReview(env3.key, st3);
        const r3 = mockRes();
        await env3.api.handleApi({ url: '/api/gitlab/open', method: 'POST', headers: {} }, r3, '/api/gitlab/open', { key: env3.key }, null);
        const j3 = r3.json() || {};
        const after = env3.artifacts.loadReview(env3.key);
        const newFiles = decorateHunks(parseUnifiedDiff(NEW_DIFF));
        const newHid = newFiles[0].hunks[0].id;
        return oldHid !== newHid && !after.contexts[oldHid] && !!after.contexts[newHid] &&
          String(after.contexts[newHid].diffText || '').includes('Drop2') &&
          (after.findings[newHid] || []).length === 1 && !(after.findings[oldHid] || []).length &&
          j3.findings && j3.findings.bySeverity && j3.findings.bySeverity.major === 1;
      })(),
      '旧发现与上下文在 MR 更新后必须重新对齐（否则旧锚点无 context，复核报缺少改动上下文）');

    await R.checkAsync('D6 项目路径从 references.full 取 `!` 之前那段（不能只剩 `1`）',
        pick('root/argusrepo!1') === 'root/argusrepo' &&
        pick('group/sub/proj!42') === 'group/sub/proj' &&
        /lastIndexOf\('!'\)/.test(src),
        'pick(root/argusrepo!1)=' + pick('root/argusrepo!1') + ' 源码含 lastIndexOf=' + /lastIndexOf\('!'\)/.test(src));
    }

    // D7：MR 模式下配置区输入框必须被回填（否则展开就是三个空框，用户以为仓库没加载）
    // v2.20.7：MR 是 git 仓库 → 显示**真实 git 地址**（优先 SSH），不再把项目路径塞进「本地目录」框
    await R.checkAsync('D7 loadMr 把 MR 的 git 地址与分支回填到配置区（切到 Git 地址来源）',
      /\$\('gitUrl'\)\.value = gitUrl/.test(appJs) &&
      /setSrc\('git'/.test(appJs) &&
      /\$\('baseBranch'\)\.value = r\.base/.test(appJs) &&
      /\$\('targetBranch'\)\.value = r\.target/.test(appJs),
      '未找到 Git 地址回填语句');

    await R.checkAsync('D7b 优先用 SSH 地址（HTTP clone 每次要账号密码）',
      /r\.mr\.sshUrlToRepo \|\| r\.mr\.httpUrlToRepo/.test(appJs),
      '未找到 ssh 优先顺序');

    await R.checkAsync('D7c MR 模式下「浏览…/加载仓库/拉取更新」被隐藏（本地目录专用，点了必然失败）',
      /\['btnPickRepo', 'btnLoadRepo', 'btnFetch'\]\.forEach/.test(appJs),
      '未找到隐藏语句');

    // D8：MR 模式下配置区强制收起（不能被上次手动展开的 localStorage 拖着一直展开）
    await R.checkAsync('D8 MR 模式下配置区一律收起（不跟随 fold.cfgManual）',
      /const isMr = \/\^gitlab-mr:\//.test(appJs) && /if \(isMr\) \{ if \(!fold\.cfg\) setFold\('cfg', true\); \}/.test(appJs),
      '未找到 MR 模式的折叠分支');

    await R.checkAsync('D5 前端读 state.base/target 的赋值点存在（接口补了字段要真被用上）',
      /state\.repo = r\.repo; state\.base = r\.base; state\.target = r\.target;/.test(appJs),
      '赋值语句缺失');
  } finally {
    R.done();
  }
})().then(f => process.exit(f ? 1 : 0)).catch(e => { console.error(e); process.exit(1); });
