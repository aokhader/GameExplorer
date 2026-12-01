// Free-tier caps in the services: game retention, report dedupe, block count.
// Ported from apps/api/src/services/__tests__/cost-caps.test.ts.
import { beforeEach, describe, expect, it } from 'vitest';
import { LIMITS } from '@gameexplorer/shared/limits';
import { createBlockService } from '../../src/services/blocks';
import { ServiceUnavailableError } from '../../src/services/errors';
import { RATING_WRITE_ATTEMPTS, createPersistenceService, type FinishedGame } from '../../src/services/persistence';
import { createSupabaseFake } from '../helpers/supabase-fake';

const fake = createSupabaseFake();
const persistenceService = createPersistenceService({ client: () => fake.admin });
const blockService = createBlockService({ client: () => fake.admin });

beforeEach(() => fake.reset());

function session(over: Partial<FinishedGame> = {}): FinishedGame {
  return {
    gameType: 'chess',
    whiteId: 'w',
    blackId: 'b',
    whiteUsername: 'White',
    blackUsername: 'Black',
    state: JSON.stringify({ moveHistory: [] }),
    ...over,
  };
}

function seedGames(userId: string, gameType: string, n: number, prefix: string) {
  for (let i = 0; i < n; i++) {
    fake.tables.games.push({
      id: `${prefix}${i}`,
      user_id: userId,
      game_type: gameType,
      // Old enough that any freshly-inserted row sorts as newest.
      created_at: `2026-01-01T00:00:${String(i).padStart(2, '0')}Z`,
    });
  }
}

// ── Per-game-type retention (LIMITS.GAMES_PER_TYPE) ──────────────────────────
describe('persistenceService game pruning', () => {
  it('keeps only the newest games per game type after a persist', async () => {
    seedGames('w', 'chess', LIMITS.GAMES_PER_TYPE, 'c'); // already at the cap
    seedGames('w', 'checkers', 3, 'k'); // other type untouched

    await persistenceService.persistGameResult({
      session: session(),
      result: 'white_wins',
      reason: 'checkmate',
      rated: false,
      white: { ratingBefore: 1200, ratingAfter: 1200 },
      black: { ratingBefore: 1200, ratingAfter: 1200 },
    });

    const of = (userId: string, type: string) =>
      fake.tables.games.filter((g) => g.user_id === userId && g.game_type === type);

    // The insert pushed w to cap+1 chess games; the oldest was pruned back down.
    expect(of('w', 'chess')).toHaveLength(LIMITS.GAMES_PER_TYPE);
    expect(of('w', 'chess').map((g) => g.id)).not.toContain('c0');
    // Checkers games and the opponent's single chess game are untouched.
    expect(of('w', 'checkers')).toHaveLength(3);
    expect(of('b', 'chess')).toHaveLength(1);
  });

  it('does not prune while under the cap', async () => {
    seedGames('w', 'chess', 2, 'c');
    await persistenceService.persistGameResult({
      session: session(),
      result: 'draw',
      reason: 'draw_agreement',
      rated: false,
      white: { ratingBefore: 1200, ratingAfter: 1200 },
      black: { ratingBefore: 1200, ratingAfter: 1200 },
    });
    expect(fake.tables.games.filter((g) => g.user_id === 'w')).toHaveLength(3);
  });
});

// ── Report dedupe + open-report cap ──────────────────────────────────────────
describe('blockService.report caps', () => {
  it('stores a report, then skips duplicates for the same open pair', async () => {
    await blockService.report({ reporterId: 'r', reportedId: 'x', reason: 'spam' });
    await blockService.report({ reporterId: 'r', reportedId: 'x', reason: 'harassment' });
    expect(fake.tables.user_reports).toHaveLength(1);
  });

  it('still accepts a new report when the earlier one for that pair is closed', async () => {
    fake.tables.user_reports.push({ reporter_id: 'r', reported_id: 'x', status: 'resolved' });
    await blockService.report({ reporterId: 'r', reportedId: 'x', reason: 'spam' });
    expect(fake.tables.user_reports).toHaveLength(2);
  });

  it('stops inserting once the reporter has MAX_OPEN_REPORTS open reports', async () => {
    for (let i = 0; i < LIMITS.MAX_OPEN_REPORTS; i++) {
      fake.tables.user_reports.push({ reporter_id: 'r', reported_id: `t${i}`, status: 'open' });
    }
    await blockService.report({ reporterId: 'r', reportedId: 'fresh-target', reason: 'spam' });
    expect(fake.tables.user_reports).toHaveLength(LIMITS.MAX_OPEN_REPORTS);
  });
});

// ── Block count (drives the MAX_BLOCKS cap in the route) ─────────────────────
describe('blockService.countBlocked', () => {
  it('counts only the blocker’s own rows', async () => {
    fake.tables.user_blocks.push({ blocker_id: 'r', blocked_id: 'a' });
    fake.tables.user_blocks.push({ blocker_id: 'r', blocked_id: 'b' });
    fake.tables.user_blocks.push({ blocker_id: 'other', blocked_id: 'r' });
    expect(await blockService.countBlocked('r')).toBe(2);
  });
});

describe('persistenceService result records', () => {
  const ratings = {
    white: { ratingBefore: 1200, ratingAfter: 1184 },
    black: { ratingBefore: 1200, ratingAfter: 1216 },
  };

  it('records a rated result and the same replay for both players with their own rating changes', async () => {
    const move = { from: 'e2', to: 'e4', piece: { type: 'pawn', color: 'white' } };
    await persistenceService.persistGameResult({
      session: session({ state: JSON.stringify({ moveHistory: [{ ...move, transient: true }] }) }),
      result: 'black_wins',
      reason: 'resign',
      rated: true,
      ...ratings,
    });

    const common = {
      game_type: 'chess', result: 'black', end_reason: 'resign', mode: 'rated',
    };
    expect(fake.tables.games).toHaveLength(2);
    expect(fake.tables.games).toEqual(expect.arrayContaining([
      expect.objectContaining({
        ...common, user_id: 'w', player_color: 'white', opponent: 'Black',
        rating_before: 1200, rating_after: 1184,
      }),
      expect.objectContaining({
        ...common, user_id: 'b', player_color: 'black', opponent: 'White',
        rating_before: 1200, rating_after: 1216,
      }),
    ]));
    for (const game of fake.tables.games) {
      expect(game.moves).toEqual([move]);
    }
    expect(fake.tables.user_ratings).toHaveLength(2);
    expect(fake.tables.user_ratings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        user_id: 'w', game_type: 'chess', rating: 1184, peak_rating: 1200, games_played: 1, wins: 0, losses: 1, draws: 0,
      }),
      expect.objectContaining({
        user_id: 'b', game_type: 'chess', rating: 1216, peak_rating: 1216, games_played: 1, wins: 1, losses: 0, draws: 0,
      }),
    ]));
  });

  it('preserves a casual draw for both players when saved state is unreadable, without changing ratings', async () => {
    await persistenceService.persistGameResult({
      session: session({ state: 'unreadable saved state' }),
      result: 'draw',
      reason: 'draw_agreement',
      rated: false,
      ...ratings,
    });

    expect(fake.tables.user_ratings).toEqual([]);
    expect(fake.tables.games.map((game) => game.user_id).sort()).toEqual(['b', 'w']);
    for (const game of fake.tables.games) {
      expect(game).toMatchObject({ result: 'draw', mode: 'casual', moves: [] });
      expect(game).not.toHaveProperty('rating_before');
      expect(game).not.toHaveProperty('rating_after');
    }
  });
});

describe('persistenceService.upsertRating', () => {
  const existing = {
    user_id: 'p1',
    game_type: 'chess',
    rating: 1400,
    games_played: 40,
    wins: 25,
    losses: 12,
    draws: 3,
    peak_rating: 1500,
    updated_at: '2026-11-01T00:00:00Z',
  };

  it('counts on from the stored row', async () => {
    fake.tables.user_ratings.push({ ...existing });
    await persistenceService.upsertRating('p1', 'chess', 1416, 'win');
    expect(fake.tables.user_ratings).toEqual([
      expect.objectContaining({ rating: 1416, games_played: 41, wins: 26, peak_rating: 1500 }),
    ]);
  });

  it('starts from the defaults only when there is no row yet', async () => {
    await persistenceService.upsertRating('p1', 'chess', 1216, 'win');
    expect(fake.tables.user_ratings).toEqual([expect.objectContaining({ games_played: 1, wins: 1 })]);
  });

  it('rejects and writes nothing when the read fails, rather than resetting the counters', async () => {
    fake.tables.user_ratings.push({ ...existing });
    fake.failOn('user_ratings', 'select');
    await expect(persistenceService.upsertRating('p1', 'chess', 1416, 'win')).rejects.toThrow(/Failed to read rating/);
    expect(fake.tables.user_ratings).toEqual([existing]);
  });

  it('rejects when the write fails', async () => {
    fake.tables.user_ratings.push({ ...existing });
    fake.failOn('user_ratings', 'update');
    await expect(persistenceService.upsertRating('p1', 'chess', 1416, 'win')).rejects.toThrow(/Failed to update rating/);
  });

  it('rejects without the secret key', async () => {
    const keyless = createPersistenceService({ client: () => null });
    await expect(keyless.upsertRating('p1', 'chess', 1416, 'win')).rejects.toBeInstanceOf(ServiceUnavailableError);
  });

  it('counts two results that land together, whichever writes first', async () => {
    fake.tables.user_ratings.push({ ...existing });
    // Both read 40 games before either writes.
    await Promise.all([
      persistenceService.upsertRating('p1', 'chess', 1416, 'win'),
      persistenceService.upsertRating('p1', 'chess', 1400, 'loss'),
    ]);
    expect(fake.tables.user_ratings).toEqual([
      expect.objectContaining({ games_played: 42, wins: 26, losses: 13, draws: 3 }),
    ]);
  });

  it('counts two first games that land together: the loser of the insert counts on from the winner', async () => {
    await Promise.all([
      persistenceService.upsertRating('p1', 'chess', 1216, 'win'),
      persistenceService.upsertRating('p1', 'chess', 1200, 'draw'),
    ]);
    expect(fake.tables.user_ratings).toEqual([expect.objectContaining({ games_played: 2, wins: 1, draws: 1 })]);
  });

  it(`gives up after ${RATING_WRITE_ATTEMPTS} writes that each lost the race`, async () => {
    fake.tables.user_ratings.push({ ...existing });
    // Another writer moves games_played between every read and write.
    const busy = {
      from: (table: string) => {
        const query = fake.admin.from(table);
        const update = query.update.bind(query);
        query.update = (values: Record<string, unknown>) => {
          const row = fake.tables.user_ratings[0];
          row.games_played = (row.games_played as number) + 1;
          return update(values);
        };
        return query;
      },
    };
    const racing = createPersistenceService({ client: () => busy as unknown as typeof fake.admin });
    await expect(racing.upsertRating('p1', 'chess', 1416, 'win')).rejects.toThrow(/changed under every one of 3 writes/);
    expect(fake.tables.user_ratings[0]).toMatchObject({ games_played: 40 + RATING_WRITE_ATTEMPTS, wins: 25 });
  });
});

describe('persistenceService.persistGameResult rejects when a write fails', () => {
  const game = {
    session: session(),
    result: 'white_wins' as const,
    reason: 'checkmate' as const,
    white: { ratingBefore: 1200, ratingAfter: 1216 },
    black: { ratingBefore: 1200, ratingAfter: 1184 },
  };

  it('a rating that was not written, and the game rows are not saved', async () => {
    fake.failOn('user_ratings', 'insert');
    await expect(persistenceService.persistGameResult({ ...game, rated: true })).rejects.toThrow(
      /Failed to create rating/,
    );
    expect(fake.tables.games).toEqual([]);
  });

  it('game rows that were not saved', async () => {
    fake.failOn('games', 'insert');
    await expect(persistenceService.persistGameResult({ ...game, rated: false })).rejects.toThrow(
      /Failed to save multiplayer game records/,
    );
  });

  it('without the secret key', async () => {
    const keyless = createPersistenceService({ client: () => null });
    await expect(keyless.persistGameResult({ ...game, rated: false })).rejects.toBeInstanceOf(ServiceUnavailableError);
  });
});
