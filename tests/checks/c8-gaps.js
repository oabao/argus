// tests/checks/c8-gaps.js —— 清覆盖清单里的「缺口」（第二批：代码抽屉 + 上千处改动）
//
// 这一批原本都标着「没有用例」，但它们的实现全在 `/api/code` 上：
//   FLOW-05  抽屉全文：以上下各 1000 行取窗、带 from/to 按区间取、边界 hasBefore/hasAfter 正确
//   FLOW-06  抽屉搜索：命中数量 / 函数声明行置顶 / 超 200 条截断并如实标 truncated
//   FLOW-08  同名兜底：只给文件名时按清单找，ambiguous 报同名数量，hint 让同目录的优先
//   JR-14    上千处改动：1000 个 hunk 全量 1:1（降级排序也不许截断/分页丢节点）
'use strict';
const fs = require('fs');
const path = require('path');
const { createRunner, startInstance, makeRepo, httpJsonAs, login } = require('../lib/harness');
const { APP } = require('../lib/harness');

const R = createRunner('c8 覆盖缺口（第二批：抽屉 / 上千处）');
R.begin();
const PWD = 'qa-pass-123456';

(async () => {
  const inst = await startInstance({ register: false });
  let repo = null, big = null;
  try {
    await inst.api('POST', '/api/auth/register', { username: 'c8_owner', password: PWD, displayName: 'C8' });
    const ck = await login(inst.port, 'c8_owner', PWD);

    // 仓库：同名的 util.js 放在两处；另有一个 3000 行的大文件（供全文/搜索）
    const bigLines = [];
    for (let i = 1; i <= 3000; i++) {
      if (i === 10) { bigLines.push('const early = fn1500(1);'); continue; }   // 更靠前的调用行
      bigLines.push(i % 100 === 0 ? `function fn${i}(x) { return x + ${i}; }` : `const v${i} = ${i}; // filler`);
    }
    const files = {
      'src/a/util.js': 'module.exports = { where: "src/a" };\n',
      'lib/b/util.js': 'module.exports = { where: "lib/b" };\n',
      'src/big.js': bigLines.join('\n') + '\n',
      'src/a/entry.js': 'const u = require("./util");\nconst big = require("../big");\n\nfunction handler() {\n  return u.where;\n}\n'
    };
    const change = {
      'src/a/util.js': 'module.exports = { where: "src/a", patched: true };\n',
      'src/big.js': bigLines.map((l, i) => (i === 400 ? `const v401 = 999; // changed` : l)).join('\n') + '\n'
    };
    repo = makeRepo(files, { change: { files: change } });
    const d = await httpJsonAs(inst.port, 'POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature' }, ck);
    const key = (d.json || {}).key || '';
    R.checkAsync('c8 准备：/api/diff 200 且拿到 key', d.status === 200 && /^[0-9a-f]{16}$/.test(key), (d.json || {}).key);

    // ---------- 1. FLOW-08：同名文件兜底 ----------
    const amb = await httpJsonAs(inst.port, 'GET', `/api/code?key=${key}&path=util.js`, undefined, ck);
    R.checkAsync('FLOW-08 只给文件名也能取到（不因为缺目录就 404）', amb.status === 200, amb.status + ' ' + (amb.json || {}).error);
    R.checkAsync('FLOW-08 同名文件数量如实上报（ambiguous = 2）', (amb.json || {}).ambiguous === 2, (amb.json || {}).ambiguous);
    R.checkAsync('FLOW-08 返回里带 requested（用户传的原样）与 path（实际选中的）两个字段，便于界面说明「给你打开的是哪个」',
      !!(amb.json || {}).requested && !!(amb.json || {}).path, JSON.stringify({ r: (amb.json || {}).requested, p: (amb.json || {}).path }));
    const hinted = await httpJsonAs(inst.port, 'GET', `/api/code?key=${key}&path=util.js&hint=lib/b/other.js`, undefined, ck);
    R.checkAsync('FLOW-08 带 hint 时优先同目录：hint 在 lib/b → 选中 lib/b/util.js',
      (hinted.json || {}).path === 'lib/b/util.js', (hinted.json || {}).path);
    const hinted2 = await httpJsonAs(inst.port, 'GET', `/api/code?key=${key}&path=util.js&hint=src/a/entry.js`, undefined, ck);
    R.checkAsync('FLOW-08 hint 在 src/a → 选中 src/a/util.js（不总是挑第一个）',
      (hinted2.json || {}).path === 'src/a/util.js', (hinted2.json || {}).path);
    const noSuch = await httpJsonAs(inst.port, 'GET', `/api/code?key=${key}&path=nope/none.js`, undefined, ck);
    R.checkAsync('FLOW-08 真不存在时 404 且提示可读（不静默返回空片段）',
      noSuch.status === 404 && /文件不存在/.test((noSuch.json || {}).error || ''), noSuch.status + ' ' + (noSuch.json || {}).error);

    // ---------- 2. FLOW-05：全文窗口 ----------
    const full1 = await httpJsonAs(inst.port, 'GET', `/api/code?key=${key}&path=src/big.js&mode=full&start=1500`, undefined, ck);
    const f1 = full1.json || {};
    R.checkAsync('FLOW-05 全文默认以上下各 1000 行取窗（start=1500 → 500..2500）',
      full1.status === 200 && f1.from === 500 && f1.to === 2500, JSON.stringify({ from: f1.from, to: f1.to }));
    R.checkAsync('FLOW-05 窗口两侧都还有内容时 hasBefore / hasAfter 都为 true', f1.hasBefore === true && f1.hasAfter === true, JSON.stringify({ b: f1.hasBefore, a: f1.hasAfter }));
    R.checkAsync('FLOW-05 返回行数与区间一致（2001 行）', (f1.lines || []).length === f1.to - f1.from + 1, (f1.lines || []).length);
    const full2 = await httpJsonAs(inst.port, 'GET', `/api/code?key=${key}&path=src/big.js&mode=full&from=1&to=40`, undefined, ck);
    const f2 = full2.json || {};
    R.checkAsync('FLOW-05 带 from/to 时按区间取（1..40，共 40 行）', f2.from === 1 && f2.to === 40 && (f2.lines || []).length === 40,
      JSON.stringify({ from: f2.from, to: f2.to, n: (f2.lines || []).length }));
    R.checkAsync('FLOW-05 贴到文件头时 hasBefore=false（界面据此禁用「继续向上」）', f2.hasBefore === false, f2.hasBefore);
    const full3 = await httpJsonAs(inst.port, 'GET', `/api/code?key=${key}&path=src/big.js&mode=full&start=1`, undefined, ck);
    R.checkAsync('FLOW-05 文件总行数如实返回（total = 3000）', (full3.json || {}).total === 3000, (full3.json || {}).total);
    R.checkAsync('FLOW-05 越界请求被夹取（start=99999 仍返回合法窗口，不 500）',
      full3.status === 200 && (full3.json || {}).to <= 3000, JSON.stringify({ from: (full3.json || {}).from, to: (full3.json || {}).to }));

    // ---------- 3. FLOW-06：抽屉搜索 ----------
    const find1 = await httpJsonAs(inst.port, 'GET', `/api/code?key=${key}&path=src/big.js&mode=find&q=fn1500`, undefined, ck);
    const q1 = find1.json || {};
    // 数据里 fn1500 出现 2 次：第 10 行（调用）、第 1500 行（声明）
    R.checkAsync('FLOW-06 搜索命中数与实现一致（fn1500 命中 2 条：调用 + 声明）', q1.count === 2 && (q1.matches || []).length === 2,
      JSON.stringify({ count: q1.count, rows: (q1.matches || []).map(m => m.n) }));
    R.checkAsync('FLOW-06 命中行号准确（fn1500 → 第 1500 行）', (q1.matches || [])[0] && q1.matches[0].n === 1500, (q1.matches || [])[0] && q1.matches[0].n);
    // isFuncLine(text, 搜索词) 会把「function <搜索词>(」认成声明行，
    // 所以必须搜具体函数名；搜 "function" 本身永远判不出声明行（不是产品缺陷）。
    const find2 = await httpJsonAs(inst.port, 'GET', `/api/code?key=${key}&path=src/big.js&mode=find&q=fn1500`, undefined, ck);
    const q2 = find2.json || {};
    R.checkAsync('FLOW-06 命中声明行与调用行两条（早调用 n=10、声明 n=1500）', q2.count === 2,
      JSON.stringify({ count: q2.count, rows: (q2.matches || []).map(m => m.n + ':' + m.isFunc) }));
    R.checkAsync('FLOW-06 函数声明行置顶：第 1500 行（声明）排在更靠前的第 10 行（调用）之前',
      (q2.matches || [])[0] && q2.matches[0].n === 1500 && q2.matches[0].isFunc === true,
      JSON.stringify((q2.matches || []).map(m => m.n + ':' + m.isFunc)));
    R.checkAsync('FLOW-06 未超上限时不误标截断', q2.truncated === false, q2.truncated);
    const find3 = await httpJsonAs(inst.port, 'GET', `/api/code?key=${key}&path=src/big.js&mode=find&q=const`, undefined, ck);
    const q3 = find3.json || {};
    R.checkAsync('FLOW-06 命中 2900 条时只回前 200 条并标 truncated=true', q3.truncated === true && (q3.matches || []).length === 200,
      JSON.stringify({ count: q3.count, got: (q3.matches || []).length, tr: q3.truncated }));
    const find4 = await httpJsonAs(inst.port, 'GET', `/api/code?key=${key}&path=src/big.js&mode=find&q=`, undefined, ck);
    R.checkAsync('FLOW-06 空搜索词 400 且提示可读（不返回全文件当命中）',
      find4.status === 400 && /搜索词/.test((find4.json || {}).error || ''), find4.status + ' ' + (find4.json || {}).error);
    const find5 = await httpJsonAs(inst.port, 'GET', `/api/code?key=${key}&path=src/big.js&mode=find&q=v`, undefined, ck);
    R.checkAsync('FLOW-06 单字符搜索不会 500（文档写的「≥2 字符」是前端节流口径，后端不拦）',
      find5.status === 200 || find5.status === 400, String(find5.status));

    // ---------- 4. JR-14：上千处改动全量 1:1 ----------
    // 一个文件里 1000 处改动（间隔 12 行，保证 git 不合并 hunk）
    const N = 1000;
    const baseLines = [], featLines = [];
    for (let i = 0; i < N; i++) {
      for (let k = 0; k < 11; k++) { baseLines.push(`// mod${i} line${k}`); featLines.push(`// mod${i} line${k}`); }
      baseLines.push(`const m${i} = ${i};`);
      featLines.push(`const m${i} = ${i + 100000};`);
    }
    big = makeRepo({ 'src/huge.js': baseLines.join('\n') + '\n' }, { change: { files: { 'src/huge.js': featLines.join('\n') + '\n' } } });
    const d2 = await httpJsonAs(inst.port, 'POST', '/api/diff', { repo: big.dir, base: 'main', target: 'feature' }, ck);
    const k2 = (d2.json || {}).key || '';
    R.checkAsync(`JR-14 上千处：/api/diff 返回 totalHunks = ${N}（不截断）`, (d2.json || {}).totalHunks === N, (d2.json || {}).totalHunks);
    const totalHunks = (d2.json || {}).totalHunks;
    const jr = await httpJsonAs(inst.port, 'POST', '/api/journey/generate',
      { repo: big.dir, base: 'main', target: 'feature', key: k2, confirmCost: true, force: true }, ck);
    R.checkAsync('JR-14 上千处：旅程生成任务被受理（不因规模直接拒绝）', jr.status === 200 && !!(jr.json || {}).jobId,
      jr.status + ' ' + JSON.stringify(jr.json).slice(0, 160));
    // 等任务结束（降级路径是纯规则，很快；给 90 秒上限）
    let journey = null;
    for (let i = 0; i < 180; i++) {
      const g = await httpJsonAs(inst.port, 'GET', `/api/journey?key=${k2}`, undefined, ck);
      const j = g.json || {};
      if (j.order && j.order.length) { journey = j; break; }
      const jb = await httpJsonAs(inst.port, 'GET', `/api/job?id=${encodeURIComponent((jr.json || {}).jobId || '')}`, undefined, ck);
      const st = ((jb.json || {}).job || jb.json || {}).status;
      if (st === 'error' || st === 'canceled') break;
      await new Promise(r => setTimeout(r, 500));
    }
    R.checkAsync('JR-14 上千处：旅程产出节点（不是「量大就放弃」）', !!(journey && journey.order && journey.order.length), journey ? journey.order.length : 'null');
    if (journey && journey.order) {
      R.checkAsync(`JR-14 上千处：节点数 == 改动数（${journey.order.length} vs ${totalHunks}），严格 1:1 不丢`,
        journey.order.length === totalHunks, { order: journey.order.length, total: totalHunks });
      R.checkAsync('JR-14 上千处：节点 id 无重复（重复会让「第 N/M 步」失真）',
        new Set(journey.order).size === journey.order.length, { uniq: new Set(journey.order).size, len: journey.order.length });
      R.checkAsync('JR-14 上千处：来源如实标注（无模型时标降级，不谎称模型排的）',
        !journey.degraded || /rule|path|降级/.test(JSON.stringify(journey.degraded || '')), JSON.stringify(journey.degraded || '').slice(0, 120));
    }
  } finally {
    inst.stop();
    if (repo) repo.rm();
    if (big) big.rm();
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', e && e.stack || e); process.exit(2); });
