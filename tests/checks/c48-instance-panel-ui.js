// tests/checks/c48-instance-panel-ui.js —— 「已接入的 GitLab」实例面板 UI（T11–T14）
//
// 用户报障起点：「GitLab Merge Request 弹窗里只有项目搜索、回链配置、Webhook 地址生成器，
// 没有实例列表」—— 后端接口通了但界面 0 行，等于用不上。这条用例就是那一眼的回归。
//
// 覆盖（每条都对应 PRD 的验收点编号）：
//   P0-1  新增实例（空态主按钮 → 草稿卡片 → 保存 → 列表多一张卡片）
//   P0-2  编辑实例（令牌框 placeholder「留空表示不修改」、value 为空；留空保存后 tokenUpdatedAt 不变）
//   P0-3  删除实例（三段确认文案 → 卡片消失）
//   P0-5  组合下拉**只列 team**（personal 一律不出现）
//   P0-10 viewer 只读（所有输入/按钮 disabled + 原因可见）
//   P0-11 明文令牌不进 DOM（页面 HTML 里搜不到填进去的令牌）
//   P0-8  复制出来的 Webhook 地址带 ?gl=gli_
//   P1-1  状态点 + 一句结论（测试连接后显示认到的账号）
//   P1-4  自动评审开关可点
//   窄屏 900×700：无横向滚动条，复制/删除按钮仍可见可点
//
// 用法：NODE_PATH=<node_modules> node tests/checks/c48-instance-panel-ui.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const H = require('../lib/harness');
const { createRunner, startInstance, httpJsonAs, login } = H;

let chromium;
try {
  ({ chromium } = require('playwright-core'));
} catch (e) {
  console.error('缺少 playwright-core（' + e.message + '）\n提示：NODE_PATH=<node_modules 所在目录> node tests/checks/c48-instance-panel-ui.js');
  process.exit(2);
}

const R = createRunner('已接入的 GitLab 实例面板 UI（P0-1/2/3/5/8/10/11、P1-1/4）');

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const base = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
  try {
    for (const d of fs.readdirSync(base)) {
      if (!d.startsWith('chromium_headless_shell-')) continue;
      const p = path.join(base, d, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell');
      if (fs.existsSync(p)) return p;
    }
  } catch (e) { /* 后面按默认路径试 */ }
  return undefined;
}

// 假 GitLab 提供连接检测、项目列表与 MR 接口。
function startFakeGitlab() {
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      const u = req.url || '';
      res.setHeader('Content-Type', 'application/json');
      if (/\/api\/v4\/user$/.test(u)) return res.end(JSON.stringify({ username: 'bot-ui', name: 'Bot UI' }));
      if (/\/api\/v4\/version$/.test(u)) return res.end(JSON.stringify({ version: '16.5.0' }));
      if (req.method === 'GET' && u.split('?')[0] === '/api/v4/projects') return res.end('[]');
      if (/\/notes$/.test(u)) return res.end(JSON.stringify({ id: 1 }));
      if (/\/merge_requests\/\d+\/changes$/.test(u)) return res.end(JSON.stringify({ changes: [] }));
      res.statusCode = 404; res.end('{}');
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// 假令牌（**故意不带 `glpat-` 前缀**）：本文件随包分发，带真实前缀的字符串会被
// scripts/pack-linux.sh 的密钥闸门判成「疑似密钥」而中止出包（那道闸门是对的，改测试不改闸门）。
// 下面「页面上只有掩码」的断言由它推出期望值，不另写一份字面量。
const FAKE_TOKEN_SEED = 'fake-token-config-import-0001';
const FAKE_TOKEN_MASK = FAKE_TOKEN_SEED.slice(0, 4) + '***';   // 与 secrets.mask() 同口径：前 4 位 + ***

(async () => {
  R.begin();
  let inst = null, fake = null, browser = null;
  const shots = [];
  try {
    fake = await startFakeGitlab();
    // config 里带 gitlab 段 → 首次启动播出一条名为「默认」的实例（同时验证 P1-6 的升级引导）
    inst = await startInstance({
      config: [
        'gitlab:',
        '  baseUrl: http://127.0.0.1:' + fake.port,
        '  token: ' + FAKE_TOKEN_SEED,
        '  webhookSecret: ui-secret-0001',
        '  autoReview:',
        '    explain: true'
      ].join('\n')
    });
    const P = inst.port;
    const ck = await login(P, 'argus_qa', 'qa-pass-123456');
    const api = (m, p, b) => httpJsonAs(P, m, p, b, ck);

    // 造两条组合：一条个人、一条团队（工具池为空，落盘即可 —— 这里只验下拉的**过滤**）
    const metaDir = path.join(inst.dir, 'data', 'meta');
    const mkPreset = (id, name, scope) => fs.writeFileSync(path.join(metaDir, `presets.${id}.json`), JSON.stringify({
      id, name, scope, owner: scope === 'team' ? '' : 'argus_qa',
      models: ['m1'], agents: [], viaAgent: false, arbitrator: false, arbitratorTool: '', sessionReuse: false,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z'
    }));
    mkPreset('ps_aaaabbbb', '我的私人组合', 'personal');
    mkPreset('ps_ccccdddd', '团队严格评审', 'team');

    browser = await chromium.launch({ executablePath: findChrome(), headless: true });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'http://127.0.0.1:' + P });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push('pageerror: ' + (e && e.message)));
    page.on('console', m => {
      if (m.type() !== 'error') return;
      // 静态资源 404（favicon 之类）不是前端 JS 缺陷；真正的接口 404 由下面的 response 监听记录
      if (/Failed to load resource/.test(m.text())) return;
      errors.push('console: ' + m.text());
    });
    const bad404 = [];
    page.on('response', r => {
      if (r.status() !== 404) return;
      const u = r.url();
      if (/favicon\.ico$/.test(u)) return;          // 浏览器自动请求，与产品无关
      bad404.push(u);
    });
    await page.goto('http://127.0.0.1:' + P + '/', { waitUntil: 'domcontentloaded' });
    // 注入登录 cookie（项目用 HttpOnly cookie 存 token，这里直接用 login 拿到的 Set-Cookie）
    const cookieVal = String(ck || '').split(';')[0];
    if (cookieVal) {
      const [name, ...rest] = cookieVal.split('=');
      await ctx.addCookies([{ name, value: rest.join('='), domain: '127.0.0.1', path: '/' }]);
    }
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => {
      const b = document.getElementById('btnGitlab');
      return b && !b.classList.contains('hidden');
    }, { timeout: 15000 }).catch(() => {});

    // ---------- 入口：顶栏按钮常显（没配置的人也能进面板）----------
    await R.checkAsync('P0-1 顶栏「GitLab MR」入口可见（不再是「没配置就隐藏」）',
      await page.evaluate(() => {
        const b = document.getElementById('btnGitlab');
        return !!b && !b.classList.contains('hidden');
      }), '按钮仍 hidden');

    await page.click('#btnGitlab');
    await page.waitForSelector('#glInstPanel', { timeout: 8000 });
    await page.waitForSelector('#glInstList .gl-inst', { timeout: 8000 }).catch(() => {});
    await page.locator('#glProjects').getByText('没有找到项目', { exact: true }).waitFor();

    // ---------- 面板骨架 + 播种出来的实例 ----------
    const panel = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('#glInstList .gl-inst')];
      return {
        panelVisible: !document.getElementById('glInstPanel').classList.contains('hidden'),
        count: cards.length,
        names: cards.map(c => (c.querySelector('.gl-inst-name') || {}).textContent || ''),
        hasAdd: !!document.getElementById('btnGlInstAdd'),
        dots: cards.map(c => (c.querySelector('.gl-inst-dot') || {}).className || ''),
        url: (cards[0] && (cards[0].querySelector('.gl-inst-url') || {}).textContent) || '',
        hasSwitch: cards.map(c => !!c.querySelector('[data-gl-inst-enabled]')),
        acts: cards.map(c => [...c.querySelectorAll('.gl-inst-acts button')].map(b => b.textContent.trim()))
      };
    });
    await R.checkAsync('P1-6 config.yaml 的老配置被呈现为一条实例（名称「默认」、卡片在列表里）',
      panel.panelVisible && panel.count >= 1 && panel.names.includes('默认'),
      JSON.stringify(panel).slice(0, 300));
    await R.checkAsync('P0-8 卡片上显示带实例标识的 Webhook 地址（?gl=gli_…）',
      /[?&]gl=gli_[0-9a-f]{8}/.test(panel.url), panel.url);
    await R.checkAsync('P1-1/P1-4 卡片有状态点、自动评审开关、四个动作按钮',
      panel.dots.every(d => /gl-inst-dot/.test(d)) && panel.hasSwitch.every(Boolean) &&
      panel.acts[0] && panel.acts[0].length >= 4, JSON.stringify(panel.acts));

    // ---------- P0-5：组合下拉只列 team ----------
    const sel = await page.evaluate(() => {
      const s = document.querySelector('#glInstList [data-gl-inst-preset]');
      if (!s) return null;
      return { values: [...s.options].map(o => o.value), labels: [...s.options].map(o => o.textContent) };
    });
    await R.checkAsync('P0-5 组合下拉里**只有团队组合**（personal 一律不出现）',
      !!sel && sel.values.includes('ps_ccccdddd') && !sel.values.includes('ps_aaaabbbb') &&
      !sel.labels.join('|').includes('私人组合'),
      JSON.stringify(sel));

    // ---------- P0-2：编辑表单的令牌框口径 ----------
    await page.click('#glInstList .gl-inst [data-gl-inst-expand]');
    await page.waitForSelector('#glInstList [data-gl-f="token"]', { timeout: 5000 });
    const form = await page.evaluate(() => {
      const tk = document.querySelector('#glInstList [data-gl-f="token"]');
      const nb = document.querySelector('#glInstList [data-gl-f="name"]');
      return { ph: tk.getAttribute('placeholder') || '', val: tk.value, nameVal: nb ? nb.value : '' };
    });
    await R.checkAsync('P0-2 令牌框 placeholder 写明「留空表示不修改」且 value 恒为空',
      /留空表示不修改/.test(form.ph) && form.val === '', JSON.stringify(form));
    await R.checkAsync('P0-2 展开态能改名字（表单里带出当前值）', form.nameVal === '默认', form.nameVal);

    // 改个名字 + 令牌留空 → tokenUpdatedAt 不变
    const before = ((await api('GET', '/api/gitlab/instances')).json.instances || [])[0] || {};
    const card = page.locator(`[data-gl-inst-card="${before.id}"]`);
    const verify = card.getByRole('checkbox', { name: '复核证据不足（自动补证）' });
    await R.checkAsync('播种实例默认勾选自动补证，owner 可改', await verify.isChecked() && await verify.isEnabled());
    await verify.uncheck();
    await page.fill('#glInstList [data-gl-f="name"]', '公司 GitLab');
    await page.click('#glInstList [data-gl-inst-save]');
    await sleep(700);
    const after = ((await api('GET', '/api/gitlab/instances')).json.instances || []).find(x => x.id === before.id) || {};
    await R.checkAsync('P0-2 令牌留空保存：名字改了、tokenUpdatedAt 没变（反向验证①）',
      after.name === '公司 GitLab' && after.tokenUpdatedAt === before.tokenUpdatedAt && after.tokenConfigured === true,
      `name=${after.name} before=${before.tokenUpdatedAt} after=${after.tokenUpdatedAt}`);
    await card.locator('[data-gl-inst-expand]').click();
    await R.checkAsync('关闭补证后接口和重开的表单都回显关闭',
      after.autoReview?.autoVerify === false && !(await verify.isChecked()));
    await verify.check();
    await card.locator('[data-gl-inst-cancel]').click();
    await card.locator('[data-gl-inst-expand]').click();
    await R.checkAsync('取消编辑后仍为上次保存的关闭状态', !(await verify.isChecked()));
    await verify.check();
    await card.locator('[data-gl-inst-save]').click();
    await verify.waitFor({ state: 'detached' });
    await card.locator('[data-gl-inst-expand]').click();
    await R.checkAsync('重新开启并保存后重开回显勾选', await verify.isChecked());
    await card.locator('[data-gl-inst-cancel]').click();

    // ---------- P0-11：明文令牌不进 DOM ----------
    const htmlNow = await page.content();
    await R.checkAsync('P0-11 页面 HTML 里搜不到原始令牌明文（只有掩码）',
      !htmlNow.includes(FAKE_TOKEN_SEED) && htmlNow.includes(FAKE_TOKEN_MASK),
      '页面里出现了明文令牌');

    // ---------- P1-1：测试连接（认到的账号显示出来）----------
    await page.click('#glInstList [data-gl-inst-test]');
    await sleep(900);
    const tested = await page.evaluate(() => {
      const c = document.querySelector('#glInstList .gl-inst');
      return { state: (c.querySelector('.gl-inst-state') || {}).textContent || '', dot: (c.querySelector('.gl-inst-dot') || {}).className || '' };
    });
    await R.checkAsync('P1-1 测试连接后卡片显示「认到 bot-ui」且状态点为正常',
      /bot-ui/.test(tested.state) && /gl-inst-dot ok/.test(tested.dot),
      JSON.stringify(tested));

    // ---------- P0-8：复制出来的地址带 gl ----------
    await page.click('#glInstList .gl-inst [data-gl-inst-copy]');
    await sleep(300);
    const clip = await page.evaluate(async () => {
      try { return await navigator.clipboard.readText(); } catch (e) { return ''; }
    }).catch(() => '');
    await R.checkAsync('P0-8 复制的 Webhook 地址带 ?gl=gli_',
      /[?&]gl=gli_[0-9a-f]{8}/.test(String(clip)), 'clipboard=' + String(clip).slice(0, 120));

    // ---------- P0-1：新增实例（走空态主按钮之外的「＋ 新增 GitLab」）----------
    await page.click('#btnGlInstAdd');
    await sleep(300);
    const draft = await page.evaluate(() => {
      const tk = document.querySelector('#glInstList [data-gl-f="token"]');
      return { hasForm: !!tk, ph: tk ? tk.getAttribute('placeholder') : '' };
    });
    await R.checkAsync('P0-1 点「＋ 新增 GitLab」出现可填写的新实例表单',
      draft.hasForm && /留空表示不修改/.test(draft.ph), JSON.stringify(draft));
    const draftVerify = page.locator('[data-gl-inst-card="__draft__"] [data-gl-f="autoVerify"]');
    await R.checkAsync('新增实例草稿默认开启自动补证', await draftVerify.isChecked());
    await draftVerify.uncheck();
    await page.fill('#glInstList [data-gl-f="name"]', '客户现场');
    await page.fill('#glInstList [data-gl-f="baseUrl"]', 'http://127.0.0.1:' + fake.port);
    await page.fill('#glInstList [data-gl-f="token"]', 'fake-token-new-instance-9999');
    await page.click('#glInstList [data-gl-inst-save]');
    await sleep(900);
    const list2 = await page.evaluate(() => [...document.querySelectorAll('#glInstList .gl-inst .gl-inst-name')].map(x => x.textContent));
    await R.checkAsync('P0-1 新增后列表多一张卡片（2 个实例）',
      list2.includes('客户现场') && list2.length === 2, JSON.stringify(list2));
    const created = page.locator('[data-gl-inst-card]').filter({ has: page.getByText('客户现场', { exact: true }) });
    await created.locator('[data-gl-inst-expand]').click();
    await R.checkAsync('新增时关闭自动补证，编辑新实例时回显关闭',
      !(await created.locator('[data-gl-f="autoVerify"]').isChecked()));
    await created.locator('[data-gl-inst-cancel]').click();

    // ---------- Webhook 地址只有一个出口（v2.23 实测重复：卡片上有「复制地址」，下方生成器又能生成）----------
    {
      // ① 卡片上不许再出现「复制 Webhook 地址」这种自己拼地址的按钮
      const cardCopy = await page.evaluate(() =>
        [...document.querySelectorAll('#glInstList [data-gl-inst-card] button')]
          .map(b => (b.textContent || '').trim())
          .filter(t => /复制.*(Webhook|地址)/.test(t)));
      await R.checkAsync('地址只有一个出口：实例卡片上不再有「复制 Webhook 地址」（避免复制到缺参数的版本）',
        cardCopy.length === 0, JSON.stringify(cardCopy));

      // ② 点卡片上的跳转按钮 → 回链区展开、生成器切到该实例、地址里的 gl 跟着变
      const jumped = await page.evaluate(async () => {
        const btns = [...document.querySelectorAll('#glInstList [data-gl-inst-card] [data-gl-inst-copy]')];
        const card = btns[0] && btns[0].closest('[data-gl-inst-card]');
        const name = card ? (card.querySelector('.gl-inst-name') || {}).textContent : '';
        if (btns[0]) btns[0].click();
        await new Promise(r => setTimeout(r, 1200));
        const det = document.querySelector('#glBacklink');
        const box = document.querySelector('#whBox');
        const sel = document.querySelector('#whInst');
        const urlEl = document.querySelector('#whUrl');
        return {
          clicked: name,
          open: det ? det.open : null,
          hasBox: !!box,
          gl: box ? ((box.querySelector('.wh-gl code') || {}).textContent || '') : '',
          pickerOpts: sel ? [...sel.options].length : 0,
          url: urlEl ? urlEl.textContent.trim() : ''
        };
      });
      await R.checkAsync('点卡片按钮会展开「Webhook 地址生成器」（不是自己拼一份复制走）',
        jumped.open === true && jumped.hasBox === true, JSON.stringify(jumped));
      await R.checkAsync('生成器按被点的那个实例生成（地址里的 gl 与该实例一致）',
        /^gl=gli_/.test(jumped.gl) && jumped.url.indexOf(jumped.gl) > 0, JSON.stringify(jumped));
      await R.checkAsync('多实例时生成器里有「哪一套 GitLab」下拉（只有一个实例时隐藏）',
        jumped.pickerOpts >= 2, 'picker 选项数=' + jumped.pickerOpts);
    }

    // ---------- 保存失败绝不许销毁草稿（实测缺陷：填一半的卡片凭空消失、错误也看不到）----------
    {
      await page.click('#btnGlInstAdd');
      await sleep(500);
      await page.fill('#glInstList [data-gl-inst-card="__draft__"] [data-gl-f="name"]', '填了一半的实例');
      await draftVerify.uncheck();
      // 地址故意留空 → 服务端 400
      await page.click('#glInstList [data-gl-inst-card="__draft__"] [data-gl-inst-save]');
      await sleep(900);
      const kept = await page.evaluate(() => {
        const c = document.querySelector('#glInstList [data-gl-inst-card="__draft__"]');
        if (!c) return { draftKept: false };
        const nameEl = c.querySelector('[data-gl-f="name"]');
        const msgEl = c.querySelector('[data-gl-inst-msg]');
        return {
          draftKept: true,
          name: nameEl ? nameEl.value : '',
          msg: msgEl ? (msgEl.textContent || '').trim() : '',
          msgBad: !!(msgEl && msgEl.classList.contains('bad'))
        };
      });
      await R.checkAsync('保存失败时草稿卡片仍在（不能把用户填的内容直接销毁）',
        kept.draftKept === true, JSON.stringify(kept));
      await R.checkAsync('保存失败时保留草稿中关闭的自动补证', !(await draftVerify.isChecked()));
      await R.checkAsync('保存失败时已填的名称仍在（用户改完地址就能直接重试）',
        kept.name === '填了一半的实例', JSON.stringify({ name: kept.name }));
      await R.checkAsync('保存失败时卡片上能看到具体原因（地址要以 http 或 https 开头）',
        /http/.test(kept.msg) && kept.msgBad === true, JSON.stringify({ msg: kept.msg, bad: kept.msgBad }));
      const draft = '#glInstList [data-gl-inst-card="__draft__"]';
      await page.fill(draft + ' [data-gl-f="baseUrl"]', 'https://fixture.invalid');
      await page.fill(draft + ' [data-gl-f="token"]', 'fixture-token');
      await page.fill(draft + ' [data-gl-f="publicBaseUrl"]', 'bad-backlink');
      await page.click(draft + ' [data-gl-inst-savetest]');
      await page.waitForSelector(draft + ' [data-gl-f="publicBaseUrl"].bad');
      const invalid = await page.$eval(draft, el => ({
        gitBad: el.querySelector('[data-gl-f="baseUrl"]').classList.contains('bad'),
        kept: el.querySelector('[data-gl-f="token"]').value === 'fixture-token',
        testButton: !!el.querySelector('[data-gl-inst-test]')
      }));
      await R.checkAsync('回链地址错误只标记回链，草稿保留令牌且无独立测试按钮',
        !invalid.gitBad && invalid.kept && !invalid.testButton, JSON.stringify(invalid));
      // 收尾：取消草稿，避免影响后面的用例
      await page.evaluate(() => {
        const c = document.querySelector('#glInstList [data-gl-inst-card="__draft__"]');
        const b = c && c.querySelector('[data-gl-inst-cancel]');
        if (b) b.click();
      });
      await page.waitForSelector(draft, { state: 'detached' });
      await R.checkAsync('取消后临时实例从列表移除', await page.locator(draft).count() === 0, '');
      await page.click('#btnGlInstAdd');
      await R.checkAsync('取消草稿后再次新增，自动补证恢复默认勾选', await draftVerify.isChecked());
      await page.click(draft + ' [data-gl-inst-cancel]');
    }

    // ---------- P0-6/P0-5 的空态解释：下拉为空时要说清「你的组合是个人组合」----------
    const hint = await page.evaluate(() => {
      const el = document.querySelector('#glInstList .gl-inst-hintbad');
      return el ? el.textContent : '';
    });
    await R.checkAsync('P0-6 没有可选团队组合时，卡片上写明「个人组合不能用于自动评审」并给直达入口',
      hint === '' || (/个人组合/.test(hint) && /评审组合/.test(hint)),
      'hint=' + hint.slice(0, 160));

    // ---------- P0-3：删除（三段确认）----------
    let dialogText = '';
    page.once('dialog', async d => { dialogText = d.message(); await d.accept(); });
    await page.click('#glInstList .gl-inst [data-gl-inst-delete]');
    await sleep(800);
    const list3 = await page.evaluate(() => [...document.querySelectorAll('#glInstList .gl-inst .gl-inst-name')].map(x => x.textContent));
    await R.checkAsync('P0-3 删除确认框写明「自动评审会停止 / 地址立即失效 / 历史与评论保留」三段',
      /自动评审会停止/.test(dialogText) && /立即失效/.test(dialogText) && /保留/.test(dialogText),
      dialogText.slice(0, 200));
    await R.checkAsync('P0-3 确认后列表少一张卡片（其它实例不受影响）',
      list3.length === 1, JSON.stringify(list3));

    // ---------- 窄屏 900×700：不横向溢出、复制/删除仍可见 ----------
    await page.setViewportSize({ width: 900, height: 700 });
    await sleep(400);
    const narrow = await page.evaluate(() => {
      const c = document.querySelector('#glInstList .gl-inst');
      const vis = (sel) => {
        const b = c.querySelector(sel);
        if (!b) return false;
        const r = b.getBoundingClientRect();
        const st = window.getComputedStyle(b);
        return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0;
      };
      return {
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        copy: vis('[data-gl-inst-copy]'),
        del: vis('[data-gl-inst-delete]'),
        cols: window.getComputedStyle(c).gridTemplateColumns
      };
    });
    await R.checkAsync('窄屏 ≤900px：无横向滚动条', narrow.overflow <= 1, 'overflowPx=' + narrow.overflow);
    await R.checkAsync('窄屏 ≤900px：「复制」「删除」按钮仍可见（只是换行，不是 display:none）',
      narrow.copy && narrow.del, JSON.stringify(narrow));
    await page.setViewportSize({ width: 1280, height: 900 });

    // ---------- 空态：删光实例 ----------
    page.once('dialog', async d => { await d.accept(); });
    await page.click('#glInstList .gl-inst [data-gl-inst-delete]');
    await sleep(800);
    const empty = await page.evaluate(() => {
      const e = document.getElementById('glInstEmpty');
      return { shown: e && !e.classList.contains('hidden'), text: e ? e.textContent : '' };
    });
    await R.checkAsync('空态：出现「还没有接入 GitLab」+「新增 GitLab」+「没有 GitLab 也能用个人模式评审」',
      empty.shown && /还没有接入 GitLab/.test(empty.text) && /新增 GitLab/.test(empty.text) &&
      /没有 GitLab 也能用个人模式评审/.test(empty.text), empty.text.slice(0, 200));

    // ---------- P0-10：viewer 只读（另起一个 viewer 账号）----------
    await api('POST', '/api/users/create', { username: 'viewer_qa', password: 'viewer-pass-123456', displayName: '只读QA', role: 'viewer' });
    // 先建回一个实例（否则空态里没卡片可验只读）
    const viewerInstance = await api('POST', '/api/gitlab/instances/save', { name: '只读用实例',
      baseUrl: 'http://127.0.0.1:' + fake.port, token: 'tk-viewer', autoReview: { autoVerify: false } });
    const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const vck = await login(P, 'viewer_qa', 'viewer-pass-123456');
    const denied = await httpJsonAs(P, 'POST', '/api/gitlab/instances/save', {
      id: viewerInstance.json.instance.id, autoReview: { autoVerify: true }
    }, vck);
    await R.checkAsync('viewer 直接保存实例自动补证返回 403', denied.status === 403);
    const cv = String(vck || '').split(';')[0];
    if (cv) {
      const [n2, ...r2] = cv.split('=');
      await ctx2.addCookies([{ name: n2, value: r2.join('='), domain: '127.0.0.1', path: '/' }]);
    }
    const page2 = await ctx2.newPage();
    page2.on('pageerror', e => errors.push('viewer pageerror: ' + (e && e.message)));
    await page2.goto('http://127.0.0.1:' + P + '/', { waitUntil: 'domcontentloaded' });
    await page2.waitForFunction(() => {
      const b = document.getElementById('btnGitlab');
      return b && !b.classList.contains('hidden');
    }, { timeout: 15000 }).catch(() => {});
    await page2.click('#btnGitlab');
    await page2.waitForSelector('#glInstList .gl-inst', { timeout: 8000 }).catch(() => {});
    await sleep(600);
    const ro = await page2.evaluate(() => {
      const panel = document.getElementById('glInstPanel');
      const cards = [...document.querySelectorAll('#glInstList .gl-inst')];
      const els = [...panel.querySelectorAll('input, select, button')];
      return {
        cards: cards.length,
        disabled: els.length ? els.every(e => e.disabled) : false,
        total: els.length,
        note: (document.getElementById('glInstRoNote') || {}).textContent || '',
        noteShown: !(document.getElementById('glInstRoNote') || {}).classList.contains('hidden'),
        addDisabled: (document.getElementById('btnGlInstAdd') || {}).disabled,
        // 诊断用：把「没有被禁用」的那几个元素报出来（否则只看到一个 false 不知道是谁）
        enabled: els.filter(e => !e.disabled).map(e => e.tagName + '#' + (e.id || '') +
          '[' + Object.keys(e.dataset).join(',') + ']' + (e.className ? '.' + e.className : ''))
      };
    });
    await R.checkAsync('P0-10 viewer 只读：面板所有输入/按钮都 disabled，且写明原因',
      ro.cards >= 1 && ro.total > 0 && ro.disabled && ro.noteShown &&
      /只有所有者（owner）可以修改/.test(ro.note) && ro.addDisabled === true,
      JSON.stringify(ro));
    const readonlyVerify = page2.getByRole('checkbox', { name: '复核证据不足（自动补证）' });
    await R.checkAsync('viewer 看到已保存的关闭状态，补证控件禁用并写明权限原因',
      !(await readonlyVerify.isChecked()) && await readonlyVerify.isDisabled() &&
      /只有所有者/.test(await readonlyVerify.getAttribute('title')));

    await R.checkAsync('全程无 JS 运行时错误（pageerror / console.error）',
      errors.length === 0, errors.slice(0, 3).join(' | '));
    await R.checkAsync('全程没有接口 404（前端不会对着不存在的接口发请求）',
      bad404.length === 0, bad404.slice(0, 3).join(' | '));
    void shots;
  } catch (e) {
    await R.checkAsync('用例执行未抛异常', false, (e && e.stack || String(e)).slice(0, 600));
  } finally {
    if (browser) { try { await browser.close(); } catch (e) { /* ignore */ } }
    if (inst) inst.stop();
    if (fake) { try { fake.srv.close(); } catch (e) { /* ignore */ } }
  }
  const fails = R.done();
  process.exit(fails ? 1 : 0);
})();
