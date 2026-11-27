// tests/checks/c26-suppressed.js —— 自动复核过滤（AQA-02）
//
// 用户口径（2026-11-26）：「上下文缺失的不要作为问题呈现，但过滤必须可查」。
// 实现是给发现打 `suppressed` 标记（不删数据），随之而来两个极易错的点，本用例专门钉住：
//   ① 契约白名单会把新字段静默丢掉 —— 那样「过滤」变成「删除」，再也查不回来；
//   ② 统计口径如果不排除 suppressed，界面会出现「说有 10 条、列表只有 6 条」的错位。
'use strict';
const path = require('path');
const H = require('../lib/harness');
const { APP } = H;
const R = H.createRunner('自动复核过滤（AQA-02 标记保留 / 统计口径）');
R.begin();

const contract = require(path.join(APP, 'src/core/contract.js'));
const { validateFinding, findingsSummary, ensureStoreShape } = contract;

const base = {
  hunkId: 'a1b2c3d4', severity: 'major', category: 'bug', confidence: 'low',
  title: '缺列没补', description: '本迁移没有建该列', evidence: '', suggestion: ''
};

try {
  // ---------- 1. 契约：suppressed 必须被保留并规范化 ----------
  const kept = validateFinding(Object.assign({}, base, {
    suppressed: { by: 'auto-verify', reason: 'refuted', rule: 'R1-COUNTER-HIT', note: '后续迁移已补列', at: '2026-11-27T00:00:00Z' }
  }));
  R.check('AQA-02 契约保留 suppressed（不是白名单外的字段，不会被静默丢掉）',
    !!kept && !!kept.suppressed && kept.suppressed.by === 'auto-verify', JSON.stringify(kept && kept.suppressed));
  R.check('AQA-02 契约保留过滤原因与复核结论（可查：refuted + 规则 + 结论原文）',
    !!kept && kept.suppressed.reason === 'refuted' && kept.suppressed.rule === 'R1-COUNTER-HIT' && kept.suppressed.note === '后续迁移已补列',
    JSON.stringify(kept && kept.suppressed));

  const bad = validateFinding(Object.assign({}, base, { suppressed: { by: 'auto-verify', reason: 'whatever', note: 123 } }));
  R.check('AQA-02 非法 reason 归一为 unverified（不因为脏数据把发现整条拒收）',
    !!bad && bad.suppressed && bad.suppressed.reason === 'unverified' && bad.suppressed.note === '123',
    JSON.stringify(bad && bad.suppressed));

  const none = validateFinding(base);
  R.check('AQA-02 老产物（无 suppressed）不受影响：字段为 undefined，发现照常保留',
    !!none && none.suppressed === undefined && none.title === '缺列没补', JSON.stringify(none && none.suppressed));

  // ---------- 2. 统计口径：过滤掉的不计入待处理，但要单独可查 ----------
  const store = ensureStoreShape({
    findings: {
      h1: [
        validateFinding(Object.assign({}, base, { title: '正常发现' })),
        validateFinding(Object.assign({}, base, {
          title: '被反证',
          suppressed: { by: 'auto-verify', reason: 'refuted', rule: 'R1-COUNTER-HIT', note: '后续迁移已补列' }
        })),
        validateFinding(Object.assign({}, base, {
          title: '证据不足',
          suppressed: { by: 'auto-verify', reason: 'unverified', rule: 'R2-PREMISE-UNVERIFIED', note: '搜不到调用点' }
        }))
      ]
    }
  });
  const sum = findingsSummary(store);
  R.check('AQA-02 统计只算「呈现中」的（total=1，不是 3）', sum.total === 1, JSON.stringify({ total: sum.total }));
  R.check('AQA-02 按严重度计数不含被过滤的（major=1）', sum.bySeverity.major === 1, JSON.stringify(sum.bySeverity));
  R.check('AQA-02 待处理数不含被过滤的（open=1）', sum.open === 1, JSON.stringify({ open: sum.open }));
  R.check('AQA-02 被过滤的单独可查：suppressed=2，其中反证 1',
    sum.suppressed === 2 && sum.suppressedRefuted === 1, JSON.stringify({ s: sum.suppressed, r: sum.suppressedRefuted }));
  R.check('AQA-02 被过滤的明细没丢（suppressedAll 里带标题与原因，能展开给人看）',
    Array.isArray(sum.suppressedAll) && sum.suppressedAll.length === 2 &&
    sum.suppressedAll.every(f => f.title && f.suppressed && f.suppressed.reason),
    JSON.stringify((sum.suppressedAll || []).map(f => f.title)));
  R.check('AQA-02 主列表 all 里不含被过滤的（列表与计数不会打架）',
    sum.all.length === 1 && sum.all[0].title === '正常发现', JSON.stringify((sum.all || []).map(f => f.title)));

  // ---------- 3. 边界：全被过滤时不能报「没有问题」以外的歧义 ----------
  const onlySup = ensureStoreShape({
    findings: { h1: [validateFinding(Object.assign({}, base, {
      title: '唯一一条', suppressed: { by: 'auto-verify', reason: 'unverified' }
    }))] }
  });
  const s2 = findingsSummary(onlySup);
  R.check('AQA-02 全被过滤时：待处理 0、过滤 1（界面据此说「都因证据不足过滤了」而不是「没问题」）',
    s2.total === 0 && s2.open === 0 && s2.suppressed === 1,
    JSON.stringify({ total: s2.total, open: s2.open, suppressed: s2.suppressed }));
} catch (e) {
  R.check('用例未抛异常', false, (e && e.message) || String(e));
}

const fail = R.done();
process.exit(fail ? 1 : 0);
