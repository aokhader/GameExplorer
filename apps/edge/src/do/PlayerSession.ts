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

/**
 * Every revocation still remembered: an id per `revoke` call, mapped to when it
 * was made. One per call rather than one per user, because two deletions of the
 * same account can overlap. If one of them fails, it must lift only its own
 * revocation, never one an overlapping deletion still depends on.
 */
export const REVOCATIONS = 'revocations';
type Revocations = Record<string, number>;

const remembered = (at: number, now: number) => now - at <= REVOCATION_REMEMBER_MS;

// Each method below reads, changes and writes `REVOCATIONS` with nothing between
// those steps but storage calls. While a storage call is in flight the object's
// input gate holds back every other call, so no `revoke` or `lift` can slip in
// between one method's read and its write.
export class PlayerSession extends DurableObject<Env> {
  /** Whether this user's tokens are refused. A read only: costs no row written. */
  async isRevoked(): Promise<boolean> {
    const all = await this.ctx.storage.get<Revocations>(REVOCATIONS);
    if (!all) return false;
    const now = Date.now();
    return Object.values(all).some((at) => remembered(at, now));
  }

  /**
   * From now on, every token for this user is refused. Returns this
   * revocation's id, which is what `lift` takes.
   */
  async revoke(): Promise<string> {
    const now = Date.now();
    const id = crypto.randomUUID();
    const all = (await this.ctx.storage.get<Revocations>(REVOCATIONS)) ?? {};
    all[id] = now;
    await this.ctx.storage.put(REVOCATIONS, all);
    // The record outlives every token issued before it, then removes itself.
    await this.ctx.storage.setAlarm(now + REVOCATION_REMEMBER_MS);
    return id;
  }

  /**
   * Undo one `revoke`, for an account deletion that failed and can be retried.
   * Any other revocation stays. Lifting an id that is gone does nothing, so a
   * retried lift is safe.
   */
  async lift(id: string): Promise<void> {
    const all = await this.ctx.storage.get<Revocations>(REVOCATIONS);
    if (!all || !(id in all)) return;
    delete all[id];
    if (Object.keys(all).length > 0) {
      // The alarm stays: it is due for the newest revocation, and when it
      // fires it re-arms for whatever is still remembered.
      await this.ctx.storage.put(REVOCATIONS, all);
      return;
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  /** Forget every revocation that has outlived the tokens it could refuse. */
  async alarm(): Promise<void> {
    const all = await this.ctx.storage.get<Revocations>(REVOCATIONS);
    if (!all) return;
    const now = Date.now();
    // Due at `at + REVOCATION_REMEMBER_MS`, so one reaching that moment goes.
    const kept = Object.entries(all).filter(([, at]) => now < at + REVOCATION_REMEMBER_MS);
    if (kept.length === 0) {
      await this.ctx.storage.deleteAll();
      return;
    }
    if (kept.length < Object.keys(all).length) await this.ctx.storage.put(REVOCATIONS, Object.fromEntries(kept));
    await this.ctx.storage.setAlarm(Math.max(...kept.map(([, at]) => at)) + REVOCATION_REMEMBER_MS);
  }
}
