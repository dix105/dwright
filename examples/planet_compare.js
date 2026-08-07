const { NoRunSession } = require('../src/norun');

function extractFacts(text, planet) {
  const lines = text.split(/\n+/).map(s => s.trim()).filter(Boolean);
  const wanted = ['Diameter', 'Equatorial radius', 'Surface gravity', 'Length of day', 'Orbital period', 'Moons'];
  const out = {};
  for (const line of lines) {
    for (const key of wanted) {
      if (!(key in out) && line.toLowerCase().startsWith(key.toLowerCase())) out[key] = line;
    }
  }
  return { planet, facts: out, sample: lines.slice(0, 80) };
}

(async () => {
  const endpoint = process.env.DW_CDP || 'http://127.0.0.1:55637';
  const s = new NoRunSession();
  await s.attach(endpoint);
  const results = [];
  for (const [planet, url] of [
    ['Mars', 'https://en.wikipedia.org/wiki/Mars'],
    ['Jupiter', 'https://en.wikipedia.org/wiki/Jupiter'],
  ]) {
    await s.goto(url, { settle: 1800 });
    const snap = await s.snap({ maxRefs: 120, maxText: 100 });
    console.log(`SNAPSHOT ${planet}\n${snap.text.slice(0, 5000)}\n`);
    const text = await s.pageText({ maxChars: 30000 });
    console.log(`TEXT ${planet} chars=${text.length}\n${text.slice(0, 5000)}\n`);
    results.push(extractFacts(text, planet));
  }
  await s.close();
  console.log('RESULTS_JSON');
  console.log(JSON.stringify(results, null, 2));
})();
