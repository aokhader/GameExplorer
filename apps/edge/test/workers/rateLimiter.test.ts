// The RateLimiter object, for real: exact windows in SQLite storage, refused
// hits that write nothing, and the alarm that clears a closed window. Plus the
// plan's rule, through the real Worker: a limiter that fails is a 503.
import { env } from 'cloudflare:workers';
import { createExecutionContext, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RateLimiter } from '../../src/do/RateLimiter';
import worker from '../../src/index';
import { fakeSupabase, request, type SupabaseHttpFake } from './helpers';

const FIFTEEN_MINUTES = 15 * 60 * 1000;
const stub = (name: string) => env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(name));

let supabase: SupabaseHttpFake | null = null;
afterEach(() => {
  supabase?.restore();
  supabase = null;
});

describe('RateLimiter object', () => {
  it('passes `limit` hits in a window and refuses the rest', async () => {
    const limiter = stub('test:198.51.100.1');
    for (let i = 1; i <= 3; i++) {
      expect(await limiter.hit(3, FIFTEEN_MINUTES)).toMatchObject({ allowed: true, remaining: 3 - i });
    }
    expect(await limiter.hit(3, FIFTEEN_MINUTES)).toMatchObject({ allowed: false, remaining: 0 });
  });

  it('keeps an exact count across an eviction (storage, not memory)', async () => {
    const { evictDurableObject } = await import('cloudflare:test');
    const limiter = stub('test:198.51.100.2');
    await limiter.hit(2, FIFTEEN_MINUTES);
    await evictDurableObject(limiter);
    // The restored count is 1: the second hit is the last one allowed.
    expect(await limiter.hit(2, FIFTEEN_MINUTES)).toMatchObject({ allowed: true, remaining: 0 });
    expect(await limiter.hit(2, FIFTEEN_MINUTES)).toMatchObject({ allowed: false });
  });

  it('a refused hit makes no storage write at all, not even of an equal value', async () => {
    const limiter = stub('test:198.51.100.4');
    await limiter.hit(1, FIFTEEN_MINUTES);
    const writes = await runInDurableObject(limiter, async (instance: RateLimiter, state) => {
      const put = vi.spyOn(state.storage, 'put');
      const setAlarm = vi.spyOn(state.storage, 'setAlarm');
      try {
        expect(await instance.hit(1, FIFTEEN_MINUTES)).toMatchObject({ allowed: false });
        return { put: put.mock.calls.length, setAlarm: setAlarm.mock.calls.length };
      } finally {
        put.mockRestore();
        setAlarm.mockRestore();
      }
    });
    expect(writes).toEqual({ put: 0, setAlarm: 0 });
  });

  it('stores the window once, writes nothing for a refused hit, and clears itself when the window closes', async () => {
    const limiter = stub('test:198.51.100.3');
    await limiter.hit(1, FIFTEEN_MINUTES);
    const before = await runInDurableObject(limiter, (_i: RateLimiter, state) => state.storage.get('window'));
    await limiter.hit(1, FIFTEEN_MINUTES); // refused
    const after = await runInDurableObject(limiter, (_i: RateLimiter, state) => state.storage.get('window'));
    expect(after).toEqual(before);

    // An alarm before the reset re-arms; one at or after it clears storage.
    expect(await runDurableObjectAlarm(limiter)).toBe(true);
    expect(await runInDurableObject(limiter, (_i: RateLimiter, state) => state.storage.get('window'))).toEqual(before);
    await runInDurableObject(limiter, async (instance: RateLimiter, state) => {
      await state.storage.put('window', { count: 1, resetAt: Date.now() - 1 });
      // The object keeps its window in memory too; drop that copy as an eviction would.
      (instance as unknown as { window: unknown }).window = undefined;
    });
    expect(await runDurableObjectAlarm(limiter)).toBe(true);
    expect(await runInDurableObject(limiter, async (_i: RateLimiter, state) => [...(await state.storage.list()).keys()])).toEqual([]);

    // A new window opens on the next hit.
    expect(await limiter.hit(1, FIFTEEN_MINUTES)).toMatchObject({ allowed: true });
  });
});

describe('the exact limits through the Worker', () => {
  it('refuses the 21st sign-in from one address, and the 21st never reaches Supabase', async () => {
    supabase = fakeSupabase();
    const headers = { 'cf-connecting-ip': '203.0.113.77' };
    const login = () =>
      request('/api/auth/login', { method: 'POST', headers, body: { identifier: 'x@example.com', password: 'pw' } });
    for (let i = 0; i < 20; i++) expect((await login()).status).toBe(401);
    const res = await login();
    expect(res.status).toBe(429);
    expect(res.headers.get('ratelimit-policy')).toBe('20;w=900');
    expect(supabase.requests.filter((r) => r.startsWith('POST /auth/v1/token'))).toHaveLength(20);
  });
});

describe('a limiter that fails answers 503, never lets the request through', () => {
  const ctx = () => createExecutionContext();

  it('a throwing Rate Limiting binding', async () => {
    const broken = {
      ...env,
      API_LIMITER: {
        limit: async () => {
          throw new Error('binding unavailable');
        },
      },
    };
    const res = await worker.fetch(new Request('https://edge.test/api/health'), broken, ctx());
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Service temporarily unavailable' });
  });

  it('a throwing RateLimiter object', async () => {
    supabase = fakeSupabase();
    const failing = {
      get: () => ({
        hit: async () => {
          throw new Error('Durable Object storage operation exceeded timeout');
        },
      }),
      idFromName: (name: string) => env.RATE_LIMITER.idFromName(name),
    };
    const broken = { ...env, RATE_LIMITER: failing as unknown as typeof env.RATE_LIMITER };
    const res = await worker.fetch(
      new Request('https://edge.test/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifier: 'x@example.com', password: 'pw' }),
      }),
      broken,
      ctx(),
    );
    expect(res.status).toBe(503);
    expect(supabase.requests).toEqual([]);
  });
});
