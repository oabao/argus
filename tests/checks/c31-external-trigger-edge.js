// tests/checks/c31-external-trigger-edge.js —— 外部触发 API 参数/边界/知识库生效（v2.16.0 补充，验收点 L~O）
//
// 【v2.19 变更】M4 的口径改了（设置重构 T01）：跳过目录从「平台级全局默认」改为「本次比对 + 按仓库记忆」，
//   settings.genSkipDirs / genSkipNonCode 已从设置里移除，POST 会被忽略。所以 M4 从原来的
//   「不传 skipDirs → 回落全局设置」改为「不传就是不传（payload 无过滤）+ 全局默认字段已不可写」。
//   为什么改：保留全局默认的失败模式是「隐形地少检查几个目录」，用户永远发现不了 —— 这是必须清空的那一类。
//
// 起因：用户指出「参数缺失默认值、知识库、并发、背景说明」等场景覆盖不全。对照 c30 后确认：
//   c30 已覆盖并发(I1~I4)、查询(D/E/F)、背景说明(A9~A12)，但漏了三组：
//   ① 必填参数缺失（repo/base/target 少一个）→ 400，不 NPE；
//   ② 可选参数缺失回落默认（useKb/mode/paths/skipDirs 不传时的行为）；
//   ③ 非法参数值（idem 超长 / mr 缺字段 / severity/status/limit 越界）；
//   ④ 知识库实际生效（useKb 开关真控制检索，不是只透传字段）。
// 本文件把这四组补成可执行断言（断言名带 L1/M1/N1/O1 编号，对应 tests/acceptance/external-trigger-edge.md）。
//
// 三条硬口径（与 c30 一致，后人不许放宽）：
//   ① 断言写「用户期望」，不写实现产物；
//   ② 不依赖真实大模型 / 真 git 克隆的部分写实跑断言；需集成的用 skipCase 留桩并标注；
//   ③ async 断言一律 await R.checkAsync(...)（同步 check(promise) 会把失败记成通过，项目已知坑）。
//
// 零依赖：只用 node 内置模块 + tests/lib。实例一律 startInstance 自建（绝不碰 8799 常驻实例）。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const H = require('../lib/harness');
const { createRunner, startInstance, makeRepo, ROOT } = H;

const R = createRunner('外部触发参数/边界/知识库（验收点 L~O）');

const PWD = 'qa-pass-123456';
const bodyText = (r) => String((r && r.text) || '');

function call(port, method, p, body, headers) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const h = Object.assign({ 'Content-Type': 'application/json' }, headers || {});
    if (data) h['Content-Length'] = Buffer.byteLength(data);
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: h, timeout: 30000 }, res => {
      let raw = '';
      res.on('data', d => { raw += d; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch (e) { json = null; }
        resolve({ status: res.statusCode, json, text: raw, headers: res.headers });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('请求超时 ' + method + ' ' + p)); });
    if (data) req.write(data);
    req.end();
  });
}
const COOKIE = (c) => (c ? { Cookie: c } : {});
const AUTH = (t) => (t ? { Authorization: 'Bearer ' + t } : {});

const dataDirOf = (inst) => path.join(inst.dir, 'data');
function readJob(inst, jobId) {
  try { return JSON.parse(fs.readFileSync(path.join(dataDirOf(inst), 'meta', 'jobs.' + jobId + '.json'), 'utf8')); }
  catch (e) { return null; }
}

const instances = [];
const repos = [];

(async () => {
  R.begin();
  try {
    const inst = await startInstance({ register: false });
    instances.push(inst);
    const port = inst.port;

    // 一个 owner 账号 + 拿 cookie（后续触发用它；本文件主要测参数/边界，不测角色）
    await call(port, 'POST', '/api/auth/register', { username: 'edge_owner', password: PWD, displayName: '所有者' });
    const login = await call(port, 'POST', '/api/auth/login', { username: 'edge_owner', password: PWD });
    const sc = login.headers && login.headers['set-cookie'];
    const cookie = sc ? String(Array.isArray(sc) ? sc[0] : sc).split(';')[0] : '';

    // 正常小仓库（L/M/N/O 都用它；diff 只有 src/a.js 一处小改动）
    const repo = makeRepo({ 'src/a.js': 'const x = 1;\n' }, { change: { files: { 'src/a.js': 'const x = 2;\n' } } });
    repos.push(repo);

    // =====================================================================
    // L. 必填参数缺失 → 400（不 NPE、不 500）
    // =====================================================================
    const l1 = await call(port, 'POST', '/api/generate', { base: 'main', target: 'feature' }, COOKIE(cookie));
    await R.checkAsync('L1 触发说明缺 repo → 400（明确提示缺少 repo/base/target）',
      l1.status === 400 && l1.json && /repo|base|target|缺少/i.test(String(l1.json.error || '')),
      'status=' + l1.status + ' ' + bodyText(l1).slice(0, 120));

    const l2 = await call(port, 'POST', '/api/generate', { repo: repo.dir, target: 'feature' }, COOKIE(cookie));
    await R.checkAsync('L2 触发说明缺 base → 400',
      l2.status === 400 && l2.json && /repo|base|target|缺少/i.test(String(l2.json.error || '')),
      'status=' + l2.status + ' ' + bodyText(l2).slice(0, 120));

    const l3 = await call(port, 'POST', '/api/generate', { repo: repo.dir, base: 'main' }, COOKIE(cookie));
    await R.checkAsync('L3 触发说明缺 target → 400',
      l3.status === 400 && l3.json && /repo|base|target|缺少/i.test(String(l3.json.error || '')),
      'status=' + l3.status + ' ' + bodyText(l3).slice(0, 120));

    const l4 = await call(port, 'POST', '/api/findings/generate', { repo: repo.dir, base: 'main' }, COOKIE(cookie));
    await R.checkAsync('L4 触发检查缺 target → 400（与说明同口径）',
      l4.status === 400 && l4.json && /repo|base|target|缺少/i.test(String(l4.json.error || '')),
      'status=' + l4.status + ' ' + bodyText(l4).slice(0, 120));

    const l5 = await call(port, 'POST', '/api/generate', {}, COOKIE(cookie));
    await R.checkAsync('L5 空 body {} 触发 → 400（不是 500 / NPE）',
      l5.status === 400 && l5.json && typeof l5.json.error === 'string' && l5.json.error.length > 0,
      'status=' + l5.status + ' ' + bodyText(l5).slice(0, 120));

    // =====================================================================
    // N. 非法参数值
    // =====================================================================
    const longIdem = 'x'.repeat(129);
    const n1 = await call(port, 'POST', '/api/generate', { repo: repo.dir, base: 'main', target: 'feature', idem: longIdem }, COOKIE(cookie));
    await R.checkAsync('N1 idem 超 128 字符 → 400（幂等键过长）',
      n1.status === 400 && n1.json && /幂等|过长|128|idem/i.test(String(n1.json.error || '')),
      'status=' + n1.status + ' ' + bodyText(n1).slice(0, 120));

    // N2：explain 链路 —— mr 缺 projectId → 400（设计 §3.5 明确「说明与检查都支持 mr」，验收 A15 亦然）。
    //     钉住「AI 说明缺 mr 支持」这一实现缺口：修复前会忽略 mr 直接按 repo/base/target 入队（返回 200）。
    const n2 = await call(port, 'POST', '/api/generate', { repo: repo.dir, base: 'main', target: 'feature', mr: { iid: 1 } }, COOKIE(cookie));
    await R.checkAsync('N2 AI 说明带 mr（缺 projectId）→ 应 400「mr 需要 projectId 与 iid」，而非忽略 mr 正常入队',
      n2.status === 400 && n2.json && /projectId|iid|mr/i.test(String(n2.json.error || '')),
      'status=' + n2.status + ' ' + bodyText(n2).slice(0, 160));

    // N6：findings 链路对称 —— mr 缺 projectId → 400，且**不传 repo/base/target** 也能命中 mr 校验
    //     （不会先报「缺少 repo / base / target」）。钉住「findings 的 repo 可省 + mr 分支可达」，
    //     与 N2 对称；修复前 triggerFindings 在 mr 分支之前就 400「缺少 repo / base / target」。
    const n6 = await call(port, 'POST', '/api/findings/generate', { mr: { iid: 1 } }, COOKIE(cookie));
    const n6err = String((n6.json && n6.json.error) || '');
    await R.checkAsync('N6 触发检查带 mr（缺 projectId，且不传 repo/base/target）→ 应 400「mr 需要 projectId 与 iid」，而非「缺少 repo/base/target」',
      n6.status === 400 && /projectId|iid|mr/i.test(n6err) && !/缺少/.test(n6err),
      'status=' + n6.status + ' ' + n6err.slice(0, 160));

    // findings 查询参数边界（用夹具产物测 severity/status/limit 的容错；先写一个含 findings 的 store）
    const crypto = require('crypto');
    const storeKey = (rp, b, t) => crypto.createHash('sha256').update(`${rp}|${b}|${t}`, 'utf8').digest('hex').slice(0, 16);
    const key = storeKey(repo.dir, 'main', 'feature');
    const reviewsDir = path.join(dataDirOf(inst), 'reviews');
    fs.mkdirSync(reviewsDir, { recursive: true });
    const mkF = (hid, sev, st) => ({ hunkId: hid, severity: sev, category: 'bug', confidence: 'high', title: 't' + hid, description: 'd', suggestion: 's', detectedBy: 'm', status: st || 'draft', foundAt: new Date().toISOString() });
    const fixture = {
      repo: repo.dir, base: 'main', target: 'feature',
      hunks: { aaaaaaaa: { file: 'src/a.js', body: 'x', via: 'model' }, bbbbbbbb: { file: 'src/b.js', body: 'y', via: 'model' } },
      contexts: { aaaaaaaa: { file: 'src/a.js' }, bbbbbbbb: { file: 'src/b.js' } },
      threads: {}, comments: {}, md: '',
      findings: { aaaaaaaa: [mkF('aaaaaaaa', 'blocker', 'draft')], bbbbbbbb: [mkF('bbbbbbbb', 'info', 'adopted')] },
      meta: { generatedAt: new Date().toISOString() }
    };
    fs.writeFileSync(path.join(reviewsDir, key + '.json'), JSON.stringify(fixture), 'utf8');

    const q = (qs) => call(port, 'GET', '/api/external/findings?' + qs, undefined, COOKIE(cookie));
    const rBadSev = await q('repo=' + encodeURIComponent(repo.dir) + '&base=main&target=feature&severity=bogus');
    await R.checkAsync('N3 findings 查询 severity 非法值 → 不报错，返回全部（不崩）',
      rBadSev.status === 200 && rBadSev.json && rBadSev.json.summary && rBadSev.json.summary.total === 2,
      'status=' + rBadSev.status + ' total=' + JSON.stringify(rBadSev.json && rBadSev.json.summary && rBadSev.json.summary.total));

    const rLimit0 = await q('repo=' + encodeURIComponent(repo.dir) + '&base=main&target=feature&limit=0');
    await R.checkAsync('N4 findings 查询 limit=0 越界 → 钳制到 ≥1（返回至少 1 条，不报错）',
      rLimit0.status === 200 && rLimit0.json && Array.isArray(rLimit0.json.findings) && rLimit0.json.findings.length >= 1 && rLimit0.json.findings.length <= 2,
      'status=' + rLimit0.status + ' len=' + JSON.stringify(rLimit0.json && Array.isArray(rLimit0.json.findings) ? rLimit0.json.findings.length : null));

    const rBigLimit = await q('repo=' + encodeURIComponent(repo.dir) + '&base=main&target=feature&limit=999999');
    await R.checkAsync('N4b findings 查询 limit 超大 → 钳制到 ≤500（返回不多于实际条数）',
      rBigLimit.status === 200 && rBigLimit.json && Array.isArray(rBigLimit.json.findings) && rBigLimit.json.findings.length === 2,
      'status=' + rBigLimit.status + ' len=' + JSON.stringify(rBigLimit.json && Array.isArray(rBigLimit.json.findings) ? rBigLimit.json.findings.length : null));

    const rBadStatus = await q('repo=' + encodeURIComponent(repo.dir) + '&base=main&target=feature&status=bogus');
    await R.checkAsync('N5 findings 查询 status 非法值 → 不报错（忽略过滤，返回全部）',
      rBadStatus.status === 200 && rBadStatus.json && rBadStatus.json.summary && rBadStatus.json.summary.total === 2,
      'status=' + rBadStatus.status + ' total=' + JSON.stringify(rBadStatus.json && rBadStatus.json.summary && rBadStatus.json.summary.total));

    // severity 合法值：blocker 应只回 blocker 及以上（这里只有 1 条 blocker，1 条 info）
    const rBlock = await q('repo=' + encodeURIComponent(repo.dir) + '&base=main&target=feature&severity=blocker');
    await R.checkAsync('N3b severity=blocker 合法 → 只回 blocker 及以上（info 被滤掉）',
      rBlock.status === 200 && rBlock.json && Array.isArray(rBlock.json.findings) && rBlock.json.findings.length === 1 && rBlock.json.findings[0].severity === 'blocker',
      'status=' + rBlock.status + ' len=' + JSON.stringify(rBlock.json && Array.isArray(rBlock.json.findings) ? rBlock.json.findings.length : null));

    // =====================================================================
    // M. 可选参数缺失 → 回落默认（通过 payload 落盘验证真实行为，不抄实现）
    // =====================================================================
    // M1：useKb 不传 → payload.useKb 应为 false（不检索知识库）
    const m1 = await call(port, 'POST', '/api/generate', { repo: repo.dir, base: 'main', target: 'feature', force: true }, COOKIE(cookie));
    const m1Job = m1.json && m1.json.jobId ? readJob(inst, m1.json.jobId) : null;
    await R.checkAsync('M1 触发说明不传 useKb → 默认不检索知识库（payload.useKb 为 false）',
      m1.status === 200 && m1Job && m1Job.payload && m1Job.payload.useKb === false,
      'status=' + m1.status + ' useKb=' + JSON.stringify(m1Job && m1Job.payload && m1Job.payload.useKb));

    // M2：mode 不传 → 默认 single（不 parallel、不 agent）
    const m2 = await call(port, 'POST', '/api/findings/generate', { repo: repo.dir, base: 'main', target: 'feature', confirmCost: true }, COOKIE(cookie));
    const m2Job = m2.json && m2.json.jobId ? readJob(inst, m2.json.jobId) : null;
    // 注意：findings 无模型配置时可能 400。这里只在有 job 时断言 mode 回落；若 400 则跳过（环境无模型）。
    if (m2.status === 200 && m2Job) {
      await R.checkAsync('M2 触发检查不传 mode → 默认 single（payload.mode 为 single）',
        m2Job.payload && m2Job.payload.mode === 'single',
        'mode=' + JSON.stringify(m2Job && m2Job.payload && m2Job.payload.mode));
    } else {
      R.skipCase('M2 触发检查不传 mode → 默认 single', '环境无可用模型时 findings 会 400（c30 B4 同口径），跳过');
    }

    // M4：skipDirs/skipNonCode 不传 → **不再回落全局设置**（v2.19 设置重构 T01：全局默认过滤已删）
    // 口径从「平台默认」改成「这一次比对」（确认窗 + 按仓库记忆），所以外部触发不传就是不过滤；
    // 这里先按老方式写一次 genSkipDirs（POST 必须忽略它），再验证 payload 里不会被塞过滤。
    await call(port, 'POST', '/api/settings', { genSkipDirs: 'skipme/', genSkipNonCode: false }, COOKIE(cookie)).catch(() => {});
    const repo2 = makeRepo({ 'src/a.js': 'const x=1;\n', 'skipme/b.js': 'const y=1;\n' }, { change: { files: { 'src/a.js': 'const x=2;\n' } } });
    repos.push(repo2);
    const m4 = await call(port, 'POST', '/api/generate', { repo: repo2.dir, base: 'main', target: 'feature', force: true }, COOKIE(cookie));
    const m4Job = m4.json && m4.json.jobId ? readJob(inst, m4.json.jobId) : null;
    await R.checkAsync('M4 触发不传 skipDirs → 不再回落全局设置（v2.19 起设置为不再接受 genSkipDirs，payload 无过滤）',
      m4.status === 200 && m4Job && m4Job.payload && Array.isArray(m4Job.payload.skipDirs) && m4Job.payload.skipDirs.length === 0,
      'status=' + m4.status + ' skipDirs=' + JSON.stringify(m4Job && m4Job.payload && m4Job.payload.skipDirs));
    const m4set = await call(port, 'GET', '/api/settings', undefined, COOKIE(cookie));
    await R.checkAsync('M4 全局默认过滤已从设置里移除（POST genSkipDirs 被忽略，回读恒为空）',
      String((m4set.json || {}).genSkipDirs || '') === '' && (m4set.json || {}).genSkipNonCode === false,
      JSON.stringify({ genSkipDirs: (m4set.json || {}).genSkipDirs, genSkipNonCode: (m4set.json || {}).genSkipNonCode }));

    // =====================================================================
    // O. 知识库实际生效（useKb 开关真控制检索，不是只透传字段）
    // =====================================================================
    // O1：上传一篇知识库文档 → useKb:true 触发 → payload 应带 kb 相关标识（useKb:true + kbBranchMap）
    const kbAdd = await call(port, 'POST', '/api/kb/add', { repo: repo.dir, name: '架构说明', content: '本仓库使用 config xvalue 作为核心配置，riskcheck 模块负责校验 order 流程' }, COOKIE(cookie));
    await R.checkAsync('O-pre 知识库文档上传成功', kbAdd.status === 200 && kbAdd.json && kbAdd.json.ok === true,
      'status=' + kbAdd.status + ' ' + bodyText(kbAdd).slice(0, 120));

    const o1 = await call(port, 'POST', '/api/generate', { repo: repo.dir, base: 'main', target: 'feature', useKb: true, force: true }, COOKIE(cookie));
    const o1Job = o1.json && o1.json.jobId ? readJob(inst, o1.json.jobId) : null;
    await R.checkAsync('O1 useKb:true 触发 → payload 带 useKb:true',
      o1.status === 200 && o1Job && o1Job.payload && o1Job.payload.useKb === true,
      'status=' + o1.status + ' useKb=' + JSON.stringify(o1Job && o1Job.payload && o1Job.payload.useKb));

    // O2：useKb 省略（默认 false）→ 与 O1 对照，payload.useKb === false（M1 已验证，这里做对照确认 switch 生效）
    const o2 = await call(port, 'POST', '/api/generate', { repo: repo.dir, base: 'main', target: 'feature', force: true }, COOKIE(cookie));
    const o2Job = o2.json && o2.json.jobId ? readJob(inst, o2.json.jobId) : null;
    await R.checkAsync('O2 useKb 省略 → payload.useKb 为 false（与 O1 成对照，开关真的区分）',
      o2.status === 200 && o2Job && o2Job.payload && o2Job.payload.useKb === false,
      'status=' + o2.status + ' useKb=' + JSON.stringify(o2Job && o2Job.payload && o2Job.payload.useKb));

    // O3：知识库检索真的命中文档 —— 直接单测引擎 kb.retrieve（纯逻辑，不依赖模型）
    const { createKb } = require(path.join(ROOT, 'app/src/engine/kb'));
    const { createArtifactStore } = require(path.join(ROOT, 'app/src/storage/artifactStore'));
    const artifacts = createArtifactStore({}, dataDirOf(inst));
    const kb = createKb(artifacts);
    const refs = await kb.retrieve(repo.dir, 'config xvalue riskcheck order', 3);
    await R.checkAsync('O3 知识库文档可被检索（检索命中返回非空）',
      Array.isArray(refs) && refs.length > 0 && refs.some(r => /架构|riskcheck|config/.test(r.name + r.chunk)),
      'refs=' + refs.length + ' first=' + JSON.stringify(refs[0] && refs[0].name));

    // O4：git 知识库来源缺分支 → needKbBranch（mock kbsource.precheck 返回缺分支，验证 trigger 返回 needKbBranch 路径）
    // 这是纯返回路径校验，不真连 GitLab：用一个「配置了 git 来源但 target 分支未对齐」的场景。
    // 由于需要真的 git 来源 + precheck 返回 need，这里留桩（真 GitLab 属集成环境）。
    R.skipCase('O4 git 知识库来源缺分支 → needKbBranch（含 missing 列表），不入队', '需真实 GitLab 远端或深度 mock kbsource.precheck（集成环境）');

    // 收尾清理
    for (const r of repos) { try { r.rm(); } catch (_) {} }
    for (const i of instances) { try { i.stop(); } catch (_) {} }
    process.exit(R.done() ? 1 : 0);
  } catch (e) {
    for (const r of repos) { try { r.rm(); } catch (_) {} }
    for (const i of instances) { try { i.stop(); } catch (_) {} }
    console.error('测试异常：', e && e.stack || e);
    process.exit(1);
  }
})();

