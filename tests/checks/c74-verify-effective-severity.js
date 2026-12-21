// tests/checks/c74-verify-effective-severity.js —— 复核降级后「有效严重度」全链路一致
// 用户报障：点「复核这条」命中反例，详情显示严重度已降级（严重 → 一般），但 diff 界面的
// 「严重」数量没变。原因：verification.finalSeverity 只落在 verification 里，统计/徽章/报告
// 全按 finding.severity（原值）算。本用例锁住接口汇总、采纳评论、归档报告三处都按有效严重度。
'use strict';
const fs = require('fs');
const path = require('path');
const { startInstance, makeRepo, createRunner } = require('../lib/harness');
const R = createRunner('复核降级后的有效严重度');

(async () => {
  R.begin();
  const repo = makeRepo(
    { 'src/a.js': 'function a(){ return 1; }\n' },
    { change: { files: { 'src/a.js': 'function a(){ return 2; }\n' } } }
  );
  const inst = await startInstance();
  try {
    const d = await inst.api('POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature' });
    R.check('取到差异', d.status === 200 && !!d.json && !!d.json.key, JSON.stringify(d.json).slice(0, 120));
    const key = d.json.key;
    const id = d.json.files[0].hunks[0].id;
    const store = {
      repo: repo.dir, base: 'main', target: 'feature',
      hunks: {}, contexts: {}, threads: {}, sels: {}, comments: {},
      findings: {
        [id]: [{
          id: 'f1', hunkId: id, severity: 'major', category: 'bug', confidence: 'high',
          title: '复核命中的反例', description: '被反例推翻', evidence: '依据', suggestion: '建议',
          detectedBy: 'qa-stub', status: 'draft', createdAt: new Date().toISOString(),
          verification: { status: 'refuted', originalSeverity: 'major', finalSeverity: 'minor',
            rule: 'R1-COUNTER-HIT', severityDecision: { original: 'major', final: 'minor', decision: 'downgraded', reasons: [] } }
        }]
      },
      md: '', meta: { generatedAt: new Date().toISOString() }
    };
    const file = path.join(inst.dir, 'data', 'reviews', key + '.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(store, null, 2));

    // ① /api/diff 回显的 summary 必须按有效严重度统计
    const d2 = await inst.api('POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature' });
    const sum = (d2.json && d2.json.findings) || {};
    R.check('diff summary：降级的 major 不再计入严重', sum.bySeverity && sum.bySeverity.major === 0 && sum.bySeverity.minor === 1,
      JSON.stringify(sum));
    // 原始产物里 f.severity 仍保留 major（可追溯），不是把数据改坏
    const st = await inst.api('GET', '/api/store?key=' + key);
    const raw = ((st.json && st.json.findings && st.json.findings[id]) || [])[0] || {};
    R.check('原始发现仍保留原等级 major（可追溯）', raw.severity === 'major', JSON.stringify(raw).slice(0, 160));

    // ② 采纳：处置 summary 同样按有效严重度；生成的评论类型/正文也用降级后的等级
    const act = await inst.api('POST', '/api/findings/act', { key, hunkId: id, index: 0, action: 'adopt' });
    const s2 = (act.json && act.json.summary) || {};
    R.check('处置 summary：major=0 / minor=1', s2.bySeverity && s2.bySeverity.major === 0 && s2.bySeverity.minor === 1,
      JSON.stringify(s2.bySeverity || s2));
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    const cm = ((after.comments && after.comments[id]) || [])[0] || {};
    R.check('采纳生成的评论按「一般」而非「严重」（type=suggestion、正文【minor】）',
      cm.type === 'suggestion' && /^【minor】/.test(String(cm.body || '')),
      JSON.stringify({ type: cm.type, body: String(cm.body || '').slice(0, 40) }));

    // ③ 归档 HTML 报告：计数卡片与结论建议都按有效严重度
    const arc = await inst.api('POST', '/api/report/archive', { key });
    R.check('归档成功', arc.status === 200 && arc.json && arc.json.ok === true, JSON.stringify(arc.json).slice(0, 160));
    const list = await inst.api('GET', '/api/reports');
    const entry = ((list.json && list.json.items) || [])[0] || {};
    const repId = entry.id || (arc.json && arc.json.report && arc.json.report.id);
    const html = await inst.api('GET', '/api/report/file?id=' + encodeURIComponent(repId));
    const text = String(html.text || '');
    R.check('报告计数卡片：严重 0 / 一般 1',
      /<div class="num">0<\/div><div class="lbl">严重<\/div>/.test(text) &&
      /<div class="num">1<\/div><div class="lbl">一般<\/div>/.test(text),
      text.replace(/<style[\s\S]*?<\/style>/g, '').replace(/\s+/g, ' ').slice(0, 300));
    R.check('报告结论建议不再把已降级发现算作未处理的阻塞/严重问题',
      /可视情况合并/.test(text) && !/建议修复后合并/.test(text),
      text.replace(/<style[\s\S]*?<\/style>/g, '').replace(/\s+/g, ' ').slice(0, 200));
  } finally {
    inst.stop(); repo.rm();
  }
  process.exit(R.done() ? 1 : 0);
})();
