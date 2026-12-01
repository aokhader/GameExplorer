// Real ES256 access tokens, signed in the test against a local key pair and
// verified by the Worker's own verifier — the plan's replacement for Render's
// `valid:<userId>` shortcut. Runs on Node and in workerd alike.
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, importJWK, type JWK } from 'jose';
import { verifierFor, type TokenVerifier } from '../../src/util/verifyToken';

export const TEST_KID = 'edge-test';

export interface TokenClaims {
  /** Seconds from now; negative for an expired token. Default one hour. */
  expiresIn?: number;
  /** Seconds since the session's last sign-in, written into `amr`; omit for no `amr`. */
  signedInAgo?: number;
  /** Extra claims, as Supabase's tokens carry them. */
  extra?: Record<string, unknown>;
}

export interface TestSigner {
  /** The verifier the Worker would build from this key set. */
  verify: TokenVerifier;
  /** The public JWKS, as JSON text (the TEST_JWKS binding). */
  jwksJson: string;
  sign(userId: string, claims?: TokenClaims): Promise<string>;
}

async function signerFrom(privateKey: CryptoKey, jwksJson: string): Promise<TestSigner> {
  const verify = verifierFor(createLocalJWKSet(JSON.parse(jwksJson)));
  return {
    verify,
    jwksJson,
    async sign(userId, claims = {}) {
      const now = Math.floor(Date.now() / 1000);
      const payload: Record<string, unknown> = { role: 'authenticated', ...claims.extra };
      if (claims.signedInAgo !== undefined) {
        payload.amr = [{ method: 'password', timestamp: now - claims.signedInAgo }];
      }
      return new SignJWT(payload)
        .setProtectedHeader({ alg: 'ES256', kid: TEST_KID })
        .setSubject(userId)
        .setIssuedAt(now - 5)
        .setExpirationTime(now + (claims.expiresIn ?? 3600))
        .sign(privateKey);
    },
  };
}

/** A fresh key pair (unit tests). */
export async function createSigner(): Promise<TestSigner> {
  const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid: TEST_KID, alg: 'ES256', use: 'sig' };
  return signerFrom(privateKey, JSON.stringify({ keys: [jwk] }));
}

/** The key pair vitest.config.ts made for this run (workers tests). */
export async function signerFromBindings(privateJwk: string, jwksJson: string): Promise<TestSigner> {
  const key = (await importJWK(JSON.parse(privateJwk) as JWK, 'ES256')) as CryptoKey;
  return signerFrom(key, jwksJson);
}

/** A token signed by a key the Worker has never seen. */
export async function foreignToken(userId: string): Promise<string> {
  return (await createSigner()).sign(userId);
}
