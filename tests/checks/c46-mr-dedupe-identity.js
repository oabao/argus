// tests/checks/c46-mr-dedupe-identity.js —— 同一 MR 不许重复起同类任务（Q-04 / Q-05）
//
// 用户报障（2026-12-05）：
//   ① 在同一个 MR 上点了两次触发，出现两个「AI 说明中…」同时跑。
//      用户明确要求：「同一个仓库的相同两个分支的对比只能有一个任务」。
//   ② 用深链打开平台页面时看不到正在跑的任务进度（但「生成 AI 说明」还能点）。
//
// 根因（实测代码，不是推测）：
//   去重靠 `activeJobOf(key, type)` → `queue.listByKey(key)`，而 listByKey 按
//   `payload.key === key` 过滤。**MR 场景的 key 会漂移**：
//   `mrExpectKey()` 有三条路径 —— 前端传的 key / 找已有产物 / 兜底 storeKey(repoId, base, target)，
//   而 base/target 来自 clone 后的实际分支。两次请求几乎同时到达时都可能在产物落盘前走兜底，
//   各自算出不同的 key → listByKey 互相看不见 → 去重失效 → 两个同类任务并行。
//   同一个分裂也让 ② 成立：深链里是产物 key，任务是另一个 key，/api/jobs?key= 查不到任务。
//
// 用户确认的口径：
//   · 同一 MR：说明 1 个 + 检查 1 个，可并行（按类型隔离，v2.20 结论不变）
//   · 同类型重复触发：取消旧的、跑新的
'use strict';
const fs = require('fs');
const path = require('path');
const H = require('../lib/harness');
const { ROOT } = H;
const R = H.createRunner('MR 去重按身份（Q-04 同类不并行 / Q-05 深链能恢复进度）');

function memMeta() {
  const box = new Map();
  return {
    put(col, obj) { box.set(col + '.' + obj.id, JSON.stringify(obj)); return obj; },
    get(col, id) { const v = box.get(col + '.' + id); return v ? JSON.parse(v) : null; },
    delete(col, id) { box.delete(col + '.' + id); },
    list(col) { return [...box].filter(([k]) => k.startsWith(col + '.')).map(([, v]) => JSON.parse(v)); }
  };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  R.begin();
  try {
    const { InProcessQueue } = require(path.join(ROOT, 'app/src/queue/inqueue.js'));

    // ---------- Q-04a：listActiveOfMr 按 MR 身份列出在跑的任务（与 key 无关）----------
    {
      const q = new InProcessQueue(memMeta(), { concurrency: 3 });
      q.on('generate', async () => { await new Promise(() => {}); });
      q.on('findings', async () => { await new Promise(() => {}); });
      const mr = { projectId: 18742, iid: 203 };
      // 两个 key 不同、但 MR 身份相同的 generate 任务（模拟 key 漂移）
      q.enqueue('generate', { key: 'aaaaaaaaaaaaaaaa', mr }, '说明 A');
      q.enqueue('generate', { key: 'bbbbbbbbbbbbbbbb', mr }, '说明 B');
      q.enqueue('findings', { key: 'cccccccccccccccc', mr }, '检查 C');
      await sleep(120);

      const ids = await q.listActiveOfMr('gitlab-mr:18742!203');
      await R.checkAsync('Q-04a 按 MR 身份能查出全部在跑任务（不同 key 也能一起查到）',
        ids.length === 3, '查到的任务数=' + ids.length);

      const other = await q.listActiveOfMr('gitlab-mr:18742!999');
      await R.checkAsync('Q-04b 别的 MR 查不到这批任务（不会跨 MR 误判冲突）',
        other.length === 0, '查到=' + other.length);

      // 已点停止的任务不算在跑
      const first = ids[0];
      q.cancel(first);
      await sleep(60);
      const after = await q.listActiveOfMr('gitlab-mr:18742!203');
      await R.checkAsync('Q-04c 已点「停止」的任务不再算在跑（不挡新任务）',
        after.length === 2 && !after.includes(first), JSON.stringify(after));
    }

    // ---------- Q-04d：同类型只留一个（取消旧的跑新的）----------
    {
      const q = new InProcessQueue(memMeta(), { concurrency: 3 });
      q.cancelGraceMs = 150;
      let started = 0;
      q.on('generate', async () => { started++; await new Promise(() => {}); });
      const mr = { projectId: 1, iid: 1 };
      const a = q.enqueue('generate', { key: 'aaaaaaaaaaaaaaaa', mr }, '说明 A');
      await sleep(100);
      // 模拟第二次触发：先取消旧的
      await q.cancel(a.id);
      await sleep(250);                       // 等看门狗强制终结
      q.enqueue('generate', { key: 'bbbbbbbbbbbbbbbb', mr }, '说明 B');
      await sleep(120);
      const active = await q.listActiveOfMr('gitlab-mr:1!1');
      await R.checkAsync('Q-04d 同类重复触发后只有一个在跑（旧任务已被取消而不是并行）',
        active.length === 1, JSON.stringify(active));
    }

    // ---------- Q-05：/api/jobs 在 key 对不上时按 MR 身份兜底 ----------
    {
      const src = fs.readFileSync(path.join(ROOT, 'app/src/http/api.js'), 'utf8');
      await R.checkAsync('Q-05 /api/jobs 在按 key 查不到时，会按 MR 身份再查一次（深链能恢复进度）',
        /listActiveOfMr/.test(src) && /keyMissed/.test(src), '找不到 listActiveOfMr / keyMissed');
      await R.checkAsync('Q-05 兜底命中时回传实际 key（前端能把进度框挂到正确任务上）',
        /actualKey/.test(src), '找不到 actualKey');
    }

    // ---------- 静态守卫：去重调用点必须传 MR 身份 ----------
    {
      const trg = fs.readFileSync(path.join(ROOT, 'app/src/trigger/trigger.js'), 'utf8');
      const calls = [...trg.matchAll(/activeJobOf\(([^)]*)\)/g)].map(m => m[1]);
      const gen = calls.find(c => /'generate'/.test(c)) || '';
      const fnd = calls.find(c => /'findings'/.test(c)) || '';
      await R.checkAsync('Q-04e 说明侧去重传了 MR 身份（不能只按会漂移的 key）',
        /mrIdentity/.test(gen), 'generate 侧调用：' + gen);
      await R.checkAsync('Q-04f 检查侧去重也传了 MR 身份',
        /mrIdentityF/.test(fnd), 'findings 侧调用：' + fnd);
      const handoff = trg.match(/async function prepareReviewRun\([^)]*\) \{([\s\S]*?)\n  \}/)?.[1] || '';
      await R.checkAsync('Q-04g 说明与检查的 MR 全量重复触发都等待旧任务退出，补缺失先由用户决定',
        /prepareReviewRun\(body, busyG, mr,/.test(trg) && /prepareReviewRun\(body, busyF, mr,/.test(trg) &&
        /const replace = busy && \(body\.replaceActive \|\| \(mr && !body\.missingOnly\)\)/.test(handoff) &&
        /if \(busy && !replace\) return .*activeJob: busy/.test(handoff) &&
        /if \(replace && !await cancelAndWait\(busy\.id,/.test(handoff),
        'MR 全量重复触发必须进入取消并等待分支，说明和检查均须经过该判断');
    }
  } catch (e) {
    await R.checkAsync('用例未抛异常', false, (e && e.message) || String(e));
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
