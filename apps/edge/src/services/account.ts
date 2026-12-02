// Full account deletion (Apple App Store guideline 5.1.1 / Google Play data
// deletion). Deletes every row the user owns in Supabase, then the Supabase
// Auth user itself.
//
// We delete each table explicitly rather than relying on `auth.users` ON DELETE
// CASCADE: the cascade is confirmed only for friendships/user_blocks/user_reports
// and unconfirmed for games/user_ratings/profiles, so explicit deletes are
// deterministic under any FK config (including a missing FK). App-owned rows are
// removed BEFORE the auth user so a mid-way failure leaves a still-usable,
// retriable account — never orphaned PII with no way back in. Every step is
// idempotent, so the client (or the user) can safely retry.
//
// The one exception is `practice_ratings`, left to its cascade on purpose: that
// FK is created by our own migration (`supabase-security-wave2.sql`, verified in
// its PART 4d), the rows hold no PII, and an explicit delete would fail every
// account deletion on a database where the table does not exist yet.
//
// Ported from apps/api/src/services/account.service.ts. Friendships were the
// Prisma step; they are a PostgREST delete like the rest now.
import type { Logger } from '../util/logger';
import type { AdminClient } from './supabase';

export type DeleteAccountResult = { ok: true } | { ok: false; reason: 'unavailable' | 'failed' };

/** Supabase returns 404 / "User not found" when the auth user is already gone. */
function isUserNotFound(error: { status?: number; message?: string }): boolean {
  return error.status === 404 || /not\s*found/i.test(error.message ?? '');
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AccountServiceOptions {
  client: () => Pick<AdminClient, 'from' | 'auth'> | null;
  log: Pick<Logger, 'error'>;
}

export function createAccountService({ client, log }: AccountServiceOptions) {
  return {
    async deleteAccount(userId: string): Promise<DeleteAccountResult> {
      const admin = client();
      if (!admin) {
        // A compliance action: it fails loudly (a 503, like every other route
        // without the key) so the caller can surface an error and the user can
        // retry. A result rather than a throw, so the route lifts its
        // revocation first.
        log.error(`Account deletion requested for ${userId} but SUPABASE_SECRET_KEY is not configured`);
        return { ok: false, reason: 'unavailable' };
      }

      const del = async (table: string, col: string) => {
        const { error } = await admin.from(table).delete().eq(col, userId);
        if (error) throw new Error(`delete ${table}.${col}: ${error.message}`);
      };

      try {
        // 1. Friendships — the user may be on either side. The id goes into a
        //    PostgREST filter string, so it must be a UUID (a token's subject is).
        if (!UUID.test(userId)) throw new Error('delete friendships: user id is not a UUID');
        const { error: friendsError } = await admin
          .from('friendships')
          .delete()
          .or(`user_id.eq.${userId},friend_id.eq.${userId}`);
        if (friendsError) throw new Error(`delete friendships: ${friendsError.message}`);
        // 2–6. Supabase app tables (children → parents).
        await del('user_blocks', 'blocker_id');
        await del('user_blocks', 'blocked_id');
        await del('user_reports', 'reporter_id');
        await del('user_reports', 'reported_id');
        await del('games', 'user_id');
        await del('user_ratings', 'user_id');
        await del('profiles', 'id');
        // 7. The auth user itself — last, so PII never outlives a retry.
        const { error } = await admin.auth.admin.deleteUser(userId);
        if (error && !isUserNotFound(error)) {
          throw new Error(`auth.admin.deleteUser: ${error.message}`);
        }
        return { ok: true };
      } catch (err) {
        log.error(`Account deletion failed for ${userId}:`, err);
        return { ok: false, reason: 'failed' };
      }
    },
  };
}

export type AccountService = ReturnType<typeof createAccountService>;
