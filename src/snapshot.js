/**
 * snapshot.js — token-efficient accessibility snapshot.
 *
 * Design goals (derived from the Aside / ego-lite / Playwright-MCP comparison):
 *  1. Emit ONE line per actionable element, not a nested tree.
 *  2. Drop pure-wrapper nodes that carry no semantics.
 *  3. Front-load high-signal elements so truncation never eats the important ones.
 *  4. Annotate state the model actually needs: focus, disabled, checked, iframe, scroll.
 *  5. Return stable numeric refs that map back to real DOM nodes for clicking.
 *
 * The snapshot runs entirely in-page (single CDP round trip) and returns a compact
 * string plus a ref table that the harness keeps for click_by_ref/type_by_ref.
 */

// This function is serialized into the page. Keep it dependency-free.
function collectSnapshot(opts) {
  const MAX_TEXT = opts.maxText || 80;
  const out = [];
  let refCounter = 0;

  // Elements that are inherently interactive.
  const INTERACTIVE_TAGS = new Set([
    'A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY', 'OPTION', 'LABEL',
  ]);
  // Roles that imply interactivity even on a <div>.
  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'menuitemcheckbox',
    'menuitemradio', 'option', 'switch', 'textbox', 'searchbox', 'combobox',
    'slider', 'spinbutton', 'listbox', 'treeitem',
  ]);
  // Structural nodes we keep for orientation (headings etc).
  const LANDMARK_ROLES = new Set([
    'heading', 'navigation', 'main', 'search', 'form', 'dialog', 'alert', 'banner',
  ]);

  function isVisible(el) {
    if (!el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') return false;
    if (parseFloat(style.opacity) === 0) return false;
    if (el.hasAttribute('hidden')) return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    // Off-screen above/left (allow below-fold: agents scroll).
    if (r.bottom < 0 || r.right < 0) return false;
    return true;
  }

  function inViewport(el) {
    const r = el.getBoundingClientRect();
    return r.top < window.innerHeight && r.bottom > 0;
  }

  function roleOf(el) {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit.toLowerCase();
    const tag = el.tagName;
    switch (tag) {
      case 'A': return el.hasAttribute('href') ? 'link' : 'generic';
      case 'BUTTON': return 'button';
      case 'SELECT': return 'combobox';
      case 'TEXTAREA': return 'textbox';
      case 'SUMMARY': return 'button';
      case 'IMG': return 'img';
      case 'H1': case 'H2': case 'H3': case 'H4': case 'H5': case 'H6':
        return 'heading';
      case 'INPUT': {
        const t = (el.type || 'text').toLowerCase();
        if (t === 'checkbox') return 'checkbox';
        if (t === 'radio') return 'radio';
        if (t === 'submit' || t === 'button' || t === 'reset') return 'button';
        if (t === 'search') return 'searchbox';
        if (t === 'hidden') return 'hidden';
        return 'textbox';
      }
      default: return 'generic';
    }
  }

  function accName(el) {
    // Priority order approximating accname computation, cheaply.
    const aria = el.getAttribute('aria-label');
    if (aria && aria.trim()) return aria.trim();

    const labelledby = el.getAttribute('aria-labelledby');
    if (labelledby) {
      const parts = labelledby.split(/\s+/)
        .map((id) => document.getElementById(id))
        .filter(Boolean)
        .map((n) => (n.innerText || n.textContent || '').trim())
        .filter(Boolean);
      if (parts.length) return parts.join(' ');
    }

    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') {
      if (el.labels && el.labels.length) {
        const t = (el.labels[0].innerText || '').trim();
        if (t) return t;
      }
      const ph = el.getAttribute('placeholder');
      if (ph && ph.trim()) return ph.trim();
      const nm = el.getAttribute('name');
      if (nm) return nm;
    }

    if (el.tagName === 'IMG') {
      const alt = el.getAttribute('alt');
      if (alt && alt.trim()) return alt.trim();
    }

    const title = el.getAttribute('title');
    if (title && title.trim()) return title.trim();

    // Own text, excluding text that belongs to nested interactive children.
    let text = '';
    for (const node of el.childNodes) {
      if (node.nodeType === 3) text += node.textContent;
      else if (node.nodeType === 1 && !isInteractive(node)) {
        text += node.innerText || node.textContent || '';
      }
    }
    text = text.replace(/\s+/g, ' ').trim();
    if (!text) {
      text = (el.innerText || '').replace(/\s+/g, ' ').trim();
    }
    return text;
  }

  function isInteractive(el) {
    if (INTERACTIVE_TAGS.has(el.tagName)) {
      if (el.tagName === 'INPUT' && (el.type || '').toLowerCase() === 'hidden') return false;
      return true;
    }
    const role = el.getAttribute('role');
    if (role && INTERACTIVE_ROLES.has(role.toLowerCase())) return true;
    if (el.hasAttribute('onclick')) return true;
    if (el.isContentEditable) return true;
    const ti = el.getAttribute('tabindex');
    if (ti !== null && ti !== '-1') return true;
    return false;
  }

  function truncate(s) {
    if (!s) return '';
    s = s.replace(/\s+/g, ' ').trim();
    return s.length > MAX_TEXT ? s.slice(0, MAX_TEXT - 1) + '…' : s;
  }

  function stateFlags(el, role) {
    const flags = [];
    if (document.activeElement === el) flags.push('focused');
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') flags.push('disabled');
    const checked = el.getAttribute('aria-checked');
    if (role === 'checkbox' || role === 'radio' || role === 'switch') {
      const isChecked = el.checked === true || checked === 'true';
      flags.push(isChecked ? 'checked' : 'unchecked');
    }
    const expanded = el.getAttribute('aria-expanded');
    if (expanded) flags.push(expanded === 'true' ? 'expanded' : 'collapsed');
    const selected = el.getAttribute('aria-selected');
    if (selected === 'true') flags.push('selected');
    if (el.getAttribute('aria-required') === 'true' || el.required) flags.push('required');
    if (!inViewport(el)) flags.push('offscreen');
    return flags;
  }

  // Build a stable locator hint the agent can reuse across snapshots.
  function locatorHint(el, role, name) {
    if (el.id && !/^[0-9]/.test(el.id) && el.id.length < 40) return `#${el.id}`;
    const testid = el.getAttribute('data-testid') || el.getAttribute('data-test-id');
    if (testid) return `[data-testid="${testid}"]`;
    const nm = el.getAttribute('name');
    if (nm && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT')) {
      return `${el.tagName.toLowerCase()}[name="${nm}"]`;
    }
    if (role === 'link' && el.getAttribute('href')) {
      const href = el.getAttribute('href');
      if (href.length < 60 && href !== '#') return `a[href="${href}"]`;
    }
    if (name) return `role=${role}[name="${name.slice(0, 40)}"]`;
    return null;
  }

  const refs = [];
  const seenNames = new Set();

  const all = document.querySelectorAll('*');
  for (const el of all) {
    const role = roleOf(el);
    if (role === 'hidden') continue;

    const interactive = isInteractive(el);
    const landmark = LANDMARK_ROLES.has(role);
    if (!interactive && !landmark) continue;
    if (!isVisible(el)) continue;

    // Drop wrapper elements: an interactive node whose only purpose is to contain
    // another interactive node with the same accessible name.
    if (interactive) {
      const innerInteractive = el.querySelector('a,button,input,select,textarea,[role="button"],[role="link"],[role="textbox"]');
      if (innerInteractive && isVisible(innerInteractive)) {
        const outerName = truncate(accName(el));
        const innerName = truncate(accName(innerInteractive));
        if (outerName && outerName === innerName) continue; // wrapper — inner wins
      }
    }

    const name = truncate(accName(el));
    // Nameless generic containers add noise.
    if (!name && role === 'generic') continue;
    if (!name && landmark) continue;

    // Dedupe identical role+name pairs that are visually stacked (menus rendered twice).
    const key = `${role}::${name}`;
    if (interactive && seenNames.has(key)) {
      // keep the first, skip repeats only when they are exact duplicates AND offscreen
      if (!inViewport(el)) continue;
    }
    seenNames.add(key);

    const ref = ++refCounter;
    el.setAttribute('data-dw-ref', String(ref));

    const flags = stateFlags(el, role);
    const hint = locatorHint(el, role, name);
    const rect = el.getBoundingClientRect();

    refs.push({
      ref,
      role,
      name,
      hint,
      tag: el.tagName.toLowerCase(),
      inViewport: inViewport(el),
      y: Math.round(rect.top + window.scrollY),
      x: Math.round(rect.left + window.scrollX),
    });

    let line = `@${ref} ${role}`;
    if (name) line += ` "${name}"`;
    if (el.tagName === 'INPUT' && el.value) line += ` value="${truncate(el.value)}"`;
    if (flags.length) line += ` [${flags.join(',')}]`;
    if (hint) line += ` loc=${hint}`;
    out.push({ line, inViewport: inViewport(el), y: rect.top + window.scrollY, role });
  }

  // Front-load: in-viewport elements first (that's what the agent acts on now),
  // then the rest in document order. Within viewport keep visual order.
  const viewportItems = out.filter((o) => o.inViewport).sort((a, b) => a.y - b.y);
  const restItems = out.filter((o) => !o.inViewport);

  const meta = {
    url: location.href,
    title: document.title,
    scrollY: Math.round(window.scrollY),
    scrollHeight: Math.round(document.documentElement.scrollHeight),
    viewport: `${window.innerWidth}x${window.innerHeight}`,
    counts: { total: out.length, inViewport: viewportItems.length },
  };

  return {
    meta,
    refs,
    viewportLines: viewportItems.map((o) => o.line),
    offscreenLines: restItems.map((o) => o.line),
  };
}

/**
 * Raw accessibility-tree baseline, mimicking what Playwright-MCP style harnesses emit:
 * the full a11y tree serialized as an indented YAML-ish structure.
 * Used only for token comparison benchmarking.
 */
async function rawA11ySnapshot(page) {
  const tree = await page.accessibility.snapshot({ interestingOnly: false });
  const lines = [];
  let ref = 0;
  function walk(node, depth) {
    if (!node) return;
    ref += 1;
    const pad = '  '.repeat(depth);
    let line = `${pad}- ${node.role}`;
    if (node.name) line += ` "${node.name}"`;
    if (node.value !== undefined) line += ` value=${JSON.stringify(node.value)}`;
    if (node.checked !== undefined) line += ` checked=${node.checked}`;
    if (node.disabled) line += ` disabled`;
    if (node.focused) line += ` focused`;
    line += ` [ref=e${ref}]`;
    lines.push(line);
    for (const child of node.children || []) walk(child, depth + 1);
  }
  walk(tree, 0);
  return lines.join('\n');
}

/**
 * Take a compact snapshot of the page.
 * @param {import('playwright-core').Page} page
 * @param {{maxText?:number, includeOffscreen?:boolean, maxChars?:number}} [options]
 */
async function snapshot(page, options = {}) {
  const includeOffscreen = options.includeOffscreen !== false;
  const maxChars = options.maxChars || 40000;

  const result = await page.evaluate(collectSnapshot, { maxText: options.maxText || 80 });

  const header =
    `# ${result.meta.title}\n` +
    `# ${result.meta.url}\n` +
    `# viewport ${result.meta.viewport} | scroll ${result.meta.scrollY}/${result.meta.scrollHeight} | ` +
    `${result.meta.counts.inViewport} visible / ${result.meta.counts.total} total`;

  let body = result.viewportLines.join('\n');
  if (includeOffscreen && result.offscreenLines.length) {
    body += `\n--- offscreen (${result.offscreenLines.length}) ---\n`;
    body += result.offscreenLines.join('\n');
  }

  let text = `${header}\n${body}`;
  let truncated = false;
  if (text.length > maxChars) {
    text = text.slice(0, maxChars) + `\n[truncated: ${result.refs.length} refs total]`;
    truncated = true;
  }

  return { text, refs: result.refs, meta: result.meta, truncated };
}

module.exports = { snapshot, rawA11ySnapshot, collectSnapshot };
