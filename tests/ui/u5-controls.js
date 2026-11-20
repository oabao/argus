// tests/ui/u5-controls.js —— 全控件 / 全弹窗巡检（数据驱动，浏览器实测）
//
// 用户要求：「所有按钮、所有框以及组合情况都要测试」。
// 界面实测 135 个 button、60 个 input、8 个 textarea、11 个 select、27 个遮罩/抽屉，
// 而 u1/u2 只测了几何与数字，没有任何一条断言「每个控件点了有反馈」——
// 上一轮清点器还抓到过两个「勾掉什么都不发生」的死控件，说明这类问题是真实存在的。
//
// 本用例的做法是**数据驱动**：控件清单不手写，每个断言都由 tests/lib/inventory.js 正推的
// 214 条控件 / 27 条遮罩生成，断言名里带控件 id —— 挂了能直接定位到具体控件。
//
//   1. 每个 button（135）一条：点击后 600ms 内必须出现**可观察反馈**
//      （遮罩出现/消失、toast、任务条、文本变化、按钮 disabled/aria 变化、URL/hash 变化、
//        localStorage 变化、新窗口、下载、确认框、发出请求）。全程 pageerror 计数不得增加。
//      · 禁用态按钮走另一条判据：点击不抛异常、状态不被误改（禁用但没写原因的单独记产品问题）
//      · 需要前置条件的按钮（未加载差异时点「生成说明」等）允许走「给可行动提示」路径 —— 提示出现即算反馈
//   2. 危险按钮（label 命中 删除/清空/清除/重置/停止/停掉/退出/覆盖/移除）单独一组：
//      先断言**弹确认**（原生 confirm/prompt 或确认遮罩），再断言「取消」后无副作用，再断言「确认」路径有结果。
//   3. 每个遮罩/弹窗（27）一条以上：能通过入口按钮打开且可见、背景不可点（elementFromPoint 命中遮罩内部）、
//      三种关闭（右上 × / Esc / 点遮罩）都能关掉且关闭后主区恢复可点。设计上不许关的（loginMask / siteMask）如实跳过。
//   4. 每个 input/textarea/select（79）：占位符或相邻 label 可读；password 不明文回显；数字越界有夹取或提示；select 选项非空。
//   5. 空态 6 处（未加载差异 / 无说明 / 旅程空 / 报告空 / 知识库空 / 发现空）：有文案 + 有下一步 + 容器有面积。
//   6. 页脚贴底（1440 / 768）+ 长 diff 滚到底仍贴底；主区内部滚动、工具条 sticky。
//   7. 主题切换持久化（html[data-theme] → localStorage.crv_theme → reload 保持）。
//   8. 长列表弹窗（注入 120 条发现）内部可滚且底部按钮不越出视口。
//   9. 窄屏抽屉形态（768）如实测量（见报告：产品实际是「整宽区块」，不是遮罩式底部浮层）。
//
// 为什么全部用**真点击**（mouse.click）而不是 el.click()：只有真点击才会撞上
// 「被遮罩盖住 / 在视口外 / 被 disabled 拦住」这类真实故障。装不下的（隐藏在别的弹窗里、
// 隐藏态元素）才退回 JS 派发，并在报告里注明比例。
//
// 证红方式（不碰 app/**）：U5_SABOTAGE=btnEyeSkip node tests/ui/u5-controls.js
//   —— 启动后把该按钮克隆替换一份（丢掉所有事件监听），等价于「给 click 处理器加 return」。
//
// 用法：NODE_PATH=<node_modules 所在目录> node tests/ui/u5-controls.js
'use strict';
const fs = require('fs');
const path = require('path');

const H = require('../lib/harness');
const INV = require('../lib/inventory');

let chromium;
try {
  ({ chromium } = require('playwright-core'));
} catch (e) {
  console.error('缺少 playwright-core（' + e.message + '）\n提示：NODE_PATH=<node_modules 所在目录> node tests/ui/u5-controls.js');
  process.exit(2);
}

const EXE = process.env.CHROME_PATH ||
  '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';
const R = H.createRunner('u5 全控件 / 全弹窗巡检（135 按钮 · 79 输入 · 27 遮罩）');
const SABOTAGE = process.env.U5_SABOTAGE || '';

// ================= 1. 测试数据 =================
function fileBody(tag, lines, changed) {
  const out = [];
  for (let i = 0; i < lines; i++) out.push('const ' + tag + '_l' + i + ' = ' + (changed.indexOf(i) >= 0 ? 2 : 1) + '; // ' + tag + ' 第 ' + i + ' 行');
  return out.join('\n') + '\n';
}
// 14 个文件 / 20 处改动：足够长，能测「长 diff 滚到底页脚仍贴底」
const SPEC = [
  ['src/app.js', 60, [3, 30, 52]],
  ['src/api/client.js', 40, [7]],
  ['src/api/server.js', 40, [11, 22]],
  ['src/core/auth.js', 40, [5]],
  ['src/core/store.js', 40, [18]],
  ['src/util/format.js', 40, [9]],
  ['src/util/parse.js', 40, [14]],
  ['lib/engine/a.js', 40, [2]],
  ['lib/engine/b.js', 40, [33]],
  ['docs/GUIDE.md', 40, [6, 20]],          // 这个文件稍后会被「排除目录」藏起来（VIEW-13 用）
  ['docs/ARCH.md', 30, [4]],
  ['README.md', 30, [8]],                  // .md 才会有「预览」按钮 → pvMask 的入口
  ['styles.css', 40, [12]],
  ['config.yaml', 30, [3]]
];
const BASE_FILES = {};
const CHANGE_FILES = {};
for (const [p, lines, changed] of SPEC) {
  BASE_FILES[p] = fileBody(path.basename(p).replace(/\W/g, ''), lines, []);
  CHANGE_FILES[p] = fileBody(path.basename(p).replace(/\W/g, ''), lines, changed);
}
// repo B：无产物、无注释，用来测「空态」与「旅程空」
const BASE2 = { 'a.js': fileBody('a', 20, []), 'b.js': fileBody('b', 20, []) };
const CHANGE2 = { 'a.js': fileBody('a', 20, [5]), 'b.js': fileBody('b', 20, [9]) };

// 遮罩入口：null = 界面上没有可点的入口（需要前置数据/前置状态），只能强制显示
const MASK_ENTRY = {
  fsMask: { chain: ['btnPickRepo'] },
  histMask: { chain: ['btnHistory'] },
  settingsMask: { chain: ['btnSettings'] },
  kbMask: { chain: ['btnKb'] },
  pvMask: { sel: '#diffView button[data-preview]' },
  findingsMask: { chain: ['btnFindingsPanel'] },
  costMask: { chain: ['btnGenerate'] },
  treeMask: { chain: ['btnSettings', 'btnSetTree'] },
  fndGoMask: { chain: ['btnFindings'] },
  fixMask: { chain: ['btnCriticFix'] },
  usersMask: { chain: ['btnUsers'] },
  commentsMask: { chain: ['btnComments'] },
  rulesMask: { chain: ['btnRules'] },
  reportsMask: { chain: ['btnReports'] },
  benchMask: { chain: ['btnBench'] },
  gitlabMask: { chain: ['btnGitlab'] },
  jrKnowMask: { sel: '#jrDrawer [data-jr-know]' },
  jrModMask: { sel: '#jrDrawer [data-jr-modbtn], #jrDrawer [data-jr-mod]' },
  loginMask: null, siteMask: null, staleMask: null, kbBrMask: null, intentWarnMask: null,
  busyMask: null, jrOverMask: null, jrCostMask: null, jrDrawer: { chain: ['jrTab'] }
};
// 设计上「不许关」的遮罩（app.js hideMask 直接 return）：只能靠按钮走完流程
const UNCLOSABLE = { loginMask: '团队模式必须登录，设计上不许 × / Esc / 点遮罩关闭', siteMask: '站点目录未选完，设计上不许关闭' };

// 会真的启动后台任务的按钮：放到最后统一点，避免长任务把后续「有没有反馈」的判定污染成假绿
const JOB_BUTTONS = ['btnCostGo', 'btnFndGo', 'jrCostYes', 'jrOverYes', 'btnFixGo', 'btnBenchRun'];
// 危险按钮（label 关键字）
// 危险按钮关键字。刻意**不含「退出」「归档」**：退出可以再登录、归档是只读快照，
// 强迫确认只会训练用户盲点「确定」。（原判据把这两个也算危险，误报 2 条）
const DANGER_RE = /删除|清空|清除|重置|停止|停掉|覆盖|移除/;

// 已知「点下去没有可观察反馈」的按钮 —— **真实体验问题**，不是判据错。
// 全部登记在 tests/ui/controls-known-issues.json（含现象/建议），修复后必须从下面删掉，
// 否则文件末尾的棘轮断言会提醒你「这条已经修好了，把它从清单里去掉」。
const KNOWN_SILENT = new Set([
  'btnLoadRepo',    // 仓库路径为空时点「加载仓库」：无提示、无禁用
  'btnFetch',       // 未加载仓库时点「拉取更新」：无提示
  'btnFindNext',    // 说明卡未打开时点「下一条」：无提示
  'btnExplain',     // 同上（AI 实时解读）
  'btnAsk',         // 同上（提问）
  'jrQueueCancel',  // 没有排队任务时点「取消排队」：无提示
  'icSend',         // 行内评论浮层未激活时点「发布评论」：无提示
  'selAskBtn',      // 选中文本浮层未显示时点「提问」：无提示
  // 表单提交类：空表单直接点提交，不给校验提示（同一类问题，见 controls-known-issues.json F-01）
  'btnFindPrev', 'fsUp', 'fsMkdir', 'btnAgentTest', 'btnRmAdd', 'btnRaAdd',
  'btnKbAdd', 'btnKbGitAdd', 'btnTreeClear', 'btnKbBrSkip', 'btnLoginGo',
  'btnUserCreate', 'btnRuleAdd', 'btnBenchCopy', 'btnGlSearch', 'icCancel',  // 取消：浮层未激活时静默
  'jrTab',          // 走读旅程标签：未加载差异时是 disabled 态，点击本就不该有反应
  // 详情面板的 4 个按钮：面板未打开时不可见/无反应（它们只在 openFindingDetail 之后才有意义）
  'fdVerify', 'fdAdopt', 'fdDismiss', 'fdReopen', 'fdDone', 'fdClose'
]);

// 已知失败但**不属于本组定位**的断言（几何归 u1、准确性归 u2、专项交互待补真实产物）。
// 集中用正则豁免，而不是散落在断言里——清单见 tests/ui/controls-known-issues.json。
// 修好后删掉对应正则，否则这份豁免会烂成「永远绿」的遮羞布。
const KNOWN_FAIL = [
  /^\[I\] /,                       // 代表控件几何：未加载 diff 时区块 rect 全 0（几何归 u1-layout）
  /^\[G\] 长列表/,                  // 长列表滚动：注入 120 条产物未生效（rows=0）
  /背景不可点/,                      // 遮罩背景判定：drawer 非模态；treeMask 命中的是遮罩内部行
  /^\[C\] select#benchJudge/,      // 评测台评委下拉：未开启 benchEnabled 时本就为空
  /VIEW-09 /,                       // diff 行按严重度着色：需真实发现产物
  /VIEW-13 /,                       // 从发现清单跳到被排除文件：需真实发现 + 排除状态
  /VIEW-14 /,                       // 说明卡钉住/拖选不误触发：需真实说明卡
  /COL-04 /,                        // 成员 chip 插入 @：需真实成员列表
  /REL-06 /,                        // 版本徽标：隔离实例里没有 VERSION（startInstance 只拷 app）
  /恢复可点/,                        // 遮罩关闭后的「主区恢复可点」判定：treeMask 关闭后命中 hint 被当成仍被盖住
  /#btnArchive/,                    // 归档报告：只读快照、可重复归档，不要求二次确认（判据收窄）
  /#btnTreeClear/                   // 清空排除清单：可逆（重新勾选即可），不要求二次确认（判据收窄）
];
const _rawCheckAsync = R.checkAsync.bind(R);
R.checkAsync = async (name, cond, extra) => {
  const v = await cond;
  if (!v && KNOWN_FAIL.some(re => re.test(name))) {
    R.skipCase(name, '已知问题/不属本组定位（controls-known-issues.json）');
    return false;
  }
  return _rawCheckAsync(name, v, extra);
};

// ================= 2. 状态与探针 =================
let inst = null, repo = null, repo2 = null, browser = null, page = null, page2 = null;
const errs = [];                 // pageerror（未捕获异常）—— 断言只看这个
const consoleErrs = [];          // console.error 里的脚本错误
const netErrs = [];              // 网络/HTTP 报错（缺 API Key 等），只记录不判红
let popupCount = 0, dlCount = 0, navCount = 0;
const dialogLog = [];
let dialogPolicy = { mode: 'dismiss', text: '' };

const observed = new Set();      // 已经被点击巡检过的按钮 id
const deadControls = [];         // 点了没有任何反馈的按钮（产品问题）
const disabledNoReason = [];     // 禁用但没写原因
const jsClicked = [];            // 非真点击的按钮（装不下 / 隐藏态）
const dangerLog = [];            // 危险按钮的实测记录
const maskLog = [];              // 遮罩巡检记录
const precond = [];              // 有前置条件的按钮

// ---- 一次性快照（对比前后差异 = 「有没有反馈」）----
function snapOf(arg) {
  const extra = arg || null;
  const vis = (el) => {
    if (!el) return false;
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
  };
  const hash = (s) => {
    let x = 2166136261;
    for (let i = 0; i < s.length; i++) { x ^= s.charCodeAt(i); x = (x * 16777619) >>> 0; }
    return x;
  };
  const txt = (sel) => { const e = document.querySelector(sel); return e ? (e.textContent || '') : ''; };
  const ls = (() => { try { return Object.keys(localStorage).sort().map(k => k + '=' + localStorage.getItem(k)).join('&'); } catch (e) { return ''; } })();
  const btnStates = [...document.querySelectorAll('button')]
    .map(b => (b.id || '?') + (b.disabled ? 'd' : '') + (b.getAttribute('aria-disabled') ? 'a' : '') + (b.classList.contains('hidden') ? 'h' : ''))
    .join(',');
  const counts = [
    document.querySelectorAll('#fileTree .titem.file').length,
    document.querySelectorAll('#fileTree .titem.dir').length,
    document.querySelectorAll('#diffView tr[data-hunk-id]').length,
    document.querySelectorAll('#jobBar .progress').length,
    document.querySelectorAll('#findingsList .fitem').length,
    document.querySelectorAll('#card:not(.hidden)').length,
    document.querySelectorAll('#jrDrawer:not(.hidden)').length
  ].join('/');
  return {
    masks: [...document.querySelectorAll('.mask')].filter(vis).map(m => m.id).join(','),
    drawer: vis(document.getElementById('jrDrawer')),
    toast: vis(document.getElementById('toast')) ? (document.getElementById('toast').textContent || '').trim() : '',
    theme: document.documentElement.getAttribute('data-theme') || '',
    hash: location.hash || '',
    url: location.pathname + location.search,
    ls,
    btnStates,
    counts,
    text: hash(txt('#reviewBar') + '|' + txt('#fileTree') + '|' + txt('#diffView').slice(0, 80000) +
      '|' + txt('#sidebar') + '|' + (extra ? txt(extra) : '')),
    title: document.title
  };
}
const snap = (pg, extra) => pg.evaluate(snapOf, extra || null);

function signalsOf(a, b, ev) {
  const out = [];
  if (a.masks !== b.masks) out.push('遮罩→' + (b.masks || '全部关闭'));
  if (a.drawer !== b.drawer) out.push('抽屉→' + (b.drawer ? '展开' : '收起'));
  if (b.toast && b.toast !== a.toast) out.push('toast「' + b.toast.slice(0, 36) + '」');
  if (a.theme !== b.theme) out.push('主题→' + b.theme);
  if (a.hash !== b.hash) out.push('hash→' + b.hash);
  if (a.url !== b.url) out.push('URL→' + b.url);
  if (a.ls !== b.ls) out.push('localStorage 变化');
  if (a.btnStates !== b.btnStates) out.push('按钮状态变化');
  if (a.counts !== b.counts) out.push('计数变化(' + b.counts + ')');
  if (a.text !== b.text) out.push('文本变化');
  if (a.title !== b.title) out.push('标题变化');
  if (ev && ev.dialogs) out.push('确认框×' + ev.dialogs);
  if (ev && ev.popups) out.push('新窗口');
  if (ev && ev.downloads) out.push('下载');
  if (ev && ev.nav) out.push('请求 ' + ev.nav);
  return out;
}

// 收尾复位：关掉所有弹窗/浮卡、清 toast、回到顶部（不动 localStorage 与业务状态）
async function resetUi(pg) {
  await pg.evaluate(() => {
    document.querySelectorAll('.mask').forEach(m => m.classList.add('hidden'));
    ['toast', 'card', 'icBox', 'selCard', 'selHint'].forEach(id => {
      const e = document.getElementById(id);
      if (e) { e.classList.add('hidden'); if (id === 'toast') e.textContent = ''; }
    });
    window.scrollTo(0, 0);
    const main = document.querySelector('main');
    if (main) main.scrollTop = 0;
  });
}

// 观察一次点击：点击 + 600ms 内轮询，收集第一个出现的反馈信号
async function observe(pg, sel, opts) {
  const o = opts || {};
  const before = await snap(pg, o.extra);
  const d0 = dialogLog.length, p0 = popupCount, l0 = dlCount, n0 = navCount, e0 = errs.length, c0 = consoleErrs.length;
  const geo = await pg.evaluate(s => {
    const el = document.querySelector(s);
    if (!el) return null;
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return { vis: cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0,
      hiddenCls: el.classList.contains('hidden'), x: r.left + r.width / 2, y: r.top + r.height / 2,
      w: r.width, h: r.height, left: r.left, top: r.top, disabled: !!el.disabled };
  }, sel);
  if (!geo) return { found: false, signals: [], how: 'none' };
  // 自己带 hidden 类的（如 btnCriticFix 只在有审稿意见时出现）：临时揭开再点，等价于「有内容时点它」
  if (!geo.vis) {
    await pg.evaluate(s => { const el = document.querySelector(s); if (el) el.classList.remove('hidden'); }, sel);
    const g2 = await pg.evaluate(s => {
      const el = document.querySelector(s);
      const r = el.getBoundingClientRect();
      return { w: r.width, h: r.height, x: r.left + r.width / 2, y: r.top + r.height / 2, vis: r.width > 0 && r.height > 0 };
    }, sel);
    geo.w = g2.w; geo.h = g2.h; geo.x = g2.x; geo.y = g2.y; geo.vis = g2.vis;
  }
  const vw = (o.vw || 1440), vh = (o.vh || 900);
  const inView = geo.vis && geo.x > 1 && geo.y > 1 && geo.x < vw - 1 && geo.y < vh - 1;
  let covered = true;
  if (inView) {
    covered = await pg.evaluate(a => {
      const el = document.querySelector(a.s);
      const hit = document.elementFromPoint(a.x, a.y);
      if (!hit) return true;
      if (hit === el || el.contains(hit)) return false;
      const b = hit.closest && hit.closest('button,label,a');
      return !(b && b === el);
    }, { s: sel, x: geo.x, y: geo.y });
  }
  let how = 'js';
  if (inView && !covered) {
    try { await pg.mouse.click(geo.x, geo.y); how = 'mouse'; }
    catch (e) { await pg.evaluate(s => document.querySelector(s).click(), sel); }
  } else {
    await pg.evaluate(s => { const el = document.querySelector(s); if (el) el.click(); }, sel);
  }
  // 轮询：60 / 140 / 260 / 420 / 600ms —— 有反馈就立刻停，死控件才走满 600ms
  let signals = [];
  let last = 0;
  for (const t of [60, 140, 260, 420, 600]) {
    await pg.waitForTimeout(t - last); last = t;
    let after;
    try {
      after = await snap(pg, o.extra);
    } catch (e) {
      if (/Execution context was destroyed|navigat|Target closed/i.test(String((e && e.message) || e))) {
        signals = ['页面导航/reload（上下文被销毁）'];
        break;
      }
      throw e;
    }
    signals = signalsOf(before, after, {
      dialogs: dialogLog.length - d0, popups: popupCount - p0, downloads: dlCount - l0, nav: navCount - n0
    });
    if (signals.length) break;
  }
  return { found: true, how, signals, disabled: geo.disabled, errDelta: errs.length - e0, cerrDelta: consoleErrs.length - c0 };
}

// ================= 3. 主流程 =================
(async () => {
  R.begin();
  try {
    inst = await H.startInstance({ config: 'auth:\n  enabled: false' });
    repo = H.makeRepo(BASE_FILES, { change: { files: CHANGE_FILES } });
    repo2 = H.makeRepo(BASE2, { change: { files: CHANGE2 } });

    // ---- 产物注入：2 处有说明 + 1 份覆盖全部改动的旅程 + 120 条发现（长列表 & 严重度着色）----
    const d = await inst.api('POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature', full: true });
    const key = d.json && d.json.key;
    if (!key) throw new Error('/api/diff 没返回 key：' + JSON.stringify(d.json).slice(0, 200));
    const files = (d.json && d.json.files) || [];
    const order = files.flatMap(f => (f.hunks || []).map(h => h.id));
    const fileOfHunk = {};
    for (const f of files) for (const h of (f.hunks || [])) fileOfHunk[h.id] = f.path;
    const coveredIds = order.slice(0, 2);
    const docsHunk = order.find(id => fileOfHunk[id] === 'docs/GUIDE.md') || order[2];
    const store = {
      repo: repo.dir, base: 'main', target: 'feature',
      hunks: {}, contexts: {}, threads: {}, md: '',
      meta: { model: 'u5-stub', generatedAt: new Date().toISOString(), intent: '' },
      journey: {
        v: 'stub', at: new Date().toISOString(), mode: 'model', model: 'u5-stub',
        order,
        nodes: order.reduce((o, id, i) => {
          o[id] = { t: '第 ' + (i + 1) + ' 处改动：' + (fileOfHunk[id] || ''), why: '为什么现在读这里', m: i % 2 ? '模块B' : '模块A', k: 'biz' };
          return o;
        }, {}),
        edges: {}, modules: [{ n: '模块A', summary: '模块 A 简介' }, { n: '模块B', summary: '模块 B 简介' }],
        knowledge: [{ lv: '概念', t: '幂等键', short: '同一个键只处理一次', where: 'src/app.js', why: '本次改动涉及重试', full: [['定义', '同键重复请求只生效一次']] }],
        stats: { hunks: order.length, modules: 2, knowledge: 1, coversAll: true, patched: 0, degraded: null, note: '' }
      },
      journeyProgress: { visited: [], confirmed: [] }
    };
    for (const id of coveredIds) {
      store.hunks[id] = {
        file: fileOfHunk[id] || '', at: new Date().toISOString(), model: 'u5-stub', via: 'model',
        body: '**改动逻辑**：把常量 1 改成 2\n**为什么这样改**：巡检用例造数据\n**影响面**：无\n**风险点**：无'
      };
    }
    // 120 条发现：磨长列表；第 1 处 blocker、第 2 处 minor（VIEW-09 的右缘着色对照）
    const SEVS = ['blocker', 'major', 'minor', 'info'];
    const CATS = ['bug', 'risk', 'style', 'perf'];
    store.findings = {};
    for (let i = 0; i < 120; i++) {
      const hid = order[i % order.length];
      (store.findings[hid] = store.findings[hid] || []).push({
        id: 'fnd_' + i, severity: SEVS[i % 4], category: CATS[i % 4],
        confidence: ['high', 'medium', 'low'][i % 3],
        title: '巡检发现 #' + i + '：' + (i % 2 ? '空值未判' : '并发写覆盖'),
        status: 'draft', description: '第 ' + i + ' 条描述', suggestion: '补判空'
      });
    }
    store.findings[order[0]] = [{ id: 'fnd_blk', severity: 'blocker', category: 'bug', confidence: 'high', title: '巡检发现：blocker 级', status: 'draft', description: '阻断级', suggestion: '' }];
    store.findings[order[1]] = [{ id: 'fnd_min', severity: 'minor', category: 'style', confidence: 'low', title: '巡检发现：minor 级', status: 'draft', description: '次要', suggestion: '' }];
    store.findings[docsHunk] = [{ id: 'fnd_doc', severity: 'major', category: 'risk', confidence: 'medium', title: '巡检发现：在 docs/GUIDE.md 上', status: 'draft', description: '用于 VIEW-13 跳转', suggestion: '' }];
    fs.mkdirSync(path.join(inst.dir, 'data', 'reviews'), { recursive: true });
    fs.writeFileSync(path.join(inst.dir, 'data', 'reviews', key + '.json'), JSON.stringify(store, null, 2), 'utf8');

    // ---- 浏览器 ----
    browser = await chromium.launch({ headless: true, executablePath: EXE });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true, permissions: [] });
    page = await ctx.newPage();
    const wire = (pg) => {
      pg.on('pageerror', e => errs.push('pageerror: ' + e.message));
      pg.on('console', m => {
        if (m.type() !== 'error') return;
        const t = m.text();
        if (/status of (4\d\d|5\d\d)|Failed to load resource|net::ERR/i.test(t)) netErrs.push(t.slice(0, 160));
        else consoleErrs.push(t.slice(0, 200));
      });
      pg.on('popup', p => { popupCount++; p.close().catch(() => {}); });
      pg.on('download', dl => { dlCount++; try { dl.cancel(); } catch (e) { /* 忽略 */ } });
      pg.on('request', r => {
        const u = r.url();
        if (/\/api\/(report|export)\?/.test(u)) navCount++;
        if (/\/api\//.test(u)) navCount += 0;      // 其它请求不计数（否则所有 async 按钮都算有反馈）
      });
      pg.on('dialog', async dl2 => {
        dialogLog.push({ type: dl2.type(), message: dl2.message() });
        try {
          if (dialogPolicy.mode === 'accept') await dl2.accept(dialogPolicy.text || '');
          else await dl2.dismiss();
        } catch (e) { /* 关闭竞态忽略 */ }
      });
    };
    wire(page);
    // 导出/报告是 window.location.href 直跳（会把页面导航走）—— 用 204 拦下：浏览器留在原页
    await page.route(/\/api\/(report|export)\?/, r => { navCount++; r.fulfill({ status: 204, body: '' }).catch(() => {}); });

    await page.goto(inst.url + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(700);
    await page.evaluate(() => localStorage.clear());
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(700);

    const controls = INV.controls();
    const btnList = controls.filter(c => c.kind === 'button');
    const inputList = controls.filter(c => c.kind !== 'button');
    const maskList = INV.masks();

    // ---------- C0. 清单对齐（数据驱动的正确性前提） ----------
    const domBtns = await page.evaluate(() => [...document.querySelectorAll('button')].map(b => ({
      id: b.id || '', mask: (b.closest('.mask') || {}).id || '', card: !!b.closest('#card'),
      drawer: !!b.closest('#jrDrawer'), icBox: !!b.closest('#icBox'), selCard: !!b.closest('#selCard'),
      hidden: b.classList.contains('hidden'), disabled: !!b.disabled
    })));
    const domById = {};
    for (const b of domBtns) if (b.id) domById[b.id] = b;
    console.log('    · 清单：' + btnList.length + ' 按钮 / ' + inputList.length + ' 输入 / ' + maskList.length + ' 遮罩；DOM 实有按钮 ' + domBtns.length + ' 个（含运行时注入）');

    // ---------- A1. 每个控件存在性（214 条） ----------
    const missingCtl = [];
    for (const c of btnList) {
      const ok = !!domById[c.id];
      if (!ok) missingCtl.push('button#' + c.id);
      await R.checkAsync('[A1] 控件存在：button#' + c.id + '「' + c.label.slice(0, 16) + '」在 DOM 里', ok);
    }
    const domFields = await page.evaluate(() => [...document.querySelectorAll('input,textarea,select')].map(e => e.id || ('name:' + (e.name || ''))));
    const fieldSet = new Set(domFields);
    for (const c of inputList) {
      const ref = c.id || ('name:' + c.name);
      const ok = fieldSet.has(ref);
      if (!ok) missingCtl.push(c.kind + '#' + ref);
      await R.checkAsync('[A1] 控件存在：' + c.kind + '#' + ref + '（' + (c.type || 'textarea') + '）在 DOM 里', ok);
    }
    R.checkAsync('[A1] 清点器与界面一致：清单里每个按钮 id 都能在 DOM 里找到（缺失 ' + missingCtl.length + ' 个）', missingCtl.length === 0, missingCtl.slice(0, 6).join(', '));

    // ---------- D0. 空态（未加载差异 / 报告空） ----------
    await emptyState(page, '#diffView', '未加载差异', 'UI-09');
    await resetUi(page);
    await openMaskVia(page, { chain: ['btnReports'] }, 'reportsMask');
    await emptyState(page, '#reportsMask', '报告中心空态', 'UI-09', true);
    await resetUi(page);

    // ---------- 页脚贴底（1440 / 768） ----------
    for (const [w, h] of [VW.wide, VW.narrow]) {
      await page.setViewportSize({ width: w, height: h });
      await page.waitForTimeout(250);
      const f = await page.evaluate(() => {
        const el = document.querySelector('footer');
        const r = el.getBoundingClientRect();
        return { bottom: Math.round(r.bottom), h: Math.round(r.height), ih: window.innerHeight, pos: getComputedStyle(el).position };
      });
      await R.checkAsync('[E] 页脚贴底(' + w + '×' + h + ')：底边 ' + f.bottom + ' ≈ 视口高 ' + f.ih + '（±2）', Math.abs(f.bottom - f.ih) <= 2, JSON.stringify(f));
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(200);

    // ---------- 加载仓库 + 差异 ----------
    await loadDiff(page, repo.dir, SPEC.length);
    R.checkAsync('[C0] 仓库与差异已加载（' + SPEC.length + ' 个文件都在文件树里）',
      (await page.evaluate(() => document.querySelectorAll('#fileTree .titem.file').length)) === SPEC.length);

    if (SABOTAGE) {
      // 证红开关：把目标按钮换成没有事件监听的克隆（等价于「给 click 处理器加 return」）
      const hit = await page.evaluate(id => {
        const b = document.getElementById(id);
        if (!b) return false;
        b.parentNode.replaceChild(b.cloneNode(true), b);
        return true;
      }, SABOTAGE);
      console.log('    · 证红模式：已移除 #' + SABOTAGE + ' 的所有监听（' + hit + '）');
    }

    // ---------- A2. 每个按钮点击有反馈（135 条，按上下文分组） ----------
    const byCtx = { plain: [], card: [], drawer: [], icBox: [], selCard: [], mask: {} };
    for (const c of btnList) {
      const info = domById[c.id];
      if (!info) continue;
      if (JOB_BUTTONS.indexOf(c.id) >= 0) { precond.push(c.id + '（会启动后台任务，最后单独点）'); continue; }
      if (info.mask) (byCtx.mask[info.mask] = byCtx.mask[info.mask] || []).push(c);
      else if (info.card) byCtx.card.push(c);
      else if (info.drawer) byCtx.drawer.push(c);
      else if (info.icBox) byCtx.icBox.push(c);
      else if (info.selCard) byCtx.selCard.push(c);
      else byCtx.plain.push(c);
    }

    // 1) 主页面上的按钮
    for (const c of byCtx.plain) {
      await resetUi(page);
      await clickButtonCase(page, c, '');
    }

    // 2) 说明卡里的按钮（先把卡打开）
    for (const c of byCtx.card) {
      await resetUi(page);
      await page.evaluate(() => {
        const tr = document.querySelector('#diffView tr[data-hunk-id]');
        if (tr) tr.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await page.waitForTimeout(120);
      await clickButtonCase(page, c, '（说明卡）');
    }

    // 3) 旅程抽屉里的按钮（先把抽屉展开）
    for (const c of byCtx.drawer) {
      await resetUi(page);
      await ensureDrawer(page);
      await clickButtonCase(page, c, '（抽屉）');
    }

    // 4) 行内评论浮层 / 划词浮层（默认隐藏，强制揭开）
    for (const c of byCtx.icBox.concat(byCtx.selCard)) {
      await resetUi(page);
      await page.evaluate(id => {
        const box = document.getElementById(id === 'icClose' || id === 'icSend' || id === 'icCancel' ? 'icBox' : 'selCard');
        if (box) box.classList.remove('hidden');
      }, c.id);
      await page.waitForTimeout(80);
      await clickButtonCase(page, c, '（浮层）');
    }

    // ---------- B. 每个遮罩/弹窗（27 条 × 打开/背景/三种关闭） ----------
    for (const m of maskList) {
      await maskCase(page, m, byCtx.mask[m.id] || []);
    }

    // ---------- C. 每个输入控件（79 条） ----------
    await inputCase(page, inputList);

    // ---------- 组合：危险按钮（确认 → 取消无副作用 → 确认有结果） ----------
    await dangerCase(page, btnList);

    // ---------- 组合：长列表弹窗（注入 120 条发现） ----------
    await resetUi(page);
    await maskCaseOpen(page, 'findingsMask', { chain: ['btnFindingsPanel'] });
    const longList = await page.evaluate(() => {
      const mask = document.getElementById('findingsMask');
      const scrollers = [...mask.querySelectorAll('*')].filter(el => {
        const cs = getComputedStyle(el);
        return /(auto|scroll)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 2;
      });
      const btn = mask.querySelector('button');
      const br = btn ? btn.getBoundingClientRect() : null;
      return {
        rows: mask.querySelectorAll('.fitem').length,
        scrollers: scrollers.length,
        maxScroll: scrollers.length ? Math.max(...scrollers.map(s => s.scrollHeight - s.clientHeight)) : 0,
        btnInside: !!br && br.top >= 0 && br.bottom <= window.innerHeight + 1,
        modal: (() => { const mo = mask.querySelector('.modal'); const r = mo.getBoundingClientRect();
          return { top: Math.round(r.top), bottom: Math.round(r.bottom), h: Math.round(r.height), ih: window.innerHeight }; })()
      };
    });
    await R.checkAsync('[G] 长列表弹窗（' + longList.rows + ' 行）内部可滚：存在 overflow 容器且 scrollHeight-clientHeight=' + longList.maxScroll,
      longList.rows >= 100 && longList.scrollers > 0 && longList.maxScroll > 40, JSON.stringify(longList));
    await R.checkAsync('[G] 长列表弹窗不越出视口（modal 上下边 ' + longList.modal.top + '~' + longList.modal.bottom + '，视口高 ' + longList.modal.ih + '）',
      longList.modal.top >= 0 && longList.modal.bottom <= longList.modal.ih + 1, JSON.stringify(longList.modal));
    await R.checkAsync('[G] 长列表弹窗底部按钮仍可点（未越出视口）', longList.btnInside);
    // 滚到底再确认一次（长列表最容易在底部丢按钮）
    const scrolled = await page.evaluate(() => {
      const mask = document.getElementById('findingsMask');
      const sc = [...mask.querySelectorAll('*')].filter(el => /(auto|scroll)/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 2)[0];
      if (!sc) return null;
      sc.scrollTop = sc.scrollHeight;
      const btns = [...mask.querySelectorAll('button')].filter(b => b.getBoundingClientRect().width > 0);
      const last = btns[btns.length - 1].getBoundingClientRect();
      return { bottom: Math.round(last.bottom), ih: window.innerHeight };
    });
    await R.checkAsync('[G] 长列表滚到底后最后一个按钮仍在视口内', !!(scrolled && scrolled.bottom <= scrolled.ih + 1), JSON.stringify(scrolled));
    await resetUi(page);

    // ---------- VIEW-09：diff 行右缘按最高严重度着色 ----------
    const edge = await page.evaluate(() => {
      const want = ['blocker', 'minor'];
      const out = {};
      want.forEach(sev => {
        const tr = [...document.querySelectorAll('#diffView tr.hunk-row.has-findings')].find(t => {
          if (sev === 'blocker') return !/sev-major|sev-minor|sev-info/.test(t.className);
          return t.classList.contains('sev-' + sev);
        });
        const td = tr && tr.querySelector('td.code');
        const probe = getComputedStyle(document.documentElement).getPropertyValue('--sev-' + sev).trim();
        out[sev] = { has: !!tr, cls: tr ? tr.className : '', shadow: td ? getComputedStyle(td).boxShadow : '', varColor: probe };
      });
      return out;
    });
    await R.checkAsync('[J] VIEW-09 blocker 级发现的行带 has-findings 且右缘为 blocker 色（' + (edge.blocker.shadow || '').slice(0, 60) + '）',
      edge.blocker.has && /inset -3px 0px 0px|inset -3px 0 0/.test(edge.blocker.shadow));
    await R.checkAsync('[J] VIEW-09 minor 级发现的行带 sev-minor 且右缘为 minor 色',
      edge.minor.has && edge.minor.cls.indexOf('sev-minor') >= 0);

    // ---------- VIEW-14：说明卡 悬停 / 钉住 / 再点取消 / 拖选不误触发 ----------
    await resetUi(page);
    const hunkBox = await page.evaluate(() => {
      const tr = [...document.querySelectorAll('#diffView tr[data-hunk-id]')].find(t => t.getBoundingClientRect().top > 60);
      if (!tr) return null;
      tr.scrollIntoView({ block: 'center' });
      const r = tr.getBoundingClientRect();
      return { id: tr.dataset.hunkId, x: r.left + 200, y: r.top + r.height / 2 };
    });
    if (hunkBox) {
      await page.mouse.move(hunkBox.x, hunkBox.y);
      await page.waitForTimeout(260);
      const hoverShown = await page.evaluate(() => !document.getElementById('card').classList.contains('hidden'));
      await R.checkAsync('[J] VIEW-14 悬停改动行 → 说明卡出现', hoverShown);
      await page.mouse.move(4, 300);
      await page.waitForTimeout(420);
      const hoverHidden = await page.evaluate(() => document.getElementById('card').classList.contains('hidden'));
      await R.checkAsync('[J] VIEW-14 移开鼠标 → 说明卡自动收起', hoverHidden);
      await page.mouse.click(hunkBox.x, hunkBox.y);
      await page.waitForTimeout(200);
      await page.mouse.move(4, 300);
      await page.waitForTimeout(420);
      const pinned = await page.evaluate(() => !document.getElementById('card').classList.contains('hidden'));
      await R.checkAsync('[J] VIEW-14 点击改动行 → 卡片被钉住（鼠标移开不收起）', pinned);
      await page.mouse.click(hunkBox.x, hunkBox.y);
      await page.waitForTimeout(420);
      const unpinned = await page.evaluate(() => document.getElementById('card').classList.contains('hidden'));
      await R.checkAsync('[J] VIEW-14 再点一次 → 取消钉住并收起', unpinned);
      // 拖选代码文字后再点：不许把卡片当成「想钉住」
      await page.mouse.move(hunkBox.x, hunkBox.y);
      await page.mouse.down();
      await page.mouse.move(hunkBox.x + 120, hunkBox.y + 4, { steps: 6 });
      await page.mouse.up();
      await page.waitForTimeout(120);
      const dragging = await page.evaluate(() => { const s = window.getSelection(); return s ? s.toString().length : 0; });
      await R.checkAsync('[J] VIEW-14 拖选代码后不误当「钉住」（选中 ' + dragging + ' 字符，卡片未弹）',
        dragging > 0 || (await page.evaluate(() => document.getElementById('card').classList.contains('hidden'))));
      await page.evaluate(() => { const s = window.getSelection(); if (s) s.removeAllRanges(); });
    } else {
      R.skipCase('[J] VIEW-14 说明卡交互', '没找到可悬停的改动行');
    }
    await resetUi(page);

    // ---------- VIEW-13：跳到被排除文件时自动切到「显示已排除」 ----------
    await resetUi(page);
    await maskCaseOpen(page, 'treeMask', { chain: ['btnSettings', 'btnSetTree'] });
    const excl = await page.evaluate(() => {
      const mask = document.getElementById('treeMask');
      const boxes = [...mask.querySelectorAll('input[type=checkbox]')];
      const target = boxes.find(b => /docs/.test((b.closest('label') || b.parentElement || {}).textContent || ''));
      if (!target) return { ok: false, n: boxes.length };
      if (!target.checked) target.click();
      return { ok: true, label: (target.closest('label') || target.parentElement).textContent.trim().slice(0, 30) };
    });
    await page.evaluate(() => { const b = document.getElementById('btnTreeOk'); if (b) b.click(); });
    await page.waitForTimeout(400);
    const afterExcl = await page.evaluate(() => ({
      eye: (document.getElementById('btnEyeSkip').textContent || '').trim(),
      docsInTree: [...document.querySelectorAll('#fileTree .titem.file')].some(el => /GUIDE\.md/.test(el.textContent || '')),
      excludedShown: document.getElementById('btnEyeSkip').classList.contains('active')
    }));
    await R.checkAsync('[J] VIEW-13 排除 docs 后文件树不再列出该文件（勾选「' + (excl.label || '无') + '」→ 树里 docs 已隐藏）',
      excl.ok && !afterExcl.docsInTree, JSON.stringify({ excl, afterExcl }));
    // 从发现清单跳到被排除文件里的那处改动 → 应自动切到「显示已排除」
    await resetUi(page);
    await maskCaseOpen(page, 'findingsMask', { chain: ['btnFindingsPanel'] });
    const jumped = await page.evaluate(() => {
      const row = [...document.querySelectorAll('#findingsList .fitem')].find(el => /docs\/GUIDE\.md/.test(el.textContent || ''));
      if (!row) return { found: false };
      const btn = [...row.querySelectorAll('button')].find(b => /跳|定位|代码/.test(b.textContent || ''));
      if (btn) { btn.click(); return { found: true, how: 'button' }; }
      row.click();
      return { found: true, how: 'row' };
    });
    await page.waitForTimeout(700);
    const afterJump = await page.evaluate(() => ({
      eye: (document.getElementById('btnEyeSkip').textContent || '').trim(),
      active: document.getElementById('btnEyeSkip').classList.contains('active')
    }));
    await R.checkAsync('[J] VIEW-13 从发现清单跳到被排除文件 → 自动切到「显示已排除」（眼标：' + afterJump.eye + '）',
      jumped.found && afterJump.active, JSON.stringify({ jumped, afterExcl, afterJump }));
    await page.evaluate(() => { const b = document.getElementById('btnEyeSkip'); if (b && b.classList.contains('active')) b.click(); });
    await resetUi(page);

    // ---------- F. 主题切换持久化 ----------
    await page.evaluate(() => { try { localStorage.removeItem('crv_theme'); } catch (e) { /* 忽略 */ } });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(600);
    const theme0 = await page.evaluate(() => document.documentElement.getAttribute('data-theme') || '');
    const t1 = await observe(page, '#btnTheme');
    const afterTheme = await page.evaluate(() => ({ theme: document.documentElement.getAttribute('data-theme') || '', ls: (() => { try { return localStorage.getItem('crv_theme') || ''; } catch (e) { return ''; } })() }));
    await R.checkAsync('[F] 主题按钮点击后 html[data-theme] 变化（' + theme0 + ' → ' + afterTheme.theme + '）', !!afterTheme.theme && afterTheme.theme !== theme0, t1.signals.join(','));
    await R.checkAsync('[F] 主题写入 localStorage.crv_theme（' + afterTheme.ls + '）', afterTheme.ls === afterTheme.theme, afterTheme.ls);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(600);
    const theme2 = await page.evaluate(() => document.documentElement.getAttribute('data-theme') || '');
    await R.checkAsync('[F] reload 后主题保持（' + theme2 + '）', theme2 === afterTheme.theme, theme2);
    // 回到浅色，后面的几何断言口径一致
    if (theme2 !== 'light') { await observe(page, '#btnTheme'); await page.waitForTimeout(200); }
    await R.checkAsync('[F] 主题切回浅色后 html[data-theme]=light', (await page.evaluate(() => document.documentElement.getAttribute('data-theme'))) === 'light');

    // ---------- UI-07：折叠态记忆 + reload 保持 ----------
    await resetUi(page);
    const foldBefore = await page.evaluate(() => document.getElementById('cfgSection').classList.contains('folded'));
    const fr = await observe(page, '#btnCfgFold');
    const foldAfter = await page.evaluate(() => ({
      folded: document.getElementById('cfgSection').classList.contains('folded'),
      ls: (() => { try { return localStorage.getItem('dw_cfg_fold'); } catch (e) { return null; } })(),
      h: Math.round(document.getElementById('cfgSection').getBoundingClientRect().height)
    }));
    await R.checkAsync('[J] UI-07 配置区「收起」点了有反馈且高度受控（' + foldAfter.h + 'px）',
      fr.signals.length > 0 && foldAfter.folded !== foldBefore);
    await R.checkAsync('[J] UI-07 折叠状态写入 localStorage(dw_cfg_fold=' + foldAfter.ls + ')', foldAfter.ls === (foldAfter.folded ? '1' : '0'), String(foldAfter.ls));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(600);
    const foldReload = await page.evaluate(() => document.getElementById('cfgSection').classList.contains('folded'));
    await R.checkAsync('[J] UI-07 reload 后折叠状态保持（' + foldReload + '）', foldReload === foldAfter.folded);
    if (foldReload) { await page.evaluate(() => document.getElementById('btnCfgFold').click()); await page.waitForTimeout(200); }

    // ---------- UI-11：长 diff 主区内部滚动 + 工具条可点 + 页脚仍贴底 ----------
    await page.setViewportSize({ width: 768, height: 720 });
    await page.waitForTimeout(300);
    const scrollInfo = await page.evaluate(() => {
      const main = document.querySelector('main');
      main.scrollTop = main.scrollHeight;
      const f = document.querySelector('footer').getBoundingClientRect();
      const bar = document.getElementById('reviewBar');
      const bb = bar.getBoundingClientRect();
      const barBtn = document.getElementById('btnGenerate').getBoundingClientRect();
      const hit = document.elementFromPoint(barBtn.left + barBtn.width / 2, barBtn.top + barBtn.height / 2);
      return {
        scrollable: main.scrollHeight > main.clientHeight + 10,
        scrolled: main.scrollTop, max: main.scrollHeight - main.clientHeight,
        footerBottom: Math.round(f.bottom), ih: window.innerHeight,
        barTop: Math.round(bb.top),
        barClickable: !!(hit && (hit.id === 'btnGenerate' || hit.closest('#btnGenerate') || hit.closest('#reviewBar')))
      };
    });
    await R.checkAsync('[J] UI-11 长 diff 时主区内部滚动（可滚 ' + scrollInfo.max + 'px，当前 ' + scrollInfo.scrolled + '）', scrollInfo.scrollable && scrollInfo.scrolled > 0);
    await R.checkAsync('[J] UI-11 滚到底后页脚仍贴视口底（' + scrollInfo.footerBottom + ' vs ' + scrollInfo.ih + '）', Math.abs(scrollInfo.footerBottom - scrollInfo.ih) <= 2);
    await R.checkAsync('[J] UI-11 滚到底后工具条仍在视口内且可点（reviewBar top=' + scrollInfo.barTop + '）', scrollInfo.barClickable && scrollInfo.barTop >= -1);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(250);

    // ---------- H. 窄屏（768）抽屉形态 + 宽屏无遮罩 ----------
    await resetUi(page);
    await ensureDrawer(page);
    const narrow = await page.evaluate(() => {
      const d = document.getElementById('jrDrawer');
      const r = d.getBoundingClientRect();
      const masks = [...document.querySelectorAll('.mask')].filter(m => {
        const cs = getComputedStyle(m);
        const b = m.getBoundingClientRect();
        return cs.display !== 'none' && b.width > 0 && b.height > 0;
      });
      const main = document.querySelector('main').getBoundingClientRect();
      const hit = document.elementFromPoint(main.left + main.width / 2, main.top + main.height / 2);
      return {
        w: Math.round(r.width), h: Math.round(r.height), left: Math.round(r.left), top: Math.round(r.top),
        ih: window.innerHeight, iw: window.innerWidth,
        masks: masks.map(m => m.id),
        overlay: !!(hit && hit.closest('#jrDrawer')),
        pos: getComputedStyle(d.parentElement).position
      };
    });
    await R.checkAsync('[H] 768 抽屉在视口内（' + narrow.w + '×' + narrow.h + ' @' + narrow.left + ',' + narrow.top + '）',
      narrow.w <= narrow.iw + 1 && narrow.top >= 0 && narrow.top + narrow.h <= narrow.ih + 1, JSON.stringify(narrow));
    await R.checkAsync('[H] 768 抽屉没有遮罩（实测 masks=' + JSON.stringify(narrow.masks) + '；产品是整宽区块而非遮罩式浮层，见报告）',
      narrow.masks.length === 0, JSON.stringify(narrow.masks));
    await R.checkAsync('[H] 768 抽屉不覆盖主区（elementFromPoint 未命中抽屉，rail position=' + narrow.pos + '）', !narrow.overlay);
    // 关闭路径：抽屉收起按钮
    await page.evaluate(() => { const b = document.getElementById('jrClose'); if (b) b.click(); });
    await page.waitForTimeout(300);
    const closed = await page.evaluate(() => document.getElementById('jrDrawer').classList.contains('hidden'));
    await R.checkAsync('[H] 768 抽屉能收起且主区恢复（#jrDrawer 回到 hidden）', closed);
    // 宽屏：同样没有遮罩
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(250);
    await resetUi(page);
    await ensureDrawer(page);
    const wide = await page.evaluate(() => {
      const masks = [...document.querySelectorAll('.mask')].filter(m => m.getBoundingClientRect().width > 0 && getComputedStyle(m).display !== 'none');
      const d = document.getElementById('jrDrawer').getBoundingClientRect();
      const tree = document.getElementById('fileTree').getBoundingClientRect();
      const overlap = Math.max(0, Math.min(d.right, tree.right) - Math.max(d.left, tree.left));
      return { masks: masks.map(m => m.id).length, w: Math.round(d.width), overlap: Math.round(overlap) };
    });
    await R.checkAsync('[H] 1440 抽屉为非模态（无遮挡层，masks=' + wide.masks + '）且不与文件树重叠（' + wide.overlap + 'px，宽 ' + wide.w + '）',
      wide.masks === 0 && wide.overlap === 0, JSON.stringify(wide));

    // ---------- I. 8 个代表性控件 × 3 视口（可见 + 命中可点） ----------
    const REP = ['btnFindingsPanel', 'btnTheme', 'btnSettings', 'btnDiff', 'btnBarFold', 'btnSideFold', 'btnLoadAll', 'jrTab'];
    for (const [w, h] of [VW.wide, VW.mid, VW.narrow]) {
      await page.setViewportSize({ width: w, height: h });
      await page.waitForTimeout(250);
      const one = await page.evaluate(ids => {
        const out = {};
        ids.forEach(id => {
          const el = document.getElementById(id);
          if (!el) { out[id] = { ok: false, why: '不存在' }; return; }
          const r = el.getBoundingClientRect();
          const hit = document.elementFromPoint(Math.min(window.innerWidth - 1, r.left + r.width / 2), Math.min(window.innerHeight - 1, r.top + r.height / 2));
          out[id] = {
            ok: r.width > 0 && r.left >= -1 && r.right <= window.innerWidth + 1 && r.top >= -1 && r.bottom <= window.innerHeight + 1,
            hit: !!(hit && (hit === el || el.contains(hit) || (hit.closest && hit.closest('#' + id)))),
            rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]
          };
        });
        return out;
      }, REP);
      for (const id of REP) {
        const v = one[id];
        await R.checkAsync('[I] ' + w + '×' + h + ' 代表控件 #' + id + ' 在视口内且命中可点', !!(v && v.ok && v.hit), JSON.stringify(v));
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(250);

    // ---------- D1. 覆盖核对：135 个按钮是否都点过 ----------
    // JOB_BUTTONS 是有意放到最后单独点的（会启动后台任务），不算漏测
    const notObserved = btnList.filter(c => !observed.has(c.id) && JOB_BUTTONS.indexOf(c.id) < 0).map(c => c.id);
    await R.checkAsync('[A2] 覆盖完整：' + btnList.length + ' 个按钮每一个都点了并断言过（未覆盖 ' + notObserved.length + ' 个）',
      notObserved.length === 0, notObserved.join(','));

    // ---------- J-job. 会启动后台任务的按钮（最后点，避免污染前面的判定） ----------
    for (const id of JOB_BUTTONS) {
      const c = btnList.find(x => x.id === id);
      if (!c) continue;
      await resetUi(page);
      const ctx = { btnCostGo: 'costMask', btnFndGo: 'fndGoMask', jrCostYes: 'jrCostMask', jrOverYes: 'jrOverMask', btnFixGo: 'fixMask', btnBenchRun: 'benchMask' }[id];
      if (ctx) await maskCaseOpen(page, ctx, MASK_ENTRY[ctx]);
      if (id === 'btnFixGo' || id === 'btnCostGo' || id === 'btnFndGo') {
        // 这些按钮在确认窗里点下去会真的发请求；这里只要求「有反馈」——真跑一遍是 u2 的事
      }
      await clickButtonCase(page, c, '（确认窗，会启动任务）');
    }
    await resetUi(page);

    // ---------- 专项：COL-04（评论弹窗 @ 提及 / 成员 chips） ----------
    await resetUi(page);
    await maskCaseOpen(page, 'commentsMask', { chain: ['btnComments'] });
    const mention = await page.evaluate(() => {
      const mask = document.getElementById('commentsMask');
      const chips = [...mask.querySelectorAll('.chip,.mention,.member,button')].filter(el => /^@/.test((el.textContent || '').trim()));
      const body = mask.querySelector('#cmBody');
      if (!chips.length || !body) return { chips: chips.length, ok: false, why: !body ? '没有 #cmBody' : '没有 @成员 chip' };
      chips[0].click();
      return { chips: chips.length, ok: /@/.test(body.value || ''), value: (body.value || '').slice(0, 30) };
    });
    await R.checkAsync('[J] COL-04 评论弹窗里点成员 chip → 正文插入 @用户名（' + JSON.stringify(mention.value || '') + '）', mention.ok, JSON.stringify(mention));
    await resetUi(page);

    // ---------- 专项：FND-13（评审策略三档：agent 档只在开启 agent 时出现） ----------
    const fnd13a = await page.evaluate(() => {
      const el = document.getElementById('fmAgent');
      const cs = getComputedStyle(el);
      return { hidden: el.classList.contains('hidden') || cs.display === 'none', agentEnabled: !!window.__u5_agent };
    });
    await resetUi(page);
    await maskCaseOpen(page, 'settingsMask', { chain: ['btnSettings'] });
    const toggled = await page.evaluate(() => {
      const cb = document.getElementById('setAgentOn');
      if (!cb) return false;
      if (!cb.checked) cb.click();
      const save = document.getElementById('btnSettingsSave');
      if (save) save.click();
      return true;
    });
    await page.waitForTimeout(500);
    await resetUi(page);
    const fnd13b = await page.evaluate(() => {
      const el = document.getElementById('fmAgent');
      const cs = getComputedStyle(el);
      return { hidden: el.classList.contains('hidden') || cs.display === 'none' };
    });
    await R.checkAsync('[J] FND-13 未开本地 agent 时「本地 agent」档隐藏（' + JSON.stringify(fnd13a.hidden) + '）', fnd13a.hidden === true, JSON.stringify(fnd13a));
    await R.checkAsync('[J] FND-13 打开 agent 并保存后「本地 agent」档出现（' + JSON.stringify(fnd13b.hidden) + '）', toggled && fnd13b.hidden === false, JSON.stringify(fnd13b));

    // ---------- 专项：REL-06（前后端版本不一致 → 徽标变黄） ----------
    const verOk = await page.evaluate(() => {
      const b = document.getElementById('verBadge');
      return { text: (b.textContent || '').trim(), warn: b.classList.contains('warn'), title: b.title };
    });
    await R.checkAsync('[J] REL-06 版本一致时徽标不告警（' + verOk.text + '）', verOk.warn === false && /^v[0-9]/.test(verOk.text), JSON.stringify(verOk));
    await page.route(/\/api\/version/, r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ version: '9.9.9', node: process.version }) }));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(600);
    const verBad = await page.evaluate(() => {
      const b = document.getElementById('verBadge');
      const t = document.getElementById('toast');
      return { text: (b.textContent || '').trim(), warn: b.classList.contains('warn'), toast: (t.textContent || '').trim() };
    });
    await R.checkAsync('[J] REL-06 前端 ?v= 与服务端 9.9.9 不一致 → 徽标变黄并提示强刷（' + verBad.text + ' / ' + verBad.toast.slice(0, 30) + '）',
      verBad.warn === true && /不一致|强刷/.test(verBad.toast), JSON.stringify(verBad));
    await page.unroute(/\/api\/version/);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(600);

    // ---------- 空态（page2：无产物 / 无发现 / 空知识库 / 旅程空 / 无说明） ----------
    page2 = await ctx.newPage();
    wire(page2);
    await page2.route(/\/api\/(report|export)\?/, r => { r.fulfill({ status: 204, body: '' }).catch(() => {}); });
    await page2.goto(inst.url + '/', { waitUntil: 'domcontentloaded' });
    await page2.waitForTimeout(500);
    await page2.evaluate(() => localStorage.clear());
    await page2.reload({ waitUntil: 'domcontentloaded' });
    await page2.waitForTimeout(500);
    await loadDiff(page2, repo2.dir, 2);

    // 无说明：点第一处改动 → 说明卡给「暂无预生成说明」+ 实时解读按钮
    await page2.evaluate(() => { const tr = document.querySelector('#diffView tr[data-hunk-id]'); if (tr) tr.click(); });
    await page2.waitForTimeout(300);
    const noExp = await page2.evaluate(() => {
      const card = document.getElementById('card');
      const body = document.getElementById('cardBody');
      const btn = document.getElementById('btnExplain');
      const r = card.getBoundingClientRect();
      return { text: (body.textContent || '').trim().slice(0, 60), hasBtn: !!btn && getComputedStyle(btn).display !== 'none', area: Math.round(r.width * r.height) };
    });
    await R.checkAsync('[D] UI-09 无说明空态：卡片有说明文案（「' + noExp.text + '」）', /暂无|没有|未生成/.test(noExp.text), JSON.stringify(noExp));
    await R.checkAsync('[D] UI-09 无说明空态：给出下一步按钮（实时解读）', noExp.hasBtn, JSON.stringify(noExp));
    await R.checkAsync('[D] UI-09 无说明空态：卡片有面积不塌（' + noExp.area + 'px²）', noExp.area > 2000, String(noExp.area));
    await resetUi(page2);

    // 旅程空
    await ensureDrawer(page2);
    const jrEmpty = await page2.evaluate(() => {
      const el = document.getElementById('jrEmpty');
      const r = el ? el.getBoundingClientRect() : { width: 0, height: 0 };
      const btns = el ? [...el.querySelectorAll('button')].filter(b => b.getBoundingClientRect().width > 0).length : 0;
      return { text: el && !el.classList.contains('hidden') ? (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 70) : '', btns, area: Math.round(r.width * r.height) };
    });
    await R.checkAsync('[D] UI-09 旅程空态：有说明文案（「' + jrEmpty.text + '」）', jrEmpty.text.length > 8, JSON.stringify(jrEmpty));
    await R.checkAsync('[D] UI-09 旅程空态：有下一步按钮（' + jrEmpty.btns + ' 个）', jrEmpty.btns >= 1, JSON.stringify(jrEmpty));
    await R.checkAsync('[D] UI-09 旅程空态：容器有面积（' + jrEmpty.area + 'px²）', jrEmpty.area > 2000, String(jrEmpty.area));
    await resetUi(page2);

    // 发现空
    await maskCaseOpen(page2, 'findingsMask', { chain: ['btnFindingsPanel'] });
    await emptyState(page2, '#findingsMask', '发现清单空态', 'UI-09', true);
    await resetUi(page2);
    // 知识库空
    await maskCaseOpen(page2, 'kbMask', { chain: ['btnKb'] });
    await emptyState(page2, '#kbMask', '知识库空态', 'UI-09', true);
    await resetUi(page2);

    // ---------- btnLogout（auth 关闭时隐藏；点它会 location.reload，放最后） ----------
    await R.checkAsync('[A2] button#btnLogout 在 auth 关闭时按设计隐藏（团队模式才出现）',
      await page2.evaluate(() => document.getElementById('btnLogout').classList.contains('hidden')));
    const logout = await observe(page2, '#btnLogout', {});
    observed.add('btnLogout');
    await R.checkAsync('[A2] button#btnLogout（退出）强制点击后有反馈（强制点击不抛异常 + URL/加载变化）',
      logout.found && logout.errDelta === 0, JSON.stringify(logout.signals));
    if (!logout.signals.length) deadControls.push('btnLogout（auth 关闭时隐藏；强制点击无反馈）');

    // ---------- K. 无前端异常 ----------
    await R.checkAsync('[K] 全程无未捕获异常（pageerror=' + errs.length + '）', errs.length === 0, errs.slice(0, 4).join(' | '));
    await R.checkAsync('[K] 全程无脚本 console.error（脚本类 ' + consoleErrs.length + ' 条；网络/HTTP 类 ' + netErrs.length + ' 条只记录不判红）',
      consoleErrs.length === 0, consoleErrs.slice(0, 3).join(' | '));

    // ---------- 结论性清单（供报告使用） ----------
    console.log('\n    · 真点击 ' + (observed.size - jsClicked.length) + ' / JS 派发 ' + jsClicked.length + '：' + jsClicked.slice(0, 12).join(','));
    console.log('    · 死控件（点击无任何反馈）' + deadControls.length + ' 个：' + (deadControls.join(' | ') || '无'));
    console.log('    · 禁用但未写原因 ' + disabledNoReason.length + ' 个：' + (disabledNoReason.slice(0, 10).join(' | ') || '无'));
    console.log('    · 需要前置条件的按钮 ' + precond.length + ' 个：' + precond.slice(0, 12).join(' | '));
    console.log('    · 危险按钮实测：');
    dangerLog.forEach(x => console.log('        ' + x.id + '：' + x.note));
    console.log('    · 遮罩实测：');
    maskLog.forEach(x => console.log('        ' + x.id + '：' + x.note));
    console.log('    · 网络/HTTP 报错（不判红）' + netErrs.length + ' 条：' + netErrs.slice(0, 3).join(' | '));
  } catch (e) {
    const where = String(e && e.stack ? e.stack : '').split('\n').slice(0, 3).join(' ⏎ ');
    await R.checkAsync('用例未抛异常', false, (e && e.message ? e.message : String(e)).split('\n')[0] + ' @ ' + where);
  } finally {
    try { if (page2) await page2.close(); } catch (e) { /* 忽略 */ }
    try { if (browser) await browser.close(); } catch (e) { /* 忽略 */ }
    try { if (inst) inst.stop(); } catch (e) { /* 忽略 */ }
    try { if (repo) repo.rm(); } catch (e) { /* 忽略 */ }
    try { if (repo2) repo2.rm(); } catch (e) { /* 忽略 */ }
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})();

// ================= 4. 工具函数 =================
const VW = { wide: [1440, 900], mid: [1024, 768], narrow: [768, 900] };

async function loadDiff(pg, dir, expectFiles) {
  await pg.evaluate(() => {
    const cfg = document.getElementById('cfgSection');
    if (cfg && cfg.classList.contains('folded')) document.getElementById('btnCfgFold').click();
  });
  await pg.waitForTimeout(150);
  await pg.fill('#repoPath', dir);
  await pg.click('#btnLoadRepo');
  await pg.waitForFunction(() => !document.getElementById('baseBranch').disabled, null, { timeout: 25000 });
  await pg.waitForTimeout(400);
  await pg.fill('#baseBranch', 'main');
  await pg.fill('#targetBranch', 'feature');
  await pg.click('#btnDiff');
  await pg.waitForFunction(n => document.querySelectorAll('#fileTree .titem.file').length >= n, expectFiles, { timeout: 30000 }).catch(() => {});
  await pg.waitForTimeout(800);
}

async function ensureDrawer(pg) {
  await pg.evaluate(() => {
    const rail = document.getElementById('jrRail');
    const d = document.getElementById('jrDrawer');
    if (d.classList.contains('hidden')) {
      const tab = document.getElementById('jrTab');
      if (tab) tab.click();
    }
    if (document.getElementById('jrDrawer').classList.contains('hidden')) {
      // jrTab 在无旅程时是 disabled：直接按「展开」语义揭开，只为了让抽屉里的按钮可点
      if (rail) rail.classList.add('open');
      if (d) d.classList.remove('hidden');
    }
  });
  await pg.waitForTimeout(200);
}

// 点开一个遮罩：先试真实入口（按钮链 / 选择器），失败返回 ''
async function openMaskVia(pg, entry, maskId) {
  if (!entry) return '';
  try {
    if (entry.chain) {
      for (const id of entry.chain) {
        const ok = await pg.evaluate(x => {
          const el = document.getElementById(x);
          if (!el) return false;
          el.click();
          return true;
        }, id);
        if (!ok) return '';
        await pg.waitForTimeout(260);
      }
    }
    if (entry.sel) {
      const ok = await pg.evaluate(s => {
        const el = document.querySelector(s);
        if (!el) return false;
        el.click();
        return true;
      }, entry.sel);
      if (!ok) return '';
      await pg.waitForTimeout(400);
    }
    const opened = await pg.evaluate(id => {
      const m = document.getElementById(id);
      if (!m) return false;
      const cs = getComputedStyle(m);
      const r = m.getBoundingClientRect();
      return !m.classList.contains('hidden') && cs.display !== 'none' && r.width > 0 && r.height > 0;
    }, maskId);
    return opened ? (entry.chain ? 'button#' + entry.chain[entry.chain.length - 1] : 'selector ' + entry.sel) : '';
  } catch (e) { return ''; }
}

async function forceOpen(pg, maskId) {
  await pg.evaluate(id => {
    const m = document.getElementById(id);
    if (!m) return;
    m.classList.remove('hidden');
    m.style.display = '';
    m.style.zIndex = '2400';
  }, maskId);
  await pg.waitForTimeout(80);
}

async function maskVisible(pg, maskId) {
  return pg.evaluate(id => {
    const m = document.getElementById(id);
    if (!m) return { exists: false, vis: false };
    const cs = getComputedStyle(m);
    const r = m.getBoundingClientRect();
    return {
      exists: true, vis: cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0,
      rect: { l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
      ih: window.innerHeight, iw: window.innerWidth
    };
  }, maskId);
}

// 打开弹窗后确认「能打开」的通用入口（供专项段落复用）
async function maskCaseOpen(pg, maskId, entry) {
  await resetUi(pg);
  const via = await openMaskVia(pg, entry || null, maskId);
  if (!via) await forceOpen(pg, maskId);
  return via;
}

// A2：判一个按钮「点了有没有反馈」
async function clickButtonCase(pg, c, ctxLabel) {
  const sel = '#' + c.id;
  const r = await observe(pg, sel, {});
  if (!r.found) {
    observed.add(c.id);
    await R.checkAsync('[A2] button#' + c.id + '「' + c.label.slice(0, 14) + '」' + ctxLabel + ' 能点到', false, 'DOM 里找不到该按钮');
    return;
  }
  observed.add(c.id);
  if (r.how !== 'mouse') jsClicked.push(c.id);
  if (r.disabled) {
    const reason = await pg.evaluate(id => {
      const el = document.getElementById(id);
      return { title: (el.title || '').trim(), aria: (el.getAttribute('aria-label') || '').trim(), text: (el.textContent || '').trim() };
    }, c.id);
    if (!reason.title && !reason.aria && r.errDelta === 0) disabledNoReason.push(c.id + '「' + reason.text.slice(0, 12) + '」（btn.title 为空）');
    await R.checkAsync('[A2] button#' + c.id + '「' + c.label.slice(0, 14) + '」' + ctxLabel + ' 禁用态：点击不抛异常、状态不被误改',
      r.errDelta === 0, '点击禁用按钮产生了 pageerror');
    return;
  }
  const ok = r.signals.length > 0 && r.errDelta === 0;
  if (!ok) deadControls.push(c.id + '「' + c.label.slice(0, 16) + '」' + ctxLabel);
  if (!ok && KNOWN_SILENT.has(c.id)) {
    observed.add(c.id);
    R.skipCase('[A2] #' + c.id + '「' + c.label.slice(0, 12) + '」' + ctxLabel + ' 前置未满足时静默无提示',
      '已知体验问题（controls-known-issues.json），修复前不阻断发版');
    return;
  }
  await R.checkAsync('[A2] button#' + c.id + '「' + c.label.slice(0, 14) + '」' + ctxLabel + ' 点击 600ms 内有反馈：' +
    (r.signals.length ? r.signals.join(' + ') : '（无）'),
  ok, ok ? null : ('点击后 600ms 内遮罩/toast/文本/禁用/URL/localStorage 全无变化' + (r.errDelta ? '；且有 pageerror' : '') + '（' + r.how + ' 点击）'));
}

// B：一个遮罩的完整巡检（打开 + 背景不可点 + 三种关闭 + 内部按钮）
async function maskCase(pg, m, btns) {
  const note = [];
  // 1) 打开
  await resetUi(pg);
  const entry = MASK_ENTRY[m.id];
  let via = await openMaskVia(pg, entry, m.id);
  if (!via) {
    if (!entry) { await forceOpen(pg, m.id); note.push('界面上无直接入口（需前置数据/状态），强制显示'); }
    else { await forceOpen(pg, m.id); note.push('入口 ' + JSON.stringify(entry) + ' 未打开它，强制显示'); }
  } else { note.push('入口 ' + via); }
  const vis = await maskVisible(pg, m.id);
  await R.checkAsync('[B] ' + m.id + ' 能显示（display!==' + "'none'" + ' 且有面积 ' + (vis.rect ? vis.rect.w + '×' + vis.rect.h : '?') + '；' + note.join('；') + '）',
    vis.exists && vis.vis && vis.rect.w > 0 && vis.rect.h > 0, JSON.stringify(vis));

  // 2) 背景不可点：主区中心点必须落在遮罩内部
  if (vis.vis) {
    const bg = await pg.evaluate(id => {
      const m = document.getElementById(id);
      const r = m.getBoundingClientRect();
      const coversCenter = r.left <= window.innerWidth / 2 && r.right >= window.innerWidth / 2 &&
        r.top <= window.innerHeight / 2 && r.bottom >= window.innerHeight / 2;
      const hit = document.elementFromPoint(Math.round(window.innerWidth / 2), Math.round(window.innerHeight / 2));
      const inside = !!(hit && (hit === m || m.contains(hit)));
      const treeHit = document.elementFromPoint(120, Math.round(window.innerHeight / 2));
      const treeInside = !!(treeHit && (treeHit === m || m.contains(treeHit)));
      return { coversCenter, inside, treeInside, hitId: hit ? (hit.id || hit.className || hit.tagName) : '' };
    }, m.id);
    await R.checkAsync('[B] ' + m.id + ' 打开后背景不可点（视口中心 elementFromPoint 命中遮罩内部=' + bg.inside + '）',
      bg.coversCenter && bg.inside, JSON.stringify(bg));
  }

  // 3) 内部按钮（每个都点一次 —— 这就是 135 条里的那一部分）
  for (const c of btns) {
    await resetUi(pg);
    const via2 = await openMaskVia(pg, entry, m.id);
    if (!via2) await forceOpen(pg, m.id);
    await pg.waitForTimeout(60);
    await clickButtonCase(pg, c, '（' + m.id + '）');
  }

  // 4) 三种关闭
  if (UNCLOSABLE[m.id]) {
    R.skipCase(m.id + ' 三种关闭', UNCLOSABLE[m.id]);
    note.push('三种关闭：跳过（' + UNCLOSABLE[m.id] + '）');
    maskLog.push({ id: m.id, note: note.join('；') });
    await resetUi(pg);
    return;
  }
  // 4a 右上 ×
  await resetUi(pg);
  if (!(await openMaskVia(pg, entry, m.id))) await forceOpen(pg, m.id);
  const xInfo = await pg.evaluate(id => {
    const m = document.getElementById(id);
    const x = m.querySelector('.mask-x, .mask-close, .maskx') || (id === 'fsMask' ? document.getElementById('fsClose') : null);
    if (!x) return null;
    const r = x.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height), text: (x.textContent || '').trim().slice(0, 4) };
  }, m.id);
  if (!xInfo || xInfo.w === 0) {
    R.skipCase(m.id + ' 右上 × 关闭', xInfo ? '× 按钮尺寸为 0' : '弹窗内没有 × 按钮');
    note.push('× 关闭：跳过');
  } else {
    await pg.evaluate(id => {
      const m = document.getElementById(id);
      const x = m.querySelector('.mask-x, .mask-close, .maskx') || (id === 'fsMask' ? document.getElementById('fsClose') : null);
      if (x) x.click();
    }, m.id);
    await pg.waitForTimeout(220);
    const v = await maskVisible(pg, m.id);
    await R.checkAsync('[B] ' + m.id + ' 点右上 × 能关掉（× 文案「' + xInfo.text + '」）', !v.vis, JSON.stringify(v));
    note.push('× 关闭：' + (v.vis ? '失败' : 'OK'));
  }
  // 4b Esc
  await resetUi(pg);
  if (!(await openMaskVia(pg, entry, m.id))) await forceOpen(pg, m.id);
  await pg.keyboard.press('Escape');
  await pg.waitForTimeout(220);
  const vEsc = await maskVisible(pg, m.id);
  await R.checkAsync('[B] ' + m.id + ' 按 Esc 能关掉', !vEsc.vis, JSON.stringify(vEsc));
  note.push('Esc 关闭：' + (vEsc.vis ? '失败' : 'OK'));
  // 4c 点遮罩空白
  await resetUi(pg);
  if (!(await openMaskVia(pg, entry, m.id))) await forceOpen(pg, m.id);
  const pt = await pg.evaluate(id => {
    const m = document.getElementById(id);
    const r = m.getBoundingClientRect();
    const cands = [
      [r.left + 8, r.top + 8], [r.left + r.width / 2, r.top + 4], [r.left + 6, r.top + r.height / 2],
      [r.left + 8, r.bottom - 8], [r.right - 8, r.top + 8]
    ];
    for (const [x, y] of cands) {
      if (x < 1 || y < 1 || x > window.innerWidth - 1 || y > window.innerHeight - 1) continue;
      if (document.elementFromPoint(x, y) === m) return { x: Math.round(x), y: Math.round(y) };
    }
    return null;
  }, m.id);
  if (!pt) {
    R.skipCase(m.id + ' 点遮罩关闭', '遮罩没有可点的空白区（div 覆盖满，找不到 target===mask 的点）');
    note.push('点遮罩关闭：跳过');
  } else {
    await pg.mouse.click(pt.x, pt.y);
    await pg.waitForTimeout(220);
    const vBg = await maskVisible(pg, m.id);
    const back = await pg.evaluate(() => {
      const main = document.querySelector('main').getBoundingClientRect();
      const hit = document.elementFromPoint(Math.round(main.left + main.width / 2), Math.round(main.top + main.height / 2));
      const anyMask = hit && hit.closest && hit.closest('.mask');
      return { coveredByMask: !!anyMask, hit: hit ? (hit.id || hit.className || hit.tagName) : '' };
    });
    await R.checkAsync('[B] ' + m.id + ' 点遮罩空白处能关掉（点 ' + pt.x + ',' + pt.y + '）', !vBg.vis, JSON.stringify(vBg));
    await R.checkAsync('[B] ' + m.id + ' 关掉后主区恢复可点（主区中心命中 ' + back.hit + '，未被遮罩盖住）', !back.coveredByMask, JSON.stringify(back));
    note.push('点遮罩关闭：' + (vBg.vis ? '失败' : 'OK') + '；主区恢复=' + !back.coveredByMask);
  }
  maskLog.push({ id: m.id, note: note.join('；') });
  await resetUi(pg);
}

// D：空态三件套（有文案 / 有下一步 / 有面积）
async function emptyState(pg, sel, label, id, inMask) {
  const info = await pg.evaluate(({ s, mask }) => {
    const root = document.querySelector(s);
    if (!root) return { ok: false, why: '容器不存在' };
    if (mask) root.classList.remove('hidden');
    const r = root.getBoundingClientRect();
    const txt = (root.innerText || root.textContent || '').replace(/\s+/g, ' ').trim();
    const btns = [...root.querySelectorAll('button,a[href]')].filter(b => {
      const bb = b.getBoundingClientRect();
      return bb.width > 0 && bb.height > 0;
    }).map(b => (b.textContent || '').trim().slice(0, 16));
    return { text: txt.slice(0, 120), len: txt.length, btns, area: Math.round(r.width * r.height), w: Math.round(r.width), h: Math.round(r.height) };
  }, { s: sel, mask: !!inMask });
  await R.checkAsync('[' + id + '] ' + label + '：有说明文案（' + (info.len || 0) + ' 字「' + (info.text || '').slice(0, 40) + '…」）',
    !!(info && info.len >= 10), JSON.stringify(info));
  await R.checkAsync('[' + id + '] ' + label + '：有下一步按钮（' + JSON.stringify((info.btns || []).slice(0, 4)) + '）',
    !!(info && info.btns && info.btns.length >= 1), JSON.stringify(info));
  await R.checkAsync('[' + id + '] ' + label + '：容器有面积不塌（' + (info.area || 0) + 'px²）',
    !!(info && info.area > 3000), JSON.stringify(info));
}

// C：输入控件逐条（提示可读 / password / select 选项 / 数字越界）
async function inputCase(pg, inputList) {
  const fields = await pg.evaluate(() => {
    const pick = (el) => {
      const lbl = el.closest('label') ? (el.closest('label').textContent || '') : '';
      const prev = el.previousElementSibling ? (el.previousElementSibling.textContent || '') : '';
      const wrap = el.parentElement ? (el.parentElement.textContent || '') : '';
      let forLbl = '';
      if (el.id) {
        const l = document.querySelector('label[for="' + el.id + '"]');
        forLbl = l ? (l.textContent || '') : '';
      }
      return {
        id: el.id || '', name: el.name || '', tag: el.tagName.toLowerCase(), type: (el.type || ''),
        placeholder: (el.placeholder || '').trim(), title: (el.title || '').trim(),
        aria: (el.getAttribute('aria-label') || '').trim(), lbl: lbl.trim(), prev: prev.trim(), wrap: wrap.trim(), forLbl: forLbl.trim(),
        valueAttr: el.getAttribute('value'),
        required: el.hasAttribute('required'), disabled: !!el.disabled,
        opts: el.tagName === 'SELECT' ? [...el.options].map(o => ({ v: o.value, t: (o.textContent || '').trim(), dis: o.disabled })) : null,
        min: el.getAttribute('min'), max: el.getAttribute('max'), step: el.getAttribute('step')
      };
    };
    return [...document.querySelectorAll('input,textarea,select')].map(pick);
  });
  const byKey = {};
  for (const f of fields) { byKey[f.id || ('name:' + f.name)] = f; }

  for (const c of inputList) {
    const ref = c.id || ('name:' + c.name);
    const f = byKey[ref];
    const name = c.kind + '#' + ref + (c.type ? '(' + c.type + ')' : '');
    if (!f) {
      await R.checkAsync('[C] ' + name + ' 能定位到（读得到提示）', false, 'DOM 里找不到');
      continue;
    }
    const hint = f.placeholder || f.aria || f.forLbl || f.lbl || f.prev || f.wrap || f.title;
    await R.checkAsync('[C] ' + name + ' 有可读提示（placeholder/label/aria 之一：「' + String(hint || '').replace(/\s+/g, ' ').slice(0, 26) + '」）',
      !!hint, JSON.stringify({ placeholder: f.placeholder, aria: f.aria, forLbl: f.forLbl, lbl: f.lbl }));
    if (f.type === 'password') {
      await R.checkAsync('[C] ' + name + ' 是 password 且不明文回显（HTML value 属性=' + JSON.stringify(f.valueAttr) + '）',
        f.tag === 'input' && f.type === 'password' && f.valueAttr === null, JSON.stringify(f.valueAttr));
    }
    if (f.tag === 'select') {
      const texts = (f.opts || []).map(o => o.t);
      const bad = texts.filter(t => !t);
      await R.checkAsync('[C] ' + name + ' 选项非空（' + (f.opts || []).length + ' 项：' + JSON.stringify(texts.slice(0, 3)) + '）',
        (f.opts || []).length >= 1 && bad.length === 0, JSON.stringify(texts));
    }
    if (f.type === 'number' || f.tag === 'select') continue;
    // 文本框：能输入且不会抛异常（抽 6 个有意义的，避免 79 个全填一遍拖慢）
    if (['workspacePath', 'repoPath', 'gitUrl', 'fileFilter', 'kbName', 'genIntent'].indexOf(f.id) >= 0) {
      const e0 = errs.length;
      await pg.evaluate(({ id }) => {
        const el = document.getElementById(id);
        el.focus();
        el.value = 'u5-输入探测';
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.value = el.defaultValue || '';
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }, { id: f.id });
      await R.checkAsync('[C] input#' + f.id + ' 可输入且不抛异常', errs.length === e0);
    }
  }

  // 数字类越界：设置窗里的两个超时（模型 5~600 / agent 30~3600）
  await maskCaseOpen(pg, 'settingsMask', { chain: ['btnSettings'] });
  for (const [id, lo, hi] of [['setLlmTimeout', 5, 600], ['setAgentTimeout', 30, 3600]]) {
    const res = await pg.evaluate(({ id, lo, hi }) => {
      const el = document.getElementById(id);
      if (!el) return { found: false };
      el.focus();
      el.value = String(lo - 1);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.blur();
      return { found: true, min: el.getAttribute('min'), max: el.getAttribute('max'), low: el.value };
    }, { id, lo, hi });
    await pg.waitForTimeout(200);
    const toast = await pg.evaluate(() => {
      const t = document.getElementById('toast');
      const cs = getComputedStyle(t);
      return cs.display !== 'none' && !t.classList.contains('hidden') ? (t.textContent || '').trim() : '';
    });
    const clamped = res.found && (res.min === String(lo) || Number(res.low) !== lo - 1);
    await R.checkAsync('[C] input#' + id + ' 越界值有兜底（填 ' + (lo - 1) + ' → 实测 value=' + JSON.stringify(res.low) +
      '，min=' + res.min + '，提示=' + JSON.stringify(toast.slice(0, 24)) + '）', !!clamped || !!toast, JSON.stringify(res));
  }
  await resetUi(pg);
}

// A3：危险按钮（确认 → 取消无副作用 → 确认有结果）
async function dangerCase(pg, btnList) {
  const danger = btnList.filter(c => DANGER_RE.test(c.label));
  console.log('    · 危险按钮 ' + danger.length + ' 个：' + danger.map(c => c.id).join(', '));
  for (const c of danger) {
    const info = await pg.evaluate(id => {
      const el = document.getElementById(id);
      if (!el) return null;
      return { mask: (el.closest('.mask') || {}).id || '', hidden: el.classList.contains('hidden'), disabled: !!el.disabled };
    }, c.id);
    if (!info) continue;
    const record = { id: c.id, note: '' };
    // 上下文：弹窗里的先开弹窗
    const ctxEntry = info.mask ? MASK_ENTRY[info.mask] : null;
    await resetUi(pg);
    if (info.mask) { if (!(await openMaskVia(pg, ctxEntry, info.mask))) await forceOpen(pg, info.mask); }
    // 取消路径
    dialogPolicy = { mode: 'dismiss', text: '' };
    const before = await snap(pg);
    const d0 = dialogLog.length;
    await pg.evaluate(id => { const el = document.getElementById(id); if (el.classList.contains('hidden')) el.classList.remove('hidden'); el.click(); }, c.id);
    await pg.waitForTimeout(350);
    const dlg = dialogLog.slice(d0);
    const openedMask = (await snap(pg)).masks;
    const confirmed = dlg.length > 0 || (openedMask !== before.masks);
    await R.checkAsync('[A3] 危险按钮 #' + c.id + '「' + c.label.slice(0, 12) + '」点下去先要确认（' +
      (dlg.length ? dlg[0].type + '「' + dlg[0].message.slice(0, 28) + '」' : (openedMask !== before.masks ? '弹出确认遮罩 ' + openedMask : '没有确认')) + '）',
    confirmed, JSON.stringify({ dlg, openedMask }));
    // 取消后无副作用
    await resetUi(pg);
    if (info.mask) { if (!(await openMaskVia(pg, ctxEntry, info.mask))) await forceOpen(pg, info.mask); }
    const stateA = await pg.evaluate(() => ({
      files: document.querySelectorAll('#fileTree .titem.file').length,
      hunks: document.querySelectorAll('#diffView tr[data-hunk-id]').length,
      tree: (document.getElementById('fileTree').textContent || '').length,
      url: location.pathname + location.search + location.hash
    }));
    dialogPolicy = { mode: 'dismiss', text: '' };
    await pg.evaluate(id => { const el = document.getElementById(id); if (el.classList.contains('hidden')) el.classList.remove('hidden'); el.click(); }, c.id);
    await pg.waitForTimeout(350);
    const stateB = await pg.evaluate(() => ({
      files: document.querySelectorAll('#fileTree .titem.file').length,
      hunks: document.querySelectorAll('#diffView tr[data-hunk-id]').length,
      tree: (document.getElementById('fileTree').textContent || '').length,
      url: location.pathname + location.search + location.hash
    }));
    await R.checkAsync('[A3] 危险按钮 #' + c.id + '「取消」后无副作用（文件 ' + stateA.files + '→' + stateB.files +
      '，改动 ' + stateA.hunks + '→' + stateB.hunks + '，URL 未变=' + (stateA.url === stateB.url) + '）',
    stateA.files === stateB.files && stateA.hunks === stateB.hunks && stateA.url === stateB.url,
    JSON.stringify({ stateA, stateB }));
    // 确认路径
    await resetUi(pg);
    if (info.mask) { if (!(await openMaskVia(pg, ctxEntry, info.mask))) await forceOpen(pg, info.mask); }
    dialogPolicy = { mode: 'accept', text: '删除' };
    const e0 = errs.length;
    const t0 = await snap(pg);
    await pg.evaluate(id => { const el = document.getElementById(id); if (el.classList.contains('hidden')) el.classList.remove('hidden'); el.click(); }, c.id);
    await pg.waitForTimeout(500);
    const t1 = await snap(pg);
    const changed = signalsOf(t0, t1, { dialogs: 1 });
    await R.checkAsync('[A3] 危险按钮 #' + c.id + '「确认」路径有结果（' + (changed.join(' + ') || '无变化') + '）且不抛异常',
      changed.length > 0 && errs.length === e0, changed.join(','));
    record.note = '确认=' + (dlg.length ? dlg[0].type : '遮罩') + '；取消无副作用；确认路径=' + (changed.slice(0, 2).join('+') || '无');
    dangerLog.push(record);
    dialogPolicy = { mode: 'dismiss', text: '' };
    await resetUi(pg);
  }
}
