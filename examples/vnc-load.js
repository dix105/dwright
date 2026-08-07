/**
 * vnc-load.js — keep the screen changing so VNC has something to send.
 * Run this alongside vnc-bench.js; incremental framebuffer requests only get a
 * reply when pixels actually change.
 */
const { NoRunSession } = require('../src/norun');

(async () => {
  const s = new NoRunSession();
  await s.attach(process.env.DW_CDP || 'http://127.0.0.1:9400');
  await s.goto('https://en.wikipedia.org/wiki/Mars', { settle: 1500 });

  const seconds = +(process.env.SECONDS || 25);
  const until = Date.now() + seconds * 1000;
  let n = 0;
  while (Date.now() < until) {
    await s.scroll(n % 2 === 0 ? 400 : -400);
    n += 1;
  }
  console.log(`load driver: ${n} scrolls over ${seconds}s`);
  await s.close();
  process.exit(0);
})().catch((e) => { console.error('load driver failed:', e.message); process.exit(1); });
