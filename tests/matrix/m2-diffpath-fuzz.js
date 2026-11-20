// tests/matrix/m2-diffpath-fuzz.js —— 路径属性测试（给 agent 执行）
//
// 目的：挡住 v2.15.18 那类「解析出的 path 是假路径」的漏网。历史上 4 个线上 bug 都是
// 「测试只覆盖默认值」漏掉的，所以这里不做「断言几个写死的样本」，而是：
//   随机生成路径 → 造真实 git 仓库 → 取 diff 原文 → parseUnifiedDiff → 断言
//   「解析出的每个 path 都能在真实仓库里被 `git diff HEAD...feature -- <path>` 回取到内容」。
// 最后一条正是前端「加载差异」按钮做的事：path 假了 → git 匹配不到 → 占位块永远「加载中…」，
// 看起来就是「点了没反应」。
//
// 属性（对每个随机样本都成立）：
//   P1 解析出的 path 集合 == 造仓库时用的真实 path 集合（顺带覆盖「不带 b/ 前缀」「不该有空格」）
//   P2 每个解析出的 path 都能 `git diff HEAD...feature -- <path>` 取到非空内容
// 定向用例（不是随机的，专挑历史事故形态）：
//   D1 重命名两侧都含 db/        （v2.15.18 的原始形态）
//   D2 删除文件 +++ /dev/null    （path 不能被清空）
//   D3 引号包裹的含空格路径
//   D4 db/ + 空格 同时出现
//   Z2 默认 core.quotepath=true 时中文路径的八进制转义必须被还原（原 GAP-1，v2.15.19 修复后翻成正例）
//
// 随机种子固定（0x5EED_A17），样本可复现：同一个种子永远生成同样的 60 组。
// 运行：node tests/matrix/m2-diffpath-fuzz.js    结尾输出「结果：N 通过，M 失败」
'use strict';
const fs = require('fs');
const path = require('path');
const { createRunner, makeRepo, run } = require('../lib/harness');
const { parseUnifiedDiff } = require('../../app/src/core/diffparse');

const R = createRunner('m2 路径属性测试（随机 60 组 + 定向）');
R.begin();

// git 需要有作者身份；只影响测试自己造的临时仓库
const GIT_ENV = {
  GIT_AUTHOR_NAME: 'qa', GIT_AUTHOR_EMAIL: 'qa@t',
  GIT_COMMITTER_NAME: 'qa', GIT_COMMITTER_EMAIL: 'qa@t'
};
const SAMPLES = 60;
const SEED = 0x5EEDA17;

// ---------- 可复现的伪随机 ----------
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(SEED);
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];

// 目录池：**以 b 结尾**的目录（db/lib/web/job/abi）是 v2.15.18 的必现条件；
// 'a' / 'b' 让路径长得像 diff 头里的 a/ b/ 前缀（对抗解析器）；含空格与中文的目录也在里面。
const DIRS = [
  'db', 'lib', 'web', 'job', 'abi',                 // 以 b 结尾（旧解析器在这里吃字符）
  'a', 'b',                                         // 看起来像 a/ b/ 前缀
  'src', 'core', 'ui',
  'backend/onnx/db', 'deep/nest/lib',               // 多层
  'dir with space', '目录 中文',                     // 空格 / 中文
  'pkg_v1.2', 'tests-unit'
];
const NAMES = [
  'mod.py', 'og_batches.py', 'x.py', 'lib.py',      // 普通 + 自身含 b/ 的观感
  'a b.py', 'db file.py',                           // 含空格
  '数据.py', '表 单.py',                             // 中文 / 中文+空格
  'b.js', 'web.ts', 'job-runner.js',                // 带 b 的名字
  'na-me_1.2.txt', 'empty.py'
];

function randomPath() {
  const depth = 1 + Math.floor(rnd() * 2);          // 1~2 层目录
  const parts = [];
  for (let i = 0; i < depth; i++) parts.push(pick(DIRS));
  parts.push(pick(NAMES));
  return parts.join('/');
}

function makeSample() {
  const n = 1 + Math.floor(rnd() * 3);              // 每个仓库 1~3 个文件
  const paths = [];
  let guard = 0;
  while (paths.length < n && guard++ < 40) {
    const p = randomPath();
    if (!paths.includes(p)) paths.push(p);
  }
  const base = {}, change = {};
  for (const p of paths) {
    base[p] = 'line one\nline two\nline three\n';
    change[p] = 'line one\nline two CHANGED\nline three\nline four\n' + (rnd() < 0.5 ? 'extra\n' : '');
  }
  return { paths, base, change };
}

// 测试自己的小工具：git 调用失败要能看见，不要静默
function git(dir, args) {
  return run('git', args, { cwd: dir, env: GIT_ENV });
}
function setQuotepathOff(dir) {
  // 让 git 输出原始 UTF-8（不把非 ASCII 转成 \346 之类）。
  // 这一条只影响**测试造的临时仓库**：目的是把「路径解析」这个属性与「C 风格转义还原」
  // 这个独立缺陷隔离开；后者由 Z2 用例单独断言（见文件末尾「中文路径」一节）。
  git(dir, ['config', 'core.quotepath', 'false']);
}
function diffOf(dir, range) {
  const r = git(dir, ['diff', range]);
  return { code: r.code, text: r.out || '' };
}
function roundtrip(dir, p) {
  // 前端「加载差异」按钮的行为：拿 path 去 git diff 取该文件的改动
  const r = git(dir, ['diff', 'HEAD...feature', '--', p]);
  return (r.out || '').length;
}
const sameSet = (a, b) => a.length === b.length && JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const short = (s, n) => String(s == null ? '' : s).slice(0, n || 240).replace(/\n/g, '⏎');

// ---------- 1) 随机属性测试 ----------
let coverage = { dirEndsB: 0, space: 0, nonAscii: 0, looksLikePrefix: 0 };

for (let i = 1; i <= SAMPLES; i++) {
  const s = makeSample();
  const repo = makeRepo(s.base, { change: { files: s.change } });
  try {
    setQuotepathOff(repo.dir);
    const d = diffOf(repo.dir, 'main...feature');
    if (d.code !== 0 || !d.text) {
      R.skipCase(`#${i} 造样本失败`, 'git diff 退出码 ' + d.code + '：' + short(d.text));
      continue;
    }
    const files = parseUnifiedDiff(d.text);
    const got = files.map(f => f.path);
    // P1：解析出的 path 必须就是真实 path（等价于「没有 b/ 前缀」「没有多出来的空格」）
    R.check(`#${i} P1 解析路径 == 真实路径（${got.length}/${s.paths.length}）`,
      sameSet(got, s.paths),
      sameSet(got, s.paths) ? '' : { want: s.paths, got });
    // P2：每个 path 都能被 git 回取到内容（「加载差异」的判据）
    const miss = got.filter(p => roundtrip(repo.dir, p) === 0);
    R.check(`#${i} P2 每个 path 都能 git diff -- <path> 取回（${got.length} 个）`,
      got.length > 0 && miss.length === 0,
      miss.length ? { 取不回: miss.slice(0, 3), 原文: short(d.text, 200) } : '');
    // 覆盖率统计：证明这批样本真的覆盖了各个维度（否则就是「只测默认值」）
    for (const p of s.paths) {
      if (/(^|\/)(db|lib|web|job|abi)\//.test(p)) coverage.dirEndsB++;
      if (/\s/.test(p)) coverage.space++;
      if (/[^\x00-\x7F]/.test(p)) coverage.nonAscii++;
      if (/^[ab]\//.test(p)) coverage.looksLikePrefix++;
    }
  } finally {
    repo.rm();
  }
}

// ---------- 2) 定向用例（历史事故形态） ----------
function buildDirectedRepo() {
  const base = {
    // 8 行、feature 只改 1 行 → 相似度 90%，保证 git 真的按「重命名」输出（小文件容易掉到 50% 以下）
    'src/db/old_name.py': 'def old():\n    a = 1\n    b = 2\n    c = 3\n    d = 4\n    e = 5\n    f = 6\n    g = 7\n    return a + b + c + d + e + f + g\n',
    'src/deleted.py': 'def gone():\n    return 1\n',
    'a b.py': 'def spaced():\n    return 1\n',
    'db/my file.py': 'def db_spaced():\n    return 2\n'
  };
  const repo = makeRepo(base);
  const ok = (args) => {
    const r = git(repo.dir, args);
    if (r.code !== 0) throw new Error('git ' + args.join(' ') + ' 失败：' + short(r.out, 200));
    return r.out;
  };
  ok(['checkout', '-q', '-b', 'feature']);
  // 重命名：两侧都含 db/（v2.15.18 的原始形态），同时改 1 行 → 保留 R 状态且带 hunk
  fs.mkdirSync(path.join(repo.dir, 'lib/db'), { recursive: true });   // git mv 不会自己建目标目录
  ok(['mv', 'src/db/old_name.py', 'lib/db/new_name.py']);
  fs.writeFileSync(path.join(repo.dir, 'lib/db/new_name.py'),
    'def old():\n    a = 100\n    b = 2\n    c = 3\n    d = 4\n    e = 5\n    f = 6\n    g = 7\n    return a + b + c + d + e + f + g\n');
  fs.writeFileSync(path.join(repo.dir, 'a b.py'), 'def spaced():\n    return 42\n');
  fs.writeFileSync(path.join(repo.dir, 'db/my file.py'), 'def db_spaced():\n    return 7\n');
  ok(['rm', '-q', 'src/deleted.py']);
  ok(['add', '-A']);
  ok(['commit', '-q', '-m', 'feature']);
  ok(['checkout', '-q', 'main']);
  setQuotepathOff(repo.dir);
  return repo;
}

{
  const repo = buildDirectedRepo();
  try {
    const d = diffOf(repo.dir, 'main...feature');
    R.check('D0 定向仓库的 git diff 非空', d.code === 0 && d.text.length > 0, short(d.text));
    const files = parseUnifiedDiff(d.text);
    const byPath = {};
    for (const f of files) byPath[f.path] = f;

    // D1 重命名两侧都含 db/
    const ren = byPath['lib/db/new_name.py'];
    R.check('D1 重命名（两侧都含 db/）：path === lib/db/new_name.py', !!ren,
      { 实际: files.map(f => f.path) });
    R.check('D1 重命名：status=R、oldPath 保留 src/db/old_name.py、且带 hunk',
      !!ren && ren.status === 'R' && ren.oldPath === 'src/db/old_name.py' && ren.hunks.length > 0,
      ren ? { status: ren.status, oldPath: ren.oldPath, hunks: ren.hunks.length } : '');
    R.check('D1 重命名：用解析出的 path 能取回内容', roundtrip(repo.dir, 'lib/db/new_name.py') > 0, '');

    // D2 删除文件（+++ /dev/null）：path 不能被清空
    const del = byPath['src/deleted.py'];
    R.check('D2 删除文件（+++ /dev/null）：path 仍是 src/deleted.py、status=D', !!del && del.status === 'D',
      { 实际: files.map(f => f.path + ':' + f.status) });
    R.check('D2 删除文件：path 没有被清空，且能取回删除前后的 diff',
      !!del && del.path !== '' && roundtrip(repo.dir, 'src/deleted.py') > 0, del ? del.path : '');
    R.check('D2 没有任何文件退化成空 path / /dev/null',
      files.every(f => f.path && f.path !== '/dev/null' && f.path !== 'a' && f.path !== 'b'),
      files.map(f => f.path));

    // D3 引号包裹的含空格路径
    R.check('D3 含空格路径：path 精确等于 a b.py（无引号、无转义、无多余空格）', !!byPath['a b.py'],
      { 实际: files.map(f => f.path) });
    R.check('D3 含空格路径：能取回内容', roundtrip(repo.dir, 'a b.py') > 0, '');

    // D4 db/ 与空格同时出现
    R.check('D4 db/ + 空格：path 精确等于 db/my file.py', !!byPath['db/my file.py'],
      { 实际: files.map(f => f.path) });
    R.check('D4 db/ + 空格：能取回内容', roundtrip(repo.dir, 'db/my file.py') > 0, '');

    // 反向断言：解析结果里不该出现引号/八进制残渣
    const dirty = files.map(f => f.path).filter(p => /["\\]|\\[0-7]{3}/.test(p));
    R.check('D5 解析出的 path 不含引号或八进制残渣', dirty.length === 0, dirty);
  } finally {
    repo.rm();
  }
}

// ---------- 3) 中文路径：quotepath 两种配置都必须解析成真实路径 ----------
{
  const base = { 'db/数据.py': 'a = 1\nb = 2\n' };
  const chg = { 'db/数据.py': 'a = 1\nb = 99\n' };

  // 正例：仓库配置 quotepath=false（等价于随机样本用的口径）→ 中文 path 必须原样解析
  const r1 = makeRepo(base, { change: { files: chg } });
  try {
    setQuotepathOff(r1.dir);
    const f1 = parseUnifiedDiff(diffOf(r1.dir, 'main...feature').text);
    R.check('Z1 中文路径（quotepath=false）：path 精确等于 db/数据.py',
      f1.length === 1 && f1[0].path === 'db/数据.py', f1.map(f => f.path));
    R.check('Z1 中文路径（quotepath=false）：能取回内容', f1.length === 1 && roundtrip(r1.dir, f1[0].path) > 0, '');
  } finally {
    r1.rm();
  }

  // Z2（原 GAP-1，v2.15.19 已修）：git 默认 core.quotepath=true，非 ASCII 会写成
  // "\346\225\260" 这种 C 风格八进制字节转义。旧解析器只做 `\\(.)`，把 "\346" 变成 "346"，
  // path 成了 "db/346225260346215256.py" → 与 v2.15.18 同一种后果（/api/files 匹配不到 →
  // 「加载差异」永远转圈）。现在 unquotePath 按字节累加再 UTF-8 解回，断言翻成**精确相等**。
  const r2 = makeRepo(base, { change: { files: chg } });
  try {
    const got = parseUnifiedDiff(diffOf(r2.dir, 'main...feature').text);
    const p = got.length ? got[0].path : '';
    R.check('Z2 中文路径（默认 core.quotepath=true，八进制转义）：path 精确等于 db/数据.py',
      p === 'db/数据.py', { 实际: p });
    R.check('Z2 中文路径（默认 quotepath）：用该 path 能取回 diff（点了能加载出来）',
      p === 'db/数据.py' && roundtrip(r2.dir, p) > 0, '回取长度 ' + (p ? roundtrip(r2.dir, p) : 0));
  } finally {
    r2.rm();
  }
}

// ---------- 4) 覆盖度自检：样本真的盖到了各个维度吗？ ----------
const MIN = 5;
R.check(`C1 样本覆盖「以 b 结尾的目录」≥${MIN} 次（db/lib/web/job/abi）`, coverage.dirEndsB >= MIN, coverage);
R.check(`C2 样本覆盖「含空格路径」≥${MIN} 次`, coverage.space >= MIN, coverage);
R.check(`C3 样本覆盖「含中文路径」≥${MIN} 次`, coverage.nonAscii >= MIN, coverage);
R.check(`C4 样本覆盖「路径以 a/ 或 b/ 开头」≥${MIN} 次`, coverage.looksLikePrefix >= MIN, coverage);

process.exit(R.done() ? 1 : 0);
