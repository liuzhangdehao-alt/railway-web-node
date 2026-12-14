const http = require('http');
const crypto = require('crypto');
const net = require('net');
const dgram = require('dgram');

const UUID = (process.env.UUID || 'a7c9e2b4-8f31-4d6a-b5e0-9c1f2a3d4e5f').toLowerCase();
const UUID_BYTES = Buffer.from(UUID.replace(/-/g, ''), 'hex');
const PORT = 8080;

function makeLink(host, name) {
  return 'vless://' + UUID + '@' + host + ':443?encryption=none&security=tls&sni=' + host +
    '&fp=chrome&type=ws&host=' + host + '&path=%2Fws#' + encodeURIComponent(name);
}

const server = http.createServer((req, res) => {
  let pathname = '/';
  try { pathname = new URL(req.url, 'http://localhost').pathname; } catch (e) {}
  if (pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ok');
    return;
  }
  if (pathname === '/sub') {
    const self = (req.headers.host || '').split(':')[0];
    const usHost = process.env.US_HOST || self;
    const sgHost = process.env.SG_HOST || self;
    const links = [makeLink(usHost, '美国节点'), makeLink(sgHost, '新加坡节点')];
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(Buffer.from(links.join('\n'), 'utf8').toString('base64'));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

function sendFrame(socket, opcode, payload) {
  if (socket.destroyed) return;
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode;
  socket.write(Buffer.concat([header, payload]));
}

function parseVless(buf) {
  if (buf.length < 18) return null;
  const version = buf[0];
  if (!buf.subarray(1, 17).equals(UUID_BYTES)) return false;
  const addonLen = buf[17];
  let off = 18 + addonLen;
  if (buf.length < off + 4) return null;
  const command = buf[off];
  const port = buf.readUInt16BE(off + 1);
  const atyp = buf[off + 3];
  off += 4;
  let host = '';
  if (atyp === 1) {
    if (buf.length < off + 4) return null;
    host = Array.from(buf.subarray(off, off + 4)).join('.');
    off += 4;
  } else if (atyp === 2) {
    if (buf.length < off + 1) return null;
    const len = buf[off];
    if (buf.length < off + 1 + len) return null;
    host = buf.subarray(off + 1, off + 1 + len).toString('utf8');
    off += 1 + len;
  } else if (atyp === 3) {
    if (buf.length < off + 16) return null;
    const parts = [];
    for (let i = 0; i < 16; i += 2) parts.push(buf.readUInt16BE(off + i).toString(16));
    host = parts.join(':');
    off += 16;
  } else {
    return false;
  }
  if (command !== 1 && command !== 2) return false;
  return { version, command, port, host, rest: buf.subarray(off) };
}

server.on('upgrade', (req, socket, head) => {
  let pathname = '/';
  try { pathname = new URL(req.url, 'http://localhost').pathname; } catch (e) {}
  const key = req.headers['sec-websocket-key'];
  if (pathname !== '/ws' || !key) { socket.destroy(); return; }
  const accept = crypto.createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  const protocol = (req.headers['sec-websocket-protocol'] || '').split(',')[0].trim();
  let response = 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n' +
    'Connection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n';
  if (protocol) response += 'Sec-WebSocket-Protocol: ' + protocol + '\r\n';
  response += '\r\n';
  socket.write(response);
  socket.setNoDelay(true);

  let buffer = Buffer.alloc(0);
  let fragments = [];
  let fragmentOpcode = 2;
  let headerBuf = Buffer.alloc(0);
  let established = false;
  let tcp = null;
  let udp = null;
  let udpBuf = Buffer.alloc(0);
  let udpTarget = null;
  let closed = false;

  const pingTimer = setInterval(() => sendFrame(socket, 9, Buffer.alloc(0)), 30000);
  function cleanup() {
    if (closed) return;
    closed = true;
    clearInterval(pingTimer);
    if (tcp) tcp.destroy();
    if (udp) { try { udp.close(); } catch (e) {} }
  }
  socket.on('close', cleanup);
  socket.on('error', cleanup);

  function handleUdpData(data) {
    udpBuf = Buffer.concat([udpBuf, data]);
    while (udpBuf.length >= 2) {
      const len = udpBuf.readUInt16BE(0);
      if (udpBuf.length < 2 + len) break;
      const packet = udpBuf.subarray(2, 2 + len);
      udpBuf = udpBuf.subarray(2 + len);
      if (udp && udpTarget) udp.send(packet, udpTarget.port, udpTarget.host, () => {});
    }
  }

  function handleMessage(data) {
    if (established) {
      if (tcp && !tcp.destroyed) tcp.write(data);
      else if (udp) handleUdpData(data);
      return;
    }
    headerBuf = Buffer.concat([headerBuf, data]);
    const parsed = parseVless(headerBuf);
    if (parsed === null) return;
    if (parsed === false) { cleanup(); socket.destroy(); return; }
    established = true;
    sendFrame(socket, 2, Buffer.from([parsed.version, 0]));
    if (parsed.command === 1) {
      tcp = net.connect(parsed.port, parsed.host, () => {
        if (parsed.rest.length) tcp.write(parsed.rest);
      });
      tcp.setNoDelay(true);
      tcp.on('data', (chunk) => sendFrame(socket, 2, chunk));
      tcp.on('end', () => { sendFrame(socket, 8, Buffer.alloc(0)); socket.end(); });
      tcp.on('error', () => { sendFrame(socket, 8, Buffer.alloc(0)); socket.destroy(); });
    } else {
      udpTarget = { host: parsed.host, port: parsed.port };
      udp = dgram.createSocket('udp4');
      udp.on('message', (msg) => {
        const headBuf = Buffer.alloc(2);
        headBuf.writeUInt16BE(msg.length, 0);
        sendFrame(socket, 2, Buffer.concat([headBuf, msg]));
      });
      udp.on('error', () => {});
      if (parsed.rest.length) handleUdpData(parsed.rest);
    }
  }

  if (protocol) {
    try {
      const early = Buffer.from(protocol.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
      if (early.length > 17 && early.subarray(1, 17).equals(UUID_BYTES)) handleMessage(early);
    } catch (e) {}
  }

  function processBuffer() {
    while (true) {
      if (buffer.length < 2) return;
      const fin = (buffer[0] & 0x80) !== 0;
      const opcode = buffer[0] & 0x0f;
      const masked = (buffer[1] & 0x80) !== 0;
      let len = buffer[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buffer.length < off + 2) return;
        len = buffer.readUInt16BE(off); off += 2;
      } else if (len === 127) {
        if (buffer.length < off + 8) return;
        len = Number(buffer.readBigUInt64BE(off)); off += 8;
      }
      let mask = null;
      if (masked) {
        if (buffer.length < off + 4) return;
        mask = buffer.subarray(off, off + 4); off += 4;
      }
      if (buffer.length < off + len) return;
      let payload = Buffer.from(buffer.subarray(off, off + len));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      buffer = buffer.subarray(off + len);
      if (opcode === 8) { sendFrame(socket, 8, Buffer.alloc(0)); cleanup(); socket.end(); return; }
      if (opcode === 9) { sendFrame(socket, 10, payload); continue; }
      if (opcode === 10) continue;
      if (opcode === 0) {
        fragments.push(payload);
      } else {
        fragmentOpcode = opcode;
        fragments = [payload];
      }
      if (fin) {
        const message = Buffer.concat(fragments);
        fragments = [];
        handleMessage(message);
      }
    }
  }

  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    processBuffer();
  });
  if (head && head.length) { buffer = Buffer.concat([buffer, head]); processBuffer(); }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('listening on ' + PORT);
});
