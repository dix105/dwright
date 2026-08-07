#!/usr/bin/env node
/**
 * Run vnc-load + vnc-bench together for wayland comparison.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = '/root/dwright';
const loadLog = '/tmp/wayland-logs/vnc-load2.log';
const benchOut = '/tmp/wayland-logs/vnc-bench2.out';

const load = spawn('node', [path.join(root, 'examples/vnc-load.js')], {
  cwd: root,
  env: { ...process.env, DW_CDP: 'http://127.0.0.1:9500', SECONDS: '40' },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let loadBuf = '';
load.stdout.on('data', (d) => { loadBuf += d; process.stdout.write('[load] ' + d); });
load.stderr.on('data', (d) => { loadBuf += d; process.stderr.write('[load-err] ' + d); });

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

(async () => {
  console.log('load pid', load.pid);
  // Wait for navigation + scrolling to begin
  await sleep(7000);

  const bench = spawn('node', [path.join(root, 'examples/vnc-bench.js')], {
    cwd: root,
    env: { ...process.env, VNC_HOST: '127.0.0.1', VNC_PORT: '5901', ROUNDS: '20' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let out = '';
  bench.stdout.on('data', (d) => { out += d; process.stdout.write(d); });
  bench.stderr.on('data', (d) => { out += d; process.stderr.write(d); });

  const code = await new Promise((resolve) => bench.on('close', resolve));
  fs.writeFileSync(benchOut, out);
  console.log('bench exit', code);

  // wait for load to finish (or kill after timeout)
  const loadCode = await Promise.race([
    new Promise((resolve) => load.on('close', resolve)),
    sleep(45000).then(() => { try { load.kill('SIGTERM'); } catch {} return -1; }),
  ]);
  fs.writeFileSync(loadLog, loadBuf);
  console.log('load exit', loadCode);
  console.log('---BENCH RESULT---');
  console.log(out);
})().catch((e) => { console.error(e); process.exit(1); });
