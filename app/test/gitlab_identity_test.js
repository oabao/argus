// test/gitlab_identity_test.js —— 身份串 / 密钥工具的纯函数矩阵（T01）
// node app/test/gitlab_identity_test.js
//
// 为什么这里要逐条钉死：
//   身份串是 P0-9（两实例同 pid!iid 不串台）的唯一硬改点，它错了下面所有层都静默串台
//   —— 产物 key 一样、评论记录 id 一样、幂等键一样，界面上看不出任何异常。
//   所以生成 / 解析 / 匹配三件事的每一条分支都在这里断言一次，改动前先看这里。
'use strict';
const assert = require('assert');

const identity = require('../src/gitlab/identity');
const secrets = require('../src/gitlab/secrets');

let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + (e.message || e)); }
}

const A = 'gli_3f2a91c4';
const B = 'gli_0b1c2d3e';

console.log('== 身份串（gitlab/identity.js）==');

// ---------- 生成 ----------
ok('mrRepoId 生成新串：gitlab-mr:<实例>:<pid>!<iid>', () => {
  assert.strictEqual(identity.mrRepoId(A, '18742', '203'), 'gitlab-mr:gli_3f2a91c4:18742!203');
});
ok('mrRepoId 数字入参与字符串入参等价（projectId/iid 会被 String 化）', () => {
  assert.strictEqual(identity.mrRepoId(A, 18742, 203), identity.mrRepoId(A, '18742', '203'));
});
ok('mrRepoId 漏传实例 id → 立刻抛错（不允许静默退化成旧串）', () => {
  assert.throws(() => identity.mrRepoId('', '1', '1'), /合法的实例 id/);
  assert.throws(() => identity.mrRepoId(undefined, '1', '1'), /合法的实例 id/);
  assert.throws(() => identity.mrRepoId(null, 1, 1), /合法的实例 id/);
});
ok('mrRepoId 实例 id 形态不对（大写 / 位数不对 / 少前缀）→ 抛错', () => {
  assert.throws(() => identity.mrRepoId('gli_3F2A91C4', '1', '1'), /合法的实例 id/);
  assert.throws(() => identity.mrRepoId('gli_3f2a91c', '1', '1'), /合法的实例 id/);
  assert.throws(() => identity.mrRepoId('3f2a91c4', '1', '1'), /合法的实例 id/);
});
ok('mrRepoId 缺 projectId / iid → 抛错', () => {
  assert.throws(() => identity.mrRepoId(A, '', '1'), /projectId 与 iid/);
  assert.throws(() => identity.mrRepoId(A, '1', ''), /projectId 与 iid/);
});
ok('mrRepoIdLegacy 生成旧串（显式读老产物时用）', () => {
  assert.strictEqual(identity.mrRepoIdLegacy('7', '3'), 'gitlab-mr:7!3');
});
ok('newInstanceId 形态 ^gli_[0-9a-f]{8}$ 且连续两次不同', () => {
  const a = identity.newInstanceId();
  const b = identity.newInstanceId();
  assert.ok(identity.INSTANCE_ID_RE.test(a), a);
  assert.ok(identity.INSTANCE_ID_RE.test(b), b);
  assert.notStrictEqual(a, b);
});

// ---------- 解析 ----------
ok('解析新串 → {instanceId, projectId, iid, legacy:false}', () => {
  assert.deepStrictEqual(identity.parseRepoId('gitlab-mr:gli_3f2a91c4:18742!203'), {
    instanceId: 'gli_3f2a91c4', projectId: '18742', iid: '203', legacy: false
  });
});
ok('解析旧串 gitlab-mr:7!3 → legacy:true、instanceId 空', () => {
  assert.deepStrictEqual(identity.parseRepoId('gitlab-mr:7!3'), {
    instanceId: '', projectId: '7', iid: '3', legacy: true
  });
});
ok('解析坏串 → null（不猜）', () => {
  for (const bad of ['gitlab-mr:bad:1!1', 'gitlab-mr:1', 'abc', '', 'gitlab-mr:', 'gitlab-mr:1!', 'gitlab-mr:!1',
    'gitlab-mr:', 'gitlab-mr:gli_3f2a91c4:', 'gitlab-mr:gli_3f2a91c4:1', null, undefined]) {
    assert.strictEqual(identity.parseRepoId(bad), null, '应为 null：' + String(bad));
  }
});
ok('解析：projectId/iid 必须是数字（非数字旧串按坏串处理）', () => {
  assert.strictEqual(identity.parseRepoId('gitlab-mr:root/repo!3'), null);
  assert.strictEqual(identity.parseRepoId('gitlab-mr:7!abc'), null);
});
ok('解析：按最后一个 `!` 切；切出来的 projectId 不是纯数字 → 整体判坏串（不猜）', () => {
  // 「按最后一个 ! 切」是为了让脏串也能无歧义切分，切完仍要过 projectId/iid 的数字校验
  assert.strictEqual(identity.parseRepoId('gitlab-mr:gli_3f2a91c4:7!9!3'), null);
  assert.strictEqual(identity.parseRepoId('gitlab-mr:7!9!3'), null);
});
ok('isMrRepo 只认前缀', () => {
  assert.strictEqual(identity.isMrRepo('gitlab-mr:1!1'), true);
  assert.strictEqual(identity.isMrRepo('gitlab-mr:gli_3f2a91c4:1!1'), true);
  assert.strictEqual(identity.isMrRepo('/data/repos/x'), false);
  assert.strictEqual(identity.isMrRepo(''), false);
});

// ---------- mrIdentityOf ----------
ok('mrIdentityOf：有实例 → 新串；无实例 → 旧串', () => {
  assert.strictEqual(identity.mrIdentityOf({ instanceId: A, projectId: '7', iid: 3 }), 'gitlab-mr:gli_3f2a91c4:7!3');
  assert.strictEqual(identity.mrIdentityOf({ projectId: '7', iid: 3 }), 'gitlab-mr:7!3');
  assert.strictEqual(identity.mrIdentityOf({ instanceId: '', projectId: '7', iid: 3 }), 'gitlab-mr:7!3');
});
ok('mrIdentityOf：instanceId 形态坏 → 退回旧串（读老数据不能炸）', () => {
  assert.strictEqual(identity.mrIdentityOf({ instanceId: 'bad', projectId: '7', iid: 3 }), 'gitlab-mr:7!3');
});
ok('mrIdentityOf：缺 projectId/iid → 空串', () => {
  assert.strictEqual(identity.mrIdentityOf(null), '');
  assert.strictEqual(identity.mrIdentityOf({}), '');
  assert.strictEqual(identity.mrIdentityOf({ projectId: '7' }), '');
});

// ---------- mrMatches（设计 §4.4-④ 的 5 行规则逐条）----------
ok('mrMatches ①：identity 解析失败 → false', () => {
  assert.strictEqual(identity.mrMatches('abc', { projectId: '7', iid: 3 }), false);
  assert.strictEqual(identity.mrMatches('', { projectId: '7', iid: 3 }), false);
});
ok('mrMatches ②：projectId / iid 不等 → false', () => {
  assert.strictEqual(identity.mrMatches('gitlab-mr:7!3', { projectId: '7', iid: 4 }), false);
  assert.strictEqual(identity.mrMatches('gitlab-mr:7!3', { projectId: '8', iid: 3 }), false);
});
ok('mrMatches ③：两边都有实例 → 必须相等', () => {
  assert.strictEqual(identity.mrMatches(`gitlab-mr:${A}:7!3`, { instanceId: A, projectId: '7', iid: 3 }), true);
  assert.strictEqual(identity.mrMatches(`gitlab-mr:${A}:7!3`, { instanceId: B, projectId: '7', iid: 3 }), false);
});
ok('mrMatches ④：只有一边有实例 → true（升级前入队的老任务）', () => {
  assert.strictEqual(identity.mrMatches('gitlab-mr:7!3', { instanceId: A, projectId: '7', iid: 3 }), true);
  assert.strictEqual(identity.mrMatches(`gitlab-mr:${A}:7!3`, { projectId: '7', iid: 3 }), true);
});
ok('mrMatches ⑤：两边都没有实例 → true', () => {
  assert.strictEqual(identity.mrMatches('gitlab-mr:7!3', { projectId: '7', iid: 3 }), true);
});
ok('mrMatches：老地址形态 gitlab-mr:18742!203 仍可用（c46 直接这么调）', () => {
  assert.strictEqual(identity.mrMatches('gitlab-mr:18742!203', { projectId: 18742, iid: 203 }), true);
  assert.strictEqual(identity.mrMatches('gitlab-mr:18742!203', { instanceId: A, projectId: 18742, iid: 203 }), true);
  assert.strictEqual(identity.mrMatches('gitlab-mr:18742!203', { projectId: 18742, iid: 999 }), false);
});

console.log('\n== 密钥工具（gitlab/secrets.js）==');

ok('mask：前 4 位 + ***，空值仍为空', () => {
  assert.strictEqual(secrets.mask('glpat-jpHTI8Ne5'), 'glpa***');
  assert.strictEqual(secrets.mask(''), '');
  assert.strictEqual(secrets.mask(null), '');
  assert.strictEqual(secrets.mask(undefined), '');
});
ok('newSecret：48 位 hex（与 config.yaml 样例同长）', () => {
  const s = secrets.newSecret();
  assert.strictEqual(s.length, 48);
  assert.ok(/^[0-9a-f]{48}$/.test(s), s);
  assert.notStrictEqual(secrets.newSecret(), s);
});
ok('sameSecret：相等 → true', () => {
  assert.strictEqual(secrets.sameSecret('abc123', 'abc123'), true);
});
ok('sameSecret：长度不等 → false 且**不抛**（timingSafeEqual 不等长会抛）', () => {
  assert.strictEqual(secrets.sameSecret('abc', 'abcd'), false);
  assert.strictEqual(secrets.sameSecret('', 'x'), false);
});
ok('sameSecret：空串 vs 空串 → false（没配 secret 不许当成验签通过）', () => {
  assert.strictEqual(secrets.sameSecret('', ''), false);
  assert.strictEqual(secrets.sameSecret(null, null), false);
  assert.strictEqual(secrets.sameSecret(undefined, undefined), false);
});
ok('sameSecret：同长但不同 → false', () => {
  assert.strictEqual(secrets.sameSecret('abcd', 'abce'), false);
});
ok('SECRET_REVEAL_MS = 30000', () => {
  assert.strictEqual(secrets.SECRET_REVEAL_MS, 30000);
});

ok('webhookUrl：gl 排第一，其余参数按顺序追加', () => {
  assert.strictEqual(
    secrets.webhookUrl('http://192.168.1.10:8799', A, { skipNonCode: 1 }),
    'http://192.168.1.10:8799/api/webhook/gitlab?gl=gli_3f2a91c4&skipNonCode=1'
  );
});
ok('webhookUrl：实例 id 非法/缺失 → 不带 gl（也不报错）', () => {
  assert.strictEqual(secrets.webhookUrl('http://h:1', 'bad', {}), 'http://h:1/api/webhook/gitlab');
  assert.strictEqual(secrets.webhookUrl('http://h:1', '', {}), 'http://h:1/api/webhook/gitlab');
});
ok('webhookUrl：基址非法 / 为空 → 返回空串（不给点不开的链接）', () => {
  assert.strictEqual(secrets.webhookUrl('', A, {}), '');
  assert.strictEqual(secrets.webhookUrl('127.0.0.1:8799', A, {}), '');
  assert.strictEqual(secrets.webhookUrl('javascript:alert(1)', A, {}), '');
});
ok('webhookUrl：尾斜杠被去掉（不会拼出 //api）', () => {
  assert.strictEqual(secrets.webhookUrl('http://h:1///', A, {}), 'http://h:1/api/webhook/gitlab?gl=gli_3f2a91c4');
});
ok('webhookUrl：空值参数自动跳过（不出现 skipDirs=）', () => {
  assert.strictEqual(secrets.webhookUrl('http://h:1', A, { skipDirs: '', project: null }), 'http://h:1/api/webhook/gitlab?gl=gli_3f2a91c4');
});

// ---------- storeKey 天然分实例（不改 artifactStore，只验口径）----------
console.log('\n== 产物 key 自动分实例 ==');
ok('同一 pid!iid 在 A / B 两个实例下算出不同 key（P0-9 的地基）', () => {
  const crypto = require('crypto');
  const key = (repo) => crypto.createHash('sha256').update(`${repo}|main|feature`, 'utf8').digest('hex').slice(0, 16);
  const ka = key(identity.mrRepoId(A, '7', '3'));
  const kb = key(identity.mrRepoId(B, '7', '3'));
  const kOld = key(identity.mrRepoIdLegacy('7', '3'));
  assert.notStrictEqual(ka, kb);
  assert.notStrictEqual(ka, kOld);
  assert.notStrictEqual(kb, kOld);
});
ok('前缀仍是 gitlab-mr:（artifactStore 的前缀判定继续成立）', () => {
  assert.ok(identity.mrRepoId(A, '7', '3').startsWith('gitlab-mr:'));
  assert.ok(identity.mrRepoIdLegacy('7', '3').startsWith('gitlab-mr:'));
});

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
