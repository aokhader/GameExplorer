// REST authentication: a Supabase access token as `Authorization: Bearer`.
// Ported from apps/api/src/middleware/auth.ts.
import type { MiddlewareHandler } from 'hono';
import type { JWTPayload } from 'jose';
import type { AppEnv } from '../deps';
import { MisconfiguredError } from '../util/verifyToken';

/**
 * When the session behind a token last signed in, in Unix seconds, or null if
 * the token does not say.
 *
 * Supabase lists each way the session authenticated in the `amr` claim, with a
 * timestamp, and keeps those timestamps when it refreshes the token. So unlike
 * `iat`, which is renewed every hour, this is the moment someone last proved
 * who they were.
 */
export function signedInAt(payload: JWTPayload): number | null {
  const amr = (payload as { amr?: unknown }).amr;
  if (!Array.isArray(amr)) return null;
  const times = amr
    .map((entry) => (entry && typeof entry === 'object' ? (entry as { timestamp?: unknown }).timestamp : undefined))
    .filter((t): t is number => typeof t === 'number' && Number.isFinite(t));
  return times.length > 0 ? Math.max(...times) : null;
}

export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const deps = c.get('deps');
  const authHeader = c.req.header('authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return c.json({ error: 'Authentication required' }, 401);
  }

  let payload: JWTPayload;
  try {
    payload = await deps.verifyToken(authHeader.slice(7));
  } catch (err) {
    if (err instanceof MisconfiguredError) return c.json({ error: 'Server misconfiguration' }, 500);
    return c.json({ error: 'Invalid or expired token' }, 401);
  }

  // A deleted account's tokens still verify until they expire (GX-16). Its
  // PlayerSession object remembers the deletion; a failure to ask is a 503
  // (ServiceUnavailableError), never a pass.
  if (!payload.sub || (await deps.sessions.isRevoked(payload.sub))) {
    return c.json({ error: 'Invalid or expired token' }, 401);
  }

  c.set('userId', payload.sub);
  c.set('signedInAt', signedInAt(payload));
  await next();
};
