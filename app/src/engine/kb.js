// engine/kb.js —— 知识库检索增强（自 v1 平移）：关键词分块检索 + 注入块拼装
'use strict';

function chunkDoc(text) {
  const paras = String(text).split(/\n{2,}/).map(s => s.trim()).filter(Boolean);
  const chunks = []; let cur = '';
  for (const p of paras) {
    if (cur && (cur + '\n\n' + p).length > 500) { chunks.push(cur); cur = p; }
    else cur = cur ? cur + '\n\n' + p : p;
  }
  if (cur) chunks.push(cur);
  return chunks;
}

function extractTokens(text) {
  const set = new Set();
  for (const m of String(text).matchAll(/[A-Za-z_][A-Za-z0-9_]{2,}/g)) set.add(m[0].toLowerCase());
  return [...set];
}

function createKb(artifactStore) {
  // 检索：按 token 命中打分，取 top-N 片段
  // v2.2-M6：ArtifactStore 可能是异步实现（S3/MinIO），retrieve/buildBlock 因此为 async；调用方统一 await。
  async function retrieve(repo, queryText, maxChunks = 3) {
    const kb = await artifactStore.loadKb(repo);
    if (!kb.docs || !kb.docs.length) return [];
    const tokens = extractTokens(queryText);
    if (!tokens.length) return [];
    const scored = [];
    for (const d of kb.docs) {
      for (const c of chunkDoc(d.content)) {
        const cl = c.toLowerCase();
        let score = 0;
        for (const t of tokens) if (cl.includes(t)) score += Math.min(t.length, 8);
        if (score > 0) scored.push({ score, name: d.name, chunk: c });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, maxChunks).map(x => ({ name: x.name, chunk: x.chunk }));
  }

  async function buildBlock(repo, queryText, maxChunks) {
    const refs = await retrieve(repo, queryText, maxChunks || 3);
    if (!refs.length) return { block: '', used: 0 };
    const lines = ['【参考资料（来自本仓库知识库，可能是设计文档/架构说明）】'];
    for (const r of refs) lines.push(`--- 文档：${r.name} ---\n${r.chunk}`);
    lines.push('使用规则：若参考资料与你的判断相关，请在对应结论后标注（依据：<文档名>）；资料与 diff 矛盾时以 diff 为准；不相关就忽略，不要硬套。');
    return { block: lines.join('\n') + '\n', used: refs.length };
  }

  return { retrieve, buildBlock };
}

module.exports = { createKb };
