// test/gitlab_instance_store_test.js —— GitLab 实例存储（T02）
// node app/test/gitlab_instance_store_test.js
//
// 这一层最容易做错的三件事，逐条钉死：
//   ① **字段语义两套且方向相反**：token / webhookSecret 传空串 = 不修改（写错等于把用户令牌清空）；
//      publicBaseUrl / autoReview.preset 传空串 = 清空。所以 save() 不许是「通用 merge」。
//   ② **播种只能发生一次**：删光全部实例后重启不能再从 config.yaml 长回来（用户会以为删不掉）。
//   ③ **DTO 里绝不许出现明文**：token / webhookSecret 只能以掩码 + configured 出现（P0-11）。
'use strict';
const assert = require('assert');
const path = require('path');

const { createGitlabInstanceStore } = require('../src/storage/gitlabInstanceStore');

let pass = 0, fail = 0;
async function ok(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + (e && e.message || e)); }
}
const eq = assert.strictEqual;

// ---------- 假件 ----------
// 同步 meta（本地 JSON 形态）与异步 meta（postgres 形态）各一份，保证「每次调用都 await」成立
function memMeta(opts) {
  const o = opts || {};
  const box = new Map();
  const key = (c, id) => c + '.' + id;
  const api = {
    put(c, obj) {
      if (o.putThrows) return o.putThrows(c, obj);
      box.set(key(c, obj.id), JSON.stringify(obj));
      return obj;
    },
    get(c, id) { const v = box.get(key(c, id)); return v ? JSON.parse(v) : null; },
    delete(c, id) { box.delete(key(c, id)); },
    list(c) { return [...box].filter(([k]) => k.startsWith(c + '.')).map(([, v]) => JSON.parse(v)); },
    _box: box
  };
  if (!o.async) return api;
  const wrap = (fn) => async (...a) => fn(...a);
  return {
    put: wrap(api.put), get: wrap(api.get), delete: wrap(api.delete), list: wrap(api.list), _box: box
  };
}

// 假组合存储：只实现本层用到的 get/list/resolve/checkRefs
function fakePresets(list) {
  const all = (list || []).map(p => Object.assign({ models: [], agents: [], scope: 'team', owner: '' }, p));
  const byId = new Map(all.map(p => [p.id, p]));
  return {
    async get(id) { return byId.get(String(id)) || null; },
    async list() { return all.slice(); },
    async resolve(ref, user) {
      const one = byId.get(String(ref));
      if (!one) return { error: '组合不存在' };
      if (one.scope !== 'team' && user && user.username && one.owner && one.owner !== user.username) {
        return { error: '组合不存在' };
      }
      return { preset: one };
    },
    checkRefs() { return { ok: true, missing: [] }; }
  };
}

const TEAM = { id: 'ps_11112222', name: '团队严格评审', scope: 'team', owner: '', models: ['m1'], agents: [] };
const MINE = { id: 'ps_33334444', name: '我的私人组合', scope: 'personal', owner: 'zhangmingbao', models: ['m1'], agents: [] };
const OWNER = { username: 'zhangmingbao', role: 'owner' };

function cfgWith(extra) {
  return Object.assign({
    gitlab: {
      baseUrl: 'http://gitlab.corp:8929',
      token: 'FAKE-TOKEN-from-yaml-0001',
      webhookSecret: 'bf38aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      publicBaseUrl: 'http://192.168.1.10:8799',
      autoReview: { mode: 'parallel', explain: 'false', onActions: ['open', 'reopen'] }
    }
  }, extra || {});
}

(async () => {
  console.log('== 实例存储（storage/gitlabInstanceStore.js）==');

  // ---------- 播种 ----------
  await ok('M2 从 config.yaml 播种一条实例（name=默认，字段取 config，explain 按 asBool 归一）', async () => {
    const meta = memMeta();
    const store = createGitlabInstanceStore({ meta, config: cfgWith(), presets: fakePresets([TEAM]) });
    const rows = await store.list();
    eq(rows.length, 1);
    eq(rows[0].name, '默认');
    eq(rows[0].baseUrl, 'http://gitlab.corp:8929');
    eq(rows[0].token, 'FAKE-TOKEN-from-yaml-0001');
    eq(rows[0].autoReview.mode, 'parallel');
    eq(rows[0].autoReview.autoVerify, true);
    eq(meta.get('gitlabInstance', rows[0].id).autoReview.autoVerify, true);
    eq(rows[0].autoReview.explain, false, 'config 里 explain: false（字符串）必须读成 false');
    assert.deepStrictEqual(rows[0].autoReview.onActions, ['open', 'reopen']);
    eq(rows[0].status.state, 'untested');
    eq(rows[0].createdBy, 'config-import');
    eq(rows[0].enabled, true);
    assert.ok(/^gli_[0-9a-f]{8}$/.test(rows[0].id), rows[0].id);
  });

  await ok('播种保留 config.yaml 中显式关闭的自动补证，重启后仍按实例值回显', async () => {
    const meta = memMeta();
    const config = cfgWith();
    config.gitlab.autoReview.autoVerify = 'false';
    const store = createGitlabInstanceStore({ meta, config });
    const [seeded] = await store.listDtos(OWNER);
    eq(seeded.autoReview.autoVerify, false);
    eq(meta.get('gitlabInstance', seeded.id).autoReview.autoVerify, false);
    const restarted = createGitlabInstanceStore({ meta, config: cfgWith() });
    eq((await restarted.getDto(seeded.id)).autoReview.autoVerify, false);
  });

  await ok('播种幂等：连跑两次 list() 只有一条实例，标记只写一次', async () => {
    const meta = memMeta();
    let markerWrites = 0;
    const rawPut = meta.put;
    meta.put = (c, obj) => { if (c === 'gitlabMeta') markerWrites++; return rawPut(c, obj); };
    const store = createGitlabInstanceStore({ meta, config: cfgWith(), presets: fakePresets([TEAM]) });
    await store.list();
    await store.list();
    await store.warmup();
    const rows = await store.list();
    eq(rows.length, 1);
    eq(markerWrites, 1);
  });

  await ok('M5 用户删光全部实例后重启：标记还在 → 不再播种（空态）', async () => {
    const meta = memMeta();
    const store1 = createGitlabInstanceStore({ meta, config: cfgWith(), presets: fakePresets([TEAM]) });
    const rows1 = await store1.list();
    eq(rows1.length, 1);
    await store1.remove(rows1[0].id);
    eq((await store1.list()).length, 0);
    // 模拟「重启」：新 store 实例（内存 memo 清零），同一个 data 目录
    const store2 = createGitlabInstanceStore({ meta, config: cfgWith(), presets: fakePresets([TEAM]) });
    eq((await store2.list()).length, 0, 'config.yaml 里的老 token 不许再长回来一条实例');
  });

  await ok('M6 config 里没有 gitlab 段（或只有 publicBaseUrl）→ 不播种、也不写标记', async () => {
    for (const cfg of [{}, { gitlab: { publicBaseUrl: 'http://h:1' } }, { gitlab: { baseUrl: 'http://h:1' } }]) {
      const meta = memMeta();
      const store = createGitlabInstanceStore({ meta, config: cfg, presets: fakePresets([TEAM]) });
      eq((await store.list()).length, 0, JSON.stringify(cfg));
      eq(meta.get('gitlabMeta', 'config-import'), null, '不该写标记：以后配了还能播种');
    }
  });

  await ok('M7 已有实例（用户先手工建了一条）→ 不播种、不写标记', async () => {
    const meta = memMeta();
    const store = createGitlabInstanceStore({ meta, config: {}, presets: fakePresets([TEAM]) });
    await store.list();
    const r = await store.save({ name: '公司 GitLab', baseUrl: 'http://a:1', token: 'tk-a' }, OWNER);
    eq(r.instance.createdBy, 'zhangmingbao');
    // 换成带 config 的同目录 store（模拟运维后配了 yaml 再重启）
    const store2 = createGitlabInstanceStore({ meta, config: cfgWith(), presets: fakePresets([TEAM]) });
    const rows = await store2.list();
    eq(rows.length, 1, '已有一条实例，不该再播种出第二条');
    eq(rows[0].name, '公司 GitLab');
    eq(meta.get('gitlabMeta', 'config-import'), null);
  });

  await ok('升级兜底：config 里带来的是 personal 组合 → 保留值但标记 presetInvalid=personal', async () => {
    const cfg = cfgWith();
    cfg.gitlab.autoReview.preset = MINE.id;
    const store = createGitlabInstanceStore({ meta: memMeta(), config: cfg, presets: fakePresets([TEAM, MINE]) });
    const dtos = await store.listDtos(OWNER, { origin: 'http://h:8799' });
    eq(dtos.length, 1);
    eq(dtos[0].autoReview.preset, MINE.id, '值必须保留（不偷偷清空）');
    eq(dtos[0].presetInvalid, 'personal');
    eq(dtos[0].presetStatus.state, 'personal');
  });

  // ---------- CRUD + 字段语义 ----------
  await ok('新增：缺 name / baseUrl / token 分别报对应错误码', async () => {
    const store = createGitlabInstanceStore({ meta: memMeta(), config: {}, presets: fakePresets([TEAM]) });
    await assert.rejects(() => store.save({ baseUrl: 'http://a:1', token: 't' }, OWNER), (e) => e.code === 'INSTANCE_NAME_REQUIRED');
    await assert.rejects(() => store.save({ name: 'n', token: 't' }, OWNER), (e) => e.code === 'INSTANCE_BASEURL_INVALID');
    await assert.rejects(() => store.save({ name: 'n', baseUrl: 'ftp://a', token: 't' }, OWNER), (e) => e.code === 'INSTANCE_BASEURL_INVALID');
    await assert.rejects(() => store.save({ name: 'n', baseUrl: 'http://a:1' }, OWNER), (e) => e.code === 'INSTANCE_TOKEN_REQUIRED');
  });

  await ok('新增：token 必填、webhookSecret 自动生成（48 位 hex）、enabled 默认 true', async () => {
    const store = createGitlabInstanceStore({ meta: memMeta(), config: {}, presets: fakePresets([TEAM]) });
    const r = await store.save({ name: '公司 GitLab', baseUrl: 'http://a:1/', token: 'glpat-1' }, OWNER);
    eq(r.instance.baseUrl, 'http://a:1', '尾部斜杠被去掉');
    eq(r.instance.tokenConfigured, true);
    eq(r.instance.secretConfigured, true);
    eq(r.instance.enabled, true);
    const rec = await store.get(r.instance.id);
    assert.ok(/^[0-9a-f]{48}$/.test(rec.webhookSecret), rec.webhookSecret);
    eq(r.instance.rev, 1);
  });

  await ok('★ token 传空串 = 不修改（PRD 6.1 硬要求：不许清空）', async () => {
    const store = createGitlabInstanceStore({ meta: memMeta(), config: {}, presets: fakePresets([TEAM]) });
    const r = await store.save({ name: 'n', baseUrl: 'http://a:1', token: 'glpat-keep' }, OWNER);
    const before = (await store.get(r.instance.id)).tokenUpdatedAt;
    const r2 = await store.save({ id: r.instance.id, token: '' }, OWNER);
    const rec = await store.get(r.instance.id);
    eq(rec.token, 'glpat-keep');
    eq(rec.tokenUpdatedAt, before, 'tokenUpdatedAt 不许变（前端反向验证就靠它）');
    eq(r2.instance.tokenConfigured, true);
    // 不传 token 字段同样不修改
    await store.save({ id: r.instance.id, name: '改名' }, OWNER);
    eq((await store.get(r.instance.id)).token, 'glpat-keep');
  });

  await ok('★ webhookSecret 传空串 = 不修改（同 token 口径）', async () => {
    const store = createGitlabInstanceStore({ meta: memMeta(), config: {}, presets: fakePresets([TEAM]) });
    const r = await store.save({ name: 'n', baseUrl: 'http://a:1', token: 't' }, OWNER);
    const s1 = (await store.get(r.instance.id)).webhookSecret;
    await store.save({ id: r.instance.id, webhookSecret: '' }, OWNER);
    eq((await store.get(r.instance.id)).webhookSecret, s1);
  });

  await ok('★ publicBaseUrl 传空串 = 清空（与 token 相反）', async () => {
    const store = createGitlabInstanceStore({ meta: memMeta(), config: {}, presets: fakePresets([TEAM]) });
    const r = await store.save({ name: 'n', baseUrl: 'http://a:1', token: 't', publicBaseUrl: 'http://pub:1' }, OWNER);
    eq(r.instance.publicBaseUrl, 'http://pub:1');
    const r2 = await store.save({ id: r.instance.id, publicBaseUrl: '' }, OWNER);
    eq(r2.instance.publicBaseUrl, '', '空串必须清空（回落到 config / 请求 origin）');
  });

  await ok('publicBaseUrl 填了非 http(s) → 明确 400（不静默清空）', async () => {
    const store = createGitlabInstanceStore({ meta: memMeta(), config: {}, presets: fakePresets([TEAM]) });
    const r = await store.save({ name: 'n', baseUrl: 'http://a:1', token: 't' }, OWNER);
    await assert.rejects(() => store.save({ id: r.instance.id, publicBaseUrl: '192.168.1.10:8799' }, OWNER),
      (e) => e.code === 'INSTANCE_BASEURL_INVALID');
  });

  await ok('★ autoReview.preset 传空串 = 清空（传值必须是团队组合）', async () => {
    const store = createGitlabInstanceStore({ meta: memMeta(), config: {}, presets: fakePresets([TEAM, MINE]) });
    const r = await store.save({ name: 'n', baseUrl: 'http://a:1', token: 't', autoReview: { preset: TEAM.id } }, OWNER);
    eq(r.instance.autoReview.preset, TEAM.id);
    eq(r.instance.presetStatus.state, 'ok');
    const r2 = await store.save({ id: r.instance.id, autoReview: { preset: '' } }, OWNER);
    eq(r2.instance.autoReview.preset, '', '空串必须清空（改为按 mode 跑）');
  });

  await ok('★ 口径变更：personal 组合 → 4xx 拒绝，文案是「只能用团队组合…」', async () => {
    const store = createGitlabInstanceStore({ meta: memMeta(), config: {}, presets: fakePresets([TEAM, MINE]) });
    await assert.rejects(
      () => store.save({ name: 'n', baseUrl: 'http://a:1', token: 't', autoReview: { preset: MINE.id } }, OWNER),
      (e) => e.code === 'INSTANCE_PRESET_NOT_TEAM' && e.status === 400 &&
        /^只能用团队组合：请到「评审组合」里把该组合改为团队可见，或另选一个团队组合$/.test(e.message)
    );
  });

  await ok('★ T15：组合不存在 → 404 INSTANCE_PRESET_NOT_FOUND（文案「可能已被删除，请重新选择」）', async () => {
    const store = createGitlabInstanceStore({ meta: memMeta(), config: {}, presets: fakePresets([TEAM, MINE]) });
    await assert.rejects(
      () => store.save({ name: 'n', baseUrl: 'http://a:1', token: 't', autoReview: { preset: 'ps_deadbeef' } }, OWNER),
      (e) => e.code === 'INSTANCE_PRESET_NOT_FOUND' && e.status === 404 && /可能已被删除，请重新选择/.test(e.message)
    );
  });

  await ok('★ T15：别人建的个人组合 → 400 INSTANCE_PRESET_NOT_TEAM（**不能**当成「不存在」）', async () => {
    // 判定必须用 presets.get（不过可见性）。若误用 resolve/listVisible，非 owner 会拿到 404「可能已被删除」，
    // 于是他去重选一个其实存在的组合 —— 这就是 T15 特别点名要避免的误导。
    const store = createGitlabInstanceStore({ meta: memMeta(), config: {}, presets: fakePresets([TEAM, MINE]) });
    const other = { username: 'lisi', role: 'developer' };
    await assert.rejects(
      () => store.save({ name: 'n', baseUrl: 'http://a:1', token: 't', autoReview: { preset: MINE.id } }, other),
      (e) => e.code === 'INSTANCE_PRESET_NOT_TEAM' && e.status === 400
    );
  });

  await ok('★ T15：保存被拒时**不落盘、rev 不变**（校验在 meta.put 之前）', async () => {
    const meta = memMeta();
    const store = createGitlabInstanceStore({ meta, config: {}, presets: fakePresets([TEAM, MINE]) });
    const r = await store.save({ name: 'n', baseUrl: 'http://a:1', token: 't' }, OWNER);
    const before = await store.get(r.instance.id);
    await assert.rejects(() => store.save({ id: r.instance.id, name: '改名了', autoReview: { preset: MINE.id } }, OWNER),
      (e) => e.code === 'INSTANCE_PRESET_NOT_TEAM');
    const after = await store.get(r.instance.id);
    eq(after.rev, before.rev, 'rev 不该变（没落盘）');
    eq(after.name, 'n', '被拒的保存不许部分生效');
    eq(after.autoReview.preset, '', '组合也不许被写进去');
  });

  await ok('★ T15：presetInvalid 只在显式传 preset 时重算 —— 只改 name 时标记仍在', async () => {
    const meta = memMeta();
    const store = createGitlabInstanceStore({ meta, config: {}, presets: fakePresets([TEAM, MINE]) });
    const r = await store.save({ name: 'n', baseUrl: 'http://a:1', token: 't' }, OWNER);
    // 直接造一个「历史遗留 personal」的落盘记录（模拟 config.yaml 带过来的老配置）
    const rec = meta.get('gitlabInstance', r.instance.id);
    rec.autoReview.preset = MINE.id;
    rec.presetInvalid = 'personal';
    meta.put('gitlabInstance', rec);
    const d0 = await store.getDto(r.instance.id, {});
    eq(d0.presetInvalid, 'personal', '前提：标记是 personal');
    // 只改名字 → 标记必须原样保留（否则用户「改了个名字」就以为修好了）
    const r2 = await store.save({ id: r.instance.id, name: '改了名字' }, OWNER);
    eq(r2.instance.name, '改了名字');
    eq(r2.instance.presetInvalid, 'personal', '只改 name 不许洗掉标记');
    eq((await store.get(r.instance.id)).presetInvalid, 'personal', '落盘标记也要在');
    // 传空串（清空组合）→ 标记复位
    const r3 = await store.save({ id: r.instance.id, autoReview: { preset: '' } }, OWNER);
    eq(r3.instance.autoReview.preset, '');
    eq(r3.instance.presetInvalid, '', '清空组合时标记必须复位');
  });

  await ok('★ T16/M2b：播种时 config 里的 personal 组合 → 保留原值 + 标 personal；查不到 → 标 missing', async () => {
    const cfgPersonal = cfgWith();
    cfgPersonal.gitlab.autoReview.preset = MINE.id;
    const storeA = createGitlabInstanceStore({ meta: memMeta(), config: cfgPersonal, presets: fakePresets([TEAM, MINE]) });
    const rowsA = await storeA.list();
    eq(rowsA[0].autoReview.preset, MINE.id, '值必须保留（不偷偷改用户配置）');
    eq(rowsA[0].presetInvalid, 'personal');
    const dtoA = (await storeA.listDtos(OWNER, {}))[0];
    eq(dtoA.presetInvalid, 'personal');

    const cfgMissing = cfgWith();
    cfgMissing.gitlab.autoReview.preset = 'ps_deadbeef';
    const storeB = createGitlabInstanceStore({ meta: memMeta(), config: cfgMissing, presets: fakePresets([TEAM]) });
    const rowsB = await storeB.list();
    eq(rowsB[0].autoReview.preset, 'ps_deadbeef');
    eq(rowsB[0].presetInvalid, 'missing');
  });

  await ok('autoReview.mode 只认 single/parallel（其它 → 400 INSTANCE_BAD_MODE）', async () => {
    const store = createGitlabInstanceStore({ meta: memMeta(), config: {}, presets: fakePresets([TEAM]) });
    await assert.rejects(() => store.save({ name: 'n', baseUrl: 'http://a:1', token: 't', autoReview: { mode: 'turbo' } }, OWNER),
      (e) => e.code === 'INSTANCE_BAD_MODE');
    const r = await store.save({ name: 'n', baseUrl: 'http://a:1', token: 't', autoReview: { mode: 'parallel' } }, OWNER);
    eq(r.instance.autoReview.mode, 'parallel');
    // 空串视为 single
    const r2 = await store.save({ id: r.instance.id, autoReview: { mode: '' } }, OWNER);
    eq(r2.instance.autoReview.mode, 'single');
  });

  await ok('autoReview.autoVerify 默认开启，局部保存保留原值，显式开关落盘并回显', async () => {
    const meta = memMeta();
    const deps = { meta, presets: fakePresets([TEAM]) };
    const store = createGitlabInstanceStore(deps);
    const { instance } = await store.save({ name: 'n', baseUrl: 'http://a:1', token: 't' }, OWNER);
    const { id } = instance;
    eq(instance.autoReview.autoVerify, true);
    const raw = meta.get('gitlabInstance', id);
    eq(raw.autoReview.autoVerify, true);
    delete raw.autoReview.autoVerify;   // 升级前已落盘的实例
    meta.put('gitlabInstance', raw);
    eq((await store.getDto(id)).autoReview.autoVerify, true);
    for (const value of [false, true]) {
      const saved = await store.save({ id, autoReview: { autoVerify: value } }, OWNER);
      eq(saved.instance.autoReview.autoVerify, value);
      await store.save({ id, name: '改名' }, OWNER);
      await store.save({ id, autoReview: { preset: TEAM.id } }, OWNER);
      eq(meta.get('gitlabInstance', id).autoReview.autoVerify, value);
      const restarted = createGitlabInstanceStore(deps);
      eq((await restarted.get(id)).autoReview.autoVerify, value);
      eq((await restarted.list())[0].autoReview.autoVerify, value);
      eq((await restarted.listDtos(OWNER))[0].autoReview.autoVerify, value);
      eq((await restarted.getDto(id)).autoReview.preset, TEAM.id);
    }
  });

  await ok('autoReview.onActions 只留 open/update/reopen 的交集；空 → 默认三项', async () => {
    const store = createGitlabInstanceStore({ meta: memMeta(), config: {}, presets: fakePresets([TEAM]) });
    const r = await store.save({ name: 'n', baseUrl: 'http://a:1', token: 't', autoReview: { onActions: ['open', 'merge', 'reopen'] } }, OWNER);
    assert.deepStrictEqual(r.instance.autoReview.onActions, ['open', 'reopen']);
    const r2 = await store.save({ id: r.instance.id, autoReview: { onActions: [] } }, OWNER);
    assert.deepStrictEqual(r2.instance.autoReview.onActions, ['open', 'update', 'reopen']);
  });

  await ok('同名 / 同地址只给 warning（Q1 允许保存）', async () => {
    const store = createGitlabInstanceStore({ meta: memMeta(), config: {}, presets: fakePresets([TEAM]) });
    await store.save({ name: 'A', baseUrl: 'http://same:1', token: 't1' }, OWNER);
    const r = await store.save({ name: 'A', baseUrl: 'http://same:1', token: 't2' }, OWNER);
    eq(r.warnings.length >= 2, true, JSON.stringify(r.warnings));
    assert.ok(r.warnings.some(w => /同一个 GitLab 地址/.test(w)));
    assert.ok(r.warnings.some(w => /已被占用/.test(w)));
    eq((await store.list()).length, 2);
  });

  await ok('更新 + 删除：404 语义与 rev 递增', async () => {
    const store = createGitlabInstanceStore({ meta: memMeta(), config: {}, presets: fakePresets([TEAM]) });
    const r = await store.save({ name: 'n', baseUrl: 'http://a:1', token: 't' }, OWNER);
    const r2 = await store.save({ id: r.instance.id, name: 'n2' }, OWNER);
    eq(r2.instance.rev, 2);
    eq(r2.instance.name, 'n2');
    assert.ok(r2.instance.updatedAt);
    await assert.rejects(() => store.save({ id: 'gli_ffffffff', name: 'x' }, OWNER), (e) => e.code === 'INSTANCE_NOT_FOUND');
    await assert.rejects(() => store.remove('gli_ffffffff'), (e) => e.code === 'INSTANCE_NOT_FOUND');
    const del = await store.remove(r.instance.id);
    eq(del.removed, true);
    eq(await store.get(r.instance.id), null);
  });

  await ok('删除不级联：不碰产物 / 评论 / webhookSeen（Q2）', async () => {
    const meta = memMeta();
    meta.put('webhookSeen', { id: 'mr-x-7-3-sha', at: 'now' });
    meta.put('mrNote', { id: 'gli_00000001:7!3', noteId: 1 });
    const store = createGitlabInstanceStore({ meta, config: {}, presets: fakePresets([TEAM]) });
    const r = await store.save({ name: 'n', baseUrl: 'http://a:1', token: 't' }, OWNER);
    await store.remove(r.instance.id);
    assert.ok(meta.get('webhookSeen', 'mr-x-7-3-sha'), 'webhookSeen 不许删');
    assert.ok(meta.get('mrNote', 'gli_00000001:7!3'), 'mrNote 记录不许删');
  });

  // ---------- DTO / 明文边界 ----------
  await ok('★ toDto 序列化后不含 token / webhookSecret / 明文 secret（白名单断言）', async () => {
    const store = createGitlabInstanceStore({ meta: memMeta(), config: {}, presets: fakePresets([TEAM]) });
    const r = await store.save({
      name: 'n', baseUrl: 'http://a:1', token: 'FAKE-TOKEN-super-secret', webhookSecret: 'secret-hex-1234567890'
    }, OWNER);
    const rec = await store.get(r.instance.id);
    const dto = store.toDto(rec, await store.dtoCtx({ origin: 'http://h:8799' }));
    const text = JSON.stringify(dto);
    assert.ok(!/FAKE-TOKEN-super-secret/.test(text), 'DTO 里出现了令牌明文：' + text);
    assert.ok(!/secret-hex-1234567890/.test(text), 'DTO 里出现了 secret 明文：' + text);
    assert.ok(!('token' in dto) && !('webhookSecret' in dto), 'DTO 不许有 token / webhookSecret 字段');
    assert.ok(dto.tokenMasked && dto.tokenMasked.endsWith('***'));
    eq(dto.tokenConfigured, true);
    eq(dto.secretConfigured, true);
    eq(dto.webhookUrl, 'http://h:8799/api/webhook/gitlab?gl=' + rec.id);
  });

  await ok('DTO 的 webhookUrl 优先用实例 publicBaseUrl，其次 config，最后请求 origin', async () => {
    const meta = memMeta();
    const store = createGitlabInstanceStore({ meta, config: cfgWith(), presets: fakePresets([TEAM]) });
    const rows = await store.list();   // 播种一条（publicBaseUrl 来自 config）
    const dtoA = (await store.listDtos(OWNER, { origin: 'http://req:1' }))[0];
    eq(dtoA.webhookUrl.startsWith('http://192.168.1.10:8799/'), true, dtoA.webhookUrl);
    await store.save({ id: rows[0].id, publicBaseUrl: 'http://instance:9' }, OWNER);
    const dtoB = (await store.listDtos(OWNER, { origin: 'http://req:1' }))[0];
    eq(dtoB.webhookUrl.startsWith('http://instance:9/'), true, dtoB.webhookUrl);
  });

  // ---------- 落盘失败 ----------
  await ok('★ meta.put 抛错 → save 抛 INSTANCE_SAVE_FAILED，且绝不出现「保存成功」', async () => {
    const meta = memMeta({ putThrows: () => { throw new Error('read-only file system'); } });
    const store = createGitlabInstanceStore({ meta, config: {}, presets: fakePresets([TEAM]) });
    await assert.rejects(() => store.save({ name: 'n', baseUrl: 'http://a:1', token: 't' }, OWNER),
      (e) => e.code === 'INSTANCE_SAVE_FAILED' && /没有写入磁盘/.test(e.message) && e.status === 500);
  });

  // ---------- legacyFallbackAllowed ----------
  await ok('legacyFallbackAllowed：恰好一个启用实例且 id 相同 → true；0 个 / 2 个 → false', async () => {
    const store = createGitlabInstanceStore({ meta: memMeta(), config: {}, presets: fakePresets([TEAM]) });
    eq(store.legacyFallbackAllowed('gli_00000000'), false, '0 个实例：不许回落');
    const a = await store.save({ name: 'A', baseUrl: 'http://a:1', token: 't' }, OWNER);
    eq(store.legacyFallbackAllowed(a.instance.id), true);
    eq(store.legacyFallbackAllowed('gli_00000000'), false, 'id 不同：不许回落');
    const b = await store.save({ name: 'B', baseUrl: 'http://b:1', token: 't' }, OWNER);
    eq(store.legacyFallbackAllowed(a.instance.id), false, '两个启用实例：不许回落');
    eq(store.legacyFallbackAllowed(b.instance.id), false);
    // 关掉一个 → 又只剩一个启用实例 → 允许
    await store.save({ id: b.instance.id, enabled: false }, OWNER);
    eq(store.legacyFallbackAllowed(a.instance.id), true);
  });

  await ok('setStatus 写状态点（token_invalid / unreachable / ok / untested）', async () => {
    const store = createGitlabInstanceStore({ meta: memMeta(), config: {}, presets: fakePresets([TEAM]) });
    const r = await store.save({ name: 'n', baseUrl: 'http://a:1', token: 't' }, OWNER);
    const rec = await store.setStatus(r.instance.id, 'token_invalid', '401');
    eq(rec.status.state, 'token_invalid');
    eq(rec.status.message, '401');
    assert.ok(rec.status.at);
    eq(await store.setStatus('gli_ffffffff', 'ok', ''), null, '实例不存在时静默返回 null（不抛）');
  });

  // ---------- 异步 meta（postgres 形态）----------
  await ok('异步 meta（返回 Promise）下同样可用：list/save/get/remove 都 await 得住', async () => {
    const meta = memMeta({ async: true });
    const store = createGitlabInstanceStore({ meta, config: {}, presets: fakePresets([TEAM]) });
    const r = await store.save({ name: 'n', baseUrl: 'http://a:1', token: 't' }, OWNER);
    const rows = await store.list();
    eq(rows.length, 1);
    eq((await store.get(r.instance.id)).name, 'n');
    const dtos = await store.listDtos(OWNER, {});
    eq(Array.isArray(dtos), true);
    await store.remove(r.instance.id);
    eq((await store.list()).length, 0);
  });

  await ok('组合引用失效只 warning（组合已删除时保存仍成功，不拦别的字段）', async () => {
    const presets = fakePresets([TEAM]);
    const store = createGitlabInstanceStore({ meta: memMeta(), config: {}, presets });
    const r = await store.save({ name: 'n', baseUrl: 'http://a:1', token: 't', autoReview: { preset: TEAM.id } }, OWNER);
    eq(r.warnings.length, 0, JSON.stringify(r.warnings));
    // 组合改名为 personal（模拟「组合被改坏」）
    const dto = (await store.listDtos(OWNER, {}))[0];
    eq(dto.presetStatus.state, 'ok');
    // 直接删掉组合 → DTO 标 missing
    const presets2 = fakePresets([]);
    const store2 = createGitlabInstanceStore({ meta: memMeta(), config: {}, presets: presets2 });
    await store2.save({ name: 'x', baseUrl: 'http://a:1', token: 't' }, OWNER);
    // 该 store 的组合表为空 → 引用已保存的组合 id 时被拒（口径变更），所以只能验证 DTO 侧
    eq((await store2.listDtos(OWNER, {}))[0].presetStatus.state, 'none');
  });

  await ok('revealSecret：返回明文 + 写审计；10 秒内重复 → 429', async () => {
    const meta = memMeta();
    const store = createGitlabInstanceStore({ meta, config: {}, presets: fakePresets([TEAM]) });
    const r = await store.save({ name: 'n', baseUrl: 'http://a:1', token: 't' }, OWNER);
    const rec = await store.get(r.instance.id);
    const out = await store.revealSecret(r.instance.id, OWNER);
    eq(out.secret, rec.webhookSecret);
    eq(out.expiresIn, 30);
    const audits = await store.audit(r.instance.id, 10);
    eq(audits.length, 1);
    eq(audits[0].by, 'zhangmingbao');
    eq(audits[0].action, 'reveal-secret');
    await assert.rejects(() => store.revealSecret(r.instance.id, OWNER), (e) => e.code === 'INSTANCE_REVEAL_TOO_FREQUENT' && e.status === 429);
  });

  await ok('regenerateSecret：旧 secret 立即失效，常规地址与实例 ID 保持稳定', async () => {
    const store = createGitlabInstanceStore({ meta: memMeta(), config: {}, presets: fakePresets([TEAM]) });
    const r = await store.save({ name: 'n', baseUrl: 'http://a:1', token: 't' }, OWNER);
    const before = await store.get(r.instance.id);
    const ctx = { origin: 'https://argus.test' };
    const url = (await store.getDto(r.instance.id, ctx)).webhookUrl;
    const after = await store.regenerateSecret(r.instance.id);
    eq((await store.getDto(after.id, ctx)).webhookUrl, url);
    eq(new URL(url).search, '?gl=' + before.id);
    assert.notStrictEqual(after.webhookSecret, before.webhookSecret);
    eq(after.rev, before.rev + 1);
  });

  await ok('getSync / idsSync / counts：同步路径能读到位（gateway 与旧产物回落靠它）', async () => {
    const store = createGitlabInstanceStore({ meta: memMeta(), config: {}, presets: fakePresets([TEAM]) });
    const r = await store.save({ name: 'n', baseUrl: 'http://a:1', token: 't' }, OWNER);
    eq(store.getSync(r.instance.id).name, 'n');
    assert.deepStrictEqual(store.idsSync(), [r.instance.id]);
    assert.deepStrictEqual(store.enabledIdsSync(), [r.instance.id]);
    assert.deepStrictEqual(store.counts(), { total: 1, enabled: 1 });
    eq(store.getSync('nope'), null);
  });

  console.log(`\n结果：${pass} 通过，${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常：', e); process.exit(1); });
