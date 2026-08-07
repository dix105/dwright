const { NoRunSession } = require('./norun');
const { resolveEndpoint } = require('./resolve');
(async () => {
  const s = new NoRunSession();
  await s.attach(await resolveEndpoint());
  for (const url of ['https://news.ycombinator.com', 'https://en.wikipedia.org/wiki/Web_scraping']) {
    await s.goto(url);
    const t0 = Date.now();
    const snap = await s.snap();
    const dt = Date.now() - t0;
    console.log(`${url}\n  ${snap.text.length} chars | ${snap.refCount} refs | ${snap.inViewport} visible | ${dt}ms`);
    const withBox = [...s.refs.values()].filter(r => r.box).length;
    console.log(`  geometry resolved: ${withBox}/${s.refs.size}`);
  }
  await s.close();
  process.exit(0);
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
