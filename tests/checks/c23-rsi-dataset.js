// tests/checks/c23-rsi-dataset.js —— RSI 基准集导入（DS-01 金标锚点 / DS-02 校验 / DS-03 幂等）
//
// 背景：设计文档 8.1 只说了「金标由 owner 在 M0 一次性标注」，没回答**怎么标**。
// 关键约束：hunkId 是内容派生的（core/anchor.js：sha256(路径 + 规范化 @@ 头 + 变更行) 前 8 位），
// 人抄不出来。所以标注方式定成「人写文件 + @@ 头，机器算 id」，本用例守的就是这条：
//   · 产出的 hunkId 必须等于平台自己算的值（同源，不许第二份实现）；
//   · @@ 头里的逗号（CSV 天然杀手）要么被安全救援，要么报错，**绝不能猜出一个错的 id**；
//   · 校验不过时一个文件都不写（半成品数据集比没有数据集更危险）。
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const H = require('../lib/harness');
const { ROOT, NODE, run, makeRepo } = H;
const { computeHunkId } = require(path.join(ROOT, 'app/src/core/anchor'));

const R = H.createRunner('RSI 基准集导入（DS-01 锚点同源 / DS-02 校验 / DS-03 幂等）');
const SCRIPT = path.join(ROOT, 'scripts/rsi-dataset-import.js');
const NOW = '2026-11-25T00:00:00Z';

function rc(extra) {
  return Object.assign({ RSI_DATASET_NOW: NOW }, extra || {});
}
function ws() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-rsi-'));
  const src = path.join(work, 'src');
  fs.mkdirSync(src, { recursive: true });
  return { work, src, out: path.join(work, 'out') };
}
function put(dir, name, lines) {
  fs.writeFileSync(path.join(dir, name), lines.join('\n') + '\n');
}
function imp(w, extra) {
  return run(NODE, [SCRIPT, '--src', w.src, '--out', w.out, '--owner', 'owner:test'].concat(extra || []), { cwd: ROOT, env: rc() });
}
const j = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const exists = (p) => fs.existsSync(p);

// 两个仓库：A 进 dev（单 hunk 文件），B 进 holdout（也单 hunk，但 hunkHeader 留空自动匹配）
const FILES_A = { 'src/order/tx.js': 'function transfer(){}\nexports.a=1;\n' };
const FILES_B = { 'src/pay/callback.js': 'const x=1;\n' };

let repoA = null, repoB = null;
const HEADER_A = '@@ -1,2 +1,5 @@';

(async () => {
  R.begin();
  try {
    repoA = makeRepo(FILES_A, { change: { files: { 'src/order/tx.js': 'function transfer(){\n  db1.commit();\n  db2.commit();\n}\nexports.a=2;\n' } } });
    repoB = makeRepo(FILES_B, { change: { files: { 'src/pay/callback.js': 'const x=2;\nconst y=3;\n' } } });

    const REPOS = [
      'alias,path,split,note',
      'ordA,' + repoA.dir + ',dev,订单主链路',
      'payB,' + repoB.dir + ',holdout,支付回调（只在结论后跑一次）'
    ];
    const GOLD = [
      'alias,diffId,base,target,kind,file,hunkHeader,category,severity,note,source',
      'ordA,d-0001,main,feature,,,,,',
      'ordA,,,,gold,src/order/tx.js,"' + HEADER_A + '",bug,major,同一事务混用两个数据源,MR!1',
      'ordA,,,,key,src/order/tx.js,"' + HEADER_A + '",,,事务边界改写,MR!1',
      'payB,d-0002,main,feature,,,,,',
      'payB,,,,gold,src/pay/callback.js,,compat,major,重试策略变更，老对接方会重复回调,MR!2'
    ];

    // ---- DS-02 正常路径 ----
    const w1 = ws();
    put(w1.src, 'repos.csv', REPOS);
    put(w1.src, 'gold.csv', GOLD);
    const r1 = imp(w1);
    await R.checkAsync('DS-02 正常路径：退出码 0', r1.code === 0, r1.out.slice(-400));
    await R.checkAsync('DS-02 正常路径：产出 manifest 与两个条目', exists(path.join(w1.out, 'manifest.json')) && exists(path.join(w1.out, 'dev/d-0001.json')) && exists(path.join(w1.out, 'holdout/d-0002.json')), r1.out.slice(-300));

    const man = j(path.join(w1.out, 'manifest.json'));
    await R.checkAsync('DS-02 manifest.counts：dev 1 / holdout 1 / repos 2', man.counts.dev === 1 && man.counts.holdout === 1 && man.counts.repos === 2, JSON.stringify(man.counts));
    await R.checkAsync('DS-02 split 按仓库整仓切（A→dev，B→holdout）', JSON.stringify(man.split.dev) === '["d-0001"]' && JSON.stringify(man.split.holdout) === '["d-0002"]', JSON.stringify(man.split));
    await R.checkAsync('DS-02 splitRule 固定 by-repo-stratified', man.splitRule === 'by-repo-stratified', man.splitRule);
    await R.checkAsync('DS-02 lock.hash 形如 sha256:<64 hex>', /^sha256:[0-9a-f]{64}$/.test(String(man.lock.hash)), man.lock.hash);
    await R.checkAsync('DS-02 approvedBy 记录签署人', man.approvedBy === 'owner:test', man.approvedBy);

    const d1 = j(path.join(w1.out, 'dev/d-0001.json'));
    const expectId = computeHunkId('src/order/tx.js', HEADER_A,
      ['-function transfer(){}', '-exports.a=1;', '+function transfer(){', '+  db1.commit();', '+  db2.commit();', '+}', '+exports.a=2;']);
    // DS-01：这是全案最重要的一条 —— 金标锚点必须与平台同一算法，否则「命中判定」两边永远对不上
    await R.checkAsync('DS-01 金标 hunkId 与 core/anchor 独立复算一致（同源，不是第二份实现）',
      d1.goldFindings[0].hunkId === expectId && d1.keyChanges[0].hunkId === expectId, { got: d1.goldFindings[0].hunkId, want: expectId });
    await R.checkAsync('DS-01 条目带 diffHash / files / hunks / keyHunkCount',
      /^sha256:[0-9a-f]{64}$/.test(d1.diffHash) && d1.files === 1 && d1.hunks === 1 && d1.keyHunkCount === 1,
      JSON.stringify({ h: d1.diffHash.slice(0, 16), files: d1.files, hunks: d1.hunks, k: d1.keyHunkCount }));
    await R.checkAsync('DS-01 保留原始 @@ 头（腐坏时靠它复查锚点）', d1.goldFindings[0].hunkHeader === HEADER_A, d1.goldFindings[0].hunkHeader);

    const d2 = j(path.join(w1.out, 'holdout/d-0002.json'));
    await R.checkAsync('DS-01 hunkHeader 留空时，单 hunk 文件自动匹配出 id', /^[0-9a-f]{8}$/.test(d2.goldFindings[0].hunkId), d2.goldFindings[0].hunkId);
    await R.checkAsync('DS-02 门槛提醒：dev 只有 1 个 diff → 结论只能是「方向性观察」',
      man.warnings.some(s => /方向性观察/.test(s) && /dev 只有/.test(s)), (man.warnings || []).join(' | ').slice(0, 200));

    // ---- DS-02 --check 不写盘 ----
    const w2 = ws();
    put(w2.src, 'repos.csv', REPOS);
    put(w2.src, 'gold.csv', GOLD);
    const r2 = imp(w2, ['--check']);
    await R.checkAsync('DS-02 --check 通过但一个文件都不写', r2.code === 0 && !exists(w2.out), r2.out.slice(-200));

    // ---- DS-02 @@ 头不加引号：CSV 逗号坑，要么安全救援要么报错 ----
    const w3 = ws();
    put(w3.src, 'repos.csv', REPOS);
    put(w3.src, 'gold.csv', [
      'alias,diffId,base,target,kind,file,hunkHeader,category,severity,note,source',
      'ordA,d-0001,main,feature,,,,,',
      'ordA,,,,gold,src/order/tx.js,' + HEADER_A + ',bug,major,不加引号,MR!1'
    ]);
    const r3 = imp(w3);
    const d3ok = r3.code === 0 && exists(path.join(w3.out, 'dev/d-0001.json'));
    await R.checkAsync('DS-02 @@ 头含未加引号的逗号：自动并回且 id 仍正确',
      d3ok && j(path.join(w3.out, 'dev/d-0001.json')).goldFindings[0].hunkId === expectId, r3.out.slice(-300));

    // ---- DS-02 锚点错就要报错，绝不猜 ----
    const w4 = ws();
    put(w4.src, 'repos.csv', REPOS);
    put(w4.src, 'gold.csv', [
      'alias,diffId,base,target,kind,file,hunkHeader,category,severity,note,source',
      'ordA,d-0001,main,feature,,,,,',
      'ordA,,,,gold,src/order/tx.js,"@@ -900,2 +900,5 @@",bug,major,头写错了,MR!1'
    ]);
    const r4 = imp(w4);
    await R.checkAsync('DS-02 hunkHeader 匹配不到：拒绝生成，并列出该文件的候选 @@ 头',
      r4.code === 1 && /候选/.test(r4.out) && !exists(w4.out), r4.out.slice(-400));

    // ---- DS-02 枚举与引用校验 ----
    const w5 = ws();
    put(w5.src, 'repos.csv', REPOS);
    put(w5.src, 'gold.csv', [
      'alias,diffId,base,target,kind,file,hunkHeader,category,severity,note,source',
      'ordA,d-0001,main,feature,,,,,',
      'ordA,,,,gold,src/order/tx.js,"' + HEADER_A + '",bug,fatal,严重度写成 fatal,MR!1'
    ]);
    const r5 = imp(w5);
    await R.checkAsync('DS-02 severity 不在 {blocker,major,minor,info} 里：拒绝', r5.code === 1 && /severity/.test(r5.out), r5.out.slice(-300));

    const w6 = ws();
    put(w6.src, 'repos.csv', REPOS);
    put(w6.src, 'gold.csv', [
      'alias,diffId,base,target,kind,file,hunkHeader,category,severity,note,source',
      'nope,d-0001,main,feature,,,,,',
      'nope,,,,gold,src/order/tx.js,"' + HEADER_A + '",bug,major,x,MR!1'
    ]);
    const r6 = imp(w6);
    await R.checkAsync('DS-02 alias 不在 repos.csv 里：拒绝', r6.code === 1 && /不在 repos\.csv/.test(r6.out), r6.out.slice(-300));

    // ---- DS-02 换仓库必须重填 diffId（否则新仓的金标会挂到上一个仓的 diff 上） ----
    const w7 = ws();
    put(w7.src, 'repos.csv', REPOS);
    put(w7.src, 'gold.csv', [
      'alias,diffId,base,target,kind,file,hunkHeader,category,severity,note,source',
      'ordA,d-0001,main,feature,,,,,',
      'ordA,,,,gold,src/order/tx.js,"' + HEADER_A + '",bug,major,x,MR!1',
      'payB,,,,gold,src/pay/callback.js,,compat,major,换仓了但没给 diffId,MR!2'
    ]);
    const r7 = imp(w7);
    await R.checkAsync('DS-02 换仓库后不填 diffId：拒绝并指出原因',
      r7.code === 1 && /换仓库后的第一行必须填/.test(r7.out), r7.out.slice(-300));

    // ---- DS-02 仓库不可达：金标必须锚真实 diff，不允许生成空壳 ----
    const w8 = ws();
    put(w8.src, 'repos.csv', ['alias,path,split,note', 'ordA,/no/such/repo,dev,x']);
    put(w8.src, 'gold.csv', [
      'alias,diffId,base,target,kind,file,hunkHeader,category,severity,note,source',
      'ordA,d-0001,main,feature,,,,,',
      'ordA,,,,gold,src/order/tx.js,"' + HEADER_A + '",bug,major,x,MR!1'
    ]);
    const r8 = imp(w8);
    await R.checkAsync('DS-02 仓库路径不可达：拒绝生成并说明「金标必须锚在真实 diff 上」',
      r8.code === 1 && /拒绝生成/.test(r8.out) && !exists(w8.out), r8.out.slice(-300));

    // ---- DS-02 同一 alias 两个 split：等于考卷跨了留存集 ----
    const w9 = ws();
    put(w9.src, 'repos.csv', ['alias,path,split,note', 'ordA,' + repoA.dir + ',dev,x', 'ordA,' + repoA.dir + ',holdout,y']);
    put(w9.src, 'gold.csv', ['alias,diffId,base,target,kind,file,hunkHeader,category,severity,note,source']);
    const r9 = imp(w9);
    await R.checkAsync('DS-02 同一仓库出现在两个 split：拒绝', r9.code === 1 && /重复/.test(r9.out), r9.out.slice(-300));

    // ---- DS-03 幂等：同一份输入跑两次，版本不刷、lock 不变、条目字节一致 ----
    const w10 = ws();
    put(w10.src, 'repos.csv', REPOS);
    put(w10.src, 'gold.csv', GOLD);
    const r10a = imp(w10);
    const manA = j(path.join(w10.out, 'manifest.json'));
    const itemA = fs.readFileSync(path.join(w10.out, 'dev/d-0001.json'), 'utf8');
    const r10b = run(NODE, [SCRIPT, '--src', w10.src, '--out', w10.out, '--owner', 'owner:test'],
      { cwd: ROOT, env: rc({ RSI_DATASET_NOW: '2026-12-31T00:00:00Z' }) });
    const manB = j(path.join(w10.out, 'manifest.json'));
    await R.checkAsync('DS-03 幂等：内容未变时 lock.hash 不变、version 不递增、条目字节一致',
      r10a.code === 0 && r10b.code === 0 && manA.lock.hash === manB.lock.hash && manA.version === manB.version
      && itemA === fs.readFileSync(path.join(w10.out, 'dev/d-0001.json'), 'utf8'),
      JSON.stringify({ a: manA.lock.hash.slice(0, 14), b: manB.lock.hash.slice(0, 14), va: manA.version, vb: manB.version }));

    // ---- DS-03 内容一变，lock 必须变（换考卷即旧结论作废） ----
    put(w10.src, 'gold.csv', GOLD.map(l => l.replace('同一事务混用两个数据源', '同一事务混用两个数据源（复核后补充）')));
    const r10c = imp(w10);
    const manC = j(path.join(w10.out, 'manifest.json'));
    await R.checkAsync('DS-03 金标内容一改：lock.hash 变、version 递增',
      r10c.code === 0 && manC.lock.hash !== manB.lock.hash && manC.version > manB.version,
      JSON.stringify({ hash: manC.lock.hash.slice(0, 14), v: manC.version }));

    // ---- DS-03 条目被删掉时，旧 JSON 必须清掉（清单与文件不能打架） ----
    put(w10.src, 'gold.csv', GOLD.filter(l => !/payB/.test(l)));
    const r10d = imp(w10);
    await R.checkAsync('DS-03 删掉一个 diff 后，对应的旧条目文件被清理',
      r10d.code === 0 && !exists(path.join(w10.out, 'holdout/d-0002.json')), r10d.out.slice(-300));

    // ---- DS-04 题目从哪来：--scan 从 commit 历史里捞「典型规模」的 diff ----
    // 真实教训：拿一个 release 的整包 diff 当条目，starrocks 上是 352 文件 / 755 hunk，
    // 是「一次典型评审」的 60 倍。基准集的题目必须是「一次评审的规模」，所以从 commit 里挑。
    const repoC = makeRepo({ 'src/a.js': 'x\n' }, { change: { files: { 'src/a.js': 'x\ny\n' } } });
    repoC.git('checkout', '-q', 'feature');
    fs.writeFileSync(path.join(repoC.dir, 'src/b.js'), 'z\n');
    repoC.git('add', '-A'); repoC.git('commit', '-q', '-m', 'add b');
    repoC.git('checkout', '-q', 'main');

    const w11 = ws();
    put(w11.src, 'repos.csv', ['alias,path,split,note', 'ordC,' + repoC.dir + ',dev,扫描用']);
    put(w11.src, 'gold.csv', ['alias,diffId,base,target,kind,file,hunkHeader,category,severity,note,source']);
    const before11 = fs.readFileSync(path.join(w11.src, 'gold.csv'), 'utf8');
    const r11 = run(NODE, [SCRIPT, '--src', w11.src, '--scan', 'ordC', '--limit', '10', '--since', 'feature'], { cwd: ROOT, env: rc() });
    await R.checkAsync('DS-04 --scan 列出候选 diff（含 hunk 数与提交说明）',
      r11.code === 0 && /入选 \d+ 个/.test(r11.out) && /hunk \//.test(r11.out) && /add b/.test(r11.out), r11.out.slice(-300));
    await R.checkAsync('DS-04 --scan 未加 --emit 时不写 gold.csv',
      fs.readFileSync(path.join(w11.src, 'gold.csv'), 'utf8') === before11, '被写了');

    // ---- DS-04 --emit 生成骨架；已有金标时拒绝覆盖（这是丢考卷答案级别的错误） ----
    const r12 = run(NODE, [SCRIPT, '--src', w11.src, '--scan', 'ordC', '--limit', '10', '--since', 'feature', '--emit'], { cwd: ROOT, env: rc() });
    const emitted = fs.readFileSync(path.join(w11.src, 'gold.csv'), 'utf8');
    await R.checkAsync('DS-04 --emit 写出带 diffId 与两个分支的骨架行',
      r12.code === 0 && /ordC,d-0001,/.test(emitted) && /\^,/.test(emitted), emitted.slice(0, 200));
    fs.writeFileSync(path.join(w11.src, 'gold.csv'), emitted.replace('starrocks', 'ordC')
      .replace(/^(ordC,d-0001,[^,]*,[^,]*,,,,,,)$/m, '$1') + 'ordC,,,,gold,src/a.js,"@@ -1 +1,2 @@",bug,minor,答案,MR!9\n');
    const r13 = run(NODE, [SCRIPT, '--src', w11.src, '--scan', 'ordC', '--limit', '10', '--since', 'feature', '--emit'], { cwd: ROOT, env: rc() });
    await R.checkAsync('DS-04 已填过金标时 --emit 拒绝覆盖（不许把答案冲掉）',
      r13.code === 1 && /已有 1 行金标/.test(r13.out), r13.out.slice(-300));

    // ---- DS-04 --list-hunks：挑金标时不用自己去翻 git diff ----
    const w12 = ws();
    put(w12.src, 'repos.csv', REPOS);
    put(w12.src, 'gold.csv', GOLD);
    const r14 = run(NODE, [SCRIPT, '--src', w12.src, '--list-hunks'], { cwd: ROOT, env: rc() });
    await R.checkAsync('DS-04 --list-hunks 列出 @@ 头与变更行摘要（挑金标可直接复制）',
      r14.code === 0 && r14.out.indexOf(HEADER_A) >= 0 && /\(\d+ 行\)/.test(r14.out) && /src\/order\/tx\.js/.test(r14.out),
      r14.out.slice(0, 300));

    try { repoC.rm(); } catch (e) { /* 忽略 */ }
  } catch (e) {
    const where = String((e && e.stack) || '').split('\n').slice(0, 3).join(' ⏎ ');
    await R.checkAsync('用例未抛异常', false, ((e && e.message) || String(e)) + ' @ ' + where);
  } finally {
    try { if (repoA) repoA.rm(); } catch (e) { /* 忽略 */ }
    try { if (repoB) repoB.rm(); } catch (e) { /* 忽略 */ }
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
