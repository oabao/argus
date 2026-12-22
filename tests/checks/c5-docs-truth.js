// tests/checks/c5-docs-truth.js —— 使用文档 ↔ 代码一致性（**以代码为真源**，反过来查文档）
//
// 为什么需要这组用例：`app/test/docs_check.js` 的 242 项全是「手写关键词数组 +
// 断言某个词在某篇文档里出现过」，它一次都没读过代码。于是有三种绿灯假象：
//   1) 按钮改名 / 入口挪走，文档还写着老名字 —— 关键词照样命中；
//   2) 上限从 5 改成 8、默认值改了 —— 文档数字错了也照样命中；
//   3) 文档写了一个早就不存在的接口 —— 关键词命中就算过。
// 用户的要求是「文档以代码为主，每次开发完都要更新，而不是用文档反推」。
// 所以这里所有断言的方向都反过来：**从 md 里抽出「文档承诺了什么」，再去代码里核对它还在不在、数字还对不对。**
// 文档写坏了这里会红；代码改好了文档没跟上，这里也会红（第 5 节专门查这个）。
//
// 纯静态分析：只读 md / index.html / app.js / src，不起实例、零 npm 依赖、不做任何写入。
// 只在「确实无法映射到代码」的地方用白名单，每条白名单都必须写清理由（见 UI_NAME_WHITELIST 等）。
'use strict';
const { createRunner } = require('../lib/harness');
const inv = require('../lib/inventory');

const R = createRunner('文档真值审计（文档 ↔ 代码，以代码为真源）');
R.begin();

// ---------- 通用工具 ----------
const stripTags = (s) => String(s).replace(/<[^>]*>/g, ' ');
const norm = (s) => stripTags(s).replace(/\s+/g, ' ').trim();
// 从文本里取第一个匹配数字；取不到返回 null（断言里会明确说「文档没写」而不是静默通过）
function num(re, text) {
  const m = re.exec(String(text || ''));
  return m ? Number(m[1]) : null;
}
function nums(re, text) {
  const m = re.exec(String(text || ''));
  return m ? m.slice(1).map(x => Number(x)) : null;
}
// 只允许数字与四则运算（代码里写的是 2 * 1024 * 1024 这种表达式，直接算出来才叫「动态读」）
function evalNum(expr) {
  const s = String(expr == null ? '' : expr).replace(/[\s_]/g, '');
  if (!/^[\d*+\-/()]+$/.test(s)) return null;
  try {
    const v = Function('"use strict";return (' + s + ')')();
    return Number.isFinite(v) ? v : null;
  } catch (e) { return null; }
}
const countOf = (needle, text) => String(text).split(needle).length - 1;

const docs = inv.docs();
const docOf = (file) => (docs.find(d => d.file === file) || { text: '' }).text;
const allDocText = docs.map(d => d.text).join('\n');

// 界面文案语料的三个来源（都属「界面」，一起算真源）：
//   index.html  —— 静态按钮/标签（**先去掉 HTML 标签**，否则「显示仓库<b>全部</b>目录」这种带 <b> 的文案永远匹配不上）
//   app.js      —— 前端动态文案（toast / 确认窗 / 空状态）
//   flowchart.js —— 流程图页是自包含 HTML，抽屉的按钮与提示语全在这个文件里生成
//   docs.html   —— 文档页自身的导航文案
const UI_CORPUS = [
  norm(inv.read('app/public/index.html')),
  // 再收一份「标签直接删掉、不留空格」的版本：`显示仓库<b>全部</b>目录` 这种行内加粗，
  // 用空格替换标签会得到「显示仓库 全部 目录」，按钮的真实文案就被拆散了（判据会误报）。
  String(inv.read('app/public/index.html')).replace(/<[^>]*>/g, ''),
  inv.read('app/public/app.js'),
  inv.read('app/src/engine/flowchart.js'),
  inv.read('app/public/docs.html'),
  inv.read('app/public/preview.js'),
  // v2.24：独立总览页（v2.22 新增）也是「界面」。以前不在语料里，
  // 导致文档写「完成度」「退化步骤」这类只存在于总览页的叫法时被判成「界面上没有」——
  // 判断错的是语料范围，不是文档。
  inv.read('app/public/journey-overview.html')
].join('\n');

// ---------- 白名单（每条必须写理由，禁止「糊过去」） ----------
// v2.15.53：原有一条 'base 分支' 的豁免（当时文档写「选择 base 分支」，而界面标签是「基准分支（base）」）。
// 现在 01/02 改成「确认 base / target 分支」并写明默认值口径，不再触发控件名抽取，故移除该条。
const UI_NAME_WHITELIST = {};
const NAV_WHITELIST = {
  '深色': '主题按钮文案随状态在「深色 / 浅色」之间翻转，且属于个人偏好开关、不是功能入口；要求文档逐字写按钮文案会把每次文案微调变成文档红'
};
// v2.19（T03b）：设置页从四块改成三块（模型与 Agent / 评审组合 / 高级），
// 原来的「其他」分组已被拆走（跳过目录 → 确认窗、日志 → 高级），故白名单清空。
const SEC_WHITELIST = {};
// 文档语料里本来就会出现、但不该按「配置项」校验的 token（由命名空间过滤自动筛掉，这里只留需要解释的）
const CONFIG_WHITELIST = {
  'agentOptions.bare': '这是本地 agent CLI 的参数形态（`--allowedTools=` / bare 开关），不是 config.yaml 的键；正确真源是 agent 桥接参数列表，不属配置项校验范围'
};

// ============================================================
// 1. 文档提到的按钮 / 入口名，代码里真的存在
// ------------------------------------------------------------
// 抓取方式：md 里 **加粗** 或 「直角引号」包起来的短词（≤12 字），且**紧跟在一个操作动词后面**
// （点 / 点击 / 勾选 / 填 / 选择 / 打开 / 出现…）——这一类几乎必然是界面入口名。
// 过滤：含标点、含数字、含「不是 / 不会 / 可以 / 已经 / 了」等叙述词的短语一律不当控件名。
// 断言名写成「文档 X 提到的「Y」在界面存在」，便于逐条复核。
// ============================================================
const BAD_IN_LABEL = /[。，、；：！？…「」（）()《》:*`"'<>\d%+→←↑↓·|~～\/\\]/;
const PROSE_WORD = /(不是|不会|没有|不再|可以|应该|必须|可能|已经|仍然|只是|等于|变成|会|要|需|了|吧|吗|呢)/;
const UI_VERB = /(点击|点开|点|勾选|勾|填|选择|选|按|打开|进入|切到|出现|显示|标为|名为)\s*$/;

const uiRefs = [];
for (const d of docs) {
  const seen = new Set();
  const re = /(\*\*([^*\n]{1,20})\*\*)|(「([^」\n]{1,20})」)/g;
  let m;
  while ((m = re.exec(d.text))) {
    const word = (m[2] || m[4] || '').trim();
    if (word.length < 2 || word.length > 12) continue;
    if (BAD_IN_LABEL.test(word) || PROSE_WORD.test(word)) continue;
    const before = d.text.slice(Math.max(0, m.index - 14), m.index).replace(/\*\*/g, '');
    if (!UI_VERB.test(before)) continue;
    if (seen.has(word)) continue;
    seen.add(word);
    uiRefs.push({ file: d.file, word });
  }
}
R.check(`文档里的界面入口名被抽到（共 ${uiRefs.length} 条，分布在 ${new Set(uiRefs.map(r => r.file)).size} 篇）`,
  uiRefs.length >= 30, '抽取规则失效（少于 30 条说明 md 的加粗/引号写法变了）');

let uiMissing = 0;
for (const ref of uiRefs) {
  const wl = UI_NAME_WHITELIST[ref.word];
  const exists = UI_CORPUS.includes(ref.word);
  if (wl) {
    R.check(`文档 ${ref.file} 提到的「${ref.word}」在界面存在（白名单：${wl}）`, true);
    continue;
  }
  if (!exists) uiMissing++;
  R.check(`文档 ${ref.file} 提到的「${ref.word}」在界面存在`, exists,
    exists ? '' : `index.html / app.js / flowchart.js 里找不到「${ref.word}」——文档写了界面上没有的名字`);
}
for (const k of Object.keys(UI_NAME_WHITELIST)) {
  const still = uiRefs.some(r => r.word === k);
  R.check(`界面文案白名单条目「${k}」仍然有效（文档里还在用，才需要白名单）`, still,
    still ? '' : '文档已经不这么写了，把这条白名单删掉');
}

// ============================================================
// 2. 文档提到的接口，后端真的有
// ------------------------------------------------------------
// 从 md 抓 `/api/...`（含 query 与路径参数写法），规范化后必须命中 routes().exact
// 或某个 dynamicPrefixes 前缀。文档写了一个不存在的接口 = 用户照着文档调不通。
// ============================================================
const routes = inv.routes();
const exactPaths = new Set(routes.exact.map(r => r.path));
const pathExists = (p) => exactPaths.has(p) || routes.dynamicPrefixes.some(pre => p.startsWith(pre));

const apiRefs = new Map();
for (const d of docs) {
  const re = /\/api\/[A-Za-z0-9_/{}$.\-]*[A-Za-z0-9_}$]/g;
  let m;
  while ((m = re.exec(d.text))) {
    const p = m[0].replace(/[.,;:）)`]+$/, '').split('?')[0];
    if (!p || p === '/api/') continue;
    if (!apiRefs.has(p)) apiRefs.set(p, new Set());
    apiRefs.get(p).add(d.file);
  }
}
// 模型服务端点的 Base URL 示例（`/api/paas/v4`）不是本平台的接口，按前缀口径它当然不在路由表里
const API_WHITELIST = {
  '/api/paas/v4': '这是「模型 Base URL」示例（OpenAI 兼容端点路径），不是本平台的接口，不该进路由表比对'
};
let apiChecked = 0;
for (const [p, files] of [...apiRefs.entries()].sort()) {
  const who = [...files].join('、');
  if (API_WHITELIST[p]) {
    R.check(`文档 ${who} 提到的接口 ${p} 后端存在（白名单：${API_WHITELIST[p]}）`, true);
    continue;
  }
  apiChecked++;
  R.check(`文档 ${who} 提到的接口 ${p} 后端存在（路由表 ${routes.exact.length} 条）`, pathExists(p),
    pathExists(p) ? '' : `app/src/http/api.js 里没有 ${p}（也没有匹配的前缀）`);
}
R.check(`文档里抽到 ${apiChecked} 个平台接口路径（≥5 才算真查过）`, apiChecked >= 5, '抽取规则失效');

// ============================================================
// 3. 文档提到的配置项，配置里真的有
// ------------------------------------------------------------
// 配置路径树从 config.yaml 现算（**注释掉的默认项也算**——config.yaml 的设计就是「只写要改的」，
// 大部分键以注释形式给出默认值；只看未注释行会把 auth.enabled 这类真键判成不存在）。
// 缩进按「键名绝对列 - 2（若整行被 # 注释）」还原：`# auth:` 的 auth 在 0 层，`#   enabled` 在 1 层。
// ============================================================
function configPaths(text) {
  const out = new Set();
  const stack = [];
  for (const raw of String(text || '').split('\n')) {
    const m = /^([ \t]*)(?:#\s*)?([A-Za-z0-9_]+)\s*:/.exec(raw);
    if (!m) continue;
    const commented = /^[ \t]*#/.test(raw);
    const keyCol = m[0].length - m[2].length;
    const eff = Math.max(0, commented ? keyCol - 2 : keyCol);
    const depth = Math.floor(eff / 2);
    stack[depth] = m[2];
    stack.length = depth + 1;
    out.add(stack.slice(0, depth + 1).join('.'));
  }
  return out;
}
const cfgSrc = inv.read('app/config.yaml');
const cfgPaths = configPaths(cfgSrc);
const cfgRoots = new Set([...cfgPaths].map(p => p.split('.')[0]));
const cfgKeyList = inv.configKeys();

const cfgRefs = new Map();
for (const d of docs) {
  const add = (k) => { if (!cfgRefs.has(k)) cfgRefs.set(k, new Set()); cfgRefs.get(k).add(d.file); };
  let m;
  // 反引号里的点号路径（可带 `: 值` 尾巴，如 `security.allowOutsideCodeDir: true`）
  const re = /`([^`\n]{1,60})`/g;
  while ((m = re.exec(d.text))) {
    const k = /^([a-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+)\s*(?::.*)?$/.exec(m[1].trim());
    if (k && cfgRoots.has(k[1].split('.')[0])) add(k[1]);
  }
  // yaml 代码块（`auth:\n  cookieName: x`）按缩进还原成路径
  for (const block of (d.text.match(/```ya?ml\n([\s\S]*?)```/g) || [])) {
    const st = [];
    for (const raw of block.split('\n')) {
      const mm = /^(\s*)([A-Za-z0-9_]+)\s*:/.exec(raw);
      if (!mm) continue;
      const depth = Math.floor(mm[1].length / 2);
      st[depth] = mm[2];
      st.length = depth + 1;
      const p = st.slice(0, depth + 1).join('.');
      if (cfgRoots.has(p.split('.')[0])) add(p);
    }
  }
}
let cfgChecked = 0;
for (const [k, files] of [...cfgRefs.entries()].sort()) {
  const who = [...files].join('、');
  if (CONFIG_WHITELIST[k]) {
    R.check(`文档 ${who} 提到的配置项 ${k} 在配置里存在（白名单：${CONFIG_WHITELIST[k]}）`, true);
    continue;
  }
  cfgChecked++;
  // 文档可能只写相对路径（autoReview.mode 之于 gitlab.autoReview.mode），按后缀匹配
  const hit = cfgPaths.has(k) || [...cfgPaths].some(p => p.endsWith('.' + k));
  R.check(`文档 ${who} 提到的配置项 ${k} 在配置里存在（config.yaml ${cfgPaths.size} 个键路径）`, hit,
    hit ? '' : `config.yaml 里没有 ${k}（含注释默认项）；configKeys() 只有 ${cfgKeyList.length} 个未注释键`);
}
R.check(`文档里抽到 ${cfgChecked} 个配置路径（≥8 才算真查过）`, cfgChecked >= 8, '抽取规则失效');

// ============================================================
// 4. 数字口径必须与代码常量相等（两边都动态读，禁止硬编码期望值）
// ------------------------------------------------------------
// 每条 = 一条「文档承诺」，两边各自用正则从文件里取数：
//   文档侧：从对应 md 的那一句话里取数（取不到 → 红，说明承诺被删/改写）
//   代码侧：从源码常量/表达式中取数（2 * 1024 * 1024 这种表达式按四则运算算出来）
// 断言名把两边的实测值都写出来，复核时不用再翻文件。
// ============================================================
const S = {
  auth: inv.read('app/src/core/auth.js'),
  api: inv.read('app/src/http/api.js'),
  journey: inv.read('app/src/engine/journey.js'),
  flowchart: inv.read('app/src/engine/flowchart.js'),
  intent: inv.read('app/src/engine/intent.js'),
  kbsource: inv.read('app/src/engine/kbsource.js'),
  agent: inv.read('app/src/engine/agent.js'),
  appjs: inv.read('app/public/app.js')
};
// 流程图抽屉的搜索处理块（≥2 字符 + 250ms 去抖都在这里，整块取出来再取数，避免撞到别处的 250）
const SEARCH_BLOCK = (/searchEl\.addEventListener\('input'[\s\S]{0,800}?\n  \}\);/.exec(S.flowchart) || [''])[0];

const NUM_CLAIMS = [
  // ---- AUTH-04：会话有效期 ----
  { id: 'AUTH-04', name: '会话有效期（天）', doc: { file: '09-团队与权限.md', re: /有效期\s*(\d+)\s*天/ },
    code: { file: 'app/src/core/auth.js', re: /Date\.now\(\)\s*\+\s*(\d+)\s*\*\s*864e5/, unit: 1 } },

  // ---- KB-05：知识库四件套（06 篇是主口径，11 篇是排查篇复述同一口径）----
  { id: 'KB-05', name: '知识库单分支篇数上限', doc: { file: '06-协作与知识库.md', re: /单分支上限[^\n]*?(\d+)\s*篇/ },
    code: { file: 'app/src/engine/kbsource.js', re: /FILES_MAX\s*=\s*([\d\s*]+);/, unit: 1 } },
  { id: 'KB-05', name: '知识库单分支合计体积（MB）', doc: { file: '06-协作与知识库.md', re: /单分支上限[^\n]*?\/\s*(\d+)\s*MB/ },
    code: { file: 'app/src/engine/kbsource.js', re: /TOTAL_MAX\s*=\s*([\d\s*]+);/, unit: 1024 * 1024 } },
  { id: 'KB-05', name: '知识库单篇体积（KB）', doc: { file: '06-协作与知识库.md', re: /单篇\s*(\d+)\s*KB/ },
    code: { file: 'app/src/engine/kbsource.js', re: /FILE_MAX\s*=\s*([\d\s*]+);/, unit: 1024 } },
  { id: 'KB-05', name: '知识库单仓库来源上限', doc: { file: '06-协作与知识库.md', re: /最多\s*(\d+)\s*个来源/ },
    code: { file: 'app/src/engine/kbsource.js', re: /SOURCES_MAX\s*=\s*([\d\s*]+);/, unit: 1 } },
  { id: 'KB-05', name: '知识库单分支篇数（排查篇复述）', doc: { file: '11-常见问题排查.md', re: /单分支\s*(\d+)\s*篇/ },
    code: { file: 'app/src/engine/kbsource.js', re: /FILES_MAX\s*=\s*([\d\s*]+);/, unit: 1 } },
  { id: 'KB-05', name: '知识库单分支合计体积（排查篇复述，MB）', doc: { file: '11-常见问题排查.md', re: /单分支\s*\d+\s*篇\s*\/\s*(\d+)\s*MB/ },
    code: { file: 'app/src/engine/kbsource.js', re: /TOTAL_MAX\s*=\s*([\d\s*]+);/, unit: 1024 * 1024 } },
  { id: 'KB-05', name: '知识库单篇体积（排查篇复述，KB）', doc: { file: '11-常见问题排查.md', re: /单篇\s*(\d+)\s*KB/ },
    code: { file: 'app/src/engine/kbsource.js', re: /FILE_MAX\s*=\s*([\d\s*]+);/, unit: 1024 } },
  { id: 'KB-05', name: '知识库来源上限（排查篇复述）', doc: { file: '11-常见问题排查.md', re: /最多\s*(\d+)\s*个\s*git\s*来源/ },
    code: { file: 'app/src/engine/kbsource.js', re: /SOURCES_MAX\s*=\s*([\d\s*]+);/, unit: 1 } },

  // ---- EXP-12：本次改动背景 ----
  { id: 'EXP-12', name: '背景原样注入的字数上限', doc: { file: '03-AI说明.md', re: /≤\s*(\d+)\s*字\*\*：原样作为背景注入/ },
    code: { file: 'app/src/engine/intent.js', re: /INTENT_LIMIT\s*=\s*([\d\s*]+);/, unit: 1 } },
  { id: 'EXP-12', name: '背景提炼要点后的目标字数（提示词口径）', doc: { file: '03-AI说明.md', re: /≤(\d+)\s*字）再注入/ },
    code: { file: 'app/src/engine/intent.js', re: /总长不超过\s*(\d+)\s*字/, unit: 1 } },

  // ---- FLOW-04/05/06：改动流程图 + 代码抽屉 ----
  { id: 'FLOW-04', name: '流程图每侧节点上限', doc: { file: '04-改动流程图.md', re: /每侧最多画\s*(\d+)\s*个/ },
    code: { file: 'app/src/engine/flowchart.js', re: /FC_MAX_PER_SIDE\s*=\s*([\d\s*]+);/, unit: 1 } },
  { id: 'FLOW-05', name: '抽屉全文一次上下各取行数（后端窗口）', doc: { file: '04-改动流程图.md', re: /上下各取\s*(\d+)\s*行/ },
    code: { file: 'app/src/http/api.js', re: /CODE_FULL_SPAN\s*=\s*([\d\s*]+);/, unit: 1 } },
  { id: 'FLOW-05', name: '抽屉全文一次上下各取行数（前端 SPAN）', doc: { file: '04-改动流程图.md', re: /上下各取\s*(\d+)\s*行/ },
    code: { file: 'app/src/engine/flowchart.js', re: /var SPAN\s*=\s*([\d\s*]+);/, unit: 1 } },
  { id: 'FLOW-05', name: '抽屉全文首屏行数（= 上下各 N 行 + 1）', doc: { file: '04-改动流程图.md', re: /首屏最多约\s*(\d+)\s*行/ },
    code: { file: 'app/src/http/api.js', re: /CODE_FULL_SPAN\s*=\s*([\d\s*]+);/, unit: 1, expr: (v) => v * 2 + 1 } },
  { id: 'FLOW-06', name: '抽屉搜索最小字符数', doc: { file: '04-改动流程图.md', re: /输入\s*≥\s*(\d+)\s*个字符/ },
    code: { block: SEARCH_BLOCK, file: 'app/src/engine/flowchart.js', re: /v\.length\s*<\s*(\d+)/, unit: 1 } },
  { id: 'FLOW-06', name: '抽屉搜索去抖毫秒', doc: { file: '04-改动流程图.md', re: /停顿\s*(\d+)\s*ms/ },
    code: { block: SEARCH_BLOCK, file: 'app/src/engine/flowchart.js', re: /\}\s*,\s*(\d+)\s*\)\s*\)?;/, unit: 1 } },

  // ---- JR-03：旅程骨架分批 ----
  { id: 'JR-03', name: '旅程骨架分批阈值（超过即拆两段）', doc: { file: '13-走读旅程.md', re: /改动超过\s*(\d+)\s*处/ },
    code: { file: 'app/src/engine/journey.js', re: /const SKELETON_BATCH\s*=\s*([\d\s*]+);/, unit: 1 } },
  { id: 'JR-03', name: '旅程骨架每批上限', doc: { file: '13-走读旅程.md', re: /每批\s*≤\s*(\d+)\s*处/ },
    code: { file: 'app/src/engine/journey.js', re: /const SKELETON_BATCH\s*=\s*([\d\s*]+);/, unit: 1 } },
  { id: 'JR-03', name: '旅程估价：骨架固定输入 token', doc: { file: '13-走读旅程.md', re: /骨架约\s*(\d+)\s*输入/ },
    code: { file: 'app/src/engine/journey.js', re: /SKELETON_IN_TOKENS\s*=\s*([\d\s*]+);/, unit: 1 } },
  { id: 'JR-03', name: '旅程估价：每处输入 token', doc: { file: '13-走读旅程.md', re: /每处约\s*(\d+)\s*输入/ },
    code: { file: 'app/src/engine/journey.js', re: /PER_HUNK_IN_TOKENS\s*=\s*([\d\s*]+);/, unit: 1 } },
  { id: 'JR-03', name: '旅程估价：每处输出 token', doc: { file: '13-走读旅程.md', re: /每处约\s*\d+\s*输入\s*\/\s*(\d+)\s*输出/ },
    code: { file: 'app/src/engine/journey.js', re: /PER_HUNK_OUT_TOKENS\s*=\s*([\d\s*]+);/, unit: 1 } },

  // ---- 03 篇：本地 agent 会话复用 ----
  { id: 'EXP-12', name: 'agent 会话复用时长（小时）', doc: { file: '03-AI说明.md', re: /(\d+)\s*小时\*\*或/ },
    code: { file: 'app/src/engine/agent.js', re: /SESSION_TTL_MS\s*=\s*([\d\s*]+);/, unit: 3600 * 1000 } },
  { id: 'EXP-12', name: 'agent 会话复用次数上限', doc: { file: '03-AI说明.md', re: /复用\s*(\d+)\s*次\*\*后自动重开/ },
    code: { file: 'app/src/engine/agent.js', re: /SESSION_MAX_USES\s*=\s*([\d\s*]+);/, unit: 1 } },

  // ---- 11 篇：超时口径 ----
  { id: 'AUTH-04', name: 'agent 单次执行默认超时（秒）', doc: { file: '11-常见问题排查.md', re: /agent 单次执行超时默认\s*(\d+)\s*秒/ },
    code: { file: 'app/src/engine/agent.js', re: /AGENT_TIMEOUT_DEFAULT\s*=\s*([\d\s*]+);/, unit: 1000 } },
  { id: 'AUTH-04', name: 'agent 单次执行超时可调上限（秒）', doc: { file: '11-常见问题排查.md', re: /（\d+~(\d+)\s*秒，深读大仓库可调大）/ },
    code: { file: 'app/public/app.js', re: /agentTimeoutMs:\s*Math\.min\((\d+),/, unit: 1 } },
  { id: 'AUTH-04', name: 'agent 单次执行超时下限（秒）', doc: { file: '11-常见问题排查.md', re: /（(\d+)~\d+\s*秒，深读大仓库可调大）/ },
    code: { file: 'app/public/app.js', re: /agentTimeoutMs:\s*Math\.min\(\d+,\s*Math\.max\((\d+)/, unit: 1 } },

  // ---- ACC-01：单次批量加载 ----
  // 文档没写这条上限（见第 5 节的红项），所以这里只对「拒绝条件」与「错误文案」两个真源做一致性校验，
  // 防止以后一边改成 60、另一边还写着 40。
  { id: 'ACC-01', name: '单次批量加载上限（拒绝条件 vs 错误文案）', internal: true,
    doc: { file: 'app/src/http/api.js', re: /paths\.length\s*>\s*(\d+)/ },
    code: { file: 'app/src/http/api.js', re: /一次最多加载\s*(\d+)\s*个文件/, unit: 1 } }
];

// 文件路径 → 已读入的源码（避免每条 claim 重复 readFileSync）
const SRC = {
  'app/src/core/auth.js': S.auth,
  'app/src/http/api.js': S.api,
  'app/src/engine/journey.js': S.journey,
  'app/src/engine/flowchart.js': S.flowchart,
  'app/src/engine/intent.js': S.intent,
  'app/src/engine/kbsource.js': S.kbsource,
  'app/src/engine/agent.js': S.agent,
  'app/public/app.js': S.appjs
};

for (const c of NUM_CLAIMS) {
  const docText = c.internal ? S.api : docOf(c.doc.file);
  const codeText = c.code.block != null ? c.code.block : (SRC[c.code.file] != null ? SRC[c.code.file] : inv.read(c.code.file));
  // 代码侧取数：先抓表达式/数字，再按 unit 折算（2 * 1024 * 1024 / 1024 = 2048 KB 之类）
  const m = c.code.re.exec(codeText || '');
  const rawCode = m ? m[1] : null;
  const base = rawCode == null ? null : (/^[\d\s*+\-/()]+$/.test(rawCode) ? evalNum(rawCode) : Number(rawCode));
  let codeVal = base == null ? null : base / (c.code.unit || 1);
  if (codeVal != null && typeof c.code.expr === 'function') codeVal = c.code.expr(codeVal);
  codeVal = codeVal == null ? null : Math.round(codeVal * 1e6) / 1e6;

  const dm = c.doc.re.exec(docText || '');
  const docVal = dm ? Number(dm[1]) : null;

  const docWhere = c.internal ? '代码' : '文档';
  const name = `${c.id} ${c.name}：${docWhere} ${docVal == null ? '未写' : docVal} == 代码 ${codeVal == null ? '未找到常量' : codeVal}`;
  R.check(name, docVal != null && codeVal != null && docVal === codeVal,
    docVal == null ? `${c.doc.file} 里找不到这条承诺（正则 ${c.doc.re}）；文档改了措辞或删了这句`
      : codeVal == null ? `${c.code.file} 里找不到常量（正则 ${c.code.re}）`
        : `不一致：文档 ${docVal}，代码 ${codeVal}`);
}

// ============================================================
// 5. 反向：代码有、文档没写（「开发完没更新文档」的直接证据）
// ------------------------------------------------------------
// 5a `class="sec-title"` 的每个功能分区标题 → 文档语料里必须出现该功能的关键词
//    （标题常带括号补充说明，如「选择报告（2~4 份…）」：主体词或括号里的量化口径出现任一个即可）
// 5b 顶栏每个入口按钮 → 文档必须叫得出这个名字（按钮改名而文档不改，用户按文档找不到入口）
// 5c 只在代码里出现的数字口径 → 文档应写明（ACC-01 的 40 个文件）
// ============================================================
const html = inv.read('app/public/index.html');
const secTitles = [];
{
  const re = /class="sec-title"[^>]*>([\s\S]*?)<\/(h\d|div|summary|span)>/g;
  let m;
  while ((m = re.exec(html))) secTitles.push(norm(m[1]));
}
R.check(`界面功能分区标题被清点到（${secTitles.length} 个）`, secTitles.length >= 4, 'sec-title 抽取失效');
for (const title of secTitles) {
  if (SEC_WHITELIST[title]) {
    R.check(`界面分区「${title}」在文档里有对应（白名单：${SEC_WHITELIST[title]}）`, true);
    continue;
  }
  const head = title.split(/[（(]/)[0].trim();
  const paren = (/[（(]([^）)]+)[）)]/.exec(title) || [])[1] || '';
  const parenKey = (/[\d~～]+\s*(?:份|个|处)/.exec(paren) || [])[0] || '';
  const hit = allDocText.includes(head) || (parenKey && allDocText.includes(parenKey));
  R.check(`界面分区「${title}」在文档里有对应（关键词「${head}」${parenKey ? '或「' + parenKey + '」' : ''}）`, hit,
    hit ? '' : '文档语料里找不到这个功能分区 —— 代码加了分区、文档没写');
}
for (const k of Object.keys(SEC_WHITELIST)) {
  R.check(`分区白名单条目「${k}」仍然有效`, secTitles.includes(k), secTitles.includes(k) ? '' : '界面里没有这个分区了，删掉白名单');
}

const navLabels = [];
{
  const re = /<button[^>]*class="(nav-btn|tool-btn)[^"]*"[^>]*>([\s\S]*?)<\/button>/g;
  let m;
  while ((m = re.exec(html))) navLabels.push({ cls: m[1], label: norm(m[2]) });
}
R.check(`顶栏入口按钮被清点到（${navLabels.length} 个）`, navLabels.length >= 8, 'nav-btn/tool-btn 抽取失效');
for (const nav of navLabels) {
  const core = nav.label.replace(/^[^\w\u4e00-\u9fa5]+/, '').replace(/\s+\d+$/, '').trim();
  if (!core) continue;
  if (NAV_WHITELIST[core]) {
    R.check(`顶栏入口「${core}」在文档里有对应（白名单：${NAV_WHITELIST[core]}）`, true);
    continue;
  }
  const hit = allDocText.includes(core);
  R.check(`顶栏入口「${core}」在文档里有对应（按钮文案 ⟶ 文档语料）`, hit,
    hit ? '' : `文档里从没出现过「${core}」这个入口名 —— 用户按文档找不到这个按钮`);
}

// 5c：ACC-01 的单次批量上限（代码里明确拒绝 >N 个路径，文档却没写这个上限）
const batchGuard = num(/paths\.length\s*>\s*(\d+)/, S.api);
const docBatchN = num(new RegExp('一次最多加载\\s*(\\d+)\\s*个文件'), allDocText);
R.check(`ACC-01 单次批量加载上限（代码 ${batchGuard} 个文件）在文档里写明`,
  batchGuard != null && docBatchN === batchGuard,
  docBatchN == null
    ? `文档语料没有「一次最多加载 ${batchGuard} 个文件」这类表述；建议在 02-仓库接入与走读「全部加载」一节补一句上限`
    : `文档写 ${docBatchN}，代码 ${batchGuard}`);

// ============================================================
// 6. 清单完整性：index.json ↔ 文件 ↔ 标题
// ============================================================
const manifestRaw = inv.read('app/public/docs/index.json');
let manifest = null;
try { manifest = JSON.parse(manifestRaw); } catch (e) { manifest = null; }
R.check('docs/index.json 是合法 JSON', !!manifest, manifest ? '' : '解析失败，文档页会整页空白');
const listed = docs.map(d => d.file);
R.check(`index.json 里登记的文档都被读到了（${listed.length} 篇）`, listed.length >= 10, '篇数异常');
R.check('docs/ 目录里没有游离的未登记 md（写了没进导航 = 用户看不到）', (() => {
  const onDisk = (inv.read('app/public/docs/index.json'), []);
  const fs = require('fs');
  const path = require('path');
  const dir = path.join(inv.ROOT, 'app/public/docs');
  let names = [];
  try { names = fs.readdirSync(dir).filter(f => f.endsWith('.md')); } catch (e) { names = []; }
  return names.every(f => listed.includes(f));
})(), '有 md 没登记进 index.json');

for (const d of docs) {
  R.check(`清单文件存在且非空：${d.file}`, d.len > 500, `只有 ${d.len} 字`);
  const h1 = (/^#\s+(.+)$/m.exec(d.text) || [])[1] || '';
  R.check(`标题与文件名对应：${d.file} ↔ 「${h1}」`, !!h1 && (() => {
    // 文件名去掉 NN- 前缀后按「与 / · / ：」拆词，每个词里的 ASCII/中文片段都得在标题里出现。
    // 不能直接 includes 整串：`03-AI说明.md` 的标题是「AI 说明」（多空格）、
    // `07-GitLab集成.md` 的标题是「GitLab MR 集成」（中间插了 MR）、
    // `05-AI评审发现.md` 的标题带英文括注 —— 这些都是正常写法，不是「改名忘了改另一处」。
    const norm = (s) => String(s).replace(/[\s\u3000·:：（()）()【】\[\]—–-]/g, '');
    const toks = (s) => (String(s).match(/[A-Za-z0-9]+|[\u4e00-\u9fa5]+/g) || []);
    const stem = d.file.replace(/^\d+-/, '').replace(/\.md$/, '');
    const parts = stem.split(/[与·：]/).map(s => s.trim()).filter(Boolean);
    const hay = norm(h1) + '|' + norm(d.title || '');
    return parts.length > 0 && parts.every(p => toks(p).every(t => hay.includes(t)));
  })(), h1 ? '文件名与一级标题对不上（改名忘了改另一处）' : '缺少一级标题');
}
// 正文互相引用不悬空（文档里若写 `NN-xxx.md`，该文件必须存在）
let refCount = 0;
let refBad = 0;
for (const d of docs) {
  const re = /(\d\d-[\u4e00-\u9fa5A-Za-z0-9_\-]+\.md)/g;
  let m;
  while ((m = re.exec(d.text))) {
    refCount++;
    if (!listed.includes(m[1])) { refBad++; R.check(`文档 ${d.file} 引用的 ${m[1]} 存在`, false, '引用了不存在的文档'); }
  }
}
R.check(`文档间互相引用不悬空（共 ${refCount} 处引用）`, refBad === 0, `${refBad} 处指向不存在的文件`);

// ============================================================
// 7. 术语一致：同一概念不得在文档里出现两种叫法
// ------------------------------------------------------------
// 每对 = 「唯一允许的叫法」+「历史/口语里的另一种写法」。允许特定上下文（如界面状态串
// 「未发现问题」本身是代码里的原文，不算术语分歧）。
// ============================================================
const TERM_PAIRS = [
  { canon: '走读旅程', variants: ['代码旅程', '阅读旅程'], why: '旅程统一叫「走读旅程」，界面抽屉标题也是它' },
  { canon: '人工顺序', variants: ['手动顺序'], why: '旅程里人工拖拽过的顺序统一叫「人工顺序」（代码字段 journey.manual）' },
  { canon: '取消排队', variants: ['停止排队'], why: '排队态的撤销按钮只有「取消排队」一种叫法' },
  { canon: 'AI 说明', variants: ['改动说明'], allow: /关联改动说明/g, why: '逐处说明统一叫「AI 说明」，按钮文案也是它；「关联改动说明」是总览章节标题，不是 AI 说明的别称' },
  { canon: '评审发现', variants: ['发现问题'], allow: /未发现问题/g, why: '产品概念叫「评审发现」；「未发现问题」是界面状态串原文，不算分歧' }
];
for (const p of TERM_PAIRS) {
  const canonN = countOf(p.canon, allDocText);
  const bad = [];
  for (const v of p.variants) {
    const text = p.allow ? allDocText.replace(p.allow, '') : allDocText;
    const n = countOf(v, text);
    if (n) bad.push(`${v}×${n}`);
  }
  R.check(`术语一致：「${p.canon}」不写成 ${p.variants.join(' / ')}（文档里 ${p.canon}×${canonN}）`,
    bad.length === 0 && canonN > 0,
    bad.length ? '出现了另一种叫法：' + bad.join('、') + ' —— ' + p.why : canonN === 0 ? '连主叫法都没了' : '');
}

// ---------- 落盘结论（只打印，不写文件：本文件不改任何东西） ----------
console.log('\n  统计：界面入口名 ' + uiRefs.length + ' 条（未映射 ' + uiMissing + '，白名单 ' + Object.keys(UI_NAME_WHITELIST).length +
  '）· 文档接口 ' + apiChecked + ' 个 · 配置路径 ' + cfgChecked + ' 个 · 数字口径 ' + NUM_CLAIMS.length +
  ' 条 · 分区 ' + secTitles.length + ' 个 · 顶栏入口 ' + navLabels.length + ' 个 · 术语对 ' + TERM_PAIRS.length + ' 组');

const fail = R.done();
process.exit(fail ? 1 : 0);
