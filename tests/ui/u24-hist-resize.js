// tests/ui/u24-hist-resize.js —— 任务记录弹窗：默认大尺寸 + 拖拽缩放（对照 tests/acceptance/task-history-resize.md）
'use strict';
const { chromium } = require('playwright-core');
const { createRunner, startInstance } = require('../lib/harness');

const EXE = process.env.CHROME_PATH
  || '/Users/zmb/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';
const R = createRunner('u24 任务记录弹窗：默认大尺寸与拖拽缩放');

(async () => {
  R.begin();
  let inst = null, browser = null;
  const errs = [];
  try {
    inst = await startInstance({ config: 'auth:\n  enabled: false' });
    browser = await chromium.launch({ headless: true, executablePath: EXE });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', e => errs.push(String((e && e.message) || e)));
    await page.goto(inst.url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(500);

    const open = async () => {
      await page.click('#btnHistory');
      await page.waitForSelector('#histMask:not(.hidden)', { timeout: 8000 });
      await page.waitForTimeout(350);
    };
    const geo = () => page.evaluate(() => {
      const mask = document.getElementById('histMask');
      const modal = mask.querySelector('.hist-modal');
      const list = document.getElementById('histList');
      const grip = document.getElementById('histResize');
      const close = document.getElementById('btnHistClose');
      const x = mask.querySelector('.mask-x');
      const inside = (r) => r && r.width > 0 && r.height > 0 && r.left >= -1 && r.top >= -1 &&
        r.right <= window.innerWidth + 1 && r.bottom <= window.innerHeight + 1;
      const r = modal.getBoundingClientRect(), lr = list.getBoundingClientRect(), gr = grip.getBoundingClientRect();
      const saved = localStorage.getItem('argus_hist_modal_size');
      let savedObj = null;
      try { savedObj = saved ? JSON.parse(saved) : null; } catch (e) { savedObj = null; }
      return {
        vw: window.innerWidth, vh: window.innerHeight,
        left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom),
        w: Math.round(r.width), h: Math.round(r.height),
        listH: Math.round(lr.height), listW: Math.round(lr.width),
        listOverflowY: getComputedStyle(list).overflowY,
        gripDisplay: getComputedStyle(grip).display, gripW: Math.round(gr.width), gripH: Math.round(gr.height),
        gripInside: inside(gr), closeInside: inside(close.getBoundingClientRect()), xInside: inside(x.getBoundingClientRect()),
        overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
        inlineW: modal.style.width, inlineH: modal.style.height, saved, savedObj
      };
    });
    const dragGrip = async (dx, dy) => {
      const b = await page.locator('#histResize').boundingBox();
      if (!b) return false;
      const x0 = b.x + b.width / 2, y0 = b.y + b.height / 2;
      await page.mouse.move(x0, y0);
      await page.mouse.down();
      await page.mouse.move(x0 + dx, y0 + dy, { steps: 6 });
      await page.mouse.up();
      await page.waitForTimeout(180);
      return true;
    };

    await open();
    const g0 = await geo();
    await R.checkAsync('A1 默认弹窗接近大屏（宽 ' + g0.w + ' × 高 ' + g0.h + '，不是原来的 560px 窄条）',
      g0.w >= 1200 && g0.w <= g0.vw && g0.h >= 700 && g0.h <= g0.vh, JSON.stringify(g0));
    await R.checkAsync('A1 列表占满剩余高度并独立滚动（列表高 ' + g0.listH + '，overflowY=' + g0.listOverflowY + '）',
      g0.listH >= 500 && g0.listOverflowY === 'auto' && g0.listW >= 1000, JSON.stringify(g0));
    await R.checkAsync('A1 弹窗居中、不越出视口且无横向溢出；关闭按钮/✕/缩放手柄均可见可点',
      Math.abs((g0.left + g0.right) / 2 - g0.vw / 2) <= 2 &&
      Math.abs((g0.top + g0.bottom) / 2 - g0.vh / 2) <= 2 &&
      !g0.overflowX && g0.gripDisplay !== 'none' && g0.gripW >= 18 && g0.gripH >= 18 &&
      g0.gripInside && g0.closeInside && g0.xInside, JSON.stringify(g0));

    // A2：拖右下角把窗口拉大（40px 位移 → 宽高各 +80，仍居中且跟手）
    await dragGrip(30, 20);
    const g1 = await geo();
    await R.checkAsync('A2 拖拽后窗口明显变大（宽 ' + g0.w + '→' + g1.w + '，高 ' + g0.h + '→' + g1.h + '）',
      g1.w >= g0.w + 50 && g1.h >= g0.h + 30 && !g1.overflowX, JSON.stringify({ g0, g1 }));
    await R.checkAsync('A2 拖拽后仍居中、边界可见，并记住尺寸',
      Math.abs((g1.left + g1.right) / 2 - g1.vw / 2) <= 2 && Math.abs((g1.top + g1.bottom) / 2 - g1.vh / 2) <= 2 &&
      g1.left >= 0 && g1.top >= 0 && g1.right <= g1.vw && g1.bottom <= g1.vh &&
      !!g1.savedObj && Math.abs(g1.savedObj.w - g1.w) <= 1 && Math.abs(g1.savedObj.h - g1.h) <= 1, JSON.stringify(g1));
    await R.checkAsync('A2 拖拽结束后未残留拖拽态',
      await page.evaluate(() => !document.body.classList.contains('hist-resizing') &&
        !document.getElementById('histResize').classList.contains('dragging')));

    // A3：继续猛拖 → 最大尺寸被限制在视口内
    const b1 = await page.locator('#histResize').boundingBox();
    await page.mouse.move(b1.x + b1.width / 2, b1.y + b1.height / 2);
    await page.mouse.down();
    await page.mouse.move(g1.vw - 2, g1.vh - 2, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(180);
    const g2 = await geo();
    await R.checkAsync('A3 猛拖后不越出视口（宽 ' + g2.w + ' ≤ ' + (g2.vw - 16) + '，高 ' + g2.h + ' ≤ ' + (g2.vh - 16) + '）',
      g2.w <= g2.vw - 15 && g2.h <= g2.vh - 15 &&
      g2.left >= 7 && g2.top >= 7 && g2.right <= g2.vw - 7 && g2.bottom <= g2.vh - 7 &&
      g2.left <= 9 && g2.top <= 9, JSON.stringify(g2));

    // A4：关闭再打开，尺寸保留
    await page.click('#btnHistClose');
    await page.waitForFunction(() => document.getElementById('histMask').classList.contains('hidden'), null, { timeout: 5000 });
    await open();
    const g3 = await geo();
    await R.checkAsync('A4 关闭再打开沿用上次拖出来的尺寸（' + g3.w + '×' + g3.h + '）',
      Math.abs(g3.w - g2.w) <= 1 && Math.abs(g3.h - g2.h) <= 1 && !!g3.savedObj, JSON.stringify(g3));

    // A5：双击手柄恢复默认，并清除记忆
    const b3 = await page.locator('#histResize').boundingBox();
    await page.mouse.click(b3.x + b3.width / 2, b3.y + b3.height / 2);
    await page.waitForTimeout(80);
    await page.mouse.click(b3.x + b3.width / 2, b3.y + b3.height / 2);
    await page.waitForTimeout(220);
    const g4 = await geo();
    await R.checkAsync('A5 双击手柄恢复默认大小（' + g4.w + '×' + g4.h + '），记忆清空',
      Math.abs(g4.w - g0.w) <= 1 && Math.abs(g4.h - g0.h) <= 1 && g4.saved === null, JSON.stringify(g4));

    // A6：键盘方向键调整并记忆
    await page.locator('#histResize').focus();
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(100);
    const g5 = await geo();
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(100);
    const g6 = await geo();
    await R.checkAsync('A6 方向键调整宽高并记住（宽 ' + g4.w + '→' + g5.w + '，高 ' + g4.h + '→' + g6.h + '）',
      g5.w >= g4.w + 20 && g6.h >= g4.h + 20 && !!g6.savedObj &&
      Math.abs(g6.savedObj.w - g6.w) <= 1 && Math.abs(g6.savedObj.h - g6.h) <= 1, JSON.stringify({ g4, g5, g6 }));

    // A7：窄屏贴视口、隐藏手柄、清除桌面内联尺寸
    await page.setViewportSize({ width: 768, height: 900 });
    await page.waitForTimeout(350);
    const g7 = await geo();
    await R.checkAsync('A7 窄屏弹窗贴视口（' + g7.left + ',' + g7.top + ' ' + g7.w + '×' + g7.h + '）、不横向溢出、按钮仍在视口内',
      g7.w === g7.vw - 16 && g7.h === g7.vh - 16 && g7.left === 8 && g7.top === 8 &&
      !g7.overflowX && g7.closeInside && g7.xInside && g7.inlineW === '' && g7.inlineH === '', JSON.stringify(g7));
    await R.checkAsync('A7 窄屏隐藏缩放手柄',
      g7.gripDisplay === 'none', JSON.stringify({ gripDisplay: g7.gripDisplay }));

    await R.checkAsync('全程无前端脚本错误', errs.length === 0, errs.slice(0, 3).join(' | '));
  } catch (e) {
    await R.checkAsync('用例未抛异常', false, String((e && e.stack) || e).slice(0, 800));
  } finally {
    try { if (browser) await browser.close(); } catch (e) { /* 忽略 */ }
    try { if (inst) inst.stop(); } catch (e) { /* 忽略 */ }
  }
  process.exit(R.done() ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
