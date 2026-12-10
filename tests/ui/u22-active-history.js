// A15–A20。HTTP 和 DOM 走隔离实例，IPC 仅推进测试队列；route 用于旧版协议、权限、网络和迟到响应。
'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const path = require('path');
const { once } = require('events');
const { createRunner, startInstance, makeRepo, httpJsonAs, login } = require('../lib/harness');
const { LocalFsArtifactStore } = require('../../app/src/storage/artifactStore');
const identity = require('../../app/src/gitlab/identity');
const R = createRunner('u22 进行中的 MR 历史与进度恢复');
const exe = process.env.CHROME_PATH;
const password = 'qa-pass-123456';
function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  const wait = () => new Promise((ok, fail) => {
    const timeout = setTimeout(() => fail(Error('未观察到预期的请求')), 15000);
    promise.then(() => { clearTimeout(timeout); ok(); });
  });
  return { wait, resolve };
}

(async () => {
  R.begin();
  const inst = await startInstance({ ipc: true, config: 'auth:\n  enabled: true\nqueue:\n  concurrency: 8',
    env: { NODE_OPTIONS: '--require "' + require.resolve('../lib/history-worker') + '"' } });
  let browser, repo;
  try {
    const control = async (action, args) => {
      const seq = ++control.seq;
      const reply = once(inst.child, 'message', { signal: AbortSignal.timeout(8000) });
      inst.child.send({ action, seq, ...args });
      const [r] = await reply;
      assert.equal(r.seq, seq); assert(!r.error, r.error); return r.value;
    };
    control.seq = 0;
    const cookie = await login(inst.port, 'argus_qa', password);
    const api = (method, url, body) => httpJsonAs(inst.port, method, url, body, cookie);
    const user = await api('POST', '/api/users/create', { username: 'reader', password, role: 'viewer' });
    assert.equal(user.status, 200, user.text);
    const artifacts = new LocalFsArtifactStore(path.join(inst.dir, 'data'));
    const descriptor = (instanceId, title, host) => ({ instanceId, projectId: '7', iid: '3', title,
      targetBranch: 'main', sourceBranch: 'feature', webUrl: 'https://' + host + '/p/-/merge_requests/3' });
    const savedInstance = async (name, baseUrl) => {
      const r = await api('POST', '/api/gitlab/instances/save', { name, baseUrl, token: 'fixture' });
      assert.equal(r.status, 200); return r.json.instance.id;
    };
    // /api/v4/... 指向隔离站点自身（无 GitLab 路由），从真实 open 路径读取缓存。
    const A = descriptor(await savedInstance('实例甲', inst.url), '缓存甲', 'a.invalid');
    const B = descriptor(await savedInstance('实例乙', inst.url + '/gitlab-b'), '缓存乙', 'b.invalid');
    const key = m => artifacts.storeKey(identity.mrIdentityOf(m), 'main', 'feature');
    const save = m => artifacts.saveReview(key(m), { mr: m, repo: identity.mrIdentityOf(m), base: 'main', target: 'feature',
      contexts: { aabbccdd: { file: 'x.js', header: '@@ -1 +1 @@', diffText: '-x\n+y' } }, hunks: {},
      stats: { files: 1, hunks: 1 }, meta: { model: m.title } });
    const enqueue = (type, mr, round) => control('enqueue', { type, label: (mr?.title || '本地') + ' ' + type,
      payload: { key: mr ? key(mr) : null, mr, jobOwner: 'argus_qa', historyRound: round, base: 'main', target: 'feature' } });
    save(A); save(B);
    const g = await enqueue('generate', A, 'first'), h = await enqueue('findings', A, 'first');
    const b = await enqueue('findings', B, 'other');
    browser = await chromium.launch({ headless: true, executablePath: exe });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const session = async (ctx, c) => {
      const i = c.indexOf('=');
      await ctx.addCookies([{ url: inst.url, name: c.slice(0, i), value: c.slice(i + 1) }]);
    };
    await session(context, cookie);
    const page = await context.newPage();
    const errors = [], opens = [], cancels = [], reads = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', req => {
      const url = new URL(req.url());
      if (url.pathname === '/api/gitlab/open') opens.push(req.postDataJSON().key);
      if (url.pathname === '/api/job/cancel') cancels.push(req.postDataJSON());
      if (url.pathname === '/api/history' || url.pathname === '/api/job') reads.push(url.pathname + url.search);
    });
    await page.clock.install();
    // 记录实际注册和清除的 interval。检查一个 job 只有一个有效计时器，避免仅数 DOM 的假绿。
    await page.addInitScript(() => {
      const set = window.setInterval.bind(window), clear = window.clearInterval.bind(window);
      window.jobIntervals = new Set();
      window.setInterval = (fn, ms, ...args) => {
        const id = set(fn, ms, ...args);
        if (ms === 1200) window.jobIntervals.add(id);
        return id;
      };
      window.clearInterval = id => { window.jobIntervals.delete(id); clear(id); };
    });
    await page.goto(inst.url);
    const list = page.locator('#histList');
    const openList = async () => {
      await page.click('#btnHistory');
      await list.locator('.task-item,.hist-item').first().waitFor();
    };
    const closeList = () => page.click('#btnHistClose');
    const task = title => list.locator('.task-item').filter({ hasText: title });
    const done = mr => list.locator('.hist-item[data-key="' + key(mr) + '"][data-idx]');
    const boxes = page.locator('#jobBar .progress');
    const waitBoxes = ids => page.waitForFunction(want => {
      const actual = [...document.querySelectorAll('#jobBar .progress')].filter(el => !el.dataset.finished).map(el => el.dataset.jobId);
      return JSON.stringify(actual.sort()) === JSON.stringify(want.sort());
    }, ids);
    const detail = id => page.locator('.progress[data-job-id="' + id + '"]');
    const check = (name, condition) => R.checkAsync(name, condition);

    // 取真实响应，模拟旧版服务端逐 job 的 active 和重复的共享产物。
    await page.route('**/api/history', async route => {
      const result = await (await route.fetch()).json();
      const old = result.active.map(row => {
        assert(row.jobId && row.type && row.label && Array.isArray(row.progress));
        const jobs = row.jobs.map(j => ({ jobId: j.jobId, repo: row.repo, key: row.key, type: j.type, label: j.label,
          base: j.base, target: j.target, progress: j.progress, by: j.by, status: j.status }));
        const item = { key: row.key, repo: row.repo, mr: { iid: row.mr.iid, title: row.mr.title }, active: true };
        return { jobs, item };
      });
      await route.fulfill({ json: { ...result, active: old.flatMap(x => x.jobs), items: old.map(x => x.item) } });
    }, { times: 1 });
    await openList();
    assert.equal(await task(A.title).count(), 1); assert.equal(await done(A).count(), 0);
    await task(A.title).click(); await waitBoxes([g, h]);
    // 仍有活跃 job 时关窗，走过两个历史刷新周期，详情的 job 轮询继续。
    const countList = () => reads.filter(u => u === '/api/history').length;
    let before = countList(); await page.clock.runFor(6100);
    assert.equal(countList(), before);
    await openList();
    assert.equal(await task(A.title).count(), 1); assert.equal(await done(A).count(), 0);
    assert.match(await task(A.title).innerText(), /运行 2、排队 0、已结束 0\/2/);
    await task(A.title).press('Enter'); await waitBoxes([g, h]);
    await page.locator('#histMask').waitFor({ state: 'hidden' });
    await control('report', { id: g, line: '甲说明第二条' }); await control('report', { id: h, line: '甲检查第二条' });
    await detail(g).getByText('甲说明第二条').waitFor(); await detail(h).getByText('甲检查第二条').waitFor();
    assert.equal(await page.inputValue('#baseBranch'), 'main'); assert.equal(await page.inputValue('#targetBranch'), 'feature');
    assert.match(await page.locator('#mrBadge').innerText(), /!3.*缓存甲/);
    assert.equal(opens.at(-1), key(A));
    await page.locator('#mrInstanceChip').filter({ hasText: '实例甲' }).waitFor();
    await check('A15 真实评审、独立进度更新、行数与键盘操作', await boxes.count() === 2);

    await page.reload(); await waitBoxes([g, h]);
    assert.equal(await page.evaluate(() => window.jobIntervals.size), 2);
    // 持有已从 A 服务端读完的响应，在 B 已经打开之后才交给页面。
    // 让前一次开窗的慢 history 在后一次开窗之后才返回。
    const oldList = deferred(), allowOld = deferred();
    await page.route('**/api/history', async route => {
      const real = await route.fetch();
      oldList.resolve(); await allowOld.wait(); await route.fulfill({ response: real });
    }, { times: 1 });
    await page.click('#btnHistory'); await oldList.wait(); await closeList();
    const marker = await enqueue('journey', { ...B, iid: '8', title: '新列表标记' }, 'marker');
    await openList(); await task('新列表标记').waitFor();
    const oldDelivered = page.waitForEvent('requestfinished', r => r.url().endsWith('/api/history'));
    allowOld.resolve(); await oldDelivered;
    await task('新列表标记').waitFor(); await closeList(); await control('finish', { id: marker });
    const reached = deferred(), release = deferred();
    await page.route('**/api/job?id=' + g, async route => {
      const real = await route.fetch(); reached.resolve(); await release.wait();
      await route.fulfill({ response: real });
    }, { times: 1 });
    await reached.wait(); await openList(); await task(B.title).dblclick(); await waitBoxes([b]);
    release.resolve(); await detail(b).getByText(B.title + ' findings 初始进度').waitFor();
    assert.equal(await detail(g).count(), 0); assert.match(await page.locator('#mrBadge').innerText(), /缓存乙/);
    await openList(); await task(A.title).click(); await waitBoxes([g, h]);
    assert.equal(await page.evaluate(() => window.jobIntervals.size), 2);
    assert.equal(cancels.length, 0);
    await check('A18 双击、重开、刷新、A→B→A 与迟到进度响应', opens.at(-1) === key(A));

    // 缓存可读时实例已删仍可看；缺 store 时在历史窗显示当前 job，保留背景的 A。
    const retired = await savedInstance('旧实例', inst.url + '/retired');
    const missing = { ...A, instanceId: retired, iid: '9', title: '首次运行' };
    const m = await enqueue('journey', missing, 'first-missing');
    await openList(); await task(missing.title).click();
    await list.getByText('评审产物尚不可用', { exact: true }).waitFor();
    await list.locator('[data-job-id="' + m + '"]').getByText('首次运行 journey 初始进度').waitFor();
    assert.match(await page.locator('#mrBadge').innerText(), /缓存甲/);
    await page.reload(); await waitBoxes([g, h]);
    save(missing);
    await openList();
    artifacts.deleteReview(key(missing));
    const gone = page.waitForResponse(r => r.url().endsWith('/api/gitlab/open') && r.status() === 404);
    await task(missing.title).click(); await gone;
    await list.getByText('评审产物尚不可用', { exact: true }).waitFor();
    assert.match(await page.locator('#mrBadge').innerText(), /缓存甲/);
    save(missing);
    assert.equal((await api('POST', '/api/gitlab/instances/delete', { id: retired })).status, 200);
    await page.route('**/api/gitlab/open', route => route.fulfill({ status: 403, json: { error: '权限不足：禁止查看此评审' } }), { times: 1 });
    await list.getByText('重试打开评审').click();
    await list.getByText(/权限不足：禁止查看此评审/).waitFor();
    await page.route('**/api/gitlab/open', route => route.abort('failed'), { times: 1 });
    await list.getByText('重试打开评审').click();
    await list.getByText(/无法连接本地服务/).waitFor();
    await list.getByText('重试打开评审').click(); await waitBoxes([m]);
    assert.equal(opens.at(-1), key(missing)); assert.match(await page.locator('#mrBadge').innerText(), /!9/);
    await page.locator('#mrInstanceChip').filter({ hasText: '已删除' }).waitFor();
    const local = await enqueue('clone', null, null);
    await openList(); await list.locator('[data-job="' + local + '"]').click();
    await list.locator('[data-job-id="' + local + '"]').getByText('本地 clone 初始进度').waitFor();
    assert.match(await page.locator('#mrBadge').innerText(), /!9/);
    await closeList(); await control('finish', { id: local }); await control('finish', { id: m });
    await check('A16 同窗详情、缓存、重试打开、权限与断网原因', true);

    const ended = (await api('GET', '/api/history')).json;
    assert(ended.items.every(row => row.key));
    assert(ended.taskItems.some(row => row.jobIds.includes(local) && row.key === null));
    await openList();
    await list.locator('.hist-item[data-key=""]').filter({ hasText: '本地 clone' }).waitFor();
    await task(A.title).click(); await waitBoxes([g, h]);
    const journey = await control('finish', { id: g, child: 'journey' });
    await waitBoxes([journey, h]);
    const fix = await control('finish', { id: journey, child: 'criticfix' });
    await waitBoxes([fix, h]);
    await control('abandon', { id: fix });
    await detail(fix).getByText(/已被取代/).waitFor();
    const fixReads = reads.filter(url => url === '/api/job?id=' + fix).length;
    await control('finish', { id: h, error: '配置无效' });
    await openList(); await done(A).filter({ hasText: '配置无效' }).waitFor();
    assert.equal(await task(A.title).count(), 0); assert.equal(await done(A).count(), 1);
    assert.match(await done(A).locator('.hist-badge').first().innerText(), /0\/1 处有说明/);
    await check('A19 后继 journey、criticfix 接手，失败与被取代结算', true);

    // 真正产生 running + pending。第一次取消抵达前结束 running，使端点自己返回 404。
    await control('concurrency', { limit: 2 });
    const finished = await enqueue('journey', A, 'stop');
    await control('finish', { id: finished });
    const run = await enqueue('generate', A, 'stop'), pending = await enqueue('findings', A, 'stop');
    await closeList(); await openList();
    const startOpens = opens.length;
    let late;
    await page.route('**/api/job/cancel', async route => {
      const { id } = route.request().postDataJSON();
      if (id === run) {
        await control('finish', { id: run });
        late = await enqueue('generate', A, 'independent');
        const real = await route.fetch();
        assert.equal(real.status(), 404);
        await route.fulfill({ response: real });
      } else if (id === pending) await route.abort('failed');
      else await route.continue();
    });
    await task(A.title).locator('.task-stop').click();
    await task(A.title).filter({ hasText: '未受理或未确认' }).waitFor();
    assert.deepEqual(cancels.map(x => Object.keys(x)), [['id'], ['id']]);
    assert.deepEqual(cancels.map(x => x.id).sort(), [run, pending].sort());
    assert.equal(opens.length, startOpens);
    assert(!cancels.some(x => [late, finished, b].includes(x.id)));
    await page.unroute('**/api/job/cancel');
    await task(A.title).getByText('重试停止').click();
    await page.waitForFunction(id => !document.querySelector('#histList')?.innerText.includes(id), pending);
    assert.equal(cancels.filter(x => x.id === pending).length, 2);
    assert(!cancels.some(x => x.id === late));
    await control('finish', { id: pending }); await control('finish', { id: late });
    await check('A17 点击时取消集合、真实 404、断网单项重试与新轮隔离', true);

    await done(A).waitFor();
    // 首个取消到达前父任务已经派生子任务并结束。子任务只能从停后的真实刷新里发现。
    await control('concurrency', { limit: 8 });
    const parent = await enqueue('generate', A, 'stop-child');
    await closeList(); await openList();
    const offset = cancels.length;
    const parentReached = deferred(), sendParent = deferred();
    await page.route('**/api/job/cancel', async route => {
      if (route.request().postDataJSON().id === parent) {
        parentReached.resolve();
        await sendParent.wait();
      }
      await route.continue();
    });
    const stopParent = task(A.title).and(list.locator('[data-job="' + parent + '"]')).locator('.task-stop');
    await Promise.all([parentReached.wait(), stopParent.press('Enter')]);
    const spawned = await control('finish', { id: parent, child: 'journey' });
    assert.ok(spawned, '父任务应在取消到达前派生 journey');
    const joined = await enqueue('findings', A, 'stop-child'); // 同轮、同一行，但不是 parent 的后继
    const cancelResponse = id => page.waitForResponse(r => r.url().endsWith('/api/job/cancel') &&
      r.request().postDataJSON().id === id);
    const results = Promise.all([
      cancelResponse(parent).then(r => assert.equal(r.status(), 404, '父任务已结束')),
      page.waitForResponse(r => r.url().endsWith('/api/history')).then(async r => {
        assert.equal(r.status(), 200);
        const row = (await r.json()).active.find(t => t.rowId === identity.mrIdentityOf(A));
        assert.ok(row, '停止父任务后仍应看到实例甲的活动行');
        assert.deepEqual(row.cancelableJobIds.slice().sort(), [spawned, joined].sort());
      }),
      cancelResponse(spawned).then(r => assert.equal(r.status(), 200, '应成功停止 journey'))
    ]);
    sendParent.resolve();
    await results;
    await task(A.title).locator('.task-stop:enabled').waitFor(); // 收尾刷新后，独立任务仍能停止
    await page.unroute('**/api/job/cancel');
    await control('finish', { id: spawned }); await control('finish', { id: joined });
    await done(A).waitFor();
    assert.deepEqual(cancels.slice(offset), [{ id: parent }, { id: spawned }]);
    const aLink = done(A).locator('.mr-link');
    assert.equal(await aLink.getAttribute('href'), A.webUrl);
    // 阻止测试访问外部站点，仍让真实 click 冒泡到产品监听器。
    await aLink.evaluate(el => el.addEventListener('click', ev => ev.preventDefault(), { once: true }));
    await aLink.click(); assert.equal(opens.length, startOpens);
    page.once('dialog', d => d.dismiss()); await done(A).locator('.hist-del').click();
    assert.equal(opens.length, startOpens);
    await control('finish', { id: b });
    await done(B).waitFor(); assert.equal(await done(B).locator('.mr-link').getAttribute('href'), B.webUrl);
    // 用浏览器虚拟时间推进多个刷新周期；等待已发请求交付后比较请求计数。
    before = countList(); await page.clock.runFor(9100);
    assert.equal(countList(), before);
    await done(B).click(); await page.locator('#histMask').waitFor({ state: 'hidden' });
    before = countList(); await page.clock.runFor(9100); assert.equal(countList(), before);
    assert.equal(reads.filter(u => u === '/api/job?id=' + fix).length, fixReads);
    assert.equal(opens.at(-1), key(B));
    assert.match(await page.locator('#mrBadge').innerText(), /缓存乙/);
    await page.locator('#mrInstanceChip').filter({ hasText: '实例乙' }).waitFor();
    // 最后一项恰在点击与打开之间结束，返回的评审仍有明确身份和结果。
    const last = await enqueue('journey', B, 'last');
    await openList();
    await page.route('**/api/gitlab/open', async route => {
      await control('finish', { id: last }); await route.continue();
    }, { times: 1 });
    await task(B.title).click(); await page.locator('#histMask').waitFor({ state: 'hidden' });
    assert.equal(opens.at(-1), key(B));
    const ownReadOnly = await control('enqueue', { type: 'findings', label: '只读任务',
      payload: { mr: B, key: key(B), jobOwner: 'reader' } });
    const viewer = await browser.newContext();
    await session(viewer, await login(inst.port, 'reader', password));
    const readOnly = await viewer.newPage();
    readOnly.on('pageerror', e => errors.push(e.message));
    await readOnly.goto(inst.url);
    await readOnly.click('#btnHistory');
    await readOnly.locator('.hist-item[data-key="' + key(A) + '"]').waitFor();
    await readOnly.locator('.task-item[data-job="' + ownReadOnly + '"]').waitFor();
    assert.equal(await readOnly.locator('#histList .task-stop').count(), 0);
    const beforeReadOnly = JSON.stringify(artifacts.loadReview(key(B)));
    const viewerOpen = readOnly.waitForResponse(r => r.url().endsWith('/api/gitlab/open'));
    await readOnly.locator('.task-item[data-job="' + ownReadOnly + '"]').click();
    assert.equal((await viewerOpen).status(), 200, 'viewer 应能只读打开缓存 MR');
    await readOnly.locator('#histMask').waitFor({ state: 'hidden' });
    assert.equal(JSON.stringify(artifacts.loadReview(key(B))), beforeReadOnly, '只读打开不得写回产物');
    const viewerBox = readOnly.locator('#jobBar [data-job-id="' + ownReadOnly + '"]');
    await viewerBox.waitFor(); assert.equal(await viewerBox.getByRole('button', { name: '停止' }).count(), 0);
    assert.equal(await readOnly.locator('.progress[data-job-id="' + ownReadOnly + '"]').count(), 1);
    await viewerBox.getByText('只读任务 初始进度').waitFor();
    await control('finish', { id: ownReadOnly });
    repo = makeRepo({ 'x.js': 'let n=0;\n' }, { change: { files: { 'x.js': 'let n=1;\n' } } });
    const diff = await api('POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature' });
    assert.equal(diff.status, 200);
    await openList(); const localRow = list.locator('.hist-item[data-key="' + diff.json.key + '"]');
    await localRow.click(); await page.locator('#fileTree .titem.file').first().waitFor();
    await check('A20 跨实例恢复、外链、删除、只读角色及本地历史；A19 空闲/关窗停轮询',
      errors.length === 0);
  } catch (e) { await R.checkAsync('浏览器验收', false, e.stack); }
  finally { if (browser) await browser.close(); if (repo) repo.rm(); inst.stop(); }
  process.exitCode = R.done() ? 1 : 0;
})().catch(e => { console.error(e); process.exitCode = 1; });
