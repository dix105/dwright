---
name: x-twitter
description: X/Twitter browser automation — virtualised timeline handling, GraphQL capture, canonical URLs, search operators.
autoInject:
  url: [x.com, twitter.com]
  keywords: [twitter, tweet, x.com, retweet]
---
# X / Twitter

## Capture the GraphQL responses, don't parse the timeline

X is a heavy SPA that renders everything from its own GraphQL API. Parsing the
rendered timeline is the slowest and most fragile way to read it. Capture the JSON
the page is already receiving instead:

```js
await s.api.record();
await s.goto('https://x.com/home', { settle: 5000 });
const calls = await s.api.stop();

// Timeline, search, and profile data all arrive as GraphQL responses
const timeline = calls.find((c) => /HomeTimeline|UserTweets|SearchTimeline/.test(c.url));
timeline.json;   // full structured payload — text, author, counts, ids, media
```

The payload contains far more than the DOM shows: full untruncated text, exact
counts, author metadata, quoted-tweet objects, and ids you need for replies. It also
survives redesigns, because the API shape changes far less often than the markup.

Endpoint names worth watching for:
- `HomeTimeline` / `HomeLatestTimeline` — For You / Following feeds
- `UserTweets` / `UserTweetsAndReplies` — profile timelines
- `SearchTimeline` — search results
- `TweetDetail` — a post plus its reply tree
- `CreateTweet` / `FavoriteTweet` / `CreateRetweet` — write actions

Once captured, `api.replay(call, { postData })` re-issues a request with the same
session and headers, which is how you paginate without touching the UI.

## Virtualised timeline — the main trap

X recycles DOM nodes as you scroll. A ref from before a scroll usually points at a
different post afterwards, or at nothing.

- Re-snapshot after **every** scroll. Never carry a ref across one.
- Scroll in small increments (600-900px) with a settle delay; large jumps skip posts
  entirely because they are never rendered.
- Posts you scrolled past are destroyed, not hidden — collect data as you go rather
  than planning to scroll back.
- The composer and dialogs are portalled to the end of the DOM, so their refs sit far
  from the surrounding content in the snapshot.

## Canonical URLs

- Profile: `https://x.com/{handle}`
- Post: `https://x.com/{handle}/status/{id}`
- Replies to a post: open the post URL; the reply tree loads with it
- Search, newest first: `https://x.com/search?q={q}&f=live`
- Search, ranked: `https://x.com/search?q={q}&f=top`
- Following feed: `https://x.com/home` then select "Following"
- Bookmarks: `https://x.com/i/bookmarks`
- Lists: `https://x.com/i/lists/{listId}`
- Compose intent: `https://x.com/intent/post?text={text}`

## Search operators

Combine these to cut result volume before you ever render a page:

- `from:handle`, `to:handle`, `@handle`
- `min_faves:100`, `min_retweets:50`, `min_replies:10`
- `since:2026-01-01 until:2026-02-01`
- `filter:links`, `filter:media`, `filter:verified`
- `-filter:replies` — top-level posts only
- `lang:en`
- `"exact phrase"`, `term1 OR term2`, `-exclude`

Example — high-engagement posts on a topic from the last week, no replies:
`https://x.com/search?q=ai%20agents%20min_faves%3A200%20-filter%3Areplies&f=live`

## Keyboard shortcuts

Faster and more reliable than clicking, since they don't depend on element geometry:

- `n` — new post
- `j` / `k` — next / previous post
- `l` — like focused post
- `r` — reply to focused post
- `t` — repost focused post
- `.` — load new posts
- `g` then `h` — home; `g` then `n` — notifications; `g` then `p` — profile
- `/` — search
- `Cmd/Ctrl+Enter` — send the post you're composing

## Pacing

Reads are cheap; writes are what draws attention. Space posts, replies, likes, and
follows with generous randomised gaps and never batch them:

```js
const q = queueFor('social');            // 1.5-4.5s randomised
await q.map(targets, (t) => replyTo(t));
```

Bursts of identical actions in tight succession are the clearest automation signal on
this platform — more so than any single request. Vary both timing and content.
