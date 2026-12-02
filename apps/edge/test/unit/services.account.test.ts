// Account deletion: every owned row, then the auth user, last.
// Ported from apps/api/src/services/__tests__/account.service.test.ts. Friendships
// were a Prisma `deleteMany`; they are a PostgREST delete like the rest now, so
// the fake sees them too.
import { describe, expect, it, vi } from 'vitest';
import { createAccountService } from '../../src/services/account';
import { createSupabaseFake, type SupabaseFake } from '../helpers/supabase-fake';

const U1 = '99999999-9999-4999-8999-999999999991';
const OTHER = '99999999-9999-4999-8999-999999999992';

function setup(opts: {
  adminNull?: boolean;
  failDeleteOn?: string;
  deleteUserError?: { status?: number; message: string } | null;
} = {}) {
  const fake = createSupabaseFake();
  if (opts.failDeleteOn) fake.failDeleteOn(opts.failDeleteOn);
  if (opts.deleteUserError !== undefined) fake.setDeleteUserError(opts.deleteUserError);
  const accountService = createAccountService({
    client: () => (opts.adminNull ? null : fake.admin),
    log: { error: vi.fn() },
  });
  return { accountService, fake };
}

/** Seed one row the user owns in each table so we can assert they're all gone. */
function seedUser(fake: SupabaseFake, userId: string) {
  fake.tables.friendships.push({ id: 1, user_id: userId, friend_id: OTHER, status: 'accepted' });
  fake.tables.friendships.push({ id: 2, user_id: OTHER, friend_id: userId, status: 'pending' });
  fake.tables.user_blocks.push({ blocker_id: userId, blocked_id: OTHER });
  fake.tables.user_blocks.push({ blocker_id: OTHER, blocked_id: userId });
  fake.tables.user_reports.push({ reporter_id: userId, reported_id: OTHER });
  fake.tables.user_reports.push({ reporter_id: OTHER, reported_id: userId });
  fake.tables.games.push({ user_id: userId, game_type: 'chess' });
  fake.tables.user_ratings.push({ user_id: userId, game_type: 'chess' });
  fake.tables.profiles.push({ id: userId, username: 'doomed' });
}

describe('accountService.deleteAccount', () => {
  it('deletes every owned row, calls deleteUser LAST, and returns ok', async () => {
    const { accountService, fake } = setup();
    seedUser(fake, U1);
    // Rows belonging to someone else must survive.
    fake.tables.games.push({ user_id: OTHER, game_type: 'reversi' });
    fake.tables.friendships.push({ id: 3, user_id: OTHER, friend_id: '99999999-9999-4999-8999-999999999993' });

    const res = await accountService.deleteAccount(U1);

    expect(res).toEqual({ ok: true });
    // All of U1's rows gone; the strangers' rows remain.
    expect(fake.tables.friendships.map((f) => f.id)).toEqual([3]);
    expect(fake.tables.user_blocks).toHaveLength(0);
    expect(fake.tables.user_reports).toHaveLength(0);
    expect(fake.tables.user_ratings).toHaveLength(0);
    expect(fake.tables.profiles).toHaveLength(0);
    expect(fake.tables.games).toEqual([{ user_id: OTHER, game_type: 'reversi' }]);
    // Ordering: friendships first, the auth user only after every table delete.
    expect(fake.ops[0]).toBe('delete:friendships');
    expect(fake.ops.at(-1)).toBe('auth.deleteUser');
    expect(fake.ops.filter((o) => o === 'auth.deleteUser')).toHaveLength(1);
    expect(fake.ops.indexOf('delete:profiles')).toBeLessThan(fake.ops.indexOf('auth.deleteUser'));
  });

  it('returns unavailable (no deletes) when the admin client is not configured', async () => {
    const { accountService, fake } = setup({ adminNull: true });
    const res = await accountService.deleteAccount(U1);
    expect(res).toEqual({ ok: false, reason: 'unavailable' });
    expect(fake.ops).toHaveLength(0);
  });

  it('aborts before deleteUser when a table delete errors', async () => {
    const { accountService, fake } = setup({ failDeleteOn: 'games' });
    seedUser(fake, U1);

    const res = await accountService.deleteAccount(U1);

    expect(res).toEqual({ ok: false, reason: 'failed' });
    // The auth user is never touched, so the account stays recoverable/retriable.
    expect(fake.ops).not.toContain('auth.deleteUser');
    // Rows deleted before the failing step are gone; games (which failed) untouched.
    expect(fake.tables.user_blocks).toHaveLength(0);
    expect(fake.tables.games).toHaveLength(1);
  });

  it('aborts before anything else when the friendships delete errors', async () => {
    const { accountService, fake } = setup({ failDeleteOn: 'friendships' });
    seedUser(fake, U1);

    expect(await accountService.deleteAccount(U1)).toEqual({ ok: false, reason: 'failed' });
    expect(fake.ops).toEqual(['delete:friendships']);
    expect(fake.tables.profiles).toHaveLength(1);
  });

  it('treats an already-deleted auth user (404) as success', async () => {
    const { accountService, fake } = setup({
      deleteUserError: { status: 404, message: 'User not found' },
    });
    seedUser(fake, U1);

    const res = await accountService.deleteAccount(U1);

    expect(res).toEqual({ ok: true });
    expect(fake.ops).toContain('auth.deleteUser');
  });

  it('refuses an id that is not a UUID before it can reach a filter string', async () => {
    const { accountService, fake } = setup();
    expect(await accountService.deleteAccount('x,user_id.neq.0')).toEqual({ ok: false, reason: 'failed' });
    expect(fake.ops).toEqual([]);
  });
});
