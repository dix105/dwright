/**
 * bench.js — measure snapshot token cost: raw a11y tree vs compressed snapshot.
 * Usage: node bench.js <url> [url2 ...]
 */
const { chromium } = require('playwright-core');
const { snapshot, rawA11ySnapshot } = require('./snapshot');

// Rough token estimate: ~4 chars/token for English+markup. Good enough for ratios.
const tok = (s) => Math.round(s.length / 4);

async function main() {
  const urls = process.argv.slice(2);
  if (!urls.length) {
    console.error('usage: node bench.js <url> [...]');
    process.exit(1);
  }

  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.DW_CHROME || '/root/.cache/ms-playwright/chromium-1228/chrome-linux64/chrome',
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();

  const rows = [];
  for (const url of urls) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForTimeout(2500);

      const raw = await rawA11ySnapshot(page);
      const compact = await snapshot(page, { includeOffscreen: true });
      const compactViewportOnly = await snapshot(page, { includeOffscreen: false });

      const r = {
        url,
        rawChars: raw.length,
        rawTok: tok(raw),
        compactChars: compact.text.length,
        compactTok: tok(compact.text),
        vpChars: compactViewportOnly.text.length,
        vpTok: tok(compactViewportOnly.text),
        refs: compact.refs.length,
        inViewport: compact.meta.counts.inViewport,
        saveFull: (1 - compact.text.length / raw.length),
        saveVp: (1 - compactViewportOnly.text.length / raw.length),
      };
      rows.push(r);

      console.log(`\n=== ${url} ===`);
      console.log(`raw a11y tree   : ${r.rawChars} chars (~${r.rawTok} tok)`);
      console.log(`compact (all)   : ${r.compactChars} chars (~${r.compactTok} tok)  -> ${(r.saveFull * 100).toFixed(1)}% smaller`);
      console.log(`compact (viewport only): ${r.vpChars} chars (~${r.vpTok} tok) -> ${(r.saveVp * 100).toFixed(1)}% smaller`);
      console.log(`refs: ${r.refs} (${r.inViewport} in viewport)`);
    } catch (e) {
      console.log(`\n=== ${url} === FAILED: ${e.message.split('\n')[0]}`);
    }
  }

  if (rows.length) {
    const avgFull = rows.reduce((a, b) => a + b.saveFull, 0) / rows.length;
    const avgVp = rows.reduce((a, b) => a + b.saveVp, 0) / rows.length;
    console.log(`\n########## AVERAGE ##########`);
    console.log(`compact(all)      : ${(avgFull * 100).toFixed(1)}% smaller than raw a11y`);
    console.log(`compact(viewport) : ${(avgVp * 100).toFixed(1)}% smaller than raw a11y`);
  }

  await browser.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
