/**
 * Where a value may begin and end in a text (review 0.1.4). A text is often JSON or code, where a line break is written as two characters:
 * the letter of its escape is no part of the word after it. Markdown sets a value off with underscores.
 */

/** A character written as an escape (`\n`, `\t`, `\u000a`, `\x0a`), the backslashes before it as many as it was escaped times. */
const ESCAPE = "\\\\(?:[nrtbfv]|u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2})";

/** Any whitespace, written as it is or as an escape. */
export const SPACE =
  "(?:\\s|\\\\+(?:[nrtbfv]|u00[01][0-9A-Fa-f]|u0020|u00[aA]0|x[012][0-9A-Fa-f]))*";

/** A place no character of `word` (a character class's inside) stands before, an escape's letters aside; underscores of markdown may. */
export const startAfter = (word: string): string => `(?<=(?:^|[^${word}]|${ESCAPE})_{0,3})`;

/** A place no character of `word` follows; underscores of markdown may. */
export const endBefore = (word: string): string => `(?=_{0,3}(?:$|[^${word}]))`;

/** Where a run of characters `run` (a character class's inside) begins: not at an escape's letter, which stands before it. */
export const runStart = (run: string): string =>
  `(?:(?<![${run}])(?!(?<=\\\\)(?:[nrtbfv]|u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2}))|(?<=${ESCAPE}))`;
