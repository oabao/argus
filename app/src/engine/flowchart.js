// engine/flowchart.js —— v2.6 代码/业务流程图（仅本地 agent 路径）
// 目标：让评审人看清一处改动在整个业务中的调用位置与影响链路。
// 契约：agent 输出严格 JSON {"flowcharts":[{hunkId, summary, codeFlow, bizChain, impacts}]}，
// 过 validateFlowcharts 校验（锚点越界丢弃、字段截断防注入），失败重试一次；
// 每处非测试改动渲染一份独立 HTML，存 data/flowcharts/<key>/<hunkId>.html，说明重生成时同步重生成。
'use strict';

const FLOWCHART_PROMPT =
  '你是资深代码架构分析师。你在本地仓库里，可以深读代码。' +
  '给你同一文件内的若干处代码变更（diff hunk，带 [HUNK_ID]），请深读仓库后为每一处变更输出一份流程图数据，' +
  '目标是让评审人看清：这块改动在代码调用链中处于什么位置、属于哪条业务链路、会影响哪些下游。\n' +
  '输出必须是严格 JSON（不要 markdown 代码围栏、不要任何多余文字）：\n' +
  '{"flowcharts":[{\n' +
  '  "hunkId":"8位十六进制，原样使用我给的 ID",\n' +
  '  "summary":"一句话说明这处改动在整个业务中的角色",\n' +
  '  "codeFlow":{\n' +
  '    "callers":[{"name":"调用方函数/入口","loc":"文件:行号或模块名"}],\n' +
  '    "self":"本改动所在函数/方法名（一句话）",\n' +
  '    "callees":[{"name":"被调用的下游函数/服务","loc":"文件:行号或模块名"}]\n' +
  '  },\n' +
  '  "bizChain":[{"step":"业务步骤名（如：用户提交订单）","desc":"这一步做什么、与本改动的关系"}],\n' +
  '  "impacts":[{"target":"受影响的链路/模块/调用方","why":"为什么受影响"}]\n' +
  '}]}\n' +
  '要求：\n' +
  '1. 每个我给的 [HUNK_ID] 都必须有一条，一个都不能漏；\n' +
  '2. callers/callees 必须来自你实际读到的仓库代码（最多各 6 个），不确定就宁可少写也不要编造；\n' +
  '3. bizChain 从业务入口（HTTP 接口/消息消费/定时任务/用户操作等）排到本改动，最多 10 步；\n' +
  '4. impacts 只写真实受影响的下游（最多 8 条），没有实质影响就给空数组；\n' +
  '5. 用中文，客观克制。';

// 测试/规格文件不生成流程图（评审人关心的是业务代码链路）
const TEST_RE = /(^|\/)(__tests__|tests?|specs?|fixtures?|mocks?)\/|\.(test|spec)\.[cm]?[jt]sx?$|(?:^|\/)(test|spec)_|_(test|spec)\.[a-z0-9]+$/i;
function isTestPath(p) { return TEST_RE.test(String(p || '')); }

// v2.6.2：纯文档文件。默认仍生成流程图（文档改动的流程图画的是「它指向/依赖的代码链路」，
// 评审人可据此核对「文档更新了但代码没改」的错位）；settings.flowchartForDocs=false 时跳过。
const DOC_RE = /\.(md|mdx|markdown|mkd|rst|adoc|asciidoc|txt)$/i;
function isDocPath(p) { return DOC_RE.test(String(p || '')); }

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function cut(s, n) { s = String(s == null ? '' : s).trim(); return s.length > n ? s.slice(0, n) : s; }
function arr(v, max) { return Array.isArray(v) ? v.slice(0, max) : []; }

// 契约校验：锚点必须在当前输入集合内（越界=幻觉，丢弃）；字段统一截断
function validateFlowcharts(list, validIds) {
  const out = [];
  const dropped = [];
  for (const it of Array.isArray(list) ? list : []) {
    const id = String((it && it.hunkId) || '');
    if (!validIds.has(id)) { dropped.push(id || '(空)'); continue; }
    const cf = (it && it.codeFlow) || {};
    out.push({
      hunkId: id,
      summary: cut(it.summary, 200),
      codeFlow: {
        callers: arr(cf.callers, 6).map(c => ({ name: cut(c && c.name, 80), loc: cut(c && c.loc, 120) })).filter(c => c.name),
        self: cut(cf.self, 120),
        callees: arr(cf.callees, 6).map(c => ({ name: cut(c && c.name, 80), loc: cut(c && c.loc, 120) })).filter(c => c.name)
      },
      bizChain: arr(it.bizChain, 10).map(b => ({ step: cut(b && b.step, 60), desc: cut(b && b.desc, 200) })).filter(b => b.step),
      impacts: arr(it.impacts, 8).map(x => ({ target: cut(x && x.target, 100), why: cut(x && x.why, 200) })).filter(x => x.target)
    });
  }
  return { items: out, dropped };
}

// ---- 独立 HTML 渲染（确定性：同一份数据渲染结果一致，可归档可导出） ----
function svgCallChain(cf) {
  const W = 760, BOX_W = 220, BOX_H = 54, GAP_X = 26;
  const colX = (n, i, total) => (W - total * BOX_W - (total - 1) * GAP_X) / 2 + i * (BOX_W + GAP_X);
  const rows = [];
  const callers = cf.callers.length ? cf.callers : [];
  const callees = cf.callees.length ? cf.callees : [];
  const topY = 24, midY = 128, botY = 232;
  const H = 320;
  let body = '';

  const box = (x, y, title, sub, fill, stroke) =>
    `<g><rect x="${x}" y="${y}" width="${BOX_W}" height="${BOX_H}" rx="8" fill="${fill}" stroke="${stroke}" stroke-width="1.5"/>` +
    `<text x="${x + BOX_W / 2}" y="${y + (sub ? 24 : 32)}" text-anchor="middle" font-size="13" font-weight="600" fill="#1a2332">${esc(title)}</text>` +
    (sub ? `<text x="${x + BOX_W / 2}" y="${y + 42}" text-anchor="middle" font-size="11" fill="#5b6b82">${esc(sub)}</text>` : '') +
    `</g>`;
  const arrow = (x1, y1, x2, y2) =>
    `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#8a97a8" stroke-width="1.5" marker-end="url(#arr)"/>`;

  const midBoxX = (W - BOX_W) / 2;
  // 调用方 → 改动点
  callers.forEach((c, i) => {
    const x = colX(i, i, callers.length);
    body += box(x, topY, c.name, c.loc, '#eef4ff', '#5b8def');
    body += arrow(x + BOX_W / 2, topY + BOX_H, midBoxX + BOX_W / 2, midY);
  });
  // 改动点（高亮）
  body += box(midBoxX, midY, '★ 本改动', cf.self || '', '#fff3e0', '#e8912d');
  // 改动点 → 下游
  callees.forEach((c, i) => {
    const x = colX(i, i, callees.length);
    body += arrow(midBoxX + BOX_W / 2, midY + BOX_H, x + BOX_W / 2, botY);
    body += box(x, botY, c.name, c.loc, '#eafaef', '#3da35d');
  });
  if (!callers.length && !callees.length) {
    rows.push('<div class="empty">未在仓库中定位到明确的上下游调用（可能是新引入的独立逻辑）</div>');
    return rows.join('');
  }
  return `<svg viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="代码调用链">` +
    `<defs><marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">` +
    `<path d="M0,0 L10,5 L0,10 z" fill="#8a97a8"/></marker></defs>${body}</svg>`;
}

function renderFlowchartHtml(item, meta) {
  const cf = item.codeFlow;
  const biz = item.bizChain.map((b, i) =>
    `<div class="biz-step"><div class="biz-no">${i + 1}</div><div><div class="biz-name">${esc(b.step)}</div>` +
    (b.desc ? `<div class="biz-desc">${esc(b.desc)}</div>` : '') + `</div></div>` +
    (i < item.bizChain.length - 1 ? '<div class="biz-arrow">↓</div>' : '')).join('');
  const impacts = item.impacts.length
    ? `<table class="impact"><thead><tr><th>受影响对象</th><th>原因</th></tr></thead><tbody>` +
      item.impacts.map(x => `<tr><td>${esc(x.target)}</td><td>${esc(x.why || '—')}</td></tr>`).join('') +
      `</tbody></table>`
    : '<div class="empty">未识别到实质受影响的下游链路</div>';
  const diffLines = String(meta.diffText || '').split('\n').slice(0, 80)
    .map(l => {
      const cls = l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : '';
      return `<div class="${cls}">${esc(l)}</div>`;
    }).join('');

  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>流程图 · ${esc(meta.file)} · ${esc(item.hunkId)}</title>
<style>
:root{--ink:#1a2332;--muted:#5b6b82;--line:#d9e1ec;--bg:#f6f8fb;--card:#fff;--accent:#e8912d}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.65 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif}
.wrap{max-width:860px;margin:0 auto;padding:28px 20px 60px}
h1{font-size:20px;margin:0 0 4px}.meta{color:var(--muted);font-size:12.5px;margin-bottom:20px}
.meta code{background:#eceff4;padding:1px 6px;border-radius:4px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:18px 20px;margin-bottom:18px}
.card h2{font-size:15px;margin:0 0 12px;display:flex;align-items:center;gap:8px}
.card h2::before{content:"";width:4px;height:16px;background:var(--accent);border-radius:2px}
.summary{font-size:15px;background:#fff8ef;border:1px solid #f3d9b4;border-radius:8px;padding:12px 14px}
.biz-step{display:flex;gap:12px;align-items:flex-start}
.biz-no{flex:none;width:26px;height:26px;border-radius:50%;background:#eef4ff;color:#3b6fd4;font-weight:700;display:flex;align-items:center;justify-content:center;font-size:13px}
.biz-name{font-weight:600}.biz-desc{color:var(--muted);font-size:13px}
.biz-arrow{color:#b7c2d0;margin:2px 0 2px 11px;font-size:13px}
table.impact{width:100%;border-collapse:collapse;font-size:13.5px}
table.impact th,table.impact td{border:1px solid var(--line);padding:8px 10px;text-align:left;vertical-align:top}
table.impact th{background:#f0f3f8;font-weight:600}
.empty{color:var(--muted);font-size:13px;padding:8px 0}
.diff{background:#0f1722;border-radius:8px;padding:12px 14px;font:12px/1.7 ui-monospace,SFMono-Regular,Menlo,monospace;color:#c8d3e0;overflow:auto;max-height:420px;white-space:pre}
.diff .add{color:#7ee2a8;background:rgba(46,160,67,.12)}
.diff .del{color:#ff9c9c;background:rgba(248,81,73,.10)}
svg{width:100%;height:auto;display:block}
.foot{color:var(--muted);font-size:12px;margin-top:24px;text-align:center}
</style></head><body><div class="wrap">
<h1>改动流程图</h1>
<div class="meta">文件 <code>${esc(meta.file)}</code> · 位置 <code>${esc(meta.header)}</code> · 改动锚点 <code>${esc(item.hunkId)}</code><br>
由本地 agent（${esc(meta.agent || 'agent')}）深读仓库生成 · ${esc(meta.at)}</div>

<div class="card"><h2>改动概述</h2><div class="summary">${esc(item.summary || '（agent 未给出概述）')}</div></div>

<div class="card"><h2>代码调用链（谁调用了它 → 本改动 → 它调用了谁）</h2>${svgCallChain(cf)}</div>

<div class="card"><h2>业务链路（从业务入口到本改动）</h2>${biz || '<div class="empty">未能还原业务入口链路</div>'}</div>

<div class="card"><h2>影响范围（评审需重点核对的下游）</h2>${impacts}</div>

<div class="card"><h2>本处改动原文</h2><div class="diff">${diffLines}</div></div>

<div class="foot">本流程图由 AI 依据仓库代码生成，供评审参考；与代码冲突时以代码为准。</div>
</div></body></html>`;
}

module.exports = { FLOWCHART_PROMPT, isTestPath, isDocPath, validateFlowcharts, renderFlowchartHtml };
