// tests/checks/c18-versions.js —— 说明与发现的版本：编辑 / 历史只读 / 恢复（VER-01 / VER-02）
//
// 用户诉求：说明与检查要能编辑，编辑后保留新版本、历史可查看、默认展示最新、弹窗里可选版本；
// 重新生成也要生成新版本（不能把人改过的内容冲掉）。
//
// 这里从**接口行为**验证（不碰浏览器）：
//   · 老产物（只有 body / title）读取时自动折成 v1，不改写磁盘；
//   · 编辑 → 追加 vN；切版本 → 只影响「当前查看」，历史不动；恢复 → 复制成新版本；
//   · 同一内容重复保存不刷版本号（避免「重跑一次没变也 +1」）；
//   · 权限：说明编辑 developer（viewer 403），发现编辑 reviewer（developer 403）。
'use strict';
const fs = require('fs');
const path = require('path');

const H = require('../lib/harness');
const { createRunner, startInstance, httpJsonAs, login } = H;

const R = createRunner('说明/发现的版本（VER-01 说明 / VER-02 发现）');
const PWD = 'qa-pass-123456';
const bodyText = (r) => String((r && r.text) || '').slice(0, 240);

(async () => {
  const inst = await startInstance({});
  try {
    const owner = await login(inst.port, 'argus_qa', PWD);
    // 准备：一个最小产物（老结构：hunks 只有 body，findings 只有平铺字段）
    const key = 'abcdef0123456789';   // key 必须是 16 位十六进制（服务端校验）
    const storeFile = path.join(inst.dir, 'data', 'reviews', key + '.json');
    fs.mkdirSync(path.dirname(storeFile), { recursive: true });
    fs.writeFileSync(storeFile, JSON.stringify({
      repo: '/tmp/qa-repo', base: 'main', target: 'feat',
      hunks: { '3f2a91c0': { file: 'a.cpp', body: '**改动逻辑**：老版本正文' } },
      contexts: { '3f2a91c0': { file: 'a.cpp', header: '@@ -1,2 +1,3 @@', diffText: '+x' } },
      findings: { '3f2a91c0': [{ title: '老发现标题', description: '老描述', evidence: 'a.cpp:3', severity: 'major', category: 'bug', confidence: 'high', status: 'draft' }] },
      threads: {}, sels: {}, comments: {}, flowchart: {},
      md: '', meta: { model: 'qa', generatedAt: new Date().toISOString() }
    }), 'utf8');

    // ---------- VER-01 说明版本 ----------
    const st0 = await httpJsonAs(inst.port, 'GET', '/api/store?key=' + key, null, owner);
    const h0 = (st0.json && st0.json.hunks && st0.json.hunks['3f2a91c0']) || {};
    await R.checkAsync('VER-01 老产物读取时自动折成 v1（不改写磁盘，body 仍在）',
      st0.status === 200 && Array.isArray(h0.versions) && h0.versions.length === 1 &&
      h0.bodyV === 1 && /老版本正文/.test(String(h0.body)), JSON.stringify(h0).slice(0, 200));

    const e1 = await httpJsonAs(inst.port, 'POST', '/api/note/edit', { key, hunkId: '3f2a91c0', body: '**改动逻辑**：人工改过的正文' }, owner);
    await R.checkAsync('VER-01 人工编辑 → 追加 v2 且当前指向 v2',
      e1.status === 200 && e1.json && e1.json.hunk && e1.json.hunk.cur === 2 &&
      /人工改过/.test(String(e1.json.hunk.body)), bodyText(e1));
    await R.checkAsync('VER-01 历史保留 v1（版本号 1、2，v1 正文还是老的）',
      e1.json && e1.json.hunk.versions.length === 2 &&
      /老版本正文/.test(String(e1.json.hunk.versions[0].body)) &&
      e1.json.hunk.versions[1].via === 'manual', JSON.stringify(e1.json && e1.json.hunk.versions).slice(0, 240));

    const same = await httpJsonAs(inst.port, 'POST', '/api/note/edit', { key, hunkId: '3f2a91c0', body: '**改动逻辑**：人工改过的正文' }, owner);
    await R.checkAsync('VER-01 内容没变时重复保存不刷版本号（仍 2 条）',
      same.status === 200 && same.json && same.json.hunk.versions.length === 2, bodyText(same));

    const sw = await httpJsonAs(inst.port, 'POST', '/api/note/version', { key, hunkId: '3f2a91c0', v: 1 }, owner);
    await R.checkAsync('VER-01 切到 v1 → 只读查看老正文（版本链不变）',
      sw.status === 200 && sw.json && sw.json.hunk.cur === 1 && /老版本正文/.test(String(sw.json.hunk.body)) &&
      sw.json.hunk.versions.length === 2, bodyText(sw));

    const bad = await httpJsonAs(inst.port, 'POST', '/api/note/version', { key, hunkId: '3f2a91c0', v: 99 }, owner);
    await R.checkAsync('VER-01 切到不存在的版本 → 400（不是静默成功）', bad.status === 400, bodyText(bad));

    const rs = await httpJsonAs(inst.port, 'POST', '/api/note/restore', { key, hunkId: '3f2a91c0', v: 1 }, owner);
    await R.checkAsync('VER-01 恢复 v1 → 复制成 v3（旧版本仍在，不覆盖）',
      rs.status === 200 && rs.json && rs.json.hunk.cur === 3 && rs.json.hunk.versions.length === 3 &&
      /老版本正文/.test(String(rs.json.hunk.body)) &&
      rs.json.hunk.versions[2].via === 'restore', JSON.stringify(rs.json && rs.json.hunk).slice(0, 240));

    const keep = await httpJsonAs(inst.port, 'POST', '/api/hunk/keep', { key, hunkId: '3f2a91c0', body: '**改动逻辑**：agent 实时解读的结论' }, owner);
    await R.checkAsync('VER-01 「保存为正式说明」也是追加版本（v4，不冲掉人改的历史）',
      keep.status === 200 && keep.json && keep.json.hunk && keep.json.hunk.cur === 4 &&
      keep.json.hunk.versions.length === 4, bodyText(keep));

    // 回归（v2.15.32）：外部直接改 store 里的 body（脚本/测试/工具，绕过 appendNoteVersion）
    // 不能被「当前版本正文」覆盖掉 —— 之前会静默丢弃，读出来还是旧文本。
    const storeNow = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
    const hNow = storeNow.hunks['3f2a91c0'];
    hNow.body = '**改动逻辑**：外部脚本直接写进来的正文';
    fs.writeFileSync(storeFile, JSON.stringify(storeNow), 'utf8');
    const stX = await httpJsonAs(inst.port, 'GET', '/api/store?key=' + key, null, owner);
    const hX = (stX.json && stX.json.hunks && stX.json.hunks['3f2a91c0']) || {};
    await R.checkAsync('VER-01 外部直接改 body 会被折成一条 external 版本（不再静默丢弃）',
      /外部脚本/.test(String(hX.body)) &&
      (hX.versions || []).some(v => v.via === 'external' && /外部脚本/.test(String(v.body))),
      JSON.stringify({ body: hX.body, via: (hX.versions || []).map(v => v.via) }).slice(0, 240));

    // ---------- VER-02 发现版本 ----------
    const fe = await httpJsonAs(inst.port, 'POST', '/api/finding/edit',
      { key, hunkId: '3f2a91c0', index: 0, title: '人工改写后的标题', description: '人工补充的说明', evidence: 'a.cpp:3-5' }, owner);
    await R.checkAsync('VER-02 编辑发现 → 追加 v2，标题/说明/依据都更新',
      fe.status === 200 && fe.json && fe.json.finding && fe.json.finding.fv === 2 &&
      /人工改写/.test(String(fe.json.finding.title)) && /人工补充/.test(String(fe.json.finding.description)), bodyText(fe));
    await R.checkAsync('VER-02 发现历史保留 v1（原模型标题还在）',
      fe.json && fe.json.finding.versions.length === 2 &&
      /老发现标题/.test(String(fe.json.finding.versions[0].title)), JSON.stringify(fe.json && fe.json.finding.versions).slice(0, 240));

    const fv = await httpJsonAs(inst.port, 'POST', '/api/finding/version', { key, hunkId: '3f2a91c0', index: 0, v: 1 }, owner);
    await R.checkAsync('VER-02 切回 v1 → 标题变回模型原话（只读查看）',
      fv.status === 200 && fv.json && fv.json.finding.fv === 1 && /老发现标题/.test(String(fv.json.finding.title)), bodyText(fv));

    const fr = await httpJsonAs(inst.port, 'POST', '/api/finding/restore', { key, hunkId: '3f2a91c0', index: 0, v: 1 }, owner);
    await R.checkAsync('VER-02 恢复 v1 → 复制成 v3（不覆盖历史）',
      fr.status === 200 && fr.json && fr.json.finding.fv === 3 && fr.json.finding.versions.length === 3, bodyText(fr));

    const fbad = await httpJsonAs(inst.port, 'POST', '/api/finding/edit', { key, hunkId: '3f2a91c0', index: 9, title: 'x', description: 'y' }, owner);
    await R.checkAsync('VER-02 发现序号越界 → 400（列表已刷新时不会改错条目）', fbad.status === 400, bodyText(fbad));

    // ---------- 权限 ----------
    const mk = await httpJsonAs(inst.port, 'POST', '/api/users/create',
      { username: 'qa_dev2', password: PWD, displayName: '开发2', role: 'developer' }, owner);
    const mk2 = await httpJsonAs(inst.port, 'POST', '/api/users/create',
      { username: 'qa_view2', password: PWD, displayName: '只读2', role: 'viewer' }, owner);
    R.checkAsync('VER-02 准备：创建 developer 与 viewer 账号', mk.status === 200 && mk2.status === 200, mk.status + '/' + mk2.status);
    const dev = await login(inst.port, 'qa_dev2', PWD);
    const viewer = await login(inst.port, 'qa_view2', PWD);
    const devNote = await httpJsonAs(inst.port, 'POST', '/api/note/edit', { key, hunkId: '3f2a91c0', body: 'developer 改的' }, dev);
    const viewNote = await httpJsonAs(inst.port, 'POST', '/api/note/edit', { key, hunkId: '3f2a91c0', body: 'viewer 改的' }, viewer);
    await R.checkAsync('VER-02 developer 可编辑说明（与追问同权限），viewer 403',
      devNote.status === 200 && viewNote.status === 403, devNote.status + '/' + viewNote.status);
    const devFind = await httpJsonAs(inst.port, 'POST', '/api/finding/edit', { key, hunkId: '3f2a91c0', index: 0, title: 'dev改', description: 'x' }, dev);
    await R.checkAsync('VER-02 发现编辑需要 reviewer（developer 403，与处置同口径）', devFind.status === 403, bodyText(devFind));
  } catch (e) {
    const where = String((e && e.stack) || '').split('\n').slice(0, 3).join(' ⏎ ');
    await R.checkAsync('用例未抛异常', false, ((e && e.message) || String(e)) + ' @ ' + where);
  } finally {
    try { if (inst) inst.stop(); } catch (e) { /* 忽略 */ }
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', (e && e.stack) || e); process.exit(2); });
