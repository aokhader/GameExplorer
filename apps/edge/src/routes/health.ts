import type { Context } from 'hono';
import type { AppEnv } from '../deps';

/**
 * GET /health and GET /api/health, the same body Render served. Touches no
 * binding and no database, so it says the Worker is up and nothing more.
 * Phase 7 adds the capacity state (new online games open or closed today).
 */
export function health(c: Context<AppEnv>): Response {
  return c.json({ status: 'ok', timestamp: new Date(c.get('deps').now()).toISOString() });
}
