// PlayerSession's one Phase 2 job: revocation (GX-16), for real, in SQLite.
import { env } from 'cloudflare:workers';
import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { REVOCATION_REMEMBER_MS, type PlayerSession } from '../../src/do/PlayerSession';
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

    await stub(user).revoke();
    expect(await stub(user).isRevoked()).toBe(true);
    expect((await request('/api/games/live', { token })).status).toBe(401);

    // Somebody else is unaffected.
    const other = await (await testSigner()).sign(freshId());
    expect((await request('/api/games/live', { token: other })).status).toBe(200);

    await stub(user).lift();
    expect(await stub(user).isRevoked()).toBe(false);
    expect(await storedKeys(user)).toEqual([]);
    expect((await request('/api/games/live', { token })).status).toBe(200);
  });

  it('remembers a revocation for a day, then its alarm removes every trace', async () => {
    const user = freshId();
    await stub(user).revoke();
    const alarm = await runInDurableObject(stub(user), (_i: PlayerSession, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();

    // Rewind the record past the remembering window, as a day passing would.
    await runInDurableObject(stub(user), async (_i: PlayerSession, state) => {
      await state.storage.put('revokedAt', Date.now() - REVOCATION_REMEMBER_MS - 1);
    });
    expect(await stub(user).isRevoked()).toBe(false);

    expect(await runDurableObjectAlarm(stub(user))).toBe(true);
    expect(await storedKeys(user)).toEqual([]);
    expect(await runDurableObjectAlarm(stub(user))).toBe(false);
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
