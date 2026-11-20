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
//   4. 同一版本号不存在「不同 HEAD」的历史报告（禁止同名重打）；
//   5. 若 dist/ 下有当前版本的包，包内关键文件与工作区逐字节一致。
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
      const ALLOW = /^(\.gitignore|scripts\/|docs\/|tests\/reports\/|README\.md|tests\/README\.md)/;
      const bad = changed.filter(p => !ALLOW.test(p));
      R.check('报告对应的代码没有被后续改动（允许只改报告/脚本/文档）', bad.length === 0,
        `报告 ${latest.head} → HEAD ${hd} 之间改了：${bad.slice(0, 6).join('、')}`);
    }
    R.check('报告版本与当前版本一致', latest.version === ver, `报告 ${latest.version} / 当前 ${ver}`);
    R.check('报告结论为通过', latest.verdict === 'pass', '失败组：' + JSON.stringify(latest.verdict));
    const dirtyInReport = !!latest.dirty;
    R.check('报告是在干净工作区上生成的', !dirtyInReport, '带未提交改动跑出来的报告不算数');
  }

  // 4. 同一版本号不许对应多个 HEAD（同名重打）
  if (fs.existsSync(REPORTS)) {
    const sameVer = fs.readdirSync(REPORTS)
      .filter(f => f.endsWith('.json') && f !== 'latest.json')
      .map(f => { try { return JSON.parse(fs.readFileSync(path.join(REPORTS, f), 'utf8')); } catch (e) { return null; } })
      .filter(x => x && x.version === ver);
    const heads = [...new Set(sameVer.map(x => x.head))];
    R.check(`版本 ${ver} 只对应一个提交（不同 HEAD 说明同名重打过，必须升版本号）`, heads.length <= 1, JSON.stringify(heads));
  }

  // 5. dist 包与工作区一致（存在才查）
  if (process.argv.includes('--pre-pack') && fs.existsSync(DIST)) {
    const tar = path.join(DIST, `argus-v${ver}-linux.tar.gz`);
    if (fs.existsSync(tar)) {
      const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'argus-gate-'));
      run('tar', ['-xzf', tar, '-C', tmp, '--include=*public/app.js', '--include=*src/engine/detector.js']);
      const findOne = (dir, name) => {
        const stack = [dir];
        while (stack.length) {
          const cur = stack.pop();
          for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
            const p = path.join(cur, e.name);
            if (e.isDirectory()) stack.push(p);
            else if (e.name === name) return p;
          }
        }
        return '';
      };
      const pairs = [['app.js', 'app/public/app.js'], ['detector.js', 'app/src/engine/detector.js']];
      for (const [name, rel] of pairs) {
        const inPkg = findOne(tmp, name);
        if (!inPkg) { R.check(`包内含 ${rel}`, false, tar); continue; }
        R.check(`包内 ${rel} 与工作区一致`, sha(inPkg) === sha(path.join(ROOT, rel)));
      }
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* silent-ok: 临时目录清理失败不影响结论 */ }
    }
  }

  const fail = R.done();
  if (fail) {
    console.error('\n闸门未通过：不许发布。修完上面的项后重跑 node tests/run-all.js 再试。');
  }
  process.exit(fail ? 1 : 0);
})();
