// gitlab/mrnote.js —— 「一个 MR 只留一条智鉴评论」的唯一入口
//
// 用户诉求（原话）：「平台在 gitlab 上会生成多条记录，这个要合并下，只显示一条，
//   不然以后多次提交就不知道看哪个了，并且前边的也都失效了」
//
// 为什么要单独一层：
//   会往 MR 写评论的地方有三处 —— ① webhook 自动评审（开始/完成）② 手动「回写 MR 评论」
//   ③ 平台上处置/重新生成后的自动同步。三处各自 post 就必然各刷一条（今天就是这样）。
//   统一走这里：**第一次 post，之后一律 edit 同一条**，noteId 落盘（重启/换机器都认）。
//
// 落盘位置：meta 集合 `mrNote`，id = `<instanceId>:<projectId>!<iid>`（v2.23 多实例后分实例）。
//   · 为什么塞 metadata 而不是产物 store.meta：产物会被归档/删除，评论属于「MR」这个长期对象；
//     而且回写发生在 store 可能读不到的边界上（例如产物被清理后仍想更新评论）。
//   · 旧 id `<projectId>!<iid>` 仍可读，但**只在 legacyFallbackAllowed(instanceId) 为真时读**
//     （恰好一个启用实例且 id 相同）。多实例下旧记录永不读取 → 表现为「第一次会新建一条评论」，
//     这是可接受的（且不会覆盖别的实例的评论），也绝不猜归属。
//   · 命中旧 id 后：删旧建新照常执行（用旧 noteId、该实例的 client），然后**写新 id 的记录**，
//     旧 id 记录保留作审计 —— 不会导致第二条评论，因为新 id 一定先命中。
'use strict';
const COLLECTION = 'mrNote';

/** 评论记录 id：`<instanceId>:<pid>!<iid>`；实例为空时退回旧 id（读老记录用）。 */
function idOf(instanceId, projectId, iid) {
  const inst = String(instanceId == null ? '' : instanceId).trim();
  const pid = String(projectId);
  const iidStr = String(iid);
  return inst ? `${inst}:${pid}!${iidStr}` : `${pid}!${iidStr}`;
}
const legacyIdOf = (projectId, iid) => `${String(projectId)}!${String(iid)}`;

/**
 * @param {object} deps { meta, resolveClient?, legacyFallbackAllowed?, gitlab?, log? }
 *   meta     —— 元数据仓库（get/put/delete）
 *   resolveClient —— (instanceId) => client|null（**每次调用现解析**，保证「保存即生效」）
 *   legacyFallbackAllowed —— (instanceId) => boolean（旧 id 记录是否可读）
 *   gitlab   —— 旧装配方式的单实例 client（缺 resolveClient 时兜底；单测也用它）
 *   log      —— 可选 (level, msg) => void
 */
function createMrNoteStore(deps) {
  const d = deps || {};
  const meta = d.meta;
  const fallbackClient = d.gitlab || null;
  const log = typeof d.log === 'function' ? d.log : () => {};
  const allowsLegacy = typeof d.legacyFallbackAllowed === 'function' ? d.legacyFallbackAllowed : () => false;

  /** 取某个实例的 client；实例已删除返回 null（调用方跳过回写，不抛）。 */
  function clientFor(instanceId) {
    if (typeof d.resolveClient === 'function' && String(instanceId || '')) {
      try {
        const c = d.resolveClient(String(instanceId));
        if (c) return c;
        return null;   // 明确「实例不在了」——不许悄悄用别的实例的令牌
      } catch (e) { return null; }
    }
    return fallbackClient;
  }

  async function readOne(id) {
    if (!meta || typeof meta.get !== 'function') return null;
    try { return await meta.get(COLLECTION, id); }
    catch (e) { return null; }   // 读不到就当没有：最坏退化成「再建一条」，不让评审失败
  }

  /**
   * 读这个 MR 的评论记录：先新 id，未命中且允许回落时再读旧 id。
   * @returns {Promise<object|null>}
   */
  async function read(instanceId, projectId, iid) {
    // 兼容旧签名 read(projectId, iid)
    if (arguments.length === 2) return readOne(legacyIdOf(instanceId, projectId));
    const inst = String(instanceId == null ? '' : instanceId).trim();
    if (!inst) return readOne(legacyIdOf(projectId, iid));
    const hit = await readOne(idOf(inst, projectId, iid));
    if (hit) return hit;
    if (!allowsLegacy(inst)) return null;
    return readOne(legacyIdOf(projectId, iid));
  }

  async function write(row) {
    if (!meta || typeof meta.put !== 'function') return;
    try { await meta.put(COLLECTION, row); }
    catch (e) { log('warn', 'mrNote 记录落盘失败：' + (e && e.message)); }
  }

  /**
   * 把这个 MR 的智鉴评论写成 body。有旧的就改，没有就建。
   *
   * v2.20.8（用户诉求「能不能默认显示在最上方，不然多提交几次就被刷没了」）：
   * GitLab 的 note **没有置顶能力**，唯一的办法是让它的时间戳始终最新 ——
   * 所以这里改成「**删旧建新**」：先删掉上一次那条，再发一条新的。
   * 代价（已知并接受）：noteId 每次都变；安全网：删除失败时不硬删，退化成「编辑旧的」。
   *
   * v2.23：多实例 —— 记录 id 带实例段，client 由 resolveClient(instanceId) 现取。
   * 支持两种调用形态：`upsert(instanceId, projectId, iid, body)`（新）与
   * `upsert(projectId, iid, body)`（旧，实例为空）。
   *
   * @returns {Promise<{ok:boolean, noteId?:number|string, created?:boolean, error?:string}>}
   *   永不抛异常 —— 评论写不进去不该让评审/处置失败。
   */
  async function upsert(instanceId, projectId, iid, body) {
    let inst, pid, mrIid, text0;
    if (arguments.length >= 4) {
      inst = String(instanceId == null ? '' : instanceId).trim();
      pid = projectId; mrIid = iid; text0 = body;
    } else {
      inst = ''; pid = instanceId; mrIid = projectId; text0 = iid;
    }
    const gitlab = clientFor(inst);
    if (!gitlab) {
      // 实例已删除（Q2：历史评审仍可查，但不再更新评论）—— 跳过而不是抛
      return { ok: false, error: '实例已删除', skipped: true };
    }

    const prev = await read(inst, pid, mrIid);
    // 「第 N 次 · 时间」：多条提交后读者一眼知道这条是不是最新
    const n = (prev && prev.revisions ? prev.revisions + 1 : 1);
    const text = stripStamp(String(text0 || '')) + stampLine(n);

    // ① 删旧的（有的话）
    let deleted = false;
    if (prev && prev.noteId && typeof gitlab.deleteMRNote === 'function') {
      try {
        await gitlab.deleteMRNote(pid, mrIid, prev.noteId);
        deleted = true;
      } catch (e) {
        // 404 = 本来就没了，等同删除成功；其它错误（权限/网络）→ 退回编辑
        const msg = String((e && e.message) || '');
        if (/404|Not Found/i.test(msg)) deleted = true;
        else log('warn', `删除旧 MR 评论失败（note ${prev.noteId}），改为更新它：` + msg);
      }
    }

    // ② 删不掉就更新旧的（退路，保证不会出现两条）
    if (prev && prev.noteId && !deleted) {
      try {
        await gitlab.editMRNote(pid, mrIid, prev.noteId, text);
        await write(Object.assign({}, prev, {
          id: idOf(inst, pid, mrIid), instanceId: inst,
          updatedAt: new Date().toISOString(), edits: (prev.edits || 0) + 1, revisions: n
        }));
        return { ok: true, noteId: prev.noteId, created: false, pinned: false };
      } catch (e) {
        log('warn', `更新 MR 评论也失败了（note ${prev.noteId}），尝试新建：` + (e && e.message));
      }
    }

    // ③ 建新的（时间戳最新 → 排在最上面）
    try {
      const posted = await gitlab.postMRNote(pid, mrIid, text);
      const noteId = (posted && (posted.id || (posted.note && posted.note.id))) || null;
      const row = {
        id: idOf(inst, pid, mrIid), instanceId: inst,
        projectId: String(pid), iid: String(mrIid),
        noteId, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        edits: prev ? (prev.edits || 0) : 0, revisions: n
      };
      await write(row);
      return { ok: true, noteId, created: true, pinned: deleted };
    } catch (e) {
      log('error', '创建 MR 评论失败：' + (e && e.message));
      return { ok: false, error: (e && e.message) || '创建 MR 评论失败' };
    }
  }

  /** 去掉上一次写入留下的尾注（否则每次编辑都会叠一行）。 */
  function stripStamp(text) {
    return String(text || '').replace(/\n\n<sub>第 \d+ 次更新 · [^<]*<\/sub>\s*$/, '').trimEnd();
  }

  /** 评论正文要能看出「第几次 / 什么时候」，否则多条提交后读者不知道这是不是最新的。 */
  function stampLine(n) {
    const at = new Date();
    const pad = (x) => String(x).padStart(2, '0');
    const ts = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
    return `\n\n<sub>第 ${n || 1} 次更新 · ${ts}</sub>`;
  }

  return { upsert, read, stampLine, stripStamp, idOf, legacyIdOf, COLLECTION };
}

module.exports = { createMrNoteStore, idOf, legacyIdOf, COLLECTION };
