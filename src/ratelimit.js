/**
 * ratelimit.js — serial execution + pacing for detection-sensitive endpoints.
 *
 * WHY THIS EXISTS
 * Aside's google-search skill carries an explicit warning worth internalising:
 * parallel query bursts trigger CAPTCHA and bot blocks *even when each individual
 * query looks perfectly normal*. The tell isn't any single request — it's the
 * timing signature. Humans don't fire five searches in the same 200 ms.
 *
 * So for search engines and similar endpoints: never Promise.all. Run strictly
 * serial, with a randomised human-scale gap between calls.
 *
 * This is the opposite of the advice for benign endpoints (see how the YouTube
 * skill happily parallelises metadata+transcript+comments) — the rule is about
 * *detection-sensitive* endpoints specifically.
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A serial queue with randomised pacing.
 * Every task runs one at a time, separated by a jittered delay.
 */
class SerialQueue {
  /**
   * @param {{minGapMs?:number, maxGapMs?:number, name?:string, onWait?:Function}} opts
   */
  constructor({ minGapMs = 2500, maxGapMs = 6000, name = 'queue', onWait = null } = {}) {
    this.minGapMs = minGapMs;
    this.maxGapMs = maxGapMs;
    this.name = name;
    this.onWait = onWait;
    this.lastRun = 0;
    this.chain = Promise.resolve();
    this.count = 0;
  }

  _gap() {
    return this.minGapMs + Math.random() * (this.maxGapMs - this.minGapMs);
  }

  /**
   * Queue a task. Returns a promise for its result.
   * Tasks never overlap, and consecutive tasks are spaced by a random gap.
   */
  run(fn) {
    const task = this.chain.then(async () => {
      const since = Date.now() - this.lastRun;
      const need = this._gap();
      if (this.lastRun && since < need) {
        const waitMs = Math.round(need - since);
        if (this.onWait) this.onWait(waitMs, this.name);
        await sleep(waitMs);
      }
      this.lastRun = Date.now();
      this.count += 1;
      return fn();
    });
    // Keep the chain alive even if a task rejects.
    this.chain = task.then(() => {}, () => {});
    return task;
  }

  /** Run an array of inputs strictly serially. Never use Promise.all here. */
  async map(items, fn) {
    const out = [];
    for (let i = 0; i < items.length; i++) {
      out.push(await this.run(() => fn(items[i], i)));
    }
    return out;
  }
}

/**
 * Guard that makes accidental parallelism *loud* instead of silent.
 * Wrap a detection-sensitive function; if it is called again while a call is
 * still in flight, it throws with an explanation rather than quietly burning
 * the IP's reputation.
 */
function noParallel(fn, label = 'operation') {
  let inFlight = false;
  return async (...args) => {
    if (inFlight) {
      throw new Error(
        `${label}: parallel call detected. Detection-sensitive endpoints must run ` +
        `serially — parallel bursts trigger CAPTCHA even when each request looks normal. ` +
        `Use SerialQueue.map() instead of Promise.all().`
      );
    }
    inFlight = true;
    try {
      return await fn(...args);
    } finally {
      inFlight = false;
    }
  };
}

/** Preset pacings, tuned by how aggressively each surface profiles timing. */
const PRESETS = {
  // Search engines are the most timing-sensitive surface in normal use.
  search: { minGapMs: 3000, maxGapMs: 8000 },
  // Logged-in social feeds: scrolling/reading cadence.
  social: { minGapMs: 1500, maxGapMs: 4500 },
  // Ordinary page navigation.
  browse: { minGapMs: 800, maxGapMs: 2500 },
  // Benign public APIs — pacing mostly to be polite.
  api: { minGapMs: 200, maxGapMs: 600 },
};

function queueFor(kind = 'browse', overrides = {}) {
  return new SerialQueue({ ...(PRESETS[kind] || PRESETS.browse), name: kind, ...overrides });
}

module.exports = { SerialQueue, noParallel, queueFor, PRESETS, sleep };
