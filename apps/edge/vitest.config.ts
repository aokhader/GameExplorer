import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { exportJWK, generateKeyPair } from 'jose';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// The plugin does not apply wrangler's `alias` to test imports (Vite resolves
// them; Phase 0, Q2), so the same mapping is repeated here: deep paths into
// shared's TypeScript source.
const sharedSrc = fileURLToPath(new URL('../../packages/shared/src/', import.meta.url)).replace(/\\/g, '/');
const alias = [{ find: /^@gameexplorer\/shared\/(.*)$/, replacement: `${sharedSrc}$1` }];

// Two projects (plan, Testing):
//   unit    - Node: services, routes over fakes, pure cores, repo-grep tests.
//   workers - a real workerd runtime with SQLite Durable Objects.
// A throwaway ES256 key per run: the tests sign real tokens, and the Worker
// verifies them against this JWKS exactly as it would against Supabase's.
export default defineConfig(async () => {
  const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
  const pub = { ...(await exportJWK(publicKey)), kid: 'edge-test', alg: 'ES256', use: 'sig' };
  const priv = { ...(await exportJWK(privateKey)), kid: 'edge-test', alg: 'ES256' };

  return {
    resolve: { alias },
    test: {
      projects: [
        {
          resolve: { alias },
          test: { name: 'unit', environment: 'node', include: ['test/unit/**/*.test.ts'] },
        },
        {
          resolve: { alias },
          plugins: [
            cloudflareTest({
              wrangler: { configPath: './wrangler.jsonc' },
              miniflare: {
                bindings: {
                  ENVIRONMENT: 'test',
                  LOG_LEVEL: 'error',
                  TEST_JWKS: JSON.stringify({ keys: [pub] }),
                  TEST_PRIVATE_JWK: JSON.stringify(priv),
                  // Reserved for documentation (RFC 2606): nothing answers there.
                  // Tests that reach Supabase stub `fetch` first.
                  SUPABASE_URL: 'https://supabase.example.test',
                  SUPABASE_SECRET_KEY: 'test-secret-key',
                  SUPABASE_ANON_KEY: 'test-anon-key',
                  CORS_ORIGIN: 'https://game-explorer-site.vercel.app',
                },
              },
            }),
          ],
          test: {
            name: 'workers',
            include: ['test/workers/**/*.test.ts'],
            // obscenity ships CommonJS behind a thin .mjs wrapper, and the
            // plugin's own CommonJS shim loses its internal requires
            // ("Cannot read properties of undefined (reading 'DataSet')").
            // Pre-bundling it to ESM is what wrangler's esbuild does anyway.
            deps: { optimizer: { ssr: { enabled: true, include: ['obscenity'] } } },
            // The first request loads the Worker into workerd, and whichever test
            // sends it pays for that: 1.3 s here, past the 5 s default on a
            // GitHub runner (PR #18). Every other test takes well under 200 ms.
            testTimeout: 20_000,
            hookTimeout: 20_000,
          },
        },
      ],
    },
  };
});
