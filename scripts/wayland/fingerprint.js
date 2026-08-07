#!/usr/bin/env node
/**
 * Extract bot.sannysoft.com fingerprint rows via NoRunSession.
 * Usage: DW_CDP=http://127.0.0.1:9500 node scripts/wayland/fingerprint.js
 */
const fs = require('fs');
const { NoRunSession } = require('/root/dwright/src/norun');

const CDP = process.env.DW_CDP || 'http://127.0.0.1:9500';
const OUT = process.env.OUT || '/tmp/wayland-logs/fingerprint-wayland.txt';

(async () => {
  const s = new NoRunSession();
  await s.attach(CDP);
  console.log('attached', CDP);
  await s.goto('https://bot.sannysoft.com', { settle: 4500 });
  console.log('url', await s.currentUrl());

  // Pull many table rows — same technique as task description
  const rows = await s.q.extract('table tr', { limit: 80 });
  const lines = [];
  for (const r of rows) {
    const t = (r.text || '').replace(/\s+/g, ' ').trim();
    if (t) {
      lines.push(t);
      console.log(t);
    }
  }

  // Also try specific common cells if present
  try {
    const more = await s.q.extract('tr', { limit: 120 });
    for (const r of more) {
      const t = (r.text || '').replace(/\s+/g, ' ').trim();
      if (t && !lines.includes(t)) {
        // keep only fingerprint-ish lines
        if (/webdriver|webgl|plugin|language|chrome|screen|window|outer|inner|vendor|renderer|hairline|permission|notification|broken image/i.test(t)) {
          lines.push(t);
          console.log('[extra]', t);
        }
      }
    }
  } catch (e) {
    console.log('extra extract skip', e.message);
  }

  fs.writeFileSync(OUT, lines.join('\n') + '\n');
  console.log('wrote', OUT, 'lines', lines.length);
  await s.close();
})().catch((e) => {
  console.error('FAIL', e);
  process.exit(1);
});
