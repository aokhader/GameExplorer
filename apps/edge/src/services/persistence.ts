// Server-authoritative persistence of multiplayer results to Supabase.
//
// `user_ratings` is the online Rating, and this service is its only writer: it
// writes with the service-role key, and clients hold no write grant on the
// table at all (security audit v2, GX-04 — `supabase-security-wave2.sql`).
// Bot and training games move a separate number, the Practice level in
// `practice_ratings`, which nothing here ever reads. Results are recorded for
// BOTH players regardless of whether their apps are still open.
//
// Ported from apps/api/src/services/persistence.service.ts. Nothing calls it
// yet: Phase 3's GameRoom reads ratings and usernames through it at match time,
// and its persist outbox falls back to `persistGameResult` while the
// `record_online_result` RPC is missing (PGRST202), as usernameLookup.ts does.
// The move list is serialized by the game's protocol adapter, which writes the
// same bytes Render's serializeMoves did (Phase 1's golden test).
import { getAdapter } from '@gameexplorer/protocol/adapters';
import { LIMITS } from '@gameexplorer/shared/limits';
import { DEFAULT_RATING, clampRating, type GameOutcome } from '@gameexplorer/shared/utils/rating';
import type { EndReason, GameResult, GameType } from '@gameexplorer/shared/types/socket.types';
import type { Logger } from '../util/logger';
import type { AdminClient } from './supabase';

/** Shown to an opponent when a player's profile name can't be read. */
export const FALLBACK_USERNAME = 'Anonymous';

interface RatingRow {
  user_id: string;
  game_type: GameType;
  rating: number;
  games_played: number;
  wins: number;
  losses: number;
  draws: number;
  peak_rating: number;
  updated_at: string;
}

/** The parts of a finished game this service stores. */
export interface FinishedGame {
  gameType: GameType;
  whiteId: string;
  blackId: string;
  whiteUsername: string;
  blackUsername: string;
  /** The final engine state, or its JSON text (as Render stored it). */
  state: unknown;
}

function outcomeFor(result: GameResult, color: 'white' | 'black'): GameOutcome {
  if (result === 'draw') return 'draw';
  return (result === 'white_wins') === (color === 'white') ? 'win' : 'loss';
}

function parseState(state: unknown): unknown {
  if (typeof state !== 'string') return state ?? null;
  try {
    return JSON.parse(state);
  } catch {
    return null;
  }
}

export interface PersistenceServiceOptions {
  client: () => Pick<AdminClient, 'from'> | null;
  log: Pick<Logger, 'error'>;
  now?: () => number;
}

export function createPersistenceService({ client, log, now = Date.now }: PersistenceServiceOptions) {
  /** Oldest-first prune beyond LIMITS.GAMES_PER_TYPE per game type — mirrors packages/db, never throws. */
  async function pruneOldGames(userId: string, gameType: GameType): Promise<void> {
    const admin = client();
    if (!admin) return;
    try {
      const { data, error } = await admin
        .from('games')
        .select('id')
        .eq('user_id', userId)
        .eq('game_type', gameType)
        .order('created_at', { ascending: true });
      if (error || !data || data.length <= LIMITS.GAMES_PER_TYPE) return;
      const toDelete = (data as { id: string }[]).slice(0, data.length - LIMITS.GAMES_PER_TYPE).map((g) => g.id);
      await admin.from('games').delete().in('id', toDelete);
    } catch {
      // Non-critical — never let pruning break the persist flow
    }
  }

  const service = {
    /**
     * Current online Rating for matchmaking and scoring. Clamped into
     * `RATING_BOUNDS` on the way in: this number prices the *opponent's* Elo
     * change, so one bad row must never reach that arithmetic, whoever wrote it.
     */
    async getRating(userId: string, gameType: GameType): Promise<number> {
      const admin = client();
      if (!admin) return DEFAULT_RATING;
      try {
        const { data } = await admin
          .from('user_ratings')
          .select('rating')
          .eq('user_id', userId)
          .eq('game_type', gameType)
          .single();
        return data ? clampRating((data as { rating?: unknown }).rating) : DEFAULT_RATING;
      } catch {
        return DEFAULT_RATING;
      }
    },

    /**
     * Authoritative display name for a user, from the profiles table. Used so the
     * name shown to opponents/spectators can't be spoofed via a client payload.
     * Returns null when unavailable; callers then use FALLBACK_USERNAME. They
     * must not fall back to a name the client sent: that was unbounded, let a
     * player call themselves anything, and was the email's local part (GX-25).
     */
    async getUsername(userId: string): Promise<string | null> {
      const admin = client();
      if (!admin) return null;
      try {
        const { data } = await admin.from('profiles').select('username').eq('id', userId).single();
        return (data as { username?: string } | null)?.username ?? null;
      } catch {
        return null;
      }
    },

    /** Games played in a game type — drives the ELO K-factor. Server-side only. */
    async getGamesPlayed(userId: string, gameType: GameType): Promise<number> {
      const admin = client();
      if (!admin) return 0;
      try {
        const { data } = await admin
          .from('user_ratings')
          .select('games_played')
          .eq('user_id', userId)
          .eq('game_type', gameType)
          .single();
        const played = (data as { games_played?: number } | null)?.games_played;
        return typeof played === 'number' && Number.isFinite(played) ? Math.max(0, Math.floor(played)) : 0;
      } catch {
        return 0;
      }
    },

    async upsertRating(userId: string, gameType: GameType, newRating: number, outcome: GameOutcome): Promise<void> {
      const admin = client();
      if (!admin) return;
      const { data, error: readError } = await admin
        .from('user_ratings')
        .select('*')
        .eq('user_id', userId)
        .eq('game_type', gameType)
        .single();

      // PGRST116 is "no row": a first game, which starts from the defaults
      // below. Any other error is a failed read, and starting from the defaults
      // then would overwrite the player's real counters and peak.
      if (readError && readError.code !== 'PGRST116') {
        log.error(`Failed to read rating for ${userId}/${gameType}:`, readError);
        return;
      }

      const stamp = new Date(now()).toISOString();
      const current: RatingRow = (data as RatingRow | null) ?? {
        user_id: userId,
        game_type: gameType,
        rating: DEFAULT_RATING,
        games_played: 0,
        wins: 0,
        losses: 0,
        draws: 0,
        peak_rating: DEFAULT_RATING,
        updated_at: stamp,
      };

      const updated: RatingRow = {
        user_id: userId,
        game_type: gameType,
        rating: clampRating(newRating),
        games_played: current.games_played + 1,
        wins: current.wins + (outcome === 'win' ? 1 : 0),
        losses: current.losses + (outcome === 'loss' ? 1 : 0),
        draws: current.draws + (outcome === 'draw' ? 1 : 0),
        peak_rating: clampRating(Math.max(current.peak_rating, newRating)),
        updated_at: stamp,
      };

      const { error } = await admin.from('user_ratings').upsert(updated, { onConflict: 'user_id,game_type' });
      if (error) log.error(`Failed to upsert rating for ${userId}/${gameType}:`, error);
    },

    /**
     * Persists a finished multiplayer game for both players: rating upserts
     * (rated games only) and one `games` row per player.
     */
    async persistGameResult(opts: {
      session: FinishedGame;
      result: GameResult;
      reason: EndReason;
      rated: boolean;
      white: { ratingBefore: number; ratingAfter: number };
      black: { ratingBefore: number; ratingAfter: number };
    }): Promise<void> {
      const admin = client();
      if (!admin) return;
      const { session, result, reason, rated, white, black } = opts;

      const moves = getAdapter(session.gameType).serializeMoves(parseState(session.state) as never);
      const winnerColor: 'white' | 'black' | 'draw' =
        result === 'white_wins' ? 'white' : result === 'black_wins' ? 'black' : 'draw';

      const players = [
        { id: session.whiteId, color: 'white' as const, opponent: session.blackUsername, ratings: white },
        { id: session.blackId, color: 'black' as const, opponent: session.whiteUsername, ratings: black },
      ];

      if (rated) {
        await Promise.all(
          players.map((p) =>
            service.upsertRating(p.id, session.gameType, p.ratings.ratingAfter, outcomeFor(result, p.color)),
          ),
        );
      }

      const rows = players.map((p) => ({
        game_type: session.gameType,
        player_color: p.color,
        opponent: p.opponent,
        result: winnerColor,
        end_reason: reason,
        user_id: p.id,
        mode: rated ? 'rated' : 'casual',
        ...(rated ? { rating_before: p.ratings.ratingBefore, rating_after: p.ratings.ratingAfter } : {}),
        moves,
      }));

      const { error } = await admin.from('games').insert(rows);
      if (error) {
        log.error('Failed to save multiplayer game records:', error);
        return;
      }

      await Promise.all(players.map((p) => pruneOldGames(p.id, session.gameType)));
    },
  };
  return service;
}

export type PersistenceService = ReturnType<typeof createPersistenceService>;
