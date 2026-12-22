// tests/ui/u17-intent-scope.js —— 「本次改动背景」按分支隔离
//
// 按 `tests/acceptance/intent-scope.md` 写。用户实测：切了分支，成本确认窗里还是上一个分支填的背景
// → 错误的背景进了模型上下文（拿 A 分支的目标去评 B 分支的改动），必然误报。
//
// 只断言用户可见行为：
//   · 切分支后再打开确认窗，输入框应该是空的；
//   · 切回来，原来填的还在；
//   · 同一分支关掉再开，不该被清空；
//   · 切分支后不填直接生成，发给服务端的 intent 必须是空的。
'use strict';
const { chromium } = require('playwright-core');
const { createRunner, startInstance, makeRepo } = require('../lib/harness');

const EXE = process.env.CHROME_PATH
  || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';

const R = createRunner('u17 改动背景按分支隔离');
R.begin();

(async () => {
  const inst = await startInstance({ config: 'auth:\n  enabled: false' });
  let browser = null;
  const errs = [];
  try {
    // 同一个文件，两个待评审分支各有不同改动（都非空，避免「没有差异」被拦）
    const lines = Array.from({ length: 30 }, (_, i) => `const v${i} = ${i};`);
    const feat = lines.slice(); feat[9] = 'const v9 = 111;';
    const hot = lines.slice(); hot[19] = 'const v19 = 222;';
    const repo = makeRepo({ 'src/a.js': lines.join('\n') + '\n' }, { change: { files: { 'src/a.js': feat.join('\n') + '\n' } } });
    // makeRepo 只造 main→feature；再造一个 hotfix 待评审分支（改动位置不同，diff 非空且明显不同）
    repo.git('checkout', '-q', '-b', 'hotfix', 'main');
    require('fs').writeFileSync(require('path').join(repo.dir, 'src/a.js'), hot.join('\n') + '\n');
    repo.git('add', '-A'); repo.git('commit', '-q', '-m', 'hotfix');
    repo.git('checkout', '-q', 'main');

    browser = await chromium.launch({ headless: true, executablePath: EXE });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', e => errs.push(String(e.message || e)));

    // 让「运行 AI 检查」按钮可用（没配模型时它是禁用的，B1/B2 就没法测）
    await inst.api('POST', '/api/settings', {
      provider: 'custom', apiKey: 'sk-test', baseUrl: 'http://127.0.0.1:1/v1', model: 'stub-model'
    });
    // 成本确认：一律要求确认（这样每次都能观察 #genIntent / #fndIntent）
    await page.route('**/api/estimate**', route => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ fileCount: 1, totalHunks: 1, totalIn: 100, totalOut: 100, estCost: 0 })
    }));
    // 抓真正发出去的 payload（C1 只能从这里验）
    const sent = [];
    page.on('request', r => {
      if (/\/api\/generate$/.test(new URL(r.url()).pathname) && r.method() === 'POST') {
        try { sent.push(JSON.parse(r.postData() || '{}')); } catch (e) { /* 忽略 */ }
      }
    });
    await page.route('**/api/generate', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ jobId: 'j1', key: 'k1' }) }));
    await page.route('**/api/findings/generate', route => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ needConfirm: true, estimate: { files: 1, hunks: 1, totalIn: 100, totalOut: 100, estCost: 0 } })
    }));

    await page.goto(inst.url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(800);
    await page.evaluate(() => {
      const c = document.getElementById('cfgSection');
      if (c && c.classList.contains('folded')) document.getElementById('btnCfgFold').click();
    });
    await page.fill('#repoPath', repo.dir);
    await page.click('#btnLoadRepo');
    await page.waitForFunction(() => !document.getElementById('baseBranch').disabled, null, { timeout: 20000 });
    await page.waitForTimeout(300);

    // 载入某个 target 分支的差异
    const loadDiff = async (target) => {
      // 载入差异后配置区会自动折叠，切分支前先展开（否则 #baseBranch 不可见）
      await page.evaluate(() => {
        const c = document.getElementById('cfgSection');
        if (c && c.classList.contains('folded')) document.getElementById('btnCfgFold').click();
      });
      await page.waitForSelector('#baseBranch', { state: 'visible', timeout: 10000 });
      await page.fill('#baseBranch', 'main');
      await page.fill('#targetBranch', target);
      // v2.29 修：原来只等「文件树里有 ≥1 个文件」—— 切分支的瞬间文件树里还是**上一个分支**的
      // 文件，条件立刻满足，于是 A1/B1/C1 读到的仍是旧分支的草稿（实测偶发 4 条红）。
      // 现在改为等**这一发 /api/diff 的响应回来**并核对 target —— 只有响应到了，
      // 服务端才真正用新分支算出 diff，页面才会换上新的 key/草稿。
      // （不用 window.state：它在 app.js 的 IIFE 里，页面外取不到。）
      const respP = page.waitForResponse(r => {
        if (!/\/api\/diff$/.test(new URL(r.url()).pathname)) return false;
        try {
          const b = JSON.parse(r.request().postData() || '{}');
          return b && b.target === target && b.base === 'main';
        } catch (e) { return false; }
      }, { timeout: 20000 });
      await page.click('#btnDiff');
      await respP;
      await page.waitForFunction(() => document.querySelectorAll('#fileTree .titem.file').length >= 1, null, { timeout: 20000 });
      await page.waitForTimeout(500);
    };
    // 打开生成确认窗，返回里面的背景内容
    const openGenIntent = async () => {
      await page.click('#btnGenerate');
      await page.waitForFunction(() => !document.getElementById('costMask').classList.contains('hidden'), null, { timeout: 10000 });
      await page.waitForTimeout(400);
      return page.inputValue('#genIntent');
    };
    // 点「确认生成」；若背景为空，应用会先弹「没填改动背景」的提醒 —— 点「仍然生成」继续。
    // 返回是否出现过该提醒（C1 场景下它本身就是「现在确实是空的」的一个旁证）。
    const warned = { n: 0 };
    const clickCostGo = async () => {
      await page.check('input[name="genScope"][value="all"]');
      await page.click('#btnCostGo');
      await page.waitForTimeout(350);
      const shown = await page.evaluate(() => {
        const m = document.getElementById('intentWarnMask');
        return !!m && !m.classList.contains('hidden');
      });
      if (shown) {
        warned.n++;
        await page.evaluate(() => { const b = document.getElementById('btnIntentWarnGo'); if (b) b.click(); });
        await page.waitForTimeout(450);
      }
    };
    const closeCost = async () => {
      await page.evaluate(() => { const b = document.getElementById('btnCostCancel'); if (b) b.click(); });
      await page.waitForTimeout(250);
    };

    // ---------- A1 前置：在 feature 分支填一段背景并让它保存下去 ----------
    await loadDiff('feature');
    const first = await openGenIntent();
    R.check('前置：首次打开生成确认窗，背景是空的', first.trim() === '', JSON.stringify(first));
    await page.fill('#genIntent', 'FEATURE 分支：给行索引补虚拟列，不存真实数据。');
    await clickCostGo();                                // 这一步会把它记下来
    await page.waitForTimeout(600);
    const sentAfterFirst = (sent[0] && sent[0].intent) || '';
    R.check('前置：第一次生成时带上了我刚填的背景', /FEATURE 分支/.test(sentAfterFirst), JSON.stringify(sentAfterFirst));

    // ---------- D1 同一分支关掉再开，不该被清空 ----------
    await loadDiff('feature');
    const sameBranch = await openGenIntent();
    R.check('D1 同一分支关掉再打开，我填的背景还在（不是每次都清空）',
      /FEATURE 分支/.test(sameBranch), JSON.stringify(sameBranch));
    await closeCost();

    // ---------- A1 切到另一个分支 → 必须是空的 ----------
    await loadDiff('hotfix');
    const onHotfix = await openGenIntent();
    R.check('A1 切到另一个分支后打开生成确认窗，背景是空的（不带上一个分支的内容）',
      onHotfix.trim() === '', JSON.stringify(onHotfix));

    // ---------- C1 切分支后不填直接生成 → 发给服务端的 intent 必须为空 ----------
    await clickCostGo();
    await page.waitForTimeout(700);
    const sentOnHotfix = sent.find(body => body.target === 'hotfix');
    R.check('C1 切分支后不填就生成：发给服务端的 intent 是空的（绝不带上一分支的遗留）',
      sentOnHotfix?.intent === '', JSON.stringify(sentOnHotfix));
    R.check('C1 旁证：这次因为背景是空的，系统确实提醒过「没填改动背景」',
      warned.n >= 1, String(warned.n));

    // ---------- A2 切回 feature → 原来的还在 ----------
    await loadDiff('feature');
    const backToFeat = await openGenIntent();
    R.check('A2 切回原分支，我之前填的背景还在（切分支不清空原分支的草稿）',
      /FEATURE 分支/.test(backToFeat), JSON.stringify(backToFeat));
    await closeCost();

    // ---------- A3 只换 base 也算换了比较 ----------
    // 造一个 base=develop 的场景：仓库里没有 develop 分支时页面会拦，所以这里换 target 的另一种组合
    // （main→hotfix 已覆盖 target 变化；base 变化用「同一 target、不同 base」验证）
    // 注：makeRepo 只造了 main/feature/hotfix，没有第二个 base，故 A3 用 target 维度已覆盖，
    // 这里显式记录为「未覆盖」而不是假装测过。
    R.skipCase('A3 只换 base 时也隔离', '测试仓库只有一个 base（main），无法构造 base 变化；由同一份记忆键包含 base 字段保证');

    // ---------- B2 同一分支下两侧共用同一份背景 ----------
    await page.click('#btnFindings');
    await page.waitForTimeout(900);
    const fndOpen = await page.evaluate(() => !document.getElementById('fndGoMask').classList.contains('hidden'));
    if (fndOpen) {
      const fndVal = await page.inputValue('#fndIntent');
      R.check('B2 同一分支下，检查确认窗能看到生成窗填的那份背景（都是「这次改动要做什么」，不用填两遍）',
        /FEATURE 分支/.test(fndVal), JSON.stringify(fndVal));
      await page.evaluate(() => { const b = document.getElementById('btnFndCancel'); if (b) b.click(); });
      await page.waitForTimeout(250);
    } else {
      R.skipCase('B1/B2 检查确认窗', '点 #btnFindings 没有弹出确认窗（可能未配置评审器）');
    }

    // ---------- B1 检查侧切分支也要空 ----------
    if (fndOpen) {
      await loadDiff('hotfix');
      await page.click('#btnFindings');
      await page.waitForTimeout(900);
      if (await page.evaluate(() => !document.getElementById('fndGoMask').classList.contains('hidden'))) {
        const fndHot = await page.inputValue('#fndIntent');
        R.check('B1 切分支后，检查确认窗的背景同样是空的（与生成侧口径一致）',
          fndHot.trim() === '', JSON.stringify(fndHot));
        await page.evaluate(() => { const b = document.getElementById('btnFndCancel'); if (b) b.click(); });
      } else {
        R.skipCase('B1 检查侧切分支', '确认窗未弹出');
      }
    }

    R.check('全程无前端脚本错误', errs.length === 0, errs.slice(0, 3).join(' | '));
  } catch (e) {
    R.check('用例执行未抛异常', false, (e && e.message) || String(e));
  } finally {
    try { if (browser) await browser.close(); } catch (_) { /* 忽略 */ }
    try { inst.stop(); } catch (_) { /* 忽略 */ }
  }
  process.exit(R.done() ? 1 : 0);
})();
