// tests/checks/c43-pack-bridge-tree.js —— 安装包里的桥接必须是「整目录」（PACK-01）
//
// 用户报障（2026-12-04）：
//   装完 v2.22.3 的 linux 包，`vi bridge.log` 里是
//     Error: Cannot find module './lib/session-args'
//     Require stack: /data/repo/argus-v2.22.3-linux/local-agent/server.js
//   桥接起不来 → 平台上「用本地 agent 深读 / 流程图」全都不可用。
//
// 根因（实测，不是推测）：
//   `scripts/pack-linux.sh` / `pack-windows.sh` 里桥接那段是**逐文件 cp**：
//     cp "$BRIDGE_DIR/server.js" … ; cp "$BRIDGE_DIR/config.example.json" …
//   而 local-agent/server.js 第 23 行 require('./lib/session-args')。
//   于是包里只有两个文件，lib/ 整个丢了。
//   更糟的是 pack-all.sh 的校验也写死只比这两个文件 —— 缺文件、闸门却是绿的。
//
// 这一层守两件事（都是用户视角）：
//   1. 打包脚本必须**整目录**带走桥接（不能写死文件名清单）；
//   2. 校验必须**递归**比对（工作区里每个文件都要在包里，且逐字节一致）。
// 真包在 dist/ 里时顺带验一遍（没有包就跳过，不让环境差异卡红烧）。
'use strict';
const fs = require('fs');
const path = require('path');
const H = require('../lib/harness');
const { ROOT, run } = H;
const R = H.createRunner('安装包桥接完整性（PACK-01 整目录 + 递归校验）');

function read(rel) {
  try { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); } catch (e) { return ''; }
}

(async () => {
  R.begin();
  try {
    // ---------- P1/P2：打包脚本不能写死文件名清单 ----------
    for (const [name, rel] of [['Linux', 'scripts/pack-linux.sh'], ['Windows', 'scripts/pack-windows.sh']]) {
      const s = read(rel);
      await R.checkAsync(`PACK-01 ${name} 打包脚本整目录带走桥接（不是逐个 cp 文件）`,
        !!s && /copy_tree\s+"\$BRIDGE_DIR"\s+"\$STAGE\/local-agent"/.test(s),
        '找不到 copy_tree "$BRIDGE_DIR" "$STAGE/local-agent"');
      await R.checkAsync(`PACK-01 ${name} 打包脚本不再用「写死的两件 cp」（那正是缺 lib 的原因）`,
        !!s && !/cp\s+"\$BRIDGE_DIR\/server\.js"/.test(s),
        '脚本里仍有 cp "$BRIDGE_DIR/server.js" —— 桥接加文件还是会被漏掉');
    }

    // ---------- P3：闸门必须递归比对 ----------
    const all = read('scripts/pack-all.sh');
    await R.checkAsync('PACK-01 发版闸门递归列出工作区 local-agent 下所有文件（不是写死清单）',
      /find\s+\.\s+-type\s+f/.test(all), 'pack-all.sh 里找不到 find . -type f');
    await R.checkAsync('PACK-01 包内缺文件时闸门明确中止（不能绿着放过）',
      /缺文件/.test(all) && /exit 1/.test(all), '没有「缺文件 → exit 1」的分支');

    // ---------- P4：工作区里桥接的相对 require 都能解析到 ----------
    const server = read('local-agent/server.js');
    const reqs = [...server.matchAll(/require\('(\.\/[^']+)'\)/g)].map(m => m[1]);
    const missing = reqs.filter(r => !fs.existsSync(path.join(ROOT, 'local-agent', r.replace(/^\.\//, '')))
      && !fs.existsSync(path.join(ROOT, 'local-agent', r.replace(/^\.\//, '') + '.js')));
    await R.checkAsync('PACK-01 桥接源码里的相对 require 都能在工作区解析（' + reqs.length + ' 个）',
      missing.length === 0, '解析不到的：' + missing.join(', '));

    // ---------- P5：真包存在时，逐一核对桥接文件 ----------
    const dist = path.join(ROOT, 'dist');
    // 按版本号数值排序取最新（字符串排序会把 v2.9.9 排在 v2.22.3 后面）
    const vnum = f => (f.match(/\d+/g) || []).slice(0, 3).reduce((a, x) => a * 1000 + Number(x), 0);
    const tars = fs.existsSync(dist)
      ? fs.readdirSync(dist).filter(f => /^argus-v.*-linux\.tar\.gz$/.test(f)).sort((a, b) => vnum(a) - vnum(b)).reverse()
      : [];
    if (!tars.length) {
      R.skipCase('PACK-01 真包里桥接文件齐全（含 lib/）', 'dist/ 里没有 linux 包，跳过（打包后再跑会检查）');
    } else {
      // 只验**当前版本**的包：dist/ 里留着历史包（包括已知有问题的旧版本）是常态，
      // 拿旧包判红等于「用历史缺陷否掉今天的修复」。当前版本还没打包时跳过 ——
      // 打包后 `node tests/run-all.js --only=checks` 会真正核对它。
      const curVer = (read('VERSION') || '').trim();
      if (!tars[0].includes('-v' + curVer + '-')) {
        R.skipCase('PACK-01 真包里桥接文件齐全（含 lib/）',
          'dist/ 最新包是 ' + tars[0] + '，当前版本 v' + curVer + ' 还没打包（打完再跑会核对）');
        const fail0 = R.done();
        process.exit(fail0 ? 1 : 0);
      }
      const tgz = path.join(dist, tars[0]);
      const inner = tars[0].replace(/\.tar\.gz$/, '') + '/local-agent';
      const listed = run('tar', ['tzf', tgz], { cwd: ROOT }).out || '';
      const inPack = new Set(listed.split('\n').map(x => x.trim())
        .filter(x => x.startsWith(inner + '/') && !x.endsWith('/'))
        .map(x => x.slice(inner.length + 1)));
      const want = [];
      const walk = (dir, pref) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const rel = pref ? pref + '/' + e.name : e.name;
          if (e.isDirectory()) {
            if (['node_modules', 'logs'].includes(e.name)) continue;
            walk(path.join(dir, e.name), rel);
          } else if (!/\.log$/.test(e.name) && e.name !== 'config.json') {
            want.push(rel);
          }
        }
      };
      walk(path.join(ROOT, 'local-agent'), '');
      const lacking = want.filter(f => !inPack.has(f));
      await R.checkAsync('PACK-01 真包（' + tars[0] + '）里桥接文件齐全，含 lib/session-args.js',
        lacking.length === 0 && inPack.has('lib/session-args.js'),
        '包里缺：' + (lacking.join(', ') || '无') + ' ｜ 实际有：' + [...inPack].join(', '));
    }
  } catch (e) {
    await R.checkAsync('用例未抛异常', false, (e && e.message) || String(e));
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
