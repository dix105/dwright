const { NoRunSession } = require('./norun');
const { resolveEndpoint } = require('./resolve');
(async () => {
  const s = new NoRunSession();
  await s.attach(await resolveEndpoint());
  await s.goto('https://api.ipify.org?format=json', { settle: 1200 });
  console.log('EXIT IP:', (await s.pageText({maxChars:200})).trim());
  await s.goto('https://httpbin.org/headers', { settle: 1500 });
  console.log('HEADERS:', (await s.pageText({maxChars:1200})).replace(/\s+/g,' ').slice(0,700));
  await s.close();
  process.exit(0);
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
