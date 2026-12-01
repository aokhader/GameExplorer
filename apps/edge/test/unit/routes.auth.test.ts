// The username endpoints' HTTP contract: protocol failures are `{ error }` with
// a status, product answers are 200 with a reason code.
// Ported from apps/api/src/controllers/__tests__/auth.controller.test.ts. The
// controller was called with a fake `res`; here the real routes are called
// over the app, so query parsing is the real thing too.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHarness, type Harness } from '../helpers/app';

const USER = '44444444-4444-4444-8444-444444444444';

const mocks = { check: vi.fn(), claim: vi.fn() };

let h: Harness;

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.check.mockResolvedValue({ ok: true, available: true, reason: 'ok' });
  mocks.claim.mockResolvedValue({ ok: true, claimed: true });
  h = await createHarness(() => ({ usernames: { check: mocks.check, claim: mocks.claim } }));
});

const check = (query: string) => h.call('GET', `/api/auth/username-available${query}`);
const claim = async (body: unknown) =>
  h.call('POST', '/api/auth/username', { token: await h.signer.sign(USER), body });

describe('GET /api/auth/username-available', () => {
  it.each([
    ['missing', ''],
    ['empty', '?username='],
    ['an array (?username[]=a)', '?username[]=a&username[]=b'],
    ['repeated (?username=a&username=b)', '?username=a&username=b'],
    ['an object (?username[x]=a)', '?username[x]=a'],
    ['over 64 characters', `?username=${'a'.repeat(65)}`],
  ])('answers 400 when the username is %s, without calling the service', async (_label, query) => {
    const r = await check(query);
    expect(r.status).toBe(400);
    expect(mocks.check).not.toHaveBeenCalled();
  });

  it('passes a 64-character name through — the service owns the 20-character rule', async () => {
    await check(`?username=${'a'.repeat(64)}`);
    expect(mocks.check).toHaveBeenCalledWith('a'.repeat(64), { fresh: false });
  });

  it('asks for a fresh answer only for exactly fresh=1', async () => {
    await check('?username=bob&fresh=1');
    expect(mocks.check).toHaveBeenLastCalledWith('bob', { fresh: true });

    for (const fresh of ['&fresh=true', '&fresh=0', '&fresh=', '&fresh[]=1', '&fresh[x]=1', '&fresh=1&fresh=1']) {
      await check(`?username=bob${fresh}`);
      expect(mocks.check).toHaveBeenLastCalledWith('bob', { fresh: false });
    }
  });

  it('answers 200 with the reason code, uncached', async () => {
    mocks.check.mockResolvedValue({ ok: true, available: false, reason: 'taken' });

    const r = await check('?username=bob');

    expect(r.status).toBe(200);
    expect(r.body).toEqual({ available: false, reason: 'taken' });
    expect(r.headers.get('Cache-Control')).toBe('no-store');
  });

  it('answers 503 when the service could not look', async () => {
    mocks.check.mockResolvedValue({ ok: false, reason: 'unavailable' });

    const r = await check('?username=bob');

    expect(r.status).toBe(503);
    expect(r.body).toEqual({ error: expect.any(String) });
  });
});

describe('POST /api/auth/username', () => {
  it('answers 200 claimed for a successful claim', async () => {
    const r = await claim({ username: 'New_Name' });
    expect(mocks.claim).toHaveBeenCalledWith(USER, 'New_Name');
    expect(r.body).toEqual({ claimed: true, reason: 'ok' });
  });

  it('answers 200 with the reason when the name is refused', async () => {
    mocks.claim.mockResolvedValue({ ok: true, claimed: false, reason: 'already-chosen' });
    const r = await claim({ username: 'New_Name' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ claimed: false, reason: 'already-chosen' });
  });

  it.each([
    ['no body', undefined],
    ['a non-string username', { username: 42 }],
    ['an over-long username', { username: 'a'.repeat(65) }],
  ])('answers 400 for %s', async (_label, body) => {
    const r = await claim(body);
    expect(r.status).toBe(400);
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it('answers 503 when the service is unavailable', async () => {
    mocks.claim.mockResolvedValue({ ok: false, reason: 'unavailable' });
    const r = await claim({ username: 'New_Name' });
    expect(r.status).toBe(503);
  });

  it('needs a valid token', async () => {
    const r = await h.call('POST', '/api/auth/username', { body: { username: 'New_Name' } });
    expect(r.status).toBe(401);
    expect(mocks.claim).not.toHaveBeenCalled();
  });
});

describe('POST /api/auth/login', () => {
  it('signs in by username without saying which part was wrong', async () => {
    const id = '55555555-5555-4555-8555-555555555555';
    h.supabase.tables.profiles.push({ id, username: 'aziz' });
    h.supabase.users.set(id, 'aziz@example.com');
    h.supabase.passwords.set('aziz@example.com', 'hunter2');

    const ok = await h.call('POST', '/api/auth/login', { body: { identifier: ' aziz ', password: 'hunter2' } });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ session: { access_token: 'at', refresh_token: 'rt' } });

    const wrong = await h.call('POST', '/api/auth/login', { body: { identifier: 'aziz', password: 'guess' } });
    const unknown = await h.call('POST', '/api/auth/login', { body: { identifier: 'nobody', password: 'guess' } });
    expect(wrong.status).toBe(401);
    expect(unknown).toMatchObject({ status: 401, body: wrong.body });
  });

  it.each([
    ['no identifier', { password: 'pw' }],
    ['a blank identifier', { identifier: '   ', password: 'pw' }],
    ['an object identifier', { identifier: { $ne: null }, password: 'pw' }],
    ['a password past bcrypt’s 72', { identifier: 'aziz', password: 'p'.repeat(73) }],
    ['an identifier past 320', { identifier: `${'a'.repeat(310)}@example.com`, password: 'pw' }],
  ])('answers 400 for %s, before any lookup', async (_label, body) => {
    const r = await h.call('POST', '/api/auth/login', { body });
    expect(r.status).toBe(400);
    expect(h.supabase.signIns).toEqual([]);
  });
});
