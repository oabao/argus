// test/finding_panel_render_test.js —— 详情面板必须说人话（不许只写「(无)」）
//
// 用户原话：「像这些就要写 agent 或模型做了哪些动作然后结果是啥，如果判断无需单独判断也要写清楚，
//           不能只写个『无』，不知道是报错还是啥」
//
// 做法：把 app.js 里那几个渲染函数抽出来，在 Node 里直接用字符串断言 ——
// 断言写「用户会看到什么字」，不写 DOM 结构细节。
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const APP = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(APP, 'public/app.js'), 'utf8');

let pass = 0, fail = 0;
const ok = (n, fn) => {
  try { fn(); pass++; console.log('  ✓ ' + n); }
  catch (e) { fail++; console.log('  ✗ ' + n + '\n      ' + (e.message || e)); }
};

// 从 app.js 里截出 fdEvHtml / fdSearchStateHtml / fdTimelineHtml 三个函数和一个常量，
// 拼成可直接执行的模块（避免为一个纯函数起浏览器）。
function loadRenderers() {
  const grab = (name) => {
    const i = SRC.indexOf('function ' + name);
    assert.ok(i > 0, '在 app.js 里找不到 ' + name);
    let depth = 0, j = SRC.indexOf('{', i);
    const start = j;
    for (; j < SRC.length; j++) {
      if (SRC[j] === '{') depth++;
      else if (SRC[j] === '}') { depth--; if (depth === 0) break; }
    }
    return SRC.slice(i, j + 1);
  };
  // 按花括号配平截取 const XXX = { ... };（不能靠找 '\n  }'，嵌套对象会截断）
  const constOf = (name) => {
    const i = SRC.indexOf('const ' + name + ' =');
    assert.ok(i > 0, '找不到常量 ' + name);
    const open = SRC.indexOf('{', i);
    assert.ok(open > 0, name + ' 不是对象字面量');
    let depth = 0, j = open;
    for (; j < SRC.length; j++) {
      if (SRC[j] === '{') depth++;
      else if (SRC[j] === '}') { depth--; if (depth === 0) break; }
    }
    return SRC.slice(i, j + 1) + ';';
  };
  const code = `
    const esc = (s) => String(s == null ? '' : s)
      .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    ${constOf('FD_SEARCH_TEXT')}
    ${constOf('FD_PHASE_LABEL')}
    ${grab('fdSearchStateHtml')}
    ${grab('fdEvHtml')}
    ${grab('fdTimelineHtml')}
    module.exports = { fdEvHtml, fdTimelineHtml, fdSearchStateHtml };
  `;
  const Module = require('module');
  const m = new Module('renderers');
  m._compile(code, 'renderers.js');
  return m.exports;
}

const R = loadRenderers();
const plain = (h) => String(h).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

console.log('== ③ 反例搜索 / ④ 复现证据：六态各有明确说法 ==');

ok('R1 「查过没找到」显示「已搜索，未找到」，并列出搜过的范围', () => {
  const t = plain(R.fdEvHtml([], 'counter', { state: 'searched_none', why: '搜了同目录迁移', queries: [{ pattern: 'addColumn', scope: '全仓库' }] }));
  assert.ok(/已搜索，未找到/.test(t), '应显示「已搜索，未找到」，实际：' + t);
  assert.ok(/addColumn/.test(t), '要能看到搜了什么');
});

ok('R2 「没查」显示「未执行」，且明确说「不代表查过没找到」', () => {
  const t = plain(R.fdEvHtml([], 'counter', { state: 'not_attempted' }));
  assert.ok(/未执行/.test(t), '应显示「未执行」，实际：' + t);
  assert.ok(/不代表查过没找到/.test(t), '要把这个区别说清楚，否则用户还是会误解');
});

ok('R3 「不适用」显示理由（不是空白）', () => {
  const t = plain(R.fdEvHtml([], 'support', { state: 'not_applicable', why: '纯文案改动，没有可复现的行为' }));
  assert.ok(/不适用/.test(t));
  assert.ok(/纯文案改动/.test(t), '必须把理由显示出来');
});

ok('R4 「搜索失败」显示失败原因（用户能区分报错与「没找到」）', () => {
  const t = plain(R.fdEvHtml([], 'counter', { state: 'tool_error', why: 'rg 退出码 2：路径不存在' }));
  assert.ok(/搜索失败/.test(t), '应显示「搜索失败」，实际：' + t);
  assert.ok(/路径不存在/.test(t));
});

ok('R5 「无法执行」说明是能力边界，不是没查', () => {
  const t = plain(R.fdEvHtml([], 'support', { state: 'blocked', why: '需要运行时信息，平台不执行' }));
  assert.ok(/无法执行/.test(t));
  assert.ok(/平台不执行/.test(t));
});

ok('R6 任何状态下都不再出现光秃秃的「（无）」', () => {
  const states = ['searched_none', 'not_attempted', 'not_applicable', 'tool_error', 'blocked', 'found'];
  for (const s of states) {
    const t = plain(R.fdEvHtml([], 'counter', { state: s, why: 'x', queries: [{ pattern: 'p', scope: 's' }] }));
    assert.ok(!/^（无）$/.test(t) && !/^(无)$/.test(t), '状态 ' + s + ' 渲染成了「无」：' + t);
    assert.ok(t.length > 3, '状态 ' + s + ' 渲染为空：' + t);
  }
});

ok('R7 老产物（完全没有 search 对象）也要说清楚，不能只说「无」', () => {
  const t = plain(R.fdEvHtml([], 'counter', null));
  assert.ok(/没有留下记录/.test(t) || /旧版本/.test(t), '应说明是旧产物，实际：' + t);
});

console.log('\n== 证据命令：模型自述的必须显著区分 ==');

ok('R8 模型自述的命令标「平台未执行」', () => {
  const t = plain(R.fdEvHtml([{ text: '别处已补', source: 'db/002.sql:8', cmd: 'rg addColumn', output: 'x', origin: 'model' }], 'counter', { state: 'found' }));
  assert.ok(/模型自述，平台未执行/.test(t), '模型编的命令必须标注，实际：' + t);
});

ok('R9 agent 真实执行的命令不加警告字样', () => {
  const t = plain(R.fdEvHtml([{ text: '别处已补', source: 'db/002.sql:8', cmd: 'rg addColumn', output: 'x', origin: 'agent' }], 'counter', { state: 'found' }));
  assert.ok(/rg addColumn/.test(t));
  assert.ok(!/平台未执行/.test(t), '真实执行的命令不该被标成未执行');
});

console.log('\n== ⑧ 审查时间线 ==');

ok('R10 时间线按时间显示，含动作与输出', () => {
  const tl = [
    { at: '2026-12-06T02:16:30.000Z', phase: 'rule', actor: 'rule-engine', action: '平台规则判定', output: 'blocker → major（命中 R2-PREMISE-UNVERIFIED）', ok: true, ms: 12 },
    { at: '2026-12-06T02:16:31.000Z', phase: 'challenge', actor: 'verifier-agent', action: '询问复核方（本地 agent，可读仓库）', output: '结论 need_confirm', ok: true, ms: 18400 }
  ];
  const t = plain(R.fdTimelineHtml(tl));
  assert.ok(/02:16:30/.test(t), '要显示时刻');
  assert.ok(/平台规则判定/.test(t));
  assert.ok(/blocker → major/.test(t), '定级变化要能看到');
});

ok('R11 时间线里的错误必须显示原文（不能吞）', () => {
  const tl = [{ at: '2026-12-06T02:16:49.000Z', phase: 'error', actor: 'verifier-agent', action: '询问复核方', ok: false, error: 'ECONNREFUSED 127.0.0.1:8790' }];
  const t = plain(R.fdTimelineHtml(tl));
  assert.ok(/ECONNREFUSED/.test(t), '错误原文必须显示，实际：' + t);
});

ok('R12 没有时间线时说明是旧产物，不伪造内容', () => {
  const t = plain(R.fdTimelineHtml(null));
  assert.ok(/没有留下过程记录/.test(t));
  assert.ok(/旧版本产物/.test(t));
});

ok('R12b 时间线能展开看「提示词原文 / 返回原文 / agent 内部动作」', () => {
  const tl = [{
    at: '2026-12-06T02:16:31.000Z', phase: 'challenge', actor: 'verifier-agent',
    action: '询问复核方（本地 agent，可读仓库）', output: '结论 confirmed', ok: true, ms: 18400,
    prompt: '你是一名独立的复核者……【双向举证，缺一不可】A. 反例（counter）……',
    answer: '{"status":"confirmed","note":"确认存在缺少校验"}',
    trace: ['[Claude] Grep checkRole', '[Claude] Read auth/guard.js:40-60']
  }];
  const html = R.fdTimelineHtml(tl);
  const t = plain(html);
  assert.ok(/查看发给复核方的提示词原文/.test(t), '缺少「查看提示词原文」入口，实际：' + t.slice(0, 200));
  assert.ok(/你是一名独立的复核者/.test(t), '提示词正文要能展开看到');
  assert.ok(/查看复核方返回原文/.test(t), '缺少「查看返回原文」入口');
  assert.ok(/status.*confirmed/.test(t), '返回原文要能看到');
  assert.ok(/agent 内部动作/.test(t), '缺少 agent 内部动作区');
  assert.ok(/Grep checkRole/.test(t), 'agent 具体做了什么要能看到');
  assert.ok(/Read auth\/guard\.js/.test(t), 'agent 读了哪个文件要能看到');
});

ok('R12d 能看到工具完整入参与返回（复核「搜到了什么」）', () => {
  const tl = [{
    at: '2026-12-06T02:16:31.000Z', phase: 'challenge', actor: 'verifier-agent', action: '询问复核方', ok: true,
    toolTrace: [
      { name: 'Grep', input: '{"pattern":"checkRole"}', result: 'auth/guard.js:42 命中', status: 'ok' },
      { name: 'Read', input: '{"file_path":"a.js"}', result: 'path not found', status: 'error' }
    ]
  }];
  const t = plain(R.fdTimelineHtml(tl));
  assert.ok(/工具完整调用记录/.test(t), '缺少工具调用记录区');
  assert.ok(/2 次/.test(t), '要显示调用次数');
  assert.ok(/Grep/.test(t) && /checkRole/.test(t), '入参要能看到');
  assert.ok(/guard\.js:42 命中/.test(t), '返回内容要能看到');
  assert.ok(/（失败）/.test(t), '失败的工具调用要标出来');
});

ok('R12e 被裁剪时要显示裁剪说明', () => {
  const tl = [{ at: '2026-12-06T02:16:31.000Z', phase: 'challenge', ok: true, action: '问',
    trimmed: true, trimNote: '时间线已按体积上限裁剪（省略约 180K 字符）' }];
  const t = plain(R.fdTimelineHtml(tl));
  assert.ok(/已按体积上限裁剪/.test(t), '裁剪说明必须显示，否则用户以为看到的是全文');
});

ok('R12c 模型直连时没有 agent 动作区（不编造）', () => {
  const tl = [{ at: '2026-12-06T02:16:31.000Z', phase: 'challenge', actor: 'verifier-model', action: '询问复核方', ok: true, prompt: 'x'.repeat(120), answer: '{}' }];
  const t = plain(R.fdTimelineHtml(tl));
  assert.ok(!/agent 内部动作/.test(t), '模型没有内部动作，不能显示这一块');
  assert.ok(/查看发给复核方的提示词原文/.test(t), '提示词仍要能看');
});

console.log('\n== 面板整体 ==');

ok('R13 面板导航包含「⑧ 审查时间线」，且在最后', () => {
  const i = SRC.indexOf("['timeline', '⑧ 审查时间线']");
  assert.ok(i > 0, '导航里没有 ⑧ 审查时间线');
  const code = SRC.indexOf("['code', '⑦ 相关代码']");
  assert.ok(code > 0 && code < i, '⑧ 应排在 ⑦ 之后（详情最后）');
});

ok('R14 有降级横幅（agent 不可用时提示「未执行仓库取证」）', () => {
  assert.ok(/本次复核未执行仓库取证/.test(SRC), '缺少降级横幅');
  assert.ok(/证据强度有限/.test(SRC), '要说明证据强度，否则用户会当成完整结论');
});

ok('R15 「实际执行的命令」这个说法只在 origin=agent 时出现', () => {
  assert.ok(/复核方实际执行的只读命令/.test(SRC), '缺少真实命令的展示');
  assert.ok(/模型自述的命令（平台未执行/.test(SRC), '缺少模型自述命令的区分展示');
  assert.ok(/本次复核未执行命令/.test(SRC), '没有命令时也要说清楚，不能什么都不显示');
});

ok('R16 ⑤ 前提清单区分「已复核但没有前提」与「未复核」', () => {
  assert.ok(/不依赖文件之外的事实/.test(SRC), '缺少「复核了但没有前提」的说法');
  assert.ok(/还没有经过复核/.test(SRC), '缺少「未复核」的说法');
});

ok('R17 复核降级后，徽章/清单/筛选按有效严重度算（原判等级仍可追溯）', () => {
  const grabFn = (name) => {
    const i = SRC.indexOf('function ' + name);
    assert.ok(i > 0, '找不到函数 ' + name);
    let depth = 0, j = SRC.indexOf('{', i);
    for (; j < SRC.length; j++) {
      if (SRC[j] === '{') depth++;
      else if (SRC[j] === '}') { depth--; if (depth === 0) break; }
    }
    return SRC.slice(i, j + 1);
  };
  const H = new Function(`
    const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
    const SEV_RANK = { blocker: 0, major: 1, minor: 2, info: 3 };
    const SEV_LABEL = { blocker: '阻塞', major: '严重', minor: '一般', info: '提示' };
    ${grabFn('effectiveSev')}
    ${grabFn('sevOrigTip')}
    return { effectiveSev, sevOrigTip };
  `)();
  assert.strictEqual(H.effectiveSev({ severity: 'major', verification: { finalSeverity: 'minor' } }), 'minor',
    '复核命中反例降一档后，有效严重度应为降级后的等级');
  assert.strictEqual(H.effectiveSev({ severity: 'blocker', verification: { finalSeverity: 'major' } }), 'major');
  assert.strictEqual(H.effectiveSev({ severity: 'minor', verification: { finalSeverity: 'blocker' } }), 'minor',
    '异常数据也不许借复核升级');
  assert.strictEqual(H.effectiveSev({ severity: 'major' }), 'major', '没有复核结果时按原等级');
  assert.ok(/原判：严重/.test(H.sevOrigTip({ severity: 'major', verification: { finalSeverity: 'minor' } })),
    '降级后的标签要能悬停看到原判等级');
  assert.strictEqual((SRC.match(/for \(const f of open\) \{ const s = effectiveSev\(f\); if \(counts\[s\] !== undefined\) counts\[s\]\+\+; \}/g) || []).length, 2,
    'diff 风险徽章与发现清单两处计数都必须按有效严重度');
  assert.ok(/SEV_ORDER\.find\(s => fs\.some\(x => effectiveSev\(x\) === s\)\)/.test(SRC),
    'diff 行右缘着色必须按有效严重度');
  assert.ok(/!state\.sevFilter \|\| effectiveSev\(x\.f\) === state\.sevFilter/.test(SRC),
    '发现清单筛选必须按有效严重度');
});

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
