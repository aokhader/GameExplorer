// The REST app. Ported from apps/api/src/app.ts and routes/index.ts.
//
// Middleware, in order:
//   deps → secure headers (helmet's job) → CORS → [/api] address limit →
//   32 KB body limit → route-level limiters, auth and validation → handler.
// Errors from any of it end in http/errors.ts.
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import type { AppEnv, DepsFactory } from './deps';
import { handleError, notFound } from './http/errors';
import { apiLimit } from './http/limits';
import { authRoutes } from './routes/auth';
import { gameRoutes } from './routes/games';
import { health } from './routes/health';
import { userRoutes } from './routes/users';

/** Bodies here are a few hundred bytes; Render allowed 100 KB. */
export const MAX_BODY_BYTES = 32 * 1024;

/** How long a browser may cache a preflight answer. */
export const CORS_MAX_AGE_SECONDS = 600;

export function createApp(makeDeps: DepsFactory): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use('*', async (c, next) => {
    c.set('deps', makeDeps(c.env));
    await next();
  });

  // A JSON API: nothing it returns should ever render, frame or run.
  app.use(
    '*',
    secureHeaders({
      contentSecurityPolicy: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] },
    }),
  );

  app.use(
    '*',
    cors({
      origin: (origin, c) => (c as Context<AppEnv>).get('deps').cors.allowOrigin(origin),
      credentials: true,
      maxAge: CORS_MAX_AGE_SECONDS,
    }),
  );

  app.get('/health', health);

  app.use('/api/*', apiLimit);
  app.use(
    '/api/*',
    bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json({ error: 'Request too large' }, 413) }),
  );

  app.get('/api/health', health);
  app.route('/api/auth', authRoutes());
  app.route('/api/games', gameRoutes());
  app.route('/api/users', userRoutes());

  app.notFound(notFound);
  app.onError(handleError);
  return app;
}
