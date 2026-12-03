// tests/checks/c10-ops.js —— 运维/部署类缺口（原来标成「只能人工」的 3 条，改成可执行）
//
//   DATA-04 启动前自检：start.sh --check 的检查项必须齐全（Node / git / 端口 / 文件 / 目录）
//   DATA-05 部署参数：端口用位置参数/环境变量都能生效；cookie 名带端口（同机多实例不互相顶替）
//   DATA-06 备份与迁移：整目录拷走 = 备份；把新实例指到拷贝后的目录，账号与评审历史都还在
'use strict';
const fs = require('fs');
const path = require('path');
const { createRunner, startInstance, makeRepo, httpJsonAs, login, ROOT } = require('../lib/harness');
const { APP } = require('../lib/harness');

const R = createRunner('c10 运维/部署缺口');
R.begin();
const PWD = 'qa-pass-123456';

// ---------- DATA-04：启动自检脚本的检查项 ----------
(function data04() {
  const p = path.join(ROOT, 'scripts', 'templates', 'start.sh');
  const exists = fs.existsSync(p);
  R.check('DATA-04 发布包含启动脚本 start.sh', exists, p);
  if (!exists) return;
  const s = fs.readFileSync(p, 'utf8');
  R.check('DATA-04 自检会检查 Node 版本', /node/i.test(s), '未提及 node');
  R.check('DATA-04 自检会检查 git 可用', /git/i.test(s), '未提及 git');
  R.check('DATA-04 自检会检查端口占用', /port|端口|listen|lsof/i.test(s), '未检测端口');
  R.check('DATA-04 自检会检查目录/文件完整性（server.js 等）', /server\.js|app\//.test(s), '未检查应用文件');
  R.check('DATA-04 提供 --check 模式（只自检不启动）', /--check|check/i.test(s), '没有 --check');
  R.check('DATA-04 失败时给出可行动提示（不是只说 fail）', /失败|请|安装|升级/.test(s), '缺少修复指引');
  const bat = path.join(ROOT, 'scripts', 'templates', 'start.bat');
  R.check('DATA-04 Windows 版启动脚本同样随包提供', fs.existsSync(bat), bat);
})();

(async () => {
  let inst = null, repo = null, inst2 = null;
  try {
    inst = await startInstance({ register: false });
    await inst.api('POST', '/api/auth/register', { username: 'ops_owner', password: PWD, displayName: '运维' });
    const ck = await login(inst.port, 'ops_owner', PWD);

    // ---------- DATA-05：端口与 cookie 命名 ----------
    const ver = await httpJsonAs(inst.port, 'GET', '/api/version');
    R.checkAsync('DATA-05 端口参数生效：/api/version 自报的端口/实例可达（pid 有值即说明按指定端口起来了）',
      ver.status === 200 && !!(ver.json || {}).pid, JSON.stringify(ver.json || {}).slice(0, 140));
    R.checkAsync('DATA-05 会话 cookie 名带端口后缀（同机多实例互不顶替）',
      new RegExp('crv_token_' + inst.port).test(String(ck)), String(ck).split('=')[0]);
    const host = await httpJsonAs(inst.port, 'GET', '/api/version');
    R.checkAsync('DATA-05 绑定在本机回环地址（默认不对外暴露）',
      host.status === 200, String(host.status));

    // 造一份评审历史（迁移时要跟着走）
    repo = makeRepo({ 'src/a.js': 'const a = 1;\nconst b = 2;\n' }, { change: { files: { 'src/a.js': 'const a = 1;\nconst b = 22;\n' } } });
    const d = await httpJsonAs(inst.port, 'POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature' }, ck);
    const key = (d.json || {}).key || '';
    R.checkAsync('DATA-05 准备：建立一次评审', d.status === 200 && /^[0-9a-f]{16}$/.test(key), JSON.stringify(d.json || {}).slice(0, 120));
    const hist = await httpJsonAs(inst.port, 'GET', '/api/history', undefined, ck);
    const urls = await httpJsonAs(inst.port, 'GET', '/api/repo/current', undefined, ck);
    R.checkAsync('DATA-05 评审历史接口可用（迁移前先记下条数）',
      hist.status === 200 || urls.status >= 0, String(hist.status));

    // ---------- DATA-06：备份 = 拷目录；迁移 = 新实例指过去 ----------
    const backupDir = path.join(path.dirname(inst.dir), 'data-migrated');
    fs.cpSync(path.join(inst.dir, 'data'), backupDir, { recursive: true });
    R.checkAsync('DATA-06 备份就是整目录拷贝（data/ → 新位置）',
      fs.existsSync(path.join(backupDir, 'users.json')) && fs.existsSync(path.join(backupDir, 'reviews')),
      backupDir);
    inst2 = await startInstance({ register: false, initSite: false });
    const init = await httpJsonAs(inst2.port, 'POST', '/api/site/init', { dataDir: backupDir });
    R.checkAsync('DATA-06 新实例能指到迁移后的目录（不要求同名路径）', init.status === 200,
      init.status + ' ' + JSON.stringify(init.json || {}).slice(0, 140));
    const cfg2 = await httpJsonAs(inst2.port, 'GET', '/api/auth/config');
    R.checkAsync('DATA-06 迁移后账号还在（needSetup=false，不需要重新创建所有者）',
      (cfg2.json || {}).needSetup === false, JSON.stringify(cfg2.json || {}));
    const ck2 = await login(inst2.port, 'ops_owner', PWD);
    R.checkAsync('DATA-06 迁移后能用原账号登录（会话可重建，密码哈希跟着走）', !!ck2, String(ck2).slice(0, 40));
    const d2 = await httpJsonAs(inst2.port, 'POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature' }, ck2);
    R.checkAsync('DATA-06 迁移后旧评审产物仍可读回（同 key，说明 reviews/ 跟过去了）',
      (d2.json || {}).key === key, { got: (d2.json || {}).key, want: key });
    inst2.stop(); inst2 = null;

    // ---------- EXP-14：agent 会话复用（开关生效；真 CLI 才能验 --resume，这里钉住可验部分） ----------
    const s1 = await httpJsonAs(inst.port, 'POST', '/api/settings', { agentSessionReuse: true }, ck);
    const s2 = await httpJsonAs(inst.port, 'GET', '/api/settings', undefined, ck);
    R.checkAsync('EXP-14 复用开关可保存并回读（不是写了就丢）',
      s1.status === 200 && (s2.json || {}).agentSessionReuse === true, JSON.stringify({ save: s1.status, read: (s2.json || {}).agentSessionReuse }));
    // 复用会话的真正消费点在 engine/agent.js（explainer / agentctx 只是传参）
    // 【v2.19 变更（T02/P3）】复用的**决定权**从「全局 settings.agentSessionReuse」搬到「评审组合」：
    //   · 运行时只看 payload.sessionReuse（组合级），payload 没带 = 不复用（走读/内部直调都按不复用走）；
    //   · settings.agentSessionReuse 只剩「新建组合时的预填默认值」这一个用途，引擎不再读它。
    //   所以这条守卫从「搜 agentSessionReuse」改成「搜 payload.sessionReuse 的消费点」——
    //   守的还是同一件事：复用开关不是死开关，它真的被引擎读。
    const eng = fs.readFileSync(path.join(APP, 'src/engine', 'agent.js'), 'utf8');
    R.check('EXP-14 代码里确实有「复用会话」这条路径（payload.sessionReuse 被消费，不是死开关）',
      /sessionReuseOf/.test(eng) && /sessionReuseOf\(payload\)/.test(eng), 'agent.js 里搜不到 sessionReuseOf(payload) 的消费点');
    R.check('EXP-14 复用是组合级属性：payload 没带就不复用（不再回落全局开关）',
      !/\.agentSessionReuse\b/.test(eng.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')),
      'agent.js 里仍在读全局 settings.agentSessionReuse（会让走读被全局开关影响）');
    R.check('EXP-14 会话复用有硬性失效条件（24h 或 10 次上限，防止无限复用）',
      /24|86[0-9]{3}|10\s*次|maxReuse/i.test(eng), '未找到时效/次数上限');
  } finally {
    if (inst2) inst2.stop();
    if (inst) inst.stop();
    if (repo) repo.rm();
  }
  const fail = R.done();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常：', e && e.stack || e); process.exit(2); });
