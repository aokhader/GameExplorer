// Blocks and reports fail closed. A block check that cannot run must not read
// as "no block", and a block or report that was not saved must not answer
// `ok`. Render logged both and carried on; the PR #18 review asked for this.
import { beforeEach, describe, expect, it } from 'vitest';
import { createBlockService } from '../../src/services/blocks';
import { ServiceUnavailableError } from '../../src/services/errors';
import { createAdminClient } from '../../src/services/supabase';
import { createHarness } from '../helpers/app';
import { createSupabaseFake } from '../helpers/supabase-fake';

// Hex letters in both, so that upper-casing one really changes it. Stored
// lower case, as Postgres answers; only the requests below upper-case them.
const ME = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const THEM = 'f0e1d2c3-b4a5-4968-8776-655443322aab';

const fake = createSupabaseFake();
const blocks = createBlockService({ client: () => fake.admin });

beforeEach(() => fake.reset());

describe('without the secret key, every method answers 503', () => {
  const keyless = createBlockService({ client: () => null });

  it.each([
    ['getBlockedUserIds', () => keyless.getBlockedUserIds(ME)],
    ['isBlockedBetween', () => keyless.isBlockedBetween(ME, THEM)],
    ['block', () => keyless.block(ME, THEM)],
    ['unblock', () => keyless.unblock(ME, THEM)],
    ['countBlocked', () => keyless.countBlocked(ME)],
    ['listBlocked', () => keyless.listBlocked(ME)],
    ['report', () => keyless.report({ reporterId: ME, reportedId: THEM, reason: 'spam' })],
  ])('%s', async (_name, run) => {
    await expect(run()).rejects.toBeInstanceOf(ServiceUnavailableError);
  });
});

describe('a failed query throws instead of passing', () => {
  it('a block check that cannot read either direction throws, rather than reading as "no block"', async () => {
    fake.tables.user_blocks.push({ blocker_id: THEM, blocked_id: ME });
    expect(await blocks.isBlockedBetween(ME, THEM)).toBe(true);

    fake.failOn('user_blocks', 'select');
    await expect(blocks.isBlockedBetween(ME, THEM)).rejects.toThrow(/lookup failed/);
  });

  it('block, unblock, count and list throw when their query fails', async () => {
    fake.failOn('user_blocks', 'upsert', 'delete', 'select');
    await expect(blocks.block(ME, THEM)).rejects.toThrow(/insert failed/);
    await expect(blocks.unblock(ME, THEM)).rejects.toThrow(/delete failed/);
    await expect(blocks.countBlocked(ME)).rejects.toThrow(/count failed/);
    await expect(blocks.listBlocked(ME)).rejects.toThrow(/list failed/);
  });

  it('a report throws when its cap check or its insert fails', async () => {
    fake.failOn('user_reports', 'insert');
    await expect(blocks.report({ reporterId: ME, reportedId: THEM, reason: 'spam' })).rejects.toThrow(
      /report insert failed/,
    );

    fake.failOn('user_reports', 'select');
    await expect(blocks.report({ reporterId: ME, reportedId: THEM, reason: 'spam' })).rejects.toThrow(
      /report cap check failed/,
    );
    expect(fake.tables.user_reports).toEqual([]);
  });
});

describe('through the real PostgREST client', () => {
  // postgrest-js turns an EMPTY 404 into a 204 with neither data nor error.
  const over = (answer: () => Response) =>
    createBlockService({
      client: () => createAdminClient('https://supabase.example.test', 'test-key', async () => answer()),
    });

  it('an empty 404 makes the block check throw, rather than read as "no block"', async () => {
    await expect(over(() => new Response('', { status: 404 })).isBlockedBetween(ME, THEM)).rejects.toThrow(
      /lookup failed: HTTP 204/,
    );
  });

  it('an empty 200 is no block', async () => {
    expect(await over(() => Response.json([])).isBlockedBetween(ME, THEM)).toBe(false);
  });
});

describe('ids compare by value, not letter case', () => {
  it('an upper-cased id is still blocked, in both directions', async () => {
    expect(THEM.toUpperCase()).not.toBe(THEM); // the fixtures can tell the difference
    fake.tables.user_blocks.push({ blocker_id: THEM, blocked_id: ME });
    expect(await blocks.isBlockedBetween(ME, THEM.toUpperCase())).toBe(true);
    expect(await blocks.isBlockedBetween(THEM, ME.toUpperCase())).toBe(true);
    expect(await blocks.isBlockedBetween(ME, '33333333-3333-4333-8333-333333333333')).toBe(false);
  });

  it('over HTTP, an upper-cased id gets neither past a block nor past "yourself"', async () => {
    const h = await createHarness();
    h.supabase.tables.user_blocks.push({ blocker_id: THEM, blocked_id: ME });
    const token = await h.signer.sign(ME);
    const request = (targetUserId: string) =>
      h.call('POST', '/api/users/friends/request', { token, body: { targetUserId } });

    expect((await request(THEM.toUpperCase())).status).toBe(403);
    expect(h.supabase.tables.friendships).toEqual([]);
    expect((await request(ME.toUpperCase())).status).toBe(400);
    const blockSelf = await h.call('POST', '/api/users/blocks', { token, body: { targetUserId: ME.toUpperCase() } });
    expect(blockSelf.status).toBe(400);
    const reportSelf = await h.call('POST', '/api/users/reports', {
      token,
      body: { targetUserId: ME.toUpperCase(), reason: 'spam' },
    });
    expect(reportSelf.status).toBe(400);
  });
});

describe('the intended no-ops still answer ok', () => {
  it('blocking yourself writes nothing', async () => {
    await blocks.block(ME, ME);
    expect(fake.tables.user_blocks).toEqual([]);
  });

  it('a report already open for the pair is skipped', async () => {
    await blocks.report({ reporterId: ME, reportedId: THEM, reason: 'spam' });
    await blocks.report({ reporterId: ME, reportedId: THEM, reason: 'harassment' });
    expect(fake.tables.user_reports).toHaveLength(1);
  });
});

describe('over HTTP', () => {
  it('refuses a friend request, and sends none, when the block check fails', async () => {
    const h = await createHarness();
    h.supabase.failOn('user_blocks', 'select');
    const res = await h.call('POST', '/api/users/friends/request', {
      token: await h.signer.sign(ME),
      body: { targetUserId: THEM },
    });
    expect(res.status).toBe(500);
    expect(h.supabase.tables.friendships).toEqual([]);
  });

  it('answers 500, not ok, when a block or report is not saved', async () => {
    const h = await createHarness();
    h.supabase.failOn('user_blocks', 'upsert');
    h.supabase.failOn('user_reports', 'insert');
    const token = await h.signer.sign(ME);

    expect((await h.call('POST', '/api/users/blocks', { token, body: { targetUserId: THEM } })).status).toBe(500);
    expect(
      (await h.call('POST', '/api/users/reports', { token, body: { targetUserId: THEM, reason: 'spam' } })).status,
    ).toBe(500);
  });

  it('answers 503 for blocks without the secret key', async () => {
    const h = await createHarness(() => ({ blocks: createBlockService({ client: () => null }) }));
    const token = await h.signer.sign(ME);
    expect((await h.call('GET', '/api/users/blocks', { token })).status).toBe(503);
    expect((await h.call('POST', '/api/users/blocks', { token, body: { targetUserId: THEM } })).status).toBe(503);
  });
});
