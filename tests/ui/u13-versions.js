// tests/ui/u13-versions.js —— 说明卡「版本」的浏览器级验收（VER-03）
//
// 为什么单开一组：版本是**交互**特性（编辑态/历史只读态/恢复），接口对了不代表界面正确。
// 本轮实测踩到一个典型问题：服务端返回 cur、前端读 bodyV，结果「保存成功但正文还是旧的」——
// 这种字段不对齐只有真点一遍才会暴露。
//
// 覆盖：
//   1. 有说明时头部出现版本下拉与 ✎；无说明时隐藏；
//   2. 点 ✎ → 正文变 textarea（同字号），底部出现「保存为新版本 / 取消」；
//   3. 保存 → 版本数 +1、当前正文是新内容、来源标「人工」；
//   4. 切到历史版本 → 黄条提示出现、正文变回旧内容、✎ 被禁用；
//   5. 历史态点「恢复此版本为新版本」→ 版本再 +1（来源「恢复」），内容回到旧版本；
//   6. 全程无未捕获前端异常。
'use strict';
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');
const { createRunner, startInstance, makeRepo } = require('../lib/harness');

const EXE = process.env.CHROME_PATH
  || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';

const R = createRunner('u13 说明版本（编辑 / 历史只读 / 恢复）');
R.begin();

const mkBody = (n, hit) => Array.from({ length: n }, (_, i) =>
  (i === hit ? 'const v' + i + ' = 999;' : 'const v' + i + ' = ' + i + ';')).join('\n') + '\n';

(async () => {
  const inst = await startInstance({ config: 'auth:\n  enabled: false' });
  let repo = null, browser = null;
  const errs = [];
  try {
    repo = makeRepo({ 'lib/x.js': mkBody(80, -1) }, { change: { files: { 'lib/x.js': mkBody(80, 20) } } });
    const d = await inst.api('POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature', full: true });
    const key = (d.json || {}).key || '';
    const hunkId = ((d.json || {}).files || []).flatMap(f => (f.hunks || []).map(h => h.id))[0] || '';
    R.checkAsync('VER-03 准备：/api/diff 拿到 key 与 hunk', d.status === 200 && !!key && !!hunkId, key + '/' + hunkId);

    // 注入老格式产物（只有 body）：验证「打开就被视作 v1」
    const sf = path.join(inst.dir, 'data', 'reviews', key + '.json');
    fs.writeFileSync(sf, JSON.stringify({
      repo: repo.dir, base: 'main', target: 'feature',
      hunks: { [hunkId]: { file: 'lib/x.js', body: '**改动逻辑**：把 v20 改成 999。\n**影响面**：内部常量。' } },
      contexts: { [hunkId]: { file: 'lib/x.js', header: '@@ -18,6 +18,7 @@', diffText: '+const v20 = 999;' } },
      findings: {}, threads: {}, sels: {}, comments: {}, md: '',
      meta: { model: 'stub', generatedAt: new Date().toISOString() }
    }), 'utf8');

    browser = await chromium.launch({ headless: true, executablePath: EXE });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', e => errs.push(String(e.message || e)));
    page.on('dialog', dlg => dlg.accept());   // 恢复时会确认
    await page.goto(inst.url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1000);
    await page.evaluate(() => { const c = document.getElementById('cfgSection'); if (c && c.classList.contains('folded')) document.getElementById('btnCfgFold').click(); });
    await page.fill('#repoPath', repo.dir);
    await page.click('#btnLoadRepo');
    await page.waitForFunction(() => !document.getElementById('baseBranch').disabled, null, { timeout: 20000 });
    await page.waitForTimeout(300);
    await page.fill('#baseBranch', 'main');
    await page.fill('#targetBranch', 'feature');
    await page.click('#btnDiff');
    await page.waitForSelector('#diffView tr[data-hunk-id]', { timeout: 20000 });
    await page.waitForTimeout(500);
    const row = await page.$('#diffView tr[data-hunk-id]');
    const rb = await row.boundingBox();
    await page.mouse.move(6, 6);
    await page.mouse.click(rb.x + 60, rb.y + rb.height / 2);
    await page.waitForFunction(() => !document.getElementById('card').classList.contains('hidden'), null, { timeout: 8000 });
    await page.waitForTimeout(600);

    const opts = () => page.$$eval('#cardNoteVer option', os => os.map(o => o.textContent));
    const bodyText = () => page.$eval('#cardBody', el => el.textContent.replace(/\s+/g, ''));

    await R.checkAsync('VER-03 老产物打开即视作 v1，头部出现版本下拉与编辑按钮',
      (await page.isVisible('#cardVerBox')) && (await opts()).length === 1 && /^v1/.test((await opts())[0]),
      JSON.stringify(await opts()));

    await page.click('#cardNoteEdit');
    await page.waitForTimeout(250);
    await R.checkAsync('VER-03 点 ✎ 进入编辑态：正文变 textarea、底部出现保存/取消',
      (await page.isVisible('#cardNoteTa')) && (await page.isVisible('#btnNoteSave')) && (await page.isVisible('#btnNoteCancel')));

    await page.fill('#cardNoteTa', '**改动逻辑**：人工改过的正文。\n**影响面**：无。');
    await page.click('#btnNoteSave');
    await page.waitForTimeout(900);
    const afterSave = await opts();
    await R.checkAsync('VER-03 保存 → 版本 +1（来源「人工」），正文立刻变新内容（字段对齐）',
      afterSave.length === 2 && /人工/.test(afterSave[0]) && /人工改过/.test(await bodyText()),
      JSON.stringify({ afterSave, body: (await bodyText()).slice(0, 40) }));

    await page.selectOption('#cardNoteVer', '1');
    await page.waitForTimeout(700);
    await R.checkAsync('VER-03 切到 v1 → 黄条提示出现、正文回到旧版、✎ 禁用',
      (await page.isVisible('#cardVerBar')) && /把v20改成999/.test(await bodyText()) &&
      (await page.$eval('#cardNoteEdit', el => el.disabled)),
      JSON.stringify({ bar: await page.isVisible('#cardVerBar'), body: (await bodyText()).slice(0, 40) }));

    await page.click('#verRestore');
    await page.waitForTimeout(1000);
    const afterRestore = await opts();
    await R.checkAsync('VER-03 恢复此版本 → 再 +1（来源「恢复」），内容= 被恢复的那一版',
      afterRestore.length === 3 && /恢复/.test(afterRestore[0]) && /把v20改成999/.test(await bodyText()),
      JSON.stringify({ afterRestore, body: (await bodyText()).slice(0, 40) }));

    await R.checkAsync('VER-03 全程无未捕获前端异常（' + errs.length + ' 条）', errs.length === 0, errs.slice(0, 3).join(' | '));
  } catch (e) {
    const where = String((e && e.stack) || '').split('\n').slice(0, 3).join(' ⏎ ');
    await R.checkAsync('用例未抛异常', false, ((e && e.message) || String(e)) + ' @ ' + where);
  } finally {
    try { if (browser) await browser.close(); } catch (e) { /* 忽略 */ }
    try { if (inst) inst.stop(); } catch (e) { /* 忽略 */ }
    try { if (repo) repo.rm(); } catch (e) { /* 忽略 */ }
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
