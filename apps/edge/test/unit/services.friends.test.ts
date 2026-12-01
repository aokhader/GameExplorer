import { describe, expect, it } from 'vitest';
import { ServiceUnavailableError } from '../../src/services/errors';
import { createFriendsService } from '../../src/services/friends';
import { createSupabaseFake } from '../helpers/supabase-fake';

const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const CAROL = '33333333-3333-4333-8333-333333333333';
const DAN = '44444444-4444-4444-8444-444444444444';
const CREATED = '2026-01-01T00:00:00.000Z';
const UPDATED = '2026-01-02T00:00:00.000Z';

function setup() {
  const db = createSupabaseFake();
  let now = Date.parse(CREATED);
  const friends = createFriendsService({ client: () => db.admin, now: () => now });

  return {
    db,
    friends,
    advance() {
      now = Date.parse(UPDATED);
    },
  };
}

describe('friends service', () => {
  it('returns the public friendship shape and sets the update timestamp on both writes', async () => {
    const { friends, advance } = setup();
    const request = await friends.create(ALICE, BOB);
    expect(request).toEqual({
      id: expect.any(Number),
      userId: ALICE,
      friendId: BOB,
      status: 'pending',
      createdAt: expect.any(String),
      updatedAt: CREATED,
    });

    advance();
    const accepted = await friends.setStatus(request.id, 'accepted');
    expect(accepted).toEqual({ ...request, status: 'accepted', updatedAt: UPDATED });
    await expect(friends.findBetween(BOB, ALICE)).resolves.toEqual(accepted);
  });

  it('writes timestamps as Render did (Prisma’s millisecond ISO), not as PostgREST sends them', async () => {
    const { db, friends } = setup();
    db.tables.friendships.push({
      id: 7,
      user_id: ALICE,
      friend_id: BOB,
      status: 'accepted',
      created_at: '2026-11-22T00:00:00+00:00',
      updated_at: '2026-11-22T10:11:12.123456+00:00',
    });
    expect(await friends.findBetween(ALICE, BOB)).toMatchObject({
      createdAt: '2026-11-22T00:00:00.000Z',
      updatedAt: '2026-11-22T10:11:12.123Z',
    });
  });

  it('lists and counts accepted friendships in either direction and counts only outgoing pending requests', async () => {
    const { friends } = setup();
    const outgoing = await friends.create(ALICE, BOB);
    const incoming = await friends.create(CAROL, ALICE);
    const rejected = await friends.create(ALICE, CAROL);
    await friends.create(ALICE, DAN);
    await friends.create(BOB, ALICE);
    const unrelated = await friends.create(BOB, DAN);
    await friends.setStatus(rejected.id, 'rejected');
    await friends.setStatus(unrelated.id, 'accepted');
    const accepted = [
      await friends.setStatus(outgoing.id, 'accepted'),
      await friends.setStatus(incoming.id, 'accepted'),
    ];

    const listed = await friends.listAccepted(ALICE);
    expect(listed).toHaveLength(2);
    expect(listed).toEqual(expect.arrayContaining(accepted));
    await expect(friends.countAccepted(ALICE)).resolves.toBe(2);
    await expect(friends.countPendingOutgoing(ALICE)).resolves.toBe(1);
  });

  it('looks up either ordering of the same pair without matching requests to other people', async () => {
    const { friends } = setup();
    await friends.create(ALICE, CAROL);
    await friends.create(CAROL, BOB);
    await expect(friends.findBetween(ALICE, BOB)).resolves.toBeNull();

    const request = await friends.create(BOB, ALICE);
    await expect(friends.findBetween(BOB, ALICE)).resolves.toEqual(request);
    await expect(friends.findBetween(ALICE, BOB)).resolves.toEqual(request);
  });

  it('finds a request only for its recipient and its exact id', async () => {
    const { friends } = setup();
    const request = await friends.create(ALICE, BOB);
    const other = await friends.create(ALICE, CAROL);

    await expect(friends.findIncoming(request.id, BOB)).resolves.toEqual(request);
    await expect(friends.findIncoming(request.id, ALICE)).resolves.toBeNull();
    await expect(friends.findIncoming(other.id, BOB)).resolves.toBeNull();
  });

  it.each(['sender', 'recipient'] as const)('lets the %s remove only the selected friendship', async (role) => {
    const { friends } = setup();
    const request = await friends.create(ALICE, BOB);
    const other = await friends.create(ALICE, CAROL);

    await friends.remove(request.id, CAROL);
    await expect(friends.findBetween(ALICE, BOB)).resolves.toEqual(request);
    await friends.remove(request.id, role === 'sender' ? ALICE : BOB);
    await expect(friends.findBetween(ALICE, BOB)).resolves.toBeNull();
    await expect(friends.findBetween(ALICE, CAROL)).resolves.toEqual(other);
  });

  it('reports unavailable storage and failed writes instead of returning success', async () => {
    const unavailable = createFriendsService({ client: () => null });
    await expect(unavailable.listAccepted(ALICE)).rejects.toBeInstanceOf(ServiceUnavailableError);

    const { db, friends } = setup();
    const request = await friends.create(ALICE, BOB);
    await expect(friends.create(ALICE, BOB)).rejects.toThrow('friendships insert failed');
    db.failDeleteOn('friendships');
    await expect(friends.remove(request.id, ALICE)).rejects.toThrow('friendships delete failed');
    await expect(friends.findBetween(ALICE, BOB)).resolves.toEqual(request);
  });
});
