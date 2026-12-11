// engine/kb.js —— 知识库检索增强（自 v1 平移）：关键词分块检索 + 注入块拼装
//
// v2.15.0：知识库多了一类来源（git 仓库，见 engine/kbsource.js），文档带 {sourceId, branch}。
// 于是这里多了两件事：
//  1) **按分支取文档**：一次生成只使用与本次评审分支对齐的那批 git 文档（手工文档不受限）；
//  2) **文档级预筛 + 短时缓存**：一个 git 源可能有 200 篇文档，而生成会按文件数调用 N 次检索，
//     每次都全量 loadKb（可能 2MB JSON）+ 全量切块是不可接受的。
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

// 哪些文档参与本次检索：
//  - 手工文档（无 sourceId）永远参与；
//  - git 文档只有 branchMap[sourceId] === d.branch 才参与；
//    branchMap 里没有这个 sourceId、或值为 null → 本次不使用该源（契约 §5.3）。
function docsFor(kb, opts) {
  const all = (kb && kb.docs) || [];
  const map = opts && opts.branchMap;
  if (!map) return all;
  return all.filter(d => {
    if (!d.sourceId) return true;
    if (!Object.prototype.hasOwnProperty.call(map, d.sourceId)) return false;
    const b = map[d.sourceId];
    return b === null || b === undefined ? false : d.branch === b;
  });
}

function createKb(artifactStore, { cacheMs = 3000 } = {}) {
  // 短时缓存：一次生成里按文件循环调用 retrieve，几秒内没必要反复读盘 + parse 大 JSON。
  // 只缓存 3 秒（宁愿偶尔多读一次，也不要在同步之后拿到旧文档）；saveKb 后调用方应 bust()。
  let cache = { repo: null, at: 0, docs: null };
  function bust() { cache = { repo: null, at: 0, docs: null }; }

  async function loadDocs(repo) {
    const now = Date.now();
    if (cache.docs && cache.repo === repo && now - cache.at < cacheMs) return cache.docs;
    const kb = await artifactStore.loadKb(repo);
    const docs = (kb && kb.docs) || [];
    cache = { repo, at: now, docs };
    return docs;
  }

  // 检索：先按文档名/正文的 token 命中挑出候选文档（git 源可能上百篇），再在候选里切块打分
  async function retrieve(repo, queryText, maxChunks = 3, opts) {
    const docs = docsFor({ docs: await loadDocs(repo) }, opts);
    if (!docs.length) return [];
    const tokens = extractTokens(queryText);
    if (!tokens.length) return [];
    let cands = docs;
    if (docs.length > 40) {
      const scored = [];
      for (const d of docs) {
        const hay = (String(d.name || '') + '\n' + String(d.content || '')).toLowerCase();
        let s = 0;
        for (const t of tokens) if (hay.includes(t)) s += Math.min(t.length, 8);
        // 文件名命中权重更高：问「存储引擎」时 engine.md 应该排在 arch/xxx.md 前面
        const nameHay = String(d.name || '').toLowerCase();
        for (const t of tokens) if (nameHay.includes(t)) s += 6;
        if (s > 0) scored.push({ s, d });
      }
      scored.sort((a, b) => b.s - a.s);
      cands = scored.slice(0, 25).map(x => x.d);
      if (!cands.length) cands = docs.slice(0, 25);
    }
    const out = [];
    for (const d of cands) {
      for (const c of chunkDoc(d.content)) {
        const cl = c.toLowerCase();
        let score = 0;
        for (const t of tokens) if (cl.includes(t)) score += Math.min(t.length, 8);
        if (score > 0) out.push({ score, name: d.name, chunk: c });
      }
    }
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, maxChunks).map(x => ({ name: x.name, chunk: x.chunk }));
  }

  async function buildBlock(repo, queryText, maxChunks, opts) {
    const refs = await retrieve(repo, queryText, maxChunks || 3, opts);
    if (!refs.length) return { block: '', used: 0 };
    const lines = ['【参考资料（来自本仓库知识库，可能是设计文档/架构说明）】'];
    for (const r of refs) lines.push(`--- 文档：${r.name} ---\n${r.chunk}`);
    lines.push('使用规则：若参考资料与你的判断相关，请在对应结论后标注（依据：<文档名>）；资料与 diff 矛盾时以 diff 为准；不相关就忽略，不要硬套。');
    return { block: lines.join('\n') + '\n', used: refs.length };
  }

  return { retrieve, buildBlock, docsFor, bust };
}

module.exports = { createKb, chunkDoc, extractTokens, docsFor };
