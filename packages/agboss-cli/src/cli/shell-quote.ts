const SAFE_WORD = /^[\w@%+=:,./-]+$/u;

/**
 * `value` as one POSIX shell word: unchanged when it holds only safe characters, else in single quotes
 * with each embedded `'` written as `'\''`, so a pasted command can never run what a value carries.
 */
export const shellWordOf = (value: string): string =>
  SAFE_WORD.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
