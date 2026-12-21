// report/archive.js —— M5b 报告中心：一键归档评审报告（HTML 落盘 + 索引）
// 归档语义：报告是某次评审结论的「快照」，不随后续产物变化而变（合并后自动归档同一入口）。
// HTML 可注入对象存储；reports 元数据是发布索引。
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// 保留本地同步调用契约，异步后端按同样的顺序完成两步写入。
function thenValue(value, next) {
  return value && typeof value.then === 'function' ? value.then(next) : next(value);
}

function createArchive(dataDir, metaRepo, buildReportHtml, htmlStore) {
  let dir = path.join(dataDir, 'reports');

  function ensureDir() { fs.mkdirSync(dir, { recursive: true }); }

  // v2.5：站点工作目录热切换 —— 重算报告目录并确保存在
  function setRoot(newDataDir) {
    dir = path.join(newDataDir, 'reports');
    if (!htmlStore) ensureDir();
  }

  // 归档一份报告；返回索引条目
  function prepareEntry(store, opts = {}) {
    const contract = require('../core/contract');
    const sum = contract.findingsSummary(store);
    const id = crypto.randomBytes(6).toString('hex');
    const html = buildReportHtml(store, opts);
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
        : sum.all.some(f => f.status !== 'dismissed' && (contract.effectiveSeverity(f) === 'blocker' || contract.effectiveSeverity(f) === 'major'))
          ? '建议修复后合并' : '可视情况合并',
      findings: { total: sum.total, bySeverity: sum.bySeverity, open: sum.open, adopted: sum.adopted, dismissed: sum.dismissed },
      findingsModel: (store.meta && store.meta.findingsModel) || '',
      createdAt: new Date().toISOString(),
      createdBy: opts.createdBy || '',
      archivedBy: opts.archivedBy || 'manual',
      size: Buffer.byteLength(html)
    };
    if (htmlStore) return thenValue(htmlStore.saveReportHtml(id, html), () => entry);
    ensureDir();
    fs.writeFileSync(path.join(dir, id + '.html'), html, 'utf8');
    return entry;
  }

  function archive(store, opts) {
    return thenValue(prepareEntry(store, opts), entry => thenValue(metaRepo.put('reports', entry), () => entry));
  }

  async function list() {
    const items = await metaRepo.list('reports');
    items.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return items;
  }

  function readHtml(id) {
    const safe = String(id).replace(/[^a-f0-9]/g, '');
    if (!safe) return null;
    if (htmlStore) return htmlStore.loadReportHtml(safe);
    const file = path.join(dir, safe + '.html');
    try { return fs.readFileSync(file, 'utf8'); } catch (e) { return null; }
  }

  // AA-1b 已有 PG 索引，正文可能只在某一副本。该副本带旧卷启动时按索引补传。
  async function importLocalHtml() {
    if (!htmlStore) return 0;
    let files;
    try { files = await fs.promises.readdir(dir, { withFileTypes: true }); }
    catch (e) { if (e.code === 'ENOENT') return 0; throw e; }
    const reports = files.filter(file => file.isFile() && /^[a-f0-9]{12}\.html$/.test(file.name));
    if (!reports.length) return 0;
    const existing = await htmlStore.listReportIds();
    let count = 0;
    for (const file of reports) {
      const id = file.name.slice(0, -5);
      if (existing.has(id) || !await metaRepo.get('reports', id)) continue;
      const html = await fs.promises.readFile(path.join(dir, file.name));
      if (await htmlStore.importReportHtml(id, html)) count++;
    }
    return count;
  }

  function remove(id) {
    const safe = String(id).replace(/[^a-f0-9]/g, '');
    if (!safe) return true;
    if (htmlStore) {
      // 先撤索引。DELETE 失败可用同一 id 重试，期间两台副本都不再提供这份 HTML。
      return thenValue(metaRepo.delete('reports', safe), () => thenValue(htmlStore.deleteReportHtml(safe), () => true));
    }
    const file = path.join(dir, safe + '.html');
    if (fs.existsSync(file)) fs.unlinkSync(file);
    return thenValue(metaRepo.delete('reports', safe), () => true);
  }

  return { archive, prepareEntry, list, readHtml, remove, setRoot, importLocalHtml };
}

module.exports = { createArchive };
