// Rules about the edge source that no type checker enforces. Each one guards a
// cost or a failure Phase 0 measured.
//
//   - No timers and no ws.accept() in Durable Objects (plan, decision 5). One
//     `ws.accept()` socket held for a day uses 85% of the Free plan's daily
//     duration; a timer keeps an object awake the same way.
//   - Never the shared barrel. It ships 387 KiB of puzzle data, and it fails
//     the Workers typecheck (Phase 0, Q2).
//   - Never supabase-js. Its first request after an idle gap used the whole
//     10 ms of Free CPU (Phase 0, Q3).
//   - zod is configured jitless before anything else is imported.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const EDGE = fileURLToPath(new URL('../../../', import.meta.url));
const SRC = join(EDGE, 'src');

function files(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...files(full));
    else if (name.endsWith('.ts')) out.push(full);
  }
  return out;
}

/** Source without comments, so a rule's own explanation does not trip it. */
function code(file: string): string {
  return readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const sources = files(SRC);
const objects = files(join(SRC, 'do'));
const rel = (f: string) => relative(EDGE, f).replace(/\\/g, '/');

describe('Durable Object rules', () => {
  it('found the objects (a moved folder must not pass this vacuously)', () => {
    expect(objects.map(rel).sort()).toEqual(['src/do/PlayerSession.ts', 'src/do/RateLimiter.ts', 'src/do/UsernameFilter.ts']);
  });

  it('no setTimeout, setInterval or ws.accept( under src/do', () => {
    const offenders = objects.filter((f) => /\bsetTimeout\b|\bsetInterval\b|\.accept\(/.test(code(f)));
    expect(offenders.map(rel)).toEqual([]);
  });

  it('every object the Worker exports is declared in wrangler.jsonc, and nothing else', () => {
    const index = code(join(SRC, 'index.ts'));
    const exported = [...index.matchAll(/export \{ (\w+) \} from '\.\/do\//g)].map((m) => m[1]).sort();
    const config = readFileSync(join(EDGE, 'wrangler.jsonc'), 'utf8');
    const declared = [...config.matchAll(/"new_sqlite_classes": \[([^\]]*)\]/g)]
      .flatMap((m) => m[1].split(',').map((s) => s.trim().replace(/"/g, '')))
      .filter(Boolean)
      .sort();
    expect(exported).toEqual(['PlayerSession', 'RateLimiter', 'UsernameFilter']);
    expect(declared).toEqual(exported);
  });
});

describe('imports', () => {
  it('never the @gameexplorer/shared barrel, only deep paths', () => {
    const offenders = sources.filter((f) => /from\s+['"]@gameexplorer\/shared['"]/.test(code(f)));
    expect(offenders.map(rel)).toEqual([]);
  });

  it('never supabase-js', () => {
    const offenders = sources.filter((f) => /['"]@supabase\/supabase-js['"]/.test(code(f)));
    expect(offenders.map(rel)).toEqual([]);
  });

  // `from 'x'`, a bare `import 'x'` and `import('x')`, for any `node:` module
  // and the bare names of the common ones.
  const NODE_IMPORT = /(?:\bfrom|\bimport)\s*\(?\s*['"](node:[^'"]+|fs|path|crypto|buffer|events|stream)['"]/;

  it('the Node-import rule catches every form it names, and nothing else', () => {
    for (const line of [
      "import crypto from 'node:crypto';",
      "import { readFileSync } from 'fs';",
      "import 'node:buffer';",
      "const m = await import('node:path');",
    ]) {
      expect(line).toMatch(NODE_IMPORT);
    }
    expect("import { Hono } from 'hono';").not.toMatch(NODE_IMPORT);
    expect("import { x } from './crypto-helpers';").not.toMatch(NODE_IMPORT);
  });

  it('nothing that needs nodejs_compat', () => {
    const offenders = sources.filter((f) => NODE_IMPORT.test(code(f)));
    expect(offenders.map(rel)).toEqual([]);
  });

  /** The module the first import declaration of `source` names, whatever its form. */
  const firstImport = (source: string) => /^import\s+(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/m.exec(source)?.[1];

  it('the first-import rule reads the first declaration, with or without bindings', () => {
    expect(firstImport("import { app } from './app';\nimport './zodConfig';")).toBe('./app');
    expect(firstImport("import type {\n  Env,\n} from './env';\nimport './zodConfig';")).toBe('./env');
    expect(firstImport("import './zodConfig';\nimport { app } from './app';")).toBe('./zodConfig');
  });

  it('configures zod jitless as the Worker’s very first import', () => {
    expect(firstImport(code(join(SRC, 'index.ts')))).toBe('./zodConfig');
    expect(code(join(SRC, 'zodConfig.ts'))).toMatch(/z\.config\(\{ jitless: true \}\)/);
  });
});
