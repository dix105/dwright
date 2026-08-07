/**
 * attach-donut.js — drive a live DonutBrowser anti-detect profile from dwright.
 *
 * Proves the whole thesis:
 *   Donut supplies fingerprint + mobile proxy + logged-in session,
 *   dwright supplies the token-efficient agent harness on top, over plain CDP.
 *   No MCP, no paid automation gate.
 */
const { Session, runScript } = require('./dwright');

const ENDPOINT = process.env.DW_CDP || 'http://127.0.0.1:55637';

(async () => {
  const s = new Session();
  await s.attach(ENDPOINT);
  console.log(`[attach] connected to ${ENDPOINT}`);
  console.log(`[attach] contexts=${s.browser.contexts().length} pages=${s.context.pages().length}`);

  // Identity check: is this really the anti-detect profile with the mobile proxy?
  const identity = await runScript(
    s,
    `
    await goto('https://api.ipify.org?format=json', { settle: 800 });
    const ipRaw = await js(() => document.body.innerText);

    await goto('https://httpbin.org/headers', { settle: 800 });
    const hdrRaw = await js(() => document.body.innerText);

    const fp = await js(() => ({
      ua: navigator.userAgent,
      platform: navigator.platform,
      languages: navigator.languages,
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      tzOffset: new Date().getTimezoneOffset(),
      hardwareConcurrency: navigator.hardwareConcurrency,
      deviceMemory: navigator.deviceMemory,
      webdriver: navigator.webdriver,
      screen: screen.width + 'x' + screen.height,
      pixelRatio: window.devicePixelRatio,
      webglVendor: (() => {
        try {
          const c = document.createElement('canvas').getContext('webgl');
          const d = c.getExtension('WEBGL_debug_renderer_info');
          return c.getParameter(d.UNMASKED_VENDOR_WEBGL) + ' | ' + c.getParameter(d.UNMASKED_RENDERER_WEBGL);
        } catch (e) { return 'n/a'; }
      })(),
      plugins: navigator.plugins.length,
    }));

    print('IP: ' + ipRaw.trim());
    print('FINGERPRINT: ' + JSON.stringify(fp, null, 2));
    return fp;
  `
  );

  console.log(`\n[identity] error: ${identity.error || 'none'}`);
  console.log(identity.output);

  // Snapshot compression on a real page through the real profile.
  await s.goto('https://news.ycombinator.com');
  const snap = await s.snap({ includeOffscreen: false });
  console.log(`\n[snapshot] ${snap.text.length} chars, ${snap.refs.length} refs, ${snap.meta.counts.inViewport} in viewport`);
  console.log(snap.text.split('\n').slice(0, 6).join('\n'));

  // Leave the browser open — it's the user's real browser.
  console.log('\n[done] leaving profile browser running');
  process.exit(0);
})().catch((e) => {
  console.error('FATAL:', e.message);
  process.exit(1);
});
