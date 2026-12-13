/**
 * The tokens an Anthropic body's usage reports, for the provider's token rate limit (`perMinute.tokens`):
 * input + cache reads + cache writes + output, as the API bills them. A JSON answer holds its usage once;
 * a stream tells the input in `message_start` (the head of the body) and the output, cumulative, in
 * `message_delta` (its tail) — so each field is read from the tail, else from the head.
 */

const INPUTS = ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"] as const;

const lastNumber = (text: string, field: string): number | undefined => {
  const matches = [...text.matchAll(new RegExp(`"${field}"\\s*:\\s*(\\d+)`, "g"))];
  const last = matches.at(-1)?.[1];
  return last === undefined ? undefined : Number(last);
};

/** The tokens of a body that reports Anthropic usage; `undefined` for any other body. */
export function anthropicTokensIn(tail: string, head: string): number | undefined {
  const read = (field: string): number | undefined =>
    lastNumber(tail, field) ?? lastNumber(head, field);
  if (read("input_tokens") === undefined) return undefined;
  return [...INPUTS, "output_tokens"].reduce((sum, field) => sum + (read(field) ?? 0), 0);
}
