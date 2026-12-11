// engine/benchReport.js —— 评测台对比报告渲染（v2.8.0）
// 输出自包含 HTML：数据内嵌、零外部依赖，可直接归档/发送/打印 PDF。
// 版式与交互与评审通过的示例一致（docs/bench-report-sample.html），
// 另加「六维权重实时调整」：权重内嵌为运行时的快照，页面内可改，综合分即时重算。
'use strict';

const { DIMS, DIM_LABEL } = require('./bench');

function escJson(o) {
  // 防 </script> 提前闭合（说明文本里可能含 HTML/JS 片段）
  return JSON.stringify(o).replace(/</g, '\\u003c');
}

function renderBenchReport(data) {
  const payload = {
    run: data.run,
    dimLabels: DIM_LABEL,
    dims: DIMS,
    hunks: data.hunks
  };
  return TEMPLATE
    .replace('/*__DATA__*/null', escJson(payload))
    .replace('/*__WEIGHTS__*/null', escJson(data.run.weights));
}

// 模板里两个占位会被上面的 replace 注入真实 JSON。
const TEMPLATE = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>模式对比报告 · 智鉴 Argus 评测台</title>
<style>
  :root {
    --bg: #F6F7F9; --panel: #FFFFFF; --line: #E6E8EC; --line2: #D6D9DF;
    --text: #1F2329; --muted: #646A73; --faint: #8F959E;
    --blue: #3370FF; --blue-soft: #EAF0FE;
    --teal: #0F9E75; --teal-soft: #E2F5EE;
    --amber: #B86E00; --amber-soft: #FCF0DC;
    --red: #D83931; --red-soft: #FDEAE9;
    --purple: #6B5CE7; --purple-soft: #EFEDFC;
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: var(--bg); color: var(--text);
    font: 14px/1.7 -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif; }
  .wrap { max-width: 1320px; margin: 0 auto; padding: 0 28px 64px; }
  .hero { background: linear-gradient(135deg, #1B2A4A 0%, #27395E 55%, #33477A 100%); color: #fff; padding: 34px 0 30px; margin-bottom: 26px; }
  .hero .wrap { padding-bottom: 0; }
  .hero .kicker { font-size: 12px; letter-spacing: 2px; opacity: .65; margin-bottom: 8px; }
  .hero h1 { font-size: 24px; font-weight: 600; letter-spacing: .5px; }
  .hero .meta { display: flex; flex-wrap: wrap; gap: 8px 22px; margin-top: 14px; font-size: 13px; opacity: .85; }
  .hero .meta b { font-weight: 600; }
  .hero .meta .mono { font-family: var(--mono); font-size: 12px; background: rgba(255,255,255,.12); padding: 1px 8px; border-radius: 4px; }
  .panel { background: var(--panel); border: 1px solid var(--line); border-radius: 14px; padding: 18px 22px; margin-bottom: 22px; }
  .panel h2 { font-size: 16px; font-weight: 600; margin-bottom: 4px; }
  .panel .desc { font-size: 12.5px; color: var(--muted); margin-bottom: 14px; }
  .weights { display: flex; flex-wrap: wrap; gap: 10px 18px; align-items: end; }
  .w-item { display: grid; gap: 4px; font-size: 12px; color: var(--muted); }
  .w-item input { width: 74px; padding: 5px 8px; border: 1px solid var(--line2); border-radius: 8px; font: inherit; font-size: 13px; }
  .w-sum { font-size: 13px; color: var(--muted); padding-bottom: 7px; }
  .w-sum b { font-weight: 600; }
  .w-sum.bad b { color: var(--red); }
  .w-actions { display: flex; gap: 8px; padding-bottom: 4px; }
  .w-actions button { padding: 5px 14px; border: 1px solid var(--line2); border-radius: 8px; background: var(--panel); font: inherit; font-size: 12.5px; cursor: pointer; }
  .w-actions button:hover { border-color: var(--blue); color: var(--blue); }
  .ver-toggle { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 20px; align-items: center; }
  .ver-toggle .lab { font-size: 13px; color: var(--muted); margin-right: 4px; }
  .vchip { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; user-select: none;
    background: var(--panel); border: 1px solid var(--line2); border-radius: 999px; padding: 6px 14px 6px 8px; font-size: 13px; transition: all .15s; }
  .vchip .dot { width: 10px; height: 10px; border-radius: 50%; }
  .vchip.off { opacity: .42; filter: grayscale(.7); }
  .vchip:hover { border-color: var(--blue); }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 14px; margin-bottom: 22px; }
  .vcard { background: var(--panel); border: 1px solid var(--line); border-radius: 14px; padding: 18px 20px; position: relative; }
  .vcard.winner { border: 1.5px solid var(--teal); box-shadow: 0 4px 18px rgba(15,158,117,.10); }
  .vcard .vtag { position: absolute; top: -9px; right: 14px; background: var(--teal); color: #fff; font-size: 11px; padding: 2px 10px; border-radius: 999px; letter-spacing: 1px; }
  .vcard h3 { font-size: 15px; font-weight: 600; display: flex; align-items: center; gap: 8px; }
  .vcard .model { font-size: 12px; color: var(--muted); margin: 2px 0 12px; }
  .vcard .big { font-size: 34px; font-weight: 650; line-height: 1.1; }
  .vcard .big small { font-size: 13px; color: var(--faint); font-weight: 400; margin-left: 4px; }
  .vcard .sub { display: flex; flex-wrap: wrap; gap: 6px 14px; margin-top: 10px; font-size: 12px; color: var(--muted); }
  .vcard .sub b { color: var(--text); font-weight: 600; }
  .dim-row { display: grid; grid-template-columns: 130px 1fr; gap: 6px 16px; align-items: center; margin-bottom: 12px; }
  .dim-row .dn { font-size: 13px; }
  .dim-row .dn small { color: var(--faint); margin-left: 4px; }
  .dim-bars { display: grid; gap: 4px; }
  .dbar { display: grid; grid-template-columns: 16px 1fr 34px; align-items: center; gap: 8px; font-size: 12px; }
  .dbar .track { height: 9px; background: var(--bg); border-radius: 5px; overflow: hidden; }
  .dbar .fill { height: 9px; border-radius: 5px; }
  .dbar .val { font-family: var(--mono); font-size: 12px; color: var(--muted); text-align: right; }
  table.obj { width: 100%; border-collapse: collapse; font-size: 13px; }
  table.obj th, table.obj td { padding: 9px 14px; text-align: left; border-bottom: 1px solid var(--line); }
  table.obj thead th { color: var(--muted); font-weight: 500; font-size: 12.5px; background: #FAFBFC; }
  table.obj td:first-child { color: var(--muted); }
  .vhead { display: inline-flex; align-items: center; gap: 7px; font-weight: 600; }
  .vhead .dot { width: 9px; height: 9px; border-radius: 50%; }
  .filter-bar { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-bottom: 14px; font-size: 13px; }
  .filter-bar select { padding: 5px 10px; border: 1px solid var(--line2); border-radius: 8px; background: var(--panel); font: inherit; }
  .filter-bar .chk { display: inline-flex; align-items: center; gap: 6px; color: var(--muted); cursor: pointer; }
  .filter-bar .cnt { margin-left: auto; color: var(--faint); font-size: 12.5px; }
  .detail-scroll { overflow-x: auto; border: 1px solid var(--line); border-radius: 12px; }
  table.det { border-collapse: separate; border-spacing: 0; width: 100%; min-width: 900px; font-size: 13px; }
  table.det th, table.det td { border-bottom: 1px solid var(--line); padding: 10px 14px; vertical-align: top; }
  table.det thead th { position: sticky; top: 0; background: #FAFBFC; z-index: 3; font-size: 12.5px; color: var(--muted); font-weight: 500; text-align: left; }
  table.det .hcol { position: sticky; left: 0; background: var(--panel); z-index: 2; min-width: 250px; max-width: 250px; border-right: 1px solid var(--line); }
  table.det thead .hcol { z-index: 4; background: #FAFBFC; }
  .h-id { font-family: var(--mono); font-size: 11.5px; color: var(--faint); }
  .h-file { font-family: var(--mono); font-size: 12px; color: var(--blue); }
  .h-sum { margin-top: 2px; line-height: 1.5; }
  .gap-tag { display: inline-block; font-size: 11px; color: var(--amber); background: var(--amber-soft); border-radius: 4px; padding: 0 6px; margin-top: 4px; }
  .pill { display: inline-block; min-width: 40px; text-align: center; font-family: var(--mono); font-size: 12.5px; font-weight: 600; border-radius: 6px; padding: 2px 8px; }
  .p-hi { background: var(--teal-soft); color: var(--teal); }
  .p-mid { background: var(--blue-soft); color: var(--blue); }
  .p-lo { background: var(--amber-soft); color: var(--amber); }
  .p-bad { background: var(--red-soft); color: var(--red); }
  .p-na { background: var(--bg); color: var(--faint); }
  .vnote { font-size: 12px; color: var(--muted); line-height: 1.55; margin-top: 5px; }
  .hal { display: inline-block; font-size: 11px; color: var(--red); background: var(--red-soft); border-radius: 4px; padding: 0 6px; margin-left: 6px; }
  tr.hrow { cursor: pointer; }
  tr.hrow:hover td { background: #F4F7FE; }
  tr.xrow td { background: #FBFCFE; }
  .xgrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 14px; padding: 4px 0 8px; }
  .xbox { border: 1px solid var(--line); border-radius: 10px; padding: 12px 14px; background: var(--panel); }
  .xbox h4 { font-size: 13px; font-weight: 600; display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
  .xbox .expl { font-size: 12.5px; line-height: 1.65; white-space: pre-wrap; word-break: break-word; margin-bottom: 8px; }
  .xbox .judge { font-size: 12px; color: var(--muted); border-top: 1px dashed var(--line); padding-top: 8px; }
  .xbox .judge b { color: var(--purple); font-weight: 600; }
  .minidims { display: flex; flex-wrap: wrap; gap: 4px 10px; font-size: 11.5px; color: var(--faint); margin-bottom: 8px; font-family: var(--mono); }
  .foot { text-align: center; color: var(--faint); font-size: 12px; margin-top: 34px; line-height: 1.8; }
  .err-note { font-size: 12px; color: var(--amber); }
  @media (max-width: 720px) { .wrap { padding: 0 14px 40px; } .dim-row { grid-template-columns: 1fr; } }
</style>
</head>
<body>
<div class="hero"><div class="wrap">
  <div class="kicker">智鉴 ARGUS · 评测台 BENCH</div>
  <h1 id="heroTitle">模式对比报告</h1>
  <div class="meta" id="heroMeta"></div>
</div></div>
<div class="wrap">
  <div class="panel">
    <h2>评分权重（可实时调整）</h2>
    <div class="desc">当前为发起本次运行时保存的权重快照；调整后下方所有综合分即时重算（只改本页视图，不回写归档）。</div>
    <div class="weights" id="weights"></div>
  </div>
  <div class="ver-toggle" id="verToggle"><span class="lab">对比版本（点击开关列）：</span></div>
  <div class="cards" id="cards"></div>
  <div class="panel">
    <h2>六维质量对比</h2>
    <div class="desc">AI 评委逐处打分后的维度均值（1–5 分）</div>
    <div id="dims"></div>
  </div>
  <div class="panel">
    <h2>客观指标</h2>
    <div class="desc">不占评委分，并列展示供权衡</div>
    <table class="obj" id="objTable"></table>
  </div>
  <div class="panel">
    <h2>逐处评分明细</h2>
    <div class="desc">点击任意一行展开：该处各版说明原文 + 评委举证与扣分理由</div>
    <div class="filter-bar">
      <label style="color:var(--muted)">按文件筛选</label>
      <select id="fileSel"><option value="">全部文件</option></select>
      <label class="chk"><input type="checkbox" id="gapOnly"> 只看高分歧（版本间最大分差 ≥ 1.0）</label>
      <label class="chk"><input type="checkbox" id="halOnly"> 只看有幻觉记录</label>
      <span class="cnt" id="cnt"></span>
    </div>
    <div class="detail-scroll"><table class="det" id="detTable"></table></div>
  </div>
  <div class="foot" id="foot"></div>
</div>
<script>
'use strict';
const DATA = /*__DATA__*/null;
const W0 = /*__WEIGHTS__*/null;
const COLORS = ['#3370FF', '#0F9E75', '#6B5CE7', '#D85A30', '#B86E00', '#0C7C8C'];
const DIMS = DATA.dims, DIML = DATA.dimLabels;
const VERS = DATA.run.versions.map((v, i) => Object.assign({ color: COLORS[i % COLORS.length] }, v));
const state = { visible: new Set(VERS.map(v => v.id)), file: '', gapOnly: false, halOnly: false, open: null,
  weights: Object.assign({}, W0) };
const $ = id => document.getElementById(id);
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const fmtDur = ms => { const s = Math.round(ms / 1000); return s >= 60 ? Math.floor(s/60) + 'm' + (s%60) + 's' : s + 's'; };
const fmtTok = n => n == null ? '—' : (n / 10000).toFixed(1) + ' 万';

function wsum() { return DIMS.reduce((a, d) => a + (Number(state.weights[d]) || 0), 0); }
function aggOf(scores) {
  if (!scores) return null;
  const ws = wsum() || 1;
  let a = 0;
  for (const d of DIMS) a += (scores[d] || 0) * ((Number(state.weights[d]) || 0) / ws);
  return Math.round(a * 100) / 100;
}
const pillCls = v => v == null ? 'p-na' : v >= 4.4 ? 'p-hi' : v >= 3.9 ? 'p-mid' : v >= 3.3 ? 'p-lo' : 'p-bad';

function renderHero() {
  const r = DATA.run;
  $('heroTitle').textContent = '模式对比报告 · ' + r.label;
  const hunksN = DATA.hunks.length;
  $('heroMeta').innerHTML =
    '<span>仓库 <b>' + esc(r.repo.split(/[\\/]/).pop()) + '</b></span>' +
    '<span>比对 <span class="mono">' + esc(r.base) + '...' + esc(r.target) + '</span></span>' +
    '<span>改动 <b>' + hunksN + ' 处</b></span>' +
    '<span>评委 <b>' + esc(r.judgeType === 'agent' ? '本地 agent' : (r.judgeName || '（未评分）')) + '</b></span>' +
    (r.judgeError ? '<span class="err-note" style="color:#F6C177">' + esc(r.judgeError) + '</span>' : '') +
    '<span>发起 <b>' + esc(r.createdBy || '') + '</b> · ' + esc(String(r.createdAt || '').replace('T', ' ').slice(0, 16)) + '</span>' +
    '<span>运行 <span class="mono">' + esc(r.id) + '</span></span>';
  const location = r.artifactStore === 's3' ? '共享存储' : 'data/bench/' + esc(r.id) + '/';
  $('foot').innerHTML = '智鉴 Argus 评测台 · 运行 ' + esc(r.id) + ' 已归档（' + location + '），平台内「评测台」随时可回看<br>' +
    '本页为自包含 HTML，可直接归档、发送或打印成 PDF；权重调整只影响本页视图';
}

function renderWeights() {
  const el = $('weights');
  el.innerHTML = DIMS.map(d =>
    '<label class="w-item">' + esc(DIML[d]) + '<input type="number" min="0" max="100" step="5" data-w="' + d + '" value="' + (state.weights[d] || 0) + '"></label>'
  ).join('') +
  '<span class="w-sum" id="wSum"></span>' +
  '<span class="w-actions"><button id="wReset">恢复默认 30/20/15/15/10/10</button><button id="wNorm">按比例归一到 100</button></span>';
  el.querySelectorAll('input[data-w]').forEach(inp => inp.oninput = () => {
    state.weights[inp.dataset.w] = Math.max(0, Math.min(100, Number(inp.value) || 0));
    updateWSum(); renderCards(); renderDims(); renderObj(); renderDetail(); // 不重建输入框，保住焦点
  });
  $('wReset').onclick = () => { state.weights = { factual: 30, insight: 20, completeness: 15, actionable: 15, clarity: 10, grounding: 10 }; renderWeights(); renderCards(); renderDims(); renderObj(); renderDetail(); };
  $('wNorm').onclick = () => {
    const s = wsum(); if (!s) return;
    let acc = 0;
    DIMS.forEach((d, i) => { state.weights[d] = Math.round(state.weights[d] / s * 100); acc += state.weights[d]; });
    state.weights[DIMS[0]] += 100 - acc;
    renderWeights(); renderCards(); renderDims(); renderObj(); renderDetail();
  };
  updateWSum();
}
function updateWSum() {
  const sum = wsum();
  const el = $('wSum');
  if (!el) return;
  el.className = 'w-sum' + (sum === 100 ? '' : ' bad');
  el.innerHTML = '合计 <b>' + sum + '</b>' + (sum === 100 ? '（已归一）' : '（≠100 时按比例折算）');
}

function renderToggle() {
  const el = $('verToggle');
  el.querySelectorAll('.vchip').forEach(n => n.remove());
  for (const v of VERS) {
    const c = document.createElement('span');
    c.className = 'vchip' + (state.visible.has(v.id) ? '' : ' off');
    c.innerHTML = '<span class="dot" style="background:' + v.color + '"></span>' + esc(v.id + ' · ' + v.label);
    c.title = v.kind;
    c.onclick = () => { state.visible.has(v.id) ? state.visible.delete(v.id) : state.visible.add(v.id); renderAll(); };
    el.appendChild(c);
  }
}

const visVers = () => VERS.filter(v => state.visible.has(v.id));
const vAgg = vid => {
  const arr = DATA.hunks.map(h => aggOf(h.vers[vid] && h.vers[vid].scores)).filter(x => x != null);
  return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null;
};
const vDim = (vid, d) => {
  const arr = DATA.hunks.map(h => h.vers[vid] && h.vers[vid].scores && h.vers[vid].scores[d]).filter(x => x != null);
  return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null;
};

function comboText(m) {
  if (!m) return '';
  const parts = [];
  if (m.explainModel) parts.push('说明 ' + m.explainModel);
  if ((m.findingsModels || []).length) parts.push('检查 ' + m.findingsModels.join(' + '));
  return parts.join(' · ') || '（组合信息未记录）';
}
function totalDur(m) {
  if (!m) return null;
  const a = m.explainDurationMs, b = m.findingsDurationMs;
  if (a == null && b == null) return null;
  return (a || 0) + (b || 0);
}

function renderCards() {
  const aggs = VERS.map(v => [v.id, vAgg(v.id)]).filter(x => x[1] != null).sort((a, b) => b[1] - a[1]);
  const win = aggs.length ? aggs[0][0] : null;
  $('cards').innerHTML = VERS.map(v => {
    const a = vAgg(v.id), m = v.metrics || {}, halN = DATA.hunks.filter(h => (h.vers[v.id].hallucinations || []).length).length;
    const fnd = m.findings || {}, dur = totalDur(m);
    return '<div class="vcard' + (v.id === win ? ' winner' : '') + '">' +
      (v.id === win ? '<span class="vtag">本次推荐</span>' : '') +
      '<h3><span class="dot" style="width:10px;height:10px;border-radius:50%;background:' + v.color + ';display:inline-block"></span>' + esc(v.id + ' · ' + v.label) + '</h3>' +
      '<div class="model">' + esc(comboText(m)) + '</div>' +
      '<div class="big" style="color:' + v.color + '">' + (a == null ? '—' : a.toFixed(2)) + '<small>/ 5.0</small></div>' +
      '<div class="sub">' +
      '<span>覆盖率 <b>' + (m.coverage != null ? m.coverage + '%' : '—') + '</b></span>' +
      '<span>耗时 <b>' + (dur != null ? fmtDur(dur) : '—') + '</b></span>' +
      '<span>成本 <b>' + (m.estCost != null ? '¥' + m.estCost : '—') + '</b></span>' +
      '<span>发现 <b>' + (fnd.total != null ? fnd.total + ' 条' : '—') + '</b></span>' +
      '<span>幻觉 <b style="color:' + (halN ? 'var(--red)' : 'var(--teal)') + '">' + halN + ' 处</b></span></div></div>';
  }).join('');
}

function renderDims() {
  $('dims').innerHTML = DIMS.map(d => {
    const bars = visVers().map(v => {
      const val = vDim(v.id, d);
      return '<div class="dbar"><b style="color:' + v.color + '">' + v.id + '</b>' +
        '<div class="track"><div class="fill" style="width:' + (val == null ? 0 : (val / 5 * 100).toFixed(1)) + '%;background:' + v.color + '"></div></div>' +
        '<span class="val">' + (val == null ? '—' : val.toFixed(2)) + '</span></div>';
    }).join('');
    return '<div class="dim-row"><div class="dn">' + esc(DIML[d]) + '<small>' + (state.weights[d] || 0) + '%</small></div><div class="dim-bars">' + bars + '</div></div>';
  }).join('');
}

function renderObj() {
  const vis = visVers();
  const rows = [
    ['说明模型', v => esc((v.metrics && v.metrics.explainModel) || '—')],
    ['检查评审器', v => esc(((v.metrics && v.metrics.findingsModels) || []).join(' + ') || '—') + (v.metrics && v.metrics.arbitrator ? '（仲裁）' : '')],
    ['生成时间', v => esc(String((v.metrics && v.metrics.generatedAt) || '—').replace('T', ' ').slice(0, 16))],
    ['说明覆盖', v => v.metrics ? v.metrics.explained + ' / ' + v.metrics.totalHunks + ' 处（' + v.metrics.coverage + '%）' : '—'],
    ['生成耗时', v => { const d = v.metrics && totalDur(v.metrics); return d != null ? fmtDur(d) : '—（历史报告未记录）'; }],
    ['成本（估算）', v => v.metrics && v.metrics.estCost != null ? '¥' + v.metrics.estCost : '—'],
    ['AI 发现（B/M/m/i）', v => { const f = v.metrics && v.metrics.findings; return f ? f.blocker + ' / ' + f.major + ' / ' + f.minor + ' / ' + f.info : '—'; }],
    ['幻觉记录', v => DATA.hunks.filter(h => (h.vers[v.id].hallucinations || []).length).length + ' 处'],
    ['综合分', v => { const a = vAgg(v.id); return a == null ? '—' : '<b>' + a.toFixed(2) + '</b>'; }],
    ['性价比（综合/成本）', v => {
      const a = vAgg(v.id), c = v.metrics && v.metrics.estCost;
      if (a == null || c == null || !c) return '—';
      return (a / c).toFixed(2);
    }]
  ];
  $('objTable').innerHTML =
    '<thead><tr><th style="width:180px">指标</th>' + vis.map(v => '<th><span class="vhead"><span class="dot" style="background:' + v.color + '"></span>' + esc(v.id + ' · ' + v.label) + '</span></th>').join('') + '</tr></thead>' +
    '<tbody>' + rows.map(r => '<tr><td>' + r[0] + '</td>' + vis.map(v => '<td>' + r[1](v) + '</td>').join('') + '</tr>').join('') + '</tbody>';
}

function renderDetail() {
  const vis = visVers();
  const sel = $('fileSel');
  if (sel.options.length <= 1) {
    [...new Set(DATA.hunks.map(h => h.file))].forEach(f => { const o = document.createElement('option'); o.value = f; o.textContent = f; sel.appendChild(o); });
  }
  const rows = DATA.hunks.filter(h => {
    if (state.file && h.file !== state.file) return false;
    const aggs = vis.map(v => aggOf(h.vers[v.id] && h.vers[v.id].scores)).filter(x => x != null);
    if (state.gapOnly && (aggs.length < 2 || Math.max(...aggs) - Math.min(...aggs) < 1.0)) return false;
    if (state.halOnly && !vis.some(v => (h.vers[v.id].hallucinations || []).length)) return false;
    return true;
  });
  let html = '<thead><tr><th class="hcol">改动处（' + rows.length + '）</th>' +
    vis.map(v => '<th style="min-width:210px"><span class="vhead"><span class="dot" style="background:' + v.color + '"></span>' + esc(v.id + ' · ' + v.label) + '</span></th>').join('') + '</tr></thead><tbody>';
  for (const h of rows) {
    const aggs = vis.map(v => aggOf(h.vers[v.id] && h.vers[v.id].scores)).filter(x => x != null);
    const gap = aggs.length > 1 ? Math.max(...aggs) - Math.min(...aggs) : 0;
    html += '<tr class="hrow" data-h="' + esc(h.id) + '"><td class="hcol"><div class="h-id">' + esc(h.id) + '</div>' +
      '<div class="h-file">' + esc(h.file) + '</div><div class="h-sum">' + esc(h.header) + '</div>' +
      (gap >= 1.0 ? '<span class="gap-tag">分歧 ' + gap.toFixed(1) + '</span>' : '') + '</td>' +
      vis.map(v => {
        const d = h.vers[v.id] || {};
        const a = aggOf(d.scores);
        const note = d.judgeError ? '评分失败：' + d.judgeError : (d.comment || (d.expl ? '' : '该版本无此说明'));
        return '<td><span class="pill ' + pillCls(a) + '">' + (a == null ? '—' : a.toFixed(1)) + '</span>' +
          ((d.hallucinations || []).length ? '<span class="hal">幻觉</span>' : '') +
          '<div class="vnote">' + esc(note) + '</div></td>';
      }).join('') + '</tr>';
    if (state.open === h.id) {
      html += '<tr class="xrow"><td colspan="' + (vis.length + 1) + '"><div class="xgrid">' +
        vis.map(v => {
          const d = h.vers[v.id] || {};
          const a = aggOf(d.scores);
          return '<div class="xbox"><h4><span class="dot" style="width:9px;height:9px;border-radius:50%;background:' + v.color + ';display:inline-block"></span>' + esc(v.id + ' · ' + v.label) +
            '<span class="pill ' + pillCls(a) + '" style="margin-left:auto">' + (a == null ? '—' : a.toFixed(1)) + '</span></h4>' +
            (d.scores ? '<div class="minidims">' + DIMS.map(k => esc(DIML[k].slice(0, 2)) + ' ' + d.scores[k].toFixed(1)).join(' · ') + '</div>' : '') +
            '<div class="expl">' + esc(d.expl || '（该版本未产出此说明）') + '</div>' +
            '<div class="judge"><b>评委：</b>' + esc(d.judgeError ? '评分失败：' + d.judgeError :
              [(d.hallucinations || []).length ? '幻觉：' + d.hallucinations.join('；') : '', d.evidence ? '举证：' + d.evidence : '', d.comment || ''].filter(Boolean).join('　') || '（未评分）') + '</div></div>';
        }).join('') + '</div></td></tr>';
    }
  }
  $('detTable').innerHTML = html + '</tbody>';
  $('cnt').textContent = '显示 ' + rows.length + ' / ' + DATA.hunks.length + ' 处';
  $('detTable').querySelectorAll('tr.hrow').forEach(tr => tr.onclick = () => {
    state.open = state.open === tr.dataset.h ? null : tr.dataset.h; renderDetail();
  });
}

function renderAll(withToggle = true) {
  renderHero(); renderWeights(); if (withToggle) renderToggle();
  renderCards(); renderDims(); renderObj(); renderDetail();
}
$('fileSel').onchange = e => { state.file = e.target.value; renderDetail(); };
$('gapOnly').onchange = e => { state.gapOnly = e.target.checked; renderDetail(); };
$('halOnly').onchange = e => { state.halOnly = e.target.checked; renderDetail(); };
renderAll();
</script>
</body>
</html>
`;

module.exports = { renderBenchReport };
