// The username Bloom filter: which names are definitely free, without asking
// the database. Plan and measurements: project-docs/username-bloom-filter-plan.md.
//
// The username service consults it after the grammar, reserved and profanity
// rules and before the database. "Definitely free" answers the sign-up form
// directly; anything else — "maybe taken", not built yet, gone stale — is a
// database lookup exactly as before. A Bloom filter has no false "not here", so
// the only wrong answer it can give comes from a name newer than its last
// refresh. That is the same race two people typing the same name already have:
// the unique index decides, and the form rechecks with `fresh`, which skips the
// filter.
//
// Where the names come from, and why each path exists:
//   - build: every username, paged by id. Runs when there is no filter, daily
//     (the production cron, and any upkeep a day after the last build), and
//     whenever the filter passes its capacity. The new filter is swapped in only
//     once it is complete, so there is never a moment without one.
//   - poll: rows created since the last high-water mark, minus an overlap for
//     inserts that commit late. New sign-ups are written by the
//     on_auth_user_created DATABASE trigger, not by this server, so polling is
//     the only way it hears of them. Adding a name twice is harmless, so the
//     overlap costs nothing.
//   - add(): a claim through the username service. A claim UPDATEs the row and
//     changes no timestamp, so no poll can see it.
//   - Deleted accounts and names replaced by a claim stay in the filter until
//     the next build. That is a false positive, which only costs a lookup.
//
// Ported from apps/api/src/services/usernameFilter.service.ts. What changed:
//   - No timers. Render polled every 30 s on setInterval; a Durable Object must
//     not hold a timer. The UsernameFilter object runs `tick` itself when a
//     check finds upkeep due (`upkeepDue`), so a quiet site makes no database
//     calls at all, and the daily cron runs `rebuild`.
//   - The summary line prints when a check finds its window an hour old
//     (`logStatsIfDue`). A window still open when the object is evicted is lost:
//     there is no shutdown hook.
//   - `snapshot` / `restore`, so the object keeps its filter in storage and an
//     eviction costs one poll, not a rebuild. `revision` says when to save.
import { BloomFilter, type BloomSnapshot } from '../util/bloomFilter';
import { logger } from '../util/logger';
import type { AdminClient } from './supabase';

export const FILTER_FALSE_POSITIVE_RATE = 0.01;
/** Never sized below this, so a young site does not rebuild every few sign-ups. */
export const FILTER_MIN_CAPACITY = 10_000;
export const FILTER_PAGE_SIZE = 1_000;
/** How long a refresh stays fresh enough not to poll again. */
export const FILTER_POLL_MS = 30_000;
/** How far behind the high-water mark each poll starts, for late-committing inserts. */
export const FILTER_POLL_OVERLAP_MS = 2 * 60_000;
/** With no successful refresh for this long, the filter stops answering. */
export const FILTER_STALE_AFTER_MS = 2 * 60_000;
export const FILTER_REBUILD_MS = 24 * 60 * 60_000;
/** Ceiling on the wait after repeated failures; the first retry is FILTER_POLL_MS. */
export const FILTER_MAX_BACKOFF_MS = 5 * 60_000;
export const FILTER_STATS_MS = 60 * 60_000;

export type FilterAnswer = 'definitely-free' | 'maybe-taken' | 'not-ready';

/** How one availability check went, for the summary line. */
export type FilterOutcome =
  /** The filter answered "free"; no database lookup. */
  | 'skipped'
  /** "Maybe", and the database found it taken. */
  | 'taken'
  /** "Maybe", but the database found it free: a false positive. */
  | 'false-positive'
  /** Not built yet, stale, or switched off: looked up. */
  | 'not-ready'
  /** The caller asked for a fresh answer: looked up. */
  | 'fresh';

/** What the UsernameFilter object keeps in storage. Structured-clonable. */
export interface FilterSnapshot {
  bloom: BloomSnapshot;
  builtAt: number;
  refreshedAt: number;
  highWater: number | null;
}

interface Stats {
  /** When this window began, so a partial one says how long it covers. */
  since: number;
  outcomes: Record<FilterOutcome, number>;
  lookups: number;
  lookupMsTotal: number;
  lookupMsMax: number;
}

const emptyStats = (since: number): Stats => ({
  since,
  outcomes: { skipped: 0, taken: 0, 'false-positive': 0, 'not-ready': 0, fresh: 0 },
  lookups: 0,
  lookupMsTotal: 0,
  lookupMsMax: 0,
});

/** The queries the filter makes: a narrow slice of the PostgREST client. */
export type FilterClient = Pick<AdminClient, 'from'>;

export interface UsernameFilterOptions {
  client: () => FilterClient | null;
  /** False switches the filter off: every check goes to the database. */
  enabled: () => boolean;
  now?: () => number;
  log?: Pick<typeof logger, 'info' | 'warn'>;
}

const key = (name: string) => name.toLowerCase();

type Row = { id?: unknown; username?: unknown; created_at?: unknown };

export function createUsernameFilter(options: UsernameFilterOptions) {
  const now = options.now ?? Date.now;
  const log = options.log ?? logger;

  let filter: BloomFilter | null = null;
  let builtAt = 0;
  let refreshedAt = 0;
  /** Newest created_at seen, in ms, by the DATABASE's clock. Null for an empty table. */
  let highWater: number | null = null;
  /** Settles when the refresh in flight ends; null when none is. Never rejects. */
  let running: Promise<void> | null = null;
  /** Claims made while a build is paging; applied to the new filter at the swap. */
  let pendingAdds: string[] | null = null;
  let failures = 0;
  let retryAt = 0;
  /** Bumped by anything worth saving: a build, a poll that saw rows, a claim. */
  let revision = 0;
  let stats = emptyStats(now());

  async function build(admin: FilterClient): Promise<void> {
    const { count, error: countError } = await admin.from('profiles').select('id', { count: 'exact', head: true });
    if (countError) throw new Error(`count failed: ${countError.message}`);

    // The high-water mark is read BEFORE paging. A row inserted while the pages
    // are read has a created_at at or after it, so the first poll finds any row
    // the pages missed.
    const { data: newest, error: newestError } = await admin
      .from('profiles')
      .select('created_at')
      .order('created_at', { ascending: false })
      .limit(1);
    if (newestError) throw new Error(`high-water read failed: ${newestError.message}`);
    const mark = timestamp((newest as Row[] | null)?.[0]?.created_at);

    const next = new BloomFilter(Math.max(FILTER_MIN_CAPACITY, 2 * (count ?? 0)), FILTER_FALSE_POSITIVE_RATE);
    pendingAdds = [];
    try {
      // Keyset paging by id, not offsets: a deletion mid-build would shift an
      // offset and skip a row, and a skipped row is a false "free".
      let after: string | null = null;
      for (;;) {
        let page = admin.from('profiles').select('id, username').order('id').limit(FILTER_PAGE_SIZE);
        if (after !== null) page = page.gt('id', after);
        const { data, error } = await page;
        if (error) throw new Error(`page read failed: ${error.message}`);
        const rows = (data ?? []) as Row[];
        for (const row of rows) {
          if (typeof row.username === 'string') next.add(key(row.username));
        }
        if (rows.length < FILTER_PAGE_SIZE) break;
        after = String(rows[rows.length - 1].id);
      }
      for (const name of pendingAdds) next.add(key(name));
    } finally {
      pendingAdds = null;
    }

    filter = next;
    highWater = mark;
    builtAt = refreshedAt = now();
    revision++;
    log.info(
      `Username filter built: ${next.size} names, capacity ${next.capacity}, ` +
        `${Math.round(next.byteLength / 1024)} KiB`,
    );
  }

  async function poll(admin: FilterClient, current: BloomFilter): Promise<void> {
    const since = highWater === null ? null : new Date(highWater - FILTER_POLL_OVERLAP_MS).toISOString();
    let newest = highWater;
    // Keyset paging on (created_at, id), as the build pages by id, not offsets.
    // An account deleted between two pages would shift an offset past a row,
    // and once the high-water mark moved on, no later poll would read it: a
    // taken name answering "free" until the next build. The id breaks ties, so
    // a batch inserted in one transaction (one created_at) still pages.
    let after: { createdAt: string; id: string } | null = null;
    for (;;) {
      let page = admin
        .from('profiles')
        .select('id, username, created_at')
        .order('created_at')
        .order('id')
        .limit(FILTER_PAGE_SIZE);
      if (since !== null) page = page.gte('created_at', since);
      if (after !== null) {
        // Quoted: a timestamp holds `:` and `.`, which PostgREST's filter
        // grammar reserves.
        const at = `"${after.createdAt}"`;
        page = page.or(`created_at.gt.${at},and(created_at.eq.${at},id.gt.${after.id})`);
      }
      const { data, error } = await page;
      if (error) throw new Error(`poll failed: ${error.message}`);
      const rows = (data ?? []) as Row[];
      for (const row of rows) {
        // Counted per name rather than once at the end, so a name from an
        // early page is still saved when a later page fails.
        if (typeof row.username === 'string' && current.add(key(row.username))) revision++;
        const at = timestamp(row.created_at);
        if (at !== null && (newest === null || at > newest)) newest = at;
      }
      if (rows.length < FILTER_PAGE_SIZE) break;
      const last = rows[rows.length - 1];
      after = { createdAt: String(last.created_at), id: String(last.id) };
    }
    if (newest !== highWater) revision++;
    highWater = newest;
    refreshedAt = now();
  }

  /** One unit of upkeep: build if one is due (or forced), otherwise poll. Never two at once. */
  async function tick(force = false): Promise<void> {
    if (!options.enabled()) return;
    // An ordinary tick skips while another runs. A forced build waits it out
    // and then builds: skipping let a sign-up check's poll pre-empt the daily
    // cron's rebuild, which then reported a build that never happened (PR #19).
    while (force && running) await running;
    if (running || (!force && now() < retryAt)) return;
    const admin = options.client();
    if (!admin) return;
    let finished!: () => void;
    running = new Promise<void>((resolve) => (finished = resolve));
    try {
      const current = filter;
      if (force || !current || now() - builtAt >= FILTER_REBUILD_MS || current.size > current.capacity) {
        await build(admin);
      } else {
        await poll(admin, current);
      }
      if (failures > 0) log.info(`Username filter recovered after ${failures} failed refresh(es)`);
      failures = 0;
      retryAt = 0;
    } catch (err) {
      failures++;
      const wait = Math.min(FILTER_POLL_MS * 2 ** (failures - 1), FILTER_MAX_BACKOFF_MS);
      retryAt = now() + wait;
      // A forced build is the daily cron's: its caller reports the failure, so
      // the run shows as failed rather than as done with a stale filter.
      if (force) throw err;
      // Once, then quiet: a database outage would otherwise log on every upkeep.
      if (failures === 1) {
        log.warn(
          `Username filter refresh failed (checks fall back to the database): ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } finally {
      running = null;
      finished();
    }
  }

  function logStats(): void {
    const { since, outcomes, lookups, lookupMsTotal, lookupMsMax } = stats;
    stats = emptyStats(now());
    const checks = Object.values(outcomes).reduce((sum, n) => sum + n, 0);
    if (checks === 0) return;
    const minutes = Math.max(1, Math.round((now() - since) / 60_000));
    const free = outcomes.skipped + outcomes['false-positive'];
    const fpRate = free > 0 ? ((100 * outcomes['false-positive']) / free).toFixed(1) : '0.0';
    log.info(
      `Username filter, last ${minutes} min: ${checks} checks, ${outcomes.skipped} answered without the database, ` +
        `${outcomes['false-positive']} false positives (${fpRate}% of free names), ` +
        `${outcomes.taken} taken, ${outcomes['not-ready']} not ready, ${outcomes.fresh} fresh; ` +
        `${lookups} lookups, mean ${lookups ? Math.round(lookupMsTotal / lookups) : 0} ms, ` +
        `max ${Math.round(lookupMsMax)} ms; ${filter?.size ?? 0} names in the filter`,
    );
  }

  return {
    tick: () => tick(false),

    /**
     * Build now, whatever the filter's age: after the refresh in flight, if
     * one is. The daily cron's entry point. Rejects if the build fails. Says
     * whether it built, so the cron never reports a build that did not happen:
     * `off` while switched off, `no-client` without a Supabase client.
     */
    async rebuild(): Promise<'built' | 'off' | 'no-client'> {
      if (!options.enabled()) return 'off';
      if (!options.client()) return 'no-client';
      // With both, a forced tick always builds (after any refresh in flight) or throws.
      await tick(true);
      return 'built';
    },

    /**
     * Whether `tick` would do anything now: there is no filter, or the last
     * refresh is a poll interval old, or a build is due. False while switched
     * off, while a tick runs, and inside a failure backoff.
     */
    upkeepDue(): boolean {
      if (!options.enabled() || running || now() < retryAt) return false;
      if (!filter) return true;
      return (
        now() - refreshedAt >= FILTER_POLL_MS || now() - builtAt >= FILTER_REBUILD_MS || filter.size > filter.capacity
      );
    },

    /** What the filter says about `name`. Case-insensitive, like the unique index. */
    check(name: string): FilterAnswer {
      if (!options.enabled() || !filter || now() - refreshedAt > FILTER_STALE_AFTER_MS) return 'not-ready';
      return filter.mightContain(key(name)) ? 'maybe-taken' : 'definitely-free';
    },

    /** A name that just became taken through this server. */
    add(name: string): void {
      if (filter?.add(key(name))) revision++;
      if (pendingAdds) {
        pendingAdds.push(name);
        revision++;
      }
    },

    note(outcome: FilterOutcome, lookupMs?: number): void {
      stats.outcomes[outcome]++;
      if (lookupMs !== undefined) {
        stats.lookups++;
        stats.lookupMsTotal += lookupMs;
        stats.lookupMsMax = Math.max(stats.lookupMsMax, lookupMs);
      }
    },

    /** Prints and resets the summary once its window is FILTER_STATS_MS old. */
    logStatsIfDue(): void {
      if (now() - stats.since >= FILTER_STATS_MS) logStats();
    },

    /** Changes worth saving since the filter was made. Compare, don't interpret. */
    get revision(): number {
      return revision;
    },

    snapshot(): FilterSnapshot | null {
      if (!filter) return null;
      return { bloom: filter.snapshot(), builtAt, refreshedAt, highWater };
    },

    /** Adopt a saved filter. A malformed snapshot is ignored: the next upkeep builds. */
    restore(snapshot: FilterSnapshot): boolean {
      try {
        filter = BloomFilter.restore(snapshot.bloom);
      } catch {
        return false;
      }
      builtAt = snapshot.builtAt;
      refreshedAt = snapshot.refreshedAt;
      highWater = snapshot.highWater;
      return true;
    },

    logStats,
  };
}

export type UsernameFilter = ReturnType<typeof createUsernameFilter>;

function timestamp(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}
