'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
function section(from, to) {
  const a = source.indexOf(from), b = source.indexOf(to, a + from.length);
  assert.ok(a >= 0 && b > a, from);
  return source.slice(a, b);
}
const save = section('  async function saveInstance(', '  async function toggleInstanceEnabled');
function editor(id, reject) {
  const calls = [], fields = Object.fromEntries(Object.entries({ name: 'edited', baseUrl: 'https://new.test:8930',
    publicBaseUrl: 'example', token: 'fixture-new', gitAuthMode: 'apiToken' }).map(([f, value]) => [f, {
    value, classList: { add() {} }, focus() { calls.push(['focus', f]); }
  }]));
  const card = { dataset: {}, querySelectorAll: () => [], querySelector: s => fields[/data-gl-f="(\w+)"/.exec(s)?.[1]] };
  const state = { glInstanceEditing: id, glInstances: [] };
  const ctx = vm.createContext({ state, document: { querySelector: () => card }, toast() {}, prompt: () => '新服务',
    glInstanceById: () => ({ baseUrl: 'https://old.test' }), renderInstancePanel: () => calls.push(['render']),
    async api(url, b) {
      calls.push(['save', b]);
      if (reject) throw Object.assign(Error('回链基址非法'), { code: 'INSTANCE_BASEURL_INVALID', data: { field: 'publicBaseUrl' } });
      return { instance: { id: 'gli_aaaaaaaa' } };
    },
    loadInstances: async () => calls.push(['load']), testInstance: async saved => calls.push(['test', saved]) });
  vm.runInContext(save, ctx); return { ctx, calls, fields, state };
}
test('05 草稿与编辑中保存并测试使用当前输入，只测试保存响应的真实 ID', async () => {
  for (const id of ['__draft__', 'gli_bbbbbbbb']) {
    const f = editor(id, false); await f.ctx.saveInstance(id, true);
    const body = f.calls[0][1];
    assert.equal(body.baseUrl, 'https://new.test:8930'); assert.equal(body.token, 'fixture-new');
    assert.equal(body.id, undefined); // 编辑时显式选择「新服务」
    assert.deepEqual(f.calls.at(-1), ['test', 'gli_aaaaaaaa']);
  }
});
test('05 编辑原实例保存新令牌后才测试', async () => {
  const f = editor('gli_aaaaaaaa', false);
  f.ctx.glInstanceById = () => ({ baseUrl: f.fields.baseUrl.value });
  await f.ctx.saveInstance('gli_aaaaaaaa', true);
  assert.equal(f.calls[0][1].id, 'gli_aaaaaaaa'); assert.equal(f.calls[0][1].token, 'fixture-new');
  assert.deepEqual(f.calls.map(c => c[0]), ['save', 'load', 'render', 'test']);
});

test('05 回链字段错误保留草稿、聚焦 publicBaseUrl，且不发送测试', async () => {
  const f = editor('__draft__', true); await f.ctx.saveInstance('__draft__', true);
  assert.deepEqual(f.calls.map(c => c[0]), ['save', 'focus']); assert.equal(f.calls[1][1], 'publicBaseUrl');
  assert.equal(f.state.glInstanceEditing, '__draft__'); assert.equal(f.fields.token.value, 'fixture-new');
});
test('05 草稿只渲染保存类动作和取消；取消不会留下实例', async () => {
  const handlers = {}, state = { glInstances: [], glInstanceEditing: '__draft__' };
  const box = { dataset: {}, addEventListener: (type, handler) => { handlers[type] = handler; } };
  const ctx = vm.createContext({ state, esc: String, glGitAuthModeOptions: () => '', glGitAuthHasSecret: () => false,
    $: id => id === 'glInstList' ? box : null, renderInstancePanel() {} });
  vm.runInContext(section('  function instanceCardHtml', '  // ---------- 渲染') +
    section('  function bindInstancePanel()', '  // ---------- 写操作'), ctx);
  const html = ctx.instanceCardHtml({ id: '__draft__', _draft: true }, {});
  assert.doesNotMatch(html, /data-gl-inst-(?:test|enabled|preset|delete|regen|copy)=/);
  assert.match(html, /保存并测试/); ctx.bindInstancePanel();
  await handlers.click({ target: { closest: () => ({ dataset: { glInstCancel: '__draft__' } }) } });
  assert.equal(state.glInstanceEditing, ''); assert.deepEqual(state.glInstances, []);
});
test('08 跳过旧产物与部分成功的展示分别取返回结果', () => {
  const ctx = vm.createContext({});
  vm.runInContext(section('  function publicationText', '  function renderPublication'), ctx);
  assert.equal(ctx.publicationText({ skipped: true, reason: '未归属' }), '未归属');
  assert.match(ctx.publicationText({ comment: { ok: true }, desc: { ok: false, error: 'HTTP 403' } }), /讨论区：已同步.*描述：失败.*403/);
});
test('10 个人组合直接编辑、空列表直达创建，失效卡片可直接选择替换', () => {
  const ctx = vm.createContext({ esc: String, glTeamPresets: () => [], glMyPersonalPresets: () => [{ id: 'personal', name: '我的' }] });
  vm.runInContext(section('  function glPresetEmptyHintHtml', '  // ---------- 卡片'), ctx);
  assert.match(ctx.glPresetEmptyHintHtml(false), /按模式跑[\s\S]*data-gl-inst-gopreset="personal"/);
  ctx.glMyPersonalPresets = () => [];
  assert.match(ctx.glPresetEmptyHintHtml(false), /data-gl-inst-gopreset="new"/);
  const html = ctx.presetInvalidBanner({ id: 'A', presetStatus: { state: 'stale', ok: false }, autoReview: { preset: 'fixed' } });
  assert.match(html, /data-gl-inst-gopreset="fixed"/); assert.match(html, /data-gl-inst-replace="A"/);
});
test('11 列表失败保留缓存；刷新后当前默认和历史组合快照分别显示', async () => {
  const chip = { classList: { add() {}, remove() {} }, dataset: {} };
  const old = { id: 'A', enabled: true, name: '实例 A', baseUrl: 'https://git.test:8929',
    autoReview: { preset: 'new' }, presetStatus: { name: '新组合' } };
  const state = { glInstancesLoaded: true, glInstances: [old], mr: { instanceId: 'A', roundPresets: ['旧组合'] } };
  const ctx = vm.createContext({ state, $: () => chip, syncMrInstancePick() {}, gitlabRowLabel: () => '实例 A · git.test:8929',
    glInstanceById: id => state.glInstances.find(x => x.id === id), api: async () => { throw Error('离线'); } });
  vm.runInContext('let glInstanceRequest=0;\n' + section('  async function loadInstances(force)', '  // ---------- 组合下拉') +
    section('  function renderMrInstanceChip()', '  // 先展示归属证据'), ctx);
  await ctx.loadInstances(true); assert.equal(state.glInstances[0], old); ctx.renderMrInstanceChip();
  assert.match(chip.textContent, /读取失败.*重试/); assert.doesNotMatch(chip.textContent, /已删除/);
  ctx.api = async () => ({ instances: [old] });
  await ctx.loadInstances(true); ctx.renderMrInstanceChip();
  assert.match(chip.textContent, /8929.*当前默认：新组合.*本轮快照：旧组合/);
});
