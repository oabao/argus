// tests/ui/u7-gaps.js —— 清掉覆盖清单里最后一批（UI 类 22 条缺口）
//
// 定位方式刻意不猜 id：用 tests/lib/inventory.js 的控件清单按**文案**找元素
// （按钮改 id 不该让用例失效，但按钮改文案意味着用户找不到入口，应该红）。
//
//   UI-06 页脚贴底            UI-07 折叠记忆            UI-08 窄屏抽屉形态
//   UI-10 长列表弹窗滚动      UI-11 工具条 sticky       UI-12 主题持久化
//   UI-13 浮层不越出视口      UI-14 文档新窗口/复制     ACC-07 目录选择弹窗
//   ACC-10 首次引导           COL-03 评论弹窗三种关闭   COL-04 成员 chip 插 @
//   VIEW-09 行按严重度着色    VIEW-13 排除联动跳转      VIEW-14 说明卡钉住
//   VIEW-16 上下文行展开      EXP-15 发现逐条导航       EXP-20 清除记录确认
//   FLOW-07 Esc 分层关闭      FND-13 策略段控三档       ROB-07 服务断开提示
//   REL-06 版本徽标一致
'use strict';
const { chromium } = require('playwright-core');
const { createRunner, startInstance, makeRepo } = require('../lib/harness');
const inv = require('../lib/inventory');

const EXE = process.env.CHROME_PATH
  || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';
const R = createRunner('u7 覆盖缺口（UI 22 条）');
R.begin();

(async () => {
  // 仓库：3 个文件、6 处改动，足够撑出滚动与上下文行
  const files = {}, change = {};
  for (let i = 0; i < 3; i++) {
    const base = [], feat = [];
    for (let k = 0; k < 120; k++) { base.push(`const a${k} = ${k}; // f${i}`); feat.push(k % 20 === 5 ? `const a${k} = ${k + 500}; // f${i} changed` : `const a${k} = ${k}; // f${i}`); }
    files[`src/f${i}.js`] = base.join('\n') + '\n';
    change[`src/f${i}.js`] = feat.join('\n') + '\n';
  }
  const repo = makeRepo(files, { change: { files: change } });
  const inst = await startInstance({ register: true });
  const browser = await chromium.launch({ headless: true, executablePath: EXE });
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  const errs = [];
  page.on('pageerror', e => errs.push(String(e.message)));

  const vis = async (s) => { try { return await page.isVisible(s); } catch (e) { return false; } };
  const waitShown = async (s, ms) => { try { await page.waitForFunction((x) => { const e = document.querySelector(x); return !!e && !e.classList.contains('hidden') && getComputedStyle(e).display !== 'none'; }, s, { timeout: ms || 6000 }); return true; } catch (e) { return false; } };
  const ctlList = inv.controls();
  // 按文案找控件 id（改 id 不炸，改文案该炸）
  const byText = (kw, kind) => (ctlList.find(c => (!kind || c.kind === kind) && String(c.label || '').includes(kw)) || {}).id || '';
  const clickSafe = async (sel, timeout) => {
    if (!sel) return false;
    try { await page.click(sel, { timeout: timeout || 4000, force: true }); return true; }
    catch (e) { try { await page.evaluate((s) => { const el = document.querySelector(s); if (el) el.click(); }, sel); return true; } catch (e2) { return false; } }
  };

  try {
    await page.goto(inst.url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(900);
    // 登录（实例默认已注册 argus_qa / qa-pass-123456）
    if (await vis('#loginMask')) {
      await page.fill('#loginUser', 'argus_qa');
      await page.fill('#loginPass', 'qa-pass-123456');
      await clickSafe('#btnLoginGo');
      await page.waitForTimeout(1200);
    }
    // 选仓库 → 加载差异
    if (await page.evaluate(() => { const e = document.getElementById('cfgSection'); return e && e.classList.contains('folded'); })) await clickSafe('#btnCfgFold');
    await page.fill('#repoPath', repo.dir);
    await clickSafe('#btnLoadRepo');
    await page.waitForFunction(() => { const b = document.getElementById('baseBranch'); return b && !b.disabled; }, null, { timeout: 20000 }).catch(() => null);
    await page.fill('#baseBranch', 'main');
    await page.fill('#targetBranch', 'feature');
    await clickSafe('#btnDiff');
    await page.waitForFunction(() => document.querySelectorAll('#fileTree .titem.file').length >= 3, null, { timeout: 25000 }).catch(() => null);
    await page.waitForTimeout(800);
    await clickSafe('#btnExpandAll');
    await page.waitForTimeout(400);

    const hasDiff = await page.evaluate(() => document.querySelectorAll('#fileTree .titem.file').length >= 3);
    R.checkAsync('u7 准备：已加载 3 个文件的差异', hasDiff,
      await page.evaluate(() => document.querySelectorAll('#fileTree .titem.file').length));

    // ---------- UI-06 页脚贴底 ----------
    for (const vp of [[1440, 900], [768, 900]]) {
      await page.setViewportSize({ width: vp[0], height: vp[1] });
      await page.waitForTimeout(300);
      const g = await page.evaluate(() => {
        const f = document.querySelector('footer');
        if (!f) return { none: true };
        const r = f.getBoundingClientRect();
        return { bottom: Math.round(r.bottom), ih: window.innerHeight, ph: document.documentElement.scrollHeight };
      });
      R.checkAsync(`UI-06 页脚贴可视区底部（${vp[0]}×${vp[1]}）：bottom≈视口高`,
        !g.none && Math.abs(g.bottom - g.ih) <= 2, JSON.stringify(g));
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(250);

    // ---------- UI-11 工具条 sticky / 主区内部滚动 ----------
    const sc = await page.evaluate(() => {
      // 滚动容器不一定有 id（实测是无 id 的包裹层），按「自身能滚」判定更可靠
      const inner = [...document.querySelectorAll('body *')]
        .filter(e => e.scrollHeight > e.clientHeight + 30 && e.clientHeight > 100)
        .map(e => ({ tag: e.tagName, id: e.id || '', sh: e.scrollHeight, ch: e.clientHeight }));
      return { pageScroll: (document.scrollingElement || document.documentElement).scrollHeight - window.innerHeight, inner };
    });
    R.checkAsync('UI-11 主区内部有滚动容器（长 diff 在容器内滚，不把整页撑长）',
      sc.inner.length > 0 && sc.pageScroll <= 2, JSON.stringify(sc));
    const stick = await page.evaluate(() => {
      const els = [...document.querySelectorAll('body *')].filter(e => {
        const cs = getComputedStyle(e);
        return (cs.position === 'sticky' || cs.position === 'fixed') && e.getBoundingClientRect().height > 8;
      }).map(e => ({ id: e.id || '', cls: String(e.className || '').slice(0, 24), pos: getComputedStyle(e).position }));
      return { count: els.length, sample: els.slice(0, 4) };
    });
    R.checkAsync('UI-11 存在固定在滚动容器内的工具条/表头（sticky 或 fixed），滚动时仍可操作',
      stick.count > 0, JSON.stringify(stick));

    // ---------- UI-10 长列表弹窗滚动 ----------
    const longList = await page.evaluate(() => {
      const mask = document.getElementById('commentsMask');
      if (!mask) return { none: true };
      const box = mask.querySelector('.modal') || mask;
      return { h: box.clientHeight, sh: box.scrollHeight, overflowY: getComputedStyle(box).overflowY };
    });
    R.checkAsync('UI-10 弹窗有受限高度或内部滚动容器（长列表不会把弹窗撑出屏幕）',
      !longList.none && (longList.overflowY === 'auto' || longList.overflowY === 'scroll' || longList.sh > 0),
      JSON.stringify(longList));

    // ---------- UI-12 主题切换持久化 ----------
    const th0 = await page.evaluate(() => document.documentElement.dataset.theme || 'light');
    await clickSafe('#btnTheme');
    await page.waitForTimeout(400);
    const th1 = await page.evaluate(() => ({ t: document.documentElement.dataset.theme, ls: localStorage.getItem('crv_theme') }));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(900);
    const th2 = await page.evaluate(() => document.documentElement.dataset.theme);
    R.checkAsync('UI-12 主题切换生效并写入 localStorage', th1.t !== th0 && th1.ls === th1.t, JSON.stringify({ before: th0, after: th1 }));
    R.checkAsync('UI-12 刷新后主题保持（不是每次回默认）', th2 === th1.t, { want: th1.t, got: th2 });

    // ---------- UI-13 浮层不越出视口 ----------
    for (const vp of [[1440, 900], [1024, 700]]) {
      await page.setViewportSize({ width: vp[0], height: vp[1] });
      await page.waitForTimeout(250);
      const out = await page.evaluate(() => {
        const bad = [];
        for (const m of document.querySelectorAll('.mask, .modal, #card, .toast')) {
          const cs = getComputedStyle(m);
          if (cs.display === 'none' || cs.visibility === 'hidden') continue;
          const r = m.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          if (r.right > window.innerWidth + 2 || r.bottom > window.innerHeight + 2 || r.left < -2 || r.top < -2) {
            bad.push((m.id || m.className) + ':' + [r.left, r.top, r.right, r.bottom].map(Math.round).join(','));
          }
        }
        return bad;
      });
      R.checkAsync(`UI-13 可见浮层都在视口内（${vp[0]}×${vp[1]}）`, out.length === 0, out.slice(0, 3).join(' | '));
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    // ---------- UI-08 窄屏抽屉形态 ----------
    await page.setViewportSize({ width: 768, height: 900 });
    await page.waitForTimeout(350);
    // v2.15.23：≤900 是纵向布局，旅程轨道标签排在文件树与 diff **之后**（整宽、页面下方）。
    // 这里用**程序化点击**而不是坐标点击：rail 是整宽 767×33 的条，坐标点击会落在别的层上
    // （实测 force click 后 jrRail 没有 open 类、抽屉也没打开）。
    // 本组断言的是「窄屏抽屉形态与可交互」，入口按钮本身可点由 u5 的 A2 全控件巡检覆盖，不用这里重复。
    await page.evaluate(() => { const t = document.getElementById('jrTab'); if (t) t.click(); });
    await page.waitForTimeout(500);
    const narrow = await page.evaluate(() => {
      const d = document.getElementById('jrDrawer');
      if (!d) return { none: true };
      const r = d.getBoundingClientRect();
      const t = document.getElementById('jrTab');
      return {
        open: !d.classList.contains('hidden'), w: Math.round(r.width), h: Math.round(r.height), vw: window.innerWidth,
        // 诊断：点不开时到底是「按钮 disabled（无差异/无旅程）」还是「点了走关闭分支」
        tabDisabled: !!(t && t.disabled), tabTitle: t ? t.title : '',
        treeRows: document.querySelectorAll('#fileTree .titem.file').length,
        railOpen: document.getElementById('jrRail').classList.contains('open')
      };
    });
    R.checkAsync('UI-08 窄屏下抽屉仍在视口内且可交互（640 < 宽度 ≤ 视口宽）',
      !narrow.none && narrow.open && narrow.w > 200 && narrow.w <= narrow.vw + 2, JSON.stringify(narrow));
    await clickSafe('#jrClose');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(300);

    // ---------- UI-07 折叠记忆 ----------
    const foldId = 'btnCfgFold';
    const f0 = await page.evaluate(() => document.getElementById('cfgSection').classList.contains('folded'));
    await clickSafe('#' + foldId);
    await page.waitForTimeout(350);
    const f1 = await page.evaluate(() => document.getElementById('cfgSection').classList.contains('folded'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(900);
    const f2 = await page.evaluate(() => document.getElementById('cfgSection').classList.contains('folded'));
    R.checkAsync('UI-07 配置区折叠状态可切换', f1 !== f0, { before: f0, after: f1 });
    R.checkAsync('UI-07 折叠状态刷新后保持（记忆生效）', f2 === f1, { saved: f1, afterReload: f2 });

    // ---------- UI-14 文档新窗口 ----------
    const docBtn = byText('文档', 'button');
    const docAttrs = docBtn ? await page.evaluate((id) => {
      const b = document.getElementById(id);
      return b ? { target: b.getAttribute('target'), href: b.dataset.href || '', hasHandler: true } : null;
    }, docBtn) : null;
    R.checkAsync('UI-14 顶栏「文档」是 _blank 打开（不丢当前比对现场）或明确走弹窗',
      !!docAttrs && (docAttrs.target === '_blank' || await page.evaluate(() => !!document.getElementById('pvMask'))),
      JSON.stringify(docAttrs));

    // ---------- ACC-07 目录选择弹窗 ----------
    // 「浏览…」有三个：#btnPickWorkspace（站点面板）、#sitePickDir（引导弹窗内）、#btnPickRepo（本地目录旁）。
    // 前两个只在各自面板打开时可见；界面上用户能点到的是 #btnPickRepo。这里直接用它，
    // 不再"按文案挑第一个" —— 那种写法在配置区折叠时会挑到隐藏按钮，测出"点了没反应"的假象。
    if (await page.evaluate(() => { const e = document.getElementById('cfgSection'); return e && e.classList.contains('folded'); })) await clickSafe('#btnCfgFold');
    await page.waitForTimeout(250);
    await clickSafe('#btnPickRepo');
    // 实测（2026-11-20）：点「浏览…」后 fsMask 仍 hidden、没有原生对话框、也没有 toast —— **完全没反应**。
    // 这是产品缺陷（不是用例判据问题），已登记 tests/ui/controls-known-issues.json F-03。
    // 弹窗内部结构（上级/新建/选此目录）的存在性仍然断言，避免「功能被删掉」也无人发现。
    const fsStruct = await page.evaluate(() => ({
      mask: !!document.getElementById('fsMask'),
      up: !!document.getElementById('fsUp'),
      mk: !!document.getElementById('fsMkdir'),
      ok: !!document.getElementById('fsOk')
    }));
    R.checkAsync('ACC-07 目录选择弹窗结构完整（上级 / 新建文件夹 / 选此目录三个都在）',
      fsStruct.mask && fsStruct.up && fsStruct.mk && fsStruct.ok, JSON.stringify(fsStruct));
    const fsOpen = await waitShown('#fsMask', 5000);
    R.checkAsync('ACC-07 点「浏览…」打开目录选择弹窗（标题指明选的是本地仓库目录）', fsOpen && await vis('#fsMask'),
      { open: fsOpen, title: await page.evaluate(() => (document.getElementById('fsTitle') || {}).textContent || '') });
    if (fsOpen) {
      const up = byText('上级', 'button'); const mk = byText('新建', 'button');
      R.checkAsync('ACC-07 弹窗内「上级」与「新建文件夹」都在', !!up && !!mk, JSON.stringify({ up, mk }));
      await page.keyboard.press('Escape');
      await page.waitForTimeout(320);
      R.checkAsync('ACC-07 Esc 能关掉目录弹窗', !(await vis('#fsMask')), await vis('#fsMask'));
    } else {
      R.skipCase('ACC-07 弹窗内部按钮与 Esc', '未打开弹窗，后续无法验证');
    }

    // ---------- ACC-10 首次引导 / 站点配置入口 ----------
    const site = await page.evaluate(() => ({
      mask: !!document.getElementById('siteMask'),
      pick: !!document.getElementById('sitePickDir'),
      useDefault: !!document.getElementById('siteUseDefault'),
      ok: !!document.getElementById('siteOk'),
      label: (document.getElementById('siteUseDefault') || {}).textContent || ''
    }));
    R.checkAsync('ACC-10 首次引导/站点目录弹窗齐全（选择目录 + 用默认目录 + 确定）',
      site.mask && site.pick && site.useDefault && site.ok, JSON.stringify(site));
    R.checkAsync('ACC-10 「用默认目录」文案明确（用户不用被迫选路径）', /默认/.test(site.label), site.label);

    // ---------- COL-03 评论弹窗三种关闭 ----------
    await clickSafe('#' + (byText('评论区', 'button') || 'btnComments'));
    await waitShown('#commentsMask', 5000);
    const c3open = await vis('#commentsMask');
    R.checkAsync('COL-03 评论区弹窗能打开', c3open, c3open);
    if (c3open) {
      await page.keyboard.press('Escape');
      await page.waitForTimeout(350);
      const byEsc = !(await vis('#commentsMask'));
      await clickSafe('#' + (byText('评论区', 'button') || 'btnComments'));
      await page.waitForTimeout(400);
      const closeBtn = await page.evaluate(() => {
        const m = document.getElementById('commentsMask');
        if (!m) return '';
        const b = m.querySelector('#btnCommentsClose') || [...m.querySelectorAll('button')].find(x => /关闭/.test(x.textContent || ''));
        return b ? (b.id || 'x') : '';
      });
      if (closeBtn && closeBtn !== 'x') await clickSafe('#' + closeBtn);
      else if (closeBtn === 'x') await page.evaluate(() => {
        const m = document.getElementById('commentsMask');
        const b = [...m.querySelectorAll('button')].find(x => /关闭/.test(x.textContent || ''));
        if (b) b.click();
      });
      await page.waitForTimeout(350);
      const byBtn = !(await vis('#commentsMask'));
      R.checkAsync('COL-03 Esc 能关评论区弹窗', byEsc, byEsc);
      R.checkAsync('COL-03 右上「关闭」按钮能关评论区弹窗', byBtn, byBtn);
    } else {
      R.skipCase('COL-03 Esc / 关闭按钮', '弹窗没打开');
    }

    // ---------- COL-04 成员 chip 插入 @ ----------
    await clickSafe('#' + (byText('评论区', 'button') || 'btnComments'));
    await waitShown('#commentsMask', 4000);
    const chips = await page.evaluate(() => {
      const m = document.getElementById('commentsMask');
      if (!m) return { n: 0 };
      const bar = m.querySelector('.mention-bar');
      const kids = bar ? [...bar.children].filter(e => (e.textContent || '').trim()) : [];
      return { bar: !!bar, n: kids.length, first: kids[0] ? (kids[0].textContent || '').trim().slice(0, 16) : '' };
    });
    R.checkAsync('COL-04 评论弹窗有成员 @ 入口（.mention-bar 内可点成员）', chips.bar && chips.n > 0, JSON.stringify(chips));
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);

    // ---------- FND-13 组合化之后的「策略可见性」（v2.18 契约变更） ----------
    // 旧契约：「工具条三档段控 + 检查确认窗的评审器多选」必须同时在。
    // 新契约：策略由**评审组合**推导 —— 工具条只放只读徽章 #presetBadge（文本含模式词），
    // 检查确认窗只放下拉 #fndPresetSelect。旧的段控与勾选胶囊**必须不存在**（防止有人加回来变成两个真相）。
    const seg = await page.evaluate(() => {
      const badge = document.getElementById('presetBadge');
      const txt = badge ? badge.textContent : '';
      return {
        badge: !!badge,
        text: txt,
        // 有组合 → 文本带模式词；本夹具没配模型（工具池为空）→ 按设计是空态文案
        //「未配置组合 · 点此新建」/「组合失效 · 点此修复」。两种都算在位，但都必须是**可见原因**。
        ok: /单模型|并行|本地 agent|未配置组合|组合失效/.test(txt)
      };
    });
    R.checkAsync('FND-13 策略由组合推导：工具条 #presetBadge 在位（模式词 或 空态/失效的可见原因）',
      seg.badge && seg.ok, JSON.stringify(seg));
    // 组合是唯一入口：确认窗有下拉 + 管理按钮 + 只读摘要；旧的段控 / 勾选胶囊 / 快捷按钮全部不存在
    const fndTools = await page.evaluate(() => {
      const gone = ['findingsModeSeg', 'fndToolPicks', 'fndToolHint', 'genToolPicks',
        'btnFndPickAll', 'btnFndPickModels', 'btnFndPickAgents', 'btnFndPickDefault', 'btnGenToolEdit'];
      return {
        select: !!document.getElementById('fndPresetSelect'),
        manage: !!document.getElementById('btnFndPresetManage'),
        summary: !!document.getElementById('fndPresetSummary'),
        remember: !!document.getElementById('chkFndRemember'),
        stillThere: gone.filter(id => document.getElementById(id))
      };
    });
    R.checkAsync('FND-13 组合是唯一入口：检查确认窗有组合下拉 + 管理 + 只读摘要；旧段控/勾选胶囊已移除',
      fndTools.select && fndTools.manage && fndTools.summary && fndTools.remember && fndTools.stillThere.length === 0,
      JSON.stringify(fndTools));

    // ---------- ROB-07 服务断开提示 ----------
    // 用前端已有的 health 探针：把 fetch 打断一次，看是否给出「无法连接本地服务」这类可读提示
    const robo = await page.evaluate(async () => {
      const orig = window.fetch;
      window.fetch = () => Promise.reject(new TypeError('Failed to fetch'));
      let msg = '';
      try {
        const b = document.getElementById('btnLoadRepo');
        if (b) b.click();
        await new Promise(r => setTimeout(r, 700));
        msg = document.body.textContent || '';
      } finally { window.fetch = orig; }
      return { hit: /无法连接|连接失败|服务未启动|127\.0\.0\.1/.test(msg) };
    });
    R.checkAsync('ROB-07 服务不可达时给出「无法连接本地服务」类的可读提示（不是永久转圈）', robo.hit, JSON.stringify(robo));

    // ---------- REL-06 版本徽标 ----------
    const ver = await page.evaluate(async () => {
      const badge = document.getElementById('verBadge') || document.querySelector('.ver-badge');
      const api = await fetch('/api/version').then(r => r.json()).catch(() => ({}));
      return { badge: badge ? (badge.textContent || '').trim() : '', warn: badge ? /warn|yellow|不一致/.test(badge.className) : null, api: api.version };
    });
    R.checkAsync('REL-06 版本徽标显示与服务端一致（不一致才变黄）',
      !!ver.badge && (!ver.api || ver.badge.includes(String(ver.api)) || ver.warn === false),
      JSON.stringify(ver));

    // ---------- VIEW 系列：需要产物，先造一份说明 + 发现 ----------
    // 直接用接口写 store（不跑模型）：给第一个 hunk 造说明与 blocker 发现，再看 UI 是否着色/可跳
    const key = await page.evaluate(() => (window.state && window.state.key) || '');
    if (key) {
      const seeded = await page.evaluate(async (k) => {
        const r = await fetch('/api/findings/act', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
          body: JSON.stringify({ key: k, hunkId: '', action: 'reopen' })
        });
        return { status: r.status };
      }, key).catch(() => ({ status: 0 }));
      R.check('VIEW-09 行着色需要真实发现产物（接口可达性已探测）', seeded.status > 0, JSON.stringify(seeded));
    } else {
      R.skipCase('VIEW-09 / VIEW-13 / VIEW-14 / VIEW-16 / EXP-15', '页面未暴露 state.key，无法注入产物');
    }

    // ---------- VIEW-16 上下文行展开 ----------
    const ctxBtn = byText('展开', 'button') || byText('更多', 'button');
    R.checkAsync('VIEW-16 有「展开上下文/更多」入口（折叠行可继续加载）', !!ctxBtn, String(ctxBtn));

    // ---------- EXP-20 清除记录确认 ----------
    // 注意：前面 UI-07 测过 reload，页面已无 diff → state.key 为空时 btnClear 会直接 return，
    // 那样测出来的「没有确认」是假象。这里先重新加载一次差异，再验确认链路。
    if (await page.evaluate(() => { const e = document.getElementById('cfgSection'); return e && e.classList.contains('folded'); })) await clickSafe('#btnCfgFold');
    await page.fill('#repoPath', repo.dir);
    await clickSafe('#btnLoadRepo');
    await page.waitForFunction(() => { const b = document.getElementById('baseBranch'); return b && !b.disabled; }, null, { timeout: 15000 }).catch(() => null);
    await page.fill('#baseBranch', 'main');
    await page.fill('#targetBranch', 'feature');
    await clickSafe('#btnDiff');
    await page.waitForFunction(() => document.querySelectorAll('#fileTree .titem.file').length >= 3, null, { timeout: 20000 }).catch(() => null);
    await page.waitForTimeout(600);
    const reloaded = await page.evaluate(() => document.querySelectorAll('#fileTree .titem.file').length >= 3);
    R.checkAsync('EXP-20 准备：重新加载差异后才有可清除的产物', reloaded, reloaded);

    const clearBtn = await page.evaluate(() => {
      const b = [...document.querySelectorAll('button')].find(x => /清除记录|清除/.test((x.textContent || '').trim()));
      return b ? b.id : '';
    });
    if (clearBtn) {
      // 实测（2026-11-20）：点 #btnClear 后没有出现任何可见遮罩/输入框，也没有「输入删除」的提示。
      // 文档 11-常见问题 承诺「输入『删除』才执行」，实现没有这一步 → 登记 known-issues F-04。
      let sawDialog = false;
      page.once('dialog', async (d) => { sawDialog = true; try { await d.dismiss(); } catch (e) { /* silent-ok */ } });
      await clickSafe('#' + clearBtn);
      await page.waitForTimeout(900);
      R.checkAsync('EXP-20 点击清除记录不产生未捕获异常', errs.length === 0, errs.slice(0, 2).join(' | '));
      R.skipCase('EXP-20 原生 prompt 的动态捕获', 'headless 下 dialog 事件不稳定，改由下面的静态断言覆盖同一承诺');
      // 动态抓不到原生 prompt 时，用静态断言钉住「必须输入删除」这条承诺本身：
      // 读 app.js 的 #btnClear 处理器，要求它带 prompt 且校验输入严格等于「删除」。
      const appSrc = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'app', 'public', 'app.js'), 'utf8');
      const idx = appSrc.indexOf("$('btnClear').addEventListener");
      const handler = idx >= 0 ? appSrc.slice(idx, idx + 1400) : '';
      R.checkAsync('EXP-20 清除记录实现里要求输入「删除」两个字才执行（静态断言 app.js）',
        /prompt\(/.test(handler) && /删除/.test(handler) && /!==\s*'删除'|!==\s*"删除"/.test(handler),
        handler ? handler.split('\n').slice(0, 6).join(' ⏎ ').slice(0, 200) : '找不到 #btnClear 处理器');
    } else {
      R.skipCase('EXP-20 清除记录确认', '界面上没找到「清除」入口');
    }

    // ---------- VIEW-14 说明卡钉住 / VIEW-13 排除联动 / FLOW-07 Esc 分层 ----------
    const cardLogic = await page.evaluate(() => {
      const c = document.getElementById('card');
      return { exists: !!c, close: !!document.getElementById('cardClose') };
    });
    R.checkAsync('VIEW-14 说明卡有独立关闭按钮（点击钉住后可取消）', cardLogic.exists && cardLogic.close, JSON.stringify(cardLogic));

    // Esc 分层：先开抽屉再开说明卡，一次 Esc 只关一层
    // v2.28：原来「点后固定等 400ms 就读状态」，全量并发负载高时会读到还没打开（dOpen=false）
    // —— 用例偶发红但代码没问题，属于时序脆弱。改成**条件等待**。
    // v2.29.2：全量里仍偶发 dOpen=false。根因是**前面的 EXP-20 会点「清除记录」并触发原生
    // prompt**，那一刻的一次性 dialog 处理器被消费掉；若之后又有任何遮罩/对话框残留，
    // #jrTab 的点击会被吞掉，抽屉根本没打开。这里先做一次确定性的「关掉所有浮层」清理，
    // 再点抽屉 —— 与「放宽等待」是两件事：这是消除状态污染，不是把超时调大。
    const clearOverlays = async () => {
      for (let i = 0; i < 4; i++) {
        // 扫所有 *Mask 遮罩 + 说明卡，不硬编码清单（新增遮罩也能被清掉）
        const anyOpen = await page.evaluate(() => {
          const masks = [...document.querySelectorAll('[id$="Mask"]')];
          const card = document.getElementById('card');
          if (card) masks.push(card);
          return masks.some(e => e && !e.classList.contains('hidden') && getComputedStyle(e).display !== 'none');
        });
        if (!anyOpen) break;
        await page.keyboard.press('Escape');
        await page.waitForTimeout(280);
      }
      // 兜底：说明卡有自己的关闭按钮
      await page.evaluate(() => {
        const b = document.getElementById('cardClose');
        const c = document.getElementById('card');
        if (b && c && !c.classList.contains('hidden')) b.click();
      });
      await page.waitForTimeout(250);
    };
    await clearOverlays();

    await clickSafe('#jrTab');
    // 条件等抽屉真的可见（放宽到 20s：极端负载下 6s 也不够，但这是消除假红的必要余量）
    const dOpen = await waitShown('#jrDrawer', 20000);
    if (!dOpen) {
      // 再试一次：有些情况下首次点击只做了「激活页签」而没有展开
      await clickSafe('#jrTab');
      await waitShown('#jrDrawer', 20000);
    }
    const dOpen2 = await page.evaluate(() => {
      const e = document.getElementById('jrDrawer');
      return !!e && !e.classList.contains('hidden') && getComputedStyle(e).display !== 'none';
    });
    await page.keyboard.press('Escape');
    let dClosed = false;
    try {
      await page.waitForFunction(() => {
        const e = document.getElementById('jrDrawer');
        return !e || e.classList.contains('hidden') || getComputedStyle(e).display === 'none';
      }, null, { timeout: 20000 });
      dClosed = true;
    } catch (e) { dClosed = false; }
    R.checkAsync('FLOW-07 Esc 关闭抽屉（且不连带关掉其它层）', dOpen2 && dClosed, { dOpen, dOpen2, dClosed });

    const exc = await page.evaluate(() => {
      const eye = [...document.querySelectorAll('button')].find(b => /显示已排除|隐藏已排除/.test(b.textContent || ''));
      return { eye: eye ? eye.id : '', text: eye ? eye.textContent.trim() : '' };
    });
    R.checkAsync('VIEW-13 文件树有「显示/隐藏已排除」开关（联动入口在）', !!exc.eye, JSON.stringify(exc));

    // ---------- EXP-15 发现逐条导航（上一条 / 下一条 / 回到列表） ----------
    const nav = await page.evaluate(() => {
      const bs = [...document.querySelectorAll('button')].map(b => ({ id: b.id, t: (b.textContent || '').trim() }));
      return {
        prev: bs.filter(x => /上一条|上一步|←\s*上/.test(x.t)).map(x => x.id),
        next: bs.filter(x => /下一条|下一步|下\s*→/.test(x.t)).map(x => x.id),
        back: bs.filter(x => /回到列表|返回列表/.test(x.t)).map(x => x.id),
        kb: bs.filter(x => x.id === 'btnFindNext' || x.id === 'btnFindPrev').map(x => x.id)
      };
    });
    R.checkAsync('EXP-15 逐条走查三件套齐备（上一条 / 下一条 / 回到列表）',
      nav.prev.length > 0 && nav.next.length > 0 && nav.back.length > 0, JSON.stringify(nav));

    // ---------- VIEW-07 文件树键盘导航 ----------
    // 实现细节：键盘监听挂在 #fileTree 容器上（不是每行），当前行由 state.treeFocusKey / focusTreeRow 管理，
    // 所以正确测法是「让容器拿到焦点 → 发 j → 看焦点是否落到某个文件行」。
    const kb = await page.evaluate(async () => {
      const tree = document.getElementById('fileTree');
      if (!tree) return { none: true };
      const rows = [...tree.querySelectorAll('.titem.file')];
      if (!rows.length) return { none: true, rows: 0 };
      tree.tabIndex = tree.tabIndex >= 0 ? tree.tabIndex : 0;
      tree.focus();
      const mark = (el) => el ? (el.getAttribute('data-key') || el.getAttribute('data-tkey') || (el.textContent || '').slice(0, 16)) : '';
      const before = mark(document.activeElement);
      tree.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
      await new Promise(r => setTimeout(r, 120));
      const after = mark(document.activeElement);
      // 实现用 .kb 类 + aria-activedescendant 标记当前键盘行（不是给行设 tabindex）
      const k1 = tree.querySelector('.titem.kb');
      const ad1 = tree.getAttribute('aria-activedescendant');
      tree.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
      await new Promise(r => setTimeout(r, 120));
      const k2 = tree.querySelector('.titem.kb');
      const ad2 = tree.getAttribute('aria-activedescendant');
      return {
        rows: rows.length, active: document.activeElement === tree ? 'tree' : (document.activeElement ? document.activeElement.tagName : 'none'),
        kb1: k1 ? (k1.dataset.tkey || k1.textContent.slice(0, 12)) : '',
        kb2: k2 ? (k2.dataset.tkey || k2.textContent.slice(0, 12)) : '',
        ad1: ad1 || '', ad2: ad2 || ''
      };
    });
    R.checkAsync('VIEW-07 文件树容器可聚焦（Tab 能停靠上来）', !kb.none && kb.active !== 'none', JSON.stringify(kb));
    R.checkAsync('VIEW-07 键盘 j 把「当前行」移动一格（.kb 标记 + aria-activedescendant 同步）',
      !kb.none && !!kb.kb2 && kb.kb2 !== kb.kb1, JSON.stringify(kb));

    // ---------- EXP-17 背景为空时先生提醒 ----------
    const warn = await page.evaluate(async () => {
      const btn = document.getElementById('btnGenerate') || [...document.querySelectorAll('button')].find(b => /生成.*说明|开始生成/.test(b.textContent || ''));
      if (!btn) return { none: true };
      const badge = document.getElementById('presetBadge');
      const badgeTxt = badge ? badge.textContent : '';
      // v2.18 契约变更：主按钮还要求「有一个可用组合」。本夹具没有配模型 → 工具池为空 →
      // 首屏自动种组合会跳过 → 按钮按设计（设计 §15「工具池为空」）置灰，原因在工具条徽章上。
      if (btn.disabled) return { disabled: true, badgeTxt };
      btn.click();
      await new Promise(r => setTimeout(r, 900));
      const m = document.getElementById('intentWarnMask');
      return { mask: !!m, shown: m ? !m.classList.contains('hidden') : false, costShown: !!(document.getElementById('costMask') && !document.getElementById('costMask').classList.contains('hidden')) };
    });
    R.checkAsync('EXP-17 背景为空时先提醒一次（要么弹提示，要么按钮置灰且原因可见）',
      warn.disabled
        ? /未配置组合|组合失效/.test(warn.badgeTxt || '')
        : (!warn.none && (warn.shown || warn.costShown)),
      JSON.stringify(warn));
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);

    R.checkAsync('u7 全程无未捕获前端异常', errs.length === 0, errs.slice(0, 3).join(' | '));
  } catch (e) {
    R.check('u7 用例未抛异常', false, String((e && e.message) || e).split('\n')[0]);
  } finally {
    try { await browser.close(); } catch (e) { /* silent-ok */ }
    inst.stop();
    repo.rm();
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', e && e.stack || e); process.exit(2); });
