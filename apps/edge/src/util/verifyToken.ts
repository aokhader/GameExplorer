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

/** Supabase's published keys, one cached set per isolate. */
export function supabaseKeys(supabaseUrl: string): JWTVerifyGetKey {
  const url = `${supabaseUrl.replace(/\/+$/, '')}/auth/v1/.well-known/jwks.json`;
  if (remote?.url !== url) remote = { url, keys: createRemoteJWKSet(new URL(url)) };
  return remote.keys;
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
  if (!env.SUPABASE_URL) {
    return async () => {
      throw new MisconfiguredError('SUPABASE_URL is not set');
    };
  }
  return verifierFor(supabaseKeys(env.SUPABASE_URL));
}
