// tests/checks/c35-mr-single-note.js —— GitLab 只留一条评论 + 平台操作自动同步（N1~N4 / S1~S4）
//
// 用户原话：「平台在 gitlab 上会生成多条记录，这个要合并下，只显示一条，
//   不然以后多次提交就不知道看哪个了，并且前边的也都失效了」
//            「如果用户登陆平台触发编辑或者重新扫描，是需要把结果自动同步回 gitlab 的」
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const H = require('../lib/harness');
const { ROOT, createRunner } = H;
const APP = path.join(ROOT, 'app');
const { createMrNoteStore } = require(path.join(APP, 'src/gitlab/mrnote'));

const R = createRunner('GitLab 单条评论 + 自动同步（N1~N4 / S1~S4）');

function memMeta() {
  const m = new Map();
  return {
    _m: m,
    async put(c, o) { m.set(c + ':' + o.id, JSON.parse(JSON.stringify(o))); return o; },
    async get(c, id) { return m.get(c + ':' + id) || null; },
    async delete(c, id) { m.delete(c + ':' + id); },
    async list(c) { return [...m.entries()].filter(([k]) => k.startsWith(c + ':')).map(([, v]) => v); }
  };
}
function fake(gitlabOpts) {
  const calls = [];
  const o = gitlabOpts || {};
  let seq = 100;
  return {
    calls,
    async getMR() { return { description: this.description || '' }; },
    async updateMRDescription(p, i, description) { this.description = description; return { description }; },
    async postMRNote(p, i, body) {
      calls.push({ api: 'post', p, i, body });
      if (o.postFail) throw new Error('GitLab 502');
      return { id: ++seq };
    },
    async editMRNote(p, i, id, body) {
      calls.push({ api: 'edit', p, i, id, body });
      if (o.editFail) throw new Error('GitLab 404 Not Found');
      return { id };
    }
  };
}

(async () => {
  R.begin();
  try {
    // ===== N1/N2：同一 MR 反复写，只 post 一次，之后都是 edit =====
    {
      const meta = memMeta();
      const gl = fake();
      const st = createMrNoteStore({ meta, gitlab: gl });
      const r1 = await st.upsert('7', '3', '【智鉴 Argus】第一次结论：2 条发现');
      const r2 = await st.upsert('7', '3', '【智鉴 Argus】第二次结论：3 条发现');
      const r3 = await st.upsert('7', '3', '【智鉴 Argus】第三次结论：1 条发现');
      const posts = gl.calls.filter(c => c.api === 'post');
      const edits = gl.calls.filter(c => c.api === 'edit');
      await R.checkAsync('N1 同一 MR 触发多次，讨论区只新建一条评论（其余都是更新它）',
        posts.length === 1 && edits.length === 2 && r1.noteId === r2.noteId && r2.noteId === r3.noteId,
        `post=${posts.length} edit=${edits.length} noteIds=${r1.noteId}/${r2.noteId}/${r3.noteId}`);
      const lastBody = edits[edits.length - 1].body;
      await R.checkAsync('N2 最新那条能看出「第几次 + 时间」（多条提交后知道该看哪个）',
        /第 3 次更新/.test(lastBody) && /\d{4}-\d{2}-\d{2}/.test(lastBody), lastBody.slice(-120));
    }

    // ===== N4：重启后仍复用（noteId 落盘，不靠内存） =====
    {
      const meta = memMeta();
      const gl1 = fake();
      const a = createMrNoteStore({ meta, gitlab: gl1 });
      await a.upsert('7', '3', '第一次');
      // 模拟进程重启：新建一个 store 实例（元数据仍是同一份磁盘）
      const gl2 = fake();
      const b = createMrNoteStore({ meta, gitlab: gl2 });
      await b.upsert('7', '3', '重启后的第二次');
      await R.checkAsync('N4 平台重启后仍更新那条老评论，不会又发一条新的',
        gl2.calls.filter(c => c.api === 'post').length === 0 && gl2.calls.some(c => c.api === 'edit'),
        JSON.stringify(gl2.calls.map(c => c.api)));
    }

    // ===== 评论被人删了（404）→ 优雅重建一条，不是永久失效 =====
    {
      const meta = memMeta();
      const gl = fake();
      const st = createMrNoteStore({ meta, gitlab: gl });
      await st.upsert('7', '3', '第一次');
      gl.calls.length = 0;
      // 第二次编辑抛 404
      const gl2 = fake({ editFail: true });
      const st2 = createMrNoteStore({ meta, gitlab: gl2 });
      const r = await st2.upsert('7', '3', '评论被删后重建');
      await R.checkAsync('N5 原评论被人在 GitLab 删掉 → 自动重建一条（不会永远写不进去）',
        r.ok && r.created === true && gl2.calls.some(c => c.api === 'post'), JSON.stringify(r));
    }

    // ===== S3：GitLab 挂了不能影响平台操作 =====
    {
      const meta = memMeta();
      const gl = fake({ postFail: true, editFail: true });
      const st = createMrNoteStore({ meta, gitlab: gl });
      const r = await st.upsert('7', '3', '内容');
      await R.checkAsync('S3 GitLab 不可写时不抛异常（平台操作照常成功，只记日志）',
        r.ok === false && typeof r.error === 'string', JSON.stringify(r));
    }

    // ===== 不同 MR 互不干扰 =====
    {
      const meta = memMeta();
      const gl = fake();
      const st = createMrNoteStore({ meta, gitlab: gl });
      await st.upsert('7', '3', 'MR 3');
      await st.upsert('7', '4', 'MR 4');
      await st.upsert('7', '3', 'MR 3 again');
      const posts = gl.calls.filter(c => c.api === 'post');
      await R.checkAsync('N6 每个 MR 各自一条（A 的评论不会被算到 B 上）',
        posts.length === 2 && posts[0].i === '3' && posts[1].i === '4',
        JSON.stringify(posts.map(p => p.i + ':' + p.body.slice(0, 10))));
    }

    // ===== 正文不留叠在一起的尾注 =====
    {
      const meta = memMeta();
      const gl = fake();
      const st = createMrNoteStore({ meta, gitlab: gl });
      await st.upsert('7', '9', '结论 A');
      await st.upsert('7', '9', '结论 B');
      await st.upsert('7', '9', '结论 C');
      const last = gl.calls.filter(c => c.api === 'edit').pop().body;
      const count = (last.match(/第 \d+ 次更新/g) || []).length;
      await R.checkAsync('N7 每次更新只留一行尾注（不叠加成三四行）', count === 1, 'count=' + count + ' ' + last.slice(-100));
    }

    // ===== S1：平台处置发现 → 自动同步到 GitLab（走真实 api 接口） =====
    {
      const { createApi } = require(path.join(APP, 'src/http/api'));
      const { createArtifactStore } = require(path.join(APP, 'src/storage/artifactStore'));
      const { createLlm } = require(path.join(APP, 'src/engine/llm'));
      const { parseUnifiedDiff, decorateHunks, fingerprintOf } = require(path.join(APP, 'src/core/diffparse'));
      const os = require('os');
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c35-s1-'));
      const artifacts = createArtifactStore(null, dataDir);
      const llm = createLlm(dataDir);
      const meta = memMeta();
      const gl = fake();
      const DIFF = 'diff --git a/drop.go b/drop.go\nnew file mode 100644\n--- /dev/null\n+++ b/drop.go\n@@ -0,0 +1,3 @@\n+package zap\n+\n+func Drop() {}\n';
      const files = decorateHunks(parseUnifiedDiff(DIFF));
      const hunkId = files[0].hunks[0].id;
      const ids = files.flatMap(f => f.hunks.map(h => h.id));
      const key = artifacts.storeKey('gitlab-mr:7!3', 'main', 'feature');
      artifacts.saveReview(key, {
        repo: 'gitlab-mr:7!3', base: 'main', target: 'feature',
        mr: { projectId: '7', iid: '3', title: 'Add drop' },
        contexts: { [hunkId]: { file: 'drop.go', header: files[0].hunks[0].header, diffText: '' } },
        hunks: { [hunkId]: { file: 'drop.go', body: '**改动逻辑**：x' } },
        findings: { [hunkId]: [{ id: 'f1', file: 'drop.go', hunkId, severity: 'major', title: '问题一', status: 'draft', category: 'bug', confidence: 0.8, detectedBy: 'm', description: '说明' }] },
        threads: {}, comments: {}, md: '',
        meta: { model: 'm', generatedAt: '2026-01-01T00:00:00Z', diffIds: ids, diffFingerprint: fingerprintOf(ids) }
      });
      const api = createApi({
        artifacts, meta, llm, gitlab: gl,
        queue: { enqueue: () => ({ id: 'j1' }), get: async () => null, cancel: () => false, setPayload: () => true, listByKey: async () => [] },
        agent: { agentStatus: async () => ({ ok: false }), reviewAgentsInUse: () => [] },
        config: { gitlab: { publicBaseUrl: 'http://h:1', autoReview: { explain: true } } },
        appTitle: 'c35', kb: { buildBlock: async () => ({ block: '', used: 0 }), retrieve: async () => [] },
        rules: { load: () => ({}), save: d => d, deleteCustom: () => {} },
        archive: { archive: () => ({}), list: async () => [], readHtml: () => null, remove: () => {} },
        auth: { enabled: false, userOf: () => null }, site: { get: () => null, configured: false, getDataDir: () => dataDir },
        presets: { async list() { return []; }, async get() { return null; }, catalog: () => [] }
      });
      const res = {
        status: 0, body: '',
        writeHead(c) { this.status = c; }, setHeader() {}, end(d) { this.body = String(d || ''); }
      };
      await api.handleApi({ url: '/api/findings/act', method: 'POST', headers: {} }, res, '/api/findings/act',
        { key, hunkId, index: 0, action: 'adopt' }, null);
      const body = JSON.parse(res.body || '{}');
      const posted = gl.calls.filter(c => c.api === 'post');
      await R.checkAsync('S1 在平台采纳一条发现 → 自动同步到 GitLab（不用再手动点回写）',
        res.status === 200 && body.ok === true && posted.length === 1 && /条发现/.test(posted[0].body),
        'status=' + res.status + ' calls=' + JSON.stringify(gl.calls.map(c => c.api)) + ' body=' + (res.body || '').slice(0, 120));
      // 再驳回一条 → 应该 edit 同一条，不新增
      res.status = 0; res.body = '';
      await api.handleApi({ url: '/api/findings/act', method: 'POST', headers: {} }, res, '/api/findings/act',
        { key, hunkId, index: 0, action: 'dismiss' }, null);
      await R.checkAsync('S1b 连续处置只更新那一条评论（不会每处置一次就多一条）',
        gl.calls.filter(c => c.api === 'post').length === 1 && gl.calls.some(c => c.api === 'edit'),
        JSON.stringify(gl.calls.map(c => c.api)));
    }


    // ===== 没有新任务时，评论不能停在「已开始」 =====
    // 机制：webhook 先写「已开始」，靠任务收尾回调改写成「结论」。
    // 若这一轮没有任何新任务（复用/已在跑），就没人回调 → 评论会永远停在「已开始」（实测踩到）。
    // 这里验收尾入口本身：只要产物存在，review-done 就必须把评论写成「结论」。
    {
      const { createApi } = require(path.join(APP, 'src/http/api'));
      const { createArtifactStore } = require(path.join(APP, 'src/storage/artifactStore'));
      const { createLlm } = require(path.join(APP, 'src/engine/llm'));
      const { parseUnifiedDiff, decorateHunks, fingerprintOf } = require(path.join(APP, 'src/core/diffparse'));
      const os = require('os');
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c35-done2-'));
      const artifacts = createArtifactStore(null, dataDir);
      const llm = createLlm(dataDir);
      const meta = memMeta();
      const gl = fake();
      const DIFF = 'diff --git a/drop.go b/drop.go\nnew file mode 100644\n--- /dev/null\n+++ b/drop.go\n@@ -0,0 +1,3 @@\n+package zap\n+\n+func Drop() {}\n';
      const files = decorateHunks(parseUnifiedDiff(DIFF));
      const ids = files.flatMap(f => f.hunks.map(h => h.id));
      const hid = ids[0];
      const key = artifacts.storeKey('gitlab-mr:7!3', 'main', 'feature');
      artifacts.saveReview(key, {
        repo: 'gitlab-mr:7!3', base: 'main', target: 'feature',
        mr: { projectId: '7', iid: '3', title: 'Add drop' },
        contexts: { [hid]: { file: 'drop.go', header: files[0].hunks[0].header, diffText: '' } },
        hunks: { [hid]: { file: 'drop.go', body: '**改动逻辑**：x' } },
        findings: { [hid]: [{ id: 'f1', file: 'drop.go', hunkId: hid, severity: 'major', title: '问题一', status: 'draft', category: 'bug', confidence: 0.8, detectedBy: 'm', description: '说明' }] },
        threads: {}, comments: {}, md: '',
        meta: { model: 'm', generatedAt: '2026-01-01T00:00:00Z', diffIds: ids, diffFingerprint: fingerprintOf(ids) }
      });
      const api = createApi({
        artifacts, meta, llm, gitlab: gl,
        queue: { enqueue: () => ({ id: 'j1' }), get: async () => null, cancel: () => false, setPayload: () => true, listByKey: async () => [] },
        agent: { agentStatus: async () => ({ ok: false }), reviewAgentsInUse: () => [] },
        config: { gitlab: { publicBaseUrl: 'http://h:1' } },
        appTitle: 'c35d', kb: { buildBlock: async () => ({ block: '', used: 0 }), retrieve: async () => [] },
        rules: { load: () => ({}), save: d => d, deleteCustom: () => {} },
        archive: { archive: () => ({}), list: async () => [], readHtml: () => null, remove: () => {} },
        auth: { enabled: false, userOf: () => null }, site: { get: () => null, configured: false, getDataDir: () => dataDir },
        presets: { async list() { return []; }, async get() { return null; }, catalog: () => [] }
      });
      // 先造出「已开始」的状态
      await meta.put('mrNote', { id: '7!3', projectId: '7', iid: '3', noteId: 900, revisions: 1 });
      gl.calls.length = 0;
      const res = { status: 0, body: '', writeHead(c) { this.status = c; }, setHeader() {}, end(d) { this.body = String(d || ''); } };
      await api.handleApi({ url: '/api/webhook/gitlab/review-done', method: 'POST', headers: {} }, res,
        '/api/webhook/gitlab/review-done', { key, jobId: 'jx', ok: true }, null);
      const last = gl.calls.filter(c => c.api === 'edit' || c.api === 'post').pop();
      await R.checkAsync('N9 收尾必然把评论从「已开始」改写成「结论」（不会永远停在已开始）',
        !!last && !/已开始/.test(last.body) && /评审完成/.test(last.body),
        'status=' + res.status + ' calls=' + JSON.stringify(gl.calls.map(c => c.api)) + ' body=' + ((last || {}).body || '').slice(0, 160));
      await R.checkAsync('N9b 收尾走的是 update 而不是新建（说明有真实任务收尾时也不会多一条）',
        gl.calls.every(c => c.api === 'edit') && gl.calls.length > 0, JSON.stringify(gl.calls.map(c => c.api)));
    }

    // ===== P1/P7：编辑原评论，保留直链 =====
    {
      const meta = memMeta();
      const calls = [];
      let seq = 500;
      const gl = {
        async postMRNote(p, i, body) { calls.push({ api: 'post', body }); return { id: ++seq }; },
        async editMRNote(p, i, id, body) { calls.push({ api: 'edit', id, body }); return { id }; },
        async deleteMRNote(p, i, id) { calls.push({ api: 'delete', id }); return true; }
      };
      const st = createMrNoteStore({ meta, gitlab: gl });
      await st.upsert('7', '3', '第一次');
      await st.upsert('7', '3', '第二次');
      await st.upsert('7', '3', '第三次');
      const seq2 = calls.map(c => c.api);
      await R.checkAsync('P1 再次同步沿用原 noteId',
        JSON.stringify(seq2) === JSON.stringify(['post', 'edit', 'edit']) && calls[1].id === calls[2].id,
        JSON.stringify(seq2));

      // P7：删完再建，任何时刻只有一条
      const rows = [...meta._m.entries()].filter(([k]) => k.startsWith('mrNote:'));
      await R.checkAsync('P7 迁移后仍然只有一条记录（不会残留旧 noteId）',
        rows.length === 1, 'rows=' + rows.length);
    }

    // P6：删不掉时退化成更新（绝不留两条）
    {
      const meta = memMeta();
      const calls = [];
      let seq = 700;
      const gl = {
        async postMRNote() { calls.push('post'); return { id: ++seq }; },
        async editMRNote(p, i, id, body) { calls.push('edit'); return { id }; },
        async deleteMRNote() { throw new Error('403 Forbidden'); }
      };
      const st = createMrNoteStore({ meta, gitlab: gl });
      await st.upsert('8', '1', '第一');
      const r2 = await st.upsert('8', '1', '第二');
      await R.checkAsync('P6 删除失败时退化为「更新旧的」（不重复发一条）',
        JSON.stringify(calls) === JSON.stringify(['post', 'edit']) && r2.ok && r2.pinned === false,
        JSON.stringify(calls) + ' r=' + JSON.stringify(r2));
    }

    // ===== P2/P4/P5/P8：进度与状态标记 =====
    {
      const bl = require(path.join(APP, 'src/gitlab/backlink'));
      const running = bl.taskView({ status: 'running', progress: ['(1/4) 检查 drop.go …', '  ✓ 未发现', '(2/4) 检查 drop_stats.go …'] });
      await R.checkAsync('P2 进行中能看出「第几个文件 / 在做什么」',
        /第 2\/4 个文件/.test(bl.progressText(running)) && /drop_stats\.go/.test(bl.progressText(running)),
        bl.progressText(running));
      await R.checkAsync('P4 说明与检查各占一行（不混成一句）', (() => {
        const body = bl.noteBody({
          kind: 'progress', base: 'http://h:1', key: '5c7413ddffa8d5e0', mr: { iid: 1 },
          progress: { explain: { state: 'done' }, findings: running }
        });
        return /AI 说明\*\*：已完成/.test(body) && /AI 检查\*\*：进行中/.test(body);
      })(), '');
      await R.checkAsync('P8 顶部有状态徽章（🟡 进行中 / ✅ 完成 / ⚠️ 失败）', (() => {
        const mk = (kind) => bl.noteBody({ kind, base: 'http://h:1', key: '5c7413ddffa8d5e0', mr: { iid: 1 }, reason: 'x' });
        return /🟡/.test(mk('progress')) && /✅/.test(mk('done')) && /⚠️/.test(mk('failed'));
      })(), '');
      await R.checkAsync('P5 深链带 jobId（点进去定位到那次任务）',
        /#\/review\/5c7413ddffa8d5e0\?jobs=job-abc/.test(bl.noteBody({
          kind: 'progress', base: 'http://h:1', key: '5c7413ddffa8d5e0', mr: { iid: 1 }, jobId: 'job-abc',
          progress: { findings: running }
        })), '');
      await R.checkAsync('空态：没有任何进度数据时不显示空进度块',
        !/AI 说明|AI 检查/.test(bl.noteBody({ kind: 'done', base: 'http://h:1', key: '5c7413ddffa8d5e0', mr: { iid: 1 }, findings: { total: 0 } })), '');
    }

    // ===== P9：任务其实已 done，评论不能还写「进行中」 =====
    // 实测踩到：webhook 判定「已有任务在跑」→ 没新任务 → 走「写一次结论」分支，
    // 但那个分支没带 progress，评论一直停在「第 5/5 个文件」。
    {
      const bl = require(path.join(APP, 'src/gitlab/backlink'));
      const done = bl.taskView({ status: 'done', progress: ['(5/5) 检查 x.go …', '完成：新增 1 条发现'] });
      const body = bl.noteBody({ kind: 'done', base: 'http://h:1', key: '5c7413ddffa8d5e0', mr: { iid: 1 },
        findings: { total: 1 }, progress: { explain: { state: 'done' }, findings: done } });
      await R.checkAsync('P9 两个任务都 done 时，标题是「完成 ✅」而不是「部分完成 🟡 / 进行中」',
        /评审完成\*\* ✅/.test(body) && !/进行中/.test(body), body.split('\n')[0]);
      await R.checkAsync('P9b 说明与检查都标成已完成',
        (body.match(/已完成/g) || []).length === 2, body);
      // 反过来：只要还剩一个 running，就必须是「部分完成」
      const running = bl.taskView({ status: 'running', progress: ['(1/2) 检查 y.go …'] });
      const mid = bl.noteBody({ kind: 'done', base: 'http://h:1', key: '5c7413ddffa8d5e0', mr: { iid: 1 },
        findings: { total: 1 }, progress: { explain: { state: 'done' }, findings: running } });
      await R.checkAsync('P9c 只要还有一个在跑，标题就是「部分完成 🟡」（不谎报全好）',
        /部分完成/.test(mid) && /🟡/.test(mid), mid.split('\n')[0]);
    }

    // ===== 接线审计：往 MR 写评论的地方必须走 mrNoteStore，不许再直接 postMRNote =====
    {
      const src = fs.readFileSync(path.join(APP, 'src/http/api.js'), 'utf8');
      // 允许出现 postMRNote 的只有 mrnote.js 自己（以及测试桩）；
      // api.js 里任何一处直接 postMRNote 都会绕过「只留一条」。
      const direct = (src.match(/\.postMRNote\s*\(/g) || []).length;
      await R.checkAsync('N8 接线：api.js 不再直接调用 postMRNote（否则又会刷出多条）',
        direct === 0, '发现 ' + direct + ' 处直接 postMRNote');
      const viaStore = (src.match(/publication\.publish\s*\(/g) || []).length;
      await R.checkAsync('N8b 接线：webhook 建评论 / 手动回写 / 同步收尾都走 mrNoteStore.upsert',
        src.includes('writeNote: mrNoteStore.upsert') && viaStore >= 3, '只找到 ' + viaStore + ' 处 upsert（至少应有 webhook、回写、同步三处）');
    }

  } finally {
    R.done();
  }
})().then(f => process.exit(f ? 1 : 0)).catch(e => { console.error(e); process.exit(1); });
