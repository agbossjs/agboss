/** The JSON a job keeps (its options, its progress, its final report), read back by whichever instance finishes it (#1471). */

/** What a text that is no JSON reads as: no object, no text, no number — nothing a job's state is. */
export const NOT_JSON: unique symbol = Symbol("not json");

/** The value a text holds, or `NOT_JSON` when it is no JSON. */
export function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return NOT_JSON;
  }
}

/** Whether a parsed value is an object with keys: not null, not a number, not a text. */
export const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;
