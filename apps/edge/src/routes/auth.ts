// /api/auth: sign-in by username or email, and the username endpoints.
// Ported from apps/api/src/routes/auth.routes.ts and controllers/auth.controller.ts.
import { Hono, type Context } from 'hono';
import type { AppEnv } from '../deps';
import { requireAuth } from '../http/auth';
import { limit } from '../http/limits';
import { readBody } from '../http/validate';

/** Bound the inputs before they reach Supabase — these are unauthenticated. */
const MAX_IDENTIFIER_LENGTH = 320; // longest legal email address
const MAX_PASSWORD_LENGTH = 72; // bcrypt's ceiling
/**
 * A protocol bound, not the username rule: anything from 21 to 64 characters
 * still gets a proper `invalid-format` answer from the service. This only stops
 * an unauthenticated caller shipping kilobytes into the validator.
 */
export const MAX_USERNAME_QUERY_LENGTH = 64;

/** The username, or null if it is not one short string. */
function usernameInput(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.length === 0 || value.length > MAX_USERNAME_QUERY_LENGTH) return null;
  return value;
}

/**
 * A query parameter given exactly once. Express (qs) turned `?a=1&a=2` into an
 * array and `?a[]=1` / `?a[x]=1` into an array or object, all of which these
 * routes refused; here they arrive as a repeat or as a different key, and are
 * refused the same way.
 */
function singleQuery(c: Context<AppEnv>, name: string): string | undefined {
  const values = c.req.queries(name);
  return values && values.length === 1 ? values[0] : undefined;
}

/**
 * POST /api/auth/login — sign in with a username OR an email.
 *
 * Unauthenticated by design (it is what produces the session). Every failure
 * returns the same 401 so the response can't be used to test whether a
 * username or email is registered.
 */
async function login(c: Context<AppEnv>) {
  const raw = await readBody(c);
  if (!raw.ok) return c.json({ error: 'Invalid request' }, 400);
  const { identifier, password } = raw.body as { identifier?: unknown; password?: unknown };

  if (
    typeof identifier !== 'string' ||
    typeof password !== 'string' ||
    identifier.trim().length === 0 ||
    password.length === 0 ||
    identifier.length > MAX_IDENTIFIER_LENGTH ||
    password.length > MAX_PASSWORD_LENGTH
  ) {
    return c.json({ error: 'Username or email and password are required' }, 400);
  }

  const result = await c.get('deps').auth.loginWithIdentifier(identifier.trim(), password);

  if (!result.ok) {
    if (result.reason === 'unavailable') return c.json({ error: 'Sign-in is temporarily unavailable' }, 503);
    return c.json({ error: 'Invalid username or password' }, 401);
  }

  return c.json({ session: result.session });
}

/**
 * GET /api/auth/username-available?username=X[&fresh=1] — is this name free?
 *
 * Unauthenticated: the sign-up form asks before an account exists. Protocol
 * failures are `{ error }` with a status; product answers are always
 * `200 { available, reason }`. The reason is a code, never a sentence — the
 * words live in packages/shared so both platforms say the same thing.
 *
 * `fresh=1` skips the username Bloom filter and asks the database. The form
 * sends it when rechecking after a failed sign-up, where a name taken seconds
 * ago must not read as free. Same route, same limiter: no extra headroom.
 */
async function checkUsername(c: Context<AppEnv>) {
  const username = usernameInput(singleQuery(c, 'username'));
  if (username === null) return c.json({ error: 'A username is required' }, 400);
  // Exactly the string '1', given once. Anything else is simply not fresh.
  const fresh = singleQuery(c, 'fresh') === '1';

  const result = await c.get('deps').usernames.check(username, { fresh });

  // An answer that goes stale in seconds must never be served from a cache.
  c.header('Cache-Control', 'no-store');
  if (!result.ok) return c.json({ error: 'Username check is temporarily unavailable' }, 503);
  return c.json({ available: result.available, reason: result.reason });
}

/**
 * POST /api/auth/username — claim a username for the signed-in user, once.
 *
 * Product answers are `200 { claimed, reason }`, including `already-chosen`,
 * which a client treats as done (a second tab, a double tap) rather than as
 * a failure.
 */
async function claimUsername(c: Context<AppEnv>) {
  const raw = await readBody(c);
  if (!raw.ok) return c.json({ error: 'Invalid request' }, 400);
  const username = usernameInput((raw.body as { username?: unknown }).username);
  const userId = c.get('userId');
  if (username === null || !userId) return c.json({ error: 'A username is required' }, 400);

  const result = await c.get('deps').usernames.claim(userId, username);

  if (!result.ok) return c.json({ error: 'Choosing a username is temporarily unavailable' }, 503);
  return c.json(result.claimed ? { claimed: true, reason: 'ok' } : { claimed: false, reason: result.reason });
}

export function authRoutes(): Hono<AppEnv> {
  const router = new Hono<AppEnv>();

  // No requireAuth — this endpoint is what mints the session. The auth limiter
  // is the only thing standing between it and password guessing.
  router.post('/login', limit('auth'), login);

  // No requireAuth — the sign-up form asks before an account exists. Its own
  // limiter, never `auth`: see LIMITERS.usernameCheck.
  router.get('/username-available', limit('usernameCheck'), checkUsername);

  // The limiter runs before requireAuth so unauthenticated floods are counted too.
  router.post('/username', limit('strict'), requireAuth, claimUsername);

  return router;
}
