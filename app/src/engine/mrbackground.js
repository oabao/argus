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
function assembleBackground(mrBg, intent) {
  const a = String(mrBg || '').trim();
  const b = String(intent || '').trim();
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
  MRBG_SYS,
  MRBG_OUT_MAX,
  MRBG_RAW_MAX,
  BACKGROUND_JOINED_CAP
};
