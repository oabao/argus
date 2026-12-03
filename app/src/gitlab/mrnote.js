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
  async function upsert(projectId, iid, body) {
    const prev = await read(projectId, iid);
    // 自动带上「第 N 次 · 时间」：多条提交后读者一眼知道这条是不是最新（用户原话「不知道看哪个」）
    const n = (prev && prev.revisions ? prev.revisions + 1 : 1);
    const text = stripStamp(String(body || '')) + stampLine(n);
    // 已有 noteId → 先试编辑。GitLab 那边评论被人删了会 404，这时回落到「重建」。
    if (prev && prev.noteId) {
      try {
        await gitlab.editMRNote(projectId, iid, prev.noteId, text);
        await write(Object.assign({}, prev, {
          updatedAt: new Date().toISOString(), edits: (prev.edits || 0) + 1, revisions: n
        }));
        return { ok: true, noteId: prev.noteId, created: false };
      } catch (e) {
        // 404 = 评论被删了：重建；其他错误（网络/权限）也不阻断，直接尝试重建一次
        log('warn', `编辑 MR 评论失败（note ${prev.noteId}），尝试重建：` + (e && e.message));
      }
    }
    try {
      const posted = await gitlab.postMRNote(projectId, iid, text);
      const noteId = (posted && (posted.id || (posted.note && posted.note.id))) || null;
      const row = {
        id: idOf(projectId, iid), projectId: String(projectId), iid: String(iid),
        noteId, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), edits: 0, revisions: 1
      };
      await write(row);
      return { ok: true, noteId, created: true };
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
