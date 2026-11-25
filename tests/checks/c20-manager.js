// tests/checks/c20-manager.js —— 平台管理服务：TDD 闸门与开发进度（MGR-01）
//
// 为什么单开一组：manager 不 require 站点任何模块（站点炸了它要能起来），所以它不在站点
// 的用例链里，长期只有「人工跑一次 --selftest」。这组把它纳入发版编排，钉住两件事：
//
//   1. **两道路径闸门**（用例补丁只许动 tests/、实现补丁不许动 tests/）与补丁抽取 —— 这是
//      整套 TDD 流程的安全底线，正则写歪了会静默失效；
//   2. **开发进度采集**（v2.15.33）—— 步数/字数/日志上限/首事件初始化。进度错了比没有更糟：
//      页面会显示「进行中 30 分钟」或日志被逐字回流冲爆。
//
// 不起站点、不连 agent、不写 manager/config.json：只跑 `--selftest` + 静态契约检查。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const H = require('../lib/harness');
const { ROOT, NODE, run, createRunner } = H;

const R = createRunner('平台管理服务（MGR-01 TDD 闸门 + 开发进度）');
R.begin();

const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

(async () => {
  // ---------- 1. 自检（路径闸门 + 补丁抽取 + 进度采集 + 鉴权） ----------
  const st = run(NODE, ['manager/manager.js', '--selftest']);
  const selfCount = (st.out.match(/✓/g) || []).length;
  await R.checkAsync('MGR-01 --selftest 全部通过（当前 ' + selfCount + ' 项：路径闸门 / 补丁抽取 / 进度采集 / 鉴权 / 监听地址）',
    st.code === 0 && /自检通过/.test(st.out) && !/✗/.test(st.out) && selfCount >= 35,
    st.code === 0 ? (st.out.match(/✗.*/) || ['自检项数偏少：' + selfCount])[0] : '退出码 ' + st.code + '：' + st.out.slice(-300));

  // 自检里必须**同时**包含两道闸门的拒绝样本，否则「改成永远放行」也能自检通过
  await R.checkAsync('MGR-01 自检含「用例补丁动 app/ → 拒绝」（第一步只写测试）',
    /用例补丁动 app\/ → 拒绝/.test(st.out));
  await R.checkAsync('MGR-01 自检含「实现补丁动 tests/ → 拒绝」（禁止改测试让它变绿）',
    /实现补丁动 tests\/ → 拒绝/.test(st.out));
  await R.checkAsync('MGR-01 自检含进度 5 类断言（step/delta 阈值/行数上限/meta/line）',
    ['step 事件', 'delta 未跨 400 字', '日志上限 80 行', 'meta 事件', 'line 事件'].every(k => st.out.includes(k)));
  await R.checkAsync('MGR-01 自检含鉴权断言（会话过期/篡改/非 owner + 只认所有者 + 回环监听）',
    ['超过 12 小时失效', '签名被改一个字符即拒绝', '非 owner 的会话不认', '开发者口令正确也拒绝', '只认回环']
      .every(k => st.out.includes(k)));

  // ---------- 2. 语法（管理服务坏了自己也起不来，页面就全白） ----------
  const chk = run(NODE, ['--check', 'manager/manager.js']);
  await R.checkAsync('MGR-01 manager.js 语法通过', chk.code === 0, chk.out.slice(-200));

  // ui.html 的内联脚本也要能解析：试过整页 JS 报语法错 → 页面全白，但服务端接口全正常
  const ui = read('manager/ui.html');
  const m = /<script>([\s\S]*?)<\/script>/.exec(ui);
  const tmp = path.join(os.tmpdir(), 'argus-ui-inline-' + process.pid + '.js');
  let uiOk = false, uiWhy = '没有找到内联 <script>';
  if (m) {
    fs.writeFileSync(tmp, m[1], 'utf8');
    const c = run(NODE, ['--check', tmp]);
    uiOk = c.code === 0;
    uiWhy = c.out.slice(-200);
    try { fs.unlinkSync(tmp); } catch (e) { /* 忽略 */ }
  }
  await R.checkAsync('MGR-01 ui.html 内联脚本语法通过', uiOk, uiWhy);

  // ---------- 3. 进度契约：服务端提供 → 前端消费（断链了就是「看不到进度」） ----------
  const mgr = read('manager/manager.js');
  await R.checkAsync('MGR-01 /api/state 暴露 dev.prog', /prog:\s*dev\.prog/.test(mgr),
    'devState 里没有 prog —— 页面拿不到进度');
  await R.checkAsync('MGR-01 成功与失败都收尾进度（progDone 出现 ≥3 次：两处成功 + 两处 catch）',
    (mgr.match(/progDone\(\)/g) || []).length >= 3,
    '只有 ' + (mgr.match(/progDone\(\)/g) || []).length + ' 处 —— 失败时面板会一直显示「进行中」');
  await R.checkAsync('MGR-01 新建/丢弃工作区会重置进度（避免上一个任务的进度冒充当前任务）',
    (mgr.match(/prog: progEmpty\(\)/g) || []).length >= 2);
  await R.checkAsync('MGR-01 长请求把桥接事件接进进度（askBridge 传 onEvent）',
    /askBridge\(q, dev\.dir, progEvent\)/.test(mgr) && /onEvent\('step'/.test(mgr));
  await R.checkAsync('MGR-01 跑红/跑绿也把逐行输出接进进度（不用干等 1~2 分钟）',
    (mgr.match(/onLine: \(l\) => progEvent\('line', l\)/g) || []).length >= 2,
    '③ 跑红与 ⑤ 跑绿各要一处');

  await R.checkAsync('MGR-01 开发页有进度卡片与日志框', /id="devProgCard"/.test(ui) && /id="devProgLog"/.test(ui));
  await R.checkAsync('MGR-01 开发页把 dev.prog 交给渲染（renderProg 被调用）',
    /renderProg\(d && d\.prog, stage\)/.test(ui));
  await R.checkAsync('MGR-01 进度卡片无任务时隐藏（不占版面）',
    /devProgCard[^>]*style="display:none"/.test(ui) && /card\.style\.display = 'none'/.test(ui));
  await R.checkAsync('MGR-01 卡住时有「没有新动静」提示（区分慢与挂）', /没有新动静/.test(ui));

  // v2.15.39：导入发布包的两个投放目录 + 空态必须说明「找的是哪个目录」
  await R.checkAsync('MGR-01 发布包投放目录：dist/ 与 manager/packages/ 都会扫',
    /function packageDirs/.test(mgr) && /path\.join\(DIR, 'packages'\)/.test(mgr) && /pkgDirs: packageDirs\(\)/.test(mgr));
  await R.checkAsync('MGR-01 页面空态列出实际的绝对查找路径（不再只写「dist/ 里没有」）',
    /id="pkgDirs"/.test(ui) && /找这两个目录/.test(ui) && /没有找到发布包/.test(ui));
  await R.checkAsync('MGR-01 导入时按文件名在两个目录里找回实际路径', /packagePathOf\(file\)/.test(mgr));

  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
