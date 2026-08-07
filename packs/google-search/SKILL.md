---
name: google-search
description: Google/DuckDuckGo search operators and the serial-query rule.
autoInject:
  url: [google.com, duckduckgo.com, bing.com]
  keywords: [google search, search engine, serp]
---
# Web search

## The serial-query rule — this is the important part

**Never run search queries in parallel.** Parallel bursts trigger CAPTCHA and bot
blocks even when every individual query looks completely normal. The signal is the
timing signature, not the query content: a human does not issue five searches in the
same 200 ms.

Wrong:

```js
await Promise.all(queries.map((q) => search(q)));   // triggers CAPTCHA
```

Right:

```js
const q = queueFor('search');            // src/ratelimit.js
const results = await q.map(queries, (query) => search(query));
```

Also avoid firing searches from a loop body without awaiting each one and deciding
the next query from the previous result. Keep search strictly sequential.

If a CAPTCHA does appear: stop querying, rotate the exit IP, and resume slowly.
Retrying immediately on the same IP deepens the block.

## Query operators

- `"exact phrase"`, `-exclude`, `term1 OR term2`
- `site:example.com`, `-site:pinterest.com`
- `filetype:pdf`, `intitle:`, `inurl:`
- `after:2026-01-01`, `before:2026-06-01`
- `related:example.com`, `cache:example.com`

## Result page URLs

- Google: `https://www.google.com/search?q={q}&num=20&hl=en`
- Google, past year: append `&tbs=qdr:y`
- DuckDuckGo (lighter DOM, fewer challenges): `https://duckduckgo.com/?q={q}`

DuckDuckGo HTML is markedly easier to parse and challenges far less often. Prefer it
when you only need organic results.
