// tests/checks/c65-http-error-guard.js —— HTTP 响应健壮性：一个请求失败不能让整个平台退出
//
// 验收清单：tests/acceptance/http-error-guard.md（S1~S9 形态矩阵 / A·B·C·D 四组验收点）
// 用户原话：「一个请求失败不能让整个平台退出」。
// 事故：宿主沙箱的 brokered-fs 让一次 fs.readFileSync 抛错（错误文本 execution attempt 不存在或已关闭，
//       不是本仓库产生的），静态资源先发了 200 头再读盘 → 顶层 catch 二次 writeHead →
//       ERR_HTTP_HEADERS_SENT 在 catch 块内部抛出 → async handler 未处理拒绝 → Node 22 进程退出。
//
// 判据纪律（项目硬规矩）：
//   · 断言写「用户期望」，不写实现产物；编号与验收清单一一对应，失败时一眼看出哪条需求没满足。
//   · 主力判据必须「真源码求值 + 集成级真实服务存活」，禁止用 ±N 字窗口的字符串粗判当主力
//     （上一轮踩过「注释能撑出假绿」的坑）。源码顺序断言只作补充，不是主力。
//   · 异步断言一律 await R.checkAsync(...)，同步 R.check 传 Promise 会假绿。
//
// L4 反向验证入口（提交之后单独做，本用例不自己改源码）：
//   ① cp app/src/http/api.js /tmp/c65-api.bak && cp app/server.js /tmp/c65-server.bak
//   ② 把 safeJson 开头那段四状态守卫整段删掉，跑：
//        node tests/checks/c65-http-error-guard.js > /tmp/c65-rev1.log 2>&1
//      预期红项：A2a A2c A2d A3 A4 A5 共 6 红（A2b 仍绿：旧实现在 writeHead 抛错时走不到 end，不是漏判）
//   ③ 恢复：cp /tmp/c65-api.bak app/src/http/api.js   （绝对禁止 git checkout --）
//   ③b 把 /api/report 的 md / html 分支改回「先 writeHead 再构造」→ B5 B2 B3 共 3 红；同样用备份恢复。
//   ④ 把 serveStatic 改回「先 res.writeHead(200, …) 再 res.end(fs.readFileSync(file))」，跑：
//        node tests/checks/c65-http-error-guard.js > /tmp/c65-rev2.log 2>&1
//      预期红项：B1 C2 C3b 共 3 红（C1 仍绿：只撤这一层，另外两层防护仍能保住进程）。
//   ④b 四层防护一起撤（再加顶层 catch 不判状态 + createServer 改回 async 回调无 .catch）
//      → 完整复现事故，C1/C3/C4~C7 共 18 红，日志重现 ERR_HTTP_HEADERS_SENT 且进程退出。
//   ⑤ 恢复：cp /tmp/c65-server.bak app/server.js；用 git diff --quiet HEAD -- <file> 与 shasum 确认逐字节一致，
//      再跑一次本用例必须全绿。
//   完整的「旧行为 → 必须变红编号」对照表与防护分层说明见 tests/acceptance/http-error-guard.md 第 3 节。
//   长输出整份重定向到日志再 grep，不要接 `| head`（SIGPIPE 会杀掉前半段进程，看起来「没变红」）。
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const { EventEmitter } = require('events');
const H = require('../lib/harness');

const R = H.createRunner('HTTP 响应健壮性');
const ROOT = H.ROOT;
const API_FILE = path.join(ROOT, 'app', 'src', 'http', 'api.js');
const SERVER_FILE = path.join(ROOT, 'app', 'server.js');

// ---------------------------------------------------------------------------
// 小工具：假 res / 捕获 console.error / 源码区间求值 / 原生 HTTP
// ---------------------------------------------------------------------------

/** 造一个尽量贴近 Node ServerResponse 的假 res：四种「响应已发出」标志 + 写头/结束计数器。
 *  writeHead 在 headersSent 已真时抛 ERR_HTTP_HEADERS_SENT，end 在 writableEnded 已真时抛
 *  ERR_STREAM_WRITE_AFTER_END —— 与真实 Node 一致，保证「守卫被删掉」时断言会真的变红。 */
function makeFakeRes(flags) {
  const f = flags || {};
  const res = new EventEmitter();
  res.headersSent = !!f.headersSent;
  res.writableEnded = !!f.writableEnded;
  res.destroyed = !!f.destroyed;
  res.socket = { destroyed: !!f.socketDestroyed };
  res.writeHeadCalls = [];
  res.endCalls = [];
  // 「尝试次数」在方法入口就 +1，即使在 headersSent 为真时抛 ERR_HTTP_HEADERS_SENT 也记下来：
  // 真实 Node 的 writeHead 就是这样先抛错、并不会留下一次成功的写头记录。只数成功调用会让
  // 「守卫被删掉」时 A2a/A2b 假绿（抛了异常反而没记录），反向验证就没牙了。
  res.writeHeadAttempts = 0;
  res.endAttempts = 0;
  res.writeHead = function (code, headers) {
    this.writeHeadAttempts++;
    if (this.headersSent) {
      const e = new Error('Cannot write headers after they are sent to the client');
      e.code = 'ERR_HTTP_HEADERS_SENT';
      throw e;
    }
    this.writeHeadCalls.push({ code, headers: headers || {} });
    this.headersSent = true;
    this.statusCode = code;
    return this;
  };
  res.end = function (body) {
    this.endAttempts++;
    if (this.writableEnded) {
      const e = new Error('write after end');
      e.code = 'ERR_STREAM_WRITE_AFTER_END';
      throw e;
    }
    this.endCalls.push(body);
    this.writableEnded = true;
    return this;
  };
  return res;
}

/** 执行 fn，收集它写出的 console.error 文本与是否抛异常（finally 里一定还原 console.error）。 */
function captureCall(fn) {
  const orig = console.error;
  const msgs = [];
  console.error = function () { msgs.push(Array.prototype.map.call(arguments, String).join(' ')); };
  let threw = null;
  try { fn(); } catch (e) { threw = e; } finally { console.error = orig; }
  return { msgs, threw };
}

/** 去掉 JS 注释后再求值源码（真源码求值，不让注释里的字样撑出假绿/假红）。
 *  状态机覆盖：行注释 / 块注释 / 单双引号字符串 / 模板字符串 / 正则字面量（含字符类与转义）。
 *  注释里的字符用换行占位，保留行号语义；代码字符原样保留。 */
function stripJsComments(src) {
  let out = '';
  let i = 0;
  let state = 'code';
  let inCharClass = false;
  let prevSig = '';
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const nx = src[i + 1];
    if (state === 'code') {
      if (c === '/' && nx === '/') { state = 'line'; i += 2; continue; }
      if (c === '/' && nx === '*') { state = 'block'; i += 2; continue; }
      if (c === "'" || c === '"' || c === '`') { state = c; out += c; prevSig = c; i++; continue; }
      if (c === '/' && (prevSig === '' || '=(,:[]{}!&|?;+-*%~^<>\n'.indexOf(prevSig) >= 0)) {
        state = 'regex'; inCharClass = false; out += c; i++; continue;
      }
      out += c;
      if (!/\s/.test(c)) prevSig = c;
      i++;
      continue;
    }
    if (state === 'line') {
      if (c === '\n') { state = 'code'; out += '\n'; }
      i++; continue;
    }
    if (state === 'block') {
      if (c === '*' && nx === '/') { state = 'code'; i += 2; continue; }
      if (c === '\n') out += '\n';
      i++; continue;
    }
    if (state === 'regex') {
      out += c;
      if (c === '\\') { out += (nx || ''); i += 2; continue; }
      if (c === '[') inCharClass = true;
      else if (c === ']') inCharClass = false;
      else if (c === '/' && !inCharClass) { state = 'code'; prevSig = '/'; }
      i++; continue;
    }
    // 字符串 / 模板字符串：转义读两字符，遇到同类引号收尾（模板里的 ${} 按文本吞掉，
    // server.js 的模板不含带注释的插值，足够稳）
    out += c;
    if (c === '\\') { out += (nx || ''); i += 2; continue; }
    if (c === state) { state = 'code'; prevSig = c; }
    i++;
  }
  return out;
}

/** 从源码中截出「从 startMark 开始到下一个顶格 } 结束」的函数区间（按源码结构求值，不是 ±N 字窗口）。 */
function topLevelFunctionRegion(src, startMark) {
  const start = src.indexOf(startMark);
  if (start < 0) return '';
  const end = src.indexOf('\n}', start);
  return end < 0 ? '' : src.slice(start, end);
}

/** 原生 GET，明确超时；返回 {status, ct, text, done, err, timedOut}。 */
function httpGet(port, urlPath, timeoutMs) {
  return new Promise(resolve => {
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'GET', timeout: timeoutMs || 6000 }, res => {
      let text = '';
      res.on('data', d => { text += d; });
      res.on('aborted', () => finish({ done: false, aborted: true, status: res.statusCode }));
      res.on('end', () => finish({ status: res.statusCode, ct: res.headers['content-type'], text, done: true }));
    });
    req.on('timeout', () => { req.destroy(); finish({ done: false, timedOut: true }); });
    req.on('error', e => finish({ done: false, err: e.code || e.message }));
    req.end();
  });
}

/** 原生 POST（用于坏 JSON 400 / 超限 413）。 */
function httpPost(port, urlPath, body, timeoutMs) {
  return new Promise(resolve => {
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
    const req = http.request({
      host: '127.0.0.1', port, path: urlPath, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: timeoutMs || 25000
    }, res => {
      let text = '';
      res.on('data', d => { text += d; });
      res.on('end', () => finish({ status: res.statusCode, text, done: true }));
    });
    req.on('timeout', () => { req.destroy(); finish({ done: false, timedOut: true }); });
    req.on('error', e => finish({ done: false, err: e.code || e.message }));
    req.end(body);
  });
}

/** 原始 TCP 请求行（用于畸形 URL / 客户端提前断连）。 */
function rawLine(port, line, holdMs, waitMs) {
  return new Promise(resolve => {
    const s = net.connect(port, '127.0.0.1', () => {
      s.write(line + '\r\nHost: x\r\nConnection: close\r\n\r\n');
      if (holdMs != null) {
        setTimeout(() => { try { s.destroy(); } catch (e) {} resolve({ destroyed: true }); }, holdMs);
      }
    });
    let out = '';
    s.on('data', d => { out += d.toString(); });
    const t = setTimeout(() => { try { s.destroy(); } catch (e) {} resolve({ out, timeout: true }); }, waitMs || 2500);
    s.on('error', e => { clearTimeout(t); resolve({ err: e.code, out }); });
    s.on('close', () => { clearTimeout(t); resolve({ out }); });
  });
}

/** 服务是否还能正常自报版本；带重试以吸收 413 分支 req.destroy() 造成的瞬时连接重置。 */
async function eventuallyAlive(port, tries) {
  for (let i = 0; i < (tries || 5); i++) {
    const r = await httpGet(port, '/api/version', 4000);
    if (r.status === 200) return { ok: true, tries: i + 1, last: r };
    await new Promise(res => setTimeout(res, 220));
  }
  return { ok: false, tries: tries || 5, last: await httpGet(port, '/api/version', 4000) };
}

const asPromise = (v) => Promise.resolve(v);

// ---------------------------------------------------------------------------
// L1：真源码求值（safeJson / serveStatic / 顶层 catch / 报告分支）
// ---------------------------------------------------------------------------
async function layer1() {
  // 真 require：拿到仓库里那一份 safeJson，不是复制出来的影子实现
  const { safeJson, createApi } = require(path.join(H.APP, 'src/http/api'));
  R.check('L1 前置：真源码里导出了可直接求值的 safeJson', typeof safeJson === 'function',
    'require(app/src/http/api).safeJson');

  // ---- A1：正常响应逐字不变 ----
  const normal = makeFakeRes();
  const n1 = captureCall(() => safeJson(normal, 200, { ok: true }));
  let parsed = null;
  try { parsed = JSON.parse(normal.endCalls[0]); } catch (e) { parsed = null; }
  R.check('A1 一个正常请求仍收到 200、合法 JSON、正确内容类型，运行日志也照常挂上',
    n1.threw === null && normal.writeHeadCalls.length === 1 &&
    normal.writeHeadCalls[0].code === 200 &&
    normal.writeHeadCalls[0].headers['Content-Type'] === 'application/json; charset=utf-8' &&
    normal.endCalls.length === 1 && parsed !== null && parsed.ok === true &&
    normal._runlogRes && normal._runlogRes.status === 200 && normal._runlogRes.body.ok === true,
    'writeHead=' + normal.writeHeadCalls.length + ' end=' + normal.endCalls.length);
  const withHeaders = makeFakeRes();
  safeJson(withHeaders, 201, { a: 1 }, { 'X-Trace': 'c65' });
  R.check('A1b 附加响应头与自定义状态码仍原样透出（正常路径行为不变）',
    withHeaders.writeHeadCalls.length === 1 && withHeaders.writeHeadCalls[0].code === 201 &&
    withHeaders.writeHeadCalls[0].headers['X-Trace'] === 'c65' &&
    withHeaders.writeHeadCalls[0].headers['Content-Type'] === 'application/json; charset=utf-8');

  // ---- A2~A5：四种「响应已发出」形态 ----
  const states = [
    { id: 'A2', label: '响应头已发出', flags: { headersSent: true } },
    { id: 'A3', label: '响应已经结束（writableEnded）', flags: { writableEnded: true } },
    { id: 'A4', label: '连接已销毁（destroyed）', flags: { destroyed: true } },
    { id: 'A5', label: '客户端提前断连（socket.destroyed）', flags: { socketDestroyed: true } }
  ];
  for (const st of states) {
    const res = makeFakeRes(st.flags);
    const cap = captureCall(() => safeJson(res, 500, { error: 'x' }));
    const noDoubleWrite = res.writeHeadCalls.length === 0 && res.endCalls.length === 0 &&
      res.writeHeadAttempts === 0 && res.endAttempts === 0;
    const warned = cap.msgs.some(m => /\[api\]/.test(m) && /status=500/.test(m));
    if (st.id === 'A2') {
      R.check('A2a 响应头已发出后再兜底，一次都不尝试再写响应头',
        res.writeHeadAttempts === 0 && res.writeHeadCalls.length === 0,
        'writeHeadAttempts=' + res.writeHeadAttempts + ' writeHead=' + res.writeHeadCalls.length);
      R.check('A2b 响应头已发出后再兜底，一次都不尝试再结束响应',
        res.endAttempts === 0 && res.endCalls.length === 0,
        'endAttempts=' + res.endAttempts + ' end=' + res.endCalls.length);
      R.check('A2c 响应头已发出后再兜底，不会再抛异常把服务带崩', cap.threw === null,
        cap.threw && cap.threw.code);
      R.check('A2d 这一步被跳过时服务端日志有明确告警，不是静默吞掉', warned,
        JSON.stringify(cap.msgs));
    } else {
      R.check(st.id + ' ' + st.label + '时再兜底：不二次写头、不二次 end、不抛异常、有告警',
        cap.threw === null && noDoubleWrite && warned,
        'writeHead=' + res.writeHeadCalls.length + ' end=' + res.endCalls.length +
        ' attempts=' + res.writeHeadAttempts + '/' + res.endAttempts +
        ' threw=' + (cap.threw && cap.threw.code) + ' msgs=' + JSON.stringify(cap.msgs));
    }
  }

  // ---- A6 / A7：server.js 顶层兜底自身不抛、收敛作用域最小（按源码区间求值） ----
  const serverSrc = fs.readFileSync(SERVER_FILE, 'utf8');
  const serverCode = stripJsComments(serverSrc);
  const handleStart = serverCode.indexOf('async function handle(req, res) {');
  const createServerAt = serverCode.indexOf('const server = http.createServer(', handleStart);
  const handleSrc = handleStart >= 0 && createServerAt > handleStart ? serverCode.slice(handleStart, createServerAt) : '';
  const convergeSrc = createServerAt >= 0 ? serverCode.slice(createServerAt, createServerAt + 1200) : '';
  R.check('A6 异常兜底只收敛出错的这一个请求，不注册全局 unhandledRejection/uncaughtException 监听',
    handleStart >= 0 &&
    !/process\.on\(\s*['"](unhandledRejection|uncaughtException)['"]/.test(serverCode) &&
    !/http\.createServer\(\s*async/.test(serverCode) &&
    /http\.createServer\(\(req, res\) => \{/.test(convergeSrc) &&
    /handle\(req, res\)\.catch\(/.test(convergeSrc) &&
    /console\.error/.test(convergeSrc),
    'createServer 收敛接线');
  const guardAt = handleSrc.indexOf('if (res.headersSent || res.writableEnded');
  const json500At = handleSrc.indexOf('api.json(res, 500');
  const convergeGuardAt = convergeSrc.indexOf('res.headersSent || res.writableEnded');
  const converge500At = convergeSrc.indexOf('api.json(res, 500');
  R.check('A7 顶层兜底在写 500 之前先确认响应头还没发出（catch 内与 .catch 收敛内都判）',
    guardAt >= 0 && json500At > guardAt && convergeGuardAt >= 0 && converge500At > convergeGuardAt,
    'handle guard@' + guardAt + ' 500@' + json500At + ' / converge guard@' + convergeGuardAt + ' 500@' + converge500At);

  // ---- B1：serveStatic 按源码执行顺序先读盘、后发头 ----
  const ssBody = topLevelFunctionRegion(serverCode, 'function serveStatic(res, urlPath) {');
  const iRead = ssBody.indexOf('fs.readFileSync(');
  const iHead = ssBody.indexOf('res.writeHead(200');
  const iEnd = ssBody.indexOf('res.end(buf)');
  R.check('B1 静态资源服务的源码执行顺序是「先读盘、再发 200 头、最后结束响应」',
    ssBody.length > 0 && iRead >= 0 && iHead >= 0 && iEnd >= 0 && iRead < iHead && iHead < iEnd,
    'readFileSync@' + iRead + ' writeHead(200@' + iHead + ' end(buf)@' + iEnd);

  // ---- B5：报告 md / html 分支按源码执行顺序「先构造正文、再发 200 头、最后写出」 ----
  // 与 B2/B3/B4 的真源码调用互补：从 /api/report 分支区间去注释后按位置求值，
  // 确认「先求值」不是只写在注释里，也不靠 ±N 字窗口的字符串粗判。
  const apiSrc = fs.readFileSync(API_FILE, 'utf8');
  const mdMark = apiSrc.indexOf("if (format === 'md' || format === 'markdown') {");
  const archiveMark = apiSrc.indexOf("if (req.method === 'POST' && pathname === '/api/report/archive')", mdMark);
  const reportRegion = mdMark >= 0 && archiveMark > mdMark
    ? stripJsComments(apiSrc.slice(mdMark, archiveMark)) : '';
  const iMdBuild = reportRegion.indexOf('const md = buildReportMd(store);');
  const iMdHead = reportRegion.indexOf('res.writeHead(200');
  const iMdEnd = reportRegion.indexOf('res.end(md)');
  const iHtmlBuild = reportRegion.indexOf('const html = buildReportHtml(store, { appTitle });');
  const iHtmlHead = reportRegion.indexOf('res.writeHead(200', iMdHead + 1);
  const iHtmlEnd = reportRegion.indexOf('res.end(html)');
  R.check('B5 导出报告的两个分支在源码执行顺序上都是「先构造正文、再发 200 头、最后写出」',
    iMdBuild >= 0 && iMdHead > iMdBuild && iMdEnd > iMdHead &&
    iHtmlBuild > iMdEnd && iHtmlHead > iHtmlBuild && iHtmlEnd > iHtmlHead,
    'mdBuild@' + iMdBuild + ' mdHead@' + iMdHead + ' mdEnd@' + iMdEnd +
    ' htmlBuild@' + iHtmlBuild + ' htmlHead@' + iHtmlHead + ' htmlEnd@' + iHtmlEnd);

  // ---- B2 / B3 / B4：报告 md / html 分支真源码求值（createApi + handleApi 真调用） ----
  // 毒化 store：读 meta 就抛，模拟「构造报告抛错」。修复后构造发生在 writeHead 之前 → 头还没发；
  // 改回旧写法（先 writeHead 再构造）时 writeHead 会先发生 → B2/B3 必须变红。
  const poison = {};
  Object.defineProperty(poison, 'meta', { enumerable: true, get() { throw new Error('c65 report build boom'); } });
  const benign = {
    meta: { repo: '/tmp/demo', base: 'main', target: 'feat', generatedAt: '2026-01-01' },
    repo: '/tmp/demo', base: 'main', target: 'feat',
    hunks: {}, findings: {}, comments: {}, contexts: {}
  };
  const depsFor = (store) => ({
    artifacts: { loadReview: async () => store },
    appTitle: '智鉴 Argus', trigger: {}, instances: null, config: {}, gitlab: null,
    auth: null, site: null, runlog: null, rules: null,
    archive: { list: async () => [], archive: () => ({}), readHtml: () => '', remove: () => {} }
  });
  async function evalReport(format, store) {
    const api = createApi(depsFor(store));
    const res = makeFakeRes();
    const req = {
      method: 'GET', url: '/api/report?key=0123456789abcdef&format=' + format,
      headers: {}, on() {}, destroy() {}
    };
    let err = null;
    try { await api.handleApi(req, res, '/api/report', {}, { username: 'qa', role: 'owner' }); }
    catch (e) { err = e; }
    return { res, err };
  }
  const mdFail = await evalReport('md', poison);
  R.check('B2 一份报告内容（Markdown）生成失败时，客户端还没收到「成功」响应头，服务端仍有机会给明确错误',
    mdFail.err !== null && mdFail.res.writeHeadCalls.length === 0 && mdFail.res.headersSent === false &&
    mdFail.res.endCalls.length === 0,
    'err=' + (mdFail.err && mdFail.err.message) + ' writeHead=' + mdFail.res.writeHeadCalls.length);
  const htmlFail = await evalReport('html', poison);
  R.check('B3 一份报告内容（HTML）生成失败时，客户端同样还没收到「成功」响应头',
    htmlFail.err !== null && htmlFail.res.writeHeadCalls.length === 0 && htmlFail.res.headersSent === false &&
    htmlFail.res.endCalls.length === 0,
    'err=' + (htmlFail.err && htmlFail.err.message) + ' writeHead=' + htmlFail.res.writeHeadCalls.length);
  const mdOk = await evalReport('md', benign);
  const htmlOk = await evalReport('html', benign);
  R.check('B4 报告正常生成时内容与状态码不受影响（Markdown 有正文、HTML 是完整页面，都是 200）',
    mdOk.err === null && mdOk.res.writeHeadCalls.length === 1 && mdOk.res.writeHeadCalls[0].code === 200 &&
    mdOk.res.writeHeadCalls[0].headers['Content-Type'] === 'text/markdown; charset=utf-8' &&
    typeof mdOk.res.endCalls[0] === 'string' && /^# 评审报告/.test(mdOk.res.endCalls[0]) &&
    htmlOk.err === null && htmlOk.res.writeHeadCalls.length === 1 && htmlOk.res.writeHeadCalls[0].code === 200 &&
    htmlOk.res.writeHeadCalls[0].headers['Content-Type'] === 'text/html; charset=utf-8' &&
    typeof htmlOk.res.endCalls[0] === 'string' && htmlOk.res.endCalls[0].length > 100,
    'mdLen=' + String(mdOk.res.endCalls[0] || '').length + ' htmlLen=' + String(htmlOk.res.endCalls[0] || '').length);

  // ---- D4：明确不改的两个独立进程 ----
  const mgrSrc = fs.readFileSync(path.join(ROOT, 'manager', 'manager.js'), 'utf8');
  const agentSrc = fs.readFileSync(path.join(ROOT, 'local-agent', 'server.js'), 'utf8');
  R.check('D4 管理端与本地 agent 是独立进程，各自的响应实现没有被本次服务端改动卷进来',
    /function json\s*\(/.test(mgrSrc) && !/safeJson/.test(mgrSrc) &&
    /function json\s*\(/.test(agentSrc) && !/safeJson/.test(agentSrc));
}

// ---------------------------------------------------------------------------
// L2 / L3：集成级真实服务存活 + 正常路径回归
// ---------------------------------------------------------------------------
async function layer2And3() {
  let inst = null;
  let badFile = '';
  try {
    inst = await H.startInstance();
    // harness 把 app rsync 到 inst.dir；public 目录按实际存在位置探测，兼容两种布局
    const pubCandidates = [path.join(inst.dir, 'public'), path.join(inst.dir, 'app', 'public')];
    const publicDir = pubCandidates.find(p => fs.existsSync(path.join(p, 'index.html'))) || pubCandidates[0];
    const badName = 'c65-unreadable-' + process.pid + '.txt';
    badFile = path.join(publicDir, badName);
    fs.writeFileSync(badFile, 'c65 fixture: this file exists but cannot be read\n', 'utf8');
    fs.chmodSync(badFile, 0);

    // 先探测「存在但读会失败」这个前提是否真的成立；不支持就 skipCase，不硬绿
    let readThrows = false;
    let existsButUnreadable = false;
    try { existsButUnreadable = fs.existsSync(badFile); } catch (e) { existsButUnreadable = false; }
    try { fs.readFileSync(badFile); } catch (e) { readThrows = true; }

    if (!existsButUnreadable || !readThrows) {
      R.skipCase('L2 集成级：静态文件读失败后平台仍存活',
        '当前环境 chmod 000 后仍可读（可能以 root 运行），无法构造「存在但读会失败」的静态文件');
    } else {
      const logBefore = inst.log().length;
      const badResp = await httpGet(inst.port, '/' + badName, 6000);
      const logDelta = inst.log().slice(logBefore);

      await R.checkAsync('C1 一个静态资源读盘失败后，下一个请求仍能正常返回 200（平台没退出）',
        asPromise((await httpGet(inst.port, '/api/version', 5000)).status === 200),
        'GET /api/version 紧接在失败请求之后');
      await R.checkAsync('C2 读盘失败的那个请求本身也收到明确的错误结果，不是连接被掐断或一直转圈',
        asPromise(badResp.done === true && badResp.status === 500 && /服务器内部错误/.test(badResp.text || '')),
        JSON.stringify(badResp));
      await R.checkAsync('C3 服务端日志不出现 Cannot write headers after they are sent / ERR_HTTP_HEADERS_SENT',
        asPromise(!/ERR_HTTP_HEADERS_SENT|Cannot write headers after they are sent/.test(logDelta)),
        JSON.stringify(logDelta.slice(0, 400)));
      await R.checkAsync('C3b 这个失败请求没有落到「响应已发出、只能放弃兜底」的境地（用户拿到完整结果）',
        asPromise(!/放弃兜底写响应/.test(logDelta)),
        JSON.stringify(logDelta.slice(0, 400)));

      // C4：并发下单个请求失败，其余全部成功、服务仍存活
      const concurrent = await Promise.all([
        httpGet(inst.port, '/api/version', 6000),
        httpGet(inst.port, '/api/version', 6000),
        httpGet(inst.port, '/api/version', 6000),
        httpGet(inst.port, '/api/version', 6000),
        httpGet(inst.port, '/api/version', 6000),
        httpGet(inst.port, '/api/version', 6000),
        httpGet(inst.port, '/index.html', 6000),
        httpGet(inst.port, '/' + badName, 6000)
      ]);
      const goodOnes = concurrent.slice(0, 7);
      const aliveAfterConcurrent = await eventuallyAlive(inst.port, 5);
      await R.checkAsync('C4 并发多个请求里有一个失败，其余请求全部成功、平台仍然可用',
        asPromise(goodOnes.every(r => r.status === 200) && aliveAfterConcurrent.ok),
        'statuses=' + JSON.stringify(concurrent.map(r => r.status)) + ' alive=' + aliveAfterConcurrent.ok);

      // C5：带 status 的客户端错误（坏 JSON 400 / 超限 413）仍给明确状态码，之后服务存活
      const badJson = await httpPost(inst.port, '/api/auth/login', '{bad json', 8000);
      const after400 = await eventuallyAlive(inst.port, 5);
      await R.checkAsync('C5a 提交不是合法 JSON 的请求体，用户收到明确的 400，平台继续可用',
        asPromise(badJson.status === 400 && /请求体不是合法 JSON/.test(badJson.text || '') && after400.ok),
        JSON.stringify(badJson) + ' alive=' + after400.ok);
      const huge = 'x'.repeat(32 * 1000 * 1000 + 200);
      const over = await httpPost(inst.port, '/api/auth/login', huge, 25000);
      const after413 = await eventuallyAlive(inst.port, 6);
      await R.checkAsync('C5b 请求体超过上限，用户收到明确的 413，平台继续可用',
        asPromise(over.status === 413 && /请求体过大/.test(over.text || '') && after413.ok),
        JSON.stringify({ status: over.status, done: over.done }) + ' alive=' + after413.ok);

      // C6：客户端提前断连后，下一个请求仍正常
      await rawLine(inst.port, 'GET /index.html HTTP/1.1', 12, 2000);
      const afterDisconnect = await eventuallyAlive(inst.port, 5);
      await R.checkAsync('C6 客户端提前断开连接后，下一个请求仍正常返回 200',
        asPromise(afterDisconnect.ok), 'alive=' + afterDisconnect.ok);

      // C7：async handler 在 catch 之外抛异常（畸形 URL）也不该退出进程
      const malformed = await rawLine(inst.port, 'GET //[bad HTTP/1.1', null, 2500);
      const afterMalformed = await eventuallyAlive(inst.port, 5);
      await R.checkAsync('C7 畸形 URL 让请求处理函数在 catch 之外抛异常时，平台仍继续服务',
        asPromise(afterMalformed.ok),
        'resp=' + JSON.stringify(String(malformed.out || '').slice(0, 80)) + ' alive=' + afterMalformed.ok);
    }

    // ---- L3 / D1~D3：正常路径回归（无论上面是否 skip 都要跑） ----
    const ver = await inst.api('GET', '/api/version');
    let verJson = null;
    try { verJson = JSON.parse(ver.text); } catch (e) { verJson = null; }
    await R.checkAsync('D1 普通 API 请求 /api/version 仍是 200、application/json、可解析的合法 JSON',
      asPromise(ver.status === 200 && ver.json && ver.json.app === 'argus-v2' && verJson !== null),
      'status=' + ver.status);
    const root = await httpGet(inst.port, '/', 6000);
    const idx = await httpGet(inst.port, '/index.html', 6000);
    await R.checkAsync('D2 打开首页（/ 与 /index.html）仍是 200、text/html，内容与改前一致',
      asPromise([root, idx].every(r => r.status === 200 && /text\/html; charset=utf-8/.test(r.ct || '') &&
        typeof r.text === 'string' && r.text.length > 1000 && /<html|<\!DOCTYPE/i.test(r.text))),
      'root=' + root.status + '/' + root.ct + ' index=' + idx.status + '/' + idx.ct);
    const css = await httpGet(inst.port, '/styles.css?v=2.34.3', 6000);
    const appJs = await httpGet(inst.port, '/app.js?v=2.34.3', 6000);
    await R.checkAsync('D3 首页加载的样式与脚本（/styles.css、/app.js）仍是 200、正确 MIME（映射未受影响）',
      asPromise(css.status === 200 && /text\/css; charset=utf-8/.test(css.ct || '') &&
        typeof css.text === 'string' && css.text.length > 100 &&
        appJs.status === 200 && /text\/javascript; charset=utf-8/.test(appJs.ct || '') &&
        typeof appJs.text === 'string' && appJs.text.length > 100),
      'css=' + css.status + '/' + css.ct + ' app.js=' + appJs.status + '/' + appJs.ct);
  } finally {
    if (badFile) {
      try { fs.chmodSync(badFile, 0o644); } catch (e) { /* silent-ok: 还原临时文件权限失败不影响用例结论 */ }
      try { fs.rmSync(badFile, { force: true }); } catch (e) { /* silent-ok: 临时文件清理失败不影响用例结论 */ }
    }
    if (inst) { try { inst.stop(); } catch (e) { /* silent-ok: 隔离实例已退出时 stop 失败不影响结论 */ } }
  }
}

(async function main() {
  R.begin();
  try {
    await layer1();
    await layer2And3();
  } catch (e) {
    R.check('用例自身执行完成（没有未捕获的异常）', false, (e && e.stack) || String(e));
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})();
