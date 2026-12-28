import { describe, it, expect } from 'vitest';
import { maskAbusiveLanguage as mask } from '../chatFilter';

describe('maskAbusiveLanguage', () => {
  it('replaces an abusive word and leaves the rest of the message alone', () => {
    expect(mask('gg you bitch, rematch?')).toBe('gg you ****** rematch?');
  });

  it('masks the whole word, not only the part the dataset matched', () => {
    expect(mask('motherfucker')).toBe('************');
    expect(mask('what a faggot')).toBe('what a ******');
  });

  it.each(['FUCK', 'sh1t', 'b1tch', 'fuuuuck', 'fúck', 'ｆｕｃｋ', 'fu\u200bck', 'f*ck'])(
    'sees through the disguise in %j',
    (word) => {
      expect(mask(word)).toBe('*'.repeat(word.length));
    },
  );

  it.each([
    ['f u c k you', '* * * * you'],
    ['f.u.c.k', '*******'],
    ['f_u_c_k off', '******* off'],
    ['you a s s h o l e', 'you * * * * * * *'],
  ])('sees through spaced-out letters: %j', (message, masked) => {
    expect(mask(message)).toBe(masked);
  });

  it.each(['kys', 'just kill yourself', 'KILL URSELF', 'spic', 'gooks', 'heil hitler'])(
    'covers what the English dataset leaves out: %j',
    (message) => {
      expect(mask(message)).toContain('***');
    },
  );

  it.each([
    'gg wp, nice queen sacrifice',
    'I hate losing a rook',
    'assess the position, classic Sicilian',
    'that was a passed pawn',
    'kill the bishop',
    'you killed me there',
    'this hit me hard, push it',
    'Kxf7 Qh5+ e4 e5 Nf3 O-O-O',
    'a b c d e f g h',
    'hane, atari, ko, dango shape',
    'spicy opening, very raccoon of you',
    'greetings from Pakistan and Scunthorpe',
    'grape cocktail with my therapist',
    'bien joué, à bientôt 👨‍👩‍👧 👍🏽',
    '',
  ])('leaves an ordinary message untouched: %j', (message) => {
    expect(mask(message)).toBe(message);
  });

  it('never changes the length, so a 200-character message stays within its limit', () => {
    for (const message of ['fuck '.repeat(40), 'f u c k '.repeat(25), '👍 shit 👍 '.repeat(18)]) {
      expect(mask(message)).toHaveLength(message.length);
    }
  });

  it('stays quick on the worst lines a client can send', () => {
    const started = performance.now();
    for (const message of ['a '.repeat(100), 'a...'.repeat(50), 'fuck'.repeat(50), '.'.repeat(200)]) {
      for (let i = 0; i < 50; i++) mask(message);
    }
    // 200 calls take a few milliseconds here. The room is for a slow CI
    // machine; a regular expression that backtracks badly would still miss it.
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
