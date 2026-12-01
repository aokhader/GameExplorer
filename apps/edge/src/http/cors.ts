// The CORS origin policy, ported from apps/api/src/config/cors.ts. The lobby
// and game sockets (Phases 3-4) check Origin against the same policy, so REST
// and realtime must keep agreeing.
//
// Only what the operator names is allowed: the exact origins in CORS_ORIGIN,
// and anything CORS_ORIGIN_REGEX matches. Unlike Render, a *.vercel.app origin
// in CORS_ORIGIN no longer lets in every `<project>-<anything>.vercel.app`.
// Anyone can create a Vercel project whose name starts with ours, and its
// deployments matched that pattern (PR #19). Previews of this project are
// allowed only by naming them: an exact origin in CORS_ORIGIN, or a
// CORS_ORIGIN_REGEX the operator writes, for example one ending in this
// account's own Vercel scope suffix. A regex is the operator's call on how
// much it admits; an exact list admits nothing it does not name.
//
// API auth is a Bearer token carried in the Authorization header (and returned
// in the login response body), never a cookie, so CORS does not gate token
// theft here; a hostile page can't read another origin's localStorage
// regardless. The tight list is still the point of having a policy.
import type { Logger } from '../util/logger';

/** Split "a, b ,c" → ["a","b","c"], dropping blanks. */
function parseList(value: string | undefined, fallback: string): string[] {
  return (value ?? fallback)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export interface CorsConfig {
  CORS_ORIGIN?: string;
  CORS_ORIGIN_REGEX?: string;
}

export interface CorsPolicy {
  /** True for an origin we serve cross-origin. */
  isAllowedOrigin(origin: string): boolean;
  /**
   * The canonical public web origin, for links the server hands to clients
   * (invite links). CORS_ORIGIN is a *list*, so the first entry wins, which is
   * the production alias by convention.
   */
  publicWebUrl(): string;
  /**
   * For Hono's cors(): the origin to echo, or null to send no
   * Access-Control-Allow-Origin. A request with no Origin (curl, the native
   * apps, server to server) is served without one: CORS only governs browsers,
   * which always send it. A refused origin is not an error, just no header.
   */
  allowOrigin(origin: string): string | null;
}

export function createCorsPolicy(config: CorsConfig, log?: Pick<Logger, 'error' | 'warn'>): CorsPolicy {
  const exact = new Set(parseList(config.CORS_ORIGIN, 'http://localhost:3000'));
  const patterns: RegExp[] = [];

  // The one pattern: an explicit choice for what an exact list can't name
  // (this project's previews, custom domains, a staging host).
  const extra = config.CORS_ORIGIN_REGEX;
  if (extra) {
    try {
      patterns.push(new RegExp(extra, 'i'));
    } catch {
      log?.error(`Ignoring invalid CORS_ORIGIN_REGEX: ${extra}`);
    }
  }

  const isAllowedOrigin = (origin: string) => exact.has(origin) || patterns.some((re) => re.test(origin));

  return {
    isAllowedOrigin,
    publicWebUrl() {
      const fallback = 'http://localhost:3000';
      // parseList drops blanks, so CORS_ORIGIN="" or "," yields an empty list.
      const [first = fallback] = parseList(config.CORS_ORIGIN, fallback);
      return first.replace(/\/+$/, '');
    },
    allowOrigin(origin) {
      if (!origin) return null;
      if (isAllowedOrigin(origin)) return origin;
      log?.warn(`CORS: blocked origin ${origin}`);
      return null;
    },
  };
}

let memo: { key: string; policy: CorsPolicy } | null = null;

/** One policy per isolate, rebuilt only if the configuration changes. */
export function corsPolicyFor(config: CorsConfig, log?: Pick<Logger, 'error' | 'warn'>): CorsPolicy {
  const key = `${config.CORS_ORIGIN ?? ''}\n${config.CORS_ORIGIN_REGEX ?? ''}`;
  if (memo?.key !== key) memo = { key, policy: createCorsPolicy(config, log) };
  return memo.policy;
}
