// PlayerSession's one Phase 2 job: revocation (GX-16), for real, in SQLite.
import { env } from 'cloudflare:workers';
import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { REVOCATIONS, REVOCATION_REMEMBER_MS, type PlayerSession } from '../../src/do/PlayerSession';
import { freshId, request, testSigner } from './helpers';

const stub = (userId: string) => env.PLAYER_SESSION.get(env.PLAYER_SESSION.idFromName(userId));

async function storedKeys(userId: string): Promise<string[]> {
  return runInDurableObject(stub(userId), async (_instance: PlayerSession, state) => [
    ...(await state.storage.list()).keys(),
  ]);
}

describe('PlayerSession revocation', () => {
  it('a stranger is not revoked, and asking writes nothing', async () => {
    const user = freshId();
    expect(await stub(user).isRevoked()).toBe(false);
    expect(await storedKeys(user)).toEqual([]);
    expect(await runInDurableObject(stub(user), (_i: PlayerSession, state) => state.storage.getAlarm())).toBeNull();
  });

  it('revoke refuses the account on REST at once; lift lets it back in', async () => {
    const user = freshId();
    const token = await (await testSigner()).sign(user);
    expect((await request('/api/games/live', { token })).status).toBe(200);

    const revocation = await stub(user).revoke();
    expect(await stub(user).isRevoked()).toBe(true);
    expect((await request('/api/games/live', { token })).status).toBe(401);

    // Somebody else is unaffected.
    const other = await (await testSigner()).sign(freshId());
    expect((await request('/api/games/live', { token: other })).status).toBe(200);

    await stub(user).lift(revocation);
    expect(await stub(user).isRevoked()).toBe(false);
    expect(await storedKeys(user)).toEqual([]);
    expect((await request('/api/games/live', { token })).status).toBe(200);
  });

  it('lifting one revocation leaves an overlapping one in force', async () => {
    // Two deletions of the same account at once; the first one fails.
    const user = freshId();
    const first = await stub(user).revoke();
    const second = await stub(user).revoke();
    expect(first).not.toBe(second);

    await stub(user).lift(first);
    expect(await stub(user).isRevoked()).toBe(true);
    // Lifting it again, as a retried lift would, changes nothing.
    await stub(user).lift(first);
    expect(await stub(user).isRevoked()).toBe(true);

    await stub(user).lift(second);
    expect(await stub(user).isRevoked()).toBe(false);
    expect(await storedKeys(user)).toEqual([]);
    expect(await runInDurableObject(stub(user), (_i: PlayerSession, state) => state.storage.getAlarm())).toBeNull();
  });

  it('remembers a revocation for a day, then its alarm removes every trace', async () => {
    const user = freshId();
    const revocation = await stub(user).revoke();
    const alarm = await runInDurableObject(stub(user), (_i: PlayerSession, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();

    // Rewind the record past the remembering window, as a day passing would.
    await runInDurableObject(stub(user), async (_i: PlayerSession, state) => {
      await state.storage.put(REVOCATIONS, { [revocation]: Date.now() - REVOCATION_REMEMBER_MS - 1 });
    });
    expect(await stub(user).isRevoked()).toBe(false);

    expect(await runDurableObjectAlarm(stub(user))).toBe(true);
    expect(await storedKeys(user)).toEqual([]);
    expect(await runDurableObjectAlarm(stub(user))).toBe(false);
  });

  it('an alarm forgets only the revocations that have expired', async () => {
    const user = freshId();
    const old = await stub(user).revoke();
    const recent = await stub(user).revoke();
    const recentAt = Date.now() - 1_000;
    await runInDurableObject(stub(user), async (_i: PlayerSession, state) => {
      await state.storage.put(REVOCATIONS, { [old]: Date.now() - REVOCATION_REMEMBER_MS - 1, [recent]: recentAt });
    });

    expect(await runDurableObjectAlarm(stub(user))).toBe(true);
    expect(await stub(user).isRevoked()).toBe(true);
    const kept = await runInDurableObject(stub(user), (_i: PlayerSession, state) => state.storage.get(REVOCATIONS));
    expect(Object.keys(kept as object)).toEqual([recent]);
    const next = await runInDurableObject(stub(user), (_i: PlayerSession, state) => state.storage.getAlarm());
    expect(next).toBe(recentAt + REVOCATION_REMEMBER_MS);
  });

  it('an early alarm keeps the record and re-arms itself', async () => {
    const user = freshId();
    await stub(user).revoke();
    expect(await runDurableObjectAlarm(stub(user))).toBe(true);
    expect(await stub(user).isRevoked()).toBe(true);
    const next = await runInDurableObject(stub(user), (_i: PlayerSession, state) => state.storage.getAlarm());
    expect(next).toBeGreaterThan(Date.now());
  });
});
