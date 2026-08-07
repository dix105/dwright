/**
 * dwright — a token-efficient Playwright harness for LLM agents.
 *
 * Core idea (validated against Aside's SOTA writeup + ego-lite):
 *   - The agent writes PLAYWRIGHT code, not CDP calls (models are trained on Playwright).
 *   - One REPL call runs a whole script block => 1 inference instead of N tool calls.
 *   - Snapshots are aggressively compressed; refs map back to real DOM nodes.
 *   - Sessions attach to an EXISTING browser over CDP (e.g. a DonutBrowser
 *     anti-detect profile), so fingerprint/proxy/login state is inherited.
 */
const { chromium } = require('playwright-core');
const { snapshot } = require('./snapshot');

const DEFAULT_CHROME =
  process.env.DW_CHROME || '/root/.cache/ms-playwright/chromium-1228/chrome-linux64/chrome';

class Session {
  constructor() {
    this.browser = null;
    this.context = null;
    this.page = null;
    this.refs = new Map(); // ref -> descriptor from last snapshot
    this.attached = false;
  }

  /**
   * Attach to an already-running browser via CDP.
   * This is how we ride on top of a DonutBrowser anti-detect profile:
   * the profile supplies fingerprint + proxy + logged-in cookies, we only drive it.
   * @param {string} endpoint e.g. 'http://127.0.0.1:9222'
   */
  async attach(endpoint) {
    this.browser = await chromium.connectOverCDP(endpoint);
    const contexts = this.browser.contexts();
    this.context = contexts[0] || (await this.browser.newContext());
    const pages = this.context.pages();
    this.page = pages[0] || (await this.context.newPage());
    this.attached = true;
    return this;
  }

  /** Launch a local browser (dev/testing path). */
  async launch(opts = {}) {
    this.browser = await chromium.launch({
      headless: opts.headless !== false,
      executablePath: opts.executablePath || DEFAULT_CHROME,
      args: ['--no-sandbox', '--disable-dev-shm-usage', ...(opts.args || [])],
    });
    this.context = await this.browser.newContext({
      viewport: opts.viewport || { width: 1440, height: 900 },
      userAgent: opts.userAgent,
      locale: opts.locale,
      timezoneId: opts.timezoneId,
    });
    this.page = await this.context.newPage();
    return this;
  }

  async close() {
    if (this.browser) {
      if (this.attached) await this.browser.close().catch(() => {});
      else await this.browser.close().catch(() => {});
    }
    this.browser = null;
  }

  /** Compact snapshot; also refreshes the ref table. */
  async snap(options = {}) {
    const result = await snapshot(this.page, options);
    this.refs.clear();
    for (const r of result.refs) this.refs.set(r.ref, r);
    return result;
  }

  /**
   * Resolve a target to a Playwright Locator.
   * Accepts: '@12' (ref from last snapshot), 'css=...', 'text=...',
   * 'role=button[name="Save"]', or a raw CSS selector.
   */
  loc(target) {
    if (typeof target !== 'string') throw new Error('target must be a string');
    if (target.startsWith('@')) {
      const n = parseInt(target.slice(1), 10);
      if (!this.refs.has(n)) {
        throw new Error(
          `ref ${target} not found — call snap() first, or re-snap after navigation (transient)`
        );
      }
      return this.page.locator(`[data-dw-ref="${n}"]`);
    }
    return this.page.locator(target);
  }

  async goto(url, opts = {}) {
    const res = await this.page.goto(url, {
      waitUntil: opts.waitUntil || 'domcontentloaded',
      timeout: opts.timeout || 45000,
    });
    // Guard against redirect chains / client-side nav destroying the exec context.
    try {
      await this.page.waitForLoadState('load', { timeout: opts.timeout || 20000 });
    } catch (_) { /* load may never fire on streaming pages; continue */ }
    if (opts.settle !== false) await this.page.waitForTimeout(opts.settle || 1200);
    this.refs.clear(); // refs are invalid after navigation
    return res ? res.status() : null;
  }

  async click(target, opts = {}) {
    await this.loc(target).first().click({ timeout: opts.timeout || 15000 });
    if (opts.settle !== false) await this.page.waitForTimeout(600);
  }

  /** Human-ish typing by default; instant only when explicitly requested. */
  async type(target, text, opts = {}) {
    const el = this.loc(target).first();
    await el.click({ timeout: opts.timeout || 15000 });
    if (opts.clear !== false) await el.fill('');
    if (opts.instant) {
      await el.fill(text);
    } else {
      for (const ch of text) {
        await el.type(ch, { delay: 40 + Math.random() * 90 });
      }
    }
  }

  async text(target) {
    return (await this.loc(target).first().innerText()).trim();
  }

  async all(target) {
    return this.loc(target).allInnerTexts();
  }

  async scroll(dy = 800) {
    await this.page.mouse.wheel(0, dy);
    await this.page.waitForTimeout(500);
    this.refs.clear();
  }

  async screenshot(path) {
    return this.page.screenshot({ path, fullPage: false });
  }

  /** Escape hatch: evaluate JS in page. */
  async js(fn, arg) {
    return this.page.evaluate(fn, arg);
  }
}

/**
 * Run an agent-authored script with helpers injected in scope.
 * This is the "one call = whole flow" execution model: the agent writes a block
 * of Playwright JS, we run it, and only the printed output comes back.
 *
 * @param {Session} session
 * @param {string} code JS source (async body). `page`, `snap`, `goto`, `click`,
 *   `type`, `text`, `all`, `scroll`, `loc`, `js`, `print` are in scope.
 * @returns {Promise<{output:string, result:any, error:string|null}>}
 */
async function runScript(session, code) {
  const logs = [];
  const print = (...args) => {
    logs.push(
      args
        .map((a) => (typeof a === 'string' ? a : JSON.stringify(a, null, 2)))
        .join(' ')
    );
  };

  const helpers = {
    page: session.page,
    print,
    log: print,
    snap: async (o) => {
      const r = await session.snap(o);
      return r.text;
    },
    snapFull: (o) => session.snap(o),
    goto: (u, o) => session.goto(u, o),
    click: (t, o) => session.click(t, o),
    type: (t, x, o) => session.type(t, x, o),
    text: (t) => session.text(t),
    all: (t) => session.all(t),
    scroll: (d) => session.scroll(d),
    loc: (t) => session.loc(t),
    js: (f, a) => session.js(f, a),
    screenshot: (p) => session.screenshot(p),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };

  const names = Object.keys(helpers);
  const values = names.map((n) => helpers[n]);

  try {
    // eslint-disable-next-line no-new-func
    const fn = new Function(
      ...names,
      `return (async () => { ${code}\n })();`
    );
    const result = await fn(...values);
    return { output: logs.join('\n'), result: result ?? null, error: null };
  } catch (e) {
    return { output: logs.join('\n'), result: null, error: e.message };
  }
}

module.exports = { Session, runScript };
