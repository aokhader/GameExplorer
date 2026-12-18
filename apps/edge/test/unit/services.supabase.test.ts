import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAdminClient, createAnonClient, supabaseFromEnv } from '../../src/services/supabase';
import { checkSupabaseUrl } from '../../src/util/supabaseUrl';

const URL = 'https://supabase.example.test';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const ADMIN_KEY = 'test-admin-key';
const ANON_KEY = 'test-anon-key';
const credentials = { email: 'player@example.test', password: 'test-password' };

describe('Supabase Auth transport', () => {
  it.each(['direct', 'wrapped'])('reads a user from a %s response', async (shape) => {
    const user = { id: USER_ID, email: credentials.email };
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(shape === 'wrapped' ? { user } : user));
    const { auth } = createAdminClient(`${URL}/`, ADMIN_KEY, fetch);

    await expect(auth.admin.getUserById(USER_ID)).resolves.toEqual({ data: { user }, error: null });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(`${URL}/auth/v1/admin/users/${USER_ID}`, expect.objectContaining({
      method: 'GET',
      headers: expect.objectContaining({ apikey: ADMIN_KEY, Authorization: `Bearer ${ADMIN_KEY}` }),
    }));
  });

  it('requests a hard delete and accepts an empty successful response', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const { auth } = createAdminClient(URL, ADMIN_KEY, fetch);

    await expect(auth.admin.deleteUser(USER_ID)).resolves.toEqual({ data: null, error: null });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(`${URL}/auth/v1/admin/users/${USER_ID}`, expect.objectContaining({
      method: 'DELETE',
      body: JSON.stringify({ should_soft_delete: false }),
    }));
  });

  it('refuses malformed user ids without issuing admin requests', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const { auth } = createAdminClient(URL, ADMIN_KEY, fetch);

    await expect(auth.admin.getUserById('not-a-uuid')).resolves.toEqual({
      data: { user: null }, error: { message: 'Expected a UUID' },
    });
    await expect(auth.admin.deleteUser('not-a-uuid')).resolves.toEqual({
      data: null, error: { message: 'Expected a UUID' },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('uses the public key for the password grant and exposes only the session tokens', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({
      access_token: 'access', refresh_token: 'refresh', expires_in: 3600, user: { email: credentials.email },
    }));
    const { auth } = createAnonClient(`${URL}/`, ANON_KEY, fetch);

    await expect(auth.signInWithPassword(credentials)).resolves.toEqual({
      data: { session: { access_token: 'access', refresh_token: 'refresh' } }, error: null,
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(`${URL}/auth/v1/token?grant_type=password`, expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({ apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}` }),
    }));
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject(credentials);
  });

  it('does not create a session for an incomplete password grant', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({
      access_token: 'access', expires_in: 3600,
    }));
    const { auth } = createAnonClient(URL, ANON_KEY, fetch);
    await expect(auth.signInWithPassword(credentials)).resolves.toEqual({
      data: { session: null }, error: null,
    });
  });

  it('normalizes JSON, non-JSON and network failures without throwing', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ error_code: 'invalid_credentials', msg: 'Invalid login' }, { status: 400 }))
      .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
      .mockRejectedValueOnce(new Error('connection failed'));
    const { auth } = createAnonClient(URL, ANON_KEY, fetch);

    for (const error of [
      { status: 400, code: 'invalid_credentials', message: 'Invalid login' },
      { status: 503, message: 'HTTP 503' },
      { status: 0, message: 'connection failed' },
    ]) {
      await expect(auth.signInWithPassword(credentials)).resolves.toEqual({ data: { session: null }, error });
    }
  });
});

describe('redirects', () => {
  afterEach(() => vi.restoreAllMocks());

  // The real default fetch, not an injected one: that is where the policy lives.
  it('no credentialed request follows a redirect: it comes back as the 3xx, a failure', async () => {
    const redirect = () =>
      new Response(null, { status: 307, headers: { location: 'https://elsewhere.example.test/steal' } });
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => redirect());

    const anon = createAnonClient(URL, ANON_KEY);
    await expect(anon.auth.signInWithPassword(credentials)).resolves.toEqual({
      data: { session: null },
      error: { status: 307, message: 'HTTP 307' },
    });
    const admin = createAdminClient(URL, ADMIN_KEY);
    await expect(admin.auth.admin.getUserById(USER_ID)).resolves.toMatchObject({ error: { status: 307 } });
    const rest = await admin.from('profiles').select('id');
    expect(rest).toMatchObject({ status: 307, data: null });
    expect(rest.error).not.toBeNull();

    expect(spy).toHaveBeenCalledTimes(3);
    for (const [, init] of spy.mock.calls) expect(init?.redirect).toBe('manual');
  });
});

describe('Supabase client configuration', () => {
  it('returns a failed PostgREST read after one request, even when a retry would succeed', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ message: 'Service unavailable' }, { status: 503, headers: { 'Retry-After': '0' } }))
      .mockResolvedValueOnce(Response.json([{ id: USER_ID }]));
    const client = createAdminClient(`${URL}/`, ADMIN_KEY, fetch);

    const result = await client.from('profiles').select('id');
    expect(result).toMatchObject({ status: 503, data: null, error: { message: 'Service unavailable' } });
    expect(fetch).toHaveBeenCalledOnce();
    const [input, init] = fetch.mock.calls[0];
    const headers = new Headers(init?.headers);
    expect(String(input)).toBe(`${URL}/rest/v1/profiles?select=id`);
    expect(headers.get('apikey')).toBe(ADMIN_KEY);
  });

  it('requires the URL and enables each client only when its corresponding key is present', () => {
    expect(supabaseFromEnv({ SUPABASE_SECRET_KEY: ADMIN_KEY, SUPABASE_ANON_KEY: ANON_KEY }))
      .toEqual({ admin: null, anon: null, problem: null });
    expect(supabaseFromEnv({ SUPABASE_URL: URL, SUPABASE_ANON_KEY: ANON_KEY }))
      .toMatchObject({ admin: null, anon: expect.any(Object) });
    expect(supabaseFromEnv({ SUPABASE_URL: URL, SUPABASE_SECRET_KEY: ADMIN_KEY }))
      .toMatchObject({ admin: expect.any(Object), anon: null });
  });

  it.each([
    ['plain http to a remote host', 'http://supabase.example.test'],
    ['a value that is not a URL', 'supabase.example.test'],
    ['another scheme', 'ftp://supabase.example.test'],
  ])('builds no client, so sends no key, for %s', (_label, url) => {
    expect(supabaseFromEnv({ SUPABASE_URL: url, SUPABASE_SECRET_KEY: ADMIN_KEY, SUPABASE_ANON_KEY: ANON_KEY }))
      .toEqual({ admin: null, anon: null, problem: expect.any(String) });
  });

  it.each(['http://127.0.0.1:54321', 'http://localhost:54321', 'http://[::1]:54321'])(
    'allows plain http only to this machine (%s, a local Supabase)',
    (url) => {
      expect(supabaseFromEnv({ SUPABASE_URL: url, SUPABASE_SECRET_KEY: ADMIN_KEY }))
        .toMatchObject({ admin: expect.any(Object) });
    },
  );

  it.each([
    ['the project URL', URL],
    ['a trailing slash', `${URL}/`],
    ['several trailing slashes', `${URL}//`],
    ['an upper-case host', 'https://SUPABASE.example.test'],
  ])('takes %s as the bare origin', (_label, url) => {
    expect(checkSupabaseUrl(url)).toEqual({ url: URL, problem: null });
  });

  it.each([
    ['the REST path', `${URL}/rest/v1/`, 'has a path after the host'],
    ['the REST path without its slash', `${URL}/rest/v1`, 'has a path after the host'],
    ['the Auth path', `${URL}/auth/v1`, 'has a path after the host'],
    ['a query', `${URL}/?apikey=test-admin-key`, 'has a query or a fragment'],
    ['a fragment', `${URL}#settings`, 'has a query or a fragment'],
    ['a bare ? (its `search` is empty)', `${URL}/?`, 'has a query or a fragment'],
    ['a bare ? with no slash', `${URL}?`, 'has a query or a fragment'],
    ['a bare # (its `hash` is empty)', `${URL}/#`, 'has a query or a fragment'],
    ['a user name and password', 'https://admin:test-password@supabase.example.test', 'has a user name or password in it'],
    ['plain http to a remote host', 'http://supabase.example.test', 'is not an https URL (plain http may only name this machine)'],
    ['a value that is not a URL', 'supabase.example.test', 'is not a URL'],
  ])('refuses %s, and says why', (_label, url, problem) => {
    expect(checkSupabaseUrl(url)).toEqual({ url: '', problem });
  });

  it('treats a missing URL as not configured, not as wrong', () => {
    expect(checkSupabaseUrl(undefined)).toEqual({ url: '', problem: null });
    expect(checkSupabaseUrl('')).toEqual({ url: '', problem: null });
  });

  describe('a SUPABASE_URL with a path', () => {
    afterEach(() => vi.restoreAllMocks());

    it('builds no client and logs what to fix, without the value', () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const env = { SUPABASE_URL: `${URL}/rest/v1/`, SUPABASE_SECRET_KEY: ADMIN_KEY, SUPABASE_ANON_KEY: ANON_KEY };

      expect(supabaseFromEnv(env)).toEqual({ admin: null, anon: null, problem: 'has a path after the host' });
      expect(consoleError).toHaveBeenCalledOnce();
      const line = String(consoleError.mock.calls[0][0]);
      expect(JSON.parse(line)).toEqual({
        level: 'error',
        message:
          'SUPABASE_URL has a path after the host; set it to the project URL alone, https://<ref>.supabase.co. No Supabase client was built',
      });
      expect(line).not.toContain('example.test');
      expect(line).not.toContain(ADMIN_KEY);

      // Once per configuration, not once per request.
      supabaseFromEnv({ ...env });
      expect(consoleError).toHaveBeenCalledOnce();
    });

    it('sends requests under the bare origin once the slashes are trimmed', async () => {
      const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json([]));
      const { admin } = supabaseFromEnv({ SUPABASE_URL: `${URL}//`, SUPABASE_SECRET_KEY: ADMIN_KEY });

      expect(admin).not.toBeNull();
      await admin?.from('profiles').select('id');
      expect(String(fetch.mock.calls[0][0])).toBe(`${URL}/rest/v1/profiles?select=id`);
    });
  });

  it('reuses clients for the same configuration and replaces them after a key changes', () => {
    const env = { SUPABASE_URL: URL, SUPABASE_SECRET_KEY: ADMIN_KEY, SUPABASE_ANON_KEY: ANON_KEY };
    const initial = supabaseFromEnv(env);
    expect(supabaseFromEnv({ ...env })).toBe(initial);
    const rotated = supabaseFromEnv({ ...env, SUPABASE_SECRET_KEY: 'rotated-test-key' });
    expect(rotated.admin).not.toBe(initial.admin);
    expect(rotated.admin).not.toBeNull();
  });
});
