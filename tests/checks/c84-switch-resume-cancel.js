// tests/checks/c84-switch-resume-cancel.js —— 升级切换数据目录后旧任务要续跑，孤儿任务要能停
//
// 回归：
//   ① 新包先用默认空目录启动，再把数据目录指到旧目录时，旧目录里 running/pending 的任务
//      必须重新 resume（以前队列只在空目录上 resume 过，旧任务停在磁盘上：界面「进度失联，等待恢复」，
//      停止按钮走 /api/job/cancel 404 →「任务仍在进行，停止未受理」）；
//   ② 当前进程内存队列不认识的磁盘 running/pending 记录，点停止也应回收为 canceled，而不是 404。
'use strict';
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const H = require('../lib/harness');

const R = H.createRunner('c84 站点目录切换后任务续跑与孤儿停止');
R.begin();
const PWD = 'qa-pass-123456';

function startHangingServer() {
  const sockets = new Set();
  const srv = net.createServer(s => {
    sockets.add(s);
    s.on('data', () => {});
    s.on('error', () => {});
    s.on('close', () => sockets.delete(s));
  });
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve({
      port: srv.address().port,
      close: () => {
        for (const s of sockets) s.destroy();
        return new Promise(r => srv.close(() => r()));
      }
    }));
  });
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-c84-'));
  const hang = await startHangingServer();
  const oldData = path.join(tmp, 'old-data');
  let instA = null, instB = null, instC = null;
  const jobIdA = 'c84a1b2c3d4e';
  const jobIdB = 'c84b2c3d4e5f';
  try {
    // ========== ① 准备旧数据目录：账号 + 一条升级前正在跑的克隆任务 ==========
    instA = await H.startInstance({ register: true, initSite: true });
    const ownerA = await H.login(instA.port, 'argus_qa', PWD);
    R.check('c84 准备：旧环境账号可登录', !!ownerA, 'login failed');
    fs.cpSync(path.join(instA.dir, 'data'), oldData, { recursive: true });
    instA.stop(); instA = null;

    const oldAt = new Date(Date.now() - 40 * 60 * 1000).toISOString();
    const targetA = path.join(tmp, 'clone-target');
    const oldJob = {
      id: jobIdA, type: 'clone', label: '克隆仓库：升级前任务', status: 'running',
      progress: ['开始克隆（升级前最后一条进度）'],
      payload: { jobOwner: 'argus_qa', gitUrl: 'http://127.0.0.1:' + hang.port + '/repo.git', target: targetA },
      createdAt: oldAt, startedAt: oldAt, updatedAt: oldAt
    };
    fs.writeFileSync(path.join(oldData, 'meta', 'jobs.' + jobIdA + '.json'), JSON.stringify(oldJob, null, 2));

    // ========== ② 升级：新包先以空默认目录启动，再 /api/site/init 指向旧数据目录 ==========
    instB = await H.startInstance({ register: false, initSite: false });
    const initB = await H.httpJsonAs(instB.port, 'POST', '/api/site/init', { dataDir: oldData });
    R.check('c84 新包把数据目录指到旧目录成功', initB.status === 200, initB.status + ' ' + JSON.stringify(initB.json || {}).slice(0, 120));
    const ownerB = await H.login(instB.port, 'argus_qa', PWD);

    const jobB = await H.httpJsonAs(instB.port, 'GET', '/api/job?id=' + jobIdA, undefined, ownerB);
    const jb = jobB.json || {};
    const progB = Array.isArray(jb.progress) ? jb.progress.map(String) : [];
    R.check('c84 切换目录后旧任务被重新 resume（进度出现「服务重启，任务续跑」）',
      jobB.status === 200 && progB.some(x => /服务重启，任务续跑/.test(x)),
      JSON.stringify({ status: jobB.status, prog: progB.slice(0, 3) }));
    R.check('c84 切换目录后旧任务不再是失联状态（running / stale=false）',
      jb.status === 'running' && jb.stale === false,
      JSON.stringify({ status: jb.status, stale: jb.stale, updatedAt: jb.updatedAt }));

    const histB = await H.httpJsonAs(instB.port, 'GET', '/api/history', undefined, ownerB);
    const rowB = ((histB.json || {}).active || []).find(r => (r.jobIds || []).includes(jobIdA) || r.jobId === jobIdA) || {};
    R.check('c84 切换目录后任务记录显示运行中，不再显示进度失联',
      rowB.state === 'running' && rowB.cancelable !== false,
      JSON.stringify({ state: rowB.state, cancelable: rowB.cancelable, rowId: rowB.rowId }));

    const cancelB = await H.httpJsonAs(instB.port, 'POST', '/api/job/cancel', { id: jobIdA }, ownerB);
    R.check('c84 恢复后的任务点停止被受理（不再 404 未受理）',
      cancelB.status === 200 && (cancelB.json || {}).ok === true,
      JSON.stringify({ status: cancelB.status, body: cancelB.json }));
    const afterCancelB = await H.httpJsonAs(instB.port, 'GET', '/api/job?id=' + jobIdA, undefined, ownerB);
    R.check('c84 停止受理后任务带上 canceled 标记',
      afterCancelB.status === 200 && (afterCancelB.json || {}).canceled === true,
      JSON.stringify({ status: afterCancelB.status, canceled: (afterCancelB.json || {}).canceled }));
    instB.stop(); instB = null;

    // ========== ③ 磁盘孤儿任务（当前进程内存队列不认识）也能停止 ==========
    instC = await H.startInstance({ register: true, initSite: true });
    const ownerC = await H.login(instC.port, 'argus_qa', PWD);
    const nowAt = new Date().toISOString();
    const orphanJob = {
      id: jobIdB, type: 'generate', label: '孤儿任务', status: 'running',
      progress: ['旧进度（进程内已无执行器）'],
      payload: { jobOwner: 'argus_qa', key: 'bbbbbbbbbbbbbbbb' },
      createdAt: nowAt, startedAt: nowAt, updatedAt: nowAt
    };
    fs.writeFileSync(path.join(instC.dir, 'data', 'meta', 'jobs.' + jobIdB + '.json'), JSON.stringify(orphanJob, null, 2));
    const histBefore = await H.httpJsonAs(instC.port, 'GET', '/api/history', undefined, ownerC);
    const orphanRow = ((histBefore.json || {}).active || []).find(r => (r.jobIds || []).includes(jobIdB) || r.jobId === jobIdB) || {};
    R.check('c84 前提：磁盘孤儿任务会出现在进行中列表且标为可取消',
      orphanRow.state === 'running' && orphanRow.cancelable === true,
      JSON.stringify({ state: orphanRow.state, cancelable: orphanRow.cancelable }));
    const cancelOrphan = await H.httpJsonAs(instC.port, 'POST', '/api/job/cancel', { id: jobIdB }, ownerC);
    R.check('c84 磁盘孤儿任务点停止返回 200（不再 404「任务不存在或已结束」）',
      cancelOrphan.status === 200 && (cancelOrphan.json || {}).ok === true,
      JSON.stringify({ status: cancelOrphan.status, body: cancelOrphan.json }));
    const orphanAfter = await H.httpJsonAs(instC.port, 'GET', '/api/job?id=' + jobIdB, undefined, ownerC);
    R.check('c84 磁盘孤儿任务停止后落成 canceled/done 终态',
      orphanAfter.status === 200 && (orphanAfter.json || {}).status === 'canceled' &&
      (orphanAfter.json || {}).done === true && (orphanAfter.json || {}).canceled === true,
      JSON.stringify({ status: orphanAfter.status, j: orphanAfter.json && { status: orphanAfter.json.status, done: orphanAfter.json.done, canceled: orphanAfter.json.canceled } }));
    const histAfter = await H.httpJsonAs(instC.port, 'GET', '/api/history', undefined, ownerC);
    const stillActive = ((histAfter.json || {}).active || []).some(r => (r.jobIds || []).includes(jobIdB) || r.jobId === jobIdB);
    R.check('c84 停止后孤儿任务不再出现在进行中列表', stillActive === false, 'stillActive=' + stillActive);
    instC.stop(); instC = null;
  } catch (e) {
    R.check('c84 用例未抛异常', false, (e && e.stack) || String(e));
  } finally {
    for (const x of [instA, instB, instC]) { try { if (x) x.stop(); } catch (e) { /* ignore */ } }
    try { await hang.close(); } catch (e) { /* ignore */ }
    await H.sleep(200);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', e && e.stack || e); process.exit(2); });
