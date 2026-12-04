// tests/checks/c24-card-layout.js —— 说明卡「审稿把说明挤没了、也滚不动」（CARD-01）
//
// 用户原话（2026-11-26）：「审稿之后这里之前的说明啥的都看不到了，也不能滑动」
//
// 根因（实测，不是推测）：审稿块 #cardCritic 没有限高，作为 .card-main 的 flex item 时
// min-height:auto 让它不肯收缩；一次 6~8 条依据核查能占 400px+，而 #cardBody 是
// flex:1 1 auto + min-height:0 会被压到 48px 甚至 0。更糟的是 #card 是 overflow:hidden
// + max-height：说明滚不动（高度不够），审稿也滚不动（overflow:visible），整卡卡死。
//
// 做法：不依赖 playwright，直接把真实 styles.css 套在一个还原的卡片 DOM 上，用无头浏览器
// 量三个数字（说明可比高度 / 审稿是否自滚 / 放大态是否被误伤）。找不到 chromium 时跳过，
// 不让环境差异把发版闸门卡红烧。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const H = require('../lib/harness');
const { ROOT, run } = H;
const R = H.createRunner('说明卡布局（CARD-01 审稿不得挤掉说明 / 放大态不受影响）');

const CSS = path.join(ROOT, 'app/public/styles.css');

function findChrome() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const base = path.join(os.homedir(), 'Library/Caches/ms-playwright');
  if (!fs.existsSync(base)) return '';
  const dirs = fs.readdirSync(base).filter(d => /^chromium-/.test(d)).sort().reverse();
  for (const d of dirs) {
    for (const rel of ['chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
      'chrome-linux/chrome']) {
      const p = path.join(base, d, rel);
      if (fs.existsSync(p)) return p;
    }
  }
  return '';
}

// 审稿意见 8 条（贴近真实审稿的密度：一条 3~5 行）
const ISSUES = [
  '说明中「新重载的调用方是 be/src/tools/meta_tool_staros.cpp:65」在仓库中查无实据：be/src/tools 下只有 meta_tool.cpp，不存在 meta_tool_staros.cpp。',
  '「选项包里的字段按非空/有值才覆盖处理」在本仓库的 staros_worker.cpp 里无法确认——引用行号已越界，属于对未见代码行为的臆测。',
  '引用 fca4e4146f 作为需求背景来源在仓库中无法核对：近期 git log 中没有该哈希。',
  '「默认值覆盖顺序为 命令行 > 配置文件 > 环境变量」没有对应实现，属于推断。',
  '「该函数会被 star_mgr 的调度线程调用」全仓无调用点证据。',
  '「执行入口再转发一次」指的是哪一层转发没有交代，读者无法判断影响面。',
  '改动前后对两个既有调用点的行为差异完全没提。',
  '唯一能确认的调用关系反而没讲清楚。'
];

function fixture(expanded, opt) {
  const folded = !!(opt && opt.folded);
  const lis = ISSUES.map(t => `<li><b>缺乏依据</b>：${t}</li>`).join('');
  const body = `<p>这一处把 absl::Status 转成 Status，用于统一 worker 的错误返回。</p>
    <p>改动很小：只是把执行入口再转发一次，实际效果对两个调用点等于不变。</p>
    <p>调用方是 be/src/tools/meta_tool_staros.cpp:65 的 init_meta_tool_staros_worker。</p>`;
  // v2.22.3：审稿意见默认折叠（用户要求），所以 fixture 必须还原**展开态**的 DOM ——
  // 「展开后长审稿会不会把说明挤没」正是 CARD-01 要守的，折叠后这条风险依然存在（用户点开才看到）。
  const criticOpenCls = folded ? 'card-critic' : 'card-critic open';
  const critic = `<div id="cardCritic" class="${criticOpenCls}">
      <button type="button" class="critic-toggle" id="btnCriticToggle" aria-expanded="true">
        <span class="critic-toggle-t">查看审查意见</span><span class="critic-toggle-s">（2 分）</span>
        <span class="critic-toggle-c">收起</span></button>
      <div class="critic-panel">
        <div class="critic-head"><span class="critic-title">审稿意见</span><span class="critic-badge">2 分 · 建议改进</span></div>
        <ul class="critic-list">${lis}</ul>
      </div></div>`;
  // 放大态：材料被 mountMaterials 搬到左栏，右栏只留对话（与 app.js 的真实结构一致）
  const split = expanded
    ? `<div class="card-exp">
         <div class="card-exp-head"><span class="card-exp-title">本处改动</span></div>
         <div class="card-exp-code"><div class="cd-row">@@ -486,7 +486,9 @@</div></div>
         <div class="card-exp-sec"><div class="card-exp-sec-h">AI 说明</div>
           <div id="cardExpBody" class="card-exp-body"><div id="cardBody" class="card-body">${body}</div></div>
           <div id="cardExpCritic">${critic}</div></div>
       </div>
       <div id="cardMain" class="card-main"><div id="cardThread" class="card-thread"></div></div>`
    : `<div id="cardMain" class="card-main"><div id="cardBody" class="card-body">${body}</div>${critic}
         <div id="cardThread" class="card-thread"></div></div>`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="file://${CSS}">
<style>#card{left:16px;top:16px}</style></head><body>
<div id="card" class="card${expanded ? ' expanded' : ''}">
  <div class="card-head"><span class="tag">AI</span><span class="card-file">staros_worker.cpp</span></div>
  <div class="card-split">${split}</div>
</div>
<pre id="probe"></pre>
<script>
const card = document.getElementById('card');
const body = document.getElementById('cardBody');
const critic = document.getElementById('cardCritic');
const panel = critic ? critic.querySelector('.critic-panel') : null;
document.getElementById('probe').textContent = JSON.stringify({
  bodyH: body.offsetHeight, bodyScroll: body.scrollHeight,
  criticH: critic.offsetHeight, criticScroll: critic.scrollHeight,
  criticOverflow: getComputedStyle(critic).overflowY,
  panelVisible: !!(panel && panel.offsetHeight > 0),
  panelText: panel ? panel.textContent.substring(0, 40) : '',
  cardH: card.clientHeight
});
</script></body></html>`;
}

function measure(chrome, html) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-card-'));
  const f = path.join(dir, 'fixture.html');
  fs.writeFileSync(f, html);
  const r = run(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--in-process-gpu',
    '--window-size=520,800', '--virtual-time-budget=2000', '--dump-dom', 'file://' + f]);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  const m = /<pre id="probe">(\{[\s\S]*?\})<\/pre>/.exec(r.out || '');
  if (!m) return null;
  try { return JSON.parse(m[1].replace(/&quot;/g, '"')); } catch (e) { return null; }
}

(async () => {
  R.begin();
  const chrome = findChrome();
  if (!chrome) {
    R.skipCase('说明卡布局断言', '未找到 chromium（可设 CHROME_PATH）');
    R.done();
    process.exit(0);
  }
  try {
    const normal = measure(chrome, fixture(false));
    await R.checkAsync('CARD-01 常态卡片能测出布局数字', !!normal, String(normal));
    if (normal) {
      // 修复前实测 48px（内容 190px）；修复后应当整段可见
      await R.checkAsync('CARD-01 长审稿不再把说明压没（说明整段可见，不是 1~2 行）',
        normal.bodyH >= 100 && normal.bodyH >= normal.bodyScroll - 2,
        JSON.stringify({ 说明高: normal.bodyH, 内容高: normal.bodyScroll }));
      await R.checkAsync('CARD-01 审稿块自己限高且可滚（不再靠挤占说明）',
        normal.criticOverflow === 'auto' && normal.criticH <= 300,
        JSON.stringify({ 审稿高: normal.criticH, overflow: normal.criticOverflow }));
      // v2.22.3：折叠态下整块只剩一个按钮，绝不占说明的地方
      const folded = measure(chrome, fixture(false, { folded: true }));
      await R.checkAsync('CARD-01 折叠态整块只有一个按钮高（不挤占说明，也不出意见正文）',
        !!folded && folded.criticH <= 40 && folded.panelVisible === false,
        folded ? JSON.stringify({ 审稿高: folded.criticH, 面板可见: folded.panelVisible }) : '量不出来');
    }

    const big = measure(chrome, fixture(true));
    await R.checkAsync('CARD-01 放大态不受影响（审稿仍随左栏整栏滚动，不出现嵌套滚动）',
      !!big && big.criticOverflow === 'visible',
      big ? JSON.stringify({ overflow: big.criticOverflow, 审稿高: big.criticH }) : '量不出来');
  } catch (e) {
    const where = String((e && e.stack) || '').split('\n').slice(0, 3).join(' ⏎ ');
    await R.checkAsync('用例未抛异常', false, ((e && e.message) || String(e)) + ' @ ' + where);
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
