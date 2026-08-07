/**
 * discover.js — find DonutBrowser profiles and their CDP endpoints automatically.
 *
 * Donut assigns a random `--remote-debugging-port` on every profile launch, so the
 * endpoint changes constantly. This module finds it for you, locally or over SSH,
 * and can set up the SSH tunnel when the browser lives on another machine.
 *
 * Strategy:
 *   1. Read each profile's metadata.json -> gives us `process_id` and `name`.
 *   2. List listening TCP sockets -> map PID to port.
 *   3. Probe http://127.0.0.1:<port>/json/version to confirm it speaks CDP.
 */

const { execFile } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');
const http = require('http');

function sh(cmd, args, { timeout = 30000 } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: stdout || '', stderr: stderr || '', err });
    });
  });
}

/** Default DonutBrowser data directory per platform. */
function donutDataDir(platform = process.platform) {
  const home = os.homedir();
  if (platform === 'win32') return path.join(home, 'AppData', 'Local', 'DonutBrowser');
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'DonutBrowser');
  return path.join(home, '.local', 'share', 'DonutBrowser');
}

/** Probe a CDP endpoint; returns version info or null. */
function probeCdp(port, host = '127.0.0.1', timeout = 4000) {
  return new Promise((resolve) => {
    const req = http.get(
      { host, port, path: '/json/version', timeout },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          try {
            const j = JSON.parse(body);
            resolve(j.Browser ? j : null);
          } catch (_) {
            resolve(null);
          }
        });
      }
    );
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

/* ------------------------------------------------------------------ *
 * LOCAL discovery (harness runs on the same machine as DonutBrowser)
 * ------------------------------------------------------------------ */

function readProfilesLocal(dataDir = donutDataDir()) {
  const dir = path.join(dataDir, 'profiles');
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const id of fs.readdirSync(dir)) {
    const meta = path.join(dir, id, 'metadata.json');
    if (!fs.existsSync(meta)) continue;
    try {
      const j = JSON.parse(fs.readFileSync(meta, 'utf8'));
      out.push({
        id: j.id || id,
        name: j.name,
        browser: j.browser,
        pid: j.process_id || null,
        proxyId: j.proxy_id || null,
        lastLaunch: j.last_launch || null,
      });
    } catch (_) { /* skip malformed */ }
  }
  return out;
}

async function listeningPortsLocal() {
  // Returns Map<pid, number[]>
  const map = new Map();
  if (process.platform === 'win32') {
    const r = await sh('netstat', ['-ano']);
    for (const line of r.stdout.split(/\r?\n/)) {
      const m = line.match(/TCP\s+([\d.]+):(\d+)\s+\S+\s+LISTENING\s+(\d+)/i);
      if (!m) continue;
      const [, addr, port, pid] = m;
      if (addr !== '127.0.0.1' && addr !== '0.0.0.0') continue;
      if (!map.has(+pid)) map.set(+pid, []);
      map.get(+pid).push(+port);
    }
  } else {
    let r = await sh('ss', ['-tlnp']);
    if (!r.ok || !r.stdout) r = await sh('netstat', ['-tlnp']);
    for (const line of r.stdout.split('\n')) {
      const port = line.match(/127\.0\.0\.1:(\d+)/);
      const pid = line.match(/pid=(\d+)/) || line.match(/\s(\d+)\/[^\s]+/);
      if (port && pid) {
        const p = +pid[1];
        if (!map.has(p)) map.set(p, []);
        map.get(p).push(+port[1]);
      }
    }
  }
  return map;
}

/* ------------------------------------------------------------------ *
 * REMOTE discovery (DonutBrowser on another host, reached over SSH)
 * ------------------------------------------------------------------ */

async function readProfilesRemote(sshTarget, dataDir) {
  const base = dataDir || 'C:\\Users\\%USERNAME%\\AppData\\Local\\DonutBrowser';
  const listCmd = `dir /b "${base}\\profiles"`;
  const r = await sh('ssh', [
    '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=no',
    '-o', 'ConnectTimeout=10', sshTarget, listCmd,
  ]);
  if (!r.ok) return [];

  const ids = r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const profiles = [];
  for (const id of ids) {
    const cat = await sh('ssh', [
      '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=no',
      sshTarget, `type "${base}\\profiles\\${id}\\metadata.json"`,
    ]);
    if (!cat.ok) continue;
    try {
      const j = JSON.parse(cat.stdout);
      profiles.push({
        id: j.id || id,
        name: j.name,
        browser: j.browser,
        pid: j.process_id || null,
        proxyId: j.proxy_id || null,
        lastLaunch: j.last_launch || null,
      });
    } catch (_) { /* skip */ }
  }
  return profiles;
}

async function listeningPortsRemote(sshTarget) {
  const map = new Map();
  const r = await sh('ssh', [
    '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=no',
    '-o', 'ConnectTimeout=10', sshTarget, 'netstat -ano | findstr LISTENING',
  ]);
  if (!r.ok) return map;
  for (const line of r.stdout.split(/\r?\n/)) {
    const m = line.match(/TCP\s+([\d.]+):(\d+)\s+\S+\s+LISTENING\s+(\d+)/i);
    if (!m) continue;
    const [, addr, port, pid] = m;
    if (addr !== '127.0.0.1') continue;
    if (!map.has(+pid)) map.set(+pid, []);
    map.get(+pid).push(+port);
  }
  return map;
}

/** Confirm a remote port speaks CDP by curling it on the remote host. */
async function probeCdpRemote(sshTarget, port) {
  const r = await sh('ssh', [
    '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=no',
    sshTarget, `curl -s --max-time 5 http://127.0.0.1:${port}/json/version`,
  ]);
  if (!r.ok) return null;
  try {
    const j = JSON.parse(r.stdout);
    return j.Browser ? j : null;
  } catch (_) {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * Tunnel management
 * ------------------------------------------------------------------ */

const { spawn } = require('child_process');

/**
 * Open an SSH tunnel so a remote CDP port is reachable locally.
 * Returns { localPort, close() }.
 */
async function openTunnel(sshTarget, remotePort, localPort = remotePort) {
  // Already reachable? Reuse it.
  if (await probeCdp(localPort)) {
    return { localPort, reused: true, close: () => {} };
  }

  const child = spawn(
    'ssh',
    [
      '-o', 'StrictHostKeyChecking=no',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'ServerAliveInterval=30',
      '-N', '-L', `${localPort}:127.0.0.1:${remotePort}`,
      sshTarget,
    ],
    { detached: false, stdio: 'ignore' }
  );

  // Wait for the forward to come up.
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (await probeCdp(localPort)) {
      return { localPort, reused: false, close: () => child.kill() };
    }
  }
  child.kill();
  throw new Error(`tunnel to ${sshTarget}:${remotePort} did not come up`);
}

/* ------------------------------------------------------------------ *
 * Public API
 * ------------------------------------------------------------------ */

/**
 * Discover running DonutBrowser profiles and their CDP endpoints.
 *
 * @param {{ssh?:string, dataDir?:string, tunnel?:boolean}} opts
 *   ssh    — 'user@host' when DonutBrowser runs on another machine
 *   tunnel — auto-open an SSH tunnel for each discovered profile (default true when ssh set)
 * @returns {Promise<Array<{id,name,browser,pid,port,endpoint,version,tunnel}>>}
 */
async function discover(opts = {}) {
  const remote = !!opts.ssh;
  const profiles = remote
    ? await readProfilesRemote(opts.ssh, opts.dataDir)
    : readProfilesLocal(opts.dataDir);

  const portMap = remote
    ? await listeningPortsRemote(opts.ssh)
    : await listeningPortsLocal();

  const results = [];
  for (const p of profiles) {
    if (!p.pid) continue;
    const ports = portMap.get(p.pid) || [];
    for (const port of ports) {
      const version = remote
        ? await probeCdpRemote(opts.ssh, port)
        : await probeCdp(port);
      if (!version) continue;

      const entry = {
        ...p,
        port,
        version: version.Browser,
        userAgent: version['User-Agent'],
        endpoint: `http://127.0.0.1:${port}`,
        tunnel: null,
      };

      if (remote && opts.tunnel !== false) {
        try {
          const t = await openTunnel(opts.ssh, port, opts.localPort || port);
          entry.endpoint = `http://127.0.0.1:${t.localPort}`;
          entry.tunnel = t;
        } catch (e) {
          entry.tunnelError = e.message;
        }
      }
      results.push(entry);
      break; // one CDP port per profile
    }
  }
  return results;
}

/** Convenience: get an endpoint for a profile by name (or the only running one). */
async function endpointFor(nameOrNull, opts = {}) {
  const found = await discover(opts);
  if (!found.length) throw new Error('no running DonutBrowser profile with an open CDP port found');
  if (!nameOrNull) return found[0];
  const match = found.find(
    (f) => f.name === nameOrNull || f.id === nameOrNull
  );
  if (!match) {
    throw new Error(
      `profile "${nameOrNull}" not found. Running: ${found.map((f) => f.name).join(', ')}`
    );
  }
  return match;
}

module.exports = {
  discover,
  endpointFor,
  openTunnel,
  probeCdp,
  donutDataDir,
  readProfilesLocal,
};
