// test/mrstores_test.js —— MR 产物定位（core/mrstores.js）
// node app/test/mrstores_test.js
//
// 覆盖（离线，全部 mock 存储，不依赖网络 / 真实磁盘）：
//   ① 异步 listReviews（**S3/MinIO 形态**：async 返回 Promise）—— 兜底分支不得抛
//      `all.filter is not a function`（真实回归：抽模块时漏了 await，本地同步实现测不出来，
//      S3 部署下 MR 的打开/看文件/生成回写/tree 会 500）
//   ② 同步 listReviews（本地 JSON 形态）—— 同一套断言，证明两种实现都能跑
//   ③ 三级查找：精确命中 / 反方向命中 / 只剩「按 repo 反查」兜底 / 确实不存在返回 null
//   ④ `.v<ts>` 归档版本不会被当成「当前产物」
//   ⑤ 有分支提示时按分支对消歧，无提示且多份时取最新
'use strict';
const assert = require('assert');
const crypto = require('crypto');

const { createMrStoreLocator } = require('../src/core/mrstores');

let pass = 0, fail = 0;
async function ok(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + (e.message || e)); }
}

// 与 artifactStore 同算法的 storeKey（这里只需要「同样的输入得同样的 key」，不依赖具体实现）
const storeKey = (repo, base, target) =>
  crypto.createHash('sha256').update(`${repo}|${base}|${target}`, 'utf8').digest('hex').slice(0, 16);

const MR_REPO = 'gitlab-mr:1!1';
// 老形态产物：store 里的 base/target 是反的（base=source、target=target_branch），mr 里是权威分支
const MR_STORE = {
  repo: MR_REPO, base: 'feature/drop-logger', target: 'main',
  mr: { projectId: '1', iid: 1, targetBranch: 'main', sourceBranch: 'feature/drop-logger', title: 't' },
  hunks: {}, contexts: {}, stats: { at: '2026-12-01T00:00:00.000Z' }, updatedAt: '2026-12-01T00:00:00.000Z'
};
// 正向 key（v2.16.1 之后新建产物用这个方向），老产物落在反向 key 上
const KEY_REVERSED = storeKey(MR_REPO, 'feature/drop-logger', 'main');
const KEY_FORWARD = storeKey(MR_REPO, 'main', 'feature/drop-logger');

function makeStore(opts) {
  const o = opts || {};
  const reviews = o.reviews || [{ key: KEY_REVERSED, store: MR_STORE }];
  const load = o.load || (async (k) => {
    const hit = reviews.find(r => r.key === k);
    return hit ? hit.store : null;
  });
  // async = S3/MinIO 形态；sync = 本地 JSON 形态 —— 定位器必须两种都吃得下
  const list = o.async === false
    ? () => reviews.slice()
    : async () => reviews.slice();
  return { storeKey, loadReview: load, listReviews: list };
}

(async () => {
  console.log('MR 产物定位测试（mrstores）');

  // ---------- ① 异步 listReviews（S3 形态）----------
  await ok('S3 形态（async listReviews）：空 base/target 走兜底，不抛 TypeError', async () => {
    const loc = createMrStoreLocator({ artifacts: makeStore(), gitlab: null });
    const hit = await loc.findMrEntry(MR_REPO, '', '');
    assert.ok(hit, '应命中产物');
    assert.strictEqual(hit.key, KEY_REVERSED);
    assert.ok(hit.store && hit.store.mr, '应带回产物本体');
  });

  await ok('S3 形态：loadReview 全落空、只有异步 listReviews 可用时仍能找到', async () => {
    const loc = createMrStoreLocator({
      artifacts: makeStore({ load: async () => null }),
      gitlab: null
    });
    const hit = await loc.findMrEntry(MR_REPO, '', '');
    assert.strictEqual(hit && hit.key, KEY_REVERSED);
  });

  await ok('S3 形态：findMrStore 薄包装同样可用（/api/files 走它）', async () => {
    const loc = createMrStoreLocator({ artifacts: makeStore(), gitlab: null });
    const s = await loc.findMrStore(MR_REPO, '', '');
    assert.ok(s && s.mr && String(s.mr.iid) === '1');
  });

  // ---------- ② 同步 listReviews（本地 JSON 形态）----------
  await ok('本地形态（同步 listReviews）：同一套断言通过', async () => {
    const loc = createMrStoreLocator({ artifacts: makeStore({ async: false }), gitlab: null });
    const hit = await loc.findMrEntry(MR_REPO, '', '');
    assert.strictEqual(hit && hit.key, KEY_REVERSED);
  });

  // ---------- ③ 三级查找 ----------
  await ok('反方向命中：import 用的是 base=target_branch 方向', async () => {
    const loc = createMrStoreLocator({
      artifacts: makeStore({ reviews: [{ key: KEY_FORWARD, store: MR_STORE }] }),
      gitlab: null
    });
    // 传入「老方向」的 base/target：正方向(forward)先命中
    const hit = await loc.findMrEntry(MR_REPO, 'main', 'feature/drop-logger');
    assert.strictEqual(hit && hit.key, KEY_FORWARD);
  });

  await ok('不存在的 MR → null（不抛）', async () => {
    const loc = createMrStoreLocator({ artifacts: makeStore(), gitlab: null });
    assert.strictEqual(await loc.findMrEntry('gitlab-mr:9!9', '', ''), null);
  });

  await ok('非 MR 标识（真实路径）→ null，不做任何 git 相关动作', async () => {
    const loc = createMrStoreLocator({ artifacts: makeStore(), gitlab: null });
    assert.strictEqual(await loc.findMrEntry('/tmp/some/repo', 'main', 'feat'), null);
  });

  // ---------- ④ 归档版本不算当前产物 ----------
  await ok('`.v<ts>` 归档不会被当成当前产物', async () => {
    const archived = Object.assign({}, MR_STORE, { updatedAt: '2027-01-01T00:00:00.000Z' });
    const loc = createMrStoreLocator({
      artifacts: makeStore({
        reviews: [
          { key: KEY_REVERSED + '.v20260101T000000', store: archived },
          { key: KEY_REVERSED, store: MR_STORE }
        ]
      }),
      gitlab: null
    });
    // 把 loadReview 打空，强制走「按 repo 反查 + 消歧」
    const loc2 = createMrStoreLocator({
      artifacts: makeStore({
        load: async () => null,
        reviews: [
          { key: KEY_REVERSED + '.v20260101T000000', store: archived },
          { key: KEY_REVERSED, store: MR_STORE }
        ]
      }),
      gitlab: null
    });
    assert.strictEqual((await loc.findMrEntry(MR_REPO, '', '')) && (await loc.findMrEntry(MR_REPO, '', '')).key, KEY_REVERSED);
    assert.strictEqual((await loc2.findMrEntry(MR_REPO, '', '')) && (await loc2.findMrEntry(MR_REPO, '', '')).key, KEY_REVERSED);
  });

  // ---------- ⑤ 消歧 ----------
  await ok('多份产物 + 有分支提示 → 命中分支对吻合的那份', async () => {
    const other = Object.assign({}, MR_STORE, {
      mr: { projectId: '1', iid: 1, targetBranch: 'main', sourceBranch: 'feature/other' },
      updatedAt: '2027-01-01T00:00:00.000Z'
    });
    const otherKey = storeKey(MR_REPO, 'feature/other', 'main');
    const loc = createMrStoreLocator({
      artifacts: makeStore({
        load: async () => null,
        reviews: [{ key: otherKey, store: other }, { key: KEY_REVERSED, store: MR_STORE }]
      }),
      gitlab: null
    });
    const hit = await loc.findMrEntry(MR_REPO, 'main', 'feature/drop-logger');
    assert.strictEqual(hit && hit.key, KEY_REVERSED, '应命中 drop-logger 那份，而不是更新的 other 那份');
  });

  console.log(`\n结果：${pass} 通过，${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常：', e); process.exit(1); });
