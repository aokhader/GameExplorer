// A block holds in matchmaking for as long as either player's block stands.
//
// Matchmaking reads blocks from a Redis set cached when a player joins the
// queue, and block/unblock update that set. Two updates were wrong:
//   - an unblock dropped the pair from both sets even when the other player's
//     own block still stood (CodeRabbit, PR #22);
//   - a block skipped a player with no cached set, and a queued player with no
//     blocks has none. Block an opponent who has already requeued, requeue
//     yourself, and you could be matched with them again.
//
// The real block and matchmaking services run over in-memory Supabase and Redis.
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../config/supabase', async () => {
  const { createSupabaseFakeModule } = await import('../../__tests__/helpers/supabase-fake');
  return createSupabaseFakeModule();
});
vi.mock('../../config/redis', async () => {
  const { createRedisFakeModule } = await import('../../__tests__/helpers/redis-fake');
  return createRedisFakeModule();
});

import * as supabaseModule from '../../config/supabase';
import { redis } from '../../config/redis';
import { blockService } from '../block.service';
import { matchmakingService } from '../matchmaking.service';

const fake = supabaseModule as unknown as {
  __tables: Record<string, Array<Record<string, unknown>>>;
  __failSelectOn(table: string): void;
  __reset(): void;
};

const ME   = 'aaaaaaaa-1111-4111-8111-111111111111';
const THEM = 'bbbbbbbb-2222-4222-8222-222222222222';

/** What the join_queue handler does: cache the block set, then queue. */
async function joinQueue(userId: string) {
  await blockService.cacheBlockSet(userId);
  await matchmakingService.addToQueue({
    userId, username: userId, rating: 1200,
    gameType: 'chess', timeControl: 'blitz', rated: true, joinedAt: Date.now(),
  });
}

function seedBlock(blockerId: string, blockedId: string) {
  fake.__tables.user_blocks.push({ blocker_id: blockerId, blocked_id: blockedId });
}

async function matched() {
  return (await matchmakingService.scanForPairs()).length === 1;
}

beforeEach(async () => {
  vi.restoreAllMocks();
  fake.__reset();
  await redis.flushall();
});

describe('unblocking while queued', () => {
  it('keeps the pair apart while the other player still blocks', async () => {
    seedBlock(ME, THEM);
    seedBlock(THEM, ME);
    await joinQueue(ME);
    await joinQueue(THEM);

    await blockService.unblock(ME, THEM);

    expect(fake.__tables.user_blocks).toEqual([{ blocker_id: THEM, blocked_id: ME }]);
    expect(await matched()).toBe(false);
  });

  it('lets the pair match once both have unblocked', async () => {
    seedBlock(ME, THEM);
    seedBlock(THEM, ME);
    await joinQueue(ME);
    await joinQueue(THEM);

    await blockService.unblock(ME, THEM);
    await blockService.unblock(THEM, ME);

    expect(await matched()).toBe(true);
  });

  it('lets the pair match when the block was one-way', async () => {
    seedBlock(ME, THEM);
    await joinQueue(ME);
    await joinQueue(THEM);

    await blockService.unblock(ME, THEM);

    expect(await matched()).toBe(true);
  });

  it('keeps the pair apart when the other direction cannot be checked', async () => {
    seedBlock(ME, THEM);
    seedBlock(THEM, ME);
    await joinQueue(ME);
    await joinQueue(THEM);

    fake.__failSelectOn('user_blocks');
    await blockService.unblock(ME, THEM);

    expect(await matched()).toBe(false);
  });
});

describe('blocking a player who has no cached block set', () => {
  it('keeps the pair apart when they had requeued before the block', async () => {
    await joinQueue(THEM);
    await blockService.block(ME, THEM);
    await joinQueue(ME);

    expect(await matched()).toBe(false);
  });

  it('keeps the pair apart when both were already queued', async () => {
    await joinQueue(ME);
    await joinQueue(THEM);
    await blockService.block(ME, THEM);

    expect(await matched()).toBe(false);
  });

  it('holds again after an unblock emptied both sets', async () => {
    seedBlock(ME, THEM);
    await joinQueue(ME);
    await joinQueue(THEM);

    await blockService.unblock(ME, THEM);
    await blockService.block(ME, THEM);

    expect(await matched()).toBe(false);
  });

  it('gives every set it creates an expiry', async () => {
    const expire = vi.spyOn(redis, 'expire');
    await blockService.block(ME, THEM);

    expect(expire).toHaveBeenCalledWith(`blockset:${ME}`, 3600);
    expect(expire).toHaveBeenCalledWith(`blockset:${THEM}`, 3600);
  });
});
