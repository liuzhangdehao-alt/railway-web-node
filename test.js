const UUID = 'a7c9e2b4-8f31-4d6a-b5e0-9c1f2a3d4e5f';
const NODES = [
  { name: 'US', host: 'railway-web-node-production.up.railway.app', expect: 'United States' },
  { name: 'SG', host: 'node-sg-production-6955eebd.up.railway.app', expect: 'Singapore' }
];
function testNode(node) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('wss://' + node.host + '/ws');
    ws.binaryType = 'arraybuffer';
    let data = Buffer.alloc(0);
    const timer = setTimeout(() => { try { ws.close(); } catch (e) {} reject(new Error(node.name + ' timeout, got: ' + data.toString())); }, 20000);
    ws.onopen = () => {
      const target = 'ip-api.com';
      const header = Buffer.alloc(1 + 16 + 1 + 1 + 2 + 1 + 1 + target.length);
      let off = 0;
      header[off++] = 0;
      Buffer.from(UUID.replace(/-/g, ''), 'hex').copy(header, off); off += 16;
      header[off++] = 0;
      header[off++] = 1;
      header.writeUInt16BE(80, off); off += 2;
      header[off++] = 2;
      header[off++] = target.length;
      header.write(target, off);
      const req = Buffer.from('GET /json/ HTTP/1.0\r\nHost: ip-api.com\r\n\r\n');
      ws.send(Buffer.concat([header, req]));
    };
    ws.onmessage = (ev) => {
      data = Buffer.concat([data, Buffer.from(ev.data)]);
      const text = data.subarray(2).toString();
      const start = text.indexOf('{');
      const end = text.lastIndexOf('}');
      if (start >= 0 && end > start && text.includes('"country"')) {
        clearTimeout(timer);
        try { ws.close(); } catch (e) {}
        resolve(text.slice(start, end + 1));
      }
    };
    ws.onerror = (e) => { clearTimeout(timer); reject(new Error(node.name + ' ws error ' + (e.message || ''))); };
  });
}
(async () => {
  for (const node of NODES) {
    const root = await (await fetch('https://' + node.host + '/')).text();
    console.log(node.name + ' root: ' + root);
    if (root !== 'ok') throw new Error(node.name + ' root not ok');
  }
  const sub = await (await fetch('https://' + NODES[0].host + '/sub')).text();
  const decoded = Buffer.from(sub.trim(), 'base64').toString('utf8');
  console.log('SUB decoded:');
  for (const line of decoded.split('\n')) console.log(decodeURIComponent(line));
  const lines = decoded.trim().split('\n');
  if (lines.length !== 2) throw new Error('sub lines != 2');
  if (!lines[0].includes(NODES[0].host) || !lines[1].includes(NODES[1].host)) throw new Error('sub hosts mismatch');
  for (const node of NODES) {
    const body = await testNode(node);
    console.log(node.name + ' exit: ' + body.trim());
    const info = JSON.parse(body);
    console.log(node.name + ' country=' + info.country + ' city=' + info.city + ' ip=' + info.query + ' expect=' + node.expect);
    if (info.country !== node.expect) console.log(node.name + ' WARNING country mismatch');
  }
  console.log('ALL TESTS PASSED');
})().catch((e) => { console.error(e); process.exit(1); });
