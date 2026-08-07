/**
 * bench-optimized.js — measure old (serial) vs new (parallel + vp-cache) snap latency
 * and prove correctness (refs, in-viewport/offscreen, geometry resolution).
 *
 * Usage:
 *   export DW_CDP=http://127.0.0.1:55637
 *   node examples/bench-optimized.js
 *
 * Writes:
 *   /tmp/dwright-bench-optimized.json
 *   /tmp/dwright-correctness-diff.json
 */
const fs = require('fs');
const { NoRunSession } = require('../src/norun');
const { resolveEndpoint } = require('../src/resolve');

const N = 5;
const PAGES = [
  'https://news.ycombinator.com',
  'https://en.wikipedia.org/wiki/Web_scraping',
];

const ms = (a, b) => Number(b - a) / 1e6;
const avg = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;
const std = (arr) => {
  if (arr.length < 2) return 0;
  const m = avg(arr);
  return Math.sqrt(arr.reduce((s, x) => s + (x - m) ** 2, 0) / (arr.length - 1));
};
const fmt = (n) => (Math.round(n * 10) / 10).toFixed(1);

// ─── Original serial snap logic (pre-optimization), inlined for A/B ─────────
// Mirrors the pre-change norun.js snap() + _boxesBatch path exactly.
async function snapOld(session, {
  maxText = 80, includeLandmarks = true, withGeometry = true, maxRefs = 400,
} = {}) {
  const ROLE_SKIP = new Set([
    'none', 'presentation', 'generic', 'InlineTextBox', 'StaticText', 'LineBreak',
    'paragraph', 'LayoutTable', 'LayoutTableRow', 'LayoutTableCell',
  ]);
  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox',
    'listbox', 'option', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab',
    'switch', 'slider', 'spinbutton', 'treeitem', 'DisclosureTriangle',
  ]);
  const LANDMARK_ROLES = new Set([
    'heading', 'navigation', 'main', 'search', 'form', 'dialog', 'alertdialog',
    'alert', 'banner', 'contentinfo', 'article',
  ]);

  const timings = {};
  const t0 = process.hrtime.bigint();

  let t = process.hrtime.bigint();
  const { nodes } = await session.client.send('Accessibility.getFullAXTree');
  timings.ax = ms(t, process.hrtime.bigint());

  t = process.hrtime.bigint();
  const layout = await session.client.send('Page.getLayoutMetrics');
  timings.layout = ms(t, process.hrtime.bigint());
  const vpH = layout.cssLayoutViewport.clientHeight;
  const vpW = layout.cssLayoutViewport.clientWidth;
  const scrollY = layout.cssVisualViewport.pageY || 0;

  session.refs.clear();
  const lines = [];
  let ref = 0;
  const seen = new Set();
  const candidates = [];
  for (const node of nodes) {
    if (node.ignored) continue;
    const role = node.role ? node.role.value : '';
    if (!role || ROLE_SKIP.has(role)) continue;
    const interactive = INTERACTIVE_ROLES.has(role);
    const landmark = LANDMARK_ROLES.has(role);
    if (!interactive && !(includeLandmarks && landmark)) continue;
    let name = session._axValue(node.name).replace(/\s+/g, ' ').trim();
    if (name.length > maxText) name = name.slice(0, maxText - 1) + '…';
    if (!name && !interactive) continue;
    const key = `${role}::${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!node.backendDOMNodeId) continue;
    if (candidates.length >= maxRefs) break;
    candidates.push({ node, role, name, interactive });
  }

  let boxes = new Map();
  if (withGeometry && candidates.length) {
    t = process.hrtime.bigint();
    boxes = await session._boxesBatch(candidates.map((c) => c.node.backendDOMNodeId));
    timings.domSnap = ms(t, process.hrtime.bigint());
  } else {
    timings.domSnap = 0;
  }

  for (const c of candidates) {
    const { node, role, name } = c;
    const flags = [];
    const disabled = session._prop(node, 'disabled');
    if (disabled === 'true') flags.push('disabled');
    const focused = session._prop(node, 'focused');
    if (focused === 'true') flags.push('focused');
    const checked = session._prop(node, 'checked');
    if (checked && checked !== 'false') flags.push(checked === 'true' ? 'checked' : checked);
    const expanded = session._prop(node, 'expanded');
    if (expanded) flags.push(expanded === 'true' ? 'expanded' : 'collapsed');
    const required = session._prop(node, 'required');
    if (required === 'true') flags.push('required');
    const value = session._axValue(node.value);
    ref += 1;
    const box = boxes.get(node.backendDOMNodeId) || null;
    const inViewport = box ? box.top >= -50 && box.top <= vpH : false;
    if (box && !inViewport) flags.push('offscreen');
    session.refs.set(ref, {
      ref, backendDOMNodeId: node.backendDOMNodeId, role, name, box, inViewport,
    });
    let line = `@${ref} ${role}`;
    if (name) line += ` "${name}"`;
    if (value) line += ` value="${value.slice(0, 40)}"`;
    if (flags.length) line += ` [${flags.join(',')}]`;
    lines.push({ line, inViewport, top: box ? box.top : 99999 });
  }

  const vp = lines.filter((l) => l.inViewport).sort((a, b) => a.top - b.top);
  const rest = lines.filter((l) => !l.inViewport);
  t = process.hrtime.bigint();
  const url = await session.currentUrl();
  timings.url = ms(t, process.hrtime.bigint());

  const header =
    `# ${url}\n# viewport ${vpW}x${vpH} | scrollY ${Math.round(scrollY)} | ` +
    `${vp.length} visible / ${lines.length} total refs`;
  let text = header + '\n' + vp.map((l) => l.line).join('\n');
  if (rest.length) {
    text += `\n--- offscreen (${rest.length}) ---\n` + rest.map((l) => l.line).join('\n');
  }
  timings.total = ms(t0, process.hrtime.bigint());
  return {
    snap: { text, refCount: lines.length, inViewport: vp.length, url },
    timings,
  };
}

// Instrumented new snap: wrap client.send to attribute wall time per method.
async function snapNewInstrumented(session, opts = {}) {
  const perCall = {};
  const orig = session.client.send.bind(session.client);
  session.client.send = async (method, params) => {
    const t0 = process.hrtime.bigint();
    try {
      return await orig(method, params);
    } finally {
      const dt = ms(t0, process.hrtime.bigint());
      if (!perCall[method]) perCall[method] = [];
      perCall[method].push(dt);
    }
  };
  const t0 = process.hrtime.bigint();
  let snap;
  try {
    snap = await session.snap(opts);
  } finally {
    session.client.send = orig;
  }
  const total = ms(t0, process.hrtime.bigint());
  const sum = (m) => (perCall[m] || []).reduce((a, b) => a + b, 0);
  return {
    snap,
    timings: {
      ax: sum('Accessibility.getFullAXTree'),
      layout: sum('Page.getLayoutMetrics'),
      domSnap: sum('DOMSnapshot.captureSnapshot'),
      url: sum('Page.getFrameTree'),
      total,
      raw: perCall,
    },
  };
}

function fingerprint(session, snap) {
  const rows = [];
  for (const [ref, meta] of session.refs) {
    rows.push({
      ref: Number(ref),
      role: meta.role,
      name: meta.name || '',
      inViewport: !!meta.inViewport,
      hasBox: !!meta.box,
      // geometry rounded to int already in harness
      top: meta.box ? meta.box.top : null,
      x: meta.box ? meta.box.x : null,
      y: meta.box ? meta.box.y : null,
    });
  }
  rows.sort((a, b) => a.ref - b.ref);
  return {
    url: snap.url,
    refCount: snap.refCount,
    inViewportCount: snap.inViewport,
    geoResolved: rows.filter((r) => r.hasBox).length,
    geoTotal: rows.length,
    header: snap.text.split('\n').slice(0, 2),
    // stable identity for comparison: ref -> role|name|inVp|hasBox
    sig: rows.map((r) => `${r.ref}|${r.role}|${r.name}|${r.inViewport ? 1 : 0}|${r.hasBox ? 1 : 0}`),
    rows,
  };
}

function compareFingerprints(oldFp, newFp) {
  const oldByRef = new Map(oldFp.rows.map((r) => [r.ref, r]));
  const newByRef = new Map(newFp.rows.map((r) => [r.ref, r]));
  const allRefs = new Set([...oldByRef.keys(), ...newByRef.keys()]);

  let roleNameMatch = 0;
  let inVpMatch = 0;
  let geoMatch = 0;
  let onlyOld = 0;
  let onlyNew = 0;
  const mismatches = [];

  for (const ref of [...allRefs].sort((a, b) => a - b)) {
    const o = oldByRef.get(ref);
    const n = newByRef.get(ref);
    if (!o) { onlyNew++; continue; }
    if (!n) { onlyOld++; continue; }
    const rnOk = o.role === n.role && o.name === n.name;
    const vpOk = o.inViewport === n.inViewport;
    const gOk = o.hasBox === n.hasBox;
    if (rnOk) roleNameMatch++;
    if (vpOk) inVpMatch++;
    if (gOk) geoMatch++;
    if (!rnOk || !vpOk || !gOk) {
      if (mismatches.length < 20) {
        mismatches.push({
          ref,
          old: { role: o.role, name: o.name, inViewport: o.inViewport, hasBox: o.hasBox },
          new: { role: n.role, name: n.name, inViewport: n.inViewport, hasBox: n.hasBox },
        });
      }
    }
  }

  const shared = oldFp.rows.length - onlyOld;
  return {
    oldRefs: oldFp.refCount,
    newRefs: newFp.refCount,
    oldInViewport: oldFp.inViewportCount,
    newInViewport: newFp.inViewportCount,
    oldGeo: `${oldFp.geoResolved}/${oldFp.geoTotal}`,
    newGeo: `${newFp.geoResolved}/${newFp.geoTotal}`,
    onlyOld,
    onlyNew,
    shared,
    roleNameMatch,
    inVpMatch,
    geoMatch,
    roleNameRate: shared ? roleNameMatch / shared : 1,
    inVpRate: shared ? inVpMatch / shared : 1,
    geoRate: shared ? geoMatch / shared : 1,
    headerOld: oldFp.header,
    headerNew: newFp.header,
    mismatches,
    perfect:
      onlyOld === 0 &&
      onlyNew === 0 &&
      roleNameMatch === shared &&
      inVpMatch === shared &&
      geoMatch === shared &&
      oldFp.geoResolved === newFp.geoResolved,
  };
}

(async () => {
  const s = new NoRunSession();
  await s.attach(await resolveEndpoint());
  const report = { N, pages: {}, generatedAt: new Date().toISOString() };

  console.log('DW_CDP =', process.env.DW_CDP || '(resolveEndpoint default)');
  console.log(`Runs per mode per page: ${N}\n`);

  for (const url of PAGES) {
    console.log('═'.repeat(72));
    console.log('PAGE', url);
    console.log('═'.repeat(72));
    await s.goto(url, { settle: 2000 });

    // Force cold cache for first new-mode measurement sequence
    s.invalidateViewportCache();

    // ── OLD (serial) ────────────────────────────────────────────────
    const oldTimes = [];
    const oldBreakdown = { ax: [], layout: [], domSnap: [], url: [], total: [] };
    let oldFp = null;
    for (let i = 0; i < N; i++) {
      const { snap, timings } = await snapOld(s);
      oldTimes.push(timings.total);
      for (const k of Object.keys(oldBreakdown)) {
        if (typeof timings[k] === 'number') oldBreakdown[k].push(timings[k]);
      }
      if (i === N - 1) oldFp = fingerprint(s, snap);
      process.stdout.write(`  old[${i}] ${fmt(timings.total)}ms ` +
        `(ax=${fmt(timings.ax)} lay=${fmt(timings.layout)} ds=${fmt(timings.domSnap)} url=${fmt(timings.url)})\n`);
    }

    // ── NEW (parallel + cache) ──────────────────────────────────────
    s.invalidateViewportCache();
    const newTimes = [];
    const newBreakdown = { ax: [], layout: [], domSnap: [], url: [], total: [] };
    let newFp = null;
    let layoutCallsPerSnap = [];
    for (let i = 0; i < N; i++) {
      const { snap, timings } = await snapNewInstrumented(s);
      newTimes.push(timings.total);
      for (const k of ['ax', 'layout', 'domSnap', 'url', 'total']) {
        if (typeof timings[k] === 'number') newBreakdown[k].push(timings[k]);
      }
      const nLay = (timings.raw['Page.getLayoutMetrics'] || []).length;
      layoutCallsPerSnap.push(nLay);
      if (i === N - 1) newFp = fingerprint(s, snap);
      process.stdout.write(`  new[${i}] ${fmt(timings.total)}ms ` +
        `(ax=${fmt(timings.ax)} lay=${fmt(timings.layout)} ds=${fmt(timings.domSnap)} url=${fmt(timings.url)} ` +
        `layoutCalls=${nLay})\n`);
    }

    // ── Correctness ─────────────────────────────────────────────────
    const cmp = compareFingerprints(oldFp, newFp);
    console.log('\n  CORRECTNESS');
    console.log(`    refs:     old=${cmp.oldRefs} new=${cmp.newRefs} onlyOld=${cmp.onlyOld} onlyNew=${cmp.onlyNew}`);
    console.log(`    inView:   old=${cmp.oldInViewport} new=${cmp.newInViewport} match=${(cmp.inVpRate * 100).toFixed(1)}%`);
    console.log(`    geometry: old=${cmp.oldGeo} new=${cmp.newGeo} match=${(cmp.geoRate * 100).toFixed(1)}%`);
    console.log(`    role/name match: ${(cmp.roleNameRate * 100).toFixed(1)}%`);
    console.log(`    header old: ${cmp.headerOld.join(' | ')}`);
    console.log(`    header new: ${cmp.headerNew.join(' | ')}`);
    console.log(`    PERFECT? ${cmp.perfect ? 'YES' : 'NO'}`);
    if (cmp.mismatches.length) {
      console.log('    sample mismatches:', JSON.stringify(cmp.mismatches.slice(0, 5), null, 2));
    }

    const oldAvg = avg(oldTimes);
    const newAvg = avg(newTimes);
    const speedup = oldAvg / newAvg;
    console.log('\n  TIMING SUMMARY (avg ± std ms)');
    console.log(`    OLD total:  ${fmt(oldAvg)} ± ${fmt(std(oldTimes))}`);
    console.log(`      ax=${fmt(avg(oldBreakdown.ax))} layout=${fmt(avg(oldBreakdown.layout))} ` +
      `ds=${fmt(avg(oldBreakdown.domSnap))} url=${fmt(avg(oldBreakdown.url))}`);
    console.log(`    NEW total:  ${fmt(newAvg)} ± ${fmt(std(newTimes))}`);
    console.log(`      ax=${fmt(avg(newBreakdown.ax))} layout=${fmt(avg(newBreakdown.layout))} ` +
      `ds=${fmt(avg(newBreakdown.domSnap))} url=${fmt(avg(newBreakdown.url))}`);
    console.log(`    speedup:    ${speedup.toFixed(2)}x  (saved ${fmt(oldAvg - newAvg)}ms)`);
    console.log(`    layout CDP calls/snap (new): first=${layoutCallsPerSnap[0]} later=${layoutCallsPerSnap.slice(1).join(',')}`);
    console.log('');

    report.pages[url] = {
      old: {
        times: oldTimes,
        avg: oldAvg,
        std: std(oldTimes),
        breakdownAvg: Object.fromEntries(
          Object.entries(oldBreakdown).map(([k, v]) => [k, avg(v)]),
        ),
        fingerprint: {
          refCount: oldFp.refCount,
          inViewportCount: oldFp.inViewportCount,
          geo: `${oldFp.geoResolved}/${oldFp.geoTotal}`,
          header: oldFp.header,
        },
      },
      new: {
        times: newTimes,
        avg: newAvg,
        std: std(newTimes),
        breakdownAvg: Object.fromEntries(
          Object.entries(newBreakdown).map(([k, v]) => [k, avg(v)]),
        ),
        layoutCallsPerSnap,
        fingerprint: {
          refCount: newFp.refCount,
          inViewportCount: newFp.inViewportCount,
          geo: `${newFp.geoResolved}/${newFp.geoTotal}`,
          header: newFp.header,
        },
      },
      speedup,
      savedMs: oldAvg - newAvg,
      correctness: cmp,
    };
  }

  // ── Scroll correctness: scrollY must update; dims stay cached ─────
  console.log('═'.repeat(72));
  console.log('SCROLL / CACHE sanity (Wikipedia)');
  console.log('═'.repeat(72));
  await s.goto(PAGES[1], { settle: 1500 });
  s.invalidateViewportCache();
  const a = await snapNewInstrumented(s);
  const headerA = a.snap.text.split('\n')[1];
  await s.scroll(1200);
  const b = await snapNewInstrumented(s);
  const headerB = b.snap.text.split('\n')[1];
  const scrollY = (h) => {
    const m = /scrollY\s+(\d+)/.exec(h);
    return m ? Number(m[1]) : null;
  };
  const syA = scrollY(headerA);
  const syB = scrollY(headerB);
  console.log('  before scroll:', headerA, 'layoutCalls', (a.timings.raw['Page.getLayoutMetrics'] || []).length);
  console.log('  after scroll: ', headerB, 'layoutCalls', (b.timings.raw['Page.getLayoutMetrics'] || []).length);
  console.log(`  scrollY changed: ${syA} -> ${syB} (${syB > syA ? 'OK' : 'CHECK'})`);
  console.log(`  layout avoided after warm cache: ${(b.timings.raw['Page.getLayoutMetrics'] || []).length === 0 ? 'YES' : 'NO'}`);

  report.scrollSanity = {
    headerBefore: headerA,
    headerAfter: headerB,
    scrollYBefore: syA,
    scrollYAfter: syB,
    layoutCallsBefore: (a.timings.raw['Page.getLayoutMetrics'] || []).length,
    layoutCallsAfter: (b.timings.raw['Page.getLayoutMetrics'] || []).length,
  };

  fs.writeFileSync('/tmp/dwright-bench-optimized.json', JSON.stringify(report, null, 2));
  fs.writeFileSync(
    '/tmp/dwright-correctness-diff.json',
    JSON.stringify(
      Object.fromEntries(
        Object.entries(report.pages).map(([u, p]) => [u, p.correctness]),
      ),
      null,
      2,
    ),
  );

  console.log('\nWrote /tmp/dwright-bench-optimized.json');
  console.log('Wrote /tmp/dwright-correctness-diff.json');

  // Exit non-zero if correctness failed hard (ref sets diverge a lot)
  const bad = Object.values(report.pages).some(
    (p) => p.correctness.roleNameRate < 0.98 || p.correctness.inVpRate < 0.98 || p.correctness.geoRate < 0.98,
  );
  await s.close();
  process.exit(bad ? 2 : 0);
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
