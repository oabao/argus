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
    // 原来是 `await page.waitForTimeout(700)` 赌「启动够快」。这里真正要等的是启动把事件接上：
    // bootstrap() 的顺序是 initSite() → initFolds()（配置区折叠按钮的监听在这一步接上）→ initVersionBadge()。
    // initVersionBadge() 拿到 /api/version 后才会改写 #verBadge（初值是 index.html 里的占位「v—」），
    // 所以「#verBadge 已不是占位」= 启动已经走过 initFolds()，不再是靠时间赌。
    // 注意不能要求它一定是「v<数字>」：本机隔离实例里拿不到版本时会退化成 vunknown / v?（同样是「已改写」）。
    await page.waitForFunction(() => {
      const el = document.getElementById('verBadge');
      if (!el) return false;
      const t = String(el.textContent || '').trim();
      return t.length > 1 && t.indexOf('—') < 0;
    }, null, { timeout: 20000 });

    // 打开某个仓库，返回 base / target 的默认值
    //
    // ★ 这里原来是这样「等接口」的：
    //     await page.click('#btnLoadRepo');
    //     await page.waitForFunction(() => !document.getElementById('baseBranch').disabled);
    //     await page.waitForTimeout(400);          // 赌 /api/repo 已经回来
    //   两个判据都不可靠：
    //     · `disabled` 这个判据形同虚设 —— #baseBranch 只在「仓库一个分支都没有」时才禁用，
    //       点完「加载」它立刻就是可用的（applyRepo 才把它设成可用，之前压根没被禁用过），
    //       所以 waitForFunction 立刻通过，什么也没等到；
    //     · 真正决定成败的是那 400ms 固定 sleep —— 慢机器上 /api/repo 还没回来就去读值，
    //       读到的是**上一个仓库的残留值**。全量回归里 C1 拿到 A3（r3 仓库）的 origin/develop
    //       正是这么来的（单跑必过、全量偶发红）。
    //
    // ★ 现在的判据是「这一次加载真的完成了」，两条缺一不可：
    //   ① 这一次点击真正触发的 POST /api/repo 回来了 —— 用 waitForResponse 按请求体里的 repo
    //      比对，只认我们要打开的那个目录（避免串到别的请求、也避免被上一次的响应冒充）；
    //   ② UI 已经按**这个响应**重绘 —— openRepoAt() 里 applyRepo() 在 `await api(...)` 之后同步执行，
    //      但 Playwright 收到响应事件和我们下一次进页面执行之间隔着一次 IPC，所以不能「一拿到响应就读值」；
    //      这里用响应算出来的「应有 DOM 形态」（分支选项集合 + base/target + repoPath）等它落地。
    //
    //   注意：判据里**不含任何期望值**（main / master / develop / feature-only 都是被测的东西，
    //   等它们就等于把断言变成等待、永远绿）。期望的 base 取自**服务端对这一份 repo 的响应**
    //   （r.defaultBranch），不是测试写死的答案，所以只是「等加载完成」，断言仍由下面的 R.check 做。
    const openRepo = async (dir) => {
      await page.evaluate(() => {
        const c = document.getElementById('cfgSection');
        if (c && c.classList.contains('folded')) document.getElementById('btnCfgFold').click();
      });
      await page.waitForSelector('#repoPath', { state: 'visible', timeout: 10000 });

      const wantPath = path.resolve(dir);
      // ① 只认这一次的加载：POST /api/repo，且请求体里的 repo 就是刚填进去的目录
      const respP = page.waitForResponse((resp) => {
        let u;
        try { u = new URL(resp.url()); } catch (e) { return false; }
        if (u.pathname !== '/api/repo') return false;
        if (resp.request().method() !== 'POST') return false;
        let body;
        try { body = JSON.parse(resp.request().postData() || '{}'); } catch (e) { return false; }
        return path.resolve(String(body.repo || '')) === wantPath;
      }, { timeout: 30000 });

      await page.fill('#repoPath', dir);
      await page.click('#btnLoadRepo');

      const resp = await respP;
      let loaded = {};
      try { loaded = await resp.json(); } catch (e) { loaded = {}; }
      if (!resp.ok()) {
        throw new Error(`加载仓库失败（HTTP ${resp.status()}）：${loaded.error || dir}`);
      }

      // ② 用响应算出「这次应有的 DOM 形态」，等 applyRepo 落地（applyRepo/fillBranches 的完整逻辑见
      //    app/public/app.js:959）。base 的默认值 = r.defaultBranch || 'main'，target = 当前分支
      //    （不在分支列表里就退回排序第一个）—— 与 fillBranches() 的口径一致。
      const branches = Array.isArray(loaded.branches) ? loaded.branches : [];
      const wantBase = loaded.defaultBranch || 'main';
      const wantTarget = branches.includes(loaded.current) ? loaded.current : (branches[0] || '');
      await page.waitForFunction((exp) => {
        const base = document.getElementById('baseBranch');
        const target = document.getElementById('targetBranch');
        const repoInput = document.getElementById('repoPath');
        const optsEl = document.getElementById('baseBranchOpts');
        if (!base || !target || !repoInput || !optsEl) return false;
        if (base.disabled || target.disabled) return false;
        // 仓库身份：repoPath 由 openRepoAt 写成服务端解析后的路径
        if (String(repoInput.value) !== exp.repo) return false;
        // 分支选项集合必须等于这个仓库的分支列表（数量 + 逐个成员，不只是数量）
        const opts = Array.from(optsEl.options || []).map(o => o.value);
        if (opts.length !== exp.branches.length) return false;
        for (const n of exp.branches) if (opts.indexOf(n) < 0) return false;
        // 最后才看回填的分支值：它是这次响应算出来的，不是测试的期望值
        return base.value === exp.base && target.value === exp.target;
      }, { repo: String(loaded.repo || ''), branches, base: wantBase, target: wantTarget }, { timeout: 20000 });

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
    const PICK = { base: 'trunk', target: 'feature/only' };   // 手动选的组合（不是默认值，所以可以拿它当「已落盘」的判据）
    await openRepo(r4.dir);                    // 回到 trunk 仓库（它当前停在 feature/only）
    await page.fill('#baseBranch', PICK.base);
    await page.fill('#targetBranch', PICK.target);
    await page.click('#btnDiff');
    await page.waitForSelector('#diffView tr[data-hunk-id]', { timeout: 20000 }).catch(() => null);
    // 原来是固定 `waitForTimeout(800)`「给它一点时间」。这里真正要等的是「这次现场已经落盘」——
    // 下一步 reload 能不能恢复，全靠 dw_state 里已经写好了 base/target（saveState() 在 loadDiff 结尾
    // 同步写，位置紧跟 renderAll() 之后；但这个先后不该由 sleep 来赌）。
    // 判据用的是我们**刚手动填进去**的组合（PICK），不是被测的默认值，所以不构成「自己等自己」。
    await page.waitForFunction((p) => {
      try {
        const s = JSON.parse(localStorage.getItem('dw_state') || 'null') || {};
        return s.base === p.base && s.target === p.target;
      } catch (e) { return false; }
    }, PICK, { timeout: 20000 }).catch(() => null);

    await page.reload({ waitUntil: 'domcontentloaded' });
    // 原来是固定 `waitForTimeout(2600)`「等 restoreState 拉仓库 + 恢复差异」。改成等**结构性结果**：
    // 刷新后 restoreState() 的顺序是 openRepoAt（POST /api/repo）→ 回填 base/target → loadDiff（POST /api/diff）
    // → 渲染差异行（app/public/app.js:935）。所以「差异行出现」⇒ 前三步都做完了。
    // 这个判据故意不看 base/target 的值 —— 那正是下面要断言的东西，等它就等于自己等自己。
    await page.waitForSelector('#diffView tr[data-hunk-id]', { timeout: 30000 }).catch(() => null);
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
