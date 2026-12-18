// Cron triggers. Production only (wrangler.jsonc): staging shares the account's
// daily quotas and needs neither job.
//
// Daily, `17 4 * * *`: the Supabase keep-alive (the free project pauses after 7
// idle days; see the Oct 29 outage) and the username filter rebuild. The work
// runs in the UsernameFilter object, because a cron invocation of the Worker
// has the same 10 ms CPU budget as a request. Phase 7 adds the hourly quota
// check.
import type { Env } from './env';
import { logger, setLogLevel } from './util/logger';

export async function runNightly(env: Env): Promise<void> {
  setLogLevel(env.LOG_LEVEL);
  try {
    const result = await env.USERNAME_FILTER.get(env.USERNAME_FILTER.idFromName('global')).nightly();
    // Either half failing is the job failing: the keep-alive exists so the
    // project never idles into a pause, and a failed rebuild leaves a stale
    // filter. The object already logged why.
    const failed = [
      result.keepAlive === 'failed' && 'Supabase keep-alive',
      result.rebuild === 'failed' && 'username filter rebuild',
    ].filter(Boolean);
    if (failed.length > 0) throw new Error(`Nightly upkeep: ${failed.join(' and ')} failed`);
    logger.info('Nightly upkeep done', result);
    // Skipped: no SUPABASE_URL or SUPABASE_SECRET_KEY, which every route already
    // reports. A SUPABASE_URL that is set but refused fails the run above instead.
    if (result.keepAlive === 'skipped') logger.warn('Supabase keep-alive: skipped');
  } catch (err) {
    logger.error('Nightly upkeep failed:', err);
    // Rethrown so the invocation shows as failed in the dashboard.
    throw err;
  }
}
