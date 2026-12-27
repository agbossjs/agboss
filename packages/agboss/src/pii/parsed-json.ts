/** The JSON a text holds, or `undefined` for a text that is none. */
export const parsedJson = (text: string): { readonly value: unknown } | undefined => {
  try {
    return { value: JSON.parse(text) as unknown };
  } catch {
    // not JSON
  }
  return undefined;
};

/**
 * `value` as its JSON reads back, a copy the caller owns. A value that has none — nothing at all, a cycle, a `bigint` — is
 * given as it is: an outbound call that answered so did happen, and is no failure for a step to make up for (#1763).
 */
export function jsonCopyOf(value: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(value)) as unknown;
  } catch {
    return value;
  }
}
