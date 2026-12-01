// Username sign-in.
//
// Supabase Auth only authenticates by email — the password grant has no
// username option — so logging in with a username means resolving it to an
// email first. That resolution CANNOT happen in the browser or the app: the
// anon key ships inside both bundles, so a client-callable username → email
// lookup would let anyone enumerate usernames and harvest every user's email
// address. It runs here instead, behind the secret key, and the email is never
// returned to the caller — only the session that the password grant produced.
//
// Ported from apps/api/src/services/auth.service.ts. Runs in the Worker: it is
// three awaited fetches and no CPU to speak of.
import { USERNAME_PATTERN } from '@gameexplorer/shared/username';
import type { Logger } from '../util/logger';
import type { AdminClient, AnonClient, AuthSession } from './supabase';
import { profileIdsForUsername } from './usernameLookup';

export type { AuthSession };

export type LoginResult =
  | { ok: true; session: AuthSession }
  | { ok: false; reason: 'unavailable' | 'invalid' };

/** Anything containing an @ is treated as an email and skips the lookup. */
export function looksLikeEmail(identifier: string): boolean {
  return identifier.includes('@');
}

export interface AuthServiceOptions {
  admin: () => Pick<AdminClient, 'from' | 'rpc' | 'auth'> | null;
  anon: () => AnonClient | null;
  log: Pick<Logger, 'error'>;
}

/** A transport failure (0) or a server error: Supabase Auth did not judge the credentials. */
function isOutage(status: number | undefined): boolean {
  return status === 0 || (status !== undefined && status >= 500);
}

/** A username resolved to its account's email, or why it could not be. */
type Resolved = { email: string } | { refused: 'invalid' | 'unavailable' };

export function createAuthService({ admin: getAdmin, anon: getAnon, log }: AuthServiceOptions) {
  /**
   * Resolve a username to its account email. `invalid` when no single account
   * has it, which the caller reports exactly like a wrong password, so this
   * can't be used as an oracle. `unavailable` when the server cannot look
   * names up at all, which is a 503: a missing dependency is not a bad
   * credential.
   */
  async function emailForUsername(username: string): Promise<Resolved> {
    const admin = getAdmin();
    if (!admin) {
      log.error('Username login attempted but SUPABASE_SECRET_KEY is not configured');
      return { refused: 'unavailable' };
    }

    // No stored username can break the profiles_username_format CHECK, so a
    // name that does cannot belong to anyone — skip the lookup. Grammar only:
    // a reserved-but-grandfathered name must still be able to sign in.
    if (!USERNAME_PATTERN.test(username)) return { refused: 'invalid' };

    // At most two rows: usernames are unique case-insensitively
    // (profiles_username_lower_key, wave 1b), but refusing an ambiguous match
    // costs nothing if that index is ever lost. Two matches is ambiguous —
    // refuse rather than pick one.
    //
    // Deliberately NOT the username Bloom filter. Skipping the lookup for an
    // unknown name would make "no such user" answer faster than "wrong
    // password", and this endpoint promises the two look the same.
    const { data, error } = await profileIdsForUsername(admin, username);

    if (error) {
      // Every well-formed name reaches this lookup, taken or not, so its failing
      // says nothing about whether the account exists.
      log.error(`Username lookup failed: ${error.message}`);
      return { refused: 'unavailable' };
    }
    if (!data || data.length !== 1) return { refused: 'invalid' };

    const { data: userData, error: userError } = await admin.auth.admin.getUserById(data[0].id);
    if (userError || !userData.user?.email) {
      // A profile with no matching auth user means the two tables have drifted.
      // Still `invalid`, even for an error: only a name that exists gets this
      // far, so a 503 here would tell the caller that it does.
      if (userError) log.error(`getUserById failed during username login: ${userError.message}`);
      return { refused: 'invalid' };
    }

    return { email: userData.user.email };
  }

  return {
    /**
     * Sign in with either a username or an email in the same field. Callers get
     * one indistinguishable `invalid` for a bad username, a bad password, or an
     * ambiguous match, so this endpoint never confirms whether an account exists.
     */
    async loginWithIdentifier(identifier: string, password: string): Promise<LoginResult> {
      const anon = getAnon();
      if (!anon) {
        log.error('Username login attempted but SUPABASE_ANON_KEY is not configured');
        return { ok: false, reason: 'unavailable' };
      }

      // Email sign-in needs only the anon key; the secret key is for usernames.
      let email = identifier;
      if (!looksLikeEmail(identifier)) {
        const resolved = await emailForUsername(identifier);
        if ('refused' in resolved) return { ok: false, reason: resolved.refused };
        email = resolved.email;
      }

      const { data, error } = await anon.auth.signInWithPassword({ email, password });

      if (error || !data.session) {
        // Supabase Auth unreachable (status 0) or failing (5xx) is an outage,
        // not a wrong password, and an email sign-in says so. A username
        // sign-in does not: only a name that resolved reaches the grant, so a
        // 503 there would tell the caller that the account exists.
        if (error && isOutage(error.status) && looksLikeEmail(identifier)) {
          log.error(`Password grant failed (HTTP ${error.status}): ${error.message}`);
          return { ok: false, reason: 'unavailable' };
        }
        // Deliberately not logged with the identifier — failed logins are noisy
        // and the identifier may be an email address.
        return { ok: false, reason: 'invalid' };
      }

      return {
        ok: true,
        session: {
          access_token: data.session.access_token,
          refresh_token: data.session.refresh_token,
        },
      };
    },
  };
}

export type AuthService = ReturnType<typeof createAuthService>;
