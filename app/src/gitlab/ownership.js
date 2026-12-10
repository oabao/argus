'use strict';
const crypto = require('crypto');

function normalizedUrl(value) {
  try {
    const u = new URL(String(value || ''));
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return '';
    u.search = ''; u.hash = '';
    return u.href.replace(/\/+$/, '');
  } catch (e) { /* silent-ok: 缺失或非法 URL 无法证明归属，保留未归属 */ return ''; }
}

// 标题、分支、projectId/iid 在不同服务中均可重复；仅比较完整 MR URL 与实例地址边界。
function adoptionPreview(signingKey, key, store, instance, remote, instances, actor) {
  const originalUrl = normalizedUrl(store.mr.webUrl);
  const candidateUrl = normalizedUrl(remote.web_url || remote.webUrl);
  const baseUrl = normalizedUrl(instance.baseUrl);
  // 同一地址可登记成多个实例（含已停用的旧登记）。URL 同时落入多个实例时没有归属证据。
  const matches = instances.filter(row => {
    const base = normalizedUrl(row.baseUrl);
    return base && candidateUrl.startsWith(base + '/');
  });
  const canAdopt = matches.length === 1 && matches[0].id === instance.id && !!originalUrl && originalUrl === candidateUrl && !!baseUrl
    && candidateUrl.endsWith('/merge_requests/' + store.mr.iid)
    && String(remote.iid) === String(store.mr.iid)
    && (remote.project_id == null || String(remote.project_id) === String(store.mr.projectId));
  const confirmation = crypto.createHmac('sha256', signingKey).update(JSON.stringify([
    actor, key, store.mr.instanceId || '', store.repo, store.mr.projectId, store.mr.iid,
    originalUrl, candidateUrl, instance.id, baseUrl, instance.rev,
    store.mr.title, remote.title, store.mr.sourceBranch, remote.source_branch, store.mr.targetBranch, remote.target_branch
  ])).digest('hex');
  return { originalUrl, candidateUrl, instanceId: instance.id, instanceName: instance.name,
    baseUrl, canAdopt, confirmation: canAdopt ? confirmation : '' };
}

// 同一部署共享由主密钥派生的确认签名；无主密钥的内嵌模式只在本进程接受预览。
function createAdoptionPreview(masterKey) {
  const signingKey = masterKey
    ? crypto.createHmac('sha256', masterKey).update('argus.gitlab.adopt.v1').digest()
    : crypto.randomBytes(32);
  return adoptionPreview.bind(null, signingKey);
}

module.exports = { createAdoptionPreview };
