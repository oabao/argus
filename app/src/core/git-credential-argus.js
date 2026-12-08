// core/git-credential-argus.js —— 只读环境变量的 git credential helper（固定程序，不接受任何参数化的秘密）
//
// 为什么要有这个文件（安全设计，不是实现偏好）：
//   要让 git 在「后台、无终端」的情况下用账号密码拉代码，只有几条路，每条都有坑：
//     · 把凭据拼进 URL（http://user:pass@host/repo.git）
//         → 会出现在进程 argv（`ps`/审计日志/容器 inspect 里能直接看到）、
//           会被 git 写进 .git/config 的 remote url、会出现在 git 自己的错误输出里。
//     · `git -c http.extraHeader=Authorization: Basic xxx`
//         → 同样进 argv，且 base64 不是加密。
//     · 临时 0600 凭据文件「用后删除」
//         → 崩溃/超时/被 kill 时文件会留下，而且整个 clone 期间它都在磁盘上。
//     · 全局 credential store（store 模式）
//         → 凭据永久落盘在 ~/.git-credentials，影响这台机器上的所有仓库。
//   本文件走的是 git **原生**的 credential helper 协议：
//     · 凭据只从**子进程环境变量**（ARGUS_GIT_USER / ARGUS_GIT_SECRET）读 —— 环境变量不会
//       出现在 argv 里（`ps` 只能看到 `git clone ...`），也不进 shell 命令行；
//     · 输出走 stdout 的协议行（`username=` / `password=`），由 git 自己读走，我们不写任何文件；
//     · 只在 git 真的需要凭据时被调用一次，进程退出后环境即消失。
//
// 另加一道「目的校验」：git 会把请求的目标 host 通过 stdin 的 `host=` 行传进来。
// 我们和 ARGUS_GIT_HOST（父进程已经校验过「该仓库地址属于这个实例」）比对，
// 不一致就**什么都不输出** —— 这样即使 git 因为重定向 / 子模块 / insteadOf 改写
// 去连别的服务器，也拿不到我们的凭据。
//
// 本文件必须保持零依赖、零 IO、不读配置文件、不读磁盘：
// 它唯一的输入是环境变量与 stdin，唯一的输出是 stdout。
'use strict';

const MAX_STDIN = 64 * 1024;   // git 送的协议行最多几十字节；设个上限防异常输入
const CONTROL_RE = /[\u0000-\u001f\u007f]/;   // 协议行不能含换行等控制字符（防协议注入）

/**
 * 从 stdin 里取某个键的值（git credential 协议：`key=value\n`，空行结束）。
 * @param {string} text
 * @param {string} key
 * @returns {string}
 */
function fieldOf(text, key) {
  const re = new RegExp('^' + key + '=(.*)$', 'm');
  const m = re.exec(String(text || ''));
  return m ? String(m[1]).trim() : '';
}

/**
 * 主流程。任何异常都必须「静默退出 0 且不输出凭据」——
 * 抛出去会让 git 打印 helper 崩溃的堆栈，既不安全也不可读。
 * @returns {number} 进程退出码
 */
function main() {
  const action = String(process.argv[2] || '').trim();
  // store / erase：我们从不落盘，所以这两个动作是空操作（也不能失败，否则 git 会报警告）
  if (action !== 'get') return 0;

  const user = String(process.env.ARGUS_GIT_USER || '');
  const secret = String(process.env.ARGUS_GIT_SECRET || '');
  if (!user || !secret) return 0;                     // 没给凭据：什么都不输出，git 自己失败
  if (CONTROL_RE.test(user) || CONTROL_RE.test(secret)) return 0;   // 坏字符：拒绝输出（防协议注入）

  let buf = '';
  let closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    const host = fieldOf(buf, 'host');
    const wantHost = String(process.env.ARGUS_GIT_HOST || '').trim();
    // 目的校验：父进程说过「只对这台 host 发凭据」。对不上就闭嘴。
    const allowed = !(wantHost && host && host.toLowerCase() !== wantHost.toLowerCase());
    const payload = allowed ? ('username=' + user + '\npassword=' + secret + '\n') : '';
    if (!payload) { process.exit(0); return; }
    // 用回调确认写完再退出：直接 process.exit 可能截断管道里的输出
    process.stdout.write(payload, () => process.exit(0));
  };

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => {
    if (buf.length < MAX_STDIN) buf += String(d);
  });
  process.stdin.on('end', finish);
  // git 一般会 close stdin；万一没有，200ms 后按已有内容作答，避免把 clone 挂住
  const t = setTimeout(finish, 200);
  if (t.unref) t.unref();
  return 0;
}

try {
  process.exitCode = main();
} catch (e) {
  // 兜底：helper 出任何问题都不许把秘密或堆栈打到 stderr（stderr 会被 git 转述进日志）
  process.exitCode = 0;
}
