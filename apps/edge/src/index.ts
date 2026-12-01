// The Worker entry: the REST app, the cron handler and the Durable Object classes.
//
// First import, on purpose: zod must be jitless before any schema is parsed.
import './zodConfig';
import { createApp } from './app';
import { depsFromEnv } from './deps';
import type { Env } from './env';
import { runNightly } from './scheduled';

export { PlayerSession } from './do/PlayerSession';
export { RateLimiter } from './do/RateLimiter';
export { UsernameFilter } from './do/UsernameFilter';

const app = createApp(depsFromEnv);

export default {
  fetch: app.fetch,
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(runNightly(env));
  },
} satisfies ExportedHandler<Env>;
