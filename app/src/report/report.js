// report/report.js —— 评审报告（M5 前置）
// 三种产物：
//   buildMarkdown   = v1 兼容的 AI_REVIEW.md（只有 hunk 说明，浏览器扩展可继续消费，INV 不破坏）
//   buildReportMd   = v2 评审报告 Markdown（执行摘要/风险清单/逐文件说明/度量）
//   buildReportHtml = v2 评审报告 HTML（自包含、零依赖、可浏览器打印成 PDF —— 个人模式的 PDF 路径）
'use strict';
const { findingsSummary, commentsSummary, threadComments, effectiveSeverity } = require('../core/contract');
const path = require('path');
const { ratingMarkdown, ratingHtml } = require('./ratingReport');

const SEV_LABEL = { blocker: '阻塞', major: '严重', minor: '一般', info: '提示' };
const CAT_LABEL = {
  bug: '缺陷', security: '安全', performance: '性能', concurrency: '并发',
  style: '风格', design: '设计', test_missing: '缺测试', 'test-missing': '缺测试'
};
const STATUS_LABEL = { draft: '待处理', adopted: '已采纳', dismissed: '已驳回' };
const COMMENT_TYPE_LABEL = { blocking: '阻塞意见', suggestion: '建议', question: '提问', note: '笔记' };

// ---------- v1 兼容：AI_REVIEW.md（仅 hunk 说明） ----------
function buildMarkdown(meta, hunks, rating) {
  if (arguments.length === 1 && meta?.hunks) {
    const store = meta;
    ({ meta, hunks, rating } = store);
  }
  const lines = [
    '<!-- 由 AI 代码评审平台 v2 生成（兼容 diff-walkthrough / GitLab Diff Explainer 浏览器扩展） -->',
    `# AI 改动说明${meta ? `（${meta.base} → ${meta.target}）` : ''}\n`
  ];
  if (rating) lines.push(ratingMarkdown(rating));
  for (const [id, h] of Object.entries(hunks || {})) {
    lines.push(`### [${id}] ${h.file}`);
    lines.push(h.body + '\n');
  }
  return lines.join('\n');
}

// ---------- v2.1：讨论纪要（在线评论）+ 模型透明度附录 ----------
function commentLines(store) {
  const out = [];
  for (const [hid, list] of Object.entries((store && store.comments) || {})) {
    const ctx = (store.contexts || {})[hid];
    for (const t of threadComments(list || [])) {
      const file = (ctx && ctx.file) || t.root.file || '';
      const lines = [t.root, ...t.replies].map(c =>
        `- **${c.author}${c.via === 'ai' ? '（AI 草稿采纳）' : ''}**（${fmtDate(c.createdAt)}）：${String(c.body).replace(/\n/g, ' ')}`);
      out.push({ file, hid, resolved: t.resolved, type: t.root.type, lines, root: t.root, replies: t.replies });
    }
  }
  return out;
}
function fmtDate(iso) { return String(iso || '').slice(0, 19).replace('T', ' '); }

function commentsSectionMd(store) {
  const cs = commentLines(store);
  if (!cs.length) return '';
  const L = ['## 讨论纪要（在线评论）', ''];
  for (const c of cs) {
    L.push(`### ${c.file || c.hid} ${c.resolved ? '（已解决）' : '（讨论中）'}`);
    L.push(...c.lines);
    L.push('');
  }
  return L.join('\n');
}

function modelAppendixMd(store) {
  const meta = store.meta || {};
  const models = meta.findingsModels || (meta.findingsModel ? [meta.findingsModel] : []);
  if (!models.length) return '';
  const L = ['## 附录：模型透明度', ''];
  L.push(`- 评审模式：${meta.findingsMode === 'parallel' ? '多模型并行（相同问题跨模型合并，标注共识来源）' : '单模型'}`);
  L.push(`- 参与模型：${models.join('、')}`);
  const sum = findingsSummary(store);
  for (const m of models) {
    let n = 0, dismissed = 0;
    for (const f of sum.all) {
      if ((f.detectedBy || '').split('+').includes(m)) { n++; if (f.status === 'dismissed') dismissed++; }
    }
    L.push(`- ${m}：报告 ${n} 条（其中被人工驳回 ${dismissed} 条）`);
  }
  L.push('');
  L.push('> AI 发现仅辅助判断；采纳/驳回由评审人决定（人守门）。');
  return L.join('\n');
}

// v2 评审报告：Markdown
function buildReportMd(store) {
  const meta = store.meta || {};
  const sum = findingsSummary(store);
  const repoName = meta.repo ? path.basename(meta.repo) : (store.repo ? path.basename(store.repo) : '未知仓库');
  const mr = store.mr || null;
  const L = [];
  L.push(`# 评审报告：${repoName}${mr ? ` · MR !${mr.iid}` : ''}`);
  L.push('');
  L.push(`- 比较范围：${mr ? `MR !${mr.iid} \`${mr.sourceBranch}\` → \`${mr.targetBranch}\`` : `\`${meta.base || store.base}\` → \`${meta.target || store.target}\``}`);
  if (mr) L.push(`- MR 标题：${mr.title}${mr.webUrl ? `（${mr.webUrl}）` : ''}`);
  L.push(`- 说明模型：${meta.model || '未生成'}${meta.findingsModel && meta.findingsModel !== meta.model ? `；发现模型：${meta.findingsModel}` : ''}`);
  if (!store.rating) L.push(`- 覆盖率：${sum.total >= 0 && meta.totalHunks ? `${Math.min(100, Math.round(Object.keys(store.hunks || {}).length / meta.totalHunks * 100))}%（${Object.keys(store.hunks || {}).length}/${meta.totalHunks} 处改动有说明）` : '未生成说明'}`);
  L.push(`- 生成时间：${meta.generatedAt || store.updatedAt || new Date().toISOString()}`);
  L.push('');

  if (store.rating) {
    L.push(ratingMarkdown(store.rating));
  } else {
    L.push('## 执行摘要');
    L.push('');
    if (!sum.total) {
      L.push('未生成评审发现（或未发现问题）。');
    } else {
      L.push(`共 ${sum.total} 条 AI 评审发现：**阻塞 ${sum.bySeverity.blocker} · 严重 ${sum.bySeverity.major} · 一般 ${sum.bySeverity.minor} · 提示 ${sum.bySeverity.info}**；待处理 ${sum.open}、已采纳 ${sum.adopted}、已驳回 ${sum.dismissed}。`);
      const openBlocking = sum.all.filter(f => f.status !== 'dismissed' && (effectiveSeverity(f) === 'blocker' || effectiveSeverity(f) === 'major'));
      L.push('');
      L.push(openBlocking.length
        ? `**结论建议**：存在 ${openBlocking.length} 条未处理的阻塞/严重问题，建议修复后再合并。`
        : '**结论建议**：无未处理的阻塞/严重问题，可视情况合并。');
    }
    L.push('');

    L.push('## 风险清单');
    L.push('');
    if (sum.all.length) {
      L.push('| 严重度 | 类别 | 位置 | 问题 | 状态 |');
      L.push('|---|---|---|---|---|');
      for (const f of sum.all) {
        const file = (store.contexts && store.contexts[f.hunkId] && store.contexts[f.hunkId].file) || '';
        const sev = effectiveSeverity(f);
        L.push(`| ${SEV_LABEL[sev] || sev} | ${CAT_LABEL[f.category] || f.category} | ${file} | ${f.title} | ${STATUS_LABEL[f.status] || f.status} |`);
      }
    } else {
      L.push('（无）');
    }
    L.push('');
  }
  L.push('## 逐文件说明');
  L.push('');
  for (const [id, h] of Object.entries(store.hunks || {})) {
    L.push(`### [${id}] ${h.file}`);
    L.push(h.body);
    const fs = (store.findings || {})[id];
    if (!store.rating && fs && fs.length) {
      L.push('');
      for (const f of fs) {
        const sev = effectiveSeverity(f);
        L.push(`> **[${SEV_LABEL[sev] || sev}] ${f.title}**（${f.category} · 置信度 ${f.confidence} · ${STATUS_LABEL[f.status] || f.status}）`);
        if (f.description) L.push('> ' + f.description.split('\n').join('\n> '));
        if (f.suggestion) L.push('> 建议：' + f.suggestion.split('\n').join('\n> '));
        L.push('');
      }
    }
    L.push('');
  }
  const csMd = commentsSectionMd(store);
  if (csMd) { L.push(csMd); }
  const maMd = modelAppendixMd(store);
  if (maMd) { L.push(maMd); }
  if (store.rating) {
    L.push('## 附录：本次评级标准', '', '```json', JSON.stringify(store.rating.profileSnapshot, null, 2), '```');
  }
  return L.join('\n');
}

// ---------- v2 评审报告：自包含 HTML（可浏览器打印成 PDF） ----------
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
// 极简 Markdown 渲染：**粗体**、`代码`、换行；说明原文是受限格式，不做完整 MD（消毒原则：只输出转义文本）
function mdLite(s) {
  return esc(s)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\n/g, '<br>');
}

const SEV_CLASS = { blocker: 'sev-blocker', major: 'sev-major', minor: 'sev-minor', info: 'sev-info' };

function buildReportHtml(store, opts) {
  const meta = store.meta || {};
  const sum = findingsSummary(store);
  const repoName = meta.repo ? path.basename(meta.repo) : (store.repo ? path.basename(store.repo) : '未知仓库');
  const covered = Object.keys(store.hunks || {}).length;
  const coverPct = meta.totalHunks ? Math.min(100, Math.round(covered / meta.totalHunks * 100)) : null;
  const openBlocking = sum.all.filter(f => f.status !== 'dismissed' && (effectiveSeverity(f) === 'blocker' || effectiveSeverity(f) === 'major'));
  const verdict = !sum.total
    ? ['无发现', '未生成评审发现，或未检查出问题']
    : openBlocking.length
      ? ['建议修复后合并', `存在 ${openBlocking.length} 条未处理的阻塞/严重问题`]
      : ['可视情况合并', '无未处理的阻塞/严重问题'];
  const appTitle = (opts && opts.appTitle) || 'AI 代码评审平台';

  const sevCard = (k) => `<div class="card ${SEV_CLASS[k]}"><div class="num">${sum.bySeverity[k]}</div><div class="lbl">${SEV_LABEL[k]}</div></div>`;

  const findingRow = (f) => {
    const ctx = (store.contexts || {})[f.hunkId];
    const file = ctx ? ctx.file : '';
    const sev = effectiveSeverity(f);
    return `<div class="finding ${SEV_CLASS[sev]} ${f.status !== 'draft' ? 'st-' + f.status : ''}">
  <div class="f-head">
    <span class="sev">${SEV_LABEL[sev] || sev}</span><span class="cat">${esc(CAT_LABEL[f.category] || f.category)}</span>
    <span class="conf">置信度 ${esc(f.confidence)}</span><span class="st">${esc(STATUS_LABEL[f.status] || f.status)}</span>
  </div>
  <div class="f-title">${esc(f.title)}</div>
  <div class="f-file">${esc(file)} · ${esc(f.hunkId)}${f.detectedBy ? ` · ${esc(f.detectedBy)}` : ''}</div>
  ${f.description ? `<div class="f-desc">${mdLite(f.description)}</div>` : ''}
  ${f.suggestion ? `<div class="f-sug"><span>建议</span>${mdLite(f.suggestion)}</div>` : ''}
</div>`;
  };

  const hunkSection = ([id, h]) => {
    const fs = store.rating ? [] : (store.findings || {})[id] || [];
    return `<details class="hunk" open>
  <summary><span class="mono">${esc(id)}</span> ${esc(h.file)}${h.via === 'agent' ? ' <span class="ai">本地 agent</span>' : ''}</summary>
  <div class="hunk-body">${mdLite(h.body)}</div>
  ${fs.length ? '<div class="hunk-findings">' + fs.map(findingRow).join('') + '</div>' : ''}
</details>`;
  };

  const hunks = Object.entries(store.hunks || {});
  const mr = store.mr || null;
  const csec = commentLines(store);
  const models = meta.findingsModels || (meta.findingsModel ? [meta.findingsModel] : []);

  const commentRow = (c) => {
    const head = `<div class="cm-head"><span class="cm-author">${esc(c.root.author)}</span>` +
      `<span class="cm-type">${esc(COMMENT_TYPE_LABEL[c.root.type] || c.root.type)}</span>` +
      `<span class="cm-time">${esc(fmtDate(c.root.createdAt))}</span>` +
      (c.resolved ? '<span class="cm-resolved">已解决</span>' : '<span class="cm-open">讨论中</span>') + '</div>';
    const msgs = [c.root, ...c.replies].map(m =>
      `<div class="cm-msg${m.via === 'ai' ? ' cm-ai' : ''}"><b>${esc(m.author)}</b>${m.via === 'ai' ? ' <span class="ai">AI 草稿</span>' : ''}：${mdLite(m.body)}</div>`).join('');
    return `<div class="comment ${c.resolved ? 'resolved' : ''}"><div class="cm-file">${esc(c.file || c.hid)}</div>${head}${msgs}</div>`;
  };

  const modelRows = models.map(m => {
    let n = 0, dismissed = 0;
    for (const f of sum.all) if ((f.detectedBy || '').split('+').includes(m)) { n++; if (f.status === 'dismissed') dismissed++; }
    return `<div class="meta">· ${esc(m)}：报告 ${n} 条（被人工驳回 ${dismissed} 条）</div>`;
  }).join('');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>评审报告 · ${esc(repoName)} · ${esc(meta.base || '')} → ${esc(meta.target || '')}</title>
<style>
:root{--primary:#3B5BDB;--primary-dark:#364FC7;--ai:#7048E8;--blocker:#C92A2A;--major:#D9480F;--minor:#B08900;--info:#1971C2;
--ok:#2F9E44;--text:#212529;--muted:#5F5E5A;--bg:#F8F9FA;--panel:#FFFFFF;--border:#E5E3DC}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:13px/1.7 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif}
.wrap{max-width:900px;margin:0 auto;padding:32px 20px}
h1{font-size:20px;margin:0 0 4px}h2{font-size:16px;margin:28px 0 12px;border-bottom:1px solid var(--border);padding-bottom:6px}
.meta{color:var(--muted);font-size:12px;margin-bottom:20px}
.verdict{background:#EDF2FF;border:1px solid #BAC8FF;border-radius:10px;padding:14px 18px;display:flex;gap:16px;align-items:baseline;margin:16px 0}
.verdict b{color:var(--primary-dark);font-size:15px}
.cards{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin:16px 0}
.card{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:12px;text-align:center}
.card .num{font-size:24px;font-weight:600}
.card .lbl{font-size:12px;color:var(--muted)}
.sev-blocker .num{color:var(--blocker)}.sev-major .num{color:var(--major)}.sev-minor .num{color:var(--minor)}.sev-info .num{color:var(--info)}
.finding{background:var(--panel);border:1px solid var(--border);border-left:3px solid var(--muted);border-radius:8px;padding:12px 14px;margin:10px 0}
.sev-blocker{border-left-color:var(--blocker)}.sev-major{border-left-color:var(--major)}.sev-minor{border-left-color:var(--minor)}.sev-info{border-left-color:var(--info)}
.finding.st-dismissed{opacity:.55}
.f-head{display:flex;gap:8px;font-size:11px;margin-bottom:6px;flex-wrap:wrap}
.sev{font-weight:600;border-radius:4px;padding:1px 6px;color:#fff}
.sev-blocker .sev{background:var(--blocker)}.sev-major .sev{background:var(--major)}.sev-minor .sev{background:var(--minor)}.sev-info .sev{background:var(--info)}
.cat,.conf,.st{background:var(--bg);border-radius:4px;padding:1px 6px;color:var(--muted)}
.st-adopted{background:#E6FCF5;color:#08744D}.st-dismissed{background:#FFF5F5;color:var(--blocker)}
.f-title{font-weight:600;margin-bottom:2px}
.f-file{font-family:Menlo,Consolas,monospace;font-size:11px;color:var(--muted)}
.f-desc,.f-sug{margin-top:8px;font-size:12.5px;color:#343A40}
.f-sug span{display:inline-block;background:#EDF2FF;color:var(--primary-dark);border-radius:4px;padding:0 6px;margin-right:6px;font-size:11px}
code{background:var(--bg);border-radius:3px;padding:0 4px;font-family:Menlo,Consolas,monospace;font-size:12px}
.ai{color:var(--ai);font-size:11px}
details.hunk{background:var(--panel);border:1px solid var(--border);border-radius:8px;padding:10px 14px;margin:8px 0}
details.hunk summary{cursor:pointer;font-weight:500}
.mono{font-family:Menlo,Consolas,monospace;font-size:11px;color:var(--muted)}
.hunk-body{margin-top:8px;border-top:1px dashed var(--border);padding-top:8px}
.hunk-findings{margin-top:8px}
.comment{background:var(--panel);border:1px solid var(--border);border-radius:8px;padding:10px 14px;margin:8px 0}
.comment.resolved{opacity:.75}
.cm-file{font-family:Menlo,Consolas,monospace;font-size:11px;color:var(--muted);margin-bottom:4px}
.cm-head{display:flex;gap:8px;font-size:11px;margin-bottom:6px;flex-wrap:wrap}
.cm-author{font-weight:600}
.cm-type,.cm-time{background:var(--bg);border-radius:4px;padding:1px 6px;color:var(--muted)}
.cm-resolved{background:#E6FCF5;color:#08744D;border-radius:4px;padding:1px 6px}
.cm-open{background:#FFF9DB;color:#B08900;border-radius:4px;padding:1px 6px}
.cm-msg{font-size:12.5px;margin-top:6px;border-left:2px solid var(--border);padding-left:8px}
.cm-ai{border-left-color:var(--ai)}
footer{margin-top:32px;color:var(--muted);font-size:11px;border-top:1px solid var(--border);padding-top:12px}
@media print{body{background:#fff}.wrap{padding:0}.noprint{display:none}}
</style>
</head>
<body>
<div class="wrap">
<h1>评审报告 · ${esc(repoName)}${mr ? ` · MR !${esc(String(mr.iid))}` : ''}</h1>
<div class="meta">
  ${mr
    ? `MR !${esc(String(mr.iid))} · ${esc(mr.sourceBranch || '')} → ${esc(mr.targetBranch || '')} · ${esc(mr.title || '')}`
    : `${esc(meta.base || store.base || '')} → ${esc(meta.target || store.target || '')}`} ·
  ${store.rating ? '评级生成于 ' + esc(fmtDate(store.rating.generatedAt)) : `说明 ${covered}/${meta.totalHunks || '?'} 处（${coverPct === null ? '—' : coverPct + '%'}）`} ·
  ${meta.generatedAt ? '说明生成于 ' + esc(meta.generatedAt.slice(0, 19).replace('T', ' ')) + ' · ' : ''}
  ${meta.findingsAt ? '发现生成于 ' + esc(meta.findingsAt.slice(0, 19).replace('T', ' ')) : ''}
</div>

${store.rating ? ratingHtml(store.rating, esc) : `<h2>执行摘要</h2>
<div class="verdict"><b>${esc(verdict[0])}</b><span>${esc(verdict[1])}</span></div>
<div class="cards">${sevCard('blocker')}${sevCard('major')}${sevCard('minor')}${sevCard('info')}</div>
<div class="meta">AI 发现共 ${sum.total} 条：待处理 ${sum.open} · 已采纳 ${sum.adopted} · 已驳回 ${sum.dismissed}${meta.findingsModel ? ' · 发现模型：' + esc(meta.findingsModel) : ''}</div>

<h2>风险清单（按严重度排序）</h2>
${sum.all.length ? sum.all.map(findingRow).join('\n') : '<div class="meta">无 AI 评审发现（未运行检查或未发现问题）。</div>'}`}

${csec.length ? `<h2>讨论纪要（${csec.length} 个话题）</h2>\n${csec.map(commentRow).join('\n')}` : ''}

<h2>逐文件说明（${hunks.length} 处）</h2>
${hunks.length ? hunks.map(hunkSection).join('\n') : '<div class="meta">尚未生成说明。</div>'}

${models.length ? `<h2>附录：模型透明度</h2>\n<div class="meta">评审模式：${meta.findingsMode === 'parallel' ? '多模型并行（相同问题跨模型合并，标注共识来源）' : '单模型'} · 参与模型：${esc(models.join('、'))}</div>\n${modelRows}` : ''}

${store.rating ? '<h2>附录：本次评级标准</h2><pre style="white-space:pre-wrap;overflow-wrap:anywhere">' + esc(JSON.stringify(store.rating.profileSnapshot, null, 2)) + '</pre>' : ''}

<footer>由 ${esc(appTitle)} v2 生成 · AI 发现仅辅助判断，采纳/驳回由评审人决定 · 可用浏览器「打印 → 另存为 PDF」归档</footer>
</div>
</body>
</html>`;
}

module.exports = { buildMarkdown, buildReportMd, buildReportHtml };
