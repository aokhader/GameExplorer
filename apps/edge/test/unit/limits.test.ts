// Rate limits: the exact windows (core/rateWindow.ts, which the RateLimiter
// object runs), how the routes answer, and the plan's rule that a limiter
// which fails answers 503 and never lets the request through.
import { describe, expect, it } from 'vitest';
import { takeHit, type RateWindow } from '../../src/core/rateWindow';
import { API_LIMIT, LIMITERS } from '../../src/http/limits';
import { createHarness } from '../helpers/app';

const MIN = 60_000;

describe('takeHit, one fixed window', () => {
  it('passes `limit` hits, refuses the next, and opens a new window at the reset', () => {
    let w: RateWindow | null = null;
    const t0 = 1_000_000;
    for (let i = 1; i <= 20; i++) {
      const r = takeHit(w, 20, 15 * MIN, t0 + i);
      expect(r.decision).toMatchObject({ allowed: true, remaining: 20 - i });
      w = r.window;
    }
    const refused = takeHit(w, 20, 15 * MIN, t0 + 21);
    expect(refused.decision).toMatchObject({ allowed: false, remaining: 0, resetAt: t0 + 1 + 15 * MIN });

    const reopened = takeHit(refused.window, 20, 15 * MIN, t0 + 1 + 15 * MIN);
    expect(reopened).toMatchObject({ opened: true, changed: true, decision: { allowed: true, remaining: 19 } });
  });

  it('opens its window at the first hit, as express-rate-limit did', () => {
    const r = takeHit(null, 30, 15 * MIN, 5_000);
    expect(r).toMatchObject({ opened: true, changed: true, window: { count: 1, resetAt: 5_000 + 15 * MIN } });
  });

  it('writes nothing for a refused hit: a flood spends no row quota once refused', () => {
    const full: RateWindow = { count: 20, resetAt: 10 * MIN };
    const r = takeHit(full, 20, 15 * MIN, MIN);
    expect(r).toMatchObject({ changed: false, opened: false, decision: { allowed: false } });
    expect(r.window).toBe(full);
  });

  it('refuses a nonsense configuration rather than limit nothing', () => {
    expect(() => takeHit(null, 0, MIN, 0)).toThrow(RangeError);
    expect(() => takeHit(null, 1.5, MIN, 0)).toThrow(RangeError);
    expect(() => takeHit(null, 5, 0, 0)).toThrow(RangeError);
  });
});

describe('the limits Render enforced', () => {
  it('keeps the exact 15-minute numbers', () => {
    expect(LIMITERS.auth).toMatchObject({ limit: 20, windowMs: 15 * MIN });
    expect(LIMITERS.usernameCheck).toMatchObject({ limit: 60, windowMs: 15 * MIN });
    expect(LIMITERS.strict).toMatchObject({ limit: 30, windowMs: 15 * MIN });
  });

  it('refuses the 21st sign-in from one address with 429 and the draft-7 headers', async () => {
    const h = await createHarness();
    const from = { headers: { 'cf-connecting-ip': '198.51.100.20' } };
    for (let i = 0; i < 20; i++) {
      const r = await h.call('POST', '/api/auth/login', { ...from, body: { identifier: 'x@example.com', password: 'pw' } });
      expect(r.status).toBe(401);
    }
    const r = await h.call('POST', '/api/auth/login', { ...from, body: { identifier: 'x@example.com', password: 'pw' } });
    expect(r.status).toBe(429);
    expect(r.body).toEqual({ error: LIMITERS.auth.message });
    expect(r.headers.get('ratelimit-policy')).toBe('20;w=900');
    expect(r.headers.get('ratelimit')).toMatch(/^limit=20, remaining=0, reset=\d+$/);
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
    // The 21st never reached Supabase.
    expect(h.supabase.signIns).toHaveLength(20);

    // Another address has its own window.
    const other = await h.call('POST', '/api/auth/login', {
      headers: { 'cf-connecting-ip': '198.51.100.21' },
      body: { identifier: 'x@example.com', password: 'pw' },
    });
    expect(other.status).toBe(401);
  });

  it('shares one strict window across every strict route', async () => {
    const h = await createHarness();
    const token = await h.signer.sign('b0000000-0000-4000-8000-000000000001');
    const headers = { 'cf-connecting-ip': '198.51.100.30' };
    for (let i = 0; i < 30; i++) {
      await h.call('POST', '/api/users/reports', {
        token,
        headers,
        body: { targetUserId: 'b0000000-0000-4000-8000-000000000002', reason: 'spam' },
      });
    }
    const r = await h.call('POST', '/api/users/blocks', {
      token,
      headers,
      body: { targetUserId: 'b0000000-0000-4000-8000-000000000002' },
    });
    expect(r.status).toBe(429);
  });

  it('the general API limit refuses with 429 when the binding says no', async () => {
    const h = await createHarness(() => ({ apiLimit: async () => false }));
    const r = await h.call('GET', '/api/health');
    expect(r).toMatchObject({ status: 429, body: { error: API_LIMIT.message } });
    // /health is outside /api and has no limit, as on Render.
    expect((await h.call('GET', '/health')).status).toBe(200);
  });
});

describe('a limiter that fails answers 503, never lets the request through', () => {
  it('a throwing exact limiter (the RateLimiter object) → 503, and the handler never runs', async () => {
    const h = await createHarness(() => ({
      limiter: {
        hit: async () => {
          throw new Error('Durable Object reset because its code was updated');
        },
      },
    }));
    const r = await h.call('POST', '/api/auth/login', { body: { identifier: 'x@example.com', password: 'pw' } });
    expect(r).toMatchObject({ status: 503, body: { error: 'Service temporarily unavailable' } });
    expect(h.supabase.signIns).toEqual([]);
  });

  it('a throwing binding (the general API limit) → 503, on every /api route', async () => {
    const h = await createHarness(() => ({
      apiLimit: async () => {
        throw new Error('rate limit binding unavailable');
      },
    }));
    for (const path of ['/api/health', '/api/games/live', '/api/auth/username-available?username=abc']) {
      const r = await h.call('GET', path);
      expect(r, path).toMatchObject({ status: 503, body: { error: 'Service temporarily unavailable' } });
    }
    expect(h.limiterHits).toEqual([]);
  });

  it('a throwing limiter on an authenticated route → 503 before anything is written', async () => {
    const h = await createHarness(() => ({
      limiter: {
        hit: async () => {
          throw new Error('overloaded');
        },
      },
    }));
    const r = await h.call('POST', '/api/users/blocks', {
      token: await h.signer.sign('b0000000-0000-4000-8000-000000000003'),
      body: { targetUserId: 'b0000000-0000-4000-8000-000000000004' },
    });
    expect(r.status).toBe(503);
    expect(h.supabase.tables.user_blocks).toEqual([]);
  });
});

describe('the body limit', () => {
  it('answers 413 for a body over 32 KB', async () => {
    const h = await createHarness();
    const r = await h.call('POST', '/api/auth/login', {
      rawBody: JSON.stringify({ identifier: 'x'.repeat(40 * 1024), password: 'pw' }),
    });
    expect(r).toMatchObject({ status: 413, body: { error: 'Request too large' } });
  });
});
