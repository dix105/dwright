const { NoRunSession } = require('../src/norun');

function norm(text) { return text.replace(/\s+/g, ' ').trim(); }
function firstMatch(s, re) { const m = s.match(re); return m ? m[1].trim() : null; }
function extract(planet, source, raw) {
  const s = norm(raw);
  return {
    planet, source,
    orbitalPeriod: firstMatch(s, /Orbital period \(sidereal\)\s+(.{0,80}?)(?=Orbital period \(synodic\)|Average orbital speed)/i),
    satellites: firstMatch(s, /(?:Known satellites|Satellites)\s+(.{0,80}?)(?=Physical characteristics|Mean radius)/i),
    meanRadius: firstMatch(s, /Mean radius\s+(.{0,50}?)(?=Equatorial radius)/i),
    surfaceGravity: firstMatch(s, /Surface gravity\s+(.{0,50}?)(?=Moment of inertia|Escape velocity)/i),
    rotation: firstMatch(s, /Sidereal rotation period\s+(.{0,70}?)(?=Equatorial rotation velocity|Axial tilt)/i),
  };
}
async function runPage(s, planet, source, url) {
  await s.goto(url, { settle: 2200 });
  const snap = await s.snap({ maxRefs: 180, maxText: 90 });
  console.log(`VISIT ${source}/${planet} url=${snap.url} refs=${snap.refCount} viewport=${snap.inViewport}`);
  // Perception-driven interaction: Wikipedia exposes a language control; open it only when present.
  const lang = [...s.refs.values()].find(r => /languages/i.test(r.name));
  if (lang) {
    console.log(`DECISION: language control found as @${lang.ref}; clicking and dismissing popup`);
    await s.click(`@${lang.ref}`, { settle: 500 });
    await s.press('Escape');
  } else {
    console.log('DECISION: no language control; continuing without popup interaction');
  }
  const text = await s.pageText({ maxChars: 50000 });
  const facts = extract(planet, source, text);
  console.log('FACTS', JSON.stringify(facts));
  return { facts, textLength: text.length, snapshot: snap.text.slice(0, 2200) };
}
(async () => {
  const s = new NoRunSession();
  await s.attach(process.env.DW_CDP || 'http://127.0.0.1:55637');
  const output = {};
  output.marsWiki = await runPage(s, 'Mars', 'Wikipedia', 'https://en.wikipedia.org/wiki/Mars');
  output.jupiterWiki = await runPage(s, 'Jupiter', 'Wikipedia', 'https://en.wikipedia.org/wiki/Jupiter');
  output.marsNASA = await runPage(s, 'Mars', 'NASA', 'https://science.nasa.gov/mars/facts/');
  output.jupiterNASA = await runPage(s, 'Jupiter', 'NASA', 'https://science.nasa.gov/jupiter/facts/');
  console.log('SYNTHESIS_JSON');
  console.log(JSON.stringify(output, null, 2));
  // The attached browser may keep the transport alive; force a clean script exit after real extraction.
  process.exit(0);
})().catch(err => { console.error('RUN_ERROR', err.stack || err); process.exitCode = 1; });
