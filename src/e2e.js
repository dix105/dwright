/**
 * e2e test: prove the harness does real work.
 *  1. launch + navigate
 *  2. compressed snapshot
 *  3. resolve a @ref and click it
 *  4. run a multi-step script block in ONE call (the key efficiency claim)
 */
const { Session, runScript } = require('./dwright');

(async () => {
  const s = new Session();
  await s.launch({ headless: true });

  // --- 1. navigate + snapshot ---
  const status = await s.goto('https://news.ycombinator.com');
  console.log(`[1] goto status=${status}`);

  const snapshot = await s.snap({ includeOffscreen: false });
  console.log(`[2] snapshot: ${snapshot.text.length} chars, ${snapshot.refs.length} refs`);
  console.log('--- first 8 lines ---');
  console.log(snapshot.text.split('\n').slice(0, 8).join('\n'));

  // --- 3. find a story link by ref and click it ---
  const storyRef = snapshot.refs.find(
    (r) => r.role === 'link' && r.name.length > 25 && r.hint && r.hint.startsWith('a[href')
  );
  if (storyRef) {
    console.log(`\n[3] clicking @${storyRef.ref} "${storyRef.name.slice(0, 50)}"`);
    try {
      await s.click(`@${storyRef.ref}`);
      console.log(`[3] now at: ${s.page.url().slice(0, 80)}`);
    } catch (e) {
      console.log(`[3] click failed: ${e.message.split('\n')[0]}`);
    }
  }

  // --- 4. THE KEY TEST: multi-step flow in a single script call ---
  console.log('\n[4] running 5-step flow as ONE script block...');
  const t0 = Date.now();
  const res = await runScript(
    s,
    `
    // Step 1: go to HN front page
    await goto('https://news.ycombinator.com');

    // Step 2: extract all story titles + points WITHOUT sending DOM to the model
    const stories = await js(() => {
      const rows = [...document.querySelectorAll('tr.athing')];
      return rows.slice(0, 10).map(row => {
        const link = row.querySelector('.titleline a');
        const sub = row.nextElementSibling;
        const score = sub ? sub.querySelector('.score') : null;
        const age = sub ? sub.querySelector('.age') : null;
        return {
          title: link ? link.innerText : null,
          url: link ? link.href : null,
          points: score ? parseInt(score.innerText) : 0,
          age: age ? age.innerText : null,
        };
      });
    });

    // Step 3: filter + sort in-process (no LLM round trip)
    const top = stories.filter(s => s.points > 20).sort((a,b) => b.points - a.points);

    // Step 4: navigate to the highest scoring one
    if (top.length) {
      await goto(top[0].url.startsWith('http') ? top[0].url : 'https://news.ycombinator.com/' + top[0].url);
    }

    // Step 5: report
    print('extracted ' + stories.length + ' stories, ' + top.length + ' above 20 points');
    print('top story: ' + (top[0] ? top[0].title + ' (' + top[0].points + ' pts)' : 'none'));
    print('final url: ' + page.url().slice(0, 70));
    return { count: stories.length, top: top[0] ? top[0].title : null };
  `
  );
  const dt = Date.now() - t0;

  console.log(`[4] error: ${res.error || 'none'}`);
  console.log(`[4] output:\n${res.output}`);
  console.log(`[4] returned: ${JSON.stringify(res.result)}`);
  console.log(`[4] elapsed: ${dt}ms  <- this was 5 browser steps in ONE agent call`);

  await s.close();
  console.log('\nDONE');
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
