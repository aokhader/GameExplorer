// The Worker's whole Supabase surface: PostgREST through @supabase/postgrest-js,
// plus three plain `fetch` calls to Supabase Auth (admin get-user, admin
// delete-user, the password grant). Never supabase-js: its first request after
// an idle gap used the whole 10 ms of Free-plan CPU (Phase 0, Q3).
//
// The shapes mirror the supabase-js calls apps/api made (`from`, `rpc`,
// `auth.admin.getUserById`, `auth.admin.deleteUser`, `auth.signInWithPassword`)
// so the services port line for line, and so a test can hand any service a fake
// with the same surface. Nothing here throws for an HTTP failure: each call
// resolves with `{ data, error }`, as supabase-js does.
import { PostgrestClient } from '@supabase/postgrest-js';
import { logger } from '../util/logger';

type Rest = PostgrestClient;

export interface AuthError {
  status?: number;
  code?: string;
  message: string;
}

export interface AdminAuthApi {
  getUserById(id: string): Promise<{ data: { user: { id?: string; email?: string | null } | null }; error: AuthError | null }>;
  deleteUser(id: string): Promise<{ data: unknown; error: AuthError | null }>;
}

/** Service-role access: bypasses RLS. Server-side only, never handed to a client. */
export interface AdminClient {
  from: Rest['from'];
  rpc: Rest['rpc'];
  auth: { admin: AdminAuthApi };
}

export interface AuthSession {
  access_token: string;
  refresh_token: string;
}

/** The public key's one use here: the password grant for username sign-in. */
export interface AnonClient {
  auth: {
    signInWithPassword(credentials: { email: string; password: string }): Promise<{
      data: { session: AuthSession | null };
      error: AuthError | null;
    }>;
  };
}

export type Fetch = typeof fetch;

/**
 * Every request here carries a key in `apikey` (and a password grant carries
 * the password in its body), so none follows a redirect. Fetch drops
 * Authorization on a cross-origin redirect but not `apikey`, and a 307/308
 * resends the body. With `manual` a redirect comes back as the 3xx itself,
 * which every caller already treats as a failure. (Workers has no `error`
 * mode.) Supabase does not redirect these endpoints, so nothing legitimate is
 * lost.
 *
 * Called through a closure: a bare `fetch` reference throws "Illegal invocation" on Workers.
 */
const defaultFetch: Fetch = (input, init) => fetch(input, { ...init, redirect: 'manual' });

const API_VERSION = '2024-01-01';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function keyHeaders(key: string): Record<string, string> {
  // What supabase-js sends: the key as `apikey` and as the bearer. Supabase's
  // gateway accepts an sb_secret_/sb_publishable_ key in both places.
  return { apikey: key, Authorization: `Bearer ${key}`, 'X-Client-Info': 'gameexplorer-edge' };
}

function errorMessage(body: unknown, fallback: string): string {
  if (body && typeof body === 'object') {
    const b = body as Record<string, unknown>;
    for (const field of ['msg', 'message', 'error_description', 'error']) {
      if (typeof b[field] === 'string') return b[field] as string;
    }
  }
  return fallback;
}

async function authCall(
  fetchImpl: Fetch,
  method: 'GET' | 'POST' | 'DELETE',
  url: string,
  key: string,
  body?: unknown,
): Promise<{ data: unknown; error: AuthError | null }> {
  const headers: Record<string, string> = { ...keyHeaders(key), 'X-Supabase-Api-Version': API_VERSION };
  const init: RequestInit = { method, headers };
  if (method !== 'GET') {
    headers['Content-Type'] = 'application/json;charset=UTF-8';
    init.body = JSON.stringify(body ?? {});
  }
  let res: Response;
  try {
    res = await fetchImpl(url, init);
  } catch (err) {
    return { data: null, error: { status: 0, message: err instanceof Error ? err.message : String(err) } };
  }
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    /* an empty or non-JSON body; the status says enough */
  }
  if (!res.ok) {
    const code = json && typeof json === 'object' ? (json as { code?: unknown; error_code?: unknown }) : {};
    return {
      data: null,
      error: {
        status: res.status,
        code: typeof code.error_code === 'string' ? code.error_code : typeof code.code === 'string' ? code.code : undefined,
        message: errorMessage(json, `HTTP ${res.status}`),
      },
    };
  }
  return { data: json, error: null };
}

export function createAdminClient(url: string, secretKey: string, fetchImpl: Fetch = defaultFetch): AdminClient {
  const base = url.replace(/\/+$/, '');
  // retry: false. postgrest-js retries idempotent reads after a sleep, and a
  // sleeping Durable Object is a billed one (no timers in DOs). A failure
  // surfaces as `unavailable` and the client retries, as it did on Render.
  const rest = new PostgrestClient(`${base}/rest/v1`, { headers: keyHeaders(secretKey), fetch: fetchImpl, retry: false });
  const authBase = `${base}/auth/v1`;
  return {
    from: rest.from.bind(rest) as Rest['from'],
    rpc: rest.rpc.bind(rest) as Rest['rpc'],
    auth: {
      admin: {
        async getUserById(id) {
          if (!UUID.test(id)) return { data: { user: null }, error: { message: 'Expected a UUID' } };
          const { data, error } = await authCall(fetchImpl, 'GET', `${authBase}/admin/users/${id}`, secretKey);
          if (error) return { data: { user: null }, error };
          const body = (data ?? {}) as { user?: unknown };
          const user = (body.user ?? body) as { id?: string; email?: string | null };
          return { data: { user }, error: null };
        },
        async deleteUser(id) {
          if (!UUID.test(id)) return { data: null, error: { message: 'Expected a UUID' } };
          return authCall(fetchImpl, 'DELETE', `${authBase}/admin/users/${id}`, secretKey, { should_soft_delete: false });
        },
      },
    },
  };
}

export function createAnonClient(url: string, anonKey: string, fetchImpl: Fetch = defaultFetch): AnonClient {
  const tokenUrl = `${url.replace(/\/+$/, '')}/auth/v1/token?grant_type=password`;
  return {
    auth: {
      async signInWithPassword({ email, password }) {
        const { data, error } = await authCall(fetchImpl, 'POST', tokenUrl, anonKey, {
          email,
          password,
          gotrue_meta_security: {},
        });
        if (error) return { data: { session: null }, error };
        const body = (data ?? {}) as Partial<AuthSession> & { expires_in?: unknown };
        const session =
          typeof body.access_token === 'string' && typeof body.refresh_token === 'string' && body.expires_in != null
            ? { access_token: body.access_token, refresh_token: body.refresh_token }
            : null;
        return { data: { session }, error: null };
      },
    },
  };
}

export interface SupabaseClients {
  /** Null without a usable SUPABASE_URL (see `checkSupabaseUrl`) and SUPABASE_SECRET_KEY. */
  admin: AdminClient | null;
  /** Null without a usable SUPABASE_URL (see `checkSupabaseUrl`) and SUPABASE_ANON_KEY. */
  anon: AnonClient | null;
  /**
   * Why SUPABASE_URL was refused; null when it is usable or unset. A refused URL
   * is a broken deploy, not an unconfigured one: the cron fails on it rather
   * than skipping.
   */
  problem: string | null;
}

let cached: { signature: string; clients: SupabaseClients } | null = null;

/** Hosts a plain-http SUPABASE_URL may name: a local Supabase (`supabase start`) on this machine. */
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * SUPABASE_URL as the base every request is built on, or what is wrong with it.
 * A wrong one is no URL at all, so no client is built and every route that
 * needs one answers 503.
 *
 * Keys go only to https, or to plain http on this machine (a local Supabase
 * from `supabase start`): a key sent over plain http has leaked on the first
 * hop, whatever redirect follows.
 *
 * And it must be the project URL alone. The clients add `/rest/v1` and
 * `/auth/v1` themselves, so a pasted `https://<ref>.supabase.co/rest/v1/` sends
 * every call to `/rest/v1/rest/v1/…`. Supabase answers that with "Invalid path
 * specified in request URL", each route reports it as `unavailable`, and the
 * typo reads as an outage (staging, 2026-12-17).
 *
 * `problem` names the part that is wrong, never the value.
 */
export function checkSupabaseUrl(raw: string | undefined): { url: string; problem: string | null } {
  if (!raw) return { url: '', problem: null };
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { url: '', problem: 'is not a URL' };
  }
  const local = parsed.protocol === 'http:' && LOOPBACK.has(parsed.hostname);
  if (parsed.protocol !== 'https:' && !local) {
    return { url: '', problem: 'is not an https URL (plain http may only name this machine)' };
  }
  if (parsed.username || parsed.password) return { url: '', problem: 'has a user name or password in it' };
  if (!/^\/*$/.test(parsed.pathname)) return { url: '', problem: 'has a path after the host' };
  // The serialized URL, not `search`/`hash`: both are '' for a bare `?` or `#`.
  // Nothing before the query can hold either character by now (no userinfo, no path).
  if (/[?#]/.test(parsed.href)) return { url: '', problem: 'has a query or a fragment' };
  return { url: parsed.origin, problem: null };
}

/** One pair of clients per isolate, rebuilt only if the configuration changes. */
export function supabaseFromEnv(env: {
  SUPABASE_URL?: string;
  SUPABASE_SECRET_KEY?: string;
  SUPABASE_ANON_KEY?: string;
}): SupabaseClients {
  const signature = `${env.SUPABASE_URL ?? ''}\n${env.SUPABASE_SECRET_KEY ?? ''}\n${env.SUPABASE_ANON_KEY ?? ''}`;
  if (cached?.signature === signature) return cached.clients;
  const { url, problem } = checkSupabaseUrl(env.SUPABASE_URL);
  // Once per configuration: the services then report "not configured" per request.
  if (problem) {
    logger.error(
      `SUPABASE_URL ${problem}; set it to the project URL alone, https://<ref>.supabase.co. No Supabase client was built`,
    );
  }
  const clients: SupabaseClients = {
    admin: url && env.SUPABASE_SECRET_KEY ? createAdminClient(url, env.SUPABASE_SECRET_KEY) : null,
    anon: url && env.SUPABASE_ANON_KEY ? createAnonClient(url, env.SUPABASE_ANON_KEY) : null,
    problem,
  };
  cached = { signature, clients };
  return clients;
}
