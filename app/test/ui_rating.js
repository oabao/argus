// 评级 M4：隔离实例、真实角色与冻结快照。仅对故障分支注入 HTTP 错误。
'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { fakeSmtp } = require('../../tests/lib/fake-smtp');
const { createRunner, startInstance } = require('../../tests/lib/harness');
const { LocalFsArtifactStore } = require('../src/storage/artifactStore');
const { fingerprintOf } = require('../src/core/diffparse');

const runner = createRunner('代码走读评级 UI');
const head = 'a'.repeat(40), hid = '11111111', tid = '22222222';
const code = { path: 'src/order.js', line: 10, revision: head };
const test = { path: 'test/order.js', line: 20, revision: head };
const title = '重试 <b>重复写入</b>';
const previewPath = '/api/rating/mail/preview';

function fixture() {
  const repo = 'gitlab-mr:gli_aaaaaaaa:7!3', at = new Date().toISOString();
  const diffFingerprint = fingerprintOf([hid, tid]);
  const criteriaResults = [];
  const testRuns = [];
  for (const [i, scenario] of ['main', 'boundary', 'integration'].entries()) {
    const runId = 'run-' + i, independent = scenario === 'integration';
    testRuns.push({ id: runId, scenario, independent, headSha: head, path: test.path, line: test.line,
      artifactId: runId + '.xml', result: 'passed', assertion: '核对订单状态', actual: 1 });
    for (const [prefix, ref] of [['CODE', code], ['TEST', test]]) {
      criteriaResults.push({ criterionId: prefix + '-' + (i + 1), behavior: hid, outcome: 'met', decisionSource: 'human',
        confirmedBy: 'qa', reason: '订单结果符合约定', independent, runId,
        evidenceRefs: [ref, { artifactId: runId + '.xml', revision: head }] });
    }
  }
  const confirmation = { status: 'confirmed', authorized: true, by: 'qa', at, project: repo, headSha: head,
    revision: 1, applicableToTarget: true, unresolved: true, severity: 'major', dimension: 'code',
    contract: '单次写入', trigger: '重试', impact: '产生两笔订单', reason: '核对目标修订与写入次数',
    owner: '维护人甲', disposition: '修复后复核', evidenceRefs: [code] };
  return { repo, base: 'main', target: 'feature', stats: { files: 2, hunks: 2 },
    mr: { projectId: '7', iid: '3', instanceId: 'gli_aaaaaaaa', lastCommit: head, title: '订单重试',
      targetBranch: 'main', sourceBranch: 'feature', projectPath: 'team/orders' },
    meta: { headSha: head, diffFingerprint, diffIds: [hid, tid] },
    diffSnapshot: { headSha: head, baseSha: 'b'.repeat(40), diffFingerprint },
    contexts: { [hid]: { file: code.path, header: '@@ -10 +10 @@', diffText: '-return 0\n+return 1' },
      [tid]: { file: test.path, header: '@@ -19,0 +20 @@', diffText: '+assert.equal(order(), 1)' } },
    md: '# 订单改动说明',
    hunks: { [hid]: { file: code.path, body: '更新订单状态', sourceHeadSha: head },
      [tid]: { file: test.path, body: '核对订单结果', sourceHeadSha: head } },
    findingStates: { [hid]: 'fresh', [tid]: 'fresh' },
    findings: { [hid]: [{ id: 'adopted', hunkId: hid, title, status: 'adopted', severity: 'major', fv: 1, confirmation },
      { id: 'pending', hunkId: hid, title: '清理时机待查', status: 'draft', severity: 'minor' }] },
    comments: { [hid]: [{ id: 'manual', hunkId: hid, revision: 1, status: 'published', author: 'qa', via: 'human',
      createdAt: at, type: 'blocking', body: '人工复查超时', confirmation: { ...confirmation, adopted: true,
        contract: '超时回执', severity: 'minor', summary: '超时回执遗漏' } }] },
    ratingEvidence: { headSha: head, diffFingerprint, scope: { behaviors: [hid], keyFiles: [code.path] }, criteriaResults, testRuns } };
}

async function run() {
  runner.begin();
  const inst = await startInstance({ env: { ARGUS_SMTP_PASS: '' } });
  let browser;
  try {
    const artifacts = new LocalFsArtifactStore(path.join(inst.dir, 'data'));
    const store = fixture(), key = artifacts.storeKey(store.repo, store.base, store.target);
    artifacts.saveReview(key, store);
    const read = '/api/rating?key=' + key;
    const generate = '/api/rating/generate';
    const standard = (await inst.api('GET', '/api/rating/standard')).json.standard;
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH });
    const errors = [];
    async function openAs(role) {
      const username = 'ui_' + role, password = 'rating-test-pass';
      const created = await inst.api('POST', '/api/users/create', { username, role, password });
      assert.equal(created.status, 200, created.text);
      const ctx = await browser.newContext({ baseURL: inst.url, viewport: { width: 1440, height: 900 } });
      const login = await ctx.request.post('/api/auth/login', { data: { username, password } });
      assert.equal(login.status(), 200);
      const page = await ctx.newPage();
      page.on('pageerror', err => errors.push(err.message));
      page.on('console', msg => {
        // 只忽略特意注入的网络错误以及默认图标缺失，应用脚本抛错始终记录。
        if (msg.type() !== 'error') return;
        const url = msg.location().url;
        if (/Failed to load resource/.test(msg.text()) && (page.expectedFailures.has(url) || url.endsWith('/favicon.ico'))) return;
        errors.push(msg.text() + ' ' + url);
      });
      page.expectedFailures = new Set();
      await page.goto('/');
      await page.locator('#userChip').filter({ hasText: username }).waitFor();
      return page;
    }

    async function openDrawer(page, label) {
      await page.waitForFunction(() => !document.querySelector('#jrTab').disabled);
      assert.ok((await page.evaluate(() => window.ArgusJourney.open())).ok);
      await page.locator('#btnRating').filter({ hasText: label }).waitFor();
    }
    const closeCard = page => page.locator('#ratingMask .mask-x').click();
    const grade = page => page.locator('#ratingBody .rating-grade');
    const viewer = await openAs('viewer');
    const standardBtn = viewer.locator('#btnReports + #btnRatingStandard');
    assert.equal(await standardBtn.textContent(), '评级标准');
    assert.ok(await viewer.locator('#btnRating').isDisabled());
    assert.match(await viewer.locator('#btnRating').getAttribute('title'), /加载比对/);
    await standardBtn.click();
    const rules = viewer.locator('#ratingStandardMask');
    await rules.getByRole('heading', { name: '修改记录' }).waitFor();
    const rulesText = await rules.innerText();
    for (const s of [standard.version, standard.effectiveAt, standard.algorithm, standard.formalIssueRule, standard.changeSummary,
      ...standard.dimensions.flatMap(d => d.criteria.flatMap(c => [c.id, c.level, c.description])),
      ...standard.gates.map(g => g.id), ...standard.confidenceRules.map(c => c.condition)]) assert.ok(rulesText.includes(s), s);
    assert.equal(await rules.locator('input, select, textarea, [contenteditable=true]').count(), 0);
    assert.deepEqual(errors, []);
    runner.check('未加载比对时禁用评级，viewer 可查完整只读标准且控制台无错', true);
    await rules.locator('.mask-x').click();

    // 深链由页面启动流程读取。切换查询串，让浏览器重新加载文档。
    const review = '/?ui_rating=1#/review/' + key;
    const reviewer = await openAs('reviewer');
    const empty = { ...store, md: '', hunks: {}, findings: { [hid]: [] }, comments: { [hid]: [] },
      findingStates: {}, ratingEvidence: null };
    artifacts.saveReview(key, empty);
    // 暂缓工具池响应，把组合读取完成和后续 seedDefaultPreset / refreshPresetPickers 分开。
    const settingsUrl = inst.url + '/api/settings';
    let resumeSettings;
    const settingsReady = new Promise(resolve => { resumeSettings = resolve; });
    let pendingSettings = 0;
    const delaySettings = async route => {
      pendingSettings++;
      try {
        await settingsReady;
        await route.continue();
      } finally {
        pendingSettings--;
      }
    };
    await reviewer.route(settingsUrl, delaySettings);
    const noPreset = '还没有评审组合 —— 先到「评审组合」建一个';
    try {
      await reviewer.goto(review, { waitUntil: 'domcontentloaded' });
      for (const id of ['btnGenerate', 'btnFindings']) {
        await reviewer.locator('#' + id + ':disabled[title="' + noPreset + '"]').waitFor({ state: 'attached' });
      }
    } finally {
      resumeSettings();
      const deadline = Date.now() + 5000;
      while (pendingSettings > 0) {
        assert.ok(Date.now() < deadline, `等待 /api/settings 路由恢复超时，仍有 ${pendingSettings} 个请求处理中`);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      await reviewer.unroute(settingsUrl, delaySettings);
    }
    await reviewer.locator('#reviewBar').waitFor();
    if (await reviewer.locator('#reviewBar.folded').count()) await reviewer.locator('#btnBarFold').click();
    for (const id of ['btnGenerate', 'btnFindings']) {
      const action = reviewer.locator('#' + id);
      assert.ok(await action.isDisabled(), id);
      assert.equal(await action.getAttribute('title'), noPreset);
    }
    await reviewer.getByRole('button', { name: '未配置组合 · 点此新建' }).click();
    await reviewer.locator('#presetMask #btnPresetGotoSettings').waitFor();
    await reviewer.locator('#btnPresetClose').click();
    const critic = reviewer.locator('#btnCritic');
    assert.ok(await critic.isDisabled());
    assert.equal(await critic.getAttribute('title'), '先生成 AI 说明，再来审稿');
    const journey = reviewer.locator('#btnJourney');
    assert.ok(await journey.isEnabled());
    const journeyTitle = await journey.getAttribute('title');
    const fallback = '\n未配置模型/agent，将按本地规则生成（无逐处说明/知识点质量受限）';
    assert.ok(journeyTitle.endsWith(fallback), journeyTitle);
    runner.check('无组合时两个 AI 入口和无说明的重新审稿置灰并解释原因，徽章可打开配置入口，旅程提示本地规则', true);

    reviewer.expectedFailures.add(inst.url + read);
    await reviewer.route(inst.url + read, route => route.fulfill({ status: 503, json: { error: '评级暂时无法读取' } }), { times: 1 });
    await openDrawer(reviewer, '重试读取评级');
    const generateBtn = reviewer.locator('#btnRating');
    await generateBtn.click();
    await reviewer.locator('#btnRating:disabled[title="先生成 AI 说明或运行 AI 检查，再生成评级"]').waitFor();
    assert.equal(await generateBtn.textContent(), '生成评级');
    await reviewer.locator('#jrClose').click();
    await reviewer.locator('#btnComments').click();
    await reviewer.selectOption('#cmHunk', hid);
    await reviewer.fill('#cmBody', '请复核重试路径');
    await reviewer.locator('#btnCommentAdd').click();
    await reviewer.locator('#btnRating:enabled').waitFor({ state: 'attached' });
    assert.equal(await generateBtn.textContent(), '生成评级');
    runner.check('读取失败可重试，空的发现和评论分组不能生成评级，发布首条评论后即可生成', true);

    for (const [evidence, hasMd] of [[{ findings: store.findings }, false], [{ md: store.md, hunks: store.hunks }, true]]) {
      artifacts.saveReview(key, { ...empty, ...evidence });
      await reviewer.reload();
      await openDrawer(reviewer, '生成评级');
      assert.ok(await generateBtn.isEnabled());
      assert.equal(await critic.isEnabled(), hasMd);
      if (hasMd) assert.match(await critic.getAttribute('title'), /^重新审稿/);
    }
    await reviewer.locator('#jrClose').click();
    const agent = await inst.api('POST', '/api/settings', { reviewAgents: [{ name: 'UI Agent', agent: 'codex', enabled: true }] });
    assert.equal(agent.status, 200, agent.text);
    await reviewer.locator('#btnSettings').click();
    await reviewer.locator('#settingsMask').waitFor();
    assert.equal(await journey.getAttribute('title'), journeyTitle.slice(0, -fallback.length));
    await reviewer.locator('#btnSettingsCancel').click();
    const reset = await inst.api('POST', '/api/settings', { reviewAgents: [] });
    assert.equal(reset.status, 200, reset.text);
    runner.check('仅有发现或仅有说明均可生成评级，有说明时恢复审稿，配置可用 Agent 后恢复旅程原提示', true);
    artifacts.saveReview(key, store);

    // 新导航触发实际的只读 MR 恢复。空产物 404 和新版 rating:null 都应落到生成入口。
    viewer.expectedFailures.add(inst.url + read);
    await viewer.route(inst.url + read, route => route.fulfill({ status: 404, json: { error: '尚无评级' } }), { times: 1 });
    await viewer.goto(review);
    await openDrawer(viewer, '生成评级');
    const viewerBtn = viewer.locator('.jr-head-acts #jrRegen + #btnRating:has(+ #jrClose)');
    await viewer.waitForFunction(() => document.querySelector('#btnRating').title.includes('开发者'));
    assert.ok(await viewerBtn.isDisabled());
    assert.ok(await viewer.locator('#btnCritic').isDisabled());
    assert.match(await viewer.locator('#btnCritic').getAttribute('title'), /开发者权限/);
    assert.ok(await viewer.locator('#ratingMask').isHidden());
    runner.check('404 时 viewer 生成置灰、有权限提示、无空评级卡', true);

    const dev = await openAs('developer');
    await dev.goto(review);
    await openDrawer(dev, '生成评级');
    const btn = dev.locator('#btnRating');
    for (const [status, reason] of [[409, '说明或检查任务正在进行，请在任务结束后生成评级'], [403, '没有该评级操作的权限']]) {
      dev.expectedFailures.add(inst.url + generate);
      await dev.route(inst.url + generate, route => route.fulfill({ status, json: { error: reason } }), { times: 1 });
      await btn.click();
      await dev.locator('#toast').filter({ hasText: status === 403 ? '需要开发者权限' : reason }).waitFor();
      assert.ok(await btn.isEnabled());
      assert.ok(await dev.locator('#ratingMask').isHidden());
    }
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    await dev.route(inst.url + generate, async route => { await hold; await route.continue(); }, { times: 1 });
    const sent = dev.waitForRequest(req => req.url() === inst.url + generate);
    const result = dev.waitForResponse(res => res.url() === inst.url + generate);
    await btn.click();
    try {
      assert.deepEqual((await sent).postDataJSON(), { key });
      assert.ok(await btn.isDisabled());
      assert.match(await btn.textContent(), /生成评级…/);
    } finally { release(); }
    const response = await result;
    assert.equal(response.status(), 200, await response.text());
    const first = (await response.json()).rating;
    await dev.locator('#ratingMask').waitFor();
    const apiRating = (await inst.api('GET', read)).json.rating;
    assert.equal(first.ratingId, apiRating.ratingId);
    assert.equal(apiRating.overall, 'B');
    assert.equal(await grade(dev).innerText(), first.overall + ' ' + standard.gradeLabels[first.overall]);
    const summary = dev.locator('.rating-summary');
    const summaryText = await summary.innerText();
    for (const s of [first.mergeDisposition, first.overallScope, first.generatedAt]) assert.ok(summaryText.includes(s), s);
    assert.equal(first.confidence.level, 'medium');
    assert.equal(await summary.locator('dd').first().innerText(), '中');
    const dims = dev.locator('.rating-dimension');
    assert.equal(await dims.count(), first.dimensions.length);
    for (const d of first.dimensions) {
      const text = await dev.locator('[data-dimension="' + d.id + '"] summary').innerText();
      assert.ok(text.includes(d.finalGrade || d.reason), text);
    }
    runner.check('developer 加载、409/403 重试、生成成功与 API 总体和维度一致', true);

    const dim = dev.locator('[data-dimension="code"]');
    await dim.locator('summary').click();
    const basis = await dim.innerText();
    for (const s of ['优点', '不足', 'CODE-3', 'pass', head, 'src/order.js:10', 'G05', '已确认 major', 'A → B']) assert.ok(basis.includes(s), s);
    const lists = dev.locator('.rating-issues section');
    const formal = await lists.first().innerText(), pending = await lists.last().innerText();
    for (const s of [title, 'major', '维护人甲', 'AI 经人工确认', '人工直接验证']) assert.ok(formal.includes(s), s);
    assert.ok(pending.includes('清理时机待查') && pending.includes('minor') && !formal.includes('清理时机待查'));
    assert.equal(await lists.locator('b').count(), 0, '问题标题中的标签应作为文本显示');
    runner.check('major 封顶可追到条款、修订和行号，正式与待确认来源分列', true);
    await closeCard(dev);

    await viewer.locator('#jrClose').click();
    await openDrawer(viewer, '查看评级');
    await viewerBtn.click();
    await viewer.locator('#ratingMask').waitFor();
    assert.equal(await grade(viewer).innerText(), 'B 基本达标');
    assert.ok(await viewer.locator('#ratingPreview').isHidden());
    await closeCard(viewer);

    // 保留已确认风险，撤去所有测试运行实证，生成第二份真实快照。
    const updated = artifacts.loadReview(key);
    updated.ratingEvidence.testRuns = [];
    artifacts.saveReview(key, updated);
    const next = await inst.api('POST', generate, { key });
    assert.equal(next.status, 200, next.text);
    assert.equal(next.json.rating.overall, null);
    await btn.click();
    await dev.locator('#ratingMask').waitFor();
    assert.equal(await grade(dev).innerText(), '不可评级');
    assert.equal(await dev.locator('#ratingHistory').inputValue(), next.json.ratingId);
    const latest = await dev.locator('#ratingBody').innerText();
    for (const s of ['overall=null', ...next.json.rating.confidence.reasons, '保留的风险', 'G05', title]) assert.ok(latest.includes(s), s);
    runner.check('viewer 可读已有评级，缺证快照总体无字母并保留风险与原因', true);

    // 历史请求失败应完整保留当前卡；成功后再换全卡。
    const oldUrl = inst.url + read + '&ratingId=' + first.ratingId;
    dev.expectedFailures.add(oldUrl);
    await dev.route(oldUrl, route => route.abort('failed'), { times: 1 });
    const history = dev.locator('#ratingHistory');
    await history.selectOption(first.ratingId);
    await dev.locator('#toast').filter({ hasText: '无法连接' }).waitFor();
    assert.equal(await history.inputValue(), next.json.ratingId);
    assert.equal(await grade(dev).innerText(), '不可评级');
    await history.selectOption(first.ratingId);
    await dev.locator('#ratingSnapshotNote').filter({ hasText: '历史快照，按当时标准 ' + first.profileVersion + ' 展示' }).waitFor();
    assert.equal(await grade(dev).innerText(), 'B 基本达标');
    await dev.locator('#ratingVersion').click();
    await dev.locator('#ratingStandardMask .rating-standard-version').filter({ hasText: '本次使用' }).waitFor();
    assert.ok((await dev.locator('#ratingStandardBody').innerText()).includes('标准 ' + first.profileVersion));
    await dev.keyboard.press('Escape');
    assert.ok(await dev.locator('#ratingMask').isVisible());
    assert.ok(await dev.locator('#ratingStandardMask').isHidden());
    runner.check('历史切换失败可重试，旧内容和冻结标准同步切换', true);

    await dev.bringToFront();
    const mailRequests = [];
    const requestLog = req => {
      const url = new URL(req.url());
      if (req.method() !== 'GET' || url.origin !== inst.url || /mail|send/i.test(url.pathname)) mailRequests.push(req.url());
    };
    dev.on('request', requestLog);
    const preview = dev.waitForResponse(res => res.url() === inst.url + previewPath);
    await dev.locator('#ratingPreview').click();
    const mailResponse = await preview;
    const mail = await mailResponse.json();
    assert.deepEqual(mailResponse.request().postDataJSON(), { key, ratingId: first.ratingId });
    await dev.locator('#ratingMail').waitFor();
    assert.equal(await dev.locator('#ratingSubject').textContent(), mail.subject);
    assert.equal(await dev.locator('#ratingMessage').textContent(), mail.body);
    await dev.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: inst.url });
    await dev.locator('#ratingCopy').click();
    await dev.locator('#toast').filter({ hasText: '已复制邮件主题与正文' }).waitFor();
    assert.equal(await dev.evaluate(() => navigator.clipboard.readText()), mail.subject + '\n\n' + mail.body);
    dev.off('request', requestLog);
    const logUrl = inst.url + '/api/rating/mail/log?key=' + key + '&ratingId=' + first.ratingId;
    assert.deepEqual(mailRequests, [inst.url + previewPath, logUrl]);
    await dev.locator('#ratingMailLog').filter({ hasText: '暂无发送记录' }).waitFor();
    assert.ok(await dev.locator('#ratingRetry').isDisabled());
    await dev.locator('#ratingTo').fill('qa@example.test,\nops@example.test');
    let confirmation;
    dev.once('dialog', async d => { confirmation = d.message(); await d.dismiss(); });
    const sends = [];
    const trackSend = req => { if (req.url().endsWith('/api/rating/mail/send')) sends.push(req.postDataJSON()); };
    dev.on('request', trackSend);
    await dev.locator('#ratingSend').click();
    for (const value of [first.ratingId, 'qa@example.test', 'ops@example.test']) assert.ok(confirmation.includes(value));
    assert.deepEqual(sends, []);
    dev.expectedFailures.add(inst.url + '/api/rating/mail/send');
    dev.once('dialog', d => d.accept());
    await dev.locator('#ratingSend').click();
    await dev.locator('#ratingMailResult').filter({ hasText: '评级邮件发送未启用' }).waitFor();
    assert.deepEqual(sends, [{ key, ratingId: first.ratingId, to: ['qa@example.test','ops@example.test'] }]);
    dev.off('request', trackSend);
    const options = { deny: ['ops@example.test'] };
    const relay = await fakeSmtp(options);
    try {
      const configured = await inst.api('POST', '/api/settings', { ratingMail: {
        enabled: true, host: '127.0.0.1', port: relay.port, secure: false, from: 'argus@example.test', user: '' } });
      assert.equal(configured.status, 200, configured.text);
      dev.once('dialog', d => d.accept());
      await dev.locator('#ratingSend').click();
      await dev.locator('#ratingMailResult').filter({ hasText: '部分发送失败' }).waitFor();
      await dev.locator('#ratingMailLog').filter({ hasText: '部分失败' }).waitFor();
      options.deny = [];
      let retryText;
      dev.once('dialog', async d => { retryText = d.message(); await d.accept(); });
      await dev.locator('#ratingRetry').click();
      assert.ok(retryText.includes('ops@example.test') && !retryText.includes('qa@example.test'));
      await dev.locator('#ratingMailResult').filter({ hasText: '评级邮件已由服务器接收' }).waitFor();
      await dev.locator('#ratingMailLog').filter({ hasText: '已接收' }).waitFor();
      assert.ok(await dev.locator('#ratingRetry').isDisabled());
      assert.equal(relay.sessions.length, 2);
    } finally { await relay.close(); }
    await dev.locator('#ratingMail .mask-x').click();
    await history.selectOption(next.json.ratingId);
    await grade(dev).filter({ hasText: '不可评级' }).waitFor();
    assert.ok(await dev.locator('#ratingMail').isHidden());
    assert.ok(await dev.locator('#ratingSnapshotNote').isHidden());
    runner.check('复制仅读预览和审计，发送确认列出历史快照和受众，取消零投递，未配置有反馈', true);

    const archive = await inst.api('POST', '/api/report/archive', { key });
    assert.equal(archive.status, 200, archive.text);
    await viewer.locator('#btnReports').click();
    const row = viewer.locator('#reportsList .report-item').filter({ hasText: '含评级' });
    const popup = viewer.waitForEvent('popup');
    await row.locator('[data-rep-open]').click();
    const report = await popup;
    const section = report.locator('[data-rating-id="' + next.json.ratingId + '"]');
    await section.waitFor();
    assert.equal(new URL(report.url()).pathname, '/api/report/file');
    assert.equal(await report.locator('h2').first().innerText(), '代码走读评级');
    assert.ok((await section.innerText()).includes('不可评级'));
    assert.deepEqual(errors, []);
    runner.check('报告中心查看归档 HTML，顶部评级章节与归档快照一致', true);

    const admin = await openAs('admin');
    await admin.locator('#btnSettings').click();
    await admin.locator('#ratingMailSettings').waitFor();
    assert.equal(await admin.locator('#smtpHost').inputValue(), '127.0.0.1');
    assert.equal(await admin.locator('#smtpPass').inputValue(), '');
    const panel = admin.locator('#ratingProfilesPanel');
    await panel.locator(':scope > summary').click();
    const editor = panel.locator('[data-editor]');
    await editor.getByLabel('模板 ID').fill('ui-payments');
    await editor.getByLabel('名称', { exact:true }).fill('支付走读');
    await editor.getByLabel('描述', {exact:true}).first().fill('订单权限');
    const security = editor.locator('[data-edit-dimension="security"]');
    await security.locator('input[type=checkbox]').check();
    await security.getByText('编辑条款', {exact:true}).click();
    await security.getByLabel('条款描述').fill('核对支付边界');
    await security.getByLabel('适用条件').fill('src/**');
    await security.getByLabel('所需证据').fill('目标修订上的断言');
    await editor.getByLabel('操作原因').fill('评审规则已复核');
    await editor.getByRole('button',{name:'预览草稿'}).click();
    await editor.locator('[data-draft-preview]').filter({hasText:'核对支付边界'}).waitFor();
    await editor.getByRole('button',{name:'保存草稿'}).click();
    await admin.locator('#toast').filter({hasText:'草稿已保存'}).waitFor();
    await admin.waitForFunction(() => document.querySelector('[data-edit-source]')?.value.startsWith('d'));
    await editor.getByLabel('操作原因').fill('正式启用');
    await editor.getByText('闸门说明与阈值',{exact:true}).click();
    const thresholdInput = editor.getByLabel('有效说明覆盖阈值（%）');
    await thresholdInput.fill('101');
    admin.expectedFailures.add(inst.url + '/api/rating/profiles/publish');
    await editor.getByRole('button',{name:'发布新版本'}).click();
    await admin.locator('#toast').filter({hasText:'仅 G07 可设置有效说明阈值，须为 0–100 整数'}).waitFor();
    await thresholdInput.fill('100');
    await editor.getByRole('button',{name:'发布新版本'}).click();
    await admin.waitForFunction(() => document.querySelector('[data-bind-version]')?.selectedOptions[0]?.text.includes('ui-payments'));
    await panel.getByLabel('绑定范围').selectOption('project');
    await panel.getByLabel('项目键').fill('gli_aaaaaaaa:7');
    await panel.getByLabel('绑定变更原因').fill('对订单项目生效');
    await panel.getByRole('button',{name:'绑定此版本'}).click();
    await panel.locator('tr').filter({hasText:'支付走读'}).filter({hasText:'gli_aaaaaaaa:7'}).waitFor();
    await panel.getByRole('button',{name:'查看审计'}).click();
    await panel.locator('[data-audit]').filter({hasText:'ui_admin'}).filter({hasText:'publish'}).waitFor();
    runner.check('管理员编辑领域条款、预览、保存、发布、绑定到项目并查看审计',true);

    await viewer.goto('/?rating_templates=1#/review/' + key);
    await openDrawer(viewer,'查看评级');
    await viewer.locator('#jrClose').click();
    await viewer.locator('#btnSettings').click();
    await viewer.locator('#settingsMask').waitFor();
    assert.ok(await viewer.locator('#ratingProfilesPanel').isHidden());
    assert.ok(await viewer.locator('#ratingMailSettings').isHidden());
    await viewer.locator('#btnSettingsCancel').click();
    await standardBtn.click();
    await rules.locator('[data-version-body]').filter({hasText:'核对支付边界'}).waitFor();
    assert.match(await rules.innerText(),/项目绑定.*gli_aaaaaaaa:7/);
    await rules.getByLabel('浏览已发布版本').selectOption('0');
    await rules.locator('[data-version-body]').filter({hasText:standard.changeSummary}).waitFor();
    assert.equal(await rules.locator('[data-version-body]').getByText('核对支付边界').count(),0);
    assert.match(await rules.innerText(),/当前生效.*ui-payments/);
    await rules.locator('.mask-x').click();
    const rated = await inst.api('POST',generate,{key});
    assert.equal(rated.status,200,rated.text);
    await openDrawer(viewer,'查看评级');
    await viewerBtn.click();
    await viewer.locator('[data-dimension="security"] summary').filter({hasText:'不可评级'}).waitFor();
    await viewer.locator('#ratingVersion').click();
    await rules.getByText('核对支付边界',{exact:true}).waitFor();
    assert.equal(await rules.locator('select').count(),0);
    await rules.locator('.mask-x').click();
    await closeCard(viewer);
    await viewer.locator('#jrClose').click();
    runner.check('viewer 隐藏模板管理；标准页显示项目绑定并切版，评级卡锁定本次版本和独立安全维度',true);

    const added = await inst.api('POST','/api/comments/add',{key,hunkId:hid,body:'再次重试出现重复回执',type:'blocking'});
    assert.equal(added.status,200,added.text);
    await reviewer.goto('/?rating_comments=1#/review/' + key);
    await openDrawer(reviewer,'查看评级');
    await reviewer.locator('#jrClose').click();
    await reviewer.locator('#btnComments').click();
    const message = reviewer.locator('.cm-msg').filter({hasText:'再次重试出现重复回执'});
    await message.locator('summary').click();
    await message.getByLabel('严重度').selectOption('major');
    await message.getByLabel('人工验证理由').fill('核对目标行，重试返回两份回执');
    const confirmUrl = inst.url + '/api/comments/confirm';
    reviewer.expectedFailures.add(confirmUrl);
    await reviewer.route(confirmUrl,route => route.fulfill({status:403,json:{error:'当前项目没有确认权限'}}),{times:1});
    await message.locator('[data-confirm-action="confirm"]').click();
    await reviewer.getByText('当前项目没有确认权限',{exact:true}).waitFor();
    await message.locator('[data-confirm-action="confirm"]').click();
    await message.getByText(/已确认｜来源：人工直接验证｜确认人 ui_reviewer/).waitFor();
    await viewer.locator('#btnComments').click();
    const readonly = viewer.locator('.cm-msg').filter({hasText:'再次重试出现重复回执'});
    await readonly.getByText(/确认人 ui_reviewer/).waitFor();
    assert.equal(await readonly.locator('[data-confirm-action]').count(),0);
    assert.match(await readonly.innerText(),/需要.*权限/);
    await message.getByRole('button',{name:'撤销确认'}).click();
    await message.getByText('确认为正式问题',{exact:true}).waitFor();
    assert.equal(await message.locator('.cm-body').innerText(),'再次重试出现重复回执');
    assert.deepEqual(errors,[]);
    runner.check('评审人确认与撤销、失败 toast 原文，viewer 只读确认记录与角色提示',true);

    const saved = artifacts.loadReview(key);
    artifacts.saveReview(key, { ...empty, rating: saved.rating, ratingHistory: saved.ratingHistory }, { ratingParent: saved });
    await viewer.goto('/?rating_snapshot_only=1#/review/' + key);
    await openDrawer(viewer, '查看评级');
    await viewerBtn.click();
    await viewer.locator('#ratingMask').waitFor();
    assert.equal(await viewer.locator('#ratingHistory').inputValue(), saved.rating.ratingId);
    assert.ok(await viewer.locator('#ratingPreview').isHidden());
    assert.deepEqual(errors, []);
    runner.check('当前无组合、说明、发现和评论时，viewer 仍可打开已有评级快照', true);

    const snapshotOnly = artifacts.loadReview(key);
    snapshotOnly.rating = null;
    artifacts.saveReview(key, snapshotOnly, { ratingParent: snapshotOnly });
    await reviewer.goto('/?rating_history_only=1#/review/' + key);
    await openDrawer(reviewer, '生成评级');
    assert.ok(await reviewer.locator('#btnRating').isEnabled());
    assert.deepEqual(errors, []);
    runner.check('当前评级为空但有历史快照时，历史快照可作为生成依据', true);
  } finally {
    try { if (browser) await browser.close(); } finally { inst.stop(); }
  }
}

run().catch(e => runner.check('浏览器验收', false, e.stack)).finally(() => { process.exitCode = runner.done() ? 1 : 0; });
