/**
 * latency-proof.js — measure the SAME CDP calls from wherever this runs.
 *
 * Run it on the Linux host (through the SSH tunnel) and again on the Windows
 * box (localhost, no tunnel) to quantify how much of snapshot latency is
 * transport rather than browser work.
 *
 * No dependencies: raw WebSocket over the CDP protocol, so it can be dropped
 * onto a machine that has Node but not this repo's node_modules.
 */
const http = require('http');
const crypto = require('crypto');
const net = require('net');

const ENDPOINT = process.env.DW_CDP || 'http://127.0.0.1:55637';
const { hostname, port } = new URL(ENDPOINT);

function getJSON(path) {
  return new Promise((resolve, reject) => {
    http.get({ hostname, port, path, timeout: 10000 }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

/** Minimal WebSocket client (RFC6455) — avoids needing the ws package. */
class MiniWS {
  constructor(url) {
    this.url = new URL(url);
    this.sock = null;
    this.buf = Buffer.alloc(0);
    this.handlers = new Map();
    this.nextId = 1;
    this.pending = new Map();
  }

  connect() {
    return new Promise((resolve, reject) => {
      const key = crypto.randomBytes(16).toString('base64');
      this.sock = net.connect(+this.url.port, this.url.hostname, () => {
        const req =
          `GET ${this.url.pathname} HTTP/1.1\r\n` +
          `Host: ${this.url.host}\r\n` +
          `Upgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`;
        this.sock.write(req);
      });
      let handshakeDone = false;
      this.sock.on('data', (chunk) => {
        if (!handshakeDone) {
          const s = chunk.toString('binary');
          const i = s.indexOf('\r\n\r\n');
          if (i >= 0) {
            handshakeDone = true;
            const rest = chunk.slice(i + 4);
            if (rest.length) this._onBytes(rest);
            resolve();
          }
          return;
        }
        this._onBytes(chunk);
      });
      this.sock.on('error', reject);
    });
  }

  _onBytes(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (this.buf.length >= 2) {
      const b1 = this.buf[1];
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); off = 10; }
      if (this.buf.length < off + len) return;
      const payload = this.buf.slice(off, off + len).toString('utf8');
      this.buf = this.buf.slice(off + len);
      try {
        const msg = JSON.parse(payload);
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, t0 } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          resolve({ msg, ms: Number(process.hrtime.bigint() - t0) / 1e6, bytes: payload.length });
        }
      } catch (_) { /* fragmented/binary — ignore for this probe */ }
    }
  }

  send(method, params = {}) {
    const id = this.nextId++;
    const body = JSON.stringify({ id, method, params });
    const payload = Buffer.from(body, 'utf8');
    const mask = crypto.randomBytes(4);
    const masked = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];

    let header;
    if (payload.length < 126) header = Buffer.from([0x81, 0x80 | payload.length]);
    else if (payload.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x81; header[1] = 0x80 | 126; header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x81; header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    const t0 = process.hrtime.bigint();
    const p = new Promise((resolve) => this.pending.set(id, { resolve, t0 }));
    this.sock.write(Buffer.concat([header, mask, masked]));
    return p;
  }

  close() { try { this.sock.destroy(); } catch (_) {} }
}

(async () => {
  const where = process.env.DW_WHERE || 'unknown';
  const list = await getJSON('/json/list');
  const page = list.find((t) => t.type === 'page');
  if (!page) throw new Error('no page target');

  const ws = new MiniWS(page.webSocketDebuggerUrl);
  await ws.connect();

  await ws.send('Page.enable');
  await ws.send('DOM.enable');
  await ws.send('Accessibility.enable');

  await ws.send('Page.navigate', { url: 'https://en.wikipedia.org/wiki/Web_scraping' });
  await new Promise((r) => setTimeout(r, 6000));

  const N = 5;
  const acc = { ax: [], ds: [], lm: [], seq: [], par: [] };
  let axBytes = 0, dsBytes = 0;

  for (let i = 0; i < N; i++) {
    // sequential (current behaviour)
    const s0 = process.hrtime.bigint();
    const a = await ws.send('Accessibility.getFullAXTree');
    const b = await ws.send('DOMSnapshot.captureSnapshot', { computedStyles: [], includeDOMRects: true });
    const c = await ws.send('Page.getLayoutMetrics');
    const s1 = process.hrtime.bigint();
    acc.ax.push(a.ms); acc.ds.push(b.ms); acc.lm.push(c.ms);
    acc.seq.push(Number(s1 - s0) / 1e6);
    axBytes = a.bytes; dsBytes = b.bytes;

    // parallel (proposed)
    const p0 = process.hrtime.bigint();
    await Promise.all([
      ws.send('Accessibility.getFullAXTree'),
      ws.send('DOMSnapshot.captureSnapshot', { computedStyles: [], includeDOMRects: true }),
      ws.send('Page.getLayoutMetrics'),
    ]);
    const p1 = process.hrtime.bigint();
    acc.par.push(Number(p1 - p0) / 1e6);
  }

  const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const out = {
    where,
    endpoint: ENDPOINT,
    axTreeMs: +avg(acc.ax).toFixed(1),
    domSnapshotMs: +avg(acc.ds).toFixed(1),
    layoutMetricsMs: +avg(acc.lm).toFixed(1),
    sequentialTotalMs: +avg(acc.seq).toFixed(1),
    parallelTotalMs: +avg(acc.par).toFixed(1),
    speedup: +(avg(acc.seq) / avg(acc.par)).toFixed(2),
    axKB: Math.round(axBytes / 1024),
    dsKB: Math.round(dsBytes / 1024),
  };
  console.log('RESULT ' + JSON.stringify(out));
  ws.close();
  process.exit(0);
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
