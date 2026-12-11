// engine/rules.js —— M4 评审规则库：内置检查维度开关 + 团队自定义规则，注入 Detector 提示词
// 存储：data/rules.json（零依赖本地 JSON；团队/企业模式可换 PG，接口不变）
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// 与 contract.CATEGORIES 对齐的内置维度（enabled=false 时从提示词里剔除该维度）
const DEFAULT_CATEGORIES = [
  { id: 'bug', enabled: true, note: '逻辑/边界/空值/错误处理' },
  { id: 'security', enabled: true, note: '注入/越权/密钥泄露' },
  { id: 'concurrency', enabled: true, note: '竞态/锁/并发安全' },
  { id: 'performance', enabled: true, note: 'N+1/循环重活/无界内存' },
  { id: 'design', enabled: true, note: '职责混乱/破坏抽象' },
  { id: 'test-missing', enabled: true, note: '改动无测试覆盖' },
  { id: 'style', enabled: false, note: '仅当会误导维护者时才报' }
];

function createRules(dataDir) {
  let file = path.join(dataDir, 'rules.json');

  // v2.5：站点工作目录热切换 —— 重算规则文件路径并确保目录存在
  function setRoot(newDataDir) {
    dataDir = newDataDir;
    file = path.join(newDataDir, 'rules.json');
    fs.mkdirSync(newDataDir, { recursive: true });
  }

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      // 向后兼容/自愈：缺失的内置维度补上，未知字段剔除
      const byId = new Map((raw.categories || []).map(c => [c.id, c]));
      const categories = DEFAULT_CATEGORIES.map(d => {
        const saved = byId.get(d.id);
        return saved ? { id: d.id, enabled: saved.enabled !== false, note: d.note } : { ...d };
      });
      const custom = (raw.custom || [])
        .filter(r => r && r.id && String(r.name || '').trim())
        .map(r => ({
          id: String(r.id).slice(0, 40),
          name: String(r.name).slice(0, 80),
          content: String(r.content || '').slice(0, 2000),
          enabled: r.enabled !== false
        }));
      return { categories, custom };
    } catch (e) {
      return { categories: DEFAULT_CATEGORIES.map(d => ({ ...d })), custom: [] };
    }
  }

  function save(next) {
    const cur = load();
    const categories = DEFAULT_CATEGORIES.map(d => {
      const hit = (next.categories || []).find(c => c.id === d.id);
      return { id: d.id, enabled: hit ? hit.enabled !== false : d.enabled, note: d.note };
    });
    const custom = (next.custom || [])
      .filter(r => r && String(r.name || '').trim() && String(r.content || '').trim())
      .map(r => ({
        id: r.id || crypto.randomBytes(5).toString('hex'),
        name: String(r.name).slice(0, 80),
        content: String(r.content).slice(0, 2000),
        enabled: r.enabled !== false
      }));
    const data = { categories, custom, updatedAt: new Date().toISOString() };
    const tmp = file + '.' + crypto.randomUUID() + '.tmp';
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return data;
  }

  // 注入 Detector 系统提示词的规则块：启用维度 + 启用的自定义规则
  function buildRulesBlock() {
    const { categories, custom } = load();
    const enabledCats = categories.filter(c => c.enabled);
    if (!enabledCats.length && !custom.some(c => c.enabled)) return '';
    const L = ['\n【本次评审的团队规则库】'];
    if (enabledCats.length) {
      L.push('启用的检查维度（未列出的维度不要报告）：' +
        enabledCats.map(c => `${c.id}（${c.note}）`).join('、') + '。');
    } else {
      L.push('内置检查维度全部停用，只按下方自定义规则检查。');
    }
    const rules = custom.filter(c => c.enabled);
    for (const r of rules) L.push(`- 自定义规则「${r.name}」：${r.content}`);
    if (!enabledCats.length && !rules.length) return '';
    return L.join('\n');
  }

  function deleteCustom(id) {
    const cur = load();
    return save({ categories: cur.categories, custom: cur.custom.filter(c => c.id !== id) });
  }

  return { load, save, deleteCustom, buildRulesBlock, setRoot, DEFAULT_CATEGORIES };
}

module.exports = { createRules };
