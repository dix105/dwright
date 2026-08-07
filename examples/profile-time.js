/**
 * profile-time.js — where does snapshot latency ACTUALLY go?
 * Splits: CDP round-trip (network/browser) vs local processing (our JS).
 * This decides whether a language rewrite could possibly help.
 */
const { NoRunSession } = require('../src/norun');
const { resolveEndpoint } = require('../src/resolve');

(async () => {
  const s = new NoRunSession();
  await s.attach(await resolveEndpoint());
  await s.goto('https://en.wikipedia.org/wiki/Web_scraping', { settle: 1500 });

  const N = 5;
  const stats = { axTree: [], axBytes: 0, domSnap: [], layout: [], localProc: [], total: [] };

  for (let i = 0; i < N; i++) {
    const t0 = process.hrtime.bigint();

    const t1 = process.hrtime.bigint();
    const ax = await s.client.send('Accessibility.getFullAXTree');
    const t2 = process.hrtime.bigint();

    const ds = await s.client.send('DOMSnapshot.captureSnapshot', {
      computedStyles: [], includeDOMRects: true,
    });
    const t3 = process.hrtime.bigint();

    await s.client.send('Page.getLayoutMetrics');
    const t4 = process.hrtime.bigint();

    // Local processing: the part a rewrite could speed up.
    const p0 = process.hrtime.bigint();
    let kept = 0;
    const seen = new Set();
    for (const node of ax.nodes) {
      if (node.ignored) continue;
      const role = node.role ? node.role.value : '';
      if (!role) continue;
      const name = node.name ? String(node.name.value || '') : '';
      const key = role + '::' + name;
      if (seen.has(key)) continue;
      seen.add(key);
      kept++;
    }
    // geometry index build
    const idx = new Map();
    for (const doc of ds.documents) {
      const L = doc.layout;
      if (!L || !L.nodeIndex) continue;
      const backend = doc.nodes.backendNodeId || [];
      for (let j = 0; j < L.nodeIndex.length; j++) {
        idx.set(backend[L.nodeIndex[j]], L.bounds[j]);
      }
    }
    const p1 = process.hrtime.bigint();

    const ms = (a, b) => Number(b - a) / 1e6;
    stats.axTree.push(ms(t1, t2));
    stats.domSnap.push(ms(t2, t3));
    stats.layout.push(ms(t3, t4));
    stats.localProc.push(ms(p0, p1));
    stats.total.push(ms(t0, p1));
    stats.axBytes = JSON.stringify(ax).length;
    stats.dsBytes = JSON.stringify(ds).length;
    stats.axNodes = ax.nodes.length;
    stats.keptNodes = kept;
    stats.geoIndexed = idx.size;
  }

  const avg = (a) => (a.reduce((x, y) => x + y, 0) / a.length).toFixed(1);
  console.log('--- per snapshot, avg of ' + N + ' runs (ms) ---');
  console.log(`Accessibility.getFullAXTree  ${avg(stats.axTree)}  (${(stats.axBytes / 1024).toFixed(0)} KB, ${stats.axNodes} nodes)`);
  console.log(`DOMSnapshot.captureSnapshot  ${avg(stats.domSnap)}  (${(stats.dsBytes / 1024).toFixed(0)} KB)`);
  console.log(`Page.getLayoutMetrics        ${avg(stats.layout)}`);
  console.log(`LOCAL processing (our JS)    ${avg(stats.localProc)}  (${stats.keptNodes} kept, ${stats.geoIndexed} geo-indexed)`);
  console.log(`TOTAL                        ${avg(stats.total)}`);

  const cdp = +avg(stats.axTree) + +avg(stats.domSnap) + +avg(stats.layout);
  const local = +avg(stats.localProc);
  console.log(`\nCDP wait: ${cdp.toFixed(1)}ms (${((cdp / (cdp + local)) * 100).toFixed(1)}%)`);
  console.log(`Our code: ${local.toFixed(1)}ms (${((local / (cdp + local)) * 100).toFixed(1)}%)`);
  console.log(`\nEven an infinitely fast rewrite saves at most ${local.toFixed(1)}ms of ${(cdp + local).toFixed(1)}ms.`);

  await s.close();
  process.exit(0);
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
