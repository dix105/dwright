/**
 * parallel-test.js — does Promise.all actually overlap CDP calls,
 * or does the browser serialize them internally?
 *
 * This is the hypothesis behind optimization (A). Measure, don't assume.
 */
const { chromium } = require('playwright-core');

const ENDPOINT = process.env.DW_CDP || 'http://127.0.0.1:55637';

(async () => {
  const b = await chromium.connectOverCDP(ENDPOINT);
  const ctx = b.contexts()[0];
  const page = await ctx.newPage();
  const c = await ctx.newCDPSession(page);
  await c.send('Page.enable');
  await c.send('DOM.enable');
  await c.send('Accessibility.enable');

  const pages = [
    ['wikipedia', 'https://en.wikipedia.org/wiki/Web_scraping'],
    ['hn', 'https://news.ycombinator.com'],
  ];

  const ms = (a, b2) => Number(b2 - a) / 1e6;
  const results = {};

  for (const [name, url] of pages) {
    await page.goto(url, { waitUntil: 'load', timeout: 60000 });
    await new Promise((r) => setTimeout(r, 2000));

    const N = 4;
    const seq = [];
    const par = [];

    for (let i = 0; i < N; i++) {
      // --- sequential (what snap() does today) ---
      let t0 = process.hrtime.bigint();
      await c.send('Accessibility.getFullAXTree');
      await c.send('DOMSnapshot.captureSnapshot', { computedStyles: [], includeDOMRects: true });
      await c.send('Page.getLayoutMetrics');
      seq.push(ms(t0, process.hrtime.bigint()));

      // --- parallel (proposed) ---
      t0 = process.hrtime.bigint();
      await Promise.all([
        c.send('Accessibility.getFullAXTree'),
        c.send('DOMSnapshot.captureSnapshot', { computedStyles: [], includeDOMRects: true }),
        c.send('Page.getLayoutMetrics'),
      ]);
      par.push(ms(t0, process.hrtime.bigint()));
    }

    const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
    results[name] = {
      sequential: +avg(seq).toFixed(1),
      parallel: +avg(par).toFixed(1),
      speedup: +(avg(seq) / avg(par)).toFixed(2),
      saved: +(avg(seq) - avg(par)).toFixed(1),
    };
    console.log(`${name.padEnd(11)} sequential ${results[name].sequential}ms | parallel ${results[name].parallel}ms | ${results[name].speedup}x faster (saved ${results[name].saved}ms)`);
  }

  // Does dropping getLayoutMetrics help? (optimization B)
  await page.goto('https://en.wikipedia.org/wiki/Web_scraping', { waitUntil: 'load', timeout: 60000 });
  await new Promise((r) => setTimeout(r, 1500));
  const lm = [];
  for (let i = 0; i < 5; i++) {
    const t0 = process.hrtime.bigint();
    await c.send('Page.getLayoutMetrics');
    lm.push(ms(t0, process.hrtime.bigint()));
  }
  const avgLm = lm.reduce((a, x) => a + x, 0) / lm.length;
  console.log(`\nPage.getLayoutMetrics alone: ${avgLm.toFixed(1)}ms  <- what caching would save per snapshot`);

  console.log('\nJSON ' + JSON.stringify(results));
  await page.close();
  await c.detach().catch(() => {});
  await b.close().catch(() => {});
  process.exit(0);
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
