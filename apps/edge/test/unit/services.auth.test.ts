// Username sign-in. The behaviour under test is mostly about what the endpoint
// REFUSES to do: resolve an ambiguous username, treat a LIKE wildcard as a
// name, or distinguish "no such user" from "wrong password" in its result.
// Ported from apps/api/src/services/__tests__/auth.service.test.ts: the same
// hand-rolled clients, handed to the service instead of mocked into a module.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createAuthService } from '../../src/services/auth';
import type { AdminClient, AnonClient } from '../../src/services/supabase';
import { resetUsernameLookup } from '../../src/services/usernameLookup';

const state = {
  /** Rows the profiles lookup returns. */
  profiles: [] as { id: string }[],
  profilesError: null as { message: string } | null,
  /** email keyed by user id, for auth.admin.getUserById. */
  emails: {} as Record<string, string>,
  /** Passwords that are correct, keyed by email. */
  passwords: {} as Record<string, string>,
  /** The pattern the last `ilike` fallback lookup was given. */
  lastIlikePattern: null as string | null,
  /** The name the last profile_ids_for_username call was given. */
  lastRpcName: null as string | null,
  /** profile_ids_for_username has not been created yet. */
  rpcMissing: false,
  /** Whether a password grant was attempted at all. */
  signInCalls: [] as { email: string; password: string }[],
  anonAvailable: true,
  /** When set, every password grant fails with this, whatever the password. */
  grantError: null as { status?: number; message: string } | null,
};

const admin = {
  rpc: (_fn: string, args: { p_name: string }) => {
    state.lastRpcName = args.p_name;
    return Promise.resolve(
      state.rpcMissing
        ? { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } }
        : { data: state.profiles, error: state.profilesError },
    );
  },
  from: () => ({
    select: () => ({
      ilike: (_col: string, pattern: string) => {
        state.lastIlikePattern = pattern;
        return { limit: () => Promise.resolve({ data: state.profiles, error: state.profilesError }) };
      },
    }),
  }),
  auth: {
    admin: {
      getUserById: (id: string) => {
        const email = state.emails[id];
        return Promise.resolve(
          email
            ? { data: { user: { email } }, error: null }
            : { data: { user: null }, error: { message: 'not found' } },
        );
      },
      deleteUser: async () => ({ data: null, error: null }),
    },
  },
} as unknown as AdminClient;

const anon: AnonClient = {
  auth: {
    signInWithPassword: ({ email, password }) => {
      state.signInCalls.push({ email, password });
      if (state.grantError) return Promise.resolve({ data: { session: null }, error: state.grantError });
      return Promise.resolve(
        state.passwords[email] === password
          ? { data: { session: { access_token: 'at', refresh_token: 'rt' } }, error: null }
          : { data: { session: null }, error: { message: 'Invalid login credentials' } },
      );
    },
  },
};

// The username Bloom filter is not an input of this service at all: sign-in
// cannot consult it even by accident (see the test below).
const authService = createAuthService({
  admin: () => admin,
  anon: () => (state.anonAvailable ? anon : null),
  log: { error: vi.fn() },
});

describe('authService.loginWithIdentifier', () => {
  beforeEach(() => {
    state.profiles = [];
    state.profilesError = null;
    state.emails = {};
    state.passwords = {};
    state.lastIlikePattern = null;
    state.lastRpcName = null;
    state.rpcMissing = false;
    state.signInCalls = [];
    state.anonAvailable = true;
    state.grantError = null;
    resetUsernameLookup();
  });

  it('signs in by username, resolving it to the account email', async () => {
    state.profiles = [{ id: 'user-1' }];
    state.emails['user-1'] = 'aziz@example.com';
    state.passwords['aziz@example.com'] = 'hunter2';

    const result = await authService.loginWithIdentifier('aziz', 'hunter2');

    expect(result).toEqual({
      ok: true,
      session: { access_token: 'at', refresh_token: 'rt' },
    });
    expect(state.signInCalls).toEqual([{ email: 'aziz@example.com', password: 'hunter2' }]);
  });

  it('treats an identifier containing @ as an email and skips the lookup', async () => {
    state.passwords['aziz@example.com'] = 'hunter2';

    const result = await authService.loginWithIdentifier('aziz@example.com', 'hunter2');

    expect(result.ok).toBe(true);
    // No username lookup happened at all.
    expect(state.lastRpcName).toBeNull();
    expect(state.lastIlikePattern).toBeNull();
  });

  it('resolves the username through the index-backed function, as typed', async () => {
    await authService.loginWithIdentifier('Aziz', 'hunter2');
    expect(state.lastRpcName).toBe('Aziz');
    expect(state.lastIlikePattern).toBeNull();
  });

  it('never consults the username Bloom filter, so a missing account takes as long to refuse', async () => {
    // The service takes no filter at all (it lives in the UsernameFilter
    // object), so the lookup always runs, even for a name nobody holds.
    await authService.loginWithIdentifier('nobody', 'hunter2');
    expect(state.lastRpcName).toBe('nobody');
  });

  it('refuses an ambiguous username instead of picking a row', async () => {
    // What a "Bob" / "bob" pair looks like before the unique index exists.
    state.profiles = [{ id: 'user-1' }, { id: 'user-2' }];
    state.emails['user-1'] = 'bob@example.com';
    state.passwords['bob@example.com'] = 'hunter2';

    const result = await authService.loginWithIdentifier('bob', 'hunter2');

    expect(result).toEqual({ ok: false, reason: 'invalid' });
    // Critically: it must not fall through to a password grant for either row.
    expect(state.signInCalls).toEqual([]);
  });

  it('never looks up a name the format CHECK would refuse, so % cannot reach the LIKE', async () => {
    const result = await authService.loginWithIdentifier('%', 'hunter2');

    expect(result).toEqual({ ok: false, reason: 'invalid' });
    expect(state.lastRpcName).toBeNull();
    expect(state.lastIlikePattern).toBeNull();
    expect(state.signInCalls).toEqual([]);
  });

  it('escapes the legal _ so a_b cannot match axb, while the function is missing', async () => {
    state.rpcMissing = true;
    await authService.loginWithIdentifier('a_b', 'hunter2');
    expect(state.lastIlikePattern).toBe('a\\_b');
  });

  it('still resolves a reserved name — an existing holder is grandfathered', async () => {
    state.profiles = [{ id: 'user-1' }];
    state.emails['user-1'] = 'old@example.com';
    state.passwords['old@example.com'] = 'hunter2';

    const result = await authService.loginWithIdentifier('support', 'hunter2');

    expect(result.ok).toBe(true);
  });

  it('returns the same generic failure for an unknown username as a wrong password', async () => {
    const unknown = await authService.loginWithIdentifier('nobody', 'hunter2');

    state.profiles = [{ id: 'user-1' }];
    state.emails['user-1'] = 'aziz@example.com';
    state.passwords['aziz@example.com'] = 'correct-password';
    const wrongPassword = await authService.loginWithIdentifier('aziz', 'guess');

    expect(unknown).toEqual({ ok: false, reason: 'invalid' });
    expect(wrongPassword).toEqual(unknown);
  });

  it('reports unavailable (not invalid) when the anon key is missing', async () => {
    state.anonAvailable = false;

    const result = await authService.loginWithIdentifier('aziz@example.com', 'hunter2');

    expect(result).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('reports unavailable (not invalid) for a username when the secret key is missing', async () => {
    const noAdmin = createAuthService({ admin: () => null, anon: () => anon, log: { error: vi.fn() } });
    state.passwords['aziz@example.com'] = 'hunter2';

    expect(await noAdmin.loginWithIdentifier('aziz', 'hunter2')).toEqual({ ok: false, reason: 'unavailable' });
    expect(state.signInCalls).toEqual([]);
    // Email sign-in needs only the anon key, so it still works.
    expect((await noAdmin.loginWithIdentifier('aziz@example.com', 'hunter2')).ok).toBe(true);
  });

  it('reports unavailable when the username lookup itself fails', async () => {
    state.profilesError = { message: 'connection refused' };

    const result = await authService.loginWithIdentifier('aziz', 'hunter2');

    expect(result).toEqual({ ok: false, reason: 'unavailable' });
    expect(state.signInCalls).toEqual([]);
  });

  it.each([
    ['unreachable', 0],
    ['a gateway 503', 503],
    ['a 500', 500],
  ])('reports unavailable for an email sign-in when Supabase Auth is %s', async (_label, status) => {
    state.grantError = { status, message: 'upstream failure' };
    expect(await authService.loginWithIdentifier('aziz@example.com', 'hunter2')).toEqual({
      ok: false,
      reason: 'unavailable',
    });
  });

  it('still reports invalid for an email sign-in Supabase Auth refused', async () => {
    state.grantError = { status: 400, message: 'Invalid login credentials' };
    expect(await authService.loginWithIdentifier('aziz@example.com', 'hunter2')).toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  it('reports invalid for a username during an Auth outage, so a 503 never says the name exists', async () => {
    state.profiles = [{ id: 'user-1' }];
    state.emails['user-1'] = 'aziz@example.com';
    state.grantError = { status: 503, message: 'upstream failure' };

    const existing = await authService.loginWithIdentifier('aziz', 'hunter2');
    state.profiles = [];
    const missing = await authService.loginWithIdentifier('nobody', 'hunter2');

    expect(existing).toEqual({ ok: false, reason: 'invalid' });
    expect(existing).toEqual(missing);
  });

  it('does not sign in when the profile has no matching auth user', async () => {
    state.profiles = [{ id: 'orphan' }]; // profile row with no auth.users row

    const result = await authService.loginWithIdentifier('orphan', 'hunter2');

    expect(result).toEqual({ ok: false, reason: 'invalid' });
    expect(state.signInCalls).toEqual([]);
  });
});
