// core/runlog.js —— 后台运行日志（v2.15.28）
//
// 为什么要有：线上排查时用户只能截图界面上的只言片语（「已启动但没响应」「逐处导语全部缺失」），
// 看不到模型 / 本地 agent 到底返回了什么、API 请求为什么失败。这个模块把
// 「所有 API 请求与响应 + 模型调用 + agent 调用」写成本地 JSONL，另有页面实时查看。
//
// 设计约束（都很重要）：
// 1. **默认关闭**（settings.logEnabled）。打开后才落盘，避免平时白写磁盘。
// 2. **只保留最近 N 天**（settings.logRetentionDays，默认 1，范围 1~30），
//    按文件名里的日期清理，写入时顺带清（限流，不会每条都扫目录）。
// 3. **凭据一律打码**：apiKey / token / Authorization / sk-xxx 全部掩成 ***，
//    因为日志是给人看、可能被截图贴出来的，绝不能把 Key 泄进去。
// 4. **单条限长**：请求体/响应体/原始回答都截断（默认 4000 字符，可配），
//    否则一次大 diff 请求就能把日志撑到几十 MB。
// 5. 日志目录 data/logs 不对外静态暴露，只能经 owner 专属接口读（见 api.js /api/logs/*）。

'use strict';
const fs = require('fs');
const path = require('path');
const { sensitiveKey } = require('./logprivacy');

const RING_MAX = 400;             // 内存里保留最近多少条，供 /api/logs/tail 秒回
const DEFAULT_RETENTION = 1;      // 天
const RETENTION_MAX = 30;
const DEFAULT_FIELD_MAX = 4000;   // 单字段截断
const LOG_DIR_NAME = 'logs';

function pad(n) { return n < 10 ? '0' + n : String(n); }
function dayOf(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }

function createRunLog(deps) {
  const { llm } = deps || {};
  let dataDir = deps && deps.dataDir;
  let seq = 0;
  let lastPruneAt = 0;
  const ring = [];

  function setRoot(next) {
    if (!next) return;
    dataDir = next;
    ring.length = 0;          // 换站点工作目录：内存尾巴作废，避免把 A 站的日志展示给 B 站
    lastPruneAt = 0;
  }
  function settings() {
    try { return (llm && llm.loadSettings && llm.loadSettings()) || {}; } catch (e) { return {}; }
  }
  function enabled() { return !!settings().logEnabled; }
  function retentionDays() {
    const n = Math.round(Number(settings().logRetentionDays));
    if (!Number.isFinite(n) || n < 1) return DEFAULT_RETENTION;
    return Math.min(RETENTION_MAX, n);
  }
  function fieldMax() {
    const n = Math.round(Number(settings().logFieldMax));
    if (!Number.isFinite(n) || n < 200) return DEFAULT_FIELD_MAX;
    return Math.min(20000, n);
  }
  function dir() { return path.join(dataDir || '.', LOG_DIR_NAME); }

  // ---- 打码：任何要落盘的字符串都先过这一层 ----
  function secrets() {
    const out = new Set();
    const push = (v) => { const s = String(v == null ? '' : v).trim(); if (s.length >= 6) out.add(s); };
    const s = settings();
    push(s.apiKey); push(s.agentToken); push(s.token);
    push(s.ratingMail?.pass); push(deps?.ratingMail?.pass); push(process.env.ARGUS_SMTP_PASS);
    for (const k of ['reviewModels', 'reviewAgents']) {
      for (const it of (Array.isArray(s[k]) ? s[k] : [])) {
        if (it && typeof it === 'object') { push(it.apiKey); push(it.token); push(it.key); }
      }
    }
    return [...out];
  }
  function redact(v) {
    let s = String(v == null ? '' : v);
    if (/^\s*[\[{]/.test(s)) {
      try { return JSON.stringify(sanitize(JSON.parse(s))); }
      catch (e) { /* silent-ok: 非 JSON 日志按下方文本规则继续脱敏 */ }
    }
    for (const sec of secrets()) s = s.split(sec).join('***');
    return s
      .replace(/sk-[A-Za-z0-9_\-]{6,}/g, 'sk-***')
      .replace(/(Bearer\s+)[A-Za-z0-9._-]{6,}/gi, '$1***')
      .replace(/((?:authorization|proxy-authorization|cookie|set-cookie)\s*[:=]\s*)[^\r\n]*/gi, '$1***')
      .replace(/\b((?:[\w-]*(?:token|secret|password|passwd|argus_smtp_pass|api[_-]?key|authorization|credential|private[_-]?key|access[_-]?key)[\w-]*)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s,;&}]+)/gi, '$1***')
      .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1***@');
  }
  function clip(v, max) {
    const s = redact(v);
    const m = max || fieldMax();
    return s.length > m ? s.slice(0, m) + '…（已截断，原长 ' + s.length + '）' : s;
  }

  function fileOf(day) { return path.join(dir(), 'run-' + day + '.jsonl'); }
  function listFiles() {
    try {
      return fs.readdirSync(dir())
        .filter(f => /^run-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
        .sort()
        .map(f => {
          const p = path.join(dir(), f);
          let size = 0, mtime = '';
          try { const st = fs.statSync(p); size = st.size; mtime = st.mtime.toISOString(); } catch (e) { /* silent-ok: 文件刚被并发清掉时读不到大小，按 0 展示即可 */ }
          return { name: f, day: f.slice(4, 14), size, mtime };
        });
    } catch (e) { return []; }
  }

  // 清理：删除「日期早于 今天-(N-1)」的日志文件。限流到 60 秒一次。
  function prune(force) {
    const now = Date.now();
    if (!force && now - lastPruneAt < 60000) return 0;
    lastPruneAt = now;
    const keep = retentionDays();
    const cutoff = new Date();
    cutoff.setHours(0, 0, 0, 0);
    cutoff.setDate(cutoff.getDate() - (keep - 1));
    const cutoffStr = dayOf(cutoff);
    let removed = 0;
    for (const f of listFiles()) {
      if (f.day < cutoffStr) {
        try { fs.unlinkSync(path.join(dir(), f.name)); removed++; } catch (e) { /* silent-ok: 删除失败（权限/占用）不影响本次写入，下次剪枝还会再试 */ }
      }
    }
    return removed;
  }

  // 落盘前统一脱敏：敏感字段整体屏蔽，字符串打码与截断；过深内容省略。
  // 放在 write 里而不是各调用点，是为了「不管谁传了什么都不会把 Key 写进日志」——
  // 日志是要给人看、还可能被截图贴出去的，这一层不能依赖调用方自觉。
  function sanitize(v, depth) {
    const d = depth || 0;
    if (v == null) return v;
    if (typeof v === 'string') return clip(v);
    if (typeof v === 'number' || typeof v === 'boolean') return v;
    if (d >= 12) return '[嵌套内容已省略]';
    if (Array.isArray(v)) return v.slice(0, 50).map(x => sanitize(x, d + 1));
    if (typeof v === 'object') {
      const out = {};
      let n = 0;
      for (const [k, val] of Object.entries(v)) {
        if (++n > 60) { out['…'] = '字段过多已截断'; break; }
        out[k] = sensitiveKey(k) ? '***' : sanitize(val, d + 1);
      }
      return out;
    }
    return clip(String(v));
  }

  function write(entry) {
    if (!enabled()) return null;
    const day = dayOf(new Date());
    try { fs.mkdirSync(dir(), { recursive: true }); } catch (e) { /* silent-ok: 建目录失败时后面的 append 会失败并被单独吞掉，不阻断业务 */ }
    const rec = sanitize(Object.assign({ seq: ++seq, ts: new Date().toISOString() }, entry));
    let line;
    try { line = JSON.stringify(rec); } catch (e) { line = JSON.stringify({ seq: rec.seq, ts: rec.ts, level: 'error', kind: 'log', err: '日志条目序列化失败' }); }
    try { fs.appendFileSync(fileOf(day), line + '\n', 'utf8'); } catch (e) { /* silent-ok: 磁盘满/无权限：日志写入失败绝不能反过来搞挂业务 */ }
    ring.push(rec);
    if (ring.length > RING_MAX) ring.shift();
    prune(false);
    return rec;
  }

  // ---- 三类快捷写入 ----
  function api(entry) { return write(Object.assign({ kind: 'api', level: 'info' }, entry)); }
  function model(entry) { return write(Object.assign({ kind: 'model', level: 'info' }, entry)); }
  function agentCall(entry) { return write(Object.assign({ kind: 'agent', level: 'info' }, entry)); }
  function job(entry) { return write(Object.assign({ kind: 'job', level: 'info' }, entry)); }
  function error(entry) { return write(Object.assign({ level: 'error' }, entry)); }

  // ---- 读取（给页面实时看） ----
  function match(e, f) {
    if (f.kind && e.kind !== f.kind) return false;
    if (f.level && e.level !== f.level) return false;
    if (f.q) {
      const q = String(f.q).toLowerCase();
      const hay = JSON.stringify(e).toLowerCase();
      if (hay.indexOf(q) < 0) return false;
    }
    return true;
  }
  function readFileTail(file, limit) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return []; }
    const lines = text.split('\n').filter(Boolean);
    const out = [];
    for (const line of lines.slice(-Math.max(limit * 4, 200))) {
      try { out.push(JSON.parse(line)); } catch (e) { /* silent-ok: 末尾可能是正在写的半行，跳过即可 */ }
    }
    return out;
  }
  // since: 只取 seq > since 的；不传则取最近 limit 条
  function tail(opts) {
    const o = opts || {};
    const limit = Math.min(500, Math.max(1, Math.round(Number(o.limit) || 200)));
    let rows;
    const since = Number.isFinite(Number(o.since)) && Number(o.since) > 0 ? Number(o.since) : 0;
    const ringFirst = ring.length ? ring[0].seq : 0;
    if (since && ring.length && since >= ringFirst) {
      rows = ring.filter(e => e.seq > since);
    } else if (!since) {
      rows = ring.slice(-limit);
    } else {
      // since 太旧（或重启后内存没数据）：从文件里捞
      const files = listFiles();
      rows = [];
      for (const f of files.slice(-2)) {
        rows = rows.concat(readFileTail(path.join(dir(), f.name), limit));
      }
      if (since) rows = rows.filter(e => e.seq > since);
      rows = rows.slice(-Math.max(limit * 4, 200));
    }
    rows = rows.filter(e => match(e, o)).slice(-limit);
    return { entries: rows, seq: seq, enabled: enabled(), retentionDays: retentionDays() };
  }

  function meta() {
    return {
      enabled: enabled(), retentionDays: retentionDays(), dir: dir(),
      fieldMax: fieldMax(), files: listFiles(), seq,
      retentionMax: RETENTION_MAX
    };
  }

  // 只保留最近 N 天：文件列表交给页面，方便用户自己确认「确实只剩一天」
  return {
    setRoot, enabled, retentionDays, dir, meta, tail, prune, write,
    api, model, agent: agentCall, job, error,
    clip, redact, listFiles
  };
}

module.exports = { createRunLog, DEFAULT_RETENTION, RETENTION_MAX };
