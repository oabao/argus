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
  '    "callers":[{"name":"调用方函数/入口","loc":"仓库内相对路径:行号","depth":1}],\n' +
  '    "self":"本改动所在函数/方法名（一句话）",\n' +
  '    "callees":[{"name":"被调用的下游函数/服务","loc":"仓库内相对路径:行号","depth":1}]\n' +
  '  },\n' +
  '  "bizChain":[{"step":"业务步骤名（如：用户提交订单）","desc":"这一步做什么、与本改动的关系"}],\n' +
  '  "impacts":[{"target":"受影响的链路/模块/调用方","why":"为什么受影响"}]\n' +
  '}]}\n' +
  '要求：\n' +
  '1. 每个我给的 [HUNK_ID] 都必须有一条，一个都不能漏；\n' +
  '2. callers/callees 必须来自你实际读到的仓库代码（每侧最多 12 个），不确定就宁可少写也不要编造；\n' +
  '   loc 必须是「仓库内相对路径:行号」（如 src/main/java/com/foo/OrderService.java:42）——' +
  '评审人要能点节点直接跳到代码；实在定位不到本地文件的（JDK/框架/跨服务调用），loc 留空串，不要写类名或 FQN。\n' +
  '   其中 depth 表示相隔几层调用：1 = 直接调用它 / 直接被它调用；2 = 隔一层；3 = 隔两层……最多到 5。\n' +
  '   复杂系统不要偷懒压成 1：请按真实链路标注层级（例如 Web 层 → Controller → Service → 本方法，Web 层就是 depth:3），' +
  '   每层给 1~3 个最有代表性的节点即可；只标你确实读到的，没读到的层级不要编造。\n' +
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

// 走读旅程 / 审核视图点开「流程图」页签但这一处没有流程图时，要说清原因。
// 尤其是测试/规格文件：按规则本就不生成，绝不能用「可能尚未生成或已被清理」这种
// 看起来像生成失败的提示（用户会以为功能坏了）。
// opts.requested：本次生成是否勾选了流程图（true / false / 未知 undefined）。
function flowchartSkipInfo(file, opts) {
  const o = opts || {};
  const p = String(file || '');
  if (isTestPath(p)) {
    return { reason: 'test', message: '测试/规格文件按规则不生成流程图（不是生成失败，AI 说明不受影响）。' };
  }
  if (o.requested === false) {
    return { reason: 'disabled', message: '本次生成没有勾选「同时生成流程图」（需要本地 Agent 深读），所以这一处没有流程图。' };
  }
  if (o.requested === true) {
    if (isDocPath(p)) {
      return { reason: 'doc', message: '这一处没有流程图：文档文件可能按设置跳过（关闭了「文档改动也生成流程图」），或本次未产出。' };
    }
    return { reason: 'missing', message: '这一处没有流程图：本次勾选了流程图，但这一处未产出（可能被跳过或生成失败），不影响 AI 说明；可重新生成该文件说明。' };
  }
  return { reason: 'unknown', message: '这一处没有流程图（可能是生成时未勾选流程图、未使用本地 Agent 深读，或来自旧版本产物；不是加载失败）。' };
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function cut(s, n) { s = String(s == null ? '' : s).trim(); return s.length > n ? s.slice(0, n) : s; }
function arr(v, max) { return Array.isArray(v) ? v.slice(0, max) : []; }

// 调用链深度/节点数上限（v2.6.25）
//   · 层数不再是固定 2 层：depth 支持 1..5，渲染端按实际层级动态生成分层带，有几层画几层；
//   · 真正让人担心「丢信息」的是**静默截断**：所以每侧保留到 12 个，超出部分在图上明确标注「另有 N 个未画出」。
const FC_MAX_DEPTH = 5;
const FC_MAX_PER_SIDE = 12;
// v2.6.27：被截掉的节点不再只留一个数字 —— 保留具体条目（各侧再限 50，防提示词注入超大数组），
// 图上「还有 N 个未画出」可展开成列表，每行都能点开代码抽屉。截断不再等于信息消失。
const FC_MAX_OVERFLOW = 50;
const fcDepth = (v) => {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(FC_MAX_DEPTH, n);
};
const fcNodeOf = (c) => ({ name: cut(c && c.name, 80), loc: cut(c && c.loc, 120), depth: fcDepth(c && c.depth) });

// 契约校验：锚点必须在当前输入集合内（越界=幻觉，丢弃）；字段统一截断
function validateFlowcharts(list, validIds) {
  const out = [];
  const dropped = [];
  for (const it of Array.isArray(list) ? list : []) {
    const id = String((it && it.hunkId) || '');
    if (!validIds.has(id)) { dropped.push(id || '(空)'); continue; }
    const cf = (it && it.codeFlow) || {};
    const rawCallers = Array.isArray(cf.callers) ? cf.callers.filter(c => c && c.name) : [];
    const rawCallees = Array.isArray(cf.callees) ? cf.callees.filter(c => c && c.name) : [];
    const callers = arr(rawCallers, FC_MAX_PER_SIDE).map(fcNodeOf);
    const callees = arr(rawCallees, FC_MAX_PER_SIDE).map(fcNodeOf);
    out.push({
      hunkId: id,
      summary: cut(it.summary, 200),
      codeFlow: { callers, self: cut(cf.self, 120), callees },
      // more 是「真实条数」，overflow 是「具体是哪几个」：数量用于文案，条目用于展开列表
      more: {
        callers: Math.max(0, rawCallers.length - callers.length),
        callees: Math.max(0, rawCallees.length - callees.length)
      },
      overflow: {
        callers: arr(rawCallers.slice(FC_MAX_PER_SIDE), FC_MAX_OVERFLOW).map(fcNodeOf),
        callees: arr(rawCallees.slice(FC_MAX_PER_SIDE), FC_MAX_OVERFLOW).map(fcNodeOf)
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

// 从 "路径:行" / "路径:行-行" 里解出可跳转目标。必须指向具体文件才算，
// "JDK"、"guava"、"com.foo.Bar"（Java 类名）、"模块名" 这类定位不了 → 返回 null（节点不可点）
const CODE_EXT = new Set(('js ts jsx tsx mjs cjs vue svelte py java kt kts scala go rs rb php cs c h cc cpp cxx hpp m mm swift ' +
  'sh bash zsh sql lua dart pl r ex exs erl clj cljs groovy gradle proto graphql yaml yml json toml ini xml html css scss less').split(' '));
function parseLoc(loc) {
  // v2.9.3：中文语境下 agent 常把「文件：12」「12—20」「12 ～ 20」写出来，
  // 半角正则会把它们全部判为不可定位 → 节点变不可点。这里先归一化标点与空格。
  const s = String(loc || '').trim()
    .replace(/：/g, ':')                    // 全角冒号
    .replace(/[—–－~～]/g, '-')              // 长横线/全角波浪线 → 半角减号
    .replace(/\s*([:\-])\s*/g, '$1');        // 冒号/减号前后空格
  const m = /^(.+?):(\d+)(?:-(\d+))?$/.exec(s);
  if (!m) return null;
  const p = m[1].trim().replace(/\\/g, '/');
  const em = /\.[A-Za-z0-9]+$/.exec(p);
  if (!em) return null;
  // 带目录的按文件处理；只有一段的（A.java / com.foo.Bar）要求后缀是已知代码后缀，
  // 否则 agent 给的类名/FQN 会被误判成文件
  if (!p.includes('/') && !CODE_EXT.has(em[0].slice(1).toLowerCase())) return null;
  const start = parseInt(m[2], 10);
  if (!start) return null;
  const end = m[3] ? parseInt(m[3], 10) : start;
  return { path: p, start, end: Math.max(start, end) };
}

// hunk 头 "@@ -a,b +c,d @@" 里取新文件区间（本改动节点用它定位）
function parseHeaderRange(header) {
  const m = /\+(\d+)(?:,(\d+))?/.exec(String(header || ''));
  if (!m) return null;
  const start = parseInt(m[1], 10);
  const len = m[2] ? parseInt(m[2], 10) : 1;
  return start ? { start, end: start + Math.max(0, len - 1) } : null;
}

// v2.6.27：被截断的节点就地展开成列表（不弹窗）——它属于「图的一部分」，
// 展开后仍在图里，读者能立刻把名字和图上分层对照起来；每行可点，复用同一个代码抽屉。
function overflowHtml(more, ov) {
  const c = (ov && ov.callers) || [];
  const d = (ov && ov.callees) || [];
  const nc = (more && more.callers) || 0;
  const nd = (more && more.callees) || 0;
  if (!nc && !nd) return '';
  const rowOf = (n, kind) => {
    const link = parseLoc(n.loc);
    const tag = kind === 'up' ? '调用方' : '下游';
    const attrs = link
      ? ` class="fc-of-row is-clickable" tabindex="0" role="button" data-path="${esc(link.path)}" data-start="${link.start}" data-end="${link.end}"` +
        ` aria-label="${esc(tag + '：' + n.name + '（点击查看代码）')}"`
      : ` class="fc-of-row" aria-label="${esc(tag + '：' + n.name + '（位置未给出，不可点）')}"`;
    return `<div${attrs}><span class="fc-of-tag ${kind === 'up' ? 'up' : 'dn'}">${tag}</span>` +
      `<span class="fc-of-name">${esc(n.name)}</span>` +
      `<span class="fc-of-loc">${esc(n.loc || '—')}</span>` +
      `<span class="fc-of-go">${link ? '↗' : ''}</span></div>`;
  };
  const rows = c.map(n => rowOf(n, 'up')).concat(d.map(n => rowOf(n, 'dn')));
  const label = [nc ? `${nc} 个调用方` : '', nd ? `${nd} 个下游` : ''].filter(Boolean).join('、');
  const rest = nc + nd - rows.length;
  return `<div class="fc-overflow">` +
    `<button type="button" class="fc-of-btn" aria-expanded="false">还有 ${nc + nd} 个未画出` +
    `<span class="fc-of-list-label">（${esc(label)}）</span><span class="fc-of-act">展开查看</span></button>` +
    `<div class="fc-of-list" hidden>` +
    (rows.join('') || '<div class="fc-of-empty">agent 只给了数量，没给出具体条目</div>') +
    (rest > 0 ? `<div class="fc-of-empty">另有 ${rest} 个未列出（单侧上限 ${FC_MAX_OVERFLOW} 个）</div>` : '') +
    `</div></div>`;
}

function svgCallChain(cf, opt) {
  const cfg = opt || {};
  const withLink = (n, loc) => { n.link = parseLoc(loc); return n; };
  const withSelfLink = (n, changed) => {
    const ch = changed || {};
    n.link = ch.path && ch.start ? { path: ch.path, start: ch.start, end: ch.end || ch.start } : null;
    return n;
  };
  const callers = (cf.callers || []).map(c => withLink(fcNode(c.name, c.loc, 'up', { depth: fcDepth(c.depth) }), c.loc));
  const callees = (cf.callees || []).map(c => withLink(fcNode(c.name, c.loc, 'down', { depth: fcDepth(c.depth) }), c.loc));
  if (!callers.length && !callees.length) {
    return '<div class="empty">未在仓库中定位到明确的上下游调用（可能是新引入的独立逻辑）</div>';
  }
  const entryName = String(cfg.bizEntry || '').slice(0, 60);

  // 按 depth 归层：有几层画几层（不再固定「直接/间接」两层）
  const groupByDepth = (list) => {
    const m = new Map();
    for (const n of list) {
      if (!m.has(n.depth)) m.set(n.depth, []);
      m.get(n.depth).push(n);
    }
    return [...m.entries()].sort((a, b) => a[0] - b[0]).map(([depth, nodes]) => ({ depth, nodes }));
  };
  const upLevels = groupByDepth(callers);      // depth 1..5，1 最靠近本改动
  const downLevels = groupByDepth(callees);

  // 颜色随层数加深而变淡：越外层越"远"
  const UP_TINT = ['#EEF4FF', '#F4F8FF', '#F8FAFF', '#FAFCFF', '#FCFDFF'];
  const UP_ACCENT = ['#5B8DEF', '#7EA0E8', '#93AFEA', '#A8BEEC', '#BCCDEE'];
  const DN_TINT = ['#EDFAF1', '#F3FBF6', '#F7FCF9', '#FAFDFB', '#FCFEFC'];
  const DN_ACCENT = ['#3DA35D', '#79C08F', '#94CDA4', '#AFDABA', '#C7E6CF'];

  const bands = [];
  if (entryName && callers.length) {
    bands.push({ key: 'entry', label: '业务入口', tint: '#F6F3FF', accent: '#7048E8', depth: 0,
      nodes: [fcNode(entryName, '', 'entry', { depth: 0 })] });
  }
  // 上游：从最外层往里排（数组是 depth 升序，需要反过来）
  const upBands = [...upLevels].reverse().map(lv => ({
    key: 'up' + lv.depth,
    label: lv.depth === 1 ? '直接调用方' : `上游 · 第 ${lv.depth} 层`,
    tint: UP_TINT[lv.depth - 1], accent: UP_ACCENT[lv.depth - 1],
    depth: lv.depth, nodes: lv.nodes
  }));
  bands.push(...upBands);
  bands.push({ key: 'self', label: '本改动', tint: '#FFF6EA', accent: '#E8912D', depth: 0,
    nodes: [withSelfLink(fcNode('★ 本改动', cf.self || '', 'self', { depth: 0 }), cfg.changed)] });
  const downBands = downLevels.map(lv => ({
    key: 'dn' + lv.depth,
    label: lv.depth === 1 ? '直接下游' : `下游 · 第 ${lv.depth} 层`,
    tint: DN_TINT[lv.depth - 1], accent: DN_ACCENT[lv.depth - 1],
    depth: lv.depth, nodes: lv.nodes
  }));
  bands.push(...downBands);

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
  const self = byKey.self;
  // 业务入口 → 最外层上游（没有上游则直连本改动）：业务触发，弱关联
  if (byKey.entry) nearestPair(byKey.entry, upBands[0] || self, 'weak');
  // 上游逐层往里连；层与层之间是隔层关系 → 中关联
  for (let i = 0; i < upBands.length - 1; i++) nearestPair(upBands[i], upBands[i + 1], 'medium');
  if (upBands.length) {
    const nearest = upBands[upBands.length - 1]; // 最靠近本改动的一层
    if (nearest.depth === 1) fanIn(nearest, self, 'strong'); // 直接调用方 → 本改动，逐条
    else nearestPair(nearest, self, 'medium');
  }
  // 下游逐层往外连
  if (downBands.length) {
    const nearest = downBands[0];
    if (nearest.depth === 1) branch(self, nearest, 'strong');
    else nearestPair(self, nearest, 'medium');
    for (let i = 0; i < downBands.length - 1; i++) nearestPair(downBands[i], downBands[i + 1], 'medium');
  }

  const textOf = (node) => {
    const roleText = node.role === 'entry' ? '业务入口' : node.role === 'self' ? '本改动'
      : node.role === 'up' ? (node.depth === 1 ? '调用方' : `上游第 ${node.depth} 层`)
        : (node.depth === 1 ? '被调用' : `下游第 ${node.depth} 层`);
    return `${roleText}：${node.name}${node.loc ? ' — ' + node.loc : ''}`;
  };
  const nodeSvg = (node) => {
    const fill = node.role === 'self' ? '#FFF1DC' : node.role === 'up' ? '#FFFFFF' : node.role === 'entry' ? '#FFFFFF' : '#FFFFFF';
    const stroke = node.role === 'self' ? '#E8912D' : node.role === 'up' ? '#A9C1F2' : node.role === 'entry' ? '#C4B5F0' : '#A9DCBB';
    const bar = node.role === 'self' ? '#E8912D' : node.role === 'up' ? '#5B8DEF' : node.role === 'entry' ? '#7048E8' : '#3DA35D';
    const sw = node.role === 'self' ? 2 : 1.2;
    const title = fcClip(node.name, node.w - 26, 12.5);
    const sub = node.loc ? fcClip(node.loc, node.w - 26, 10.5) : '';
    // v2.6.26：可点节点带上定位信息（点击 → 右侧抽屉看代码并高亮）
    const target = node.link;
    const attrs = target
      ? ` class="fc-node is-clickable" tabindex="0" role="button" data-path="${esc(target.path)}" data-start="${target.start}" data-end="${target.end}" data-loc="${esc(node.loc || '')}" aria-label="${esc(textOf(node))}（点击查看代码）"`
      : ` class="fc-node"`;
    return `<g${attrs}><title>${esc(textOf(node))}</title>` +
      `<rect x="${node.x}" y="${node.y}" width="${node.w}" height="${FC_NODE_H}" rx="9" fill="${fill}" stroke="${stroke}" stroke-width="${sw}"/>` +
      `<rect x="${node.x}" y="${node.y + 8}" width="3" height="${FC_NODE_H - 16}" rx="1.5" fill="${bar}"/>` +
      `<text x="${node.x + node.w / 2}" y="${node.y + (sub ? 23 : 30)}" text-anchor="middle" font-size="12.5" font-weight="600" fill="#1a2332">${esc(title)}</text>` +
      (sub ? `<text x="${node.x + node.w / 2}" y="${node.y + 39}" text-anchor="middle" font-size="10.5" fill="#6B7A90">${esc(sub)}</text>` : '') +
      (target ? `<text class="fc-go" x="${node.x + node.w - 11}" y="${node.y + 15}" text-anchor="end" font-size="11" fill="#E8912D">↗</text>` : '') +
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

  const more = cfg.more || {};
  const maxUp = upLevels.length ? upLevels[upLevels.length - 1].depth : 0;
  const maxDown = downLevels.length ? downLevels[downLevels.length - 1].depth : 0;
  // v2.6.27：两件事分开写。深度只统计「已画出」的节点，被截掉的可能是更深层，
  // 以前用 · 把它们挤在一句里，读者会把「共 9 层」和「上限 12 个」串读。
  const truncated = !!(more.callers || more.callees);
  const notes = [];
  if (maxUp >= 2 || maxDown >= 2) {
    notes.push(`调用链深度：上游 ${maxUp} 层 / 下游 ${maxDown} 层（共 ${maxUp + maxDown + 1} 层；` +
      (truncated ? '这是已画出部分的深度，未画出的可能更深' : '层数由 agent 在仓库里实际读到的调用深度决定') + '）');
  }
  const noteHtml = notes.map(t => `<div class="fc-note">${esc(t)}</div>`).join('') +
    overflowHtml(more, cfg.overflow);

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
    '</svg>' + noteHtml;
}

// 关联强弱图例：颜色 + 线型双编码（不只靠颜色区分，色弱也能读）
function strengthLegend(canClick) {
  return '<div class="legend">' +
    '<span class="lg lg-strong"><i></i>强 · 直接调用（改动必经）</span>' +
    '<span class="lg lg-medium"><i></i>中 · 隔层调用（多一层中转）</span>' +
    '<span class="lg lg-weak"><i></i>弱 · 业务触发 / 仅链路提及</span>' +
    '<span class="lg-hint">' + (canClick
      ? '点击节点在右侧查看代码并高亮 · 悬停看完整签名'
      : '悬停节点可看完整签名（导出件不支持打开代码）') + '</span>' +
    '</div>';
}

// ---- v2.6.26：右侧代码抽屉（内联实现，保持 HTML 自包含可分享） ----
// 交互约定：点节点 → 右侧抽屉看代码并高亮目标行，不跳页、不丢图上的位置；
// 抽屉是非模态（aria-modal=false），不阻断继续看图；Esc / 点遮罩关闭，焦点回到原节点。
// 没有评审 key（导出件、传阅件）时只提示、不发请求。
const FcDrawer = {
  html() {
    return `
<div id="fcBackdrop" class="fc-backdrop" hidden></div>
<aside id="fcDrawer" class="fc-drawer" role="dialog" aria-modal="false" aria-labelledby="fcDrawerTitle" hidden>
  <div class="fc-drawer-head">
    <div class="fc-head-main">
      <div class="fc-drawer-path" id="fcDrawerTitle">代码</div>
      <div class="fc-drawer-sub" id="fcDrawerSub"></div>
    </div>
    <button id="fcDrawerClose" class="fc-drawer-close" aria-label="关闭代码面板" title="关闭（Esc）">×</button>
  </div>
  <div class="fc-toolbar">
    <input id="fcSearch" class="fc-search" type="search" placeholder="搜索函数或关键字…" autocomplete="off" spellcheck="false" aria-label="在当前文件中搜索">
    <span id="fcSearchCount" class="fc-search-count" aria-live="polite"></span>
    <button id="fcPrev" class="fc-btn-icon" title="上一处（↑）" aria-label="上一处" hidden>↑</button>
    <button id="fcNext" class="fc-btn-icon" title="下一处（↓ / Enter）" aria-label="下一处" hidden>↓</button>
    <button id="fcFuncOnly" class="fc-btn-ghost fc-toggle" title="只保留函数声明行（过滤掉调用与注释）" aria-pressed="false" hidden>只看声明</button>
    <button id="fcFull" class="fc-btn-ghost" title="展开该文件（以本改动为中心，上下各 1000 行）">全文</button>
    <button id="fcMoreCtx" class="fc-btn-ghost" title="多加载一些上下文行">更多上下文</button>
  </div>
  <div class="fc-drawer-body" id="fcDrawerBody" tabindex="0"></div>
  <button id="fcAnchor" class="fc-anchor" hidden><span aria-hidden="true">⌖</span><span id="fcAnchorLabel">返回改动行</span></button>
  <div class="fc-drawer-foot">
    <button id="fcCopyLoc" class="fc-btn-ghost" title="复制 文件:行 位置">复制位置</button>
    <span class="fc-drawer-hint">Esc 关闭 · ↑↓ 跳命中</span>
  </div>
</aside>
<script>
(function () {
  var SPAN = 1000;                 // 全文态每次加载的行数（用户定的：初始上下各 1000，滚到边界再点）
  var key = document.body.getAttribute('data-fc-key') || '';
  var changedFile = document.body.getAttribute('data-fc-file') || '';
  var drawer = document.getElementById('fcDrawer');
  var backdrop = document.getElementById('fcBackdrop');
  var bodyEl = document.getElementById('fcDrawerBody');
  var pathEl = document.getElementById('fcDrawerTitle');
  var subEl = document.getElementById('fcDrawerSub');
  var searchEl = document.getElementById('fcSearch');
  var countEl = document.getElementById('fcSearchCount');
  var prevBtn = document.getElementById('fcPrev');
  var nextBtn = document.getElementById('fcNext');
  var funcBtn = document.getElementById('fcFuncOnly');
  var fullBtn = document.getElementById('fcFull');
  var moreBtn = document.getElementById('fcMoreCtx');
  var copyBtn = document.getElementById('fcCopyLoc');
  var closeBtn = document.getElementById('fcDrawerClose');
  var anchorBtn = document.getElementById('fcAnchor');
  var anchorLabel = document.getElementById('fcAnchorLabel');
  var nodes = Array.prototype.slice.call(document.querySelectorAll('[data-path][data-start]'));
  var cur = null;
  var lastFocus = null;
  var timer = null;
  var io = null;
  var st = {
    mode: 'snippet', ctx: 12, total: 0, from: 0, to: 0,
    hasBefore: false, hasAfter: false, info: null,
    // all = 服务端全量命中；matches = 过滤后的命中（只看声明时只留 isFunc）
    lines: [], q: '', all: [], matches: [], mi: -1, mIndex: {},
    funcOnly: false, findTrunc: false, dirty: false
  };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function narrow() { return window.matchMedia && window.matchMedia('(max-width:720px)').matches; }
  function state(msg) {
    bodyEl.innerHTML = '<div class="fc-drawer-state">' + msg + '</div>';
    if (io) { io.disconnect(); io = null; }
    anchorBtn.hidden = true;
  }
  function open() {
    drawer.hidden = false;
    if (narrow()) {
      backdrop.hidden = false;
      document.body.style.overflow = 'hidden';
    }
    window.requestAnimationFrame(function () { drawer.classList.add('open'); });
  }
  function close() {
    if (cur && cur.node) cur.node.classList.remove('selected');
    cur = null;
    drawer.classList.remove('open');
    document.body.style.overflow = '';
    window.setTimeout(function () {
      if (!cur) { drawer.hidden = true; backdrop.hidden = true; }
    }, 200);
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  }

  // ---- 头部副行：装载状态（片段/全文 + 行区间）是唯一真相源，不靠按钮选中态让人猜 ----
  function setHead(d) {
    if (d) st.info = d;
    var p = (st.info && st.info.path) || (cur && cur.path) || '';
    var i = p.lastIndexOf('/');
    pathEl.innerHTML = i >= 0
      ? esc(p.slice(0, i + 1)) + '<b>' + esc(p.slice(i + 1)) + '</b>'
      : '<b>' + esc(p) + '</b>';
    var bits = [st.mode === 'full' ? '全文' : '片段'];
    if (st.total) bits.push('第 ' + st.from + '–' + st.to + ' 行 / 共 ' + st.total + ' 行');
    if (st.info && st.info.requested && st.info.path && st.info.requested !== st.info.path) {
      bits.push('由「' + st.info.requested + '」定位');
    }
    if (st.info && st.info.ambiguous > 1) bits.push('仓库里有 ' + st.info.ambiguous + ' 个同名文件，已选最接近的一个');
    subEl.textContent = bits.join(' · ');
  }

  function lineHtml(ln) {
    var cls = 'fc-line';
    if (cur && ln.n >= cur.start && ln.n <= cur.end) cls += ' hit';
    var mi = st.mIndex[ln.n];
    if (mi !== undefined) cls += (mi === st.mi ? ' fc-hit-cur' : ' fc-hit-other');
    return '<div class="' + cls + '" data-n="' + ln.n + '">' +
      '<span class="fc-ln">' + ln.n + '</span>' +
      '<span class="fc-lc">' + esc(ln.text) + '</span></div>';
  }

  function render() {
    st.mIndex = {};
    for (var i = 0; i < st.matches.length; i++) st.mIndex[st.matches[i].n] = i;
    var html = '';
    if (st.mode === 'full' && st.hasBefore) {
      html += '<button class="fc-load" data-dir="up">↑ 加载上方 ' + Math.min(SPAN, st.from - 1) +
        ' 行（上面还有 ' + (st.from - 1) + ' 行）</button>';
    }
    html += st.lines.map(lineHtml).join('');
    if (st.mode === 'full' && st.hasAfter) {
      html += '<button class="fc-load" data-dir="down">↓ 加载下方 ' + Math.min(SPAN, st.total - st.to) +
        ' 行（下面还有 ' + (st.total - st.to) + ' 行）</button>';
    }
    bodyEl.innerHTML = html;
    Array.prototype.forEach.call(bodyEl.querySelectorAll('.fc-load'), function (b) {
      b.addEventListener('click', function () { loadMore(b.getAttribute('data-dir'), b); });
    });
    observeHit();
  }

  function lineEl(n) { return bodyEl.querySelector('.fc-line[data-n="' + n + '"]'); }
  function lineOffset(n) {
    var el = lineEl(n);
    return el ? el.offsetTop - bodyEl.clientHeight / 2 + el.offsetHeight / 2 : -1;
  }
  function scrollToLine(n, smooth) {
    var top = lineOffset(n);
    if (top < 0) return false;
    bodyEl.scrollTo({ top: Math.max(0, top), behavior: smooth ? 'smooth' : 'auto' });
    return true;
  }
  function topLine() {
    var top = bodyEl.scrollTop, els = bodyEl.querySelectorAll('.fc-line');
    for (var i = 0; i < els.length; i++) {
      if (els[i].offsetTop + els[i].offsetHeight > top + 1) return Number(els[i].getAttribute('data-n'));
    }
    return 0;
  }

  // 锚点：只在高亮行滚出视口后浮出（用户还没滚动前不显示，避免刚打开闪一下）
  function observeHit() {
    if (io) { io.disconnect(); io = null; }
    anchorBtn.hidden = true;
    var hit = bodyEl.querySelector('.fc-line.hit');
    if (!hit || !window.IntersectionObserver) return;
    io = new IntersectionObserver(function (es) {
      var vis = es[0] && es[0].isIntersecting;
      anchorBtn.hidden = vis || !st.dirty;
    }, { root: bodyEl, threshold: 0 });
    io.observe(hit);
  }

  function req(qs) {
    if (!key) return Promise.resolve({ error: 'no-key' });
    return fetch('/api/code?key=' + encodeURIComponent(key) + '&' + qs, { credentials: 'same-origin' })
      .then(function (r) {
        if (r.status === 401) return { error: '未登录或登录已过期：请回平台重新打开本页。' };
        return r.json().then(function (j) {
          if (!r.ok) return { error: (j && j.error) || ('加载失败（HTTP ' + r.status + '）') };
          return j;
        }, function () { return { error: '加载失败（HTTP ' + r.status + '）' }; });
      }, function () { return { error: '网络错误：无法加载代码。' }; });
  }

  function loadSnippet() {
    st.mode = 'snippet';
    st.hasBefore = false; st.hasAfter = false;
    fullBtn.textContent = '全文';
    fullBtn.disabled = !key;
    moreBtn.hidden = !key;
    setHead();
    if (!key) { state('这是流程图的导出件：位置信息可以「复制位置」，代码请回平台内查看。'); return; }
    state('正在加载代码…');
    req('path=' + encodeURIComponent(cur.path) + '&start=' + cur.start + '&end=' + cur.end +
      '&ctx=' + st.ctx + '&hint=' + encodeURIComponent(changedFile)).then(function (d) {
      if (d.error) return state(esc(d.error));
      st.lines = d.lines; st.from = d.from; st.to = d.to; st.total = d.total;
      setHead(d);
      render();
      scrollToLine(cur.start, false);
    });
  }

  // 全文态：以 center 为中心开一个 ±SPAN 的窗口；边界外还有内容时，滚到底才出现「再加载」按钮
  function openWindow(center, cb) {
    state('正在加载文件…');
    req('mode=full&path=' + encodeURIComponent(cur.path) + '&start=' + center +
      '&hint=' + encodeURIComponent(changedFile)).then(function (d) {
      if (d.error) return state(esc(d.error));
      st.mode = 'full';
      st.lines = d.lines; st.from = d.from; st.to = d.to; st.total = d.total;
      st.hasBefore = d.hasBefore; st.hasAfter = d.hasAfter;
      fullBtn.textContent = '收起';
      moreBtn.hidden = true;
      setHead(d);
      render();
      if (cb) cb(); else scrollToLine(center, false);
    });
  }

  function loadMore(dir, btn) {
    if (btn) btn.disabled = true;
    var from, to;
    if (dir === 'up') { to = st.from - 1; from = Math.max(1, to - SPAN + 1); }
    else { from = st.to + 1; to = Math.min(st.total, from + SPAN - 1); }
    if (from > to) return;
    var keepN = topLine();
    var keepEl = keepN ? lineEl(keepN) : null;
    var keepOff = keepEl ? bodyEl.scrollTop - keepEl.offsetTop : 0;
    req('mode=full&path=' + encodeURIComponent(cur.path) + '&from=' + from + '&to=' + to +
      '&hint=' + encodeURIComponent(changedFile)).then(function (d) {
      if (d.error) { if (btn) btn.disabled = false; return state(esc(d.error)); }
      if (dir === 'up') {
        st.lines = d.lines.concat(st.lines);
        st.from = d.from; st.hasBefore = d.from > 1;
      } else {
        st.lines = st.lines.concat(d.lines);
        st.to = d.to; st.hasAfter = d.to < d.total;
      }
      st.total = d.total;
      render();
      setHead();
      if (keepN) {
        var e2 = lineEl(keepN);
        if (e2) bodyEl.scrollTop = e2.offsetTop + keepOff;  // 向上补数据后把原来那行放回原位，不跳
      }
    });
  }

  // 「只看声明」：命中已带 isFunc，过滤在本地做（不再发请求）。
  // 没有声明命中时按钮隐藏 —— 不给出一个点了也没变化的开关。
  function applyFilter() {
    var hasFunc = false;
    for (var i = 0; i < st.all.length; i++) if (st.all[i].isFunc) { hasFunc = true; break; }
    if (!hasFunc) st.funcOnly = false;
    funcBtn.hidden = !st.q || !hasFunc;
    funcBtn.setAttribute('aria-pressed', String(st.funcOnly));
    funcBtn.classList.toggle('on', st.funcOnly);
    st.matches = st.funcOnly ? st.all.filter(function (m) { return m.isFunc; }) : st.all.slice();
    if (st.mi >= st.matches.length) st.mi = st.matches.length ? 0 : -1;
  }

  function syncCount() {
    if (!st.q) {
      countEl.textContent = ''; prevBtn.hidden = true; nextBtn.hidden = true;
      funcBtn.hidden = true; searchEl.classList.remove('fc-empty-hit'); return;
    }
    if (!st.matches.length) {
      countEl.textContent = '0'; prevBtn.hidden = true; nextBtn.hidden = true;
      searchEl.classList.add('fc-empty-hit');
      return;
    }
    searchEl.classList.remove('fc-empty-hit');
    countEl.textContent = (st.mi + 1) + '/' + st.matches.length + (st.findTrunc ? '+' : '');
    prevBtn.hidden = false; nextBtn.hidden = false;
  }

  function runFind(q) {
    if (!key) { localFind(q); return; }
    req('mode=find&path=' + encodeURIComponent(cur.path) + '&q=' + encodeURIComponent(q) +
      '&hint=' + encodeURIComponent(changedFile)).then(function (d) {
      if (d.error) return state(esc(d.error));
      st.all = d.matches || [];
      st.findTrunc = !!d.truncated;
      applyFilter();
      st.mi = st.matches.length ? 0 : -1;
      syncCount();
      render();
      if (st.mi >= 0) gotoMatch(0);
    });
  }

  // 导出件没有 key：只能在已渲染的片段里本地搜（够用，且不会静默无反应）
  function localFind(q) {
    var lc = q.toLowerCase();
    st.all = [];
    for (var i = 0; i < st.lines.length; i++) {
      var t = String(st.lines[i].text || '');
      if (t.toLowerCase().indexOf(lc) >= 0) st.all.push({ n: st.lines[i].n, text: t, isFunc: false });
    }
    st.findTrunc = false;
    applyFilter();
    st.mi = st.matches.length ? 0 : -1;
    syncCount();
    render();
    if (st.mi >= 0) scrollToLine(st.matches[0].n, true);
  }

  function ensureLine(n, done) {
    if (n >= st.from && n <= st.to) return done();
    // 命中行不在已加载窗口内（片段态或窗口外的全文）：以它为中心重开窗口
    openWindow(n, function () { done(); });
  }

  function gotoMatch(i) {
    var total = st.matches.length;
    if (!total) return;
    st.mi = ((i % total) + total) % total;
    var n = st.matches[st.mi].n;
    ensureLine(n, function () {
      render();                 // 重新按当前命中标色（窗口变化后还要重新挂 observation）
      scrollToLine(n, true);
      syncCount();
    });
  }

  function pick(node) {
    lastFocus = node;
    for (var i = 0; i < nodes.length; i++) nodes[i].classList.remove('selected');
    node.classList.add('selected');
    cur = {
      node: node,
      path: node.getAttribute('data-path'),
      start: Number(node.getAttribute('data-start')) || 1,
      end: Number(node.getAttribute('data-end')) || 1
    };
    // 换位置就重置搜索与滚动状态（同一文件换了函数，旧的命中没有意义）
    st.q = ''; st.all = []; st.matches = []; st.mi = -1; st.findTrunc = false; st.dirty = false;
    searchEl.value = '';
    syncCount();
    anchorLabel.textContent = '第 ' + cur.start + (cur.end > cur.start ? '–' + cur.end : '') + ' 行';
    pathEl.textContent = cur.path;
    subEl.textContent = '';
    open();
    loadSnippet();
  }

  Array.prototype.forEach.call(nodes, function (n) {
    if (!n.getAttribute('data-path')) return;
    n.addEventListener('click', function () { pick(n); });
    n.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
        e.preventDefault(); pick(n);
      }
    });
  });

  // 未画出节点列表的开合
  Array.prototype.forEach.call(document.querySelectorAll('.fc-of-btn'), function (b) {
    b.addEventListener('click', function () {
      var list = b.nextElementSibling;
      var opened = b.getAttribute('aria-expanded') === 'true';
      b.setAttribute('aria-expanded', String(!opened));
      if (list) list.hidden = opened;
      var act = b.querySelector('.fc-of-act');
      if (act) act.textContent = opened ? '展开查看' : '收起';
    });
  });

  closeBtn.addEventListener('click', close);
  backdrop.addEventListener('click', close);
  bodyEl.addEventListener('scroll', function () { if (!st.dirty) st.dirty = true; }, { passive: true });
  anchorBtn.addEventListener('click', function () { scrollToLine(cur.start, true); });

  fullBtn.addEventListener('click', function () {
    if (!key) return;
    if (st.mode === 'full') loadSnippet();
    else openWindow(cur.start);
  });
  moreBtn.addEventListener('click', function () {
    if (!cur) return;
    st.ctx = Math.min(80, st.ctx * 3);
    loadSnippet();
  });

  searchEl.addEventListener('input', function () {
    window.clearTimeout(timer);
    var v = searchEl.value.trim();
    timer = window.setTimeout(function () {
      st.q = v;
      if (v.length < 2) { st.all = []; st.matches = []; st.mi = -1; st.findTrunc = false; syncCount(); render(); return; }
      runFind(v);
    }, 250);
  });
  searchEl.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' || e.key === 'ArrowDown') {
      if (st.matches.length) { e.preventDefault(); gotoMatch(st.mi + 1); }
    } else if (e.key === 'ArrowUp') {
      if (st.matches.length) { e.preventDefault(); gotoMatch(st.mi - 1); }
    }
  });
  prevBtn.addEventListener('click', function () { gotoMatch(st.mi - 1); });
  nextBtn.addEventListener('click', function () { gotoMatch(st.mi + 1); });
  funcBtn.addEventListener('click', function () {
    st.funcOnly = !st.funcOnly;
    applyFilter();
    st.mi = st.matches.length ? 0 : -1;
    syncCount();
    render();
    if (st.mi >= 0) gotoMatch(0);
  });

  // Esc 层级退出：先清搜索，再关抽屉（通用预期）
  document.addEventListener('keydown', function (e) {
    if (!cur) return;
    if (e.key === 'Escape') {
      if (searchEl.value) {
        searchEl.value = ''; st.q = ''; st.all = []; st.matches = []; st.mi = -1; st.findTrunc = false;
        syncCount(); render();
      } else close();
      return;
    }
    if (e.key === '/' && drawer.contains(document.activeElement)) { e.preventDefault(); searchEl.focus(); }
  });

  copyBtn.addEventListener('click', function () {
    if (!cur) return;
    var text = cur.path + ':' + cur.start + (cur.end > cur.start ? '-' + cur.end : '');
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text);
    copyBtn.textContent = '已复制';
    window.setTimeout(function () { copyBtn.textContent = '复制位置'; }, 1200);
  });

  if (!key) {
    fullBtn.disabled = true;
    fullBtn.title = '导出件不含完整文件，请在平台内查看';
    moreBtn.hidden = true;
  }
})();
</script>`;
  }
};

function renderFlowchartHtml(item, meta) {
  const cf = item.codeFlow;
  // v2.6.26：有评审 key 才能拉代码（导出件/传阅件没有 key，节点只做展示）
  const canOpen = !!meta.key;
  const hr = parseHeaderRange(meta.header);
  const changed = meta.file && hr ? { path: meta.file, start: hr.start, end: hr.end } : null;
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
.fc-note{margin-top:10px;font-size:11.5px;color:#7b8a9e;line-height:1.7}
/* —— v2.6.27：未画出节点就地展开 —— */
.fc-overflow{margin-top:8px}
.fc-of-btn{display:inline-flex;align-items:center;gap:6px;border:1px solid #e2e8f1;background:#fff;border-radius:999px;
  padding:3px 12px;font-size:11.5px;color:#5b6b82;cursor:pointer}
.fc-of-btn:hover{background:#f6f8fb;border-color:#cdd8e6}
.fc-of-list-label{color:#93a1b5}
.fc-of-act{margin-left:auto;color:#C2410C}
.fc-of-list{margin-top:8px;border:1px solid var(--line);border-radius:8px;background:#fff;overflow:hidden}
.fc-of-row{display:flex;align-items:center;gap:9px;padding:6px 10px;font-size:12px;border-top:1px solid #eef2f7}
.fc-of-row:first-child{border-top:none}
.fc-of-row.is-clickable{cursor:pointer}
.fc-of-row.is-clickable:hover{background:#f6f8fb}
.fc-of-row.is-clickable:hover .fc-of-go{opacity:1}
.fc-of-row.selected{background:#fff6ea}
.fc-of-tag{flex:none;font-size:10.5px;border-radius:4px;padding:1px 6px;background:#eef4ff;color:#3b6fd4}
.fc-of-tag.dn{background:#edfaf1;color:#2f7a4a}
.fc-of-name{font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;color:#1a2332;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fc-of-loc{margin-left:auto;font:11px/1.5 ui-monospace,Menlo,monospace;color:#8a97a8;flex:none;max-width:42%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fc-of-go{flex:none;width:12px;color:#E8912D;opacity:.35;transition:opacity .12s}
.fc-of-empty{padding:8px 10px;font-size:11.5px;color:#8a97a8;border-top:1px solid #eef2f7}
/* —— v2.6.26：节点可点 → 右侧代码抽屉 —— */
.fc-node.is-clickable{cursor:pointer}
.fc-node.is-clickable .fc-go{opacity:0;transition:opacity .12s}
.fc-node.is-clickable:hover .fc-go,.fc-node.is-clickable:focus .fc-go,.fc-node.is-clickable.selected .fc-go{opacity:1}
.fc-node.is-clickable:hover rect:first-of-type{stroke:#E8912D;stroke-width:1.8}
.fc-node.is-clickable.selected rect:first-of-type{stroke:#E8912D;stroke-width:2.2}
.fc-node.is-clickable:focus{outline:none}
.fc-node.is-clickable:focus-visible rect:first-of-type{stroke:#3B5BDB;stroke-width:2.2}
.fc-backdrop{position:fixed;inset:0;background:rgba(16,22,34,.26);z-index:80;display:none}
.fc-drawer{position:fixed;top:0;right:0;height:100vh;width:min(560px,94vw);z-index:90;display:flex;flex-direction:column;
  background:#fff;border-left:1px solid var(--line);box-shadow:-16px 0 40px rgba(20,24,40,.18);
  transform:translateX(100%);transition:transform .18s ease}
.fc-drawer.open{transform:none}
@media (max-width:720px){
  /* 窄屏：抽屉变底部浮层，需要遮罩（否则盖满屏后无处可点） */
  .fc-backdrop{display:block}
  .fc-drawer{width:100vw;height:78vh;top:auto;bottom:0;border-left:none;border-top:1px solid var(--line);
    border-radius:14px 14px 0 0;transform:translateY(100%)}
  .fc-drawer.open{transform:none}
}
.fc-drawer-head{display:flex;gap:10px;align-items:flex-start;padding:14px 16px 10px;border-bottom:1px solid var(--line);background:#fff}
.fc-drawer-path{font:600 12.5px/1.5 ui-monospace,Menlo,monospace;color:var(--ink);word-break:break-all}
.fc-drawer-path b{color:#C2410C;font-weight:700}
.fc-drawer-sub{margin-top:2px;font-size:11.5px;color:var(--muted);word-break:break-all}
.fc-drawer-close{margin-left:auto;flex:none;width:26px;height:26px;border:none;border-radius:6px;background:#f1f3f7;
  color:#4b5563;font-size:16px;line-height:1;cursor:pointer}
.fc-drawer-close:hover{background:#e5e8ef}
/* 工具条：搜索占剩余宽度，其余为 icon/小按钮；装载状态不在这里，在头部副行 */
.fc-toolbar{display:flex;align-items:center;gap:6px;padding:8px 12px;border-bottom:1px solid var(--line);background:#fff}
.fc-search{flex:1;min-width:0;border:1px solid #d6dfeb;border-radius:6px;padding:5px 9px;font-size:12.5px;color:var(--ink);outline:none;background:#fff}
.fc-search::placeholder{color:#a3aebd}
.fc-search:focus{border-color:#E8912D;box-shadow:0 0 0 2px rgba(232,145,45,.14)}
.fc-search.fc-empty-hit{border-color:#c9d3e0}
.fc-search-count{flex:none;font-size:11.5px;color:#6B7A90;min-width:34px;text-align:right;font-variant-numeric:tabular-nums}
.fc-btn-icon{flex:none;width:24px;height:24px;border:1px solid var(--line);background:#fff;border-radius:5px;
  color:#4b5563;font-size:12px;line-height:1;cursor:pointer;padding:0}
.fc-btn-icon:hover{background:#f1f4f9}
.fc-btn-icon[disabled]{opacity:.4;cursor:default}
/* 过滤开关：选中态要能一眼看出（否则用户以为没生效） */
.fc-toggle{flex:none;white-space:nowrap}
.fc-toggle.on{background:#fff3e3;border-color:#f0cba4;color:#C2410C}
.fc-drawer-body{position:relative;flex:1;overflow:auto;background:#0f1722;padding:10px 0}
.fc-line{display:flex;font:12px/1.7 ui-monospace,SFMono-Regular,Menlo,monospace;color:#c8d3e0;white-space:pre}
.fc-line .fc-ln{flex:none;width:54px;padding-right:12px;text-align:right;color:#5b6b82;user-select:none}
.fc-line .fc-lc{padding-right:16px}
.fc-line.hit{background:rgba(232,145,45,.14);box-shadow:inset 3px 0 0 #E8912D}
.fc-line.hit .fc-ln{color:#f0b37e;font-weight:600}
/* 搜索命中：其余淡黄，当前橙底（在代码里标色，不弹下拉——下拉会把代码挤走） */
.fc-line.fc-hit-other{background:rgba(250,199,117,.13);box-shadow:inset 2px 0 0 rgba(250,199,117,.55)}
.fc-line.fc-hit-cur{background:rgba(232,145,45,.26);box-shadow:inset 3px 0 0 #E8912D}
.fc-line.fc-hit-cur .fc-ln{color:#ffd9ae}
/* 边界加载：只有滚到头才出现，点了才多加载一段 */
.fc-load{display:block;width:calc(100% - 24px);margin:6px 12px;padding:6px 8px;border:1px dashed #35455c;border-radius:6px;
  background:#132030;color:#9fb0c4;font-size:11.5px;cursor:pointer;text-align:center}
.fc-load:hover{background:#17293c;color:#c8d3e0}
.fc-load[disabled]{opacity:.55;cursor:default}
.fc-trunc{margin:6px 12px;padding:6px 9px;border-radius:6px;background:#3a2a12;color:#f0b37e;font-size:11.5px;line-height:1.6}
.fc-drawer-foot{display:flex;gap:8px;align-items:center;padding:10px 16px;border-top:1px solid var(--line);background:#fff}
/* 锚点：只在目标行滚出视口后浮出，带行号比「回到高亮」更好认 */
.fc-anchor{position:absolute;right:18px;bottom:52px;z-index:5;display:inline-flex;align-items:center;gap:5px;
  padding:5px 12px;border-radius:999px;border:1px solid #f0cba4;background:#fff;color:#C2410C;font-size:12px;
  font-weight:600;cursor:pointer;box-shadow:0 2px 8px rgba(20,24,40,.12)}
.fc-anchor:hover{background:#fff8ef;border-color:#E8912D}
.fc-anchor[hidden]{display:none!important}
.fc-btn-ghost{border:1px solid var(--line);background:#fff;color:#3b5bdb;border-radius:6px;padding:3px 10px;font-size:12px;cursor:pointer}
.fc-btn-ghost:hover{background:#eef2ff}
.fc-btn-ghost[disabled]{opacity:.45;cursor:default}
.fc-drawer-hint{margin-left:auto;font-size:11px;color:#9aa6b8}
.fc-drawer-state{padding:22px 18px;font-size:13px;line-height:1.8;color:#c8d3e0}
[hidden]{display:none!important}
.foot{color:var(--muted);font-size:12px;margin-top:24px;text-align:center}
</style></head><body data-fc-key="${esc(meta.key || '')}" data-fc-file="${esc(meta.file || '')}"><div class="wrap">
<h1>改动流程图</h1>
<div class="meta">文件 <code>${esc(meta.file)}</code> · 位置 <code>${esc(meta.header)}</code> · 改动锚点 <code>${esc(item.hunkId)}</code><br>
由本地 agent（${esc(meta.agent || 'agent')}）深读仓库生成 · ${esc(meta.at)}</div>

<div class="card"><h2>改动概述</h2><div class="summary">${esc(item.summary || '（agent 未给出概述）')}</div></div>

<div class="card"><h2>代码调用链（分层：业务入口 → 上游 → 本改动 → 下游）</h2>${strengthLegend(canOpen)}${svgCallChain(cf, { bizEntry: item.bizChain.length ? item.bizChain[0].step : '', more: item.more, overflow: item.overflow, changed })}</div>

<div class="card"><h2>业务链路（从业务入口到本改动）</h2>${biz || '<div class="empty">未能还原业务入口链路</div>'}</div>

<div class="card"><h2>影响范围（评审需重点核对的下游）</h2>${impacts}</div>

<div class="card"><h2>本处改动原文</h2><div class="diff">${diffLines}</div></div>

<div class="foot">本流程图由 AI 依据仓库代码生成，供评审参考；与代码冲突时以代码为准。</div>
</div>
${FcDrawer.html(canOpen)}
</body></html>`;
}

module.exports = {
  FLOWCHART_PROMPT, isTestPath, isDocPath, flowchartSkipInfo, validateFlowcharts, renderFlowchartHtml,
  parseLoc, parseHeaderRange
};
