import type { PlayerSession } from './do/PlayerSession';
import type { RateLimiter } from './do/RateLimiter';
import type { UsernameFilter } from './do/UsernameFilter';

/**
 * The Worker's bindings. Vars come from wrangler.jsonc; the optional strings
 * below them are secrets (`wrangler secret put`) or, locally, `.dev.vars`.
 * Every secret is optional here because a missing one must degrade the way
 * it did on Render (a 500 or 503 naming nothing), never crash the isolate.
 */
export interface Env {
  RATE_LIMITER: DurableObjectNamespace<RateLimiter>;
  USERNAME_FILTER: DurableObjectNamespace<UsernameFilter>;
  PLAYER_SESSION: DurableObjectNamespace<PlayerSession>;
  /** The approximate per-address REST limit (Rate Limiting binding). */
  API_LIMITER: RateLimit;

  /** 'development' | 'test' | 'staging' | 'production'. */
  ENVIRONMENT: string;
  LOG_LEVEL?: string;
  /** 'off' sends every username check to the database. */
  USERNAME_FILTER_MODE?: string;

  /** The project URL alone, https://<ref>.supabase.co; util/supabaseUrl.ts refuses anything more. */
  SUPABASE_URL?: string;
  /** sb_secret_... (or a legacy service_role JWT). Bypasses RLS. */
  SUPABASE_SECRET_KEY?: string;
  /** The public key the apps embed; runs the password grant for username sign-in. */
  SUPABASE_ANON_KEY?: string;
  /** Comma-separated browser origins, each matched exactly. Web previews need CORS_ORIGIN_REGEX. */
  CORS_ORIGIN?: string;
  /** One more origin pattern, case-insensitive and unanchored: anchor it with ^ and $. */
  CORS_ORIGIN_REGEX?: string;

  /**
   * Tests only, and honoured only when ENVIRONMENT is 'test': a local JWKS
   * the test signs tokens against, in place of Supabase's published keys.
   */
  TEST_JWKS?: string;
}
