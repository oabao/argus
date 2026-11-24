// core/versions.js —— 说明与发现的多版本（v2.15.31）
//
// 为什么要版本：AI 说明和检查结果都会被人工修订、被重新生成。原来都是「就地覆盖」，
// 改错了没法回退，重跑一次就把人改过的内容冲掉。现在改成**只追加**的版本链：
//   · 每处改动（hunk）一条链：生成 / 重新生成 / 人工编辑 / 恢复，每次都是一条新版本；
//   · 每条发现（finding）一条链：同理；
//   · 默认展示最新（bodyV / fv 指向当前查看的版本），历史版本只读查看。
//
// 向后兼容：老产物只有 body / title 这些平铺字段，读取时自动折成 v1（via='legacy'），
// 不迁移、不改写，直到下一次真正的写入才补上新结构。
//
// 为什么放在 core：contract.ensureStoreShape 要在**读取路径**上做归一化（所有接口都过它），
// 而写入路径（explainer 的 mergeSave、/api/hunk/keep、编辑接口）也要用同一套规则，
// 否则两边的「版本号怎么加」会分叉。

'use strict';

const NOTE_FIELDS = ['file', 'via', 'keptAt'];
const FINDING_FIELDS = ['title', 'description', 'evidence', 'suggestion', 'severity', 'category', 'confidence'];

function nowIso() { return new Date().toISOString(); }

function pick(obj, fields) {
  const out = {};
  for (const k of fields) if (obj && obj[k] !== undefined) out[k] = obj[k];
  return out;
}
function newest(versions) {
  return versions.reduce((m, v) => (v && v.v > m ? v.v : m), 0);
}
function findVersion(versions, v) {
  return (versions || []).find(x => x && Number(x.v) === Number(v)) || null;
}

// ---------------- 说明（hunk.body） ----------------
function ensureNote(h) {
  if (!h || typeof h !== 'object') return h;
  if (!Array.isArray(h.versions)) h.versions = [];
  h.versions = h.versions.filter(v => v && typeof v === 'object' && Number(v.v) > 0);
  if (!h.versions.length && h.body) {
    h.versions.push({
      v: 1, at: h.keptAt || h.at || nowIso(),
      via: h.via === 'agent' ? 'agent' : 'legacy',
      author: h.author || '', body: String(h.body)
    });
  }
  const top = newest(h.versions);
  if (!top) { h.bodyV = 0; return h; }
  if (!h.bodyV || !findVersion(h.versions, h.bodyV)) h.bodyV = top;
  const cur = findVersion(h.versions, h.bodyV);
  // v2.15.32（回归修复）：**外部直接改 body** 也要算一次编辑。
  // 之前这里无条件用「当前版本正文」覆盖 h.body —— 于是任何绕过 appendNoteVersion 的写入
  // （测试直接改 store JSON、脚本/外部工具改产物）都会被静默丢弃：写进去了，读出来还是旧的。
  // 现在把「与当前版本不一致的 body」折成一条 external 版本，既保留外部写入，也不丢历史。
  if (cur && typeof h.body === 'string' && h.body.trim() && h.body.trim() !== String(cur.body).trim()) {
    const v = top + 1;
    h.versions.push({ v, at: new Date().toISOString(), via: 'external', author: '', body: h.body });
    h.bodyV = v;
    return h;
  }
  if (cur) h.body = cur.body;      // 平铺字段始终 = 当前查看版本（老代码读 body 不会错）
  return h;
}

// 追加一条说明版本；body 与上一版完全相同则不追加（避免「重跑一次但内容没变」刷版本号）
function appendNoteVersion(h, body, meta) {
  const m = meta || {};
  const hunk = h || {};
  ensureNote(hunk);
  const text = String(body == null ? '' : body).trim();
  if (!text) return hunk;
  const top = newest(hunk.versions);
  const last = findVersion(hunk.versions, top);
  if (last && String(last.body).trim() === text) {
    hunk.bodyV = last.v; hunk.body = last.body;   // 内容没变：只把「当前查看」指回最新
    return hunk;
  }
  const v = top + 1;
  hunk.versions.push({
    v, at: m.at || nowIso(), via: m.via || 'manual',
    author: m.author || '', body: text
  });
  hunk.body = text; hunk.bodyV = v;
  if (m.via) hunk.via = m.via;
  return hunk;
}

// 恢复某个历史版本：复制成一条**新版本**（不改历史，不移动指针以外的东西）
function restoreNoteVersion(h, v, meta) {
  const hunk = ensureNote(h);
  const src = findVersion(hunk.versions, v);
  if (!src) return null;
  const m = meta || {};
  return appendNoteVersion(hunk, src.body, { at: m.at, via: 'restore', author: m.author || '', from: src.v });
}

function noteView(h) {
  const hunk = ensureNote(h);
  if (!hunk) return { versions: [], cur: 0, body: '' };
  const cur = findVersion(hunk.versions, hunk.bodyV);
  // bodyV 与 cur 都给：前端按 bodyV 取当前版本（早先只返回 cur，前端读 bodyV 拿到旧值，
  // 表现是「保存后正文还是旧的」，靠这一步对齐字段名）。
  return { versions: hunk.versions.slice(), cur: hunk.bodyV, bodyV: hunk.bodyV, body: cur ? cur.body : (hunk.body || '') };
}

function setNoteView(h, v) {
  const hunk = ensureNote(h);
  if (!findVersion(hunk.versions, v)) return false;
  hunk.bodyV = Number(v);
  hunk.body = findVersion(hunk.versions, v).body;
  return true;
}

// ---------------- 发现（finding） ----------------
function ensureFinding(f) {
  if (!f || typeof f !== 'object') return f;
  if (!Array.isArray(f.versions)) f.versions = [];
  f.versions = f.versions.filter(v => v && typeof v === 'object' && Number(v.v) > 0);
  if (!f.versions.length) {
    const snap = pick(f, FINDING_FIELDS);
    if (snap.title || snap.description) {
      f.versions.push(Object.assign({ v: 1, at: f.at || nowIso(), via: f.via || 'model', author: f.author || '' }, snap));
    }
  }
  const top = newest(f.versions);
  if (!top) { f.fv = 0; return f; }
  if (!f.fv || !findVersion(f.versions, f.fv)) f.fv = top;
  applyFindingView(f);
  return f;
}

function applyFindingView(f) {
  const cur = findVersion(f.versions, f.fv);
  if (!cur) return f;
  for (const k of FINDING_FIELDS) if (cur[k] !== undefined) f[k] = cur[k];
  return f;
}

function appendFindingVersion(f, patch, meta) {
  const m = meta || {};
  ensureFinding(f);
  const base = Object.assign(pick(f, FINDING_FIELDS), patch || {});
  const top = newest(f.versions);
  const last = findVersion(f.versions, top);
  const same = last && FINDING_FIELDS.every(k => String(last[k] == null ? '' : last[k]) === String(base[k] == null ? '' : base[k]));
  if (same) { f.fv = last.v; applyFindingView(f); return f; }
  const v = top + 1;
  f.versions.push(Object.assign({ v, at: m.at || nowIso(), via: m.via || 'manual', author: m.author || '' }, base));
  f.fv = v;
  applyFindingView(f);
  return f;
}

function restoreFindingVersion(f, v, meta) {
  ensureFinding(f);
  const src = findVersion(f.versions, v);
  if (!src) return null;
  const m = meta || {};
  const patch = pick(src, FINDING_FIELDS);
  const out = appendFindingVersion(f, patch, { at: m.at, via: 'restore', author: m.author || '' });
  // 标记来源版本，便于历史里显示「恢复自 vN」
  const cur = findVersion(out.versions, out.fv);
  if (cur) cur.from = src.v;
  return out;
}

function setFindingView(f, v) {
  ensureFinding(f);
  if (!findVersion(f.versions, v)) return false;
  f.fv = Number(v);
  applyFindingView(f);
  return true;
}

// 重查时按「标题归一化」把新旧发现对上：同一个问题延续版本链（新结论作为新版本），
// 新问题从 v1 开始。标题归一化规则与 detector 的去重保持一致（去空白 + 去尾部标点 + 小写）。
function normTitle(t) {
  return String(t || '').replace(/\s+/g, '').replace(/[，。；：、,.;:]$/g, '').toLowerCase();
}
function mergeFindingList(prevList, nextList, meta) {
  const m = meta || {};
  const prev = (prevList || []).filter(Boolean);
  const byKey = new Map();
  for (const f of prev) {
    ensureFinding(f);
    const k = normTitle(f.title);
    if (!byKey.has(k)) byKey.set(k, f);
  }
  const used = new Set();
  const out = [];
  for (const nf of (nextList || [])) {
    if (!nf) continue;
    const k = normTitle(nf.title);
    const old = byKey.get(k);
    if (old && !used.has(k)) {
      used.add(k);
      // 把新结论接到旧链上（内容相同则只是指回最新，不会 +1）
      ensureFinding(old);
      appendFindingVersion(old, pick(nf, FINDING_FIELDS), { via: nf.via || m.via || 'model', at: m.at, author: m.author || '' });
      // 状态类字段（处置状态）以新对象为准，历史里不参与版本
      for (const k2 of Object.keys(nf)) if (!FINDING_FIELDS.includes(k2) && k2 !== 'versions' && k2 !== 'fv') old[k2] = nf[k2];
      out.push(old);
    } else {
      out.push(ensureFinding(nf));
    }
  }
  return out;
}

// store 级归一化（读取路径统一调用）
function ensureStoreVersions(store) {
  if (!store || typeof store !== 'object') return store;
  if (store.hunks && typeof store.hunks === 'object') {
    for (const h of Object.values(store.hunks)) ensureNote(h);
  }
  if (store.findings && typeof store.findings === 'object') {
    for (const list of Object.values(store.findings)) {
      if (Array.isArray(list)) list.forEach(ensureFinding);
    }
  }
  return store;
}

module.exports = {
  ensureNote, appendNoteVersion, restoreNoteVersion, noteView, setNoteView,
  ensureFinding, appendFindingVersion, restoreFindingVersion, setFindingView, mergeFindingList,
  ensureStoreVersions, normTitle, FINDING_FIELDS, NOTE_FIELDS
};
