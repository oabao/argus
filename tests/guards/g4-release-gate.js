// tests/guards/g4-release-gate.js —— 守卫 4：发版闸门
// 起因（三次真实事故）：
//   ① 同名版本重打过两次（2.15.13 内容不同），用户不知道该用哪个包；
//   ② 有一次在 worker 还在写文件时打了包，抓到中间态（靠逐字节比对才发现）；
//   ③ 文档/测试报告与实际代码不一致，发出去才发现。
//
// 闸门要求（任何一条不满足就不许发布）：
//   1. 工作区干净（没有未提交改动）；
//   2. VERSION 已提交，且与工作区一致（版本号必须进 git）；
//   3. tests/reports/latest.json 存在、head 与当前 HEAD 一致、结论为通过；
//   4. 若 dist/ 下已有当前版本的包，包内代码与工作区逐字节一致（禁止同名重打）。
//
// 第 4 条曾经是拿「同一版本号的历史报告里有几个 HEAD」来判的，会误报：
// 一个版本在发布前修 bug、重跑测试是正常行为（报告自然对应多个 HEAD），
// 而真正要防的只有一件事——同一个版本号对外发出两份内容不同的包。
// 所以改成直接比包内代码：包已存在且与工作区不同 → 说明这版已经发出去了，必须升版本号。
//
// 用法：
//   node tests/guards/g4-release-gate.js            发版前校验
//   node tests/guards/g4-release-gate.js --pre-pack 打包前校验（额外要求 dist 内文件一致，如有旧包）
//   node tests/guards/g4-release-gate.js --allow-dirty  调试用（不建议）
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ROOT } = require('../lib/harness');
const { createRunner, run, version, head, dirty } = require('../lib/harness');
const R = createRunner('守卫 4：发版闸门');

const REPORTS = path.join(ROOT, 'tests', 'reports');
const DIST = path.join(ROOT, 'dist');

function sha(file) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch (e) { return ''; }
}

// 列出目录下所有文件的相对路径（跳过 app/data 运行时目录与 mac 的 ._ 垃圾文件）
function listRel(dir, pre, out) {
  out = out || [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('._') || e.name === '.DS_Store') continue;
    const rel = pre ? pre + '/' + e.name : e.name;
    if (rel === 'data' || rel.startsWith('data/')) continue;   // 运行时数据：包内本来就只有空目录
    if (e.isDirectory()) listRel(path.join(dir, e.name), rel, out);
    else out.push(rel);
  }
  return out.sort();
}

// 包内 app/ 与工作区 app/ 双向逐字节比对：多一个文件、少一个文件、内容变了，都算不一致
function compareTree(pkgRoot, pkgLabel) {
  const pkgApp = path.join(pkgRoot, 'app');
  const wsApp = path.join(ROOT, 'app');
  const pkgFiles = listRel(pkgApp, '');
  const wsFiles = listRel(wsApp, '');
  const wsSet = new Set(wsFiles);
  const pkgSet = new Set(pkgFiles);
  const onlyInPkg = pkgFiles.filter(f => !wsSet.has(f));
  const onlyInWs = wsFiles.filter(f => !pkgSet.has(f));
  const diff = pkgFiles.filter(f => wsSet.has(f) && sha(path.join(pkgApp, f)) !== sha(path.join(wsApp, f)));
  const bad = [...onlyInPkg.map(f => '包内有、工作区没有：' + f),
               ...onlyInWs.map(f => '工作区有、包内没有：' + f),
               ...diff.map(f => '内容不同：' + f)];
  R.check(`${pkgLabel} 的 app/ 与工作区一致（比对 ${pkgFiles.length} 个文件）`, bad.length === 0,
    bad.slice(0, 6).join('；'));
}

// 判断「这个版本号是不是已经出过包了」：出过且内容不一样 → 同名重打，必须升版本号
function packageMatchesWorkspace(ver) {
  const tar = path.join(DIST, `argus-v${ver}-linux.tar.gz`);
  const zip = path.join(DIST, `argus-v${ver}-windows.zip`);
  if (!fs.existsSync(tar) && !fs.existsSync(zip)) {
    R.check(`版本 ${ver} 尚未出过包（首次打包，无同名重打风险）`, true);
    return;
  }
  const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'argus-gate-'));
  try {
    if (fs.existsSync(tar)) {
      const r = run('tar', ['-xzf', tar, '-C', tmp]);
      if (r.code === 0) compareTree(path.join(tmp, `argus-v${ver}-linux`), `linux 包 ${path.basename(tar)}`);
      else R.check('linux 包可解压', false, tar);
    }
    if (fs.existsSync(zip)) {
      const ztmp = path.join(tmp, 'zip');
      fs.mkdirSync(ztmp, { recursive: true });
      const r = run('unzip', ['-q', zip, '-d', ztmp]);
      if (r.code === 0) compareTree(path.join(ztmp, `argus-v${ver}-windows`), `windows 包 ${path.basename(zip)}`);
      else R.check('windows 包可解压', false, zip);
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* silent-ok: 临时目录清理失败不影响结论 */ }
  }
}

// ---------- 报告新鲜度校验：取「两版之间改了哪些文件」 ----------
// v2.34.2 修复（真实踩到，不是理论风险）：`git diff --name-only` 默认 core.quotePath=true，
// 会把非 ASCII 路径写成 C 风格八进制转义再用双引号包起来。实测：
//   $ git diff --name-only ccaa72d 973e8f7
//   "docs/\345\267\262\347\237\245\351\227\256\351\242\230-v2.34.1.md"
//   $ git -c core.quotePath=false diff --name-only ccaa72d 973e8f7
//   docs/已知问题与待办-v2.34.1.md
// 后果不是「名字难看」：路径**在到达 ALLOW 正则之前就已经变形**（前面多了一个引号，且是转义形式），
// 于是 docs/ 白名单失效 → 只提交了中文名文档，闸门却报「报告对应的代码被后续改动」。
// 更难受的是报错里只有一串 \345，人既看不出是哪个文件，也想不到根因是 git 的输出格式。
// 本仓库 docs/ 下几乎全是中文名（AI协作契约.md / 任务状态管理规范.md …），这个坑迟早会踩，
// 一旦踩到就是「发不出版」的硬阻塞。
//
// `-c` 必须放在 `diff` **之前**：core.quotePath 是 git 的全局配置项，
// 写成 `git diff -c core.quotePath=false` 会被 diff 当成自己的选项，直接报 invalid option。
//
// 关掉 quotePath 只解决非 ASCII。路径里含 `"`、`\`、制表符、换行时，git **无论 quotePath
// 怎么配都仍然会加引号**（实测 `"docs/带\"引号\".md"`），所以再加一层 unquoteGitPath()。
// 同一套 C 风格转义解析在 app/src/core/diffparse.js:unquotePath 也有一份
// （v2.15.18 / v2.15.19 修过同一个坑，那边是给 diff 正文取路径用），两处用途不同，各自独立，
// 不在守卫里 require 应用源码：守卫要能独立判断，不能因为应用代码被改坏而失效。
const GIT_NO_QUOTEPATH = ['-c', 'core.quotePath=false'];

/**
 * 还原 git 输出里的 C 风格转义路径（含八进制字节转义）。
 * 未被引号包裹的路径原样返回；引号内的 `\ooo` 按**字节**累加后再用 UTF-8 解回，
 * 这样 "docs/\345\267\262.md" 才能变成 "docs/已.md"，而不是把 \345 当字面量留下。
 * @param {string} t git 输出里的一条路径
 * @return {string} 还原后的路径
 */
function unquoteGitPath(t) {
  const s = String(t == null ? '' : t).trim();
  if (s.length < 2 || s[0] !== '"' || s[s.length - 1] !== '"') return s;
  const body = s.slice(1, -1);
  const simple = { t: '\t', n: '\n', r: '\r', '"': '"', '\\': '\\', a: '\x07', b: '\b', f: '\f', v: '\v' };
  let out = '';
  let bytes = [];
  const flush = () => {
    if (!bytes.length) return;
    out += Buffer.from(bytes).toString('utf8');
    bytes = [];
  };
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== '\\') { flush(); out += c; continue; }
    const rest = body.slice(i + 1);
    const oct = /^[0-7]{1,3}/.exec(rest);
    if (oct) { bytes.push(parseInt(oct[0], 8)); i += oct[0].length; continue; }
    flush();
    out += simple[rest[0]] != null ? simple[rest[0]] : rest[0];
    i += 1;
  }
  flush();
  return out;
}

/**
 * 组装取 changed 列表的 git 参数。单独抽出来是为了让回归用例能直接证明
 * 「`-c` 确实在 `diff` 之前生效」（否则只能靠 unquoteGitPath 兜底，等于白加了 -c）。
 *
 * `--no-renames` 是**必须**的，否则白名单能被重命名绕过（实测，git 2.50）：
 *   $ git mv app/src/x.js docs/x.md && git commit
 *   $ git diff --name-only HEAD~1..HEAD            # 重命名检测默认开，R100
 *   docs/x.md                                      # ← 旧路径根本不出现！
 *   $ git diff --no-renames --name-only HEAD~1..HEAD
 *   app/src/x.js
 *   docs/x.md
 * 也就是说：把任何一个源码文件 `git mv` 进 docs/（或 scripts/），changed 列表里只剩新路径，
 * 而新路径在白名单里 → 闸门放行 → 「报告对应的代码没有被后续改动」形同虚设，
 * 尽管那个源码文件已经从 app/ 里消失了。这正是本条铁律最该拦住的事。
 * 关掉重命名检测后，重命名会如实拆成「删除旧路径 + 新增新路径」，两处都要过白名单才放行。
 * 副作用只有一个方向：**更严**（宁可真报，不可漏报），且合法改动不受影响 ——
 * 纯文档重命名（docs/a.md → docs/b.md）两侧都在白名单里，照样通过（见 c61 QP-17）。
 * @param {string} fromHead 起点提交
 * @param {string} [toHead] 终点提交，默认 HEAD
 * @return {Array<string>} 可直接交给 execFileSync 的参数数组
 */
function gitChangedArgs(fromHead, toHead) {
  return [...GIT_NO_QUOTEPATH, 'diff', '--no-renames', '--name-only', fromHead + '..' + (toHead || 'HEAD')];
}

/**
 * 取 fromHead..toHead（默认 HEAD）之间改动的文件相对路径列表。
 * @param {string} fromHead 起点提交（测试报告里的 head）
 * @param {string} [toHead] 终点提交，默认 HEAD
 * @param {Object} [opts] 透传给 run 的选项（如 {cwd}）
 * @return {Array<string>} 未转义、不带包裹引号的相对路径
 */
function changedFilesBetween(fromHead, toHead, opts) {
  const r = run('git', gitChangedArgs(fromHead, toHead), opts);
  return String(r.out || '').split('\n').map(s => s.trim()).filter(Boolean).map(unquoteGitPath);
}

// 白名单：这些文件在两版之间变动不影响被测行为，允许「先出报告 → 再补一句发版说明」，
// 不必为了补一行文档把整套测试重跑 25 分钟。
// v2.33：`.workbuddy/` 是**项目记忆**（工作日志 / 长期约定），纯记录文档，不参与任何被测行为。
// 它和 docs/ 同类；但**只放文档**（.md/.json/.txt），不放任何会被 require 的脚本 ——
// 否则「改完记忆顺便塞个 .js」就能绕过「报告必须对应当前代码」这条铁律。
// 注意 `docs\/` 后面没有 `$`：任意深度的子目录都放行（docs/子目录/任意中文.md）。
const ALLOW = /^(\.gitignore|scripts\/|docs\/|tests\/reports\/|README\.md|tests\/README\.md|\.workbuddy\/[^\n]*\.(md|json|txt)$)/;

function main() {
  R.begin();
  const ver = version();
  const hd = head();
  const allowDirty = process.argv.includes('--allow-dirty');

  R.check('VERSION 可读', ver && ver !== 'unknown', ver);

  // 1. 工作区干净
  const d = dirty();
  R.check(`工作区干净${allowDirty ? '（已豁免）' : ''}`, allowDirty || !d, d.split('\n').slice(0, 6).join(' / '));

  // 2. VERSION 已提交且一致
  const headVer = run('git', ['show', 'HEAD:VERSION']).out.trim();
  R.check('VERSION 已提交到 git', headVer === ver, `HEAD:VERSION=${headVer} 工作区=${ver}`);
  const idxHtml = fs.readFileSync(path.join(ROOT, 'app/public/index.html'), 'utf8');
  const refs = (idxHtml.match(/\?v=([0-9.]+)/g) || []).map(s => s.slice(3));
  R.check('前端资源版本串与 VERSION 一致', refs.every(v => v === ver), JSON.stringify(refs));

  // 3. 测试报告新鲜且通过
  const latestPath = path.join(REPORTS, 'latest.json');
  R.check('存在测试报告 tests/reports/latest.json（先跑 node tests/run-all.js）', fs.existsSync(latestPath));
  let latest = null;
  if (fs.existsSync(latestPath)) {
    try { latest = JSON.parse(fs.readFileSync(latestPath, 'utf8')); } catch (e) { latest = null; }
  }
  R.check('报告可解析', !!latest);
  if (latest) {
    // 报告对应的提交可以比 HEAD 早一点，但**产品/测试代码不能在两版之间有改动**：
    // 允许的差异只有「报告本身、脚本、文档、根 README、.gitignore」这些不影响被测行为的东西。
    // 这样「先出报告 → 再补一句发版说明」不会逼着你把整套测试重跑一遍。
    if (latest.head === hd) {
      R.check('报告对应的是当前 HEAD', true);
    } else {
      const changed = changedFilesBetween(latest.head, hd);
      const bad = changed.filter(p => !ALLOW.test(p));
      R.check('报告对应的代码没有被后续改动（允许只改报告/脚本/文档）', bad.length === 0,
        `报告 ${latest.head} → HEAD ${hd} 之间改了：${bad.slice(0, 6).join('、')}`);
    }
    R.check('报告版本与当前版本一致', latest.version === ver, `报告 ${latest.version} / 当前 ${ver}`);
    R.check('报告结论为通过', latest.verdict === 'pass', '失败组：' + JSON.stringify(latest.verdict));
    const dirtyInReport = !!latest.dirty;
    R.check('报告是在干净工作区上生成的', !dirtyInReport, '带未提交改动跑出来的报告不算数');
  }

  // 4. 同名重打检测：包里已有的代码必须与工作区一致
  //    （包是「已经发出去的那份」，工作区是「现在这份」；不一致说明同一版本号要出两份内容）
  packageMatchesWorkspace(ver);

  const fail = R.done();
  if (fail) {
    console.error('\n闸门未通过：不许发布。修完上面的项后重跑 node tests/run-all.js 再试。');
  }
  process.exit(fail ? 1 : 0);
}

// 只在作为脚本直接运行时才执行。
// 导出规则是为了让回归用例（tests/checks/c61-g4-quote-path.js）能直接验**这一份** ALLOW 与
// **这一份** 取路径逻辑 —— 用例里复制一份正则，两处早晚漂移，等于没守。
if (require.main === module) main();

module.exports = { ALLOW, unquoteGitPath, changedFilesBetween, gitChangedArgs, main };
