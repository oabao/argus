// engine/cost.js —— 成本评估（自 v1 平移并扩展 findings 口径）：token 与费用粗估 + 高成本阈值
// v2.6.32：两个口径修正
//   1. 有 hunk 被截断（diffparse.truncated）时，估价所用文本比实际内容短 —— priceNote 必须说明，
//      否则用户会以为「按这个价就能跑完」；
//   2. 二进制/纯模式变更文件（skipped）没有内容可送模型，不计费。
'use strict';
const { runGit, isSafeRef } = require('../core/git');
const { parseUnifiedDiff, decorateHunks } = require('../core/diffparse');

// 粗略单价（人民币 / 每百万 token）：输入 2、输出 8，仅用于量级判断
const PRICE = { inPerM: 2, outPerM: 8 };
// 输出 token 粗估：说明 450/hunk（v1 口径），发现 300/hunk，
// v2.14.0：走读旅程 200/hunk（每处节点文案 t + why + 少量 edges，比说明短）
const OUT_PER_HUNK = { explain: 450, findings: 300, journey: 200 };
// 超长 hunk 被截断时的补充说明（追加在 priceNote 末尾）
const TRUNC_NOTE = '；含超长改动，实际内容比估算所用文本更长';

// 只有带 hunks 的文件才产生输入/输出 token（skipped 的二进制/纯模式文件不计费）
function billableFiles(files) {
  return (Array.isArray(files) ? files : []).filter(f => f && (f.hunks || []).length > 0);
}

// 是否存在被截断的 hunk（截断意味着估算文本 < 实际改动）
function hasTruncatedHunk(files) {
  return billableFiles(files).some(f => f.hunks.some(h => (Number(h.truncated) || 0) > 0));
}

function priceNoteOf(truncated) {
  const base = `按约 ¥${PRICE.inPerM}/百万输入、¥${PRICE.outPerM}/百万输出 token 粗估（量级参考，实际以服务商账单为准）`;
  return truncated ? base + TRUNC_NOTE : base;
}

async function estimateGeneration(repo, base, target, opts) {
  const { paths, hunkIds, useKb, kind } = opts;
  const kb = opts.kb; // createKb 实例（检索需要；v2.2 起为 async）
  // v2.15.0：估算与执行同口径 —— git 知识库只算与评审分支对齐的那批文档
  const kbOpts = { branchMap: opts.kbBranchMap };
  // 安全：base/target 会拼进 git diff —— 必须是真实存在的 ref，且不得以 - 开头（防选项注入）
  for (const ref of [base, target]) {
    if (!isSafeRef(repo, ref)) throw new Error('分支不存在或 ref 不合法：' + ref);
  }
  const diffText = runGit(repo, ['diff', `${base}...${target}`]);
  let files = decorateHunks(parseUnifiedDiff(diffText));
  if (paths && paths.length) files = files.filter(f => paths.includes(f.path));
  if (hunkIds && hunkIds.length) {
    const want = new Set(hunkIds);
    files = files.map(f => Object.assign({}, f, { hunks: f.hunks.filter(h => want.has(h.id)) }))
      .filter(f => f.hunks.length);
  }
  const truncated = hasTruncatedHunk(files);
  const billed = billableFiles(files); // skipped 文件（二进制/纯模式）不计费
  const outPerHunk = OUT_PER_HUNK[kind || 'explain'];
  let inChars = 1200; // 系统提示词量级
  const perFile = [];
  for (const f of billed) {
    let c = f.path.length + 30;
    for (const h of f.hunks) c += h.diffText.length + 40;
    let kbChars = 0;
    if (useKb && kb) {
      const refs = await kb.retrieve(repo, f.path + '\n' + f.hunks.map(h => h.diffText).join('\n'), 3, kbOpts);
      kbChars = refs.reduce((s, r) => s + r.chunk.length, 0) + 200;
    }
    inChars += c + kbChars;
    perFile.push({ path: f.path, hunks: f.hunks.length, inputTokens: Math.ceil((c + kbChars) / 3) });
  }
  const totalIn = perFile.reduce((s, f) => s + f.inputTokens, 0);
  const totalHunks = perFile.reduce((s, f) => s + f.hunks, 0);
  const totalOut = totalHunks * outPerHunk;
  const estCost = +(totalIn / 1e6 * PRICE.inPerM + totalOut / 1e6 * PRICE.outPerM).toFixed(2);
  return {
    files: perFile, fileCount: perFile.length, totalHunks,
    totalIn, totalOut, estCost,
    truncated, // 是否含被截断的 hunk（前端可据此提示「估价偏保守」）
    confirmNeeded: estCost > 2 || totalIn > 120000,
    priceNote: priceNoteOf(truncated)
  };
}

// 不依赖本地 git 的估算（GitLab MR 模式 / 已解析文件列表直接估算）
function estimateFromFiles(files, kind) {
  const outPerHunk = OUT_PER_HUNK[kind || 'explain'];
  const truncated = hasTruncatedHunk(files);
  const billed = billableFiles(files); // skipped 文件（二进制/纯模式）不计费
  let inChars = 1200;
  const perFile = [];
  for (const f of billed) {
    let c = f.path.length + 30;
    for (const h of f.hunks) c += h.diffText.length + 40;
    inChars += c;
    perFile.push({ path: f.path, hunks: f.hunks.length, inputTokens: Math.ceil(c / 3) });
  }
  const totalIn = perFile.reduce((s, f) => s + f.inputTokens, 0);
  const totalHunks = perFile.reduce((s, f) => s + f.hunks, 0);
  const totalOut = totalHunks * outPerHunk;
  const estCost = +(totalIn / 1e6 * PRICE.inPerM + totalOut / 1e6 * PRICE.outPerM).toFixed(2);
  return {
    files: perFile, fileCount: perFile.length, totalHunks,
    totalIn, totalOut, estCost,
    truncated,
    confirmNeeded: estCost > 2 || totalIn > 120000,
    priceNote: priceNoteOf(truncated)
  };
}

module.exports = {
  estimateGeneration, estimateFromFiles, PRICE, TRUNC_NOTE, priceNoteOf, billableFiles, hasTruncatedHunk, OUT_PER_HUNK
};
