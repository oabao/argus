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

(function main() {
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
      const changed = run('git', ['diff', '--name-only', latest.head + '..HEAD']).out
        .split('\n').map(s => s.trim()).filter(Boolean);
      // v2.33：`.workbuddy/` 是**项目记忆**（工作日志 / 长期约定），纯记录文档，不参与任何被测行为。
      // 它和 docs/ 同类：写一条日志不该逼着整套测试重跑 25 分钟。
      // 但**只放文档**（.md/.json/.txt），不放任何会被 require 的脚本 ——
      // 否则「改完记忆顺便塞个 .js」就能绕过「报告必须对应当前代码」这条铁律。
      const ALLOW = /^(\.gitignore|scripts\/|docs\/|tests\/reports\/|README\.md|tests\/README\.md|\.workbuddy\/[^\n]*\.(md|json|txt)$)/;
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
})();
