---
name: x-twitter
description: X/Twitter access patterns, API-over-DOM, and rate discipline.
autoInject:
  url: [x.com, twitter.com]
  keywords: [twitter, tweet, x.com, retweet]
---
# X / Twitter

## Prefer the API over browser automation

For a single account you control, the official API v2 (OAuth) is strictly better than
driving the site: no DOM breakage, no fingerprint risk, no CAPTCHA, and posting is a
signed request rather than a simulated click.

Reach for the browser only when the API genuinely cannot do the job:
- reading the algorithmic For You timeline
- operating many accounts where per-account API credentials are impractical
- flows the API does not expose

## If you must drive the site

X is a heavy SPA with virtualised timelines. Consequences:

- Timeline items are recycled as you scroll — refs go stale almost immediately.
  Re-snapshot after every scroll, never reuse a ref across one.
- Content loads lazily; a settle delay after scrolling is mandatory before snapshotting.
- Prefer capturing the site's own GraphQL responses (see `src/apitap.js`) over parsing
  the rendered timeline. The JSON is structured, complete, and does not shift when the
  UI is redesigned.

## Canonical URLs

- Profile: `https://x.com/{handle}`
- Single post: `https://x.com/{handle}/status/{id}`
- Search (latest): `https://x.com/search?q={q}&f=live`
- Search (top): `https://x.com/search?q={q}&f=top`
- Following feed: `https://x.com/home` then select "Following"

## Search operators

- `from:handle`, `to:handle`, `@handle`
- `min_faves:100`, `min_retweets:50`
- `since:2026-01-01 until:2026-02-01`
- `filter:links`, `filter:media`, `-filter:replies`
- `lang:en`

## Rate discipline

Posting and following are the rate-limited, account-risking actions — reading is cheap.
Space writes generously and never batch them. Automated posting outside the official API
is against the ToS; know that before choosing the browser path.
