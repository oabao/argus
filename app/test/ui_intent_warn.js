// test/ui_intent_warn.js —— 浏览器级验证：v2.12.1「未填本次改动背景」二次确认
// 用法：BASE=http://127.0.0.1:8798 REPO=/path/to/repo node test/ui_intent_warn.js
// 说明：需一个运行中且可免登录访问的实例（个人模式），会真实加载一次 diff；
//       只拦截 /api/generate 与 /api/estimate，避免真的消耗模型额度。
'use strict';
const { chromium } = require('playwright-core');

const BASE = process.env.BASE || 'http://127.0.0.1:8798/';
const REPO = process.env.REPO || '/Users/zmb/WorkBuddy/2026-11-02-11-49-57/diff-review-v2';
const EXE = process.env.CHROME_PATH || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';

const results = [];
const check = (name, cond, extra) => {
  results.push({ name, ok: !!cond });
  console.log((cond ? '  ✓ ' : '  ✗ ') + name + (!cond && extra ? ' —— ' + extra : ''));
};
const activeId = page => page.evaluate(() => (document.activeElement && document.activeElement.id) || '');

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: EXE });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errs = [];
  const missing = [];   // 404 资源（favicon 除外，属既有噪声）
  page.on('pageerror', e => errs.push('pageerror: ' + e.message));
  page.on('console', m => {
    if (m.type() !== 'error') return;
    if (/status of 404/.test(m.text())) return;   // 404 由 response 监听单独统计
    errs.push('console: ' + m.text());
  });
  page.on('response', r => {
    if (r.status() === 404 && !/favicon/.test(r.url())) missing.push(r.url());
  });
  await page.route('**/api/generate', r => r.fulfill({ status: 200, contentType: 'application/json', body: '{"jobId":"stub"}' }));
  await page.route('**/api/job?id=stub', r => r.fulfill({ status: 200, contentType: 'application/json', body: '{"done":true,"status":"done","progress":["stub 完成"]}' }));
  await page.route('**/api/estimate**', r => r.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ hunks: 3, files: 2, fileCount: 2, totalHunks: 3, inTok: 900, outTok: 600, totalIn: 900, totalOut: 600, estCost: 0.12 })
  }));

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(800);

  // ---- 载入一个真实 diff，让「生成」按钮可用 ----
  await page.fill('#repoPath', REPO);
  await page.click('#btnLoadRepo');
  await page.waitForFunction(() => !document.getElementById('baseBranch').disabled, null, { timeout: 20000 });
  await page.fill('#baseBranch', 'HEAD~1');
  await page.fill('#targetBranch', 'HEAD');
  await page.click('#btnDiff');
  await page.waitForFunction(() => {
    const b = document.getElementById('btnGenerate');
    return b && !b.disabled && b.offsetParent !== null;
  }, null, { timeout: 30000 });
  check('差异加载完成，「生成」按钮可用', true);

  // 1) 打开成本确认窗
  await page.click('#btnGenerate');
  await page.waitForTimeout(300);
  check('成本确认窗打开', await page.isVisible('#costMask'));

  // 2) 空背景点「确认生成」→ 二次确认
  await page.fill('#genIntent', '');
  await page.click('#btnCostGo');
  await page.waitForTimeout(200);
  check('空背景 → 弹出二次确认', await page.isVisible('#intentWarnMask'));
  check('成本窗仍然打开（未提前关闭）', await page.isVisible('#costMask'));
  check('焦点默认落在「回去填写」', (await activeId(page)) === 'btnIntentWarnBack');
  const z = await page.evaluate(() => ({
    warn: +getComputedStyle(document.getElementById('intentWarnMask')).zIndex || 0,
    cost: +getComputedStyle(document.getElementById('costMask')).zIndex || 0
  }));
  check('二次确认盖在成本窗之上', z.warn > z.cost, JSON.stringify(z));

  // 3) 回去填写
  await page.click('#btnIntentWarnBack');
  await page.waitForTimeout(200);
  check('「回去填写」关闭提示', !(await page.isVisible('#intentWarnMask')));
  check('「回去填写」保留成本窗', await page.isVisible('#costMask'));
  check('「回去填写」焦点回到背景输入框', (await activeId(page)) === 'genIntent');

  // 4) 填了背景 → 不再提醒，直接执行
  await page.fill('#genIntent', '给订单表加按租户 TTL 清理');
  await page.click('#btnCostGo');
  await page.waitForTimeout(400);
  check('已填背景 → 不再二次确认', !(await page.isVisible('#intentWarnMask')));
  check('已填背景 → 确认窗关闭并继续执行', !(await page.isVisible('#costMask')));

  // 5) 仍然不填写 → 关提示并继续
  await page.click('#btnGenerate');
  await page.waitForTimeout(300);
  await page.fill('#genIntent', '');
  await page.click('#btnCostGo');
  await page.waitForTimeout(200);
  check('再次空背景 → 又弹二次确认', await page.isVisible('#intentWarnMask'));
  await page.click('#btnIntentWarnGo');
  await page.waitForTimeout(400);
  check('「仍然不填写」关闭提示', !(await page.isVisible('#intentWarnMask')));
  check('「仍然不填写」继续执行（成本窗关闭）', !(await page.isVisible('#costMask')));

  // 6) 截图存档
  await page.click('#btnGenerate');
  await page.waitForTimeout(250);
  await page.fill('#genIntent', '');
  await page.click('#btnCostGo');
  await page.waitForTimeout(250);
  await page.screenshot({ path: '/tmp/argus-ui/intent-warn.png' });

  // 7) AI 检查走同一条规则（空背景 → 先确认；回去填写 → 焦点回 fndIntent）
  await page.click('#btnIntentWarnBack');          // 关掉提示，回到成本窗
  await page.waitForTimeout(150);
  await page.click('#btnCostCancel');              // 正常关闭成本窗（不打乱弹窗层级）
  await page.waitForTimeout(200);
  await page.click('#btnFindings');
  await page.waitForTimeout(300);
  check('AI 检查确认窗打开', await page.isVisible('#fndGoMask'));
  await page.fill('#fndIntent', '');
  await page.click('#btnFndGo');
  await page.waitForTimeout(250);
  check('AI 检查空背景 → 也先弹二次确认', await page.isVisible('#intentWarnMask'));
  check('AI 检查确认窗未被提前关闭', await page.isVisible('#fndGoMask'));
  await page.click('#btnIntentWarnBack');
  await page.waitForTimeout(250);
  check('AI 检查「回去填写」保留确认窗', await page.isVisible('#fndGoMask'));
  check('AI 检查「回去填写」焦点回到 fndIntent', (await activeId(page)) === 'fndIntent');

  check('无前端脚本错误', errs.length === 0, errs.slice(0, 3).join(' | '));
  check('无缺失资源（404）', missing.length === 0, missing.slice(0, 3).join(' | '));

  await browser.close();
  const fail = results.filter(r => !r.ok).length;
  console.log('\n结果：' + (results.length - fail) + ' 通过，' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('验证脚本异常：', e); process.exit(2); });
