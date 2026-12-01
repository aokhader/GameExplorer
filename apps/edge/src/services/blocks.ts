// User blocking + reporting.
//
// Blocks/reports live in Supabase (user_blocks / user_reports — see
// project-docs/supabase-blocks-reports.sql), written with the service-role key.
//
// Ported from apps/api/src/services/block.service.ts. Render cached each
// queued user's block set in Redis for matchmaking and synced it on block and
// unblock. That cache has no edge counterpart yet: Phase 4's Matchmaker keeps
// the block sets of queued users, and block/unblock will call its `syncBlock`.
import { LIMITS } from '@gameexplorer/shared/limits';
import type { REPORT_REASONS } from '@gameexplorer/protocol/schemas';
import type { Logger } from '../util/logger';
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
  log: Pick<Logger, 'error'>;
}

export function createBlockService({ client, log }: BlockServiceOptions) {
  return {
    /** Every userId in a block relationship with `userId`, either direction. */
    async getBlockedUserIds(userId: string): Promise<string[]> {
      const admin = client();
      if (!admin) return [];
      try {
        const [outgoing, incoming] = await Promise.all([
          admin.from('user_blocks').select('blocked_id').eq('blocker_id', userId),
          admin.from('user_blocks').select('blocker_id').eq('blocked_id', userId),
        ]);
        const ids = new Set<string>();
        for (const r of (outgoing.data ?? []) as Array<{ blocked_id: string }>) ids.add(r.blocked_id);
        for (const r of (incoming.data ?? []) as Array<{ blocker_id: string }>) ids.add(r.blocker_id);
        return [...ids];
      } catch (err) {
        log.error(`getBlockedUserIds failed for ${userId}:`, err);
        return [];
      }
    },

    /** True if a block exists between the two users in either direction. */
    async isBlockedBetween(a: string, b: string): Promise<boolean> {
      const ids = await this.getBlockedUserIds(a);
      return ids.includes(b);
    },

    async block(blockerId: string, blockedId: string, blockedUsername?: string): Promise<void> {
      const admin = client();
      if (!admin || blockerId === blockedId) return;
      const { error } = await admin
        .from('user_blocks')
        .upsert(
          { blocker_id: blockerId, blocked_id: blockedId, blocked_username: blockedUsername ?? null },
          { onConflict: 'blocker_id,blocked_id' },
        );
      if (error) log.error('block insert failed:', error);
    },

    async unblock(blockerId: string, blockedId: string): Promise<void> {
      const admin = client();
      if (!admin) return;
      const { error } = await admin.from('user_blocks').delete().eq('blocker_id', blockerId).eq('blocked_id', blockedId);
      if (error) log.error('unblock failed:', error);
    },

    /** How many users `blockerId` has blocked — drives the MAX_BLOCKS cap. */
    async countBlocked(blockerId: string): Promise<number> {
      const admin = client();
      if (!admin) return 0;
      const { count, error } = await admin
        .from('user_blocks')
        .select('id', { count: 'exact', head: true })
        .eq('blocker_id', blockerId);
      if (error) {
        log.error('countBlocked failed:', error);
        return 0;
      }
      return count ?? 0;
    },

    /** Users that `blockerId` has blocked (for the management UI). */
    async listBlocked(blockerId: string): Promise<BlockedUser[]> {
      const admin = client();
      if (!admin) return [];
      const { data, error } = await admin
        .from('user_blocks')
        .select('blocked_id, blocked_username, created_at')
        .eq('blocker_id', blockerId)
        .order('created_at', { ascending: false });
      if (error || !data) return [];
      return (data as Array<{ blocked_id: string; blocked_username: string | null; created_at: string }>).map((r) => ({
        blockedId: r.blocked_id,
        username: r.blocked_username,
        createdAt: r.created_at,
      }));
    },

    async report(opts: {
      reporterId: string;
      reportedId: string;
      reason: ReportReason;
      context?: string;
      gameId?: string;
    }): Promise<void> {
      const admin = client();
      if (!admin) return;

      // Free-tier caps: one open report per pair, bounded open reports per
      // reporter. Skipping silently is fine — the reporter still sees "ok",
      // and moderation already has the earlier report.
      const { data: existing, error: capError } = await admin
        .from('user_reports')
        .select('reported_id')
        .eq('reporter_id', opts.reporterId)
        .eq('status', 'open')
        .limit(LIMITS.MAX_OPEN_REPORTS);
      if (capError) {
        log.error('report cap check failed:', capError);
        return;
      }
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
      if (error) log.error('report insert failed:', error);
    },
  };
}

export type BlockService = ReturnType<typeof createBlockService>;
