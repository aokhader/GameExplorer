// Shared by the workers tests: real tokens for the run's key, requests to the
// Worker, and a fake Supabase reached over `fetch`.
//
// The Durable Objects run in the same isolate as the tests, so a spy on
// `globalThis.fetch` catches their PostgREST and Auth calls too. The fake
// answers only the requests these services make, from a `profiles` table.
import { env, exports } from 'cloudflare:workers';
import { vi } from 'vitest';
import { signerFromBindings, type TestSigner } from '../helpers/tokens';

let signer: TestSigner | null = null;

export async function testSigner(): Promise<TestSigner> {
  signer ??= await signerFromBindings(env.TEST_PRIVATE_JWK, env.TEST_JWKS!);
  return signer;
}

export function request(
  path: string,
  init: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<Response> {
  const headers: Record<string, string> = { ...init.headers };
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  let body: string | undefined;
  if (init.body !== undefined) {
    body = typeof init.body === 'string' ? init.body : JSON.stringify(init.body);
    headers['content-type'] ??= 'application/json';
  }
  return exports.default.fetch(`https://edge.test${path}`, { method: init.method ?? 'GET', headers, body });
}

/** A distinct v4-shaped id per call, so tests never share an object. */
let counter = 0;
export function freshId(): string {
  counter++;
  return `c0000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
}

export interface ProfileRow {
  id: string;
  username: string;
  created_at: string;
}

export interface SupabaseHttpFake {
  profiles: ProfileRow[];
  /** Every request the fake answered: method and path with query. */
  requests: string[];
  /** Page reads of a filter build (select=id,username). */
  pageReads(): number;
  pollReads(): number;
  /** Requests this returns true for answer 503, as an outage would. */
  failWhen: ((method: string, path: string) => boolean) | null;
  restore(): void;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/**
 * A timestamp in microseconds, as Postgres keeps it. Date.parse stops at
 * milliseconds, which would make `.000900` and `.000950` one instant.
 */
function micros(ts: string): bigint {
  const fraction = /\.(\d+)/.exec(ts)?.[1] ?? '';
  const wholeSecondMs = Date.parse(ts.replace(/\.\d+/, ''));
  if (Number.isNaN(wholeSecondMs)) throw new Error(`fakeSupabase: unreadable timestamp ${ts}`);
  return BigInt(wholeSecondMs) * 1000n + BigInt(fraction.padEnd(6, '0').slice(0, 6));
}

function compareTimestamps(a: string, b: string): number {
  const [x, y] = [micros(a), micros(b)];
  return x < y ? -1 : x > y ? 1 : 0;
}

function orderBy(rows: ProfileRow[], order: string | null): ProfileRow[] {
  if (!order) return rows;
  const keys = order.split(',').map((part) => {
    const [col, dir] = part.split('.');
    return { col: col as keyof ProfileRow, asc: dir !== 'desc' };
  });
  return [...rows].sort((a, b) => {
    for (const { col, asc } of keys) {
      const order =
        col === 'created_at' ? compareTimestamps(a[col], b[col]) : a[col] === b[col] ? 0 : a[col] < b[col] ? -1 : 1;
      if (order !== 0) return order * (asc ? 1 : -1);
    }
    return 0;
  });
}

/** Replaces fetch with a fake Supabase for the rest of the test. */
export function fakeSupabase(profiles: ProfileRow[] = []): SupabaseHttpFake {
  const fake: SupabaseHttpFake = {
    profiles,
    requests: [],
    pageReads: () => fake.requests.filter((r) => /select=id%2Cusername(&|$)/.test(r)).length,
    pollReads: () => fake.requests.filter((r) => r.includes('select=id%2Cusername%2Ccreated_at')).length,
    failWhen: null,
    restore: () => spy.mockRestore(),
  };
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    fake.requests.push(`${req.method} ${url.pathname}${url.search}`);
    if (!url.hostname.endsWith('supabase.example.test')) throw new Error(`unexpected fetch to ${url.hostname}`);
    if (fake.failWhen?.(req.method, `${url.pathname}${url.search}`)) {
      return json({ message: 'simulated outage' }, 503);
    }

    if (url.pathname === '/rest/v1/rpc/profile_ids_for_username') {
      const { p_name } = (await req.json()) as { p_name: string };
      const ids = fake.profiles.filter((p) => p.username.toLowerCase() === p_name.toLowerCase()).slice(0, 2);
      return json(ids.map((p) => ({ id: p.id })));
    }

    if (url.pathname === '/rest/v1/profiles') {
      let rows = [...fake.profiles];
      const p = url.searchParams;
      const id = p.get('id');
      if (id?.startsWith('gt.')) rows = rows.filter((r) => r.id > id.slice(3));
      const created = p.get('created_at');
      if (created?.startsWith('gte.')) rows = rows.filter((r) => compareTimestamps(r.created_at, created.slice(4)) >= 0);
      // The poll's keyset, and only that: after (created_at, id).
      const or = p.get('or');
      if (or !== null) {
        const m = /^\(created_at\.gt\."([^"]+)",and\(created_at\.eq\."\1",id\.gt\.([^)]+)\)\)$/.exec(or);
        if (!m) throw new Error(`fakeSupabase: unexpected or=${or}`);
        rows = rows.filter((r) => {
          const order = compareTimestamps(r.created_at, m[1]);
          return order > 0 || (order === 0 && r.id > m[2]);
        });
      }
      const total = rows.length;
      rows = orderBy(rows, p.get('order'));
      const offset = Number(p.get('offset') ?? 0);
      const limit = p.get('limit');
      rows = rows.slice(offset, limit === null ? undefined : offset + Number(limit));
      const prefer = req.headers.get('prefer') ?? '';
      const range = { 'content-range': `${rows.length ? `${offset}-${offset + rows.length - 1}` : '*'}/${total}` };
      if (req.method === 'HEAD') return new Response(null, { status: 200, headers: prefer.includes('count') ? range : {} });
      const columns = (p.get('select') ?? '*').split(',');
      const picked = rows.map((r) => (columns[0] === '*' ? r : Object.fromEntries(columns.map((c) => [c, r[c as keyof ProfileRow]]))));
      return json(picked, 200, prefer.includes('count') ? range : {});
    }

    if (url.pathname === '/auth/v1/token') {
      return json({ error: 'invalid_grant', error_description: 'Invalid login credentials' }, 400);
    }

    return json({ message: `fake Supabase has no ${req.method} ${url.pathname}` }, 404);
  });
  return fake;
}

export const iso = (ms: number) => new Date(ms).toISOString();
