// An in-memory stand-in for the Worker's Supabase surface (src/services/supabase.ts):
// PostgREST's query builder over plain arrays, `rpc`, and the three Auth calls.
//
// Copied from apps/api/src/__tests__/helpers/supabase-fake.ts and extended, as
// the plan asks, with or/neq/maybeSingle/rpc/admin auth/friendships. Services
// take it by injection, so no `vi.mock` is needed.
//
// Supported chains (every one awaitable):
//   from(t).select(cols[, { count: 'exact', head }]).<filters>.order().limit()/range()
//   ... .single() / .maybeSingle()
//   from(t).insert(rows)[.select()[.single()]]
//   from(t).upsert(row, { onConflict: 'a,b' })
//   from(t).update(values).<filters>[.select()[.single()]]
//   from(t).delete().<filters>
//   filters: eq, neq, gt, gte, lt, lte, in, ilike, or('a.eq.x,and(b.eq.y,c.eq.z)')
//   rpc('profile_ids_for_username', { p_name })
//   auth.admin.getUserById / deleteUser, and the anon client's signInWithPassword
//
// Every executed delete and deleteUser is appended to `ops` (e.g.
// 'delete:user_blocks', 'auth.deleteUser') so tests can assert ordering.
// `failOn(table, ...kinds)` makes those queries answer with an error.
import type { AdminClient, AnonClient } from '../../src/services/supabase';

export type Row = Record<string, unknown>;
type SupaError = { code?: string; status?: number; message: string } | null;
type Filter = (r: Row) => boolean;

/** `col.op.value` and nested `and(...)` / `or(...)`, split on top-level commas. */
function parseOr(expr: string): Filter {
  const terms: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    if (expr[i] === '(') depth++;
    else if (expr[i] === ')') depth--;
    else if (expr[i] === ',' && depth === 0) {
      terms.push(expr.slice(start, i));
      start = i + 1;
    }
  }
  terms.push(expr.slice(start));
  const filters = terms.map(parseTerm);
  return (r) => filters.some((f) => f(r));
}

function parseTerm(term: string): Filter {
  const group = /^(and|or)\((.*)\)$/.exec(term);
  if (group) {
    if (group[1] === 'or') return parseOr(group[2]);
    // and(...): every comma-separated part must hold.
    const parts: Filter[] = [];
    let depth = 0;
    let start = 0;
    const body = group[2];
    for (let i = 0; i <= body.length; i++) {
      const ch = body[i];
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      else if ((ch === ',' && depth === 0) || i === body.length) {
        parts.push(parseTerm(body.slice(start, i)));
        start = i + 1;
      }
    }
    return (r) => parts.every((f) => f(r));
  }
  const [col, op, ...rest] = term.split('.');
  const value = rest.join('.');
  if (op === 'eq') return (r) => String(r[col]) === value;
  if (op === 'neq') return (r) => String(r[col]) !== value;
  throw new Error(`supabase-fake: unsupported or() operator "${op}" in "${term}"`);
}

type QueryKind = 'select' | 'insert' | 'upsert' | 'update' | 'delete';
/** What a query resolves with. `status` as PostgREST would send it, for selects and failures. */
type Result = { data: unknown; error: SupaError; count?: number | null; status?: number };

export interface SupabaseFakeOptions {
  /** Unique column sets per table; a duplicate insert answers 23505. */
  unique?: Record<string, string[][]>;
}

export function createSupabaseFake(options: SupabaseFakeOptions = {}) {
  const tables: Record<string, Row[]> = {
    user_ratings: [],
    games: [],
    user_blocks: [],
    user_reports: [],
    profiles: [],
    friendships: [],
  };
  const unique: Record<string, string[][]> = {
    friendships: [['user_id', 'friend_id']],
    user_ratings: [['user_id', 'game_type']],
    ...options.unique,
  };
  const ops: string[] = [];
  const failDeleteOn = new Set<string>();
  /** Table → the query kinds that answer with an error there. */
  const failOn = new Map<string, Set<QueryKind>>();
  let deleteUserError: SupaError = null;
  let nextSerial = 1;
  /** Auth users: id → email. */
  const users = new Map<string, string>();
  /** Correct passwords, by email. */
  const passwords = new Map<string, string>();
  const signIns: { email: string; password: string }[] = [];

  function from(table: string) {
    const rows = tables[table] ?? (tables[table] = []);
    let kind: QueryKind = 'select';
    let payload: Row[] = [];
    let values: Row = {};
    let onConflict: string[] = [];
    let returning = false;
    let selectOpts: { count?: string; head?: boolean } | undefined;
    let mode: 'all' | 'single' | 'maybeSingle' = 'all';
    const filters: Filter[] = [];
    const orders: { col: string; ascending: boolean }[] = [];
    let slice: [number, number] | null = null;

    const matches = () => rows.filter((r) => filters.every((f) => f(r)));

    function shape(data: Row[]): Result {
      if (mode === 'single') {
        return data.length === 1
          ? { data: data[0], error: null }
          : { data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } };
      }
      if (mode === 'maybeSingle') {
        if (data.length > 1) return { data: null, error: { code: 'PGRST116', message: 'multiple rows returned' } };
        return { data: data[0] ?? null, error: null };
      }
      return { data, error: null };
    }

    function violates(row: Row): boolean {
      return (unique[table] ?? []).some((cols) => rows.some((r) => r !== row && cols.every((c) => r[c] === row[c])));
    }

    function exec(): Result {
      if (failOn.get(table)?.has(kind)) {
        return { data: null, count: null, status: 500, error: { message: `simulated ${kind} failure on ${table}` } };
      }
      switch (kind) {
        case 'select': {
          // Copies, as PostgREST's JSON is: a caller holding a row it read
          // must not see a later write land in it.
          let data = matches().map((r) => ({ ...r }));
          const count = selectOpts?.count ? data.length : null;
          if (orders.length) {
            data.sort((a, b) => {
              for (const { col, ascending } of orders) {
                const x = String(a[col]);
                const y = String(b[col]);
                if (x !== y) return (x < y ? -1 : 1) * (ascending ? 1 : -1);
              }
              return 0;
            });
          }
          if (slice) data = data.slice(...slice);
          if (selectOpts?.head) return { data: null, count, error: null, status: 200 };
          return { ...shape(data), count, status: 200 };
        }
        case 'insert': {
          const added: Row[] = [];
          for (const r of payload) {
            const row: Row = {
              id: table === 'friendships' ? nextSerial++ : crypto.randomUUID(),
              created_at: new Date().toISOString(),
              ...r,
            };
            if (violates(row)) {
              return { data: null, error: { code: '23505', message: `duplicate key value violates unique constraint on ${table}` } };
            }
            rows.push(row);
            added.push(row);
          }
          return returning ? shape(added.map((r) => ({ ...r }))) : { data: null, error: null };
        }
        case 'upsert': {
          for (const row of payload) {
            const idx = onConflict.length ? rows.findIndex((r) => onConflict.every((k) => r[k] === row[k])) : -1;
            if (idx >= 0) rows[idx] = { ...rows[idx], ...row };
            else rows.push({ ...row });
          }
          return { data: null, error: null };
        }
        case 'update': {
          const changed = matches();
          for (const r of changed) Object.assign(r, values);
          return returning ? shape(changed.map((r) => ({ ...r }))) : { data: null, error: null };
        }
        case 'delete': {
          ops.push(`delete:${table}`);
          if (failDeleteOn.has(table)) {
            return { data: null, error: { message: `simulated delete failure on ${table}` } };
          }
          for (let i = rows.length - 1; i >= 0; i--) {
            if (filters.every((f) => f(rows[i]))) rows.splice(i, 1);
          }
          return { data: null, error: null };
        }
      }
    }

    const chain = {
      select(_cols?: string, opts?: { count?: string; head?: boolean }) {
        if (kind === 'select') selectOpts = opts;
        else returning = true;
        return chain;
      },
      insert(newRows: Row | Row[]) {
        kind = 'insert';
        payload = Array.isArray(newRows) ? newRows : [newRows];
        return chain;
      },
      upsert(row: Row | Row[], opts?: { onConflict?: string }) {
        kind = 'upsert';
        payload = Array.isArray(row) ? row : [row];
        onConflict = (opts?.onConflict ?? '').split(',').map((s) => s.trim()).filter(Boolean);
        return chain;
      },
      update(next: Row) {
        kind = 'update';
        values = next;
        return chain;
      },
      delete() {
        kind = 'delete';
        return chain;
      },
      eq(col: string, val: unknown) {
        filters.push((r) => r[col] === val);
        return chain;
      },
      neq(col: string, val: unknown) {
        filters.push((r) => r[col] !== val);
        return chain;
      },
      gt(col: string, val: unknown) {
        filters.push((r) => String(r[col]) > String(val));
        return chain;
      },
      gte(col: string, val: unknown) {
        filters.push((r) => String(r[col]) >= String(val));
        return chain;
      },
      lt(col: string, val: unknown) {
        filters.push((r) => String(r[col]) < String(val));
        return chain;
      },
      lte(col: string, val: unknown) {
        filters.push((r) => String(r[col]) <= String(val));
        return chain;
      },
      in(col: string, vals: unknown[]) {
        filters.push((r) => vals.includes(r[col]));
        return chain;
      },
      ilike(col: string, pattern: string) {
        // Only the escaped-equality form the services send.
        const literal = pattern.replace(/\\(.)/g, '$1').toLowerCase();
        filters.push((r) => String(r[col]).toLowerCase() === literal);
        return chain;
      },
      or(expr: string) {
        filters.push(parseOr(expr));
        return chain;
      },
      order(col: string, opts?: { ascending?: boolean }) {
        orders.push({ col, ascending: opts?.ascending !== false });
        return chain;
      },
      limit(n: number) {
        slice = [0, n];
        return chain;
      },
      range(fromIdx: number, toIdx: number) {
        slice = [fromIdx, toIdx + 1];
        return chain;
      },
      single() {
        mode = 'single';
        return chain;
      },
      maybeSingle() {
        mode = 'maybeSingle';
        return chain;
      },
      then<T>(resolve: (v: Result) => T, reject?: (e: unknown) => T) {
        try {
          return Promise.resolve(exec()).then(resolve, reject);
        } catch (err) {
          return Promise.reject(err).then(resolve, reject);
        }
      },
    };
    return chain;
  }

  async function rpc(fn: string, args: Record<string, unknown>) {
    if (fn === 'profile_ids_for_username') {
      const name = String(args.p_name).toLowerCase();
      const ids = tables.profiles
        .filter((p) => String(p.username).toLowerCase() === name)
        .slice(0, 2)
        .map((p) => ({ id: p.id }));
      return { data: ids, error: null };
    }
    return { data: null, error: { code: 'PGRST202', message: `Could not find the function public.${fn}` } };
  }

  const admin = {
    from,
    rpc,
    auth: {
      admin: {
        async getUserById(id: string) {
          const email = users.get(id);
          return email
            ? { data: { user: { id, email } }, error: null }
            : { data: { user: null }, error: { status: 404, message: 'User not found' } };
        },
        async deleteUser(id: string) {
          ops.push('auth.deleteUser');
          if (!deleteUserError) users.delete(id);
          return { data: null, error: deleteUserError };
        },
      },
    },
  };

  const anon = {
    auth: {
      async signInWithPassword({ email, password }: { email: string; password: string }) {
        signIns.push({ email, password });
        return passwords.get(email) === password
          ? { data: { session: { access_token: 'at', refresh_token: 'rt' } }, error: null }
          : { data: { session: null }, error: { status: 400, message: 'Invalid login credentials' } };
      },
    },
  };

  return {
    admin: admin as unknown as AdminClient,
    anon: anon as unknown as AnonClient,
    /** Direct access to the backing arrays for seeding and assertions. */
    tables,
    /** Ordered log of executed deletes and deleteUser calls. */
    ops,
    users,
    passwords,
    signIns,
    /** Force `.delete()` on a table to resolve with an error. */
    failDeleteOn(table: string) {
      failDeleteOn.add(table);
    },
    /** Make every query of these kinds on a table resolve with an error. */
    failOn(table: string, ...kinds: QueryKind[]) {
      const set = failOn.get(table) ?? new Set<QueryKind>();
      for (const k of kinds) set.add(k);
      failOn.set(table, set);
    },
    /** Make `auth.admin.deleteUser` resolve with this error. */
    setDeleteUserError(err: SupaError) {
      deleteUserError = err;
    },
    reset() {
      for (const t of Object.values(tables)) t.length = 0;
      ops.length = 0;
      failDeleteOn.clear();
      failOn.clear();
      deleteUserError = null;
      users.clear();
      passwords.clear();
      signIns.length = 0;
    },
  };
}

export type SupabaseFake = ReturnType<typeof createSupabaseFake>;
