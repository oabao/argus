// tests/checks/c4-report-export.js —— 导出 / 归档报告的「完整性」验收（RPT-01 ~ RPT-06、ACCU-07）
//
// 背景：现有用例只断言「/api/report 返回 200 且 HTML 里有执行摘要」，等于只测了「会不会 500」，
// 没测「产物对不对」。用户点名的「导出报告的完整性」是四件事：
//   ① 章节齐不齐（08-报告中心.md 逐节承诺）；
//   ② 自不自包含（有没有外链 CDN / 图片 / 本地绝对路径，能不能脱机打开、发给别人）；
//   ③ 数字对不对（导出件里的改动处数 / 覆盖数 / 各严重度发现数 / 讨论条数 与 /api/store 一致）；
//   ④ 归档是不是真的「冻结快照」、删归档会不会动源产物。
//
// 本条用例全程零模型依赖：跑一次真实 /api/diff 拿到锚点与 key，然后**直接落一份产物 store**
// （说明 / 发现 / 评论线程含 @提及 / 旅程产物），后续全部走真实 HTTP 接口。
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const { startInstance, makeRepo, createRunner, httpJsonAs, login } = require('../lib/harness');

const R = createRunner('导出/归档报告完整性');

const PASS = 'qa-pass-123456';
const SEV_LABEL = { blocker: '阻塞', major: '严重', minor: '一般', info: '提示' };

// ---------- 小工具 ----------
// harness.httpJsonAs 只回 {status, json, text}，拿不到 Content-Type / Content-Disposition。
// 「导出件的文件名与 MIME」本身就是要验收的产物属性，所以这里补一个带 headers 的同款请求函数。
function apiAs(port, method, p, body, cookie) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const headers = { 'Content-Type': 'application/json' };
    if (cookie) headers.Cookie = cookie;
    if (data) headers['Content-Length'] = Buffer.byteLength(data);
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers, timeout: 30000 }, res => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', d => { raw += d; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch (e) { json = null; }
        resolve({ status: res.statusCode, headers: res.headers, json, text: raw });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('请求超时 ' + p)); });
    if (data) req.write(data);
    req.end();
  });
}

const count = (s, needle) => {
  let n = 0, i = 0;
  const h = String(needle);
  while ((i = String(s).indexOf(h, i)) >= 0) { n++; i += h.length; }
  return n;
};
const pick = (re, s) => { const m = re.exec(String(s)); return m ? m.slice(1) : null; };
// 去掉 <style> 块：样式表里也有 `.card .num` 之类的形状，容易把「取值」数错
const stripStyle = (html) => String(html).replace(/<style[\s\S]*?<\/style>/gi, '');
// 可读正文：去标签、反转义、折叠空白（「用户实际看到的那一层」）
const plain = (html) => stripStyle(html).replace(/<[^>]+>/g, ' ')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
  .replace(/\s+/g, ' ');

// ---------- 造数：一次完整评审（4 处改动 / 3 处有说明 / 5 条发现 / 3 条评论 2 个线程 / 1 份旅程） ----------
function mkFinding(id, hunkId, severity, category, title, extra) {
  return Object.assign({
    id, hunkId, severity, category,
    confidence: 'high',
    title,
    description: '`' + hunkId + '` 处存在该问题，会在边界条件下触发。',
    evidence: '调用方未做判空',
    suggestion: '补上判空与用例',
    detectedBy: 'glm-4.6',
    status: 'draft',
    foundAt: '2026-11-20T10:00:00.000Z'
  }, extra || {});
}

function mkComment(id, hunkId, file, type, author, body, extra) {
  return Object.assign({
    id, hunkId, file, type, author,
    status: 'published',
    body,
    parentId: null,
    // 与服务端 validateComment 同源：从正文里的 @xxx 提取
    mentions: [...new Set((String(body).match(/@[a-zA-Z0-9_\-\u4e00-\u9fa5]{2,32}/g) || []).map(m => m.slice(1)))],
    resolvedBy: null,
    resolvedAt: null,
    via: 'human',
    createdAt: '2026-11-20T10:30:00.000Z'
  }, extra || {});
}

function buildStore(repoDir, ids) {
  const [h1, h2, h3, h4] = ids;
  return {
    repo: repoDir,
    base: 'main',
    target: 'feature',
    hunks: {
      [h1]: {
        file: 'src/a.js',
        body: '**改动逻辑**：给 `pay()` 加了金额校验，非数字/负数直接抛错。\n\n' +
          '```js\nif (!Number.isFinite(amount) || amount <= 0) throw new Error("bad amount");\n```\n\n' +
          '**风险点**：抛错后上层没有兜底，可能把 500 抛给用户。'
      },
      [h2]: { file: 'src/b.js', body: '**改动逻辑**：把折扣计算从「先加后乘」改成先乘后加。\n**风险点**：浮点误差被放大。' },
      [h3]: { file: 'src/c.js', body: '**改动逻辑**：列表渲染改成一次遍历，边遍历边拼字符串。\n**风险点**：无。' }
      // 第 4 处（h4）故意不写说明 —— 用来核对「改动处总数 4 / 已覆盖 3 / 覆盖率 75%」
    },
    findings: {
      [h1]: [
        mkFinding('f1', h1, 'blocker', 'security', '输入未校验导致空指针', { detectedBy: 'glm-4.6' }),
        mkFinding('f2', h1, 'major', 'bug', '异常未捕获导致 500', { detectedBy: 'deepseek-chat', confidence: 'medium' })
      ],
      [h2]: [
        mkFinding('f3', h2, 'major', 'performance', '折扣循环里重复查库', { detectedBy: 'glm-4.6+deepseek-chat', status: 'adopted' })
      ],
      [h3]: [
        mkFinding('f4', h3, 'minor', 'style', '命名与项目风格不一致', { detectedBy: 'deepseek-chat', status: 'dismissed' }),
        mkFinding('f5', h3, 'info', 'design', '可以考虑抽成纯函数', { detectedBy: 'glm-4.6' })
      ]
    },
    comments: {
      [h1]: [
        mkComment('c1', h1, 'src/a.js', 'blocking', 'reviewer_ann', '这里必须修，@dev_bob 你看下上层能不能兜住'),
        mkComment('c2', h1, 'src/a.js', 'note', 'dev_bob', '已加 try/catch，请复核', { parentId: 'c1', status: 'resolved' })
      ],
      [h2]: [
        mkComment('c3', h2, 'src/b.js', 'suggestion', 'dev_bob', '折扣率可以抽成常量')
      ]
    },
    // 旅程产物（报告目前不渲染它，但导出必须不受影响、也不能把绝对路径漏出去）
    journey: {
      v: 3,
      at: '2026-11-20T10:20:00.000Z',
      mode: 'model',
      model: 'glm-4.6',
      order: [h1, h2, h3, h4],
      nodes: {
        [h1]: { t: '先看金额校验', m: '支付', k: 'logic', why: '风险最高，先看入口' },
        [h2]: { t: '再看折扣计算', m: '支付', k: 'logic' },
        [h3]: { t: '最后看列表渲染', m: '视图', k: 'ui' },
        [h4]: { t: '兜底改动', m: '未归类', k: 'other' }
      },
      edges: {},
      modules: [{ name: '支付', ids: [h1, h2] }],
      knowledge: [{ t: '金额建议用整数分存储' }],
      stats: { hunks: 4, modules: 1, knowledge: 1, coversAll: true, patched: 0, degraded: null }
    },
    meta: {
      repo: repoDir, base: 'main', target: 'feature',
      model: 'glm-4.6', findingsModel: 'deepseek-chat',
      findingsMode: 'parallel', findingsModels: ['glm-4.6', 'deepseek-chat'],
      totalHunks: 4,
      generatedAt: '2026-11-20T10:00:00.000Z',
      findingsAt: '2026-11-20T10:05:00.000Z'
    },
    // v1 兼容产物：/api/export 直接吐这份
    md: '<!-- 由 AI 代码评审平台 v2 生成 -->\n# AI 改动说明（main → feature）\n\n' +
      '### [' + h1 + '] src/a.js\n改动逻辑：加金额校验。\n',
    stats: { files: 4, hunks: 4, covered: 3, at: '2026-11-20T10:00:00.000Z' }
  };
}

function writeStore(inst, key, store) {
  const file = path.join(inst.dir, 'data', 'reviews', key + '.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(store, null, 2), 'utf8');
  return file;
}

// 从 HTML 里取「执行摘要」那一行的数字
function summaryOf(html) {
  const m = /AI 发现共 (\d+) 条：待处理 (\d+) · 已采纳 (\d+) · 已驳回 (\d+)/.exec(plain(html));
  return m ? { total: +m[1], open: +m[2], adopted: +m[3], dismissed: +m[4] } : null;
}
// 从 HTML 里取严重度卡片（.card .num）
function cardsOf(html) {
  const out = {};
  const t = stripStyle(html);
  for (const k of Object.keys(SEV_LABEL)) {
    const m = new RegExp('<div class="num">(\\d+)</div><div class="lbl">' + SEV_LABEL[k] + '</div>').exec(t);
    out[k] = m ? +m[1] : null;
  }
  return out;
}
// 取 MD「风险清单」表格的行（含表头与分隔行；遇非表格行即止）
function mdRiskRows(md) {
  const lines = String(md).split('\n');
  const start = lines.findIndex(l => /^\|\s*严重度\s*\|/.test(l));
  if (start < 0) return null;
  const rows = [];
  for (let i = start; i < lines.length; i++) {
    if (!/^\|/.test(lines[i])) break;
    rows.push(lines[i]);
  }
  return rows;
}

(async () => {
  R.begin();
  const repo = makeRepo(
    {
      'src/a.js': 'function pay(a){ return a; }\n',
      'src/b.js': 'function disc(p, r){ return p * r; }\n',
      'src/c.js': 'function list(xs){ return xs; }\n',
      'src/d.js': 'function noop(){ return 1; }\n'
    },
    {
      change: {
        files: {
          'src/a.js': 'function pay(a){ if (!Number.isFinite(a)) throw new Error("bad"); return a; }\n',
          'src/b.js': 'function disc(p, r){ return p + r; }\n',
          'src/c.js': 'function list(xs){ let s = ""; for (const x of xs) s += x; return s; }\n',
          'src/d.js': 'function noop(){ return 2; }\n'
        }
      }
    }
  );
  const repo2 = makeRepo(
    { 'lib/x.js': 'export const x = 1;\n' },
    { change: { files: { 'lib/x.js': 'export const x = 2;\n' } } }
  );
  const inst = await startInstance();
  const repoBase = path.basename(repo.dir);

  // ===================== RPT-01 数据准备 + 导出/归档/删除的角色门槛 =====================
  const cOwner = await login(inst.port, 'argus_qa', PASS);

  const mk = async (username, role) => {
    const r = await httpJsonAs(inst.port, 'POST', '/api/users/create',
      { username, password: PASS, role, displayName: username }, cOwner);
    const c = await login(inst.port, username, PASS);
    return { ok: r.status === 200 && !!r.json && r.json.ok === true && !!c, cookie: c };
  };
  const uAdmin = await mk('qa_admin', 'admin');
  const uRev = await mk('qa_reviewer', 'reviewer');
  const uDev = await mk('qa_developer', 'developer');
  const uView = await mk('qa_viewer', 'viewer');

  try {
    await R.checkAsync('RPT-01 建齐 owner/admin/reviewer/developer/viewer 五个身份并各自登录',
      !!cOwner && uAdmin.ok && uRev.ok && uDev.ok && uView.ok,
      JSON.stringify({ owner: !!cOwner, admin: uAdmin.ok, reviewer: uRev.ok, developer: uDev.ok, viewer: uView.ok }));
    const me = await httpJsonAs(inst.port, 'GET', '/api/auth/me', undefined, cOwner);
    await R.checkAsync('RPT-01 首个账号确实是 owner（归档/删归档的最终裁决者）',
      me.status === 200 && me.json && me.json.user && me.json.user.role === 'owner',
      String(me.json && me.json.user && me.json.user.role));

    // 真实跑一次 diff 拿 4 个改动锚点（不触发任何模型调用）
    const d = await httpJsonAs(inst.port, 'POST', '/api/diff',
      { repo: repo.dir, base: 'main', target: 'feature' }, cOwner);
    const key = (d.json && d.json.key) || '';
    const ids = ((d.json && d.json.files) || []).flatMap(f => f.hunks.map(h => h.id));
    await R.checkAsync('RPT-01 /api/diff 取到合法 key 与 4 个改动锚点',
      d.status === 200 && /^[0-9a-f]{16}$/.test(key) && ids.length === 4,
      `status=${d.status} key=${key} anchors=${ids.length}`);

    // /api/diff 已把 4 处上下文（contexts）落盘；在它的基础上叠说明/发现/评论/旅程，
    // 而不是整份覆盖 —— 否则报告里的「位置」列全空，等于自己把数据搞坏了。
    const diffStore = (await httpJsonAs(inst.port, 'GET', '/api/store?key=' + key, undefined, cOwner)).json || {};
    writeStore(inst, key, Object.assign({}, diffStore, buildStore(repo.dir, ids)));

    const s = (await httpJsonAs(inst.port, 'GET', '/api/store?key=' + key, undefined, cOwner)).json || {};
    const allFindings = Object.values(s.findings || {}).flat();
    const allComments = Object.values(s.comments || {}).flat();
    await R.checkAsync('RPT-01 注入的完整评审产物可经 /api/store 读回', !!s && !!s.repo, JSON.stringify(s).slice(0, 80));
    await R.checkAsync('RPT-01 产物含 4 处改动上下文（改动处总数基线=4）',
      Object.keys(s.contexts || {}).length === 4, String(Object.keys(s.contexts || {}).length));
    await R.checkAsync('RPT-01 3 处有 AI 说明、1 处故意留空（已覆盖基线=3）',
      Object.keys(s.hunks || {}).length === 3 && (s.meta || {}).totalHunks === 4,
      `${Object.keys(s.hunks || {}).length}/${(s.meta || {}).totalHunks}`);
    await R.checkAsync('RPT-01 5 条发现（blocker1/major2/minor1/info1）',
      allFindings.length === 5 &&
      allFindings.filter(f => f.severity === 'blocker').length === 1 &&
      allFindings.filter(f => f.severity === 'major').length === 2 &&
      allFindings.filter(f => f.severity === 'minor').length === 1 &&
      allFindings.filter(f => f.severity === 'info').length === 1,
      JSON.stringify(allFindings.map(f => f.severity)));
    await R.checkAsync('RPT-01 3 条评论、其中 1 条已解决（2 个话题线程）',
      allComments.length === 3 && allComments.filter(c => c.status === 'resolved').length === 1,
      `comments=${allComments.length}`);
    await R.checkAsync('RPT-01 评论里的 @提及被记录（@dev_bob）',
      allComments.some(c => (c.mentions || []).includes('dev_bob')),
      JSON.stringify(allComments.map(c => c.mentions)));
    await R.checkAsync('RPT-01 旅程产物已在 store 里（order 覆盖 4 处改动）',
      !!s.journey && Array.isArray(s.journey.order) && s.journey.order.length === 4,
      JSON.stringify(s.journey && s.journey.order));

    // --- 权限：归档需 reviewer，删除归档需 admin ---
    const arcOwner = await httpJsonAs(inst.port, 'POST', '/api/report/archive', { key }, cOwner);
    await R.checkAsync('RPT-01 权限：owner 可归档', arcOwner.status === 200 && !!arcOwner.json && arcOwner.json.ok === true, JSON.stringify(arcOwner.json).slice(0, 100));
    const arcAdmin = await httpJsonAs(inst.port, 'POST', '/api/report/archive', { key }, uAdmin.cookie);
    await R.checkAsync('RPT-01 权限：admin 可归档', arcAdmin.status === 200 && !!arcAdmin.json && arcAdmin.json.ok === true, JSON.stringify(arcAdmin.json).slice(0, 100));
    const arcRev = await httpJsonAs(inst.port, 'POST', '/api/report/archive', { key }, uRev.cookie);
    await R.checkAsync('RPT-01 权限：reviewer 可归档（门槛就是 reviewer）', arcRev.status === 200 && !!arcRev.json && arcRev.json.ok === true, JSON.stringify(arcRev.json).slice(0, 100));
    const arcDev = await httpJsonAs(inst.port, 'POST', '/api/report/archive', { key }, uDev.cookie);
    await R.checkAsync('RPT-01 权限：developer 归档被拒（403）', arcDev.status === 403, `status=${arcDev.status}`);
    const arcView = await httpJsonAs(inst.port, 'POST', '/api/report/archive', { key }, uView.cookie);
    await R.checkAsync('RPT-01 权限：viewer 归档被拒（403）', arcView.status === 403, `status=${arcView.status}`);

    const idOwner = (arcOwner.json && arcOwner.json.report && arcOwner.json.report.id) || '';
    const idAdmin = (arcAdmin.json && arcAdmin.json.report && arcAdmin.json.report.id) || '';
    const idRev = (arcRev.json && arcRev.json.report && arcRev.json.report.id) || '';

    const delRev = await httpJsonAs(inst.port, 'POST', '/api/reports/delete', { id: idRev }, uRev.cookie);
    await R.checkAsync('RPT-01 权限：reviewer 删除归档被拒（403，删归档要 admin）', delRev.status === 403, `status=${delRev.status}`);
    const stillRev = await apiAs(inst.port, 'GET', '/api/report/file?id=' + encodeURIComponent(idRev), undefined, uRev.cookie);
    await R.checkAsync('RPT-01 权限：403 之后归档件仍然在（没有被误删）', stillRev.status === 200 && stillRev.text.length > 200, String(stillRev.status));
    const delAdmin = await httpJsonAs(inst.port, 'POST', '/api/reports/delete', { id: idAdmin }, uAdmin.cookie);
    await R.checkAsync('RPT-01 权限：admin 可删除归档', delAdmin.status === 200 && !!delAdmin.json && delAdmin.json.ok === true, JSON.stringify(delAdmin.json).slice(0, 100));
    const delRevByAdmin = await httpJsonAs(inst.port, 'POST', '/api/reports/delete', { id: idRev }, uAdmin.cookie);
    await R.checkAsync('RPT-01 权限：admin 可删除别人（reviewer）建的归档', delRevByAdmin.status === 200, String(delRevByAdmin.status));
    const delOwner = await httpJsonAs(inst.port, 'POST', '/api/reports/delete', { id: idOwner }, cOwner);
    await R.checkAsync('RPT-01 权限：owner 可删除归档', delOwner.status === 200 && !!delOwner.json && delOwner.json.ok === true, JSON.stringify(delOwner.json).slice(0, 100));

    const viewExport = await apiAs(inst.port, 'GET', '/api/report?key=' + key, undefined, uView.cookie);
    await R.checkAsync('RPT-01 权限：viewer 可以导出报告（导出是只读动作）',
      viewExport.status === 200 && viewExport.text.includes('执行摘要'), String(viewExport.status));
    const anonExport = await apiAs(inst.port, 'GET', '/api/report?key=' + key, undefined, '');
    await R.checkAsync('RPT-01 权限：未登录不能导出（401）', anonExport.status === 401, String(anonExport.status));
    const listAfterPerm = (await httpJsonAs(inst.port, 'GET', '/api/reports', undefined, cOwner)).json || {};
    await R.checkAsync('RPT-01 权限：三份归档都被删干净（列表为空）',
      (listAfterPerm.items || []).length === 0, JSON.stringify((listAfterPerm.items || []).map(x => x.id)));

    // ===================== RPT-02 HTML 导出：章节齐全（含空数据不塌陷） =====================
    const htmlRes = await apiAs(inst.port, 'GET', '/api/report?key=' + key, undefined, cOwner);
    const html = htmlRes.text;
    const body = plain(html);
    await R.checkAsync('RPT-02 HTML 导出 200，Content-Type = text/html; charset=utf-8',
      htmlRes.status === 200 && /text\/html/.test(htmlRes.headers['content-type'] || '') &&
      /charset=utf-8/.test(htmlRes.headers['content-type'] || ''),
      `status=${htmlRes.status} ct=${htmlRes.headers['content-type']}`);
    await R.checkAsync('RPT-02 章节·执行摘要（结论建议与数据一致：3 条未处理的 blocker/major）',
      /<h2>执行摘要<\/h2>/.test(html) && /建议修复后合并/.test(body) &&
      /存在 3 条未处理的阻塞\/严重问题/.test(body), String(pick(/存在 \d+ 条未处理的阻塞\/严重问题/, body)));
    await R.checkAsync('RPT-02 章节·风险清单（5 条发现的标题一条不漏）',
      /<h2>风险清单/.test(html) &&
      ['输入未校验导致空指针', '异常未捕获导致 500', '折扣循环里重复查库', '命名与项目风格不一致', '可以考虑抽成纯函数']
        .every(t => body.includes(t)));
    // 每条发现在 HTML 里会渲染两处（风险清单一份 + 逐文件说明一份），所以 5 条 = 10 个字段块；
    // 两处都必须把五项字段写全 —— 少写一处，读报告的人就会看到「有结论没依据」。
    await R.checkAsync('RPT-02 风险清单：严重度/类别/置信度/处置状态/检测来源 五项都逐条落地',
      count(html, 'class="sev"') === 10 && count(html, 'class="cat"') === 10 &&
      count(html, 'class="conf"') === 10 && count(html, 'class="st"') === 10 &&
      count(html, '置信度 ') === 10 && body.includes('glm-4.6') && body.includes('deepseek-chat'),
      `sev=${count(html, 'class="sev"')} cat=${count(html, 'class="cat"')} conf=${count(html, 'class="conf"')} st=${count(html, 'class="st"')}`);
    await R.checkAsync('RPT-02 风险清单里 5 条发现都带「位置」（文件路径不丢，不是空列）',
      count(html, 'class="f-file"') === 10 && /src\/a\.js · /.test(body) && /src\/c\.js · /.test(body),
      `f-file=${count(html, 'class="f-file"')}`);
    await R.checkAsync('RPT-02 章节·逐文件说明（3 处有说明的文件都在）',
      /<h2>逐文件说明（3 处）<\/h2>/.test(html) &&
      ['src/a.js', 'src/b.js', 'src/c.js'].every(f => body.includes(f)));
    await R.checkAsync('RPT-02 逐文件说明：没有说明的第 4 处不出现在「说明」里（不虚报）',
      !body.includes('src/d.js'), 'src/d.js 没有说明，不该出现在说明章节');
    await R.checkAsync('RPT-02 章节·讨论纪要（2 个话题；作者/正文/是否已解决都在）',
      /<h2>讨论纪要（2 个话题）<\/h2>/.test(html) &&
      body.includes('reviewer_ann') && body.includes('dev_bob') &&
      body.includes('这里必须修') && body.includes('已加 try/catch') &&
      /已解决/.test(body) && /讨论中/.test(body));
    await R.checkAsync('RPT-02 讨论纪要保留 @提及（@dev_bob 不被吃掉）',
      body.includes('@dev_bob'), '导出件里应能看到原始 @ 提及');
    await R.checkAsync('RPT-02 章节·模型透明度附录（模式 + 参与模型 + 各自产出数/驳回数）',
      /附录：模型透明度/.test(body) && /多模型并行/.test(body) &&
      /glm-4\.6：报告 3 条（被人工驳回 0 条）/.test(body) &&
      /deepseek-chat：报告 3 条（被人工驳回 1 条）/.test(body),
      body.slice(body.indexOf('模型透明度'), body.indexOf('模型透明度') + 140));
    await R.checkAsync('RPT-02 处置状态逐条标注在对应发现上（1 条已采纳 / 1 条已驳回）',
      /class="finding sev-major st-adopted"/.test(html) && /class="finding sev-minor st-dismissed"/.test(html),
      '采纳/驳回要落在对应条目上，不能只统计不标注');
    await R.checkAsync('RPT-02 页脚写明工具与「人守门」口径',
      /智鉴 Argus/.test(body) && /采纳\/驳回由评审人决定/.test(body));

    // ---- 空数据导出：章节不能塌陷 ----
    const d2 = await httpJsonAs(inst.port, 'POST', '/api/diff',
      { repo: repo2.dir, base: 'main', target: 'feature' }, cOwner);
    const key2 = (d2.json && d2.json.key) || '';
    const ids2 = ((d2.json && d2.json.files) || []).flatMap(f => f.hunks.map(h => h.id));
    await R.checkAsync('RPT-02 空数据场景：第二份评审拿到 key 与锚点',
      d2.status === 200 && /^[0-9a-f]{16}$/.test(key2) && ids2.length === 1,
      `status=${d2.status} anchors=${ids2.length}`);
    writeStore(inst, key2, {
      repo: repo2.dir, base: 'main', target: 'feature',
      hunks: { [ids2[0]]: { file: 'lib/x.js', body: '**改动逻辑**：把常量从 1 改成 2。' } },
      contexts: {}, findings: {}, comments: {},
      md: '# AI 改动说明\n',
      meta: {
        repo: repo2.dir, base: 'main', target: 'feature',
        model: 'glm-4.6', findingsModel: 'glm-4.6', findingsMode: 'single', findingsModels: ['glm-4.6'],
        totalHunks: 1, generatedAt: '2026-11-20T11:00:00.000Z'
      }
    });
    const empty = await apiAs(inst.port, 'GET', '/api/report?key=' + key2, undefined, cOwner);
    const ehtml = empty.text;
    const ebody = plain(ehtml);
    await R.checkAsync('RPT-02 空数据：没有发现也能导出（200 且有内容）',
      empty.status === 200 && ehtml.length > 500, `status=${empty.status} len=${ehtml.length}`);
    await R.checkAsync('RPT-02 空数据：执行摘要章节仍在，并给出「未发现」类说明',
      /<h2>执行摘要<\/h2>/.test(ehtml) && /未生成评审发现|未检查出问题|未发现问题/.test(ebody),
      ebody.slice(0, 120));
    await R.checkAsync('RPT-02 空数据：风险清单章节仍在，并明确写「无 AI 评审发现」',
      /<h2>风险清单/.test(ehtml) && /无 AI 评审发现/.test(ebody), '空章节标题必须在，且要有说明文案');
    await R.checkAsync('RPT-02 空数据：逐文件说明章节仍在（1 处）', /<h2>逐文件说明（1 处）<\/h2>/.test(ehtml));
    await R.checkAsync('RPT-02 空数据：模型透明度附录给出「报告 0 条」而不是整节消失',
      /附录：模型透明度/.test(ebody) && /glm-4\.6：报告 0 条/.test(ebody), ebody.slice(-140));
    await R.checkAsync('RPT-02 空数据：结论是「无发现」而不是「建议修复后合并」',
      /无发现/.test(ebody) && !/建议修复后合并/.test(ebody));
    await R.checkAsync('RPT-02 空数据：不出现「undefined / NaN / {{」这类空数据占位残留',
      !/undefined/.test(ehtml) && !/\bNaN\b/.test(ehtml) && !/\{\{/.test(ehtml));

    // ===================== RPT-03 HTML 自包含 / 占位符 / 文件名 =====================
    const refs = [...html.matchAll(/(?:src|href)\s*=\s*"([^"]*)"/gi)].map(m => m[1]);
    const badRefs = refs.filter(u => !/^#/.test(u) && !/^mailto:/i.test(u));
    await R.checkAsync('RPT-03 自包含：src/href 只允许 #锚点 与 mailto（无外链 CDN）',
      badRefs.length === 0, JSON.stringify(badRefs.slice(0, 5)));
    await R.checkAsync('RPT-03 自包含：不引用任何 http(s) 资源（含 CSS url()）',
      !/src\s*=\s*"https?:/i.test(html) && !/href\s*=\s*"https?:/i.test(html) &&
      !/url\(\s*['"]?https?:/i.test(html) && !/@import/i.test(html));
    await R.checkAsync('RPT-03 自包含：没有 <script> / <link> / <iframe>（脱机可打开、不发请求）',
      !/<script/i.test(html) && !/<link\b/i.test(html) && !/<iframe/i.test(html));
    await R.checkAsync('RPT-03 自包含：没有外链图片；图/表一律 CSS 绘制或用 data: 内联',
      [...html.matchAll(/<img\b[^>]*>/gi)].every(t => /src\s*=\s*"data:/i.test(t[0])),
      JSON.stringify((html.match(/<img\b[^>]*>/gi) || []).slice(0, 3)));
    await R.checkAsync('RPT-03 自包含：正文不含本机绝对路径（/Users/、/private/var/、file://）',
      !/\/Users\//.test(html) && !/file:\/\//i.test(html) && !/\/private\/var\//.test(html) &&
      !new RegExp(repo.dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(html),
      String(pick(/(\/Users\/[^"'<>\s]{0,40})/, html) || ''));
    await R.checkAsync('RPT-03 自包含：样式全部内联在 <style> 块里（含主题色，无外部字体）',
      /<style>/.test(html) && /#3B5BDB/.test(html) && !/@font-face/i.test(html));
    await R.checkAsync('RPT-03 无未替换占位符：不出现 undefined',
      !/undefined/.test(html), String(pick(/(.{0,30}undefined.{0,30})/, html) || ''));
    await R.checkAsync('RPT-03 无未替换占位符：不出现裸 null',
      !/\bnull\b/.test(html), String(pick(/(.{0,30}\bnull\b.{0,30})/, html) || ''));
    await R.checkAsync('RPT-03 无未替换占位符：不出现 NaN',
      !/\bNaN\b/.test(html), String(pick(/(.{0,30}\bNaN\b.{0,30})/, html) || ''));
    await R.checkAsync('RPT-03 无未替换占位符：不出现 {{ }} 模板残留',
      !/\{\{/.test(body) && !/\}\}/.test(body),
      String(pick(/(.{0,30}\{\{.{0,30})/, body) || ''));
    await R.checkAsync('RPT-03 无未替换占位符：不出现 [object Object]',
      !/\[object Object\]/.test(html));
    await R.checkAsync('RPT-03 无未替换占位符：不出现空标签占位（如「说明 ?/」）',
      !/说明 \?\/|处（—%）|报告 \? 条/.test(body), String(pick(/说明 [^ ]{0,8}处/, body) || ''));
    const cdHtml = htmlRes.headers['content-disposition'] || '';
    await R.checkAsync('RPT-03 文件名：HTML 走附件下载、扩展名 .html、含仓库名可辨识',
      /attachment/i.test(cdHtml) && /\.html"/i.test(cdHtml) && cdHtml.includes(repoBase), cdHtml);
    await R.checkAsync('RPT-03 文件名：不含路径分隔符/空格（下载到别的机器不会炸）',
      !/[\\/ ]/.test(cdHtml.replace(/^attachment;\s*filename="/i, '').replace(/"$/, '')), cdHtml);
    await R.checkAsync('RPT-03 正文可辨识分支与生成时间（文件名只给仓库名，靠正文区分同一仓库多分支）',
      body.includes('main → feature') && /2026-11-20/.test(body),
      '标题/头部应写清比较范围与生成时间');
    await R.checkAsync('RPT-03 声明 charset 与 lang（中文不乱码、打印不乱码）',
      /<meta charset="utf-8">/i.test(html) && /<html lang="zh-CN">/.test(html));

    // ===================== RPT-04 Markdown 导出：结构规范 =====================
    const mdRes = await apiAs(inst.port, 'GET', '/api/report?key=' + key + '&format=md', undefined, cOwner);
    const md = mdRes.text;
    await R.checkAsync('RPT-04 MD 导出 200，Content-Type = text/markdown',
      mdRes.status === 200 && /text\/markdown/.test(mdRes.headers['content-type'] || ''),
      `status=${mdRes.status} ct=${mdRes.headers['content-type']}`);
    const mdCd = mdRes.headers['content-disposition'] || '';
    await R.checkAsync('RPT-04 MD 文件名带仓库名与 .md 扩展名',
      /attachment/i.test(mdCd) && /\.md"/i.test(mdCd) && mdCd.includes(repoBase), mdCd);
    const wantHeads = ['## 执行摘要', '## 风险清单', '## 逐文件说明', '## 讨论纪要', '## 附录：模型透明度'];
    await R.checkAsync('RPT-04 MD 五个承诺章节齐全',
      wantHeads.every(h => md.includes(h)), JSON.stringify(wantHeads.filter(h => !md.includes(h))));
    const fences = (md.match(/^\s*```/gm) || []).length;
    await R.checkAsync('RPT-04 代码块成对闭合（``` 计数为偶数）',
      fences > 0 && fences % 2 === 0, 'fences=' + fences);
    const rows = mdRiskRows(md);
    await R.checkAsync('RPT-04 风险清单表格存在（表头 + 分隔行 + 数据行）',
      !!rows && rows.length >= 3, rows ? String(rows.length) : 'null');
    const pipes = (rows || []).map(l => l.split('|').length);
    await R.checkAsync('RPT-04 表格每行列数一致（不出现「少一列」的断表）',
      pipes.length > 0 && pipes.every(n => n === pipes[0]), JSON.stringify(pipes));
    await R.checkAsync('RPT-04 表格是 5 列（严重度/类别/位置/问题/状态 → 7 个分隔符）',
      pipes.length > 0 && pipes[0] === 7, JSON.stringify(pipes[0]));
    await R.checkAsync('RPT-04 表格数据行 = 发现条数 5（表头与分隔行不算）',
      !!rows && rows.length - 2 === 5, rows ? String(rows.length - 2) : 'null');
    const heads = (md.match(/^(#{1,6})\s+\S/gm) || []).map(h => h.trim().split(' ')[0].length);
    let jump = 0;
    for (let i = 1; i < heads.length; i++) if (heads[i] > heads[i - 1] + 1) jump++;
    await R.checkAsync('RPT-04 标题层级不跳级（# → ## → ### 逐级，首级为 #）',
      heads.length > 5 && heads[0] === 1 && jump === 0, `levels=${heads.join('')} jumps=${jump}`);
    await R.checkAsync('RPT-04 MD 无未替换占位符（undefined/NaN/{{/[object Object]）',
      !/undefined/.test(md) && !/\bNaN\b/.test(md) && !/\{\{/.test(md) && !/\[object Object\]/.test(md),
      String(pick(/(.{0,30}(undefined|NaN).{0,30})/, md) || ''));
    const v1 = await apiAs(inst.port, 'GET', '/api/export?key=' + key, undefined, cOwner);
    await R.checkAsync('RPT-04 v1 兼容 AI_REVIEW.md 仍可导出（INV 不破坏）',
      v1.status === 200 && /AI 改动说明/.test(v1.text), `status=${v1.status}`);
    await R.checkAsync('RPT-04 v1 文件名仍是约定的 AI_REVIEW.md',
      /filename="AI_REVIEW\.md"/.test(v1.headers['content-disposition'] || ''),
      v1.headers['content-disposition']);

    // ===================== ACCU-07 数字对账（导出件 ↔ /api/store，四处逐一比对） =====================
    const s2 = (await httpJsonAs(inst.port, 'GET', '/api/store?key=' + key, undefined, cOwner)).json || {};
    const truth = {
      totalHunks: (s2.meta || {}).totalHunks,
      covered: Object.keys(s2.hunks || {}).length,
      findings: Object.values(s2.findings || {}).flat(),
      comments: Object.values(s2.comments || {}).flat()
    };
    const truthBySev = { blocker: 0, major: 0, minor: 0, info: 0 };
    truth.findings.forEach(f => { if (truthBySev[f.severity] !== undefined) truthBySev[f.severity]++; });

    const sum = summaryOf(html);
    const cards = cardsOf(html);
    const cover = pick(/说明 (\d+)\/(\d+) 处（/, body);
    const pct = pick(/说明 \d+\/\d+ 处（([^）]*)）/, body);
    const hunksCount = pick(/逐文件说明（(\d+) 处）/, body);
    const topicCount = pick(/讨论纪要（(\d+) 个话题）/, body);
    const mdRows = mdRiskRows(md) || [];

    await R.checkAsync('ACCU-07 ①改动处总数：导出件「说明 X/Y」的 Y = store.meta.totalHunks',
      !!cover && +cover[1] === truth.totalHunks, `导出=${cover && cover[1]} store=${truth.totalHunks}`);
    await R.checkAsync('ACCU-07 ②已覆盖数：导出件「说明 X/Y」的 X = store 有说明的处数',
      !!cover && +cover[0] === truth.covered, `导出=${cover && cover[0]} store=${truth.covered}`);
    await R.checkAsync('ACCU-07 ②已覆盖数：逐文件说明（N 处）也等于已覆盖数',
      !!hunksCount && +hunksCount[0] === truth.covered, `导出=${hunksCount && hunksCount[0]} store=${truth.covered}`);
    await R.checkAsync('ACCU-07 ②覆盖率 = round(已覆盖/总数×100)（3/4 → 75%）',
      !!pct && pct[0] === Math.round(truth.covered / truth.totalHunks * 100) + '%',
      `导出=${pct && pct[0]} 期望=${Math.round(truth.covered / truth.totalHunks * 100)}%`);
    await R.checkAsync('ACCU-07 ③发现总数：导出件 = store 实际条数',
      !!sum && sum.total === truth.findings.length, `导出=${sum && sum.total} store=${truth.findings.length}`);
    await R.checkAsync('ACCU-07 ③严重度 blocker：卡片 = store 实际',
      cards.blocker === truthBySev.blocker, `导出=${cards.blocker} store=${truthBySev.blocker}`);
    await R.checkAsync('ACCU-07 ③严重度 major：卡片 = store 实际',
      cards.major === truthBySev.major, `导出=${cards.major} store=${truthBySev.major}`);
    await R.checkAsync('ACCU-07 ③严重度 minor：卡片 = store 实际',
      cards.minor === truthBySev.minor, `导出=${cards.minor} store=${truthBySev.minor}`);
    await R.checkAsync('ACCU-07 ③严重度 info：卡片 = store 实际',
      cards.info === truthBySev.info, `导出=${cards.info} store=${truthBySev.info}`);
    await R.checkAsync('ACCU-07 ③四个严重度卡片之和 = 发现总数（不能有「漏计的严重度」）',
      cards.blocker + cards.major + cards.minor + cards.info === truth.findings.length, JSON.stringify(cards));
    await R.checkAsync('ACCU-07 ③待处理/已采纳/已驳回 三项与 store 逐项一致',
      !!sum &&
      sum.open === truth.findings.filter(f => f.status === 'draft').length &&
      sum.adopted === truth.findings.filter(f => f.status === 'adopted').length &&
      sum.dismissed === truth.findings.filter(f => f.status === 'dismissed').length,
      `导出=${JSON.stringify(sum)}`);
    await R.checkAsync('ACCU-07 ③MD 风险清单数据行也等于发现总数（MD 与 HTML 同口径）',
      mdRows.length - 2 === truth.findings.length, `md=${mdRows.length - 2} store=${truth.findings.length}`);
    await R.checkAsync('ACCU-07 ④讨论话题数：导出件 = 实际线程数（2）',
      !!topicCount && +topicCount[0] === 2, `导出=${topicCount && topicCount[0]}`);
    await R.checkAsync('ACCU-07 ④讨论条数：导出件里的消息条数 = store 评论条数（3）',
      count(html, 'class="cm-msg') === truth.comments.length,
      `导出=${count(html, 'class="cm-msg')} store=${truth.comments.length}`);
    await R.checkAsync('ACCU-07 报告头部不虚报覆盖率（说明 3 处 / 共 4 处，不是 4/4）',
      !!cover && +cover[0] === 3 && +cover[1] === 4, JSON.stringify(cover));

    // ===================== RPT-05 归档 = 冻结快照 =====================
    const arc = await httpJsonAs(inst.port, 'POST', '/api/report/archive', { key, via: 'manual' }, cOwner);
    const arcEntry = (arc.json && arc.json.report) || {};
    const arcId = arcEntry.id || '';
    await R.checkAsync('RPT-05 归档成功并拿到 12 位十六进制 id',
      arc.status === 200 && /^[0-9a-f]{12}$/.test(arcId), `id=${arcId}`);
    await R.checkAsync('RPT-05 归档索引条目内容完整（结论/严重度计数/模型/归档人/大小）',
      arcEntry.verdict === '建议修复后合并' &&
      !!arcEntry.findings && arcEntry.findings.total === 5 &&
      !!arcEntry.findings.bySeverity && arcEntry.findings.bySeverity.blocker === 1 &&
      arcEntry.findingsModel === 'deepseek-chat' &&
      // createdBy 用「显示名优先、回退用户名」（v2.15.20 起 actorOf 是这么算的，见 06-协作 文档），
      // 所以这里两种都接受；钉死成用户名会在用户改了显示名之后无意义地红。
      (arcEntry.createdBy === 'argus_qa' || arcEntry.createdBy === 'QA') &&
      arcEntry.archivedBy === 'manual' && arcEntry.size > 500,
      JSON.stringify(arcEntry).slice(0, 240));
    const arcFile1 = await apiAs(inst.port, 'GET', '/api/report/file?id=' + encodeURIComponent(arcId), undefined, cOwner);
    const arch1 = arcFile1.text;
    await R.checkAsync('RPT-05 归档件可读，且是完整报告（含 5 条发现）',
      arcFile1.status === 200 && arch1.length > 500 && !!summaryOf(arch1) && summaryOf(arch1).total === 5,
      `status=${arcFile1.status} total=${summaryOf(arch1) && summaryOf(arch1).total}`);

    // —— 归档之后改源产物：再加一条 blocker、改第 1 处说明文字 ——
    const live = (await httpJsonAs(inst.port, 'GET', '/api/store?key=' + key, undefined, cOwner)).json;
    live.findings[ids[0]].push(mkFinding('f6', ids[0], 'blocker', 'concurrency', '归档之后才出现的并发问题', { detectedBy: 'glm-4.6' }));
    live.hunks[ids[0]].body = '**改动逻辑**：这段说明在归档之后被改写了（新版本）。';
    writeStore(inst, key, live);

    const live2 = (await httpJsonAs(inst.port, 'GET', '/api/store?key=' + key, undefined, cOwner)).json || {};
    const liveFindings = Object.values(live2.findings || {}).flat();
    await R.checkAsync('RPT-05 源产物确实变了（发现 5 → 6，说明文字已改写）',
      liveFindings.length === 6 && /归档之后被改写/.test(JSON.stringify(live2.hunks)),
      `findings=${liveFindings.length}`);

    const arcFile2 = await apiAs(inst.port, 'GET', '/api/report/file?id=' + encodeURIComponent(arcId), undefined, cOwner);
    const arch2 = arcFile2.text;
    await R.checkAsync('RPT-05 归档件仍是旧发现数（冻结：还是 5 条，不是 6 条）',
      !!summaryOf(arch2) && summaryOf(arch2).total === 5, `归档件=${summaryOf(arch2) && summaryOf(arch2).total}`);
    await R.checkAsync('RPT-05 归档件里查不到归档之后新增的那条发现',
      !arch2.includes('归档之后才出现的并发问题'));
    await R.checkAsync('RPT-05 归档件仍是旧说明文字（不含归档后改写的版本）',
      !arch2.includes('这段说明在归档之后被改写了'), '冻结快照被源产物改动污染了');
    await R.checkAsync('RPT-05 归档件逐字节不变（两次读取完全一致，size 与索引登记一致）',
      arch1 === arch2 && Buffer.byteLength(arch2) === arcEntry.size,
      `${Buffer.byteLength(arch2)} vs ${arcEntry.size}`);
    const list2 = (await httpJsonAs(inst.port, 'GET', '/api/reports', undefined, cOwner)).json || {};
    const row2 = (list2.items || []).find(x => x.id === arcId) || {};
    await R.checkAsync('RPT-05 归档列表里那条记录内容不变（数字/结论/时间/size 都没被溯源改写）',
      !!row2.findings && row2.findings.total === 5 && row2.verdict === arcEntry.verdict &&
      row2.size === arcEntry.size && row2.createdAt === arcEntry.createdAt,
      JSON.stringify(row2).slice(0, 240));
    const freshRes = await apiAs(inst.port, 'GET', '/api/report?key=' + key, undefined, cOwner);
    const freshSum = summaryOf(freshRes.text);
    await R.checkAsync('RPT-05 同一 key 的即时导出拿到新内容 6 条（与归档件 5 条形成对照）',
      freshRes.status === 200 && !!freshSum && freshSum.total === 6,
      `即时导出=${freshSum && freshSum.total} 归档件=5`);

    // ===================== RPT-06 删除归档不影响源产物 =====================
    const del = await httpJsonAs(inst.port, 'POST', '/api/reports/delete', { id: arcId }, cOwner);
    await R.checkAsync('RPT-06 删除归档成功（200 ok）',
      del.status === 200 && !!del.json && del.json.ok === true, JSON.stringify(del.json).slice(0, 100));
    const list3 = (await httpJsonAs(inst.port, 'GET', '/api/reports', undefined, cOwner)).json || {};
    await R.checkAsync('RPT-06 归档列表里已经没有这条记录',
      !(list3.items || []).some(x => x.id === arcId), JSON.stringify((list3.items || []).map(x => x.id)));
    const gone = await apiAs(inst.port, 'GET', '/api/report/file?id=' + encodeURIComponent(arcId), undefined, cOwner);
    await R.checkAsync('RPT-06 归档文件本身也取不到了（404，不只是隐藏索引）',
      gone.status === 404, String(gone.status));
    const after = (await httpJsonAs(inst.port, 'GET', '/api/store?key=' + key, undefined, cOwner)).json || {};
    const afterFindings = Object.values(after.findings || {}).flat();
    const afterComments = Object.values(after.comments || {}).flat();
    await R.checkAsync('RPT-06 源产物·说明还在（3 处未被连带删除）',
      Object.keys(after.hunks || {}).length === 3, String(Object.keys(after.hunks || {}).length));
    await R.checkAsync('RPT-06 源产物·发现还在（6 条未被连带删除）',
      afterFindings.length === 6, String(afterFindings.length));
    await R.checkAsync('RPT-06 源产物·评论还在（3 条未被连带删除）',
      afterComments.length === 3, String(afterComments.length));
    await R.checkAsync('RPT-06 源产物·说明文字仍是被改写后的版本（没被回滚）',
      /归档之后被改写/.test(JSON.stringify(after.hunks)));
    const reexport = await apiAs(inst.port, 'GET', '/api/report?key=' + key, undefined, cOwner);
    const reHtml = reexport.text;
    await R.checkAsync('RPT-06 删归档后还能重新导出同一份报告（200、含最新 6 条）',
      reexport.status === 200 && !!summaryOf(reHtml) && summaryOf(reHtml).total === 6,
      `status=${reexport.status} total=${summaryOf(reHtml) && summaryOf(reHtml).total}`);
    await R.checkAsync('RPT-06 重新导出与删除前同口径（说明 3/4 处、覆盖率 75%）',
      /说明 3\/4 处（75%）/.test(plain(reHtml)),
      String(pick(/说明 \d+\/\d+ 处（[^）]*）/, plain(reHtml)) || ''));
    const rearc = await httpJsonAs(inst.port, 'POST', '/api/report/archive', { key }, cOwner);
    const reId = (rearc.json && rearc.json.report && rearc.json.report.id) || '';
    await R.checkAsync('RPT-06 删除后还能重新归档，且是新 id（不复用旧 id）',
      rearc.status === 200 && /^[0-9a-f]{12}$/.test(reId) && reId !== arcId, `new=${reId} old=${arcId}`);
    const list4 = (await httpJsonAs(inst.port, 'GET', '/api/reports', undefined, cOwner)).json || {};
    await R.checkAsync('RPT-06 重新归档后列表只有这一条（旧的确实删掉了）',
      (list4.items || []).length === 1 && (list4.items || [])[0].id === reId,
      JSON.stringify((list4.items || []).map(x => x.id)));
    await R.checkAsync('RPT-06 重新归档的快照是「最新」内容（6 条），不是旧快照复活',
      (list4.items || [])[0] && (list4.items || [])[0].findings.total === 6,
      String((list4.items || [])[0] && (list4.items || [])[0].findings.total));
  } finally {
    inst.stop();
    repo.rm();
    repo2.rm();
  }
  process.exit(R.done() ? 1 : 0);
})();
