// report/archive.js —— M5b 报告中心：一键归档评审报告（HTML 落盘 + 索引）
// 归档语义：报告是某次评审结论的「快照」，不随后续产物变化而变（合并后自动归档同一入口）。
// 存储：data/reports/<id>.html + 元数据（MetadataRepo collection: reports），零依赖本地实现。
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function createArchive(dataDir, metaRepo, buildReportHtml) {
  let dir = path.join(dataDir, 'reports');

  function ensureDir() { fs.mkdirSync(dir, { recursive: true }); }

  // v2.5：站点工作目录热切换 —— 重算报告目录并确保存在
  function setRoot(newDataDir) {
    dir = path.join(newDataDir, 'reports');
    ensureDir();
  }

  // 归档一份报告；返回索引条目
  function prepareEntry(store, opts = {}) {
    const sum = require('../core/contract').findingsSummary(store);
    const id = crypto.randomBytes(6).toString('hex');
    const html = buildReportHtml(store, opts);
    ensureDir();
    const file = path.join(dir, id + '.html');
    fs.writeFileSync(file, html, 'utf8');
    const entry = {
      id,
      key: opts.key || '',
      repo: store.repo || (store.meta && store.meta.repo) || '',
      repoName: path.basename(store.repo || (store.meta && store.meta.repo) || '未知仓库'),
      base: store.base || (store.meta && store.meta.base) || '',
      target: store.target || (store.meta && store.meta.target) || '',
      mr: store.mr ? { iid: store.mr.iid, title: store.mr.title, webUrl: store.mr.webUrl } : null,
      ...(store.rating ? { ratingId: store.rating.ratingId } : {}),
      verdict: store.rating ? store.rating.mergeDisposition : !sum.total ? '无发现'
        : sum.all.some(f => f.status !== 'dismissed' && (f.severity === 'blocker' || f.severity === 'major'))
          ? '建议修复后合并' : '可视情况合并',
      findings: { total: sum.total, bySeverity: sum.bySeverity, open: sum.open, adopted: sum.adopted, dismissed: sum.dismissed },
      findingsModel: (store.meta && store.meta.findingsModel) || '',
      createdAt: new Date().toISOString(),
      createdBy: opts.createdBy || '',
      archivedBy: opts.archivedBy || 'manual',
      size: Buffer.byteLength(html)
    };
    return entry;
  }

  function archive(store, opts) {
    const entry = prepareEntry(store, opts);
    try {
      const r = metaRepo.put('reports', entry);
      if (r && typeof r.then === 'function') r.catch(() => { /* 归档索引写失败不阻断返回 */ });
    } catch (e) { /* 同上 */ }
    return entry;
  }

  async function list() {
    const items = await metaRepo.list('reports');
    items.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return items;
  }

  function readHtml(id) {
    const safe = String(id).replace(/[^a-f0-9]/g, '');
    if (!safe) return null;
    const file = path.join(dir, safe + '.html');
    try { return fs.readFileSync(file, 'utf8'); } catch (e) { return null; }
  }

  function remove(id) {
    const safe = String(id).replace(/[^a-f0-9]/g, '');
    const file = path.join(dir, safe + '.html');
    if (fs.existsSync(file)) fs.unlinkSync(file);
    try {
      const r = metaRepo.delete('reports', safe);
      if (r && typeof r.then === 'function') r.catch(() => {});
    } catch (e) { /* 忽略 */ }
    return true;
  }

  return { archive, prepareEntry, list, readHtml, remove, setRoot };
}

module.exports = { createArchive };
