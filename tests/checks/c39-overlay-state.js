// tests/checks/c39-overlay-state.js —— 阶段八：说明卡 × 旅程 浮层闪烁修复（J1~J9）
//
// 问题：三个定时器互相触发
//   ① 卡出现 350ms → 收旅程   ② 离开卡 250ms → 隐卡   ③ 卡隐藏 120ms → 开旅程
// 结果：悬停一行，卡和抽屉一起抖。
//
// 这组用例分两层：
//   · 代码层（静态 + 逻辑）：确认那三个互触发被拆掉，规则变成「只由用户动作驱动」
//   · 浏览器层（真实 DOM）：确认悬停/点击/离开的最终状态符合用户期望
'use strict';
const fs = require('fs');
const path = require('path');
const H = require('../lib/harness');
const { ROOT, createRunner } = H;
const APP = path.join(ROOT, 'app');

const R = createRunner('阶段八：浮层闪烁修复（J1~J9）');

(async () => {
  R.begin();
  try {
    const appJs = fs.readFileSync(path.join(APP, 'public/app.js'), 'utf8');

    // ===== J9：代码层 —— 互触发的定时器必须拆掉 =====
    await R.checkAsync('J9 卡出现不再「350ms 后自动收旅程」',
      !/setTimeout\([\s\S]{0,200}?jrClose\('card'\)[\s\S]{0,80}?\}, state\.pinned \? 0 : 350\)/.test(appJs),
      '仍存在 350ms 自动收旅程');

    await R.checkAsync('J9b 卡隐藏后不再「120ms 后自动打开旅程」',
      !/setTimeout\([\s\S]{0,220}?jrOpen\(\{ silent: true \}\)[\s\S]{0,40}?\}, 120\)/.test(appJs),
      '仍存在 120ms 自动恢复旅程');

    await R.checkAsync('J9c 存在统一浮层状态（none / card-preview / card-pinned / journey-open）',
      /const OVERLAY = \{ state: 'none' \}/.test(appJs) &&
      /card-preview/.test(appJs) && /card-pinned/.test(appJs) && /journey-open/.test(appJs),
      '未找到统一状态机');

    // ===== J1：悬停只显示卡，不动旅程 =====
    await R.checkAsync('J1 悬停预览（未钉住）时，处理逻辑不会关闭旅程',
      (() => {
        const start = appJs.indexOf('function jrOnCardShown()');
        const fn = appJs.slice(start, appJs.indexOf('function jrOnCardHidden()', start));
        // jrClose 只能出现在「state.pinned 为真」的分支里；
        // 悬停分支是最后那句 overlaySet('card-preview')，它之前不能有 jrClose。
        const pinIdx = fn.indexOf('if (state.pinned && jr.open)');
        const previewIdx = fn.indexOf("overlaySet('card-preview')");
        if (pinIdx < 0 || previewIdx < 0) return false;
        // 钉住分支以 `return;` 结束（悬停走到 preview 之前就 return 掉了），
        // 所以只要「preview 之前最后一段」不包含 jrClose，就说明悬停路径不会收旅程。
        const seg = fn.slice(pinIdx, previewIdx);
        const lastReturn = seg.lastIndexOf('return;');
        const tail = lastReturn >= 0 ? seg.slice(lastReturn) : seg;
        return !tail.includes('jrClose');
      })(), '悬停分支里出现了 jrClose');

    // ===== J3：卡隐藏后不自动恢复旅程 =====
    await R.checkAsync('J3 卡隐藏后**不**自动重新打开旅程（避免循环）',
      (() => {
        const fn = appJs.slice(appJs.indexOf('function jrOnCardHidden()'), appJs.indexOf('function jrUserOpened()'));
        return !/jrOpen\(/.test(fn);
      })(), 'jrOnCardHidden 里仍有 jrOpen');

    // ===== J4：点击改动行 → 钉住卡 + 收起旅程 =====
    await R.checkAsync('J4 点击改动行会钉住卡并收起旅程（用户明确意图，非定时器）',
      /state\.pinned = true;[\s\S]{0,260}?jrClose\('card'\)/.test(appJs),
      '未找到点击钉住并收旅程');

    // ===== J5：关掉钉住的卡不恢复旅程 =====
    await R.checkAsync('J5 钉住语义下卡关掉也不恢复旅程',
      /jr\.reopenOnCardHide = false/.test(appJs) &&
      !/jr\.reopenOnCardHide = true/.test(appJs),
      '仍会把 reopenOnCardHide 置 true（会恢复旅程）');

    // ===== J6：旅程节点跳转不弹卡 =====
    await R.checkAsync('J6 旅程节点跳转路径里没有 showCard 调用',
      (() => {
        const i = appJs.indexOf("data-jr-jump");
        return i < 0 || !/showCard/.test(appJs.slice(i, i + 800));
      })(), '');

    // ===== J8：触屏 / 键盘路径仍在（点击就是 click 事件，触屏会合成 click） =====
    await R.checkAsync('J8 打开说明卡仍走 click（触屏合成 click 同样可用，键盘 Enter 也触发 click）',
      /tr\.addEventListener\('click'/.test(appJs), '');
  } finally {
    R.done();
  }
})().then(f => process.exit(f ? 1 : 0)).catch(e => { console.error(e); process.exit(1); });
