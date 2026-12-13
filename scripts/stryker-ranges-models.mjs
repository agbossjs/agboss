// The mutation shards of the model drivers (#1517), apart from stryker-ranges.mjs, which holds the file-size limit.

/**
 * #1517: the native Anthropic driver — the wire it writes (turns, tools, the four cache breakpoints, thinking
 * and its signatures), the stream it reads (events, usage, what a failed one had spent), the signals the stream
 * guard reads from Anthropic's events, what another dialect is sent, and the models it lists. No SDK: what it sends
 * and counts is what is billed, so no mutant lives.
 */
export function anthropicShard() {
  return {
    configFile: "vitest.mutation-anthropic.config.ts",
    mutate: ["src/models/anthropic/*.ts"],
  };
}
