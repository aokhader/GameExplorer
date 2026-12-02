// Security audit v2, GX-14: the repository is public, and before Wave 6 its
// ignore rules let 9 of 14 likely credential files be committed. Git is asked
// directly, for files that do not exist, so the answer is the one a careless
// `git add -A` would get.
//
// Ported from apps/api/src/__tests__/security/repo-hygiene.test.ts and
// extended for the edge Worker: wrangler's local secrets (`.dev.vars`, and the
// per-environment `.dev.vars.<env>`) and its local state (`.wrangler/`, which
// holds Miniflare's Durable Object storage).
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO = fileURLToPath(new URL('../../../../../', import.meta.url));

function ignored(path: string): boolean {
  const res = spawnSync('git', ['-C', REPO, 'check-ignore', '-q', path]);
  if (res.error) throw res.error;
  // 0 = ignored, 1 = not ignored, anything else = git itself failed.
  if (res.status !== 0 && res.status !== 1) throw new Error(`git check-ignore exited ${res.status}`);
  return res.status === 0;
}

const CREDENTIALS = [
  'apps/mobile/google-services.json',
  'apps/mobile/GoogleService-Info.plist',
  'apps/mobile/credentials.json',
  'apps/mobile/AuthKey_ABC123.p8',
  'apps/mobile/dist.p12',
  'apps/mobile/release.keystore',
  'apps/mobile/release.jks',
  'apps/mobile/.env.production',
  'apps/api/.env.production',
  'apps/api/.env',
  'apps/web/.env.production',
  'secrets.json',
  'apps/mobile/gameexplorergstoreoauth.json',
  'apps/mobile/play-service-account.json',
  'apps/api/signing.key',
  'apps/api/server.pem',
  'packages/db/.env',
  // The edge Worker.
  'apps/edge/.dev.vars',
  'apps/edge/.dev.vars.staging',
  'apps/edge/.dev.vars.production',
  'apps/edge/.env',
  'apps/edge/.e2e.local',
  'apps/edge/.wrangler/state/v3/do/gameexplorer-edge-dev-PlayerSession/db.sqlite',
  'apps/edge/.wrangler/tmp/bundle.js',
];

describe('credential files', () => {
  it.each(CREDENTIALS)('%s cannot be committed by accident', (path) => {
    expect(ignored(path)).toBe(true);
  });

  it('still lets the example environment files be committed', () => {
    expect(ignored('apps/api/.env.example')).toBe(false);
    expect(ignored('apps/edge/.dev.vars.example')).toBe(false);
  });

  it('still lets the Worker configuration be committed', () => {
    expect(ignored('apps/edge/wrangler.jsonc')).toBe(false);
  });
});
