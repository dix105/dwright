/**
 * probe-alternatives.js — is there a BETTER way than regex-on-pageText?
 *
 * Hypothesis: the CDP `DOM` domain has its own selector engine
 * (DOM.querySelector / DOM.querySelectorAll) and its own HTML serializer
 * (DOM.getOuterHTML). Those live in the DOM domain, NOT Runtime — so if the
 * gate is Runtime-only, real CSS selectors should work.
 *
 * Also testing:
 *  - DOMSnapshot with full node arrays (tag names, attributes, parent indices)
 *    => lets you rebuild the real DOM tree locally, in Node.
 *  - Network.getResponseBody => read the site's own API responses.
 *  - Page.getResourceContent => read raw HTML of loaded resources.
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

  const bodies = [];
  c.on('Network.responseReceived', (e) => {
    if (/json|api/i.test(e.response.mimeType + e.response.url)) {
      bodies.push({ id: e.requestId, url: e.response.url, mime: e.response.mimeType });
    }
  });

  await page.goto('https://en.wikipedia.org/wiki/Mars', { waitUntil: 'load', timeout: 60000 });
  await new Promise((r) => setTimeout(r, 2500));

  const results = {};

  // ---- 1. Does the DOM domain's own selector engine work? ----
  try {
    const { root } = await c.send('DOM.getDocument', { depth: -1, pierce: false });
    results.getDocument = `OK rootId=${root.nodeId}`;

    const q = await c.send('DOM.querySelector', { nodeId: root.nodeId, selector: 'table.infobox' });
    results.querySelector = q.nodeId ? `OK nodeId=${q.nodeId}` : 'returned 0';

    const qa = await c.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: 'table.infobox tr' });
    results.querySelectorAll = `OK ${qa.nodeIds.length} rows matched`;

    // ---- 2. Can we serialize matched nodes to HTML? ----
    if (qa.nodeIds.length) {
      const html = await c.send('DOM.getOuterHTML', { nodeId: qa.nodeIds[0] });
      results.getOuterHTML = `OK ${html.outerHTML.length} chars: ${html.outerHTML.slice(0, 120).replace(/\s+/g, ' ')}`;

      // structured infobox extraction, no Runtime, no regex-on-flat-text
      const rows = [];
      for (const id of qa.nodeIds.slice(0, 12)) {
        const { outerHTML } = await c.send('DOM.getOuterHTML', { nodeId: id });
        const label = (outerHTML.match(/<th[^>]*>([\s\S]*?)<\/th>/) || [])[1];
        const value = (outerHTML.match(/<td[^>]*>([\s\S]*?)<\/td>/) || [])[1];
        const strip = (s) => (s || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
        if (label && value) rows.push({ label: strip(label), value: strip(value).slice(0, 70) });
      }
      results.structuredRows = rows;
    }

    // ---- 3. Attribute access without Runtime ----
    const links = await c.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: 'a[href]' });
    if (links.nodeIds.length) {
      const attrs = await c.send('DOM.getAttributes', { nodeId: links.nodeIds[5] });
      results.getAttributes = `OK ${attrs.attributes.slice(0, 6).join(' ')}`;
    }
    results.linkCount = links.nodeIds.length;
  } catch (e) {
    results.domDomainError = e.message.split('\n')[0];
  }

  // ---- 4. Full DOM reconstruction via DOMSnapshot node arrays ----
  try {
    const snap = await c.send('DOMSnapshot.captureSnapshot', { computedStyles: [], includeDOMRects: false });
    const doc = snap.documents[0];
    results.domSnapshotNodes = {
      nodeCount: doc.nodes.nodeName ? doc.nodes.nodeName.length : 0,
      hasAttributes: !!doc.nodes.attributes,
      hasParentIndex: !!doc.nodes.parentIndex,
      hasNodeValue: !!doc.nodes.nodeValue,
      stringTableSize: snap.strings.length,
    };
  } catch (e) {
    results.domSnapshotError = e.message.split('\n')[0];
  }

  // ---- 5. Reading the site's own API responses ----
  try {
    if (bodies.length) {
      const target = bodies[0];
      const body = await c.send('Network.getResponseBody', { requestId: target.id });
      results.networkBody = `OK ${target.url.slice(0, 60)} -> ${body.body.length} chars`;
    } else {
      results.networkBody = 'no JSON/API responses captured on this page';
    }
  } catch (e) {
    results.networkBodyError = e.message.split('\n')[0];
  }

  // ---- 6. Raw HTML of the page itself ----
  try {
    const { frameTree } = await c.send('Page.getFrameTree');
    const rc = await c.send('Page.getResourceContent', {
      frameId: frameTree.frame.id, url: frameTree.frame.url,
    });
    results.getResourceContent = `OK ${rc.content.length} chars of raw HTML`;
  } catch (e) {
    results.getResourceContentError = e.message.split('\n')[0];
  }

  console.log(JSON.stringify(results, null, 2));
  await page.close();
  process.exit(0);
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
