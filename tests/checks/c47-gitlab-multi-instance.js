// tests/checks/c47-gitlab-multi-instance.js —— 多 GitLab 实例：端到端形态矩阵（T10）
//
// 这条用例守的是 PRD 里最贵的几条（P0-4 / P0-6 / P0-9 / P0-11 / P0-12 / P1-4）：
//   ① 两个实例上**同一个 projectId=7&iid=3**：产物 key 不同、评论记录不同、互不覆盖（P0-9）
//   ② 老地址（不带 gl）：1 个实例时照常可用（升级零改动）；加到 2 个后 → 400 + 列出实例名（P0-12）
//   ③ A 的 secret 打 B 的地址 → 401 且文案带 B 的实例名（P0-4，用户才发现地址贴错）
//   ④ 关掉自动评审的实例 → 200 + ignored（P1-4，GitLab 页面不能变红）
//   ⑤ 管理面：新增 / 令牌留空不改 / 显示 secret（唯一明文的出口）/ 个人组合被拒（P0-11 / P0-6）
//   ⑥ 旧产物回落：恰好一个启用实例且 id 相同 → 仍能打开老产物，并幂等补写 instanceId
//
// 造数方式：真 HTTP 隔离实例 + 两个假 GitLab（不同端口 = 不同 baseUrl/令牌）。
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const H = require('../lib/harness');
const { createRunner, startInstance, httpJsonAs, login } = H;

const R = createRunner('多 GitLab 实例：不串台 / 老地址 / 验签 / 管理面（P0-4/6/9/11/12、P1-4）');

// ---------- 假 GitLab（每个实例一个：地址与令牌都不同） ----------
function startFakeGitlab(tag, noteBase, opts) {
  const o = opts || {};
  const mr = {
    id: 9001, iid: 3, project_id: 7, title: '多实例 demo', state: 'opened',
    author: { username: 'demo' }, source_branch: 'feature', target_branch: 'main',
    sha: 'sha-' + tag, web_url: 'http://fake-' + tag + '/demo/x/-/merge_requests/3',
    references: { full: 'demo/x!3' }, description: '',
    changes: [{
      old_path: 'src/app.js', new_path: 'src/app.js', new_file: false, deleted_file: false,
      diff: '@@ -1,3 +1,4 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;\n const d = 5;\n'
    }]
  };
  let seq = Number(noteBase) || 1000;   // 两个假 GitLab 的 noteId 起点不同（它们是两个独立系统）
  return new Promise(resolve => {
    const notes = [];
    const srv = http.createServer((req, res) => {
      const u = req.url || '';
      res.setHeader('Content-Type', 'application/json');
      if (/\/api\/v4\/user$/.test(u)) {
        if (o.authFail) { res.statusCode = 401; return res.end('{"message":"401 Unauthorized"}'); }
        return res.end(JSON.stringify({ username: 'bot-' + tag, name: 'Bot ' + tag }));
      }
      if (/\/api\/v4\/version$/.test(u)) return res.end(JSON.stringify({ version: '16.0.0' }));
      if (/\/merge_requests\/\d+\/changes$/.test(u)) return res.end(JSON.stringify(mr));
      if (/\/notes$/.test(u)) {
        // 收下请求体，把正文一起记下来（T16 要断言评论里写明了「未按预期评审」的原因）
        let raw = '';
        req.on('data', d => { raw += d; });
        req.on('end', () => {
          seq++;
          let body = '';
          try { body = String((JSON.parse(raw) || {}).body || ''); } catch (e) { body = ''; }
          notes.push({ id: seq, body });
          res.end(JSON.stringify({ id: seq }));
        });
        return;
      }
      if (/\/merge_requests\/\d+$/.test(u)) {
        if (req.method === 'PUT') return res.end(JSON.stringify(Object.assign({}, mr, { description: 'x' })));
        return res.end(JSON.stringify(mr));
      }
      if (/\/api\/v4\/projects\/\d+$/.test(u)) {
        return res.end(JSON.stringify({
          id: 7, path_with_namespace: 'demo/x', default_branch: 'main',
          http_url_to_repo: 'http://fake-' + tag + '/demo/x.git', ssh_url_to_repo: 'git@fake:demo/x.git'
        }));
      }
      res.statusCode = 404;
      res.end('{}');
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, notes, tag }));
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// 产物 key 口径（与 artifactStore.storeKey 同算法）
const storeKey = (repo, base, target) =>
  crypto.createHash('sha256').update(`${repo}|${base}|${target}`, 'utf8').digest('hex').slice(0, 16);

function readReviews(dataDir) {
  const dir = path.join(dataDir, 'reviews');
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json') || /\.v\d+\.json$/.test(f)) continue;
    try { out.push({ key: f.slice(0, -5), store: JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) }); }
    catch (e) { /* 坏文件跳过 */ }
  }
  return out;
}
function readMeta(dataDir, col) {
  const dir = path.join(dataDir, 'meta');
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const f of fs.readdirSync(dir)) {
    if (!f.startsWith(col + '.') || !f.endsWith('.json')) continue;
    try { out.push(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))); }
    catch (e) { /* 坏文件跳过 */ }
  }
  return out;
}

const MR_EVENT = (commit) => ({
  object_kind: 'merge_request',
  project: { id: 7, path_with_namespace: 'demo/x' },
  object_attributes: {
    iid: 3, action: 'open', title: '多实例 demo',
    last_commit: { id: commit || 'sha-A' }, source_branch: 'feature', target_branch: 'main'
  }
});

(async () => {
  R.begin();
  let inst = null;
  const fakeA = await startFakeGitlab('a', 1000);
  const fakeB = await startFakeGitlab('b', 5000);
  try {
    // 关键：**config.yaml 里没有 gitlab 段** → 0 实例启动（同时验证 NO_INSTANCE 与「不播种」）
    inst = await startInstance({});
    const P = inst.port;
    const dataDir = path.join(inst.dir, 'data');
    const ck = await login(P, 'argus_qa', 'qa-pass-123456');
    const api = (m, p, b) => httpJsonAs(P, m, p, b, ck);

    // ================= 0. 一个实例都没有 =================
    {
      const list = await api('GET', '/api/gitlab/instances');
      await R.checkAsync('A1 空态：列表返回 0 个实例且 legacyAddressAllowed=false',
        list.status === 200 && (list.json || {}).ok === true &&
        (list.json || {}).instanceCount === 0 && (list.json || {}).legacyAddressAllowed === false,
        JSON.stringify(list.json || {}).slice(0, 200));

      const wh = await httpJsonAs(P, 'POST', '/api/webhook/gitlab', MR_EVENT('noinst'));
      await R.checkAsync('P0-12 没有实例时 webhook 回 401 NO_INSTANCE（不是 500、不是静默 200）',
        wh.status === 401 && (wh.json || {}).code === 'NO_INSTANCE',
        `status=${wh.status} body=${JSON.stringify(wh.json || {}).slice(0, 160)}`);
    }

    // ================= 1. 新增实例 A / B =================
    let A = null, B = null, secretA = '', secretB = '';
    {
      const r = await api('POST', '/api/gitlab/instances/save', {
        name: '公司 GitLab', baseUrl: 'http://127.0.0.1:' + fakeA.port, token: 'tk-a-0001'
      });
      A = (r.json || {}).instance || {};
      await R.checkAsync('A2 新增实例：返回 DTO 且**不含明文令牌**（P0-11）',
        r.status === 200 && /^gli_[0-9a-f]{8}$/.test(A.id || '') &&
        !JSON.stringify(r.json || {}).includes('tk-a-0001') && A.tokenConfigured === true &&
        !('token' in A) && !('webhookSecret' in A),
        JSON.stringify(r.json || {}).slice(0, 300));
      await R.checkAsync('A2b 新增实例：自动生成 secretConfigured=true，且 webhookUrl 带 gl',
        A.secretConfigured === true && String(A.webhookUrl || '').includes('gl=' + A.id),
        String(A.webhookUrl || ''));

      const r2 = await api('POST', '/api/gitlab/instances/save', {
        name: '客户现场', baseUrl: 'http://127.0.0.1:' + fakeB.port, token: 'tk-b-0002'
      });
      B = (r2.json || {}).instance || {};
      await R.checkAsync('A2c 新增第二个实例（Q1：允许同平台接多套 GitLab）',
        r2.status === 200 && /^gli_[0-9a-f]{8}$/.test(B.id || '') && A.id !== B.id,
        JSON.stringify(r2.json || {}).slice(0, 200));

      // A6：显示 secret（唯一允许返回明文的地方）
      const ra = await api('POST', '/api/gitlab/instances/reveal-secret', { id: A.id });
      secretA = String((ra.json || {}).secret || '');
      const rb = await api('POST', '/api/gitlab/instances/reveal-secret', { id: B.id });
      secretB = String((rb.json || {}).secret || '');
      await R.checkAsync('A6 显示 secret：返回明文 + 30 秒后前端复原 + 落审计',
        ra.status === 200 && secretA.length === 48 && (ra.json || {}).expiresIn === 30,
        `status=${ra.status} len=${secretA.length}`);
      const ra2 = await api('POST', '/api/gitlab/instances/reveal-secret', { id: A.id });
      await R.checkAsync('A6b 10 秒内重复点「显示」→ 429（按钮点两下不该刷出两条审计）',
        ra2.status === 429 && (ra2.json || {}).code === 'INSTANCE_REVEAL_TOO_FREQUENT',
        `status=${ra2.status} body=${JSON.stringify(ra2.json || {}).slice(0, 160)}`);
      const audit = await api('GET', '/api/gitlab/instances/audit?id=' + A.id);
      await R.checkAsync('A8 审计记录可读（owner）：只记谁/何时/哪个实例，不记值',
        audit.status === 200 && ((audit.json || {}).records || []).length >= 1 &&
        !JSON.stringify(audit.json || {}).includes(secretA),
        JSON.stringify(audit.json || {}).slice(0, 200));

      // A7：地址接口
      const url = await api('GET', '/api/gitlab/instances/webhook-url?id=' + A.id);
      await R.checkAsync('A7 Webhook 地址接口：url 带该实例的 gl',
        url.status === 200 && String((url.json || {}).url || '').includes('gl=' + A.id),
        JSON.stringify(url.json || {}).slice(0, 200));
    }

    // ================= 1b. A4 测试连接：三选一结论 + 认到的身份/版本（P0-7） =================
    {
      const t = await api('POST', '/api/gitlab/instances/test', { id: A.id });
      const j = t.json || {};
      await R.checkAsync('P0-7 测试连接成功：回「认到的身份 + 版本」（能确认这把令牌是谁的）',
        t.status === 200 && j.ok === true && (j.identity || {}).username === 'bot-a' &&
        (j.identity || {}).version === '16.0.0',
        `status=${t.status} body=${JSON.stringify(j).slice(0, 240)}`);
      await R.checkAsync('P0-7 身份/版本同时写进 instance.status（面板重新打开也看得到上次结论）',
        (((j.instance || {}).status || {}).identity || {}).username === 'bot-a' &&
        ((j.instance || {}).status || {}).state === 'ok',
        JSON.stringify((j.instance || {}).status || {}).slice(0, 200));

      // 令牌无效：指向「该改令牌」而不是一句 HTTP 500
      const fakeBad = await startFakeGitlab('bad', 1000, { authFail: true });
      const badInst = (await api('POST', '/api/gitlab/instances/save', {
        name: '令牌坏的实例', baseUrl: 'http://127.0.0.1:' + fakeBad.port, token: 'tk-bad'
      })).json.instance;
      const tb = await api('POST', '/api/gitlab/instances/test', { id: badInst.id });
      await R.checkAsync('P0-7 令牌无效：502 INSTANCE_TOKEN_INVALID + 文案指向「检查访问令牌」',
        tb.status === 502 && (tb.json || {}).state === 'token_invalid' &&
        (tb.json || {}).code === 'INSTANCE_TOKEN_INVALID' &&
        /访问令牌/.test((tb.json || {}).error || ''),
        `status=${tb.status} body=${JSON.stringify(tb.json || {}).slice(0, 240)}`);

      // 地址不通：指向「检查地址与网络」
      const deadInst = (await api('POST', '/api/gitlab/instances/save', {
        name: '地址不通的实例', baseUrl: 'http://127.0.0.1:1', token: 'tk-dead'
      })).json.instance;
      const td = await api('POST', '/api/gitlab/instances/test', { id: deadInst.id });
      await R.checkAsync('P0-7 地址不通：502 INSTANCE_UNREACHABLE + 文案指向「检查地址与网络」',
        td.status === 502 && (td.json || {}).state === 'unreachable' &&
        (td.json || {}).code === 'INSTANCE_UNREACHABLE' &&
        /地址/.test((td.json || {}).error || ''),
        `status=${td.status} body=${JSON.stringify(td.json || {}).slice(0, 240)}`);

      // 收尾：删掉这两个临时实例（后面的「只有一个启用实例」判定要用干净状态）
      await api('POST', '/api/gitlab/instances/delete', { id: badInst.id });
      await api('POST', '/api/gitlab/instances/delete', { id: deadInst.id });
      try { fakeBad.srv.close(); } catch (e) { /* ignore */ }
    }

    // ================= 2. 令牌留空 = 不修改（PRD 6.1 / §9 反向验证） =================
    {
      const before = (await api('GET', '/api/gitlab/instances')).json.instances.find(x => x.id === A.id);
      await api('POST', '/api/gitlab/instances/save', { id: A.id, name: '公司 GitLab（改名）', token: '' });
      const after = (await api('GET', '/api/gitlab/instances')).json.instances.find(x => x.id === A.id);
      await R.checkAsync('P0-11 令牌留空保存：tokenUpdatedAt 不变（说明没被清空也没被改）',
        before.tokenUpdatedAt === after.tokenUpdatedAt && after.tokenConfigured === true &&
        after.name === '公司 GitLab（改名）',
        `before=${before.tokenUpdatedAt} after=${after.tokenUpdatedAt}`);
    }

    // ================= 3. 两实例 + 老地址 → 400（P0-12） =================
    {
      const wh = await httpJsonAs(P, 'POST', '/api/webhook/gitlab', MR_EVENT('legacy-2'));
      const body = wh.json || {};
      await R.checkAsync('P0-12 多实例下老地址（不带 gl）→ 400 INSTANCE_REQUIRED 且列出两个实例名',
        wh.status === 400 && body.code === 'INSTANCE_REQUIRED' &&
        /公司 GitLab/.test(body.error || '') && /客户现场/.test(body.error || ''),
        `status=${wh.status} body=${JSON.stringify(body).slice(0, 240)}`);
    }

    // ================= 4. gl 路由：同 projectId=7&iid=3 两实例不串台（P0-9） =================
    {
      const ra = await httpJsonAs(P, 'POST', `/api/webhook/gitlab?gl=${A.id}&token=${secretA}`, MR_EVENT('sha-A'));
      await R.checkAsync('A 实例的事件按 gl 路由成功（200 且回 instanceId）',
        ra.status === 200 && (ra.json || {}).instanceId === A.id,
        `status=${ra.status} body=${JSON.stringify(ra.json || {}).slice(0, 240)}`);
      const rb = await httpJsonAs(P, 'POST', `/api/webhook/gitlab?gl=${B.id}&token=${secretB}`, MR_EVENT('sha-B'));
      await R.checkAsync('B 实例的事件按 gl 路由成功（同一 projectId=7&iid=3，但 hash 不同）',
        rb.status === 200 && (rb.json || {}).instanceId === B.id &&
        (ra.json || {}).key !== (rb.json || {}).key,
        `keyA=${(ra.json || {}).key} keyB=${(rb.json || {}).key}`);

      const reviews = readReviews(dataDir);
      const repoA = `gitlab-mr:${A.id}:7!3`;
      const repoB = `gitlab-mr:${B.id}:7!3`;
      const sA = reviews.find(r => r.store.repo === repoA);
      const sB = reviews.find(r => r.store.repo === repoB);
      await R.checkAsync('P0-9 两份产物：repo 各带自己的实例段、key 不同、store.mr.instanceId 各自正确',
        !!sA && !!sB && sA.key !== sB.key &&
        sA.store.mr.instanceId === A.id && sB.store.mr.instanceId === B.id,
        `A=${sA && sA.key}(${sA && sA.store.mr.instanceId}) B=${sB && sB.key}(${sB && sB.store.mr.instanceId})`);
      await R.checkAsync('P0-9 产物 key == storeKey(带实例段的身份串, 分支对)',
        !!sA && sA.key === storeKey(repoA, 'main', 'feature') &&
        !!sB && sB.key === storeKey(repoB, 'main', 'feature'),
        'key 口径不一致');

      const notes = readMeta(dataDir, 'mrNote');
      const nA = notes.find(n => n.id === `${A.id}:7!3`);
      const nB = notes.find(n => n.id === `${B.id}:7!3`);
      await R.checkAsync('P0-9 评论记录分实例：<A>:7!3 与 <B>:7!3 两条，noteId 各自独立（互不覆盖）',
        !!nA && !!nB && !!nA.noteId && !!nB.noteId && nA.noteId !== nB.noteId &&
        nA.instanceId === A.id && nB.instanceId === B.id,
        JSON.stringify(notes.map(n => ({ id: n.id, noteId: n.noteId }))));

      const seen = readMeta(dataDir, 'webhookSeen').map(x => x.id);
      await R.checkAsync('P0-9 幂等键分实例：两条 mr-<实例>-7-3-<sha>，互不吞掉',
        seen.includes(`mr-${A.id}-7-3-sha-A`) && seen.includes(`mr-${B.id}-7-3-sha-B`),
        JSON.stringify(seen).slice(0, 200));
    }

    // ================= 5. A 的 secret 打 B 的地址 → 401（P0-4） =================
    {
      const wh = await httpJsonAs(P, 'POST', `/api/webhook/gitlab?gl=${B.id}&token=${secretA}`, MR_EVENT('cross'));
      await R.checkAsync('P0-4 A 的 secret 打 B 的地址 → 401 WEBHOOK_BAD_SECRET，且文案带 B 的实例名',
        wh.status === 401 && (wh.json || {}).code === 'WEBHOOK_BAD_SECRET' &&
        /客户现场/.test((wh.json || {}).error || ''),
        `status=${wh.status} body=${JSON.stringify(wh.json || {}).slice(0, 200)}`);

      const bad = await httpJsonAs(P, 'POST', '/api/webhook/gitlab?gl=gli_deadbeef&token=x', MR_EVENT('dead'));
      await R.checkAsync('W1 地址被改坏（gl 指向不存在的实例）→ 404 INSTANCE_NOT_FOUND',
        bad.status === 404 && (bad.json || {}).code === 'INSTANCE_NOT_FOUND',
        `status=${bad.status} body=${JSON.stringify(bad.json || {}).slice(0, 200)}`);
    }

    // ================= 6. 关掉自动评审的实例 → 200 ignored（P1-4） =================
    {
      await api('POST', '/api/gitlab/instances/save', { id: B.id, enabled: false });
      const wh = await httpJsonAs(P, 'POST', `/api/webhook/gitlab?gl=${B.id}&token=${secretB}`, MR_EVENT('off-1'));
      await R.checkAsync('P1-4 enabled=false 的实例收到事件 → 200 + ignored + INSTANCE_AUTOREVIEW_OFF',
        wh.status === 200 && (wh.json || {}).ignored === true &&
        (wh.json || {}).code === 'INSTANCE_AUTOREVIEW_OFF',
        `status=${wh.status} body=${JSON.stringify(wh.json || {}).slice(0, 200)}`);
      // 还原（后面的「旧产物回落」需要 A 是唯一启用实例；B 保持关闭即可）
    }

    // ================= 7. 单实例老地址仍可用（升级零改动）+ secret 为空 =================
    {
      // 此刻只有 A 启用 → 老地址（不带 gl）必须照常可用
      const wh = await httpJsonAs(P, 'POST', `/api/webhook/gitlab?token=${secretA}`, MR_EVENT('legacy-1'));
      await R.checkAsync('P0-12 恰好一个启用实例时老地址（不带 gl）仍可用（升级零改动）',
        wh.status === 200 && (wh.json || {}).instanceId === A.id,
        `status=${wh.status} body=${JSON.stringify(wh.json || {}).slice(0, 240)}`);

      // 造一个 secret 为空的实例（面板「清空」这种脏状态只能直接改落盘文件复现）
      const C = (await api('POST', '/api/gitlab/instances/save', {
        name: '没 secret 的实例', baseUrl: 'http://127.0.0.1:' + fakeB.port, token: 'tk-c'
      })).json.instance;
      const f = path.join(dataDir, 'meta', `gitlabInstance.${C.id}.json`);
      const rec = JSON.parse(fs.readFileSync(f, 'utf8'));
      rec.webhookSecret = '';
      rec.enabled = false;   // 关闭：不影响「A 是唯一启用实例」的回落前提
      fs.writeFileSync(f, JSON.stringify(rec));
      const wh2 = await httpJsonAs(P, 'POST', `/api/webhook/gitlab?gl=${C.id}&token=whatever`, MR_EVENT('empty'));
      await R.checkAsync('W7 secret 为空的实例 → 被安静忽略（enabled=false 优先）', wh2.status === 200,
        `status=${wh2.status} body=${JSON.stringify(wh2.json || {}).slice(0, 160)}`);
      // 打开它再看 W7（secret 为空 → 401 INSTANCE_SECRET_EMPTY）
      rec.enabled = true;
      fs.writeFileSync(f, JSON.stringify(rec));
      const wh3 = await httpJsonAs(P, 'POST', `/api/webhook/gitlab?gl=${C.id}&token=whatever`, MR_EVENT('empty2'));
      await R.checkAsync('W7b secret 为空的实例（已启用）→ 401 INSTANCE_SECRET_EMPTY',
        wh3.status === 401 && (wh3.json || {}).code === 'INSTANCE_SECRET_EMPTY',
        `status=${wh3.status} body=${JSON.stringify(wh3.json || {}).slice(0, 200)}`);
      // 删掉 C，回到「只有 A 启用」
      await api('POST', '/api/gitlab/instances/delete', { id: C.id });
    }

    // ================= 8. 旧产物回落（P0-9 的另一半：升级不能「历史消失」） =================
    {
      const legacyRepo = 'gitlab-mr:7!9';           // 旧身份串（没有实例段）
      const lkey = storeKey(legacyRepo, 'main', 'feature');
      const legacyStore = {
        repo: legacyRepo, base: 'main', target: 'feature',
        mr: { projectId: '7', iid: 9, targetBranch: 'main', sourceBranch: 'feature', title: '老产物' },
        hunks: {}, md: '', meta: null,
        contexts: { h1: { file: 'old.js', header: '@@ -1 +1 @@', diffText: ' const x = 1;', truncated: 0, lines: 1 } },
        stats: { files: 1, hunks: 1, at: '2026-01-01T00:00:00.000Z' },
        updatedAt: '2026-01-01T00:00:00.000Z'
      };
      fs.mkdirSync(path.join(dataDir, 'reviews'), { recursive: true });
      fs.writeFileSync(path.join(dataDir, 'reviews', lkey + '.json'), JSON.stringify(legacyStore, null, 2));

      const res = await api('POST', '/api/files', {
        repo: `gitlab-mr:${A.id}:7!9`, base: 'main', target: 'feature', paths: ['old.js']
      });
      await R.checkAsync('旧产物回落：新身份串找不到时，恰好一个启用实例且 id 相同 → 打开旧产物',
        res.status === 200 && !!((res.json || {}).files || {})['old.js'],
        `status=${res.status} body=${JSON.stringify(res.json || {}).slice(0, 200)}`);

      const after = JSON.parse(fs.readFileSync(path.join(dataDir, 'reviews', lkey + '.json'), 'utf8'));
      await R.checkAsync('旧产物回落：幂等补写 store.mr.instanceId（不搬 key / 不改 repo / 不复制文件）',
        after.mr && after.mr.instanceId === A.id && after.repo === legacyRepo &&
        !fs.existsSync(path.join(dataDir, 'reviews', storeKey(`gitlab-mr:${A.id}:7!9`, 'main', 'feature') + '.json')),
        `instanceId=${after.mr && after.mr.instanceId} repo=${after.repo}`);
    }

    // ================= 9. 组合只能用团队组合（口径变更） =================
    {
      // 直接落盘两条组合（工具池为空时经接口新建会被「至少一个模型」挡住，这里只测实例侧的校验）
      const mk = (id, name, scope, owner) => {
        const rec = {
          id, name, scope, owner, models: ['m1'], agents: [], viaAgent: false, arbitrator: false,
          arbitratorTool: '', sessionReuse: false, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z'
        };
        fs.writeFileSync(path.join(dataDir, 'meta', `presets.${id}.json`), JSON.stringify(rec));
        return rec;
      };
      mk('ps_11112222', '我的私人组合', 'personal', 'argus_qa');
      mk('ps_33334444', '团队严格评审', 'team', '');

      const revBefore = ((await api('GET', '/api/gitlab/instances')).json.instances || []).find(x => x.id === A.id).rev;
      const bad = await api('POST', '/api/gitlab/instances/save', { id: A.id, autoReview: { preset: 'ps_11112222' } });
      await R.checkAsync('P0-6 personal 组合被后端拒绝（400 +「只能用团队组合」）',
        bad.status === 400 && (bad.json || {}).code === 'INSTANCE_PRESET_NOT_TEAM' &&
        /只能用团队组合：请到「评审组合」里把该组合改为团队可见，或另选一个团队组合/.test((bad.json || {}).error || ''),
        `status=${bad.status} body=${JSON.stringify(bad.json || {}).slice(0, 240)}`);
      const revAfter = ((await api('GET', '/api/gitlab/instances')).json.instances || []).find(x => x.id === A.id).rev;
      await R.checkAsync('T15 保存被拒时 rev 不变（校验在落盘之前，没有半成品写入）',
        revBefore === revAfter, `before=${revBefore} after=${revAfter}`);

      // T15：组合不存在 → 404 专用码（与 personal 的 400 分开，文案也不同）
      const gone = await api('POST', '/api/gitlab/instances/save', { id: A.id, autoReview: { preset: 'ps_deadbeef' } });
      await R.checkAsync('T15 组合不存在 → 404 INSTANCE_PRESET_NOT_FOUND（「可能已被删除，请重新选择」）',
        gone.status === 404 && (gone.json || {}).code === 'INSTANCE_PRESET_NOT_FOUND' &&
        /可能已被删除，请重新选择/.test((gone.json || {}).error || ''),
        `status=${gone.status} body=${JSON.stringify(gone.json || {}).slice(0, 240)}`);

      const ok = await api('POST', '/api/gitlab/instances/save', { id: A.id, autoReview: { preset: 'ps_33334444' } });
      // 注意：本用例的工具池是空的 → 组合里的模型必然「引用失效」→ state 会是 stale（不是 ok）。
      // 这里要断言的是「团队组合被接受」，不是「工具都还在」。
      const st = ((ok.json || {}).instance || {}).presetStatus || {};
      await R.checkAsync('团队组合可以保存（scope=team，presetInvalid 为空）',
        ok.status === 200 && st.scope === 'team' && ['ok', 'stale'].includes(st.state) &&
        ((ok.json || {}).instance || {}).presetInvalid === '',
        JSON.stringify(st).slice(0, 240));
    }

    // ================= 11. T16：历史遗留 personal 组合 → 不跑 + 写明原因（不回落 mode） =================
    {
      // 造「历史遗留」状态：直接把落盘记录改成 personal 组合 + 标记（相当于 upgrade 时 M2b 的结果）
      const f = path.join(dataDir, 'meta', `gitlabInstance.${A.id}.json`);
      const rec = JSON.parse(fs.readFileSync(f, 'utf8'));
      rec.autoReview.preset = 'ps_11112222';
      rec.presetInvalid = 'personal';
      fs.writeFileSync(f, JSON.stringify(rec));

      const dto = ((await api('GET', '/api/gitlab/instances')).json.instances || []).find(x => x.id === A.id) || {};
      await R.checkAsync('T16 历史遗留 personal 组合：DTO 明确标出 presetInvalid=personal',
        dto.presetInvalid === 'personal' && (dto.presetStatus || {}).state === 'personal',
        JSON.stringify({ pi: dto.presetInvalid, st: dto.presetStatus }));

      const notesBefore = fakeA.notes.length;
      const wh = await httpJsonAs(P, 'POST', `/api/webhook/gitlab?gl=${A.id}&token=${secretA}`, MR_EVENT('legacy-personal-1'));
      const j = wh.json || {};
      await R.checkAsync('T16 personal 组合 → 200 + ok:false + code INSTANCE_PRESET_NOT_TEAM（明确拒绝，不静默）',
        wh.status === 200 && j.ok === false && j.code === 'INSTANCE_PRESET_NOT_TEAM',
        `status=${wh.status} body=${JSON.stringify(j).slice(0, 240)}`);
      await R.checkAsync('T16 没有入队任何任务（不回落 mode 跑一遍）',
        !j.jobId && !(j.jobs || []).length, JSON.stringify(j).slice(0, 200));
      const newNotes = fakeA.notes.slice(notesBefore);
      await R.checkAsync('T16 MR 评论写明「实例配置的组合是个人组合，团队模式下不可用」',
        newNotes.some(n => /个人组合/.test(n.body) && /团队模式下不可用/.test(n.body)),
        JSON.stringify(newNotes.map(n => String(n.body).slice(0, 80))));

      // 复原：把组合改回团队组合（后面的「删除实例」断言依赖正常状态）
      rec.autoReview.preset = 'ps_33334444';
      rec.presetInvalid = '';
      fs.writeFileSync(f, JSON.stringify(rec));
    }

    // ================= 10. 已删除实例的产物：可看、不可回写（Q2 / F6） =================
    {
      const list = (await api('GET', '/api/gitlab/instances')).json.instances || [];
      const aRow = list.find(x => x.id === A.id);
      await api('POST', '/api/gitlab/instances/delete', { id: A.id });
      const openRes = await api('POST', '/api/gitlab/open', { key: storeKey(`gitlab-mr:${A.id}:7!3`, 'main', 'feature') });
      await R.checkAsync('Q2/F6 实例被删除后：产物仍可打开，且明确标注 instanceMissing',
        openRes.status === 200 && (openRes.json || {}).instanceMissing === true,
        `status=${openRes.status} body=${JSON.stringify(openRes.json || {}).slice(0, 200)}`);
      const push = await api('POST', '/api/gitlab/push', { key: storeKey(`gitlab-mr:${A.id}:7!3`, 'main', 'feature') });
      await R.checkAsync('Q2/F6 实例被删除后：回写评论 502 INSTANCE_DELETED（历史评审仍可查看）',
        push.status === 502 && (push.json || {}).code === 'INSTANCE_DELETED',
        `status=${push.status} body=${JSON.stringify(push.json || {}).slice(0, 200)}`);
      void aRow;
    }
  } catch (e) {
    await R.checkAsync('用例执行未抛异常', false, (e && e.stack || String(e)).slice(0, 600));
  } finally {
    if (inst) inst.stop();
    try { fakeA.srv.close(); } catch (e) { /* ignore */ }
    try { fakeB.srv.close(); } catch (e) { /* ignore */ }
  }
  await sleep(50);
  const fails = R.done();
  process.exit(fails ? 1 : 0);
})();
