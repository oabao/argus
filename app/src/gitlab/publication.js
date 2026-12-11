// The record belongs to one instance/project/MR. A later body supersedes an older retry.
'use strict';
const crypto = require('crypto');
const { idOf } = require('./mrnote');

function createPublisher({ meta, writeNote, writeDescription, withLock }) {
  const writers = new Map();
  function serialized(id, action) {
    if (withLock) return withLock(id, action);
    const previous = writers.get(id) || Promise.resolve();
    const next = previous.then(action, action);
    writers.set(id, next);
    return next.finally(() => { if (writers.get(id) === next) writers.delete(id); });
  }
  const read = (instanceId, projectId, iid) => meta?.get('mrPublication', idOf(instanceId, projectId, iid), { strict: true });
  async function publish(instanceId, mr, key, body, { retryDigest, findingCount, beforeWrite } = {}) {
    const id = idOf(instanceId, mr.projectId, mr.iid);
    return serialized(id, async () => {
      const prev = await read(instanceId, mr.projectId, mr.iid);
      if (retryDigest && (prev?.key !== key || prev?.digest !== retryDigest || !prev?.pendingBody)) {
        return { ok: false, skipped: true, reason: '待补发的内容已经变化，请刷新后核对当前发布状态' };
      }
      const content = retryDigest ? prev.pendingBody : body;
      const digest = crypto.createHash('sha256').update(content).digest('hex');
      const retry = prev?.digest === digest && prev.key === key && prev.publication === 'pending';
      if (beforeWrite) await beforeWrite({ ...(retry ? prev : {}), id, key, digest,
        instanceId, projectId: mr.projectId, iid: mr.iid, publication: 'pending', pendingBody: content });
      async function part(saved, writer) {
        if (retry && saved?.ok) return { ...saved, reused: true };
        try { return await writer(instanceId, mr.projectId, mr.iid, content); }
        catch (e) { return { ok: false, error: e.message }; }
      }
      const comment = await part(prev?.comment, writeNote);
      const desc = await part(prev?.desc, writeDescription);
      const ok = !!(comment.ok && desc.ok);
      const count = retryDigest ? prev.findingCount : findingCount;
      const result = { ok, digest, ...(count != null ? { findingCount: count } : {}), publication: ok ? 'done' : 'pending', comment, desc,
        noteId: comment.noteId || null, edited: comment.ok && !comment.created,
        commentCount: comment.ok && !comment.reused ? 1 : 0 };
      await meta?.put('mrPublication', { id, key, ...result, pendingBody: ok ? null : content });
      return result;
    });
  }
  return { read, publish };
}

module.exports = { createPublisher };
