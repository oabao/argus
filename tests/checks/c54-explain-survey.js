// tests/checks/c54-explain-survey.js —— 说明侧「文件级链路勘察 + 逐处覆盖判定 + 组合名播报」（S1~S47）
//
// 要解决的问题（真实日志，starrocks MR，32 文件 / 65 处改动）：
//   说明侧单次本地 agent 调用 16~28 个 step、31~92 秒；同一批数据模型直连只要 5.4 秒。
//   根因不是参数冲突/认证/权限，而是桥接提示词要求「每处改动至少做三件事」（读完整函数 + rg 搜调用方 +
//   git log -5），而 generateWith 又写死 splitHunkBatches(f.hunks, 1) —— 同一文件里 N 处改动，
//   同一套 git log / rg 就重复做 N 遍。
//
// 修法两半（缺一不可）：
//   ① 复用：每个文件先勘察一次，结论作为**线索**喂给该文件的每一处；
//   ② 逐处校验覆盖：只有真拿到「与本处相关」背景的那一处才允许改用「少探索」的提示词；
//      没覆盖到的必须退回原来的「至少做三件事」。
// codex 评审结论是本版唯一实现依据：「保留『探索复用、逐处输出』，撤掉『共享结论可以直接采信』。」
// 也就是：勘察结果是**线索**不是**事实**；没有证据的地方，不许把一次勘察的结论传播到 N 份说明里。
//
// 造数方式（与 c47 / c53 同构）：临时 git 仓库（main=v1 / feature=v2，造完停回 main）
//   + 假 agent（按 kind 分流：survey 按 mode 返回不同形态的勘察 JSON / 坏结果；hunk 记录每次拿到的
//     fileContext）+ 假模型（择优路径的另一侧）+ 真 artifacts 落盘 + 真 handler。
//   文件 layout：src/big.js 改 7 处（触发勘察）、src/mid.js 改 5 处、src/small.js 改 1 处（都不该触发）。
//
// 每条断言都必须能反向验证（见本分支修复说明）：
//   · hunkCoverage 改恒真            → S5 / S6 / S25 / S26 必须变红
//   · 删掉 renderFileContext 的截断段 → S31 必须变红（它严格匹配「被调用方（少了 3 条）」的计数）
//   · SURVEY_MIN_HUNKS 改 2          → S1 必须变红
//   · 把 STOP_RULE 换回「最多 8 次工具调用」 → S41 / S42 必须变红
//
// 零依赖：只用 node 内置模块 + tests/lib。

'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const H = require('../lib/harness');
const { ROOT, createRunner, makeRepo } = H;
const APP = path.join(ROOT, 'app');

const R = createRunner('说明侧勘察复用（S1~S47）');

function tmpDir(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c54-' + tag + '-')); }

// ---------------- 造数：一个文件改 n 处（改动行间隔 8 行 → n 个独立 hunk） ----------------
function baseLines() {
  const out = [];
  for (let i = 0; i < 70; i++) out.push(`const v${i} = ${i};`);
  return out;
}
function fileWith(n) {
  const f = baseLines();
  for (let k = 0; k < n; k++) {
    const at = 2 + k * 8;                       // 改动行落在第 3 / 11 / 19 / … 行
    f[at] = `const v${at} = ${at} * 2; // changed ${k}`;
  }
  return f.join('\n') + '\n';
}
const BIG_HUNKS = 7, MID_HUNKS = 5, SMALL_HUNKS = 1;
const TOTAL_HUNKS = BIG_HUNKS + MID_HUNKS + SMALL_HUNKS;   // 13

// ---------------- 假 agent ----------------
// 勘察模式：
//   normal（默认）  前 3 处靠 keyFunctions 行号覆盖 + 第 4 处靠 hunkIds 绑定 → 4 覆盖 / 3 未覆盖
//   vague           只给 fileRole + notes（前版 fileContextUsable 会判「成功」的那种）
//   coarse          整文件报成一个大函数（已知的宽边界，见 S27）
//   date            range 里塞日期（会读成 12~2024 的假范围，必须被拒）
//   huge            10 条超长 callers + 380 字 notes，逼出总量兜底与删减标记
//   throw           勘察调用抛错
//   notjson         勘察返回散文（不是 JSON）
function surveyJson(ids, mode) {
  const oneId = ids[3] ? [ids[3]] : [];
  if (mode === 'vague') return { fileRole: '一个工具文件', notes: '注意并发安全' };
  if (mode === 'coarse') {
    return { fileRole: 'f', keyFunctions: [{ name: 'wholeFile', range: '1-70', role: '整文件' }], notes: '' };
  }
  if (mode === 'date') {
    return { fileRole: 'f', keyFunctions: [{ name: 'fnAlpha', range: '2024-12-08', role: 'x' }], notes: '' };
  }
  const out = {
    keyFunctions: [{ name: 'fnAlpha', range: '1-20', role: 'alpha 计算' }],   // 覆盖第 3/11/19 行那三处
    callers: [{ from: 'callerX', to: 'fnBeta', where: 'src/other.js:10', hunkIds: oneId }],
    callees: [],
    recentCommits: [{ sha: 'abc1234', subject: 'feat: 加缓存', relevance: '本次改动的背景' }],
    fileRole: 'alpha 计算工具',
    notes: '注意缓存不失效'
  };
  if (mode === 'huge') {
    out.callers = [];
    for (let i = 0; i < 10; i++) {
      out.callers.push({
        from: 'caller_' + i + '_' + 'x'.repeat(60),
        to: 'fnBeta' + i,
        where: 'src/very/long/path/to/some/module/file' + i + '.js:1234',
        hunkIds: oneId
      });
    }
    out.notes = '坑'.repeat(380);
    out.keyFunctions = [];
    out.fileRole = 'f'.repeat(160);
  }
  return out;
}

function makeAgent(log, state) {
  const idsOf = (p) => {
    const fromHunks = Array.isArray(p.hunks) ? p.hunks.map(x => x && x.id).filter(Boolean) : [];
    if (fromHunks.length) return fromHunks;
    return (String(p.diffText || '').match(/\[HUNK_ID\]\s*([0-9a-f]{8})/g) || [])
      .map(s => s.replace(/\[HUNK_ID\]\s*/, '').trim());
  };
  const note = (id, p) => `### [${id}] ${p.filePath} ${p.header}
**一句话结论**：这处改动让缓存命中。
**改动逻辑**：加了缓存判断。
**为什么这样改**：省重复计算。
**影响面**：调用方 callerX（src/other.js:10）。
**风险点**：缓存不失效。`;
  const a = {
    agentToolEntries: () => [{ id: 'main-agent', kind: 'agent', main: true, label: '本地 agent', cfg: { enabled: true } }],
    agentStatus: () => ({ enabled: true }),
    reviewAgentsInUse: () => [],
    mainRunner: () => ({ id: 'main-agent', label: '本地 agent', cfg: { enabled: true } }),
    resolveAgentTimeoutMs: () => 1000,
    agentExplain: async (p) => a.agentExplainWith(null, p),
    agentExplainWith: async (cfg, p) => {
      if (p.kind === 'survey') {
        log.push({ kind: 'survey', file: p.filePath, hunkCount: (p.hunks || []).length, payload: p });
        if (state.mode === 'throw') throw new Error('勘察链路炸了');
        if (state.mode === 'notjson') return { answer: '我查了一下，但是我不打算给 JSON', agent: 'fake', ms: 1 };
        return { answer: JSON.stringify(surveyJson(idsOf(p), state.mode)), agent: 'fake', ms: 1 };
      }
      const ids = idsOf(p);
      const entry = { kind: 'hunk', file: p.filePath, ids, fc: p.fileContext || null };
      log.push(entry);
      let answer = ids.map(id => note(id, p)).join('\n\n');
      if (state.mode === 'evidence') {
        const group = log.filter(x => x.kind === 'hunk' && !!x.fc === !!entry.fc);
        entry.sample = ['valid', 'empty', 'range'][(group.length - 1) % 3];
        const lines = fs.readFileSync(path.join(p.repoPath, p.filePath), 'utf8').split('\n');
        const quote = p.diffText.match(/^\+(const v.*)$/m)[1];
        const line = entry.sample === 'range' ? lines.length + 20 : lines.indexOf(quote) + 1;
        const evidence = entry.sample === 'empty' ? [] : [{ kind: 'code', path: p.filePath, line, quote }];
        answer += '\n```json\n' + JSON.stringify({ certainty: 'confirmed', source: 'agent', evidence }) + '\n```';
      }
      return { answer, agent: 'fake', ms: 1 };
    }
  };
  return a;
}

function makeLlm() {
  const entries = [{ id: 'main-model', kind: 'model', main: true, name: 'main-model', label: 'main-model', cfg: {} }];
  const chat = async (messages) => {
    const text = (messages || []).map(m => m.content || '').join('\n');
    const ids = (text.match(/\[HUNK_ID\]\s*([0-9a-f]{8})/g) || [])
      .map(s => s.replace(/\[HUNK_ID\]\s*/, '').trim());
    if (!ids.length) return JSON.stringify({ status: 'need_confirm', support: [], counter: [] });
    return ids.map(id => `### [${id}] src/x.js
**一句话结论**：模型侧。
**改动逻辑**：模型侧说明。
**为什么这样改**：兼容。
**影响面**：调用方。
**风险点**：无。`).join('\n\n');
  };
  return {
    modelToolEntries: () => entries,
    llmChat: chat,
    llmChatWith: (_cfg, messages) => chat(messages),
    loadSettings: () => ({}),
    resolveConcurrency: () => ({ model: 1, agent: 1, score: 1 }),
    resolveLLM: () => ({ model: 'fake-model' }),
    reviewModelsInUse: () => [{ id: 'main-model', model: 'fake-model' }]
  };
}

// ---------------- 跑一次说明任务 ----------------
async function runOne(ctx) {
  const { createExplainer } = require(path.join(APP, 'src/engine/explainer.js'));
  const { LocalFsArtifactStore } = require(path.join(APP, 'src/storage/artifactStore.js'));
  const dataDir = tmpDir('data');
  const artifacts = new LocalFsArtifactStore(dataDir);
  const log = [];
  const state = { mode: (ctx && ctx.mode) || 'normal' };
  const ex = createExplainer({
    artifacts,
    llm: makeLlm(),
    agent: makeAgent(log, state),
    kb: { buildBlock: async () => ({ block: '', used: 0 }), docsFor: () => [] },
    queue: { enqueue: () => ({ id: 'x' }), on() { }, off() { } }
  });
  const repo = (ctx && ctx.repo) || REPO.dir;
  const key = artifacts.storeKey(repo, 'main', 'feature');
  const payload = Object.assign({
    repo, base: 'main', target: 'feature', key,
    useKb: false, flowchart: false,
    tools: { explain: ['main-agent'] },
    intent: '把重复计算缓存起来，降低请求耗时'
  }, (ctx && ctx.payload) || {});
  if (ctx && ctx.viaAgent) payload.viaAgent = true;
  const progress = [];
  const job = { id: 'job-c54', payload };
  const c = { report: (t) => progress.push(String(t)), touch() { }, isCanceled: () => false };
  await ex.handler(job, c);
  const store = await artifacts.loadReview(key);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) { /* silent-ok: 临时目录清理失败不影响断言 */ }
  return { store, progress, log };
}

// ---------------- 桥接提示词的取用方式 ----------------
// 以模块身份加载完整桥接源码，不监听端口；追加导出以检验实际提示词。
function loadBridge() {
  const srcFile = path.join(ROOT, 'local-agent', 'server.js');
  const src = fs.readFileSync(srcFile, 'utf8');
  const fakeName = path.join(ROOT, 'local-agent', '__c54_probe__.js');
  const m = new Module(fakeName, null);
  m.filename = fakeName;
  m.paths = Module._nodeModulePaths(path.join(ROOT, 'local-agent'));
  m._compile(src +
    '\nmodule.exports = { buildPrompt, renderFileContext, buildSurveyPrompt };\n', fakeName);
  return { B: m.exports, src };
}

let REPO = null;

(async () => {
  R.begin();
  REPO = makeRepo(
    { 'src/big.js': baseLines().join('\n') + '\n', 'src/mid.js': baseLines().join('\n') + '\n', 'src/small.js': baseLines().join('\n') + '\n' },
    { change: { files: { 'src/big.js': fileWith(BIG_HUNKS), 'src/mid.js': fileWith(MID_HUNKS), 'src/small.js': fileWith(SMALL_HUNKS) } } }
  );

  try {
    // ================= 一、老路径（viaAgent 深读）：门槛 + 逐处覆盖 =================
    {
      const r = await runOne({ viaAgent: true });
      const surveys = r.log.filter(x => x.kind === 'survey');
      const hunkCalls = r.log.filter(x => x.kind === 'hunk');
      const big = hunkCalls.filter(x => /big\.js$/.test(x.file));
      const other = hunkCalls.filter(x => !/big\.js$/.test(x.file));
      const bodies = Object.keys((r.store || {}).hunks || {});

      await R.checkAsync('S1 只有 ≥6 处改动的文件才发勘察（big.js 7 处触发；mid.js 5 处、small.js 1 处一次都不发）',
        surveys.length === 1 && /big\.js$/.test(surveys[0].file),
        JSON.stringify(surveys.map(s => [s.file, s.hunkCount])));
      await R.checkAsync('S2 勘察输入带上了作者填的改动意图（p.explanation 必须用上，不能只看 diff 猜动机）',
        !!surveys[0] && /缓存/.test(String(surveys[0].payload.explanation || '')),
        String(surveys[0] && surveys[0].payload.explanation || '').slice(0, 80));
      await R.checkAsync('S3 勘察输入是结构化 hunks 清单（hunkId + 位置 + 前几行变更），不是被截断的整份 diff',
        !!surveys[0] && Array.isArray(surveys[0].payload.hunks) &&
        surveys[0].payload.hunks.length === BIG_HUNKS && surveys[0].payload.hunkTotal === BIG_HUNKS &&
        surveys[0].payload.hunks.every(x => x.id && x.header && x.sample),
        JSON.stringify(surveys[0] && (surveys[0].payload.hunks || []).slice(0, 1)));
      await R.checkAsync('S4 逐处判定：big.js 7 处里 4 处带线索（3 处行号落进 fnAlpha 1-20，1 处被 hunkIds 绑定）',
        big.filter(x => x.fc).length === 4,
        JSON.stringify(big.map(x => !!x.fc)));
      await R.checkAsync('S5 没覆盖到的 3 处不带线索（不因为同文件别的 hunk 覆盖了，就让它们少探索）',
        big.filter(x => !x.fc).length === 3,
        JSON.stringify(big.map(x => [x.ids, !!x.fc])));
      await R.checkAsync('S6 未触发勘察的文件一处都不带线索（走原行为，一个字段都不多传）',
        other.length === MID_HUNKS + SMALL_HUNKS && other.every(x => !x.fc),
        JSON.stringify(other.map(x => [x.file, !!x.fc])));
      await R.checkAsync('S7 进度如实播报覆盖情况（7 处中 4 处有相关背景，3 处退回独立探索）',
        r.progress.some(l => /7 处中 4 处有相关背景，3 处退回独立探索/.test(l)),
        JSON.stringify(r.progress.filter(l => /勘察/.test(l))));
      await R.checkAsync('S8 输出仍然一处一份、一处不少（7 + 5 + 1 = 13 处）',
        bodies.length === TOTAL_HUNKS, String(bodies.length));
      await R.checkAsync('S9 产物来源仍如实标注为本地 agent（generator 不能被勘察搞丢）',
        bodies.length > 0 && bodies.every(id => (r.store.hunks[id] || {}).via === 'agent'),
        JSON.stringify(bodies.map(id => (r.store.hunks[id] || {}).via)));
    }

    // ================= 二、择优路径（模型 + agent 两个生成器） =================
    {
      const r = await runOne({ payload: { tools: { explain: ['main-model', 'main-agent'] } } });
      const surveys = r.log.filter(x => x.kind === 'survey');
      const big = r.log.filter(x => x.kind === 'hunk' && /big\.js$/.test(x.file));
      await R.checkAsync('S10 择优路径同样只有 big.js 触发勘察（两个生成器共用同一份实现，不写第二份口径）',
        surveys.length === 1 && /big\.js$/.test(surveys[0].file),
        JSON.stringify(surveys.map(s => s.file)));
      await R.checkAsync('S11 择优路径同样逐处判定（big.js 4 处带线索 / 3 处不带）',
        big.filter(x => x.fc).length === 4 && big.filter(x => !x.fc).length === 3,
        JSON.stringify(big.map(x => !!x.fc)));
      await R.checkAsync('S12 择优后 13 处说明都在（勘察不影响择优的产出完整度）',
        Object.keys((r.store || {}).hunks || {}).length === TOTAL_HUNKS,
        String(Object.keys((r.store || {}).hunks || {}).length));
      await R.checkAsync('S13 择优路径进度里也有覆盖播报',
        r.progress.some(l => /处中 4 处有相关背景/.test(l)),
        JSON.stringify(r.progress.filter(l => /勘察/.test(l))));
    }

    // 两种模板各自经过真实解析、证据校验和产物重读；混合模式另外核对两个候选都参与择优。
    for (const mixed of [false, true]) {
      const r = await runOne({ mode: 'evidence', payload: { paths: ['src/big.js'],
        tools: { explain: mixed ? ['main-model', 'main-agent'] : ['main-agent'] } } });
      for (const withContext of [false, true]) {
        for (const sample of ['valid', 'empty', 'range']) {
          const entry = r.log.find(x => x.sample === sample && !!x.fc === withContext);
          const id = entry?.ids[0];
          const note = r.store.hunks[id];
          const label = 'Q2 ' + [mixed ? '择优' : '单 agent', withContext ? '勘察' : '独立探索', sample].join(' / ');
          const violations = note?.evidenceCheck?.violations || [];
          if (mixed) {
            const scores = r.store.meta.explainScores?.[id] || [];
            R.check(label, scores.length === 2 && scores.some(x => x.id === 'main-agent' &&
              x.evGate.pass === (sample === 'valid')) && (sample !== 'valid' || note.via === 'agent' && note.certainty === 'confirmed'));
          } else {
            R.check(label, !!note && note.body.startsWith('**一句话结论**') && !note.body.includes('```') &&
              !note.body.includes('"evidence"') && !violations.some(x => x.code === 'W_NO_EVIDENCE_BLOCK') &&
              (sample === 'valid' ? note.certainty === 'confirmed' && note.evidence.length === 1 && note.evidence[0].line > 0 :
                note.certainty === 'inferred' && !note.evidence.length &&
                violations.some(x => x.code === (sample === 'range' ? 'E_LINE_RANGE' : 'E_CONFIRMED_NO_CODE'))));
          }
        }
      }
    }

    // ================= 三、降级路径 A：勘察调用抛错 =================
    {
      const r = await runOne({ viaAgent: true, mode: 'throw' });
      const hunkCalls = r.log.filter(x => x.kind === 'hunk');
      await R.checkAsync('S14 勘察失败 → 没有任何 hunk 带线索（全部退回原行为）',
        hunkCalls.length > 0 && hunkCalls.every(x => !x.fc),
        JSON.stringify(hunkCalls.map(x => !!x.fc)));
      await R.checkAsync('S15 勘察失败必须播报，且带原因与「改回独立探索」的后果（不许静默）',
        r.progress.some(l => /链路勘察失败/.test(l) && /勘察链路炸了/.test(l) && /改回独立探索/.test(l)),
        JSON.stringify(r.progress.filter(l => /勘察/.test(l))));
      await R.checkAsync('S16 勘察失败时说明一处都不少（13 处）',
        Object.keys((r.store || {}).hunks || {}).length === TOTAL_HUNKS,
        String(Object.keys((r.store || {}).hunks || {}).length));
      await R.checkAsync('S17 勘察失败不等于文件失败（进度里不出现「本地 agent 失败」）',
        !r.progress.some(l => /本地 agent 失败/.test(l)),
        JSON.stringify(r.progress.filter(l => /失败/.test(l))));
    }

    // ================= 四、降级路径 B：勘察返回非 JSON =================
    {
      const r = await runOne({ viaAgent: true, mode: 'notjson' });
      const hunkCalls = r.log.filter(x => x.kind === 'hunk');
      await R.checkAsync('S18 勘察返回散文（非 JSON）也走降级：没有 hunk 带线索',
        hunkCalls.length > 0 && hunkCalls.every(x => !x.fc));
      await R.checkAsync('S19 非 JSON 的失败原因要说清（「勘察结果不是 JSON 对象」）',
        r.progress.some(l => /勘察失败/.test(l) && /不是 JSON/.test(l)),
        JSON.stringify(r.progress.filter(l => /勘察/.test(l))));
      await R.checkAsync('S20 非 JSON 时说明一处都不少（13 处）',
        Object.keys((r.store || {}).hunks || {}).length === TOTAL_HUNKS,
        String(Object.keys((r.store || {}).hunks || {}).length));
    }

    // ================= 五、材料裁减必须显式标记（codex 缺陷 2） =================
    {
      const r = await runOne({ viaAgent: true, mode: 'huge' });
      const withFc = r.log.filter(x => x.kind === 'hunk' && x.fc);
      const fc = withFc[0] ? withFc[0].fc : null;
      await R.checkAsync('S21 极端材料（10 条超长 callers + 380 字 notes）仍收敛到 ≤2000 字',
        withFc.length > 0 && withFc.every(x => JSON.stringify(x.fc).length <= 2000),
        JSON.stringify(withFc.map(x => JSON.stringify(x.fc).length)));
      await R.checkAsync('S22 裁减记录在 truncated / droppedCount 里（不是静默删）',
        !!fc && Array.isArray(fc.truncated) && fc.truncated.length > 0 &&
        !!fc.droppedCount && Object.keys(fc.droppedCount).length > 0,
        JSON.stringify(fc && { truncated: fc.truncated, droppedCount: fc.droppedCount }));
      await R.checkAsync('S23 callers/callees 带 from/to/where/hunkIds 结构（能表达「谁调用了哪个被改函数」）',
        !!fc && (fc.callers.concat(fc.callees)).every(x =>
          'from' in x && 'to' in x && 'where' in x && Array.isArray(x.hunkIds)),
        JSON.stringify(fc && fc.callers.slice(0, 2)));
    }

    // ================= 六、误判方向：必须 fail-closed =================
    {
      const r1 = await runOne({ viaAgent: true, mode: 'vague' });
      const big1 = r1.log.filter(x => x.kind === 'hunk' && /big\.js$/.test(x.file));
      await R.checkAsync('S24 只给了 fileRole/notes 的勘察 → 0 处覆盖，全部退回独立探索（前版会判「勘察成功」）',
        big1.length === BIG_HUNKS && big1.every(x => !x.fc),
        JSON.stringify(big1.map(x => !!x.fc)));
      await R.checkAsync('S25 0 处覆盖时如实播报，并说明成果不参与生成 + 原因',
        r1.progress.some(l => /7 处中 0 处有相关背景/.test(l) && /不参与生成/.test(l)),
        JSON.stringify(r1.progress.filter(l => /勘察/.test(l))));

      const r2 = await runOne({ viaAgent: true, mode: 'date' });
      const big2 = r2.log.filter(x => x.kind === 'hunk' && /big\.js$/.test(x.file));
      await R.checkAsync('S26 荒谬 range（2024-12-08）不被当成 12~2024 的假范围（会静默降质的真 bug）',
        big2.length === BIG_HUNKS && big2.every(x => !x.fc),
        JSON.stringify(big2.map(x => !!x.fc)));

      const r3 = await runOne({ viaAgent: true, mode: 'coarse' });
      const big3 = r3.log.filter(x => x.kind === 'hunk' && /big\.js$/.test(x.file));
      await R.checkAsync('S27 已知宽边界：整文件报成一个大函数（1-70）时全处算覆盖 —— 记录在案，靠提示词抽查核实兜',
        big3.length === BIG_HUNKS && big3.every(x => x.fc),
        JSON.stringify(big3.map(x => !!x.fc)));
    }

    // ================= 七、桥接提示词口径 =================
    {
      const { B, src } = loadBridge();
      for (const kind of ['verify', 'flowchart', 'journey']) {
        const prompt = B.buildPrompt({ kind, question: '只输出 JSON 对象', repoPath: '/work', filePath: 'src/a.js',
          header: '@@ -1 +1 @@', diffText: '+return value' });
        R.check(kind + ' 的桥接指令保留改动和结构化输出契约', prompt.includes('只输出 JSON 对象') &&
          prompt.includes('@@ -1 +1 @@') && prompt.includes('+return value') && !prompt.includes('2-5 句'));
      }
      await R.checkAsync('S28 桥接可被测试进程取到（buildPrompt 与勘察提示词可调）',
        typeof B.buildPrompt === 'function' && typeof B.renderFileContext === 'function' &&
        typeof B.buildSurveyPrompt === 'function');

      const fc = {
        fileRole: 'alpha 工具',
        keyFunctions: [{ name: 'fnAlpha', range: '1-20', role: '算 alpha' }],
        callers: [{ from: 'callerX', to: 'fnAlpha', where: 'src/o.js:10', hunkIds: ['aaaaaaaa'] }],
        callees: [{ from: 'fnAlpha', to: 'Math.abs', where: 'src/b.js:3', hunkIds: [] }],
        recentCommits: [{ sha: 'abc1234', subject: '加缓存', relevance: '背景' }],
        notes: '缓存不失效',
        truncated: ['callees', 'notes'],
        droppedCount: { callees: 3 }
      };
      const block = B.renderFileContext(fc);
      await R.checkAsync('S29 线索块标题写明「可能有误，须自行核实」（语义是线索不是事实）',
        /该文件的检索线索（平台预先勘察，可能有误，须自行核实）/.test(block), block.slice(0, 120));
      await R.checkAsync('S30 不再出现「可直接采信 / 不必重复查证」这类放行话',
        !/可直接采信/.test(block) && !/不必重复查证/.test(block));
      await R.checkAsync('S31 渲染出关系方向与 hunkId（from → to @ 文件:行 [hunkId]）',
        /callerX → fnAlpha @ src\/o\.js:10 \[aaaaaaaa\]/.test(block), block);
      await R.checkAsync('S32 渲染出裁减标记与条数（被调用方少了 3 条 / 注意事项被缩短）',
        /已被截断/.test(block) && /被调用方（少了 3 条）/.test(block) && /注意事项（内容被缩短）/.test(block),
        block.split('\n').slice(-2).join(' | '));

      const withFc = B.buildPrompt({
        kind: 'hunk', repoPath: '/r', filePath: 'a.js', header: '@@ -1,2 +1,2 @@',
        diffText: '[HUNK_ID] aaaaaaaa', multi: true, fileContext: fc
      });
      await R.checkAsync('S33 带线索时改用「抽查核实」那套（不再要求「至少做三件事」）',
        /抽查核实/.test(withFc) && !/至少做三件事/.test(withFc));
      await R.checkAsync('S34 带线索时明确「继续自己查（次数不限）」（不许把查证也划掉）',
        /不限次数/.test(withFc));
      await R.checkAsync('S35 带线索时不再说「包含多处变更，先把该文件看明白」（否则等于让勘察白跑）',
        !/包含多处变更/.test(withFc) && /不必把整个文件重新勘一遍/.test(withFc),
        withFc.split('工作方式')[1]);

      const noFc = B.buildPrompt({
        kind: 'hunk', repoPath: '/r', filePath: 'a.js', header: '@@ -1,2 +1,2 @@',
        diffText: '[HUNK_ID] aaaaaaaa', multi: true
      });
      await R.checkAsync('S36 不带线索时仍是原来的「至少做三件事」提示词（三条取证方向一条不少）',
        /至少做三件事/.test(noFc) && /打开该文件/.test(noFc) && /用 rg 搜/.test(noFc) && /git log -5/.test(noFc) &&
        !/检索线索/.test(noFc));
      await R.checkAsync('S37 不带线索时也不出现任何轮次/时长限制（「最多 8 次工具调用 / 60 秒内」已删）',
        !/次工具调用/.test(noFc) && !/60 秒内/.test(noFc) && !/\d+\s*次工具/.test(noFc),
        noFc.split('工作方式')[1]);
      await R.checkAsync('S38 收束语改成证据导向（判断标准是每条结论都有证据，不是用了多少次工具）',
        /每一条结论都有证据/.test(noFc) && /不再查|别再查/.test(noFc));
      for (const prompt of [withFc, noFc]) {
        const headings = [...prompt.matchAll(/^\*\*(.+?)\*\*：/gm)].map(m => m[1]);
        R.check('Q2 新说明的标题、五段与唯一证据块', prompt.includes('### [aaaaaaaa] a.js @@ -1,2 +1,2 @@') &&
          headings.join('/') === '一句话结论/改动逻辑/为什么这样改/影响面/风险点' &&
          (prompt.match(/```json/g) || []).length === 1 &&
          JSON.parse(prompt.match(/```json\n([^\n]+)\n```/)[1]).evidence[0].kind === 'code' &&
          prompt.includes('evidence 写 []') && !prompt.includes('不要代码块围栏'));
      }
      const selPrompt = B.buildPrompt({
        kind: 'selection', repoPath: '/r', filePath: 'a.js', header: '@@ -1,2 +1,2 @@',
        diffText: 'x', selectionText: 'y'
      });
      await R.checkAsync('S39 选区（selection）分支同样没有轮次/时长限制，且收束语一致',
        !/次工具调用/.test(selPrompt) && !/60 秒内/.test(selPrompt) && /每一条结论都有证据/.test(selPrompt),
        selPrompt.split('工作方式')[1]);
      await R.checkAsync('S40 整个桥接源码里不再有轮次/时长限制语（除本处保留的说明性注释）',
        !/最多\s*\d+\s*次工具调用/.test(src) && !/总时长控制在\s*\d+\s*秒内/.test(src),
        (src.match(/.*(?:次工具调用|秒内).*/g) || []).slice(0, 4).join(' | '));

      const sp = B.buildSurveyPrompt({
        repoPath: '/r', mrTitle: 'main → feat', filePath: 'big.js',
        explanation: '作者意图：把重复计算缓存起来',
        hunkTotal: 20,
        hunks: [
          { id: 'aaaaaaaa', header: '@@ -1,7 +1,7 @@', range: '新增侧第 3~9 行', sample: '+x = 1' },
          { id: 'bbbbbbbb', header: '@@ -11,7 +11,7 @@', range: '新增侧第 11~17 行', sample: '+y = 2' },
          { id: 'cccccccc', header: '@@ -19,7 +19,7 @@', range: '新增侧第 19~25 行', sample: '+z = 3' }
        ]
      });
      await R.checkAsync('S41 勘察提示词用了作者意图，且输不了全部时诚实交代（共 20 处 / 只给前 3 处 / 其余 17 处没有给你）',
        /作者意图：把重复计算缓存起来/.test(sp) && /共 20 处，只给你前面 3 处/.test(sp) &&
        /其余 17 处没有给你/.test(sp) && !/全部改动/.test(sp),
        sp.split('\n').slice(0, 10).join(' | '));
      await R.checkAsync('S42 勘察输出 schema 带 from/to/hunkIds，且明写「不设工具调用次数上限、不设时长上限」',
        /"from": "调用方符号名"/.test(sp) && /"hunkIds": \["abc12345"\]/.test(sp) &&
        /不设工具调用次数上限/.test(sp));

      const spAll = B.buildSurveyPrompt({
        repoPath: '/r', filePath: 'big.js', hunkTotal: 2,
        hunks: [{ id: 'aaaaaaaa', header: '@@ -1,2 +1,2 @@' }, { id: 'bbbbbbbb', header: '@@ -5,2 +5,2 @@' }]
      });
      await R.checkAsync('S43 全部塞得下时明确说「全部 N 处都在这里」（不许把「前 N 处」说成全部，反过来也不许含糊）',
        /全部 2 处都在这里/.test(spAll));

      const spOld = B.buildSurveyPrompt({ repoPath: '/r', filePath: 'big.js', diffText: 'x'.repeat(30000) });
      await R.checkAsync('S44 老调用方（无结构化清单）截断时必须明说截断与原文长度',
        /已截断/.test(spOld) && /后面的改动没有给你/.test(spOld) && /30000 字/.test(spOld));
    }

    // ================= 八、进度播报不许出现 [object Object]（v2.33.3 用户可见 bug） =================
    // 真实现场（用户截图）：进度区出现「组合「[object Object]」展开为 2 个生成器（main-model、main-agent）」。
    // 根因：payload.preset 在「组合」路径下是对象 {id, name, scope}，老代码 `${payload.preset}` 直接插值。
    // 这段是**给用户看的进度**，必须永远可读：名字取不到就兜「所选组合」，绝不吐对象/JSON。
    // 这条断言的作用是防止后人把取名逻辑改回直接插值（一改就红）。
    {
      const { presetLabelOf } = require(path.join(APP, 'src/engine/explainer.js'));
      const comboLine = (r) => r.progress.find(l => /展开为 \d+ 个生成器/.test(l)) || '';
      const mk = (preset) => ({ payload: { preset, tools: { explain: ['main-model', 'main-agent'] } } });

      const r1 = await runOne(mk({ id: 'p1', name: '默认组合', scope: 'team' }));
      await R.checkAsync('S45 组合对象带 name → 播报用 name（不含 [object Object]）',
        /组合「默认组合」展开为 2 个生成器/.test(comboLine(r1)) && !/\[object Object\]/.test(comboLine(r1)),
        comboLine(r1));

      const r2 = await runOne(mk('p1'));
      await R.checkAsync('S46 组合是字符串 → 播报用它本身',
        /组合「p1」展开为 2 个生成器/.test(comboLine(r2)) && !/\[object Object\]/.test(comboLine(r2)),
        comboLine(r2));

      const r3 = await runOne(mk({ id: 'p1' }));
      await R.checkAsync('S47 组合对象没有 name → 退到 id；连 id 都没有才兜「所选组合」（永不吐对象/JSON）',
        /组合「p1」展开为 2 个生成器/.test(comboLine(r3)) && !/\[object Object\]/.test(comboLine(r3)) &&
        presetLabelOf({}) === '' && presetLabelOf({ scope: 'team' }) === '' &&
        presetLabelOf(true) === '',
        comboLine(r3) + ' | label({})=' + JSON.stringify(presetLabelOf({})) +
        ' label(true)=' + JSON.stringify(presetLabelOf(true)));
    }
  } catch (e) {
    await R.checkAsync('用例未抛异常', false, (e && e.stack) || String(e));
  } finally {
    try { REPO.rm(); } catch (e) { /* silent-ok: 临时仓库清理失败不影响断言结果 */ }
  }

  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
