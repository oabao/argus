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
// 落盘位置：meta 集合 `mrNote`，id = `<projectId>!<iid>`。
//   为什么不塞进产物 store.meta：产物会被归档/删除，评论属于「MR」这个长期对象；
//   而且回写发生在 store 可能读不到的边界上（例如产物被清理后仍想更新评论）。
'use strict';

const COLLECTION = 'mrNote';
const idOf = (projectId, iid) => `${String(projectId)}!${String(iid)}`;

/**
 * @param {object} deps { meta, gitlab, log? }
 *   meta   —— 元数据仓库（get/put/delete）
 *   gitlab —— { postMRNote, editMRNote }
 *   log    —— 可选 (level, msg) => void
 */
function createMrNoteStore(deps) {
  const meta = deps.meta;
  const gitlab = deps.gitlab;
  const log = typeof deps.log === 'function' ? deps.log : () => {};

  async function read(projectId, iid) {
    if (!meta || typeof meta.get !== 'function') return null;
    try { return await meta.get(COLLECTION, idOf(projectId, iid)); }
    catch (e) { return null; }   // 读不到就当没有：最坏退化成「再建一条」，不让评审失败
  }

  async function write(row) {
    if (!meta || typeof meta.put !== 'function') return;
    try { await meta.put(COLLECTION, row); }
    catch (e) { log('warn', 'mrNote 记录落盘失败：' + (e && e.message)); }
  }

  /**
   * 把这个 MR 的智鉴评论写成 body。有旧的就改，没有就建。
   * @returns {Promise<{ok:boolean, noteId?:number|string, created?:boolean, error?:string}>}
   *   永不抛异常 —— 评论写不进去不该让评审/处置失败（用户要的是平台上的结果，评论只是同步出去的一份）。
   */
  /**
   * 把这个 MR 的智鉴评论写成 body。
   *
   * v2.20.8（用户诉求「能不能默认显示在最上方，不然多提交几次就被刷没了」）：
   * GitLab 的 note **没有置顶能力**，唯一的办法是让它的时间戳始终最新 ——
   * 所以这里改成「**删旧建新**」：先删掉上一次那条，再发一条新的。
   *
   * 代价（已知并接受）：noteId 每次都变，如果有人在别处引用了这条评论的锚点链接会失效。
   * 安全网：删除失败（权限/网络）时**不硬删**，退化成「编辑旧的」——宁可被刷下去，
   * 也不能出现「旧的没删掉、新的又发一条」的重复评论。
   */
  async function upsert(projectId, iid, body) {
    const prev = await read(projectId, iid);
    // 「第 N 次 · 时间」：多条提交后读者一眼知道这条是不是最新
    const n = (prev && prev.revisions ? prev.revisions + 1 : 1);
    const text = stripStamp(String(body || '')) + stampLine(n);

    // ① 删旧的（有的话）
    let deleted = false;
    if (prev && prev.noteId && typeof gitlab.deleteMRNote === 'function') {
      try {
        await gitlab.deleteMRNote(projectId, iid, prev.noteId);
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
        await gitlab.editMRNote(projectId, iid, prev.noteId, text);
        await write(Object.assign({}, prev, {
          updatedAt: new Date().toISOString(), edits: (prev.edits || 0) + 1, revisions: n
        }));
        return { ok: true, noteId: prev.noteId, created: false, pinned: false };
      } catch (e) {
        log('warn', `更新 MR 评论也失败了（note ${prev.noteId}），尝试新建：` + (e && e.message));
      }
    }

    // ③ 建新的（时间戳最新 → 排在最上面）
    try {
      const posted = await gitlab.postMRNote(projectId, iid, text);
      const noteId = (posted && (posted.id || (posted.note && posted.note.id))) || null;
      const row = {
        id: idOf(projectId, iid), projectId: String(projectId), iid: String(iid),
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
    return String(text || '').replace(/\n\n<sub>第 \d+ 次更新 · [^<]*<\/sub>\s*$/,'').trimEnd();
  }

  /** 评论正文要能看出「第几次 / 什么时候」，否则多条提交后读者不知道这是不是最新的。 */
  function stampLine(n) {
    const at = new Date();
    const pad = (x) => String(x).padStart(2, '0');
    const ts = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
    return `\n\n<sub>第 ${n || 1} 次更新 · ${ts}</sub>`;
  }

  return { upsert, read, stampLine, stripStamp, idOf, COLLECTION };
}

module.exports = { createMrNoteStore };
