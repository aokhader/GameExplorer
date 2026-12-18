// Security audit v2, Wave 6 — sessions and account deletion, the REST half.
// Ported from apps/api/src/__tests__/security/wave6-sessions.test.ts.
//
//   GX-19  Any valid token could delete the account (the type-to-confirm box is
//          the app's own).
//   GX-16  REST tokens kept working for up to an hour after a deletion.
//
// Tokens are real ES256 tokens; the sign-in time is the `amr` claim Supabase
// writes. The socket halves of these findings (handshake refusal, ending the
// live game, the queue and the invite) arrive with the lobby and game sockets
// in Phases 3 and 4. The revocation itself is the PlayerSession object, faked
// here and run for real in test/workers/playerSession.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REAUTH_REQUIRED } from '@gameexplorer/shared/auth';
import { signedInAt } from '../../../src/http/auth';
import { LIFT_ATTEMPTS } from '../../../src/routes/users';
import { createHarness, type Harness } from '../../helpers/app';

const U = {
  old: 'a0000000-0000-4000-8000-000000000001',
  fresh: 'a0000000-0000-4000-8000-000000000002',
  noAmr: 'a0000000-0000-4000-8000-000000000003',
  gone: 'a0000000-0000-4000-8000-000000000004',
  other: 'a0000000-0000-4000-8000-000000000005',
  retry: 'a0000000-0000-4000-8000-000000000006',
};

let h: Harness;

beforeEach(async () => {
  h = await createHarness();
});

const freshSignIn = (userId: string) => h.signer.sign(userId, { signedInAgo: 30 });
const oldSignIn = (userId: string) => h.signer.sign(userId, { signedInAgo: 11 * 60 });
const plain = (userId: string) => h.signer.sign(userId);

async function api(path: string, token: string, method = 'GET') {
  return h.call(method, `/api${path}`, { token });
}

describe('GX-19 · deleting an account needs a recent sign-in', () => {
  it('refuses a session that signed in more than ten minutes ago, and deletes nothing', async () => {
    const res = await api('/users/me', await oldSignIn(U.old), 'DELETE');
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: REAUTH_REQUIRED });
    expect(h.supabase.ops).toEqual([]);
    expect(h.revoked.size).toBe(0);
    // The account is untouched and still usable.
    expect((await api('/users/friends', await oldSignIn(U.old))).status).toBe(200);
  });

  it('deletes after a fresh sign-in', async () => {
    const res = await api('/users/me', await freshSignIn(U.fresh), 'DELETE');
    expect(res.status).toBe(200);
    expect(h.supabase.ops).toContain('auth.deleteUser');
  });

  it('reads the newest sign-in when the token lists several', () => {
    // A session that signed in with a password and later linked Google lists
    // both; the question is how recently anyone proved who they were.
    expect(
      signedInAt({
        amr: [
          { method: 'password', timestamp: 100 },
          { method: 'oauth', timestamp: 900 },
          { method: 'otp', timestamp: 500 },
        ],
      }),
    ).toBe(900);
    expect(signedInAt({ amr: [{ method: 'password' }] })).toBeNull();
    expect(signedInAt({})).toBeNull();
  });

  it('does not lock out a token that names no sign-in time', async () => {
    // Supabase always sends one; refusing a token without it would leave that
    // user with no way to delete their account.
    const res = await api('/users/me', await plain(U.noAmr), 'DELETE');
    expect(res.status).toBe(200);
  });
});

describe('GX-16 · a deleted account is shut out at once', () => {
  it('refuses its tokens on REST', async () => {
    const token = await freshSignIn(U.gone);
    expect((await api('/users/me', token, 'DELETE')).status).toBe(200);
    // The same token, and any other issued before the deletion.
    expect((await api('/users/friends', token)).status).toBe(401);
    expect((await api('/users/friends', await plain(U.gone))).status).toBe(401);
    expect((await api('/games/live', await plain(U.gone))).status).toBe(401);
    // Nobody else is affected.
    expect((await api('/users/friends', await plain(U.other))).status).toBe(200);
  });

  it('lets the user back in when the deletion fails, so they can retry', async () => {
    h.supabase.failDeleteOn('games');
    expect((await api('/users/me', await freshSignIn(U.retry), 'DELETE')).status).toBe(500);
    expect((await api('/users/friends', await plain(U.retry))).status).toBe(200);
  });

  it('a failed deletion lifts only its own revocation, never an overlapping one', async () => {
    // A second DELETE /me for the same account revokes while this one runs.
    // When this one fails, the other deletion must still be covered.
    let overlapping = '';
    const raced = await createHarness((base) => ({
      accounts: {
        async deleteAccount(userId) {
          overlapping = await base.sessions.revoke(userId);
          return { ok: false, reason: 'failed' };
        },
      },
    }));
    const res = await raced.call('DELETE', '/api/users/me', {
      token: await raced.signer.sign(U.retry, { signedInAgo: 30 }),
    });
    expect(res.status).toBe(500);
    expect(await raced.deps.sessions.isRevoked(U.retry)).toBe(true);

    await raced.deps.sessions.lift(U.retry, overlapping);
    expect(await raced.deps.sessions.isRevoked(U.retry)).toBe(false);
  });

  it('tries a failing lift again, so a passing fault does not lock the user out', async () => {
    let lifts = 0;
    const flaky = await createHarness((base) => ({
      sessions: {
        ...base.sessions,
        async lift(userId, revocation) {
          if (++lifts < LIFT_ATTEMPTS) throw new Error('PlayerSession.lift failed');
          return base.sessions.lift(userId, revocation);
        },
      },
    }));
    flaky.supabase.failDeleteOn('games');
    const res = await flaky.call('DELETE', '/api/users/me', {
      token: await flaky.signer.sign(U.retry, { signedInAgo: 30 }),
    });
    expect(res.status).toBe(500);
    expect(lifts).toBe(LIFT_ATTEMPTS);
    expect((await flaky.call('GET', '/api/users/friends', { token: await flaky.signer.sign(U.retry) })).status).toBe(200);
  });

  it('gives up after a bounded number of lifts, says so, and still answers', async () => {
    let lifts = 0;
    const broken = await createHarness((base) => ({
      sessions: {
        ...base.sessions,
        async lift() {
          lifts++;
          throw new Error('PlayerSession.lift failed');
        },
      },
    }));
    broken.supabase.failDeleteOn('games');
    const res = await broken.call('DELETE', '/api/users/me', {
      token: await broken.signer.sign(U.retry, { signedInAgo: 30 }),
    });
    expect(res.status).toBe(500);
    expect(lifts).toBe(LIFT_ATTEMPTS);
    expect(broken.log.error).toHaveBeenCalledWith(expect.stringContaining('could not be lifted'), expect.any(Error));
  });

  it('deletes nothing when the revocation cannot be recorded', async () => {
    const failing = await createHarness((base) => ({
      sessions: {
        ...base.sessions,
        revoke: async () => {
          const { ServiceUnavailableError } = await import('../../../src/services/errors');
          throw new ServiceUnavailableError('PlayerSession.revoke failed');
        },
      },
    }));
    const res = await failing.call('DELETE', '/api/users/me', {
      token: await failing.signer.sign(U.fresh, { signedInAgo: 30 }),
    });
    expect(res.status).toBe(503);
    expect(failing.supabase.ops).toEqual([]);
  });

  it('answers 503, never a pass, when revocation cannot be checked', async () => {
    const failing = await createHarness((base) => ({
      sessions: {
        ...base.sessions,
        isRevoked: async () => {
          const { ServiceUnavailableError } = await import('../../../src/services/errors');
          throw new ServiceUnavailableError('PlayerSession.isRevoked failed');
        },
      },
    }));
    const res = await failing.call('GET', '/api/users/friends', { token: await failing.signer.sign(U.other) });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'Service temporarily unavailable' });
  });
});

describe('tokens the REST routes refuse', () => {
  it.each([
    ['no Authorization header', undefined, 'Authentication required'],
    ['a non-Bearer scheme', 'Basic abc', 'Authentication required'],
  ])('%s → 401', async (_label, header, error) => {
    const r = await h.call('GET', '/api/users/friends', { headers: header ? { authorization: header } : {} });
    expect(r).toMatchObject({ status: 401, body: { error } });
  });

  it('an expired token → 401', async () => {
    const r = await api('/users/friends', await h.signer.sign(U.other, { expiresIn: -60 }));
    expect(r).toMatchObject({ status: 401, body: { error: 'Invalid or expired token' } });
  });

  it('a token signed by another key → 401', async () => {
    const { foreignToken } = await import('../../helpers/tokens');
    const r = await api('/users/friends', await foreignToken(U.other));
    expect(r).toMatchObject({ status: 401, body: { error: 'Invalid or expired token' } });
  });

  it('an HS256 token is refused: the algorithm is pinned to ES256', async () => {
    const { SignJWT } = await import('jose');
    const hs = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256', kid: 'edge-test' })
      .setSubject(U.other)
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode('a-shared-secret-of-at-least-32-bytes!!'));
    expect((await api('/users/friends', hs)).status).toBe(401);
  });

  it('a server with no SUPABASE_URL says so with a 500, not a 401', async () => {
    const { verifierFromEnv } = await import('../../../src/util/verifyToken');
    const broken = await createHarness(() => ({ verifyToken: verifierFromEnv({ ENVIRONMENT: 'production' }) }));
    const r = await broken.call('GET', '/api/users/friends', { token: await broken.signer.sign(U.other) });
    expect(r).toMatchObject({ status: 500, body: { error: 'Server misconfiguration' } });
  });

  // The token check applies the same rule as the Supabase clients: a wrong URL
  // is a server fault, never a bad token, and the signing keys are never read
  // from it (jose fetches any URL it is given, plain http to any host included).
  describe('a SUPABASE_URL the edge refuses', () => {
    afterEach(() => vi.restoreAllMocks());

    it.each([
      ['the REST URL', 'https://supabase.example.test/rest/v1/', 'has a path after the host'],
      ['plain http to another host', 'http://supabase.example.test', 'is not an https URL (plain http may only name this machine)'],
      ['a bare ?', 'https://supabase.example.test?', 'has a query or a fragment'],
    ])('%s → 500, no keys fetched, and a log line without the value', async (_label, url, problem) => {
      const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network in unit tests'));
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { verifierFromEnv } = await import('../../../src/util/verifyToken');
      const broken = await createHarness(() => ({
        verifyToken: verifierFromEnv({ ENVIRONMENT: 'production', SUPABASE_URL: url }),
      }));

      const r = await broken.call('GET', '/api/users/friends', { token: await broken.signer.sign(U.other) });
      expect(r).toMatchObject({ status: 500, body: { error: 'Server misconfiguration' } });
      expect(fetch).not.toHaveBeenCalled();
      expect(consoleError).toHaveBeenCalledOnce();
      const line = String(consoleError.mock.calls[0][0]);
      expect(JSON.parse(line)).toEqual({
        level: 'error',
        message: `SUPABASE_URL ${problem}; set it to the project URL alone, https://<ref>.supabase.co. No token can be checked, so signed-in routes answer 500`,
      });
      expect(line).not.toContain('example.test');
    });

    it('a usable one is read as the bare origin: the keys come from <origin>/auth/v1', async () => {
      const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        new Response(h.signer.jwksJson, { headers: { 'content-type': 'application/json' } }),
      );
      const { verifierFromEnv } = await import('../../../src/util/verifyToken');
      const verify = verifierFromEnv({ ENVIRONMENT: 'production', SUPABASE_URL: 'https://keys.example.test//' });

      await expect(verify(await plain(U.other))).resolves.toMatchObject({ sub: U.other });
      expect(fetch).toHaveBeenCalledOnce();
      expect(String(fetch.mock.calls[0][0])).toBe('https://keys.example.test/auth/v1/.well-known/jwks.json');
    });
  });

  it('a TEST_JWKS outside the test environment is ignored', async () => {
    const { verifierFromEnv } = await import('../../../src/util/verifyToken');
    const verify = verifierFromEnv({ ENVIRONMENT: 'production', TEST_JWKS: h.signer.jwksJson });
    await expect(verify(await plain(U.other))).rejects.toThrow('SUPABASE_URL is not set');
    const testVerify = verifierFromEnv({ ENVIRONMENT: 'test', TEST_JWKS: h.signer.jwksJson });
    await expect(testVerify(await plain(U.other))).resolves.toMatchObject({ sub: U.other });
  });
});
