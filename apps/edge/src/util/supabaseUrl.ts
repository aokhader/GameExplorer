// The one rule for SUPABASE_URL. The Supabase clients (services/supabase.ts)
// and the token check (util/verifyToken.ts) both build on it, so a URL is
// either good enough for every request the edge sends to Supabase or for none.

/** Hosts a plain-http SUPABASE_URL may name: a local Supabase (`supabase start`) on this machine. */
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * SUPABASE_URL as the base every request is built on, or what is wrong with it.
 * A wrong one is no URL at all: no client is built, so every route that needs
 * one answers 503, and no token can be checked, so a signed-in route answers 500.
 *
 * Keys go only to https, or to plain http on this machine (a local Supabase
 * from `supabase start`): a key sent over plain http has leaked on the first
 * hop, whatever redirect follows. The same holds for the signing keys the token
 * check fetches: read over plain http, they could be swapped on the way.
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
