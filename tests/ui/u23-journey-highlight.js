// tests/ui/u23-journey-highlight.js —— 完整旅程弹窗「改动」页签：改动行必须全部高亮
//
// 用户报障：查看新增脚本改动时只高亮了第一行，其余新增行没有高亮。
// 根因：hdFirstChangeLine 只返回第一个改动行，hdCodeHtml 也只接收单点 hitFrom/hitTo。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright-core');
const { createRunner, startInstance, sleep } = require('../lib/harness');

const EXE = process.env.CHROME_PATH
  || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';
const R = createRunner('u23 完整旅程改动行高亮');
R.begin();

const KEY = 'b2c3d4e5f6071829';
const HID = 'a1000001';
const FILE = 'src/demo.py';
const CODE_LINES = [
  '"""Demo script for journey highlight."""', '',
  'import random', '',
  '',
  'def sum_1_to_100() -> int:',
  '    total = 0',
  '    for number in range(1, 101):',
  '        total += number',
  '    return total', '',
  'def product_1_to_100() -> int:',
  '    total = 1',
  '    for number in range(1, 101):',
  '        total *= number',
  '    return total', '',
  'def random_sum() -> int:',
  '    return sum(random.sample(range(1, 10001), 10))', '',
  'if __name__ == "__main__":',
  '    print(sum_1_to_100())',
  '',
];

function makeRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const env = { ...process.env, GIT_AUTHOR_NAME: 'u23', GIT_AUTHOR_EMAIL: 'u23@t', GIT_COMMITTER_NAME: 'u23', GIT_COMMITTER_EMAIL: 'u23@t' };
  const git = (...a) => execFileSync('git', ['-C', dir, ...a], { env, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'README.md'), '# demo\n');
  git('add', '-A'); git('commit', '-qm', 'init');
  git('checkout', '-q', '-b', 'feature');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, FILE), CODE_LINES.join('\n'));
  git('add', '-A'); git('commit', '-qm', 'add demo script');
  git('checkout', '-q', 'main');
}

function buildStore(repoDir) {
  return {
    repo: repoDir, base: 'main', target: 'feature',
    hunks: { [HID]: { file: FILE, body: '**改动逻辑**：新增演示脚本。' } },
    contexts: {
      [HID]: {
        file: FILE,
        header: '@@ -0,0 +1,' + CODE_LINES.length + ' @@',
        diffText: CODE_LINES.map(l => '+' + l).join('\n'),
        truncated: false,
        lines: CODE_LINES.length
      }
    },
    flowcharts: {}, threads: {}, comments: {}, findings: [],
    journey: {
      v: 1, at: new Date().toISOString(), mode: 'model', model: 'demo',
      order: [HID],
      nodes: { [HID]: { t: '新增独立脚本', why: '先看脚本整体', m: '脚本模块', k: 'biz', f: FILE, at: '1' } },
      modules: [{ n: '脚本模块', summary: '新增演示脚本。' }],
      edges: {}, knowledge: []
    },
    meta: { generatedAt: new Date().toISOString(), runConfig: { kind: 'explain' } }
  };
}

(async () => {
  const inst = await startInstance({ register: true });
  let browser = null;
  let repoDir = '';
  try {
    repoDir = path.join(inst.dir, 'data', 'repos', 'demo-highlight');
    makeRepo(repoDir);
    const dir = path.join(inst.dir, 'data', 'reviews');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, KEY + '.json'), JSON.stringify(buildStore(repoDir)), 'utf8');

    browser = await chromium.launch({ headless: true, executablePath: EXE });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', e => errs.push(String(e.message)));

    await page.goto(inst.url, { waitUntil: 'domcontentloaded' });
    await sleep(700);
    if (await page.isVisible('#loginMask').catch(() => false)) {
      await page.fill('#loginUser', 'argus_qa');
      await page.fill('#loginPass', 'qa-pass-123456');
      await page.click('#btnLoginGo');
      await sleep(1000);
    }
    await page.goto(`http://127.0.0.1:${inst.port}/journey-overview.html?key=${KEY}`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#sec-problem', { timeout: 8000 });
    await page.evaluate(() => { const m = document.querySelector('[data-mod]'); if (m) m.click(); });
    await sleep(500);
    const hasStep = await page.locator('.step[data-hunk]').count();
    if (hasStep) {
      await page.evaluate(() => document.querySelector('.step[data-hunk]').click());
      await sleep(1200);
    }
    const state = await page.evaluate(() => {
      const box = document.querySelector('#hdDiff .hd-code');
      if (!box) return { mode: document.querySelector('#hdDiff') ? document.querySelector('#hdDiff').innerHTML.slice(0, 120) : 'no-box' };
      const rows = [...box.querySelectorAll('.cl')];
      const hits = rows.filter(el => el.classList.contains('hit')).map(el => Number((el.querySelector('.ln') || {}).textContent));
      const firstRow = rows[0];
      const firstLn = firstRow && firstRow.querySelector('.ln');
      const cs = firstRow ? getComputedStyle(firstRow) : null;
      const lineH = cs ? (parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) || 12) * 1.7) : 0;
      const heights = rows.map(el => el.getBoundingClientRect().height);
      const maxHeight = heights.length ? Math.max(...heights) : 0;
      return {
        mode: 'code', total: rows.length, hitCount: hits.length, hits,
        lnDisplay: firstLn ? getComputedStyle(firstLn).display : '',
        maxRowHeight: +maxHeight.toFixed(2), lineHeight: +lineH.toFixed(2)
      };
    });
    await R.checkAsync('u23-1 完整旅程改动弹窗能加载源文件代码块', state.mode === 'code' && state.total >= 10,
      JSON.stringify(state) + ' errs=' + JSON.stringify(errs));
    await R.checkAsync('u23-2 新增文件全部改动行都高亮（不只第一行）',
      state.mode === 'code' && state.total >= 10 && state.hitCount === state.total &&
      state.hits.includes(state.hits[0]) && state.hits[state.hits.length - 1] > state.hits[0],
      JSON.stringify(state));
    await R.checkAsync('u23-3 行号与代码同一行，每个代码行不再多出一个空行',
      state.mode === 'code' && state.lnDisplay === 'inline' &&
      state.lineHeight > 0 && state.maxRowHeight <= state.lineHeight * 1.5,
      JSON.stringify({ lnDisplay: state.lnDisplay, maxRowHeight: state.maxRowHeight, lineHeight: state.lineHeight }));
    await R.checkAsync('u23-4 页面无 JS 异常', errs.length === 0, JSON.stringify(errs));
  } catch (e) {
    await R.checkAsync('u23 用例执行未抛异常', false, (e && e.stack || String(e)).slice(0, 600));
  } finally {
    if (browser) await browser.close().catch(() => {});
    inst.stop();
    try { if (repoDir) fs.rmSync(repoDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
  process.exit(R.done() ? 1 : 0);
})();
