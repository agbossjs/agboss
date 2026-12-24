/**
 * A field's name as people and programs write it (#1763): `cardNumber`, `CardNumber`, `card_number`, `CARD-NUMBER`,
 * "card number" are one name. A key of data is compared by its words, a text is searched for them as whole words.
 */

/** The form a name is compared in: a letter and its accent are one letter however they are written. */
const normal = (name: string): string => name.normalize();

/** The words of a name: a capital, a digit after a letter, a letter after a digit and any sign begin one. */
const wordsOf = (name: string): readonly string[] =>
  normal(name)
    .replace(/([\p{Ll}\p{Lo}])(?=\p{Lu})/gu, "$1 ")
    .replace(/(\p{Lu})(?=\p{Lu}\p{Ll})/gu, "$1 ")
    .replace(/(\p{N})(?=\p{L})/gu, "$1 ")
    .replace(/([\p{L}\p{M}])(?=\p{N})/gu, "$1 ")
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter((word) => word !== "");

/** The key every spelling of `name` has; a name with no letter or digit in it is its own. */
export function nameKeyOf(name: string): string {
  const words = wordsOf(name);
  return words.length === 0 ? normal(name) : words.join("").toLowerCase();
}

/** Scripts written without spaces: a word has no boundary to look for, so such a name is found inside a text. */
const UNSPACED =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/** What stands between the words of one name. */
const BETWEEN = String.raw`[\s_\p{Pd}]*`;

/** Before a name: no letter or digit, nor one with an underscore after it. After it: no letter; a value may follow at once. */
const BEFORE = String.raw`(?<![\p{L}\p{M}\p{N}]_{0,3})`;
const AFTER = String.raw`(?!_{0,3}[\p{L}\p{M}])`;

/** What a text holds in place of a character and ends in a letter or a digit, so that a name after it would not begin a word. */
const WRITTEN_SIGNS = /\\[abefnrtv0]|%[\da-f]{2}|\[[\d;]*m/giu;

const quoted = (text: string): string => text.replace(/[$()*+./?[\\\]^{|}-]/gu, String.raw`\$&`);

function patternOf(name: string): string {
  const words = wordsOf(name);
  if (words.length === 0) return quoted(normal(name));
  const spelled = words.join(BETWEEN);
  return UNSPACED.test(name) ? spelled : `${BEFORE}${spelled}${AFTER}`;
}

/** Whether a text names one of `names`, as whole words in any spelling, with or without a sign before the value. */
export function namedIn(names: Iterable<string>): (text: string) => boolean {
  const patterns = [...new Set(names)].map(patternOf);
  if (patterns.length === 0) return () => false;
  const named = new RegExp(patterns.join("|"), "iu");
  return (text) => {
    const read = normal(text);
    return named.test(read) || named.test(read.replace(WRITTEN_SIGNS, " "));
  };
}
