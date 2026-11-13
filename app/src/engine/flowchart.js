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
  '    "callers":[{"name":"调用方函数/入口","loc":"文件:行号或模块名","depth":1}],\n' +
  '    "self":"本改动所在函数/方法名（一句话）",\n' +
  '    "callees":[{"name":"被调用的下游函数/服务","loc":"文件:行号或模块名","depth":1}]\n' +
  '  },\n' +
  '  "bizChain":[{"step":"业务步骤名（如：用户提交订单）","desc":"这一步做什么、与本改动的关系"}],\n' +
  '  "impacts":[{"target":"受影响的链路/模块/调用方","why":"为什么受影响"}]\n' +
  '}]}\n' +
  '要求：\n' +
  '1. 每个我给的 [HUNK_ID] 都必须有一条，一个都不能漏；\n' +
  '2. callers/callees 必须来自你实际读到的仓库代码（最多各 6 个），不确定就宁可少写也不要编造；\n' +
  '   其中 depth 表示相隔几层调用：1 = 直接调用它/被它调用；2 = 还隔一层（例如 Controller → Service → 本方法，' +
  'Controller 就是 depth:2）。如果确实存在更外一层/更里一层，请给出 depth:2 的节点（最多各 3 个），这样能画出多层调用链；不确定就写 1；\n' +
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
        callers: arr(cf.callers, 6).map(c => ({
          name: cut(c && c.name, 80), loc: cut(c && c.loc, 120),
          depth: Number(c && c.depth) >= 2 ? 2 : 1
        })).filter(c => c.name),
        self: cut(cf.self, 120),
        callees: arr(cf.callees, 6).map(c => ({
          name: cut(c && c.name, 80), loc: cut(c && c.loc, 120),
          depth: Number(c && c.depth) >= 2 ? 2 : 1
        })).filter(c => c.name)
      },
      bizChain: arr(it.bizChain, 10).map(b => ({ step: cut(b && b.step, 60), desc: cut(b && b.desc, 200) })).filter(b => b.step),
      impacts: arr(it.impacts, 8).map(x => ({ target: cut(x && x.target, 100), why: cut(x && x.why, 200) })).filter(x => x.target)
    });
  }
  return { items: out, dropped };
}

// ---- 独立 HTML 渲染（确定性：同一份数据渲染结果一致，可归档可导出） ----
// v2.6.24：调用链改成 DeepWiki 式「分层带」布局 + 关联强弱配色。
//   分层（自上而下）：业务入口 → 上游·间接(depth2) → 直接调用方(depth1) → ★本改动 → 直接下游(depth1) → 下游·间接(depth2)
//   强弱（线色）：强=直接调用（蓝实线）｜中=隔层调用（橙虚线）｜弱=业务触发/仅提及（灰点线）
//   布局按 Canvas 宽度算每行可容纳的节点数并自动换行，节点数再多也不会互相压住（旧的定宽居中会溢出）。
const FC_W = 920;
const FC_GUTTER = 74;   // 左侧分层标签列
const FC_PAD = 16;
const FC_NODE_W = 210;
const FC_NODE_H = 50;
const FC_GAP_X = 14;
const FC_GAP_Y = 12;
const FC_BAND_PAD = 10;

const FC_STRENGTH = {
  strong: { color: '#2F6FEB', width: 2.2, dash: '' },
  medium: { color: '#E8912D', width: 1.8, dash: '7 5' },
  weak: { color: '#9AA6B8', width: 1.4, dash: '2 5' }
};

function fcCharW(ch, fs) { return /[\u2E80-\u9FFF\uFF00-\uFFEF]/.test(ch) ? fs : fs * 0.56; }

// 按像素宽度裁字（CJK 按字号、ASCII 按 0.56 字号估算），超出加省略号
function fcClip(s, maxW, fs) {
  const str = String(s == null ? '' : s);
  let w = 0, out = '';
  for (const ch of str) {
    const cw = fcCharW(ch, fs);
    if (w + cw > maxW) return out.replace(/[\s·:|/]+$/, '') + '…';
    out += ch; w += cw;
  }
  return out;
}

function fcNode(name, loc, role, extra) {
  return Object.assign({ name: String(name || ''), loc: String(loc || ''), role: role || 'peer' }, extra || {});
}

function svgCallChain(cf, opt) {
  const cfg = opt || {};
  const callers = (cf.callers || []).map(c => fcNode(c.name, c.loc, 'up', { depth: c.depth >= 2 ? 2 : 1 }));
  const callees = (cf.callees || []).map(c => fcNode(c.name, c.loc, 'down', { depth: c.depth >= 2 ? 2 : 1 }));
  if (!callers.length && !callees.length) {
    return '<div class="empty">未在仓库中定位到明确的上下游调用（可能是新引入的独立逻辑）</div>';
  }

  const up2 = callers.filter(c => c.depth === 2);
  const up1 = callers.filter(c => c.depth === 1);
  const dn1 = callees.filter(c => c.depth === 1);
  const dn2 = callees.filter(c => c.depth === 2);
  const entryName = String(cfg.bizEntry || '').slice(0, 60);

  // 分层带（空层自动省略；本改动永远居中单独一层）
  const bands = [];
  if (entryName && callers.length) {
    bands.push({ key: 'entry', label: '业务入口', tint: '#F6F3FF', accent: '#7048E8',
      nodes: [fcNode(entryName, '', 'entry')] });
  }
  if (up2.length) bands.push({ key: 'up2', label: '上游 · 间接', tint: '#F5F8FF', accent: '#7EA0E8', nodes: up2 });
  if (up1.length) bands.push({ key: 'up1', label: '直接调用方', tint: '#EEF4FF', accent: '#5B8DEF', nodes: up1 });
  const selfBand = { key: 'self', label: '本改动', tint: '#FFF6EA', accent: '#E8912D',
    nodes: [fcNode('★ 本改动', cf.self || '', 'self')] };
  bands.push(selfBand);
  if (dn1.length) bands.push({ key: 'dn1', label: '直接下游', tint: '#EDFAF1', accent: '#3DA35D', nodes: dn1 });
  if (dn2.length) bands.push({ key: 'dn2', label: '下游 · 间接', tint: '#F3FBF5', accent: '#79C08F', nodes: dn2 });

  // ---- 布局：按可用宽度算每行节点数，超出的换行；每层高度随行数增长 ----
  const innerLeft = FC_GUTTER + FC_PAD;
  const innerW = FC_W - innerLeft - FC_PAD;
  const perRow = Math.max(1, Math.floor((innerW + FC_GAP_X) / (FC_NODE_W + FC_GAP_X)));
  const selfW = Math.min(innerW, FC_NODE_W * 2 + FC_GAP_X); // 本改动单独一层，给双倍宽度放下方法签名
  let cursorY = FC_PAD;
  for (const band of bands) {
    const n = band.nodes.length;
    const rows = Math.ceil(n / perRow);
    band.y = cursorY;
    band.h = rows * FC_NODE_H + (rows - 1) * FC_GAP_Y + FC_BAND_PAD * 2;
    band.nodes.forEach((node, i) => {
      if (n === 1) {
        // 单节点层：居中，本改动用加宽卡片
        node.w = node.role === 'self' ? selfW : FC_NODE_W;
        node.x = innerLeft + (innerW - node.w) / 2;
        node.y = band.y + FC_BAND_PAD;
      } else {
        const row = Math.floor(i / perRow);
        const inRow = Math.min(perRow, n - row * perRow);
        const idx = i - row * perRow;
        const rowW = inRow * FC_NODE_W + (inRow - 1) * FC_GAP_X;
        node.w = FC_NODE_W;
        node.x = innerLeft + (innerW - rowW) / 2 + idx * (FC_NODE_W + FC_GAP_X);
        node.y = band.y + FC_BAND_PAD + row * (FC_NODE_H + FC_GAP_Y);
      }
      node.cx = node.x + node.w / 2;
      node.cy = node.y + FC_NODE_H / 2;
    });
    cursorY += band.h + FC_GAP_Y;
  }
  const H = Math.max(120, cursorY - FC_GAP_Y + FC_PAD);

  // ---- 连线：只画「能确定的」关系，避免箭头过度声称 ----
  //   · 本改动 → 各下游：真分支，逐条画（强）
  //   · 各调用方 → 本改动：真汇聚，逐条画（强）
  //   · 其余层间（入口/隔层）：取横向最近的一对，一比一，不声称「一个调用了全部」
  const edges = [];
  const nearestPair = (fromBand, toBand, strength) => {
    if (!fromBand || !toBand) return;
    for (const to of toBand.nodes) {
      let best = fromBand.nodes[0], bd = Infinity;
      for (const from of fromBand.nodes) {
        const d = Math.abs(from.cx - to.cx);
        if (d < bd) { bd = d; best = from; }
      }
      // 同一对只画一次，避免多层叠加时重复线
      if (!edges.some(e => e.from === best && e.to === to)) edges.push({ from: best, to, strength });
    }
  };
  const branch = (fromBand, toBand, strength) => {
    if (!fromBand || !toBand) return;
    for (const to of toBand.nodes) edges.push({ from: fromBand.nodes[0], to, strength });
  };
  const fanIn = (fromBand, toBand, strength) => {
    if (!fromBand || !toBand) return;
    for (const from of fromBand.nodes) edges.push({ from, to: toBand.nodes[0], strength });
  };
  const byKey = {};
  bands.forEach(b => { byKey[b.key] = b; });
  if (byKey.entry) nearestPair(byKey.entry, byKey.up2 || byKey.up1 || byKey.self, 'weak');
  if (byKey.up2) nearestPair(byKey.up2, byKey.up1 || byKey.self, 'medium');
  if (byKey.up1) fanIn(byKey.up1, byKey.self, 'strong');
  if (byKey.dn1) branch(byKey.self, byKey.dn1, 'strong');
  if (byKey.dn2) nearestPair(byKey.dn1 || byKey.self, byKey.dn2, 'medium');

  const textOf = (node) => {
    const roleText = node.role === 'entry' ? '业务入口' : node.role === 'self' ? '本改动'
      : node.role === 'up' ? (node.depth === 2 ? '上游（隔层）' : '调用方') : (node.depth === 2 ? '下游（隔层）' : '被调用');
    return `${roleText}：${node.name}${node.loc ? ' — ' + node.loc : ''}`;
  };
  const nodeSvg = (node) => {
    const fill = node.role === 'self' ? '#FFF1DC' : node.role === 'up' ? '#FFFFFF' : node.role === 'entry' ? '#FFFFFF' : '#FFFFFF';
    const stroke = node.role === 'self' ? '#E8912D' : node.role === 'up' ? '#A9C1F2' : node.role === 'entry' ? '#C4B5F0' : '#A9DCBB';
    const bar = node.role === 'self' ? '#E8912D' : node.role === 'up' ? '#5B8DEF' : node.role === 'entry' ? '#7048E8' : '#3DA35D';
    const sw = node.role === 'self' ? 2 : 1.2;
    const title = fcClip(node.name, node.w - 26, 12.5);
    const sub = node.loc ? fcClip(node.loc, node.w - 26, 10.5) : '';
    return `<g><title>${esc(textOf(node))}</title>` +
      `<rect x="${node.x}" y="${node.y}" width="${node.w}" height="${FC_NODE_H}" rx="9" fill="${fill}" stroke="${stroke}" stroke-width="${sw}"/>` +
      `<rect x="${node.x}" y="${node.y + 8}" width="3" height="${FC_NODE_H - 16}" rx="1.5" fill="${bar}"/>` +
      `<text x="${node.x + node.w / 2}" y="${node.y + (sub ? 23 : 30)}" text-anchor="middle" font-size="12.5" font-weight="600" fill="#1a2332">${esc(title)}</text>` +
      (sub ? `<text x="${node.x + node.w / 2}" y="${node.y + 39}" text-anchor="middle" font-size="10.5" fill="#6B7A90">${esc(sub)}</text>` : '') +
      `</g>`;
  };
  const edgeSvg = (e) => {
    const st = FC_STRENGTH[e.strength] || FC_STRENGTH.medium;
    const x1 = e.from.cx, y1 = e.from.y + FC_NODE_H, x2 = e.to.cx, y2 = e.to.y;
    const dy = Math.max(18, (y2 - y1) / 2);
    return `<path d="M${x1} ${y1} C${x1} ${y1 + dy}, ${x2} ${y2 - dy}, ${x2} ${y2}" fill="none" ` +
      `stroke="${st.color}" stroke-width="${st.width}"${st.dash ? ` stroke-dasharray="${st.dash}"` : ''} ` +
      `marker-end="url(#fc-${e.strength})"/>`;
  };
  const bandSvg = (b) =>
    `<rect x="${FC_GUTTER}" y="${b.y}" width="${FC_W - FC_GUTTER - FC_PAD}" height="${b.h}" rx="10" fill="${b.tint}"/>` +
    `<rect x="10" y="${b.y + 10}" width="3" height="${Math.min(28, b.h - 20)}" rx="1.5" fill="${b.accent}"/>` +
    `<text x="19" y="${b.y + 22}" font-size="11" font-weight="600" fill="#5B6B82">${esc(b.label)}</text>`;

  return `<svg viewBox="0 0 ${FC_W} ${H}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="代码调用链分层图">` +
    '<defs>' +
    Object.keys(FC_STRENGTH).map(k => {
      const st = FC_STRENGTH[k];
      return `<marker id="fc-${k}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">` +
        `<path d="M0,0 L10,5 L0,10 z" fill="${st.color}"/></marker>`;
    }).join('') +
    '</defs>' +
    `<g>${bands.map(bandSvg).join('')}</g>` +
    `<g>${edges.map(edgeSvg).join('')}</g>` +
    `<g>${bands.map(b => b.nodes.map(nodeSvg).join('')).join('')}</g>` +
    '</svg>';
}

// 关联强弱图例：颜色 + 线型双编码（不只靠颜色区分，色弱也能读）
function strengthLegend() {
  return '<div class="legend">' +
    '<span class="lg lg-strong"><i></i>强 · 直接调用（改动必经）</span>' +
    '<span class="lg lg-medium"><i></i>中 · 隔层调用（多一层中转）</span>' +
    '<span class="lg lg-weak"><i></i>弱 · 业务触发 / 仅链路提及</span>' +
    '<span class="lg-hint">悬停节点可看完整签名与文件位置</span>' +
    '</div>';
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
.wrap{max-width:940px;margin:0 auto;padding:28px 20px 60px}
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
.legend{display:flex;flex-wrap:wrap;gap:14px;align-items:center;margin:-2px 0 12px;font-size:12px;color:var(--muted)}
.legend .lg{display:inline-flex;align-items:center;gap:6px}
.legend .lg i{display:inline-block;width:22px;height:0;border-top:2.2px solid #2F6FEB}
.legend .lg-medium i{border-top:1.8px dashed #E8912D}
.legend .lg-weak i{border-top:1.4px dotted #9AA6B8}
.legend .lg-hint{margin-left:auto;font-size:11.5px;color:#8a97a8}
.foot{color:var(--muted);font-size:12px;margin-top:24px;text-align:center}
</style></head><body><div class="wrap">
<h1>改动流程图</h1>
<div class="meta">文件 <code>${esc(meta.file)}</code> · 位置 <code>${esc(meta.header)}</code> · 改动锚点 <code>${esc(item.hunkId)}</code><br>
由本地 agent（${esc(meta.agent || 'agent')}）深读仓库生成 · ${esc(meta.at)}</div>

<div class="card"><h2>改动概述</h2><div class="summary">${esc(item.summary || '（agent 未给出概述）')}</div></div>

<div class="card"><h2>代码调用链（分层：业务入口 → 上游 → 本改动 → 下游）</h2>${strengthLegend()}${svgCallChain(cf, { bizEntry: item.bizChain.length ? item.bizChain[0].step : '' })}</div>

<div class="card"><h2>业务链路（从业务入口到本改动）</h2>${biz || '<div class="empty">未能还原业务入口链路</div>'}</div>

<div class="card"><h2>影响范围（评审需重点核对的下游）</h2>${impacts}</div>

<div class="card"><h2>本处改动原文</h2><div class="diff">${diffLines}</div></div>

<div class="foot">本流程图由 AI 依据仓库代码生成，供评审参考；与代码冲突时以代码为准。</div>
</div></body></html>`;
}

module.exports = { FLOWCHART_PROMPT, isTestPath, isDocPath, validateFlowcharts, renderFlowchartHtml };
