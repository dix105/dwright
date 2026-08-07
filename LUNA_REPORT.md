# dwright advanced automation report

## 1. Task chosen

I built and ran a cross-source planetary fact comparison for **Mars and Jupiter**. The task is intentionally more than a page load: it visits four live pages (Wikipedia Mars, Wikipedia Jupiter, NASA Mars Facts, and NASA Jupiter Facts), perceives each page through the Runtime-free accessibility snapshot, makes a conditional UI decision, extracts visible text through `DOMSnapshot`, and synthesizes the results while preserving source differences.

This is non-trivial for this harness because the browser blocks `Runtime.evaluate` and `Runtime.callFunctionOn`; the workflow therefore cannot use normal Playwright locators, page evaluation, or DOM scraping. All perception and interaction had to be done through `snap()`, numeric `@refs`, `click()`, `press()`, and `pageText()`.

## 2. Exact steps and commands

Working directory: `/root/dwright`.

1. Read the primary API documentation and inspected `src/norun.js` to confirm the Runtime-free API.
2. Created `examples/planet_cross_source.js`.
3. Set the already-open CDP endpoint and ran it:

```bash
cd /root/dwright
DW_CDP=http://127.0.0.1:55637 node examples/planet_cross_source.js
```

For each page the script:

- called `goto()` with a real public URL;
- waited for the load/settle period;
- called `snap({maxRefs: 180, maxText: 90})` and used the returned accessibility refs;
- searched the in-memory refs for a language control;
- when found on Wikipedia, clicked the observed `@13` language button and dismissed the resulting UI with `press('Escape')`;
- when not found on NASA, explicitly continued without that interaction;
- called `pageText({maxChars: 50000})`;
- extracted fact fields from the returned text using local string/regex processing;
- printed the snapshot and extracted values.

4. The first exploratory script, `examples/planet_compare.js`, successfully extracted data but hit its 180-second shell timeout while closing the attached browser transport. I did not treat that as a successful clean run. I corrected the reusable script by adding an explicit `process.exit(0)` after extraction and an error handler, then reran it successfully.
5. Created `examples/nasa_fact_probe.js` to probe the NASA page text around factual keywords and ran:

```bash
DW_CDP=http://127.0.0.1:55637 node examples/nasa_fact_probe.js
```

This second run completed with exit code 0 and produced the NASA paragraph values below.
6. Verified that no core harness files were modified:

```bash
git status --short && git diff --stat
```

The only untracked path was `examples/`; no tracked source file was changed and nothing was pushed.

## 3. Real extracted data

### Wikipedia pages, extracted from live `pageText()` output

| Planet | Orbital period (sidereal) | Satellites/moons | Mean radius | Surface gravity | Sidereal rotation |
|---|---|---|---|---|---|
| Mars | `686.980 d (1.88085 yr; 668.5991 sols)` | `2 (Phobos and Deimos)` | `3,389.5 ± 0.2 km` | `3.72076 m/s² (0.3794 g0)` | `1.025957 d; 24 h 37 m 22.7 s` |
| Jupiter | `11.862 yr; 4,332.59 d; 10,476.8 Jovian solar days` | `115 (as of 2026)` | `69,886 ± 0.4 km` | `24.79 m/s²; 2.528 g0` | `9.9250 hours (9 h 55 m 30 s)` |

The exact extraction lines printed by the script included:

```text
FACTS {"planet":"Mars","source":"Wikipedia","orbitalPeriod":"686.980 d ( 1.880 85 yr ; 668.5991 sols ) [ 2 ]","satellites":"2 ( Phobos and Deimos )","meanRadius":"3 389 .5 ± 0.2 km [ b ] [ 6 ] [ 7 ]","surfaceGravity":"3.72076 m/s 2 (0.3794 g 0 ) [ 11 ]","rotation":"1.025 957 d 24 h 37 m 22.7 s [ 9 ]"}
FACTS {"planet":"Jupiter","source":"Wikipedia","orbitalPeriod":"11.862 yr 4,332.59 d 10,476.8 Jovian solar days [ 4 ]","satellites":"115 (as of 2026 ) [ 8 ]","meanRadius":"69 886 ± 0.4 km [ c ] [ 11 ] 10.969 x of Earth","surfaceGravity":"24.79 m/s 2 2.528 g 0 [ c ] [ 14 ]","rotation":"9.9250 hours (9 h 55 m 30 s)"}
```

The normalized table above removes reference-marker whitespace and formats the same values; it does not invent or recompute them.

### NASA pages, extracted from live visible page text

- **NASA Mars Facts** (`https://science.nasa.gov/mars/facts/`): radius `2,106 miles (3,390 kilometers)`; average distance `142 million miles (228 million kilometers)`; Mars completes one rotation every `24.6 hours`; NASA describes `two small moons, Phobos and Deimos`.
- **NASA Jupiter Facts** (`https://science.nasa.gov/jupiter/jupiter-facts/`): Jupiter is `69,911 kilometers` wide and `11 times wider than Earth`; average distance `484 million miles (778 million kilometers)`; one day takes `9.9 hours`; the page contains a link labelled `95 moons that are officially recognized`.

The NASA probe output also captured NASA's qualitative facts: Mars is described as a planet where NASA has sent rovers and as having been warmer/wetter billions of years ago; Jupiter is described as the largest planet and as having the solar system's shortest day.

### Cross-source synthesis

- Both sources agree on the broad rotation comparison: Mars is about a 24-hour day (`24.6 hours` on NASA; `24 h 37 m 22.7 s` sidereal on Wikipedia), while Jupiter rotates in about `9.9 hours` (`9.9250 hours` on Wikipedia).
- The two sources expose a **live count discrepancy for Jupiter's moons**: Wikipedia showed `115 (as of 2026)`, while NASA's current page exposed a link stating `95 moons that are officially recognized`. I preserved this discrepancy instead of silently choosing one value; it is exactly the kind of cross-source issue an automation workflow should surface for review.
- Mars's moon count was consistent: Wikipedia showed `2 (Phobos and Deimos)`, and NASA's text said `two small moons, Phobos and Deimos`.
- Scale was consistent: Wikipedia's mean radii were `3,389.5 km` (Mars) and `69,886 km` (Jupiter), while NASA gave Mars radius `3,390 km` and Jupiter diameter `69,911 km` (a different measurement, so I did not compare those as if they were the same field).

## 4. Breakage and workarounds

- **Runtime gate:** As documented by the repository, normal Playwright APIs are not usable against this browser because Runtime calls are paid-plan gated. I avoided them completely and used `NoRunSession`'s accessibility, DOMSnapshot, Page, and Input paths.
- **Stale refs:** The language-button click invalidated refs, so the script did not attempt to reuse any old ref after the click. It pressed Escape and then extracted page text without relying on refs.
- **Closing transport timeout:** `planet_compare.js` reached its extraction output but the shell command timed out while the browser connection remained alive. The workaround was an explicit clean process exit in the reusable cross-source script. The corrected run completed with exit code 0.
- **NASA field layout:** NASA does not present the same infobox labels as Wikipedia, so the first generic field extractor returned `null` for NASA structured fields. I did not fabricate replacements. Instead, `nasa_fact_probe.js` extracted the actual NASA prose around keywords such as `kilometers`, `day`, `moons`, and `orbit`, which yielded the values reported above.
- No site required login, CAPTCHA handling, or prohibited domains. I did not access x.com, twitter.com, or reddit.com.

## 5. Honest assessment

### What dwright did well

- It drove a real anti-detect browser through a live CDP endpoint without Runtime evaluation.
- `snap()` provided compact, actionable accessibility output with numeric refs, viewport/offscreen partitioning, and visible UI state. The Wikipedia snapshots showed `55`/`56` visible refs and the NASA snapshots showed `29`/`30` visible refs.
- Real synthesized input worked: the script clicked observed language controls and dismissed the resulting UI.
- `pageText()` made useful cross-page extraction possible without JavaScript execution.
- The harness made the important constraint visible: extraction quality depends on understanding how each site structures visible text, not on pretending every site has identical DOM fields.

### Current limits

- There is no direct semantic locator or CSS selector API in the Runtime-free surface; local code must interpret snapshots and manage short-lived refs.
- `pageText()` is a visible-text stream rather than a structured table/field model. Wikipedia's infobox labels and values were split across many text nodes, requiring normalization and careful regex boundaries.
- NASA's content contained navigation, headings, and article text in one stream, so keyword probing was needed to reach the relevant paragraphs.
- The attached browser transport can outlive the Node script unless the script explicitly exits; this should ideally be handled by the library's `close()` implementation or documented more prominently for batch scripts.
- The harness does not provide a built-in cross-source diff/synthesis layer; that was implemented as task-specific local code.

### What I would add

1. A first-class `findRef({role, nameRegex})` helper that exposes the existing refs without requiring every script to inspect `s.refs` directly.
2. A text-window API such as `pageTextAround(/keyword/, {before, after})` for reliable article extraction.
3. A structured table/label-value extractor built on DOMSnapshot, while keeping it Runtime-free.
4. A documented `disconnect()`/`close()` path that guarantees the Node process can terminate cleanly after remote-browser work.
5. Optional per-page extraction traces containing URL, snapshot counts, selected refs, and source text windows for auditability.

## Files created

- `/root/dwright/examples/planet_cross_source.js` — reusable four-page cross-source comparison.
- `/root/dwright/examples/nasa_fact_probe.js` — reusable NASA visible-text keyword probe.
- `/root/dwright/examples/planet_compare.js` — initial two-page exploratory comparison.
- `/root/dwright/LUNA_REPORT.md` — this report.
