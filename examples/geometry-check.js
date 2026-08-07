/**
 * geometry-check.js — is the reported window geometry internally consistent?
 *
 * A small window on a big screen is NOT suspicious — real people run windows that
 * aren't maximised. What IS suspicious is a combination that cannot physically occur
 * in a real browser. The invariants bot detectors actually test:
 *
 *   outerWidth  >= innerWidth            (chrome can't be negative)
 *   outerHeight >= innerHeight
 *   screen.width  >= outerWidth          (window can't exceed the screen)
 *   screen.height >= outerHeight
 *   clientWidth <= innerWidth            (viewport minus scrollbar)
 *   outerWidth/outerHeight != 0          (classic headless tell)
 *
 * Run against both stacks and compare. Uses pageText, not Runtime.
 */
const { NoRunSession } = require('../src/norun');

const CHECKS = [
  ['outerWidth >= innerWidth',   (g) => g.wOuterWidth >= g.wInnerWidth],
  ['outerHeight >= innerHeight', (g) => g.wOuterHeight >= g.wInnerHeight],
  ['screenWidth >= outerWidth',  (g) => g.sWidth >= g.wOuterWidth],
  ['screenHeight >= outerHeight',(g) => g.sHeight >= g.wOuterHeight],
  ['clientWidth <= innerWidth',  (g) => g.cWidth <= g.wInnerWidth],
  ['outerWidth != 0',            (g) => g.wOuterWidth !== 0],
  ['outerHeight != 0',           (g) => g.wOuterHeight !== 0],
];

async function probe(endpoint, label) {
  const s = new NoRunSession();
  await s.attach(endpoint);
  await s.goto('https://bot.sannysoft.com', { settle: 5500 });
  const text = await s.pageText({ maxChars: 12000 });
  await s.close();

  const i = text.indexOf('PHANTOM_WINDOW_HEIGHT');
  if (i < 0) return { label, error: 'marker not found' };
  const blob = text.slice(i, i + 420);

  const g = {};
  for (const key of ['wInnerHeight','wOuterHeight','wOuterWidth','wInnerWidth',
                     'cWidth','cHeight','sWidth','sHeight','sAvailWidth','sAvailHeight']) {
    const m = blob.match(new RegExp('"' + key + '"\\s*:\\s*(\\d+)'));
    if (m) g[key] = +m[1];
  }
  return { label, g };
}

(async () => {
  const targets = [
    ['X11  (Xvfb + x11vnc)', process.env.X11_CDP || 'http://127.0.0.1:9400'],
    ['Wayland (sway + wayvnc)', process.env.WL_CDP || 'http://127.0.0.1:9500'],
  ];

  const results = [];
  for (const [label, ep] of targets) {
    try { results.push(await probe(ep, label)); }
    catch (e) { results.push({ label, error: e.message }); }
  }

  for (const r of results) {
    console.log(`\n=== ${r.label} ===`);
    if (r.error) { console.log('  ERROR:', r.error); continue; }
    const g = r.g;
    console.log(`  window  outer ${g.wOuterWidth}x${g.wOuterHeight}   inner ${g.wInnerWidth}x${g.wInnerHeight}`);
    console.log(`  client  ${g.cWidth}x${g.cHeight}`);
    console.log(`  screen  ${g.sWidth}x${g.sHeight}  avail ${g.sAvailWidth}x${g.sAvailHeight}`);
    let failed = 0;
    for (const [name, fn] of CHECKS) {
      let ok;
      try { ok = fn(g); } catch (_) { ok = false; }
      if (!ok) failed += 1;
      console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}`);
    }
    console.log(`  --> ${failed === 0 ? 'internally consistent' : failed + ' IMPOSSIBLE combination(s)'}`);
  }
  process.exit(0);
})().catch((e) => { console.error('FATAL:', e.message); process.exit(1); });
