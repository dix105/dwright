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

**Latency.** Three separate wins, each measured:

1. A naive implementation calling `DOM.getBoxModel` per element took **26,134 ms** per
   snapshot over an SSH tunnel. Batching all geometry into a single
   `DOMSnapshot.captureSnapshot({ includeDOMRects: true })` call brought it to **751 ms —
   35× faster**, geometry resolved for 158/158 elements.

2. The three CDP reads (`getFullAXTree`, `captureSnapshot`, `getLayoutMetrics`) are
   independent but were awaited sequentially. They genuinely overlap on one WebSocket —
   verified, not assumed: **690 ms serial -> 324 ms parallel (2.1×)**. Viewport
   *dimensions* are now cached; scroll offset is not (it changes constantly) and instead
   comes free from `DOMSnapshot.scrollOffsetY`.

3. **Where the harness runs matters more than any code change.** Profiling showed 99.6% of
   snapshot latency was waiting on CDP and only 2.6 ms was local processing. Measured
   round-trip to the same endpoint: **470 ms through an SSH tunnel vs 0.6 ms on the
   browser's own host** — ~780× difference.

```
Hacker News snapshot
  original (tunnel, sequential)     617.8 ms
  + parallel + viewport cache       379   ms
  + running on the browser's host    77   ms      = 8.0x total
```

The lesson generalises: before rewriting a harness in a faster language, profile it. Here
the host language accounted for 0.4% of the time.

**Identity preservation.** The profile's fingerprint and proxy stay fully intact:

```
exit IP   <mobile carrier IP>
geo       mobile carrier, matching the profile's timezone
flags     mobile=true  proxy=false  hosting=false
```

The harness itself ran on a datacenter host whose IP never appeared in any request.
Sites served locale-appropriate content, confirming the fingerprint's timezone/language
and the proxy's geo stayed consistent.

---

## Why a mobile proxy

Exit IP is the single biggest factor in how often you see a CAPTCHA — bigger than any
fingerprint tweak.

Datacenter IPs (AWS, Hetzner, DigitalOcean) are published in public ASN ranges. Cloudflare
and friends know exactly which blocks belong to hosting providers, and traffic from them
gets challenged aggressively because almost none of it is a real person.

Mobile carrier IPs are the opposite. Carriers put thousands of real subscribers behind a
handful of addresses via CGNAT, so blocking one IP punishes a crowd of genuine users.
Anti-bot systems know this and are far more permissive. Same automation, same fingerprint,
dramatically fewer challenges — purely because of where the packets appear to come from.

A 4G/5G dongle proxy also gives you something datacenter IPs never do: **rotation**. If an
IP does get burned, reboot the dongle and the carrier hands you a fresh one.

`src/proxy-auth.js` and `src/rotate.js` support this pattern:

```bash
cp .env.example .env.local     # fill in your proxy credentials
node src/proxy-auth.js &       # local shim, injects auth for the browser

node src/rotate.js --check     # print current exit IP
node src/rotate.js             # rotate and wait for the new IP
```

Why the shim exists: Chromium's `--proxy-server` flag **cannot carry credentials**, and the
usual workaround (answering `Fetch.authRequired` over CDP) is fragile on a gated profile.
So `proxy-auth.js` runs a tiny local proxy that accepts unauthenticated connections from
the browser and injects `Proxy-Authorization` on the way upstream, handling both CONNECT
tunnels and plain HTTP. Launch the browser with `--proxy-server=http://127.0.0.1:8899`.

Rotation reboots the dongle: it takes ~30-45s and drops in-flight traffic, so drain your
requests before rotating. `rotate()` polls until the exit IP actually changes rather than
assuming a fixed delay, and treats a dropped connection on the trigger call as success
(the dongle often kills the socket as it reboots).

Verified on a live rotation: the exit IP changed to a different carrier address
within ~45s of triggering the reboot.

## Running on a Linux server (headless host, headed browser)

You do **not** need a desktop. `--headless` is detectable in dozens of ways; instead run a
genuinely headed browser against a virtual X display. Chrome renders normally — real
window, real compositor, real dimensions — there's simply no monitor attached.

```bash
sudo apt-get install -y xvfb mesa-vulkan-drivers libgl1-mesa-dri libglx-mesa0

xvfb-run -a --server-args="-screen 0 1920x1080x24 +extension GLX +extension RANDR +render"   ./chrome     --remote-debugging-port=9333 --remote-debugging-address=127.0.0.1     --user-data-dir=/tmp/profile-1 --no-first-run --no-sandbox     --use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader     --proxy-server=http://127.0.0.1:8899
```

### The WebGL trap (and its fix)

Out of the box on a GPU-less server you get:

```
WebGL Vendor    Canvas has no webgl context
WebGL Renderer  Canvas has no webgl context
```

That is a loud bot signal — real browsers always have WebGL. The cause is that Chromium's
Linux portable build ships `libvk_swiftshader.so` but **no Vulkan ICD manifest**, so ANGLE
cannot find its own software renderer. Pointing `VK_ICD_FILENAMES` at Mesa's lavapipe makes
it worse (`Internal Vulkan error (-7): A requested extension is not supported`).

Write the missing manifest next to the browser binary:

```json
{
  "file_format_version": "1.0.0",
  "ICD": {
    "library_path": "/abs/path/to/browser/libvk_swiftshader.so",
    "api_version": "1.0.5"
  }
}
```

then launch with `VK_ICD_FILENAMES=/abs/path/to/browser/vk_swiftshader_icd.json`. Result:

```
WebGL Vendor    Google Inc. (NVIDIA Corporation)
WebGL Renderer  ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 3060/PCIe/SSE2, OpenGL ES 3.2)
```

### Bot-detection results on a Linux server

Real output from `bot.sannysoft.com`, driven by this harness through a mobile proxy:

```
WebDriver (New)             missing (passed)
WebDriver Advanced          passed
Chrome (New)                present (passed)
Plugins Length              5
Plugins is of type          PluginArray (passed)
Languages                   hi-IN,hi          <- matched the proxy geo automatically
WebGL Vendor                Google Inc. (NVIDIA Corporation)
PHANTOM_* / HEADCHR_*       all ok
CHR_DEBUG_TOOLS             ok                <- CDP attachment not detected
VIDEO_CODECS                h264 "probably"
window.outerHeight 1048 vs innerHeight 961    <- real chrome UI offset
```

The locale matching is worth calling out: with the proxy attached, the browser's reported
languages changed on their own to match the exit IP's country. Locale/timezone/IP agreement
is one of the most-checked consistency signals, and it came free.

## Remote viewing (watching the browser, solving CAPTCHAs)

Automation runs fine unattended, but sometimes a human needs the screen: creating a
fingerprinted profile, completing a login, or solving a CAPTCHA the agent cannot.
Neither case needs a desktop — run a genuinely headed browser on a virtual display and
view it over VNC.

Two paths, both in `scripts/`:

```bash
./scripts/launch-visible.sh    # Xvfb + x11vnc   — simple, works anywhere
./scripts/launch-wayvnc.sh     # sway + wayvnc   — much lower latency
```

Measured on the same host, 1920x1080, localhost, screen actively scrolling:

| | x11vnc | wayvnc |
|---|---|---|
| full frame | 825.8 ms | **42.2 ms** |
| p50 incremental | 24.0 ms | **1.1 ms** |
| p95 incremental | **296.5 ms** | 495.1 ms |
| bytes/update | 23.9 KB | **16.6 KB** |

The gap is architectural: x11vnc polls the X server for damage, while wayvnc receives
frames from the compositor via `wlr-screencopy` as they are produced.

**Which to use.** If a person watches the screen or solves CAPTCHAs, use wayvnc — the
p50 is what they feel, and 1.1 ms versus 24 ms is the difference between responsive and
laggy. For unattended automation nobody sees either number, so x11vnc's simpler setup
(no compositor, no seat) is the better default. x11vnc also wins the p95 tail.

**Fingerprint identity is unaffected by either choice.** The browser's GPU/canvas
identity is generated per *profile directory* on first launch and persists there —
verified by running the same profile repeatedly (identical values) and by launching
three fresh copies, which produced three different GPUs including one that was still an
X11 client. Moving an existing profile between X11 and Wayland changes nothing.
*Copying* a profile directory does mint a new identity, so copy deliberately.

### Matching the display to the profile's spoofed window size

Wayfern randomises the window dimensions it reports to JavaScript, per profile — the
same treatment it gives the GPU string. But it only spoofs the JS properties. The page
still *renders* at the full display size, so `document.documentElement.clientWidth`
keeps the real value, producing a combination no real browser can generate:

```
window.outerWidth       980    <- spoofed
window.innerWidth       960    <- spoofed
document...clientWidth 1869    <- NOT spoofed, the true render width
```

A 1869px document cannot fit in a 960px viewport. Chrome's own layout engine confirms
the spoof is cosmetic: `Page.getLayoutMetrics` reported a real 1885px viewport.
Verified as Wayfern-specific by running plain Chromium with identical flags on the same
display — it reported a consistent 1919/1919/1888.

The fix is *not* to override the window size. Forcing it with `Browser.setWindowBounds`
or `Emulation.setDeviceMetricsOverride` would overwrite Donut's deliberate per-profile
randomisation, and the emulation flags are themselves detectable. Instead, shrink the
compositor output to whatever the profile claims:

```bash
node examples/fit-screen.js            # report what the profile claims vs what renders
node examples/fit-screen.js --apply    # resize the sway output to match
```

`launch-wayvnc.sh` does this automatically (set `FIT_SCREEN=0` to skip). Measured
before and after on the same profile:

```
before   document 1869px inside a 960px viewport   IMPOSSIBLE
after    document  949px inside a 960px viewport   OK
```

The fingerprint is untouched — WebDriver still absent, plugins 5, locale still matched
to the proxy, GPU string unchanged. Only the display resolution moved. This only works
on the Wayland path, since it needs a compositor that can resize an output at runtime.

Full methodology, raw benchmark output, and a 58-row fingerprint diff are in
[WAYVNC_COMPARISON.md](WAYVNC_COMPARISON.md).

Both scripts bind VNC to localhost only. Reach them over an SSH tunnel:

```bash
ssh -N -L 5901:127.0.0.1:5901 user@server
```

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

### `session.api` — API-over-DOM (`src/apitap.js`)

Capture the site's own network calls, then reuse them. A replayed request carries the
same cookies, auth headers, and client-version headers as the site's own traffic —
because it *is* the site's own request shape. Structured JSON, no selector rot, one
request instead of a full page render. Uses the Network domain, never Runtime.

| Method | Description |
|---|---|
| `api.record({filter, includeAll})` | Start capturing API-shaped requests |
| `api.stop({withBodies, maxBodyChars})` | Stop and return captures with parsed `.json` |
| `api.getJson(url)` | GET a JSON endpoint using the browser's session |
| `api.replay(call, overrides)` | Re-issue a captured call with modified params |
| `ApiTap.summarize(calls)` | Compact one-line-per-call listing for an agent |

```js
await s.api.record();
await s.goto('https://hn.algolia.com/?q=browser+automation', { settle: 6000 });
const calls = await s.api.stop();
// GET 200 .../1/indexes/Item_dev/query?... (33079b json)

const r = await s.api.getJson('https://hn.algolia.com/api/v1/search?query=anti+detect+browser');
r.json.nbHits;   // 166 — structured, no DOM parsing
```

### `session.knowledge()` — context-triggered site packs (`src/skills.js`)

Site knowledge is valuable but expensive. Packs in `packs/` declare their own triggers
in frontmatter, and only matching packs are loaded — a pack costs zero tokens until it
is relevant.

```yaml
---
name: linear
autoInject:
  url: [linear.app, linear.new]
  keywords: [linear, issue tracker]
---
```

```js
const k = await s.knowledge('find the issue tracker');
k.packs;         // [{ name: 'linear', why: ['url:linear.app'] }]
k.bytesLoaded;   // 780 of 9321 available (8%)
```

Measured selectivity on the bundled packs:

```
github.com/browser-use          -> github     1835b of 9321b (20%)
en.wikipedia.org/wiki/Mars      -> wikipedia  1106b of 9321b (12%)
"search google for AI agents"   -> google-search (matched out of word order)
"nothing relevant here"         -> none          0b (0%)
```

Packs document **canonical URLs and keyboard shortcuts, not CSS selectors** — selectors
break on every redesign, while `https://linear.new` and "press `C` to create an issue"
survive for years. Keyboard-driving is also more reliable than clicking, since it does
not depend on element geometry or overlays.

Bundled: `github`, `linkedin`, `linear`, `youtube`, `google-search`, `x-twitter`,
`wikipedia`.

### Serial pacing for detection-sensitive endpoints (`src/ratelimit.js`)

**Never run search queries in parallel.** Parallel bursts trigger CAPTCHA even when
every individual query looks completely normal — the signal is the timing signature,
not the content. A human does not issue five searches in the same 200 ms.

```js
const { queueFor, noParallel } = require('./src/ratelimit');

const q = queueFor('search');                       // 3-8s randomised gaps
const results = await q.map(queries, (query) => search(query));   // strictly serial

const guarded = noParallel(search, 'search');       // throws loudly on overlap
```

Real output — gaps are randomised, never simultaneous:

```
alpha    fired at +1ms
beta     fired at +1178ms
gamma    fired at +2327ms
parallel guard: first=fulfilled, second=rejected
```

Presets: `search` (3-8s), `social` (1.5-4.5s), `browse` (0.8-2.5s), `api` (0.2-0.6s).
Note this rule is about *detection-sensitive* endpoints specifically — benign public
APIs (YouTube metadata, transcripts) can be fetched concurrently without issue.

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
scripts/launch-visible.sh   headed browser on Xvfb + x11vnc
scripts/launch-wayvnc.sh    headed browser on sway + wayvnc (lower latency)
examples/fit-screen.js      match display size to the profile's spoofed window
examples/geometry-check.js  verify reported window geometry is internally consistent
examples/vnc-bench.js       RFB framebuffer latency benchmark
examples/vnc-load.js        keeps the screen changing while benchmarking
src/apitap.js               capture + replay the site's own API calls
src/skills.js               autoInject: context-triggered site-pack loading
src/ratelimit.js            serial pacing for detection-sensitive endpoints
packs/                      site packs (canonical URLs + shortcuts, not selectors)
src/proxy-auth.js           local shim injecting proxy credentials for the browser
src/rotate.js               mobile-IP rotation + exit-IP check
src/probe-cdp.js            which CDP methods a profile allows/blocks
src/probe-alternatives.js   proves DOM-domain querying works while Runtime is gated
examples/structured-extract.js   multi-page structured extraction + synthesis
examples/parallel-test.js        proves CDP calls overlap; measures the gain
examples/profile-time.js         splits CDP wait vs local processing time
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

Three patterns here come specifically from studying Aside's shipped skill set: the
`autoInject` frontmatter trigger mechanism, the serial-query rule for search engines
(their google-search skill warns that parallel bursts trigger CAPTCHA even when each
query looks normal), and site packs written as canonical URLs plus keyboard shortcuts
rather than selector lists.

## License

MIT
