// What wrangler.jsonc must say in every environment. Bindings are not
// inherited by environments, so each one repeats them, and a slip in one
// (a missing code-update strategy, a shared limiter namespace, a cron in
// staging) would only show after a deploy.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { API_LIMIT } from '../../src/http/limits';

/** JSONC → JSON: drop comments (none of the strings here contain `//`), then trailing commas. */
function readJsonc(path: string): Record<string, unknown> {
  const text = readFileSync(path, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/,(\s*[}\]])/g, '$1');
  return JSON.parse(text) as Record<string, unknown>;
}

type Section = {
  name?: string;
  compatibility_flags?: string[];
  durable_objects?: { bindings: { name: string; class_name: string }[]; code_update_strategy?: unknown };
  ratelimits?: { name: string; namespace_id: string; simple: { limit: number; period: number } }[];
  triggers?: { crons: string[] };
  vars?: Record<string, string>;
};

const config = readJsonc(fileURLToPath(new URL('../../wrangler.jsonc', import.meta.url))) as Section & {
  env: Record<string, Section>;
  alias: Record<string, string>;
  migrations: { tag: string; new_sqlite_classes: string[] }[];
};
const sections: [string, Section][] = [['top level', config], ...Object.entries(config.env)];

describe('wrangler.jsonc', () => {
  it('has the two deployable environments', () => {
    expect(Object.keys(config.env).sort()).toEqual(['production', 'staging']);
  });

  it('leaves nodejs_compat off (Phase 0, Q4)', () => {
    expect(config.compatibility_flags).toEqual([]);
    for (const [, s] of sections) expect(s.compatibility_flags ?? []).not.toContain('nodejs_compat');
  });

  it.each(sections)('%s: binds the three objects with deferred code updates, max_delay 900', (_name, s) => {
    expect(s.durable_objects?.bindings.map((b) => `${b.name}=${b.class_name}`).sort()).toEqual([
      'PLAYER_SESSION=PlayerSession',
      'RATE_LIMITER=RateLimiter',
      'USERNAME_FILTER=UsernameFilter',
    ]);
    expect(s.durable_objects?.code_update_strategy).toEqual({ mode: 'deferred', max_delay: 900 });
  });

  it.each(sections)('%s: the API limiter matches src/http/limits.ts', (_name, s) => {
    expect(s.ratelimits).toEqual([
      expect.objectContaining({ name: 'API_LIMITER', simple: { limit: API_LIMIT.limit, period: API_LIMIT.periodSeconds } }),
    ]);
  });

  it('gives every environment its own limiter namespace, so their counts never mix', () => {
    const ids = sections.map(([, s]) => s.ratelimits?.[0].namespace_id);
    expect(new Set(ids).size).toBe(sections.length);
  });

  it('runs the cron in production only', () => {
    expect(config.triggers?.crons).toEqual([]);
    expect(config.env.staging.triggers?.crons).toEqual([]);
    expect(config.env.production.triggers?.crons).toEqual(['17 4 * * *']);
  });

  it('names each environment', () => {
    expect(config.env.staging.vars?.ENVIRONMENT).toBe('staging');
    expect(config.env.production.vars?.ENVIRONMENT).toBe('production');
    expect(config.vars?.ENVIRONMENT).toBe('development');
  });

  it('keeps secrets out: no Supabase or CORS value in any vars block', () => {
    for (const [, s] of sections) {
      for (const key of Object.keys(s.vars ?? {})) {
        expect(key).not.toMatch(/SUPABASE|CORS|JWKS|SECRET|KEY/);
      }
    }
  });

  it('aliases shared to its TypeScript source', () => {
    expect(config.alias).toEqual({ '@gameexplorer/shared': '../../packages/shared/src' });
  });

  it('declares the SQLite classes once, in an append-only migration list', () => {
    expect(config.migrations).toEqual([
      { tag: 'v1', new_sqlite_classes: ['RateLimiter', 'UsernameFilter', 'PlayerSession'] },
    ]);
  });
});
