// The Worker in workerd, with no nodejs_compat: routing, headers, real ES256
// token verification against the run's JWKS, and zod validation running
// jitless (Workers forbid `new Function`).
import { describe, expect, it } from 'vitest';
import { foreignToken } from '../helpers/tokens';
import { freshId, request, testSigner } from './helpers';

const PROD = 'https://game-explorer-site.vercel.app';

describe('health', () => {
  it('GET /health answers what Render answered', async () => {
    const res = await request('/health');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; timestamp: string };
    expect(body.status).toBe('ok');
    expect(Number.isNaN(Date.parse(body.timestamp))).toBe(false);
  });

  it('GET /api/health too, behind the address limit', async () => {
    expect((await request('/api/health')).status).toBe(200);
  });

  it('an unknown route is a JSON 404', async () => {
    const res = await request('/api/nope');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
  });
});

describe('headers', () => {
  it('sends the secure headers a JSON API needs', async () => {
    const res = await request('/health');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(res.headers.get('strict-transport-security')).toMatch(/max-age=\d+/);
  });

  it('answers a preflight from the web app, cached for ten minutes', async () => {
    const res = await request('/api/users/friends', {
      method: 'OPTIONS',
      headers: { origin: PROD, 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe(PROD);
    expect(res.headers.get('access-control-max-age')).toBe('600');
  });
});

describe('REST auth with real tokens', () => {
  it('a valid ES256 token is accepted', async () => {
    const token = await (await testSigner()).sign(freshId());
    const res = await request('/api/games/live', { token });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ games: [] });
  });

  it.each([
    ['no token', async () => undefined],
    ['an expired token', async () => (await testSigner()).sign(freshId(), { expiresIn: -60 })],
    ['a token from another key', async () => foreignToken(freshId())],
    ['garbage', async () => 'not.a.jwt'],
  ])('%s is a 401', async (_label, make) => {
    const res = await request('/api/games/live', { token: await make() });
    expect(res.status).toBe(401);
  });
});

describe('validation in workerd (zod, jitless)', () => {
  it('a malformed game id is a 400, a well-formed unknown one a 404', async () => {
    const token = await (await testSigner()).sign(freshId());
    expect((await request('/api/games/not-a-uuid', { token })).status).toBe(400);
    expect((await request(`/api/games/${freshId()}`, { token })).status).toBe(404);
  });

  it('a malformed body is a 400 before any database call', async () => {
    const token = await (await testSigner()).sign(freshId());
    const res = await request('/api/users/blocks', {
      method: 'POST',
      token,
      body: { targetUserId: { $ne: null } },
      headers: { 'cf-connecting-ip': '192.0.2.10' },
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid request' });
  });

  it('a body over 32 KB is a 413', async () => {
    const res = await request('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ identifier: 'x'.repeat(40 * 1024), password: 'pw' }),
      headers: { 'cf-connecting-ip': '192.0.2.11' },
    });
    expect(res.status).toBe(413);
  });
});
