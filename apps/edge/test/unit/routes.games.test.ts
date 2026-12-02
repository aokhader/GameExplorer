import { describe, expect, it, vi } from 'vitest';
import { ServiceUnavailableError } from '../../src/services/errors';
import type { ActiveGame, GameSummary } from '../../src/services/games';
import { createHarness } from '../helpers/app';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const OPPONENT_ID = '22222222-2222-4222-8222-222222222222';
const GAME_ID = '33333333-3333-4333-8333-333333333333';
const BASE = '/api/games';

async function setup() {
  const games = {
    activeFor: vi.fn<(userId: string) => Promise<ActiveGame | null>>().mockResolvedValue(null),
    live: vi.fn(async (): Promise<{ gameId: string }[]> => []),
    get: vi.fn<(gameId: string) => Promise<GameSummary | null>>().mockResolvedValue(null),
  };
  const h = await createHarness(() => ({ games }));
  return { h, games };
}

describe('game routes', () => {
  it.each(['active', 'live', GAME_ID])('requires authentication before consulting the directory for /%s', async (path) => {
    const { h, games } = await setup();
    expect(await h.call('GET', `${BASE}/${path}`)).toMatchObject({
      status: 401,
      body: { error: 'Authentication required' },
    });
    expect(games.activeFor).not.toHaveBeenCalled();
    expect(games.live).not.toHaveBeenCalled();
    expect(games.get).not.toHaveBeenCalled();
  });

  it('looks up the active game for the token subject and returns it in an envelope', async () => {
    const { h, games } = await setup();
    const game: ActiveGame = {
      gameId: GAME_ID, gameType: 'chess', myColor: 'black',
      opponent: { userId: OPPONENT_ID, username: 'Opponent' },
      status: 'active', timeControl: 'blitz', clocks: null,
    };
    games.activeFor.mockResolvedValue(game);

    const token = await h.signer.sign(USER_ID);
    expect(await h.call('GET', `${BASE}/active?userId=${OPPONENT_ID}`, { token })).toMatchObject({
      status: 200, body: { game },
    });
    expect(games.activeFor).toHaveBeenCalledExactlyOnceWith(USER_ID);
  });

  it('keeps the Phase 2 empty responses distinct for active, live, and missing games', async () => {
    const h = await createHarness();
    const token = await h.signer.sign(USER_ID);
    expect(await h.call('GET', `${BASE}/active`, { token })).toMatchObject({ status: 200, body: { game: null } });
    expect(await h.call('GET', `${BASE}/live`, { token })).toMatchObject({ status: 200, body: { games: [] } });
    expect(await h.call('GET', `${BASE}/${GAME_ID}`, { token })).toMatchObject({
      status: 404, body: { error: 'Game not found' },
    });
  });

  it('returns live games in an envelope and a single game directly', async () => {
    const { h, games } = await setup();
    const game: GameSummary = {
      gameId: GAME_ID, gameType: 'reversi', status: 'active', timeControl: 'rapid',
      white: { userId: USER_ID, username: 'White', rating: 1200 },
      black: { userId: OPPONENT_ID, username: 'Black', rating: 1300 },
    };
    games.live.mockResolvedValue([game]);
    games.get.mockResolvedValue(game);
    const token = await h.signer.sign(USER_ID);

    const live = await h.call('GET', `${BASE}/live`, { token });
    expect(live.status).toBe(200);
    expect(live.body).toEqual({ games: [game] });
    const single = await h.call('GET', `${BASE}/${GAME_ID}`, { token });
    expect(single.status).toBe(200);
    expect(single.body).toEqual(game);
    expect(games.get).toHaveBeenCalledExactlyOnceWith(GAME_ID);
  });

  it('rejects malformed ids without looking up a game', async () => {
    const { h, games } = await setup();
    const token = await h.signer.sign(USER_ID);
    expect(await h.call('GET', `${BASE}/not-a-uuid`, { token })).toMatchObject({
      status: 400, body: { error: 'Invalid request' },
    });
    expect(games.get).not.toHaveBeenCalled();
  });

  it('distinguishes a directory outage from an empty live list', async () => {
    const { h, games } = await setup();
    games.live.mockRejectedValue(new ServiceUnavailableError('internal directory failure'));
    const token = await h.signer.sign(USER_ID);
    expect(await h.call('GET', `${BASE}/live`, { token })).toMatchObject({
      status: 503, body: { error: 'Service temporarily unavailable' },
    });
  });
});
