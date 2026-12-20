/**
 * The first line of what a service answered, cut to `most` characters (#1618): what a refusal may quote of an
 * error's text — enough to name the problem, never a body the service echoed back.
 */
export const firstLineOf = (text: string, most: number): string =>
  text.slice(0, (text + "\n").indexOf("\n")).slice(0, most);
