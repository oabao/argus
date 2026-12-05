// test/task_state_test.js —— 任务状态管理规范（docs/任务状态管理规范.md）的用例
//
// 依据：规范 v1（2026-12-06）。本用例把规范的**每一个场景**（4.1 A1–A8 / 4.2 B1–B12 /
// 4.3 C1–C5）钉成一个断言，并额外钉住三件最容易退化的东西：
//   ① 3.4 结论文案表逐条照抄（「已完成」不许出现在未完成的状态上 —— 铁律 13）；
//   ② 3.3 八个充分条件逐个可失效（少一条就不许判完成 —— 铁律 11）；
//   ③ 5.1/5.2 来源标识与写入隔离（旧 run 的迟到写入必须被丢弃 —— 铁律 9、10）。
//
// 为什么这么写（不测中间变量）：
//   这些缺陷全部只在「推新提交」这条时序上暴露（抢占、来源不明、过滤后为空），
//   而它们最终都表现为同一个可见结果：MR 评论写了「已完成」但其实没评当前版本。
//   所以断言一律落在「状态是什么 / 评论那句结论是什么」，不落在外部分支里。
//
// 运行：node test/task_state_test.js
'use strict';
const assert = require('assert');
const ts = require('../src/core/taskstate');
const { parseUnifiedDiff, decorateHunks, staleInfo } = require('../src/core/diffparse');
const { filterFiles } = require('../src/core/pathfilter');
const { mergeSave } = require('../src/engine/explainer');
const { InProcessQueue } = require('../src/queue/inqueue');

let pass = 0, fail = 0;
async function ok(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + (e && e.message ? e.message : e)); }
}
function eq(a, b, msg) {
  assert.deepStrictEqual(a, b, (msg || '') + ' 实际=' + JSON.stringify(a) + ' 期望=' + JSON.stringify(b));
}
function has(text, sub, msg) {
  assert.ok(String(text).includes(sub), (msg || '') + ' 实际文案=' + String(text).slice(0, 160));
}
function hasNot(text, sub, msg) {
  assert.ok(!String(text).includes(sub), (msg || '') + ' 不该出现「' + sub + '」 实际=' + String(text).slice(0, 160));
}

// ---------------------------------------------------------------------------
// 夹具：diff / 产物 / 事实
// ---------------------------------------------------------------------------
const DIFF_A = [
  'diff --git a/src/a.js b/src/a.js',
  '--- a/src/a.js',
  '+++ b/src/a.js',
  '@@ -1,2 +1,2 @@',
  '-const x = 1;',
  '+const x = 2;',
  ' keep();',
  'diff --git a/src/b.js b/src/b.js',
  '--- a/src/b.js',
  '+++ b/src/b.js',
  '@@ -10,2 +10,2 @@',
  '-const p = 1;',
  '+const p = 2;',
  ' keep2();',
  ''
].join('\n');

// 只改文档（用于 B5/B6：过滤后为空）
const DIFF_DOCS = [
  'diff --git a/docs/guide.md b/docs/guide.md',
  '--- a/docs/guide.md',
  '+++ b/docs/guide.md',
  '@@ -1,1 +1,2 @@',
  ' # 指南',
  '+补充一句说明。',
  ''
].join('\n');

function filesOf(diffText) {
  return decorateHunks(parseUnifiedDiff(diffText));
}
function idsOf(files) {
  return files.reduce((acc, f) => acc.concat(f.hunks.map(h => h.id)), []);
}
const FILES = filesOf(DIFF_A);
const IDS = idsOf(FILES);
const HEAD_OLD = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const HEAD_NEW = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const HEAD_NEW2 = 'cccccccccccccccccccccccccccccccccccccccc';

/** 造一份「当前版本已全部生成」的产物：说明与检查都带 sourceHeadSha */
function storeAllDone(head, ids) {
  const store = {
    repo: 'gitlab-mr:7!3', base: 'main', target: 'feature',
    hunks: {}, contexts: {}, threads: {}, findings: {},
    findingStates: {}, md: '', meta: { headSha: head, findingsHeadSha: head }
  };
  for (const id of ids) {
    store.hunks[id] = { file: 'f.js', body: '说明正文', via: 'model', sourceHeadSha: head };
    store.findings[id] = [{ title: '已有发现', severity: 'minor', sourceHeadSha: head }];
    store.findingStates[id] = 'fresh';
  }
  return store;
}

/** 判定的常规入参（用例只覆盖自己要改的那一格） */
function judgeArgs(over) {
  const o = over || {};
  const store = o.store || storeAllDone(HEAD_NEW, IDS);
  const keptIds = o.keptIds || IDS;
  const expFacts = ts.sideFacts({
    kind: 'explain', hunkIds: keptIds, store, currentHeadSha: o.head || HEAD_NEW,
    rebuildIds: o.rebuildExplain || [], migratable: o.migratable || []
  });
  const insFacts = ts.sideFacts({
    kind: 'check', hunkIds: keptIds, store, currentHeadSha: o.head || HEAD_NEW,
    rebuildIds: o.rebuildCheck || [], migratable: o.migratable || []
  });
  return {
    targetHeadSha: o.head || HEAD_NEW,
    scopeEvaluated: true,
    rawHunkCount: o.rawHunkCount === undefined ? IDS.length : o.rawHunkCount,
    keptHunkIds: keptIds,
    skippedCount: o.skippedCount || 0,
    explanation: { facts: expFacts, taskStates: o.expTasks || [], blockedReason: o.expBlocked || '' },
    inspection: { facts: insFacts, taskStates: o.insTasks || [], blockedReason: o.insBlocked || '' },
    activeStates: o.activeStates || [],
    failedCount: o.failedCount || 0,
    targetAdvanced: !!o.targetAdvanced,
    commentOk: o.commentOk !== false,
    publicationRetryRecorded: !!o.publicationRetryRecorded,
    publicationFailed: !!o.publicationFailed
  };
}

(async () => {
  console.log('\n== 任务状态管理规范：状态词表与结论文案（3.1 / 3.4） ==');

  await ok('S1 11 个状态齐全，且每个都有含义文案（3.1）', async () => {
    eq(ts.ALL_STATES.length, 11);
    for (const s of ts.ALL_STATES) assert.ok(ts.STATE_TEXT[s], '缺含义文案：' + s);
  });

  await ok('S2 结论文案严格照抄 3.4 表（逐条）', async () => {
    eq(ts.conclusionText(ts.STATE.RUNNING), '正在评审（当前版本）');
    eq(ts.conclusionText(ts.STATE.PREEMPTING), '检测到新提交，正在切换到最新版本');
    eq(ts.conclusionText(ts.STATE.COMPLETED), '已完成');
    eq(ts.conclusionText(ts.STATE.COMPLETED_WITH_SKIPS, { skippedCount: 3 }), '已完成（另有 3 个文件按规则未处理）');
    eq(ts.conclusionText(ts.STATE.COMPLETED_NO_CHANGES), '本次没有可评审的代码改动');
    eq(ts.conclusionText(ts.STATE.PARTIALLY_FAILED, { failedCount: 2 }), '部分完成，2 处失败');
    eq(ts.conclusionText(ts.STATE.CANCELED), '已取消，当前版本未完成');
    eq(ts.conclusionText(ts.STATE.ABANDONED), '上一轮未能正常退出，已由新一轮取代');
    eq(ts.conclusionText(ts.STATE.BLOCKED, { reason: '令牌无效' }), '无法完成：令牌无效');
  });

  await ok('S3 不确定时不写「已完成」（铁律 13）：非完成族状态一律不含这三个字', async () => {
    for (const s of ts.ALL_STATES) {
      const text = ts.conclusionText(s, { reason: 'x', failedCount: 1, skippedCount: 1 });
      if (s === ts.STATE.COMPLETED) { has(text, '已完成'); continue; }
      if (s === ts.STATE.COMPLETED_WITH_SKIPS || s === ts.STATE.COMPLETED_NO_CHANGES) continue;
      hasNot(text, '已完成', '状态 ' + s + ' 的结论不该写已完成');
    }
    eq(ts.isCompletedState(ts.STATE.COMPLETED), true);
    eq(ts.isCompletedState(ts.STATE.RUNNING), false);
    eq(ts.isCompletedState(ts.STATE.CANCELED), false);
    eq(ts.isCompletedState(ts.STATE.ABANDONED), false);
  });

  await ok('S4 说明/检查/合并三者分离（3.2）：一侧 blocked → 整体 blocked；一侧完成一侧在跑 → running', async () => {
    eq(ts.mergeOverall(ts.STATE.COMPLETED, ts.STATE.BLOCKED), ts.STATE.BLOCKED);
    eq(ts.mergeOverall(ts.STATE.RUNNING, ts.STATE.COMPLETED), ts.STATE.RUNNING);
    eq(ts.mergeOverall(ts.STATE.COMPLETED, ts.STATE.PREEMPTING), ts.STATE.PREEMPTING);
    eq(ts.mergeOverall(ts.STATE.COMPLETED, ts.STATE.PARTIALLY_FAILED), ts.STATE.PARTIALLY_FAILED);
    eq(ts.mergeOverall(ts.STATE.COMPLETED, ts.STATE.COMPLETED), ts.STATE.COMPLETED);
    eq(ts.mergeOverall(ts.STATE.COMPLETED, ts.STATE.COMPLETED_WITH_SKIPS), ts.STATE.COMPLETED_WITH_SKIPS);
    // 一侧取消、另一侧完成 → 不能报「已完成」（铁律 13）
    eq(ts.mergeOverall(ts.STATE.CANCELED, ts.STATE.COMPLETED), ts.STATE.CANCELED);
    eq(ts.mergeOverall(ts.STATE.ABANDONED, ts.STATE.COMPLETED), ts.STATE.ABANDONED);
  });

  await ok('S5 队列状态 → 状态机状态（abandoned 不能被映射成已完成）', async () => {
    eq(ts.stateFromTask({ status: 'pending' }), ts.STATE.QUEUED);
    eq(ts.stateFromTask({ status: 'running' }), ts.STATE.RUNNING);
    eq(ts.stateFromTask({ status: 'running', canceled: true }), ts.STATE.CANCELED);
    eq(ts.stateFromTask({ status: 'done' }), ts.STATE.COMPLETED);
    eq(ts.stateFromTask({ status: 'failed' }), ts.STATE.PARTIALLY_FAILED);
    eq(ts.stateFromTask({ status: 'abandoned', abandoned: true }), ts.STATE.ABANDONED);
    eq(ts.stateFromTask({ status: 'done', abandoned: true }), ts.STATE.ABANDONED);
  });

  // =========================================================================
  console.log('\n== 4.1 触发时机 A1–A8 ==');

  await ok('A1 新建 MR：没有在跑的任务 → 直接建任务，全量处理（queued → running）', async () => {
    const d = ts.preemptDecision({ activeJobs: [], type: 'generate', targetHeadSha: HEAD_NEW });
    eq(d.action, 'start');
    const facts = ts.sideFacts({ kind: 'explain', hunkIds: IDS, store: null, currentHeadSha: HEAD_NEW });
    eq(facts.missing.length, IDS.length, '全新产物 → 每一处都要生成');
    const v = ts.judge(judgeArgs({ store: null, expTasks: [ts.STATE.QUEUED], insTasks: [ts.STATE.QUEUED], activeStates: [ts.STATE.QUEUED] }));
    eq(v.state, ts.STATE.QUEUED);
    eq(ts.conclusionText(v.state), '正在评审（当前版本）');
  });

  await ok('A2 重新打开 MR：按第二章归类，只补「需重建」的那几处', async () => {
    const facts = ts.sideFacts({ kind: 'explain', hunkIds: IDS, store: storeAllDone(HEAD_NEW, IDS), currentHeadSha: HEAD_NEW, rebuildIds: [IDS[0]] });
    eq(facts.covered, [IDS[1]], '未被影响的照常覆盖');
    eq(facts.missing, [IDS[0]], '被要求重建的即使有产物也算缺失');
  });

  await ok('A3 更新且上一轮在跑：**停止**旧任务，以最新 diff 建新任务（不许跳过）', async () => {
    const d = ts.preemptDecision({
      activeJobs: [{ id: 'j-old', type: 'generate', status: 'running', headSha: HEAD_OLD }],
      type: 'generate', targetHeadSha: HEAD_NEW
    });
    eq(d.action, 'preempt', '规范 1.1：必须抢占，不是跳过');
    eq(d.stop.map(x => x.id), ['j-old']);
    has(d.why, '停止旧任务');
    // 另一类型跑的是旧 diff → 也要停（它的成果对新版本无效）
    const d2 = ts.preemptDecision({
      activeJobs: [{ id: 'j-chk', type: 'findings', status: 'running', headSha: HEAD_OLD }],
      type: 'generate', targetHeadSha: HEAD_NEW
    });
    eq(d2.action, 'preempt');
    eq(d2.stop.map(x => x.id), ['j-chk']);
  });

  await ok('A4 更新且上一轮已完成：只处理需重建部分（不整份重跑）', async () => {
    const facts = ts.sideFacts({ kind: 'explain', hunkIds: IDS, store: storeAllDone(HEAD_NEW, [IDS[0]]), currentHeadSha: HEAD_NEW });
    eq(facts.missing, [IDS[1]], '只有没产物的那处要生成');
    const v = ts.judge(judgeArgs({ store: storeAllDone(HEAD_NEW, [IDS[0]]), expTasks: [ts.STATE.QUEUED], insTasks: [ts.STATE.QUEUED], activeStates: [ts.STATE.QUEUED] }));
    eq(v.state, ts.STATE.QUEUED);
  });

  await ok('A5 已跑完 + 人工触发 + 又更新：人工那次被更新事件抢占（preempting → running）', async () => {
    const d = ts.preemptDecision({
      activeJobs: [{ id: 'j-manual', type: 'generate', status: 'running', headSha: HEAD_OLD }],
      type: 'generate', targetHeadSha: HEAD_NEW
    });
    eq(d.action, 'preempt');
    const v = ts.judge(judgeArgs({ activeStates: [ts.STATE.PREEMPTING] }));
    eq(v.state, ts.STATE.PREEMPTING);
    eq(ts.conclusionText(v.state), '检测到新提交，正在切换到最新版本');
  });

  await ok('A6 只改描述/标签：diff 指纹不变 → 不建任务，状态保持（不谎报已完成）', async () => {
    const store = storeAllDone(HEAD_NEW, IDS);
    store.meta.diffIds = IDS.slice();
    const stale = staleInfo(store, FILES);
    eq(stale.missingCount, 0, '指纹不变 → 没有要补的改动');
    const v = ts.judge(judgeArgs({ store }));
    eq(v.state, ts.STATE.COMPLETED, '产物都适用于当前版本 → 可以保持已完成');
    // 但产物来源不明时必须落回 queued，而不是借「指纹不变」写完成
    const legacy = storeAllDone(HEAD_NEW, IDS);
    for (const id of IDS) delete legacy.hunks[id].sourceHeadSha;
    delete legacy.meta.headSha;
    const v2 = ts.judge(judgeArgs({ store: legacy }));
    eq(v2.state, ts.STATE.QUEUED, '来源不明 → 不许写已完成（5.1）');
  });

  await ok('A7 连续推送 T1/T2/T3：只保留最新为目标版本，中间版本不单独执行', async () => {
    let target = null;
    // T1 到达 → 成为目标并开始
    let r = ts.resolveTarget(target, { headSha: HEAD_OLD, seq: 1 });
    target = r.target;
    eq(r.advanced, true);
    // T2 到达（T1 在跑）→ 目标推进到 T2，T1 被停
    r = ts.resolveTarget(target, { headSha: HEAD_NEW, seq: 2 });
    target = r.target;
    eq(r.advanced, true);
    eq(target.headSha, HEAD_NEW);
    const d2 = ts.preemptDecision({
      activeJobs: [{ id: 't1', type: 'generate', status: 'running', headSha: HEAD_OLD }],
      type: 'generate', targetHeadSha: target.headSha
    });
    eq(d2.action, 'preempt');
    // T3 到达（T2 在跑）→ 目标推进到 T3，T2 被停；T2 从未被排成「待执行」
    r = ts.resolveTarget(target, { headSha: HEAD_NEW2, seq: 3 });
    target = r.target;
    eq(target.headSha, HEAD_NEW2);
    const d3 = ts.preemptDecision({
      activeJobs: [{ id: 't2', type: 'generate', status: 'running', headSha: HEAD_NEW }],
      type: 'generate', targetHeadSha: target.headSha
    });
    eq(d3.action, 'preempt');
    eq(d3.stop.map(x => x.id), ['t2']);
    // 乱序到达的旧事件不得让目标版本回退（5.5）
    const back = ts.resolveTarget(target, { headSha: HEAD_OLD, seq: 1 });
    eq(back.ignored, true);
    eq(back.target.headSha, HEAD_NEW2);
  });

  await ok('A8 人工与 webhook 同时到达：原子 claim，只建一个任务（不双跑）', async () => {
    // 同一目标版本、同类型已在跑 → 第二个到达者只推进目标版本，不重复建
    const d = ts.preemptDecision({
      activeJobs: [{ id: 'j1', type: 'generate', status: 'running', headSha: HEAD_NEW }],
      type: 'generate', targetHeadSha: HEAD_NEW
    });
    eq(d.action, 'join');
    eq(d.stop.length, 0);
    has(d.why, '不重复建');
    // 另一类型（同版本）该建还得建，且**不许**停掉它（说明与检查互不阻塞，规范 3.2）。
    // 这条是实测事故的回归断言：抢占判定若按「停掉所有在跑的」一刀切，webhook 同一请求里
    // 先建的说明任务会被随后的检查抢占判定取消并标 abandoned，于是只有检查在跑、说明永远不完成。
    const d2 = ts.preemptDecision({
      activeJobs: [{ id: 'j1', type: 'generate', status: 'running', headSha: HEAD_NEW }],
      type: 'findings', targetHeadSha: HEAD_NEW
    });
    eq(d2.action, 'start', '同版本的另一类型：直接建，不抢占');
    eq(d2.stop.length, 0, '不许停掉同版本的另一类任务');
    // 但另一类型跑的是旧版本 → 必须停（成果对新 diff 无效）
    const d3 = ts.preemptDecision({
      activeJobs: [{ id: 'j1', type: 'generate', status: 'running', headSha: HEAD_OLD }],
      type: 'findings', targetHeadSha: HEAD_NEW
    });
    eq(d3.action, 'preempt');
    eq(d3.stop.map(x => x.id), ['j1']);
  });

  // =========================================================================
  console.log('\n== 4.2 改动落点 B1–B12 ==');

  await ok('B1 全新文件：说明与检查全部生成', async () => {
    const facts = ts.sideFacts({ kind: 'explain', hunkIds: IDS, store: null, currentHeadSha: HEAD_NEW });
    eq(facts.missing.length, IDS.length);
    const f2 = ts.sideFacts({ kind: 'check', hunkIds: IDS, store: null, currentHeadSha: HEAD_NEW });
    eq(f2.missing.length, IDS.length);
  });

  await ok('B2 已有 hunk 内容变化：重建该 hunk（两侧一致）', async () => {
    const store = storeAllDone(HEAD_NEW, IDS);
    const e = ts.sideFacts({ kind: 'explain', hunkIds: IDS, store, currentHeadSha: HEAD_NEW, rebuildIds: [IDS[0]] });
    const c = ts.sideFacts({ kind: 'check', hunkIds: IDS, store, currentHeadSha: HEAD_NEW, rebuildIds: [IDS[0]] });
    eq(e.missing, [IDS[0]]);
    eq(c.missing, [IDS[0]]);
    eq(e.rebuilt, [IDS[0]], '要能说清「这处是被要求重建的」');
  });

  await ok('B3 内容未变、仅行号移动且依赖未被影响：迁移，来源可证（不重建）', async () => {
    // 老产物锚在「行号不同」的 id 上；迁移后按 fingerprint 认领
    const movedDiff = [
      'diff --git a/src/a.js b/src/a.js',
      '--- a/src/a.js',
      '+++ b/src/a.js',
      '@@ -5,2 +5,2 @@',
      '-const x = 1;',
      '+const x = 2;',
      ' keep();',
      ''
    ].join('\n');
    const movedFiles = filesOf(movedDiff);
    const movedIds = idsOf(movedFiles);
    const store = storeAllDone(HEAD_NEW, IDS.slice(0, 1));
    // 迁移靠产物 contexts 里的 diffText 做位置无关匹配 —— 夹具必须把老正文放进去
    store.contexts[IDS[0]] = { file: 'src/a.js', header: '', diffText: '-const x = 1;\n+const x = 2;\n keep();' };
    const { relocateOrphans } = require('../src/core/diffparse');
    const reloc = relocateOrphans(store, movedFiles);
    eq(reloc.moved.length, 1, '内容一致 → 应当认领为搬家');
    const facts = ts.sideFacts({
      kind: 'explain', hunkIds: movedIds, store, currentHeadSha: HEAD_NEW,
      migratable: reloc.moved.map(m => m.to)
    });
    eq(facts.missing.length, 0, '迁移过来的算已覆盖');
    eq(facts.sourceUnknown.length, 0, '内容指纹可迁移 → 来源可证（不判来源不明）');
  });

  await ok('B4 改动被删除：不再计入待处理（产物随之移除）', async () => {
    const store = storeAllDone(HEAD_NEW, IDS);
    const keptIds = [IDS[0]];       // IDS[1] 那处改动已被删掉
    const facts = ts.sideFacts({ kind: 'explain', hunkIds: keptIds, store, currentHeadSha: HEAD_NEW });
    eq(facts.total, 1);
    eq(facts.missing.length, 0);
    const stale = staleInfo(store, FILES.filter(f => f.path === 'src/a.js'));
    eq(stale.orphan.length, 1, '被删掉的那处应进 orphan（调用方据此移除产物）');
  });

  await ok('B5 全部在跳过目录：不建任务，写「无需评审」（不是「未能完成」）', async () => {
    const raw = filesOf(DIFF_A);
    const kept = [];
    const fr = filterFiles(raw, { skipDirs: ['src'] });
    const v = ts.scopeVerdict({ rawFiles: raw, keptFiles: fr.files, skipped: fr.skipped, skipDirs: ['src'], skipNonCode: false });
    eq(v.kind, 'all_skipped');
    eq(v.state, ts.STATE.COMPLETED_WITH_SKIPS);
    has(v.conclusion, '全部位于跳过范围');
    has(v.conclusion, '无需评审');
    hasNot(v.conclusion, '未能完成');
    has(v.conclusion, 'src');
  });

  await ok('B6 全部在跳过的文档类：不建任务，结论同为「无需评审」', async () => {
    const raw = filesOf(DIFF_DOCS);
    const fr = filterFiles(raw, { skipNonCode: true });
    const v = ts.scopeVerdict({ rawFiles: raw, keptFiles: fr.files, skipped: fr.skipped, skipNonCode: true });
    eq(v.kind, 'all_skipped');
    eq(v.state, ts.STATE.COMPLETED_WITH_SKIPS);
    has(v.conclusion, '无需评审');
    has(v.conclusion, '跳过文档类文件', '规则要写清楚（用户才知道为什么没评）');
  });

  await ok('B7 部分跳过：只处理保留部分，评论如实列出「另有 N 个未处理」', async () => {
    const raw = filesOf(DIFF_A);
    const fr = filterFiles(raw, { skipDirs: ['src/b.js'] });
    const v = ts.scopeVerdict({ rawFiles: raw, keptFiles: fr.files, skipped: fr.skipped, skipDirs: ['src/b.js'] });
    eq(v.kind, 'kept');
    eq(v.skippedCount, 1);
    const note = ts.skippedNote(fr.skipped, { skipDirs: ['src/b.js'] });
    has(note, '另有 1 个文件');
    has(note, '未处理');
  });

  await ok('B8 内容已变、此前已生成过：必须重建（不得因有旧产物复用）', async () => {
    const store = storeAllDone(HEAD_OLD, IDS);          // 旧版本的产物，内容指纹已变
    const facts = ts.sideFacts({
      kind: 'explain', hunkIds: IDS, store, currentHeadSha: HEAD_NEW, rebuildIds: IDS.slice()
    });
    eq(facts.covered.length, 0);
    eq(facts.missing.length, IDS.length);
    const v = ts.judge(judgeArgs({ store, head: HEAD_NEW, rebuildExplain: IDS.slice(), rebuildCheck: IDS.slice() }));
    eq(v.state, ts.STATE.QUEUED, '有产物但需重建 → 不能算完成（铁律 11）');
  });

  await ok('B9 尚未生成过：生成（两侧都算缺失）', async () => {
    const store = storeAllDone(HEAD_NEW, [IDS[0]]);
    const e = ts.sideFacts({ kind: 'explain', hunkIds: IDS, store, currentHeadSha: HEAD_NEW });
    const c = ts.sideFacts({ kind: 'check', hunkIds: IDS, store, currentHeadSha: HEAD_NEW });
    eq(e.missing, [IDS[1]]);
    eq(c.missing, [IDS[1]]);
  });

  await ok('B10 内容未变但所在函数/调用链被触及：检查必重建，说明只复核影响面（不共用集合）', async () => {
    const store = storeAllDone(HEAD_NEW, IDS);
    // 第二章 ③ 的判定结果：检查侧纳入影响集，说明侧不纳入（内容没变）
    const e = ts.sideFacts({ kind: 'explain', hunkIds: IDS, store, currentHeadSha: HEAD_NEW, rebuildIds: [] });
    const c = ts.sideFacts({ kind: 'check', hunkIds: IDS, store, currentHeadSha: HEAD_NEW, rebuildIds: [IDS[1]] });
    eq(e.missing.length, 0, '说明侧：内容没变 → 主体仍成立');
    eq(c.missing, [IDS[1]], '检查侧：必须重建（铁律 3）');
    const v = ts.judge(judgeArgs({ store, rebuildCheck: [IDS[1]] }));
    eq(v.explanationState, ts.STATE.COMPLETED);
    eq(v.inspectionState, ts.STATE.QUEUED);
    eq(v.state, ts.STATE.QUEUED, '任一侧未完成 → 整份不算完成');
  });

  await ok('B11 内容未变但无法定位函数/判定不可用（安全阀）：检查侧保守全部重建', async () => {
    const store = storeAllDone(HEAD_NEW, IDS);
    const c = ts.sideFacts({ kind: 'check', hunkIds: IDS, store, currentHeadSha: HEAD_NEW, rebuildIds: IDS.slice() });
    eq(c.missing.length, IDS.length, '安全阀命中 → 保守纳入');
    const v = ts.judge(judgeArgs({ store, rebuildCheck: IDS.slice() }));
    eq(v.state, ts.STATE.QUEUED);
  });

  await ok('B12 上一轮被抢占中断时该处已有产物：按 B2/B10/B11 重新归类，不因刚生成过免检', async () => {
    // 中断时已落盘的产物带的是**旧版本**来源 → 内容没变也不许直接复用
    const store = storeAllDone(HEAD_OLD, IDS);
    const facts = ts.sideFacts({ kind: 'explain', hunkIds: IDS, store, currentHeadSha: HEAD_NEW });
    eq(facts.covered.length, IDS.length, '产物确实在');
    eq(facts.sourceUnknown.length, IDS.length, '但来源是旧版本 → 来源不可证');
    const v = ts.judge(judgeArgs({ store, head: HEAD_NEW }));
    eq(v.state, ts.STATE.QUEUED, '不因「上一轮刚生成过」就写完成（铁律 2）');
    // 若这一轮把它归类为「需重建」，则直接算缺失
    const facts2 = ts.sideFacts({ kind: 'explain', hunkIds: IDS, store, currentHeadSha: HEAD_NEW, rebuildIds: IDS.slice() });
    eq(facts2.missing.length, IDS.length);
  });

  // =========================================================================
  console.log('\n== 4.3 组合状态 C1–C5 ==');

  await ok('C1 跑完 + 新提交 + 人工触发：新提交为目标，人工那次并入（不单独执行）', async () => {
    const d = ts.preemptDecision({
      activeJobs: [{ id: 'j-manual', type: 'generate', status: 'running', headSha: HEAD_OLD }],
      type: 'generate', targetHeadSha: HEAD_NEW
    });
    eq(d.action, 'preempt');
    eq(d.stop.length, 1, '只停那一个人工任务，不额外排一个「新提交」任务');
  });

  await ok('C2 正在跑 + 新提交 + 人工触发：停旧任务，按最新 diff 建一个任务', async () => {
    const d = ts.preemptDecision({
      activeJobs: [
        { id: 'j-run', type: 'generate', status: 'running', headSha: HEAD_OLD },
        { id: 'j-manual', type: 'generate', status: 'pending', headSha: HEAD_OLD }
      ],
      type: 'generate', targetHeadSha: HEAD_NEW
    });
    eq(d.action, 'preempt');
    eq(d.stop.map(x => x.id).sort(), ['j-manual', 'j-run'], '两个都基于旧 diff → 都停');
  });

  await ok('C3 正在跑 + 用户已取消 + 新提交：取消不使当前版本完成；新提交建新任务', async () => {
    // 已取消的任务不算「在跑」→ 新提交直接建新任务
    const d = ts.preemptDecision({
      activeJobs: [{ id: 'j-c', type: 'generate', status: 'running', headSha: HEAD_OLD, canceled: true }],
      type: 'generate', targetHeadSha: HEAD_NEW
    });
    eq(d.action, 'start');
    // 取消的任务不得被当成完成（这里让说明侧真的还缺一处 —— 否则「产物齐全」本来就该算完成）
    const partial = storeAllDone(HEAD_NEW, [IDS[0]]);
    const v = ts.judge(judgeArgs({ store: partial, expTasks: [ts.STATE.CANCELED], insTasks: [ts.STATE.COMPLETED] }));
    eq(v.state, ts.STATE.CANCELED, '最后一次执行被取消 + 仍有缺产物 → canceled，不是 queued、更不是完成');
    eq(v.execution, 'canceled');
    hasNot(ts.conclusionText(v.state), '已完成');
  });

  await ok('C4 停止超时（旧任务未退出）：标 abandoned、新任务照常启动、旧 run 迟到写入被丢弃', async () => {
    // ① 状态：abandoned
    const partial = storeAllDone(HEAD_NEW, [IDS[0]]);
    const v = ts.judge(judgeArgs({ store: partial, expTasks: [ts.STATE.ABANDONED], insTasks: [ts.STATE.COMPLETED] }));
    eq(v.state, ts.STATE.ABANDONED);
    eq(v.execution, 'abandoned');
    hasNot(ts.conclusionText(v.state), '已完成');
    // ② 队列真的能把任务标成 abandoned 并释放槽位
    const meta = {
      _s: new Map(),
      async put(c, o) { if (!this._s.has(c)) this._s.set(c, new Map()); this._s.get(c).set(o.id, o); return o; },
      async get(c, i) { return (this._s.get(c) || new Map()).get(i) || null; },
      async list(c) { return [...(this._s.get(c) || new Map()).values()]; }
    };
    const q = new InProcessQueue(meta, { concurrency: 1 });
    let release = null;
    q.on('t', async () => { await new Promise(r => { release = r; }); });
    const j = q.enqueue('t', { key: 'k' }, 't');
    await new Promise(r => setTimeout(r, 30));
    eq(j.status, 'running');
    eq(q.abandon(j.id, '停止超时未退出，已由新一轮提交取代'), true);
    eq(j.status, 'abandoned');
    eq(q.active, 0, '必须归还并发槽（否则新任务永远起不来）');
    if (release) release();
    await new Promise(r => setTimeout(r, 30));
    eq(j.status, 'abandoned', 'handler 迟到返回也不得把状态改回 done');
    // ③ 写入隔离：旧 run 的迟到写入被丢弃
    const art = {
      _v: { meta: { currentRuns: { generate: 'run-new' } }, hunks: {}, contexts: {}, threads: {}, findings: {}, md: '' },
      async loadReview() { return JSON.parse(JSON.stringify(this._v)); },
      async saveReview(k, v) { this._v = v; }
    };
    await mergeSave(art, 'k', { runId: 'run-old', runKind: 'generate', hunks: { h1: { file: 'a.js', body: '旧结论' } } });
    eq(Object.keys(art._v.hunks).length, 0, '旧 run 的写入必须被丢弃（铁律 10）');
    await mergeSave(art, 'k', { runId: 'run-new', runKind: 'generate', hunks: { h1: { file: 'a.js', body: '新结论' } }, sourceHeadSha: HEAD_NEW });
    eq(art._v.hunks.h1.body, '新结论');
    eq(art._v.hunks.h1.sourceHeadSha, HEAD_NEW, '产物必须盖章来源版本（5.1）');
  });

  await ok('C5 正在跑 + 跳过配置变更：按新配置重算范围，已跳过的 hunk 不再计入待处理', async () => {
    const raw = filesOf(DIFF_A);
    const before = filterFiles(raw, {});
    eq(idsOf(before.files).length, IDS.length);
    const after = filterFiles(raw, { skipDirs: ['src/b.js'] });
    const keptIds = idsOf(after.files);
    eq(keptIds.length, 1, '新配置下只剩一处要处理');
    const store = storeAllDone(HEAD_NEW, IDS);
    const facts = ts.sideFacts({ kind: 'explain', hunkIds: keptIds, store, currentHeadSha: HEAD_NEW });
    eq(facts.total, 1);
    eq(facts.missing.length, 0);
    const v = ts.judge(judgeArgs({ store, keptIds, skippedCount: after.skipped.length }));
    eq(v.state, ts.STATE.COMPLETED_WITH_SKIPS);
    eq(ts.conclusionText(v.state, { skippedCount: after.skipped.length }), '已完成（另有 1 个文件按规则未处理）');
  });

  // =========================================================================
  console.log('\n== 3.3 八个充分条件 / 5.3 执行与发布分离 ==');

  await ok('J1 八个条件齐全，全部为真时才判 completed', async () => {
    const v = ts.judge(judgeArgs({}));
    eq(v.conditions.length, 8);
    assert.ok(v.conditions.every(c => c.ok), '正常情况下八条都成立：' + JSON.stringify(v.conditions.filter(c => !c.ok)));
    eq(v.state, ts.STATE.COMPLETED);
    eq(v.execution, 'completed');
    eq(v.publication, 'done');
  });

  await ok('J2 条件 1（目标版本已确定）不成立 → 不许判完成', async () => {
    const args = judgeArgs({});
    args.targetHeadSha = '';
    const v = ts.judge(args);
    eq(v.conditions[0].ok, false);
    assert.notStrictEqual(v.state, ts.STATE.COMPLETED);
  });

  await ok('J3 条件 5（无失败任务）不成立 → partially_failed，文案带「N 处失败」', async () => {
    const v = ts.judge(judgeArgs({ failedCount: 3 }));
    eq(v.conditions[4].ok, false);
    eq(v.state, ts.STATE.PARTIALLY_FAILED);
    eq(ts.conclusionText(v.state, { failedCount: 3 }), '部分完成，3 处失败');
    eq(v.execution, 'failed');
  });

  await ok('J4 条件 6（无更新的目标版本）不成立 → 不许判完成', async () => {
    const v = ts.judge(judgeArgs({ targetAdvanced: true }));
    eq(v.conditions[5].ok, false);
    assert.notStrictEqual(v.state, ts.STATE.COMPLETED);
  });

  await ok('J5 条件 7（来源可证）不成立 → queued（「有产物≠适用于当前版本」）', async () => {
    const store = storeAllDone(HEAD_OLD, IDS);
    const v = ts.judge(judgeArgs({ store, head: HEAD_NEW }));
    eq(v.conditions[6].ok, false);
    eq(v.state, ts.STATE.QUEUED);
    has(v.reasons.join(''), '来源');
  });

  await ok('J6 条件 8（评论已写入或已记录待重试）：未写入且未记重试 → 不算完成；记了重试 → 完成但 publication=pending', async () => {
    const v1 = ts.judge(judgeArgs({ commentOk: false }));
    eq(v1.conditions[7].ok, false);
    eq(v1.state, ts.STATE.QUEUED);
    const v2 = ts.judge(judgeArgs({ commentOk: false, publicationRetryRecorded: true }));
    eq(v2.state, ts.STATE.COMPLETED);
    eq(v2.execution, 'completed', '执行已成功（重试发布不重跑 agent）');
    eq(v2.publication, 'pending');
    const v3 = ts.judge(judgeArgs({ commentOk: false, publicationFailed: true, publicationRetryRecorded: true }));
    eq(v3.publication, 'failed');
  });

  await ok('J7 第六章流程顺序：原始 diff 为空 → completed_no_changes；过滤后为空 → completed_with_skips', async () => {
    const v1 = ts.judge(judgeArgs({ rawHunkCount: 0, keptIds: [] }));
    eq(v1.state, ts.STATE.COMPLETED_NO_CHANGES);
    const v2 = ts.judge(judgeArgs({ rawHunkCount: IDS.length, keptIds: [], skippedCount: 2 }));
    eq(v2.state, ts.STATE.COMPLETED_WITH_SKIPS);
    // 有活跃任务时，即使产物齐全也不能写完成
    const v3 = ts.judge(judgeArgs({ activeStates: [ts.STATE.RUNNING] }));
    eq(v3.state, ts.STATE.RUNNING);
  });

  await ok('J8 blocked 优先于一切（权限/仓库/配置原因）', async () => {
    const v = ts.judge(judgeArgs({ expBlocked: '仓库不可读', insBlocked: '' }));
    eq(v.explanationState, ts.STATE.BLOCKED);
    eq(v.state, ts.STATE.BLOCKED);
    has(ts.conclusionText(v.state, { reason: '仓库不可读' }), '无法完成：仓库不可读');
  });

  // =========================================================================
  console.log('\n== 2.3 过滤后为空的三种情形（含配置错误点名） ==');

  await ok('F1 原始 diff 也为空 → completed_no_changes（「当前没有可评审的代码改动」）', async () => {
    const v = ts.scopeVerdict({ rawFiles: [], keptFiles: [], skipped: [] });
    eq(v.kind, 'no_changes');
    eq(v.state, ts.STATE.COMPLETED_NO_CHANGES);
    eq(v.conclusion, '本次没有可评审的代码改动');
  });

  await ok('F2 跳过目录命中全部文件（疑似配置错误）→ 结论必须点名「请检查跳过目录配置」', async () => {
    const raw = filesOf(DIFF_A);
    const fr = filterFiles(raw, { skipDirs: ['.'] });   // '.' 不生效，用真实命中的写法
    const fr2 = filterFiles(raw, { skipDirs: ['src'] });
    const v = ts.scopeVerdict({ rawFiles: raw, keptFiles: fr2.files, skipped: fr2.skipped, skipDirs: ['src'] });
    eq(v.configSuspicion, true);
    has(v.conclusion, '过滤规则命中了全部文件');
    has(v.conclusion, '请检查跳过目录配置');
    assert.ok(fr.files.length === raw.length, '夹具自检：. 不是有效跳过项');
  });

  await ok('F3 文档类全跳过不算配置错误（那是正常规则）', async () => {
    const raw = filesOf(DIFF_DOCS);
    const fr = filterFiles(raw, { skipNonCode: true });
    const v = ts.scopeVerdict({ rawFiles: raw, keptFiles: fr.files, skipped: fr.skipped, skipNonCode: true });
    eq(v.configSuspicion, false);
    // 即使命中的是「跳过目录」（docs 同时也会命中 skipNonCode），只要被跳过的全是文档类，
    // 也不该喊「配置错了」—— 那会让每一份文档 MR 的评论都挂一句无关的告警。
    const fr2 = filterFiles(raw, { skipDirs: ['docs'], skipNonCode: true });
    const v2 = ts.scopeVerdict({ rawFiles: raw, keptFiles: fr2.files, skipped: fr2.skipped, skipDirs: ['docs'], skipNonCode: true });
    eq(v2.configSuspicion, false, '被跳过的都是文档类 → 不怀疑配置');
    has(v2.conclusion, '无需评审');
    hasNot(v2.conclusion, '请检查跳过目录配置');
  });

  // =========================================================================
  console.log('\n== 5.1 / 5.2 快照与写入隔离 ==');

  await ok('W1 快照四件套齐全；缺 runId / triggerSource 直接失败（不许悄悄降级）', async () => {
    const snap = ts.runSnapshot({ runId: 'r1', inputHeadSha: HEAD_NEW, inputHunkIds: IDS, triggerSource: 'webhook' });
    eq(snap.runId, 'r1');
    eq(snap.inputHeadSha, HEAD_NEW);
    eq(snap.inputHunkIds, IDS);
    eq(snap.triggerSource, 'webhook');
    assert.throws(() => ts.runSnapshot({ inputHeadSha: HEAD_NEW, triggerSource: 'webhook' }), /runId/);
    assert.throws(() => ts.runSnapshot({ runId: 'r1' }), /triggerSource/);
  });

  await ok('W2 写入隔离按结论侧分别判（说明/检查互不作废）', async () => {
    const meta = { currentRuns: { generate: 'g1', findings: 'f1' } };
    eq(ts.runIsCurrent(meta, 'g1', 'generate'), true);
    eq(ts.runIsCurrent(meta, 'g0', 'generate'), false);
    eq(ts.runIsCurrent(meta, 'f1', 'findings'), true);
    eq(ts.runIsCurrent(meta, 'g1', 'findings'), false, '说明的 runId 不能替检查背书');
    // 老产物 / 老任务：放行（行为不变）
    eq(ts.runIsCurrent({}, 'x', 'generate'), true);
    eq(ts.runIsCurrent(meta, '', 'generate'), true);
    eq(ts.runIsCurrent({ currentRunId: 'legacy' }, 'legacy'), true);
  });

  await ok('W3 makeRunId 单调唯一（同毫秒也不撞）', async () => {
    const a = ts.makeRunId('wh');
    const b = ts.makeRunId('wh');
    assert.notStrictEqual(a, b);
    assert.ok(/^wh-/.test(a));
  });

  await ok('W4 mergeSave 给检查侧发现也盖章来源版本', async () => {
    const art = {
      _v: { meta: {}, hunks: {}, contexts: {}, threads: {}, findings: {}, md: '' },
      async loadReview() { return JSON.parse(JSON.stringify(this._v)); },
      async saveReview(k, v) { this._v = v; }
    };
    await mergeSave(art, 'k', {
      runId: 'f1', runKind: 'findings', sourceHeadSha: HEAD_NEW,
      findings: { h1: [{ title: 'x', severity: 'minor' }] }
    });
    eq(art._v.findings.h1[0].sourceHeadSha, HEAD_NEW);
  });

  console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常：', e); process.exit(1); });
