// tests/guards/g1-scope.js —— 守卫 1：越界引用（作用域）扫描
// 起因（真实事故 v2.15.16）：detector.js 的 buildPrompt() 里写了 `payload.kbBranchMap`，
// 而 payload 是 runHandler 的局部变量。只要勾了「用知识库」，每个文件都抛
// `ReferenceError: payload is not defined` —— 32/32 全失败，而设置里的连通性测试一切正常。
// 这类错误静态就能发现，不该等用户报障。
//
// 实现：一个够用的作用域解析器（不引依赖）
//   1. 逐字符扫描，跳过字符串/模板/注释/正则字面量，按 { } 维护作用域栈；
//   2. 识别 `function f(a,b) {`、`(a,b) => {`、`const f = (a) => {` 为函数作用域（带形参），
//      普通块（if/for/try）为块作用域；
//   3. 记录 `const/let/var x` 声明，归到**最内层**作用域；
//   4. 引用 `v.member` 时，从最内层向外找：某层形参含 v，或该层有 v 的声明且在引用之前 → 合法。
// 局限：不做类型分析、不管解构与重名遮蔽；本仓库足够。误报时在那一行加 `// scope-ok: 原因`。
//
// 用法：node tests/guards/g1-scope.js [--self-test]
'use strict';
const fs = require('fs');
const path = require('path');
const { APP, ROOT } = require('../lib/harness');
const { createRunner } = require('../lib/harness');
const R = createRunner('守卫 1：越界引用扫描');

const WATCH_VARS = ['payload', 'job'];     // 历史上真正踩过的两个
const SCAN_DIRS = ['src/engine', 'src/core', 'src/http'];

// ---------- 极简词法：把字符串/注释/正则内容抹成空格，保持长度与换行不变 ----------
function maskCode(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  let state = null;   // 'line' | 'block' | 'sq' | 'dq' | 'tpl' | 'regex'
  while (i < n) {
    const c = src[i], c2 = src[i + 1];
    if (state === 'line') { if (c === '\n') { state = null; out += c; } else out += ' '; i++; continue; }
    if (state === 'block') { if (c === '*' && c2 === '/') { state = null; out += '  '; i += 2; } else { out += c === '\n' ? '\n' : ' '; i++; } continue; }
    if (state === 'sq' || state === 'dq' || state === 'tpl') {
      if (c === '\\') { out += '  '; i += 2; continue; }
      if ((state === 'sq' && c === "'") || (state === 'dq' && c === '"') || (state === 'tpl' && c === '`')) { state = null; out += ' '; i++; continue; }
      out += c === '\n' ? '\n' : ' '; i++; continue;
    }
    if (c === '/' && c2 === '/') { state = 'line'; out += '  '; i += 2; continue; }
    if (c === '/' && c2 === '*') { state = 'block'; out += '  '; i += 2; continue; }
    if (c === "'") { state = 'sq'; out += ' '; i++; continue; }
    if (c === '"') { state = 'dq'; out += ' '; i++; continue; }
    if (c === '`') { state = 'tpl'; out += ' '; i++; continue; }
    out += c; i++;
  }
  return out;
}

// ---------- 作用域解析 ----------
function parseScopes(masked) {
  const scopes = [{ id: 0, parent: null, params: [], start: 1, end: Infinity, decls: {} }];
  const stack = [scopes[0]];
  const lines = masked.split('\n');
  let line = 1;
  const push = (params, startLine) => {
    const s = { id: scopes.length, parent: stack[stack.length - 1].id, params, start: startLine, end: Infinity, decls: {} };
    scopes.push(s); stack.push(s);
  };
  // 逐行处理：先看这一行有没有函数开头（用 masked 文本判断），再数花括号
  let pendingParams = null;
  for (let li = 0; li < lines.length; li++) {
    const text = lines[li];
    // 函数开头探测（同一行内）
    const fnDecl = /function\s*[A-Za-z0-9_$]*\s*\(([^)]*)\)\s*\{/.exec(text);
    const arrow = /(?:\(([^)]*)\)|([A-Za-z0-9_$]+))\s*=>\s*\{/.exec(text);
    if (fnDecl) pendingParams = splitParams(fnDecl[1]);
    else if (arrow) pendingParams = splitParams(arrow[1] != null ? arrow[1] : arrow[2]);
    // 声明（masked 已抹掉字符串内容）
    const decl = /\b(?:const|let|var)\s+([A-Za-z0-9_$]+)/g;
    let dm;
    while ((dm = decl.exec(text))) {
      const innermost = stack[stack.length - 1];
      if (!innermost.decls[dm[1]]) innermost.decls[dm[1]] = li + 1;
    }
    // 花括号
    for (const ch of text) {
      if (ch === '{') { push(pendingParams || [], li + 1); pendingParams = null; }
      else if (ch === '}') { if (stack.length > 1) { stack.pop().end = li + 1; } }
    }
  }
  return scopes;
}

function splitParams(s) {
  return String(s || '').split(',').map(x => x.trim().split('=')[0].trim()).filter(Boolean);
}

// 引用是否合法：向内向外逐层看形参 / 该层的声明位置
function isLegal(scopeId, scopes, varName, atLine) {
  const byId = new Map(scopes.map(s => [s.id, s]));
  let cur = byId.get(scopeId);
  while (cur) {
    if (cur.params.includes(varName)) return true;
    if (cur.decls[varName] && cur.decls[varName] < atLine) return true;
    cur = cur.parent == null ? null : byId.get(cur.parent);
  }
  return false;
}

function scanSource(src) {
  const masked = maskCode(src);
  const scopes = parseScopes(masked);
  // 每行 -> 最内层作用域
  const lines = masked.split('\n');
  const lineScope = new Array(lines.length + 1).fill(0);
  for (const s of scopes) {
    for (let l = s.start; l <= Math.min(s.end, lines.length); l++) {
      // 后出现的（更内层）覆盖外层
      lineScope[l] = s.id;
    }
  }
  const bad = [];
  const re = new RegExp('(^|[^\\w$.])(' + WATCH_VARS.join('|') + ')\\s*\\.', 'g');
  for (let i = 0; i < lines.length; i++) {
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(lines[i]))) {
      const v = m[2];
      const rawLine = src.split('\n')[i] || '';
      if (/scope-ok/.test(rawLine)) continue;
      if (isLegal(lineScope[i + 1], scopes, v, i + 1)) continue;
      bad.push({ line: i + 1, varName: v, text: rawLine.trim().slice(0, 140) });
      break;   // 一行只报一次
    }
  }
  return bad;
}

// ---------- 自检 ----------
function selfTest() {
  const buggy = [
    'function createDetector(deps) {',            // 1
    '  function buildPrompt(f, useKb, repo) {',   // 2
    '    const x = payload.kbBranchMap;',         // 3  ← 应被抓到（历史事故形态）
    '    return x;',
    '  }',
    '  async function runHandler(job, ctx) {',    // 6
    '    const payload = job.payload;',           // 7
    '    const y = payload.kbBranchMap;',         // 8  合法：同作用域声明
    '    return y;',
    '  }',
    '}'
  ].join('\n');
  const hits = scanSource(buggy);
  const catchBug = hits.length === 1 && hits[0].line === 3;

  const nested = [
    'function createApi(deps) {',                            // 1
    '  return async function handle(req, res, body) {',      // 2
    '    const job = await queue.get(id);',                  // 3
    '    if (job.status) return json(res, { jobId: job.id });', // 4 合法：同作用域声明
    '  };',
    '}'
  ].join('\n');
  const noFalse = scanSource(nested).length === 0;

  const arrowParam = [
    'const f = (payload) => {',
    '  return payload.x;',                                    // 合法：形参
    '};'
  ].join('\n');
  const noFalse2 = scanSource(arrowParam).length === 0;

  return { catchBug, noFalse, noFalse2, hits };
}

(async () => {
  R.begin();
  if (process.argv.includes('--self-test')) {
    const st = selfTest();
    R.check('自检：能抓到「函数内引用外层局部变量」的历史事故形态', st.catchBug, JSON.stringify(st.hits));
    R.check('自检：不误报「同作用域内先声明后使用」', st.noFalse);
    R.check('自检：不误报「形参本身就是该变量」', st.noFalse2);
  }

  const files = SCAN_DIRS.map(d => path.join(APP, d)).filter(d => fs.existsSync(d)).flatMap(function walk(dir) {
    const out = [];
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) out.push(...walk(p));
      else if (e.name.endsWith('.js')) out.push(p);
    }
    return out;
  });
  R.check('扫描范围非空', files.length > 0, files.length + ' 个文件');

  let total = 0;
  for (const f of files) {
    const hits = scanSource(fs.readFileSync(f, 'utf8'));
    total += hits.length;
    for (const h of hits) {
      R.check(`${path.relative(ROOT, f)}:${h.line} 引用了作用域内不存在的 ${h.varName}`, false, h.text);
    }
  }
  if (!total) R.check('src/ 下没有越界引用', true);
  process.exit(R.done() ? 1 : 0);
})();
