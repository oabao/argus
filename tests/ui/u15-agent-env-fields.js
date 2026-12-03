// tests/ui/u15-agent-env-fields.js —— 按 agent 渲染的环境变量输入框（v2.15.47）
//
// 为什么单开一组：以前「本地 Agent」只有一个空 textarea，占位符写死 ANTHROPIC_*。
// 选了 dsh 的人照着占位符填 ANTHROPIC_AUTH_TOKEN，dsh 只认 DEEPSEEK_API_KEY →
// 必然是 MISSING_CREDENTIAL。填了却没用，是最难自查的一类错。
//
// 现在按选中的 agent 渲染它真正需要的字段。这组用例钉住四件事：
//   1. 选 dsh 出现 DEEPSEEK_API_KEY（密码框、必填标记），不出现 ANTHROPIC_*；
//   2. 选 claude 出现 ANTHROPIC_* 整套，不出现 DEEPSEEK_API_KEY；
//   3. 字段填写即时写回 textarea（textarea 是唯一真源，不是第二套状态）；
//   4. 切换后：别的 agent 用不到的变量给出提示但**不删**（用户可能来回切）；
//   5. 「按主模型补齐留空项」把 followKey 字段补上；
//   6. 副 Agent 的「添加工具」弹窗同一套逻辑（选 dsh → 只出 dsh 的字段）。
'use strict';
const path = require('path');
const { chromium } = require('playwright-core');
const { createRunner, startInstance } = require('../lib/harness');

const EXE = process.env.CHROME_PATH
  || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';

const R = createRunner('u15 按 agent 渲染环境变量字段');
R.begin();

(async () => {
  const inst = await startInstance({ config: 'auth:\n  enabled: false' });
  let browser = null;
  try {
    browser = await chromium.launch({ executablePath: EXE });
    const page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
    const errs = [];
    page.on('pageerror', e => errs.push(String(e)));
    await page.goto(inst.url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(600);

    // 打开设置
    await page.click('#btnSettings');
    await page.waitForTimeout(500);
    await page.waitForSelector('#settingsMask:not(.hidden)', { timeout: 5000 });

    // v2.19（T03b）：原来的「主 Agent」区（#setAgentOn + #agentBox + #setAgentName/#setAgentEnvFields）
    // 已并入统一工具池 —— 一个 agent 的配置现在只有一处：工具池里的编辑卡（与「+ 添加 Agent」同一张表）。
    // 所以这组用例改为走「添加 Agent」，验的是同一套逻辑（同一份 renderAgentEnvFields / 同一个 textarea 真源）。
    await page.click('#btnAddAgent');
    await page.waitForSelector('#toolEditCard:not(.hidden) #toolFormAgent:not(.hidden)', { timeout: 5000 });
    // 等环境变量规格（/agent-env-specs.json）到位：否则选 dsh 时字段区还是空的
    await page.waitForFunction(() => window.fetch && document.getElementById('toolAgentEnvFields') !== null, null, { timeout: 5000 });
    await page.waitForTimeout(200);

    // ---------- 1. 选 dsh：只出 dsh 的字段 ----------
    await page.selectOption('#toolAgent', 'dsh');
    await page.waitForTimeout(300);
    const dsh = await page.evaluate(() => {
      const box = document.getElementById('toolAgentEnvFields');
      const keys = Array.from(box.querySelectorAll('input[data-aef]')).map(i => i.getAttribute('data-aef'));
      const first = box.querySelector('input[data-aef="DEEPSEEK_API_KEY"]');
      return {
        keys,
        hidden: box.classList.contains('hidden'),
        isPassword: first ? first.type === 'password' : null,
        reqMarked: box.innerHTML.includes('aef-req'),
        note: (box.querySelector('.aef-note') || {}).textContent || ''
      };
    });
    R.check('选 dsh 后字段区可见', dsh.hidden === false, JSON.stringify(dsh));
    R.check('dsh 只出 DEEPSEEK_API_KEY / DEEPSEEK_BASE_URL',
      dsh.keys.length === 2 && dsh.keys.includes('DEEPSEEK_API_KEY') && dsh.keys.includes('DEEPSEEK_BASE_URL'),
      JSON.stringify(dsh.keys));
    R.check('dsh 不出 ANTHROPIC_* 字段（那正是以前填了没用的坑）',
      !dsh.keys.some(k => /^ANTHROPIC_/.test(k)), JSON.stringify(dsh.keys));
    R.check('DEEPSEEK_API_KEY 是密码框，且标了必填', dsh.isPassword === true && dsh.reqMarked === true,
      JSON.stringify({ isPassword: dsh.isPassword, reqMarked: dsh.reqMarked }));
    R.check('dsh 的说明里点名 --patch（模型仍可指定）', /--patch/.test(dsh.note), dsh.note);

    // ---------- 2. 填写即写回 textarea ----------
    await page.fill('#toolAgentEnvFields input[data-aef="DEEPSEEK_API_KEY"]', 'sk-test-123');
    await page.waitForTimeout(120);
    const ta1 = await page.inputValue('#toolAgentEnv');
    R.check('字段填写即时写回 textarea（textarea 是唯一真源）',
      /^DEEPSEEK_API_KEY=sk-test-123$/m.test(ta1), JSON.stringify(ta1));

    // ---------- 3. 切到 claude：出 ANTHROPIC 全套 + 提示 dsh 变量用不到，但不删 ----------
    await page.selectOption('#toolAgent', 'claude');
    await page.waitForTimeout(300);
    const cl = await page.evaluate(() => {
      const box = document.getElementById('toolAgentEnvFields');
      return {
        keys: Array.from(box.querySelectorAll('input[data-aef]')).map(i => i.getAttribute('data-aef')),
        extra: (box.querySelector('.aef-extra') || {}).textContent || ''
      };
    });
    R.check('选 claude 出现 ANTHROPIC_AUTH_TOKEN / ANTHROPIC_MODEL / 三个 DEFAULT_*',
      cl.keys.includes('ANTHROPIC_AUTH_TOKEN') && cl.keys.includes('ANTHROPIC_MODEL')
      && cl.keys.includes('ANTHROPIC_DEFAULT_OPUS_MODEL') && cl.keys.includes('ANTHROPIC_DEFAULT_SONNET_MODEL')
      && cl.keys.includes('ANTHROPIC_DEFAULT_HAIKU_MODEL'), JSON.stringify(cl.keys));
    R.check('claude 不出 DEEPSEEK_API_KEY 字段', !cl.keys.includes('DEEPSEEK_API_KEY'), JSON.stringify(cl.keys));
    R.check('提示「当前 agent 用不到的变量」并点名 DEEPSEEK_API_KEY（不是悄悄删掉）',
      /用不到/.test(cl.extra) && /DEEPSEEK_API_KEY/.test(cl.extra), cl.extra);
    const ta2 = await page.inputValue('#toolAgentEnv');
    R.check('切换 agent 不删用户已填的变量', /DEEPSEEK_API_KEY=sk-test-123/.test(ta2), JSON.stringify(ta2));

    // ---------- 4. 「按模型名补齐留空项」----------
    await page.fill('#toolAgentEnvFields input[data-aef="ANTHROPIC_MODEL"]', 'deepseek-flash[1m]');
    await page.waitForTimeout(100);
    const fillBtn = await page.$('#toolAgentEnvFields [data-aef-fill]');
    R.check('claude 有「按模型名补齐留空项」按钮（followKey 字段才有）', !!fillBtn);
    if (fillBtn) {
      await fillBtn.click();
      await page.waitForTimeout(250);
      const ta3 = await page.inputValue('#toolAgentEnv');
      R.check('补齐后三个 DEFAULT_* 与模型名同值',
        ['ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL']
          .every(k => new RegExp('^' + k + '=deepseek-flash\\[1m\\]$', 'm').test(ta3)), JSON.stringify(ta3));
    }

    // ---------- 5. 同一张表也用于「编辑已有一条 Agent」 ----------
    // 填个名字 → 添加 → 工具池里应出现这一行；再点它的「编辑」，字段区要按 claude 重新渲染出来
    await page.fill('#toolAgentName', 'claude-u15');
    await page.click('#btnToolAdd');
    await page.waitForTimeout(300);
    const added = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('#toolsList .tool-row')];
      const hit = rows.find(r => (r.querySelector('b') || {}).textContent === 'claude-u15');
      return { rows: rows.length, found: !!hit, edit: !!(hit && hit.querySelector('[data-tool-edit]')) };
    });
    R.check('添加后工具池里出现这一行，并带「编辑」入口', added.found && added.edit, JSON.stringify(added));
    await page.evaluate(() => {
      const rows = [...document.querySelectorAll('#toolsList .tool-row')];
      const hit = rows.find(r => (r.querySelector('b') || {}).textContent === 'claude-u15');
      const btn = hit && hit.querySelector('[data-tool-edit]');
      if (btn) btn.click();
    });
    await page.waitForTimeout(300);
    const editDsh = await page.evaluate(() => {
      const box = document.getElementById('toolAgentEnvFields');
      const card = document.getElementById('toolEditCard');
      return {
        cardOpen: !!card && !card.classList.contains('hidden'),
        title: (document.getElementById('toolEditTitle') || {}).textContent || '',
        keys: Array.from(box.querySelectorAll('input[data-aef]')).map(i => i.getAttribute('data-aef')),
        preserve: (document.getElementById('toolAgentEnv') || {}).value || ''
      };
    });
    R.check('点「编辑」打开编辑卡（标题写「编辑 Agent」）', editDsh.cardOpen && /编辑/.test(editDsh.title),
      JSON.stringify({ open: editDsh.cardOpen, title: editDsh.title }));
    R.check('编辑时环境变量原样回填，且字段区按该 agent 重新渲染',
      /DEEPSEEK_API_KEY=sk-test-123/.test(editDsh.preserve) && editDsh.keys.includes('ANTHROPIC_AUTH_TOKEN'),
      JSON.stringify(editDsh));

    // ---------- 6. 添加表单里选 dsh 也按 agent 渲染（同一套逻辑，第二处入口）----------
    await page.click('#btnToolCancelEdit');
    await page.waitForTimeout(150);
    await page.click('#btnAddAgent');
    await page.waitForTimeout(150);
    await page.selectOption('#toolAgent', 'dsh');
    await page.waitForTimeout(300);
    const toolDsh = await page.evaluate(() => {
      const box = document.getElementById('toolAgentEnvFields');
      return {
        keys: Array.from(box.querySelectorAll('input[data-aef]')).map(i => i.getAttribute('data-aef')),
        hidden: box.classList.contains('hidden')
      };
    });
    R.check('重新「+ 添加 Agent」选 dsh 仍按 agent 渲染（只出 DEEPSEEK_*）',
      toolDsh.hidden === false && toolDsh.keys.includes('DEEPSEEK_API_KEY')
      && !toolDsh.keys.some(k => /^ANTHROPIC_/.test(k)), JSON.stringify(toolDsh));

    await page.fill('#toolAgentEnvFields input[data-aef="DEEPSEEK_API_KEY"]', 'sk-tool-9');
    await page.waitForTimeout(120);
    const toolTa = await page.inputValue('#toolAgentEnv');
    R.check('添加工具里的字段也写回它自己的 textarea', /^DEEPSEEK_API_KEY=sk-tool-9$/m.test(toolTa), JSON.stringify(toolTa));

    R.check('页面无 JS 异常', errs.length === 0, errs.join(' | '));
  } catch (e) {
    R.check('用例执行未抛异常', false, (e && e.message) || String(e));
  } finally {
    try { if (browser) await browser.close(); } catch (_) { /* 忽略 */ }
    try { inst.stop(); } catch (_) { /* 忽略 */ }
  }
  process.exit(R.done() ? 1 : 0);
})();
