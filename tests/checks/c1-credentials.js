// tests/checks/c1-credentials.js —— 账号凭据必须散列落盘（安全 · AUTH-08）
// 起因：文档承诺「密码以 scrypt + 随机盐散列存储，不明文落盘」。这条承诺只靠人读代码，
// 没有用例；一旦哪天有人为了「调试方便」把明文写回 users.json，没有任何东西会红。
// 这里直接读磁盘上的 users.json 验证，不信任接口的自述。
'use strict';
const fs = require('fs');
const path = require('path');
const { startInstance, createRunner, httpJson } = require('../lib/harness');
const R = createRunner('凭据落盘检查');

const PASS1 = 'qa-pass-123456';
const PASS2 = 'another-pass-789';

(async () => {
  R.begin();
  const inst = await startInstance();   // 默认登录开启；harness 已注册 argus_qa / qa-pass-123456
  try {
    // 再建一个账号，用来比较「同口令不同盐」
    const created = await inst.api('POST', '/api/users/create', { username: 'qa_second', password: PASS2, displayName: 'QA2', role: 'developer' });
    R.check('能创建第二个账号（owner 权限）', created.status === 200, JSON.stringify(created.json).slice(0, 120));

    const usersFile = path.join(inst.dir, 'data', 'users.json');
    R.check('users.json 存在', fs.existsSync(usersFile));
    const raw = fs.readFileSync(usersFile, 'utf8');
    const data = JSON.parse(raw);
    R.check('users.json 可解析且有账号', Array.isArray(data.users) && data.users.length >= 2, String(data.users && data.users.length));

    // 1) 明文字节不许出现
    R.check('文件里不含明文口令（argus_qa 的）', !raw.includes(PASS1));
    R.check('文件里不含明文口令（qa_second 的）', !raw.includes(PASS2));

    // 2) 每条都有 salt + passHash，且没有 password/pass 字段
    let okFields = true, okNoPlain = true, okHex = true;
    for (const u of data.users) {
      if (!u.salt || !u.passHash) okFields = false;
      if (u.password || u.pass || u.plain) okNoPlain = false;
      if (!/^[0-9a-f]{16,}$/i.test(String(u.salt)) || !/^[0-9a-f]{32,}$/i.test(String(u.passHash))) okHex = false;
    }
    R.check('每个账号都有 salt 与 passHash', okFields, JSON.stringify(data.users.map(u => ({ u: u.username, salt: !!u.salt, hash: !!u.passHash }))));
    R.check('没有任何明文口令字段', okNoPlain);
    R.check('salt / passHash 是十六进制串且长度合理', okHex);

    // 3) 盐必须随机：两把盐不能相同
    const salts = data.users.map(u => u.salt);
    R.check('不同账号的盐不相同（随机盐生效）', new Set(salts).size === salts.length, JSON.stringify(salts.map(s => String(s).slice(0, 8))));

    // 4) 同口令两次散列也必须不同（证明用了盐，而不是裸 sha256）
    const third = await inst.api('POST', '/api/users/create', { username: 'qa_same_pass', password: PASS2, displayName: 'QA3', role: 'viewer' });
    R.check('创建第三个账号（同口令）', third.status === 200, JSON.stringify(third.json).slice(0, 120));
    const data2 = JSON.parse(fs.readFileSync(usersFile, 'utf8'));
    const same = data2.users.filter(u => u.username === 'qa_second' || u.username === 'qa_same_pass');
    R.check('同一口令的两个账号 passHash 不同（加盐散列，非裸哈希）',
      same.length === 2 && same[0].passHash !== same[1].passHash,
      JSON.stringify(same.map(u => String(u.passHash).slice(0, 12))));

    // 5) 行为闭环：正确口令能登录、错误口令 401/400
    const good = await httpJson(inst.port, 'POST', '/api/auth/login', { username: 'qa_second', password: PASS2 });
    R.check('正确口令可登录', good.status === 200 && good.json && good.json.ok === true, String(good.status));
    const bad = await httpJson(inst.port, 'POST', '/api/auth/login', { username: 'qa_second', password: 'wrong-pass-000' });
    R.check('错误口令被拒绝', bad.status === 400 || bad.status === 401, String(bad.status));
  } finally {
    inst.stop();
  }
  process.exit(R.done() ? 1 : 0);
})();
