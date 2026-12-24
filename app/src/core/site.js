// core/site.js —— 站点工作目录（v2.5）
// 把「站点工作目录」（产物/知识库/账号/报告的存放处）和「代码仓库路径」两个概念分开：
//   - 站点工作目录在首次启动时由用户选一次（前端引导），之后持久化、不再询问；
//   - Git 来源克隆代码时可以省略代码存放目录，缺省落到站点工作目录下的 repos/。
// 引导指针固定写在「默认 data 目录」里（ROOT/data/site.json），它只记录真正的 dataDir 在哪；
// 真正的 dataDir 里也写一份 site.json，便于用户把整个目录搬走后仍能被识别。
// 注意：全部同步实现（server.js 启动时同步读取）。
'use strict';
const fs = require('fs');
const path = require('path');

// 项目根（src/core/site.js → 上两级 = app 根）
const ROOT = path.join(__dirname, '..', '..');

function defaultDataDir() {
  if (!process.env.ARGUS_DATA_DIR) return path.join(ROOT, 'data');
  const dir = path.resolve(process.env.ARGUS_DATA_DIR);
  const pub = path.join(ROOT, 'public');
  if (dir === pub || dir.startsWith(pub + path.sep)) throw new Error('ARGUS_DATA_DIR 不能位于 public 目录内');
  return dir;
}

function pointerFile() { return path.join(defaultDataDir(), 'site.json'); }

// 读站点配置：优先读默认 data 目录里的指针；指针缺失时兜底读「当前目录自带的 site.json」不可行
// （启动时还不知道当前目录在哪），所以只读指针。返回 {dataDir, codeDir, createdAt} | null。
function readSite() {
  if (process.env.ARGUS_DATA_DIR) return { dataDir: defaultDataDir(), codeDir: null, createdAt: null };
  try {
    const obj = JSON.parse(fs.readFileSync(pointerFile(), 'utf8'));
    if (obj && obj.dataDir && typeof obj.dataDir === 'string') {
      return {
        dataDir: obj.dataDir,
        codeDir: obj.codeDir || null,
        createdAt: obj.createdAt || null
      };
    }
    return null;
  } catch (e) {
    return null; // 没配置过（或文件损坏）→ 未初始化状态
  }
}

// 写站点配置：默认 data 目录（指针）+ 真正的 dataDir（自我标识）两处都写，原子写防半截。
function writeSite(obj) {
  if (process.env.ARGUS_DATA_DIR) throw new Error('站点工作目录已由 ARGUS_DATA_DIR 指定');
  const data = {
    dataDir: String(obj && obj.dataDir || ''),
    codeDir: obj && obj.codeDir ? String(obj.codeDir) : null,
    createdAt: (obj && obj.createdAt) || new Date().toISOString()
  };
  if (!data.dataDir) throw new Error('writeSite: 缺少 dataDir');
  const body = JSON.stringify(data, null, 2) + '\n';
  // 1) 指针（默认 data 目录）
  fs.mkdirSync(defaultDataDir(), { recursive: true });
  writeAtomic(pointerFile(), body);
  // 2) 真正的 dataDir 里也放一份（用户整体搬走目录后仍能识别）
  try {
    fs.mkdirSync(data.dataDir, { recursive: true });
    writeAtomic(path.join(data.dataDir, 'site.json'), body);
  } catch (e) { /* 目标目录不可写时指针已生效，不阻断 */ }
  return data;
}

function writeAtomic(file, body) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, body, 'utf8');
  fs.renameSync(tmp, file);
}

// 递归拷贝（迁移用）：只拷贝、绝不删除/覆盖语义之外的任何内容；
// 目标已存在的文件会被同名覆盖（迁移只发生在「目标目录为空」的前提下，实际不会命中）。
function copyTree(src, dest) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const name of fs.readdirSync(src)) {
      copyTree(path.join(src, name), path.join(dest, name));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

// 迁移时需要带走的站点内容（reviews / kb / meta / reports / 根级配置文件 / GitLab 凭据主密钥）
const MIGRATE_ENTRIES = ['reviews', 'kb', 'meta', 'reports', 'settings.json', 'rules.json', 'users.json', 'gitlab-secrets.key'];

// 旧 data 目录里是否有可迁移的内容
function hasMigratable(dataDir, entries = MIGRATE_ENTRIES) {
  return entries.some(n => {
    try { return fs.existsSync(path.join(dataDir, n)); } catch (e) { return false; }
  });
}

// 把旧 data 目录里的站点内容拷贝到新目录（不删除旧目录里的任何东西）
function migrateData(oldDataDir, newDataDir, entries = MIGRATE_ENTRIES) {
  for (const name of entries) {
    const src = path.join(oldDataDir, name);
    if (fs.existsSync(src)) copyTree(src, path.join(newDataDir, name));
  }
}

module.exports = { readSite, writeSite, defaultDataDir, copyTree, hasMigratable, migrateData, MIGRATE_ENTRIES };
