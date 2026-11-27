// tests/ui/u19-base-default.js —— base 默认选仓库的主分支
//
// 按 `tests/acceptance/base-default-branch.md` 写。
// 现状问题：base 默认写死成 main；仓库主分支是 master/develop 时退化成「最近活跃分支」，
// 而最近活跃的往往就是要评的那条 feature —— base 和 target 撞车，或 base 变成不相干分支。
'use strict';
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');
const { createRunner, startInstance, makeRepo } = require('../lib/harness');

const EXE = process.env.CHROME_PATH
  || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';

const R = createRunner('u19 base 默认主分支');
R.begin();

// 造仓库：mainName 是主分支名，feature 是另一条（提交时间更近，用来暴露「按活跃度猜」的问题）
function mkRepo(mainName, featureName) {
  const lines = Array.from({ length: 20 }, (_, i) => `const v${i} = ${i};`);
  const repo = makeRepo({ 'src/a.js': lines.join('\n') + '\n' });
  repo.git('branch', '-m', mainName);                       // 主分支改名（默认 main）
  repo.git('checkout', '-q', '-b', featureName);
  fs.writeFileSync(path.join(repo.dir, 'src/a.js'), lines.map((l, i) => (i === 5 ? 'const v5 = 9;' : l)).join('\n') + '\n');
  repo.git('add', '-A'); repo.git('commit', '-q', '-m', 'feature');
  // 刻意留在 feature 上：这才是真实场景（我在 feature 上干活，要评它相对主分支的 diff）。
  // 若切回主分支，「当前分支」恰好等于主分支，实现取当前分支也会绿 —— 属于假通过。
  return repo;
}

(async () => {
  const inst = await startInstance({ config: 'auth:\n  enabled: false' });
  let browser = null;
  const errs = [];
  const repos = [];
  try {
    browser = await chromium.launch({ headless: true, executablePath: EXE });
    const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
    page.on('pageerror', e => errs.push(String(e.message || e)));

    await page.goto(inst.url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(700);

    // 打开某个仓库，返回 base / target 的默认值
    const openRepo = async (dir) => {
      await page.evaluate(() => {
        const c = document.getElementById('cfgSection');
        if (c && c.classList.contains('folded')) document.getElementById('btnCfgFold').click();
      });
      await page.waitForSelector('#repoPath', { state: 'visible', timeout: 10000 });
      await page.fill('#repoPath', dir);
      await page.click('#btnLoadRepo');
      await page.waitForFunction(() => !document.getElementById('baseBranch').disabled, null, { timeout: 20000 });
      await page.waitForTimeout(400);
      return page.evaluate(() => ({
        base: document.getElementById('baseBranch').value,
        target: document.getElementById('targetBranch').value
      }));
    };

    // ---------- A1 主分支叫 main ----------
    const r1 = mkRepo('main', 'feature/x'); repos.push(r1);
    const v1 = await openRepo(r1.dir);
    R.check('A1 主分支是 main → base 默认 main', v1.base === 'main', JSON.stringify(v1));
    R.check('C2 target 默认仍是当前分支（feature/x，不受 base 改动影响）',
      v1.target === 'feature/x', JSON.stringify(v1));

    // ---------- A2 主分支叫 master（没有 main） ----------
    // 关键场景：feature 的提交时间更近，若实现按「最近活跃」猜就会选错
    const r2 = mkRepo('master', 'feature/ttl'); repos.push(r2);
    const v2 = await openRepo(r2.dir);
    R.check('A2 主分支是 master（没有 main）→ base 默认 master，不是最近活跃的 feature',
      v2.base === 'master', JSON.stringify(v2));

    // ---------- A3 主分支是 develop，且 git 记录了 origin/HEAD ----------
    const r3 = mkRepo('develop', 'feature/index'); repos.push(r3);
    const sha = r3.git('rev-parse', 'develop').trim();
    r3.git('update-ref', 'refs/remotes/origin/develop', sha);
    r3.git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop');
    const v3 = await openRepo(r3.dir);
    R.check('A3 git 里记录了 origin/HEAD → base 跟着它走（develop），不靠猜名字',
      v3.base === 'develop' || v3.base === 'origin/develop', JSON.stringify(v3));

    // ---------- C1 既无 origin/HEAD 也无 main/master → 用当前分支 ----------
    const r4 = mkRepo('trunk', 'feature/only'); repos.push(r4);
    const v4 = await openRepo(r4.dir);
    R.check('C1 没有 origin/HEAD、也没有 main/master → 退化为当前分支（feature/only）',
      v4.base === 'feature/only', JSON.stringify(v4));

    // ---------- C3 只有一条分支 ----------
    const lines = Array.from({ length: 12 }, (_, i) => `const w${i} = ${i};`);
    const r5 = makeRepo({ 'src/solo.js': lines.join('\n') + '\n' }); repos.push(r5);
    const v5 = await openRepo(r5.dir);
    R.check('C3 仓库只有一条分支 → base 与 target 都是它，不报错',
      v5.base === 'main' && v5.target === 'main', JSON.stringify(v5));

    // ---------- B1/B2 手动改 base 并真的看一次差异，刷新后仍是改的那个 ----------
    // 注意：必须点「看差异」才算用过这个现场（现场是这时候落盘的）；只改输入框不点，
    // 刷新后回到更早的现场是合理的，不能拿它验「不覆盖用户选择」。
    await openRepo(r4.dir);                    // 回到 trunk 仓库（它当前停在 feature/only）
    await page.fill('#baseBranch', 'trunk');
    await page.fill('#targetBranch', 'feature/only');
    await page.click('#btnDiff');
    await page.waitForSelector('#diffView tr[data-hunk-id]', { timeout: 20000 }).catch(() => null);
    await page.waitForTimeout(800);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2600);            // 等 restoreState 拉仓库 + 恢复差异
    const afterReload = await page.evaluate(() => ({
      base: document.getElementById('baseBranch').value,
      target: document.getElementById('targetBranch').value
    }));
    R.check('B1/B2 刷新后回到上次的现场：base/target 是上次看的那个组合（不被主分支默认值覆盖）',
      afterReload.base === 'trunk' && afterReload.target === 'feature/only', JSON.stringify(afterReload));

    R.check('全程无前端脚本错误', errs.length === 0, errs.slice(0, 3).join(' | '));
  } catch (e) {
    R.check('用例执行未抛异常', false, (e && e.message) || String(e));
  } finally {
    try { if (browser) await browser.close(); } catch (_) { /* 忽略 */ }
    try { inst.stop(); } catch (_) { /* 忽略 */ }
    repos.forEach(r => { try { r.rm(); } catch (_) { /* 忽略 */ } });
  }
  process.exit(R.done() ? 1 : 0);
})();
