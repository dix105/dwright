/**
 * e2e-norun.js — prove the Runtime-free harness drives the real Donut profile.
 * Steps: navigate -> snapshot -> click a @ref -> read text -> search flow.
 */
const { NoRunSession } = require('./norun');
const { resolveEndpoint } = require('./resolve');

(async () => {
  const s = new NoRunSession();
  const ENDPOINT = await resolveEndpoint();
  await s.attach(ENDPOINT);
  console.log(`[attach] ${ENDPOINT}`);

  // 1. navigate
  await s.goto('https://news.ycombinator.com');
  console.log(`[1] url: ${await s.currentUrl()}`);

  // 2. compressed snapshot from AX tree (no Runtime)
  const t0 = Date.now();
  const snap = await s.snap();
  console.log(`[2] snapshot: ${snap.text.length} chars, ${snap.refCount} refs, ${snap.inViewport} visible (${Date.now() - t0}ms)`);
  console.log('--- head ---');
  console.log(snap.text.split('\n').slice(0, 10).join('\n'));

  // 3. read page text without Runtime
  const txt = await s.pageText({ maxChars: 600 });
  console.log(`\n[3] pageText: ${txt.length} chars`);
  console.log(txt.split('\n').slice(0, 6).join(' | '));

  // 4. click a real story link via synthesized mouse event
  const line = snap.text.split('\n').find((l) => /^@\d+ link "/.test(l) && l.length > 30);
  if (line) {
    const ref = line.match(/^@(\d+)/)[1];
    console.log(`\n[4] clicking @${ref}: ${line.slice(0, 70)}`);
    const r = await s.click(`@${ref}`, { settle: 2500 });
    console.log(`[4] clicked at ${r.at}, now: ${(await s.currentUrl()).slice(0, 80)}`);
  }

  // 5. full search flow: navigate, snapshot, type, submit
  console.log('\n[5] search flow on DuckDuckGo...');
  await s.goto('https://duckduckgo.com');
  const s2 = await s.snap();
  const searchLine = s2.text.split('\n').find((l) => /(searchbox|textbox|combobox)/.test(l));
  if (searchLine) {
    const ref = searchLine.match(/^@(\d+)/)[1];
    console.log(`[5] found input: ${searchLine.slice(0, 60)}`);
    await s.type(`@${ref}`, 'donutbrowser cdp', { instant: false });
    await s.press('Enter');
    await new Promise((r) => setTimeout(r, 3500));
    console.log(`[5] after search: ${(await s.currentUrl()).slice(0, 90)}`);
    const results = await s.pageText({ maxChars: 500 });
    console.log(`[5] results text: ${results.slice(0, 300).replace(/\n/g, ' | ')}`);
  } else {
    console.log('[5] no search input found in snapshot');
  }

  const shot = await s.screenshot('/root/dwright/proof.jpg');
  console.log(`\n[6] screenshot -> ${shot}`);

  await s.close();
  console.log('DONE');
  process.exit(0);
})().catch((e) => {
  console.error('FATAL:', e.message);
  process.exit(1);
});
