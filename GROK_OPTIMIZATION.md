# GROK Optimization Report — dwright `snap()` latency

**Date:** 2026-08-07  
**Endpoint:** `DW_CDP=http://127.0.0.1:55637` (SSH tunnel to remote DonutBrowser/Wayfern Chromium)  
**Scope:** `src/norun.js` only (no changes to `query.js`, `discover.js`, `cli.js`)  
**Benchmark:** `examples/bench-optimized.js` (N=5 runs/mode/page)  
**Raw JSON:** `/tmp/dwright-bench-optimized.json`

---

## What changed

### (A) Parallelize independent CDP calls in `snap()`

Before, `snap()` awaited sequentially:

1. `Accessibility.getFullAXTree`
2. `Page.getLayoutMetrics`
3. `DOMSnapshot.captureSnapshot` (via `_boxesBatch`)
4. `Page.getFrameTree` (via `currentUrl()` — serial tail)

After: a single `Promise.all` over AX + DOMSnapshot + (layout if dims uncached) + `currentUrl()`.  
Geometry is indexed from the already-fetched DOMSnapshot (`_indexBoxesFromSnapshot`) — no second snapshot call.

### (B) Viewport dimension cache

- Cache **only** `cssLayoutViewport.clientWidth/Height` on the session (`this._vpCache`).
- **Do not cache scrollY** — it changes on every scroll and drives the header (and would break any future scroll-aware classification).
- Fresh `scrollY` comes from `DOMSnapshot.documents[0].scrollOffsetY` when geometry is on (default), which we already pay for.
- Invalidate on `goto()` and via `invalidateViewportCache()`.
- `scroll()` reuses cached dims for the wheel event center point.

---

## Real measured before/after

All numbers from a live run of `node examples/bench-optimized.js` against the tunnel.

### Hacker News (`https://news.ycombinator.com`)

| Mode | Total avg ± std | ax | layout | DOMSnapshot | url (getFrameTree) |
|------|----------------:|---:|-------:|------------:|-------------------:|
| **OLD serial** | **769.8 ± 93.5 ms** | 213.2 | 199.2 | 192.3 | 163.5 |
| **NEW parallel+cache** | **374.8 ± 5.7 ms** | 231.2 | 73.3* | 235.8 | 372.8 |

\*layout avg is diluted by cache hits: call counts per snap = `[1, 0, 0, 0, 0]`

- **Speedup: 2.05×** (saved **395 ms**/snap)
- Per-run NEW totals: 369.5, 378.0, 375.5, 368.9, 382.1 ms

### Wikipedia (`https://en.wikipedia.org/wiki/Web_scraping`)

| Mode | Total avg ± std | ax | layout | DOMSnapshot | url (getFrameTree) |
|------|----------------:|---:|-------:|------------:|-------------------:|
| **OLD serial** | **877.3 ± 35.1 ms** | 289.7 | 162.4 | 248.4 | 174.0 |
| **NEW parallel+cache** | **330.1 ± 10.5 ms** | 299.5 | 67.9* | 326.6 | 326.9 |

\*layout calls per snap = `[1, 0, 0, 0, 0]`

- **Speedup: 2.66×** (saved **547 ms**/snap)
- Per-run NEW totals: 345.1, 327.1, 323.7, 335.8, 319.0 ms

### Pre-change microbench (serial vs bare `Promise.all` of the three CDP calls)

Captured before the code change (`examples/_baseline-capture.js`):

| Page | Serial sum | Parallel wall | Overlap |
|------|----------:|--------------:|--------:|
| HN | 619.4 ms | 373.0 ms | 1.66× |
| Wikipedia | 706.2 ms | 317.5 ms | 2.22× |

**Hypothesis confirmed:** concurrent CDP sends over one WebSocket **do overlap** in this browser. They do not fully serialize. Wall time ≈ slowest leg (plus some contention stretch), not the sum.

---

## Correctness (must not regress)

Side-by-side old serial path vs new `snap()` on the same session/page (last run of each mode). Compared refs, role+name, in-viewport flag, and geometry presence.

### Hacker News

| Metric | Old | New | Match |
|--------|----:|----:|------:|
| refs | 155 | 155 | 100% |
| in-viewport | 124 | 124 | 100% |
| geometry | 155/155 | 155/155 | 100% |
| role+name | — | — | 100% |
| header | `viewport 1890x904 \| scrollY 0 \| 124 visible / 155 total refs` | identical | yes |
| **perfect** | | | **YES** |

### Wikipedia

| Metric | Old | New | Match |
|--------|----:|----:|------:|
| refs | 357 | 357 | 100% |
| in-viewport | 93 | 93 | 100% |
| geometry | 356/357 | 356/357 | 100% |
| role+name | — | — | 100% |
| header | `viewport 1890x904 \| scrollY 0 \| 93 visible / 357 total refs` | identical | yes |
| **perfect** | | | **YES** |

Baseline geometry bar from the task (152/152 HN, 356/357 Wiki) is met (this run: 155/155 and 356/357 — HN content drift is normal).

### Scroll / cache sanity (Wikipedia)

| | Before scroll | After `scroll(1200)` |
|--|---------------|----------------------|
| header | `scrollY 0 \| 93 visible` | `scrollY 1500 \| 60 visible` |
| `Page.getLayoutMetrics` calls | 1 (cold) | **0** (cache hit; scrollY from DOMSnapshot) |

`scrollY` updates correctly without a layout call. Viewport dims stay at 1890×904.

### Regression suite

- `node src/e2e-norun.js` → **PASS** (snapshot ~371 ms on HN; click + DDG search + screenshot OK)
- `node examples/structured-extract.js` → **PASS** (Mars/Jupiter/Saturn infobox parse OK)

---

## What actually worked

1. **Parallel CDP (`Promise.all`)** — the big win. ~2.0–2.7× end-to-end on real pages over the tunnel. Browser overlaps AX tree build, DOM snapshot, layout metrics, and frame-tree reads.
2. **Folding `currentUrl()` / `Page.getFrameTree` into the same `Promise.all`** — previously a **serial ~160–175 ms tail** after the heavy calls. Original `profile-time.js` never counted this; full `snap()` did. Parallelizing it was free correctness-wise and material for wall time.
3. **One shared DOMSnapshot** taken up-front (in parallel with AX) instead of after candidate filtering — same payload, earlier start, no dependency on the AX result for the CDP fetch itself.
4. **`scrollY` from `DOMSnapshot.scrollOffsetY`** — correct split: dims cacheable, scroll not. Keeps header and future scroll-aware logic honest without a layout RTT when geometry is on.

## What did NOT work / less than expected

1. **Viewport dimension cache ≈ no wall-time win on warm `snap()` once layout is already parallel.**  
   HN new totals: cold (layout×1) **369.5 ms** vs warm (layout×0) **368.9–382 ms** — noise, not a cut. Layout was rarely the long pole after parallelization; skipping it does not move `max(legs)`.
2. **Theoretical bound `max(ax,ds,layout)` underestimates real parallel wall.** Under concurrency, individual legs often **stretch** (contention on the browser and/or tunnel):
   - Wiki DOMSnapshot: 248 ms serial → **327 ms** in parallel
   - HN layout microbench under parallel: could inflate to ~280–370 ms  
   Still a large net win vs the serial **sum**, but not the ideal “max of serial legs.”
3. **`Page.getFrameTree` can become the long pole** when fired alongside heavy AX/DS (~327–373 ms observed). Parallelism exposes it; it used to hide behind the serial sum.
4. **Cache does not help the cold first snap** after `goto()` (by design — we invalidate on navigation). First snap still fetches layout once to seed dims.

## Surprises

1. **CDP concurrency works over a single session WebSocket** on this Donut/Chromium build. Worth measuring rather than assuming serialize-or-not — here it clearly overlaps (~1.7–2.5× on the three-call microbench alone).
2. **Full `snap()` was ~150–200 ms slower than the three-call profile** because of the trailing `currentUrl()` RTT — an easy miss if you only profile the three named calls.
3. **Warm layout cache is still worth keeping** for non-wall reasons: less browser work, faster `scroll()`, and a correct scrollY source without layout when DS is present — just don’t sell it as another 160 ms off every snap after (A).
4. **Pre-existing classification quirk (unchanged):** `inViewport` is `box.top >= -50 && box.top <= vpH` with DOMSnapshot document coordinates and **no `scrollY` subtract**. After scrolling Wiki, visible count dropped 93→60 while scrollY became 1500 — consistent with that formula, identical old/new. Not introduced by this work; fixing it would be a behavior change outside this optimization.

---

## Files

| Path | Role |
|------|------|
| `src/norun.js` | Parallel snap + vp cache + scrollY-from-DS + shared box indexer |
| `examples/bench-optimized.js` | Old-vs-new timing + correctness diff on 2 pages, N=5 |
| `GROK_OPTIMIZATION.md` | This report |

No git commits, no push.
