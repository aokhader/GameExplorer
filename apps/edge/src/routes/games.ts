// /api/games: the caller's game in progress, the spectate list, one game.
// Ported from apps/api/src/routes/game.routes.ts and controllers/game.controller.ts.
//
// The routes, their auth and their validation are final. Until Phase 4 the
// edge hosts no games, so `deps.games` answers "none" (services/games.ts).
import { Hono } from 'hono';
import { RestSchemas } from '@gameexplorer/protocol/schemas';
import type { AppEnv } from '../deps';
import { requireAuth } from '../http/auth';
import { validate, validParams } from '../http/validate';

export function gameRoutes(): Hono<AppEnv> {
  const router = new Hono<AppEnv>();

  router.get('/active', requireAuth, async (c) => {
    const game = await c.get('deps').games.activeFor(c.get('userId'));
    return c.json({ game });
  });

  // 15 s while visible is what the spectate lobbies will poll (plan, decision 9).
  router.get('/live', requireAuth, async (c) => {
    const games = await c.get('deps').games.live();
    return c.json({ games });
  });

  router.get('/:gameId', requireAuth, validate({ params: RestSchemas.gameIdParams }), async (c) => {
    const { gameId } = validParams<{ gameId: string }>(c);
    const game = await c.get('deps').games.get(gameId);
    if (!game) return c.json({ error: 'Game not found' }, 404);
    return c.json(game);
  });

  // There was a `POST /invite` here on Render. No client called it — both use
  // the `create_invite_link` socket event — and it never validated its input
  // (security audit v2, WS5-31). It was removed there and is not ported.

  return router;
}
