'use strict';
// 直接求值生产 UI 的项目/MR 行处理函数，以受控 Promise 覆盖逆序响应；不启动浏览器或服务。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
const start = source.indexOf('  function selectGitlabInstance(id)');
const end = source.indexOf('  // 回写 MR 评论', start);
const A = 'gli_aaaaaaaa', B = 'gli_bbbbbbbb';
function fixture() {
  const elements = new Map(), pending = [], confirmations = [], opened = [];
  class Element {
    constructor() { this.listeners = {}; this.hidden = false; this.value = ''; this.buttons = [];
      this.classList = { add: () => { this.hidden = true; }, remove: () => { this.hidden = false; } }; }
    addEventListener(name, fn) { this.listeners[name] = fn; }
    set innerHTML(html) {
      this.html = html; this.buttons = [];
      for (const m of html.matchAll(/<button\b([^>]*)>/g)) {
        const button = new Element(); button.dataset = {};
        for (const attr of m[1].matchAll(/data-([\w-]+)="([^"]*)"/g)) {
          button.dataset[attr[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = attr[2];
        }
        this.buttons.push(button);
      }
    }
    get innerHTML() { return this.html || ''; }
    querySelectorAll() { return this.buttons; }
  }
  const $ = id => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); };
  const state = { glInstances: [A, B].map((id, n) => ({ id, name: n ? 'B' : 'A', baseUrl: 'http://gitlab.test:' + (8929 + n), enabled: true })) };
  const ctx = vm.createContext({ state, $, URL, encodeURIComponent, esc: String,
    glInstanceById: id => state.glInstances.find(r => r.id === id),
    confirm: message => { confirmations.push(message); return true; },
    api: (url, body) => new Promise((resolve, reject) => pending.push({ url, body, resolve, reject })),
    closeModal() {}, loadMr: async (key, valid, instanceId) => { if (valid()) opened.push({ key, instanceId }); } });
  vm.runInContext('let glBrowseEpoch=0, glProjectRequest=0, glMrRequest=0;\n' + source.slice(start, end), ctx);
  async function projects(id) {
    ctx.selectGitlabInstance(id);
    const done = ctx.searchProjects('');
    pending.at(-1).resolve({ instanceId: id, projects: [{ id: 2, name: 'same', web_url: 'project-' + id }] });
    await done; return $('glProjects').buttons[0];
  }
  async function mrs(button, id) {
    const loading = button.listeners.click();
    assert.equal(pending.at(-1).url, '/api/gitlab/mrs?projectId=2&instanceId=' + id);
    pending.at(-1).resolve({ instanceId: id, mrs: [{ project_id: 2, iid: 1, title: 'same', source_branch: 'topic', target_branch: 'main' }] });
    await loading;
    assert.equal($('glMrs').buttons.length, 1, 'MR 响应应渲染一个导入按钮');
    return $('glMrs').buttons[0];
  }
  return { ctx, $, state, pending, confirmations, opened, projects, mrs };
}

test('手动搜项目在缺少实例或项目名时提示，空关键词仍可浏览所选实例', async () => {
  const f = fixture();
  const messages = [];
  f.ctx.toast = msg => messages.push(msg);
  f.$('glSearch').listeners.keydown({ key: 'Enter' });
  assert.match(messages[0], /选择.*实例/);
  assert.equal(f.pending.length, 0);

  f.ctx.selectGitlabInstance(A);
  f.$('glSearch').value = '  ';
  const search = f.$('btnGlSearch').listeners.click();
  assert.match(messages[1], /未输入项目名/);
  assert.equal(f.pending.length, 1);
  assert.equal(f.pending[0].url, '/api/gitlab/projects?search=&instanceId=' + A);
  f.pending[0].resolve({ instanceId: A, projects: [{ id: 2, name: 'demo' }] });
  await search;
  assert.match(f.$('glProjects').innerHTML, /demo/);
});

test('P0-01: 项目已加载后切换清空结果；旧行不能向新实例请求同号 MR', async () => {
  const f = fixture(); const old = await f.projects(A); const count = f.pending.length;
  f.ctx.selectGitlabInstance(B);
  assert.equal(f.$('glProjects').innerHTML, ''); assert.equal(f.$('glMrsWrap').hidden, true);
  old.listeners.click(); assert.equal(f.pending.length, count);
});
test('P0-01: MR 已展开后切换，旧导入动作作废；新导入显示并固定确认实例', async () => {
  const f = fixture(); const old = await f.mrs(await f.projects(A), A);
  f.ctx.selectGitlabInstance(B); const count = f.pending.length;
  await old.listeners.click(); assert.equal(f.pending.length, count);
  const row = await f.mrs(await f.projects(B), B);
  const importing = row.listeners.click(); const request = f.pending.at(-1);
  assert.equal(request.url, '/api/gitlab/import'); assert.equal(request.body.instanceId, B);
  assert.equal(request.body.instanceBaseUrl, 'http://gitlab.test:8930');
  assert.match(f.confirmations.at(-1), /B · gitlab.test:8930/);
  request.resolve({ key: 'artifact-B' }); await importing;
  assert.deepEqual(f.opened, [{ key: 'artifact-B', instanceId: B }]);
});
test('P0-01: A→B→A 快速切换，项目与 MR 逆序响应不能覆盖当前结果', async () => {
  const f = fixture();
  f.ctx.selectGitlabInstance(A); const a1 = f.ctx.searchProjects('old'); const ra1 = f.pending.at(-1);
  f.ctx.selectGitlabInstance(B); const b = f.ctx.searchProjects('B'); const rb = f.pending.at(-1);
  f.ctx.selectGitlabInstance(A); const a2 = f.ctx.searchProjects('new'); const ra2 = f.pending.at(-1);
  ra2.resolve({ instanceId: A, projects: [{ id: 2, name: 'new-A' }] }); await a2;
  rb.resolve({ instanceId: B, projects: [{ id: 2, name: 'late-B' }] }); await b;
  ra1.resolve({ instanceId: A, projects: [{ id: 2, name: 'late-A' }] }); await a1;
  assert.match(f.$('glProjects').innerHTML, /new-A/); assert.doesNotMatch(f.$('glProjects').innerHTML, /late/);
  const loading = f.$('glProjects').buttons[0].listeners.click(); const oldMrs = f.pending.at(-1);
  await f.projects(B);
  oldMrs.resolve({ instanceId: A, mrs: [{ project_id: 2, iid: 1, title: 'late-MR' }] });
  await loading;
  assert.equal(f.$('glMrsWrap').hidden, true); assert.equal(f.$('glMrs').innerHTML, '');
});
test('P0-01: 停用/删除当前实例后旧按钮失效；导入迟到响应不打开另一个实例的页面', async () => {
  for (const action of ['disable', 'delete']) {
    const f = fixture(); const row = await f.mrs(await f.projects(A), A);
    if (action === 'disable') f.state.glInstances[0].enabled = false;
    else f.state.glInstances.shift();
    // 与 loadInstances 的选择失效分支一致。
    f.ctx.selectGitlabInstance(''); const count = f.pending.length;
    await row.listeners.click(); assert.equal(f.pending.length, count);
    assert.equal(f.$('glMrs').innerHTML, '');
  }
  const f = fixture(); const row = await f.mrs(await f.projects(A), A);
  const importing = row.listeners.click(); const request = f.pending.at(-1);
  f.ctx.selectGitlabInstance(B); request.resolve({ key: 'artifact-A' }); await importing;
  assert.equal(request.body.instanceId, A); assert.deepEqual(f.opened, []);
});

test('P0-02: 认领不预填序号，只有看过两份 URL 并确认才提交', async () => {
  const pick = source.slice(source.indexOf('  async function pickMrInstance()'), source.indexOf('  (function bindMrInstanceChip()'));
  for (const scenario of ['cancel', 'ambiguous', 'decline', 'confirm']) {
    const calls = [], messages = [], opened = [];
    const originalUrl = 'http://gitlab.test:8929/team/demo/-/merge_requests/1';
    const candidateUrl = scenario === 'ambiguous' ? originalUrl.replace('8929', '8930') : originalUrl;
    const state = { key: 'legacy-key', mr: { webUrl: originalUrl }, glInstancesLoaded: true,
      glInstances: [{ id: A, name: 'A', enabled: true, baseUrl: 'http://gitlab.test:8929' }] };
    const ctx = vm.createContext({ state, roleAllows: () => true, toast() {},
      prompt(text, initial) {
        assert.equal(initial, ''); assert.ok(text.includes(originalUrl));
        return scenario === 'cancel' ? '' : '1';
      },
      alert: text => messages.push(text),
      confirm: text => { messages.push(text); return scenario === 'confirm'; },
      async api(url, body) {
        assert.equal(url, '/api/gitlab/instances/adopt'); assert.equal(body.instanceId, A);
        calls.push(body);
        return { preview: { originalUrl, candidateUrl, canAdopt: scenario !== 'ambiguous', confirmation: 'preview-proof' } };
      },
      loadMr: async key => opened.push(key)
    });
    vm.runInContext(pick, ctx);
    await ctx.pickMrInstance();
    if (scenario === 'cancel') { assert.equal(calls.length, 0); continue; }
    assert.equal(calls[0].preview, true);
    assert.ok(messages[0].includes('原 MR URL：' + originalUrl));
    assert.ok(messages[0].includes('候选 URL：' + candidateUrl));
    assert.equal(calls.length, scenario === 'confirm' ? 2 : 1);
    if (scenario === 'confirm') {
      assert.equal(calls[1].confirmation, 'preview-proof'); assert.deepEqual(opened, [state.key]);
    } else assert.deepEqual(opened, []);
  }
});
