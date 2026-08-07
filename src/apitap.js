/**
 * apitap.js — discover and replay a site's OWN API from inside the browser.
 *
 * WHY THIS BEATS DOM SCRAPING
 * Aside's x-twitter and youtube skills don't drive a browser tab at all — they call
 * the site's internal endpoints directly. Their blog explains the reasoning: when the
 * page blocks the normal path, capture the network requests, work out the internal
 * API, and use that. "The request looks identical to the site's own request, so it
 * does not get flagged as a bot."
 *
 * That property is the whole point. A replayed request carries the same session
 * cookies, the same auth headers, the same client version headers — because it *is*
 * the site's own request shape, issued from the site's own origin.
 *
 * Three additional wins over scraping:
 *   - Structured JSON instead of parsed markup; no selector rot on redesign.
 *   - One request instead of a full page render (no images, CSS, or JS execution).
 *   - Works on gated profiles: this uses the Network domain, never Runtime.
 *
 * WORKFLOW
 *   1. tap.record()        start capturing
 *   2. drive the page normally (the site issues its own XHR/fetch calls)
 *   3. tap.stop()          get the captured API calls, with bodies
 *   4. tap.replay(call)    re-issue one with modified params
 */

class ApiTap {
  /**
   * @param {import('./norun').NoRunSession} session
   */
  constructor(session) {
    this.s = session;
    this.client = session.client;
    this.calls = new Map();      // requestId -> record
    this.recording = false;
    this._handlers = null;
  }

  /**
   * Start capturing network traffic.
   * @param {{filter?: RegExp, includeAll?: boolean}} opts
   *   filter — only keep URLs matching this (default: JSON/API-looking requests)
   */
  async record({ filter = null, includeAll = false } = {}) {
    await this.client.send('Network.enable');
    this.calls.clear();
    this.recording = true;

    const looksLikeApi = (url, mime = '') =>
      includeAll ||
      (filter ? filter.test(url) : false) ||
      /\/api\/|\/graphql|\.json(\?|$)|\/v\d+\//i.test(url) ||
      /json/i.test(mime);

    const onRequest = (e) => {
      if (!this.recording) return;
      const { request, requestId, type } = e;
      if (type === 'Image' || type === 'Font' || type === 'Stylesheet' || type === 'Media') return;
      if (!looksLikeApi(request.url)) return;
      this.calls.set(requestId, {
        requestId,
        url: request.url,
        method: request.method,
        headers: request.headers,
        postData: request.postData || null,
        type,
        status: null,
        mime: null,
        body: null,
        ts: Date.now(),
      });
    };

    const onResponse = (e) => {
      if (!this.recording) return;
      const rec = this.calls.get(e.requestId);
      if (rec) {
        rec.status = e.response.status;
        rec.mime = e.response.mimeType;
      } else if (looksLikeApi(e.response.url, e.response.mimeType)) {
        this.calls.set(e.requestId, {
          requestId: e.requestId,
          url: e.response.url,
          method: 'GET',
          headers: {},
          postData: null,
          status: e.response.status,
          mime: e.response.mimeType,
          body: null,
          ts: Date.now(),
        });
      }
    };

    this._handlers = { onRequest, onResponse };
    this.client.on('Network.requestWillBeSent', onRequest);
    this.client.on('Network.responseReceived', onResponse);
    return this;
  }

  /**
   * Stop capturing and fetch response bodies.
   * @returns {Promise<Array>} captured calls, newest last
   */
  async stop({ withBodies = true, maxBodyChars = 200000 } = {}) {
    this.recording = false;
    if (this._handlers) {
      this.client.off('Network.requestWillBeSent', this._handlers.onRequest);
      this.client.off('Network.responseReceived', this._handlers.onResponse);
      this._handlers = null;
    }

    const out = [...this.calls.values()].sort((a, b) => a.ts - b.ts);
    if (withBodies) {
      for (const rec of out) {
        try {
          const r = await this.client.send('Network.getResponseBody', { requestId: rec.requestId });
          const full = r.base64Encoded
            ? Buffer.from(r.body, 'base64').toString('utf8')
            : r.body;

          // Parse the COMPLETE body before truncating. Truncating first silently
          // breaks JSON.parse on any response larger than the cap — which is exactly
          // the responses worth capturing.
          const looksJson = /json/i.test(rec.mime || '') || /^\s*[{[]/.test(full);
          if (looksJson) {
            try { rec.json = JSON.parse(full); } catch (_) { /* genuinely not json */ }
          }

          rec.bodyBytes = full.length;
          rec.truncated = full.length > maxBodyChars;
          rec.body = full.slice(0, maxBodyChars);
        } catch (_) {
          rec.body = null; // body evicted from the cache
        }
      }
    }
    return out;
  }

  /**
   * Replay a captured call from INSIDE the page's origin, so cookies, auth headers,
   * and client-version headers all match the site's own requests.
   *
   * Implemented via Fetch interception rather than Runtime: we navigate a throwaway
   * request and rewrite it. On profiles where Runtime is gated this is the only way
   * to issue an arbitrary request with the page's credentials.
   *
   * @param {object} call a record from stop()
   * @param {{url?:string, postData?:string, headers?:object}} overrides
   */
  async replay(call, overrides = {}) {
    const url = overrides.url || call.url;
    const method = overrides.method || call.method || 'GET';
    const headers = { ...call.headers, ...(overrides.headers || {}) };
    const postData = overrides.postData !== undefined ? overrides.postData : call.postData;

    // Strip hop-by-hop / auto-managed headers that must not be forged.
    for (const h of [':method', ':path', ':scheme', ':authority', 'content-length', 'host']) {
      delete headers[h];
    }

    await this.client.send('Fetch.enable', {
      patterns: [{ urlPattern: url, requestStage: 'Request' }],
    });

    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('replay timeout')), 30000);

      const onPaused = async (e) => {
        try {
          if (e.request.url !== url) {
            await this.client.send('Fetch.continueRequest', { requestId: e.requestId });
            return;
          }
          await this.client.send('Fetch.continueRequest', {
            requestId: e.requestId,
            method,
            postData: postData ? Buffer.from(postData).toString('base64') : undefined,
            headers: Object.entries(headers).map(([name, value]) => ({ name, value: String(value) })),
          });
        } catch (err) {
          clearTimeout(timer);
          this.client.off('Fetch.requestPaused', onPaused);
          reject(err);
        }
      };

      const onResponse = async (e) => {
        if (e.response.url !== url) return;
        clearTimeout(timer);
        this.client.off('Fetch.requestPaused', onPaused);
        this.client.off('Network.responseReceived', onResponse);
        try {
          const body = await this.client.send('Network.getResponseBody', { requestId: e.requestId });
          const text = body.base64Encoded
            ? Buffer.from(body.body, 'base64').toString('utf8')
            : body.body;
          let json = null;
          try { json = JSON.parse(text); } catch (_) {}
          resolve({ status: e.response.status, mime: e.response.mimeType, text, json });
        } catch (err) {
          resolve({ status: e.response.status, mime: e.response.mimeType, text: null, error: err.message });
        }
      };

      this.client.on('Fetch.requestPaused', onPaused);
      this.client.on('Network.responseReceived', onResponse);
    });

    await this.client.send('Page.navigate', { url });
    const result = await done;
    await this.client.send('Fetch.disable').catch(() => {});
    return result;
  }

  /**
   * Convenience: GET a JSON endpoint using the browser's session (cookies, TLS
   * fingerprint, proxy — everything the site expects), and return parsed JSON.
   *
   * Implementation note: do NOT read this back with pageText(). That reconstructs
   * text from DOM nodes, and Chrome's JSON viewer re-renders long payloads with
   * inserted whitespace and collapsed nodes — the result no longer parses. Instead
   * we capture the raw response body off the network layer, which is byte-exact.
   */
  async getJson(url, { settle = 1200, timeout = 30000 } = {}) {
    await this.client.send('Network.enable');

    let requestId = null;
    const onResponse = (e) => {
      if (e.response.url === url || e.response.url === url.replace(/\+/g, '%20')) {
        requestId = e.requestId;
      }
    };
    this.client.on('Network.responseReceived', onResponse);

    let finished = null;
    const onFinished = (e) => { if (e.requestId === requestId) finished = e; };
    this.client.on('Network.loadingFinished', onFinished);

    try {
      await this.s.goto(url, { settle, timeout });

      // Give the body a moment to land in the network cache.
      for (let i = 0; i < 20 && !requestId; i++) await new Promise((r) => setTimeout(r, 100));
      if (!requestId) return { ok: false, json: null, text: null, error: 'response not captured' };

      const r = await this.client.send('Network.getResponseBody', { requestId });
      const text = r.base64Encoded
        ? Buffer.from(r.body, 'base64').toString('utf8')
        : r.body;

      try { return { ok: true, json: JSON.parse(text), text }; }
      catch (e) { return { ok: false, json: null, text, error: 'not valid JSON' }; }
    } finally {
      this.client.off('Network.responseReceived', onResponse);
      this.client.off('Network.loadingFinished', onFinished);
    }
  }

  /** Summarise captured calls for an agent to read cheaply. */
  static summarize(calls, { maxUrl = 90 } = {}) {
    return calls.map((c) => {
      const short = c.url.length > maxUrl ? c.url.slice(0, maxUrl) + '…' : c.url;
      const size = c.body ? c.body.length : 0;
      return `${c.method} ${c.status || '?'} ${short} (${size}b${c.json ? ' json' : ''})`;
    }).join('\n');
  }
}

module.exports = { ApiTap };
