// gitlab/secretCrypto.js —— 落盘凭据的「信封加密」（AES-256-GCM）
//
// 为什么需要它：GitLab 实例记录里有两类东西一旦被读到就等于拿到了权限 ——
//   ① API 访问令牌（能读全部私有仓库、能往 MR 写评论）；
//   ② 拉代码用的账号密码（用户提的需求，密码往往和 GitLab 登录口令是同一个）。
// 此前它们是以**明文**躺在 data/meta/gitlabInstance.*.json 里的（任何人拿到一份备份、
// 一次误传的日志包、一次目录权限配错，就直接拿到了这些凭据）。这个模块把这两类字段
// 换成「密文信封」，明文只在进程内存里存在。
//
// 三条硬约束（都是安全要求，不是风格问题）：
//   1. **主密钥与密文绝不放在同一处**：主密钥来自启动环境变量（ARGUS_SECRET_KEY /
//      ARGUS_SECRET_KEY_FILE）或数据目录下的独立密钥文件 gitlab-secrets.key（0600），
//      **绝不**写进实例 JSON、绝不硬编码、绝不拿 webhookSecret 当主密钥
//      （那个值会显示在面板上，等于公开）。
//   2. **AAD 绑定「哪个实例、哪个字段、哪个地址」**：密文被挪到另一条实例、挪到别的字段、
//      或实例地址被改成别人的服务器，解密都会失败 —— 而不是「解出来了、拿别人的密码去连」。
//   3. **解密失败必须拒绝使用**：不回落明文、不回落宿主凭据、不静默成空串后继续跑。
//      调用方据 code 给出可执行文案（见 gitlabInstanceStore 的 hydrate）。
//
// 密钥文件自动生成是刻意的取舍（这是一个零依赖的自托管产品）：
// 强制部署方必须手配环境变量，结果是「升级后要么功能不可用、要么数据丢失」；
// 自动生成的 0600 文件能挡住「备份/导出/日志泄漏」这一类真实事故。它挡不住
// 「整机被读」—— 那种情况下环境变量也一起被读，属同级别。要更强的隔离就配 ARGUS_SECRET_KEY。
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ENVELOPE_VERSION = 1;
const ALGO = 'aes-256-gcm';
const KEY_BYTES = 32;          // AES-256
const IV_BYTES = 12;           // GCM 推荐 96 bit
const TAG_BYTES = 16;          // GCM 认证标签固定 16 字节
const KEY_FILE_NAME = 'gitlab-secrets.key';
const ENV_KEY = 'ARGUS_SECRET_KEY';
const ENV_KEY_FILE = 'ARGUS_SECRET_KEY_FILE';
const AAD_PREFIX = 'argus-git-cred|v1';
const MAX_PLAINTEXT = 8 * 1024;   // 令牌/密码不会这么长；超了直接拒，避免被当成通用加密器

/** 加密/解密类错误（带 code，供上层分型给文案；message 里绝不含明文） */
class SecretCryptoError extends Error {
  /**
   * @param {string} code KEY_MISSING | KEY_INVALID | KEY_MISMATCH | ENVELOPE_BAD | AUTH_FAILED | TOO_LONG
   * @param {string} message 中文整句（可直接显示给运维）
   */
  constructor(code, message) {
    super(message);
    this.name = 'SecretCryptoError';
    this.code = code;
    this.status = 500;
  }
}

function str(v) { return String(v == null ? '' : v).trim(); }

/**
 * 地址规范化（**AAD 的一部分，必须稳定**）：
 * 小写化 scheme/host、去掉默认端口、去掉尾部斜杠。同一个实例只要写法不同就解不开密文 ——
 * 这正是我们要的：地址变了 = 换了一台服务器 = 旧凭据不该再用。
 * @param {string} v
 * @returns {string} 规范化结果；无法解析时返回去尾斜杠的原串（宁可稳定也不要抛）
 */
function canonicalBaseUrl(v) {
  const s = str(v).replace(/\/+$/, '');
  if (!s) return '';
  let u;
  try { u = new URL(s); } catch (e) { return s; }
  const scheme = u.protocol.toLowerCase().replace(/:$/, '');
  const host = u.hostname.toLowerCase();
  const port = u.port;
  const isDefaultPort = (scheme === 'http' && port === '80') || (scheme === 'https' && port === '443');
  const hostPort = port && !isDefaultPort ? host + ':' + port : host;
  const pathName = u.pathname.replace(/\/+$/, '');
  return scheme + '://' + hostPort + pathName;
}

/**
 * 组装 AAD 文本。字段顺序与分隔符**不可随意改**（改了等于让所有存量密文失效）。
 * @param {{instanceId:string, field:string, baseUrl:string}} parts
 * @returns {string}
 */
function aadText(parts) {
  const p = parts || {};
  return [AAD_PREFIX, str(p.instanceId), str(p.field), canonicalBaseUrl(p.baseUrl)].join('|');
}

/** 主密钥指纹（也用于判断「这把密文是不是我这把钥匙加的」）。不含密钥本身，可安全落盘。 */
function keyIdOf(key) {
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
}

/**
 * 把「密钥材料」解析成 32 字节 Buffer。接受 hex(64) / base64(44) / 恰好 32 字节的原文。
 * @param {Buffer|string} raw
 * @returns {Buffer|null} 解析不出来 → null（**不抛**：调用方按「没有主密钥」处理）
 */
function toKeyBuffer(raw) {
  if (Buffer.isBuffer(raw)) return raw.length === KEY_BYTES ? Buffer.from(raw) : null;
  const s = str(raw);
  if (!s) return null;
  if (/^[0-9a-fA-F]{64}$/.test(s)) return Buffer.from(s, 'hex');
  // base64 形态：长度 44（含 = 填充）且能还原成 32 字节
  if (/^[A-Za-z0-9+/=_-]{43,44}$/.test(s)) {
    const b = Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (b.length === KEY_BYTES) return b;
  }
  if (Buffer.byteLength(s, 'utf8') === KEY_BYTES) return Buffer.from(s, 'utf8');
  return null;
}

/** 读密钥文件内容（允许 # 注释与空行，取第一段有效内容） */
function readKeyFile(file) {
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split('\n')) {
    const one = line.replace(/#.*$/, '').trim();
    if (one) return one;
  }
  return '';
}

/**
 * 加载主密钥。
 * 顺序：环境变量 → 环境变量指定的文件 → 数据目录下的 gitlab-secrets.key（不存在则生成）。
 * @param {object} [opts]
 *   dataDir —— 数据目录（缺省则不落盘，只在 env 里找）
 *   env     —— 进程环境（测试可注入）
 *   create  —— 是否允许自动生成密钥文件（默认 true）
 *   log     —— (level, msg) => void
 * @returns {{key:Buffer, keyId:string, source:string}|null} 拿不到 → null（调用方降级/拒绝）
 */
function loadKeyMaterial(opts) {
  const o = opts || {};
  const env = o.env || process.env;
  const log = typeof o.log === 'function' ? o.log : () => {};

  const fromEnv = toKeyBuffer(env[ENV_KEY]);
  if (fromEnv) return { key: fromEnv, keyId: keyIdOf(fromEnv), source: 'env' };

  const keyFileFromEnv = str(env[ENV_KEY_FILE]);
  if (keyFileFromEnv) {
    try {
      const b = toKeyBuffer(readKeyFile(keyFileFromEnv));
      if (b) return { key: b, keyId: keyIdOf(b), source: 'env-file' };
      log('warn', `密钥文件 ${keyFileFromEnv} 的内容不是 32 字节密钥（hex 64 位或 base64 44 位）：已忽略`);
      return null;
    } catch (e) {
      log('warn', `读取密钥文件失败（${keyFileFromEnv}）：` + (e && e.message));
      return null;
    }
  }

  const dataDir = str(o.dataDir);
  if (!dataDir) return null;
  const file = path.join(dataDir, KEY_FILE_NAME);
  try {
    if (fs.existsSync(file)) {
      const b = toKeyBuffer(readKeyFile(file));
      if (b) return { key: b, keyId: keyIdOf(b), source: 'file' };
      log('warn', `密钥文件 ${file} 内容不是 32 字节密钥：本次无法加解密凭据（请检查或删除它后重启）`);
      return null;
    }
    if (o.create === false) return null;
    // 首次启动：生成一把并落盘。0600 —— 只有运行本服务的账号能读。
    const key = crypto.randomBytes(KEY_BYTES);
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file, key.toString('hex') + '\n', { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(file, 0o600);
    } catch (e) {
      // 安全，不是风格：权限没设上 = 同机的其它账号能读到主密钥，已存的令牌/密码全部可解。
      // 但也不能因此让首次启动失败（那等于产品直接不可用），所以留痕 + 给出可执行的补救动作。
      log('warn', `未能把主密钥文件权限设为 0600（${(e && e.message) || '未知原因'}）：` +
        `同机的其他账号可能读到它，已保存的令牌/密码因此可能被解密。` +
        `请手动执行 chmod 600 把 ${file} 收紧，或改用环境变量 ARGUS_SECRET_KEY 提供主密钥（不落盘）。`);
      /* silent-ok: 已在上面 log.warn 明确记录；Windows 上 chmod 语义有限，不能因此让首次启动失败 */
    }
    log('info', `已生成凭据加密主密钥：${file}（请随数据目录一起备份；换机器时必须带上它，否则已保存的令牌/密码将无法解密）`);
    return { key, keyId: keyIdOf(key), source: 'file-new' };
  } catch (e) {
    log('warn', '准备凭据加密主密钥失败：' + (e && e.message));
    return null;
  }
}

/**
 * 创建加解密器。
 * @param {object} [opts]
 *   key     —— Buffer(32) / hex / base64（也可先 loadKeyMaterial 再传 key）
 *   keyId   —— 覆盖默认指纹（一般不用）
 *   log     —— (level, msg) => void
 * @returns {{available:boolean, keyId:string, version:number,
 *            encrypt:Function, decrypt:Function, isEnvelope:Function, aadText:Function,
 *            canonicalBaseUrl:Function}}
 */
function createSecretCrypto(opts) {
  const o = opts || {};
  const log = typeof o.log === 'function' ? o.log : () => {};
  const key = toKeyBuffer(o.key);
  const keyId = str(o.keyId) || (key ? keyIdOf(key) : '');
  const available = !!key;

  /**
   * 加密。
   * @param {string} plaintext
   * @param {{instanceId:string, field:string, baseUrl:string}} aadParts
   * @returns {{v:number, keyId:string, iv:string, ct:string, tag:string}}
   * @throws {SecretCryptoError}
   */
  function encrypt(plaintext, aadParts) {
    if (!available) throw new SecretCryptoError('KEY_MISSING', '服务端没有可用的主密钥，无法加密凭据');
    const text = String(plaintext == null ? '' : plaintext);
    if (!text) throw new SecretCryptoError('ENVELOPE_BAD', '不能加密空内容');
    if (Buffer.byteLength(text, 'utf8') > MAX_PLAINTEXT) {
      throw new SecretCryptoError('TOO_LONG', '凭据过长（上限 ' + MAX_PLAINTEXT + ' 字节）');
    }
    const iv = crypto.randomBytes(IV_BYTES);        // 每次随机 12 字节 IV（GCM 复用 IV = 灾难）
    const cipher = crypto.createCipheriv(ALGO, key, iv);
    cipher.setAAD(Buffer.from(aadText(aadParts), 'utf8'));
    const ct = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      v: ENVELOPE_VERSION,
      keyId,
      iv: iv.toString('base64'),
      ct: ct.toString('base64'),
      tag: tag.toString('base64')
    };
  }

  /**
   * 解密。任何异常都抛 SecretCryptoError（**绝不返回明文兜底值**）。
   * @param {object} envelope
   * @param {{instanceId:string, field:string, baseUrl:string}} aadParts
   * @returns {string}
   * @throws {SecretCryptoError} KEY_MISSING | ENVELOPE_BAD | KEY_MISMATCH | AUTH_FAILED
   */
  function decrypt(envelope, aadParts) {
    const env = envelope || {};
    if (!env.iv || !env.ct || !env.tag) throw new SecretCryptoError('ENVELOPE_BAD', '密文格式不完整');
    if (!available) throw new SecretCryptoError('KEY_MISSING', '服务端没有可用的主密钥，无法解密凭据');
    if (str(env.keyId) && keyId && str(env.keyId) !== keyId) {
      // 指纹不匹配：不是这把钥匙加的密（换过机器 / 换过密钥）。给出可执行结论，不尝试别的钥匙。
      throw new SecretCryptoError('KEY_MISMATCH', '主密钥不匹配：这条凭据是用另一把主密钥加密的，请重新填写');
    }
    let iv, ct, tag;
    try {
      iv = Buffer.from(String(env.iv), 'base64');
      ct = Buffer.from(String(env.ct), 'base64');
      tag = Buffer.from(String(env.tag), 'base64');
    } catch (e) {
      throw new SecretCryptoError('ENVELOPE_BAD', '密文格式不合法');
    }
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new SecretCryptoError('ENVELOPE_BAD', '密文参数长度不合法');
    try {
      const d = crypto.createDecipheriv(ALGO, key, iv);
      d.setAAD(Buffer.from(aadText(aadParts), 'utf8'));
      d.setAuthTag(tag);
      return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
    } catch (e) {
      // GCM 认证失败 = 密文被改过，或 AAD 对不上（实例 id / 字段名 / 地址变了）
      log('warn', '凭据解密失败（AAD 或密文不匹配）：' + (e && e.message));
      throw new SecretCryptoError('AUTH_FAILED', '凭据解密失败：密文与当前实例信息不匹配（可能改过服务地址或换过主密钥），请重新填写');
    }
  }

  /** 是不是一个信封对象（用于「明文老数据 vs 已加密新数据」的判别） */
  function isEnvelope(v) {
    return !!(v && typeof v === 'object' && v.iv && v.ct && v.tag);
  }

  return {
    available, keyId, version: ENVELOPE_VERSION,
    encrypt, decrypt, isEnvelope,
    aadText, canonicalBaseUrl,
    KEY_FILE_NAME, ENV_KEY, ENV_KEY_FILE
  };
}

module.exports = {
  ENVELOPE_VERSION, KEY_FILE_NAME, ENV_KEY, ENV_KEY_FILE, ALGO,
  SecretCryptoError,
  canonicalBaseUrl, aadText, keyIdOf, toKeyBuffer, loadKeyMaterial, createSecretCrypto
};
