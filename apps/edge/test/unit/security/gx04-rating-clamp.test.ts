// Security audit v2, Wave 2 — GX-04, the shared rating: the server clamps every
// rating it reads before it prices a game.
// Ported from the first describe of
// apps/api/src/__tests__/security/wave2-rating-split.test.ts. Its other two
// describes grep the client source trees and are not about the server, so they
// stay with apps/api until Phase 10 moves them.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RATING_BOUNDS } from '@gameexplorer/shared/utils/rating';
import { createPersistenceService } from '../../../src/services/persistence';
import { createSupabaseFake } from '../../helpers/supabase-fake';

const fake = createSupabaseFake();
const persistenceService = createPersistenceService({ client: () => fake.admin, log: { error: vi.fn() } });

beforeEach(() => fake.reset());

function seed(userId: string, row: Record<string, unknown>) {
  fake.tables.user_ratings.push({
    user_id: userId,
    game_type: 'chess',
    games_played: 10,
    wins: 5,
    losses: 5,
    draws: 0,
    peak_rating: 1200,
    updated_at: '2026-09-24T00:00:00Z',
    ...row,
  });
}

describe('GX-04 · the server never prices a game with an out-of-range rating', () => {
  // Defence in depth behind the lockdown: whoever wrote the row — a client before
  // PART 3 ran, a future bug, a hand edit — it is clamped on the way in.
  it.each([
    ['a forged ceiling', 99_999, RATING_BOUNDS.max],
    ['a forged floor', -50, RATING_BOUNDS.min],
    ['a fraction', 1234.6, 1235],
    ['an honest value', 1480, 1480],
  ])('%s (%s) reads as %s', async (_label, stored, expected) => {
    seed('p1', { rating: stored });
    expect(await persistenceService.getRating('p1', 'chess')).toBe(expected);
  });

  it('a non-number reads as the default rather than poisoning the arithmetic', async () => {
    seed('p1', { rating: 'NaN' });
    expect(await persistenceService.getRating('p1', 'chess')).toBe(1200);
  });

  it('a missing row reads as the default', async () => {
    expect(await persistenceService.getRating('nobody', 'chess')).toBe(1200);
  });

  it('a forged games_played cannot go negative (the K-factor input)', async () => {
    seed('p1', { rating: 1200, games_played: -7 });
    expect(await persistenceService.getGamesPlayed('p1', 'chess')).toBe(0);
  });

  it('writes stay inside the bounds the database CHECK enforces', async () => {
    // A peak forged before the lockdown must not make every later server write
    // violate `user_ratings_bounds` and silently drop the result.
    seed('p1', { rating: 1300, peak_rating: 50_000 });
    await persistenceService.upsertRating('p1', 'chess', 1316, 'win');
    const row = fake.tables.user_ratings.find((r) => r.user_id === 'p1')!;
    expect(row.rating).toBe(1316);
    expect(row.peak_rating).toBe(RATING_BOUNDS.max);
    expect(row.games_played).toBe(11);
  });
});
