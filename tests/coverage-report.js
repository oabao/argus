#!/usr/bin/env node
// tests/coverage-report.js —— 由 tests/coverage.json 生成人读版覆盖清单 tests/COVERAGE.md
//
//   node tests/coverage-report.js
//
// 设计约束：
//   · 幂等：不写时间戳、不写绝对路径，重复跑输出逐字节一致（便于 review diff）
//   · 先校验再渲染：编号重复、cases 指向不存在的文件、status/type 非法、covered 却没 cases，
//     全部列进报告末尾「清单校验」；有硬错误时进程退出码为 1（软错误只提示）
//   · 只读 coverage.json，不猜任何条目
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'tests', 'coverage.json');
const OUT = path.join(ROOT, 'tests', 'COVERAGE.md');

const STATUS = {
  covered: { icon: '✅', label: '已覆盖' },
  partial: { icon: '⚠️', label: '部分' },
  gap: { icon: '❌', label: '缺口' },
  manual: { icon: '🔧', label: '人工' }
};
const STATUS_ORDER = ['covered', 'partial', 'gap', 'manual'];
const PRIORITY_ORDER = ['P0', 'P1', 'P2'];
const TYPE_ORDER = ['功能', 'UI布局', '准确性', '健壮性', '安全', '兼容', '发布'];

function die(msg) {
  console.error(msg);
  process.exit(1);
}

if (!fs.existsSync(SRC)) die('找不到数据源：' + path.relative(ROOT, SRC));
let data;
try {
  data = JSON.parse(fs.readFileSync(SRC, 'utf8'));
} catch (e) {
  die('coverage.json 不是合法 JSON：' + e.message);
}
const items = Array.isArray(data.items) ? data.items : [];
if (!items.length) die('coverage.json 里没有 items');

// ---------- 校验 ----------
const errors = [];
const warns = [];
const seen = new Map();
const missingFiles = [];

for (const it of items) {
  const id = it.id || '(无编号)';
  if (!it.id) errors.push('有条目缺 id');
  if (seen.has(id)) errors.push(`编号重复：${id}`);
  seen.set(id, true);

  if (!STATUS[it.status]) errors.push(`${id}：status 非法（${it.status}）`);
  if (!TYPE_ORDER.includes(it.type)) warns.push(`${id}：type 不在约定集合内（${it.type}）`);
  if (!PRIORITY_ORDER.includes(it.priority)) warns.push(`${id}：priority 不在 P0/P1/P2 内（${it.priority}）`);
  if (!it.area) errors.push(`${id}：缺 area`);
  if (!it.title) errors.push(`${id}：缺 title`);

  const cases = Array.isArray(it.cases) ? it.cases : [];
  for (const c of cases) {
    const f = String(c).split('#')[0];
    if (!fs.existsSync(path.join(ROOT, f))) {
      missingFiles.push(`${id} → ${c}`);
    }
  }
  if (it.status === 'covered' && !cases.length) {
    errors.push(`${id}：status=covered 但 cases 为空（属于虚标）`);
  }
  if (cases.length && it.status === 'gap') {
    warns.push(`${id}：status=gap 但已有 cases，请确认是否应改为 covered/partial`);
  }
}
if (missingFiles.length) errors.push(...missingFiles.map(x => '用例文件不存在：' + x));

// ---------- 统计 ----------
// 与 tests/run-all.js 同口径：有 cases 且文件都存在，才算「有可用用例」
const usableCases = (it) => {
  const cases = Array.isArray(it.cases) ? it.cases : [];
  return cases.length > 0 && cases.every(c => fs.existsSync(path.join(ROOT, String(c).split('#')[0])));
};
const stat = (list) => {
  const s = { total: list.length, covered: 0, partial: 0, gap: 0, manual: 0, p0gap: 0 };
  for (const it of list) {
    s[it.status] = (s[it.status] || 0) + 1;
    if (it.priority === 'P0' && !usableCases(it)) s.p0gap++;
  }
  return s;
};
const all = stat(items);
// P0 缺口口径与 tests/run-all.js 保持一致：没有可用 cases 且优先级 P0
const p0Blocking = items.filter(it => it.priority === 'P0' && !usableCases(it));
// P0 里「有用例但仍 partial」的：不阻断发版，但必须让读报告的人知情
const p0Partial = items.filter(it => it.priority === 'P0' && usableCases(it) && it.status === 'partial');
const p0Runnable = items.filter(it => it.priority === 'P0' && usableCases(it)).length;
// run-all 只看「有没有可用 cases」，不看声明的 status（manual 无 cases 也会被算成缺口）
const runnable = items.filter(usableCases).length;
const runAllPartial = items.filter(it => usableCases(it) && it.status === 'partial').length;

// 分组顺序：按 area 在 items 中首次出现的顺序（尊重人工编排）
const areas = [];
for (const it of items) if (!areas.includes(it.area)) areas.push(it.area);
const byArea = new Map(areas.map(a => [a, items.filter(i => i.area === a)]));

const byType = TYPE_ORDER.filter(t => items.some(i => i.type === t))
  .map(t => [t, items.filter(i => i.type === t)]);

// ---------- 渲染 ----------
const esc = (s) => String(s == null ? '' : s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const pct = (n, d) => (d ? Math.round((n / d) * 100) : 0) + '%';
const statCells = (s) => `${s.total} | ${s.covered} | ${s.partial} | ${s.gap} | ${s.manual} | ${s.p0gap}`;

const L = [];
const p = (s = '') => L.push(s);

p('# 功能覆盖清单（人读版）');
p();
p('> 本文件由 `tests/coverage-report.js` 从 `tests/coverage.json` 生成，**不要手改**。');
p('> 改清单 = 改 `coverage.json`，然后跑 `node tests/coverage-report.js`。');
p();
p('这份清单回答一个问题：**产品对用户承诺的每件事，是否都有一条能跑的用例**。');
p('条目既包括功能接口，也包括 UI 布局与「数字/口径是否正确」——后两类最容易在改动中被悄悄破坏。');
p();
p('## 总览');
p();
p(`- 条目总数：**${all.total}**`);
p(`- 已覆盖 ✅ ${all.covered}（${pct(all.covered, all.total)}） · 部分 ⚠️ ${all.partial} · 缺口 ❌ ${all.gap} · 人工 🔧 ${all.manual}`);
p(`- P0 条目 ${items.filter(i => i.priority === 'P0').length} 条：可跑 ${p0Runnable} 条（其中 ⚠️ 部分覆盖 **${p0Partial.length}** 条）、**P0 缺口 ${p0Blocking.length} 条**（阻断发版，见文末）`);
p('  注意：「P0 缺口 0」不等于「P0 全绿」——`run-all.js` 的 `p0Gaps` 只数「没有可用 cases」的条目，partial 不算缺口，但也没全验。');
p(`- 按 \`run-all.js\` 的口径（cases 非空、文件存在、**且至少一条属于「发版时真会跑」的集合**）：可跑 ${runnable} 条，不可跑 ${all.total - runnable} 条（其中部分覆盖 ${runAllPartial} 条）——`);
p('  所以终端里看到的「缺口」会比上表多，差额就是那几条 `manual`（它们没有可执行文件，属正常）。');
p();
p('| 状态 | 含义 | 判定口径 |');
p('| --- | --- | --- |');
p('| ✅ 已覆盖 | 有能跑的用例 | `cases` 指向真实存在的文件，且断言覆盖该条目 |');
p('| ⚠️ 部分 | 覆盖了一部分 | 有用例，但文档承诺的某些分支/口径没断言 |');
p('| ❌ 缺口 | 没有用例 | `cases` 为空；`note` 必须写「缺什么、谁来补」 |');
p('| 🔧 人工 | 只能人工验证 | 需要真实 agent / 系统环境 / 部署动作，自动化无意义 |');
p();
p('## 按类型');
p();
p('| 类型 | 条目 | ✅ | ⚠️ | ❌ | 🔧 | P0 缺口 |');
p('| --- | --- | --- | --- | --- | --- | --- |');
for (const [t, list] of byType) {
  p(`| ${t} | ${statCells(stat(list))} |`);
}
p(`| **合计** | ${statCells(all)} |`);
p();
p('## 按区域');
p();
p('| 区域 | 条目 | ✅ | ⚠️ | ❌ | 🔧 | P0 缺口 |');
p('| --- | --- | --- | --- | --- | --- | --- |');
for (const a of areas) {
  p(`| ${esc(a)} | ${statCells(stat(byArea.get(a)))} |`);
}
p();

for (const a of areas) {
  const list = byArea.get(a).slice().sort((x, y) => {
    const pi = PRIORITY_ORDER.indexOf(x.priority) - PRIORITY_ORDER.indexOf(y.priority);
    return pi !== 0 ? pi : String(x.id).localeCompare(String(y.id), 'en');
  });
  const s = stat(list);
  p(`## ${esc(a)}（${s.total} 条：✅${s.covered} ⚠️${s.partial} ❌${s.gap} 🔧${s.manual}）`);
  p();
  p('| 编号 | 功能 / 场景 | 类型 | 优先级 | 状态 | 用例 | 备注 |');
  p('| --- | --- | --- | --- | --- | --- | --- |');
  for (const it of list) {
    const cases = Array.isArray(it.cases) && it.cases.length
      ? it.cases.map(c => '`' + esc(c) + '`').join('<br>')
      : '—';
    const st = STATUS[it.status] || { icon: '?', label: it.status };
    p(`| ${esc(it.id)} | ${esc(it.title)} | ${esc(it.type)} | ${esc(it.priority)} | ${st.icon} ${st.label} | ${cases} | ${esc(it.note || '')} |`);
  }
  p();
}

p('## P0 缺口（阻断发版）');
p();
if (!p0Blocking.length) {
  p('当前没有 P0 缺口。');
} else {
  p('`tests/run-all.js` 的规则：**P0 条目只要有任一条没有可用用例，结论即为「不通过」**。');
  p('这是刻意的——P0 是「错了会让用户做出错误判断/丢掉安全边界」的那一档，不能靠人记得去点。');
  p();
  p('| 编号 | 功能 / 场景 | 缺什么 |');
  p('| --- | --- | --- |');
  for (const it of p0Blocking) {
    p(`| ${esc(it.id)} | ${esc(it.title)} | ${esc(it.note || '未写明缺口')} |`);
  }
  p();
  p('补法：把用例写进 `app/test/` 或 `tests/{guards,matrix,checks,ui}/`，再把文件路径填进该条目的 `cases`。');
}
p();
p('### P0 部分覆盖（不阻断发版，但需要知情）');
p();
if (!p0Partial.length) {
  p('没有 P0 条目停在 partial。');
} else {
  p('这些条目有用例、但只验了一部分。`run-all.js` 不会因此判不通过；发版前应确认「没验的那部分这次改动碰不到」。');
  p();
  p('| 编号 | 功能 / 场景 | 用例 | 还差什么 |');
  p('| --- | --- | --- | --- |');
  for (const it of p0Partial) {
    const cases = (it.cases || []).map(c => '`' + esc(c) + '`').join('<br>');
    p(`| ${esc(it.id)} | ${esc(it.title)} | ${cases} | ${esc(it.note || '未写明')} |`);
  }
}
p();

p('## 清单校验');
p();
if (!errors.length && !warns.length) {
  p('通过：编号唯一、`cases` 指向的文件全部存在、状态与 `cases` 自洽。');
} else {
  if (missingFiles.length) {
    p(`- **用例文件不存在 ${missingFiles.length} 处**（` + '`run-all.js` 会直接报出来）：');
    for (const m of missingFiles) p('  - ' + esc(m));
  }
  if (errors.length > missingFiles.length) {
    p('- **硬错误**：');
    for (const e of errors.filter(e => !e.startsWith('用例文件不存在：'))) p('  - ' + esc(e));
  }
  if (warns.length) {
    p('- **提示**（不影响发版，但建议核对）：');
    for (const w of warns) p('  - ' + esc(w));
  }
}
p();

p('## 怎么跑');
p();
p('```bash');
p('node tests/run-all.js                 # 全量（含浏览器 UI，最慢）');
p('node tests/run-all.js --fast          # 跳过浏览器，约 1 分钟');
p('node tests/run-all.js --only=guards   # 只跑某组：guards | matrix | checks | legacy | ui');
p('node tests/run-all.js --only=guards --fast   # 只跑守卫，最快的一道自检');
p('node tests/coverage-report.js         # 重新生成本文件');
p('```');
p();
p('`run-all.js` 会顺带校验本清单：`cases` 指向的文件必须存在，且 P0 缺口会让结论变成「不通过」。');
p('浏览器级用例（`app/test/ui_*.js`、`tests/ui/u*.js`）需要 playwright-core 与本地 chromium；');
p('`--fast` 会跳过它们，CI 里建议「快跑 --fast + 发版前跑全量」。');
p();
p('## 怎么加条目');
p();
p('1. 打开 `tests/coverage.json`，在对应 `area` 里加一条：');
p();
p('```json');
p('{ "id": "VIEW-99", "area": "走读视图", "title": "一句话说清用户能看到/做到什么",');
p('  "type": "功能", "priority": "P1", "status": "gap", "cases": [],');
p('  "note": "缺什么、谁来补" }');
p('```');
p();
p('2. 能写用例就先写用例，再把真实路径填进 `cases`（可带 `#小节名`）；**不要填还没落盘的文件**。');
p('3. 编号沿用「区域缩写-两位序号」（如 `VIEW-16`）；冲突就往后顺延，不要复用已废弃的编号——报告和事故复盘都按编号引用。');
p('4. 跑 `node tests/coverage-report.js` 重新生成本文件，再跑 `node tests/run-all.js --only=guards --fast` 验证。');
p();
p('约定：`status=covered` 必须有 `cases`；`status=gap` 的 `note` 必须写清缺口与责任人/补法，');
p('否则这份清单会退化成一张「看起来都覆盖了」的装饰品。');
p();

fs.writeFileSync(OUT, L.join('\n') + '\n', 'utf8');

const rel = path.relative(ROOT, OUT);
console.log(`已生成 ${rel}：${all.total} 条（✅${all.covered} ⚠️${all.partial} ❌${all.gap} 🔧${all.manual}），P0 缺口 ${p0Blocking.length} 条`);
if (errors.length) {
  console.error(`校验失败 ${errors.length} 处：`);
  for (const e of errors.slice(0, 20)) console.error('  - ' + e);
  process.exit(1);
}
if (warns.length) console.log(`提示 ${warns.length} 条（详见报告「清单校验」）`);
