// The last word on a failed request. Ported from
// apps/api/src/middleware/errorHandler.ts, keeping its rules (security audit
// v2, WS5-23):
//   - Only development gets an error's message and stack. PostgREST and
//     Postgres messages can name tables, columns and constraints, and sometimes
//     quote the values.
//   - The body is `{ error: string }`: apiFetch reads `error` as a string.
//   - A client's mistake stays a 4xx ('Invalid request', or 'Request too large').
//   - It logs through the logger, with the route pattern rather than the URL,
//     which carries other users' ids.
// New on the edge: a missing or failing dependency (a secret, a Durable Object,
// a limiter) answers 503.
//
// Hono awaits every handler, so a rejected handler always lands here and the
// client gets an answer at once — the job asyncHandler did for Express (WS5-08).
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { AppEnv } from '../deps';
import { ServiceUnavailableError } from '../services/errors';
import { logger } from '../util/logger';

export const UNAVAILABLE = 'Service temporarily unavailable';

export function handleError(err: Error, c: Context<AppEnv>): Response {
  const log = c.get('deps')?.log ?? logger;

  if (err instanceof ServiceUnavailableError) {
    log.warn(`${c.req.method} ${c.req.routePath}: ${err.message}`, err.cause);
    return c.json({ error: UNAVAILABLE }, 503);
  }

  const status = err instanceof HTTPException ? err.status : null;
  if (status && status >= 400 && status < 500) {
    return c.json({ error: status === 413 ? 'Request too large' : 'Invalid request' }, status);
  }

  log.error(`Unhandled error in ${c.req.method} ${c.req.routePath}:`, err);

  const dev = c.env?.ENVIRONMENT === 'development';
  return c.json(
    {
      error: dev ? err.message : 'Internal server error',
      ...(dev && { stack: err.stack }),
    },
    500,
  );
}

export function notFound(c: Context<AppEnv>): Response {
  return c.json({ error: 'Not found' }, 404);
}
