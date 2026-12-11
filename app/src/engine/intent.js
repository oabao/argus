// engine/intent.js —— v2.11.0：本次改动背景（intent）的长度治理
// 规则（用户确认）：
//   ≤ 2000 字 → 原样注入；
//   > 2000 字 → 先将原文存入 intents/<key>.md（单机目录或共享 S3），再让模型提炼成结构化要点（≤600 字）注入；
//               提炼失败/超时就退回「截断 + 指向文件」，绝不阻塞生成。
// 目的：避免超长背景把 agent / 模型的上下文撑爆，同时原文不丢、可追溯。
'use strict';
const fs = require('fs');
const path = require('path');

const INTENT_LIMIT = 2000;
const INTENT_RAW_MAX = 20000;
const INTENT_BRIEF_MAX = 800;

const INTENT_SYS = '你是需求提炼助手。把作者写的「本次改动背景」压缩成**结构化要点**，供代码评审使用。\n' +
  '要求：保留事实、目标与边界，不要编造；去掉寒暄、重复表述和与代码无关的内容。\n' +
  '严格按四行输出（每行以短标签开头，总长不超过 600 字）：\n' +
  '目标：…\n改动内容：…\n期望行为：…\n边界与风险：…';

// deps: { llm, getDataDir, sharedArtifacts? }
function createIntentPreparer(deps) {
  const { llm, getDataDir, sharedArtifacts } = deps;

  // 返回 { intent, intentRaw, intentFile, condensed }
  // intent：真正进提示词的那段（短则原文，长则提炼稿）
  // intentRaw：作者原文（落库用）
  // intentFile：原文落盘路径（空=没落盘）
  async function prepare(raw, key) {
    const text = String(raw || '').trim().slice(0, INTENT_RAW_MAX);
    if (!text) return { intent: '', intentRaw: '', intentFile: '', condensed: false };
    if (text.length <= INTENT_LIMIT) {
      return { intent: text, intentRaw: text, intentFile: '', condensed: false };
    }
    // AA 的原文随 PG 任务交给实际 Worker；提交副本的文件路径对它没有意义。
    let file = '';
    const markdown = ['# 本次改动背景（完整原文）', '', `- 评审 key：${key || ''}`,
      `- 保存时间：${new Date().toISOString()}`, `- 字数：${text.length}`, '', '---', '', text, ''].join('\n');
    if (sharedArtifacts) await sharedArtifacts.saveIntent(key, markdown);
    else {
      try {
        const dir = path.join(getDataDir(), 'intents');
        fs.mkdirSync(dir, { recursive: true });
        file = path.join(dir, String(key || 'intent') + '.md');
        fs.writeFileSync(file, markdown, 'utf8');
      } catch (e) { /* silent-ok: 单机副本写失败仍通过 intentRaw 保留原文 */ file = ''; }
    }
    // 2) 提炼（坏/超时 → 截断兜底）
    let brief = '';
    try {
      brief = await llm.llmChat([
        { role: 'system', content: INTENT_SYS },
        { role: 'user', content: '原文（可能较长）：\n' + text }
      ]);
    } catch (e) { /* silent-ok: 原文已保留，提炼失败使用下方的截断摘要。 */ brief = ''; }
    brief = String(brief || '').trim().slice(0, INTENT_BRIEF_MAX);
    if (!brief) {
      brief = text.slice(0, INTENT_LIMIT) + '…（原文过长已截断' + (file ? '，完整内容见上方文件路径' : '') + '）';
    }
    return { intent: brief, intentRaw: text, intentFile: file, condensed: true };
  }

  return { prepare, INTENT_LIMIT, INTENT_RAW_MAX, INTENT_BRIEF_MAX, INTENT_SYS };
}

module.exports = { createIntentPreparer, INTENT_LIMIT, INTENT_RAW_MAX, INTENT_BRIEF_MAX, INTENT_SYS };
