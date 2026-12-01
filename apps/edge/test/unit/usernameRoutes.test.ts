// Which limiter guards which username route. A mix-up here is invisible in every
// other test and only shows up in production: put the availability check on
// the auth limiter and a person typing in the sign-up form locks themselves out
// of signing in.
// Ported from apps/api/src/__tests__/usernameRoutes.test.ts. Render inspected
// the Express router's handler chain; here the requests are made and the
// limiter calls recorded, which checks the same thing from the outside.
import { describe, expect, it } from 'vitest';
import { escapeLike } from '../../src/util/escapeLike';
import { createHarness } from '../helpers/app';

const families = (h: { limiterHits: { family: string }[] }) => h.limiterHits.map((x) => x.family);

describe('username routes', () => {
  it('guards the availability check with its own limiter, never the auth one, and needs no token', async () => {
    const h = await createHarness();
    const r = await h.call('GET', '/api/auth/username-available?username=fresh_name');
    expect(r.status).toBe(200);
    expect(families(h)).toEqual(['usernameCheck']);
  });

  it('keeps the auth limiter on sign-in', async () => {
    const h = await createHarness();
    await h.call('POST', '/api/auth/login', { body: { identifier: 'someone', password: 'pw' } });
    expect(families(h)).toEqual(['auth']);
  });

  it('rate-limits the claim before authenticating it', async () => {
    const h = await createHarness();
    // No token: requireAuth refuses, but the strict limiter has already counted it.
    const r = await h.call('POST', '/api/auth/username', { body: { username: 'New_Name' } });
    expect(r.status).toBe(401);
    expect(families(h)).toEqual(['strict']);
  });

  it('counts each family separately, per address', async () => {
    const h = await createHarness();
    const from = (ip: string) => ({ headers: { 'cf-connecting-ip': ip } });
    await h.call('GET', '/api/auth/username-available?username=abc', from('203.0.113.1'));
    await h.call('GET', '/api/auth/username-available?username=abc', from('203.0.113.2'));
    expect(h.limiterHits).toEqual([
      { family: 'usernameCheck', key: '203.0.113.1' },
      { family: 'usernameCheck', key: '203.0.113.2' },
    ]);
  });
});

describe('escapeLike', () => {
  it('escapes all three LIKE metacharacters and nothing else', () => {
    expect(escapeLike('b_b')).toBe('b\\_b');
    expect(escapeLike('100%')).toBe('100\\%');
    expect(escapeLike('a\\b')).toBe('a\\\\b');
    expect(escapeLike('plain')).toBe('plain');
  });
});
