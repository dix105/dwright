const { chromium } = require('playwright-core');
(async () => {
  const b = await chromium.connectOverCDP(process.env.DW_CDP || 'http://127.0.0.1:9222');
  const ctx = b.contexts()[0];
  const page = await ctx.newPage();
  await page.goto('https://news.ycombinator.com', { waitUntil: 'load', timeout: 60000 });
  await page.waitForTimeout(1500);
  const client = await ctx.newCDPSession(page);

  const tests = [
    ['Runtime.evaluate', { expression: '1+1', returnByValue: true }],
    ['DOM.getDocument', { depth: 1 }],
    ['Accessibility.getFullAXTree', {}],
    ['Page.captureScreenshot', { format: 'jpeg', quality: 40 }],
    ['Input.dispatchMouseEvent', { type: 'mouseMoved', x: 10, y: 10 }],
    ['Network.enable', {}],
    ['DOMSnapshot.captureSnapshot', { computedStyles: [] }],
    ['Page.navigate', { url: 'https://news.ycombinator.com/newest' }],
    ['Runtime.callFunctionOn', { functionDeclaration: 'function(){return 1}', executionContextId: 1 }],
  ];
  for (const [method, params] of tests) {
    try {
      const r = await client.send(method, params);
      const size = JSON.stringify(r).length;
      console.log(`ALLOW  ${method}  (${size} bytes)`);
    } catch (e) {
      console.log(`BLOCK  ${method}  -> ${e.message.split('\n')[0].slice(0, 90)}`);
    }
  }
  // Playwright-level ops
  try { const t = await page.title(); console.log('ALLOW  page.title() ->', t.slice(0,40)); }
  catch(e){ console.log('BLOCK  page.title() ->', e.message.split('\n')[0].slice(0,80)); }
  try { await page.click('a'); console.log('ALLOW  page.click()'); }
  catch(e){ console.log('BLOCK  page.click() ->', e.message.split('\n')[0].slice(0,80)); }
  try { const c = await page.content(); console.log('ALLOW  page.content() ->', c.length, 'chars'); }
  catch(e){ console.log('BLOCK  page.content() ->', e.message.split('\n')[0].slice(0,80)); }
  await page.close();
  process.exit(0);
})().catch(e => { console.error('FATAL:', e.message.split('\n')[0]); process.exit(1); });
