// Security audit v2, Wave 3 — the REST half of the validation layer.
// Ported from apps/api/src/__tests__/security/wave3-rest-validation.test.ts.
//
//   WS5-08  Express 4 did not await async handlers. A non-UUID `targetUserId`
//           or a non-numeric `:id` made Prisma throw inside one, so no response
//           was ever sent and the request hung until the client gave up.
//   WS5-09  An object sent as `targetUserId` reached a Prisma `where` whole, and
//           Prisma reads an object in a scalar position as a filter operator.
//           On the edge the same object would reach a PostgREST filter.
//   WS5-31  `POST /api/games/invite` was unused, unvalidated, and stored every
//           inviter as "Player" rated 1200. Removed, and not ported.
//   WS5-08, the other half. Validation stops *input* from making a handler
//           throw, but a database error still could. Hono awaits every
//           handler, and the error handler answers at once.
//   WS5-23  The error handler sent `err.message` in production, in a shape the
//           clients rendered as "[object Object]", and answered a bad JSON
//           body with a 500.
//
// The real app, with the friends and blocks services replaced by spies and
// real ES256 tokens in place of the `valid:<id>` shortcut.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps } from '../../../src/deps';
import type { Friendship } from '../../../src/services/friends';
import { createHarness, type Harness } from '../../helpers/app';

const ME = '11111111-1111-4111-8111-111111111111';
const THEM = '22222222-2222-4222-8222-222222222222';
const GAME = '33333333-3333-4333-8333-333333333333';

const row = (over: Partial<Friendship> = {}): Friendship => ({
  id: 1,
  userId: ME,
  friendId: THEM,
  status: 'pending',
  createdAt: '2026-11-22T00:00:00.000Z',
  updatedAt: '2026-11-22T00:00:00.000Z',
  ...over,
});

const mocks = {
  listAccepted: vi.fn(async () => [] as Friendship[]),
  findBetween: vi.fn(),
  countAccepted: vi.fn(),
  countPendingOutgoing: vi.fn(),
  create: vi.fn(),
  findIncoming: vi.fn(),
  setStatus: vi.fn(),
  remove: vi.fn(),
  block: vi.fn(),
  unblock: vi.fn(),
  report: vi.fn(),
};

let h: Harness;
let token: string;

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.findBetween.mockResolvedValue(null);
  mocks.countAccepted.mockResolvedValue(0);
  mocks.countPendingOutgoing.mockResolvedValue(0);
  mocks.create.mockResolvedValue(row());
  mocks.findIncoming.mockResolvedValue(null);
  mocks.setStatus.mockResolvedValue(row({ id: 5, status: 'accepted' }));
  mocks.remove.mockResolvedValue(undefined);
  h = await createHarness(
    (): Partial<Deps> => ({
      friends: {
        listAccepted: mocks.listAccepted,
        findBetween: mocks.findBetween,
        countAccepted: mocks.countAccepted,
        countPendingOutgoing: mocks.countPendingOutgoing,
        create: mocks.create,
        findIncoming: mocks.findIncoming,
        setStatus: mocks.setStatus,
        remove: mocks.remove,
      },
      blocks: {
        isBlockedBetween: vi.fn(async () => false),
        countBlocked: vi.fn(async () => 0),
        listBlocked: vi.fn(async () => []),
        block: mocks.block,
        unblock: mocks.unblock,
        report: mocks.report,
      },
    }),
  );
  token = await h.signer.sign(ME);
});

/** Every call is bounded: before the fix, the malformed ones never answered. */
const call = (method: string, path: string, body?: unknown) => h.call(method, `/api${path}`, { token, body });

const databaseCalls = () =>
  mocks.findBetween.mock.calls.length +
  mocks.countAccepted.mock.calls.length +
  mocks.create.mock.calls.length +
  mocks.findIncoming.mock.calls.length +
  mocks.setStatus.mock.calls.length +
  mocks.remove.mock.calls.length;

describe('WS5-08/09 · malformed input is a 400, and never reaches the database', () => {
  it.each([
    ['a non-UUID string', { targetUserId: 'x' }],
    ['a number', { targetUserId: 123 }],
    ['a filter operator', { targetUserId: { contains: 'a1b2' } }],
    ['a missing field', {}],
  ])('POST /users/friends/request with %s', async (_label, body) => {
    const r = await call('POST', '/users/friends/request', body);
    expect(r.status).toBe(400);
    expect(databaseCalls()).toBe(0);
  });

  it.each([
    ['PUT', '/users/friends/abc/respond', { action: 'accept' }],
    ['PUT', '/users/friends/0/respond', { action: 'accept' }],
    ['PUT', '/users/friends/1.5/respond', { action: 'accept' }],
    ['PUT', '/users/friends/5/respond', { action: 'maybe' }],
    ['DELETE', '/users/friends/abc', undefined],
    ['DELETE', '/users/friends/-3', undefined],
  ])('%s %s', async (method, path, body) => {
    const r = await call(method, path, body);
    expect(r.status).toBe(400);
    expect(databaseCalls()).toBe(0);
  });

  it.each([
    ['POST', '/users/blocks', { targetUserId: 'nope' }],
    ['POST', '/users/blocks', { targetUserId: THEM, targetUsername: 'n'.repeat(65) }],
    ['DELETE', '/users/blocks/not-a-uuid', undefined],
    ['POST', '/users/reports', { targetUserId: THEM, reason: 'bogus' }],
    ['POST', '/users/reports', { targetUserId: THEM, reason: 'spam', gameId: 'junk' }],
    ['POST', '/users/reports', { targetUserId: { $ne: null }, reason: 'spam' }],
    ['GET', '/games/not-a-uuid', undefined],
  ])('%s %s %j', async (method, path, body) => {
    const r = await call(method, path, body);
    expect(r.status).toBe(400);
    expect(mocks.block).not.toHaveBeenCalled();
    expect(mocks.unblock).not.toHaveBeenCalled();
    expect(mocks.report).not.toHaveBeenCalled();
  });
});

describe('the requests the clients really send still work', () => {
  it('a friend request, a response and a removal', async () => {
    expect((await call('POST', '/users/friends/request', { targetUserId: THEM })).status).toBe(200);
    expect(mocks.create).toHaveBeenCalledWith(ME, THEM);

    mocks.findIncoming.mockResolvedValue(row({ id: 5, userId: THEM, friendId: ME }));
    expect((await call('PUT', '/users/friends/5/respond', { action: 'accept' })).status).toBe(200);
    // The path's "5" arrives as a number, which is what the integer column needs.
    expect(mocks.setStatus).toHaveBeenCalledWith(5, 'accepted');

    expect((await call('DELETE', '/users/friends/5')).status).toBe(200);
    expect(mocks.remove).toHaveBeenCalledWith(5, ME);
  });

  it('block and report exactly as web and mobile send them, nulls included', async () => {
    // OpponentMenu (web) sends gameId: null when there is none.
    expect((await call('POST', '/users/blocks', { targetUserId: THEM, targetUsername: 'Rival' })).status).toBe(200);
    expect(mocks.block).toHaveBeenCalledWith(ME, THEM, 'Rival');

    const r = await call('POST', '/users/reports', {
      targetUserId: THEM,
      reason: 'harassment',
      context: 'c'.repeat(1500),
      gameId: null,
    });
    expect(r.status).toBe(200);
    // Over-long context is trimmed to the stored 1000, as before, not refused.
    expect(mocks.report).toHaveBeenCalledWith({
      reporterId: ME,
      reportedId: THEM,
      reason: 'harassment',
      context: 'c'.repeat(1000),
      gameId: undefined,
    });

    await call('POST', '/users/reports', { targetUserId: THEM, reason: 'spam', gameId: GAME, extra: { nested: true } });
    expect(mocks.report).toHaveBeenLastCalledWith(expect.objectContaining({ gameId: GAME }));

    expect((await call('DELETE', `/users/blocks/${THEM}`)).status).toBe(200);
    expect(mocks.unblock).toHaveBeenCalledWith(ME, THEM);
  });

  it('a well-formed game id that does not exist is still a 404', async () => {
    expect((await call('GET', `/games/${GAME}`)).status).toBe(404);
  });
});

describe('WS5-31 · the unused invite route is gone', () => {
  it('POST /games/invite does not exist', async () => {
    const r = await call('POST', '/games/invite', { gameType: 'chess', timeControl: 'x' });
    expect(r.status).toBe(404);
  });
});

describe("WS5-08/23 · a failing handler answers at once, and says nothing it shouldn't", () => {
  it('a database error is a 500 with a generic message, not a hung request', async () => {
    mocks.findBetween.mockRejectedValue(new Error('column friendships.secret_detail does not exist'));
    const r = await call('POST', '/users/friends/request', { targetUserId: THEM });
    expect(r.status).toBe(500);
    // A string, because apiFetch reads `error` as one; the old object showed
    // up in the app as "[object Object]".
    expect(r.body).toEqual({ error: 'Internal server error' });
  });

  it("a body the JSON parser rejects is the client's 400, not a 500", async () => {
    const r = await h.call('POST', '/api/users/friends/request', { token, rawBody: '{"targetUserId": ' });
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ error: 'Invalid request' });
  });

  // Render checked that every controller was wrapped in asyncHandler. Hono
  // needs no wrapper, so the property itself is checked instead: every route,
  // with every dependency failing, answers at once with a generic error.
  it('every route answers a failing dependency at once, with a generic error', async () => {
    const SECRET = 'relation "secret_internal_table" does not exist';
    const boom = async () => {
      throw new Error(SECRET);
    };
    const failing = await createHarness((base) => ({
      auth: { loginWithIdentifier: boom },
      usernames: { check: boom, claim: boom },
      friends: Object.fromEntries(Object.keys(base.friends).map((k) => [k, boom])) as unknown as Deps['friends'],
      blocks: Object.fromEntries(Object.keys(base.blocks).map((k) => [k, boom])) as unknown as Deps['blocks'],
      accounts: { deleteAccount: boom },
      sessions: { isRevoked: async () => false, revoke: boom, lift: boom },
      games: { activeFor: boom, live: boom, get: boom },
    }));
    const auth = await failing.signer.sign(ME, { signedInAgo: 30 });

    // A valid request for every route the app registers. A route missing from
    // this table fails the test, so a new route cannot skip the check.
    const requests: Record<string, { path: string; body?: unknown; healthy?: true }> = {
      'GET /health': { path: '/health', healthy: true },
      'GET /api/health': { path: '/api/health', healthy: true },
      'POST /api/auth/login': { path: '/api/auth/login', body: { identifier: 'someone', password: 'pw' } },
      'GET /api/auth/username-available': { path: '/api/auth/username-available?username=someone' },
      'POST /api/auth/username': { path: '/api/auth/username', body: { username: 'someone' } },
      'GET /api/games/active': { path: '/api/games/active' },
      'GET /api/games/live': { path: '/api/games/live' },
      'GET /api/games/:gameId': { path: `/api/games/${GAME}` },
      'GET /api/users/friends': { path: '/api/users/friends' },
      'POST /api/users/friends/request': { path: '/api/users/friends/request', body: { targetUserId: THEM } },
      'PUT /api/users/friends/:id/respond': { path: '/api/users/friends/5/respond', body: { action: 'accept' } },
      'DELETE /api/users/friends/:id': { path: '/api/users/friends/5' },
      'GET /api/users/blocks': { path: '/api/users/blocks' },
      'POST /api/users/blocks': { path: '/api/users/blocks', body: { targetUserId: THEM } },
      'DELETE /api/users/blocks/:targetUserId': { path: `/api/users/blocks/${THEM}` },
      'POST /api/users/reports': { path: '/api/users/reports', body: { targetUserId: THEM, reason: 'spam' } },
      'DELETE /api/users/me': { path: '/api/users/me' },
    };

    const registered = [
      ...new Set(failing.app.routes.filter((r) => r.method !== 'ALL').map((r) => `${r.method} ${r.path}`)),
    ];
    expect(registered.sort()).toEqual(Object.keys(requests).sort());

    for (const [route, req] of Object.entries(requests)) {
      const method = route.split(' ')[0];
      const r = await failing.call(method, req.path, { token: auth, body: req.body });
      if (req.healthy) {
        expect(r.status, route).toBe(200);
        continue;
      }
      expect([500, 503], route).toContain(r.status);
      const error = (r.body as { error?: unknown }).error;
      expect(typeof error, route).toBe('string');
      expect(error, route).not.toContain('secret_internal_table');
    }
  });
});
