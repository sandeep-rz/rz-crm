/**
 * A typed message as plain words: no case, punctuation or emojis, and
 * stretched letters shortened, so "Hiii!! 👋" and "hi" are the same.
 */
export const plainWords = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .replace(/(\p{L})\1+/gu, '$1')
    .trim();

/** True when the message is made only of these phrases, in any order. */
export function isOnlyPhrases(text: string, phrases: string[]): boolean {
  const known = phrases.map(plainWords).filter(Boolean);
  if (known.length === 0) return false;
  const any = `(?:${known.join('|')})`;
  return new RegExp(`^${any}(?: ${any})*$`, 'u').test(plainWords(text));
}
