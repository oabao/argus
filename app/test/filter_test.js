// test/filter_test.js —— v2.9.0 文件过滤（跳过目录 / 跳过非代码文档）测试
// 纯函数（parseSkipDirs/matchSkipDir/isNonCodePath/filterFiles/skipNote）
// + detector.deriveFiles（diffText 直通）与 explainer.deriveFiles（真实临时 git 仓库）集成。
// node test/filter_test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { parseSkipDirs, matchSkipDir, isNonCodePath, filterFiles, skipNote } = require('../src/core/pathfilter');
const { createDetector } = require('../src/engine/detector');
const { createExplainer } = require('../src/engine/explainer');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' —— ' + extra : '')); }
}

// ---- 造 diff 文本：代码 2 文件 + docs 目录 1 文件 + 根目录 md 1 文件 ----
const DIFF = [
  'diff --git a/src/a.js b/src/a.js',
  '--- a/src/a.js',
  '+++ b/src/a.js',
  '@@ -1,2 +1,2 @@',
  '-const x = 1;',
  '+const x = 2;',
  ' keep();',
  'diff --git a/src/b.ts b/src/b.ts',
  '--- a/src/b.ts',
  '+++ b/src/b.ts',
  '@@ -1,2 +1,2 @@',
  '-export const y = 1;',
  '+export const y = 2;',
  ' keep2();',
  'diff --git a/docs/guide.md b/docs/guide.md',
  '--- a/docs/guide.md',
  '+++ b/docs/guide.md',
  '@@ -1,2 +1,2 @@',
  '-old doc',
  '+new doc',
  ' tail',
  'diff --git a/README.md b/README.md',
  '--- a/README.md',
  '+++ b/README.md',
  '@@ -1,2 +1,2 @@',
  '-v1',
  '+v2',
  ' end',
  ''
].join('\n');

const queueMock = { on() {} };
const detector = createDetector({ artifacts: null, llm: null, kb: null, queue: queueMock, rules: null, agent: null });
const explainer = createExplainer({ artifacts: null, llm: { loadSettings: () => ({}) }, kb: null, agent: null, queue: queueMock });

(async () => {
  console.log('文件过滤测试（v2.9.0）');

  // ---- parseSkipDirs ----
  ok('parseSkipDirs：逗号/空格/换行分隔', JSON.stringify(parseSkipDirs('docs, vendor/lib\nassets img')) === JSON.stringify(['docs', 'vendor/lib', 'assets', 'img']));
  ok('parseSkipDirs：去首尾斜杠与空项', JSON.stringify(parseSkipDirs('/docs/ ,, /vendor/')) === JSON.stringify(['docs', 'vendor']));
  ok('parseSkipDirs：拒绝 .. 与 .', JSON.stringify(parseSkipDirs('../etc, ., docs/../x, ok')) === JSON.stringify(['ok']));
  ok('parseSkipDirs：数组输入直接去重', JSON.stringify(parseSkipDirs(['docs', 'docs', 'a/b'])) === JSON.stringify(['docs', 'a/b']));
  ok('parseSkipDirs：非数组非字符串兜底为空', JSON.stringify(parseSkipDirs(42)) === JSON.stringify([]));

  // ---- matchSkipDir ----
  ok('matchSkipDir：前缀命中并返回目录', matchSkipDir('docs/guide.md', ['docs']) === 'docs');
  ok('matchSkipDir：多级前缀', matchSkipDir('vendor/lib/x.js', ['vendor/lib']) === 'vendor/lib');
  ok('matchSkipDir：边界不错配（docs2 不被 docs 命中）', matchSkipDir('docs2/a.md', ['docs']) === null);
  ok('matchSkipDir：文件本身等于目录名也命中', matchSkipDir('docs', ['docs']) === 'docs');

  // ---- isNonCodePath ----
  ok('isNonCodePath：md/png/pdf/zip 命中', ['a.md', 'x/y.PNG', 'doc.pdf', 'pack.tar.gz'.replace('tar.gz', 'zip'), 'f.woff2'].every(isNonCodePath));
  ok('isNonCodePath：js/ts/py/vue 不命中', ['a.js', 'b.ts', 'c.py', 'd.vue', 'Makefile'].every(p => !isNonCodePath(p)));

  // ---- filterFiles + skipNote ----
  const files = [{ path: 'src/a.js' }, { path: 'docs/guide.md' }, { path: 'README.md' }, { path: 'img/logo.png' }];
  const fr = filterFiles(files, { skipDirs: ['docs'], skipNonCode: true });
  ok('filterFiles：目录 + 非代码混合过滤', fr.files.length === 1 && fr.files[0].path === 'src/a.js' && fr.skipped.length === 3);
  ok('filterFiles：reason 标注正确', fr.skipped.find(s => s.path === 'docs/guide.md').reason === 'dir' &&
    fr.skipped.filter(s => s.reason === 'noncode').length === 2);
  ok('filterFiles：不过滤时原样返回', filterFiles(files, {}).files.length === 4);
  ok('skipNote：计数与分类', skipNote(fr.skipped) === '按过滤规则跳过 3 个文件（目录过滤 1 个、非代码文档 2 个）', skipNote(fr.skipped));

  // ---- detector.deriveFiles 集成（diffText 直通，无需 git）----
  const lines = [];
  const ctx = { report: l => lines.push(l) };
  const f0 = detector.deriveFiles({ diffText: DIFF }, ctx);
  ok('引擎（检查）：无过滤参数时 4 个文件全保留', f0.length === 4, String(f0.length));
  const f1 = detector.deriveFiles({ diffText: DIFF, skipDirs: ['docs'], skipNonCode: true }, ctx);
  ok('引擎（检查）：目录+非代码过滤后只剩代码文件', f1.length === 2 && f1.every(f => /\.(js|ts)$/.test(f.path)),
    f1.map(f => f.path).join(','));
  ok('引擎（检查）：进度里交代跳过计数', lines.some(l => l.includes('按过滤规则跳过 2 个文件')), lines.join(' | '));
  const f2 = detector.deriveFiles({ diffText: DIFF, skipDirs: ['docs'] }, ctx);
  ok('引擎（检查）：仅目录过滤时根目录 md 保留', f2.length === 3 && f2.some(f => f.path === 'README.md'));
  const f3 = detector.deriveFiles({ diffText: DIFF, skipDirs: ['src', 'docs'], skipNonCode: true }, ctx);
  ok('引擎（检查）：全部过滤完 = 空列表', f3.length === 0);

  // ---- explainer.deriveFiles 集成（真实临时 git 仓库）----
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'filter-test-'));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  const sh = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  sh(['init', '-q', '-b', 'main']);
  sh(['config', 'user.email', 't@t']); sh(['config', 'user.name', 't']);
  fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'a.js'), 'x = 1\n');
  fs.writeFileSync(path.join(repo, 'docs', 'g.md'), 'doc v1\n');
  fs.writeFileSync(path.join(repo, 'README.md'), 'readme v1\n');
  sh(['add', '.']); sh(['commit', '-qm', 'init']);
  sh(['checkout', '-qb', 'feat']);
  fs.writeFileSync(path.join(repo, 'a.js'), 'x = 2\n');
  fs.writeFileSync(path.join(repo, 'docs', 'g.md'), 'doc v2\n');
  fs.writeFileSync(path.join(repo, 'README.md'), 'readme v2\n');
  sh(['add', '.']); sh(['commit', '-qm', 'change']);

  const e0 = explainer.deriveFiles({ repo, base: 'main', target: 'feat' }, ctx);
  ok('引擎（说明）：无过滤参数时 3 个文件全保留', e0.length === 3, String(e0.length));
  const e1 = explainer.deriveFiles({ repo, base: 'main', target: 'feat', skipDirs: ['docs'], skipNonCode: true }, ctx);
  ok('引擎（说明）：过滤后只剩 a.js', e1.length === 1 && e1[0].path === 'a.js', e1.map(f => f.path).join(','));
  ok('引擎（说明）：过滤与 paths 叠加', explainer.deriveFiles({ repo, base: 'main', target: 'feat', paths: ['a.js', 'docs/g.md'], skipDirs: ['docs'] }, ctx).length === 1);

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n结果：${pass} 通过，${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常：', e); process.exit(1); });
