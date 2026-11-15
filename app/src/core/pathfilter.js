// core/pathfilter.js —— v2.9.0：生成说明 / AI 检查的文件过滤规则（跳过目录 / 跳过非代码文档）
// 三端同口径：/api/estimate（估算）、/api/generate 与 /api/findings/generate（队列 payload）、
// explainer/detector 的 deriveFiles（引擎执行）都用这里的 filterFiles。
'use strict';

// 非代码文档/资源文件：文档、办公文件、图片、音视频、压缩包、字体等「评审没有代码意义」的改动
const NON_CODE_RE = /\.(md|mdx|markdown|mkd|rst|adoc|asciidoc|txt|text|pdf|docx?|pptx?|xlsx?|csv|tsv|png|jpe?g|gif|svg|webp|ico|bmp|tiff?|mp[34]|mov|avi|mkv|webm|wav|flac|ogg|zip|tar|gz|tgz|rar|7z|bz2|xz|jar|war|apk|ipa|exe|dll|so|dylib|woff2?|ttf|otf|eot)$/i;

function isNonCodePath(p) { return NON_CODE_RE.test(String(p || '')); }

// 目录输入归一化：接受数组或「逗号/分号/空白/换行分隔」的字符串。
// 每项去首尾空白与斜杠；拒绝含 '..' 的项（防越界语义）；最长 200 字符。
// 返回 ['docs', 'vendor/lib', 'assets'] 形式（相对仓库根的前缀，大小写敏感）。
function parseSkipDirs(input) {
  const parts = Array.isArray(input) ? input : (typeof input === 'string' ? input.split(/[,;\s\n]+/) : []);
  const out = [];
  for (let raw of parts) {
    let d = String(raw || '').trim().replace(/^\/+|\/+$/g, '');
    if (!d || d.length > 200) continue;
    if (d === '.' || /(^|\/)\.\.(\/|$)/.test(d)) continue;
    if (!out.includes(d)) out.push(d);
  }
  return out;
}

function matchSkipDir(p, dirs) {
  const s = String(p || '');
  for (const d of dirs || []) {
    if (s === d || s.startsWith(d + '/')) return d;
  }
  return null;
}

// 应用过滤：返回 { files, skipped: [{path, reason}] }，reason ∈ 'dir' | 'noncode'
// opts.skipDirs：数组（已归一或原始输入皆可，内部再 parse 一次兜底）
// opts.skipNonCode：布尔
function filterFiles(files, opts) {
  const dirs = parseSkipDirs((opts && opts.skipDirs) || []);
  const skipNonCode = !!(opts && opts.skipNonCode);
  const kept = [], skipped = [];
  for (const f of files || []) {
    const hitDir = dirs.length ? matchSkipDir(f.path, dirs) : null;
    if (hitDir) { skipped.push({ path: f.path, reason: 'dir', dir: hitDir }); continue; }
    if (skipNonCode && isNonCodePath(f.path)) { skipped.push({ path: f.path, reason: 'noncode' }); continue; }
    kept.push(f);
  }
  return { files: kept, skipped };
}

// 跳过情况的简短播报（引擎进度 / 接口错误文案共用）
function skipNote(skipped) {
  const n = (skipped || []).length;
  if (!n) return '';
  const dirN = skipped.filter(s => s.reason === 'dir').length;
  const ncN = n - dirN;
  const parts = [];
  if (dirN) parts.push(`目录过滤 ${dirN} 个`);
  if (ncN) parts.push(`非代码文档 ${ncN} 个`);
  return `按过滤规则跳过 ${n} 个文件（${parts.join('、')}）`;
}

module.exports = { NON_CODE_RE, isNonCodePath, parseSkipDirs, matchSkipDir, filterFiles, skipNote };
