// tests/ui/u18-history-delete.js —— 历史记录可删除
//
// 按 `tests/acceptance/history-delete.md` 写。用户实测：历史里堆了很多试过的分支组合，
// 没有删除入口，只能一直留着。
//
// 只断言用户可见结果：行上有删除入口、点了先确认、确认后消失且服务端真删、取消不删、
// 点删除不会顺手把这条历史打开、删完再看同一对分支是全新产物。
'use strict';
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');
const { createRunner, startInstance, makeRepo } = require('../lib/harness');

const EXE = process.env.CHROME_PATH
  || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';

const R = createRunner('u18 历史记录删除');
R.begin();

(async () => {
  const inst = await startInstance({ config: 'auth:\n  enabled: false' });
  let browser = null;
  const errs = [];
  try {
    const lines = Array.from({ length: 30 }, (_, i) => `const v${i} = ${i};`);
    const feat = lines.slice(); feat[9] = 'const v9 = 111;';
    const hot = lines.slice(); hot[19] = 'const v19 = 222;';
    const repo = makeRepo({ 'src/a.js': lines.join('\n') + '\n' }, { change: { files: { 'src/a.js': feat.join('\n') + '\n' } } });
    repo.git('checkout', '-q', '-b', 'hotfix', 'main');
    fs.writeFileSync(path.join(repo.dir, 'src/a.js'), hot.join('\n') + '\n');
    repo.git('add', '-A'); repo.git('commit', '-q', '-m', 'hotfix');
    repo.git('checkout', '-q', 'main');

    // 造两条历史（两对分支各看一次差异）
    const d1 = await inst.api('POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature', full: true });
    const d2 = await inst.api('POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'hotfix', full: true });
    const key1 = (d1.json || {}).key || '';
    const key2 = (d2.json || {}).key || '';
    R.check('前置：造出两条历史（两个分支对）', !!key1 && !!key2 && key1 !== key2, key1 + ' / ' + key2);

    const reviewsDir = path.join(inst.dir, 'data', 'reviews');
    const fileOf = (k) => path.join(reviewsDir, k + '.json');

    browser = await chromium.launch({ headless: true, executablePath: EXE });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.on('pageerror', e => errs.push(String(e.message || e)));

    // 原生确认框：按用例剧本接受或取消
    let dialogAnswer = 'accept';
    const dialogs = [];
    page.on('dialog', async (d) => {
      dialogs.push({ type: d.type(), message: d.message() });
      if (dialogAnswer === 'accept') await d.accept(); else await d.dismiss();
    });

    await page.goto(inst.url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(700);

    const openHistory = async () => {
      await page.click('#btnHistory');
      await page.waitForFunction(() => !document.getElementById('histMask').classList.contains('hidden'), null, { timeout: 8000 });
      await page.waitForTimeout(400);
    };
    const rows = () => page.evaluate(() => {
      const list = document.getElementById('histList');
      if (!list) return [];
      return [...list.querySelectorAll('.hist-item')].map(el => (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60));
    });
    const delBtns = () => page.evaluate(() => {
      const list = document.getElementById('histList');
      if (!list) return [];
      return [...list.querySelectorAll('.hist-item')].map(el =>
        [...el.querySelectorAll('button')].some(b => /删除/.test(b.textContent || '')));
    });
    const clickDel = (n) => page.evaluate((idx) => {
      const item = [...document.querySelectorAll('#histList .hist-item')][idx || 0];
      if (!item) return false;
      const btn = [...item.querySelectorAll('button')].find(b => /删除/.test(b.textContent || ''));
      if (!btn) return false;
      btn.click();
      return true;
    }, n);

    // ---------- A1 每行都有删除入口 ----------
    await openHistory();
    const r1 = await rows();
    const b1 = await delBtns();
    R.check('前置：历史列表里有两行', r1.length === 2, JSON.stringify(r1));
    R.check('A1 每一行都能看到删除入口', b1.length === 2 && b1.every(Boolean), JSON.stringify(b1));

    // ---------- C1 点删除不会顺手把这条历史打开（恢复） ----------
    const beforeRestore = await page.evaluate(() => ({
      histHidden: document.getElementById('histMask').classList.contains('hidden'),
      repoVal: (document.getElementById('repoPath') || {}).value || ''
    }));
    dialogAnswer = 'dismiss';        // 先走取消，顺便验 C1
    await clickDel(0);
    await page.waitForTimeout(500);
    const afterCancel = await page.evaluate(() => ({
      histHidden: document.getElementById('histMask').classList.contains('hidden'),
      repoVal: (document.getElementById('repoPath') || {}).value || ''
    }));
    R.check('C1 点「删除」不会顺手把这条历史打开（恢复流程不触发）',
      afterCancel.histHidden === beforeRestore.histHidden && afterCancel.repoVal === beforeRestore.repoVal,
      JSON.stringify({ before: beforeRestore, after: afterCancel }));

    // ---------- A2 + A4 取消 → 不删 ----------
    const r2 = await rows();
    R.check('A4 确认弹窗里选「取消」→ 条数不变', r2.length === 2, JSON.stringify(r2));
    R.check('A2 点删除前会先问一句（确认框出现过）', dialogs.length >= 1, JSON.stringify(dialogs));
    R.check('A2 确认文案说清会删什么（不是干巴巴的"确定？"）',
      /删除/.test((dialogs[0] && dialogs[0].message) || '') && /(说明|发现|评论|流程图|历史)/.test((dialogs[0] && dialogs[0].message) || ''),
      (dialogs[0] && dialogs[0].message) || '');

    // B2 准备：删除前给两条历史各造一个流程图目录，删完看「被删的没了、另一条还在」
    const flowRoot = path.join(inst.dir, 'data', 'flowcharts');
    for (const k of [key1, key2]) {
      fs.mkdirSync(path.join(flowRoot, k), { recursive: true });
      fs.writeFileSync(path.join(flowRoot, k, 'h1.html'), '<html>flow</html>');
    }
    R.check('B2（准备）两条历史各有一个流程图目录',
      fs.existsSync(path.join(flowRoot, key1, 'h1.html')) && fs.existsSync(path.join(flowRoot, key2, 'h1.html')),
      'flowcharts 准备失败');

    // ---------- A3 确认 → 真删 ----------
    const firstKey = await page.evaluate(() => {
      // 从列表顺序取第一条对应的 key（列表按打开时间倒序，最新在前）
      const el = document.querySelector('#histList .hist-item');
      return el ? el.getAttribute('data-key') : '';
    });
    dialogAnswer = 'accept';
    await clickDel(0);
    await page.waitForTimeout(900);
    const r3 = await rows();
    R.check('A3 确认后这条从列表里消失', r3.length === 1, JSON.stringify(r3));
    if (firstKey) {
      R.check('B1 服务端对应的评审产物已删除（不是只在界面上藏起来）',
        !fs.existsSync(fileOf(firstKey)), firstKey + ' 仍存在');
    } else {
      R.skipCase('B1 产物文件已删除', '列表项没有暴露 data-key，无法定位文件名');
    }
    const remainKeys = [key1, key2].filter(k => fs.existsSync(fileOf(k)));
    R.check('B3 另一条历史不受影响（仍在磁盘上）', remainKeys.length === 1, JSON.stringify(remainKeys));

    // B2：被删那条的流程图目录应当一并清掉，另一条的不受影响
    const keptNow = remainKeys[0];
    const goneKey = firstKey || [key1, key2].find(k => k !== keptNow) || '';
    if (goneKey) {
      R.check('B2 被删历史的流程图目录一并清掉（不留孤儿）',
        !fs.existsSync(path.join(flowRoot, goneKey)), goneKey + ' 的流程图目录仍存在');
      R.check('B2 别的历史的流程图不受影响',
        fs.existsSync(path.join(flowRoot, keptNow, 'h1.html')), keptNow + ' 的流程图被误删了');
    } else {
      R.skipCase('B2 流程图连带清理', '无法定位被删除的那条 key');
    }

    // ---------- A3 续：关掉重开，删掉的不再出现 ----------
    await page.evaluate(() => { const b = document.getElementById('btnHistClose'); if (b) b.click(); });
    await page.waitForTimeout(300);
    await openHistory();
    const r4 = await rows();
    R.check('A3 关掉再打开历史，删掉的那条不会再出现（真删了）', r4.length === 1, JSON.stringify(r4));

    // ---------- C2 删完再看同一对分支 → 全新产物 ----------
    const keptKey = remainKeys[0];
    const keptTarget = keptKey === key1 ? 'feature' : 'hotfix';
    const goneTarget = keptTarget === 'feature' ? 'hotfix' : 'feature';
    await page.evaluate(() => { const b = document.getElementById('btnHistClose'); if (b) b.click(); });
    await page.waitForTimeout(300);
    const again = await inst.api('POST', '/api/diff', { repo: repo.dir, base: 'main', target: goneTarget });
    R.check('C2 删掉后再看同一对分支：仍有差异可看（不是把仓库也动了）',
      again.status === 200 && ((again.json || {}).files || []).length > 0, JSON.stringify(again.status));
    R.check('C2 且是全新产物（说明/发现清空了）',
      !((again.json || {}).hasReview), JSON.stringify((again.json || {}).hasReview));

    // ---------- C3 非法/不存在的标识要明确报错 ----------
    const bad = await inst.api('POST', '/api/store/clear', { key: '../../etc/passwd' });
    R.check('C3 传不合法的历史标识 → 明确拒绝（400/404），不假装成功', bad.status >= 400, String(bad.status));
    const missing = await inst.api('POST', '/api/store/clear', { key: '0123456789abcdef' });
    R.check('C3 删除不存在的历史 → 明确报错（不是静默 200）', missing.status === 404, String(missing.status));

    R.check('全程无前端脚本错误', errs.length === 0, errs.slice(0, 3).join(' | '));
  } catch (e) {
    R.check('用例执行未抛异常', false, (e && e.message) || String(e));
  } finally {
    try { if (browser) await browser.close(); } catch (_) { /* 忽略 */ }
    try { inst.stop(); } catch (_) { /* 忽略 */ }
  }
  process.exit(R.done() ? 1 : 0);
})();
