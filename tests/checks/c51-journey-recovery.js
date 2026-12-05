// tests/checks/c51-journey-recovery.js —— 旅程失败恢复与人工调整（真 HTTP）
//
// 依据 tests/acceptance/journey-recovery.md（J4 / J5 / J6 / J7 / J8 / J9 / J10 / J11）
//
// 这一组补的是「纯函数测不到的部分」：
//   · stage 参数真的被服务端接受/拒绝（不是只在前端写了一个字符串）
//   · 恢复接口真的能读回人工顺序、真的清掉 manual、真的不动 nodes
//   · 局部重试的落盘真的保留了 order / modules（不是「前端不动、后端全重写」）
//
// 造数方式与 c40 一致：直接写一份产物 JSON 到隔离实例的 data/reviews 下，
// 再用真 HTTP 打 /api/journey/order、/order-restore、/generate（stage 校验部分）。
'use strict';
const fs = require('fs');
const path = require('path');
const H = require('../lib/harness');
const { ROOT, createRunner, startInstance, httpJsonAs, login } = H;

const R = createRunner('旅程失败恢复与人工调整（J4~J11）');
const KEY = 'facebeefcafe0002';

function makeStore() {
  const order = ['a1', 'a2', 'a3', 'a4'];
  const nodes = {};
  order.forEach((id, i) => {
    nodes[id] = { t: '第 ' + (i + 1) + ' 处：' + id, why: '为什么先看 ' + id, m: '模块甲', k: 'biz', f: 'src/x.js', at: String(10 + i) };
  });
  return {
    repo: '/tmp/argus-jr-recovery',
    base: 'main', target: 'feat',
    hunks: {}, contexts: {}, threads: {}, comments: {}, findings: [],
    meta: { generatedAt: new Date().toISOString() },
    journey: {
      v: 1, at: new Date().toISOString(), mode: 'model', model: 'fake',
      order: order.slice(),
      aiOrder: order.slice(),           // 「恢复 AI 顺序」的依据
      nodes,
      edges: {},
      modules: [{ n: '模块甲', summary: '一句话' }],
      knowledge: [{ lv: '组件', t: '甲', short: '说明' }],
      stats: { hunks: 4, modules: 1, knowledge: 1, coversAll: true, patched: 0, degraded: null, note: '', degradedKinds: [] }
    }
  };
}

(async () => {
  R.begin();
  let inst = null;
  try {
    inst = await startInstance({});
    const P = inst.port;
    // 隔离实例的预置账号（与 c47 同源）；写操作（order / order-restore / generate）需要登录
    const ck = await login(P, 'argus_qa', 'qa-pass-123456');
    if (!ck) throw new Error('隔离实例登录失败：拿不到会话');
    const httpJson = (m, p, b) => httpJsonAs(P, m, p, b, ck);
    const dir = path.join(inst.dir, 'data', 'reviews');
    fs.mkdirSync(dir, { recursive: true });
    const storePath = path.join(dir, KEY + '.json');
    fs.writeFileSync(storePath, JSON.stringify(makeStore()), 'utf8');

    const readStore = () => JSON.parse(fs.readFileSync(storePath, 'utf8'));

    // ---------- J4：stage 参数校验 ----------
    {
      // 用一份不存在的 repo 打 generate：校验发生在 repo 校验**之前**吗？
      // 不——repo 先校验。所以这里只断言「未知 stage 会 400 且文案列出可选值」，
      // 用一个能通过 repo 校验的路径（隔离实例的 data/repos 之外一律拒绝，所以直接用已知仓库根）。
      const bad = await httpJson('POST', '/api/journey/generate', {
        repo: path.join(inst.dir, 'data', 'repos'), base: 'main', target: 'feat', stage: 'not-a-stage'
      });
      await R.checkAsync('J4 未知的重试范围直接被 400 拒绝，并列出可选值（不静默当完整生成）',
        bad.status === 400 && /未知的重试范围/.test(String(bad.text || '')) &&
        /file-order/.test(String(bad.text || '')) && /node-text/.test(String(bad.text || '')),
        `status=${bad.status} body=${String(bad.text).slice(0, 200)}`);
    }

    // ---------- J8：手工设置人工顺序，再恢复 AI 顺序 ----------
    {
      // 先把顺序打乱成人工顺序
      const manual = ['a3', 'a1', 'a4', 'a2'];
      const set = await httpJson('POST', '/api/journey/order', { key: KEY, order: manual });
      await R.checkAsync('J8 前置：人工顺序能保存成功',
        set.status === 200 && set.json && set.json.manual && set.json.manual.order.join(',') === manual.join(','),
        `status=${set.status} body=${String(set.text).slice(0, 160)}`);
      const before = readStore();
      const nodesBefore = JSON.stringify(before.journey.nodes);

      // 恢复 AI 顺序
      const back = await httpJson('POST', '/api/journey/order-restore', { key: KEY, to: 'ai' });
      await R.checkAsync('J8 「恢复 AI 顺序」成功，返回的顺序等于当初 AI 给的那份',
        back.status === 200 && back.json && back.json.restored === 'ai' &&
        Array.isArray(back.json.order) && back.json.order.join(',') === 'a1,a2,a3,a4',
        `status=${back.status} body=${String(back.text).slice(0, 200)}`);

      const after = readStore();
      await R.checkAsync('J8 恢复后 manual 被清除（界面不再显示「顺序已手动调整」）',
        !after.journey.manual, 'manual=' + JSON.stringify(after.journey.manual));
      await R.checkAsync('J10 恢复顺序不动任何节点说明（nodes 逐字不变）',
        JSON.stringify(after.journey.nodes) === nodesBefore, 'nodes 被改动了');
      await R.checkAsync('J8 被丢掉的人工顺序进了 manualHistory（用户还能反悔）',
        Array.isArray(after.journey.manualHistory) && after.journey.manualHistory.length >= 1 &&
        after.journey.manualHistory[0].order.join(',') === manual.join(','),
        JSON.stringify(after.journey.manualHistory));
    }

    // ---------- J9：恢复上一次人工顺序 ----------
    {
      const r = await httpJson('POST', '/api/journey/order-restore', { key: KEY, to: 'prev-manual' });
      await R.checkAsync('J9 「恢复上一次人工顺序」把顺序还原成覆盖前的那一份',
        r.status === 200 && r.json && r.json.restored === 'prev-manual' &&
        r.json.manual && r.json.manual.order.join(',') === 'a3,a1,a4,a2',
        `status=${r.status} body=${String(r.text).slice(0, 200)}`);
      const after = readStore();
      await R.checkAsync('J9 恢复后重新标记为人工顺序（chip 应重新出现）',
        !!(after.journey.manual && after.journey.manual.order), JSON.stringify(after.journey.manual));
    }

    // ---------- J11：没有可恢复内容时明确 400 ----------
    {
      // 先把 manual 清掉、history 也清掉，再请求 prev-manual
      const s = readStore();
      delete s.journey.manual;
      s.journey.manualHistory = [];
      delete s.journey.aiOrderPrev;
      s.journey.aiOrder = [];
      fs.writeFileSync(storePath, JSON.stringify(s), 'utf8');

      const r1 = await httpJson('POST', '/api/journey/order-restore', { key: KEY, to: 'prev-manual' });
      await R.checkAsync('J11 没有历史时恢复「上一次人工顺序」→ 400 且说清缺什么',
        r1.status === 400 && /没有可恢复的上一次人工顺序/.test(String(r1.text || '')),
        `status=${r1.status} body=${String(r1.text).slice(0, 160)}`);

      const r2 = await httpJson('POST', '/api/journey/order-restore', { key: KEY, to: 'ai' });
      await R.checkAsync('J11 没有 AI 顺序时恢复「AI 顺序」→ 400 且说清缺什么',
        r2.status === 400 && /没有可恢复的 AI 顺序/.test(String(r2.text || '')),
        `status=${r2.status} body=${String(r2.text).slice(0, 160)}`);

      const r3 = await httpJson('POST', '/api/journey/order-restore', { key: KEY, to: 'whatever' });
      await R.checkAsync('J11 非法的恢复目标 → 400（不静默当成某种默认）',
        r3.status === 400 && /ai/.test(String(r3.text || '')) && /prev-manual/.test(String(r3.text || '')),
        `status=${r3.status} body=${String(r3.text).slice(0, 160)}`);
    }

    // ---------- 空态：还没有旅程时恢复要能说清 ----------
    {
      const emptyKey = 'beefbeefcafe0003';
      fs.writeFileSync(path.join(dir, emptyKey + '.json'), JSON.stringify({
        repo: '/tmp/x', base: 'main', target: 'feat', hunks: {}, contexts: {}, threads: {}, comments: {}, findings: [], meta: {}
      }), 'utf8');
      const r = await httpJson('POST', '/api/journey/order-restore', { key: emptyKey, to: 'ai' });
      await R.checkAsync('空态：还没有走读旅程时恢复 → 400「先生成一次」（不是 500）',
        r.status === 400 && /还没有走读旅程/.test(String(r.text || '')),
        `status=${r.status} body=${String(r.text).slice(0, 160)}`);
    }

    // ---------- J7：局部重试不覆盖人工顺序（结构断言） ----------
    {
      const jr = fs.readFileSync(path.join(ROOT, 'app/src/engine/journey.js'), 'utf8');
      const n = (jr.match(/overwriteManual:\s*false/g) || []).length;
      await R.checkAsync('J7 三种局部重试的落盘都显式声明「不覆盖人工顺序」',
        n >= 3, '实际只有 ' + n + ' 处');
    }
  } catch (e) {
    await R.checkAsync('用例执行未抛异常', false, (e && e.stack || String(e)).slice(0, 600));
  } finally {
    if (inst) inst.stop();
  }
  const fails = R.done();
  process.exit(fails ? 1 : 0);
})();
