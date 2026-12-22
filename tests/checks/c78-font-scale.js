// tests/checks/c78-font-scale.js —— 全站字号标尺与标题层级守卫
//
// 用户反馈：项目里字号不统一、标题比正文还小（如「生成范围」标签 12px vs 选项、
// 总览「全局主链路」标题 13px vs 正文 15px）。本守卫锁住统一后的 8 档标尺与关键层级：
//   · 业务 CSS 不再出现 9 / 10 / 10.5 / 11.5 / 12.5 / 13.5 / 15px 等零散字号；
//   · 主应用与总览页共用同一套 --fs-* 变量；
//   · 表单分组标题 >= 选项正文，弹窗/分区/总览章节标题 >= 正文字号。
'use strict';
const fs = require('fs');
const path = require('path');
const H = require('../lib/harness');
const { ROOT, createRunner } = H;

const R = createRunner('全站字号标尺与层级一致性');
R.begin();

const SCALE = {
  '--fs-2xs': '11px',
  '--fs-xs': '12px',
  '--fs-sm': '13px',
  '--fs-md': '14px',
  '--fs-lg': '16px',
  '--fs-xl': '18px',
  '--fs-2xl': '20px',
  '--fs-3xl': '26px'
};
const ALLOWED_RAW = new Set(['11', '12', '13', '14', '16', '18', '20', '26']);

const styles = fs.readFileSync(path.join(ROOT, 'app/public/styles.css'), 'utf8');
const overview = fs.readFileSync(path.join(ROOT, 'app/public/journey-overview.html'), 'utf8');
const preview = fs.readFileSync(path.join(ROOT, 'app/public/preview.js'), 'utf8');

function rootDefs(text) {
  const m = /:root\s*\{([\s\S]*?)\}/.exec(text);
  const body = m ? m[1] : '';
  const out = {};
  for (const k of Object.keys(SCALE)) {
    const mm = new RegExp(k + '\\s*:\\s*([^;]+);').exec(body);
    out[k] = mm ? mm[1].trim() : '';
  }
  return out;
}
function rawFontSizes(text) {
  const stripped = text.replace(/:root\s*\{[\s\S]*?\}/g, '');
  return [...stripped.matchAll(/(?:font-size\s*:\s*|font\s*:\s*)([0-9]+(?:\.[0-9]+)?)px/g)].map(m => m[1]);
}
function ruleBlock(text, selector) {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp('(?:^|\\n)\\s*' + esc + '\\s*\\{([^}]*)\\}').exec(text);
  return m ? m[1] : '';
}
function fsToken(text, selector) {
  const b = ruleBlock(text, selector);
  const m = /font-size\s*:\s*var\((--fs-[a-z0-9]+)\)/.exec(b);
  return m ? m[1] : '';
}
const rank = tok => Object.keys(SCALE).indexOf(tok);

try {
  const a = rootDefs(styles);
  const b = rootDefs(overview);
  R.check('主应用与总览页定义同一套 8 档 --fs-* 字号变量',
    Object.keys(SCALE).every(k => a[k] === SCALE[k] && b[k] === SCALE[k]),
    JSON.stringify({ styles: a, overview: b }));

  const rawS = rawFontSizes(styles).filter(v => !ALLOWED_RAW.has(v));
  const rawO = rawFontSizes(overview).filter(v => !ALLOWED_RAW.has(v));
  const rawP = rawFontSizes(preview).filter(v => !ALLOWED_RAW.has(v));
  R.check('主应用/总览/预览 CSS 不再出现标尺外的零散字号（9/10/10.5/11.5/12.5/13.5/15px）',
    rawS.length === 0 && rawO.length === 0 && rawP.length === 0,
    JSON.stringify({ styles: rawS.slice(0, 20), overview: rawO.slice(0, 20), preview: rawP.slice(0, 20) }));

  const scopeLabel = fsToken(styles, '.scope-row > label.hint');
  const bodyTok = (() => {
    const m = /body\s*\{[\s\S]*?font-size\s*:\s*var\((--fs-[a-z0-9]+)\)/.exec(styles);
    return m ? m[1] : '';
  })();
  R.check('表单分组标题「生成范围」等（label.hint）不小于正文，并加粗区分层级',
    rank(scopeLabel) > rank(bodyTok) && /font-weight\s*:\s*600/.test(ruleBlock(styles, '.scope-row > label.hint')),
    JSON.stringify({ scopeLabel, bodyTok, block: ruleBlock(styles, '.scope-row > label.hint').trim() }));

  const secTitle = fsToken(styles, '.sec-title');
  const modalH3 = fsToken(styles, '.modal h3');
  R.check('主应用分区标题（.sec-title）与弹窗标题（.modal h3）≥ 16px 且不小于正文',
    rank(secTitle) >= rank('--fs-lg') && rank(modalH3) >= rank('--fs-lg') && /color\s*:\s*var\(--text\)/.test(ruleBlock(styles, '.sec-title')),
    JSON.stringify({ secTitle, modalH3 }));

  const ovSecH3 = fsToken(overview, '.sec h3');
  const ovLede = fsToken(overview, '.lede');
  R.check('总览页章节标题（.sec h3）不小于导语正文，且用主文字色区分层级',
    rank(ovSecH3) >= rank(ovLede) && rank(ovSecH3) >= rank('--fs-lg') &&
    /color\s*:\s*var\(--text\)/.test(ruleBlock(overview, '.sec h3')),
    JSON.stringify({ ovSecH3, ovLede, block: ruleBlock(overview, '.sec h3').trim() }));

  const heads = ['.chain-t', '.step-t', '.rk-t', '.sp-t', '.evidence h3', '.hd-sec-title', '.hd-note h4'];
  const badHeads = heads.filter(sel => {
    const t = fsToken(overview, sel);
    return !t || rank(t) < rank('--fs-sm');
  });
  R.check('总览页卡片/步骤/证据/弹窗小标题均不低于正文小号（13px）', badHeads.length === 0,
    JSON.stringify(badHeads.map(s => [s, fsToken(overview, s)])));

  const gradCount = (styles.match(/--title-bg\s*:\s*linear-gradient/g) || []).length;
  const ovGradCount = (overview.match(/--title-bg\s*:\s*linear-gradient/g) || []).length;
  const usesGrad = (text, sel) => /background\s*:\s*var\(--title-bg\)/.test(ruleBlock(text, sel));
  R.check('标题行使用轻渐变底色（亮/暗主题均有定义，不是生硬纯色块）',
    gradCount >= 2 && ovGradCount >= 2 &&
    usesGrad(styles, '.scope-row > label.hint') && usesGrad(styles, '.sec-title') && usesGrad(overview, '.sec h3'),
    JSON.stringify({ gradCount, ovGradCount,
      scope: usesGrad(styles, '.scope-row > label.hint'), sec: usesGrad(styles, '.sec-title'), ovSec: usesGrad(overview, '.sec h3') }));
} catch (e) {
  R.check('守卫执行未抛异常', false, (e && e.stack || String(e)).slice(0, 500));
}

process.exit(R.done() ? 1 : 0);
