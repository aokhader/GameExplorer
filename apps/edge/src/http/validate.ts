// Request input: the JSON body, and schema checks on params and body.
//
// Ported from validate() in apps/api/src/middleware/validation.ts and the
// express.json() parser in front of it. Both REPLACE the input with the parsed
// value: zod strips unknown keys and applies coercions, so a handler reads only
// what passed (see @gameexplorer/protocol/schemas).
import type { Context, MiddlewareHandler } from 'hono';
import type { ZodType } from 'zod';
import type { AppEnv } from '../deps';

const INVALID = { error: 'Invalid request' } as const;

type BodyResult = { ok: true; body: unknown } | { ok: false };

/**
 * The request body as express.json() read it: JSON when the content type says
 * so, `{}` when there is no JSON body, and a refusal for JSON that does not
 * parse or is not an object or array (body-parser's strict mode). Cached, so
 * any number of middlewares can read it.
 */
export async function readBody(c: Context<AppEnv>): Promise<BodyResult> {
  const cached = c.get('rawBody');
  if (cached) return cached;
  let result: BodyResult;
  const type = c.req.header('content-type') ?? '';
  if (!/^application\/([\w.+-]+\+)?json\b/i.test(type)) {
    result = { ok: true, body: {} };
  } else {
    const text = await c.req.text();
    if (text.trim() === '') {
      result = { ok: true, body: {} };
    } else {
      try {
        const parsed: unknown = JSON.parse(text);
        result = parsed !== null && typeof parsed === 'object' ? { ok: true, body: parsed } : { ok: false };
      } catch {
        result = { ok: false };
      }
    }
  }
  c.set('rawBody', result);
  return result;
}

type RequestPart = 'params' | 'body';

/**
 * 400 unless every given part of the request matches its schema. Params are
 * checked first, so a malformed id never reaches body rules that assume it was
 * valid. The parsed values are read back with `validParams` / `validBody`.
 */
export function validate(schemas: Partial<Record<RequestPart, ZodType>>): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (schemas.params) {
      const parsed = schemas.params.safeParse(c.req.param());
      if (!parsed.success) return c.json(INVALID, 400);
      c.set('validParams', parsed.data);
    }
    if (schemas.body) {
      const raw = await readBody(c);
      if (!raw.ok) return c.json(INVALID, 400);
      const parsed = schemas.body.safeParse(raw.body);
      if (!parsed.success) return c.json(INVALID, 400);
      c.set('validBody', parsed.data);
    }
    await next();
  };
}

/** The params `validate` parsed, typed by the schema that parsed them. */
export function validParams<T>(c: Context<AppEnv>): T {
  return c.get('validParams') as T;
}

/** The body `validate` parsed, typed by the schema that parsed it. */
export function validBody<T>(c: Context<AppEnv>): T {
  return c.get('validBody') as T;
}
