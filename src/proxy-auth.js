/**
 * proxy-auth.js — local authenticating forward proxy.
 *
 * Chromium's --proxy-server flag cannot carry credentials, and the usual answer
 * (handle Fetch.authRequired over CDP) needs the Fetch domain plus request
 * interception. On a gated profile that path is fragile, so instead we run a
 * tiny local proxy that accepts unauthenticated connections from the browser and
 * injects Proxy-Authorization on the way out to the upstream mobile proxy.
 *
 * Handles both:
 *   - CONNECT tunnels (HTTPS) — the common case
 *   - plain HTTP forwarding
 *
 * Usage:
 *   node src/proxy-auth.js            # listens on 127.0.0.1:8899
 *   PORT=9000 node src/proxy-auth.js
 *
 * Then launch Chromium with: --proxy-server=http://127.0.0.1:8899
 */
const net = require('net');
const http = require('http');
const fs = require('fs');
const path = require('path');

function loadEnv(file = path.join(__dirname, '..', '.env.local')) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

const env = { ...loadEnv(), ...process.env };
const UP_HOST = env.DW_PROXY_HOST;
const UP_PORT = +(env.DW_PROXY_PORT || 0);
const UP_USER = env.DW_PROXY_USER;
const UP_PASS = env.DW_PROXY_PASS;
const LISTEN = +(env.PORT || 8899);

if (!UP_HOST || !UP_PORT || !UP_USER) {
  console.error('missing upstream proxy config (DW_PROXY_HOST/PORT/USER/PASS)');
  process.exit(1);
}

const AUTH = 'Basic ' + Buffer.from(`${UP_USER}:${UP_PASS}`).toString('base64');

const server = http.createServer((req, res) => {
  // Plain HTTP: forward through upstream with auth header.
  const target = new URL(req.url);
  const opts = {
    host: UP_HOST,
    port: UP_PORT,
    method: req.method,
    path: req.url,
    headers: { ...req.headers, 'Proxy-Authorization': AUTH },
  };
  const up = http.request(opts, (upRes) => {
    res.writeHead(upRes.statusCode, upRes.headers);
    upRes.pipe(res);
  });
  up.on('error', (e) => {
    res.writeHead(502);
    res.end('upstream error: ' + e.message);
  });
  req.pipe(up);
});

// HTTPS: establish a CONNECT tunnel to the upstream, authenticating on the way.
server.on('connect', (req, clientSocket, head) => {
  const up = net.connect(UP_PORT, UP_HOST, () => {
    up.write(
      `CONNECT ${req.url} HTTP/1.1\r\n` +
      `Host: ${req.url}\r\n` +
      `Proxy-Authorization: ${AUTH}\r\n` +
      `Proxy-Connection: Keep-Alive\r\n\r\n`
    );
  });

  let handshake = '';
  const onData = (chunk) => {
    handshake += chunk.toString('binary');
    const end = handshake.indexOf('\r\n\r\n');
    if (end === -1) return;
    up.removeListener('data', onData);

    const statusLine = handshake.slice(0, handshake.indexOf('\r\n'));
    if (!/ 200 /.test(statusLine)) {
      clientSocket.write(`HTTP/1.1 502 Bad Gateway\r\n\r\n`);
      clientSocket.end();
      up.end();
      return;
    }

    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    const leftover = Buffer.from(handshake.slice(end + 4), 'binary');
    if (leftover.length) clientSocket.write(leftover);
    if (head && head.length) up.write(head);

    up.pipe(clientSocket);
    clientSocket.pipe(up);
  };

  up.on('data', onData);
  up.on('error', () => { try { clientSocket.end(); } catch (_) {} });
  clientSocket.on('error', () => { try { up.end(); } catch (_) {} });
});

server.listen(LISTEN, '127.0.0.1', () => {
  console.log(`auth proxy listening on 127.0.0.1:${LISTEN} -> ${UP_HOST}:${UP_PORT} (user ${UP_USER})`);
});
