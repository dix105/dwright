/**
 * query.js — real selector-based extraction without the Runtime domain.
 *
 * BACKGROUND
 * DonutBrowser's patched Chromium gates `Runtime.evaluate` / `Runtime.callFunctionOn`.
 * The obvious conclusion — "no JS, so scrape flat text with regex" — is WRONG.
 *
 * The CDP `DOM` domain ships its OWN selector engine and HTML serializer, entirely
 * independent of Runtime, and none of it is gated:
 *
 *   DOM.querySelector / querySelectorAll   real CSS selectors
 *   DOM.performSearch                      CSS *and* XPath *and* plain-text search
 *   DOM.getOuterHTML                       real HTML for any node
 *   DOM.getAttributes                      attribute access
 *   DOM.describeNode                       node tree incl. text nodes
 *
 * So structured extraction is fully available. This module wraps it.
 *
 * Verified working against a gated profile:
 *   querySelectorAll('table.infobox tr') -> 51 rows
 *   performSearch('//table[contains(@class,"infobox")]//th') -> 50 nodes
 *   performSearch('Mean radius')  (free text) -> 2 nodes
 *   4,618 links enumerable by CSS on a single Wikipedia page
 */

const HTML_ENTITIES = {
  '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"',
  '&#39;': "'", '&apos;': "'", '&ndash;': '–', '&mdash;': '—', '&times;': '×',
  '&deg;': '°', '&plusmn;': '±', '&hellip;': '…',
};

function decodeEntities(s) {
  return s
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&[a-z]+;/gi, (m) => HTML_ENTITIES[m.toLowerCase()] ?? m);
}

/** Strip tags -> readable text. Handles <br>, block elements, style/script removal. */
function htmlToText(html) {
  if (!html) return '';
  let s = html
    .replace(/<(script|style|sup class="reference"[^>]*)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  s = decodeEntities(s);
  return s.replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
}

/**
 * Mixin adding selector-based querying to a NoRunSession.
 * Every method here avoids the Runtime domain entirely.
 */
class Query {
  constructor(session) {
    this.s = session;
    this.client = session.client;
    this._rootId = null;
  }

  /** DOM.getDocument must be called before search/query operations. */
  async _root(force = false) {
    if (this._rootId && !force) return this._rootId;
    const { root } = await this.client.send('DOM.getDocument', { depth: -1, pierce: false });
    this._rootId = root.nodeId;
    return this._rootId;
  }

  /** Invalidate cached document (call after navigation). */
  reset() { this._rootId = null; }

  /** CSS selector -> first matching nodeId (or null). */
  async queryOne(selector) {
    const rootId = await this._root();
    const { nodeId } = await this.client.send('DOM.querySelector', { nodeId: rootId, selector });
    return nodeId || null;
  }

  /** CSS selector -> array of nodeIds. */
  async queryAll(selector) {
    const rootId = await this._root();
    const { nodeIds } = await this.client.send('DOM.querySelectorAll', { nodeId: rootId, selector });
    return nodeIds;
  }

  /** Raw outerHTML of a node. */
  async html(nodeId) {
    const { outerHTML } = await this.client.send('DOM.getOuterHTML', { nodeId });
    return outerHTML;
  }

  /** Readable text of a node. */
  async text(nodeId) {
    return htmlToText(await this.html(nodeId));
  }

  /** Attributes of a node as an object. */
  async attrs(nodeId) {
    const { attributes } = await this.client.send('DOM.getAttributes', { nodeId });
    const o = {};
    for (let i = 0; i < attributes.length; i += 2) o[attributes[i]] = attributes[i + 1];
    return o;
  }

  /** CSS -> array of {text, html, attrs} for each match. */
  async extract(selector, { limit = 50, withAttrs = false, withHtml = false } = {}) {
    const ids = await this.queryAll(selector);
    const out = [];
    for (const id of ids.slice(0, limit)) {
      const html = await this.html(id);
      const row = { text: htmlToText(html) };
      if (withHtml) row.html = html;
      if (withAttrs) row.attrs = await this.attrs(id);
      out.push(row);
    }
    return out;
  }

  /**
   * Search by CSS, XPath, or plain text — DOM.performSearch accepts all three.
   * Returns array of nodeIds.
   */
  async search(query, { limit = 50 } = {}) {
    await this._root();
    const s = await this.client.send('DOM.performSearch', {
      query, includeUserAgentShadowDOM: false,
    });
    if (!s.resultCount) {
      await this.client.send('DOM.discardSearchResults', { searchId: s.searchId }).catch(() => {});
      return [];
    }
    const n = Math.min(limit, s.resultCount);
    const { nodeIds } = await this.client.send('DOM.getSearchResults', {
      searchId: s.searchId, fromIndex: 0, toIndex: n,
    });
    await this.client.send('DOM.discardSearchResults', { searchId: s.searchId }).catch(() => {});
    return nodeIds;
  }

  /** XPath convenience wrapper returning text of each match. */
  async xpath(expr, { limit = 20 } = {}) {
    const ids = await this.search(expr, { limit });
    const out = [];
    for (const id of ids) out.push(await this.text(id));
    return out;
  }

  /**
   * Extract a label/value table (Wikipedia infoboxes, spec tables, definition lists).
   * This is what regex-on-flat-text gets wrong: here the label and value stay bound
   * together because we read the real row structure.
   */
  async table(selector = 'table.infobox tr', { limit = 60, maxValue = 200 } = {}) {
    const ids = await this.queryAll(selector);
    const rows = {};
    for (const id of ids.slice(0, limit)) {
      const html = await this.html(id);
      const th = html.match(/<th[^>]*>([\s\S]*?)<\/th>/);
      const td = html.match(/<td[^>]*>([\s\S]*?)<\/td>/);
      if (!th || !td) continue;
      const label = htmlToText(th[1]).replace(/\s+/g, ' ').trim();
      const value = htmlToText(td[1]).replace(/\s+/g, ' ').trim().slice(0, maxValue);
      if (label && value && !label.startsWith('.mw-')) rows[label] = value;
    }
    return rows;
  }

  /** All links as {href, text} — useful for crawling. */
  async links({ selector = 'a[href]', limit = 200, absolute = true } = {}) {
    const ids = await this.queryAll(selector);
    const base = await this.s.currentUrl();
    const out = [];
    for (const id of ids.slice(0, limit)) {
      const a = await this.attrs(id);
      if (!a.href) continue;
      let href = a.href;
      if (absolute) { try { href = new URL(href, base).href; } catch (_) { /* keep raw */ } }
      out.push({ href, text: htmlToText(await this.html(id)).slice(0, 100), title: a.title });
    }
    return out;
  }
}

module.exports = { Query, htmlToText, decodeEntities };
