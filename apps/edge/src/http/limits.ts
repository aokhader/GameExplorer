// Rate limits for the REST routes.
//
// Two kinds, chosen in Phase 0 (Q5):
//   - `apiLimit`, every /api route: the Rate Limiting binding. Cheap, no
//     storage, but approximate: each Cloudflare location counts on its own and
//     a fast burst gets through. Fine for a soft per-address ceiling.
//   - `limit(family)`: the exact 15-minute windows Render enforced, in the
//     RateLimiter Durable Object, one object per family and address.
//
// Any limiter error answers 503. A limiter that fails never lets the request
// through (plan, decision 8).
import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../deps';
import { ServiceUnavailableError } from '../services/errors';
import { clientIp } from './clientIp';

const FIFTEEN_MINUTES = 15 * 60 * 1000;

/** The exact limits, from apps/api/src/middleware/rateLimiter.ts. */
export const LIMITERS = {
  // Sign-in. Tighter than strict because each request is a password guess.
  // 20/15min per client is generous for a human who forgot which username they
  // picked, and useless for brute force. Successful logins count too.
  auth: { limit: 20, windowMs: FIFTEEN_MINUTES, message: 'Too many sign-in attempts, please try again later' },
  // Username availability. Deliberately NOT auth: that bucket is shared with
  // sign-in, so typing in a sign-up form would lock the same person out of
  // signing in. This number IS the enumeration budget: it is how fast a stranger
  // may ask "does this name exist?".
  usernameCheck: { limit: 60, windowMs: FIFTEEN_MINUTES, message: 'Too many username checks, please try again later' },
  // Write-heavy and abuse-prone routes: friend requests, blocks, reports,
  // username claims, account deletion. One bucket shared by all of them.
  strict: { limit: 30, windowMs: FIFTEEN_MINUTES, message: 'Too many requests, please try again later' },
} as const;

export type LimiterFamily = keyof typeof LIMITERS;

/**
 * The binding's configuration (wrangler.jsonc `ratelimits`, every environment).
 * Render allowed 300 per 15 minutes; the binding's longest period is 60 s, so
 * this is 60 a minute: a third of the old burst, three times its sustained rate,
 * and far above what a client sends (the spectate list polls every 15 s).
 */
export const API_LIMIT = { limit: 60, periodSeconds: 60, message: 'Too many requests, please try again later' } as const;

/** The general per-address limit on every /api route. */
export const apiLimit: MiddlewareHandler<AppEnv> = async (c, next) => {
  const deps = c.get('deps');
  let allowed: boolean;
  try {
    allowed = await deps.apiLimit(clientIp(c.req.raw.headers));
  } catch (err) {
    throw new ServiceUnavailableError('API rate limiter failed', { cause: err });
  }
  if (!allowed) return c.json({ error: API_LIMIT.message }, 429);
  await next();
};

const limiterMiddleware = new Map<LimiterFamily, MiddlewareHandler<AppEnv>>();

/** One exact limiter. The same middleware instance per family, so tests can see which guards a route. */
export function limit(family: LimiterFamily): MiddlewareHandler<AppEnv> {
  const existing = limiterMiddleware.get(family);
  if (existing) return existing;
  const config = LIMITERS[family];
  const handler: MiddlewareHandler<AppEnv> = async (c, next) => {
    const deps = c.get('deps');
    let decision;
    try {
      decision = await deps.limiter.hit(family, clientIp(c.req.raw.headers));
    } catch (err) {
      throw new ServiceUnavailableError(`${family} rate limiter failed`, { cause: err });
    }
    // express-rate-limit's draft-7 headers, as Render sent them.
    const resetSeconds = Math.max(0, Math.ceil((decision.resetAt - deps.now()) / 1000));
    c.header('RateLimit-Policy', `${config.limit};w=${config.windowMs / 1000}`);
    c.header('RateLimit', `limit=${config.limit}, remaining=${decision.remaining}, reset=${resetSeconds}`);
    if (!decision.allowed) {
      c.header('Retry-After', String(resetSeconds));
      return c.json({ error: config.message }, 429);
    }
    await next();
  };
  limiterMiddleware.set(family, handler);
  return handler;
}
