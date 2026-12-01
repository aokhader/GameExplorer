// /api/users: friends, blocks, reports and account deletion.
// Ported from apps/api/src/routes/user.routes.ts and controllers/user.controller.ts.
//
// Every route that takes input validates it after authenticating and before
// the handler (WS5-08/09): a malformed id or an object where a string belongs
// is a 400 and never reaches the database.
import { Hono } from 'hono';
import type { z } from 'zod';
import { RestSchemas as S } from '@gameexplorer/protocol/schemas';
import { REAUTH_REQUIRED, REAUTH_WINDOW_SECONDS } from '@gameexplorer/shared/auth';
import { LIMITS } from '@gameexplorer/shared/limits';
import type { AppEnv } from '../deps';
import { requireAuth } from '../http/auth';
import { limit } from '../http/limits';
import { validBody, validParams, validate } from '../http/validate';

// Bodies and params arrive already parsed by validate(), so these are the
// shapes the schemas guarantee, not hopes about the client.
type Input<K extends keyof typeof S> = z.infer<(typeof S)[K]>;

/** Tries a failed account deletion makes to lift its revocation. */
export const LIFT_ATTEMPTS = 3;

/**
 * A schema-checked UUID in the form Postgres answers with. The schemas accept
 * upper case, and a raw comparison with the caller's own id (always lower
 * case) let an upper-cased self through "Cannot friend yourself" and its
 * siblings.
 */
const uuid = (id: string) => id.toLowerCase();

export function userRoutes(): Hono<AppEnv> {
  const router = new Hono<AppEnv>();

  // ── Friends ───────────────────────────────────────────────────────────────
  router.get('/friends', requireAuth, async (c) => {
    const friends = await c.get('deps').friends.listAccepted(c.get('userId'));
    return c.json({ friends });
  });

  router.post('/friends/request', requireAuth, limit('strict'), validate({ body: S.friendRequestBody }), async (c) => {
    const { friends, blocks, notify, log } = c.get('deps');
    const userId = c.get('userId');
    const targetUserId = uuid(validBody<Input<'friendRequestBody'>>(c).targetUserId);
    if (userId === targetUserId) return c.json({ error: 'Cannot friend yourself' }, 400);

    if (await blocks.isBlockedBetween(userId, targetUserId)) {
      return c.json({ error: 'Cannot send a friend request to this user' }, 403);
    }

    if (await friends.findBetween(userId, targetUserId)) return c.json({ error: 'Request already exists' }, 409);

    // Free-tier caps: bound friends-list size and pending-request spam
    const [senderFriends, targetFriends, pendingOutgoing] = await Promise.all([
      friends.countAccepted(userId),
      friends.countAccepted(targetUserId),
      friends.countPendingOutgoing(userId),
    ]);
    if (senderFriends >= LIMITS.MAX_FRIENDS) {
      return c.json({ error: `Your friends list is full (max ${LIMITS.MAX_FRIENDS})` }, 409);
    }
    if (targetFriends >= LIMITS.MAX_FRIENDS) {
      return c.json({ error: "That user's friends list is full" }, 409);
    }
    if (pendingOutgoing >= LIMITS.MAX_PENDING_REQUESTS) {
      return c.json({ error: `Too many pending requests (max ${LIMITS.MAX_PENDING_REQUESTS})` }, 409);
    }

    const friendship = await friends.create(userId, targetUserId);

    // Tell the target if they are online. Best effort, as the socket emit was.
    try {
      await notify.friendRequest(targetUserId, userId);
    } catch (err) {
      log.warn('Friend request notification failed:', err);
    }

    return c.json({ friendship });
  });

  router.put(
    '/friends/:id/respond',
    requireAuth,
    validate({ params: S.friendIdParams, body: S.friendRespondBody }),
    async (c) => {
      const { friends } = c.get('deps');
      const userId = c.get('userId');
      const { id } = validParams<Input<'friendIdParams'>>(c);
      const { action } = validBody<Input<'friendRespondBody'>>(c);

      const friendship = await friends.findIncoming(id, userId);
      if (!friendship) return c.json({ error: 'Request not found' }, 404);

      // Re-check both parties' caps — requests may predate either list filling up
      if (action === 'accept') {
        const [accepterFriends, senderFriends] = await Promise.all([
          friends.countAccepted(userId),
          friends.countAccepted(friendship.userId),
        ]);
        if (accepterFriends >= LIMITS.MAX_FRIENDS) {
          return c.json({ error: `Your friends list is full (max ${LIMITS.MAX_FRIENDS})` }, 409);
        }
        if (senderFriends >= LIMITS.MAX_FRIENDS) {
          return c.json({ error: "That user's friends list is full" }, 409);
        }
      }

      const updated = await friends.setStatus(id, action === 'accept' ? 'accepted' : 'rejected');
      return c.json({ friendship: updated });
    },
  );

  router.delete('/friends/:id', requireAuth, validate({ params: S.friendIdParams }), async (c) => {
    const { id } = validParams<Input<'friendIdParams'>>(c);
    await c.get('deps').friends.remove(id, c.get('userId'));
    return c.json({ ok: true });
  });

  // ── Blocking ──────────────────────────────────────────────────────────────
  router.get('/blocks', requireAuth, async (c) => {
    const blocked = await c.get('deps').blocks.listBlocked(c.get('userId'));
    return c.json({ blocked });
  });

  router.post('/blocks', requireAuth, limit('strict'), validate({ body: S.blockBody }), async (c) => {
    const { blocks } = c.get('deps');
    const userId = c.get('userId');
    const body = validBody<Input<'blockBody'>>(c);
    const targetUserId = uuid(body.targetUserId);
    const { targetUsername } = body;
    if (userId === targetUserId) return c.json({ error: 'Cannot block yourself' }, 400);

    if ((await blocks.countBlocked(userId)) >= LIMITS.MAX_BLOCKS) {
      return c.json({ error: 'Block list is full — unblock someone first' }, 400);
    }

    await blocks.block(userId, targetUserId, targetUsername ?? undefined);
    return c.json({ ok: true });
  });

  router.delete('/blocks/:targetUserId', requireAuth, validate({ params: S.targetUserParams }), async (c) => {
    const targetUserId = uuid(validParams<Input<'targetUserParams'>>(c).targetUserId);
    await c.get('deps').blocks.unblock(c.get('userId'), targetUserId);
    return c.json({ ok: true });
  });

  // ── Reporting ─────────────────────────────────────────────────────────────
  router.post('/reports', requireAuth, limit('strict'), validate({ body: S.reportBody }), async (c) => {
    const userId = c.get('userId');
    // reason is one of REPORT_REASONS; the schema rejected anything else.
    const { reason, context, gameId, ...body } = validBody<Input<'reportBody'>>(c);
    const targetUserId = uuid(body.targetUserId);

    if (userId === targetUserId) return c.json({ error: 'Cannot report yourself' }, 400);

    await c.get('deps').blocks.report({
      reporterId: userId,
      reportedId: targetUserId,
      reason,
      context: context ? context.slice(0, 1000) : undefined,
      gameId: gameId ?? undefined,
    });
    return c.json({ ok: true });
  });

  // ── Account deletion ──────────────────────────────────────────────────────
  // Full account deletion (App Store 5.1.1 / Play data deletion). The strict
  // limiter (30/15min) is ample for a destructive, rarely-repeated action.
  router.delete('/me', requireAuth, limit('strict'), async (c) => {
    const { sessions, presence, accounts, log, now } = c.get('deps');
    const userId = c.get('userId');
    const signedInAt = c.get('signedInAt');

    // Only straight after a sign-in (GX-19). The type-to-confirm box is the
    // app's own; without this, any valid token could delete the account for
    // good. The message is written for app versions that predate the check and
    // show it as it is; current ones ask for the sign-in themselves.
    if (signedInAt == null) {
      // Supabase names the sign-in on every token it issues. Refusing one that
      // somehow does not would leave that user unable to delete at all.
      log.warn(`Account deletion for ${userId}: the token names no sign-in time, so the recent-sign-in check was skipped`);
    } else if (now() / 1000 - signedInAt > REAUTH_WINDOW_SECONDS) {
      return c.json(
        {
          error: 'For your security, sign out and sign in again, then delete your account within 10 minutes.',
          code: REAUTH_REQUIRED,
        },
        403,
      );
    }

    // From here the account's tokens are refused everywhere, so nothing can
    // queue, start a game or write while its rows go. If the revocation cannot
    // be recorded, nothing is deleted (a 503). Lifted again if the deletion
    // fails, so the user can retry (GX-16). Only this request's revocation is
    // lifted: an overlapping deletion of the same account keeps its own.
    const revocation = await sessions.revoke(userId);
    try {
      await presence.end(userId);
    } catch (err) {
      // A game left behind ends on its clock. Deleting the account matters more.
      log.error(`Account deletion for ${userId}: could not end live state:`, err);
    }

    const result = await accounts.deleteAccount(userId);
    if (result.ok) return c.json({ ok: true });
    // A lift that never lands leaves the user signed out of everything, unable
    // even to retry the deletion, until the revocation expires a day later. So
    // a failure that may be passing is tried again, right away and a few times.
    for (let attempt = 1; attempt <= LIFT_ATTEMPTS; attempt++) {
      try {
        await sessions.lift(userId, revocation);
        break;
      } catch (err) {
        if (attempt === LIFT_ATTEMPTS) {
          log.error(
            `Account deletion for ${userId} failed and its revocation could not be lifted ` +
              `(${LIFT_ATTEMPTS} attempts); the account stays signed out until it expires:`,
            err,
          );
        }
      }
    }
    if (result.reason === 'unavailable') {
      return c.json({ error: 'Account deletion is temporarily unavailable' }, 503);
    }
    return c.json({ error: 'Account deletion failed — please try again' }, 500);
  });

  return router;
}
