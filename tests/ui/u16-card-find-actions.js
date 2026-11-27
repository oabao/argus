// tests/ui/u16-card-find-actions.js —— 说明卡里「检查发现」的两个动作（v2.15.48）
//
// 用户实测两处：
//   ① 放大态左栏点「详情 ›」没反应；
//   ② 点「引用到追问」把整条发现（标题/位置/问题/依据/建议/指令）一股脑塞进输入框，
//      用户还要补自己的问题，前面先压一大坨，而且会冲掉已经打的字。
//
// 根因：
//   ① bindCardFindings 只选 .card-finding（常态说明卡），放大态左栏条目 class 是 .exp-find
//      → 整条和「详情 ›」都没绑上事件；
//   ② quoteFinding 直接 input.value = 整段。
//
// 现在语义（本用例钉住）：
//   · 放大态条目能打开详情（点整条 = 点「详情 ›」）；
//   · 「引用到追问」→ 完整内容挂引用条（一行摘要 + title 全文），输入框留空给用户自己写，
//     已输入的草稿不被冲掉；
//   · 发送时 by withCardRef 把完整内容带给模型 —— 从 /api/ask 请求体看，不能靠界面文字猜。
'use strict';
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');
const { createRunner, startInstance, makeRepo } = require('../lib/harness');

const EXE = process.env.CHROME_PATH
  || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';

const R = createRunner('u16 说明卡发现条目：详情可点 / 引用走引用条');
R.begin();

(async () => {
  const inst = await startInstance({ config: 'auth:\n  enabled: false' });
  let repo = null;
  let browser = null;
  const errs = [];
  try {
    // 40 行文件、改第 20 行（与 u12 同款，够渲染代码段）
    const lines = Array.from({ length: 40 }, (_, i) => `const v${i} = ${i};`);
    const changed = lines.slice();
    changed[19] = 'const v19 = 999;';
    repo = makeRepo({ 'lib/x.js': lines.join('\n') + '\n' }, { change: { files: { 'lib/x.js': changed.join('\n') + '\n' } } });

    browser = await chromium.launch({ headless: true, executablePath: EXE });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', e => errs.push(String(e.message || e)));

    // 抓 /api/ask 的请求体：引用有没有拼进 question，只能从发出去的请求看
    const asked = [];
    page.on('request', r => {
      if (r.url().includes('/api/ask') && r.method() === 'POST') {
        try { asked.push(JSON.parse(r.postData() || '{}')); } catch (e) { /* 忽略 */ }
      }
    });
    // 追问直接给假响应，避免真去调模型（本用例只关心「发出去的是什么」）
    await page.route('**/api/ask', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ answer: '（假答案）' }) }));

    // 先经 /api/diff 拿到 key 与 hunkId，把产物直接写进 store（与后端同契约），
    // 再打开页面 —— 聚焦「条目动作」本身，不依赖模型/队列
    const d = await inst.api('POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature', full: true });
    const key = (d.json || {}).key || '';
    const hunkId = ((d.json || {}).files || []).flatMap(f => (f.hunks || []).map(h => h.id))[0] || '';
    R.check('前置：/api/diff 拿到 key 与 1 处改动',
      d.status === 200 && !!key && /^[0-9a-f]{8}$/.test(hunkId), 'key=' + key + ' hunk=' + hunkId);
    if (key && hunkId) {
      const storeFile = path.join(inst.dir, 'data', 'reviews', key + '.json');
      const store = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
      store.hunks = store.hunks || {};
      store.hunks[hunkId] = store.hunks[hunkId] || {};
      store.hunks[hunkId].file = 'lib/x.js';
      store.hunks[hunkId].body = '**改动逻辑**：把 `v19` 从 19 改成 999。\n\n**影响面**：只影响内部常量。';
      store.findings = store.findings || {};
      store.findings[hunkId] = [
        {
          id: 'f1', hunkId: hunkId, file: 'lib/x.js', severity: 'major', category: 'bug', confidence: 'low',
          title: '阈值抬到 999 未同步下游', description: '上游改了阈值，下游仍按 100 判断。',
          evidence: 'lib/x.js:20 阈值 999；lib/x.js:44 仍写 100', suggestion: '同步下游常量', status: 'draft'
        },
        {
          id: 'f2', hunkId: hunkId, file: 'lib/x.js', severity: 'minor', category: 'style', confidence: 'low',
          title: '三处同类阈值可提为具名常量', description: '重复字面量。', evidence: 'lib/x.js:18-20', status: 'draft'
        }
      ];
      fs.writeFileSync(storeFile, JSON.stringify(store, null, 2), 'utf8');
    }

    await page.goto(inst.url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(900);
    await page.evaluate(() => {
      const c = document.getElementById('cfgSection');
      if (c && c.classList.contains('folded')) document.getElementById('btnCfgFold').click();
    });
    await page.fill('#repoPath', repo.dir);
    await page.click('#btnLoadRepo');
    await page.waitForFunction(() => !document.getElementById('baseBranch').disabled, null, { timeout: 20000 });
    await page.waitForTimeout(400);
    await page.fill('#baseBranch', 'main');
    await page.fill('#targetBranch', 'feature');
    await page.click('#btnDiff');
    await page.waitForSelector('#diffView tr[data-hunk-id]', { timeout: 20000 });
    await page.waitForTimeout(600);


    // 打开说明卡（点改动行）→ 放大
    const row = await page.$('#diffView tr[data-hunk-id]');
    const rb = await row.boundingBox();
    await page.mouse.click(rb.x + 60, rb.y + rb.height / 2);
    await page.waitForFunction(() => !document.getElementById('card').classList.contains('hidden'), null, { timeout: 8000 });
    await page.waitForTimeout(400);
    await page.click('#cardExpand');
    await page.waitForTimeout(500);

    const items = await page.evaluate(() => ({
      expanded: document.getElementById('card').classList.contains('expanded'),
      n: document.querySelectorAll('#cardExpFind .exp-find').length,
      quoteBtns: document.querySelectorAll('#cardExpFind .exp-find .cf-quote').length
    }));
    R.check('前置：放大态左栏列出 2 条检查发现', items.expanded && items.n === 2 && items.quoteBtns === 2, JSON.stringify(items));

    // ---------- 1. 点「详情 ›」要能打开详情面板（修复前：完全没反应） ----------
    await page.evaluate(() => {
      const more = document.querySelector('#cardExpFind .exp-find .cf-more');
      if (more) more.click();
    });
    await page.waitForTimeout(600);
    const fdOpen = await page.evaluate(() => {
      const m = document.getElementById('fdMask');
      return { visible: !!m && !m.classList.contains('hidden'), title: (document.getElementById('fdTitle') || {}).textContent || '' };
    });
    R.check('FIND-ACT 放大态点「详情 ›」能打开发现详情面板', fdOpen.visible, JSON.stringify(fdOpen));
    R.check('FIND-ACT 详情面板标题是这条发现的标题（不是空壳）', /阈值抬到 999/.test(fdOpen.title), fdOpen.title);
    // 关掉详情，继续测引用
    await page.evaluate(() => { const b = document.getElementById('fdClose'); if (b) b.click(); });
    await page.waitForTimeout(300);

    // ---------- 2. 引用到追问：输入框留空、引用条显示一行摘要 ----------
    await page.evaluate(() => { document.querySelector('#cardExpFind .exp-find .cf-quote').click(); });
    await page.waitForTimeout(300);
    const quoted = await page.evaluate(() => {
      const bar = document.getElementById('cardRefBar');
      const txt = document.getElementById('cardRefText');
      return {
        barVisible: !!bar && !bar.classList.contains('hidden'),
        text: (txt || {}).textContent || '',
        title: (txt || {}).title || '',
        input: (document.getElementById('askInput') || {}).value || '',
        focused: document.activeElement && document.activeElement.id === 'askInput'
      };
    });
    R.check('FIND-ACT 引用后输入框保持空白（不再把整段塞进去）', quoted.input.trim() === '', JSON.stringify(quoted.input.slice(0, 80)));
    R.check('FIND-ACT 引用条出现且只显示一行摘要（含严重度+标题）',
      quoted.barVisible && /严重/.test(quoted.text) && /阈值抬到 999/.test(quoted.text) && quoted.text.length <= 140,
      JSON.stringify(quoted.text));
    R.check('FIND-ACT 摘要里不含「依据：」这类正文（正文挂在 title 里，不占界面）',
      !/依据：/.test(quoted.text) && /依据：/.test(quoted.title), JSON.stringify({ text: quoted.text, titleLen: quoted.title.length }));
    R.check('FIND-ACT 输入框拿到焦点（可以直接写自己的问题）', quoted.focused === true, String(quoted.focused));

    // ---------- 3. 已有草稿时引用不冲掉草稿 ----------
    await page.fill('#askInput', '这个阈值下游到底会不会受影响？');
    await page.evaluate(() => { document.querySelectorAll('#cardExpFind .exp-find .cf-quote')[1].click(); });
    await page.waitForTimeout(250);
    const kept = await page.evaluate(() => (document.getElementById('askInput') || {}).value || '');
    R.check('FIND-ACT 引用另一条时不清空用户已写的草稿', /会不会受影响/.test(kept), JSON.stringify(kept));

    // ---------- 4. 发送时把完整内容带给模型（看 /api/ask 请求体） ----------
    await page.click('#btnAsk');
    await page.waitForTimeout(700);
    const q = (asked[0] && asked[0].question) || (asked[0] && asked[0].q) || '';
    R.check('FIND-ACT 发出去的问题以【引用检查发现】开头（用户看到的是自己的原话）', /【引用检查发现】/.test(q), JSON.stringify(q.slice(0, 120)));
    // 注意：这里发出去的是**后引用**的那条（第 2 条「三处同类阈值」）——
    // 引用是替换语义，不是叠加（下一条断言会验「只有一段材料」）。
    R.check('FIND-ACT 引用内容带上了依据与问题正文（模型看到的是完整信息）',
      q.includes('依据：lib/x.js:18-20') && /重复字面量/.test(q), JSON.stringify(q.slice(0, 400)));
    R.check('FIND-ACT 用户自己的问题也在里面', /这个阈值下游到底会不会受影响/.test(q), JSON.stringify(q.slice(0, 400)));
    R.check('FIND-ACT 引用只有一条（后引用的替换前一条，不会叠成两段材料）',
      (q.match(/【引用检查发现】/g) || []).length === 1, JSON.stringify((q.match(/【引用检查发现】/g) || []).length));

    // ---------- 5. 发送后引用条清空 ----------
    const afterSend = await page.evaluate(() => {
      const bar = document.getElementById('cardRefBar');
      return { hidden: !bar || bar.classList.contains('hidden'), input: (document.getElementById('askInput') || {}).value || '' };
    });
    R.check('FIND-ACT 发送后引用条与输入框都清空（引用不会带到下一个问题）',
      afterSend.hidden && afterSend.input.trim() === '', JSON.stringify(afterSend));

    // ---------- 6. 委托的收益：新增第三种形态也不用重新绑定 ----------
    // 这条直击 v2.15.46 的病根（同一个语义两份渲染，各自按 class 绑定，新增/改动一种就漏）。
    // 现在绑定按属性在 #card 上委托，所以这里现插一个「未来形态」的节点，点击应当直接可用。
    const faked = await page.evaluate((hid) => {
      const box = document.getElementById('cardExpFind') || document.getElementById('cardBody');
      if (!box) return false;
      const d = document.createElement('div');
      d.id = 'fakeFindItem';
      d.setAttribute('data-find-hid', hid);
      d.setAttribute('data-find-li', '1');
      d.textContent = '假想的新形态';
      box.appendChild(d);
      return true;
    }, hunkId);
    if (faked) {
      await page.evaluate(() => { const b = document.getElementById('fdMask'); if (b && !b.classList.contains('hidden')) document.getElementById('fdClose').click(); });
      await page.waitForTimeout(200);
      await page.click('#fakeFindItem');
      await page.waitForTimeout(500);
      const openByFake = await page.evaluate(() => {
        const m = document.getElementById('fdMask');
        return !!m && !m.classList.contains('hidden');
      });
      R.check('FIND-ACT 新增形态只要带 data-find-hid/li 就自动可用（委托绑定，不用改绑定代码）',
        openByFake === true, String(openByFake));
    }

    R.check('FIND-ACT 全程无前端脚本错误', errs.length === 0, errs.join(' | '));
  } catch (e) {
    R.check('用例执行未抛异常', false, (e && e.message) || String(e));
  } finally {
    try { if (browser) await browser.close(); } catch (_) { /* 忽略 */ }
    try { inst.stop(); } catch (_) { /* 忽略 */ }
  }
  process.exit(R.done() ? 1 : 0);
})();
