/** A JSON object: not null, not an array. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What `parsedJson` gives for a text that is no JSON: JSON has no value of its own, so it is none a text can parse to. */
export const NOT_JSON: unique symbol = Symbol("not json");

/** The JSON of a text, or `NOT_JSON` for a text that is none (a keep-alive, a body that is no JSON). */
export function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return NOT_JSON;
  }
}
