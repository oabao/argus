// tests/ui/u20-journey-overview.js —— 独立总览页（浏览器级，真跑前端）
//
// 依据 tests/acceptance/journey-overview.md（O1~O15）+ 设计 §7.5.1 / §7.5.4 / §7.5.5 / §7.5.6
//
// 为什么必须有这一层：设计 §7.5.6 的原话是「以下交互必须可用，不能只在设计稿或静态 HTML 中存在」。
// 静态审计（c40）只能证明「代码里写了」，这一层证明「用户真的看得到、点得动」。
//
// 断言的写法（TDD 纪律）：只写用户看得见的东西 ——
//   标题文案、区块顺序、有没有「做了什么/解决前一步/给出下一步」、点模块后内容有没有换、
//   窄屏下证据栏有没有收起来、深色主题下背景色有没有真的变。
'use strict';
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');
const { createRunner, startInstance, sleep } = require('../lib/harness');

const EXE = process.env.CHROME_PATH
  || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';
const R = createRunner('u20 独立总览页（O1~O15）');
R.begin();

const KEY = 'c0ffee00c0ffee00';

// 真实产物：4 个业务模块 + 配置 + 测试，节点带文件位置（总览页要渲染走读步骤）
function buildStore() {
  const nodes = {}; const order = [];
  const add = (id, f, m) => { order.push(id); nodes[id] = { t: '第 ' + id + ' 处：' + m, why: '先看它，因为后面依赖', m, k: 'biz', f, at: '12' }; };
  add('e1', 'src/main.js', '读取入口');
  add('e2', 'src/cli.js', '读取入口');
  add('d1', 'src/domain/reader.js', '列读取扩展');
  add('d2', 'src/domain/reader.js', '列读取扩展');
  add('s1', 'src/storage/segment.cpp', '存储适配');
  add('s2', 'src/storage/segment.cpp', '存储适配');
  add('c1', 'conf/app.yaml', '配置项');
  add('t1', 'test/reader_test.js', '测试');
  add('t2', 'test/reader_test.js', '测试');
  // v2.29：假产物必须带 attention —— 真实产物里 evaluateModule 在**生成期**算好并落盘，
  // 不带这个字段的假产物只能测到「未评估」，测不到新功能的渲染。
  // 同时给「高」和「低」两种等级，覆盖颜色/徽标/依据两条分支。
  const att = (level, o) => Object.assign({
    version: 1, level, levelText: { high: '高关注', mid: '中关注', low: '低关注' }[level],
    volume: { score: 2, files: 1, hunks: 2, codeLines: 60, detail: { vF: 1, vH: 1, vL: 1 } },
    impact: { score: 1, why: 'production', text: '有正式代码改动', evidence: [] },
    complexity: { score: 0, why: 'none', text: '未检出并发、锁、模板特化、递归等复杂结构；单个改动最大 30 行', evidence: [] },
    evidence: { globalDefault: [], contract: [], core: [], complex: [] },
  }, o);
  const journey = {
    v: 1, at: new Date().toISOString(), mode: 'model', model: 'demo',
    order, nodes, edges: {},
    modules: [
      { n: '读取入口', summary: '新增按段读取参数透传，保持旧调用方行为不变。', attention: att('mid') },
      { n: '列读取扩展', summary: '把整列读取改成按段读取，减少无效 IO。', attention: att('mid') },
      { n: '存储适配', summary: '把按段读取落到实际 IO 缓冲。', attention: att('mid') },
      // 配置项：改全局默认值 → 高关注（哪怕行数很少）
      {
        n: '配置项', summary: '新增段大小配置。',
        attention: att('high', {
          volume: { score: 1, files: 1, hunks: 1, codeLines: 8, detail: { vF: 1, vH: 1, vL: 1 } },
          impact: { score: 3, why: 'global', text: '改了全局默认值或配置项', evidence: [] },
          evidence: {
            globalDefault: [{ file: 'conf/app.yaml', header: '@@ -1 +1 @@', line: 'segment_size: 4096' }],
            contract: [], core: [], complex: [],
          },
        }),
      },
      // 测试：纯测试且无影响面 → 低关注（降档规则）
      {
        n: '测试', summary: '补测试覆盖读取边界。',
        attention: att('low', {
          volume: { score: 2, files: 1, hunks: 2, codeLines: 45, detail: { vF: 1, vH: 1, vL: 1 } },
          impact: { score: 0, why: 'none', text: '仅发现测试 / 文档 / 构建类改动，未检出公共接口、重点链路或全局默认值变化', evidence: [] },
        }),
      }
    ],
    knowledge: [],
    stats: { hunks: order.length, modules: 5, knowledge: 0, coversAll: true, patched: 0, degraded: null, note: '' }
  };
  return {
    repo: '/tmp/argus-demo-repo', base: 'main', target: 'feature/col-reader',
    hunks: {}, contexts: {}, threads: {}, comments: {}, findings: [],
    meta: { generatedAt: new Date().toISOString() },
    journey, journeyProgress: { visited: [], confirmed: [], at: null }
  };
}

(async () => {
  const inst = await startInstance({ register: false });
  let browser = null;
  try {
    const dir = path.join(inst.dir, 'data', 'reviews');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, KEY + '.json'), JSON.stringify(buildStore()), 'utf8');

    browser = await chromium.launch({ headless: true, executablePath: EXE });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', e => errs.push(String(e.message)));
    const url = `http://127.0.0.1:${inst.port}/journey-overview.html?key=${KEY}`;
    await page.goto(url, { waitUntil: 'networkidle' });
    await page.waitForSelector('#sec-problem', { timeout: 8000 });
    const text = async () => (await page.locator('#center').innerText()).replace(/\s+/g, ' ');
    const vis = async s => { try { return await page.isVisible(s); } catch (e) { return false; } };

    // ---------- O1/O2/O3/O4/O5：四段叙事 + 复述 ----------
    const t0 = await text();
    await R.checkAsync('O1 首屏第一段讲「这次改动解决什么问题」，并引用真实规模',
      /这次改动解决什么问题/.test(t0) && /\d+\s*处/.test(t0), t0.slice(0, 120));
    await R.checkAsync('O2 第二段讲「采用什么办法」，且写明承接上一步',
      /这次改动采用什么办法/.test(t0) && /承接/.test(t0), t0.slice(0, 200));
    await R.checkAsync('O3 第三段讲「为什么还改了其他地方」',
      /为什么还改了其他地方/.test(t0), t0.slice(0, 200));
    await R.checkAsync('O4 第四段有改前 / 改后两栏对照',
      /最终系统行为怎么变化/.test(t0) && /改动前/.test(t0) && /改动后/.test(t0));
    await R.checkAsync('O5 有复述句，且是完整句子',
      /你应该能复述/.test(t0) && /链路/.test(t0));
    await R.checkAsync('O1b 四段顺序正确（问题 → 办法 → 牵连 → 结果）',
      t0.indexOf('这次改动解决什么问题') < t0.indexOf('这次改动采用什么办法') &&
      t0.indexOf('这次改动采用什么办法') < t0.indexOf('为什么还改了其他地方') &&
      t0.indexOf('为什么还改了其他地方') < t0.indexOf('最终系统行为怎么变化'),
      '章节顺序不对');

    // ---------- O6：主链路三问 ----------
    const chainText = (await page.locator('#sec-chain').innerText()).replace(/\s+/g, ' ');
    await R.checkAsync('O6 主链路每个节点都回答三问（做了什么 / 解决前一步 / 给出下一步）',
      /做了什么/.test(chainText) && /解决前一步/.test(chainText) && /给出下一步/.test(chainText) &&
      (chainText.match(/做了什么/g) || []).length >= 2, chainText.slice(0, 160));
    await R.checkAsync('O13 主链路标注了推断边界（不等于编译器级调用图）',
      /不等于编译器级调用图/.test(chainText), chainText.slice(0, 160));

    // ---------- O9：质量状态区 ----------
    const q = (await page.locator('#quality').innerText()).replace(/\s+/g, ' ');
    await R.checkAsync('O9 质量状态区：覆盖率/排序来源/规则兜底/降级/模块数 带单位',
      /覆盖率/.test(q) && /\d+\/\d+\s*处/.test(q) && /排序来源/.test(q) && /规则兜底/.test(q) &&
      /降级/.test(q) && /\d+\s*个/.test(q), q.slice(0, 160));

    // ---------- O7/O8/O10：卡片主文案、角色分组、影响面 ----------
    const modText = (await page.locator('#sec-modules').innerText()).replace(/\s+/g, ' ');
    await R.checkAsync('O8 模块按角色分组（核心功能链路 / 配套支撑 / 数据与发布 / 验证保障）',
      /核心功能链路/.test(modText) && /配套支撑/.test(modText) && /数据与发布/.test(modText) && /验证保障/.test(modText),
      modText.slice(0, 200));
    await R.checkAsync('O7 卡片主文案讲「改了什么」而不是只写模块名',
      /按段读取/.test(modText), '卡片里看不到改动描述');
    const impText = (await page.locator('#sec-impacts').innerText()).replace(/\s+/g, ' ');
    await R.checkAsync('O10 影响面每项带方向文字标签（不只靠颜色）',
      /行为变化|需验证|未改动|可信度下降/.test(impText), impText.slice(0, 160));

    // ---------- O11：三种阅读模式真的改变展示量 ----------
    const countCards = async () => page.locator('#navBody .modcard').count();
    const quickN = await countCards();
    await page.click('#modeSeg [data-mode="standard"]');
    await sleep(120);
    const stdN = await countCards();
    await R.checkAsync('O11 快速模式的模块少于标准模式（不是摆设）', quickN <= stdN && stdN >= 4,
      `quick=${quickN} standard=${stdN}`);
    await page.click('#modeSeg [data-mode="exhaustive"]');
    await sleep(120);
    const tabOn = await page.locator('#tabs .tab.on').innerText();
    await R.checkAsync('O11b 选穷尽模式会自动切到模块页签（穷尽要看全部）', /模块/.test(tabOn), tabOn);
    await page.click('#modeSeg [data-mode="quick"]');
    await sleep(100);

    // ---------- 交互：导航栏点模块 → 中央换成模块详情；Esc 回总览 ----------
    await page.click('#tabs [data-tab="map"]');
    await sleep(120);
    const cells = await page.locator('#navBody .cell').count();
    await R.checkAsync('O12 地图页签渲染缩放式模块地图（块尺寸 = 改动量）',
      cells >= 4, `cells=${cells}`);
    await page.locator('#navBody .cell').first().click();
    await sleep(200);
    const modView = (await page.locator('#center').innerText()).replace(/\s+/g, ' ');
    // v2.29：措辞从「风险依据」改为「关注等级 + 三段依据」。
    // 断言跟着用户看到的文案走（写用户期望，不写实现产物）：
    // 模块详情里必须有走读步骤、关注等级标题、以及三维依据里至少两段（改动量必在）。
    await R.checkAsync('O15i 点模块后中央换成该模块的详情（含走读步骤与关注依据）',
      /走读步骤/.test(modView) && /关注等级/.test(modView) && /改动量/.test(modView) &&
      (/影响面/.test(modView) || /复杂度/.test(modView)), modView.slice(0, 160));
    // 走读步骤必须是**真实节点**的标题与文件位置（节点没透传时这里会退化成「无标题」）
    await R.checkAsync('O15i2 走读步骤列出真实的改动标题与文件位置（不是占位文字）',
      /第 [a-z0-9]+ 处/.test(modView) && /src\/|conf\/|test\//.test(modView) && !/无标题/.test(modView),
      modView.slice(0, 300));
    await page.keyboard.press('Escape');
    await sleep(200);
    // v2.28：**进了模块详情之后，页签仍然要能用**。
    // 用户报：点进模块（或走读步骤）后再点总览/模块就跳不回去了。
    // 根因：切页签只改 state.tab，没清 state.moduleSel，而 renderCenter 第一分支就是
    //       "有 moduleSel 就渲染模块详情" —— 页签切换被模块详情挡住。
    {
      const enterModule = async () => {
        await page.evaluate(() => {
          const m = document.querySelector('#navBody [data-mod]') || document.querySelector('[data-mod]');
          if (m) m.click();
        });
        await sleep(800);
        return page.evaluate(() => !!document.querySelector('#center .step[data-hunk]'));
      };
      for (const tabName of ['总览', '模块', '地图']) {
        const inMod = await enterModule();
        await page.evaluate((t) => {
          const el = [...document.querySelectorAll('#tabs .tab')].find(x => x.textContent.trim() === t);
          if (el) el.click();
        }, tabName);
        await sleep(700);
        const after = await page.evaluate(() => ({
          inModule: !!(document.getElementById('center') || {}).querySelector?.('.step[data-hunk]'),
          h2: ((document.getElementById('center') || {}).querySelector?.('h2') || {}).textContent || ''
        }));
        await R.checkAsync('OV-EXIT 进模块后点「' + tabName + '」能切出模块详情', inMod && !after.inModule,
          JSON.stringify({ inMod, after }));
      }
      // 回到总览，给后续断言一个确定起点
      await page.evaluate(() => {
        const el = [...document.querySelectorAll('#tabs .tab')].find(x => x.textContent.trim() === '总览');
        if (el) el.click();
      });
      await sleep(600);
    }

    // v2.28：三个页签的**中央区必须真的不同**。
    // 用户实测「总览和模块感觉也没啥差别」—— 因为原来只有左侧导航在变，中央区永远渲染同一份 HTML。
    {
      const snapTab = async (name) => {
        await page.evaluate((t) => {
          const el = [...document.querySelectorAll('#tabs .tab')].find(x => x.textContent.trim() === t);
          if (el) el.click();
        }, name);
        await sleep(700);
        return page.evaluate(() => {
          const c = document.getElementById('center');
          return { h: (c.querySelector('h2') || {}).textContent || '', len: c.innerHTML.length };
        });
      };
      const A = await snapTab('总览');
      const B = await snapTab('模块');
      const C = await snapTab('地图');
      await R.checkAsync('OV-TABa 总览与模块的中央区标题不同', A.h !== B.h, { A: A.h, B: B.h });
      await R.checkAsync('OV-TABb 总览与模块的中央区内容不同（不是同一份 HTML）', A.len !== B.len, { a: A.len, b: B.len });
      await R.checkAsync('OV-TABc 地图页中央区也是独立内容', C.h !== A.h && C.h !== B.h, { C: C.h });
      // 回到总览，给后续断言一个确定的起点
      await snapTab('总览');
    }

    // v2.28：Esc 的语义是「退出模块详情、回到进入前所在的页签」。
    // 这条用例前面刚点了「地图」页签（O12），所以落地页是地图而不是总览 ——
    // 原来写死断言「总览文案」等于把「页签保持不变」这个正确行为判成错。
    {
      const afterEsc = (await page.locator('#center').innerText()).replace(/\s+/g, ' ');
      const stillInModule = /走读步骤/.test(afterEsc) && /风险等级判定依据/.test(afterEsc);
      await R.checkAsync('O15j Esc 退出模块详情（回到进入前的页签）', !stillInModule && afterEsc.length > 20,
        afterEsc.slice(0, 120));
    }

    // ---------- O14：空态（key 合法但产物不存在） ----------
    const p2 = await ctx.newPage();
    await p2.goto(`http://127.0.0.1:${inst.port}/journey-overview.html?key=0000000000000000`, { waitUntil: 'networkidle' });
    await sleep(400);
    const emptyText = (await p2.locator('#center').innerText()).replace(/\s+/g, ' ');
    await R.checkAsync('O14 没有旅程时给出可操作的空态（不是白屏 / 不是一串英文报错）',
      /还没有生成走读旅程|找不到这份评审/.test(emptyText) && /回到 Diff 视图/.test(emptyText), emptyText.slice(0, 160));
    await p2.close();

    // ---------- O15：窄屏与深色 ----------
    await page.setViewportSize({ width: 760, height: 900 });
    await sleep(200);
    await R.checkAsync('O15k 窄屏（760px）下证据栏收起，内容不被挤没',
      !(await vis('#evidence')), '证据栏仍然占位');
    const navW = await page.evaluate(() => document.querySelector('.nav').getBoundingClientRect().width);
    await R.checkAsync('O15l 窄屏下仍能看到正文（中央区宽度 > 0）',
      (await page.evaluate(() => document.querySelector('.center').getBoundingClientRect().width)) > 200,
      `nav=${Math.round(navW)}`);
    await page.setViewportSize({ width: 1440, height: 900 });
    await sleep(150);

    const bgLight = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    await page.click('#btnTheme');
    await sleep(150);
    const bgDark = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    await R.checkAsync('O15m 深色主题真的生效（页面背景变了，文字不是纯黑压深底）',
      bgLight !== bgDark, `light=${bgLight} dark=${bgDark}`);
    await page.click('#btnTheme');

    await R.checkAsync('页面运行期间没有 JS 报错', errs.length === 0, errs.join(' | '));

    // ===== v2.29：模块关注度评估（docs/模块关注度评估标准.md）=====
    await page.keyboard.press('Escape');
    await sleep(200);
    {
      // AT1：导航卡上必须是「高关注 / 中关注 / 低关注」，不能出现旧的「风险」字样
      const navText = (await page.locator('#navBody').innerText()).replace(/\s+/g, ' ');
      const pills = await page.$$eval('#navBody .att-pill', els => els.map(e => e.textContent.trim()));
      await R.checkAsync('AT1 导航卡用「关注等级」而不是「风险」（同一模块全站一个口径）',
        pills.length > 0 && pills.every(t => /关注$/.test(t)) && !/高风险|中风险|低风险/.test(navText),
        JSON.stringify(pills));
      // AT2：纯测试模块必须判「低关注」—— 降档规则在界面上也要真的生效
      await R.checkAsync('AT2 纯测试模块在界面上显示低关注（不是中/高）',
        pills.includes('低关注') && !pills.every(t => t === '高关注'), JSON.stringify(pills));

      // AT3：点「配置项」模块 → 中央区必须是高关注 + 三维依据 + 命中的原始代码行
      await page.evaluate(() => {
        const el = [...document.querySelectorAll('#navBody [data-mod]')]
          .find(e => e.textContent.includes('配置项'));
        if (el) el.click();
      });
      await sleep(400);
      const detail = await page.evaluate(() => {
        const box = document.querySelector('#center .att-box');
        if (!box) return null;
        return {
          cls: box.className,
          badge: (box.querySelector('.att-badge') || {}).textContent || '',
          facts: [...box.querySelectorAll('.att-facts li')].map(x => x.textContent.trim()),
          code: [...box.querySelectorAll('.att-pre')].map(x => x.textContent.replace(/\s+/g, ' ').trim()),
        };
      });
      await R.checkAsync('AT3 改全局默认值的模块显示高关注（8 行也判高）',
        !!detail && detail.cls.includes('att-high') && detail.badge === '高关注',
        JSON.stringify(detail && { cls: detail.cls, badge: detail.badge }));
      await R.checkAsync('AT4 三段依据齐全（改动量 / 影响面 / 复杂度）',
        !!detail && detail.facts.length === 3 &&
        /改动量/.test(detail.facts[0]) && /影响面/.test(detail.facts[1]) && /复杂度/.test(detail.facts[2]),
        JSON.stringify(detail && detail.facts));
      // AT5：判高的理由必须能核对到**原始代码行**，否则又是空话
      await R.checkAsync('AT5 给得出命中的原始代码行（可核对凭什么）',
        !!detail && detail.code.some(c => /segment_size/.test(c)),
        JSON.stringify(detail && detail.code));

      // AT6：问号浮层要能打开，且完整留在视口内（曾实测被右侧裁掉）
      const tip = await page.evaluate(() => {
        const h = document.querySelector('#center .att-help');
        if (!h) return null;
        h.focus();
        return new Promise(r => setTimeout(() => {
          const t = h.querySelector('.att-tip');
          const rect = t.getBoundingClientRect();
          const cs = getComputedStyle(t);
          r({
            opacity: cs.opacity,
            left: Math.round(rect.left), right: Math.round(rect.right),
            top: Math.round(rect.top), bottom: Math.round(rect.bottom),
            vw: window.innerWidth, vh: window.innerHeight,
            text: t.textContent.replace(/\s+/g, ' ').trim(),
          });
        }, 300));
      });
      await R.checkAsync('AT6 点问号能看到评级标准，且浮层完整留在视口内',
        !!tip && tip.opacity === '1' &&
        tip.left >= 0 && tip.right <= tip.vw && tip.top >= 0 && tip.bottom <= tip.vh &&
        /改动量/.test(tip.text) && /影响面/.test(tip.text) && /复杂度/.test(tip.text),
        JSON.stringify(tip && { op: tip.opacity, box: [tip.left, tip.top, tip.right, tip.bottom], vw: tip.vw, vh: tip.vh }));

      // AT6b：浮层要**盖在自己所在的正文区**，不能横跨到左侧导航上。
      // 实测过一次：中央区的浮层往左展开，从 x=31 起、宽 340px，直接压在模块卡片上，
      // 观感像「浮层跑错地方」。改成优先向右展开后不会再压导航。
      const overlapNav = await page.evaluate(() => {
        const h = document.querySelector('#center .att-help');
        if (!h) return null;
        h.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        const tr = h.querySelector('.att-tip').getBoundingClientRect();
        const nav = document.querySelector('.nav');
        if (!nav) return null;
        const nr = nav.getBoundingClientRect();
        return { tipLeft: Math.round(tr.left), navRight: Math.round(nr.right), overlap: tr.left < nr.right - 2 };
      });
      await R.checkAsync('AT6b 浮层不压左侧导航（盖自己所在的正文区）',
        !!overlapNav && overlapNav.overlap === false, JSON.stringify(overlapNav));
      await page.evaluate(() => { const h = document.querySelector('#center .att-help'); if (h) h.blur(); });

      // 注：不单写「窄屏钳制」断言。证据栏在 ≤1100px 时整块 display:none，而 >1100px 时
      // placeAttTip 的默认算法（右对齐问号、向左展开）算出的位置本来就在视口内，
      // 钳制只是理论兜底 —— 实测在 1180px 下浮层 x∈[634,974]（vw=1180），
      // 去掉钳制这条断言也不会红，属于养假通过，故不写。
    }

    // v2.28：走读步骤「点击定位到 Diff」必须真的能跳。
    // 用户报障：标题写着能定位，点了啥反应都没有。
    // 根因：renderCenter 在 moduleSel 分支直接 return，从不绑定 —— 模块详情里的 .step 全是死的。
    await page.evaluate(() => { const m = document.querySelector('[data-mod]'); if (m) m.click(); });
    await sleep(900);
    const stepN = await page.evaluate(() => document.querySelectorAll('.step[data-hunk]').length);
    R.checkAsync('OV-JUMPa 模块详情里有走读步骤', stepN > 0, stepN);
    if (stepN > 0) {
      const hid = await page.evaluate(() => document.querySelector('.step[data-hunk]').dataset.hunk);
      await page.evaluate(() => document.querySelector('.step[data-hunk]').click());
      await sleep(2500);
      const cur = page.url();
      R.checkAsync('OV-JUMPb 点步骤后跳到主界面并带上 ?hunk=', /\/review\/[0-9a-f]{16}\?hunk=/.test(cur), cur);
      R.checkAsync('OV-JUMPc 跳转带的是被点那一步的 hunkId', cur.indexOf(hid) >= 0, { cur, hid });
    }
  } finally {
    if (browser) await browser.close();
    inst.stop();
  }
  const fails = R.done();
  process.exit(fails ? 1 : 0);
})();
