// engine/agentctx.js —— v2.11.1（P2）：把「长背景 + 知识库文档」落到 agent 能读的目录
// 背景：超长内容塞进 prompt 会撑爆上下文；正确做法是落成文件，让 agent 按需读取。
// 约束：只往**临时检出目录**（worktree 模式）里写，绝不污染用户自己的工作区。
'use strict';
const fs = require('fs');
const path = require('path');

const TOTAL_MAX = 2 * 1024 * 1024;   // 整个 .argus 目录上限 2MB
const DOC_MAX = 512 * 1024;          // 单篇文档上限
// v2.15.0：git 知识库可能一次带进上百篇文档（agent 是按需读文件的，不像模型要全塞 prompt），
// 所以篇数上限放宽到与扫描上限一致；真正的约束是 TOTAL_MAX。
const DOC_COUNT_MAX = 200;

function safeName(name, i) {
  const base = String(name || 'doc').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 80);
  return (base || 'doc') + (i ? '-' + i : '') + '.md';
}

// git 来源的文档保留目录结构：kb/<仓库名>/<relPath>。平铺会丢掉「它在哪个模块」这个最重要的信息，
// agent 拿着扁平文件名去 grep 根本对不上仓库结构。
function safeRelPath(relPath) {
  const segs = String(relPath || '').split('/').filter(Boolean)
    .map(s => s.replace(/[\\:*?"<>|\s]+/g, '_').slice(0, 80))
    .filter(s => s && s !== '.' && s !== '..');
  return segs.join('/');
}

// deps: { intentRaw, kbDocs, repoName }
// 返回 { dir, rel, note, wrote, cleanup }；任何失败都返回可用但为空的结果（不阻断生成）
function materializeAgentCtx(agentRepo, deps) {
  const empty = { dir: '', rel: '', note: '', wrote: { intent: false, kb: 0 }, cleanup() {} };
  if (!agentRepo) return empty;
  const base = path.join(agentRepo, '.argus');
  const wrote = { intent: false, kb: 0 };
  try {
    fs.mkdirSync(path.join(base, 'kb'), { recursive: true });
    let total = 0;
    // 1) 完整改动背景
    const intentRaw = String((deps && deps.intentRaw) || '').trim();
    if (intentRaw) {
      const body = intentRaw.slice(0, DOC_MAX);
      fs.writeFileSync(path.join(base, 'intent.md'), body, 'utf8');
      total += Buffer.byteLength(body);
      wrote.intent = true;
    }
    // 2) 知识库文档（设计/需求/架构）
    const docs = Array.isArray(deps && deps.kbDocs) ? deps.kbDocs : [];
    const index = [];
    for (let i = 0; i < docs.length && wrote.kb < DOC_COUNT_MAX; i++) {
      const d = docs[i] || {};
      const text = String(d.content || '').slice(0, DOC_MAX);
      if (!text.trim()) continue;
      if (total + Buffer.byteLength(text) > TOTAL_MAX) break;
      // v2.15.0：git 来源的文档按 <仓库名>/<relPath> 落盘，保留目录结构；手工文档仍平铺
      let finalName, target;
      if (d.sourceId && d.relPath) {
        // d.name 形如「仓库名/相对路径」，第一段就是仓库名（也是 .argus/kb 下的分组目录）
        const label = safeRelPath(String(d.name || '').split('/')[0]) || 'git';
        const rel = safeRelPath(d.relPath) || safeName(d.name, 0);
        finalName = label + '/' + rel;
        target = path.join(base, 'kb', ...finalName.split('/'));
      } else {
        finalName = safeName(d.name, 0);
        let n = 1;
        while (index.some(x => x.file === finalName)) finalName = safeName(d.name, n++);
        target = path.join(base, 'kb', finalName);
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text, 'utf8');
      total += Buffer.byteLength(text);
      wrote.kb++;
      index.push({ file: finalName, name: String(d.name || finalName), chars: text.length });
    }
    // 3) 索引（agent 先看它，再决定读哪篇）
    const lines = ['# 评审参考资料索引', '',
      '本目录由评审平台生成，只读。需要细节时请自行读取，不要凭猜测。', ''];
    if (wrote.intent) lines.push('- `intent.md`：本次改动的完整背景（作者原文，可能较长）');
    if (wrote.kb) {
      lines.push('', '## 知识库文档（设计 / 需求 / 架构）');
      for (const it of index) lines.push(`- \`kb/${it.file}\` — ${it.name}（${it.chars} 字）`);
    }
    fs.writeFileSync(path.join(base, 'README.md'), lines.join('\n') + '\n', 'utf8');
    const has = wrote.intent || wrote.kb > 0;
    const note = has
      ? '\n（仓库根目录下的 `.argus/` 里放了评审参考资料：`README.md` 是索引' +
        (wrote.intent ? '、`intent.md` 是本次改动的完整背景' : '') +
        (wrote.kb ? `、\`kb/\` 下有 ${wrote.kb} 篇设计/需求文档` : '') +
        '。需要细节时请自行读取对应文件，不要凭猜测。）'
      : '';
    return {
      dir: base, rel: '.argus', note, wrote,
      cleanup() { try { fs.rmSync(base, { recursive: true, force: true }); } catch (e) { /* 忽略 */ } }
    };
  } catch (e) { return empty; }
}

module.exports = { materializeAgentCtx, TOTAL_MAX, DOC_MAX, DOC_COUNT_MAX };
