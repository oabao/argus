// tests/guards/g3-silent-catch.js —— 守卫 3：禁止静默失败
// 起因：多次事故都是「catch 里什么都不做 / 只记一个标签」，于是界面既不说失败也不说原因，
// 用户只能反复点同一个按钮（旅程重试永远没用、检查失败只说「评审器失败」）。
//
// 规则：
//   - 空 catch（{} 或只有注释）必须显式豁免：`catch (e) { /* silent-ok: 原因 */ }`；
//   - 允许 catch 里 report/throw/console.error/return 兜底，或把错误写进对象字段；
//   - 扫描范围 src/（测试目录豁免）。
// 存量债务用「基线 + 棘轮」处理（tests/guards/baseline-silent-catch.json）：
//   基线里已有的不报（历史遗留，清理一条就少一条），**新增的一条都不许**——否则永远红，守卫等于没有。
// 用法：
//   node tests/guards/g3-silent-catch.js              校验（新增即失败）
//   node tests/guards/g3-silent-catch.js --update-baseline  把当前存量写进基线（只在明确要吞下债务时用）
'use strict';
const fs = require('fs');
const path = require('path');
const { APP, ROOT } = require('../lib/harness');
const { createRunner } = require('../lib/harness');
const R = createRunner('守卫 3：禁止静默失败');
const BASELINE = path.join(__dirname, 'baseline-silent-catch.json');

function listJs(dir, out) {
  out = out || [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) listJs(p, out);
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

// 找出 `catch (...) { ... }`，返回体内文本与起始行
function findCatches(src) {
  const out = [];
  const re = /catch\s*(?:\([^)]*\))?\s*\{/g;
  let m;
  while ((m = re.exec(src))) {
    const startBrace = m.index + m[0].length - 1;
    let depth = 0, i = startBrace, end = -1;
    let inStr = null;
    for (; i < src.length; i++) {
      const c = src[i];
      if (inStr) {
        if (c === '\\') { i++; continue; }
        if (c === inStr) inStr = null;
        continue;
      }
      if (c === "'" || c === '"' || c === '`') { inStr = c; continue; }
      if (c === '{') depth++;
      else if (c === '}') { depth--; if (depth === 0) { end = i; break; } }
    }
    if (end < 0) continue;
    const body = src.slice(startBrace + 1, end);
    const line = src.slice(0, m.index).split('\n').length;
    out.push({ line, body });
  }
  return out;
}

// 体内有实质动作？（report/throw/console/return/赋值/日志）
function hasAction(body) {
  const cleaned = body
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    .trim();
  if (!cleaned) return false;                       // 纯注释/空
  return /(report|throw|console\.|return|warn|error|log|push|set|\.error\s*=|state\.|toast)/.test(cleaned);
}

(function main() {
  R.begin();
  const files = listJs(path.join(APP, 'src'));
  R.check('扫描范围非空', files.length > 0, files.length + ' 个文件');

  // 收集全部静默 catch，key = 相对路径 + 归一化后的函数体（行号会漂移，不能用行号）
  const found = [];
  let total = 0;
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    for (const c of findCatches(src)) {
      total++;
      const exempt = /silent-ok/.test(c.body) || /silent-ok/.test((src.split('\n')[c.line - 1] || ''));
      if (hasAction(c.body) || exempt) continue;
      const norm = c.body.replace(/\s+/g, ' ').trim();
      found.push({ key: path.relative(ROOT, f) + '|' + norm.slice(0, 80), file: path.relative(ROOT, f), line: c.line, body: norm.slice(0, 100) });
    }
  }

  if (process.argv.includes('--update-baseline')) {
    fs.writeFileSync(BASELINE, JSON.stringify({ note: '存量静默 catch 基线（棘轮）：只允许减少，不允许新增', keys: found.map(x => x.key) }, null, 2) + '\n');
    R.check(`已写入基线：${found.length} 条（共扫描 ${total} 个 catch）`, true);
    process.exit(R.done() ? 1 : 0);
  }

  let base = { keys: [] };
  if (fs.existsSync(BASELINE)) {
    try { base = JSON.parse(fs.readFileSync(BASELINE, 'utf8')); } catch (e) { base = { keys: [] }; }
  }
  const baseSet = new Set(base.keys || []);
  R.check('基线文件存在（先跑一次 --update-baseline 固化存量）', fs.existsSync(BASELINE));

  const fresh = found.filter(x => !baseSet.has(x.key));
  for (const x of fresh) {
    R.check(`${x.file}:${x.line} 新增了静默 catch`, false, 'catch 里什么都没做会吞掉失败；确需吞掉请写 /* silent-ok: 原因 */，或补上 report/throw');
  }
  const cleaned = (base.keys || []).length - found.filter(x => baseSet.has(x.key)).length;
  if (!fresh.length) {
    R.check(`没有新增静默 catch（存量 ${found.length} 条，已清理 ${cleaned > 0 ? cleaned : 0} 条；共 ${total} 个 catch）`, true);
  }
  process.exit(R.done() ? 1 : 0);
})();
