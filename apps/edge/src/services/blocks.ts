// User blocking + reporting.
//
// Blocks/reports live in Supabase (user_blocks / user_reports — see
// project-docs/supabase-blocks-reports.sql), written with the service-role key.
//
// Ported from apps/api/src/services/block.service.ts. Render cached each
// queued user's block set in Redis for matchmaking and synced it on block and
// unblock. That cache has no edge counterpart yet: Phase 4's Matchmaker keeps
// the block sets of queued users, and block/unblock will call its `syncBlock`.
//
// Unlike Render, nothing here fails quietly. Without the secret key every
// method throws ServiceUnavailableError (a 503), and a database error throws (a
// 500), as the friends service does. Render logged both and carried on: a
// failed block check let a friend request through, and a failed block or
// report answered `ok` with nothing saved. The intended no-ops stay no-ops: a
// self-block, and a report past the open-report cap or one already open.
import { LIMITS } from '@gameexplorer/shared/limits';
import type { REPORT_REASONS } from '@gameexplorer/protocol/schemas';
import { ServiceUnavailableError } from './errors';
import type { AdminClient } from './supabase';

// The allow-list itself lives in the protocol schemas, where POST /reports checks it.
export type ReportReason = (typeof REPORT_REASONS)[number];

export interface BlockedUser {
  blockedId: string;
  username: string | null;
  createdAt: string;
}

export interface BlockServiceOptions {
  client: () => Pick<AdminClient, 'from'> | null;
}

export function createBlockService({ client }: BlockServiceOptions) {
  function db(): Pick<AdminClient, 'from'> {
    const admin = client();
    if (!admin) throw new ServiceUnavailableError('SUPABASE_SECRET_KEY is not configured');
    return admin;
  }

  function fail(what: string, error: { message: string }): never {
    throw new Error(`user blocks: ${what} failed: ${error.message}`);
  }

  /**
   * The rows of a block lookup, or a throw: an empty answer from a failed query
   * would read as "no blocks". A 200 is the only success. postgrest-js turns an
   * EMPTY 404 into a 204 with neither data nor error (PR #19), which must not
   * pass as an empty list.
   */
  function lookupRows<T>(
    what: string,
    res: { data: unknown; error: { message: string } | null; status: number },
  ): T[] {
    if (res.error) fail(what, res.error);
    if (res.status !== 200 || !Array.isArray(res.data)) fail(what, { message: `HTTP ${res.status} with no rows` });
    return res.data as T[];
  }

  return {
    /** Every userId in a block relationship with `userId`, either direction. */
    async getBlockedUserIds(userId: string): Promise<string[]> {
      const admin = db();
      const [outgoing, incoming] = await Promise.all([
        admin.from('user_blocks').select('blocked_id').eq('blocker_id', userId),
        admin.from('user_blocks').select('blocker_id').eq('blocked_id', userId),
      ]);
      const ids = new Set<string>();
      for (const r of lookupRows<{ blocked_id: string }>('outgoing lookup', outgoing)) ids.add(r.blocked_id);
      for (const r of lookupRows<{ blocker_id: string }>('incoming lookup', incoming)) ids.add(r.blocker_id);
      return [...ids];
    },

    /**
     * True if a block exists between the two users in either direction. Throws
     * if it cannot tell. UUIDs compare by value: the schemas accept upper case,
     * and Postgres answers in lower case, so a raw `includes` let an upper-cased
     * id past a block.
     */
    async isBlockedBetween(a: string, b: string): Promise<boolean> {
      const ids = await this.getBlockedUserIds(a);
      const other = b.toLowerCase();
      return ids.some((id) => id.toLowerCase() === other);
    },

    async block(blockerId: string, blockedId: string, blockedUsername?: string): Promise<void> {
      const admin = db();
      if (blockerId === blockedId) return;
      const { error } = await admin
        .from('user_blocks')
        .upsert(
          { blocker_id: blockerId, blocked_id: blockedId, blocked_username: blockedUsername ?? null },
          { onConflict: 'blocker_id,blocked_id' },
        );
      if (error) fail('insert', error);
    },

    async unblock(blockerId: string, blockedId: string): Promise<void> {
      const { error } = await db()
        .from('user_blocks')
        .delete()
        .eq('blocker_id', blockerId)
        .eq('blocked_id', blockedId);
      if (error) fail('delete', error);
    },

    /** How many users `blockerId` has blocked — drives the MAX_BLOCKS cap. */
    async countBlocked(blockerId: string): Promise<number> {
      const { count, error } = await db()
        .from('user_blocks')
        .select('id', { count: 'exact', head: true })
        .eq('blocker_id', blockerId);
      if (error) fail('count', error);
      return count ?? 0;
    },

    /** Users that `blockerId` has blocked (for the management UI). */
    async listBlocked(blockerId: string): Promise<BlockedUser[]> {
      const { data, error } = await db()
        .from('user_blocks')
        .select('blocked_id, blocked_username, created_at')
        .eq('blocker_id', blockerId)
        .order('created_at', { ascending: false });
      if (error) fail('list', error);
      return ((data ?? []) as Array<{ blocked_id: string; blocked_username: string | null; created_at: string }>).map(
        (r) => ({
          blockedId: r.blocked_id,
          username: r.blocked_username,
          createdAt: r.created_at,
        }),
      );
    },

    async report(opts: {
      reporterId: string;
      reportedId: string;
      reason: ReportReason;
      context?: string;
      gameId?: string;
    }): Promise<void> {
      const admin = db();

      // Free-tier caps: one open report per pair, bounded open reports per
      // reporter. Skipping is fine — the reporter still sees "ok", and
      // moderation already has the earlier report. A cap that could not be
      // read is not one of those cases: it throws.
      const { data: existing, error: capError } = await admin
        .from('user_reports')
        .select('reported_id')
        .eq('reporter_id', opts.reporterId)
        .eq('status', 'open')
        .limit(LIMITS.MAX_OPEN_REPORTS);
      if (capError) fail('report cap check', capError);
      const open = (existing ?? []) as Array<{ reported_id: string }>;
      if (open.length >= LIMITS.MAX_OPEN_REPORTS) return;
      if (open.some((r) => r.reported_id === opts.reportedId)) return;

      const { error } = await admin.from('user_reports').insert({
        reporter_id: opts.reporterId,
        reported_id: opts.reportedId,
        reason: opts.reason,
        context: opts.context ?? null,
        game_id: opts.gameId ?? null,
        status: 'open',
      });
      if (error) fail('report insert', error);
    },
  };
}

export type BlockService = ReturnType<typeof createBlockService>;
