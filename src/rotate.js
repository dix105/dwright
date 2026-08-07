/**
 * rotate.js — request a fresh mobile IP from the upstream dongle.
 *
 * Why this matters for automation: datacenter IPs draw Cloudflare/CAPTCHA
 * challenges constantly. Mobile carrier IPs are shared by thousands of real
 * subscribers via CGNAT, so blocking one punishes real users — providers are
 * therefore far more permissive with them. When an IP does get burned, you
 * rotate instead of being stuck.
 *
 * Rotation reboots the dongle: it takes ~30-45s and drops in-flight traffic.
 * Don't rotate mid-request; drain first.
 *
 * Usage:
 *   node src/rotate.js            # rotate and wait for the new IP
 *   node src/rotate.js --check    # just print the current exit IP
 */
const http = require('http');
const https = require('https');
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
const LOCAL_PROXY = env.DW_LOCAL_PROXY || 'http://127.0.0.1:8899';

/** Current exit IP as seen through the local auth-proxy shim. */
function currentIp(timeout = 20000) {
  return new Promise((resolve) => {
    const { hostname, port } = new URL(LOCAL_PROXY);
    const req = http.request(
      { host: hostname, port, method: 'GET', path: 'http://api.ipify.org/', timeout },
      (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve(b.trim() || null));
      }
    );
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end();
  });
}

function triggerRotation(timeout = 30000) {
  return new Promise((resolve) => {
    const url = new URL(env.DW_ROTATE_URL);
    const auth = 'Basic ' + Buffer.from(`${env.DW_ROTATE_USER}:${env.DW_ROTATE_PASS}`).toString('base64');
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        host: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname + url.search,
        method: 'POST',
        headers: { Authorization: auth, 'Content-Length': 0 },
        timeout,
      },
      (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode, body: b.trim() }));
      }
    );
    // The dongle often drops the connection as it reboots — that still means
    // the rotation was accepted, so a transport error is not a failure here.
    req.on('error', (e) => resolve({ status: 0, body: 'connection dropped (rotation likely started): ' + e.code }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: 'timeout (rotation likely started)' }); });
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Rotate and wait until the exit IP actually changes.
 * @returns {Promise<{before:string,after:string,changed:boolean,waitedMs:number}>}
 */
async function rotate({ maxWaitMs = 120000, pollMs = 8000, quiet = false } = {}) {
  const before = await currentIp();
  if (!quiet) console.log(`before: ${before || '(unreachable)'}`);

  const res = await triggerRotation();
  if (!quiet) console.log(`trigger: HTTP ${res.status} ${res.body}`);

  const t0 = Date.now();
  await sleep(25000); // dongle reboot floor

  while (Date.now() - t0 < maxWaitMs) {
    const now = await currentIp();
    if (now && now !== before) {
      const waitedMs = Date.now() - t0;
      if (!quiet) console.log(`after:  ${now}  (${Math.round(waitedMs / 1000)}s)`);
      return { before, after: now, changed: true, waitedMs };
    }
    await sleep(pollMs);
  }
  const after = await currentIp();
  if (!quiet) console.log(`after:  ${after || '(unreachable)'} — unchanged within ${maxWaitMs / 1000}s`);
  return { before, after, changed: false, waitedMs: Date.now() - t0 };
}

module.exports = { rotate, currentIp, triggerRotation };

if (require.main === module) {
  (async () => {
    if (process.argv.includes('--check')) {
      console.log(await currentIp());
      process.exit(0);
    }
    const r = await rotate();
    process.exit(r.changed ? 0 : 1);
  })();
}
