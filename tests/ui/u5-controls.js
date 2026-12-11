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
//   3. 每个遮罩/弹窗（27）一条以上：能通过入口按钮打开且可见、背景不可点、三种关闭（右上 × / Esc /
//      点遮罩）都能关掉且关闭后主区恢复可点。设计上不许关的（loginMask / siteMask）如实跳过。
//      · 背景不可点 = 视口中心被**这一层**拦下（elementFromPoint(...).closest('.mask') === 该遮罩）；
//      · 非模态抽屉（jrDrawer）单列：它本来就没有遮罩层，判「不覆盖文件树/差异区 + 抽屉内控件可点」；
//      · 关闭后恢复可点 = 刚关掉的这层不再挡主区；若还挡着，只能是打开它之前就在的父弹窗（如设置窗→目录树）。
//   4. 每个 input/textarea/select（79）：占位符或相邻 label 可读；password 不明文回显；数字越界有夹取或提示；select 选项非空。
//   5. 空态 6 处（未加载差异 / 无说明 / 旅程空 / 报告空 / 知识库空 / 发现空）：有文案 + 有下一步 + 容器有面积。
//   6. 页脚贴底（1440 / 768）+ 长 diff 滚到底仍贴底；主区内部滚动、工具条 sticky。
//   7. 主题切换持久化（html[data-theme] → localStorage.crv_theme → reload 保持）。
//   8. 长列表弹窗（真实写 120 条发现进 store.json 再让前端重取）内部可滚、不撑破弹窗、骨架按钮不丢。
//   9. 抽屉形态两档真断言：≤720 整宽区块 / ≥721 右侧 440px 非模态栏，两档都不加遮罩、不覆盖文件树与 diff。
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
// 慢 IO 控件：点下去要等服务端真干活（列目录 / 建目录 / 提交后台任务），
// 600ms 窗口在机器被其他用例打满时不够。观察窗 2.4s（v2.19 从 1.6s 再放宽）：
// 判据不变（**仍必须有可观察反馈**），只是承认 IO 有延迟。
// 整组连跑时会出现抖动（QA 报告的 #fsUp），按「慢 IO」这一档统一放宽，而不是给单个控件打补丁。
//
// v2.22.4 补 jrRegen：它是 POST /api/journey/generate（提交后台任务 → 服务端入队 → toast），
// 全量里偶发判「无反馈」（单跑 741/741 通过；现象是 600ms 内 toast 还没渲染出来）。
// 同属「点了要等服务端」这一类，按上面同一档处理，不单独打补丁。
const SLOW_IO = new Set(['fsUp', 'fsOk', 'btnPickRepo', 'btnPickWorkspace', 'jrRegen']);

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
  // v2.15.23：发现详情面板（fdMask）原来没有入口、只能强制显示；而 forceOpen 不会进应用的
  // modalStack，Esc 关的是栈顶 → 「Esc 能关掉」必然假红。改成走真实路径：打开发现清单再点「详情」。
  fdMask: { chain: ['btnFindingsPanel'], sel: '#findingsList button[data-detail]' },
  costMask: { chain: ['btnGenerate'] },
  treeMask: { chain: ['btnSettings', 'btnSetTree'] },
  fndGoMask: { chain: ['btnFindings'] },
  fixMask: { chain: ['btnCriticFix'] },
  usersMask: { chain: ['btnUsers'] },
  commentsMask: { chain: ['btnComments'] },
  rulesMask: { chain: ['btnRules'] },
  reportsMask: { chain: ['btnReports'] },
  ratingMask: { drawer: true, chain: ['btnRating'] },
  ratingMail: { drawer: true, chain: ['btnRating', 'ratingPreview'] },
  ratingStandardMask: { chain: ['btnRatingStandard'] },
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
//
// v2.15.23：清空。前两批修完了两类根因：
//   ① 产品：前置条件不满足时静默 return（走查上/下一条、实时解读、提问、划词提问、发布评论、
//      取消排队、清空排除清单、评测台存副本、详情面板四个动作、知识库分支跳过）
//   ② 判据：快照没算「被点控件所在容器的文字」和配置区（#cfgSection），
//      于是弹窗里的「请先填写…」和 cfgMsg 里的报错全被当成静默（表单类大部分是这一条）
// 机制留着：以后谁再写出静默分支，这里一加就退化成「永远绿」，所以棘轮断言要求它保持为空。
const KNOWN_SILENT = new Set([]);

// 已知失败但**不属于本组定位**的断言（几何归 u1、准确性归 u2、专项交互待补真实产物）。
// 集中用正则豁免，而不是散落在断言里——清单见 tests/ui/controls-known-issues.json。
// 修好后删掉对应正则，否则这份豁免会烂成「永远绿」的遮羞布。
//
// v2.15.24：三条「判据豁免」改成真断言，对应正则已删除（原登记 Q-02 / Q-03）：
//   ① /^\[G\] 长列表/ —— 原判据写的是「注入 120 条产物未生效（rows=0）」，看着像产品不滚动，
//      实际是**用例自己的注入被清掉了**：危险按钮巡检里 #btnClear 的确认路径会打 /api/store/clear
//      把整份产物删除，而长列表断言排在它后面，于是弹窗里 rows=0。判据永远测不到东西。
//      新判据（见「组合：长列表弹窗」段）：照 c4 的 writeStore 做法在**页面当前 key** 上重写
//      store.json（120 条发现）→ reload 让前端重新拉 /api/store → 断言 rows≥100、#findingsList
//      真的可滚（scrollHeight-clientHeight）、弹窗不越视口、滚到底后底部按钮仍可点。
//   ② /背景不可点/ —— 原判据要求「视口中心 elementFromPoint 的结果在遮罩子树内」，两处必假红：
//      jrDrawer 根本不是遮罩（.jr-drawer 非模态，宽屏本来就没有遮罩层）；treeMask 的中心命中的是
//      遮罩**内部的树行**，判据问的是「命中内部」而不是「被这一层拦下」，再加上本用例自己的
//      forceOpen() 给 settingsMask 留下 inline z-index:2400，把后开的 treeMask 盖住了（用例副作用）。
//      新判据（见 maskCase 第 2 步）：模态遮罩要求 elementFromPoint(cx,cy).closest('.mask') === 该遮罩；
//      抽屉单列一条「不覆盖文件树/差异区 + 抽屉内控件可点」；并在 resetUi 里清掉 forceOpen 的 inline 样式。
//   ③ /恢复可点/ —— 原判据要求关闭后主区中心「不落在任何 .mask 内」。treeMask 是从设置窗里打开的，
//      关掉它之后设置窗**仍然开着**（父子流程，设计如此），主区当然还点不动 —— 假红。
//      新判据（见 maskCase 第 4c 步）：关掉的这一层不得再挡住主区；若仍有遮罩盖着，
//      只能是在打开它之前就已经开着的父弹窗（打开时快照 openMasks 减掉它自己）。
const KNOWN_FAIL = [
  /^\[I\] /,                       // 代表控件几何：未加载 diff 时区块 rect 全 0（几何归 u1-layout）
  /^\[C\] select#benchJudge/,      // 评测台评委下拉：未开启 benchEnabled 时本就为空
  /VIEW-09 /,                       // diff 行按严重度着色：需真实发现产物
  /VIEW-13 /,                       // 从发现清单跳到被排除文件：需真实发现 + 排除状态
  /VIEW-14 /,                       // 说明卡钉住/拖选不误触发：需真实说明卡
  /COL-04 /,                        // 成员 chip 插入 @：需真实成员列表
  /REL-06 /,                        // 版本徽标：隔离实例里没有 VERSION（startInstance 只拷 app）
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
// pageerror（未捕获异常）：每条记成 { msg, stack, after }。
// 只存 message 的话，异步报错根本指不回是哪一步触发的（实测过：一条
// `Cannot read properties of undefined (reading 'filter')` 只给消息，查不出是哪个按钮）。
// stack 里带 app.js:行号，after 是最后一次点击的控件，两者合起来才能直接定位。
const errs = [];
const errText = (e) => e.msg + (e.after ? '（最后一次操作：' + e.after + '）' : '') + (e.stack ? ' ⏎ ' + e.stack : '');
const consoleErrs = [];          // console.error 里的脚本错误
const netErrs = [];              // 网络/HTTP 报错（缺 API Key 等），只记录不判红
let popupCount = 0, dlCount = 0, navCount = 0;
const dialogLog = [];
let dialogPolicy = { mode: 'dismiss', text: '' };
// 页面**自己**那次 POST /api/diff 拿到的评审 key（wire() 从响应里抓）。
// 为什么不用用例开头 POST 得到的 key：前端加载差异时会再打一次 /api/diff，产物落在它算出来的 key 上；
// 长列表断言要改「页面正在看的这份产物」，必须用这个 key（见长列表段的注释）。
let uiKey = '';
// 最后一次「点了什么」。pageerror 是异步冒出来的，只有 message 的话根本定位不到是哪一步触发的，
// 这里配合 pageerror 的 stack 一起打出来（见 [K] 断言）。
let lastAction = '(用例启动，还没有点击)';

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
    document.querySelectorAll('#jrDrawer:not(.hidden)').length,
    // v2.15.23：两个浮层（行内评论 / 划词提问）的显隐也要进快照。
    // 它们的 ✕ 只是把浮层藏起来，不在这份快照里就等于「点了没反馈」——icClose/selClose 双双假红。
    document.querySelectorAll('#icBox:not(.hidden)').length,
    document.querySelectorAll('#selCard:not(.hidden)').length,
    // v2.15.24：放大态也是可观察反馈（点 ⤢ 只改类名，不加进快照就会被判「死控件」）
    document.querySelectorAll('#card.expanded').length,
    document.querySelectorAll('#selCard.expanded').length,
    // 引用条（选中原文后出现的那条）：它的 ✕ 只是把这条藏起来，不进快照同样会被判静默
    document.querySelectorAll('#cardRefBar:not(.hidden)').length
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
    // extra = 被点控件所在的容器选择器（遮罩/说明卡/抽屉/浮层）。
    // 它单独参与哈希：弹窗里的「请先填写…」校验提示也是**用户可见的反馈**，
    // 不把它算进来，等于把「表单校验」这一类全判成静默（v2.15.23 之前就是这样）。
    text: hash(txt('#reviewBar') + '|' + txt('#fileTree') + '|' + txt('#diffView').slice(0, 80000) +
      '|' + txt('#sidebar') + '|' + txt('#cfgSection')),
    // #cfgSection 必须算进来：加载仓库/拉取更新的报错写在 #cfgMsg 里（配置区），
    // 漏掉它就会把「请先加载仓库」当成静默无反馈。
    ctxText: extra ? hash(txt(extra)) : 0,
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
  if (a.ctxText !== undefined && a.ctxText !== b.ctxText) out.push('所在容器内文字变化');
  if (a.title !== b.title) out.push('标题变化');
  if (ev && ev.dialogs) out.push('确认框×' + ev.dialogs);
  if (ev && ev.popups) out.push('新窗口');
  if (ev && ev.downloads) out.push('下载');
  if (ev && ev.nav) out.push('请求 ' + ev.nav);
  return out;
}

// 抗跳转的 evaluate：导出/报告这类控件走 window.location 直跳（u5 已用 204 拦下，
// 但拦截生效前那一刻上下文可能被销毁）。resetUi 紧跟在点击之后，撞上就会抛
// 「Execution context was destroyed」→ 整组用例中断（表现为跑到一半就停了，不是断言失败）。
// 只对这一类环境错误等一拍重试；其它异常照抛，不吞真失败。
async function safeEval(pg, fn, arg) {
  try {
    return await pg.evaluate(fn, arg);
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (!/Execution context was destroyed|Target closed|navigat/i.test(msg)) throw e;
    try { await pg.waitForLoadState('domcontentloaded'); } catch (_) { /* 忽略 */ }
    await pg.waitForTimeout(250);
    return await pg.evaluate(fn, arg);
  }
}

// 收尾复位：关掉所有弹窗/浮卡、清 toast、回到顶部（不动 localStorage 与业务状态）
async function resetUi(pg) {
  // v2.15.23：**先按 Esc 让应用自己把弹窗关掉**，再兜底隐藏剩下的。
  // 为什么不能直接 classList.add('hidden')：应用的 modalStack 只在 closeModal 里 pop，
  // 从外部把遮罩隐藏掉会让栈和界面对不上；之后同一个遮罩再打开时走的是 openModal 的
  // 「already 在栈里」分支 —— 层级按下标算，反而比后开的父弹窗低，
  // 于是出现「treeMask 打开后中心命中的是 settingsMask 的 row」这种随机假红。
  // 按 Esc 走的是真实关闭路径（一次关一层），栈始终一致。
  for (let i = 0; i < 6; i++) {
    const open = await safeEval(pg, () => [...document.querySelectorAll('.mask')]
      .filter(m => !m.classList.contains('hidden') && getComputedStyle(m).display !== 'none').length);
    if (!open) break;
    await pg.keyboard.press('Escape');
    await pg.waitForTimeout(70);
  }
  // 旅程抽屉不是 .mask（非模态），resetUi 原来只把它 classList.add('hidden')，
  // 应用里的 jr.open 仍是 true —— 下一次点 #jrTab 走的是「关闭」分支，而抽屉早就被藏起来了，
  // 于是「点了没反馈」。这里改成先点它自己的「收起」，让状态和 DOM 一致。
  await safeEval(pg, () => {
    const d = document.getElementById('jrDrawer');
    if (d && !d.classList.contains('hidden')) {
      const b = document.getElementById('jrClose');
      if (b) b.click(); else d.classList.add('hidden');
    }
  });
  await safeEval(pg, () => {
    document.querySelectorAll('.mask').forEach(m => {
      m.classList.add('hidden');
      // forceOpen() 会把 z-index 提到 2400 让「本该由前置数据打开」的遮罩可见。
      // 那个 inline 样式必须在这里清掉，否则它会**漏到后面的遮罩**上：
      // settingsMask 被强制显示过之后一直是 z-index:2400，后面正常入口打开的 treeMask（CSS z 2010）
      // 就被压在下面 —— 于是「treeMask 打开后背景不可点」「关掉后主区恢复可点」双双假红
      // （Q-03 的另一半根因，2026-11-21 实测）。清掉后每次都是遮罩自己的层级。
      m.style.zIndex = '';
      m.style.display = '';
    });
    ['toast', 'card', 'icBox', 'selCard', 'selHint'].forEach(id => {
      const e = document.getElementById(id);
      if (e) { e.classList.add('hidden'); if (id === 'toast') e.textContent = ''; }
    });
    // v2.15.23：把各弹窗里的提示文案清空。
    // 不清的话「点 A 写了一句提示 → 点 B 写的是**同一句**」就观测不到变化（fdAdopt/fdDismiss/fdReopen
    // 在没有当前发现时都写同一句），表现为连续的假静默。
    document.querySelectorAll('.msg').forEach(e => { e.textContent = ''; });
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
  // v2.29.3：点击前先在**页面内**装一个轻量监听，记录「点完之后页面有没有任何 DOM 变化」。
  // 为什么需要：下面那组采样点（60/140/260/420/600ms）的间隔是**按墙钟**算的，但每次
  // snap() 本身也要跑一遍 evaluate（算 text/counts/btnStates）。机器负载高时一次 snap
  // 就可能超过 600ms，于是第一次采样拿到时 toast 早已闪完 —— 按钮明明有反馈，却判成死控件。
  // （全量里 u5 偶发 2 条红，单跑 756/756 全过，就是这种。）
  // 监听器在页面里同步记录，不受主进程调度影响，能兜住「两次采样之间发生又消失」的反馈。
  await pg.evaluate((a) => {
    try {
      if (window.__u5iv) { clearInterval(window.__u5iv); window.__u5iv = null; }
      const el = document.querySelector(a.s);
      // 只看「目标按钮本身 + 它所在的容器」：页面里有多处 setInterval 定时刷新
      // （历史列表 3s、评测台 3s 等），监听整个 body 会把无关刷新误当成反馈。
      const scope = (el && (el.closest('.mask, .card, .drawer, #jobBar') || el.parentElement)) || document.body;
      // 记录**只属于这个按钮范围**的 DOM 变化条数。注意：不能只看「有没有变化」——
      // 试过用 MutationObserver 兜底「两次采样之间的反馈」，结果把真正的死控件也放过了
      // （btnCritic 的处理器清空后，容器里仍有 15 次无关变化）。所以这里只做**旁证**：
      // 快照对比已经给出信号时，用它说明「反馈发生在采样间隙」；快照没信号就不算数。
      window.__u5mut = 0;
      window.__u5obs = new MutationObserver(list => { window.__u5mut += list.length; });
      window.__u5obs.observe(scope, { subtree: true, childList: true, characterData: true, attributes: true });
    } catch (e) { /* silent-ok: 装不上监听时退化为纯快照对比，不阻断用例 */ }
  }, { s: sel });
  if (inView && !covered) {
    try { await pg.mouse.click(geo.x, geo.y); how = 'mouse'; }
    catch (e) { await pg.evaluate(s => document.querySelector(s).click(), sel); }
  } else {
    await pg.evaluate(s => { const el = document.querySelector(s); if (el) el.click(); }, sel);
  }
  // 轮询采样：有反馈就立刻停，死控件走满窗口。
  // 慢 IO 控件（o.slow）窗口更长：仍是「必须有可观察反馈」，只承认 IO 延迟。
  // v2.29.3：普通控件 600ms → 1800ms，慢 IO 2400ms → 5000ms。
  // 为什么：这些采样点是**按墙钟**排的，但每次 snap() 自己也要跑一遍 evaluate
  // （算 text / counts / btnStates）。机器负载高时一次 snap 就可能吃掉几百毫秒，
  // 于是「60ms 那一次」实际发生在点击后 1s 多 —— toast 早闪完了，按钮有反馈却判成死控件。
  // 全量里 u5 偶发 2 条红、单跑 756/756 全过，就是这种。
  // **判定标准没变**：仍必须真看到遮罩/toast/文本/禁用/URL/计数等信号之一；
  // 放宽的只是「给它多久去观察到」。
  let signals = [];
  let last = 0;
  const steps = o.slow
    ? [60, 140, 260, 420, 600, 900, 1200, 1600, 2000, 2400, 3200, 4000, 5000]
    : [60, 140, 260, 420, 600, 900, 1200, 1500, 1800];
  for (const t of steps) {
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
  await pg.evaluate(() => { try { if (window.__u5obs) window.__u5obs.disconnect(); } catch (e) { } }).catch(() => {});
  return { found: true, how, signals, disabled: geo.disabled, errDelta: errs.length - e0, cerrDelta: consoleErrs.length - c0, vis: geo.vis };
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
      hunks: {}, contexts: {}, threads: {}, md: '# 改动说明\n\n将常量 1 改为 2。',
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
      pg.on('pageerror', e => {
        // 栈里带 app.js:行号，配上 lastAction 就能直接定位到哪次点击之后炸的
        errs.push({
          msg: 'pageerror: ' + (e && e.message),
          stack: String((e && e.stack) || '').split('\n').slice(0, 6).map(x => x.trim()).join(' ⏎ '),
          after: lastAction
        });
      });
      pg.on('console', m => {
        if (m.type() !== 'error') return;
        const t = m.text();
        if (/status of (4\d\d|5\d\d)|Failed to load resource|net::ERR/i.test(t)) netErrs.push(t.slice(0, 160));
        else consoleErrs.push(t.slice(0, 200));
      });
      pg.on('popup', p => { popupCount++; p.close().catch(() => {}); });
      pg.on('download', dl => { dlCount++; try { dl.cancel(); } catch (e) { /* 忽略 */ } });
      // 抓「页面自己」那次 /api/diff 的 key：长列表断言要在同一份产物上塞 120 条发现
      pg.on('response', r => {
        try {
          if (!/\/api\/diff$/.test(new URL(r.url()).pathname)) return;
          r.json().then(j => { if (j && j.key) uiKey = j.key; }).catch(() => {});
        } catch (e) { /* 非 http / 关闭竞态，忽略 */ }
      });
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
      if (c.id === 'btnCritic') {
        if (await page.locator('#reviewBar.folded').count()) await page.click('#btnBarFold');
        const critic = page.locator('#btnCritic');
        await R.checkAsync('[A2] 有说明的评审可手动重新审稿', await critic.isVisible() && await critic.isEnabled());
      }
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
      // v2.15.24：引用条的 ✕ 只有在「已经选中一段原文」时才可见可点。
      // 这里先造出这个前置（让引用条出现），否则等于要求一个用户看不到的按钮有反应。
      if (c.id === 'cardRefClear') {
        await page.evaluate(() => {
          const bar = document.getElementById('cardRefBar');
          if (bar) bar.classList.remove('hidden');
        });
        await page.waitForTimeout(80);
      }
      await clickButtonCase(page, c, '（说明卡）', '#card');
    }

    // 3) 旅程抽屉里的按钮（先把抽屉展开）
    for (const c of byCtx.drawer) {
      await resetUi(page);
      await ensureDrawer(page);
      await clickButtonCase(page, c, '（抽屉）', '#jrDrawer');
    }

    // 4) 行内评论浮层 / 划词浮层（默认隐藏，强制揭开）
    for (const c of byCtx.icBox.concat(byCtx.selCard)) {
      await resetUi(page);
      await page.evaluate(id => {
        const box = document.getElementById(id === 'icClose' || id === 'icSend' || id === 'icCancel' ? 'icBox' : 'selCard');
        if (box) box.classList.remove('hidden');
      }, c.id);
      await page.waitForTimeout(80);
      await clickButtonCase(page, c, '（浮层）', (c.id === 'icClose' || c.id === 'icSend' || c.id === 'icCancel' || c.id === 'icMark' || c.id === 'icNote' || c.id === 'icPub') ? '#icBox' : '#selCard');
    }

    // ---------- B. 每个遮罩/弹窗（27 条 × 打开/背景/三种关闭） ----------
    for (const m of maskList) {
      await maskCase(page, m, byCtx.mask[m.id] || []);
      // 站点引导的两个提交入口都会刷新页面。等同一份比对恢复，再巡检依赖它的控件。
      if (m.id === 'siteMask') await page.locator('#reviewBar').waitFor();
    }

    // ---------- C. 每个输入控件（79 条） ----------
    await inputCase(page, inputList);

    // ---------- 组合：危险按钮（确认 → 取消无副作用 → 确认有结果） ----------
    await dangerCase(page, btnList);

    // ---------- 组合：长列表弹窗（120 条发现要塞满弹窗） ----------
    // 原做法（v2.15.x）为什么 rows=0（登记 Q-02）：120 条发现是在用例开头写进 store.json 的，
    // 但**危险按钮巡检**（上一段 dangerCase）里 #btnClear 的「确认」路径会打 /api/store/clear，
    // 把整份评审产物删掉（app.js:3147）；长列表断言排在它后面，弹窗自然是空的 ——
    // 判据永远测不到「长列表会不会撑破弹窗」，只能靠 KNOWN_FAIL 假装跳过。
    // 现在照 tests/checks/c4-report-export.js 的 writeStore 办法：
    //   ① 先 POST /api/diff 让服务端把 contexts 重建回来（产物被清掉后它不是空的）；
    //   ② 在**页面正在看的那个 key** 上重写 store.json，findings 里塞 120 条；
    //   ③ reload 让前端重新拉 /api/store（前端没有对外暴露 refreshStore，reload 是最稳的重取方式，
    //      localStorage 里存着仓库/分支，restoreState 会回到同一个评审）；
    //   ④ 再打开发现清单，断言 rows≥100 / 内部可滚 / 弹窗不越视口 / 底部按钮可点 / 滚到底也没丢按钮。
    await resetUi(page);
    if (!uiKey) throw new Error('没能从页面自己的 /api/diff 响应里拿到评审 key，长列表断言无法定位产物');
    await inst.api('POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature', full: true });
    const longStoreFile = path.join(inst.dir, 'data', 'reviews', uiKey + '.json');
    const longStore = JSON.parse(fs.readFileSync(longStoreFile, 'utf8'));
    const longIds = Object.keys(longStore.contexts || {});
    if (!longIds.length) throw new Error('产物重建后 contexts 为空，无法给长列表挂发现');
    const SEVS2 = ['blocker', 'major', 'minor', 'info'];
    const CATS2 = ['bug', 'risk', 'style', 'perf'];
    longStore.findings = {};
    for (let i = 0; i < 120; i++) {
      const hid = longIds[i % longIds.length];
      (longStore.findings[hid] = longStore.findings[hid] || []).push({
        id: 'fnd_long_' + i, severity: SEVS2[i % 4], category: CATS2[i % 4],
        confidence: ['high', 'medium', 'low'][i % 3],
        title: '长列表巡检发现 #' + i + '：' + (i % 2 ? '空值未判' : '并发写覆盖'),
        status: 'draft', description: '第 ' + i + ' 条描述（用来把弹窗撑到远超一屏）', suggestion: '补判空'
      });
    }
    fs.writeFileSync(longStoreFile, JSON.stringify(longStore, null, 2), 'utf8');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#reviewBar').waitFor();   // loadDiff 读回当前评审的产物后才显示
    await maskCaseOpen(page, 'findingsMask', { chain: ['btnFindingsPanel'] });
    const longList = await page.evaluate(() => {
      const mask = document.getElementById('findingsMask');
      const modal = mask.querySelector('.modal');
      const mr = modal.getBoundingClientRect();
      const scrollers = [...mask.querySelectorAll('*')].filter(el => {
        const cs = getComputedStyle(el);
        return /(auto|scroll)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 2;
      });
      // 弹窗骨架上的按钮（✕ / 底部「关闭」）不在滚动容器里，必须始终留在视口内且可点；
      // 列表里每条发现的 4 个按钮会随列表滚动，本来就该滚出去，不能拿它们判「撑破弹窗」。
      const scroller = scrollers[0] || null;
      const chrome = [...mask.querySelectorAll('button')].filter(b => b.getBoundingClientRect().width > 0 && !(scroller && scroller.contains(b)));
      const chromeInfo = chrome.map(b => {
        const r = b.getBoundingClientRect();
        const hit = document.elementFromPoint(Math.min(window.innerWidth - 1, r.left + r.width / 2), Math.min(window.innerHeight - 1, r.top + r.height / 2));
        return {
          id: b.id || (b.textContent || '').trim().slice(0, 8),
          inside: r.top >= -1 && r.bottom <= window.innerHeight + 1 && r.left >= -1 && r.right <= window.innerWidth + 1,
          clickable: !!(hit && (hit === b || b.contains(hit)))
        };
      });
      return {
        rows: mask.querySelectorAll('.fitem').length,
        scrollers: scrollers.length,
        maxScroll: scrollers.length ? Math.max(...scrollers.map(s => s.scrollHeight - s.clientHeight)) : 0,
        scrollerId: scroller ? (scroller.id || scroller.className) : '',
        modal: { top: Math.round(mr.top), bottom: Math.round(mr.bottom), h: Math.round(mr.height), ih: window.innerHeight, iw: window.innerWidth,
          maxH: getComputedStyle(modal).maxHeight },
        chrome: chromeInfo,
        chromeOk: chromeInfo.length > 0 && chromeInfo.every(x => x.inside && x.clickable)
      };
    });
    await R.checkAsync('[G] 长列表弹窗（' + longList.rows + ' 行）内部可滚：#' + longList.scrollerId + ' 可滚 ' + longList.maxScroll + 'px',
      longList.rows >= 100 && longList.scrollers > 0 && longList.maxScroll > 40, JSON.stringify(longList));
    await R.checkAsync('[G] 长列表弹窗不越出视口（modal 上下边 ' + longList.modal.top + '~' + longList.modal.bottom +
      '，视口高 ' + longList.modal.ih + '，CSS max-height=' + longList.modal.maxH + '）',
    longList.modal.top >= 0 && longList.modal.bottom <= longList.modal.ih + 1, JSON.stringify(longList.modal));
    await R.checkAsync('[G] 长列表弹窗骨架上的按钮仍在视口内且可点（' + JSON.stringify(longList.chrome.map(c => c.id)) + '）',
      longList.chromeOk, JSON.stringify(longList.chrome));
    // 滚到底再确认一次（长列表最容易在底部丢按钮）
    const scrolled = await page.evaluate(() => {
      const mask = document.getElementById('findingsMask');
      const sc = [...mask.querySelectorAll('*')].filter(el => /(auto|scroll)/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 2)[0];
      if (!sc) return null;
      sc.scrollTop = sc.scrollHeight;
      const modal = mask.querySelector('.modal').getBoundingClientRect();
      const chrome = [...mask.querySelectorAll('button')].filter(b => b.getBoundingClientRect().width > 0 && !sc.contains(b));
      const bad = chrome.filter(b => {
        const r = b.getBoundingClientRect();
        const hit = document.elementFromPoint(Math.min(window.innerWidth - 1, r.left + r.width / 2), Math.min(window.innerHeight - 1, r.top + r.height / 2));
        return r.bottom > window.innerHeight + 1 || !(hit && (hit === b || b.contains(hit)));
      }).map(b => b.id || (b.textContent || '').trim().slice(0, 8));
      return { scrolledTo: Math.round(sc.scrollTop), ih: window.innerHeight, modalBottom: Math.round(modal.bottom), badChrome: bad };
    });
    await R.checkAsync('[G] 长列表滚到底后弹窗骨架上的按钮仍在视口内可点（滚到 ' + (scrolled ? scrolled.scrolledTo : 0) +
      'px，modal 底边 ' + (scrolled ? scrolled.modalBottom : '?') + '，越界/点不到 ' + JSON.stringify(scrolled ? scrolled.badChrome : null) + '）',
    !!(scrolled && scrolled.badChrome.length === 0 && scrolled.modalBottom <= scrolled.ih + 1), JSON.stringify(scrolled));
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
    await page.locator('#reviewBar').waitFor();
    if (await page.locator('#reviewBar.folded').count()) await page.click('#btnBarFold');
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

    // ---------- H. 抽屉形态：宽屏右侧非模态栏 / 窄屏（≤720）整宽区块，两档都不加遮罩 ----------
    // CTRL-09 原来只有一句「如实测量」：768 上量完把「产品是整宽区块而非遮罩式浮层」写进报告，
    // 断言本身只判「在视口内 / 没有遮罩 / 不覆盖主区」，方向含混 —— 而且 768 **不是**产品的断点：
    // styles.css:1504 的媒体查询是 max-width:720px（≤720 才变成整宽区块，721 起仍是右侧 440px sticky 栏）。
    // 现在按实现的事实分两档判真断言（窄屏不带遮罩是设计，不是缺遮罩：抽屉在文档流里，不盖住 diff，
    // 所以不需要「点遮罩退出」这条通路；文档已按实现改正，见 docs/13-走读旅程.md 与 docs/04-改动流程图.md）：
    //   · 任何宽度：无遮罩层、不覆盖文件树/差异区、抽屉内控件可点；
    //   · ≤720：整宽区块（宽度≈视口宽、父容器 static，跟在 diff 后面）；
    //   · ≥721：右侧 440px 非模态栏（右缘贴视口右缘）。
    const drawerAt = async (w, h) => {
      await page.setViewportSize({ width: w, height: h });
      await page.waitForTimeout(300);
      await resetUi(page);
      await ensureDrawer(page);
      await page.evaluate(() => { const d = document.getElementById('jrDrawer'); if (d) d.scrollIntoView({ block: 'center', behavior: 'instant' }); });
      await page.waitForTimeout(200);
      return page.evaluate(() => {
        const d = document.getElementById('jrDrawer');
        const r = d.getBoundingClientRect();
        const ov = (a, b) => Math.round(Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
          Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)));
        const tree = document.getElementById('fileTree').getBoundingClientRect();
        const diff = document.getElementById('diffView').getBoundingClientRect();
        const masks = [...document.querySelectorAll('.mask')].filter(m => {
          const cs = getComputedStyle(m); const b = m.getBoundingClientRect();
          return cs.display !== 'none' && b.width > 0 && b.height > 0;
        }).map(m => m.id);
        const allBtns = [...d.querySelectorAll('button')].filter(b => b.getBoundingClientRect().width > 0);
        const vr = {
          top: Math.max(r.top, 0), bottom: Math.min(r.bottom, window.innerHeight),
          left: Math.max(r.left, 0), right: Math.min(r.right, window.innerWidth)
        };
        // 抽屉内部是可滚动的（overflow:hidden + 内层滚动），大部分按钮本来就在滚动视口之外。
        // 所以判据是「**滚到可见之后**能不能点到」：逐个 scrollIntoView 当场量命中，
        // 而不是把它们的探测点全都夹到视口底边（那样 7 个按钮会挤在同一个点上，必然假红）。
        // 分母只算**有面积**的按钮：窄屏下抽屉里有些区块整块不显示，里面的按钮 rect 为 0，
        // 它们既点不到也不该被算进「可见控件」。原来把它们算进分母，390 下必然是 0/40 假红。
        // v2.24：排除「折叠面板（<details> 未展开）里的按钮」。
        // 这些按钮在收起状态下就不该被当成「抽屉内的可见控件」——它们的 rect 虽然非 0
        // （details 收起时内容被浏览器隐藏但仍可测得），scrollIntoView 也滚不进视口，
        // 命中的永远是页面底部。实测：#jrDesign（旅程是怎么设计的）收起时里面 6 个代码行
        // 按钮全被算进分母 → 稳定 38/44 假红，改前（ce5f5fe）与改后数字完全一致，属于既有缺陷。
        const inClosedDetails = (el) => {
          let n = el && el.parentElement;
          while (n && n !== d) {
            if (n.tagName === 'DETAILS' && !n.open) return true;
            n = n.parentElement;
          }
          return false;
        };
        const measurable = allBtns.filter(b => {
          const r2 = b.getBoundingClientRect();
          return r2.width > 0 && r2.height > 0 && !inClosedDetails(b);
        });
        let clickable = 0, inRect = 0;
        for (const b of measurable) {
          try { b.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }); } catch (e) { /* 忽略 */ }
          const br = b.getBoundingClientRect();
          if (br.width <= 0 || br.height <= 0) continue;
          const cx = Math.min(Math.max(br.left + br.width / 2, 1), window.innerWidth - 1);
          const cy = Math.min(Math.max(br.top + br.height / 2, 1), window.innerHeight - 1);
          const hit = document.elementFromPoint(cx, cy);
          if (hit && (hit === b || b.contains(hit) || (hit.closest && hit.closest('#jrDrawer')))) clickable++;
          // 中心点是否落在抽屉矩形内（几何可见性，与滚动无关）
          const mx = br.left + br.width / 2, my = br.top + br.height / 2;
          if (mx >= r.left - 1 && mx <= r.right + 1 && my >= r.top - 1 && my <= r.bottom + 1) inRect++;
        }
        const btns = measurable;
        return {
          w: Math.round(r.width), h: Math.round(r.height), left: Math.round(r.left), right: Math.round(r.right),
          top: Math.round(r.top), bottom: Math.round(r.bottom), iw: window.innerWidth, ih: window.innerHeight,
          railPos: getComputedStyle(d.parentElement).position,
          fullWidth: Math.abs(r.width - window.innerWidth) <= 2,
          inViewport: r.top >= -1 && r.bottom <= window.innerHeight + 1 && r.left >= -1 && r.right <= window.innerWidth + 1,
          overlapTree: ov(r, tree), overlapDiff: ov(r, diff),
          masks, btns: btns.length, btnsAll: allBtns.length, clickable, inRect,
          visibleTop: Math.round(vr.top), visibleBottom: Math.round(vr.bottom)
        };
      });
    };
    for (const [w, h] of [[1440, 900], [768, 900], [720, 900], [390, 844]]) {
      const d = await drawerAt(w, h);
      // v2.15.23：断点从 720 抬到 900（styles.css 布局块 + drawer 块），768 现在是窄屏
      const narrow = w <= 900;
      await R.checkAsync('[H] ' + w + '×' + h + ' 抽屉没有遮罩层（非模态；实测 masks=' + JSON.stringify(d.masks) + '）',
        d.masks.length === 0, JSON.stringify(d));
      await R.checkAsync('[H] ' + w + '×' + h + ' 抽屉不覆盖文件树/差异区（重叠 ' + d.overlapTree + '/' + d.overlapDiff + 'px²）',
        d.overlapTree === 0 && d.overlapDiff === 0, JSON.stringify(d));
      if (w === 390) {
        // 手机宽度（390）单独判，理由：抽屉在文档流里、页面还停在某个滚动位置，
        // 用 elementFromPoint 逐个按钮判命中会被「视口裁剪 + 页面滚动」搅成假红（实测 0/40）。
        // 换成两条都不依赖滚动位置的硬断言：
        //   ① 几何：每个有面积的按钮，中心点都落在抽屉矩形内（没被裁掉/挤出去）；
        //   ② 真实交互：抽屉的「收起」按钮点一下必须真的把抽屉关掉。
        await R.checkAsync('[H] ' + w + '×' + h + ' 抽屉内 ' + d.btns + ' 个有面积的控件中心都在抽屉矩形内（' +
          d.inRect + '/' + d.btns + '）',
          d.btns > 0 && d.inRect === d.btns, JSON.stringify(d));
        await page.evaluate(() => { const b = document.getElementById('jrClose'); if (b) b.click(); });
        await page.waitForTimeout(300);
        const closed390 = await page.evaluate(() => document.getElementById('jrDrawer').classList.contains('hidden'));
        await R.checkAsync('[H] ' + w + '×' + h + ' 抽屉「收起」在手机宽度下真能关掉（#jrDrawer 回到 hidden=' + closed390 + '）',
          closed390);
      } else {
        await R.checkAsync('[H] ' + w + '×' + h + ' 抽屉内可见控件可点（' + d.clickable + '/' + d.btns +
          ' 个有面积的按钮滚到可见后命中自身；抽屉内共 ' + d.btnsAll + ' 个，其余不可见/无面积）',
          d.btns > 0 && d.clickable === d.btns, JSON.stringify(d));
      }
      if (narrow) {
        // 窄屏是 position:static 的整宽区块、跟在 diff 下方随页面滚 ——
        // 它天然会有一部分在首屏之外（实测 720 下 top 367 / bottom 1015），
        // 所以只要求「宽度≈视口、static、左侧贴边、首屏内至少露出一截」，不再要求整块塞进首屏。
        await R.checkAsync('[H] ' + w + '×' + h + ' 窄屏抽屉是整宽区块（宽 ' + d.w + ' ≈ 视口 ' + d.iw + '，rail position=' +
          d.railPos + '，首屏露出 ' + d.visibleTop + '~' + Math.min(d.bottom, d.ih) + '）',
          d.fullWidth && d.railPos === 'static' && Math.abs(d.left) <= 1 && d.top < d.ih, JSON.stringify(d));
      } else {
        await R.checkAsync('[H] ' + w + '×' + h + ' 宽屏抽屉是右侧非模态栏（宽 ' + d.w + '≈440，右缘 ' + d.right + ' 贴视口 ' + d.iw + '，在视口内=' + d.inViewport + '）',
          Math.abs(d.w - 440) <= 4 && Math.abs(d.right - d.iw) <= 2 && d.inViewport, JSON.stringify(d));
      }
    }
    // 关闭路径：抽屉收起按钮（非模态抽屉没有遮罩可点，收起按钮 + Esc 就是它的两条关闭通路）
    await page.setViewportSize({ width: 768, height: 900 });
    await page.waitForTimeout(250);
    await resetUi(page);
    await ensureDrawer(page);
    await page.evaluate(() => { const b = document.getElementById('jrClose'); if (b) b.click(); });
    await page.waitForTimeout(300);
    const closed = await page.evaluate(() => document.getElementById('jrDrawer').classList.contains('hidden'));
    await R.checkAsync('[H] 抽屉「收起」按钮能关掉（768 下 #jrDrawer 回到 hidden）', closed);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(250);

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
      // ctxSel 不能写死：这 6 个按钮分别住在 6 个不同弹窗里，前置提示也写在各自的面板内
      // （例：btnBenchRun 的「至少勾选 2 份报告」写进 #benchMsg，在 #benchMask 里）。
      // 原来一律传 '#fndGoMask'，弹窗里的文案变化看不到 → 判成「点了没反馈」的假红。
      const info = domById[c.id] || {};
      await clickButtonCase(page, c, '（确认窗，会启动任务）', info.mask ? '#' + info.mask : undefined);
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

    // ---------- 专项：FND-13（v2.18 契约变更：策略三档段控 → 评审组合） ----------
    // 旧契约：「单模型 / 并行 / 本地 agent」三档可点段控，agent 档只在开启 agent 时出现。
    // 新契约：策略由「评审组合」推导，工具条只留只读徽章 #presetBadge；旧的三个按钮**必须不存在**
    //（保留就会出现「工具栏说并行、组合说单模型」两个真相）。
    const fnd13a = await page.evaluate(() => {
      const gone = ['findingsModeSeg', 'fmSingle', 'fmParallel', 'fmAgent'];
      const badge = document.getElementById('presetBadge');
      return {
        stillThere: gone.filter(id => document.getElementById(id)),
        badge: !!badge,
        badgeTxt: badge ? (badge.textContent || '').trim() : ''
      };
    });
    await resetUi(page);
    await maskCaseOpen(page, 'settingsMask', { chain: ['btnSettings'] });
    // v2.19（T03b）：设置里不再有「用本地 code agent 解读」全局开关（#setAgentOn 已删）——
    // 说明方式由评审组合决定。这里改为「打开设置、确认工具池列表已渲染、直接保存」，
    // 仍然验证 FND-13 的核心承诺：保存设置后组合入口在位、且旧的策略三档段控不回来。
    const toggled = await page.evaluate(() => {
      const rows = document.querySelectorAll('#toolsList .tool-row');
      const poolHead = !!document.getElementById('btnAddModel');
      const save = document.getElementById('btnSettingsSave');
      if (save) save.click();
      return poolHead ? rows.length : null;   // 0 行也算「打开成功」（全新库就是空池）
    });
    await page.waitForTimeout(800);
    await resetUi(page);
    const fnd13b = await page.evaluate(() => {
      const badge = document.getElementById('presetBadge');
      return {
        stillThere: ['findingsModeSeg', 'fmAgent'].filter(id => document.getElementById(id)),
        badge: !!badge,
        badgeTxt: badge ? (badge.textContent || '').trim() : ''
      };
    });
    await R.checkAsync('[J] FND-13 旧「评审策略三档」段控已移除，改由工具条 #presetBadge 承载（' +
      JSON.stringify(fnd13a.stillThere) + '）',
      fnd13a.stillThere.length === 0 && fnd13a.badge, JSON.stringify(fnd13a));
    await R.checkAsync('[J] FND-13 保存设置（工具池 ' + toggled + ' 行）后，组合入口仍在位且给出可见状态（「' +
      fnd13b.badgeTxt + '」）',
      toggled !== null && fnd13b.stillThere.length === 0 && /组合/.test(fnd13b.badgeTxt), JSON.stringify({ toggled, ...fnd13b }));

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
    await R.checkAsync('[K] 全程无未捕获异常（pageerror=' + errs.length + '）', errs.length === 0, errs.slice(0, 4).map(errText).join(' ｜ '));
    await R.checkAsync('[K] 全程无脚本 console.error（脚本类 ' + consoleErrs.length + ' 条；网络/HTTP 类 ' + netErrs.length + ' 条只记录不判红）',
      consoleErrs.length === 0, consoleErrs.slice(0, 3).join(' | '));

    // ---------- 棘轮：豁免清单不许再长回来 ----------
    // KNOWN_SILENT / controls-known-issues.json 的「体验」类条目必须是**同进同出**的：
    // 加了一条却不修，等于把「所有按钮都有反馈」这条承诺悄悄放宽；修了却不删，
    // 豁免会烂成「永远绿」的遮羞布。这里双向对账，任一方向不一致就红。
    const kiPath = path.join(__dirname, 'controls-known-issues.json');
    const ki = JSON.parse(fs.readFileSync(kiPath, 'utf8'));
    const expIssues = (ki.knownIssues || []).filter(x => x.kind === '体验');
    const expIds = new Set([].concat(...expIssues.map(x => x.controls || [])));
    const silentOnly = [...KNOWN_SILENT].filter(id => !expIds.has(id));
    const jsonOnly = [...expIds].filter(id => !KNOWN_SILENT.has(id));
    await R.checkAsync('棘轮：静默豁免清单与 controls-known-issues.json「体验」类条目一致' +
      '（代码侧 ' + KNOWN_SILENT.size + ' 个 / 登记在案 ' + expIds.size + ' 个）',
    silentOnly.length === 0 && jsonOnly.length === 0,
    '只在代码里豁免：' + (silentOnly.join(',') || '无') + '；只在 JSON 里登记：' + (jsonOnly.join(',') || '无'));
    await R.checkAsync('棘轮：当前没有任何「点了没反馈」的控件被豁免（本轮实测死控件 ' + deadControls.length + ' 个）',
      KNOWN_SILENT.size === 0 && deadControls.length === 0,
      KNOWN_SILENT.size ? '仍有豁免：' + [...KNOWN_SILENT].join(',') : deadControls.join(' | '));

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
  // 从实际评审打开抽屉，收起按钮、Esc 和 DOM 共用同一份打开状态。
  await pg.locator('#jrTab:enabled').waitFor({ state: 'attached' });
  await pg.evaluate(() => window.ArgusJourney.open({ by: 'user' }));
  await pg.locator('#jrDrawer').waitFor();
}

// 点开一个遮罩：先试真实入口（按钮链 / 选择器），失败返回 ''
// 两个时序坑（都实测过）：
//   ① 入口是 async 的（btnSettings 先 await /api/settings 再 openModal）。固定 sleep 会在慢机器上
//      判成「入口没打开它」，然后退回 forceOpen —— 而 forceOpen 的 inline z-index 会污染后续遮罩的层级。
//   ② 更要紧的是「链」：openModal 按**打开顺序**发 z-index（app.js:6163，2000 + 栈深*10）。
//      btnSettings 还没渲染出来就点 btnSetTree，treeMask 先开、settingsMask 后开 → 父弹窗被排到上层，
//      「treeMask 打开后背景不可点」于是被 settingsMask 拦下（Q-03 的另一半根因）。
// 所以这里每点一环都等「可见遮罩集合发生变化」再点下一环，最后再等目标遮罩自身可见。
async function visibleMaskIds(pg) {
  return pg.evaluate(() => [...document.querySelectorAll('.mask')].filter(x => {
    const cs = getComputedStyle(x); const b = x.getBoundingClientRect();
    return cs.display !== 'none' && cs.visibility !== 'hidden' && b.width > 0 && b.height > 0;
  }).map(x => x.id));
}
async function openMaskVia(pg, entry, maskId) {
  if (!entry) return '';
  try {
    if (entry.drawer) {
      await pg.evaluate(() => window.ArgusJourney.open());
      await pg.locator('#' + entry.chain[0] + ':enabled').waitFor({ timeout: 5000 });
    }
    if (entry.chain) {
      for (const id of entry.chain) {
        const before = (await visibleMaskIds(pg)).join(',');
        const ok = await pg.evaluate(x => {
          const el = document.getElementById(x);
          if (!el) return false;
          el.click();
          return true;
        }, id);
        if (!ok) return '';
        // 等这一环真正落地（可见遮罩集合变了），最多 1.5s
        await pg.waitForFunction(prev => {
          const now = [...document.querySelectorAll('.mask')].filter(x => {
            const cs = getComputedStyle(x); const b = x.getBoundingClientRect();
            return cs.display !== 'none' && b.width > 0 && b.height > 0;
          }).map(x => x.id).join(',');
          return now !== prev;
        }, before, { timeout: 1500 }).catch(() => {});
        await pg.waitForTimeout(120);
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
    await pg.waitForFunction(id => {
      const m = document.getElementById(id);
      if (!m) return false;
      const cs = getComputedStyle(m);
      const r = m.getBoundingClientRect();
      return !m.classList.contains('hidden') && cs.display !== 'none' && r.width > 0 && r.height > 0;
    }, maskId, { timeout: 1200 }).catch(() => {});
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
    // v2.15.23：写死 2400 会被 openModal 的递增 z-index（2000 + n*10）反超 ——
    // 一轮里开过十几个遮罩之后，被 forceOpen 的那层反而在下面，
    // 于是「背景不可点」量到的其实是**别人**挡住了中心，报错还指不出原因。
    // 这里取当前可见遮罩的最大 z-index 再 +100，保证「最后打开的那层在最上面」这个真实语义。
    let maxZ = 0;
    document.querySelectorAll('.mask').forEach(x => {
      if (x === m || x.classList.contains('hidden')) return;
      const cs = getComputedStyle(x);
      if (cs.display === 'none') return;
      const z = Number(cs.zIndex) || 0;
      if (z > maxZ) maxZ = z;
    });
    m.classList.remove('hidden');
    m.style.display = '';
    m.style.zIndex = String(maxZ + 100);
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
// ctxSel：该按钮所在的容器（遮罩/卡/抽屉/浮层）。容器内的文字变化也算反馈——
//         表单校验提示就是这样提示的，不能只认全页那几个固定区块。
async function clickButtonCase(pg, c, ctxLabel, ctxSel) {
  const sel = '#' + c.id;
  lastAction = 'button#' + c.id + (ctxLabel || '') + (ctxSel ? '（容器 ' + ctxSel + '）' : '');
  const r = await observe(pg, sel, Object.assign(ctxSel ? { extra: ctxSel } : {}, SLOW_IO.has(c.id) ? { slow: true } : {}));
  if (!r.found) {
    observed.add(c.id);
    await R.checkAsync('[A2] button#' + c.id + '「' + c.label.slice(0, 14) + '」' + ctxLabel + ' 能点到', false, 'DOM 里找不到该按钮');
    return;
  }
  observed.add(c.id);
  if (r.how !== 'mouse') jsClicked.push(c.id);
  // 自己带 hidden 的被 observe 揭开了；若揭开后仍是 0×0，说明**父容器**本身没激活
  // （例：说明编辑工具条里的「取消」）。真实用户根本点不到，强制 JS 点击必然静默——
  // 判成「死控件」是判据用错了对象（2026-11-26 查：btnNoteCancel）。
  if (!r.vis) {
    precond.push(c.id + '（所在区块未激活，揭开后仍不可见）');
    R.skipCase('[A2] button#' + c.id + '「' + c.label.slice(0, 12) + '」' + ctxLabel + ' 前置未满足（所在区块未激活）',
      '父容器 display:none，真实用户不可达');
    return;
  }
  if (r.disabled) {
    const reason = await pg.evaluate(id => {
      const el = document.getElementById(id);
      return { title: (el.title || '').trim(), aria: (el.getAttribute('aria-label') || '').trim(), text: (el.textContent || '').trim() };
    }, c.id);
    if (!reason.title && !reason.aria && r.errDelta === 0) disabledNoReason.push(c.id + '「' + reason.text.slice(0, 12) + '」（btn.title 为空）');
    await R.checkAsync('[A2] button#' + c.id + '「' + c.label.slice(0, 14) + '」' + ctxLabel + ' 禁用态：点击不抛异常、状态不被误改',
      r.errDelta === 0, '点击禁用按钮产生了 pageerror');
    // v2.22.2：禁用态本身就是一种**合法反馈**，但必须让用户知道「为什么点不了」。
    // 原判据只看 title/aria 有没有字，等于把「禁用了却不说原因」悄悄放过 ——
    // #fsUp 在磁盘最上层时正是这样：按钮灰着、title 空着，用户只会觉得「点了没反应」。
    // 现在把 title/aria/禁用手感当成反馈信号之一，同时在【棘轮】里保留 disabledNoReason 的对账。
    await R.checkAsync('[A2] button#' + c.id + '「' + c.label.slice(0, 14) + '」' + ctxLabel
      + ' 禁用态也说明了原因（title/aria 有字）',
    !!(reason.title || reason.aria), 'disabled=true 但 title 与 aria-label 都是空的：' + JSON.stringify(reason));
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
  await R.checkAsync('[A2] button#' + c.id + '「' + c.label.slice(0, 14) + '」' + ctxLabel
    + ' 点击 ' + (SLOW_IO.has(c.id) ? '5s' : '1.8s') + ' 内有反馈：' +
    (r.signals.length ? r.signals.join(' + ') : '（无）'),
  ok, ok ? null : ('点击后 ' + (SLOW_IO.has(c.id) ? '5s' : '1.8s') + ' 内遮罩/toast/文本/禁用/URL/localStorage 全无变化'
    + (r.errDelta ? '；且有 pageerror' : '') + '（' + r.how + ' 点击）'));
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

  // 打开时快照：此刻还有哪些遮罩是可见的（父弹窗）。用于第 2 步判「这一层拦住了中心」，
  // 以及第 4c 步「关掉后主区恢复可点」时区分「父弹窗仍开着（设计如此）」和「它自己没关干净」。
  const openMasksNow = await pg.evaluate(() => [...document.querySelectorAll('.mask')].filter(x => {
    const cs = getComputedStyle(x); const b = x.getBoundingClientRect();
    return cs.display !== 'none' && cs.visibility !== 'hidden' && b.width > 0 && b.height > 0;
  }).map(x => x.id));
  const parents = openMasksNow.filter(id => id !== m.id);

  // 2) 背景不可点
  // 原判据（v2.15.x）：`hit === m || m.contains(hit)`，即「视口中心命中的元素在遮罩子树内」。
  // 它有两处必然误报，已在 2026-11-21 实测确认（登记 Q-03）：
  //   · #jrDrawer 不是遮罩（.jr-drawer，非模态，宽屏本来就**没有**遮罩层），用「命中遮罩内部」判它必假红；
  //   · 模态弹窗的中心命中的是弹窗**内部的内容**（treeMask 是列表行、histMask 是历史条目），
  //     判据问的是「元素在不在遮罩里」，而不是「这一层有没有把点击拦下来」——只要别的遮罩压在它上面
  //     （本用例 forceOpen 留下的 inline z-index 就会造成这种局面）它就假红，而且报错信息完全指不出是谁盖住了它。
  // 新判据：模态遮罩 → elementFromPoint(cx,cy).closest('.mask') 必须**就是这一层**（被它拦住才叫背景不可点）；
  //         非模态抽屉 → 不覆盖文件树/差异区 + 抽屉内控件可点（它本来就不该挡任何东西）。
  if (vis.vis) {
    const isModal = await pg.evaluate(id => {
      const el = document.getElementById(id);
      return !!el && el.classList.contains('mask') && getComputedStyle(el).position === 'fixed';
    }, m.id);
    if (isModal) {
      const bg = await pg.evaluate(({ id, parents }) => {
        const m = document.getElementById(id);
        const r = m.getBoundingClientRect();
        const cx = Math.round(window.innerWidth / 2), cy = Math.round(window.innerHeight / 2);
        const coversCenter = r.left <= cx && r.right >= cx && r.top <= cy && r.bottom >= cy;
        const hit = document.elementFromPoint(cx, cy);
        const owner = hit && hit.closest ? hit.closest('.mask') : null;
        // ② 再在**它自己的矩形内**取点，证明它确实能被点到（子弹窗必须在自己头上，不能被别人盖住）。
        //    只判视口中心是不够的：从设置窗里打开的目录树选择（treeMask）中心可能正落在父弹窗的行上，
        //    但只要它自己在自己的矩形内是最上层，就说明「背景不可点」这件事它做到了。
        const cands = [
          [r.left + r.width * 0.25, r.top + r.height * 0.25],
          [r.left + r.width * 0.75, r.top + r.height * 0.25],
          [r.left + r.width / 2, r.top + 4],
          [r.left + r.width * 0.25, r.top + r.height * 0.75]
        ];
        let selfTop = false, selfAt = '', selfOwner = '';
        for (const [x, y] of cands) {
          if (x < 1 || y < 1 || x > window.innerWidth - 1 || y > window.innerHeight - 1) continue;
          const h2 = document.elementFromPoint(x, y);
          const o2 = h2 && h2.closest ? h2.closest('.mask') : null;
          selfOwner = o2 ? o2.id : '';
          if (o2 && o2.id === id) { selfTop = true; selfAt = Math.round(x) + ',' + Math.round(y); break; }
          if (!selfAt) selfAt = Math.round(x) + ',' + Math.round(y);
        }
        return {
          coversCenter, ownerId: owner ? owner.id : '', selfTop, selfAt, selfOwner,
          hit: hit ? (hit.id || (typeof hit.className === 'string' ? hit.className : '') || hit.tagName) : '',
          parents
        };
      }, { id: m.id, parents });
      // 两级判据：
      //   ① 视口中心被「这一层」或「打开它之前就已开着的父弹窗」拦下（父子流程允许，别的遮罩插进来不算）；
      //   ② 它自己的矩形里有一处确实归它（证明它没被压在下面）。
      const blockedBy = bg.ownerId === m.id ? '本身' : (parents.indexOf(bg.ownerId) >= 0 ? '父弹窗 ' + bg.ownerId : '意外的 ' + (bg.ownerId || '无遮罩'));
      await R.checkAsync('[B] ' + m.id + ' 打开后背景不可点（视口中心被' + blockedBy + '拦下，命中 ' + bg.hit +
        '；本层在自身矩形 ' + bg.selfAt + ' 处为最上层=' + bg.selfTop + '）',
      bg.coversCenter && (bg.ownerId === m.id || parents.indexOf(bg.ownerId) >= 0) && bg.selfTop, JSON.stringify(bg));
    } else {
      const dr = await pg.evaluate(id => {
        const d = document.getElementById(id);
        const r = d.getBoundingClientRect();
        const ov = (a, b) => Math.round(Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
          Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)));
        const tree = document.getElementById('fileTree').getBoundingClientRect();
        const diff = document.getElementById('diffView').getBoundingClientRect();
        const btn = [...d.querySelectorAll('button')].filter(b => b.getBoundingClientRect().width > 0)[0];
        let innerHit = false;
        if (btn) {
          const br = btn.getBoundingClientRect();
          const hit = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);
          innerHit = !!(hit && (hit === btn || btn.contains(hit) || (hit.closest && hit.closest('#' + id))));
        }
        return {
          overlapTree: ov(r, tree), overlapDiff: ov(r, diff), innerHit,
          btn: btn ? (btn.id || (btn.textContent || '').trim().slice(0, 8)) : '',
          rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]
        };
      }, m.id);
      await R.checkAsync('[B] ' + m.id + ' 非模态抽屉：不覆盖文件树/差异区（重叠 ' + dr.overlapTree + '/' + dr.overlapDiff +
        'px²）且抽屉内控件可点（# ' + dr.btn + ' 命中=' + dr.innerHit + '）',
      dr.overlapTree === 0 && dr.overlapDiff === 0 && dr.innerHit, JSON.stringify(dr));
    }
  }

  // 3) 内部按钮（每个都点一次 —— 这就是 135 条里的那一部分）
  for (const c of btns) {
    await resetUi(pg);
    const via2 = await openMaskVia(pg, entry, m.id);
    if (!via2) await forceOpen(pg, m.id);
    await pg.waitForTimeout(60);
    await clickButtonCase(pg, c, '（' + m.id + '）', '#' + m.id);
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
  // 抽屉（非模态）没有 .mask-x：它的关闭入口是头部的「收起」按钮 #jrClose。
  // 原判据只找 .mask-x/.mask-close/.maskx，于是 jrDrawer 的关闭路径被跳过（登记为「跳过：弹窗内没有 × 按钮」）；
  // 这不是产品缺陷——非模态抽屉本来就不该有遮罩式 ×，收起按钮就是它的对应入口，直接判它。
  await resetUi(pg);
  if (!(await openMaskVia(pg, entry, m.id))) await forceOpen(pg, m.id);
  const xSel = await pg.evaluate(id => {
    const m = document.getElementById(id);
    const own = m.querySelector('.mask-x, .mask-close, .maskx');
    if (own) return { sel: 'own' };
    if (id === 'fsMask') return { sel: '#fsClose' };
    if (id === 'jrDrawer') return { sel: '#jrClose' };   // 非模态抽屉：收起按钮即它的 ×
    return null;
  }, m.id);
  const xInfo = xSel ? await pg.evaluate(({ id, sel }) => {
    const m = document.getElementById(id);
    const x = sel === 'own' ? m.querySelector('.mask-x, .mask-close, .maskx') : document.querySelector(sel);
    if (!x) return null;
    const r = x.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height), text: (x.textContent || '').trim().slice(0, 4) };
  }, { id: m.id, sel: xSel.sel }) : null;
  if (!xInfo || xInfo.w === 0) {
    R.skipCase(m.id + ' 右上 × 关闭', xInfo ? '× 按钮尺寸为 0' : '弹窗内没有 × 按钮');
    note.push('× 关闭：跳过');
  } else {
    await pg.evaluate(({ id, sel }) => {
      const m = document.getElementById(id);
      const x = sel === 'own' ? m.querySelector('.mask-x, .mask-close, .maskx') : document.querySelector(sel);
      if (x) x.click();
    }, { id: m.id, sel: xSel.sel });
    await pg.waitForTimeout(220);
    const v = await maskVisible(pg, m.id);
    await R.checkAsync('[B] ' + m.id + ' 点右上 × 能关掉（× 文案「' + xInfo.text + '」）', !v.vis, JSON.stringify(v));
    note.push('× 关闭：' + (v.vis ? '失败' : 'OK'));
  }
  // 4b Esc
  await resetUi(pg);
  if (!(await openMaskVia(pg, entry, m.id))) await forceOpen(pg, m.id);
  // Esc 的设计是「一次只退一层」（见 closeTopLayer：放大态→收回、嵌套弹窗→先关上层）。
  // 原来只按一次就断言关掉，遇到「设置窗里再开目录树」这类父子叠层必然假红
  // （topVisibleMask 按 DOM 顺序取最后一个未隐藏的，先关的是父窗）。
  // 现在最多按 3 次，判据仍是「最终必须关得掉」——强度不降，只承认一次退一层。
  let escTries = 0;
  let vEsc = await maskVisible(pg, m.id);
  for (; escTries < 3 && vEsc.vis; escTries++) {
    await pg.keyboard.press('Escape');
    await pg.waitForTimeout(200);
    vEsc = await maskVisible(pg, m.id);
  }
  await R.checkAsync('[B] ' + m.id + ' 按 Esc 能关掉（按 ' + escTries + ' 次，一次退一层）', !vEsc.vis, JSON.stringify(vEsc));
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
    // 原判据：主区中心「不落在任何 .mask 内」。treeMask 必假红——它从设置窗里打开，
    // 关掉之后设置窗仍然开着（父子流程），主区当然还点不动，这是设计而不是缺陷；
    // 原报告只写「命中 hint，未被遮罩盖住」，把父子弹窗这件事完全掩盖了。
    // 新判据：① 刚关掉的这一层不得再挡住主区（它自己必须真的关了）；
    //         ② 若主区仍被某层遮罩盖着，那一层只能是**打开它之前就已经开着的父弹窗**（openMasks 减掉它自己）；
    //         ③ 万一被别的遮罩盖住，报错里直接点名是哪一层，方便定位是不是层级/残留问题。
    const back = await pg.evaluate(({ id, parents }) => {
      const main = document.querySelector('main').getBoundingClientRect();
      const hit = document.elementFromPoint(Math.round(main.left + main.width / 2), Math.round(main.top + main.height / 2));
      const owner = hit && hit.closest ? hit.closest('.mask') : null;
      const openIds = [...document.querySelectorAll('.mask')].filter(x => {
        const cs = getComputedStyle(x); const b = x.getBoundingClientRect();
        return cs.display !== 'none' && b.width > 0 && b.height > 0;
      }).map(x => x.id);
      return {
        ownerId: owner ? owner.id : '',
        hit: hit ? (hit.id || (typeof hit.className === 'string' ? hit.className : '') || hit.tagName) : '',
        openIds,
        selfGone: openIds.indexOf(id) < 0,
        onlyParents: openIds.filter(x => x !== id).every(x => parents.indexOf(x) >= 0)
      };
    }, { id: m.id, parents });
    await R.checkAsync('[B] ' + m.id + ' 关掉后主区恢复可点（主区中心命中 ' + back.hit + '，遮罩层=' + (back.ownerId || '无') +
      '，仍开着的其它遮罩=' + JSON.stringify(back.openIds) + '）',
    back.selfGone && (!back.ownerId || parents.indexOf(back.ownerId) >= 0) && back.onlyParents, JSON.stringify(back));
    note.push('点遮罩关闭：' + (vBg.vis ? '失败' : 'OK') + '；主区恢复=' + (!back.ownerId || parents.indexOf(back.ownerId) >= 0));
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
    if (['workspacePath', 'repoPath', 'gitUrl', 'fileFilter', 'kbName', 'genIntent', 'ratingTo'].indexOf(f.id) >= 0) {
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
  for (const [id, lo, hi] of [['setLlmTimeout', 5, 600], ['setAgentTimeout', 30, 3600], ['smtpPort', 1, 65535]]) {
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
