// tests/lib/report.js —— 测试报告渲染（Markdown + JSON）
// 每次发版前必须产出一份：tests/reports/v<版本>-<时间戳>.md 与同名 .json，
// 并把最新一份写成 latest.md / latest.json 供发版闸门（guards/g4）校验新鲜度。
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const REPORTS = path.join(ROOT, 'tests', 'reports');

const STATUS_ICON = { pass: '✅', fail: '❌', skip: '⏭', gap: '⚠️' };

function ensureDir() { fs.mkdirSync(REPORTS, { recursive: true }); }

// result: { version, head, dirty, startedAt, durationMs, groups:[{name,kind,ok,pass,fail,skip,failures[],out}], coverage:{total,covered,partial,gap,p0Gap[]}, verdict }
function write(result) {
  ensureDir();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const base = `v${result.version}-${stamp}`;
  const mdPath = path.join(REPORTS, base + '.md');
  const jsonPath = path.join(REPORTS, base + '.json');
  fs.writeFileSync(jsonPath, JSON.stringify(result, null, 2));
  fs.writeFileSync(mdPath, renderMarkdown(result));
  fs.writeFileSync(path.join(REPORTS, 'latest.json'), JSON.stringify(result, null, 2));
  fs.writeFileSync(path.join(REPORTS, 'latest.md'), renderMarkdown(result));
  return { mdPath, jsonPath };
}

function renderMarkdown(r) {
  const L = [];
  const okAll = r.verdict === 'pass';
  L.push(`# 测试报告 · v${r.version}`);
  L.push('');
  L.push(`- 结论：**${okAll ? '通过（可以发布）' : '不通过（禁止发布）'}**`);
  L.push(`- 提交：\`${r.head}\`${r.dirty ? '（⚠️ 工作区有未提交改动）' : ''}`);
  L.push(`- 时间：${r.startedAt} · 耗时 ${(r.durationMs / 1000).toFixed(1)}s`);
  L.push(`- 覆盖率：${r.coverage.covered}/${r.coverage.total} 已覆盖，${r.coverage.partial} 部分，${r.coverage.gap} 缺口`);
  L.push('');
  L.push('## 结果总览');
  L.push('');
  L.push('| 组 | 类型 | 结果 | 通过 | 失败 | 跳过 |');
  L.push('| --- | --- | --- | --- | --- | --- |');
  for (const g of r.groups) {
    L.push(`| ${g.name} | ${g.kind} | ${g.ok ? STATUS_ICON.pass : STATUS_ICON.fail} | ${g.pass} | ${g.fail} | ${g.skip || 0} |`);
  }
  L.push('');
  const bad = r.groups.filter(g => !g.ok);
  if (bad.length) {
    L.push('## 失败明细');
    L.push('');
    for (const g of bad) {
      L.push(`### ${g.name}`);
      L.push('');
      if (g.failures && g.failures.length) g.failures.forEach(f => L.push('- ' + f));
      else L.push('- （无结构化失败项，见下方原始输出）');
      L.push('');
      if (g.out) {
        L.push('```');
        L.push(tail(g.out, 60));
        L.push('```');
        L.push('');
      }
    }
  }
  if (r.coverage.gap > 0) {
    L.push('## 覆盖缺口');
    L.push('');
    L.push('| 编号 | 功能 | 类型 | 优先级 | 说明 |');
    L.push('| --- | --- | --- | --- | --- |');
    for (const it of r.coverage.gaps.slice(0, 60)) {
      L.push(`| ${it.id} | ${it.title} | ${it.type} | ${it.priority} | ${(it.note || '').slice(0, 60)} |`);
    }
    L.push('');
  }
  L.push('---');
  L.push('');
  L.push('复现：`node tests/run-all.js`（全量）/ `node tests/run-all.js --fast`（跳过浏览器）/ `--only=guards|matrix|ui|legacy`');
  return L.join('\n') + '\n';
}

function tail(s, n) {
  const lines = String(s || '').trimEnd().split('\n');
  return lines.slice(Math.max(0, lines.length - n)).join('\n');
}

module.exports = { write, renderMarkdown, REPORTS };
