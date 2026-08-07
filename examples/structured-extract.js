/**
 * structured-extract.js — the RIGHT way to extract data from a gated profile.
 *
 * Compare with examples/planet_cross_source.js, which regex-scraped a flat text
 * stream because we assumed "no Runtime" meant "no selectors". It doesn't:
 * the DOM domain has its own selector engine and it isn't gated.
 *
 * This does the same job with real CSS/XPath and gets clean label->value pairs.
 */
const { NoRunSession } = require('../src/norun');
const { resolveEndpoint } = require('../src/resolve');

(async () => {
  const s = new NoRunSession();
  await s.attach(await resolveEndpoint());

  const planets = ['Mars', 'Jupiter', 'Saturn'];
  const results = {};

  for (const planet of planets) {
    await s.goto(`https://en.wikipedia.org/wiki/${planet}`, { settle: 1500 });

    // Real structured extraction: label and value stay bound to their row.
    const infobox = await s.q.table('table.infobox tr', { limit: 80 });

    const want = [
      'Mean radius', 'Surface gravity', 'Orbital period (sidereal)',
      'Satellites', 'Mass', 'Escape velocity', 'Eccentricity',
      'Semi-major axis', 'Aphelion', 'Perihelion',
    ];
    const facts = {};
    for (const k of want) {
      const hit = Object.keys(infobox).find((label) => label.toLowerCase() === k.toLowerCase());
      if (hit) facts[k] = infobox[hit];
    }

    // XPath: pull the first paragraph the same way a human would point at it.
    const intro = await s.q.xpath('//div[contains(@class,"mw-content-ltr")]/p[position()<=2]', { limit: 2 });

    // Count outgoing article links via a real CSS selector.
    const links = await s.q.queryAll('#bodyContent a[href^="/wiki/"]');

    results[planet] = {
      infoboxFieldsFound: Object.keys(infobox).length,
      facts,
      introChars: intro.join(' ').length,
      introSnippet: (intro[0] || '').slice(0, 160),
      wikiLinks: links.length,
    };

    console.log(`\n=== ${planet} ===`);
    console.log(`infobox rows parsed: ${Object.keys(infobox).length} | wiki links: ${links.length}`);
    for (const [k, v] of Object.entries(facts)) console.log(`  ${k.padEnd(26)} ${v.slice(0, 68)}`);
  }

  // Cross-planet synthesis on clean numeric data.
  console.log('\n=== SYNTHESIS: gravity comparison ===');
  const g = {};
  for (const [p, r] of Object.entries(results)) {
    const m = (r.facts['Surface gravity'] || '').match(/([\d.]+)\s*m\/s/);
    if (m) g[p] = parseFloat(m[1]);
  }
  const sorted = Object.entries(g).sort((a, b) => b[1] - a[1]);
  for (const [p, v] of sorted) {
    console.log(`  ${p.padEnd(10)} ${v} m/s²  (${(v / 9.80665).toFixed(2)}× Earth)`);
  }

  console.log('\nRESULTS_JSON');
  console.log(JSON.stringify(results, null, 2));

  await s.close();
  process.exit(0);
})().catch((e) => { console.error('FATAL:', e.message); process.exit(1); });
