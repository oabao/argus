// 一次 SMTP 事务。仅 DATA 结束后的 250 表示接收；RCPT 成功尚不能记为已发送。
'use strict';
const net = require('node:net');
const tls = require('node:tls');
const { randomUUID } = require('node:crypto');

const domain = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const atom = /^[a-z0-9!#$%&'*+\/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+\/=?^_`{|}~-]+)*$/i;
function mailbox(address) {
  if (typeof address !== 'string' || address.length > 254 || /[\s\x00-\x1f\x7f]/.test(address)) return false;
  const parts = address.split('@');
  return parts.length === 2 && parts[0].length <= 64 && atom.test(parts[0]) && parts[1].includes('.') && domain.test(parts[1]);
}
function recipients(to) {
  if (!Array.isArray(to) || !to.length || to.length > 20 || !to.every(mailbox)) {
    throw Object.assign(new Error('请填写 1–20 个合法邮箱地址'), { status: 400 });
  }
  // 本地部分可能区分大小写。域名大小写不影响邮箱身份。
  return [...new Set(to.map(address => {
    const [local, host] = address.split('@');
    return local + '@' + host.toLowerCase();
  }))];
}
function sender(from) {
  if (typeof from !== 'string' || /[\x00-\x1f\x7f]/.test(from) || from.length > 320) return null;
  if (mailbox(from)) return { address: from, label: '' };
  const parts = /^([^<>]+)\s*<([^<>]+)>$/.exec(from);
  return parts && mailbox(parts[2]) ? { address: parts[2], label: parts[1].trim() } : null;
}
function bool(value, fallback) {
  if (value === undefined) return fallback;
  if ([true, 'true'].includes(value)) return true;
  if ([false, 'false'].includes(value)) return false;
  return null;
}
function mailConfig(base, override, env = process.env) {
  const raw = { ...base, ...override };
  const port = typeof raw.port === 'number' || (typeof raw.port === 'string' && /^\d+$/.test(raw.port)) ? Number(raw.port) : NaN;
  return { enabled: bool(raw.enabled, false), host: raw.host ?? '', port,
    secure: bool(raw.secure, false), rejectUnauthorized: bool(raw.rejectUnauthorized, true),
    user: raw.user ?? '', pass: env.ARGUS_SMTP_PASS || raw.pass || '', from: raw.from ?? '' };
}
function configProblem(c) {
  if ([c.enabled, c.secure, c.rejectUnauthorized].some(x => typeof x !== 'boolean')) return 'SMTP 开关配置无效';
  if (typeof c.host !== 'string' || /\s/.test(c.host) || !(net.isIP(c.host) || domain.test(c.host))) return '请配置有效的 SMTP 主机';
  if (!Number.isInteger(c.port) || c.port < 1 || c.port > 65535) return '请配置有效的 SMTP 端口';
  if (!sender(c.from)) return '请配置有效的发件人';
  if (typeof c.user !== 'string' || typeof c.pass !== 'string' || /[\0\r\n]/.test(c.user + c.pass) ||
      Boolean(c.user) !== Boolean(c.pass)) return '请完整配置 SMTP 认证';
  return '';
}

function requireConfig(config) {
  const problem = config.enabled === false ? '评级邮件发送未启用' : configProblem(config);
  if (problem) throw Object.assign(new Error(problem), { status: 409 });
}

// MIME 编码后的每个 encoded-word 小于 75 个字符，折行只发生在码点之间。
function encodedWords(text) {
  const words = [];
  let chunk = '';
  for (const ch of text) {
    if (Buffer.byteLength(chunk + ch) > 42) { words.push(chunk); chunk = ''; }
    chunk += ch;
  }
  words.push(chunk);
  return words.map(w => '=?UTF-8?B?' + Buffer.from(w).toString('base64') + '?=').join('\r\n ');
}

function mimeMessage(from, mail, messageId) {
  const name = from.label ? encodedWords(from.label) + ' ' : '';
  const body = Buffer.from(mail.body.replace(/\r\n?|\n/g, '\r\n')).toString('base64');
  return ['From: ' + name + '<' + from.address + '>', 'To: undisclosed-recipients:;',
    'Date: ' + new Date().toUTCString(), 'Message-ID: ' + messageId, 'Subject: ' + encodedWords(mail.subject),
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64',
    '', (body.match(/.{1,76}/g) || []).join('\r\n'), '.'].join('\r\n') + '\r\n';
}

// 所有监听在写命令前安装。每次只等一个回复，拒绝错序、多余和超长响应。
function channel(socket) {
  let buffer = '', pending = null, failed = false;
  function fail() {
    failed = true;
    if (pending) { pending.reject(new Error('SMTP connection')); pending = null; }
  }
  function data(bytes) {
    buffer += bytes.toString('latin1');
    if (!pending || buffer.length > 65536) return fail();
    if (!buffer.endsWith('\r\n')) return;
    const lines = buffer.slice(0, -2).split('\r\n');
    const code = lines[0].slice(0, 3);
    if (!/^\d{3}$/.test(code) || lines.some(l => l.slice(0, 3) !== code) ||
        lines.slice(0, -1).some(l => l[3] !== '-')) return fail();
    const last = lines[lines.length - 1];
    if (last[3] === '-') return;
    if (last.length > 3 && last[3] !== ' ') return fail();
    const { resolve } = pending;
    pending = null;
    buffer = '';
    resolve({ code: Number(code), lines: lines.map(l => l.slice(4)) });
  }
  socket.on('data', data).on('error', fail).on('close', fail).on('end', fail);
  return {
    read(command) {
      return new Promise((resolve, reject) => {
        if (failed) return reject(new Error('SMTP connection'));
        pending = { resolve, reject };
        if (command !== undefined) socket.write(command);
      });
    },
    detach() {
      socket.off('data', data).off('error', fail).off('close', fail).off('end', fail);
    }
  };
}

async function sendMail(config, to, mail, { connect = net.connect, connectTLS = tls.connect, timeoutMs = 30000 } = {}) {
  config = mailConfig(config, {}, {});
  to = recipients(to);
  requireConfig(config);
  const { host, port, secure, user, pass, rejectUnauthorized } = config;
  const options = { host, port, rejectUnauthorized, ...(net.isIP(host) ? {} : { servername: host }) };
  const from = sender(config.from);
  const messageId = '<' + randomUUID() + '@' + from.address.split('@')[1].toLowerCase() + '>';
  const accepted = [], rejected = [];
  let stage = 'CONNECT', socket, io, awaitingReceipt = false, receipt;
  const timer = setTimeout(() => socket?.destroy(new Error('SMTP timeout')), timeoutMs);
  async function command(next, line, expected) {
    stage = next;
    const reply = await io.read(line === undefined ? undefined : line + '\r\n');
    if (reply.code !== expected) throw new Error('SMTP reply');
    return reply.lines;
  }
  try {
    socket = secure ? connectTLS(options) : connect({ host, port });
    io = channel(socket);
    await command('CONNECT', undefined, 220);
    let capabilities = await command('EHLO', 'EHLO argus.local', 250);
    let encrypted = secure;
    if (!secure && capabilities.some(l => /^STARTTLS(?:\s|$)/i.test(l))) {
      await command('STARTTLS', 'STARTTLS', 220);
      io.detach();
      socket = connectTLS({ ...options, socket });
      io = channel(socket);
      // TLSSocket 在握手完成前缓存写入，断线和超时均由 channel 处理。
      socket.once('secureConnect', () => { stage = 'EHLO'; });
      capabilities = await command('STARTTLS', 'EHLO argus.local', 250);
      encrypted = true;
    }
    if (user) {
      stage = 'AUTH';
      if (!encrypted) throw new Error('TLS required');
      const auth = capabilities.filter(l => /^AUTH[ =]/i.test(l)).flatMap(l => l.slice(5).toUpperCase().split(/\s+/));
      const b64 = s => Buffer.from(s).toString('base64');
      if (auth.includes('PLAIN')) {
        await command(stage, 'AUTH PLAIN ' + b64('\0' + user + '\0' + pass), 235);
      } else if (auth.includes('LOGIN')) {
        await command(stage, 'AUTH LOGIN', 334);
        await command(stage, b64(user), 334);
        await command(stage, b64(pass), 235);
      } else throw new Error('AUTH unsupported');
    }
    await command('MAIL', 'MAIL FROM:<' + from.address + '>', 250);
    stage = 'RCPT';
    for (const address of to) {
      const { code } = await io.read('RCPT TO:<' + address + '>\r\n');
      if ([250, 251, 252].includes(code)) accepted.push(address);
      else if (code >= 400 && code < 600 && code !== 421) rejected.push(address);
      else throw new Error('SMTP reply');
    }
    if (!accepted.length) throw new Error('SMTP recipients');
    await command('DATA', 'DATA', 354);
    stage = 'DATA-ACK';
    const message = mimeMessage(from, mail, messageId);
    awaitingReceipt = true;
    const reply = await io.read(message);
    if (reply.code >= 400 && reply.code < 600) awaitingReceipt = false;
    if (reply.code !== 250) throw new Error('SMTP receipt');
    awaitingReceipt = false;
    // 已取得最终回执，QUIT 的断线或超时不能撤销已交付结果。
    receipt = { ok: !rejected.length, accepted, rejected, messageId };
    await command('QUIT', 'QUIT', 221);
    return receipt;
  } catch {
    if (receipt) return receipt;
    throw Object.assign(new Error('SMTP ' + host + ':' + port + ' · ' + stage), {
      status: 502, stage, uncertain: awaitingReceipt ? accepted : []
    });
  } finally {
    clearTimeout(timer);
    socket?.destroy();
  }
}
module.exports = { sendMail, mailConfig, configProblem, requireConfig, recipients };
