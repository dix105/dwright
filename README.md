# dwright

**A Runtime-free CDP harness that drives [DonutBrowser](https://github.com/zhom/donutbrowser) anti-detect profiles.**

Token-efficient accessibility snapshots, human-like synthesized input, and automatic
profile/port discovery — built for LLM agents that need to work inside a real,
logged-in, fingerprint-consistent browser.

---

## Why this exists

DonutBrowser is an excellent open-source anti-detect browser manager: per-profile
fingerprints, proxies, isolated storage, real Chromium. It also ships an MCP server so
AI agents can drive those profiles.

But its automation is gated behind a paid plan — and the gate is enforced **inside the
patched Chromium at the CDP protocol level**, not just in the MCP server. Probing every
CDP domain against a running profile shows exactly what's blocked:

```
BLOCK  Runtime.evaluate            -> "Browser automation requires a paid Donut Browser plan"
BLOCK  Runtime.callFunctionOn      -> same

ALLOW  DOM.querySelector / querySelectorAll     real CSS selectors
ALLOW  DOM.performSearch                        CSS + XPath + plain-text search
ALLOW  DOM.getOuterHTML / getAttributes / describeNode
ALLOW  Accessibility.getFullAXTree              (636 KB on a typical page)
ALLOW  DOMSnapshot.captureSnapshot              (117 KB, 31k nodes w/ attributes)
ALLOW  DOM.getBoxModel / scrollIntoViewIfNeeded
ALLOW  Input.dispatchMouseEvent / dispatchKeyEvent / insertText
ALLOW  Page.navigate / captureScreenshot / getLayoutMetrics
ALLOW  Network.enable / getResponseBody
```

**Playwright and Puppeteer both die here**, because they implement essentially everything
— `page.title()`, `page.content()`, `locator.click()`, every wait — on top of `Runtime`
evaluation.

But note what is *not* blocked. The obvious conclusion — "no JS execution, so scrape flat
text with regex" — is **wrong**. The CDP `DOM` domain ships its own selector engine and
HTML serializer, completely independent of `Runtime`, and none of it is gated. Verified
against a gated profile on a single Wikipedia page:

```
DOM.querySelectorAll('table.infobox tr')                    -> 51 nodes
DOM.performSearch('//table[contains(@class,"infobox")]//th') -> 50 nodes   (XPath)
DOM.performSearch('Mean radius')                             ->  2 nodes   (free text)
DOM.querySelectorAll('a[href]')                              -> 4,618 nodes
DOMSnapshot node arrays                    -> 31,132 nodes with attributes + parentIndex
```

So you get real structured extraction, not regex archaeology. `src/query.js` wraps this.

A harness that never touches `Runtime` works fine. And it turns out to be *better* for
this use case: every click is a synthesized mouse event at real coordinates with human
timing, rather than a JavaScript `.click()` that leaves detectable traces.

> **Note:** this bypasses the *automation* gate, not DonutBrowser's 14-day trial
> (`TRIAL_DURATION_SECONDS` in `commercial_license.rs`). DonutBrowser is a genuinely good
> project — if you rely on it commercially, buy the plan. This exists because CDP is a
> standard protocol and driving your own browser shouldn't require anyone's permission.

---

## Results

**Snapshot compression** — dwright vs. a raw accessibility tree dump (the format
Playwright-MCP and similar harnesses feed to models):

| Page | Raw a11y tree | dwright | Saving |
|---|---|---|---|
| news.ycombinator.com | 94,786 chars | 14,142 | **85.1%** |
| wikipedia.org/Web_scraping | 285,426 chars | 21,911 | **92.3%** |
| *average* | | | **88.7%** |
| *viewport-only mode* | | | **92.9%** |

Against a live DonutBrowser profile, where the raw `Accessibility.getFullAXTree` payload
is 636 KB:

```
news.ycombinator.com        5,519 chars | 158 refs | 125 visible | 751 ms   (99.1% smaller)
wikipedia.org/Web_scraping 14,057 chars | 349 refs |  86 visible | 921 ms
```

**Latency.** A naive implementation calling `DOM.getBoxModel` per element took
**26,134 ms** per snapshot over an SSH tunnel. Batching all geometry into a single
`DOMSnapshot.captureSnapshot({ includeDOMRects: true })` call brought it to **751 ms —
35× faster**, with geometry resolved for 158/158 elements.

**Identity preservation.** The profile's fingerprint and proxy stay fully intact:

```
exit IP   106.205.250.104
geo       Bharti Airtel Limited — Ahmedabad, Gujarat, India
tz        Asia/Kolkata
flags     mobile=true  proxy=false  hosting=false
```

The harness itself ran on a datacenter host whose IP never appeared in any request.
Sites served locale-appropriate content (Hindi UI), confirming the fingerprint's
timezone/language and the proxy's geo stayed consistent.

---

## Install

```bash
git clone https://github.com/dix105/dwright.git
cd dwright
npm install
```

Requires Node 18+. The only dependency is `playwright-core`, used purely as a CDP
transport — none of its `Runtime`-dependent APIs are used against gated profiles.

---

## Quick start

Launch a profile in DonutBrowser, then:

```bash
# find running profiles and their CDP ports
node cli.js list

# compressed snapshot of a page
node cli.js snap https://example.com

# check the profile's exit IP and geo
node cli.js identity
```

If DonutBrowser runs on another machine (e.g. Windows desktop, harness on a Linux
server), add `--ssh` and dwright will discover the port **and open the tunnel itself**:

```bash
node cli.js list     --ssh user@windows-host
node cli.js snap     --ssh user@windows-host https://example.com
node cli.js identity --ssh user@windows-host
```

---

## Library usage

```js
const { endpointFor } = require('./src/discover');
const { NoRunSession } = require('./src/norun');

// Auto-discover the profile and tunnel (omit `ssh` when running locally)
const prof = await endpointFor('MyProfile', { ssh: 'user@windows-host' });

const s = new NoRunSession();
await s.attach(prof.endpoint);

await s.goto('https://example.com');

const snap = await s.snap();
console.log(snap.text);
// # https://example.com/
// # viewport 1907x904 | scrollY 0 | 2 visible / 2 total refs
// @1 heading "Example Domain"
// @2 link "Learn more"

await s.click('@2');                              // real mouse event at element center
await s.type('@5', 'hello', { instant: false });  // per-character key events, 45–95 ms jitter
await s.press('Enter');

const text = await s.pageText();                  // visible text, no Runtime needed
await s.screenshot('shot.jpg');
```

---

## API

### `NoRunSession`

| Method | Description |
|---|---|
| `attach(endpoint)` | Connect to a running profile over CDP |
| `useExistingPage(i)` | Drive an already-open tab instead of a new one |
| `goto(url, {timeout, settle})` | `Page.navigate` + load-lifecycle wait |
| `snap({maxText, includeLandmarks, withGeometry, maxRefs})` | Compressed indexed snapshot |
| `click('@N', {settle})` | Scroll into view + synthesized mouse down/up |
| `type('@N', text, {instant, clear})` | Focus + real key events with human cadence |
| `press(key)` | `Enter`, `Tab`, `Escape`, `Delete`, … |
| `scroll(dy)` | Mouse wheel event |
| `pageText({maxChars})` | Visible text via `DOMSnapshot` |
| `screenshot(path)` | JPEG capture |
| `currentUrl()` | Via `Page.getFrameTree` |

### `session.q` — selector-based extraction (`src/query.js`)

Available on any attached session. Uses the DOM domain only, so it works on gated profiles.

| Method | Description |
|---|---|
| `q.queryAll(css)` | CSS selector -> array of nodeIds |
| `q.queryOne(css)` | First match, or null |
| `q.extract(css, {limit, withAttrs, withHtml})` | `[{text, html?, attrs?}]` per match |
| `q.table(css)` | Label -> value map from a `<tr><th>/<td>` table (infoboxes, spec tables) |
| `q.search(query)` | CSS **or** XPath **or** plain text -> nodeIds |
| `q.xpath(expr)` | XPath -> array of text |
| `q.links({selector, limit})` | `[{href, text, title}]` with absolute URLs |
| `q.html(nodeId)` / `q.text(nodeId)` / `q.attrs(nodeId)` | Per-node access |

```js
await s.goto('https://en.wikipedia.org/wiki/Mars');

const infobox = await s.q.table('table.infobox tr');
// { 'Mean radius': '3389.5±0.2 km[b][6][7]',
//   'Surface gravity': '3.72076 m/s2 (0.3794 g0)[11]',
//   'Satellites': '2 (Phobos and Deimos)', ... }   41 rows parsed

const intro = await s.q.xpath('//div[contains(@class,"mw-content-ltr")]/p[position()<=2]');
const links = await s.q.links({ selector: '#bodyContent a[href^="/wiki/"]' });
```

### `discover`

| Function | Description |
|---|---|
| `discover({ssh, dataDir, tunnel})` | List profiles with live CDP endpoints |
| `endpointFor(name, opts)` | Get one profile's endpoint (auto-tunnels when `ssh` set) |
| `openTunnel(sshTarget, remotePort, localPort)` | Manual tunnel control |
| `probeCdp(port, host)` | Check whether a port speaks CDP |

---

## How it works

**Discovery.** DonutBrowser assigns a random `--remote-debugging-port` on every profile
launch, so the endpoint changes constantly. dwright reads each profile's
`metadata.json` for its `process_id`, maps that PID to a listening TCP port, then probes
`/json/version` to confirm it speaks CDP. Works locally or over SSH.

**Perception.** Instead of dumping the accessibility tree, dwright filters it to
interactive roles plus landmarks, drops presentational nodes, deduplicates identical
role+name pairs (menus rendered twice, sticky headers), and emits one line per element
with a stable `@N` ref.

**Front-loading.** In-viewport elements come first in visual order, offscreen ones after
a separator. When output is truncated, the agent loses the least relevant half — not a
random slice.

**Geometry.** One `DOMSnapshot.captureSnapshot({includeDOMRects: true})` call resolves
every element's bounds at once, rather than N sequential round trips.

**Action.** Clicks resolve a ref to its `backendDOMNodeId`, scroll it into view via
`DOM.scrollIntoViewIfNeeded`, then dispatch `mouseMoved` → pause → `mousePressed` →
pause → `mouseReleased` at the element's center. Typing dispatches per-character key
events with randomized 45–95 ms delays. Instant `Input.insertText` is opt-in only.

**Ref lifetime.** Refs are invalidated on navigation and scroll. Using a stale ref throws
an explicit *transient* error so retry loops can distinguish "re-snapshot and try again"
from "this element genuinely doesn't exist".

---

## Repo layout

```
cli.js                      command-line interface
src/norun.js                the production harness (Runtime-free) — use this
src/query.js                CSS/XPath/text extraction via the DOM domain
src/discover.js             auto-discovery of profiles + CDP ports, local or over SSH
src/resolve.js              endpoint resolution (DW_CDP / DW_SSH / local)
src/snapshot.js             DOM-based compressor for ordinary Chromium
src/dwright.js              Playwright session + script-block REPL for ordinary Chromium
src/bench.js                token benchmark: raw a11y tree vs compressed
src/e2e-norun.js            end-to-end proof against a live profile
src/perf.js                 snapshot latency benchmark
src/identity.js             exit IP / fingerprint verification
src/probe-cdp.js            which CDP methods a profile allows/blocks
src/probe-alternatives.js   proves DOM-domain querying works while Runtime is gated
examples/structured-extract.js   multi-page structured extraction + synthesis
```

`snapshot.js` and `dwright.js` target ordinary Chromium where `Runtime` is available.
They include a script-REPL execution model — the agent writes one block of Playwright JS
that runs many steps in a single call, instead of one LLM round trip per click. Against
DonutBrowser profiles, use `norun.js`.

---

## Limits

- **No JS evaluation against gated profiles.** You cannot run arbitrary in-page
  JavaScript. But you *can* use real CSS selectors, XPath, and HTML serialization via the
  DOM domain (see `src/query.js`) — the practical loss is much smaller than it first
  appears. What you genuinely lose: computed styles, live JS state, and anything that
  requires calling a page function.
- **Shadow DOM** needs `pierce: true` on `DOM.getDocument`; not enabled by default.
- **CDP ports change on every profile launch.** Use `discover()` rather than hardcoding.
- **One CDP port per profile**; multiple profiles need multiple tunnels.

---

## Prior art

The design borrows deliberately from work worth reading:

- **[Aside's SOTA browser agent writeup](https://aside.com/blog/how-we-built-the-sota-browser-agent-that-outperforms-fable)**
  — match the model's training-data distribution, protect the context window, a modified
  accessibility tree with heuristic node removal.
- **[ego-lite](https://github.com/citrolabs/ego-lite)** — script-block execution over
  tool-call ping-pong; per-site "learnings" packs.
- **[Playwright MCP](https://github.com/microsoft/playwright-mcp)** — the snapshot + ref
  interaction loop.
- **[browser-use](https://github.com/browser-use/browser-use)** — DOM serialization with
  paint-order analysis, and the watchdog pattern for production hardening.
- **[DonutBrowser](https://github.com/zhom/donutbrowser)** — the profile, fingerprint,
  and proxy substrate this rides on.

## License

MIT
