// test/ui_history.js —— 浏览器级回归：切历史记录后，仓库/分支/diff 必须真的刷新
//
// 背景（v2.14.1 修复的回归）：v2.9.5 把分支控件从 <select> 换成 <input list=datalist> 后，
// 历史恢复里仍按 sel.options 判断「分支是否存在」，对 input 恒为 false →
// 分支停在仓库默认值（main → 当前分支）→ 表现为「切了历史记录，分支和 diff 都不刷新」。
//
// 用法：BASE=http://127.0.0.1:8797 REPO_A=.../demo-repo REPO_B=.../diff-review-v2 \
//        node test/ui_history.js
//   · 前置：一个运行中、可免登录访问（auth.enabled:false）且已 /api/site/init 的实例；
//     REPO_A / REPO_B 是两个不同的 git 仓库（A 用 main→feature，B 用 HEAD~1→HEAD）。
//   · 脚本会先经 /api/diff 造两条历史，再用浏览器走一遍正反向恢复。
//   · 与 ui_journey.js 同类，不纳入 run_tests（需要浏览器与真实实例）。
'use strict';
const { chromium } = require('playwright-core');
const EXE = process.env.CHROME_PATH || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';
const BASE = (process.env.BASE || 'http://127.0.0.1:8797/').replace(/\/$/, '') + '/';
const REPO_A = process.env.REPO_A;
const REPO_B = process.env.REPO_B;

const out = [];
const ok = (n, c, x) => { out.push(!!c); console.log((c ? '  ✓ ' : '  ✗ ') + n + (!c && x ? ' —— ' + x : '')); };

async function post(path, body) {
  const res = await fetch(BASE.slice(0, -1) + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  return res.json();
}

(async () => {
  if (!REPO_A || !REPO_B) throw new Error('需要 REPO_A / REPO_B 两个仓库路径');

  // 1) 造两条历史：A(main→feature) 先、B(HEAD~1→HEAD) 后
  const a = await post('/api/diff', { repo: REPO_A, base: 'main', target: 'feature' });
  const b = await post('/api/diff', { repo: REPO_B, base: 'HEAD~1', target: 'HEAD' });
  if (!a.key || !b.key) throw new Error('造历史失败：' + JSON.stringify({ a, b }).slice(0, 300));

  const browser = await chromium.launch({ headless: true, executablePath: EXE });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errs = [];
  page.on('pageerror', e => errs.push('pageerror:' + e.message));
  page.on('console', m => { if (m.type() === 'error') errs.push('console:' + m.text().slice(0, 120)); });

  try {
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(600);
    await page.evaluate(() => localStorage.clear());
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(700);

    // 2) 现场：打开 B（HEAD~1 → HEAD）
    await page.fill('#repoPath', REPO_B);
    await page.click('#btnLoadRepo');
    await page.waitForFunction(() => !document.getElementById('baseBranch').disabled, null, { timeout: 20000 });
    await page.fill('#baseBranch', 'HEAD~1');
    await page.fill('#targetBranch', 'HEAD');
    await page.click('#btnDiff');
    await page.waitForFunction(() => document.querySelectorAll('#fileTree .titem').length > 0, null, { timeout: 30000 });
    const before = await page.evaluate(() => ({
      base: document.getElementById('baseBranch').value,
      target: document.getElementById('targetBranch').value
    }));
    ok('初始现场是 B（HEAD~1 → HEAD）', before.base === 'HEAD~1' && before.target === 'HEAD', JSON.stringify(before));

    // 3) 从历史切到 A
    await page.click('#btnHistory');
    await page.waitForSelector('#histList .hist-item', { timeout: 10000 });
    const idxA = await page.evaluate(() => [...document.querySelectorAll('#histList .hist-item')]
      .findIndex(el => /feature/.test(el.querySelector('.hist-branch').textContent)));
    ok('历史里能找到 A（main → feature）', idxA >= 0);
    if (idxA < 0) throw new Error('历史条目缺失');
    await page.evaluate(i => document.querySelectorAll('#histList .hist-item')[i].click(), idxA);
    await page.waitForTimeout(2500);

    const afterA = await page.evaluate(() => ({
      base: document.getElementById('baseBranch').value,
      target: document.getElementById('targetBranch').value,
      repo: document.getElementById('repoPath').value,
      files: [...document.querySelectorAll('#fileTree .fname')].map(e => e.textContent),
      cfgMsg: document.getElementById('cfgMsg').textContent.trim(),
      histOpen: !document.getElementById('histMask').classList.contains('hidden')
    }));
    ok('分支输入刷新为 main → feature', afterA.base === 'main' && afterA.target === 'feature', JSON.stringify({ base: afterA.base, target: afterA.target }));
    ok('仓库路径切到 A', afterA.repo === REPO_A, afterA.repo);
    ok('diff 文件列表换成 A 的文件', ['a.js', 'b.txt', 'c.js'].every(f => afterA.files.includes(f)), JSON.stringify(afterA.files));
    ok('没有报错（cfgMsg 为空）', !afterA.cfgMsg, afterA.cfgMsg);
    ok('历史弹窗已关闭', afterA.histOpen === false);

    // 4) 反向：从 A 切回 B
    await page.click('#btnHistory');
    await page.waitForSelector('#histList .hist-item', { timeout: 10000 });
    const idxB = await page.evaluate(() => [...document.querySelectorAll('#histList .hist-item')]
      .findIndex(el => /HEAD~1/.test(el.querySelector('.hist-branch').textContent)));
    await page.evaluate(i => document.querySelectorAll('#histList .hist-item')[i].click(), idxB);
    await page.waitForTimeout(2500);
    const afterB = await page.evaluate(() => ({
      base: document.getElementById('baseBranch').value,
      target: document.getElementById('targetBranch').value,
      files: [...document.querySelectorAll('#fileTree .fname')].map(e => e.textContent)
    }));
    ok('反向恢复回 HEAD~1 → HEAD', afterB.base === 'HEAD~1' && afterB.target === 'HEAD', JSON.stringify({ base: afterB.base, target: afterB.target }));
    ok('反向恢复后文件列表也变了（不是 A 的三个文件）', !['a.js', 'b.txt', 'c.js'].every(f => afterB.files.includes(f)), JSON.stringify(afterB.files));

    ok('无前端脚本错误', errs.length === 0, errs.slice(0, 3).join(' | '));
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  } finally {
    await browser.close();
  }

  const fail = out.filter(x => !x).length;
  console.log('\n结果：' + (out.length - fail) + ' 通过，' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', e); process.exit(2); });
