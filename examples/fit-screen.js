/**
 * fit-screen.js — resize the virtual display to match the profile's SPOOFED window.
 *
 * THE PROBLEM
 * Wayfern (DonutBrowser's anti-detect Chromium) randomises the window dimensions it
 * reports to JavaScript, per profile, the same way it randomises the GPU string. But
 * it only spoofs *some* of the numbers. Measured on one profile:
 *
 *   window.outerWidth            980   <- spoofed
 *   window.innerWidth            960   <- spoofed
 *   document...clientWidth      1869   <- NOT spoofed, this is the real render width
 *   screen.width                1920   <- the actual virtual display
 *
 * A 1869px document cannot fit inside a 960px viewport. No real browser produces
 * that, so it is a detectable inconsistency. Chrome's own layout engine confirms the
 * true viewport via Page.getLayoutMetrics (1900x939) — the spoof is cosmetic, applied
 * only to the JS properties.
 *
 * THE WRONG FIX
 * Forcing the window to 1920 with Browser.setWindowBounds or
 * Emulation.setDeviceMetricsOverride would overwrite Donut's deliberate per-profile
 * randomisation — and setDeviceMetricsOverride sets emulation flags that are
 * themselves detectable. Do not fight the anti-detect layer.
 *
 * THE RIGHT FIX
 * Leave the spoof alone and shrink the *display* to match what the profile claims.
 * If the profile says the window is 980x1060, give it a 980x1060 screen. Then the
 * rendered document is genuinely ~960px wide, clientWidth lands under innerWidth, and
 * every reported value is consistent — with the spoof fully intact.
 *
 * Usage:
 *   node examples/fit-screen.js                 # report what the profile claims
 *   node examples/fit-screen.js --apply         # resize the sway output to match
 */
const { NoRunSession } = require('../src/norun');
const { execFile } = require('child_process');

const CDP = process.env.DW_CDP || 'http://127.0.0.1:9500';
const OUTPUT = process.env.SWAY_OUTPUT || 'HEADLESS-1';

function sh(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { env: { ...process.env, XDG_RUNTIME_DIR: '/run/user/0', WAYLAND_DISPLAY: 'wayland-1' } },
      (err, stdout, stderr) => resolve({ ok: !err, stdout: stdout || '', stderr: stderr || '' }));
  });
}

/** Read the geometry the profile reports to JavaScript. */
async function readClaimedGeometry(endpoint) {
  const s = new NoRunSession();
  await s.attach(endpoint);
  await s.goto('https://bot.sannysoft.com', { settle: 5000 });
  const text = await s.pageText({ maxChars: 12000 });

  // True viewport straight from the layout engine, for comparison.
  const lm = await s.client.send('Page.getLayoutMetrics');
  await s.close();

  const i = text.indexOf('PHANTOM_WINDOW_HEIGHT');
  if (i < 0) throw new Error('could not read window geometry from the probe page');
  const blob = text.slice(i, i + 460);

  const g = {};
  for (const k of ['wOuterWidth', 'wOuterHeight', 'wInnerWidth', 'wInnerHeight',
                   'cWidth', 'cHeight', 'sWidth', 'sHeight', 'sAvailWidth', 'sAvailHeight']) {
    const m = blob.match(new RegExp('"' + k + '"\\s*:\\s*(\\d+)'));
    if (m) g[k] = +m[1];
  }
  g.trueViewportW = lm.cssLayoutViewport.clientWidth;
  g.trueViewportH = lm.cssLayoutViewport.clientHeight;
  return g;
}

function report(g) {
  console.log('what the profile reports to JavaScript:');
  console.log(`  window outer   ${g.wOuterWidth} x ${g.wOuterHeight}`);
  console.log(`  window inner   ${g.wInnerWidth} x ${g.wInnerHeight}`);
  console.log(`  screen         ${g.sWidth} x ${g.sHeight}`);
  console.log('what is actually rendered:');
  console.log(`  layout viewport ${g.trueViewportW} x ${g.trueViewportH}   (Page.getLayoutMetrics)`);
  console.log(`  document width  ${g.cWidth}`);

  const consistent = g.cWidth <= g.wInnerWidth;
  console.log(`\nconsistency: document ${g.cWidth}px inside a ${g.wInnerWidth}px viewport -> ${consistent ? 'OK' : 'IMPOSSIBLE'}`);
  if (!consistent) {
    console.log(`  a real browser cannot render content wider than its own viewport.`);
    console.log(`  target display size to make this consistent: ${g.wOuterWidth} x ${g.wOuterHeight}`);
  }
  return consistent;
}

(async () => {
  const g = await readClaimedGeometry(CDP);
  const wasConsistent = report(g);

  if (!process.argv.includes('--apply')) {
    console.log('\n(dry run — pass --apply to resize the display to match)');
    process.exit(wasConsistent ? 0 : 1);
  }

  if (wasConsistent) {
    console.log('\nalready consistent, nothing to do');
    process.exit(0);
  }

  // Resize the compositor output to the window size the profile claims.
  const w = g.wOuterWidth;
  const h = g.wOuterHeight;
  console.log(`\napplying: sway output ${OUTPUT} -> ${w}x${h}`);
  const r = await sh('swaymsg', ['output', OUTPUT, 'resolution', `${w}x${h}`]);
  if (!r.ok) {
    console.error('swaymsg failed:', r.stderr.slice(0, 200));
    console.error('(is sway running? this only applies to the Wayland stack)');
    process.exit(1);
  }
  await new Promise((res) => setTimeout(res, 2500));

  console.log('re-measuring...\n');
  const after = await readClaimedGeometry(CDP);
  const nowConsistent = report(after);
  console.log(`\nresult: ${nowConsistent ? 'CONSISTENT — the impossible combination is gone' : 'still inconsistent'}`);
  process.exit(nowConsistent ? 0 : 1);
})().catch((e) => { console.error('FATAL:', e.message); process.exit(1); });
