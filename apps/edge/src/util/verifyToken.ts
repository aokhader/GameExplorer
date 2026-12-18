// Supabase access tokens: ES256, verified against the project's published JWKS.
//
// Pinning `algorithms: ['ES256']` is required for security: it prevents an
// attacker from supplying a token signed with a different algorithm (e.g. an
// HS256 token whose HMAC secret is the public key — the classic algorithm-
// confusion attack).
//
// The key set is injectable. Production fetches Supabase's JWKS (jose caches
// it per isolate and refetches on rotation); the tests sign real ES256 tokens
// against a local JWKS instead of using a `valid:<id>` shortcut.
import {
  createLocalJWKSet,
  createRemoteJWKSet,
  jwtVerify,
  type JSONWebKeySet,
  type JWTPayload,
  type JWTVerifyGetKey,
} from 'jose';
import { logger } from './logger';
import { checkSupabaseUrl } from './supabaseUrl';

export type TokenVerifier = (token: string) => Promise<JWTPayload>;

/** The server cannot verify anything: a configuration error, not a bad token. */
export class MisconfiguredError extends Error {}

export function verifierFor(keys: JWTVerifyGetKey): TokenVerifier {
  return async (token) => {
    const { payload } = await jwtVerify(token, keys, { algorithms: ['ES256'] });
    return payload;
  };
}

let remote: { url: string; keys: JWTVerifyGetKey } | null = null;
let local: { json: string; keys: JWTVerifyGetKey } | null = null;

/**
 * Supabase's published keys, one cached set per isolate. Takes the origin
 * `checkSupabaseUrl` returns, never the raw setting: jose fetches whatever URL
 * it is given, plain http to any host included.
 */
function supabaseKeys(origin: string): JWTVerifyGetKey {
  const url = `${origin}/auth/v1/.well-known/jwks.json`;
  if (remote?.url !== url) remote = { url, keys: createRemoteJWKSet(new URL(url)) };
  return remote.keys;
}

function refuse(reason: string): TokenVerifier {
  return async () => {
    throw new MisconfiguredError(reason);
  };
}

/** A JWKS given as JSON text (tests). */
export function localKeys(jwksJson: string): JWTVerifyGetKey {
  if (local?.json !== jwksJson) {
    local = { json: jwksJson, keys: createLocalJWKSet(JSON.parse(jwksJson) as JSONWebKeySet) };
  }
  return local.keys;
}

export function verifierFromEnv(env: {
  ENVIRONMENT: string;
  SUPABASE_URL?: string;
  TEST_JWKS?: string;
}): TokenVerifier {
  // The test key set is honoured in the test environment only, so a stray
  // TEST_JWKS on a deployed Worker can never replace Supabase's keys.
  if (env.ENVIRONMENT === 'test' && env.TEST_JWKS) return verifierFor(localKeys(env.TEST_JWKS));
  if (!env.SUPABASE_URL) return refuse('SUPABASE_URL is not set');
  const { url, problem } = checkSupabaseUrl(env.SUPABASE_URL);
  if (problem) {
    // Once per isolate: the Worker builds its verifier once (deps.ts). The
    // Supabase clients log the same problem in their own words when a route
    // first needs one.
    logger.error(
      `SUPABASE_URL ${problem}; set it to the project URL alone, https://<ref>.supabase.co. No token can be checked, so signed-in routes answer 500`,
    );
    return refuse(`SUPABASE_URL ${problem}`);
  }
  return verifierFor(supabaseKeys(url));
}
