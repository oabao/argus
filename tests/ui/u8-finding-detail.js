// tests/ui/u8-finding-detail.js —— 发现详情面板（全屏证据链）
//
// 验的是「能不能核实一条发现」这件事本身：
//   1. 每条发现都有「详情」入口；面板能打开、能 Esc 关；
//   2. 七个区块齐全（结论 / 原始依据 / 反例 / 复现 / 前提 / 判定理由 / 代码）；
//   3. 代码是 HTML 渲染（有行号）+ 命中行高亮 + 能打开原文 / 复制路径；
//   4. 复核态能显示「blocker → major」降级与未验证前提（这是判定可信度的直接解释）；
//   5. **XSS**：标题/说明里塞 <img onerror> 不许被执行（详情面板是新渲染面，最容易漏 esc）。
'use strict';
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');
const { createRunner, startInstance, makeRepo, httpJsonAs, login } = require('../lib/harness');

const EXE = process.env.CHROME_PATH
  || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';
const R = createRunner('u8 发现详情面板');
R.begin();
const PWD = 'qa-pass-123456';

(async () => {
  const inst = await startInstance({ register: false });
  let repo = null;
  const browser = await chromium.launch({ headless: true, executablePath: EXE });
  try {
    await inst.api('POST', '/api/auth/register', { username: 'u8_owner', password: PWD, displayName: 'U8' });
    const ck = await login(inst.port, 'u8_owner', PWD);

    // 仓库：一个 200 行的文件，改 3 处（够 3 个 hunk 做 3 条发现）
    const lines = Array.from({ length: 200 }, (_, i) => `const v${i} = ${i};`);
    const changed = lines.slice();
    changed[20] = 'const v20 = 999;';
    changed[90] = 'const v90 = 999;';
    changed[160] = 'const v160 = 999;';
    repo = makeRepo({ 'src/a.js': lines.join('\n') + '\n' }, { change: { files: { 'src/a.js': changed.join('\n') + '\n' } } });
    const d = await httpJsonAs(inst.port, 'POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature' }, ck);
    const key = (d.json || {}).key || '';
    const hunks = [];
    for (const f of (d.json || {}).files || []) for (const h of f.hunks || []) hunks.push(h.id);
    R.checkAsync('u8 准备：拿到 3 处改动', d.status === 200 && hunks.length === 3, hunks.length);

    // 直接写产物：3 条发现 —— 一条带「已复核且被降级」，一条是 XSS 载荷，一条普通
    const storePath = path.join(inst.dir, 'data', 'reviews', key + '.json');
    const store = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    store.findings = store.findings || {};
    store.findings[hunks[0]] = [{
      id: 'f1', hunkId: hunks[0], file: 'src/a.js', severity: 'major', category: 'bug', confidence: 'high',
      title: '迁移缺列，与 ORM 不一致',
      description: '本迁移没有建 parse_settings 列，业务代码会读它。',
      evidence: 'models.py:7613 声明了该列',
      suggestion: '补一个迁移',
      detectedBy: 'stub-main', status: 'draft',
      verification: {
        status: 'refuted', originalSeverity: 'blocker', finalSeverity: 'major', rule: 'R1-COUNTER-HIT',
        note: '后续迁移已补列', verifier: { type: 'model', name: 'stub-main' }, judgedBy: { type: 'rule', name: 'rule' },
        facts: [{ text: '本迁移未建该列', source: 'alembic/versions/x.py:14' }],
        premises: [{ text: '该迁移会单独执行', verified: false, how: '' }, { text: '后续迁移补列', verified: true, how: 'grep 命中' }],
        counter: [{ text: '补列迁移在后面', source: 'alembic/versions/og_config.py:12', cmd: 'grep -rln parse_settings alembic/versions/', output: 'og_config.py:12' }],
        support: [{ text: '本文件确实没有', cmd: 'sed -n 14,28p x.py', output: '...' }],
        commands: [{ cmd: 'grep -rln parse_settings alembic/versions/', ok: true, output: 'og_config.py:12' }],
        verifiedAt: new Date().toISOString(), ms: 1200
      }
    }];
    store.findings[hunks[1]] = [{
      id: 'f2', hunkId: hunks[1], file: 'src/a.js', severity: 'minor', category: 'style', confidence: 'low',
      title: '<img src=x onerror="window.__xss=1">注入测试',
      description: '<script>window.__xss2=1</script> 说明里也不许执行',
      evidence: '<b onmouseover="window.__xss3=1">粗体</b>',
      status: 'draft'
    }];
    store.findings[hunks[2]] = [{
      id: 'f3', hunkId: hunks[2], file: 'src/a.js', severity: 'info', category: 'design', confidence: 'medium',
      title: '未复核的普通发现', description: '没有 verification 字段时应显示「未复核」', status: 'draft'
    }];
    fs.writeFileSync(storePath, JSON.stringify(store, null, 2));

    const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
    const errs = [];
    page.on('pageerror', e => errs.push(String(e.message)));
    const vis = async (s) => { try { return await page.isVisible(s); } catch (e) { return false; } };
    const clickSafe = async (sel) => {
      try { await page.click(sel, { timeout: 4000, force: true }); return true; }
      catch (e) { return await page.evaluate((s) => { const el = document.querySelector(s); if (el) el.click(); return !!el; }, sel); }
    };

    await page.goto(inst.url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(900);
    if (await vis('#loginMask')) {
      await page.fill('#loginUser', 'u8_owner'); await page.fill('#loginPass', PWD);
      await clickSafe('#btnLoginGo'); await page.waitForTimeout(1100);
    }
    // 载入差异（页面需要 state.key 才会显示发现清单）
    if (await page.evaluate(() => { const e = document.getElementById('cfgSection'); return e && e.classList.contains('folded'); })) await clickSafe('#btnCfgFold');
    await page.fill('#repoPath', repo.dir);
    await clickSafe('#btnLoadRepo');
    await page.waitForFunction(() => { const b = document.getElementById('baseBranch'); return b && !b.disabled; }, null, { timeout: 20000 }).catch(() => null);
    await page.fill('#baseBranch', 'main'); await page.fill('#targetBranch', 'feature');
    await clickSafe('#btnDiff');
    await page.waitForFunction(() => document.querySelectorAll('#fileTree .titem.file').length >= 1, null, { timeout: 20000 }).catch(() => null);
    await page.waitForTimeout(700);

    // 打开发现清单
    await clickSafe('#btnFindingsPanel');
    await page.waitForTimeout(600);
    const listed = await page.evaluate(() => document.querySelectorAll('#findingsList .fitem').length);
    R.checkAsync('u8 发现清单列出了 3 条', listed === 3, listed);
    const detailBtns = await page.evaluate(() => document.querySelectorAll('#findingsList button[data-detail]').length);
    R.checkAsync('u8 每条发现都有「详情」按钮', detailBtns === 3, detailBtns);

    // 打开第一条（带复核结果）
    await page.evaluate(() => { document.querySelectorAll('#findingsList button[data-detail]')[0].click(); });
    await page.waitForTimeout(900);
    R.checkAsync('u8 点「详情」打开全屏面板', await vis('#fdMask'), await vis('#fdMask'));
    const dims = await page.evaluate(() => {
      const m = document.querySelector('#fdMask .fd-modal');
      if (!m) return null;
      const r = m.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height), vw: innerWidth, vh: innerHeight };
    });
    R.checkAsync('u8 面板是大尺寸（不是抽屉）：宽 ≥ 900 且不超过视口', !!dims && dims.w >= 900 && dims.w <= dims.vw && dims.h <= dims.vh, JSON.stringify(dims));
    const secs = await page.evaluate(() => ['fd-concl', 'fd-facts', 'fd-counter', 'fd-support', 'fd-premise', 'fd-judge', 'fd-code'].map(id => !!document.getElementById(id)));
    R.checkAsync('u8 七个区块齐全（结论/依据/反例/复现/前提/判定/代码）', secs.every(Boolean), JSON.stringify(secs));
    const meta = await page.evaluate(() => (document.getElementById('fdMeta') || {}).textContent || '');
    R.checkAsync('u8 顶部显示降级（阻塞 → 严重，原本多严重一眼可见）', /阻塞/.test(meta) && /严重/.test(meta) && /→/.test(meta), meta.slice(0, 120));
    R.checkAsync('u8 顶部标出复核状态（疑似误报）', /疑似误报/.test(meta), meta.slice(0, 120));
    const premise = await page.evaluate(() => (document.getElementById('fd-premise') || {}).textContent || '');
    R.checkAsync('u8 前提清单里「未验证」被明确标出，并解释了为什么只给 major', /未验证/.test(premise) && /major/.test(premise), premise.slice(0, 160));
    const counter = await page.evaluate(() => (document.getElementById('fd-counter') || {}).textContent || '');
    R.checkAsync('u8 反例区显示了实际执行的 grep 命令与输出（可复核，不是模型复述）',
      /grep/.test(counter) && /og_config\.py/.test(counter), counter.slice(0, 160));

    // 代码块：行号 + 命中高亮
    const code = await page.evaluate(() => {
      const box = document.querySelector('#fd-code .fd-code');
      if (!box) return { none: true };
      return {
        rows: box.querySelectorAll('.cd-row').length,
        nums: [...box.querySelectorAll('.cd-n')].slice(0, 3).map(e => e.textContent),
        hit: box.querySelectorAll('.cd-row.cd-hit').length
      };
    });
    R.checkAsync('u8 代码用 HTML 渲染且带行号（不是一段 pre 文本）', !code.none && code.rows > 5 && code.nums.every(n => /^\d+$/.test(n)), JSON.stringify(code));
    R.checkAsync('u8 命中行有高亮标记（cd-hit）', !code.none && code.hit >= 1, JSON.stringify(code));
    const hasOpen = await page.evaluate(() => !!document.querySelector('#fd-code [data-fd-open]'));
    const hasCopy = await page.evaluate(() => !!document.querySelector('#fd-code [data-fd-copy]'));
    R.checkAsync('u8 代码块有「打开原文」按钮', hasOpen, hasOpen);
    R.checkAsync('u8 代码块有「复制路径」按钮', hasCopy, hasCopy);

    // 打开原文：行号应从第 1 行起、行数变多
    await page.evaluate(() => { const b = document.querySelector('#fd-code [data-fd-open]'); if (b) b.click(); });
    await page.waitForTimeout(800);
    const opened = await page.evaluate(() => {
      const head = document.querySelector('#fd-code .fd-code-head');
      const box = document.querySelector('#fd-code .fd-code');
      const first = box && box.querySelector('.cd-n');
      return { head: head ? head.textContent.slice(0, 80) : '', first: first ? first.textContent : '', rows: box ? box.querySelectorAll('.cd-row').length : 0 };
    });
    R.checkAsync('u8 「打开原文」从第 1 行开始并加载更多行', opened.first === '1' && opened.rows > 100, JSON.stringify(opened));

    // XSS：面板是新渲染面，必须 esc
    const xss = await page.evaluate(() => ({
      img: document.querySelectorAll('#fdMask img').length,
      script: document.querySelectorAll('#fdMask script').length,
      b: document.querySelectorAll('#fdMask b[onmouseover]').length,
      flag1: !!window.__xss, flag2: !!window.__xss2, flag3: !!window.__xss3
    }));
    R.checkAsync('SEC-03 详情面板不执行注入的 HTML（<img onerror>/<script>/onmouseover 都不生效）',
      xss.img === 0 && xss.script === 0 && xss.b === 0 && !xss.flag1 && !xss.flag2 && !xss.flag3, JSON.stringify(xss));

    // Esc 关闭
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    R.checkAsync('u8 Esc 关闭详情面板', !(await vis('#fdMask')), await vis('#fdMask'));

    // 未复核的那条：显示「未复核」
    await page.evaluate(() => { const b = document.querySelectorAll('#findingsList button[data-detail]')[2]; if (b) b.click(); });
    await page.waitForTimeout(700);
    const meta2 = await page.evaluate(() => (document.getElementById('fdMeta') || {}).textContent || '');
    R.checkAsync('u8 没复核过的发现明确标「未复核」（不假装已验证）', /未复核/.test(meta2), meta2.slice(0, 100));
    const noPremise = await page.evaluate(() => (document.getElementById('fd-premise') || {}).textContent || '');
    R.checkAsync('u8 未复核时前提区说明「未复核，没有前提清单」', /未复核/.test(noPremise), noPremise.slice(0, 100));
    // 用真实点击，在同一次事件里读取反馈，即使本机立即返回配置错误也不会错过禁用态。
    await page.evaluate(() => {
      const btn = document.getElementById('fdVerify');
      btn.addEventListener('click', () => {
        window.__fdVerifyFeedback = { disabled: btn.disabled, label: btn.textContent, msg: document.getElementById('fdMsg').innerText };
      }, { once: true });
    });
    await page.click('#fdVerify');
    const busy = await page.evaluate(() => window.__fdVerifyFeedback);
    await R.checkAsync('u8 复核按钮收到点击后同步禁用，并显示进行中的文案',
      busy?.disabled && /复核中/.test(busy.label) && !!busy.msg.trim(), JSON.stringify(busy));
    await page.waitForSelector('#fdVerify:enabled', { timeout: 5000 });
    const verifyMessage = await page.innerText('#fdMsg');
    await R.checkAsync('u8 无复核方时按钮恢复可用，仍显示模型配置指引', /设置.*模型/.test(verifyMessage), verifyMessage);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);

    // ---------- v2.15.46：从说明卡直接进详情 / 引用到追问 ----------
    // 用户诉求：卡片里显示的是截断版，画词选不全；想看详情还得退回发现清单再点进去。
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    const rowSel = '#diffView tr[data-hunk-id="' + hunks[0] + '"]';
    const row = await page.$(rowSel);
    if (row) {
      const rb = await row.boundingBox();
      if (rb) await page.mouse.click(rb.x + 60, rb.y + rb.height / 2);
    }
    await page.waitForFunction(() => !document.getElementById('card').classList.contains('hidden'), null, { timeout: 8000 }).catch(() => null);
    await page.waitForTimeout(500);
    const inCard = await page.evaluate(() => document.querySelectorAll('#card .card-finding').length);
    await R.checkAsync('u8 说明卡里列出本处发现，且每条都是可点的整条（不是纯文本）', inCard >= 1, inCard);

    await page.evaluate(() => { const el = document.querySelector('#card .card-finding'); if (el) el.click(); });
    await page.waitForTimeout(800);
    await R.checkAsync('u8 从说明卡点条目直接打开详情弹窗（不用退回发现清单）', await vis('#fdMask'), await vis('#fdMask'));
    const fdTitle2 = await page.evaluate(() => (document.getElementById('fdTitle') || {}).textContent || '');
    await R.checkAsync('u8 打开的就是点的那一条（标题对得上）', fdTitle2.indexOf('迁移缺列') >= 0, fdTitle2);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);

    await page.evaluate(() => { const b = document.querySelector('#card .card-finding .cf-quote'); if (b) b.click(); });
    await page.waitForTimeout(400);
    // v2.15.48：引用形态变了 —— 完整内容挂到**引用条**（title 全文 + 发送时拼进 question），
    // 输入框留空给用户写自己的问题（原来是把它整段塞进输入框，用户还要补问题，前面压一大坨）。
    // 所以这里改成验「引用条里有完整内容、界面上只显示一行摘要、输入框是空的」。
    const quoted = await page.evaluate(() => {
      const bar = document.getElementById('cardRefBar');
      const txt = document.getElementById('cardRefText');
      return {
        barVisible: !!bar && !bar.classList.contains('hidden'),
        label: (txt || {}).textContent || '',
        full: (txt || {}).title || '',
        input: (document.getElementById('askInput') || {}).value || ''
      };
    });
    // 关键：带到模型那儿的必须是库里的**完整**内容（标题 + 依据 + 建议），而不是卡片上截断的显示文本
    await R.checkAsync('u8 「引用到追问」带的是完整内容（引用条 title 有标题+依据+建议）',
      quoted.barVisible && quoted.full.indexOf('迁移缺列') >= 0
      && quoted.full.indexOf('models.py:7613') >= 0 && quoted.full.indexOf('补一个迁移') >= 0,
      JSON.stringify({ label: quoted.label, len: quoted.full.length }));
    await R.checkAsync('u8 引用条只显示一行摘要、输入框留空（不再把整段塞进输入框）',
      quoted.label.length > 0 && quoted.label.length <= 140 && quoted.input === '',
      JSON.stringify(quoted));
    await R.checkAsync('u8 「引用到追问」不会顺带把详情弹窗也打开（按钮事件不该冒泡）',
      !(await vis('#fdMask')), 'fdMask 被打开了');

    R.checkAsync('u8 全程无未捕获前端异常', errs.length === 0, errs.slice(0, 3).join(' | '));
  } finally {
    try { await browser.close(); } catch (e) { /* silent-ok */ }
    inst.stop();
    if (repo) repo.rm();
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', e && e.stack || e); process.exit(2); });
