// One object per limiter family and client address:
// `RATE_LIMITER.idFromName('<family>:<address>')`, for example `auth:203.0.113.7`.
//
// Exact 15-minute windows for the limits that must hold exactly: sign-in (20),
// username checks (60) and the strict write routes (30). The Rate Limiting
// binding cannot do this: it counts per Cloudflare location, so a fast burst
// gets through it (Phase 0, Q5). An object is one place, so its count is exact.
//
// Cost per window: one row written per counted hit, one for the alarm, and one
// for the cleanup when the window closes. A refused hit writes nothing
// (core/rateWindow.ts), so a flood spends no row quota once refused.
//
// The arithmetic is core/rateWindow.ts; this class is storage and the alarm.
// No timers (see PlayerSession for the rules every object here follows).
import { DurableObject } from 'cloudflare:workers';
import { takeHit, type LimitDecision, type RateWindow } from '../core/rateWindow';
import type { Env } from '../env';

const WINDOW = 'window';

export class RateLimiter extends DurableObject<Env> {
  /** Undefined until read from storage; null when no window is open. */
  private window: RateWindow | null | undefined;

  private async current(): Promise<RateWindow | null> {
    if (this.window === undefined) this.window = (await this.ctx.storage.get<RateWindow>(WINDOW)) ?? null;
    return this.window;
  }

  /** Counts one request against this key and says whether it may proceed. */
  async hit(limit: number, windowMs: number): Promise<LimitDecision> {
    const result = takeHit(await this.current(), limit, windowMs, Date.now());
    this.window = result.window;
    if (result.changed) await this.ctx.storage.put(WINDOW, result.window);
    // Each window removes itself when it closes, so idle addresses leave nothing behind.
    if (result.opened) await this.ctx.storage.setAlarm(result.window.resetAt);
    return result.decision;
  }

  async alarm(): Promise<void> {
    const window = await this.current();
    if (!window) return;
    if (Date.now() >= window.resetAt) {
      this.window = null;
      await this.ctx.storage.deleteAll();
    } else {
      await this.ctx.storage.setAlarm(window.resetAt);
    }
  }
}
