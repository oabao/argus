// tests/checks/c53-journey-workspace-ref.js —— 旅程的本地 agent 必须读「本次对比的 target 提交」（W1~W7）
//
// 用户报障（真实语义缺口）：
//   走读旅程（app/src/engine/journey.js）里的本地 agent 读代码时，读的是**用户当前工作区**，
//   而不是本次对比的 target 提交。于是 agent 在错误的版本上 Grep，给出错误结论
//   （「当前 HEAD 里搜不到这些符号」），而且白烧几十轮工具调用。
//
// 平台本来就有正确机制 app/src/core/worktree.js 的 prepareAgentWorkspace({ repo, ref, key })：
//   工作区已 exact（HEAD == target 且无已跟踪改动）就直接用（零开销）；
//   不 exact 就 `git worktree add --detach` 建临时检出到 /tmp。
//   说明侧（explainer.js）、检查侧（detector.js）、API 侧（api.js）都接了，
//   **只有旅程这条漏了** —— 因为 journey.js 里 runHandler 的门槛写成
//   `if (!payload.mr || !repo || !agentReady()) return runCore(...)`，只对 MR 生效。
//
// 之前的「修法」是加 NO_EXPLORE_NOTE（禁止 agent 读代码）+ `noTools: true`（禁止 agent 用工具）
// —— 这是绕开根因：先把 agent 的眼睛蒙上，再让它猜。本用例守的是「修根因」之后的行为：
//   工作区对齐到 target，然后**正常允许** agent 读代码（并且要求它引用时给 文件:行号）。
//
// 造数方式（与 c47 / c32 同构）：
//   临时 git 仓库（main=v1 / feature=v2，造完**停在 main**，让「工作区 ≠ target」的漂移是真实的）
//   + 假 agent（记录 journey 到底把哪个目录、哪段提示词、哪些桥接参数交给了它）
//   + 真 artifacts 落盘 + 直接调 createJourney({...}).handler(job, ctx)。
//   **不**在用户真实仓库里造数；**不**跑真 agent / 真模型（集成环境）。
//
// 每条断言都必须能反向验证：把 journey.js 的门槛改回 `if (!payload.mr || ...)`，
// W1 / W2 必须变红（见本分支的修复说明）。
//
// 零依赖：只用 node 内置模块 + tests/lib。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const H = require('../lib/harness');
const { ROOT, createRunner, makeRepo } = H;
const APP = path.join(ROOT, 'app');

const R = createRunner('旅程 agent 读的是本次对比的 target 提交（W1~W7）');

// ---------------------------------------------------------------------------
// git 小工具（只在临时仓库里用；不碰用户仓库）
// ---------------------------------------------------------------------------
function gitTry(repo, ...args) {
  try {
    return execFileSync('git', ['-C', repo, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024
    }).toString('utf8').trim();
  } catch (e) { return ''; }
}

// main 版本 / feature 版本的 src/a.js：v2 多一个**只在 feature 上存在**的函数，
// 用它当「agent 到底读到了哪个版本」的肉眼可辨标记。
const A_V1 = [
  'function a() {',
  '  return 1;',
  '}',
  'module.exports = a;',
  ''
].join('\n');
const A_V2 = [
  'function a() {',
  '  return 1;',
  '}',
  '// featureOnlyMarker：只在 feature 分支上存在（用来判断 agent 读的是哪个版本）',
  'function featureOnlyMarker() {',
  '  return "feature-only";',
  '}',
  'module.exports = a;',
  'module.exports.featureOnlyMarker = featureOnlyMarker;',
  ''
].join('\n');

function tmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c53-' + tag + '-'));
}

// ---------------------------------------------------------------------------
// 假 agent：**只记录、不判断**。它把 journey 实际交给 agent 的东西全记下来：
//   repoPath            —— agent 到底会在哪个目录里 Read/Grep
//   repoPath 的 HEAD     —— 当场执行 git rev-parse HEAD（不能在用例末尾补测：
//                            runHandler 的 finally 会把临时检出删掉）
//   repoPath/src/a.js    —— 当场读文件内容（证明「真读得到正确的代码」，不只是 sha 对）
//   question            —— journey 的 askJson 把 system 提示词放在这里
//   noTools             —— 桥接参数：true = 不给工具（旧「绕开根因」的修法）
//
// 回答内容刻意写成「三种调用（骨架/填肉/补料）都能吃下的超集 JSON」：
// 本用例断言的是 journey **发给** agent 的东西，agent 回什么都无所谓，
// 但必须回得能让旅程正常走完，否则拿不到「多次调用」的证据。
// ---------------------------------------------------------------------------
function fakeAgent(rec) {
  const answerOf = (p) => {
    const raw = String((p && p.diffText) || '');
    const ids = (raw.match(/\[HUNK_ID\]\s*(\S+)/g) || [])
      .map(s => s.replace(/\[HUNK_ID\]\s*/, '').trim())
      .filter((v, i, arr) => v && arr.indexOf(v) === i);
    const obj = {
      order: ids,                     // 骨架：阅读顺序
      files: [],                      // 骨架分批（本用例走不到，留着不碍事）
      modules: [],                    // 骨架：模块划分（留空 → 旅程会去补料，正好多一条调用证据）
      knowledge: [{ lv: '概念', t: '缓存', short: '一句话说明' }],   // 补料
      nodes: {},                      // 填肉
      edges: {}
    };
    for (const id of ids) {
      obj.nodes[id] = { t: '第 ' + id + ' 处改动', why: '先看它才能看懂后面的调用链', m: '' };
    }
    return { answer: JSON.stringify(obj), agent: 'fake-agent', ms: 1 };
  };

  const explain = async (p) => {
    const call = {
      kind: String((p && p.kind) || ''),
      question: String((p && p.question) || ''),
      diffText: String((p && p.diffText) || ''),
      repoPath: String((p && p.repoPath) || ''),
      repoPathHead: '',
      repoPathFile: '',
      noTools: p ? p.noTools : undefined,
      hasNoToolsKey: !!(p && Object.prototype.hasOwnProperty.call(p, 'noTools'))
    };
    if (call.repoPath) {
      call.repoPathHead = gitTry(call.repoPath, 'rev-parse', 'HEAD');
      try { call.repoPathFile = fs.readFileSync(path.join(call.repoPath, 'src', 'a.js'), 'utf8'); }
      catch (e) { call.repoPathFile = ''; }
    }
    rec.push(call);
    return answerOf(p);
  };

  return {
    // agentReady() 的判据就是 agentConfig().enabled
    agentConfig: () => ({ enabled: true }),
    agentStatus: async () => ({ ok: true }),
    reviewAgentsInUse: () => [],
    agentToolEntries: () => [{ id: 'main-agent', kind: 'agent', main: true, label: '本地 agent（主）', cfg: { enabled: true } }],
    mainRunner: () => ({ id: 'main-agent', label: '本地 agent（主）', cfg: { enabled: true } }),
    resolveAgentTimeoutMs: () => 1000,
    agentExplain: explain,
    agentExplainWith: async (cfg, p) => explain(p)
  };
}

// 假模型：本用例全程走 agent 链路，模型只作为「有没有可用模型」的判据存在。
function fakeLlm() {
  const chat = async () => '{}';
  const entry = { id: 'main-model', kind: 'model', main: true, name: 'fake-model', label: 'fake-model', model: 'fake-model', cfg: {} };
  return {
    modelToolEntries: () => [entry],
    llmChat: chat,
    llmChatWith: () => chat(),
    loadSettings: () => ({}),
    resolveConcurrency: () => ({ model: 1, agent: 1, score: 1 }),
    resolveLLM: () => ({ model: 'fake-model', name: 'fake-model' }),
    reviewModelsInUse: () => [entry]
  };
}

(async () => {
  R.begin();
  const repos = [];
  try {
    const { createJourney } = require(path.join(APP, 'src/engine/journey.js'));
    const { LocalFsArtifactStore } = require(path.join(APP, 'src/storage/artifactStore.js'));

    // =====================================================================
    // 造数 1：漂移现场 —— main 上是 v1，改动在 feature，**工作区停在 main**
    // =====================================================================
    const drifted = makeRepo({ 'src/a.js': A_V1, 'README.md': '# t\n' }, { change: { files: { 'src/a.js': A_V2 } } });
    repos.push(drifted);
    const resolvedRepo = String(drifted.dir);
    const featureSha = gitTry(resolvedRepo, 'rev-parse', 'feature^{commit}');
    const mainSha = gitTry(resolvedRepo, 'rev-parse', 'main^{commit}');
    const headBefore = gitTry(resolvedRepo, 'rev-parse', 'HEAD');

    // 造完必须真的停在 main（否则「漂移」是假的，W1/W2 会变成自证）
    await R.checkAsync('W0 造数：临时仓库工作区停在 main，feature 是另一个提交（漂移现场是真实的）',
      !!mainSha && !!featureSha && mainSha !== featureSha && headBefore === mainSha,
      JSON.stringify({ mainSha: mainSha.slice(0, 8), featureSha: featureSha.slice(0, 8), head: headBefore.slice(0, 8) }));

    // 一次本地仓库评审：payload 里**没有** mr 字段（这正是旧门槛漏掉的那条路）
    async function runJourney(repo, base, target) {
      const dataDir = tmpDir('data');
      const artifacts = new LocalFsArtifactStore(dataDir);
      const calls = [];
      const jr = createJourney({
        artifacts,
        llm: fakeLlm(),
        agent: fakeAgent(calls),
        queue: { enqueue: () => ({ id: 'derived' }), on() { }, off() { } }
      });
      const payload = {
        repo, base, target,
        key: artifacts.storeKey(repo, base, target)
      };
      // 硬性：payload 里不许有 mr —— 本用例守的就是「不是 MR 也要准备正确版本」
      const job = { id: 'job-c53', type: 'journey', payload };
      const progress = [];
      const ctx = { report: (t) => progress.push(String(t)), touch() { }, isCanceled: () => false };
      await jr.handler(job, ctx);
      return { calls, progress, payload, job, dataDir, artifacts };
    }

    const run = await runJourney(resolvedRepo, 'main', 'feature');
    const calls = run.calls;
    const repoCalls = calls.filter(c => c.repoPath);

    // 前置：旅程真的走到了 agent（否则下面每条断言都是空对空）
    await R.checkAsync('W0 前置：旅程真的调用了本地 agent（不是空跑，也不是直接降级成本地规则）',
      repoCalls.length > 0,
      JSON.stringify({ callCount: calls.length, kinds: calls.map(c => c.kind) }));

    // ---------- W1（核心，用户报障点）----------
    // 旧行为：repoPath == 用户工作区（HEAD == main）→ 下面两条必红
    await R.checkAsync('W1a journey 交给 agent 的 repoPath，HEAD 就是本次对比的 target(feature) 提交',
      repoCalls.length > 0 && repoCalls.every(c => c.repoPathHead === featureSha),
      JSON.stringify({
        expect: featureSha.slice(0, 8),
        actual: repoCalls.map(c => (c.repoPathHead || '(empty)').slice(0, 8)),
        mainSha: mainSha.slice(0, 8)
      }));

    await R.checkAsync('W1b 该目录不是用户的工作区（agent 不许在用户的检出上读另一个版本）',
      repoCalls.length > 0 && repoCalls.every(c => c.repoPath !== resolvedRepo),
      JSON.stringify({ repoPath: repoCalls.map(c => c.repoPath), workspace: resolvedRepo }));

    // 反向保险：给 agent 备版本这件事，不能以「把用户工作区切走」为代价
    await R.checkAsync('W1c 用户工作区没有被切分支（还在 main，HEAD 未变）',
      gitTry(resolvedRepo, 'rev-parse', 'HEAD') === headBefore,
      JSON.stringify({ expect: headBefore.slice(0, 8), actual: gitTry(resolvedRepo, 'rev-parse', 'HEAD').slice(0, 8) }));

    // ---------- W2：比 W1 更强 —— 真读得到 feature 版本的代码 ----------
    // 旧行为读到的是 main 版本（没有这个标记）→ 必红
    await R.checkAsync('W2 agent 目录里的 src/a.js 确实是 feature 版本（含 featureOnlyMarker）',
      repoCalls.length > 0 && repoCalls.every(c => /featureOnlyMarker/.test(c.repoPathFile)),
      JSON.stringify({
        repoPath: repoCalls.length ? repoCalls[0].repoPath : '',
        fileHead: (repoCalls.length ? repoCalls[0].repoPathFile : '').slice(0, 120),
        workspaceFileHead: A_V1.slice(0, 120)
      }));

    // ---------- W4：提示词不许再「禁止 agent 读代码」 ----------
    // 旧行为：SKELETON_SYSTEM / MEAT_SYSTEM / PATCH_SYSTEM 里都拼了 NO_EXPLORE_NOTE
    // （「不要读工作区文件、不要 Grep、不要用任何工具」）→ W4a 必红
    const questions = repoCalls.map(c => c.question).filter(Boolean);
    const forbidRe = /不要(读|去|使用)|不要用任何工具|不要读工作区/;
    const forbiddenHits = questions
      .map(q => (q.match(forbidRe) || [''])[0])
      .filter(Boolean);

    await R.checkAsync('W4a 提示词里不再有「不要读/不要 Grep/不要用任何工具」这类禁止读代码的措辞',
      questions.length > 0 && forbiddenHits.length === 0,
      JSON.stringify({ hits: forbiddenHits.slice(0, 3) }));

    // W4b 与 W4a **必须分开写**：只断言「没有禁止词」的话，把提示词整段删空也能绿。
    // 这一条要求提示词里**有**正向要求（引用要给 文件:行号 / 明确允许去查代码）。
    const allowReadRe = /(可以|允许|可直接|放心)(去)?(读|查看|查阅|查|检索|Grep|grep)/;
    const citeLocRe = /文件[:：]\s*行号|文件:行号|路径[:：]\s*行号|引用.{0,16}(文件|行号|位置)/;
    const positiveHit = questions.find(q => allowReadRe.test(q) || citeLocRe.test(q)) || '';

    await R.checkAsync('W4b 提示词里保留正向要求（允许读代码 / 引用要给「文件:行号」），不是把约束删空了事',
      !!positiveHit,
      JSON.stringify({
        hit: positiveHit ? (positiveHit.match(allowReadRe) || positiveHit.match(citeLocRe) || [''])[0] : '',
        questionHead: (questions[0] || '').slice(0, 160)
      }));

    // ---------- W5：桥接参数不再 noTools: true ----------
    // 与 W4 是两个不同的失败面：W4 是提示词措辞，W5 是真正传给桥接的开关。
    const noToolsCalls = repoCalls.filter(c => !!c.noTools);
    await R.checkAsync('W5 journey 调 agent 时不再传 noTools（否则 agent 有正确的目录也读不了）',
      repoCalls.length > 0 && noToolsCalls.length === 0,
      JSON.stringify({
        callsWithNoTools: noToolsCalls.length,
        kinds: noToolsCalls.map(c => c.kind),
        allCalls: repoCalls.map(c => ({ kind: c.kind, noTools: c.noTools }))
      }));

    // =====================================================================
    // 造数 2：worktree 零开销 —— 工作区**已经**停在 target 提交（exact）
    // 每次评审都为了一致性重建一份全量检出是不可接受的（大仓库要几秒~几十秒）
    // =====================================================================
    const exact = makeRepo({ 'src/a.js': A_V1, 'README.md': '# t\n' }, { change: { files: { 'src/a.js': A_V2 } } });
    repos.push(exact);
    const exactRepo = String(exact.dir);
    const exactSha = gitTry(exactRepo, 'rev-parse', 'feature^{commit}');
    // 把工作区切到 feature：此时 HEAD == target 且无已跟踪改动 → exact
    gitTry(exactRepo, 'checkout', '-q', 'feature');
    const exactHead = gitTry(exactRepo, 'rev-parse', 'HEAD');

    await R.checkAsync('W3 前置：造数 2 的工作区已经停在 feature 提交上（exact 现场成立）',
      !!exactSha && exactHead === exactSha,
      JSON.stringify({ exactSha: exactSha.slice(0, 8), head: exactHead.slice(0, 8) }));

    const runExact = await runJourney(exactRepo, 'main', 'feature');
    const exactCalls = runExact.calls.filter(c => c.repoPath);
    const wtNoteHits = runExact.progress.filter(l => /检出到临时目录/.test(l));

    await R.checkAsync('W3a 工作区已 exact 时直接用原目录（零开销，不建临时检出）',
      exactCalls.length > 0 && exactCalls.every(c => c.repoPath === exactRepo),
      JSON.stringify({
        expect: exactRepo,
        actual: exactCalls.map(c => c.repoPath)
      }));

    await R.checkAsync('W3b 工作区已 exact 时进度里不出现「检出到临时目录」（不给用户讲没发生的事）',
      wtNoteHits.length === 0,
      JSON.stringify({ hits: wtNoteHits.slice(0, 3), progressTail: runExact.progress.slice(-4) }));

    // ---------- W3 附带：exact 时 agent 读到的确实是 target 那份代码 ----------
    await R.checkAsync('W3c 工作区已 exact 时，agent 目录的 HEAD 也等于 target 提交（不是恰好同名分支）',
      exactCalls.length > 0 && exactCalls.every(c => c.repoPathHead === exactSha),
      JSON.stringify({ expect: exactSha.slice(0, 8), actual: exactCalls.map(c => (c.repoPathHead || '(empty)').slice(0, 8)) }));

    // =====================================================================
    // W6 / W7 静态断言（读源码，不真跑）
    // ---------------------------------------------------------------------
    // 为什么这里可以只做静态断言：
    //   · 要跑通 bench 的 judge / critic 的 critic 需要造「两份报告 + 说明产物 + 评委配置」，
    //     成本远高于收益，而这两处要守的性质只有一条 ——「这次 agent 调用带不带 noTools」；
    //   · 而「带没带」是**调用点**的属性，静态断言如果精确到「该次调用的对象字面量内部」，
    //     就不会把别的函数里的 noTools 误算进来（这正是下面 objectOf 的用途）。
    // 风险与代价：源码重构（比如把参数抽成变量）会让静态断言误红 —— 那时改用例即可，
    //   比「假绿」可接受得多。
    // ---------------------------------------------------------------------
    // 把每一次 `agentExplain({...})` / `agentExplainWith(cfg, {...})` 的对象字面量原样切出来，
    // 后面所有静态断言都只看「的那一个调用」的文本，而不是全文件里有没有 noTools 这个词。
    function agentCallObjects(src) {
      const out = [];
      const re = /agentExplain(?:With)?\s*\([^)]*?(\{)/g;
      let m = re.exec(src);
      while (m) {
        const start = m.index + m[0].length - 1;         // 指向 '{'
        let depth = 0, i = start, quote = '';
        for (; i < src.length; i++) {
          const c = src[i];
          if (quote) {
            if (c === '\\') { i++; continue; }
            if (c === quote) quote = '';
            continue;
          }
          if (c === "'" || c === '"' || c === '`') { quote = c; continue; }
          if (c === '{') depth++;
          else if (c === '}') { depth--; if (depth === 0) { i++; break; } }
        }
        out.push({ text: src.slice(start, i), at: m.index });
        m = re.exec(src);
      }
      return out;
    }
    // 找出「kind 正好是某个值」的那一次 agent 调用（同一个文件里可能有多个调用点）
    function objectOfKind(src, kind) {
      const hits = agentCallObjects(src).filter(o => new RegExp("kind\\s*:\\s*'" + kind + "'").test(o.text));
      return { count: hits.length, text: hits.length ? hits[0].text : '' };
    }
    const hasNoTools = (text) => /\bnoTools\s*:\s*true\b/.test(String(text || ''));

    const benchSrc = fs.readFileSync(path.join(APP, 'src/engine/bench.js'), 'utf8');
    const criticSrc = fs.readFileSync(path.join(APP, 'src/engine/critic.js'), 'utf8');
    const explainerSrc = fs.readFileSync(path.join(APP, 'src/engine/explainer.js'), 'utf8');

    // ---- W6：纯文本类任务（打分 / 审稿）仍应停用工具 ----
    // 这两条链路 agent 不需要读代码（输入都在 payload 里），给工具只会让它去探索、白烧时间。
    {
      const judge = objectOfKind(benchSrc, 'judge');
      await R.checkAsync('W6a 【静态断言】bench 的评委调用（kind:judge）仍带 noTools: true',
        judge.count === 1 && hasNoTools(judge.text),
        JSON.stringify({ matchedCalls: judge.count, callHead: judge.text.slice(0, 200).replace(/\s+/g, ' ') }));
    }
    {
      const critic = objectOfKind(criticSrc, 'critic');
      await R.checkAsync('W6b 【静态断言】critic 的审稿调用（kind:critic）仍带 noTools: true',
        critic.count === 1 && hasNoTools(critic.text),
        JSON.stringify({ matchedCalls: critic.count, callHead: critic.text.slice(0, 200).replace(/\s+/g, ' ') }));
    }

    // ---- W7：不能过度修正 —— 这两条任务是「必须读仓库」的 ----
    //   · critic.js 的 kind:'hunk'（按审稿意见重写说明）要能深读仓库补事实；
    //   · explainer.js 的 kind:'flowchart'（画流程图）要能拿到真实调用链。
    // 给它们带 noTools = 把功能改残（画出来的链路只能靠编）。
    {
      const hunk = objectOfKind(criticSrc, 'hunk');
      await R.checkAsync('W7a 【静态断言】critic 的重写说明调用（kind:hunk）**不许**带 noTools（这条必须读仓库）',
        hunk.count === 1 && !hasNoTools(hunk.text),
        JSON.stringify({ matchedCalls: hunk.count, withNoTools: hasNoTools(hunk.text), callHead: hunk.text.slice(0, 200).replace(/\s+/g, ' ') }));
    }
    {
      const fc = objectOfKind(explainerSrc, 'flowchart');
      await R.checkAsync('W7b 【静态断言】explainer 的流程图调用（kind:flowchart）**不许**带 noTools（这条必须读仓库）',
        fc.count === 1 && !hasNoTools(fc.text),
        JSON.stringify({ matchedCalls: fc.count, withNoTools: hasNoTools(fc.text), callHead: fc.text.slice(0, 200).replace(/\s+/g, ' ') }));
    }
  } catch (e) {
    await R.checkAsync('用例执行未抛异常', false, ((e && e.stack) || String(e)).slice(0, 900));
  } finally {
    for (const r of repos) { try { r.rm(); } catch (e) { /* 清临时仓库失败不影响结论 */ } }
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
