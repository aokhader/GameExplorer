// UUIDs compare by value, not by letter case.
//
// The REST schemas accept an upper-case UUID (`z.guid()` is case-insensitive),
// but Postgres hands ids back in lower case and the caller's own id, the
// token's `sub`, is lower case too. The user routes and the block service
// compared raw strings, so an upper-cased `targetUserId`
//   - got past a block: `isBlockedBetween` used `ids.includes(b)`, so a blocked
//     user could still send a friend request;
//   - got past "Cannot friend / block / report yourself";
//   - got past the one-open-report-per-pair dedupe.
//
// The user routes are mounted on a bare Express app over real HTTP with the
// REAL block service, so the block check runs against Supabase rows as
// Postgres returns them (lower case). Prisma, Supabase, Redis and the token
// verifier are faked.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

const mocks = vi.hoisted(() => ({
  findFirst: vi.fn(),
  count:     vi.fn(),
  create:    vi.fn(),
}));

vi.mock('../../config/database', () => ({
  prisma: {
    friendship: {
      findFirst: mocks.findFirst, count: mocks.count, create: mocks.create,
      update: vi.fn(), deleteMany: vi.fn(), findMany: vi.fn(async () => []),
    },
  },
}));
vi.mock('../../services/account.service', () => ({ accountService: { deleteAccount: vi.fn() } }));
vi.mock('../../websocket', () => ({
  getIO: () => ({ to: () => ({ emit: () => {} }) }),
  endUserPresence: vi.fn(async () => {}),
}));
vi.mock('../../config/redis', async () => {
  const { createRedisFakeModule } = await import('../helpers/redis-fake');
  return createRedisFakeModule();
});
vi.mock('../../config/supabase', async () => {
  const { createSupabaseFakeModule } = await import('../helpers/supabase-fake');
  return createSupabaseFakeModule();
});
vi.mock('../../utils/verifyToken', () => ({
  verifySupabaseToken: async (token: string) => {
    if (!token.startsWith('valid:')) throw new Error('invalid token');
    return { sub: token.slice('valid:'.length) };
  },
}));
// The limiters are covered elsewhere; here they would only make the request
// count part of the test.
vi.mock('../../middleware/rateLimiter', () => {
  const pass = (_req: unknown, _res: unknown, next: () => void) => next();
  return { strictLimiter: pass, apiLimiter: pass, authLimiter: pass, usernameCheckLimiter: pass };
});

import * as supabaseModule from '../../config/supabase';
import userRoutes from '../../routes/user.routes';
import { blockService } from '../../services/block.service';
import { errorHandler } from '../../middleware/errorHandler';

const fake = supabaseModule as unknown as {
  __tables: Record<string, Array<Record<string, unknown>>>;
  __reset(): void;
};

// Lower case, as Supabase issues them and Postgres returns them.
const ME    = 'aaaaaaaa-1111-4111-8111-111111111111';
const THEM  = 'bbbbbbbb-2222-4222-8222-222222222222';
const OTHER = 'cccccccc-3333-4333-8333-333333333333';

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/users', userRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  await new Promise<void>(r => server.once('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()));
});

beforeEach(() => {
  vi.clearAllMocks();
  fake.__reset();
  mocks.findFirst.mockResolvedValue(null);
  mocks.count.mockResolvedValue(0);
  mocks.create.mockResolvedValue({ id: 1, status: 'pending' });
});

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { authorization: `Bearer valid:${ME}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(3000),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

describe('blockService.isBlockedBetween compares ids by value', () => {
  it('finds a block whichever case the other id is in, in both directions', async () => {
    fake.__tables.user_blocks.push({ blocker_id: THEM, blocked_id: ME });
    expect(await blockService.isBlockedBetween(ME, THEM.toUpperCase())).toBe(true);
    expect(await blockService.isBlockedBetween(THEM, ME.toUpperCase())).toBe(true);
    expect(await blockService.isBlockedBetween(ME, OTHER.toUpperCase())).toBe(false);
  });
});

describe('an upper-cased blocked id gets no further than a lower-cased one', () => {
  it.each([
    ['they blocked me', { blocker_id: THEM, blocked_id: ME }],
    ['I blocked them',  { blocker_id: ME,   blocked_id: THEM }],
  ])('POST /users/friends/request is a 403 when %s', async (_label, row) => {
    fake.__tables.user_blocks.push(row);
    const r = await call('POST', '/users/friends/request', { targetUserId: THEM.toUpperCase() });
    expect(r.status).toBe(403);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('an unblocked upper-cased id still makes a request, stored in lower case', async () => {
    const r = await call('POST', '/users/friends/request', { targetUserId: THEM.toUpperCase() });
    expect(r.status).toBe(200);
    expect(mocks.create).toHaveBeenCalledWith({
      data: { userId: ME, friendId: THEM, status: 'pending' },
    });
  });
});

describe('an upper-cased self id is still yourself', () => {
  it('POST /users/friends/request is a 400', async () => {
    const r = await call('POST', '/users/friends/request', { targetUserId: ME.toUpperCase() });
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ error: 'Cannot friend yourself' });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('POST /users/blocks is a 400', async () => {
    const r = await call('POST', '/users/blocks', { targetUserId: ME.toUpperCase() });
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ error: 'Cannot block yourself' });
    expect(fake.__tables.user_blocks).toEqual([]);
  });

  it('POST /users/reports is a 400', async () => {
    const r = await call('POST', '/users/reports', { targetUserId: ME.toUpperCase(), reason: 'spam' });
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ error: 'Cannot report yourself' });
    expect(fake.__tables.user_reports).toEqual([]);
  });
});

describe('ids are stored and matched in lower case', () => {
  it('a block on an upper-cased id is stored in lower case, and an upper-cased unblock lifts it', async () => {
    expect((await call('POST', '/users/blocks', { targetUserId: THEM.toUpperCase() })).status).toBe(200);
    expect(fake.__tables.user_blocks).toEqual([
      expect.objectContaining({ blocker_id: ME, blocked_id: THEM }),
    ]);

    expect((await call('DELETE', `/users/blocks/${THEM.toUpperCase()}`)).status).toBe(200);
    expect(fake.__tables.user_blocks).toEqual([]);
  });

  it('an upper-cased repeat report does not get past the open-report dedupe', async () => {
    expect((await call('POST', '/users/reports', { targetUserId: THEM, reason: 'spam' })).status).toBe(200);
    expect((await call('POST', '/users/reports', { targetUserId: THEM.toUpperCase(), reason: 'harassment' })).status).toBe(200);
    expect(fake.__tables.user_reports).toHaveLength(1);
    expect(fake.__tables.user_reports[0]).toMatchObject({ reporter_id: ME, reported_id: THEM });
  });
});
