// app/test/journey_mr_test.js —— MR 评审的走读旅程：agent 必须读「这个 MR 的源码版本」
//
// 依据 tests/acceptance/journey-mr.md
//
// 用户口径（报障时要的是这个结果，不是说「旅程能生成了」）：
//   「我打开的是别人的 MR（源分支 feature），旅程里的『为什么现在读这里』要是基于**这份 MR 的代码**
//     说的；不要基于我机器上仓库当前检出的那份代码，更不要动我的工作区。」
//
// 这条链路的两个坑（都在本组钉住）：
//   ① MR 的 repo 是服务端刚 clone 下来的检出目录，工作区停在默认分支 —— 不给 agent 备临时检出，
//      它读到的就是默认分支那份代码（说明侧 v2.6.29 修过同一个坑，旅程这一层此前漏了）；
//   ② 临时检出必须在任务结束时回收，且**绝不动用户工作区**（不 checkout、不 stash）。
//
// 组内用例（纯本地 git + 假 agent，不联网、不跑模型）：
//   M1 MR 任务：agent 被指到的目录 == 该 MR source 提交（不是检出目录的默认分支工作区）
//   M2 MR 任务：agent 读的目录里确实有源分支才有的内容（不是只有 main 的旧代码）
//   M3 临时检出用完即回收（不留目录）
//   M4 用户工作区一个字都没动（检出目录仍停在默认分支、文件内容未变）
//   M5 非 MR（本地仓库评审）同样保证版本正确（v2.32）：工作区等于 target 就直接用；
//      不等于 target 就建临时检出给 agent，用完回收，用户工作区不动
//
// 用法：node app/test/journey_mr_test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { createJourney } = require('../src/engine/journey');

let pass = 0, fail = 0;
const failed = [];
async function ok(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; failed.push(name + ' —— ' + (e.message || e)); console.log('  ✗ ' + name + ' —— ' + (e.message || e)); }
}

// 迷你仓库：main 一个提交，feature 再加一处改动（与真实 MR 形态一致：默认分支是 main）
function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-jm-'));
  const env = Object.assign({}, process.env, {
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t'
  });
  const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe', env }).toString('utf8').trim();
  fs.writeFileSync(path.join(dir, 'app.js'), 'function run() {\n  return 1;\n}\n');
  git('init', '-q', '-b', 'main');
  git('add', '.'); git('commit', '-q', '-m', 'init');
  git('checkout', '-q', '-b', 'feature');
  fs.writeFileSync(path.join(dir, 'app.js'), 'function run() {\n  // MR 里新加的注释\n  return 2;\n}\nmodule.exports = { run };\n');
  git('add', '.'); git('commit', '-q', '-m', 'feat');
  git('checkout', '-q', 'main');
  return { dir, git, rm: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ } } };
}

function memArtifacts() {
  let mem = null;
  return {
    current: () => mem,
    loadReview: async () => (mem == null ? null : JSON.parse(JSON.stringify(mem))),
    saveReview: async (k, s) => { mem = JSON.parse(JSON.stringify(s)); }
  };
}

// 假 agent：只记录「被要求去哪个目录读代码」，回答一律不可用（走确定性兜底，断言与文案无关）。
// 关键：**在被调用的那一刻**就把证据取下来（目录是临时检出，任务结束就被回收，事后再看就没了）。
function recordingAgent(sink) {
  const snap = (dir) => {
    let head = '', text = '';
    try { head = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { stdio: 'pipe' }).toString().trim(); } catch (e) { head = ''; }
    try { text = fs.readFileSync(path.join(dir, 'app.js'), 'utf8'); } catch (e) { text = ''; }
    return { dir, head, text };
  };
  return {
    agentConfig: () => ({ enabled: true }),
    agentExplain: async (o) => {
      const dir = String((o && o.repoPath) || '');
      // v2.32：把「发给 agent 的提示词」与「有没有被停用工具」一并留证 ——
      // 这两件事决定了 agent 到底能不能取证（见 M8）。
      const rec = snap(dir);
      rec.question = String((o && (o.question || '')) || '');
      rec.noTools = (o && o.noTools) === true;
      sink.push(rec);
      return { answer: '', agent: 'fake-agent' };
    }
  };
}

async function runOnce(payload, sink) {
  let handler = null;
  const art = memArtifacts();
  createJourney({
    artifacts: art,
    llm: { loadSettings: () => ({}), resolveLLM: () => { throw new Error('no key'); }, llmChat: async () => '' },
    agent: recordingAgent(sink),
    queue: { on: (t, h) => { if (t === 'journey') handler = h; } }
  });
  assert.ok(handler, 'journey handler 未注册');
  const ctx = { report: () => {}, touch: () => {}, isCanceled: () => false };
  await handler({ payload }, ctx);
  return art;
}

(async () => {
  console.log('== MR 评审的走读旅程：agent 读的是这个 MR 的源码 ==\n');

  // ---------------- M1 / M2：MR 任务 ----------------
  console.log('-- M1/M2 MR 任务：agent 读该 MR 的源码版本 --');
  const repo = makeRepo();
  const worktrees = [];
  try {
    const featureCommit = repo.git('rev-parse', 'feature^{commit}');
    const mainCommit = repo.git('rev-parse', 'main^{commit}');
    const sink = [];
    await runOnce({
      // MR 任务的真实形态：repo 是服务端 clone 出来的检出（工作区在 main），base=target_branch、target=source_branch
      repo: repo.dir, base: 'main', target: 'feature', key: 'k'.repeat(16),
      mr: { projectId: '1', iid: '1', sourceBranch: 'feature', targetBranch: 'main' }
    }, sink);

    const dirs = [...new Set(sink.map(s => s.dir).filter(Boolean))];
    for (const d of dirs) if (d !== repo.dir) worktrees.push(d);
    const seen = sink.find(s => s.dir) || { dir: '', head: '', text: '' };

    await ok('M1 agent 被要求读的代码 == 该 MR 源分支的提交（不是检出目录当前的 main）', () => {
      assert.ok(sink.length > 0, 'agent 一次都没被调用（旅程没有走 agent 路径）');
      assert.strictEqual(dirs.length, 1, 'agent 被指到了多个目录：' + dirs.join(' , '));
      assert.strictEqual(seen.head, featureCommit,
        'agent 读的提交不是源分支（' + seen.head + ' ≠ ' + featureCommit + '），它读到了 main：' + mainCommit);
    });

    await ok('M2 agent 读到的目录里有源分支才有的内容（不是只有 main 的旧代码）', () => {
      assert.ok(seen.text.includes('MR 里新加的注释'), '读到的文件里没有源分支的新内容：' + seen.text.replace(/\n/g, '\\n'));
      assert.ok(seen.text.includes('module.exports'), '读到的文件不是源分支版本（缺少新增导出）');
    });

    await ok('M3 临时检出用完即回收（不留目录，也不留 worktree 登记）', () => {
      for (const d of worktrees) assert.ok(!fs.existsSync(d), '临时检出没被清理：' + d);
    });

    await ok('M4 用户工作区一个字都没动（仍停在 main，文件内容未变）', () => {
      const head = repo.git('rev-parse', 'HEAD');
      assert.strictEqual(head, mainCommit, '检出目录被切了分支（HEAD=' + head + '）');
      const text = fs.readFileSync(path.join(repo.dir, 'app.js'), 'utf8');
      assert.ok(!text.includes('MR 里新加的注释'), '工作区文件被改了：' + text.replace(/\n/g, '\\n'));
      const status = repo.git('status', '--porcelain');
      assert.strictEqual(status, '', '工作区变脏了：' + status);
    });
  } finally { repo.rm(); }

  // ---------------- M5：本地仓库评审同样要对齐到 target（v2.32） ----------------
  // 历史（这条用例原来断言的是旧行为）：v2.25 只给 MR 任务备了检出，本地仓库评审的 agent 读的是
  // 「用户当前工作区」—— 工作区可能停在别的分支，于是 Grep 出来的事实与用户眼前的 diff 不是
  // 同一版本。那正是本次修的根因，所以这里的断言反过来：两条路都必须落在 target 上。
  //   ① 工作区本来就等于 target → 直接用工作区（零开销，不建临时检出）
  //   ② 工作区不在 target → 建临时检出给 agent；用完回收，用户工作区一个字不动
  console.log('\n-- M5 本地仓库评审：agent 读的也必须是 target 提交 --');
  const repo2 = makeRepo();
  try {
    const featureCommit = repo2.git('rev-parse', 'feature^{commit}');
    const mainCommit = repo2.git('rev-parse', 'main^{commit}');

    // ① 工作区就在 target 上
    repo2.git('checkout', '-q', 'feature');
    const sinkSame = [];
    await runOnce({ repo: repo2.dir, base: 'main', target: 'feature', key: 'j'.repeat(16) }, sinkSame);
    await ok('M5a 工作区就在 target 上 → agent 直接用该工作区（不额外建临时检出）', () => {
      assert.ok(sinkSame.length > 0, 'agent 一次都没被调用');
      for (const s of sinkSame) {
        assert.strictEqual(s.dir, repo2.dir, '工作区已经一致却又换了目录：' + s.dir);
        assert.strictEqual(s.head, featureCommit, 'agent 读的提交不是 target：' + s.head);
      }
    });

    // ② 工作区不在 target 上（停在 main）→ 必须建临时检出
    repo2.git('checkout', '-q', 'main');
    const sinkDrift = [];
    await runOnce({ repo: repo2.dir, base: 'main', target: 'feature', key: 'd'.repeat(16) }, sinkDrift);
    const driftDirs = [...new Set(sinkDrift.map(s => s.dir).filter(Boolean))];
    const driftSeen = sinkDrift.find(s => s.dir) || { dir: '', head: '', text: '' };
    await ok('M5b 工作区不在 target 上 → agent 读到的是 target 提交的临时检出（不是本地 main）', () => {
      assert.ok(sinkDrift.length > 0, 'agent 一次都没被调用');
      assert.strictEqual(driftDirs.length, 1, 'agent 被指到了多个目录：' + driftDirs.join(' , '));
      assert.notStrictEqual(driftSeen.dir, repo2.dir,
        '本地仓库评审仍把 agent 指到用户工作区（工作区停在 main，读到的不是 target）');
      assert.strictEqual(driftSeen.head, featureCommit,
        'agent 读的提交不是 target（' + driftSeen.head + ' ≠ ' + featureCommit + '）');
      assert.ok(driftSeen.text.includes('MR 里新加的注释'), '读到的文件里没有 target 才有的内容：' + driftSeen.text.replace(/\n/g, '\\n'));
    });

    await ok('M5c 临时检出用完即回收，且用户工作区一个字没动（仍停在 main）', () => {
      for (const d of driftDirs) assert.ok(!fs.existsSync(d), '临时检出没被清理：' + d);
      assert.strictEqual(repo2.git('rev-parse', 'HEAD'), mainCommit, '用户工作区被切了分支');
      const text = fs.readFileSync(path.join(repo2.dir, 'app.js'), 'utf8');
      assert.ok(!text.includes('MR 里新加的注释'), '用户工作区文件被改了：' + text.replace(/\n/g, '\\n'));
      assert.strictEqual(repo2.git('status', '--porcelain'), '', '用户工作区变脏了');
    });
  } finally { repo2.rm(); }

  // ---------------- M8：提示词必须「允许取证」，且不许再停用工具（v2.32） ----------------
  // 根因修好之后，「别用工具」这条绕法必须撤掉：why / evidence 这类字段本来就该有代码依据。
  // 这条用例同时钉两件事：① system 提示词里明确告诉 agent「工作区就是 target，可以查证」；
  // ② askJson 不再传 noTools（否则工具给了也没给）。
  const repo5 = makeRepo();
  try {
    repo5.git('checkout', '-q', 'main');           // 工作区不在 target → 走临时检出这条路
    const sink5 = [];
    await runOnce({ repo: repo5.dir, base: 'main', target: 'feature', key: 'p'.repeat(16) }, sink5);
    await ok('M8 提示词写明「工作区就是 target，可以查证」，且不再给 agent 停用工具', () => {
      assert.ok(sink5.length > 0, 'agent 一次都没被调用');
      for (const s of sink5) {
        assert.ok(/就是/.test(s.question) && s.question.includes('feature'),
          '提示词没有说明「当前工作目录就是 target（feature）」：' + s.question.slice(0, 200));
        assert.ok(!/不要用任何工具|不要读取或搜索工作区文件/.test(s.question),
          '提示词仍在禁止取证（那是绕开根因的旧约束）：' + s.question.slice(0, 200));
        assert.ok(/文件路径:行号/.test(s.question), '提示词应要求引用片段外的代码给出「文件路径:行号」');
        assert.strictEqual(s.noTools, false, '旅程的 askJson 又变成不给工具了（会丧失事实能力）');
      }
    });
  } finally { repo5.rm(); }

  // ---------------- M6 / M7：新建产物的身份 ----------------
  // 场景：这个 MR 还没有产物（外部 API / MCP 先跑旅程）→ 新建的产物必须挂在 MR 逻辑标识下，
  // 不能把服务端 clone 出来的本地检出路径写成身份（否则按 MR 查产物永远查不到这份旅程）。
  console.log('\n-- M6/M7 新建产物的身份（外部 API 先跑旅程的情形） --');
  const repo3 = makeRepo();
  try {
    const art = await runOnce({
      repo: repo3.dir, base: 'main', target: 'feature', key: 'm'.repeat(16),
      mr: { projectId: '7', iid: '9', sourceBranch: 'feature', targetBranch: 'main' },
      storeRepo: 'gitlab-mr:7!9'
    }, []);
    await ok('M6 MR 旅程新建的产物挂着 MR 逻辑标识（不是本地检出路径）', () => {
      const st = art.current();
      assert.ok(st && st.journey, '产物没写出来');
      assert.strictEqual(st.repo, 'gitlab-mr:7!9', '产物身份写成了：' + JSON.stringify(st.repo));
    });
  } finally { repo3.rm(); }

  const repo4 = makeRepo();
  try {
    const art = await runOnce({ repo: repo4.dir, base: 'main', target: 'feature', key: 'n'.repeat(16) }, []);
    await ok('M7 非 MR 的落盘口径一字不变（不因本次改动多写身份字段）', () => {
      const st = art.current();
      assert.ok(st && st.journey, '产物没写出来');
      assert.ok(st.repo === '' || st.repo == null, '本地仓库评审的产物身份被改了：' + JSON.stringify(st.repo));
    });
  } finally { repo4.rm(); }

  console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
  if (fail) console.log('失败项：\n  - ' + failed.join('\n  - '));
  process.exit(fail ? 1 : 0);
})();
