// The username filter's upkeep. What matters is that it never answers "free"
// for a name it should know about: one from a build, a poll, or a claim made
// in the middle of a build. And that it stops answering, rather than guess, once
// it has not refreshed for a while.
//
// Ported from apps/api/src/services/__tests__/usernameFilter.service.test.ts.
// Upkeep is driven by explicit `tick`s and a fake clock; the edge filter has no
// timers at all, so Render's start/stop timer tests became tests of
// `upkeepDue`, which is how the UsernameFilter object decides to tick, and the
// snapshot that carries the filter across an eviction is new.
//
// The fake below runs the real filters, orders and ranges over an in-memory
// table, so paging bugs (a skipped row, an endless loop) show up here.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FILTER_PAGE_SIZE,
  FILTER_POLL_MS,
  FILTER_POLL_OVERLAP_MS,
  FILTER_REBUILD_MS,
  FILTER_STALE_AFTER_MS,
  FILTER_STATS_MS,
  createUsernameFilter,
  type FilterClient,
  type UsernameFilter,
} from '../../src/services/usernameFilter';

type Row = { id: string; username: string; created_at: string };
type Op = [string, ...unknown[]];

const T0 = Date.parse('2026-10-29T12:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();

let rows: Row[];
let queries: Op[][];
let failQueries: boolean;
/** Runs inside every query, before it answers — for interleaving a claim. */
let onQuery: ((ops: Op[]) => void) | null;
let clock: number;
let log: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> };

/**
 * A timestamp in microseconds, as Postgres keeps it. Date.parse stops at
 * milliseconds, which would make `.000900` and `.000950` one instant and hand
 * the comparison to the id.
 */
function micros(ts: string): bigint {
  const fraction = /\.(\d+)/.exec(ts)?.[1] ?? '';
  const wholeSecondMs = Date.parse(ts.replace(/\.\d+/, ''));
  if (Number.isNaN(wholeSecondMs)) throw new Error(`fake: unreadable timestamp ${ts}`);
  return BigInt(wholeSecondMs) * 1000n + BigInt(fraction.padEnd(6, '0').slice(0, 6));
}

const compareTimestamps = (a: string, b: string) => {
  const [x, y] = [micros(a), micros(b)];
  return x < y ? -1 : x > y ? 1 : 0;
};

/** The poll's keyset filter, `created_at.gt."T",and(created_at.eq."T",id.gt.ID)`, and nothing else. */
function keysetAfter(expr: string): (r: Row) => boolean {
  const m = /^created_at\.gt\."([^"]+)",and\(created_at\.eq\."\1",id\.gt\.([^)]+)\)$/.exec(expr);
  if (!m) throw new Error(`fake: unexpected or() filter ${expr}`);
  const at = m[1];
  return (r) => {
    const order = compareTimestamps(r.created_at, at);
    return order > 0 || (order === 0 && r.id > m[2]);
  };
}

function run(ops: Op[], head: boolean) {
  if (failQueries) return { data: null, count: null, error: { message: 'connection refused' } };
  if (head) return { data: null, count: rows.length, error: null };

  let result = [...rows];
  const orders: { column: keyof Row; ascending: boolean }[] = [];
  let slice: [number, number] | null = null;
  for (const [name, ...args] of ops) {
    if (name === 'gt') result = result.filter((r) => r[args[0] as keyof Row] > (args[1] as string));
    if (name === 'gte') {
      result = result.filter((r) => compareTimestamps(r.created_at, args[1] as string) >= 0);
    }
    if (name === 'or') result = result.filter(keysetAfter(args[0] as string));
    if (name === 'order') {
      const opts = args[1] as { ascending?: boolean } | undefined;
      orders.push({ column: args[0] as keyof Row, ascending: opts?.ascending ?? true });
    }
    if (name === 'limit') slice = [0, args[0] as number];
    if (name === 'range') slice = [args[0] as number, (args[1] as number) + 1];
  }
  result.sort((a, b) => {
    for (const { column, ascending } of orders) {
      const order =
        column === 'created_at'
          ? compareTimestamps(a[column], b[column])
          : a[column] === b[column]
            ? 0
            : a[column] < b[column]
              ? -1
              : 1;
      if (order !== 0) return order * (ascending ? 1 : -1);
    }
    return 0;
  });
  return { data: slice ? result.slice(...slice) : result, count: null, error: null };
}

function fakeClient(): FilterClient {
  return {
    from: () => ({
      select: (columns: string, opts?: { head?: boolean }) => {
        const ops: Op[] = [['select', columns]];
        queries.push(ops);
        const record =
          (name: string) =>
          (...args: unknown[]) => {
            ops.push([name, ...args]);
            return b;
          };
        const b: Record<string, unknown> = {
          order: record('order'),
          limit: record('limit'),
          range: record('range'),
          gt: record('gt'),
          gte: record('gte'),
          or: record('or'),
          then(resolve: (r: unknown) => unknown, reject: (e: unknown) => unknown) {
            onQuery?.(ops);
            return Promise.resolve(run(ops, !!opts?.head)).then(resolve, reject);
          },
        };
        return b;
      },
    }),
  } as unknown as FilterClient;
}

const row = (n: number, username: string, createdAt = T0 - 60_000): Row => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  username,
  created_at: iso(createdAt),
});

function makeFilter(enabled = true): UsernameFilter {
  return createUsernameFilter({
    client: () => fakeClient(),
    enabled: () => enabled,
    now: () => clock,
    log: log as never,
  });
}

/** Queries that read pages of names (not the count or the high-water read). */
const pageReads = () => queries.filter((ops) => ops[0][1] === 'id, username');
const pollReads = () => queries.filter((ops) => ops[0][1] === 'id, username, created_at');

beforeEach(() => {
  rows = [row(1, 'Bob'), row(2, 'alice')];
  queries = [];
  failQueries = false;
  onQuery = null;
  clock = T0;
  log = { info: vi.fn(), warn: vi.fn() };
});

describe('building', () => {
  it('answers not-ready until the first build, then from the filter', async () => {
    const filter = makeFilter();
    expect(filter.check('bob')).toBe('not-ready');

    await filter.tick();

    expect(filter.check('bob')).toBe('maybe-taken');
    expect(filter.check('nobody_here')).toBe('definitely-free');
  });

  it('folds case the way the unique index does', async () => {
    const filter = makeFilter();
    await filter.tick();
    expect(filter.check('BOB')).toBe('maybe-taken');
    expect(filter.check('Alice')).toBe('maybe-taken');
  });

  it('pages by id through more than one page, and misses nobody', async () => {
    rows = Array.from({ length: 2 * FILTER_PAGE_SIZE + 500 }, (_, i) => row(i + 1, `player_${i}`));
    const filter = makeFilter();

    await filter.tick();

    expect(pageReads()).toHaveLength(3);
    expect(rows.every((r) => filter.check(r.username) === 'maybe-taken')).toBe(true);
  });

  it('keeps a claim made while the build is paging', async () => {
    const filter = makeFilter();
    onQuery = (ops) => {
      if (ops[0][1] === 'id, username') filter.add('Claimed_Mid_Build');
    };

    await filter.tick();

    expect(filter.check('claimed_mid_build')).toBe('maybe-taken');
  });
});

describe('staying fresh', () => {
  it('learns a sign-up the database trigger wrote, at the next poll', async () => {
    const filter = makeFilter();
    await filter.tick();
    expect(filter.check('newcomer')).toBe('definitely-free');

    clock += FILTER_POLL_MS;
    rows.push(row(3, 'newcomer', clock - 1_000));
    await filter.tick();

    expect(pollReads()).toHaveLength(1);
    expect(filter.check('newcomer')).toBe('maybe-taken');
  });

  it('catches an insert that committed late with an older created_at', async () => {
    const filter = makeFilter();
    await filter.tick(); // high-water mark: Bob's and alice's created_at, T0 - 60 s

    clock += FILTER_POLL_MS;
    // Created before the mark but committed after the build read it.
    rows.push(row(3, 'late_commit', T0 - 60_000 - FILTER_POLL_OVERLAP_MS / 2));
    await filter.tick();

    expect(filter.check('late_commit')).toBe('maybe-taken');
  });

  it('starts each poll an overlap behind the newest row it has seen', async () => {
    const filter = makeFilter();
    await filter.tick();
    clock += FILTER_POLL_MS;
    await filter.tick();

    const gte = pollReads()[0].find(([name]) => name === 'gte');
    expect(gte).toEqual(['gte', 'created_at', iso(T0 - 60_000 - FILTER_POLL_OVERLAP_MS)]);
  });

  it('pages a poll by (created_at, id), so an account deleted mid-poll skips no one', async () => {
    const filter = makeFilter();
    await filter.tick();

    clock += FILTER_POLL_MS;
    const fresh = Array.from({ length: FILTER_PAGE_SIZE + 2 }, (_, i) =>
      row(100 + i, `newcomer_${i}`, clock - 10_000 + i),
    );
    rows.push(...fresh);
    // Between the first page and the second, an account from the first page
    // goes. An offset would now step past the first row of the second page.
    onQuery = (ops) => {
      if (ops.some(([name]) => name === 'or')) rows = rows.filter((r) => r !== fresh[0]);
    };
    await filter.tick();

    expect(pollReads()).toHaveLength(2);
    expect(fresh.slice(1).every((r) => filter.check(r.username) === 'maybe-taken')).toBe(true);
  });

  it('pages through a batch that shares one created_at, breaking the tie by id', async () => {
    const filter = makeFilter();
    await filter.tick();

    clock += FILTER_POLL_MS;
    const batch = Array.from({ length: 2 * FILTER_PAGE_SIZE + 1 }, (_, i) => row(100 + i, `batch_${i}`, clock - 1_000));
    rows.push(...batch);
    await filter.tick();

    expect(pollReads()).toHaveLength(3);
    expect(batch.every((r) => filter.check(r.username) === 'maybe-taken')).toBe(true);
  });

  it('keeps microseconds at a page boundary: a later row with a smaller id is not skipped', async () => {
    const filter = makeFilter();
    await filter.tick();

    clock += FILTER_POLL_MS;
    const at = clock - 10_000;
    // `.000900` and `.000950`: one millisecond, two instants.
    const micro = (us: number) => iso(at).replace('Z', `${us}Z`);
    // Page one is Bob and alice, the filler, and the boundary row last.
    const filler = Array.from({ length: FILTER_PAGE_SIZE - 3 }, (_, i) => row(100 + i, `filler_${i}`, at - 5_000));
    const boundary = { ...row(900_000, 'boundary'), created_at: micro(900) };
    const later = { ...row(50, 'later_smaller_id'), created_at: micro(950) };
    rows.push(...filler, boundary, later);
    await filter.tick();

    expect(pollReads()).toHaveLength(2);
    expect(filter.check('boundary')).toBe('maybe-taken');
    expect(filter.check('later_smaller_id')).toBe('maybe-taken');
  });

  it('the fake orders timestamps by their microseconds', () => {
    expect(micros('2026-10-29T12:00:00.000900Z') < micros('2026-10-29T12:00:00.000950Z')).toBe(true);
    expect(micros('2026-10-29T12:00:00.000900Z') > micros('2026-10-29T12:00:00.000Z')).toBe(true);
    expect(micros('2026-10-29T12:00:00.5+00:00')).toBe(micros('2026-10-29T12:00:00.500000Z'));
  });

  it('learns a claim at once, which no poll could see', async () => {
    const filter = makeFilter();
    await filter.tick();
    filter.add('Fresh_Claim');
    expect(filter.check('fresh_claim')).toBe('maybe-taken');
  });

  it('stops answering once it has not refreshed for too long, and resumes after', async () => {
    const filter = makeFilter();
    await filter.tick();

    failQueries = true;
    clock += FILTER_POLL_MS;
    await filter.tick();
    expect(filter.check('nobody_here')).toBe('definitely-free'); // still within the window

    clock = T0 + FILTER_STALE_AFTER_MS + 1;
    expect(filter.check('nobody_here')).toBe('not-ready');
    expect(filter.check('bob')).toBe('not-ready');

    failQueries = false;
    clock += 10 * 60_000; // past any backoff
    await filter.tick();
    expect(filter.check('nobody_here')).toBe('definitely-free');
  });

  it('rebuilds daily, which drops deleted accounts', async () => {
    const filter = makeFilter();
    await filter.tick();
    for (let i = 1; i <= 5; i++) {
      clock += FILTER_POLL_MS;
      await filter.tick();
    }
    expect(filter.check('bob')).toBe('maybe-taken');

    rows = rows.filter((r) => r.username !== 'Bob'); // account deleted
    clock = T0 + FILTER_REBUILD_MS;
    queries = [];
    await filter.tick();

    expect(pageReads()).toHaveLength(1);
    expect(filter.check('bob')).toBe('definitely-free');
  });

  it('rebuilds on demand, whatever its age (the daily cron)', async () => {
    const filter = makeFilter();
    await filter.tick();
    rows = rows.filter((r) => r.username !== 'Bob');
    queries = [];

    await expect(filter.rebuild()).resolves.toBe('built');

    expect(pageReads()).toHaveLength(1);
    expect(filter.check('bob')).toBe('definitely-free');
  });

  it('a rebuild that arrives during a poll waits for it, then still builds', async () => {
    const filter = makeFilter();
    await filter.tick();
    clock += FILTER_POLL_MS;
    rows = rows.filter((r) => r.username !== 'Bob');
    queries = [];

    // A sign-up check's poll is in flight when the daily cron's rebuild comes.
    const poll = filter.tick();
    const rebuild = filter.rebuild();
    await Promise.all([poll, rebuild]);

    expect(pollReads()).toHaveLength(1);
    expect(pageReads()).toHaveLength(1);
    expect(filter.check('bob')).toBe('definitely-free');
  });

  it('a rebuild that waited still rejects when its own build fails', async () => {
    const filter = makeFilter();
    await filter.tick();
    clock += FILTER_POLL_MS;

    const poll = filter.tick();
    failQueries = true;
    const rebuild = filter.rebuild();
    await poll;
    await expect(rebuild).rejects.toThrow(/failed/);
  });

  it('rebuilds bigger once it holds more names than it was sized for', async () => {
    const filter = makeFilter();
    await filter.tick();

    clock += FILTER_POLL_MS;
    // Past the 10,000 floor by more than the ~1% that `size` undercounts.
    rows = Array.from({ length: 10_500 }, (_, i) => row(i + 1, `player_${i}`, clock - 1_000));
    await filter.tick(); // a poll adds them all
    expect(pageReads()).toHaveLength(1);

    clock += FILTER_POLL_MS;
    await filter.tick();
    expect(pageReads()).toHaveLength(1 + Math.ceil(10_500 / FILTER_PAGE_SIZE));
    expect(log.info).toHaveBeenLastCalledWith(expect.stringContaining('capacity 21000'));
  });
});

describe('failures', () => {
  it('stays not-ready while it cannot build, warns once, and backs off', async () => {
    failQueries = true;
    const filter = makeFilter();

    await filter.tick();
    expect(filter.check('anyone')).toBe('not-ready');
    expect(log.warn).toHaveBeenCalledTimes(1);

    const before = queries.length;
    clock += FILTER_POLL_MS - 1; // inside the first backoff
    expect(filter.upkeepDue()).toBe(false);
    await filter.tick();
    expect(queries.length).toBe(before);

    clock += 1;
    expect(filter.upkeepDue()).toBe(true);
    await filter.tick(); // retried, failed again
    expect(queries.length).toBeGreaterThan(before);
    expect(log.warn).toHaveBeenCalledTimes(1);

    failQueries = false;
    clock += 10 * 60_000;
    await filter.tick();
    expect(filter.check('anyone')).toBe('definitely-free');
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('recovered'));
  });
});

// Render ran upkeep on two setIntervals. A Durable Object holds no timer, so
// the object asks `upkeepDue` on each check and ticks in the background.
describe('when upkeep is due (no timers)', () => {
  it('does nothing when switched off', async () => {
    const filter = makeFilter(false);
    expect(filter.upkeepDue()).toBe(false);
    await filter.tick();
    // Says so: the cron must not report a rebuild that never ran.
    await expect(filter.rebuild()).resolves.toBe('off');
    expect(queries).toEqual([]);
    expect(filter.check('bob')).toBe('not-ready');
  });

  it('a rebuild without a Supabase client builds nothing and says so', async () => {
    const filter = createUsernameFilter({ client: () => null, enabled: () => true, now: () => clock, log: log as never });
    await expect(filter.rebuild()).resolves.toBe('no-client');
    expect(queries).toEqual([]);
    expect(filter.check('bob')).toBe('not-ready');
  });

  it('is due before the first build, not again until a poll interval has passed, then due again', async () => {
    const filter = makeFilter();
    expect(filter.upkeepDue()).toBe(true);
    await filter.tick();
    expect(filter.check('bob')).toBe('maybe-taken');
    expect(filter.upkeepDue()).toBe(false);

    clock += FILTER_POLL_MS - 1;
    expect(filter.upkeepDue()).toBe(false);
    clock += 1;
    expect(filter.upkeepDue()).toBe(true);
    await filter.tick();
    expect(pollReads()).toHaveLength(1);
    expect(filter.upkeepDue()).toBe(false);
  });

  it('is not due while a tick is already running, so two never overlap', async () => {
    const filter = makeFilter();
    let dueDuringTick: boolean | null = null;
    onQuery = () => {
      dueDuringTick ??= filter.upkeepDue();
    };
    await filter.tick();
    expect(dueDuringTick).toBe(false);
  });
});

describe('carrying the filter across an eviction', () => {
  it('restores an identical filter, and the restored one still learns', async () => {
    const filter = makeFilter();
    await filter.tick();
    filter.add('Claimed_Name');
    const snapshot = filter.snapshot()!;

    const revived = makeFilter();
    expect(revived.restore(structuredClone(snapshot))).toBe(true);
    for (const name of ['bob', 'ALICE', 'claimed_name']) expect(revived.check(name)).toBe('maybe-taken');
    expect(revived.check('nobody_here')).toBe('definitely-free');

    // It resumes polling from the saved high-water mark, not from scratch.
    clock += FILTER_POLL_MS;
    queries = [];
    rows.push(row(3, 'after_eviction', clock - 1_000));
    await revived.tick();
    expect(pageReads()).toHaveLength(0);
    expect(revived.check('after_eviction')).toBe('maybe-taken');
  });

  it('a snapshot older than the stale window answers not-ready until a poll succeeds', async () => {
    const filter = makeFilter();
    await filter.tick();
    const snapshot = filter.snapshot()!;

    clock += FILTER_STALE_AFTER_MS + 1;
    const revived = makeFilter();
    revived.restore(snapshot);
    expect(revived.check('nobody_here')).toBe('not-ready');
    expect(revived.upkeepDue()).toBe(true);
    await revived.tick();
    expect(revived.check('nobody_here')).toBe('definitely-free');
  });

  it('refuses a malformed snapshot, leaving the next upkeep to build', () => {
    const filter = makeFilter();
    const bad = {
      bloom: { capacity: 10_000, falsePositiveRate: 0.01, seeds: [1, 2], distinct: 0, array: new Uint8Array(3) },
      builtAt: T0,
      refreshedAt: T0,
      highWater: null,
    };
    expect(filter.restore(bad as never)).toBe(false);
    expect(filter.check('bob')).toBe('not-ready');
    expect(filter.upkeepDue()).toBe(true);
  });

  it('bumps its revision only for changes worth saving', async () => {
    const filter = makeFilter();
    const r0 = filter.revision;
    await filter.tick(); // build
    const r1 = filter.revision;
    expect(r1).toBeGreaterThan(r0);

    clock += FILTER_POLL_MS;
    await filter.tick(); // a poll that only re-sees known names
    expect(filter.revision).toBe(r1);

    filter.add('bob'); // already in the filter
    expect(filter.revision).toBe(r1);
    filter.add('Brand_New');
    expect(filter.revision).toBeGreaterThan(r1);
  });

  it('a name a poll learned is saved even when a later page of that poll fails', async () => {
    const filter = makeFilter();
    await filter.tick();

    // The first page brings new names; the second page fails. The names are in
    // the filter, so the next save must include them: a retried poll may add
    // no new bits and leave the high-water mark where it is.
    clock += FILTER_POLL_MS;
    rows.push(...Array.from({ length: FILTER_PAGE_SIZE + 1 }, (_, i) => row(100 + i, `player_${i}`, clock - 1_000)));
    onQuery = (ops) => {
      if (ops.some(([name]) => name === 'or')) failQueries = true;
    };
    const before = filter.revision;
    await filter.tick();

    expect(filter.check('player_0')).toBe('maybe-taken');
    expect(filter.revision).toBeGreaterThan(before);
  });
});

describe('the summary line', () => {
  it('reports the false-positive rate over free names, then resets', () => {
    const filter = makeFilter();
    for (let i = 0; i < 98; i++) filter.note('skipped');
    filter.note('false-positive', 20);
    filter.note('false-positive', 40);
    filter.note('taken', 30);
    clock += FILTER_STATS_MS;

    filter.logStats();

    const line = log.info.mock.calls.at(-1)?.[0] as string;
    expect(line).toContain('last 60 min');
    expect(line).toContain('101 checks');
    expect(line).toContain('98 answered without the database');
    expect(line).toContain('2 false positives (2.0% of free names)');
    expect(line).toContain('3 lookups, mean 30 ms, max 40 ms');

    log.info.mockClear();
    filter.logStats();
    expect(log.info).not.toHaveBeenCalled();
  });

  it('prints once its window is an hour old, when a check asks', () => {
    const filter = makeFilter();
    filter.note('skipped');

    clock += FILTER_STATS_MS - 1;
    filter.logStatsIfDue();
    expect(log.info).not.toHaveBeenCalled();

    clock += 1;
    filter.logStatsIfDue();
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('1 checks'));
  });

  it('prints nothing for an hour with no checks', () => {
    const filter = makeFilter();
    clock += FILTER_STATS_MS;
    filter.logStatsIfDue();
    expect(log.info).not.toHaveBeenCalled();
  });
});
