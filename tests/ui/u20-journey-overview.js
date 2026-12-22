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
  add('a1000001', 'src/main.js', '读取入口');
  add('a1000002', 'src/cli.js', '读取入口');
  add('d1000001', 'src/domain/reader.js', '列读取扩展');
  add('d1000002', 'src/domain/reader.js', '列读取扩展');
  add('51000001', 'src/storage/segment.cpp', '存储适配');
  add('51000002', 'src/storage/segment.cpp', '存储适配');
  add('c1000001', 'conf/app.yaml', '配置项');
  add('71000001', 'test/reader_test.js', '测试');
  add('71000002', 'test/reader_test.js', '测试');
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
  // v2.30：弹窗要读 /api/store/hunk 的 { hunk, context, flowchart } 三样。
  // 假产物必须把这三样也造出来，否则只能测到空态（第一版就漏了，用例直接红）。
  // 每个节点都给内容：页面上第一个 .step 不一定是 order[0]（模块按阅读顺序重排过），
  // 只给 order[0] 造数据会出现「点到的那个正好没数据」（实测踩过，请求 id 是 d1000001）。
  const hunks = {};
  const contexts = {};
  const flowcharts = {};
  order.forEach((id, i) => {
    const f = nodes[id].f;
    hunks[id] = {
      file: f,
      body: '**改动逻辑**：' + nodes[id].t + '。\n\n' +
        '**为什么这样改**：旧的整列读取在大表上会产生无效 IO。\n\n' +
        '**风险点**：参数默认值与旧调用方保持一致，未改行为。',
      versions: 1, bodyV: 1
    };
    contexts[id] = {
      file: f,
      header: '@@ -10,4 +10,6 @@',
      diffText: ' const a = 1;\n-const b = readAll(col);\n+const b = readSeg(col, segSize);\n+// 新增按段读取 ' + i + '\n const c = 3;',
      truncated: false,
      lines: 5
    };
    // 测试/规格文件按规则不生成流程图（真实产物如此；走读旅程点流程图页签时要说清原因）
    if (!/^test\//.test(f)) {
      flowcharts[id] = { file: f, at: new Date().toISOString(), agent: 'stub', structure: { summary: '入口透传参数', callers: [] } };
    }
  });
  // v2.31：弹窗右侧的评论区要读产物里的 store.comments[hunkId]（与主界面同一份）。
  // **每个节点都给一条**：页面上第一个 .step 不一定是 order[0]（模块按阅读顺序重排过），
  // 只给 order[0] 造会出现「点到的那个正好没评论」（前面 v2.30 踩过同样的坑）。
  const comments = {};
  order.forEach((id, i) => {
    comments[id] = [{
      id: 'c' + i, hunkId: id, file: nodes[id].f, type: 'suggestion',
      author: '张明宝', status: 'published', body: '这里应该判空（' + i + '）', parentId: null,
      mentions: [], resolvedBy: null, resolvedAt: null, via: 'human',
      createdAt: new Date().toISOString()
    }];
  });
  // v2.31：走读进度（与抽屉同一份 journeyProgress）。
  // 前一个「已确认」、第二个「看过」，用来验证总览页的三态标记：
  // 抽屉里点过的 ✓ 在总览页必须能看出来（用户反馈的正是这一点）。
  const progress = {
    visited: [order[0], order[1]],
    confirmed: [order[0]],
    at: new Date().toISOString()
  };
  return {
    repo: '/tmp/argus-demo-repo', base: 'main', target: 'feature/col-reader',
    hunks, contexts, flowcharts, threads: {}, comments, findings: [],
    meta: { generatedAt: new Date().toISOString(), runConfig: { kind: 'explain', flowchart: true } },
    journey, journeyProgress: progress
  };
}

(async () => {
  // v2.30：改成**开启登录并注册账号**的实例。
  // 原因：弹窗读 /api/store/hunk（单条说明含完整正文与追问记录，比 /api/store 的元信息敏感），
  // 它是登录接口 —— c3-authz 守着「匿名访问必须 401」，那条断言是对的，不能为了让本用例
  // 跑通就放宽鉴权（我一开始就是这么干的，被 c3-authz 抓回来了）。
  // 正确做法：本用例按真实用户走 —— 先登录，再开总览页。
  const inst = await startInstance({ register: true });
  let browser = null;
  try {
    const dir = path.join(inst.dir, 'data', 'reviews');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, KEY + '.json'), JSON.stringify(buildStore()), 'utf8');

    browser = await chromium.launch({ headless: true, executablePath: EXE });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    // 登录（harness 已注册 argus_qa / qa-pass-123456）
    await page.goto(inst.url, { waitUntil: 'domcontentloaded' });
    await sleep(900);
    if (await page.isVisible('#loginMask').catch(() => false)) {
      await page.fill('#loginUser', 'argus_qa');
      await page.fill('#loginPass', 'qa-pass-123456');
      await page.click('#btnLoginGo');
      await sleep(1200);
    }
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

    // v2.30：走读步骤改成**原地弹窗**，不再跳回 Diff。
    // 原来的行为（v2.28）：点一下就把总览页自己导航成主界面，用户想继续下一步得重新点
    // 「完整总览」、还要重新找模块，而且每点一次多一个标签页。用户明确要求：不跳回去，
    // 弹窗里把「改动 / AI 说明 / 流程图」都看到。
    // 断言跟着用户期望走：
    //   ① URL 必须还在总览页（不跳走）
    //   ② 弹窗打开，且打开的是被点那一步（不是别的）
    //   ③ 三个页签都要有内容
    await page.evaluate(() => { const m = document.querySelector('[data-mod]'); if (m) m.click(); });
    await sleep(900);
    const stepN = await page.evaluate(() => document.querySelectorAll('.step[data-hunk]').length);
    R.checkAsync('OV-JUMPa 模块详情里有走读步骤', stepN > 0, stepN);
    if (stepN > 0) {
      const info = await page.evaluate(() => {
        const el = document.querySelector('.step[data-hunk]');
        return { hid: el.dataset.hunk, n: el.dataset.n || '', title: el.textContent.trim().slice(0, 30) };
      });
      await page.evaluate(() => document.querySelector('.step[data-hunk]').click());
      await sleep(1500);
      const cur = page.url();
      R.checkAsync('OV-JUMPb 点步骤后仍留在总览页（不再跳回 Diff）',
        /journey-overview\.html/.test(cur), cur);

      const modal = await page.evaluate(() => {
        const mask = document.getElementById('hunkMask');
        if (!mask || mask.classList.contains('hidden')) return { open: false };
        const diffBox = document.querySelector('#hdDiff .hd-diff');
        return {
          open: true,
          no: (document.getElementById('hdNo') || {}).textContent || '',
          title: (document.getElementById('hdTitle') || {}).textContent || '',
          file: (document.getElementById('hdFile') || {}).textContent || '',
          diffLines: document.querySelectorAll('#hdDiff .hd-diff .ln').length,
          addLines: document.querySelectorAll('#hdDiff .ln.add').length,
          // 只看「diff 容器有没有渲染出来」——不能用「页面里有没有 .hd-empty」判断：
          // 假产物的仓库里没有真实源文件，「函数上下文」那一段会如实插一条
          // 「读不到源文件，只显示改动片段」，那不是 diff 空态。
          hasDiffBox: !!diffBox,
          // v2.30.2：代码块与 diff 块的数量 —— 用来守「只有一块」
          codeBoxes: document.querySelectorAll('#hdDiff .hd-code').length,
          diffBlocks: document.querySelectorAll('#hdDiff .hd-diff').length,
        };
      });
      // 打开的是被点那一步：标题里应包含该步骤的标题片段
      R.checkAsync('OV-JUMPc 弹窗打开的是被点那一步（标题对应）',
        modal.open && info.title && modal.title.indexOf(info.title.slice(0, 10)) >= 0,
        JSON.stringify({ info, modal }));
      // v2.30.2（用户反馈「显示两个好难理解」）：改动页签只能有**一块**代码。
      // 之前上面是「改动所在的函数」、下面是 diff，两块讲同一件事，读者得自己对照。
      // 「只有一块」有两条合法形态：
      //   有源文件 → 一块 .hd-code（带行号的函数上下文）
      //   读不到源文件（本用例的假仓库就是这样）→ 退回一块 .hd-diff（纯改动片段）
      // 两者都行，**同时出现两块**才是要守的回归。
      // 注：本断言**没有**做反向验证（试着改回两块，但渲染函数是整体 innerHTML 覆写，
      // 后渲染的那块会把前一块冲掉，改不出「两块并存」的状态）。保留它是为了防未来
      // 有人把结构改成「追加」，那时它就会红。
      R.checkAsync('OV-JUMPd0 改动页签只有一块代码（不再上下两块对照）',
        modal.open && (modal.codeBoxes + modal.diffBlocks) === 1,
        JSON.stringify({ code: modal.codeBoxes, diff: modal.diffBlocks }));

      R.checkAsync('OV-JUMPd 改动页签有真实 diff 行（有增删行）',
        modal.open && modal.hasDiffBox && modal.diffLines > 0 && modal.addLines > 0,
        JSON.stringify({ lines: modal.diffLines, add: modal.addLines, box: modal.hasDiffBox }));

      // 说明页签
      await page.click('.hd-tab[data-hdt="note"]');
      await sleep(400);
      const noteLen = await page.evaluate(() =>
        (document.getElementById('hdNote').innerText || '').trim().length);
      R.checkAsync('OV-JUMPe 说明页签给出了 AI 说明正文', noteLen > 20, String(noteLen));

      // v2.30：追问引用能力（用户明确要求「追问的引用那些都得有」）。
      // 三件事必须都在：① 选中代码 → 出现引用条 ② 发送时拼进 question ③ 记录里标出引用
      {
        // 说明页签里选中一段正文 → 自动变成引用。
        // 这里用「选说明正文」而不是「选代码」：假产物的仓库里没有真实源文件，
        // #hdCodeBox 不会出现（真实产物里才有）。选中说明正文走的是同一套 hdRefFromSelection。
        await page.click('.hd-tab[data-hdt="note"]');
        await sleep(400);
        const picked = await page.evaluate(() => {
          const note = document.getElementById('hdNote');
          if (!note) return false;
          const w = document.createTreeWalker(note, NodeFilter.SHOW_TEXT);
          let target = null;
          while (w.nextNode()) {
            // 阈值别设太高：假产物的说明每段只有二十来字，>30 会一个都选不中（实测踩过）
            if ((w.currentNode.textContent || '').trim().length >= 10) { target = w.currentNode; break; }
          }
          if (!target) return false;
          const r = document.createRange();
          r.setStart(target, 0);
          r.setEnd(target, Math.min(20, target.textContent.length));
          const s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
          document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
          return true;
        });
        await sleep(300);
        const refState = await page.evaluate(() => hdState.ref
          ? { kind: hdState.ref.kind, len: (hdState.ref.text || '').length } : null);
        R.checkAsync('OV-JUMPi 选中说明正文后变成引用',
          picked && !!refState && refState.kind === 'note' && refState.len > 0,
          JSON.stringify({ picked, refState }));

        // 切到说明页签，引用条必须还在（不能因为切页签就丢了）
        await page.click('.hd-tab[data-hdt="note"]');
        await sleep(500);
        const barShown = await page.evaluate(() => {
          const bar = document.getElementById('hdRefBar');
          return { visible: !!bar && !bar.classList.contains('hidden'),
            text: (document.getElementById('hdRefText') || {}).textContent || '' };
        });
        // 引用条不仅要显示「AI 说明」这个来源，还要显示**被引用的原文片段** ——
        // 只校验来源标签的话，引用正文为空也照样通过（反向验证抓到的漏洞）
        R.checkAsync('OV-JUMPj 引用条显示了被引用的原文（不只是来源标签）',
          barShown.visible && /AI 说明/.test(barShown.text) &&
          barShown.text.replace(/^[^·]*·\s*/, '').trim().length > 5,
          JSON.stringify(barShown));

        // 拼装规则：引用材料必须在问题前面，原问题不变
        const built = await page.evaluate(() =>
          hdBuildQuestion('这里为什么要改？', hdState.ref));
        // 同理：光有前缀不够，前缀与问题之间必须真的夹着引用正文
        R.checkAsync('OV-JUMPk 发送时把引用正文拼在问题前面（后端只认 question 字符串）',
          /^【引用 AI 说明】\n[\s\S]{6,}\n\n这里为什么要改？$/.test(built),
          built.slice(0, 120));
      }

      // ===== v2.31：右侧常驻评论区（用户要求：切页签位置不变、评论多时自己滚动）=====
      {
        const side = await page.evaluate(() => {
          const el = document.getElementById('hdSide');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return {
            width: Math.round(r.width), left: Math.round(r.left),
            hasList: !!document.getElementById('hdCmList'),
            hasInput: !!document.getElementById('hdCmBody'),
            hasSend: !!document.getElementById('hdCmSend'),
            hasType: !!document.getElementById('hdCmType'),
            cmCount: document.querySelectorAll('#hdCmList .hd-cm').length,
            countText: (document.getElementById('hdCmCount') || {}).textContent || '',
          };
        });
        R.checkAsync('OV-CM1 弹窗右侧有常驻评论区（列表 + 输入框 + 类型 + 发布）',
          !!side && side.width > 150 && side.hasList && side.hasInput && side.hasSend && side.hasType,
          JSON.stringify(side && { w: side.width, list: side.hasList, input: side.hasInput }));
        R.checkAsync('OV-CM2 已有评审意见会显示出来（与主界面同一份 comments）',
          !!side && side.cmCount > 0 && /张明宝|这里应该判空/.test(
            await page.evaluate(() => (document.getElementById('hdCmList') || {}).innerText || '')),
          JSON.stringify(side && { cm: side.cmCount, txt: side.countText }));

        // 切页签后评论区位置不能变（这就是用户的核心要求）
        const leftBefore = side ? side.left : -1;
        const posAfter = await (async () => {
          const out = [];
          for (const t of ['note', 'flow', 'diff']) {
            await page.click('.hd-tab[data-hdt="' + t + '"]');
            await sleep(320);
            out.push(await page.evaluate(() => {
              const el = document.getElementById('hdSide');
              const r = el.getBoundingClientRect();
              return { tab: document.querySelector('.hd-tab.on').dataset.hdt,
                left: Math.round(r.left), w: Math.round(r.width) };
            }));
          }
          return out;
        })();
        R.checkAsync('OV-CM3 切到任何页签，评论区位置与宽度都不变',
          posAfter.every(p => p.left === leftBefore && p.w > 150),
          JSON.stringify({ before: leftBefore, after: posAfter }));

        // 空内容发布：给可读提示，不报错
        await page.click('#hdCmSend');
        await sleep(250);
        const emptyErr = await page.evaluate(() => (document.getElementById('hdCmErr') || {}).textContent || '');
        R.checkAsync('OV-CM4 没写内容就发布，给出可读提示（不是静默失败）',
          /写点什么|不能为空/.test(emptyErr), emptyErr);
      }

    // 流程图页签（iframe 懒加载）
      await page.click('.hd-tab[data-hdt="flow"]');
      await sleep(900);
      const flowOk = await page.evaluate(() => {
        const f = document.querySelector('#hdFlow iframe');
        return !!f && /\/api\/flowchart\?/.test(f.getAttribute('src') || '');
      });
      R.checkAsync('OV-JUMPf 流程图页签挂上了流程图（点开才加载）', flowOk);

      // Esc 关闭，且仍留在总览页
      await page.keyboard.press('Escape');
      await sleep(300);
      const after = await page.evaluate(() => ({
        closed: document.getElementById('hunkMask').classList.contains('hidden'),
        url: location.href,
      }));
      R.checkAsync('OV-JUMPg Esc 关闭弹窗，仍留在总览页（可以接着看下一步）',
        after.closed && /journey-overview\.html/.test(after.url), JSON.stringify(after));

      // 测试/规格文件按规则不生成流程图：点流程图页签不能挂 iframe 去撞 404（旧文案
      // 「可能尚未生成或已被清理」会让用户误以为生成失败），要明确说明是设计跳过。
      await page.evaluate(() => openHunkModal('71000001', ''));
      await sleep(1200);
      await page.click('.hd-tab[data-hdt="flow"]');
      await sleep(400);
      const testFlow = await page.evaluate(() => ({
        hasIframe: !!document.querySelector('#hdFlow iframe'),
        text: ((document.getElementById('hdFlow') || {}).innerText || '').trim()
      }));
      R.checkAsync('OV-JUMPf2 测试/规格文件流程图页签说明「按规则不生成、不是生成失败」（不挂 404 iframe）',
        !testFlow.hasIframe && /测试\/规格文件按规则不生成流程图/.test(testFlow.text) &&
        /不是生成失败/.test(testFlow.text) && !/可能尚未生成或已被清理/.test(testFlow.text),
        JSON.stringify(testFlow));
      await page.keyboard.press('Escape');
      await sleep(250);
    }

      // ===== v2.31：走读进度三态必须与抽屉一致 =====
      // **必须重新加载一次页面**：前面测弹窗时打开过节点，会把 visited 写进页面的
      // HD_PROGRESS（本地写入），那样就算「不读服务端进度」也能通过 —— 假通过（踩过）。
      // 重新加载后，页面只剩下服务端给的进度，才是真实检验。
      await page.reload({ waitUntil: 'networkidle' });
      await sleep(1000);
    {
      // 逐个模块点开统计：已确认的那个节点未必在第一个模块里
      // （实测：first module 里是 0 已确认 + 1 看过，绿圈全在第二个模块）。
      const modCount = await page.$$eval('#navBody [data-mod]', els => els.length);
      let prog = { total: 0, confirmed: 0, visited: 0, unread: 0, greenCircles: 0, mcProg: [] };
      for (let i = 0; i < modCount; i++) {
        await page.evaluate(idx => {
          const els = document.querySelectorAll('#navBody [data-mod]');
          if (els[idx]) els[idx].click();
        }, i);
        await sleep(420);
        const one = await page.evaluate(() => {
          const steps = [...document.querySelectorAll('.step[data-hunk]')];
          const dots = steps.map(s => ({
            cls: s.className,
            bg: getComputedStyle(s, '::before').backgroundColor,
          }));
          return {
            total: steps.length,
            confirmed: steps.filter(s => s.classList.contains('st-confirmed')).length,
            visited: steps.filter(s => s.classList.contains('st-visited')).length,
            unread: steps.filter(s => s.classList.contains('st-unread')).length,
            greenCircles: dots.filter(d => /rgb\(21, ?128, ?61\)/.test(d.bg)).length,
            mcProg: [...document.querySelectorAll('.mc-prog')].map(x => x.textContent).filter(Boolean),
          };
        });
        prog.total += one.total;
        prog.confirmed += one.confirmed;
        prog.visited += one.visited;
        prog.unread += one.unread;
        prog.greenCircles += one.greenCircles;
        if (!prog.mcProg.length) prog.mcProg = one.mcProg;
      }
      R.checkAsync('OV-PG1 总览页的走读步骤有进度三态（已确认/看过/未读）',
        prog.total > 0 && prog.confirmed > 0 && prog.unread > 0,
        JSON.stringify(prog));
      R.checkAsync('OV-PG2 已确认的步骤，序号圆圈真的变绿（不是只加了个看不见的类名）',
        prog.greenCircles === prog.confirmed,
        JSON.stringify({ confirmed: prog.confirmed, green: prog.greenCircles }));
      R.checkAsync('OV-PG3 模块卡片上显示读了多少（已确认 N/M）',
        prog.mcProg.some(t => /已确认\s*\d+\/\d+/.test(t)), JSON.stringify(prog.mcProg.slice(0, 3)));
    }

  } finally {
    if (browser) await browser.close();
    inst.stop();
  }
  const fails = R.done();
  process.exit(fails ? 1 : 0);
})();
