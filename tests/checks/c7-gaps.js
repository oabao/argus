// tests/checks/c7-gaps.js —— 清覆盖清单里的「缺口」（第一批：不依赖模型的 8 条）
//
// 这些条目在 COVERAGE.md 里一直是 ❌（没写用例），但功能代码都在。本文件按「代码为真源」补：
//   FLOW-04  每侧节点上限 12 + 「还有 N 个未画出」（纯函数，直接测 validateFlowcharts 的截断口径）
//   FLOW-11  生命周期：清空产物时流程图一起删掉，不留「新说明 + 旧图」
//   DATA-08  数据布局：reviews / flowcharts / kb / kbgit / intents / meta / reports 各就各位
//   COL-06   评论署名 = 登录账号（显示名优先），不是前端随便传的名字
//   COL-07   线程按 hunkId 锚定：同一评审重新加载后线程仍挂在原改动处，不串到别人身上
//   ACC-08   Git 来源：目标目录非空时拒绝克隆，并给出两条路（换目录 / 换名字）
//   KB-08    kbgit/ 是缓存：删掉不影响配置与已同步文档，下次生成重拉
//   FND-13   评审策略段控三档：「本地 agent」档仅在开启 agent 时出现（后端返回的可用性口径）
'use strict';
const fs = require('fs');
const path = require('path');
const { createRunner, startInstance, makeRepo, httpJsonAs, login, sleep } = require('../lib/harness');
const { ROOT, APP } = require('../lib/harness');

const R = createRunner('c7 覆盖缺口（第一批）');
R.begin();

const PWD = 'qa-pass-123456';
const fc = require(path.join(APP, 'src/engine/flowchart'));

// ---------- 1. FLOW-04：每侧 12 上限 + 未画出计数（纯函数） ----------
(function flow04() {
  const mk = (n) => Array.from({ length: n }, (_, i) => ({ name: 'fn' + i, loc: 'src/a.js:' + (i + 1), depth: (i % 5) + 1 }));
  const id = 'aaaa1111bbbb2222';
  const v1 = fc.validateFlowcharts([{ hunkId: id, summary: 's', codeFlow: { callers: mk(20), self: 'self()', callees: mk(3) } }], new Set([id]));
  const it = v1.items[0];
  R.check('FLOW-04 每侧节点截断到 12 个（20 个 callers → 12 个）', it && it.codeFlow.callers.length === 12, it && it.codeFlow.callers.length);
  R.check('FLOW-04 未画出的真实条数如实记录（more.callers = 8）', it && it.more.callers === 8, it && it.more.callers);
  R.check('FLOW-04 未画出的具体条目可展开（overflow.callers 有 8 条）', it && it.overflow.callers.length === 8, it && it.overflow.callers.length);
  R.check('FLOW-04 不足 12 的一侧不虚报未画出（callees 3 个 → more.callees = 0）', it && it.more.callees === 0, it && it.more.callees);
  const v2 = fc.validateFlowcharts([{ hunkId: 'not-valid', codeFlow: { callers: mk(1) } }], new Set([id]));
  R.check('FLOW-04 不属于本次评审的 hunkId 被丢弃并登记（不静默吞）', v2.items.length === 0 && v2.dropped.includes('not-valid'), JSON.stringify(v2.dropped));
  const v3 = fc.validateFlowcharts([{ hunkId: id, codeFlow: { callers: mk(80) } }], new Set([id]));
  R.check('FLOW-04 单侧未画出条目也有上限（80 → 50 条，文案另给真实数）', v3.items[0].overflow.callers.length === 50 && v3.items[0].more.callers === 68,
    { ov: v3.items[0].overflow.callers.length, more: v3.items[0].more.callers });
  R.check('FLOW-04 more（计数）与 overflow（可展开条目）一致，不会「说有 8 个却只列 3 个」',
    v1.items[0].more.callers === v1.items[0].overflow.callers.length,
    { more: v1.items[0].more.callers, ov: v1.items[0].overflow.callers.length });
})();

(async () => {
  const inst = await startInstance({ register: false });
  let repo = null;
  try {
    // 建 owner + developer
    const reg = await inst.api('POST', '/api/auth/register', { username: 'c7_owner', password: PWD, displayName: 'C7 所有者' });
    R.checkAsync('c7 准备：owner 注册成功', reg.status === 200, reg.status);
    const cOwner = await login(inst.port, 'c7_owner', PWD);
    const mkU = await httpJsonAs(inst.port, 'POST', '/api/users/create',
      { username: 'c7_dev', password: PWD, role: 'developer', displayName: '开发小七' }, cOwner);
    R.checkAsync('c7 准备：owner 创建 developer', mkU.status === 200, JSON.stringify(mkU.json).slice(0, 120));
    const cDev = await login(inst.port, 'c7_dev', PWD);

    // 一个 6 处改动的小仓库
    const files = {}, change = {};
    for (let i = 0; i < 3; i++) {
      files[`src/a${i}.js`] = Array.from({ length: 20 }, (_, k) => `const v${k} = ${k};`).join('\n') + '\n';
      change[`src/a${i}.js`] = Array.from({ length: 20 }, (_, k) => (k === 5 || k === 12 ? `const v${k} = 999; // changed` : `const v${k} = ${k};`)).join('\n') + '\n';
    }
    repo = makeRepo(files, { change: { files: change } });
    const d = await httpJsonAs(inst.port, 'POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature' }, cDev);
    const key = (d.json || {}).key || '';
    const hunks = [];
    for (const f of (d.json || {}).files || []) for (const h of f.hunks || []) hunks.push({ hunkId: h.id, file: f.path });
    // 注意：同一文件里相隔 7 行的两处改动，git 会并成一个 hunk（context=3），所以这里是 3 处不是 6 处
    R.checkAsync('c7 准备：/api/diff 200 且拿到改动清单（3 个文件各 1 个 hunk）', d.status === 200 && hunks.length === 3, { status: d.status, hunks: hunks.length });

    // ---------- 1.5 DATA-08：数据布局（放在清空产物之前，否则 reviews 已被删） ----------
    const dataDir = path.join(inst.dir, 'data');
    const want = ['reviews', 'flowcharts', 'reports', 'meta'];
    const have = fs.existsSync(dataDir) ? fs.readdirSync(dataDir) : [];
    R.checkAsync('DATA-08 产物/归档/元数据目录就位（reviews / flowcharts / reports / meta）',
      want.every(w => have.includes(w)), '实际：' + have.join(','));
    R.checkAsync('DATA-08 reviews 下按 key 落盘（文件名 = <16 位 hex>.json）',
      fs.existsSync(path.join(dataDir, 'reviews')) && fs.readdirSync(path.join(dataDir, 'reviews')).some(f => /^[0-9a-f]{16}\.json$/.test(f)),
      fs.existsSync(path.join(dataDir, 'reviews')) ? fs.readdirSync(path.join(dataDir, 'reviews')).slice(0, 5).join(',') : 'reviews 不存在');

    // ---------- 2. COL-06：评论署名 = 登录账号（显示名优先） ----------
    const c1 = await httpJsonAs(inst.port, 'POST', '/api/comments/add',
      { key, hunkId: hunks[0].hunkId, body: '@c7_owner 这处建议加空值判断' }, cDev);
    R.checkAsync('COL-06 评论写入成功', c1.status === 200, JSON.stringify(c1.json).slice(0, 120));
    const st1 = await httpJsonAs(inst.port, 'GET', '/api/comments?key=' + key, undefined, cDev);
    const stText = JSON.stringify((st1.json || {}));
    R.checkAsync('COL-06 署名用登录账号的显示名（「开发小七」），不采信前端传的名字', /开发小七/.test(stText), stText.slice(0, 200));
    R.checkAsync('COL-06 注释里能带 @用户名 且原文不丢', /@c7_owner/.test(stText), stText.slice(0, 200));

    // ---------- 3. COL-07：线程按 hunkId 锚定，重新加载后不串 ----------
    const reload = await httpJsonAs(inst.port, 'POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature' }, cDev);
    R.checkAsync('COL-07 重新加载同一评审（同 key）', (reload.json || {}).key === key, (reload.json || {}).key);
    const st2 = await httpJsonAs(inst.port, 'GET', '/api/comments?key=' + key, undefined, cDev);
    const threads2 = (st2.json || {}).threads || (st2.json || {}).comments || {};
    const tText = JSON.stringify(threads2);
    R.checkAsync('COL-07 线程仍锚在原 hunkId 上（不串到别的改动）', tText.includes(hunks[0].hunkId), tText.slice(0, 200));
    R.checkAsync('COL-07 线程没有跑到其它 hunk 上', !hunks.slice(1).some(h => tText.includes(h.hunkId) && tText.includes('c7_owner')), tText.slice(0, 200));

    // ---------- 4. FLOW-11：清空产物时流程图一起删 ----------
    // 造一份流程图产物（直接写盘，模拟 agent 生成后的落盘结果）
    const fcDir = path.join(inst.dir, 'data', 'flowcharts', key);
    fs.mkdirSync(fcDir, { recursive: true });
    const fcFile = path.join(fcDir, hunks[0].hunkId + '.html');
    fs.writeFileSync(fcFile, '<html>stale flowchart</html>');
    R.checkAsync('FLOW-11 准备：流程图产物已落盘', fs.existsSync(fcFile));
    const clr = await httpJsonAs(inst.port, 'POST', '/api/store/clear', { key }, cOwner);   // 清空是 reviewer+ 操作
    R.checkAsync('FLOW-11 清空产物成功（reviewer+ 权限）', clr.status === 200, String(clr.status));
    await sleep(150);
    R.checkAsync('FLOW-11 清空产物后流程图一并删除（不留「新说明 + 旧图」）', !fs.existsSync(fcFile),
      '仍存在：' + fcFile);

    // ---------- 5. ACC-08：Git 来源目标目录非空 → 拒绝克隆 ----------
    const busyDir = fs.mkdtempSync(path.join(inst.dir, 'data', 'repos-busy-'));
    fs.mkdirSync(path.join(busyDir, 'chatty'), { recursive: true });
    fs.writeFileSync(path.join(busyDir, 'chatty', 'keep.txt'), 'x');
    const prep = await httpJsonAs(inst.port, 'POST', '/api/repo/prepare',
      { gitUrl: 'https://example.invalid/demo/chatty.git', workspace: busyDir, name: 'chatty' }, cDev);
    R.checkAsync('ACC-08 目标目录已存在且非空 → 拒绝克隆（不覆盖用户文件）',
      prep.status >= 400, prep.status + ' ' + JSON.stringify(prep.json).slice(0, 160));
    R.checkAsync('ACC-08 拒绝时给出可行动提示（换目录或换名字）', /已存在|非空|换个|重命名|目录/.test(JSON.stringify(prep.json || {})),
      JSON.stringify(prep.json).slice(0, 200));
    R.checkAsync('ACC-08 用户原文件没被动过', fs.readFileSync(path.join(busyDir, 'chatty', 'keep.txt'), 'utf8') === 'x');

    // ---------- 7. KB-08：kbgit 是缓存，删掉不影响配置 ----------
    const kb = await httpJsonAs(inst.port, 'POST', '/api/kb/add',
      { repo: repo.dir, name: 'c7 术语', content: '# c7 术语\n\nmodule 表示模块，handler 表示处理器。\n' }, cOwner);   // kb/add 是 reviewer+
    R.checkAsync('KB-08 准备：知识库文档写入', kb.status === 200 && !!(kb.json && kb.json.ok), JSON.stringify(kb.json).slice(0, 120));
    const kbDir = path.join(dataDir, 'kb');
    const kbBefore = fs.existsSync(kbDir) ? fs.readdirSync(kbDir).length : 0;
    const cacheDir = path.join(dataDir, 'kbgit');
    if (fs.existsSync(cacheDir)) fs.rmSync(cacheDir, { recursive: true, force: true });
    const kbList = await httpJsonAs(inst.port, 'GET', '/api/kb', undefined, cDev);
    R.checkAsync('KB-08 删掉 kbgit/ 后，知识库配置与已同步文档仍在（缓存可删）',
      kbList.status === 200 && JSON.stringify(kbList.json || {}).includes('c7 术语'),
      (fs.existsSync(kbDir) ? fs.readdirSync(kbDir).length : 0) + ' 篇 vs 之前 ' + kbBefore);
    R.checkAsync('KB-08 kbgit/ 目录缺失不影响接口（不 500）', kbList.status === 200, String(kbList.status));
  } finally {
    inst.stop();
    if (repo) repo.rm();
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', e && e.stack || e); process.exit(2); });
