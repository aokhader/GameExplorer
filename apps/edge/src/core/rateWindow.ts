// One exact fixed window per key: the arithmetic behind the RateLimiter
// Durable Object, kept pure so it is tested without a runtime.
//
// It reproduces express-rate-limit's memory store, which Render used: the
// window opens at the key's first hit and lasts `windowMs`; hits up to `limit`
// pass and every later one in the window is refused.
//
// One deliberate difference: a refused hit is not counted. The outcome is the
// same (the key is refused until the window resets, either way), and a hit that
// changes nothing needs no storage write. Rows written are the Free plan's
// binding quota, and a flood of refused requests must not spend them.

export interface RateWindow {
  count: number;
  /** When the window closes, ms since the epoch. */
  resetAt: number;
}

export interface LimitDecision {
  allowed: boolean;
  limit: number;
  /** Hits left in this window. */
  remaining: number;
  resetAt: number;
}

export interface HitResult {
  window: RateWindow;
  decision: LimitDecision;
  /** The window changed and must be saved. */
  changed: boolean;
  /** A new window opened, so its close needs scheduling. */
  opened: boolean;
}

export function takeHit(current: RateWindow | null, limit: number, windowMs: number, now: number): HitResult {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError(`limit must be a positive integer, got ${limit}`);
  if (!(windowMs > 0)) throw new RangeError(`windowMs must be positive, got ${windowMs}`);

  let window: RateWindow;
  let changed = false;
  let opened = false;
  if (!current || now >= current.resetAt) {
    window = { count: 1, resetAt: now + windowMs };
    changed = opened = true;
  } else if (current.count >= limit) {
    // Already at the limit: refuse without counting (see the header).
    window = current;
  } else {
    window = { count: current.count + 1, resetAt: current.resetAt };
    changed = true;
  }

  const allowed = changed;
  return {
    window,
    decision: { allowed, limit, remaining: Math.max(0, limit - window.count), resetAt: window.resetAt },
    changed,
    opened,
  };
}
