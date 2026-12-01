// One object per user: `PLAYER_SESSION.idFromName(userId)`.
//
// Phase 2 gives it one job, revocation (security audit v2, GX-16). Access
// tokens are verified locally against Supabase's published keys, so nothing
// asks Supabase whether the account behind one still exists: a token issued
// before an account was deleted would keep working for the rest of its hour.
// Account deletion records the deletion here first, and every token for the
// account is refused from then on. No new token can be issued for a deleted
// account, so refusing the id outright is exact.
//
// On Render this lived in one process's memory and was lost on every restart.
// Here it is durable: a restart or a deploy forgets nothing.
//
// Phase 4 adds the lobby sockets, the active-game claim and token expiry, all
// on this object's one alarm.
//
// Rules for every Durable Object here: no setTimeout, setInterval or
// ws.accept() (a grep test enforces it); one alarm per object; and no write
// while the object holds nothing — `idFromName` makes an object for any id, so
// a read for a stranger must stay a read.
import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';

/** Far past the longest a Supabase access token can live. */
export const REVOCATION_REMEMBER_MS = 24 * 60 * 60 * 1000;

const REVOKED_AT = 'revokedAt';

export class PlayerSession extends DurableObject<Env> {
  /** Whether this user's tokens are refused. A read only: costs no row written. */
  async isRevoked(): Promise<boolean> {
    const at = await this.ctx.storage.get<number>(REVOKED_AT);
    return at !== undefined && Date.now() - at <= REVOCATION_REMEMBER_MS;
  }

  /** From now on, every token for this user is refused. */
  async revoke(): Promise<void> {
    const now = Date.now();
    await this.ctx.storage.put(REVOKED_AT, now);
    // The record outlives every token issued before it, then removes itself.
    await this.ctx.storage.setAlarm(now + REVOCATION_REMEMBER_MS);
  }

  /** Undo `revoke`, for an account deletion that failed and can be retried. */
  async lift(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  /** The revocation has outlived every token it could refuse: forget it. */
  async alarm(): Promise<void> {
    const at = await this.ctx.storage.get<number>(REVOKED_AT);
    if (at === undefined) return;
    const forgetAt = at + REVOCATION_REMEMBER_MS;
    if (Date.now() >= forgetAt) await this.ctx.storage.deleteAll();
    else await this.ctx.storage.setAlarm(forgetAt);
  }
}
