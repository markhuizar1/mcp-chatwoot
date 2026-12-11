export interface RateLimitOptions {
  /** Requests allowed per window and per key. */
  max: number;
  windowMs: number;
  now?: () => number;
}

export type RateLimitResult = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export interface RateLimiter {
  /** Counts one request; `retryAfterSeconds` is set when the request is over the limit. */
  hit(key: string): RateLimitResult;
  /** Reports whether the key is over the limit without counting a request. */
  peek(key: string): RateLimitResult;
  /** Number of keys currently tracked (expired keys are swept). */
  size(): number;
}

export const DEFAULT_RATE_LIMIT: RateLimitOptions = { max: 120, windowMs: 60_000 };

/** Fixed-window counter per key (the authenticated subject). It complements the proxy's limit. */
export function createRateLimiter(options: RateLimitOptions = DEFAULT_RATE_LIMIT): RateLimiter {
  const now = options.now ?? Date.now;
  const windows = new Map<string, { start: number; count: number }>();
  let lastSweep = now();

  // Drops keys whose window expired. Runs at most once per window, so the map stays bounded.
  function sweep(time: number): void {
    if (time - lastSweep < options.windowMs) return;
    lastSweep = time;
    for (const [key, entry] of windows) {
      if (time - entry.start >= options.windowMs) windows.delete(key);
    }
  }

  function over(entry: { start: number; count: number }, time: number): RateLimitResult {
    if (entry.count <= options.max) return { allowed: true };
    const retryAfterSeconds = Math.max(1, Math.ceil((entry.start + options.windowMs - time) / 1000));
    return { allowed: false, retryAfterSeconds };
  }

  return {
    hit(key) {
      const time = now();
      sweep(time);
      let entry = windows.get(key);
      if (!entry || time - entry.start >= options.windowMs) {
        entry = { start: time, count: 0 };
        windows.set(key, entry);
      }
      entry.count += 1;
      return over(entry, time);
    },
    peek(key) {
      const time = now();
      const entry = windows.get(key);
      if (!entry || time - entry.start >= options.windowMs) return { allowed: true };
      return over(entry, time);
    },
    size() {
      return windows.size;
    },
  };
}
