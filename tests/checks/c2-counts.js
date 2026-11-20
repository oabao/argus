// tests/checks/c2-counts.js —— 发现计数三处必须一致（准确性 · ACCU-07）
// 起因：界面上有「风险徽章 / 发现面板 / 归档报告」三处都在报同一组数字。任何一处口径不同，
// 用户就会看到「面板 3 条、报告 2 条」这种自相矛盾，却没人知道该信哪个。
// 这条用例绕过模型：直接写一份产物 store，然后走真实 HTTP 接口核对三处口径。
'use strict';
const fs = require('fs');
const path = require('path');
const { startInstance, makeRepo, createRunner } = require('../lib/harness');
const R = createRunner('发现计数一致性');

const mkFinding = (id, hunkId, severity, title) => ({
  id, hunkId, severity, category: 'bug', confidence: 'high',
  title, description: '描述', evidence: '依据', suggestion: '建议',
  detectedBy: 'qa-stub', status: 'draft', createdAt: new Date().toISOString()
});

(async () => {
  R.begin();
  const repo = makeRepo(
    { 'src/a.js': 'function a(){ return 1; }\n', 'src/b.js': 'function b(){ return 1; }\n' },
    { change: { files: { 'src/a.js': 'function a(){ return 2; }\n', 'src/b.js': 'function b(){ return 3; }\n' } } }
  );
  const inst = await startInstance();
  try {
    const d = await inst.api('POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature' });
    R.check('取到差异', d.status === 200 && d.json && d.json.files && d.json.files.length === 2, JSON.stringify(d.json).slice(0, 120));
    const key = d.json.key;
    const ids = d.json.files.flatMap(f => f.hunks.map(h => h.id));
    R.check('拿到 2 个改动锚点', ids.length === 2, JSON.stringify(ids));

    // 直接落一份产物：3 条发现（1 blocker + 2 major），都挂在同一个 hunk 上
    const store = {
      repo: repo.dir, base: 'main', target: 'feature',
      hunks: {}, contexts: {}, threads: {}, sels: {}, comments: {},
      findings: {
        [ids[0]]: [mkFinding('f1', ids[0], 'blocker', '空指针'), mkFinding('f2', ids[0], 'major', '未处理异常')],
        [ids[1]]: [mkFinding('f3', ids[1], 'major', '边界缺失')]
      },
      md: '', meta: { generatedAt: new Date().toISOString() }
    };
    const file = path.join(inst.dir, 'data', 'reviews', key + '.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(store, null, 2));

    // ① 前端口径：面板/徽章都是从 /api/store 的 findings 现算的，这里照它的算法算一遍
    const st = await inst.api('GET', '/api/store?key=' + key);
    R.check('产物可读', st.status === 200 && !!st.json, String(st.status));
    const all = Object.values(st.json.findings || {}).flat();
    const bySev = { blocker: 0, major: 0, minor: 0, info: 0 };
    all.forEach(f => { if (bySev[f.severity] !== undefined) bySev[f.severity]++; });
    R.check('前端口径：total = 3', all.length === 3, String(all.length));
    R.check('前端口径：严重度合计 = total', bySev.blocker + bySev.major + bySev.minor + bySev.info === all.length, JSON.stringify(bySev));
    R.check('前端口径：blocker/major 分布正确', bySev.blocker === 1 && bySev.major === 2, JSON.stringify(bySev));

    // ② /api/diff 再把同一批发现回给前端（刷新页面走这条），条数必须一致
    const d2 = await inst.api('POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature' });
    const echo = Object.values((d2.json && d2.json.findings) || {}).flat();
    R.check('/api/diff 回显的发现条数与产物一致（刷新后不变）', echo.length === all.length, `${echo.length} vs ${all.length}`);

    // ③ 处置后：act 返回的 summary 必须与重新计算的完全一致
    const act = await inst.api('POST', '/api/findings/act', { key, hunkId: ids[0], index: 0, action: 'adopt' });
    R.check('采纳一条成功', act.status === 200 && act.json && act.json.ok !== false, JSON.stringify(act.json).slice(0, 120));
    const s2 = act.json.summary || {};
    R.check('处置接口返回 summary', !!s2.bySeverity, JSON.stringify(s2).slice(0, 120));
    R.check('处置后：total 仍是 3（不能少）', s2.total === 3, String(s2.total));
    R.check('处置后：open 降到 2', s2.open === 2, String(s2.open));
    const st2 = await inst.api('GET', '/api/store?key=' + key);
    const all2 = Object.values((st2.json || {}).findings || {}).flat();
    R.check('处置后：产物里 adopted = 1（summary 没这个字段，从产物算）',
      all2.filter(f => f.status === 'adopted').length === 1,
      JSON.stringify(all2.map(f => f.status)));
    R.check('处置后：严重度分布没被改动', s2.bySeverity && s2.bySeverity.blocker === 1 && s2.bySeverity.major === 2, JSON.stringify(s2.bySeverity));

    // ③ 归档报告：报告里的条数与面板一致
    const arc = await inst.api('POST', '/api/report/archive', { key });
    R.check('归档成功', arc.status === 200 && arc.json && arc.json.ok === true, JSON.stringify(arc.json).slice(0, 160));
    const list = await inst.api('GET', '/api/reports');
    const items = (list.json && list.json.items) || [];
    R.check('报告中心能看到这份归档', items.length === 1, String(items.length));
    const entry = items[0] || {};
    const repId = entry.id || (arc.json && arc.json.report && arc.json.report.id);
    const html = await inst.api('GET', '/api/report/file?id=' + encodeURIComponent(repId));
    R.check('报告文件可读', html.status === 200 && String(html.text || '').length > 200, String(html.status));
    const text = String(html.text || '');
    R.check('报告里出现 3 条发现的标题（一条不漏）',
      /空指针/.test(text) && /未处理异常/.test(text) && /边界缺失/.test(text));
    // 报告要把「已采纳」标出来（不是把所有条目都当待处置）
    R.check('报告里把采纳过的那条标为「已采纳」', /st-adopted/.test(text) && /已采纳/.test(text));
    R.check('报告头部「已采纳 1、已驳回 0」与处置结果一致', /已采纳\s*<b>1<\/b>/.test(text) || /已采纳\s*1/.test(text),
      text.replace(/<style[\s\S]*?<\/style>/g, '').replace(/\s+/g, ' ').slice(0, 200));
    R.check('报告里没有把采纳过的发现说成「待处置 3」', !/待处置[^0-9]{0,6}3/.test(text),
      '采纳后 open 应为 2');
  } finally {
    inst.stop(); repo.rm();
  }
  process.exit(R.done() ? 1 : 0);
})();
