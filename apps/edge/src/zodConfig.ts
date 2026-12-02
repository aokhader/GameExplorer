// Imported first by src/index.ts, so it runs before any schema is parsed.
//
// zod 4 compiles a fast path for object schemas with `new Function`, which
// Workers forbid. It already sniffs for Cloudflare, but the plan does not rely
// on a user-agent check: jitless is set explicitly, once, for the whole isolate.
// There is one zod in the workspace (hoisted), so this also covers the schemas
// in @gameexplorer/protocol.
import { z } from 'zod';

z.config({ jitless: true });
