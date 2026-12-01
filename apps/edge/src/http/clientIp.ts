/**
 * Resolves the address a rate limiter should count a request against.
 *
 * Ported from apps/api/src/utils/clientIp.ts (security audit v2, GX-18).
 *
 * ## Why `cf-connecting-ip`
 *
 * On Workers every request arrives through Cloudflare's edge, which sets
 * `CF-Connecting-IP` to the connecting client and refuses to pass a
 * caller-supplied copy through (verified against production on Render's
 * Cloudflare-fronted origin: a forged header was rejected with HTTP 403, error
 * code 1000). `X-Forwarded-For` is never read: its leftmost entry is whatever
 * the caller sent.
 *
 * If the header is absent (local development, a test) this falls back to
 * `true-client-ip` and then to one shared `unknown` bucket. There is no socket
 * address to fall back to on Workers. Losing granularity is survivable;
 * trusting an attacker-controlled value is not.
 */
export function clientIp(headers: Headers): string {
  const raw = firstHeader(headers, 'cf-connecting-ip') ?? firstHeader(headers, 'true-client-ip') ?? 'unknown';
  return maskIp(raw);
}

function firstHeader(headers: Headers, name: string): string | undefined {
  // A repeated header arrives joined with ", "; the first value is the one set
  // closest to the client.
  const value = headers.get(name);
  const first = value?.split(',')[0]?.trim() ?? '';
  return first === '' ? undefined : first;
}

/**
 * Normalises an address into a limiter bucket key.
 *
 * IPv4 is used as-is. IPv6 is masked to its 64-bit prefix, because a single
 * residential or mobile subscriber is routinely handed a /64 (or larger) — so
 * without masking, one person has 2^64 buckets and is not limited at all.
 *
 * Exported for the regression test; `clientIp` is the entry point callers want.
 */
export function maskIp(input: string): string {
  let ip = input.trim();
  if (ip === '') return 'unknown';

  // "[2001:db8::1]:443" — bracketed IPv6 with a port.
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(ip);
  if (bracketed) ip = bracketed[1];

  // "203.0.113.7:51234" — IPv4 with a port. Checked before the colon test
  // below, which would otherwise read the port as an IPv6 group.
  const v4WithPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(ip);
  if (v4WithPort) ip = v4WithPort[1];

  // "::ffff:203.0.113.7" — IPv4-mapped IPv6. It is an IPv4 address; masking it
  // to /64 would bucket the whole internet together.
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1];

  // Drop any zone index ("fe80::1%eth0").
  const zone = ip.indexOf('%');
  if (zone !== -1) ip = ip.slice(0, zone);

  if (!ip.includes(':')) return ip; // IPv4, or something unparseable — key as-is.

  const groups = expandIpv6(ip);
  if (!groups) return ip; // Not parseable as IPv6; key on the literal string.

  return `${groups.slice(0, 4).join(':')}::/64`;
}

/** Expands `::` and returns the eight 16-bit groups, or null if malformed. */
function expandIpv6(ip: string): string[] | null {
  const halves = ip.split('::');
  if (halves.length > 2) return null;

  const toGroups = (part: string): string[] => (part === '' ? [] : part.split(':'));
  const head = toGroups(halves[0]);
  const tail = halves.length === 2 ? toGroups(halves[1]) : [];

  // A trailing embedded IPv4 ("::ffff:192.0.2.1" in its general form) occupies
  // two groups, so it has to count as two when working out the gap.
  const width = (gs: string[]) => gs.reduce((n, g) => n + (g.includes('.') ? 2 : 1), 0);

  let full: string[];
  if (halves.length === 2) {
    const gap = 8 - width(head) - width(tail);
    if (gap < 0) return null;
    full = [...head, ...Array<string>(gap).fill('0'), ...tail];
  } else {
    if (width(head) !== 8) return null;
    full = head;
  }

  return full.map((g) => (g.includes('.') ? g : g.replace(/^0+(?=.)/, '').toLowerCase()));
}
