// One JSON object per line on the console. Workers Logs (observability is on in
// wrangler.jsonc) indexes the fields, so there is no transport to configure and
// nothing written to disk. Replaces winston in apps/api.
//
// Never log a token, a password, an email address or a request body. User ids
// are fine: they are what an operator searches by.

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

let threshold = ORDER.info;

/** From the LOG_LEVEL var. Anything unrecognised leaves the level at info. */
export function setLogLevel(level: string | undefined): void {
  threshold = level && level in ORDER ? ORDER[level as LogLevel] : ORDER.info;
}

function detail(value: unknown): unknown {
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack };
  }
  return value;
}

function emit(level: LogLevel, message: string, args: unknown[]): void {
  if (ORDER[level] < threshold) return;
  const entry: Record<string, unknown> = { level, message };
  if (args.length === 1) entry.detail = detail(args[0]);
  else if (args.length > 1) entry.detail = args.map(detail);
  let line: string;
  try {
    line = JSON.stringify(entry);
  } catch {
    line = JSON.stringify({ level, message, detail: '[unserialisable]' });
  }
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else if (level === 'debug') console.debug(line);
  else console.log(line);
}

export const logger = {
  debug: (message: string, ...args: unknown[]) => emit('debug', message, args),
  info: (message: string, ...args: unknown[]) => emit('info', message, args),
  warn: (message: string, ...args: unknown[]) => emit('warn', message, args),
  error: (message: string, ...args: unknown[]) => emit('error', message, args),
};

export type Logger = typeof logger;
