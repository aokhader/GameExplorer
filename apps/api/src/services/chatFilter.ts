// Masks abusive language in game chat before it is relayed.
//
// Both app stores ask for this. Apple's guideline 1.2 names it outright for any
// app with user-generated content: "a method for filtering objectionable
// material from being posted to the app". It runs on the server so that every
// client is covered, including app versions already installed.
//
// Masking rather than refusing: the message still arrives, so a false positive
// costs one word and not the conversation, and the sender sees the same stars
// as everyone else.
//
// What it does not do: it knows English only, and it cannot judge meaning. Block
// and report are the tools for everything it misses.
//
// Nothing here is stored or logged. Chat is never persisted, and the privacy
// policy says so; keep message text out of any log line added later.
import {
  DataSet,
  RegExpMatcher,
  englishDataset,
  englishRecommendedTransformers,
  pattern,
} from 'obscenity';

// What the English dataset leaves out and chat needs. `|` is a word boundary:
// without it these would also match "spicy", "tycoon" and "Pakistan".
const CHAT_ONLY = [
  pattern`|kys|`,
  pattern`|kill yourself|`,
  pattern`|kill urself|`,
  pattern`|spic|`,
  pattern`|spics|`,
  pattern`|gook|`,
  pattern`|gooks|`,
  pattern`|coon|`,
  pattern`|coons|`,
  pattern`|paki|`,
  pattern`|pakis|`,
  pattern`|wetback`,
  pattern`|raghead`,
  pattern`|towelhead`,
  pattern`|heil hitler|`,
];

const dataset = new DataSet<{ originalWord: string }>().addAll(englishDataset);
for (const phrase of CHAT_ONLY) dataset.addPhrase((p) => p.addPattern(phrase));

// Built once: construction compiles the whole dataset.
const matcher = new RegExpMatcher({
  ...dataset.build(),
  ...englishRecommendedTransformers,
});

// Three or more single characters with up to three separators between each:
// "f u c k", "f.u.c.k". The matcher reads those as separate words. Only
// single-character runs are joined, because joining whole words invents abuse
// that nobody wrote ("this hit").
const SPACED_OUT =
  /(?<![\p{L}\p{N}])[\p{L}\p{N}](?:[^\p{L}\p{N}]{1,3}[\p{L}\p{N}]){2,}(?![\p{L}\p{N}])/gu;

const stars = (text: string) => text.replace(/\S/g, '*');

/**
 * `text` with every abusive word replaced by asterisks, one for each character.
 *
 * The whole word goes, not just the part that matched: the dataset finds "fuck"
 * inside "motherfucker", and "mother****er" hides nothing.
 */
export function maskAbusiveLanguage(text: string): string {
  const joined = text.replace(SPACED_OUT, (run) =>
    matcher.hasMatch(run.replace(/[^\p{L}\p{N}]/gu, '')) ? stars(run) : run,
  );

  const matches = matcher.getAllMatches(joined);
  if (matches.length === 0) return joined;

  return joined.replace(/\S+/g, (word, start: number) => {
    const end = start + word.length - 1;
    // Both of a match's indexes are inclusive.
    return matches.some((m) => m.startIndex <= end && m.endIndex >= start) ? stars(word) : word;
  });
}
