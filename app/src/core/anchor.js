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

function computeHunkId(filePath, header, changedLines) {
  const norm = changedLines
    .map(l => (l[0] === '+' || l[0] === '-' ? l.slice(1) : l).replace(/\s+$/, ''))
    .filter(l => l.length > 0);
  const payload = [filePath, normalizeHeader(header), ...norm].join('\n');
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 8);
}

module.exports = { HUNK_RE, normalizeHeader, computeHunkId };
