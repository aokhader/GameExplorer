// Where the game REST routes and account deletion find live games.
//
// On the edge a live game is a GameRoom Durable Object (Phase 3), found through
// PlayerSession's active-game claim and the LiveIndex (Phase 4). Until those
// exist the edge hosts no games, so the Phase 2 directory below is truthful:
// no active game, nothing live, no such game. The routes, their auth and their
// validation are final; Phase 4 swaps this directory for one backed by the
// Durable Objects without touching the routes.
import type { ClockSnapshot, GameType, TimeControl } from '@gameexplorer/shared/types/socket.types';

export interface ActiveGame {
  gameId: string;
  gameType: GameType;
  myColor: 'white' | 'black';
  opponent: { userId: string; username: string };
  status: string;
  timeControl: TimeControl;
  clocks: ClockSnapshot | null;
}

export interface GameSummary {
  gameId: string;
  gameType: GameType;
  status: string;
  timeControl: TimeControl;
  white: { userId: string; username: string; rating: number };
  black: { userId: string; username: string; rating: number };
}

/** One entry of the spectate list, as `GET /api/games/live` returns it. */
export type LiveGame = Record<string, unknown>;

export interface GameDirectory {
  /** The caller's own game in progress, or null. */
  activeFor(userId: string): Promise<ActiveGame | null>;
  /** Games in progress that anyone may spectate. */
  live(): Promise<LiveGame[]>;
  /** One game by id, or null if there is no such game. */
  get(gameId: string): Promise<GameSummary | null>;
}

/** Phase 2: the edge hosts no games yet. */
export const noGames: GameDirectory = {
  activeFor: async () => null,
  live: async () => [],
  get: async () => null,
};

/** Ends everything an account has in progress before it is deleted (GX-19). */
export interface PresenceService {
  end(userId: string): Promise<void>;
}

/**
 * Phase 2: nothing to end. Phase 4 fills this in, in the plan's order:
 * Matchmaker.leave, GameRoom.forfeit({deleted}), close the account's sockets
 * with 4003.
 */
export const noPresence: PresenceService = { end: async () => {} };

/** Tells a signed-in user about something that happened while they were away. */
export interface NotifyService {
  friendRequest(targetUserId: string, fromUserId: string): Promise<void>;
}

/** Phase 2: there are no lobby sockets to tell. Phase 4 calls PlayerSession(target).notify. */
export const noNotify: NotifyService = { friendRequest: async () => {} };
