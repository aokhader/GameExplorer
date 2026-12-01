// Username availability + claim. Like services.auth.test.ts, most of what is
// pinned here is what the service REFUSES to do: query the database for a name
// it can already reject, send an unescaped pattern, report "available" when it
// could not actually look, or let a chosen name be claimed twice.
//
// Ported from apps/api/src/services/__tests__/username.service.test.ts, with
// the same hand-rolled client (it records every call made on each query),
// handed to the service instead of mocked into a module.
//
// The username Bloom filter is a spy: its own suite covers what it answers.
// Here the question is what the service does with each answer.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminClient } from '../../src/services/supabase';
import { createUsernameService, isProfaneUsername } from '../../src/services/username';
import type { FilterAnswer } from '../../src/services/usernameFilter';
import { resetUsernameLookup } from '../../src/services/usernameLookup';

type Op = [string, ...unknown[]];
type Result = { data: unknown; error: { code?: string; message: string } | null };

const state = {
  adminAvailable: true,
  /** Every query built, as the list of calls made on it. An RPC is one `rpc` op. */
  queries: [] as Op[][],
  /** What a lookup finds, through the RPC or the `ilike` fallback alike. */
  lookup: { data: [], error: null } as Result,
  /** profile_ids_for_username has not been created yet. */
  rpcMissing: false,
  current: { data: null, error: null } as Result,
  write: { data: [{ id: 'user-1' }], error: null } as Result,
  throwOnQuery: false,
};

const filter = {
  check: vi.fn<(name: string) => FilterAnswer>(),
  note: vi.fn(),
  add: vi.fn(),
};

function rpc(fn: string, args: unknown) {
  state.queries.push([['rpc', fn, args]]);
  if (state.throwOnQuery) return Promise.reject(new Error('fetch failed'));
  if (state.rpcMissing) {
    return Promise.resolve({
      data: null,
      error: { code: 'PGRST202', message: `Could not find the function public.${fn}(p_name)` },
    });
  }
  return Promise.resolve(state.lookup);
}

function builder() {
  const ops: Op[] = [];
  state.queries.push(ops);
  const record =
    (name: string) =>
    (...args: unknown[]) => {
      ops.push([name, ...args]);
      return b;
    };
  const b: Record<string, unknown> = {
    select: record('select'),
    ilike: record('ilike'),
    limit: record('limit'),
    eq: record('eq'),
    neq: record('neq'),
    update: record('update'),
    insert: record('insert'),
    maybeSingle: record('maybeSingle'),
    then(resolve: (r: Result) => unknown, reject: (e: unknown) => unknown) {
      if (state.throwOnQuery) return Promise.reject(new Error('fetch failed')).then(resolve, reject);
      const names = ops.map(([name]) => name);
      const result =
        names.includes('update') || names.includes('insert')
          ? state.write
          : names.includes('maybeSingle')
            ? state.current
            : state.lookup;
      return Promise.resolve(result).then(resolve, reject);
    },
  };
  return b;
}

const usernameService = createUsernameService({
  client: () => (state.adminAvailable ? ({ from: () => builder(), rpc } as unknown as AdminClient) : null),
  filter,
  log: { error: vi.fn() },
});

const op = (query: Op[], name: string) => query.find(([n]) => n === name);

beforeEach(() => {
  state.adminAvailable = true;
  state.queries = [];
  state.lookup = { data: [], error: null };
  state.rpcMissing = false;
  state.current = { data: { username_status: 'derived' }, error: null };
  state.write = { data: [{ id: 'user-1' }], error: null };
  state.throwOnQuery = false;
  resetUsernameLookup();
  filter.check.mockReset();
  filter.check.mockReturnValue('not-ready');
  filter.note.mockReset();
  filter.add.mockReset();
});

describe('usernameService.checkAvailability', () => {
  it('reports a free name as available', async () => {
    expect(await usernameService.checkAvailability('fresh_name')).toEqual({
      ok: true,
      available: true,
      reason: 'ok',
    });
  });

  it('reports an existing name, in any case, as taken', async () => {
    state.lookup = { data: [{ id: 'someone' }], error: null };
    expect(await usernameService.checkAvailability('BOB')).toEqual({
      ok: true,
      available: false,
      reason: 'taken',
    });
  });

  it('refuses a reserved name without touching the database', async () => {
    expect(await usernameService.checkAvailability('Admin')).toEqual({
      ok: true,
      available: false,
      reason: 'reserved',
    });
    expect(state.queries).toEqual([]);
  });

  it('refuses a profane name as reserved, without touching the database', async () => {
    expect(await usernameService.checkAvailability('f_u_c_k')).toMatchObject({ reason: 'reserved' });
    expect(state.queries).toEqual([]);
  });

  it('refuses b*b as invalid before it can become a pattern', async () => {
    expect(await usernameService.checkAvailability('b*b')).toEqual({
      ok: true,
      available: false,
      reason: 'invalid-format',
    });
    expect(state.queries).toEqual([]);
  });

  it('collapses every local format reason to invalid-format on the wire', async () => {
    for (const name of ['ab', 'a'.repeat(21), 'bob smith', 'abc\n']) {
      expect(await usernameService.checkAvailability(name)).toMatchObject({ reason: 'invalid-format' });
    }
    expect(state.queries).toEqual([]);
  });

  it('looks the name up through the index-backed function, as typed', async () => {
    await usernameService.checkAvailability('B_b');
    expect(state.queries).toEqual([[['rpc', 'profile_ids_for_username', { p_name: 'B_b' }]]]);
  });

  it('falls back to an escaped, bounded ilike while the function is missing, and remembers', async () => {
    state.rpcMissing = true;

    const result = await usernameService.checkAvailability('b_b');

    expect(result).toMatchObject({ available: true });
    const [rpcCall, query] = state.queries;
    expect(op(rpcCall, 'rpc')).toBeDefined();
    // The legal _ is escaped, so b_b is looked up as exactly b\_b, not as a pattern.
    expect(op(query, 'ilike')).toEqual(['ilike', 'username', 'b\\_b']);
    expect(op(query, 'limit')).toEqual(['limit', 2]);

    state.queries = [];
    await usernameService.checkAvailability('b_b');
    expect(state.queries.some((q) => op(q, 'rpc'))).toBe(false);
  });

  it('reports a function error other than "missing" as unavailable, not as a fallback', async () => {
    state.lookup = { data: null, error: { code: '42501', message: 'permission denied for function' } };
    expect(await usernameService.checkAvailability('fresh_name')).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    expect(state.queries.some((q) => op(q, 'ilike'))).toBe(false);
  });

  it('reports unavailable — never available — when the lookup errors', async () => {
    state.lookup = { data: null, error: { message: 'boom' } };
    expect(await usernameService.checkAvailability('fresh_name')).toEqual({
      ok: false,
      reason: 'unavailable',
    });
  });

  it('reports unavailable when the client throws', async () => {
    state.throwOnQuery = true;
    expect(await usernameService.checkAvailability('fresh_name')).toEqual({
      ok: false,
      reason: 'unavailable',
    });
  });

  it('reports unavailable when the secret key is not configured', async () => {
    state.adminAvailable = false;
    expect(await usernameService.checkAvailability('fresh_name')).toEqual({
      ok: false,
      reason: 'unavailable',
    });
  });
});

describe('usernameService.checkAvailability with the Bloom filter', () => {
  it('answers a name the filter has never seen as free, without the database', async () => {
    filter.check.mockReturnValue('definitely-free');

    expect(await usernameService.checkAvailability('fresh_name')).toEqual({
      ok: true,
      available: true,
      reason: 'ok',
    });
    expect(state.queries).toEqual([]);
    expect(filter.note).toHaveBeenCalledWith('skipped');
  });

  it('looks up a "maybe" and records whether it was really taken', async () => {
    filter.check.mockReturnValue('maybe-taken');
    state.lookup = { data: [{ id: 'someone' }], error: null };
    expect(await usernameService.checkAvailability('Bob')).toMatchObject({ reason: 'taken' });
    expect(filter.note).toHaveBeenLastCalledWith('taken', expect.any(Number));

    state.lookup = { data: [], error: null };
    expect(await usernameService.checkAvailability('Bobby')).toMatchObject({ available: true });
    expect(filter.note).toHaveBeenLastCalledWith('false-positive', expect.any(Number));
  });

  it('looks up while the filter is not ready', async () => {
    filter.check.mockReturnValue('not-ready');
    await usernameService.checkAvailability('fresh_name');
    expect(state.queries).toHaveLength(1);
    expect(filter.note).toHaveBeenCalledWith('not-ready', expect.any(Number));
  });

  it('never asks the filter for a fresh check', async () => {
    filter.check.mockReturnValue('definitely-free');
    state.lookup = { data: [{ id: 'someone' }], error: null };

    expect(await usernameService.checkAvailability('just_taken', { fresh: true })).toMatchObject({
      reason: 'taken',
    });
    expect(filter.check).not.toHaveBeenCalled();
    expect(filter.note).toHaveBeenCalledWith('fresh', expect.any(Number));
  });

  it('refuses before the filter can call a reserved or profane name free', async () => {
    filter.check.mockReturnValue('definitely-free');
    expect(await usernameService.checkAvailability('Admin')).toMatchObject({ reason: 'reserved' });
    expect(await usernameService.checkAvailability('sh1t')).toMatchObject({ reason: 'reserved' });
    expect(await usernameService.checkAvailability('b*b')).toMatchObject({ reason: 'invalid-format' });
    expect(filter.check).not.toHaveBeenCalled();
  });

  it('still reports unavailable, never available, when a "maybe" cannot be looked up', async () => {
    filter.check.mockReturnValue('maybe-taken');
    state.lookup = { data: null, error: { message: 'boom' } };
    expect(await usernameService.checkAvailability('Bob')).toEqual({ ok: false, reason: 'unavailable' });
  });
});

describe('usernameService.claim', () => {
  it('replaces a derived name and marks it chosen, only where it is not already chosen', async () => {
    expect(await usernameService.claim('user-1', 'New_Name')).toEqual({ ok: true, claimed: true });

    const write = state.queries.find((q) => op(q, 'update'));
    expect(write).toBeDefined();
    expect(op(write!, 'update')).toEqual(['update', { username: 'New_Name', username_status: 'chosen' }]);
    expect(op(write!, 'eq')).toEqual(['eq', 'id', 'user-1']);
    // The filter that makes claim-once atomic.
    expect(op(write!, 'neq')).toEqual(['neq', 'username_status', 'chosen']);
  });

  it('tells the Bloom filter about a claimed name, and only a claimed one', async () => {
    await usernameService.claim('user-1', 'New_Name');
    expect(filter.add).toHaveBeenCalledWith('New_Name');

    filter.add.mockReset();
    state.write = {
      data: null,
      error: { code: '23505', message: 'duplicate key value violates unique constraint "profiles_username_lower_key"' },
    };
    await usernameService.claim('user-1', 'Lost_Race');
    state.current = { data: { username_status: 'chosen' }, error: null };
    await usernameService.claim('user-1', 'Second_Try');
    expect(filter.add).not.toHaveBeenCalled();
  });

  it('refuses a user whose name is already chosen, without writing', async () => {
    state.current = { data: { username_status: 'chosen' }, error: null };

    expect(await usernameService.claim('user-1', 'New_Name')).toEqual({
      ok: true,
      claimed: false,
      reason: 'already-chosen',
    });
    expect(state.queries.some((q) => op(q, 'update') || op(q, 'insert'))).toBe(false);
  });

  it('reports already-chosen when a concurrent claim won the row', async () => {
    state.write = { data: [], error: null };
    expect(await usernameService.claim('user-1', 'New_Name')).toMatchObject({
      claimed: false,
      reason: 'already-chosen',
    });
  });

  it('creates the profile for a user the trigger left without one', async () => {
    state.current = { data: null, error: null };

    expect(await usernameService.claim('user-1', 'New_Name')).toEqual({ ok: true, claimed: true });
    const write = state.queries.find((q) => op(q, 'insert'));
    expect(op(write!, 'insert')).toEqual(['insert', { id: 'user-1', username: 'New_Name', username_status: 'chosen' }]);
  });

  it('maps the database refusing the name to the same reasons the check uses', async () => {
    state.write = {
      data: null,
      error: { code: '23505', message: 'duplicate key value violates unique constraint "profiles_username_lower_key"' },
    };
    expect(await usernameService.claim('user-1', 'New_Name')).toMatchObject({ reason: 'taken' });

    state.write = {
      data: null,
      error: { code: '23514', message: 'new row for relation "profiles" violates check constraint "profiles_username_reserved"' },
    };
    expect(await usernameService.claim('user-1', 'New_Name')).toMatchObject({ reason: 'reserved' });

    state.write = {
      data: null,
      error: { code: '23514', message: 'new row for relation "profiles" violates check constraint "profiles_username_format"' },
    };
    expect(await usernameService.claim('user-1', 'New_Name')).toMatchObject({ reason: 'invalid-format' });
  });

  it('treats a primary-key clash on the recovery insert as already chosen, not taken', async () => {
    state.current = { data: null, error: null };
    state.write = {
      data: null,
      error: { code: '23505', message: 'duplicate key value violates unique constraint "profiles_pkey"' },
    };
    expect(await usernameService.claim('user-1', 'New_Name')).toMatchObject({ reason: 'already-chosen' });
  });

  it('refuses reserved, profane and malformed names without touching the database', async () => {
    expect(await usernameService.claim('user-1', 'moderator')).toMatchObject({ reason: 'reserved' });
    expect(await usernameService.claim('user-1', 'sh1t')).toMatchObject({ reason: 'reserved' });
    expect(await usernameService.claim('user-1', 'a b')).toMatchObject({ reason: 'invalid-format' });
    expect(state.queries).toEqual([]);
  });

  it('reports unavailable for an unexpected database error or a missing key', async () => {
    state.write = { data: null, error: { code: '42703', message: 'column "username_status" does not exist' } };
    expect(await usernameService.claim('user-1', 'New_Name')).toEqual({ ok: false, reason: 'unavailable' });

    state.current = { data: null, error: { message: 'boom' } };
    expect(await usernameService.claim('user-1', 'New_Name')).toEqual({ ok: false, reason: 'unavailable' });

    state.adminAvailable = false;
    expect(await usernameService.claim('user-1', 'New_Name')).toEqual({ ok: false, reason: 'unavailable' });
  });
});

describe('isProfaneUsername', () => {
  it('catches plain, leet and underscore-split spellings', async () => {
    expect(await isProfaneUsername('fuckface')).toBe(true);
    expect(await isProfaneUsername('b1tch')).toBe(true);
    expect(await isProfaneUsername('s_h_i_t')).toBe(true);
  });

  it('passes ordinary names that merely contain the letters', async () => {
    for (const name of ['Scunthorpe', 'assassin', 'cocktail', 'Cumberbatch', 'classicplayer', 'therapist']) {
      expect(await isProfaneUsername(name)).toBe(false);
    }
  });
});
