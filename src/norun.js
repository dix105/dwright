/**
 * norun.js — a Runtime-free CDP harness.
 *
 * WHY THIS EXISTS
 * DonutBrowser's patched Chromium (Wayfern) gates `Runtime.evaluate` and
 * `Runtime.callFunctionOn` behind a paid plan. That single block kills Playwright
 * entirely, because Playwright implements almost everything (title, content,
 * click, waitFor, locators) on top of Runtime evaluation.
 *
 * But the rest of CDP is wide open: Accessibility, DOM, DOMSnapshot, Input, Page.
 * So we drive the browser using only those domains:
 *
 *   perceive : Accessibility.getFullAXTree  -> compressed, indexed element list
 *   locate   : DOM.getBoxModel / AX backendDOMNodeId -> real coordinates
 *   act      : Input.dispatchMouseEvent / dispatchKeyEvent / insertText
 *   navigate : Page.navigate + Page.lifecycleEvent
 *
 * This gives a working agent harness on an anti-detect profile with no plan,
 * and as a side effect it is *more* human-like: every click is a real synthesized
 * mouse event at real coordinates, not a JS .click() call.
 */

const { chromium } = require('playwright-core');
const { Query } = require('./query');
const { ApiTap } = require('./apitap');
const skills = require('./skills');

const ROLE_SKIP = new Set([
  'none', 'presentation', 'generic', 'InlineTextBox', 'StaticText', 'LineBreak',
  'paragraph', 'LayoutTable', 'LayoutTableRow', 'LayoutTableCell',
]);

const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox',
  'listbox', 'option', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab',
  'switch', 'slider', 'spinbutton', 'treeitem', 'DisclosureTriangle',
]);

const LANDMARK_ROLES = new Set([
  'heading', 'navigation', 'main', 'search', 'form', 'dialog', 'alertdialog',
  'alert', 'banner', 'contentinfo', 'article',
]);

class NoRunSession {
  constructor() {
    this.browser = null;
    this.context = null;
    this.page = null;
    this.client = null;
    this.refs = new Map(); // ref -> { backendDOMNodeId, role, name, box }
    // Viewport dimensions (clientWidth/Height) change rarely; scrollY changes often.
    // Cache only dimensions — scroll comes from DOMSnapshot.scrollOffsetY (or layout).
    this._vpCache = null; // { vpW, vpH } | null
  }

  /** Drop cached viewport dimensions (call after resize or when dims may be stale). */
  invalidateViewportCache() {
    this._vpCache = null;
  }

  async attach(endpoint) {
    this.browser = await chromium.connectOverCDP(endpoint);
    this.context = this.browser.contexts()[0] || (await this.browser.newContext());
    this.page = await this.context.newPage();
    this.client = await this.context.newCDPSession(this.page);
    await this.client.send('Page.enable');
    await this.client.send('DOM.enable');
    await this.client.send('Accessibility.enable');
    // Selector-based extraction (CSS/XPath/text) — no Runtime domain needed.
    this.q = new Query(this);
    // Capture and replay the site's own API calls instead of scraping the DOM.
    this.api = new ApiTap(this);
    return this;
  }

  /**
   * Site knowledge relevant to the current page, loaded on demand.
   * Packs declare their own url/keyword triggers, so nothing is loaded until it
   * actually applies — see src/skills.js.
   * @param {string} [task] optional task text, for keyword triggers
   */
  async knowledge(task = '') {
    const url = await this.currentUrl().catch(() => '');
    return skills.select({ url, task });
  }

  async useExistingPage(index = 0) {
    const pages = this.context.pages();
    if (pages[index]) {
      this.page = pages[index];
      this.client = await this.context.newCDPSession(this.page);
      await this.client.send('Page.enable');
      await this.client.send('DOM.enable');
      await this.client.send('Accessibility.enable');
      this.q = new Query(this);
    }
    return this;
  }

  /**
   * Close the session.
   *
   * BUGFIX: closing only the page leaves the CDP WebSocket open, which keeps
   * Node's event loop alive — batch scripts appeared to "hang" after finishing
   * their work and only died on the shell timeout. We now also detach the CDP
   * session and close the browser transport (the underlying browser process is
   * NOT killed; connectOverCDP only disconnects).
   */
  async close(closePage = true) {
    if (closePage && this.page) await this.page.close().catch(() => {});
    if (this.client) await this.client.detach().catch(() => {});
    if (this.browser) await this.browser.close().catch(() => {});
    this.client = null;
    this.page = null;
  }

  /** Navigate without Runtime: Page.navigate + wait for load lifecycle. */
  async goto(url, { timeout = 45000, settle = 1500 } = {}) {
    const loaded = new Promise((resolve) => {
      const onLoad = () => resolve('load');
      this.client.once('Page.loadEventFired', onLoad);
      setTimeout(() => resolve('timeout'), timeout);
    });
    const res = await this.client.send('Page.navigate', { url });
    await loaded;
    await this._sleep(settle);
    this.refs.clear();
    this._vpCache = null; // new document; dimensions may change
    if (this.q) this.q.reset(); // cached DOM document is stale after navigation
    return res;
  }

  async currentUrl() {
    const { frameTree } = await this.client.send('Page.getFrameTree');
    return frameTree.frame.url;
  }

  async title() {
    const { root } = await this.client.send('DOM.getDocument', { depth: 0 });
    // DOM.getDocument returns documentURL/title-less; use AX tree root name instead.
    const ax = await this.client.send('Accessibility.getRootAXNode').catch(() => null);
    if (ax && ax.node && ax.node.name) return ax.node.name.value;
    return root.documentURL || '';
  }

  _sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

  _axValue(v) {
    if (!v) return '';
    if (typeof v.value === 'string') return v.value;
    if (typeof v.value === 'number') return String(v.value);
    if (typeof v.value === 'boolean') return String(v.value);
    return '';
  }

  _prop(node, name) {
    if (!node.properties) return null;
    const p = node.properties.find((x) => x.name === name);
    return p ? this._axValue(p.value) : null;
  }

  /**
   * Index backendNodeId -> box from an already-fetched DOMSnapshot.
   * If wanted is null, index every node with a valid box.
   */
  _indexBoxesFromSnapshot(snap, wanted = null) {
    const out = new Map();
    if (!snap || !snap.documents) return out;
    for (const doc of snap.documents) {
      const nodes = doc.nodes;
      const layout = doc.layout;
      if (!nodes || !layout || !layout.nodeIndex || !layout.bounds) continue;
      const backendArr = nodes.backendNodeId || [];
      for (let i = 0; i < layout.nodeIndex.length; i++) {
        const nodeIdx = layout.nodeIndex[i];
        const backendId = backendArr[nodeIdx];
        if (backendId === undefined) continue;
        if (wanted && !wanted.has(backendId)) continue;
        const b = layout.bounds[i];
        if (!b || b.length < 4) continue;
        const [x, y, w, h] = b;
        if (w < 1 || h < 1) continue;
        out.set(backendId, {
          x: Math.round(x + w / 2),
          y: Math.round(y + h / 2),
          w: Math.round(w),
          h: Math.round(h),
          top: Math.round(y),
        });
      }
    }
    return out;
  }

  /**
   * Batch geometry lookup. One DOMSnapshot call gives us every node's bounds,
   * instead of N sequential DOM.getBoxModel round trips (which cost ~150ms each
   * over an SSH tunnel and made snapshots take 26s).
   */
  async _boxesBatch(backendIds) {
    const wanted = new Set(backendIds);
    try {
      const snap = await this.client.send('DOMSnapshot.captureSnapshot', {
        computedStyles: [],
        includeDOMRects: true,
      });
      return this._indexBoxesFromSnapshot(snap, wanted);
    } catch (e) {
      // fall through — caller degrades to no geometry
      return new Map();
    }
  }

  /** Get element geometry without Runtime, via DOM.getBoxModel. */
  async _box(backendDOMNodeId) {
    try {
      const { model } = await this.client.send('DOM.getBoxModel', { backendNodeId: backendDOMNodeId });
      const q = model.content; // [x1,y1,x2,y2,x3,y3,x4,y4]
      const xs = [q[0], q[2], q[4], q[6]];
      const ys = [q[1], q[3], q[5], q[7]];
      const left = Math.min(...xs), right = Math.max(...xs);
      const top = Math.min(...ys), bottom = Math.max(...ys);
      return {
        x: Math.round((left + right) / 2),
        y: Math.round((top + bottom) / 2),
        w: Math.round(right - left),
        h: Math.round(bottom - top),
        top: Math.round(top),
      };
    } catch (e) {
      return null;
    }
  }

  /**
   * Compressed snapshot from the accessibility tree.
   * Returns one line per actionable element with a stable @ref.
   */
  async snap({ maxText = 80, includeLandmarks = true, withGeometry = true, maxRefs = 400 } = {}) {
    // (A) Parallelize independent CDP reads. They share one WebSocket but the
    // browser still overlaps the heavy work — measured ~1.7–2.5x wall speedup.
    // (B) Cache viewport dimensions; scrollY is NOT cached (changes every scroll).
    //     When withGeometry, scrollY comes free from DOMSnapshot.scrollOffsetY.
    const needDims = !this._vpCache;

    const axP = this.client.send('Accessibility.getFullAXTree');
    const dsP = withGeometry
      ? this.client.send('DOMSnapshot.captureSnapshot', {
          computedStyles: [],
          includeDOMRects: true,
        }).catch(() => null)
      : Promise.resolve(null);
    const layP = needDims
      ? this.client.send('Page.getLayoutMetrics')
      : Promise.resolve(null);
    // Overlap URL lookup too — previously a serial tail RTT after the big three.
    const urlP = this.currentUrl();

    const [axRes, ds, layout, url] = await Promise.all([axP, dsP, layP, urlP]);
    const { nodes } = axRes;

    let vpW;
    let vpH;
    let scrollY = 0;
    if (layout) {
      vpW = layout.cssLayoutViewport.clientWidth;
      vpH = layout.cssLayoutViewport.clientHeight;
      scrollY = layout.cssVisualViewport.pageY || 0;
      this._vpCache = { vpW, vpH };
    } else {
      vpW = this._vpCache.vpW;
      vpH = this._vpCache.vpH;
    }

    // Fresh scroll position: prefer DOMSnapshot (already paid for with geometry).
    if (ds && ds.documents && ds.documents[0] && typeof ds.documents[0].scrollOffsetY === 'number') {
      scrollY = ds.documents[0].scrollOffsetY || 0;
    } else if (!layout && !withGeometry) {
      // No DS and dims cached: still need live scrollY for the header.
      const lay2 = await this.client.send('Page.getLayoutMetrics');
      scrollY = lay2.cssVisualViewport.pageY || 0;
      // Opportunistically refresh dims in case of an unnoticed resize.
      vpW = lay2.cssLayoutViewport.clientWidth;
      vpH = lay2.cssLayoutViewport.clientHeight;
      this._vpCache = { vpW, vpH };
    }

    this.refs.clear();
    const lines = [];
    let ref = 0;
    const seen = new Set();

    // Pass 1: filter AX nodes down to what matters.
    const candidates = [];
    for (const node of nodes) {
      if (node.ignored) continue;
      const role = node.role ? node.role.value : '';
      if (!role || ROLE_SKIP.has(role)) continue;

      const interactive = INTERACTIVE_ROLES.has(role);
      const landmark = LANDMARK_ROLES.has(role);
      if (!interactive && !(includeLandmarks && landmark)) continue;

      let name = this._axValue(node.name).replace(/\s+/g, ' ').trim();
      if (name.length > maxText) name = name.slice(0, maxText - 1) + '…';
      if (!name && !interactive) continue;

      const key = `${role}::${name}`;
      if (seen.has(key)) continue;
      seen.add(key);

      if (!node.backendDOMNodeId) continue;
      if (candidates.length >= maxRefs) break;
      candidates.push({ node, role, name, interactive });
    }

    // Pass 2: geometry from the already-fetched DOMSnapshot (no second CDP call).
    let boxes = new Map();
    if (withGeometry && candidates.length && ds) {
      const wanted = new Set(candidates.map((c) => c.node.backendDOMNodeId));
      boxes = this._indexBoxesFromSnapshot(ds, wanted);
    }

    for (const c of candidates) {
      const { node, role, name } = c;

      const flags = [];
      const disabled = this._prop(node, 'disabled');
      if (disabled === 'true') flags.push('disabled');
      const focused = this._prop(node, 'focused');
      if (focused === 'true') flags.push('focused');
      const checked = this._prop(node, 'checked');
      if (checked && checked !== 'false') flags.push(checked === 'true' ? 'checked' : checked);
      const expanded = this._prop(node, 'expanded');
      if (expanded) flags.push(expanded === 'true' ? 'expanded' : 'collapsed');
      const required = this._prop(node, 'required');
      if (required === 'true') flags.push('required');

      const value = this._axValue(node.value);

      ref += 1;
      const box = boxes.get(node.backendDOMNodeId) || null;
      const inViewport = box ? box.top >= -50 && box.top <= vpH : false;
      if (box && !inViewport) flags.push('offscreen');

      this.refs.set(ref, {
        ref,
        backendDOMNodeId: node.backendDOMNodeId,
        role,
        name,
        box,
        inViewport,
      });

      let line = `@${ref} ${role}`;
      if (name) line += ` "${name}"`;
      if (value) line += ` value="${value.slice(0, 40)}"`;
      if (flags.length) line += ` [${flags.join(',')}]`;
      lines.push({ line, inViewport, top: box ? box.top : 99999 });
    }

    // Front-load: what's on screen now, in visual order; then the rest.
    const vp = lines.filter((l) => l.inViewport).sort((a, b) => a.top - b.top);
    const rest = lines.filter((l) => !l.inViewport);

    const header =
      `# ${url}\n# viewport ${vpW}x${vpH} | scrollY ${Math.round(scrollY)} | ` +
      `${vp.length} visible / ${lines.length} total refs`;

    let text = header + '\n' + vp.map((l) => l.line).join('\n');
    if (rest.length) {
      text += `\n--- offscreen (${rest.length}) ---\n` + rest.map((l) => l.line).join('\n');
    }

    return { text, refCount: lines.length, inViewport: vp.length, url };
  }

  _resolve(target) {
    if (typeof target === 'string' && target.startsWith('@')) {
      const n = parseInt(target.slice(1), 10);
      const r = this.refs.get(n);
      if (!r) throw new Error(`ref ${target} not found — call snap() first (transient)`);
      return r;
    }
    throw new Error('norun harness resolves @refs only; call snap() to get them');
  }

  /** Real synthesized mouse click at the element's center. */
  async click(target, { settle = 800 } = {}) {
    const r = this._resolve(target);
    let box = r.box || (await this._box(r.backendDOMNodeId));
    if (!box) throw new Error(`@${r.ref} has no box model (not rendered)`);

    if (!r.inViewport) {
      await this.client.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: r.backendDOMNodeId })
        .catch(() => {});
      await this._sleep(400);
      box = await this._box(r.backendDOMNodeId);
      if (!box) throw new Error(`@${r.ref} vanished after scroll`);
    }

    // Human-ish: move, small pause, press, release.
    await this.client.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved', x: box.x, y: box.y, button: 'none', clickCount: 0,
    });
    await this._sleep(40 + Math.random() * 80);
    await this.client.send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1,
    });
    await this._sleep(30 + Math.random() * 60);
    await this.client.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1,
    });
    await this._sleep(settle);
    this.refs.clear();
    return { clicked: `@${r.ref}`, name: r.name, at: [box.x, box.y] };
  }

  /** Focus an element then type with real key events (human cadence by default). */
  async type(target, text, { instant = false, clear = true } = {}) {
    await this.click(target, { settle: 200 });
    if (clear) {
      // Ctrl+A then Delete via real key events.
      await this._key('a', { modifiers: 2 });
      await this._key('Delete');
    }
    if (instant) {
      await this.client.send('Input.insertText', { text });
    } else {
      for (const ch of text) {
        await this.client.send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch });
        await this.client.send('Input.dispatchKeyEvent', { type: 'keyUp', text: ch });
        await this._sleep(45 + Math.random() * 95);
      }
    }
    return { typed: text.length + ' chars' };
  }

  async _key(key, { modifiers = 0 } = {}) {
    const map = { Enter: 13, Tab: 9, Delete: 46, Backspace: 8, Escape: 27, a: 65 };
    const code = map[key] || key.charCodeAt(0);
    await this.client.send('Input.dispatchKeyEvent', {
      type: 'keyDown', windowsVirtualKeyCode: code, key, modifiers,
    });
    await this.client.send('Input.dispatchKeyEvent', {
      type: 'keyUp', windowsVirtualKeyCode: code, key, modifiers,
    });
    await this._sleep(60);
  }

  async press(key) { return this._key(key); }

  async scroll(dy = 600) {
    let vpW;
    let vpH;
    if (this._vpCache) {
      vpW = this._vpCache.vpW;
      vpH = this._vpCache.vpH;
    } else {
      const layout = await this.client.send('Page.getLayoutMetrics');
      vpW = layout.cssLayoutViewport.clientWidth;
      vpH = layout.cssLayoutViewport.clientHeight;
      this._vpCache = { vpW, vpH };
    }
    const x = Math.round(vpW / 2);
    const y = Math.round(vpH / 2);
    await this.client.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel', x, y, deltaX: 0, deltaY: dy,
    });
    await this._sleep(600);
    this.refs.clear();
  }

  /**
   * Extract page text without Runtime, using DOMSnapshot.
   * Returns visible text content — enough for reading articles, timelines, results.
   */
  async pageText({ maxChars = 20000 } = {}) {
    const snap = await this.client.send('DOMSnapshot.captureSnapshot', {
      computedStyles: [], includeDOMRects: false,
    });
    const strings = snap.strings;
    const parts = [];
    for (const doc of snap.documents) {
      const layout = doc.layout;
      if (!layout || !layout.text) continue;
      for (const idx of layout.text) {
        if (idx >= 0 && idx < strings.length) {
          const s = strings[idx].trim();
          if (s) parts.push(s);
        }
      }
    }
    let out = parts.join('\n').replace(/\n{3,}/g, '\n\n');
    if (out.length > maxChars) out = out.slice(0, maxChars) + '\n[truncated]';
    return out;
  }

  async screenshot(path) {
    const { data } = await this.client.send('Page.captureScreenshot', {
      format: 'jpeg', quality: 70,
    });
    require('fs').writeFileSync(path, Buffer.from(data, 'base64'));
    return path;
  }
}

module.exports = { NoRunSession };
