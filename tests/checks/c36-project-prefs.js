// tests/checks/c36-project-prefs.js —— /api/project-defaults 的 T03a 扩展（prefs + 部分更新）
//
// 为什么单开一组：这一批的改动全是「接口层的数据保全」，出问题在界面上**完全没有声音** ——
//   ① 前端只存 prefs，服务端整体覆盖 → 已有的 tools 被清空（下次打开勾选全没）；
//   ② GET 把 tools/prefs 合成同一个 null → 前端误判「这仓库什么都没有」→ 回头覆盖掉已有数据；
//   ③ prefs 没做 allowlist → 前端多传一个键就一直躺在磁盘上，未来改名变成脏数据。
// 这三条都不能靠「手动点一遍」发现，只能钉死接口语义。
//
// 覆盖：
//   PREFS-01 部分更新：先存 tools 再存 prefs → 两者都在（不互相覆盖）
//   PREFS-02 反向：先存 prefs 再存 tools → prefs 仍在（对称风险）
//   PREFS-03 prefs 往返 + allowlist：未知键（evil / extra）一律丢弃，不落盘
//   PREFS-04 校正：组合 id 只校验格式（ps_ 开头 8 hex），非法格式收敛成空串
//   PREFS-05 只存 prefs 的仓库 → tools 仍是 null（不凭空造一段空 tools）
//   PREFS-06 无记录 → tools === null && prefs === null（两段各自独立，不是合成一个 null）
//   PREFS-07 脏 tools（不存在的 id）→ 400 且**不写盘**（已有 prefs 不被破坏）
//   PREFS-08 skipDirs 长度收敛 + trim（1000 上限），不会把整份文件撑爆
//
// 零依赖：只用 node 内置模块 + tests/lib。实例一律 startInstance 自建（绝不碰 8799 常驻实例）。
'use strict';
const fs = require('fs');
const path = require('path');
const H = require('../lib/harness');
const { createRunner, startInstance, makeRepo } = H;

const R = createRunner('项目默认值 prefs（T03a：部分更新 / 分段 null / 服务端 allowlist）');
// 断网端点：9 端口通常无人监听 → ECONNREFUSED。本组用例不做任何真实模型调用，只是为了让
// 设置能存下一份「有真实 id 的工具」用于 tools 往返。
const DEAD_BASE = 'http://127.0.0.1:9/v1';

const projFile = (inst, hash) => path.join(inst.dir, 'data', 'projects', String(hash) + '.json');
const readJsonFile = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; } };

(async () => {
  let inst = null;
  const repos = [];
  try {
    // 关掉登录：本组只验接口层数据保全，权限用例在 c16 / u14 里已有
    inst = await startInstance({ config: 'auth:\n  enabled: false' });
    const api = (m, p, b) => inst.api(m, p, b);

    const repoA = makeRepo({ 'src/a.js': 'const a = 1;\n' });
    const repoB = makeRepo({ 'src/b.js': 'const b = 1;\n' });
    const repoC = makeRepo({ 'src/c.js': 'const c = 1;\n' });
    repos.push(repoA, repoB, repoC);

    // ---- 基线：配一个真实副模型，拿到形如 m_<8hex> 的工具 id ----
    let r = await api('POST', '/api/settings', {
      provider: 'custom', baseUrl: DEAD_BASE, apiKey: 'qa-prefs-main-key', model: 'stub-prefs-main',
      agentEnabled: false, reviewAgents: [], reviewModels: []
    });
    r = await api('POST', '/api/settings', {
      reviewModels: [{
        name: 'prefs 模型', provider: 'custom', baseUrl: DEAD_BASE,
        apiKey: 'qa-prefs-sub-key', model: 'stub-prefs-sub', enabled: true
      }]
    });
    const setNow = (await api('GET', '/api/settings')).json || {};
    const toolId = String((((setNow.reviewModels || [])[0]) || {}).id || '');
    R.check('PREFS-00 准备：拿到一个真实工具 id（m_<8hex>）',
      /^m_[0-9a-f]{8}$/.test(toolId), JSON.stringify({ toolId, status: r.status }));

    // =====================================================================
    // PREFS-01 部分更新：先 tools，再 prefs → 两者都在
    // 这是本次改动最关键的一条：整体覆盖会让第二枪把 tools 清空。
    // =====================================================================
    const wantTools = { explain: [toolId], check: [] };
    const p1 = await api('POST', '/api/project-defaults', { repo: repoA.dir, tools: wantTools });
    R.check('PREFS-01 先存 tools → 200 且回包含 tools',
      p1.status === 200 && JSON.stringify(((p1.json || {}).tools) || null) === JSON.stringify(wantTools),
      p1.status + ' ' + JSON.stringify(p1.json || {}).slice(0, 200));

    // 只带 prefs 的第二枪：如果实现还是整体覆盖，下面这条会立刻红
    const p2 = await api('POST', '/api/project-defaults', { repo: repoA.dir, prefs: { skipDirs: 'docs, node_modules' } });
    R.check('PREFS-01 只存 prefs 的第二枪：回包里 tools 仍在（没被整体覆盖清空）',
      p2.status === 200 && JSON.stringify(((p2.json || {}).tools) || null) === JSON.stringify(wantTools),
      p2.status + ' ' + JSON.stringify(p2.json || {}).slice(0, 240));

    const g1 = await api('GET', '/api/project-defaults?repo=' + encodeURIComponent(repoA.dir));
    const gj1 = g1.json || {};
    R.check('PREFS-01 两次 POST 后 GET：tools 与 prefs 同时都在（真正落盘合并，不是内存假象）',
      g1.status === 200 &&
      JSON.stringify(gj1.tools || null) === JSON.stringify(wantTools) &&
      String((gj1.prefs || {}).skipDirs || '') === 'docs, node_modules',
      JSON.stringify({ tools: gj1.tools, prefs: gj1.prefs }).slice(0, 300));

    const fileA = projFile(inst, gj1.repoHash);
    const onDiskA = readJsonFile(fileA);
    R.check('PREFS-01 磁盘上同一份文件里 tools 与 prefs 并存（不靠 GET 现场拼）',
      !!onDiskA &&
      JSON.stringify(onDiskA.tools || null) === JSON.stringify(wantTools) &&
      String((onDiskA.prefs || {}).skipDirs || '') === 'docs, node_modules',
      JSON.stringify(onDiskA).slice(0, 320));

    // =====================================================================
    // PREFS-02 反向：先 prefs 再 tools → prefs 仍在（对称风险）
    // =====================================================================
    const p3 = await api('POST', '/api/project-defaults', { repo: repoA.dir, tools: { explain: [], check: [toolId] } });
    R.check('PREFS-02 再存一次 tools（这次换 check 侧）：回包里 prefs 仍在',
      p3.status === 200 && String((((p3.json || {}).prefs) || {}).skipDirs || '') === 'docs, node_modules',
      p3.status + ' ' + JSON.stringify(p3.json || {}).slice(0, 240));
    const g2 = (await api('GET', '/api/project-defaults?repo=' + encodeURIComponent(repoA.dir))).json || {};
    R.check('PREFS-02 GET：tools 已更新为最新一枪、prefs 仍是上一枪的值（互不覆盖）',
      JSON.stringify(g2.tools || null) === JSON.stringify({ explain: [], check: [toolId] }) &&
      String((g2.prefs || {}).skipDirs || '') === 'docs, node_modules',
      JSON.stringify({ tools: g2.tools, prefs: g2.prefs }).slice(0, 300));

    // =====================================================================
    // PREFS-03 prefs 往返 + allowlist：未知键一律丢弃
    // =====================================================================
    const dirtyPrefs = {
      skipDirs: 'docs', skipNonCode: true, flowchart: true, flowchartForDocs: false,
      presetExplain: 'ps_1234abcd', presetCheck: 'not-a-preset-id',
      evil: 'x', __proto__x: 1, extra: { a: 1 }, total: 99
    };
    const p4 = await api('POST', '/api/project-defaults', { repo: repoA.dir, prefs: dirtyPrefs });
    const gf = (await api('GET', '/api/project-defaults?repo=' + encodeURIComponent(repoA.dir))).json || {};
    const prefsNow = gf.prefs || {};
    R.check('PREFS-03 prefs 往返：六个白名单字段原样读回',
      p4.status === 200 &&
      prefsNow.skipDirs === 'docs' && prefsNow.skipNonCode === true && prefsNow.flowchart === true &&
      prefsNow.flowchartForDocs === false && prefsNow.presetExplain === 'ps_1234abcd',
      JSON.stringify(prefsNow).slice(0, 300));
    R.check('PREFS-03 未知键被丢弃：GET 回的 prefs 里没有 evil / extra / total',
      !Object.prototype.hasOwnProperty.call(prefsNow, 'evil') &&
      !Object.prototype.hasOwnProperty.call(prefsNow, 'extra') &&
      !Object.prototype.hasOwnProperty.call(prefsNow, 'total'),
      Object.keys(prefsNow).join(','));
    const onDisk4 = readJsonFile(projFile(inst, gf.repoHash)) || {};
    const diskPrefs = onDisk4.prefs || {};
    R.check('PREFS-03 未知键也没落盘（磁盘上 prefs 的键集合恰好是那六个字段）',
      JSON.stringify(Object.keys(diskPrefs).sort()) ===
      JSON.stringify(['flowchart', 'flowchartForDocs', 'presetCheck', 'presetExplain', 'skipDirs', 'skipNonCode']),
      Object.keys(diskPrefs).sort().join(','));
    // 顶层也只允许 repo / repoHash / tools / prefs / updatedAt（没有把整个 body 抄进去）
    R.check('PREFS-03 磁盘顶层键受控（不会把整个 body 原样抄进文件）',
      JSON.stringify(Object.keys(onDisk4).sort()) ===
      JSON.stringify(['prefs', 'repo', 'repoHash', 'tools', 'updatedAt']),
      Object.keys(onDisk4).sort().join(','));

    // =====================================================================
    // PREFS-04 组合 id 只校验格式（存在性交给前端三级回落）
    // =====================================================================
    R.check('PREFS-04 非法格式的组合 id 收敛成空串（不是 400、也不是原样存下脏 id）',
      prefsNow.presetCheck === '', JSON.stringify(prefsNow.presetCheck));

    // =====================================================================
    // PREFS-05 只存 prefs 的仓库 → tools 仍是 null（不凭空造一段空 tools）
    // =====================================================================
    const p5 = await api('POST', '/api/project-defaults', { repo: repoC.dir, prefs: { flowchart: true } });
    const g5 = (await api('GET', '/api/project-defaults?repo=' + encodeURIComponent(repoC.dir))).json || {};
    R.check('PREFS-05 只存 prefs 的仓库：tools 仍为 null（没被"补"成 {explain:[],check:[]}）',
      p5.status === 200 && g5.tools === null && (g5.prefs || {}).flowchart === true,
      JSON.stringify(g5).slice(0, 240));

    // =====================================================================
    // PREFS-06 无记录：两段各自独立成 null
    // =====================================================================
    const g6 = await api('GET', '/api/project-defaults?repo=' + encodeURIComponent(repoB.dir));
    R.check('PREFS-06 全新仓库 GET → 200 且 tools===null && prefs===null（两段各自独立，不合成一个 null）',
      g6.status === 200 && (g6.json || {}).tools === null && (g6.json || {}).prefs === null,
      g6.status + ' ' + JSON.stringify(g6.json || {}).slice(0, 200));

    // =====================================================================
    // PREFS-07 脏 tools → 400 且不写盘（已有的 prefs 不被破坏）
    // =====================================================================
    const p7 = await api('POST', '/api/project-defaults', { repo: repoA.dir, tools: { explain: ['m_deadbeef'], check: [] } });
    const g7 = (await api('GET', '/api/project-defaults?repo=' + encodeURIComponent(repoA.dir))).json || {};
    R.check('PREFS-07 不存在的工具 id → 400「工具不可用」（校验先于写盘）',
      p7.status === 400 && /工具不可用/.test(String((p7.json || {}).error || '')),
      p7.status + ' ' + JSON.stringify(p7.json || {}).slice(0, 200));
    R.check('PREFS-07 400 之后磁盘没被改动：tools 还是上一枪的值、prefs 完好',
      JSON.stringify(g7.tools || null) === JSON.stringify({ explain: [], check: [toolId] }) &&
      String((g7.prefs || {}).skipDirs || '') === 'docs',
      JSON.stringify({ tools: g7.tools, prefs: g7.prefs }).slice(0, 300));

    // =====================================================================
    // PREFS-08 skipDirs 长度收敛 + trim
    // =====================================================================
    const p8 = await api('POST', '/api/project-defaults', { repo: repoA.dir, prefs: { skipDirs: '   ' + 'a'.repeat(1200) + '   ' } });
    const g8 = (await api('GET', '/api/project-defaults?repo=' + encodeURIComponent(repoA.dir))).json || {};
    const sd = String(((g8.prefs) || {}).skipDirs || '');
    R.check('PREFS-08 skipDirs 超长被截到 1000 字符以内（不会把整份文件撑爆）',
      p8.status === 200 && sd.length <= 1000 && sd.length >= 990 && /^a+$/.test(sd), 'len=' + sd.length);
    R.check('PREFS-08 skipDirs 两端空白被 trim（前端不用自己再处理）',
      p8.status === 200 && sd === sd.trim() && !/^\s/.test(sd), JSON.stringify(sd.slice(0, 8)));
  } catch (e) {
    const where = String((e && e.stack) || '').split('\n').slice(0, 3).join(' ⏎ ');
    R.check('用例未抛异常', false, ((e && e.message) || String(e)) + ' @ ' + where);
  } finally {
    try { if (inst) inst.stop(); } catch (e) { /* silent-ok: 用例结束清理，失败不影响结论 */ }
    for (const rp of repos) { try { rp.rm(); } catch (e) { /* silent-ok: 临时仓库删不掉不影响结论 */ } }
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
