/**
 * probe-more.js — how far does the non-Runtime surface actually go?
 * Testing: XPath search, network body capture on an API-driven site,
 * form value reading, and node-level text extraction.
 */
const { chromium } = require('playwright-core');
const ENDPOINT = process.env.DW_CDP || 'http://127.0.0.1:55637';

(async () => {
  const b = await chromium.connectOverCDP(ENDPOINT);
  const ctx = b.contexts()[0];
  const page = await ctx.newPage();
  const c = await ctx.newCDPSession(page);
  await c.send('Page.enable');
  await c.send('DOM.enable');
  await c.send('Network.enable');

  const captured = [];
  c.on('Network.responseReceived', (e) => {
    const u = e.response.url;
    if (/\.json|\/api\/|graphql/i.test(u) || /json/i.test(e.response.mimeType)) {
      captured.push({ id: e.requestId, url: u, mime: e.response.mimeType, status: e.response.status });
    }
  });

  const out = {};

  // --- XPath support (DOM.performSearch handles CSS *and* XPath) ---
  await page.goto('https://en.wikipedia.org/wiki/Mars', { waitUntil: 'load', timeout: 60000 });
  await new Promise((r) => setTimeout(r, 2000));
  try {
    const s = await c.send('DOM.performSearch', {
      query: '//table[contains(@class,"infobox")]//th[contains(text(),"Mean radius")]/following-sibling::td',
    });
    out.xpathSearch = `OK ${s.resultCount} results`;
    if (s.resultCount) {
      const r = await c.send('DOM.getSearchResults', { searchId: s.searchId, fromIndex: 0, toIndex: 1 });
      const html = await c.send('DOM.getOuterHTML', { nodeId: r.nodeIds[0] });
      out.xpathValue = html.outerHTML.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
    }
    await c.send('DOM.discardSearchResults', { searchId: s.searchId });
  } catch (e) { out.xpathError = e.message.split('\n')[0]; }

  // --- describeNode gives nodeValue / text without Runtime ---
  try {
    const { root } = await c.send('DOM.getDocument', { depth: -1 });
    const q = await c.send('DOM.querySelector', { nodeId: root.nodeId, selector: 'h1' });
    const desc = await c.send('DOM.describeNode', { nodeId: q.nodeId, depth: -1 });
    const collect = (n, acc = []) => {
      if (n.nodeType === 3 && n.nodeValue) acc.push(n.nodeValue);
      for (const ch of n.children || []) collect(ch, acc);
      return acc;
    };
    out.h1Text = collect(desc.node).join(' ').trim();
  } catch (e) { out.describeError = e.message.split('\n')[0]; }

  // --- Network body capture on an API-driven site ---
  captured.length = 0;
  try {
    await page.goto('https://news.ycombinator.com', { waitUntil: 'load', timeout: 60000 });
    await new Promise((r) => setTimeout(r, 2000));
    out.hnCaptured = captured.length;

    // A site that definitely fires XHR/JSON
    captured.length = 0;
    await page.goto('https://httpbin.org/json', { waitUntil: 'load', timeout: 60000 });
    await new Promise((r) => setTimeout(r, 2500));
    if (captured.length) {
      const t = captured[0];
      const body = await c.send('Network.getResponseBody', { requestId: t.id });
      out.networkBody = `OK ${t.url.slice(0, 50)} status=${t.status} -> ${body.body.slice(0, 120).replace(/\s+/g, ' ')}`;
    } else {
      out.networkBody = 'nothing captured';
    }
  } catch (e) { out.networkError = e.message.split('\n')[0]; }

  console.log(JSON.stringify(out, null, 2));
  await page.close();
  process.exit(0);
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
