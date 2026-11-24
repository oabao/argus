// tests/checks/c15-history-git.js —— 历史恢复的「git 来源」验收（ACC-09）
//
// 为什么需要这个文件：
//   覆盖清单里 ACC-09 的现有用例是 tests/ui/u3-history.js（浏览器）与 app/test/ui_history.js（MANUAL），
//   两者都只覆盖「目录被删 → 给可行动提示」；c3/c4 这类接口级用例完全没碰历史恢复。
//   而恢复流程真正的两条分支（app/public/app.js:939 restoreFromHistory）是：
//     ① 目录还在  → 先 POST /api/repo/fetch 刷新远端，再按历史 base/target 重新看差异；
//     ② 目录被删  → 按历史里的 gitUrl + codeDir 用 POST /api/repo/prepare 重新克隆，再恢复差异。
//   本文件在**接口层**把这两条分支跑通，并断言「fetch 真的发生 / 重克隆真的发生」，
//   而不是只断言「返回 200」——否则 /api/repo/fetch 空转也能通过。
//
// 断言的「真发生」依据（不依赖外网，全部走本地 file:// 的 bare 仓库）：
//   · fetch：在远端 bare 仓库上新增分支 → fetch 前 /api/repo 里没有它，fetch 后出现 → 说明真的连了远端；
//     同时断言 job 进度里有「拉取远端最新」与「* [new branch] … -> origin/xxx」。
//   · 重克隆：删掉本地目录 → prepare 的目标路径必须等于历史里的原 repo 路径，克隆完成后目录重新存在，
//     且同一 base/target 重新 /api/diff 得到的 key **与历史项一致**（key 由 repo+base+target 派生）。
//
// 零依赖：只用 node 内置模块 + tests/lib。实例 startInstance 自建，bare 仓库建在系统临时目录。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const H = require('../lib/harness');
const { createRunner, startInstance, makeRepo, httpJsonAs, run, sleep } = H;

const R = createRunner('历史恢复 git 来源（ACC-09）：先 fetch 更新 / 目录被删按原地址重克隆');

const PWD = 'qa-pass-123456';
const body = (r) => String((r && r.text) || '');
const sleepMs = (ms) => sleep(ms);

// 轮询任务到终态（done / failed / canceled）。前端 pollClone 同口径。
async function pollJob(port, cookie, jobId, timeoutMs) {
  const end = Date.now() + (timeoutMs || 30000);
  let last = null;
  while (Date.now() < end) {
    const r = await httpJsonAs(port, 'GET', '/api/job?id=' + encodeURIComponent(jobId), undefined, cookie);
    last = r.json || null;
    if (last && last.done) return last;
    await sleepMs(180);
  }
  return last;
}

// 从 app/public/app.js 里抠出 restoreFromHistory 的函数体（按大括号配平，避免脆弱的行号硬编码）
function restoreFnBody() {
  const file = path.join(H.APP, 'public', 'app.js');
  const src = fs.readFileSync(file, 'utf8');
  const start = src.indexOf('async function restoreFromHistory');
  if (start < 0) return null;
  const open = src.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return { text: src.slice(start, i + 1), at: start };
    }
  }
  return null;
}

const sections = [];
let mark = { pass: 0, fail: 0 };
function closeSection(name) {
  const s = R.stats();
  sections.push({ name, pass: s.pass - mark.pass, fail: s.fail - mark.fail });
  mark = { pass: s.pass, fail: s.fail };
}

const instances = [];
let seed = null;
let bareParent = null;

(async () => {
  try {
    // ======================================================================
    // 0. 造数：本地 bare 仓库当「远端」（file:// 协议，不出网）
    //    main / feature / release 三个分支内容各不相同 → 两条历史的基础差异都非空
    // ======================================================================
    const inst = await startInstance({ register: false });
    instances.push(inst);
    const port = inst.port;
    const owner = await httpJsonAs(port, 'POST', '/api/auth/register', { username: 'acc_owner', password: PWD }, '');
    const O = owner.cookie;
    await R.checkAsync('ACC-09 造数：owner 就位（/api/history 登录即可读，/api/repo/* 需 developer 及以上）',
      owner.status === 200, body(owner).slice(0, 160));

    const baseFiles = { 'lib/a.js': 'export const a = 1;\nexport const b = 1;\n', 'lib/c.js': 'export const c = 1;\n' };
    seed = makeRepo(baseFiles, {
      change: { files: { 'lib/a.js': 'export const a = 2;\nexport const b = 1;\n', 'lib/c.js': 'export const c = 2;\n' } }
    });
    // release：另一套改动（与 feature 不同），用于造「不同 base/target 的第二条历史」
    seed.git('checkout', '-q', '-b', 'release', 'main');
    for (const [rel, content] of Object.entries({
      'lib/a.js': 'export const a = 1;\nexport const b = 3;\n',
      'lib/d.js': 'export const d = 1;\n'
    })) {
      const p = path.join(seed.dir, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content);
    }
    seed.git('add', '-A');
    seed.git('commit', '-q', '-m', 'release');
    seed.git('checkout', '-q', 'main');

    bareParent = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-acc09-bare-'));
    const bare = path.join(bareParent, 'acc09-remote.git');
    run('git', ['init', '-q', '--bare', bare]);
    // bare 的 HEAD 必须指向 main，否则 clone 出来的工作区没有本地分支（git 只会警告并留空）
    run('git', ['--git-dir', bare, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
    seed.git('remote', 'add', 'origin', 'file://' + bare);
    const push = seed.git('push', '-q', 'origin', '--all');
    const gitUrl = 'file://' + bare;
    const remoteHeads = seed.git('ls-remote', '--heads', 'origin');
    await R.checkAsync('ACC-09 造数：远端（本地 bare）拿到 main / feature / release 三个分支',
      push.trim() === '' && ['refs/heads/main', 'refs/heads/feature', 'refs/heads/release'].every(b => remoteHeads.includes(b)),
      remoteHeads.replace(/\n/g, ' | ').slice(0, 300));

    // 通过产品自己的克隆入口把仓库准备好（这一步顺带验证「git 来源」这条链路的起点）
    const ws = path.join(inst.dir, 'code');
    fs.mkdirSync(ws, { recursive: true });
    const prep = await httpJsonAs(port, 'POST', '/api/repo/prepare', { gitUrl, workspace: ws }, O);
    const cloneJob = prep.status === 200 ? await pollJob(port, O, prep.json.jobId) : null;
    const repo = (prep.json && prep.json.path) || path.join(ws, 'acc09-remote');
    await R.checkAsync('ACC-09 造数：POST /api/repo/prepare 从 git 地址克隆成功（任务 done、目录存在）',
      prep.status === 200 && !!cloneJob && cloneJob.status === 'done' && fs.existsSync(repo),
      JSON.stringify({ prep: prep.status, job: cloneJob && cloneJob.status, repo }));

    const br0 = await httpJsonAs(port, 'POST', '/api/repo', { repo }, O);
    const br0List = (br0.json && br0.json.branches) || [];
    await R.checkAsync('ACC-09 造数：克隆结果里 main / origin/feature / origin/release 都可解析（后续 base/target 才有意义）',
      br0.status === 200 && ['main', 'origin/feature', 'origin/release'].every(b => br0List.includes(b)),
      JSON.stringify(br0List));
    closeSection('0 造数（本地 bare 远端 + 真克隆）');

    // ======================================================================
    // 1. 两条 git 来源历史（不同 base/target）
    // ======================================================================
    const d1 = await httpJsonAs(port, 'POST', '/api/diff',
      { repo, base: 'main', target: 'origin/feature', source: { src: 'git', gitUrl, codeDir: ws } }, O);
    await sleepMs(1100);   // openedAt 是毫秒级 ISO 串：隔开一点，排序才有确定依据
    const d2 = await httpJsonAs(port, 'POST', '/api/diff',
      { repo, base: 'origin/feature', target: 'origin/release', source: { src: 'git', gitUrl, codeDir: ws } }, O);
    const key1 = (d1.json && d1.json.key) || '';
    const key2 = (d2.json && d2.json.key) || '';
    await R.checkAsync('ACC-09 历史：两条不同 base/target 的评审都能打开（/api/diff 200 且各有 key，且两个 key 不同）',
      d1.status === 200 && d2.status === 200 && /^[0-9a-f]{16}$/.test(key1) && /^[0-9a-f]{16}$/.test(key2) && key1 !== key2,
      JSON.stringify({ d1: d1.status, d2: d2.status, key1, key2 }));
    await R.checkAsync('ACC-09 历史：第一条确实是「有改动」的评审（不是空 diff 也能过的那种假绿）',
      d1.status === 200 && d1.json.totalHunks > 0, 'totalHunks=' + (d1.json && d1.json.totalHunks));

    const hist1 = await httpJsonAs(port, 'GET', '/api/history', undefined, O);
    const items1 = (hist1.json && hist1.json.items) || [];
    const it1 = items1.find(i => i.key === key1) || null;
    const it2 = items1.find(i => i.key === key2) || null;
    await R.checkAsync('ACC-09 历史：/api/history 返回这两条记录（key 都能对上）',
      hist1.status === 200 && !!it1 && !!it2, JSON.stringify(items1.map(i => i.key)));
    await R.checkAsync('ACC-09 历史：两条都是 git 来源（source.src=git，前端据此显示 Git 徽章并走「先 fetch」分支）',
      !!it1 && !!it2 && it1.source.src === 'git' && it2.source.src === 'git',
      JSON.stringify([it1 && it1.source, it2 && it2.source]));
    await R.checkAsync('ACC-09 历史：每条都留存原始 git 地址（目录被删后重克隆的唯一依据）',
      !!it1 && !!it2 && it1.source.gitUrl === gitUrl && it2.source.gitUrl === gitUrl,
      JSON.stringify([it1 && it1.source.gitUrl, it2 && it2.source.gitUrl]));
    await R.checkAsync('ACC-09 历史：每条都留存 codeDir（重克隆要落回原来的代码目录，不能换个地方）',
      !!it1 && !!it2 && it1.source.codeDir === ws && it2.source.codeDir === ws,
      JSON.stringify([it1 && it1.source.codeDir, it2 && it2.source.codeDir]));
    await R.checkAsync('ACC-09 历史：本地目录还在 → repoExists=true（前端据此走 fetch，而不是傻等重克隆）',
      !!it1 && !!it2 && it1.repoExists === true && it2.repoExists === true,
      JSON.stringify([it1 && it1.repoExists, it2 && it2.repoExists]));
    await R.checkAsync('ACC-09 历史：两条的 base→target 各自正确且互不相同（恢复时才不会串到另一条）',
      !!it1 && !!it2 && it1.base === 'main' && it1.target === 'origin/feature' &&
      it2.base === 'origin/feature' && it2.target === 'origin/release' &&
      (it1.base + '>' + it1.target) !== (it2.base + '>' + it2.target),
      JSON.stringify(items1.map(i => i.base + ' → ' + i.target)));
    closeSection('1 两条 git 来源历史');

    // ======================================================================
    // 2. 恢复路径 A：目录还在 → 必须先 fetch 更新（app.js:962-969）
    //    「真的 fetch 了」的证据：远端新增一个分支，fetch 前看不到、fetch 后能看到
    // ======================================================================
    seed.git('branch', 'hotfix', 'feature');
    seed.git('push', '-q', 'origin', 'hotfix');
    const headBefore = run('git', ['-C', repo, 'rev-parse', 'HEAD']).out.trim();
    const brBefore = await httpJsonAs(port, 'POST', '/api/repo', { repo }, O);
    const beforeList = (brBefore.json && brBefore.json.branches) || [];
    await R.checkAsync('ACC-09 恢复A：fetch 之前看不到远端新分支 origin/hotfix（此刻本地是「旧」的，前提成立）',
      !beforeList.includes('origin/hotfix'), JSON.stringify(beforeList));

    const fetchResp = await httpJsonAs(port, 'POST', '/api/repo/fetch', { repo }, O);
    await R.checkAsync('ACC-09 恢复A：POST /api/repo/fetch → 200 且回 jobId（这就是恢复流程的第一步调用）',
      fetchResp.status === 200 && !!(fetchResp.json && fetchResp.json.jobId),
      body(fetchResp).slice(0, 200));

    const fetchJob = await pollJob(port, O, (fetchResp.json || {}).jobId);
    await R.checkAsync('ACC-09 恢复A：fetch 任务真的跑完（job status=done，不是一直 pending 也算通过）',
      !!fetchJob && fetchJob.status === 'done', JSON.stringify({ status: fetchJob && fetchJob.status, error: fetchJob && fetchJob.error }));

    const progress = (fetchJob && fetchJob.progress) || [];
    const progressText = progress.join('\n');
    await R.checkAsync('ACC-09 恢复A：job 进度里有「拉取远端最新」（走的是 fetch 语义，不是空转返回 ok）',
      /拉取远端最新/.test(progressText), JSON.stringify(progress.slice(-3)));
    await R.checkAsync('ACC-09 恢复A：job 进度里有远端分支更新记录（[new branch] hotfix -> origin/hotfix）',
      /new branch/i.test(progressText) && /hotfix/.test(progressText), JSON.stringify(progress.slice(-3)));

    const brAfter = await httpJsonAs(port, 'POST', '/api/repo', { repo }, O);
    const afterList = (brAfter.json && brAfter.json.branches) || [];
    await R.checkAsync('ACC-09 恢复A：fetch 之后 /api/repo 能看到 origin/hotfix（证明真的连了远端，不是自己编的进度）',
      afterList.includes('origin/hotfix'), JSON.stringify(afterList));

    const headAfter = run('git', ['-C', repo, 'rev-parse', 'HEAD']).out.trim();
    const brCurrent = (brAfter.json && brAfter.json.current) || '';
    await R.checkAsync('ACC-09 恢复A：fetch 不动本地工作区（HEAD 与当前分支不变，只更新远端分支元数据）',
      headBefore === headAfter && brCurrent === 'main',
      JSON.stringify({ headBefore, headAfter, current: brCurrent }));

    const d1b = await httpJsonAs(port, 'POST', '/api/diff',
      { repo, base: it1.base, target: it1.target, source: { src: 'git', gitUrl, codeDir: ws } }, O);
    await R.checkAsync('ACC-09 恢复A：fetch 后按历史 base/target 重新看差异 → 200 且 key 与历史项完全一致（恢复到同一条）',
      d1b.status === 200 && d1b.json && d1b.json.key === key1,
      JSON.stringify({ status: d1b.status, got: d1b.json && d1b.json.key, want: key1 }));
    closeSection('2 恢复A：目录还在 → 先 fetch');

    // ======================================================================
    // 3. 恢复路径 B：本地目录被删 → 按历史里的 gitUrl 重新克隆（app.js:971-991）
    // ======================================================================
    fs.rmSync(repo, { recursive: true, force: true });
    const hist2 = await httpJsonAs(port, 'GET', '/api/history', undefined, O);
    const items2 = (hist2.json && hist2.json.items) || [];
    const it1b = items2.find(i => i.key === key1) || null;
    await R.checkAsync('ACC-09 恢复B：目录被删后历史项 repoExists=false（前端据此显示「仓库目录已不存在，将重新拉取」）',
      !!it1b && it1b.repoExists === false, JSON.stringify(it1b && { repoExists: it1b.repoExists }));
    await R.checkAsync('ACC-09 恢复B：目录不在也仍然留在历史列表里（不静默消失，用户仍能点）',
      items2.length === 2 && !!items2.find(i => i.key === key2),
      JSON.stringify(items2.map(i => ({ key: i.key, repoExists: i.repoExists }))));
    await R.checkAsync('ACC-09 恢复B：source.gitUrl 仍在 → 重克隆有据可依（不是死角）',
      !!it1b && it1b.source && it1b.source.src === 'git' && it1b.source.gitUrl === gitUrl,
      JSON.stringify(it1b && it1b.source));

    const prep2 = await httpJsonAs(port, 'POST', '/api/repo/prepare',
      { gitUrl: it1b.source.gitUrl, workspace: it1b.source.codeDir }, O);
    await R.checkAsync('ACC-09 恢复B：按历史里的 gitUrl + codeDir 重新克隆 → 200 jobId，且目标路径 == 历史里的原 repo 路径',
      prep2.status === 200 && !!(prep2.json && prep2.json.jobId) && prep2.json.path === repo,
      JSON.stringify({ status: prep2.status, path: prep2.json && prep2.json.path, want: repo }));

    const recloneJob = await pollJob(port, O, (prep2.json || {}).jobId);
    await R.checkAsync('ACC-09 恢复B：重克隆任务完成且目录重新存在（真的克隆了，不是只回了个路径）',
      !!recloneJob && recloneJob.status === 'done' && fs.existsSync(path.join(repo, '.git')),
      JSON.stringify({ status: recloneJob && recloneJob.status, exists: fs.existsSync(repo) }));

    const brBack = await httpJsonAs(port, 'POST', '/api/repo', { repo }, O);
    const backList = (brBack.json && brBack.json.branches) || [];
    await R.checkAsync('ACC-09 恢复B：重克隆后仓库可用（/api/repo 200 且 main / origin/feature 都在，不是空壳目录）',
      brBack.status === 200 && backList.includes('main') && backList.includes('origin/feature'),
      JSON.stringify(backList));
    await R.checkAsync('ACC-09 恢复B：重克隆把远端后续新增的分支也带回来（origin/hotfix 在，说明是最新远端状态）',
      backList.includes('origin/hotfix'), JSON.stringify(backList));

    const hist3 = await httpJsonAs(port, 'GET', '/api/history', undefined, O);
    const it1c = ((hist3.json && hist3.json.items) || []).find(i => i.key === key1) || null;
    await R.checkAsync('ACC-09 恢复B：重克隆后该条历史 repoExists 恢复为 true（提示自动消失，用户看到「可恢复」）',
      !!it1c && it1c.repoExists === true, JSON.stringify(it1c && { repoExists: it1c.repoExists }));

    const d1c = await httpJsonAs(port, 'POST', '/api/diff',
      { repo, base: it1c.base, target: it1c.target, source: { src: 'git', gitUrl, codeDir: ws } }, O);
    await R.checkAsync('ACC-09 恢复B：重克隆后按同一 base/target 打开差异 → key 与历史项一致（恢复到原来那条评审）',
      d1c.status === 200 && d1c.json && d1c.json.key === key1,
      JSON.stringify({ status: d1c.status, got: d1c.json && d1c.json.key, want: key1 }));

    const storeBack = await httpJsonAs(port, 'GET', '/api/store?key=' + key1, undefined, O);
    await R.checkAsync('ACC-09 恢复B：重克隆后产物仍能读（GET /api/store 200 且 contexts 非空，说明恢复的不只是分支）',
      storeBack.status === 200 && storeBack.json && Object.keys(storeBack.json.contexts || {}).length > 0,
      JSON.stringify({ status: storeBack.status, contexts: Object.keys((storeBack.json || {}).contexts || {}).length }));
    closeSection('3 恢复B：目录被删 → 按原地址重克隆');

    // ======================================================================
    // 4. 边界：目录已存在 / 缺 gitUrl / 目录不在时 fetch / 地址不可达
    //    这四种是恢复流程会撞到的分支，静默失败会让用户卡在「点了没反应」
    // ======================================================================
    const prepExists = await httpJsonAs(port, 'POST', '/api/repo/prepare', { gitUrl, workspace: ws }, O);
    await R.checkAsync('ACC-09 边界：目录已存在时再 prepare → 409 EXISTS 且回目标 path（前端据此改走「打开本地已有」，绝不覆盖）',
      prepExists.status === 409 && prepExists.json && prepExists.json.code === 'EXISTS' && prepExists.json.path === repo,
      body(prepExists).slice(0, 240));

    const prepNoUrl = await httpJsonAs(port, 'POST', '/api/repo/prepare', { workspace: ws }, O);
    await R.checkAsync('ACC-09 边界：历史里没记 git 地址时 prepare → 400 NO_GITURL（明确告知无法重拉，不静默）',
      prepNoUrl.status === 400 && prepNoUrl.json && prepNoUrl.json.code === 'NO_GITURL',
      body(prepNoUrl).slice(0, 200));

    fs.rmSync(repo, { recursive: true, force: true });
    const fetchGone = await httpJsonAs(port, 'POST', '/api/repo/fetch', { repo }, O);
    await R.checkAsync('ACC-09 边界：目录被删后 fetch → 400「不是有效的 git 仓库」（不会假装更新成功）',
      fetchGone.status === 400 && /不是有效的 git 仓库/.test(body(fetchGone)),
      fetchGone.status + ' ' + body(fetchGone).slice(0, 200));

    const prepDead = await httpJsonAs(port, 'POST', '/api/repo/prepare',
      { gitUrl: 'file://' + path.join(bareParent, 'no-such-remote.git'), workspace: ws, name: 'acc09-dead' }, O);
    const deadJob = prepDead.status === 200 ? await pollJob(port, O, prepDead.json.jobId) : null;
    await R.checkAsync('ACC-09 边界：git 地址不可达 → 重克隆任务 failed 且带原因（前端能给出可行动提示，而不是转圈到底）',
      !!deadJob && deadJob.status === 'failed' && !!String(deadJob.error || '').trim(),
      JSON.stringify({ status: deadJob && deadJob.status, error: deadJob && String(deadJob.error).slice(0, 160) }));

    // 恢复回可用状态，避免后续小节（以及遗留数据）落在一个「目录被删」的现场
    const restoreAgain = await httpJsonAs(port, 'POST', '/api/repo/prepare', { gitUrl, workspace: ws }, O);
    const restoreJob = restoreAgain.status === 200 ? await pollJob(port, O, restoreAgain.json.jobId) : null;
    await R.checkAsync('ACC-09 边界：把目录重新拉回来后 /api/history 再次显示 repoExists=true（现场可反复恢复）',
      !!restoreJob && restoreJob.status === 'done' &&
      ((await httpJsonAs(port, 'GET', '/api/history', undefined, O)).json.items || []).every(i => i.repoExists === true),
      JSON.stringify({ status: restoreJob && restoreJob.status }));
    closeSection('4 恢复边界');

    // ======================================================================
    // 5. 前端契约：上面的接口能力必须真的是恢复流程在用的（否则接口再对也不代表用户能用）
    //    依据 app/public/app.js restoreFromHistory（v2.5 起）
    // ======================================================================
    const fn = restoreFnBody();
    await R.checkAsync('ACC-09 契约：app/public/app.js 的 restoreFromHistory 存在且可解析（被重构过就要回来改本小节）',
      !!fn && fn.text.length > 200, fn ? 'len=' + fn.text.length : '未找到 restoreFromHistory');
    const text = fn ? fn.text : '';
    await R.checkAsync('ACC-09 契约：repoExists 分支调用 /api/repo/fetch（目录还在 → 先更新远端，再看差异）',
      /it\.repoExists/.test(text) && /\/api\/repo\/fetch/.test(text),
      'fetch 调用=' + /\/api\/repo\/fetch/.test(text));
    await R.checkAsync('ACC-09 契约：目录不存在的分支调用 /api/repo/prepare（按 git 地址重新克隆）',
      /\/api\/repo\/prepare/.test(text), 'prepare 调用=' + /\/api\/repo\/prepare/.test(text));
    await R.checkAsync('ACC-09 契约：重克隆把历史里的 source.codeDir 当 workspace 传回（落回原目录，key 才能对上）',
      /workspace\s*[:=]\s*[A-Za-z_$][\w$]*\.codeDir|codeDir\s*\)\s*payload\.workspace/.test(text),
      text.split('\n').filter(l => /workspace/.test(l)).join(' | ').slice(0, 200));
    closeSection('5 前端契约（静态）');
  } finally {
    for (const i of instances) { try { i.stop(); } catch (e) { /* 实例已退出 */ } }
    try { if (seed) seed.rm(); } catch (e) { /* 忽略 */ }
    try { if (bareParent) fs.rmSync(bareParent, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }

  // ---------- 小节统计（给报告用，不参与断言） ----------
  console.log('\n  小节：' + sections.map(s => s.name + ' ' + s.pass + '/' + (s.pass + s.fail)).join(' · '));
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => {
  console.error('c15-history-git 执行失败：', e && e.stack ? e.stack : e);
  for (const i of instances) { try { i.stop(); } catch (err) { /* 已退出 */ } }
  try { if (seed) seed.rm(); } catch (err) { /* 忽略 */ }
  try { if (bareParent) fs.rmSync(bareParent, { recursive: true, force: true }); } catch (err) { /* 忽略 */ }
  process.exit(2);
});
