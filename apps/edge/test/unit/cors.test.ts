// CORS origin policy. The behaviour that matters: the origins the operator
// names pass, nothing else does (not even a vercel.app project whose name
// starts with ours), and no-Origin requests are allowed.
//
// Ported from apps/api/src/config/__tests__/cors.test.ts. Render built the
// policy from process.env at module load, so each case reloaded the module;
// here it is built from the env it is given. Render also let in every
// `<project>-<anything>.vercel.app` for a vercel.app origin in CORS_ORIGIN;
// the edge does not (PR #19).
import { describe, expect, it } from 'vitest';
import { CORS_MAX_AGE_SECONDS } from '../../src/app';
import { createCorsPolicy } from '../../src/http/cors';
import { createHarness, PROD_ORIGIN } from '../helpers/app';

const PROD = PROD_ORIGIN;
const PREVIEW = 'https://game-explorer-site-muvj7gaed-abdulazizs-projects-5d72a3ac.vercel.app';

describe('isAllowedOrigin', () => {
  it('allows an exact production origin from CORS_ORIGIN', () => {
    expect(createCorsPolicy({ CORS_ORIGIN: PROD }).isAllowedOrigin(PROD)).toBe(true);
  });

  it('rejects a different project on vercel.app', () => {
    const { isAllowedOrigin } = createCorsPolicy({ CORS_ORIGIN: PROD });
    expect(isAllowedOrigin('https://someone-elses-app.vercel.app')).toBe(false);
    // Even one that merely starts differently before the dash.
    expect(isAllowedOrigin('https://game-explorer-evil.vercel.app')).toBe(false);
  });

  it('rejects another account’s project whose name starts with ours', () => {
    const { isAllowedOrigin } = createCorsPolicy({ CORS_ORIGIN: PROD });
    // Its preview, and its own production alias: Render let both in.
    expect(isAllowedOrigin('https://game-explorer-site-evil-123456789-attacker.vercel.app')).toBe(false);
    expect(isAllowedOrigin('https://game-explorer-site-x.vercel.app')).toBe(false);
  });

  it('allows a preview of this project only once it is named', () => {
    expect(createCorsPolicy({ CORS_ORIGIN: PROD }).isAllowedOrigin(PREVIEW)).toBe(false);
    expect(createCorsPolicy({ CORS_ORIGIN: `${PROD}, ${PREVIEW}` }).isAllowedOrigin(PREVIEW)).toBe(true);

    // Or by a pattern the operator writes, here pinned to this account's scope.
    const { isAllowedOrigin } = createCorsPolicy({
      CORS_ORIGIN: PROD,
      CORS_ORIGIN_REGEX: '^https://game-explorer-site-[a-z0-9]+-abdulazizs-projects-5d72a3ac\\.vercel\\.app$',
    });
    expect(isAllowedOrigin(PREVIEW)).toBe(true);
    expect(isAllowedOrigin('https://game-explorer-site-evil-123456789-attacker.vercel.app')).toBe(false);
  });

  it('rejects an unrelated origin', () => {
    expect(createCorsPolicy({ CORS_ORIGIN: PROD }).isAllowedOrigin('https://evil.example.com')).toBe(false);
  });

  it('supports a comma-separated list', () => {
    const { isAllowedOrigin } = createCorsPolicy({ CORS_ORIGIN: `http://localhost:3000, ${PROD}` });
    expect(isAllowedOrigin('http://localhost:3000')).toBe(true);
    expect(isAllowedOrigin(PROD)).toBe(true);
    expect(isAllowedOrigin(PREVIEW)).toBe(false);
  });

  it('honours an explicit CORS_ORIGIN_REGEX escape hatch', () => {
    const { isAllowedOrigin } = createCorsPolicy({
      CORS_ORIGIN: 'http://localhost:3000',
      CORS_ORIGIN_REGEX: '^https://staging\\.example\\.com$',
    });
    expect(isAllowedOrigin('https://staging.example.com')).toBe(true);
    expect(isAllowedOrigin('https://prod.example.com')).toBe(false);
  });

  it('defaults to localhost when CORS_ORIGIN is unset', () => {
    expect(createCorsPolicy({}).isAllowedOrigin('http://localhost:3000')).toBe(true);
  });
});

// CORS_ORIGIN doubles as the source of the public web origin the server puts in
// invite links. Once it became a list, reading it raw produced
// "https://a,https://b/chess/play?invite=…" — so the first entry wins.
describe('publicWebUrl', () => {
  it('returns the only origin when one is configured', () => {
    expect(createCorsPolicy({ CORS_ORIGIN: PROD }).publicWebUrl()).toBe(PROD);
  });

  it('returns the FIRST origin of a comma-separated list, never the joined string', () => {
    const url = createCorsPolicy({ CORS_ORIGIN: `${PROD}, http://localhost:3000` }).publicWebUrl();
    expect(url).toBe(PROD);
    expect(url).not.toContain(',');
  });

  it('tolerates surrounding whitespace and a trailing slash', () => {
    expect(createCorsPolicy({ CORS_ORIGIN: `  ${PROD}/  , http://localhost:3000` }).publicWebUrl()).toBe(PROD);
  });

  it('falls back to localhost when CORS_ORIGIN is unset or blank', () => {
    expect(createCorsPolicy({}).publicWebUrl()).toBe('http://localhost:3000');
    expect(createCorsPolicy({ CORS_ORIGIN: ' , ' }).publicWebUrl()).toBe('http://localhost:3000');
  });
});

// Render's `corsOrigin` callback, now the app's CORS middleware.
describe('the CORS headers the app sends', () => {
  it('allows requests with no Origin (curl, native apps), sending no allow-origin', async () => {
    const h = await createHarness();
    const r = await h.call('GET', '/health');
    expect(r.status).toBe(200);
    expect(r.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('echoes an allowed origin, with credentials', async () => {
    const h = await createHarness();
    const r = await h.call('GET', '/health', { headers: { origin: PROD } });
    expect(r.headers.get('access-control-allow-origin')).toBe(PROD);
    expect(r.headers.get('access-control-allow-credentials')).toBe('true');
  });

  it('does not throw for a blocked origin — it just denies', async () => {
    const h = await createHarness();
    const r = await h.call('GET', '/health', { headers: { origin: 'https://evil.example.com' } });
    expect(r.status).toBe(200);
    expect(r.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('answers a preflight, cached for ten minutes, before any limiter or auth', async () => {
    const h = await createHarness();
    const r = await h.call('OPTIONS', '/api/users/me', {
      headers: {
        origin: PROD,
        'access-control-request-method': 'DELETE',
        'access-control-request-headers': 'authorization, content-type',
      },
    });
    expect(r.status).toBe(204);
    expect(r.headers.get('access-control-allow-origin')).toBe(PROD);
    expect(r.headers.get('access-control-max-age')).toBe(String(CORS_MAX_AGE_SECONDS));
    expect(CORS_MAX_AGE_SECONDS).toBe(600);
    expect(r.headers.get('access-control-allow-methods')).toContain('DELETE');
    expect(r.headers.get('access-control-allow-headers')).toBe('authorization,content-type');
    expect(h.limiterHits).toEqual([]);
  });
});
