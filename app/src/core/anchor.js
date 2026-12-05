// core/anchor.js —— hunk 锚点 ID（跨端契约，INV-1）
// 算法与 v1（server.js / 浏览器扩展 hunkid.js / CI generate_review.py）完全一致：
//   sha256(文件路径 + 规范化 hunk 头 + 去尾空白后的变更行) 前 8 位
// v2 全部模块必须从这里取算法，禁止复制粘贴第二份实现。
'use strict';
const crypto = require('crypto');

const HUNK_RE = /^@@\s*-(\d+)(?:,(\d+))?\s*\+(\d+)(?:,(\d+))?\s*@@/;

function normalizeHeader(header) {
  const m = HUNK_RE.exec(header);
  if (!m) return '';
  return `@@ -${m[1]},${m[2] || '1'} +${m[3]},${m[4] || '1'} @@`;
}

// 变更行归一化：去掉 +/- 前缀与行尾空白，丢掉空行（与 v1 完全一致，指纹与 ID 共用这一份）
function normalizeChangedLines(changedLines) {
  return (changedLines || [])
    .map(l => (l[0] === '+' || l[0] === '-' ? l.slice(1) : l).replace(/\s+$/, ''))
    .filter(l => l.length > 0);
}

function computeHunkId(filePath, header, changedLines) {
  const payload = [filePath, normalizeHeader(header), ...normalizeChangedLines(changedLines)].join('\n');
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 8);
}

// ---- v2.26：位置无关的内容指纹（增量重生成的「搬家识别」用）----
// 为什么需要第二把尺子：hunkId 的 payload 里含 hunk 头的行号，于是「在文件开头插 5 行」
// 会让同一文件后面每一处改动的 id 全部改变 —— 这些改动**内容一个字都没变**，
// 却被当成「旧改动消失（orphan）+ 新改动出现（missing）」，旧说明/评论/发现全被清掉。
// 内容指纹只吃「文件路径 + 变更行内容」，不吃行号：内容相同 → 指纹相同，位置随便挪。
// ⚠ 与 hunkId 的分工必须记牢：hunkId 仍是跨端唯一锚点（INV-1，前端/扩展/CI 都用它），
// 指纹只用来回答「这个 id 变了，但它是不是同一处改动」。
function contentFingerprint(filePath, changedLines) {
  const payload = [String(filePath == null ? '' : filePath), ...normalizeChangedLines(changedLines)].join('\n');
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 16);
}

module.exports = {
  HUNK_RE, normalizeHeader, computeHunkId,
  normalizeChangedLines, contentFingerprint
};
