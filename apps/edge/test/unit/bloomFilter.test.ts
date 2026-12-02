// The Bloom filter's two promises are what this pins: it NEVER says "not here"
// for a key that was added (the username check would call a taken name free),
// and it says "maybe" for absent keys at about the rate it was sized for (any
// higher and it saves fewer database lookups than it claims). Fixed seeds make
// every measured rate below deterministic.
//
// Ported from apps/api/src/utils/__tests__/bloomFilter.test.ts. The edge port
// hashes with TextEncoder instead of Buffer, so the reference vectors below
// are what prove the two are the same hash. Snapshots are new.
import { describe, expect, it } from 'vitest';
import { BloomFilter, murmur3_32, sizeFor } from '../../src/util/bloomFilter';

const SEEDS = [0x9747b28c, 0x1b873593] as const;
const names = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}_${i}`);

function falsePositiveRate(filter: BloomFilter, absent: string[]): number {
  return absent.filter((key) => filter.mightContain(key)).length / absent.length;
}

describe('murmur3_32', () => {
  it('matches the reference implementation', () => {
    expect(murmur3_32('', 0)).toBe(0);
    expect(murmur3_32('', 1)).toBe(0x514e28b7);
    expect(murmur3_32('', 0xffffffff)).toBe(0x81f16f39);
    expect(murmur3_32('test', 0)).toBe(0xba6bd213);
    expect(murmur3_32('Hello, world!', 0)).toBe(0xc0363e43);
    expect(murmur3_32('The quick brown fox jumps over the lazy dog', 0)).toBe(0x2e4ff723);
  });

  it('covers every tail length', () => {
    // 1, 2 and 3 trailing bytes each take a different branch.
    expect(murmur3_32('a', 0)).toBe(0x3c2569b2);
    expect(murmur3_32('ab', 0)).toBe(0x9bbfd75f);
    expect(murmur3_32('abc', 0)).toBe(0xb3dd93fa);
  });

  it('hashes the UTF-8 bytes, as Buffer did', () => {
    // 'é' (U+00E9) is the two bytes C3 A9 in UTF-8. 0x10110787 is MurmurHash3
    // of those bytes with seed 0, from a separate byte-level implementation
    // checked against the vectors above, and Render's Buffer version agrees.
    // Hashing the UTF-16 unit instead (E9 00) gives 0x41e915ff.
    expect(murmur3_32('é', 0)).toBe(0x10110787);
    expect(murmur3_32('é', 0)).not.toBe(murmur3_32('é', 0));
  });
});

describe('sizeFor', () => {
  it('gives 9.59 bits a key and 7 hashes at 1%', () => {
    expect(sizeFor(10_000, 0.01)).toEqual({ bits: 95_851, hashes: 7 });
  });

  it('refuses a capacity or rate it cannot size', () => {
    expect(() => sizeFor(0, 0.01)).toThrow(RangeError);
    expect(() => sizeFor(1.5, 0.01)).toThrow(RangeError);
    expect(() => sizeFor(100, 0)).toThrow(RangeError);
    expect(() => sizeFor(100, 1)).toThrow(RangeError);
    expect(() => sizeFor(100, Number.NaN)).toThrow(RangeError);
  });
});

describe('BloomFilter', () => {
  it('never answers "not here" for a key it was given', () => {
    const filter = new BloomFilter(10_000, 0.01, SEEDS);
    const added = names('user', 10_000);
    added.forEach((key) => filter.add(key));
    expect(added.every((key) => filter.mightContain(key))).toBe(true);
  });

  it('says "maybe" for absent keys at about the rate it was sized for', () => {
    const filter = new BloomFilter(10_000, 0.01, SEEDS);
    names('user', 10_000).forEach((key) => filter.add(key));

    const rate = falsePositiveRate(filter, names('absent', 100_000));
    expect(rate).toBeGreaterThan(0.005);
    expect(rate).toBeLessThan(0.015);
  });

  it('degrades well past capacity, which is why the username filter rebuilds', () => {
    const filter = new BloomFilter(10_000, 0.01, SEEDS);
    names('user', 20_000).forEach((key) => filter.add(key));
    // Theory says about 16% at twice the load.
    expect(falsePositiveRate(filter, names('absent', 20_000))).toBeGreaterThan(0.1);
  });

  it('counts a key once however often it is added', () => {
    const filter = new BloomFilter(100, 0.01, SEEDS);
    expect(filter.add('bob')).toBe(true);
    expect(filter.add('bob')).toBe(false);
    filter.add('alice');
    expect(filter.size).toBe(2);
  });

  it('is case-sensitive: folding case is the caller’s job', () => {
    const filter = new BloomFilter(100, 0.01, SEEDS);
    filter.add('bob');
    expect(filter.mightContain('bob')).toBe(true);
    expect(filter.mightContain('BOB')).toBe(false);
  });

  it('collides on different absent keys under different seeds', () => {
    const added = names('user', 2_000);
    const absent = names('absent', 20_000);
    const collisions = (seeds: readonly [number, number]) => {
      const filter = new BloomFilter(2_000, 0.01, seeds);
      added.forEach((key) => filter.add(key));
      return new Set(absent.filter((key) => filter.mightContain(key)));
    };
    const first = collisions(SEEDS);
    const second = collisions([1, 2]);
    expect(first.size).toBeGreaterThan(0);
    expect([...first].filter((key) => second.has(key)).length).toBeLessThan(first.size / 2);
  });

  it('takes about 12 KiB for 10,000 names', () => {
    expect(new BloomFilter(10_000, 0.01, SEEDS).byteLength).toBe(11_982);
  });

  it('draws random seeds when none are given', () => {
    const a = new BloomFilter(100, 0.01).snapshot().seeds;
    const b = new BloomFilter(100, 0.01).snapshot().seeds;
    expect(a).not.toEqual(b);
  });
});

describe('BloomFilter snapshots', () => {
  it('restore gives back an identical filter, through structured cloning', () => {
    const filter = new BloomFilter(10_000, 0.01);
    const added = names('user', 2_000);
    added.forEach((key) => filter.add(key));

    const copy = BloomFilter.restore(structuredClone(filter.snapshot()));

    expect(copy.size).toBe(filter.size);
    expect(added.every((key) => copy.mightContain(key))).toBe(true);
    const absent = names('absent', 5_000);
    expect(absent.map((k) => copy.mightContain(k))).toEqual(absent.map((k) => filter.mightContain(k)));
  });

  it('is a copy: later adds do not change a snapshot already taken', () => {
    const filter = new BloomFilter(100, 0.01, SEEDS);
    const before = filter.snapshot();
    filter.add('bob');
    expect(BloomFilter.restore(before).mightContain('bob')).toBe(false);
  });

  it('refuses a snapshot whose bits do not fit its sizing', () => {
    const snapshot = new BloomFilter(100, 0.01, SEEDS).snapshot();
    expect(() => BloomFilter.restore({ ...snapshot, array: new Uint8Array(4) })).toThrow(RangeError);
  });
});
