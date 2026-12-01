// Everything a route needs, behind one interface, built from the Worker's env.
//
// The routes never touch a binding or a Supabase client directly. In
// production `depsFromEnv` wires them to the Durable Objects, the Rate Limiting
// binding and PostgREST; a unit test hands `createApp` a factory of fakes and
// needs no `vi.mock` (plan, Testing: "Supabase goes through an injectable
// gateway").
import type { LimitDecision } from './core/rateWindow';
import type { Env } from './env';
import { corsPolicyFor, type CorsPolicy } from './http/cors';
import type { LimiterFamily } from './http/limits';
import { LIMITERS } from './http/limits';
import { createAccountService, type AccountService } from './services/account';
import { createAuthService, type AuthService } from './services/auth';
import { createBlockService, type BlockService } from './services/blocks';
import { ServiceUnavailableError } from './services/errors';
import { createFriendsService, type FriendsService } from './services/friends';
import { noGames, noNotify, noPresence, type GameDirectory, type NotifyService, type PresenceService } from './services/games';
import { supabaseFromEnv } from './services/supabase';
import type { AvailabilityResult, ClaimResult } from './services/username';
import { logger, setLogLevel, type Logger } from './util/logger';
import { verifierFromEnv, type TokenVerifier } from './util/verifyToken';

/** The exact limiters (RateLimiter Durable Object). */
export interface LimiterPort {
  hit(family: LimiterFamily, key: string): Promise<LimitDecision>;
}

/** Revocation of a deleted account's tokens (PlayerSession Durable Object, GX-16). */
export interface SessionPort {
  isRevoked(userId: string): Promise<boolean>;
  /** Returns the revocation's id, for `lift`. */
  revoke(userId: string): Promise<string>;
  /** Undoes that one revocation; any other for the same user stays. */
  lift(userId: string, revocation: string): Promise<void>;
}

/** Username availability and claims (UsernameFilter Durable Object). */
export interface UsernamePort {
  check(name: string, options: { fresh: boolean }): Promise<AvailabilityResult>;
  claim(userId: string, name: string): Promise<ClaimResult>;
}

export interface Deps {
  now(): number;
  log: Logger;
  cors: CorsPolicy;
  verifyToken: TokenVerifier;
  /** The approximate per-address limit: true to let the request through. */
  apiLimit(key: string): Promise<boolean>;
  limiter: LimiterPort;
  sessions: SessionPort;
  usernames: UsernamePort;
  auth: Pick<AuthService, 'loginWithIdentifier'>;
  friends: FriendsService;
  blocks: Pick<BlockService, 'isBlockedBetween' | 'countBlocked' | 'listBlocked' | 'block' | 'unblock' | 'report'>;
  accounts: Pick<AccountService, 'deleteAccount'>;
  games: GameDirectory;
  presence: PresenceService;
  notify: NotifyService;
}

export type DepsFactory = (env: Env) => Deps;

/** Hono's typing for this app: the bindings, and what middleware leaves on the context. */
export interface AppEnv {
  Bindings: Env;
  Variables: {
    deps: Deps;
    /** Set by requireAuth. */
    userId: string;
    /** Set by requireAuth: when the session last signed in (Unix seconds), or null. */
    signedInAt: number | null;
    /** readBody's cache. */
    rawBody: { ok: true; body: unknown } | { ok: false };
    validParams: unknown;
    validBody: unknown;
  };
}

/** Wraps a Durable Object call so any failure is a 503, never a pass or a 500. */
async function viaObject<T>(what: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    throw new ServiceUnavailableError(`${what} failed`, { cause: err });
  }
}

const built = new WeakMap<Env, Deps>();

/** Production wiring. One set per env object, which Workers keep for the isolate's life. */
export const depsFromEnv: DepsFactory = (env) => {
  const existing = built.get(env);
  if (existing) return existing;

  setLogLevel(env.LOG_LEVEL);
  const supabase = () => supabaseFromEnv(env);
  const admin = () => supabase().admin;

  const session = (userId: string) => env.PLAYER_SESSION.get(env.PLAYER_SESSION.idFromName(userId));
  const usernameObject = () => env.USERNAME_FILTER.get(env.USERNAME_FILTER.idFromName('global'));

  const deps: Deps = {
    now: () => Date.now(),
    log: logger,
    cors: corsPolicyFor(env, logger),
    verifyToken: verifierFromEnv(env),
    async apiLimit(key) {
      const { success } = await env.API_LIMITER.limit({ key });
      return success;
    },
    limiter: {
      hit(family, key) {
        const { limit, windowMs } = LIMITERS[family];
        return viaObject('RateLimiter.hit', () =>
          env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(`${family}:${key}`)).hit(limit, windowMs),
        );
      },
    },
    sessions: {
      isRevoked: (userId) => viaObject('PlayerSession.isRevoked', () => session(userId).isRevoked()),
      revoke: (userId) => viaObject('PlayerSession.revoke', () => session(userId).revoke()),
      lift: (userId, revocation) => viaObject('PlayerSession.lift', () => session(userId).lift(revocation)),
    },
    usernames: {
      // A username check that cannot run answers "unavailable", which the route
      // turns into its own 503 message, as Render did when Supabase was down.
      async check(name, { fresh }) {
        try {
          return await usernameObject().check(name, fresh);
        } catch (err) {
          logger.error('UsernameFilter.check failed:', err);
          return { ok: false, reason: 'unavailable' };
        }
      },
      async claim(userId, name) {
        try {
          return await usernameObject().claim(userId, name);
        } catch (err) {
          logger.error('UsernameFilter.claim failed:', err);
          return { ok: false, reason: 'unavailable' };
        }
      },
    },
    auth: createAuthService({ admin, anon: () => supabase().anon, log: logger }),
    friends: createFriendsService({ client: admin }),
    blocks: createBlockService({ client: admin }),
    accounts: createAccountService({ client: admin, log: logger }),
    games: noGames,
    presence: noPresence,
    notify: noNotify,
  };
  built.set(env, deps);
  return deps;
};
