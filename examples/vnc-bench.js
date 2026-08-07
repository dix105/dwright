/**
 * vnc-bench.js — measure real VNC framebuffer update latency.
 *
 * Speaks enough RFC6143 (RFB) to connect, request framebuffer updates, and time
 * how long each round trip takes with real screen content changing underneath.
 *
 * This is the number that actually matters when comparing VNC servers: how long
 * from "request a frame" to "pixels in hand", and how many bytes that costs.
 */
const net = require('net');

const HOST = process.env.VNC_HOST || '127.0.0.1';
const PORT = +(process.env.VNC_PORT || 5900);
const ROUNDS = +(process.env.ROUNDS || 12);

// RFB encodings, best-first. 16 = ZRLE, 7 = Tight, 5 = Hextile, 1 = CopyRect, 0 = Raw
const ENCODINGS = [16, 7, 5, 1, 0];
const ENC_NAMES = { 16: 'ZRLE', 7: 'Tight', 5: 'Hextile', 2: 'RRE', 1: 'CopyRect', 0: 'Raw' };

function connect() {
  return new Promise((resolve, reject) => {
    const sock = net.connect(PORT, HOST);
    sock.setNoDelay(true);
    let stage = 'version';
    let buf = Buffer.alloc(0);
    let width = 0, height = 0, name = '';

    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);

      if (stage === 'version') {
        if (buf.length < 12) return;
        const serverVersion = buf.slice(0, 12).toString().trim();
        buf = buf.slice(12);
        sock.write('RFB 003.008\n');
        stage = 'security';
        sock.serverVersion = serverVersion;
        return;
      }

      if (stage === 'security') {
        if (buf.length < 1) return;
        const n = buf[0];
        if (buf.length < 1 + n) return;
        const types = [...buf.slice(1, 1 + n)];
        buf = buf.slice(1 + n);
        if (!types.includes(1)) {
          reject(new Error('server requires auth (types: ' + types.join(',') + ')'));
          return;
        }
        sock.write(Buffer.from([1])); // None
        stage = 'securityResult';
        return;
      }

      if (stage === 'securityResult') {
        if (buf.length < 4) return;
        const ok = buf.readUInt32BE(0) === 0;
        buf = buf.slice(4);
        if (!ok) { reject(new Error('security handshake failed')); return; }
        sock.write(Buffer.from([1])); // ClientInit: shared
        stage = 'serverInit';
        return;
      }

      if (stage === 'serverInit') {
        if (buf.length < 24) return;
        width = buf.readUInt16BE(0);
        height = buf.readUInt16BE(2);
        const nameLen = buf.readUInt32BE(20);
        if (buf.length < 24 + nameLen) return;
        name = buf.slice(24, 24 + nameLen).toString();
        buf = buf.slice(24 + nameLen);
        stage = 'ready';
        sock.removeListener('data', onData);
        resolve({ sock, width, height, name, serverVersion: sock.serverVersion, leftover: buf });
        return;
      }
    };

    sock.on('data', onData);
    sock.on('error', reject);
    setTimeout(() => reject(new Error('handshake timeout')), 10000);
  });
}

(async () => {
  const { sock, width, height, name, serverVersion } = await connect();
  console.log(`server:   ${serverVersion}`);
  console.log(`desktop:  "${name}" ${width}x${height}`);

  // Announce supported encodings
  const encMsg = Buffer.alloc(4 + ENCODINGS.length * 4);
  encMsg.writeUInt8(2, 0);
  encMsg.writeUInt16BE(ENCODINGS.length, 2);
  ENCODINGS.forEach((e, i) => encMsg.writeInt32BE(e, 4 + i * 4));
  sock.write(encMsg);

  const requestUpdate = (incremental) => {
    const m = Buffer.alloc(10);
    m.writeUInt8(3, 0);
    m.writeUInt8(incremental ? 1 : 0, 1);
    m.writeUInt16BE(0, 2);
    m.writeUInt16BE(0, 4);
    m.writeUInt16BE(width, 6);
    m.writeUInt16BE(height, 8);
    sock.write(m);
  };

  // Time each framebuffer update round trip.
  const times = [];
  const sizes = [];
  const encodingsSeen = new Set();

  let bytesThisRound = 0;
  let pending = null;

  sock.on('data', (chunk) => {
    bytesThisRound += chunk.length;
    if (pending && chunk.length > 0) {
      // First byte of a FramebufferUpdate message is 0
      if (chunk[0] === 0 && chunk.length >= 4) {
        const nRects = chunk.readUInt16BE(2);
        // peek encoding of first rect if present
        if (chunk.length >= 20 && nRects > 0) {
          encodingsSeen.add(chunk.readInt32BE(16));
        }
      }
      const p = pending;
      pending = null;
      p.resolve();
    }
  });

  // NOTE: an incremental FramebufferUpdateRequest gets NO reply until pixels
  // actually change — the server holds it open. Benchmarking against a static
  // page therefore hangs forever. The caller must keep the screen changing
  // (see the scroll loop below) for these numbers to mean anything.
  const roundTrip = (incremental, timeoutMs = 3000) => new Promise((resolve) => {
    bytesThisRound = 0;
    const t0 = process.hrtime.bigint();
    let settled = false;

    const finish = (ok) => {
      if (settled) return;
      settled = true;
      pending = null;
      if (ok) {
        times.push(Number(process.hrtime.bigint() - t0) / 1e6);
        sizes.push(bytesThisRound);
      }
      resolve(ok);
    };

    pending = { resolve: () => finish(true) };
    requestUpdate(incremental);
    setTimeout(() => finish(false), timeoutMs);
  });

  // Full frame first
  await roundTrip(false);
  const fullMs = times[0], fullBytes = sizes[0];
  times.length = 0; sizes.length = 0;

  // Then incremental updates. Requires something on screen to be changing —
  // start the driver (examples/vnc-load.js) before running this.
  let timeouts = 0;
  for (let i = 0; i < ROUNDS; i++) {
    const ok = await roundTrip(true);
    if (!ok) timeouts += 1;
    await new Promise((r) => setTimeout(r, 60));
  }
  if (timeouts) console.log(`(${timeouts}/${ROUNDS} requests saw no screen change within the timeout)`);

  const valid = times.filter((t) => t > 0);
  const avg = valid.reduce((a, b) => a + b, 0) / (valid.length || 1);
  const sorted = [...valid].sort((a, b) => a - b);
  const p50 = sorted[Math.floor(sorted.length * 0.5)] || 0;
  const p95 = sorted[Math.floor(sorted.length * 0.95)] || 0;
  const totalBytes = sizes.reduce((a, b) => a + b, 0);

  console.log(`\nfull frame:      ${fullMs.toFixed(1)} ms, ${(fullBytes / 1024).toFixed(0)} KB`);
  console.log(`incremental x${valid.length}:`);
  console.log(`  avg            ${avg.toFixed(1)} ms`);
  console.log(`  p50            ${p50.toFixed(1)} ms`);
  console.log(`  p95            ${p95.toFixed(1)} ms`);
  console.log(`  bytes          ${(totalBytes / 1024).toFixed(1)} KB total, ${(totalBytes / valid.length / 1024).toFixed(1)} KB/update`);
  console.log(`  encodings used ${[...encodingsSeen].map((e) => ENC_NAMES[e] || e).join(', ') || 'n/a'}`);

  sock.destroy();
  process.exit(0);
})().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
