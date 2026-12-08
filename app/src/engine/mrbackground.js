// engine/mrbackground.js —— MR description 提炼「项目背景知识」+ 与 intent 合并
//
// 背景：MR 触发的评审任务里，MR 描述（description）常包含「项目是做什么的 / 改动动机 / 业务背景」，
// 这些上下文对模型理解改动有价值。但 MR 描述也混着「改了哪些文件 / 如何复现 / checklist」等执行细节，
// 直接整段注入既浪费上下文又可能把模型带偏。这里做一次轻量提炼：
//   - 空 / 全空白 → 不调 LLM，background=''；
//   - 提炼失败 / 异常 → 静默降级，绝不阻断评审；
//   - 输出「无」→ 视为没有可用背景信息。
// 提炼结果只进 payload.intent（复用引擎对 intent 的既有消费路径），引擎零改动。
'use strict';

const MRBG_OUT_MAX = 500;        // 提炼输出硬上限（字）
const MRBG_RAW_MAX = 20000;      // 送进模型的 description 截断上限（字）
const BACKGROUND_JOINED_CAP = 2000; // 合并串总长上限（对齐引擎对 payload.intent 的 slice(0,2000)）

const MRBG_SYS =
  '你是代码评审助手，负责从 MR 描述里提炼「项目背景知识」。\n' +
  '只保留：这个项目/模块是做什么的、本次改动的动机、相关业务背景与领域概念。\n' +
  '必须过滤：改了哪些文件、函数与实现细节、测试步骤、如何复现、验收 checklist、如何 review。\n' +
  '用一段连贯的中文输出，不超过 500 字；描述里没有可用背景信息时只输出「无」。';

// 纯函数：背景在前、intent 在后，总长按 BACKGROUND_JOINED_CAP 预算，只裁背景、保证 intent 完整。
// 引擎对 payload.intent 有 slice(0,2000) 硬上限；若背景占满会把作者 intent 尾部切掉，所以在此预先预算。
//
// v2.34.2 防御性守卫（stripLeadingBackground 的兜底，不替代它）：
//   调用方若已经把「同一份背景」拼进了 intent（例如用户完全改写了背景框，strip 按「不以背景开头」
//   原样返回，或别的入口直接传了合并串），这里再拼一次就会重复注入。只认两种**精确**形态：
//   intent 恰好等于背景，或 intent 以「背景 + '\n\n'」开头 —— 命中就直接返回 intent，跳过拼接。
//   刻意不用 includes() / indexOf()：intent 只是碰巧含背景子串时不能误跳过（既有 12 条单测守着这条）。
function assembleBackground(mrBg, intent) {
  const a = String(mrBg || '').trim();
  const b = String(intent || '').trim();
  if (a && b && (b === a || b.startsWith(a + '\n\n'))) return b;
  if (!a) return b;
  if (!b) return a;
  // 2 = '\n\n' 分隔符长度；intent 已占满时没有余量给背景，直接舍弃背景
  const budget = Math.max(0, BACKGROUND_JOINED_CAP - b.length - 2);
  if (budget <= 0) return b;
  if (a.length <= budget) return a + '\n\n' + b;
  // 背景超预算：裁剪到恰好 budget 长度（省略号替换末字），保证 a + '\n\n' + b ≤ CAP，
  // intent 一字不丢。设计稿里曾写作 slice(0, budget) + '…'（会多出 1 字），此处修正为预算内替换。
  const aTrim = budget >= 1 ? a.slice(0, budget - 1) + '…' : '';
  return aTrim + '\n\n' + b;
}

// 纯函数：剥掉 intentRaw 开头「重复注入」的 MR 背景，**必须在 intentPreparer.prepare 之前**调用。
//
// 背景：webhook 轮 body.intent 为空 → payload.intent 是纯提炼背景，explainer.js:1863 又把它写进
// store.meta.intent；手动开窗时这段背景被预填进 textarea，后端若直接
// assembleBackground(mrBackground, intent) 就会出现「背景 + 背景 + 用户补充」。
//
// 匹配口径（刻意收窄，别过度匹配）：
//   · mrBg 空            → 原样返回 intentRaw（非 MR 态行为一字不变，连首尾空白都不动）；
//   · trim 后完全相等    → 返回 ''（只剩预填背景，用户没补充）；
//   · 以 mrBg 开头       → 去掉开头及紧随的分隔符（assembleBackground 用 '\n\n'）后返回剩余；
//   · 不以 mrBg 开头     → 原样返回（用户完全改写，别动他的文字）；
//   · 背景超预算被 assembleBackground 裁过（末字换成 '…'，见 :35）：精确前缀会失配，
//     两种形态都要容忍 —— ① mrBg 自身以 '…' 结尾时，用去掉省略号的稳定前缀再比一次；
//     ② 老产物里被裁过的是 intentRaw 的开头（「背景前缀 + '…'」），而 mrBg 是完整背景时，
//     只认「'…' 前的串是 mrBg 的非空前缀」且「'…' 后紧跟分隔符」两条再剥。
//     只认这一处省略号，不做模糊/正则通配：别的实例背景、正文里恰好出现的省略号都不动
//     （「别过度匹配」——多实例串台与用户正文被误删都靠这三条约束挡住）。
function stripLeadingBackground(intentRaw, mrBg) {
  const raw = String(intentRaw == null ? '' : intentRaw);
  const bg = String(mrBg == null ? '' : mrBg).trim();
  if (!bg) return raw;
  const text = raw.trim();
  if (!text) return raw;
  if (text === bg) return '';
  if (text.startsWith(bg)) return stripLeadingJoiner(text.slice(bg.length));
  // ① mrBg 自身被裁断：去掉末字省略号后用稳定前缀比对
  if (bg.endsWith('…')) {
    const stablePrefix = bg.slice(0, -1);
    if (stablePrefix && text.startsWith(stablePrefix)) {
      return stripLeadingJoiner(text.slice(stablePrefix.length));
    }
  }
  // ② intentRaw 开头被裁断：'…' 前必须是 mrBg 的前缀，'…' 后必须紧跟分隔符
  const ellipsisAt = text.indexOf('…');
  if (ellipsisAt >= 4) {
    const stablePrefix = text.slice(0, ellipsisAt);
    const rest = text.slice(ellipsisAt + 1);
    if (bg.startsWith(stablePrefix) && /^\s/.test(rest)) {
      return stripLeadingJoiner(rest);
    }
  }
  return raw;
}

// 去掉前缀后紧随的分隔符（'\n\n' 及其周围多余空白），只剥头部空白，不动正文首字。
function stripLeadingJoiner(rest) {
  return String(rest || '').replace(/^\s+/, '');
}

// deps: { llm }（llm.llmChat 复用主模型，不新增模型配置）
function createMrBackgroundPreparer(deps) {
  const { llm } = deps;

  // description → { background, used }
  // used=true 表示「确有提炼出的背景」；false = 空输入 / 提炼失败 / 输出「无」
  async function prepare(description) {
    const text = String(description || '').trim().slice(0, MRBG_RAW_MAX);
    if (!text) return { background: '', used: false };
    let background = '';
    try {
      background = await llm.llmChat([
        { role: 'system', content: MRBG_SYS },
        { role: 'user', content: 'MR 描述：\n' + text }
      ]);
    } catch (e) {
      /* silent-ok: 背景提炼失败不阻断评审，静默降级为仅 intent */
      background = '';
    }
    background = String(background || '').trim().slice(0, MRBG_OUT_MAX);
    if (!background || /^无[。.]*$/.test(background)) return { background: '', used: false };
    return { background, used: true };
  }

  return { prepare, assembleBackground, MRBG_SYS, MRBG_OUT_MAX, MRBG_RAW_MAX };
}

module.exports = {
  createMrBackgroundPreparer,
  assembleBackground,
  stripLeadingBackground,
  MRBG_SYS,
  MRBG_OUT_MAX,
  MRBG_RAW_MAX,
  BACKGROUND_JOINED_CAP
};
