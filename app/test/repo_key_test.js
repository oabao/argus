// test/repo_key_test.js —— 仓库标识与仓库级配置（docs/增量影响判定规范.md 第六章）
//
// 本用例锁四件事：
//   ① 仓库键能区分**同名仓库**（`team-a/payment` 与 `team-b/payment` 绝不能串台）；
//   ② 本地路径在**存配置时**归一化（去尾斜杠 / 展开 `~` / 折叠重复分隔符），同一目录只有一种写法；
//   ③ 两级配置**逐字段合并**，未声明字段沿用全局默认（不是整份替换）；
//   ④ 校验口径：未知字段忽略并记日志、越界静默夹取、策略名非法回落、clusterMax<clusterTarget 以 clusterMax 为准，
//      并且 `configSource` 如实记录每个字段来自全局还是仓库级（否则事后没法回答「为什么这次是全量」）。
//
// 运行：node test/repo_key_test.js
'use strict';
const assert = require('assert');
const os = require('os');

const repoKey = require('../src/core/repoKey');

let pass = 0;
let fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); } catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + (e && e.message ? e.message : e)); }
}

console.log('仓库标识与仓库级配置（v1）');

// ===========================================================================
// A. 仓库标识：同名仓库必须区分
// ===========================================================================
ok('A1 GitLab 键 = gitlab:<实例>:<path_with_namespace>（含 group 层级）', () => {
  const k = repoKey.gitlabRepoKey({ instanceId: 'gli_3f2a91c4', pathWithNamespace: 'team-a/backend/payment' });
  assert.strictEqual(k, 'gitlab:gli_3f2a91c4:team-a/backend/payment');
});

ok('A2 同名仓库（team-a/payment vs team-b/payment）必须是两个键', () => {
  const a = repoKey.gitlabRepoKey({ instanceId: 'gl-a', pathWithNamespace: 'team-a/payment' });
  const b = repoKey.gitlabRepoKey({ instanceId: 'gl-a', pathWithNamespace: 'team-b/payment' });
  assert.notStrictEqual(a, b, '只按仓库名配会串台');
  assert.strictEqual(repoKey.sameRepoKey(a, b), false);
});

ok('A3 同一仓库名在不同 GitLab 实例上也是两个键', () => {
  const a = repoKey.gitlabRepoKey({ instanceId: 'gl-a', pathWithNamespace: 'team/payment' });
  const b = repoKey.gitlabRepoKey({ instanceId: 'gl-b', pathWithNamespace: 'team/payment' });
  assert.notStrictEqual(a, b);
});

ok('A4 MR 事件不带 path_with_namespace 时从 web_url 解析（与 client.js 同口径）', () => {
  const k = repoKey.gitlabRepoKey({
    instanceId: 'gl-a',
    webUrl: 'https://gitlab.example.com/team-a/backend/payment/-/merge_requests/203'
  });
  assert.strictEqual(k, 'gitlab:gl-a:team-a/backend/payment');
  assert.strictEqual(repoKey.gitlabPathFromWebUrl('https://gl.example.com/g/sub/p'), 'g/sub/p');
});

ok('A5 取不到仓库全路径时返回空串（不猜）', () => {
  assert.strictEqual(repoKey.gitlabRepoKey({ instanceId: 'gl-a' }), '');
  assert.strictEqual(repoKey.gitlabRepoKey({ pathWithNamespace: 'team-a/payment' }), '', '实例标识缺失也不能猜');
});

ok('A6 本地键 = local:local:<绝对路径>，且存配置时归一化（尾斜杠 / 重复斜杠 / ~ / .git）', () => {
  const a = repoKey.localRepoKey('/Users/zmb/repos/argus/');
  const b = repoKey.localRepoKey('/Users/zmb/repos//argus');
  const c = repoKey.localRepoKey('/Users/zmb/repos/argus');
  assert.strictEqual(a, 'local:local:/Users/zmb/repos/argus');
  assert.strictEqual(a, b);
  assert.strictEqual(a, c);
  assert.strictEqual(repoKey.localRepoKey('~/repos/argus'), 'local:local:' + os.homedir() + '/repos/argus');
});

ok('A7 本地同名项目（不同目录）必须是两个键', () => {
  const a = repoKey.localRepoKey('/Users/zmb/work/team-a/payment');
  const b = repoKey.localRepoKey('/Users/zmb/work/team-b/payment');
  assert.notStrictEqual(a, b);
});

ok('A8 makeRepoKey 按来源分派；没说来源时先试 GitLab、再按本地目录', () => {
  assert.strictEqual(
    repoKey.makeRepoKey({ source: 'gitlab', instanceId: 'gl-a', pathWithNamespace: 'a/b' }),
    'gitlab:gl-a:a/b'
  );
  assert.strictEqual(repoKey.makeRepoKey({ source: 'local', root: '/tmp/x/' }), 'local:local:/tmp/x');
  assert.strictEqual(
    repoKey.makeRepoKey({ instanceId: 'gl-a', pathWithNamespace: 'a/b', root: '/tmp/y' }),
    'gitlab:gl-a:a/b',
    'MR 场景优先 GitLab'
  );
  assert.strictEqual(repoKey.makeRepoKey({ root: '/tmp/y' }), 'local:local:/tmp/y');
});

// ===========================================================================
// B. 解析与归一化
// ===========================================================================
ok('B1 解析往返：key → 字段 → 同一个 key', () => {
  const p = repoKey.parseRepoKey('gitlab:gl-a:team-a/backend/payment');
  assert.strictEqual(p.ok, true, p.error);
  assert.strictEqual(p.sourceType, 'gitlab');
  assert.strictEqual(p.instanceId, 'gl-a');
  assert.strictEqual(p.path, 'team-a/backend/payment');
  assert.strictEqual(p.key, 'gitlab:gl-a:team-a/backend/payment');
  const l = repoKey.parseRepoKey('local:local:/Users/zmb/repos/argus/');
  assert.strictEqual(l.ok, true, l.error);
  assert.strictEqual(l.key, 'local:local:/Users/zmb/repos/argus', '解析也要归一化，否则同一仓库两份配置');
});

ok('B2 非法键解析失败（不匹配任何仓库，交给调用方记日志）', () => {
  for (const bad of ['', 'payment', 'gitlab:gl-a', 'svn:x:/a/b', 'gitlab::a/b', ':local:/a/b']) {
    assert.strictEqual(repoKey.parseRepoKey(bad).ok, false, '应判非法：' + JSON.stringify(bad));
  }
});

ok('B3 normalizeRepoKey 把两种写法归一成一种', () => {
  assert.strictEqual(repoKey.normalizeRepoKey('gitlab:gl-a:team-a/payment/'), 'gitlab:gl-a:team-a/payment');
  assert.strictEqual(repoKey.normalizeRepoKey('local:local:/a/b/'), 'local:local:/a/b');
  assert.strictEqual(repoKey.normalizeRepoKey('乱写的'), '乱写的', '解析不了就原样返回，绝不乱匹配');
});

// ===========================================================================
// C. 两级配置：逐字段合并 + configSource
// ===========================================================================
const GLOBAL_CFG = {
  strategy: 'cluster',
  clusterAlgorithm: 'kmeans++',
  clusterMax: 40,
  clusterHitThreshold: 0.6,
  callchainDepth: 3,
  maxChangedFunctions: 80
};

ok('C1 仓库级只声明一个字段 → 其余全部沿用全局默认（逐字段合并，不是整份替换）', () => {
  const r = repoKey.resolveConfig({
    global: GLOBAL_CFG,
    repos: { 'gitlab:gl-a:team-a/backend/payment': { strategy: 'full' } },
    repoKey: 'gitlab:gl-a:team-a/backend/payment'
  });
  assert.strictEqual(r.matched, true);
  assert.strictEqual(r.effective.strategy, 'full', '仓库级覆盖生效');
  assert.strictEqual(r.effective.clusterHitThreshold, 0.6, '没声明的字段必须保留全局值');
  assert.strictEqual(r.effective.callchainDepth, 3);
  assert.strictEqual(r.configSource.strategy, 'repo');
  assert.strictEqual(r.configSource.clusterHitThreshold, 'global', 'configSource 要如实记「这个字段来自全局」');
  assert.strictEqual(r.configSource.clusterTarget, 'default');
});

ok('C2 规范 6.4 的示例场景：支付仓库 full / 前端 callchain 5 层 + 阈值 0.4 / 本地 graph-community', () => {
  const repos = {
    'gitlab:gl-a:team-a/backend/payment': { strategy: 'full' },
    'gitlab:gl-a:team-a/frontend-web': { strategy: 'callchain', callchainDepth: 5, clusterHitThreshold: 0.4 },
    'local:local:/Users/zmb/repos/argus': { clusterAlgorithm: 'graph-community', clusterMax: 80 }
  };
  const pay = repoKey.resolveConfig({ global: GLOBAL_CFG, repos, repoKey: 'gitlab:gl-a:team-a/backend/payment' });
  const fe = repoKey.resolveConfig({ global: GLOBAL_CFG, repos, repoKey: 'gitlab:gl-a:team-a/frontend-web' });
  const lo = repoKey.resolveConfig({ global: GLOBAL_CFG, repos, repoKey: 'local:local:/Users/zmb/repos/argus/' });
  assert.strictEqual(pay.effective.strategy, 'full');
  assert.strictEqual(fe.effective.strategy, 'callchain');
  assert.strictEqual(fe.effective.callchainDepth, 5);
  assert.strictEqual(fe.effective.clusterHitThreshold, 0.4);
  assert.strictEqual(fe.effective.clusterMax, 40, '前端仓库没改 clusterMax，应沿用全局');
  assert.strictEqual(lo.matched, true, '本地仓库键归一化后要能匹配（两种写法都算）');
  assert.strictEqual(lo.effective.clusterAlgorithm, 'graph-community');
  assert.strictEqual(lo.effective.clusterMax, 80);
});

ok('C3 没有仓库级配置 → matched=false，全部字段来源是 global/default，并记日志', () => {
  const logs = [];
  const r = repoKey.resolveConfig({
    global: GLOBAL_CFG,
    repos: { 'gitlab:gl-a:team-a/backend/payment': { strategy: 'full' } },
    repoKey: 'gitlab:gl-a:team-b/payment',
    log: (m) => logs.push(m)
  });
  assert.strictEqual(r.matched, false, '同名不同命名空间的仓库绝对不能命中');
  assert.strictEqual(r.effective.strategy, 'cluster');
  assert.ok(logs.some(l => /没有仓库级配置/.test(l)), JSON.stringify(logs));
});

ok('C4 未知字段：忽略并记一条日志（配置写错不能把评审打挂）', () => {
  const logs = [];
  const r = repoKey.resolveConfig({
    global: GLOBAL_CFG,
    repos: { 'local:local:/r': { clusterStrategy: 'full', clusterMax: 10 } },
    repoKey: 'local:local:/r',
    log: (m) => logs.push(m)
  });
  assert.strictEqual(r.effective.clusterMax, 10);
  assert.ok(r.unknownFields.includes('clusterStrategy'), JSON.stringify(r.unknownFields));
  assert.ok(logs.some(l => /未知配置项/.test(l)), JSON.stringify(logs));
  assert.strictEqual(r.effective.strategy, 'cluster', '拼错的字段不许生效');
});

ok('C5 取值越界：静默夹到合法区间', () => {
  const r = repoKey.resolveConfig({
    global: GLOBAL_CFG,
    repos: { 'local:local:/r': { clusterHitThreshold: 1.8, callchainDepth: 0, maxChangedRatio: -1 } },
    repoKey: 'local:local:/r'
  });
  assert.strictEqual(r.effective.clusterHitThreshold, 1);
  assert.strictEqual(r.effective.callchainDepth, 1);
  assert.strictEqual(r.effective.maxChangedRatio, 0.001);
  assert.ok(r.warnings.some(w => /越界/.test(w)), JSON.stringify(r.warnings));
});

ok('C6 策略名非法 → 回落（不生效），并记日志', () => {
  const logs = [];
  const r = repoKey.resolveConfig({
    global: GLOBAL_CFG,
    repos: { 'local:local:/r': { strategy: 'magic' } },
    repoKey: 'local:local:/r',
    log: (m) => logs.push(m)
  });
  assert.strictEqual(r.effective.strategy, 'cluster', '非法策略名必须回落到全局默认');
  assert.strictEqual(r.configSource.strategy, 'global');
  assert.ok(logs.some(l => /非法/.test(l)), JSON.stringify(logs));
});

ok('C7 clusterMax < clusterTarget → 以 clusterMax 为准并提示', () => {
  const r = repoKey.resolveConfig({
    global: GLOBAL_CFG,
    repos: { 'local:local:/r': { clusterMax: 5 } },
    repoKey: 'local:local:/r'
  });
  assert.strictEqual(r.effective.clusterTarget <= r.effective.clusterMax, true);
  assert.ok(r.warnings.some(w => /clusterTarget/.test(w)), JSON.stringify(r.warnings));
});

ok('C8 仓库键无法解析 → 不匹配任何仓库 + 记日志（绝不瞎猜）', () => {
  const logs = [];
  const r = repoKey.resolveConfig({
    global: GLOBAL_CFG,
    repos: { 'payment': { strategy: 'full' } },
    repoKey: 'local:local:/r',
    log: (m) => logs.push(m)
  });
  assert.strictEqual(r.matched, false);
  assert.ok(logs.some(l => /无法解析/.test(l)), JSON.stringify(logs));
});

ok('C9 defaultConfig 每次返回新对象（调用方改了不污染默认值）', () => {
  const a = repoKey.defaultConfig();
  a.strategy = 'full';
  const b = repoKey.defaultConfig();
  assert.strictEqual(b.strategy, 'cluster');
  assert.strictEqual(repoKey.defaultConfig().clusterMax, 40);
});

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
