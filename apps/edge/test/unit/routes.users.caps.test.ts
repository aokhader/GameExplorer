// The free-tier caps on friends and blocks.
// Ported from apps/api/src/controllers/__tests__/user.controller.test.ts. The
// counts that Prisma's `friendship.count` answered come from the friends
// service's spies; the requests go through the real routes.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LIMITS } from '@gameexplorer/shared/limits';
import type { Friendship } from '../../src/services/friends';
import { createHarness, type Harness } from '../helpers/app';

const SENDER = '66666666-6666-4666-8666-666666666666';
const TARGET = '77777777-7777-4777-8777-777777777777';
const ME = '88888888-8888-4888-8888-888888888888';

const mocks = {
  countAccepted: vi.fn<(userId: string) => Promise<number>>(),
  countPendingOutgoing: vi.fn<(userId: string) => Promise<number>>(),
  findBetween: vi.fn(),
  findIncoming: vi.fn(),
  create: vi.fn(),
  setStatus: vi.fn(),
  isBlockedBetween: vi.fn(),
  countBlocked: vi.fn(),
  block: vi.fn(),
};

const friendship = (over: Partial<Friendship> = {}): Friendship => ({
  id: 1,
  userId: SENDER,
  friendId: ME,
  status: 'pending',
  createdAt: '2026-11-22T00:00:00.000Z',
  updatedAt: '2026-11-22T00:00:00.000Z',
  ...over,
});

/** Accepted counts per user, and one pending count for everyone. */
function setCounts(accepted: Record<string, number>, pending = 0) {
  mocks.countAccepted.mockImplementation(async (userId) => accepted[userId] ?? 0);
  mocks.countPendingOutgoing.mockImplementation(async () => pending);
}

let h: Harness;

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.isBlockedBetween.mockResolvedValue(false);
  mocks.findBetween.mockResolvedValue(null);
  mocks.findIncoming.mockResolvedValue(null);
  mocks.create.mockResolvedValue(friendship({ userId: SENDER, friendId: TARGET }));
  mocks.setStatus.mockResolvedValue(friendship({ status: 'accepted' }));
  mocks.countBlocked.mockResolvedValue(0);
  setCounts({});
  h = await createHarness((base) => ({
    friends: {
      ...base.friends,
      countAccepted: mocks.countAccepted,
      countPendingOutgoing: mocks.countPendingOutgoing,
      findBetween: mocks.findBetween,
      findIncoming: mocks.findIncoming,
      create: mocks.create,
      setStatus: mocks.setStatus,
    },
    blocks: { ...base.blocks, isBlockedBetween: mocks.isBlockedBetween, countBlocked: mocks.countBlocked, block: mocks.block },
  }));
});

const as = async (userId: string, method: string, path: string, body?: unknown) =>
  h.call(method, `/api/users${path}`, { token: await h.signer.sign(userId), body });

// ── sendFriendRequest caps ────────────────────────────────────────────────────
describe('POST /users/friends/request caps', () => {
  it('rejects when the sender is at MAX_FRIENDS', async () => {
    setCounts({ [SENDER]: LIMITS.MAX_FRIENDS });
    const r = await as(SENDER, 'POST', '/friends/request', { targetUserId: TARGET });
    expect(r.status).toBe(409);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('rejects when the target is at MAX_FRIENDS', async () => {
    setCounts({ [TARGET]: LIMITS.MAX_FRIENDS });
    const r = await as(SENDER, 'POST', '/friends/request', { targetUserId: TARGET });
    expect(r.status).toBe(409);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('rejects when the sender has MAX_PENDING_REQUESTS outgoing', async () => {
    setCounts({}, LIMITS.MAX_PENDING_REQUESTS);
    const r = await as(SENDER, 'POST', '/friends/request', { targetUserId: TARGET });
    expect(r.status).toBe(409);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('creates the request when everyone is under the caps', async () => {
    setCounts({ [SENDER]: LIMITS.MAX_FRIENDS - 1 }, LIMITS.MAX_PENDING_REQUESTS - 1);
    const r = await as(SENDER, 'POST', '/friends/request', { targetUserId: TARGET });
    expect(r.status).toBe(200);
    expect(mocks.create).toHaveBeenCalledOnce();
  });
});

// ── respondToFriendRequest caps ───────────────────────────────────────────────
describe('PUT /users/friends/:id/respond caps', () => {
  it('rejects an accept when the accepter is now at MAX_FRIENDS', async () => {
    mocks.findIncoming.mockResolvedValue(friendship());
    setCounts({ [ME]: LIMITS.MAX_FRIENDS });
    const r = await as(ME, 'PUT', '/friends/1/respond', { action: 'accept' });
    expect(r.status).toBe(409);
    expect(mocks.setStatus).not.toHaveBeenCalled();
  });

  it('rejects an accept when the original sender is now at MAX_FRIENDS', async () => {
    mocks.findIncoming.mockResolvedValue(friendship());
    setCounts({ [SENDER]: LIMITS.MAX_FRIENDS });
    const r = await as(ME, 'PUT', '/friends/1/respond', { action: 'accept' });
    expect(r.status).toBe(409);
    expect(mocks.setStatus).not.toHaveBeenCalled();
  });

  it('accepts when both parties are under the cap', async () => {
    mocks.findIncoming.mockResolvedValue(friendship());
    const r = await as(ME, 'PUT', '/friends/1/respond', { action: 'accept' });
    expect(r.status).toBe(200);
    expect(mocks.setStatus).toHaveBeenCalledOnce();
  });

  it('never checks caps on reject', async () => {
    mocks.findIncoming.mockResolvedValue(friendship());
    const r = await as(ME, 'PUT', '/friends/1/respond', { action: 'reject' });
    expect(r.status).toBe(200);
    expect(mocks.countAccepted).not.toHaveBeenCalled();
  });
});

// ── blockUser cap ─────────────────────────────────────────────────────────────
describe('POST /users/blocks cap', () => {
  it('rejects when the block list is at MAX_BLOCKS', async () => {
    mocks.countBlocked.mockResolvedValue(LIMITS.MAX_BLOCKS);
    const r = await as(ME, 'POST', '/blocks', { targetUserId: TARGET });
    expect(r.status).toBe(400);
    expect(mocks.block).not.toHaveBeenCalled();
  });

  it('blocks when under the cap', async () => {
    mocks.countBlocked.mockResolvedValue(LIMITS.MAX_BLOCKS - 1);
    const r = await as(ME, 'POST', '/blocks', { targetUserId: TARGET });
    expect(r.status).toBe(200);
    expect(mocks.block).toHaveBeenCalledOnce();
  });
});
