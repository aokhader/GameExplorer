// One global object: `USERNAME_FILTER.idFromName('global')`.
//
// It answers the sign-up form's "is this name free?" and runs username claims,
// because both need the profanity matcher and the Bloom filter, and neither
// fits the Worker's 10 ms CPU budget (plan, risks). The Worker only routes.
//
// The filter lives in memory and in this object's storage (one row, about
// 12 KiB at today's size), so an eviction costs one poll of new sign-ups, not a
// rebuild. Upkeep has no timer: a check that finds the filter a poll interval
// old refreshes it in the background and is answered meanwhile (by the
// database if the filter is stale). A quiet site therefore makes no database
// calls at all. The production cron calls `nightly` once a day: a Supabase
// keep-alive and a full rebuild.
import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';
import { supabaseFromEnv } from '../services/supabase';
import { createUsernameService, type AvailabilityResult, type ClaimResult } from '../services/username';
import { createUsernameFilter, type FilterSnapshot } from '../services/usernameFilter';
import { logger, setLogLevel } from '../util/logger';

const SNAPSHOT = 'filter';

/** Refused before the filter or the database: only the local rules answer these two reasons. */
const refusedByRules = (result: AvailabilityResult) =>
  result.ok && !result.available && (result.reason === 'invalid-format' || result.reason === 'reserved');

export interface NightlyResult {
  /**
   * A head count on `profiles`, so the free Supabase project never idles into a
   * pause. `skipped` when Supabase is unconfigured (no SUPABASE_URL or
   * SUPABASE_SECRET_KEY); `failed` when SUPABASE_URL is set but refused.
   */
  keepAlive: 'ok' | 'failed' | 'skipped';
  profiles: number | null;
  /**
   * The forced build. `skipped` when the filter is switched off or Supabase is
   * unconfigured; `failed` when the build fails or SUPABASE_URL is refused.
   */
  rebuild: 'ok' | 'failed' | 'skipped';
  /** Names in the filter after the rebuild. */
  filterSize: number | null;
}

export class UsernameFilter extends DurableObject<Env> {
  private readonly filter: ReturnType<typeof createUsernameFilter>;
  private readonly usernames: ReturnType<typeof createUsernameService>;
  /** The filter revision last written to storage. */
  private savedRevision = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    setLogLevel(env.LOG_LEVEL);
    // `this.env`, the same object `nightly` reads, so a test can swap it.
    const client = () => supabaseFromEnv(this.env).admin;
    this.filter = createUsernameFilter({
      client,
      enabled: () => this.env.USERNAME_FILTER_MODE !== 'off',
      log: logger,
    });
    this.usernames = createUsernameService({ client, filter: this.filter, log: logger });
    void ctx.blockConcurrencyWhile(async () => {
      const snapshot = await ctx.storage.get<FilterSnapshot>(SNAPSHOT);
      if (snapshot && this.filter.restore(snapshot)) this.savedRevision = this.filter.revision;
    });
  }

  /**
   * GET /api/auth/username-available. Upkeep starts only after a name passed
   * the rules that need no database: this route is public, and a refused name
   * (bad format, reserved, profane) must not set off a refresh, which can be a
   * full scan of `profiles` (PR #19).
   */
  async check(name: string, fresh: boolean): Promise<AvailabilityResult> {
    const result = await this.usernames.checkAvailability(name, { fresh });
    if (!refusedByRules(result) && this.filter.upkeepDue()) this.ctx.waitUntil(this.upkeep());
    this.filter.logStatsIfDue();
    return result;
  }

  /** POST /api/auth/username. */
  async claim(userId: string, name: string): Promise<ClaimResult> {
    const result = await this.usernames.claim(userId, name);
    await this.save();
    return result;
  }

  /** One refresh now: a build if none exists or one is due, otherwise a poll. */
  async upkeep(): Promise<void> {
    try {
      await this.filter.tick();
      await this.save();
    } catch (err) {
      logger.error('Username filter upkeep failed:', err);
    }
  }

  /**
   * The daily cron (src/scheduled.ts): keep Supabase awake, then rebuild.
   * Failures come back as values, and the cron fails the run on them. A
   * rejection thrown back across RPC was also reported as an unhandled one
   * (the workers tests, PR #19).
   */
  async nightly(): Promise<NightlyResult> {
    const { admin, problem } = supabaseFromEnv(this.env);
    // A SUPABASE_URL that is set but refused builds no client, like an unset
    // one. Skipping would pass the run while the project idles towards a pause,
    // so each half that needs Supabase fails instead. Logged here too: the
    // once-per-configuration line may be days old in a long-lived isolate.
    if (problem) logger.error(`Nightly upkeep cannot reach Supabase: SUPABASE_URL ${problem}`);
    let keepAlive: NightlyResult['keepAlive'] = problem ? 'failed' : 'skipped';
    let profiles: number | null = null;
    if (admin) {
      const { count, error } = await admin.from('profiles').select('id', { count: 'exact', head: true });
      if (error) {
        keepAlive = 'failed';
        logger.warn(`Supabase keep-alive failed: ${error.message}`);
      } else {
        keepAlive = 'ok';
        profiles = count ?? 0;
      }
    }
    let rebuild: NightlyResult['rebuild'];
    try {
      const outcome = await this.filter.rebuild();
      rebuild = outcome === 'built' ? 'ok' : outcome === 'no-client' && problem ? 'failed' : 'skipped';
    } catch (err) {
      rebuild = 'failed';
      logger.error('Username filter rebuild failed:', err);
    }
    await this.save();
    return { keepAlive, profiles, rebuild, filterSize: this.filter.snapshot()?.bloom.distinct ?? null };
  }

  /**
   * Writes the filter only when it changed: rows written are the binding quota.
   * Never throws. The snapshot is a cache of a filter that is already in memory,
   * and the next save retries it; a claim the database has committed must not
   * read as failed because its cache write did.
   */
  private async save(): Promise<void> {
    const revision = this.filter.revision;
    if (revision === this.savedRevision) return;
    const snapshot = this.filter.snapshot();
    if (!snapshot) return;
    try {
      await this.ctx.storage.put(SNAPSHOT, snapshot);
      this.savedRevision = revision;
    } catch (err) {
      logger.error('Username filter snapshot save failed (the next save retries it):', err);
    }
  }
}
