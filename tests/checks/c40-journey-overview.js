// tests/checks/c40-journey-overview.js —— 独立总览页（O1~O15 的接口与接线部分）
//
// 依据 tests/acceptance/journey-overview.md + docs/代码走读旅程优化设计方案.md §7.5.1 / §7.5.6
//
// 这组用例分三层：
//   · 接口层（真 HTTP）：GET /api/journey/view 的返回形状、空态、key 校验、只读访客可读
//   · 接线层（静态审计）：总览页真的在调这个接口、抽屉真的有入口、访客白名单真的放行
//     —— 设计 §7.5.6 明确要求「交互不能只在设计稿或静态 HTML 里存在」，所以这里必须
//        断言「页面 → 接口」这条线是通的（曾经出现过页面写好了但没人调用的情况）
//   · 视觉一致性（与 demo 同源）：四段叙事的章节 id、三栏结构、质量状态区都在页面里
'use strict';
const fs = require('fs');
const path = require('path');
const H = require('../lib/harness');
const { ROOT, createRunner, startInstance, httpJson, resetCookie } = H;

const APP = path.join(ROOT, 'app');
const R = createRunner('独立总览页：接口与接线（O1~O15）');

(async () => {
  R.begin();
  let inst = null;
  try {
    inst = await startInstance();
    const P = inst.port;
    resetCookie();

    // ---------- 空态：key 合法但还没有产物 ----------
    const empty = await httpJson(P, 'GET', '/api/journey/view?key=aaaaaaaaaaaaaaaa');
    await R.checkAsync('O14 还没有旅程时返回空态（200 + empty=true + 说明），不是 500',
      empty.status === 200 && empty.json && empty.json.view && empty.json.view.empty === true &&
      String(empty.json.view.message || '').length > 4,
      `status=${empty.status} body=${String(empty.text).slice(0, 160)}`);

    // ---------- key 校验 ----------
    const bad = await httpJson(P, 'GET', '/api/journey/view?key=../etc/passwd');
    await R.checkAsync('O14b 非法 key 直接 400（不进入业务层）',
      bad.status === 400, `status=${bad.status}`);

    // ---------- 造一份真实产物，再读总览 ----------
    const key = 'deadbeefcafe0001';
    const dir = path.join(inst.dir, 'data', 'reviews');
    fs.mkdirSync(dir, { recursive: true });
    const nodes = {};
    const order = [];
    const push = (id, f, m) => { order.push(id); nodes[id] = { t: '第 ' + id + ' 处', why: '先看它', m, k: 'biz', f, at: '10' }; };
    push('e1', 'src/main.js', '读取入口');
    push('d1', 'src/domain/reader.js', '列读取扩展');
    push('d2', 'src/domain/reader.js', '列读取扩展');
    push('s1', 'src/storage/segment.cpp', '存储适配');
    push('t1', 'test/reader_test.js', '测试');
    const journey = {
      v: 1, at: new Date().toISOString(), mode: 'model', model: 'demo',
      order, nodes, edges: {},
      modules: [
        { n: '读取入口', summary: '新增按段读取参数透传。' },
        { n: '列读取扩展', summary: '把整列读取改成按段读取。' },
        { n: '存储适配', summary: '把按段读取落到实际 IO。' },
        { n: '测试', summary: '补测试覆盖读取边界。' }
      ],
      knowledge: [],
      stats: { hunks: order.length, modules: 4, knowledge: 0, coversAll: true, patched: 0, degraded: null, note: '' }
    };
    const store = {
      repo: '/tmp/argus-demo-repo', base: 'main', target: 'feature/col-reader',
      hunks: {}, contexts: {}, threads: {}, comments: {}, findings: [],
      meta: { generatedAt: new Date().toISOString() },
      journey, journeyProgress: { visited: ['e1'], confirmed: [], at: null }
    };
    fs.writeFileSync(path.join(dir, key + '.json'), JSON.stringify(store), 'utf8');

    const got = await httpJson(P, 'GET', '/api/journey/view?key=' + key);
    const v = got.json && got.json.view;
    await R.checkAsync('O1 接口按 order 推导出模块与叙事（不是原样回吐）',
      got.status === 200 && v && v.ok && !v.empty && Array.isArray(v.modules) && v.modules.length === 4 &&
      v.narrative && v.narrative.sections && v.narrative.sections.length === 4,
      `status=${got.status} modules=${v && v.modules && v.modules.length}`);

    await R.checkAsync('O9 接口带质量状态区，且数字带单位',
      v && v.quality && /\/\d+\s*处/.test(v.quality.coverText) && /\d+\s*个/.test(v.quality.modulesText),
      v && JSON.stringify(v.quality || {}).slice(0, 200));

    await R.checkAsync('O6 接口带主链路与三问',
      v && v.chain && Array.isArray(v.chain.core) && v.chain.core.length >= 2 &&
      v.chain.core.every(n => n.what && n.solves && n.gives),
      v && JSON.stringify((v.chain || {}).core || []).slice(0, 200));

    await R.checkAsync('O15 接口只透出 order 内的节点（白名单），并回传阅读进度',
      v && v.nodes && Object.keys(v.nodes).length === order.length &&
      got.json.progress && Array.isArray(got.json.progress.visited) && got.json.progress.visited[0] === 'e1',
      `nodes=${v && Object.keys(v.nodes || {}).length}`);

    await R.checkAsync('接口回传评审上下文（仓库 / 分支 / MR），供页面标题使用',
      got.json.repo === '/tmp/argus-demo-repo' && got.json.target === 'feature/col-reader',
      JSON.stringify({ repo: got.json.repo, target: got.json.target }));

    // ---------- 只读访客：未登录也能打开总览（GitLab 深链点进来的场景） ----------
    resetCookie();
    const guest = await httpJson(P, 'GET', '/api/journey/view?key=' + key);
    await R.checkAsync('只读访客（未登录）能读总览接口（与 GET /api/journey 同级）',
      guest.status === 200 && guest.json && guest.json.view && guest.json.view.ok,
      `status=${guest.status} body=${String(guest.text).slice(0, 120)}`);
    const guestWrite = await httpJson(P, 'POST', '/api/journey/progress', { key, visited: ['d1'] });
    // v2.31：总览页现在**允许登录用户**写评论与进度，但访客（未登录）仍然只能读。
    await R.checkAsync('访客只能读：写进度仍然 401（总览页的写操作只对登录用户开放）',
      guestWrite.status === 401, `status=${guestWrite.status}`);

    // ---------- 接线层：页面真的在用这个接口 ----------
    const page = fs.readFileSync(path.join(APP, 'public/journey-overview.html'), 'utf8');
    await R.checkAsync('O15e 总览页真的从 /api/journey/view 取数（不是硬编码假数据）',
      /fetch\(\s*['"]\/api\/journey\/view\?key=/.test(page) &&
      /await\s+fetch\(\s*['"]\/api\/journey\/view/.test(page),
      '页面没有真的发起该请求（注释里出现不算）');

    // v2.31：产品约定**变了**（用户拍板）。
    // 原来：总览页是「只读大画布」，一个写接口都不许调。
    // 现在：用户在总览页走读时要能**就地写评审意见、标走读进度** ——
    //   「走读到哪就在哪留意见」比回 Diff 视图再找位置自然得多。
    // 但仍然禁止两类**重操作**：生成（花钱、要跑模型）与改人工顺序（会改变别人的阅读路径）。
    // 这两类必须回 Diff 视图（或抽屉）执行，且由权限矩阵把关。
    await R.checkAsync('O15e2 总览页不许调「生成 / 改顺序」这类重操作（评论与进度已按 v2.31 放开）',
      !/fetch\(\s*['"][^'"]*\/api\/journey\/(generate|order)/.test(page),
      '页面里出现了生成或改顺序的调用（这两个必须回 Diff 视图执行）');

    // 放开的前提是**权限仍然在**：访客（未登录）写评论必须 401。
    // 上面第 103 行已断言「访客写进度 401」；这里补评论那条，成对守住。
    const guestComment = await httpJson(P, 'POST', '/api/comments/add', { key, hunkId: 'd1', body: '访客试图评论', type: 'note' });
    await R.checkAsync('访客只能读：总览页放开的写接口对访客仍然 401（评论 + 进度）',
      guestWrite.status === 401 && guestComment.status === 401,
      `progress=${guestWrite.status} comment=${guestComment.status}`);

    await R.checkAsync('O15f 总览页自带空态与错误态（不是白屏）',
      /renderFatal/.test(page) && /还没有生成走读旅程/.test(page), '缺少空态/错误态');

    await R.checkAsync('O2 页面按「问题 → 办法 → 牵连 → 结果」顺序渲染四个章节',
      ['sec-problem', 'sec-approach', 'sec-spillover', 'sec-behavior'].every(id => page.includes(id)) &&
      page.indexOf('sec-problem') < page.indexOf('sec-approach') &&
      page.indexOf('sec-approach') < page.indexOf('sec-spillover') &&
      page.indexOf('sec-spillover') < page.indexOf('sec-behavior'),
      '章节顺序不对或缺少章节');

    await R.checkAsync('O5 页面有复述句区块',
      /sec-recap/.test(page) && /一句话回顾/.test(page), '缺少复述句');

    await R.checkAsync('O11 页面有快速/标准/穷尽三种阅读模式开关',
      /data-mode="quick"/.test(page) && /data-mode="standard"/.test(page) && /data-mode="exhaustive"/.test(page),
      '缺少阅读模式');

    await R.checkAsync('O15g 页面支持深色主题与窄屏（不是只做浅色宽屏）',
      /\[data-theme="dark"\]/.test(page) && /@media \(max-width:600px\)/.test(page) && /@media \(max-width:1100px\)/.test(page),
      '缺少深色或窄屏样式');

    await R.checkAsync('O13 页面把「推断」如实标注（不代表编译器级调用图）',
      /不代表编译器级调用图|基于改动归属推断/.test(page), '页面没有标注推断边界');

    // 抽屉入口（§7.5.1：抽屉只做导航，完整说明进大画布）
    const idx = fs.readFileSync(path.join(APP, 'public/index.html'), 'utf8');
    const appJs = fs.readFileSync(path.join(APP, 'public/app.js'), 'utf8');
    const styles = fs.readFileSync(path.join(APP, 'public/styles.css'), 'utf8');
    await R.checkAsync('O15h 抽屉头部有「完整总览」入口，且点击会打开独立页面',
      /id="jrOpenFull"/.test(idx) && /journey-overview\.html\?key=/.test(appJs),
      '抽屉入口缺失或没接上');
    const headRow = /<div class="jr-head-row">([\s\S]*?)<\/div>/.exec(idx);
    const headHtml = headRow ? headRow[1] : '';
    const titleAt = headHtml.indexOf('<h3>代码走读旅程</h3>');
    const openAt = headHtml.indexOf('id="jrOpenFull"');
    const coverAt = headHtml.indexOf('id="jrCoverChip"');
    const actsHtml = (/<span class="jr-head-acts">([\s\S]*?)<\/span>/.exec(headHtml) || [])[1] || '';
    await R.checkAsync('O15i 「完整总览」紧贴标题右侧，不再混在右侧操作按钮组里',
      titleAt >= 0 && openAt > titleAt && coverAt > openAt && !/jrOpenFull/.test(actsHtml),
      '入口没有紧跟标题，或仍留在 .jr-head-acts 中');
    const openCss = (/\.jr-open-full\s*\{([\s\S]*?)\}/.exec(styles) || [])[1] || '';
    await R.checkAsync('O15j 「完整总览」使用主色实心按钮突出显示（不是 .mini 弱样式）',
      /<button id="jrOpenFull" class="jr-open-full"/.test(headHtml) &&
      /background:\s*var\(--primary\)/.test(openCss) && /color:\s*var\(--on-primary\)/.test(openCss) &&
      /\.jr-open-full::after\s*\{[^}]*content:\s*'↗'/.test(styles),
      '入口样式不够醒目或缺少外链标记');
    await R.checkAsync('O15k 标题右侧的「完整总览」按钮保留原生键盘回车激活（不被旅程快捷键劫持）',
      /ae\.closest\('\.jr-head-row button'\)/.test(appJs),
      'Enter 快捷键仍会拦截标题旁按钮的原生点击');

    // 访客白名单（server.js 的 GUEST_READ_APIS 是「访客能读什么」的唯一真源）
    const server = fs.readFileSync(path.join(APP, 'server.js'), 'utf8');
    await R.checkAsync('访客白名单里确实有 GET /api/journey/view',
      /GUEST_READ_APIS[\s\S]{0,400}'GET \/api\/journey\/view'/.test(server),
      '白名单漏了这条（线上表现为深链点开总览页 401）');
  } finally {
    if (inst) inst.stop();
  }
  const fails = R.done();
  process.exit(fails ? 1 : 0);
})();
