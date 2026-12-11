// 只在回环临时端口监听。连接、证书和账号全部属于测试。
'use strict';
const fs = require('node:fs');
const net = require('node:net');
const tls = require('node:tls');
const path = require('node:path');
const { once } = require('node:events');
const cert = fs.readFileSync(path.join(__dirname, 'fixtures/smtp-loopback-cert.pem'));
const key = fs.readFileSync(path.join(__dirname, 'fixtures/smtp-loopback-key.pem'));

async function fakeSmtp(options = {}) {
  const sessions = [], sockets = new Set();
  function session(socket) {
    const log = { commands: [], messages: [] };
    sessions.push(log);
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    let body = null, challenge = 0;
    function attach(conn) {
      let buffer = '';
      const reply = line => conn.write(line + '\r\n');
      function command(line) {
        if (body !== null) {
          if (line !== '.') { body.push(line); return; }
          log.messages.push(body.join('\r\n'));
          body = null;
          if (options.loseReceipt) return conn.destroy();
          return reply(options.dataReply || '250 queued');
        }
        log.commands.push(line);
        if (line === 'EHLO argus.local') {
          reply('250-loopback');
          if (options.starttls && !conn.encrypted) reply('250-STARTTLS');
          return reply('250 AUTH ' + (options.auth || 'PLAIN'));
        }
        if (line === 'STARTTLS' && options.starttls && !conn.encrypted) {
          conn.off('data', data);
          reply('220 start TLS');
          return attach(new tls.TLSSocket(conn, { isServer: true, secureContext: tls.createSecureContext({ key, cert }) }));
        }
        if (line.startsWith('AUTH PLAIN ')) return reply(options.authReply || '235 OK');
        if (line === 'AUTH LOGIN') { challenge = 1; return reply('334 VXNlcm5hbWU6'); }
        if (challenge === 1) { challenge++; return reply('334 UGFzc3dvcmQ6'); }
        if (challenge === 2) { challenge = 0; return reply(options.authReply || '235 OK'); }
        if (line.startsWith('MAIL FROM:')) return reply('250 OK');
        if (line.startsWith('RCPT TO:')) return reply(options.deny?.some(a => line.includes('<' + a + '>')) ? '550 private diagnostic' : '250 OK');
        if (line === 'DATA') { body = []; return reply('354 message'); }
        if (line === 'QUIT') return options.loseQuit ? conn.destroy() : conn.end('221 bye\r\n');
        reply('500 unexpected');
      }
      function data(bytes) {
        buffer += bytes.toString();
        let end;
        while ((end = buffer.indexOf('\r\n')) >= 0) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          command(line);
        }
      }
      conn.on('data', data);
      // 证书拒绝等用例的对端会中断握手。
      conn.on('error', e => { log.socketError = e.code; });
    }
    attach(socket);
    if (!options.stall) socket.write('220 loopback\r\n');
  }
  const server = options.implicit ? tls.createServer({ key, cert }, session) : net.createServer(session);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { sessions, port: server.address().port, cert, async close() {
    for (const s of sockets) s.destroy();
    await new Promise(resolve => server.close(resolve));
  }};
}
module.exports = { fakeSmtp };
