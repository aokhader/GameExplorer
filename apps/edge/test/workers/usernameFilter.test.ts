// The UsernameFilter object, for real, against a fake Supabase over fetch:
// it builds, answers "definitely free" without the database, keeps its filter
// across an eviction, learns claims, and runs the nightly keep-alive and
// rebuild from the cron.
import { env } from 'cloudflare:workers';
import { createExecutionContext, createScheduledController, evictDurableObject, runInDurableObject, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UsernameFilter } from '../../src/do/UsernameFilter';
import worker from '../../src/index';
import { runNightly } from '../../src/scheduled';
import { fakeSupabase, freshId, iso, request, type SupabaseHttpFake } from './helpers';

// Each test gets its own object, so its filter starts empty.
const stub = (name: string) => env.USERNAME_FILTER.get(env.USERNAME_FILTER.idFromName(name));
const global = () => stub('global');

const profiles = () => [
  { id: freshId(), username: 'Bob', created_at: iso(Date.now() - 60_000) },
  { id: freshId(), username: 'alice', created_at: iso(Date.now() - 60_000) },
];

let supabase: SupabaseHttpFake | null = null;
afterEach(() => {
  supabase?.restore();
  supabase = null;
});

describe('UsernameFilter object', () => {
  it('builds, then answers a free name without the database and a taken one with it', async () => {
    supabase = fakeSupabase(profiles());
    const filter = stub('build');
    await filter.upkeep();
    expect(supabase.pageReads()).toBe(1);

    const before = supabase.requests.length;
    expect(await filter.check('nobody_here', false)).toEqual({ ok: true, available: true, reason: 'ok' });
    expect(supabase.requests.length).toBe(before);

    expect(await filter.check('BOB', false)).toEqual({ ok: true, available: false, reason: 'taken' });
    expect(supabase.requests.at(-1)).toMatch(/^POST \/rest\/v1\/rpc\/profile_ids_for_username/);
  });

  it('refuses reserved and profane names before the filter or the database', async () => {
    supabase = fakeSupabase(profiles());
    const filter = stub('refusals');
    await filter.upkeep();
    const before = supabase.requests.length;
    expect(await filter.check('Admin', false)).toMatchObject({ reason: 'reserved' });
    expect(await filter.check('f_u_c_k', false)).toMatchObject({ reason: 'reserved' });
    expect(await filter.check('b*b', false)).toMatchObject({ reason: 'invalid-format' });
    expect(supabase.requests.length).toBe(before);
  });

  it('a refused name sets off no upkeep; the first name that passes the rules does', async () => {
    supabase = fakeSupabase(profiles());
    const filter = stub('refused-no-upkeep');
    // No filter yet, so upkeep is due: only a name worth looking up may start it.
    expect(await filter.check('Admin', false)).toMatchObject({ reason: 'reserved' });
    expect(await filter.check('b*b', false)).toMatchObject({ reason: 'invalid-format' });
    expect(supabase.requests).toEqual([]);

    await filter.check('nobody_here', false);
    await vi.waitFor(() => expect(supabase!.pageReads()).toBe(1));
  });

  it('keeps its filter across an eviction: one snapshot row, no rebuild', async () => {
    supabase = fakeSupabase(profiles());
    const filter = stub('eviction');
    await filter.upkeep();
    const keys = await runInDurableObject(filter, async (_i: UsernameFilter, state) => [...(await state.storage.list()).keys()]);
    expect(keys).toEqual(['filter']);

    await evictDurableObject(filter);
    // Freshly restored and still inside the stale window: answers at once, no page reads.
    expect(await filter.check('nobody_here', false)).toMatchObject({ available: true });
    expect(supabase.pageReads()).toBe(1);
    expect(await filter.check('bob', false)).toMatchObject({ reason: 'taken' });
  });

  it('a fresh check skips the filter', async () => {
    supabase = fakeSupabase(profiles());
    const filter = stub('fresh');
    await filter.upkeep();
    // A name taken since the build: the filter would call it free.
    supabase.profiles.push({ id: freshId(), username: 'just_taken', created_at: iso(Date.now()) });
    expect(await filter.check('just_taken', false)).toMatchObject({ available: true });
    expect(await filter.check('just_taken', true)).toMatchObject({ available: false, reason: 'taken' });
  });

  it('nightly keeps Supabase awake and rebuilds', async () => {
    supabase = fakeSupabase(profiles());
    const filter = stub('nightly');
    expect(await filter.nightly()).toEqual({ keepAlive: 'ok', profiles: 2, rebuild: 'ok', filterSize: 2 });
    expect(supabase.requests[0]).toMatch(/^HEAD \/rest\/v1\/profiles\?select=id/);
    expect(supabase.pageReads()).toBe(1);
  });

  it('a nightly rebuild that fails says so, rather than reporting a stale filter as done', async () => {
    supabase = fakeSupabase(profiles());
    supabase.failWhen = (method) => method === 'GET';
    expect(await stub('nightly-rebuild-fails').nightly()).toMatchObject({ keepAlive: 'ok', rebuild: 'failed' });
  });

  /** `nightly` with this object's env changed: the object reads `this.env` on every call. */
  const nightlyWith = (name: string, changes: Record<string, string | undefined>) =>
    runInDurableObject(stub(name), async (instance: UsernameFilter) => {
      const internals = instance as unknown as { env: Record<string, unknown> };
      internals.env = { ...internals.env, ...changes };
      return instance.nightly();
    });

  it('a SUPABASE_URL that is set but refused fails both halves, rather than skipping them', async () => {
    supabase = fakeSupabase(profiles());
    expect(await nightlyWith('nightly-refused-url', { SUPABASE_URL: 'https://supabase.example.test/rest/v1/' }))
      .toEqual({ keepAlive: 'failed', profiles: null, rebuild: 'failed', filterSize: null });
    expect(supabase.requests).toEqual([]);
  });

  it('with Supabase unconfigured both halves are skipped, and no rebuild is reported as done', async () => {
    supabase = fakeSupabase(profiles());
    expect(await nightlyWith('nightly-unconfigured', { SUPABASE_URL: undefined }))
      .toEqual({ keepAlive: 'skipped', profiles: null, rebuild: 'skipped', filterSize: null });
    expect(supabase.requests).toEqual([]);
  });

  it('a claim the database committed answers claimed, even when its snapshot save fails', async () => {
    supabase = fakeSupabase(profiles());
    const filter = stub('claim-save-fails');
    await filter.upkeep();
    const outcome = await runInDurableObject(filter, async (instance: UsernameFilter, state) => {
      // The claim itself, as the database would commit it: the name joins the filter.
      const internals = instance as unknown as {
        usernames: { claim: (userId: string, name: string) => Promise<unknown> };
        filter: { add: (name: string) => void };
      };
      internals.usernames.claim = async (_userId, name) => {
        internals.filter.add(name);
        return { ok: true, claimed: true };
      };
      const put = vi.spyOn(state.storage, 'put').mockRejectedValue(new Error('storage write failed'));
      try {
        return { result: await instance.claim(freshId(), 'new_name'), puts: put.mock.calls.length };
      } finally {
        put.mockRestore();
      }
    });
    expect(outcome).toEqual({ result: { ok: true, claimed: true }, puts: 1 });
  });
});

describe('the cron fails loudly', () => {
  it('when the keep-alive fails, even though the rebuild ran', async () => {
    supabase = fakeSupabase(profiles());
    // Only the first request, the keep-alive's head count.
    let first = true;
    supabase.failWhen = () => {
      const fail = first;
      first = false;
      return fail;
    };
    await expect(runNightly(env)).rejects.toThrow('Nightly upkeep: Supabase keep-alive failed');
    expect(supabase.pageReads()).toBe(1);
  });

  it('when the rebuild fails', async () => {
    supabase = fakeSupabase(profiles());
    supabase.failWhen = (method) => method === 'GET';
    await expect(runNightly(env)).rejects.toThrow('Nightly upkeep: username filter rebuild failed');
  });
});

describe('through the Worker', () => {
  it('GET /api/auth/username-available reaches the global object', async () => {
    supabase = fakeSupabase(profiles());
    await global().upkeep();
    const headers = { 'cf-connecting-ip': '203.0.113.90' };
    const free = await request('/api/auth/username-available?username=nobody_here', { headers });
    expect(free.status).toBe(200);
    expect(free.headers.get('cache-control')).toBe('no-store');
    expect(await free.json()).toEqual({ available: true, reason: 'ok' });
    const taken = await request('/api/auth/username-available?username=alice', { headers });
    expect(await taken.json()).toEqual({ available: false, reason: 'taken' });
  });

  it('a check the database cannot answer is the route’s own 503, never "available"', async () => {
    supabase = fakeSupabase();
    const original = supabase;
    // Every Supabase call fails from here on.
    const { vi } = await import('vitest');
    const spy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'));
    try {
      const res = await request(`/api/auth/username-available?username=u${freshId().slice(-8)}&fresh=1`, {
        headers: { 'cf-connecting-ip': '203.0.113.91' },
      });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: 'Username check is temporarily unavailable' });
    } finally {
      spy.mockRestore();
      original.restore();
    }
  });

  it('the cron runs the nightly upkeep in the object', async () => {
    supabase = fakeSupabase(profiles());
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron: '17 4 * * *' }), env, ctx);
    await waitOnExecutionContext(ctx);
    expect(supabase.requests.some((r) => r.startsWith('HEAD /rest/v1/profiles'))).toBe(true);
    expect(supabase.pageReads()).toBe(1);
  });
});
