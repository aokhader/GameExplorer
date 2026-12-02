// The REST app on Node, wired to fakes: the real routes, middleware, services
// and token verification, with the Supabase fake behind the services and
// in-memory stand-ins for the three Durable Objects and the limiter binding.
import { vi } from 'vitest';
import { createApp } from '../../src/app';
import { takeHit, type RateWindow } from '../../src/core/rateWindow';
import type { Deps } from '../../src/deps';
import type { Env } from '../../src/env';
import { createCorsPolicy } from '../../src/http/cors';
import { LIMITERS, type LimiterFamily } from '../../src/http/limits';
import { createAccountService } from '../../src/services/account';
import { createAuthService } from '../../src/services/auth';
import { createBlockService } from '../../src/services/blocks';
import { createFriendsService } from '../../src/services/friends';
import { noGames, noNotify, noPresence } from '../../src/services/games';
import { createUsernameService } from '../../src/services/username';
import { createSupabaseFake, type SupabaseFake } from './supabase-fake';
import { createSigner, type TestSigner } from './tokens';

export const PROD_ORIGIN = 'https://game-explorer-site.vercel.app';

/** A logger that records instead of printing. */
export function silentLogger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

export interface Harness {
  app: ReturnType<typeof createApp>;
  deps: Deps;
  signer: TestSigner;
  supabase: SupabaseFake;
  /** Accounts whose tokens are refused (PlayerSession stand-in). */
  revoked: Set<string>;
  /** Every exact-limiter hit, in order. */
  limiterHits: { family: LimiterFamily; key: string }[];
  log: ReturnType<typeof silentLogger>;
  call(
    method: string,
    path: string,
    opts?: { token?: string; body?: unknown; rawBody?: string; headers?: Record<string, string> },
  ): Promise<{ status: number; body: unknown; headers: Headers }>;
}

/** A complete Deps over fakes; `overrides` replaces any part of it. */
export async function createHarness(overrides: (base: Deps) => Partial<Deps> = () => ({})): Promise<Harness> {
  const signer = await createSigner();
  const supabase = createSupabaseFake();
  const revoked = new Set<string>();
  /** Revocation id → user, for the session fake's `lift`. */
  const revocations = new Map<string, string>();
  let revocationCount = 0;
  const limiterHits: Harness['limiterHits'] = [];
  const windows = new Map<string, RateWindow | null>();
  const log = silentLogger();
  const admin = () => supabase.admin;

  // No filter: every check is a lookup, which is what the route tests want.
  const usernameService = createUsernameService({
    client: admin,
    filter: { check: () => 'not-ready', note: () => {}, add: () => {} },
    log,
  });

  const base: Deps = {
    now: () => Date.now(),
    log,
    cors: createCorsPolicy({ CORS_ORIGIN: PROD_ORIGIN }),
    verifyToken: signer.verify,
    apiLimit: async () => true,
    limiter: {
      async hit(family, key) {
        limiterHits.push({ family, key });
        const { limit, windowMs } = LIMITERS[family];
        const id = `${family}:${key}`;
        const result = takeHit(windows.get(id) ?? null, limit, windowMs, Date.now());
        windows.set(id, result.window);
        return result.decision;
      },
    },
    sessions: {
      isRevoked: async (userId) => revoked.has(userId),
      // Like PlayerSession: one id per revocation, and a lift undoes only its own.
      revoke: async (userId) => {
        const id = `revocation-${++revocationCount}`;
        revocations.set(id, userId);
        revoked.add(userId);
        return id;
      },
      lift: async (userId, id) => {
        if (revocations.get(id) !== userId) return;
        revocations.delete(id);
        if (![...revocations.values()].includes(userId)) revoked.delete(userId);
      },
    },
    usernames: {
      check: (name, { fresh }) => usernameService.checkAvailability(name, { fresh }),
      claim: (userId, name) => usernameService.claim(userId, name),
    },
    auth: createAuthService({ admin, anon: () => supabase.anon, log }),
    friends: createFriendsService({ client: admin }),
    blocks: createBlockService({ client: admin }),
    accounts: createAccountService({ client: admin, log }),
    games: noGames,
    presence: noPresence,
    notify: noNotify,
  };
  const deps: Deps = { ...base, ...overrides(base) };
  const app = createApp(() => deps);
  const env = { ENVIRONMENT: 'test' } as Env;

  return {
    app,
    deps,
    signer,
    supabase,
    revoked,
    limiterHits,
    log,
    async call(method, path, opts = {}) {
      const headers: Record<string, string> = { ...opts.headers };
      if (opts.token) headers.authorization = `Bearer ${opts.token}`;
      let body: string | undefined;
      if (opts.rawBody !== undefined) {
        body = opts.rawBody;
        headers['content-type'] ??= 'application/json';
      } else if (opts.body !== undefined) {
        body = JSON.stringify(opts.body);
        headers['content-type'] ??= 'application/json';
      }
      const res = await app.request(path, { method, headers, body, signal: AbortSignal.timeout(3000) }, env);
      return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
    },
  };
}
