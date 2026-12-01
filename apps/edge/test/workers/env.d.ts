/// <reference types="@cloudflare/vitest-plugin/types" />
import type { Env as WorkerEnv } from '../../src/env';

declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv {
      /** The private half of the run's test key (vitest.config.ts). */
      TEST_PRIVATE_JWK: string;
    }
    // `wrangler types --include-env=false` leaves these out; they type
    // `exports.default` from `cloudflare:workers` as this Worker.
    interface GlobalProps {
      mainModule: typeof import('../../src/index');
      durableNamespaces: 'PlayerSession' | 'RateLimiter' | 'UsernameFilter';
    }
  }
}
