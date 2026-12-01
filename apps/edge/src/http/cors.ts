// The CORS origin policy, ported from apps/api/src/config/cors.ts. The lobby
// and game sockets (Phases 3-4) check Origin against the same policy, so REST
// and realtime must keep agreeing.
//
// The problem this solves: CORS_ORIGIN is a single production alias
// (https://game-explorer-site.vercel.app), but every Vercel *preview*
// deployment gets its own hostname
// (https://game-explorer-site-<hash>-<team>.vercel.app). A single exact origin
// therefore rejects every preview — which is where App Store review testing and
// pre-release checks happen. So we allow exact matches from CORS_ORIGIN AND, for
// any *.vercel.app origin named there, that project's preview deployments.
//
// Why this is safe: API auth is a Bearer token carried in the Authorization
// header (and returned in the login response body), never a cookie. CORS does
// not gate token theft here — a hostile page can't read another origin's
// localStorage regardless. Restricting to *this project's* preview subdomains
// (not all of vercel.app) keeps the surface tight without blocking previews.
import type { Logger } from '../util/logger';

/** Split "a, b ,c" → ["a","b","c"], dropping blanks. */
function parseList(value: string | undefined, fallback: string): string[] {
  return (value ?? fallback)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Escape a string for safe interpolation into a RegExp. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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

  for (const origin of exact) {
    // Production alias like https://game-explorer-site.vercel.app → allow
    // https://game-explorer-site-<anything>.vercel.app (preview builds).
    const match = /^https:\/\/([a-z0-9-]+)\.vercel\.app$/i.exec(origin);
    if (match) {
      patterns.push(new RegExp(`^https://${escapeRegExp(match[1])}-[a-z0-9-]+\\.vercel\\.app$`, 'i'));
    }
  }

  // Optional explicit escape hatch for anything the derivation above misses
  // (custom domains, a staging host, etc.).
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
