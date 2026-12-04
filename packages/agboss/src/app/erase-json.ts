/** The JSON a job keeps (its options, its progress, its final report), read back by whichever instance finishes it (#1471). */

/** The value a text holds, or `undefined` when it is no JSON. */
// Stryker disable BlockStatement: equivalent — an empty catch block returns undefined as well
export function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
// Stryker restore BlockStatement

/** Whether a parsed value is an object with keys: not null, not a number, not a text. */
export const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;
