/**
 * skills.js — URL/keyword-triggered skill loading.
 *
 * The problem: site knowledge is valuable but expensive. A thorough LinkedIn pack
 * might be 15 KB; loading it on every task wastes context on 99% of tasks.
 *
 * The fix (borrowed from Aside's `autoInject` frontmatter): each pack declares its
 * own activation triggers, and the loader only returns packs whose triggers match
 * the current URL or task text. A pack costs zero tokens until it is relevant.
 *
 * Pack format — SKILL.md with YAML frontmatter:
 *
 *   ---
 *   name: linear
 *   description: Linear issue and keyboard-driven workflow guidance.
 *   autoInject:
 *     url: [linear.app, linear.new]
 *     keywords: [linear, issue tracker]
 *   ---
 *   # Linear
 *   ...body...
 *
 * Design choice: packs document CANONICAL URLS and KEYBOARD SHORTCUTS rather than
 * CSS selectors. Selectors break on every redesign; `https://linear.new` and "press
 * C to create an issue" survive for years. Keyboard-driving is also more reliable
 * than clicking, because it does not depend on element geometry or overlays.
 */

const fs = require('fs');
const path = require('path');

const PACK_DIR = process.env.DW_PACKS || path.join(__dirname, '..', 'packs');

/** Minimal YAML frontmatter parser — handles the subset packs actually use. */
function parseFrontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: text };

  const meta = {};
  const lines = m[1].split(/\r?\n/);
  let currentKey = null;
  let nested = null;

  const parseInline = (v) => {
    v = v.trim();
    if (v.startsWith('[') && v.endsWith(']')) {
      return v.slice(1, -1).split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    }
    return v.replace(/^["']|["']$/g, '');
  };

  for (const raw of lines) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;

    const listItem = raw.match(/^\s+-\s+(.+)$/);
    if (listItem && currentKey) {
      const val = listItem[1].trim().replace(/^["']|["']$/g, '');
      if (nested) {
        (meta[currentKey][nested] ||= []).push(val);
      } else {
        (meta[currentKey] ||= []).push(val);
      }
      continue;
    }

    const nestedKey = raw.match(/^\s{2,}(\w+):\s*(.*)$/);
    if (nestedKey && currentKey && typeof meta[currentKey] === 'object' && !Array.isArray(meta[currentKey])) {
      nested = nestedKey[1];
      const val = nestedKey[2].trim();
      meta[currentKey][nested] = val ? parseInline(val) : [];
      continue;
    }

    const topKey = raw.match(/^(\w[\w-]*):\s*(.*)$/);
    if (topKey) {
      currentKey = topKey[1];
      nested = null;
      const val = topKey[2].trim();
      if (!val) {
        // Could be a nested map or a list — decide when we see the next line.
        meta[currentKey] = {};
      } else {
        meta[currentKey] = parseInline(val);
      }
    }
  }

  // Normalise empty maps that turned out to be lists
  for (const [k, v] of Object.entries(meta)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0) {
      meta[k] = [];
    }
  }

  return { meta, body: m[2].trim() };
}

/** Load every pack from disk. */
function loadPacks(dir = PACK_DIR) {
  if (!fs.existsSync(dir)) return [];
  const packs = [];

  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.name === 'SKILL.md') {
        const { meta, body } = parseFrontmatter(fs.readFileSync(p, 'utf8'));
        const inject = meta.autoInject || {};
        packs.push({
          name: meta.name || path.basename(path.dirname(p)),
          description: meta.description || '',
          urls: (Array.isArray(inject.url) ? inject.url : []).map((s) => s.toLowerCase()),
          keywords: (Array.isArray(inject.keywords) ? inject.keywords : []).map((s) => s.toLowerCase()),
          body,
          bytes: body.length,
          file: p,
        });
      }
    }
  };
  walk(dir);
  return packs;
}

/**
 * Select packs relevant to the current context.
 * @param {{url?: string, task?: string, dir?: string, max?: number}} ctx
 * @returns {{packs: Array, text: string, bytesLoaded: number, bytesAvailable: number}}
 */
function select({ url = '', task = '', dir = PACK_DIR, max = 3 } = {}) {
  const all = loadPacks(dir);
  const host = (() => {
    try { return new URL(url).hostname.toLowerCase(); } catch (_) { return String(url).toLowerCase(); }
  })();
  const text = String(task).toLowerCase();

  // Token set of the task, so multi-word keywords match regardless of word order
  // ("search google for X" should still match the keyword "google search").
  const tokens = new Set(text.split(/[^a-z0-9.]+/).filter(Boolean));

  const scored = [];
  for (const p of all) {
    let score = 0;
    const why = [];

    for (const u of p.urls) {
      if (host && (host === u || host.endsWith('.' + u) || host.includes(u))) {
        score += 10; why.push(`url:${u}`); break;
      }
    }

    for (const k of p.keywords) {
      if (!text) break;
      if (text.includes(k)) {          // exact phrase — strongest signal
        score += 3; why.push(`kw:${k}`); continue;
      }
      const parts = k.split(/\s+/).filter(Boolean);
      if (parts.length > 1 && parts.every((w) => tokens.has(w))) {
        score += 2; why.push(`kw~:${k}`);   // all words present, any order
      }
    }

    if (score > 0) scored.push({ ...p, score, why });
  }

  scored.sort((a, b) => b.score - a.score);
  const chosen = scored.slice(0, max);

  return {
    packs: chosen,
    text: chosen.map((p) => `<!-- pack:${p.name} (${p.why.join(' ')}) -->\n${p.body}`).join('\n\n---\n\n'),
    bytesLoaded: chosen.reduce((a, p) => a + p.bytes, 0),
    bytesAvailable: all.reduce((a, p) => a + p.bytes, 0),
    totalPacks: all.length,
  };
}

module.exports = { select, loadPacks, parseFrontmatter, PACK_DIR };
