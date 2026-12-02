// Security audit v2, GX-18 — regression test for the rate-limiter key.
// Ported from apps/api/src/__tests__/clientIp.test.ts.
//
// On Render, `req.ip` was a rotating internal load-balancer address, so every
// limiter keyed on it throttled nobody. The fix read Cloudflare's
// `cf-connecting-ip`, which a Worker always receives. These tests pin the
// three properties that make it correct:
//   1. the Cloudflare header is the key,
//   2. a client-supplied X-Forwarded-For never influences the key,
//   3. IPv6 is bucketed by /64, so one subscriber is one bucket.
// A Worker has no `req.ip` or socket address, so the fallback after the two
// headers is one shared `unknown` bucket.
import { describe, expect, it } from 'vitest';
import { clientIp, maskIp } from '../../src/http/clientIp';

function headers(values: Record<string, string | string[]>): Headers {
  const h = new Headers();
  for (const [name, value] of Object.entries(values)) {
    for (const v of Array.isArray(value) ? value : [value]) h.append(name, v);
  }
  return h;
}

describe('GX-18 · clientIp', () => {
  it('keys on cf-connecting-ip', () => {
    expect(clientIp(headers({ 'cf-connecting-ip': '108.253.179.240' }))).toBe('108.253.179.240');
  });

  it('gives one client one key across requests', () => {
    const first = clientIp(headers({ 'cf-connecting-ip': '198.51.100.9' }));
    const second = clientIp(headers({ 'cf-connecting-ip': '198.51.100.9' }));
    expect(first).toBe(second);
  });

  it('ignores a caller-supplied X-Forwarded-For entirely', () => {
    // `trust proxy: true` would have made the key the LEFTMOST XFF entry, i.e.
    // whatever the attacker sent. Nothing here reads that header.
    const h = headers({
      'x-forwarded-for': '203.0.113.7, 108.253.179.240, 172.64.217.86, 10.30.218.249',
      'cf-connecting-ip': '108.253.179.240',
    });
    expect(clientIp(h)).toBe('108.253.179.240');
    expect(clientIp(h)).not.toContain('203.0.113.7');
    expect(clientIp(headers({ 'x-forwarded-for': '203.0.113.7' }))).toBe('unknown');
  });

  it('falls back to true-client-ip, then to one shared unknown bucket', () => {
    expect(clientIp(headers({ 'true-client-ip': '203.0.113.20' }))).toBe('203.0.113.20');
    expect(clientIp(headers({}))).toBe('unknown');
  });

  it('ignores blank headers, and takes the first of a repeated one', () => {
    expect(clientIp(headers({ 'cf-connecting-ip': '   ', 'true-client-ip': '203.0.113.50' }))).toBe('203.0.113.50');
    expect(clientIp(headers({ 'cf-connecting-ip': ['203.0.113.60', '1.1.1.1'] }))).toBe('203.0.113.60');
  });

  it('masks an IPv6 client to its /64', () => {
    expect(clientIp(headers({ 'cf-connecting-ip': '2001:db8:1234:5678:aaaa:bbbb:cccc:dddd' }))).toBe(
      '2001:db8:1234:5678::/64',
    );
  });
});

describe('GX-18 · maskIp', () => {
  it('leaves IPv4 alone, including the forms node and proxies produce', () => {
    expect(maskIp('203.0.113.7')).toBe('203.0.113.7');
    expect(maskIp('  203.0.113.7  ')).toBe('203.0.113.7');
    expect(maskIp('203.0.113.7:51234')).toBe('203.0.113.7');
    // IPv4-mapped IPv6; masking it to /64 would bucket the entire IPv4
    // internet into one key.
    expect(maskIp('::ffff:203.0.113.7')).toBe('203.0.113.7');
  });

  it('buckets an IPv6 client by /64', () => {
    // A residential or mobile subscriber is routinely handed a whole /64, so
    // without this one person would own 2^64 buckets and never be limited.
    const a = maskIp('2001:db8:1234:5678:aaaa:bbbb:cccc:dddd');
    const b = maskIp('2001:db8:1234:5678:1111:2222:3333:4444');
    expect(a).toBe(b);
    expect(a).toBe('2001:db8:1234:5678::/64');

    // A different /64 is a different bucket.
    expect(maskIp('2001:db8:1234:9999::1')).not.toBe(a);
  });

  it('expands :: correctly wherever it appears', () => {
    expect(maskIp('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(maskIp('::1')).toBe('0:0:0:0::/64');
    expect(maskIp('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    expect(maskIp('[2001:db8:1:2:3:4:5:6]:443')).toBe('2001:db8:1:2::/64');
    // Leading zeros and case must not split one client into two buckets.
    expect(maskIp('2001:0DB8:0000:0001::9')).toBe(maskIp('2001:db8:0:1::9'));
  });

  it('never throws, and degrades to a literal key on garbage', () => {
    for (const junk of ['', '   ', 'not-an-ip', ':::::', 'unknown', '1:2:3']) {
      expect(() => maskIp(junk)).not.toThrow();
      expect(typeof maskIp(junk)).toBe('string');
    }
    expect(maskIp('')).toBe('unknown');
  });
});
