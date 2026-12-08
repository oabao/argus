// tests/checks/c61-g4-quote-path.js —— 发版闸门 g4 的「中文路径」回归用例
//
// 真实事故（v2.34.1）：提交 `docs/已知问题与待办-v2.34.1.md`（全中文名）后跑闸门：
//   ✗ 报告对应的代码没有被后续改动（允许只改报告/脚本/文档）
//      —— 报告 ccaa72d → HEAD 973e8f7 之间改了："docs/\345\267\262\347\237\245\351\227\256..."
// 而 docs/ 明明在白名单里。根因不是正则，是**路径还没走到正则就已经变形了**：
// `git diff --name-only` 默认 core.quotePath=true，非 ASCII 路径被转义成八进制 + 双引号包裹，
// 于是 `ALLOW.test('"docs/\\345..."')` 为 false。
//
// 所以这里**不测「正则能不能匹配中文字符串」** —— 那种测试改前改后都绿，等于没守。
// 而是造一个真实临时 git 仓库，把 g4 里真正那段取路径的代码（changedFilesBetween）跑一遍，
// 断言它拿到的是**未转义**的形式，再喂给 g4 真正那一份 ALLOW（require 过来，不复制正则）。
//
// 覆盖点：
//   QP-01 现场重现：不加 -c 时 git 给的确实是 "docs/\345..." 转义形式（事故报告的原文）
//   QP-02 现场重现：那串转义喂给 ALLOW 会被拦（= 只改了文档却报「代码被改动」）
//   QP-03 修复后：changedFilesBetween 还原出中文原名（无引号、无八进制）
//   QP-04 修复后：9 条改动一个不少、一个不多地还原
//   QP-05 正向：docs/已知问题.md 放行
//   QP-06 反向：app/src/引擎.js（中文名的源码）**不**放行 —— 证明不是「含中文就放过」
//   QP-07 反向：docs/子目录/任意中文.md 放行（^docs\/ 匹配任意层级）
//   QP-08 边角：docs/带"引号".md —— quotePath=false 也仍会被 git 加引号，靠 unquoteGitPath 兜住
//   QP-09 边角：docs/中文空格 名.md 放行（带空格的路径不会被引号包住，trim 不许吃掉它）
//   QP-10 记忆文档：.workbuddy/日志.md 放行，但 .workbuddy/开关.js 不放行（规则没被放宽）
//   QP-11 整条链路：9 个改动里被拦的恰好是那 3 个代码文件（不多不少）
//   QP-12 unquoteGitPath 对正常路径是恒等（不会把中文路径改坏）
//   QP-13 无改动时返回空数组（from === to 不炸）
//   QP-14 `-c` 本身在 diff 之前生效（不经 unquoteGitPath 兜底时原始输出就是中文）
'use strict';
const H = require('../lib/harness');

// require 守卫本身：g4 已加 `if (require.main === module)` 守卫，被 require 时不会跑 main、
// 不会 process.exit。拿到的就是生产环境用的**同一份**规则与取路径逻辑。
const g4 = require('../guards/g4-release-gate.js');

const R = H.createRunner('c61 发版闸门：中文路径（core.quotePath）');
R.begin();

const { run, makeRepo } = H;
const ALLOW = g4.ALLOW;
const changedFilesBetween = g4.changedFilesBetween;
const unquoteGitPath = g4.unquoteGitPath;

R.check('g4 的规则与取路径逻辑可被 require 取到（用例不复制正则，避免两处漂移）',
  ALLOW instanceof RegExp && typeof changedFilesBetween === 'function' && typeof unquoteGitPath === 'function',
  JSON.stringify({ ALLOW: String(ALLOW), cb: typeof changedFilesBetween, uq: typeof unquoteGitPath }));

// 9 个文件一次改全：文档（中文名 / 子目录 / 带空格 / 带引号）、源码（中文名 / 英文名）、
// 项目记忆（.md 该放行、.js 必须拦）。
const BASE = {
  'README.md': 'base\n',
  'docs/已知问题.md': 'base\n',
  'docs/子目录/任意中文.md': 'base\n',
  'docs/中文空格 名.md': 'base\n',
  'docs/带"引号".md': 'base\n',
  'app/src/引擎.js': 'base\n',
  'app/src/server.js': 'base\n',
  '.workbuddy/日志.md': 'base\n',
  '.workbuddy/开关.js': 'base\n'
};
const CHANGE = Object.fromEntries(Object.keys(BASE).map(k => [k, 'changed\n']));
const repo = makeRepo(BASE, { change: { files: CHANGE } });

const SHOULD_PASS = ['docs/已知问题.md', 'docs/子目录/任意中文.md', 'docs/中文空格 名.md',
  'docs/带"引号".md', 'README.md', '.workbuddy/日志.md'];
const SHOULD_FAIL = ['app/src/引擎.js', 'app/src/server.js', '.workbuddy/开关.js'];

try {
  // 把仓库级 core.quotePath 显式钉成 true —— 也就是「出问题的那个默认」。
  // 顺手证明：即使仓库自己写了 quotePath=true，`-c core.quotePath=false` 也能压住它。
  repo.git('config', 'core.quotePath', 'true');

  // ---------- QP-01 / QP-02：现场重现（不带 -c 的世界） ----------
  const rawLines = run('git', ['diff', '--name-only', 'main..feature'], { cwd: repo.dir }).out
    .split('\n').map(s => s.trim()).filter(Boolean);
  const rawDoc = rawLines.find(l => /\\[0-7]{3}/.test(l)) || '';
  R.check('QP-01 现场重现：不加 -c 时中文路径是 "docs/\\345..." 转义形式（就是事故报告的原文）',
    rawDoc.startsWith('"') && rawDoc.endsWith('"') && /\\[0-7]{3}/.test(rawDoc), rawDoc);
  R.check('QP-02 现场重现：那串转义喂给 ALLOW 会被拦（docs/ 白名单失效 = 只改文档却报「代码被改动」）',
    !!rawDoc && !ALLOW.test(rawDoc), rawDoc);

  // ---------- QP-03 / QP-04：修复后的真实取路径 ----------
  const got = changedFilesBetween('main', 'feature', { cwd: repo.dir });
  R.check('QP-03 修复后拿到中文原名：无包裹引号、无八进制转义',
    got.includes('docs/已知问题.md') &&
    !got.some(p => p.startsWith('"') || p.endsWith('"') || /\\[0-7]{3}/.test(p)),
    JSON.stringify(got));
  R.check('QP-04 9 条改动一个不少、一个不多地还原成原始文件名',
    JSON.stringify([...got].sort()) === JSON.stringify(Object.keys(BASE).sort()),
    JSON.stringify([...got].sort()));

  // ---------- QP-05 / QP-06 / QP-07：方向性（放行 vs 必须拦） ----------
  // 注意：这些断言喂的是**上一步真实取回来的路径**，不是手写字符串 —— 链路是真的。
  R.check('QP-05 正向：中文名文档 docs/已知问题.md 放行（本次事故的那条）',
    got.includes('docs/已知问题.md') && ALLOW.test('docs/已知问题.md'), 'docs/已知问题.md');
  R.check('QP-06 反向：中文名源码 app/src/引擎.js **不**放行（不是「含中文就放过」）',
    got.includes('app/src/引擎.js') && !ALLOW.test('app/src/引擎.js'), 'app/src/引擎.js');
  R.check('QP-07 反向：docs/子目录/任意中文.md 放行（^docs\\/ 匹配任意层级）',
    got.includes('docs/子目录/任意中文.md') && ALLOW.test('docs/子目录/任意中文.md'),
    'docs/子目录/任意中文.md');

  // ---------- QP-08 / QP-09：边角路径 ----------
  // quotePath=false 只关掉「非 ASCII 转义」；路径里含 `"` 时 git 仍会加引号（实测），
  // 所以这一条同时守住 unquoteGitPath() 这层兜底 —— 少了它，带引号的文档名又会误判。
  const rawQuote = run('git', ['-c', 'core.quotePath=false', 'diff', '--name-only', 'main..feature'],
    { cwd: repo.dir }).out.split('\n').map(s => s.trim()).filter(l => l.includes('引号'));
  R.check('QP-08 边角：docs/带"引号".md —— 关了 quotePath 后 git 仍加引号，已被 unquoteGitPath 还原并放行',
    rawQuote.length === 1 && rawQuote[0].startsWith('"') &&
    got.includes('docs/带"引号".md') && ALLOW.test('docs/带"引号".md'),
    JSON.stringify({ raw: rawQuote }));
  R.check('QP-09 边角：docs/中文空格 名.md 放行（空格不许被 trim 吃掉、也不该被引号包住）',
    got.includes('docs/中文空格 名.md') && ALLOW.test('docs/中文空格 名.md'),
    JSON.stringify(got.filter(p => p.startsWith('docs/中文'))));

  // ---------- QP-10：.workbuddy 的规则没被顺手放宽 ----------
  R.check('QP-10 .workbuddy/日志.md 放行，但 .workbuddy/开关.js 不放行（记忆目录只放文档）',
    ALLOW.test('.workbuddy/日志.md') && !ALLOW.test('.workbuddy/开关.js') &&
    got.includes('.workbuddy/日志.md') && got.includes('.workbuddy/开关.js'),
    JSON.stringify({ md: ALLOW.test('.workbuddy/日志.md'), js: ALLOW.test('.workbuddy/开关.js') }));

  // ---------- QP-11：整条链路（闸门真正算的那一步） ----------
  const bad = got.filter(p => !ALLOW.test(p)).sort();
  R.check('QP-11 整条链路：9 个改动里被拦的恰好是那 3 个代码文件（不多不少）',
    JSON.stringify(bad) === JSON.stringify(SHOULD_FAIL.slice().sort()), JSON.stringify(bad));
  const notPassed = SHOULD_PASS.filter(p => !got.includes(p) || !ALLOW.test(p));
  R.check('QP-11b 该放行的 6 个一个都没被误拦',
    notPassed.length === 0, JSON.stringify(notPassed));

  // ---------- QP-14：`-c` 本身必须在 `diff` 之前真的生效 ----------
  // 为什么单这一条：unquoteGitPath 是兜底层，**它会把转义也解开**，所以只看最终结果的话，
  // 删掉 `-c` 也不会变红 —— 那 `-c` 就成了「加了但没人守」的死代码。
  // 这里直接拿 g4 组装的那份参数跑一次原始 git，断言**不经任何还原**的输出就已经是中文。
  // 顺带把「-c 必须放 diff 之前」钉住：写到 diff 后面 git 会把它当 diff 自己的选项 → 直接报错。
  const args = g4.gitChangedArgs('main', 'feature');
  const rawByG4 = run('git', args, { cwd: repo.dir }).out.split('\n').map(s => s.trim()).filter(Boolean);
  R.check('QP-14a g4 的 git 参数里 -c core.quotePath=false 排在 diff 之前（global 选项必须在子命令前）',
    args[0] === '-c' && args[1] === 'core.quotePath=false' && args.indexOf('diff') > 1,
    JSON.stringify(args));
  R.check('QP-14b 用 g4 这份参数取的原始输出已是中文（不依赖 unquoteGitPath 兜底），且 9 条齐全',
    rawByG4.includes('docs/已知问题.md') &&
    !rawByG4.some(p => /\\[0-7]{3}/.test(p)) &&
    rawByG4.length === Object.keys(BASE).length,
    JSON.stringify(rawByG4));

  // ---------- QP-12：unquoteGitPath 不许把正常路径改坏 ----------
  R.check('QP-12 unquoteGitPath 对未加引号的路径是恒等（不会把中文/空格/front 斜杠弄坏）',
    unquoteGitPath('docs/已知问题.md') === 'docs/已知问题.md' &&
    unquoteGitPath('docs/中文空格 名.md') === 'docs/中文空格 名.md' &&
    unquoteGitPath('') === '' && unquoteGitPath('/dev/null') === '/dev/null' &&
    unquoteGitPath(null) === '',
    JSON.stringify([unquoteGitPath('docs/已知问题.md'), unquoteGitPath(''), unquoteGitPath(null)]));

  // ---------- QP-13：边界 ----------
  R.check('QP-13 无改动时返回空数组（from === to 不炸、也不吐幽灵路径）',
    JSON.stringify(changedFilesBetween('main', 'main', { cwd: repo.dir })) === '[]',
    JSON.stringify(changedFilesBetween('main', 'main', { cwd: repo.dir })));
} finally {
  repo.rm();
}

const fail = R.done();
process.exit(fail ? 1 : 0);
